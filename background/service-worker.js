/*
 * TeleSave background service worker.
 *
 * Owns the download queue, persists job state in session storage, and
 * coordinates the content script (network fetch), offscreen document (disk
 * assembly) and chrome.downloads (final save).
 */
importScripts("../shared/media-utils.js");

const U = globalThis.TeleSaveUtils;
const OFFSCREEN_DOCUMENT = "offscreen/offscreen.html";
const MAX_CONCURRENT_JOBS = 2;
const MAX_RETAINED_JOBS = 30;
const ACTIVE_STATUSES = new Set(["queued", "fetching", "saving"]);
const ALLOWED_URL_PROTOCOLS = new Set(["http:", "https:", "blob:"]);
const ALLOWED_KINDS = new Set(["photo", "video", "audio", "document"]);

/** @type {Map<string, any>} */
const jobs = new Map();
/** @type {Map<string, Array<{resolve: Function, timer: any}>>} */
const savingWaiters = new Map();
const queue = [];
let runningCount = 0;
let initialized = false;
let initPromise;
let creatingOffscreen = null;
let persistTimer = null;
let broadcastTimer = null;
let lastBroadcastAt = 0;
let offscreenCloseTimer = null;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// A queue slot stays occupied until the job is really finished, including the
// brief "saving" hand-off to chrome.downloads. Otherwise the next queued job
// could start while a previous job still reports "saving".
function notifyJobSettled(job, force) {
  if (!job) return;
  if (!force && job.status === "saving") return;
  const waiters = savingWaiters.get(job.id);
  if (!waiters) return;
  savingWaiters.delete(job.id);
  for (const waiter of waiters) {
    clearInterval(waiter.timer);
    waiter.resolve();
  }
}

function waitForSavingToSettle(job) {
  if (job.status !== "saving" || job.downloadId == null) return Promise.resolve();
  return new Promise((resolve) => {
    const waiter = { resolve, timer: null };
    const waiters = savingWaiters.get(job.id) || [];
    waiters.push(waiter);
    savingWaiters.set(job.id, waiters);
    const startedAt = Date.now();
    waiter.timer = setInterval(async () => {
      if (job.status !== "saving" || jobs.get(job.id) !== job) {
        notifyJobSettled(job, true);
        return;
      }
      // Safety net: the downloads.onChanged event is the normal path, but
      // checking here keeps a slot from being held forever if it is missed.
      if (Date.now() - startedAt > 60000) {
        notifyJobSettled(job, true);
        return;
      }
      try {
        const [item] = await chrome.downloads.search({ id: job.downloadId });
        if (item && job.status === "saving") {
          if (item.state === "complete") await finalizeJob(job);
          else if (item.state === "interrupted") await handleInterruptedDownload(job, item.error);
        }
      } catch (error) {
        // Keep waiting for the event or the next check.
      }
      if (job.status !== "saving") notifyJobSettled(job, true);
    }, 200);
  });
}

function normalizeError(error) {
  if (!error) return "Something went wrong. Please try again.";
  if (typeof error === "string") return error;
  return String(error.message || error).replace(/^Error:\s*/i, "").trim() || "Something went wrong. Please try again.";
}

function isMissingReceiverError(error) {
  return /Receiving end does not exist|Could not establish connection|message port closed|The tab was closed|No tab with id/i.test(
    normalizeError(error)
  );
}

function serializeJob(job) {
  return {
    id: job.id,
    tabId: job.tabId,
    media: { ...job.media },
    options: { ...job.options },
    status: job.status,
    received: job.received,
    total: job.total,
    mime: job.mime,
    fileName: job.fileName,
    downloadId: job.downloadId,
    error: job.error,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    startedAt: job.startedAt,
    completedAt: job.completedAt
  };
}

