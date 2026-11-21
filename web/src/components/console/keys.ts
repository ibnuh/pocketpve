/** Escape sequences for the accessory key bar and sticky modifiers. Pure, unit tested. */

export interface Mods {
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
}

export const NO_MODS: Readonly<Mods> = Object.freeze({ ctrl: false, alt: false, shift: false });

/** Is any sticky modifier armed? */
export const anyMod = (m: Mods): boolean => m.ctrl || m.alt || m.shift;

export type SpecialKey =
  | "Escape"
  | "Tab"
  | "Enter"
  | "Backspace"
  | "Delete"
  | "ArrowUp"
  | "ArrowDown"
  | "ArrowLeft"
  | "ArrowRight"
  | "Home"
  | "End"
  | "PageUp"
  | "PageDown"
  | FunctionKey;

export type FunctionKey = "F1" | "F2" | "F3" | "F4" | "F5" | "F6" | "F7" | "F8" | "F9" | "F10" | "F11" | "F12";

/** F1-F4 are SS3 P..S (CSI 1;m P..S when modified); F5-F12 are CSI n ~. */
const FKEY_SS3: Partial<Record<SpecialKey, string>> = { F1: "P", F2: "Q", F3: "R", F4: "S" };
const FKEY_TILDE: Partial<Record<SpecialKey, number>> = { F5: 15, F6: 17, F7: 18, F8: 19, F9: 20, F10: 21, F11: 23, F12: 24 };

const CSI_LETTER: Partial<Record<SpecialKey, string>> = {
  ArrowUp: "A",
  ArrowDown: "B",
  ArrowRight: "C",
  ArrowLeft: "D",
  Home: "H",
  End: "F",
};
const CSI_TILDE: Partial<Record<SpecialKey, number>> = { Delete: 3, PageUp: 5, PageDown: 6 };

/** xterm modifier parameter: 1 + (shift ? 1 : 0) + (alt ? 2 : 0) + (ctrl ? 4 : 0). */
const modParam = (m: Mods): number => 1 + (m.shift ? 1 : 0) + (m.alt ? 2 : 0) + (m.ctrl ? 4 : 0);

/** Bytes a real terminal sends for a special key. `appCursor` is DECCKM (vim, less...):
 *  unmodified arrows/Home/End then use SS3 (ESC O A) instead of CSI (ESC [ A). */
export function keySequence(key: SpecialKey, mods: Mods = NO_MODS, appCursor = false): string {
  const modified = anyMod(mods);
  const letter = CSI_LETTER[key];
  if (letter) {
    if (modified) return `\x1b[1;${modParam(mods)}${letter}`;
    return appCursor ? `\x1bO${letter}` : `\x1b[${letter}`;
  }
  const ss3 = FKEY_SS3[key];
  if (ss3) return modified ? `\x1b[1;${modParam(mods)}${ss3}` : `\x1bO${ss3}`;
  const tilde = CSI_TILDE[key] ?? FKEY_TILDE[key];
  if (tilde !== undefined) return modified ? `\x1b[${tilde};${modParam(mods)}~` : `\x1b[${tilde}~`;
  switch (key) {
    case "Escape":
      return mods.alt ? "\x1b\x1b" : "\x1b";
    case "Tab": {
      // Shift+Tab is back-tab (CBT, ESC [ Z), as xterm sends it.
      const tab = mods.shift ? "\x1b[Z" : "\t";
      return mods.alt ? `\x1b${tab}` : tab;
    }
    case "Enter":
      // Shift+Enter is a plain CR in xterm.
      return mods.alt ? "\x1b\r" : "\r";
    case "Backspace":
      // Ctrl+Backspace = delete word (^W is what shells bind); Alt+Backspace = ESC DEL.
      return mods.ctrl ? "\x17" : mods.alt ? "\x1b\x7f" : "\x7f";
    default:
      return "";
  }
}

/** Ctrl+<char> -> control character, or undefined when there is none for it. */
export function ctrlChar(ch: string): string | undefined {
  if (ch.length !== 1) return undefined;
  const c = ch.charCodeAt(0);
  if (c >= 0x61 && c <= 0x7a) return String.fromCharCode(c - 0x60); // a-z
  if (c >= 0x40 && c <= 0x5f) return String.fromCharCode(c - 0x40); // @ A-Z [ \ ] ^ _
  if (ch === " " || ch === "2") return "\x00";
  if (ch === "?" || ch === "8") return "\x7f";
  if (ch === "3") return "\x1b";
  if (ch === "4") return "\x1c";
  if (ch === "5") return "\x1d";
  if (ch === "6") return "\x1e";
  if (ch === "7" || ch === "/") return "\x1f";
  return undefined;
}

/** Apply sticky Shift/Ctrl/Alt to text typed on the on-screen keyboard (or a key bar symbol).
 *  Only a single character can take a modifier; longer input (paste, IME commit of a
 *  word) passes through unchanged and `used` stays false so the modifier remains armed.
 *  Shift uppercases a letter (a symbol stays as it is, the Shift is still used up);
 *  Ctrl+Shift+letter gives the same control byte as Ctrl+letter. */
export function applyMods(data: string, mods: Mods): { data: string; used: boolean } {
  if (!anyMod(mods)) return { data, used: false };
  if ([...data].length !== 1) return { data, used: false };
  let out = data;
  if (mods.shift) {
    const up = data.toUpperCase();
    // "ß" -> "SS": keep the character rather than send two.
    if ([...up].length === 1) out = up;
  }
  if (mods.ctrl) out = ctrlChar(out) ?? out;
  if (mods.alt) out = `\x1b${out}`;
  return { data: out, used: true };
}
