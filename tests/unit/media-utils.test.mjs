import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const U = require("../../shared/media-utils.js");

function streamUrl(meta) {
  return "https://web.telegram.org/k/stream/" + encodeURIComponent(JSON.stringify(meta));
}

test("constants and defaults are frozen", () => {
  assert.equal(Object.isFrozen(U.DEFAULT_SETTINGS), true);
  assert.deepEqual({ ...U.DEFAULT_SETTINGS }, {
    saveLocation: "downloads",
    originalQuality: true,
    showInlineButtons: true
  });
  assert.equal(Object.isFrozen(U.MIME_BY_EXT), true);
  assert.equal(Object.isFrozen(U.EXT_BY_MIME), true);
});

test("normalizeSettings keeps valid values and repairs invalid ones", () => {
  assert.deepEqual(U.normalizeSettings({ saveLocation: "telesave", originalQuality: false, showInlineButtons: false }), {
    saveLocation: "telesave",
    originalQuality: true,
    showInlineButtons: false
  });
  assert.deepEqual(U.normalizeSettings({ saveLocation: "ask" }), {
    saveLocation: "ask",
    originalQuality: true,
    showInlineButtons: true
  });
  assert.deepEqual(U.normalizeSettings({ saveLocation: "elsewhere", originalQuality: "no", showInlineButtons: 0 }), {
    saveLocation: "downloads",
    originalQuality: true,
    showInlineButtons: true
  });
  assert.deepEqual(U.normalizeSettings(null), { ...U.DEFAULT_SETTINGS });
  assert.deepEqual(U.normalizeSettings("nonsense"), { ...U.DEFAULT_SETTINGS });
  assert.deepEqual(U.normalizeSettings(undefined), { ...U.DEFAULT_SETTINGS });
});

test("normalizeMime strips parameters and normalizes case", () => {
  assert.equal(U.normalizeMime("Video/MP4; codecs=avc1"), "video/mp4");
  assert.equal(U.normalizeMime("  application/PDF ; charset=binary"), "application/pdf");
  assert.equal(U.normalizeMime(null), "");
  assert.equal(U.normalizeMime(undefined), "");
  assert.equal(U.normalizeMime(42), "42");
});

test("extensionOf handles common, uppercase, multi-dot, and missing extensions", () => {
  assert.equal(U.extensionOf("photo.JPG"), "jpg");
  assert.equal(U.extensionOf("archive.tar.gz"), "gz");
  assert.equal(U.extensionOf("my file (final).WebP"), "webp");
  assert.equal(U.extensionOf("no-extension"), "");
  assert.equal(U.extensionOf("trailing."), "");
  assert.equal(U.extensionOf(""), "");
  assert.equal(U.extensionOf(null), "");
  assert.equal(U.extensionOf("dot.in.the.middle/name"), "");
  assert.equal(U.extensionOf("supercalifragilisticexpialidocious.txt"), "txt");
  assert.equal(U.extensionOf("too-long.extensionname"), "");
  assert.equal(U.extensionOf("archive.properties"), "properties");
});

test("mimeFromName and extensionForMime agree on the common formats", () => {
  assert.equal(U.mimeFromName("clip.MKV"), "video/x-matroska");
  assert.equal(U.mimeFromName("notes.pdf"), "application/pdf");
  assert.equal(U.mimeFromName("unknown.xyz"), "");
  assert.equal(U.extensionForMime("video/x-matroska"), "mkv");
  assert.equal(U.extensionForMime("IMAGE/JPEG; charset=x"), "jpg");
  assert.equal(U.extensionForMime("application/x-made-up"), "");
});

