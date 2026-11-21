// Screenshots of the Backups screens against the LIVE server (GET only), at phone widths.
//
//   node --env-file=.env web/scripts/shots-backups.mjs --base=http://localhost:5173 --out=shots/backups
//
// Options: --widths=390,412  --only=<substring of shot name>
//          --host=default        host id to shoot (from HOSTS_FILE; "default" without one)
//          --host-name=<name>    its name as the Home host switch shows it (default: --host)
//          --guest=<name>        a guest on that host whose coverage row to open
//          --job=<id>            an existing backup job to open and "edit" (never sent)
//          --storage=<id>        a storage to shoot with its disk and backups
//          --other-host=<id>     optional: a host without jobs, also shot
//
// SAFETY: every non-GET request to /api/pve/ is answered HERE and never reaches the network:
// creating, editing, running and deleting jobs, deleting backups and allowing backups on a
// storage get a fake result, and the script checks what would have been sent.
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
const OUT = arg("out", "shots/backups");
const ONLY = String(arg("only", "") || "");
const WIDTHS = String(arg("widths", "390,412")).split(",").map(Number);
const HOST = String(arg("host", "default"));
const HOST_NAME = String(arg("host-name", HOST));
const GUEST = String(arg("guest", "web"));
const JOB = String(arg("job", "daily"));
const STORAGE = String(arg("storage", "local"));
const OTHER = arg("other-host", "") ? String(arg("other-host", "")) : "";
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

