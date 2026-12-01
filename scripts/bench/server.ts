// Server benchmark: the routes the app polls, end to end, at homelab scale.
//
//   node scripts/bench/server.ts                    every scenario
//   node scripts/bench/server.ts --only=temp        scenarios whose name contains "temp"
//
// Options: --seconds=2 (per round)  --rounds=3  --clients=10 (concurrent phones)
//          --latency=5 (ms, each mock Proxmox answer)  --json=<file>
//
// Three threads, so the numbers measure the app and not the harness:
// - a worker runs a mock Proxmox VE over HTTPS (self-signed, pinned by fingerprint, so the real
//   undici client and TLS path are used): 3 hosts, 3 nodes, 100 guests, 30 days of RRD and tasks;
// - the main thread runs the real PocketPVE app (createApp: Hono, the shared read cache, alerts,
//   forecasts, temperature history with 30 days of samples) on a loopback port;
// - a worker is the load generator: `clients` keep-alive connections polling one route.
//
// Per route, the median over `rounds` (and the min-max spread of req/s):
//   req/s       with `clients` concurrent pollers
//   p50/p99     latency under that load, and serial p50 (one client, no contention)
//   app ms/req  main-thread busy time per request (event loop utilisation x wall / requests)
//   up/req      Proxmox requests per app request
//
// Micro benchmarks of the pure parts follow (no network): the temperature history query,
// overview summarising, JSON of the data files, and one alert check of three hosts against the
// mock with no added latency.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttps } from "node:https";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { X509Certificate } from "node:crypto";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { once } from "node:events";
import { performance } from "node:perf_hooks";

const arg = (name: string, fallback: string) => {
  const hit = process.argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return fallback;
  return hit.includes("=") ? hit.slice(hit.indexOf("=") + 1) : "true";
};

