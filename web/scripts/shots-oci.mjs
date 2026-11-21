// Screenshots (and an optional live run) of the "OCI image" tab of the templates screen.
//
//   node --env-file=.env web/scripts/shots-oci.mjs              screenshots into shots/oci/
//   node --env-file=.env web/scripts/shots-oci.mjs --exercise   pull alpine on host proxmox, then delete it
//
// Options: --base=http://localhost:5173  --out=shots/oci
//
// SAFETY
// - Everything runs on host `proxmox` (pinned in localStorage; every mutation must carry
//   X-PocketPVE-Host: proxmox), storage `local` only. No guest is touched.
// - Screenshot mode: every non-GET request to /api/pve/ is answered here with a fake UPID and
//   never reaches the network.
// - --exercise mode: fail-closed allow-list. Only these pass, everything else is answered
//   403 locally:
//     POST nodes/proxmox/storage/local/oci-registry-pull  reference docker.io/library/alpine:latest, filename alpine_latest
//     DELETE nodes/proxmox/storage/local/content/local:vztmpl/alpine_latest.tar (only after the pull finished)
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
const OUT = arg("out", "shots/oci");
const EXERCISE = !!arg("exercise", false);
const HOST = "proxmox";
const NODE = "proxmox";
const STORAGE = "local";
const REFERENCE = "docker.io/library/alpine:latest";
const BASENAME = "alpine_latest";
const VOLID = `${STORAGE}:vztmpl/${BASENAME}.tar`;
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
  `UPID:${NODE}:${FAKE_PID}:00ABCDEF:${Math.floor(Date.now() / 1000).toString(16).toUpperCase()}:ociregistrypull:${id}:root@pam!pocketpve:`;
const json = (route, body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
const fail = (route, message, status) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify({ message }) });

function allowedLive(state, method, path, body, host) {
  if (host !== HOST) return false;
  const N = `pve/nodes/${NODE}/storage/${STORAGE}`;
  if (method === "POST" && path === `${N}/oci-registry-pull`) {
    const ok = body?.reference === REFERENCE && body?.filename === BASENAME && !state.pulled && !state.pullSent;
    if (ok) state.pullSent = true;
    return ok;
  }
  if (method === "DELETE" && path === `${N}/content/${VOLID}`) return state.pulled === true;
  return false;
}

const OCI_VOLUME = { content: "vztmpl", ctime: 1795154175, format: "tar", size: 3861504, volid: VOLID };