test("inferKind prefers MIME, then file extension, then hints, then document", () => {
  assert.equal(U.inferKind({ mime: "image/png", fileName: "movie.mp4" }), "photo");
  assert.equal(U.inferKind({ mime: "video/mp4" }), "video");
  assert.equal(U.inferKind({ mime: "audio/ogg; codecs=opus" }), "audio");
  assert.equal(U.inferKind({ fileName: "holiday.webp" }), "photo");
  assert.equal(U.inferKind({ fileName: "lecture.mkv" }), "video");
  assert.equal(U.inferKind({ fileName: "voice.opus" }), "audio");
  assert.equal(U.inferKind({ kind: "photo" }), "photo");
  assert.equal(U.inferKind({ kind: "image" }), "photo");
  assert.equal(U.inferKind({ kind: "gif" }), "photo");
  assert.equal(U.inferKind({ kind: "voice" }), "audio");
  assert.equal(U.inferKind({ kind: "video" }), "video");
  assert.equal(U.inferKind({ kind: "weird" }), "document");
  assert.equal(U.inferKind({ fileName: "notes.pdf" }), "document");
  assert.equal(U.inferKind({}), "document");
  assert.equal(U.inferKind(null), "document");
});

test("category helpers map kinds to popup filters", () => {
  assert.equal(U.categoryForKind("photo"), "photos");
  assert.equal(U.categoryForKind("video"), "videos");
  assert.equal(U.categoryForKind("audio"), "files");
  assert.equal(U.categoryForKind("document"), "files");
  assert.equal(U.categoryForKind("other"), "files");
  assert.equal(U.categoryForMedia({ mime: "image/jpeg" }), "photos");
  assert.equal(U.categoryForMedia({ fileName: "talk.mp4" }), "videos");
  assert.equal(U.categoryForMedia({ fileName: "notes.pdf", kind: "document" }), "files");
});

test("hashString is deterministic and distinguishes inputs", () => {
  const a = U.hashString("https://web.telegram.org/k/stream/abc");
  const b = U.hashString("https://web.telegram.org/k/stream/abc");
  const c = U.hashString("https://web.telegram.org/k/stream/abd");
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.match(a, /^[a-z0-9]+$/);
  assert.equal(U.hashString(""), U.hashString(null));
  assert.equal(U.hashString(123), U.hashString("123"));
});

test("decodeStreamMetadata reads filename, mime, size, and dcId from Telegram stream URLs", () => {
  const url = streamUrl({ dcId: 4, size: 176393076, mimeType: "video/x-matroska", fileName: "Lecture 1.mkv" });
  assert.deepEqual(U.decodeStreamMetadata(url), {
    fileName: "Lecture 1.mkv",
    mime: "video/x-matroska",
    size: 176393076,
    dcId: 4
  });

  const mimeOnly = streamUrl({ size: "2048", mime: "Image/PNG" });
  assert.deepEqual(U.decodeStreamMetadata(mimeOnly), {
    fileName: "",
    mime: "image/png",
    size: 2048,
    dcId: null
  });

  assert.equal(U.decodeStreamMetadata(streamUrl({ size: -5 })).size, null);
  assert.equal(U.decodeStreamMetadata("https://web.telegram.org/k/stream/not-json"), null);
  assert.equal(U.decodeStreamMetadata(streamUrl(["not", "an", "object"])), null);
  assert.equal(U.decodeStreamMetadata("https://web.telegram.org/k/file/lecture.pdf"), null);
  assert.equal(U.decodeStreamMetadata("blob:https://web.telegram.org/abc"), null);
  assert.equal(U.decodeStreamMetadata("garbage"), null);
  assert.equal(U.decodeStreamMetadata(null), null);
});

test("fileNameFromUrl only returns safe http(s) file names", () => {
  assert.equal(U.fileNameFromUrl("https://web.telegram.org/k/file/My%20Notes.pdf"), "My Notes.pdf");
  assert.equal(U.fileNameFromUrl("https://web.telegram.org/k/file/notes.pdf?token=abc"), "notes.pdf");
  assert.equal(U.fileNameFromUrl("https://web.telegram.org/k/file/README"), "");
  assert.equal(U.fileNameFromUrl("https://web.telegram.org/k/stream/%7B%7D"), "");
  assert.equal(U.fileNameFromUrl("blob:https://web.telegram.org/k/file/notes.pdf"), "");
  assert.equal(U.fileNameFromUrl("data:text/plain,notes.pdf"), "");
  assert.equal(U.fileNameFromUrl("not a url"), "");
  assert.equal(U.fileNameFromUrl(null), "");
});

