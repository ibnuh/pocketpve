// Screenshots (and an optional live run) of the guest resource editing sheets.
//
//   node --env-file=.env web/scripts/shots-config-edit.mjs --base=http://localhost:5182
//   node --env-file=.env web/scripts/shots-config-edit.mjs --base=http://localhost:5182 --exercise
//
// SAFETY
// - Screenshot mode: reads go to the real server, every non-GET under /api/pve/ is
//   answered here (recorded, never sent).
// - --exercise: only PUT nodes/<node>/lxc/<ct>/(config|resize) of the throwaway test
//   container (default CT 9000) is let through; everything else is answered 403 locally.
//   It changes cores and memory, grows the rootfs by 1 GiB (cannot be undone) and puts
//   cores and memory back at the end, whatever happened in between.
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
const OUT = arg("out", "shots/config-edit");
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
const state = { override: null, mutations: [], sent: [] };

async function install(page) {
  await page.route("**/api/**", async (route) => {
    const req = route.request();
    const path = decodeURIComponent(new URL(req.url()).pathname.replace(/^\/api\//, ""));
    const method = req.method();
    if (state.override && method === "GET") {
      const res = state.override(path);
      if (res) return json(route, res.body, res.status ?? 200);
    }
    if (path.startsWith("pve/") && method !== "GET") {
      let body;
      try {
        body = req.postDataJSON();
      } catch {
        body = undefined;
      }
      const entry = `${method} ${path} ${JSON.stringify(body ?? {})}`;
      if (EXERCISE && method === "PUT" && new RegExp(`^pve/nodes/[^/]+/lxc/${CT}/(config|resize)$`).test(path)) {
        state.sent.push(entry);
        return route.fallback();
      }
      state.mutations.push(entry);
      if (EXERCISE) return json(route, { message: "blocked by shots-config-edit.mjs" }, 403);
      if (state.fieldError) return json(route, { message: "Parameter verification failed.", errors: state.fieldError }, 400);
      return json(route, null);
    }
    if (method !== "GET" && !path.startsWith("auth/")) return json(route, { message: "blocked" }, 403);
    return route.fallback();
  });
}

const browser = await chromium.launch({ executablePath: chromePath() });
const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, colorScheme: "dark" });
const page = await context.newPage();
await install(page);
const problems = [];

async function login() {
  const pw = process.env.APP_PASSWORD;
  if (!pw) throw new Error("APP_PASSWORD missing: run with node --env-file=.env");
  await page.goto(`${BASE}/`);
  const field = page.locator("#password");
  const nav = page.getByRole("navigation", { name: "Main" });
  await field.or(nav).first().waitFor({ timeout: 15_000 });
  if (await field.isVisible()) {
    await field.fill(pw);
    await page.getByRole("button", { name: "Sign in" }).click();
  }
  await nav.waitFor({ timeout: 10_000 });
}

async function settle(ms = 700) {
  await page.waitForLoadState("networkidle").catch(() => {});
  await page.waitForTimeout(ms);
}

async function shot(name) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  if (overflow > 0) problems.push(`${name}: horizontal overflow of ${overflow}px`);
  await page.screenshot({ path: join(OUT, `${name}.png`) });
  console.log(`shot ${name}`);
}

async function open(path) {
  await page.goto(`${BASE}${path}`);
  await page.getByText(/CPU/).first().waitFor({ timeout: 15_000 });
  await settle();
}

const sheet = () => page.getByRole("dialog");
const stepper = (name) => sheet().getByRole("group", { name, exact: true });
const closeSheet = async () => {
  await sheet().getByRole("button", { name: "Cancel" }).click();
  await page.waitForTimeout(400);
};

await login();

