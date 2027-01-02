/** Terminal websocket client for `WS /api/console/term` (see docs/app-api.md, "Consoles").
 *
 *  - server -> browser: text frames are JSON control messages ({type:"ready"} /
 *    {type:"error",message}), binary frames are raw terminal output;
 *  - browser -> server: `0:<utf8 byte length>:<data>` (input), `1:<cols>:<rows>:` (resize),
 *    `2:<bytes>:` (how much output has been drawn since the socket opened: the server keeps
 *    little more than that underway, so that Ctrl+C is not stuck behind a flood), `3:` (after a
 *    Ctrl+C: leave out what is still waiting), `4:` (the page is in the background and hardly
 *    draws: do not hold output back for it, until the next `2:`).
 *
 *  No DOM imports: the socket is injected through a factory so the state machine is unit
 *  tested with a fake. There is deliberately no auto-reconnect; the UI offers a button. */
import { getHostId } from "./host.ts";

const encoder = new TextEncoder();

/** UTF-8 byte length of a string (NOT its .length: "é" is 2 bytes, "😀" is 4). */
export function utf8Length(data: string): number {
  return encoder.encode(data).length;
}

/** The same for one character. By its number: encoding every character of a long paste on its own
 *  froze the page for seconds on a phone. Half a surrogate pair is sent as U+FFFD, 3 bytes too. */
function charBytes(ch: string): number {
  const cp = ch.codePointAt(0)!;
  return cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
}

/** Keep input frames small. PVE's termproxy is believed to read into a fixed buffer of a
 *  few KiB (not verified here); 1 KiB frames are safe either way and cost nothing. */
export const MAX_INPUT_BYTES = 1024;

/** Input frames for `data`: `0:<bytes>:<data>`, split on code-point boundaries so that no
 *  frame carries more than `maxBytes` of payload (long pastes). */
export function encodeInput(data: string, maxBytes: number = MAX_INPUT_BYTES): string[] {
  if (!data) return [];
  const frames: string[] = [];
  let chunk = "";
  let bytes = 0;
  // for..of iterates code points, so a surrogate pair is never cut in half.
  for (const ch of data) {
    const n = charBytes(ch);
    if (bytes > 0 && bytes + n > maxBytes) {
      frames.push(`0:${bytes}:${chunk}`);
      chunk = "";
      bytes = 0;
    }
    chunk += ch;
    bytes += n;
  }
  if (bytes > 0) frames.push(`0:${bytes}:${chunk}`);
  return frames;
}

/** Resize frame `1:<cols>:<rows>:`; undefined for sizes that make no sense. */
export function encodeResize(cols: number, rows: number): string | undefined {
  const c = Math.floor(cols);
  const r = Math.floor(rows);
  if (!Number.isFinite(c) || !Number.isFinite(r) || c < 2 || r < 1) return undefined;
  return `1:${c}:${r}:`;
}

/** Report drawn output at least this often. Half of the server's smallest window, so that an
 *  unreported rest never holds it up. */
export const ACK_EVERY = 16 * 1024;
/** And as soon as all that arrived is drawn, but not more often than once per frame: the server
 *  measures the link by these reports (server/src/term-window.ts), and on a slow one 16 KiB are
 *  long underway. */
export const ACK_MS = 16;

export type ControlMessage = { type: "ready" } | { type: "error"; message: string };

/** Parse a text frame from the server. Unknown or malformed frames yield undefined. */
export function parseControl(text: string): ControlMessage | undefined {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!v || typeof v !== "object") return undefined;
  const o = v as { type?: unknown; message?: unknown };
  if (o.type === "ready") return { type: "ready" };
  if (o.type === "error") return { type: "error", message: typeof o.message === "string" && o.message ? o.message : "Console error" };
  return undefined;
}

export interface TermTarget {
  /** `upgrade` runs apt-get dist-upgrade on the node, `ct-upgrade` in a container (SSH only). */
  kind: "node" | "upgrade" | "ct-upgrade" | "lxc" | "qemu";
  node: string;
  vmid?: number | undefined;
}

