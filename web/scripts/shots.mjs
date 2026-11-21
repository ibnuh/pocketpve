// Screenshot every route for visual review.
//
//   pnpm dev:web                                   (vite on :5173, in another terminal)
//   node web/scripts/shots.mjs --mock              (fixtures, no server needed)
//   node --env-file=.env web/scripts/shots.mjs     (live server on :8600, read-only)
//
// Options: --base=http://localhost:5173  --only=<substring of shot name>  --out=shots
//
// SAFETY: every non-GET request to /api/pve/ is answered here and never reaches the
// network, in live mode too. Power actions get a fake UPID whose status is mocked, so
// confirm sheets and the task pill can be exercised without touching a guest.
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import * as fx from "./fixtures.mjs";

const arg = (name, fallback) => {
  const hit = process.argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return fallback;
  return hit.includes("=") ? hit.slice(hit.indexOf("=") + 1) : true;
};
const MOCK = !!arg("mock", false);
const BASE = arg("base", "http://localhost:5173");
const ONLY = arg("only", "");
const OUT = arg("out", "shots");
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
  `UPID:${fx.NODE}:${FAKE_PID}:00ABCDEF:${Math.floor(Date.now() / 1000).toString(16).toUpperCase()}:${type}:${id}:root@pam!pocketpve:`;
const json = (route, body, status = 200) =>
  route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

/** state: per-page knobs the scenarios flip. */
async function install(page, state) {
  await page.route("**/api/**", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname.replace(/^\/api\//, "");
    const method = req.method();

    if (state.offline && path !== "auth/me") return route.abort("connectionrefused");
    if (state.hang && path === "pve/cluster/resources") return; // never answers: loading state
    if (state.override) {
      const res = state.override(path, method);
      if (res) return json(route, res.body, res.status ?? 200);
    }

    // --- the rail: no mutation ever leaves the browser ---------------------------------
    if (path.startsWith("pve/") && method !== "GET") {
      state.mutations.push(`${method} ${path}`);
      const m = /nodes\/[^/]+\/(qemu|lxc)\/(\d+)\/status\/(\w+)/.exec(path);
      const type = m ? `${m[1] === "qemu" ? "qm" : "vz"}${m[3]}` : "task";
      return json(route, fakeUpid(type, m?.[2] ?? ""));
    }
    if (path.includes(`${encodeURIComponent(`:${FAKE_PID}:`)}`) || path.includes(`:${FAKE_PID}:`)) {
      if (path.endsWith("/status")) {
        state.polls++;
        if (state.taskResult === "running" || state.polls < 2) return json(route, { status: "running" });
        return json(route, { status: "stopped", exitstatus: state.taskResult === "fail" ? "command 'lxc-stop -n 112 --kill' failed: exit code 1" : "OK" });
      }
      return json(route, []);
    }
    if (method !== "GET" && !path.startsWith("auth/")) return json(route, { message: "blocked by shots.mjs" }, 403);

    if (!MOCK) return route.fallback();

    // --- mock backend -------------------------------------------------------------------
    if (path === "auth/me") return json(route, state.authed ? { ...fx.me, ...state.me } : { authenticated: false });
    if (path === "auth/login") {
      state.authed = true;
      return json(route, { ok: true });
    }
    if (path === "auth/logout") return json(route, { ok: true });
    if (path === "pve/cluster/resources") return json(route, fx.resources(state.guests ?? fx.guests));
    if (path === `pve/nodes/${fx.NODE}/status`) return json(route, fx.nodeStatus);
    if (path === `pve/nodes/${fx.NODE}/rrddata`) return json(route, fx.rrd());
    if (path === "pve/cluster/tasks") return json(route, fx.tasks());
    if (/^pve\/nodes\/[^/]+\/tasks\/[^/]+\/status$/.test(path)) return json(route, { status: "stopped", exitstatus: "OK" });
    if (path === "host/sensors") return json(route, fx.sensors);
    return json(route, { message: `no mock for ${path}` }, 404);
  });
}

async function settle(page, ms = 500) {
  await page.waitForLoadState("networkidle").catch(() => {});
  await page.waitForTimeout(ms);
}

async function liveLogin(page) {
  const pw = process.env.APP_PASSWORD;
  if (!pw) throw new Error("APP_PASSWORD missing: run with node --env-file=.env, or use --mock");
  await page.goto(`${BASE}/`);
  const field = page.locator("#password");
  const nav = page.getByRole("navigation", { name: "Main" });
  await field.or(nav).first().waitFor({ timeout: 15_000 });
  if (await field.isVisible()) {
    await field.fill(pw);
    // exact: "Sign in with a passkey" also matches a substring "Sign in".
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
  }
  await page.getByRole("navigation", { name: "Main" }).waitFor({ timeout: 10_000 });
}

