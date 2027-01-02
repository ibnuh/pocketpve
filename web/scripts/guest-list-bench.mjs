// The guest list with many guests: how soon it shows, and that all of it stays reachable.
// Runs the built app against invented data on loopback: no server, no Proxmox.
//
//   pnpm build && node web/scripts/guest-list-bench.mjs
//   node web/scripts/guest-list-bench.mjs --check     behaviour instead of timing
//
// Options: --root=<checkout>[,<checkout>] (built checkouts to compare, taking turns)
//          --n=20,100,1000  --cpu=4 (slowdown)  --device=phone|desktop  --rounds=5
//          --no-steady (only opening and clearing the search)
//          --only=list,hosts,old (parts of --check: one host, switching between two, and a browser
//          that cannot group rows)
//
// first: from the tap to the first painted guests; all: until every guest is in the page;
// longest: the longest task in between, which is how long a tap can go unanswered. In ms.
//
// Then, with the list open, what the main thread does for: a poll in which every running guest's
// numbers moved (poll; sorted: in the order of CPU use, which changes too), each frame of a steady
// scroll (frame, and the worst one), and a typed letter that matches every guest (key, to the frame
// that has it).
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { PATCH } from "../../server/src/answer.ts";
import { createTracker } from "../../server/src/delta.ts";
import * as fx from "./fixtures.mjs";
import { arg, chromePath } from "./lib.mjs";

const ROOTS = String(arg("root", fileURLToPath(new URL("../..", import.meta.url)))).split(",").map((r) => resolve(r));
const NS = String(arg("n", "20,100,1000")).split(",").map(Number);
const CPU = Number(arg("cpu", 4));
const DEVICE = String(arg("device", "phone"));
const ROUNDS = Number(arg("rounds", 5));
const STEADY = !arg("no-steady", false);
const VIEW = {
  phone: { viewport: { width: 412, height: 915 }, deviceScaleFactor: 2.625, isMobile: true, hasTouch: true },
  desktop: { viewport: { width: 1440, height: 900 } },
}[DEVICE];
const ROWS = "main .guest-row, main .row-cv, main tbody tr";
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".webmanifest": "application/manifest+json" };

let guests = [];
let polls = 0;
/** Whether guest `i` has other CPU and memory in the next answer. */
let drifts = () => true;
/** The poll in which each guest's numbers last moved. */
let movedAt = [];
/** What each host (of `X-PocketPVE-Host`) was last asked: its guests' CPU and memory in percent, and
 *  how it was answered. */
