// The guest list with many guests: how soon it shows, and that all of it stays reachable.
// Runs the built app against invented data on loopback: no server, no Proxmox.
//
//   pnpm build && node web/scripts/guest-list-bench.mjs
//   node web/scripts/guest-list-bench.mjs --check     behaviour instead of timing
//
// Options: --root=<checkout>[,<checkout>] (built checkouts to compare, taking turns)
//          --n=20,100,1000  --cpu=4 (slowdown)  --device=phone|desktop  --rounds=5
//
// first: from the tap to the first painted guests; all: until every guest is in the page;
// longest: the longest task in between, which is how long a tap can go unanswered. In ms.
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import * as fx from "./fixtures.mjs";
import { arg, chromePath } from "./lib.mjs";

const ROOTS = String(arg("root", fileURLToPath(new URL("../..", import.meta.url)))).split(",").map((r) => resolve(r));
const NS = String(arg("n", "20,100,1000")).split(",").map(Number);
const CPU = Number(arg("cpu", 4));
const DEVICE = String(arg("device", "phone"));
const ROUNDS = Number(arg("rounds", 5));
const VIEW = {
  phone: { viewport: { width: 412, height: 915 }, deviceScaleFactor: 2.625, isMobile: true, hasTouch: true },
  desktop: { viewport: { width: 1440, height: 900 } },
}[DEVICE];
const ROWS = "main .row-cv, main tbody tr";
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".webmanifest": "application/manifest+json" };

