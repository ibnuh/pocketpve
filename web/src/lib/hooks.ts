import { useCallback, useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router";

/** Run `fn` every `ms` while the tab is looked at, and at once when it comes back into view. */
export function useVisibleInterval(fn: () => void, ms: number, enabled = true): void {
  const latest = useRef(fn);
  latest.current = fn;
  useEffect(() => {
    if (!enabled) return;
    const tick = () => {
      if (document.visibilityState === "visible") latest.current();
    };
    const id = setInterval(tick, ms);
    document.addEventListener("visibilitychange", tick);
    return () => {
      clearInterval(id);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [ms, enabled]);
}

/** Re-render on an interval (for "updated 12 s ago" labels). Paused while the tab is hidden. */
export function useNow(intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useVisibleInterval(() => setNow(Date.now()), intervalMs);
  return now;
}

/** The value, or the last one there was: a sheet keeps showing it while it animates out. */
export function useLast<T>(value: T): T {
  const last = useRef(value);
  if (value) last.current = value;
  return value ?? last.current;
}

/** Run `reset` once each time `open` turns true (a sheet opening). Unlike an effect on
 *  `[open, value]`, a poll that changes `value` while the sheet is open does not wipe
 *  what the user typed. */
export function useOnOpen(open: boolean, reset: () => void): void {
  const was = useRef(false);
  const fn = useRef(reset);
  fn.current = reset;
  useEffect(() => {
    if (open && !was.current) fn.current();
    was.current = open;
  }, [open]);
}

/** Sets one search parameter of the address, or removes it when the value is empty. Replaces the
 *  history entry and keeps the scroll position: for filters. */
export function useSetParam(): (key: string, value: string | undefined) => void {
  const [, setParams] = useSearchParams();
  return useCallback(
    (key: string, value: string | undefined) =>
      setParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          if (value) next.set(key, value);
          else next.delete(key);
          return next;
        },
        { replace: true, preventScrollReset: true },
      ),
    [setParams],
  );
}

export function useOnline(): boolean {
  const [online, setOnline] = useState(() => navigator.onLine);
  useEffect(() => {
    const on = () => setOnline(true);
    const off = () => setOnline(false);
    window.addEventListener("online", on);
    window.addEventListener("offline", off);
    return () => {
      window.removeEventListener("online", on);
      window.removeEventListener("offline", off);
    };
  }, []);
  return online;
}

/** True once `on` has held for `ms`, false as soon as it no longer does: for a state that often
 *  passes by itself, like a failed request in the second after a phone wakes up. */
export function useLasting(on: boolean, ms: number): boolean {
  const [lasting, setLasting] = useState(false);
  useEffect(() => {
    if (!on) return;
    const timer = setTimeout(() => setLasting(true), ms);
    return () => {
      clearTimeout(timer);
      setLasting(false);
    };
  }, [on, ms]);
  return on && lasting;
}

export interface LongPressHandlers {
  onPointerDown: (e: React.PointerEvent) => void;
  onPointerMove: (e: React.PointerEvent) => void;
  onPointerUp: () => void;
  onPointerCancel: () => void;
  onPointerLeave: () => void;
  onContextMenu: (e: React.MouseEvent) => void;
  onClickCapture: (e: React.MouseEvent) => void;
}

/** Long-press (touch and mouse). Cancels when the finger moves (scrolling), swallows the
 *  click that follows a fired long-press, and maps the context menu (desktop right click,
 *  Android long-press) to the same callback. `on` picks the targets that count, for handlers on a
 *  whole list. */
export function useLongPress(onLongPress: () => void, on: (target: EventTarget) => boolean = () => true, ms = 450): LongPressHandlers {
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const start = useRef<{ x: number; y: number } | undefined>(undefined);
  const fired = useRef(false);
  const cb = useRef(onLongPress);
  cb.current = onLongPress;

  const clear = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = undefined;
    start.current = undefined;
  };
  useEffect(() => clear, []);

  return {
    onPointerDown(e) {
      // Before the button check: no click follows a right click to reset it.
      fired.current = false;
      if ((e.pointerType === "mouse" && e.button !== 0) || !on(e.target)) return;
      start.current = { x: e.clientX, y: e.clientY };
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => {
        fired.current = true;
        timer.current = undefined;
        if (typeof navigator.vibrate === "function") navigator.vibrate(8);
        cb.current();
      }, ms);
    },
    onPointerMove(e) {
      const s = start.current;
      if (s && Math.hypot(e.clientX - s.x, e.clientY - s.y) > 10) clear();
    },
    onPointerUp: clear,
    onPointerCancel: clear,
    onPointerLeave: clear,
    onContextMenu(e) {
      if (!on(e.target)) return;
      e.preventDefault();
      if (!fired.current) {
        fired.current = true;
        clear();
        cb.current();
      }
    },
    onClickCapture(e) {
      if (fired.current) {
        e.preventDefault();
        e.stopPropagation();
        fired.current = false;
      }
    },
  };
}
