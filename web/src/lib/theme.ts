import { createStore, useStore } from "./store.ts";
import { ACCENTS, DEFAULT_PALETTE, PALETTES, paletteById, paletteMode } from "./palettes.ts";
import type { Mode } from "./palettes.ts";

/* Appearance, per device. Keep the storage keys, defaults and resolution rules in sync with
   web/public/theme.js (the pre-paint script); theme.test.ts runs both and compares. */

export type ThemeChoice = "system" | "dark" | "light";
export type TextSize = "xs" | "small" | "default" | "large";

export interface Appearance {
  mode: ThemeChoice;
  /** Palette id from palettes.ts. */
  palette: string;
  /** Accent swatch id, or "" for the palette's own accent. */
  accent: string;
  text: TextSize;
}

export const KEYS = { mode: "pp-theme", palette: "pp-palette", accent: "pp-accent", text: "pp-text" } as const;
export const DEFAULTS: Appearance = { mode: "system", palette: DEFAULT_PALETTE, accent: "", text: "default" };

const MODES: readonly string[] = ["system", "dark", "light"];
const TEXT_SIZES: readonly string[] = ["xs", "small", "default", "large"];

/** Reads the stored appearance; unknown, missing or unreadable values fall back to defaults. */
export function parseAppearance(get: (key: string) => string | null): Appearance {
  const read = (key: string): string | null => {
    try {
      return get(key);
    } catch {
      return null; // storage blocked
    }
  };
  const mode = read(KEYS.mode);
  const palette = read(KEYS.palette);
  const accent = read(KEYS.accent);
  const text = read(KEYS.text);
  return {
    mode: mode && MODES.includes(mode) ? (mode as ThemeChoice) : DEFAULTS.mode,
    palette: palette && paletteById(palette) ? palette : DEFAULTS.palette,
    accent: accent && ACCENTS.some((a) => a.id === accent) ? accent : DEFAULTS.accent,
    text: text && TEXT_SIZES.includes(text) ? (text as TextSize) : DEFAULTS.text,
  };
}

export interface ResolvedAppearance {
  theme: Mode;
  palette: string;
  accent: string;
  text: TextSize;
  /** Colour of the browser / status bar: the palette's page background. */
  themeColor: string;
}

/** What actually renders: system mode follows the OS, single-mode palettes force their mode. */
export function resolveAppearance(a: Appearance, prefersLight: boolean): ResolvedAppearance {
  const palette = paletteById(a.palette) ?? PALETTES[0]!;
  const wanted: Mode = a.mode === "system" ? (prefersLight ? "light" : "dark") : a.mode;
  const theme = paletteMode(palette, wanted);
  return { theme, palette: palette.id, accent: a.accent, text: a.text, themeColor: palette[theme]!.bg };
}

const storage = (): Storage | undefined => {
  try {
    return typeof localStorage === "undefined" ? undefined : localStorage;
  } catch {
    return undefined;
  }
};

const store = createStore<Appearance>(parseAppearance((k) => storage()?.getItem(k) ?? null));
const media = typeof matchMedia === "function" ? matchMedia("(prefers-color-scheme: light)") : undefined;
const resolve = (a: Appearance = store.get()) => resolveAppearance(a, media?.matches ?? false);

function apply(): void {
  if (typeof document === "undefined") return;
  const r = resolve();
  const root = document.documentElement;
  root.dataset.theme = r.theme;
  root.dataset.palette = r.palette;
  root.dataset.text = r.text;
  if (r.accent) root.dataset.accent = r.accent;
  else delete root.dataset.accent;
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", r.themeColor);
}

function save<K extends keyof Appearance>(key: K, value: Appearance[K]): void {
  try {
    const s = storage();
    if (value === DEFAULTS[key] && key !== "mode") s?.removeItem(KEYS[key]);
    else s?.setItem(KEYS[key], value);
  } catch {
    /* still applies for this session */
  }
  store.set((prev) => ({ ...prev, [key]: value }));
}

/** Derived, re-rendering state: resolved mode and a key that changes with any colour change. */
const resolvedStore = createStore<ResolvedAppearance>(resolve());
const refresh = () => {
  const next = resolve();
  const prev = resolvedStore.get();
  if ((["theme", "palette", "accent", "text", "themeColor"] as const).some((k) => prev[k] !== next[k])) resolvedStore.set(next);
  apply();
};
store.subscribe(refresh);
media?.addEventListener("change", refresh);
apply(); // theme.js already did this before paint; repeat in case it is stale (cached by the SW)

export const setTheme = (mode: ThemeChoice): void => save("mode", mode);
export const setPalette = (id: string): void => save("palette", paletteById(id) ? id : DEFAULTS.palette);
export const setAccent = (id: string): void => save("accent", ACCENTS.some((a) => a.id === id) ? id : "");
export const setTextSize = (size: TextSize): void => save("text", size);

export const useAppearance = (): Appearance => useStore(store);
export const useThemeChoice = (): ThemeChoice => useAppearance().mode;

/** Resolved mode for a choice, with the current palette (a single-mode palette wins). */
export function resolveTheme(choice: ThemeChoice): Mode {
  return resolve({ ...store.get(), mode: choice }).theme;
}

/** Resolved theme, re-rendering when it changes. */
export const useResolvedTheme = (): Mode => useStore(resolvedStore).theme;

/** Changes whenever any colour token may have changed (charts read CSS variables on change). */
export function useColorKey(): string {
  const r = useStore(resolvedStore);
  return `${r.palette}/${r.theme}/${r.accent}`;
}
