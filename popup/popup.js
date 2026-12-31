/*
 * TeleSave popup.
 *
 * Plain DOM (no framework, no build step). State comes from:
 *   - the active Telegram tab's content script (discovered media), and
 *   - the service worker (download jobs/settings).
 */
(function initPopup() {
  "use strict";

  const U = globalThis.TeleSaveUtils;
  if (!U) return;

  const POLL_INTERVAL_MS = 1300;
  const PENDING_LOAD_TIMEOUT_MS = 20000;
  const ACTIVE_JOB_STATUSES = new Set(["queued", "fetching", "saving"]);
  const TELEGRAM_URL_RE = /^https:\/\/(web|webk|webz)\.telegram\.org\//i;

  const ICONS = {
    check: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m3.3 8.3 3 3 6.4-6.6"/></svg>',
    lock: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3.2" y="7" width="9.6" height="6.8" rx="1.8"/><path d="M5.6 7V5.3a2.4 2.4 0 0 1 4.8 0V7"/></svg>',
    clock: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="5.6"/><path d="M8 5v3.2l2.1 1.2"/></svg>',
    playSmall: '<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M5.2 3.6v8.8l7.2-4.4-7.2-4.4Z"/></svg>',
    photo: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3.5" y="4.5" width="17" height="15" rx="3"/><circle cx="8.6" cy="9.4" r="1.5"/><path d="m4.5 17 4.6-4.5 3.2 3 2.4-2.2 4.8 4.2"/></svg>',
    video: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5.5" width="13" height="13" rx="3"/><path d="m16 10.2 4.6-2.6v8.8L16 13.8"/><path d="m8.6 9.2 3.4 2.2-3.4 2.2V9.2Z" fill="currentColor" stroke="none"/></svg>',
    audio: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9.5 17.5V6.4l9-1.8v11.2"/><circle cx="7" cy="17.6" r="2.5"/><circle cx="16" cy="15.8" r="2.5"/></svg>',
    document: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 3.5h6.6l4.4 4.4v10.2a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-12.6a2 2 0 0 1 2-2Z"/><path d="M13.4 3.8V8h4.2"/><path d="M8.4 12.6h7.2M8.4 16h5"/></svg>',
    pdf: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 3.5h6.6l4.4 4.4v10.2a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-12.6a2 2 0 0 1 2-2Z"/><path d="M13.4 3.8V8h4.2"/><path d="M8.3 13.2h7.4M8.3 16.4h4.6"/></svg>',
    download: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 3.5v9"/><path d="m6.3 9.3 3.7 3.7 3.7-3.7"/><path d="M4.5 15.5h11"/></svg>',
    inbox: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 13.5 6.4 5.8A2 2 0 0 1 8.3 4.4h7.4a2 2 0 0 1 1.9 1.4L20 13.5"/><path d="M4 13.5v3.7a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3.7h-5.2l-1 2.1H10.2l-1-2.1H4Z"/></svg>',
    telegram: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20.5 4.2 3.4 10.7c-.8.3-.8 1.4 0 1.8l4.4 1.7 1.7 4.5c.3.8 1.3.9 1.8.3l2.4-2.8 4.2 3.1c.7.5 1.7.1 1.9-.8l2.1-13c.2-1-.7-1.7-1.4-1.3Z"/><path d="m7.8 14.2 9.7-6.4-6.8 7.6"/></svg>'
  };

  const $ = (id) => document.getElementById(id);

  const elements = {
    connectionIndicator: $("connectionIndicator"),
    mediaHeading: $("mediaHeading"),
    mediaCount: $("mediaCount"),
    mediaList: $("mediaList"),
    listEmpty: $("listEmpty"),
    selectAllButton: $("selectAllButton"),
    downloadButton: $("downloadButton"),
    downloadButtonLabel: $("downloadButtonLabel"),
    noticeBanner: $("noticeBanner"),
    clearFinishedButton: $("clearFinishedButton"),
    saveLocation: $("saveLocation"),
    saveLocationHint: $("saveLocationHint"),
    settingsButton: $("settingsButton"),
    settingsPopover: $("settingsPopover"),
    showInlineButtons: $("showInlineButtons"),
    toast: $("toast")
  };

  const state = {
    settings: U.normalizeSettings(),
    tab: null,
    connection: "checking",
    connectionKind: "",
    connected: false,
    page: { media: [], chatTitle: "" },
    selected: new Set(),
    previews: new Map(),
    jobs: [],
    submitting: false,
    openingId: "",
    loadingItems: new Map(),
    busyJobActions: new Set(),
    settingsOpen: false,
    pollTimer: null,
    pageRefreshInFlight: false,
    reconnectTimer: null,
    toastTimer: null,
    noticeTimer: null,
    lastMediaSignature: "",
    bound: false
  };

  // ---------------------------------------------------------------------------
  // Small helpers
  // ---------------------------------------------------------------------------

  function make(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function clearNode(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function isTelegramUrl(url) {
    return TELEGRAM_URL_RE.test(String(url || ""));
  }

  function mediaName(item) {
    const fileName = String(item.fileName || "").trim();
    if (fileName) return fileName;
    const title = String(item.title || "").trim();
    if (title) return title;
    switch (item.kind) {
      case "photo":
        return "Telegram photo";
      case "video":
        return "Telegram video";
      case "audio":
        return "Telegram audio";
      default:
        return "Telegram file";
    }
  }

  function mediaTag(item) {
    const ext = U.extensionOf(item.fileName);
    if (ext && ext.length <= 5) return ext.toUpperCase();
    if (U.normalizeMime(item.mime) === "application/pdf" || /pdf/i.test(item.kind)) return "PDF";
    switch (item.kind) {
      case "photo":
        return "IMG";
      case "video":
        return "MP4";
      case "audio":
        return "AUDIO";
      default:
        return "FILE";
    }
  }

  function isPdf(item) {
    return (
      U.extensionOf(item.fileName) === "pdf" ||
      U.normalizeMime(item.mime) === "application/pdf" ||
      /pdf/i.test(item.title || "")
    );
  }

  function thumbKind(item) {
    if (item.kind === "photo" || item.kind === "video" || item.kind === "audio") return item.kind;
    return isPdf(item) ? "pdf" : "document";
  }

  function thumbToneClass(item) {
    return "thumb-" + thumbKind(item);
  }

  function mediaMeta(item) {
    const parts = [];
    if (item.pending) {
      if (Number(item.duration) > 0) parts.push(U.formatDuration(item.duration));
      parts.push("Open in viewer to load");
      return parts.join(" • ");
    }
    if (Number(item.size) > 0) parts.push(U.formatBytes(item.size));
    parts.push(U.typeLabelFor(item));
    if ((item.kind === "video" || item.kind === "audio") && Number(item.duration) > 0) {
      parts.push(U.formatDuration(item.duration));
    }
    return parts.join(" • ");
  }

  function getReadyMedia() {
    return (state.page.media || []).filter((item) => !item.pending && item.url);
  }

  function mediaSignature() {
    const media = state.page.media || [];
    const items = media.map((item) => [
      item.id,
      item.pending ? 1 : 0,
      item.url ? U.hashString(item.url) : "",
      item.fileName || "",
      item.kind || "",
      Number(item.size) || 0,
      Number(item.duration) || 0,
      item.title || "",
      item.preview ? item.preview.length + ":" + item.preview.slice(-24) : ""
    ]);
    return JSON.stringify([
      state.connected,
      state.connection,
      state.page.chatTitle || "",
      Array.from(state.selected).sort(),
      Array.from(state.loadingItems.keys()).sort(),
      items
    ]);
  }

  // ---------------------------------------------------------------------------
  // Toast and notice
  // ---------------------------------------------------------------------------

  function showToast(text, tone) {
    clearTimeout(state.toastTimer);
    elements.toast.textContent = text;
    elements.toast.dataset.tone = tone || "info";
    elements.toast.hidden = false;
    state.toastTimer = setTimeout(() => {
      elements.toast.hidden = true;
    }, 3400);
  }

  function showNotice(text, tone) {
    clearTimeout(state.noticeTimer);
    elements.noticeBanner.textContent = text;
    elements.noticeBanner.dataset.tone = tone || "info";
    elements.noticeBanner.hidden = false;
    state.noticeTimer = setTimeout(() => {
      elements.noticeBanner.hidden = true;
    }, 7000);
  }

  function hideNotice() {
    clearTimeout(state.noticeTimer);
    elements.noticeBanner.hidden = true;
  }

  // ---------------------------------------------------------------------------
  // Connection state
  // ---------------------------------------------------------------------------

  function renderConnection() {
    const indicator = elements.connectionIndicator;
    let stateName = "disconnected";
    let note = "Telegram Web not connected";
    if (state.connected) {
      stateName = "connected";
      note = state.page.chatTitle ? "Connected to " + state.page.chatTitle : "Telegram Web connected";
    } else if (state.connection === "checking") {
      stateName = "checking";
      note = "Checking Telegram Web…";
    }
    indicator.dataset.state = stateName;
    indicator.title = note;
    indicator.setAttribute("aria-label", note);
  }

  function setDisconnected(kind, message) {
    stopPolling();
    state.connected = false;
    state.connection = "disconnected";
    state.connectionKind = kind;
    state.connectionMessage = message;
    state.page = { media: [], chatTitle: "" };
    state.selected.clear();
    state.previews.clear();
    clearAllItemLoading();
    renderConnection();
    renderMedia(true);
  }

  function previewKeyOf(preview) {
    const value = String(preview || "");
    if (!value) return "";
    return U.hashString(value) + ":" + value.length;
  }

  function knownPreviewsPayload() {
    const payload = {};
    const media = Array.isArray(state.page.media) ? state.page.media : [];
    for (const item of media) {
      const key = item.previewKey || previewKeyOf(item.preview);
      if (key) payload[item.id] = key;
    }
    return payload;
  }

  function mergePreviews(media) {
    const liveIds = new Set();
    const merged = media.map((item) => {
      liveIds.add(item.id);
      const key = item.previewKey || previewKeyOf(item.preview);
      if (item.preview && key) state.previews.set(item.id, { key, data: item.preview });
      if (!item.preview && key) {
        const cached = state.previews.get(item.id);
        if (cached && cached.key === key) return Object.assign({}, item, { preview: cached.data });
      }
      return item;
    });
    for (const id of Array.from(state.previews.keys())) {
      if (!liveIds.has(id)) state.previews.delete(id);
    }
    return merged;
  }

  function applyPageState(response) {
    state.connected = true;
    state.connection = "connected";
    state.connectionKind = "";
    state.connectionMessage = "";
    state.page = {
      media: mergePreviews(Array.isArray(response.media) ? response.media : []),
      chatTitle: typeof response.chatTitle === "string" ? response.chatTitle : ""
    };
    const readyIds = new Set(getReadyMedia().map((item) => item.id));
    for (const id of Array.from(state.selected)) {
      if (!readyIds.has(id)) state.selected.delete(id);
    }
    // Once a pending item resolves (or disappears from the chat), stop showing
    // its loading bar. The media signature includes the loading ids, so
    // renderMedia below repaints the card without a forced full render.
    for (const id of Array.from(state.loadingItems.keys())) {
      const item = state.page.media.find((entry) => entry.id === id);
      if (!item || !item.pending) clearItemLoading(id, false);
    }
    renderConnection();
    renderMedia();
  }

  function stopPolling() {
    if (state.pollTimer) {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = null;
  }

  function startPolling() {
    stopPolling();
    state.pollTimer = setInterval(() => {
      if (document.visibilityState !== "visible" || state.pageRefreshInFlight) return;
      refreshPageState();
    }, POLL_INTERVAL_MS);
  }

  async function refreshPageState() {
    if (!state.tab || !state.connected || state.pageRefreshInFlight) return;
    state.pageRefreshInFlight = true;
    try {
      const response = await chrome.tabs.sendMessage(state.tab.id, {
        type: "TELESAVE_GET_PAGE_STATE",
        knownPreviews: knownPreviewsPayload()
      });
      if (response && response.ok) {
        applyPageState(response);
      } else {
        setDisconnected("unreachable", "Telegram Web stopped responding. Reload the Telegram tab to reconnect TeleSave.");
      }
    } catch (error) {
      const stillTelegram = isTelegramUrl(state.tab && state.tab.url);
      if (stillTelegram) {
        setDisconnected(
          "unreachable",
          "Telegram Web is still loading, or TeleSave was just installed. Reload the Telegram tab to connect."
        );
      } else {
        setDisconnected("open", "Open Telegram Web in this window, sign in, then reopen TeleSave.");
      }
    } finally {
      state.pageRefreshInFlight = false;
    }
  }

  async function connect() {
    stopPolling();
    state.connection = "checking";
    state.connected = false;
    state.page = { media: [], chatTitle: "" };
    state.selected.clear();
    state.previews.clear();
    clearAllItemLoading();
    renderConnection();

    let tab = null;
    try {
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      tab = Array.isArray(tabs) && tabs.length ? tabs[0] : null;
      if (!tab || !isTelegramUrl(tab.url)) {
        // The real action popup always sees Telegram as the active tab. When
        // the popup page is opened directly (for example during development
        // or automated tests), fall back to any open Telegram Web tab.
        const allTabs = await chrome.tabs.query({});
        const telegramTabs = (Array.isArray(allTabs) ? allTabs : []).filter((item) => isTelegramUrl(item.url));
        const preferred =
          (tab && telegramTabs.find((item) => item.windowId === tab.windowId)) || telegramTabs[0] || null;
        if (preferred) tab = preferred;
      }
    } catch (error) {
      tab = null;
    }
    state.tab = tab || null;

    if (!tab || !isTelegramUrl(tab.url)) {
      setDisconnected("open", "Open Telegram Web in this window, sign in, then reopen TeleSave.");
      return;
    }

    let response = null;
    try {
      response = await chrome.tabs.sendMessage(tab.id, { type: "TELESAVE_GET_PAGE_STATE" });
    } catch (error) {
      response = null;
    }

    if (!response || !response.ok) {
      setDisconnected(
        "unreachable",
        "Telegram Web is still loading, or TeleSave was just installed. Reload the Telegram tab to connect."
      );
      return;
    }

    applyPageState(response);
    startPolling();
  }

  async function handleReconnectAction() {
    if (state.connectionKind === "unreachable" && state.tab && Number.isInteger(state.tab.id)) {
      try {
        await chrome.tabs.reload(state.tab.id);
      } catch (error) {
        showToast("Could not reload the Telegram tab.", "error");
        return;
      }
      state.connection = "checking";
      state.connectionKind = "";
      renderConnection();
      state.reconnectTimer = setTimeout(() => {
        connect();
      }, 1300);
      return;
    }
    try {
      await chrome.tabs.create({ url: "https://web.telegram.org/k/" });
      window.close();
    } catch (error) {
      showToast("Could not open Telegram Web.", "error");
    }
  }

  // ---------------------------------------------------------------------------
  // Media list
  // ---------------------------------------------------------------------------

  function clearItemLoading(id, rerender) {
    const entry = state.loadingItems.get(id);
    if (!entry) return false;
    clearTimeout(entry.timer);
    state.loadingItems.delete(id);
    if (rerender) renderMedia(true);
    return true;
  }

  function clearAllItemLoading() {
    for (const entry of state.loadingItems.values()) clearTimeout(entry.timer);
    state.loadingItems.clear();
  }

  function markItemLoading(id) {
    const existing = state.loadingItems.get(id);
    if (existing) clearTimeout(existing.timer);
    const timer = setTimeout(() => {
      if (state.loadingItems.delete(id)) renderMedia(true);
    }, PENDING_LOAD_TIMEOUT_MS);
    state.loadingItems.set(id, { timer });
    renderMedia(true);
  }

  function buildThumb(item) {
    const thumb = make("span", "thumb " + thumbToneClass(item));
    if (item.preview && item.preview.startsWith("data:image/")) {
      const img = document.createElement("img");
      img.src = item.preview;
      img.alt = "";
      img.draggable = false;
      thumb.appendChild(img);
    } else {
      const icon = make("span", "thumb-icon");
      icon.innerHTML = ICONS[thumbKind(item)] || ICONS.document;
      thumb.appendChild(icon);
    }
    if (item.pending) {
      const dot = make("span", "thumb-dot");
      dot.innerHTML = item.kind === "video" ? ICONS.playSmall : ICONS.clock;
      thumb.appendChild(dot);
    }
    return thumb;
  }

  function findJobForMedia(mediaId) {
    let terminal = null;
    for (const job of state.jobs || []) {
      if (!job || !job.media || job.media.id !== mediaId) continue;
      if (ACTIVE_JOB_STATUSES.has(job.status)) return job;
      if (!terminal) terminal = job;
    }
    return terminal;
  }

  function buildMediaCard(item) {
    const pending = !!item.pending || !item.url;
    const selected = !pending && state.selected.has(item.id);
    const loading = pending && state.loadingItems.has(item.id);
    const name = mediaName(item);

    const card = document.createElement("div");
    card.className =
      "media-card" +
      (selected ? " is-selected" : "") +
      (pending ? " is-pending" : "") +
      (loading ? " is-loading" : "");
    card.dataset.mediaId = item.id;
    if (loading) card.setAttribute("aria-busy", "true");

    const row = make("div", "media-row");
    const main = document.createElement("button");
    main.type = "button";
    main.className = "media-main";
    main.title = loading
      ? "Loading " + name + " in Telegram's viewer"
      : pending
        ? "Open " + name + " in Telegram's viewer"
        : name;
    if (pending) {
      main.setAttribute(
        "aria-label",
        loading ? "Loading " + name + " in the Telegram viewer" : "Open " + name + " in the Telegram viewer"
      );
    } else {
      main.setAttribute("aria-pressed", selected ? "true" : "false");
      main.setAttribute("aria-label", (selected ? "Selected: " : "Select ") + name);
    }

    const check = make("span", "check" + (pending ? " is-pending" : "") + (loading ? " is-loading" : ""));
    check.innerHTML = pending ? ICONS.lock : ICONS.check;
    main.appendChild(check);
    main.appendChild(buildThumb(item));

    const info = make("span", "media-info");
    info.appendChild(make("span", "media-name", name));
    info.appendChild(make("span", "media-meta", mediaMeta(item)));
    main.appendChild(info);
    main.addEventListener("click", () => {
      if (pending) {
        if (state.loadingItems.has(item.id)) return;
        openPendingItem(item);
      } else {
        toggleSelection(item.id);
      }
    });
    row.appendChild(main);

    const side = make("div", "media-side");
    if (pending) {
      side.appendChild(
        make("span", "media-tag media-tag-open" + (loading ? " is-loading" : ""), loading ? "Loading…" : "Open")
      );
    } else {
      side.appendChild(make("span", "media-tag" + (isPdf(item) ? " media-tag-pdf" : ""), mediaTag(item)));
      const quick = make("button", "media-quick-download");
      quick.type = "button";
      quick.dataset.quickDownload = item.id;
      quick.innerHTML = ICONS.download;
      quick.title = "Download " + name;
      quick.setAttribute("aria-label", "Download " + name);
      quick.addEventListener("click", (event) => {
        event.stopPropagation();
        downloadSingleItem(item);
      });
      side.appendChild(quick);
    }
    row.appendChild(side);
    card.appendChild(row);

    const box = make("div", "media-job");
    box.hidden = true;

    const top = make("div", "media-job-top");
    const bar = make("div", "job-bar");
    bar.appendChild(document.createElement("span"));
    bar.setAttribute("role", "progressbar");
    bar.setAttribute("aria-valuemin", "0");
    bar.setAttribute("aria-valuemax", "100");
    top.appendChild(bar);
    top.appendChild(make("span", "job-percent"));
    box.appendChild(top);

    const bottom = make("div", "job-bottom");
    bottom.appendChild(make("span", "job-status"));
    bottom.appendChild(make("div", "job-actions"));
    box.appendChild(bottom);
    card.appendChild(box);

    if (loading) {
      const progress = make("span", "media-progress");
      progress.setAttribute("aria-hidden", "true");
      progress.appendChild(make("span", "media-progress-bar"));
      card.appendChild(progress);
    }

    updateCardJob(card, pending ? null : findJobForMedia(item.id));
    return card;
  }

  // Update a card's integrated download footer in place. Progress broadcasts
  // arrive every few hundred milliseconds, so keeping the card and its action
  // buttons stable is what makes Cancel clickable while a file is downloading.
  function updateCardJob(card, job) {
    const box = card.querySelector(".media-job");
    const quick = card.querySelector(".media-quick-download");
    if (!box) return;

    if (!job) {
      delete card.dataset.jobId;
      delete card.dataset.status;
      card.classList.remove("has-job");
      box.hidden = true;
      delete box.dataset.jobId;
      delete box.dataset.status;
      if (quick) {
        quick.hidden = false;
        quick.disabled = !!state.submitting;
      }
      return;
    }

    const view = jobView(job);
    card.dataset.jobId = job.id;
    card.dataset.status = view.status;
    card.classList.add("has-job");
    box.hidden = false;
    box.dataset.jobId = job.id;
    box.dataset.status = view.status;

    if (quick) {
      // A card with a job footer already carries that file's state and actions
      // (including Retry after a failure), so the separate quick-download
      // button is only shown on plain ready cards.
      quick.hidden = true;
      quick.disabled = true;
    }

    box.querySelector(".job-percent").textContent = view.percentText;

    const bar = box.querySelector(".job-bar");
    bar.classList.toggle("is-indeterminate", view.indeterminate);
    const fill = bar.firstElementChild;
    fill.style.width = view.indeterminate ? "" : Math.max(view.percent, view.percent > 0 ? 3 : 0) + "%";
    if (view.indeterminate) {
      bar.removeAttribute("aria-valuenow");
    } else {
      bar.setAttribute("aria-valuenow", String(view.percent));
    }

    const status = box.querySelector(".job-status");
    if (status.textContent !== view.statusText) status.textContent = view.statusText;
    status.title = view.statusText;

    const actions = box.querySelector(".job-actions");
    const desired = new Map(view.actions.map((item) => [item.action, item]));
    for (const button of Array.from(actions.children)) {
      const action = button.dataset.jobAction;
      if (!desired.has(action)) {
        button.remove();
        continue;
      }
      const spec = desired.get(action);
      desired.delete(action);
      const busy = state.busyJobActions.has(jobActionKey(job.id, action));
      button.disabled = busy;
      button.classList.toggle("is-busy", busy);
      const label = busy && action === "cancel" ? "Canceling…" : spec.label;
      if (button.textContent !== label) button.textContent = label;
    }
    for (const [action, spec] of desired) {
      const button = make("button", "job-action", spec.label);
      button.type = "button";
      button.dataset.jobAction = action;
      button.dataset.jobId = job.id;
      const busy = state.busyJobActions.has(jobActionKey(job.id, action));
      button.disabled = busy;
      button.classList.toggle("is-busy", busy);
      if (busy && action === "cancel") button.textContent = "Canceling…";
      actions.appendChild(button);
    }
  }

  function toggleSelection(id) {
    if (state.selected.has(id)) state.selected.delete(id);
    else state.selected.add(id);
    renderMedia(true);
  }

  async function openPendingItem(item) {
    if (!state.tab) return;
    // A pending item can only be opened once at a time. Remember it as loading
    // until the viewer exposes its stream URL (or the timeout expires) so
    // repeated clicks never re-open the same viewer/media multiple times.
    if (state.loadingItems.has(item.id) || state.openingId) return;
    state.openingId = item.id;
    markItemLoading(item.id);
    let keepLoading = false;
    try {
      const response = await chrome.tabs.sendMessage(state.tab.id, {
        type: "TELESAVE_OPEN_PENDING",
        id: item.id
      });
      if (response && response.ok) {
        keepLoading = true;
        showNotice("Opened in Telegram. TeleSave is loading it — this can take a moment for large videos.", "info");
        setTimeout(() => {
          if (document.visibilityState === "visible") refreshPageState();
        }, 650);
        setTimeout(() => {
          if (document.visibilityState === "visible") refreshPageState();
        }, 1400);
        setTimeout(() => {
          if (document.visibilityState === "visible") refreshPageState();
        }, 2300);
      } else {
        showToast((response && response.error) || "Could not open that message. Scroll to it in Telegram and open it there.", "error");
      }
    } catch (error) {
      showToast("Could not reach the Telegram tab. Reload it and try again.", "error");
    } finally {
      state.openingId = "";
      if (!keepLoading) clearItemLoading(item.id, false);
      renderMedia(true);
    }
  }

  function renderEmptyState() {
    const container = elements.listEmpty;
    clearNode(container);

    let iconName = "inbox";
    let title = "";
    let text = "";
    let actionLabel = "";
    let action = null;

    if (!state.connected) {
      iconName = "telegram";
      title = state.connection === "checking" ? "Looking for Telegram Web…" : "Telegram Web isn't connected";
      text = state.connection === "checking" ? "Checking the active tab." : state.connectionMessage;
      if (state.connection !== "checking") {
        actionLabel = state.connectionKind === "unreachable" ? "Reload Telegram tab" : "Open Telegram Web";
        action = handleReconnectAction;
      }
    } else {
      iconName = "inbox";
      title = "No media found yet";
      text = "Open a chat with photos, videos, or files. Protected videos appear here after you open them in the media viewer.";
    }

    const icon = make("span", "empty-icon");
    icon.innerHTML = ICONS[iconName] || ICONS.inbox;
    container.appendChild(icon);
    container.appendChild(make("p", "empty-title", title));
    container.appendChild(make("p", "empty-text", text));

    if (action) {
      const button = make("button", "empty-action", actionLabel);
      button.type = "button";
      button.addEventListener("click", action);
      container.appendChild(button);
    }
  }

  function updateSelectionControls() {
    const ready = state.connected ? getReadyMedia() : [];
    const selectedReady = ready.filter((item) => state.selected.has(item.id));
    const allReadySelected = ready.length > 0 && selectedReady.length === ready.length;

    elements.selectAllButton.disabled = !state.connected || ready.length === 0;
    elements.selectAllButton.textContent = allReadySelected ? "Clear selection" : "Select all";

    const selectedCount = ready.filter((item) => state.selected.has(item.id)).length;
    elements.downloadButton.disabled = !state.connected || state.submitting || selectedCount === 0;
    elements.downloadButton.classList.toggle("is-busy", state.submitting);
    elements.downloadButtonLabel.textContent = state.submitting
      ? "Starting…"
      : selectedCount > 0
        ? "Download selected (" + selectedCount + ")"
        : "Download selected";

    for (const button of elements.mediaList.querySelectorAll(".media-quick-download")) {
      button.disabled = !!state.submitting || button.hidden;
    }
  }

  function renderMedia(force) {
    const signature = mediaSignature();
    if (!force && signature === state.lastMediaSignature) return;
    state.lastMediaSignature = signature;

    const media = state.connected ? state.page.media || [] : [];
    const visible = media;
    elements.mediaCount.textContent = media.length === 1 ? "1 item" : media.length + " items";
    elements.mediaHeading.textContent = "Media found in this chat";

    // Re-rendering replaces every card, so remember which card had keyboard
    // focus and put focus back on its replacement (for example after pressing
    // Enter or Space to toggle selection).
    const activeCard = document.activeElement && elements.mediaList.contains(document.activeElement)
      ? document.activeElement.closest(".media-card")
      : null;
    const focusedMediaId = activeCard ? activeCard.dataset.mediaId || "" : "";

    if (visible.length === 0) {
      elements.mediaList.hidden = true;
      clearNode(elements.mediaList);
      elements.listEmpty.hidden = false;
      renderEmptyState();
    } else {
      elements.listEmpty.hidden = true;
      clearNode(elements.listEmpty);
      elements.mediaList.hidden = false;
      const previousScroll = elements.mediaList.scrollTop;
      const fragment = document.createDocumentFragment();
      for (const item of visible) fragment.appendChild(buildMediaCard(item));
      clearNode(elements.mediaList);
      elements.mediaList.appendChild(fragment);
      elements.mediaList.scrollTop = previousScroll;
      if (focusedMediaId) {
        const replacement = Array.from(elements.mediaList.children).find(
          (card) => card.dataset.mediaId === focusedMediaId
        );
        const main = replacement && replacement.querySelector(".media-main");
        if (main) main.focus({ preventScroll: true });
      }
    }

    renderJobs();
    updateSelectionControls();
  }

  async function handleSelectAll() {
    const ready = getReadyMedia();
    if (ready.length === 0) return;
    const allSelected = ready.every((item) => state.selected.has(item.id));
    if (allSelected) {
      for (const item of ready) state.selected.delete(item.id);
    } else {
      for (const item of ready) state.selected.add(item.id);
    }
    renderMedia(true);
  }

  async function startDownloads(selectedItems, options) {
    if (state.submitting) return;
    if (selectedItems.length === 0) return;
    const clearSelection = !options || options.clearSelection !== false;

    state.submitting = true;
    hideNotice();
    updateSelectionControls();

    try {
      await persistSettings();
      const payload = selectedItems.map((item) => ({
        id: item.id,
        url: item.url,
        kind: item.kind,
        fileName: item.fileName || "",
        mime: item.mime || "",
        size: Number(item.size) || 0,
        duration: Number(item.duration) || 0,
        source: item.source || "chat"
      }));
      const response = await chrome.runtime.sendMessage({
        type: "TELESAVE_ENQUEUE_DOWNLOADS",
        tabId: state.tab && Number.isInteger(state.tab.id) ? state.tab.id : undefined,
        media: payload,
        options: state.settings
      });

      if (response && response.ok) {
        const count = Array.isArray(response.jobIds) ? response.jobIds.length : selectedItems.length;
        if (clearSelection) state.selected.clear();
        showNotice(
          count === 1
            ? "Download added. You can close this popup — it will keep going."
            : count + " downloads added. You can close this popup — they’ll keep going.",
          "info"
        );
        await refreshJobs();
      } else {
        showNotice((response && response.error) || "Could not start the download. Please try again.", "error");
      }
    } catch (error) {
      showNotice((error && error.message) || "Could not start the download. Please try again.", "error");
    } finally {
      state.submitting = false;
      renderMedia(true);
    }
  }

  async function handleDownloadSelected() {
    const selectedItems = getReadyMedia().filter((item) => state.selected.has(item.id));
    await startDownloads(selectedItems, { clearSelection: true });
  }

  async function downloadSingleItem(item) {
    if (!item || item.pending || !item.url) return;
    await startDownloads([item], { clearSelection: false });
  }

  // ---------------------------------------------------------------------------
  // Download state on media cards
  // ---------------------------------------------------------------------------

  function savedLocationLabel(saveLocation) {
    if (saveLocation === "telesave") return "Downloads/TeleSave";
    if (saveLocation === "ask") return "the location you chose";
    return "Downloads";
  }

  function jobView(job) {
    const total = Number(job.total) || 0;
    const received = Math.max(0, Number(job.received) || 0);
    const status = job.status || "queued";
    let percent = 0;
    let percentText = "";
    let statusText = "";
    let indeterminate = false;
    let actions = [];

    if (status === "queued") {
      statusText = "Waiting to start";
      percentText = "Queued";
      actions = [{ action: "cancel", label: "Cancel" }];
    } else if (status === "fetching") {
      if (total > 0) {
        percent = Math.max(0, Math.min(100, Math.floor((received / total) * 100)));
        percentText = percent + "%";
      } else {
        indeterminate = true;
        percentText = "";
      }
      statusText = received <= 0
        ? "Connecting to Telegram…"
        : total > 0
          ? U.formatBytes(received) + " of " + U.formatBytes(total)
          : U.formatBytes(received) + " downloaded";
      actions = [{ action: "cancel", label: "Cancel" }];
    } else if (status === "saving") {
      percent = 100;
      percentText = "100%";
      statusText = "Saving to " + savedLocationLabel(job.options && job.options.saveLocation) + "…";
      actions = [{ action: "cancel", label: "Cancel" }];
    } else if (status === "completed") {
      percent = 100;
      percentText = "Done";
      statusText = "Saved to " + savedLocationLabel(job.options && job.options.saveLocation);
      if (job.downloadId != null) actions.push({ action: "show", label: "Show in folder" });
      actions.push({ action: "dismiss", label: "Dismiss" });
    } else if (status === "cancelled") {
      percent = 100;
      percentText = "Canceled";
      statusText = "Canceled.";
      actions = [
        { action: "retry", label: "Retry" },
        { action: "dismiss", label: "Dismiss" }
      ];
    } else {
      percent = 100;
      percentText = "Failed";
      statusText = job.error || "Download failed.";
      actions = [
        { action: "retry", label: "Retry" },
        { action: "dismiss", label: "Dismiss" }
      ];
    }

    return { status, percent, percentText, statusText, indeterminate, actions };
  }

  function jobActionKey(jobId, action) {
    return String(jobId) + ":" + String(action);
  }

  function renderJobs() {
    const jobs = state.jobs || [];
    const hasFinished = jobs.some((job) => U.isTerminalStatus(job.status));
    elements.clearFinishedButton.hidden = !hasFinished;

    for (const card of Array.from(elements.mediaList.querySelectorAll(".media-card"))) {
      const id = card.dataset.mediaId;
      if (!id) continue;
      updateCardJob(card, findJobForMedia(id));
    }
  }

  async function refreshJobs() {
    try {
      const response = await chrome.runtime.sendMessage({ type: "TELESAVE_GET_JOBS" });
      if (response && response.ok && Array.isArray(response.jobs)) {
        state.jobs = response.jobs;
        renderJobs();
      }
    } catch (error) {
      // The service worker may be restarting; the next update will refresh.
    }
  }

  async function handleJobAction(button) {
    const action = button.dataset.jobAction;
    const jobId = button.dataset.jobId;
    if (!action || !jobId) return;

    if (action === "show") {
      const job = state.jobs.find((item) => item.id === jobId);
      if (job && job.downloadId != null) {
        try {
          chrome.downloads.show(job.downloadId);
        } catch (error) {
          // Ignore; the download may have been removed from history.
        }
      }
      return;
    }

    const key = jobActionKey(jobId, action);
    if (state.busyJobActions.has(key)) return;
    state.busyJobActions.add(key);
    renderJobs();

    const messageType =
      action === "cancel" ? "TELESAVE_CANCEL_JOB" : action === "retry" ? "TELESAVE_RETRY_JOB" : "TELESAVE_DISMISS_JOB";
    try {
      const response = await chrome.runtime.sendMessage({ type: messageType, jobId });
      if (response && response.ok === false && response.error) {
        showToast(response.error, "error");
      }
      await refreshJobs();
    } catch (error) {
      showToast("Could not update the download. Try again.", "error");
    } finally {
      state.busyJobActions.delete(key);
      renderJobs();
    }
  }

  async function handleClearFinished() {
    const finished = state.jobs.filter((job) => U.isTerminalStatus(job.status));
    if (finished.length === 0) return;
    elements.clearFinishedButton.disabled = true;
    try {
      for (const job of finished) {
        await chrome.runtime.sendMessage({ type: "TELESAVE_DISMISS_JOB", jobId: job.id });
      }
      await refreshJobs();
    } catch (error) {
      showToast("Could not clear finished downloads.", "error");
    } finally {
      elements.clearFinishedButton.disabled = false;
    }
  }

  // ---------------------------------------------------------------------------
  // Settings
  // ---------------------------------------------------------------------------

  function updateSettingsHints() {
    const location = state.settings.saveLocation;
    if (location === "telesave") {
      elements.saveLocationHint.textContent = "Saved in a TeleSave folder inside Downloads.";
    } else if (location === "ask") {
      elements.saveLocationHint.textContent = "Chrome asks where to save each file.";
    } else {
      elements.saveLocationHint.textContent = "Saved directly to your Downloads folder.";
    }
  }

  function renderSettings() {
    state.settings = U.normalizeSettings(state.settings);
    if (elements.saveLocation.value !== state.settings.saveLocation) {
      elements.saveLocation.value = state.settings.saveLocation;
    }
    elements.showInlineButtons.checked = state.settings.showInlineButtons;
    updateSettingsHints();
  }

  async function loadSettings() {
    try {
      const stored = await chrome.storage.local.get("settings");
      state.settings = U.normalizeSettings(stored && stored.settings);
    } catch (error) {
      state.settings = U.normalizeSettings();
    }
    renderSettings();
  }

  async function persistSettings() {
    state.settings = U.normalizeSettings(state.settings);
    renderSettings();
    try {
      await chrome.storage.local.set({ settings: state.settings });
    } catch (error) {
      // The in-memory settings still apply to this popup session.
    }
  }

  function setSettingsOpen(open) {
    state.settingsOpen = !!open;
    elements.settingsPopover.hidden = !state.settingsOpen;
    elements.settingsButton.setAttribute("aria-expanded", state.settingsOpen ? "true" : "false");
  }

  // ---------------------------------------------------------------------------
  // Event wiring
  // ---------------------------------------------------------------------------

  function bindEvents() {
    if (state.bound) return;
    state.bound = true;

    elements.selectAllButton.addEventListener("click", handleSelectAll);
    elements.downloadButton.addEventListener("click", handleDownloadSelected);
    elements.clearFinishedButton.addEventListener("click", handleClearFinished);

    elements.mediaList.addEventListener("click", (event) => {
      const button = event.target.closest("[data-job-action]");
      if (button) handleJobAction(button);
    });

    elements.saveLocation.addEventListener("change", () => {
      state.settings = U.normalizeSettings({ ...state.settings, saveLocation: elements.saveLocation.value });
      persistSettings();
    });

    elements.showInlineButtons.addEventListener("change", () => {
      state.settings = U.normalizeSettings({ ...state.settings, showInlineButtons: elements.showInlineButtons.checked });
      persistSettings();
    });

    elements.settingsButton.addEventListener("click", () => {
      setSettingsOpen(!state.settingsOpen);
    });

    document.addEventListener("click", (event) => {
      if (!state.settingsOpen) return;
      if (elements.settingsPopover.contains(event.target) || elements.settingsButton.contains(event.target)) return;
      setSettingsOpen(false);
    });

    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && state.settingsOpen) {
        setSettingsOpen(false);
        elements.settingsButton.focus();
      }
    });

    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        if (state.connected) refreshPageState();
        refreshJobs();
      }
    });

    try {
      chrome.runtime.onMessage.addListener((message) => {
        if (message && message.type === "TELESAVE_JOBS_UPDATED") {
          refreshJobs();
        }
      });
      chrome.storage.onChanged.addListener((changes, areaName) => {
        if (areaName === "local" && changes.settings) {
          state.settings = U.normalizeSettings(changes.settings.newValue);
          renderSettings();
        }
      });
    } catch (error) {
      // Listeners are optional; polling still keeps the popup current.
    }
  }

  async function boot() {
    bindEvents();
    renderConnection();
    renderSettings();
    renderJobs();
    await loadSettings();
    refreshJobs();
    connect();
  }

  // Expose a tiny debug surface for automated tests and the preview harness.
  globalThis.__teleSavePopup = {
    state,
    refreshPageState,
    refreshJobs,
    connect
  };

  boot();
})();
