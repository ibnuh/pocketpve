// What the app is like when something is wrong, in a browser: the real build and the real
// server against small fake Proxmox hosts, one of them switched off.
//
//   pnpm build && node web/scripts/e2e-trouble.mjs
//
// Options: --out=shots/e2e-trouble (screenshots), --width=412, --light, --headed
//          --jobs=<cores, at most 4> (steps at the same time)
// It needs openssl (for the fakes' certificate). Everything runs on free localhost ports and
// nothing here talks to a real Proxmox host.
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttps } from "node:https";
import { connect, createServer } from "node:net";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { WebSocketServer } from "ws";
import { vncResponse } from "../../server/src/vnc-login.ts";
import { arg, checker, chromePath } from "./lib.mjs";

const OUT = arg("out", "shots/e2e-trouble");
mkdirSync(OUT, { recursive: true });
const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const TMP = mkdtempSync(join(tmpdir(), "pocketpve-trouble-"));
const PASSWORD = "trouble-password-1";

execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(TMP, "k.pem"), "-out", join(TMP, "c.pem"), "-days", "1", "-subj", "/CN=localhost"], { stdio: "ignore" });
const tls = { key: readFileSync(join(TMP, "k.pem")), cert: readFileSync(join(TMP, "c.pem")) };

const listen = (server) => new Promise((r) => server.listen(0, "127.0.0.1", () => r(server.address().port)));
const freePort = async () => {
  const s = createServer();
  const port = await listen(s);
  await new Promise((r) => s.close(r));
  return port;
};

// --- fake Proxmox -------------------------------------------------------------------------
const GiB = 1024 ** 3;
const answers = (nodes) => {
  const node = (name, i) => ({ type: "node", id: `node/${name}`, node: name, ...(i && nodes.offline ? { status: "offline" } : { status: "online", cpu: 0.1, maxcpu: 8, mem: 8 * GiB, maxmem: 32 * GiB, uptime: 90_000 }) });
  const guest = (type, vmid, name, at, status) => ({ type, id: `${type}/${vmid}`, vmid, name, node: at, status, cpu: 0.02, maxcpu: 2, mem: GiB, maxmem: 4 * GiB, uptime: status === "running" ? 5000 : 0 });
  const second = nodes.names[1];
  return {
    version: { version: "9.0.3", release: "9.0" },
    "cluster/resources": [
      ...nodes.names.map(node),
      guest("qemu", 100, "web", nodes.names[0], "running"),
      guest("lxc", 101, "files", nodes.names[0], "stopped"),
      ...(second ? [guest("lxc", 102, "far-away", second, nodes.offline ? "unknown" : "stopped")] : []),
      { type: "storage", id: `storage/${nodes.names[0]}/local`, storage: "local", node: nodes.names[0], status: "available", disk: 10 * GiB, maxdisk: 100 * GiB, plugintype: "dir", content: "backup,iso,rootdir,images" },
    ],
    "cluster/status": nodes.names.map((name, i) => ({ type: "node", name, local: i === 0 ? 1 : 0, online: i && nodes.offline ? 0 : 1 })),
    status: { cpu: 0.1, memory: { used: 8 * GiB, total: 32 * GiB }, rootfs: { used: 10 * GiB, total: 100 * GiB }, uptime: 90_000, pveversion: "pve-manager/9.0.3", cpuinfo: { cpus: 8, model: "Fake" }, loadavg: ["0.1", "0.1", "0.1"] },
  };
};

