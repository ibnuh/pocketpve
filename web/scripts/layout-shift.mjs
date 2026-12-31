// Layout shift of every screen and tab of the demo build, on a slow and uneven network.
//
//   pnpm build:demo && node web/scripts/layout-shift.mjs
//
// Options: --only=<text in the scenario's name>  --seeds=2  --jobs=<3 for every 2 cores, at most 32>  --json=<file>
//          --shard=<i>/<n> (only every n-th scenario, to split a run over machines)
//          --site=<dir containing demo/> (another build, to compare)  --verbose (what moved)
//          --max=<score> (exit 1 when a scenario is above it, for CI)
//
// Every answer of the demo's backend takes 40 to 700 ms, fixed by the path and the seed, so
// answers arrive late and out of order, the same way in every run. Each scenario runs with
// several seeds, on a phone and on a desktop:
//   load  the address is opened directly, with nothing cached
//   tap   the screen or tab is opened from inside the app
//
// The score is the sum of all layout-shift entries (impact x distance), without the browser's two
// excuses: a shift soon after a tap counts too, and so do shifts far apart. 0 is nothing moved.
//
// "filled" guards against the cheap way to get there, hiding the screen until all of it has loaded:
// how long the readable text of the screen is missing, on average (the time until each character of
// the final text could be read, in ms; hidden text does not count).
import { writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { chromium } from "playwright-core";
import { arg, chromePath, serveDemoSite } from "./lib.mjs";

const ONLY = String(arg("only", ""));
const SEEDS = Number(arg("seeds", 2));
// A page spends most of its time waiting for the slow answers. But with too many of them the text
// comes later than WINDOW_MS and its shift is not seen: on 4 cores a screen that moves by 0.0095 with
// 6 pages gave 0.0002 with 12. To be done sooner, split the run with --shard instead.
const JOBS = Number(arg("jobs", Math.min(32, Math.ceil(1.5 * availableParallelism()))));
const [SHARD, SHARDS] = String(arg("shard", "1/1")).split("/").map(Number);
if (!(SHARD >= 1 && SHARD <= SHARDS)) throw new Error("--shard=<i>/<n>, with i from 1 to n");
const VERBOSE = !!arg("verbose", false);
const MAX = arg("max", undefined);
const JSON_OUT = arg("json", "");

const { origin, close } = await serveDemoSite();
const BASE = `${origin}/demo/`;

const GUEST_TABS = ["summary", "metrics", "config", "firewall", "snapshots", "backups", "tasks"];
const NODE_TABS = ["overview", "metrics", "services", "disks", "network", "firewall", "updates", "logs"];

const load = (path, host = "home") => ({ name: `load ${host} ${path}`, host, path });
const tap = (name, path, act, host = "home") => ({ name: `tap ${name}`, host, path, act });
const nav = (label) => (page) => page.locator("nav:visible").getByRole("link", { name: label }).first().click();
const tab = (label) => (page) => page.getByRole("tab", { name: label }).first().click();

const SCENARIOS = [
  load("/", "all"),
  load("/?view=host"),
  load("/?view=host", "lab"),
  // Stopped, and managed by HA: each has a line of its own that arrives late.
  load("/guests/qemu/104?tab=summary"),
  load("/guests/qemu/200?tab=summary", "lab"),
  // A VM whose agent lists filesystems: they come last of all.
  load("/guests/qemu/103?tab=summary"),
  ...["/guests", "/storage", "/storage/local", "/storage/local-lvm", "/storage/backup-nas", "/storage/library/iso", "/storage/library/templates", "/backups", "/tasks", "/alerts", "/activity", "/approvals", "/settings", "/settings?section=notifications", "/settings?section=security", "/settings?section=connection", "/guests/new/ct", "/guests/new/vm"].map((p) => load(p)),
  ...["qemu/100", "lxc/112"].flatMap((g) => GUEST_TABS.map((t) => load(`/guests/${g}?tab=${t}`))),
  ...NODE_TABS.map((t) => load(`/node?tab=${t}`)),
  ...["/guests", "/storage/ceph-vm", "/node?tab=overview", "/node?tab=cluster"].map((p) => load(p, "lab")),
  ...["Guests", "Storage", "Tasks", "Node"].map((l) => tap(`home > ${l}`, "/", nav(l))),
  tap("guests > jellyfin", "/guests", (page) => page.getByRole("link", { name: /jellyfin/ }).first().click()),
  ...["Metrics", "Config", "Firewall", "Snapshots", "Backups", "Tasks"].map((l) => tap(`lxc/112 > ${l}`, "/guests/lxc/112", tab(l))),
  ...["Metrics", "Services", "Disks", "Network", "Firewall", "Updates", "Logs"].map((l) => tap(`node > ${l}`, "/node", tab(l))),
  tap("lab node > Cluster", "/node", tab("Cluster"), "lab"),
  ...["Notifications", "Security", "Connection"].map((l) => tap(`/settings > ${l}`, "/settings", tab(l))),
]
  .filter((s) => s.name.includes(ONLY))
  .filter((_, i) => i % SHARDS === SHARD - 1);

const VIEWS = {
  phone: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true },
  desktop: { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 },
};

