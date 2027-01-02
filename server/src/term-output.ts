import { WebSocket } from "ws";
import { createWindow } from "./term-window.ts";

/**
 * Terminal output on its way to one browser. The terminal page reports how many bytes it has
 * drawn (`2:<total>:` frames), and no more undrawn bytes are underway than its link and its drawing
 * carry in a round trip (term-window.ts): in this server, in a reverse proxy, on the phone's link
 * and in the page together. Everything beyond that stays in the program, which waits as it would
 * for a slow terminal. That is what makes
 * Ctrl+C answer in the middle of a flood: whatever is underway is drawn before the prompt comes
 * back, and without a limit that was megabytes.
 *
 * ssh keeps up to a megabyte more of its own underway and has no setting for it. So a page that
 * sent Ctrl+C while output was held back also asks to skip (`3:`): what was printed before the
 * interrupt is read at full speed and left out, except for its end, with a note in its place. The
 * terminal says itself where that ends: it prints "^C" when it takes the key.
 *
 * A page in the background is throttled or frozen by its browser and hardly draws. It says so
 * (`4:`), and gets as much as its socket takes until it reports again: an upgrade must not come
 * to a halt because the phone went into a pocket.
 */
/** The socket's own queue, which is this server's memory: for a page that does not report (in the
 *  background, or loaded before the server was updated), or reports what it never got. */
const SOCKET_WINDOW = 4 * 1024 * 1024;
/** Output held back this recently: more of it is still on its way from the program. */
const HELD_LATELY_MS = 1000;

/** How much of the skipped output is shown after all: a phone screen or two, prompt included. */
export const SKIP_TAIL = 8 * 1024;
/** What a terminal prints for Ctrl+C. Everything after it was printed after the interrupt. */
const INTERRUPTED = "^C";
/** A terminal that prints no "^C" (`stty -echoctl`, a program that reads the keys itself): the
 *  skipping ends when nothing came for this long: the program has stopped ... */
const SKIP_QUIET_MS = 50;
/** ... or here, when it goes on printing. */
const SKIP_MAX_MS = 1500;
/** Quiet may also be a link that stalled. Output that piles up again this soon after the
 *  interrupt, with nothing typed since, is still what was interrupted: it is skipped as well. */