function normalizeLoadedJob(raw) {
  const media = raw.media && typeof raw.media === "object" ? raw.media : {};
  const options = U.normalizeSettings(raw.options);
  return {
    id: String(raw.id),
    tabId: Number(raw.tabId),
    media,
    options,
    status: typeof raw.status === "string" ? raw.status : "failed",
    received: Number(raw.received) || 0,
    total: Number(raw.total) || 0,
    mime: typeof raw.mime === "string" ? raw.mime : "",
    fileName: typeof raw.fileName === "string" ? raw.fileName : "",
    downloadId: raw.downloadId != null ? Number(raw.downloadId) : null,
    error: typeof raw.error === "string" ? raw.error : null,
    createdAt: Number(raw.createdAt) || Date.now(),
    updatedAt: Number(raw.updatedAt) || Date.now(),
    startedAt: Number(raw.startedAt) || null,
    completedAt: Number(raw.completedAt) || null
  };
}

function pruneJobs() {
  const terminal = Array.from(jobs.values())
    .filter((job) => U.isTerminalStatus(job.status))
    .sort((a, b) => a.updatedAt - b.updatedAt);

  while (terminal.length > MAX_RETAINED_JOBS) {
    const oldest = terminal.shift();
    jobs.delete(oldest.id);
  }
}

async function persistJobs() {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  try {
    await chrome.storage.session.set({ jobs: Array.from(jobs.values(), serializeJob) });
  } catch (error) {
    // Session storage can be unavailable in rare browser states. The queue
    // still works in memory, so there is nothing useful to do here.
  }
}

function persistSoon() {
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    persistJobs();
  }, 180);
}

async function updateBadge() {
  const all = Array.from(jobs.values());
  const active = all.filter((job) => ACTIVE_STATUSES.has(job.status)).length;
  const hasFailure = all.some((job) => job.status === "failed");
  const text = active > 0 ? String(active) : hasFailure ? "!" : "";
  const color = active > 0 ? "#1687ee" : "#d92d20";

  try {
    await chrome.action.setBadgeBackgroundColor({ color });
    await chrome.action.setBadgeText({ text });
  } catch (error) {
    // Badge updates are cosmetic and can fail while the browser is closing.
  }
}

function doBroadcast() {
  lastBroadcastAt = Date.now();
  chrome.runtime.sendMessage({ type: "TELESAVE_JOBS_UPDATED" }).catch(() => {});
  updateBadge();
}

function broadcastNow() {
  if (broadcastTimer) {
    clearTimeout(broadcastTimer);
    broadcastTimer = null;
  }
  doBroadcast();
}

function broadcastSoon() {
  if (broadcastTimer) return;
  const delay = Math.max(0, 80 - (Date.now() - lastBroadcastAt));
  broadcastTimer = setTimeout(() => {
    broadcastTimer = null;
    doBroadcast();
  }, delay);
}

function commitJob(job, options) {
  const settings = options || {};
  job.updatedAt = Date.now();
  if (settings.progress) {
    persistSoon();
    broadcastSoon();
  } else {
    persistJobs();
    if (settings.quiet) {
      broadcastSoon();
    } else {
      broadcastNow();
    }
  }
}

async function getSettings() {
  try {
    const stored = await chrome.storage.local.get("settings");
    return U.normalizeSettings(stored.settings);
  } catch (error) {
    return U.normalizeSettings();
  }
}

function cleanMedia(media) {
  if (!media || typeof media !== "object") return null;
  const url = typeof media.url === "string" ? media.url.trim() : "";
  if (!url) return null;

  let parsed;
  try {
    parsed = new URL(url);
  } catch (error) {
    return null;
  }
  if (!ALLOWED_URL_PROTOCOLS.has(parsed.protocol)) return null;

  const fileName = typeof media.fileName === "string" ? media.fileName.slice(0, 300) : "";
  const mime = U.normalizeMime(media.mime).slice(0, 120);
  const hint = String(media.kind || "").toLowerCase();
  const kind = ALLOWED_KINDS.has(hint) ? hint : U.inferKind({ mime, fileName, kind: hint });
  const size = Number(media.size);
  const duration = Number(media.duration);

  return {
    id: String(media.id || "").slice(0, 180),
    url,
    kind,
    fileName,
    mime,
    size: Number.isFinite(size) && size > 0 ? size : 0,
    duration: Number.isFinite(duration) && duration > 0 ? duration : 0,
    source: String(media.source || "chat").slice(0, 24)
  };
}

