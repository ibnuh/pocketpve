/** How many open alerts each host had when this device last heard: only the numbers, so the
 *  host strip can keep their room before the overview answers. Dropped on sign-out and app lock (remembered.ts). */
import type { HostBrief } from "./overview.ts";

const KEY = "pocketpve.alert-counts";

export function parseAlertCounts(raw: string | null | undefined): Record<string, number> {
  try {
    const data: unknown = JSON.parse(raw ?? "");
    if (typeof data !== "object" || data === null) return {};
    return Object.fromEntries(Object.entries(data).filter(([, n]) => typeof n === "number" && Number.isInteger(n) && n > 0 && n < 10_000));
  } catch {
    return {};
  }
}

export function readAlertCounts(): Record<string, number> {
  try {
    return parseAlertCounts(window.localStorage.getItem(KEY));
  } catch {
    return {};
  }
}

/** A host that gave no answer keeps the number it had. */
export function nextAlertCounts(before: Record<string, number>, hosts: readonly Pick<HostBrief, "id" | "alerts">[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const h of hosts) {
    const open = h.alerts ? h.alerts.open : before[h.id];
    if (open) out[h.id] = open;
  }
  return out;
}

export function writeAlertCounts(hosts: readonly Pick<HostBrief, "id" | "alerts">[]): void {
  try {
    window.localStorage.setItem(KEY, JSON.stringify(nextAlertCounts(readAlertCounts(), hosts)));
  } catch {
    /* private mode or storage disabled */
  }
}
