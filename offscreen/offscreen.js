/*
 * TeleSave offscreen document.
 *
 * The service worker cannot create object URLs for Blobs, so downloaded
 * chunks are assembled here and handed back as a blob: URL for
 * chrome.downloads. When "Original quality" is off, photos are also
 * re-encoded to WebP here before saving.
 */
(function initOffscreen() {
  "use strict";

  const U = globalThis.TeleSaveUtils;
  const MAX_PHOTO_EDGE = 1920;
  const WEBP_QUALITY = 0.82;
  const COMPRESSIBLE_PHOTO_TYPES = new Set([
    "image/jpeg",
    "image/png",
    "image/webp",
    "image/avif",
    "image/bmp",
    "image/tiff"
  ]);
  const SKIP_COMPRESSION_TYPES = new Set(["image/gif", "image/svg+xml"]);

  /** @type {Map<string, {chunks: Uint8Array[], size: number, mime: string}>} */
  const sessions = new Map();
  /** @type {Map<string, string>} */
  const objectUrls = new Map();

  function normalizeError(error) {
    if (typeof error === "string") return error;
    return String((error && error.message) || error || "Unknown error");
  }

  function decodeBase64(data) {
    const binary = atob(data);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }

  function revokeUrl(jobId) {
    const url = objectUrls.get(jobId);
    if (!url) return;
    objectUrls.delete(jobId);
    try {
      URL.revokeObjectURL(url);
    } catch (error) {
      // Already revoked.
    }
  }

  function dropSession(jobId) {
    sessions.delete(jobId);
    revokeUrl(jobId);
  }

  async function compressPhoto(blob, fileName) {
    if (!blob.type.startsWith("image/") || SKIP_COMPRESSION_TYPES.has(blob.type)) {
      return null;
    }
    if (blob.size > 80 * 1024 * 1024) {
      // Avoid decoding huge images in memory; original quality is safer.
      return null;
    }

    let bitmap;
    try {
      bitmap = await createImageBitmap(blob);
    } catch (error) {
      return null;
    }

    try {
      const width = bitmap.width;
      const height = bitmap.height;
      if (!width || !height) return null;

      const scale = Math.min(1, MAX_PHOTO_EDGE / Math.max(width, height));
      const targetWidth = Math.max(1, Math.round(width * scale));
      const targetHeight = Math.max(1, Math.round(height * scale));

      const canvas = new OffscreenCanvas(targetWidth, targetHeight);
      const context = canvas.getContext("2d");
      if (!context) return null;
      context.imageSmoothingEnabled = true;
      context.imageSmoothingQuality = "high";
      context.drawImage(bitmap, 0, 0, targetWidth, targetHeight);

      const compressed = await canvas.convertToBlob({
        type: "image/webp",
        quality: WEBP_QUALITY
      });

      // Never ship a "compressed" file that is larger than the original.
      if (!compressed || compressed.size === 0 || compressed.size >= blob.size) {
        return null;
      }

      return {
        blob: new Blob([compressed], { type: "image/webp" }),
        mime: "image/webp",
        fileName
      };
    } catch (error) {
      return null;
    } finally {
      try {
        bitmap.close();
      } catch (error) {
        // Ignore.
      }
    }
  }

  function suggestedNameAfterCompression(fileName) {
    const name = String(fileName || "").trim();
    if (!name) return "";
    const dot = name.lastIndexOf(".");
    const base = dot > 0 ? name.slice(0, dot) : name;
    return base + ".webp";
  }

  const handlers = {
    async OFFSCREEN_START(message) {
      const jobId = String(message.jobId || "");
      if (!jobId) return { ok: false, error: "Missing download id." };
      dropSession(jobId);
      sessions.set(jobId, {
        chunks: [],
        size: 0,
        mime: U.normalizeMime(message.mime)
      });
      return { ok: true };
    },

    async OFFSCREEN_CHUNK(message) {
      const jobId = String(message.jobId || "");
      const session = sessions.get(jobId);
      if (!session) return { ok: false, error: "The download helper lost this download. Please retry." };
      if (typeof message.data !== "string" || !message.data) {
        return { ok: false, error: "Empty download chunk." };
      }

      let bytes;
      try {
        bytes = decodeBase64(message.data);
      } catch (error) {
        return { ok: false, error: "The download data was corrupted in transit. Please retry." };
      }

      session.chunks.push(bytes);
      session.size += bytes.length;
      return { ok: true, received: session.size };
    },

    async OFFSCREEN_FINISH(message) {
      const jobId = String(message.jobId || "");
      const session = sessions.get(jobId);
      if (!session) return { ok: false, error: "The download helper lost this download. Please retry." };
      if (!session.size) return { ok: false, error: "Telegram returned an empty file. Reopen it in the viewer and try again." };

      const originalMime = U.normalizeMime(message.mime) || session.mime || "application/octet-stream";
      let blob = new Blob(session.chunks, { type: originalMime });
      let finalMime = U.normalizeMime(blob.type) || originalMime;
      let finalName = typeof message.fileName === "string" ? message.fileName : "";

      // Keep chunks reachable while compressing; release them afterwards.
      const releaseChunks = () => {
        session.chunks = [];
        session.size = 0;
      };

      const isPhoto = message.kind === "photo" || finalMime.startsWith("image/");
      const wantCompression =
        message.originalQuality === false &&
        isPhoto &&
        !SKIP_COMPRESSION_TYPES.has(finalMime) &&
        (COMPRESSIBLE_PHOTO_TYPES.has(finalMime) || finalMime.startsWith("image/"));

      if (wantCompression) {
        const compressed = await compressPhoto(blob, finalName);
        if (compressed) {
          blob = compressed.blob;
          finalMime = compressed.mime;
          finalName = suggestedNameAfterCompression(finalName);
        }
      }

      releaseChunks();

      revokeUrl(jobId);
      const url = URL.createObjectURL(blob);
      objectUrls.set(jobId, url);
      sessions.delete(jobId);

      return {
        ok: true,
        url,
        size: blob.size,
        mime: finalMime,
        fileName: finalName
      };
    },

    async OFFSCREEN_RELEASE(message) {
      dropSession(String(message.jobId || ""));
      return { ok: true };
    },

    async OFFSCREEN_ABORT(message) {
      dropSession(String(message.jobId || ""));
      return { ok: true };
    }
  };

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || message.target !== "offscreen" || typeof message.type !== "string") {
      return false;
    }

    const handler = handlers[message.type];
    if (!handler) return false;

    Promise.resolve(handler(message))
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, error: normalizeError(error) }));
    return true;
  });
})();
