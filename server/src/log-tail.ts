// Imported by the web app too: keep it free of imports.

/**
 * Reading a log that Proxmox pages by line number (`start`, `limit`), from its end: a firewall log
 * and `nodes/<node>/syslog`. For every page Proxmox reads the whole log to count its lines.
 */

export interface LogRow {
  n: number;
  t: string;
}

export const isRealRow = (r: LogRow): boolean => typeof r?.t === "string" && typeof r.n === "number" && r.t !== "no content";

export interface TailCursor {
  /** Last `n` received (the next request starts there, overlapping one line). */
  lastN: number;
  /** Text of that line, to notice a rotated (replaced) log file. */
  lastText: string | undefined;
}

export const START_CURSOR: TailCursor = { lastN: 0, lastText: undefined };

/** `start` of the next poll: one line before the end, so the overlap proves the file is the same. */
export const pollStart = (c: TailCursor): number => Math.max(0, c.lastN - 1);

/** Result of a poll that started at `pollStart(c)`: the new lines, the next cursor, or
 *  `reset` when the overlap line is gone or changed (log rotated: read from the start again). */
export function advanceTail(c: TailCursor, rows: readonly LogRow[]): { reset: true } | { reset: false; fresh: LogRow[]; cursor: TailCursor } {
  const real = rows.filter(isRealRow);
  if (c.lastN > 0) {
    const first = real[0];
    if (!first || first.n !== c.lastN || first.t !== c.lastText) return { reset: true };
    real.shift();
  }
  const last = real[real.length - 1];
  return { reset: false, fresh: real, cursor: last ? { lastN: last.n, lastText: last.t } : c };
}

/** Lines of a firewall log kept on screen. */
export const LOG_CAP = 1500;

export interface TailSizes {
  /** Lines wanted: the last ones. */
  keep: number;
  /** The first read: all of most logs, or what a follow poll finds. */
  first: number;
  /** More than `keep`, so lines logged between two reads still fit in the last one. */
  page: number;
  maxPages: number;
}
/** Without a `total` to skip by, about 20,000 lines are read. */
const FIREWALL: TailSizes = { keep: LOG_CAP, first: 500, page: 2000, maxPages: 11 };

export type ReadLogPage = (start: number, limit: number) => Promise<{ data: unknown; total: number | undefined }>;

export interface TailRead {
  /** The lines after the cursor, or the end of the log with `replace`. At most `keep`. */
  fresh: LogRow[];
  cursor: TailCursor;
  /** `fresh` does not continue the lines read before: it replaces them. */
  replace: boolean;
  /** Stopped before the end of the log: newer lines exist. */
  short: boolean;
}

/** Reads from the cursor to the end of the log. When `total` says that more than `keep` lines
 *  are left it skips to the last ones, otherwise it pages through them. */
export async function readTail(read: ReadLogPage, from: TailCursor, { keep, first, page, maxPages }: TailSizes = FIREWALL): Promise<TailRead> {
  let cursor = from;
  let replace = from.lastN === 0;
  let fresh: LogRow[] = [];
  let start = pollStart(cursor);
  let limit = first;
  let skipped = false;
  let restarted = false;
  let short = false;
  for (let pages = 1; ; pages++) {
    const { data, total } = await read(start, limit);
    const rows = Array.isArray(data) ? (data as LogRow[]) : [];
    const step = advanceTail(cursor, rows);
    const full = rows.length >= limit;
    limit = page;
    // Rotated: start over from line 0. After a skip there is no line to compare, but the new
    // log ends before the place skipped to; that start does not skip again.
    const pastEnd = rows.length === 0 && start > 0 && cursor.lastN === 0;
    if (pastEnd || (step.reset && !restarted)) {
      restarted = replace = true;
      cursor = START_CURSOR;
      fresh = [];
      start = 0;
      pages = 0;
      continue;
    }
    if (step.reset) {
      short = true;
      break;
    }
    cursor = step.cursor;
    fresh = [...fresh, ...step.fresh].slice(-keep);
    short = full && pages >= maxPages;
    if (!full || short) break;
    if (!skipped && total !== undefined && total - keep > cursor.lastN) {
      skipped = replace = true;
      cursor = START_CURSOR;
      fresh = [];
      start = total - keep;
    } else {
      start = pollStart(cursor);
    }
  }
  return { fresh, cursor, replace, short };
}
