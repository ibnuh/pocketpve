// Cluster features (node picker, Cluster tab with HA and Ceph, migration, node-aware SSH
// features) driven against mocks, with assertions; screenshots at 390 and 412 px.
//
//   node web/scripts/shots-cluster.mjs                      3-node cluster mock (fixtures-cluster.mjs)
//   node web/scripts/shots-cluster.mjs --standalone         single-node mock (fixtures.mjs): no cluster UI
//   node --env-file=.env web/scripts/shots-cluster.mjs --live   the real hosts, GET only: no cluster UI
//
// Options: --base=http://localhost:5173  --out=shots/cluster  --only=<substring>
//          DEBUG_REQ=<path substring> prints matching requests with the page they came from.
//
// SAFETY: in the mocks every /api request is answered here and nothing reaches a server. In
// --live every non-GET under /api is answered here (403) and recorded as a failure; only
// GETs reach the server. Exits 1 when an assertion fails.
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import * as cx from "./fixtures-cluster.mjs";
import * as fx from "./fixtures.mjs";

const arg = (name, fallback) => {
  const hit = process.argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return fallback;
  return hit.includes("=") ? hit.slice(hit.indexOf("=") + 1) : true;
};
const BASE = arg("base", "http://localhost:5173");
const OUT = arg("out", "shots/cluster");
const ONLY = String(arg("only", "") || "");
const LIVE = !!arg("live", false);
const STANDALONE = !!arg("standalone", false);
const MODE = LIVE ? "live" : STANDALONE ? "standalone" : "cluster";
mkdirSync(OUT, { recursive: true });

function chromePath() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const cache = join(homedir(), ".cache", "ms-playwright");
  const dirs = readdirSync(cache).filter((d) => /^chromium-\d+$/.test(d)).sort().reverse();
  for (const d of dirs) {
    const p = join(cache, d, "chrome-linux64", "chrome");
    if (existsSync(p)) return p;
  }
  throw new Error(`No Chromium in ${cache}; set CHROME_PATH`);
}

