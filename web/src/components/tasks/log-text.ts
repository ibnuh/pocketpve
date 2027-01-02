/** What the log viewer reads out of a line, and how it words what was taken from a log. */

export type LineLevel = "error" | "warn" | undefined;

const ERROR_RE = /\b(?:error|errors|failed|failure|fatal|abort(?:ed|ing)?|cannot|can't|unable to|no such|denied|timed? ?out|panic)\b/i;
const WARN_RE = /\bwarn(?:ing|ings)?\b/i;
const NOT_ERROR_RE = /\b(?:0 errors|no errors|errors: 0|without errors)\b/i;

/** Heuristic: does this log line look like a problem? (PVE logs are plain text.) */
export function lineLevel(text: string): LineLevel {
  if (text.length > 2000) text = text.slice(0, 2000);
  if (WARN_RE.test(text)) return "warn";
  if (ERROR_RE.test(text) && !NOT_ERROR_RE.test(text)) return "error";
  return undefined;
}

/** The log as copied text. Without control characters (but newline and tab): a guest or a
 *  script can put them in a line, and pasted into a terminal they act as keys. */
export function copyableText(lines: readonly (string | undefined)[]): string {
  return lines.join("\n").replace(/(?![\n\t])\p{Cc}/gu, "");
}

/** What the toast says after a copy or a download. A capped log is only its start, and the
 *  part that says why a task failed is at the end. */
export function takenText(verb: "Copied" | "Downloaded", count: number, capped: boolean): string {
  return `${verb} ${capped ? "the first " : ""}${count.toLocaleString("en-US")} ${count === 1 ? "line" : "lines"}${capped ? ", not the whole log" : ""}`;
}
