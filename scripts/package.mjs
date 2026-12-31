#!/usr/bin/env node
/*
 * Builds the Chrome Web Store / Load unpacked archive in dist/.
 *
 * Only runtime files are included: manifest, extension folders, icons and
 * legal files. Tests, build scripts, docs, node_modules and local screenshots
 * stay out of the package.
 */
import { readFile, writeFile, mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import AdmZip from "adm-zip";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(await readFile(path.join(root, "manifest.json"), "utf8"));

const entries = [
  "manifest.json",
  "background/service-worker.js",
  "content/content.js",
  "content/page-bridge.js",
  "offscreen/offscreen.html",
  "offscreen/offscreen.js",
  "popup/popup.html",
  "popup/popup.css",
  "popup/popup.js",
  "popup/preview-loader.js",
  "popup/preview-shim.js",
  "shared/media-utils.js",
  "icons/icon.svg",
  "icons/icon-16.png",
  "icons/icon-32.png",
  "icons/icon-48.png",
  "icons/icon-128.png",
  "README.md",
  "LICENSE"
];

const zip = new AdmZip();
for (const entry of entries) {
  try {
    zip.addLocalFile(path.join(root, entry), path.posix.dirname(entry) === "." ? "" : path.posix.dirname(entry));
  } catch (error) {
    console.error(`Missing runtime file: ${entry}`);
    process.exit(1);
  }
}

// Guard against accidentally packaging anything that is not part of the
// shipping extension.
for (const zipEntry of zip.getEntries()) {
  if (/^(?:node_modules|tests|scripts|docs|dist|\.git)\//.test(zipEntry.entryName)) {
    console.error(`Refusing to package non-runtime path: ${zipEntry.entryName}`);
    process.exit(1);
  }
}

const outDir = path.join(root, "dist");
await mkdir(outDir, { recursive: true });
const outFile = path.join(outDir, `telesave-v${manifest.version}.zip`);
await rm(outFile, { force: true });
zip.writeZip(outFile);
const buffer = await readFile(outFile);
console.log(`wrote ${path.relative(root, outFile)} (${(buffer.length / 1024).toFixed(1)} KB, ${zip.getEntries().length} files)`);
