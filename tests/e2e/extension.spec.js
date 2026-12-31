/*
 * End-to-end tests for TeleSave running as an unpacked Chrome MV3 extension.
 *
 * The real popup, content script, service worker and offscreen document run
 * against tests/fixtures/telegram-mock.html served at https://web.telegram.org
 * with an emulated Telegram stream endpoint (ranged, capped responses).
 */
const { test, expect } = require("@playwright/test");
const { readFileSync, statSync } = require("node:fs");
const path = require("node:path");
const H = require("./helpers");

const MOCK_VIDEO_1 = "Protected Lecture [09-Jun-2026].mkv";
const MOCK_PHOTO_PNG = "Sunset photo.png";

async function badgeText(env) {
  return env.serviceWorker.evaluate(() => chrome.action.getBadgeText({}));
}

async function storedJobs(env) {
  return env.serviceWorker.evaluate(async () => {
    const stored = await chrome.storage.session.get("jobs");
    return Array.isArray(stored.jobs) ? stored.jobs : [];
  });
}

async function setup(overrides) {
  const env = await H.launchTeleSave(overrides);
  const mock = await env.openMockPage();
  const popup = await env.openPopupPage();
  await H.waitForPopupConnected(popup);
  return { env, mock, popup };
}

test.describe("popup discovery and selection", () => {
  test("connects to Telegram Web and lists pending media without filter tabs", async ({}, testInfo) => {
    const { env, popup } = await setup();
    try {
      await expect(popup.locator("#connectionIndicator")).toHaveAttribute("data-state", "connected");
      await expect(popup.locator("#connectionIndicator")).toHaveAttribute("title", "Connected to youtube-dl");
      await expect(popup.locator("#connectionPill")).toHaveCount(0);
      await expect(popup.locator("#connectionText")).toHaveCount(0);
      await expect(popup.locator("#filters")).toHaveCount(0);
      await expect(popup.locator(".filter-chip")).toHaveCount(0);
      await expect(popup.locator(".footer-note")).toHaveCount(0);
      await expect(popup.locator("#mediaHeading")).toHaveText("Media found in this chat");
      await expect(popup.locator("#mediaCount")).toHaveText("5 items");

      const cards = await H.popupCards(popup);
      expect(cards.map((card) => card.id)).toEqual(["chat-501", "chat-502", "chat-503", "chat-504", "chat-505"]);
      expect(cards.map((card) => card.name)).toEqual([
        "Protected Lecture [09-Jun-2026]",
        "Slow Download",
        "Sunset over the lake",
        "Restricted Notes.pdf",
        "Native Preview Document.docx"
      ]);
      for (const card of cards) {
        expect(card.pending).toBe(true);
        expect(card.tag).toBe("Open");
        expect(card.selected).toBe(false);
        expect(card.meta).toContain("Open in viewer to load");
      }
      expect(cards[0].meta).toBe("00:14 • Open in viewer to load");
      expect(cards[1].meta).toBe("00:32 • Open in viewer to load");
      expect(cards[3].meta).toBe("Open in viewer to load");

      // Poster thumbnails are captured as small data URLs; the DOCX card has no
      // poster and falls back to a category icon.
      expect(cards.map((card) => card.hasPreviewImg)).toEqual([true, true, true, true, false]);
      const previewSources = await popup.evaluate(() =>
        Array.from(document.querySelectorAll("#mediaList .thumb img")).map((img) => img.getAttribute("src").slice(0, 23))
      );
      expect(previewSources).toEqual(Array(4).fill("data:image/jpeg;base64,"));

      // Nothing is downloadable until the viewer resolves an item.
      await expect(popup.locator("#selectAllButton")).toBeDisabled();
      await expect(popup.locator("#downloadButton")).toBeDisabled();
      await expect(popup.locator("#downloadButtonLabel")).toHaveText("Download selected");

      // All media are shown in a single view; there are no filter tabs.
      expect(await H.popupCards(popup)).toHaveLength(5);
      await expect(popup.locator("#mediaCount")).toHaveText("5 items");

      // The popup body scrolls internally and never overflows horizontally at
      // Chrome's 600px popup height.
      const layout = await popup.evaluate(() => ({
        scrollHeight: document.body.scrollHeight,
        clientHeight: document.body.clientHeight,
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth
      }));
      expect(layout.scrollWidth).toBe(layout.clientWidth);

      // The downloadable-media list lives in its own bounded container with a
      // visible inner scrollbar instead of clipping against the selection row.
      const mediaBox = await popup.evaluate(() => {
        const list = document.getElementById("mediaList");
        const style = getComputedStyle(list);
        return {
          overflowY: style.overflowY,
          borderTopWidth: style.borderTopWidth,
          maxHeight: parseFloat(style.maxHeight),
          scrollHeight: list.scrollHeight,
          clientHeight: list.clientHeight
        };
      });
      expect(mediaBox.overflowY).toBe("scroll");
      expect(mediaBox.borderTopWidth).not.toBe("0px");
      expect(mediaBox.maxHeight).toBeGreaterThan(0);
      expect(mediaBox.scrollHeight).toBeGreaterThanOrEqual(mediaBox.clientHeight);

      await popup.screenshot({ path: testInfo.outputPath("popup-connected-pending.png"), fullPage: false });
    } finally {
      await env.close();
    }
  });

  test("keeps more than 500 discovered items and reports the full count", async ({}, testInfo) => {
    const { env, mock, popup } = await setup();
    try {
      const extra = 505;
      await mock.evaluate((count) => {
        const root = document.getElementById("bubbles");
        const fragment = document.createDocumentFragment();
        for (let i = 0; i < count; i += 1) {
          const bubble = document.createElement("div");
          bubble.className = "bubble photo no-forwards";
          bubble.dataset.mid = String(1000 + i);
          bubble.dataset.timestamp = String(1797769400 + i);
          bubble.innerHTML =
            '<div class="bubble-content"><div class="attachment media-container">' +
            '<img class="media-photo" alt="" />' +
            "</div></div>";
          fragment.appendChild(bubble);
        }
        root.appendChild(fragment);
      }, extra);

      const total = 5 + extra;
      await expect
        .poll(() => popup.evaluate(() => globalThis.__teleSavePopup.state.page.media.length), { timeout: 20000 })
        .toBe(total);
      await expect(popup.locator("#mediaCount")).toHaveText(total + " items", { timeout: 20000 });
      await expect(popup.locator("#mediaList .media-card")).toHaveCount(total, { timeout: 20000 });
    } finally {
      await env.close();
    }
  });

  test("keeps media in chat order when items resolve out of order", async ({}, testInfo) => {
    const { env, popup } = await setup();
    try {
      expect((await H.popupCards(popup)).map((card) => card.id)).toEqual([
        "chat-501",
        "chat-502",
        "chat-503",
        "chat-504",
        "chat-505"
      ]);

      // Resolve a later photo first, then an earlier video. The list must keep
      // chat order instead of moving resolved items to the top or end.
      await H.openPendingCard(popup, "chat-503");
      await H.waitForResolvedCard(popup, "chat-503");
      await H.openPendingCard(popup, "chat-501");
      await H.waitForResolvedCard(popup, "chat-501");

      const cards = await H.popupCards(popup);
      expect(cards.map((card) => card.id)).toEqual([
        "chat-501",
        "chat-502",
        "chat-503",
        "chat-504",
        "chat-505"
      ]);
      expect(cards.find((card) => card.id === "chat-501").pending).toBe(false);
      expect(cards.find((card) => card.id === "chat-502").pending).toBe(true);
      expect(cards.find((card) => card.id === "chat-503").pending).toBe(false);
      expect(cards.find((card) => card.id === "chat-504").pending).toBe(true);
      expect(cards.find((card) => card.id === "chat-505").pending).toBe(true);
      await popup.screenshot({ path: testInfo.outputPath("popup-chat-order.png"), fullPage: false });
    } finally {
      await env.close();
    }
  });

  test("follows the chat's actual DOM order instead of message id order", async ({}, testInfo) => {
    const { env, mock, popup } = await setup();
    try {
      // Put the bubbles in a visual order that does not match their message
      // ids or timestamps. The popup must mirror what is actually on screen.
      const visualOrder = ["501", "503", "502", "504", "505"];
      await mock.evaluate((mids) => {
        const root = document.getElementById("bubbles");
        for (const mid of mids) {
          const bubble = root.querySelector(`.bubble[data-mid="${mid}"]`);
          if (bubble) root.appendChild(bubble);
        }
      }, visualOrder);

      const expected = visualOrder.map((mid) => "chat-" + mid);
      await expect.poll(async () => (await H.popupCards(popup)).map((card) => card.id)).toEqual(expected);

      // Resolving an item in the middle must keep the same visual position
      // and must not reorder the list back to message-id order.
      await H.openPendingCard(popup, "chat-502");
      await H.waitForResolvedCard(popup, "chat-502");
      await expect.poll(async () => (await H.popupCards(popup)).map((card) => card.id)).toEqual(expected);
      expect((await H.popupCards(popup)).filter((card) => !card.pending).map((card) => card.id)).toEqual(["chat-502"]);
      await popup.screenshot({ path: testInfo.outputPath("popup-visual-chat-order.png"), fullPage: false });
    } finally {
      await env.close();
    }
  });

  test("updates the chat card instead of duplicating when the viewer poster differs", async ({}, testInfo) => {
    const { env, mock, popup } = await setup();
    try {
      await mock.evaluate(() => {
        window.__mock.mismatchViewerPoster = true;
      });

      await H.openPendingCard(popup, "chat-502");
      const resolved = await H.waitForResolvedCard(popup, "chat-502");
      expect(resolved.pending).toBe(false);
      expect(resolved.name).toBe("Slow Download.mp4");

      let cards = await H.popupCards(popup);
      expect(cards.map((card) => card.id)).toEqual([
        "chat-501",
        "chat-502",
        "chat-503",
        "chat-504",
        "chat-505"
      ]);
      expect(cards.filter((card) => card.id.startsWith("viewer-"))).toEqual([]);
      await expect(popup.locator("#downloadsPanel")).toHaveCount(0);
      await expect(popup.locator("#downloadsList")).toHaveCount(0);
      await expect(popup.locator(".downloads-panel")).toHaveCount(0);

      // Downloading keeps a single card for the file; its progress and finished
      // state only appear in that card's own footer.
      await H.selectCard(popup, "chat-502");
      await popup.click("#downloadButton");
      const job = await H.waitForJob(popup, (item) => item.status === "completed" || item.status === "failed");
      expect(job.status).toBe("completed");
      expect(job.media.id).toBe("chat-502");
      cards = await H.popupCards(popup);
      expect(cards.map((card) => card.id)).toEqual([
        "chat-501",
        "chat-502",
        "chat-503",
        "chat-504",
        "chat-505"
      ]);
      await expect(popup.locator("#mediaList .media-card")).toHaveCount(5);
      await expect(popup.locator('#mediaList .media-card[data-media-id="chat-502"]')).toHaveCount(1);
      await expect(popup.locator('#mediaList .media-card[data-media-id="chat-502"] .media-job')).toBeVisible();
      await expect(popup.locator('#mediaList .media-card[data-media-id="chat-502"] .job-status')).toHaveText("Saved to Downloads");
      await expect(popup.locator("#downloadsPanel")).toHaveCount(0);
      await popup.screenshot({ path: testInfo.outputPath("popup-single-completed-card.png"), fullPage: false });
    } finally {
      await env.close();
    }
  });

  test("shows a loading bar on a pending card and ignores repeat clicks while it opens", async ({}, testInfo) => {
    const { env, mock, popup } = await setup();
    try {
      await mock.evaluate(() => {
        window.__mock.holdVideoSrc = true;
        window.__mock.openViewerCalls = 0;
      });

      const card = popup.locator('#mediaList .media-card[data-media-id="chat-501"]');
      await card.locator(".media-main").click();

      // While Telegram loads the protected video, the card shows a bottom-edge
      // progress bar and switches its Open tag to Loading….
      await expect(card).toHaveClass(/is-loading/);
      await expect(card).toHaveAttribute("aria-busy", "true");
      await expect(card.locator(".media-tag")).toHaveText("Loading…");
      await expect(card.locator(".media-progress")).toBeVisible();
      const progress = await card.evaluate((element) => {
        const bar = element.querySelector(".media-progress");
        const style = getComputedStyle(bar);
        return { position: style.position, bottom: style.bottom, height: style.height };
      });
      expect(progress.position).toBe("absolute");
      expect(progress.bottom).toBe("0px");
      expect(progress.height).toBe("3px");
      expect(await mock.evaluate(() => window.__mock.openViewerCalls)).toBe(1);

      // Give the first open request time to settle, then click the same
      // pending card again while its stream URL is still loading.
      await popup.waitForTimeout(350);
      await popup.evaluate(() => {
        document.querySelector('#mediaList .media-card[data-media-id="chat-501"] .media-main').click();
      });
      await popup.waitForTimeout(500);
      expect(await mock.evaluate(() => window.__mock.openViewerCalls)).toBe(1);
      await expect(card).toHaveClass(/is-loading/);
      await expect(card.locator(".media-progress")).toHaveCount(1);

      // Once the stream source arrives, the card resolves and the bar clears.
      await mock.evaluate(() => window.__mock.releaseVideoSrc());
      await H.waitForResolvedCard(popup, "chat-501");
      await expect(card).not.toHaveClass(/is-loading/);
      await expect(card).not.toHaveAttribute("aria-busy", "true");
      await expect(card.locator(".media-progress")).toHaveCount(0);
      await expect(card.locator(".media-tag")).toHaveText("MKV");
    } finally {
      await env.close();
    }
  });
});

