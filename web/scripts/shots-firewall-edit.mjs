// Screenshots (and an optional live run) of the guest firewall editing: rule form, block an
// IP, IP sets and aliases, and the firewall log.
//
//   node --env-file=.env web/scripts/shots-firewall-edit.mjs              screenshots into shots/firewall-edit/
//   node --env-file=.env web/scripts/shots-firewall-edit.mjs --exercise   real writes on the test CT, then removes them
//
// Options: --base=http://localhost:5173  --out=shots/firewall-edit  --ct=9000  --host=proxmox
//
// SAFETY
// - Screenshot mode: firewall GETs of the test CT and the node log are answered with
//   fixtures and every non-GET request to /api/pve/ is answered here; nothing is written.
// - --exercise mode: fail-closed allow-list. Only POST/PUT/DELETE under
//   `nodes/<host>/lxc/<ct>/firewall/(rules|ipset|aliases)` with `X-PocketPVE-Host: <host>`
//   pass; `firewall/options` and everything else is answered 403 locally. The run removes
//   every rule, set and alias it made; the caller compares /etc/pve/firewall/<ct>.fw.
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
const OUT = arg("out", "shots/firewall-edit");
const EXERCISE = !!arg("exercise", false);
const CT = Number(arg("ct", 9000));
const HOST = String(arg("host", "proxmox"));
const WIDTHS = [390, 412];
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

function allowedLive(method, path, hostHeader) {
  if (!["POST", "PUT", "DELETE"].includes(method)) return false;
  if (hostHeader !== HOST) return false;
  const base = `^pve/nodes/${HOST}/lxc/${CT}/firewall/`;
  return [
    new RegExp(`${base}rules(/\\d+)?$`),
    new RegExp(`${base}ipset(/[A-Za-z][A-Za-z0-9_-]+(/[0-9a-fA-F.:]+(/\\d{1,3})?)?)?$`),
    new RegExp(`${base}aliases(/[A-Za-z][A-Za-z0-9_-]+)?$`),
  ].some((re) => re.test(path));
}

// --- fixtures -------------------------------------------------------------------------------
const D = "0123456789abcdef0123456789abcdef01234567";
const RULES = [
  { pos: 0, type: "in", action: "DROP", source: "+blocked", enable: 1, comment: "Drop IP set blocked (PocketPVE)", digest: D },
  { pos: 1, type: "in", action: "DROP", source: "198.51.100.23", enable: 1, comment: "Blocked from PocketPVE 2026-11-20", digest: D },
  { pos: 2, type: "in", action: "ACCEPT", macro: "SSH", source: "+dc/lan", enable: 1, digest: D },
  { pos: 3, type: "in", action: "ACCEPT", proto: "tcp", dport: "8096,8920", source: "10.20.0.0/24", comment: "Streamer from the LAN", enable: 1, log: "info", digest: D },
  { pos: 4, type: "out", action: "REJECT", dest: "10.0.0.0/8", enable: 0, digest: D },
];
const T = (time, rest) => `${CT} 6 veth${CT}i0-IN 20/Nov/2026:${time} +0800 ${rest}`;
const PKT = (src, proto, spt, dpt) =>
  `IN=fwbr${CT}i0 OUT=fwbr${CT}i0 PHYSIN=fwln${CT}i0 PHYSOUT=veth${CT}i0 MAC=bc:24:11:00:00:01:52:54:00:12:34:56:08:00 SRC=${src} DST=10.20.0.50 LEN=60 TOS=0x00 PREC=0x00 TTL=52 ID=40211 DF PROTO=${proto} SPT=${spt} DPT=${dpt} SYN URGP=0`;
