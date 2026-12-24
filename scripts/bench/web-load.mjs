// Cold-load benchmark of the web app in a real Chromium at phone size.
//
//   pnpm build:demo && node scripts/bench/web-load.mjs            demo build (site/demo), every scenario
//   pnpm build && node scripts/bench/web-load.mjs --real          normal build (dist/) with a mock /api
//
// Options: --runs=7  --profile=all|none|mobile  --only=<scenario substring>  --json=<file>
//          --waterfall (print every resource's start/end of every run)
//          --dir=<built app> (instead of site/demo or dist/, e.g. a copy of an earlier build)
//          --idle=<s> (--real: count /api requests while Home sits idle)  --api-delay=20 (--real: ms
//          the mock /api takes, for the server and Proxmox behind it)  --verbose
//
// Files are served the way server/src/static.ts serves them in production: brotli (quality 11)
// when the browser accepts it, hashed assets/ immutable, everything else no-cache. Every run
// is a fresh browser context (empty HTTP cache, no service worker) unless the scenario says
// "warm" (a second load in the same context, the HTTP cache filled by the first).
//
// Profiles: "none" (loopback, no CPU throttle) and "mobile" (Lighthouse's mobile defaults:
// 150 ms RTT, 1.6 Mbit/s down, 750 kbit/s up, CPU slowed 4x).
//
// Metrics per scenario, median of the runs:
//   fcp     first-contentful-paint
//   ready   the scenario's "useful" condition (Home: a host card shows its guest count;
//           chart: a uPlot canvas is drawn), from navigation start
//   jsKB    compressed bytes of JavaScript fetched by `ready`, and how many files
//   api     /api requests made by `ready` (--real only; the demo answers in the page)
// and, once per scenario, whether the console chunks (xterm, noVNC's rfb) were fetched.
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, constants as zlib } from "node:zlib";
import { chromium } from "playwright-core";

const arg = (name, fallback) => {
  const hit = process.argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return fallback;
  return hit.includes("=") ? hit.slice(hit.indexOf("=") + 1) : true;
};
const REAL = !!arg("real", false);
const RUNS = Number(arg("runs", 7));
const PROFILE = String(arg("profile", "all"));
const ONLY = String(arg("only", ""));
const JSON_OUT = arg("json", "");
const IDLE = Number(arg("idle", 0)); // --real: seconds to sit on Home after it is ready, counting /api requests

const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const DIR = arg("dir", false) ? resolve(String(arg("dir", ""))) : REAL ? join(ROOT, "dist") : join(ROOT, "site", "demo");
if (!existsSync(join(DIR, "index.html"))) throw new Error(`${DIR}/index.html is missing: run pnpm ${REAL ? "build" : "build:demo"} first`);

function chromePath() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const cache = join(homedir(), ".cache", "ms-playwright");
  for (const d of readdirSync(cache).filter((x) => /^chromium-\d+$/.test(x)).sort().reverse()) {
    const p = join(cache, d, "chrome-linux64", "chrome");
    if (existsSync(p)) return p;
  }
  throw new Error(`No Chromium in ${cache}; set CHROME_PATH`);
}

// --- static server, production-like -------------------------------------------------------
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json", ".webmanifest": "application/manifest+json", ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2" };
const COMPRESS = new Set([".html", ".js", ".css", ".json", ".webmanifest", ".svg"]);
const files = new Map(); // path -> { raw, br }
function load(file) {
  let f = files.get(file);
  if (!f) {
    const raw = readFileSync(file);
    const br = COMPRESS.has(extname(file)) && raw.length >= 1024 ? brotliCompressSync(raw, { params: { [zlib.BROTLI_PARAM_QUALITY]: 11 } }) : null;
    files.set(file, (f = { raw, br }));
  }
  return f;
}
// --- the mock backend of --real (three hosts, 3 nodes, 100 guests), served by this server so
// the network profile applies to /api too and Playwright's routing does not turn the HTTP cache off.
let backend = null;
if (REAL) backend = (await import("./fixtures-web.mjs")).createBackend({ delayMs: Number(arg("api-delay", 20)) });

