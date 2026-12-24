/// <reference types="node" />
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { contrast, flatten, hue, parseColor } from "./contrast.ts";
import { ACCENTS, PALETTES, TOKENS, paletteModes, renderPaletteCss } from "./palettes.ts";
import type { Mode, Tokens } from "./palettes.ts";

const AA = 4.5; // body text
const UI = 3; // large text, icons, graphics (WCAG 1.4.11)

const variants = PALETTES.flatMap((p) => paletteModes(p).map((mode) => ({ id: `${p.id}/${mode}`, mode, t: p[mode]! })));

describe("contrast maths", () => {
  it("matches known WCAG ratios", () => {
    expect(contrast("#000000", "#ffffff")).toBeCloseTo(21, 5);
    expect(contrast("#777777", "#ffffff")).toBeCloseTo(4.48, 2);
    expect(contrast("rgba(0, 0, 0, 0)", "#ffffff")).toBeCloseTo(1, 5);
  });
  it("reads hue", () => {
    expect(hue("#ff0000")).toBe(0);
    expect(hue("#00ff00")).toBe(120);
  });
});

describe("palettes", () => {
  it("have unique ids and at least one mode each", () => {
    expect(new Set(PALETTES.map((p) => p.id)).size).toBe(PALETTES.length);
    for (const p of PALETTES) expect(paletteModes(p).length, p.id).toBeGreaterThan(0);
  });

  it("define every token with a parsable value", () => {
    for (const { id, t } of variants) {
      expect(Object.keys(t).sort(), id).toEqual([...TOKENS].sort());
      for (const k of TOKENS) {
        if (k.startsWith("shadow")) expect(t[k], `${id} ${k}`).toMatch(/rgba?\(/);
        else expect(() => parseColor(t[k]), `${id} ${k}`).not.toThrow();
      }
    }
  });

  it.each(variants)("$id: text meets WCAG AA", ({ id, t }) => {
    const opaque: (keyof Tokens)[] = ["bg", "surface", "surface-2", "surface-3", "fg", "fg-2", "fg-3", "accent", "accent-fg", "ok", "warn", "serious", "err", "err-solid", "paused", "off"];
    for (const k of opaque) expect(parseColor(t[k]).a, `${id} ${k} must be opaque`).toBe(1);
    for (const fg of ["fg", "fg-2"] as const)
      for (const bg of ["bg", "surface", "surface-2"] as const)
        expect(contrast(t[fg], t[bg]), `${id} ${fg} on ${bg}`).toBeGreaterThanOrEqual(AA);
    // faint text (hints, units) still has to be readable on cards and the page
    for (const bg of ["bg", "surface"] as const) expect(contrast(t["fg-3"], t[bg]), `${id} fg-3 on ${bg}`).toBeGreaterThanOrEqual(AA);
    expect(contrast(t["accent-fg"], t.accent), `${id} accent-fg on accent`).toBeGreaterThanOrEqual(AA);
    expect(contrast(t.accent, t.surface), `${id} accent text on surface`).toBeGreaterThanOrEqual(AA);
    expect(contrast(t.accent, t.bg), `${id} accent text on bg`).toBeGreaterThanOrEqual(AA);
    // selected chips and nav items: accent text on --color-accent-soft (styles.css)
    expect(contrast(t.accent, flatten(t.accent, t.surface, 0.1)), `${id} accent on its soft tint`).toBeGreaterThanOrEqual(AA);
  });

  it.each(variants)("$id: status colours are legible and recognisable", ({ id, t }) => {
    for (const s of ["ok", "warn", "serious", "err", "paused", "off"] as const) {
      // StatusBadge: coloured text on its 14-15 % tint over a card
      expect(contrast(t[s], t.surface), `${id} ${s} on surface`).toBeGreaterThanOrEqual(AA);
      expect(contrast(t[s], flatten(t[s], t.surface, 0.15)), `${id} ${s} on its soft tint`).toBeGreaterThanOrEqual(AA);
      // Meter fill against the track
      expect(contrast(t[s], flatten(t.track, t.surface)), `${id} ${s} meter on track`).toBeGreaterThanOrEqual(UI);
    }
    // Danger buttons and the critical alert badge use white text on err-solid.
    expect(contrast("#ffffff", t["err-solid"]), `${id} white on err-solid`).toBeGreaterThanOrEqual(AA);
    // The warning alert badge uses surface-coloured text on warn.
    expect(contrast(t.surface, t.warn), `${id} surface on warn`).toBeGreaterThanOrEqual(UI);
    const ok = hue(t.ok);
    const err = hue(t.err);
    expect(ok >= 65 && ok <= 160, `${id} ok must be green-ish (hue ${ok.toFixed(0)})`).toBe(true);
    expect(err >= 340 || err <= 20, `${id} err must be red-ish (hue ${err.toFixed(0)})`).toBe(true);
    expect(hue(t["err-solid"]) >= 340 || hue(t["err-solid"]) <= 20, `${id} err-solid red-ish`).toBe(true);
  });

  it.each(variants)("$id: chart series are visible on cards", ({ id, t }) => {
    for (const c of ["chart-1", "chart-2", "chart-3", "chart-4"] as const)
      expect(contrast(t[c], t.surface), `${id} ${c} on surface`).toBeGreaterThanOrEqual(UI);
  });
});

describe("accent swatches", () => {
  it("have unique ids", () => {
    expect(new Set(ACCENTS.map((a) => a.id)).size).toBe(ACCENTS.length);
  });
  const cases = ACCENTS.flatMap((a) => variants.map((v) => ({ id: `${a.id} on ${v.id}`, a: a[v.mode as Mode], t: v.t })));
  it.each(cases)("$id meets WCAG AA", ({ id, a, t }) => {
    expect(contrast(a["accent-fg"], a.accent), `${id} accent-fg on accent`).toBeGreaterThanOrEqual(AA);
    expect(contrast(a.accent, t.surface), `${id} accent on surface`).toBeGreaterThanOrEqual(AA);
    expect(contrast(a.accent, t.bg), `${id} accent on bg`).toBeGreaterThanOrEqual(AA);
  });
});

describe("generated CSS", () => {
  it("web/src/palettes.css is up to date (run: node web/scripts/gen-palettes.ts)", () => {
    const css = readFileSync(new URL("../palettes.css", import.meta.url), "utf8");
    expect(css).toBe(renderPaletteCss());
  });
});