function findActiveDuplicate(tabId, media) {
  for (const job of jobs.values()) {
    if (!ACTIVE_STATUSES.has(job.status)) continue;
    if (job.tabId !== tabId) continue;
    if (job.media.url === media.url) return job;
  }
  return null;
}

async function enqueueDownloads(mediaList, tabId, optionOverrides) {
  if (!Number.isInteger(tabId) || tabId < 0) {
    return { ok: false, error: "No Telegram tab is available for this download." };
  }
  if (!Array.isArray(mediaList) || mediaList.length === 0) {
    return { ok: false, error: "No media was selected." };
  }

  const storedSettings = await getSettings();
  const options = U.normalizeSettings({ ...storedSettings, ...(optionOverrides || {}) });
  const jobIds = [];
  const seenUrls = new Set();

  for (const raw of mediaList) {
    const media = cleanMedia(raw);
    if (!media || seenUrls.has(media.url)) continue;
    seenUrls.add(media.url);

    const duplicate = findActiveDuplicate(tabId, media);
    if (duplicate) {
      jobIds.push(duplicate.id);
      continue;
    }

    const now = Date.now();
    const job = {
      id: crypto.randomUUID(),
      tabId,
      media,
      options,
      status: "queued",
      received: 0,
      total: media.size || 0,
      mime: media.mime || "",
      fileName: U.buildDownloadFileName({
        fileName: media.fileName,
        url: media.url,
        mime: media.mime,
        kind: media.kind,
        fallbackId: media.id
      }),
      downloadId: null,
      error: null,
      createdAt: now,
      updatedAt: now,
      startedAt: null,
      completedAt: null
    };

    jobs.set(job.id, job);
    queue.push(job.id);
    jobIds.push(job.id);
  }

  if (jobIds.length === 0) {
    return { ok: false, error: "None of the selected items had a downloadable source." };
  }

  pruneJobs();
  await persistJobs();
  broadcastNow();
  pump();
  return { ok: true, jobIds };
}

function pump() {
  while (runningCount < MAX_CONCURRENT_JOBS && queue.length > 0) {
    const jobId = queue.shift();
    const job = jobs.get(jobId);
    if (!job || job.status !== "queued") continue;

    runningCount += 1;
    runJob(job)
      .catch((error) => failActiveJob(job, error))
      .finally(() => {
        runningCount -= 1;
        pump();
      });
  }
}

async function ensureOffscreenDocument() {
  const url = chrome.runtime.getURL(OFFSCREEN_DOCUMENT);
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ["OFFSCREEN_DOCUMENT"],
    documentUrls: [url]
  });
  if (contexts.length > 0) return;

  if (!creatingOffscreen) {
    creatingOffscreen = chrome.offscreen
      .createDocument({
        url: OFFSCREEN_DOCUMENT,
        reasons: ["BLOBS"],
        justification: "Stream downloaded Telegram media to disk and hand it to the Downloads API."
      })
      .catch((error) => {
        if (/single offscreen|Only a single offscreen/i.test(normalizeError(error))) return;
        throw error;
      })
      .finally(() => {
        creatingOffscreen = null;
      });
  }
  await creatingOffscreen;
}

async function callOffscreen(message, allowRetry = true) {
  await ensureOffscreenDocument();
  clearTimeout(offscreenCloseTimer);
  offscreenCloseTimer = null;

  try {
    const response = await chrome.runtime.sendMessage({ target: "offscreen", ...message });
    if (!response || typeof response !== "object") {
      throw new Error("The download helper did not respond.");
    }
    return response;
  } catch (error) {
    if (allowRetry && isMissingReceiverError(error)) {
      await sleep(180);
      return callOffscreen(message, false);
    }
    throw error;
  }
}

function scheduleOffscreenClose() {
  clearTimeout(offscreenCloseTimer);
  offscreenCloseTimer = setTimeout(async () => {
    offscreenCloseTimer = null;
    const hasActive = Array.from(jobs.values()).some((job) => ACTIVE_STATUSES.has(job.status));
    if (hasActive) return;
    try {
      await chrome.offscreen.closeDocument();
    } catch (error) {
      // Already closed.
    }
  }, 30000);
}

