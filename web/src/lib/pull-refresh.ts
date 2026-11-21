/** Pull-to-refresh: the pure part (resistance curve, direction lock, gesture state).
 *  The DOM side lives in `components/PullToRefresh.tsx`. Unit tested. */

/** Shown distance (after resistance) at which a release refreshes. */
export const PULL_THRESHOLD = 68;
/** The shown distance approaches this and never passes it. */
export const PULL_MAX = 128;
/** Finger travel before the gesture picks a direction. */
export const DIRECTION_SLOP = 10;
/** The indicator spins at least this long, so a fast refetch does not flicker. */
export const MIN_SPIN_MS = 400;

/** Finger travel (px, down positive) -> shown pull distance. Follows the finger 1:1 at
 *  first, then stiffens towards PULL_MAX; the threshold needs about 97 px of travel. */
export function resist(dy: number): number {
  if (!(dy > 0)) return 0;
  return PULL_MAX * (1 - Math.exp(-dy / PULL_MAX));
}

/** Pick a direction once the finger has moved DIRECTION_SLOP px: "pull" for a mostly
 *  vertical move down, "ignore" for anything else (sideways swipes, scrolling up). */
export function lockDirection(dx: number, dy: number, slop = DIRECTION_SLOP): "pending" | "pull" | "ignore" {
  if (Math.max(Math.abs(dx), Math.abs(dy)) < slop) return "pending";
  return dy > 0 && dy > Math.abs(dx) ? "pull" : "ignore";
}

export type PullState =
  | { phase: "idle" }
  /** Finger down, direction not decided yet. */
  | { phase: "tracking"; x: number; y: number }
  /** Claimed a vertical pull; `distance` is the shown (resisted) distance. */
  | { phase: "pulling"; y: number; distance: number; armed: boolean }
  | { phase: "refreshing" }
  /** The gesture belongs to the browser until the finger lifts. */
  | { phase: "ignored" };

export type PullEvent =
  | { type: "start"; x: number; y: number }
  | { type: "move"; x: number; y: number }
  | { type: "end" }
  | { type: "cancel" }
  | { type: "settled" };

export const IDLE: PullState = { phase: "idle" };

/** The gesture state machine. `start` is only sent for an eligible touch (top of the page,
 *  no sheet, no fill page: the caller checks); a release past the threshold enters
 *  `refreshing`, which only `settled` leaves. */
export function step(state: PullState, ev: PullEvent): PullState {
  switch (ev.type) {
    case "start":
      return state.phase === "idle" ? { phase: "tracking", x: ev.x, y: ev.y } : state;
    case "move": {
      if (state.phase === "tracking") {
        const dir = lockDirection(ev.x - state.x, ev.y - state.y);
        if (dir === "pending") return state;
        if (dir === "ignore") return { phase: "ignored" };
        return pulling(state.y, ev.y);
      }
      if (state.phase === "pulling") return pulling(state.y, ev.y);
      return state;
    }
    case "end":
      if (state.phase === "pulling" && state.armed) return { phase: "refreshing" };
      return state.phase === "refreshing" ? state : IDLE;
    case "cancel":
      return state.phase === "refreshing" ? state : IDLE;
    case "settled":
      return state.phase === "refreshing" ? IDLE : state;
  }
}

function pulling(startY: number, y: number): PullState {
  const distance = resist(y - startY);
  return { phase: "pulling", y: startY, distance, armed: distance >= PULL_THRESHOLD };
}

/** True when this step crossed the threshold on the way out (for the haptic tick). */
export function justArmed(prev: PullState, next: PullState): boolean {
  return next.phase === "pulling" && next.armed && !(prev.phase === "pulling" && prev.armed);
}

/** The indicator gives up after this: requests have no client timeout, and a hung one
 *  must not block every later pull. */
export const MAX_SPIN_MS = 15_000;

/** Resolve when `work` settles, but not before `min` ms and not after `max` (never rejects). */
export async function atLeast(work: Promise<unknown>, min = MIN_SPIN_MS, max = MAX_SPIN_MS): Promise<void> {
  const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
  await Promise.all([Promise.race([work.catch(() => {}), delay(max)]), delay(min)]);
}