let guests = [];
/** One checkout's dist/, with just enough of the API for Home and Guests. */
async function serve(root) {
  const dist = join(root, "dist");
  if (!existsSync(join(dist, "index.html"))) throw new Error(`${dist} is missing: run pnpm build there first`);
  const api = { "auth/me": () => fx.me, "pve/cluster/resources": () => guests, "pve/cluster/tasks": () => [], "guests/find": () => ({ guests: [], unanswered: [] }) };
  const server = createServer((req, res) => {
    const path = decodeURIComponent(new URL(req.url, "http://x").pathname);
    if (path.startsWith("/api/")) {
      const body = api[path.slice(5)]?.();
      res.writeHead(body ? 200 : 404, { "content-type": "application/json" });
      return res.end(JSON.stringify(body ?? { message: "no mock" }));
    }
    let file = join(dist, path);
    if (path === "/" || !file.startsWith(dist) || !existsSync(file)) file = join(dist, "index.html");
    res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" });
    res.end(readFileSync(file));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { root, base: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

/** Notes how many rows there are after each paint that follows a change. */
const INIT = (rows) => {
  const o = (window.__rows = { start: 0, seen: [], tasks: [] });
  new PerformanceObserver((l) => o.tasks.push(...l.getEntries().map((e) => [e.startTime, e.duration]))).observe({ type: "longtask" });
  for (const n of ["pointerdown", "keydown"]) addEventListener(n, (e) => (o.start ||= e.timeStamp), true);
  document.addEventListener("DOMContentLoaded", () => {
    let last = -1;
    new MutationObserver(() => {
      const n = document.querySelectorAll(rows).length;
      if (n === last) return;
      last = n;
      requestAnimationFrame(() => setTimeout(() => o.seen.push([performance.now(), n])));
    }).observe(document.body, { subtree: true, childList: true });
  });
};

const browser = await chromium.launch({ executablePath: chromePath() });
const sites = await Promise.all(ROOTS.map(serve));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const problems = [];

async function open(base, cpu = CPU) {
  const context = await browser.newContext({ ...VIEW, colorScheme: "dark", serviceWorkers: "block" });
  await context.addInitScript(INIT, ROWS);
  const page = await context.newPage();
  page.on("pageerror", (e) => problems.push(`page error: ${e.message}`));
  const cdp = await context.newCDPSession(page);
  const slow = (rate) => cdp.send("Emulation.setCPUThrottlingRate", { rate });
  await slow(cpu);
  await page.goto(`${base}/`);
  await page.getByRole("link", { name: "Guests", exact: true }).first().waitFor();
  return { context, page, slow };
}
const count = (page) => page.locator(ROWS).count();
// Not on every frame: with the CPU slowed that alone keeps the list from filling.
const filled = (page, n) => page.waitForFunction(([rows, n]) => document.querySelectorAll(rows).length === n, [ROWS, n], { polling: 100 });
const press = (loc) => (DEVICE === "phone" ? loc.tap() : loc.click());
const guestsLink = (page) => page.getByRole("link", { name: "Guests", exact: true }).first();

/** What `act` cost, until all `n` rows are there. */
async function time(page, n, act) {
  await page.evaluate(() => Object.assign(window.__rows, { start: 0, seen: [], tasks: [] }));
  await act();
  await page.waitForFunction((n) => window.__rows.seen.at(-1)?.[1] === n, n);
  await sleep(150);
  return page.evaluate(() => {
    const { start, seen, tasks } = window.__rows;
    return { first: seen.find(([, n]) => n > 0)[0] - start, all: seen.at(-1)[0] - start, longest: Math.max(0, ...tasks.filter(([t]) => t >= start).map(([, d]) => d)) };
  });
}

async function bench() {
  for (const n of NS) {
    guests = fx.manyGuests(n);
    const got = new Map();
    for (let r = 0; r < ROUNDS; r++)
      for (const site of r % 2 ? [...sites].reverse() : sites) {
        const { context, page } = await open(site.base);
        await sleep(1200); // Home settles, the next screen's script is there
        const keep = (what, t) => got.set(`${what}|${site.root}`, [...(got.get(`${what}|${site.root}`) ?? []), t]);
        keep("open", await time(page, n, () => press(guestsLink(page))));
        const search = page.getByLabel("Search guests");
        await search.fill("svc-001");
        await filled(page, 1);
        await search.press("Control+a");
        await sleep(600);
        keep("clear search", await time(page, n, () => page.keyboard.press("Backspace")));
        await context.close();
      }
    for (const what of ["open", "clear search"])
      sites.forEach(({ root }, i) => {
        const stat = (k) => {
          const v = got.get(`${what}|${root}`).map((t) => Math.round(t[k])).sort((a, b) => a - b);
          return `${k} ${v[v.length >> 1]} [${v[0]}-${v.at(-1)}]`.padEnd(26);
        };
        console.log(`${DEVICE} x${CPU} ${String(n).padStart(4)} guests  ${what.padEnd(13)} build ${i + 1}  ${stat("first")}${stat("all")}${stat("longest")}`);
      });
  }
}

async function check() {
  const n = 1000;
  guests = fx.manyGuests(n);
  const last = "svc-999-edge";
  const ok = (what, good, detail = "") => {
    console.log(`${good ? "PASS" : "FAIL"}  ${what}${detail === "" ? "" : `: ${detail}`}`);
    if (!good) problems.push(what);
  };
  const { context, page, slow: setSlow } = await open(sites[0].base);
  const guest = (name) => page.locator("main a[href^='/guests/']").filter({ hasText: name });
  const y = () => page.evaluate(() => Math.round(scrollY));
  await page.evaluate(() => (window.__heights = []));
  await page.evaluate((rows) => {
    const look = () => {
      const c = document.querySelectorAll(rows).length;
      if (c) window.__heights.push([c, document.documentElement.scrollHeight]);
      if (c < 1000) requestAnimationFrame(look);
    };
    look();
  }, ROWS);
  await press(guestsLink(page));
  await filled(page, n);
  await sleep(200);
  await setSlow(1); // the lookups below walk the whole page, for most of a minute when slowed
  const heights = await page.evaluate(() => window.__heights);
  const tall = heights.map(([, h]) => h);
  // Only roughly: rows with many tags are higher. What is drawn stays where it is either way.
  ok("the page is about as long while it fills", Math.min(...tall) > 0.8 * Math.max(...tall), `${heights[0].join(" rows, ")} px at first, ${heights.at(-1).join(" rows, ")} px at the end`);
  ok("find in page reaches the last guest", await page.evaluate((t) => window.find(t), last));
  ok("screen readers get the last guest", (await guest(last).count()) === 1);

  const names = await page.locator(`${ROWS.replaceAll(/(row-cv|tr)/g, "$1 a[href^='/guests/']")}`).evaluateAll((els) => els.map((e) => /svc-\d+/.exec(e.textContent)[0]));
  ok("in order, none twice", names.length === n && names.every((x, i) => x === `svc-${String(i).padStart(3, "0")}`), names.length);

  const link = guest("svc-700-");
  await link.evaluate((e) => e.scrollIntoView({ block: "center" }));
  await sleep(500);
  const before = await y();
  await press(link);
  await page.waitForURL(/\/guests\/(lxc|qemu)\/900/);
  await page.goBack();
  await filled(page, n);
  await sleep(500);
  ok("going back returns to the same place", Math.abs((await y()) - before) <= 2, `${before} then ${await y()}`);

  await guest(last).focus();
  await page.keyboard.press("Tab");
  ok("the keyboard goes on from the last guest", await page.evaluate(() => /svc-999/.test(document.activeElement.getAttribute("aria-label") ?? "")));

  await page.evaluate(() => scrollTo(0, 0));
  await press(page.getByRole("button", { name: /^Stopped/ }));
  await filled(page, 200);
  await page.evaluate(() => scrollTo(0, 6000));
  await sleep(300);
  // Not a real click: that would scroll the bar into view on the desktop.
  await page.getByRole("button", { name: /^All\s*\d/ }).evaluate((e) => e.click());
  const blank = await page.waitForFunction((rows) => document.querySelectorAll(rows).length > 200, ROWS).then(() =>
    page.evaluate((rows) => ![...document.querySelectorAll(rows)].some((e) => e.getBoundingClientRect().bottom >= innerHeight), ROWS),
  ).catch(String);
  ok("widening a filter far down leaves no gap", blank === false, blank || "");
  await filled(page, n);

  await page.evaluate(() => scrollTo(0, 0));
  if (DEVICE === "phone") {
    await press(page.getByRole("button", { name: "Select guests" }));
    await press(page.getByRole("button", { name: /^Select all/ }));
    await page.getByRole("button", { name: /^Deselect all/ }).waitFor();
    ok("select all takes every guest", (await page.locator("main .row-cv [aria-pressed=true]").count()) === n);
  } else {
    await page.getByRole("checkbox", { name: "Select all shown" }).check();
    ok("select all takes every guest", (await page.locator("tbody input:checked").count()) === n);
  }
  if (DEVICE === "desktop") {
    // The sidebar draws only the lines near what is in view.
    const seen = () =>
      page.evaluate(() => {
        const box = document.querySelector("[data-sidebar-scroll]").getBoundingClientRect();
        const rows = [...document.querySelectorAll("nav[aria-label='Guest list'] a")];
        const rects = rows.map((e) => e.getBoundingClientRect()).filter((r) => r.bottom > box.top && r.top < box.bottom);
        const gap = rects.some((r, i) => i > 0 && Math.abs(r.top - rects[i - 1].top - 33) > 0.5);
        return { drawn: rows.length, inView: rects.length, gap, end: Math.round(box.bottom - (rects.at(-1)?.bottom ?? 0)), last: rows.at(-1)?.textContent };
      });
    const scroll = (top) => page.locator("[data-sidebar-scroll]").evaluate((e, top) => (e.scrollTop = top), top).then(() => sleep(200));
    const all = [];
    for (const top of [0, 5000, 16000, 1e6, 9000]) {
      await scroll(top);
      all.push({ top, ...(await seen()) });
    }
    ok("the sidebar draws part of its guests", all.every((x) => x.drawn < 110), all.map((x) => x.drawn).join(", "));
    ok("the sidebar is filled wherever it is scrolled", all.every((x) => x.inView > 5 && !x.gap && x.end < 34), JSON.stringify(all.map((x) => [x.top, x.inView, x.end])));
    ok("the sidebar ends with the last guest", all[3].last.includes(last), all[3].last);
  }
  await context.close();

  // Selecting while the list is still filling, on a slower phone.
  const slow = await open(sites[0].base, 8);
  await press(guestsLink(slow.page));
  await slow.page.locator(ROWS).first().waitFor();
  const at = await count(slow.page);
  if (DEVICE === "phone") await press(slow.page.getByRole("button", { name: "Select guests" }));
  await press(DEVICE === "phone" ? slow.page.getByRole("button", { name: /^Select all/ }) : slow.page.getByRole("checkbox", { name: "Select all shown" }));
  await filled(slow.page, n);
  await slow.slow(1);
  const picked = await slow.page.locator(DEVICE === "phone" ? "main .row-cv [aria-pressed=true]" : "tbody input:checked").count();
  ok("select all while it fills takes every guest", picked === n, `${at} rows at the tap, ${picked} selected`);
  await slow.context.close();
}

await (arg("check", false) ? check() : bench());
await browser.close();
for (const s of sites) s.close();
if (problems.length) {
  console.error(`\n${problems.length} problem(s):\n- ${problems.join("\n- ")}`);
  process.exit(1);
}
