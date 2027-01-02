import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { HTMLAttributes, ReactNode } from "react";
import { sameGuestRows } from "../../lib/guest-row.ts";
import type { GuestResource } from "../../lib/pve-types.ts";
import { screenRows, useRowFill } from "../../lib/row-fill.ts";
import { groupRows, leaveRows } from "../../lib/row-groups.ts";
import { writeFigures } from "./figures.ts";

export interface GuestRowsProps extends Omit<HTMLAttributes<HTMLDivElement>, "children"> {
  guests: readonly GuestResource[];
  /** Draws one row, keyed by the guest's id, with its CPU and memory as `guest-figures`. Keep its
   *  identity while it would draw the same. */
  draw: (g: GuestResource) => ReactNode;
  /** A row with its line, at the default text size. */
  rowHeight: number;
  /** The rows of the desktop table. */
  table?: boolean;
}

/** Every guest as a row. What moves with each poll is written past React (`writeFigures`): it goes
 *  through the rows only when one of them changes or the order does. */
export function GuestRows({ guests, draw, rowHeight, table = false, ...rest }: GuestRowsProps) {
  const [screen] = useState(() => screenRows(window.innerHeight, rowHeight));
  const limit = Math.min(useRowFill(guests.length, screen), guests.length);
  const list = useRef<HTMLDivElement>(null);
  const drawn = useRef(guests);
  const same = sameGuestRows(drawn.current, guests, table) ? drawn.current : guests;
  const rows = useMemo(() => same.slice(0, limit).map(draw), [same, limit, draw]);
  useLayoutEffect(() => {
    drawn.current = same;
  });
  useLayoutEffect(() => groupRows(list.current!, same.map((g) => g.id), rowHeight), [rows, rowHeight]);
  useLayoutEffect(() => {
    const box = list.current!;
    return () => leaveRows(box);
  }, []);
  useLayoutEffect(() => writeFigures(list.current!, guests), [rows, guests]);
  return (
    <>
      <div ref={list} {...rest}>
        {rows}
      </div>
      {guests.length > limit && <div aria-hidden style={{ height: (guests.length - limit) * rowHeight }} />}
    </>
  );
}