test("sanitizeFileName neutralizes unsafe characters and keeps names usable", () => {
  assert.equal(U.sanitizeFileName('a<b>c:d"e/f\\g|h?i*j'), "a_b_c_d_e_f_g_h_i_j");
  assert.equal(U.sanitizeFileName("  lots   of\t\tspace  "), "lots of space");
  assert.equal(U.sanitizeFileName("name... "), "name");
  assert.equal(U.sanitizeFileName("..hidden"), "_hidden");
  assert.equal(U.sanitizeFileName("CON"), "_CON");
  assert.equal(U.sanitizeFileName("nul.txt"), "_nul.txt");
  assert.equal(U.sanitizeFileName("lpt1.log"), "_lpt1.log");
  assert.equal(U.sanitizeFileName("console.txt"), "console.txt");
  assert.equal(U.sanitizeFileName("control\u0000\u001fchars\u007f"), "controlchars");
  assert.equal(U.sanitizeFileName("", "fallback.txt"), "fallback.txt");
  assert.equal(U.sanitizeFileName("   ", "my:fallback?.txt"), "my_fallback_.txt");
  assert.equal(U.sanitizeFileName("", ""), "Telegram file");
});

test("sanitizeFileName truncates long names while keeping the extension", () => {
  const longName = "x".repeat(300) + ".mkv";
  const result = U.sanitizeFileName(longName);
  assert.equal(result.length, 170);
  assert.ok(result.endsWith(".mkv"));
  assert.ok(result.startsWith("xxx"));

  const longWithoutExt = "y".repeat(250);
  const noExtResult = U.sanitizeFileName(longWithoutExt);
  assert.equal(noExtResult.length, 170);
  assert.equal(noExtResult, "y".repeat(170));

  // A dot followed by a long run is not treated as an extension; the base is
  // simply cut at the length limit and never ends with a dot.
  const dotted = "name." + "z".repeat(200);
  const dottedResult = U.sanitizeFileName(dotted);
  assert.equal(dottedResult.length, 170);
  assert.ok(dottedResult.startsWith("name.zzz"));
  assert.ok(!dottedResult.endsWith("."));
});

test("ensureExtension aligns the file name with the MIME type", () => {
  assert.equal(U.ensureExtension("clip.mkv", "video/x-matroska", "video"), "clip.mkv");
  assert.equal(U.ensureExtension("photo.jpeg", "image/jpeg", "photo"), "photo.jpeg");
  assert.equal(U.ensureExtension("clip.mp4", "video/x-matroska", "video"), "clip.mkv");
  assert.equal(U.ensureExtension("mystery.bin", "application/x-unknown", "document"), "mystery.bin");
  assert.equal(U.ensureExtension("no-extension", "application/pdf", "document"), "no-extension.pdf");
  assert.equal(U.ensureExtension("no-extension", "", "video"), "no-extension.mp4");
  assert.equal(U.ensureExtension("no-extension", "", "audio"), "no-extension.ogg");
  assert.equal(U.ensureExtension("no-extension", "", "photo"), "no-extension.jpg");
  assert.equal(U.ensureExtension("no-extension", "", "document"), "no-extension.bin");
  assert.equal(U.ensureExtension("photo.png", "application/octet-stream", "document"), "photo.png");
  assert.equal(U.ensureExtension("", "application/pdf", "document"), "Telegram file.pdf");
  assert.equal(U.ensureExtension("archive.tar.gz", "application/gzip", "document"), "archive.tar.gz");
});

