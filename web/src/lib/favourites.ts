/** Favourite guests of this device, across every Proxmox host.
 *
 *  Kept in localStorage (per device, never on the server), keyed by host id + type + vmid so
 *  they survive switching hosts. The host id is the RESOLVED one (`currentHost(me, id).id`,
 *  "default" on a single-host server), never the raw stored choice, which is null for the
 *  first host. No guest name is kept: the list stays on the device after sign-out, so a row
 *  whose host gives no data shows the guest's kind and number. */
import type { GuestType } from "./pve-types.ts";
import { createStore, useStore } from "./store.ts";

export const FAVOURITES_KEY = "pocketpve.favourites";
/** More than anyone stars on a phone; keeps a damaged or hostile value from growing without bound. */
export const MAX_FAVOURITES = 100;

export interface Favourite {
  host: string;
  type: GuestType;
  vmid: number;
}

export const favouriteKey = (f: Favourite): string => `${f.host}/${f.type}/${f.vmid}`;
const same = (a: Favourite, b: Favourite) => a.host === b.host && a.type === b.type && a.vmid === b.vmid;

/** Whatever is stored, as a clean list: unknown shapes are dropped, duplicates collapsed. */
export function parseFavourites(raw: string | null | undefined): Favourite[] {
  if (!raw) return [];
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(data)) return [];
  const out: Favourite[] = [];
  const seen = new Set<string>();
  for (const v of data) {
    if (typeof v !== "object" || v === null) continue;
    const { host, type, vmid } = v as Record<string, unknown>;
    if (typeof host !== "string" || !host || (type !== "qemu" && type !== "lxc")) continue;
    if (typeof vmid !== "number" || !Number.isInteger(vmid) || vmid <= 0) continue;
    const f: Favourite = { host, type, vmid };
    if (seen.has(favouriteKey(f))) continue;
    seen.add(favouriteKey(f));
    out.push(f);
    if (out.length >= MAX_FAVOURITES) break;
  }
  return out;
}

export function isFavourite(list: readonly Favourite[], ref: Favourite): boolean {
  return list.some((f) => same(f, ref));
}

/** The guest is not among those its host listed: deleted, or moved away. Never true while there
 *  is no list (loading, or a host that does not answer). */
export function isGone(fav: Favourite, listed: readonly { type: string; vmid: number }[] | undefined): boolean {
  return !!listed && !listed.some((g) => g.type === fav.type && g.vmid === fav.vmid);
}

/** Adds the guest at the end, or removes it when it is already there. */
export function toggleFavourite(list: readonly Favourite[], fav: Favourite): Favourite[] {
  if (isFavourite(list, fav)) return list.filter((f) => !same(f, fav));
  return [...list, fav].slice(-MAX_FAVOURITES);
}

// Through `window`: Node (tests) has a global localStorage of its own that warns when touched.
const storage = (): Storage | undefined => (typeof window === "undefined" ? undefined : window.localStorage);

function load(): Favourite[] {
  try {
    const raw = storage()?.getItem(FAVOURITES_KEY);
    const list = parseFavourites(raw);
    // Earlier releases stored guest names too: write the list back without them.
    if (raw?.includes('"name":')) storage()?.setItem(FAVOURITES_KEY, JSON.stringify(list));
    return list;
  } catch {
    return [];
  }
}

const store = createStore<Favourite[]>(load());

function save(next: Favourite[]): void {
  store.set(next);
  try {
    if (next.length) storage()?.setItem(FAVOURITES_KEY, JSON.stringify(next));
    else storage()?.removeItem(FAVOURITES_KEY);
  } catch {
    /* private mode or storage disabled: the favourites last until reload */
  }
}

// Another tab of the app starred something.
if (typeof window !== "undefined")
  window.addEventListener("storage", (e) => {
    if (e.key === FAVOURITES_KEY || e.key === null) store.set(load());
  });

export const getFavourites = (): Favourite[] => store.get();
export const useFavourites = (): Favourite[] => useStore(store);

export function toggle(fav: Favourite): void {
  save(toggleFavourite(store.get(), fav));
}

/** Reloads from storage (tests, and after storage was changed outside the app). */
export function reloadFavourites(): void {
  store.set(load());
}
