// Screenshots (and an optional live run) of the guest and node Firewall tabs.
//
//   node --env-file=.env web/scripts/shots-firewall.mjs              screenshots into shots/firewall/
//   node --env-file=.env web/scripts/shots-firewall.mjs --exercise   toggle the firewall of the test CT for real
//
// Options: --base=http://localhost:5173  --out=shots/firewall  --ct=9000
//
// SAFETY
// - Screenshot mode: firewall GETs are answered with fixtures and every non-GET request
//   to /api/pve/ is answered here (fake result); nothing is written.
// - --exercise mode: fail-closed allow-list. Only `PUT nodes/<n>/lxc/<ct>/firewall/options`
//   and `PUT nodes/<n>/lxc/<ct>/firewall/rules/<pos>` whose body sets nothing but `enable`
//   (and `digest`) pass. Everything else is answered 403 locally. The caller creates and
//   removes the test rule and restores the options itself.
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";

const arg = (name, fallback) => {
  const hit = process.argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return fallback;
  return hit.includes("=") ? hit.slice(hit.indexOf("=") + 1) : true;
};
const BASE = arg("base", "http://localhost:5173");
const OUT = arg("out", "shots/firewall");
const EXERCISE = !!arg("exercise", false);
const CT = Number(arg("ct", 9000));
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

function allowedLive(method, path, body) {
  if (method !== "PUT") return false;
  if (!new RegExp(`^pve/nodes/[^/]+/lxc/${CT}/firewall/(options|rules/\\d+)$`).test(path)) return false;
  const keys = Object.keys(body ?? {});
  return keys.includes("enable") && keys.every((k) => k === "enable" || k === "digest") && ["0", "1", 0, 1].includes(body.enable);
}

// --- fixtures -------------------------------------------------------------------------------
const D = "0123456789abcdef0123456789abcdef01234567";
const GUEST_RULES = [
  { pos: 0, type: "group", action: "webservers", comment: "HTTP and HTTPS from anywhere", enable: 1, digest: D },
  { pos: 1, type: "in", action: "ACCEPT", macro: "SSH", source: "+dc/lan", enable: 1, digest: D },
  { pos: 2, type: "in", action: "ACCEPT", proto: "tcp", dport: "8096,8920", source: "10.20.0.0/24", comment: "Streamer from the LAN", enable: 1, digest: D },
  { pos: 3, type: "in", action: "DROP", proto: "udp", dport: "1900", comment: "No DLNA discovery from outside, it floods the logs every few seconds", enable: 1, log: "info", digest: D },
  { pos: 4, type: "out", action: "REJECT", dest: "10.0.0.0/8,172.16.0.0/12", comment: "Keep it off the other private ranges", enable: 0, digest: D },
  { pos: 5, type: "in", action: "ACCEPT", proto: "icmp", "icmp-type": "echo-request", enable: 1, digest: D },
];
const NODE_RULES = [
  { pos: 0, type: "in", action: "ACCEPT", macro: "Ceph", enable: 0, digest: D },
  { pos: 1, type: "in", action: "ACCEPT", proto: "tcp", dport: "8006", source: "+dc/management", comment: "Web interface", enable: 1, digest: D },
  { pos: 2, type: "group", action: "admins", enable: 1, digest: D },
];
const GROUPS = [
  { group: "webservers", comment: "Public web", digest: D },
  { group: "admins", comment: "SSH from admin hosts", digest: D },
  { group: "unused", digest: D },
];
const GROUP_RULES = {
  webservers: [
    { pos: 0, type: "in", action: "ACCEPT", macro: "HTTP", enable: 1, digest: D },
    { pos: 1, type: "in", action: "ACCEPT", macro: "HTTPS", enable: 1, digest: D },
  ],
  admins: [{ pos: 0, type: "in", action: "ACCEPT", macro: "SSH", source: "+dc/admins", enable: 1, digest: D }],
};

