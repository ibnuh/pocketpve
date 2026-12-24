import type { TermPrefs } from "./term-prefs.ts";

/** The size (columns and rows) a terminal had in the same space with the same text settings.
 *  It goes along with the request for the connection, so the session starts at its right size a
 *  round trip earlier than when the terminal has to be laid out first. A wrong guess is harmless:
 *  the real size follows, as for any resize. */
export interface TermSize {
  cols: number;
  rows: number;
}

const KEY = "pp-term-size";

/** Everything the number of cells depends on. */
export const sizeKey = (width: number, height: number, p: Pick<TermPrefs, "font" | "fontSize" | "lineHeight" | "letterSpacing" | "gpu">): string =>
  [width, height, window.devicePixelRatio, p.font, p.fontSize, p.lineHeight, p.letterSpacing, p.gpu].join("|");

export function lastSize(key: string): TermSize | undefined {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "null") as { key?: unknown; cols?: unknown; rows?: unknown } | null;
    if (v?.key === key && Number.isInteger(v.cols) && Number.isInteger(v.rows)) return { cols: v.cols as number, rows: v.rows as number };
  } catch {
    // blocked or damaged: the size follows once it is known
  }
  return undefined;
}

export function rememberSize(key: string, { cols, rows }: TermSize): void {
  try {
    localStorage.setItem(KEY, JSON.stringify({ key, cols, rows }));
  } catch {
    // storage blocked: only a round trip is lost
  }
}
