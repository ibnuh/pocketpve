/** For tests: what the quick switcher's search means, written the plain way. Every guest and every
 *  command on one is an entry with the texts that find it, all of them are ranked and sorted, and
 *  the first are taken. `quick-rank.ts` has to give the same answer without building any. */
import { GUEST_KIND, guestName, guestPath, isRunning, parseTags } from "./guests.ts";
import { MAX_RESULTS } from "./quick-rank.ts";
import type { Command, QuickGroup, SearchedGuest } from "./quick-rank.ts";
import { matchingAddress } from "./quick-search.ts";

export interface ModelEntry {
  group: QuickGroup;
  key: string;
  names: readonly string[];
  /** Guests: "110", "ct 110". */
  ids?: string[];
  tags?: string[];
  addresses?: readonly string[];
  node?: string | undefined;
  running?: boolean;
  favourite?: boolean;
  main?: boolean;
}

const GROUP_ORDER: Record<QuickGroup, number> = { guest: 0, action: 1, storage: 2, page: 3, host: 4, other: 5 };
const lower = (list: readonly string[] | undefined): string[] => (list ?? []).map((s) => s.toLowerCase());
const wordsOf = (s: string): string[] => s.split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** 0 exact, 1 prefix, 2 start of a word, 3 inside one, 4 tag, 5 node, 6 address. */
function rankEntry(entry: ModelEntry, query: string): number | undefined {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return undefined;
  const whole = words.join(" ");
  const names = lower(entry.names);
  const ids = lower(entry.ids);
  const starts = [...names, ...ids].flatMap(wordsOf);
  if (names.includes(whole) || ids.includes(whole)) return 0;
  if (names.some((n) => n.startsWith(whole))) return 1;
  let worst = 1;
  for (const w of words) {
    const rank = names.some((n) => n.startsWith(w))
      ? 1
      : starts.some((s) => s.startsWith(w))
        ? 2
        : [...names, ...ids].some((t) => t.includes(w))
          ? 3
          : lower(entry.tags).some((t) => t.includes(w))
            ? 4
            : entry.node?.toLowerCase().includes(w)
              ? 5
              : matchingAddress(entry.addresses, w)
                ? 6
                : undefined;
    if (rank === undefined) return undefined;
    worst = Math.max(worst, rank);
  }
  return worst;
}

const order = new Intl.Collator(undefined, { numeric: true });
const byName = (a: ModelEntry, b: ModelEntry): number => order.compare(a.names[0] ?? "", b.names[0] ?? "");

export function modelSearch(entries: readonly ModelEntry[], query: string): string[] {
  return entries
    .map((entry) => ({ entry, rank: rankEntry(entry, query) }))
    .filter((h) => h.rank !== undefined)
    .sort(
      (a, b) =>
        a.rank! - b.rank! ||
        GROUP_ORDER[a.entry.group] - GROUP_ORDER[b.entry.group] ||
        Number(!!b.entry.running) - Number(!!a.entry.running) ||
        (a.entry.group === "guest" || a.entry.group === "storage" ? byName(a.entry, b.entry) : 0),
    )
    .slice(0, MAX_RESULTS)
    .map((h) => h.entry.key);
}

export function modelDefaults(entries: readonly ModelEntry[]): { guests: "favourites" | "running"; list: string[] } {
  const guests = entries.filter((e) => e.group === "guest");
  const favourites = guests.filter((e) => e.favourite);
  const picked = (favourites.length ? favourites : guests.filter((e) => e.running))
    .sort((a, b) => Number(!!b.running) - Number(!!a.running) || byName(a, b))
    .slice(0, 5);
  const list = [...picked, ...entries.filter((e) => e.group === "host"), ...entries.filter((e) => e.main)].slice(0, 16);
  return { guests: favourites.length ? "favourites" : "running", list: list.map((e) => e.key) };
}

export function modelGuests(guests: readonly SearchedGuest[], o: { cluster?: boolean; addresses?: ReadonlyMap<string, readonly string[] | undefined>; group?: "guest" | "other"; prefix?: string; favourite?: (g: SearchedGuest) => boolean } = {}): ModelEntry[] {
  return guests.map((g) => {
    const kind = GUEST_KIND[g.type].short;
    return {
      key: `${o.prefix ?? ""}${guestPath(g)}`,
      group: o.group ?? "guest",
      names: [guestName(g)],
      ids: [String(g.vmid), `${kind} ${g.vmid}`, `${kind}${g.vmid}`],
      tags: parseTags(g.tags),
      addresses: o.addresses?.get(`${g.type}/${g.vmid}`) ?? [],
      node: o.cluster ? g.node : undefined,
      running: isRunning(g),
      favourite: o.favourite?.(g) ?? false,
    };
  });
}

export function modelCommands<G extends SearchedGuest>(guests: readonly G[], commands: readonly Command<G>[], cluster: boolean): ModelEntry[] {
  return guests
    .filter((g) => !g.template)
    .sort((a, b) => Number(isRunning(b)) - Number(isRunning(a)) || order.compare(guestName(a), guestName(b)))
    .flatMap((g) =>
      commands
        .filter((c) => c.when(g))
        .map((c) => {
          const kind = GUEST_KIND[g.type].short;
          const name = guestName(g);
          return {
            key: `${c.action} ${guestPath(g)}`,
            group: "action" as const,
            names: [`${c.label}: ${name}`, ...c.aliases.map((a) => `${a} ${name}`)],
            ids: [`${c.action} ${g.vmid}`, `${c.action} ${kind} ${g.vmid}`, `${c.action} ${kind}${g.vmid}`],
            node: cluster ? g.node : undefined,
            running: isRunning(g),
          };
        }),
    );
}