test("buildDownloadFileName uses explicit names, stream metadata, or safe fallbacks", () => {
  const meta = { size: 5000, mimeType: "video/x-matroska", fileName: "Lecture: Part 1?.mkv" };
  assert.equal(
    U.buildDownloadFileName({ fileName: "", url: streamUrl(meta), mime: "", kind: "video" }),
    "Lecture_ Part 1_.mkv"
  );
  assert.equal(
    U.buildDownloadFileName({ fileName: "Custom Name.mkv", url: streamUrl(meta), mime: "", kind: "video" }),
    "Custom Name.mkv"
  );
  assert.equal(
    U.buildDownloadFileName({ fileName: "Recording", url: streamUrl(meta), mime: "video/x-matroska", kind: "video" }),
    "Recording.mkv"
  );
  assert.equal(
    U.buildDownloadFileName({ fileName: "mislabelled.mp4", url: streamUrl(meta), mime: "video/x-matroska" }),
    "mislabelled.mkv"
  );
  assert.equal(
    U.buildDownloadFileName({ fileName: "notes.pdf", url: "https://web.telegram.org/k/file/abc", mime: "application/pdf" }),
    "notes.pdf"
  );
  assert.equal(
    U.buildDownloadFileName({ fileName: "", url: "https://web.telegram.org/k/file/My%20Notes.pdf", mime: "" }),
    "My Notes.pdf"
  );
  assert.equal(
    U.buildDownloadFileName({ fileName: "", url: "blob:https://web.telegram.org/1234", mime: "image/png", kind: "photo", fallbackId: "chat-503" }),
    "Telegram_photo_chat503.png"
  );
  assert.equal(
    U.buildDownloadFileName({ fileName: "", url: "blob:https://web.telegram.org/1234", mime: "video/mp4", kind: "video", fallbackId: "viewer-abcd-1" }),
    "Telegram_video_viewerabcd.mp4"
  );
  const fallbackA = U.buildDownloadFileName({ fileName: "", url: "https://web.telegram.org/k/file/xyz", mime: "", kind: "document" });
  const fallbackB = U.buildDownloadFileName({ fileName: "", url: "https://web.telegram.org/k/file/xyz", mime: "", kind: "document" });
  assert.match(fallbackA, /^Telegram_file_[a-z0-9]+\.bin$/);
  assert.equal(fallbackA, fallbackB);
});

test("downloadPathFor places files in TeleSave/ only for the telesave location", () => {
  assert.equal(U.downloadPathFor("clip.mkv", "downloads"), "clip.mkv");
  assert.equal(U.downloadPathFor("clip.mkv", "ask"), "clip.mkv");
  assert.equal(U.downloadPathFor("clip.mkv", "telesave"), "TeleSave/clip.mkv");
  assert.equal(U.downloadPathFor("../evil?.mkv", "telesave"), "TeleSave/__evil_.mkv");
});

test("formatBytes renders human readable sizes", () => {
  assert.equal(U.formatBytes(0), "");
  assert.equal(U.formatBytes(-10), "");
  assert.equal(U.formatBytes("abc"), "");
  assert.equal(U.formatBytes(1), "1 B");
  assert.equal(U.formatBytes(1023), "1023 B");
  assert.equal(U.formatBytes(1024), "1 KB");
  assert.equal(U.formatBytes(1536), "1.5 KB");
  assert.equal(U.formatBytes(10 * 1024), "10 KB");
  assert.equal(U.formatBytes(1024 * 1024), "1 MB");
  assert.equal(U.formatBytes(5 * 1024 * 1024), "5 MB");
  assert.equal(U.formatBytes(150 * 1024), "150 KB");
  assert.equal(U.formatBytes(1024 ** 3 * 1.5), "1.5 GB");
  assert.equal(U.formatBytes(1024 ** 4 * 2), "2 TB");
});

test("parseSizeLabel understands Telegram size labels", () => {
  assert.equal(U.parseSizeLabel("12 KB"), 12 * 1024);
  assert.equal(U.parseSizeLabel("1.5 MB"), 1.5 * 1024 * 1024);
  assert.equal(U.parseSizeLabel("2 GB"), 2 * 1024 ** 3);
  assert.equal(U.parseSizeLabel("500 B"), 500);
  assert.equal(U.parseSizeLabel("1,024 KB"), 1024 * 1024);
  assert.equal(U.parseSizeLabel("Size: 17.4 MB"), Math.round(17.4 * 1024 * 1024));
  assert.equal(U.parseSizeLabel("unknown"), null);
  assert.equal(U.parseSizeLabel(null), null);
});