const LOG = [
  `0 5 - 20/Nov/2026:00:12:36 +0800 starting pvefw logger`,
  T("09:58:01", `policy DROP: ${PKT("203.0.113.7", "TCP", 51544, 22)}`),
  T("09:58:03", `policy DROP: ${PKT("203.0.113.7", "TCP", 51546, 23)}`),
  T("09:59:40", `ACCEPT: ${PKT("10.20.0.20", "TCP", 40112, 8096)}`),
  `${CT} 6 veth${CT}i0-OUT 20/Nov/2026:10:00:12 +0800 REJECT: IN=fwbr${CT}i0 OUT=fwbr${CT}i0 SRC=10.20.0.50 DST=10.0.0.5 LEN=60 PROTO=TCP SPT=40000 DPT=445 SYN URGP=0`,
  T("10:01:30", `policy DROP: IN=fwbr${CT}i0 OUT=fwbr${CT}i0 SRC=198.51.100.9 DST=10.20.0.50 LEN=84 PROTO=ICMP TYPE=8 CODE=0 ID=1234 SEQ=1`),
  T("10:02:11", `policy DROP: IN=fwbr${CT}i0 OUT=fwbr${CT}i0 SRC=2001:db8::7 DST=2001:db8::50 LEN=80 TC=0 HOPLIMIT=64 FLOWLBL=0 PROTO=UDP SPT=33000 DPT=53 LEN=40`),
].map((t, i) => ({ n: i + 1, t }));
const NODE_LOG = [
  ...LOG,
  { n: 8, t: `103 6 tap103i0-IN 20/Nov/2026:10:03:00 +0800 policy DROP: IN=fwbr103i0 OUT=fwbr103i0 SRC=203.0.113.99 DST=10.20.0.3 LEN=60 PROTO=TCP SPT=1234 DPT=3389 SYN URGP=0` },
  { n: 9, t: `0 6 PVEFW-HOST-IN 20/Nov/2026:10:03:30 +0800 DROP: IN=vmbr0 OUT= SRC=203.0.113.50 DST=10.20.0.2 LEN=60 PROTO=TCP SPT=5555 DPT=8006 SYN URGP=0` },
];

function fixtures(p, scenario) {
  if (scenario === "live") return undefined;
  if (p === "cluster/firewall/options") return { body: { enable: 1, policy_in: "DROP", policy_out: "ACCEPT", digest: D } };
  if (p === `nodes/${HOST}/firewall/log`) return { body: NODE_LOG };
  const m = new RegExp(`^nodes/${HOST}/lxc/${CT}/(firewall/.*|config)$`).exec(p);
  if (!m) return undefined;
  const rest = m[1];
  if (rest === "config")
    return {
      body: {
        hostname: "pocketpve-test",
        memory: 256,
        rootfs: "local-lvm:vm-9000-disk-0,size=1G",
        net0: "name=eth0,bridge=vmbr0,hwaddr=BC:24:11:00:00:01,ip=dhcp,type=veth,firewall=1",
        digest: D,
      },
    };
  if (rest === "firewall/options") return { body: { enable: 1, policy_in: "DROP", digest: D } };
  if (rest === "firewall/rules") return { body: RULES };
  if (rest === "firewall/log") return { body: LOG };
  if (rest === "firewall/aliases") return { body: [{ name: "nas", cidr: "10.20.0.20", comment: "Synology", digest: D }] };
  if (rest === "firewall/ipset") return { body: [{ name: "blocked", comment: "Blocked from PocketPVE", digest: D }, { name: "trusted", comment: "Phones and laptops", digest: D }] };
  if (rest === "firewall/ipset/blocked") return { body: [{ cidr: "203.0.113.7", comment: "Blocked from PocketPVE 2026-11-20" }, { cidr: "198.51.100.0/24" }] };
  if (rest === "firewall/ipset/trusted") return { body: [{ cidr: "10.20.0.0/24" }, { cidr: "100.64.0.0/10", comment: "tailnet" }] };
  if (rest === "firewall/refs")
    return {
      body: [
        { type: "alias", name: "nas", ref: "nas", scope: "guest" },
        { type: "ipset", name: "blocked", ref: "+blocked", scope: "guest" },
        { type: "ipset", name: "trusted", ref: "+trusted", scope: "guest" },
        { type: "ipset", name: "lan", ref: "+dc/lan", scope: "dc" },
      ],
    };
  return undefined;
}

