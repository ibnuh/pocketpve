// Live check of the terminal preferences on the node shell (kind=node, SSH-backed).
//
//   node --env-file=.env web/scripts/shots-term-prefs.mjs --base=http://localhost:5187 --out=shots/term-prefs
//
// SAFETY: every non-GET /api/pve/ request is blocked. Only harmless commands are typed in the
// node shell: `clear`, `echo ...` and `hostname`. Nothing changes the host.
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";

const arg = (name, fallback) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(hit.indexOf("=") + 1) : fallback;
};
const BASE = arg("base", "http://localhost:5173");
const OUT = arg("out", "shots/term-prefs");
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

const problems = [];
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `: ${detail}` : ""}`);
  if (!ok) problems.push(name);
};

const browser = await chromium.launch({ executablePath: chromePath() });
const context = await browser.newContext({
  viewport: { width: 390, height: 844 },
  deviceScaleFactor: 2,
  isMobile: true,
  hasTouch: true,
  colorScheme: "dark",
});
const page = await context.newPage();
const fontRequests = [];
page.on("request", (r) => {
  // Font files only: in dev, `?url` imports are JS modules that merely export the path.
  if (/\.woff2$/.test(new URL(r.url()).pathname) && r.resourceType() !== "script" && !new URL(r.url()).search)
    fontRequests.push({ url: r.url(), at: Date.now() });
});
const blocked = [];
await page.route("**/api/pve/**", (route) => {
  const req = route.request();
  if (req.method() !== "GET") {
    blocked.push(`${req.method()} ${req.url()}`);
    return route.fulfill({ status: 403, contentType: "application/json", body: '{"message":"blocked by shots-term-prefs"}' });
  }
  return route.fallback();
});

// --- login ---------------------------------------------------------------------------------
const pw = process.env.APP_PASSWORD;
if (!pw) throw new Error("APP_PASSWORD missing: run with node --env-file=.env");
await page.goto(`${BASE}/`);
const field = page.locator("#password");
const nav = page.getByRole("navigation", { name: "Main" });
await field.or(nav).first().waitFor({ timeout: 20_000 });
if (await field.isVisible()) {
  await field.fill(pw);
  await page.getByRole("button", { name: "Sign in" }).click();
}
await nav.waitFor({ timeout: 15_000 });

// Start from defaults plus one custom key and one snippet, written the way the app stores them.
await page.evaluate(() => {
  localStorage.removeItem("pp-term-prefs");
  localStorage.setItem("pp-term-font", "14"); // legacy size, must be migrated
});

// --- Settings entry ------------------------------------------------------------------------
await page.goto(`${BASE}/settings`);
await page.getByRole("button", { name: /Terminal settings/ }).click();
await page.getByRole("dialog", { name: "Terminal settings" }).waitFor();
await page.waitForTimeout(400);
await page.screenshot({ path: `${OUT}/01-settings-look.png` });
const migrated = await page.evaluate(() => document.querySelector('[data-testid="term-preview"]')?.style.fontSize);
check("legacy text size migrated", migrated === "14px", migrated);

// --- console ---------------------------------------------------------------------------------
await page.goto(`${BASE}/console/node`);
const termEl = page.getByTestId("terminal");
await termEl.locator(".xterm-rows").waitFor({ timeout: 20_000 });
await page.getByText("connected", { exact: false }).first().waitFor({ timeout: 20_000 });
await page.waitForTimeout(1500);

const rowsText = () =>
  page.evaluate(() => [...document.querySelectorAll('[data-testid="terminal"] .xterm-rows > div')].map((d) => d.textContent.replace(/ /g, " ").trimEnd()));
const typeLine = async (text) => {
  await termEl.click();
  await page.keyboard.type(text);
  await page.keyboard.press("Enter");
};
const waitLine = async (exact, ms = 8000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if ((await rowsText()).some((l) => l.trim() === exact)) return true;
    await page.waitForTimeout(200);
  }
  return false;
};
const termState = () =>
  page.evaluate(() => {
    const host = document.querySelector('[data-testid="terminal"]');
    const rows = host.querySelector(".xterm-rows");
    const detail = document.querySelector('[data-testid="console-frame"] header [role="status"]')?.textContent ?? "";
    const cursor = host.querySelector(".xterm-cursor");
    return {
      hostBg: getComputedStyle(host).backgroundColor,
      // xterm paints the theme background on its scrollable element / viewport.
      viewportBg: [".xterm-viewport", ".xterm-scrollable-element", ".xterm-screen", ".xterm"]
        .map((sel) => host.querySelector(sel))
        .filter(Boolean)
        .map((el) => getComputedStyle(el).backgroundColor)
        .find((c) => c !== "rgba(0, 0, 0, 0)" && c !== "rgb(0, 0, 0)") ?? "none",
      font: getComputedStyle(rows).fontFamily,
      fontSize: getComputedStyle(rows).fontSize,
      cursorClass: cursor?.className ?? "",
      helperClass: host.querySelector(".xterm")?.className ?? "",
      size: (/(\d+)×(\d+)/.exec(detail) ?? []).slice(1).join("x"),
    };
  });

await typeLine("clear");
await page.waitForTimeout(500);
await typeLine("echo before-$((40+2))");
check("shell answers", await waitLine("before-42"));
const before = await termState();
console.log("before", before);
await page.screenshot({ path: `${OUT}/02-terminal-default.png` });

// Open the terminal menu -> Terminal settings, change scheme, font and cursor.
await page.getByRole("button", { name: "Terminal options" }).click();
await page.getByRole("button", { name: /Terminal settings/ }).click();
const sheet = page.getByRole("dialog", { name: "Terminal settings" });
await sheet.waitFor();
const fontsBefore = fontRequests.length;
await sheet.getByRole("radio", { name: "Glacier" }).click();
await sheet.getByLabel("Font").selectOption("jetbrains");
await sheet.getByRole("button", { name: "Increase size" }).click();
await sheet.getByRole("button", { name: "Increase size" }).click();
await sheet.getByRole("radio", { name: "Underline" }).click();
await page.waitForTimeout(1200);
await page.screenshot({ path: `${OUT}/03-sheet-from-terminal.png` });
check("font fetched only after choosing it", fontsBefore === 0 && fontRequests.length >= 1, `${fontsBefore} -> ${fontRequests.length}`);
check(
  "fonts are same-origin",
  fontRequests.every((r) => new URL(r.url).origin === new URL(BASE).origin),
  fontRequests.map((r) => new URL(r.url).pathname).join(", "),
);

// Behaviour tab.
await sheet.getByRole("tab", { name: "Behaviour" }).click();
await page.waitForTimeout(300);
await page.screenshot({ path: `${OUT}/04-behaviour.png` });

// Key bar tab: add a custom key that types `echo pocketpve-key`.
await sheet.getByRole("tab", { name: "Key bar" }).click();
await sheet.getByLabel("Label").fill("pv");
await sheet.getByLabel("Sends").fill("echo pocketpve-key\\r");
await sheet.getByRole("button", { name: "Add key" }).click();
// Move it up once so the reorder controls are exercised.
const rowsCount = await sheet.getByTestId("bar-key").count();
await sheet.getByRole("button", { name: "Move pv (custom key) up" }).click();
await page.waitForTimeout(300);
const order = await page.evaluate(() => JSON.parse(localStorage.getItem("pp-term-prefs")).keys.slice(-2));
check("custom key added and moved up", order[0]?.startsWith("c:") && rowsCount > 0, JSON.stringify(order));
await sheet.getByTestId("bar-key").last().scrollIntoViewIfNeeded();
await page.screenshot({ path: `${OUT}/05-keybar-editor.png` });

// Snippets tab: add `echo pocketpve-ok` with Enter.
await sheet.getByRole("tab", { name: "Snippets" }).click();
await sheet.getByRole("button", { name: "New snippet" }).click();
await sheet.getByLabel("Name").fill("Say OK <b>bold?</b>");
await sheet.getByLabel("Command").fill("echo pocketpve-ok");
await sheet.getByRole("button", { name: "Save snippet" }).click();
await page.waitForTimeout(300);
await page.screenshot({ path: `${OUT}/06-snippets.png` });
check("snippet name rendered as text", (await sheet.getByText("Say OK <b>bold?</b>").count()) === 1);

await sheet.getByRole("button", { name: "Close" }).click();
await page.waitForTimeout(800);
await termEl.click(); // focused: the inactive cursor is drawn as an outline
await page.waitForTimeout(600);

const after = await termState();
console.log("after", after);
check("scheme applied (background)", after.hostBg === "rgb(46, 52, 64)" && after.viewportBg === "rgb(46, 52, 64)", `${after.hostBg} / ${after.viewportBg}`);
check("font family applied", after.font.includes("PP JetBrains Mono"), after.font);
check("font size applied", after.fontSize === "16px", after.fontSize);
check("cursor style applied", /underline/.test(after.cursorClass) || /underline/.test(after.helperClass), after.cursorClass);
check("terminal refit (cols x rows changed)", before.size !== "" && after.size !== "" && before.size !== after.size, `${before.size} -> ${after.size}`);

// Custom key on the key bar.
const bar = page.getByTestId("key-bar");
await typeLine("clear");
await page.waitForTimeout(400);
const customKey = bar.getByRole("button", { name: "pv (custom key)" });
await customKey.scrollIntoViewIfNeeded();
await customKey.tap();
check("custom key output", await waitLine("pocketpve-key"));

// Snippet from the key bar.
await bar.getByRole("button", { name: "Snippets" }).scrollIntoViewIfNeeded();
await bar.getByRole("button", { name: "Snippets" }).tap();
const picker = page.getByRole("dialog", { name: "Snippets" });
await picker.waitFor();
await page.screenshot({ path: `${OUT}/07-snippet-picker.png` });
await picker.getByTestId("snippet").first().click();
check("snippet output (exact line)", await waitLine("pocketpve-ok"));
await page.waitForTimeout(500);
await page.screenshot({ path: `${OUT}/08-terminal-after.png` });

// The resize reached the server: the pty size equals the header's cols x rows.
await typeLine("clear");
await page.waitForTimeout(400);
await typeLine("stty size");
{
  const st = await termState();
  const [cols, rows] = st.size.split("x");
  check("pty size matches the terminal", await waitLine(`${rows} ${cols}`), `${st.size}`);
}

// Ligatures: does the DOM renderer join => != -> with JetBrains Mono? (screenshot to compare)
await typeLine("echo '=> != -> 0O 1lI'");
await page.waitForTimeout(600);
await termEl.screenshot({ path: `${OUT}/10-ligature-sample.png` });

// Bell: flashes once, and a re-render (sticky Ctrl toggled twice) does not replay it.
await typeLine("printf '\\a'");
await page.getByTestId("bell-flash").waitFor({ timeout: 5000 }).then(
  () => check("visual bell flashes", true),
  () => check("visual bell flashes", false),
);
await page.waitForTimeout(700);
const ctrl = bar.getByRole("button", { name: "Control (applies to the next key)" });
await ctrl.tap();
await ctrl.tap();
await page.waitForTimeout(100);
const replays = await page.evaluate(
  () => document.querySelector('[data-testid="bell-flash"]')?.getAnimations().filter((a) => a.playState === "running").length ?? -1,
);
check("bell flash does not replay on re-render", replays === 0, String(replays));

// Pinch to zoom: two fingers moving apart make the text bigger.
{
  const box = await termEl.boundingBox();
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  const cdp = await context.newCDPSession(page);
  const pts = (d) => [
    { x: cx - d, y: cy, id: 1 },
    { x: cx + d, y: cy, id: 2 },
  ];
  const sizeBefore = (await termState()).fontSize;
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: pts(40) });
  for (const d of [55, 70, 85, 100]) {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: pts(d) });
    await page.waitForTimeout(50);
  }
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await page.waitForTimeout(600);
  const sizeAfter = (await termState()).fontSize;
  check("pinch zoom enlarges the text", parseFloat(sizeAfter) > parseFloat(sizeBefore), `${sizeBefore} -> ${sizeAfter}`);
  await page.screenshot({ path: `${OUT}/11-after-pinch.png` });
  // Back to 16 px for the rest.
  await page.evaluate(() => {
    const p = JSON.parse(localStorage.getItem("pp-term-prefs"));
    p.fontSize = 16;
    localStorage.setItem("pp-term-prefs", JSON.stringify(p));
  });
}

// Match app theme in light mode.
await page.evaluate(() => {
  const p = JSON.parse(localStorage.getItem("pp-term-prefs"));
  p.scheme = "app";
  localStorage.setItem("pp-term-prefs", JSON.stringify(p));
  localStorage.setItem("pp-theme", "light");
});
await page.reload();
await termEl.locator(".xterm-rows").waitFor({ timeout: 20_000 });
await page.waitForTimeout(2500);
await typeLine("hostname");
await page.waitForTimeout(800);
const light = await termState();
check("font persists after reload", light.font.includes("PP JetBrains Mono"), light.font);
check("match app theme (light)", light.hostBg === "rgb(241, 243, 245)", light.hostBg);
await page.screenshot({ path: `${OUT}/09-match-app-light.png` });
await page.evaluate(() => localStorage.setItem("pp-theme", "dark"));

// Narrowest supported phone: 360 px.
await page.setViewportSize({ width: 360, height: 780 });
await page.reload();
await termEl.locator(".xterm-rows").waitFor({ timeout: 20_000 });
await page.waitForTimeout(2000);
await page.screenshot({ path: `${OUT}/12-terminal-360.png` });
await page.getByRole("button", { name: "Terminal options" }).click();
await page.getByRole("button", { name: /Terminal settings/ }).click();
await sheet.waitFor();
await sheet.getByRole("tab", { name: "Key bar" }).click();
await page.waitForTimeout(300);
const overflow = await page.evaluate(() => {
  const d = document.querySelector("[data-sheet-panel]");
  return d ? d.scrollWidth - d.clientWidth : -1;
});
check("settings sheet fits 360 px", overflow === 0, String(overflow));
await page.screenshot({ path: `${OUT}/13-keybar-360.png` });
await sheet.getByRole("tab", { name: "Look" }).click();
await page.waitForTimeout(300);
await page.screenshot({ path: `${OUT}/14-look-360.png` });

check("no PVE mutation attempted", blocked.length === 0, blocked.join(", "));
await browser.close();
console.log(problems.length ? `\n${problems.length} problem(s): ${problems.join("; ")}` : "\nall checks passed");
process.exit(problems.length ? 1 : 0);
