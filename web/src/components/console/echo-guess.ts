import type { Terminal } from "@xterm/xterm";
import type { TermColors } from "./term-schemes.ts";

/** Typing over a slow link: shows the characters typed before the host has echoed them, the way
 *  mosh does. Nothing is written into the terminal. The guess is a layer over the cells next to
 *  the cursor, and goes away as the real echo arrives under it.
 *
 *  It never shows what the host would not: after every Enter, arrow, Tab or other control key, and
 *  whenever output moves the cursor or changes what is in front of it, it waits until the host has
 *  echoed a character of the new input in place. A password prompt
 *  echoes nothing (or stars), so nothing typed there is ever shown. The same rule keeps it quiet
 *  in programs where a letter is a command, like less, htop or vim's normal mode. */

/** Where the terminal's cursor is, and what is on its row. */
export interface CursorView {
  x: number;
  /** Row in the whole buffer, scrollback included. */
  y: number;
  cols: number;
  /** `length` cells of the cursor's row, from column `x`. */
  text(x: number, length: number): string;
}

/** A quicker echo needs no help. */
export const WORTH_IT_MS = 40;
/** A guess the host has not confirmed after three times the usual lag was wrong. Never sooner than
 *  the first of these (one late packet is normal), never later than the second. */
const GIVE_UP_MS = [1000, 5000] as const;
/** More at once is a paste, not typing. */
const MAX_TYPED = 32;

/** The rules, without a terminal: what was typed goes in, what the cursor's row shows comes in,
 *  and `shown` is what to draw at `at`. */
export class EchoGuess {
  private pending = "";
  private sentAt: number[] = [];
  private base = { x: 0, y: 0 };
  /** The input line the host was last seen to echo on: the cursor, and what was in front of it.
   *  Unset while it is not known to echo. */
  private echoes: { x: number; y: number; before: string } | undefined;
  /** What is pending may be shown (it was typed while the host echoed). */
  private visible = false;
  /** A control key went out: what follows is a new input, once this one is settled. */
  private sealed = false;
  /** Smoothed time from key to echo. */
  private lag: number | undefined;

  get at(): { x: number; y: number } {
    return this.base;
  }
  get shown(): string {
    return this.visible && (this.lag ?? 0) >= WORTH_IT_MS ? this.pending : "";
  }
  get waiting(): boolean {
    return this.pending !== "";
  }

  typed(data: string, view: CursorView, now: number): void {
    if (data.length > MAX_TYPED || !/^[\x20-\x7e]+$/.test(data)) return this.seal();
    if (this.sealed) {
      if (this.pending) return; // where this lands is unknown until the rest is settled
      this.sealed = false;
    }
    if (!this.pending) {
      this.forgetIfElsewhere(view);
      this.base = { x: view.x, y: view.y };
    }
    // The last column is where shells and terminals differ about wrapping.
    if (this.base.x + this.pending.length + data.length >= view.cols - 1) return this.seal();
    this.pending += data;
    for (let i = 0; i < data.length; i++) this.sentAt.push(now);
    this.visible = !!this.echoes;
  }

  /** The terminal has taken in some output. */
  output(view: CursorView, now: number): void {
    if (!this.pending) return this.forgetIfElsewhere(view);
    if (view.y !== this.base.y) return this.drop();
    const n = view.x - this.base.x;
    if (n === 0) return; // no echo yet
    if (n < 0 || n > this.pending.length || view.text(this.base.x, n) !== this.pending.slice(0, n)) return this.drop();
    const took = now - this.sentAt[n - 1]!;
    this.lag = this.lag === undefined ? took : this.lag * 0.75 + took * 0.25;
    this.pending = this.pending.slice(n);
    this.sentAt.splice(0, n);
    this.base = { x: view.x, y: view.y };
    if (this.sealed) return;
    this.echoes = { x: view.x, y: view.y, before: view.text(0, view.x) };
    this.visible = true;
  }

  /** When to give up on the oldest guess. */
  get deadline(): number | undefined {
    const [least, most] = GIVE_UP_MS;
    // Without a measured lag nothing is on screen, so waiting costs nothing and measures it.
    const patience = this.lag === undefined ? most : Math.min(most, Math.max(least, this.lag * 3));
    return this.pending ? this.sentAt[0]! + patience : undefined;
  }

