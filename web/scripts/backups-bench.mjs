// The Backups screen with many guests: how soon it shows, and what a filter and a guest's sheet cost.
// Runs the built app against invented data on loopback: no server, no Proxmox.
//
//   pnpm build && node web/scripts/backups-bench.mjs
//
// Options: --root=<checkout>[,<checkout>] (built checkouts to compare, taking turns)
//          --n=20,100,1000  --cpu=4 (slowdown)  --device=phone|desktop  --rounds=5
//
// first: from the tap to the first painted guests; all: until every guest is in the page (of a sheet:
// until it is there); longest: the longest task in between, which is how long a tap can go
// unanswered. In ms.
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { computeCoverage } from "../../server/src/backups.ts";
import * as fx from "./fixtures.mjs";
import { arg, chromePath, TYPES } from "./lib.mjs";

const ROOTS = String(arg("root", fileURLToPath(new URL("../..", import.meta.url)))).split(",").map((r) => resolve(r));
const NS = String(arg("n", "20,100,1000")).split(",").map(Number);
const CPU = Number(arg("cpu", 4));
const DEVICE = String(arg("device", "phone"));
const ROUNDS = Number(arg("rounds", 5));
const VIEW = {
  phone: { viewport: { width: 412, height: 915 }, deviceScaleFactor: 2.625, isMobile: true, hasTouch: true },
  desktop: { viewport: { width: 1440, height: 900 } },
}[DEVICE];

/** `n` guests with a few backups each; a tenth have none for a week, a third only one copy, and every
 *  other one has the result of a restore test. */
function invent(n) {
  const now = Date.now();
  const at = Math.floor(now / 1000);
  const guests = Array.from({ length: n }, (_, i) => ({ vmid: 100 + i, type: i % 3 ? "qemu" : "lxc", name: `guest-${100 + i}`, node: "pve1", template: false }));
  const storages = ["nas", "disk1"].map((storage, i) => ({ storage, type: "dir", content: ["backup"], path: `/mnt/${storage}`, shared: !i, disabled: false, nodes: [] }));
  const volumes = guests.flatMap((g, i) =>
    Array.from({ length: 4 }, (_, d) => {
      const storage = i % 3 ? storages[d % 2].storage : "nas";
      return { node: "pve1", storage, volid: `${storage}:backup/vzdump-${g.type}-${g.vmid}-${d}.zst`, vmid: g.vmid, ctime: at - (i % 10 ? 0 : 8 * 86_400) - d * 86_400 - i, size: 1e9 + i, protected: false };
    }),
  );
  const jobs = [{ id: "nightly", enabled: true, all: true, vmid: [], exclude: guests.filter((_, i) => i % 20 === 7).map((g) => g.vmid) }];
  const coverage = computeCoverage({ now, guests, storages, volumes, unreadStorages: [], jobs, pools: {}, tasks: [], runLogs: {}, excludedVolumes: [], devices: [], deviceNote: null, staleDays: 2 });
  const results = guests.filter((_, i) => i % 2).map((g) => ({ id: `r${g.vmid}`, type: g.type, vmid: g.vmid, name: g.name, node: "pve1", volid: `nas:backup/vzdump-${g.type}-${g.vmid}-0.zst`, backupAt: at - 86_400, at: now, ms: 60_000, outcome: "passed", signal: "agent" }));
  return { coverage, tests: { available: true, reason: null, active: null, leftovers: [], results, last: null } };
}

let data;
async function serve(root) {
  const dist = join(root, "dist");
  if (!existsSync(join(dist, "index.html"))) throw new Error(`${dist} is missing: run pnpm build there first`);
  const api = { "auth/me": () => fx.me, "pve/cluster/resources": () => fx.resources(), "pve/cluster/tasks": () => [], backups: () => data.coverage, "backup-tests": () => data.tests, "backups/skipped": () => ({ guests: [] }) };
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
  return { root, base: `http://127.0.0.1:${server.address().port}` };
}

