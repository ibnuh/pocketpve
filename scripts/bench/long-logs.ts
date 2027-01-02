// How long a log takes to open on a phone: firewall, service and running task's log.
//
//   pnpm build && node scripts/bench/long-logs.ts            short and long logs of each kind
//   node scripts/bench/long-logs.ts --root=../other-checkout  measure another built checkout
//
// Options: --what=open,follow,filter  --kinds=fw,svc,task,done  --lines=300,5000,20000  --runs=5
//          --rtt=150 (ms, phone to server)  --mbit=1.6  --cpu=4 (slowdown of the page)
//          --noisy (task lines that hardly compress)  --scan=12000 (ms Proxmox takes for a read)
//          --verbose (every run)
//
// The built app runs in Chromium at phone size behind a TCP proxy with the latency and bandwidth
// of a phone's link. The server is the real one, and its Proxmox a mock over TLS that pages a log
// as PVE does. All lines are invented; no host is contacted.
//
// open: from the tap (or the choice of a service) until the first lines are on screen ("first"; of a
//   running task its newest) and until all lines are there ("all"). `task` is running, `done` ended.
//   Infinity: the app gave up.
// follow: what the page computes while a running task (or a followed service) writes a line a second,
//   less what it computes while nothing is written, per line, and how much Proxmox goes through.
// filter: what each key in the task log's search box costs, and the longest the page did not answer.
import { execFileSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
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
const NOISY = process.argv.includes("--noisy");
const SCAN = Number(arg("scan", "5"));
const WHAT = arg("what", "open").split(",");
type Kind = "fw" | "svc" | "task" | "done";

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
let scanned = 0;
let ended = false;

const start = Date.now() - 20 * 3_600_000;
const pad = (n: number) => String(n).padStart(2, "0");
const clock = (n: number) => {
  const d = new Date(start + n * 1000);
  return { day: pad(d.getDate()), month: d.toLocaleString("en", { month: "short" }), year: d.getFullYear(), hms: `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` };
};
const LINE: Record<Exclude<Kind, "done">, (n: number) => string> = {
  fw: (n) => {
    const c = clock(n);
    return `100 6 tap100i0-IN ${c.day}/${c.month}/${c.year}:${c.hms} +0000 policy DROP: IN=fwbr100i0 OUT=fwbr100i0 MAC=bc:24:11:00:00:01 SRC=192.0.2.${n % 250} DST=198.51.100.7 LEN=60 TTL=47 ID=${(n * 7919) % 65536} DF PROTO=TCP SPT=${1024 + ((n * 31) % 60000)} DPT=${[22, 23, 445, 3389][n % 4]} WINDOW=29200 SYN`;
  },
  svc: (n) => `${clock(n).month} ${clock(n).day} ${clock(n).hms} ${NODE} pveproxy[1234]: worker ${n} finished`,
  task: (n) => `INFO:  ${n % 100}% (${n % 100}.1 GiB of 100.0 GiB) in ${n}s, read: 201.0 MiB/s, write: 180.3 MiB/s${NOISY ? ` ${createHash("sha1").update(String(n)).digest("base64url").slice(0, 22)}` : ""}`,
};

/** Lines are made once, ahead of the clock: making a date takes longer than sending it. */
const made: Partial<Record<Exclude<Kind, "done">, string[]>> = {};
function lineOf(kind: Exclude<Kind, "done">, n: number): string {
  const list = (made[kind] ??= [""]);
  while (list.length <= n) list.push(LINE[kind](list.length));
  return list[n]!;
}

const proxmox = createHttps({ key: readFileSync(join(dir, "key.pem")), cert }, (req, res) => {
  const path = decodeURIComponent((req.url ?? "").replace(/^\/api2\/json\//, ""));
  const [name = "", query] = path.split("?");
  const kind: Exclude<Kind, "done"> | undefined = name.endsWith("firewall/log") ? "fw" : name.endsWith("/syslog") ? "svc" : name.endsWith(`${UPID}/log`) ? "task" : undefined;
  let body: string;
  if (kind) {
    reads++;
    const q = new URLSearchParams(query);
    const skip = Number(q.get("start") ?? 0);
    const limit = Number(q.get("limit") ?? 50);
    // The period a service's log is asked for; each line here is a second after the one before.
    const since = kind === "svc" && / /.test(q.get("since") ?? "") ? Math.max(0, Math.ceil((new Date(q.get("since")!.replace(" ", "T")).getTime() - start) / 1000) - 1) : 0;
    const there = Math.max(0, length - since);
    scanned += there; // Proxmox reads all of it to count the lines
    const data = [];
    for (let n = skip + 1; n <= Math.min(there, skip + limit); n++) data.push({ n, t: lineOf(kind, n + since) });
    body = JSON.stringify({ data, total: there });
  } else if (name.endsWith(`${UPID}/status`)) body = JSON.stringify({ data: { upid: UPID, node: NODE, type: "vzdump", id: "100", user: "root@pam", ...(ended ? { status: "stopped", exitstatus: "OK" } : { status: "running" }), pid: 1, pstart: 1, starttime: 0x676bc000 } });
  else if (name.endsWith("/services")) body = JSON.stringify({ data: [{ service: "pveproxy", name: "pveproxy", desc: "PVE API Proxy", state: "running" }] });
  else body = fixtures.answer(world, "GET", path) ?? (/(options|config|subscription)$/.test(name) ? '{"data":{}}' : '{"data":[]}');
  setTimeout(() => res.writeHead(200, { "content-type": "application/json" }).end(body), kind ? SCAN : 5);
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

const PACKET = 1448;
const rate = (mbit: number) => (mbit * 1e6) / 8 / 1000;
/** The app itself comes over a link that is not too slow, and the log over the one asked for. */
let bytesPerMs = rate(Math.max(1.6, MBIT));
function pipe(a: Socket, b: Socket, link: { free: number }) {
  const queue: Buffer[] = [];
  // The next in line, not the timer's own: timers a fraction of a millisecond apart can fire in the other order.
  const deliver = () => {
    const packet = queue.shift()!;
    if (!b.destroyed) b.write(packet);
  };
  a.on("data", (chunk) => {
    // In packets, each when its last byte has crossed the link: the page can use the first ones early.
    for (let at = 0; at < chunk.length; at += PACKET) {
      const packet = chunk.subarray(at, at + PACKET);
      link.free = Math.max(link.free, performance.now()) + packet.length / bytesPerMs;
      queue.push(packet);
      setTimeout(deliver, link.free + RTT / 2 - performance.now());
    }
  });
  // After what is still on the way.
  a.on("close", () => setTimeout(() => b.destroy(), Math.max(0, link.free - performance.now()) + RTT));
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

/** A page of the app, idle on the screen before the log. */
async function visit(kind: Kind) {
  bytesPerMs = rate(Math.max(1.6, MBIT));
  down.free = up.free = 0;
  lineOf(kind === "done" ? "task" : kind, length + 100);
  ended = kind === "done";
  const context = await browser.newContext({ viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true, serviceWorkers: "block" });
  await context.addCookies([{ name: "pp_session", value: signSession(config.sessionKey), domain: "127.0.0.1", path: "/" }]);
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send("Network.enable");
  const net = { bytes: 0 };
  cdp.on("Network.dataReceived", (e) => (net.bytes += e.encodedDataLength));
  await page.goto(BASE + { fw: "/node?tab=firewall", svc: "/node?tab=logs", task: "/settings", done: "/settings" }[kind]);
  const control = kind === "fw" ? page.getByText("Log", { exact: true }).first() : page.locator("select").first();
  if (kind === "fw" || kind === "svc") await control.waitFor({ timeout: 60_000 });
  // The app reads the other screens ahead when it is idle: that is over before the clock starts.
  let quiet = net.bytes;
  do {
    quiet = net.bytes;
    await page.waitForTimeout(1500);
  } while (net.bytes - quiet > 5000);
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: CPU });
  const act = async () => {
    bytesPerMs = rate(MBIT);
    if (kind === "fw") await control.click();
    else if (kind === "svc") await control.selectOption("pveproxy");
    else
      await page.evaluate((to) => {
        history.pushState({ idx: 1, key: "bench" }, "", to);
        dispatchEvent(new PopStateEvent("popstate", { state: history.state }));
      }, `/tasks/${encodeURIComponent(UPID)}`);
  };
  return { context, page, cdp, net, act };
}

async function open(kind: Kind): Promise<{ first: number; all: number; reads: number; kb: number }> {
  const { context, page, net, act } = await visit(kind);
  const count = length.toLocaleString("en-US");
  const shown = page.evaluate(
    ([kind, first, all]) =>
      new Promise<{ first: number; all: number }>((done) => {
        const go = () => {
          const t0 = performance.now();
          let seen = 0;
          const look = () => {
            const main = document.querySelector("main");
            const text = main?.innerText ?? "";
            const now = performance.now() - t0;
            if (!seen && new RegExp(first!).test(text)) seen = now;
            if (seen && new RegExp(all!).test(text) && !main?.querySelector("[aria-busy=true]")) done({ first: seen, all: now });
            else if (/Could not load|\nRetry(\n|$)/.test(text)) done({ first: seen || Infinity, all: Infinity });
            else requestAnimationFrame(look);
          };
          look();
        };
        if (kind === "task" || kind === "done") go();
        else document.addEventListener(kind === "fw" ? "click" : "change", go, { once: true, capture: true });
      }),
    {
      fw: [kind, "[1-9]\\d* of [1-9]\\d* lines", `${Math.min(length, 1500)} of ${Math.min(length, 1500)} lines`],
      svc: [kind, `worker ${length} finished`, `worker ${length} finished`],
      // The newest line of a running task has the last line's time in it, the oldest of an ended one the first's.
      task: [kind, `in ${length}s,`, `${count} lines`],
      done: [kind, "in 1s,", `${count} lines`],
    }[kind] as [string, string, string],
  );
  reads = 0;
  net.bytes = 0;
  await act();
  const times = await shown;
  const result = { ...times, reads, kb: net.bytes / 1000 };
  await context.close();
  return result;
}

/** A task's log with every line loaded, at the cost of some taps on "Load more". */
async function loaded(kind: "task" | "done" | "svc") {
  const v = await visit(kind);
  await v.act();
  if (kind === "svc") await v.page.getByRole("button", { name: /^Follow/ }).click();
  const whole = v.page.getByText(new RegExp(`^${length.toLocaleString("en-US")} lines$`)).first();
  const more = v.page.getByRole("button", { name: "Load more lines" });
  while (kind !== "svc") {
    await whole.or(more).first().waitFor({ timeout: 60_000 });
    if (!(await more.isVisible())) break;
    await more.click();
    await v.page.waitForTimeout(1500);
  }
  await v.page.waitForTimeout(3000);
  /** Time of the main thread since the page began, in ms. */
  const busy = async () => {
    const { metrics } = await v.cdp.send("Performance.getMetrics");
    return 1000 * metrics.find((m) => m.name === "TaskDuration")!.value;
  };
  await v.cdp.send("Performance.enable");
  return { ...v, busy };
}

const FOLLOWED = 8;
async function follow(kind: "task" | "svc") {
  const { context, page, net, busy } = await loaded(kind);
  const over = async (write: boolean) => {
    const before = [await busy(), net.bytes, scanned] as const;
    for (let i = 0; i < FOLLOWED; i++) {
      if (write) length++;
      await page.waitForTimeout(1000);
    }
    return [(await busy()) - before[0], net.bytes - before[1], scanned - before[2]] as const;
  };
  const idle = await over(false);
  const busyWith = await over(true);
  length -= FOLLOWED;
  await context.close();
  return { ms: (busyWith[0] - idle[0]) / FOLLOWED, idle: idle[0] / FOLLOWED, bytes: (busyWith[1] - idle[1]) / FOLLOWED, scanned: busyWith[2] / FOLLOWED };
}

const TYPED = "s, read";
async function filter() {
  const { context, page, busy } = await loaded("done");
  await page.getByRole("button", { name: "Search log" }).click();
  await page.evaluate(() => {
    const w = window as unknown as { __tasks: number[] };
    w.__tasks = [];
    new PerformanceObserver((l) => w.__tasks.push(...l.getEntries().map((e) => e.duration))).observe({ type: "longtask" });
  });
  await page.waitForTimeout(500);
  const before = await busy();
  for (const key of TYPED) {
    await page.keyboard.press(key === " " ? "Space" : key);
    await page.waitForTimeout(400);
  }
  const ms = ((await busy()) - before) / TYPED.length;
  const longest = await page.evaluate(() => Math.max(0, ...(window as unknown as { __tasks: number[] }).__tasks));
  await context.close();
  return { ms, longest };
}

const median = (list: number[]) => [...list].sort((a, b) => a - b)[list.length >> 1]!;
const spread = (list: number[], digits = 0) => `${median(list).toFixed(digits)} (${Math.min(...list).toFixed(digits)}-${Math.max(...list).toFixed(digits)})`;
const repeat = async <T>(run: () => Promise<T>) => {
  const runs: T[] = [];
  for (let i = 0; i < RUNS; i++) runs.push(await run());
  return runs;
};
console.log(`round trip ${RTT} ms, ${MBIT} Mbit/s, page ${CPU}x slower, ${RUNS} runs: median (min-max)`);
if (WHAT.includes("open"))
  for (const kind of KINDS)
    for (length of SIZES) {
      const runs = await repeat(() => open(kind));
      console.log(`${kind.padEnd(5)}${String(length).padStart(7)} lines  first ${spread(runs.map((r) => r.first))} ms  all ${spread(runs.map((r) => r.all))} ms  ${median(runs.map((r) => r.reads))} reads of the log  ${Math.round(median(runs.map((r) => r.kb)))} KB${VERBOSE ? `  [${runs.map((r) => Math.round(r.all)).join(" ")}]` : ""}`);
    }
if (WHAT.includes("follow"))
  for (const kind of KINDS.filter((k) => k === "task" || k === "svc"))
    for (length of SIZES) {
      const runs = await repeat(() => follow(kind));
      console.log(`follow ${kind.padEnd(5)}${String(length).padStart(6)} lines  ${spread(runs.map((r) => r.ms), 1)} ms per new line  ${spread(runs.map((r) => r.idle), 1)} ms per second without one  ${Math.round(median(runs.map((r) => r.bytes)))} bytes per line  ${Math.round(median(runs.map((r) => r.scanned)))} lines read by Proxmox a second`);
    }
if (WHAT.includes("filter"))
  for (length of SIZES) {
    const runs = await repeat(filter);
    console.log(`filter${String(length).padStart(6)} lines  ${spread(runs.map((r) => r.ms), 1)} ms per key  longest task ${spread(runs.map((r) => r.longest))} ms`);
  }
process.exit(0);
