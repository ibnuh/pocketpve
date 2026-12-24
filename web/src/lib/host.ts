/** Which Proxmox host this device works on, when the server has several (HOSTS_FILE).
 *
 *  The id is kept per device in localStorage and sent with every request as
 *  `X-PocketPVE-Host` (websockets: `?host=`). No id means the server's first host, so a
 *  single-host install never sends one. `?host=<id>` in the page address selects a host. */
import type { AuthedMe, HostInfo, Me } from "./pve-types.ts";
import { createStore, useStore } from "./store.ts";

const KEY = "pocketpve.host";
export const HOST_HEADER = "X-PocketPVE-Host";

// Through `window`: Node (tests) has a global localStorage of its own that warns when touched.
const storage = (): Storage | undefined => (typeof window === "undefined" ? undefined : window.localStorage);

/** What the server accepts as a host id (server/src/config.ts). */
const HOST_ID = /^[a-z0-9][a-z0-9_-]{0,31}$/;

function load(): string | null {
  try {
    const id = storage()?.getItem(KEY);
    return id && HOST_ID.test(id) ? id : null;
  } catch {
    return null;
  }
}

function save(id: string | null): void {
  try {
    if (id) storage()?.setItem(KEY, id);
    else storage()?.removeItem(KEY);
  } catch {
    /* private mode or storage disabled: the choice lasts until reload */
  }
}

/** `?host=` of a deep link. It is taken out of the address so it does not stick to it. Anything
 *  but an id is ignored: it goes into a header, and one the browser refuses to send there
 *  would be kept and stop every request. */
export function takeHostParam(loc: { href: string } | undefined, replace?: (url: string) => void): string | null {
  if (!loc) return null;
  try {
    const url = new URL(loc.href);
    const id = url.searchParams.get("host");
    if (id === null) return null;
    url.searchParams.delete("host");
    replace?.(url.pathname + url.search + url.hash);
    return HOST_ID.test(id) ? id : null;
  } catch {
    return null;
  }
}

function initial(): string | null {
  const fromUrl =
    typeof window === "undefined"
      ? null
      : takeHostParam(window.location, (url) => window.history.replaceState(window.history.state, "", url));
  if (fromUrl) save(fromUrl);
  return fromUrl ?? load();
}

const store = createStore<string | null>(initial());

/** The selected host id, or null for the server's first host. */
export const getHostId = (): string | null => store.get();
export const useHostId = (): string | null => useStore(store);
/** Calls `fn` after every change of the selected host. */
export const onHostChange = (fn: () => void): (() => void) => store.subscribe(fn);

/** Stores the choice. Use `switchHost` (lib/switch-host.ts) from the UI: it also drops cached data. */
export function setHostId(id: string | null): void {
  save(id);
  store.set(id);
}

/** Forgets a stored id the server no longer has (from `/api/auth/me`), so requests stop failing with 400. */
export function reconcileHost(ids: readonly string[]): void {
  const id = store.get();
  if (id !== null && !ids.includes(id)) setHostId(null);
}

/** The selected host out of `me.hosts`: the stored id, else the first. */
export function currentHost(me: AuthedMe, id: string | null): HostInfo | undefined {
  return me.hosts?.find((h) => h.id === id) ?? me.hosts?.[0];
}

/** `me` with its per-host fields (node, protected guests, features, PVE URL) taken from the
 *  selected host, so screens and `mutationBlock` follow the switcher without knowing about it. */
export function withHost(me: Me, id: string | null): Me {
  if (!me.authenticated || me.locked) return me;
  const host = currentHost(me, id);
  if (!host) return me;
  return { ...me, pve: host.pve, node: host.node, protectedVmids: host.protectedVmids, features: host.features };
}
