import { createStore, useStore } from "./store.ts";

/** Global open state for the command palette (Cmd/Ctrl+K) and keyboard shortcuts dialog (?). */
export const quickSwitcherOpen = createStore(false);
export const shortcutsOpen = createStore(false);

export const openQuickSwitcher = (): void => {
  shortcutsOpen.set(false);
  quickSwitcherOpen.set(true);
};

export const closeQuickSwitcher = (): void => quickSwitcherOpen.set(false);

export const toggleQuickSwitcher = (): void => {
  const next = !quickSwitcherOpen.get();
  if (next) shortcutsOpen.set(false);
  quickSwitcherOpen.set(next);
};

export const useQuickSwitcherOpen = (): boolean => useStore(quickSwitcherOpen);

export const openShortcuts = (): void => {
  quickSwitcherOpen.set(false);
  shortcutsOpen.set(true);
};

export const closeShortcuts = (): void => shortcutsOpen.set(false);

export const toggleShortcuts = (): void => {
  const next = !shortcutsOpen.get();
  if (next) quickSwitcherOpen.set(false);
  shortcutsOpen.set(next);
};

export const useShortcutsOpen = (): boolean => useStore(shortcutsOpen);
