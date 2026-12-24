// Checks the built site. Serve it first, then run from the repository root:
//
//   python3 -m http.server 8620 -d site &
//   node site/scripts/check.mjs [--base=http://localhost:8620/] [--shots=shots/site] [--no-shots]
//
// 1. Static: every relative link, image and anchor resolves; no duplicate ids; every
//    <img> has width, height and alt.
// 2. Browser: no console errors, no request leaves the origin, no horizontal overflow
//    from 360 px up, tabs / copy buttons / theme toggle work, page works without JS,
//    transfer size of the first view, screenshots in both themes.
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { arg } from "../../web/scripts/lib.mjs";

const SITE = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BASE = String(arg("base", "http://localhost:8620/")).replace(/\/?$/, "/");
const SHOTS = resolve(arg("shots", join(SITE, "..", "shots", "site")));
const NO_SHOTS = !!arg("no-shots", false);
const PAGES = ["index.html", "install/index.html", "404.html"];
const problems = [];
const note = (m) => console.log(m);

// ---------- 1. static ----------
const ids = {};
for (const rel of PAGES) {
  const html = readFileSync(join(SITE, rel), "utf8").replace(/<!--[\s\S]*?-->/g, "");
  ids[rel] = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
  const seen = new Set();
  for (const id of ids[rel]) {
    if (seen.has(id)) problems.push(`${rel}: duplicate id "${id}"`);
    seen.add(id);
  }
  for (const m of html.matchAll(/<img\b[^>]*>/g)) {
    for (const attr of ["width", "height", "alt"]) if (!new RegExp(`\\s${attr}=`).test(m[0])) problems.push(`${rel}: <img> without ${attr}: ${m[0].slice(0, 80)}`);
  }
}
let refs = 0;
for (const rel of PAGES) {
  const html = readFileSync(join(SITE, rel), "utf8").replace(/<!--[\s\S]*?-->/g, "").replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, (s) => s.match(/<script\b[^>]*>/)[0]);
  const urls = [...html.matchAll(/\s(?:href|src)="([^"]*)"/g)].map((m) => m[1]);
  // srcset: "a.webp 390w, b.webp 780w"
  for (const m of html.matchAll(/\ssrcset="([^"]*)"/g)) urls.push(...m[1].split(",").map((c) => c.trim().split(/\s+/)[0]));
  for (const url of urls) {
    refs++;
    if (/^(https?:|mailto:|data:)/.test(url)) {
      if (/^http:/.test(url)) problems.push(`${rel}: insecure link ${url}`);
      continue;
    }
    if (url.startsWith("/")) problems.push(`${rel}: root-absolute URL breaks under a sub-path: ${url}`);
    const [path, hash] = url.split("#");
    let target = rel;
    if (path) {
      target = join(dirname(rel), path);
      if (existsSync(join(SITE, target)) && statSync(join(SITE, target)).isDirectory()) target = join(target, "index.html");
      if (!existsSync(join(SITE, target))) {
        problems.push(`${rel}: broken link ${url}`);
        continue;
      }
    }
    if (hash && target.endsWith(".html") && !ids[target.replace(/^\.\//, "")]?.includes(hash)) problems.push(`${rel}: anchor #${hash} not found in ${target}`);
  }
}
note(`static: ${PAGES.length} pages, ${refs} references checked`);

// Files on disk that no page references (so nothing stale ships).
const all = readFileSync(join(SITE, "index.html"), "utf8") + readFileSync(join(SITE, "install/index.html"), "utf8");
for (const f of readdirSync(join(SITE, "assets", "screens"))) if (!all.includes(`assets/screens/${f}`)) note(`  note: assets/screens/${f} is not referenced by any page`);

// ---------- 2. browser ----------
function chromePath() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const cache = join(homedir(), ".cache", "ms-playwright");
  const d = readdirSync(cache).filter((x) => /^chromium-\d+$/.test(x)).sort().reverse()[0];
  return join(cache, d, "chrome-linux64", "chrome");
}
const browser = await chromium.launch({ executablePath: chromePath() });
if (!NO_SHOTS) mkdirSync(SHOTS, { recursive: true });
const origin = new URL(BASE).origin;

async function open(path, { width, height, theme, js = true, tag }) {
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1, colorScheme: theme, javaScriptEnabled: js, permissions: ["clipboard-read", "clipboard-write"] });
  const page = await context.newPage();
  const sizes = [];
  page.on("console", (m) => m.type() === "error" && problems.push(`${tag}: console error: ${m.text()}`));
  page.on("pageerror", (e) => problems.push(`${tag}: page error: ${e.message}`));
  page.on("request", (r) => {
    const u = r.url();
    if (!u.startsWith(origin) && !u.startsWith("data:")) problems.push(`${tag}: external request ${u}`);
  });
  page.on("response", async (r) => {
    if (r.status() >= 400) problems.push(`${tag}: HTTP ${r.status()} ${r.url()}`);
    const body = await r.body().catch(() => null);
    if (body) sizes.push({ url: r.url().replace(BASE, ""), bytes: body.length });
  });
  await page.goto(BASE + path, { waitUntil: "load" });
  await page.waitForTimeout(400);
  return { context, page, sizes };
}
const overflow = (page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
const kb = (n) => `${(n / 1024).toFixed(0)} KB`;

// Layout, screenshots and weight.
const VIEWS = [
  { width: 360, height: 780 },
  { width: 390, height: 844 },
  { width: 768, height: 1024 },
  { width: 1440, height: 900 },
];
const views = ["", "install/"].flatMap((path) => VIEWS.flatMap((view) => ["dark", "light"].map((theme) => ({ path, view, theme }))));
// Several at a time: each has its own browser context, and none of them measures time.
await Promise.all(Array.from({ length: 5 }, async () => {
  for (let v = views.shift(); v; v = views.shift()) await checkView(v);
}));
async function checkView({ path, view, theme }) {
  const tag = `${path || "index"} ${view.width} ${theme}`;
  const { context, page, sizes } = await open(path, { ...view, theme, tag });
  const first = sizes.reduce((a, s) => a + s.bytes, 0);
  const o = await overflow(page);
  if (o > 0) {
    const culprit = await page.evaluate(() => {
      const w = document.documentElement.clientWidth;
      const el = [...document.querySelectorAll("body *")].find((e) => e.getBoundingClientRect().right > w + 1 && !e.closest(".rail, pre, .table, .hero-phones, .keybar"));
      return el ? `${el.tagName}.${el.className}` : "?";
    });
    problems.push(`${tag}: horizontal overflow of ${o}px (${culprit})`);
  }
  if (theme === "dark" && (view.width === 390 || view.width === 1440)) {
    note(`weight ${tag}: first view ${kb(first)} in ${sizes.length} requests`);
    if (view.width === 390 && !path) for (const x of sizes) note(`    ${kb(x.bytes).padStart(7)}  ${x.url || "index.html"}`);
    if (first > 300 * 1024) problems.push(`${tag}: first view is ${kb(first)}, over the 300 KB budget`);
    const wrong = sizes.filter((s) => /-light\.webp$/.test(s.url));
    if (wrong.length) problems.push(`${tag}: light screenshots fetched in dark mode: ${wrong.map((s) => s.url).join(", ")}`);
  }
  if (!NO_SHOTS) {
    const name = `${path ? "install" : "index"}-${view.width}-${theme}`;
    await page.screenshot({ path: join(SHOTS, `${name}-top.png`) });
    // Scroll through once so lazy images are loaded for the full-page shot.
    await page.evaluate(async () => {
      for (let y = 0; y < document.body.scrollHeight; y += 400) {
        window.scrollTo({ top: y, behavior: "instant" });
        await new Promise((r) => setTimeout(r, 120));
      }
      for (const rail of document.querySelectorAll(".rail")) {
        for (let x = 0; x < rail.scrollWidth; x += 300) {
          rail.scrollLeft = x;
          await new Promise((r) => setTimeout(r, 120));
        }
        rail.scrollLeft = 0;
      }
      window.scrollTo({ top: 0, behavior: "instant" });
    });
    await page.waitForLoadState("networkidle").catch(() => {});
    await page.waitForTimeout(300);
    const broken = await page.evaluate(() => [...document.images].filter((i) => i.complete && !i.naturalWidth).map((i) => i.currentSrc || i.src));
    for (const b of broken) problems.push(`${tag}: image did not load: ${b}`);
    await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: true });
    if (theme === "dark" && view.width === 390) {
      const total = sizes.reduce((a, s) => a + s.bytes, 0);
      note(`weight ${tag}: whole page after scrolling ${kb(total)} in ${sizes.length} requests`);
    }
  }
  await context.close();
}

