/*
 * TeleSave content script.
 *
 * Runs inside Telegram Web (K and A) in the extension's isolated world.
 * Responsibilities:
 *   1. Discover downloadable media in the chat and the open media viewer.
 *   2. Inject a TeleSave download button into Telegram's media viewer.
 *   3. Fetch media from the page's own origin and stream it to the service
 *      worker in acknowledged chunks (blob: URLs only resolve here).
 */
(function initTeleSaveContent() {
  "use strict";

  if (globalThis.__teleSaveContentLoaded) return;
  globalThis.__teleSaveContentLoaded = true;

  const U = globalThis.TeleSaveUtils;
  if (!U || !/^https?:$/.test(location.protocol)) return;

  const ALLOWED_HOSTS = new Set([
    "web.telegram.org",
    "webk.telegram.org",
    "webz.telegram.org"
  ]);
  if (!ALLOWED_HOSTS.has(location.hostname)) return;

  const RANGE_REQUEST_BYTES = 4 * 1024 * 1024;
  const STREAM_MESSAGE_BYTES = 512 * 1024;
  const IDLE_TIMEOUT_MS = 30000;
  const MAX_RESOLVED_ITEMS = 2000;
  const MAX_PENDING_ITEMS = 2000;
  const MAX_PREVIEW_CACHE = 2400;
  const PREVIEW_EDGE_PX = 112;
  const PAGE_OPEN_TIMEOUT_MS = 1500;
  const SCAN_DEBOUNCE_MS = 200;
  const POLL_INTERVAL_MS = 1600;
  const VIEWER_BUTTON_CLASS = "telesave-inline-btn";
  const TOAST_CLASS = "telesave-toast";

  const ICON_DOWNLOAD =
    '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' +
    '<path d="M12 3.5v11.2"></path><path d="m7.6 10.4 4.4 4.4 4.4-4.4"></path>' +
    '<path d="M5 16.8v2.4a1.3 1.3 0 0 0 1.3 1.3h11.4a1.3 1.3 0 0 0 1.3-1.3v-2.4"></path></svg>';

  // ---------------------------------------------------------------------------
  // Page state
  // ---------------------------------------------------------------------------

  let chatKey = getChatKey();
  let chatTitle = "";
  let showInlineButtons = true;

  /** @type {Map<string, any>} */
  let resolvedRecords = new Map();
  /** @type {Map<string, string>} */
  let resolvedUrlIds = new Map();
  /** @type {Map<string, string>} */
  let resolvedPosterIds = new Map();
  /** @type {Map<string, string>} */
  let resolvedMidIds = new Map();
  /** @type {Map<string, any>} */
  let pendingRecords = new Map();
  /** @type {Map<string, {element: Element}>} */
  let pendingElements = new Map();
  /** @type {Map<string, string>} */
  let posterToPendingId = new Map();
  /** @type {Map<string, string>} */
  let previewBySource = new Map();

  let currentViewerId = null;
  let activeChatMid = "";
  let viewerWasOpen = false;
  let scanSequence = 0;
  let lastScanAt = 0;
  let scanTimer = null;
  let lastKnownHref = location.href;
  let startedAt = Date.now();

  /** @type {Map<string, {controller: AbortController, cancelled: boolean}>} */
  const fetchSessions = new Map();
  /** @type {Map<string, any>} */
  const pageStreams = new Map();
  /** @type {Map<string, {resolve: Function, timer: any}>} */
  const pageOpenRequests = new Map();
  let pageStreamSeq = 0;
  let pageOpenSeq = 0;
  let toastEl = null;
  let toastTimer = null;

  function getChatKey() {
    const match = /^#(-?\d+)/.exec(location.hash);
    if (match) return "chat:" + match[1];
    return "page:" + location.pathname + location.hash;
  }

  function isVisible(el) {
    if (!el || !(el instanceof Element)) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function getChatTitle() {
    const selectors = [
      ".chat-info .peer-title",
      ".chat .chat-info .title",
      ".chat-info .title",
      ".chatlist-chat.active .peer-title",
      ".chatlist .chatlist-chat.active .peer-title",
      ".chat .topbar .peer-title",
      ".chat .top .peer-title"
    ];
    for (const selector of selectors) {
      const el = document.querySelector(selector);
      if (!el || !isVisible(el)) continue;
      const text = (el.textContent || "").replace(/\s+/g, " ").trim();
      if (text) return text.slice(0, 80);
    }
    return "";
  }

  function resetMediaState() {
    resolvedRecords = new Map();
    resolvedUrlIds = new Map();
    resolvedPosterIds = new Map();
    resolvedMidIds = new Map();
    pendingRecords = new Map();
    pendingElements = new Map();
    posterToPendingId = new Map();
    currentViewerId = null;
    activeChatMid = "";
    viewerWasOpen = false;
  }

  function previewKey(preview) {
    const value = String(preview || "");
    if (!value) return "";
    return U.hashString(value) + ":" + value.length;
  }

  function publicMedia(media, knownPreviews) {
    const preview = media.preview || "";
    const key = previewKey(preview);
    const known = knownPreviews && typeof knownPreviews === "object" ? knownPreviews[media.id] : undefined;
    const includePreview = !!preview && (!knownPreviews || known !== key);
    return {
      id: media.id,
      url: media.url || "",
      kind: media.kind,
      fileName: media.fileName || "",
      mime: media.mime || "",
      size: Number(media.size) || 0,
      duration: Number(media.duration) || 0,
      source: media.source || "chat",
      pending: !!media.pending,
      canOpen: !!media.canOpen,
      preview: includePreview ? preview : "",
      previewKey: key,
      title: media.title || "",
      bubbleMid: media.bubbleMid || ""
    };
  }

  function chatOrderFor(media) {
    const mid = String((media && media.bubbleMid) || "").trim();
    if (!/^-?\d+$/.test(mid)) return null;
    const value = Number(mid);
    return Number.isFinite(value) ? value : null;
  }

  function chatTimestampFor(value) {
    const timestamp = Number(value);
    return Number.isFinite(timestamp) && timestamp > 0 ? timestamp : 0;
  }

  function applyChatPosition(record, order, scan, timestamp, mid) {
    if (!record) return;
    record.domOrder = order;
    record.seenScan = scan;
    if (timestamp) record.bubbleTimestamp = timestamp;
    if (mid && !record.bubbleMid) record.bubbleMid = mid;
  }

  function compareChatOrder(a, b) {
    // Bubbles visible in the same scan are in the chat's exact visual order,
    // regardless of message-id or timestamp quirks.
    if (
      a.seenScan &&
      a.seenScan === b.seenScan &&
      Number.isFinite(a.domOrder) &&
      Number.isFinite(b.domOrder) &&
      a.domOrder !== b.domOrder
    ) {
      return a.domOrder - b.domOrder;
    }
    const aTime = Number(a.bubbleTimestamp) || 0;
    const bTime = Number(b.bubbleTimestamp) || 0;
    if (aTime && bTime && aTime !== bTime) return aTime - bTime;
    const aOrder = chatOrderFor(a);
    const bOrder = chatOrderFor(b);
    if (aOrder !== null && bOrder !== null && aOrder !== bOrder) return aOrder - bOrder;
    if (aOrder !== null && bOrder === null) return -1;
    if (aOrder === null && bOrder !== null) return 1;
    const aSeen = Number(a.discoveredAt) || 0;
    const bSeen = Number(b.discoveredAt) || 0;
    if (aSeen !== bSeen) return aSeen - bSeen;
    return String(a.id || "").localeCompare(String(b.id || ""));
  }

  function buildPageState(knownPreviews) {
    // Resolved and pending items live in separate maps, but the popup should
    // always mirror the chat's own message order rather than the order in
    // which items happened to be opened or discovered.
    const ordered = [...resolvedRecords.values(), ...pendingRecords.values()].sort(compareChatOrder);
    return {
      ok: true,
      connected: true,
      chatTitle: chatTitle || "this chat",
      chatKey,
      pageUrl: location.href,
      viewerOpen: !!document.querySelector(".media-viewer-whole"),
      currentViewerId,
      media: ordered.map((item) => publicMedia(item, knownPreviews))
    };
  }

  // ---------------------------------------------------------------------------
  // Preview thumbnails (small JPEG data URLs rendered in the popup)
  // ---------------------------------------------------------------------------

  function captureImagePreview(imgEl) {
    if (!imgEl) return "";
    const width = imgEl.naturalWidth || 0;
    const height = imgEl.naturalHeight || 0;
    if (!width || !height) return "";
    try {
      const edge = PREVIEW_EDGE_PX;
      const scale = Math.min(1, edge / Math.max(width, height));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(width * scale));
      canvas.height = Math.max(1, Math.round(height * scale));
      const context = canvas.getContext("2d");
      if (!context) return "";
      context.drawImage(imgEl, 0, 0, canvas.width, canvas.height);
      const data = canvas.toDataURL("image/jpeg", 0.72);
      return data.length <= 300000 ? data : "";
    } catch (error) {
      // Cross-origin (tainted) images cannot be read; fall back to an icon.
      return "";
    }
  }

  function previewForImageElement(imgEl) {
    if (!imgEl) return "";
    const source = imgEl.currentSrc || imgEl.src || "";
    if (source && previewBySource.has(source)) return previewBySource.get(source);
    const captured = captureImagePreview(imgEl);
    if (captured && source) {
      previewBySource.set(source, captured);
      while (previewBySource.size > MAX_PREVIEW_CACHE) {
        previewBySource.delete(previewBySource.keys().next().value);
      }
    }
    return captured;
  }

  // ---------------------------------------------------------------------------
  // DOM discovery: chat bubbles
  // ---------------------------------------------------------------------------

  function cleanText(value, maxLength) {
    return String(value || "").replace(/\s+/g, " ").trim().slice(0, maxLength || 120);
  }

  function captionTitle(el, fallback) {
    const message = el.querySelector(".message, .caption, .document-message");
    const raw = message ? message.innerText || message.textContent || "" : "";
    if (raw) {
      const titled = /Title\s*:\s*([^\n\r]+)/i.exec(raw);
      if (titled) {
        const value = cleanText(titled[1], 72);
        if (value) return value;
      }
      const firstLine = cleanText(raw.split(/\n/).find((line) => line.trim()) || "", 72);
      if (firstLine && firstLine.length > 1) return firstLine;
    }
    return fallback;
  }

  function rawImageUrl(imgEl) {
    if (!imgEl) return "";
    const value = imgEl.currentSrc || imgEl.getAttribute("src") || imgEl.src || "";
    if (!value) return "";
    if (/^(blob:|data:)/i.test(value)) return value;
    if (/^https?:/i.test(value)) return value;
    return "";
  }

  function documentExtFromIcon(el) {
    const iconText = el.querySelector(".document-ico-text");
    const value = cleanText(iconText && iconText.textContent, 8).replace(/[^a-z0-9]/gi, "");
    return value ? value.toLowerCase() : "";
  }

  function scanBubbles(now) {
    const nextElements = new Map();
    const resolvedMids = new Set(resolvedMidIds.keys());

    const candidates = document.querySelectorAll(
      ".bubble[data-mid], .document-container[data-mid]"
    );

    scanSequence += 1;
    const currentScan = scanSequence;
    let order = 0;
    for (const el of candidates) {
      if (el.closest(".media-viewer-whole, #stories-viewer, .pinned-audio")) continue;
      if (el.classList.contains("service") || el.classList.contains("is-date") || el.classList.contains("is-fake")) continue;
      if (!isVisible(el)) continue;

      const mid = el.getAttribute("data-mid");
      if (!mid) continue;
      order += 1;
      const timestamp = chatTimestampFor(el.getAttribute("data-timestamp"));

      const id = "chat-" + mid;
      const posterImg = el.querySelector("img.media-photo, img.thumbnail");
      const posterUrl = rawImageUrl(posterImg);

      const resolvedByMid = resolvedMidIds.get(mid);
      const resolvedByPoster = !resolvedByMid && posterUrl ? resolvedPosterIds.get(posterUrl) : "";
      if (resolvedByMid || resolvedByPoster) {
        const record = resolvedRecords.get(resolvedByMid || resolvedByPoster);
        if (record) {
          applyChatPosition(record, order, currentScan, timestamp, mid);
          if (!resolvedByMid && record.bubbleMid) resolvedMidIds.set(mid, record.id);
        }
        if (resolvedMids.has(mid) || (posterUrl && resolvedPosterIds.has(posterUrl))) continue;
      }

      let kind = "";
      if (
        el.classList.contains("document-container") ||
        el.classList.contains("document") ||
        el.querySelector(".document-name, .document-wrapper .document-ico")
      ) {
        kind = "document";
      } else if (el.classList.contains("video") || el.querySelector(".video-play, .video-time")) {
        kind = "video";
      } else if (
        el.classList.contains("audio") ||
        el.classList.contains("voice") ||
        el.querySelector("audio-element, .audio-time, .voice-time")
      ) {
        kind = "audio";
      } else if (el.classList.contains("photo") || el.querySelector(".attachment img.media-photo")) {
        kind = "photo";
      }
      if (!kind) continue;

      let fileName = "";
      let mime = "";
      let size = 0;
      let duration = 0;
      let title = "";
      let attachment = el.querySelector(".attachment") || el;

      if (kind === "video") {
        const timeEl = el.querySelector(".video-time");
        duration = U.parseDurationLabel(timeEl && timeEl.textContent) || 0;
        title = captionTitle(el, "Video message");
        attachment = el.querySelector(".attachment") || el;
      } else if (kind === "audio") {
        const timeEl = el.querySelector(".audio-time, .voice-time, .duration");
        duration = U.parseDurationLabel(timeEl && timeEl.textContent) || 0;
        title = captionTitle(el, "Audio message");
        attachment = el.querySelector(".attachment, audio-element") || el;
      } else if (kind === "document") {
        const nameEl = el.querySelector(".document-name");
        const rawName = cleanText(nameEl && nameEl.textContent, 180);
        const ext = documentExtFromIcon(el);
        if (rawName) {
          fileName = U.extensionOf(rawName) || !ext ? rawName : rawName + "." + ext;
        } else if (ext) {
          fileName = "Telegram file." + ext;
        }
        const sizeEl = el.querySelector(".document-size");
        size = U.parseSizeLabel(sizeEl && sizeEl.textContent) || 0;
        mime = U.mimeFromName(fileName);
        title = fileName || captionTitle(el, "File");
        attachment = el.querySelector(".document-wrapper") || el;
      } else {
        title = captionTitle(el, "Photo");
        attachment = el.querySelector(".attachment") || el;
      }

      // Telegram Web K virtualizes the chat: only the bubbles near the
      // viewport exist in the DOM at any time. Reuse records discovered on
      // earlier scans (even after their bubble unmounted) so scrolling never
      // makes previously found media disappear from the list.
      let media = pendingRecords.get(id);
      if (!media) {
        media = {
          id,
          url: "",
          kind,
          fileName: "",
          mime: "",
          size: 0,
          duration: 0,
          source: "chat",
          pending: true,
          canOpen: true,
          title: "",
          preview: "",
          bubbleMid: mid,
          pendingPoster: "",
          discoveredAt: now + order
        };
      }

      applyChatPosition(media, order, currentScan, timestamp, mid);
      media.kind = kind;
      if (fileName) media.fileName = fileName;
      if (mime) media.mime = mime;
      if (size) media.size = size;
      if (duration) media.duration = duration;
      if (title) media.title = title;
      media.canOpen = true;
      if (posterUrl) {
        media.pendingPoster = posterUrl;
        const preview = previewForImageElement(posterImg);
        if (preview) media.preview = preview;
      }

      pendingRecords.set(id, media);
      nextElements.set(id, { element: el, attachment });
    }

    // Drop pending entries that have since been resolved through the viewer.
    for (const [id, media] of Array.from(pendingRecords.entries())) {
      if (resolvedMids.has(media.bubbleMid) || (media.pendingPoster && resolvedPosterIds.has(media.pendingPoster))) {
        pendingRecords.delete(id);
        nextElements.delete(id);
      }
    }

    // Keep the list bounded, dropping the oldest discoveries first.
    if (pendingRecords.size > MAX_PENDING_ITEMS) {
      const oldest = Array.from(pendingRecords.values()).sort(
        (a, b) => (a.discoveredAt || 0) - (b.discoveredAt || 0)
      );
      const removeCount = pendingRecords.size - MAX_PENDING_ITEMS;
      for (let i = 0; i < removeCount; i += 1) {
        const id = oldest[i].id;
        pendingRecords.delete(id);
        nextElements.delete(id);
      }
    }

    // Rebuild the poster lookup from every retained pending item, including
    // ones that are currently unmounted in Telegram's virtualized chat.
    const nextPosterMap = new Map();
    for (const [id, media] of pendingRecords.entries()) {
      if (media.pendingPoster) nextPosterMap.set(media.pendingPoster, id);
    }

    pendingElements = nextElements;
    posterToPendingId = nextPosterMap;
  }

  // ---------------------------------------------------------------------------
  // DOM discovery: media viewer
  // ---------------------------------------------------------------------------

  function getCurrentMover(viewer) {
    const movers = viewer.querySelector(".media-viewer-movers");
    if (movers) {
      for (const slide of movers.querySelectorAll(".media-viewer-mover-wrapper.is-open")) {
        if (!slide.querySelector(".media-viewer-mover.moving")) return slide;
      }
      const settled = movers.querySelector(".media-viewer-mover:not(.moving)");
      if (settled) return settled;
      const aspecter = movers.querySelector(".media-viewer-aspecter");
      if (aspecter) return aspecter;
    }
    return viewer.querySelector(".media-viewer-mover:not(.moving)") || viewer;
  }

  function resolveMediaElementUrl(el) {
    if (!el) return "";
    let url = el.currentSrc || "";
    if (!url) {
      const attr = el.getAttribute("src") || "";
      if (attr) {
        try {
          url = new URL(attr, location.href).href;
        } catch (error) {
          url = attr;
        }
      }
    }
    if (!url) return "";
    if (!/^(https?:|blob:)/i.test(url)) return "";
    if (/^blob:/i.test(url) && !url.startsWith("blob:" + location.origin + "/")) return "";
    return url;
  }

  function isAllowedHttpUrl(url) {
    try {
      const parsed = new URL(url);
      if (parsed.protocol === "blob:") return url.startsWith("blob:" + location.origin + "/");
      return (parsed.protocol === "https:" || parsed.protocol === "http:") && ALLOWED_HOSTS.has(parsed.hostname);
    } catch (error) {
      return false;
    }
  }

  function pruneResolved() {
    if (resolvedRecords.size <= MAX_RESOLVED_ITEMS) return;
    const sorted = Array.from(resolvedRecords.values()).sort(
      (a, b) => (a.discoveredAt || 0) - (b.discoveredAt || 0)
    );
    const removeCount = resolvedRecords.size - MAX_RESOLVED_ITEMS;
    for (let i = 0; i < removeCount; i += 1) {
      const media = sorted[i];
      if (!media || media.id === currentViewerId) continue;
      resolvedRecords.delete(media.id);
      if (media.url && resolvedUrlIds.get(media.url) === media.id) resolvedUrlIds.delete(media.url);
      if (media.pendingPoster && resolvedPosterIds.get(media.pendingPoster) === media.id) {
        resolvedPosterIds.delete(media.pendingPoster);
      }
      if (media.bubbleMid && resolvedMidIds.get(media.bubbleMid) === media.id) {
        resolvedMidIds.delete(media.bubbleMid);
      }
    }
  }

  function addViewerMedia(info, now) {
    const url = info.url;
    if (!url || !isAllowedHttpUrl(url)) return;

    const meta = U.decodeStreamMetadata(url) || {};
    let mime = U.normalizeMime(info.mime || meta.mime || "");
    let fileName = info.fileName || meta.fileName || "";
    let size = Number(info.size) > 0 ? Number(info.size) : Number(meta.size) > 0 ? Number(meta.size) : 0;
    let duration = Number(info.duration) || 0;
    const poster = info.posterUrl || "";

    let existing = null;
    const urlId = resolvedUrlIds.get(url);
    if (urlId) existing = resolvedRecords.get(urlId) || null;

    // Reopening the viewer can hand out a fresh stream URL for the same item.
    // Match it by its thumbnail so the existing card is updated in place
    // instead of leaving a stale duplicate behind.
    if (!existing && poster) {
      const posterId = resolvedPosterIds.get(poster);
      if (posterId) existing = resolvedRecords.get(posterId) || null;
    }

    let pending = null;
    if (!existing && poster) {
      const pendingId = posterToPendingId.get(poster);
      if (pendingId) pending = pendingRecords.get(pendingId) || null;
    }

    // Telegram can hand the viewer a different thumbnail URL than the chat
    // bubble. Remember which chat bubble opened the viewer so the resolved
    // record still updates that item instead of adding a duplicate card.
    const chatMid = String(info.chatMid || activeChatMid || "").trim();
    if (chatMid) {
      if (!existing) {
        const existingId = resolvedMidIds.get(chatMid);
        if (existingId) existing = resolvedRecords.get(existingId) || null;
      }
      if (!existing && !pending) {
        pending = pendingRecords.get("chat-" + chatMid) || null;
      }
      if (existing && !existing.bubbleMid) existing.bubbleMid = chatMid;
    }

    if (existing) {
      if (existing.url !== url) {
        if (existing.url && resolvedUrlIds.get(existing.url) === existing.id) resolvedUrlIds.delete(existing.url);
        existing.url = url;
        existing.resolvedAt = now;
        resolvedUrlIds.set(url, existing.id);
      }
      if (poster) {
        if (!existing.pendingPoster) existing.pendingPoster = poster;
        resolvedPosterIds.set(poster, existing.id);
      }
      if (!existing.bubbleMid && pending && pending.bubbleMid) existing.bubbleMid = pending.bubbleMid;
      if (pending) {
        if (pending.seenScan && (!existing.seenScan || pending.seenScan > existing.seenScan)) {
          existing.seenScan = pending.seenScan;
          existing.domOrder = pending.domOrder;
        }
        if (!existing.bubbleTimestamp && pending.bubbleTimestamp) existing.bubbleTimestamp = pending.bubbleTimestamp;
      }
      if (fileName && !existing.fileName) existing.fileName = fileName;
      if (mime) existing.mime = mime;
      if (size) existing.size = size;
      if (duration > 0) existing.duration = duration;
      if (!existing.preview && info.preview) existing.preview = info.preview;
      if (!existing.title && pending && pending.title) existing.title = pending.title;

      // A poster placeholder must never stay labelled as a photo once the
      // real video/audio/document resolves for the same item.
      const inferred = U.inferKind({
        mime: existing.mime,
        fileName: existing.fileName,
        kind: info.kind || existing.kind
      });
      if (existing.kind === "photo" && inferred !== "photo") existing.kind = inferred;

      if (pending) {
        pendingRecords.delete(pending.id);
        pendingElements.delete(pending.id);
      }
      if (existing.bubbleMid) resolvedMidIds.set(existing.bubbleMid, existing.id);
      currentViewerId = existing.id;
      if (chatMid) activeChatMid = "";
      return;
    }

    let id;
    if (pending) {
      id = pending.id;
      // Keep the details we learned from the chat bubble when the viewer
      // only exposes a bare file URL (size, filename, MIME type).
      if (!fileName) fileName = pending.fileName || "";
      if (!mime) mime = pending.mime || "";
      if (!size) size = Number(pending.size) || 0;
      if (!duration) duration = Number(pending.duration) || 0;
      pendingRecords.delete(id);
      pendingElements.delete(id);
    } else if (chatMid) {
      id = "chat-" + chatMid;
    } else {
      id = "viewer-" + U.hashString(url);
      let suffix = 1;
      while (resolvedRecords.has(id)) {
        suffix += 1;
        id = "viewer-" + U.hashString(url) + "-" + suffix;
      }
    }

    const kind = U.inferKind({ mime, fileName, kind: info.kind || (pending && pending.kind) });
    if (chatMid && pending && !pending.bubbleMid) pending.bubbleMid = chatMid;
    const effectivePoster = poster || (pending && pending.pendingPoster) || "";
    const media = {
      id,
      url,
      kind,
      fileName,
      mime,
      size,
      duration: duration || (pending && Number(pending.duration)) || 0,
      source: "viewer",
      pending: false,
      preview: (pending && pending.preview) || info.preview || "",
      title: pending && pending.title ? pending.title : "",
      bubbleMid: pending ? pending.bubbleMid || chatMid : chatMid,
      pendingPoster: effectivePoster,
      discoveredAt: pending ? pending.discoveredAt : now,
      resolvedAt: now,
      domOrder: pending ? pending.domOrder : undefined,
      seenScan: pending ? pending.seenScan : undefined,
      bubbleTimestamp: pending ? pending.bubbleTimestamp : 0
    };

    resolvedRecords.set(id, media);
    resolvedUrlIds.set(url, id);
    if (effectivePoster) resolvedPosterIds.set(effectivePoster, id);
    if (media.bubbleMid) resolvedMidIds.set(media.bubbleMid, id);
    currentViewerId = id;
    if (chatMid) activeChatMid = "";
    if (resolvedRecords.size > MAX_RESOLVED_ITEMS) pruneResolved();
  }

  function viewerChatMid(viewer, mover) {
    const holders = [mover, viewer];
    for (const holder of holders) {
      if (!holder || !holder.getAttribute) continue;
      const value = holder.getAttribute("data-mid");
      if (value) return String(value).trim();
      const ancestor = holder.closest && holder.closest("[data-mid]");
      if (ancestor) {
        const parentValue = ancestor.getAttribute("data-mid");
        if (parentValue) return String(parentValue).trim();
      }
    }
    return "";
  }

  function scanViewer(viewer, now) {
    const mover = getCurrentMover(viewer);
    if (!mover) return;

    const chatMid = viewerChatMid(viewer, mover);
    const posterImg = mover.querySelector("img.thumbnail, img.media-photo") || viewer.querySelector("img.thumbnail");
    const posterUrl = rawImageUrl(posterImg);
    const posterPreview = posterUrl ? previewForImageElement(posterImg) : "";

    const video = mover.querySelector("video") || viewer.querySelector(".ckin__player video");
    if (video) {
      const url = resolveMediaElementUrl(video);
      // The player is mounted before its stream source is attached. Wait for
      // the real source; the poster image is not a standalone photo.
      if (!url) return;
      addViewerMedia(
        {
          url,
          kind: "video",
          duration: Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0,
          posterUrl,
          preview: posterPreview,
          fileName: cleanText(video.dataset.fileName || video.dataset.telesaveFileName || "", 180),
          chatMid
        },
        now
      );
      return;
    }

    const audio = mover.querySelector("audio") || viewer.querySelector("audio");
    if (audio) {
      const url = resolveMediaElementUrl(audio);
      if (!url) return;
      addViewerMedia(
        {
          url,
          kind: "audio",
          duration: Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0,
          posterUrl,
          preview: posterPreview,
          fileName: cleanText(audio.dataset.fileName || audio.dataset.telesaveFileName || "", 180),
          chatMid
        },
        now
      );
      return;
    }

    // Direct file links (some document previews expose one, and Telegram's
    // PDF viewer can create a blob: URL for the open file).
    for (const anchor of mover.querySelectorAll("a[href]")) {
      const href = anchor.getAttribute("href") || "";
      if (!href || href.startsWith("#")) continue;
      let absolute;
      try {
        absolute = new URL(href, location.href).href;
      } catch (error) {
        continue;
      }
      if (!isAllowedHttpUrl(absolute)) continue;
      const downloadName = cleanText(anchor.getAttribute("download") || "", 180);
      const hasFileHint =
        !!downloadName ||
        /\/file\//i.test(absolute) ||
        /\.(pdf|docx?|xlsx?|pptx?|zip|rar|7z|txt|csv|epub)(\?|$)/i.test(absolute);
      if (!hasFileHint) continue;
      const fileName = downloadName || U.fileNameFromUrl(absolute) || "";
      addViewerMedia(
        {
          url: absolute,
          kind: U.inferKind({ fileName, kind: "document" }),
          fileName,
          mime: U.mimeFromName(fileName),
          posterUrl,
          preview: posterPreview,
          chatMid
        },
        now
      );
      return;
    }

    // Document previews often include a thumbnail image that is not the file.
    if (mover.querySelector(".document-wrapper, .document-container, .document-ico, [class*='document-preview']")) {
      return;
    }

    // A video/audio player may exist before its media element or source does.
    if (
      mover.querySelector(".ckin__player") ||
      mover.classList.contains("ckin__player") ||
      viewer.classList.contains("has-video") ||
      viewer.classList.contains("has-audio")
    ) {
      return;
    }

    // Never resolve the poster of a pending or already resolved non-photo item
    // as a standalone photo while its real source is still loading.
    if (posterUrl) {
      const pendingId = posterToPendingId.get(posterUrl);
      const pendingByPoster = pendingId ? pendingRecords.get(pendingId) : null;
      if (pendingByPoster && pendingByPoster.kind !== "photo") return;

      const resolvedId = resolvedPosterIds.get(posterUrl);
      const resolvedByPoster = resolvedId ? resolvedRecords.get(resolvedId) : null;
      if (resolvedByPoster && resolvedByPoster.kind !== "photo") return;
    }

    // Photo (or any image shown in the viewer).
    const imageCandidates = [];
    const primary = mover.querySelector("img.thumbnail, img.media-photo");
    if (primary) imageCandidates.push(primary);
    for (const img of mover.querySelectorAll("img")) {
      if (!imageCandidates.includes(img)) imageCandidates.push(img);
    }
    for (const img of imageCandidates) {
      if (img.classList.contains("avatar-photo")) continue;
      const url = resolveMediaElementUrl(img);
      if (!url || /^data:/i.test(url)) continue;
      const rect = img.getBoundingClientRect();
      if (rect.width < 48 || rect.height < 48) continue;
      addViewerMedia(
        {
          url,
          kind: "photo",
          posterUrl: url,
          preview: previewForImageElement(img) || posterPreview,
          fileName: cleanText(img.dataset.fileName || "", 180),
          chatMid
        },
        now
      );
      return;
    }
  }

  // ---------------------------------------------------------------------------
  // Inline viewer buttons
  // ---------------------------------------------------------------------------

  function injectStyle() {
    if (document.getElementById("telesave-content-style")) return;
    const style = document.createElement("style");
    style.id = "telesave-content-style";
    const viewerButton = `button.${VIEWER_BUTTON_CLASS}`;
    style.textContent = `
      .media-viewer-whole ${viewerButton},
      ${viewerButton} {
        display: inline-flex !important;
        align-items: center !important;
        justify-content: center !important;
        width: 34px !important;
        height: 34px !important;
        min-width: 34px !important;
        padding: 0 !important;
        border: 0 !important;
        border-radius: 50% !important;
        background-color: #1687ee !important;
        background-image: linear-gradient(145deg, #37a8f5 0%, #1687ee 60%, #0f72d8 100%) !important;
        color: #fff !important;
        box-shadow: 0 3px 10px rgba(22, 135, 238, .5), inset 0 1px 0 rgba(255, 255, 255, .28) !important;
        cursor: pointer !important;
        transition: transform .14s ease, box-shadow .14s ease, filter .14s ease !important;
      }
      .media-viewer-whole ${viewerButton} svg,
      ${viewerButton} svg {
        display: block;
        width: 20px !important;
        height: 20px !important;
        filter: drop-shadow(0 1px 1px rgba(0, 0, 0, .2));
      }
      .media-viewer-whole ${viewerButton}:hover,
      ${viewerButton}:hover {
        background-color: #1279da !important;
        background-image: linear-gradient(145deg, #3eb0fb 0%, #1279da 60%, #0c65c2 100%) !important;
        color: #fff !important;
        transform: translateY(-1px);
        box-shadow: 0 5px 14px rgba(22, 135, 238, .62), inset 0 1px 0 rgba(255, 255, 255, .3) !important;
      }
      .media-viewer-whole ${viewerButton}:active,
      ${viewerButton}:active {
        transform: translateY(0);
      }
      .media-viewer-whole ${viewerButton}:focus-visible,
      ${viewerButton}:focus-visible {
        outline: 2px solid #fff !important;
        outline-offset: 2px;
      }
      .media-viewer-whole ${viewerButton}[disabled],
      ${viewerButton}[disabled] {
        opacity: .55 !important;
        cursor: default !important;
        transform: none;
      }
      .${TOAST_CLASS} {
        position: fixed; left: 50%; bottom: 28px; transform: translateX(-50%) translateY(8px);
        z-index: 2147483647; max-width: min(420px, calc(100vw - 32px));
        padding: 10px 16px; border-radius: 12px; background: #101828; color: #fff;
        font: 500 13px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        box-shadow: 0 12px 32px rgba(16, 24, 40, .28); opacity: 0;
        transition: opacity .18s ease, transform .18s ease; pointer-events: none;
        text-align: center;
      }
      .${TOAST_CLASS}.is-visible { opacity: 1; transform: translateX(-50%) translateY(0); }
      .${TOAST_CLASS}.is-error { background: #b42318; }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  function showToast(text, tone) {
    if (!document.body) return;
    if (!toastEl || !toastEl.isConnected) {
      toastEl = document.createElement("div");
      toastEl.className = TOAST_CLASS;
      toastEl.setAttribute("role", "status");
      document.body.appendChild(toastEl);
    }
    toastEl.textContent = text;
    toastEl.classList.toggle("is-error", tone === "error");
    // Force a style flush so the transition runs when reusing the element.
    void toastEl.offsetWidth;
    toastEl.classList.add("is-visible");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      if (toastEl) toastEl.classList.remove("is-visible");
    }, 3400);
  }

  function createViewerButton(extraClass) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "btn-icon " + extraClass + " " + VIEWER_BUTTON_CLASS;
    button.setAttribute("data-telesave-button", "1");
    button.setAttribute("aria-label", "Download with TeleSave");
    button.title = "Download with TeleSave";
    button.innerHTML = ICON_DOWNLOAD;
    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      handleInlineDownload(button);
    });
    return button;
  }

  function removeInlineButtons() {
    document.querySelectorAll('[data-telesave-button="1"]').forEach((el) => el.remove());
  }

  function ensureInlineButtons(viewer) {
    if (!viewer) return;
    if (!showInlineButtons) {
      removeInlineButtons();
      return;
    }

    const topbarButtons = viewer.querySelector(".media-viewer-topbar .media-viewer-buttons");
    if (topbarButtons && !topbarButtons.querySelector('[data-telesave-button="1"]')) {
      const button = createViewerButton("telesave-topbar-btn");
      topbarButtons.prepend(button);
    }

    const rightControls = viewer.querySelector(
      ".ckin__player .bottom-controls .right-controls, .bottom-controls .right-controls"
    );
    if (rightControls && !rightControls.querySelector('[data-telesave-button="1"]')) {
      const button = createViewerButton("default__button telesave-control-btn");
      rightControls.prepend(button);
    }
  }

  function findViewerMediaRecord() {
    if (!currentViewerId) return null;
    return resolvedRecords.get(currentViewerId) || null;
  }

  async function handleInlineDownload(button) {
    if (button.disabled) return;
    button.disabled = true;
    try {
      scanNow();
      let record = findViewerMediaRecord();
      if (!record) {
        // Video sources are attached a moment after the viewer opens.
        for (let i = 0; i < 10 && !record; i += 1) {
          await new Promise((resolve) => setTimeout(resolve, 150));
          scanNow();
          record = findViewerMediaRecord();
        }
      }

      if (record && record.url) {
        const response = await chrome.runtime.sendMessage({
          type: "TELESAVE_ENQUEUE_DOWNLOADS",
          media: [publicMedia(record)]
        });
        if (response && response.ok) {
          showToast("Added to TeleSave downloads");
        } else {
          showToast((response && response.error) || "Could not start the download.", "error");
        }
        return;
      }

      const fallback = clickNativeDownload(button);
      if (!fallback) {
        showToast("TeleSave couldn't find a source for this item. Try opening it fully, then click again.", "error");
      }
    } catch (error) {
      showToast((error && error.message) || "Could not start the download.", "error");
    } finally {
      button.disabled = false;
    }
  }

  function clickNativeDownload(originButton) {
    const viewer = document.querySelector(".media-viewer-whole");
    if (!viewer) return false;
    const buttons = Array.from(viewer.querySelectorAll(".media-viewer-buttons button")).filter(
      (button) => button !== originButton && !button.hasAttribute("data-telesave-button")
    );
    const match = buttons.find((button) => {
      const label = ((button.getAttribute("aria-label") || button.getAttribute("title") || "") + " " + button.className).toLowerCase();
      return label.includes("download");
    });
    if (!match || match.disabled || match.getAttribute("aria-disabled") === "true") return false;

    // Restore Telegram's hidden download control for formats TeleSave cannot
    // read directly (for example document previews) and let Telegram handle it.
    match.classList.remove("hide");
    match.click();
    showToast("Using Telegram's downloader for this file");
    return true;
  }

  // ---------------------------------------------------------------------------
  // Scanning loop
  // ---------------------------------------------------------------------------

  function scanNow() {
    lastScanAt = Date.now();
    const newChatKey = getChatKey();
    if (newChatKey !== chatKey) {
      chatKey = newChatKey;
      resetMediaState();
    }

    const title = getChatTitle();
    if (title) chatTitle = title;

    const viewer = document.querySelector(".media-viewer-whole");
    currentViewerId = null;
    if (viewer) {
      viewerWasOpen = true;
    } else {
      if (viewerWasOpen) activeChatMid = "";
      viewerWasOpen = false;
    }

    scanBubbles(lastScanAt);
    if (viewer) scanViewer(viewer, lastScanAt);
    ensureInlineButtons(viewer);
  }

  function scheduleScan(delay) {
    if (scanTimer) return;
    const wait = Math.max(typeof delay === "number" ? delay : SCAN_DEBOUNCE_MS, 60);
    scanTimer = setTimeout(() => {
      scanTimer = null;
      if (!document.hidden) scanNow();
    }, wait);
  }

  function onLocationMaybeChanged() {
    if (location.href === lastKnownHref) return;
    lastKnownHref = location.href;
    scheduleScan(80);
  }

  const observer = new MutationObserver(() => {
    scheduleScan(SCAN_DEBOUNCE_MS);
  });

  // ---------------------------------------------------------------------------
  // Streaming fetch
  // ---------------------------------------------------------------------------

  function cancelError() {
    const error = new Error("Download canceled.");
    error.cancelled = true;
    return error;
  }

  function bytesToBase64(bytes) {
    const parts = [];
    const step = 0x8000;
    for (let i = 0; i < bytes.length; i += step) {
      parts.push(String.fromCharCode.apply(null, bytes.subarray(i, i + step)));
    }
    return btoa(parts.join(""));
  }

  // ---------------------------------------------------------------------------
  // Main-world page bridge client
  //
  // Telegram Web K streams `/stream/...` media through its own service worker.
  // A content script fetch bypasses that worker, so HTTP(S) reads are proxied
  // through content/page-bridge.js in the page's main world. `blob:` URLs stay
  // local to this script.
  // ---------------------------------------------------------------------------

  let pageBridgeReady = null;
  let pageBridgeCheckedAt = 0;
  const pageBridgePings = [];

  function postToPage(message) {
    try {
      window.postMessage(Object.assign({ source: "telesave-content" }, message), location.origin);
      return true;
    } catch (error) {
      return false;
    }
  }

  function checkPageBridge(timeout) {
    if (pageBridgeReady === true) return Promise.resolve(true);
    if (pageBridgeReady === false && Date.now() - pageBridgeCheckedAt < 4000) {
      return Promise.resolve(false);
    }
    pageBridgeCheckedAt = Date.now();
    return new Promise((resolve) => {
      const requestId = "ping-" + (++pageStreamSeq);
      const waiter = { requestId, resolve, timer: null };
      waiter.timer = setTimeout(() => {
        const index = pageBridgePings.indexOf(waiter);
        if (index !== -1) pageBridgePings.splice(index, 1);
        pageBridgeReady = false;
        resolve(false);
      }, typeof timeout === "number" ? timeout : 300);
      pageBridgePings.push(waiter);
      if (!postToPage({ type: "TELESAVE_PAGE_PING", requestId })) {
        clearTimeout(waiter.timer);
        const index = pageBridgePings.indexOf(waiter);
        if (index !== -1) pageBridgePings.splice(index, 1);
        pageBridgeReady = false;
        resolve(false);
      }
    });
  }

  function pageAbortError() {
    const error = new Error("Aborted");
    error.name = "AbortError";
    return error;
  }

  function removePageStream(entry) {
    if (!entry) return;
    if (pageStreams.get(entry.requestId) === entry) pageStreams.delete(entry.requestId);
    if (entry.signal && entry.onAbort) {
      try {
        entry.signal.removeEventListener("abort", entry.onAbort);
      } catch (error) {
        // Ignore.
      }
    }
    entry.onAbort = null;
  }

  function pageStreamReader(entry) {
    return {
      read() {
        if (entry.aborted) return Promise.reject(pageAbortError());
        if (entry.queue.length > 0) {
          const buffer = entry.queue.shift();
          return Promise.resolve({ value: new Uint8Array(buffer), done: false });
        }
        if (entry.error) return Promise.reject(entry.error);
        if (entry.done) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve, reject) => {
          entry.waiter = { resolve, reject };
          if (!postToPage({ type: "TELESAVE_PAGE_FETCH_PULL", requestId: entry.requestId })) {
            entry.waiter = null;
            const error = new Error("network");
            entry.error = error;
            removePageStream(entry);
            reject(error);
          }
        });
      },
      cancel() {
        entry.cancelled = true;
        entry.aborted = true;
        entry.queue = [];
        if (pageStreams.get(entry.requestId) === entry) {
          postToPage({ type: "TELESAVE_PAGE_FETCH_ABORT", requestId: entry.requestId });
        }
        removePageStream(entry);
        if (entry.waiter) {
          const waiter = entry.waiter;
          entry.waiter = null;
          waiter.resolve({ value: undefined, done: true });
        }
        return Promise.resolve();
      },
      releaseLock() {
        // Nothing to release: the bridge only sends chunks when we pull.
      }
    };
  }

  function pageFetch(url, options) {
    const range = options && options.range ? String(options.range) : "";
    const signal = options && options.signal ? options.signal : null;

    return new Promise((resolveResponse, rejectResponse) => {
      const requestId = "fetch-" + (++pageStreamSeq) + "-" + Date.now().toString(36);
      const entry = {
        requestId,
        signal,
        onAbort: null,
        responseSettled: false,
        resolveResponse,
        rejectResponse,
        status: 0,
        headers: {},
        queue: [],
        waiter: null,
        done: false,
        aborted: false,
        cancelled: false,
        error: null
      };

      const abort = () => {
        if (entry.aborted) return;
        entry.aborted = true;
        entry.queue = [];
        if (pageStreams.get(requestId) === entry) {
          postToPage({ type: "TELESAVE_PAGE_FETCH_ABORT", requestId });
        }
        removePageStream(entry);
        const error = pageAbortError();
        if (!entry.responseSettled) {
          entry.responseSettled = true;
          rejectResponse(error);
        }
        if (entry.waiter) {
          const waiter = entry.waiter;
          entry.waiter = null;
          waiter.reject(error);
        }
      };
      entry.onAbort = abort;

      if (signal) {
        if (signal.aborted) {
          abort();
          return;
        }
        signal.addEventListener("abort", abort, { once: true });
      }

      pageStreams.set(requestId, entry);
      const absolute = new URL(url, location.href).href;
      if (!postToPage({ type: "TELESAVE_PAGE_FETCH_START", requestId, url: absolute, range })) {
        removePageStream(entry);
        if (!entry.responseSettled) {
          entry.responseSettled = true;
          rejectResponse(new Error("network"));
        }
      }
    });
  }

  function pageResponse(entry) {
    return {
      status: entry.status,
      ok: entry.status >= 200 && entry.status < 300,
      headers: {
        get(name) {
          const key = String(name || "").toLowerCase();
          return Object.prototype.hasOwnProperty.call(entry.headers, key) ? entry.headers[key] : null;
        }
      },
      body: {
        getReader() {
          return pageStreamReader(entry);
        },
        cancel() {
          const reader = pageStreamReader(entry);
          return reader.cancel();
        }
      }
    };
  }

  function requestPageOpen(messageId) {
    return new Promise((resolve) => {
      const requestId = "open-" + (++pageOpenSeq);
      const timer = setTimeout(() => {
        pageOpenRequests.delete(requestId);
        resolve({ ok: false, error: "timeout" });
      }, PAGE_OPEN_TIMEOUT_MS);
      pageOpenRequests.set(requestId, { resolve, timer });
      if (!postToPage({ type: "TELESAVE_PAGE_OPEN_MESSAGE", requestId, messageId: Number(messageId) })) {
        clearTimeout(timer);
        pageOpenRequests.delete(requestId);
        resolve({ ok: false, error: "post-failed" });
      }
    });
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || typeof data !== "object" || data.source !== "telesave-page") return;
    const requestId = typeof data.requestId === "string" ? data.requestId : "";

    switch (data.type) {
      case "TELESAVE_PAGE_PONG": {
        const index = pageBridgePings.findIndex((waiter) => waiter.requestId === requestId);
        if (index !== -1) {
          const waiter = pageBridgePings.splice(index, 1)[0];
          clearTimeout(waiter.timer);
          pageBridgeReady = true;
          waiter.resolve(true);
        }
        break;
      }
      case "TELESAVE_PAGE_OPEN_RESULT": {
        const pending = pageOpenRequests.get(requestId);
        if (pending) {
          pageOpenRequests.delete(requestId);
          clearTimeout(pending.timer);
          pending.resolve({ ok: !!data.ok, error: data.error || "" });
        }
        break;
      }
      case "TELESAVE_PAGE_FETCH_RESPONSE": {
        const entry = pageStreams.get(requestId);
        if (!entry || entry.responseSettled) break;
        entry.responseSettled = true;
        entry.status = Number(data.status) || 0;
        entry.headers = {
          "content-type": String(data.contentType || ""),
          "content-range": String(data.contentRange || ""),
          "content-length": String(data.contentLength || ""),
          "content-encoding": String(data.contentEncoding || "")
        };
        entry.resolveResponse(pageResponse(entry));
        break;
      }
      case "TELESAVE_PAGE_FETCH_CHUNK": {
        const entry = pageStreams.get(requestId);
        if (!entry || entry.aborted || entry.done) break;
        const buffer = data.buffer;
        if (!buffer || typeof buffer.byteLength !== "number") break;
        if (entry.waiter) {
          const waiter = entry.waiter;
          entry.waiter = null;
          waiter.resolve({ value: new Uint8Array(buffer), done: false });
        } else {
          entry.queue.push(buffer);
        }
        break;
      }
      case "TELESAVE_PAGE_FETCH_DONE": {
        const entry = pageStreams.get(requestId);
        if (!entry) break;
        entry.done = true;
        if (entry.waiter) {
          const waiter = entry.waiter;
          entry.waiter = null;
          waiter.resolve({ value: undefined, done: true });
        }
        removePageStream(entry);
        break;
      }
      case "TELESAVE_PAGE_FETCH_ERROR": {
        const entry = pageStreams.get(requestId);
        if (!entry) break;
        const aborted = data.message === "aborted";
        const error = aborted ? pageAbortError() : new Error(data.message || "network");
        entry.error = error;
        if (!entry.responseSettled) {
          entry.responseSettled = true;
          entry.rejectResponse(error);
        }
        if (entry.waiter) {
          const waiter = entry.waiter;
          entry.waiter = null;
          waiter.reject(error);
        }
        removePageStream(entry);
        break;
      }
      default:
        break;
    }
  });

  async function fetchMedia(message) {
    const jobId = String(message.jobId || "");
    const url = String(message.url || "");
    const media = message.media && typeof message.media === "object" ? message.media : {};

    if (!jobId || !url) return { ok: false, error: "Missing download information." };
    let parsed;
    try {
      parsed = new URL(url);
    } catch (error) {
      return { ok: false, error: "This media has an invalid source URL." };
    }
    const isBlob = parsed.protocol === "blob:";
    if (!isBlob && !isAllowedHttpUrl(url)) {
      return { ok: false, error: "TeleSave can only download media from Telegram Web." };
    }
    const isSameOrigin = !isBlob && parsed.origin === location.origin;
    if (fetchSessions.has(jobId)) {
      return { ok: false, error: "This download is already in progress." };
    }

    let resolveSessionDone;
    const session = {
      controller: new AbortController(),
      cancelled: false,
      done: new Promise((resolve) => {
        resolveSessionDone = resolve;
      })
    };
    fetchSessions.set(jobId, session);

    let offset = 0;
    let knownTotal = Number(media.size) > 0 ? Number(media.size) : 0;
    let currentMime = U.normalizeMime(media.mime);
    let metaSent = false;
    let metaTotal = -1;
    let metaMime = "";
    let bufferParts = [];
    let bufferLength = 0;

    const checkCancelled = () => {
      if (session.cancelled) throw cancelError();
    };

    const sessionRespond = (payload) => {
      try {
        return chrome.runtime.sendMessage(payload);
      } catch (error) {
        throw new Error("TeleSave was reloaded. Please reopen the popup and try again.");
      }
    };

    const notifyMeta = async (total, mime) => {
      if (metaSent && total === metaTotal && mime === metaMime) return;
      metaSent = true;
      metaTotal = total;
      metaMime = mime;
      checkCancelled();
      let response;
      try {
        response = await sessionRespond({ type: "TELESAVE_STREAM_META", jobId, total, mime });
      } catch (error) {
        throw new Error("TeleSave was reloaded. Please reopen the popup and try again.");
      }
      if (!response || !response.ok) {
        if (response && response.cancelled) throw cancelError();
        throw new Error((response && response.error) || "The download session ended. Please try again.");
      }
    };

    const flushBuffer = async () => {
      if (bufferLength === 0) return;
      let combined;
      if (bufferParts.length === 1) {
        combined = bufferParts[0];
      } else {
        combined = new Uint8Array(bufferLength);
        let position = 0;
        for (const part of bufferParts) {
          combined.set(part, position);
          position += part.byteLength;
        }
      }
      bufferParts = [];
      bufferLength = 0;
      checkCancelled();
      const data = bytesToBase64(combined);
      let response;
      try {
        response = await sessionRespond({ type: "TELESAVE_STREAM_CHUNK", jobId, data });
      } catch (error) {
        throw new Error("TeleSave was reloaded. Please reopen the popup and try again.");
      }
      if (!response || !response.ok) {
        if (response && response.cancelled) throw cancelError();
        throw new Error((response && response.error) || "Could not save the download to disk.");
      }
    };

    const enqueueBytes = async (bytes) => {
      bufferParts.push(bytes);
      bufferLength += bytes.byteLength;
      if (bufferLength >= STREAM_MESSAGE_BYTES) await flushBuffer();
    };

    try {
      while (true) {
        checkCancelled();

        const requestController = new AbortController();
        let timedOut = false;
        let timer = null;
        const resetTimer = () => {
          clearTimeout(timer);
          timer = setTimeout(() => {
            timedOut = true;
            requestController.abort();
          }, IDLE_TIMEOUT_MS);
        };
        const onSessionAbort = () => requestController.abort();
        session.controller.signal.addEventListener("abort", onSessionAbort, { once: true });
        resetTimer();

        let reader = null;
        try {
          const headers = {};
          if (!isBlob) {
            headers.Range = "bytes=" + offset + "-" + (offset + RANGE_REQUEST_BYTES - 1);
          }
          const init = {
            method: "GET",
            headers,
            signal: requestController.signal,
            credentials: "include",
            cache: "no-store",
            redirect: "follow"
          };

          let response;
          try {
            if (isSameOrigin && (await checkPageBridge())) {
              response = await pageFetch(url, {
                range: headers.Range || "",
                signal: requestController.signal
              });
            } else {
              response = await fetch(url, init);
            }
          } catch (error) {
            checkCancelled();
            if (timedOut) throw new Error("Telegram took too long to respond. Check your connection and try again.");
            // A successful status can arrive wrapped as an HTML error page
            // (for example when Telegram's service worker is unavailable).
            throw new Error("Could not reach Telegram. Check your connection and try again.");
          }

          if (response.status !== 200 && response.status !== 206) {
            const failedStatus = response.status;
            try {
              if (response.body) await response.body.cancel();
            } catch (error) {
              // Ignore cancellation issues.
            }
            if (failedStatus >= 300 && failedStatus < 400) {
              throw new Error("Telegram did not return the file. Reopen it in the viewer and try again.");
            }
            if (failedStatus === 401 || failedStatus === 403 || failedStatus === 404) {
              throw new Error("Telegram would not return this file. Reopen it in the viewer and try again.");
            }
            throw new Error("Telegram returned an error (HTTP " + failedStatus + "). Please try again.");
          }

          const responseMime = U.normalizeMime(response.headers.get("content-type"));
          if (responseMime === "text/html" || responseMime === "application/json" || responseMime === "text/xml") {
            try {
              if (response.body) await response.body.cancel();
            } catch (error) {
              // Ignore cancellation issues.
            }
            throw new Error("Telegram did not return the file. Reopen it in the viewer and try again.");
          }
          if (responseMime) currentMime = responseMime;

          let expectedBytes = null;
          let responseTotal = 0;

          if (response.status === 206) {
            const contentRange = response.headers.get("content-range") || "";
            const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(contentRange.trim());
            if (!match) {
              throw new Error("Telegram sent an unexpected partial response. Please try again.");
            }
            const start = Number(match[1]);
            const end = Number(match[2]);
            const total = Number(match[3]);
            if (![start, end, total].every(Number.isSafeInteger) || start !== offset || end < start || total <= end) {
              throw new Error("Telegram sent an inconsistent partial response. Please try again.");
            }
            if (knownTotal > 0 && knownTotal !== total) {
              if (offset > 0) throw new Error("The file size changed during download. Please try again.");
              knownTotal = total;
            }
            knownTotal = total;
            expectedBytes = end - start + 1;
            responseTotal = total;
          } else {
            if (offset > 0) {
              throw new Error("Telegram restarted the file instead of resuming it. Please try again.");
            }
            const lengthHeader = response.headers.get("content-length");
            if (lengthHeader && !response.headers.get("content-encoding")) {
              const parsedLength = Number(lengthHeader);
              if (Number.isSafeInteger(parsedLength) && parsedLength > 0) {
                expectedBytes = parsedLength;
                responseTotal = parsedLength;
                knownTotal = parsedLength;
              }
            }
          }

          await notifyMeta(knownTotal || 0, currentMime || media.mime || "");

          if (!response.body) {
            throw new Error("Telegram returned an empty response. Reopen it in the viewer and try again.");
          }

          reader = response.body.getReader();
          let responseBytes = 0;
          while (true) {
            checkCancelled();
            let chunk;
            try {
              chunk = await reader.read();
            } catch (error) {
              checkCancelled();
              if (timedOut) throw new Error("Telegram stopped sending this file. Check your connection and try again.");
              throw new Error("The connection to Telegram was interrupted. Please try again.");
            }
            checkCancelled();
            const { value, done } = chunk;
            if (done) break;
            if (!value || value.byteLength === 0) continue;
            responseBytes += value.byteLength;
            if (expectedBytes != null && responseBytes > expectedBytes) {
              throw new Error("Telegram sent more data than expected. Please try again.");
            }
            // Sending a chunk waits for disk acknowledgement; don't let the
            // network idle timer fire while local disk I/O is in progress.
            clearTimeout(timer);
            await enqueueBytes(value);
            resetTimer();
          }

          if (responseBytes === 0) {
            throw new Error("Telegram returned no data. Reopen the item in the viewer and try again.");
          }
          if (expectedBytes != null && responseBytes !== expectedBytes) {
            throw new Error("The download was incomplete. Please check your connection and try again.");
          }

          offset += responseBytes;
          if (response.status === 206) {
            if (offset >= knownTotal) break;
            // Telegram's stream endpoint caps each response (often at 2 MB),
            // so keep requesting ranges until the whole file is received.
          } else {
            knownTotal = offset;
            break;
          }
        } finally {
          clearTimeout(timer);
          session.controller.signal.removeEventListener("abort", onSessionAbort);
          if (reader) {
            try {
              await reader.cancel();
            } catch (error) {
              // Ignore: the stream may already have ended.
            }
            try {
              reader.releaseLock();
            } catch (error) {
              // Ignore.
            }
          }
        }
      }

      await flushBuffer();
      checkCancelled();
      return {
        ok: true,
        bytes: offset,
        total: knownTotal || offset,
        mime: currentMime || U.normalizeMime(media.mime) || ""
      };
    } catch (error) {
      if (session.cancelled || (error && error.cancelled)) {
        return { ok: false, cancelled: true };
      }
      let messageText = (error && error.message) || "The download failed. Please try again.";
      if (isBlob && /Could not reach Telegram|interrupted/.test(messageText)) {
        messageText = "This media preview has expired. Reopen it in the viewer and try again.";
      }
      return { ok: false, error: messageText.slice(0, 260) };
    } finally {
      fetchSessions.delete(jobId);
      resolveSessionDone();
    }
  }

  function abortJob(jobId) {
    const session = fetchSessions.get(String(jobId || ""));
    if (!session) return;
    session.cancelled = true;
    try {
      session.controller.abort();
    } catch (error) {
      // Ignore.
    }
  }

  // ---------------------------------------------------------------------------
  // Messages from popup, background, and other extension pages
  // ---------------------------------------------------------------------------

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function clickPendingEntry(id) {
    const key = String(id || "");
    const entry = pendingElements.get(key);
    if (!entry || !entry.element || !entry.element.isConnected) return false;
    const record = pendingRecords.get(key);
    activeChatMid =
      (entry.element.getAttribute && entry.element.getAttribute("data-mid")) ||
      (record && record.bubbleMid) ||
      activeChatMid;
    try {
      entry.element.scrollIntoView({ block: "center", inline: "nearest" });
    } catch (error) {
      // Ignore.
    }
    const target = entry.attachment || entry.element;
    const rect = target.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    // Telegram attaches its open-viewer handler to the inner media element
    // (for example <img class="media-photo">), not just the attachment box.
    // Dispatch on whatever is actually under the click point so the event
    // takes the same path as a real click.
    let clickTarget = target;
    const hit = document.elementFromPoint(x, y);
    if (hit && (hit === target || target.contains(hit))) {
      clickTarget = hit;
    } else {
      const inner = target.querySelector("img.media-photo, img.thumbnail, .document-name, .document-ico");
      if (inner) clickTarget = inner;
    }
    const options = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      button: 0,
      buttons: 0,
      clientX: x,
      clientY: y,
      screenX: x,
      screenY: y,
      pointerId: 1,
      pointerType: "mouse",
      isPrimary: true
    };
    try {
      clickTarget.dispatchEvent(new PointerEvent("pointerdown", { ...options, buttons: 1 }));
      clickTarget.dispatchEvent(new MouseEvent("mousedown", { ...options, buttons: 1 }));
      clickTarget.dispatchEvent(new PointerEvent("pointerup", options));
      clickTarget.dispatchEvent(new MouseEvent("mouseup", options));
      clickTarget.dispatchEvent(new MouseEvent("click", { ...options, detail: 1 }));
    } catch (error) {
      try {
        clickTarget.click();
      } catch (clickError) {
        return false;
      }
    }
    for (const delay of [250, 700, 1400]) {
      setTimeout(() => {
        if (!document.hidden) scanNow();
      }, delay);
    }
    return true;
  }

  async function openPending(id) {
    const key = String(id || "");
    if (clickPendingEntry(key)) return true;

    // The bubble was discovered earlier and Telegram has since virtualized it
    // out of the DOM. Ask the page's own chat controller to jump back to that
    // message, then click it as soon as it mounts.
    const record = pendingRecords.get(key);
    if (!record || !record.bubbleMid) return false;
    if (!(await checkPageBridge())) return false;
    const jumped = await requestPageOpen(record.bubbleMid);
    if (!jumped.ok) return false;

    const deadline = Date.now() + 3200;
    while (Date.now() < deadline) {
      if (clickPendingEntry(key)) return true;
      scanNow();
      if (clickPendingEntry(key)) return true;
      await sleep(140);
    }
    return false;
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || typeof message !== "object" || typeof message.type !== "string") return false;

    switch (message.type) {
      case "TELESAVE_GET_PAGE_STATE": {
        scanNow();
        sendResponse(buildPageState(message.knownPreviews));
        return false;
      }
      case "TELESAVE_OPEN_PENDING": {
        openPending(message.id).then(
          (opened) => {
            sendResponse(
              opened
                ? { ok: true }
                : {
                    ok: false,
                    error:
                      "Could not open that message automatically. Scroll to it in Telegram and open it there."
                  }
            );
          },
          () => {
            sendResponse({
              ok: false,
              error: "Could not open that message automatically. Scroll to it in Telegram and open it there."
            });
          }
        );
        return true;
      }
      case "TELESAVE_FETCH_MEDIA": {
        fetchMedia(message).then(
          (result) => sendResponse(result),
          (error) => sendResponse({ ok: false, error: (error && error.message) || "The download failed." })
        );
        return true;
      }
      case "TELESAVE_ABORT_FETCH": {
        // Wait for the fetch session to unwind so the same job can be retried
        // immediately without colliding with the session being canceled.
        const session = fetchSessions.get(String(message.jobId || ""));
        abortJob(message.jobId);
        if (session && session.done) {
          session.done.then(() => sendResponse({ ok: true }));
          return true;
        }
        sendResponse({ ok: true });
        return false;
      }
      default:
        return false;
    }
  });

  // ---------------------------------------------------------------------------
  // Boot
  // ---------------------------------------------------------------------------

  function loadSettings() {
    try {
      chrome.storage.local.get("settings").then(
        (stored) => {
          const settings = U.normalizeSettings(stored && stored.settings);
          showInlineButtons = settings.showInlineButtons;
          if (!showInlineButtons) removeInlineButtons();
          else scheduleScan(60);
        },
        () => {}
      );
    } catch (error) {
      // Defaults apply.
    }
  }

  try {
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== "local" || !changes.settings) return;
      const settings = U.normalizeSettings(changes.settings.newValue);
      showInlineButtons = settings.showInlineButtons;
      if (!showInlineButtons) removeInlineButtons();
      else scheduleScan(60);
    });
  } catch (error) {
    // Storage events are optional.
  }

  // Remember the chat bubble the user just opened. Telegram may use a fresh
  // thumbnail URL inside the viewer, so the bubble id is the most reliable
  // way to keep the resolved media attached to the same list card.
  document.addEventListener(
    "click",
    (event) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target) return;
      if (target.closest(".media-viewer-whole, #stories-viewer, .pinned-audio")) return;
      if (target.closest('[data-telesave-button="1"]')) return;
      const bubble = target.closest(".bubble[data-mid], .document-container[data-mid]");
      if (!bubble) return;
      if (bubble.classList.contains("service") || bubble.classList.contains("is-date") || bubble.classList.contains("is-fake")) {
        return;
      }
      const mid = bubble.getAttribute("data-mid");
      if (mid) activeChatMid = mid;
    },
    true
  );

  window.addEventListener("hashchange", onLocationMaybeChanged);
  window.addEventListener("popstate", onLocationMaybeChanged);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) scheduleScan(60);
  });

  injectStyle();
  loadSettings();
  scanNow();

  try {
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["src", "href", "class"]
    });
  } catch (error) {
    // MutationObserver should always exist in Chrome; polling still covers us.
  }

  setInterval(() => {
    if (document.hidden) return;
    onLocationMaybeChanged();
    if (Date.now() - lastScanAt >= POLL_INTERVAL_MS - 100) scanNow();
  }, POLL_INTERVAL_MS);

  // Keep the reference alive for debugging in the content script console.
  globalThis.__teleSaveContentState = {
    startedAt,
    scanNow,
    buildPageState,
    openPending,
    get fetchCount() {
      return fetchSessions.size;
    }
  };
})();
