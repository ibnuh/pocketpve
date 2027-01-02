/**
 * What changed in an answer since a client last read it, for the large ones the app polls.
 *
 * A tracker keeps the last value it was given and, for every field in it, the version that field
 * last changed in. Two reads with equal values are one version, whatever order Proxmox wrote the
 * keys in: Perl shuffles them from one row and one answer to the next, so equal answers rarely have
 * equal bytes. Answers are written from the tracker's copy, whose keys keep one order: a phone
 * parses 1,000 rows of one shape several times faster than rows that each have their own.
 *
 * The copy is only what the next read is compared with. It is never an answer by itself.
 *
 * A patch mirrors the value: an object holds the changed parts by key or index, and anything
 * else takes the old part's place (an object or array that does so is wrapped in a one-element
 * array). `{"4":{"cpu":0.2}}` is a new `cpu` in row 4. The app applies it in web/src/lib/delta.ts.
 */
import { randomBytes } from "node:crypto";

type Json = Record<string, unknown>;
/** The version a part last changed in: of a primitive the number itself. */
type Mark = number | Part;
/** An object or array of the last value, as a copy of its own with its keys always in one order. */
interface Part {
  value: Json;
  /** Null for an array, whose keys are its indexes. */
  keys: string[] | null;
  marks: Mark[];
  /** When anything in it last changed. */
  at: number;
  /** When it last was replaced as a whole: another type, length or set of keys. */
  whole: number;
}

const isContainer = (v: unknown): v is Json => typeof v === "object" && v !== null;
const valueOf = (v: unknown, m: Mark): unknown => (typeof m === "number" ? v : m.value);

function copy(value: unknown, version: number): Mark {
  if (!isContainer(value)) return version;
  // "__proto__" is a field of nothing Proxmox sends, and writing it would not make one here.
  const keys = Array.isArray(value) ? null : Object.keys(value).filter((k) => value[k] !== undefined && k !== "__proto__").sort();
  const own = (keys ? {} : []) as Json;
  const marks: Mark[] = [];
  const size = keys ? keys.length : (value.length as number);
  for (let i = 0; i < size; i++) {
    const k = keys ? keys[i]! : i;
    const m = copy(value[k], version);
    marks.push(m);
    own[k] = valueOf(value[k], m);
  }
  return { value: own, keys, marks, at: version, whole: version };
}

/** Brings `part` up to date with `next`; false when it has to be replaced as a whole. */
function update(part: Part, next: unknown, version: number): boolean {
  if (!isContainer(next)) return false;
  const { value, keys, marks } = part;
  if (Array.isArray(next) === (keys !== null)) return false;
  const size = keys ? Object.keys(next).length : (next.length as number);
  if (size !== marks.length) return false;
  for (let i = 0; i < size; i++) {
    const k = keys ? keys[i]! : i;
    const b = next[k];
    // A function: `next` has no such field, and "constructor" found the one every object inherits.
    if (b === undefined || typeof b === "function") return false;
    const m = marks[i]!;
    if (typeof m === "number" ? b === value[k] : update(m, b, version)) {
      if (typeof m !== "number" && m.at === version) part.at = version;
      continue;
    }
    const fresh = (marks[i] = copy(b, version));
    value[k] = valueOf(b, fresh);
    part.at = version;
  }
  return true;
}

/** The parts of it that changed after `since`, when it was not replaced as a whole. */
function patchOf({ value, keys, marks }: Part, since: number): Json {
  const patch: Json = {};
  for (let i = 0; i < marks.length; i++) {
    const m = marks[i]!;
    const k = keys ? keys[i]! : i;
    if (typeof m === "number") {
      if (m > since) patch[k] = value[k];
    } else if (m.whole > since) patch[k] = [m.value];
    else if (m.at > since) patch[k] = patchOf(m, since);
  }
  return patch;
}

/** `next` in the order of `old` when both hold the same rows by `key`: how Proxmox lists them is not news. */
function inOrder(old: unknown, next: unknown, key: string): unknown {
  if (!Array.isArray(old) || !Array.isArray(next) || old.length !== next.length) return next;
  const keyOf = (row: unknown) => (isContainer(row) ? row[key] : undefined);
  if (next.every((row, i) => keyOf(row) === keyOf(old[i]))) return next;
  const rows = new Map(next.map((row) => [keyOf(row), row]));
  // Both without repeats: an old list that names a row twice would take the place of another.
  if (rows.size !== next.length || new Set(old.map(keyOf)).size !== old.length || !old.every((row) => rows.has(keyOf(row)))) return next;
  return old.map((row) => rows.get(keyOf(row)));
}

export interface Tracker {
  /** Takes a value just read, as JSON would carry it. Nothing in it may change afterwards. */
  take(value: unknown): void;
  /** Counts the values that differed from the one before. */
  readonly version: number;
  /** Names the current value: equal tags, equal values. */
  readonly tag: string;
  /** The current value, until the next `take`. */
  readonly value: unknown;
  /** The version a tag names, if the current value can be told as a patch to that one. */
  known(tag: string): number | undefined;
  /** What changed after that version. */
  patch(since: number): unknown;
}

/** `key`: the field that names a row, for a list whose order means nothing. */
export function createTracker(key?: string): Tracker {
  // Random, so that a tag of another host, or from before a restart, is never taken for one of these.
  const epoch = `${randomBytes(12).toString("base64url")}.`;
  let version = 0;
  let given: unknown;
  let value: unknown;
  let mark: Mark = 0;
  return {
    take(next) {
      // A read shared by many clients comes by once for each of them.
      if (version && next === given) return;
      given = next;
      const ordered = key === undefined ? next : inOrder(value, next, key);
      if (typeof mark === "number" ? version && ordered === value : update(mark, ordered, version + 1)) {
        if (typeof mark !== "number" && mark.at > version) version++;
        return;
      }
      mark = copy(ordered, ++version);
      value = valueOf(ordered, mark);
    },
    get version() {
      return version;
    },
    get tag() {
      return epoch + version;
    },
    get value() {
      return value;
    },
    known(tag) {
      if (!tag.startsWith(epoch)) return undefined;
      const from = Number(tag.slice(epoch.length));
      const oldest = typeof mark === "number" ? version : mark.whole;
      return Number.isInteger(from) && from >= oldest && from <= version ? from : undefined;
    },
    patch: (since) => (typeof mark === "number" ? {} : patchOf(mark, since)),
  };
}
