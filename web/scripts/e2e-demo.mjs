// The in-browser demo, end to end, at phone width against the static files of site/demo:
// stop a guest and watch its task, take a snapshot, edit memory, run `qm list` in the
// terminal, reload (state kept), reset (state back to the seed). Asserts that the page made
// no request to any other origin, none to /api and opened no websocket.
//
//   pnpm build:demo && node web/scripts/e2e-demo.mjs
//
// Options: --out=shots/e2e-demo (screenshots), --site=<dir containing demo/>, --headed,
// --only=start,typing or --skip=start (parts: see the end)
//
// It serves the static files itself (serveDemoSite in lib.mjs). Nothing here talks to a
// PocketPVE server or a Proxmox host.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { arg, checker, chosenParts, chromePath, serveDemoSite, stillBox, TERMINAL_IN_DOM } from "./lib.mjs";

const OUT = arg("out", "shots/e2e-demo");
mkdirSync(OUT, { recursive: true });

const { origin: ORIGIN, close } = await serveDemoSite();

// --- checks -------------------------------------------------------------------------------
const { problems, check } = checker();

const browser = await chromium.launch({ executablePath: chromePath(), args: TERMINAL_IN_DOM, headless: !arg("headed", false) });
const foreign = [];
const apiCalls = [];
const sockets = [];
const errors = [];
const BASE = `${ORIGIN}/pocketpve/demo/`;

