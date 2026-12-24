// The in-browser demo, end to end, at phone width against the static files of site/demo:
// stop a guest and watch its task, take a snapshot, edit memory, run `qm list` in the
// terminal, reload (state kept), reset (state back to the seed). Asserts that the page made
// no request to any other origin, none to /api and opened no websocket.
//
//   pnpm build:demo && node web/scripts/e2e-demo.mjs
//
// Options: --out=shots/e2e-demo (screenshots), --site=<dir containing demo/>, --headed
//
// It serves the static files itself (serveDemoSite in lib.mjs). Nothing here talks to a
// PocketPVE server or a Proxmox host.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { arg, chromePath, serveDemoSite } from "./lib.mjs";

const OUT = arg("out", "shots/e2e-demo");
mkdirSync(OUT, { recursive: true });

const { origin: ORIGIN, close } = await serveDemoSite();

// --- checks -------------------------------------------------------------------------------
const problems = [];
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `: ${detail}` : ""}`);
  if (!ok) problems.push(name);
};

const browser = await chromium.launch({ executablePath: chromePath(), headless: !arg("headed", false) });
const context = await browser.newContext({ viewport: { width: 412, height: 915 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, colorScheme: "dark" });
const foreign = [];
const apiCalls = [];
const sockets = [];
context.on("request", (r) => {
  const u = new URL(r.url());
  if (u.protocol === "data:" || u.protocol === "blob:") return;
  if (u.origin !== ORIGIN) foreign.push(r.url());
  else if (/\/api\//.test(u.pathname)) apiCalls.push(r.url());
});
const page = await context.newPage();
page.on("websocket", (ws) => sockets.push(ws.url()));
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
page.on("console", (m) => m.type() === "error" && errors.push(m.text()));

const BASE = `${ORIGIN}/pocketpve/demo/`;
const go = (route) => page.goto(`${BASE}#${route}`);
const shot = (name) => page.screenshot({ path: join(OUT, `${name}.png`) });
const dialog = () => page.getByRole("dialog");
const step = async (name, fn) => {
  try {
    await fn();
    check(name, true);
  } catch (e) {
    check(name, false, String(e?.message ?? e).split("\n")[0]);
    await shot(`fail-${name.replace(/\W+/g, "-")}`).catch(() => {});
  }
};

// 1. Load.
await step("1 loads the demo with its badge", async () => {
  await page.goto(BASE);
  await page.getByRole("navigation", { name: "Main" }).waitFor({ timeout: 15_000 });
  await page.getByTestId("demo-badge").waitFor();
  await page.getByText("All hosts").first().waitFor();
  await shot("1-home");
});

/** Records every frame from `act` until the screen titled `title` stands: how many titles were
 *  shown, the most placeholders at once, whether the tab bar stayed, and how far things jumped. */
const watch = async (act, title) => {
  await page.evaluate(() => {
    const w = (window.__watch = { titles: [], placeholders: 0, shift: 0, first: "", tags: new Set(), on: true, nav: document.querySelector('nav[aria-label="Main"]') });
    w.shifts = new PerformanceObserver((list) => list.getEntries().forEach((e) => (w.shift += e.value)));
    w.shifts.observe({ type: "layout-shift" });
    const frame = () => {
      if (!w.on) return;
      const h1 = document.querySelector("h1")?.textContent;
      if (w.titles.at(-1) !== h1) {
        w.titles.push(h1);
        w.first = document.querySelector("main")?.innerText.replace(/\s+/g, " ") ?? "";
      }
      const tag = [...document.querySelectorAll("main span")].find((e) => !e.children.length && e.textContent === "media")?.parentElement;
      if (tag) w.tags.add(getComputedStyle(tag).backgroundColor);
      w.placeholders = Math.max(w.placeholders, document.querySelectorAll("main .animate-skeleton").length);
      requestAnimationFrame(frame);
    };
    frame();
  });
  await act();
  await page.getByRole("heading", { level: 1, name: title }).waitFor();
  await page.waitForTimeout(400);
  const seen = await page.evaluate(() => {
    const w = window.__watch;
    w.on = false;
    w.shifts.disconnect();
    return { titles: w.titles.length, placeholders: w.placeholders, shift: w.shift, first: w.first, tags: [...w.tags], sameNav: w.nav === document.querySelector('nav[aria-label="Main"]') };
  });
  if (seen.titles !== 2 || !seen.sameNav) throw new Error(`${title}: ${JSON.stringify(seen)}`);
  return seen;
};
const filledIn = async (act, title) => {
  const seen = await watch(act, title);
  if (seen.placeholders) throw new Error(`${title}: ${JSON.stringify(seen)}`);
  return seen;
};

