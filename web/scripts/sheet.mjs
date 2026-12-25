#!/usr/bin/env node
// Puts images side by side in one PNG, to compare screenshots at a glance. Needs no image library:
// Chromium draws the page.
//
//   node web/scripts/sheet.mjs <out.png> <image...> [--cols=3] [--width=1200] [--labels]
import { readFileSync } from "node:fs";
import { basename, extname, resolve } from "node:path";
import { chromium } from "playwright-core";
import { arg, chromePath } from "./lib.mjs";

const [out, ...images] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
if (!out || !images.length) {
  console.error("Usage: node web/scripts/sheet.mjs <out.png> <image...> [--cols=<all in one row>] [--width=1200] [--labels]");
  process.exit(2);
}
const cols = Number(arg("cols", images.length));
const width = Number(arg("width", 1200));
const type = { ".jpg": "jpeg", ".jpeg": "jpeg", ".webp": "webp", ".svg": "svg+xml" };
const escape = (s) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
const cells = images.map((file) => {
  const src = `data:image/${type[extname(file).toLowerCase()] ?? "png"};base64,${readFileSync(file).toString("base64")}`;
  return `<figure><img src="${src}">${arg("labels") ? `<figcaption>${escape(basename(file))}</figcaption>` : ""}</figure>`;
});
const browser = await chromium.launch({ executablePath: chromePath() });
try {
  const page = await browser.newPage({ viewport: { width, height: 100 } });
  await page.setContent(`<style>
    body { margin: 0; padding: 12px; background: #888; display: grid; grid-template-columns: repeat(${cols}, minmax(0, 1fr)); gap: 12px; align-items: start }
    figure { margin: 0 } img { width: 100%; display: block } figcaption { font: 14px sans-serif; color: #fff; padding: 4px 0; text-align: center; overflow-wrap: anywhere }
  </style>${cells.join("")}`);
  await page.waitForFunction(() => [...document.images].every((i) => i.complete));
  await page.screenshot({ path: out, fullPage: true });
} finally {
  await browser.close();
}
console.log(`${resolve(out)}: ${images.length} images, ${cols} per row`);
