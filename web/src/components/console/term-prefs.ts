/** Terminal preferences: global for the device, one versioned localStorage entry.
 *
 *  Everything read back from storage is validated field by field: unknown ids fall back to
 *  the default, numbers are clamped, lists are capped and de-duplicated, strings are cut to
 *  size. Snippets and custom keys are user content: they are only ever SENT to the terminal
 *  when tapped and rendered as text. The parsing is pure and unit tested. */
import { createStore, useStore } from "../../lib/store.ts";
import { BUILTIN_KEYS, DEFAULT_KEYS, MAX_BAR_KEYS, MAX_CUSTOM_KEYS, MAX_KEY_BYTES, MAX_KEY_LABEL, customKeyId } from "./keybar-config.ts";
import type { CustomKey } from "./keybar-config.ts";
import { DEFAULT_KEY_LAYOUT, KEY_LAYOUTS } from "./keybar-layout.ts";
import type { KeyLayout } from "./keybar-layout.ts";
import { FONT_IDS } from "./term-fonts.ts";
import type { FontId } from "./term-fonts.ts";
import { SCHEME_IDS } from "./term-schemes.ts";
import type { SchemeId } from "./term-schemes.ts";

export const PREFS_KEY = "pp-term-prefs";
/** Before v1 only the text size was stored, as a bare number. */
export const LEGACY_FONT_KEY = "pp-term-font";
export const PREFS_VERSION = 1;

export type CursorStyle = "block" | "bar" | "underline";
export type BellMode = "off" | "vibrate" | "visual";

export interface Snippet {
  id: string;
  name: string;
  text: string;
  /** Press Enter after the text. */
  enter: boolean;
}

export interface TermPrefs {
  scheme: SchemeId;
  font: FontId;
  fontSize: number;
  lineHeight: number;
  letterSpacing: number;
  cursorStyle: CursorStyle;
  cursorBlink: boolean;
  scrollback: number;
  bell: BellMode;
  copyOnSelect: boolean;
  altIsMeta: boolean;
  wakeLock: boolean;
  /** Show typed characters before the host has echoed them, on a slow link (echo-guess.ts). */
  instantEcho: boolean;
  /** Draw with WebGL when there is a GPU for it (gpu.ts). */
  gpu: boolean;
  /** Arrangement of the key bar. Added without a version bump: a stored entry without it
   *  (or with an unknown value) reads as "classic", the bar it had before. */
  keyLayout: KeyLayout;
  /** Show the key bar with a mouse and a real keyboard too; a touch screen always has it. */
  keyBarWithMouse: boolean;
  /** Ordered key bar: built-in ids and "c:<custom id>". */
  keys: string[];
  customKeys: CustomKey[];
  snippets: Snippet[];
}

export const LIMITS = {
  fontSize: { min: 4, max: 32, step: 1 },
  lineHeight: { min: 1, max: 1.6, step: 0.05 },
  letterSpacing: { min: 0, max: 4, step: 1 },
  scrollback: { min: 100, max: 50_000 },
  snippets: 100,
  snippetName: 60,
  snippetText: 8_000,
} as const;

export const SCROLLBACK_CHOICES = [1_000, 5_000, 10_000, 25_000, 50_000] as const;

export const DEFAULT_PREFS: Readonly<TermPrefs> = Object.freeze({
  scheme: "harbor",
  font: "system",
  fontSize: 13,
  lineHeight: 1.15,
  letterSpacing: 0,
  cursorStyle: "block",
  cursorBlink: true,
  scrollback: 5_000,
  bell: "visual",
  copyOnSelect: false,
  altIsMeta: true,
  wakeLock: true,
  instantEcho: true,
  gpu: true,
  keyLayout: DEFAULT_KEY_LAYOUT,
  keyBarWithMouse: false,
  keys: [...DEFAULT_KEYS],
  customKeys: [],
  snippets: [],
} satisfies TermPrefs);

// --- validation ---------------------------------------------------------------------------

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

