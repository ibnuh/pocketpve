/** How the Node screen keeps from jumping while its answers arrive one by one. */
import { useEffect, useState } from "react";
import { getHostId } from "../../lib/host.ts";

/** True once `ready`, or after `capMs` in any case: what waits for a slow check is never held
 *  back for long. */
export function useSettled(ready: boolean, capMs: number): boolean {
  const [late, setLate] = useState(false);
  useEffect(() => {
    if (ready) return;
    const timer = setTimeout(() => setLate(true), capMs);
    return () => clearTimeout(timer);
  }, [ready, capMs]);
  return ready || late;
}

/** A block's height at this window width, per device and host. A number only: nothing of what
 *  the block says is stored. Dropped on sign-out and app lock (remembered.ts). */
const key = (name: string) => `pocketpve.height.${name}.${window.innerWidth}.${getHostId() ?? ""}`;

export function recallHeight(name: string): number | undefined {
  try {
    const v = localStorage.getItem(key(name));
    const n = v === null ? NaN : Number(v);
    return Number.isFinite(n) && n >= 0 ? n : undefined;
  } catch {
    return undefined;
  }
}

export function rememberHeight(name: string, height: number): void {
  try {
    localStorage.setItem(key(name), String(Math.round(height * 10) / 10));
  } catch {
    /* storage disabled: the next visit waits for the answers again */
  }
}
