// Renders web/public/icons/icon.svg (and badge.svg) into the PNG icons the manifest,
// iOS and push notifications need.
//   node web/scripts/icons.mjs
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const dir = join(dirname(fileURLToPath(import.meta.url)), "..", "public", "icons");
const svg = readFileSync(join(dir, "icon.svg"), "utf8");
const badge = readFileSync(join(dir, "badge.svg"), "utf8");
const cache = join(homedir(), ".cache", "ms-playwright");
const executablePath =
  process.env.CHROME_PATH ??
  readdirSync(cache)
    .filter((d) => /^chromium-\d+$/.test(d))
    .sort()
    .reverse()
    .map((d) => join(cache, d, "chrome-linux64", "chrome"))
    .find(existsSync);

// "any" icons keep the rounded tile on a transparent canvas. Maskable and apple-touch
// icons are full-bleed squares with the artwork scaled into the 80 % safe zone.
const fullBleed = (scale) =>
  svg.replace(/<rect width="512" height="512" rx="112"/, '<rect width="512" height="512"').replace(
    /(<rect width="512" height="512"[^>]*\/>)([\s\S]*)<\/svg>/,
    `$1<g transform="translate(256 256) scale(${scale}) translate(-256 -256)">$2</g></svg>`,
  );
const targets = [
  { file: "icon-192.png", size: 192, svg },
  { file: "icon-512.png", size: 512, svg },
  { file: "maskable-192.png", size: 192, svg: fullBleed(0.8) },
  { file: "maskable-512.png", size: 512, svg: fullBleed(0.8) },
  { file: "apple-touch-icon.png", size: 180, svg: fullBleed(0.92) },
  // Notification badge (status bar): Android reads only its alpha, so it must be monochrome.
  { file: "badge-96.png", size: 96, svg: badge },
];

const browser = await chromium.launch({ executablePath });
for (const t of targets) {
  const page = await browser.newPage({ viewport: { width: t.size, height: t.size } });
  await page.setContent(
    `<style>html,body{margin:0;background:transparent}svg{display:block;width:${t.size}px;height:${t.size}px}</style>${t.svg}`,
  );
  await page.screenshot({ path: join(dir, t.file), omitBackground: true });
  await page.close();
  console.log(t.file);
}
await browser.close();
