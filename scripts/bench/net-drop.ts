// How soon the app has fresh data after its connections died without a word (a router forgot
// them, the phone changed networks or slept), and what it sends to a server that is only slow.
//
//   pnpm build && node scripts/bench/net-drop.ts
//
// Options: --root=<other checkout, built> measures that one (before and after)
//          --only=<part of a scenario's name>  --runs=5 (at the same time, each with its own
//          server, link and browser context)  --link=fast|mobile|bad  --h2 (HTTP/2 over TLS in
//          front, as behind a reverse proxy)  --jobs=2 (scenarios at the same time: nearly all of it is
//          waiting)  --verbose (every request of the first run)
//
// The real app and server run against a mock Proxmox (3 nodes, 100 guests). A TCP proxy between
// them and the browser is the link: at the drop it stops passing bytes on every connection there
// is, without closing one; new ones work. "mobile" is 150 ms RTT and 1.6 Mbit/s down, "bad"
// 400 ms and 400 kbit/s, shared by all connections, with a round trip to open each.
//
//   back     the app was in the background when it happened, for 8 s: from its return
//   stays    it stayed on screen: from the drop, so it includes the wait for the next poll
//   slow N   nothing dies, but Proxmox takes N s for each answer from some moment on: from the
//            next request for the guest list to its answer, and what was sent within 40 s
//   gone     the server stops answering for good: until the app says so, and what it sent in 40 s
//   idle     an ordinary minute
// "asked" counts the /api/health questions, "reads" every other /api request the page sent,
// "got" those the server received, "pve" what reached Proxmox.
import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest, type Server } from "node:http";
import { createSecureServer } from "node:http2";
import { createServer as createHttps } from "node:https";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { serve } from "@hono/node-server";
import { chromium, type Page } from "playwright-core";
import { chromePath } from "../../web/scripts/lib.mjs";
import { NODES, answer, makeWorld } from "./fixtures-server.ts";

const arg = (name: string, fallback: string) => {
  const hit = process.argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  return !hit ? fallback : hit.includes("=") ? hit.slice(hit.indexOf("=") + 1) : "true";
};
const ROOT = resolve(arg("root", fileURLToPath(new URL("../..", import.meta.url))));
const RUNS = Number(arg("runs", "5"));
const ONLY = arg("only", "");
const H2 = arg("h2", "") !== "";
const VERBOSE = arg("verbose", "") !== "";
const LINK = ({ fast: { rtt: 0, down: Infinity, up: Infinity }, mobile: { rtt: 150, down: 1600, up: 750 }, bad: { rtt: 400, down: 400, up: 400 } } as const)[arg("link", "fast") as "fast"];

const server = (path: string) => import(pathToFileURL(join(ROOT, "server/src", path)).href);
const { createApp } = await server("app.ts");
const { loadConfig } = await server("config.ts");
const { createHostRegistry, makeHost } = await server("hosts.ts");
const { createPve } = await server("pve.ts");
const { unavailable } = await server("reboot.ts");
const { signSession } = await server("session.ts");

const TMP = mkdtempSync(join(tmpdir(), "pp-drop-"));
process.on("exit", () => rmSync(TMP, { recursive: true, force: true }));
execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2", "-subj", "/CN=localhost", "-keyout", join(TMP, "k.pem"), "-out", join(TMP, "c.pem")], { stdio: "ignore" });
const tls = { key: readFileSync(join(TMP, "k.pem")), cert: readFileSync(join(TMP, "c.pem")) };
const fingerprint = new X509Certificate(tls.cert).fingerprint256.replaceAll(":", "");
const world = makeWorld();
const portOf = async (s: { listen: (port: number, host: string) => unknown; address: () => unknown }) => {
  s.listen(0, "127.0.0.1");
  await once(s as never, "listening");
  return (s.address() as AddressInfo).port;
};

