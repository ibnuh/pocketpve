// Terminal benchmark: how the console feels on a phone, end to end.
//
//   pnpm build && node web/scripts/term-bench.mjs             every scenario
//   node web/scripts/term-bench.mjs --only=interrupt,echo     a comma list of scenario names
//   node web/scripts/term-bench.mjs --root=../other-checkout  measure another built checkout
//
// Options: --cpu=6 (slowdown of the browser's main thread, a mid-range phone)
//          --rtt=120 (ms, phone to server)  --mbit=8 (link speed)
//          --rounds=5 (Ctrl+C presses)  --json=<file>  --profile=<file> (CPU profile of tui)
//          --dom (without the GPU, as on a machine that has none)
//          --ssh="-p 2222 me@test-box" (log in there instead of running bash here; ssh keeps a
//          megabyte of its own in flight, which the interrupt scenario shows)
//
// Nothing is mocked between the keyboard and the pty: the built app runs in Chromium at phone
// size, its websocket goes through a small TCP proxy that adds the latency and the bandwidth
// limit of a phone's link, and the server side is the real bridge (server/src/shell.ts) with a
// local bash standing in for ssh. Only the REST API answers from fixtures. No host is contacted,
// unless you name one with --ssh.
//
// Chromium may draw WebGL in software here (the app itself never does that). It shares the
// machine with the page, so a flood takes longer than it would with a real GPU: compare --dom.
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { connect, createServer as createTcp } from "node:net";
import { extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright-core";
import { WebSocketServer } from "ws";
import * as fx from "./fixtures.mjs";
import { arg, chromePath, TYPES } from "./lib.mjs";

const ROOT = resolve(String(arg("root", join(import.meta.dirname, "../.."))));
const DIST = join(ROOT, "dist");
const CPU = Number(arg("cpu", 6));
const RTT = Number(arg("rtt", 120));
const MBIT = Number(arg("mbit", 8));
const ONLY = String(arg("only", "")).split(",").filter(Boolean);
const ROUNDS = Number(arg("rounds", 5));
const PROFILE = arg("profile", "");
const SSH = String(arg("ssh", ""));
const JSON_OUT = arg("json", "");
if (!existsSync(join(DIST, "index.html"))) throw new Error(`${DIST} is missing: run pnpm build first`);
const { createShells } = await import(pathToFileURL(join(ROOT, "server/src/shell.ts")).href);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pct = (list, p) => [...list].sort((a, b) => a - b)[Math.min(list.length - 1, Math.floor((list.length * p) / 100))] ?? NaN;
const ms = (n) => (Number.isFinite(n) ? `${n < 10 ? n.toFixed(1) : Math.round(n)} ms` : "never");

// --- the server: static files, fixture answers, the real terminal bridge -------------------------

const me = { ...fx.me, features: { ...fx.me.features, nodeShell: "ssh" } };
const server = createServer((req, res) => {
  const { pathname } = new URL(req.url, "http://x");
  if (pathname.startsWith("/api/")) {
    const body = pathname === "/api/auth/me" ? me : pathname === "/api/pve/cluster/resources" ? { data: fx.resources() } : { data: [] };
    return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
  }
  const file = join(DIST, pathname);
  const found = file.startsWith(DIST) && extname(file) && existsSync(file) ? file : join(DIST, "index.html");
  const cache = pathname.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache";
  res.writeHead(200, { "content-type": TYPES[extname(found)] ?? "application/octet-stream", "cache-control": cache }).end(readFileSync(found));
});
const PROMPT = "ready$ ";
// The bridge keeps a command's stderr apart; over ssh everything arrives on the terminal.
const BASH = `exec env 'PS1=${PROMPT}' bash --norc --noprofile -i 2>&1`;
const shells = createShells({ command: SSH ? ["ssh", "-tt", ...SSH.split(" "), BASH] : ["sh", "-c", BASH], max: 50 });
const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
server.on("upgrade", (req, socket, head) =>
  wss.handleUpgrade(req, socket, head, (ws) => {
    shells.attach(ws, "bench");
    const q = new URL(req.url, "http://x").searchParams; // as server/src/console.ts does
    if (q.has("cols")) ws.emit("message", Buffer.from(`1:${q.get("cols")}:${q.get("rows")}:`), false);
  }),
);
await new Promise((r) => server.listen(0, "127.0.0.1", r));

/** One direction of a link: every chunk arrives `delay` later, no faster than `bytesPerMs`. The
 *  sender is held back while `WINDOW` bytes are on the way, as TCP would. */
const WINDOW = 256 * 1024;
function pipeSlow(from, to, link) {
  // One queue and one timer: a timer per chunk can fire out of order on a busy machine, which
  // corrupts the stream, and the browser then drops the websocket.
  const queue = [];
  let queued = 0;
  let free = 0;
  let timer;
  const deliver = () => {
    timer = undefined;
    const now = performance.now();
    while (queue.length && queue[0].due <= now + 0.5) {
      const { chunk } = queue.shift();
      if (!chunk) return void to.destroy();
      queued -= chunk.length;
      if (queued <= WINDOW / 2) from.resume();
      if (!to.destroyed) to.write(chunk);
    }
    if (queue.length) timer = setTimeout(deliver, Math.max(1, queue[0].due - now));
  };
  const add = (chunk, due) => {
    queue.push({ chunk, due });
    timer ??= setTimeout(deliver, Math.max(1, due - performance.now()));
  };
  from.on("data", (chunk) => {
    free = Math.max(free, performance.now()) + chunk.length / link.bytesPerMs;
    queued += chunk.length;
    if (queued > WINDOW) from.pause();
    add(chunk, free + link.delay);
  });
  from.on("close", () => add(null, performance.now() + link.delay));
  from.on("error", () => {});
}
const link = { delay: 0, bytesPerMs: Infinity };
const proxy = createTcp((client) => {
  const up = connect(server.address().port, "127.0.0.1");
  client.setNoDelay(true);
  up.setNoDelay(true);
  pipeSlow(client, up, link);
  pipeSlow(up, client, link);
});
await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
const BASE = `http://127.0.0.1:${proxy.address().port}`;
const slowLink = () => Object.assign(link, { delay: RTT / 2, bytesPerMs: (MBIT * 1e6) / 8 / 1000 });
const fastLink = () => Object.assign(link, { delay: 0, bytesPerMs: Infinity });

// --- the browser ---------------------------------------------------------------------------------

const browser = await chromium.launch({ executablePath: chromePath(), args: ["--enable-unsafe-swiftshader", "--use-angle=swiftshader", "--ignore-gpu-blocklist", "--force-device-scale-factor=2", "--window-size=390,844"] });
const xtermChunk = readdirSync(join(DIST, "assets")).find((f) => /^xterm-.*\.js$/.test(f));

/** The node shell, open and at its prompt. `window.term` is the app's own xterm instance. */
async function openShell() {
  // A real 2x display, not Playwright's emulated one: see `emulated` in gpu.ts.
  const page = await browser.newPage({ viewport: null, hasTouch: true });
  // The app leaves software WebGL alone; here it stands in for a phone's GPU.
  await page.addInitScript(() => {
    const get = WebGL2RenderingContext.prototype.getParameter;
    WebGL2RenderingContext.prototype.getParameter = function (name) {
      const value = get.call(this, name);
      return typeof value === "string" && value.includes("SwiftShader") ? "bench GPU" : value;
    };
  });
  if (arg("dom", false)) await page.addInitScript(() => localStorage.setItem("pp-term-prefs", JSON.stringify({ v: 1, gpu: false })));
  await page.goto(`${BASE}/guests`);
  await page.evaluate(async (chunk) => {
    const mod = await import(`/assets/${chunk}`);
    const Terminal = Object.values(mod).find((v) => typeof v === "function" && v.prototype?.loadAddon) ?? Object.values(mod).map((v) => v?.Terminal).find(Boolean);
    const open = Terminal.prototype.open;
    Terminal.prototype.open = function (el) {
      window.term = this;
      window.renders = [];
      const res = open.call(this, el);
      this.onRender(() => window.renders.push(performance.now()));
      return res;
    };
    window.lastLines = (n = 6) => {
      const b = window.term.buffer.active;
      const out = [];
      for (let y = Math.max(0, b.baseY + b.cursorY - n + 1); y <= b.baseY + b.cursorY; y++) out.push(b.getLine(y)?.translateToString(true) ?? "");
      return out.join("\n");
    };
  }, xtermChunk);
  const cdp = await page.context().newCDPSession(page);
  /** Goes to the console and waits for the prompt; the time from the tap to it. */
  const visit = async () => {
    const t0 = await page.evaluate(() => {
      window.term = undefined;
      history.pushState({}, "", "/console/node");
      dispatchEvent(new PopStateEvent("popstate"));
      return performance.now();
    });
    await page.waitForFunction((p) => window.term && window.lastLines(1).startsWith(p.trim()), PROMPT, { timeout: 15_000, polling: 20 });
    return (await page.evaluate(() => performance.now())) - t0;
  };
  const leave = async () => {
    await page.evaluate(() => {
      history.pushState({}, "", "/guests");
      dispatchEvent(new PopStateEvent("popstate"));
    });
    await sleep(500);
  };
  await visit();
  await sleep(400); // the late refit and the fade
  await page.evaluate(() => window.term.focus());
  const type = (keys) => page.evaluate((k) => window.term.input(k, true), keys);
  const run = (cmd) => type(`${cmd}\r`);
  const atPrompt = (timeout = 60_000) => page.waitForFunction((p) => window.lastLines(1).trim() === p.trim(), PROMPT, { timeout, polling: 20 });
  const throttle = (rate) => cdp.send("Emulation.setCPUThrottlingRate", { rate });
  /** Main-thread seconds of work so far. */
  const busy = async () => Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics.map((m) => [m.name, m.value]));
  await cdp.send("Performance.enable");
  return { page, cdp, type, run, atPrompt, throttle, busy, visit, leave };
}