if (!EXERCISE) {
  await open("/guests/qemu/106?tab=config");
  await shot("config-vm106");
  await page.getByRole("button", { name: "Edit", exact: true }).first().click();
  await settle(400);
  await shot("sheet-resources-vm106");
  await stepper("Memory").getByRole("button", { name: "Increase" }).click();
  await stepper("Memory").getByRole("button", { name: "Increase" }).click();
  await stepper("Cores per socket").getByRole("button", { name: "Decrease" }).click();
  await settle(200);
  await shot("sheet-resources-vm106-changed");
  await sheet().getByRole("button", { name: /^Save/ }).click();
  await settle(500);
  console.log("mock mutations:", state.mutations.splice(0));

  // Field errors from PVE land on the field.
  await page.getByRole("button", { name: "Edit", exact: true }).first().click();
  await settle(300);
  await stepper("Memory").getByRole("button", { name: "Increase" }).click();
  state.fieldError = { memory: "value must have a minimum value of 16" };
  await sheet().getByRole("button", { name: /^Save/ }).click();
  await settle(400);
  await shot("sheet-resources-field-error");
  state.fieldError = undefined;
  state.mutations.splice(0);
  await closeSheet();

  await page.getByRole("button", { name: "Grow disk" }).click();
  await settle(400);
  await shot("sheet-resize-vm106");
  await sheet().getByRole("radio", { name: "Custom" }).click();
  await sheet().getByLabel("Add (GiB)").fill("-3");
  await shot("sheet-resize-custom-invalid");
  await sheet().getByLabel("Add (GiB)").fill("2.5");
  await sheet().getByRole("button", { name: /^Grow/ }).click();
  await settle(400);
  console.log("mock mutations:", state.mutations.splice(0));

  // A VM with memory/CPU hotplug and pending changes.
  state.override = (p) => {
    if (/qemu\/106\/pending$/.test(p))
      return { body: [{ key: "memory", value: "6144", pending: "8192" }, { key: "cores", value: 12, pending: 8 }, { key: "cpulimit", value: "2", delete: 1 }, { key: "sockets", value: 1 }] };
    return null;
  };
  await open("/guests/qemu/106?tab=config");
  await shot("config-pending-vm106");
  await page.getByRole("button", { name: "Revert memory" }).click();
  await settle(300);
  console.log("mock mutations:", state.mutations.splice(0));
  await page.getByRole("button", { name: "Reboot to apply" }).click();
  await settle(400);
  await shot("confirm-reboot-apply");
  await closeSheet();
  state.override = null;

  await open("/guests/qemu/103?tab=config");
  await page.getByRole("button", { name: "Edit", exact: true }).first().click();
  await settle(300);
  await shot("sheet-resources-protected-103");
  const disabled = await sheet().getByRole("button", { name: "Increase" }).first().isDisabled();
  if (!disabled) problems.push("103: stepper not disabled");
  await closeSheet();

  await open(`/guests/lxc/${CT}?tab=config`);
  await page.getByRole("button", { name: "Edit", exact: true }).first().click();
  await settle(300);
  await shot("sheet-resources-ct");
  await closeSheet();
  await page.getByRole("button", { name: "Grow disk" }).click();
  await settle(400);
  await shot("sheet-resize-ct");
  if (state.mutations.length) problems.push(`unexpected mutations: ${state.mutations.join("; ")}`);
} else {
  const cfgOf = async () => (await page.request.get(`${BASE}/api/pve/nodes/proxmox/lxc/${CT}/config`)).json();
  const before = await cfgOf();
  console.log("before:", { cores: before.cores, memory: before.memory, swap: before.swap, rootfs: before.rootfs });
  if (before.hostname !== "pocketpve-test") throw new Error("CT is not the test container");
  const restore = { cores: before.cores, memory: before.memory };
  try {
    await open(`/guests/lxc/${CT}?tab=config`);
    await page.getByRole("button", { name: "Edit", exact: true }).first().click();
    await settle(300);
    await stepper("Cores").getByRole("button", { name: "Increase" }).click();
    await stepper("Memory").getByRole("button", { name: "Increase" }).click();
    await stepper("Memory").getByRole("button", { name: "Increase" }).click();
    await shot("live-ct-edit");
    await sheet().getByRole("button", { name: /^Save/ }).click();
    await sheet().waitFor({ state: "hidden", timeout: 15_000 });
    await settle(1500);
    const mid = await cfgOf();
    console.log("after edit:", { cores: mid.cores, memory: mid.memory });
    if (mid.cores !== before.cores + 1 || mid.memory !== before.memory + 256) problems.push("edit did not land");
    const status = await (await page.request.get(`${BASE}/api/pve/nodes/proxmox/lxc/${CT}/status/current`)).json();
    console.log("running maxmem now:", status.maxmem / 1024 ** 2, "MiB, cpus:", status.cpus);

    await page.getByRole("button", { name: "Grow disk" }).click();
    await settle(400);
    await sheet().getByRole("radio", { name: "Custom" }).click();
    await sheet().getByLabel("Add (GiB)").fill("1");
    await shot("live-ct-resize");
    await sheet().getByRole("button", { name: /^Grow/ }).click();
    await sheet().waitFor({ state: "hidden", timeout: 30_000 });
    let grown;
    for (let i = 0; i < 30; i++) {
      grown = await cfgOf();
      if (grown.rootfs !== before.rootfs) break;
      await page.waitForTimeout(1000);
    }
    console.log("rootfs after grow:", grown.rootfs);
    await settle(1500);
    await shot("live-ct-after");

    // Undo cores and memory through the UI.
    await page.getByRole("button", { name: "Edit", exact: true }).first().click();
    await settle(300);
    await stepper("Cores").getByRole("button", { name: "Decrease" }).click();
    await stepper("Memory").getByRole("button", { name: "Decrease" }).click();
    await stepper("Memory").getByRole("button", { name: "Decrease" }).click();
    await sheet().getByRole("button", { name: /^Save/ }).click();
    await sheet().waitFor({ state: "hidden", timeout: 15_000 });
    await settle(1000);
  } finally {
    // Safety net: put cores and memory back through the same allow-listed app route.
    const now = await cfgOf();
    if (now.cores !== restore.cores || now.memory !== restore.memory) {
      problems.push("UI revert did not restore cores/memory; restoring directly");
      const res = await page.request.put(`${BASE}/api/pve/nodes/proxmox/lxc/${CT}/config`, {
      headers: { "X-Requested-With": "pocketpve", "Content-Type": "application/json" },
      data: restore,
    });
      console.log("restore:", res.status());
    }
    const end = await cfgOf();
    console.log("end:", { cores: end.cores, memory: end.memory, swap: end.swap, rootfs: end.rootfs });
    if (end.cores !== restore.cores || end.memory !== restore.memory) problems.push("restore failed");
  }
  console.log("sent:", state.sent);
  if (state.mutations.length) problems.push(`blocked mutations: ${state.mutations.join("; ")}`);
}

await browser.close();
if (problems.length) {
  console.log("PROBLEMS:\n" + problems.join("\n"));
  process.exitCode = 1;
} else console.log("ok");