async function install(page, state) {
  await page.route("**/api/**", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const path = decodeURIComponent(url.pathname.replace(/^\/api\//, ""));
    const method = req.method();
    if (state.override && method === "GET") {
      const res = await state.override(path, url, route);
      if (res) return res.status && res.status >= 400 ? fail(route, res.body, res.status) : json(route, res.body);
    }
    if (path.includes(`:${FAKE_PID}:`)) {
      if (path.endsWith("/status")) return json(route, { status: "stopped", exitstatus: "OK" });
      if (path.endsWith("/log")) return json(route, [{ n: 1, t: "Getting image source signatures" }]);
      return json(route, []);
    }
    if (state.refuse && path.startsWith("pve/") && method !== "GET")
      return fail(route, "Permission check failed (/nodes/proxmox, Sys.AccessNetwork)", 403);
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
        return fail(route, "blocked by shots-oci.mjs (not on the allow-list)", 403);
      }
      return json(route, fakeUpid(`${body?.filename ?? "x"}.tar`));
    }
    if (method !== "GET" && !path.startsWith("auth/")) return fail(route, "blocked by shots-oci.mjs", 403);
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
  page.on("console", (m) => m.type() === "error" && !/403|Forbidden/.test(m.text()) && problems.push(`console ${m.text()}`));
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

const PATH = `/storage/library/templates?storage=${STORAGE}&tab=oci`;
const VIEWS = [
  { suffix: "390", theme: "dark", viewport: { width: 390, height: 844 } },
  { suffix: "412", theme: "dark", viewport: { width: 412, height: 915 } },
  { suffix: "390-light", theme: "light", viewport: { width: 390, height: 844 } },
];

/** Content listing of local with a pulled image added. */
const withOci = async (p, url, route) => {
  if (p !== `pve/nodes/${NODE}/storage/${STORAGE}/content` || !["vztmpl", null].includes(url.searchParams.get("content"))) return undefined;
  const res = await route.fetch();
  const body = await res.json();
  return { body: [OCI_VOLUME, { ...OCI_VOLUME, volid: `${STORAGE}:vztmpl/nginx_alpine.tar`, size: 21_495_808 }, ...body] };
};

const SCENES = [
  { name: "oci-tab", path: PATH, full: true },
  {
    name: "oci-alpine",
    path: PATH,
    override: withOci,
    act: async (page) => {
      await page.getByRole("button", { name: "Alpine", exact: true }).click();
    },
  },
  {
    name: "oci-short",
    path: PATH,
    act: async (page) => {
      await page.getByLabel("Image reference").fill("ghcr.io/owner/my-app:1.2");
    },
  },
  {
    name: "oci-bad-ref",
    path: PATH,
    act: async (page) => {
      await page.getByLabel("Image reference").fill("Alpine");
      await page.getByLabel("File name").fill("dir/x.tar");
    },
  },
  {
    name: "oci-no-tag",
    path: PATH,
    act: async (page) => {
      await page.getByLabel("Image reference").fill("ghcr.io/owner/image");
    },
  },
  {
    name: "oci-explainer",
    path: PATH,
    full: true,
    act: async (page) => {
      await page.getByText("How these containers differ").click();
    },
  },
  {
    name: "oci-no-privileges",
    path: PATH,
    override: (p, url) => (p === "pve/access/permissions" ? { body: { [url.searchParams.get("path")]: {} } } : undefined),
    act: async (page) => {
      await page.getByText(/lacks/).first().waitFor();
    },
  },
  {
    name: "oci-refused",
    path: PATH,
    refuse: true,
    act: async (page) => {
      await page.getByRole("button", { name: "nginx", exact: true }).click();
      await page.getByRole("button", { name: `Pull to ${STORAGE}` }).click();
      await page.getByText(/Proxmox refused/).waitFor();
    },
  },
  { name: "oci-read-only", path: PATH, readOnly: true },
  { name: "content-oci", path: `/storage/${STORAGE}?c=vztmpl`, override: withOci, full: true },
];

async function shoot(view, scene) {
  const state = { mutations: [], override: scene.override, refuse: !!scene.refuse };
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

async function waitTask(page, label) {
  const pill = page.getByRole("link", { name: new RegExp(`^${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}: `) });
  await pill.first().waitFor({ timeout: 30_000 });
  const t0 = Date.now();
  while (Date.now() - t0 < 300_000) {
    const name = (await pill.first().getAttribute("aria-label").catch(() => "")) ?? "";
    if (/: done\./.test(name)) return;
    if (/: failed/.test(name)) throw new Error(`${label} failed: ${name}`);
    await page.waitForTimeout(300);
  }
  throw new Error(`${label} did not finish`);
}

async function exercise() {
  const state = { mutations: [], live: true };
  const { context, page } = await newPage(VIEWS[0], state);
  await login(page);
  await page.goto(`${BASE}${PATH}`);
  await settle(page, 1500);
  const row = page.getByRole("button", { name: new RegExp(BASENAME) });
  if (await row.count()) throw new Error(`${BASENAME}.tar is already on ${STORAGE}: refusing to run`);
  await page.getByRole("button", { name: "Alpine", exact: true }).click();
  if ((await page.getByLabel("File name").inputValue()) !== BASENAME) throw new Error("unexpected default file name");
  await page.getByRole("button", { name: `Pull to ${STORAGE}` }).click();
  await waitTask(page, "Pull library/alpine:latest");
  state.pulled = true;
  console.log("ok - pulled");
  await settle(page, 1500);
  await row.first().waitFor({ timeout: 30_000 });
  console.log("ok - listed under OCI images");
  await page.screenshot({ path: join(OUT, "live-pulled.png"), fullPage: true });
  await page.goto(`${BASE}/storage/${STORAGE}?c=vztmpl`);
  await settle(page, 1500);
  await page.getByText(/OCI image ·/).first().waitFor({ timeout: 10_000 });
  console.log("ok - labelled OCI image in the storage content list");
  await page.screenshot({ path: join(OUT, "live-content.png") });
  await page.goto(`${BASE}${PATH}`);
  await settle(page, 1500);
  await row.first().click();
  const dialog = page.getByRole("dialog").last();
  await dialog.getByRole("button", { name: /^Delete/ }).click();
  await dialog.getByRole("textbox").fill("delete");
  await dialog.getByRole("button", { name: "Delete", exact: true }).click();
  await page.waitForTimeout(4000);
  await page.reload();
  await settle(page, 2000);
  if (await row.count()) throw new Error("still listed after delete");
  console.log("ok - deleted");
  if (state.mutations.length) console.log(`  blocked: ${state.mutations.join(" | ")}`);
  await context.close();
}

try {
  if (EXERCISE) await exercise();
  else if (arg("only", "")) await shoot(VIEWS[0], SCENES.find((s) => s.name === arg("only", "")));
  else for (const view of VIEWS) for (const sc of view.suffix === "390-light" ? SCENES.filter((s) => /oci-alpine|oci-explainer/.test(s.name)) : SCENES) await shoot(view, sc);
} finally {
  await browser.close();
}
if (problems.length) {
  console.log("problems:");
  for (const p of problems) console.log(`  ${p}`);
}
