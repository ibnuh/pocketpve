/** Which blocks of a long log are in the page. */

/** Lines per block. Only blocks near the screen are in the page, so a log of tens of thousands of
 *  lines costs a few hundred nodes. The first part of a log's answer (HEAD_LINES) is whole blocks. */
export const CHUNK = 50;
/** Height of a line that is not wrapped. */
export const LINE_PX = 18;
/** How far beyond the screen lines are drawn: a fast scroll does not run into empty space. */
export const MARGIN_PX = 1500;

/** The blocks that touch `from` to `to`, in px from the top of the log: [first, after the last). */
export function blocksWithin(blocks: number, heightOf: (block: number) => number, from: number, to: number): [number, number] {
  let y = 0;
  let first = 0;
  while (first < blocks - 1 && y + heightOf(first) <= from) y += heightOf(first++);
  let end = first;
  while (end < blocks && (end === first || y < to)) y += heightOf(end++);
  return [first, end];
}

export type Piece = { block: number } | { room: number; key: string };

/** What to draw, top to bottom: the blocks of `drawn`, and one empty space for each run of others. */
export function pieces(blocks: number, heightOf: (block: number) => number, drawn: (block: number) => boolean): Piece[] {
  const out: Piece[] = [];
  let room = 0;
  for (let b = 0; b <= blocks; b++) {
    const here = b < blocks && drawn(b);
    if (!here && b < blocks) {
      room += heightOf(b);
      continue;
    }
    // Named by its place in the list: drawing one more block does not make a new space.
    if (room) out.push({ room, key: `room-${here ? "above" : "end"}-${here ? out.length : ""}` });
    room = 0;
    if (here) out.push({ block: b });
  }
  return out;
}
