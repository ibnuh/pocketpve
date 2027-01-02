import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { resolve } from "node:path";
import type { Writable } from "node:stream";
import { WebSocket, type RawData } from "ws";
import { sshEnv } from "./sensors.ts";
import { createOutput } from "./term-output.ts";

// A local command (in production: ssh to the PVE host) on a real pseudo terminal, bridged to
// a browser websocket in the same framing the PVE termproxy bridge uses. Node has no PTY API,
// so the terminal lives in a small python helper that talks plain pipes.

export const PTY_HELPER = resolve(import.meta.dirname, "../helpers/pty-bridge.py");
/** Input a terminal holds before it is ready, and frames held while the node is looked up. */
export const MAX_QUEUED_BYTES = 64 * 1024;
const MAX_STDERR = 4000;
const MAX_DIM = 1000;
const DEFAULT_SIZE = { cols: 80, rows: 24 };

export type TermFrame = { type: "input"; data: Buffer } | { type: "resize"; cols: number; rows: number } | { type: "ack"; total: number } | { type: "skip" } | { type: "unwatched" };

/** Parses a browser frame: input `0:<utf8 byte length>:<data>`, resize `1:<cols>:<rows>:`,
 *  ack `2:<bytes drawn since connecting>:`, skip `3:` or unwatched `4:` (term-output.ts explains
 *  the last three). */
export function parseTermFrame(frame: Buffer): TermFrame | null {
  if (frame[1] !== 0x3a) return null;
  if (frame[0] === 0x30) {
    // The data may itself contain ":" and multi-byte characters, so cut by byte length.
    const colon = frame.indexOf(0x3a, 2);
    if (colon < 3 || colon > 10) return null;
    const digits = frame.subarray(2, colon).toString("latin1");
    if (!/^\d+$/.test(digits)) return null;
    const data = frame.subarray(colon + 1, colon + 1 + Number(digits));
    return data.length ? { type: "input", data } : null;
  }
  if (frame[0] === 0x31) {
    const m = /^1:(\d{1,9}):(\d{1,9}):$/.exec(frame.toString("latin1"));
    if (!m) return null;
    const cols = Number(m[1]);
    const rows = Number(m[2]);
    if (cols < 1 || rows < 1) return null;
    // A zoomed-out browser on a big screen can ask for more than MAX_DIM: clamp rather than
    // drop it, so the first resize always starts the shell.
    return { type: "resize", cols: Math.min(cols, MAX_DIM), rows: Math.min(rows, MAX_DIM) };
  }
  if (frame[0] === 0x32) {
    const m = /^2:(\d{1,15}):$/.exec(frame.toString("latin1"));
    return m ? { type: "ack", total: Number(m[1]) } : null;
  }
  if (frame.length === 2 && frame[0] === 0x33) return { type: "skip" };
  if (frame.length === 2 && frame[0] === 0x34) return { type: "unwatched" };
  return null;
}

/**
 * The argv for an interactive login shell on the host, or for `remote` instead of the shell.
 * `target` and `port` come validated from config; `remote` must be a fixed string.
 */
export function sshShellCommand(target: string, port: number | null, remote?: string): string[] {
  return [
    "ssh",
    "-tt",
    // No escape character: a pasted line that starts with "~." would hang up, and "~^Z" stop ssh.
    "-o", "EscapeChar=none",
    "-o", "BatchMode=yes",
    "-o", "ConnectTimeout=8",
    "-o", "ServerAliveInterval=30",
    "-o", "ServerAliveCountMax=3",
    ...(port ? ["-p", String(port)] : []),
    "--",
    target,
    ...(remote ? [remote] : []),
  ];
}

/** What the upgrade terminal runs on the host: always this, never anything from a request. */
export const UPGRADE_COMMAND = "apt-get dist-upgrade";

export function hasPython(python = "python3"): boolean {
  const probe = spawnSync(python, ["-c", "import pty, termios, fcntl, select, signal"], { stdio: "ignore", timeout: 5000 });
  return probe.status === 0;
}

/** The session gets what ssh needs and none of the server's secrets. */
const shellEnv = (): NodeJS.ProcessEnv => ({ ...sshEnv(), TERM: "xterm-256color" });

export const toBuffer = (data: RawData): Buffer =>
  Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);

