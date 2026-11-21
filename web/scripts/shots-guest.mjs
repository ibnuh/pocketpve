// Screenshots (and an optional live end-to-end run) of the Guest Detail screen.
//
//   node --env-file=.env web/scripts/shots-guest.mjs              screenshots into shots/guest/
//   node --env-file=.env web/scripts/shots-guest.mjs --only=106   only shots whose name contains "106"
//   node --env-file=.env web/scripts/shots-guest.mjs --exercise   drive the real UI against the test CT
//
// Options: --base=http://localhost:5173  --out=shots/guest  --ct=9000  --backup-storage=local
//
// SAFETY
// - Screenshot mode: every non-GET request to /api/pve/ is answered here and never
//   reaches the network (a fake UPID whose status is mocked), exactly like shots.mjs.
// - --exercise mode: fail-closed allow-list. Only mutations of the throwaway test
//   container (default CT 9000) pass: anything under nodes/<node>/lxc/<ct>/, a vzdump of
//   exactly that vmid to exactly --backup-storage, and PUT/DELETE of that container's
//   own backup volumes on that storage. Everything else is answered 403 locally.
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
const ONLY = arg("only", "");
const OUT = arg("out", "shots/guest");
const EXERCISE = !!arg("exercise", false);
const CT = Number(arg("ct", 9000));
const BACKUP_STORAGE = String(arg("backup-storage", "local"));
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

const FAKE_PID = "0000FA4E";
const fakeUpid = (type, id) =>
  `UPID:proxmox:${FAKE_PID}:00ABCDEF:${Math.floor(Date.now() / 1000).toString(16).toUpperCase()}:${type}:${id}:root@pam!pocketpve:`;
