// How long a log takes to open on a phone: firewall, service and running task's log.
//
//   pnpm build && node scripts/bench/long-logs.ts            short and long logs of each kind
//   node scripts/bench/long-logs.ts --root=../other-checkout  measure another built checkout
//
// Options: --kinds=fw,svc,task  --lines=300,5000,20000  --runs=5
//          --rtt=150 (ms, phone to server)  --mbit=1.6  --cpu=4 (slowdown of the page)
//          --verbose (every run)
//
// The built app runs in Chromium at phone size behind a TCP proxy with the latency and bandwidth
// of a phone's link. The server is the real one, and its Proxmox a mock over TLS that pages a log
// as PVE does. Timed is the tap (or the choice of a service) until lines are on screen. All lines
// are invented; no host is contacted.
import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttps } from "node:https";
import { connect, createServer as createTcp, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { serve } from "@hono/node-server";
import { chromium } from "playwright-core";
import { generateVAPIDKeys } from "web-push";
import * as fixtures from "./fixtures-server.ts";

const arg = (name: string, fallback: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const ROOT = resolve(arg("root", join(import.meta.dirname, "../..")));
const KINDS = arg("kinds", "fw,svc,task").split(",") as Kind[];
const SIZES = arg("lines", "300,5000,20000").split(",").map(Number);
const RUNS = Number(arg("runs", "5"));
const VERBOSE = process.argv.includes("--verbose");
const RTT = Number(arg("rtt", "150"));
const MBIT = Number(arg("mbit", "1.6"));
const CPU = Number(arg("cpu", "4"));
type Kind = "fw" | "svc" | "task";

const from = <T>(path: string): Promise<T> => import(pathToFileURL(join(ROOT, path)).href) as Promise<T>;
const { createApp } = await from<typeof import("../../server/src/app.ts")>("server/src/app.ts");
const { loadConfig } = await from<typeof import("../../server/src/config.ts")>("server/src/config.ts");
const { createHostRegistry, makeHost } = await from<typeof import("../../server/src/hosts.ts")>("server/src/hosts.ts");
const { createPve } = await from<typeof import("../../server/src/pve.ts")>("server/src/pve.ts");
const { unavailable } = await from<typeof import("../../server/src/reboot.ts")>("server/src/reboot.ts");
const { signSession } = await from<typeof import("../../server/src/session.ts")>("server/src/session.ts");
const { AlertStore } = await from<typeof import("../../server/src/alerts/store.ts")>("server/src/alerts/store.ts");
const { createAlerts } = await from<typeof import("../../server/src/alerts/service.ts")>("server/src/alerts/service.ts");
const { createStorageForecasts } = await from<typeof import("../../server/src/forecast-service.ts")>("server/src/forecast-service.ts");
const { createBackupCoverage } = await from<typeof import("../../server/src/backup-service.ts")>("server/src/backup-service.ts");
const { createTempHistory } = await from<typeof import("../../server/src/temp-history.ts")>("server/src/temp-history.ts");
const { chromePath } = await from<{ chromePath: () => string }>("web/scripts/lib.mjs");

// --- the mock Proxmox ---------------------------------------------------------------------------

const dir = mkdtempSync(join(tmpdir(), "pp-logs-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2", "-subj", "/CN=localhost", "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem")], { stdio: "ignore" });
const cert = readFileSync(join(dir, "cert.pem"));
const world = fixtures.makeWorld();
const NODE = fixtures.NODES[0]!;
const UPID = `UPID:${NODE}:0003D2B1:02F1A9C4:676BC000:vzdump:100:root@pam:`;
let length = 0;
let reads = 0;

const start = Date.now() - 20 * 3_600_000;
const pad = (n: number) => String(n).padStart(2, "0");
const clock = (n: number) => {
  const d = new Date(start + n * 1000);
  return { day: pad(d.getDate()), month: d.toLocaleString("en", { month: "short" }), year: d.getFullYear(), hms: `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` };
};
const LINE: Record<Kind, (n: number) => string> = {
  fw: (n) => {
    const c = clock(n);
    return `100 6 tap100i0-IN ${c.day}/${c.month}/${c.year}:${c.hms} +0000 policy DROP: IN=fwbr100i0 OUT=fwbr100i0 MAC=bc:24:11:00:00:01 SRC=192.0.2.${n % 250} DST=198.51.100.7 LEN=60 TTL=47 ID=${(n * 7919) % 65536} DF PROTO=TCP SPT=${1024 + ((n * 31) % 60000)} DPT=${[22, 23, 445, 3389][n % 4]} WINDOW=29200 SYN`;
  },
  svc: (n) => `${clock(n).month} ${clock(n).day} ${clock(n).hms} ${NODE} pveproxy[1234]: worker ${n} finished`,
  task: (n) => `INFO:  ${n % 100}% (${n % 100}.1 GiB of 100.0 GiB) in ${n}s, read: 201.0 MiB/s, write: 180.3 MiB/s`,
};

const proxmox = createHttps({ key: readFileSync(join(dir, "key.pem")), cert }, (req, res) => {
  const path = decodeURIComponent((req.url ?? "").replace(/^\/api2\/json\//, ""));
  const [name = "", query] = path.split("?");
  const kind: Kind | undefined = name.endsWith("firewall/log") ? "fw" : name.endsWith("/syslog") ? "svc" : name.endsWith(`${UPID}/log`) ? "task" : undefined;
  let body: string;
  if (kind) {
    reads++;
    const q = new URLSearchParams(query);
    const skip = Number(q.get("start") ?? 0);
    const limit = Number(q.get("limit") ?? 50);
    const data = [];
    for (let n = skip + 1; n <= Math.min(length, skip + limit); n++) data.push({ n, t: LINE[kind](n) });
    body = JSON.stringify({ data, total: length });
  } else if (name.endsWith(`${UPID}/status`)) body = JSON.stringify({ data: { upid: UPID, node: NODE, type: "vzdump", id: "100", user: "root@pam", status: "running", pid: 1, pstart: 1, starttime: 0x676bc000 } });
  else if (name.endsWith("/services")) body = JSON.stringify({ data: [{ service: "pveproxy", name: "pveproxy", desc: "PVE API Proxy", state: "running" }] });
  else body = fixtures.answer(world, "GET", path) ?? (/(options|config|subscription)$/.test(name) ? '{"data":{}}' : '{"data":[]}');
  setTimeout(() => res.writeHead(200, { "content-type": "application/json" }).end(body), 5);
});
proxmox.listen(0, "127.0.0.1");
await once(proxmox, "listening");

// --- the server, and the phone's link to it -----------------------------------------------------

const hostsFile = join(dir, "hosts.json");
writeFileSync(
  hostsFile,
  JSON.stringify([{ id: "h0", name: NODE, url: `https://localhost:${(proxmox.address() as AddressInfo).port}`, tokenId: "root@pam!bench", tokenSecret: "s", fingerprint: new X509Certificate(cert).fingerprint256.replaceAll(":", "") }]),
);
const config = loadConfig({ HOSTS_FILE: hostsFile, APP_PASSWORD: "correct horse battery", SESSION_SECRET: "0123456789abcdef".repeat(3), DATA_DIR: dir });
const reboot = { read: async () => ({ ...unavailable(1), available: true, required: false, source: "api" }), peek: () => null, invalidate: () => {} };
const hosts = createHostRegistry(config.hosts.map((h) => makeHost(h, { pve: createPve(h), rebootRequired: reboot as never })));
const forecasts = createStorageForecasts();
const backups = createBackupCoverage();
const alerts = createAlerts({ hosts: hosts.list, store: await AlertStore.open(dir, generateVAPIDKeys), vapidSubject: "mailto:bench@example.invalid", forecasts, backups });
const temps = await createTempHistory({ dir, hosts: [] });
const app = createApp({ config, hosts, alerts, forecasts, backups, temps, vnc: async () => ({ id: "0", password: "x" }), distDir: join(ROOT, "dist") });
const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
if (!server.listening) await once(server, "listening");

const bytesPerMs = (MBIT * 1e6) / 8 / 1000;
function pipe(a: Socket, b: Socket, link: { free: number }) {
  a.on("data", (chunk) => {
    link.free = Math.max(link.free, performance.now()) + chunk.length / bytesPerMs;
    setTimeout(() => !b.destroyed && b.write(chunk), link.free + RTT / 2 - performance.now());
  });
  a.on("close", () => setTimeout(() => b.destroy(), RTT));
  a.on("error", () => b.destroy());
}
const down = { free: 0 };
const up = { free: 0 };
const phone = createTcp((client) => {
  const upstream = connect((server.address() as AddressInfo).port, "127.0.0.1");
  client.setNoDelay(true);
  upstream.setNoDelay(true);
  pipe(client, upstream, up);
  pipe(upstream, client, down);
});
phone.listen(0, "127.0.0.1");
await once(phone, "listening");
const BASE = `http://127.0.0.1:${(phone.address() as AddressInfo).port}`;

// --- opening a log ------------------------------------------------------------------------------

const browser = await chromium.launch({ executablePath: chromePath() });

async function open(kind: Kind): Promise<{ ms: number; reads: number; kb: number }> {
  const context = await browser.newContext({ viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true, serviceWorkers: "block" });
  await context.addCookies([{ name: "pp_session", value: signSession(config.sessionKey), domain: "127.0.0.1", path: "/" }]);
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send("Network.enable");
  let bytes = 0;
  cdp.on("Network.loadingFinished", (e) => (bytes += e.encodedDataLength));
  await page.goto(BASE + { fw: "/node?tab=firewall", svc: "/node?tab=logs", task: "/settings" }[kind]);
  const control = kind === "fw" ? page.getByText("Log", { exact: true }).first() : page.locator("select").first();
  if (kind !== "task") await control.waitFor({ timeout: 60_000 });
  // The app reads the other screens ahead when it is idle: that is over before the clock starts.
  let quiet = bytes;
  do {
    quiet = bytes;
    await page.waitForTimeout(2000);
  } while (bytes - quiet > 5000);
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: CPU });
  const wanted = { fw: "\\d+ of [1-9]\\d* lines", svc: "worker \\d+ finished", task: `${length.toLocaleString("en-US")} lines` }[kind];
  const shown = page.evaluate(
    ([kind, wanted]) =>
      new Promise<number>((done) => {
        const go = () => {
          const t0 = performance.now();
          const look = () => (new RegExp(wanted!).test(document.querySelector("main")?.innerText ?? "") ? done(performance.now() - t0) : requestAnimationFrame(look));
          look();
        };
        if (kind === "task") go();
        else document.addEventListener(kind === "fw" ? "click" : "change", go, { once: true, capture: true });
      }),
    [kind, wanted],
  );
  reads = 0;
  bytes = 0;
  if (kind === "fw") await control.click();
  else if (kind === "svc") await control.selectOption("pveproxy");
  else
    await page.evaluate((to) => {
      history.pushState({ idx: 1, key: "bench" }, "", to);
      dispatchEvent(new PopStateEvent("popstate", { state: history.state }));
    }, `/tasks/${encodeURIComponent(UPID)}`);
  const result = { ms: await shown, reads, kb: bytes / 1000 };
  await context.close();
  return result;
}

const median = (list: number[]) => [...list].sort((a, b) => a - b)[list.length >> 1]!;
console.log(`round trip ${RTT} ms, ${MBIT} Mbit/s, page ${CPU}x slower, ${RUNS} runs: median (min-max)`);
for (const kind of KINDS)
  for (length of SIZES) {
    const runs = [];
    for (let i = 0; i < RUNS; i++) runs.push(await open(kind));
    const times = runs.map((r) => Math.round(r.ms));
    console.log(`${kind.padEnd(5)}${String(length).padStart(7)} lines  ${String(median(times)).padStart(6)} ms (${Math.min(...times)}-${Math.max(...times)})  ${median(runs.map((r) => r.reads))} reads of the log  ${Math.round(median(runs.map((r) => r.kb)))} KB${VERBOSE ? `  [${times.join(" ")}]` : ""}`);
  }
process.exit(0);
