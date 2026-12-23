import { createStore, useStore } from "../../lib/store.ts";

/** How much of the window's bottom a bar takes: a console frame's key bar (terminal keys,
 *  display keys) or the guest table's bulk actions bar, 0 while neither shows. The bar's
 *  owner keeps it current: the height changes with the compact layout and when the keyboard
 *  replaces the safe-area padding, so the dock floats above the bar instead of covering it. */
const store = createStore(0);

export function setBarInset(px: number): void {
  store.set(px);
}

export function useBarInset(): number {
  return useStore(store);
}
