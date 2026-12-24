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
