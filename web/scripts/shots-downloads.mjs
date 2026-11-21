// Screenshots (and an optional live run) of downloads onto a storage: ISO from a URL and
// container templates.
//
//   node --env-file=.env web/scripts/shots-downloads.mjs              screenshots into shots/downloads/
//   node --env-file=.env web/scripts/shots-downloads.mjs --exercise   drive the real UI on host proxmox
//
// Options: --base=http://localhost:5173  --out=shots/downloads
//
// SAFETY
// - Everything runs on host `proxmox` (pinned in localStorage; every mutation must carry
//   X-PocketPVE-Host: proxmox), storage `local` only. No guest is touched.
// - Screenshot mode: every non-GET request to /api/pve/ is answered here (a fake UPID whose
//   status and log are mocked) and never reaches the network.
// - --exercise mode: fail-closed allow-list. Only these pass, everything else is answered
//   403 locally:
//     POST nodes/proxmox/storage/local/download-url   the Alpine virt ISO preset, content iso
//     POST nodes/proxmox/aplinfo                       storage local, an alpine-*-default template
//     DELETE exactly the two volumes this run created (and only after they were created)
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
const OUT = arg("out", "shots/downloads");
const EXERCISE = !!arg("exercise", false);
const HOST = "proxmox";
const NODE = "proxmox";
const STORAGE = "local";
const ISO_URL = "https://dl-cdn.alpinelinux.org/alpine/v3.24/releases/x86_64/alpine-virt-3.24.4-x86_64.iso";
const ISO_NAME = "alpine-virt-3.24.4-x86_64.iso";
const ISO_VOLID = `${STORAGE}:iso/${ISO_NAME}`;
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
const fakeUpid = (id) =>
  `UPID:${NODE}:${FAKE_PID}:00ABCDEF:${Math.floor(Date.now() / 1000).toString(16).toUpperCase()}:download:${id}:root@pam!pocketpve:`;
const json = (route, body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
const fail = (route, message, status) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify({ message }) });

function allowedLive(state, method, path, body, host) {
  if (host !== HOST) return false;
  const N = `pve/nodes/${NODE}`;
  if (method === "POST" && path === `${N}/storage/${STORAGE}/download-url`)
    return body?.url === ISO_URL && body?.filename === ISO_NAME && body?.content === "iso" && !state.isoDone;
  if (method === "POST" && path === `${N}/aplinfo`) {
    const ok = body?.storage === STORAGE && /^alpine-[\d.]+-default_\d+_amd64\.tar\.xz$/.test(String(body?.template)) && !state.template;
    if (ok) state.template = body.template;
    return ok;
  }
  if (method === "DELETE" && path === `${N}/storage/${STORAGE}/content/${ISO_VOLID}`) return state.isoDone === true;
  if (method === "DELETE" && state.template && path === `${N}/storage/${STORAGE}/content/${STORAGE}:vztmpl/${state.template}`)
    return state.templateDone === true;
  return false;
}

