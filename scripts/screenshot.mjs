#!/usr/bin/env node
/*
 * Renders README / documentation screenshots from the popup preview shim.
 * Usage: npm run screenshot
 */
import { chromium } from "@playwright/test";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const popupUrl = pathToFileURL(path.join(root, "popup", "popup.html")).href;
const outDir = path.join(root, "docs");
await mkdir(outDir, { recursive: true });

const shots = [
  { query: "?preview=1", file: "screenshot-popup.png" },
  { query: "?preview=1&jobs=1", file: "screenshot-downloads.png" }
];

async function capturePopupApp(browser) {
  const context = await browser.newContext({
    viewport: { width: 404, height: 640 },
    deviceScaleFactor: 2
  });
  try {
    const page = await context.newPage();
    await page.goto(popupUrl + "?preview=1", { waitUntil: "load" });
    await page.waitForFunction(() => document.getElementById("connectionIndicator")?.dataset.state === "connected");
    await page.waitForTimeout(250);
    await page.addStyleTag({ content: "html, body { background: transparent !important; }" });
    return await page.locator("#app").screenshot({ type: "png", omitBackground: true });
  } finally {
    await context.close();
  }
}

async function writeHeader(browser) {
  const popupPng = await capturePopupApp(browser);
  const iconSvg = await readFile(path.join(root, "icons", "icon.svg"), "utf8");
  // Render the 1280x400 layout at 2x so the README header stays crisp on
  // retina and high-DPI displays.
  const page = await browser.newPage({
    viewport: { width: 1280, height: 400 },
    deviceScaleFactor: 2
  });
  try {
    const dataUrl = "data:image/png;base64," + popupPng.toString("base64");
    await page.setContent(`<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <style>
      * { box-sizing: border-box; }
      html, body {
        margin: 0;
        width: 1280px;
        height: 400px;
        overflow: hidden;
      }
      body {
        display: flex;
        align-items: center;
        gap: 42px;
        padding: 0 64px;
        font-family: -apple-system, BlinkMacSystemFont, "SF Pro Display", "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
        color: #101828;
        background:
          radial-gradient(52% 120% at 94% 12%, rgba(42, 149, 242, 0.22) 0%, rgba(42, 149, 242, 0) 70%),
          radial-gradient(44% 100% at 4% 100%, rgba(116, 190, 255, 0.26) 0%, rgba(116, 190, 255, 0) 72%),
          linear-gradient(135deg, #f8fbff 0%, #eaf3fd 54%, #dcebfa 100%);
      }
      .copy { flex: 1 1 auto; min-width: 0; }
      .brand { display: flex; align-items: center; gap: 17px; }
      .brand svg {
        width: 76px;
        height: 76px;
        flex: 0 0 76px;
        filter: drop-shadow(0 12px 20px rgba(22, 135, 238, 0.26));
      }
      h1 {
        margin: 0;
        font-size: 58px;
        font-weight: 750;
        letter-spacing: -0.045em;
        line-height: 1;
      }
      .tagline {
        margin: 19px 0 0;
        max-width: 640px;
        font-size: 21px;
        line-height: 1.35;
        color: #475467;
        letter-spacing: -0.015em;
      }
      .chips {
        display: flex;
        flex-wrap: wrap;
        gap: 10px;
        margin-top: 25px;
      }
      .chip {
        padding: 8px 14px;
        border: 1px solid rgba(207, 222, 240, 0.95);
        border-radius: 999px;
        background: rgba(255, 255, 255, 0.76);
        color: #344054;
        font-size: 14px;
        font-weight: 600;
        line-height: 1;
        box-shadow: 0 2px 5px rgba(16, 40, 72, 0.05);
      }
      .preview {
        position: relative;
        flex: 0 0 410px;
        height: 100%;
        display: flex;
        align-items: center;
        justify-content: center;
      }
      .preview::before {
        content: "";
        position: absolute;
        width: 340px;
        height: 340px;
        border-radius: 50%;
        background: radial-gradient(circle, rgba(42, 149, 242, 0.24) 0%, rgba(42, 149, 242, 0) 68%);
      }
      .preview img {
        position: relative;
        display: block;
        width: 334px;
        height: auto;
        border-radius: 23px;
        transform: rotate(-1.4deg);
        filter: drop-shadow(0 22px 32px rgba(21, 66, 120, 0.2));
      }
    </style>
  </head>
  <body>
    <div class="copy">
      <div class="brand">
        ${iconSvg.replace('width="128" height="128"', 'width="76" height="76"')}
        <h1>TeleSave</h1>
      </div>
      <p class="tagline">Save photos, videos, and restricted media from Telegram Web.</p>
      <div class="chips">
        <span class="chip">Chrome MV3</span>
        <span class="chip">Original bytes</span>
        <span class="chip">Local only</span>
        <span class="chip">MIT licensed</span>
      </div>
    </div>
    <div class="preview">
      <img src="${dataUrl}" alt="" />
    </div>
  </body>
</html>`);
    const out = path.join(outDir, "header.png");
    await page.screenshot({ path: out, type: "png" });
    console.log(`wrote ${path.relative(root, out)}`);
  } finally {
    await page.close();
  }
}

const browser = await chromium.launch();
try {
  for (const shot of shots) {
    const context = await browser.newContext({
      viewport: { width: 404, height: 640 },
      deviceScaleFactor: 2
    });
    const page = await context.newPage();
    await page.goto(popupUrl + shot.query, { waitUntil: "load" });
    await page.waitForFunction(() => document.getElementById("connectionIndicator")?.dataset.state === "connected");
    await page.waitForTimeout(250);
    const out = path.join(outDir, shot.file);
    await page.screenshot({ path: out, fullPage: true });
    console.log(`wrote ${path.relative(root, out)}`);
    await context.close();
  }
  await writeHeader(browser);
} finally {
  await browser.close();
}