const INIT = ({ seed, host }) => {
  if (location.protocol === "about:") return;
  try {
    if (host === "all") localStorage.removeItem("pocketpve.host");
    else localStorage.setItem("pocketpve.host", host);
  } catch {}
  const o = (window.__SHIFT__ = { shifts: [], from: 0, text: [] });
  // innerText leaves out what is not drawn (visibility: hidden) but not what is transparent.
  const sample = () => o.text.push([performance.now(), document.querySelector("main")?.innerText.replace(/\s/g, "").length ?? 0]);
  setInterval(sample, 50);
  window.__DEMO_LATENCY__ = (method, path) => {
    let h = 2166136261 ^ seed;
    // Without the query: it can hold the current time.
    for (const c of method + path.split("?")[0]) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
    h = Math.imul(h ^ (h >>> 15), 2246822507);
    const ms = 40 + ((h ^ (h >>> 13)) >>> 0) % 660;
    return ms;
  };
  const label = (n) => {
    const e = n?.nodeType === 1 ? n : n?.parentElement;
    if (!e) return "(removed)";
    return `${e.tagName.toLowerCase()} "${(e.innerText ?? "").replace(/\s+/g, " ").slice(0, 40)}" .${String(e.className?.baseVal ?? e.className).split(" ").slice(0, 5).join(".")}`;
  };
  const box = (r) => `${Math.round(r.x)},${Math.round(r.y)} ${Math.round(r.width)}x${Math.round(r.height)}`;
  new PerformanceObserver((l) => {
    for (const e of l.getEntries()) o.shifts.push({ t: Math.round(e.startTime), v: e.value, moved: e.sources.map((s) => `${label(s.node)}  ${box(s.previousRect)} -> ${box(s.currentRect)}`) });
  }).observe({ type: "layout-shift", buffered: true });
};

/** Long enough for four answers that each wait for the one before. A quiet network is no sign: the
 *  app goes on loading other screens ahead. */
const WINDOW_MS = 3000;

// Headless Chromium hides scrollbars. On a desktop with a mouse they take room, and one that
// appears as a list fills moves what is beside it. A phone's still lie over the content.
const browser = await chromium.launch({ executablePath: chromePath(), ignoreDefaultArgs: ["--hide-scrollbars"] });

