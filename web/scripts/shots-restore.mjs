// Screenshots (and an optional live end-to-end run) of restoring a backup.
//
//   node --env-file=.env web/scripts/shots-restore.mjs              screenshots into shots/restore/
//   node --env-file=.env web/scripts/shots-restore.mjs --exercise   drive the real UI against the test CT
//
// Options: --base=http://localhost:5173  --out=shots/restore  --backup-storage=local
//          --restore-storage=local-lvm
//
// SAFETY
// - Everything runs on host `proxmox` (the device's host is pinned in localStorage and every
//   mutation must carry X-PocketPVE-Host: proxmox), with CT 9000 (`pocketpve-test`) only.
// - Screenshot mode: every non-GET request to /api/pve/ is answered here and never reaches
//   the network (a fake UPID whose status is mocked).
// - --exercise mode: fail-closed allow-list. Only these pass, everything else is answered
//   403 locally:
//     POST nodes/proxmox/vzdump                  vmid=9000, mode=snapshot, to --backup-storage
//     POST nodes/proxmox/lxc                     restore of THE backup this run created, either
//                                                as vmid 9001 without force, or over 9000 with force
//     POST nodes/proxmox/lxc/9000/status/<start|shutdown>
//     DELETE nodes/proxmox/lxc/9001              only after its hostname was checked
//     DELETE the backup volume this run created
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
const OUT = arg("out", "shots/restore");
const ONLY = arg("only", "");
const EXERCISE = !!arg("exercise", false);
const HOST = "proxmox";
const NODE = "proxmox";
const CT = 9000;
const NEW_CT = 9001;
const NEW_NAME = "pocketpve-test-restore";
const BACKUP_STORAGE = String(arg("backup-storage", "local"));
const RESTORE_STORAGE = String(arg("restore-storage", "local-lvm"));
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
  `UPID:${NODE}:${FAKE_PID}:00ABCDEF:${Math.floor(Date.now() / 1000).toString(16).toUpperCase()}:${type}:${id}:root@pam!pocketpve:`;