/** A phone of its own. A fresh context is a fresh demo: its state lives in the browser's storage. */
async function phone() {
  const context = await browser.newContext({ viewport: { width: 412, height: 915 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, colorScheme: "dark" });
  context.on("request", (r) => {
    const u = new URL(r.url());
    if (u.protocol === "data:" || u.protocol === "blob:") return;
    if (u.origin !== ORIGIN) foreign.push(r.url());
    else if (/\/api\//.test(u.pathname)) apiCalls.push(r.url());
  });
  context.on("page", (p) => {
    p.on("websocket", (ws) => sockets.push(ws.url()));
    p.on("pageerror", (e) => errors.push(e.message));
    p.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  });
  const page = await context.newPage();
  const shot = (name) => page.screenshot({ path: join(OUT, `${name}.png`) });
  const step = async (name, fn) => {
    const started = Date.now();
    try {
      await fn();
      check(name, true, `${((Date.now() - started) / 1000).toFixed(1)} s`);
    } catch (e) {
      check(name, false, String(e?.message ?? e).split("\n")[0]);
      await shot(`fail-${name.replace(/\W+/g, "-")}`).catch(() => {});
    }
  };
  return {
    context,
    page,
    shot,
    step,
    go: (route) => page.goto(`${BASE}#${route}`),
    dialog: () => page.getByRole("dialog"),
    nav: () => page.getByRole("navigation", { name: "Main" }),
  };
}

/** The first load, then the screens opened from it. */
async function start() {
  const { context, page, shot, step } = await phone();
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

  await step("1b switching hosts shows no placeholders and keeps the tab bar", async () => {
    const cards = page.getByRole("button", { name: /Open this host/ });
    const strip = page.getByRole("navigation", { name: "Hosts" });
    await cards.nth(1).waitFor();
    await page.waitForTimeout(2500); // the hosts are loaded ahead one second after the start
    await filledIn(() => cards.nth(0).click(), /home/);
    await filledIn(() => strip.getByRole("button", { name: /lab/ }).click(), /lab/);
    await filledIn(() => strip.getByRole("button", { name: /home/ }).click(), /home/);
  });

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
  await context.close();
}

/** What is changed is kept until the demo is reset: the steps build on each other. */
async function changes() {
  const { context, page, go, shot, dialog, step } = await phone();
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

  await step("2b a double tap on a confirm button acts once", async () => {
    await go("/guests/lxc/113");
    await page.getByRole("group", { name: "Power" }).getByRole("button", { name: /^Stop/ }).click();
    await dialog().getByRole("button", { name: "Stop CT 113" }).waitFor();
    await page.waitForTimeout(400); // it has slid in
    // Taps whatever is under the finger in every frame until the sheet is gone.
    const taken = await page.evaluate(() => new Promise((resolve) => {
      const button = [...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === "Stop CT 113");
      let n = 0;
      const tap = () => {
        if (!button.isConnected) return resolve(n);
        const r = button.getBoundingClientRect();
        const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
        if (!button.disabled && button.contains(hit)) {
          n++;
          hit.click();
        }
        requestAnimationFrame(tap);
      };
      tap();
    }));
    if (taken !== 1) throw new Error(`it took ${taken} taps`);
  });

  await step("3 takes a snapshot", async () => {
    await go("/guests/lxc/112?tab=snapshots");
    await page.getByRole("button", { name: "Take snapshot" }).first().click();
    await dialog().getByLabel("Name").fill("e2e-snap");
    await dialog().getByRole("button", { name: "Take snapshot" }).click();
    await page.getByText("e2e-snap").first().waitFor({ timeout: 15_000 });
    await shot("3-snapshot");
  });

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

  await step("5 runs qm list in the terminal", async () => {
    await go("/console/node");
    await page.getByText("connected").first().waitFor({ timeout: 15_000 });
    await page.locator(".xterm-helper-textarea").focus();
    await page.keyboard.type("qm list");
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => /\b100 opnsense\s+running/.test(document.querySelector(".xterm-rows")?.textContent ?? ""), null, { timeout: 10_000 });
    await shot("5-terminal");
  });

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

  await step("e1 a snapshot without RAM shows no stray 0", async () => {
    await go("/guests/lxc/112?tab=snapshots");
    await page.getByRole("button", { name: /pre-upgrade/ }).click();
    const text = await dialog().innerText();
    if (/· 0\b/.test(text)) throw new Error(text.split("\n").slice(0, 3).join(" | "));
    await page.keyboard.press("Escape");
    await dialog().waitFor({ state: "detached" });
  });
  await context.close();
}

/** Values typed into steppers. */
async function typing() {
  const { context, page, go, dialog, step } = await phone();
  await step("e2 a stepper value can be typed, in the unit shown", async () => {
    await go("/guests/new/vm");
    const disk = page.getByRole("group", { name: "Disk size" });
    const field = disk.getByRole("textbox");
    await field.tap();
    if ((await field.inputValue()) !== "32") throw new Error(`editing shows ${await field.inputValue()}`);
    await page.keyboard.type("100"); // replaces: the value is selected
    await page.keyboard.press("Enter");
    if ((await field.inputValue()) !== "100 GiB") throw new Error(`disk is ${await field.inputValue()}`);
    const mem = page.getByRole("group", { name: "Memory" }).getByRole("textbox");
    await mem.fill("6");
    await page.getByRole("group", { name: "Cores" }).getByRole("textbox").tap(); // leaving applies it
    if ((await mem.inputValue()) !== "6 GiB") throw new Error(`memory is ${await mem.inputValue()}`);
    await go("/guests/lxc/112?tab=config");
    await page.getByRole("button", { name: "Edit" }).first().tap();
    const cores = dialog().getByRole("group", { name: "Cores" }).getByRole("textbox");
    const before = await cores.inputValue();
    await cores.fill("7");
    await page.keyboard.press("Escape"); // the old value, the sheet stays
    if ((await cores.inputValue()) !== before) throw new Error(`Escape left ${await cores.inputValue()}`);
    await cores.press("Enter");
    // Save directly from the field: the typed value counts.
    await cores.fill("3");
    // The button still reads "No changes": the tap on it applies the value first, then saves.
    const save = await stillBox(dialog().getByRole("button", { name: "No changes" }));
    await page.touchscreen.tap(save.x + save.width / 2, save.y + save.height / 2);
    await dialog().waitFor({ state: "detached", timeout: 10_000 });
    await page.getByRole("button", { name: "Edit" }).first().tap();
    if ((await cores.inputValue()) !== "3") throw new Error(`saved ${await cores.inputValue()}`);
    await cores.fill(before);
    await cores.press("Enter");
    await dialog().getByRole("button", { name: /^Save/ }).tap();
    await dialog().waitFor({ state: "detached", timeout: 10_000 });
  });
  await context.close();
}

/** Back and the scrim with sheets open, with CloseWatcher and without it (Safari). */
async function sheets(watcher) {
  const { context, page: p, step } = await phone();
  await step(`e3 Back closes the sheet and typing is kept (${watcher ? "with" : "without"} CloseWatcher)`, async () => {
    await p.addInitScript((keep) => {
      if (!keep) return void delete window.CloseWatcher;
      const Real = window.CloseWatcher;
      window.CloseWatcher = class extends Real {
        constructor() {
          super();
          window.__watcher = this;
        }
      };
    }, watcher);
    const sheet = p.getByRole("dialog").last(); // a menu that is sliding out is still there
    const gone = () => p.waitForFunction(() => !document.querySelector('[role="dialog"]'), null, { timeout: 5000 });
    const hashIs = async (want) => {
      // A blocked Back lands on the previous hash first and React Router calls history.go(1)
      // asynchronously; wait for it to return, then check it stays put.
      await p.waitForFunction((w) => location.hash === w, want, { timeout: 5000 }).catch(() => {});
      await p.waitForTimeout(250);
      const got = new URL(p.url()).hash;
      if (got !== want) throw new Error(`at ${got}, wanted ${want}`);
    };
    // What Android's Back does: CloseWatcher takes it where there is one, else history does.
    const back = () => (watcher ? p.evaluate(() => window.__watcher.requestClose()) : p.goBack());
    const scrim = () => p.touchscreen.tap(200, 40);
    await p.goto(BASE);
    await p.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Guests" }).tap();
    await p.getByRole("link", { name: /jellyfin/ }).first().tap();
    const guest = "#/guests/lxc/112";
    const reboot = p.getByRole("group", { name: "Power" }).getByRole("button", { name: /^Reboot/ });
    await reboot.tap();
    await sheet.waitFor();
    await back();
    await gone();
    await hashIs(guest);
    // The browser's own Back button, in any browser.
    await reboot.tap();
    await sheet.waitFor();
    await p.goBack();
    await gone();
    await hashIs(guest);
    // A menu, then its confirmation: Back closes the confirmation, nothing else.
    await p.getByRole("button", { name: "Power actions" }).tap();
    await sheet.getByRole("button", { name: /^Reboot/ }).tap();
    await sheet.getByRole("button", { name: "Reboot CT 112" }).waitFor();
    await back();
    await gone();
    await hashIs(guest);
    // Typed text survives the scrim and Back.
    await p.getByRole("button", { name: "Add", exact: true }).tap();
    const note = sheet.locator("textarea");
    await note.fill("typed on the phone");
    await stillBox(note);
    await scrim();
    await sheet.getByText("Discard changes?").waitFor({ timeout: 3000 });
    await back();
    await hashIs(guest);
    if (watcher) {
      await p.goBack();
      await hashIs(guest);
    }
    await sheet.getByRole("button", { name: "Keep editing" }).tap();
    if ((await note.inputValue()) !== "typed on the phone") throw new Error("the note was lost");
    await note.fill(""); // back to what it was: nothing to ask about
    await back();
    await gone();
    await hashIs(guest);
    await p.getByRole("button", { name: "Add", exact: true }).tap();
    await note.fill("again");
    await back();
    await sheet.getByRole("button", { name: "Discard" }).tap();
    await gone();
    await hashIs(guest);
    // With no sheet, history is as before.
    await p.goBack();
    await hashIs("#/guests");
    await p.goForward();
    await hashIs(guest);
    await p.goBack();
    await hashIs("#/guests");
  });
  await context.close();
}

/** Drafts of the new guest forms. */
async function forms() {
  const { context, page: p, step } = await phone();
  await step("e4 the new guest forms keep what was set while you fetch a template or ISO", async () => {
    const nav = p.getByRole("navigation", { name: "Main" });
    const open = async (kind) => {
      await nav.getByRole("link", { name: "Guests" }).tap();
      await p.getByRole("button", { name: "New guest" }).tap();
      const choice = p.getByRole("dialog").getByRole("button", { name: kind });
      // While the sheet slides in, the tap can land on the row below.
      await stillBox(choice);
      await choice.tap();
    };
    await p.goto(BASE);
    await open(/New container/);
    // The suggested id arrives a moment after the form, on every visit.
    const suggestedId = async () => {
      const field = p.getByLabel("VMID");
      await p.waitForFunction((el) => el.value !== "", await field.elementHandle());
      return field.inputValue();
    };
    const vmid = await suggestedId();
    await p.getByLabel("Hostname").fill("kept");
    await p.getByLabel("Root password").fill("secret123");
    const disk = p.getByRole("group", { name: "Disk size" }).getByRole("textbox");
    await disk.fill("100");
    await disk.press("Enter");
    await p.getByRole("link", { name: "More templates" }).tap();
    await p.getByRole("heading", { level: 1, name: /templates/i }).waitFor();
    await p.getByRole("button", { name: "Back", exact: true }).tap();
    await p.getByRole("button", { name: "Start over" }).waitFor();
    const seen = [await p.getByLabel("Hostname").inputValue(), await p.getByLabel("Root password").inputValue(), await disk.inputValue(), await suggestedId()];
    if (seen.join() !== ["kept", "secret123", "100 GiB", vmid].join()) throw new Error(`came back with ${seen.join()}`);
    const stored = await p.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }]));
    if (stored.includes("secret123")) throw new Error("the password reached storage");
    // The other form has its own draft, and the tab bar is a way out too.
    await open(/New virtual machine/);
    if (await p.getByRole("button", { name: "Start over" }).count()) throw new Error("an untouched form offers Start over");
    await p.getByLabel("Name (optional)").fill("kept-vm");
    await p.getByRole("link", { name: "ISO images" }).tap();
    await p.getByRole("heading", { level: 1, name: /ISO/ }).waitFor();
    await p.goBack();
    if ((await p.getByLabel("Name (optional)").inputValue()) !== "kept-vm") throw new Error("the VM name was lost");
    await open(/New container/);
    await p.getByRole("button", { name: "Start over" }).tap();
    if ((await p.getByLabel("Hostname").inputValue()) !== "") throw new Error("Start over kept the hostname");
    if ((await disk.inputValue()) !== "8 GiB") throw new Error(`Start over left ${await disk.inputValue()}`);
  });
  await context.close();
}