  /** Gives up on a guess that was never confirmed. */
  expire(now: number): void {
    if (now >= (this.deadline ?? Infinity)) this.drop();
  }

  /** Forgets everything but the lag (a new connection). */
  drop(): void {
    this.pending = "";
    this.sentAt = [];
    this.echoes = undefined;
    this.visible = this.sealed = false;
  }

  private seal(): void {
    this.sealed = true;
    this.echoes = undefined;
  }

  /** An echo seen on one input line says nothing about the next, which may ask for a password.
   *  The text too: with a full scrollback a new line has the old one's row number. */
  private forgetIfElsewhere(view: CursorView): void {
    const at = this.echoes;
    if (at && (view.x !== at.x || view.y !== at.y || view.text(0, view.x) !== at.before)) this.echoes = undefined;
  }
}

/** Draws the guesses of one open terminal. `typed` takes everything that is sent to the host. */
export function attachEchoGuess(term: Terminal, el: HTMLElement, colors: () => TermColors): { typed: (data: string) => void; reset: () => void; dispose: () => void } {
  const screen = el.querySelector<HTMLElement>(".xterm-screen") ?? el;
  const guess = new EchoGuess();
  const layer = document.createElement("div");
  layer.dataset.testid = "echo-guess";
  layer.setAttribute("aria-hidden", "true");
  Object.assign(layer.style, { position: "absolute", display: "none", pointerEvents: "none", whiteSpace: "pre", zIndex: "5" });
  screen.appendChild(layer);
  let timer: ReturnType<typeof setTimeout> | undefined;

  const view = (): CursorView => {
    const buf = term.buffer.active;
    const y = buf.baseY + buf.cursorY;
    return { x: buf.cursorX, y, cols: term.cols, text: (x, length) => buf.getLine(y)?.translateToString(false, x, x + length) ?? "" };
  };

  const draw = () => {
    const text = guess.shown;
    const row = guess.at.y - term.buffer.active.viewportY;
    if (!text || row < 0 || row >= term.rows) {
      if (layer.style.display !== "none") {
        layer.style.display = "none";
        layer.replaceChildren();
      }
      return;
    }
    const width = screen.clientWidth / term.cols;
    const height = screen.clientHeight / term.rows;
    const { foreground, background, cursor } = colors();
    const { fontFamily, fontSize } = term.options;
    Object.assign(layer.style, {
      display: "flex",
      left: `${guess.at.x * width}px`,
      top: `${row * height}px`,
      height: `${height}px`,
      lineHeight: `${height}px`,
      fontFamily,
      fontSize: `${fontSize}px`,
      color: foreground,
      backgroundColor: background,
    });
    const cells = [...text].map((ch) => {
      const span = document.createElement("span");
      span.style.width = `${width}px`;
      span.style.opacity = "0.75";
      span.textContent = ch;
      return span;
    });
    // The real cursor is still at the first guessed cell, under this layer.
    const caret = document.createElement("span");
    const style = term.options.cursorStyle;
    Object.assign(caret.style, {
      width: style === "bar" ? "2px" : `${width}px`,
      height: style === "underline" ? "2px" : "100%",
      alignSelf: "flex-end",
      backgroundColor: cursor,
    });
    layer.replaceChildren(...cells, caret);
  };

  /** Draws what is guessed now, and takes it away again if no echo comes. */
  const update = () => {
    draw();
    clearTimeout(timer);
    if (guess.deadline === undefined) return;
    timer = setTimeout(() => {
      guess.expire(performance.now());
      update();
    }, Math.max(1, guess.deadline - performance.now() + 1));
  };

  const parsed = term.onWriteParsed(() => {
    const waiting = guess.waiting;
    guess.output(view(), performance.now());
    if (waiting) update();
  });
  // Per frame, not per scrolled line: a flood of output scrolls thousands of lines a second.
  const moved = [term.onRender(() => guess.waiting && draw()), term.onResize(() => (guess.drop(), update()))];

  return {
    typed(data) {
      guess.typed(data, view(), performance.now());
      update();
    },
    reset() {
      guess.drop();
      update();
    },
    dispose() {
      clearTimeout(timer);
      parsed.dispose();
      for (const m of moved) m.dispose();
      layer.remove();
    },
  };
}
