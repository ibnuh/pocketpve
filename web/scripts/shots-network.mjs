// Network tab: pending changes, apply (MOCKED), revert, interface edits.
//
//   node --env-file=.env web/scripts/shots-network.mjs --base=http://localhost:5223 --out=shots/network
//
// SAFETY: by default every non-GET to /api/pve/ is answered HERE and never reaches a host.
// The pending diff, the apply call and the host's "return" are all mocked. The host is pinned
// to `proxmox` and the script refuses any request sent for another host.
//
//   --live-revert   the one live test: on host `proxmox`, stage a new bridge vmbr99 (no ports,
//                   no IP), check it shows as pending with its diff, then Revert. Only that POST
//                   and `DELETE nodes/proxmox/network` (revert) pass; `PUT …/network` (apply)
//                   never does. Check beforehand that /etc/network/interfaces.new does not exist.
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
const OUT = arg("out", "shots/network");
const LIVE = !!arg("live-revert", false);
const SKIP_LOST = !!arg("skip-lost", false);
const HOST = "proxmox";
const NODE = "proxmox";
mkdirSync(OUT, { recursive: true });

function chromePath() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const cache = join(homedir(), ".cache", "ms-playwright");
  for (const d of readdirSync(cache).filter((d) => /^chromium-\d+$/.test(d)).sort().reverse()) {
    const p = join(cache, d, "chrome-linux64", "chrome");
    if (existsSync(p)) return p;
  }
  throw new Error(`No Chromium in ${cache}; set CHROME_PATH`);
}

