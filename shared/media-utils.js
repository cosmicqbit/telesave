/*
 * TeleSave shared helpers.
 *
 * This file is loaded as a classic script in every extension context
 * (service worker, popup, offscreen document, content script) and is also
 * exported as CommonJS for the unit tests. Keep it dependency-free.
 */
(function initTeleSaveUtils(root, factory) {
  "use strict";

  const api = factory();
  root.TeleSaveUtils = api;

  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : self, function createUtils() {
  "use strict";

  const MIME_BY_EXT = Object.freeze({
    // Images
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    png: "image/png",
    webp: "image/webp",
    gif: "image/gif",
    avif: "image/avif",
    heic: "image/heic",
    heif: "image/heif",
    bmp: "image/bmp",
    svg: "image/svg+xml",
    tif: "image/tiff",
    tiff: "image/tiff",
    // Video
    mp4: "video/mp4",
    m4v: "video/mp4",
    mkv: "video/x-matroska",
    webm: "video/webm",
    mov: "video/quicktime",
    avi: "video/x-msvideo",
    mpeg: "video/mpeg",
    mpg: "video/mpeg",
    "3gp": "video/3gpp",
    ogv: "video/ogg",
    // Audio
    mp3: "audio/mpeg",
    ogg: "audio/ogg",
    oga: "audio/ogg",
    opus: "audio/ogg",
    m4a: "audio/mp4",
    wav: "audio/wav",
    flac: "audio/flac",
    aac: "audio/aac",
    amr: "audio/amr",
    // Documents and archives
    pdf: "application/pdf",
    doc: "application/msword",
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    xls: "application/vnd.ms-excel",
    xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ppt: "application/vnd.ms-powerpoint",
    pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    txt: "text/plain",
    csv: "text/csv",
    md: "text/markdown",
    json: "application/json",
    html: "text/html",
    htm: "text/html",
    xml: "application/xml",
    rtf: "application/rtf",
    zip: "application/zip",
    rar: "application/vnd.rar",
    "7z": "application/x-7z-compressed",
    tar: "application/x-tar",
    gz: "application/gzip",
    apk: "application/vnd.android.package-archive",
    epub: "application/epub+zip"
  });

  const EXT_BY_MIME = Object.freeze({
    "image/jpeg": ["jpg", "jpeg"],
    "image/png": ["png"],
    "image/webp": ["webp"],
    "image/gif": ["gif"],
    "image/avif": ["avif"],
    "image/heic": ["heic"],
    "image/heif": ["heif"],
    "image/bmp": ["bmp"],
    "image/svg+xml": ["svg"],
    "image/tiff": ["tif", "tiff"],
    "video/mp4": ["mp4", "m4v"],
    "video/x-matroska": ["mkv"],
    "video/webm": ["webm"],
    "video/quicktime": ["mov"],
    "video/x-msvideo": ["avi"],
    "video/mpeg": ["mpeg", "mpg"],
    "video/3gpp": ["3gp"],
    "video/ogg": ["ogv"],
    "audio/mpeg": ["mp3"],
    "audio/ogg": ["ogg", "oga", "opus"],
    "audio/mp4": ["m4a"],
    "audio/wav": ["wav"],
    "audio/x-wav": ["wav"],
    "audio/flac": ["flac"],
    "audio/aac": ["aac"],
    "audio/amr": ["amr"],
    "application/pdf": ["pdf"],
    "application/msword": ["doc"],
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ["docx"],
    "application/vnd.ms-excel": ["xls"],
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ["xlsx"],
    "application/vnd.ms-powerpoint": ["ppt"],
    "application/vnd.openxmlformats-officedocument.presentationml.presentation": ["pptx"],
    "text/plain": ["txt"],
    "text/csv": ["csv"],
    "text/markdown": ["md"],
    "application/json": ["json"],
    "text/html": ["html", "htm"],
    "application/xml": ["xml"],
    "text/xml": ["xml"],
    "application/rtf": ["rtf"],
    "application/zip": ["zip"],
    "application/vnd.rar": ["rar"],
    "application/x-7z-compressed": ["7z"],
    "application/x-tar": ["tar"],
    "application/gzip": ["gz"],
    "application/vnd.android.package-archive": ["apk"],
    "application/epub+zip": ["epub"]
  });

  const PHOTO_EXTS = new Set([
    "jpg", "jpeg", "png", "webp", "gif", "avif", "heic", "heif", "bmp", "svg", "tif", "tiff"
  ]);
  const VIDEO_EXTS = new Set(["mp4", "m4v", "mkv", "webm", "mov", "avi", "mpeg", "mpg", "3gp", "ogv"]);
  const AUDIO_EXTS = new Set(["mp3", "ogg", "oga", "opus", "m4a", "wav", "flac", "aac", "amr"]);
  const KINDS = new Set(["photo", "video", "audio", "document"]);
  const CATEGORY_BY_KIND = Object.freeze({
    photo: "photos",
    video: "videos",
    audio: "files",
    document: "files"
  });

  function normalizeMime(value) {
    return String(value || "").split(";")[0].trim().toLowerCase();
  }

  function extensionOf(fileName) {
    const match = /\.([a-z0-9]{1,10})$/i.exec(String(fileName || "").trim());
    return match ? match[1].toLowerCase() : "";
  }

  function mimeFromName(fileName) {
    return MIME_BY_EXT[extensionOf(fileName)] || "";
  }

  function extensionForMime(mime) {
    const allowed = EXT_BY_MIME[normalizeMime(mime)];
    return allowed ? allowed[0] : "";
  }

  function inferKind(input) {
    const mime = normalizeMime(input && input.mime);
    const hint = String((input && input.kind) || "").toLowerCase();

    if (mime.startsWith("image/")) return "photo";
    if (mime.startsWith("video/")) return "video";
    if (mime.startsWith("audio/")) return "audio";

    const ext = extensionOf(input && input.fileName);
    if (PHOTO_EXTS.has(ext)) return "photo";
    if (VIDEO_EXTS.has(ext)) return "video";
    if (AUDIO_EXTS.has(ext)) return "audio";

    if (hint === "image" || hint === "photo" || hint === "gif") return "photo";
    if (hint === "video") return "video";
    if (hint === "audio" || hint === "voice") return "audio";
    return "document";
  }

  function categoryForKind(kind) {
    return CATEGORY_BY_KIND[kind] || "files";
  }

  function categoryForMedia(media) {
    return categoryForKind(inferKind(media));
  }

  function hashString(value) {
    const input = String(value == null ? "" : value);
    let hash = 2166136261;
    for (let i = 0; i < input.length; i += 1) {
      hash ^= input.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(36);
  }

  function decodeStreamMetadata(url) {
    try {
      const parsed = new URL(url);
      const parts = parsed.pathname.split("/").filter(Boolean);
      if (!parts.includes("stream")) return null;

      const raw = parts[parts.length - 1];
      const data = JSON.parse(decodeURIComponent(raw));
      if (!data || typeof data !== "object" || Array.isArray(data)) return null;

      const size = Number(data.size);
      return {
        fileName: typeof data.fileName === "string" ? data.fileName : "",
        mime: normalizeMime(data.mimeType || data.mime || ""),
        size: Number.isFinite(size) && size > 0 ? size : null,
        dcId: data.dcId != null ? data.dcId : null
      };
    } catch (error) {
      return null;
    }
  }

  function fileNameFromUrl(url) {
    try {
      const parsed = new URL(url);
      if (!/^https?:$/.test(parsed.protocol)) return "";
      const segment = decodeURIComponent(parsed.pathname.split("/").filter(Boolean).pop() || "");
      if (!segment || segment.length > 180) return "";
      if (!/^[^/\\]+\.([a-z0-9]{1,8})$/i.test(segment)) return "";
      return segment;
    } catch (error) {
      return "";
    }
  }

  const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

  function sanitizeFileName(value, fallback) {
    let name = String(value == null ? "" : value)
      .replace(/[\t\n\r\f\v]+/g, " ")
      .replace(/[\u0000-\u001f\u007f-\u009f]/g, "")
      .replace(/[<>:"/\\|?*]/g, "_")
      .replace(/\s+/g, " ")
      .trim()
      .replace(/[. ]+$/g, "");

    if (!name) {
      name = String(fallback || "Telegram file")
        .replace(/[\u0000-\u001f\u007f-\u009f]/g, "")
        .replace(/[<>:"/\\|?*]/g, "_")
        .trim();
      if (!name) name = "Telegram file";
    }

    name = name.replace(/^\.+/, "_");
    if (WINDOWS_RESERVED.test(name)) name = "_" + name;
    if (!name) name = "Telegram file";

    const MAX_LENGTH = 170;
    if (name.length > MAX_LENGTH) {
      const dot = name.lastIndexOf(".");
      const ext = dot > 0 && name.length - dot <= 12 ? name.slice(dot) : "";
      const base = ext ? name.slice(0, dot) : name;
      name = base.slice(0, Math.max(1, MAX_LENGTH - ext.length)).replace(/[. ]+$/g, "") + ext;
    }

    return name;
  }

  function ensureExtension(fileName, mime, kind) {
    let name = String(fileName || "").trim();
    const normalizedMime = normalizeMime(mime);
    const allowed = EXT_BY_MIME[normalizedMime];
    const ext = extensionOf(name);
    const dot = name.lastIndexOf(".");

    if (allowed) {
      if (allowed.includes(ext)) return name;
      const base = dot > 0 ? name.slice(0, dot) : name;
      return (base || "Telegram file") + "." + allowed[0];
    }

    if (ext) return name;

    const finalKind = KINDS.has(kind) ? kind : inferKind({ mime: normalizedMime, fileName: name });
    const fallbackExt = finalKind === "video" ? "mp4" : finalKind === "audio" ? "ogg" : finalKind === "photo" ? "jpg" : "bin";
    return name + "." + fallbackExt;
  }

  function buildDownloadFileName(options) {
    const input = options || {};
    const meta = decodeStreamMetadata(input.url) || {};
    const mime = normalizeMime(input.mime || meta.mime || "");
    const sourceName = String(input.fileName || meta.fileName || fileNameFromUrl(input.url) || "").trim();
    const kind = inferKind({ mime, fileName: sourceName, kind: input.kind });

    let rawName = sourceName;
    if (!rawName) {
      const noun = kind === "photo" ? "photo" : kind === "video" ? "video" : kind === "audio" ? "audio" : "file";
      let suffix = "";
      if (input.fallbackId != null && String(input.fallbackId).trim()) {
        const cleaned = String(input.fallbackId).replace(/[^a-z0-9]/gi, "").slice(0, 10);
        suffix = cleaned || hashString(input.fallbackId);
      } else {
        suffix = hashString(input.url || "telesave");
      }
      rawName = "Telegram_" + noun + "_" + suffix;
    }

    let name = sanitizeFileName(rawName, "Telegram file");
    name = ensureExtension(name, mime, kind);
    return sanitizeFileName(name, "Telegram file");
  }

  function downloadPathFor(fileName, saveLocation) {
    const safeName = sanitizeFileName(fileName, "Telegram file");
    return saveLocation === "telesave" ? "TeleSave/" + safeName : safeName;
  }

  function formatBytes(bytes) {
    const value = Number(bytes);
    if (!Number.isFinite(value) || value <= 0) return "";
    if (value < 1024) return Math.round(value) + " B";

    const units = ["KB", "MB", "GB", "TB"];
    let amount = value / 1024;
    let index = 0;
    while (amount >= 1024 && index < units.length - 1) {
      amount /= 1024;
      index += 1;
    }

    const digits = amount >= 100 ? 0 : 1;
    const formatted = amount.toFixed(digits).replace(/\.0$/, "");
    return formatted + " " + units[index];
  }

  function parseSizeLabel(label) {
    const match = /(\d[\d.,]*)\s*(B|KB|MB|GB|TB)\b/i.exec(String(label || ""));
    if (!match) return null;
    const value = Number(match[1].replace(/,/g, ""));
    if (!Number.isFinite(value)) return null;
    const units = { B: 1, KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3, TB: 1024 ** 4 };
    return Math.round(value * units[match[2].toUpperCase()]);
  }

  function formatDuration(seconds) {
    const total = Number(seconds);
    if (!Number.isFinite(total) || total < 0) return "";
    const rounded = Math.round(total);
    const hours = Math.floor(rounded / 3600);
    const minutes = Math.floor((rounded % 3600) / 60);
    const secs = rounded % 60;
    if (hours > 0) {
      return hours + ":" + String(minutes).padStart(2, "0") + ":" + String(secs).padStart(2, "0");
    }
    return String(minutes).padStart(2, "0") + ":" + String(secs).padStart(2, "0");
  }

  function parseDurationLabel(label) {
    const text = String(label || "").trim();
    if (!/^\d{1,3}(?::\d{1,2}){1,2}$/.test(text)) return null;
    const parts = text.split(":").map(Number);
    let seconds = 0;
    for (const part of parts) seconds = seconds * 60 + part;
    return Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
  }

  function typeLabelFor(media) {
    const item = media || {};
    const kind = inferKind(item);
    if (kind === "photo") return "Image";
    if (kind === "video") return "Video";
    if (kind === "audio") return "Audio";
    const ext = extensionOf(item.fileName);
    if (/^[a-z0-9]{2,5}$/i.test(ext)) {
      if (ext === "jpg" || ext === "jpeg") return "Image";
      return ext.toUpperCase();
    }
    return "File";
  }

  function describeMedia(media) {
    const item = media || {};
    const parts = [];
    const size = Number(item.size);
    if (Number.isFinite(size) && size > 0) parts.push(formatBytes(size));
    parts.push(typeLabelFor(item));
    if ((item.kind === "video" || item.kind === "audio") && Number.isFinite(Number(item.duration)) && Number(item.duration) > 0) {
      parts.push(formatDuration(item.duration));
    }
    return parts.join(" • ");
  }

  function friendlyDownloadError(code) {
    const reason = String(code || "").toUpperCase();
    switch (reason) {
      case "USER_CANCELED":
        return "Download canceled.";
      case "FILE_NO_SPACE":
        return "Not enough disk space to save this file.";
      case "FILE_ACCESS_DENIED":
        return "TeleSave could not write to the selected folder.";
      case "FILE_NAME_TOO_LONG":
        return "The file name is too long for this folder.";
      case "FILE_TOO_LARGE":
        return "This file is too large for the selected location.";
      case "FILE_BLOCKED":
      case "FILE_SECURITY_CHECK_FAILED":
      case "FILE_VIRUS_INFECTED":
        return "Chrome blocked this download for security reasons.";
      case "FILE_TRANSIENT_ERROR":
        return "The disk was busy. Please try again.";
      case "FILE_FAILED":
      default:
        return "Chrome could not save the file. Try another save location.";
    }
  }

  function isTerminalStatus(status) {
    return status === "completed" || status === "failed" || status === "cancelled";
  }

  const DEFAULT_SETTINGS = Object.freeze({
    saveLocation: "downloads",
    originalQuality: true,
    showInlineButtons: true
  });

  function normalizeSettings(value) {
    const input = value && typeof value === "object" ? value : {};
    return {
      saveLocation: ["downloads", "telesave", "ask"].includes(input.saveLocation)
        ? input.saveLocation
        : DEFAULT_SETTINGS.saveLocation,
      // Files are always saved exactly as Telegram sends them.
      originalQuality: DEFAULT_SETTINGS.originalQuality,
      showInlineButtons: typeof input.showInlineButtons === "boolean"
        ? input.showInlineButtons
        : DEFAULT_SETTINGS.showInlineButtons
    };
  }

  return Object.freeze({
    DEFAULT_SETTINGS,
    normalizeSettings,
    MIME_BY_EXT,
    EXT_BY_MIME,
    normalizeMime,
    extensionOf,
    mimeFromName,
    extensionForMime,
    inferKind,
    categoryForKind,
    categoryForMedia,
    hashString,
    decodeStreamMetadata,
    fileNameFromUrl,
    sanitizeFileName,
    ensureExtension,
    buildDownloadFileName,
    downloadPathFor,
    formatBytes,
    parseSizeLabel,
    formatDuration,
    parseDurationLabel,
    typeLabelFor,
    describeMedia,
    friendlyDownloadError,
    isTerminalStatus
  });
});
