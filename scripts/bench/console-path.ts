// What the server's half of a console costs, without a browser or a link: a websocket client on this
// machine talks to the real bridge (server/src/shell.ts) with a local bash. No host is contacted.
//
//   node scripts/bench/console-path.ts                          this checkout
//   node scripts/bench/console-path.ts --roots=../old,.         two checkouts in turns
//
// Options: --rounds=3  --mb=100 (size of the flood)
//
// "echo" is key to echoed character, "interrupt" Ctrl+C to the prompt in a flood that is held back,
// "open" the connection to the prompt, "idle" the wake-ups of an open terminal nobody uses.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync, readdirSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { WebSocket, WebSocketServer } from "ws";

const arg = (name: string, fallback: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const PROMPT = "ready$ ";

if (process.argv[2] === "--serve") {
  const { createShells } = (await import(pathToFileURL(join(process.argv[3]!, "server/src/shell.ts")).href)) as typeof import("../../server/src/shell.ts");
  console.log = () => {};
  const shells = createShells({ command: ["sh", "-c", `exec env 'PS1=${PROMPT}' bash --norc --noprofile -i 2>&1`], max: 50 });
  const server = createServer();
  const wss = new WebSocketServer({ server, perMessageDeflate: false });
  wss.on("connection", (ws) => shells.attach(ws, "bench"));
  server.listen(0, "127.0.0.1", () => process.send!((server.address() as AddressInfo).port));
  process.on("disconnect", () => {
    shells.closeAll();
    process.exit(0);
  });
} else await main();

/** Processor time in ms (a tick is 10 ms) and the times it went to sleep by itself. */
function usage(pid: number) {
  const stat = readFileSync(`/proc/${pid}/stat`, "latin1").split(") ")[1]!.split(" ");
  const sleeps = Number(/^voluntary_ctxt_switches:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/status`, "latin1"))![1]);
  return { cpu: (Number(stat[11]) + Number(stat[12])) * 10, sleeps };
}
function helperOf(pid: number): number {
  return readdirSync("/proc").map(Number).filter((p) => p && parentOf(p) === pid).at(-1)!;
}
function parentOf(pid: number): number {
  try {
    return Number(readFileSync(`/proc/${pid}/stat`, "latin1").split(") ")[1]!.split(" ")[1]);
  } catch {
    return 0;
  }
}

async function open(port: number) {
  const at = performance.now();
  const ws = new WebSocket(`ws://127.0.0.1:${port}`, { perMessageDeflate: false });
  ws.binaryType = "nodebuffer";
  const state = { total: 0, messages: 0, tail: "" };
  let check = () => {};
  const late = { ms: 0 };
  ws.on("message", (data: Buffer, binary) => {
    if (!binary) return;
    state.total += data.length;
    state.messages++;
    state.tail = (state.tail + data.subarray(-200).toString("latin1")).slice(-200);
    // As a page does, half a round trip of 30 ms later each way.
    if (state.total - acked >= 16384) {
      const drawn = (acked = state.total);
      if (late.ms) setTimeout(() => ws.readyState === ws.OPEN && ws.send(`2:${drawn}:`), late.ms);
      else ws.send(`2:${drawn}:`);
    }
    check();
  });
  let acked = 0;
  await once(ws, "open");
  ws.send("2:0:");
  ws.send("1:80:24:");
  const until = (done: () => boolean) =>
    new Promise<void>((ok) => {
      check = () => done() && ok();
      check();
    });
  const type = (text: string) => ws.send(`0:${Buffer.byteLength(text)}:${text}`);
  await until(() => state.tail.endsWith(PROMPT));
  return { ws, state, until, type, late, took: performance.now() - at };
}

async function measure(root: string, mb: number) {
  const child = spawn(process.execPath, [import.meta.filename, "--serve", resolve(root)], { stdio: ["ignore", "inherit", "inherit", "ipc"] });
  const [port] = (await once(child, "message")) as [number];
  const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
  const opens: number[] = [];
  for (let i = 0; i < 10; i++) {
    const s = await open(port);
    opens.push(s.took);
    s.ws.close();
    await once(s.ws, "close");
  }
  await sleep(300); // the helpers of those are gone
  const s = await open(port);
  const helper = helperOf(child.pid!);
  const echoes: number[] = [];
  for (let i = 0; i < 300; i++) {
    const want = s.state.total + 1;
    const at = performance.now();
    s.type("x");
    await s.until(() => s.state.total >= want);
    echoes.push(performance.now() - at);
    if (i % 60 === 59) {
      s.type("\x15");
      await sleep(20);
    } else await sleep(2);
  }
  const idle0 = [usage(child.pid!), usage(helper)];
  await sleep(4000);
  const idle = [usage(child.pid!).sleeps - idle0[0]!.sleeps, usage(helper).sleeps - idle0[1]!.sleeps];

  const before = [usage(child.pid!), usage(helper)];
  const from = { ...s.state };
  const at = performance.now();
  s.type(`yes 'Dec 24 11:20:21 pve kernel: vmbr0: port 3(tap106i0) entered forwarding state' | head -c ${mb}M; echo; echo fin''ished\r`);
  await s.until(() => s.state.tail.includes("finished\r\n"));
  const wall = performance.now() - at;
  const moved = (s.state.total - from.total) / 1e6;
  const cpu = [usage(child.pid!).cpu - before[0]!.cpu, usage(helper).cpu - before[1]!.cpu];
  const flood = { "flood MB/s": (moved * 1000) / wall, "server ms/MB": cpu[0]! / moved, "helper ms/MB": cpu[1]! / moved, "messages/MB": (s.state.messages - from.messages) / moved };

  const stops: number[] = [];
  s.late.ms = 30;
  for (let i = 0; i < 10; i++) {
    await s.until(() => s.state.tail.endsWith(PROMPT));
    s.type("yes 'a runaway command'\r");
    await sleep(300);
    s.state.tail = "";
    const pressed = performance.now();
    s.type("\x03");
    s.ws.send("3:");
    await s.until(() => s.state.tail.endsWith(PROMPT));
    stops.push(performance.now() - pressed);
  }
  s.ws.close();
  child.disconnect();
  await once(child, "exit");
  return { "open ms": median(opens), "echo ms": median(echoes), "echo p95 ms": echoes.sort((a, b) => a - b)[285]!, "interrupt ms": median(stops), ...flood, "idle wake-ups/s server": idle[0]! / 4, "idle wake-ups/s helper": idle[1]! / 4 };
}

function median(list: number[]) {
  return [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)]!;
}

async function main() {
  const roots = arg("roots", ".").split(",");
  const rounds = Number(arg("rounds", "3"));
  const all = roots.map(() => new Map<string, number[]>());
  for (let i = 0; i < rounds; i++)
    for (const [n, root] of roots.entries())
      for (const [name, value] of Object.entries(await measure(root, Number(arg("mb", "100"))))) all[n]!.set(name, [...(all[n]!.get(name) ?? []), value]);
  for (const name of all[0]!.keys())
    console.log(name.padEnd(24), all.map((m) => m.get(name)!).map((v) => `${median(v).toFixed(2)} (${Math.min(...v).toFixed(2)} to ${Math.max(...v).toFixed(2)})`.padEnd(28)).join(""));
}