/** One phone's world: Proxmox, PocketPVE and the link to it. */
async function start() {
  const state = { pveMs: 5, pve: 0, got: 0 };
  const pve = createHttps(tls, (req, res) => {
    state.pve++;
    const path = (req.url ?? "").replace(/^\/api2\/json\//, "");
    const body = answer(world, req.method ?? "GET", path) ?? '{"data":[]}';
    setTimeout(() => res.writeHead(200, { "content-type": "application/json" }).end(body), state.pveMs);
  });
  const dir = mkdtempSync(join(TMP, "data-"));
  const hostsFile = join(dir, "hosts.json");
  writeFileSync(hostsFile, JSON.stringify([{ id: "h0", name: NODES[0], url: `https://localhost:${await portOf(pve)}`, tokenId: "root@pam!bench", tokenSecret: "s", fingerprint }]));
  const config = loadConfig({ HOSTS_FILE: hostsFile, APP_PASSWORD: "correct horse battery", SESSION_SECRET: "0123456789abcdef".repeat(3), DATA_DIR: dir });
  const reboot = { read: async () => ({ ...unavailable(1), available: true, required: false, source: "api" }), peek: () => null, invalidate: () => {} };
  const hosts = createHostRegistry(config.hosts.map((h: unknown) => makeHost(h, { pve: createPve(h), rebootRequired: reboot })));
  const app = createApp({ config, hosts, vnc: async () => ({ id: "0", password: "x" }), distDir: join(ROOT, "dist") });
  const count = (req: Request, env: unknown) => {
    const { pathname } = new URL(req.url);
    if (pathname.startsWith("/api/") && pathname !== "/api/health") state.got++;
    return app.fetch(req, env);
  };
  const http = serve({ fetch: count as never, port: 0, hostname: "127.0.0.1" }) as Server;
  if (!http.listening) await once(http, "listening");
  let port = (http.address() as AddressInfo).port;

  // The reverse proxy, on the server's side of the link.
  const front = H2
    ? createSecureServer({ ...tls, allowHTTP1: false }, (req, res) => {
        const headers = Object.fromEntries(Object.entries(req.headers).filter(([k]) => !k.startsWith(":")));
        const up = httpRequest({ port: (http.address() as AddressInfo).port, host: "127.0.0.1", method: req.method, path: req.url, headers: { ...headers, host: req.authority } }, (r) => {
          const { connection: _c, "keep-alive": _k, "transfer-encoding": _t, ...rest } = r.headers;
          res.writeHead(r.statusCode!, rest as never);
          r.pipe(res as never);
        });
        up.on("error", () => res.stream?.destroy());
        res.on("close", () => up.destroy());
        req.pipe(up);
      })
    : undefined;
  front?.on("sessionError", () => {});
  if (front) port = await portOf(front);

  // The link. Bytes of all connections queue for the same bandwidth.
  const live = new Set<{ dead: boolean }>();
  const link = { gone: false, dropped: false };
  const line = (kbps: number) => {
    let free = 0;
    return (bytes: number, extra: number) => {
      const now = performance.now();
      free = Math.max(now, free) + (bytes * 8) / kbps;
      return Math.max(0, free + LINK.rtt / 2 + extra - now);
    };
  };
  const up = line(LINK.up);
  const down = line(LINK.down);
  const wire = createServer({ noDelay: true }, (a: Socket) => {
    const b = connect({ port, host: "127.0.0.1", noDelay: true });
    const pair = { dead: link.gone };
    live.add(pair);
    let first = true;
    const pass = (from: Socket, to: Socket, delay: typeof up, opening: boolean) => {
      from.on("data", (d: Buffer) => {
        if (pair.dead) return;
        const ms = delay(d.length, opening ? LINK.rtt : 0);
        if (opening && first) setTimeout(() => (first = false), ms);
        if (!ms) return void to.write(d);
        setTimeout(() => pair.dead || to.write(d), ms);
      });
      from.on("error", () => {});
    };
    pass(a, b, (n, extra) => up(n, first ? extra : 0), true);
    pass(b, a, down, false);
    a.on("close", () => (live.delete(pair), b.destroy()));
    b.on("close", () => void (pair.dead || setTimeout(() => a.destroy(), LINK.rtt + 50)));
  });
  const wirePort = await portOf(wire);
  return {
    origin: `${H2 ? "https" : "http"}://localhost:${wirePort}`,
    cookie: signSession(config.sessionKey) as string,
    state,
    drop: () => live.forEach((p) => (p.dead = true)),
    vanish() {
      link.gone = true;
      this.drop();
    },
    async close() {
      wire.close();
      front?.close();
      http.closeAllConnections();
      http.close();
      pve.closeAllConnections();
      pve.close();
      for (const h of hosts.list) await h.pve.close();
    },
  };
}
type World = Awaited<ReturnType<typeof start>>;

// The server names every refused request (alerts are not set up here); not of interest.
console.warn = () => {};
const browser = await chromium.launch({ executablePath: chromePath(), headless: true });
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** `fallback` when it takes longer: a run that hangs must not hold up the rest. */
const within = <T>(ms: number, p: Promise<T>, fallback: T) => Promise.race([p, new Promise<T>((r) => setTimeout(() => r(fallback), ms).unref())]);

interface Result {
  ms: number;
  asked: number;
  reads: number;
  got: number;
  pve: number;
}
/** Opens `path`, lets it settle, and runs `act`, which returns when it started and what to wait for. */
async function run(i: number, path: string, act: (page: Page, w: World, fresh: () => Promise<number>) => Promise<number>): Promise<Result> {
  const w = await start();
  const context = await browser.newContext({ viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true, serviceWorkers: "block", ignoreHTTPSErrors: true });
  try {
    await context.addCookies([{ name: "pp_session", value: w.cookie, url: w.origin }]);
    await context.addInitScript(`
      let state = "visible";
      Object.defineProperty(document, "visibilityState", { get: () => state });
      Object.defineProperty(document, "hidden", { get: () => state === "hidden" });
      window.showPage = (s) => { state = s; document.dispatchEvent(new Event("visibilitychange", { bubbles: true })); };
    `);
    const page = await context.newPage();
    // The app goes on to load its other screens. A download cut off there holds its connection
    // for as long as the browser likes, which is not what is measured here.
    const loading = new Set<unknown>();
    let busyAt = Date.now();
    page.on("request", (r) => void (r.url().includes("/assets/") && (loading.add(r), (busyAt = Date.now()))));
    for (const end of ["requestfinished", "requestfailed"] as const) page.on(end as "requestfinished", (r) => void (loading.delete(r) && (busyAt = Date.now())));
    await page.goto(w.origin + path);
    await (path === "/guests" ? page.getByText("guest-100") : page.getByRole("navigation", { name: "Main" })).first().waitFor({ timeout: 30_000 });
    while (loading.size || Date.now() - busyAt < 3000) await pause(200);
    // At another moment between two polls in every run.
    await pause(3000 + i * 900);
    const seen = { asked: 0, reads: 0 };
    const from = Date.now();
    const log = (what: string, url: string) => VERBOSE && i === 0 && url.includes("/api/") && console.log(`      ${String(Date.now() - from).padStart(6)} ${what} ${url.replace(w.origin, "")}`);
    page.on("request", (r) => {
      if (r.url().includes("/api/health")) seen.asked++;
      else if (r.url().includes("/api/")) seen.reads++;
      log("sent    ", r.url());
    });
    page.on("requestfinished", (r) => log("answered", r.url()));
    page.on("requestfailed", (r) => log("failed  ", r.url()));
    const before = { ...w.state };
    const fresh = () => new Promise<number>((done) => page.on("requestfinished", (r) => void (r.url().includes("/api/pve/cluster/resources") && done(Date.now()))));
    const ms = await within(120_000, act(page, w, fresh), NaN);
    return { ms, ...seen, got: w.state.got - before.got, pve: w.state.pve - before.pve };
  } finally {
    await within(5000, context.close(), undefined);
    await within(5000, w.close(), undefined);
  }
}

const show = (page: Page, state: string) => page.evaluate((s) => (window as unknown as { showPage: (s: string) => void }).showPage(s), state);
const slow = (seconds: number) => async (page: Page, w: World) => {
  w.state.pveMs = seconds * 1000;
  // The first list asked for from now on, however often the app sends it.
  const isList = (r: { url: () => string }) => r.url().includes("/api/pve/cluster/resources");
  const from = Date.now();
  await page.waitForRequest(isList);
  const asked = Date.now();
  await page.waitForEvent("requestfinished", { predicate: isList, timeout: 60_000 });
  const took = Date.now() - asked;
  await pause(40_000 - (Date.now() - from));
  return took;
};
const scenarios: { name: string; path?: string; act: Parameters<typeof run>[2] }[] = [
  {
    name: "back",
    act: async (page, w, fresh) => {
      await show(page, "hidden");
      w.drop();
      await pause(8000);
      const next = fresh();
      const from = Date.now();
      await show(page, "visible");
      return (await next) - from;
    },
  },
  {
    name: "stays",
    act: async (_, w, fresh) => {
      const next = fresh();
      const from = Date.now();
      w.drop();
      return (await next) - from;
    },
  },
  { name: "slow 3", act: slow(3) },
  { name: "slow 8", act: slow(8) },
  { name: "slow 12", act: slow(12) },
  {
    name: "gone",
    act: async (page, w) => {
      const from = Date.now();
      w.vanish();
      await page.getByText("Cannot reach PocketPVE").first().waitFor({ timeout: 90_000 });
      const said = Date.now() - from;
      await pause(40_000 - said);
      return said;
    },
  },
  { name: "idle guests", act: async () => (await pause(60_000), 0) },
  { name: "idle home", path: "/", act: async () => (await pause(60_000), 0) },
];

const spread = (xs: number[]) => {
  // A run without fresh data after 2 minutes counts as the longest.
  const s = xs.map((x) => (Number.isNaN(x) ? 120_000 : x)).sort((a, b) => a - b);
  const mid = s[Math.floor(s.length / 2)]!;
  return s[0] === s.at(-1) ? `${mid}` : `${mid} (${s[0]}-${s.at(-1)})`;
};
console.log(`${ROOT.split("/").at(-1)}: ${RUNS} runs, link ${arg("link", "fast")}, ${H2 ? "HTTP/2" : "HTTP/1.1"}; median (min-max)`);
console.log(`${"".padEnd(12)}  ${"ms".padEnd(22)}  ${"reads".padEnd(12)}  ${"got".padEnd(12)}  ${"pve".padEnd(12)}  asked`);
const queue = scenarios.filter((x) => ONLY.split(",").some((o) => x.name.includes(o)));
const measure = async () => {
  for (let s = queue.shift(); s; s = queue.shift()) {
    const { name, path = "/guests", act } = s;
    const rs = await Promise.all(Array.from({ length: RUNS }, (_, i) => run(i, path, act)));
    const col = (k: keyof Result) => spread(rs.map((r) => r[k]));
    console.log(`${name.padEnd(12)}  ${col("ms").padEnd(22)}  ${col("reads").padEnd(12)}  ${col("got").padEnd(12)}  ${col("pve").padEnd(12)}  ${col("asked")}`);
  }
};
await Promise.all(Array.from({ length: Number(arg("jobs", "2")) }, measure));
await browser.close();
process.exit(0);