// 1b. Opening a host and switching between hosts: one change on screen, no placeholders.
await step("1b switching hosts shows no placeholders and keeps the tab bar", async () => {
  const cards = page.getByRole("button", { name: /Open this host/ });
  const strip = page.getByRole("navigation", { name: "Hosts" });
  await cards.nth(1).waitFor();
  await page.waitForTimeout(2500); // the hosts are loaded ahead one second after the start
  await filledIn(() => cards.nth(0).click(), /home/);
  await filledIn(() => strip.getByRole("button", { name: /lab/ }).click(), /lab/);
  await filledIn(() => strip.getByRole("button", { name: /home/ }).click(), /home/);
});

// 1c. The other screens, opened for the first time: filled in, and nothing jumps.
await step("1c screens open filled in the first time", async () => {
  const nav = page.getByRole("navigation", { name: "Main" });
  await page.waitForTimeout(3000); // the nav bar's screens are loaded ahead once Home is quiet
  for (const [label, title] of [["Storage", /Storage/], ["Tasks", /Tasks/], ["Node", /proxmox/], ["Guests", /Guests/]]) {
    const { shift, tags } = await filledIn(() => nav.getByRole("link", { name: label }).click(), title);
    if (label === "Guests" && tags.length !== 1) throw new Error(`the colour of a tag changed: ${tags.join(", ") || "no tag seen"}`);
    if (shift > 0.02) throw new Error(`${label} jumped by ${shift.toFixed(3)}`);
  }
  // A guest is read on the tap, but its usage is known from the list.
  const { first, shift } = await watch(() => page.getByRole("link", { name: /jellyfin/ }).first().click({ delay: 80 }), /jellyfin/);
  if (!/CPU [\d.]+ ?%/.test(first)) throw new Error(`the first frame has no usage: ${first.slice(0, 200)}`);
  if (shift > 0.02) throw new Error(`the guest's page jumped by ${shift.toFixed(3)}`);
  await page.goto(BASE);
});

// 2. Stop a running guest; the task runs, finishes, and the status flips.
let memBefore;
await step("2 stops CT 112 through a task and the status flips", async () => {
  await go("/guests/lxc/112");
  await page.getByText("running", { exact: true }).first().waitFor();
  await page.getByRole("group", { name: "Power" }).getByRole("button", { name: /^Stop/ }).click();
  await dialog().getByRole("button", { name: "Stop CT 112" }).click();
  // The task pill above the nav: running, then done.
  await page.locator('[aria-label^="Stop jellyfin: running"]').waitFor({ timeout: 5000 });
  await shot("2-task-running");
  await page.locator('[aria-label^="Stop jellyfin: done"]').waitFor({ timeout: 15_000 });
  await page.getByText("stopped", { exact: true }).first().waitFor({ timeout: 10_000 });
  await shot("2-stopped");
});

// 3. Snapshot.
await step("3 takes a snapshot", async () => {
  await go("/guests/lxc/112?tab=snapshots");
  await page.getByRole("button", { name: "Take snapshot" }).first().click();
  await dialog().getByLabel("Name").fill("e2e-snap");
  await dialog().getByRole("button", { name: "Take snapshot" }).click();
  await page.getByText("e2e-snap").first().waitFor({ timeout: 15_000 });
  await shot("3-snapshot");
});

