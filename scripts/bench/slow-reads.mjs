// What slow reads of a host (a silent guest agent, storage on a dead NAS) do to everything else that
// is asked of it: Home's poll and a Start tap. The real server and its Proxmox client over TLS,
// against a mock Proxmox. No build and no browser needed.
//
//   node scripts/bench/slow-reads.mjs
//
// Options: --root=<other checkout, installed> (compare before and after)
//          --only=home|sweep|offline|healthy (one part)  --runs=5
//          --workers=3 (calls the mock's pvedaemon does at a time, 0: no limit)  --rtt=0,80 (healthy part)
//
// home:    20 VMs with silent agents: nothing else, an address search, three guest pages with it, and
//          storage on a dead NAS too. Home's three reads every 2 s and a Start tap 0.5 s after each.
//          After 1 s a storage that works is opened too: it is a read that may be slow, and stands in line.
// sweep:   0, 3, 4, 8 and 16 slow storage reads under way, then the same poll and tap. The last
//          column is the slow reads themselves (first run). --unknown: slow reads the server cannot know to be slow.
// offline: a cluster whose second node is off, and pveproxy takes 3 s to say so (595). Its page is open
//          (8 reads, again after 4 s) while a guest page of the node that is on is opened: until its last read.
// healthy: screens that ask several things at once, every answer fast: time until the last one, and
//          the connections opened, each after a pause that let the old connections go.
//
// The mock does "protected" calls one at a time per worker, as pvedaemon does, also when the caller
// has gone. Invented: 2 ms for a fast call, 5 s for a slow read of the sweep, 10 s for the dead NAS.
// A silent agent takes 3 s (the time out of guest-ping in qemu-server).
import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:https";
import { connect, createServer as createTcp } from "node:net";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";

