// Rendered-performance harness: main-thread cost of the built app on a phone-shaped
// viewport, against invented data (the shots.mjs fixtures plus perf/fixtures-perf.mjs).
// No server, no Proxmox, no real host: every /api request is answered in the browser.
//
//   node web/scripts/perf.mjs                      build dist-perf, run every scenario
//   node web/scripts/perf.mjs --only=home          scenarios whose name contains "home"
//   node web/scripts/perf.mjs --no-build           reuse the dist-perf that is there
//   node web/scripts/perf.mjs --list
//
// Options: --cpu=4 (CPU throttle, Emulation.setCPUThrottlingRate)  --out=perf-results
//          --repeat=3 (windows per scenario; the medians are printed at the end)
//          --css=<file> (stylesheet added to the page, to try a style change without building)
//
// Per scenario it collects, over a measurement window:
// - PerformanceObserver long tasks (>50 ms) with attribution, and long-animation-frame
//   entries (LoAF) with the scripts responsible;
// - an event-loop busy estimate (a zero-delay timer chain: gaps beyond the idle floor);
// - CLS and LCP, and a CDP trace (Tracing.start/end) parsed into
//   scripting / style+layout / paint+composite / gc totals with top offenders;
// - Preact-style render counts for React: the perf build routes "react",
//   "react/jsx-runtime" and "react/jsx-dev-runtime" through counting shims
//   (perf/vite-perf.config.ts), so window.__PP_PERF__ knows every component render
//   (name, count, self ms, timestamp) between two instants.
//
// The console scenario needs the terminal websocket: this script serves dist-perf and
// answers /api/console/term itself (text frame {"type":"ready"}, then binary frames).
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createServer } from "node:http";
import { chromium } from "playwright-core";
import { WebSocketServer } from "ws";
import * as fx from "./fixtures.mjs";
import { arg, chromePath } from "./lib.mjs";
import {
  NODE,
  guestDetailMocks,
  journalMany,
  makeFwLog,
  nodeStatusJittered,
  overviewMulti,
  overviewSteady,
  resourcesJittered,
  rrdAdvance,
  rrdFull,
  sortTasks,
  tasksMany,
  meMulti,
} from "./perf/fixtures-perf.mjs";

// --- arguments ---------------------------------------------------------------------------------

const ONLY = String(arg("only", ""));
const OUT = String(arg("out", "perf-results"));
const CPU = Number(arg("cpu", 4));
const DO_BUILD = !arg("no-build", false);
const REPEAT = Number(arg("repeat", 1));
const CSS = arg("css", "") ? readFileSync(String(arg("css", "")), "utf8") : "";

const ROOT = resolve(new URL(".", import.meta.url).pathname, "../.."); // repository root
const DIST = join(ROOT, "dist-perf");

// --- build -------------------------------------------------------------------------------------

if (DO_BUILD) {
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [join(ROOT, "node_modules/vite/bin/vite.js"), "build", "--config", "web/scripts/perf/vite-perf.config.ts"], { cwd: ROOT, stdio: "inherit" });
  if (r.status !== 0) throw new Error("perf build failed");
  console.log(`perf build: ${((Date.now() - t0) / 1000).toFixed(1)}s -> dist-perf/`);
}
if (!existsSync(join(DIST, "index.html"))) throw new Error("dist-perf/ is missing: run without --no-build");

// --- static server + terminal websocket ----------------------------------------------------------

const MIME = {
  html: "text/html; charset=utf-8",
  js: "text/javascript",
  css: "text/css",
  svg: "image/svg+xml",
  png: "image/png",
  ico: "image/x-icon",
  json: "application/json",
  webmanifest: "application/manifest+json",
  woff2: "font/woff2",
};

