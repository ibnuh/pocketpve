// Screenshots of Home, Guest detail (summary and metrics charts) and Settings in every colour theme, both modes.
//
//   node --env-file=.env web/scripts/shots-themes.mjs --base=http://localhost:5173
//
// Options: --out=shots/themes  --only=<substring of shot name>  --palettes=default,midnight
//
// SAFETY: read-only. Every non-GET request to /api/ other than auth is answered here
// with 403 and never reaches the server
// (same rail as shots.mjs; alerts/push/status, a read, is let through).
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
const OUT = arg("out", "shots/themes");
const ONLY = arg("only", "");
mkdirSync(OUT, { recursive: true });

// [palette, mode] pairs; single-mode palettes appear once.
const ALL = [
  ["default", "dark"], ["default", "light"],
  ["midnight", "dark"], ["paper", "light"],
  ["contrast", "dark"], ["contrast", "light"],
  ["arctic", "dark"], ["arctic", "light"],
  ["solar", "dark"], ["solar", "light"],
  ["retro", "dark"], ["retro", "light"],
  ["pastel", "dark"], ["pastel", "light"],
  ["forest", "dark"], ["forest", "light"],
];
const only = arg("palettes", "");
const VARIANTS = only ? ALL.filter(([p]) => only.split(",").includes(p)) : ALL;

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

async function rail(page, blocked) {
  await page.route("**/api/**", (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname.replace(/^\/api\//, "");
    // alerts/push/status only reads this device's push state (POST because it sends the endpoint).
    if (req.method() !== "GET" && !path.startsWith("auth/") && path !== "alerts/push/status") {
      blocked.push(`${req.method()} ${path}`);
      return route.fulfill({ status: 403, contentType: "application/json", body: '{"message":"blocked by shots-themes.mjs"}' });
    }
    return route.fallback();
  });
}

async function settle(page, ms = 700) {
  await page.waitForLoadState("networkidle").catch(() => {});
  await page.waitForTimeout(ms);
}

const browser = await chromium.launch({ executablePath: chromePath() });
const problems = [];
const blocked = [];
try {
  // Sign in once and reuse the session cookie.
  const pw = process.env.APP_PASSWORD;
  if (!pw) throw new Error("APP_PASSWORD missing: run with node --env-file=.env");
  const loginCtx = await browser.newContext();
  const lp = await loginCtx.newPage();
  await rail(lp, blocked);
  await lp.goto(`${BASE}/`);
  const field = lp.locator("#password");
  const nav = lp.getByRole("navigation", { name: "Main" });
  await field.or(nav).first().waitFor({ timeout: 15_000 });
  if (await field.isVisible()) {
    await field.fill(pw);
    await lp.getByRole("button", { name: "Sign in" }).click();
  }
  await nav.waitFor({ timeout: 10_000 });
  const guestPath = await lp.evaluate(async () => {
    const list = await (await fetch("/api/pve/cluster/resources")).json();
    const hit = list.find((r) => (r.type === "lxc" || r.type === "qemu") && r.status === "running");
    return hit ? `/guests/${hit.type}/${hit.vmid}` : "/guests";
  });
  const storage = await loginCtx.storageState();
  await loginCtx.close();

  async function shoot(name, path, prefs, { width = 390, full = false, act } = {}) {
    if (ONLY && !name.includes(ONLY)) return;
    const context = await browser.newContext({
      viewport: { width, height: 844 },
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true,
      colorScheme: prefs["pp-theme"] === "light" ? "light" : "dark",
      storageState: storage,
    });
    await context.addInitScript((p) => {
      try {
        for (const [k, v] of Object.entries(p)) localStorage.setItem(k, v);
      } catch {}
    }, prefs);
    const page = await context.newPage();
    page.on("pageerror", (e) => problems.push(`${name}: pageerror ${e.message}`));
    page.on("console", (m) => {
      if (m.type() === "error" && !/Failed to load resource|net::ERR/.test(m.text())) problems.push(`${name}: console ${m.text()}`);
    });
    await rail(page, blocked);
    await page.goto(`${BASE}${path}`);
    await settle(page, path.startsWith("/guests/") ? 1500 : 800);
    if (act) await act(page);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    if (overflow > 0) problems.push(`${name}: horizontal overflow of ${overflow}px`);
    // theme.js and theme.ts must agree with what was stored
    const applied = await page.evaluate(() => ({ ...document.documentElement.dataset, meta: document.querySelector('meta[name="theme-color"]')?.content }));
    if (applied.palette !== prefs["pp-palette"]) problems.push(`${name}: palette ${applied.palette}`);
    await page.screenshot({ path: join(OUT, `${name}.png`), fullPage: full });
    console.log(`shot ${name}  (${applied.palette}/${applied.theme}, theme-color ${applied.meta})`);
    await context.close();
  }

  for (const [palette, mode] of VARIANTS) {
    const prefs = { "pp-theme": mode, "pp-palette": palette };
    const tag = `${palette}-${mode}`;
    await shoot(`home-${tag}`, "/", prefs);
    await shoot(`guest-${tag}`, guestPath, prefs);
    await shoot(`metrics-${tag}`, guestPath, prefs, {
      act: async (page) => {
        await page.getByRole("tab", { name: "Metrics" }).click();
        await page.locator(".uplot").first().waitFor({ timeout: 10_000 });
        await page.waitForTimeout(600);
      },
    });
    await shoot(`settings-${tag}`, "/settings", prefs, {
      act: async (page) => {
        await page.getByRole("button", { name: "Check for update" }).click();
        await page.getByRole("heading", { name: "Mode" }).evaluate((el) => { el.scrollIntoView({ block: "start" }); window.scrollBy(0, -64); });
        await page.waitForTimeout(900); // the toast
      },
    });
  }
  // Narrow phone, accent override and large text.
  await shoot("settings-360-large-teal", "/settings", { "pp-theme": "dark", "pp-palette": "default", "pp-accent": "teal", "pp-text": "large" }, {
    width: 360,
    act: (page) => page.getByRole("heading", { name: "Mode" }).evaluate((el) => { el.scrollIntoView({ block: "start" }); window.scrollBy(0, -64); }),
  });
  await shoot("home-360-large-teal", "/", { "pp-theme": "dark", "pp-palette": "default", "pp-accent": "teal", "pp-text": "large" }, { width: 360 });
  await shoot("home-360-small-paper-pink", "/", { "pp-theme": "light", "pp-palette": "paper", "pp-accent": "pink", "pp-text": "small" }, { width: 360 });
  await shoot("guest-360-large-contrast", guestPath, { "pp-theme": "light", "pp-palette": "contrast", "pp-text": "large" }, { width: 360 });
} finally {
  await browser.close();
}
if (blocked.length) console.log(`blocked (never sent): ${[...new Set(blocked)].join(", ")}`);
if (problems.length) {
  console.log("\nPROBLEMS");
  for (const p of problems) console.log(` - ${p}`);
  process.exitCode = 1;
} else console.log("\nno console errors, no horizontal overflow");
