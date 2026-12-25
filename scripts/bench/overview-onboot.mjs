// How long GET /api/overview takes while the "start at boot" flags of stopped guests are read, and
// when the whole list of them is in. The real app against a mock Proxmox, polled like All hosts does.
//
//   node scripts/bench/overview-onboot.mjs --guests=1000 --rtt=150
//
// Options: --hosts=1  --guests=1000 (in total, a quarter of them stopped)  --rtt=30 (ms)
//          --seconds=70 (an open page, one poll every 5 s)  --root=<another checkout, installed>
//
// Invented: a config read takes Proxmox 6 ms and cluster/resources 10 ms plus 0.05 ms a guest, on
// three workers. The round trip is added to every answer, so new connections cost less than in life.
import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const arg = (name, fallback) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split("=")[1] ?? fallback;
const ROOT = resolve(arg("root", join(import.meta.dirname, "../..")));
const [HOSTS, GUESTS, RTT, SECONDS] = [["hosts", 1], ["guests", 1000], ["rtt", 30], ["seconds", 70]].map(([n, d]) => Number(arg(n, d)));
const server = (file) => import(join(ROOT, "server/src", file));

const dir = mkdtempSync(join(tmpdir(), "overview-onboot-"));
execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=localhost", "-keyout", join(dir, "key"), "-out", join(dir, "cert")], { stdio: "ignore" });
const tls = { key: readFileSync(join(dir, "key")), cert: readFileSync(join(dir, "cert")) };
const fingerprint = new X509Certificate(tls.cert).fingerprint256;

const perHost = Math.floor(GUESTS / HOSTS);
const guests = Array.from({ length: perHost }, (_, i) => ({ type: "lxc", vmid: 100 + i, node: "pve1", name: `ct-${100 + i}`, status: i % 4 ? "running" : "stopped", template: 0 }));
const stopped = HOSTS * guests.filter((g) => g.status === "stopped").length;
const reads = { config: 0, other: 0 };

function mockHost() {
  let busy = 0;
  const waiting = [];
  return createServer(tls, async (req, res) => {
    const path = req.url.replace("/api2/json/", "");
    const config = path.endsWith("/config");
    reads[config ? "config" : "other"]++;
    if (busy === 3) await new Promise((go) => waiting.push(go));
    else busy++;
    await sleep(config ? 6 : path === "cluster/resources" ? 10 + perHost * 0.05 : 10);
    if (waiting.length) waiting.shift()();
    else busy--;
    await sleep(RTT);
    const data = config
      ? { onboot: 1 }
      : path === "cluster/resources"
        ? [{ type: "node", node: "pve1", status: "online" }, ...guests]
        : path === "cluster/status"
          ? [{ type: "node", name: "pve1", local: 1 }]
          : {};
    res.setHeader("content-type", "application/json").end(JSON.stringify({ data }));
  });
}

const hostList = [];
for (let i = 0; i < HOSTS; i++) {
  const mock = mockHost();
  await new Promise((done) => mock.listen(0, "127.0.0.1", done));
  hostList.push({ id: `h${i}`, name: `h${i}`, url: `https://localhost:${mock.address().port}`, tokenId: "root@pam!bench", tokenSecret: "secret", fingerprint });
}
writeFileSync(join(dir, "hosts.json"), JSON.stringify(hostList));

const [{ createApp }, { loadConfig }, { createHostRegistry, makeHost }, { createPve }, { signSession }] = await Promise.all(["app.ts", "config.ts", "hosts.ts", "pve.ts", "session.ts"].map(server));
const config = loadConfig({ HOSTS_FILE: join(dir, "hosts.json"), APP_PASSWORD: "correct horse battery", SESSION_SECRET: "0123456789abcdef".repeat(3), DATA_DIR: dir });
const reboot = { read: async () => ({ available: true, required: false }), peek: () => ({ available: true, required: false }), invalidate() {} };
const app = createApp({ config, hosts: createHostRegistry(config.hosts.map((h) => makeHost(h, { pve: createPve(h), rebootRequired: reboot }))), vnc: async () => ({ id: "0", password: "x" }), distDir: "/nonexistent" });
const headers = { cookie: `pp_session=${signSession(config.sessionKey)}` };

const start = performance.now();
const took = [];
let complete = null;
for (let at = 0; at < SECONDS * 1000; at += 5000) {
  await sleep(Math.max(0, start + at - performance.now()));
  const asked = performance.now();
  const { hosts } = await (await app.request("/api/overview", { headers })).json();
  took.push(Math.round(performance.now() - asked));
  if (complete === null && hosts.reduce((n, h) => n + (h.stoppedOnboot?.length ?? 0), 0) === stopped) complete = (performance.now() - start) / 1000;
}
console.log(`${HOSTS} host(s), ${GUESTS} guests (${stopped} stopped), ${RTT} ms round trip, ${SECONDS} s`);
console.log(`  each poll, ms:        ${took.join(" ")}`);
console.log(`  first / worst later:  ${took[0]} / ${Math.max(...took.slice(1))} ms`);
console.log(`  whole list after:     ${complete === null ? "never" : `${complete.toFixed(1)} s`}`);
console.log(`  Proxmox requests:     ${reads.config} config, ${reads.other} other`);
rmSync(dir, { recursive: true });
process.exit(0);
