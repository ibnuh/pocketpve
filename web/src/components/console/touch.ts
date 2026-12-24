import type { Terminal } from "@xterm/xterm";
import { FingerSpeed, glide } from "./fling.ts";

/** A finger that stays put this long selects the word under it. */
const HOLD_MS = 450;
const SLOP_PX = 8;
/** A program that asked for the mouse scrolls about three lines per wheel step (vim, tmux, less). */
const LINES_PER_WHEEL_STEP = 3;
/** Wheel steps sent for one touch event at most: each is a key press on the other side. */
const MAX_STEPS = 12;
/** After the finger, the rows settle on the grid: this share of the way per frame. */
const SETTLE = 0.3;

export interface TouchOptions {
  term: Terminal;
  /** The element xterm was opened in. */
  el: HTMLElement;
  /** A pinch: the new size as a factor of the size when it started. */
  onPinchStart: () => void;
  onPinch: (factor: number) => void;
}

/** Spans of non-blank cells count as a word, so paths, addresses and UPIDs are taken whole. */
export function wordAt(line: string, col: number): { start: number; length: number } | undefined {
  if (col < 0 || col >= line.length || /\s/.test(line[col]!)) return undefined;
  let start = col;
  let end = col;
  while (start > 0 && !/\s/.test(line[start - 1]!)) start--;
  while (end < line.length - 1 && !/\s/.test(line[end + 1]!)) end++;
  return { start, length: end - start + 1 };
}

/** Touch for a terminal; xterm has none of its own.
 *
 *  - A drag scrolls the scrollback with the finger, pixel by pixel, and a flick keeps going.
 *    xterm only knows whole rows, so the part of a row in between is a transform on its screen.
 *  - In a full-screen program (less, vim, htop, tmux) there is no scrollback: the drag becomes
 *    the wheel, which xterm turns into what the program asked for (mouse reports or arrow keys).
 *  - Holding still selects the word, and moving on from there extends the selection.
 *  - Two fingers change the text size.
 *
 *  Returns the function that takes it all off again. */
