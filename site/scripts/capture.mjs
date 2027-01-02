// Produces every screenshot used by the website and the docs, from invented demo data only.
//
//   pnpm dev:web                         (Vite on :5173; no backend needed)
//   node site/scripts/capture.mjs        (run from the repository root)
//
// Options: --base=http://localhost:5173   --only=<substring of a scene name>
//          --raw=shots/site-raw           (PNG masters, 390x844 @3x; gitignored)
//          --jobs=6                       (scenes captured at the same time)
//          --skip-extras                  (do not regenerate the OG image and favicons)
//          --force                        (encode into site/assets even when the run had problems)
//
// Output: site/assets/screens/<scene>-<dark|light>.webp (780x1688); for the scenes on
//         the website also <scene>-dark.jpg (fallback for browsers without WebP) and
//         <scene>-small-<theme>.webp (390x844, for standard-density displays);
//         site/assets/og.png, favicons.
//
// SAFETY
//   * Every request to /api/** is answered here from site/scripts/demo-fixtures.mjs.
//     Nothing is forwarded: there is no fallback to the dev server's proxy.
//   * A request without a mock is answered with 501, recorded, and fails the run.
//   * WebSockets under /api/ (consoles) are mocked too, and never connect upstream.
//   * Requests to any origin other than --base are aborted and fail the run.
//   * Service workers are blocked so nothing bypasses the routing above.
//   * This script never reads .env.
//   * A run with problems writes only the raw PNGs: nothing in site/assets changes
//     unless --force is given.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "playwright-core";
import * as fx from "./demo-fixtures.mjs";
import { arg, chromePath, openLogsFromPages } from "../../web/scripts/lib.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SITE = resolve(HERE, "..");
const BASE = arg("base", "http://localhost:5173");
const ONLY = arg("only", "");
const RAW = resolve(arg("raw", join(SITE, "..", "shots", "site-raw")));
const OUT = join(SITE, "assets", "screens");
const OUT_W = 780;
const OUT_H = 1688;
/** Scenes on the website, which also need the small and JPEG versions. `pnpm site:copy` fails when
 *  a page uses an image that is missing here. */
const WEBSITE = new Set([
  "activity", "alerts", "backups", "console", "create-ct", "guest-config", "guest-confirm", "guest-firewall", "guest-metrics",
  "guest-protected", "guests", "guests-search", "home", "home-hosts", "node-disks", "node-updates", "storage-forecast", "task-log", "themes",
]);
mkdirSync(RAW, { recursive: true });
mkdirSync(OUT, { recursive: true });

const problems = [];
const FAKE_PID = "000FA4E0";
const fakeUpid = (type, id) =>
  `UPID:${fx.NODE}:${FAKE_PID}:00C0FFEE:${Math.floor(Date.now() / 1000).toString(16).toUpperCase()}:${type}:${id}:pocketpve@pve!app:`;

