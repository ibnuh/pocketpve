// What an open app costs while nothing happens: the polls of Home, from Proxmox to the screen.
//
//   node scripts/bench/steady-poll.mjs                 the server's side
//   node scripts/bench/steady-poll.mjs --phone         the phone's side too (after `pnpm build`)
//
// Options: --roots=<old>,<new> (checkouts, measured in turns; default: this one)  --rounds=5
//          --guests=100,1000  --clients=1,20  --polls=12 (per round)  --seconds=20 (phone window)
//          --only=<text> (e.g. "resources same")
//
// What Proxmox answers from one poll to the next:
// same: equal values; one: one guest's CPU moved; tick: every running guest's counters moved, as
// each 10 s on a real host. The keys of every row come in an order of their own, as Perl writes them.
//
// server: CPU time of the server process per round of polls (all threads, so compression counts), and
// bytes of body and headers per poll. Its clock is moved on 5 s between rounds, so each asks Proxmox
// again. The clients send back the tag of their last answer, as the app does.
// phone:  a built app in Chrome at a quarter of the speed, polling a real server every 5 s: main
// thread time, script time and bytes per 5 s, over one window.
import { execFileSync, fork } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:https";
import { Agent, request } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const GiB = 2 ** 30;
const role = process.argv[2];

if (role === "pve") mockProxmox();
else if (role === "app") await app();
else await main();

// --- the mock Proxmox ---------------------------------------------------------------------------
function mockProxmox() {
  let seed = 7;
  const r = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;
  const big = () => Math.round(r() * 1e12);
  let mode = "same";
  let rows = [];
  const reset = (n) => {
    seed = 7;
    rows = Array.from({ length: n }, (_, i) => {
      const type = i % 3 ? "qemu" : "lxc";
      const on = i % 10 < 8;
      return {
        id: `${type}/${100 + i}`, type, vmid: 100 + i, node: "pve", name: `guest-${100 + i}`, status: on ? "running" : "stopped", template: 0,
        cpu: on ? r() * 0.5 : 0, maxcpu: 4, mem: on ? Math.round(r() * 4 * GiB) : 0, maxmem: 4 * GiB, disk: 0, maxdisk: 32 * GiB,
        uptime: on ? 100_000 + i * 77 : 0, netin: on ? big() : 0, netout: on ? big() : 0, diskread: on ? big() : 0, diskwrite: on ? big() : 0, tags: i % 5 ? "" : "prod",
      };
    });
    rows.push({ id: "node/pve", type: "node", node: "pve", status: "online", cpu: 0.1, maxcpu: 16, mem: 30 * GiB, maxmem: 64 * GiB, disk: 40 * GiB, maxdisk: 94 * GiB, uptime: 3_000_000 });
    rows.push({ id: "storage/pve/local", type: "storage", node: "pve", storage: "local", status: "available", disk: 30 * GiB, maxdisk: 94 * GiB, content: "iso,backup", plugintype: "dir", shared: 0 });
  };
  const advance = () => {
    const live = rows.filter((g) => g.maxdisk && g.vmid && g.status === "running");
    if (mode === "one") live[Math.floor(live.length / 2)].cpu = r() * 0.5;
    if (mode !== "tick") return;
    for (const g of live) {
      g.cpu = r() * 0.5;
      g.mem = Math.round(r() * 4 * GiB);
      g.uptime += 10;
      for (const k of ["netin", "netout", "diskread", "diskwrite"]) g[k] += Math.round(r() * 1e7);
    }
  };
  const shuffled = (o) => Object.fromEntries(Object.entries(o).map((e) => [r(), e]).sort((a, b) => a[0] - b[0]).map((x) => x[1]));
  const start = Math.floor(Date.now() / 1000) - 7200;
  const tasks = Array.from({ length: 50 }, (_, i) => ({ upid: `UPID:pve:0000${4096 + i}:00ABCDEF:${start + i}:qmstart:${100 + i}:root@pam:`, node: "pve", type: "qmstart", id: `${100 + i}`, user: "root@pam", starttime: start + i, endtime: start + i + 3, status: "OK" }));
  const rrd = Array.from({ length: 70 }, (_, i) => ({ time: start + i * 60, cpu: 0.1, memused: 30 * GiB, memtotal: 64 * GiB, loadavg: 1 }));
  const status = { cpu: 0.2, wait: 0.01, loadavg: ["1.0", "1.1", "1.2"], memory: { used: 30 * GiB, total: 64 * GiB, free: 34 * GiB }, swap: { used: 0, total: 8 * GiB, free: 8 * GiB }, rootfs: { used: 40 * GiB, total: 94 * GiB, avail: 54 * GiB, free: 54 * GiB }, uptime: 3_000_000, cpuinfo: { cpus: 16, model: "Invented CPU", sockets: 1, cores: 8 }, pveversion: "pve-manager/9.1.0/x", kversion: "Linux 6.17" };
  const server = createServer({ key: readFileSync(process.argv[3]), cert: readFileSync(process.argv[4]) }, (req, res) => {
    const path = req.url.replace("/api2/json/", "").split("?")[0];
    let data = [];
    if (path === "cluster/resources") {
      advance();
      data = rows.map(shuffled);
    } else if (path === "cluster/tasks") data = tasks.map(shuffled);
    else if (path === "cluster/status") data = [{ type: "node", name: "pve", id: "node/pve", online: 1, local: 1 }];
    else if (path === "nodes/pve/status") data = shuffled(status);
    else if (path.endsWith("/rrddata")) data = rrd;
    else if (path.endsWith("/config")) data = { onboot: 0 };
    else if (path === "version") data = { version: "9.1.0", release: "9.1" };
    res.writeHead(200, { "content-type": "application/json;charset=UTF-8" }).end(JSON.stringify({ data }));
  });
  process.on("message", (m) => {
    mode = m.mode;
    reset(m.guests);
    process.send("ok");
  });
  server.listen(0, "127.0.0.1", () => process.send(server.address().port));
}