async function releaseOffscreen(jobId) {
  try {
    await callOffscreen({ type: "OFFSCREEN_RELEASE", jobId }, false);
  } catch (error) {
    // The document may already be gone; the job outcome is unaffected.
  }
  scheduleOffscreenClose();
}

async function abortOffscreen(jobId) {
  try {
    await callOffscreen({ type: "OFFSCREEN_ABORT", jobId }, false);
  } catch (error) {
    // Nothing to clean up.
  }
  scheduleOffscreenClose();
}

function friendlySheetError(error) {
  const message = normalizeError(error);
  if (/Receiving end does not exist|Could not establish connection/i.test(message)) {
    return "Open your Telegram Web tab once, then try the download again.";
  }
  if (/No tab with id|tab was closed/i.test(message)) {
    return "The Telegram tab was closed before the download finished.";
  }
  return message.slice(0, 260);
}

async function failActiveJob(job, error, options) {
  if (!job || U.isTerminalStatus(job.status)) return;

  job.status = "failed";
  job.error = normalizeError(error).slice(0, 260);
  job.completedAt = Date.now();
  job.updatedAt = Date.now();
  notifyJobSettled(job);
  pruneJobs();
  await persistJobs();
  broadcastNow();

  if (!options || options.cleanup !== false) {
    await abortOffscreen(job.id);
  }
}

async function finalizeJob(job) {
  if (!job || job.status === "completed") return;

  job.status = "completed";
  job.error = null;
  job.completedAt = Date.now();
  job.updatedAt = Date.now();
  notifyJobSettled(job);
  pruneJobs();
  await persistJobs();
  broadcastNow();
  await releaseOffscreen(job.id);
}

async function markCancelled(job) {
  if (!job || job.status === "cancelled") return;
  job.status = "cancelled";
  job.error = null;
  job.updatedAt = Date.now();
  notifyJobSettled(job);
  pruneJobs();
  await persistJobs();
  broadcastNow();
}

async function runJob(job) {
  clearTimeout(offscreenCloseTimer);
  offscreenCloseTimer = null;

  job.status = "fetching";
  job.startedAt = Date.now();
  job.received = 0;
  job.error = null;
  commitJob(job);

  let finishPayload = null;

  try {
    const started = await callOffscreen({
      type: "OFFSCREEN_START",
      jobId: job.id,
      mime: job.media.mime || ""
    });
    if (!started.ok) throw new Error(started.error || "Could not prepare a temporary file for this download.");

    if (job.status === "cancelled") {
      await abortOffscreen(job.id);
      return;
    }

    let result;
    try {
      result = await chrome.tabs.sendMessage(job.tabId, {
        type: "TELESAVE_FETCH_MEDIA",
        jobId: job.id,
        url: job.media.url,
        media: job.media
      });
    } catch (error) {
      if (job.status === "cancelled") return;
      throw new Error(friendlySheetError(error));
    }

    if (job.status === "cancelled") {
      await abortOffscreen(job.id);
      return;
    }

    if (!result || !result.ok) {
      if (result && result.cancelled) {
        if (job.status !== "cancelled") await markCancelled(job);
        await abortOffscreen(job.id);
        return;
      }
      throw new Error((result && result.error) || "Telegram did not return this file. Reopen it in the viewer and try again.");
    }

    job.received = Math.max(0, Number(result.bytes) || job.received);
    job.total = Math.max(job.received, Number(job.total) || 0);
    job.mime = U.normalizeMime(result.mime) || job.mime || job.media.mime || "";
    commitJob(job, { progress: true });

    finishPayload = await callOffscreen({
      type: "OFFSCREEN_FINISH",
      jobId: job.id,
      mime: job.mime,
      fileName: job.media.fileName || job.fileName || "",
      originalQuality: job.options.originalQuality !== false,
      kind: job.media.kind
    });

    if (!finishPayload.ok) {
      throw new Error(finishPayload.error || "Could not prepare the file for saving.");
    }

    if (job.status === "cancelled") {
      await releaseOffscreen(job.id);
      return;
    }

    const finalMime = U.normalizeMime(finishPayload.mime || job.mime);
    const finalKind = U.inferKind({
      mime: finalMime,
      fileName: finishPayload.fileName || job.media.fileName,
      kind: job.media.kind
    });
    const finalName = U.buildDownloadFileName({
      fileName: finishPayload.fileName || job.media.fileName,
      url: job.media.url,
      mime: finalMime,
      kind: finalKind,
      fallbackId: job.media.id || job.id
    });

    job.fileName = finalName;
    job.mime = finalMime;
    job.total = Number(finishPayload.size) || job.total;
    job.received = job.total;
    job.status = "saving";
    commitJob(job);

    const filename = U.downloadPathFor(finalName, job.options.saveLocation);
    let downloadId;
    try {
      downloadId = await chrome.downloads.download({
        url: finishPayload.url,
        filename,
        conflictAction: "uniquify",
        saveAs: job.options.saveLocation === "ask"
      });
    } catch (error) {
      await releaseOffscreen(job.id);
      throw new Error(U.friendlyDownloadError(extractDownloadErrorCode(error)));
    }

    job.downloadId = downloadId;
    commitJob(job);

    // The blob-backed download can finish before the onChanged listener sees
    // the job's downloadId. Reconcile once with downloads.search.
    try {
      const [item] = await chrome.downloads.search({ id: downloadId });
      if (item && job.status === "saving") {
        if (item.state === "complete") await finalizeJob(job);
        else if (item.state === "interrupted") await handleInterruptedDownload(job, item.error);
      }
    } catch (error) {
      // onChanged handles completion in the normal path.
    }

    // Hold this queue slot until the save reaches a terminal state so at most
    // two jobs are ever active, from fetch through the Downloads hand-off.
    await waitForSavingToSettle(job);
  } catch (error) {
    if (job.status === "cancelled") {
      await abortOffscreen(job.id);
      return;
    }
    if (finishPayload && finishPayload.url) {
      await releaseOffscreen(job.id);
    } else {
      await abortOffscreen(job.id);
    }
    await failActiveJob(job, error, { cleanup: false });
  }
}

