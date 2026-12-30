/** Where a desktop menu opens: at the right click, or under the button that was pressed. Kept
 *  here so that a menu needs no reference to its opener. */
export type Anchor = { x: number; y: number } | { left: number; right: number; top: number; bottom: number };

/** A press older than this did not open the menu. */
const FRESH_MS = 1000;
/** Something wider is a row, not a button: open at the pointer instead of at its edge. */
const MAX_BUTTON = 260;
const EDGE = 8;
const GAP = 4;

let last: { anchor: Anchor; at: number } | undefined;

const remember = (anchor: Anchor) => {
  last = { anchor, at: performance.now() };
};

if (typeof document !== "undefined") {
  document.addEventListener("contextmenu", (e) => remember({ x: e.clientX, y: e.clientY }), true);
  document.addEventListener(
    "click",
    (e) => {
      const el = e.target instanceof Element ? e.target.closest("button, a, [role=button]") : null;
      const box = el?.getBoundingClientRect();
      // detail 0: pressed with the keyboard, so there is no pointer position.
      if (box && (box.width <= MAX_BUTTON || e.detail === 0)) remember({ left: box.left, right: box.right, top: box.top, bottom: box.bottom });
      else if (e.detail > 0) remember({ x: e.clientX, y: e.clientY });
    },
    true,
  );
  // The command palette and other keys open things without a place on the page.
  document.addEventListener("keydown", (e) => e.key !== "ContextMenu" && !(e.key === "F10" && e.shiftKey) && (last = undefined), true);
}

/** The place of the press that is opening a menu now, if there was one. */
export const menuAnchor = (): Anchor | undefined => (last && performance.now() - last.at < FRESH_MS ? last.anchor : undefined);

interface Size {
  width: number;
  height: number;
}

/** Top left corner of the menu: below its anchor, above when there is no room, never outside. */
export function placeMenu(anchor: Anchor, menu: Size, view: Size): { left: number; top: number } {
  const clamp = (v: number, size: number, room: number) => Math.max(EDGE, Math.min(v, room - size - EDGE));
  const fits = (top: number) => top + menu.height + EDGE <= view.height;
  if ("x" in anchor) {
    const left = anchor.x + menu.width + EDGE <= view.width ? anchor.x : anchor.x - menu.width;
    const top = fits(anchor.y) ? anchor.y : anchor.y - menu.height;
    return { left: clamp(left, menu.width, view.width), top: clamp(top, menu.height, view.height) };
  }
  // A button in the right half lines up at its right edge, so the menu opens inwards.
  const left = (anchor.left + anchor.right) / 2 > view.width / 2 ? anchor.right - menu.width : anchor.left;
  const below = anchor.bottom + GAP;
  const top = fits(below) ? below : anchor.top - GAP - menu.height;
  return { left: clamp(left, menu.width, view.width), top: clamp(top, menu.height, view.height) };
}