const moreButton = (page, nth = 0) => page.getByRole("button", { name: /^Actions for / }).nth(nth);

/** name, path, optional setup(state) before load, optional act(page, state) after load. */
const SCENARIOS = [
  { name: "login", path: "/", setup: (s) => (s.override = (p) => (p === "auth/me" ? { body: { authenticated: false } } : null)) },
  {
    name: "login-wrong",
    path: "/",
    setup: (s) =>
      (s.override = (p) =>
        p === "auth/me" ? { body: { authenticated: false } } : p === "auth/login" ? { status: 401, body: { message: "invalid password" } } : null),
    act: async (page) => {
      await page.locator("#password").fill("not-the-password");
      await page.getByRole("button", { name: "Show password" }).click();
      await page.getByRole("button", { name: "Sign in", exact: true }).click();
    },
  },
  {
    name: "login-429",
    path: "/",
    setup: (s) =>
      (s.override = (p) =>
        p === "auth/me" ? { body: { authenticated: false } } : p === "auth/login" ? { status: 429, body: { message: "too many attempts" } } : null),
    act: async (page) => {
      await page.locator("#password").fill("not-the-password");
      await page.getByRole("button", { name: "Sign in", exact: true }).click();
    },
  },
  { name: "home", path: "/" },
  { name: "home-bottom", path: "/", act: (page) => page.evaluate(() => window.scrollTo(0, document.body.scrollHeight)) },
  { name: "guests", path: "/guests" },
  { name: "guests-search", path: "/guests?q=10.20.0.11&sort=cpu" },
  { name: "guests-stopped", path: "/guests?f=stopped" },
  { name: "guests-empty", path: "/guests?q=zzzz-no-such-guest" },
  { name: "guests-sheet", path: "/guests?sort=cpu", act: (page) => moreButton(page, 0).click() },
  {
    name: "guests-sheet-protected",
    path: "/guests?q=103",
    mockOnly: true,
    act: (page) => moreButton(page, 0).click(),
  },
  {
    name: "guests-confirm-stop",
    path: "/guests?sort=cpu",
    act: async (page) => {
      await moreButton(page, 0).click();
      await page.getByRole("dialog").getByRole("button", { name: /^Stop/ }).click();
    },
  },
  {
    name: "task-running",
    path: "/guests?sort=cpu",
    setup: (s) => (s.taskResult = "running"),
    act: async (page) => {
      await moreButton(page, 0).click();
      await page.getByRole("dialog").getByRole("button", { name: /^Stop/ }).click();
      await page.getByRole("button", { name: /^Stop (CT|VM) \d+$/ }).click();
      await page.waitForTimeout(900);
    },
  },
  {
    name: "task-ok",
    path: "/guests?sort=cpu",
    setup: (s) => (s.taskResult = "ok"),
    act: async (page) => {
      await moreButton(page, 0).click();
      await page.getByRole("dialog").getByRole("button", { name: /^Shutdown/ }).click();
      await page.waitForTimeout(2600);
    },
  },
  {
    name: "task-failed",
    path: "/guests?sort=cpu",
    setup: (s) => (s.taskResult = "fail"),
    act: async (page) => {
      await moreButton(page, 0).click();
      await page.getByRole("dialog").getByRole("button", { name: /^Stop/ }).click();
      await page.getByRole("button", { name: /^Stop (CT|VM) \d+$/ }).click();
      await page.waitForTimeout(2600);
    },
  },
  { name: "guests-readonly-sheet", path: "/guests", mockOnly: true, setup: (s) => (s.me = { readOnly: true }), act: (page) => moreButton(page, 2).click() },
  { name: "guests-300", path: "/guests", mockOnly: true, setup: (s) => (s.guests = fx.manyGuests(300)) },
  { name: "guests-loading", path: "/guests", setup: (s) => (s.hang = true), wait: 1200 },
  {
    name: "guests-error",
    path: "/guests",
    setup: (s) => (s.override = (p) => (p === "pve/cluster/resources" ? { status: 502, body: { message: "Proxmox is unreachable: connect ETIMEDOUT 10.20.0.2:8006" } } : null)),
    wait: 2500,
  },
  {
    name: "home-unreachable",
    path: "/",
    act: async (page, s) => {
      s.offline = true;
      await page.waitForTimeout(9000);
    },
  },
  { name: "guest-detail", path: "/guests/lxc/112", livePath: null },
  { name: "storage", path: "/storage" },
  { name: "storage-detail", path: "/storage/local-lvm" },
  { name: "tasks", path: "/tasks" },
  { name: "task-detail", path: null, mockPath: () => `/tasks/${encodeURIComponent(fx.tasks()[2].upid)}` },
  { name: "node", path: "/node", wait: 1200 },
  { name: "console", path: "/console/lxc/112" },
  { name: "settings", path: "/settings" },
  { name: "not-found", path: "/nope" },
];