// Interactions (index, phone size).
{
  const tag = "interactions";
  const { context, page } = await open("", { width: 390, height: 844, theme: "dark", tag });
  const tabs = page.getByRole("tab");
  if ((await tabs.count()) !== 3) problems.push(`${tag}: expected 3 install tabs, found ${await tabs.count()}`);
  const visiblePanels = () => page.locator("[data-tabs] .panel:visible").count();
  if ((await visiblePanels()) !== 1) problems.push(`${tag}: expected one visible panel at start`);
  for (const [label, needle] of [["Install script", "install.sh"], ["Manual", "git clone"], ["Docker", "docker compose up -d"]]) {
    await page.getByRole("tab", { name: label }).click();
    const panel = page.locator("[data-tabs] .panel:visible");
    if ((await panel.count()) !== 1 || !(await panel.innerText()).includes(needle)) problems.push(`${tag}: tab "${label}" did not show its panel`);
    await panel.getByRole("button", { name: "Copy command" }).click();
    const clip = await page.evaluate(() => navigator.clipboard.readText());
    if (!clip.includes(needle) || /^\s*#/m.test(clip)) problems.push(`${tag}: copy in "${label}" gave: ${JSON.stringify(clip)}`);
    else note(`copy ${label}: ${JSON.stringify(clip.length > 90 ? clip.slice(0, 90) + "…" : clip)}`);
  }
  await page.getByRole("tab", { name: "Docker" }).focus();
  await page.keyboard.press("ArrowRight");
  if ((await page.getByRole("tab", { name: "Install script" }).getAttribute("aria-selected")) !== "true") problems.push(`${tag}: arrow keys do not move between tabs`);
  // One-command copy button.
  await page.locator("#install .method .copy").first().click();
  const oneLine = await page.evaluate(() => navigator.clipboard.readText());
  if (!/^bash -c "\$\(curl -fsSL https:\/\/raw\.githubusercontent\.com\/ibnuh\/pocketpve\/main\/scripts\/pve-install\.sh\)"$/.test(oneLine)) problems.push(`${tag}: install command copy gave ${JSON.stringify(oneLine)}`);
  if ((await page.locator("#install .method .copy").first().innerText()).trim() !== "Copied") problems.push(`${tag}: copy button gives no feedback`);
  // Theme toggle: page and screenshots switch, and the choice survives a reload.
  const state = () => page.evaluate(() => ({ theme: document.documentElement.dataset.theme, bg: getComputedStyle(document.body).backgroundColor, shot: document.querySelector(".hero-phones img").currentSrc.split("/").pop() }));
  const before = await state();
  await page.locator(".theme-toggle").click();
  await page.waitForTimeout(500);
  const after = await state();
  if (after.theme !== "light" || after.bg === before.bg || !/-light\.webp$/.test(after.shot)) problems.push(`${tag}: theme toggle failed: ${JSON.stringify({ before, after })}`);
  await page.reload({ waitUntil: "load" });
  await page.waitForTimeout(400);
  const reloaded = await state();
  if (reloaded.theme !== "light" || !/-light\.webp$/.test(reloaded.shot)) problems.push(`${tag}: theme did not persist: ${JSON.stringify(reloaded)}`);
  note(`theme toggle: ${before.shot} -> ${after.shot}, persisted=${reloaded.theme === "light"}`);
  // Rail buttons scroll the gallery.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.locator(".rail").scrollIntoViewIfNeeded();
  const x0 = await page.locator(".rail").evaluate((e) => e.scrollLeft);
  await page.locator('[data-rail="1"]').click();
  await page.waitForTimeout(900);
  const x1 = await page.locator(".rail").evaluate((e) => e.scrollLeft);
  if (!(x1 > x0)) problems.push(`${tag}: gallery "next" did not scroll (${x0} -> ${x1})`);
  // FAQ opens.
  await page.locator(".faq summary").first().click();
  if (!(await page.locator(".faq details").first().evaluate((d) => d.open))) problems.push(`${tag}: FAQ item did not open`);
  await context.close();
}

// Without JavaScript: all three install methods readable, no toggle, nothing hidden.
{
  const tag = "no-js";
  const { context, page } = await open("", { width: 390, height: 844, theme: "light", js: false, tag });
  if ((await page.locator("[data-tabs] .panel:visible").count()) !== 3) problems.push(`${tag}: install panels are not all visible`);
  if ((await page.locator("[data-tabs] .panel h5:visible").count()) !== 3) problems.push(`${tag}: panel headings are hidden`);
  if (await page.locator(".theme-toggle:visible").count()) problems.push(`${tag}: theme toggle shows without JS`);
  if (await page.locator(".rail-nav:visible").count()) problems.push(`${tag}: rail buttons show without JS`);
  const shot = await page.evaluate(() => document.querySelector(".hero-phones img").currentSrc.split("/").pop());
  if (!/-light\.webp$/.test(shot)) problems.push(`${tag}: light scheme did not pick light screenshots (${shot})`);
  if ((await overflow(page)) > 0) problems.push(`${tag}: horizontal overflow`);
  if (!NO_SHOTS) await page.screenshot({ path: join(SHOTS, "index-390-light-nojs.png"), fullPage: true });
  await context.close();
}

// 404 page, as GitHub Pages serves it: at a nested path that does not exist.
{
  const tag = "404";
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, colorScheme: "dark" });
  const page = await context.newPage();
  const html = readFileSync(join(SITE, "404.html"), "utf8");
  await page.route("**/*", (r) => r.fulfill({ status: 404, contentType: "text/html", body: html }));
  page.on("pageerror", (e) => problems.push(`${tag}: ${e.message}`));
  for (const [url, want] of [["https://ibnuh.github.io/pocketpve/some/deep/missing/", "/pocketpve/"], ["https://pocketpve.example/some/deep/missing/", "/"]]) {
    await page.goto(url);
    const home = await page.locator("#home").evaluate((a) => new URL(a.href).pathname);
    const guide = await page.locator("#guide").evaluate((a) => new URL(a.href).pathname);
    if (home !== want || guide !== `${want}install/`) problems.push(`${tag}: at ${url} links go to ${home} and ${guide}`);
  }
  if (!NO_SHOTS) await page.screenshot({ path: join(SHOTS, "404-390-dark.png") });
  await context.close();
}

await browser.close();
if (problems.length) {
  console.log("\nPROBLEMS");
  for (const p of [...new Set(problems)]) console.log(` - ${p}`);
  process.exitCode = 1;
} else console.log("\nall checks passed");