const ROWS = DEVICE === "phone" ? "#backup-guests button:has(.truncate)" : "#backup-guests tbody tr";
/** Notes after each paint that follows a change: how many guests there are, and whether a sheet is. */
const INIT = (rows) => {
  const o = (window.__seen = { start: 0, list: [], tasks: [] });
  new PerformanceObserver((l) => o.tasks.push(...l.getEntries().map((e) => [e.startTime, e.duration]))).observe({ type: "longtask" });
  addEventListener("pointerdown", (e) => (o.start ||= e.timeStamp), true);
  document.addEventListener("DOMContentLoaded", () => {
    let last = "";
    new MutationObserver(() => {
      const now = [document.querySelectorAll(rows).length, !!document.querySelector("[role=dialog]")];
      if (String(now) === last) return;
      last = String(now);
      requestAnimationFrame(() => setTimeout(() => o.list.push([performance.now(), ...now])));
    }).observe(document.body, { subtree: true, childList: true });
  });
};

const browser = await chromium.launch({ executablePath: chromePath() });
const sites = await Promise.all(ROOTS.map(serve));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const press = (loc) => (DEVICE === "phone" ? loc.tap() : loc.click());

/** What a tap on `target` cost, until there are `n` guests, or a sheet. */
async function time(page, target, n, sheet = false) {
  await page.evaluate(() => Object.assign(window.__seen, { start: 0, list: [], tasks: [] }));
  await press(target);
  await page.waitForFunction(([n, sheet]) => window.__seen.list.some(([, rows, open]) => (sheet ? open : rows === n)), [n, sheet], { polling: 100 });
  await sleep(300);
  return page.evaluate((sheet) => {
    const { start, list, tasks } = window.__seen;
    const seen = list.filter(([, rows, open]) => (sheet ? open : rows > 0));
    return { first: seen[0][0] - start, all: (sheet ? seen[0] : seen.at(-1))[0] - start, longest: Math.max(0, ...tasks.filter(([t]) => t >= start).map(([, d]) => d)) };
  }, sheet);
}

for (const n of NS) {
  data = invent(n);
  const attention = data.coverage.guests.filter((g) => g.stale || g.noJob || g.singleCopy).length;
  const got = new Map();
  for (let r = 0; r < ROUNDS; r++)
    for (const site of r % 2 ? [...sites].reverse() : sites) {
      const context = await browser.newContext({ ...VIEW, colorScheme: "dark", serviceWorkers: "block" });
      await context.addInitScript(INIT, ROWS);
      const page = await context.newPage();
      await (await context.newCDPSession(page)).send("Emulation.setCPUThrottlingRate", { rate: CPU });
      await page.goto(`${site.base}/`);
      const link = page.locator('main a[href^="/backups"]').first();
      await link.waitFor({ timeout: 10_000 });
      await sleep(1500); // the next screen's script is there
      const keep = (what, t) => got.set(`${what}|${site.root}`, [...(got.get(`${what}|${site.root}`) ?? []), t]);
      keep("open", await time(page, link, n));
      const chip = (name) => page.locator("#backup-guests").getByRole("button", { name });
      if (attention) await time(page, chip(/^Attention/), attention);
      keep("all again", await time(page, chip(/^All/), n));
      await page.evaluate(() => scrollTo(0, 900));
      await sleep(300);
      const row = page.locator(ROWS).nth(n > 20 ? 12 : 5);
      keep("a guest", await time(page, DEVICE === "phone" ? row : row.locator("td").first(), n, true));
      await context.close();
    }
  for (const what of ["open", "all again", "a guest"])
    sites.forEach(({ root }, i) => {
      const stat = (k) => {
        const v = got.get(`${what}|${root}`).map((t) => Math.round(t[k])).sort((a, b) => a - b);
        return `${k} ${v[v.length >> 1]} [${v[0]}-${v.at(-1)}]`.padEnd(26);
      };
      console.log(`${DEVICE} x${CPU} ${String(n).padStart(4)} guests  ${what.padEnd(10)} build ${i + 1}  ${stat("first")}${stat("all")}${stat("longest")}`);
    });
}
await browser.close();
process.exit(0);
