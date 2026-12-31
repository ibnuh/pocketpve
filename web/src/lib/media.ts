import { useSyncExternalStore } from "react";

/** The `desk:` breakpoint (styles.css): labelled sidebar, tables, dialogs, two-column details. */
export const DESK_QUERY = "(min-width: 1200px)";

/** A mouse or trackpad, which in practice means a real keyboard as well. */
export const FINE_POINTER_QUERY = "(hover: hover) and (pointer: fine)";

/** The `dense:` variant (styles.css): a desktop with a mouse, where controls and rows are smaller. */
export const DENSE_QUERY = `${DESK_QUERY} and ${FINE_POINTER_QUERY}`;

/** Live result of a media query. Use a Tailwind variant when CSS alone can do it; this is for
 *  when the two layouts need different elements. */
export function useMedia(query: string): boolean {
  return useSyncExternalStore(
    (notify) => {
      const m = window.matchMedia(query);
      m.addEventListener("change", notify);
      return () => m.removeEventListener("change", notify);
    },
    () => window.matchMedia(query).matches,
  );
}

export const useDesk = (): boolean => useMedia(DESK_QUERY);
export const useDense = (): boolean => useMedia(DENSE_QUERY);
export const useFinePointer = (): boolean => useMedia(FINE_POINTER_QUERY);

/** For a scroll asked for by script: the stylesheet's reduced-motion rule does not reach it. */
export const scrollMotion = (): ScrollBehavior => (window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth");
