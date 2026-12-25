/** Proxmox firewall log (`GET nodes/<n>/firewall/log`, `.../<type>/<vmid>/firewall/log`).
 *
 *  Each line is `VMID LOGID CHAIN TIMESTAMP POLICY: PACKET_DETAILS` (PVE admin guide,
 *  "Logging of firewall rules"); VMID is 0 for the host, and the packet details are the
 *  kernel's netfilter LOG fields (`IN= OUT= SRC= DST= ... PROTO=TCP SPT= DPT= ...`).
 *  The logger also writes its own lines: `0 5 - 20/Nov/2026:07:38:18 +0800 starting pvefw logger`.
 *  An empty guest log answers one row `{ n: 1, t: "no content" }`. */

export interface FwLogRow {
  n: number;
  t: string;
}

export type FwDirection = "in" | "out" | "forward";

export interface FwLogLine {
  n: number;
  raw: string;
  vmid: number | undefined;
  /** syslog level of the rule's log setting (0 emerg .. 7 debug). */
  level: number | undefined;
  chain: string | undefined;
  /** Epoch ms, or undefined when the timestamp does not parse. */
  time: number | undefined;
  /** "ACCEPT", "DROP", "REJECT" (or another word), undefined for logger messages. */
  action: string | undefined;
  /** The chain's default policy decided, not a rule. */
  policy: boolean;
  direction: FwDirection | undefined;
  proto: string | undefined;
  src: string | undefined;
  dst: string | undefined;
  spt: number | undefined;
  dpt: number | undefined;
  /** ICMP TYPE= value. */
  icmpType: number | undefined;
  inIf: string | undefined;
  outIf: string | undefined;
  /** Text after the timestamp for lines that are not packets ("starting pvefw logger"). */
  message: string | undefined;
}

const MONTHS: Record<string, number> = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };

/** "20/Nov/2026:10:01:30 +0800" -> epoch ms. */
export function parseFwTime(date: string, zone: string): number | undefined {
  const m = /^(\d{1,2})\/([A-Z][a-z]{2})\/(\d{4}):(\d{2}):(\d{2}):(\d{2})$/.exec(date);
  const z = /^([+-])(\d{2})(\d{2})$/.exec(zone);
  if (!m || !z) return undefined;
  const mon = MONTHS[m[2]!];
  if (mon === undefined) return undefined;
  const utc = Date.UTC(Number(m[3]), mon, Number(m[1]), Number(m[4]), Number(m[5]), Number(m[6]));
  const offset = (Number(z[2]) * 60 + Number(z[3])) * 60_000 * (z[1] === "-" ? -1 : 1);
  return utc - offset;
}

/** Direction from the chain name: `tap101i0-IN`, `veth9000i0-OUT`, `PVEFW-HOST-IN`, `PVEFW-FORWARD`. */
export function chainDirection(chain: string | undefined): FwDirection | undefined {
  if (!chain) return undefined;
  const c = chain.toUpperCase();
  if (c.endsWith("-IN")) return "in";
  if (c.endsWith("-OUT")) return "out";
  if (c.includes("FORWARD") || c.endsWith("-FWD")) return "forward";
  return undefined;
}

const num = (v: string | undefined): number | undefined => {
  if (v === undefined || !/^\d+$/.test(v)) return undefined;
  return Number(v);
};

const HEAD = /^(\d+) (\d+|-) (\S+) (\d{1,2}\/[A-Z][a-z]{2}\/\d{4}:\d{2}:\d{2}:\d{2}) ([+-]\d{4}) (.*)$/;
const VERDICT = /^(policy )?([A-Z][A-Z-]*): ?(.*)$/;

