import type { MouseEvent } from "react";

const cut = (e: Element) => e.scrollWidth > e.clientWidth && getComputedStyle(e).overflowX !== "visible";

/** What a cell holds that its column has no room for: `data-full`, a `title` inside it, or the
 *  text of a cell that is cut off. "" when all of it can be read. */
function fullText(cell: HTMLElement): string {
  const full = cell.querySelector<HTMLElement>("[data-full]")?.dataset.full ?? cell.querySelector<HTMLElement>("[title]:not([data-row-link])")?.title;
  if (full) return full;
  return [cell, ...cell.querySelectorAll("*")].some(cut) ? cell.innerText.trim() : "";
}

/** `onMouseMove` of a row whose link covers it: hovering a cell that is cut off shows all of its
 *  text. A `title` in the cell itself never shows, the pointer is always over the link. */
export function showCellText(e: MouseEvent<HTMLElement>): void {
  const row = e.currentTarget;
  const link = row.querySelector<HTMLElement>("[data-row-link]");
  if (!link || !(e.target instanceof Element) || e.target.closest("a, button, input") !== link) return;
  const at = [...row.children].findIndex((c) => {
    const r = c.getBoundingClientRect();
    return e.clientX >= r.left && e.clientX < r.right;
  });
  if (link.dataset.cell === String(at)) return;
  link.dataset.cell = String(at);
  link.title = at < 0 ? "" : fullText(row.children[at] as HTMLElement);
}

/** `onMouseLeave` of the same row: its link keeps no text a screen reader would add to its name. */
export function hideCellText(e: MouseEvent<HTMLElement>): void {
  const link = e.currentTarget.querySelector<HTMLElement>("[data-row-link]");
  link?.removeAttribute("title");
  delete link?.dataset.cell;
}
