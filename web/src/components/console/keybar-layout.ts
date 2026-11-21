/** Key bar layouts: where the fixed keys sit and which of the user's keys fill the scrolling
 *  strip(s). The user's ordered key list (keybar-config.ts) fills the strips of every layout;
 *  keys a layout already shows in a fixed spot are left out of its strips. Pure, unit tested. */
import type { SpecialKey } from "./keys.ts";

export const KEY_LAYOUTS = ["classic", "laptop", "compact", "split", "pad"] as const;
export type KeyLayout = (typeof KEY_LAYOUTS)[number];
export const DEFAULT_KEY_LAYOUT: KeyLayout = "classic";

export const LAYOUT_INFO: Record<KeyLayout, { name: string; description: string }> = {
  classic: { name: "Classic", description: "Your first 8 keys on top, the rest scroll below" },
  laptop: { name: "Laptop", description: "Modifiers left, arrows as an inverted T" },
  compact: { name: "Compact", description: "One row, half-height ↑ ↓" },
  split: { name: "Split", description: "Modifiers and arrows on top, your keys below" },
  pad: { name: "Pad", description: "Swipe pad for the arrows" },
};

/** Keys of the classic layout's top row (they share the width, no scrolling). */
export const CLASSIC_FIRST_ROW = 8;

/** Fixed modifier-side keys and arrows of every layout except classic. */
export const MOD_KEY_IDS = ["esc", "tab", "shift", "ctrl", "alt"] as const;
export const ARROW_KEY_IDS = ["left", "up", "down", "right"] as const;

/** Ids a layout shows in fixed spots (never in its strips). */
export function fixedKeyIds(layout: KeyLayout): readonly string[] {
  return layout === "classic" ? [] : [...MOD_KEY_IDS, ...ARROW_KEY_IDS];
}

/** The layout actually drawn. With very little height (landscape, `compact` mode) the
 *  two-row layouts (laptop, split, pad) fall back to the one-row compact layout:
 *  modifiers left, the strip, the ← ↑↓ → T right. Classic keeps its own one-row form. */
export function effectiveLayout(layout: KeyLayout, compact: boolean): KeyLayout {
  if (compact && (layout === "laptop" || layout === "split" || layout === "pad")) return "compact";
  return layout;
}

/** First half (rounded up) and second half, order kept. */
export function splitInHalf<T>(list: readonly T[]): [T[], T[]] {
  const n = Math.ceil(list.length / 2);
  return [list.slice(0, n), list.slice(n)];
}

export type BarPlan<T> =
  /** `top` share the width of the first row (empty in compact mode); `strip` scrolls. */
  | { layout: "classic"; top: T[]; strip: T[] }
  /** Two strips (first half of the keys on row 1, second half on row 2). */
  | { layout: "laptop"; strip1: T[]; strip2: T[] }
  | { layout: "pad"; strip1: T[]; strip2: T[] }
  | { layout: "compact"; strip: T[] }
  | { layout: "split"; strip: T[] };

/** Which of the user's keys go where for `layout` (after the compact fallback). */
export function planBar<T extends { id: string }>(layout: KeyLayout, keys: readonly T[], compact: boolean): BarPlan<T> {
  const eff = effectiveLayout(layout, compact);
  if (eff === "classic") {
    return compact ? { layout: eff, top: [], strip: [...keys] } : { layout: eff, top: keys.slice(0, CLASSIC_FIRST_ROW), strip: keys.slice(CLASSIC_FIRST_ROW) };
  }
  const fixed = new Set(fixedKeyIds(eff));
  const rest = keys.filter((k) => !fixed.has(k.id));
  if (eff === "laptop" || eff === "pad") {
    const [strip1, strip2] = splitInHalf(rest);
    return eff === "laptop" ? { layout: eff, strip1, strip2 } : { layout: eff, strip1, strip2 };
  }
  return eff === "split" ? { layout: eff, strip: rest } : { layout: eff, strip: rest };
}

// --- swipe pad ------------------------------------------------------------------------------

export type ArrowKey = Extract<SpecialKey, "ArrowUp" | "ArrowDown" | "ArrowLeft" | "ArrowRight">;

/** A touch further than this from the centre (share of the radius) is "near an edge". */
export const PAD_EDGE = 0.4;
/** Travel (px) before a drag counts as a direction. */
export const PAD_DRAG_THRESHOLD = 12;

/** Dominant direction of a vector (screen coordinates: +y is down); ties go horizontal. */
export function dominantArrow(dx: number, dy: number): ArrowKey {
  if (Math.abs(dx) >= Math.abs(dy)) return dx < 0 ? "ArrowLeft" : "ArrowRight";
  return dy < 0 ? "ArrowUp" : "ArrowDown";
}

/** Arrow for a touch at (dx, dy) from the centre of a pad of `radius`: none in the middle. */
export function padTapArrow(dx: number, dy: number, radius: number): ArrowKey | undefined {
  if (Math.hypot(dx, dy) < radius * PAD_EDGE) return undefined;
  return dominantArrow(dx, dy);
}

/** Arrow for a drag of (dx, dy) from where the finger went down: none below the threshold. */
export function padDragArrow(dx: number, dy: number, threshold = PAD_DRAG_THRESHOLD): ArrowKey | undefined {
  if (Math.hypot(dx, dy) < threshold) return undefined;
  return dominantArrow(dx, dy);
}

export const PAD_REPEAT_SLOW = 160;
export const PAD_REPEAT_FAST = 40;

/** Auto-repeat interval (ms) for a drag of `distance` px: slow at the threshold, faster the
 *  further the finger goes, reaching the fastest rate 48 px past the threshold. */
export function padRepeatInterval(distance: number, threshold = PAD_DRAG_THRESHOLD): number {
  const t = Math.min(1, Math.max(0, (distance - threshold) / 48));
  return Math.round(PAD_REPEAT_SLOW - t * (PAD_REPEAT_SLOW - PAD_REPEAT_FAST));
}
