/** WCAG 2 colour maths for the palette tests (DOM-free). */

export interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

/** Parses #rgb, #rrggbb and rgb()/rgba() with comma separated channels. */
export function parseColor(input: string): Rgba {
  const s = input.trim().toLowerCase();
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.exec(s);
  if (hex) {
    const h = hex[1]!.length === 3 ? [...hex[1]!].map((c) => c + c).join("") : hex[1]!;
    return { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16), a: 1 };
  }
  const fn = /^rgba?\(([^)]+)\)$/.exec(s);
  if (fn) {
    const [r, g, b, a = 1] = fn[1]!.split(",").map((p) => Number(p.trim()));
    if ([r, g, b, a].every((n) => Number.isFinite(n))) return { r: r!, g: g!, b: b!, a };
  }
  throw new Error(`unsupported colour: ${input}`);
}

/** Paints `top` (possibly translucent) over an opaque `bottom`. */
export function over(top: Rgba, bottom: Rgba): Rgba {
  const mix = (t: number, b: number) => t * top.a + b * (1 - top.a);
  return { r: mix(top.r, bottom.r), g: mix(top.g, bottom.g), b: mix(top.b, bottom.b), a: 1 };
}

export function luminance({ r, g, b }: Rgba): number {
  const lin = (c: number) => {
    const v = c / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

/** Contrast ratio of `fg` on `bg` (1..21). A translucent fg is composited over bg first. */
export function contrast(fg: string, bg: string): number {
  const b = parseColor(bg);
  if (b.a !== 1) throw new Error(`background must be opaque: ${bg}`);
  const f = over(parseColor(fg), b);
  const [hi, lo] = [luminance(f), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/** Hue in degrees (0..360) of an opaque colour. */
export function hue(color: string): number {
  const { r, g, b } = parseColor(color);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  if (max === min) return 0;
  const d = max - min;
  let h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  h *= 60;
  return h < 0 ? h + 360 : h;
}

/** Hex of `color` (with an optional extra opacity 0..1) painted over the opaque `base`. */
export function flatten(color: string, base: string, opacity = 1): string {
  const c = parseColor(color);
  const m = over({ ...c, a: c.a * opacity }, parseColor(base));
  const h = (n: number) => Math.round(n).toString(16).padStart(2, "0");
  return `#${h(m.r)}${h(m.g)}${h(m.b)}`;
}