const SKIP_AGAIN_MS = 5000;
/** Mode switches (alternate screen, cursor, bracketed paste, mouse) count even when skipped. */
// eslint-disable-next-line no-control-regex
const MODE = /\x1b\[\?[\d;]{1,20}[hl]/g;
/** Longer than any match of MODE: what a piece keeps of the one before it. */
const MODE_CARRY = 24;
/** Mode switches remembered during a skip: far more than a terminal has, so that output made of
 *  ever new ones cannot fill the server's memory. */
export const MAX_MODES = 64;

/** Where output comes from: a pipe of the shell helper, or the websocket of PVE's termproxy. */
export interface OutputSource {
  pause(): unknown;
  resume(): unknown;
}

export interface TermOutput {
  /** Sends a chunk, and holds `source` back while the browser is behind. */
  send(chunk: Buffer, source: OutputSource): void;
  /** The browser has drawn `total` bytes since it connected. */
  ack(total: number): void;
  /** The browser does not report for now: nobody is looking at the page. */
  unwatched(): void;
  /** The user interrupted the program: leave out what is still waiting. Nothing waiting: no-op. */
  skip(): void;
  /** The user typed: what comes from now on may be the answer to that. */
  typed(): void;
  /** The session is over: sends what a skip kept, and lets go of the sources so they can end. */
  close(): void;
}

/** "840 KB", "3.1 MB": for the note in place of skipped output. */
const size = (bytes: number) => (bytes < 1e6 ? `${Math.ceil(bytes / 1e3)} KB` : `${(bytes / 1e6).toFixed(1)} MB`);

/** Collects output that is not shown: keeps its end and the mode switches of the rest. */
function createSkip() {
  let tail = Buffer.alloc(0);
  let dropped = 0;
  let carry = "";
  const modes = new Map<string, string>();
  const drop = (bytes: Buffer) => {
    dropped += bytes.length;
    const text = carry + bytes.toString("latin1");
    // The last switch of each mode wins, in the order they were last switched.
    for (const [seq] of text.matchAll(MODE)) {
      const mode = seq.slice(3, -1);
      modes.delete(mode);
      modes.set(mode, seq);
      if (modes.size > MAX_MODES) modes.delete(modes.keys().next().value!);
    }
    carry = text.slice(-MODE_CARRY);
  };
  return {
    /** True when `chunk` brought the terminal's "^C". */
    add(chunk: Buffer): boolean {
      const seen = Math.max(0, tail.length - 1); // it may be cut in two
      tail = Buffer.concat([tail, chunk]);
      const marked = tail.includes(INTERRUPTED, seen, "latin1");
      if (tail.length <= SKIP_TAIL) return marked;
      drop(tail.subarray(0, tail.length - SKIP_TAIL));
      tail = tail.subarray(tail.length - SKIP_TAIL);
      return marked;
    },
    /** What the browser gets instead. */
    result(): Buffer {
      if (!dropped) return tail; // it all fits: nothing was left out
      const line = tail.indexOf(0x0a) + 1; // never start inside a line, a character or a sequence
      drop(tail.subarray(0, line));
      // CAN ends an escape sequence that was cut off, then the colours start over.
      const note = `\x18\x1b[0m\r\n\x1b[2m--- ${size(dropped)} of output skipped ---\x1b[0m\r\n`;
      return Buffer.concat([Buffer.from(note + [...modes.values()].join(""), "latin1"), tail.subarray(line)]);
    },
  };
}

export function createOutput(browser: WebSocket): TermOutput {
  const window = createWindow();
  /** Taken from the program, but waiting for room in the window. */
  let waiting: Buffer[] = [];
  const held = new Set<OutputSource>();
  let letGoAt = -Infinity;
  let skipAgainUntil = -Infinity;
  let skipping: { take: ReturnType<typeof createSkip>; quiet: NodeJS.Timeout; end: NodeJS.Timeout } | null = null;
  /** The "^C" of the last interrupt is still to come. */
  let marking = false;
  /** Bytes that may pass a full window: the prompt, right after an interrupt. */
  let pass = 0;

  const room = () => browser.bufferedAmount <= SOCKET_WINDOW && (!window.reports || window.open());
  const letGo = () => {
    for (const source of held) {
      held.delete(source);
      source.resume();
    }
  };
  const transmit = (bytes: Buffer) => {
    if (!bytes.length || browser.readyState !== WebSocket.OPEN) return;
    window.sent(bytes.length);
    browser.send(bytes, { binary: true }, release);
  };
  /** Sends what is waiting, as far as there is room. */
  const pump = () => {
    while (waiting.length && (pass > 0 || room())) {
      const first = waiting[0]!;
      const most = window.piece();
      if (first.length > most) waiting[0] = first.subarray(most);
      else waiting.shift();
      const piece = first.subarray(0, most);
      pass = Math.max(0, pass - piece.length);
      transmit(piece);
    }
    if (waiting.length) window.hold();
  };
  const release = () => {
    if (!held.size && !waiting.length) return;
    pump();
    if (waiting.length || !room()) return;
    letGoAt = performance.now();
    letGo();
  };
  const startSkip = () => {
    const goesOn = () => {
      skipAgainUntil = -Infinity;
      endSkip();
    };
    const take = createSkip();
    skipping = { take, quiet: setTimeout(endSkip, SKIP_QUIET_MS), end: setTimeout(goesOn, SKIP_MAX_MS) };
    const rest = waiting;
    waiting = [];
    for (const chunk of rest) take.add(chunk); // from before the interrupt, whatever it says
    letGo();
  };
  const endSkip = () => {
    if (!skipping) return;
    const { take, quiet, end } = skipping;
    skipping = null;
    clearTimeout(quiet);
    clearTimeout(end);
    transmit(take.result());
  };

  return {
    send(chunk, source) {
      if (browser.readyState !== WebSocket.OPEN) return;
      if (skipping) {
        skipping.quiet.refresh();
        if (!skipping.take.add(chunk) || !marking) return;
        // Once per interrupt: the flood itself may be full of them.
        marking = false;
        pass = SKIP_TAIL;
        return endSkip();
      }
      waiting.push(chunk);
      pump();
      if (held.has(source) || (!waiting.length && room())) return;
      if (performance.now() < skipAgainUntil) return startSkip();
      window.hold();
      held.add(source);
      source.pause();
    },
    ack(total) {
      window.drawn(total);
      release();
    },
    unwatched() {
      window.silence();
      skipAgainUntil = -Infinity;
      release();
    },
    skip() {
      if (skipping || !window.reports || (!held.size && performance.now() - letGoAt > HELD_LATELY_MS)) return;
      skipAgainUntil = performance.now() + SKIP_AGAIN_MS;
      marking = true;
      startSkip();
    },
    typed() {
      skipAgainUntil = -Infinity;
    },
    close() {
      endSkip();
      for (const chunk of waiting.splice(0)) transmit(chunk);
      letGo();
    },
  };
}