function extractDownloadErrorCode(error) {
  const message = normalizeError(error);
  const match = /\b(FILE_[A-Z_]+|USER_CANCELED|USER_SHUTDOWN|CRASH)\b/.exec(message);
  return match ? match[1] : "";
}

async function handleInterruptedDownload(job, codeFromEvent) {
  if (!job || job.status !== "saving") return;

  let code = codeFromEvent || "";
  if (!code && job.downloadId != null) {
    try {
      const [item] = await chrome.downloads.search({ id: job.downloadId });
      code = (item && item.error) || "";
    } catch (error) {
      code = "";
    }
  }

  if (code === "USER_CANCELED") {
    await markCancelled(job);
    await releaseOffscreen(job.id);
    return;
  }

  await failActiveJob(job, U.friendlyDownloadError(code));
}

async function cancelJob(jobId) {
  const job = jobs.get(jobId);
  if (!job) return { ok: false, error: "That download is no longer available." };
  if (!ACTIVE_STATUSES.has(job.status)) return { ok: true, job: serializeJob(job) };

  const previousStatus = job.status;
  await markCancelled(job);

  if (previousStatus === "fetching") {
    // The content script answers once its fetch session has unwound, so an
    // immediate Retry cannot collide with the canceled session.
    await Promise.race([
      chrome.tabs.sendMessage(job.tabId, { type: "TELESAVE_ABORT_FETCH", jobId }).catch(() => {}),
      sleep(2000)
    ]);
    await abortOffscreen(job.id);
  } else if (previousStatus === "saving") {
    if (job.downloadId != null) {
      chrome.downloads.cancel(job.downloadId).catch(() => {});
    }
    setTimeout(() => {
      if (!Array.from(jobs.values()).some((item) => item.id === jobId && item.status === "saving")) {
        abortOffscreen(job.id);
      }
    }, 350);
  }

  return { ok: true, job: serializeJob(job) };
}

