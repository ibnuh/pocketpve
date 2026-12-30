/** How many tags of these widths fit on one line of `room` px, leaving `more` px for the "+3" when
 *  some do not. At least one: alone it is cut off rather than left out. */
export function fitTags(widths: readonly number[], room: number, gap: number, more: number): number {
  let used = 0;
  let fit = 0;
  for (const [i, w] of widths.entries()) {
    used += w + (i ? gap : 0);
    if (used > room) break;
    // The last one needs no room for a count after it.
    if (i === widths.length - 1) return widths.length;
    if (used + gap + more <= room) fit = i + 1;
  }
  return Math.max(1, fit);
}
