/*
 * Popup preview tests (no extension required).
 *
 * popup.html?preview=1 loads popup/preview-shim.js when opened outside the
 * extension, so the real popup markup, styles and logic can be exercised for
 * every connection state from a plain file:// page.
 */
const { test, expect } = require("@playwright/test");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const POPUP_URL = pathToFileURL(path.resolve(__dirname, "..", "..", "popup", "popup.html")).href;
const PREVIEW_TIMEOUT = 15000;

async function openPreview(browser, query) {
  const context = await browser.newContext({ viewport: { width: 404, height: 640 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  await page.goto(POPUP_URL + (query || "?preview=1"), { waitUntil: "load" });
  await page.waitForFunction(() => !!globalThis.__teleSavePopup, null, { timeout: PREVIEW_TIMEOUT });
  return { context, page, errors };
}

async function waitConnected(page) {
  await page.waitForFunction(
    () => document.getElementById("connectionIndicator")?.dataset.state === "connected",
    null,
    { timeout: PREVIEW_TIMEOUT }
  );
}

async function previewJobs(page) {
  return page.evaluate(() => globalThis.__teleSavePopup.state.jobs.map((job) => ({ ...job })));
}

async function waitForJobs(page, predicate, timeout = 20000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const jobs = await previewJobs(page);
    if (predicate(jobs)) return jobs;
    await page.waitForTimeout(120);
  }
  throw new Error("Timed out waiting for preview jobs");
}

test("connected preview lists sample media with selection and simulated downloads", async ({ browser }) => {
  const { context, page, errors } = await openPreview(browser, "?preview=1");
  try {
    await waitConnected(page);
    await expect(page.locator("#mediaCount")).toHaveText("3 items");
    await expect(page.locator("#connectionIndicator")).toHaveAttribute("title", "Connected to youtube-dl");
    await expect(page.locator("#connectionIndicator")).toHaveAttribute("aria-label", "Connected to youtube-dl");
    await expect(page.locator("#connectionPill")).toHaveCount(0);
    await expect(page.locator("#connectionText")).toHaveCount(0);
    await expect(page.locator("#filters")).toHaveCount(0);
    await expect(page.locator(".filter-chip")).toHaveCount(0);

    const cards = await page.evaluate(() =>
      Array.from(document.querySelectorAll("#mediaList .media-card")).map((card) => ({
        id: card.dataset.mediaId,
        name: card.querySelector(".media-name")?.textContent,
        meta: card.querySelector(".media-meta")?.textContent,
        tag: card.querySelector(".media-tag")?.textContent,
        tagClass: card.querySelector(".media-tag")?.className,
        hasImg: !!card.querySelector(".thumb img"),
        selected: card.classList.contains("is-selected"),
        pending: card.classList.contains("is-pending")
      }))
    );
    expect(cards).toEqual([
      {
        id: "demo-photo",
        name: "Sunset over the lake.jpg",
        meta: "2.3 MB • Image",
        tag: "JPG",
        tagClass: "media-tag",
        hasImg: true,
        selected: false,
        pending: false
      },
      {
        id: "demo-video",
        name: "103) [Mock Test] MOCK TEST 1 - Gopal Verma Sir [09-Jun-2026].mkv",
        meta: "168 MB • Video • 18:59",
        tag: "MKV",
        tagClass: "media-tag",
        hasImg: true,
        selected: false,
        pending: false
      },
      {
        id: "demo-pdf",
        name: "Physics Notes - Rotational Motion.pdf",
        meta: "4.8 MB • PDF",
        tag: "PDF",
        tagClass: "media-tag media-tag-pdf",
        hasImg: false,
        selected: false,
        pending: false
      }
    ]);

    // Rows are compact, sit flush inside one bordered list, and use subtle
    // dividers instead of separate cards with gaps around them.
    const rowLayout = await page.evaluate(() => {
      const list = document.getElementById("mediaList");
      const listStyle = getComputedStyle(list);
      const cards = Array.from(list.querySelectorAll(".media-card"));
      const first = cards[0].getBoundingClientRect();
      const second = cards[1].getBoundingClientRect();
      const secondStyle = getComputedStyle(cards[1]);
      return {
        gap: second.top - first.bottom,
        rowHeight: first.height,
        listPaddingTop: parseFloat(listStyle.paddingTop),
        listPaddingBottom: parseFloat(listStyle.paddingBottom),
        dividerWidth: parseFloat(secondStyle.borderTopWidth)
      };
    });
    expect(Math.abs(rowLayout.gap)).toBeLessThan(1);
    expect(rowLayout.rowHeight).toBeLessThanOrEqual(58);
    expect(rowLayout.listPaddingTop).toBe(0);
    expect(rowLayout.listPaddingBottom).toBe(0);
    expect(rowLayout.dividerWidth).toBeGreaterThanOrEqual(1);

    // Nothing selected initially.
    await expect(page.locator("#selectAllButton")).toBeEnabled();
    await expect(page.locator("#selectAllButton")).toHaveText("Select all");
    await expect(page.locator("#downloadButton")).toBeDisabled();
    await expect(page.locator("#downloadButtonLabel")).toHaveText("Download selected");

    // Select all, then deselect one card.
    await page.click("#selectAllButton");
    await expect(page.locator("#selectAllButton")).toHaveText("Clear selection");
    await expect(page.locator("#downloadButtonLabel")).toHaveText("Download selected (3)");
    await expect(page.locator("#downloadButton")).toBeEnabled();
    await page.click('#mediaList .media-card[data-media-id="demo-pdf"] .media-main');
    await expect(page.locator("#downloadButtonLabel")).toHaveText("Download selected (2)");
    await expect(page.locator("#selectAllButton")).toHaveText("Select all");
    await page.click('#mediaList .media-card[data-media-id="demo-pdf"] .media-main');
    await expect(page.locator("#downloadButtonLabel")).toHaveText("Download selected (3)");

    await page.click("#downloadButton");
    await expect(page.locator("#noticeBanner")).toHaveText(
      "3 downloads added. You can close this popup — they’ll keep going."
    );
    // There is no separate downloads panel: each media card carries its own
    // progress bar, status and actions.
    await expect(page.locator("#downloadsPanel")).toHaveCount(0);
    await expect(page.locator(".media-card[data-status]")).toHaveCount(3);
    await expect(page.locator("#clearFinishedButton")).toBeHidden();

    // The preview shim advances sample jobs from queued -> fetching -> saving
    // -> completed, exercising every progress state in the real popup code.
    await page.waitForSelector('.media-card[data-status="fetching"]', { timeout: 5000 });
    const activeCard = page.locator('.media-card[data-status="fetching"]').first();
    await expect(activeCard.locator(".job-percent")).not.toHaveText("Queued");
    await expect(activeCard.locator(".job-action")).toHaveText("Cancel");
    const barNow = Number(await activeCard.locator(".job-bar").getAttribute("aria-valuenow"));
    expect(barNow).toBeGreaterThanOrEqual(0);
    expect(barNow).toBeLessThanOrEqual(100);

    await page.screenshot({ path: test.info().outputPath("preview-downloads-active.png") });

    const finished = await waitForJobs(page, (jobs) => jobs.length === 3 && jobs.every((job) => job.status === "completed"));
    expect(finished.map((job) => job.status)).toEqual(["completed", "completed", "completed"]);
    await expect(page.locator('.media-card[data-status="completed"]')).toHaveCount(3);
    await expect(page.locator(".job-status")).toHaveText([
      "Saved to Downloads",
      "Saved to Downloads",
      "Saved to Downloads"
    ]);
    await expect(page.locator("#clearFinishedButton")).toBeVisible();
    await expect(page.locator("#downloadButton")).toBeDisabled();
    await expect(page.locator(".media-card.is-selected")).toHaveCount(0);

    await page.screenshot({ path: test.info().outputPath("preview-downloads-finished.png"), fullPage: false });

    // Show-in-folder is wired to chrome.downloads.show and stays inert here.
    await page.locator(".job-action[data-job-action='show']").first().click();

    // Clear finished removes every completed job and restores plain cards.
    await page.click("#clearFinishedButton");
    await expect(page.locator(".media-card[data-status]")).toHaveCount(0);
    await expect(page.locator("#clearFinishedButton")).toBeHidden();
    expect(await previewJobs(page)).toEqual([]);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
});

test("pending preview items open in the viewer and resolve into selectable media", async ({ browser }) => {
  const { context, page, errors } = await openPreview(browser, "?preview=1&mode=pending");
  try {
    await waitConnected(page);
    await expect(page.locator("#mediaCount")).toHaveText("3 items");
    const pendingCard = page.locator('#mediaList .media-card[data-media-id="chat-4294973646"]');
    await expect(pendingCard).toHaveClass(/is-pending/);
    await expect(pendingCard.locator(".media-name")).toHaveText("MOCK TEST 2 - Motion in a Plane");
    await expect(pendingCard.locator(".media-meta")).toHaveText("14:39 • Open in viewer to load");
    await expect(pendingCard.locator(".media-tag")).toHaveText("Open");
    await expect(pendingCard.locator(".check.is-pending")).toHaveCount(1);
    await expect(pendingCard.locator(".media-main")).toHaveAttribute(
      "aria-label",
      "Open MOCK TEST 2 - Motion in a Plane in the Telegram viewer"
    );

    // Pending items cannot be selected; the ready ones can.
    await page.click("#selectAllButton");
    await expect(page.locator("#downloadButtonLabel")).toHaveText("Download selected (2)");
    await page.click("#selectAllButton");
    await expect(page.locator("#downloadButtonLabel")).toHaveText("Download selected");

    await pendingCard.locator(".media-main").click();
    await expect(page.locator("#noticeBanner")).toHaveText(
      "Opened in Telegram. TeleSave is loading it — this can take a moment for large videos."
    );

    // The shim resolves the pending item after ~850ms, picked up by polling.
    await expect(pendingCard).not.toHaveClass(/is-pending/, { timeout: 5000 });
    await expect(pendingCard.locator(".media-name")).toHaveText(
      "102) [Mock Test] MOCK TEST 2 - Gopal Verma Sir [09-Jun-2026].mkv"
    );
    await expect(pendingCard.locator(".media-meta")).toHaveText("138 MB • Video • 14:39");
    await expect(pendingCard.locator(".media-tag")).toHaveText("MKV");
    await page.click("#selectAllButton");
    await expect(page.locator("#downloadButtonLabel")).toHaveText("Download selected (3)");
    await page.screenshot({ path: test.info().outputPath("preview-pending-resolved.png") });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
});

test("empty, unreachable, no-tab and other-site preview states explain what to do", async ({ browser }) => {
  // mode=empty: connected chat without media, including per-filter empty states.
  {
    const { context, page, errors } = await openPreview(browser, "?preview=1&mode=empty");
    try {
      await waitConnected(page);
      await expect(page.locator("#mediaCount")).toHaveText("0 items");
      await expect(page.locator("#mediaList")).toBeHidden();
      await expect(page.locator(".empty-title")).toHaveText("No media found yet");
      await expect(page.locator(".empty-text")).toHaveText(
        "Open a chat with photos, videos, or files. Protected videos appear here after you open them in the media viewer."
      );
      await expect(page.locator(".empty-action")).toHaveCount(0);
      await expect(page.locator("#selectAllButton")).toBeDisabled();
      await expect(page.locator("#downloadButton")).toBeDisabled();
      await expect(page.locator("#filters")).toHaveCount(0);
      await page.screenshot({ path: test.info().outputPath("preview-empty.png") });
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }

  // mode=unreachable: Telegram tab exists, content script does not answer.
  {
    const { context, page, errors } = await openPreview(browser, "?preview=1&mode=unreachable");
    try {
      await page.waitForFunction(() => document.getElementById("connectionIndicator")?.dataset.state === "disconnected");
      await expect(page.locator("#connectionIndicator")).toHaveAttribute("title", "Telegram Web not connected");
      await expect(page.locator("#connectionIndicator")).toHaveAttribute("aria-label", "Telegram Web not connected");
      await expect(page.locator(".empty-title")).toHaveText("Telegram Web isn't connected");
      await expect(page.locator(".empty-text")).toHaveText(
        "Telegram Web is still loading, or TeleSave was just installed. Reload the Telegram tab to connect."
      );
      await expect(page.locator(".empty-action")).toHaveText("Reload Telegram tab");
      await expect(page.locator(".empty-action")).toBeEnabled();
      await page.screenshot({ path: test.info().outputPath("preview-unreachable.png") });

      // Clicking the action reloads the tab and reconnects after the retry delay.
      await page.click(".empty-action");
      await page.waitForFunction(
        () => document.getElementById("connectionIndicator")?.dataset.state === "connected",
        null,
        { timeout: 5000 }
      );
      await expect(page.locator("#mediaCount")).toHaveText("3 items");
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }

  // mode=no-tab and mode=other-site both offer to open Telegram Web.
  for (const mode of ["no-tab", "other-site"]) {
    const { context, page, errors } = await openPreview(browser, "?preview=1&mode=" + mode);
    try {
      await page.waitForFunction(() => document.getElementById("connectionIndicator")?.dataset.state === "disconnected");
      await expect(page.locator(".empty-title")).toHaveText("Telegram Web isn't connected");
      await expect(page.locator(".empty-text")).toHaveText(
        "Open Telegram Web in this window, sign in, then reopen TeleSave."
      );
      await expect(page.locator(".empty-action")).toHaveText("Open Telegram Web");
      await expect(page.locator("#mediaCount")).toHaveText("0 items");
      await expect(page.locator("#mediaList")).toBeHidden();
      await expect(page.locator("#downloadButton")).toBeDisabled();
      await expect(page.locator("#selectAllButton")).toBeDisabled();
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }
});

test("settings popover, preference hints and keyboard behaviour work in the preview", async ({ browser }) => {
  const { context, page, errors } = await openPreview(browser, "?preview=1");
  try {
    await waitConnected(page);

    // Popover opens, traps nothing, closes on outside click.
    const popover = page.locator("#settingsPopover");
    const settingsButton = page.locator("#settingsButton");
    await expect(popover).toBeHidden();
    await expect(settingsButton).toHaveAttribute("aria-expanded", "false");
    await settingsButton.click();
    await expect(popover).toBeVisible();
    await expect(settingsButton).toHaveAttribute("aria-expanded", "true");
    await expect(popover.locator("h2")).toHaveText("Settings");
    await expect(popover.locator(".settings-meta")).toHaveText("Telegram media downloader");
    await expect(popover.locator(".version-chip")).toHaveText("v1.0.0");
    await expect(popover.locator(".settings-about")).toHaveText("Free and open source under the MIT license.");
    await expect(page.locator(".brand-text p")).toHaveCount(0);
    const popoverLayout = await popover.evaluate((node) => {
      const about = node.querySelector(".settings-about");
      const range = document.createRange();
      range.selectNodeContents(about);
      return { width: node.getBoundingClientRect().width, aboutLines: range.getClientRects().length };
    });
    expect(popoverLayout.width).toBeGreaterThanOrEqual(300);
    expect(popoverLayout.aboutLines).toBe(1);
    await page.screenshot({ path: test.info().outputPath("preview-settings-open.png") });

    await page.locator("#mediaHeading").click({ position: { x: 4, y: 10 } });
    await expect(popover).toBeHidden();
    await expect(settingsButton).toHaveAttribute("aria-expanded", "false");

    // Escape closes and returns focus to the gear button.
    await settingsButton.click();
    await expect(popover).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(popover).toBeHidden();
    await expect(settingsButton).toBeFocused();

    // The inline button toggle persists through chrome.storage.local.
    await settingsButton.click();
    const inlineSwitch = page.locator("label.switch-small:has(#showInlineButtons) .switch-track");
    await expect(page.locator("#showInlineButtons")).toBeChecked();
    await inlineSwitch.click();
    await expect(page.locator("#showInlineButtons")).not.toBeChecked();
    let stored = await page.evaluate(() => chrome.storage.local.get("settings"));
    expect(stored.settings.showInlineButtons).toBe(false);
    await inlineSwitch.click();
    await expect(page.locator("#showInlineButtons")).toBeChecked();
    stored = await page.evaluate(() => chrome.storage.local.get("settings"));
    expect(stored.settings.showInlineButtons).toBe(true);
    await page.keyboard.press("Escape");

    // Save location lives inside the settings popover, and the original-quality
    // toggle has been removed so files are always saved exactly as sent.
    await page.click("#settingsButton");
    await expect(page.locator("#saveLocation")).toBeVisible();
    await expect(page.locator("#originalQuality")).toHaveCount(0);
    await expect(page.locator(".preferences")).toHaveCount(0);
    await expect(page.locator("#saveLocationHint")).toHaveText("Saved directly to your Downloads folder.");
    await page.selectOption("#saveLocation", "telesave");
    await expect(page.locator("#saveLocationHint")).toHaveText("Saved in a TeleSave folder inside Downloads.");
    expect((await page.evaluate(() => chrome.storage.local.get("settings"))).settings.saveLocation).toBe("telesave");
    await page.selectOption("#saveLocation", "ask");
    await expect(page.locator("#saveLocationHint")).toHaveText("Chrome asks where to save each file.");
    await page.selectOption("#saveLocation", "downloads");
    await expect(page.locator("#saveLocationHint")).toHaveText("Saved directly to your Downloads folder.");
    await page.keyboard.press("Escape");
    await expect(page.locator("#settingsPopover")).toBeHidden();

    // Keyboard selection: card main buttons respond to Enter and Space.
    await page.focus('#mediaList .media-card[data-media-id="demo-photo"] .media-main');
    await page.keyboard.press("Enter");
    await expect(page.locator("#downloadButtonLabel")).toHaveText("Download selected (1)");
    await expect(page.locator('#mediaList .media-card[data-media-id="demo-photo"] .media-main')).toHaveAttribute("aria-pressed", "true");
    await page.keyboard.press("Space");
    await expect(page.locator("#downloadButtonLabel")).toHaveText("Download selected");
    await expect(page.locator('#mediaList .media-card[data-media-id="demo-photo"] .media-main')).toHaveAttribute("aria-pressed", "false");

    // Footer notice and filter tabs are gone; selection labels stay on one
    // line and the controls fit within the popup.
    await expect(page.locator(".footer-note")).toHaveCount(0);
    await expect(page.locator("#filters")).toHaveCount(0);
    await expect(page.locator("#app")).toBeVisible();
    const layout = await page.evaluate(() => {
      const textRects = (id) => {
        const node = document.getElementById(id);
        const range = document.createRange();
        range.selectNodeContents(node);
        return range.getClientRects().length;
      };
      const button = document.getElementById("downloadButton").getBoundingClientRect();
      return {
        innerWidth: window.innerWidth,
        scrollWidth: document.documentElement.scrollWidth,
        bodyClientWidth: document.body.clientWidth,
        selectLabelLines: textRects("selectAllButton"),
        downloadLabelLines: textRects("downloadButtonLabel"),
        downloadHeight: button.height,
        selectionOverflow: document.querySelector(".selection-row").scrollWidth > document.querySelector(".selection-row").clientWidth
      };
    });
    expect(layout.scrollWidth).toBe(layout.innerWidth);
    expect(layout.bodyClientWidth).toBe(404);
    expect(layout.selectLabelLines).toBe(1);
    expect(layout.downloadLabelLines).toBe(1);
    expect(layout.downloadHeight).toBeLessThanOrEqual(36);
    expect(layout.selectionOverflow).toBe(false);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
});

test("preview with sample jobs shows active, completed and failed downloads on their cards", async ({ browser }) => {
  const { context, page, errors } = await openPreview(browser, "?preview=1&jobs=1");
  try {
    await waitConnected(page);
    await expect(page.locator("#downloadsPanel")).toHaveCount(0);
    await expect(page.locator(".media-card[data-status]")).toHaveCount(3);
    await expect(page.locator(".media-card")).toHaveCount(3);

    const videoCard = page.locator('#mediaList .media-card[data-media-id="demo-video"]');
    await expect(videoCard).toHaveAttribute("data-status", "fetching");
    await expect(videoCard.locator(".job-percent")).toHaveText("62%");
    await expect(videoCard.locator(".job-status")).toHaveText("104 MB of 168 MB");
    await expect(videoCard.locator(".job-action")).toHaveText("Cancel");
    await expect(videoCard.locator(".media-quick-download")).toBeHidden();

    const pdfCard = page.locator('#mediaList .media-card[data-media-id="demo-pdf"]');
    await expect(pdfCard).toHaveAttribute("data-status", "completed");
    await expect(pdfCard.locator(".job-percent")).toHaveText("Done");
    await expect(pdfCard.locator(".job-status")).toHaveText("Saved to Downloads");
    await expect(pdfCard.locator(".job-action")).toHaveText(["Show in folder", "Dismiss"]);
    await expect(pdfCard.locator(".media-quick-download")).toBeHidden();

    const photoCard = page.locator('#mediaList .media-card[data-media-id="demo-photo"]');
    await expect(photoCard).toHaveAttribute("data-status", "failed");
    await expect(photoCard.locator(".job-percent")).toHaveText("Failed");
    await expect(photoCard.locator(".job-status")).toHaveText(
      "Telegram would not return this file. Reopen it in the viewer and try again."
    );
    await expect(photoCard.locator(".job-action")).toHaveText(["Retry", "Dismiss"]);
    await expect(page.locator("#clearFinishedButton")).toBeVisible();
    const clearLines = await page.evaluate(() => {
      const node = document.getElementById("clearFinishedButton");
      const range = document.createRange();
      range.selectNodeContents(node);
      const row = document.querySelector(".selection-row");
      return {
        lines: range.getClientRects().length,
        rowHeight: row.getBoundingClientRect().height,
        overflow: row.scrollWidth > row.clientWidth
      };
    });
    expect(clearLines.lines).toBe(1);
    expect(clearLines.rowHeight).toBeLessThanOrEqual(36);
    expect(clearLines.overflow).toBe(false);
    await page.screenshot({ path: test.info().outputPath("preview-sample-jobs.png") });

    // Retrying the failed job restarts its simulation on the same card.
    await photoCard.locator('.job-action[data-job-action="retry"]').click();
    await expect(photoCard).not.toHaveAttribute("data-status", "failed");
    const afterRetry = await waitForJobs(
      page,
      (jobs) => jobs.find((job) => job.id === "preview-job-failed")?.status === "completed",
      20000
    );
    expect(afterRetry.find((job) => job.id === "preview-job-failed").completedAt).toBeGreaterThan(0);
    await expect(photoCard.locator(".job-percent")).toHaveText("Done");

    // Cancelling the active job turns its card into a finished, dismissible one.
    await videoCard.locator('.job-action[data-job-action="cancel"]').click();
    await expect(videoCard).toHaveAttribute("data-status", "cancelled");
    await expect(videoCard.locator(".job-percent")).toHaveText("Canceled");
    await expect(videoCard.locator(".job-action")).toHaveText(["Retry", "Dismiss"]);

    await videoCard.locator('.job-action[data-job-action="dismiss"]').click();
    await expect(videoCard).not.toHaveAttribute("data-status");
    await expect(page.locator(".media-card[data-status]")).toHaveCount(2);
    expect(await previewJobs(page)).toHaveLength(2);
    const remaining = await previewJobs(page);
    expect(remaining.map((job) => job.id).sort()).toEqual(["preview-job-done", "preview-job-failed"]);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
});
