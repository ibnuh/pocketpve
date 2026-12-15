/** Keyboard model of a tab list or radio group (WAI-ARIA APG): one stop in the Tab order
 *  (the selected item, or the first enabled one), arrows move between items and wrap,
 *  Home and End jump to the ends. Disabled items are skipped. */

/** Index of the item that takes the single Tab stop. */
export function rovingStop(selected: number, disabled: readonly boolean[]): number {
  if (selected >= 0 && !disabled[selected]) return selected;
  return disabled.findIndex((d) => !d);
}

/** Index the key moves to from `from`, or undefined when the key is not a move (or nothing
 *  else is enabled). */
export function rovingMove(key: string, from: number, disabled: readonly boolean[]): number | undefined {
  const n = disabled.length;
  if (n === 0) return undefined;
  const scan = (start: number, step: 1 | -1): number | undefined => {
    for (let i = 0, at = start; i < n; i++, at = (at + step + n) % n) if (!disabled[at]) return at;
    return undefined;
  };
  if (key === "ArrowRight" || key === "ArrowDown") return scan((from + 1) % n, 1);
  if (key === "ArrowLeft" || key === "ArrowUp") return scan((from - 1 + n) % n, -1);
  if (key === "Home") return scan(0, 1);
  if (key === "End") return scan(n - 1, -1);
  return undefined;
}
