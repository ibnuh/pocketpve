import { useEffect } from "react";
import type { MouseEvent } from "react";

const EDITABLE = "input:not([type=checkbox]), textarea, select, [contenteditable]:not([contenteditable=false])";
const DIALOG = '[role="dialog"],[role="alertdialog"],dialog[open]';

/** j and k step through the rows of the tables on screen (their `[data-row-link]`), and so do the
 *  arrow keys once a row has the focus. Enter then opens the row, as on any link. */
export function useRowKeys(): void {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // With two tables on screen each has this listener: the first one answers.
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
      const step = e.key === "j" || e.key === "ArrowDown" ? 1 : e.key === "k" || e.key === "ArrowUp" ? -1 : 0;
      if (!step || (e.target instanceof Element && e.target.closest(EDITABLE)) || document.querySelector(DIALOG)) return;
      const rows = [...document.querySelectorAll<HTMLElement>("[data-row-link]")];
      const current = document.activeElement?.closest("tr, [role=row]");
      const at = current ? rows.findIndex((r) => current.contains(r)) : -1;
      // Without a row in focus the arrows scroll the page.
      if (at < 0 && e.key.startsWith("Arrow")) return;
      const next = at < 0 ? rows[0] : rows[at + step];
      if (!next) return;
      e.preventDefault();
      next.focus({ preventScroll: true });
      next.closest("tr, [role=row]")?.scrollIntoView({ block: "nearest" });
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);
}

/** A row's right click opens its menu, unless there is selected text to copy. */
export function openRowMenu(e: MouseEvent, open: () => void): void {
  if (!window.getSelection()?.isCollapsed) return;
  e.preventDefault();
  open();
}
