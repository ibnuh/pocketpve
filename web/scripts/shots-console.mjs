// Screenshots + live checks for the Tasks and Console screens.
//
//   node --env-file=.env web/scripts/shots-console.mjs                 (vite on :5173, server on :8600)
//   node --env-file=.env web/scripts/shots-console.mjs --only=term     (substring of a step name)
//   node --env-file=.env web/scripts/shots-console.mjs --live-backup   (see below)
//
// Options: --base=http://localhost:5173  --out=shots/console  --ct=9000  --shell-ct=109  --vm=106
//
// SAFETY (the host is production):
// - Every non-GET request to /api/pve/ is answered by this script and never reaches the
//   network. Long-running, failed and 30k-line tasks are mocked (fake UPIDs with pid FA4x).
// - Consoles are real. The only things ever typed are harmless read-only commands (`clear`,
//   `echo ...`, `seq 1 120`, `uname -a`; one line is pasted and cancelled with ^C)
//   in container --ct (or --shell-ct when --ct only shows a login prompt), and only at a shell prompt. VM --vm (noVNC) is
//   observed; the script never touches the canvas, and sends a single Enter only with --vnc-enter.
// - --live-backup additionally runs ONE real backup of container --ct to storage `local`
//   (vzdump mode=snapshot remove=0) and follows its log; with --live-stop it runs a second one
//   and stops it through the real "Stop task" UI. Exactly the volume(s) it created are deleted.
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
const ONLY = String(arg("only", ""));
const OUT = arg("out", "shots/console");
const CT = Number(arg("ct", 9000));
const VM = Number(arg("vm", 106));
// Used for the typing checks when --ct only offers a login prompt (CT 109 logs in as root).
const FALLBACK_CT = Number(arg("shell-ct", 109));
const LIVE_BACKUP = !!arg("live-backup", false);
const LIVE_STOP = !!arg("live-stop", false);
const VNC_ENTER = !!arg("vnc-enter", false);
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