const json = (route, body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
const FAKE = "0000FA4E";
const fakeUpid = (node, type, id) => `UPID:${node}:${FAKE}:00ABCDEF:${Math.floor(Date.now() / 1000).toString(16).toUpperCase()}:${type}:${id}:root@pam!pocketpve:`;

const failures = [];
const assert = (ok, what) => {
  if (!ok) failures.push(`${current}: ${what}`);
  console.log(`  ${ok ? "ok  " : "FAIL"} ${what}`);
};
let current = "";

/** Mock backend for the 3-node cluster. */
function clusterApi(path, state) {
  const p = path.replace(/^pve\//, "");
  if (path === "auth/me") return cx.me;
  if (path === "host/sensors") return cx.sensors;
  if (path === "host/reboot-required") return cx.rebootRequired;
  if (path.startsWith("alerts")) return { enabled: false, open: [], items: [], alerts: [] };
  if (!path.startsWith("pve/")) return { status: 404, body: { message: `no mock for ${path}` } };
  if (p === "cluster/resources") return cx.resources(state);
  if (p === "cluster/status") return cx.clusterStatus(state);
  if (p === "cluster/tasks") return [];
  if (p === "cluster/ha/status/current") return cx.haStatus;
  if (p === "cluster/ha/resources") return cx.haResources;
  // PVE 8: no rules endpoint, HA groups instead.
  if (p === "cluster/ha/rules") return state.pve8 ? { status: 501, body: { message: "Method 'GET /cluster/ha/rules' not implemented" } } : cx.haRules;
  if (p === "cluster/ha/groups")
    return state.pve8 ? cx.haGroups : { status: 500, body: { message: "cannot index groups: ha groups have been migrated to rules" } };
  if (p === "cluster/ceph/status") return state.noCeph ? { status: 500, body: { message: "binary not installed: /usr/bin/ceph-mon" } } : cx.cephStatus;
  if (/^nodes\/[^/]+\/ceph\/pool$/.test(p)) return cx.cephPools;
  if (p === "cluster/backup") return [];
  if (p === "cluster/backup-info/not-backed-up") return [];
  let m = /^nodes\/([^/]+)\/status$/.exec(p);
  if (m) return cx.nodeStatus(m[1]);
  if (/^nodes\/[^/]+\/rrddata$/.test(p)) return cx.rrd();
  if (/^nodes\/[^/]+\/(config)$/.test(p)) return {};
  if (/^nodes\/[^/]+\/subscription$/.test(p)) return { status: "notfound" };
  if (/^nodes\/[^/]+\/(certificates\/info|apt\/update|tasks|storage|network|disks\/list|services)$/.test(p)) return [];
  if (/^nodes\/[^/]+\/apt\/versions$/.test(p)) return [];
  m = /^nodes\/([^/]+)\/(qemu|lxc)\/(\d+)\/migrate$/.exec(p);
  if (m) return cx.prechecks[`${m[2]}/${m[3]}`] ?? { running: 0 };
  m = /^nodes\/([^/]+)\/(qemu|lxc)\/(\d+)\/status\/current$/.exec(p);
  if (m) return cx.guestStatus(m[2], Number(m[3]));
  m = /^nodes\/([^/]+)\/(qemu|lxc)\/(\d+)\/(config|pending)$/.exec(p);
  if (m) return m[4] === "config" ? cx.guestConfig(m[2], Number(m[3])) : [];
  if (/^nodes\/[^/]+\/(qemu|lxc)\/\d+\/(snapshot|firewall\/rules|firewall\/options)$/.test(p)) return [];
  if (/^nodes\/[^/]+\/(qemu|lxc)\/\d+\/(rrddata)$/.test(p)) return [];
  if (/^nodes\/[^/]+\/(qemu|lxc)\/\d+\/(agent\/network-get-interfaces|interfaces)$/.test(p)) return { status: 500, body: { message: "no agent" } };
  if (/^nodes\/[^/]+\/tasks\/[^/]+\/status$/.test(p)) return { status: "stopped", exitstatus: "OK" };
  if (/^nodes\/[^/]+\/tasks\/[^/]+\/log$/.test(p)) return [];
  state.unmocked.add(p);
  return [];
}

/** Mock backend for one standalone node (fixtures.mjs, the PVE 9.2 shapes). */
function standaloneApi(path, state) {
  const p = path.replace(/^pve\//, "");
  if (path === "auth/me") return { ...fx.me, features: { sensors: true, nodeShell: "ssh", upgrade: true, wol: false } };
  if (path === "host/sensors") return fx.sensors;
  if (path === "host/reboot-required") return { available: true, required: false, source: "ssh", flag: false, packages: [], runningKernel: "6.17.2-1-pve", newestKernel: "6.17.2-1-pve", kernelPending: false, checkedAt: Date.now() };
  if (path.startsWith("alerts")) return { enabled: false, open: [], items: [], alerts: [] };
  if (p === "cluster/resources") return fx.resources();
  if (p === "cluster/status") return [{ nodeid: 0, local: 1, ip: "10.20.0.2", id: `node/${fx.NODE}`, level: "", name: fx.NODE, online: 1, type: "node" }];
  if (p === "cluster/tasks") return fx.tasks();
  if (p === `nodes/${fx.NODE}/status`) return fx.nodeStatus;
  if (/^nodes\/[^/]+\/rrddata$/.test(p)) return fx.rrd();
  if (/^cluster\/(ha|ceph)\//.test(p)) return { status: 500, body: { message: "should not be asked on a standalone node" } };
  return clusterApi(path, state);
}

async function install(page, state) {
  await page.routeWebSocket(/\/api\/console\//, (ws) => {
    state.sockets.push(ws.url());
    ws.close();
  });
  await page.route("**/api/**", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const path = decodeURIComponent(url.pathname.replace(/^\/api\//, ""));
    const method = req.method();
    state.requests.push(`${method} ${path}${url.search}`);
    if (process.env.DEBUG_REQ && path.includes(process.env.DEBUG_REQ)) console.log("   ->", method, path, page.url());
    if (method !== "GET") {
      if (LIVE && !path.startsWith("auth/")) {
        failures.push(`${current}: LIVE mutation attempted: ${method} ${path}`);
        return json(route, { message: "blocked by shots-cluster.mjs" }, 403);
      }
      if (LIVE) return route.fallback();
      if (path === "auth/login" || path === "auth/logout") return json(route, { ok: true });
      let body = {};
      try {
        body = req.postDataJSON() ?? {};
      } catch {}
      state.mutations.push({ method, path, body });
      const m = /^pve\/nodes\/([^/]+)\/(qemu|lxc)\/(\d+)\/migrate$/.exec(path);
      if (m) return json(route, fakeUpid(m[1], m[2] === "qemu" ? "qmigrate" : "vzmigrate", m[3]));
      return json(route, { message: "not mocked" }, 403);
    }
    if (path.includes(`:${FAKE}:`)) return json(route, path.endsWith("/status") ? { status: "stopped", exitstatus: "OK" } : []);
    if (LIVE) return route.fallback();
    const res = (STANDALONE ? standaloneApi : clusterApi)(path, state);
    if (res && typeof res === "object" && "status" in res && "body" in res && typeof res.status === "number") return json(route, res.body, res.status);
    return json(route, res);
  });
}

async function settle(page, ms = 500) {
  await page.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => {});
  await page.waitForTimeout(ms);
}

const VIEWS = [
  { suffix: "390", viewport: { width: 390, height: 844 } },
  { suffix: "412", viewport: { width: 412, height: 915 } },
];

const browser = await chromium.launch({ executablePath: chromePath() });
let storage;

async function liveLogin() {
  const pw = process.env.APP_PASSWORD;
  if (!pw) throw new Error("APP_PASSWORD missing: run with node --env-file=.env");
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(`${BASE}/`);
  const field = page.locator("#password");
  const nav = page.getByRole("navigation", { name: "Main" });
  await field.or(nav).first().waitFor({ timeout: 15_000 });
  if (await field.isVisible()) {
    await field.fill(pw);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
  }
  await nav.waitFor({ timeout: 10_000 });
  storage = await context.storageState();
  await context.close();
}

let HOST = "";

async function run(name, view, path, fn, setup) {
  const id = `${MODE}${HOST ? `-${HOST}` : ""}-${name}-${view.suffix}`;
  if (ONLY && !id.includes(ONLY)) return;
  current = id;
  console.log(id);
  const context = await browser.newContext({
    viewport: view.viewport,
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    colorScheme: "dark",
    ...(storage ? { storageState: storage } : {}),
  });
  if (HOST) await context.addInitScript((h) => localStorage.setItem("pocketpve.host", h), HOST);
  const page = await context.newPage();
  const state = { requests: [], aborted: [], mutations: [], sockets: [], unmocked: new Set(), ...(setup ?? {}) };
  // React StrictMode (dev) mounts twice; the first fetch is cancelled and asked again.
  page.on("requestfailed", (r) => {
    const u = new URL(r.url());
    if (u.pathname.startsWith("/api/")) state.aborted.push(`${r.method()} ${decodeURIComponent(u.pathname.replace(/^\/api\//, ""))}`);
  });
  page.on("pageerror", (e) => failures.push(`${id}: pageerror ${e.message}`));
  page.on("console", (m) => {
    if (m.type() === "error" && !/Failed to load resource|net::ERR|WebSocket/.test(m.text())) failures.push(`${id}: console ${m.text()}`);
  });
  await install(page, state);
  await page.goto(`${BASE}${path}`);
  await settle(page);
  try {
    await fn(page, state, view);
  } catch (e) {
    failures.push(`${id}: threw ${e.message.split("\n")[0]}`);
  }
  // No horizontal page scroll at phone width.
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert(overflow <= 0, `no horizontal scroll (${overflow}px)`);
  await page.screenshot({ path: join(OUT, `${id}.png`), fullPage: false });
  if (state.unmocked.size) console.log(`  (unmocked GETs: ${[...state.unmocked].join(", ")})`);
  await context.close();
  return state;
}

const shot = (page, view, name) => page.screenshot({ path: join(OUT, `${MODE}${HOST ? `-${HOST}` : ""}-${name}-${view.suffix}.png`), fullPage: false });
const dialog = (page) => page.getByRole("dialog").last();
const scrollToHeading = (page, text) =>
  page.evaluate((t) => {
    const el = [...document.querySelectorAll("h2")].find((h) => h.textContent?.trim().startsWith(t));
    el?.scrollIntoView({ block: "start" });
    window.scrollBy(0, -120);
  }, text);
const openActions = async (page, name) => {
  await page.getByRole("button", { name: `Actions for ${name}` }).click();
  await page.waitForTimeout(400);
};

// ---------------------------------------------------------------------------------------
// The 3-node cluster
// ---------------------------------------------------------------------------------------
async function clusterSuite(view) {
  await run("home", view, "/", async (page, state) => {
    assert(await page.getByRole("heading", { name: /Cluster homelab/ }).isVisible(), "Home names the cluster");
    for (const n of cx.NODES) assert((await page.getByRole("link", { name: new RegExp(`^${n}, online`) }).count()) === 1, `Home lists ${n}`);
    await scrollToHeading(page, "Cluster");
    await shot(page, view, "home-nodes");
    await scrollToHeading(page, "Storage");
    const text = await page.locator("main").innerText();
    assert((text.match(/ceph-vm/g) ?? []).length === 1, "shared storage listed once");
    assert((text.match(/\blocal-lvm\b/g) ?? []).length === 3, "local-lvm listed per node");
    assert(!state.requests.some((r) => r.includes("cluster/ha/")), "Home does not ask HA");
  });

  await run("node-picker", view, "/node", async (page, state) => {
    const group = page.getByRole("group", { name: "Node" });
    assert(await group.isVisible(), "node picker shown");
    assert((await group.getByRole("button").count()) === 3, "three node chips");
    assert(await page.getByRole("heading", { name: "Temperatures" }).isVisible(), "local node shows temperatures");
    assert(await page.getByText("needs a reboot", { exact: false }).first().isVisible().catch(() => false) || (await page.getByText(/reboot/i).count()) > 0, "local node shows the reboot check");
    await group.getByRole("button", { name: /pve2/ }).click();
    await settle(page);
    assert(new URL(page.url()).searchParams.get("node") === "pve2", "?node=pve2 in the URL");
    assert(state.requests.some((r) => r.startsWith("GET pve/nodes/pve2/status")), "asks pve2 for its status");
    assert(await page.getByText(/work over SSH, which reaches/).isVisible(), "remote node note shown");
    assert((await page.getByRole("heading", { name: "Temperatures" }).count()) === 0, "no temperatures on pve2");
    await shot(page, view, "node-pve2");
    await page.getByRole("tab", { name: /Updates/ }).click();
    await settle(page);
    assert(new URL(page.url()).searchParams.get("node") === "pve2", "tab switch keeps ?node=");
    assert((await page.getByRole("button", { name: "Upgrade…" }).count()) === 0, "no one-tap upgrade on pve2");
    const shell = page.getByRole("link", { name: "Upgrade in the shell" });
    assert((await shell.getAttribute("href")) === "/console/node?node=pve2", "upgrade-in-shell opens pve2's shell");
    await shot(page, view, "node-pve2-updates");
    // Back to the local node: the param goes away.
    await page.getByRole("group", { name: "Node" }).getByRole("button", { name: /pve1/ }).click();
    await settle(page);
    assert(!new URL(page.url()).searchParams.has("node"), "local node has no ?node=");
    assert(await page.getByRole("button", { name: "Upgrade…" }).isVisible(), "upgrade button back on pve1");
  });

  await run("cluster-tab", view, "/node?tab=cluster", async (page) => {
    assert(await page.getByRole("tab", { name: "Cluster" }).isVisible(), "Cluster tab offered");
    const text = await page.locator("main").innerText();
    assert(/homelab/.test(text) && /quorate/.test(text) && /3 of 3/.test(text), "cluster name, quorum and nodes online");
    await shot(page, view, "cluster-tab");
    await scrollToHeading(page, "High availability");
    assert(/pve2 · active/.test(text), "HA manager node");
    assert(/db-on-fast/.test(text) && /web-dns-apart/.test(text), "HA rules listed");
    assert(/Read-only here/.test(text), "HA read-only hint");
    await shot(page, view, "cluster-ha");
    await scrollToHeading(page, "Ceph");
    assert(/Health WARN/.test(text) && /1 nearfull osd/.test(text), "Ceph health and checks");
    assert(/6 up · 6 in · 6 total/.test(text), "OSDs up/in");
    assert(/126 of 129 active\+clean/.test(text), "PGs");
    assert(/pve1, pve2, pve3 in quorum/.test(text), "monitors");
    assert(/ceph-vm/.test(text) && /cephfs_data/.test(text), "pools");
    await shot(page, view, "cluster-ceph");
  });

  await run("cluster-offline-node", view, "/node?tab=cluster", async (page) => {
    const text = await page.locator("main").innerText();
    assert(/2 of 3/.test(text), "one node offline counted");
    await page.getByRole("group", { name: "Node" }).getByRole("button", { name: /pve3/ }).click();
    await settle(page);
    assert(/Node offline/.test(await page.locator("header").innerText()), "offline node says so");
  }, { pve3Offline: true });

  await run("guests", view, "/guests", async (page) => {
    const text = await page.locator("main").innerText();
    assert(/VM 104 · pve2/.test(text.replace(/\s+/g, " ")), "guest rows show their node");
    await page.getByRole("searchbox").fill("pve3").catch(() => page.getByPlaceholder(/Name/).fill("pve3"));
    await page.waitForTimeout(400);
    const rows = await page.getByRole("button", { name: /^Actions for / }).count();
    assert(rows === 3, `search by node finds pve3's guests (${rows})`);
    await page.getByRole("searchbox").fill("").catch(() => page.getByPlaceholder(/Name/).fill(""));
    await page.waitForTimeout(300);
    await shot(page, view, "guests");
  });

  await run("guest-ha", view, "/guests/qemu/104", async (page) => {
    const header = await page.locator("header").innerText();
    assert(/pve2/.test(header), "detail subtitle names the node");
    assert(await page.getByText("HA started").isVisible(), "HA badge");
    await scrollToHeading(page, "High availability");
    const text = await page.locator("main").innerText();
    assert(/db-on-fast/.test(text) && /prefers pve2:2, pve1/.test(text), "guest HA rule");
    await shot(page, view, "guest-ha");
  });

  await run("migrate-vm-live", view, "/guests", async (page, state) => {
    await openActions(page, "web");
    await shot(page, view, "actions-migrate");
    await page.getByRole("button", { name: /^Migrate/ }).click();
    await page.waitForTimeout(600);
    const d = dialog(page);
    assert(await d.getByText("Live migration").isVisible(), "VM migrates live");
    assert(state.requests.includes("GET pve/nodes/pve1/qemu/100/migrate"), "precheck asked");
    await d.getByRole("radio", { name: /pve3/ }).click();
    await page.waitForTimeout(200);
    assert(await d.getByText("pve3 does not have local-lvm").isVisible(), "missing storage blocks pve3");
    assert(await d.getByRole("button", { name: "Migrate to pve3" }).isDisabled(), "submit disabled while blocked");
    await shot(page, view, "migrate-blocked-storage");
    await d.getByRole("combobox", { name: "Target storage" }).selectOption("local-zfs");
    assert(await d.getByRole("button", { name: "Migrate to pve3" }).isEnabled(), "a target storage unblocks it");
    await d.getByRole("radio", { name: /pve2/ }).click();
    assert((await d.getByRole("combobox", { name: "Target storage" }).inputValue()) === "", "a new target node resets the target storage");
    assert(await d.getByText(/1 local disk is copied/).isVisible(), "local disk note");
    await shot(page, view, "migrate-vm");
    await d.getByRole("button", { name: "Migrate to pve2" }).click();
    await page.waitForTimeout(800);
    const m = state.mutations.find((x) => x.path === "pve/nodes/pve1/qemu/100/migrate");
    assert(!!m, "POST migrate sent");
    assert(JSON.stringify(m?.body) === JSON.stringify({ target: "pve2", online: 1, "with-local-disks": 1 }), `live body ${JSON.stringify(m?.body)}`);
    assert(state.mutations.length === 1, "exactly one write");
  });

  await run("migrate-ct-restart", view, "/guests", async (page, state) => {
    await openActions(page, "streamer");
    await page.getByRole("button", { name: /^Migrate/ }).click();
    await page.waitForTimeout(600);
    const d = dialog(page);
    assert(await d.getByText("Restart migration").isVisible(), "CT does a restart migration");
    assert(state.requests.includes("GET pve/nodes/pve3/lxc/112/migrate"), "CT precheck asked on its own node");
    await d.getByRole("radio", { name: /pve1/ }).click();
    await d.getByLabel("Shutdown timeout").fill("60");
    await d.getByRole("combobox", { name: "Target storage" }).selectOption("local-lvm");
    await shot(page, view, "migrate-ct");
    await d.getByRole("button", { name: "Migrate to pve1" }).click();
    await page.waitForTimeout(800);
    const m = state.mutations.find((x) => x.path === "pve/nodes/pve3/lxc/112/migrate");
    assert(JSON.stringify(m?.body) === JSON.stringify({ target: "pve1", restart: 1, timeout: 60, "target-storage": "local-lvm" }), `restart body ${JSON.stringify(m?.body)}`);
    await page.waitForTimeout(1500);
    const polls = state.requests.filter((r) => /\/tasks\/UPID:/.test(r));
    assert(polls.length > 0 && polls.every((r) => r.startsWith("GET pve/nodes/pve3/tasks/UPID:pve3:")), `task followed on the CT's node (${polls[0] ?? "none"})`);
  });

  await run("no-ceph-pve8", view, "/node?tab=cluster", async (page, state) => {
    const nav = page.getByRole("navigation", { name: "Main" });
    assert((await page.getByRole("heading", { name: "Ceph" }).count()) === 0, "no Ceph card without Ceph");
    assert(/prefer-fast/.test(await page.locator("main").innerText()), "PVE 8 HA groups shown");
    await shot(page, view, "pve8-groups");
    await nav.getByRole("link", { name: "Guests" }).click();
    await settle(page);
    await nav.getByRole("link", { name: "Node" }).click();
    await settle(page);
    await page.getByRole("tab", { name: "Cluster" }).click();
    await settle(page);
    await nav.getByRole("link", { name: "Guests" }).click();
    await settle(page);
    await openActions(page, "grafana");
    await page.getByRole("button", { name: /^Migrate/ }).click();
    await page.waitForTimeout(500);
    await dialog(page).getByRole("radio", { name: /pve3/ }).click();
    await dialog(page).getByRole("button", { name: "Migrate to pve3" }).click();
    await page.waitForTimeout(2500); // the task ends and every ["pve"] query is refreshed
    await nav.getByRole("link", { name: "Node" }).click();
    await settle(page);
    await page.getByRole("tab", { name: "Cluster" }).click();
    await settle(page, 1000);
    // Answered requests only: a fetch cancelled by StrictMode's dev-only double mount is not a second ask.
    const count = (path) => state.requests.filter((r) => r === `GET pve/${path}`).length - state.aborted.filter((r) => r === `GET pve/${path}`).length;
    assert(count("cluster/ceph/status") === 1, `absent Ceph asked once (${count("cluster/ceph/status")})`);
    assert(count("cluster/ha/rules") === 1, `absent HA rules asked once (${count("cluster/ha/rules")})`);
    assert(count("cluster/ha/groups") >= 1, "HA groups asked");
    assert(!state.requests.some((r) => r.includes("ceph/pool")), "no Ceph pools asked");
  }, { noCeph: true, pve8: true });

  await run("migrate-vm-blocked", view, "/guests", async (page, state) => {
    await openActions(page, "gpu-desktop");
    await page.getByRole("button", { name: /^Migrate/ }).click();
    await page.waitForTimeout(600);
    const d = dialog(page);
    await d.getByRole("radio", { name: /pve2/ }).click();
    assert(await d.getByText(/host devices that only exist on this node \(hostpci0\)/).isVisible(), "hostpci blocks");
    assert(await d.getByText(/local ISO is inserted \(ide0\)/).isVisible(), "local ISO blocks");
    assert(await d.getByRole("button", { name: "Migrate to pve2" }).isDisabled(), "submit disabled");
    await shot(page, view, "migrate-hostpci");
    assert(state.mutations.length === 0, "nothing sent");
  });

  await run("migrate-protected", view, "/guests", async (page, state) => {
    await openActions(page, "pocketpve");
    const btn = page.getByRole("button", { name: /^Migrate/ });
    assert(await btn.isDisabled(), "Migrate disabled for a protected guest");
    await shot(page, view, "migrate-protected");
    assert(state.mutations.length === 0, "nothing sent");
  });

  await run("consoles", view, "/console/node?node=pve2", async (page, state) => {
    await page.waitForTimeout(800);
    assert(state.sockets.some((u) => /kind=node/.test(u) && /node=pve2/.test(u)), `node shell socket goes to pve2 (${state.sockets.join(" ")})`);
    assert(/login prompt/.test(await page.locator("body").innerText()), "says it is a login prompt");
    await page.goto(`${BASE}/console/lxc/111`);
    await page.waitForTimeout(1200);
    assert(state.sockets.some((u) => /kind=lxc/.test(u) && /node=pve2/.test(u) && /vmid=111/.test(u)), "CT console goes to the CT's node");
  });
}

// ---------------------------------------------------------------------------------------
// A standalone node (mock or live): nothing of the above may appear
// ---------------------------------------------------------------------------------------
async function standaloneSuite(view) {
  const noCluster = (state) => {
    const asked = state.requests.filter((r) => /cluster\/(ha|ceph)\/|\/migrate\b|ceph\/pool/.test(r));
    assert(asked.length === 0, `no HA/Ceph/migrate requests (${asked.join(", ")})`);
  };
  await run("home", view, "/", async (page, state) => {
    const toggle = page.getByRole("radiogroup", { name: "Home shows" });
    if (await toggle.count()) {
      // Several hosts: Home opens on "All hosts". Its cards show no node count; then the host.
      const text = await page.locator("main").innerText();
      assert(!/\d+ nodes ·/.test(text), "host cards show no node count");
      await shot(page, view, "all-hosts");
      await toggle.getByRole("radio").last().click();
      await settle(page);
    }
    assert((await page.getByRole("heading", { name: /^Cluster|^Nodes$/ }).count()) === 0, "no nodes section on Home");
    noCluster(state);
  });
  await run("node", view, "/node", async (page, state) => {
    assert((await page.getByRole("group", { name: "Node" }).count()) === 0, "no node picker");
    assert((await page.getByRole("tab", { name: "Cluster" }).count()) === 0, "no Cluster tab");
    assert((await page.getByText(/work over SSH, which reaches/).count()) === 0, "no remote-node note");
    await page.getByRole("tab", { name: /Updates/ }).click();
    await settle(page);
    noCluster(state);
  });
  await run("node-cluster-param", view, "/node?tab=cluster&node=elsewhere", async (page, state) => {
    assert(await page.getByRole("tab", { name: "Overview", selected: true }).isVisible(), "cluster tab link falls back to Overview");
    assert(!state.requests.some((r) => r.includes("nodes/elsewhere")), "unknown node never asked");
    noCluster(state);
  });
  if (!LIVE)
    await run("consoles", view, "/console/node", async (page, state) => {
      await page.waitForTimeout(800);
      assert(state.sockets.some((u) => /kind=node/.test(u) && new RegExp(`node=${fx.NODE}`).test(u)), `node shell goes to ${fx.NODE} (${state.sockets.join(" ")})`);
      assert(!/login prompt/.test(await page.locator("body").innerText()), "no login-prompt wording on the SSH node");
      await page.goto(`${BASE}/console/lxc/110`);
      await page.waitForTimeout(1200);
      assert(state.sockets.some((u) => /kind=lxc/.test(u) && new RegExp(`node=${fx.NODE}`).test(u) && /vmid=110/.test(u)), "CT console goes to the node");
    });
  await run("guests", view, "/guests", async (page, state) => {
    const first = page.getByRole("button", { name: /^Actions for / }).first();
    await first.click();
    await page.waitForTimeout(400);
    assert((await page.getByRole("button", { name: /^Migrate/ }).count()) === 0, "no Migrate action");
    await shot(page, view, "guest-actions");
    noCluster(state);
  });
}

try {
  if (LIVE) await liveLogin();
  for (const view of VIEWS) {
    if (MODE === "cluster") await clusterSuite(view);
    else if (!LIVE) await standaloneSuite(view);
    else {
      const res = await fetch(`${BASE}/api/auth/me`, { headers: { cookie: storage.cookies.map((c) => `${c.name}=${c.value}`).join("; ") } });
      const me = await res.json();
      for (const h of me.hosts ?? [{ id: "" }]) {
        HOST = h.id;
        await standaloneSuite(view);
      }
      HOST = "";
    }
  }
} finally {
  await browser.close();
}
console.log(failures.length ? `\n${failures.length} FAILED:\n${failures.join("\n")}` : `\nall passed (${MODE})`);
process.exit(failures.length ? 1 : 0);