/** Why a guest is stopped, and where hosts are added. */
async function reasons() {
  const { context, page, go, dialog, step } = await phone();
  await step("e5 a stopped guest says why, and the line leads to the task", async () => {
    const why = (text) => page.getByRole("link", { name: text });
    await go("/guests/qemu/104");
    await why(/Start failed .* QEMU exited with code 1/).tap();
    await page.getByText("Exit status").waitFor();
    await go("/guests/lxc/112"); // running: nothing to explain
    await page.getByRole("group", { name: "Power" }).waitFor();
    if (await why(/Start failed|Shut down .* by|Stopped .* by/).count()) throw new Error("a running guest has the line");
    await page.getByRole("group", { name: "Power" }).getByRole("button", { name: /^Shutdown/ }).tap();
    await stillBox(dialog().getByRole("button", { name: "Shutdown CT 112" }));
    await dialog().getByRole("button", { name: "Shutdown CT 112" }).tap();
    await why(/Shut down .* by /).waitFor({ timeout: 20_000 });
    await page.getByRole("button", { name: /^Start/ }).first().tap();
    await page.getByRole("button", { name: /^Shutdown/ }).waitFor({ timeout: 20_000 });
    // The alert of a failed task opens the task.
    await go("/alerts");
    await page.getByRole("button", { name: /Start VM 104 failed/ }).first().tap();
    await page.getByText("Exit status").waitFor();
  });

  await step("e6 Settings says where hosts are added", async () => {
    await go("/settings?section=connection");
    await page.getByText(/Hosts are added on the server/).waitFor();
  });
  await context.close();
}

