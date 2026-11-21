// Screenshots (and an optional live run) of the create and clone screens.
//
//   node --env-file=.env web/scripts/shots-create.mjs --base=http://localhost:5221
//   node --env-file=.env web/scripts/shots-create.mjs --base=http://localhost:5221 --exercise=ct|vm|clone --vmid=9002 [--source=9004]
//
// SAFETY
// - Always on host `proxmox` (set in localStorage before the app loads).
// - Screenshot mode: reads go to the real server; every non-GET under /api/pve/ is
//   answered here and never sent. Request bodies are never printed (they hold passwords).
// - --exercise: only the one create (`POST nodes/<n>/(lxc|qemu)` with vmid=--vmid) or the
//   one clone (`POST nodes/<n>/(qemu|lxc)/<--source>/clone` with newid=--vmid), and a start
//   of --vmid, are let through, and only for VMIDs 9002-9009. Everything else is 403 here.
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
const OUT = arg("out", "shots/create");
const EXERCISE = arg("exercise", "");
const VMID = Number(arg("vmid", 0));
const SOURCE = Number(arg("source", 0));
const WIDTHS = String(arg("widths", "390,412")).split(",").map(Number);
if (EXERCISE && !(VMID >= 9002 && VMID <= 9009)) throw new Error("--vmid must be 9002-9009");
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
const state = { mutations: [], sent: [] };

function allowed(method, path, body, host) {
  if (!EXERCISE || host !== "proxmox") return false;
  if (EXERCISE === "ct" && method === "POST" && /^pve\/nodes\/[^/]+\/lxc$/.test(path)) return Number(body?.vmid) === VMID;
  if (EXERCISE === "vm" && method === "POST" && /^pve\/nodes\/[^/]+\/qemu$/.test(path)) return Number(body?.vmid) === VMID;
  if (EXERCISE === "clone" && method === "POST" && new RegExp(`^pve/nodes/[^/]+/(qemu|lxc)/${SOURCE}/clone$`).test(path))
    return Number(body?.newid) === VMID && SOURCE >= 9002 && SOURCE <= 9009;
  if (method === "POST" && new RegExp(`^pve/nodes/[^/]+/(qemu|lxc)/${VMID}/status/start$`).test(path)) return true;
  return false;
}