/** The whole fake backend. Returns { body, status? } or undefined when there is no mock. */
function mock(method, path, q, state, host = "home") {
  const ok = (body, status = 200) => ({ body, status });
  if (path === "health") return ok({ ok: true });
  if (path === "auth/me") return ok(state.authed ? fx.me : { authenticated: false });
  if (path === "auth/login") return ok({ ok: true });
  if (path === "auth/logout") return ok({ ok: true });
  if (path === "host/sensors") return ok(fx.sensors);
  if (path === "host/reboot-required") return ok(host === "home" ? { ...fx.rebootRequired(), required: !!state.reboot, flag: !!state.reboot, kernelPending: !!state.reboot } : fx.rebootRequired());
  if (path === "overview") return ok(fx.overview());
  if (path === "alerts") return ok(fx.alerts());
  if (path === "alerts/channels") return ok(fx.channels());
  if (path === "alerts/settings") return ok(fx.alertSettings());
  if (path === "alerts/push/key") return ok({ publicKey: "BDemoDemoDemoDemoDemoDemoDemoDemoDemoDemoDemoDemoDemoDemoDemoDemoDemoDemoDemoDemoDemoDemoDemo" });
  if (path === "alerts/push/status") return ok({ subscribed: true, devices: 2 });
  if (path === "backups") return ok(host === "home" ? fx.backupCoverage() : { ...fx.backupCoverage(), guests: [], orphans: [], storages: [], runs: [], summary: { guests: 0, skipped: 0, stale: 0, unknown: 0, noJob: 0, singleCopy: 0, onDegradedOnly: 0, orphans: 0, orphanBytes: 0 } });
  if (path === "backups/skipped") return ok({ guests: [] });
  if (path === "forecast/storage") return ok(host === "home" ? fx.forecast() : { storages: [] });
  if (path === "security") return ok(fx.security());
  if (path === "activity") return ok(fx.activity());
  if (path === "approvals") return ok({ approvals: [], pending: 0 });
  if (path === "agents")
    return ok({ tokens: [], hosts: fx.me.hosts?.map(({ id, name }) => ({ id, name })) ?? [], scopes: ["read", "operate", "admin"], approvalKeys: [], defaults: { approval: {}, ratePerMin: 60, approvalTimeoutMin: 15 }, pending: 0 });
  if (path === "guests/find") return ok(fx.guestFind());
  if (path === "backup-tests") return ok({ available: true, reason: null, active: null, leftovers: [], results: [], last: null });
  if (/^hosts\/[^/]+\/status$/.test(path)) return ok({ online: !path.includes("/lab/") });
  if (!path.startsWith("pve/")) return undefined;
  const p = decodeURIComponent(path.slice(4));

  // Mutations: answered with a fake task id whose status is mocked below.
  if (method !== "GET") {
    state.mutations.push(`${method} ${p}`);
    const m = /^nodes\/[^/]+\/(qemu|lxc)\/(\d+)\/status\/(\w+)$/.exec(p);
    if (m) return ok(fakeUpid(`${m[1] === "qemu" ? "qm" : "vz"}${m[3]}`, m[2]));
    const s = /^nodes\/[^/]+\/(qemu|lxc)\/(\d+)\/snapshot/.exec(p);
    if (s) return ok(fakeUpid(`${s[1] === "qemu" ? "qm" : "vz"}snapshot`, s[2]));
    return undefined;
  }

  if (p.includes(`:${FAKE_PID}:`)) {
    if (p.endsWith("/status")) {
      const [, , , , , type, id, user] = /UPID:[^/]+/.exec(p)[0].split(":");
      const base = { upid: /UPID:[^/]+/.exec(p)[0], node: fx.NODE, type, id, user, pid: 1, pstart: 1, starttime: Math.floor(Date.now() / 1000) - 3 };
      return ok(state.taskResult === "running" ? { ...base, status: "running" } : { ...base, status: "stopped", exitstatus: "OK" });
    }
    if (p.endsWith("/log")) return ok([]);
  }

  if (p === "cluster/firewall/macros") return ok(fx.firewallMacros);
  if (p === "cluster/firewall/options") return ok({ enable: 1, policy_in: "DROP", policy_out: "ACCEPT", digest: "0123456789abcdef0123456789abcdef01234567" });
  if (p === "cluster/firewall/groups") return ok([]);
  if (p === "cluster/options") return ok({ keyboard: "en-us" });
  if (p === "cluster/nextid") return ok(130);
  if (p === "version") return ok({ version: "9.2.3", release: "9.2", repoid: "0a1b2c3d4e5f6071" });
  if (p === "cluster/resources") return ok(fx.resources());
  if (p === "cluster/tasks") return ok(fx.tasks());
  if (p === "cluster/status") return ok([{ type: "node", id: `node/${fx.NODE}`, name: fx.NODE, online: 1, local: 1, nodeid: 0, ip: "10.20.0.2" }]);
  if (p === "nodes") return ok([fx.nodeResource]);
  if (p === "cluster/backup") return ok(fx.backupJobs);
  if (p === "cluster/backup-info/not-backed-up") return ok(fx.notBackedUp);

  // Read ahead for the host cards; the second host is never opened in a scene.
  if (p === "nodes/pve-office/status") return ok(fx.nodeStatus);
  if (p === "nodes/pve-office/rrddata") return ok(fx.rrd(q.get("timeframe") ?? "hour", "node", 2));

  const n = new RegExp(`^nodes/${fx.NODE}/(.*)$`).exec(p);
  if (!n) return undefined;
  const rest = n[1];
  if (rest === "status") return ok(fx.nodeStatus);
  if (rest === "config") return ok(fx.nodeConfig);
  if (rest === "rrddata") return ok(fx.rrd(q.get("timeframe") ?? "hour", "node"));
  if (rest === "storage") return ok(fx.nodeStorages());
  if (rest === "services") return ok(fx.services);
  if (rest === "disks/list") return ok(fx.disks);
  if (rest === "disks/smart") return ok(fx.smart);
  if (rest === "disks/zfs") return ok([{ name: "rpool", size: 928 * 1024 ** 3, alloc: 784 * 1024 ** 3, free: 144 * 1024 ** 3, frag: 21, dedup: 1, health: "ONLINE" }]);
  if (rest === "disks/lvm") return ok({ leaf: 0, children: [] });
  if (rest === "disks/lvmthin") return ok([]);
  if (rest === "network") return ok(fx.network);
  if (rest === "certificates/info") return ok(fx.certificates());
  if (rest === "apt/update") return ok(fx.aptUpdates);
  if (rest === "journal") return ok(fx.journal());
  if (rest === "syslog") return ok(fx.journal().map((t, i) => ({ n: i + 1, t })));
  if (rest === "dns") return ok({ search: "lab.example", dns1: "10.20.0.53" });
  if (rest === "time") return ok({ timezone: "UTC", time: Math.floor(Date.now() / 1000), localtime: Math.floor(Date.now() / 1000) });
  if (rest === "subscription") return ok({ status: "notfound", message: "There is no subscription key" });
  if (rest === "tasks") {
    const vmid = q.get("vmid");
    let list = fx.tasks();
    if (vmid) list = list.filter((t) => t.id === vmid);
    if (q.get("errors") === "1") list = list.filter((t) => t.status && t.status !== "OK");
    if (q.get("typefilter")) list = list.filter((t) => t.type === q.get("typefilter"));
    if (q.get("source") === "active") list = list.filter((t) => !t.status);
    if (q.get("source") === "archive") list = list.filter((t) => t.status);
    if (q.get("since")) list = list.filter((t) => Math.abs(t.starttime - Number(q.get("since"))) < 5);
    const start = Number(q.get("start") ?? 0);
    return ok(list.slice(start, start + Number(q.get("limit") ?? 50)));
  }
  let m;
  if ((m = /^tasks\/([^/]+)\/(status|log)$/.exec(rest))) {
    const [, , , , , type, id] = m[1].split(":");
    const t = fx.tasks().find((x) => x.type === type && x.id === id) ?? fx.tasks()[0];
    if (m[2] === "log") return ok(fx.taskLog().slice(Number(q.get("start") ?? 0)));
    return ok({ ...t, status: t.status ? "stopped" : "running", ...(t.status ? { exitstatus: t.status } : {}) });
  }
  if ((m = /^storage\/([^/]+)\/(status|content|rrddata)$/.exec(rest))) {
    const st = fx.nodeStorages().find((s) => s.storage === m[1]);
    if (!st) return ok({ message: "no such storage" }, 500);
    if (m[2] === "status") return ok(st);
    if (m[2] === "rrddata") return ok(fx.rrd(q.get("timeframe") ?? "hour", "storage"));
    let list = fx.storageContent(m[1]);
    if (q.get("content")) list = list.filter((v) => v.content === q.get("content"));
    if (q.get("vmid")) list = list.filter((v) => String(v.vmid) === q.get("vmid"));
    return ok(list);
  }
  if ((m = /^(qemu|lxc)\/(\d+)\/(.+)$/.exec(rest))) {
    const res = fx.guests.find((x) => x.type === m[1] && String(x.vmid) === m[2]);
    if (!res) return ok({ message: `Configuration file 'nodes/${fx.NODE}/${m[1]}/${m[2]}.conf' does not exist` }, 500);
    const sub = m[3];
    if (sub === "status/current") return ok(fx.guestCurrent(res));
    if (sub === "config") return ok(fx.guestConfig(m[1]));
    if (sub === "pending") return ok(Object.entries(fx.guestConfig(m[1])).map(([key, value]) => ({ key, value })));
    if (sub === "rrddata") return ok(fx.rrd(q.get("timeframe") ?? "hour", "guest", res.vmid));
    if (sub === "snapshot") return ok(fx.snapshots);
    if (sub === "interfaces") return ok(fx.lxcInterfaces);
    if (sub === "agent/network-get-interfaces") return ok(fx.agentInterfaces);
    if (sub === "agent/get-fsinfo") return ok(fx.agentFsinfo);
    if (sub === "firewall/options") return ok(fx.firewallOptions);
    if (sub === "firewall/rules") return ok(fx.firewallRules);
    if (sub === "firewall/aliases") return ok(fx.firewallAliases);
    if (sub === "firewall/ipset") return ok(fx.firewallIpsets);
    if (sub === "firewall/ipset/blocked") return ok(fx.firewallIpsetEntries);
    if (sub === "firewall/refs") return ok(fx.firewallRefs);
    if (sub === "firewall/log") return ok([]);
  }
  return undefined;
}

