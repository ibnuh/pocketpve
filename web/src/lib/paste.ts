/**
 * Text for the terminal's paste. A control character in it is never what was meant, and an
 * `ESC[201~` ends the shell's bracketed paste early: everything after it would run as if
 * typed, with nobody pressing Enter. Tabs and line ends stay.
 */
export const cleanPaste = (text: string): string => text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, "");

/** Cleans what the browser itself pastes into `el` too (a key, a long press, a menu). */
export function guardPaste(el: HTMLElement, paste: (text: string) => void): () => void {
  const onPaste = (e: ClipboardEvent) => {
    const text = e.clipboardData?.getData("text/plain");
    if (text === undefined) return;
    // Before xterm's own handler, which would send it as it is.
    e.preventDefault();
    e.stopImmediatePropagation();
    if (text) paste(cleanPaste(text));
  };
  el.addEventListener("paste", onPaste, { capture: true });
  return () => el.removeEventListener("paste", onPaste, { capture: true });
}
