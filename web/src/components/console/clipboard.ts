/** Clipboard helpers that survive insecure contexts. A phone on http://<LAN-IP> has no
 *  `navigator.clipboard` at all (it is undefined, not rejected), so every caller needs a
 *  fallback: these return false/undefined and the UI then shows a sheet with the text. */

export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // permission denied or document not focused: try the legacy path
  }
  return legacyCopy(text);
}

/** execCommand("copy") through a temporary textarea. Deprecated but it is the only thing
 *  that works on plain http. */
function legacyCopy(text: string): boolean {
  const active = document.activeElement as HTMLElement | null;
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.setAttribute("aria-hidden", "true");
  // Off-screen but selectable; 16 px so iOS does not zoom.
  ta.style.cssText = "position:fixed;top:0;left:-9999px;font-size:16px;opacity:0";
  document.body.appendChild(ta);
  let ok = false;
  try {
    ta.select();
    ta.setSelectionRange(0, text.length);
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  }
  ta.remove();
  try {
    active?.focus({ preventScroll: true });
  } catch {
    // element gone
  }
  return ok;
}

/** Clipboard text, or undefined when reading is not possible/allowed. */
export async function readClipboard(): Promise<string | undefined> {
  try {
    if (navigator.clipboard?.readText) return await navigator.clipboard.readText();
  } catch {
    // denied
  }
  return undefined;
}