const json = (route, body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

/** Is this mutation part of the allowed live exercise on the test container? */
function allowedLive(method, path, body) {
  const p = decodeURIComponent(path);
  if (new RegExp(`^pve/nodes/[^/]+/lxc/${CT}/`).test(p)) return true;
  if (method === "POST" && /^pve\/nodes\/[^/]+\/vzdump$/.test(p)) {
    return Number(body?.vmid) === CT && body?.storage === BACKUP_STORAGE && body?.mode === "snapshot";
  }
  if ((method === "PUT" || method === "DELETE") && p.startsWith(`pve/nodes/proxmox/storage/${BACKUP_STORAGE}/content/${BACKUP_STORAGE}:backup/vzdump-lxc-${CT}-`)) return true;
  return false;
}

async function install(page, state) {
  await page.route("**/api/**", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname.replace(/^\/api\//, "");
    const method = req.method();

    if (state.override && method === "GET") {
      const res = state.override(decodeURIComponent(path));
      if (res) return json(route, res.body, res.status ?? 200);
    }
    if (path.startsWith("pve/") && method !== "GET") {
      let body;
      try {
        body = req.postDataJSON();
      } catch {
        body = undefined;
      }
      if (state.live && allowedLive(method, path, body)) {
        state.sent.push(`${method} ${decodeURIComponent(path)}`);
        return route.fallback();
      }
      state.mutations.push(`${method} ${decodeURIComponent(path)}`);
      if (state.live) return json(route, { message: "blocked by shots-guest.mjs (not on the allow-list)" }, 403);
      const m = /nodes\/[^/]+\/(qemu|lxc)\/(\d+)\//.exec(path);
      return json(route, path.endsWith("/config") ? null : fakeUpid("task", m?.[2] ?? ""));
    }
    if (path.includes(`:${FAKE_PID}:`) || path.includes(encodeURIComponent(`:${FAKE_PID}:`))) {
      if (path.endsWith("/status")) return json(route, state.taskRunning ? { status: "running" } : { status: "stopped", exitstatus: "OK" });
      return json(route, []);
    }
    if (method !== "GET" && !path.startsWith("auth/")) return json(route, { message: "blocked by shots-guest.mjs" }, 403);
    return route.fallback();
  });
}

async function settle(page, ms = 600) {
  await page.waitForLoadState("networkidle").catch(() => {});
  await page.waitForTimeout(ms);
}

async function liveLogin(page) {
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

const browser = await chromium.launch({ executablePath: chromePath() });
const problems = [];
let storage;

async function newPage(view, state) {
  const context = await browser.newContext({
    viewport: view.viewport,
    deviceScaleFactor: view.deviceScaleFactor,
    isMobile: view.mobile,
    hasTouch: view.mobile,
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

// ---------------------------------------------------------------------------------------
// Screenshots
// ---------------------------------------------------------------------------------------
const TABS = ["summary", "metrics", "config", "snapshots", "backups", "tasks"];
const GUESTS = [
  { id: "ct9000", path: `/guests/lxc/${CT}` },
  { id: "vm106", path: "/guests/qemu/106" },
  { id: "vm110", path: "/guests/qemu/110" },
  { id: "vm103", path: "/guests/qemu/103" },
];
const DARK = { suffix: "dark", theme: "dark", viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, mobile: true };
const LIGHT = { ...DARK, suffix: "light", theme: "light" };
const DESKTOP = { suffix: "desktop", theme: "dark", viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1, mobile: false };

const now = Math.floor(Date.now() / 1000);
const SNAP_TREE = [
  { name: "fresh-install", snaptime: now - 86400 * 40, description: "Clean Debian 13, nothing configured" },
  { name: "before-upgrade", parent: "fresh-install", snaptime: now - 86400 * 9, description: "Before the PVE 9.2 guest tools upgrade" },
  { name: "experiment_long-name-that-goes-on-and-on", parent: "before-upgrade", snaptime: now - 86400 * 5, vmstate: 1 },
  { name: "experiment2", parent: "experiment_long-name-that-goes-on-and-on", snaptime: now - 86400 * 4 },
  { name: "stable", parent: "before-upgrade", snaptime: now - 7200, description: "Known good" },
  { name: "current", parent: "stable", description: "You are here!", running: 1 },
];
const snapOverride = (p) => (/\/snapshot$/.test(p) ? { body: SNAP_TREE } : null);

const row = (page, text) => page.getByRole("button", { name: text }).first();

/** Extra scenarios: sheets and mocked states. All mutations are intercepted. */
const SCENES = [
  { name: "sheet-snapshot-create", path: `/guests/lxc/${CT}?tab=snapshots`, act: (page) => page.getByRole("button", { name: "Take snapshot" }).click() },
  { name: "sheet-snapshot-create-vm", path: "/guests/qemu/106?tab=snapshots", act: (page) => page.getByRole("button", { name: "Take snapshot" }).click() },
  { name: "snapshot-tree", path: `/guests/lxc/${CT}?tab=snapshots`, setup: (s) => (s.override = snapOverride) },
  {
    name: "sheet-snapshot-actions",
    path: `/guests/lxc/${CT}?tab=snapshots`,
    setup: (s) => (s.override = snapOverride),
    act: (page) => row(page, /before-upgrade/).click(),
  },
  {
    name: "sheet-rollback-confirm",
    path: `/guests/lxc/${CT}?tab=snapshots`,
    setup: (s) => (s.override = snapOverride),
    act: async (page) => {
      await row(page, /before-upgrade/).click();
      await page.getByRole("button", { name: /Roll back to this snapshot/ }).click();
    },
  },
  {
    name: "sheet-snapshot-delete-confirm",
    path: `/guests/lxc/${CT}?tab=snapshots`,
    setup: (s) => (s.override = snapOverride),
    act: async (page) => {
      await row(page, /before-upgrade/).click();
      await page.getByRole("button", { name: /^Delete snapshot/ }).click();
    },
  },
  { name: "sheet-backup-now", path: `/guests/lxc/${CT}?tab=backups`, act: (page) => page.getByRole("button", { name: "Back up now" }).click() },
  {
    name: "sheet-backup-now-bottom",
    path: `/guests/lxc/${CT}?tab=backups`,
    act: async (page) => {
      await page.getByRole("button", { name: "Back up now" }).click();
      await page.getByRole("switch", { name: /Protected/ }).scrollIntoViewIfNeeded();
    },
  },
  { name: "sheet-backup-now-protected-guest", path: "/guests/qemu/103?tab=backups", act: (page) => page.getByRole("button", { name: "Back up now" }).click() },
  { name: "sheet-backup-detail", path: "/guests/qemu/106?tab=backups", act: (page) => page.locator("[data-backup]").first().click() },
  {
    name: "sheet-backup-delete-confirm",
    path: "/guests/qemu/106?tab=backups",
    act: async (page) => {
      await page.locator("[data-backup]").first().click();
      await page.getByRole("button", { name: /^Delete backup/ }).click();
    },
  },
  { name: "sheet-power-confirm-stop", path: `/guests/lxc/${CT}`, act: (page) => page.getByRole("group", { name: "Power" }).getByRole("button", { name: "Stop" }).click() },
  { name: "sheet-power-more-vm", path: "/guests/qemu/106", act: (page) => page.getByRole("button", { name: "More" }).click() },
  { name: "sheet-power-protected", path: "/guests/qemu/103", act: (page) => page.getByRole("button", { name: "Power actions" }).click() },
  { name: "sheet-edit-notes", path: "/guests/qemu/106", act: (page) => page.getByRole("button", { name: "Edit", exact: true }).click() },
  { name: "sheet-edit-tags", path: "/guests/qemu/106?tab=config", act: (page) => page.getByRole("button", { name: /^Tags/ }).click() },
  {
    name: "config-raw-open",
    path: "/guests/lxc/102?tab=config",
    act: async (page) => {
      await page.getByRole("button", { name: /Raw config/ }).click();
      await page.getByRole("button", { name: /Raw config/ }).scrollIntoViewIfNeeded();
    },
  },
  { name: "config-lxc-passthrough", path: "/guests/lxc/102?tab=config", scroll: true },
  {
    name: "config-pending",
    path: "/guests/qemu/106?tab=config",
    setup: (s) =>
      (s.override = (p) =>
        /qemu\/106\/pending$/.test(p)
          ? {
              body: [
                { key: "memory", value: "6144", pending: "8192" },
                { key: "cores", value: 12 },
                { key: "balloon", value: 3072, delete: 1 },
                { key: "net1", pending: "virtio=BC:24:11:AA:BB:CC,bridge=vmbr0,tag=20" },
              ],
            }
          : null),
  },
  {
    name: "summary-paused",
    path: "/guests/qemu/106",
    setup: (s) => (s.override = (p) => (/qemu\/106\/status\/current$/.test(p) ? { body: { status: "running", qmpstatus: "paused", cpus: 12, cpu: 0, mem: 5615345664, maxmem: 6442450944, uptime: 186301, agent: 1, ha: { managed: 0 } } } : null)),
  },
  {
    name: "summary-agent-down",
    path: "/guests/qemu/106",
    setup: (s) => (s.override = (p) => (/agent\/network-get-interfaces$/.test(p) ? { status: 500, body: { message: "QEMU guest agent is not running" } } : null)),
  },
  {
    name: "task-pill-bottom",
    path: `/guests/lxc/${CT}?tab=config`,
    setup: (s) => (s.taskRunning = true),
    act: async (page) => {
      await page.goto(`${BASE}/guests/lxc/${CT}?tab=snapshots`);
      await settle(page);
      await page.getByRole("button", { name: "Take snapshot" }).click();
      await page.getByRole("dialog").getByRole("button", { name: "Take snapshot" }).click();
      await page.waitForTimeout(900);
      await page.getByRole("tab", { name: "Config" }).click();
      await settle(page);
      await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    },
  },
  { name: "metrics-year-vm106", path: "/guests/qemu/106?tab=metrics&tf=year", scroll: true },
  { name: "metrics-week-vm110", path: "/guests/qemu/110?tab=metrics&tf=week" },
  { name: "summary-lxc-addresses", path: "/guests/lxc/102", wait: 6500, act: (page) => page.getByText("IP addresses").scrollIntoViewIfNeeded() },
  {
    // No template or locked guest exists on the host: fake one (GET responses only).
    name: "summary-template-locked",
    path: "/guests/qemu/9911",
    setup: (s) =>
      (s.override = (p) => {
        if (p === "pve/cluster/resources")
          return { body: [{ id: "node/proxmox", type: "node", node: "proxmox", status: "online" }, { id: "qemu/9911", type: "qemu", node: "proxmox", vmid: 9911, name: "debian-13-template", status: "stopped", template: 1, lock: "backup", tags: "template;cloudinit", maxcpu: 2, maxmem: 2147483648, maxdisk: 8589934592 }] };
        if (/qemu\/9911\/status\/current$/.test(p)) return { body: { status: "stopped", qmpstatus: "stopped", template: 1, lock: "backup", cpus: 2, maxmem: 2147483648, maxdisk: 8589934592, ha: { managed: 0 } } };
        if (/qemu\/9911\/config$/.test(p)) return { body: { name: "debian-13-template", template: 1, cores: 2, memory: 2048, scsi0: "local-lvm:base-9911-disk-0,size=8G", net0: "virtio=BC:24:11:00:00:01,bridge=vmbr0", description: "Golden image" } };
        if (/qemu\/9911\//.test(p)) return { body: [] };
        return null;
      }),
  },
  { name: "not-found", path: "/guests/lxc/4242" },
  { name: "bad-type", path: "/guests/foo/12" },
];

async function capture(page, name, scroll) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  if (overflow > 0) problems.push(`${name}: horizontal overflow of ${overflow}px`);
  await page.screenshot({ path: join(OUT, `${name}.png`) });
  console.log(`shot ${name}`);
  if (!scroll) return;
  // Walk down the page one screen at a time, so what sits behind the bottom nav shows.
  const { total, view } = await page.evaluate(() => ({ total: document.documentElement.scrollHeight, view: window.innerHeight }));
  const step = view - 200;
  for (let i = 1; i * step < total - view + step && i <= 5; i++) {
    await page.evaluate((y) => window.scrollTo(0, y), i * step);
    await page.waitForTimeout(350);
    await page.screenshot({ path: join(OUT, `${name}-p${i + 1}.png`) });
    console.log(`shot ${name}-p${i + 1}`);
  }
}

async function shoot(view, name, path, opts = {}) {
  const full = `${name}-${view.suffix}`;
  if (ONLY && !full.includes(ONLY)) return;
  const state = { mutations: [], sent: [], live: false };
  opts.setup?.(state);
  const { context, page } = await newPage(view, state);
  page.on("pageerror", (e) => problems.push(`${full}: pageerror ${e.message}`));
  page.on("console", (m) => {
    if (m.type() === "error" && !/Failed to load resource|net::ERR/.test(m.text())) problems.push(`${full}: console ${m.text()}`);
  });
  try {
    await page.goto(`${BASE}${path}`);
    await settle(page, opts.wait ?? 900);
    if (opts.act) {
      await opts.act(page, state);
      await page.waitForTimeout(500);
    }
    await capture(page, full, opts.scroll);
    if (state.mutations.length) console.log(`  ${full}: intercepted (never sent) ${state.mutations.join(", ")}`);
  } catch (e) {
    problems.push(`${full}: ${String(e.message).split("\n").slice(0, 12).join(" / ")}`);
  } finally {
    await context.close();
  }
}

async function screenshots() {
  for (const g of GUESTS) for (const tab of TABS) await shoot(DARK, `${g.id}-${tab}`, `${g.path}?tab=${tab}`, { scroll: true, wait: tab === "metrics" ? 1800 : tab === "summary" ? 6500 : 900 });
  for (const sc of SCENES) await shoot(DARK, sc.name, sc.path, sc);
  // One light pass and one desktop pass.
  for (const tab of TABS) await shoot(LIGHT, `ct9000-${tab}`, `/guests/lxc/${CT}?tab=${tab}`, { wait: tab === "metrics" ? 1800 : 900 });
  for (const tab of ["summary", "metrics", "config", "backups"]) await shoot(LIGHT, `vm106-${tab}`, `/guests/qemu/106?tab=${tab}`, { wait: 1800 });
  for (const sc of SCENES.filter((s) => ["sheet-rollback-confirm", "sheet-backup-now", "snapshot-tree"].includes(s.name))) await shoot(LIGHT, sc.name, sc.path, sc);
  for (const tab of ["summary", "metrics", "config", "snapshots", "backups", "tasks"]) await shoot(DESKTOP, `vm106-${tab}`, `/guests/qemu/106?tab=${tab}`, { wait: 1800 });
  await shoot(DESKTOP, "ct9000-summary", `/guests/lxc/${CT}`, {});
  await shoot(DESKTOP, "sheet-backup-now", `/guests/lxc/${CT}?tab=backups`, SCENES.find((s) => s.name === "sheet-backup-now"));
}

// ---------------------------------------------------------------------------------------
// Live exercise on the test container, through the real UI
// ---------------------------------------------------------------------------------------
async function exercise() {
  const state = { mutations: [], sent: [], live: true };
  const { context, page } = await newPage(DARK, state);
  const results = [];
  const api = (path) => page.evaluate(async (p) => (await fetch(`/api/pve/${p}`)).json(), path);
  const N = "nodes/proxmox";
  const dialog = () => page.getByRole("dialog").last();
  const shot = (n) => page.screenshot({ path: join(OUT, `exercise-${n}.png`) });
  const until = async (what, fn, timeout = 120_000) => {
    const t0 = Date.now();
    for (;;) {
      const v = await fn().catch(() => undefined);
      if (v) return v;
      if (Date.now() - t0 > timeout) throw new Error(`timed out waiting for: ${what}`);
      await page.waitForTimeout(700);
    }
  };
  /** Wait for the task pill of `label` to report done; fail on a red pill. */
  const pill = async (label, timeout = 180_000) => {
    const done = page.locator(`a[aria-label^="${label}: done"]`);
    const failed = page.locator(`a[aria-label^="${label}: failed"]`);
    const running = page.locator(`a[aria-label^="${label}: running"]`);
    const sawRunning = await running.first().waitFor({ timeout: 8000 }).then(() => true, () => false);
    await done.or(failed).first().waitFor({ timeout });
    if (await failed.count()) throw new Error(`task pill failed: ${await failed.first().getAttribute("aria-label")}`);
    return sawRunning ? "pill running -> Done" : "pill Done";
  };
  const step = async (name, fn) => {
    try {
      const detail = await fn();
      results.push({ name, ok: true, detail });
      console.log(`  ok   ${name}${detail ? `: ${detail}` : ""}`);
    } catch (e) {
      results.push({ name, ok: false, detail: String(e.message).split("\n")[0] });
      console.log(`  FAIL ${name}: ${String(e.message).split("\n")[0]}`);
      await shot(`FAIL-${name.replace(/\W+/g, "-")}`).catch(() => {});
      // Leave no sheet open for the next step.
      await page.goto(`${BASE}/guests/lxc/${CT}`).catch(() => {});
      await settle(page);
    }
  };
  const open = async (tab) => {
    await page.goto(`${BASE}/guests/lxc/${CT}?tab=${tab}`);
    await settle(page);
  };

  await open("summary");
  const before = await api(`${N}/lxc/${CT}/config`);
  const snap = `pp-e2e-${Date.now().toString(36)}`;
  console.log(`exercise on CT ${CT} (${before.hostname}), snapshot ${snap}, backup storage ${BACKUP_STORAGE}`);
  if (before.hostname !== "pocketpve-test") throw new Error(`CT ${CT} is not the throwaway container (hostname ${before.hostname}); refusing`);

  await step("create snapshot", async () => {
    await open("snapshots");
    await page.getByRole("button", { name: "Take snapshot" }).click();
    await dialog().getByLabel("Name").fill(snap);
    await dialog().getByLabel(/Description/).fill("created by shots-guest.mjs --exercise");
    await shot("1-snapshot-create");
    await dialog().getByRole("button", { name: "Take snapshot" }).click();
    const p = await pill("Snapshot pocketpve-test");
    await row(page, new RegExp(snap)).waitFor({ timeout: 15_000 });
    await shot("2-snapshot-listed");
    return `${p}, row listed`;
  });

  await step("rollback snapshot", async () => {
    await open("snapshots");
    await row(page, new RegExp(snap)).click();
    await page.getByRole("button", { name: /Roll back to this snapshot/ }).click();
    const confirm = dialog().getByRole("button", { name: `Roll back CT ${CT}` });
    if (!(await confirm.isDisabled())) throw new Error("confirm must be locked until the name is typed");
    await dialog().getByRole("textbox").fill(snap);
    const sw = dialog().getByRole("switch", { name: /Start after rollback/ });
    if ((await sw.getAttribute("aria-checked")) !== "true") await sw.click();
    await shot("3-rollback-confirm");
    await confirm.click();
    const p = await pill(`Roll back pocketpve-test to ${snap}`);
    const st = await until("running after rollback", async () => ((await api(`${N}/lxc/${CT}/status/current`)).status === "running" ? "running" : undefined), 60_000);
    return `${p}, status ${st}`;
  });

  await step("delete snapshot", async () => {
    await open("snapshots");
    await row(page, new RegExp(snap)).click();
    await page.getByRole("button", { name: /^Delete snapshot/ }).click();
    await dialog().getByRole("button", { name: "Delete snapshot" }).click();
    const p = await pill(`Delete snapshot ${snap}`);
    await until("snapshot gone from the list", async () => (await row(page, new RegExp(snap)).count()) === 0, 20_000);
    await page.getByText("No snapshots").waitFor({ timeout: 10_000 });
    const left = (await api(`${N}/lxc/${CT}/snapshot`)).map((s) => s.name);
    if (left.length !== 1 || left[0] !== "current") throw new Error(`snapshots left: ${left}`);
    return `${p}, list empty`;
  });

  await step("shutdown", async () => {
    await open("summary");
    await page.getByRole("group", { name: "Power" }).getByRole("button", { name: "Shutdown" }).click();
    await dialog().getByRole("button", { name: `Shutdown CT ${CT}` }).click();
    const p = await pill("Shutdown pocketpve-test");
    await page.getByRole("button", { name: "Start", exact: true }).waitFor({ timeout: 20_000 });
    await shot("4-stopped");
    return `${p}, Start button shown, status ${(await api(`${N}/lxc/${CT}/status/current`)).status}`;
  });

  await step("start", async () => {
    await open("summary");
    await page.getByRole("button", { name: "Start", exact: true }).click();
    const p = await pill("Start pocketpve-test");
    await page.getByRole("group", { name: "Power" }).waitFor({ timeout: 20_000 });
    return `${p}, power tiles shown, status ${(await api(`${N}/lxc/${CT}/status/current`)).status}`;
  });

  const original = String(before.description ?? "").replace(/\s+$/, "");
  await step("edit notes", async () => {
    await open("summary");
    const marker = `E2E note ${snap} <b>not html</b>`;
    await page.getByRole("button", { name: original ? "Edit" : "Add", exact: true }).click();
    await dialog().getByLabel("Notes").fill(`${original}\n${marker}`);
    await dialog().getByRole("button", { name: "Save notes" }).click();
    await page.getByText(marker).waitFor({ timeout: 15_000 });
    await shot("5-notes-saved");
    const saved = String((await api(`${N}/lxc/${CT}/config`)).description ?? "");
    if (!saved.includes(marker)) throw new Error("notes not saved on the server");
    if (await page.locator("[role=tabpanel] b").count()) throw new Error("notes were rendered as HTML");
    // restore
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    await dialog().getByLabel("Notes").fill(original);
    await dialog().getByRole("button", { name: "Save notes" }).click();
    await until("notes restored", async () => String((await api(`${N}/lxc/${CT}/config`)).description ?? "").replace(/\s+$/, "") === original, 15_000);
    return "saved, shown as plain text, restored";
  });

  await step("toggle start at boot", async () => {
    await open("config");
    const sw = page.getByRole("switch", { name: /Start at boot/ });
    const was = (await sw.getAttribute("aria-checked")) === "true";
    await sw.click();
    await until("onboot flipped", async () => Number((await api(`${N}/lxc/${CT}/config`)).onboot ?? 0) === (was ? 0 : 1), 15_000);
    await until("switch shows it", async () => (await sw.getAttribute("aria-checked")) === String(!was), 15_000);
    await sw.click();
    await until("onboot restored", async () => Number((await api(`${N}/lxc/${CT}/config`)).onboot ?? 0) === (was ? 1 : 0), 15_000);
    return `flipped to ${!was} and back to ${was}`;
  });

  await step("edit tags", async () => {
    await open("config");
    await page.getByRole("button", { name: /^Tags/ }).click();
    await dialog().getByLabel("Add a tag").fill("pp-e2e");
    await dialog().getByRole("button", { name: "Add tag" }).click();
    await dialog().getByRole("button", { name: "Save tags" }).click();
    await until("tag saved", async () => String((await api(`${N}/lxc/${CT}/config`)).tags ?? "").split(";").includes("pp-e2e"), 15_000);
    await page.getByRole("dialog").waitFor({ state: "detached", timeout: 5000 }).catch(() => {});
    await shot("6-tags-saved");
    await page.getByRole("button", { name: /^Tags/ }).click();
    await dialog().getByRole("button", { name: "Remove tag pp-e2e" }).click();
    await dialog().getByRole("button", { name: "Save tags" }).click();
    await until("tags restored", async () => String((await api(`${N}/lxc/${CT}/config`)).tags ?? "") === String(before.tags ?? ""), 15_000);
    return `added pp-e2e, restored to "${before.tags ?? ""}"`;
  });

  const backupRow = () => page.locator("[data-backup]").first();
  await step("back up now", async () => {
    await open("backups");
    await page.getByRole("button", { name: "Back up now" }).click();
    await dialog().getByLabel("Storage").selectOption(BACKUP_STORAGE);
    if ((await dialog().getByRole("radio", { name: /^Snapshot/ }).getAttribute("aria-checked")) !== "true") throw new Error("snapshot mode is not the default");
    await shot("7-backup-sheet");
    await dialog().getByRole("button", { name: `Back up CT ${CT}` }).click();
    const p = await pill("Back up pocketpve-test", 300_000);
    await backupRow().waitFor({ timeout: 20_000 });
    await shot("8-backup-listed");
    const list = await api(`${N}/storage/${BACKUP_STORAGE}/content?content=backup&vmid=${CT}`);
    if (list.length !== 1) throw new Error(`expected 1 backup, found ${list.length}`);
    return `${p}, ${list[0].volid} (${list[0].size} bytes)`;
  });

  await step("protect backup, delete refused while protected", async () => {
    await open("backups");
    await backupRow().click();
    await dialog().getByRole("button", { name: /^Protect/ }).click();
    await until("protected on the server", async () => !!(await api(`${N}/storage/${BACKUP_STORAGE}/content?content=backup&vmid=${CT}`))[0]?.protected, 15_000);
    await dialog().getByRole("button", { name: /^Remove protection/ }).waitFor({ timeout: 15_000 });
    const del = dialog().getByRole("button", { name: /^Delete backup/ });
    if (!(await del.isDisabled())) throw new Error("delete must be disabled for a protected backup");
    await shot("9-backup-protected");
    await dialog().getByRole("button", { name: /^Remove protection/ }).click();
    await until("unprotected on the server", async () => !(await api(`${N}/storage/${BACKUP_STORAGE}/content?content=backup&vmid=${CT}`))[0]?.protected, 15_000);
    return "PUT with a literal slash in the volid accepted; delete disabled while protected; unprotected";
  });

  await step("delete backup", async () => {
    await open("backups");
    await backupRow().click();
    await dialog().getByRole("button", { name: /^Delete backup/ }).click();
    const confirm = dialog().getByRole("button", { name: "Delete backup" });
    if (!(await confirm.isDisabled())) throw new Error("confirm must be locked until the id is typed");
    await dialog().getByRole("textbox").fill(String(CT));
    await shot("10-backup-delete-confirm");
    await confirm.click();
    await until("backup gone on the server", async () => (await api(`${N}/storage/${BACKUP_STORAGE}/content?content=backup&vmid=${CT}`)).length === 0, 60_000);
    await page.getByText("No backups").waitFor({ timeout: 20_000 });
    return "deleted, list shows the empty state";
  });

  // Final state, read back from the API.
  const end = {
    status: (await api(`${N}/lxc/${CT}/status/current`)).status,
    snapshots: (await api(`${N}/lxc/${CT}/snapshot`)).map((s) => s.name),
    config: await api(`${N}/lxc/${CT}/config`),
    backups: {},
  };
  for (const s of (await api(`${N}/storage`)).filter((x) => String(x.content).split(",").includes("backup")))
    end.backups[s.storage] = (await api(`${N}/storage/${s.storage}/content?content=backup&vmid=${CT}`)).length;
  const clean =
    end.status === "running" &&
    end.snapshots.join() === "current" &&
    Object.values(end.backups).every((n) => n === 0) &&
    String(end.config.tags ?? "") === String(before.tags ?? "") &&
    Number(end.config.onboot ?? 0) === Number(before.onboot ?? 0) &&
    String(end.config.description ?? "").replace(/\s+$/, "") === original;
  console.log(`\nfinal state: status=${end.status} snapshots=[${end.snapshots}] backups=${JSON.stringify(end.backups)} tags="${end.config.tags ?? ""}" onboot=${end.config.onboot ?? 0} notesRestored=${String(end.config.description ?? "").replace(/\s+$/, "") === original}`);
  console.log(`sent to the server (${state.sent.length}):\n  ${state.sent.join("\n  ")}`);
  if (state.mutations.length) console.log(`BLOCKED by the allow-list (${state.mutations.length}):\n  ${state.mutations.join("\n  ")}`);
  if (!clean) problems.push("exercise: the test container was NOT left clean, see the final state above");
  for (const r of results) if (!r.ok) problems.push(`exercise: ${r.name}: ${r.detail}`);
  await context.close();
}

try {
  {
    const context = await browser.newContext();
    const page = await context.newPage();
    await install(page, { mutations: [], sent: [], live: false });
    await liveLogin(page);
    storage = await context.storageState();
    await context.close();
  }
  if (EXERCISE) await exercise();
  else await screenshots();
} finally {
  await browser.close();
}
if (problems.length) {
  console.log("\nPROBLEMS");
  for (const p of problems) console.log(` - ${p}`);
  process.exitCode = 1;
} else console.log(EXERCISE ? "\nexercise finished clean" : "\nno console errors, no horizontal overflow");
