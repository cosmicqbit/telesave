#!/usr/bin/env node
/*
 * Release checks for the unpacked extension.
 *
 * Verifies the manifest, referenced files, icons, HTML references, JS syntax
 * and the "no remote code" rule. Exits non-zero if anything is wrong.
 */
import { readFile, stat, readdir } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const errors = [];
const notes = [];

function fail(message) {
  errors.push(message);
}

function ok(message) {
  notes.push(message);
}

async function exists(relativePath) {
  try {
    const info = await stat(path.join(root, relativePath));
    return info.isFile();
  } catch (error) {
    return false;
  }
}

async function requireFile(relativePath, label) {
  if (!(await exists(relativePath))) {
    fail(`${label || "File"} is missing: ${relativePath}`);
    return false;
  }
  return true;
}

async function listJsFiles(dir) {
  const out = [];
  const entries = await readdir(path.join(root, dir), { withFileTypes: true });
  for (const entry of entries) {
    const rel = path.posix.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await listJsFiles(rel)));
    else if (entry.name.endsWith(".js")) out.push(rel);
  }
  return out.sort();
}

// ---------------------------------------------------------------------------
// Manifest
// ---------------------------------------------------------------------------

let manifest;
try {
  manifest = JSON.parse(await readFile(path.join(root, "manifest.json"), "utf8"));
} catch (error) {
  console.error(`Could not read manifest.json: ${error.message}`);
  process.exit(1);
}

if (manifest.manifest_version !== 3) fail("manifest.json must use manifest_version 3.");
if (!manifest.name || !manifest.version || !manifest.description) {
  fail("manifest.json needs name, version and description.");
}
if (manifest.version !== "1.0.0") {
  fail(`Unexpected manifest version ${manifest.version}; update popup.html and package.json together.`);
}
const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
if (pkg.version !== manifest.version) {
  fail(`package.json version ${pkg.version} does not match manifest version ${manifest.version}.`);
}

const html = await readFile(path.join(root, "popup", "popup.html"), "utf8");
if (!html.includes(`v${manifest.version}`)) {
  fail(`popup.html does not show the manifest version chip (v${manifest.version}).`);
}

const allowedPermissions = new Set(["downloads", "storage", "offscreen"]);
const permissions = Array.isArray(manifest.permissions) ? manifest.permissions : [];
if (permissions.length === 0) fail("manifest.json declares no permissions.");
for (const permission of permissions) {
  if (!allowedPermissions.has(permission)) {
    fail(`Unexpected permission "${permission}" (allowed: ${[...allowedPermissions].join(", ")}).`);
  }
}
for (const required of allowedPermissions) {
  if (!permissions.includes(required)) fail(`Missing expected permission "${required}".`);
}

const TELEGRAM_HOSTS = [
  "https://web.telegram.org/*",
  "https://webk.telegram.org/*",
  "https://webz.telegram.org/*"
];
const hostPermissions = Array.isArray(manifest.host_permissions) ? manifest.host_permissions : [];
if (JSON.stringify([...hostPermissions].sort()) !== JSON.stringify([...TELEGRAM_HOSTS].sort())) {
  fail(`host_permissions must be exactly: ${TELEGRAM_HOSTS.join(", ")}`);
}
if (manifest.optional_host_permissions || manifest.optional_permissions) {
  fail("manifest.json should not declare optional permissions.");
}
ok("manifest permissions are minimal and scoped to Telegram Web");

// ---------------------------------------------------------------------------
// Referenced files
// ---------------------------------------------------------------------------

const background = manifest.background && manifest.background.service_worker;
if (!background) fail("manifest.json has no background.service_worker.");
else await requireFile(background, "Background service worker");

const popup = manifest.action && manifest.action.default_popup;
if (!popup) fail("manifest.json has no action.default_popup.");
else await requireFile(popup, "Popup page");

const iconEntries = Object.entries(manifest.icons || {});
if (iconEntries.length !== 4) fail("manifest.json should declare 16, 32, 48 and 128 px icons.");
for (const [size, iconPath] of iconEntries) {
  if (!(await requireFile(iconPath, `Icon ${size}`))) continue;
  const bytes = await readFile(path.join(root, iconPath));
  const signature = bytes.subarray(0, 8).toString("hex");
  if (signature !== "89504e470d0a1a0a") {
    fail(`Icon ${iconPath} is not a PNG file.`);
    continue;
  }
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  if (width !== Number(size) || height !== Number(size)) {
    fail(`Icon ${iconPath} is ${width}x${height}, expected ${size}x${size}.`);
  }
  if (Number(size) === 128 && bytes.length < 2000) fail("icon-128.png looks suspiciously small.");
}
const actionIcons = (manifest.action && manifest.action.default_icon) || {};
for (const [size, iconPath] of Object.entries(actionIcons)) {
  if (!iconEntries.some(([s, p]) => s === size && p === iconPath)) {
    fail(`action.default_icon[${size}] (${iconPath}) does not match manifest.icons.`);
  }
}
ok(`icons present (${iconEntries.map(([size]) => size + "px").join(", ")})`);