const DISPLAY_PASSWORD = "display1";
/** A VM's display as QEMU offers it: RFB 3.8 with a password, a small screen, and no picture. */
function display(ws, state) {
  const challenge = Buffer.alloc(16, 7);
  const init = Buffer.alloc(26);
  init.writeUInt16BE(640, 0);
  init.writeUInt16BE(480, 2);
  Buffer.from([32, 24, 0, 1, 0, 255, 0, 255, 0, 255, 16, 8, 0]).copy(init, 4);
  init.writeUInt32BE(2, 20);
  init.write("vm", 24);
  let turn = 0;
  ws.send(Buffer.from("RFB 003.008\n"));
  ws.on("message", (data) => {
    turn++;
    if (turn === 1) ws.send(Buffer.from([1, 2]));
    if (turn === 2) ws.send(challenge);
    if (turn === 3) {
      state.logins++;
      if (state.refuseLogins-- > 0 || !data.equals(vncResponse(DISPLAY_PASSWORD, challenge))) {
        const reason = "password check failed";
        ws.send(Buffer.concat([Buffer.from([0, 0, 0, 1, 0, 0, 0, reason.length]), Buffer.from(reason)]));
        ws.close();
      } else ws.send(Buffer.alloc(4));
    }
    if (turn === 4) ws.send(init);
  });
}

/** A host on its own port. `on` false: switched off (TCP accepts, TLS never answers).
 *  `cutWrites`: a write is received and the connection dropped without an answer.
 *  `refuse`: every write is refused with this message.
 *  `refuseLogins`: a VM's display refuses this many logins; `logins` counts all of them. */
async function fakeHost(nodes) {
  const state = { on: true, cutWrites: false, refuse: "", refuseLogins: 0, logins: 0 };
  const sockets = new Set();
  const https = createHttps(tls, (req, res) => {
    const path = req.url.replace(/^\/api2\/json\//, "").split("?")[0];
    const reply = (status, data, message) => {
      res.statusCode = status;
      if (message) res.statusMessage = message;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ data }));
    };
    if (req.method !== "GET") {
      if (state.cutWrites) return void req.socket.destroy();
      if (state.refuse) return reply(403, null, state.refuse);
      if (path.endsWith("/vncproxy")) return reply(200, { port: 5900, ticket: "PVEVNC:ticket", password: DISPLAY_PASSWORD });
      return reply(200, `UPID:${nodes.names[0]}:00001234:00000000:00000000:vzstart:101:a@pve!t:`);
    }
    const [, on] = /^nodes\/([^/]+)\//.exec(path) ?? [];
    if (on && nodes.offline && on === nodes.names[1]) return reply(595, null, "No route to host");
    const all = answers(nodes);
    reply(200, all[path] ?? (/^nodes\/[^/]+\/status$/.test(path) ? all.status : []));
  });
  const displays = new WebSocketServer({ server: https });
  displays.on("connection", (ws) => display(ws, state));
  const inner = await listen(https);
  const front = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
    if (!state.on) return;
    const up = connect(inner, "127.0.0.1");
    up.on("error", () => socket.destroy());
    socket.pipe(up).pipe(socket);
    socket.on("close", () => up.destroy());
  });
  const port = await listen(front);
  return {
    url: `https://127.0.0.1:${port}`,
    state,
    power(on) {
      state.on = on;
      for (const s of sockets) s.destroy();
    },
    close() {
      for (const s of sockets) s.destroy();
      front.close();
      https.closeAllConnections();
      https.close();
    },
  };
}

// --- PocketPVE ----------------------------------------------------------------------------
const servers = [];
async function pocketpve(env) {
  const port = await freePort();
  const data = mkdtempSync(join(TMP, "data-"));
  const child = spawn("node", ["server/src/index.ts"], {
    cwd: ROOT,
    env: { PATH: process.env.PATH, NODE_ENV: "production", APP_PASSWORD: PASSWORD, SESSION_SECRET: "abcdefghijklmnopqrstuvwxyz0123456789", DATA_DIR: data, HOST: "127.0.0.1", PORT: String(port), ...env },
    stdio: ["ignore", "ignore", "ignore"],
  });
  servers.push(child);
  const origin = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 400; i++) {
    if (await fetch(`${origin}/api/health`).then((r) => r.ok, () => false)) return origin;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("PocketPVE did not start");
}
const host = (id, fake) => ({ id, name: id, url: fake.url, tokenId: "a@pve!t", tokenSecret: "secret", insecure: true });