async function retryJob(jobId) {
  const job = jobs.get(jobId);
  if (!job) return { ok: false, error: "That download is no longer available." };
  if (ACTIVE_STATUSES.has(job.status)) return { ok: true, job: serializeJob(job) };
  if (job.status === "completed") return { ok: false, error: "That download already finished." };

  const tab = await chrome.tabs.get(job.tabId).catch(() => null);
  if (!tab) {
    job.error = "The Telegram tab was closed. Reopen it and start the download again.";
    job.updatedAt = Date.now();
    await persistJobs();
    broadcastNow();
    return { ok: false, error: job.error };
  }

  job.status = "queued";
  job.received = 0;
  job.total = job.media.size || 0;
  job.mime = job.media.mime || "";
  job.error = null;
  job.downloadId = null;
  job.startedAt = null;
  job.completedAt = null;
  job.fileName = U.buildDownloadFileName({
    fileName: job.media.fileName,
    url: job.media.url,
    mime: job.media.mime,
    kind: job.media.kind,
    fallbackId: job.media.id
  });

  queue.push(job.id);
  commitJob(job);
  pump();
  return { ok: true, jobId: job.id };
}

async function dismissJob(jobId) {
  const job = jobs.get(jobId);
  if (!job) return { ok: true };
  if (ACTIVE_STATUSES.has(job.status)) {
    return { ok: false, error: "Cancel the download before dismissing it." };
  }
  jobs.delete(jobId);
  await persistJobs();
  broadcastNow();
  return { ok: true };
}

async function abortFetchInTab(jobId) {
  const job = jobs.get(jobId);
  if (!job || job.status !== "fetching") return { ok: true };
  // cancelJob already sends ABORT_FETCH; this helper is used when the popup
  // cancels while the content script is still sending chunks.
  chrome.tabs.sendMessage(job.tabId, { type: "TELESAVE_ABORT_FETCH", jobId }).catch(() => {});
  return { ok: true };
}

async function handleStreamMeta(message, sender) {
  const job = jobs.get(message.jobId);
  if (!job) return { ok: false, error: "This download session has expired. Please retry." };
  if (job.status !== "fetching") return { ok: false, cancelled: job.status === "cancelled" };
  if (!sender.tab || sender.tab.id !== job.tabId) return { ok: false, error: "Unexpected sender for this download." };

  const total = Number(message.total);
  if (Number.isFinite(total) && total > 0) job.total = total;
  if (message.mime) job.mime = U.normalizeMime(message.mime).slice(0, 120);
  commitJob(job, { progress: true });
  return { ok: true, received: job.received };
}

async function handleStreamChunk(message, sender) {
  const job = jobs.get(message.jobId);
  if (!job) return { ok: false, error: "This download session has expired. Please retry." };
  if (job.status === "cancelled") return { ok: false, cancelled: true };
  if (job.status !== "fetching") return { ok: false, error: "This download is no longer accepting data." };
  if (!sender.tab || sender.tab.id !== job.tabId) return { ok: false, error: "Unexpected sender for this download." };
  if (typeof message.data !== "string" || message.data.length === 0) {
    return { ok: false, error: "The download stream sent an empty chunk." };
  }

  let response;
  try {
    response = await callOffscreen({ type: "OFFSCREEN_CHUNK", jobId: job.id, data: message.data }, false);
  } catch (error) {
    return { ok: false, error: normalizeError(error) };
  }
  if (!response.ok) return { ok: false, error: response.error || "Could not write the download to disk." };

  if (job.status === "cancelled") return { ok: false, cancelled: true };
  job.received = Number(response.received) || job.received;
  commitJob(job, { progress: true });
  return { ok: true, received: job.received };
}

async function reconcileSavingJob(job) {
  if (job.downloadId == null) {
    job.status = "failed";
    job.error = "The browser paused TeleSave before the file was handed to Downloads. Please retry.";
    job.completedAt = Date.now();
    return;
  }

  try {
    const [item] = await chrome.downloads.search({ id: job.downloadId });
    if (!item) {
      job.status = "failed";
      job.error = "The browser could not find this download after a restart. Please retry.";
      job.completedAt = Date.now();
    } else if (item.state === "complete") {
      job.status = "completed";
      job.error = null;
      job.completedAt = Date.now();
    } else if (item.state === "interrupted") {
      job.status = item.error === "USER_CANCELED" ? "cancelled" : "failed";
      job.error = job.status === "failed" ? U.friendlyDownloadError(item.error) : null;
      job.completedAt = Date.now();
    }
  } catch (error) {
    job.status = "failed";
    job.error = "The browser could not verify this download after a restart. Please retry.";
    job.completedAt = Date.now();
  }
}