const termClients = new Set();
const server = createServer((req, res) => {
  let p = new URL(req.url, "http://x").pathname;
  if (p === "/") p = "/index.html";
  const file = join(DIST, p);
  if (!file.startsWith(DIST) || !existsSync(file)) {
    // SPA fallback: /guests, /node, /console/lxc/112 are all the same document.
    const shell = join(DIST, "index.html");
    if (!existsSync(shell)) {
      res.writeHead(404);
      res.end("not found");
      return;
    }
    res.writeHead(200, { "content-type": MIME.html, "cache-control": "no-store" });
    res.end(readFileSync(shell));
    return;
  }
  try {
    const body = readFileSync(file);
    res.writeHead(200, { "content-type": MIME[file.split(".").pop()] ?? "application/octet-stream", "cache-control": "no-store" });
    res.end(body);
  } catch {
    res.writeHead(404);
    res.end("not found");
  }
});
const wss = new WebSocketServer({ noServer: true });
server.on("upgrade", (req, socket, head) => {
  const { pathname } = new URL(req.url, "http://x");
  if (pathname !== "/api/console/term") {
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (client) => {
    termClients.add(client);
    client.on("close", () => termClients.delete(client));
    client.on("message", () => {}); // input and resize frames: ignored, nothing is ever sent back
    client.send(JSON.stringify({ type: "ready" }));
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const BASE = `http://127.0.0.1:${server.address().port}`;

/** Binary frames of terminal output, the way the server bridges PVE reads. */
function wsFlood(batches, linesPerBatch, gapMs, line) {
  const make = line ?? ((i) => `${String(i).padStart(5)}  ${new Date().toISOString()} worker alive, queue depth ${i % 900}, rss ${((i * 13) % 4096).toFixed(0)} MiB`);
  let n = 0;
  return new Promise((done) => {
    const send = () => {
      if (n >= batches) return done();
      const text = Array.from({ length: linesPerBatch }, (_, i) => make(++n)).join("\r\n") + "\r\n";
      for (const c of termClients) if (c.readyState === 1) c.send(Buffer.from(text, "utf8"), { binary: true });
      n++;
      setTimeout(send, gapMs);
    };
    send();
  });
}

// --- browser-side instrumentation (runs before the app) -----------------------------------------

// Long tasks, LoAFs, LCP/CLS and the event-loop busy probe; the render counters come from
// the React shims already in the bundle (window.__PP_PERF__).
const INIT = `
(() => {
  const o = { longtasks: [], loafs: [], cls: 0, lcp: 0, fcp: 0, clsEvents: [] };
  window.__PP_OBS__ = o;
  try {
    new PerformanceObserver((l) => {
      for (const e of l.getEntries())
        o.longtasks.push({ t: e.startTime, dur: e.duration,
          attr: (e.attribution || []).map((a) => ({ name: a.name, containerType: a.containerType, containerName: a.containerName })) });
    }).observe({ type: "longtask", buffered: true });
  } catch {}
  try {
    new PerformanceObserver((l) => {
      for (const e of l.getEntries()) {
        if (e.duration < 50) continue;
        o.loafs.push({ t: e.startTime, dur: e.duration, blocking: e.blockingDuration,
          scripts: (e.scripts || []).slice(0, 8).map((s) => ({ invoker: s.invoker, dur: s.duration, fn: s.functionName, src: (s.sourceURL || "").split("/").pop() })) });
      }
    }).observe({ type: "long-animation-frame", buffered: true });
  } catch {}
  try {
    new PerformanceObserver((l) => {
      for (const e of l.getEntries()) if (!e.hadRecentInput) {
        o.cls += e.value;
        o.clsEvents.push({ t: e.startTime, v: e.value, sources: (e.sources || []).slice(0, 4).map((s) => ({
          node: s.node ? s.node.nodeName + (s.node.className ? "." + String(s.node.className).split(" ").slice(0, 2).join(".") : "") : null,
          prev: s.previousRect ? [Math.round(s.previousRect.x), Math.round(s.previousRect.y), Math.round(s.previousRect.width), Math.round(s.previousRect.height)] : null,
          cur: s.currentRect ? [Math.round(s.currentRect.x), Math.round(s.currentRect.y), Math.round(s.currentRect.width), Math.round(s.currentRect.height)] : null,
        })) });
      }
    }).observe({ type: "layout-shift", buffered: true });
  } catch {}
  try {
    new PerformanceObserver((l) => { const e = l.getEntries().at(-1); if (e) { o.lcp = e.startTime; o.lcpSize = e.size; } }).observe({ type: "largest-contentful-paint", buffered: true });
  } catch {}
  try { new PerformanceObserver((l) => { o.fcp = l.getEntries().find((e) => e.name === "first-contentful-paint")?.startTime ?? 0; }).observe({ type: "paint", buffered: true }); } catch {}

  // Event-loop busy estimate: a zero-delay timer chain records the gap between runs.
  // The floor is the MEDIAN gap (>= 4 ms: browsers clamp nested timers); only time above
  // the median + slack counts as other work on the main thread, so an idle page reads ~0.
  let last = 0, timer = 0, running = false;
  const samples = [];
  window.__PP_BUSY__ = {
    start() { running = true; samples.length = 0; last = performance.now(); const tick = () => { if (!running) return; const n = performance.now(); samples.push(n - last); last = n; timer = setTimeout(tick, 0); }; timer = setTimeout(tick, 0); },
    stop() { running = false; clearTimeout(timer);
      const s = [...samples].sort((a, b) => a - b);
      const floor = Math.max(s.length ? s[Math.floor(s.length / 2)] : 4, 4) + 1;
      const wall = samples.reduce((a, g) => a + g, 0);
      const busy = samples.reduce((a, g) => a + Math.max(0, g - floor), 0);
      return { n: samples.length, floor, busyMs: busy, wallMs: wall, pct: wall > 0 ? (100 * busy) / wall : 0 };
    },
  };

  // One call the harness makes after a window: renders and observer entries since t0.
  window.__PP_COLLECT__ = (t0, t1, bucketMs) => {
    const p = window.__PP_PERF__;
    const o = window.__PP_OBS__;
    const ev = p ? p.events.filter((e) => e.t >= t0 && e.t < t1) : [];
    const byName = Object.create(null);
    const self = Object.create(null);
    const buckets = [];
    for (const e of ev) {
      byName[e.name] = (byName[e.name] || 0) + 1;
      self[e.name] = (self[e.name] || 0) + e.dur;
      const b = buckets[Math.floor((e.t - t0) / bucketMs)] ?? (buckets[Math.floor((e.t - t0) / bucketMs)] = 0);
      buckets[Math.floor((e.t - t0) / bucketMs)] = b + 1;
    }
    return {
      renders: ev.length,
      droppedEvents: p ? p.dropped : 0,
      byName,
      self,
      buckets,
      totalSelfMs: ev.reduce((a, e) => a + e.dur, 0),
      longtasks: o.longtasks.filter((e) => e.t >= t0 && e.t < t1),
      loafs: o.loafs.filter((e) => e.t >= t0 && e.t < t1),
      cls: o.cls,
      clsWindow: o.clsEvents.filter((e) => e.t >= t0 && e.t < t1).reduce((a, e) => a + e.v, 0),
      lcp: o.lcp,
      fcp: o.fcp,
    };
  };
})();
`;

// Pixel 7-ish phone: what the app is built for.
const PHONE = {
  viewport: { width: 412, height: 915 },
  deviceScaleFactor: 2.625,
  isMobile: true,
  hasTouch: true,
  colorScheme: "dark",
  serviceWorkers: "block", // deterministic loads; the PWA worker is a separate cost
  userAgent: "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Mobile Safari/537.36",
};

// --- the mock backend ----------------------------------------------------------------------------

const json = (route, body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

/** Installs the rail (no mutation ever leaves the browser) and the mock backend.
 *  `state.knobs`: me, guests, fw (makeFwLog), tasks, rrd (fn), overview (fn). */
async function installMocks(page, state) {
  state.mutations ??= [];
  await page.route("**/api/**", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname.replace(/^\/api\//, "");
    const method = req.method();

    // SAFETY rail: nothing but GETs is answered, exactly like shots.mjs.
    if (path.startsWith("pve/") && method !== "GET") {
      state.mutations.push(`${method} ${path}`);
      return json(route, { message: "blocked by perf.mjs" }, 403);
    }
    if (method !== "GET") return json(route, { message: "blocked by perf.mjs" }, 403);

    const hit = state.respond?.(path, url.searchParams);
    if (hit !== null && hit !== undefined) return json(route, hit.body ?? hit, hit.status ?? 200);
    return json(route, { message: `no mock for ${path}` }, 404);
  });
}

/** The default answers every authed screen needs. Extra knobs per scenario. */
function defaultBackend(state) {
  return (path, q) => {
    if (path === "auth/me") return { body: state.me ?? fx.me };
    if (path === "overview") return state.overview ? { body: state.overview() } : null;
    if (path === "pve/cluster/resources") return { body: (state.resources ?? (() => resourcesJittered(state.guests ?? fx.guests)))() };
    if (path === "pve/cluster/tasks") return { body: sortTasks((state.tasks ?? fx.tasks)()) };
    if (path === "pve/cluster/status")
      return { body: [
        { type: "cluster", name: "proxmox", quorate: 1, nodes: 1, version: 1 },
        { type: "node", name: NODE, id: `node/${NODE}`, online: 1, local: 1, ip: "10.20.0.2" },
      ] };
    if (path === `pve/nodes/${NODE}/status`) return { body: (state.nodeStatus ?? (() => nodeStatusJittered()))() };
    if (path === `pve/nodes/${NODE}/rrddata`) return { body: state.rrd ? state.rrd() : fx.rrd() };
    if (path === `pve/nodes/${NODE}/apt/update`) return { body: [] };
    if (path === `pve/nodes/${NODE}/journal`) return { body: state.journal ?? journalMany(200) };
    if (path === "host/sensors") return { body: fx.sensors };
    if (path === "host/reboot-required") return { body: { required: false, checkedAt: Date.now() } };
    if (path === `pve/nodes/${NODE}/tasks`) {
      const start = Number(q.get("start") ?? 0);
      const limit = Number(q.get("limit") ?? 50);
      const list = (state.tasks ?? (() => tasksMany(220)))();
      return { body: list.slice(start, start + limit) };
    }
    if (path === `pve/nodes/${NODE}/firewall/log`) {
      state.fw ??= makeFwLog(state.fwInitial ?? 600);
      const start = Number(q.get("start") ?? 0);
      const limit = Number(q.get("limit") ?? 500);
      return { body: state.fw.page(start, limit) };
    }
    if (path === "pve/cluster/nextid") return { body: 200 };
    // Guest detail (route transition scenario).
    const g = /pve\/nodes\/([^/]+)\/(qemu|lxc)\/(\d+)\/(.+)$/.exec(path);
    if (g && g[1] === NODE) {
      const d = guestDetailMocks(Number(g[3]), g[2]);
      if (g[4] === "status/current") return { body: d["status/current"] };
      if (g[4] === "config") return { body: d.config };
      if (g[4] === "pending") return { body: d.pending };
      if (g[4] === "snapshot") return { body: d.snapshot };
      if (g[4] === "rrddata") return { body: d.rrd };
    }
    return null;
  };
}

// --- CDP trace parsing ----------------------------------------------------------------------------

const GROUPS = {
  scripting: ["EvaluateScript", "v8.evaluateModule", "v8.compile", "v8.compileModule", "V8.Execute", "FunctionCall"],
  gc: ["MajorGC", "MinorGC"],
  styleLayout: ["UpdateLayoutTree", "RecalculateStyles", "Layout"],
  paintComposite: ["PrePaint", "Paint", "Layerize", "CompositeLayers", "PaintImage"],
};
const ALL = new Set(Object.values(GROUPS).flat());
const TRACE_CATEGORIES = ["devtools.timeline", "v8.execute", "blink.console"];

/** CDP tracing: start now, stop later and read the stream Chrome hands back. */
async function startTrace(cdp) {
  await cdp.send("Tracing.start", { transferMode: "ReturnAsStream", categories: TRACE_CATEGORIES.join(",") });
}

async function endTrace(cdp) {
  const done = new Promise((resolve) => cdp.once("Tracing.tracingComplete", resolve));
  await cdp.send("Tracing.end");
  const { stream } = await done;
  const chunks = [];
  for (;;) {
    const { data, eof, base64Encoded } = await cdp.send("IO.read", { handle: stream });
    if (data) chunks.push(Buffer.from(data, base64Encoded ? "base64" : "utf8"));
    if (eof) break;
  }
  await cdp.send("IO.close", { handle: stream });
  return Buffer.concat(chunks);
}

function parseTrace(buf) {
  const parsed = JSON.parse(buf.toString("utf8"));
  const events = Array.isArray(parsed) ? parsed : (parsed.traceEvents ?? []);
  const sum = Object.fromEntries(Object.keys(GROUPS).map((k) => [k, { ms: 0, n: 0 }]));
  const byEvent = Object.create(null);
  const scripts = []; // EvaluateScript per url (startup)
  const names = Object.create(null); // every complete event, to catch category drift
  for (const e of events) {
    if (e.ph !== "X" || !e.dur) continue;
    names[e.name] ??= { ms: 0, n: 0 };
    names[e.name].ms += e.dur / 1000;
    names[e.name].n++;
    if (!ALL.has(e.name)) continue;
    for (const [g, names2] of Object.entries(GROUPS)) {
      if (!names2.includes(e.name)) continue;
      sum[g].ms += e.dur / 1000;
      sum[g].n++;
      byEvent[e.name] ??= [];
      byEvent[e.name].push({ ts: e.ts / 1000, ms: e.dur / 1000, url: e.args?.data?.url });
      if (e.name === "EvaluateScript" || e.name === "v8.evaluateModule") scripts.push({ ts: e.ts / 1000, ms: e.dur / 1000, url: e.args?.data?.url });
      break;
    }
  }
  const top = Object.fromEntries(
    Object.entries(byEvent).map(([name, list]) => [name, [...list].sort((a, b) => b.ms - a.ms).slice(0, 3)]),
  );
  return { sum, top, scripts: scripts.sort((a, b) => b.ms - a.ms), names };
}

// --- measurement helpers --------------------------------------------------------------------------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pageNow = (page) => page.evaluate(() => performance.now());

/** A measurement window: render counts, long tasks, LoAFs, busy estimate and a CDP trace.
 *  `act` runs inside the window (polls, typing, floods); `windowMs` is how long it covers. */
async function window(page, cdp, windowMs, act) {
  await page.evaluate(() => window.__PP_BUSY__.start());
  await startTrace(cdp);
  const t0 = await pageNow(page);
  const actDone = act ? act(t0) : Promise.resolve();
  if (windowMs > 0) await Promise.all([sleep(windowMs), actDone]);
  else await actDone;
  const t1 = await pageNow(page);
  const traceBuf = await endTrace(cdp);
  const busy = await page.evaluate(() => window.__PP_BUSY__.stop());
  const bucketMs = windowMs > 20000 ? 5000 : 250;
  const data = await page.evaluate(([a, b, bm]) => window.__PP_COLLECT__(a, b, bm), [t0, t1, bucketMs]);
  // Raw events for the few components that dominate, so renders can be attributed to
  // polls/keystrokes after the fact (the full ring is too big to copy out every time).
  const allEvents = await page.evaluate(
    ([a, b]) => {
      const p = window.__PP_PERF__;
      const counts = Object.create(null);
      for (const e of p.events) if (e.t >= a && e.t < b) counts[e.name] = (counts[e.name] || 0) + 1;
      const names = Object.entries(counts).sort((x, y) => y[1] - x[1]).slice(0, 8).map(([n]) => n);
      return p.events.filter((e) => e.t >= a && e.t < b && names.includes(e.name)).map((e) => ({ name: e.name, t: Math.round(e.t), dur: Math.round(e.dur * 10) / 10 }));
    },
    [t0, t1],
  );
  return { t0, t1, busy, trace: parseTrace(traceBuf), ...data, allEvents, windowMs: Math.max(1, t1 - t0) };
}

function topRenders(col, n = 12) {
  return Object.entries(col.byName ?? {})
    .sort((a, b) => b[1] - a[1])
    .slice(0, n)
    .map(([name, c]) => ({ name, renders: c, selfMs: Math.round((col.self?.[name] ?? 0) * 10) / 10 }));
}
const sumLongtasks = (lt) => lt.reduce((a, e) => a + e.dur, 0);

function fmtLongtasks(lt, n = 5) {
  if (!lt.length) return "none";
  return lt
    .sort((a, b) => b.dur - a.dur)
    .slice(0, n)
    .map((e) => `${Math.round(e.dur)}ms@+${(e.t / 1000).toFixed(1)}s${e.attr?.length ? ` (${e.attr.map((a) => [a.containerName, a.name].filter(Boolean).join(" ")).join(", ")})` : ""}`)
    .join("; ");
}

function fmtLoafs(loafs, n = 4) {
  const top = [...loafs].sort((a, b) => b.dur - a.dur).slice(0, n);
  if (!top.length) return "none";
  return top
    .map((l) => {
      const s = l.scripts?.filter((x) => x.dur > 10).slice(0, 3).map((x) => `${Math.round(x.dur)}ms ${x.invoker}${x.src ? ` ${x.src}` : ""}`).join(" + ");
      return `LoAF ${Math.round(l.dur)}ms (blocking ${Math.round(l.blocking)}ms)${s ? `: ${s}` : ""}`;
    })
    .join(" | ");
}

function fmtGroups(sum) {
  return Object.entries(sum)
    .filter(([, v]) => v.ms > 0.5)
    .map(([k, v]) => `${k} ${Math.round(v.ms)}ms/${v.n}`)
    .join(" | ");
}

function report(name, w, extra = []) {
  const lines = [
    `== ${name} ==  window ${((w.windowMs ?? 0) / 1000).toFixed(1)}s, CPU x${CPU}`,
    `long tasks: ${w.longtasks.length} tot ${Math.round(sumLongtasks(w.longtasks))}ms, coverage ${((100 * sumLongtasks(w.longtasks)) / (w.windowMs || 1)).toFixed(1)}%  worst: ${fmtLongtasks(w.longtasks)}`,
    `busy estimate: ${w.busy.pct.toFixed(1)}% (${Math.round(w.busy.busyMs)}ms)  |  trace: ${fmtGroups(w.trace.sum)}`,
    `LoAF: ${fmtLoafs(w.loafs)}`,
    `CLS ${(w.clsWindow ?? 0).toFixed(4)} in window (${(w.cls ?? 0).toFixed(4)} since load)  LCP ${w.lcp ? Math.round(w.lcp) + "ms" : "-"}  renders ${w.renders ?? 0}${w.droppedEvents ? ` (+${w.droppedEvents} dropped events)` : ""}`,
  ];
  const buckets = (w.buckets ?? []).filter((b) => b !== undefined);
  if (buckets.length > 1) lines.push(`renders by ${w.windowMs > 20000 ? "5s" : "250ms"} bucket: ${buckets.map((b) => b ?? 0).join(" ")}`);
  const top = topRenders(w);
  if (top.length) lines.push(`top renders: ${top.map((t) => `${t.name} x${t.renders} (${t.selfMs}ms self)`).join(", ")}`);
  lines.push(...extra.filter(Boolean));
  console.log(lines.join("\n") + "\n");
}

// --- the scenarios ---------------------------------------------------------------------------------

const settle = (page, ms = 800) => page.waitForTimeout(ms);

const SCENARIOS = [
  {
    name: "startup",
    desc: "cold load of / to interactive (module eval, first paint, LCP)",
    async run({ page, cdp, state }) {
      // Trace the navigation itself; observers were installed by the init script.
      const t0 = await pageNow(page);
      await startTrace(cdp);
      await page.goto(`${BASE}/`, { waitUntil: "commit" });
      await page.getByRole("navigation", { name: "Main" }).waitFor({ timeout: 20_000 });
      await settle(page, 2500); // let the first poll's re-render land too
      const t1 = await pageNow(page);
      const traceBuf = await endTrace(cdp);
      const data = await page.evaluate(([a, b]) => window.__PP_COLLECT__(a, b, 1000), [t0, t1]);
      const nav = await page.evaluate(() => {
        const n = performance.getEntriesByType("navigation")[0] ?? {};
        return { ttfb: n.responseStart, domContentLoaded: n.domContentLoadedEventEnd, load: n.loadEventEnd };
      });
      const w = { ...data, windowMs: t1 - t0, busy: { pct: 0, busyMs: 0 }, trace: parseTrace(traceBuf), lcp: data.lcp, cls: data.cls };
      report(
        "startup",
        w,
        [
          `navigation: ttfb ${Math.round(nav.ttfb)}ms, DCL ${Math.round(nav.domContentLoaded)}ms, FCP ${Math.round(data.fcp)}ms, LCP ${Math.round(data.lcp)}ms (size ${data.lcpSize ?? "?"})`,
          `module eval (top): ${w.trace.scripts.slice(0, 8).map((s) => `${(s.url || "").split("/").pop()} ${Math.round(s.ms)}ms`).join(", ")}`,
          `trace time by event: ${Object.entries(w.trace.names).filter(([, v]) => v.ms > 3).sort((a, b) => b[1].ms - a[1].ms).slice(0, 8).map(([k, v]) => `${k} ${Math.round(v.ms)}ms/${v.n}`).join(", ")}`,
          `mounted components: ${Object.keys(data.byName).length}, first-screen renders ${data.renders}`,
        ],
      );
      return w;
    },
  },
  {
    name: "home-poll-30s",
    desc: "single-host Home idle 30s: what each 5s/15s poll costs on the main thread",
    async run({ page, cdp }) {
      await page.goto(`${BASE}/`);
      await page.getByRole("heading", { name: "Top consumers" }).waitFor({ timeout: 15_000 });
      await settle(page, 3000); // past the first poll
      const w = await window(page, cdp, 30_000);
      const perPoll = Math.round(w.renders / Math.max(1, w.buckets.filter(Boolean).length));
      report("home-poll-30s", w, [`average renders per 5s bucket: ${perPoll}`]);
      return w;
    },
  },
  ...[true, false].map((running) => ({
    name: running ? "home-spinner-10s" : "home-no-spinner-10s",
    desc: `Home idle 10s between polls, ${running ? "with" : "without"} a running task: frame-pipeline cost of the spinner`,
    async run({ page, cdp, state }) {
      if (!running) state.tasks = () => fx.tasks().filter((t) => t.endtime);
      await page.goto(`${BASE}/`);
      await page.getByRole("heading", { name: "Top consumers" }).waitFor({ timeout: 15_000 });
      await settle(page, 3000);
      const spinners = await page.evaluate(() => document.querySelectorAll("main .animate-spin").length);
      const animations = await page.evaluate(() => document.getAnimations().filter((a) => a.playState === "running").map((a) => `${a.animationName ?? a.transitionProperty}:${a.effect?.target?.tagName}.${String(a.effect?.target?.getAttribute("class") ?? "").slice(0, 60)}`));
      if (animations.length) console.log("running animations: " + animations.join(", "));
      const w = await window(page, cdp, 10_000);
      const n = (k) => w.trace.names[k]?.n ?? 0;
      const ms = (k) => Math.round((w.trace.names[k]?.ms ?? 0) * 10) / 10;
      report(running ? "home-spinner-10s" : "home-no-spinner-10s", w, [
        `spinners on screen ${spinners}; UpdateLayoutTree x${n("UpdateLayoutTree")} (${ms("UpdateLayoutTree")}ms), PrePaint x${n("PrePaint")}, Paint x${n("Paint")} (${ms("Paint")}ms), Layerize x${n("Layerize")}, Commit x${n("Commit")}, AnimationFrame x${n("AnimationFrame")}`,
      ]);
      return w;
    },
  })),
  {
    name: "home-poll-100-guests",
    desc: "same with 100 guests (stress): list sections and per-poll re-renders",
    async run({ page, cdp, state }) {
      state.guests = fx.manyGuests(100);
      await page.goto(`${BASE}/`);
      await page.getByRole("heading", { name: "Top consumers" }).waitFor({ timeout: 15_000 });
      await settle(page, 3000);
      const w = await window(page, cdp, 30_000);
      report("home-poll-100-guests", w);
      return w;
    },
  },
  {
    name: "home-all-hosts-30s",
    desc: "Home (all hosts) idle 30s: overview poll every 5s, three host cards",
    async run({ page, cdp, state }) {
      state.me = meMulti;
      state.overview = () => overviewMulti();
      await page.goto(`${BASE}/`);
      await page.getByRole("heading", { name: "Needs attention" }).waitFor({ timeout: 15_000 });
      await settle(page, 3000);
      const w = await window(page, cdp, 30_000);
      report("home-all-hosts-30s", w);
      return w;
    },
  },
  {
    name: "home-all-hosts-steady-30s",
    desc: "Home (all hosts) idle 30s with unchanged host values: pointless card re-renders",
    async run({ page, cdp, state }) {
      state.me = meMulti;
      state.overview = () => overviewSteady();
      await page.goto(`${BASE}/`);
      await page.getByRole("heading", { name: "Needs attention" }).waitFor({ timeout: 15_000 });
      await settle(page, 3000);
      const w = await window(page, cdp, 30_000);
      const perPoll = Math.round(w.renders / Math.max(1, w.buckets.filter(Boolean).length));
      report("home-all-hosts-steady-30s", w, [`average renders per 5s bucket: ${perPoll}`]);
      return w;
    },
  },
  {
    name: "node-metrics-75s",
    desc: "Node Metrics tab: 5s header poll for 75s and one 60s rrddata update (uPlot re-plot)",
    async run({ page, cdp, state }) {
      let points = rrdFull();
      let lastAdvance = Date.now();
      state.rrd = () => {
        if (Date.now() - lastAdvance > 55_000) {
          points = rrdAdvance(points);
          lastAdvance = Date.now();
        }
        return points;
      };
      await page.goto(`${BASE}/node?tab=metrics`);
      await page.getByRole("heading", { name: "CPU", exact: true }).first().waitFor({ timeout: 15_000 });
      await settle(page, 4000);
      const w = await window(page, cdp, 75_000);
      // What the 60s chart update cost: renders of TimeChart* and its layout/paint spike.
      const chartRenders = topRenders(w).filter((t) => /chart|Chart|TimeChart|Metrics|uPlot/i.test(t.name));
      const layoutTop = w.trace.top["UpdateLayoutTree"] ?? [];
      report(
        "node-metrics-75s",
        w,
        [
          `chart-related renders: ${chartRenders.map((t) => `${t.name} x${t.renders}`).join(", ") || "none"}`,
          `largest UpdateLayoutTree: ${layoutTop.map((e) => `${Math.round(e.ms)}ms@+${Math.round((e.ts - w.t0) / 1000)}s`).join(", ") || "none"}`,
        ],
      );
      return w;
    },
  },
  {
    name: "fw-log-burst",
    desc: "firewall live tail: 50 new lines every 4s x4 on a 600-line log (newest first)",
    async run({ page, cdp, state }) {
      state.fwInitial = 600;
      await page.goto(`${BASE}/node?tab=firewall&fw=log`);
      await page.getByRole("button", { name: "Live" }).waitFor({ timeout: 15_000 });
      await page.getByRole("button", { name: /^Show older lines$/ }).waitFor({ timeout: 10_000 }).catch(() => {});
      await settle(page, 2000);
      const w = await window(page, cdp, 20_000, async () => {
        // Land bursts between polls (poll every 4s picks them up).
        await sleep(1000);
        state.fw.burst(50);
        await sleep(4000);
        state.fw.burst(50);
        await sleep(4000);
        state.fw.burst(50);
        await sleep(4000);
        state.fw.burst(50);
      });
      const domRows = await page.evaluate(() => document.querySelectorAll("main .pressable").length);
      const loading = await page.evaluate(() => window.__PP_OBS__.clsEvents.filter((e) => e.v > 0.001).map((e) => `${e.v.toFixed(3)} ${JSON.stringify(e.sources)}`));
      report("fw-log-burst", w, [`LogRow renders x${w.byName.LogRow ?? 0}; DOM rows ~${domRows}; log holds ${state.fw.length} lines`, `shifts since load: ${loading.join(" | ") || "none"}`]);
      return w;
    },
  },
  {
    name: "fw-log-burst-scrolled",
    desc: "firewall live tail while reading older lines: 4x50-line bursts must not move the viewport",
    async run({ page, cdp, state }) {
      state.fwInitial = 600;
      await page.goto(`${BASE}/node?tab=firewall&fw=log`);
      await page.getByRole("button", { name: "Live" }).waitFor({ timeout: 15_000 });
      await page.getByRole("button", { name: /^Show older lines$/ }).waitFor({ timeout: 10_000 }).catch(() => {});
      await settle(page, 2000);
      await page.evaluate(() => window.scrollTo(0, 1200));
      await settle(page, 400);
      // A row that is fully on screen: its viewport position must survive the bursts.
      const probe = await page.evaluate(() => {
        const row = [...document.querySelectorAll("main .pressable")].find((el) => {
          const b = el.getBoundingClientRect();
          return b.top > 80 && b.bottom < window.innerHeight - 80;
        });
        return row ? { text: row.textContent.slice(0, 48), top: Math.round(row.getBoundingClientRect().top) } : null;
      });
      const scroll0 = await page.evaluate(() => Math.round(window.scrollY));
      const w = await window(page, cdp, 20_000, async () => {
        await sleep(1000);
        state.fw.burst(50);
        await sleep(4000);
        state.fw.burst(50);
        await sleep(4000);
        state.fw.burst(50);
        await sleep(4000);
        state.fw.burst(50);
      });
      const after = await page.evaluate((p) => {
        const row = p && [...document.querySelectorAll("main .pressable")].find((el) => el.textContent.startsWith(p.text));
        const shifts = window.__PP_OBS__.clsEvents.filter((e) => e.t >= p?.t0).map((e) => `${(e.v).toFixed(2)}@+${(e.t / 1000).toFixed(1)}s ${JSON.stringify(e.sources)}`);
        return { top: row ? Math.round(row.getBoundingClientRect().top) : null, scroll: Math.round(window.scrollY), shifts };
      }, { ...probe, t0: w.t0 });
      report("fw-log-burst-scrolled", w, [
        `anchor row top ${probe?.top ?? "?"}px -> ${after.top ?? "not rendered"}px; scrollY ${scroll0} -> ${after.scroll}`,
        `layout shifts: ${after.shifts.join(", ") || "none"}`,
        `LogRow renders x${w.byName.LogRow ?? 0}; log holds ${state.fw.length} lines`,
      ]);
      return w;
    },
  },
  {
    name: "console-flood",
    desc: "xterm console: lazy chunk + 10 write batches of 300 lines + a 40x25-line tail",
    async run({ page, cdp }) {
      await page.goto(`${BASE}/console/lxc/112`);
      await page.locator("[data-testid=terminal]").waitFor({ timeout: 20_000 });
      // Wait until the term socket has connected and the terminal is live, then settle.
      const until = Date.now() + 15_000;
      while (!termClients.size && Date.now() < until) await sleep(200);
      await settle(page, 1500);
      const w = await window(page, cdp, 16_000, async () => {
        await sleep(500);
        await wsFlood(10, 300, 400);
        // then the tail: many small frames, like a busy log
        for (let i = 0; i < 40; i++) {
          await wsFlood(1, 25, 0);
          await sleep(150);
        }
      });
      const xtermEval = w.trace.scripts.filter((s) => /xterm|Term/.test(s.url ?? "")).map((s) => `${(s.url ?? "").split("/").pop()} ${Math.round(s.ms)}ms`);
      const connected = await page.evaluate(() => document.querySelector("[data-testid=terminal]")?.children?.length ?? 0);
      report("console-flood", w, [
        `xterm chunk loads before the flood window; the cold open is in the LCP above (${Math.round(w.lcp)} ms at 4x, unminified build)`,
        `xterm script time inside window: ${xtermEval.join(", ") || "none"}; terminal children: ${connected}`,
      ]);
      return w;
    },
  },
  {
    name: "scroll-guests-300",
    desc: "guest list with 300 rows: wheel scroll top->bottom, jank and layout cost",
    async run({ page, cdp, state }) {
      state.guests = fx.manyGuests(300);
      await page.goto(`${BASE}/guests`);
      await page.getByRole("heading", { name: "Guests" }).waitFor({ timeout: 15_000 });
      await settle(page, 1500);
      const before = await page.evaluate(() => document.body.scrollHeight);
      const w = await window(page, cdp, 0, async () => {
        await page.mouse.move(206, 500);
        for (let i = 0; i < 28; i++) {
          await page.mouse.wheel(0, 600);
          await sleep(110);
        }
      });
      const after = await page.evaluate(() => ({ h: document.body.scrollHeight, y: window.scrollY }));
      report("scroll-guests-300", w, [`scrollHeight ${before}px -> at ${after.y}/${after.h}px; rows in DOM ${await page.evaluate(() => document.querySelectorAll("main a").length)}`]);
      return w;
    },
  },
  {
    name: "scroll-tasks-220",
    desc: "task list with 220 rows (3x load older): wheel scroll, jank and layout cost",
    async run({ page, cdp, state }) {
      state.tasks = () => tasksMany(220);
      await page.goto(`${BASE}/tasks`);
      await page.getByRole("heading", { name: "Tasks" }).waitFor({ timeout: 15_000 });
      for (let i = 0; i < 3; i++) {
        await page.getByRole("button", { name: /Load older tasks/ }).click().catch(() => {});
        await settle(page, 700);
      }
      await settle(page, 800);
      const w = await window(page, cdp, 0, async () => {
        await page.mouse.move(206, 500);
        for (let i = 0; i < 30; i++) {
          await page.mouse.wheel(0, 600);
          await sleep(110);
        }
      });
      report("scroll-tasks-220", w, [`TaskRow renders x${w.byName.TaskRow ?? 0} (scroll should render 0); rows in DOM ${await page.evaluate(() => document.querySelectorAll("main a").length)}`]);
      return w;
    },
  },
  {
    name: "scroll-fw-600",
    desc: "firewall log with 600 lines shown: wheel scroll, jank and layout cost",
    async run({ page, cdp, state }) {
      state.fwInitial = 600;
      await page.goto(`${BASE}/node?tab=firewall&fw=log`);
      await page.getByRole("button", { name: "Live" }).waitFor({ timeout: 15_000 });
      for (let i = 0; i < 2; i++) {
        await page.getByRole("button", { name: /^Show older lines$/ }).click().catch(() => {});
        await settle(page, 700);
      }
      await settle(page, 800);
      const w = await window(page, cdp, 0, async () => {
        await page.mouse.move(206, 500);
        for (let i = 0; i < 30; i++) {
          await page.mouse.wheel(0, 600);
          await sleep(110);
        }
      });
      report("scroll-fw-600", w, [`LogRow renders x${w.byName.LogRow ?? 0} (scroll should render 0); rows in DOM ${await page.evaluate(() => document.querySelectorAll("main .pressable").length)}`]);
      return w;
    },
  },
  {
    name: "guests-open-300",
    desc: "tapping Guests with 300 rows from Home: the cost of mounting the long list",
    async run({ page, cdp, state }) {
      state.guests = fx.manyGuests(300);
      await page.goto(`${BASE}/`);
      await page.getByRole("heading", { name: "Top consumers" }).waitFor({ timeout: 15_000 });
      await settle(page, 2500);
      const w = await window(page, cdp, 0, async () => {
        await page.getByRole("link", { name: "Guests", exact: true }).first().click();
        await page.getByRole("button", { name: /^Actions for / }).first().waitFor({ timeout: 15_000 });
        await settle(page, 1500);
      });
      report("guests-open-300", w);
      return w;
    },
  },
  {
    name: "guests-typing",
    desc: "typing 6 chars in the guest search with 300 guests: renders and jank per keystroke",
    async run({ page, cdp, state }) {
      state.guests = fx.manyGuests(300);
      await page.goto(`${BASE}/guests`);
      await page.getByRole("heading", { name: "Guests" }).waitFor({ timeout: 15_000 });
      await settle(page, 1200);
      const field = page.getByLabel("Search guests");
      await field.click();
      const w = await window(page, cdp, 0, async () => {
        await field.pressSequentially("svc-01", { delay: 260 });
        await sleep(900);
      });
      const perChar = (w.renders / 6).toFixed(0);
      report("guests-typing", w, [`renders per keystroke: ~${perChar}; GuestRow renders x${w.byName.GuestRow ?? 0}; GuestList x${w.byName.GuestList ?? 0}`]);
      return w;
    },
  },
  {
    name: "node-logs-typing",
    desc: "typing 6 chars in the Logs filter with 200 lines: renders per keystroke",
    async run({ page, cdp, state }) {
      state.journal = journalMany(200);
      await page.goto(`${BASE}/node?tab=logs`);
      const field = page.getByLabel("Filter log lines");
      await field.waitFor({ timeout: 15_000 });
      await settle(page, 1800);
      await field.click();
      const w = await window(page, cdp, 0, async () => {
        await field.pressSequentially("worker", { delay: 260 });
        await sleep(900);
      });
      const perChar = (w.renders / 6).toFixed(0);
      report("node-logs-typing", w, [`renders per keystroke: ~${perChar}; LogsTab x${w.byName.LogsTab ?? 0}; Block x${w.byName.Block ?? 0}`]);
      return w;
    },
  },
  {
    name: "guest-sheet-toggle",
    desc: "opening and closing the guest action sheet 5 times (bottom sheet)",
    async run({ page, cdp }) {
      await page.goto(`${BASE}/guests`);
      await page.getByRole("heading", { name: "Guests" }).waitFor({ timeout: 15_000 });
      await settle(page, 1200);
      const more = page.getByRole("button", { name: /^Actions for / }).first();
      const w = await window(page, cdp, 0, async () => {
        for (let i = 0; i < 5; i++) {
          await more.click();
          await settle(page, 650);
          await page.keyboard.press("Escape");
          await settle(page, 450);
        }
      });
      const sheet = w.byName.GuestActionSheet ?? 0;
      report("guest-sheet-toggle", w, [`GuestActionSheet renders x${sheet} (5 open + 5 close + poll traffic)`]);
      return w;
    },
  },
  {
    name: "route-transitions",
    desc: "guests -> guest detail -> back, and guests -> node -> back (lazy chunks, commits)",
    async run({ page, cdp }) {
      await page.goto(`${BASE}/guests`);
      await page.getByRole("heading", { name: "Guests" }).waitFor({ timeout: 15_000 });
      await settle(page, 1200);
      const firstRow = page.locator("main a").first();
      const w = await window(page, cdp, 0, async () => {
        for (let i = 0; i < 3; i++) {
          await firstRow.click();
          await page.waitForURL("**/guests/*/*", { timeout: 15_000 });
          await settle(page, 900);
          await page.goBack();
          await page.waitForURL(/\/guests$/, { timeout: 10_000 });
          await page.getByRole("heading", { name: "Guests" }).waitFor({ timeout: 10_000 });
          await settle(page, 500);
        }
        await page.getByRole("link", { name: "Node" }).click().catch(() => {});
        await page.waitForURL("**/node", { timeout: 15_000 }).catch(() => {});
        await settle(page, 1500);
      });
      const chunks = await page.evaluate(() => performance.getEntriesByType("resource").filter((r) => /assets\/.*\.js$/.test(r.name) && !r.name.includes("vendor-")).map((r) => r.name.split("/").pop()));
      report("route-transitions", w, [`route chunks fetched before the window (already loaded): ${chunks.length} assets`]);
      return w;
    },
  },
];

// --- main -------------------------------------------------------------------------------------------

if (arg("list", false)) {
  for (const s of SCENARIOS) console.log(s.name);
  process.exit(0);
}
mkdirSync(OUT, { recursive: true });
const browser = await chromium.launch({ executablePath: chromePath() });
const problems = [];
const summary = [];

try {
  for (let rep = 0; rep < REPEAT; rep++) {
    for (const sc of SCENARIOS) {
      if (ONLY && !sc.name.includes(ONLY)) continue;
      console.log(`\n### ${sc.name} — ${sc.desc}`);
      const context = await browser.newContext(PHONE);
      await context.addInitScript(INIT);
      await context.addInitScript(() => {
        try {
          localStorage.setItem("pp-theme", "dark");
        } catch {}
      });
      if (CSS)
        await context.addInitScript((css) => {
          document.addEventListener("DOMContentLoaded", () => document.head.appendChild(Object.assign(document.createElement("style"), { textContent: css })));
        }, CSS);
      const page = await context.newPage();
      page.on("pageerror", (e) => problems.push(`${sc.name}: pageerror ${e.message}`));
      page.on("console", (m) => {
        const noise = /WebSocket connection|Failed to load resource|net::ERR|no mock for/.test(m.text());
        if (m.type() === "error" && !noise) problems.push(`${sc.name}: console ${m.text()}`);
      });
      const cdp = await context.newCDPSession(page);
      await cdp.send("Emulation.setCPUThrottlingRate", { rate: CPU });
      const state = {};
      state.respond = defaultBackend(state);
      await installMocks(page, state);
      try {
        const w = await sc.run({ page, cdp, state, context, BASE });
        summary.push({ scenario: sc.name, rep, metrics: compact(w) });
        writeFileSync(join(OUT, `${sc.name}.json`), JSON.stringify(full(w), null, 2));
      } catch (e) {
        problems.push(`${sc.name}: ${e.message.split("\n")[0]}`);
        console.log(`FAILED ${sc.name}: ${e.message.split("\n")[0]}`);
      }
      await context.close();
    }
  }
} finally {
  await browser.close();
  server.close();
  for (const c of termClients) c.terminate();
  wss.close();
}

if (REPEAT > 1) {
  const median = (list) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)];
  console.log("\nMEDIANS of " + REPEAT);
  for (const name of new Set(summary.map((s) => s.scenario))) {
    const all = summary.filter((s) => s.scenario === name).map((s) => s.metrics);
    const m = (pick) => median(all.map(pick));
    console.log(
      `${name}: busy ${m((x) => x.busyPct)}%, long tasks ${m((x) => x.longtasks)} (${m((x) => x.longtasksMs)}ms, worst ${m((x) => x.longestTaskMs)}ms), ` +
        `script ${m((x) => x.trace.scripting)}ms, style+layout ${m((x) => x.trace.styleLayout)}ms, paint ${m((x) => x.trace.paintComposite)}ms, renders ${m((x) => x.renders)}, CLS ${m((x) => x.cls)}`,
    );
  }
}

if (summary.length) writeFileSync(join(OUT, "results.json"), JSON.stringify(summary, null, 2));

if (problems.length) {
  console.log("\nPROBLEMS");
  for (const p of [...new Set(problems)]) console.log(` - ${p}`);
  process.exitCode = 1;
} else {
  console.log("\nno page errors; results in " + OUT + "/");
}

// --- JSON shaping -----------------------------------------------------------------------------------

function compact(w) {
  return {
    windowS: Math.round((w.windowMs ?? 0)) / 1000,
    longtasks: w.longtasks.length,
    longtasksMs: Math.round(sumLongtasks(w.longtasks)),
    longestTaskMs: w.longtasks.length ? Math.round(Math.max(...w.longtasks.map((e) => e.dur))) : 0,
    busyPct: Math.round(w.busy.pct * 10) / 10,
    trace: Object.fromEntries(Object.entries(w.trace.sum).map(([k, v]) => [k, Math.round(v.ms)])),
    cls: Math.round((w.cls ?? 0) * 10000) / 10000,
    lcp: w.lcp ? Math.round(w.lcp) : undefined,
    fcp: w.fcp ? Math.round(w.fcp) : undefined,
    renders: w.renders ?? 0,
    topRenders: topRenders(w, 8).map((t) => `${t.name}:${t.renders}`),
  };
}

function full(w) {
  const series = Object.create(null);
  for (const { name } of topRenders(w, 8)) {
    series[name] = w.allEvents?.filter((e) => e.name === name).map((e) => [Math.round(e.t), Math.round(e.dur * 10) / 10]) ?? null;
  }
  return {
    windowMs: w.windowMs,
    t0: w.t0,
    busy: w.busy,
    longtasks: w.longtasks,
    loafs: w.loafs,
    cls: w.cls,
    clsWindow: w.clsWindow,
    lcp: w.lcp,
    fcp: w.fcp,
    renders: w.renders,
    byName: w.byName,
    self: Object.fromEntries(Object.entries(w.self ?? {}).map(([k, v]) => [k, Math.round(v * 10) / 10])),
    buckets: w.buckets,
    series,
    trace: w.trace,
  };
}