/** state: per-scene knobs. */
async function install(context, state, name) {
  const origin = new URL(BASE).origin;
  await context.route("**/*", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.protocol === "data:" || url.protocol === "blob:") return route.continue();
    if (url.origin !== origin) {
      problems.push(`${name}: request to foreign origin blocked: ${url.origin}${url.pathname}`);
      return route.abort("blockedbyclient");
    }
    if (!url.pathname.startsWith("/api/")) return route.continue(); // the app's own code from Vite
    const path = url.pathname.replace(/^\/api\//, "");
    let res;
    try {
      const host = req.headers()["x-pocketpve-host"] || "home";
      res = mock(req.method(), path, url.searchParams, state, host);
    } catch (e) {
      problems.push(`${name}: mock threw for ${req.method()} ${path}: ${e.message}`);
    }
    if (!res) {
      problems.push(`${name}: UNMOCKED ${req.method()} /api/${path}${url.search} (answered 501, never forwarded)`);
      return route.fulfill({ status: 501, contentType: "application/json", body: JSON.stringify({ message: "not mocked in capture.mjs" }) });
    }
    return route.fulfill({ status: res.status ?? 200, contentType: "application/json", body: JSON.stringify(res.body) });
  });
  await openLogsFromPages(context);
  // Consoles: a canned session. The handler never calls connectToServer(), so nothing goes upstream.
  await context.routeWebSocket(/\/api\//, (ws) => {
    const url = new URL(ws.url());
    if (!url.pathname.startsWith("/api/console/term")) {
      problems.push(`${name}: UNMOCKED WebSocket ${url.pathname}${url.search} (closed, never forwarded)`);
      ws.close({ code: 1011, reason: "not mocked" });
      return;
    }
    ws.send(JSON.stringify({ type: "ready" }));
    const feed = () => ws.send(Buffer.from(fx.terminal, "utf8"));
    setTimeout(feed, 150);
  });
}

