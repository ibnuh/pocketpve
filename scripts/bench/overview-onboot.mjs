// How long GET /api/overview takes while the "start at boot" flags of stopped guests are read, and
// when the whole list of them is in. The real app against a mock Proxmox, polled like All hosts does.
//
//   node scripts/bench/overview-onboot.mjs --guests=1000 --rtt=150
//
// Options: --hosts=1  --guests=1000 (in total, a quarter of them stopped)  --rtt=30 (ms)
//          --seconds=70 (an open page)  --every=5000 (ms between polls; 100 tells to 0.1 s when the
//          whole list is in, and prints no single polls)  --root=<another checkout, installed>
//
// Invented: a config read takes Proxmox 6 ms and cluster/resources 10 ms plus 0.05 ms a guest. As in
// pveproxy, each connection belongs to one of three workers, which does one call at a time, and the
// next request of a connection is looked at when the last one is answered. Every connection goes
// through a proxy that adds the round trip, to its TCP and TLS handshakes too.
import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:https";
import { connect, createServer as createTcp } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const arg = (name, fallback) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split("=")[1] ?? fallback;
const ROOT = resolve(arg("root", join(import.meta.dirname, "../..")));
const [HOSTS, GUESTS, RTT, SECONDS, EVERY] = [["hosts", 1], ["guests", 1000], ["rtt", 30], ["seconds", 70], ["every", 5000]].map(([n, d]) => Number(arg(n, d)));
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
  /** Each worker's last call, and the worker of each connection. */
  const workers = [0, 1, 2].map(() => Promise.resolve());
  const workerOf = new WeakMap();
  let connections = 0;
  const mock = createServer(tls, async (req, res) => {
    const path = req.url.replace("/api2/json/", "");
    const config = path.endsWith("/config");
    reads[config ? "config" : "other"]++;
    const w = workerOf.get(req.socket);
    await (workers[w] = workers[w].then(() => sleep(config ? 6 : path === "cluster/resources" ? 10 + perHost * 0.05 : 10)));
    const data = config
      ? { onboot: 1 }
      : path === "cluster/resources"
        ? [{ type: "node", node: "pve1", status: "online" }, ...guests]
        : path === "cluster/status"
          ? [{ type: "node", name: "pve1", local: 1 }]
          : {};
    res.setHeader("content-type", "application/json").end(JSON.stringify({ data }));
  });
  mock.on("secureConnection", (socket) => workerOf.set(socket, connections++ % 3));
  return mock.listen(0, "127.0.0.1");
}

/** Half a round trip each way, and one before the first byte, for the TCP handshake. */
function farAway(mock) {
  const front = createTcp((a) => {
    const b = connect(mock.address().port, "127.0.0.1");
    const pass = (from, to) => {
      from.setNoDelay();
      from.on("data", (d) => setTimeout(() => to.writable && to.write(d), RTT / 2));
      from.on("close", () => setTimeout(() => to.destroy(), RTT / 2));
      from.on("error", () => {});
    };
    setTimeout(() => (pass(a, b), pass(b, a)), RTT);
  });
  return front.listen(0, "127.0.0.1");
}

const hostList = [];
for (let i = 0; i < HOSTS; i++) {
  const mock = mockHost();
  await once(mock, "listening");
  const front = farAway(mock);
  await once(front, "listening");
  hostList.push({ id: `h${i}`, name: `h${i}`, url: `https://localhost:${front.address().port}`, tokenId: "root@pam!bench", tokenSecret: "secret", fingerprint });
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
for (let at = 0; at < SECONDS * 1000; at += EVERY) {
  await sleep(Math.max(0, start + at - performance.now()));
  const asked = performance.now();
  const { hosts } = await (await app.request("/api/overview", { headers })).json();
  took.push(Math.round(performance.now() - asked));
  if (complete === null && hosts.reduce((n, h) => n + (h.stoppedOnboot?.length ?? 0), 0) === stopped) complete = (performance.now() - start) / 1000;
}
console.log(`${HOSTS} host(s), ${GUESTS} guests (${stopped} stopped), ${RTT} ms round trip, ${SECONDS} s`);
if (EVERY >= 1000) console.log(`  each poll, ms:        ${took.join(" ")}`);
console.log(`  first / worst later:  ${took[0]} / ${Math.max(...took.slice(1))} ms`);
console.log(`  whole list after:     ${complete === null ? "never" : `${complete.toFixed(1)} s`}`);
console.log(`  Proxmox requests:     ${reads.config} config, ${reads.other} other`);
rmSync(dir, { recursive: true });
process.exit(0);
