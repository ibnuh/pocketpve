import { startTransition, useEffect, useState } from "react";
import { useNavigationType } from "react-router";

/** No guest row is lower than this, on a phone or in the desktop table. */
const MIN_ROW = 48;

/** Most rows added in one go. A step that a poll or a key interrupts starts over, and React forces
 *  it through in one long task when that goes on for too long: small ones get done in between. */
const MAX_STEP = 100;

/** Rows that cover a screen of this height, and a few more. */
export const screenRows = (height: number): number => Math.ceil(height / MIN_ROW) + 8;

/** The limit for a list of `total` rows. A list that got shorter takes the limit down with it, so
 *  the rows a cleared search brings back are filled in too. One screen is left above the end: the
 *  rows that were there stay, and a guest that comes or goes hides nothing. */
export const fitLimit = (limit: number, total: number, screen: number): number => Math.min(limit, total + screen);

/** How many rows of a long list to draw: a screenful at first, the rest right after in the
 *  background, in growing steps that give way to input. Every row ends up in the page, so find in
 *  page, screen readers and the keyboard reach all of them. Until then the caller keeps the room
 *  of the missing rows. Going back draws all at once: the scroll position may be anywhere. */
export function useRowFill(total: number): number {
  const [screen] = useState(() => screenRows(window.innerHeight));
  const back = useNavigationType() === "POP" && total > 0;
  const [drawn, setDrawn] = useState(back ? Infinity : screen);
  const limit = fitLimit(drawn, total, screen);
  if (limit !== drawn) setDrawn(limit);
  useEffect(() => {
    if (limit < total) startTransition(() => setDrawn((n) => n + Math.min(n, MAX_STEP)));
  }, [limit, total]);
  return limit;
}