const contentScripts = Array.isArray(manifest.content_scripts) ? manifest.content_scripts : [];
if (contentScripts.length === 0) {
  fail("manifest.json has no content_scripts.");
}
let hasMainWorldBridge = false;
for (const [index, entry] of contentScripts.entries()) {
  const matches = Array.isArray(entry.matches) ? entry.matches : [];
  if (JSON.stringify([...matches].sort()) !== JSON.stringify([...TELEGRAM_HOSTS].sort())) {
    fail(`content_scripts[${index}].matches must cover exactly the three Telegram Web hosts.`);
  }
  const isMainWorld = entry.world === "MAIN";
  if (isMainWorld) {
    hasMainWorldBridge = hasMainWorldBridge || (entry.js || []).includes("content/page-bridge.js");
    if (entry.run_at !== "document_start") {
      fail(`content_scripts[${index}] (page bridge) should run at document_start.`);
    }
    if ((entry.js || []).some((file) => file !== "content/page-bridge.js")) {
      fail(`content_scripts[${index}] (page bridge) must not load extension-only scripts in the page world.`);
    }
  } else if (entry.run_at !== "document_idle") {
    fail(`content_scripts[${index}].run_at should be document_idle.`);
  }
  for (const jsFile of entry.js || []) await requireFile(jsFile, "Content script");
  for (const cssFile of entry.css || []) await requireFile(cssFile, "Content stylesheet");
}
if (!hasMainWorldBridge) fail("manifest.json is missing the MAIN-world content/page-bridge.js script.");
ok("content scripts target web/webk/webz.telegram.org");

// Every local src/href in extension HTML pages must exist.
const htmlPages = ["popup/popup.html", "offscreen/offscreen.html"];
for (const page of htmlPages) {
  if (!(await requireFile(page, "Extension page"))) continue;
  const source = await readFile(path.join(root, page), "utf8");
  const baseDir = path.posix.dirname(page);
  for (const match of source.matchAll(/(?:src|href)="([^"]+)"/g)) {
    const ref = match[1];
    if (/^(?:https?:|data:|blob:|#|mailto:)/.test(ref)) {
      if (/^https?:/.test(ref)) fail(`${page} references a remote resource: ${ref}`);
      continue;
    }
    const target = path.posix.normalize(path.posix.join(baseDir, ref.split("?")[0].split("#")[0]));
    await requireFile(target, `${page} reference`);
  }
}
ok("HTML pages reference only local files that exist");

// ---------------------------------------------------------------------------
// JavaScript syntax
// ---------------------------------------------------------------------------

const runtimeDirs = ["background", "content", "offscreen", "popup", "shared"];
const runtimeJs = [];
for (const dir of runtimeDirs) runtimeJs.push(...(await listJsFiles(dir)));
if (runtimeJs.length === 0) fail("No runtime JavaScript files found.");
for (const file of runtimeJs) {
  try {
    execFileSync(process.execPath, ["--check", path.join(root, file)], { stdio: "pipe" });
  } catch (error) {
    fail(`Syntax error in ${file}: ${String(error.stderr || error.message).trim()}`);
  }
}
ok(`${runtimeJs.length} runtime JavaScript files pass node --check`);

// ---------------------------------------------------------------------------
// No remote code, no dynamic code evaluation
// ---------------------------------------------------------------------------

const remoteUrlAllow = [
  "https://web.telegram.org/",
  "https://webk.telegram.org/",
  "https://webz.telegram.org/",
  "https://example.com/"
];

for (const file of runtimeJs) {
  const source = await readFile(path.join(root, file), "utf8");
  const isPreviewShim = file === "popup/preview-shim.js";
  if (/\b(?:eval|new Function)\s*\(/.test(source)) {
    fail(`${file} uses eval/new Function.`);
  }
  if (/WebAssembly\.(?:instantiate|compile)/.test(source)) {
    fail(`${file} uses WebAssembly.`);
  }
  if (/document\.write\s*\(/.test(source) && file !== "popup/preview-loader.js") {
    fail(`${file} uses document.write outside the preview loader.`);
  }
  if (/<script[^>]+src\s*=\s*["']https?:/i.test(source)) {
    fail(`${file} injects a remote script.`);
  }
  if (/importScripts\s*\(\s*["']https?:/i.test(source)) {
    fail(`${file} calls importScripts with a remote URL.`);
  }
  if (/\bhttp:\/\//.test(source)) {
    fail(`${file} contains an insecure http:// URL.`);
  }
  for (const match of source.matchAll(/https:\/\/[a-z0-9.-]+(?::\d+)?/gi)) {
    const origin = match[0].toLowerCase();
    const allowed = remoteUrlAllow.some((prefix) => (origin + "/").startsWith(prefix));
    const previewDemo = isPreviewShim && (origin === "https://example.com");
    if (!allowed && !previewDemo) fail(`${file} references an unexpected remote origin: ${origin}`);
  }
}
const previewLoader = await readFile(path.join(root, "popup", "preview-loader.js"), "utf8");
if (!previewLoader.includes('<script src="preview-shim.js">')) {
  fail("preview-loader.js no longer loads the local preview shim as expected.");
}
const manifestText = await readFile(path.join(root, "manifest.json"), "utf8");
if (/\b(?:web_accessible_resources|externally_connectable)\b/.test(manifestText)) {
  fail("manifest.json should not expose web_accessible_resources or externally_connectable.");
}
ok("no remote code, eval, or insecure URLs in runtime files");

// ---------------------------------------------------------------------------
// Result
// ---------------------------------------------------------------------------

for (const note of notes) console.log(`  ok  ${note}`);
if (errors.length > 0) {
  console.error("");
  for (const error of errors) console.error(`  FAIL  ${error}`);
  console.error(`\n${errors.length} check(s) failed.`);
  process.exit(1);
}
console.log("\nAll TeleSave checks passed.");