const settle = async (page, ms = 600) => {
  await page.waitForLoadState("networkidle").catch(() => {});
  await page.waitForTimeout(ms);
};
const moreButton = (page, nth = 0) => page.getByRole("button", { name: /^Actions for / }).nth(nth);

/** name, path, optional setup(state) before load, optional act(page, state) after load.
 *  Add a scene here when a new app screen lands, then reference <name>-dark.webp on the page. */
const hostView = (page) => page.getByRole("link", { name: /^Home lab/ }).or(page.getByRole("button", { name: /^Home lab: reachable\. Open/ })).first().click();
const SCENES = [
  {
    name: "home-hosts",
    path: "/",
    act: (page) => page.evaluate(() => {
      const h = [...document.querySelectorAll("h2,h3,div,span")].find((e) => e.childElementCount === 0 && e.textContent.trim() === "Hosts");
      if (h) window.scrollTo(0, h.getBoundingClientRect().top + window.scrollY - 104);
    }),
    expect: (p) => p.getByText("Lab is not answering").first(),
  },
  { name: "home", path: "/", act: hostView, expect: (p) => p.getByText("local-zfs").first() },
  { name: "guests", path: "/guests" },
  { name: "guests-search", path: "/guests?q=10.20.0.11" },
  {
    name: "guest-confirm",
    path: "/guests?sort=cpu",
    act: async (page) => {
      await moreButton(page, 0).click();
      await page.getByRole("dialog").getByRole("button", { name: /^Stop/ }).click();
    },
  },
  {
    name: "guest-protected",
    path: "/guests?q=docker",
    act: (page) => moreButton(page, 0).click(),
  },
  {
    name: "task-running",
    path: "/guests?sort=cpu",
    setup: (s) => (s.taskResult = "running"),
    act: async (page) => {
      await moreButton(page, 0).click();
      await page.getByRole("dialog").getByRole("button", { name: /^Reboot/ }).click();
      await page.getByRole("button", { name: /^Reboot (CT|VM) \d+$/ }).click();
      await page.waitForTimeout(1200);
    },
  },
  ...(await import("./scenes-extra.mjs")).default,
];