async function install(page) {
  await page.addInitScript(() => localStorage.setItem("pocketpve.host", "proxmox"));
  await page.route("**/api/**", async (route) => {
    const req = route.request();
    const path = decodeURIComponent(new URL(req.url()).pathname.replace(/^\/api\//, ""));
    const method = req.method();
    if (path.startsWith("pve/") && method !== "GET") {
      let body;
      try {
        body = req.postDataJSON();
      } catch {
        body = undefined;
      }
      // Keys only: values may be passwords.
      const entry = `${method} ${path} [${Object.keys(body ?? {}).join(",")}]`;
      if (allowed(method, path, body, req.headers()["x-pocketpve-host"])) {
        state.sent.push(entry);
        return route.fallback();
      }
      state.mutations.push(entry);
      if (EXERCISE) return json(route, { message: "blocked by shots-create.mjs" }, 403);
      return json(route, "UPID:proxmox:00000001:00000001:00000001:mock:9999:root@pam:");
    }
    if (method !== "GET" && !path.startsWith("auth/")) return json(route, { message: "blocked" }, 403);
    return route.fallback();
  });
}

const browser = await chromium.launch({ executablePath: chromePath() });
const problems = [];

async function run(width) {
  const context = await browser.newContext({ viewport: { width, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, colorScheme: "dark" });
  const page = await context.newPage();
  await install(page);
  const pw = process.env.APP_PASSWORD;
  if (!pw) throw new Error("APP_PASSWORD missing: run with node --env-file=.env");
  await page.goto(`${BASE}/`);
  const field = page.locator("#password");
  const nav = page.getByRole("navigation", { name: "Main" });
  await field.or(nav).first().waitFor({ timeout: 15_000 });
  if (await field.isVisible()) {
    await field.fill(pw);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
  }
  await nav.waitFor({ timeout: 10_000 });

  const settle = async (ms = 700) => {
    await page.waitForLoadState("networkidle").catch(() => {});
    await page.waitForTimeout(ms);
  };
  const shot = async (name, full = false) => {
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    if (overflow > 0) problems.push(`${width} ${name}: horizontal overflow of ${overflow}px`);
    await page.screenshot({ path: join(OUT, `${width}-${name}.png`), fullPage: full });
    console.log(`shot ${width}-${name}`);
  };
  const sheet = () => page.getByRole("dialog");
  const setVmid = async () => {
    const f = page.getByLabel(/^(New )?VMID$/);
    await f.fill(String(VMID || 9002));
  };

  if (!EXERCISE) {
    await page.goto(`${BASE}/guests`);
    await settle();
    await page.getByRole("button", { name: "New guest" }).click();
    await settle(400);
    await shot("plus-menu");

    // New container: empty review shows the errors, then a filled form and its review.
    await page.goto(`${BASE}/guests/new/ct`);
    await settle(1200);
    await shot("ct-top");
    await page.getByRole("button", { name: "Review" }).click();
    await settle(600);
    await shot("ct-errors");
    await setVmid();
    await page.getByLabel("Hostname").fill("ct-test");
    await page.getByLabel("Root password").fill("secret12");
    await page.getByLabel("Confirm password").fill("secret12");
    await page.getByRole("radio", { name: "Static" }).first().click();
    await page.getByLabel("IPv4 address").fill("192.168.1.250/24");
    await page.getByLabel("IPv4 gateway (optional)").fill("192.168.1.1");
    await settle(300);
    await shot("ct-full", true);
    await page.getByRole("button", { name: "Review" }).click();
    await settle(600);
    await shot("ct-review");
    await sheet().getByRole("button", { name: /^Create CT/ }).click();
    await settle(800);
    await shot("ct-after-create");

    await page.goto(`${BASE}/guests/new/vm`);
    await settle(1200);
    await setVmid();
    await page.getByRole("radio", { name: "UEFI (OVMF)" }).click();
    await settle(300);
    await shot("vm-full", true);
    await page.getByRole("button", { name: "Review" }).click();
    await settle(600);
    await shot("vm-review");
    await sheet().getByRole("button", { name: "Back" }).click();

    // Clone sheet from the guest list's action menu (CT 9000, the test container).
    await page.goto(`${BASE}/guests/lxc/9000`);
    await settle(1000);
    await page.getByRole("button", { name: "Power actions" }).click();
    await settle(400);
    await shot("actions-with-clone");
    await sheet().getByRole("button", { name: /^Clone/ }).click();
    await settle(1000);
    await shot("clone-sheet");
    // Protected source: VM 103 may be cloned (read-only source).
    await page.goto(`${BASE}/guests/qemu/103`);
    await settle(1000);
    await page.getByRole("button", { name: "Power actions" }).click();
    await settle(400);
    await sheet().getByRole("button", { name: /^Clone/ }).click();
    await settle(1000);
    await shot("clone-protected-source");
  } else if (EXERCISE === "ct" || EXERCISE === "vm") {
    await page.goto(`${BASE}/guests/new/${EXERCISE}`);
    await settle(1500);
    await setVmid();
    if (EXERCISE === "ct") {
      await page.getByLabel("Hostname").fill(`pp-test-${VMID}`);
      await page.getByLabel("Root password").fill(`pp-${Math.random().toString(36).slice(2)}`);
      await page.getByLabel("Confirm password").fill(await page.getByLabel("Root password").inputValue());
      // Smallest disk that holds a Debian template; local-lvm is nearly full.
      await page.getByRole("button", { name: "2 GiB", exact: true }).last().click();
      await page.getByLabel("Storage", { exact: true }).selectOption("local-lvm");
    } else {
      await page.getByLabel("Name (optional)").fill(`pp-test-${VMID}`);
      await page.getByRole("button", { name: "8 GiB", exact: true }).last().click();
      await page.getByLabel("Storage", { exact: true }).selectOption("local-lvm");
      const start = page.getByRole("switch", { name: /Start after/ });
      if ((await start.getAttribute("aria-checked")) === "true") await start.click();
      const agent = page.getByRole("switch", { name: /guest agent/ });
      await agent.waitFor();
    }
    await page.getByRole("button", { name: "Review" }).click();
    await settle(600);
    await shot(`live-${EXERCISE}-review`);
    await sheet().getByRole("button", { name: /^Create/ }).click();
    await settle(3000);
    await shot(`live-${EXERCISE}-created`);
  } else if (EXERCISE === "clone") {
    await page.goto(`${BASE}/guests/lxc/${SOURCE}`);
    await settle(1500);
    await page.getByRole("button", { name: "Clone", exact: true }).click();
    await settle(1500);
    await setVmid();
    await page.getByLabel(/Hostname/).fill(`pp-clone-${VMID}`);
    await settle(300);
    await shot("live-clone-sheet");
    await sheet().getByRole("button", { name: /^Clone to/ }).click();
    await settle(3000);
    await shot("live-clone-done");
  }
  await context.close();
}

for (const w of EXERCISE ? [WIDTHS[0]] : WIDTHS) await run(w);
await browser.close();
console.log("blocked writes:", state.mutations);
console.log("sent writes:", state.sent);
if (problems.length) {
  console.log("PROBLEMS:\n" + problems.join("\n"));
  process.exitCode = 1;
}
