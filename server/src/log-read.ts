// Imported by the web app and its demo too: import nothing from Node here.

/**
 * Opening a log in one answer (routes/log.ts): the server, next to Proxmox, finds the log's end and
 * reads it, and the phone gets the lines it shows first at the front of a single answer.
 */
import { isRealRow, LOG_CAP, readTail, START_CURSOR, type LogRow, type ReadLogPage } from "./log-tail.ts";

/** Lines that come first when a log is opened: more than a screenful. The task log's blocks of lines
 *  (web/src/components/tasks/LogChunk.tsx) have this size too. */
export const HEAD_LINES = 200;
/** Lines of a task's log in one answer. */
export const TASK_LINES = 20_000;
/** Lines of a service's log shown at first. */
export const SERVICE_TAIL = 200;

/** Some lines of a log; `from`: how many there are before them. */
export interface LogPart {
  from: number;
  lines: string[];
}
/** `end`: lines up to the last one in this answer. `more`: the log has newer ones. */
export interface LogHead extends LogPart {
  end: number;
  more: boolean;
}
/** What is on screen first, then the other lines. The app shows the first part when it is there. */
export type LogAnswer = [LogHead, ...LogPart[]];

/** The answer for lines `from` on. `newest`: the last ones come first, on a border between blocks. */
export function logAnswer(from: number, lines: string[], { newest, more }: { newest: boolean; more: boolean }): LogAnswer {
  const end = from + lines.length;
  const cut = newest ? Math.max(0, Math.floor((lines.length - HEAD_LINES) / HEAD_LINES) * HEAD_LINES) : Math.min(lines.length, HEAD_LINES);
  const before: LogPart = { from, lines: lines.slice(0, cut) };
  const after: LogPart = { from: from + cut, lines: lines.slice(cut) };
  const [head, rest] = newest ? [after, before] : [before, after];
  return rest.lines.length ? [{ ...head, end, more }, rest] : [{ ...head, end, more }];
}

/** All lines of an answer, in order. */
export function answerLines([head, ...rest]: LogAnswer): LogPart {
  const parts = [head, ...rest].sort((a, b) => a.from - b.from);
  return { from: parts[0]!.from, lines: parts.length === 1 ? head.lines : parts.flatMap((p) => p.lines) };
}

/** Few, large pages: for each one Proxmox goes through the whole log (a service's with a run of journalctl). */
const FIREWALL = { keep: LOG_CAP, first: 2000, page: 2000, maxPages: 11 };
const SERVICE = { keep: SERVICE_TAIL, first: 20_000, page: 20_000, maxPages: 3 };
/** Lines asked for at a time when the answer with all of them is longer than pve.ts takes. */
const LONG_LINES = 5000;

/** What journalctl says of a period without a line counts as one. */
const isLine = (r: LogRow) => isRealRow(r) && r.t !== "-- No entries --";

async function readTask(read: ReadLogPage, from: number, newest: boolean): Promise<LogAnswer> {
  const lines: string[] = [];
  let limit = TASK_LINES;
  let more = true;
  while (more && lines.length < TASK_LINES) {
    let page;
    try {
      page = await read(from + lines.length, limit);
    } catch (e) {
      if (limit === LONG_LINES || !/too long/.test((e as Error).message)) throw e;
      limit = LONG_LINES;
      continue;
    }
    const rows = Array.isArray(page.data) ? (page.data as LogRow[]) : [];
    // An empty log file is one row "no content".
    const empty = from + lines.length === 0 && rows.length === 1 && rows[0]?.t === "no content";
    if (!empty) for (const r of rows) lines.push(String(r?.t ?? ""));
    more = page.total === undefined ? rows.length >= limit : page.total > from + lines.length && rows.length > 0;
  }
  // Of a log that goes on, the last line here is not its newest.
  return logAnswer(from, lines, { newest: newest && !more, more });
}

async function readEnd(read: ReadLogPage, sizes: typeof FIREWALL): Promise<LogAnswer> {
  const { fresh, cursor, short } = await readTail(
    async (start, limit) => {
      const { data, total } = await read(start, limit);
      return { data: Array.isArray(data) ? (data as LogRow[]).filter(isLine) : data, total };
    },
    START_CURSOR,
    sizes,
  );
  return logAnswer(cursor.lastN - fresh.length, fresh.map((r) => r.t), { newest: true, more: short });
}

/** Reads `segments`, a log's path, with these parameters. */
export type ReadLog = (segments: string[], query: string) => Promise<{ data: unknown; total?: number | undefined }>;

/** How the log at a Proxmox path (already split and checked) is opened; null when it is not one. */
export function logReader(readLog: ReadLog, segments: string[], query: (name: string) => string | null | undefined): (() => Promise<LogAnswer>) | null {
  const [nodes, , ...rest] = segments;
  if (nodes !== "nodes") return null;
  const read = (params = ""): ReadLogPage => async (start, limit) => {
    const { data, total } = await readLog(segments, `${params}start=${start}&limit=${limit}`);
    return { data, total };
  };
  const leaf = rest.join("/");
  if (/^((qemu|lxc)\/[1-9]\d{2,8}\/)?firewall\/log$/.test(leaf)) return () => readEnd(read(), FIREWALL);
  if (leaf === "syslog") {
    const service = query("service") ?? "";
    const since = query("since") ?? "";
    if (!/^[\w@.:\\-]{1,128}$/.test(service) || !/^\d{4}-\d{2}-\d{2}$/.test(since)) return null;
    return () => readEnd(read(`service=${encodeURIComponent(service)}&since=${since}&`), SERVICE);
  }
  if (rest.length === 3 && rest[0] === "tasks" && rest[1]!.startsWith("UPID:") && rest[2] === "log") {
    const from = Number(query("from") ?? 0);
    if (!Number.isSafeInteger(from) || from < 0) return null;
    return () => readTask(read(), from, query("newest") === "1");
  }
  return null;
}
