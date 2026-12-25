// What a key, an arrow, a hover and opening cost in the quick switcher (Ctrl+K), in the built app
// in Chromium, with invented guests. No server and no Proxmox: this script answers /api itself.
//
//   pnpm build && node web/scripts/quick-bench.mjs
//   node web/scripts/quick-bench.mjs --root=<other checkout, built>     to compare before and after
//
// Options: --n=20,100,1000,5000 (guests)  --cpu=1,4,6 (times slower)  --rounds=5
// Prints the median [lowest-highest] in ms: `work` from the event until the list has changed, and
// `paint` until the frame that shows it. A frame is up to 16 ms, so `paint` never gets below that.
import { createServer } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { chromium } from "playwright-core";
import * as fx from "./fixtures.mjs";
import { TYPES, arg, chromePath } from "./lib.mjs";
import { NODE, nodeStatusJittered, resourcesJittered, sortTasks } from "./perf/fixtures-perf.mjs";

const DIST = join(resolve(String(arg("root", new URL("../..", import.meta.url).pathname))), "dist");
if (!existsSync(join(DIST, "index.html"))) throw new Error(`${DIST} is missing: run pnpm build first`);
const list = (name, fallback) => String(arg(name, fallback)).split(",").map(Number);
const ROUNDS = Number(arg("rounds", 5));

let guests = [];
const answers = {
  "auth/me": () => fx.me,
  "pve/cluster/resources": () => resourcesJittered(guests),
  "pve/cluster/tasks": () => sortTasks(fx.tasks()),
  [`pve/nodes/${NODE}/status`]: () => nodeStatusJittered(),
  [`pve/nodes/${NODE}/rrddata`]: () => fx.rrd(),
  "host/sensors": () => fx.sensors,
  "host/reboot-required": () => ({ required: false, checkedAt: Date.now() }),
};
const server = createServer((req, res) => {
  const { pathname } = new URL(req.url, "http://x");
  if (pathname.startsWith("/api/")) {
    const answer = answers[pathname.slice(5)];
    res.writeHead(answer ? 200 : 404, { "Content-Type": "application/json" });
    return void res.end(JSON.stringify(answer?.() ?? { message: "no mock" }));
  }
  const file = join(DIST, pathname);
  const found = extname(file) && existsSync(file) ? file : join(DIST, "index.html");
  res.writeHead(200, { "Content-Type": TYPES[extname(found)] ?? "application/octet-stream" }).end(readFileSync(found));
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));

/** Runs in the page: `__next(type)` waits for that event, then for the change and the frame after it. */
const INIT = () => {
  window.__next = (type) => {
    window.__cost = new Promise((done) => {
      addEventListener(type, () => {
        const start = performance.now();
        new MutationObserver((_, observer) => {
          // Opening: other parts of the page may change before the dialog is there.
          if (!document.querySelector('[role="option"]')) return;
          observer.disconnect();
          const work = performance.now() - start;
          requestAnimationFrame(() => setTimeout(() => done({ work, paint: performance.now() - start })));
        }).observe(document.body, { subtree: true, childList: true, attributes: true });
      }, { capture: true, once: true });
    });
  };
};

const browser = await chromium.launch({ executablePath: chromePath() });
const show = (values) => {
  const v = values.sort((a, b) => a - b).map((x) => (x < 10 ? x.toFixed(1) : x.toFixed(0)));
  return `${v[v.length >> 1]} [${v[0]}-${v.at(-1)}]`;
};
try {
  for (const n of list("n", "20,100,1000,5000")) {
    // Proxmox lists guests in no particular order: a fixed shuffle (7919 is prime).
    guests = fx.manyGuests(n).map((g, i) => [(i * 7919) % n, g]).sort((a, b) => a[0] - b[0]).map(([, g]) => g);
    for (const cpu of list("cpu", "1,4,6")) {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: "block" });
      const page = await context.newPage();
      page.setDefaultTimeout(120_000);
      page.on("pageerror", (e) => console.log("PAGE ERROR", e.message));
      await page.addInitScript(INIT);
      await page.goto(`http://127.0.0.1:${server.address().port}/`);
      await page.getByRole("navigation", { name: "Main" }).first().waitFor();
      // The first time also loads the dialog's code.
      await page.keyboard.press("Control+k");
      await page.getByRole("option").first().waitFor();
      await page.keyboard.press("Escape");
      await (await context.newCDPSession(page)).send("Emulation.setCPUThrottlingRate", { rate: cpu });

      const costs = {};
      const measure = async (name, type, act) => {
        await page.waitForTimeout(100);
        await page.evaluate((t) => window.__next(t), type);
        await act();
        const cost = await page.evaluate(() => window.__cost);
        (costs[name] ??= []).push(cost);
      };
      for (let round = 0; round < ROUNDS; round++) {
        await page.getByRole("dialog").waitFor({ state: "detached" });
        await measure("open", "keydown", () => page.keyboard.press("Control+k"));
        for (const key of ["s", "v"]) await measure("key", "input", () => page.keyboard.type(key));
        await measure("arrow", "keydown", () => page.keyboard.press("ArrowDown"));
        const box = await page.getByRole("option").nth(4 + (round % 2)).boundingBox();
        await measure("hover", "mousemove", () => page.mouse.move(box.x + 40, box.y + box.height / 2));
        await page.keyboard.press("Escape");
      }
      for (const [name, c] of Object.entries(costs))
        console.log(`${String(n).padStart(4)} guests, CPU ${cpu}x, ${name.padEnd(5)}  work ${show(c.map((x) => x.work)).padEnd(20)} paint ${show(c.map((x) => x.paint))}`);
      await context.close();
    }
  }
} finally {
  await browser.close();
  server.close();
}
