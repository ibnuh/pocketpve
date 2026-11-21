// Renders the README hero (three phones on a soft brand background) from the landing
// page screenshots in site/assets/screens. Re-run after `site/scripts/capture.mjs`
// changes those screenshots:
//
//   node web/scripts/readme-hero.mjs        (from the repository root; no server needed)
//
// Template: web/scripts/readme-hero.html. Output: docs/assets/readme/hero-dark.webp and
// hero-light.webp, encoded with Chromium's own WebP encoder (no image tools needed).
// Set CHROME_PATH to use a Chromium other than the newest one Playwright has cached.
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "playwright-core";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..", "..");
const OUT = join(ROOT, "docs", "assets", "readme");
const TEMPLATE = pathToFileURL(join(HERE, "readme-hero.html")).href;
const WIDTH = 1280;
const HEIGHT = 620;
const SCALE = 1.5; // 1920x930: sharp on a 2x screen at GitHub's ~880 px column
const QUALITY = 0.8;

const cache = join(homedir(), ".cache", "ms-playwright");
const executablePath =
  process.env.CHROME_PATH ??
  (existsSync(cache)
    ? readdirSync(cache)
        .filter((d) => /^chromium-\d+$/.test(d))
        .sort()
        .reverse()
        .map((d) => join(cache, d, "chrome-linux64", "chrome"))
        .find(existsSync)
    : undefined);

mkdirSync(OUT, { recursive: true });
const browser = await chromium.launch({ executablePath });
try {
  for (const theme of ["dark", "light"]) {
    const page = await browser.newPage({ viewport: { width: WIDTH, height: HEIGHT }, deviceScaleFactor: SCALE });
    await page.goto(`${TEMPLATE}?theme=${theme}`);
    await page.evaluate(() => Promise.all([...document.images].map((img) => img.decode())));
    const png = await page.screenshot({ omitBackground: true });
    const webp = await page.evaluate(
      async ({ b64, q }) => {
        const img = new Image();
        img.src = `data:image/png;base64,${b64}`;
        await img.decode();
        const c = document.createElement("canvas");
        c.width = img.naturalWidth;
        c.height = img.naturalHeight;
        c.getContext("2d").drawImage(img, 0, 0);
        return c.toDataURL("image/webp", q);
      },
      { b64: png.toString("base64"), q: QUALITY },
    );
    const buf = Buffer.from(webp.slice(webp.indexOf(",") + 1), "base64");
    const file = join(OUT, `hero-${theme}.webp`);
    writeFileSync(file, buf);
    console.log(`${file.slice(ROOT.length + 1)}: ${(buf.length / 1024).toFixed(0)} KB`);
    await page.close();
  }
} finally {
  await browser.close();
}