/** Search past the screen's own data: each step starts where the one before ended. */
async function search() {
  const { context, page, go, shot, nav, step } = await phone();
  // Search past the screen's own data. The demo answers in the page and marks each time it is asked.
  const askedForAddresses = () => page.evaluate(() => performance.getEntriesByName("guest-find:addresses").length);
  const switcher = () => page.getByRole("combobox", { name: /Go to a guest or page/ });
  const at = (hash) => page.waitForURL((u) => u.hash === `#${hash}`, { timeout: 10_000 });

  await step("e7 search finds another host's guest, and Back returns to this host", async () => {
    await go("/?view=host");
    await page.reload();
    await nav().waitFor();
    await page.getByRole("button", { name: /^(Search|Go to)/ }).first().tap();
    await switcher().fill("jelly");
    await page.getByRole("option", { name: /jellyfin-lab.*lab · CT 212/ }).waitFor();
    if (!(await page.evaluate(() => performance.getEntriesByName("guest-find").length))) throw new Error("the other hosts were not asked");
    if (await askedForAddresses()) throw new Error("a name asked for addresses");
    await switcher().fill("k3s");
    const hit = page.getByRole("option", { name: /k3s-agent.*lab · CT 214/ });
    await hit.waitFor();
    await shot("e7-switcher-other-host");
    await hit.tap();
    await at("/guests/lxc/214");
    await page.getByRole("heading", { name: "k3s-agent" }).waitFor();
    await page.goBack();
    await at("/?view=host");
    await page.getByRole("button", { name: /^(Search|Go to)/ }).first().tap();
    await switcher().fill("jelly");
    // Home is the host at hand again: its own guest leads, without a host's name.
    await page.getByRole("option", { name: /^(running )?jellyfin CT 112$/i }).first().waitFor();
    await page.getByRole("option", { name: /jellyfin-lab.*lab/ }).waitFor();
    await page.keyboard.press("Escape");
  });

  await step("e8 an address finds the guest, in the switcher and on Guests", async () => {
    await page.getByRole("button", { name: /^(Search|Go to)/ }).first().tap();
    await switcher().fill("");
    const before = await askedForAddresses();
    await switcher().pressSequentially("10.20.0.96", { delay: 30 });
    await page.getByRole("option", { name: /^(running )?jellyfin 10\.20\.0\.96 CT 112$/i }).waitFor();
    const times = (await askedForAddresses()) - before;
    if (times !== 1) throw new Error(`asked for addresses ${times} times`);
    await shot("e8-switcher-address");
    await page.keyboard.press("Escape");
    await nav().getByRole("link", { name: "Guests" }).tap();
    const box = page.getByRole("searchbox", { name: "Search guests" });
    await box.fill("10.20.0.96");
    await page.getByRole("button", { name: /jellyfin.*10\.20\.0\.96/ }).or(page.getByRole("link", { name: /jellyfin.*10\.20\.0\.96/ })).first().waitFor();
    await shot("e8-guests-address");
    await box.fill("k3s");
    await page.getByRole("heading", { name: "On other hosts" }).waitFor();
    if (await page.getByText("No guest matches").count()) throw new Error("the matches stand below an empty state");
    await shot("e8-guests-other-host");
    await box.blur();
    await page.waitForURL(/q=k3s/);
    await page.getByRole("button", { name: /k3s-agent/ }).tap();
    await at("/guests/lxc/214");
    await page.getByRole("heading", { name: "k3s-agent" }).waitFor();
    await page.goBack();
    await at("/guests?q=k3s");
    await page.getByRole("heading", { name: "On other hosts" }).waitFor(); // still the home host's list
    // The demo's third host is switched off: a search that finds nothing says it was left out.
    await box.fill("no-such-guest");
    await page.getByText("offsite is not answering, so it was not searched.").waitFor();
    await shot("e8-guests-not-searched");
    await box.fill("");
  });

  await step("e9 on All hosts every host is searched alike, and Back returns there", async () => {
    await nav().getByRole("link", { name: "Home" }).tap();
    await at("/?view=host");
    await page.getByRole("button", { name: /^All/ }).first().tap();
    await at("/");
    await page.getByRole("button", { name: /^(Search|Go to)/ }).first().tap();
    await switcher().fill("jelly");
    await page.getByRole("option", { name: /(?<!: )jellyfin home · CT 112/ }).waitFor();
    await shot("e9-all-hosts");
    if (await page.getByText("On other hosts").count()) throw new Error("a host came first");
    await page.getByRole("option", { name: /jellyfin-lab lab · CT 212/ }).tap();
    await at("/guests/lxc/212");
    await page.getByRole("heading", { name: "jellyfin-lab" }).waitFor();
    await page.goBack();
    await at("/");
    const host = await page.evaluate(() => localStorage.getItem("pocketpve.host"));
    if (host !== "home") throw new Error(`Back left the host at ${host}`);
  });
  await context.close();
}