/** Path + query of the terminal websocket (the caller prefixes ws(s)://host). With the size
 *  known, the session can start before the first resize frame. */
export function termSocketPath(target: TermTarget, size?: { cols: number; rows: number } | undefined): string {
  const q = new URLSearchParams({ kind: target.kind, node: target.node });
  if (target.kind !== "node" && target.kind !== "upgrade" && target.vmid !== undefined) q.set("vmid", String(target.vmid));
  if (size && encodeResize(size.cols, size.rows)) {
    q.set("cols", String(size.cols));
    q.set("rows", String(size.rows));
  }
  return `/api/console/term?${q.toString()}`;
}

/** ws:// or wss:// URL on the page's own origin. It names the selected Proxmox host in
 *  `?host=`, since browsers cannot set headers on a websocket. */
export function wsUrl(path: string, loc: { protocol: string; host: string }, host: string | null = getHostId()): string {
  const withHost = host ? `${path}${path.includes("?") ? "&" : "?"}host=${encodeURIComponent(host)}` : path;
  return `${loc.protocol === "https:" ? "wss" : "ws"}://${loc.host}${withHost}`;
}

export type TermState =
  | { status: "idle" }
  | { status: "connecting" }
  | { status: "connected" }
  | {
      status: "closed";
      /** Human reason, always set. */
      reason: string;
      /** True when the session had been established (so "ended"), false when it never got ready. */
      wasConnected: boolean;
    };

/** The subset of WebSocket the client needs (lets tests inject a fake). */
export interface SocketLike {
  binaryType: string;
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null;
}

export interface TermSocketOptions {
  /** Asked for on every connect. */
  url: () => string;
  createSocket: (url: string) => SocketLike;
  onState: (state: TermState) => void;
  /** Raw terminal output. Pass the bytes straight to xterm (it decodes UTF-8 across frames), and
   *  call `drawn` once they are parsed. */
  onData: (bytes: Uint8Array, drawn: () => void) => void;
  /** May output that is still waiting be left out after a Ctrl+C? Not while a program draws the
   *  whole screen: it would miss a part of its picture. Default: never. */
  canSkip?: () => boolean;
}

const OPEN = 1;
const INTERRUPT = "\x03";

/** One connection attempt at a time: idle -> connecting -> connected -> closed.
 *  `connect()` from idle/closed starts a new attempt (the Reconnect button). */
export class TermSocket {
  private opts: TermSocketOptions;
  private ws: SocketLike | undefined;
  private current: TermState = { status: "idle" };
  private size: { cols: number; rows: number } | undefined;
  private serverError: string | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** Bytes drawn from the current socket, and how many of them the server knows about. */
  private drawn = 0;
  private reported = 0;
  private reportedAt = -Infinity;
  private arrived = 0;
  private watched = true;
  /** Bumped on every attempt so that events of an abandoned socket are ignored. */
  private attempt = 0;

  constructor(opts: TermSocketOptions) {
    this.opts = opts;
  }

  get state(): TermState {
    return this.current;
  }

  private setState(next: TermState): void {
    this.current = next;
    this.opts.onState(next);
  }