const UPID = `UPID:${NODE}:0000FA4E:00ABCDEF:${Math.floor(Date.now() / 1000).toString(16).toUpperCase()}:srvreload:networking:root@pam!pocketpve:`;
const DIFF = [
  "--- /etc/network/interfaces",
  "+++ /etc/network/interfaces.new",
  "@@ -16,3 +16,9 @@",
  " iface nic1 inet manual",
  " ",
  " source /etc/network/interfaces.d/*",
  "+",
  "+auto vmbr42",
  "+iface vmbr42 inet manual",
  "+\tbridge-ports none",
  "+\tbridge-stp off",
  "+\tbridge-fd 0",
  "+#isolated lab",
  "",
].join("\n");
const b64 = (s) => Buffer.from(s, "utf8").toString("base64");
const json = (route, body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

const sent = [];
let step = 0;
const ok = (what) => console.log(`ok ${++step} - ${what}`);
const fail = (what) => {
  throw new Error(`not ok - ${what}`);
};

/**
 * The rail. `mock` is the mocked-scenario state: `pending` (send the fake diff), `apply`
 * ("back" | "lost"), counters. In live mode it lets exactly two kinds of write through.
 */
async function install(page, mock) {
  await page.route("**/api/**", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const path = decodeURIComponent(url.pathname.replace(/^\/api\//, ""));
    const method = req.method();
    const host = req.headers()["x-pocketpve-host"];
    if (path.startsWith("pve/") && host !== HOST) {
      sent.push(`REFUSED (host ${host}) ${method} ${path}`);
      return route.abort();
    }
    const netPath = `pve/nodes/${NODE}/network`;

    if (path.startsWith("pve/") && method !== "GET") {
      if (LIVE) {
        const body = req.postData() ? JSON.parse(req.postData()) : {};
        const keys = Object.keys(body).sort().join(",");
        const createVmbr99 =
          method === "POST" && path === netPath && body.iface === "vmbr99" && body.type === "bridge" && /^(autostart,)?iface,type$/.test(keys);
        const revert = method === "DELETE" && path === netPath && !url.search;
        if (createVmbr99 || revert) {
          sent.push(`LIVE ${method} ${path} ${keys}`);
          return route.continue();
        }
        sent.push(`BLOCKED ${method} ${path}`);
        return route.abort();
      }
      sent.push(`MOCK ${method} ${path}`);
      if (method === "PUT" && path === netPath) {
        mock.applied = Date.now();
        if (mock.apply === "lost") return route.abort("connectionreset");
        return json(route, UPID);
      }
      if (method === "DELETE" && path === netPath) {
        mock.pending = false;
        return json(route, null);
      }
      return json(route, null); // staged iface writes
    }

    if (!LIVE && method === "GET" && path === netPath) {
      if (mock.applied) {
        // The host is "away" for a while after the apply (forever in the "lost" case).
        const since = Date.now() - mock.applied;
        if (mock.apply === "lost" || since < 5000) return route.abort("connectionrefused");
        mock.pending = false;
      }
      const res = await route.fetch();
      const headers = { ...res.headers() };
      if (mock.pending) headers["x-pve-changes"] = b64(DIFF);
      return route.fulfill({ response: res, headers });
    }
    if (!LIVE && method === "GET" && path.startsWith(`pve/nodes/${NODE}/tasks/UPID`)) {
      if (mock.apply === "lost") return route.abort("connectionrefused");
      const since = Date.now() - (mock.applied ?? Date.now());
      if (since < 5000) return route.abort("connectionrefused");
      if (path.endsWith("/status")) return json(route, { status: since < 7000 ? "running" : "stopped", exitstatus: since < 7000 ? undefined : "OK", upid: UPID, node: NODE, type: "srvreload", id: "networking" });
      return json(route, []);
    }
    return route.continue();
  });
}

async function login(page) {
  await page.goto(`${BASE}/`);
  const field = page.locator("#password");
  const nav = page.getByRole("navigation", { name: "Main" });
  await field.or(nav).first().waitFor({ timeout: 15_000 });
  if (await field.isVisible()) {
    await field.fill(process.env.APP_PASSWORD ?? "");
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
  }
  await nav.waitFor({ timeout: 15_000 });
}

const browser = await chromium.launch({ executablePath: chromePath(), headless: true });
const dialog = (page) => page.getByRole("dialog").last();
const open = async (page) => {
  await page.goto(`${BASE}/node?tab=network`);
  await page.getByRole("heading", { name: "Bridges" }).waitFor({ timeout: 20_000 });
};

async function newPage(width, mock) {
  const context = await browser.newContext({ viewport: { width, height: 844 }, deviceScaleFactor: 2, colorScheme: "dark" });
  await context.addInitScript((h) => localStorage.setItem("pocketpve.host", h), HOST);
  const page = await context.newPage();
  await install(page, mock);
  await login(page);
  await open(page);
  return page;
}

async function noOverflow(page, what) {
  const over = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  if (over > 0) fail(`${what}: page scrolls sideways by ${over}px`);
}

try {
  if (LIVE) {
    const page = await newPage(390, {});
    if (await page.getByRole("heading", { name: "Pending changes" }).isVisible()) fail("changes are already pending on proxmox: stopping");
    await page.getByRole("button", { name: "New bridge" }).click();
    const name = dialog(page).getByLabel("Name");
    await name.fill("vmbr99");
    await dialog(page).getByRole("button", { name: "Stage vmbr99" }).click();
    await page.getByRole("heading", { name: "Pending changes" }).waitFor({ timeout: 20_000 });
    const diff = await page.getByRole("region", { name: /Pending changes/ }).innerText();
    if (!/\+auto vmbr99/.test(diff) || !/\+iface vmbr99 inet manual/.test(diff)) fail(`diff does not show vmbr99:\n${diff}`);
    ok("vmbr99 shows as pending with its diff");
    await page.getByRole("button", { name: /vmbr99/ }).first().waitFor();
    await page.screenshot({ path: join(OUT, "live-pending-390.png"), fullPage: true });
    await page.getByRole("button", { name: "Revert", exact: true }).click();
    await dialog(page).getByRole("button", { name: "Revert changes" }).click();
    await page.getByRole("heading", { name: "Pending changes" }).waitFor({ state: "detached", timeout: 20_000 });
    ok("Revert removed the pending changes");
  } else {
    for (const width of [390, 412]) {
      const mock = { pending: true, apply: "back" };
      const page = await newPage(width, mock);
      await page.getByRole("heading", { name: "Pending changes" }).waitFor();
      await page.getByRole("button", { name: "Apply changes" }).waitFor();
      await noOverflow(page, `pending ${width}`);
      await page.screenshot({ path: join(OUT, `pending-${width}.png`), fullPage: true });

      // Locked management interface.
      await page.getByRole("button", { name: "Edit vmbr0" }).click();
      await dialog(page).getByText(/carries this host's management IP/).waitFor();
      if (await dialog(page).getByRole("button", { name: "Delete" }).count()) fail("vmbr0 offers Delete");
      await page.screenshot({ path: join(OUT, `locked-vmbr0-${width}.png`) });
      ok(`${width}: vmbr0 is locked, no delete`);
      await page.keyboard.press("Escape");
      await dialog(page).waitFor({ state: "detached" }).catch(() => {});

      // New bridge sheet.
      await page.getByRole("button", { name: "New bridge" }).click();
      await dialog(page).getByLabel("Name").waitFor();
      await noOverflow(page, `new bridge ${width}`);
      await page.screenshot({ path: join(OUT, `new-bridge-${width}.png`) });
      await page.keyboard.press("Escape");
      await dialog(page).waitFor({ state: "detached" }).catch(() => {});

      // Apply: strong confirm with the diff and the node name to type.
      await page.getByRole("button", { name: "Apply changes" }).click();
      const confirm = dialog(page).getByRole("button", { name: "Apply changes" });
      if (await confirm.isEnabled()) fail("apply unlocked before typing the node name");
      await dialog(page).getByText(/can cut this host off/).waitFor();
      await dialog(page).getByRole("region", { name: "Changes to apply" }).waitFor();
      await page.screenshot({ path: join(OUT, `apply-confirm-${width}.png`) });
      await dialog(page).getByLabel(/to confirm/).fill(NODE);
      await confirm.click();
      await page.getByText("Applying network changes").waitFor({ timeout: 5000 });
      await page.getByRole("dialog").waitFor({ state: "detached" }).catch(() => {});
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.screenshot({ path: join(OUT, `apply-waiting-${width}.png`) });
      await page.getByText(`${NODE} is back`).waitFor({ timeout: 30_000 });
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.screenshot({ path: join(OUT, `apply-back-${width}.png`) });
      ok(`${width}: mocked apply, host came back`);
      await page.context().close();
    }

    if (!SKIP_LOST) {
      const mock = { pending: true, apply: "lost" };
      const page = await newPage(390, mock);
      await page.getByRole("button", { name: "Apply changes" }).click();
      await dialog(page).getByLabel(/to confirm/).fill(NODE);
      await dialog(page).getByRole("button", { name: "Apply changes" }).click();
      await page.getByText(`${NODE} has not come back`).waitFor({ timeout: 75_000 });
      await page.getByText("/etc/network/interfaces.new").first().waitFor();
      await page.screenshot({ path: join(OUT, "apply-lost-390.png"), fullPage: true });
      ok("mocked apply, host lost: recovery steps shown");
    }
  }
} finally {
  console.log(sent.join("\n"));
  await browser.close();
}