/** Hosts, attic switched off, and a PocketPVE that knows them. Steps that run at the same time
 *  have their own, so that each can switch hosts on and off. */
async function world() {
  const attic = await fakeHost({ names: ["attic"] });
  const home = await fakeHost({ names: ["home"] });
  const rack = await fakeHost({ names: ["pve1", "pve2"], offline: true });
  attic.power(false);
  const file = join(mkdtempSync(join(TMP, "hosts-")), "hosts.json");
  writeFileSync(file, JSON.stringify([{ ...host("attic", attic), wol: { mac: "02:00:00:00:00:01", broadcast: "127.255.255.255" } }, host("home", home), host("rack", rack)]));
  const close = () => [attic, home, rack].forEach((f) => f.close());
  return { attic, home, SEVERAL: await pocketpve({ HOSTS_FILE: file }), close };
}

// --- checks -------------------------------------------------------------------------------
const { problems, check } = checker();
const browser = await chromium.launch({ executablePath: chromePath(), headless: !arg("headed", false) });
const width = Number(arg("width", 412));

/** A signed-in phone; `selected` is the host it last chose. */
async function phone(origin, selected) {
  const context = await browser.newContext({ viewport: { width, height: width === 360 ? 740 : 915 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, colorScheme: arg("light", false) ? "light" : "dark", serviceWorkers: "block" });
  const login = await context.request.post(`${origin}/api/auth/login`, { headers: { "X-Requested-With": "pocketpve" }, data: { password: PASSWORD } });
  if (!login.ok()) throw new Error(`sign-in: ${login.status()}`);
  if (selected) await context.addInitScript((id) => !sessionStorage.getItem("set") && (sessionStorage.setItem("set", "1"), localStorage.setItem("pocketpve.host", id), localStorage.setItem("pocketpve.hosts", "many")), selected);
  return { context, page: await context.newPage(), go: (path) => context.pages()[0].goto(`${origin}${path}`) };
}

const steps = [];
const step = (name, fn) => steps.push({ name, fn });
async function run({ name, fn }, hosts) {
  const open = [];
  const started = Date.now();
  try {
    await fn(async (...args) => {
      const p = await phone(...args);
      open.push(p);
      return p;
    }, hosts);
    check(name, true, `${((Date.now() - started) / 1000).toFixed(1)} s`);
  } catch (e) {
    check(name, false, String(e?.message ?? e).split("\n")[0]);
    await open.at(-1)?.page.screenshot({ path: join(OUT, `fail-${name.slice(0, 2).trim()}.png`) }).catch(() => {});
  } finally {
    for (const p of open) await p.context.close();
    // As every step expects to find them, also after one that failed halfway.
    hosts.attic.power(false);
    hosts.home.power(true);
    Object.assign(hosts.home.state, { cutWrites: false, refuse: "", refuseLogins: 0, logins: 0 });
  }
}
const shot = (page, name) => page.screenshot({ path: join(OUT, `${name}.png`) });
const block = (page, name = "attic") => page.getByTestId("host-down").getByText(`${name} is not answering`);

step("1 every screen of a switched-off host says so, and keeps saying it", async (open, { SEVERAL }) => {
  const { page, go } = await open(SEVERAL, "attic");
  for (const path of ["/guests", "/storage", "/tasks", "/node", "/backups", "/guests/lxc/101", "/storage/local", "/?view=host"]) {
    await go(path);
    await block(page).waitFor({ timeout: 6000 });
    await shot(page, `1-${path.replace(/\W+/g, "-")}`);
  }
  await go("/guests");
  await block(page).waitFor();
  await page.getByRole("button", { name: "Send wake packet to attic" }).waitFor();
  await page.getByRole("navigation", { name: "Main" }).waitFor();
  // Across several polls: never back to placeholders.
  const gaps = await page.evaluate(
    () =>
      new Promise((resolve) => {
        let gaps = 0;
        const timer = setInterval(() => {
          if (!document.querySelector('[data-testid="host-down"]') || document.querySelector("main .animate-skeleton")) gaps++;
        }, 100);
        setTimeout(() => (clearInterval(timer), resolve(gaps)), 12_000);
      }),
  );
  if (gaps) throw new Error(`${gaps} samples without the message`);
});

step("2 one tap goes to a host that answers, on the same screen", async (open, { SEVERAL }) => {
  const { page, go } = await open(SEVERAL, "attic");
  await go("/guests");
  await page.getByRole("main").getByRole("button", { name: "home" }).click();
  await page.getByText("files").first().waitFor({ timeout: 3000 });
  if (!page.url().endsWith("/guests")) throw new Error(page.url());
});

step("3 a device that never chose starts on a host that answers", async (open, { SEVERAL }) => {
  const { page, go } = await open(SEVERAL);
  await go("/");
  await page.waitForFunction(() => localStorage.getItem("pocketpve.host") === "home", null, { timeout: 8000 });
});

step("4 the block goes by itself when the host is back", async (open, { attic, SEVERAL }) => {
  const { page, go } = await open(SEVERAL, "attic");
  await go("/guests");
  await block(page).waitFor({ timeout: 6000 });
  attic.power(true);
  await page.getByText("files").first().waitFor({ timeout: 12_000 });
});

step("5 a host that stops under an open screen keeps its data on it", async (open, { home, SEVERAL }) => {
  const { page, go } = await open(SEVERAL, "home");
  await go("/guests");
  await page.getByText("files").first().waitFor();
  home.power(false);
  await page.getByText("stale").first().waitFor({ timeout: 20_000 });
  await page.getByText("files").first().waitFor();
  if (await page.getByTestId("host-down").count()) throw new Error("the block covers cached data");
  await shot(page, "5-stale");
});

step("6 an install with one host", async (open, { attic }) => {
  const one = await pocketpve({ PVE_URL: attic.url, PVE_TOKEN_ID: "a@pve!t", PVE_TOKEN_SECRET: "secret", PVE_INSECURE: "1" });
  const { page, go } = await open(one);
  await go("/guests");
  await page.getByTestId("host-down").waitFor({ timeout: 9000 });
  await shot(page, "6-one-host");
  attic.power(true);
  await page.getByText("files").first().waitFor({ timeout: 12_000 });
});

step("7 losing PocketPVE is said, with a dead host selected too", async (open, { SEVERAL }) => {
  const { context, page, go } = await open(SEVERAL, "attic");
  await go("/");
  await page.getByText("Connection timed out").or(page.getByText("Host is not answering")).first().waitFor({ timeout: 9000 });
  await context.route("**/api/**", (route) => route.abort("connectionrefused"));
  await page.getByRole("status").getByText("Cannot reach PocketPVE").waitFor({ timeout: 20_000 });
  await page.getByText("Check Wi-Fi or VPN").waitFor();
  await shot(page, "7-no-server");
});

step("8 the pill names the host that stopped answering", async (open, { home, SEVERAL }) => {
  const { page, go } = await open(SEVERAL, "home");
  await go("/settings");
  await page.getByRole("heading", { name: "Settings" }).first().waitFor();
  await page.waitForTimeout(1000);
  home.power(false);
  await page.getByRole("status").getByText("home is not answering").waitFor({ timeout: 30_000 });
  await shot(page, "8-pill");
});

step("9 a refused snapshot says what the token needs, above the buttons", async (open, { home, SEVERAL }) => {
  const { page, go } = await open(SEVERAL, "home");
  await go("/guests/qemu/100?tab=snapshots");
  await page.getByRole("button", { name: /snapshot/i }).first().click();
  home.state.refuse = "Permission check failed (/vms/100, VM.Snapshot)";
  const sheet = page.getByRole("dialog");
  await sheet.getByRole("button", { name: "Take snapshot" }).click();
  const said = sheet.getByText("The API token needs VM.Snapshot.");
  await said.waitFor({ timeout: 6000 });
  await shot(page, "9-refused");
  const name = await sheet.getByRole("textbox", { name: "Name" }).boundingBox();
  const description = await sheet.getByRole("textbox", { name: /Description/ }).boundingBox();
  const at = await said.boundingBox();
  if (!(at.y > description.y && at.y > name.y)) throw new Error("the message is not by the buttons");
});

step("10 opened while PocketPVE cannot be reached, it loads by itself once it can", async (open, { SEVERAL }) => {
  const { context, page, go } = await open(SEVERAL, "home");
  await context.route("**/api/**", (route) => route.abort("connectionrefused"));
  await go("/guests");
  await page.getByText("Cannot reach PocketPVE").waitFor({ timeout: 9000 });
  await shot(page, "10-cannot-start");
  // Never back to the splash while it asks again.
  await page.waitForTimeout(3500);
  if (!(await page.getByText("Cannot reach PocketPVE").isVisible())) throw new Error("the message went away");
  await context.unroute("**/api/**");
  await page.getByText("files").first().waitFor({ timeout: 6000 });
});

step("11 an action that got no answer is not called failed", async (open, { home, SEVERAL }) => {
  const { page, go } = await open(SEVERAL, "home");
  await go("/guests/lxc/101");
  home.state.cutWrites = true;
  await page.getByRole("button", { name: "Start", exact: true }).first().click();
  await page.getByText("No answer: Start files").waitFor({ timeout: 8000 });
  await shot(page, "11-no-answer");
  await page.getByRole("button", { name: "Tasks", exact: true }).click();
  await page.waitForURL("**/tasks");
});

step("12 a guest on an offline node says so once, with no power controls", async (open, { SEVERAL }) => {
  const { page, go } = await open(SEVERAL, "rack");
  await go("/guests/lxc/102");
  await page.getByText("pve2 is offline").waitFor({ timeout: 8000 });
  await page.waitForTimeout(1500);
  await shot(page, "12-offline-node");
  if (await page.getByRole("button", { name: /^(Start|Power actions)$/ }).count()) throw new Error("a power control is offered");
  if (await page.getByText("pve2 is offline").count() !== 1 || await page.getByRole("alert").count()) throw new Error("said more than once");
});

step("13 a display that refuses its login once is opened with a new ticket, and says why if it goes on", async (open, { home, SEVERAL }) => {
  const { page, go } = await open(SEVERAL, "home");
  const logins = (n) => home.state.logins === n || Promise.reject(new Error(`${home.state.logins} logins, not ${n}`));
  home.state.refuseLogins = 1;
  await go("/console/qemu/100?mode=vnc");
  await page.waitForFunction(() => document.querySelector("canvas")?.width === 640, undefined, { timeout: 8000 });
  await logins(2);
  home.state.refuseLogins = 2;
  await go("/console/qemu/100?mode=vnc");
  await page.getByText("Authentication failed: password check failed").first().waitFor({ timeout: 8000 });
  await shot(page, "13-display-refused");
  await logins(4);
});

// The longest ones first, so that none is left running alone at the end.
const queue = [...steps].sort((a, b) => Number(/^[15] /.test(b.name)) - Number(/^[15] /.test(a.name)));
const jobs = Number(arg("jobs", Math.min(4, availableParallelism())));
await Promise.all(
  Array.from({ length: jobs }, async () => {
    const hosts = await world();
    for (let next = queue.shift(); next; next = queue.shift()) await run(next, hosts);
    hosts.close();
  }),
);

await browser.close();
for (const s of servers) s.kill();
rmSync(TMP, { recursive: true, force: true });
console.log(problems.length ? `\n${problems.length} failed` : "\nall passed");
process.exit(problems.length ? 1 : 0);