/** Closes a websocket in whatever state it is. */
export function stop(ws: WebSocket | undefined): void {
  if (!ws) return;
  if (ws.isPaused) ws.resume(); // paused for backpressure: let the close handshake through
  if (ws.readyState === WebSocket.OPEN) ws.close();
  else if (ws.readyState === WebSocket.CONNECTING) ws.terminate();
}

/** ssh's own exit status. A shell can end with it too: then ssh says no more than its goodbye. */
const SSH_FAILED = 255;
const SSH_GOODBYE = /^Connection to \S+ closed\.\r?$/gm;

/** The last thing the command said on stderr, made safe to show. */
function lastLine(stderr: string): string {
  const lines = stderr
    .replace(/[^\x20-\x7e\n]/g, "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  return (lines.at(-1) ?? "").slice(0, 300);
}

/**
 * A terminal's or console's input. Frames that arrive once the server has started closing the
 * socket (app lock, sign-out) are dropped: `ws` still emits them until the browser answers.
 */
export function onBrowserMessage(browser: WebSocket, handle: (data: RawData, isBinary: boolean) => void) {
  const listener = (data: RawData, isBinary: boolean) => {
    if (browser.readyState === WebSocket.OPEN) handle(data, isBinary);
  };
  browser.on("message", listener);
  return listener;
}

/** What one session runs, for a terminal whose command is chosen when it opens. */
export interface ShellRun {
  /** The command to run on the terminal, as an argv (no shell involved). */
  command: string[];
  /** For a command (not a shell): printed with its exit status on the terminal before closing. */
  reportExit?: string;
  /** Called when a session that got ready has ended. */
  onEnd?: () => void;
}

/** Without a `command`, every `attach` brings its own. */
export interface ShellOptions extends Partial<ShellRun> {
  /** Concurrent sessions; further ones are answered with an `error` frame. */
  max?: number;
  python?: string;
  /** How long to wait for the browser's first resize before starting at 80x24. */
  sizeWaitMs?: number;
  /** Names the session in messages ("Node shell", "Upgrade"). */
  name?: string;
}

export interface Shells {
  attach(browser: WebSocket, label: string, run?: ShellRun): void;
  closeAll(): void;
  readonly active: number;
}

export function createShells(options: ShellOptions): Shells {
  const { command, max = 4, python = "python3", sizeWaitMs = 250, name = "Node shell", reportExit, onEnd } = options;
  const children = new Set<ChildProcess>();
  let active = 0;

  function kill(child: ChildProcess): void {
    // No pid: it never started (spawn failed), so there is nothing to signal.
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
    // The helper takes the whole session down on SIGTERM; SIGKILL is for a helper that hangs
    // (the kernel then hangs up the terminal, which ends ssh as well).
    child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), 3000);
    timer.unref();
    child.once("close", () => clearTimeout(timer));
  }

  function attach(browser: WebSocket, label: string, run?: ShellRun): void {
    const { command: argv = [], reportExit: report, onEnd: ended } = run ?? { command, reportExit, onEnd };
    const send = (message: object) => browser.readyState === WebSocket.OPEN && browser.send(JSON.stringify(message));
    if (browser.readyState !== WebSocket.OPEN) return;
    if (run === undefined && !command) throw new Error(`${name}: no command`);
    if (active >= max) {
      console.warn(`console refuse ${label} (${active} shells already open)`);
      send({
        type: "error",
        message:
          max === 1 ? `${name} is already running in another window.` : `Too many shells are open (limit ${max}). Close one and try again.`,
      });
      return browser.close();
    }

    active++;
    const started = Date.now();
    console.log(`console open ${label}`);

    let child: ChildProcess | undefined;
    let stdin: Writable | undefined;
    let control: Writable | undefined;
    let ready = false;
    let closed = false;
    let stderr = "";
    let size: { cols: number; rows: number } | null = null;
    const queued: Buffer[] = [];
    let queuedBytes = 0;
    let sizeTimer: NodeJS.Timeout | undefined;
    const output = createOutput(browser);

    const close = (why?: string) => {
      if (closed) return;
      closed = true;
      active--;
      clearTimeout(sizeTimer);
      output.close(); // a pipe that stays paused never ends, and the child would never be forgotten
      if (child) kill(child);
      stop(browser);
      const secs = Math.round((Date.now() - started) / 1000);
      console.log(`console close ${label} after ${secs}s${why ? ` (${why})` : ""}`);
    };
    const failWith = (message: string) => {
      send({ type: "error", message });
      close(message);
    };

    function start(): void {
      if (closed || child || browser.readyState !== WebSocket.OPEN) return;
      clearTimeout(sizeTimer);
      const { cols, rows } = size ?? DEFAULT_SIZE;
      // An argv array and no shell: nothing in `argv` is ever interpreted here.
      // -I -S: the helper needs the standard library only, and starts sooner without the rest.
      const proc = spawn(python, ["-I", "-S", PTY_HELPER, "--size", `${cols}x${rows}`, "--", ...argv], {
        stdio: ["pipe", "pipe", "pipe", "pipe"],
        env: shellEnv(),
      });
      child = proc;
      children.add(proc);
      stdin = proc.stdin!;
      control = proc.stdio[3] as Writable;
      // Writes race with the exit of the helper; an unhandled EPIPE would take the server down.
      stdin.on("error", () => {});
      control.on("error", () => {});

      proc.stdout!.on("data", (chunk: Buffer) => {
        if (!ready) {
          // The first byte from the session is the sign that login worked.
          ready = true;
          stderr = "";
          send({ type: "ready" });
          // What was typed early stays unwritten if the socket has been closed meanwhile.
          if (browser.readyState === WebSocket.OPEN) for (const data of queued.splice(0)) stdin!.write(data);
        }
        output.send(chunk, proc.stdout!);
      });
      proc.stderr!.on("data", (chunk: Buffer) => {
        if (!ready) {
          if (stderr.length < MAX_STDERR) stderr += chunk.toString("utf8");
          return;
        }
        stderr = (stderr + chunk.toString("utf8")).slice(-MAX_STDERR);
        // Later diagnostics ("Connection to host closed.") belong on the terminal.
        output.send(Buffer.from(chunk.toString("utf8").replace(/\r?\n/g, "\r\n")), proc.stderr!);
      });
      proc.on("error", (e) => {
        // A failed spawn never emits "close" in every Node version: forget it here as well.
        children.delete(proc);
        failWith(`Cannot start the shell helper: ${e.message}`);
      });
      proc.on("close", (code, signal) => {
        children.delete(proc);
        const how = signal ? `signal ${signal}` : `exit ${code}`;
        if (ready) {
          output.close(); // what a skip kept back goes out before the last line
          if (report && browser.readyState === WebSocket.OPEN) {
            const note = code === 0 ? "finished" : `ended with ${signal ? `signal ${signal}` : `exit status ${code}`}`;
            browser.send(Buffer.from(`\r\n\x1b[1m--- ${report} ${note} ---\x1b[0m\r\n`), { binary: true });
          }
          ended?.();
          // The link broke, nobody left the shell: the page connects again after an error.
          const lost = code === SSH_FAILED && lastLine(stderr.replace(SSH_GOODBYE, ""));
          return lost ? failWith(`Connection to the host lost: ${lost}`) : close(how);
        }
        const said = lastLine(stderr);
        failWith(said ? `${name} failed: ${said}` : `${name} ended before it was ready (${how})`);
      });
    }

    onBrowserMessage(browser, (data, isBinary) => {
      if (isBinary || closed) return;
      const frame = parseTermFrame(toBuffer(data));
      if (!frame) return;
      if (frame.type === "ack") output.ack(frame.total);
      else if (frame.type === "skip") output.skip();
      else if (frame.type === "unwatched") output.unwatched();
      else if (frame.type === "resize") {
        size = frame;
        if (control) control.write(`${frame.cols} ${frame.rows}\n`);
        else start(); // the first resize is the size the session starts with
      } else if (ready) {
        output.typed();
        // A busy terminal: stop reading the browser until the helper has taken the input.
        if (!stdin!.write(frame.data) && !browser.isPaused) {
          browser.pause();
          stdin!.once("drain", () => browser.resume());
        }
      } else if (queuedBytes + frame.data.length <= MAX_QUEUED_BYTES) {
        queuedBytes += frame.data.length;
        queued.push(frame.data);
      }
    });
    browser.on("close", () => close());
    browser.on("error", () => close("browser socket error"));

    sizeTimer = setTimeout(start, sizeWaitMs);
  }

  function closeAll(): void {
    for (const child of children) kill(child);
  }

  return {
    attach,
    closeAll,
    get active() {
      return active;
    },
  };
}
