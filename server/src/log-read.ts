// Imported by the web app and its demo too: import nothing from Node here.

/**
 * Opening a log in one answer (routes/log.ts): the server, next to Proxmox, finds the log's end and
 * reads it. The answer is a row of parts, each sent when it is there, the lines on screen first.
 */
import { isRealRow, LOG_CAP, readTail, START_CURSOR, type LogRow, type ReadLogPage, type TailRead } from "./log-tail.ts";

/** Lines that come first when a log is opened: more than a screenful. The task log's blocks of lines
 *  (web/src/components/tasks/log-window.ts) fit in it exactly. */
export const HEAD_LINES = 200;
/** Lines of a task's log in one answer. */
export const TASK_LINES = 20_000;
/** Lines of a service's log shown at first. */
export const SERVICE_TAIL = 200;
/** About what the later parts hold: whoever loses the connection has all parts that arrived. */
export const PART_LINES = 2000;
const PART_CHARS = 1_000_000;

/** Some lines of a log; `from`: how many there are before them. */
export interface LogPart {
  from: number;
  lines: string[];
}
/** The last thing in an answer. `end`: lines up to the last one in it. `more`: the log goes on. */
export interface LogEnd {
  end: number;
  more: boolean;
}
/** null: nothing new, but one more read of Proxmox is done. */
export type LogStream = AsyncGenerator<LogPart | null, LogEnd, void>;

/** The lines from `from` on in parts. `newest`: from the last ones up, cut on borders between blocks. */
export function* logParts(from: number, lines: string[], newest: boolean): Generator<LogPart, void, void> {
  let start = 0;
  let end = lines.length;
  let size = newest ? end - Math.max(0, Math.floor((end - HEAD_LINES) / HEAD_LINES) * HEAD_LINES) : HEAD_LINES;
  while (start < end) {
    const part = newest ? lines.slice(Math.max(start, end - size), end) : lines.slice(start, Math.min(end, start + size));
    if (newest) end -= part.length;
    else start += part.length;
    yield { from: from + (newest ? end : start - part.length), lines: part };
    size = 0;
    for (let chars = 0; size < PART_LINES && chars < PART_CHARS && size < end - start; )
      for (const stop = size + HEAD_LINES; size < stop; size++) chars += lines[newest ? end - 1 - size : start + size]?.length ?? 0;
  }
}

/** Puts an answer together again: `add` takes what is in it, in any order of parts; `lines` has all. */
export function gatherLog(onPart?: (part: LogPart) => void) {
  const parts: LogPart[] = [];
  return {
    add(part: LogPart | null): void {
      if (!part) return;
      parts.push(part);
      onPart?.(part);
    },
    log(): LogPart {
      parts.sort((a, b) => a.from - b.from);
      return { from: parts[0]?.from ?? 0, lines: parts.flatMap((p) => p.lines) };
    },
  };
}

/** Few, large pages: for each one Proxmox goes through the whole log (a service's with a run of journalctl). */
const FIREWALL = { keep: LOG_CAP, first: 2000, page: 2000, maxPages: 11 };
const SERVICE = { keep: SERVICE_TAIL, first: 20_000, page: 20_000, maxPages: 3 };
/** Lines asked for when the answer with more of them is longer than pve.ts takes, one after another. */
const FEWER_LINES = [5000, 1250, 312];

/** What journalctl says of a period without a line counts as one. */
const isLine = (r: LogRow) => isRealRow(r) && r.t !== "-- No entries --";

/** Lines `from` to `to` of a task's log. What was read before a page fails is an answer too: whoever
 *  asked goes on from there, and hears of the failure when nothing comes before it. */
async function* readTask(read: ReadLogPage, from: number, to: number, newest: boolean): LogStream {
  const stop = Math.min(to, from + TASK_LINES);
  const fewer = [...FEWER_LINES];
  let limit = TASK_LINES;
  let at = from;
  let more = true;
  while (more && at < stop) {
    let page;
    try {
      page = await read(at, Math.min(limit, stop - at));
    } catch (e) {
      const next = /too long/.test((e as Error).message) ? fewer.shift() : undefined;
      if (next === undefined) {
        if (at === from) throw e;
        return { end: at, more: true };
      }
      limit = next;
      yield null;
      continue;
    }
    const rows = Array.isArray(page.data) ? (page.data as LogRow[]) : [];
    // An empty log file is one row "no content".
    const lines = at === 0 && rows.length === 1 && rows[0]?.t === "no content" ? [] : rows.map((r) => String(r?.t ?? ""));
    const asked = Math.min(limit, stop - at);
    more = lines.length > 0 && (page.total === undefined ? lines.length >= asked : page.total > at + lines.length);
    // From the end up only when the end is here: of a log that goes on, the last line is not its newest.
    yield* logParts(at, lines, newest && (!more || at + lines.length >= to));
    at += lines.length;
  }
  return { end: at, more };
}

async function* readEnd(read: ReadLogPage, sizes: typeof FIREWALL): LogStream {
  let reads = 0;
  let wake = () => {};
  const tail = readTail(
    async (start, limit) => {
      if (reads++) wake();
      const { data, total } = await read(start, limit);
      return { data: Array.isArray(data) ? (data as LogRow[]).filter(isLine) : data, total };
    },
    START_CURSOR,
    sizes,
  );
  // Heard below, unless nobody takes the answer any more.
  tail.catch(() => {});
  let done: TailRead | null = null;
  while (!done) {
    const next = new Promise<null>((resolve) => (wake = () => resolve(null)));
    done = await Promise.race([tail, next]);
    if (!done) yield null;
  }
  const { fresh, cursor, short } = done;
  yield* logParts(cursor.lastN - fresh.length, fresh.map((r) => r.t), true);
  return { end: cursor.lastN, more: short };
}

/** Reads `segments`, a log's path, with these parameters. */
export type ReadLog = (segments: string[], query: string) => Promise<{ data: unknown; total?: number | undefined }>;

/** How the log at a Proxmox path (already split and checked) is opened; null when it is not one. */
export function logReader(readLog: ReadLog, segments: string[], query: (name: string) => string | null | undefined): (() => LogStream) | null {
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
    const to = Number(query("to") ?? Number.MAX_SAFE_INTEGER);
    if (!Number.isSafeInteger(from) || from < 0 || !Number.isSafeInteger(to) || to <= from) return null;
    return () => readTask(read(), from, to, query("newest") === "1");
  }
  return null;
}
