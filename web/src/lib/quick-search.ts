/** Matching and ranking for the quick switcher (Ctrl+K). Pure. No fuzzy matching on
 *  purpose: a wrong guest at the top is worse than no result. */

export type QuickGroup = "guest" | "action" | "storage" | "page" | "host" | "other";

export interface Searchable {
  group: QuickGroup;
  /** What the row is called, first; then other words that find it. */
  names: string[];
  /** Guests: "110", "ct 110". */
  ids?: string[];
  tags?: string[];
  /** Guests, once read: found only by a word that looks like part of one. */
  addresses?: readonly string[];
  /** Only on a cluster: on one node it would match every guest. */
  node?: string;
  /** Guests only; running ones win a tie. */
  running?: boolean;
}

export const MAX_RESULTS = 12;
// The list before anything is typed scrolls, and must not cut the last pages off.
const MAX_DEFAULTS = 16;
const DEFAULT_GUESTS = 5;

const GROUP_ORDER: Record<QuickGroup, number> = { guest: 0, action: 1, storage: 2, page: 3, host: 4, other: 5 };

// Lower is better.
const EXACT = 0;
const PREFIX = 1;
const WORD = 2;
const SUBSTRING = 3;
const TAG = 4;
const NODE = 5;
const ADDRESS = 6;

/** Digits and dots, or a piece of an IPv6 address, with a separator: worth reading addresses for. */
const isAddressWord = (w: string): boolean => w.length >= 3 && (/^\d*(\.\d*)+$/.test(w) || /^[\da-f]*(:[\da-f]*)+$/i.test(w));
export const wantsAddresses = (query: string): boolean => query.split(/\s+/).some(isAddressWord);

/** The first address a query names, to show on the row. */
export function matchingAddress(addresses: readonly string[] | undefined, query: string): string | undefined {
  const words = query.toLowerCase().split(/\s+/).filter(isAddressWord);
  return addresses?.find((a) => words.some((w) => a.toLowerCase().includes(w)));
}

const lower = (list: readonly string[] | undefined): string[] => (list ?? []).map((s) => s.toLowerCase());
const wordsOf = (s: string): string[] => s.split(/[^\p{L}\p{N}]+/u).filter(Boolean);

interface Words {
  names: string[];
  ids: string[];
  /** Every word of the names and ids. */
  starts: string[];
  tags: string[];
  node: string | undefined;
}
const kept = new WeakMap<Searchable, Words>();

/** What a query is compared with, in lower case. Kept for as long as the entry itself, which is
 *  never changed, only replaced: working it out is most of what a search costs. */
function wordsFor(entry: Searchable): Words {
  let words = kept.get(entry);
  if (!words) {
    const names = lower(entry.names);
    const ids = lower(entry.ids);
    words = { names, ids, starts: [...names, ...ids].flatMap(wordsOf), tags: lower(entry.tags), node: entry.node?.toLowerCase() };
    kept.set(entry, words);
  }
  return words;
}

/** How well an entry answers the query, or undefined when some word of it matches nothing. */
export function rankEntry(entry: Searchable, query: string): number | undefined {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return undefined;
  const whole = words.join(" ");
  const { names, ids, starts, tags, node } = wordsFor(entry);
  if (names.includes(whole) || ids.includes(whole)) return EXACT;
  if (names.some((n) => n.startsWith(whole))) return PREFIX;
  let worst = PREFIX;
  // The weakest word decides.
  for (const w of words) {
    const rank = names.some((n) => n.startsWith(w))
      ? PREFIX
      : starts.some((s) => s.startsWith(w))
        ? WORD
        : names.some((n) => n.includes(w)) || ids.some((i) => i.includes(w))
          ? SUBSTRING
          : tags.some((t) => t.includes(w))
            ? TAG
            : node?.includes(w)
              ? NODE
              : matchingAddress(entry.addresses, w)
                ? ADDRESS
                : undefined;
    if (rank === undefined) return undefined;
    worst = Math.max(worst, rank);
  }
  return worst;
}

// One collator for every comparison: localeCompare with options builds one per call.
export const nameOrder = new Intl.Collator(undefined, { numeric: true });
const byName = (a: Searchable, b: Searchable): number => nameOrder.compare(a.names[0] ?? "", b.names[0] ?? "");

/** The matches, best first. Pages and hosts keep the order they were given in on a tie. */
export function searchEntries<T extends Searchable>(entries: readonly T[], query: string, limit = MAX_RESULTS): T[] {
  const hits: { entry: T; rank: number }[] = [];
  for (const entry of entries) {
    const rank = rankEntry(entry, query);
    if (rank !== undefined) hits.push({ entry, rank });
  }
  hits.sort(
    (a, b) =>
      a.rank - b.rank ||
      GROUP_ORDER[a.entry.group] - GROUP_ORDER[b.entry.group] ||
      Number(!!b.entry.running) - Number(!!a.entry.running) ||
      (a.entry.group === "guest" || a.entry.group === "storage" ? byName(a.entry, b.entry) : 0),
  );
  return hits.slice(0, limit).map((h) => h.entry);
}

/** Before anything is typed: the favourite guests (or else running ones), the other hosts to
 *  switch to, then the main pages. */
export function defaultEntries<T extends Searchable & { favourite?: boolean; main?: boolean }>(
  entries: readonly T[],
  limit = MAX_DEFAULTS,
): { guests: "favourites" | "running"; list: T[] } {
  const guests = entries.filter((e) => e.group === "guest");
  const favourites = guests.filter((e) => e.favourite);
  const picked = (favourites.length ? favourites : guests.filter((e) => e.running))
    .sort((a, b) => Number(!!b.running) - Number(!!a.running) || byName(a, b))
    .slice(0, DEFAULT_GUESTS);
  return {
    guests: favourites.length ? "favourites" : "running",
    list: [...picked, ...entries.filter((e) => e.group === "host"), ...entries.filter((e) => e.main)].slice(0, limit),
  };
}

/** Results by group for display, groups in the order of their best match, so the first row
 *  stays the best one. */
export function groupEntries<T extends Searchable>(results: readonly T[]): [QuickGroup, T[]][] {
  const groups = new Map<QuickGroup, T[]>();
  for (const e of results) {
    const list = groups.get(e.group);
    if (list) list.push(e);
    else groups.set(e.group, [e]);
  }
  return [...groups];
}
