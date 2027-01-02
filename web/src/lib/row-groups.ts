/** Rows per group: the browser goes through every group on each frame, and through every row of the
 *  groups on screen. */
const GROUP = 10;

interface Groups {
  root: ShadowRoot;
  rows: Element[][];
  /** Which rows each group has, by their ids. */
  ids: string[];
}
const groupsOf = new WeakMap<Element, Groups>();

/** How high the groups of the last list were when it was left, and how wide the window. Going back puts
 *  the page where it was scrolled to, which is at the same row only if all rows above it are as high as
 *  they were. */
let left = { width: 0, heights: new Map<string, number>() };

/** Call it just before the list leaves the page. */
export function leaveRows(list: HTMLElement): void {
  const groups = groupsOf.get(list);
  if (groups) left = { width: window.innerWidth, heights: new Map(groups.ids.map((ids, i) => [ids, groups.root.children[i]!.getBoundingClientRect().height])) };
}

/** Lets the browser skip the rows of `list` that are off screen, ten at a time. The groups are in a
 *  shadow tree and only say where rows are shown: in the page itself the rows stay plain children of
 *  the list, so React moves one anywhere without drawing it again. Call it after each change of the
 *  rows, with the id of each. `rowHeight` is the height of a row that was never on screen. */
export function groupRows(list: HTMLElement, ids: readonly string[], rowHeight: number): void {
  // Safari before 16.4 cannot give rows to a slot, and a shadow tree would hide them all. Without
  // groups it draws every row, which is only slower.
  if (!("slotAssignment" in ShadowRoot.prototype && "assign" in HTMLSlotElement.prototype)) return;
  let groups = groupsOf.get(list);
  if (!groups) {
    groups = { root: list.attachShadow({ mode: "open", slotAssignment: "manual" }), rows: [], ids: [] };
    groupsOf.set(list, groups);
  }
  const { root, rows } = groups;
  const all = [...list.children];
  const count = Math.ceil(all.length / GROUP);
  // Reading the width can lay out the page: once, and only for a list that was here before.
  let sameWidth: boolean | undefined;
  while (root.childElementCount > count) {
    root.lastElementChild!.remove();
    rows.pop();
    groups.ids.pop();
  }
  for (let i = 0; i < count; i++) {
    const now = all.slice(i * GROUP, (i + 1) * GROUP);
    let box = root.children[i] as HTMLElement | undefined;
    if (!box) {
      box = document.createElement("div");
      box.append(document.createElement("slot"));
      box.style.contentVisibility = "auto";
      root.append(box);
    }
    const was = rows[i];
    if (was && was.length === now.length && was.every((row, j) => row === now[j])) continue;
    rows[i] = now;
    const key = (groups.ids[i] = ids.slice(i * GROUP, (i + 1) * GROUP).join(" "));
    const height = left.heights.get(key);
    const again = height !== undefined && (sameWidth ??= left.width === window.innerWidth);
    box.style.containIntrinsicSize = `auto ${again ? height : now.length * rowHeight}px`;
    (box.firstElementChild as HTMLSlotElement).assign(...now);
  }
}