const json = (route, body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

/** The live run's allow-list (see the header). `state.created` is the volid this run made. */
function allowedLive(state, method, path, body, host) {
  if (host !== HOST) return false;
  const p = decodeURIComponent(path);
  const N = `pve/nodes/${NODE}`;
  if (method === "POST" && p === `${N}/vzdump`)
    return Number(body?.vmid) === CT && body?.storage === BACKUP_STORAGE && body?.mode === "snapshot";
  if (method === "POST" && p === `${N}/lxc`) {
    if (!state.created || body?.ostemplate !== state.created || Number(body?.restore) !== 1) return false;
    if (Number(body?.vmid) === NEW_CT) return body.force === undefined;
    if (Number(body?.vmid) === CT) return Number(body.force) === 1;
    return false;
  }
  if (method === "POST" && new RegExp(`^${N}/lxc/${CT}/status/(start|shutdown)$`).test(p)) return true;
  if (method === "DELETE" && p === `${N}/lxc/${NEW_CT}`) return state.mayDeleteNew === true;
  if (method === "DELETE" && state.created && p === `${N}/storage/${BACKUP_STORAGE}/content/${state.created}`) return true;
  return false;
}

async function install(page, state) {
  await page.route("**/api/**", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname.replace(/^\/api\//, "");
    const method = req.method();
    if (state.override && method === "GET") {
      const res = state.override(decodeURIComponent(path), url);
      if (res) return json(route, res.body, res.status ?? 200);
    }
    if (path.startsWith("pve/") && method !== "GET") {
      let body;
      try {
        body = req.postDataJSON();
      } catch {
        body = undefined;
      }
      if (body === undefined || body === null) body = Object.fromEntries(url.searchParams);
      const host = (await req.allHeaders())["x-pocketpve-host"];
      const line = `${method} ${decodeURIComponent(path)} ${JSON.stringify(body)}`;
      if (state.live && allowedLive(state, method, path, body, host)) {
        state.sent.push(line);
        console.log(`  -> ${line}`);
        return route.fallback();
      }
      state.mutations.push(line);
      if (state.live) {
        console.log(`  BLOCKED ${line} (host ${host})`);
        return json(route, { message: "blocked by shots-restore.mjs (not on the allow-list)" }, 403);
      }
      return json(route, fakeUpid(/\/lxc$/.test(path) ? "vzrestore" : /\/qemu$/.test(path) ? "qmrestore" : "task", String(body?.vmid ?? "")));
    }
    if (path.includes(`:${FAKE_PID}:`) || path.includes(encodeURIComponent(`:${FAKE_PID}:`))) {
      if (path.endsWith("/status")) return json(route, state.taskRunning ? { status: "running" } : { status: "stopped", exitstatus: "OK" });
      return json(route, []);
    }
    if (method !== "GET" && !path.startsWith("auth/")) return json(route, { message: "blocked by shots-restore.mjs" }, 403);
    return route.fallback();
  });
}

async function settle(page, ms = 600) {
  await page.waitForLoadState("networkidle").catch(() => {});
  await page.waitForTimeout(ms);
}

const browser = await chromium.launch({ executablePath: chromePath() });
const problems = [];
const DARK = { suffix: "dark", theme: "dark", viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, mobile: true };
const LIGHT = { ...DARK, suffix: "light", theme: "light" };

async function newPage(view, state) {
  const context = await browser.newContext({
    viewport: view.viewport,
    deviceScaleFactor: view.deviceScaleFactor,
    isMobile: view.mobile,
    hasTouch: view.mobile,
    colorScheme: view.theme,
  });
  await context.addInitScript(
    ([theme, host]) => {
      try {
        localStorage.setItem("pp-theme", theme);
        localStorage.setItem("pocketpve.host", host);
      } catch {}
    },
    [view.theme, HOST],
  );
  const page = await context.newPage();
  await install(page, state);
  page.on("pageerror", (e) => problems.push(`pageerror ${e.message}`));
  return { context, page };
}

async function login(page) {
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
  const me = await page.evaluate(async () => (await fetch("/api/auth/me")).json());
  const pinned = await page.evaluate(() => localStorage.getItem("pocketpve.host"));
  if (pinned !== HOST || !me.hosts?.some((h) => h.id === HOST && h.node === NODE)) throw new Error(`host is not pinned to ${HOST}`);
  return me;
}

const dialog = (page) => page.getByRole("dialog").last();
const backupRows = (page) => page.locator("[data-backup]");

/** Open the restore sheet of the newest (or given) backup on the Backups tab. */
async function openRestore(page, path, volid) {
  await page.goto(`${BASE}${path}`);
  await settle(page, 900);
  await (volid ? page.locator(`[data-backup="${volid}"]`) : backupRows(page).first()).click();
  await page.getByRole("button", { name: /^Restore…/ }).click();
  await dialog(page).getByTestId("backup-summary").or(dialog(page).getByText(/Could not read/)).first().waitFor({ timeout: 20_000 });
}

// ---------------------------------------------------------------------------------------
// Screenshots (all mutations intercepted)
// ---------------------------------------------------------------------------------------
/** Make one guest look running in the shared resources poll (GET only). */
function asRunning(vmid) {
  return async (page) => {
    await page.route("**/api/pve/cluster/resources*", async (route) => {
      const res = await route.fetch();
      const body = await res.json();
      const data = body.data ?? body;
      for (const r of data) if (r.vmid === vmid) Object.assign(r, { status: "running", uptime: 3600 });
      await route.fulfill({ response: res, json: body });
    });
  };
}

const SCENES = [
  { name: "ct9000-replace", path: `/guests/lxc/${CT}?tab=backups` },
  { name: "ct9000-replace-running", path: `/guests/lxc/${CT}?tab=backups`, before: asRunning(CT) },
  {
    name: "ct9000-replace-confirm",
    path: `/guests/lxc/${CT}?tab=backups`,
    act: async (page) => {
      await dialog(page).getByRole("button", { name: /^Replace CT/ }).click();
      await page.getByRole("button", { name: `Restore CT ${CT}` }).waitFor();
    },
  },
  {
    name: "ct9000-new",
    path: `/guests/lxc/${CT}?tab=backups`,
    act: async (page) => {
      await dialog(page).getByRole("radio", { name: "New guest" }).click();
      await page.waitForTimeout(800);
    },
  },
  {
    name: "ct9000-new-bottom",
    path: `/guests/lxc/${CT}?tab=backups`,
    act: async (page) => {
      await dialog(page).getByRole("radio", { name: "New guest" }).click();
      await dialog(page).getByLabel("New VMID").fill("9000");
      await dialog(page).getByRole("switch", { name: /Unique/ }).scrollIntoViewIfNeeded();
    },
  },
  { name: "vm103-protected", path: "/guests/qemu/103?tab=backups" },
  {
    name: "vm103-protected-new",
    path: "/guests/qemu/103?tab=backups",
    act: async (page) => {
      await dialog(page).getByRole("radio", { name: "New guest" }).click();
      await page.waitForTimeout(800);
      const btn = dialog(page).getByRole("button", { name: /^Restore as/ });
      if (await btn.isDisabled()) problems.push("vm103-protected-new: restore as new is disabled");
    },
  },
  {
    name: "read-only",
    path: `/guests/lxc/${CT}?tab=backups`,
    setup: (s) =>
      (s.overrideMe = true),
    noRestore: true,
    act: async (page) => {
      await backupRows(page).first().click();
      const action = page.getByRole("button", { name: /^Restore…/ });
      if (!(await action.isDisabled())) problems.push("read-only: Restore… is enabled");
    },
  },
];

async function shoot(view, scene) {
  const full = `${scene.name}-${view.suffix}`;
  if (ONLY && !full.includes(ONLY)) return;
  const state = { mutations: [], sent: [], live: false };
  scene.setup?.(state);
  const { context, page } = await newPage(view, state);
  if (state.overrideMe) {
    await page.route("**/api/auth/me", async (route) => {
      const res = await route.fetch();
      const body = await res.json();
      await route.fulfill({ response: res, json: { ...body, readOnly: true } });
    });
  }
  try {
    await login(page);
    await scene.before?.(page);
    if (scene.noRestore) {
      await page.goto(`${BASE}${scene.path}`);
      await settle(page, 900);
    } else await openRestore(page, scene.path);
    await scene.act?.(page);
    await page.waitForTimeout(500);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    if (overflow > 0) problems.push(`${full}: horizontal overflow of ${overflow}px`);
    await page.screenshot({ path: join(OUT, `${full}.png`) });
    console.log(`shot ${full}${state.mutations.length ? ` (intercepted: ${state.mutations.join(", ")})` : ""}`);
  } catch (e) {
    problems.push(`${full}: ${String(e.message).split("\n").slice(0, 6).join(" / ")}`);
    await page.screenshot({ path: join(OUT, `FAIL-${full}.png`) }).catch(() => {});
  } finally {
    await context.close();
  }
}

async function shootStorage(view) {
  const full = `storage-volume-${view.suffix}`;
  if (ONLY && !full.includes(ONLY)) return;
  const state = { mutations: [], sent: [], live: false };
  const { context, page } = await newPage(view, state);
  try {
    await login(page);
    await page.goto(`${BASE}/storage/${BACKUP_STORAGE}`);
    await settle(page, 1500);
    const search = page.getByRole("searchbox").or(page.getByPlaceholder(/search|name/i)).first();
    await search.fill(`vzdump-lxc-${CT}-`);
    await settle(page, 600);
    const toggle = page.getByRole("button", { expanded: false }).filter({ hasText: /pocketpve-test|9000/ }).first();
    if (await toggle.count()) await toggle.click();
    await page.getByRole("button", { name: /\d{4}|\d\d:\d\d/ }).filter({ hasText: /tar\.zst|zst/ }).first().click();
    await page.getByRole("button", { name: /^Restore…/ }).click();
    await dialog(page).getByTestId("backup-summary").waitFor({ timeout: 20_000 });
    await dialog(page).getByRole("radio", { name: "New guest" }).click();
    await page.waitForTimeout(800);
    await page.screenshot({ path: join(OUT, `${full}.png`) });
    console.log(`shot ${full}`);
  } catch (e) {
    problems.push(`${full}: ${String(e.message).split("\n").slice(0, 6).join(" / ")}`);
    await page.screenshot({ path: join(OUT, `FAIL-${full}.png`) }).catch(() => {});
  } finally {
    await context.close();
  }
}

async function screenshots() {
  for (const sc of SCENES) await shoot(DARK, sc);
  for (const sc of SCENES.filter((s) => ["ct9000-replace", "ct9000-new"].includes(s.name))) await shoot(LIGHT, sc);
  await shootStorage(DARK);
}

// ---------------------------------------------------------------------------------------
// Live exercise on CT 9000 through the real UI
// ---------------------------------------------------------------------------------------
async function exercise() {
  const state = { mutations: [], sent: [], live: true, created: undefined, mayDeleteNew: false };
  const { context, page } = await newPage(DARK, state);
  const results = [];
  const N = `nodes/${NODE}`;
  const headers = { "x-requested-with": "pocketpve", "x-pocketpve-host": HOST };
  const api = (path) =>
    page.evaluate(async ([p, h]) => {
      const r = await fetch(`/api/pve/${p}`, { headers: h });
      const j = await r.json();
      return r.ok ? j : { __error: r.status, message: j.message };
    }, [path, headers]);
  const write = (method, path) =>
    page.evaluate(async ([m, p, h]) => {
      const r = await fetch(`/api/pve/${p}`, { method: m, headers: { ...h, "content-type": "application/json" }, body: m === "DELETE" ? undefined : "{}" });
      const j = await r.json();
      if (!r.ok) throw new Error(`${m} ${p}: ${r.status} ${j.message}`);
      return j;
    }, [method, path, headers]);
  const shot = (n) => page.screenshot({ path: join(OUT, `exercise-${n}.png`) });
  const until = async (what, fn, timeout = 120_000) => {
    const t0 = Date.now();
    for (;;) {
      const v = await fn().catch(() => undefined);
      if (v) return v;
      if (Date.now() - t0 > timeout) throw new Error(`timed out waiting for: ${what}`);
      await page.waitForTimeout(1000);
    }
  };
  const waitTask = async (upid, timeout = 300_000) => {
    const st = await until(`task ${upid}`, async () => {
      const s = await api(`${N}/tasks/${encodeURIComponent(upid)}/status`);
      return s.status === "stopped" ? s : undefined;
    }, timeout);
    // Same rule as runTask: OK and WARNINGS are success.
    if (st.exitstatus !== "OK" && !/^WARNINGS/i.test(st.exitstatus)) throw new Error(`task ${upid} ended with ${st.exitstatus}`);
    return st.exitstatus;
  };
  const pill = async (label, timeout = 300_000) => {
    const done = page.locator(`a[aria-label^="${label}: done"]`);
    const failed = page.locator(`a[aria-label^="${label}: failed"]`);
    const running = page.locator(`a[aria-label^="${label}: running"]`);
    const sawRunning = await running.first().waitFor({ timeout: 10_000 }).then(() => true, () => false);
    const upid = sawRunning ? await running.first().getAttribute("href") : undefined;
    await done.or(failed).first().waitFor({ timeout });
    if (await failed.count()) throw new Error(`task pill failed: ${await failed.first().getAttribute("aria-label")}`);
    return `${sawRunning ? "pill running -> done" : "pill done"}${upid ? ` (${decodeURIComponent(upid).replace(/^\/tasks\//, "").split(":").slice(5, 7).join(":")})` : ""}`;
  };
  /** CT 9000 must still be the throwaway container before every mutation. */
  const guard = async () => {
    const c = await api(`${N}/lxc/${CT}/config`);
    if (c.hostname !== "pocketpve-test") throw new Error(`CT ${CT} is not the throwaway container (hostname ${c.hostname}); refusing`);
    return c;
  };
  const notLocked = async () => until(`CT ${CT} unlocked`, async () => !(await api(`${N}/lxc/${CT}/config`)).lock, 300_000);
  const step = async (name, fn) => {
    try {
      const detail = await fn();
      results.push({ name, ok: true, detail });
      console.log(`  ok   ${name}${detail ? `: ${detail}` : ""}`);
      return true;
    } catch (e) {
      results.push({ name, ok: false, detail: String(e.message).split("\n")[0] });
      console.log(`  FAIL ${name}: ${String(e.message).split("\n")[0]}`);
      await shot(`FAIL-${name.replace(/\W+/g, "-")}`).catch(() => {});
      return false;
    }
  };

  await login(page);
  const before = await guard();
  const beforeStatus = (await api(`${N}/lxc/${CT}/status/current`)).status;
  const rootStorage = String(before.rootfs).split(":")[0];
  const free = await api(`${N}/lxc/${NEW_CT}/status/current`);
  if (!free.__error) throw new Error(`CT ${NEW_CT} already exists; refusing`);
  const listBackups = async () => (await api(`${N}/storage/${BACKUP_STORAGE}/content?content=backup&vmid=${CT}`)).map((b) => b.volid);
  const existingBackups = await listBackups();
  console.log(`exercise on host ${HOST}: CT ${CT} (${before.hostname}, ${beforeStatus}, rootfs on ${rootStorage}), ${existingBackups.length} older backup(s) left alone`);

  // 1. Back it up (snapshot mode), from the Backups tab.
  const ok1 = await step("back up CT 9000 (snapshot)", async () => {
    await guard();
    await notLocked();
    await page.goto(`${BASE}/guests/lxc/${CT}?tab=backups`);
    await settle(page);
    await page.getByRole("button", { name: "Back up now" }).click();
    await dialog(page).getByLabel("Storage").selectOption(BACKUP_STORAGE);
    if ((await dialog(page).getByRole("radio", { name: /^Snapshot/ }).getAttribute("aria-checked")) !== "true") throw new Error("snapshot mode is not the default");
    await dialog(page).getByRole("button", { name: `Back up CT ${CT}` }).click();
    const p = await pill("Back up pocketpve-test");
    const now = await listBackups();
    const fresh = now.filter((v) => !existingBackups.includes(v));
    if (fresh.length !== 1) throw new Error(`expected exactly one new backup, found ${fresh.length}`);
    state.created = fresh[0];
    return `${p}, ${state.created}`;
  });
  if (!ok1) return finish();

  // 2. Restore as a NEW VMID from the storage screen, then delete it.
  await step("restore as CT 9001 from the storage screen", async () => {
    await page.goto(`${BASE}/storage/${BACKUP_STORAGE}`);
    await settle(page, 1500);
    const file = state.created.slice(state.created.lastIndexOf("/") + 1);
    await page.getByRole("searchbox").or(page.getByPlaceholder(/search|name/i)).first().fill(file);
    await settle(page, 600);
    const toggle = page.getByRole("button", { expanded: false }).filter({ hasText: /pocketpve-test/ }).first();
    if (await toggle.count()) await toggle.click();
    await page.getByRole("button").filter({ hasText: /tar\.zst/ }).first().click();
    const sheet = page.getByRole("dialog").last();
    const vol = await sheet.locator(".select-all").first().textContent();
    if (vol?.trim() !== state.created) throw new Error(`opened ${vol}, not ${state.created}`);
    await page.getByRole("button", { name: /^Restore…/ }).click();
    const d = dialog(page);
    await d.getByTestId("backup-summary").waitFor({ timeout: 20_000 });
    const summary = await d.getByTestId("backup-summary").innerText();
    await d.getByRole("radio", { name: "New guest" }).click();
    await d.getByLabel("New VMID").fill(String(NEW_CT));
    await d.getByLabel(/Hostname/).fill(NEW_NAME);
    await d.getByLabel("Target storage").selectOption(RESTORE_STORAGE);
    const uniq = d.getByRole("switch", { name: /Unique/ });
    if ((await uniq.getAttribute("aria-checked")) !== "true") await uniq.click();
    await shot("1-restore-new");
    await d.getByRole("button", { name: `Restore as CT ${NEW_CT}` }).click();
    const p = await pill(`Restore CT ${NEW_CT}`);
    const c = await api(`${N}/lxc/${NEW_CT}/config`);
    if (c.hostname !== NEW_NAME) throw new Error(`CT ${NEW_CT} hostname is ${c.hostname}`);
    if (!String(c.rootfs).startsWith(`${RESTORE_STORAGE}:vm-${NEW_CT}-`)) throw new Error(`CT ${NEW_CT} rootfs is ${c.rootfs}`);
    return `${p}; summary "${summary.replace(/\s+/g, " ").trim()}"; CT ${NEW_CT} hostname ${c.hostname}, rootfs ${c.rootfs}`;
  });

  await step("delete CT 9001", async () => {
    const c = await api(`${N}/lxc/${NEW_CT}/config`);
    if (c.__error) return "not there";
    if (c.hostname !== NEW_NAME) throw new Error(`CT ${NEW_CT} hostname is ${c.hostname}; not deleting`);
    state.mayDeleteNew = true;
    const upid = await write("DELETE", `${N}/lxc/${NEW_CT}?purge=1&destroy-unreferenced-disks=1`);
    state.mayDeleteNew = false;
    const st = await waitTask(upid.data ?? upid);
    const gone = (await api(`${N}/lxc/${NEW_CT}/status/current`)).__error;
    if (!gone) throw new Error(`CT ${NEW_CT} still exists`);
    return `destroy task ${st}, CT ${NEW_CT} gone`;
  });

  // 3. Restore over CT 9000 from its Backups tab: running first, shut down in the flow,
  //    restore with "start after restore".
  await step("start CT 9000 so the flow has to stop it", async () => {
    await guard();
    await notLocked();
    if ((await api(`${N}/lxc/${CT}/status/current`)).status === "running") return "already running";
    const upid = await write("POST", `${N}/lxc/${CT}/status/start`);
    await waitTask(upid.data ?? upid, 60_000);
    return "running";
  });

  await step("restore over CT 9000 from the Backups tab", async () => {
    await guard();
    await notLocked();
    await openRestore(page, `/guests/lxc/${CT}?tab=backups`, state.created);
    const d = dialog(page);
    if ((await d.getByRole("radio", { name: `Replace CT ${CT}` }).getAttribute("aria-checked")) !== "true") throw new Error("replace is not the default mode");
    const replace = d.getByRole("button", { name: `Replace CT ${CT}…` });
    await until("guest shows running", async () => (await d.getByRole("button", { name: `Shut down CT ${CT}` }).count()) > 0, 30_000);
    if (!(await replace.isDisabled())) throw new Error("replace must be disabled while the CT runs");
    if ((await d.getByLabel("Target storage").inputValue()) !== rootStorage) throw new Error(`target storage is not the current rootfs storage ${rootStorage}`);
    await shot("2-replace-running");
    await d.getByRole("button", { name: `Shut down CT ${CT}` }).click();
    await until("replace enabled after shutdown", async () => !(await replace.isDisabled()), 90_000);
    await d.getByRole("switch", { name: /Start after restore/ }).click();
    await shot("3-replace-stopped");
    await replace.click();
    const confirm = page.getByRole("button", { name: `Restore CT ${CT}` });
    if (!(await confirm.isDisabled())) throw new Error("confirm must be locked until the name is typed");
    await dialog(page).getByRole("textbox").fill("pocketpve-test");
    await shot("4-replace-confirm");
    await guard();
    await confirm.click();
    const p = await pill("Restore pocketpve-test");
    const c = await guard();
    const st = await until("running after restore", async () => ((await api(`${N}/lxc/${CT}/status/current`)).status === "running" ? "running" : undefined), 60_000);
    if (!String(c.rootfs).startsWith(`${rootStorage}:`)) throw new Error(`rootfs moved to ${c.rootfs}`);
    await shot("5-replaced");
    return `${p}; status ${st}; rootfs ${c.rootfs}`;
  });

  return finish();

  async function finish() {
    // 4. Clean up the backup this run created (and only it); put CT 9000 back as it was.
    await step("clean up", async () => {
      const notes = [];
      if (state.created) {
        const upid = await write("DELETE", `${N}/storage/${BACKUP_STORAGE}/content/${state.created}`);
        if (typeof (upid.data ?? upid) === "string" && String(upid.data ?? upid).startsWith("UPID:")) await waitTask(upid.data ?? upid, 60_000);
        const left = await listBackups();
        if (left.includes(state.created)) throw new Error("backup still listed");
        notes.push(`deleted ${state.created}; ${left.length} older backup(s) untouched`);
      }
      const status = (await api(`${N}/lxc/${CT}/status/current`)).status;
      if (beforeStatus === "stopped" && status === "running") {
        await notLocked();
        const upid = await write("POST", `${N}/lxc/${CT}/status/shutdown`);
        await waitTask(upid.data ?? upid, 90_000);
        notes.push("CT 9000 shut down again, as it was before");
      } else notes.push(`CT 9000 ${status}`);
      if (!(await api(`${N}/lxc/${NEW_CT}/status/current`)).__error) notes.push(`WARNING: CT ${NEW_CT} still exists`);
      return notes.join("; ");
    });
    await context.close();
    console.log(`\nSent: ${state.sent.length}, blocked: ${state.mutations.length}`);
    for (const m of state.mutations) console.log(`  blocked ${m}`);
    const failed = results.filter((r) => !r.ok);
    console.log(failed.length ? `\n${failed.length} step(s) failed` : "\nall steps passed");
    return failed.length;
  }
}

let failed = 0;
if (EXERCISE) failed = await exercise();
else await screenshots();
await browser.close();
if (problems.length) {
  console.log("\nProblems:");
  for (const p of problems) console.log(`  ${p}`);
}
process.exit(failed || problems.length ? 1 : 0);
