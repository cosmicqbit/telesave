#!/usr/bin/env node
/*
 * Renders icons/icon.svg into the PNG sizes declared in manifest.json.
 * Requires the Playwright Chromium download (`npx playwright install chromium`).
 */
import { chromium } from "@playwright/test";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const svgPath = path.join(root, "icons", "icon.svg");
const svg = await readFile(svgPath, "utf8");
const sizes = [16, 32, 48, 128];

await mkdir(path.join(root, "icons"), { recursive: true });

const browser = await chromium.launch();
try {
  for (const size of sizes) {
    const page = await browser.newPage({
      viewport: { width: size, height: size },
      deviceScaleFactor: 1
    });
    const sizedSvg = svg.replace('width="128" height="128"', `width="${size}" height="${size}"`);
    await page.setContent(
      `<!doctype html><html><body style="margin:0;background:transparent;overflow:hidden">${sizedSvg}</body></html>`
    );
    await page.evaluate(() => {
      const svgEl = document.querySelector("svg");
      svgEl.style.display = "block";
    });
    const buffer = await page.screenshot({ omitBackground: true, type: "png" });
    const outPath = path.join(root, "icons", `icon-${size}.png`);
    await writeFile(outPath, buffer);
    console.log(`wrote ${path.relative(root, outPath)} (${buffer.length} bytes)`);
    await page.close();
  }
} finally {
  await browser.close();
}
