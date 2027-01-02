// The desktop layout of the in-browser demo with a mouse, against the static files of
// site/demo: the guest table (sorting, "/" search, action dialog, row links), the sidebar's
// host switcher, the icon rail below the breakpoint, scrollbars that move nothing, Ctrl+K, actions on several guests, the console without and with its key
// bar (and a phone, which keeps it), the guest list in an older browser, and no page overflow or page error on any screen.
//
//   pnpm build:demo && pnpm e2e:desktop
//
// Options: --out=shots/e2e-desktop (screenshots), --site=<dir containing demo/>, --headed,
// --only=table,bulk (parts: see the end), --timeout=5000 (ms per action, to fail sooner)
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { arg, checker, chosenParts, chromePath, serveDemoSite, TERMINAL_IN_DOM } from "./lib.mjs";

const OUT = arg("out", "shots/e2e-desktop");
mkdirSync(OUT, { recursive: true });

const TIMEOUT = Number(arg("timeout", 30_000));

const { origin: ORIGIN, close } = await serveDemoSite();
const BASE = `${ORIGIN}/demo/`;

// --- checks -------------------------------------------------------------------------------
const { problems, check } = checker();
const step = async (page, name, fn) => {
  try {
    await fn();
    check(name, true);
  } catch (e) {
    check(name, false, String(e?.message ?? e).split("\n")[0]);
    await page.screenshot({ path: join(OUT, `fail-${name.replace(/\W+/g, "-")}.png`) }).catch(() => {});
  }
};
/** Retries `read` until it gives `want`; the failure names what it gave instead. */
const expect = async (what, read, want, timeout = 20_000) => {
  const end = Date.now() + timeout;
  for (;;) {
    const got = await read();
    if (got === want) return;
    if (Date.now() > end) throw new Error(`${what}: expected ${JSON.stringify(want)}, got ${JSON.stringify(got)}`);
    await new Promise((r) => setTimeout(r, 50));
  }
};

// Headless hides scrollbars; a desktop with a mouse has them, and the layout has to cope.
const browser = await chromium.launch({ executablePath: chromePath(), args: TERMINAL_IN_DOM, headless: !arg("headed", false), ignoreDefaultArgs: ["--hide-scrollbars"] });
const errors = [];
/** A fresh context is a fresh demo: its state lives in the browser's storage. */
async function open(options = { viewport: { width: 1440, height: 900 } }) {
  const context = await browser.newContext({ colorScheme: "dark", ...options });
  context.setDefaultTimeout(TIMEOUT); // a busy machine is slow, not broken
  context.on("weberror", (e) => errors.push(`${e.page()?.url()}: ${e.error().message}`));
  context.on("console", (m) => m.type() === "error" && errors.push(`${m.page()?.url()}: ${m.text()}`));
  const page = await context.newPage();
  return { context, page };
}

const hash = (page) => new URL(page.url()).hash;
const dialog = (page) => page.getByRole("dialog");
// By content, not by cell position: a column may be added in front of the name.
const guestRows = (page) => page.locator(":is(tbody tr, .guest-row)").filter({ has: page.getByRole("link") });
const guestRow = (page, name) => guestRows(page).filter({ has: page.getByRole("link", { name, exact: true }) });
const hostSwitch = (page) => page.getByRole("button", { name: /Switch host$/ });
const keyBarEsc = (page) => page.getByRole("button", { name: /^Esc/ });
const terminalText = (page, pattern) =>
  page.waitForFunction((source) => new RegExp(source).test(document.querySelector(".xterm-rows")?.textContent ?? ""), pattern.source);

