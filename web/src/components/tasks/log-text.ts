/** What the log viewer reads out of a line, and how it words what was taken from a log. */
import type { TaskLog } from "../../lib/task-queries.ts";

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

/** What the lines of a log are, as far as they are there. */
export interface LogStats {
  lines: TaskLog["lines"];
  /** Lines looked at, but for those in `gap`. */
  seen: number;
  gap: TaskLog["gap"];
  levels: LineLevel[];
  errorIndices: number[];
  problemIndices: number[];
}
export const newStats = (lines: TaskLog["lines"]): LogStats => ({ lines, seen: 0, gap: undefined, levels: [], errorIndices: [], problemIndices: [] });

/** Adds `found`, which is one run of lines, to a list in order. */
function insert(list: number[], found: number[]): void {
  if (!found.length) return;
  let at = list.length;
  if (list[at - 1]! > found[0]!) at = list.findIndex((i) => i > found[0]!);
  const after = list.splice(at);
  for (const i of found) list.push(i);
  for (const i of after) list.push(i);
}

/** Looks at the lines that arrived since the last time: new ones at the end, and either end of the
 *  gap. Each line once, however many parts the log comes in. False: this is not the log it was. */
export function classify(s: LogStats, count: number, gap: TaskLog["gap"]): boolean {
  const was = s.gap;
  if (count < s.seen || (gap && (was ? gap.from < was.from || gap.to > was.to : gap.from < s.seen))) return false;
  const look = (from: number, to: number) => {
    const errors: number[] = [];
    const problems: number[] = [];
    for (let i = from; i < to; i++) {
      const level = lineLevel(s.lines[i] ?? "");
      s.levels[i] = level;
      if (level === "error") errors.push(i);
      if (level) problems.push(i);
    }
    insert(s.errorIndices, errors);
    insert(s.problemIndices, problems);
  };
  if (was) {
    look(was.from, gap ? gap.from : was.to);
    if (gap) look(gap.to, was.to);
    look(s.seen, count);
  } else {
    look(s.seen, gap ? gap.from : count);
    if (gap) look(gap.to, count);
  }
  s.seen = count;
  s.gap = gap;
  return true;
}
