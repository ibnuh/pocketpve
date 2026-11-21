/// <reference types="node" />
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { ACCENTS, PALETTES } from "./palettes.ts";
import { DEFAULTS, KEYS, parseAppearance, resolveAppearance } from "./theme.ts";

const fromMap = (m: Record<string, string>) => (k: string) => m[k] ?? null;

describe("parseAppearance", () => {
  it("defaults when nothing is stored", () => {
    expect(parseAppearance(() => null)).toEqual(DEFAULTS);
    expect(DEFAULTS).toEqual({ mode: "system", palette: "default", accent: "", text: "default" });
  });

  it("reads valid values under the existing key conventions", () => {
    expect(KEYS).toEqual({ mode: "pp-theme", palette: "pp-palette", accent: "pp-accent", text: "pp-text" });
    const a = parseAppearance(fromMap({ "pp-theme": "light", "pp-palette": "solar", "pp-accent": "teal", "pp-text": "large" }));
    expect(a).toEqual({ mode: "light", palette: "solar", accent: "teal", text: "large" });
  });

  it("ignores unknown or junk values", () => {
    const a = parseAppearance(fromMap({ "pp-theme": "sepia", "pp-palette": "__proto__", "pp-accent": "chartreuse", "pp-text": "huge" }));
    expect(a).toEqual(DEFAULTS);
  });

  it("survives storage that throws", () => {
    expect(
      parseAppearance(() => {
        throw new DOMException("denied", "SecurityError");
      }),
    ).toEqual(DEFAULTS);
  });
});

describe("resolveAppearance", () => {
  it("follows the system in system mode", () => {
    expect(resolveAppearance(DEFAULTS, true).theme).toBe("light");
    expect(resolveAppearance(DEFAULTS, false).theme).toBe("dark");
    expect(resolveAppearance({ ...DEFAULTS, mode: "dark" }, true).theme).toBe("dark");
  });

  it("forces the only mode of a single-mode palette", () => {
    expect(resolveAppearance({ ...DEFAULTS, palette: "midnight", mode: "light" }, true).theme).toBe("dark");
    expect(resolveAppearance({ ...DEFAULTS, palette: "paper", mode: "dark" }, false).theme).toBe("light");
  });

  it("uses the palette background as the theme-color", () => {
    for (const p of PALETTES)
      for (const mode of ["dark", "light"] as const) {
        const r = resolveAppearance({ ...DEFAULTS, palette: p.id, mode }, false);
        expect(r.themeColor).toBe(p[r.theme]!.bg);
      }
  });
});

/** Runs web/public/theme.js against a fake DOM and returns what it applied. */
function runThemeJs(stored: Record<string, string> | "throws", prefersLight: boolean) {
  const src = readFileSync(new URL("../../public/theme.js", import.meta.url), "utf8");
  const attrs: Record<string, string> = {};
  let themeColor = "";
  const localStorage = {
    getItem(k: string) {
      if (stored === "throws") throw new Error("SecurityError");
      return stored[k] ?? null;
    },
  };
  const document = {
    documentElement: {
      setAttribute: (k: string, v: string) => (attrs[k] = v),
      removeAttribute: (k: string) => delete attrs[k],
    },
    querySelector: () => ({ setAttribute: (_: string, v: string) => (themeColor = v) }),
  };
  const matchMedia = () => ({ matches: prefersLight });
  runInNewContext(src, { localStorage, document, matchMedia, window: { matchMedia } });
  return { attrs, themeColor };
}

describe("theme.js (pre-paint) agrees with theme.ts", () => {
  const cases: { stored: Record<string, string> | "throws"; light: boolean }[] = [{ stored: "throws", light: true }];
  for (const light of [false, true])
    for (const mode of ["system", "dark", "light", "bogus"])
      for (const p of [...PALETTES.map((x) => x.id), "nope"]) cases.push({ stored: { "pp-theme": mode, "pp-palette": p }, light });
  for (const a of [...ACCENTS.map((x) => x.id), "nope"])
    for (const t of ["small", "default", "large", "nope"]) cases.push({ stored: { "pp-accent": a, "pp-text": t }, light: false });

  it.each(cases)("%j", ({ stored, light }) => {
    const { attrs, themeColor } = runThemeJs(stored, light);
    const r = resolveAppearance(parseAppearance(stored === "throws" ? () => { throw new Error(); } : fromMap(stored)), light);
    expect(attrs["data-theme"]).toBe(r.theme);
    expect(attrs["data-palette"]).toBe(r.palette);
    expect(attrs["data-text"]).toBe(r.text);
    expect(attrs["data-accent"]).toBe(r.accent || undefined);
    expect(themeColor).toBe(r.themeColor);
  });
});