// --- guest table --------------------------------------------------------------------------
async function table() {
  const { context, page } = await open();
  const search = page.locator('input[aria-label="Search guests"]');
  const actions = page.getByRole("button", { name: "Actions for pihole", exact: true });
  const searchFocused = () => search.evaluate((el) => el === document.activeElement);
  await page.goto(`${BASE}#/guests`);

  await step(page, "table: the CPU header sorts both ways, in the URL", async () => {
    const header = page.getByRole("columnheader", { name: "CPU", exact: true });
    await header.getByRole("button").click();
    await expect("aria-sort", () => header.getAttribute("aria-sort"), "descending");
    await expect("URL has sort=cpu", () => /[?&]sort=cpu\b/.test(hash(page)), true);
    await header.getByRole("button").click();
    await expect("aria-sort", () => header.getAttribute("aria-sort"), "ascending");
    await expect("URL has dir=asc", () => /[?&]dir=asc\b/.test(hash(page)), true);
  });

  await step(page, "table: every row is as high as the next, with tags on one line and the rest in the hover text", async () => {
    for (const width of [1200, 1440, 1920]) {
      await page.setViewportSize({ width, height: 900 });
      await expect(`row heights at ${width}`, () => page.locator("main .guest-row").evaluateAll((rows) => [...new Set(rows.map((r) => Math.round(r.getBoundingClientRect().height)))].length), 1);
      await expect(`names cut off at ${width}`, () => page.locator("main .guest-row [data-row-link]").evaluateAll((all) => all.filter((e) => e.scrollWidth > e.clientWidth).length), 0);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    const devbox = guestRows(page).filter({ hasText: "devbox" });
    await devbox.getByText("10.20.0.103").hover({ force: true });
    await expect("the other addresses", () => devbox.locator("[data-row-link]").getAttribute("title"), "10.20.0.103\n10.99.0.4\n100.64.0.7");
    await page.mouse.move(0, 0);
    await expect("gone again", () => devbox.locator("[data-row-link]").getAttribute("title"), null);
  });

  await step(page, 'table: "/" focuses the search, which filters', async () => {
    await page.keyboard.press("/");
    await expect("search focused", searchFocused, true);
    await expect("value after the shortcut", () => search.inputValue(), "");
    await page.keyboard.press("/");
    await expect('value after a "/" inside', () => search.inputValue(), "/");
    await search.fill("pihole");
    await expect("rows", () => guestRows(page).count(), 1);
  });

  await step(page, "table: the actions menu opens at its button, keeps the keyboard and gives focus back", async () => {
    // Read first: an open menu takes the page behind it out of reach, for getByRole too.
    const button = await actions.boundingBox();
    await actions.click();
    await dialog(page).waitFor();
    await expect(
      "menu under its button",
      async () => {
        const menu = await dialog(page).boundingBox();
        return Math.abs(menu.x + menu.width - (button.x + button.width)) <= 2 && (Math.abs(menu.y - (button.y + button.height)) <= 8 || Math.abs(menu.y + menu.height - button.y) <= 8);
      },
      true,
    );
    await page.screenshot({ path: join(OUT, "table-actions.png") });
    await page.keyboard.press("/");
    await expect('search focused behind the dialog after "/"', searchFocused, false);
    await page.keyboard.press("Escape");
    await dialog(page).waitFor({ state: "detached" });
    await expect("focused", () => page.evaluate(() => document.activeElement?.getAttribute("aria-label")), "Actions for pihole");
  });

  await step(page, "table: the document is titled after the screen", async () => {
    await expect("title", () => page.title(), "Guests · PocketPVE");
    await page.goto(`${BASE}#/guests/lxc/112`);
    await expect("title of a guest", () => page.title(), "jellyfin · PocketPVE");
    await page.goto(`${BASE}#/guests`);
    await search.fill("pihole");
  });

  await step(page, "table: an open menu keeps the page behind it from scrolling", async () => {
    // Every guest again, so that there is something to scroll.
    await search.fill("");
    await page.setViewportSize({ width: 1440, height: 500 });
    await expect("page scrolls", () => page.evaluate(() => document.documentElement.scrollHeight > innerHeight + 100), true);
    await actions.click();
    await dialog(page).waitFor();
    const top = await page.evaluate(() => scrollY);
    await page.mouse.move(200, 250);
    await page.mouse.wheel(0, 400);
    await page.waitForTimeout(300);
    const after = await page.evaluate(() => scrollY);
    await page.keyboard.press("Escape");
    await dialog(page).waitFor({ state: "detached" });
    await page.evaluate(() => scrollTo(0, 0));
    await page.setViewportSize({ width: 1440, height: 900 });
    await search.fill("pihole");
    await expect("scrolled by", async () => after - top, 0);
  });

  await step(page, "table: a right click opens the same menu at the pointer, arrows move in it", async () => {
    const row = await guestRow(page, "pihole").boundingBox();
    await page.mouse.click(row.x + 300, row.y + 10, { button: "right" });
    await dialog(page).waitFor();
    await expect("menu at the pointer", async () => Math.abs((await dialog(page).boundingBox()).x - (row.x + 300)) <= 2, true);
    await page.keyboard.press("ArrowDown");
    await expect("first entry focused", () => dialog(page).getByRole("button").first().evaluate((el) => el === document.activeElement), true);
    await page.keyboard.press("Escape");
    await dialog(page).waitFor({ state: "detached" });
  });

  await step(page, "table: j and k move through the rows", async () => {
    await search.fill("");
    await search.blur();
    await expect("rows are back", async () => (await guestRows(page).count()) > 2, true);
    const focused = () => page.evaluate(() => [...document.querySelectorAll("[data-row-link]")].indexOf(document.activeElement));
    await page.evaluate(() => document.activeElement?.blur?.());
    await page.keyboard.press("j");
    await expect("row in focus", focused, 0);
    await page.keyboard.press("j");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("k");
    await expect("row in focus", focused, 1);
    await page.keyboard.press("/");
    await search.fill("pihole");
    await expect("rows", () => guestRows(page).count(), 1);
  });

  await step(page, "table: Ctrl+click on a row opens a tab, a click navigates", async () => {
    // click() aims at the middle of the row, far from the name.
    const [tab] = await Promise.all([context.waitForEvent("page"), guestRow(page, "pihole").click({ modifiers: ["Control"] })]);
    await tab.waitForURL((u) => u.hash === "#/guests/lxc/110");
    await tab.close();
    await expect("this tab stayed", () => hash(page).startsWith("#/guests?"), true);
    await guestRow(page, "pihole").click();
    await page.waitForURL((u) => u.hash === "#/guests/lxc/110");
  });
  await context.close();
}

// --- sidebar, host list, host menu, rail --------------------------------------------------
async function hosts() {
  const { context, page } = await open();
  const list = page.getByRole("list", { name: "Hosts" });
  const host = (name) => list.getByRole("button", { name: new RegExp(`^${name}\\b`) });
  const current = async () => (await list.locator("[aria-current]").allInnerTexts()).map((t) => t.split("\n")[0].split(",")[0].trim()).join("|");
  const guestsLink = page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Guests" });
  const activity = page.getByRole("link", { name: "Activity", exact: true });
  await page.goto(`${BASE}#/guests`);

  await step(page, "hosts: the sidebar lists them and marks the one on screen", async () => {
    await activity.waitFor();
    await guestRows(page).first().waitFor();
    await expect("hosts listed", () => list.getByRole("button").count(), 3);
    await expect("current", current, "home");
    await expect("host menus on Guests", () => hostSwitch(page).count(), 0);
  });

  await step(page, "hosts: choosing lab stays on Guests and marks lab", async () => {
    await host("lab").click();
    await expect("current", current, "lab");
    await expect("stayed on Guests", () => hash(page), "#/guests");
  });

  await step(page, "hosts: a cluster has a Node column and no guest name is cut off", async () => {
    await guestsLink.click();
    await page.getByRole("columnheader", { name: "Node", exact: true }).waitFor();
    await guestRow(page, "pihole-2").waitFor();
    for (const width of [1200, 1440, 1920]) {
      await page.setViewportSize({ width, height: 900 });
      const { names, cut } = await page.evaluate(() => {
        const links = [...document.querySelectorAll(':is(tbody tr, .guest-row) a[href*="/guests/"]')];
        return { names: links.length, cut: links.filter((a) => a.scrollWidth > a.clientWidth).map((a) => a.textContent) };
      });
      if (!names) throw new Error(`no name links at ${width}`);
      if (cut.length) throw new Error(`cut off at ${width}: ${cut.join(", ")}`);
      await page.screenshot({ path: join(OUT, `cluster-${width}.png`) });
    }
    await page.setViewportSize({ width: 1440, height: 900 });
  });

  await step(page, 'hosts: "All hosts" goes Home, a host opens from there and Back returns', async () => {
    await list.getByRole("link", { name: "All hosts" }).click();
    await page.waitForURL((u) => u.hash === "#/");
    await expect("current", current, "All hosts");
    await host("home").click();
    await page.waitForURL((u) => u.hash === "#/?view=host");
    await expect("current", current, "home");
    await page.goBack();
    await page.waitForURL((u) => u.hash === "#/");
    await expect("current after Back", current, "All hosts");
  });

  await step(page, "hosts: the collapsed sidebar opens the host sheet, which ticks the host", async () => {
    await guestsLink.click();
    await page.getByRole("button", { name: "Collapse sidebar" }).click();
    await hostSwitch(page).click();
    const ticked = dialog(page).getByRole("button").filter({ has: page.getByLabel("selected", { exact: true }) });
    await expect("ticked rows", () => ticked.count(), 1);
    await expect("ticked host is home", async () => /^home/.test(await ticked.innerText()), true);
    await dialog(page).getByRole("button", { name: /^lab/ }).click();
    await dialog(page).waitFor({ state: "detached" });
    await expect("menu names lab", () => hostSwitch(page).getAttribute("aria-label"), "lab. Switch host");
    await page.getByRole("button", { name: "Expand sidebar" }).click();
    await expect("current", current, "lab");
  });

  await step(page, "rail: back at 1000 px wide", async () => {
    await guestsLink.click();
    await activity.waitFor();
    await page.setViewportSize({ width: 1000, height: 900 });
    await activity.waitFor({ state: "detached" });
    await guestsLink.waitFor();
  });
  await context.close();
}

// --- scrollbars ---------------------------------------------------------------------------
/** Left and right edges, to the pixel: what moves or gets narrower when a scrollbar takes room. */
const edges = (locator) => locator.evaluate((el) => `${Math.round(el.getBoundingClientRect().left)}..${Math.round(el.getBoundingClientRect().right)}`);
async function scrollbars() {
  const { context, page } = await open();
  const side = page.locator("[data-sidebar-scroll]");
  const link = page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Guests" });
  const search = page.getByRole("button", { name: "Go to or run" });
  await page.goto(`${BASE}#/?view=host`);

  await step(page, "scrollbars: the sidebar's links stay where they are, with a scrollbar or without", async () => {
    await page.getByRole("button", { name: /^All guests/ }).waitFor();
    // Else this checks nothing: headless Chromium hides scrollbars unless told not to.
    await expect("a scrollbar that takes room", () => side.evaluate((el) => el.offsetWidth > el.clientWidth), true);
    for (const compact of [false, true]) {
      if (compact) await page.getByRole("button", { name: "Collapse sidebar" }).click();
      for (const height of [400, 2000]) {
        await page.setViewportSize({ width: 1440, height });
        await expect(`scrolls at ${height}`, () => side.evaluate((el) => el.scrollHeight > el.clientHeight), height === 400);
        await expect(`link edges ${compact ? "collapsed " : ""}at ${height}`, async () => edges(link), await edges(search));
      }
    }
    await page.getByRole("button", { name: "Expand sidebar" }).click();
    await page.setViewportSize({ width: 1440, height: 900 });
  });

  await step(page, "scrollbars: the page reaches the window's right edge, and stays put when it scrolls", async () => {
    const strip = page.getByRole("region", { name: "Demo" });
    const about = strip.getByRole("link", { name: "About" });
    const scrolls = () => page.evaluate(() => innerWidth > document.documentElement.clientWidth);
    await page.setViewportSize({ width: 1440, height: 4000 });
    await expect("no scrollbar", scrolls, false);
    await expect("right edge", () => strip.evaluate((el) => el.getBoundingClientRect().right), 1440);
    const before = await edges(about);
    await page.setViewportSize({ width: 1440, height: 400 });
    await expect("a scrollbar that takes room", scrolls, true);
    await expect("its edges", () => edges(about), before);
    await page.evaluate(() => scrollTo(100, 0));
    await expect("scrolled sideways", () => page.evaluate(() => scrollX), 0);
    // The strip stays at the top, with the page's header right below it.
    await page.evaluate(() => scrollTo(0, 200));
    await expect("scrolled down", () => page.evaluate(() => scrollY), 200);
    await expect("the strip's top", () => strip.evaluate((el) => el.getBoundingClientRect().top), 0);
    const title = page.getByRole("heading", { level: 1 });
    await expect("the title is below the strip", async () => (await title.boundingBox()).y > (await strip.boundingBox()).height, true);
    await page.evaluate(() => scrollTo(0, 0));
    await page.setViewportSize({ width: 1440, height: 900 });
  });

  await step(page, "scrollbars: the results of Ctrl+K stay as wide as the list gets short", async () => {
    // What is running does not fit a window this high, and the search's results do.
    await page.setViewportSize({ width: 1440, height: 700 });
    await page.keyboard.press("Control+k");
    const first = page.getByRole("option").first();
    const scrolls = () =>
      first.evaluate((el) => {
        let box = el.parentElement;
        while (getComputedStyle(box).overflowY !== "auto") box = box.parentElement;
        return box.scrollHeight > box.clientHeight;
      });
    await first.waitFor();
    // The dialog grows into place: measure it once it has.
    await dialog(page).evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
    await expect("the list scrolls", () => scrolls(), true);
    const before = await edges(first);
    await page.getByRole("combobox").fill("pihole");
    await expect("the list no longer scrolls", () => scrolls(), false);
    await expect("its edges", () => edges(first), before);
  });
  await context.close();
}

// --- quick switcher -----------------------------------------------------------------------
async function quickSwitcher() {
  const { context, page } = await open();
  const field = page.getByRole("combobox", { name: "Go to a guest or page" });
  // Shown is not enough: keys typed before the field has the focus go nowhere.
  const opened = async () => {
    await field.waitFor();
    await expect("focus in the field", () => field.evaluate((el) => el === document.activeElement), true);
  };
  await page.goto(`${BASE}#/`);
  await page.getByRole("link", { name: "Activity", exact: true }).waitFor();

  await step(page, "quick switcher: Ctrl+K, a name and Enter open the guest", async () => {
    await page.keyboard.press("Control+k");
    await opened();
    await page.keyboard.type("piho");
    await expect("best match", () => page.getByRole("option", { selected: true }).innerText().then((t) => /pihole/.test(t)), true);
    await page.screenshot({ path: join(OUT, "quick-switcher.png") });
    await page.keyboard.press("Enter");
    await page.waitForURL((u) => u.hash === "#/guests/lxc/110");
    await field.waitFor({ state: "detached" });
  });

  await step(page, "quick switcher: Back returns to the screen it was opened on", async () => {
    await page.goBack();
    await page.waitForURL((u) => u.hash === "#/");
    await expect("dialogs", () => dialog(page).count(), 0);
  });

  await step(page, "quick switcher: Escape closes it and nothing moves", async () => {
    await page.keyboard.press("Control+k");
    await opened();
    await page.keyboard.press("Escape");
    await field.waitFor({ state: "detached" });
    await expect("hash", () => hash(page), "#/");
  });

  await step(page, "quick switcher: arrows, pointer and Shift+Enter", async () => {
    await page.keyboard.press("Control+k");
    await opened();
    await page.keyboard.type("piho");
    const rows = page.getByRole("option");
    // Which rows are marked, and which one the field names to a screen reader.
    const marked = () =>
      rows.evaluateAll((all) => {
        const named = document.activeElement?.getAttribute("aria-activedescendant");
        return all.flatMap((r, i) => (r.getAttribute("aria-selected") === "true" ? [`${i}${r.id === named ? "" : " not named"}`] : [])).join();
      });
    const last = (await rows.count()) - 1;
    await expect("several rows", () => Promise.resolve(last > 2), true);
    await expect("the first row", marked, "0");
    await page.keyboard.press("ArrowDown");
    await expect("one down", marked, "1");
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("ArrowUp");
    await expect("up from the first is the last", marked, String(last));
    await rows.nth(2).hover();
    await expect("the one under the pointer", marked, "2");
    await expect("focus stays in the field", () => field.evaluate((el) => el === document.activeElement), true);
    await page.keyboard.type("l");
    await expect("the first again after a key", marked, "0");
    await page.keyboard.press("Shift+Enter");
    await page.waitForURL((u) => u.hash === "#/console/lxc/110");
    await field.waitFor({ state: "detached" });
    await page.goto(`${BASE}#/`);
    await page.getByRole("link", { name: "Activity", exact: true }).waitFor();
  });

  await step(page, "quick switcher: on a console Ctrl+K goes to the shell", async () => {
    await page.goto(`${BASE}#/console/node`);
    await terminalText(page, /Type help/);
    await page.locator(".xterm-screen").click();
    await page.keyboard.press("Control+k");
    await page.waitForTimeout(500);
    await expect("dialogs", () => dialog(page).count(), 0);
  });
  await context.close();
}

// --- several guests at once ---------------------------------------------------------------
async function bulk() {
  const { context, page } = await open();
  const bar = page.getByRole("region", { name: "Bulk actions" });
  const box = (name) => page.getByRole("checkbox", { name: `Select ${name}`, exact: true });
  const all = page.getByRole("checkbox", { name: "Select all shown" });
  const list = (title) => dialog(page).getByRole("list", { name: title });
  await page.goto(`${BASE}#/guests`);
  await guestRows(page).first().waitFor();

  await step(page, "bulk: a checkbox selects without opening the guest, Escape clears", async () => {
    await box("pihole").click();
    await bar.getByText("1 selected").waitFor();
    await expect("still on the list", () => hash(page).startsWith("#/guests/"), false);
    await page.keyboard.press("Escape");
    await bar.waitFor({ state: "detached" });
  });

  await step(page, "bulk: filtering a guest out drops it from the selection", async () => {
    await box("pihole").click();
    await box("devbox").click();
    await bar.getByText("2 selected").waitFor();
    await page.locator('input[aria-label="Search guests"]').fill("pihole");
    await bar.getByText("1 selected").waitFor();
    await page.locator('input[aria-label="Search guests"]').fill("");
    await box("devbox").waitFor();
    await expect("devbox selected again", () => box("devbox").isChecked(), false);
  });

  await step(page, "bulk: Shut down skips the protected guest and stops the other", async () => {
    await box("devbox").click();
    await bar.getByRole("button", { name: "Shut down" }).click();
    await expect("acts on", () => list(/^Shut down \(1\)/).innerText().then((t) => /pihole/.test(t)), true);
    await expect("skips", () => list(/^Skipped \(1\)/).innerText().then((t) => /devbox[\s\S]*protected/.test(t)), true);
    await page.screenshot({ path: join(OUT, "bulk-shutdown.png") });
    await dialog(page).getByRole("button", { name: "Shut down 1 guest" }).click();
    await dialog(page).waitFor({ state: "detached" });
    await guestRow(page, "pihole").getByText(/stopped/i).first().waitFor({ state: "attached", timeout: 20_000 });
    await expect("devbox still running", () => guestRow(page, "devbox").getByText(/stopped/i).count(), 0);
  });

  await step(page, "bulk: Back up with a protected guest offers snapshot mode only", async () => {
    if (await bar.count()) await page.keyboard.press("Escape");
    await bar.waitFor({ state: "detached" });
    await all.click();
    await bar.getByRole("button", { name: "Back up" }).click();
    const mode = (name) => dialog(page).getByRole("radio", { name: new RegExp(`^${name}`) });
    await expect("snapshot", () => mode("Snapshot").isChecked(), true);
    await expect("stop offered", () => mode("Stop").isEnabled(), false);
    await expect("suspend offered", () => mode("Suspend").isEnabled(), false);
    await dialog(page).getByRole("button", { name: "Cancel" }).click();
  });
  await context.close();
}

// --- console ------------------------------------------------------------------------------
async function consoleWithMouse() {
  const { context, page } = await open();
  const frame = page.getByTestId("console-frame");
  const toggle = async (label) => {
    await page.getByRole("button", { name: "Terminal options" }).click();
    await dialog(page).getByRole("button", { name: new RegExp(`^${label}`) }).click();
  };
  await page.goto(`${BASE}#/guests/lxc/112`);

  await step(page, "console: no key bar with a mouse, typing reaches the shell", async () => {
    await page.getByRole("link", { name: "Console", exact: true }).click();
    await terminalText(page, /Type help/);
    await page.locator(".xterm-screen").click();
    await page.keyboard.type("help");
    await page.keyboard.press("Enter");
    await terminalText(page, /this text/);
    await expect("Esc keys", () => keyBarEsc(page).count(), 0);
    await page.screenshot({ path: join(OUT, "console.png") });
  });

  await step(page, "console: Shift+F6 leaves the shell for the buttons above it, and goes back", async () => {
    const inShell = () => page.evaluate(() => !!document.activeElement?.closest(".xterm"));
    await expect("focus in the shell", inShell, true);
    await page.keyboard.press("Shift+F6");
    await expect("focus in the shell after Shift+F6", inShell, false);
    await expect("focus still in the console's frame", () => page.evaluate(() => !!document.activeElement?.closest('[data-testid="console-frame"]')), true);
    await page.keyboard.press("Shift+F6");
    await expect("focus in the shell after a second Shift+F6", inShell, true);
  });

  await step(page, "console: the frame covers the scrollbar strip", async () => {
    await expect(
      "right edge short of the window by",
      async () => {
        const box = await frame.boundingBox();
        return (await page.evaluate(() => document.documentElement.clientWidth)) - Math.round(box.x + box.width);
      },
      0,
    );
    // clientWidth leaves out a reserved gutter, so also compare with the whole window.
    await expect("frame width", async () => Math.round((await frame.boundingBox()).width), page.viewportSize().width);
  });

  await step(page, "console: the key bar can be shown, survives a reload, and hidden", async () => {
    await toggle("Show key bar");
    await keyBarEsc(page).first().waitFor();
    await page.reload();
    await keyBarEsc(page).first().waitFor();
    await toggle("Hide key bar");
    await keyBarEsc(page).first().waitFor({ state: "detached" });
  });

  await step(page, "console: Back lets the page scroll again", async () => {
    // A reload forgot the history, so Back goes to the guest.
    await page.getByRole("button", { name: "Back", exact: true }).click();
    await page.waitForURL((u) => u.hash === "#/guests/lxc/112");
    await expect("overflow-y", () => page.evaluate(() => getComputedStyle(document.documentElement).overflowY), "auto");
  });
  await context.close();
}

async function consoleOnPhone() {
  const { context, page } = await open({ viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true });
  await page.goto(`${BASE}#/console/node`);
  await step(page, "console: a phone keeps the key bar, without a way to hide it", async () => {
    await keyBarEsc(page).first().waitFor();
    await page.getByRole("button", { name: "Terminal options" }).click();
    await dialog(page).getByRole("button", { name: /^Terminal settings/ }).waitFor();
    await expect("key bar entries", () => dialog(page).getByRole("button", { name: /^(Show|Hide) key bar/ }).count(), 0);
  });
  await context.close();
}

// --- an older browser ---------------------------------------------------------------------
/** Safari before 16.4 cannot give rows to a slot: the guest list then does without its groups. */
async function olderBrowser() {
  for (const [name, options] of [["desktop", undefined], ["phone", { viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true }]]) {
    const { context, page } = await open(options);
    await context.addInitScript(() => {
      // Not `assign`: one table has it in Safari 16.0, where it would only throw.
      delete ShadowRoot.prototype.slotAssignment;
      const attach = Element.prototype.attachShadow;
      Element.prototype.attachShadow = function ({ slotAssignment, ...init }) {
        return attach.call(this, init);
      };
    });
    await page.goto(`${BASE}#/guests`);
    await step(page, `older browser: every guest is shown, with its numbers, on a ${name}`, async () => {
      await guestRows(page).first().waitFor();
      const look = () =>
        page.evaluate(() => {
          const rows = [...document.querySelectorAll("main .guest-row")];
          const meters = rows.flatMap((e) => [...e.querySelectorAll("[role=meter]")]);
          return {
            hidden: rows.filter((e) => !e.checkVisibility() || e.getBoundingClientRect().height < 20).length,
            wrong: meters.filter((m) => !m.closest(".guest-row").textContent.includes(m.ariaValueText)).length,
            rows: rows.length,
            figures: meters.map((m) => m.ariaValueText).join(),
          };
        });
      const all = Number(/\d+/.exec(await page.getByRole("button", { name: /^All\s*\d/ }).innerText())[0]);
      await expect("rows", async () => (await look()).rows, all);
      const first = await look();
      await expect("numbers after a poll are others", async () => (await look()).figures !== first.figures, true);
      const { hidden, wrong } = await look();
      if (hidden || wrong || !first.figures) throw new Error(`${hidden} rows hidden, ${wrong} numbers wrong`);
    });
    await context.close();
  }
}

// --- every screen -------------------------------------------------------------------------
const ROUTES = [
  "/",
  "/guests",
  "/guests/lxc/112",
  ...["metrics", "config", "snapshots"].map((t) => `/guests/lxc/112?tab=${t}`),
  "/storage",
  "/storage/local",
  "/tasks",
  "/node",
  ...["metrics", "services", "disks", "network", "updates", "logs"].map((t) => `/node?tab=${t}`),
  "/backups",
  "/alerts",
  "/activity",
  "/settings",
];

async function screens(width) {
  const { context, page } = await open({ viewport: { width, height: 900 } });
  await step(page, `screens: none overflows sideways at ${width}`, async () => {
    const wide = [];
    for (const [i, route] of ROUTES.entries()) {
      // A new query string forces a full load: a hash change alone would leave the previous
      // screen up while the next one's chunk arrives, and it would be measured instead.
      await page.goto(`${BASE}?n=${i}#${route}`);
      await page.getByRole("heading", { level: 1 }).first().waitFor();
      await page.waitForFunction(() => !document.querySelector(".animate-skeleton"));
      const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      if (over > 0) {
        wide.push(`${route} by ${over}px`);
        await page.screenshot({ path: join(OUT, `overflow-${width}-${route.replace(/\W+/g, "-")}.png`) });
      }
    }
    if (wide.length) throw new Error(wide.join(", "));
  });
  await context.close();
}

const PARTS = { table, hosts, scrollbars, quickSwitcher, bulk, consoleWithMouse, consoleOnPhone, olderBrowser, screens1200: () => screens(1200), screens1440: () => screens(1440) };
const parts = chosenParts(PARTS);
await Promise.all(parts.map((p) => PARTS[p]()));
check("no page or console errors", errors.length === 0, errors.slice(0, 3).join(" | "));

await browser.close();
close();
if (problems.length) {
  console.log(`\n${problems.length} failed`);
  process.exit(1);
}
console.log("\nall passed");
