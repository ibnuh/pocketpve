import { createStore, useStore } from "../../lib/store.ts";

/** Outer height of the bar a console frame shows at its bottom (the terminal keys, the
 *  display keys), 0 while no console is open. ConsoleFrame keeps it current — the height
 *  changes with the compact layout and when the keyboard replaces the safe-area padding —
 *  so the dock can float above the bar instead of covering its keys. */
const store = createStore(0);

export function setConsoleBarHeight(px: number): void {
  store.set(px);
}

export function useConsoleBarHeight(): number {
  return useStore(store);
}