/** Frames drawn, the longest time without one, and how busy the main thread was, during `fn`. */
async function measure(s, fn) {
  await s.page.evaluate(() => {
    window.renders.length = 0;
    window.frames = [];
    window.counting = true;
    const tick = (t) => {
      window.frames.push(t);
      if (window.counting) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  const a = await s.busy();
  const t0 = performance.now();
  await fn();
  const wall = performance.now() - t0;
  const b = await s.busy();
  const { renders, frames } = await s.page.evaluate(() => ((window.counting = false), { renders: window.renders, frames: window.frames }));
  const gaps = frames.slice(1).map((t, i) => t - frames[i]);
  return {
    wall,
    busyPct: Math.round(((b.TaskDuration - a.TaskDuration) * 100_000) / wall),
    layoutMs: Math.round((b.LayoutDuration + b.RecalcStyleDuration - a.LayoutDuration - a.RecalcStyleDuration) * 1000),
    scriptMs: Math.round((b.ScriptDuration - a.ScriptDuration) * 1000),
    draws: Math.round((renders.length * 1000) / wall),
    gapP95: pct(gaps, 95),
    gapMax: Math.max(0, ...gaps),
  };
}

// --- scenarios -----------------------------------------------------------------------------------

const SCENARIOS = {
  /** Opening the node shell on the phone's link, terminal code already cached. */
  async open() {
    const s = await openShell();
    slowLink();
    await s.throttle(CPU);
    const times = [];
    for (let i = 0; i < 5; i++) {
      await s.leave();
      times.push(await s.visit());
    }
    return { "tap to prompt p50": ms(pct(times, 50)), min: ms(Math.min(...times)), max: ms(Math.max(...times)) };
  },

  /** A full screen redrawn 20 times a second the way htop does it: a header bar and rows of
   *  numbers in about eight runs of colour each. */
  async tui() {
    fastLink();
    const s = await openShell();
    const draw = `python3 -c 'import sys,time,os
r,c=[int(x) for x in os.popen("stty size").read().split()]
w=sys.stdout.write
w("\\033[?1049h\\033[?25l")
for f in range(400):
    o=["\\033[H\\033[30;42m"+"  PID USER   PRI  VIRT   RES S CPU% MEM%  TIME+ Command".ljust(c)[:c]+"\\033[0m\\r\\n"]
    for y in range(r-2):
        t=("%5d root %4d %5dM %4dM R %4.1f %4.1f %3d:%02d /usr/bin/kvm -id %d" % (900+y*37,20,y*113%9000,(y*31+f)%999,(y*7+f*3)%100,(y*3+f)%50,(f+y)//60,(f+y)%60,100+y)).ljust(c)[:c]
        o.append("".join("\\033[%dm%s"%(31+(x//6+y)%7,t[x:x+6]) for x in range(0,c,6))+"\\033[0m\\r\\n")
    w("".join(o)); sys.stdout.flush(); time.sleep(0.05)
w("\\033[?25h\\033[?1049l")'`;
    await s.page.evaluate((c) => window.term.paste(c), draw);
    await s.type("\r");
    await sleep(1500);
    await s.throttle(CPU);
    await sleep(500);
    if (PROFILE) {
      await s.cdp.send("Profiler.enable");
      await s.cdp.send("Profiler.start");
    }
    const m = await measure(s, () => sleep(5000));
    if (PROFILE) writeFileSync(String(PROFILE), JSON.stringify((await s.cdp.send("Profiler.stop")).profile));
    return { "draws/s": m.draws, "main thread busy": `${m.busyPct}%`, script: `${m.scriptMs} ms`, "style+layout": `${m.layoutMs} ms`, "frame gap p95": ms(m.gapP95), "longest gap": ms(m.gapMax) };
  },

  /** 6 MB of log at full speed: how long until it is all on screen, how responsive meanwhile. */
  async flood() {
    fastLink();
    const s = await openShell();
    await s.throttle(CPU);
    await s.run("clear");
    await sleep(300);
    const m = await measure(s, async () => {
      await s.run("seq -f 'Dec 24 11:20:21 pve kernel: [%.0f] vmbr0: port 3(tap106i0) entered forwarding state' 1 75000; echo done");
      await sleep(300);
      await s.page.waitForFunction((p) => /done\s+ready\$/.test(window.lastLines(3)), PROMPT, { timeout: 60_000, polling: 50 });
    });
    return { "until done": ms(m.wall), "draws/s": m.draws, "main thread busy": `${m.busyPct}%`, "frame gap p95": ms(m.gapP95), "longest gap": ms(m.gapMax) };
  },

  /** Ctrl+C while a command floods the screen over the phone's link. */
  async interrupt() {
    const s = await openShell();
    slowLink();
    const times = [];
    for (let i = 0; i < ROUNDS; i++) {
      await s.run("yes 'a runaway command that prints much more than the link can carry, over and over'");
      await sleep(3000);
      const t0 = performance.now();
      await s.type("\x03");
      await s.atPrompt(30_000);
      times.push(performance.now() - t0);
      await sleep(300);
    }
    return { "until the prompt": times.map(ms).join(", ") };
  },

  /** Typing at a shell prompt over the phone's link: key press to the character on screen. */
  async echo() {
    const s = await openShell();
    slowLink();
    await s.throttle(CPU);
    await s.page.evaluate(() => {
      window.echoes = [];
      let col = 0;
      document.addEventListener("keydown", () => {
        const at = performance.now();
        const want = ++col;
        const start = "ready$ ".length;
        const look = () => {
          const b = window.term.buffer.active;
          const line = b.getLine(b.baseY + b.cursorY)?.translateToString(true) ?? "";
          const guess = document.querySelector("[data-testid=echo-guess]")?.textContent ?? "";
          if (line.length + guess.length >= start + want) window.echoes.push(performance.now() - at);
          else if (performance.now() - at < 3000) requestAnimationFrame(look);
        };
        requestAnimationFrame(look);
      }, true);
    });
    for (const ch of "systemctlstatuspveproxylogs") {
      await s.page.keyboard.press(ch);
      await sleep(90);
    }
    await sleep(700);
    const list = await s.page.evaluate(() => window.echoes);
    return { "key to screen p50": ms(pct(list, 50)), p95: ms(pct(list, 95)), n: list.length };
  },

  /** Pasting a 200 KB file: how long the page stands still. */
  async paste() {
    fastLink();
    const s = await openShell();
    await s.run("cat > /dev/null");
    await sleep(300);
    await s.throttle(CPU);
    const times = [];
    for (let i = 0; i < 3; i++) {
      times.push(
        await s.page.evaluate(() => {
          const text = "option = value # a line of a configuration file\n".repeat(4200);
          const at = performance.now();
          window.term.paste(text);
          return performance.now() - at;
        }),
      );
      await sleep(1000);
    }
    return { "page blocked p50": ms(pct(times, 50)), max: ms(Math.max(...times)) };
  },

  /** A finger dragging and then flinging through the scrollback. */
  async scroll() {
    fastLink();
    const s = await openShell();
    await s.run("seq -f 'line %.0f of a long log with enough text to fill the row' 1 2000");
    await sleep(800);
    await s.atPrompt();
    await s.throttle(CPU);
    await s.page.evaluate(() => {
      window.positions = [];
      const y = () => {
        const el = document.querySelector(".xterm-screen");
        const shift = new DOMMatrix(getComputedStyle(el).transform).m42;
        const cell = el.clientHeight / window.term.rows;
        window.positions.push([performance.now(), window.term.buffer.active.viewportY - shift / cell]);
        window.raf = requestAnimationFrame(y);
      };
      y();
    });
    const top = await s.page.evaluate(() => window.term.buffer.active.viewportY);
    const touch = (type, y) => s.cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x: 200, y }] });
    let lifted = 0;
    const m = await measure(s, async () => {
      await touch("touchStart", 250);
      let y = 250;
      for (const step of [...Array(15).fill(12), ...Array(6).fill(45)]) {
        await touch("touchMove", (y += step));
        await sleep(12);
      }
      await touch("touchEnd", y);
      lifted = await s.page.evaluate(() => window.term.buffer.active.viewportY);
      await sleep(1500);
    });
    const { end, moves } = await s.page.evaluate(() => {
      cancelAnimationFrame(window.raf);
      const p = window.positions.map((x) => x[1]);
      return { end: window.term.buffer.active.viewportY, moves: p.filter((v, i) => i && v !== p[i - 1]).length };
    });
    return { "rows while dragging": top - lifted, "rows after letting go": lifted - end, "distinct positions": moves, "frame gap p95": ms(m.gapP95), "main thread busy": `${m.busyPct}%` };
  },
};

const results = {};
try {
  for (const [name, fn] of Object.entries(SCENARIOS)) {
    if (ONLY.length && !ONLY.includes(name)) continue;
    fastLink();
    try {
      results[name] = await fn();
    } catch (e) {
      results[name] = { failed: e.message.split("\n")[0] };
    }
    console.log(`${name.padEnd(10)} ${Object.entries(results[name]).map(([k, v]) => `${k} ${v}`).join(" · ")}`);
    for (const p of browser.contexts().flatMap((c) => c.pages())) await p.close();
  }
} finally {
  await browser.close();
  shells.closeAll();
  proxy.close();
  server.close();
}
if (JSON_OUT) writeFileSync(String(JSON_OUT), JSON.stringify({ cpu: CPU, rtt: RTT, mbit: MBIT, results }, null, 2) + "\n");
process.exit(0);
