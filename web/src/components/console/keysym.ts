/** X11 keysyms for the noVNC view. noVNC's package only exports the RFB class, so the
 *  small part of its keysym table that the touch toolbar needs lives here. Pure. */

export const KEYSYM = {
  BackSpace: 0xff08,
  Tab: 0xff09,
  Return: 0xff0d,
  Escape: 0xff1b,
  Insert: 0xff63,
  Delete: 0xffff,
  Home: 0xff50,
  Left: 0xff51,
  Up: 0xff52,
  Right: 0xff53,
  Down: 0xff54,
  PageUp: 0xff55,
  PageDown: 0xff56,
  End: 0xff57,
  F1: 0xffbe,
  ShiftLeft: 0xffe1,
  ControlLeft: 0xffe3,
  AltLeft: 0xffe9,
  SuperLeft: 0xffeb,
} as const;

/** Keysym of one Unicode character (pass a single code point). Latin-1 maps 1:1, control
 *  characters to their function keys, everything else to the 0x01000000 Unicode range. */
export function charKeysym(ch: string): number | undefined {
  const cp = ch.codePointAt(0);
  if (cp === undefined) return undefined;
  if (cp === 0x0a || cp === 0x0d) return KEYSYM.Return;
  if (cp === 0x09) return KEYSYM.Tab;
  if (cp === 0x08 || cp === 0x7f) return KEYSYM.BackSpace;
  if (cp === 0x1b) return KEYSYM.Escape;
  if (cp < 0x20) return undefined;
  if (cp <= 0xff && (cp < 0x7f || cp >= 0xa0)) return cp;
  if (cp < 0xa0) return undefined;
  return 0x01000000 | cp;
}

/** `KeyboardEvent.key` values (hardware keyboard, some on-screen keys) -> keysym + code. */
const NAMED: Record<string, [keysym: number, code: string]> = {
  Enter: [KEYSYM.Return, "Enter"],
  Backspace: [KEYSYM.BackSpace, "Backspace"],
  Tab: [KEYSYM.Tab, "Tab"],
  Escape: [KEYSYM.Escape, "Escape"],
  Delete: [KEYSYM.Delete, "Delete"],
  Insert: [KEYSYM.Insert, "Insert"],
  Home: [KEYSYM.Home, "Home"],
  End: [KEYSYM.End, "End"],
  PageUp: [KEYSYM.PageUp, "PageUp"],
  PageDown: [KEYSYM.PageDown, "PageDown"],
  ArrowLeft: [KEYSYM.Left, "ArrowLeft"],
  ArrowUp: [KEYSYM.Up, "ArrowUp"],
  ArrowRight: [KEYSYM.Right, "ArrowRight"],
  ArrowDown: [KEYSYM.Down, "ArrowDown"],
};

export function namedKeysym(key: string): { keysym: number; code: string } | undefined {
  const hit = NAMED[key];
  if (hit) return { keysym: hit[0], code: hit[1] };
  const f = /^F(\d{1,2})$/.exec(key);
  if (f) {
    const n = Number(f[1]);
    if (n >= 1 && n <= 12) return { keysym: KEYSYM.F1 + n - 1, code: key };
  }
  return undefined;
}

type Key = Pick<KeyboardEvent, "key" | "code" | "ctrlKey" | "altKey" | "metaKey" | "shiftKey" | "getModifierState">;

/** A key press of a hardware keyboard that types no text (Enter, Ctrl+C, Alt+Tab): the key, and
 *  the modifiers to hold around it. Undefined for text, which arrives as input. */
export function keyPress(e: Key): { keysym: number; code: string | null; held: { keysym: number; code: string }[] } | undefined {
  const named = namedKeysym(e.key);
  // AltGr, which Windows reports as Ctrl+Alt, types a character of its own ("@" on a German keyboard).
  const modified = (e.ctrlKey || e.altKey || e.metaKey) && !e.getModifierState("AltGraph");
  const char = !named && modified && [...e.key].length === 1 ? charKeysym(e.key) : undefined;
  if (!named && char === undefined) return undefined;
  const held = [];
  if (e.ctrlKey) held.push({ keysym: KEYSYM.ControlLeft, code: "ControlLeft" });
  if (e.altKey) held.push({ keysym: KEYSYM.AltLeft, code: "AltLeft" });
  if (e.metaKey) held.push({ keysym: KEYSYM.SuperLeft, code: "MetaLeft" });
  // A character's keysym already says that it is shifted.
  if (e.shiftKey && named) held.push({ keysym: KEYSYM.ShiftLeft, code: "ShiftLeft" });
  return named ? { ...named, held } : { keysym: char!, code: e.code || null, held };
}

/** What changed in the hidden input between two `input` events: how many characters were
 *  removed from the end (-> BackSpace presses) and which were added (-> key presses).
 *  Works on code points, so an emoji is one key. This is how a phone keyboard, which
 *  sends no usable keydown events, is turned into key presses (also during IME
 *  composition, where the composed word is rewritten in place). */
export function diffInput(prev: string, next: string): { backspaces: number; added: string[] } {
  const a = [...prev];
  const b = [...next];
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return { backspaces: a.length - i, added: b.slice(i) };
}