test.describe("saving media", () => {
  test("opens a pending video, resolves it, and downloads it across capped range responses", async ({}, testInfo) => {
    const { env, mock, popup } = await setup();
    try {
      await H.openPendingCard(popup, "chat-501");
      const resolved = await H.waitForResolvedCard(popup, "chat-501");
      expect(resolved.name).toBe(MOCK_VIDEO_1);
      expect(resolved.meta).toBe("5 MB • Video • 00:14");
      expect(resolved.tag).toBe("MKV");
      expect(resolved.pending).toBe(false);
      expect(resolved.hasPreviewImg).toBe(true);

      // The real media viewer was opened in Telegram.
      expect(await mock.evaluate(() => window.__mock.openMid)).toBe("501");
      expect(await mock.evaluate(() => document.querySelector(".media-viewer-whole").hidden)).toBe(false);

      // The remaining cards are still pending.
      const cardsAfter = await H.popupCards(popup);
      expect(cardsAfter.filter((card) => card.pending)).toHaveLength(4);

      await H.selectCard(popup, "chat-501");
      await expect(popup.locator("#downloadButtonLabel")).toHaveText("Download selected (1)");
      await expect(popup.locator("#downloadButton")).toBeEnabled();
      // The resolved video is the only selectable card, so selecting it makes
      // the select-all control offer to clear the selection.
      await expect(popup.locator("#selectAllButton")).toHaveText("Clear selection");

      await popup.click("#downloadButton");
      const job = await H.waitForJob(popup, (item) => item.status === "completed" || item.status === "failed");
      expect(job.status).toBe("completed");
      expect(job.error).toBeNull();
      expect(job.fileName).toBe(MOCK_VIDEO_1);
      expect(job.mime).toBe("video/x-matroska");
      expect(job.total).toBe(5242880);
      expect(job.received).toBe(5242880);
      expect(job.options).toEqual({ saveLocation: "downloads", originalQuality: true, showInlineButtons: true });

      // The endpoint caps every response at 1.5 MB, so TeleSave must follow
      // the returned Content-Range end and issue four range requests.
      const streamRequests = env.requestsLog.filter((entry) => entry.id === "mock-video-1");
      expect(streamRequests.map((entry) => entry.range)).toEqual([
        "bytes=0-4194303",
        "bytes=1500000-5694303",
        "bytes=3000000-7194303",
        "bytes=4500000-8694303"
      ]);

      const savedPath = await H.waitForDownloadedFile(env.downloadDir, MOCK_VIDEO_1);
      expect(path.relative(env.downloadDir, savedPath)).toBe(MOCK_VIDEO_1);
      expect(statSync(savedPath).size).toBe(5242880);
      expect(readFileSync(savedPath).equals(H.videoBytes("mock-video-1"))).toBe(true);

      // Job row UI
      const row = popup.locator(`.media-job[data-job-id="${job.id}"]`);
      await expect(row).toHaveAttribute("data-status", "completed");
      await expect(row.locator(".job-percent")).toHaveText("Done");
      await expect(row.locator(".job-status")).toHaveText("Saved to Downloads");
      await expect(row.locator(".job-action")).toHaveText(["Show in folder", "Dismiss"]);
      await expect(row.locator(".job-bar")).toHaveAttribute("aria-valuenow", "100");
      const completedCard = popup.locator('#mediaList .media-card[data-media-id="chat-501"]');
      await expect(completedCard).toHaveAttribute("data-status", "completed");
      await expect(completedCard.locator(".media-name")).toHaveText(MOCK_VIDEO_1);
      await expect(completedCard.locator(".media-quick-download")).toBeHidden();

      // Selection clears, the notice explains the popup can be closed, and the
      // badge returns to empty once no jobs are active or failed.
      expect((await H.popupCards(popup)).find((card) => card.id === "chat-501").selected).toBe(false);
      await expect(popup.locator("#downloadButton")).toBeDisabled();
      await expect(popup.locator("#noticeBanner")).toContainText("Download added. You can close this popup");

      await expect.poll(() => badgeText(env)).toBe("");
      const persisted = await storedJobs(env);
      expect(persisted).toHaveLength(1);
      expect(persisted[0].status).toBe("completed");

      await popup.screenshot({ path: testInfo.outputPath("popup-video-completed.png"), fullPage: false });
    } finally {
      await env.close();
    }
  });

  test("always saves photos exactly as sent with no quality toggle", async ({}, testInfo) => {
    const { env, mock, popup } = await setup();
    try {
      const photoBlobSize = await mock.evaluate(() => window.__mock.photoBlobSize);
      expect(photoBlobSize).toBeGreaterThan(500000);

      await H.openPendingCard(popup, "chat-503");
      const resolved = await H.waitForResolvedCard(popup, "chat-503");
      expect(resolved.name).toBe(MOCK_PHOTO_PNG);
      expect(resolved.meta).toBe("Image");
      expect(resolved.tag).toBe("PNG");

      // The quality toggle and its preference row are gone.
      await expect(popup.locator("#originalQuality")).toHaveCount(0);
      await expect(popup.locator("#qualityHint")).toHaveCount(0);
      await expect(popup.locator(".preferences")).toHaveCount(0);
      await popup.click("#settingsButton");
      await expect(popup.locator("#originalQuality")).toHaveCount(0);
      await expect(popup.locator("#saveLocation")).toBeVisible();
      await popup.keyboard.press("Escape");

      await H.selectCard(popup, "chat-503");
      await popup.click("#downloadButton");
      const job = await H.waitForJob(popup, (item) => item.status === "completed" || item.status === "failed");
      expect(job.status).toBe("completed");
      expect(job.fileName).toBe(MOCK_PHOTO_PNG);
      expect(job.mime).toBe("image/png");
      expect(job.options.originalQuality).toBe(true);

      const savedPath = await H.waitForDownloadedFile(env.downloadDir, MOCK_PHOTO_PNG);
      const savedBytes = readFileSync(savedPath);
      expect(savedBytes.length).toBe(photoBlobSize);
      expect(savedBytes.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
      expect(await H.listFiles(env.downloadDir)).toEqual([MOCK_PHOTO_PNG]);

      const row = popup.locator(`.media-job[data-job-id="${job.id}"]`);
      await expect(row.locator(".job-status")).toHaveText("Saved to Downloads");
    } finally {
      await env.close();
    }
  });

  test("saves documents to the TeleSave folder when that save location is selected", async ({}, testInfo) => {
    const { env, mock, popup } = await setup();
    try {
      await H.openPendingCard(popup, "chat-504");
      const resolved = await H.waitForResolvedCard(popup, "chat-504");
      expect(resolved.name).toBe("Restricted Notes.pdf");
      expect(resolved.meta).toBe("12 KB • PDF");
      expect(resolved.tag).toBe("PDF");

      await popup.click("#settingsButton");
      await expect(popup.locator("#saveLocation")).toBeVisible();
      await popup.selectOption("#saveLocation", "telesave");
      await expect(popup.locator("#saveLocationHint")).toHaveText("Saved in a TeleSave folder inside Downloads.");
      const stored = await popup.evaluate(() => chrome.storage.local.get("settings"));
      expect(stored.settings.saveLocation).toBe("telesave");
      await popup.keyboard.press("Escape");

      await H.selectCard(popup, "chat-504");
      await popup.click("#downloadButton");
      const job = await H.waitForJob(popup, (item) => item.status === "completed" || item.status === "failed");
      expect(job.status).toBe("completed");
      expect(job.fileName).toBe("Restricted Notes.pdf");
      expect(job.mime).toBe("application/pdf");
      expect(job.total).toBe(H.PDF_BYTES.length);
      expect(job.options.saveLocation).toBe("telesave");

      const savedPath = await H.waitForDownloadedFile(env.downloadDir, "TeleSave/Restricted Notes.pdf");
      expect(savedPath).toBe(path.join(env.downloadDir, "TeleSave", "Restricted Notes.pdf"));
      expect(readFileSync(savedPath).equals(H.PDF_BYTES)).toBe(true);

      const row = popup.locator(`.media-job[data-job-id="${job.id}"]`);
      await expect(row.locator(".job-status")).toHaveText("Saved to Downloads/TeleSave");
      await expect(row.locator(".job-percent")).toHaveText("Done");

      // The PDF was fetched from the anchor Telegram's viewer exposed, with
      // its original name and MIME type rather than a generic file name.
      expect(env.requestsLog.some((entry) => entry.id === "pdf" && entry.range.startsWith("bytes=0-"))).toBe(true);
      const mockState = await mock.evaluate(() => ({ openMid: window.__mock.openMid }));
      expect(mockState.openMid).toBe("504");
    } finally {
      await env.close();
    }
  });
});

test.describe("inline viewer button and settings", () => {
  test("injects viewer buttons, queues downloads, falls back to Telegram for unsupported documents, and respects the toggle", async ({}, testInfo) => {
    const { env, mock, popup } = await setup();
    try {
      // Video viewer: TeleSave adds a topbar button and a player control.
      await mock.click('.bubble[data-mid="501"] .attachment');
      await mock.waitForFunction(() => document.querySelectorAll(".telesave-inline-btn").length === 2);
      const buttons = await mock.evaluate(() =>
        Array.from(document.querySelectorAll(".telesave-inline-btn")).map((button) => ({
          inTopbar: !!button.closest(".media-viewer-topbar"),
          inControls: !!button.closest(".bottom-controls .right-controls"),
          label: button.getAttribute("aria-label"),
          title: button.getAttribute("title")
        }))
      );
      expect(buttons).toEqual([
        { inTopbar: true, inControls: false, label: "Download with TeleSave", title: "Download with TeleSave" },
        { inTopbar: false, inControls: true, label: "Download with TeleSave", title: "Download with TeleSave" }
      ]);
      const buttonStyle = await mock.evaluate(() => {
        const style = getComputedStyle(document.querySelector(".telesave-topbar-btn"));
        return {
          backgroundImage: style.backgroundImage,
          color: style.color,
          borderRadius: style.borderRadius
        };
      });
      expect(buttonStyle.backgroundImage).toContain("linear-gradient");
      expect(buttonStyle.color).toBe("rgb(255, 255, 255)");
      expect(buttonStyle.borderRadius).toBe("50%");

      await mock.click(".telesave-topbar-btn");
      await expect.poll(async () => mock.evaluate(() => document.querySelector(".telesave-toast")?.textContent)).toBe("Added to TeleSave downloads");

      const job = await H.waitForJob(popup, (item) => item.status === "completed" || item.status === "failed");
      expect(job.status).toBe("completed");
      expect(job.fileName).toBe(MOCK_VIDEO_1);
      expect(job.media.source).toBe("viewer");
      expect(Number.isInteger(job.tabId) && job.tabId > 0).toBe(true);
      const savedPath = await H.waitForDownloadedFile(env.downloadDir, MOCK_VIDEO_1);
      expect(readFileSync(savedPath).equals(H.videoBytes("mock-video-1"))).toBe(true);

      // Close the video viewer and open a document whose preview exposes no
      // direct source. TeleSave must fall back to Telegram's native downloader.
      await mock.keyboard.press("Escape");
      await mock.waitForFunction(() => document.getElementById("viewer").hidden);
      await mock.click('.bubble[data-mid="505"] .document-wrapper');
      await mock.waitForFunction(() => !!document.querySelector(".telesave-topbar-btn"));
      await mock.click(".telesave-topbar-btn");
      await expect.poll(async () => mock.evaluate(() => window.__mock.nativeClicks), { timeout: 10000 }).toBe(1);
      const fallbackState = await mock.evaluate(() => ({
        caption: document.getElementById("viewerCaption").textContent,
        toast: document.querySelector(".telesave-toast")?.textContent,
        nativeButtonHidden: document.querySelector(".quality-download-options-button-menu").classList.contains("hide"),
        inlineCount: document.querySelectorAll(".telesave-inline-btn").length
      }));
      expect(fallbackState).toEqual({
        caption: "Telegram's native downloader was triggered",
        toast: "Using Telegram's downloader for this file",
        nativeButtonHidden: false,
        inlineCount: 1
      });

      // Settings popover: turning off "Viewer download button" removes the
      // inline buttons from the open viewer and persists the preference.
      await popup.click("#settingsButton");
      await expect(popup.locator("#settingsPopover")).toBeVisible();
      await expect(popup.locator("#settingsButton")).toHaveAttribute("aria-expanded", "true");
      await popup.click("label.switch-small:has(#showInlineButtons) .switch-track");
      await expect.poll(async () => mock.evaluate(() => document.querySelectorAll(".telesave-inline-btn").length)).toBe(0);
      let stored = await popup.evaluate(() => chrome.storage.local.get("settings"));
      expect(stored.settings.showInlineButtons).toBe(false);

      // Re-enabling restores the button on the currently open viewer.
      await popup.click("label.switch-small:has(#showInlineButtons) .switch-track");
      await expect.poll(async () => mock.evaluate(() => document.querySelectorAll(".telesave-inline-btn").length)).toBe(1);
      stored = await popup.evaluate(() => chrome.storage.local.get("settings"));
      expect(stored.settings.showInlineButtons).toBe(true);

      // Escape closes the popover and returns focus to the gear button.
      await popup.keyboard.press("Escape");
      await expect(popup.locator("#settingsPopover")).toBeHidden();
      await expect(popup.locator("#settingsButton")).toHaveAttribute("aria-expanded", "false");

      // Disabling the preference before opening a video viewer prevents both
      // buttons from being injected; enabling it adds them back live.
      await popup.click("#settingsButton");
      await popup.click("label.switch-small:has(#showInlineButtons) .switch-track");
      await popup.keyboard.press("Escape");
      await mock.keyboard.press("Escape");
      await mock.waitForFunction(() => document.getElementById("viewer").hidden);
      await mock.click('.bubble[data-mid="502"] .attachment');
      await mock.waitForFunction(() => window.__mock.openMid === "502");
      await mock.waitForTimeout(600);
      expect(await mock.evaluate(() => document.querySelectorAll(".telesave-inline-btn").length)).toBe(0);

      await popup.click("#settingsButton");
      await popup.click("label.switch-small:has(#showInlineButtons) .switch-track");
      await popup.keyboard.press("Escape");
      await mock.waitForFunction(() => document.querySelectorAll(".telesave-inline-btn").length === 2);
    } finally {
      await env.close();
    }
  });
});

test.describe("download queue behaviour", () => {
  test("cancels a stalled download, then retries it to completion", async ({}, testInfo) => {
    const gate = H.createGate();
    let signalHit;
    const hit = new Promise((resolve) => {
      signalHit = resolve;
    });
    const { env, mock, popup } = await setup({
      gates: { "mock-video-2": { fromRequest: 2, promise: gate.promise, onHit: () => signalHit() } }
    });
    try {
      await H.openPendingCard(popup, "chat-502");
      const card = await H.waitForResolvedCard(popup, "chat-502");
      expect(card.name).toBe("Slow Download.mp4");
      expect(card.meta).toBe("3 MB • Video • 00:32");
      expect(card.tag).toBe("MP4");

      await H.selectCard(popup, "chat-502");
      await popup.click("#downloadButton");
      await hit;

      // First 1.5 MB chunk arrives; the second range request is held open.
      const jobMid = await H.waitForJob(popup, (item) => item.received === 1500000, { timeout: 15000 });
      expect(jobMid.status).toBe("fetching");
      expect(jobMid.total).toBe(3145728);
      expect(jobMid.received).toBe(1500000);
      await expect(popup.locator(`.media-job[data-job-id="${jobMid.id}"]`)).toHaveAttribute("data-status", "fetching");
      await expect(popup.locator(`.media-job[data-job-id="${jobMid.id}"] .job-percent`)).toHaveText("47%");
      await expect(popup.locator(`.media-job[data-job-id="${jobMid.id}"] .job-status`)).toHaveText("1.4 MB of 3 MB");
      const barWidth = await popup.locator(`.media-job[data-job-id="${jobMid.id}"] .job-bar > span`).getAttribute("style");
      expect(barWidth).toContain("width: 47%");
      await expect.poll(() => badgeText(env)).toBe("1");

      await popup.screenshot({ path: testInfo.outputPath("popup-downloading.png"), fullPage: false });

      // Cancel while the request is stalled.
      await popup.click(`.media-job[data-job-id="${jobMid.id}"] .job-action[data-job-action="cancel"]`);
      await expect.poll(async () => (await H.popupJobs(popup))[0].status, { timeout: 10000 }).toBe("cancelled");
      const row = popup.locator(`.media-job[data-job-id="${jobMid.id}"]`);
      await expect(row).toHaveAttribute("data-status", "cancelled");
      await expect(row.locator(".job-percent")).toHaveText("Canceled");
      await expect(row.locator(".job-status")).toHaveText("Canceled.");
      await expect(row.locator(".job-action")).toHaveText(["Retry", "Dismiss"]);
      await expect.poll(() => badgeText(env)).toBe("");
      expect(await H.listFiles(env.downloadDir)).toEqual([]);

      // Release the stalled request, then immediately retry from the panel.
      gate.release();
      await popup.click(`.media-job[data-job-id="${jobMid.id}"] .job-action[data-job-action="retry"]`);
      const jobDone = await H.waitForJob(
        popup,
        (item) => item.id === jobMid.id && (item.status === "completed" || item.status === "failed"),
        { timeout: 20000 }
      );
      expect(jobDone.status).toBe("completed");
      expect(jobDone.fileName).toBe("Slow Download.mp4");
      expect(jobDone.total).toBe(3145728);

      const savedPath = await H.waitForDownloadedFile(env.downloadDir, "Slow Download.mp4");
      expect(readFileSync(savedPath).equals(H.videoBytes("mock-video-2"))).toBe(true);
      await expect(row).toHaveAttribute("data-status", "completed");
      await expect(row.locator(".job-status")).toHaveText("Saved to Downloads");
      await expect.poll(() => badgeText(env)).toBe("");

      // The retry restarted from byte 0 rather than resuming the canceled transfer.
      const video2Requests = env.requestsLog.filter((entry) => entry.id === "mock-video-2").map((entry) => entry.range);
      expect(video2Requests).toEqual([
        "bytes=0-4194303",
        "bytes=1500000-5694303",
        "bytes=0-4194303",
        "bytes=1500000-5694303",
        "bytes=3000000-7194303"
      ]);
      expect(await mock.evaluate(() => window.__mock.openMid)).toBe("502");
    } finally {
      gate.release();
      await env.close();
    }
  });

  test("keeps the Cancel button clickable during progress updates and cancels a repeated download", async ({}, testInfo) => {
    const { env, mock, popup } = await setup({ requestDelayMs: 320 });
    try {
      await H.openPendingCard(popup, "chat-501");
      await H.waitForResolvedCard(popup, "chat-501");

      // First download saves the file normally.
      await H.selectCard(popup, "chat-501");
      await popup.click("#downloadButton");
      const first = await H.waitForJob(
        popup,
        (job) => job.media.id === "chat-501" && job.status === "completed",
        { timeout: 20000 }
      );
      expect(first.fileName).toBe(MOCK_VIDEO_1);
      await H.waitForDownloadedFile(env.downloadDir, MOCK_VIDEO_1);

      // Dismiss the finished footer, then download the same file again from
      // the card's own download action and cancel while it is progressing.
      const repeatCard = popup.locator('#mediaList .media-card[data-media-id="chat-501"]');
      await expect(repeatCard).toHaveAttribute("data-status", "completed");
      await repeatCard.locator('.job-action[data-job-action="dismiss"]').click();
      await expect(repeatCard).not.toHaveAttribute("data-status");
      await repeatCard.locator(".media-quick-download").click();
      const active = await H.waitFor(async () => {
        const jobs = await H.popupJobs(popup);
        const found = jobs.find((job) => job.id !== first.id && job.media.id === "chat-501" && job.status === "fetching" && job.received > 0);
        return found || null;
      }, { timeout: 15000, label: "second download to start receiving data" });

      // Remember the Cancel button, let another progress broadcast arrive, and
      // verify the row was updated in place rather than replaced.
      await popup.evaluate((jobId) => {
        const row = document.querySelector(`.media-job[data-job-id="${jobId}"]`);
        window.__jobProbe = { row, button: row.querySelector('.job-action[data-job-action="cancel"]') };
      }, active.id);
      await H.waitFor(async () => {
        const job = (await H.popupJobs(popup)).find((item) => item.id === active.id);
        return job && job.received > active.received;
      }, { timeout: 10000, label: "second download progress update" });
      const probe = await popup.evaluate((jobId) => {
        const row = document.querySelector(`.media-job[data-job-id="${jobId}"]`);
        return {
          rowStable: row === window.__jobProbe.row,
          buttonStable: row && row.contains(window.__jobProbe.button) && window.__jobProbe.button.isConnected
        };
      }, active.id);
      expect(probe).toEqual({ rowStable: true, buttonStable: true });

      const activeRow = popup.locator(`.media-job[data-job-id="${active.id}"]`);
      await activeRow.locator('.job-action[data-job-action="cancel"]').click();
      const cancelled = await H.waitForJob(
        popup,
        (job) => job.id === active.id && job.status === "cancelled",
        { timeout: 10000 }
      );
      expect(cancelled.error).toBeNull();
      await expect(activeRow).toHaveAttribute("data-status", "cancelled");
      await expect(activeRow.locator(".job-percent")).toHaveText("Canceled");

      // No more chunks are accepted and no duplicate "(1)" file is saved.
      const receivedAtCancel = cancelled.received;
      await popup.waitForTimeout(900);
      const afterCancel = (await H.popupJobs(popup)).find((job) => job.id === active.id);
      expect(afterCancel.status).toBe("cancelled");
      expect(afterCancel.received).toBe(receivedAtCancel);
      expect(await H.listFiles(env.downloadDir)).toEqual([MOCK_VIDEO_1]);
      expect(await mock.evaluate(() => window.__mock.openMid)).toBe("501");
    } finally {
      await env.close();
    }
  });

  test("reports Telegram errors, dismisses failed jobs, and retries after the source recovers", async ({}, testInfo) => {
    const { env, mock, popup } = await setup({ fail: { "mock-video-1": 403 } });
    try {
      await H.openPendingCard(popup, "chat-501");
      await H.waitForResolvedCard(popup, "chat-501");
      await H.selectCard(popup, "chat-501");
      await popup.click("#downloadButton");

      const firstFailure = await H.waitForJob(popup, (item) => item.status === "failed" || item.status === "completed");
      expect(firstFailure.status).toBe("failed");
      expect(firstFailure.error).toBe("Telegram would not return this file. Reopen it in the viewer and try again.");
      expect(firstFailure.received).toBe(0);

      const firstRow = popup.locator(`.media-job[data-job-id="${firstFailure.id}"]`);
      await expect(firstRow).toHaveAttribute("data-status", "failed");
      await expect(firstRow.locator(".job-percent")).toHaveText("Failed");
      await expect(firstRow.locator(".job-status")).toHaveText("Telegram would not return this file. Reopen it in the viewer and try again.");
      await expect(firstRow.locator(".job-action")).toHaveText(["Retry", "Dismiss"]);
      await expect.poll(() => badgeText(env)).toBe("!");
      expect(await H.listFiles(env.downloadDir)).toEqual([]);

      await popup.screenshot({ path: testInfo.outputPath("popup-download-failed.png"), fullPage: false });

      // Dismiss removes the failed job from the card and from session storage.
      await firstRow.locator('.job-action[data-job-action="dismiss"]').click();
      await expect(firstRow).toBeHidden();
      await expect(popup.locator("#mediaList .media-card[data-job-id]")).toHaveCount(0);
      await expect.poll(async () => (await storedJobs(env)).length).toBe(0);
      await expect.poll(() => badgeText(env)).toBe("");

      // Download again while Telegram is still refusing the file.
      await H.selectCard(popup, "chat-501");
      await popup.click("#downloadButton");
      const secondFailure = await H.waitForJob(popup, (item) => item.id !== firstFailure.id && item.status === "failed");
      expect(secondFailure.error).toBe("Telegram would not return this file. Reopen it in the viewer and try again.");

      // Let the source recover and retry the failed job.
      delete env.scenario.fail["mock-video-1"];
      const secondRow = popup.locator(`.media-job[data-job-id="${secondFailure.id}"]`);
      await secondRow.locator('.job-action[data-job-action="retry"]').click();
      const recovered = await H.waitForJob(
        popup,
        (item) => item.id === secondFailure.id && item.status === "completed",
        { timeout: 20000 }
      );
      expect(recovered.status).toBe("completed");
      expect(recovered.error).toBeNull();
      expect(recovered.fileName).toBe(MOCK_VIDEO_1);

      const savedPath = await H.waitForDownloadedFile(env.downloadDir, MOCK_VIDEO_1);
      expect(readFileSync(savedPath).equals(H.videoBytes("mock-video-1"))).toBe(true);
      await expect(secondRow).toHaveAttribute("data-status", "completed");
      await expect.poll(() => badgeText(env)).toBe("");
      expect(await mock.evaluate(() => window.__mock.openMid)).toBe("501");
    } finally {
      await env.close();
    }
  });

  test("runs at most two downloads at once and queues the rest", async ({}, testInfo) => {
    const gate1 = H.createGate();
    const gate2 = H.createGate();
    const hits = { "mock-video-1": 0, "mock-video-2": 0 };
    let bothHitResolve;
    const bothHit = new Promise((resolve) => {
      bothHitResolve = resolve;
    });
    function noteHit(id) {
      hits[id] += 1;
      if (hits["mock-video-1"] > 0 && hits["mock-video-2"] > 0) bothHitResolve();
    }
    const { env, mock, popup } = await setup({
      gates: {
        "mock-video-1": { fromRequest: 1, promise: gate1.promise, onHit: () => noteHit("mock-video-1") },
        "mock-video-2": { fromRequest: 1, promise: gate2.promise, onHit: () => noteHit("mock-video-2") }
      }
    });
    try {
      const photoBlobSize = await mock.evaluate(() => window.__mock.photoBlobSize);
      for (const id of ["chat-501", "chat-502", "chat-503"]) {
        await H.openPendingCard(popup, id);
        await H.waitForResolvedCard(popup, id);
      }

      await popup.click("#selectAllButton");
      await expect(popup.locator("#selectAllButton")).toHaveText("Clear selection");
      await expect(popup.locator("#downloadButtonLabel")).toHaveText("Download selected (3)");

      // Deselect one and reselect it to exercise individual selection too.
      await H.selectCard(popup, "chat-503");
      await expect(popup.locator("#downloadButtonLabel")).toHaveText("Download selected (2)");
      await expect(popup.locator("#selectAllButton")).toHaveText("Select all");
      await H.selectCard(popup, "chat-503");
      await expect(popup.locator("#downloadButtonLabel")).toHaveText("Download selected (3)");

      await popup.click("#downloadButton");
      await bothHit;

      // Two streams are held open; the third (photo) must wait in the queue.
      await H.waitFor(async () => {
        const jobs = await H.popupJobs(popup);
        if (jobs.length !== 3) return false;
        const byId = Object.fromEntries(jobs.map((job) => [job.media.id, job.status]));
        return byId["chat-501"] === "fetching" && byId["chat-502"] === "fetching" && byId["chat-503"] === "queued";
      }, { timeout: 15000, label: "two fetching and one queued job" });

      const queuedRow = popup.locator('.media-card[data-status="queued"]');
      await expect(queuedRow).toHaveCount(1);
      await expect(queuedRow).toHaveAttribute("data-media-id", "chat-503");
      await expect(queuedRow.locator(".media-name")).toHaveText(MOCK_PHOTO_PNG);
      await expect(queuedRow.locator(".job-percent")).toHaveText("Queued");
      await expect(queuedRow.locator(".job-status")).toHaveText("Waiting to start");
      await expect(queuedRow.locator(".job-action")).toHaveText("Cancel");
      // The badge counts every unfinished download: two fetching + one queued.
      await expect.poll(() => badgeText(env)).toBe("3");

      gate1.release();
      gate2.release();

      await H.waitFor(async () => {
        const jobs = await H.popupJobs(popup);
        return jobs.length === 3 && jobs.every((job) => job.status === "completed");
      }, { timeout: 30000, label: "all three jobs completed" });

      const jobs = await H.popupJobs(popup);
      const videoJob1 = jobs.find((job) => job.media.id === "chat-501");
      const videoJob2 = jobs.find((job) => job.media.id === "chat-502");
      const photoJob = jobs.find((job) => job.media.id === "chat-503");
      expect(videoJob1.fileName).toBe(MOCK_VIDEO_1);
      expect(videoJob2.fileName).toBe("Slow Download.mp4");
      expect(photoJob.fileName).toBe(MOCK_PHOTO_PNG);
      // The queued photo started only after a slot freed up.
      expect(photoJob.startedAt).toBeGreaterThanOrEqual(Math.min(videoJob1.completedAt || Infinity, videoJob2.completedAt || Infinity) - 50);

      expect(readFileSync(await H.waitForDownloadedFile(env.downloadDir, MOCK_VIDEO_1)).equals(H.videoBytes("mock-video-1"))).toBe(true);
      expect(readFileSync(await H.waitForDownloadedFile(env.downloadDir, "Slow Download.mp4")).equals(H.videoBytes("mock-video-2"))).toBe(true);
      expect(statSync(await H.waitForDownloadedFile(env.downloadDir, MOCK_PHOTO_PNG)).size).toBe(photoBlobSize);
      expect((await H.listFiles(env.downloadDir)).sort()).toEqual([MOCK_PHOTO_PNG, "Slow Download.mp4", MOCK_VIDEO_1].sort());
      await expect.poll(() => badgeText(env)).toBe("");

      // "Clear finished" dismisses every finished job at once and restores
      // plain cards with their quick download action.
      await popup.click("#clearFinishedButton");
      await expect(popup.locator(".media-card[data-status]")).toHaveCount(0);
      await expect(popup.locator('.media-card[data-status]')).toHaveCount(0);
      await expect.poll(async () => (await storedJobs(env)).length).toBe(0);
      expect(await H.popupJobs(popup)).toHaveLength(0);
      await expect(popup.locator('#mediaList .media-card[data-media-id="chat-501"] .media-quick-download')).toBeVisible();
    } finally {
      gate1.release();
      gate2.release();
      await env.close();
    }
  });

  test("toolbar badge counts every queued download past 500", async () => {
    const gate = H.createGate();
    const { env, mock, popup } = await setup({
      gates: {
        "mock-video-1": { fromRequest: 1, promise: gate.promise }
      }
    });
    try {
      const baseUrl = await mock.evaluate(() => window.__mock.files["501"].url);
      const tabId = await popup.evaluate(() => globalThis.__teleSavePopup.state.tab.id);
      const count = 510;
      const response = await popup.evaluate(
        async ({ baseUrl, tabId, count }) => {
          const media = Array.from({ length: count }, (_, index) => ({
            id: "bulk-" + index,
            url: baseUrl + "&bulk=" + index,
            kind: "video",
            fileName: "Bulk file " + index + ".mp4",
            mime: "video/mp4",
            size: 5242880,
            duration: 10,
            source: "viewer"
          }));
          return chrome.runtime.sendMessage({
            type: "TELESAVE_ENQUEUE_DOWNLOADS",
            tabId,
            media
          });
        },
        { baseUrl, tabId, count }
      );
      expect(response.ok).toBe(true);
      expect(response.jobIds).toHaveLength(count);
      await expect.poll(() => badgeText(env), { timeout: 20000 }).toBe(String(count));
    } finally {
      gate.release();
      await env.close();
    }
  });
});

test.describe("virtualized chats and viewer loading", () => {
  test("keeps media discovered earlier when Telegram unmounts bubbles, and reopens them from the list", async ({}, testInfo) => {
    const { env, mock, popup } = await setup();
    try {
      expect((await H.popupCards(popup)).map((card) => card.id)).toEqual([
        "chat-501",
        "chat-502",
        "chat-503",
        "chat-504",
        "chat-505"
      ]);

      // Simulate scrolling far away: Telegram virtualizes these bubbles out
      // of the DOM while the chat itself stays open.
      expect(
        await mock.evaluate(() => ({
          video: window.__mock.detachBubble("502"),
          document: window.__mock.detachBubble("504"),
          stillPresent: !!document.querySelector('.bubble[data-mid="502"], .bubble[data-mid="504"]')
        }))
      ).toEqual({ video: true, document: true, stillPresent: false });

      // Several scans and popup refreshes must not shrink the list.
      await popup.waitForTimeout(2200);
      const cards = await H.popupCards(popup);
      expect(cards.map((card) => card.id)).toEqual([
        "chat-501",
        "chat-502",
        "chat-503",
        "chat-504",
        "chat-505"
      ]);
      expect(cards.filter((card) => card.pending)).toHaveLength(5);
      expect(cards.find((card) => card.id === "chat-502").name).toBe("Slow Download");
      expect(cards.find((card) => card.id === "chat-504").name).toBe("Restricted Notes.pdf");
      await expect(popup.locator("#mediaCount")).toHaveText("5 items");

      // Opening the unmounted video from the popup asks Telegram's main-world
      // chat controller to jump to its message, then clicks the mounted bubble.
      await H.openPendingCard(popup, "chat-502");
      const resolved = await H.waitForResolvedCard(popup, "chat-502", 20000);
      expect(resolved.pending).toBe(false);
      expect(resolved.name).toBe("Slow Download.mp4");
      expect(resolved.meta).toBe("3 MB • Video • 00:32");
      expect(resolved.tag).toBe("MP4");

      const calls = await mock.evaluate(() => window.__mock.setPeerCalls);
      expect(calls).toContainEqual({ peerId: "-1427580135", lastMsgId: 502 });
      expect(await mock.evaluate(() => window.__mock.openMid)).toBe("502");
      expect(await mock.evaluate(() => !!document.querySelector('.bubble[data-mid="502"]'))).toBe(true);

      // The other detached item is still listed, and no duplicate viewer
      // record was created alongside the chat item.
      const after = await H.popupCards(popup);
      expect(after).toHaveLength(5);
      expect(after.find((card) => card.id === "chat-504").pending).toBe(true);
      expect(after.filter((card) => card.id.startsWith("viewer-"))).toEqual([]);
      await popup.screenshot({ path: testInfo.outputPath("popup-virtualized-retained.png"), fullPage: false });
    } finally {
      await env.close();
    }
  });

  test("does not turn a video poster into a photo while the player is still loading", async ({}, testInfo) => {
    const { env, mock, popup } = await setup();
    try {
      await mock.evaluate(() => {
        window.__mock.holdVideoSrc = true;
      });
      await H.openPendingCard(popup, "chat-501");
      await mock.waitForFunction(() => !!window.__mock.pendingVideoSrc, null, { timeout: 10000 });

      // The real viewer mounts a poster <img> before the <video> gets its
      // stream URL. Let a few scans and a popup refresh happen in that state.
      await popup.waitForTimeout(2000);
      let cards = await H.popupCards(popup);
      expect(cards).toHaveLength(5);
      const loading = cards.find((card) => card.id === "chat-501");
      expect(loading.pending).toBe(true);
      expect(loading.name).toBe("Protected Lecture [09-Jun-2026]");
      expect(loading.meta).toContain("Open in viewer to load");
      expect(cards.filter((card) => card.id.startsWith("viewer-"))).toEqual([]);

      // Once the stream source arrives, the item resolves as the real video.
      expect(await mock.evaluate(() => window.__mock.releaseVideoSrc())).toBe(true);
      const resolved = await H.waitForResolvedCard(popup, "chat-501", 20000);
      expect(resolved.pending).toBe(false);
      expect(resolved.name).toBe(MOCK_VIDEO_1);
      expect(resolved.meta).toBe("5 MB • Video • 00:14");
      expect(resolved.tag).toBe("MKV");
      cards = await H.popupCards(popup);
      expect(cards).toHaveLength(5);
      expect(cards.filter((card) => card.id.startsWith("viewer-"))).toEqual([]);
      expect(await mock.evaluate(() => window.__mock.openMid)).toBe("501");
    } finally {
      await env.close();
    }
  });

  test("updates an existing item when the viewer reopens with a fresh stream URL", async ({}, testInfo) => {
    const { env, mock, popup } = await setup();
    try {
      await H.openPendingCard(popup, "chat-501");
      await H.waitForResolvedCard(popup, "chat-501");
      const firstUrl = await popup.evaluate(
        () => globalThis.__teleSavePopup.state.page.media.find((item) => item.id === "chat-501").url
      );
      expect(firstUrl).toContain("mock-video-1");

      // Telegram invalidates file references and hands out a new stream URL
      // when an item is opened again.
      const secondUrl = await mock.evaluate(() => {
        window.__mock.closeViewer();
        const url = window.__mock.rotateStreamUrl("501");
        window.__mock.openViewer("501");
        return url;
      });
      expect(secondUrl).not.toBe(firstUrl);

      await expect
        .poll(
          () =>
            popup.evaluate(
              () => globalThis.__teleSavePopup.state.page.media.find((item) => item.id === "chat-501")?.url || ""
            ),
          { timeout: 10000 }
        )
        .toBe(secondUrl);

      const cards = await H.popupCards(popup);
      expect(cards.map((card) => card.id)).toEqual([
        "chat-501",
        "chat-502",
        "chat-503",
        "chat-504",
        "chat-505"
      ]);
      const record = await popup.evaluate(() => {
        const item = globalThis.__teleSavePopup.state.page.media.find((entry) => entry.id === "chat-501");
        return { pending: item.pending, kind: item.kind, fileName: item.fileName, size: item.size };
      });
      expect(record).toEqual({
        pending: false,
        kind: "video",
        fileName: MOCK_VIDEO_1,
        size: 5242880
      });

      // The refreshed URL is the one actually downloaded.
      await H.selectCard(popup, "chat-501");
      await popup.click("#downloadButton");
      const job = await H.waitForJob(popup, (item) => item.status === "completed" || item.status === "failed");
      expect(job.status).toBe("completed");
      expect(job.fileName).toBe(MOCK_VIDEO_1);
      expect(readFileSync(await H.waitForDownloadedFile(env.downloadDir, MOCK_VIDEO_1)).equals(H.videoBytes("mock-video-1"))).toBe(true);
    } finally {
      await env.close();
    }
  });

  test("explains HTML/redirect responses from the stream endpoint in plain language", async ({}, testInfo) => {
    const { env, popup } = await setup({
      fail: { "mock-video-1": 302 },
      failContentType: "text/html; charset=utf-8",
      failBody: "<!doctype html><html><body>302 Found</body></html>"
    });
    try {
      await H.openPendingCard(popup, "chat-501");
      await H.waitForResolvedCard(popup, "chat-501");
      await H.selectCard(popup, "chat-501");
      await popup.click("#downloadButton");

      const job = await H.waitForJob(popup, (item) => item.status === "failed" || item.status === "completed");
      expect(job.status).toBe("failed");
      expect(job.error).toBe("Telegram did not return the file. Reopen it in the viewer and try again.");
      expect(job.received).toBe(0);
      // The request really went through the page's own network stack.
      expect(env.scenario.requests.some((entry) => entry.id === "mock-video-1" && /^bytes=0-/.test(entry.range))).toBe(true);

      const row = popup.locator(`.media-job[data-job-id="${job.id}"]`);
      await expect(row.locator(".job-status")).toHaveText(
        "Telegram did not return the file. Reopen it in the viewer and try again."
      );
      await expect(row.locator(".job-action")).toHaveText(["Retry", "Dismiss"]);
      expect(await H.listFiles(env.downloadDir)).toEqual([]);
      await popup.screenshot({ path: testInfo.outputPath("popup-html-error.png"), fullPage: false });

      // Retrying while Telegram still serves HTML fails the same friendly way.
      await row.locator('.job-action[data-job-action="retry"]').click();
      const retried = await H.waitForJob(
        popup,
        (item) =>
          item.id === job.id &&
          item.status === "failed" &&
          item.received === 0 &&
          item.completedAt !== job.completedAt,
        { timeout: 20000 }
      );
      expect(retried.error).toBe("Telegram did not return the file. Reopen it in the viewer and try again.");
    } finally {
      await env.close();
    }
  });
});

test.describe("disconnected state", () => {
  test("shows an actionable message when no Telegram tab is open, then connects after opening Telegram Web", async ({}, testInfo) => {
    const env = await H.launchTeleSave();
    try {
      const popup = await env.openPopupPage();
      await popup.waitForFunction(() => document.getElementById("connectionIndicator")?.dataset.state === "disconnected", null, { timeout: 10000 });
      await expect(popup.locator("#connectionIndicator")).toHaveAttribute("title", "Telegram Web not connected");
      await expect(popup.locator("#mediaCount")).toHaveText("0 items");
      await expect(popup.locator(".empty-title")).toHaveText("Telegram Web isn't connected");
      await expect(popup.locator(".empty-text")).toHaveText("Open Telegram Web in this window, sign in, then reopen TeleSave.");
      await expect(popup.locator(".empty-action")).toHaveText("Open Telegram Web");
      await expect(popup.locator("#selectAllButton")).toBeDisabled();
      await expect(popup.locator("#downloadButton")).toBeDisabled();
      expect(await H.popupCards(popup)).toEqual([]);

      const [telegramPage] = await Promise.all([
        env.context.waitForEvent("page"),
        popup.locator(".empty-action").click()
      ]);
      await telegramPage.waitForLoadState("domcontentloaded");
      expect(telegramPage.url()).toBe("https://web.telegram.org/k/");

      // The popup closes itself after handing off to the new tab, like the
      // real action popup does.
      await expect.poll(() => popup.isClosed(), { timeout: 5000 }).toBe(true);

      // Playwright can miss the very first request of a tab opened by
      // chrome.tabs.create, so navigate the already-attached tab to the mock
      // chat instead (the URL above proves the popup opened Telegram Web).
      // Going through about:blank forces a full navigation (a direct goto to
      // MOCK_CHAT_URL would only change the hash of /k/).
      await telegramPage.goto("about:blank");
      await telegramPage.goto(H.MOCK_CHAT_URL, { waitUntil: "domcontentloaded" });
      await telegramPage.waitForFunction(() => window.__mock && window.__mock.ready, null, { timeout: 20000 });
      await telegramPage.evaluate(() => window.__mock.ready);

      // Opening the popup again now finds the Telegram tab.
      const reopened = await env.openPopupPage();
      await H.waitForPopupConnected(reopened);
      await expect(reopened.locator("#mediaCount")).toHaveText("5 items");
      await expect(reopened.locator("#connectionIndicator")).toHaveAttribute("title", "Connected to youtube-dl");
    } finally {
      await env.close();
    }
  });
});
