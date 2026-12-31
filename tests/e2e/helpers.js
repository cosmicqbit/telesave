/*
 * Shared E2E harness for TeleSave.
 *
 * Loads the unpacked extension in Playwright's Chromium, serves the Telegram
 * mock fixture (tests/fixtures/telegram-mock.html) under the real
 * https://web.telegram.org origin, and emulates Telegram's capped, ranged
 * stream endpoint entirely through request interception.
 */
const { chromium } = require("@playwright/test");
const { mkdtemp, mkdir, writeFile, readFile, readdir, stat, rm } = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const EXTENSION_ROOT = path.resolve(__dirname, "..", "..");
const FIXTURE_PATH = path.join(EXTENSION_ROOT, "tests", "fixtures", "telegram-mock.html");
const TELEGRAM_ORIGIN = "https://web.telegram.org";
const MOCK_CHAT_URL = TELEGRAM_ORIGIN + "/k/#-1427580135";

const VIDEO_TOTALS = {
  "mock-video-1": 5242880,
  "mock-video-2": 3145728
};

const PDF_NAME = "Restricted Notes.pdf";
const PDF_BYTES = (() => {
  const header = "%PDF-1.4\n% TeleSave mock fixture\n";
  const footer = "\n%%EOF\n";
  const size = 12288;
  const buf = Buffer.alloc(size, 0x20);
  buf.write(header, 0, "utf8");
  buf.write("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n", header.length, "utf8");
  buf.write("TeleSave fixture: restricted Telegram document.\n", 256, "utf8");
  buf.write(footer, size - footer.length, "utf8");
  return buf;
})();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, { timeout = 20000, interval = 100, label = "condition" } = {}) {
  const started = Date.now();
  let lastError = null;
  while (Date.now() - started < timeout) {
    try {
      const value = await predicate();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(interval);
  }
  const suffix = lastError ? ` (last error: ${lastError.message})` : "";
  throw new Error(`Timed out waiting for ${label}${suffix}`);
}

function createGate() {
  let release;
  const promise = new Promise((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function makeScenario(overrides) {
  return {
    chunkCap: 1500000,
    gates: {},
    fail: {},
    failContentType: "text/plain",
    failBody: "Telegram said no",
    failAfter: {},
    counts: {},
    requests: [],
    onStreamRequest: null,
    ...overrides
  };
}

const videoBufferCache = new Map();

function videoBytes(id) {
  if (videoBufferCache.has(id)) return videoBufferCache.get(id);
  const size = VIDEO_TOTALS[id];
  if (!size) throw new Error("Unknown mock video: " + id);
  const buf = Buffer.allocUnsafe(size);
  let x = (0x9e3779b9 ^ id.charCodeAt(id.length - 1)) >>> 0;
  let offset = 0;
  for (; offset + 4 <= size; offset += 4) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    buf.writeUInt32LE(x, offset);
  }
  for (; offset < size; offset += 1) buf[offset] = offset & 0xff;
  videoBufferCache.set(id, buf);
  return buf;
}

function rangeHeaders({ start, end, total, contentType }) {
  return {
    "content-type": contentType,
    "content-length": String(end - start + 1),
    "accept-ranges": "bytes",
    "content-range": `bytes ${start}-${end}/${total}`,
    "cache-control": "no-store"
  };
}

async function launchTeleSave(overrides) {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "telesave-e2e-"));
  const userDataDir = path.join(tmpDir, "profile");
  const downloadDir = path.join(tmpDir, "Downloads");
  await mkdir(path.join(userDataDir, "Default"), { recursive: true });
  await mkdir(downloadDir, { recursive: true });
  await writeFile(path.join(userDataDir, "Default", "Preferences"), JSON.stringify({
    download: {
      default_directory: downloadDir,
      prompt_for_download: false,
      directory_upgrade: true
    },
    savefile: { default_directory: downloadDir },
    profile: {
      default_content_setting_values: { automatic_downloads: 1 }
    }
  }));

  const scenario = makeScenario(overrides);
  const requestsLog = [];
  const fixtureHtml = await readFile(FIXTURE_PATH, "utf8");

  const context = await chromium.launchPersistentContext(userDataDir, {
    headless: true,
    channel: "chromium",
    acceptDownloads: true,
    args: [
      `--disable-extensions-except=${EXTENSION_ROOT}`,
      `--load-extension=${EXTENSION_ROOT}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-features=Translate,MediaRouter",
      "--autoplay-policy=document-user-activation-required"
    ],
    viewport: { width: 1280, height: 900 }
  });

  let [serviceWorker] = context.serviceWorkers();
  if (!serviceWorker) serviceWorker = await context.waitForEvent("serviceworker", { timeout: 20000 });
  const extensionId = new URL(serviceWorker.url()).host;

  // Playwright normally intercepts downloads and renames them to GUIDs.
  // Switch Chromium back to its native download handling so the profile's
  // download.default_directory and chrome.downloads' filename/subfolder
  // arguments behave exactly as they do for real users.
  const browserInstance = context._browser || (typeof context.browser === "function" ? context.browser() : null);
  if (!browserInstance || typeof browserInstance.newBrowserCDPSession !== "function") {
    throw new Error("Playwright internals changed: cannot reach the browser CDP session to enable native downloads");
  }
  const browserCdp = await browserInstance.newBrowserCDPSession();
  await browserCdp.send("Browser.setDownloadBehavior", { behavior: "default" });
  await browserCdp.detach().catch(() => {});

  await context.route("https://web.telegram.org/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    try {
      if (request.method() === "GET" && (url.pathname === "/k/" || url.pathname === "/k" || url.pathname === "/")) {
        return await route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: fixtureHtml });
      }
      if (url.pathname.startsWith("/k/stream/")) {
        return await handleStreamRequest(route, request, url, scenario, requestsLog);
      }
      if (url.pathname.startsWith("/k/file/")) {
        return await handleFileRequest(route, request, url, scenario, requestsLog);
      }
      return await route.fulfill({ status: 404, contentType: "text/plain", body: "Not found" });
    } catch (error) {
      // The page aborted the request (canceled download) or the context is closing.
    }
  });

  await context.route("https://example.com/**", (route) =>
    route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><title>Example</title><h1>Example</h1>" })
  );

  return {
    context,
    serviceWorker,
    extensionId,
    scenario,
    tmpDir,
    downloadDir,
    requestsLog,
    async openMockPage() {
      const page = await context.newPage();
      page.on("pageerror", (error) => console.log("[mock pageerror]", error.message));
      await page.goto(MOCK_CHAT_URL, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => window.__mock && window.__mock.ready, null, { timeout: 20000 });
      await page.evaluate(() => window.__mock.ready);
      // Wait for the content script to finish its first scan.
      await waitFor(async () => {
        const popupProbe = await page.evaluate(() => !!document.getElementById("telesave-content-style"));
        return popupProbe;
      }, { label: "content script boot" });
      return page;
    },
    async openPopupPage(viewport) {
      const page = await context.newPage();
      await page.setViewportSize(viewport || { width: 404, height: 640 });
      page.on("pageerror", (error) => console.log("[popup pageerror]", error.message));
      await page.goto(`chrome-extension://${extensionId}/popup/popup.html`, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => !!globalThis.__teleSavePopup, null, { timeout: 10000 });
      return page;
    },
    async close() {
      for (const gate of Object.values(scenario.gates)) {
        try {
          gate.release();
        } catch (error) {
          // Ignore.
        }
      }
      await context.close().catch(() => {});
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  };
}

async function handleStreamRequest(route, request, url, scenario, requestsLog) {
  const encoded = url.pathname.slice("/k/stream/".length);
  let meta;
  try {
    meta = JSON.parse(decodeURIComponent(encoded));
  } catch (error) {
    return route.fulfill({ status: 400, contentType: "text/plain", body: "bad stream metadata" });
  }
  const id = meta.location && meta.location.id;
  const total = Number(meta.size);
  const headers = request.headers();
  const rangeHeader = headers.range || headers.Range || "";
  const entry = {
    id,
    range: rangeHeader,
    method: request.method(),
    resourceType: request.resourceType(),
    at: Date.now()
  };
  scenario.requests.push(entry);
  requestsLog.push(entry);
  scenario.counts[id] = (scenario.counts[id] || 0) + 1;
  const count = scenario.counts[id];

  if (scenario.onStreamRequest) await scenario.onStreamRequest(entry, count);

  if (scenario.fail && scenario.fail[id] && count >= (scenario.failFrom || 1)) {
    return route.fulfill({
      status: scenario.fail[id],
      contentType: scenario.failContentType || "text/plain",
      body: scenario.failBody || "Telegram said no"
    });
  }
  if (scenario.failAfter && scenario.failAfter[id] != null && count > scenario.failAfter[id]) {
    return route.fulfill({ status: 403, contentType: "text/plain", body: "Telegram said no" });
  }

  const gate = scenario.gates[id];
  if (gate && count >= (gate.fromRequest || 1)) {
    if (gate.onHit) gate.onHit(count);
    await gate.promise;
  }
  if (scenario.requestDelayMs) await sleep(scenario.requestDelayMs);

  const buf = videoBytes(id);
  let start = 0;
  let end = total - 1;
  const match = /^bytes=(\d+)-(\d+)?$/.exec(rangeHeader.trim());
  if (match) {
    start = Number(match[1]);
    if (match[2] != null) end = Math.min(Number(match[2]), total - 1);
  }
  const cap = (scenario.capFor && scenario.capFor[id]) || scenario.chunkCap || 1500000;
  end = Math.min(end, total - 1, start + cap - 1);
  if (start >= total) {
    return route.fulfill({ status: 416, headers: { "content-range": `bytes */${total}` }, body: "" });
  }

  scenario.served = scenario.served || {};
  scenario.served[id] = (scenario.served[id] || 0) + (end - start + 1);

  const responseHeaders = rangeHeaders({
    start,
    end,
    total,
    contentType: meta.mimeType || "application/octet-stream"
  });
  return route.fulfill({ status: 206, headers: responseHeaders, body: buf.subarray(start, end + 1) });
}

async function handleFileRequest(route, request, url, scenario, requestsLog) {
  const headers = request.headers();
  const rangeHeader = headers.range || headers.Range || "";
  const total = PDF_BYTES.length;
  requestsLog.push({ id: "pdf", range: rangeHeader, resourceType: request.resourceType(), at: Date.now() });
  let start = 0;
  let end = total - 1;
  const match = /^bytes=(\d+)-(\d+)?$/.exec(rangeHeader.trim());
  if (match) {
    start = Number(match[1]);
    if (match[2] != null) end = Math.min(Number(match[2]), total - 1);
  }
  const responseHeaders = rangeHeaders({
    start,
    end,
    total,
    contentType: "application/pdf"
  });
  return route.fulfill({ status: 206, headers: responseHeaders, body: PDF_BYTES.subarray(start, end + 1) });
}

// ---------------------------------------------------------------------------
// Popup helpers
// ---------------------------------------------------------------------------

async function waitForPopupConnected(popup, timeout = 15000) {
  await popup.waitForFunction(
    () => document.getElementById("connectionIndicator")?.dataset.state === "connected",
    null,
    { timeout }
  );
}

async function popupCards(popup) {
  return popup.evaluate(() =>
    Array.from(document.querySelectorAll("#mediaList .media-card")).map((card) => ({
      id: card.dataset.mediaId,
      name: card.querySelector(".media-name")?.textContent || "",
      meta: card.querySelector(".media-meta")?.textContent || "",
      tag: card.querySelector(".media-tag")?.textContent || "",
      selected: card.classList.contains("is-selected"),
      pending: card.classList.contains("is-pending"),
      hasPreviewImg: !!card.querySelector(".thumb img")
    }))
  );
}

async function popupJobs(popup) {
  return popup.evaluate(() => globalThis.__teleSavePopup.state.jobs.map((job) => ({ ...job })));
}

async function waitForJob(popup, predicate, { timeout = 30000, label = "job state" } = {}) {
  return waitFor(async () => {
    const jobs = await popupJobs(popup);
    const found = jobs.find(predicate);
    return found || null;
  }, { timeout, label });
}

async function selectCard(popup, mediaId) {
  await popup.click(`#mediaList .media-card[data-media-id="${mediaId}"] .media-main`);
}

async function openPendingCard(popup, mediaId) {
  await popup.click(`#mediaList .media-card[data-media-id="${mediaId}"] .media-main`);
}

async function waitForResolvedCard(popup, mediaId, timeout = 15000) {
  await waitFor(
    async () => {
      const cards = await popupCards(popup);
      const card = cards.find((item) => item.id === mediaId);
      return card && !card.pending ? card : null;
    },
    { timeout, label: `card ${mediaId} to resolve` }
  );
  return (await popupCards(popup)).find((item) => item.id === mediaId);
}

async function listFiles(dir, base = dir) {
  const out = [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await listFiles(full, base)));
    else out.push(path.relative(base, full));
  }
  return out.sort();
}

async function waitForDownloadedFile(downloadDir, relativeName, timeout = 30000) {
  return waitFor(async () => {
    const files = await listFiles(downloadDir);
    const match = files.find((name) => name === relativeName || name === relativeName.replace(/\//g, path.sep));
    if (!match) return null;
    // Wait until the .crdownload rename is complete and the file stops growing.
    const full = path.join(downloadDir, match);
    const first = await stat(full);
    await sleep(80);
    const second = await stat(full);
    if (first.size === 0 || first.size !== second.size) return null;
    return full;
  }, { timeout, label: `downloaded file ${relativeName}` });
}

module.exports = {
  EXTENSION_ROOT,
  FIXTURE_PATH,
  MOCK_CHAT_URL,
  PDF_NAME,
  PDF_BYTES,
  VIDEO_TOTALS,
  TELEGRAM_ORIGIN,
  createGate,
  waitFor,
  sleep,
  launchTeleSave,
  videoBytes,
  waitForPopupConnected,
  popupCards,
  popupJobs,
  waitForJob,
  selectCard,
  openPendingCard,
  waitForResolvedCard,
  listFiles,
  waitForDownloadedFile
};