export function attachTouch({ term, el, onPinchStart, onPinch }: TouchOptions): () => void {
  const screen = el.querySelector<HTMLElement>(".xterm-screen") ?? el;
  const cell = () => ({
    width: Math.max(1, screen.clientWidth / Math.max(1, term.cols)),
    height: Math.max(1, screen.clientHeight / Math.max(1, term.rows)),
  });

  // --- scrolling by pixels ------------------------------------------------------------------
  /** How far the view is past the row xterm shows, in rows (-0.5 to 0.5). */
  let part = 0;
  let drawing = false; // rows were scrolled, xterm draws them in its next frame
  const place = () => {
    screen.style.transform = Math.abs(part) < 0.01 ? "" : `translateY(${(-part * cell().height).toFixed(2)}px)`;
  };
  // The transform moves together with the rows it belongs to, or every new row would twitch.
  const rendered = term.onRender(() => {
    if (!drawing) return;
    drawing = false;
    place();
  });
  /** Scrolls by `rows` (positive: towards the end). False at either end of the scrollback. */
  const scrollBy = (rows: number): boolean => {
    const buf = term.buffer.active;
    part += rows;
    const whole = Math.round(part);
    const before = buf.viewportY;
    if (whole !== 0) term.scrollLines(whole);
    const moved = buf.viewportY - before;
    part -= whole;
    const stuck = moved !== whole || (buf.viewportY <= 0 && part < 0) || (buf.viewportY >= buf.baseY && part > 0);
    if (stuck) part = 0;
    if (moved !== 0) drawing = true;
    else if (!drawing) place();
    return !stuck;
  };

  let frame = 0;
  const halt = () => cancelAnimationFrame(frame);
  const settle = () => {
    if (part === 0) return;
    part = Math.abs(part) < 0.03 ? 0 : part * (1 - SETTLE);
    if (!drawing) place();
    frame = requestAnimationFrame(settle);
  };
  /** `v` in px per ms, positive when the finger went down (back into the scrollback). */
  const fling = (v: number) => {
    let speed = v;
    let last = performance.now();
    const step = (now: number) => {
      const next = glide(speed, Math.min(64, Math.max(0, now - last)));
      last = now;
      speed = next.v;
      const free = scrollBy(-next.distance / cell().height);
      frame = requestAnimationFrame(free && speed !== 0 ? step : settle);
    };
    frame = requestAnimationFrame(step);
  };

  // --- scrolling a program --------------------------------------------------------------------
  const programScrolls = () => term.buffer.active.type === "alternate" || term.modes.mouseTrackingMode !== "none";
  let owed = 0;
  const wheel = (rows: number, at: Touch) => {
    const perStep = term.modes.mouseTrackingMode === "none" ? 1 : LINES_PER_WHEEL_STEP;
    owed += rows / perStep;
    const steps = Math.trunc(owed);
    owed -= steps;
    // xterm sends one arrow key or one report per event, however far the event says it went.
    for (let i = Math.min(MAX_STEPS, Math.abs(steps)); i > 0; i--)
      screen.dispatchEvent(new WheelEvent("wheel", { deltaY: Math.sign(steps), deltaMode: WheelEvent.DOM_DELTA_LINE, clientX: at.clientX, clientY: at.clientY, bubbles: true, cancelable: true }));
  };

  // --- selecting ------------------------------------------------------------------------------
  /** Column and buffer row under a finger. */
  const cellAt = (at: { clientX: number; clientY: number }) => {
    const box = screen.getBoundingClientRect();
    const { width, height } = cell();
    const clamp = (n: number, max: number) => Math.max(0, Math.min(max, Math.floor(n)));
    return { col: clamp((at.clientX - box.left) / width, term.cols - 1), row: clamp((at.clientY - box.top) / height, term.rows - 1) + term.buffer.active.viewportY };
  };
  /** The first and last cell of the word that was held, counted through the whole buffer. */
  let anchor: { from: number; to: number } | undefined;
  const hold = (at: Touch) => {
    const { col, row } = cellAt(at);
    // Column by column: a wide character is one character in two cells.
    const line = term.buffer.active.getLine(row);
    let text = "";
    for (let x = 0; x < term.cols; x++) text += line?.getCell(x)?.getWidth() === 0 ? "\u2588" : (line?.getCell(x)?.getChars() || " ")[0];
    const word = wordAt(text, col) ?? { start: col, length: 1 };
    anchor = { from: row * term.cols + word.start, to: row * term.cols + word.start + word.length - 1 };
    term.select(word.start, row, word.length);
    navigator.vibrate?.(10);
  };
  const extend = (at: Touch) => {
    if (!anchor) return;
    const { col, row } = cellAt(at);
    const here = row * term.cols + col;
    const from = Math.min(anchor.from, here);
    term.select(from % term.cols, Math.floor(from / term.cols), Math.max(anchor.to, here) - from + 1);
  };

  // --- the fingers ----------------------------------------------------------------------------
  let drag: { x: number; y: number; startY: number; moved: boolean; speed: FingerSpeed } | undefined;
  let pinch: { dist: number } | undefined;
  let holdTimer: ReturnType<typeof setTimeout> | undefined;
  const spread = (e: TouchEvent) => Math.hypot(e.touches[0]!.clientX - e.touches[1]!.clientX, e.touches[0]!.clientY - e.touches[1]!.clientY);

  const onStart = (e: TouchEvent) => {
    halt();
    clearTimeout(holdTimer);
    anchor = undefined;
    drag = undefined;
    pinch = undefined;
    if (e.touches.length === 2) {
      pinch = { dist: Math.max(1, spread(e)) };
      onPinchStart();
      return;
    }
    const at = e.touches[0];
    if (e.touches.length !== 1 || !at) return;
    drag = { x: at.clientX, y: at.clientY, startY: at.clientY, moved: false, speed: new FingerSpeed() };
    drag.speed.add(e.timeStamp, at.clientY);
    owed = 0;
    holdTimer = setTimeout(() => hold(at), HOLD_MS);
  };
  const onMove = (e: TouchEvent) => {
    if (e.cancelable) e.preventDefault();
    if (pinch && e.touches.length === 2) return onPinch(spread(e) / pinch.dist);
    const at = e.touches[0];
    if (!drag || !at || e.touches.length !== 1) return;
    if (anchor) return extend(at);
    if (!drag.moved) {
      if (Math.hypot(at.clientX - drag.x, at.clientY - drag.startY) < SLOP_PX) return;
      drag.moved = true;
      drag.y = at.clientY; // from here on, so that the view does not jump by the slop
      drag.speed.add(e.timeStamp, at.clientY);
      clearTimeout(holdTimer);
      return;
    }
    const rows = (drag.y - at.clientY) / cell().height;
    drag.y = at.clientY;
    drag.speed.add(e.timeStamp, at.clientY);
    if (programScrolls()) wheel(rows, at);
    else scrollBy(rows);
  };
  const onEnd = (e: TouchEvent) => {
    clearTimeout(holdTimer);
    if (e.touches.length > 0) {
      if (e.touches.length < 2) pinch = undefined;
      drag = undefined; // the finger left over from a pinch does not scroll
      return;
    }
    // The mouse events a browser makes up after a touch would clear the selection again.
    if (anchor && e.cancelable) e.preventDefault();
    if (drag?.moved && !anchor) {
      const v = e.type === "touchend" && !programScrolls() ? drag.speed.at(e.timeStamp) : 0;
      if (v !== 0) fling(v);
      else settle();
    }
    drag = undefined;
    pinch = undefined;
  };
  // Android opens its own menu on a long press, on top of the selection.
  const onMenu = (e: Event) => {
    if (!anchor && !drag) return;
    e.preventDefault();
    e.stopPropagation();
  };

  el.addEventListener("touchstart", onStart, { passive: true });
  el.addEventListener("touchmove", onMove, { passive: false });
  el.addEventListener("touchend", onEnd, { passive: false });
  el.addEventListener("touchcancel", onEnd, { passive: false });
  el.addEventListener("contextmenu", onMenu, { capture: true });
  return () => {
    halt();
    clearTimeout(holdTimer);
    rendered.dispose();
    screen.style.transform = "";
    el.removeEventListener("touchstart", onStart);
    el.removeEventListener("touchmove", onMove);
    el.removeEventListener("touchend", onEnd);
    el.removeEventListener("touchcancel", onEnd);
    el.removeEventListener("contextmenu", onMenu, { capture: true });
  };
}
