import { useMemo } from "react";
import { useColorKey } from "../../lib/theme.ts";
import { readAppColors, schemeColors } from "./term-schemes.ts";
import type { SchemeId, TermColors } from "./term-schemes.ts";

/** Colours of a scheme. "Match app theme" reads the active palette's tokens (--bg, --fg,
 *  --accent) from the computed style, so it follows every app palette, accent and mode. */
export function useSchemeColors(id: SchemeId): TermColors {
  const colorKey = useColorKey();
  // `colorKey` is a deliberate dep: it means "the app colours changed, re-read them".
  return useMemo(() => schemeColors(id, id === "app" ? readAppColors() : undefined), [id, colorKey]);
}