/** Firewall fixtures for screenshot mode. `config` adds NICs to the test CT. */
function fixtures(decoded, scenario) {
  const p = decoded.replace(/^pve\//, "");
  if (scenario === "live") return undefined;
  if (p === "cluster/firewall/options") return { body: scenario === "empty" ? { digest: D } : { enable: 1, policy_in: "DROP", policy_out: "ACCEPT", digest: D } };
  if (p === "cluster/firewall/groups") return { body: scenario === "empty" ? [] : GROUPS };
  const g = /^cluster\/firewall\/groups\/([^/]+)$/.exec(p);
  if (g) return { body: GROUP_RULES[g[1]] ?? [] };
  if (p === "nodes/proxmox/firewall/options") return { body: scenario === "empty" ? { digest: D } : { enable: 1, log_level_in: "nolog", digest: D } };
  if (p === "nodes/proxmox/firewall/rules") return { body: scenario === "empty" ? [] : NODE_RULES };
  const m = /^nodes\/proxmox\/(lxc|qemu)\/(\d+)\/(firewall\/.*|config)$/.exec(p);
  if (!m || scenario === "empty") return undefined;
  const [, , , rest] = m;
  if (rest === "config") {
    if (Number(m[2]) !== CT) return undefined;
    return {
      body: {
        hostname: "pocketpve-test",
        memory: 256,
        cores: 1,
        ostype: "debian",
        rootfs: "local-lvm:vm-9000-disk-0,size=1G",
        net0: "name=eth0,bridge=vmbr0,hwaddr=BC:24:11:00:00:01,ip=dhcp,type=veth,firewall=1",
        net1: "name=eth1,bridge=vmbr1,hwaddr=BC:24:11:00:00:02,ip=dhcp,type=veth",
        digest: D,
      },
    };
  }
  if (rest === "firewall/options") return { body: { enable: 1, policy_in: "DROP", digest: D } };
  if (rest === "firewall/rules") return { body: GUEST_RULES };
  if (rest === "firewall/aliases") return { body: [{ name: "nas", cidr: "10.20.0.20", comment: "Synology", digest: D }] };
  if (rest === "firewall/ipset") return { body: [{ name: "trusted", comment: "Phones and laptops", digest: D }] };
  if (rest === "firewall/ipset/trusted")
    return { body: [{ cidr: "10.20.0.0/24" }, { cidr: "10.20.0.66", nomatch: 1, comment: "guest laptop" }, { cidr: "100.64.0.0/10", comment: "tailnet" }] };
  return undefined;
}

async function install(page, state) {
  await page.route("**/api/**", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const path = decodeURIComponent(url.pathname.replace(/^\/api\//, ""));
    const method = req.method();
    if (method === "GET") {
      const res = fixtures(path, state.scenario);
      if (res) return json(route, res.body, res.status ?? 200);
      return route.fallback();
    }
    if (path.startsWith("auth/")) return route.fallback();
    let body;
    try {
      body = req.postDataJSON();
    } catch {
      body = undefined;
    }
    if (state.scenario === "live" && allowedLive(method, path, body)) {
      state.sent.push(`${method} ${path} ${JSON.stringify(body)}`);
      return route.fallback();
    }
    state.blocked.push(`${method} ${path}`);
    if (state.scenario === "live") return json(route, { message: "blocked by shots-firewall.mjs (not on the allow-list)" }, 403);
    return json(route, null);
  });
}

async function settle(page, ms = 700) {
  await page.waitForLoadState("networkidle").catch(() => {});
  await page.waitForTimeout(ms);
}

const browser = await chromium.launch({ executablePath: chromePath() });
let storage;

async function newPage(view, state) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    colorScheme: view.theme,
    ...(storage ? { storageState: storage } : {}),
  });
  await context.addInitScript((theme) => {
    try {
      localStorage.setItem("pp-theme", theme);
    } catch {}
  }, view.theme);
  const page = await context.newPage();
  await install(page, state);
  return { context, page };
}

async function login() {
  const pw = process.env.APP_PASSWORD;
  if (!pw) throw new Error("APP_PASSWORD missing: run with node --env-file=.env");
  const state = { scenario: "live", sent: [], blocked: [] };
  const { context, page } = await newPage({ theme: "light" }, state);
  await page.goto(`${BASE}/`);
  const field = page.locator("#password");
  const nav = page.getByRole("navigation", { name: "Main" });
  await field.or(nav).first().waitFor({ timeout: 15_000 });
  if (await field.isVisible()) {
    await field.fill(pw);
    await page.getByRole("button", { name: "Sign in" }).click();
  }
  await nav.waitFor({ timeout: 10_000 });
  storage = await context.storageState();
  await context.close();
}

