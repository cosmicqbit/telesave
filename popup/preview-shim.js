/*
 * Preview shim for popup.html?preview=1.
 *
 * This file is only loaded outside the extension (see preview-loader.js).
 * It mocks the handful of chrome.* APIs the popup uses so the real popup
 * code can be opened from file:// or a local HTTP server for visual QA.
 *
 * Query parameters:
 *   preview=1           connected state with 3 sample items
 *   mode=empty          connected, chat has no media
 *   mode=pending        connected, one item still waiting for the viewer
 *   mode=unreachable    Telegram tab open but content script not answering
 *   mode=no-tab         no Telegram tab at all
 *   mode=other-site     active tab is not Telegram
 *   jobs=1              start with sample active/finished downloads
 */
(function installPreviewShim() {
  "use strict";

  const params = new URLSearchParams(location.search);
  let mode = params.get("mode") || "connected";
  const withJobs = params.get("jobs") === "1";
  const chatTitle = "youtube-dl";

  let settings = {
    saveLocation: "downloads",
    originalQuality: true,
    showInlineButtons: true
  };

  const runtimeListeners = new Set();
  const storageListeners = new Set();
  let jobs = [];
  let nextJobNumber = 1;
  let nextDownloadId = 900;

  function createPreviewCanvas(draw) {
    try {
      const canvas = document.createElement("canvas");
      canvas.width = 168;
      canvas.height = 168;
      const ctx = canvas.getContext("2d");
      if (!ctx) return "";
      draw(ctx, canvas.width, canvas.height);
      return canvas.toDataURL("image/jpeg", 0.82);
    } catch (error) {
      return "";
    }
  }

  function photoPreview() {
    return createPreviewCanvas((ctx, w, h) => {
      const sky = ctx.createLinearGradient(0, 0, 0, h);
      sky.addColorStop(0, "#77c8f7");
      sky.addColorStop(0.52, "#c7e8fb");
      sky.addColorStop(0.66, "#ffe1a8");
      sky.addColorStop(1, "#f5b46f");
      ctx.fillStyle = sky;
      ctx.fillRect(0, 0, w, h);

      const sunGlow = ctx.createRadialGradient(116, 58, 2, 116, 58, 42);
      sunGlow.addColorStop(0, "rgba(255, 248, 225, 0.98)");
      sunGlow.addColorStop(0.45, "rgba(255, 214, 140, 0.75)");
      sunGlow.addColorStop(1, "rgba(255, 214, 140, 0)");
      ctx.fillStyle = sunGlow;
      ctx.fillRect(70, 12, 98, 98);
      ctx.beginPath();
      ctx.arc(116, 58, 15, 0, Math.PI * 2);
      ctx.fillStyle = "#fff8e1";
      ctx.fill();

      ctx.beginPath();
      ctx.moveTo(-8, 118);
      ctx.lineTo(44, 72);
      ctx.lineTo(84, 110);
      ctx.lineTo(112, 86);
      ctx.lineTo(178, 126);
      ctx.lineTo(178, 134);
      ctx.lineTo(-8, 134);
      ctx.closePath();
      ctx.fillStyle = "#32617c";
      ctx.fill();

      ctx.beginPath();
      ctx.moveTo(-8, 132);
      ctx.lineTo(58, 102);
      ctx.lineTo(102, 127);
      ctx.lineTo(140, 108);
      ctx.lineTo(178, 128);
      ctx.lineTo(178, 148);
      ctx.lineTo(-8, 148);
      ctx.closePath();
      ctx.fillStyle = "#1f4058";
      ctx.fill();

      const water = ctx.createLinearGradient(0, 126, 0, h);
      water.addColorStop(0, "#5a9dbb");
      water.addColorStop(1, "#153e59");
      ctx.fillStyle = water;
      ctx.fillRect(0, 132, w, h - 132);

      ctx.fillStyle = "rgba(255, 236, 190, 0.55)";
      for (let i = 0; i < 5; i += 1) {
        ctx.fillRect(84 - i * 5, 140 + i * 6, 34 + i * 10, 2);
      }
      ctx.fillStyle = "rgba(14, 42, 62, 0.55)";
      ctx.beginPath();
      ctx.moveTo(20, 150);
      ctx.lineTo(32, 130);
      ctx.lineTo(44, 150);
      ctx.closePath();
      ctx.fill();
    });
  }

  function videoPreview() {
    return createPreviewCanvas((ctx, w, h) => {
      const bg = ctx.createLinearGradient(0, 0, w, h);
      bg.addColorStop(0, "#172033");
      bg.addColorStop(1, "#2b3a5c");
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, w, h);

      ctx.save();
      ctx.translate(24, 24);
      ctx.rotate(-0.03);
      ctx.fillStyle = "#f8fafc";
      ctx.beginPath();
      ctx.roundRect(0, 0, 122, 116, 8);
      ctx.fill();
      ctx.fillStyle = "#facc15";
      ctx.fillRect(12, 12, 52, 9);
      ctx.fillStyle = "#334155";
      ctx.fillRect(12, 32, 92, 5);
      ctx.fillRect(12, 43, 78, 5);
      ctx.fillStyle = "#dbeafe";
      ctx.fillRect(12, 58, 44, 24);
      ctx.fillRect(62, 58, 42, 24);
      ctx.strokeStyle = "#2563eb";
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.moveTo(16, 78);
      ctx.lineTo(28, 68);
      ctx.lineTo(40, 74);
      ctx.lineTo(50, 63);
      ctx.stroke();
      ctx.fillStyle = "#475569";
      ctx.fillRect(12, 92, 66, 5);
      ctx.restore();

      ctx.beginPath();
      ctx.arc(126, 124, 25, 0, Math.PI * 2);
      ctx.fillStyle = "rgba(15, 23, 42, 0.72)";
      ctx.fill();
      ctx.beginPath();
      ctx.moveTo(120, 112);
      ctx.lineTo(120, 136);
      ctx.lineTo(139, 124);
      ctx.closePath();
      ctx.fillStyle = "#ffffff";
      ctx.fill();
    });
  }

  function buildDemoMedia() {
    if (mode === "empty") return [];
    const photo = {
      id: "demo-photo",
      url: "https://web.telegram.org/k/stream/demo-photo",
      kind: "photo",
      fileName: "Sunset over the lake.jpg",
      mime: "image/jpeg",
      size: 2457600,
      duration: 0,
      source: "viewer",
      pending: false,
      canOpen: false,
      preview: photoPreview(),
      title: ""
    };
    const video = {
      id: "demo-video",
      url: "https://web.telegram.org/k/stream/demo-video",
      kind: "video",
      fileName: "103) [Mock Test] MOCK TEST 1 - Gopal Verma Sir [09-Jun-2026].mkv",
      mime: "video/x-matroska",
      size: 176393076,
      duration: 1139,
      source: "viewer",
      pending: false,
      canOpen: false,
      preview: videoPreview(),
      title: ""
    };
    const pdf = {
      id: "demo-pdf",
      url: "https://web.telegram.org/k/file/demo-physics-notes.pdf",
      kind: "document",
      fileName: "Physics Notes - Rotational Motion.pdf",
      mime: "application/pdf",
      size: 5033164,
      duration: 0,
      source: "viewer",
      pending: false,
      canOpen: false,
      preview: "",
      title: ""
    };
    if (mode === "pending") {
      return [
        photo,
        {
          id: "chat-4294973646",
          url: "",
          kind: "video",
          fileName: "",
          mime: "",
          size: 0,
          duration: 879,
          source: "chat",
          pending: true,
          canOpen: true,
          preview: videoPreview(),
          title: "MOCK TEST 2 - Motion in a Plane"
        },
        pdf
      ];
    }
    return [photo, video, pdf];
  }

  let demoMedia = buildDemoMedia();

  function optionsFromSettings() {
    return { ...settings };
  }

  function makeJob(media, overrides) {
    const now = Date.now();
    const id = "preview-job-" + nextJobNumber++;
    const size = Number(media.size) || 1200000;
    return {
      id,
      tabId: 1,
      media: { ...media },
      options: optionsFromSettings(),
      status: "queued",
      received: 0,
      total: size,
      mime: media.mime || "",
      fileName: media.fileName || "Telegram file",
      downloadId: null,
      error: null,
      createdAt: now,
      updatedAt: now,
      startedAt: null,
      completedAt: null,
      ...overrides
    };
  }

  function seedDemoJobs() {
    if (!withJobs) return;
    const video = demoMedia.find((item) => item.kind === "video") || {
      id: "demo-video",
      fileName: "MOCK TEST 1 - Gopal Verma Sir [09-Jun-2026].mkv",
      kind: "video",
      mime: "video/x-matroska",
      size: 176393076
    };
    const pdf = demoMedia.find((item) => item.kind === "document") || {
      id: "demo-pdf",
      fileName: "Physics Notes - Rotational Motion.pdf",
      kind: "document",
      mime: "application/pdf",
      size: 5033164
    };
    const photo = demoMedia.find((item) => item.kind === "photo") || {
      id: "demo-photo",
      fileName: "Sunset over the lake.jpg",
      kind: "photo",
      mime: "image/jpeg",
      size: 2457600
    };
    const now = Date.now();
    jobs = [
      makeJob(video, {
        id: "preview-job-active",
        status: "fetching",
        received: Math.ceil(176393076 * 0.62),
        total: 176393076,
        startedAt: now - 4200,
        sim: false
      }),
      makeJob(pdf, {
        id: "preview-job-done",
        status: "completed",
        received: 5033164,
        total: 5033164,
        downloadId: ++nextDownloadId,
        startedAt: now - 60000,
        completedAt: now - 54000,
        sim: false
      }),
      makeJob(photo, {
        id: "preview-job-failed",
        status: "failed",
        received: 0,
        total: 2457600,
        error: "Telegram would not return this file. Reopen it in the viewer and try again.",
        startedAt: now - 120000,
        completedAt: now - 118000,
        sim: false
      })
    ];
  }

  seedDemoJobs();

  function emitJobsUpdated() {
    for (const listener of runtimeListeners) {
      try {
        listener({ type: "TELESAVE_JOBS_UPDATED" });
      } catch (error) {
        // Ignore.
      }
    }
  }

  function emitStorageChanged(key, oldValue, newValue) {
    for (const listener of storageListeners) {
      try {
        listener({ [key]: { oldValue, newValue } }, "local");
      } catch (error) {
        // Ignore.
      }
    }
  }

  function simulateProgress() {
    let changed = false;
    for (const job of jobs) {
      if (!job.sim) continue;
      if (job.status === "queued") {
        job.status = "fetching";
        job.startedAt = Date.now();
        job.received = 0;
        job.updatedAt = Date.now();
        changed = true;
        continue;
      }
      if (job.status === "fetching") {
        const step = Math.max(90000, Math.round(job.total * 0.11));
        job.received = Math.min(job.total, job.received + step);
        job.updatedAt = Date.now();
        if (job.received >= job.total) {
          job.status = "saving";
          job.received = job.total;
        }
        changed = true;
        continue;
      }
      if (job.status === "saving") {
        job.status = "completed";
        job.downloadId = ++nextDownloadId;
        job.completedAt = Date.now();
        job.updatedAt = Date.now();
        changed = true;
      }
    }
    if (changed) emitJobsUpdated();
  }

  setInterval(simulateProgress, 420);

  function handleRuntimeMessage(message) {
    const type = message && message.type;
    if (type === "TELESAVE_GET_JOBS") {
      const now = Date.now();
      return Promise.resolve({
        ok: true,
        jobs: jobs
          .slice()
          .sort((a, b) => b.createdAt - a.createdAt)
          .map((job) => {
            const copy = { ...job };
            delete copy.sim;
            return copy;
          }),
        now
      });
    }

    if (type === "TELESAVE_ENQUEUE_DOWNLOADS") {
      const mediaList = Array.isArray(message.media) ? message.media : [];
      if (mediaList.length === 0) return Promise.resolve({ ok: false, error: "No media was selected." });
      const created = [];
      for (const media of mediaList) {
        const job = makeJob(media, { sim: true, status: "queued" });
        jobs.unshift(job);
        created.push(job.id);
      }
      emitJobsUpdated();
      return Promise.resolve({ ok: true, jobIds: created });
    }

    if (type === "TELESAVE_CANCEL_JOB") {
      const job = jobs.find((item) => item.id === message.jobId);
      if (job && ["queued", "fetching", "saving"].includes(job.status)) {
        job.status = "cancelled";
        job.error = null;
        job.updatedAt = Date.now();
        emitJobsUpdated();
      }
      return Promise.resolve({ ok: true });
    }

    if (type === "TELESAVE_RETRY_JOB") {
      const job = jobs.find((item) => item.id === message.jobId);
      if (!job) return Promise.resolve({ ok: false, error: "That download is no longer available." });
      if (!["failed", "cancelled"].includes(job.status)) return Promise.resolve({ ok: true, jobId: job.id });
      job.status = "queued";
      job.received = 0;
      job.error = null;
      job.downloadId = null;
      job.sim = true;
      job.updatedAt = Date.now();
      emitJobsUpdated();
      return Promise.resolve({ ok: true, jobId: job.id });
    }

    if (type === "TELESAVE_DISMISS_JOB") {
      jobs = jobs.filter((item) => item.id !== message.jobId);
      emitJobsUpdated();
      return Promise.resolve({ ok: true });
    }

    return Promise.resolve({ ok: false, error: "Preview shim does not handle " + type });
  }

  function pageState() {
    return {
      ok: true,
      connected: true,
      chatTitle,
      chatKey: "chat:-1427580135",
      pageUrl: "https://web.telegram.org/k/#-1427580135",
      viewerOpen: false,
      media: demoMedia.map((item) => ({ ...item }))
    };
  }

  function resolvePending(id) {
    const index = demoMedia.findIndex((item) => item.id === id && item.pending);
    if (index === -1) return false;
    const old = demoMedia[index];
    demoMedia[index] = {
      ...old,
      pending: false,
      canOpen: false,
      url: "https://web.telegram.org/k/stream/demo-pending-stream",
      fileName: "102) [Mock Test] MOCK TEST 2 - Gopal Verma Sir [09-Jun-2026].mkv",
      mime: "video/x-matroska",
      size: 144703488,
      preview: old.preview || videoPreview()
    };
    return true;
  }

  let pendingTimer = null;
  function handleTabMessage(message) {
    const type = message && message.type;
    if (type === "TELESAVE_GET_PAGE_STATE") {
      if (mode === "unreachable") {
        return Promise.reject(new Error("Could not establish connection. Receiving end does not exist."));
      }
      return Promise.resolve(pageState());
    }
    if (type === "TELESAVE_OPEN_PENDING") {
      const id = message.id;
      const exists = demoMedia.some((item) => item.id === id && item.pending);
      if (!exists) return Promise.resolve({ ok: false, error: "That message is no longer on screen." });
      clearTimeout(pendingTimer);
      pendingTimer = setTimeout(() => resolvePending(id), 850);
      return Promise.resolve({ ok: true });
    }
    return Promise.resolve({ ok: false, error: "Preview shim does not handle " + type });
  }

  function activeTab() {
    if (mode === "no-tab") return [];
    const url =
      mode === "other-site"
        ? "https://example.com/"
        : mode === "unreachable"
          ? "https://web.telegram.org/k/"
          : "https://web.telegram.org/k/#-1427580135";
    return [{ id: 1, url, active: true, windowId: 1 }];
  }

  globalThis.chrome = {
    runtime: {
      id: "telesave-preview",
      lastError: null,
      sendMessage: (message) => handleRuntimeMessage(message),
      onMessage: {
        addListener: (listener) => runtimeListeners.add(listener),
        removeListener: (listener) => runtimeListeners.delete(listener)
      },
      getURL: (path) => new URL("../" + String(path).replace(/^\/+/, ""), location.href).href
    },
    tabs: {
      query: () => Promise.resolve(activeTab()),
      // Note: the preview always has exactly one tab (or none).
      sendMessage: (tabId, message) => handleTabMessage(message),
      reload: () => {
        if (mode === "unreachable") {
          setTimeout(() => {
            mode = "connected";
          }, 260);
        }
        return Promise.resolve();
      },
      create: () => Promise.resolve({ id: 2 })
    },
    storage: {
      local: {
        get: (key) => {
          if (key === "settings") return Promise.resolve({ settings: { ...settings } });
          return Promise.resolve({ settings: { ...settings } });
        },
        set: (value) => {
          if (value && value.settings) {
            const oldValue = { ...settings };
            settings = { ...settings, ...value.settings };
            emitStorageChanged("settings", oldValue, { ...settings });
          }
          return Promise.resolve();
        }
      },
      onChanged: {
        addListener: (listener) => storageListeners.add(listener),
        removeListener: (listener) => storageListeners.delete(listener)
      }
    },
    downloads: {
      show: () => {}
    }
  };

  globalThis.__teleSavePreview = {
    get mode() {
      return mode;
    },
    setMode(value) {
      mode = value;
      demoMedia = buildDemoMedia();
    },
    get jobs() {
      return jobs;
    }
  };
})();
