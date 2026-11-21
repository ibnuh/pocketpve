/** The customizable accessory key bar: the catalogue of built-in keys, custom keys (label +
 *  bytes) and the helpers that edit the ordered list. Pure, unit tested. */
import type { Mods, SpecialKey } from "./keys.ts";

export type KeyDef =
  /** Special key; the sticky modifiers apply. */
  | { id: string; label: string; name: string; kind: "special"; key: SpecialKey; repeat?: boolean }
  /** Sticky modifier toggle. */
  | { id: string; label: string; name: string; kind: "mod"; mod: keyof Mods }
  /** Literal character; the sticky modifiers apply. */
  | { id: string; label: string; name: string; kind: "text"; text: string }
  /** Fixed bytes that ignore the sticky modifiers (^C and friends, custom keys). */
  | { id: string; label: string; name: string; kind: "raw"; data: string }
  | { id: string; label: string; name: string; kind: "action"; action: "paste" | "snippets" };

export type KeyGroup = "Keys" | "Arrows and navigation" | "Control" | "Symbols" | "Function keys" | "Tools";

const SYMBOL_NAMES: Record<string, string> = {
  "|": "Pipe",
  "/": "Slash",
  "-": "Dash",
  "~": "Tilde",
  _: "Underscore",
  "\\": "Backslash",
  "`": "Backtick",
  "'": "Single quote",
  '"': "Double quote",
  ":": "Colon",
  ";": "Semicolon",
};
const SYMBOLS = ["|", "/", "-", "~", "_", "\\", "`", "'", '"', "*", "&", "$", "=", "+", ":", ";", "<", ">", "(", ")", "[", "]", "{", "}", "#", "@", "%", "^", "!", "?"];

const G: [KeyGroup, KeyDef[]][] = [
  [
    "Keys",
    [
      { id: "esc", label: "Esc", name: "Escape", kind: "special", key: "Escape" },
      { id: "tab", label: "Tab", name: "Tab", kind: "special", key: "Tab" },
      { id: "ctrl", label: "Ctrl", name: "Control (applies to the next key)", kind: "mod", mod: "ctrl" },
      { id: "alt", label: "Alt", name: "Alt (applies to the next key)", kind: "mod", mod: "alt" },
      { id: "shift", label: "Shift", name: "Shift (applies to the next key)", kind: "mod", mod: "shift" },
      { id: "enter", label: "Enter", name: "Enter", kind: "special", key: "Enter" },
      { id: "bksp", label: "Bksp", name: "Backspace", kind: "special", key: "Backspace", repeat: true },
    ],
  ],
  [
    "Arrows and navigation",
    [
      { id: "left", label: "←", name: "Arrow left", kind: "special", key: "ArrowLeft", repeat: true },
      { id: "down", label: "↓", name: "Arrow down", kind: "special", key: "ArrowDown", repeat: true },
      { id: "up", label: "↑", name: "Arrow up", kind: "special", key: "ArrowUp", repeat: true },
      { id: "right", label: "→", name: "Arrow right", kind: "special", key: "ArrowRight", repeat: true },
      { id: "home", label: "Home", name: "Home", kind: "special", key: "Home" },
      { id: "end", label: "End", name: "End", kind: "special", key: "End" },
      { id: "pgup", label: "PgUp", name: "Page up", kind: "special", key: "PageUp", repeat: true },
      { id: "pgdn", label: "PgDn", name: "Page down", kind: "special", key: "PageDown", repeat: true },
      { id: "del", label: "Del", name: "Delete", kind: "special", key: "Delete", repeat: true },
    ],
  ],
  [
    "Control",
    [
      { id: "ctrl-c", label: "^C", name: "Control C, interrupt", kind: "raw", data: "\x03" },
      { id: "ctrl-d", label: "^D", name: "Control D, end of input", kind: "raw", data: "\x04" },
      { id: "ctrl-z", label: "^Z", name: "Control Z, suspend", kind: "raw", data: "\x1a" },
      { id: "ctrl-l", label: "^L", name: "Control L, clear screen", kind: "raw", data: "\x0c" },
      { id: "ctrl-r", label: "^R", name: "Control R, search history", kind: "raw", data: "\x12" },
      { id: "ctrl-a", label: "^A", name: "Control A, start of line", kind: "raw", data: "\x01" },
      { id: "ctrl-e", label: "^E", name: "Control E, end of line", kind: "raw", data: "\x05" },
    ],
  ],
  ["Symbols", SYMBOLS.map((s): KeyDef => ({ id: `s:${s}`, label: s, name: SYMBOL_NAMES[s] ?? s, kind: "text", text: s }))],
  [
    "Function keys",
    Array.from({ length: 12 }, (_, i): KeyDef => ({ id: `f${i + 1}`, label: `F${i + 1}`, name: `F${i + 1}`, kind: "special", key: `F${i + 1}` as SpecialKey })),
  ],
  [
    "Tools",
    [
      { id: "paste", label: "Paste", name: "Paste", kind: "action", action: "paste" },
      { id: "snippets", label: "Snippets", name: "Snippets", kind: "action", action: "snippets" },
    ],
  ],
];