/** One log row as fields. Lines that do not follow the format keep only `raw`/`message`. */
export function parseFwLogLine(row: FwLogRow): FwLogLine {
  const line: FwLogLine = {
    n: row.n,
    raw: row.t,
    vmid: undefined,
    level: undefined,
    chain: undefined,
    time: undefined,
    action: undefined,
    policy: false,
    direction: undefined,
    proto: undefined,
    src: undefined,
    dst: undefined,
    spt: undefined,
    dpt: undefined,
    icmpType: undefined,
    inIf: undefined,
    outIf: undefined,
    message: undefined,
  };
  const h = HEAD.exec(row.t);
  if (!h) {
    line.message = row.t;
    return line;
  }
  line.vmid = Number(h[1]);
  line.level = num(h[2]);
  line.chain = h[3] === "-" ? undefined : h[3];
  line.time = parseFwTime(h[4]!, h[5]!);
  line.direction = chainDirection(line.chain);
  const rest = h[6] ?? "";
  const v = VERDICT.exec(rest);
  // A verdict is followed by packet fields; "received terminate request (signal)" is not one.
  if (!v || !/(^|\s)(IN|SRC|PROTO)=/.test(v[3] ?? "")) {
    line.message = rest;
    return line;
  }
  line.policy = !!v[1];
  line.action = v[2];
  const kv = new Map<string, string>();
  for (const tok of (v[3] ?? "").split(/\s+/)) {
    const eq = tok.indexOf("=");
    if (eq > 0 && !kv.has(tok.slice(0, eq))) kv.set(tok.slice(0, eq), tok.slice(eq + 1));
  }
  const get = (k: string) => {
    const x = kv.get(k);
    return x === undefined || x === "" ? undefined : x;
  };
  line.src = get("SRC");
  line.dst = get("DST");
  line.proto = get("PROTO")?.toLowerCase();
  line.spt = num(get("SPT"));
  line.dpt = num(get("DPT"));
  if (line.proto === "icmp" || line.proto === "icmpv6") line.icmpType = num(get("TYPE"));
  line.inIf = get("IN");
  line.outIf = get("OUT");
  return line;
}

/** Rows as lines, without the "no content" placeholder. */
export function parseFwLog(rows: readonly FwLogRow[] | undefined): FwLogLine[] {
  return (rows ?? []).filter(isRealRow).map(parseFwLogLine);
}

export const isRealRow = (r: FwLogRow): boolean => typeof r?.t === "string" && typeof r.n === "number" && r.t !== "no content";

export interface FwLogFilter {
  /** "all", "blocked" (DROP and REJECT) or one action. */
  action: "all" | "blocked" | "ACCEPT" | "DROP" | "REJECT";
  direction: "all" | FwDirection;
  /** Words that must all appear (in IPs, ports, protocol, chain or the raw line). */
  q: string;
  /** Hide the logger's own lines (start/stop). */
  packetsOnly: boolean;
}

/** Live tail while the reader is down in older lines: lines newer than `heldAt` (the
 *  newest line number on screen when they left the top) are held back, so nothing is
 *  inserted above what they are reading. `newestFirst` is ordered by descending `n`;
 *  returns the lines to show and how many newer ones wait. Without a hold, or with
 *  nothing older to protect (a filter only matches new lines), everything shows. */
export function holdNewer<T extends { n: number }>(newestFirst: T[], heldAt: number | undefined): { lines: T[]; pending: number } {
  if (heldAt === undefined) return { lines: newestFirst, pending: 0 };
  let i = 0;
  while (i < newestFirst.length && newestFirst[i]!.n > heldAt) i++;
  return i === 0 || i === newestFirst.length ? { lines: newestFirst, pending: 0 } : { lines: newestFirst.slice(i), pending: i };
}

export const DEFAULT_FILTER: FwLogFilter = { action: "all", direction: "all", q: "", packetsOnly: true };

