import { useQuery } from "@tanstack/react-query";
import type { QueryFunctionContext } from "@tanstack/react-query";
import { useMemo } from "react";
import { pve, pvePath } from "./api.ts";
import { contrast } from "./contrast.ts";

/** Tag colours the way the Proxmox web UI draws them (proxmox-widget-toolkit `stringToRGB`,
 *  `getTextContrastClass`; pve-manager `parseTagOverrides`), so a tag looks the same here as
 *  in the PVE GUI. `datacenter.cfg` `tag-style: color-map=…` overrides the hashed colour. */

export type Rgb = [number, number, number];
export interface TagColor {
  bg: string;
  fg: string;
}
export interface TagStyle {
  /** tag -> [bg] or [bg, fg] */
  colors: Map<string, { bg: Rgb; fg?: Rgb }>;
  /** `ordering=config` keeps the config order; PVE's default is alphabetical. */
  sort: boolean;
  /** Not read yet: tags stay grey rather than change colour a moment later. */
  pending?: true;
}

/** PVE's hash: a 32-bit `djb2`-style sum over `tag + "prox"`, each byte blended 70% over white. */
export function stringToRgb(tag: string): Rgb {
  let hash = 0;
  const s = `${tag}prox`;
  for (let i = 0; i < s.length; i++) {
    hash = s.charCodeAt(i) + ((hash << 5) - hash);
    hash = hash & hash;
  }
  const alpha = 0.7;
  const bg = 255;
  return [
    (hash & 255) * alpha + bg * (1 - alpha),
    ((hash >> 8) & 255) * alpha + bg * (1 - alpha),
    ((hash >> 16) & 255) * alpha + bg * (1 - alpha),
  ];
}

/** Simplified SAPC (as in PVE): whether white or black text reads better on `rgb`. */
export function textContrast(rgb: Rgb): "light" | "dark" {
  const blkThrs = 0.022;
  const blkClmp = 1.414;
  const r = (rgb[0] / 255) ** 2.4;
  const g = (rgb[1] / 255) ** 2.4;
  const b = (rgb[2] / 255) ** 2.4;
  let bg = r * 0.2126729 + g * 0.7151522 + b * 0.072175;
  bg = bg > blkThrs ? bg : bg + (blkThrs - bg) ** blkClmp;
  const contrastLight = bg ** 0.65 - 1;
  const contrastDark = bg ** 0.56 - 0.046134502;
  return Math.abs(contrastLight) >= Math.abs(contrastDark) ? "light" : "dark";
}

const HEX6 = /^[0-9a-f]{6}$/i;
const hexToRgb = (h: string): Rgb => [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];

/** `color-map` is `tag:BGHEX[:FGHEX];…`. Malformed entries are skipped, not fatal. */
export function parseColorMap(map: string | undefined): TagStyle["colors"] {
  const out: TagStyle["colors"] = new Map();
  for (const entry of (map ?? "").split(";")) {
    const [tag, bg, fg] = entry.split(":");
    if (!tag || !bg || !HEX6.test(bg)) continue;
    out.set(tag, { bg: hexToRgb(bg), fg: fg && HEX6.test(fg) ? hexToRgb(fg) : undefined });
  }
  return out;
}

/** `tag-style` arrives either as PVE's property string or (newer API) an object. */
export function parseTagStyle(raw: unknown): TagStyle {
  let o: Record<string, unknown> = {};
  if (typeof raw === "string") {
    for (const part of raw.split(",")) {
      const i = part.indexOf("=");
      if (i > 0) o[part.slice(0, i).trim()] = part.slice(i + 1).trim();
    }
  } else if (raw && typeof raw === "object") o = raw as Record<string, unknown>;
  const map = typeof o["color-map"] === "string" ? o["color-map"] : undefined;
  return { colors: parseColorMap(map), sort: o.ordering !== "config" };
}

const css = (c: Rgb) => `rgb(${Math.round(c[0])} ${Math.round(c[1])} ${Math.round(c[2])})`;

export function tagColor(tag: string, style?: TagStyle): TagColor {
  const o = style?.colors.get(tag);
  const bg = o?.bg ?? stringToRgb(tag);
  if (o?.fg) return { bg: css(bg), fg: css(o.fg) };
  // PVE's light/dark classes are plain white / black text. Where its pick is too faint to read
  // at this size (under WCAG's 4.5:1, white on a mid green), the other one is used.
  const [pick, other] = textContrast(bg) === "light" ? ["#fff", "#000"] : ["#000", "#fff"];
  return { bg: css(bg), fg: contrast(pick, css(bg).replaceAll(" ", ",")) < 4.5 ? other : pick };
}

export const DEFAULT_TAG_STYLE: TagStyle = { colors: new Map(), sort: true };
const PENDING_TAG_STYLE: TagStyle = { ...DEFAULT_TAG_STYLE, pending: true };

export const tagStyleQuery = {
  queryKey: ["pve", "cluster", "options"],
  queryFn: ({ signal }: QueryFunctionContext) => pve.get<Record<string, unknown>>(pvePath("cluster", "options"), undefined, signal),
  retry: false as const,
};

/** The active host's `tag-style` (cluster options). Read once per session; falls back to PVE
 *  defaults when the call fails or the token may not read cluster options. */
export function useTagStyle(): TagStyle {
  const { data, isPending } = useQuery({ ...tagStyleQuery, staleTime: 10 * 60_000 });
  return useMemo(() => (data ? parseTagStyle(data["tag-style"]) : isPending ? PENDING_TAG_STYLE : DEFAULT_TAG_STYLE), [data, isPending]);
}

/** PVE draws tags alphabetically unless `ordering=config`. */
export function orderTags(tags: string[], style: TagStyle): string[] {
  return style.sort ? [...tags].sort((a, b) => a.localeCompare(b)) : tags;
}