const VIEWS = [
  { suffix: "dark", theme: "dark", viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, mobile: true },
  { suffix: "light", theme: "light", viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, mobile: true },
];
const DESKTOP = { suffix: "desktop-dark", theme: "dark", viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1, mobile: false };

const browser = await chromium.launch({ executablePath: chromePath() });
const problems = [];
let storage; // live session cookie, reused across contexts
let logins = 0;

async function shoot(view, sc) {
  const name = `${sc.name}-${view.suffix}`;
  if (ONLY && !name.includes(ONLY)) return;
  if (!MOCK && sc.mockOnly) return;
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
  if (!MOCK) {
    // The dev server restarts on file changes and may forget the session: sign in again
    // (bounded, so a wrong password can never run into the server's lockout).
    const me = await context.request.get(`${BASE}/api/auth/me`).then((r) => r.json()).catch(() => ({}));
    if (!me.authenticated) {
      if (++logins > 4) throw new Error("session keeps getting lost; giving up");
      await install(page, { authed: true, mutations: [], polls: 0 });
      await liveLogin(page);
      storage = await context.storageState();
      await page.unrouteAll();
    }
  }
  const state = { authed: true, mutations: [], polls: 0, taskResult: "ok" };
  page.on("pageerror", (e) => problems.push(`${name}: pageerror ${e.message}`));
  page.on("console", (m) => {
    // --mock has no server behind the ws proxy, so a console's websocket always fails there.
    const noise = MOCK && /WebSocket connection to .* failed/.test(m.text());
    if (m.type() === "error" && !noise && !/Failed to load resource|net::ERR/.test(m.text())) problems.push(`${name}: console ${m.text()}`);
  });
  sc.setup?.(state);
  await install(page, state);

  let path = sc.path;
  if (path === null) {
    if (MOCK) path = sc.mockPath();
    else {
      // live: take the newest task from the API (GET only)
      await page.goto(`${BASE}/tasks`);
      await settle(page);
      path = await page.evaluate(async () => {
        const list = await (await fetch("/api/pve/cluster/tasks")).json();
        return list[0] ? `/tasks/${encodeURIComponent(list[0].upid)}` : "/tasks";
      });
    }
  }
  if (!MOCK && sc.name === "guest-detail") {
    await page.goto(`${BASE}/guests`);
    await settle(page);
    path = await page.evaluate(async () => {
      const list = await (await fetch("/api/pve/cluster/resources")).json();
      const hit = list.find((r) => (r.type === "lxc" || r.type === "qemu") && r.status === "running");
      return hit ? `/guests/${hit.type}/${hit.vmid}` : "/guests";
    });
  }
  await page.goto(`${BASE}${path}`);
  if (state.hang) await page.waitForTimeout(sc.wait ?? 1200);
  else await settle(page, sc.wait ?? 500);
  if (sc.act) {
    await sc.act(page, state);
    await page.waitForTimeout(450);
  }
  // Layout guard: nothing may scroll sideways.
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  if (overflow > 0) problems.push(`${name}: horizontal overflow of ${overflow}px`);
  await page.screenshot({ path: join(OUT, `${name}.png`) });
  if (state.mutations.length) console.log(`  ${name}: intercepted (never sent) ${state.mutations.join(", ")}`);
  console.log(`shot ${name}`);
  await context.close();
}

try {
  if (!MOCK) {
    const context = await browser.newContext();
    const page = await context.newPage();
    await install(page, { authed: true, mutations: [], polls: 0 });
    await liveLogin(page);
    storage = await context.storageState();
    await context.close();
  }
  for (const view of VIEWS) for (const sc of SCENARIOS) await shoot(view, sc).catch((e) => problems.push(`${sc.name}-${view.suffix}: ${e.message.split("\n")[0]}`));
  for (const sc of SCENARIOS.filter((s) => ["home", "guests", "guests-sheet", "settings", "node"].includes(s.name)))
    await shoot(DESKTOP, sc).catch((e) => problems.push(`${sc.name}-desktop: ${e.message.split("\n")[0]}`));
} finally {
  await browser.close();
}
if (problems.length) {
  console.log("\nPROBLEMS");
  for (const p of problems) console.log(` - ${p}`);
  process.exitCode = 1;
} else console.log("\nno console errors, no horizontal overflow");