const server = createServer((req, res) => {
  const path = decodeURIComponent(new URL(req.url, "http://x").pathname);
  if (backend && path.startsWith("/api/")) return void backend.handle(req, res);
  let file = normalize(join(DIR, path));
  if (!file.startsWith(DIR)) return void res.writeHead(403).end();
  if (!existsSync(file) || path.endsWith("/")) file = join(DIR, "index.html"); // SPA fallback
  if (!existsSync(file)) return void res.writeHead(404).end();
  const { raw, br } = load(file);
  const hashed = file.startsWith(join(DIR, "assets"));
  const headers = { "Content-Type": TYPES[extname(file)] ?? "application/octet-stream", "Cache-Control": hashed ? "public, max-age=31536000, immutable" : "no-cache" };
  if (br && /\bbr\b/.test(req.headers["accept-encoding"] ?? "")) return void res.writeHead(200, { ...headers, "Content-Encoding": "br", "Content-Length": br.length }).end(br);
  res.writeHead(200, { ...headers, "Content-Length": raw.length }).end(raw);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const ORIGIN = `http://127.0.0.1:${server.address().port}`;
const BASE = REAL ? `${ORIGIN}/` : `${ORIGIN}/demo/`;
// The demo build has a relative base, so it works under /demo/ like on the site.
if (!REAL) {
  const prefix = "/demo";
  const inner = server.listeners("request")[0];
  server.removeAllListeners("request");
  server.on("request", (req, res) => {
    if (req.url.startsWith(prefix + "/")) req.url = req.url.slice(prefix.length);
    inner(req, res);
  });
}

// --- scenarios ----------------------------------------------------------------------------
// `ready` runs in the page every animation frame until it returns true.
const homeReady = () => /\d+ of \d+ guests running/.test(document.body.innerText);
const chartReady = () => [...document.querySelectorAll(".uplot canvas")].some((c) => c.width > 0 && c.height > 0);
const SCENARIOS = [
  { name: "home-cold", route: "", ready: homeReady },
  { name: "home-warm", route: "", ready: homeReady, warm: true },
  // Cold cache on a device that was signed in before (after an update): the app asks early.
  { name: "home-back", route: "", ready: homeReady, hosts: "many" },
  { name: "chart-cold", route: REAL ? "node?tab=metrics" : "#/node?tab=metrics", ready: chartReady },
].filter((s) => s.name.includes(ONLY));

const PROFILES = {
  none: { cpu: 1, net: null },
  mobile: { cpu: 4, net: { offline: false, latency: 150, downloadThroughput: (1.6 * 1024 * 1024) / 8, uploadThroughput: (750 * 1024) / 8 } },
};
const profiles = PROFILE === "all" ? Object.keys(PROFILES) : [PROFILE];

const browser = await chromium.launch({ executablePath: chromePath(), headless: true });
const CONTEXT = {
  viewport: { width: 412, height: 915 },
  deviceScaleFactor: 2,
  isMobile: true,
  hasTouch: true,
  colorScheme: "dark",
  serviceWorkers: "block",
};

async function measure(scenario, profile, withIdle = false) {
  const context = await browser.newContext(CONTEXT);
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  const { cpu, net } = PROFILES[profile];
  if (cpu > 1) await cdp.send("Emulation.setCPUThrottlingRate", { rate: cpu });
  await cdp.send("Network.enable");
  if (net) await cdp.send("Network.emulateNetworkConditions", net);
  const url = BASE + scenario.route;
  if (scenario.warm) {
    await page.goto(url);
    await page.waitForFunction(scenario.ready, null, { timeout: 60_000, polling: "raf" });
    await page.goto("about:blank");
  }
  backend?.reset();
  if (scenario.hosts) await page.addInitScript(`localStorage.setItem("pocketpve.hosts", "${scenario.hosts}")`);
  await page.addInitScript(`(() => {
    const ready = ${scenario.ready.toString()};
    const tick = () => { try { if (ready()) { window.__READY__ = performance.now(); window.__READY_WALL__ = Date.now(); return; } } catch {} requestAnimationFrame(tick); };
    requestAnimationFrame(tick);
  })()`);
  await page.goto(url);
  await page.waitForFunction(() => window.__READY__ !== undefined, null, { timeout: 60_000, polling: 100 });
  const r = await page.evaluate(() => {
    const ready = window.__READY__;
    const fcp = performance.getEntriesByName("first-contentful-paint")[0]?.startTime ?? null;
    const res = performance.getEntriesByType("resource");
    const js = res.filter((e) => /\.js(\?|$)/.test(e.name) && e.responseEnd <= ready);
    return {
      wall: window.__READY_WALL__,
      fcp,
      ready,
      jsBytes: js.reduce((n, e) => n + e.transferSize, 0),
      jsFiles: js.length,
      all: res.map((e) => e.name),
      waterfall: res.map((e) => [e.name.replace(location.origin, ""), Math.round(e.startTime), Math.round(e.responseEnd), e.transferSize]),
    };
  });
  const api = backend ? backend.requests.filter((q) => q.at <= r.wall).length : null;
  let idle = null;
  if (withIdle && backend && IDLE > 0 && scenario.name === "home-cold") {
    const from = backend.requests.length;
    await page.waitForTimeout(IDLE * 1000);
    idle = {};
    for (const q of backend.requests.slice(from)) idle[q.path] = (idle[q.path] ?? 0) + 1;
  }
  const consoleChunks = r.all.filter((n) => /\/(xterm|rfb|TerminalView|ConsolePage)[-.]/.test(n)).map((n) => n.split("/").pop());
  await context.close();
  if (arg("waterfall", false)) {
    console.log(`  waterfall ${scenario.name}/${profile} (fcp ${Math.round(r.fcp)}, ready ${Math.round(r.ready)}): start end bytes`);
    for (const [n, a, b, t] of r.waterfall) console.log(`    ${String(a).padStart(5)} ${String(b).padStart(5)} ${String(t).padStart(7)}  ${n}`);
  }
  return { fcp: r.fcp, ready: r.ready, jsKB: r.jsBytes / 1024, jsFiles: r.jsFiles, api, consoleChunks, idle, early: backend ? backend.requests.filter((q) => q.at <= r.wall).map((q) => q.path) : [] };
}

const median = (xs) => {
  const s = xs.filter((x) => x !== null).sort((a, b) => a - b);
  if (!s.length) return null;
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const fmt = (x, d = 0) => (x === null ? "-" : x.toFixed(d));

const out = [];
console.log(`${REAL ? "dist/ (mock /api)" : "site/demo"}  runs=${RUNS}`);
console.log("scenario        profile  fcp ms  ready ms  jsKB   files  api  console chunks");
for (const profile of profiles) {
  for (const s of SCENARIOS) {
    const runs = [];
    await measure(s, profile); // warm-up (Chromium's own caches, the brotli copies)
    for (let i = 0; i < RUNS; i++) runs.push(await measure(s, profile, i === 0)); // idle counted once
    const row = {
      scenario: s.name,
      profile,
      fcp: median(runs.map((x) => x.fcp)),
      ready: median(runs.map((x) => x.ready)),
      jsKB: median(runs.map((x) => x.jsKB)),
      jsFiles: median(runs.map((x) => x.jsFiles)),
      api: median(runs.map((x) => x.api)),
      consoleChunks: runs[0].consoleChunks,
    };
    out.push(row);
    if (runs[0].early.length && arg("verbose", false)) console.log("  requests by ready:", runs[0].early.join(", "));
    if (runs[0].idle) console.log(`  /api requests in ${IDLE} s idle on Home:`, JSON.stringify(runs[0].idle));
    console.log(
      `${s.name.padEnd(15)} ${profile.padEnd(7)} ${fmt(row.fcp).padStart(6)}  ${fmt(row.ready).padStart(8)}  ${fmt(row.jsKB).padStart(5)}  ${fmt(row.jsFiles).padStart(5)}  ${fmt(row.api).padStart(3)}  ${row.consoleChunks.join(" ") || "none"}`,
    );
  }
}
if (JSON_OUT) writeFileSync(JSON_OUT, JSON.stringify(out, null, 2));
await browser.close();
server.close();
