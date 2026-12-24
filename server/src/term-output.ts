import { WebSocket } from "ws";

/**
 * Terminal output on its way to one browser. The terminal page reports how many bytes it has
 * drawn (`2:<total>:` frames), and at most ACK_WINDOW undrawn bytes are ever underway: in this
 * server, in a reverse proxy, on the phone's link and in the page together. Everything beyond
 * that stays in the program, which waits as it would for a slow terminal. That is what makes
 * Ctrl+C answer in the middle of a flood: whatever is underway is drawn before the prompt comes
 * back, and without a limit that was megabytes.
 *
 * ssh keeps up to a megabyte more of its own underway and has no setting for it. So a page that
 * sent Ctrl+C while output was held back also asks to skip (`3:`): what was printed before the
 * interrupt is read at full speed and left out, except for its end, with a note in its place.
 *
 * A page in the background is throttled or frozen by its browser and hardly draws. It says so
 * (`4:`), and gets as much as its socket takes until it reports again: an upgrade must not come
 * to a halt because the phone went into a pocket.
 */
export const ACK_WINDOW = 128 * 1024;
/** For a page that does not report (in the background, or loaded before the server was updated):
 *  the socket's own queue. */
const SOCKET_WINDOW = 4 * 1024 * 1024;
/** A paused source goes on once this share of the window is left underway: early enough that the
 *  page still has something to draw when the next piece arrives. */
const RESUME_SHARE = 0.5;
/** Output held back this recently: more of it is still on its way from the program. */
const HELD_LATELY_MS = 1000;

/** How much of the skipped output is shown after all: a phone screen or two, prompt included. */
export const SKIP_TAIL = 8 * 1024;
/** The skipping ends when nothing came for this long: the program has stopped ... */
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
    add(chunk: Buffer) {
      tail = Buffer.concat([tail, chunk]);
      if (tail.length <= SKIP_TAIL) return;
      drop(tail.subarray(0, tail.length - SKIP_TAIL));
      tail = tail.subarray(tail.length - SKIP_TAIL);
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
  let sent = 0;
  let drawn: number | null = null; // null while the browser does not report
  const held = new Set<OutputSource>();
  let letGoAt = -Infinity;
  let skipAgainUntil = -Infinity;
  let skipping: { take: ReturnType<typeof createSkip>; quiet: NodeJS.Timeout; end: NodeJS.Timeout } | null = null;

  const within = (share: number) =>
    drawn === null ? browser.bufferedAmount <= SOCKET_WINDOW * share : sent - drawn <= ACK_WINDOW * share;
  const letGo = () => {
    for (const source of held) {
      held.delete(source);
      source.resume();
    }
  };
  const release = () => {
    if (!held.size || !within(RESUME_SHARE)) return;
    letGoAt = performance.now();
    letGo();
  };
  const transmit = (bytes: Buffer) => {
    if (!bytes.length || browser.readyState !== WebSocket.OPEN) return;
    sent += bytes.length;
    browser.send(bytes, { binary: true }, release);
  };
  const startSkip = () => {
    const goesOn = () => {
      skipAgainUntil = -Infinity;
      endSkip();
    };
    skipping = { take: createSkip(), quiet: setTimeout(endSkip, SKIP_QUIET_MS), end: setTimeout(goesOn, SKIP_MAX_MS) };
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
        skipping.take.add(chunk);
        skipping.quiet.refresh();
        return;
      }
      transmit(chunk);
      if (held.has(source) || within(1)) return;
      if (performance.now() < skipAgainUntil) return startSkip();
      held.add(source);
      source.pause();
    },
    ack(total) {
      // Never more than was sent, and never backwards: a wrong report only slows its own page.
      drawn = Math.max(drawn ?? 0, Math.min(total, sent));
      release();
    },
    unwatched() {
      drawn = null;
      skipAgainUntil = -Infinity;
      release();
    },
    skip() {
      if (skipping || drawn === null || (!held.size && performance.now() - letGoAt > HELD_LATELY_MS)) return;
      skipAgainUntil = performance.now() + SKIP_AGAIN_MS;
      startSkip();
    },
    typed() {
      skipAgainUntil = -Infinity;
    },
    close() {
      endSkip();
      letGo();
    },
  };
}