  connect(): void {
    if (this.current.status === "connecting" || this.current.status === "connected") return;
    const attempt = ++this.attempt;
    this.serverError = undefined;
    this.setState({ status: "connecting" });

    let ws: SocketLike;
    try {
      ws = this.opts.createSocket(this.opts.url());
    } catch (e) {
      this.finish(attempt, e instanceof Error ? e.message : "Could not open the console connection");
      return;
    }
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    let opened = false;
    this.drawn = this.arrived = 0;
    const output = (bytes: Uint8Array) => {
      this.arrived += bytes.length;
      this.opts.onData(bytes, () => {
        if (attempt !== this.attempt) return;
        this.drawn += bytes.length;
        const all = this.drawn === this.arrived && performance.now() - this.reportedAt >= ACK_MS;
        if (all || this.drawn - this.reported >= ACK_EVERY) this.report();
      });
    };

    this.timer = setTimeout(() => {
      if (attempt !== this.attempt || this.current.status !== "connecting") return;
      this.serverError = "Timed out waiting for the console";
      this.ws?.close();
      this.finish(attempt);
    }, 20_000);

    ws.onopen = () => {
      if (attempt !== this.attempt) return;
      opened = true;
      this.report(); // says that this page does
      // The server queues frames sent before "ready": the size goes out as early as possible.
      this.sendSize();
    };
    ws.onmessage = (ev) => {
      if (attempt !== this.attempt) return;
      const data = ev.data;
      if (typeof data === "string") {
        const msg = parseControl(data);
        if (msg?.type === "ready") {
          clearTimeout(this.timer);
          if (this.current.status === "connecting") {
            this.setState({ status: "connected" });
            // Again after ready (and so after every reconnect): a new pty starts at 80x24.
            this.sendSize();
          }
        } else if (msg?.type === "error") this.serverError = msg.message;
        return;
      }
      if (data instanceof ArrayBuffer) output(new Uint8Array(data));
      else if (ArrayBuffer.isView(data)) output(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    };
    ws.onclose = (ev) => {
      if (attempt !== this.attempt) return;
      const wasConnected = this.current.status === "connected";
      let reason = this.serverError;
      if (!reason) {
        if (wasConnected) reason = ev.code === 1006 ? "Connection lost" : "Session ended";
        else if (opened) reason = "The console closed before it was ready";
        else reason = "Could not connect: the server refused the console or is unreachable";
      }
      this.finish(attempt, reason);
    };
  }

  private finish(attempt: number, reason?: string): void {
    if (attempt !== this.attempt) return;
    clearTimeout(this.timer);
    const wasConnected = this.current.status === "connected";
    this.ws = undefined;
    if (this.current.status === "closed") return;
    this.setState({ status: "closed", reason: reason ?? this.serverError ?? "Connection closed", wasConnected });
  }

  private sendSize(): void {
    if (!this.size || !this.ws || this.ws.readyState !== OPEN) return;
    const frame = encodeResize(this.size.cols, this.size.rows);
    if (frame) this.ws.send(frame);
  }

  /** Tells the server how much is drawn. A page in the background does not, see `setWatched`. */
  private report(): void {
    if (!this.watched || !this.ws || this.ws.readyState !== OPEN) return;
    this.reported = this.drawn;
    this.reportedAt = performance.now();
    this.ws.send(`2:${this.drawn}:`);
  }

  /** Is the page in view? Browsers slow down one that is not. */
  setWatched(watched: boolean): void {
    if (watched === this.watched) return;
    this.watched = watched;
    if (watched) this.report();
    else if (this.ws?.readyState === OPEN) this.ws.send("4:");
  }

  /** Terminal input (keys, paste). Dropped unless the session is established. */
  send(data: string): boolean {
    if (this.current.status !== "connected" || !this.ws || this.ws.readyState !== OPEN) return false;
    for (const frame of encodeInput(data)) this.ws.send(frame);
    if (data === INTERRUPT && this.opts.canSkip?.()) this.ws.send("3:");
    return true;
  }

  /** Remember the size and tell the server when possible (also re-sent on ready). */
  resize(cols: number, rows: number): void {
    if (this.size && this.size.cols === cols && this.size.rows === rows) return;
    this.size = { cols, rows };
    this.sendSize();
  }

  /** Close for good (unmount). No state change is reported afterwards. */
  dispose(): void {
    this.attempt++;
    clearTimeout(this.timer);
    this.ws?.close();
    this.ws = undefined;
    this.current = { status: "idle" };
  }

  /** User-initiated disconnect: ends in `closed` with the given reason. */
  disconnect(reason = "Disconnected"): void {
    if (this.current.status !== "connecting" && this.current.status !== "connected") return;
    const wasConnected = this.current.status === "connected";
    this.attempt++; // events of the socket being closed are ignored from here on
    clearTimeout(this.timer);
    this.ws?.close();
    this.ws = undefined;
    this.setState({ status: "closed", reason, wasConnected });
  }
}
