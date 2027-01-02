// The first visit after a server start: the real server over the built dist/, a mock Proxmox, and
// Home opened in a real Chromium at phone size with an empty cache.
//
//   pnpm build && node scripts/bench/first-visit.mjs
//
// Options: --root=<other checkout, built> (compare before and after)  --runs=7
//          --quota=25% (CPU limit of the server, needs systemd-run --user)
//          --net=none|1600|400 (kbit/s down, with 150 and 400 ms round trips)
//
// Median (min-max) of the runs, each with a new server and browser context:
//   start    process start until the server listens, and its processor time by then
//   ready    navigation start until Home shows a guest count
//   cpu      processor time of the server from the visit until it is idle again
//   busy     how long after navigation start the server last worked
//   static   bytes of the SPA's files as sent, and their encodings
import { execFileSync, spawn } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:https";
import { createServer as createTcp } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium } from "playwright-core";
import * as fixtures from "./fixtures-server.ts";

const arg = (name, fallback) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const ROOT = resolve(arg("root", join(import.meta.dirname, "../..")));
const RUNS = Number(arg("runs", "7"));
const QUOTA = arg("quota", "");
const NET = arg("net", "none");
if (!existsSync(join(ROOT, "dist/index.html"))) throw new Error("No dist/: run pnpm build first");

function chromePath() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const cache = join(homedir(), ".cache", "ms-playwright");
  for (const d of readdirSync(cache).filter((x) => /^chromium-\d+$/.test(x)).sort().reverse()) {
    const p = join(cache, d, "chrome-linux64", "chrome");
    if (existsSync(p)) return p;
  }
  throw new Error("No Chromium found; set CHROME_PATH");
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((r) => { const s = createTcp().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => r(port)); }); });
/** Processor time of a process in ms (Linux, 100 ticks a second). */
const cpuOf = (pid) => { const f = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" "); return (Number(f[11]) + Number(f[12])) * 10; };