async function init() {
  try {
    const stored = await chrome.storage.session.get("jobs");
    if (Array.isArray(stored.jobs)) {
      for (const raw of stored.jobs) {
        if (!raw || !raw.id) continue;
        jobs.set(String(raw.id), normalizeLoadedJob(raw));
      }
    }
  } catch (error) {
    // Start with an empty in-memory queue.
  }

  for (const job of jobs.values()) {
    if (job.status === "queued") {
      queue.push(job.id);
    } else if (job.status === "fetching") {
      job.status = "failed";
      job.error = "The browser paused TeleSave before the download finished. Please retry.";
      job.completedAt = Date.now();
      job.updatedAt = Date.now();
    } else if (job.status === "saving") {
      await reconcileSavingJob(job);
      job.updatedAt = Date.now();
    }
  }

  try {
    const stored = await chrome.storage.local.get("settings");
    if (!stored.settings) {
      await chrome.storage.local.set({ settings: U.DEFAULT_SETTINGS });
    }
  } catch (error) {
    // Defaults still apply at runtime.
  }

  pruneJobs();
  await persistJobs();
  initialized = true;
  updateBadge();
  doBroadcast();
  pump();
}

initPromise = init();

chrome.downloads.onChanged.addListener((delta) => {
  if (!initialized || !delta || delta.id == null) return;
  for (const job of jobs.values()) {
    if (job.downloadId !== delta.id || job.status !== "saving") continue;
    if (delta.state && delta.state.current === "complete") {
      finalizeJob(job);
    } else if (delta.state && delta.state.current === "interrupted") {
      handleInterruptedDownload(job, delta.error && delta.error.current);
    }
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== "object" || typeof message.type !== "string") return false;
  if (message.target === "offscreen") return false;
  if (!message.type.startsWith("TELESAVE_")) return false;

  const respond = (promise) => {
    Promise.resolve(promise)
      .then((value) => sendResponse(value))
      .catch((error) => sendResponse({ ok: false, error: normalizeError(error) }));
    return true;
  };

  switch (message.type) {
    case "TELESAVE_ENQUEUE_DOWNLOADS":
      return respond(
        (async () => {
          await initPromise;
          // The popup names the Telegram tab explicitly (it may be opened as a
          // regular tab during development); inline viewer buttons send from
          // the Telegram content script, so sender.tab is the right tab there.
          const explicitTabId =
            typeof message.tabId === "number" && Number.isInteger(message.tabId) && message.tabId >= 0
              ? message.tabId
              : null;
          const tabId = explicitTabId != null ? explicitTabId : sender.tab && Number.isInteger(sender.tab.id) ? sender.tab.id : NaN;
          return enqueueDownloads(message.media, tabId, message.options);
        })()
      );

    case "TELESAVE_GET_JOBS":
      return respond(
        (async () => {
          await initPromise;
          const sorted = Array.from(jobs.values(), serializeJob).sort((a, b) => b.createdAt - a.createdAt);
          return { ok: true, jobs: sorted, now: Date.now() };
        })()
      );

    case "TELESAVE_CANCEL_JOB":
      return respond(
        (async () => {
          await initPromise;
          return cancelJob(String(message.jobId || ""));
        })()
      );

    case "TELESAVE_RETRY_JOB":
      return respond(
        (async () => {
          await initPromise;
          return retryJob(String(message.jobId || ""));
        })()
      );

    case "TELESAVE_DISMISS_JOB":
      return respond(
        (async () => {
          await initPromise;
          return dismissJob(String(message.jobId || ""));
        })()
      );

    case "TELESAVE_STREAM_META":
      return respond(
        (async () => {
          await initPromise;
          return handleStreamMeta(message, sender);
        })()
      );

    case "TELESAVE_STREAM_CHUNK":
      return respond(
        (async () => {
          await initPromise;
          return handleStreamChunk(message, sender);
        })()
      );

    default:
      return false;
  }
});
