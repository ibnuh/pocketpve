// Pull to refresh: touch drags in mobile emulation against the live server (reads only).
//
//   node --env-file=.env web/scripts/e2e-pull-refresh.mjs --base=http://localhost:5173
//
// Options: --out=shots/pull-refresh
//
// SAFETY: every non-GET request to /api/pve/ is answered here (403) and never leaves the
// browser, and console websockets are closed before they connect. The password comes from
// APP_PASSWORD in the environment and is never printed.
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";

const arg = (name, fallback) => {
  const hit = process.argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return fallback;
  return hit.includes("=") ? hit.slice(hit.indexOf("=") + 1) : true;
};
const BASE = arg("base", "http://localhost:5173");
const OUT = arg("out", "shots/pull-refresh");
mkdirSync(OUT, { recursive: true });

function chromePath() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const cache = join(homedir(), ".cache", "ms-playwright");
  const dirs = readdirSync(cache).filter((d) => /^chromium-\d+$/.test(d)).sort().reverse();
  for (const d of dirs) {
    const p = join(cache, d, "chrome-linux64", "chrome");
    if (existsSync(p)) return p;
  }
  throw new Error(`No Chromium in ${cache}; set CHROME_PATH`);
}

const problems = [];
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `: ${detail}` : ""}`);
  if (!ok) problems.push(name);
};

const browser = await chromium.launch({ executablePath: chromePath() });
let storage;

async function open(theme, path, extra = {}) {
  const context = await browser.newContext({
    viewport: { width: 412, height: 915 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    colorScheme: theme,
    ...extra,
    ...(storage ? { storageState: storage } : {}),
  });
  await context.addInitScript((t) => {
    try {
      localStorage.setItem("pp-theme", t);
    } catch {}
    // Every state the indicator goes through, and how each touchmove was handled.
    window.__states = [];
    window.__moves = [];
    new MutationObserver((list) => {
      for (const m of list) {
        const s = m.target.getAttribute?.("data-pull-state");
        if (s && window.__states.at(-1) !== s) window.__states.push(s);
      }
    }).observe(document, { subtree: true, attributes: true, attributeFilter: ["data-pull-state"] });
    window.addEventListener(
      "touchmove",
      (e) => setTimeout(() => window.__moves.push({ cancelable: e.cancelable, prevented: e.defaultPrevented })),
      { capture: true, passive: true },
    );
  }, theme);
  const page = await context.newPage();
  const mutations = [];
  await page.route("**/api/**", (route) => {
    const req = route.request();
    if (req.method() !== "GET" && !new URL(req.url()).pathname.startsWith("/api/auth/")) {
      mutations.push(`${req.method()} ${req.url()}`);
      return route.fulfill({ status: 403, contentType: "application/json", body: '{"message":"blocked by e2e-pull-refresh"}' });
    }
    return route.fallback();
  });
  await page.routeWebSocket(/\/api\/console\//, (ws) => ws.close());
  const requests = [];
  page.on("request", (r) => {
    const u = new URL(r.url());
    if (u.pathname.startsWith("/api/") && r.method() === "GET") requests.push({ t: Date.now(), path: u.pathname });
  });
  page.on("pageerror", (e) => problems.push(`pageerror ${e.message}`));
  if (!storage) {
    const pw = process.env.APP_PASSWORD;
    if (!pw) throw new Error("APP_PASSWORD missing: run with node --env-file=.env");
    await page.goto(`${BASE}/`);
    const field = page.locator("#password");
    const nav = page.getByRole("navigation", { name: "Main" });
    await field.or(nav).first().waitFor({ timeout: 15_000 });
    if (await field.isVisible()) {
      await field.fill(pw);
      await page.getByRole("button", { name: "Sign in", exact: true }).click();
    }
    await nav.waitFor({ timeout: 10_000 });
    storage = await context.storageState();
  }
  await page.goto(`${BASE}${path}`);
  await page.waitForLoadState("networkidle").catch(() => {});
  await page.waitForTimeout(800);
  const cdp = await context.newCDPSession(page);
  return { context, page, cdp, requests, mutations };
}

const frame = (ms = 16) => new Promise((r) => setTimeout(r, ms));
/** A one-finger drag in `steps` moves a frame apart; `hold` runs before the finger lifts. */
async function drag(cdp, from, to, { steps = 24, hold } = {}) {
  const pt = (x, y) => ({ touchPoints: [{ x, y, id: 1, radiusX: 4, radiusY: 4, force: 1 }] });
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", ...pt(from.x, from.y) });
  for (let i = 1; i <= steps; i++) {
    await frame();
    const x = from.x + ((to.x - from.x) * i) / steps;
    const y = from.y + ((to.y - from.y) * i) / steps;
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", ...pt(x, y) });
  }
  await frame(60);
  await hold?.();
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
}
const states = (page) => page.evaluate(() => window.__states.slice());
const resetLog = (page) => page.evaluate(() => ((window.__states = []), (window.__moves = [])));
const burst = (requests, since, ms = 600) => requests.filter((r) => r.t >= since && r.t < since + ms);

// 1. Pull past the threshold on Home: refetches, no reload. Screenshots in both themes.
for (const theme of ["dark", "light"]) {
  const { context, page, cdp, requests, mutations } = await open(theme, "/");
  await page.evaluate(() => (window.__noReload = 1));
  await page.waitForTimeout(1500);
  const quiet = burst(requests, Date.now() - 600).length;
  await resetLog(page);
  let released = 0;
  await drag(cdp, { x: 206, y: 220 }, { x: 210, y: 400 }, {
    hold: async () => {
      check(`${theme}: armed before release`, (await states(page)).includes("armed"), (await states(page)).join(">"));
      await page.screenshot({ path: `${OUT}/pull-${theme}.png` });
    },
  });
  released = Date.now();
  await page.waitForTimeout(120);
  await page.screenshot({ path: `${OUT}/refreshing-${theme}.png` });
  check(`${theme}: refreshing after release`, (await page.locator("[data-pull-state]").getAttribute("data-pull-state")) === "refreshing");
  await page.waitForFunction(() => document.querySelector("[data-pull-state]")?.getAttribute("data-pull-state") === "idle", null, { timeout: 10_000 });
  const spun = Date.now() - released;
  const hit = burst(requests, released);
  const paths = [...new Set(hit.map((r) => r.path))];
  check(`${theme}: active queries refetched`, hit.length >= 3 && hit.length > quiet, `${hit.length} GETs in 600 ms after release (${quiet} in a quiet 600 ms): ${paths.join(", ")}`);
  check(`${theme}: spinner held >= 400 ms`, spun >= 400, `${spun} ms`);
  check(`${theme}: no page reload`, (await page.evaluate(() => window.__noReload)) === 1);
  const moves = await page.evaluate(() => window.__moves);
  const claimed = moves.filter((m) => m.prevented).length;
  check(`${theme}: pull moves were cancelable and claimed`, claimed === moves.length && moves.every((m) => m.cancelable), `${claimed}/${moves.length} prevented`);
  check(`${theme}: no mutations`, mutations.length === 0, mutations.join(", "));
  await context.close();
}

// 1b. Reduced motion: the pill appears in place (no rubber band) and still refreshes.
{
  const { context, page, cdp, requests } = await open("dark", "/", { reducedMotion: "reduce" });
  await page.waitForTimeout(1200);
  await resetLog(page);
  const pill = page.locator("[data-pull-state]");
  const pos = () => pill.evaluate((el) => el.getBoundingClientRect().top);
  const pt = (y) => ({ touchPoints: [{ x: 206, y, id: 1 }] });
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", ...pt(220) });
  const tops = [];
  for (let i = 1; i <= 24; i++) {
    await frame();
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", ...pt(220 + i * 8) });
    if (i === 8 || i === 24) tops.push(await pos());
  }
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  const released = Date.now();
  await page.waitForTimeout(120);
  await page.screenshot({ path: `${OUT}/refreshing-reduced-dark.png` });
  check("reduced motion: pill does not follow the finger", tops[0] === tops[1], `top ${tops.join(" -> ")}`);
  check("reduced motion: refreshes", (await states(page)).includes("refreshing") && burst(requests, released).length >= 3);
  await context.close();
}

// 2. Short pull: springs back, nothing refetched.
{
  const { context, page, cdp, requests } = await open("dark", "/");
  await page.waitForTimeout(1500);
  await resetLog(page);
  await drag(cdp, { x: 206, y: 220 }, { x: 206, y: 270 }, { steps: 10 });
  const t = Date.now();
  await page.waitForTimeout(600);
  const s = await states(page);
  check("short pull: never refreshing", s.includes("pulling") && !s.includes("refreshing"), s.join(">"));
  check("short pull: no refetch burst", burst(requests, t).length <= 2, `${burst(requests, t).length} GETs`);
  await context.close();
}

// 3. Scrolled down: a normal scroll, no pull. 4. Sheet open: nothing.
{
  const { context, page, cdp } = await open("dark", "/guests");
  const max = await page.evaluate(() => document.documentElement.scrollHeight - innerHeight);
  await page.evaluate(() => window.scrollTo(0, 300));
  await page.waitForTimeout(200);
  const before = await page.evaluate(() => scrollY);
  await resetLog(page);
  await drag(cdp, { x: 206, y: 300 }, { x: 206, y: 450 }, { steps: 15 });
  await page.waitForTimeout(400);
  const after = await page.evaluate(() => scrollY);
  check("scrolled down: page scrolls instead", (await states(page)).length === 0 && after < before, `scrollY ${before} -> ${after} (max ${max})`);

  await page.evaluate(() => window.scrollTo(0, 0));
  await page.getByRole("button", { name: /^Actions for / }).first().click();
  await page.locator("[data-sheet-panel]").waitFor();
  await page.waitForTimeout(300);
  await resetLog(page);
  await drag(cdp, { x: 206, y: 120 }, { x: 206, y: 330 }); // on the scrim
  const box = await page.locator("[data-sheet-panel]").boundingBox();
  await drag(cdp, { x: 206, y: box.y + box.height / 2 }, { x: 206, y: box.y + box.height / 2 + 160 }); // in the sheet
  await page.waitForTimeout(300);
  check("sheet open: no pull", (await states(page)).length === 0, (await states(page)).join(">"));
  await context.close();
}

// 5. Horizontal swipe on the tab strip of a guest: nothing.
{
  const { context, page, cdp } = await open("dark", "/guests");
  const path = await page.evaluate(async () => {
    const list = await (await fetch("/api/pve/cluster/resources")).json();
    const g = list.find((r) => r.type === "lxc" || r.type === "qemu");
    return g ? `/guests/${g.type}/${g.vmid}` : null;
  });
  await page.goto(`${BASE}${path}`);
  await page.waitForLoadState("networkidle").catch(() => {});
  const strip = await page.getByRole("tablist").first().boundingBox();
  await resetLog(page);
  const y = strip.y + strip.height / 2;
  await drag(cdp, { x: 380, y }, { x: 140, y: y + 8 });
  await page.waitForTimeout(300);
  const left = await page.getByRole("tablist").first().evaluate((el) => el.scrollLeft);
  check("tab strip swipe: no pull", (await states(page)).length === 0, `strip scrollLeft ${left}`);
  // ...while a vertical pull on the same screen works.
  await drag(cdp, { x: 206, y: y + 120 }, { x: 206, y: y + 320 });
  check("guest screen: vertical pull refreshes", (await states(page)).includes("refreshing"));
  await context.close();
}

// 6. Console (fill page): nothing.
{
  const { context, page, cdp, requests } = await open("dark", "/console/node");
  // The console draws its own fixed frame (or a `fill` Page for its problems).
  await page.locator('[data-testid="console-frame"], [data-page-fill]').first().waitFor();
  check("console: full-height screen", true);
  await resetLog(page);
  await drag(cdp, { x: 206, y: 200 }, { x: 206, y: 420 });
  const t = Date.now();
  await page.waitForTimeout(500);
  check("console: no pull", (await states(page)).length === 0 && burst(requests, t).length <= 2, (await states(page)).join(">"));
  await context.close();
}

await browser.close();
console.log(problems.length ? `\n${problems.length} problem(s):\n- ${problems.join("\n- ")}` : "\nAll checks passed.");
process.exit(problems.length ? 1 : 0);