async function shoot(name, path, scenario, theme, after) {
  const state = { scenario, sent: [], blocked: [] };
  const { context, page } = await newPage({ theme }, state);
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.goto(`${BASE}${path}`);
  await settle(page);
  if (after) await after(page);
  await page.screenshot({ path: join(OUT, `${name}-${theme}.png`), fullPage: true });
  if (errors.length) console.log(`  ${name}: page errors`, errors);
  if (state.blocked.length) console.log(`  ${name}: answered locally`, state.blocked);
  await context.close();
}

await login();

if (!EXERCISE) {
  for (const theme of ["light", "dark"]) {
    await shoot("guest-rules", `/guests/lxc/${CT}?tab=firewall`, "mock", theme);
    await shoot("guest-expanded", `/guests/lxc/${CT}?tab=firewall`, "mock", theme, async (page) => {
      await page.locator("button[aria-expanded]", { hasText: "webservers" }).click();
      await settle(page, 400);
    });
    await shoot("guest-sets-expanded", `/guests/lxc/${CT}?tab=firewall&fw=sets`, "mock", theme, async (page) => {
      await page.getByRole("button", { name: /\+trusted/ }).click();
      await settle(page, 400);
    });
    await shoot("guest-rule-sheet", `/guests/lxc/${CT}?tab=firewall`, "mock", theme, async (page) => {
      await page.getByText("Streamer from the LAN").click();
      await settle(page, 500);
    });
    await shoot("guest-disable-confirm", `/guests/lxc/${CT}?tab=firewall`, "mock", theme, async (page) => {
      await page.getByRole("button", { name: "Disable", exact: true }).click();
      await settle(page, 500);
    });
    await shoot("guest-protected", "/guests/qemu/103?tab=firewall", "mock", theme);
    await shoot("guest-empty-live", "/guests/qemu/106?tab=firewall", "live", theme);
    await shoot("node-mock", "/node?tab=firewall", "mock", theme, async (page) => {
      await page.locator("button[aria-expanded]", { hasText: "admins" }).click();
      await settle(page, 400);
    });
    await shoot("node-live", "/node?tab=firewall", "live", theme);
  }
  console.log(`screenshots in ${OUT}`);
} else {
  // Live: enable the CT firewall, toggle rule #0 on and off, disable the firewall again.
  const state = { scenario: "live", sent: [], blocked: [] };
  const { context, page } = await newPage({ theme: "light" }, state);
  const step = async (label, fn) => {
    await fn();
    await settle(page, 1500);
    await page.screenshot({ path: join(OUT, `exercise-${label}.png`), fullPage: true });
  };
  await page.goto(`${BASE}/guests/lxc/${CT}?tab=firewall`);
  await settle(page);
  const badge = async () => (await page.getByText(/^(enabled|disabled)$/).first().textContent())?.trim();
  console.log("start:", await badge());
  await step("1-enabled", async () => {
    await page.getByRole("button", { name: "Enable", exact: true }).click();
    await page.getByRole("button", { name: `Enable firewall of CT ${CT}` }).click();
  });
  console.log("after enable:", await badge());
  await step("2-rule-on", async () => {
    await page.getByText("#0").first().click();
    await page.getByRole("button", { name: /Enable rule/ }).click();
  });
  await step("3-rule-off", async () => {
    await page.getByText("#0").first().click();
    await page.getByRole("button", { name: /Disable rule/ }).click();
  });
  await step("4-disabled", async () => {
    await page.getByRole("button", { name: "Disable", exact: true }).click();
    await page.getByRole("button", { name: `Disable firewall of CT ${CT}` }).click();
  });
  console.log("after disable:", await badge());
  console.log("sent:", state.sent);
  console.log("blocked:", state.blocked);
  await context.close();
}

await browser.close();