const json = (route, body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
const fakeUpid = (node, type, id = "") => `UPID:${node}:0000FA4E:00ABCDEF:${Math.floor(Date.now() / 1000).toString(16).toUpperCase()}:${type}:${id}:root@pam!pocketpve:`;

const sent = [];
async function rail(page) {
  await page.route("**/api/**", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const path = decodeURIComponent(url.pathname.replace(/^\/api\//, ""));
    const method = req.method();
    if (method !== "GET" && !path.startsWith("auth/")) {
      sent.push({ method, path, body: req.postData() ?? "" });
      const node = /^pve\/nodes\/([^/]+)\//.exec(path)?.[1] ?? "pve";
      if (/\/vzdump$/.test(path)) return json(route, fakeUpid(node, "vzdump"));
      if (method === "DELETE" && path.includes("/content/")) return json(route, fakeUpid(node, "imgdel"));
      return json(route, null);
    }
    if (path.includes(":0000FA4E:")) return json(route, path.endsWith("/status") ? { status: "stopped", exitstatus: "OK" } : []);
    return route.fallback();
  });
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
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
  }
  await nav.waitFor({ timeout: 10_000 });
}

async function settle(page, ms = 700) {
  await page.waitForLoadState("networkidle").catch(() => {});
  await page.waitForTimeout(ms);
}

const problems = [];
async function shot(page, name, full = false) {
  if (ONLY && !name.includes(ONLY)) return;
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  if (overflow > 0) problems.push(`${name}: page scrolls sideways by ${overflow}px`);
  await page.screenshot({ path: join(OUT, `${name}.png`), fullPage: full });
  console.log(`  ${name}.png`);
}
const dialog = (page) => page.getByRole("dialog").last();
const scrollTo = (page, text) =>
  page.evaluate((t) => {
    const el = [...document.querySelectorAll("h2")].find((h) => h.textContent?.trim().toLowerCase() === t.toLowerCase());
    el?.scrollIntoView({ block: "start" });
    window.scrollBy(0, -110);
  }, text);

const browser = await chromium.launch({ executablePath: chromePath() });
try {
  for (const width of WIDTHS) {
    const ctx = await browser.newContext({ viewport: { width, height: 860 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, colorScheme: "dark" });
    const page = await ctx.newPage();
    await rail(page);
    await login(page);
    const w = `w${width}`;

    await page.goto(`${BASE}/backups?host=${HOST}`);
    await page.getByText("Needs attention").first().waitFor({ timeout: 30_000 });
    await settle(page);
    await shot(page, `${w}-coverage-top`);
    await shot(page, `${w}-coverage-full`, true);
    await scrollTo(page, "Guests");
    await settle(page, 300);
    await shot(page, `${w}-coverage-guests`);
    await page.getByText(GUEST, { exact: true }).first().click();
    await settle(page, 500);
    await shot(page, `${w}-guest-sheet`);
    await page.keyboard.press("Escape");
    await settle(page, 300);
    await scrollTo(page, "Orphaned backups");
    await shot(page, `${w}-orphans`);
    await page.getByText("Guest 129", { exact: true }).click();
    await settle(page, 500);
    await shot(page, `${w}-orphan-sheet`);
    await page.keyboard.press("Escape");
    await settle(page, 300);
    await scrollTo(page, "Backup storages");
    await shot(page, `${w}-storages`);

    // Allow backups on media2: mocked, check the body (whole list + backup + digest).
    await page.getByRole("button", { name: "Allow backups on media2" }).click();
    await settle(page, 400);
    await shot(page, `${w}-allow-confirm`);
    await dialog(page).getByRole("button", { name: "Allow backups" }).click();
    await settle(page, 800);
    const put = sent.findLast((s) => s.method === "PUT" && s.path === "pve/storage/media2");
    if (!put) problems.push("allow backups: no PUT storage/media2 was sent");
    else {
      const body = JSON.parse(put.body);
      const content = String(body.content).split(",");
      if (!content.includes("backup") || !content.includes("images") || !content.includes("rootdir") || !body.digest)
        problems.push(`allow backups: unexpected body ${put.body}`);
    }

    await page.goto(`${BASE}/backups?host=${HOST}&tab=runs`);
    await settle(page);
    await shot(page, `${w}-runs`);

    await page.goto(`${BASE}/backups?host=${HOST}&tab=jobs`);
    await page.getByText(JOB).first().waitFor({ timeout: 15_000 });
    await settle(page);
    await shot(page, `${w}-jobs`);
    await page.getByText("All guests", { exact: true }).first().click();
    await settle(page, 400);
    await shot(page, `${w}-job-menu`);
    await dialog(page).getByRole("button", { name: /^Edit/ }).click();
    await settle(page, 700);
    await shot(page, `${w}-job-edit`);
    // A schedule-only edit of the existing job: only `schedule` may be sent.
    await dialog(page).getByRole("button", { name: "Weekly Sun 03:00" }).click();
    await settle(page, 600);
    await shot(page, `${w}-job-edit-schedule`);
    await dialog(page).getByRole("button", { name: "Save" }).click();
    await settle(page, 600);
    const edit = sent.findLast((s) => s.method === "PUT" && s.path === `pve/cluster/backup/${JOB}`);
    if (!edit || edit.body !== JSON.stringify({ schedule: "sun 03:00" })) problems.push(`schedule edit sent ${edit?.body ?? "nothing"}`);

    // Run now: the job's guests with remove=0 (VM 103 is protected).
    await page.getByText("All guests", { exact: true }).first().click();
    await settle(page, 400);
    await dialog(page).getByRole("button", { name: /^Run now/ }).click();
    await settle(page, 500);
    await shot(page, `${w}-run-now`);
    await dialog(page).getByRole("button", { name: "Run now" }).click();
    await settle(page, 600);
    const run = sent.findLast((s) => s.method === "POST" && /vzdump$/.test(s.path));
    const rb = run ? JSON.parse(run.body) : null;
    if (!rb || rb.remove !== 0 || rb.mode !== "snapshot" || rb["prune-backups"] || !String(rb.vmid).split(",").includes("103"))
      problems.push(`run now sent ${run?.body ?? "nothing"}`);

    // New job: all guests includes 103, so snapshot and remove=0.
    await page.getByRole("button", { name: "New job" }).click();
    await settle(page, 700);
    await shot(page, `${w}-job-new`);
    await dialog(page).getByRole("button", { name: "Create job" }).click();
    await settle(page, 600);
    const create = sent.findLast((s) => s.method === "POST" && s.path === "pve/cluster/backup");
    const cb = create ? JSON.parse(create.body) : null;
    if (!cb || cb.mode !== "snapshot" || cb.remove !== "0" || cb["prune-backups"] || cb.all !== "1") problems.push(`create sent ${create?.body ?? "nothing"}`);

    await page.goto(`${BASE}/storage/${STORAGE}?host=${HOST}`);
    await settle(page, 1200);
    await shot(page, `${w}-storage-${STORAGE}`);
    await page.goto(`${BASE}/storage?host=${HOST}`);
    await settle(page);
    await scrollTo(page, "Backups");
    await shot(page, `${w}-storage-list`);
    await page.goto(`${BASE}/?host=${HOST}`);
    await settle(page, 1200);
    // The single-host Home (not "All hosts"), where the Backups row sits under Storage.
    const hostView = page.getByRole("radio", { name: HOST_NAME, exact: true }).or(page.getByRole("tab", { name: HOST_NAME, exact: true })).first();
    if (await hostView.isVisible().catch(() => false)) await hostView.click();
    await settle(page, 1200);
    await page.getByText("Backups", { exact: true }).first().scrollIntoViewIfNeeded().catch(() => {});
    await page.evaluate(() => window.scrollBy(0, 200));
    await shot(page, `${w}-home`);
    if (!(await page.getByText("Backups", { exact: true }).first().isVisible().catch(() => false))) problems.push("home: no Backups row");

    await page.goto(`${BASE}/settings`);
    await settle(page, 1000);
    const rule = page.getByText("Guest not backed up", { exact: true }).first();
    await rule.scrollIntoViewIfNeeded().catch(() => problems.push("settings: no backup rule"));
    await page.evaluate(() => window.scrollBy(0, -120));
    await shot(page, `${w}-settings-rules`);

    // A host without jobs and with unknown disks.
    if (OTHER) {
      await page.goto(`${BASE}/backups?host=${OTHER}`);
      await page.getByText("Needs attention").first().waitFor({ timeout: 30_000 });
      await settle(page);
      await shot(page, `${w}-other-host`);
      await page.goto(`${BASE}/backups?host=${OTHER}&tab=jobs`);
      await settle(page);
      await shot(page, `${w}-other-host-jobs`);
      await page.goto(`${BASE}/?host=${HOST}`);
      await settle(page, 600);
    }

    await ctx.close();
  }
} finally {
  await browser.close();
}
console.log(`\n${sent.length} writes answered locally:`);
for (const s of sent) console.log(`  ${s.method} ${s.path} ${s.body}`);
if (problems.length) {
  console.log("\nPROBLEMS:");
  for (const p of problems) console.log(`  - ${p}`);
  process.exitCode = 1;
} else console.log("\nNo problems found.");
