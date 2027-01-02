import { startTransition, useEffect, useState } from "react";
import { useNavigationType } from "react-router";

/** Rows that cover a screen and a half: the first scroll finds rows, and a short list is there at
 *  once. */
export const screenRows = (height: number, rowHeight: number): number => Math.ceil((height * 1.5) / rowHeight) + 1;

/** The limit for a list of `total` rows. A list that got shorter takes the limit down with it, so
 *  the rows a cleared search brings back come after the first screen too. One screen is left above
 *  the end: the rows that were there stay, and a guest that comes or goes hides nothing. */
export const fitLimit = (limit: number, total: number, screen: number): number => Math.min(limit, total + screen);

/** How many rows of a long list to draw: a screen and a half of them in the first frame, and in the
 *  next one all of them, so find in page, screen readers and the keyboard reach every row. Until
 *  then the caller keeps the room of the missing rows. Going back draws all at once: the scroll
 *  position may be anywhere. `rowHeight` is that of the lowest row. */
export function useRowFill(total: number, rowHeight: number): number {
  const [screen] = useState(() => screenRows(window.innerHeight, rowHeight));
  const back = useNavigationType() === "POP" && total > 0;
  const [drawn, setDrawn] = useState(back ? Infinity : screen);
  const limit = fitLimit(drawn, total, screen);
  if (limit !== drawn) setDrawn(limit);
  useEffect(() => {
    if (limit < total) startTransition(() => setDrawn(Infinity));
  }, [limit, total]);
  return limit;
}
