/** A clock shared by every subscriber: one timer for all of them, running only while someone
 *  listens and the document is visible. Hidden, it stops; visible again, it ticks at once. */
export interface Ticker {
  /** The time of the last tick (or the current time while nothing listens). */
  read(): number;
  subscribe(fn: () => void): () => void;
}

type VisibilitySource = Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener">;

export function createTicker(periodMs: number, doc: VisibilitySource | undefined = globalThis.document): Ticker {
  let now = Date.now();
  let timer: ReturnType<typeof setInterval> | undefined;
  const listeners = new Set<() => void>();
  const visible = () => !doc || doc.visibilityState !== "hidden";

  const tick = () => {
    now = Date.now();
    for (const fn of listeners) fn();
  };
  const start = () => {
    if (timer === undefined && visible()) timer = setInterval(tick, periodMs);
  };
  const stop = () => {
    clearInterval(timer);
    timer = undefined;
  };
  const onVisibility = () => {
    if (!visible()) return stop();
    start();
    tick(); // catch up with what changed while hidden
  };

  return {
    // Not ticking (no listener yet, or hidden): the stored tick may be old, so read the clock.
    read: () => (timer === undefined ? (now = Date.now()) : now),
    subscribe(fn) {
      listeners.add(fn);
      if (listeners.size === 1) {
        now = Date.now();
        doc?.addEventListener("visibilitychange", onVisibility);
        start();
      }
      return () => {
        listeners.delete(fn);
        if (listeners.size === 0) {
          stop();
          doc?.removeEventListener("visibilitychange", onVisibility);
        }
      };
    },
  };
}
