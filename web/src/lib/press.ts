/** How long a finger rests before its press counts as a tap. A scroll starts with a press too,
 *  and within this time the browser usually takes it over (`pointercancel`). */
const TOUCH_MS = 60;

type Press = Pick<PointerEvent, "pointerType" | "pointerId">;

/** Calls `fn` as early as a press can be taken for a tap: at once for a mouse, after a moment
 *  or on release for a finger, and not at all when it turns into a scroll. */
export function onTapStart({ pointerType, pointerId }: Press, fn: () => void): void {
  if (pointerType !== "touch") return fn();
  const over = new AbortController();
  const end = (go: boolean) => {
    clearTimeout(timer);
    over.abort();
    if (go) fn();
  };
  const timer = setTimeout(() => end(true), TOUCH_MS);
  const on = (type: "pointerup" | "pointercancel", go: boolean) =>
    window.addEventListener(type, (e) => e.pointerId === pointerId && end(go), { capture: true, passive: true, signal: over.signal });
  on("pointerup", true);
  on("pointercancel", false);
}
