/**
 * Finding events in the log's text. Parsing a line costs far more than looking through its bytes,
 * so a query is first turned into short texts ("marks") of which every matching line must hold at
 * least one; only the lines that do are parsed, and the parsed event decides.
 */
import { SUMMARY_WORDS, summarise } from "./describe.ts";
import { ACTIVITY_KINDS, type ActivityEvent, type ActivityKind } from "./types.ts";

export interface ActivityFilter {
  host?: string;
  /** One kind or a comma list. */
  kind?: string;
  q?: string;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** A parsed line, or null when it is not one of ours. */
export function parseLine(line: string): ActivityEvent | null {
  if (!line.trim()) return null;
  try {
    const v = JSON.parse(line) as unknown;
    if (!isRecord(v) || typeof v.id !== "number" || typeof v.ts !== "number" || typeof v.action !== "string") return null;
    if (!ACTIVITY_KINDS.includes(v.kind as ActivityKind) || typeof v.ok !== "boolean") return null;
    return v as unknown as ActivityEvent;
  } catch {
    return null;
  }
}

const needleOf = (filter: ActivityFilter) => filter.q?.trim().toLowerCase().slice(0, 100) || "";
const kindsOf = (filter: ActivityFilter) => (filter.kind ? filter.kind.split(",").map((k) => k.trim()).filter(Boolean) : null);

/** THE definition of what a filter matches. */
export function matcher(filter: ActivityFilter): (e: ActivityEvent) => boolean {
  const kinds = kindsOf(filter);
  const needle = needleOf(filter);
  return (e) => {
    if (filter.host && e.host !== filter.host) return false;
    if (kinds && !kinds.includes(e.kind)) return false;
    if (!needle) return true;
    let hay = summarise(e);
    for (const value of [e.action, e.host, e.hostName, e.node, e.path, e.device, e.session, e.ip, e.upid]) if (value) hay += `\n${value}`;
    if (e.guest) hay += `\n${e.guest.vmid} ${e.guest.name ?? ""}`;
    for (const key in e.fields) hay += `\n${String(e.fields[key])}`;
    return hay.toLowerCase().includes(needle);
  };
}

export interface Marks {
  /** One of these is in every matching line. */
  any: string[];
  /** Compared with the line in lower case. */
  lower: boolean;
  /** One of them counts only when this follows it. */
  only?: { mark: string; next: RegExp };
}

/** Before the time a console was open, as a line in lower case has it. */
const DURATION = '"durations":';
/** 100 hours and more: only those are written with a number of three digits. */
const LONG_DURATION = /^(?:\d{6}|[\d.]+e)/;

/** The UTF-8 bytes of `text`, one character each, as `eachEvent` looks at a block. */
const asBytes = (text: string) => Buffer.from(text, "utf8").toString("latin1");

/**
 * The marks of a filter, or null when there are none and every line has to be parsed.
 *
 * What is searched is the event's values and its summary, which is made of the same values and the
 * fixed words of describe.ts. A piece of the search text without spaces, quotes or brackets lies
 * wholly in a value or wholly in a fixed word (there is always one of those characters between
 * them), so one that is in no fixed word is in the line as it stands. Two exceptions, each with a
 * mark of its own: the time a console was open is written in other units ("12 min"), and there are
 * two letters outside ASCII (the Kelvin sign and the dotted capital I) whose lower case is inside.
 */
export function marksOf(filter: ActivityFilter): Marks | null {
  const pieces = (needleOf(filter).match(/[a-z0-9._/:@+-]+/g) ?? []).filter((p) => !SUMMARY_WORDS.some((w) => w.includes(p)));
  if (pieces.length) {
    const piece = pieces.reduce((a, b) => (b.length > a.length ? b : a));
    const any = [piece];
    const digits = /^\d+$/.test(piece);
    if (digits) any.push(DURATION);
    if (piece.includes("k")) any.push(asBytes("\u212a").toLowerCase());
    if (piece.includes("i")) any.push(asBytes("\u0130").toLowerCase());
    return { any, lower: true, ...(digits && piece.length > 2 ? { only: { mark: DURATION, next: LONG_DURATION } } : {}) };
  }
  if (filter.host) return { any: [asBytes(`"host":${JSON.stringify(filter.host)}`)], lower: false };
  const kinds = kindsOf(filter);
  return kinds ? { any: [...new Set(kinds)].map((k) => asBytes(`"kind":${JSON.stringify(k)}`)), lower: false } : null;
}

/** How a line starts that `JSON.stringify` wrote; the marks are made for those. */
const WRITTEN = '{"id":';

const ID = /^\{"id":(\d{1,15}),"/;

/** The id of a line, read without parsing the line when the app wrote it. */
export function idOfLine(line: string): number | null {
  const m = ID.exec(line);
  return m ? Number(m[1]) : (parseLine(line)?.id ?? null);
}

const ID_BYTES = Buffer.from(WRITTEN);

/** `idOfLine` for the line of `buf` from `from` to `to`, from the bytes: a whole file is checked with it. */
export function idAt(buf: Buffer, from: number, to: number): number | null {
  let at = from;
  for (const byte of ID_BYTES) if (buf[at++] !== byte) return idOfLine(buf.toString("utf8", from, to));
  const digits = at;
  let id = 0;
  for (let c = buf[at]!; c >= 0x30 && c <= 0x39; c = buf[++at]!) id = id * 10 + c - 0x30;
  const whole = at > digits && at - digits <= 15 && at + 1 < to && buf[at] === 0x2c && buf[at + 1] === 0x22;
  return whole ? id : idOfLine(buf.toString("utf8", from, to));
}

/** What the lines of the log are mostly made of, the most common first. */
const COMMON = '":t0e,soia1dncupm2frh.4/97368';

/**
 * The part of a mark to look for first, and where in the mark it is. V8 searches for up to six
 * characters by jumping from one occurrence of the first to the next, several times faster than it
 * compares longer texts: so it begins with the mark's rarest character.
 */
function rarePart(mark: string): { part: string; offset: number } {
  const rarity = (c: string) => (COMMON.includes(c) ? COMMON.indexOf(c) : COMMON.length);
  let offset = 0;
  for (let i = 1; i < mark.length - 1; i++) if (rarity(mark[i]!) >= rarity(mark[offset]!)) offset = i;
  return { part: mark.slice(offset, offset + 6), offset };
}

/**
 * Hands the events of `buf` from `from` to `to` (whole lines) to `take`, newest first, until it
 * answers false. With `marks`, lines that cannot match are left out without being parsed.
 */
export function eachEvent(buf: Buffer, from: number, to: number, marks: Marks | null, take: (e: ActivityEvent) => boolean): boolean {
  // A file that something else rewrote is laid out differently: every line of it is parsed.
  if (!marks || buf.toString("latin1", from, from + WRITTEN.length) !== WRITTEN) {
    const text = buf.toString("utf8", from, to);
    for (let end = text.length; end > 0; ) {
      const start = text.lastIndexOf("\n", end - 1) + 1;
      const e = start < end ? parseLine(text.slice(start, end)) : null;
      if (e && !take(e)) return false;
      end = start - 1;
    }
    return true;
  }
  const raw = buf.toString("latin1", from, to);
  const text = marks.lower ? raw.toLowerCase() : raw;
  // The lines with a mark, as their ends by their starts.
  const lines = new Map<number, number>();
  for (const mark of marks.any) {
    const next = marks.only?.mark === mark ? marks.only.next : null;
    const { part, offset } = rarePart(mark);
    for (let at = text.indexOf(part); at >= 0; ) {
      const after = at - offset + mark.length;
      if (!text.startsWith(mark, at - offset) || (next && !next.test(text.slice(after, after + 16)))) {
        at = text.indexOf(part, at + 1);
        continue;
      }
      const end = raw.indexOf("\n", at);
      lines.set(raw.lastIndexOf("\n", at) + 1, end < 0 ? raw.length : end);
      at = end < 0 ? -1 : text.indexOf(part, end);
    }
  }
  const found = [...lines];
  if (marks.any.length > 1) found.sort((a, b) => a[0] - b[0]);
  for (let i = found.length - 1; i >= 0; i--) {
    const e = parseLine(buf.toString("utf8", from + found[i]![0], from + found[i]![1]));
    if (e && !take(e)) return false;
  }
  return true;
}
