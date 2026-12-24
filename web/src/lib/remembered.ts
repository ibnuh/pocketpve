/** How many rows a list had last time, so that its placeholder is as long on the next visit.
 *  A bare count, never anything from the host. */
const key = (list: string) => `pocketpve.rows.${list}`;

export function rememberedCount(list: string, fallback: number): number {
  try {
    const v = localStorage.getItem(key(list));
    return v !== null && /^\d{1,3}$/.test(v) ? Number(v) : fallback;
  } catch {
    return fallback;
  }
}

export function rememberCount(list: string, count: number): void {
  try {
    localStorage.setItem(key(list), String(Math.min(count, 999)));
  } catch {
    // Storage blocked: the fallback is used.
  }
}

/** The counts the screens keep on this device to hold room for what they load. Not the heights of
 *  components/node/layout-memory.ts: they tell nothing, and without them the Node screen waits. */
const COUNTS = ["pocketpve.rows.", "pocketpve.guestCounts.", "pocketpve.alert-counts"];

/** On sign-out and app lock: how many guests or alerts a host has is not for the next person. */
export function forgetCounts(): void {
  try {
    for (const k of Object.keys(localStorage)) if (COUNTS.some((s) => k.startsWith(s))) localStorage.removeItem(k);
  } catch {
    // Storage blocked: nothing was kept.
  }
}