/** A host that gives no answer, and a deep link. */
async function hostDown() {
  const { context, page, go, shot, dialog, step } = await phone();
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

  await step("a VM lists its filesystems, fullest first", async () => {
    await go("/guests/qemu/103");
    const section = page.locator("section", { has: page.getByRole("heading", { name: "Filesystems" }) });
    await section.getByRole("meter", { name: "/var/lib/docker" }).waitFor({ timeout: 10_000 });
    const first = await section.getByRole("meter").first().getAttribute("aria-label");
    if (first !== "/var/lib/docker") throw new Error(`fullest is ${first}`);
    await section.getByRole("button", { name: /^Show all \d+$/ }).click();
    await section.getByRole("meter", { name: "/home" }).waitFor();
  });

  // A deep link opened fresh, at the other mount point.
  await step("deep link under another sub-path", async () => {
    const p2 = await context.newPage();
    await p2.goto(`${ORIGIN}/demo/#/guests/qemu/101?tab=summary`);
    await p2.getByText("homeassistant").first().waitFor({ timeout: 15_000 });
    await p2.close();
  });
  await context.close();
}

/** Watching a screen. */
async function motion() {
  const { context, page, go, step } = await phone();
  await step("with reduced motion a tab strip jumps to the chosen tab", async () => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await go("/guests/lxc/112");
    await page.getByRole("tab", { name: "Summary" }).waitFor();
    // Pressed from the page: Playwright would scroll the tab into view itself first.
    const [early, late] = await page.evaluate(async () => {
      const list = document.querySelector('[role="tablist"]');
      const frame = () => new Promise((r) => requestAnimationFrame(r));
      [...list.querySelectorAll('[role="tab"]')].at(-1).click();
      // The first place the strip is seen to move to.
      for (let i = 0; i < 300 && list.scrollLeft === 0; i++) await frame();
      const early = list.scrollLeft;
      await new Promise((r) => setTimeout(r, 800));
      return [early, list.scrollLeft];
    });
    // A glide starts a few pixels in. A jump is (nearly) there at once; a count may then widen a tab.
    if (late === 0 || early < late * 0.6) throw new Error(`first moved to ${early}, ${late} in the end`);
  });

  await step("text twice as large fits in the header", async () => {
    await go("/guests");
    await page.getByRole("heading", { level: 1, name: "Guests" }).waitFor();
    await page.evaluate(() => document.documentElement.style.setProperty("--text-scale", "2"));
    const spill = await page.evaluate(() => {
      const h1 = document.querySelector("h1");
      const row = h1.closest("header").firstElementChild.getBoundingClientRect();
      const text = h1.parentElement.parentElement.getBoundingClientRect();
      return Math.round(Math.max(row.top - text.top, text.bottom - row.bottom));
    });
    await page.evaluate(() => document.documentElement.style.removeProperty("--text-scale"));
    if (spill > 0) throw new Error(`${spill}px outside the header`);
  });

  await step("the Licences link is 44px to touch", async () => {
    await go("/settings");
    const link = page.getByRole("link", { name: "Licences" });
    await link.scrollIntoViewIfNeeded();
    const missed = await link.evaluate((a) => {
      a.scrollIntoView({ block: "center" });
      const r = a.getBoundingClientRect();
      const [x, y] = [r.x + r.width / 2, r.y + r.height / 2];
      return [-21, 21].filter((dy) => document.elementFromPoint(x, y + dy) !== a);
    });
    if (missed.length) throw new Error(`no hit at ${missed.join(", ")}px from its middle`);
  });
  await context.close();
}