async function install(page, state) {
  await page.route("**/api/**", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const path = decodeURIComponent(url.pathname.replace(/^\/api\//, ""));
    const method = req.method();
    if (method === "GET") {
      const res = fixtures(path.replace(/^pve\//, ""), state.scenario);
      if (res) return json(route, res.body, res.status ?? 200);
      return route.fallback();
    }
    if (path.startsWith("auth/")) return route.fallback();
    const hostHeader = (await req.allHeaders())["x-pocketpve-host"];
    if (state.scenario === "live" && allowedLive(method, path, hostHeader)) {
      state.sent.push(`${method} ${path}`); // never the body
      return route.fallback();
    }
    state.blocked.push(`${method} ${path}`);
    if (state.scenario === "live") return json(route, { message: "blocked by shots-firewall-edit.mjs (not on the allow-list)" }, 403);
    return json(route, null);
  });
}

async function settle(page, ms = 700) {
  await page.waitForLoadState("networkidle").catch(() => {});
  await page.waitForTimeout(ms);
}

const browser = await chromium.launch({ executablePath: chromePath() });
let storage;

async function newPage(width, theme, state) {
  const context = await browser.newContext({
    viewport: { width, height: 860 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    colorScheme: theme,
    ...(storage ? { storageState: storage } : {}),
  });
  await context.addInitScript(
    ([t, host]) => {
      try {
        localStorage.setItem("pp-theme", t);
        localStorage.setItem("pocketpve.host", host);
      } catch {}
    },
    [theme, HOST],
  );
  const page = await context.newPage();
  await install(page, state);
  return { context, page };
}

async function login() {
  const pw = process.env.APP_PASSWORD;
  if (!pw) throw new Error("APP_PASSWORD missing: run with node --env-file=.env");
  const state = { scenario: "live", sent: [], blocked: [] };
  const { context, page } = await newPage(390, "light", state);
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

const overflow = (page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

const failures = [];
const check = (ok, what) => {
  if (!ok) failures.push(what);
};

async function shoot(name, path, width, theme, after, scenario = "mock") {
  const state = { scenario, sent: [], blocked: [] };
  const { context, page } = await newPage(width, theme, state);
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.goto(`${BASE}${path}`);
  await settle(page);
  if (after) await after(page);
  const ox = await overflow(page);
  await page.screenshot({ path: join(OUT, `${name}-${width}-${theme}.png`), fullPage: !after });
  if (ox > 0) console.log(`  ${name} @${width}: horizontal overflow ${ox}px`);
  if (errors.length) console.log(`  ${name}: page errors`, errors);
  if (state.blocked.length) console.log(`  ${name}: answered locally`, state.blocked);
  await context.close();
}

await login();
const G = `/guests/lxc/${CT}?tab=firewall`;
const dialog = (page) => page.getByRole("dialog").last();

if (!EXERCISE) {
  for (const width of WIDTHS)
    for (const theme of ["light", "dark"]) {
      await shoot("rules", G, width, theme);
      await shoot("rule-actions", G, width, theme, async (page) => {
        await page.getByText("Streamer from the LAN").click();
        await settle(page, 500);
      });
      await shoot("rule-edit", G, width, theme, async (page) => {
        await page.getByText("Streamer from the LAN").click();
        await settle(page, 400);
        await page.getByRole("button", { name: /Edit rule/ }).click();
        await settle(page, 600);
      });
      await shoot("rule-add-macro", G, width, theme, async (page) => {
        await page.getByRole("button", { name: "Add rule", exact: true }).first().click();
        await settle(page, 400);
        await dialog(page).getByRole("radio", { name: "Macro" }).click();
        await dialog(page).getByPlaceholder(/Search macros/).fill("ht");
        await settle(page, 400);
      });
      await shoot("rule-add-invalid", G, width, theme, async (page) => {
        await page.getByRole("button", { name: "Add rule", exact: true }).first().click();
        await settle(page, 400);
        await dialog(page).getByLabel("Dest. port").fill("70000");
        await dialog(page).getByLabel("Source", { exact: true }).fill("10.0.0.300");
        await dialog(page).getByRole("button", { name: "Add rule" }).click();
        await settle(page, 300);
      });
      await shoot("block", G, width, theme, async (page) => {
        await page.getByRole("button", { name: "Block IP", exact: true }).click();
        await settle(page, 400);
        await dialog(page).getByLabel("IP address or CIDR").fill("203.0.113.7");
        await dialog(page).getByRole("radio", { name: /IP set blocked/ }).click();
        await settle(page, 300);
      });
      await shoot("sets", `${G}&fw=sets`, width, theme, async (page) => {
        await page.getByRole("button", { name: /\+blocked/ }).click();
        await settle(page, 500);
      });
      await shoot("log", `${G}&fw=log`, width, theme);
      await shoot("log-line", `${G}&fw=log`, width, theme, async (page) => {
        await page.getByText("tcp 22").first().click();
        await settle(page, 500);
      });
      await shoot("log-block", `${G}&fw=log`, width, theme, async (page) => {
        await page.getByText("tcp 22").first().click();
        await settle(page, 400);
        await dialog(page).getByRole("button", { name: /Block 203\.0\.113\.7/ }).click();
        await settle(page, 500);
        check((await dialog(page).getByLabel("IP address or CIDR").inputValue()) === "203.0.113.7", `log-block @${width}: address not prefilled`);
      });
      await shoot("node-log-block", "/node?tab=firewall&fw=log", width, theme, async (page) => {
        await page.getByText("tcp 22").first().click();
        await settle(page, 400);
        await dialog(page).getByRole("button", { name: /Block 203\.0\.113\.7/ }).click();
        await settle(page, 500);
        check((await dialog(page).getByLabel("IP address or CIDR").inputValue()) === "203.0.113.7", `node-log-block @${width}: address not prefilled`);
        check(await dialog(page).getByText(`CT ${CT}`).count() > 0, `node-log-block @${width}: not aimed at CT ${CT}`);
      });
      await shoot("node-log-host", "/node?tab=firewall&fw=log", width, theme, async (page) => {
        await page.getByText("tcp 8006").first().click();
        await settle(page, 400);
        check((await dialog(page).getByRole("button", { name: /^Block / }).count()) === 0, `node-log-host @${width}: host line offers a block`);
      });
      await shoot("node-log", "/node?tab=firewall&fw=log", width, theme);
      await shoot("node-log-protected", "/node?tab=firewall&fw=log", width, theme, async (page) => {
        await page.getByText("tcp 3389").first().click();
        await settle(page, 500);
      });
      await shoot("protected", "/guests/qemu/103?tab=firewall", width, theme);
    }
  // The log against the real API (reads only): the line count must match a direct read and
  // stay put over three polls (no duplicates, no reset).
  for (const [name, path, api] of [
    ["live-node-log", "/node?tab=firewall&fw=log", `nodes/${HOST}/firewall/log`],
    ["live-ct-log", `${G}&fw=log`, `nodes/${HOST}/lxc/${CT}/firewall/log`],
  ]) {
    await shoot(
      name,
      path,
      390,
      "light",
      async (page) => {
        await page.getByRole("button", { name: "Logger lines" }).click();
        const count = async () => (await page.getByText(/\d+ of \d+ lines/).first().textContent().catch(() => null)) ?? "(none)";
        const first = await count();
        await page.waitForTimeout(13_000);
        const later = await count();
        const rows = await page.evaluate(async (arg) => { const [p, host] = arg.split("|"); return (await (await fetch(`/api/pve/${p}?start=0&limit=5000`, { headers: { "X-PocketPVE-Host": host } })).json()); }, [api, HOST].join("|")).catch(() => []);
        const real = rows.filter((r) => r.t !== "no content").length;
        console.log(`  ${name}: ${first} -> ${later}; direct read ${real} lines`);
        check(first === later, `${name}: count changed while idle`);
        check(first.endsWith(`of ${real} lines`), `${name}: count differs from the direct read`);
      },
      "live",
    );
  }
  if (failures.length) console.log("FAILED:", failures);
  else console.log("checks passed");
  console.log(`screenshots in ${OUT}`);
} else {
  const state = { scenario: "live", sent: [], blocked: [] };
  const { context, page } = await newPage(412, "light", state);
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  let n = 0;
  const snap = async (label) => {
    await settle(page, 1500);
    await page.screenshot({ path: join(OUT, `exercise-${String(++n).padStart(2, "0")}-${label}.png`), fullPage: true });
  };
  const rulesText = async () => (await page.locator("main").innerText()).replace(/\s+/g, " ");
  const openRule = async (text) => {
    await page.getByText(text, { exact: false }).first().click();
    await settle(page, 400);
  };
  const confirm = async (name) => {
    await dialog(page).getByRole("button", { name }).click();
    await settle(page, 1500);
  };

  await page.goto(`${BASE}${G}`);
  await settle(page);
  await snap("start");

  // 1. add, edit, move, delete a rule
  await page.getByRole("button", { name: "Add rule", exact: true }).first().click();
  await dialog(page).getByLabel("Dest. port").fill("8080");
  await dialog(page).getByLabel("Comment").fill("pp-live-test");
  await dialog(page).getByRole("button", { name: "Add rule" }).click();
  await snap("added");
  await openRule("pp-live-test");
  await page.getByRole("button", { name: /Edit rule/ }).click();
  await dialog(page).getByRole("radio", { name: "Macro" }).click();
  await dialog(page).getByPlaceholder(/Search macros/).fill("SSH");
  await dialog(page).getByRole("option", { name: /^SSH/ }).first().click();
  await dialog(page).getByLabel("Comment").fill("pp-live-test edited");
  await dialog(page).getByLabel("Source", { exact: true }).fill("10.20.0.0/24");
  await dialog(page).getByRole("button", { name: "Save rule" }).click();
  await snap("edited");

  // 2. block 203.0.113.7 as a rule (lands on top, so the test rule becomes #1)
  await page.getByRole("button", { name: "Block IP", exact: true }).click();
  await dialog(page).getByLabel("IP address or CIDR").fill("203.0.113.7");
  await dialog(page).getByRole("button", { name: "Block" }).click();
  await snap("blocked-rule");
  await openRule("pp-live-test edited");
  await page.getByRole("button", { name: /Move up/ }).click();
  await snap("moved-up");
  await openRule("pp-live-test edited");
  await page.getByRole("button", { name: /Move down/ }).click();
  await snap("moved-down");

  // ... and via the IP set
  await page.getByRole("button", { name: "Block IP", exact: true }).click();
  await dialog(page).getByLabel("IP address or CIDR").fill("203.0.113.7");
  await dialog(page).getByRole("radio", { name: /IP set blocked/ }).click();
  await dialog(page).getByRole("button", { name: "Block" }).click();
  await snap("blocked-set");
  console.log("rules after blocks:", (await rulesText()).match(/\d+ rules?[^A-Z]*/)?.[0]);

  // 3. alias create and delete
  await page.goto(`${BASE}${G}&fw=sets`);
  await settle(page);
  await page.getByRole("button", { name: "Add alias" }).click();
  await dialog(page).getByLabel("Name").fill("pplivetest");
  await dialog(page).getByLabel("Address or CIDR").fill("198.51.100.4");
  await dialog(page).getByRole("button", { name: "Add alias" }).click();
  await snap("alias-added");
  await page.getByRole("button", { name: "Delete alias pplivetest" }).click();
  await confirm("Delete alias");
  await snap("alias-deleted");

  // 4. remove everything: the blocked set (entries first), then every rule
  await page.getByRole("button", { name: /\+blocked/ }).click();
  await settle(page, 600);
  await page.getByRole("button", { name: "Delete set" }).click();
  await confirm("Delete IP set");
  await snap("set-deleted");
  await page.goto(`${BASE}${G}&fw=rules`);
  await settle(page);
  for (let i = 0; i < 6; i++) {
    const row = page.locator("main").getByText(/^#\d+$/).first();
    if (!(await row.count())) break;
    await row.click();
    await settle(page, 400);
    await page.getByRole("button", { name: "Delete rule", exact: true }).click();
    await dialog(page).getByRole("button", { name: /^Delete rule #\d+$/ }).click();
    await settle(page, 1500);
  }
  await snap("end");
  console.log("sent:", state.sent);
  console.log("blocked:", state.blocked);
  if (errors.length) console.log("page errors:", errors);
  await context.close();
}

await browser.close();
