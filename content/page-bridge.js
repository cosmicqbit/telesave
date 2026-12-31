/*
 * TeleSave page bridge (runs in Telegram Web's MAIN world).
 *
 * Telegram Web K serves video/audio/document streams from `/stream/...` URLs
 * through its own page service worker, which streams the bytes over the page's
 * MTProto connection. A content script's fetch bypasses that service worker
 * and hits the web server directly (which only answers with an error page), so
 * network reads and chat navigation are proxied through this tiny bridge via
 * window.postMessage.
 *
 * This file is intentionally dependency-free and has no access to extension
 * APIs; it only performs same-origin fetches and calls Telegram's own chat
 * navigation helper.
 */
(function initTeleSavePageBridge() {
  "use strict";

  if (window.__teleSavePageBridgeLoaded) return;
  window.__teleSavePageBridgeLoaded = true;

  const CHANNEL_TO_PAGE = "telesave-content";
  const CHANNEL_TO_CONTENT = "telesave-page";

  /** @type {Map<string, any>} */
  const streams = new Map();

  function post(message, transfer) {
    try {
      const payload = Object.assign({ source: CHANNEL_TO_CONTENT }, message);
      if (transfer && transfer.length) window.postMessage(payload, location.origin, transfer);
      else window.postMessage(payload, location.origin);
    } catch (error) {
      // The page may be navigating away; nothing else to do.
    }
  }

  function isAllowedFetchUrl(raw) {
    try {
      const parsed = new URL(String(raw || ""), location.href);
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
      return parsed.origin === location.origin;
    } catch (error) {
      return false;
    }
  }

  // ---------------------------------------------------------------------------
  // Chat navigation (jump to a message that Telegram virtualized off screen)
  // ---------------------------------------------------------------------------

  function openMessage(messageId) {
    const mid = Number(messageId);
    if (!Number.isFinite(mid) || mid <= 0) return { ok: false, error: "invalid-message" };

    const manager = window.appImManager;
    const chats = manager && Array.isArray(manager.chats) ? manager.chats : null;
    const chat = chats && chats[0];
    if (!chat || typeof chat.setPeer !== "function" || chat.peerId == null) {
      return { ok: false, error: "unavailable" };
    }

    try {
      // `lastMsgId` is what Telegram's own router passes when opening a deep
      // link to a message. Unlike `setMessageId` it is not dropped by the
      // chat's short navigation throttle, so repeated jumps always work.
      chat.setPeer({ peerId: chat.peerId, lastMsgId: mid });
    } catch (error) {
      return { ok: false, error: "failed" };
    }

    return { ok: true };
  }

  // ---------------------------------------------------------------------------
  // Streamed same-origin fetch proxy
  // ---------------------------------------------------------------------------

  function cleanupStream(requestId) {
    const entry = streams.get(requestId);
    if (!entry) return;
    streams.delete(requestId);
    try {
      if (entry.reader) entry.reader.cancel().catch(() => {});
    } catch (error) {
      // Ignore.
    }
    try {
      if (entry.controller) entry.controller.abort();
    } catch (error) {
      // Ignore.
    }
  }

  function handleFetchStart(data) {
    const requestId = String(data.requestId || "");
    const url = String(data.url || "");
    const range = typeof data.range === "string" ? data.range : "";
    if (!requestId || streams.has(requestId)) return;
    if (!isAllowedFetchUrl(url)) {
      post({ type: "TELESAVE_PAGE_FETCH_ERROR", requestId, message: "url-not-allowed" });
      return;
    }

    const controller = new AbortController();
    const entry = {
      controller,
      reader: null,
      aborted: false,
      pulling: false,
      settled: false
    };
    streams.set(requestId, entry);

    (async () => {
      let response;
      try {
        const headers = {};
        if (range) headers.Range = range;
        response = await fetch(new URL(url, location.href).href, {
          method: "GET",
          headers,
          signal: controller.signal,
          credentials: "include",
          cache: "no-store",
          redirect: "follow"
        });
      } catch (error) {
        if (entry.aborted || entry.settled) return;
        entry.settled = true;
        streams.delete(requestId);
        post({
          type: "TELESAVE_PAGE_FETCH_ERROR",
          requestId,
          message: error && error.name === "AbortError" ? "aborted" : "network"
        });
        return;
      }

      if (entry.aborted || entry.settled) {
        try {
          if (response.body) await response.body.cancel();
        } catch (error) {
          // Ignore.
        }
        return;
      }

      post({
        type: "TELESAVE_PAGE_FETCH_RESPONSE",
        requestId,
        status: response.status,
        contentType: response.headers.get("content-type") || "",
        contentRange: response.headers.get("content-range") || "",
        contentLength: response.headers.get("content-length") || "",
        contentEncoding: response.headers.get("content-encoding") || ""
      });

      if (response.status !== 200 && response.status !== 206) {
        entry.settled = true;
        streams.delete(requestId);
        try {
          if (response.body) await response.body.cancel();
        } catch (error) {
          // Ignore.
        }
        return;
      }

      if (!response.body) return;
      try {
        entry.reader = response.body.getReader();
      } catch (error) {
        entry.settled = true;
        streams.delete(requestId);
        post({ type: "TELESAVE_PAGE_FETCH_ERROR", requestId, message: "network" });
      }
    })();
  }

  async function handleFetchPull(requestId) {
    const entry = streams.get(requestId);
    if (!entry || entry.aborted || entry.pulling) return;
    entry.pulling = true;
    try {
      while (!entry.aborted) {
        if (!entry.reader) {
          entry.settled = true;
          streams.delete(requestId);
          post({ type: "TELESAVE_PAGE_FETCH_DONE", requestId });
          return;
        }
        let chunk;
        try {
          chunk = await entry.reader.read();
        } catch (error) {
          if (entry.aborted) return;
          entry.settled = true;
          streams.delete(requestId);
          post({
            type: "TELESAVE_PAGE_FETCH_ERROR",
            requestId,
            message: error && error.name === "AbortError" ? "aborted" : "network"
          });
          return;
        }
        if (entry.aborted) return;
        if (chunk.done) {
          entry.settled = true;
          streams.delete(requestId);
          post({ type: "TELESAVE_PAGE_FETCH_DONE", requestId });
          return;
        }
        const value = chunk.value;
        if (!value || !value.byteLength) continue;

        let buffer;
        if (value.byteOffset === 0 && value.byteLength === value.buffer.byteLength) {
          buffer = value.buffer;
        } else {
          buffer = value.slice().buffer;
        }
        post({ type: "TELESAVE_PAGE_FETCH_CHUNK", requestId, buffer }, [buffer]);
        return;
      }
    } finally {
      entry.pulling = false;
    }
  }

  function handleFetchAbort(requestId) {
    const entry = streams.get(requestId);
    if (!entry) return;
    entry.aborted = true;
    entry.settled = true;
    cleanupStream(requestId);
  }

  // ---------------------------------------------------------------------------
  // Messages from the isolated content script
  // ---------------------------------------------------------------------------

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    if (event.origin !== location.origin) return;
    const data = event.data;
    if (!data || typeof data !== "object") return;
    if (data.source !== CHANNEL_TO_PAGE) return;

    switch (data.type) {
      case "TELESAVE_PAGE_PING": {
        post({ type: "TELESAVE_PAGE_PONG", requestId: String(data.requestId || "") });
        break;
      }
      case "TELESAVE_PAGE_OPEN_MESSAGE": {
        const result = openMessage(data.messageId);
        post({
          type: "TELESAVE_PAGE_OPEN_RESULT",
          requestId: String(data.requestId || ""),
          ok: !!result.ok,
          error: result.error || ""
        });
        break;
      }
      case "TELESAVE_PAGE_FETCH_START":
        handleFetchStart(data);
        break;
      case "TELESAVE_PAGE_FETCH_PULL":
        handleFetchPull(String(data.requestId || ""));
        break;
      case "TELESAVE_PAGE_FETCH_ABORT":
        handleFetchAbort(String(data.requestId || ""));
        break;
      default:
        break;
    }
  });
})();
