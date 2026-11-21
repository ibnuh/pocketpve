// Screenshots + checks of the terminal key bar layouts, fully mocked (no server, no host).
//
//   PORT=9 node node_modules/vite/bin/vite.js --host 127.0.0.1 --port 5199 --strictPort   (vite only; PORT=9
//                                                  points its /api proxy at a closed port)
//   node web/scripts/shots-keybar.mjs --base=http://localhost:5199 --out=shots/keybar
//
// Every /api request is answered by this script (fixtures.mjs); the terminal websocket is a
// fake that says "ready", prints a prompt and records what the key bar sends. Nothing
// reaches a Proxmox host. For each layout, portrait 390x844 and landscape 844x390, dark and
// light, it saves a screenshot and checks the geometry: keys at least 34 px wide, no
// overlapping keys, no cut-off labels, ↑ centred over ↓, no fixed key repeated in a strip.
// Then it drives the keys (Shift, the pad) and checks the bytes, the sticky modifiers and
// that the terminal keeps focus.
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import * as fx from "./fixtures.mjs";

const arg = (name, fallback) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(hit.indexOf("=") + 1) : fallback;
};
const BASE = arg("base", "http://localhost:5199");
const OUT = arg("out", "shots/keybar");
const ONLY = arg("only", "");
mkdirSync(OUT, { recursive: true });

function chromePath() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const cache = join(homedir(), ".cache", "ms-playwright");
  for (const d of readdirSync(cache).filter((d) => /^chromium-\d+$/.test(d)).sort().reverse()) {
    const p = join(cache, d, "chrome-linux64", "chrome");
    if (existsSync(p)) return p;
  }
  throw new Error("No Chromium; set CHROME_PATH");
}

const LAYOUTS = ["classic", "laptop", "compact", "split", "pad"];
const FIXED = ["esc", "tab", "shift", "ctrl", "alt", "left", "up", "down", "right"];
const PORTRAIT = { width: 390, height: 844 };
const LANDSCAPE = { width: 844, height: 390 };

