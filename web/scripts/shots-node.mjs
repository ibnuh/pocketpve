// Screenshots of the Node and Storage screens against the LIVE server (GET only).
//
//   node --env-file=.env web/scripts/shots-node.mjs
//
// Options: --base=http://localhost:5173  --only=<substring of shot name>  --out=shots/node
//          --views=dark,light,desktop   (default: all three)
//          --backup-storage=local       a storage with backups on your host
//          --search=web                 a term that matches some of those backups
//
// SAFETY: every non-GET request to /api/pve/ is answered HERE and never reaches the
// network: deletes, protect toggles, service restarts and node power get a fake result,
// so their sheets and the task pill can be exercised without touching the host. The one
// exception is opt-in: --apt-update-once lets a single `POST nodes/<node>/apt/update`
// (a harmless `apt-get update`) through in the "updates-refresh-real" scenario, which
// only runs with that flag. The node power confirm field is never filled in.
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
const ONLY = String(arg("only", "") || "");
const OUT = arg("out", "shots/node");
const VIEW_NAMES = String(arg("views", "dark,light,desktop")).split(",");
const REAL_APT = !!arg("apt-update-once", false);
const BACKUP_STORAGE = String(arg("backup-storage", "local"));
const SEARCH = String(arg("search", "web"));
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
const fakeUpid = (node, type, id = "") =>
  `UPID:${node}:${FAKE_PID}:00ABCDEF:${Math.floor(Date.now() / 1000).toString(16).toUpperCase()}:${type}:${id}:root@pam!pocketpve:`;
const json = (route, body, status = 200) =>
  route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

const allMutations = [];
let realAptLeft = REAL_APT ? 1 : 0;