async function idle() {
  const { context, page, go, step } = await phone();
  // Watching a screen: a poll moves the usage bars without animating them. A width transition
  // costs a layout per frame for every bar, dozens after each poll; without one it is one or two.
  await step("idle usage bars cost no layout", async () => {
    await go("/guests");
    await page.getByRole("meter").first().waitFor();
    await page.waitForTimeout(2000);
    const cdp = await context.newCDPSession(page);
    await cdp.send("Performance.enable");
    const layouts = async () => (await cdp.send("Performance.getMetrics")).metrics.find((m) => m.name === "LayoutCount").value;
    const before = await layouts();
    await page.waitForTimeout(11_000); // two polls
    const n = (await layouts()) - before;
    await cdp.detach();
    await page.goto(BASE);
    if (n > 20) throw new Error(`${n} layouts in 11 s of idle`);
  });
  await context.close();
}

const PARTS = { start, changes, typing, sheetsWatcher: () => sheets(true), sheetsHistory: () => sheets(false), forms, reasons, search, hostDown, motion, idle };
const parts = chosenParts(PARTS);
// Alone: it watches every frame, and a slow machine turns its tap into a long press.
if (parts.includes("start")) await start();
await Promise.all(parts.filter((p) => p !== "start").map((p) => PARTS[p]()));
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