const problems = [];
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `: ${detail}` : ""}`);
  if (!ok) problems.push(`${name}${detail ? `: ${detail}` : ""}`);
};

const json = (route, body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

const browser = await chromium.launch({ executablePath: chromePath() });

/** A page with the mocks, the theme and the key layout set before the app starts. */
async function open(viewport, theme, layout, extraPrefs = {}, text = undefined) {
  const context = await browser.newContext({ viewport, deviceScaleFactor: 2, isMobile: true, hasTouch: true, colorScheme: theme, serviceWorkers: "block" });
  const frames = [];
  await context.route("**/api/**", async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname.replace(/^\/api\//, "");
    if (req.method() !== "GET") return json(route, { message: "blocked by shots-keybar.mjs" }, 403);
    if (path === "auth/me") return json(route, fx.me);
    if (path === "pve/cluster/resources") return json(route, fx.resources());
    if (path === `pve/nodes/${fx.NODE}/status`) return json(route, fx.nodeStatus);
    if (path === "pve/cluster/tasks") return json(route, fx.tasks());
    return json(route, { message: `no mock for ${path}` }, 404);
  });
  await context.routeWebSocket(/\/api\/console\/term/, (ws) => {
    ws.onMessage((m) => {
      if (typeof m !== "string") return;
      const hit = /^0:\d+:([\s\S]*)$/.exec(m);
      if (hit) frames.push(hit[1]);
    });
    ws.send(JSON.stringify({ type: "ready" }));
    ws.send(Buffer.from("root@pve:~# ", "utf8"));
  });
  await context.addInitScript(
    ([theme, prefs, text]) => {
      if (sessionStorage.getItem("shots-init")) return;
      sessionStorage.setItem("shots-init", "1");
      localStorage.setItem("pp-theme", theme);
      if (text) localStorage.setItem("pp-text", text);
      localStorage.setItem("pp-term-prefs", JSON.stringify(prefs));
    },
    [theme, { v: 1, keyLayout: layout, ...extraPrefs }, text],
  );
  const page = await context.newPage();
  page.on("pageerror", (e) => problems.push(`page error: ${e.message}`));
  await page.goto(`${BASE}/console/node`);
  await page.locator('[data-testid="key-bar"]:not(.pointer-events-none)').waitFor({ timeout: 20_000 });
  await page.waitForTimeout(400);
  return { context, page, frames };
}

/** Geometry of the bar, measured in the page. */
const measure = (page) =>
  page.evaluate((FIXED) => {
    const bar = document.querySelector('[data-testid="key-bar"]');
    const layout = bar.dataset.layout;
    const rect = (el) => el.getBoundingClientRect();
    const keys = [...bar.querySelectorAll("button[data-key]")];
    const inStrip = (el) => !!el.closest('[data-testid="key-strip"]');
    const fixed = keys.filter((k) => !inStrip(k));
    const issues = [];
    for (const k of keys) {
      const r = rect(k);
      if (r.width < 34 - 0.01) issues.push(`${k.dataset.key} is ${r.width.toFixed(1)} px wide`);
      const label = k.querySelector("span") ?? k;
      if (label.scrollWidth > label.clientWidth || k.scrollWidth > k.clientWidth) issues.push(`${k.dataset.key} label cut off`);
    }
    const boxes = [...fixed.map((k) => ({ name: k.dataset.key, r: rect(k) })), ...[...bar.querySelectorAll('[data-testid="key-strip"], [data-testid="swipe-pad"]')].map((s, i) => ({ name: `${s.dataset.testid}${i}`, r: rect(s) }))];
    for (let i = 0; i < boxes.length; i++)
      for (let j = i + 1; j < boxes.length; j++) {
        const a = boxes[i].r;
        const b = boxes[j].r;
        const ox = Math.min(a.right, b.right) - Math.max(a.left, b.left);
        const oy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
        if (ox > 0.5 && oy > 0.5) issues.push(`${boxes[i].name} overlaps ${boxes[j].name}`);
      }
    const vw = document.documentElement.clientWidth;
    for (const b of boxes) if (b.r.right > vw + 0.5 || b.r.left < -0.5) issues.push(`${b.name} off screen`);
    const up = fixed.find((k) => k.dataset.key === "up");
    const down = fixed.find((k) => k.dataset.key === "down");
    let upOverDown;
    if (up && down) {
      const u = rect(up);
      const d = rect(down);
      upOverDown = { dx: Math.abs(u.left + u.width / 2 - (d.left + d.width / 2)), above: u.bottom <= d.top + 0.5 };
    }
    const stripFixed = layout === "classic" ? [] : keys.filter((k) => inStrip(k) && FIXED.includes(k.dataset.key)).map((k) => k.dataset.key);
    return { layout, issues, upOverDown, stripFixed, height: rect(bar).height, fixedIds: fixed.map((k) => k.dataset.key) };
  }, FIXED);

// --- screenshots + geometry ------------------------------------------------------------------
for (const layout of LAYOUTS) {
  for (const [orient, viewport] of [
    ["portrait", PORTRAIT],
    ["landscape", LANDSCAPE],
  ]) {
    for (const theme of ["dark", "light"]) {
      const name = `${layout}-${orient}-${theme}`;
      if (ONLY && !name.includes(ONLY)) continue;
      // The other layouts get a list that includes their fixed keys (and Shift), to prove
      // they are filtered out of the strips; classic keeps the default bar.
      const keys = layout === "classic" ? undefined : ["esc", "tab", "shift", "ctrl", "alt", "left", "down", "up", "right", "snippets", "paste", "ctrl-c", "ctrl-d", "s:|", "s:/", "s:-", "s:~", "home", "end", "pgup", "pgdn", "f1"];
      const { context, page } = await open(viewport, theme, layout, { keys });
      await page.screenshot({ path: `${OUT}/${name}.png` });
      await page.getByTestId("key-bar").screenshot({ path: `${OUT}/${name}-bar.png` });
      const m = await measure(page);
      const expected = orient === "landscape" && layout !== "classic" ? "compact" : layout;
      check(`${name}: layout drawn`, m.layout === expected, `${m.layout}, bar ${m.height.toFixed(0)} px`);
      check(`${name}: geometry`, m.issues.length === 0, m.issues.join("; "));
      check(`${name}: no fixed key in a strip`, m.stripFixed.length === 0, m.stripFixed.join(","));
      if (m.upOverDown && m.layout !== "split" && m.layout !== "classic") check(`${name}: ↑ centred over ↓`, m.upOverDown.dx < 0.5 && m.upOverDown.above, JSON.stringify(m.upOverDown));
      await context.close();
    }
  }
}

// Large text: the tight fixed keys (split, compact) must still hold their labels.
if (!ONLY || ONLY === "large") {
  for (const layout of ["split", "compact", "laptop", "pad"]) {
    const { context, page } = await open(PORTRAIT, "dark", layout, {}, "large");
    await page.getByTestId("key-bar").screenshot({ path: `${OUT}/${layout}-portrait-large-text-bar.png` });
    const m = await measure(page);
    check(`${layout} portrait, large text: geometry`, m.issues.length === 0, m.issues.join("; "));
    await context.close();
  }
}

// --- behaviour -----------------------------------------------------------------------------
if (!ONLY || ONLY === "behaviour") {
  const { context, page, frames } = await open(PORTRAIT, "dark", "split");
  // Focus the terminal like a tap would, then check it keeps focus through key presses.
  await page.locator(".xterm-helper-textarea").focus();
  const focused = () => page.evaluate(() => document.activeElement?.classList.contains("xterm-helper-textarea") ?? false);
  const tapKey = async (id) => {
    const box = await page.locator(`[data-testid="key-bar"] button[data-key="${id}"]`).first().boundingBox();
    await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
    await page.waitForTimeout(60);
  };
  const last = () => frames.at(-1);
  const shiftPressed = () => page.locator('button[data-key="shift"]').getAttribute("aria-pressed");

  await tapKey("shift");
  check("Shift shows as active", (await shiftPressed()) === "true");
  await tapKey("tab");
  check("Shift+Tab sends ESC [ Z", last() === "\x1b[Z", JSON.stringify(last()));
  check("Shift clears after use", (await shiftPressed()) === "false");
  await tapKey("shift");
  await tapKey("up");
  check("Shift+↑ sends CSI 1;2A", last() === "\x1b[1;2A", JSON.stringify(last()));
  await tapKey("shift");
  await tapKey("ctrl");
  await tapKey("right");
  check("Ctrl+Shift+→ sends CSI 1;6C", last() === "\x1b[1;6C", JSON.stringify(last()));
  await tapKey("shift");
  await page.keyboard.type("q");
  await page.waitForTimeout(60);
  check("Shift + typed letter sends it uppercased", last() === "Q", JSON.stringify(last()));
  check("Shift cleared after typing", (await shiftPressed()) === "false");
  // A key in the strip (visible without scrolling): raw bytes, the sticky Shift stays armed.
  await tapKey("shift");
  await tapKey("ctrl-c");
  check("strip key ^C sends its raw byte", last() === "\x03", JSON.stringify(last()));
  check("terminal keeps focus through the key presses", await focused());
  await context.close();

  // The pad
  const pad = await open(PORTRAIT, "dark", "pad");
  const p = pad.page;
  await p.locator(".xterm-helper-textarea").focus();
  const box = await p.getByTestId("swipe-pad").boundingBox();
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  const n0 = pad.frames.length;
  await p.touchscreen.tap(cx, box.y + 6);
  await p.waitForTimeout(80);
  check("pad: tap on the top edge sends ↑ once", pad.frames.slice(n0).join("|") === "\x1b[A", JSON.stringify(pad.frames.slice(n0)));
  const n1 = pad.frames.length;
  await p.touchscreen.tap(cx, cy);
  await p.waitForTimeout(80);
  check("pad: tap in the centre sends nothing", pad.frames.length === n1);
  // Drag right from the centre and hold: one → at once, then repeats.
  const n2 = pad.frames.length;
  await p.mouse.move(cx, cy);
  await p.mouse.down();
  await p.mouse.move(cx + 30, cy + 3, { steps: 4 });
  await p.waitForTimeout(900);
  await p.mouse.up();
  const sent = pad.frames.slice(n2);
  check("pad: drag right sends → and repeats while held", sent.length >= 3 && sent.every((f) => f === "\x1b[C"), `${sent.length} frames`);
  const n3 = pad.frames.length;
  await p.waitForTimeout(300);
  check("pad: repeat stops on release", pad.frames.length === n3);
  // An edge press that drifts the same way past the threshold sends the arrow once.
  const n4 = pad.frames.length;
  await p.mouse.move(cx, box.y + 8);
  await p.mouse.down();
  await p.mouse.move(cx, box.y + 8 - 14, { steps: 3 });
  await p.waitForTimeout(150);
  await p.mouse.up();
  check("pad: edge press + same-way drift sends one key", pad.frames.length - n4 === 1, JSON.stringify(pad.frames.slice(n4)));
  // A real touch drag (touch-none + pointer capture): repeats while held, stops on release.
  const cdp = await pad.context.newCDPSession(p);
  const touch = (type, x, y) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x, y, id: 1 }] });
  const n5 = pad.frames.length;
  await touch("touchStart", cx, cy);
  for (let i = 1; i <= 5; i++) {
    await touch("touchMove", cx, cy + i * 7);
    await p.waitForTimeout(16);
  }
  await p.waitForTimeout(900);
  await touch("touchEnd");
  const tsent = pad.frames.slice(n5);
  check("pad: touch drag down sends ↓ and repeats while held", tsent.length >= 3 && tsent.every((f) => f === "\x1b[B"), `${tsent.length} frames`);
  const n6 = pad.frames.length;
  await p.waitForTimeout(300);
  check("pad: touch repeat stops on release", pad.frames.length === n6);

  // Sticky modifier on the pad
  const tb = await p.locator('button[data-key="shift"]').first().boundingBox();
  await p.touchscreen.tap(tb.x + tb.width / 2, tb.y + tb.height / 2);
  await p.waitForTimeout(60);
  await p.touchscreen.tap(cx - box.width / 2 + 6, cy);
  await p.waitForTimeout(80);
  check("pad: arrows take the sticky Shift", pad.frames.at(-1) === "\x1b[1;2D", JSON.stringify(pad.frames.at(-1)));
  check("pad: terminal keeps focus", await p.evaluate(() => document.activeElement?.classList.contains("xterm-helper-textarea") ?? false));
  const a11y = await p.getByRole("group", { name: /Arrow pad/ }).getByRole("button").allTextContents();
  check("pad: four arrow buttons for assistive tech", a11y.length === 4, a11y.join(", "));
  await pad.context.close();
}

// --- settings picker -------------------------------------------------------------------------
if (!ONLY || ONLY === "settings") {
  for (const theme of ["dark", "light"]) {
    const { context, page } = await open(PORTRAIT, theme, "laptop");
    await page.goto(`${BASE}/settings`);
    await page.getByRole("button", { name: /Terminal settings/ }).click();
    const dialog = page.getByRole("dialog", { name: "Terminal settings" });
    await dialog.waitFor();
    await dialog.getByRole("tab", { name: "Key bar" }).click();
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${OUT}/settings-${theme}.png` });
    const radios = dialog.getByRole("radiogroup", { name: "Key layout" }).getByRole("radio");
    check(`settings ${theme}: five layout choices`, (await radios.count()) === 5);
    await radios.filter({ hasText: "Pad" }).click();
    const stored = await page.evaluate(() => JSON.parse(localStorage.getItem("pp-term-prefs")).keyLayout);
    check(`settings ${theme}: picking a layout stores it`, stored === "pad", stored);
    const narrow = await page.evaluate(() => {
      const g = document.querySelector('[role="radiogroup"][aria-label="Key layout"]');
      return [...g.querySelectorAll('[role="radio"]')].filter((r) => r.scrollWidth > r.clientWidth + 1 || r.getBoundingClientRect().height < 44).length;
    });
    check(`settings ${theme}: options fit and are touch-sized`, narrow === 0, `${narrow} bad`);
    await context.close();
  }
}

await browser.close();
console.log(problems.length ? `\n${problems.length} problem(s):\n- ${problems.join("\n- ")}` : "\nAll checks passed.");
process.exitCode = problems.length ? 1 : 0;
