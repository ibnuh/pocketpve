/** The sheets that are open, bottom to top, so Back closes the one on top instead of leaving
 *  the screen. No history entries: CloseWatcher takes Android's Back (Chromium), and the
 *  shell's one navigation blocker covers browsers without it. */

export interface OpenSheet {
  /** Asks the sheet to close; it may refuse (request in flight, unsaved typing). */
  close: () => void;
}

interface Watcher {
  onclose: (() => void) | null;
  destroy: () => void;
}
declare const CloseWatcher: (new () => Watcher) | undefined;

const stack: OpenSheet[] = [];
let watcher: Watcher | undefined;

export const sheetOpen = (): boolean => stack.length > 0;

export const closeTopSheet = (): void => stack.at(-1)?.close();

function watch(): void {
  if (watcher || !stack.length || typeof CloseWatcher === "undefined") return;
  watcher = new CloseWatcher();
  // A watcher is spent once it fired, and the sheet may have stayed: take a new one.
  watcher.onclose = () => {
    watcher = undefined;
    closeTopSheet();
    watch();
  };
}

/** Returns how to leave. */
export function joinSheets(sheet: OpenSheet): () => void {
  stack.push(sheet);
  watch();
  return () => {
    const i = stack.indexOf(sheet);
    if (i >= 0) stack.splice(i, 1);
    if (!stack.length) {
      watcher?.destroy();
      watcher = undefined;
    }
  };
}