test("formatDuration and parseDurationLabel are inverses for valid labels", () => {
  assert.equal(U.formatDuration(0), "00:00");
  assert.equal(U.formatDuration(14), "00:14");
  assert.equal(U.formatDuration(62), "01:02");
  assert.equal(U.formatDuration(3599), "59:59");
  assert.equal(U.formatDuration(3600), "1:00:00");
  assert.equal(U.formatDuration(3725), "1:02:05");
  assert.equal(U.formatDuration(NaN), "");
  assert.equal(U.formatDuration(-1), "");

  assert.equal(U.parseDurationLabel("00:14"), 14);
  assert.equal(U.parseDurationLabel("1:02"), 62);
  assert.equal(U.parseDurationLabel("1:02:03"), 3723);
  assert.equal(U.parseDurationLabel(" 18:57 "), 1137);
  assert.equal(U.parseDurationLabel(""), null);
  assert.equal(U.parseDurationLabel("0:5"), 5);
  assert.equal(U.parseDurationLabel("1:2:3:4"), null);
  assert.equal(U.parseDurationLabel("1h2m"), null);
  assert.equal(U.parseDurationLabel("12:99"), 12 * 60 + 99);
  assert.equal(U.parseDurationLabel(null), null);

  assert.equal(U.formatDuration(U.parseDurationLabel("1:02:03")), "1:02:03");
});

test("typeLabelFor and describeMedia summarize media for the popup", () => {
  assert.equal(U.typeLabelFor({ kind: "photo" }), "Image");
  assert.equal(U.typeLabelFor({ kind: "video" }), "Video");
  assert.equal(U.typeLabelFor({ kind: "audio" }), "Audio");
  assert.equal(U.typeLabelFor({ fileName: "lecture.mkv" }), "Video");
  assert.equal(U.typeLabelFor({ fileName: "archive.zip" }), "ZIP");
  assert.equal(U.typeLabelFor({ fileName: "notes.pdf" }), "PDF");
  assert.equal(U.typeLabelFor({ fileName: "photo.jpg" }), "Image");
  assert.equal(U.typeLabelFor({ fileName: "data.customformat" }), "File");
  assert.equal(U.typeLabelFor({}), "File");

  assert.equal(
    U.describeMedia({ kind: "video", size: 5 * 1024 * 1024, duration: 65 }),
    "5 MB • Video • 01:05"
  );
  assert.equal(U.describeMedia({ kind: "document", fileName: "notes.pdf", size: 12288 }), "12 KB • PDF");
  assert.equal(U.describeMedia({ kind: "photo" }), "Image");
  assert.equal(U.describeMedia({}), "File");
});

test("friendlyDownloadError maps Chrome download error codes", () => {
  assert.equal(U.friendlyDownloadError("USER_CANCELED"), "Download canceled.");
  assert.equal(U.friendlyDownloadError("FILE_NO_SPACE"), "Not enough disk space to save this file.");
  assert.equal(U.friendlyDownloadError("FILE_ACCESS_DENIED"), "TeleSave could not write to the selected folder.");
  assert.equal(U.friendlyDownloadError("FILE_NAME_TOO_LONG"), "The file name is too long for this folder.");
  assert.equal(U.friendlyDownloadError("FILE_TOO_LARGE"), "This file is too large for the selected location.");
  assert.equal(U.friendlyDownloadError("FILE_BLOCKED"), "Chrome blocked this download for security reasons.");
  assert.equal(U.friendlyDownloadError("FILE_VIRUS_INFECTED"), "Chrome blocked this download for security reasons.");
  assert.equal(U.friendlyDownloadError("FILE_TRANSIENT_ERROR"), "The disk was busy. Please try again.");
  assert.equal(U.friendlyDownloadError("FILE_FAILED"), "Chrome could not save the file. Try another save location.");
  assert.equal(U.friendlyDownloadError("FILE_SOMETHING_NEW"), "Chrome could not save the file. Try another save location.");
  assert.equal(U.friendlyDownloadError(""), "Chrome could not save the file. Try another save location.");
  assert.equal(U.friendlyDownloadError(undefined), "Chrome could not save the file. Try another save location.");
});

test("isTerminalStatus recognizes finished job states", () => {
  assert.equal(U.isTerminalStatus("completed"), true);
  assert.equal(U.isTerminalStatus("failed"), true);
  assert.equal(U.isTerminalStatus("cancelled"), true);
  assert.equal(U.isTerminalStatus("queued"), false);
  assert.equal(U.isTerminalStatus("fetching"), false);
  assert.equal(U.isTerminalStatus("saving"), false);
  assert.equal(U.isTerminalStatus(undefined), false);
});
