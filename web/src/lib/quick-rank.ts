/** Matching and ranking for the quick switcher (Ctrl+K). Pure. No fuzzy matching on
 *  purpose: a wrong guest at the top is worse than no result.
 *
 *  A large cluster has thousands of guests, each with up to four commands, and a key has to answer
 *  within a frame. So nothing is built per guest: a search reads the poll's answer once, compares
 *  whole numbers, and keeps the few best. Only those become rows. */
import { GUEST_KIND, guestName } from "./guests.ts";
import type { GuestType } from "./pve-types.ts";
import { isAddressWord, matchingAddress } from "./quick-search.ts";

export type QuickGroup = "guest" | "action" | "storage" | "page" | "host" | "other";

/** Anything but a guest or a command on one. */
export interface Searchable {
  group: QuickGroup;
  /** What the row is called, first; then other words that find it. */
  names: readonly string[];
  /** One of the pages shown before anything is typed. */
  main?: boolean;
}

/** As the resources poll and the search of every host list them. */
export interface SearchedGuest {
  type: GuestType;
  vmid: number;
  name?: string | undefined;
  tags?: string | undefined;
  node?: string | undefined;
  status?: string | undefined;
  template?: number | boolean | undefined;
}

/** A command on a guest: "Stop: web", found by "stop web", "kill web" and "stop ct 104" too. */
export interface Command<G> {
  action: string;
  label: string;
  aliases: readonly string[];
  /** Offered for this guest? Asked only for one that would be shown. */
  when: (guest: G) => boolean;
}

export type Hit<E, G, F> =
  | { kind: "entry"; entry: E }
  | { kind: "guest"; guest: G; addresses?: readonly string[] | undefined }
  | { kind: "command"; guest: G; command: Command<G> }
  | { kind: "found"; guest: F };

