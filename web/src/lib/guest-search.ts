/** The guest list's filter chips and search field. Pure. */
import { GUEST_KIND, guestName, isRunning } from "./guests.ts";
import type { GuestResource } from "./pve-types.ts";
import { matchingAddress } from "./quick-search.ts";

export type GuestFilter = "all" | "running" | "stopped" | "qemu" | "lxc";

export function matchesFilter(g: Pick<GuestResource, "type" | "status"> & { template?: number | boolean | undefined }, f: GuestFilter): boolean {
  switch (f) {
    case "running":
      return isRunning(g);
    case "stopped":
      // A template is not a guest that is off: Home's "stopped" count leaves it out too.
      return !isRunning(g) && !g.template;
    case "qemu":
    case "lxc":
      return g.type === f;
    default:
      return true;
  }
}

export const searchWords = (query: string): string[] => query.toLowerCase().split(/\s+/).filter(Boolean);

type Searched = Pick<GuestResource, "type" | "vmid" | "name" | "tags">;

/** What stands between two tags: a word with one of these in it is in no tag. */
const TAG_BREAK = /[;,\s]/;

/** Whether every word is in the guest's name, "ct104", tags or node: "ct 104" and "web prod"
 *  find what they do in the quick switcher. "address" when a word was only in one of its
 *  addresses; undefined when some word is nowhere. No words match everything.
 *  Runs for every guest on every key, so each text is made only once a word gets that far. */
export function searchGuest(g: Searched, words: readonly string[], addresses?: readonly string[], node?: string): "named" | "address" | undefined {
  if (!words.length) return "named";
  const name = guestName(g).toLowerCase();
  let id: string | undefined;
  let tags: string | undefined;
  let found: "named" | "address" = "named";
  for (const w of words) {
    if (name.includes(w)) continue;
    id ??= `${GUEST_KIND[g.type].short}${g.vmid}`.toLowerCase();
    if (id.includes(w)) continue;
    tags ??= g.tags?.toLowerCase() ?? "";
    if (tags.includes(w) && !TAG_BREAK.test(w)) continue;
    if (node?.toLowerCase().includes(w)) continue;
    if (!matchingAddress(addresses, w)) return undefined;
    found = "address";
  }
  return found;
}

/** The list's parameters with search and filters cleared; the chosen order stays. */
export function withoutFilters(params: URLSearchParams): URLSearchParams {
  const next = new URLSearchParams(params);
  for (const key of ["q", "f", "tag"]) next.delete(key);
  return next;
}