async function install(page, state) {
  await page.route("**/api/**", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const path = decodeURIComponent(url.pathname.replace(/^\/api\//, ""));
    const method = req.method();
    if (state.override && method === "GET") {
      const res = state.override(path, url);
      if (res) return res.status && res.status >= 400 ? fail(route, res.body, res.status) : json(route, res.body);
    }
    if (path.includes(`:${FAKE_PID}:`)) {
      if (path.endsWith("/status")) return json(route, state.taskRunning ? { status: "running" } : { status: "stopped", exitstatus: "OK" });
      if (path.endsWith("/log"))
        return json(route, [
          { n: 1, t: `downloading ${ISO_URL}` },
          { n: 2, t: "     0K ........ ........ ........ ........ 47% 22.2M 2s" },
        ]);
      return json(route, []);
    }
    if (state.refuse && path.startsWith("pve/") && method !== "GET")
      return fail(route, "Permission check failed (/storage/local, Datastore.AllocateTemplate)", 403);
    if (path.startsWith("pve/") && method !== "GET") {
      let body;
      try {
        body = req.postDataJSON();
      } catch {
        body = undefined;
      }
      const host = (await req.allHeaders())["x-pocketpve-host"];
      const line = `${method} ${path} ${JSON.stringify(body ?? {})}`;
      if (state.live && allowedLive(state, method, path, body, host)) {
        console.log(`  -> ${line}`);
        return route.fallback();
      }
      state.mutations.push(line);
      if (state.live) {
        console.log(`  BLOCKED ${line} (host ${host})`);
        return fail(route, "blocked by shots-downloads.mjs (not on the allow-list)", 403);
      }
      return json(route, fakeUpid(body?.filename ?? body?.template ?? "x"));
    }
    if (method !== "GET" && !path.startsWith("auth/")) return fail(route, "blocked by shots-downloads.mjs", 403);
    return route.fallback();
  });
}

async function settle(page, ms = 600) {
  await page.waitForLoadState("networkidle").catch(() => {});
  await page.waitForTimeout(ms);
}

const browser = await chromium.launch({ executablePath: chromePath() });
const problems = [];

async function newPage(view, state) {
  const context = await browser.newContext({
    viewport: view.viewport,
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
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
  page.on("console", (m) => m.type() === "error" && problems.push(`console ${m.text()}`));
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
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
  }
  await nav.waitFor({ timeout: 10_000 });
  const pinned = await page.evaluate(() => localStorage.getItem("pocketpve.host"));
  if (pinned !== HOST) throw new Error(`host is not pinned to ${HOST}`);
}

const dialog = (page) => page.getByRole("dialog").last();

// ---------------------------------------------------------------------------------------
// Screenshots (all mutations intercepted)
// ---------------------------------------------------------------------------------------
const VIEWS = [
  { suffix: "390", theme: "dark", viewport: { width: 390, height: 844 } },
  { suffix: "412", theme: "dark", viewport: { width: 412, height: 915 } },
  { suffix: "390-light", theme: "light", viewport: { width: 390, height: 844 } },
];

const SCENES = [
  { name: "storage-list", path: "/storage", full: true },
  { name: "storage-local", path: `/storage/${STORAGE}` },
  {
    name: "sheet-empty",
    path: `/storage/${STORAGE}`,
    act: async (page) => {
      await page.getByRole("button", { name: "Download from URL" }).click();
      await dialog(page).waitFor();
    },
  },
  {
    name: "sheet-alpine",
    path: "/storage/library/iso",
    act: async (page) => {
      await page.getByRole("button", { name: /Alpine Linux virt/ }).click();
      await dialog(page).getByText(/67 MiB|70 MB|MiB/).first().waitFor({ timeout: 15_000 });
    },
  },
  {
    name: "sheet-bad-name",
    path: `/storage/${STORAGE}`,
    act: async (page) => {
      await page.getByRole("button", { name: "Download from URL" }).click();
      await dialog(page).getByLabel("URL").fill("https://example.com/files/My Image.zip");
      await page.waitForTimeout(1500);
      await dialog(page).getByLabel("File name").fill("dir/My Image.zip");
      await dialog(page).getByLabel("Checksum (optional)").fill("abc123");
    },
  },
  { name: "iso-page", path: "/storage/library/iso", full: true },
  { name: "templates", path: "/storage/library/templates?storage=local" },
  { name: "templates-search", path: "/storage/library/templates?storage=local&q=debian" },
  {
    name: "template-sheet",
    path: "/storage/library/templates?storage=local&q=alpine",
    act: async (page) => {
      await page.getByRole("button", { name: /alpine/i }).first().click();
      await dialog(page).waitFor();
    },
  },
  {
    name: "templates-empty",
    path: "/storage/library/templates",
    override: (p) => (p === `pve/nodes/${NODE}/aplinfo` ? { body: [] } : undefined),
  },
  {
    name: "no-privileges",
    path: `/storage/${STORAGE}`,
    override: (p, url) => (p === "pve/access/permissions" ? { body: { [url.searchParams.get("path")]: {} } } : undefined),
    act: async (page) => {
      await page.getByRole("button", { name: "Download from URL" }).click();
      await dialog(page).getByText(/lacks/).waitFor();
    },
  },
  {
    name: "pve-refused",
    path: "/storage/library/iso",
    refuse: true,
    act: async (page) => {
      await page.getByRole("button", { name: /Alpine Linux virt/ }).click();
      await dialog(page).getByText(/MiB/).first().waitFor({ timeout: 15_000 });
      await dialog(page).getByRole("button", { name: "Download", exact: true }).click();
      await dialog(page).getByText(/Proxmox refused/).waitFor();
    },
  },
  {
    name: "read-only",
    path: "/storage/library/iso",
    override: (p) => undefined,
    readOnly: true,
  },
  {
    name: "pill-progress",
    path: "/storage/library/iso",
    taskRunning: true,
    act: async (page) => {
      await page.getByRole("button", { name: /Alpine Linux virt/ }).click();
      await dialog(page).getByText(/MiB/).first().waitFor({ timeout: 15_000 });
      await dialog(page).getByRole("button", { name: "Download", exact: true }).click();
      await page.getByText("47%").waitFor({ timeout: 10_000 });
    },
  },
];

async function shoot(view, scene) {
  const state = { mutations: [], taskRunning: !!scene.taskRunning, override: scene.override, refuse: !!scene.refuse };
  const { context, page } = await newPage(view, state);
  if (scene.readOnly)
    await page.route("**/api/auth/me", async (route) => {
      const res = await route.fetch();
      const body = await res.json();
      await route.fulfill({ response: res, json: { ...body, readOnly: true } });
    });
  await login(page);
  await page.goto(`${BASE}${scene.path}`);
  await settle(page, 1200);
  if (scene.act) await scene.act(page);
  await settle(page, 700);
  await page.screenshot({ path: join(OUT, `${scene.name}-${view.suffix}.png`), fullPage: !!scene.full });
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  if (overflow) problems.push(`${scene.name}-${view.suffix}: horizontal overflow`);
  if (state.mutations.length) console.log(`  ${scene.name}: intercepted ${state.mutations.join(" | ")}`);
  await context.close();
}

// ---------------------------------------------------------------------------------------
// Live run
// ---------------------------------------------------------------------------------------
async function waitTask(page, label) {
  // The pill: running -> "Done" (or the exit status on failure).
  const pill = page.getByRole("link", { name: new RegExp(`^${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}: `) });
  await pill.first().waitFor({ timeout: 30_000 });
  const t0 = Date.now();
  let seen = "";
  while (Date.now() - t0 < 300_000) {
    const name = (await pill.first().getAttribute("aria-label").catch(() => "")) ?? "";
    const text = (await pill.first().innerText().catch(() => "")) ?? "";
    if (/%/.test(text) && !seen.includes(text)) seen += ` ${text.replace(/\s+/g, " ")}`;
    if (/: done\./.test(name)) return seen;
    if (/: failed/.test(name)) throw new Error(`${label} failed: ${name}`);
    await page.waitForTimeout(300);
  }
  throw new Error(`${label} did not finish`);
}

async function exercise() {
  const state = { mutations: [], live: true };
  const { context, page } = await newPage(VIEWS[0], state);
  await login(page);

  // 1. ISO from the Alpine preset.
  await page.goto(`${BASE}/storage/library/iso`);
  await settle(page, 1200);
  if (await page.getByRole("button", { name: new RegExp(ISO_NAME.replace(/\./g, "\\.")) }).count())
    throw new Error(`${ISO_NAME} is already on the storage: refusing to run`);
  await page.getByRole("button", { name: /Alpine Linux virt/ }).click();
  await dialog(page).getByText(/MiB/).first().waitFor({ timeout: 20_000 });
  const storageValue = await dialog(page).getByLabel("Storage").inputValue();
  if (storageValue !== STORAGE) await dialog(page).getByLabel("Storage").selectOption(STORAGE);
  await page.screenshot({ path: join(OUT, "live-iso-sheet.png") });
  await dialog(page).getByRole("button", { name: "Download", exact: true }).click();
  const progress = await waitTask(page, `Download ${ISO_NAME}`);
  state.isoDone = true;
  console.log(`ok - ISO downloaded (progress seen:${progress || " none, too fast"})`);
  await settle(page, 1500);
  const row = page.getByRole("button", { name: new RegExp(ISO_NAME.replace(/\./g, "\\.")) });
  await row.first().waitFor({ timeout: 20_000 });
  console.log("ok - ISO listed on the ISO images screen");
  await page.screenshot({ path: join(OUT, "live-iso-listed.png"), fullPage: true });
  await row.first().click();
  await dialog(page).getByRole("button", { name: /^Delete/ }).click();
  await dialog(page).getByRole("textbox").fill("delete");
  await dialog(page).getByRole("button", { name: "Delete", exact: true }).click();
  await page.waitForTimeout(3000);
  await settle(page, 1500);
  await page.reload();
  await settle(page, 1500);
  if (await row.count()) throw new Error("ISO still listed after delete");
  console.log("ok - ISO deleted");

  // 2. An Alpine container template.
  await page.goto(`${BASE}/storage/library/templates?storage=${STORAGE}&q=alpine`);
  await settle(page, 1500);
  const tpl = page.getByRole("button", { name: /alpine/i }).first();
  await tpl.click();
  const name = (await dialog(page).locator(".font-mono").first().innerText()).trim();
  console.log(`  template ${name}`);
  await page.screenshot({ path: join(OUT, "live-template-sheet.png") });
  await dialog(page).getByRole("button", { name: `Download to ${STORAGE}` }).click();
  await waitTask(page, `Download ${name}`);
  state.templateDone = true;
  await settle(page, 1500);
  await page.getByText(`on ${STORAGE}`).first().waitFor({ timeout: 20_000 });
  console.log("ok - template downloaded and marked as on the storage");
  await page.screenshot({ path: join(OUT, "live-template-present.png") });

  await page.goto(`${BASE}/storage/${STORAGE}?q=${encodeURIComponent(name)}`);
  await settle(page, 2000);
  await page.getByRole("button", { name: new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")) }).first().click();
  await dialog(page).getByRole("button", { name: /^Delete/ }).click();
  await dialog(page).getByRole("textbox").fill("delete");
  await dialog(page).getByRole("button", { name: "Delete", exact: true }).click();
  await page.waitForTimeout(4000);
  console.log("ok - template delete sent");
  if (state.mutations.length) console.log(`  blocked: ${state.mutations.join(" | ")}`);
  await context.close();
}

try {
  if (EXERCISE) await exercise();
  else if (arg("only", "")) await shoot(VIEWS[0], SCENES.find((s) => s.name === arg("only", "")));
  else for (const view of VIEWS) for (const sc of view.suffix === "390-light" ? SCENES.filter((s) => /sheet-alpine|templates$|iso-page/.test(s.name)) : SCENES) await shoot(view, sc);
} finally {
  await browser.close();
}
if (problems.length) {
  console.log("problems:");
  for (const p of problems) console.log(`  ${p}`);
}