if (!isMainThread) {
  // --- the mock Proxmox ---------------------------------------------------------------------
  const { key, cert, workers } = workerData;
  let connections = 0;
  let busy = 0;
  const queue = [];
  const next = () => {
    while (queue.length && (!workers || busy < workers)) {
      const { ms, done } = queue.shift();
      busy++;
      setTimeout(() => (busy--, done(), next()), ms);
    }
  };
  const vms = Array.from({ length: 20 }, (_, i) => ({ id: `qemu/${100 + i}`, type: "qemu", vmid: 100 + i, node: "pve", name: `guest-${i}`, status: "running" }));
  const delay = (path) => (path.includes("/agent/") ? 3000 : path.includes("/dead-nas/") ? 10_000 : /\/slow-\d/.test(path) ? 5000 : 2);
  /** What pveproxy answers itself; the rest goes to pvedaemon. */
  const own = /^(version|cluster\/(resources|tasks)|nodes\/[^/]+\/(status|network|qemu\/\d+\/(config|pending)))$/;
  const server = createServer({ key, cert }, (req, res) => {
    const path = req.url.replace("/api2/json/", "").split("?")[0];
    const done = () => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: path === "cluster/resources" ? vms : [] }));
    if (path.startsWith("nodes/off/")) return setTimeout(() => res.writeHead(595, "No route to host", { "content-type": "application/json" }).end('{"data":null}'), 3000);
    if (own.test(path)) return setTimeout(done, 2);
    queue.push({ ms: delay(path), done });
    next();
  });
  server.keepAliveTimeout = 5000; // as pveproxy
  server.on("secureConnection", () => connections++);
  server.listen(0, "127.0.0.1", () => parentPort.postMessage(server.address().port));
  parentPort.on("message", () => parentPort.postMessage(connections));
} else {
  const arg = (name, fallback) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
  const ROOT = resolve(arg("root", join(import.meta.dirname, "../..")));
  const [ONLY, RUNS, WORKERS] = [arg("only", ""), Number(arg("runs", "5")), Number(arg("workers", "3"))];
  const load = (file) => import(pathToFileURL(join(ROOT, "server/src", file)).href);
  const { createApp } = await load("app.ts");
  const { loadConfig } = await load("config.ts");
  const { createPve } = await load("pve.ts");
  const { createHostRegistry, makeHost } = await load("hosts.ts");
  const { signSession } = await load("session.ts");
  const { serve } = await import(pathToFileURL(createRequire(join(ROOT, "package.json")).resolve("@hono/node-server")).href);

  setTimeout(() => (console.error("gave up after 15 minutes"), process.exit(1)), 15 * 60_000).unref();
  const dir = mkdtempSync(join(tmpdir(), "pp-slow-"));
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=localhost", "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem")], { stdio: "ignore" });
  const [key, cert] = ["key.pem", "cert.pem"].map((f) => readFileSync(join(dir, f)));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function start(rtt = 0) {
    const mock = new Worker(new URL(import.meta.url), { workerData: { key, cert, workers: WORKERS } });
    const [port] = await once(mock, "message");
    // Half a round trip each way, and one before the first byte, for the TCP handshake.
    const front = createTcp((a) => {
      const b = connect(port, "127.0.0.1");
      const pass = (from, to) => {
        from.on("data", (d) => setTimeout(() => to.writable && to.write(d), rtt / 2));
        from.on("close", () => setTimeout(() => to.destroy(), rtt / 2));
        from.on("error", () => {});
      };
      setTimeout(() => (pass(a, b), pass(b, a)), rtt);
    });
    front.listen(0, "127.0.0.1");
    await once(front, "listening");
    const hostsFile = join(dir, "hosts.json");
    writeFileSync(hostsFile, JSON.stringify([{ id: "h", name: "pve", url: `https://localhost:${rtt ? front.address().port : port}`, tokenId: "root@pam!bench", tokenSecret: "s", fingerprint: new X509Certificate(cert).fingerprint256.replaceAll(":", "") }]));
    const config = loadConfig({ HOSTS_FILE: hostsFile, APP_PASSWORD: "correct horse battery", SESSION_SECRET: "0123456789abcdef".repeat(3), DATA_DIR: dir });
    const rebootRequired = { read: async () => ({ available: false }), peek: () => ({ available: false }), invalidate: () => {} };
    const hosts = createHostRegistry(config.hosts.map((h) => makeHost(h, { pve: createPve(h), rebootRequired })));
    const app = createApp({ config, hosts, vnc: async () => ({ id: "0", password: "x" }), distDir: "/nonexistent" });
    const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
    if (!server.listening) await once(server, "listening");
    const headers = { cookie: `pp_session=${signSession(config.sessionKey)}`, "x-requested-with": "pocketpve" };
    /** Milliseconds until the answer, however it ends; the status goes to `seen`. */
    const ask = async (path, { method = "GET", seen } = {}) => {
      const t = performance.now();
      const status = await fetch(`http://127.0.0.1:${server.address().port}/api/${path}`, { method, headers, signal: AbortSignal.timeout(70_000) }).then(async (r) => (await r.arrayBuffer(), r.status), () => 0);
      seen?.push(status);
      return performance.now() - t;
    };
    return {
      ask,
      /** Home's poll: the slowest of its three reads. */
      home: async (seen) => Math.max(...(await Promise.all(["cluster/resources", "nodes/pve/status", "cluster/tasks"].map((p) => ask(`pve/${p}`, { seen }))))),
      tap: (seen) => ask("pve/nodes/pve/qemu/101/status/start", { method: "POST", seen }),
      connections: async () => (mock.postMessage(0), (await once(mock, "message"))[0]),
      stop: async () => {
        server.close();
        server.closeAllConnections();
        for (const h of hosts.list) void h.pve.close();
        front.close();
        await mock.terminate();
      },
    };
  }
  const ms = (xs) => xs.map((x) => Math.round(x)).join(", ");
  const mid = (xs) => {
    const s = [...xs].sort((a, b) => a - b);
    return `${Math.round(s[s.length >> 1])} (${Math.round(s[0])} to ${Math.round(s.at(-1))})`;
  };
  const odd = (seen) => (seen.every((s) => s === 200) ? "" : `  statuses ${[...new Set(seen)].map((s) => `${s} x${seen.filter((x) => x === s).length}`).join(", ")}`);

  if (!ONLY || ONLY === "home") {
    for (const mode of ["nothing else", "search", "search, 3 guest pages", "search, 3 guest pages, dead NAS"]) {
      const s = await start();
      await s.home();
      const [seen, slow] = [[], []];
      if (mode.includes("search")) void s.ask("guests/find?addresses=1");
      if (mode.includes("pages")) for (const id of [117, 118, 119]) slow.push(s.ask(`pve/nodes/pve/qemu/${id}/agent/network-get-interfaces`));
      if (mode.includes("NAS")) slow.push(s.ask("pve/nodes/pve/storage/dead-nas/content"));
      await sleep(200);
      const working = sleep(800).then(() => s.ask("pve/nodes/pve/storage/local/content", { seen }));
      const [polls, taps] = [[], []];
      for (let i = 0; i < 6; i++) {
        const t = performance.now();
        await Promise.all([s.home(seen).then((x) => polls.push(x)), sleep(500).then(() => s.tap(seen)).then((x) => taps.push(x))]);
        await sleep(Math.max(0, 2000 - (performance.now() - t)));
      }
      const storage = `  a working storage ${ms([await working])} ms`;
      const pages = slow.length ? `  the slow pages ${ms(await Promise.all(slow))}` : "";
      console.log(`home, ${mode}: poll ${ms(polls)} ms  Start ${ms(taps)} ms${storage}${pages}${odd(seen)}`);
      await s.stop();
    }
  }

  if (!ONLY || ONLY === "sweep") {
    const unknown = process.argv.includes("--unknown");
    for (const n of [0, 3, 4, 8, 16]) {
      const [polls, taps, slow, seen, slowSeen] = [[], [], [], [], []];
      for (let i = 0; i < Math.min(RUNS, 3); i++) {
        const s = await start();
        await s.home();
        const reads = Array.from({ length: n }, (_, k) => s.ask(unknown ? `pve/nodes/pve/services/slow-${k}/state` : `pve/nodes/pve/storage/slow-${k}/content`, { seen: i === 0 ? slowSeen : undefined }));
        await sleep(1700); // past the 1.5 s an answer of cluster/resources is reused
        await Promise.all([s.home(seen).then((x) => polls.push(x)), s.tap(seen).then((x) => taps.push(x))]);
        // All of them take a while, and always the same: once is enough.
        if (i === 0) slow.push(...(await Promise.all(reads)));
        await s.stop();
      }
      console.log(`sweep, ${n} slow${unknown ? " unknown" : ""} reads: poll ${mid(polls)} ms  Start ${mid(taps)} ms${n ? `  the slow reads ${mid(slow)} ms${odd(slowSeen)}` : ""}${odd(seen)}`);
    }
  }

  if (!ONLY || ONLY === "offline") {
    const page = ["status", "rrddata", "services", "version", "network", "dns", "time", "tasks"].map((p) => `pve/nodes/off/${p}`);
    const guest = ["status/current", "config", "pending", "rrddata", "snapshot"].map((p) => `pve/nodes/pve/qemu/101/${p}`);
    const [first, again, off, seen] = [[], [], [], []];
    await Promise.all(
      Array.from({ length: RUNS }, async () => {
        const s = await start();
        await s.home();
        for (const times of [first, again]) {
          const reads = page.map((p) => s.ask(p));
          await sleep(100);
          times.push(Math.max(...(await Promise.all(guest.map((p) => s.ask(p, { seen }))))));
          const slowest = Math.max(...(await Promise.all(reads)));
          if (times === first) off.push(slowest);
          await sleep(times === first ? 4000 : 0);
        }
        await s.stop();
      }),
    );
    console.log(`offline node: a guest page of the other node ${mid(first)} ms, at the next poll ${mid(again)} ms; the offline node's own page ${mid(off)} ms${odd(seen)}`);
  }

  if (!ONLY || ONLY === "healthy") {
    const guest = "pve/nodes/pve/qemu/101";
    const screens = {
      Home: ["cluster/resources", "nodes/pve/status", "cluster/tasks", "nodes/pve/rrddata", "nodes/pve/storage", "nodes/pve/apt/update"].map((p) => `pve/${p}`),
      Guest: ["pve/cluster/resources", ...["status/current", "config", "pending", "rrddata", "snapshot"].map((p) => `${guest}/${p}`)],
      Backups: ["pve/cluster/resources", "pve/nodes/pve/storage", ...["a", "b", "c", "d"].map((x) => `pve/nodes/pve/storage/${x}/content`)],
      Poll: ["cluster/resources", "nodes/pve/status", "cluster/tasks"].map((p) => `pve/${p}`),
    };
    // A server for each, so that one can be measured while the connections of the others go stale.
    const cases = [];
    for (const rtt of arg("rtt", "0,80").split(",").map(Number)) {
      for (const [name, paths] of Object.entries(screens)) cases.push({ rtt, name, paths, s: await start(rtt), times: [], opened: [], seen: [] });
    }
    for (let i = 0; i < RUNS; i++) {
      await sleep(5500);
      for (const { s, paths, times, opened, seen } of cases) {
        const before = await s.connections();
        times.push(Math.max(...(await Promise.all(paths.map((p) => s.ask(p, { seen }))))));
        opened.push((await s.connections()) - before);
      }
    }
    for (const { rtt, name, paths, s, times, opened, seen } of cases) {
      console.log(`healthy, ${rtt} ms round trip, ${name} (${paths.length} reads): ${mid(times)} ms, connections opened ${mid(opened)}${odd(seen)}`);
      await s.stop();
    }
  }
  process.exit(0);
}
