// Searching for an IP address on Guests: the real server over the built dist/, the app in a real
// Chromium at phone size, and a mock Proxmox where some guest agents do not answer.
//
//   pnpm build && node scripts/bench/address-search.mjs
//
// Options: --root=<other checkout, built> (compare before and after)  --runs=5
//          --guests=20 (half containers, half VMs)  --silent=2 (VMs whose agent does not answer)
//
// Every search is in a newly opened app, for the address of the last VM, which stands in line behind
// the silent ones. Reported: time until its row names the address, when "No guest matches" stood there
// before that, requests of the page, and guests the server asked (all reads are waited for).
//
// Invented: a container answers in 40 ms, an agent in 60 ms, and a silent one fails after 3 s. The
// server's clock is moved on 6 minutes between searches, past the 5 minutes an answer is fresh.
import { execFileSync, spawn } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:https";
import { createServer as createTcp } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright-core";
import { chromePath } from "../../web/scripts/lib.mjs";

const arg = (name, fallback) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const ROOT = resolve(arg("root", join(import.meta.dirname, "../..")));
const [RUNS, GUESTS, SILENT] = [arg("runs", "5"), arg("guests", "20"), arg("silent", "2")].map(Number);
const GIVE_UP_MS = 15_000;
const server = (file) => import(pathToFileURL(join(ROOT, "server/src", file)).href);
const { signSession } = await server("session.ts");
const { loadConfig } = await server("config.ts");

const dir = mkdtempSync(join(tmpdir(), "pp-search-"));
let app;
process.on("exit", () => {
  app?.kill("SIGKILL");
  rmSync(dir, { recursive: true, force: true });
});

// --- the mock Proxmox -----------------------------------------------------------------------
execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2", "-subj", "/CN=localhost", "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem")], { stdio: "ignore" });
const cert = readFileSync(join(dir, "cert.pem"));
const last = 100 + GUESTS - 1;
const addressOf = new Map(Array.from({ length: GUESTS }, (_, i) => [100 + i, `192.0.2.${100 + i}`]));
const resources = [
  { id: "node/pve", type: "node", node: "pve", status: "online", cpu: 0.1, maxcpu: 8, mem: 3e10, maxmem: 6e10, uptime: 1e6 },
  ...[...addressOf.keys()].map((vmid) => {
    const type = vmid % 2 ? "qemu" : "lxc";
    return { id: `${type}/${vmid}`, type, vmid, node: "pve", name: `guest-${vmid}`, status: "running", cpu: 0.01, maxcpu: 2, mem: 1e9, maxmem: 2e9, uptime: 1e5 };
  }),
];
const fixed = { "cluster/resources": resources, "cluster/status": [{ type: "node", name: "pve", local: 1, online: 1 }], version: { version: "9.1.0", release: "9.1" } };
let reads = 0;
const pve = createServer({ key: readFileSync(join(dir, "key.pem")), cert }, (req, res) => {
  const send = (ms, status, data) => setTimeout(() => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ data })), ms);
  const path = req.url.replace("/api2/json/", "").split("?")[0];
  const guest = /\/(\d+)\/(interfaces|agent\/network-get-interfaces)$/.exec(path);
  if (!guest) return send(20, 200, fixed[path] ?? []);
  reads++;
  const vmid = Number(guest[1]);
  const address = addressOf.get(vmid);
  if (guest[2] === "interfaces") return send(40, 200, [{ name: "eth0", inet: `${address}/24` }]);
  if ((vmid - 101) / 2 < SILENT) return send(3000, 500, null);
  send(60, 200, { result: [{ name: "eth0", "ip-addresses": [{ "ip-address": address }] }] });
}).listen(0, "127.0.0.1");
await once(pve, "listening");

// --- the server -----------------------------------------------------------------------------
const probe = createTcp().listen(0, "127.0.0.1");
await once(probe, "listening");
const { port } = probe.address();
probe.close();
await once(probe, "close");
const env = {
  PVE_URL: `https://localhost:${pve.address().port}`,
  PVE_TOKEN_ID: "root@pam!bench",
  PVE_TOKEN_SECRET: "s",
  PVE_FINGERPRINT: new X509Certificate(cert).fingerprint256.replaceAll(":", ""),
  APP_PASSWORD: "correct horse battery",
  SESSION_SECRET: "0123456789abcdef".repeat(3),
  DATA_DIR: dir,
  HOST: "127.0.0.1",
  PORT: String(port),
};
writeFileSync(join(dir, "clock.mjs"), `const real = Date.now; let skew = 0; Date.now = () => real() + skew; process.on("SIGUSR2", () => { skew += 6 * 60_000; });`);
app = spawn(process.execPath, ["--import", join(dir, "clock.mjs"), join(ROOT, "server/src/index.ts")], { cwd: dir, env: { PATH: process.env.PATH, HOME: dir, ...env }, stdio: ["ignore", "pipe", "inherit"] });
await new Promise((r) => app.stdout.on("data", (d) => String(d).includes("PocketPVE on") && r()));
const origin = `http://127.0.0.1:${port}`;
const cookie = { name: "pp_session", value: signSession(loadConfig(env).sessionKey), url: origin };

// --- the searches ---------------------------------------------------------------------------
const browser = await chromium.launch({ executablePath: chromePath() });

async function search() {
  const address = addressOf.get(last);
  const context = await browser.newContext({ viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true });
  await context.addCookies([cookie]);
  const page = await context.newPage();
  await page.goto(`${origin}/guests`);
  await page.getByText("guest-100").first().waitFor();
  let requests = 0;
  page.on("request", (r) => r.url().includes("guests/find?addresses=1") && requests++);
  const before = reads;
  await page.getByRole("searchbox", { name: "Search guests" }).fill(address);
  const start = performance.now();
  const since = () => performance.now() - start;
  const seen = (text) => page.getByText(text).first().waitFor({ timeout: GIVE_UP_MS }).then(since, () => null);
  const none = seen("No guest matches");
  const ms = await seen(address);
  if (ms !== null && !(await page.getByText(`guest-${last}`).count())) throw new Error("the address stands on another guest");
  // Until every read is in, and the page had time to ask once more.
  for (let was = -1; was !== reads; ) {
    was = reads;
    await page.waitForTimeout(3400);
  }
  const out = { ms, requests, reads: reads - before };
  await context.close();
  return { ...out, none: await none };
}

const time = (ms) => (ms === null ? `not within ${GIVE_UP_MS / 1000} s` : `${ms.toFixed(0)} ms`);
const show = (r) => `${time(r.ms)}${r.none === null ? "" : `, "No guest matches" at ${time(r.none)}`}; ${r.requests} requests, ${r.reads} guests asked`;
console.log(`${GUESTS} guests, ${SILENT} silent agents (${ROOT})`);
console.log(`  first search after a start:       ${show(await search())}`);
const again = [];
for (let i = 0; i < RUNS; i++) {
  app.kill("SIGUSR2");
  again.push(await search());
}
again.sort((a, b) => (a.ms ?? Infinity) - (b.ms ?? Infinity));
console.log(`  6 minutes after the last, median: ${show(again[RUNS >> 1])} (${time(again[0].ms)} to ${time(again.at(-1).ms)})`);
app.kill("SIGUSR2");
addressOf.set(last, "192.0.2.250");
console.log(`  the same, the address is new:     ${show(await search())}`);
await browser.close();
process.exit(0);