export function matchesFilter(l: FwLogLine, f: FwLogFilter): boolean {
  const packet = l.action !== undefined;
  if (f.packetsOnly && !packet) return false;
  if (f.action !== "all") {
    if (!packet) return false;
    const a = l.action!.toUpperCase();
    if (f.action === "blocked" ? a !== "DROP" && a !== "REJECT" : a !== f.action) return false;
  }
  if (f.direction !== "all" && l.direction !== f.direction) return false;
  const terms = f.q.toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length) {
    const hay = [l.raw, l.src, l.dst, l.proto, l.spt, l.dpt, l.chain, l.vmid].filter((x) => x !== undefined).join(" ").toLowerCase();
    if (!terms.every((t) => hay.includes(t))) return false;
  }
  return true;
}

/** "tcp 22", "udp 53", "icmp type 8", or just the protocol. */
export function describePacket(l: Pick<FwLogLine, "proto" | "dpt" | "icmpType">): string {
  if (!l.proto) return "packet";
  if (l.dpt !== undefined) return `${l.proto} ${l.dpt}`;
  if (l.icmpType !== undefined) return `${l.proto} type ${l.icmpType}`;
  return l.proto;
}

/** The address a "block" action would take from this line: the source of an incoming
 *  packet. Undefined for outgoing traffic (the source is the guest itself). */
export function blockableSource(l: Pick<FwLogLine, "src" | "direction" | "action">): string | undefined {
  if (!l.src || !l.action) return undefined;
  if (l.direction === "out") return undefined;
  return l.src;
}

// --- paging ---------------------------------------------------------------------------------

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
export function advanceTail(c: TailCursor, rows: readonly FwLogRow[]): { reset: true } | { reset: false; fresh: FwLogRow[]; cursor: TailCursor } {
  const real = rows.filter(isRealRow);
  if (c.lastN > 0) {
    const first = real[0];
    if (!first || first.n !== c.lastN || first.t !== c.lastText) return { reset: true };
    real.shift();
  }
  const last = real[real.length - 1];
  return { reset: false, fresh: real, cursor: last ? { lastN: last.n, lastText: last.t } : c };
}

/** Lines kept on screen. */
export const LOG_CAP = 1500;
/** The first read: all of a short log, or what a follow poll finds. */
const FIRST_PAGE = 500;
/** More than LOG_CAP, so lines logged between two reads still fit in the last one. */
const PAGE = 2000;
/** Without a `total` to skip by, about 20,000 lines are read. */
const MAX_PAGES = 11;

export type ReadLogPage = (start: number, limit: number) => Promise<{ data: unknown; total: number | undefined }>;

export interface TailRead {
  /** The lines after the cursor, or the end of the log with `replace`. At most LOG_CAP. */
  fresh: FwLogRow[];
  cursor: TailCursor;
  /** `fresh` does not continue the lines read before: it replaces them. */
  replace: boolean;
}

/** Reads from the cursor to the end of the log. When `total` says that more than LOG_CAP lines
 *  are left it skips to the last ones, otherwise it pages through them. */
export async function readTail(read: ReadLogPage, from: TailCursor): Promise<TailRead> {
  let cursor = from;
  let replace = from.lastN === 0;
  let fresh: FwLogRow[] = [];
  let start = pollStart(cursor);
  let limit = FIRST_PAGE;
  let skipped = false;
  let restarted = false;
  for (let pages = 1; ; pages++) {
    const { data, total } = await read(start, limit);
    const rows = Array.isArray(data) ? (data as FwLogRow[]) : [];
    const step = advanceTail(cursor, rows);
    const full = rows.length >= limit;
    limit = PAGE;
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
    if (step.reset) break;
    cursor = step.cursor;
    fresh = [...fresh, ...step.fresh].slice(-LOG_CAP);
    if (!full || pages >= MAX_PAGES) break;
    if (!skipped && total !== undefined && total - LOG_CAP > cursor.lastN) {
      skipped = replace = true;
      cursor = START_CURSOR;
      fresh = [];
      start = total - LOG_CAP;
    } else {
      start = pollStart(cursor);
    }
  }
  return { fresh, cursor, replace };
}