const VIEWS = [
  { theme: "dark" },
  { theme: "light" },
];

const browser = await chromium.launch({ executablePath: chromePath() });
const shot = [];

async function shoot(view, sc) {
  const name = `${sc.name}-${view.theme}`;
  if (ONLY && !name.includes(ONLY)) return;
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 3,
    isMobile: true,
    hasTouch: true,
    colorScheme: view.theme,
    serviceWorkers: "block",
    timezoneId: "UTC",
    locale: "en-GB",
  });
  await context.addInitScript((theme) => {
    try {
      localStorage.setItem("pp-theme", theme);
      localStorage.setItem("pocketpve.favourites", JSON.stringify([
        { host: "home", type: "lxc", vmid: 112, name: "media" },
        { host: "home", type: "qemu", vmid: 101, name: "home-assistant" },
        { host: "office", type: "qemu", vmid: 200, name: "file-server" },
      ]));
    } catch {}
  }, view.theme);
  const state = { authed: true, mutations: [], taskResult: "ok" };
  sc.setup?.(state);
  await install(context, state, name);
  const page = await context.newPage();
  page.on("pageerror", (e) => problems.push(`${name}: pageerror ${e.message}`));
  page.on("console", (m) => {
    if (m.type() === "error" && !/Failed to load resource/.test(m.text())) problems.push(`${name}: console ${m.text()}`);
  });
  try {
    await page.goto(`${BASE}${sc.path}`);
    await settle(page, sc.wait ?? 600);
    if (sc.act) {
      await sc.act(page, state);
      await page.waitForTimeout(500);
    }
    if (await page.locator("vite-error-overlay").count()) throw new Error("Vite error overlay is showing");
    // Never publish an unfinished screen: a placeholder page or a missing landmark fails the
    // scene and leaves the previous capture (if any) untouched.
    const text = await page.locator("body").innerText();
    if (/not built yet|more coming|console coming|something went wrong/i.test(text)) throw new Error("the app rendered a placeholder or error screen; capture skipped");
    if (sc.expect) await sc.expect(page).first().waitFor({ state: "visible", timeout: 4000 }).catch(() => { throw new Error("expected content is missing; capture skipped"); });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    if (overflow > 0) problems.push(`${name}: horizontal overflow of ${overflow}px`);
    const file = join(RAW, `${name}.png`);
    await page.screenshot({ path: file });
    shot.push({ name, scene: sc.name, theme: view.theme, file });
    console.log(`shot ${name}${state.mutations.length ? `  (intercepted, never sent: ${state.mutations.join(", ")})` : ""}`);
  } catch (e) {
    problems.push(`${name}: ${e.message.split("\n")[0]}`);
    // For debugging only; never encoded into site/assets.
    await page.screenshot({ path: join(RAW, `${name}-FAILED.png`) }).catch(() => {});
  } finally {
    await context.close();
  }
}