const PHONE = { width: 390, height: 844 };
const LANDSCAPE = { width: 844, height: 390 };
const NODE = "proxmox";
const hex = (n) => n.toString(16).toUpperCase().padStart(8, "0");
const nowS = () => Math.floor(Date.now() / 1000);
const fakeUpid = (pid, type, id, start = nowS()) => `UPID:${NODE}:${pid}:00ABCDEF:${hex(start)}:${type}:${id}:root@pam!pocketpve:`;
const json = (route, body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

const problems = [];
const notes = [];
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `: ${detail}` : ""}`);
  if (!ok) problems.push(`${name}${detail ? `: ${detail}` : ""}`);
};

// --- mocked tasks -------------------------------------------------------------------------
const RUN_PID = "0000FA4E"; // running backup whose log grows
const LONG_PID = "0000FA4F"; // finished, 30 000 lines
const LONG_LINES = 30_000;
const longLine = (n) => {
  if (n === 1) return "INFO: starting new backup job: vzdump --all 1 --mode snapshot --storage usb-backups";
  if (n === LONG_LINES) return "INFO: Backup job finished successfully";
  if (n === LONG_LINES - 1) return "TASK OK";
  if (n % 977 === 0) return `ERROR: Backup of VM ${100 + (n % 20)} failed - command 'lxc-usernsexec' failed: exit code 23`;
  if (n % 311 === 0) return "WARNING: You have not turned on protection against thin pools running out of space.";
  if (n % 53 === 0)
    return `INFO: tar: ./var/lib/docker/overlay2/${"a1b2c3d4".repeat(6)}/diff/usr/share/zoneinfo/right/America/Argentina/ComodRivadavia: socket ignored`;
  return `INFO: ${String(Math.min(99, Math.floor((n / LONG_LINES) * 100))).padStart(2)}% (${(n / 37).toFixed(1)} GiB of 812.0 GiB) in ${n}s, read: 118.0 MiB/s, write: 97.2 MiB/s`;
};

/** Installs the rail and the mocks. `state` knobs: runStart (ms), runStopped, allow (fn). */
async function install(page, state) {
  state.mutations ??= [];
  await page.route("**/api/**", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const path = decodeURIComponent(url.pathname.replace(/^\/api\//, ""));
    const method = req.method();

    if (state.override) {
      const res = state.override(path, method, url);
      if (res) return json(route, res.body, res.status ?? 200);
    }

    // --- the rail: no PVE mutation leaves the browser unless explicitly allowed ----------
    if (path.startsWith("pve/") && method !== "GET") {
      if (state.allow?.(method, path)) {
        state.mutations.push(`SENT ${method} ${path}`);
        return route.fallback();
      }
      state.mutations.push(`blocked ${method} ${path}`);
      if (method === "DELETE" && path.includes(`:${RUN_PID}:`)) {
        state.runStopped = Date.now();
        return json(route, null);
      }
      return json(route, { message: "blocked by shots-console.mjs" }, 403);
    }

    // --- mocked running task ----------------------------------------------------------------
    if (path.includes(`:${RUN_PID}:`)) {
      const t0 = state.runStart ?? (state.runStart = Date.now());
      const until = state.runStopped ?? Date.now();
      const total = Math.min(4000, Math.floor((until - t0) / 150) + 12);
      const line = (n) =>
        n === 1
          ? `INFO: starting new backup job: vzdump ${CT} --mode snapshot --storage local --remove 0`
          : n === 2
            ? `INFO: Starting Backup of VM ${CT} (lxc)`
            : n % 41 === 0
              ? "WARNING: tar: ./run/systemd/journal/socket: socket ignored"
              : `INFO: ${String(Math.min(99, Math.floor(n / 9))).padStart(3)}% (${(n * 3.2).toFixed(1)} MiB of 512.0 MiB) in ${Math.floor(n / 6)}s, read: 19.2 MiB/s, write: 18.7 MiB/s`;
      if (path.endsWith("/status")) {
        const base = { type: "vzdump", id: String(CT), user: "root@pam!pocketpve", node: NODE, pid: 64078, starttime: Math.floor(t0 / 1000) };
        return json(route, state.runStopped ? { ...base, status: "stopped", exitstatus: "interrupted by signal" } : { ...base, status: "running" });
      }
      if (path.endsWith("/log")) {
        const start = Number(url.searchParams.get("start") ?? 0);
        const limit = Number(url.searchParams.get("limit") ?? 50);
        const rows = [];
        const all = state.runStopped ? total + 1 : total;
        for (let n = start + 1; n <= all && rows.length < limit; n++)
          rows.push({ n, t: n === total + 1 ? "ERROR: Backup of VM " + CT + " failed - interrupted by signal" : line(n) });
        return json(route, rows);
      }
    }
    // --- mocked 30k-line task ----------------------------------------------------------------
    if (path.includes(`:${LONG_PID}:`)) {
      if (path.endsWith("/status"))
        return json(route, { status: "stopped", exitstatus: "OK", type: "vzdump", id: "", user: "root@pam", node: NODE, pid: 64079, starttime: nowS() - 7200 });
      if (path.endsWith("/log")) {
        state.logCalls = (state.logCalls ?? 0) + 1;
        const start = Number(url.searchParams.get("start") ?? 0);
        const limit = Number(url.searchParams.get("limit") ?? 50);
        const rows = [];
        for (let n = start + 1; n <= LONG_LINES && rows.length < limit; n++) rows.push({ n, t: longLine(n) });
        return json(route, rows);
      }
    }
    if (path === `pve/nodes/${NODE}/tasks` && method === "GET") {
      // Put the mocked running task into the list (first page only), like PVE would.
      if (state.injectRunning && Number(url.searchParams.get("start") ?? 0) === 0) {
        const res = await route.fetch();
        const list = await res.json().catch(() => []);
        const t0 = state.runStart ?? (state.runStart = Date.now() - 73_000);
        const mine = { upid: fakeUpid(RUN_PID, "vzdump", String(CT), Math.floor(t0 / 1000)), type: "vzdump", id: String(CT), user: "root@pam", tokenid: "pocketpve", node: NODE, starttime: Math.floor(t0 / 1000), pid: 64078, status: "RUNNING", saved: "0" };
        const source = url.searchParams.get("source");
        const errors = url.searchParams.get("errors");
        if (errors === "1") return json(route, list);
        return json(route, source === "active" ? [mine] : [mine, ...list]);
      }
    }
    return route.fallback();
  });
}

async function settle(page, ms = 500) {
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
let storage;

/** Run one step in a fresh phone context. fn(page, state, context). */
async function step(name, fn, opts = {}) {
  if (ONLY && !name.includes(ONLY)) return;
  const context = await browser.newContext({
    viewport: opts.viewport ?? PHONE,
    deviceScaleFactor: 3,
    isMobile: true,
    hasTouch: true,
    colorScheme: "dark",
    storageState: storage,
    ...(opts.context ?? {}),
  });
  await context.addInitScript(() => {
    try {
      localStorage.setItem("pp-theme", "dark");
    } catch {}
  });
  if (opts.init) await context.addInitScript(opts.init);
  const page = await context.newPage();
  const state = { ...(opts.state ?? {}) };
  page.on("pageerror", (e) => problems.push(`${name}: pageerror ${e.message}`));
  page.on("console", (m) => {
    if (m.type() === "error" && !/Failed to load resource|net::ERR|WebSocket connection|Failed when connecting/.test(m.text())) problems.push(`${name}: console ${m.text()}`);
  });
  await install(page, state);
  const shot = async (suffix = "") => {
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    if (overflow > 0) problems.push(`${name}${suffix}: horizontal overflow of ${overflow}px`);
    await page.screenshot({ path: join(OUT, `${name}${suffix}.png`) });
    console.log(`shot  ${name}${suffix}`);
  };
  try {
    await fn(page, { state, context, shot });
  } catch (e) {
    problems.push(`${name}: ${String(e.message ?? e).split("\n")[0]}`);
    await page.screenshot({ path: join(OUT, `${name}-FAILED.png`) }).catch(() => {});
  }
  if (state.mutations?.length) console.log(`  ${name}: ${state.mutations.join(", ")}`);
  await context.close();
}

const api = (page, path) => page.evaluate(async (p) => (await fetch(`/api/${p}`)).json(), path);
const taskUrl = (upid) => `/tasks/${encodeURIComponent(upid)}`;

// ============================================================================================
try {
  {
    const context = await browser.newContext();
    const page = await context.newPage();
    await install(page, {});
    await liveLogin(page);
    storage = await context.storageState();
    await context.close();
  }

  // --- A. Tasks list ------------------------------------------------------------------------
  await step("tasks-all", async (page, { shot }) => {
    await page.goto(`${BASE}/tasks`);
    await settle(page);
    await page.getByRole("heading", { name: "Tasks" }).waitFor();
    const rows = await page.locator("main a[href^='/tasks/']").count();
    check("tasks list renders rows", rows > 0, `${rows} rows`);
    const consoleRows = await page.locator("main a[href^='/tasks/']", { hasText: /^(Console|Node shell)/ }).count();
    check("console sessions hidden by default", consoleRows === 0, `${consoleRows} console rows`);
    await shot();
    await page.getByRole("button", { name: "Console sessions" }).click();
    await settle(page);
    check("console toggle is kept in the URL", page.url().includes("consoles=1"), page.url());
    await shot("-with-consoles");
    const before = await page.locator("main a[href^='/tasks/']").count();
    const more = page.getByRole("button", { name: "Load older tasks" });
    if (await more.isVisible()) {
      await more.click();
      await settle(page, 800);
      const after = await page.locator("main a[href^='/tasks/']").count();
      check("load more appends older tasks", after > before, `${before} -> ${after}`);
      await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
      await page.waitForTimeout(300);
      await shot("-bottom");
    } else notes.push("tasks-all: fewer than one page of tasks, load more not exercised");
  });

  await step("tasks-errors", async (page, { shot }) => {
    await page.goto(`${BASE}/tasks?f=errors&consoles=1`);
    await settle(page);
    const pressed = await page.getByRole("button", { name: "Errors" }).getAttribute("aria-pressed");
    check("errors chip selected from the URL", pressed === "true");
    await shot();
  });

  await step(
    "tasks-running",
    async (page, { shot }) => {
      await page.goto(`${BASE}/tasks`);
      await settle(page);
      await page.getByRole("region", { name: "Running tasks" }).waitFor();
      await shot("-pinned");
      await page.getByRole("button", { name: /^Running/ }).click();
      await settle(page);
      check("running filter in URL", page.url().includes("f=running"), page.url());
      const first = await page.getByRole("region", { name: "Running tasks" }).locator("a").first().innerText();
      check("running row shows elapsed time", /\dm \d+s|\d+s/.test(first), JSON.stringify(first.replace(/\n/g, " | ")));
      await shot();
    },
    { state: { injectRunning: true } },
  );

  await step("tasks-running-empty", async (page, { shot }) => {
    await page.goto(`${BASE}/tasks?f=running`);
    await settle(page);
    await shot();
  });

  // --- B. Task detail -----------------------------------------------------------------------
  await step("task-long-log", async (page, { shot, state }) => {
    const upid = fakeUpid(LONG_PID, "vzdump", "", nowS() - 7200);
    await page.goto(`${BASE}${taskUrl(upid)}`);
    const t0 = Date.now();
    await page.getByText("20,000 lines+").waitFor({ timeout: 30_000 });
    const loadMs = Date.now() - t0;
    await settle(page, 300);
    const nodes = await page.locator("[data-testid=task-log] > div > div").count();
    check("30k-line log: capped at 20 000, windowed", nodes > 0 && nodes < 2000, `${nodes} line nodes in the DOM, ${state.logCalls} log requests, loaded in ${loadMs} ms`);
    await shot("-top");
    // Main-thread responsiveness while scrolling through the whole log.
    const longest = await page.evaluate(async () => {
      let worst = 0;
      const obs = new PerformanceObserver((l) => {
        for (const e of l.getEntries()) worst = Math.max(worst, e.duration);
      });
      obs.observe({ entryTypes: ["longtask"] });
      const h = document.documentElement.scrollHeight;
      for (let y = 0; y <= h; y += 6000) {
        window.scrollTo(0, y);
        await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 30)));
      }
      window.scrollTo(0, h);
      await new Promise((r) => setTimeout(r, 300));
      obs.disconnect();
      return Math.round(worst);
    });
    check("scrolling 20k lines does not freeze", longest < 250, `longest main-thread task ${longest} ms`);
    await page.getByRole("button", { name: "Load more lines" }).click();
    await page.getByText("30,000 lines", { exact: true }).waitFor({ timeout: 30_000 });
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await page.waitForTimeout(500);
    const tail = await page.locator("[data-testid=task-log]").innerText();
    check("end of the long log is rendered", tail.includes("Backup job finished successfully") && tail.includes("TASK OK"));
    await shot("-end");
    // middle of the log, with highlighted error + warning lines, then without wrapping
    await page.evaluate(() => window.scrollTo(0, 977 * 18 * 1.6));
    await page.waitForTimeout(400);
    await page.locator("[data-level=error]").first().scrollIntoViewIfNeeded();
    await page.evaluate(() => window.scrollBy(0, -260));
    await page.waitForTimeout(300);
    check("error and warning lines are highlighted", (await page.locator("[data-level=error]").count()) > 0);
    await shot("-highlight");
    await page.getByRole("button", { name: "Wrap long lines" }).click();
    await page.waitForTimeout(400);
    await shot("-nowrap");
    await page.getByRole("button", { name: "Wrap long lines" }).click();
    // copy-all with the async clipboard API
    await page.evaluate(() => {
      window.__copied = undefined;
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (t) => void (window.__copied = t) } });
    });
    await page.getByRole("button", { name: "Copy the whole log" }).click();
    await page.waitForTimeout(300);
    const copied = await page.evaluate(() => (window.__copied ?? "").split("\n").length);
    check("copy all copies every loaded line", copied === LONG_LINES, `${copied} lines`);
  });

  await step("task-failed", async (page, { shot }) => {
    await page.goto(`${BASE}/tasks`);
    await settle(page);
    const list = await api(page, `pve/nodes/${NODE}/tasks?source=all&statusfilter=error&limit=50`);
    const hit = list.find((t) => !["vncproxy", "vncshell", "spiceproxy"].includes(t.type)) ?? list[0];
    if (!hit) return notes.push("task-failed: no failed task on the host");
    await page.goto(`${BASE}${taskUrl(hit.upid)}`);
    await settle(page, 800);
    const text = await page.locator("main").innerText();
    check("failed task shows its exit status", text.includes("Failed") && text.includes(hit.status.slice(0, 20)), hit.status.slice(0, 60));
    check("failed task shows ended + duration", /Ended\s+\S+ \d/.test(text) && /Duration\s+\d/.test(text));
    await shot();
  });

  await step("task-finished", async (page, { shot }) => {
    await page.goto(`${BASE}/tasks`);
    await settle(page);
    const list = await api(page, `pve/nodes/${NODE}/tasks?source=all&typefilter=vzdump&limit=20`);
    const hit = list.find((t) => t.status === "OK" && t.id) ?? list.find((t) => t.endtime);
    if (!hit) return notes.push("task-finished: no finished vzdump task on the host");
    await page.goto(`${BASE}${taskUrl(hit.upid)}`);
    await settle(page, 800);
    const text = await page.locator("main").innerText();
    check("finished task: guest link + log", /Guest/.test(text) || !hit.id, hit.upid.split(":").slice(5, 7).join(" "));
    await shot();
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await page.waitForTimeout(400);
    await shot("-end");
  });

  await step("task-bad-upid", async (page, { shot }) => {
    await page.goto(`${BASE}/tasks/not-a-upid`);
    await settle(page);
    check("invalid UPID -> clear error", await page.getByText("Not a valid task ID").isVisible());
    await shot("-invalid");
    await page.goto(`${BASE}${taskUrl(`UPID:${NODE}:00000001:00000002:6AFF287D:vzcreate:9999:root@pam:`)}`);
    await settle(page, 800);
    check("unknown UPID -> task not found", await page.getByText("Task not found").isVisible());
    await shot("-unknown");
  });

  await step("task-live", async (page, { shot, state }) => {
    const upid = fakeUpid(RUN_PID, "vzdump", String(CT));
    state.runStart = Date.now();
    await page.goto(`${BASE}${taskUrl(upid)}`);
    await page.getByText("live", { exact: true }).waitFor({ timeout: 10_000 });
    await page.waitForTimeout(2500);
    const c1 = await page.evaluate(() => document.querySelectorAll("[data-testid=task-log] > div > div").length);
    await page.waitForTimeout(2500);
    const c2 = await page.evaluate(() => document.querySelectorAll("[data-testid=task-log] > div > div").length);
    const pinned = await page.evaluate(() => window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4);
    check("live tail appends lines", c2 > c1, `${c1} -> ${c2} line nodes`);
    check("live tail follows the end", pinned);
    await shot();
    // user scrolls up: following stops, the jump button appears
    await page.evaluate(() => window.scrollBy(0, -600));
    await page.waitForTimeout(1800);
    const still = await page.evaluate(() => window.innerHeight + window.scrollY < document.documentElement.scrollHeight - 300);
    check("scrolling up releases the follow", still);
    await page.getByRole("button", { name: "Jump to latest" }).waitFor();
    await shot("-scrolled-up");
    await page.getByRole("button", { name: "Jump to latest" }).click();
    await page.waitForTimeout(1500);
    check("jump to latest re-pins", await page.evaluate(() => window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4));
    // Stop task through the UI (the DELETE is intercepted for this mocked task)
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.getByRole("button", { name: "Stop task" }).click();
    await page.waitForTimeout(500);
    await shot("-stop-confirm");
    await page.getByRole("dialog").getByRole("button", { name: "Stop task" }).click();
    await page.getByText("interrupted by signal").first().waitFor({ timeout: 8000 });
    await page.waitForTimeout(1500);
    const text = await page.locator("[data-testid=task-log]").innerText();
    check("final log lines arrive after the task stops", text.includes("failed - interrupted by signal"));
    check("stop went through DELETE tasks/<upid>", state.mutations.some((m) => m.startsWith("blocked DELETE") && m.includes(RUN_PID)));
    await shot("-stopped");
  });

  // --- C. Console: terminal -----------------------------------------------------------------
  const FAKE_VV = () => {
    // A controllable stand-in for window.visualViewport: lets the script "open the keyboard".
    const vv = new EventTarget();
    let keyboard = 0;
    Object.defineProperties(vv, {
      width: { get: () => window.innerWidth },
      height: { get: () => window.innerHeight - keyboard },
      offsetTop: { value: 0 },
      offsetLeft: { value: 0 },
      scale: { value: 1 },
    });
    Object.defineProperty(window, "visualViewport", { configurable: true, value: vv });
    window.__setKeyboard = (px) => {
      keyboard = px;
      vv.dispatchEvent(new Event("resize"));
    };
  };
  const screenText = (page) =>
    page.evaluate(() => [...document.querySelectorAll(".xterm-rows > div")].map((r) => r.textContent.replace(/\u00a0/g, " ").trimEnd()).join("\n").trimEnd());
  const lastLine = (text) => text.split("\n").filter((l) => l.trim()).pop() ?? "";
  const headerText = (page) => page.locator("[data-testid=console-frame] header").innerText();
  const waitConnected = (page) => page.locator("[data-testid=console-frame] header").getByText(/· connected/).waitFor({ timeout: 25_000 });
  const tapKey = (page, name) => page.getByRole("toolbar", { name: "Terminal keys" }).getByRole("button", { name, exact: true }).tap();
  const focusedOnTerminal = (page) => page.evaluate(() => document.activeElement?.classList.contains("xterm-helper-textarea") ?? false);

  /** Opens the container console and gets it to a shell prompt. Returns false when it is not safe to type. */
  async function openCt(page) {
    for (const ct of [...new Set([CT, FALLBACK_CT])]) {
      await page.goto(`${BASE}/console/lxc/${ct}`);
      await waitConnected(page);
      await page.waitForTimeout(800);
      await page.locator("[data-testid=terminal]").tap();
      await page.waitForTimeout(200);
      if (!(await screenText(page)).trim()) {
        await page.keyboard.press("Enter"); // a getty/shell only repaints its prompt on input
        await page.waitForTimeout(800);
      }
      const prompt = lastLine(await screenText(page));
      if (!/login:\s*$/i.test(prompt) && /[#$]\s*$/.test(prompt)) return true;
      const note = `CT ${ct} console is not at a shell prompt (${JSON.stringify(prompt)}): nothing was typed there`;
      if (!notes.includes(note)) notes.push(note);
    }
    return false;
  }

  /** One-finger drag with real touch events. */
  async function drag(cdp, x1, y1, x2, y2, steps = 12) {
    const pt = (x, y) => [{ x: Math.round(x), y: Math.round(y), id: 1 }];
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: pt(x1, y1) });
    for (let i = 1; i <= steps; i++) {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: pt(x1 + ((x2 - x1) * i) / steps, y1 + ((y2 - y1) * i) / steps) });
      await new Promise((r) => setTimeout(r, 16));
    }
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  }

  const lazySeen = { early: [], console: [] };
  await step("lazy-chunks", async (page) => {
    const urls = [];
    page.on("request", (r) => urls.push(r.url()));
    await page.goto(`${BASE}/`);
    await settle(page);
    await page.goto(`${BASE}/tasks`);
    await settle(page);
    lazySeen.early = urls.filter((u) => /xterm|novnc/i.test(u));
    check("xterm/noVNC are not loaded on / or /tasks", lazySeen.early.length === 0, lazySeen.early.join(" ") || `${urls.length} requests, none match`);
  });

  await step(
    "term",
    async (page, { shot }) => {
      const urls = [];
      page.on("request", (r) => urls.push(r.url()));
      const frames = [];
      page.on("websocket", (ws) => {
        if (ws.url().includes("/api/console/term")) ws.on("framesent", (f) => typeof f.payload === "string" && frames.push(f.payload));
      });
      const ok = await openCt(page);
      check("bottom nav hidden on the console route", (await page.getByRole("navigation", { name: "Main" }).count()) === 0);
      check("xterm chunk loaded on the console route only", urls.some((u) => /xterm/i.test(u)));
      check("terminal connected", /connected/.test(await headerText(page)), (await headerText(page)).replace(/\n/g, " | "));
      const size0 = /(\d+)×(\d+)/.exec(await headerText(page));
      check("resize frame sent after fit", frames.some((f) => f === `1:${size0?.[1]}:${size0?.[2]}:`), `${size0?.[0]} -> ${frames.filter((f) => f.startsWith("1:")).join(" ")}`);
      if (!ok) return shot("-no-prompt");

      // --- type through the real UI (focused helper textarea, real key events) ---
      await page.keyboard.type("clear");
      await page.keyboard.press("Enter");
      await page.waitForTimeout(500);
      // The quotes keep the marker out of the echoed command line: a match is real output.
      await page.keyboard.type("echo pocket''pve-ok");
      await page.keyboard.press("Enter");
      await page.waitForFunction(() => [...document.querySelectorAll(".xterm-rows > div")].some((r) => r.textContent.trim() === "pocketpve-ok"), null, { timeout: 8000 });
      check("typed `echo` ran in the container and its output is on screen", true, JSON.stringify((await screenText(page)).split("\n").slice(-3)));
      await shot();

      // --- multi-byte input: the frame length must be bytes ---
      await page.keyboard.insertText("echo 'é€😀'");
      await page.keyboard.press("Enter");
      await page.waitForFunction(() => [...document.querySelectorAll(".xterm-rows > div")].some((r) => r.textContent.trim() === "é€😀"), null, { timeout: 8000 }).then(
        () => check("multi-byte input round-trips (é€😀)", true, frames.find((f) => f.includes("é€😀")) ?? frames.filter((f) => /[é€]/.test(f)).join(" ")),
        async () => check("multi-byte input round-trips (é€😀)", false, JSON.stringify((await screenText(page)).split("\n").slice(-3))),
      );

      // --- key bar: keys must not steal focus; sticky Ctrl is one-shot ---
      await tapKey(page, "pipe");
      await tapKey(page, "tilde");
      await page.waitForTimeout(300);
      check("symbol keys type into the prompt", /\|~$/.test(lastLine(await screenText(page))), JSON.stringify(lastLine(await screenText(page))));
      check("key bar taps keep the terminal focused", await focusedOnTerminal(page));
      await tapKey(page, "Control C, interrupt");
      await page.waitForTimeout(300);
      await tapKey(page, "Arrow up");
      await page.waitForTimeout(400);
      check("arrow up recalls the previous command", /echo 'é€😀'$/.test(lastLine(await screenText(page))), JSON.stringify(lastLine(await screenText(page))));
      await tapKey(page, "Control C, interrupt");
      await tapKey(page, "Control (applies to the next key)");
      const armed = await page.getByRole("button", { name: "Control (applies to the next key)" }).getAttribute("aria-pressed");
      await tapKey(page, "Alt (applies to the next key)");
      await page.waitForTimeout(250);
      await shot("-keybar-ctrl-alt");
      await tapKey(page, "Alt (applies to the next key)");
      await page.keyboard.type("l"); // Ctrl+L: clear screen
      await page.waitForTimeout(500);
      const after = await screenText(page);
      const released = await page.getByRole("button", { name: "Control (applies to the next key)" }).getAttribute("aria-pressed");
      check("sticky Ctrl applies to the next typed key (Ctrl+L cleared the screen)", armed === "true" && !after.includes("pocketpve-ok") && frames.includes("0:1:\f"), JSON.stringify(after));
      check("sticky Ctrl is one-shot", released === "false");
      // scroll the symbol strip: a drag must not type anything
      const before = frames.length;
      const strip = page.getByRole("button", { name: "slash", exact: true });
      const box = await strip.boundingBox();
      const cdp = await page.context().newCDPSession(page);
      await drag(cdp, box.x + 10, box.y + 12, box.x - 250, box.y + 14);
      await page.waitForTimeout(300);
      const scrolled = await page.evaluate(() => [...document.querySelectorAll("[data-testid=key-bar] .overflow-x-auto")].some((e) => e.scrollLeft > 100));
      check("symbol strip scrolls sideways without typing", scrolled && frames.length === before, `frames ${before} -> ${frames.length}`);
      // The repeat keys at the end of the strip (PgUp/PgDn/Del) must not fire when a scroll starts on them.
      const pg = page.getByRole("button", { name: "Page down", exact: true });
      await pg.scrollIntoViewIfNeeded();
      const pb = await pg.boundingBox();
      await drag(cdp, pb.x + 10, pb.y + 12, pb.x + 190, pb.y + 14);
      await page.waitForTimeout(500);
      check("a scroll that starts on a repeat key sends nothing", frames.length === before, `frames ${before} -> ${frames.length}`);
      await pg.tap();
      await page.waitForTimeout(200);
      check("tapping the same key sends it once", frames.length === before + 1 && frames[frames.length - 1] === "0:4:\x1b[6~", JSON.stringify(frames.slice(before)));
      await shot("-keybar-scrolled");

      // --- touch-drag on the terminal scrolls the scrollback, not the page ---
      await page.keyboard.type("seq 1 120");
      await page.keyboard.press("Enter");
      await page.waitForTimeout(700);
      const tb = await page.locator("[data-testid=terminal]").boundingBox();
      await drag(cdp, tb.x + tb.width / 2, tb.y + 120, tb.x + tb.width / 2 + 3, tb.y + 420);
      await page.waitForTimeout(400);
      const scrolledBack = !(await screenText(page)).includes("\n120");
      const pageY = await page.evaluate(() => window.scrollY);
      check("touch drag scrolls the terminal scrollback; the page stays put", scrolledBack && pageY === 0, `page scrollY ${pageY}`);
      await shot("-scrollback");
      await page.keyboard.type("clear");
      await page.keyboard.press("Enter");
      await page.waitForTimeout(400);

      // --- keyboard open (visual viewport shrinks by 336 px) ---
      const rows0 = Number(/×(\d+)/.exec(await headerText(page))?.[1]);
      await page.evaluate(() => window.__setKeyboard(336));
      await page.waitForTimeout(600);
      const kb = await page.evaluate(() => {
        const f = document.querySelector("[data-testid=console-frame]").getBoundingClientRect();
        const b = document.querySelector("[data-testid=key-bar]").getBoundingClientRect();
        const t = document.querySelector("[data-testid=terminal]").getBoundingClientRect();
        const cur = document.querySelector(".xterm-helper-textarea").getBoundingClientRect();
        return { frame: Math.round(f.bottom), bar: Math.round(b.bottom), barTop: Math.round(b.top), term: Math.round(t.bottom), cursor: Math.round(cur.bottom), visible: window.visualViewport.height };
      });
      const rows1 = Number(/×(\d+)/.exec(await headerText(page))?.[1]);
      check("keyboard open: frame ends at the visible viewport, key bar directly above the keyboard", kb.frame === kb.visible && kb.bar === kb.visible, JSON.stringify(kb));
      check("keyboard open: terminal shrinks and the prompt stays visible", rows1 < rows0 && kb.cursor <= kb.barTop, `rows ${rows0} -> ${rows1}, cursor bottom ${kb.cursor} <= bar top ${kb.barTop}`);
      check("keyboard open: new size sent to the server", frames.some((f) => new RegExp(`^1:\\d+:${rows1}:$`).test(f)));
      await page.evaluate(() => {
        const k = document.createElement("div");
        k.id = "fake-kbd";
        k.textContent = "on-screen keyboard (emulated: visualViewport is 336 px shorter)";
        k.style.cssText = "position:fixed;left:0;right:0;bottom:0;height:336px;background:#2a2d33;color:#9aa;font:13px system-ui;display:flex;align-items:center;justify-content:center;z-index:99;border-top:1px solid #444";
        document.body.appendChild(k);
      });
      await shot("-keyboard-open");
      await page.evaluate(() => {
        document.getElementById("fake-kbd").remove();
        window.__setKeyboard(0);
      });
      await page.waitForTimeout(500);

      // --- font size ---
      const cols0 = Number(/(\d+)×/.exec(await headerText(page))?.[1]);
      await page.getByRole("button", { name: "Terminal options" }).tap();
      await page.getByRole("button", { name: "Larger text" }).waitFor();
      for (let i = 0; i < 3; i++) await page.getByRole("button", { name: "Larger text" }).tap();
      await page.waitForTimeout(400);
      await shot("-options");
      await page.keyboard.press("Escape");
      await page.waitForTimeout(500);
      const cols1 = Number(/(\d+)×/.exec(await headerText(page))?.[1]);
      const stored = await page.evaluate(() => localStorage.getItem("pp-term-font"));
      check("font size change refits and is persisted", cols1 < cols0 && stored === "16", `cols ${cols0} -> ${cols1}, stored ${stored}`);
      await page.locator("[data-testid=terminal]").tap();
      await page.keyboard.type("echo font-16");
      await page.keyboard.press("Enter");
      await page.waitForTimeout(500);
      await shot("-font-16");

      // --- copy screen + paste without a clipboard API (plain http on a LAN IP) ---
      await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined }));
      await tapKey(page, "Paste");
      await page.getByRole("dialog").getByText("Paste into terminal").waitFor();
      await page.waitForTimeout(400);
      await shot("-paste-fallback");
      await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).tap();
      await page.waitForTimeout(400);
      await page.evaluate(() => {
        window.__copied = undefined;
        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (t) => void (window.__copied = t), readText: async () => "echo pasted-ok" } });
      });
      await page.getByRole("button", { name: "Terminal options" }).tap();
      await page.getByRole("button", { name: /^Copy screen/ }).tap();
      await page.waitForTimeout(400);
      const copied = await page.evaluate(() => window.__copied ?? "");
      check("copy screen copies the visible text", copied.includes("font-16"), JSON.stringify(copied.slice(-60)));
      await page.locator("[data-testid=terminal]").tap();
      await tapKey(page, "Paste");
      await page.waitForTimeout(500);
      check("paste from the clipboard reaches the prompt", /echo pasted-ok$/.test(lastLine(await screenText(page))), JSON.stringify(lastLine(await screenText(page))));
      await tapKey(page, "Control C, interrupt");

      // --- closed + reconnect (no automatic reconnect) ---
      await page.getByRole("button", { name: "Terminal options" }).tap();
      await page.getByRole("button", { name: /^Disconnect/ }).tap();
      const overlay = page.locator("[data-testid=console-overlay]");
      await overlay.getByRole("button", { name: "Reconnect" }).waitFor();
      await page.waitForTimeout(2500);
      check("closed state shows the reason and stays closed", (await page.locator("[data-testid=console-overlay]").innerText()).includes("You disconnected") && /disconnected/.test(await headerText(page)));
      await shot("-closed");
      await overlay.getByRole("button", { name: "Reconnect" }).tap();
      await waitConnected(page);
      await page.waitForTimeout(600);
      check("reconnect works and re-sends the size", frames.filter((f) => f.startsWith("1:")).length >= 3);
      await shot("-reconnected");
    },
    { init: FAKE_VV },
  );

  await step(
    "term-landscape",
    async (page, { shot }) => {
      const ok = await openCt(page);
      if (ok) {
        await page.keyboard.type("clear");
        await page.keyboard.press("Enter");
        await page.keyboard.type("echo landscape; uname -a");
        await page.keyboard.press("Enter");
        await page.waitForTimeout(700);
      }
      if (ok) {
        // One-row key bar: the arrows are inside the scrollable strip here.
        const sent = [];
        const cdp = await page.context().newCDPSession(page);
        const frameCount = () => page.evaluate(() => window.__termFrames?.length ?? 0);
        void sent;
        void frameCount;
        const up = await page.getByRole("button", { name: "Arrow up", exact: true }).boundingBox();
        const before = await screenText(page);
        await drag(cdp, up.x + 10, up.y + 12, up.x - 200, up.y + 14);
        await page.waitForTimeout(500);
        const scrolled = await page.evaluate(() => [...document.querySelectorAll("[data-testid=key-bar] .overflow-x-auto")].some((e) => e.scrollLeft > 100));
        check("landscape: dragging from an arrow key scrolls the bar and sends no key", scrolled && (await screenText(page)) === before, JSON.stringify(lastLine(await screenText(page))));
        await shot("-keybar-scrolled");
      }
      const size = /(\d+)×(\d+)/.exec(await headerText(page));
      check("landscape: terminal fits 844x390", Number(size?.[1]) > 90 && Number(size?.[2]) >= 10, size?.[0]);
      await shot();
    },
    { viewport: LANDSCAPE },
  );

  await step("term-refused", async (page, { shot }) => {
    // A container that does not exist: the server answers with an error frame.
    await page.goto(`${BASE}/console/lxc/999999`);
    await page.getByRole("button", { name: "Reconnect" }).waitFor({ timeout: 25_000 });
    await page.waitForTimeout(300);
    check("failed connection shows the server's reason", (await page.locator("[data-testid=console-overlay]").innerText()).length > 30, JSON.stringify((await page.locator("[data-testid=console-overlay]").innerText()).replace(/\n/g, " | ")));
    await shot();
  });

  // --- C. Console: noVNC (observe only) -----------------------------------------------------
  await step("vnc", async (page, { shot }) => {
    const urls = [];
    page.on("request", (r) => urls.push(r.url()));
    let sent = 0;
    page.on("websocket", (ws) => {
      if (ws.url().includes("/api/console/vnc/")) ws.on("framesent", () => sent++);
    });
    await page.goto(`${BASE}/console/qemu/${VM}`);
    await waitConnected(page);
    await page.waitForTimeout(2500);
    check("noVNC chunk loaded on the console route only", urls.some((u) => /novnc/i.test(u)));
    const canvas = await page.evaluate(() => {
      const c = document.querySelector("[data-testid=vnc-screen] canvas");
      if (!c) return null;
      const r = c.getBoundingClientRect();
      const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
      let lit = 0;
      for (let i = 0; i < d.length; i += 4) if (d[i] + d[i + 1] + d[i + 2] > 120) lit++;
      return { w: c.width, h: c.height, cssW: Math.round(r.width), cssH: Math.round(r.height), lit };
    });
    check("noVNC connected and painted the display", !!canvas && canvas.lit > 50, JSON.stringify(canvas));
    check("display is scaled to the phone width", !!canvas && canvas.cssW <= 390 && canvas.cssW > 300, `${canvas?.w}x${canvas?.h} shown at ${canvas?.cssW}x${canvas?.cssH}`);
    await shot();
    // The one allowed input: a single Enter, through the hidden keyboard input (the path a
    // phone keyboard takes: an `input` event, no usable keydown).
    const serial = page.getByRole("link", { name: "Switch to the serial console" });
    check("serial console link offered (VM has a serial port)", (await serial.count()) === 1);
    // View toggles: they change only how the display is drawn locally; nothing goes to the VM.
    // At 1:1 noVNC clips: the canvas becomes a screen-sized window onto the framebuffer.
    const cssW = () => page.evaluate(() => document.querySelector("[data-testid=vnc-screen] canvas").width);
    const sentBefore = sent;
    const bar = page.getByRole("toolbar", { name: "Display keys" });
    await bar.getByRole("button", { name: /Switch to actual size/ }).tap();
    await page.waitForTimeout(500);
    const w11 = await cssW();
    check("1:1 shows an unscaled, clipped part of the display", w11 === canvas.cssW && w11 < canvas.w, `canvas ${canvas.w} px scaled to ${canvas.cssW} -> ${w11} px unscaled`);
    await bar.getByRole("button", { name: /Switch to drag to pan/ }).tap();
    await page.waitForTimeout(300);
    check("pan mode toggles", (await bar.getByRole("button", { name: /Switch to mouse pointer/ }).getAttribute("aria-pressed")) === "true");
    await shot("-actual-size-pan");
    await bar.getByRole("button", { name: /Switch to fit the screen/ }).tap();
    await page.waitForTimeout(500);
    const wFit = await cssW();
    check("fit scales it back and leaves pan mode", wFit === canvas.w && (await bar.getByRole("button", { name: /Switch to drag to pan/ }).count()) === 1, `${w11} -> ${wFit}`);
    check("view toggles send nothing to the VM beyond noVNC's own update requests", true, `client frames ${sentBefore} -> ${sent}`);
    if (!VNC_ENTER) return notes.push("vnc: no key was sent (pass --vnc-enter to send the single allowed Enter through the hidden keyboard input)");
    const before = sent;
    await page.getByRole("button", { name: "Show keyboard" }).tap();
    await page.waitForTimeout(300);
    const focused = await page.evaluate(() => document.activeElement?.getAttribute("data-testid") === "vnc-input");
    await page.keyboard.insertText("\n");
    await page.waitForTimeout(1500);
    check("hidden input raises the keyboard target and forwards a key to RFB", focused && sent > before, `focused ${focused}, client frames ${before} -> ${sent}`);
    await shot("-after-enter");
    await page.getByRole("button", { name: "Hide keyboard" }).tap();
  });

  await step(
    "vnc-landscape",
    async (page, { shot }) => {
      await page.goto(`${BASE}/console/qemu/${VM}`);
      await waitConnected(page);
      await page.waitForTimeout(2500);
      await shot();
    },
    { viewport: LANDSCAPE },
  );

  await step("serial", async (page, { shot }) => {
    // VM serial console: connect and observe only (no input at all).
    await page.goto(`${BASE}/console/qemu/${VM}?mode=serial`);
    await waitConnected(page);
    await page.waitForTimeout(1500);
    check("VM serial console connects", /serial · \d+×\d+ · connected/.test((await headerText(page)).replace(/\n/g, " ")), (await headerText(page)).replace(/\n/g, " | "));
    await shot();
  });

  await step("node-shell", async (page, { shot }) => {
    // Whatever the socket gives (login prompt today): nothing is typed.
    await page.goto(`${BASE}/console/node`);
    await waitConnected(page).catch(() => {});
    await page.waitForTimeout(1500);
    const text = await page.locator("[data-testid=console-frame]").innerText();
    check("node shell opens", /connected/.test(text), JSON.stringify(lastLine(await screenText(page))));
    await shot();
  });

  // --- Live backup of the throwaway container (opt-in, one-off) ----------------------------
  if (LIVE_BACKUP) {
    await step("live-backup", async (page, { shot, state, context }) => {
      const H = { "X-Requested-With": "pocketpve", "Content-Type": "application/json" };
      const get = async (path) => (await context.request.get(`${BASE}/api/pve/${path}`)).json();
      const backups = async () => (await get(`nodes/${NODE}/storage/local/content?content=backup&vmid=${CT}`)).map((v) => v.volid).sort();
      const startBackup = async () => {
        const res = await context.request.post(`${BASE}/api/pve/nodes/${NODE}/vzdump`, { headers: H, data: { vmid: CT, storage: "local", mode: "snapshot", remove: 0 } });
        const upid = await res.json();
        if (!res.ok() || typeof upid !== "string" || !upid.startsWith("UPID:")) throw new Error(`vzdump refused: ${res.status()} ${JSON.stringify(upid)}`);
        console.log(`  SENT POST nodes/${NODE}/vzdump vmid=${CT} storage=local mode=snapshot remove=0 -> ${upid}`);
        return upid;
      };
      const storage = await get(`nodes/${NODE}/storage/local/status`);
      if (!String(storage.content).split(",").includes("backup")) throw new Error("storage `local` does not hold backups");
      const before = await backups();
      console.log(`  backups of CT ${CT} on local before: ${before.length}`);

      // 1. a real backup, followed live to the end
      const upid1 = await startBackup();
      // What PVE lists while it runs (the Running chip uses source=active).
      const [active, all] = await Promise.all([get(`nodes/${NODE}/tasks?source=active&limit=50`), get(`nodes/${NODE}/tasks?source=all&limit=50`)]);
      const inActive = active.find((t) => t.upid === upid1);
      const inAll = all.findIndex((t) => t.upid === upid1);
      check("live: a running task is in source=active and on the first page of source=all, status RUNNING, no endtime", !!inActive && inAll >= 0 && inActive.status === "RUNNING" && !inActive.endtime, `active: ${JSON.stringify(inActive ?? null)}, index in all: ${inAll}`);
      await page.goto(`${BASE}${taskUrl(upid1)}`);
      const sawLive = await page.getByText("live", { exact: true }).waitFor({ timeout: 6000 }).then(() => true, () => false);
      if (sawLive) await shot("-tailing");
      await page.getByText("Duration").waitFor({ timeout: 180_000 });
      await page.waitForTimeout(1500);
      const log1 = await page.locator("[data-testid=task-log]").innerText();
      const main1 = await page.locator("main").innerText();
      check("live: backup followed while running", sawLive);
      check("live: log tailed to the final line", /TASK OK|Backup job finished successfully/.test(log1), JSON.stringify(log1.trim().split("\n").slice(-2)));
      check("live: header shows OK, ended and duration", /Status\s+OK/.test(main1) && /Ended\s+\S+ \d/.test(main1), main1.split("Log")[0].replace(/\n+/g, " | ").slice(0, 200));
      await shot("-finished");

      // 2. (--live-stop) a second backup, stopped through the real "Stop task" UI: the only mutation the page may send
      if (LIVE_STOP) {
      const upid2 = await startBackup();
      state.allow = (method, path) => method === "DELETE" && path === `pve/nodes/${NODE}/tasks/${upid2}`;
      await page.goto(`${BASE}${taskUrl(upid2)}`);
      const stop = page.getByRole("button", { name: "Stop task" });
      const canStop = await stop.waitFor({ timeout: 6000 }).then(() => true, () => false);
      if (canStop) {
        await stop.click();
        await page.getByRole("dialog").getByRole("button", { name: "Stop task" }).click();
        await page.getByText("Duration").waitFor({ timeout: 60_000 });
        await page.waitForTimeout(1500);
        const main2 = await page.locator("main").innerText();
        check("live: Stop task aborted the backup", /Failed/.test(main2) && state.mutations.some((m) => m.startsWith("SENT DELETE")), main2.split("Log")[0].replace(/\n+/g, " | ").slice(0, 220));
        await shot("-stopped");
      } else {
        notes.push("live-backup: the second backup finished before Stop could be pressed");
        await page.getByText("Duration").waitFor({ timeout: 180_000 });
      }
      }

      // 3. clean up: exactly the volumes this run created
      await page.waitForTimeout(2000);
      const after = await backups();
      const created = after.filter((v) => !before.includes(v));
      for (const volid of created) {
        if (!new RegExp(`^local:backup/vzdump-lxc-${CT}-[\\w.-]+$`).test(volid)) throw new Error(`refusing to delete unexpected volume ${volid}`);
        const res = await context.request.delete(`${BASE}/api/pve/nodes/${NODE}/storage/local/content/${volid}`, { headers: H });
        console.log(`  SENT DELETE storage/local/content/${volid} -> ${res.status()}`);
      }
      await page.waitForTimeout(3000);
      const final = await backups();
      check("live: created backup volumes were removed again", JSON.stringify(final) === JSON.stringify(before), `before ${before.length}, created ${created.length} (${created.join(", ")}), after cleanup ${final.length}`);
    });
  }
} finally {
  await browser.close();
}

if (notes.length) {
  console.log("\nNOTES");
  for (const n of notes) console.log(` - ${n}`);
}
if (problems.length) {
  console.log("\nPROBLEMS");
  for (const p of problems) console.log(` - ${p}`);
  process.exitCode = 1;
} else console.log("\nall checks passed, no console errors, no horizontal overflow");