// --- the server of one checkout -------------------------------------------------------------------
async function app() {
  const { root, pvePort, fingerprint, dir } = JSON.parse(process.argv[3]);
  // Before the app is loaded: it takes hold of the clock then.
  const real = Date.now;
  let moved = 0;
  Date.now = () => real() + moved;
  const load = (file) => import(pathToFileURL(join(root, "server/src", file)).href);
  const { createApp } = await load("app.ts");
  const { loadConfig } = await load("config.ts");
  const { createPve } = await load("pve.ts");
  const { createHostRegistry, makeHost } = await load("hosts.ts");
  const { signSession } = await load("session.ts");
  const { serve } = await import(pathToFileURL(createRequire(join(root, "package.json")).resolve("@hono/node-server")).href);
  const hostsFile = join(dir, "hosts.json");
  writeFileSync(hostsFile, JSON.stringify([{ id: "a", name: "a" }, { id: "b", name: "b" }].map((h) => ({ ...h, url: `https://localhost:${pvePort}`, tokenId: "root@pam!bench", tokenSecret: "s", fingerprint }))));
  const config = loadConfig({ HOSTS_FILE: hostsFile, APP_PASSWORD: "correct horse battery", SESSION_SECRET: "0123456789abcdef".repeat(3), DATA_DIR: dir });
  const reboot = { read: async () => ({ available: false, required: false }), peek: () => null, invalidate() {} };
  // One host for the phone, whose Home then is that host's; two for the overview.
  const hostsOf = (list) => createHostRegistry(list.map((h) => makeHost(h, { pve: createPve(h), rebootRequired: reboot })));
  const made = (list) => createApp({ config: { ...config, hosts: list }, hosts: hostsOf(list), vnc: async () => ({ id: "0", password: "x" }), distDir: join(root, "dist") });
  const listen = async (a) => {
    const server = serve({ fetch: a.fetch, port: 0, hostname: "127.0.0.1" });
    if (!server.listening) await once(server, "listening");
    return server.address().port;
  };
  const ports = { two: await listen(made(config.hosts)), one: await listen(made(config.hosts.slice(0, 1))) };
  process.on("message", (m) => {
    if (m === "next") moved += 5000;
    const { user, system } = process.cpuUsage();
    process.send({ cpu: (user + system) / 1000 });
  });
  process.send({ ports, cookie: `pp_session=${signSession(config.sessionKey)}` });
}