/** Downscale the @3x masters to 2x and encode with Chromium's own encoders (no image tools needed). */
async function encode(page, item) {
  const b64 = readFileSync(item.file).toString("base64");
  const out = await page.evaluate(
    async ({ b64, w, h, jpeg, small }) => {
      const img = new Image();
      img.src = `data:image/png;base64,${b64}`;
      await img.decode();
      const draw = (w, h) => {
        const c = document.createElement("canvas");
        c.width = w;
        c.height = h;
        const ctx = c.getContext("2d");
        ctx.imageSmoothingQuality = "high";
        ctx.drawImage(img, 0, 0, w, h);
        return c;
      };
      const c = draw(w, h);
      return {
        webp: c.toDataURL("image/webp", 0.82),
        jpg: jpeg ? c.toDataURL("image/jpeg", 0.8) : null,
        small: small ? draw(w / 2, h / 2).toDataURL("image/webp", 0.82) : null,
      };
    },
    { b64, w: OUT_W, h: OUT_H, jpeg: item.theme === "dark" && WEBSITE.has(item.scene), small: WEBSITE.has(item.scene) },
  );
  const save = (dataUrl, ext, name = item.name) => {
    const buf = Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64");
    writeFileSync(join(OUT, `${name}.${ext}`), buf);
    return buf.length;
  };
  const webp = save(out.webp, "webp");
  const jpg = out.jpg ? save(out.jpg, "jpg") : 0;
  if (out.small) save(out.small, "webp", `${item.scene}-small-${item.theme}`);
  console.log(`  ${item.name}: webp ${(webp / 1024).toFixed(0)} KB${jpg ? `, jpg ${(jpg / 1024).toFixed(0)} KB` : ""}`);
}

async function extras(context) {
  const page = await context.newPage();
  // Open Graph image, rendered from a local template that uses the captured screens.
  await page.setViewportSize({ width: 1200, height: 630 });
  await page.goto(pathToFileURL(join(HERE, "og.html")).href);
  await page.waitForLoadState("load");
  await page.evaluate(() => Promise.all([...document.images].map((i) => i.decode().catch(() => {}))));
  await page.screenshot({ path: join(SITE, "assets", "og.png") });
  // Favicons from the app icon.
  const svg = readFileSync(join(SITE, "assets", "icon.svg"), "utf8");
  for (const [size, file] of [[32, "favicon-32.png"], [180, "apple-touch-icon.png"]]) {
    await page.setViewportSize({ width: size, height: size });
    await page.setContent(`<style>html,body{margin:0;background:transparent}svg{display:block;width:${size}px;height:${size}px}</style>${svg}`);
    await page.screenshot({ path: join(SITE, "assets", file), omitBackground: true });
  }
  await page.close();
  console.log("wrote og.png, favicon-32.png, apple-touch-icon.png");
}

try {
  // A few scenes at a time: each has its own browser context, so they do not affect each other.
  const queue = VIEWS.flatMap((view) => SCENES.map((sc) => [view, sc]));
  await Promise.all(Array.from({ length: Number(arg("jobs", 6)) }, async () => {
    for (let next = queue.shift(); next; next = queue.shift()) await shoot(...next);
  }));
  if (problems.length && !arg("force", false)) {
    console.log(`\n${problems.length} problem(s): raw PNGs are in ${RAW}; nothing in site/assets was changed (--force to encode anyway).`);
    shot.length = 0;
  }
  const context = await browser.newContext({ deviceScaleFactor: 1 });
  const page = await context.newPage();
  console.log("encoding");
  for (const item of shot) await encode(page, item);
  await page.close();
  if (!arg("skip-extras", false) && !ONLY && shot.length) await extras(context);
  await context.close();
} finally {
  await browser.close();
}
if (problems.length) {
  console.log("\nPROBLEMS (the run is not clean; do not publish these captures without checking)");
  for (const p of problems) console.log(` - ${p}`);
  process.exitCode = 1;
} else console.log("\nclean: every /api request was mocked, no console errors, no overflow");