// --- worker: mock Proxmox ---------------------------------------------------------------------
if (!isMainThread && workerData.role === "pve") {
  const fixtures = await import("./fixtures-server.ts");
  const world = fixtures.makeWorld();
  const shared = new Int32Array(workerData.shared as SharedArrayBuffer); // [upstream count, latency ms]
  const missing = new Set<string>();
  const server = createHttps({ key: workerData.key, cert: workerData.cert }, (req: IncomingMessage, res: ServerResponse) => {
    Atomics.add(shared, 0, 1);
    const path = (req.url ?? "").replace(/^\/api2\/json\//, "");
    const body = fixtures.answer(world, req.method ?? "GET", path);
    const send = () => {
      if (body === undefined) {
        if (!missing.has(path)) console.warn(`mock PVE: no answer for ${path}`), missing.add(path);
        return void res.writeHead(501, { "content-type": "application/json" }).end('{"data":null}');
      }
      res.writeHead(200, { "content-type": "application/json;charset=UTF-8" }).end(body);
    };
    const ms = Atomics.load(shared, 1);
    if (ms > 0) setTimeout(send, ms);
    else send();
  });
  server.keepAliveTimeout = 5000;
  server.listen(0, "127.0.0.1", () => parentPort!.postMessage((server.address() as { port: number }).port));
}

// --- worker: load generator --------------------------------------------------------------------
if (!isMainThread && workerData.role === "load") {
  const { Pool } = await import("undici");
  const pool = new Pool(workerData.origin as string, { connections: workerData.clients as number, pipelining: 1 });
  // What a browser sends: the app compresses API answers (hono/compress) when asked to.
  const headers = { cookie: workerData.cookie as string, accept: "application/json", "accept-encoding": "gzip, deflate, br, zstd" };
  async function hit(path: string): Promise<number> {
    const t = performance.now();
    const res = await pool.request({ method: "GET", path, headers });
    await res.body.arrayBuffer();
    if (res.statusCode !== 200) throw new Error(`${path}: ${res.statusCode}`);
    return performance.now() - t;
  }
  parentPort!.on("message", async ({ path, seconds, clients }: { path: string; seconds: number; clients: number }) => {
    for (let i = 0; i < 10; i++) await hit(path);
    parentPort!.postMessage("go");
    const lat: number[] = [];
    const end = performance.now() + seconds * 1000;
    await Promise.all(Array.from({ length: clients }, async () => {
      while (performance.now() < end) lat.push(await hit(path));
    }));
    lat.sort((a, b) => a - b);
    const pct = (p: number) => lat[Math.min(lat.length - 1, Math.floor((lat.length * p) / 100))]!;
    parentPort!.postMessage({ n: lat.length, p50: pct(50), p99: pct(99) });
  });
}

if (isMainThread) await main();

async function main() {
  const SECONDS = Number(arg("seconds", "2"));
  const ROUNDS = Number(arg("rounds", "3"));
  const CLIENTS = Number(arg("clients", "10"));
  const LATENCY = Number(arg("latency", "5"));
  const ONLY = arg("only", "");
  const JSON_OUT = arg("json", "");

  const { serve } = await import("@hono/node-server");
  const { generateVAPIDKeys } = await import("web-push");
  const { createApp } = await import("../../server/src/app.ts");
  const { loadConfig } = await import("../../server/src/config.ts");
  const { createHostRegistry, makeHost } = await import("../../server/src/hosts.ts");
  const { createPve } = await import("../../server/src/pve.ts");
  const { unavailable } = await import("../../server/src/reboot.ts");
  const { signSession } = await import("../../server/src/session.ts");
  const { AlertStore } = await import("../../server/src/alerts/store.ts");
  const { createAlerts } = await import("../../server/src/alerts/service.ts");
  const { createStorageForecasts } = await import("../../server/src/forecast-service.ts");
  const { createBackupCoverage } = await import("../../server/src/backup-service.ts");
  const { createTempHistory, query: tempQuery, normalizeHost } = await import("../../server/src/temp-history.ts");
  const { summarize } = await import("../../server/src/overview.ts");
  const fixtures = await import("./fixtures-server.ts");

  const dir = mkdtempSync(join(tmpdir(), "pp-bench-"));
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));

  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2", "-subj", "/CN=localhost", "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem")], { stdio: "ignore" });
  const cert = readFileSync(join(dir, "cert.pem"));
  const fingerprint = new X509Certificate(cert).fingerprint256.replaceAll(":", "");
  const shared = new Int32Array(new SharedArrayBuffer(8));
  shared[1] = LATENCY;
  const pveWorker = new Worker(new URL(import.meta.url), { workerData: { role: "pve", key: readFileSync(join(dir, "key.pem")), cert, shared: shared.buffer } });
  const [pvePort] = (await once(pveWorker, "message")) as [number];

  // The app, wired like server/src/index.ts.
  const hostsFile = join(dir, "hosts.json");
  writeFileSync(hostsFile, JSON.stringify(fixtures.NODES.map((n, i) => ({ id: `h${i}`, name: n, url: `https://localhost:${pvePort}`, tokenId: "root@pam!bench", tokenSecret: "s", fingerprint }))));
  const config = loadConfig({ HOSTS_FILE: hostsFile, APP_PASSWORD: "correct horse battery", SESSION_SECRET: "0123456789abcdef".repeat(3), DATA_DIR: dir });
  const reboot = { read: async () => ({ ...unavailable(1), available: true, required: false, source: "api" }), peek: () => null, invalidate: () => {} };
  const hosts = createHostRegistry(config.hosts.map((h) => makeHost(h, { pve: createPve(h), rebootRequired: reboot as never })));
  // 30 days of temperature samples (one a minute, five sensors) for the first host.
  writeFileSync(join(dir, "temps.json"), JSON.stringify({ version: 1, hosts: { h0: fixtures.tempHistory(30) } }));
  const temps = await createTempHistory({ dir, hosts: hosts.list.map((h) => ({ id: h.id, hasSensors: true, sensors: async () => ({ available: false }) as never })) });
  const forecasts = createStorageForecasts();
  const backups = createBackupCoverage();
  const store = await AlertStore.open(dir, generateVAPIDKeys);
  const alerts = createAlerts({ hosts: hosts.list, store, vapidSubject: "mailto:bench@example.invalid", forecasts, backups });
  const app = createApp({ config, hosts, alerts, forecasts, backups, temps, vnc: async () => ({ id: "0", password: "x" }), distDir: "/nonexistent" });
  const appServer = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }) as Server;
  if (!appServer.listening) await once(appServer, "listening");
  const origin = `http://127.0.0.1:${(appServer.address() as { port: number }).port}`;
  const cookie = `pp_session=${signSession(config.sessionKey)}`;

  const N = fixtures.NODES[0];
  const SCENARIOS = [
    { name: "pve cluster/resources", path: "/api/pve/cluster/resources" },
    { name: "pve node status", path: `/api/pve/nodes/${N}/status` },
    { name: "pve node rrddata month", path: `/api/pve/nodes/${N}/rrddata?timeframe=month&cf=AVERAGE` },
    { name: "pve guest rrddata month", path: `/api/pve/nodes/${N}/lxc/103/rrddata?timeframe=month&cf=AVERAGE` },
    { name: "pve cluster/tasks", path: "/api/pve/cluster/tasks" },
    { name: "overview (3 hosts)", path: "/api/overview" },
    { name: "forecast storage", path: "/api/forecast/storage" },
    { name: "temp history hour", path: "/api/host/sensors/history?timeframe=hour" },
    { name: "temp history day", path: "/api/host/sensors/history?timeframe=day" },
    { name: "temp history month", path: "/api/host/sensors/history?timeframe=month" },
    { name: "alerts list", path: "/api/alerts" },
    { name: "auth/me", path: "/api/auth/me" },
  ].filter((s) => s.name.includes(ONLY));

  const loaders = new Map<number, Worker>();
  const loader = (clients: number) => {
    let w = loaders.get(clients);
    if (!w) loaders.set(clients, (w = new Worker(new URL(import.meta.url), { workerData: { role: "load", origin, cookie, clients } })));
    return w;
  };
  async function round(path: string, clients: number, seconds: number) {
    const w = loader(clients);
    w.postMessage({ path, seconds, clients });
    await once(w, "message"); // warm-up done
    const up0 = Atomics.load(shared, 0);
    const elu0 = performance.eventLoopUtilization();
    const t0 = performance.now();
    const [r] = (await once(w, "message")) as [{ n: number; p50: number; p99: number }];
    const elu = performance.eventLoopUtilization(elu0);
    const wall = performance.now() - t0;
    return { rps: r.n / seconds, p50: r.p50, p99: r.p99, appMs: (elu.utilization * wall) / r.n, up: (Atomics.load(shared, 0) - up0) / r.n };
  }
  const median = (xs: number[]) => {
    const s = [...xs].sort((a, b) => a - b);
    return s.length % 2 ? s[(s.length - 1) / 2]! : (s[s.length / 2 - 1]! + s[s.length / 2]!) / 2;
  };

  console.log(`server: 3 hosts, 3 nodes, ${fixtures.GUESTS} guests, 30 d history; ${CLIENTS} clients, ${ROUNDS} x ${SECONDS} s, mock PVE latency ${LATENCY} ms`);
  console.log("route                       req/s (min-max)        p50 ms  p99 ms  serial p50  app ms/req  up/req");
  const rows = [];
  for (const s of SCENARIOS) {
    const rs = [];
    for (let i = 0; i < ROUNDS; i++) rs.push(await round(s.path, CLIENTS, SECONDS));
    const serial = await round(s.path, 1, Math.max(1, SECONDS / 2));
    const row = {
      name: s.name,
      rps: median(rs.map((r) => r.rps)),
      rpsMin: Math.min(...rs.map((r) => r.rps)),
      rpsMax: Math.max(...rs.map((r) => r.rps)),
      p50: median(rs.map((r) => r.p50)),
      p99: median(rs.map((r) => r.p99)),
      serialP50: serial.p50,
      appMs: median(rs.map((r) => r.appMs)),
      up: median(rs.map((r) => r.up)),
    };
    rows.push(row);
    console.log(
      `${row.name.padEnd(26)} ${row.rps.toFixed(0).padStart(6)} (${row.rpsMin.toFixed(0)}-${row.rpsMax.toFixed(0)})`.padEnd(50) +
        `${row.p50.toFixed(2).padStart(6)}  ${row.p99.toFixed(2).padStart(6)}  ${row.serialP50.toFixed(2).padStart(10)}  ${row.appMs.toFixed(3).padStart(10)}  ${row.up.toFixed(3).padStart(6)}`,
    );
  }

  // --- micro benchmarks ------------------------------------------------------------------------
  async function bench(name: string, fn: () => unknown, minMs = 500) {
    for (let i = 0; i < 5; i++) await fn();
    let n = 0;
    const t0 = performance.now();
    while (performance.now() - t0 < minMs) {
      await fn();
      n++;
    }
    return { name, usPerOp: ((performance.now() - t0) * 1000) / n };
  }
  const micro = [];
  if (!ONLY || ONLY === "micro") {
    const hist = normalizeHost(fixtures.tempHistory(30));
    const nowS = Math.floor(Date.now() / 1000);
    for (const tf of ["hour", "day", "month"] as const) micro.push(await bench(`temp history query ${tf} (pure)`, () => tempQuery(hist, tf, nowS)));
    for (const tf of ["hour", "day", "month"] as const) micro.push(await bench(`temp history ${tf}, service + JSON`, () => JSON.stringify(temps.query("h0", tf))));
    const resourcesText = fixtures.answer(fixtures.makeWorld(), "GET", "cluster/resources")!;
    micro.push(await bench("JSON.parse cluster/resources", () => JSON.parse(resourcesText)));
    const resources = (JSON.parse(resourcesText) as { data: unknown }).data;
    micro.push(await bench("overview summarize (100 guests)", () => summarize({ id: "h0", name: "h0" }, resources, N, null)));
    const tempsText = readFileSync(join(dir, "temps.json"), "utf8");
    micro.push(await bench("JSON.parse temps.json (30 d, startup)", () => JSON.parse(tempsText)));
    Atomics.store(shared, 1, 0);
    micro.push(await bench("alerts check (3 hosts, PVE at 0 ms)", () => alerts.check()));
    Atomics.store(shared, 1, LATENCY);
  }
  for (const m of micro) console.log(`${m.name.padEnd(40)} ${m.usPerOp.toFixed(1).padStart(10)} µs/op`);

  if (JSON_OUT) writeFileSync(JSON_OUT, JSON.stringify({ rows, micro }, null, 2));
  appServer.close();
  for (const h of hosts.list) await h.pve.close();
  process.exit(0);
}