async function measure(s, view, seed) {
  // A context of its own: the demo keeps its state in IndexedDB.
  const context = await browser.newContext({ ...VIEWS[view], colorScheme: "dark", serviceWorkers: "block" });
  try {
    const page = await context.newPage();
    await page.addInitScript(INIT, { seed, host: s.host });
    await page.goto(`${BASE}#${s.path}`);
    await page.locator("main").first().waitFor({ timeout: 15_000 });
    await page.waitForTimeout(WINDOW_MS);
    if (s.act) {
      await page.evaluate(() => Object.assign(window.__SHIFT__, { shifts: [], text: [], from: performance.now() }));
      await s.act(page);
      await page.waitForTimeout(WINDOW_MS);
    }
    return await page.evaluate(() => {
      const { shifts, text, from } = window.__SHIFT__;
      const end = text.at(-1)?.[1] ?? 0;
      let missing = 0;
      let last = from;
      for (const [t, n] of text) {
        missing += (t - last) * Math.max(0, 1 - n / Math.max(1, end));
        last = t;
      }
      return { shifts, filled: missing };
    });
  } finally {
    await context.close();
  }
}

const jobs = [];
const rows = [];
for (const s of SCENARIOS)
  for (const view of Object.keys(VIEWS)) {
    const row = { name: s.name, view, scores: [], filled: [], shifts: [] };
    rows.push(row);
    for (let seed = 1; seed <= SEEDS; seed++) jobs.push({ s, view, seed, row });
  }
// The taps take twice as long: first, so that none is left running alone at the end.
jobs.sort((a, b) => !!b.s.act - !!a.s.act);
const failed = [];
await Promise.all(
  Array.from({ length: JOBS }, async () => {
    for (let j = jobs.shift(); j; j = jobs.shift()) {
      try {
        const { shifts, filled } = await measure(j.s, j.view, j.seed);
        j.row.filled.push(filled);
        j.row.scores.push(shifts.reduce((a, x) => a + x.v, 0));
        j.row.shifts.push(...shifts.map((x) => ({ seed: j.seed, ...x })));
      } catch (e) {
        failed.push(`${j.s.name} (${j.view}, seed ${j.seed}): ${String(e?.message ?? e).split("\n")[0]}`);
      }
    }
  }),
);

for (const r of rows) {
  r.mean = r.scores.length ? r.scores.reduce((a, b) => a + b, 0) / r.scores.length : NaN;
  r.worst = Math.max(0, ...r.scores);
  r.wait = r.filled.length ? r.filled.reduce((a, b) => a + b, 0) / r.filled.length : NaN;
}
console.log("mean    worst   filled  view     scenario");
for (const r of [...rows].sort((a, b) => b.mean - a.mean)) {
  console.log(`${r.mean.toFixed(4)}  ${r.worst.toFixed(4)}  ${String(Math.round(r.wait)).padStart(6)}  ${r.view.padEnd(7)}  ${r.name}`);
  if (VERBOSE)
    for (const x of [...r.shifts].sort((a, b) => b.v - a.v).slice(0, 6)) {
      console.log(`          ${x.v.toFixed(4)} at ${x.t} ms, seed ${x.seed}`);
      for (const m of x.moved) console.log(`              ${m}`);
    }
}
for (const view of Object.keys(VIEWS)) {
  const mine = rows.filter((r) => r.view === view && r.scores.length);
  console.log(`${view}: sum of means ${mine.reduce((a, r) => a + r.mean, 0).toFixed(4)}, ${mine.filter((r) => r.worst > 0.001).length} of ${mine.length} scenarios move, filled after ${Math.round(mine.reduce((a, r) => a + r.wait, 0) / mine.length)} ms on average`);
}
for (const f of failed) console.log(`FAILED  ${f}`);
if (JSON_OUT) writeFileSync(JSON_OUT, JSON.stringify(rows, null, 2));
await browser.close();
close();
const over = MAX === undefined ? [] : rows.filter((r) => r.worst > Number(MAX));
for (const r of over) console.log(`OVER ${MAX}: ${r.name} (${r.view}) ${r.worst.toFixed(4)}`);
if (failed.length || over.length) process.exitCode = 1;