// 4. Memory.
let memAfter;
await step("4 edits memory", async () => {
  await go("/guests/lxc/112?tab=config");
  await page.getByRole("button", { name: "Edit" }).first().click();
  const mem = dialog().getByRole("group", { name: "Memory" });
  memBefore = (await mem.locator("output").textContent()).trim();
  await mem.getByRole("button", { name: "Increase" }).click();
  memAfter = (await mem.locator("output").textContent()).trim();
  if (memAfter === memBefore) throw new Error(`memory did not change (${memBefore})`);
  await dialog().getByRole("button", { name: /^Save/ }).click();
  await dialog().waitFor({ state: "detached", timeout: 10_000 });
  await page.getByText(memAfter, { exact: true }).first().waitFor({ timeout: 10_000 });
  await shot("4-memory");
});

// 5. Terminal.
await step("5 runs qm list in the terminal", async () => {
  await go("/console/node");
  await page.getByText("connected").first().waitFor({ timeout: 15_000 });
  await page.locator(".xterm-helper-textarea").focus();
  await page.keyboard.type("qm list");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => /\b100 opnsense\s+running/.test(document.querySelector(".xterm-rows")?.textContent ?? ""), null, { timeout: 10_000 });
  await shot("5-terminal");
});

// 6. Reload: everything is still there.
await step("6 keeps the state across a reload", async () => {
  await go("/guests/lxc/112?tab=snapshots");
  await page.reload();
  await page.getByText("e2e-snap").first().waitFor({ timeout: 15_000 });
  await page.getByText("stopped", { exact: true }).first().waitFor();
  await go("/guests/lxc/112?tab=config");
  await page.getByText(memAfter, { exact: true }).first().waitFor({ timeout: 10_000 });
  await go("/activity");
  await page.getByText("Stopped CT 112 jellyfin on home").first().waitFor({ timeout: 10_000 });
});

// 7. Reset: back to the seed.
await step("7 reset brings back the initial state", async () => {
  await go("/settings");
  await page.getByRole("button", { name: "Reset demo" }).click();
  await dialog().getByRole("button", { name: "Reset demo" }).click();
  await page.getByText("Demo reset").first().waitFor({ timeout: 10_000 });
  await go("/guests/lxc/112?tab=snapshots");
  await page.getByText("pre-upgrade").first().waitFor({ timeout: 15_000 });
  if (await page.getByText("e2e-snap").count()) throw new Error("the snapshot survived the reset");
  await page.getByText("running", { exact: true }).first().waitFor();
  await go("/guests/lxc/112?tab=config");
  await page.getByText(memBefore, { exact: true }).first().waitFor({ timeout: 10_000 });
  await page.reload();
  await page.getByText(memBefore, { exact: true }).first().waitFor({ timeout: 10_000 });
  await shot("7-reset");
});

// Trouble: a host that gives no answer (the demo's "offsite" is switched off).
await step("8 a screen of a switched-off host says so and leads away from it", async () => {
  await go("/guests");
  const menu = () => page.getByRole("button", { name: /^Host .*Switch host$/ }).click();
  await menu();
  await dialog().getByRole("button", { name: /^offsite/ }).click();
  const block = page.getByTestId("host-down");
  await block.getByText("offsite is not answering").waitFor({ timeout: 5000 });
  await block.getByRole("button", { name: "Send wake packet to offsite" }).waitFor();
  await block.getByRole("button", { name: "Retry" }).waitFor();
  await shot("8-host-down");
  await page.getByRole("main").getByRole("button", { name: "home" }).click();
  await page.getByRole("link", { name: /jellyfin/ }).first().waitFor({ timeout: 5000 });
});

// A deep link opened fresh, at the other mount point.
await step("deep link under another sub-path", async () => {
  const p2 = await context.newPage();
  await p2.goto(`${ORIGIN}/demo/#/guests/qemu/101?tab=summary`);
  await p2.getByText("homeassistant").first().waitFor({ timeout: 15_000 });
  await p2.close();
});

check("no request left the origin", foreign.length === 0, foreign.slice(0, 5).join(", "));
check("no request to /api (the backend is in the page)", apiCalls.length === 0, apiCalls.slice(0, 5).join(", "));
check("no websocket", sockets.length === 0, sockets.join(", "));
check("no page or console errors", errors.length === 0, errors.slice(0, 3).join(" | "));

await browser.close();
close();
if (problems.length) {
  console.log(`\n${problems.length} failed`);
  process.exit(1);
}
console.log("\nall passed");