export const KEY_GROUPS: readonly { group: KeyGroup; keys: readonly KeyDef[] }[] = G.map(([group, keys]) => ({ group, keys }));
export const BUILTIN_KEYS: ReadonlyMap<string, KeyDef> = new Map(G.flatMap(([, keys]) => keys.map((k) => [k.id, k] as const)));

/** Today's bar, as it was before it became customizable, plus the Snippets button. */
export const DEFAULT_KEYS: readonly string[] = [
  "esc",
  "tab",
  "ctrl",
  "alt",
  "left",
  "down",
  "up",
  "right",
  "snippets",
  "paste",
  "ctrl-c",
  "ctrl-d",
  "ctrl-z",
  "ctrl-l",
  ...SYMBOLS.map((s) => `s:${s}`),
  "home",
  "end",
  "pgup",
  "pgdn",
  "del",
];

export const MAX_BAR_KEYS = 80;
export const MAX_CUSTOM_KEYS = 24;
export const MAX_KEY_LABEL = 8;
export const MAX_KEY_BYTES = 64;

export interface CustomKey {
  id: string;
  label: string;
  /** The bytes sent, already decoded (see decodeKeyBytes). */
  data: string;
}

export const customKeyId = (id: string): string => `c:${id}`;

/** Resolve a bar entry (built-in id or "c:<custom id>") to a key, or undefined. */
export function resolveKey(id: string, custom: readonly CustomKey[]): KeyDef | undefined {
  if (id.startsWith("c:")) {
    const c = custom.find((k) => customKeyId(k.id) === id);
    return c ? { id, label: c.label, name: `${c.label} (custom key)`, kind: "raw", data: c.data } : undefined;
  }
  return BUILTIN_KEYS.get(id);
}

/** Move the entry at `index` by `delta` (-1 up/left, +1 down/right). */
export function moveKey(keys: readonly string[], index: number, delta: number): string[] {
  const out = [...keys];
  const to = index + delta;
  if (index < 0 || index >= out.length || to < 0 || to >= out.length) return out;
  [out[index], out[to]] = [out[to]!, out[index]!];
  return out;
}

export const removeKey = (keys: readonly string[], index: number): string[] => keys.filter((_, i) => i !== index);

export function addKey(keys: readonly string[], id: string): string[] {
  if (keys.includes(id) || keys.length >= MAX_BAR_KEYS) return [...keys];
  return [...keys, id];
}

/** Turns what the user typed into bytes. Understands \e \xHH \uHHHH \r \n \t \0 \\ and
 *  caret notation (^C, ^[, ^?); everything else is literal. */
export function decodeKeyBytes(input: string): { ok: true; data: string } | { ok: false; error: string } {
  let out = "";
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (ch === "\\") {
      const n = input[i + 1];
      if (n === undefined) return { ok: false, error: "A backslash must be followed by e, x, u, r, n, t, 0 or \\" };
      i++;
      if (n === "e" || n === "E") out += "\x1b";
      else if (n === "r") out += "\r";
      else if (n === "n") out += "\n";
      else if (n === "t") out += "\t";
      else if (n === "0") out += "\x00";
      else if (n === "\\") out += "\\";
      else if (n === "^") out += "^";
      else if (n === "x") {
        const hex = input.slice(i + 1, i + 3);
        if (!/^[0-9a-fA-F]{2}$/.test(hex)) return { ok: false, error: "\\x needs two hex digits, like \\x1b" };
        out += String.fromCharCode(parseInt(hex, 16));
        i += 2;
      } else if (n === "u") {
        const hex = input.slice(i + 1, i + 5);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) return { ok: false, error: "\\u needs four hex digits" };
        out += String.fromCharCode(parseInt(hex, 16));
        i += 4;
      } else return { ok: false, error: `Unknown escape \\${n}` };
    } else if (ch === "^" && i + 1 < input.length && /[@A-Za-z[\\\]^_?]/.test(input[i + 1]!)) {
      const n = input[++i]!;
      out += n === "?" ? "\x7f" : String.fromCharCode(n.toUpperCase().charCodeAt(0) & 0x1f);
    } else out += ch;
  }
  if (!out) return { ok: false, error: "Enter what the key sends" };
  if (out.length > MAX_KEY_BYTES) return { ok: false, error: `At most ${MAX_KEY_BYTES} characters` };
  return { ok: true, data: out };
}

/** Readable, re-decodable form of key bytes (for editing and the key list). */
export function encodeKeyBytes(data: string): string {
  let out = "";
  for (const ch of data) {
    const c = ch.charCodeAt(0);
    if (ch === "\\") out += "\\\\";
    else if (ch === "^") out += "\\^";
    else if (c === 0x1b) out += "\\e";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\t") out += "\\t";
    else if (c < 0x20) out += `^${String.fromCharCode(c + 0x40)}`;
    else if (c === 0x7f) out += "^?";
    else out += ch;
  }
  return out;
}