export interface Sources<E, G, F> {
  entries: readonly E[];
  /** This host's guests. */
  guests: readonly G[];
  /** On one node its name would match every guest. */
  cluster?: boolean;
  commands?: readonly Command<G>[];
  /** Read only for a query that looks like part of an address. */
  addresses?: (() => ReadonlyMap<string, readonly string[] | undefined>) | undefined;
  /** Guests of other hosts, and whether they stand among this host's ("guest") or below ("other"). */
  found?: readonly (F & { addresses?: readonly string[] })[];
  foundAs?: "guest" | "other";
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
const NONE = 7;

export const guestKey = (g: Pick<SearchedGuest, "type" | "vmid">): string => `${g.type}/${g.vmid}`;

const KIND: Record<GuestType, string> = { qemu: GUEST_KIND.qemu.short.toLowerCase(), lxc: GUEST_KIND.lxc.short.toLowerCase() };

interface Word {
  text: string;
  /** Letters and digits only: others are never the start of a word. */
  plain: boolean;
  /** Could be part of "ct104" or "vm104". */
  id: boolean;
  /** Could be part of one tag. */
  tag: boolean;
  address: boolean;
}

const toWord = (text: string): Word => ({
  text,
  plain: /^[\p{L}\p{N}]+$/u.test(text),
  id: /^(?:c?t|v?m|c|v)?\d*$/.test(text),
  tag: !/[;,]/.test(text),
  address: isAddressWord(text),
});

/** Whether the character before `at` belongs to a word. */
function inWord(text: string, at: number): boolean {
  const c = text.charCodeAt(at - 1);
  if (c < 128) return (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || (c >= 65 && c <= 90);
  // The second half of a pair: 𝒜 is one letter.
  const half = c >= 0xdc00 && c <= 0xdfff;
  return /^[\p{L}\p{N}]/u.test(text.slice(half ? at - 2 : at - 1, at));
}

/** How a text in lower case answers one word of the query. */
function rankIn(text: string, w: Word): number {
  const first = text.indexOf(w.text);
  if (first <= 0) return first ? NONE : PREFIX;
  if (w.plain) for (let at = first; at > 0; at = text.indexOf(w.text, at + 1)) if (!inWord(text, at)) return WORD;
  return SUBSTRING;
}

/** The best over some names, or undefined when a word of the query is in none of them. */
function rankNames(names: readonly string[], words: readonly Word[], whole: string): number {
  const texts = names.map((n) => n.toLowerCase());
  if (texts.includes(whole)) return EXACT;
  if (texts.some((t) => t.startsWith(whole))) return PREFIX;
  // The weakest word decides.
  let worst = PREFIX;
  for (const w of words) worst = Math.max(worst, Math.min(...texts.map((t) => rankIn(t, w))));
  return worst;
}

/** What of a command's rank is the same for every guest. */
interface Verb<G> {
  command: Command<G>;
  /** The query's words, as far as the command's own words answer them. */
  ranks: number[];
  /** The whole query begins it: "sto" for "stop web". */
  prefix: boolean;
  /** What the query says after the command's name: "web" of "stop web". */
  names: string[];
  id: string | undefined;
}

function toVerb<G>(command: Command<G>, words: readonly Word[], whole: string): Verb<G> {
  const heads = [`${command.label}: `, ...command.aliases.map((a) => `${a} `)].map((h) => h.toLowerCase());
  const id = `${command.action} `;
  const after = (head: string) => (whole.startsWith(head) ? whole.slice(head.length) : undefined);
  return {
    command,
    ranks: words.map((w) => {
      const byId = rankIn(id, w);
      return Math.min(byId === PREFIX ? WORD : byId, ...heads.map((h) => rankIn(h, w)));
    }),
    prefix: heads.some((h) => h.startsWith(whole)),
    names: heads.map(after).filter((n) => n !== undefined),
    id: after(id),
  };
}

// One collator for every comparison: localeCompare with options builds one per call.
const nameOrder = new Intl.Collator(undefined, { numeric: true });

const isDigit = (c: number): boolean => c >= 48 && c <= 57;

/** `nameOrder`, without asking it about "web-7" and "web-12". On a large cluster most names differ
 *  only in a number, every guest is compared once with the last row, and the collator takes longer
 *  for that than everything else here together. Anything but two plain numbers it still decides. */
export function compareNames(a: string, b: string): number {
  const end = Math.min(a.length, b.length);
  let at = 0;
  while (at < end && a.charCodeAt(at) === b.charCodeAt(at)) at++;
  let start = at;
  while (start > 0 && isDigit(a.charCodeAt(start - 1))) start--;
  if (!isDigit(a.charCodeAt(start)) || !isDigit(b.charCodeAt(start))) return nameOrder.compare(a, b);
  let endA = at;
  let endB = at;
  while (isDigit(a.charCodeAt(endA))) endA++;
  while (isDigit(b.charCodeAt(endB))) endB++;
  // A digit of another script may stand before or after, and an accent after.
  if (a.charCodeAt(start - 1) > 127 || a.charCodeAt(endA) > 127 || b.charCodeAt(endB) > 127) return nameOrder.compare(a, b);
  // "007" is 7.
  let fromA = start;
  let fromB = start;
  while (a.charCodeAt(fromA) === 48) fromA++;
  while (b.charCodeAt(fromB) === 48) fromB++;
  const longer = endA - fromA - (endB - fromB);
  if (longer) return longer;
  while (fromA < endA && a.charCodeAt(fromA) === b.charCodeAt(fromB)) fromA++, fromB++;
  return fromA < endA ? a.charCodeAt(fromA) - b.charCodeAt(fromB) : nameOrder.compare(a, b);
}

/** Rank, group and "running" in one number, in the order they decide. */
const scoreOf = (rank: number, group: QuickGroup, running: boolean): number => rank * 16 + GROUP_ORDER[group] * 2 + (running ? 0 : 1);

interface Placed<T> {
  score: number;
  /** Ties go by name; those without one come first, in the order given. */
  name: string | undefined;
  order: number;
  value: T;
}

/** The `size` best of what it is offered, without sorting or keeping the rest. */
class Best<T> {
  readonly list: Placed<T>[] = [];
  readonly #size: number;
  constructor(size: number) {
    this.#size = size;
  }

  /** Where it would stand, or -1. */
  place(score: number, name: string | undefined, order: number): number {
    const { list } = this;
    let at = list.length;
    while (at > 0 && before(score, name, order, list[at - 1]!)) at--;
    return at < this.#size ? at : -1;
  }

  insert(at: number, placed: Placed<T>): void {
    if (this.list.length === this.#size) this.list.pop();
    this.list.splice(at, 0, placed);
  }

  get values(): T[] {
    return this.list.map((p) => p.value);
  }
}

function before(score: number, name: string | undefined, order: number, than: Placed<unknown>): boolean {
  if (score !== than.score) return score < than.score;
  if (name === undefined || than.name === undefined) {
    if (name !== than.name) return name === undefined;
  } else {
    const byName = compareNames(name, than.name);
    if (byName) return byName < 0;
  }
  return order < than.order;
}

/** The matches, best first: at most `MAX_RESULTS`, and as many again from other hosts when those
 *  stand below. */
export function search<E extends Searchable, G extends SearchedGuest, F extends SearchedGuest>(from: Sources<E, G, F>, query: string): Hit<E, G, F>[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean).map(toWord);
  if (!words.length) return [];
  const whole = words.map((w) => w.text).join(" ");
  const best = new Best<Hit<E, G, F>>(MAX_RESULTS);

  from.entries.forEach((entry, order) => {
    const rank = rankNames(entry.names, words, whole);
    if (rank === NONE) return;
    const score = scoreOf(rank, entry.group, false);
    const name = entry.group === "storage" ? entry.names[0] : undefined;
    const at = best.place(score, name, order);
    if (at >= 0) best.insert(at, { score, name, order, value: { kind: "entry", entry } });
  });

  const verbs = (from.commands ?? []).map((c) => toVerb(c, words, whole));
  const addresses = words.some((w) => w.address) ? from.addresses?.() : undefined;
  // No command on any guest can rank above this.
  const bestCommand = verbs.some((v) => v.id !== undefined || v.names.length) ? EXACT : PREFIX;
  const wholeId = /^(?:(ct|vm) ?)?(\d+)$/.exec(whole);
  /** For the guest at hand: how a command's row would answer each word by the guest's own text. */
  const byGuest = words.map(() => NONE);

  /** Ranks a guest, and fills `byGuest`. */
  const rankGuest = (g: SearchedGuest, name: string, node: string | undefined, known: readonly string[] | undefined): number => {
    let worst = PREFIX;
    for (let i = 0; i < words.length; i++) {
      const w = words[i]!;
      let rank = rankIn(name, w);
      // "Stop: web" does not begin with "web", but has it as a word.
      let own = rank === PREFIX ? (w.plain ? WORD : SUBSTRING) : rank;
      if (rank > WORD && w.id) {
        const at = `${KIND[g.type]}${g.vmid}`.indexOf(w.text);
        if (at >= 0) rank = own = Math.min(rank, at === 0 || at === 2 ? WORD : SUBSTRING);
      }
      if (rank === NONE) {
        if (node?.toLowerCase().includes(w.text)) rank = own = NODE;
        if (w.tag && g.tags?.toLowerCase().includes(w.text)) rank = TAG;
        else if (rank === NONE && w.address && matchingAddress(known, w.text)) rank = ADDRESS;
      }
      byGuest[i] = own;
      if (rank > worst) worst = rank;
    }
    if (worst > SUBSTRING) return worst;
    if (name === whole || (wholeId && isId(g, wholeId[1], wholeId[2]!))) return EXACT;
    return name.startsWith(whole) ? PREFIX : worst;
  };

  const rankCommand = (g: SearchedGuest, name: string, v: Verb<G>): number => {
    let worst = PREFIX;
    for (let i = 0; i < byGuest.length; i++) worst = Math.max(worst, Math.min(v.ranks[i]!, byGuest[i]!));
    if (worst > SUBSTRING) return worst;
    if (v.id !== undefined) {
      const id = /^(?:(ct|vm) ?)?(\d+)$/.exec(v.id);
      if (id && isId(g, id[1], id[2]!)) return EXACT;
    }
    if (v.names.includes(name)) return EXACT;
    return v.prefix || v.names.some((n) => name.startsWith(n)) ? PREFIX : worst;
  };

  from.guests.forEach((guest, index) => {
    const label = guestName(guest);
    const name = label.toLowerCase();
    const running = guest.status === "running";
    const known = addresses?.get(guestKey(guest));
    // Once one of the guest's rows is too late, so are its others that score no better: they have
    // the same name and come after it. That leaves one comparison of names for most guests.
    let late = Infinity;
    const rank = rankGuest(guest, name, from.cluster ? guest.node : undefined, known);
    if (rank !== NONE) {
      const score = scoreOf(rank, "guest", running);
      const at = best.place(score, label, index);
      if (at < 0) late = score;
      else best.insert(at, { score, name: label, order: index, value: { kind: "guest", guest, addresses: known } });
    }
    if (guest.template || scoreOf(bestCommand, "action", running) >= late) return;
    for (let i = 0; i < verbs.length; i++) {
      const { command } = verbs[i]!;
      const rank = rankCommand(guest, name, verbs[i]!);
      if (rank === NONE) continue;
      const score = scoreOf(rank, "action", running);
      if (score >= late) continue;
      const order = index * verbs.length + i;
      const at = best.place(score, label, order);
      if (at < 0) late = score;
      else if (command.when(guest)) best.insert(at, { score, name: label, order, value: { kind: "command", guest, command } });
    }
  });

  const group = from.foundAs ?? "other";
  const rest = group === "guest" ? best : new Best<Hit<E, G, F>>(MAX_RESULTS);
  from.found?.forEach((guest, index) => {
    const label = guestName(guest);
    const rank = rankGuest(guest, label.toLowerCase(), undefined, guest.addresses);
    if (rank === NONE) return;
    const score = scoreOf(rank, group, guest.status === "running");
    const name = group === "guest" ? label : undefined;
    const order = from.guests.length + index;
    const at = rest.place(score, name, order);
    if (at >= 0) rest.insert(at, { score, name, order, value: { kind: "found", guest } });
  });
  return rest === best ? best.values : [...best.values, ...rest.values];
}

const isId = (g: SearchedGuest, kind: string | undefined, vmid: string): boolean =>
  (!kind || kind === KIND[g.type]) && vmid === String(g.vmid);

/** Before anything is typed: the favourite guests (or else running ones), the other hosts to
 *  switch to, then the main pages. */
export function defaults<E extends Searchable, G extends SearchedGuest>(
  { entries, guests }: Pick<Sources<E, G, never>, "entries" | "guests">,
  isFavourite: (guest: G) => boolean,
): { guests: "favourites" | "running"; list: Hit<E, G, never>[] } {
  const favourites = new Best<Hit<E, G, never>>(DEFAULT_GUESTS);
  const up = new Best<Hit<E, G, never>>(DEFAULT_GUESTS);
  guests.forEach((guest, order) => {
    const running = guest.status === "running";
    const favourite = isFavourite(guest);
    if (!favourite && (!running || favourites.list.length)) return;
    const best = favourite ? favourites : up;
    const score = running ? 0 : 1;
    const name = guestName(guest);
    const at = best.place(score, name, order);
    if (at >= 0) best.insert(at, { score, name, order, value: { kind: "guest", guest } });
  });
  const starred = favourites.list.length > 0;
  const rows = [...entries.filter((e) => e.group === "host"), ...entries.filter((e) => e.main)];
  return {
    guests: starred ? "favourites" : "running",
    list: [...(starred ? favourites : up).values, ...rows.map((entry) => ({ kind: "entry" as const, entry }))].slice(0, MAX_DEFAULTS),
  };
}

/** Results by group for display, groups in the order of their best match, so the first row
 *  stays the best one. */
export function groupEntries<T extends { group: QuickGroup }>(results: readonly T[]): [QuickGroup, T[]][] {
  const groups = new Map<QuickGroup, T[]>();
  for (const e of results) {
    const list = groups.get(e.group);
    if (list) list.push(e);
    else groups.set(e.group, [e]);
  }
  return [...groups];
}