function oneOf<T extends string>(v: unknown, allowed: readonly T[], fallback: T): T {
  return typeof v === "string" && (allowed as readonly string[]).includes(v) ? (v as T) : fallback;
}
const bool = (v: unknown, fallback: boolean): boolean => (typeof v === "boolean" ? v : fallback);

/** Clamp to [min, max] and snap to `step` (from min); non-numbers give the fallback. */
export function clampNum(v: unknown, min: number, max: number, fallback: number, step?: number): number {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  if (!Number.isFinite(n)) return fallback;
  let x = Math.min(max, Math.max(min, n));
  if (step) x = min + Math.round((x - min) / step) * step;
  return Number(x.toFixed(4));
}

const ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
export function newId(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}
/** Strip control characters from one-line labels (they are shown, never interpreted). */
const oneLine = (s: string, max: number): string => s.replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, max);

function validId(v: unknown, seen: Set<string>): string {
  let id = typeof v === "string" && ID_RE.test(v) ? v : newId();
  while (seen.has(id)) id = newId();
  seen.add(id);
  return id;
}

export function parseCustomKeys(v: unknown): CustomKey[] {
  if (!Array.isArray(v)) return [];
  const seen = new Set<string>();
  const out: CustomKey[] = [];
  for (const item of v) {
    if (out.length >= MAX_CUSTOM_KEYS) break;
    if (!isObj(item) || typeof item.label !== "string" || typeof item.data !== "string") continue;
    const label = oneLine(item.label, MAX_KEY_LABEL);
    if (!label || !item.data || item.data.length > MAX_KEY_BYTES) continue;
    out.push({ id: validId(item.id, seen), label, data: item.data });
  }
  return out;
}

export function parseSnippets(v: unknown): Snippet[] {
  if (!Array.isArray(v)) return [];
  const seen = new Set<string>();
  const out: Snippet[] = [];
  for (const item of v) {
    if (out.length >= LIMITS.snippets) break;
    if (!isObj(item) || typeof item.text !== "string") continue;
    const text = item.text.slice(0, LIMITS.snippetText);
    if (!text.trim()) continue;
    const name = oneLine(typeof item.name === "string" ? item.name : "", LIMITS.snippetName) || oneLine(text, LIMITS.snippetName);
    out.push({ id: validId(item.id, seen), name, text, enter: bool(item.enter, true) });
  }
  return out;
}

/** Bar entries that exist (built-in, or one of `custom`), no duplicates, capped. An empty
 *  or missing list gives the default bar; an explicitly emptied bar stays empty. */
export function parseKeyList(v: unknown, custom: readonly CustomKey[]): string[] {
  if (!Array.isArray(v)) return [...DEFAULT_KEYS];
  const customIds = new Set(custom.map((k) => customKeyId(k.id)));
  const out: string[] = [];
  for (const id of v) {
    if (typeof id !== "string" || out.includes(id)) continue;
    if (!BUILTIN_KEYS.has(id) && !customIds.has(id)) continue;
    out.push(id);
    if (out.length >= MAX_BAR_KEYS) break;
  }
  return out;
}

/** Migrate an older stored shape to the current one (v0 = the bare text size). */
function migrate(obj: Obj, legacyFont: string | null): Obj {
  const v = typeof obj.v === "number" ? obj.v : 0;
  if (v < 1) {
    const size = legacyFont === null ? undefined : Number(legacyFont);
    return { ...obj, v: 1, fontSize: obj.fontSize ?? size };
  }
  return obj;
}