// --- the measurements -------------------------------------------------------------------------------
async function main() {
  const arg = (name, fallback) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
  const list = (name, fallback) => arg(name, fallback).split(",");
  const roots = list("roots", join(import.meta.dirname, "../..")).map((r) => resolve(r));
  const [ROUNDS, POLLS, SECONDS, ONLY] = [Number(arg("rounds", "5")), Number(arg("polls", "12")), Number(arg("seconds", "20")), arg("only", "")];
  const dir = mkdtempSync(join(tmpdir(), "pp-steady-"));
  const children = [];
  process.on("exit", () => {
    for (const c of children) c.kill();
    rmSync(dir, { recursive: true, force: true });
  });
  const [key, cert] = [join(dir, "key.pem"), join(dir, "cert.pem")];
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=localhost", "-keyout", key, "-out", cert], { stdio: "ignore" });
  const fingerprint = new X509Certificate(readFileSync(cert)).fingerprint256.replaceAll(":", "");
  const child = async (...args) => {
    const c = fork(import.meta.filename, args, { stdio: ["ignore", "ignore", "inherit", "ipc"] });
    children.push(c);
    return [c, (await once(c, "message"))[0]];
  };
  const ask = async (c, m) => {
    c.send(m);
    return (await once(c, "message"))[0];
  };
  const sides = [];
  for (const [i, root] of roots.entries()) {
    const [pve, pvePort] = await child("pve", key, cert);
    const data = mkdtempSync(join(dir, `data${i}-`));
    const [server, { ports, cookie }] = await child("app", JSON.stringify({ root, pvePort, fingerprint, dir: data }));
    sides.push({ name: roots.length > 1 ? ["before", "after"][i] ?? root : "here", pve, server, ports, cookie, agent: new Agent({ keepAlive: true }) });
  }
  const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
  const show = (xs, digits = 2) => `${median(xs).toFixed(digits)} (${Math.min(...xs).toFixed(digits)}-${Math.max(...xs).toFixed(digits)})`;
  const table = (name, results) => {
    for (const s of sides) console.log(`${name.padEnd(38)} ${s.name.padEnd(7)} ${Object.entries(results.get(s)).map(([k, xs]) => `${k} ${show(xs)}`.padEnd(38)).join(" ")}`);
  };

  const poll = (side, path, client) =>
    new Promise((done, failed) => {
      const headers = { cookie: side.cookie, accept: "application/json", "accept-encoding": "gzip, deflate, br", "x-requested-with": "pocketpve" };
      if (client.tag) Object.assign(headers, { "if-none-match": client.tag, "a-im": "pocketpve-patch" });
      request({ host: "127.0.0.1", port: side.ports.two, path, headers, agent: side.agent }, (res) => {
        if (![200, 226, 304].includes(res.statusCode)) return failed(new Error(`${path}: ${res.statusCode}`));
        client.tag = res.headers.etag;
        let body = 0;
        res.on("data", (d) => (body += d.length));
        res.on("end", () => done({ body, head: res.rawHeaders.join("").length + (res.rawHeaders.length / 2) * 4 + 19 }));
      }).on("error", failed).end();
    });

  for (const route of ["resources", "overview"])
    for (const guests of list("guests", "100,1000").map(Number))
      for (const clients of list("clients", "1,20").map(Number))
        for (const mode of ["same", "one", "tick"]) {
          const name = `${route} ${mode}, ${guests} guests, ${clients} open`;
          if (!name.includes(ONLY)) continue;
          const path = route === "overview" ? "/api/overview" : "/api/pve/cluster/resources";
          const results = new Map(sides.map((s) => [s, { "CPU ms/round": [], "body B": [], "head B": [] }]));
          const open = new Map(sides.map((s) => [s, Array.from({ length: clients }, () => ({}))]));
          const cycle = async (s) => {
            await ask(s.server, "next");
            return Promise.all(open.get(s).map((c) => poll(s, path, c)));
          };
          for (const s of sides) {
            await ask(s.pve, { mode, guests });
            for (let i = 0; i < 8; i++) await cycle(s);
          }
          for (let round = 0; round < ROUNDS; round++)
            for (const s of sides) {
              const before = (await ask(s.server, "cpu")).cpu;
              const got = [];
              for (let i = 0; i < POLLS; i++) got.push(...(await cycle(s)));
              const r = results.get(s);
              r["CPU ms/round"].push(((await ask(s.server, "cpu")).cpu - before) / POLLS);
              for (const k of ["body", "head"]) r[`${k} B`].push(got.reduce((n, g) => n + g[k], 0) / got.length);
            }
          table(name, results);
        }

  if (process.argv.includes("--phone")) {
    const { chromium } = await import("playwright-core");
    const { chromePath } = await import("../../web/scripts/lib.mjs");
    const browser = await chromium.launch({ executablePath: chromePath() });
    for (const guests of list("guests", "100,1000").map(Number))
      for (const mode of ["same", "one", "tick"]) {
        const name = `phone ${mode}, ${guests} guests`;
        if (!name.includes(ONLY)) continue;
        const results = new Map(sides.map((s) => [s, { "main ms/5s": [], "script ms/5s": [], "KB/5s": [] }]));
        for (let round = 0; round < ROUNDS; round++)
          for (const s of sides) {
            await ask(s.pve, { mode, guests });
            const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, serviceWorkers: "block" });
            const origin = `http://127.0.0.1:${s.ports.one}`;
            const [cookie, value] = s.cookie.split("=");
            await context.addCookies([{ name: cookie, value, url: origin }]);
            const page = await context.newPage();
            const cdp = await context.newCDPSession(page);
            await cdp.send("Performance.enable");
            await cdp.send("Network.enable");
            await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
            let bytes = 0;
            cdp.on("Network.loadingFinished", (e) => (bytes += e.encodedDataLength));
            await page.goto(origin);
            await page.getByText("running", { exact: true }).first().waitFor();
            await page.waitForTimeout(6000);
            const read = async () => Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics.map((m) => [m.name, m.value]));
            const [m0, b0] = [await read(), bytes];
            await page.waitForTimeout(SECONDS * 1000);
            const m1 = await read();
            const r = results.get(s);
            r["main ms/5s"].push(((m1.TaskDuration - m0.TaskDuration) * 5000) / SECONDS);
            r["script ms/5s"].push(((m1.ScriptDuration - m0.ScriptDuration) * 5000) / SECONDS);
            r["KB/5s"].push((((bytes - b0) / 1024) * 5) / SECONDS);
            await context.close();
          }
        table(name, results);
      }
    await browser.close();
  }
  process.exit(0);
}