const dir = mkdtempSync(join(tmpdir(), "pp-first-visit-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2", "-subj", "/CN=localhost", "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem")], { stdio: "ignore" });
const cert = readFileSync(join(dir, "cert.pem"));
const world = fixtures.makeWorld();
const pve = createServer({ key: readFileSync(join(dir, "key.pem")), cert }, (req, res) => {
  const body = fixtures.answer(world, req.method, req.url.replace(/^\/api2\/json\//, ""));
  setTimeout(() => res.writeHead(body === undefined ? 501 : 200, { "content-type": "application/json" }).end(body ?? '{"data":null}'), 5);
});
await new Promise((r) => pve.listen(0, "127.0.0.1", r));
const fingerprint = new X509Certificate(cert).fingerprint256.replaceAll(":", "");
writeFileSync(join(dir, "hosts.json"), JSON.stringify(fixtures.NODES.map((n, i) => ({ id: `h${i}`, name: n, url: `https://localhost:${pve.address().port}`, tokenId: "root@pam!bench", tokenSecret: "s", fingerprint }))));

const password = "correct horse battery";
const secret = "0123456789abcdef".repeat(3);
const { deriveSessionKey } = await import(join(ROOT, "server/src/config.ts"));
const { COOKIE_NAME, signSession } = await import(join(ROOT, "server/src/session.ts"));
const session = signSession(deriveSessionKey(secret, password), Math.floor(Date.now() / 1000), "password", "s1");

const browser = await chromium.launch({ executablePath: chromePath() });
const results = [];
for (let n = 0; n < RUNS; n++) {
  const port = await freePort();
  const { XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS, PATH } = process.env;
  const env = { PATH, XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS, HOME: dir, HOSTS_FILE: join(dir, "hosts.json"), APP_PASSWORD: password, SESSION_SECRET: secret, HOST: "127.0.0.1", PORT: String(port), DATA_DIR: join(dir, `data${n}`) };
  const node = [process.execPath, join(ROOT, "server/src/index.ts")];
  // --scope: systemd-run becomes the server, so the process id is the server's.
  const command = QUOTA ? ["systemd-run", "--user", "--scope", "--quiet", "-p", `CPUQuota=${QUOTA}`, ...node] : node;
  const spawned = performance.now();
  const server = spawn(command[0], command.slice(1), { env, stdio: ["ignore", "pipe", "pipe"] });
  const exited = new Promise((r) => server.on("exit", r));
  await new Promise((ok, fail) => {
    let log = "";
    const on = (d) => { log += d; if (log.includes("PocketPVE on")) ok(); };
    server.stdout.on("data", on);
    server.stderr.on("data", on);
    exited.then(() => fail(new Error(log)));
  });
  const startMs = performance.now() - spawned;
  const startCpu = cpuOf(server.pid);
  // Its own work first, which is not the visit's: the alerts look at every host 5 s after the
  // start (alerts/service.ts), and then it must have been idle for a second.
  await sleep(6000);
  for (let seen = -1, idle = 0; idle < 5; ) { await sleep(200); const now = cpuOf(server.pid); idle = now - seen <= 10 ? idle + 1 : 0; seen = now; }

  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: "block" });
  await context.addCookies([{ name: COOKIE_NAME, value: session, url: `http://127.0.0.1:${port}` }]);
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send("Network.enable");
  if (NET !== "none") await cdp.send("Network.emulateNetworkConditions", { offline: false, latency: NET === "400" ? 400 : 150, downloadThroughput: (Number(NET) * 1000) / 8, uploadThroughput: (Number(NET) * 500) / 8 });
  const files = new Map();
  cdp.on("Network.responseReceived", ({ requestId, response }) => {
    if (!new URL(response.url).pathname.startsWith("/api/") && response.url.startsWith("http")) files.set(requestId, { encoding: response.headers["content-encoding"] ?? response.headers["Content-Encoding"] ?? "plain", bytes: 0 });
  });
  cdp.on("Network.loadingFinished", ({ requestId, encodedDataLength }) => { if (files.has(requestId)) files.get(requestId).bytes = encodedDataLength; });

  const before = cpuOf(server.pid);
  const start = performance.now();
  let last = before;
  let busy = 0;
  let watching = true;
  const watch = (async () => {
    while (watching) {
      await sleep(50);
      const now = cpuOf(server.pid);
      if (now > last) [last, busy] = [now, performance.now() - start];
    }
  })();
  await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "commit" });
  await page.waitForFunction(() => /\d+ of \d+ guests running/.test(document.body?.innerText ?? ""), null, { polling: "raf", timeout: 120_000 });
  const ready = await page.evaluate(() => performance.now());
  const sent = [...files.values()];
  await page.close(); // no more polling: what is left is the server's own work
  while (performance.now() - start - Math.max(busy, ready) < 2000) await sleep(100);
  watching = false;
  await watch;
  results.push({ startMs, startCpu, ready, cpu: last - before, busy, bytes: sent.reduce((s, f) => s + f.bytes, 0), encodings: [...new Set(sent.map((f) => f.encoding))].sort().join("+"), files: sent.length });
  await context.close();
  server.kill("SIGTERM");
  await exited;
}
await browser.close();
pve.close();
pve.closeAllConnections();
const stat = (key) => { const v = results.map((r) => r[key]).sort((a, b) => a - b); return `${Math.round(v[v.length >> 1])} (${Math.round(v[0])}-${Math.round(v.at(-1))})`; };
console.log(`quota ${QUOTA || "none"}, net ${NET}, ${RUNS} runs: start ${stat("startMs")} ms, ${stat("startCpu")} ms cpu | ready ${stat("ready")} ms | cpu ${stat("cpu")} ms | busy ${stat("busy")} ms | static ${stat("bytes")} B in ${results[0].files} files, ${results[0].encodings}`);
