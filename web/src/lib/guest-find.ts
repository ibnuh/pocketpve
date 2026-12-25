/** Searching past the screen's own data: the guests of other hosts and guests' addresses
 *  (`GET /api/guests/find`), and opening a guest of another host. */
import { queryOptions, useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import type { NavigateFunction, NavigationType } from "react-router";
import type { FoundGuest, GuestFindResult } from "../../../server/src/guest-find.ts";
import { app } from "./api.ts";
import { useSession } from "./queries.ts";
import { wantsAddresses } from "./quick-search.ts";
import { switchHost } from "./switch-host.ts";

export type { FoundGuest };

const NONE: readonly FoundGuest[] = [];
const NO_HOSTS: readonly string[] = [];
/** While the server is still reading addresses, the search asks again: often at first, when the
 *  guests that answer do so, then slower for the silent agents (3 s each, two at a time). */
export const ASK_SOON_MS = 500;
const ASK_SOON_FOR_MS = 5000;
export const ASK_AGAIN_MS = 1500;
const ASK_AGAIN_FOR_MS = 60_000;

/** The guests of every host with their addresses. `again`: how often to ask on while some of them
 *  are missing or old, or false. */
export const addressesQuery = (enabled: boolean, again: number | false) =>
  queryOptions({
    queryKey: ["find", "addresses"],
    queryFn: ({ signal }) => app.get<GuestFindResult>("guests/find?addresses=1", signal),
    enabled,
    // Kept, unless some were still being read: the next search asks for the rest.
    staleTime: (q) => (q.state.data?.partial ? 0 : 60_000),
    refetchInterval: (q) => (q.state.data?.partial ? again : false),
    refetchOnWindowFocus: false,
  });

/** False once `active` has lasted `ms`; true again for the next time. */
function useFor(active: boolean, ms: number): boolean {
  const [over, setOver] = useState(false);
  useEffect(() => {
    if (!active) return;
    const timer = setTimeout(() => setOver(true), ms);
    return () => {
      clearTimeout(timer);
      setOver(false);
    };
  }, [active, ms]);
  return active && !over;
}

/** The guests of every host, for what is typed. Asked only when the screen's own data cannot
 *  answer: other hosts with several of them, addresses for a query that looks like one. */
export function useGuestFind(query: string): {
  guests: readonly FoundGuest[];
  /** More may still be found: nothing found yet is not "no match". */
  pending: boolean;
  /** Names of the hosts that did not answer, so were not searched. */
  unsearched: readonly string[];
} {
  const hosts = useSession()?.hosts;
  const several = (hosts?.length ?? 0) > 1;
  const typed = query.trim() !== "";
  const addresses = wantsAddresses(query);
  // Outside ["pve"]: it is about every host, so a switch keeps it.
  const names = useQuery({
    queryKey: ["find", "names"],
    queryFn: ({ signal }) => app.get<GuestFindResult>("guests/find", signal),
    enabled: several && typed,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
  const soon = useFor(addresses, ASK_SOON_FOR_MS);
  const again = useFor(addresses, ASK_AGAIN_FOR_MS);
  const full = useQuery(addressesQuery(addresses, again && (soon ? ASK_SOON_MS : ASK_AGAIN_MS)));
  const data = (addresses ? full.data : undefined) ?? (several && typed ? names.data : undefined);
  const silent = data?.unanswered;
  return {
    guests: data?.guests ?? NONE,
    pending: (addresses && (full.isLoading || (again && !!full.data?.partial))) || (several && typed && names.isLoading),
    unsearched: silent && hosts ? hosts.filter((h) => silent.includes(h.id)).map((h) => h.name) : NO_HOSTS,
  };
}

/** "proxmox is not answering, so it was not searched.", or nothing. */
export function unsearchedNote(names: readonly string[]): string | undefined {
  if (!names.length) return undefined;
  const one = names.length === 1;
  return `${names.join(", ")} ${one ? "is" : "are"} not answering, so ${one ? "it was" : "they were"} not searched.`;
}

/** History entry -> the host its screen belongs to, for entries on either side of a jump. */
const hostOfEntry = new Map<string, string>();
const entryKey = (): string => (window.history.state as { key?: string } | null)?.key ?? "default";

/** The host of the screen being opened, until its location arrives. */
let opening: string | undefined;

/** Opens a screen of another host, in a way that Back returns to this one, on this host. */
export function openOnHost(to: { host: string; path: string }, from: string, navigate: NavigateFunction): void {
  hostOfEntry.set(entryKey(), from);
  opening = to.host;
  void navigate(to.path);
}

let lastKey: string | undefined;

/** Called for every location, before its screen reads anything. The host changes here, with the
 *  location: earlier, the screen being left would show under the other host. */
export function followHost(key: string, type: NavigationType): void {
  let host: string | undefined;
  if (type === "POP") {
    // Back before the other screen ever showed: nothing is being opened any more.
    opening = undefined;
    host = hostOfEntry.get(key);
  } else if (opening) {
    host = opening;
    opening = undefined;
    hostOfEntry.set(key, host);
  } else if (type === "REPLACE" && lastKey !== undefined) {
    // A tab or a filter replaces the entry: it stays the same screen.
    const same = hostOfEntry.get(lastKey);
    if (same) hostOfEntry.set(key, same);
  }
  lastKey = key;
  if (host) switchHost(host);
}