/** The rail. Installed before the first navigation of every page. */
async function install(page, state) {
  await page.route("**/api/**", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const path = decodeURIComponent(url.pathname.replace(/^\/api\//, ""));
    const method = req.method();

    if (path.startsWith("pve/") && method !== "GET") {
      if (state.allowRealApt && realAptLeft > 0 && method === "POST" && /^pve\/nodes\/[^/]+\/apt\/update$/.test(path)) {
        realAptLeft--;
        console.log(`  REAL request sent (opt-in): ${method} ${path}`);
        return route.fallback();
      }
      const line = `${method} ${path}${req.postData() ? ` ${req.postData()}` : ""}`;
      state.mutations.push(line);
      allMutations.push(`${state.name}: ${line}`);
      const node = /^pve\/nodes\/([^/]+)\//.exec(path)?.[1] ?? "proxmox";
      if (method === "PUT") return json(route, null);
      const svc = /\/services\/([^/]+)\/(\w+)$/.exec(path);
      if (svc) return json(route, fakeUpid(node, `srv${svc[2]}`, svc[1]));
      if (/\/apt\/update$/.test(path)) return json(route, fakeUpid(node, "aptupdate"));
      if (method === "DELETE") return json(route, fakeUpid(node, "imgdel", "x"));
      if (/\/status$/.test(path)) return json(route, null);
      return json(route, fakeUpid(node, "task"));
    }
    if (path.includes(`:${FAKE_PID}:`)) {
      if (path.endsWith("/status")) {
        state.polls++;
        if (state.taskResult === "running" || state.polls < 2) return json(route, { status: "running" });
        return json(route, { status: "stopped", exitstatus: "OK" });
      }
      return json(route, []);
    }
    if (method !== "GET" && !path.startsWith("auth/")) return json(route, { message: "blocked by shots-node.mjs" }, 403);
    if (state.override) {
      const res = await state.override(path, route);
      if (res) return json(route, res.body, res.status ?? 200);
    }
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

const bottom = (page) => page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
const scrollTo = (page, text) =>
  page.evaluate((t) => {
    const el = [...document.querySelectorAll("h2")].find((h) => h.textContent?.trim().toLowerCase() === t.toLowerCase());
    el?.scrollIntoView({ block: "start" });
    window.scrollBy(0, -110);
  }, text);
const dialog = (page) => page.getByRole("dialog").last();

/** Follow mode: for 8 s every poll must be incremental (journal cursor / syslog offset)
 *  and must append only what is new, never the tail again. */
async function followCheck(page, state, endpoint, incremental) {
  const lines = () => page.locator('[role="log"] .px-3.py-px').count();
  const polls = [];
  page.on("request", (r) => {
    if (r.url().includes(`/${endpoint}?`)) polls.push(r.url());
  });
  page.on("response", async (r) => {
    if (process.env.DEBUG_FOLLOW && r.url().includes(`/${endpoint}?`)) console.log("   poll ->", r.status(), (await r.text().catch(() => "")).length, "bytes", r.url().slice(-60));
  });
  const before = await lines();
  // A harmless GET that makes the host log something (the server reads the sensors over
  // SSH, which sshd journals), so the append path has new lines to show.
  await page.waitForTimeout(1500);
  await page.evaluate(() => fetch("/api/host/sensors").then((r) => r.status)).catch(() => {});
  await page.waitForTimeout(8000);
  const after = await lines();
  const bad = polls.filter((u) => !incremental.test(u));
  console.log(`  ${state.name}: ${polls.length} follow polls, lines ${before} -> ${after}`);
  if (polls.length < 2) problems.push(`${state.name}: expected at least 2 follow polls, saw ${polls.length}`);
  if (bad.length) problems.push(`${state.name}: ${bad.length} follow poll(s) were not incremental, e.g. ${bad[0]}`);
  if (after < before || after - before > 150) problems.push(`${state.name}: line count went ${before} -> ${after} (tail appended again?)`);
}

/** name, path, optional setup(state), optional act(page, state). `phoneOnly` skips desktop. */
const SCENARIOS = [
  // --- Node -----------------------------------------------------------------------------
  { name: "node-overview", path: "/node", wait: 1200, desktop: true },
  { name: "node-overview-temps", path: "/node", wait: 1200, act: (p) => scrollTo(p, "Temperatures") },
  { name: "node-overview-backups", path: "/node", wait: 1200, act: (p) => scrollTo(p, "Backup jobs") },
  { name: "node-overview-bottom", path: "/node", wait: 1200, act: bottom },
  {
    name: "node-overview-not-backed-up",
    path: "/node",
    wait: 1200,
    setup: (s) =>
      (s.override = (p) =>
        p === "pve/cluster/backup-info/not-backed-up"
          ? { body: [{ vmid: 110, name: "homebot", type: "qemu" }, { vmid: 9000, name: "pocketpve-test", type: "lxc" }] }
          : null),
  },
  {
    name: "node-power-sheet",
    path: "/node",
    wait: 1200,
    act: async (p) => {
      await bottom(p);
      await p.getByRole("button", { name: "Reboot", exact: true }).click();
    },
  },
  {
    name: "node-power-shutdown-sheet",
    path: "/node",
    wait: 1200,
    act: async (p) => {
      await bottom(p);
      await p.getByRole("button", { name: "Shut down", exact: true }).click();
    },
  },
  { name: "node-metrics", path: "/node?tab=metrics", wait: 1500, desktop: true },
  { name: "node-metrics-mid", path: "/node?tab=metrics", wait: 1500, act: (p) => scrollTo(p, "Memory") },
  { name: "node-metrics-net", path: "/node?tab=metrics", wait: 1500, act: (p) => scrollTo(p, "Network") },
  { name: "node-metrics-bottom", path: "/node?tab=metrics", wait: 1500, act: bottom },
  { name: "node-metrics-week", path: "/node?tab=metrics&tf=week", wait: 1500 },
  { name: "node-metrics-year", path: "/node?tab=metrics&tf=year", wait: 1500, act: (p) => scrollTo(p, "Memory") },
  { name: "node-services", path: "/node?tab=services", wait: 1200, desktop: true },
  { name: "node-services-bottom", path: "/node?tab=services", wait: 1200, act: bottom },
  {
    name: "node-service-sheet",
    path: "/node?tab=services",
    wait: 1200,
    act: (p) => p.getByRole("button").filter({ hasText: "pveproxy" }).first().click(),
  },
  {
    name: "node-service-restart-confirm",
    path: "/node?tab=services",
    wait: 1200,
    act: async (p) => {
      await p.getByRole("button").filter({ hasText: "pveproxy" }).first().click();
      await dialog(p).getByRole("button", { name: /^Restart/ }).click();
    },
  },
  {
    name: "node-service-restart-task",
    path: "/node?tab=services",
    wait: 1200,
    setup: (s) => (s.taskResult = "running"),
    act: async (p) => {
      await p.getByRole("button").filter({ hasText: "pvescheduler" }).first().click();
      await dialog(p).getByRole("button", { name: /^Restart/ }).click();
      await p.waitForTimeout(400);
      await dialog(p).getByRole("button", { name: /^Restart pvescheduler/ }).click();
      await p.waitForTimeout(900);
      await bottom(p);
    },
  },
  { name: "node-disks", path: "/node?tab=disks", wait: 1500, desktop: true },
  { name: "node-disks-bottom", path: "/node?tab=disks", wait: 1500, act: bottom },
  {
    name: "node-smart-nvme",
    path: "/node?tab=disks",
    wait: 1500,
    desktop: true,
    act: async (p) => {
      await p.getByRole("button", { name: /nvme0n1/ }).click();
      await settle(p, 800);
    },
  },
  {
    name: "node-smart-ata",
    path: "/node?tab=disks",
    wait: 1500,
    act: async (p) => {
      await p.getByRole("button", { name: /\/dev\/sda/ }).click();
      await settle(p, 1200);
    },
  },
  {
    name: "node-smart-ata-attributes",
    path: "/node?tab=disks",
    wait: 1500,
    act: async (p) => {
      await p.getByRole("button", { name: /\/dev\/sda/ }).click();
      await settle(p, 1200);
      await dialog(p).locator(".overflow-y-auto").first().evaluate((el) => el.scrollTo(0, 520));
    },
  },
  {
    name: "node-smart-usb",
    path: "/node?tab=disks",
    wait: 1500,
    act: async (p) => {
      await p.getByRole("button", { name: /\/dev\/sdc/ }).click();
      await settle(p, 800);
    },
  },
  { name: "node-network", path: "/node?tab=network", wait: 1200, desktop: true },
  { name: "node-network-bottom", path: "/node?tab=network", wait: 1200, act: bottom },
  { name: "node-updates", path: "/node?tab=updates", wait: 1200, desktop: true },
  { name: "node-updates-list", path: "/node?tab=updates", wait: 1200, act: (p) => scrollTo(p, "Pending updates") },
  {
    name: "node-updates-versions",
    path: "/node?tab=updates",
    wait: 1200,
    act: async (p) => {
      await bottom(p);
      await p.getByRole("button", { name: /Installed versions/ }).click();
      await settle(p, 900);
      await scrollTo(p, "Installed versions");
    },
  },
  {
    name: "node-updates-refresh-task",
    path: "/node?tab=updates",
    wait: 1200,
    setup: (s) => (s.taskResult = "running"),
    act: async (p) => {
      await p.getByRole("button", { name: /Refresh package lists/ }).click();
      await p.waitForTimeout(1200);
    },
  },
  {
    // Only with --apt-update-once: the ONE real mutation, a plain `apt-get update`.
    name: "node-updates-refresh-real",
    path: "/node?tab=updates",
    wait: 1200,
    realApt: true,
    act: async (p) => {
      await p.getByRole("button", { name: /Refresh package lists/ }).click();
      await p.waitForTimeout(1500);
      await p.screenshot({ path: join(OUT, "node-updates-refresh-real-running.png") });
      // Wait for the pill to report the end of the task (it lingers 4 s when OK).
      await p.getByText(/Refresh package lists/).first().waitFor({ timeout: 5000 }).catch(() => {});
      await p.waitForTimeout(12_000);
    },
  },
  { name: "node-logs", path: "/node?tab=logs", wait: 1500, desktop: true },
  { name: "node-logs-top", path: "/node?tab=logs", wait: 1500, act: (p) => p.evaluate(() => window.scrollTo(0, 0)) },
  {
    name: "node-logs-wrap",
    path: "/node?tab=logs",
    wait: 1500,
    act: (p) => p.getByRole("button", { name: /Wrap/ }).click(),
  },
  { name: "node-logs-filter", path: "/node?tab=logs&q=pve", wait: 1500 },
  { name: "node-logs-filter-none", path: "/node?tab=logs&q=zzzz-no-such-line", wait: 1500 },
  { name: "node-logs-service", path: "/node?tab=logs&service=pveproxy", wait: 1800 },
  { name: "node-logs-follow", path: "/node?tab=logs&follow=1", wait: 1500, act: (p, s) => followCheck(p, s, "journal", /[?&]startcursor=/) },
  {
    name: "node-logs-follow-service",
    path: "/node?tab=logs&follow=1&service=sshd",
    wait: 1800,
    act: (p, s) => followCheck(p, s, "syslog", /[?&]start=[1-9]\d*/),
  },
  // --- Storage --------------------------------------------------------------------------
  { name: "storage-list", path: "/storage", wait: 900, desktop: true },
  { name: "storage-local", path: "/storage/local", wait: 1200, desktop: true },
  { name: "storage-local-content", path: "/storage/local", wait: 1200, act: (p) => scrollTo(p, "Content") },
  { name: "storage-local-iso", path: "/storage/local?c=iso", wait: 1200, act: (p) => scrollTo(p, "Content") },
  { name: "storage-local-vztmpl", path: "/storage/local?c=vztmpl", wait: 1200, act: (p) => scrollTo(p, "Content") },
  { name: "storage-local-snippets", path: "/storage/local?c=snippets", wait: 1200, act: (p) => scrollTo(p, "Content") },
  { name: "storage-local-lvm", path: "/storage/local-lvm", wait: 1200 },
  { name: "storage-local-lvm-content", path: "/storage/local-lvm?tf=week", wait: 1200, act: (p) => scrollTo(p, "Content") },
  { name: "storage-local-lvm-images", path: "/storage/local-lvm?c=images&sort=size", wait: 1200, act: (p) => scrollTo(p, "Content") },
  { name: "storage-local-lvm-rootdir", path: "/storage/local-lvm?c=rootdir", wait: 1200, act: (p) => scrollTo(p, "Content") },
  { name: "storage-local-lvm-bottom", path: "/storage/local-lvm", wait: 1200, act: bottom },
  { name: "storage-backups", path: `/storage/${BACKUP_STORAGE}`, wait: 1500, desktop: true },
  { name: "storage-backups-content", path: `/storage/${BACKUP_STORAGE}?sort=size`, wait: 1500, act: (p) => scrollTo(p, "Content") },
  {
    name: "storage-backups-expanded",
    path: `/storage/${BACKUP_STORAGE}?sort=date`,
    wait: 1500,
    act: async (p) => {
      await scrollTo(p, "Content");
      await p.locator("button[aria-expanded]").first().click();
    },
  },
  { name: "storage-backups-search", path: `/storage/${BACKUP_STORAGE}?q=${SEARCH}`, wait: 1500, act: (p) => scrollTo(p, "Content") },
  { name: "storage-backups-search-none", path: `/storage/${BACKUP_STORAGE}?q=zzzz`, wait: 1500, act: (p) => scrollTo(p, "Content") },
  {
    name: "storage-backups-all-expanded-bottom",
    path: `/storage/${BACKUP_STORAGE}?q=vzdump`,
    wait: 1500,
    act: async (p) => {
      // Search expands every group: 300+ rows, rendered page by page while scrolling.
      for (let i = 0; i < 8; i++) {
        await bottom(p);
        await p.waitForTimeout(250);
      }
    },
  },
  {
    name: "storage-volume-sheet-backup",
    path: `/storage/${BACKUP_STORAGE}?q=${SEARCH}`,
    wait: 1500,
    desktop: true,
    act: async (p) => {
      await p.locator("button.row-cv").first().click();
    },
  },
  {
    name: "storage-volume-sheet-protected",
    path: `/storage/${BACKUP_STORAGE}?q=${SEARCH}`,
    wait: 1500,
    act: async (p) => {
      await p.locator("button.row-cv").filter({ has: p.getByLabel("protected") }).first().click();
    },
  },
  {
    name: "storage-volume-delete-confirm",
    path: `/storage/${BACKUP_STORAGE}?q=${SEARCH}`,
    wait: 1500,
    act: async (p) => {
      await p.locator("button.row-cv").first().click();
      await dialog(p).getByRole("button", { name: /^Delete/ }).click();
    },
  },
  {
    name: "storage-volume-delete-task",
    path: `/storage/${BACKUP_STORAGE}?q=${SEARCH}`,
    wait: 1500,
    setup: (s) => (s.taskResult = "running"),
    act: async (p) => {
      await p.locator("button.row-cv").first().click();
      await dialog(p).getByRole("button", { name: /^Delete/ }).click();
      await p.waitForTimeout(400);
      const field = dialog(p).locator("input");
      const want = await dialog(p).locator("label span.font-mono").innerText();
      await field.fill(want);
      await dialog(p).getByRole("button", { name: "Delete", exact: true }).click();
      await p.waitForTimeout(900);
      await bottom(p);
    },
  },
  {
    name: "storage-volume-protect",
    path: `/storage/${BACKUP_STORAGE}?q=${SEARCH}`,
    wait: 1500,
    act: async (p) => {
      await p.locator("button.row-cv").first().click();
      await dialog(p).getByRole("button", { name: /^Protect/ }).click();
      await p.waitForTimeout(500);
    },
  },
  {
    name: "storage-volume-sheet-iso",
    path: "/storage/local?c=iso",
    wait: 1200,
    act: (p) => p.locator("button.row-cv").first().click(),
  },
  {
    name: "storage-volume-sheet-disk",
    path: "/storage/local-lvm?q=103",
    wait: 1200,
    act: (p) => p.locator("button.row-cv").first().click(),
  },
  { name: "storage-missing", path: "/storage/no-such-storage", wait: 900 },
  {
    name: "storage-readonly-sheet",
    path: `/storage/${BACKUP_STORAGE}?q=${SEARCH}`,
    wait: 1500,
    setup: (s) =>
      (s.override = async (p, route) => {
        if (p !== "auth/me") return null;
        const res = await route.fetch();
        return { body: { ...(await res.json()), readOnly: true } };
      }),
    act: (p) => p.locator("button.row-cv").first().click(),
  },
  {
    name: "node-readonly-power",
    path: "/node",
    wait: 1200,
    setup: (s) =>
      (s.override = async (p, route) => {
        if (p !== "auth/me") return null;
        const res = await route.fetch();
        return { body: { ...(await res.json()), readOnly: true } };
      }),
    act: bottom,
  },
];

const VIEWS = {
  dark: { suffix: "dark", theme: "dark", viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, mobile: true },
  light: { suffix: "light", theme: "light", viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, mobile: true },
  desktop: { suffix: "desktop-dark", theme: "dark", viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1, mobile: false },
};

const browser = await chromium.launch({ executablePath: chromePath() });
const problems = [];
let storage;
let logins = 0;

async function shoot(view, sc) {
  const name = `${sc.name}-${view.suffix}`;
  if (ONLY && !name.includes(ONLY)) return;
  if (sc.realApt && (!REAL_APT || view.suffix !== "dark")) return;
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
  const state = { name, mutations: [], polls: 0, taskResult: "ok", allowRealApt: !!sc.realApt };
  await install(page, state); // the rail goes in before anything loads
  const me = await context.request.get(`${BASE}/api/auth/me`).then((r) => r.json()).catch(() => ({}));
  if (!me.authenticated) {
    if (++logins > 4) throw new Error("session keeps getting lost; giving up");
    await liveLogin(page);
    storage = await context.storageState();
  }
  page.on("pageerror", (e) => problems.push(`${name}: pageerror ${e.message}`));
  page.on("console", (m) => {
    if (m.type() === "error" && !/Failed to load resource|net::ERR/.test(m.text())) problems.push(`${name}: console ${m.text()}`);
  });
  sc.setup?.(state);

  await page.goto(`${BASE}${sc.path}`);
  await settle(page, sc.wait ?? 600);
  if (sc.act) {
    await sc.act(page, state);
    await page.waitForTimeout(500);
  }
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  if (overflow > 0) problems.push(`${name}: horizontal overflow of ${overflow}px`);
  await page.screenshot({ path: join(OUT, `${name}.png`) });
  if (state.mutations.length) console.log(`  ${name}: intercepted (never sent) ${state.mutations.join(", ")}`);
  console.log(`shot ${name}`);
  await context.close();
}

try {
  for (const key of VIEW_NAMES) {
    const view = VIEWS[key];
    if (!view) continue;
    for (const sc of SCENARIOS) {
      if (key === "desktop" && !sc.desktop) continue;
      await shoot(view, sc).catch((e) => problems.push(`${sc.name}-${view.suffix}: ${e.message.split("\n")[0]}`));
    }
  }
} finally {
  await browser.close();
}
console.log(`\n${allMutations.length} mutation(s) intercepted and answered locally (none reached the server):`);
for (const m of allMutations) console.log(` - ${m}`);
if (problems.length) {
  console.log("\nPROBLEMS");
  for (const p of problems) console.log(` - ${p}`);
  process.exitCode = 1;
} else console.log("\nno console errors, no horizontal overflow");