/** Parse what is in storage. Never throws; anything odd falls back to defaults. */
export function parsePrefs(raw: string | null, legacyFont: string | null = null): TermPrefs {
  let obj: Obj = {};
  if (raw) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (isObj(parsed)) obj = parsed;
    } catch {
      // corrupt: defaults
    }
  }
  obj = migrate(obj, legacyFont);
  const d = DEFAULT_PREFS;
  const L = LIMITS;
  const customKeys = parseCustomKeys(obj.customKeys);
  return {
    scheme: oneOf(obj.scheme, SCHEME_IDS, d.scheme),
    font: oneOf(obj.font, FONT_IDS, d.font),
    fontSize: clampNum(obj.fontSize, L.fontSize.min, L.fontSize.max, d.fontSize, L.fontSize.step),
    lineHeight: clampNum(obj.lineHeight, L.lineHeight.min, L.lineHeight.max, d.lineHeight, L.lineHeight.step),
    letterSpacing: clampNum(obj.letterSpacing, L.letterSpacing.min, L.letterSpacing.max, d.letterSpacing, L.letterSpacing.step),
    cursorStyle: oneOf(obj.cursorStyle, ["block", "bar", "underline"] as const, d.cursorStyle),
    cursorBlink: bool(obj.cursorBlink, d.cursorBlink),
    scrollback: Math.round(clampNum(obj.scrollback, L.scrollback.min, L.scrollback.max, d.scrollback)),
    bell: oneOf(obj.bell, ["off", "vibrate", "visual"] as const, d.bell),
    copyOnSelect: bool(obj.copyOnSelect, d.copyOnSelect),
    altIsMeta: bool(obj.altIsMeta, d.altIsMeta),
    wakeLock: bool(obj.wakeLock, d.wakeLock),
    instantEcho: bool(obj.instantEcho, d.instantEcho),
    gpu: bool(obj.gpu, d.gpu),
    keyLayout: oneOf(obj.keyLayout, KEY_LAYOUTS, d.keyLayout),
    keyBarWithMouse: bool(obj.keyBarWithMouse, d.keyBarWithMouse),
    keys: parseKeyList(obj.keys, customKeys),
    customKeys,
    snippets: parseSnippets(obj.snippets),
  };
}

export const serializePrefs = (p: TermPrefs): string => JSON.stringify({ v: PREFS_VERSION, ...p });

/** Bytes a snippet sends: line breaks become Enter (CR), trailing ones are dropped, and one
 *  Enter is added when the snippet asks for it. */
export function snippetPayload(s: Pick<Snippet, "text" | "enter">): string {
  const body = s.text.replace(/\r\n?|\n/g, "\r").replace(/\r+$/, "");
  return s.enter ? `${body}\r` : body;
}

// --- store ----------------------------------------------------------------------------------

function readStored(): TermPrefs {
  try {
    return parsePrefs(localStorage.getItem(PREFS_KEY), localStorage.getItem(LEGACY_FONT_KEY));
  } catch {
    return parsePrefs(null);
  }
}

const store = createStore<TermPrefs>(readStored());

/** Apply a change everywhere (open terminals re-render) and persist it. The patch goes through
 *  the same validation as stored data, so callers cannot store an out-of-range value. */
export function setTermPrefs(patch: Partial<TermPrefs> | ((prev: TermPrefs) => Partial<TermPrefs>)): void {
  const prev = store.get();
  const next = parsePrefs(serializePrefs({ ...prev, ...(typeof patch === "function" ? patch(prev) : patch) }));
  store.set(next);
  try {
    localStorage.setItem(PREFS_KEY, serializePrefs(next));
    localStorage.removeItem(LEGACY_FONT_KEY);
  } catch {
    // storage blocked or full: still applies for this session
  }
}

export function resetTermPrefs(part: "look" | "behaviour" | "keys"): void {
  const d = DEFAULT_PREFS;
  if (part === "look")
    setTermPrefs({ scheme: d.scheme, font: d.font, fontSize: d.fontSize, lineHeight: d.lineHeight, letterSpacing: d.letterSpacing, cursorStyle: d.cursorStyle, cursorBlink: d.cursorBlink });
  else if (part === "behaviour")
    setTermPrefs({ scrollback: d.scrollback, bell: d.bell, copyOnSelect: d.copyOnSelect, altIsMeta: d.altIsMeta, wakeLock: d.wakeLock, instantEcho: d.instantEcho, gpu: d.gpu });
  else setTermPrefs({ keys: [...DEFAULT_KEYS], keyLayout: d.keyLayout });
}

export const useTermPrefs = (): TermPrefs => useStore(store);

// Another tab of the app changed them.
if (typeof window !== "undefined") {
  window.addEventListener("storage", (e) => {
    if (e.key === PREFS_KEY) store.set(readStored());
  });
}