const sent = new Map();
const newGuests = (n) => {
  guests = fx.manyGuests(n);
  movedAt = guests.map(() => 0);
};
/** The host's guests now. Both hosts of `check` have guests with the same ids, names and states. */
const answer = (host) => {
  polls++;
  const shift = host === "b" ? 41 : 0;
  const figures = guests.map((_, i) => {
    if (drifts(i)) movedAt[i] = polls;
    return [(i * 37 + movedAt[i] * 7 + shift) % 100, (i * 53 + movedAt[i] * 3 + shift) % 100];
  });
  sent.set(host, { polls: (sent.get(host)?.polls ?? 0) + 1, figures: Object.fromEntries(guests.map((g, i) => [g.name, figures[i]])) });
  return guests.map((g, i) => (g.status === "running" ? { ...g, cpu: figures[i][0] / 100, mem: (figures[i][1] / 100) * g.maxmem } : g));
};
let me = fx.me;
/** One checkout's dist/, with just enough of the API for Home and Guests. */
async function serve(root) {
  const dist = join(root, "dist");
  if (!existsSync(join(dist, "index.html"))) throw new Error(`${dist} is missing: run pnpm build there first`);
  const api = { "auth/me": () => me, "pve/cluster/tasks": () => [], "guests/find": () => ({ guests: [], unanswered: [] }) };
  const site = { root, trackers: new Map(), close: () => server.close() };
  const server = createServer((req, res) => {
    const path = decodeURIComponent(new URL(req.url, "http://x").pathname);
    if (path === "/api/pve/cluster/resources") {
      // As server/src/answer.ts does it: nothing, what changed, or all of it.
      const host = req.headers["x-pocketpve-host"] ?? "";
      const tracker = site.trackers.get(host) ?? createTracker("id");
      site.trackers.set(host, tracker);
      tracker.take(answer(host));
      const since = tracker.known((req.headers["if-none-match"] ?? "").replaceAll('"', ""));
      const patched = since !== undefined && req.headers["a-im"] === PATCH;
      const status = since === tracker.version ? 304 : patched ? 226 : 200;
      sent.get(host).status = status;
      res.writeHead(status, { "content-type": "application/json", etag: `"${tracker.tag}"` });
      return res.end(status === 304 ? undefined : JSON.stringify(patched ? tracker.patch(since) : tracker.value));
    }
    if (path.startsWith("/api/")) {
      const body = api[path.slice(5)]?.();
      res.writeHead(body ? 200 : 404, { "content-type": "application/json" });
      return res.end(JSON.stringify(body ?? { message: "no mock" }));
    }
    let file = join(dist, path);
    if (path === "/" || !file.startsWith(dist) || !existsSync(file)) file = join(dist, "index.html");
    res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" });
    res.end(readFileSync(file));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return Object.assign(site, { base: `http://127.0.0.1:${server.address().port}` });
}

/** Notes how many rows there are after each paint that follows a change. */
const INIT = (rows) => {
  const o = (window.__rows = { start: 0, seen: [], tasks: [] });
  new PerformanceObserver((l) => o.tasks.push(...l.getEntries().map((e) => [e.startTime, e.duration]))).observe({ type: "longtask" });
  for (const n of ["pointerdown", "keydown"]) addEventListener(n, (e) => (o.start ||= e.timeStamp), true);
  document.addEventListener("DOMContentLoaded", () => {
    let last = -1;
    new MutationObserver(() => {
      const n = document.querySelectorAll(rows).length;
      if (n === last) return;
      last = n;
      requestAnimationFrame(() => setTimeout(() => o.seen.push([performance.now(), n])));
    }).observe(document.body, { subtree: true, childList: true });
  });
};

// A screen reader turns on Chrome's whole accessibility tree, which has the rows that are not rendered.
const browser = await chromium.launch({ executablePath: chromePath(), args: arg("check", false) ? ["--force-renderer-accessibility"] : [] });
const sites = await Promise.all(ROOTS.map(serve));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const problems = [];

/** A browser that cannot give rows to a slot, such as Safari before 16.4. */
const WITHOUT_SLOTS = () => {
  delete HTMLSlotElement.prototype.assign;
  delete ShadowRoot.prototype.slotAssignment;
  const attach = Element.prototype.attachShadow;
  Element.prototype.attachShadow = function ({ slotAssignment, ...init }) {
    return attach.call(this, init);
  };
};

async function open(base, cpu = CPU, ...scripts) {
  const context = await browser.newContext({ ...VIEW, colorScheme: "dark", serviceWorkers: "block" });
  await context.addInitScript(INIT, ROWS);
  for (const script of scripts) await context.addInitScript(script);
  const page = await context.newPage();
  page.on("pageerror", (e) => problems.push(`page error: ${e.message}`));
  const cdp = await context.newCDPSession(page);
  const slow = (rate) => cdp.send("Emulation.setCPUThrottlingRate", { rate });
  await slow(cpu);
  await page.goto(`${base}/`);
  await page.getByRole("link", { name: "Guests", exact: true }).first().waitFor();
  return { context, page, slow, cdp };
}
const count = (page) => page.locator(ROWS).count();
// Not on every frame: with the CPU slowed that alone keeps the list from filling.
const filled = (page, n) => page.waitForFunction(([rows, n]) => document.querySelectorAll(rows).length === n, [ROWS, n], { polling: 100 });
const press = (loc) => (DEVICE === "phone" ? loc.tap() : loc.click());
const guestsLink = (page) => page.getByRole("link", { name: "Guests", exact: true }).first();

const sortBy = (page, value, column) =>
  DEVICE === "phone" ? page.getByLabel("Sort by").selectOption(value) : page.getByRole("button", { name: column, exact: true }).click();

/** What `act` cost, until all `n` rows are there. */
async function time(page, n, act) {
  await page.evaluate(() => Object.assign(window.__rows, { start: 0, seen: [], tasks: [] }));
  await act();
  await page.waitForFunction((n) => window.__rows.seen.at(-1)?.[1] === n, n);
  await sleep(150);
  return page.evaluate(() => {
    const { start, seen, tasks } = window.__rows;
    return { first: seen.find(([, n]) => n > 0)[0] - start, all: seen.at(-1)[0] - start, longest: Math.max(0, ...tasks.filter(([t]) => t >= start).map(([, d]) => d)) };
  });
}

/** Milliseconds the main thread has worked so far. */
const worked = async (cdp) => (await cdp.send("Performance.getMetrics")).metrics.find((m) => m.name === "TaskDuration").value * 1000;

async function steady(page, cdp) {
  await cdp.send("Performance.enable");
  const onePoll = async () => {
    const seen = polls;
    while (polls === seen) await sleep(50);
    await sleep(1500);
    const from = await worked(cdp);
    while (polls === seen + 1) await sleep(50);
    await sleep(1500);
    return (await worked(cdp)) - from;
  };
  const poll = await onePoll();
  await sortBy(page, "cpu", "CPU");
  const sorted = await onePoll();
  await sortBy(page, "name", "Name");
  await sleep(1500);

  const before = await worked(cdp);
  const gaps = await page.evaluate(async () => {
    const out = [];
    let last = await new Promise(requestAnimationFrame);
    for (let i = 0; i < 90; i++) {
      scrollBy(0, 90);
      const now = await new Promise(requestAnimationFrame);
      out.push(now - last);
      last = now;
    }
    scrollTo(0, 0);
    return out;
  });
  const frame = ((await worked(cdp)) - before) / gaps.length;

  await sleep(500);
  await page.getByLabel("Search guests").focus();
  await page.evaluate(() => {
    addEventListener("keydown", (e) => requestAnimationFrame(() => setTimeout(() => (window.__key = performance.now() - e.timeStamp))), { once: true });
  });
  await page.keyboard.press("s");
  const key = await (await page.waitForFunction(() => window.__key)).jsonValue();
  return { poll, sorted, frame, worst: Math.max(...gaps), key };
}

async function bench() {
  for (const n of NS) {
    newGuests(n);
    const got = new Map();
    for (let r = 0; r < ROUNDS; r++)
      for (const site of r % 2 ? [...sites].reverse() : sites) {
        const { context, page, cdp } = await open(site.base);
        await sleep(1200); // Home settles, the next screen's script is there
        const keep = (what, t) => got.set(`${what}|${site.root}`, [...(got.get(`${what}|${site.root}`) ?? []), t]);
        keep("open", await time(page, n, () => press(guestsLink(page))));
        const search = page.getByLabel("Search guests");
        await search.fill("svc-001");
        await filled(page, 1);
        await search.press("Control+a");
        await sleep(600);
        keep("clear search", await time(page, n, () => page.keyboard.press("Backspace")));
        if (STEADY) {
          await sleep(500);
          keep("then", await steady(page, cdp));
        }
        await context.close();
      }
    for (const what of ["open", "clear search", ...(STEADY ? ["then"] : [])])
      sites.forEach(({ root }, i) => {
        const stat = (k) => {
          const v = got.get(`${what}|${root}`).map((t) => (t[k] < 20 ? Math.round(t[k] * 10) / 10 : Math.round(t[k]))).sort((a, b) => a - b);
          return `${k} ${v[v.length >> 1]} [${v[0]}-${v.at(-1)}]`.padEnd(26);
        };
        console.log(`${DEVICE} x${CPU} ${String(n).padStart(4)} guests  ${what.padEnd(13)} build ${i + 1}  ${(what === "then" ? ["poll", "sorted", "frame", "worst", "key"] : ["first", "all", "longest"]).map(stat).join("")}`);
      });
  }
}

/** After the next poll of `host` has been drawn: how many rows show other numbers than it gave. */
async function wrong(page, host = "") {
  const seen = sent.get(host)?.polls ?? 0;
  while ((sent.get(host)?.polls ?? 0) === seen) await sleep(50);
  await sleep(700);
  return page.evaluate(([rows, figures]) => {
    const text = (p) => `${p.toFixed(p < 10 ? 1 : 0)}%`;
    return [...document.querySelectorAll(rows)].filter((e) => {
      const meters = [...e.querySelectorAll("[role=meter]")];
      if (!meters.length) return !e.textContent.includes("stopped") && !e.querySelector("[aria-label^='Start ']");
      const now = figures[e.querySelector("a[href^='/guests/']").textContent.match(/svc-\d+-[a-z]+/)[0]];
      return !meters.every((m, i) => m.ariaValueNow === String(now[i]) && m.ariaValueText === text(now[i]) && e.textContent.includes(text(now[i])) && Math.abs(parseFloat(m.firstElementChild.style.width) - (now[i] && Math.max(2, now[i]))) < 0.01);
    }).length;
  }, [ROWS, sent.get(host).figures]);
}

/** Whether every row has its place on screen: below the one before it, and as high as a row. */
const inPlace = (page) =>
  page.evaluate((rows) => {
    const all = [...document.querySelectorAll(rows)].map((e) => e.getBoundingClientRect());
    return all.length > 0 && all.every((r, i) => r.height > 20 && (i === 0 || r.top > all[i - 1].top));
  }, ROWS);

const ok = (what, good, detail = "") => {
  console.log(`${good ? "PASS" : "FAIL"}  ${what}${detail === "" ? "" : `: ${detail}`}`);
  if (!good) problems.push(what);
};

async function checkList(n) {
  const last = "svc-999-edge";
  const { context, page, slow: setSlow, cdp } = await open(sites[0].base);
  const guest = (name) => page.locator("main a[href^='/guests/']").filter({ hasText: name });
  const y = () => page.evaluate(() => Math.round(scrollY));
  await page.evaluate(() => (window.__heights = []));
  await page.evaluate((rows) => {
    const look = () => {
      const c = document.querySelectorAll(rows).length;
      if (c) window.__heights.push([c, document.documentElement.scrollHeight]);
      if (c < 1000) requestAnimationFrame(look);
    };
    look();
  }, ROWS);
  await press(guestsLink(page));
  await filled(page, n);
  await sleep(200);
  await setSlow(1); // the lookups below walk the whole page, for most of a minute when slowed
  const heights = await page.evaluate(() => window.__heights);
  const tall = heights.map(([, h]) => h);
  // Only roughly: rows with many tags are higher. What is drawn stays where it is either way.
  ok("the page is about as long while it fills", Math.min(...tall) > 0.8 * Math.max(...tall), `${heights[0].join(" rows, ")} px at first, ${heights.at(-1).join(" rows, ")} px at the end`);
  // The browser marks what it found in the text node itself, which has to outlive the row's drawing.
  await page.evaluate((t) => {
    const texts = document.createTreeWalker(document.querySelector("main"), NodeFilter.SHOW_TEXT);
    while (texts.nextNode() && texts.currentNode.data !== t);
    window.__text = texts.currentNode;
  }, last);
  ok("find in page reaches the last guest", await page.evaluate((t) => window.find(t), last));
  await page.evaluate(() => scrollTo(0, 1e6));
  await sleep(200);
  ok("and the text it found stays in the page", await page.evaluate((t) => window.__text.isConnected && window.__text.data === t, last));
  ok("screen readers get the last guest", (await guest(last).count()) === 1);

  const names = await page.locator(`${ROWS.replaceAll(/(guest-row|row-cv|tr)\b/g, "$1 a[href^='/guests/']")}`).evaluateAll((els) => els.map((e) => /svc-\d+/.exec(e.textContent)[0]));
  ok("in order, none twice", names.length === n && names.every((x, i) => x === `svc-${String(i).padStart(3, "0")}`), names.length);

  // Every row has its figures, near the screen or not: a screen reader and find in page go further than
  // what is shown. React does not draw them, so a poll that misses a row would show nowhere else.
  const bare = (jump) =>
    page.evaluate(async ([rows, jump]) => {
      scrollTo(0, jump);
      await new Promise(requestAnimationFrame);
      const all = [...document.querySelectorAll(rows)];
      const seen = all.filter((e) => {
        const r = e.getBoundingClientRect();
        return r.bottom > 0 && r.top < innerHeight;
      });
      return { seen: seen.length, bare: seen.filter((e) => !e.textContent.includes("stopped") && !e.querySelector("[role=meter]")).length, whole: all.filter((e) => e.querySelector("[role=meter]")).length };
    }, [ROWS, jump]);
  const running = guests.filter((g) => g.status === "running").length;
  const jumps = [];
  for (const at of [0, 20_000, 1e6, 9_000, 9_700, 0]) jumps.push(await bare(at));
  ok("rows are whole in the frame that shows them, wherever the list is scrolled", jumps.every((j) => j.seen > 8 && j.bare === 0), JSON.stringify(jumps.map((j) => [j.seen, j.bare])));
  ok("and so are all the others", jumps.every((j) => j.whole === running), jumps.map((j) => j.whole).join(", "));
  const { nodes } = await cdp.send("Accessibility.getFullAXTree");
  const heard = nodes.filter((x) => !x.ignored && x.role?.value === "meter").length;
  ok("screen readers get the CPU and memory of every running guest", heard === 2 * running, heard);
  const stale = [await wrong(page), await wrong(page)];
  ok("each poll reaches the CPU and memory of every row, in its text, its bar and for screen readers", stale.every((n) => n === 0) && sent.get("").status === 226, stale.join(", "));
  // What the server sends is only what changed: every way it can answer has to leave every row right.
  const touched = async () => {
    await page.evaluate(() => {
      window.__touched = new Set();
      window.__watch?.disconnect();
      window.__watch = new MutationObserver((l) => l.forEach((m) => window.__touched.add((m.target.parentElement ?? m.target).closest("main .guest-row"))));
      window.__watch.observe(document.querySelector("main .grouped-rows"), { subtree: true, childList: true, attributes: true, characterData: true });
    });
    const bad = await wrong(page);
    return { bad, rows: await page.evaluate(() => window.__touched.size), status: sent.get("").status };
  };
  drifts = (i) => i % 100 === 1;
  const few = await touched();
  ok("a poll in which 10 guests moved writes those 10 rows", few.status === 226 && few.bad === 0 && few.rows === 10, JSON.stringify(few));
  drifts = () => false;
  const none = await touched();
  ok("one in which nothing moved writes nothing", none.status === 304 && none.bad === 0 && none.rows === 0, JSON.stringify(none));
  drifts = () => true;
  sites[0].trackers.clear();
  const whole = await touched();
  ok("a whole answer, as after a restart of the server, reaches every row", whole.status === 200 && whole.bad === 0, JSON.stringify(whole));
  await context.setOffline(true);
  await sleep(7000);
  const kept = await page.evaluate((rows) => document.querySelectorAll(rows).length, ROWS);
  const back = wrong(page);
  await context.setOffline(false);
  ok("and so does the first one after the connection was gone", (await back) === 0 && kept === n && sent.get("").status === 226, `${kept} rows while it was gone`);
  const still = await page.evaluate(async (steps) => {
    const moved = [];
    const shift = new PerformanceObserver((l) => moved.push(...l.getEntries().map((e) => e.value)));
    shift.observe({ type: "layout-shift" });
    let changes = 0;
    new MutationObserver((l) => (changes += l.length)).observe(document.querySelector("main"), { subtree: true, childList: true, attributes: true, characterData: true });
    const most = [];
    for (let i = 0; i < steps; i++) {
      scrollBy(0, 300);
      changes = 0;
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
      most.push(changes);
    }
    // A poll in between changes figures in one frame or two.
    return { shift: moved.reduce((a, b) => a + b, 0), changes: most.sort((a, b) => a - b)[steps - 5] };
  }, 30);
  ok("nothing moves as the list is scrolled, and no row is changed for it", still.shift < 0.005 && still.changes === 0, JSON.stringify(still));
  await page.evaluate(() => dispatchEvent(new Event("beforeprint")));
  ok("all are whole on paper", (await bare(0)).whole === running);
  await page.evaluate(() => dispatchEvent(new Event("afterprint")));
  ok("and after it", (await bare(0)).whole === running);

  const link = guest("svc-700-");
  await link.evaluate((e) => e.scrollIntoView({ block: "center" }));
  await sleep(500);
  // Where the row is on screen, not `scrollY`: that also changes with rows further up which turn out
  // higher or lower than the browser took them for while it skipped them.
  const place = () => link.evaluate((e) => Math.round(e.getBoundingClientRect().top));
  const before = [await place(), await y()];
  await press(link);
  await page.waitForURL(/\/guests\/(lxc|qemu)\/900/);
  await filled(page, 0); // until then the list is still there, and nothing has to be restored
  await page.goBack();
  await filled(page, n);
  await sleep(500);
  ok("going back returns to the same place", Math.abs((await place()) - before[0]) <= 2, `${before.join(" of ")} then ${await place()} of ${await y()}`);

  await guest(last).focus();
  await page.keyboard.press("Tab");
  ok("the keyboard goes on from the last guest", await page.evaluate(() => /svc-999/.test(document.activeElement.getAttribute("aria-label") ?? "")));

  // By CPU every poll moves rows about: the one in focus stays the same one.
  await page.evaluate(() => scrollTo(0, 0));
  await sortBy(page, "cpu", "CPU");
  await sleep(300);
  const more = page.getByRole("button", { name: /^Actions for/ }).nth(3);
  await more.focus();
  const focused = () => page.evaluate(() => document.activeElement.getAttribute("aria-label"));
  const label = await focused(); // not of `more`, which is another row after a poll
  const order = () => page.getByRole("button", { name: /^Actions for/ }).nth(3).getAttribute("aria-label");
  const seen = polls;
  while (polls < seen + 2) await sleep(200);
  await sleep(300);
  ok("the focus stays on its row when a poll moves it", (await focused()) === label && (await order()) !== label, await focused());
  ok("rows are shown in the order they have in the page", await inPlace(page));
  const byCpu = async () => ({
    bad: await wrong(page),
    sorted: await page.evaluate((rows) => {
      const cpu = [...document.querySelectorAll(rows)].flatMap((e) => e.querySelector("[role=meter]")?.ariaValueNow ?? []).map(Number);
      return cpu.every((c, i) => i === 0 || c <= cpu[i - 1]);
    }, ROWS),
  });
  const moved = await byCpu();
  ok("and each has its own numbers, in the order of CPU use", moved.bad === 0 && moved.sorted, JSON.stringify(moved));
  // Most icons come from the style sheet, by a class: a button could be left without one, or have two.
  const icons = () => page.evaluate(() => [...document.querySelectorAll("main :is([aria-label^='Actions for'], [aria-label^='Console of'], [aria-label^='Start '], [aria-label^='Starting '])")].map((e) => e.querySelectorAll("svg").length + (getComputedStyle(e, "::before").maskImage.startsWith("url") ? 1 : 0)));
  const good = (all) => all.every((c) => c === 1);
  const drawn = await icons();
  ok("every button has one icon after the rows moved", drawn.length > n && good(drawn), drawn.length);
  let answer;
  await page.route("**/status/start", (route) => (answer = () => route.fulfill({ status: 500, json: {} })));
  const start = page.getByRole("button", { name: /^Start / }).first();
  await start.focus();
  await page.keyboard.press("Enter");
  await page.locator("main .animate-spin").waitFor();
  const during = await icons();
  ok("and one while it is starting a guest", good(during));
  while (!answer) await sleep(20);
  answer();
  await page.locator("main .animate-spin").waitFor({ state: "detached" });
  ok("and after", good(await icons()));
  await sortBy(page, "name", "Name");
  await sleep(300);

  await page.evaluate(() => scrollTo(0, 0));
  await press(page.getByRole("button", { name: /^Stopped/ }));
  await filled(page, 200);
  await page.evaluate(() => scrollTo(0, 6000));
  await sleep(300);
  // Not a real click: that would scroll the bar into view on the desktop.
  await page.getByRole("button", { name: /^All\s*\d/ }).evaluate((e) => e.click());
  const blank = await page.waitForFunction((rows) => document.querySelectorAll(rows).length > 200, ROWS).then(() =>
    page.evaluate((rows) => ![...document.querySelectorAll(rows)].some((e) => e.getBoundingClientRect().bottom >= innerHeight), ROWS),
  ).catch(String);
  ok("widening a filter far down leaves no gap", blank === false, blank || "");
  await filled(page, n);

  await page.evaluate(() => scrollTo(0, 0));
  if (DEVICE === "phone") {
    await press(page.getByRole("button", { name: "Select guests" }));
    await press(page.getByRole("button", { name: /^Select all/ }));
    await page.getByRole("button", { name: /^Deselect all/ }).waitFor();
    ok("select all takes every guest", (await page.locator("main .guest-row[aria-pressed=true], main .guest-row [aria-pressed=true]").count()) === n);
  } else {
    await page.getByRole("checkbox", { name: "Select all shown" }).check();
    ok("select all takes every guest", (await page.locator("main .guest-row input:checked").count()) === n);
  }
  if (DEVICE === "desktop") {
    // The sidebar draws only the lines near what is in view.
    const seen = () =>
      page.evaluate(() => {
        const box = document.querySelector("[data-sidebar-scroll]").getBoundingClientRect();
        const rows = [...document.querySelectorAll("nav[aria-label='Guest list'] a")];
        const rects = rows.map((e) => e.getBoundingClientRect()).filter((r) => r.bottom > box.top && r.top < box.bottom);
        const gap = rects.some((r, i) => i > 0 && Math.abs(r.top - rects[i - 1].top - 33) > 0.5);
        return { drawn: rows.length, inView: rects.length, gap, end: Math.round(box.bottom - (rects.at(-1)?.bottom ?? 0)), last: rows.at(-1)?.textContent };
      });
    const scroll = (top) => page.locator("[data-sidebar-scroll]").evaluate((e, top) => (e.scrollTop = top), top).then(() => sleep(200));
    const all = [];
    for (const top of [0, 5000, 16000, 1e6, 9000]) {
      await scroll(top);
      all.push({ top, ...(await seen()) });
    }
    ok("the sidebar draws part of its guests", all.every((x) => x.drawn < 110), all.map((x) => x.drawn).join(", "));
    ok("the sidebar is filled wherever it is scrolled", all.every((x) => x.inView > 5 && !x.gap && x.end < 34), JSON.stringify(all.map((x) => [x.top, x.inView, x.end])));
    ok("the sidebar ends with the last guest", all[3].last.includes(last), all[3].last);
  }
  await context.close();

  // Selecting while the list is still filling, on a slower phone.
  const slow = await open(sites[0].base, 8);
  await press(guestsLink(slow.page));
  await slow.page.locator(ROWS).first().waitFor();
  const at = await count(slow.page);
  if (DEVICE === "phone") await press(slow.page.getByRole("button", { name: "Select guests" }));
  await press(DEVICE === "phone" ? slow.page.getByRole("button", { name: /^Select all/ }) : slow.page.getByRole("checkbox", { name: "Select all shown" }));
  await filled(slow.page, n);
  await slow.slow(1);
  const picked = await slow.page.locator(DEVICE === "phone" ? "main .guest-row[aria-pressed=true], main .guest-row [aria-pressed=true]" : "main .guest-row input:checked").count();
  ok("select all while it fills takes every guest", picked === n, `${at} rows at the tap, ${picked} selected`);
  await slow.context.close();
}

/** Two hosts with the same guests, but for their numbers. */
async function checkHosts(n) {
  me = { ...fx.me, hosts: ["a", "b"].map((id) => ({ id, name: `pve-${id}`, node: fx.me.node, pve: { url: `https://pve-${id}.example.lan:8006`, tokenId: fx.me.pve.tokenId }, protectedVmids: [], features: fx.me.features })) };
  const two = await open(sites[0].base, 1, () => localStorage.getItem("pocketpve.host") ?? localStorage.setItem("pocketpve.host", "a"));
  await press(guestsLink(two.page));
  await filled(two.page, n);
  const other = async (host) => {
    if (DEVICE === "phone") {
      await press(two.page.getByRole("button", { name: /Switch host$/ }).first());
      await press(two.page.getByRole("dialog").getByRole("button", { name: new RegExp(`^pve-${host}`) }));
    } else await two.page.getByRole("list", { name: "Hosts" }).getByRole("button", { name: new RegExp(`^pve-${host}`) }).click();
    await filled(two.page, n);
    return [await wrong(two.page, host), sent.get(host).status];
  };
  const switched = [[await wrong(two.page, "a"), sent.get("a").status], await other("b"), await other("a"), await other("b")];
  ok("another host shows its own numbers in every row, and so does the first one again", switched.every(([bad, status]) => bad === 0 && status === 226), JSON.stringify(switched));
  await two.context.close();
  me = fx.me;
}

async function checkOld(n) {
  const old = await open(sites[0].base, 1, WITHOUT_SLOTS);
  await press(guestsLink(old.page));
  await filled(old.page, n);
  ok("a browser without manual slots has no groups", await old.page.evaluate(() => !("assign" in HTMLSlotElement.prototype) && !document.querySelector("main .grouped-rows").shadowRoot));
  ok("and shows every row in its place", await inPlace(old.page));
  ok("with the numbers of each poll", (await wrong(old.page)) + (await wrong(old.page)) === 0);
  await sortBy(old.page, "cpu", "CPU");
  ok("also sorted by CPU", (await wrong(old.page)) === 0 && (await inPlace(old.page)));
  await sortBy(old.page, "name", "Name");
  const far = old.page.locator("main a[href^='/guests/']").filter({ hasText: "svc-700-" });
  await far.evaluate((e) => e.scrollIntoView({ block: "center" }));
  const top = () => far.evaluate((e) => Math.round(e.getBoundingClientRect().top));
  const was = await top();
  await press(far);
  await filled(old.page, 0);
  await old.page.goBack();
  await filled(old.page, n);
  await sleep(500);
  ok("and going back returns to the same place", Math.abs((await top()) - was) <= 2, `${was} then ${await top()}`);
  await old.context.close();
}

const CHECKS = { list: checkList, hosts: checkHosts, old: checkOld };
if (arg("check", false)) {
  newGuests(1000);
  for (const part of String(arg("only", Object.keys(CHECKS).join())).split(",")) await CHECKS[part](1000);
} else await bench();
await browser.close();
for (const s of sites) s.close();
if (problems.length) {
  console.error(`\n${problems.length} problem(s):\n- ${problems.join("\n- ")}`);
  process.exit(1);
}
