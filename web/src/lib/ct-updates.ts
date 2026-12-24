/** Package updates inside containers (`/api/host/updates`). Nothing here polls: a list is
 *  read when a screen shows it, and refreshed only when asked. */
import { useQuery } from "@tanstack/react-query";
import { app, errorMessage } from "./api.ts";
import { getHostId } from "./host.ts";
import { sameSession } from "./host-memory.ts";
import { queryClient } from "./queries.ts";
import { createStore, useStore } from "./store.ts";
import { toast } from "./toast.ts";

export interface CtPackage {
  name: string;
  /** Null for a package the upgrade newly installs. */
  from: string | null;
  to: string;
  security: boolean;
}

export interface CtResult {
  status: "ok" | "unsupported" | "no-lists" | "error";
  readAt: number;
  listsAt: number | null;
  packages: CtPackage[];
  security: number;
  held: string[];
  removed: string[];
  rebootRequired: boolean;
  error?: string;
  warning?: string;
}

export interface CtContainer {
  vmid: number;
  name: string;
  protected: boolean;
}

export interface CtList {
  available: boolean;
  reason?: "no-ssh" | "no-node";
  node: string | null;
  containers: (CtContainer & { result: CtResult | null })[];
}

/** Under ["host"], so a host switch drops it all. */
const KEY = ["host", "ct-updates"] as const;
const oneKey = (vmid: number) => [...KEY, vmid] as const;
/** The server re-reads a result older than this. */
const STALE_MS = 10 * 60_000;

/** At most `max` at once: the browser has few connections, and the host has better things to do. */
export function createPool(max: number) {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async <T>(work: () => Promise<T>): Promise<T> => {
    if (active >= max) await new Promise<void>((r) => waiting.push(r));
    else active++;
    try {
      return await work();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}
const pool = createPool(3);

export function useCtList(enabled: boolean) {
  return useQuery({
    queryKey: [...KEY, "list"],
    queryFn: ({ signal }) => app.get<CtList>("host/updates", signal),
    enabled,
    staleTime: 30_000,
  });
}

type CtOne = CtContainer & { result: CtResult };

export function useCtResult(vmid: number, enabled: boolean, seed?: CtResult | null) {
  return useQuery({
    queryKey: oneKey(vmid),
    queryFn: ({ signal }) =>
      pool(async () => {
        signal.throwIfAborted();
        return app.get<CtOne>(`host/updates/${vmid}`, signal);
      }),
    enabled,
    ...(seed ? { initialData: { vmid, name: "", protected: false, result: seed }, initialDataUpdatedAt: seed.readAt } : {}),
    staleTime: STALE_MS,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  });
}

/** Containers being checked right now. */
const checking = createStore<ReadonlySet<number>>(new Set());
const progress = createStore<{ done: number; total: number } | null>(null);
export const useChecking = () => useStore(checking);
export const useCheckAll = () => useStore(progress);

const mark = (vmid: number, on: boolean) =>
  checking.set((s) => {
    const next = new Set(s);
    if (on) next.add(vmid);
    else next.delete(vmid);
    return next;
  });

/** `apt-get update` in one container, then its new list. */
export async function checkCt(vmid: number): Promise<void> {
  if (checking.get().has(vmid)) return;
  const host = getHostId();
  mark(vmid, true);
  try {
    await pool(async () => {
      // Queued behind others while the device moved to another host: not this one's to run.
      if (getHostId() !== host) return;
      await queryClient.cancelQueries({ queryKey: oneKey(vmid), exact: true });
      const current = sameSession();
      const answer = await app.post<CtOne>(`host/updates/${vmid}/check`);
      if (current() && getHostId() === host) queryClient.setQueryData(oneKey(vmid), answer);
    });
  } catch (e) {
    toast(`Checking CT ${vmid} failed`, { tone: "error", detail: errorMessage(e) });
  } finally {
    mark(vmid, false);
  }
}

export async function checkAll(vmids: number[]): Promise<void> {
  if (progress.get() || !vmids.length) return;
  progress.set({ done: 0, total: vmids.length });
  try {
    await Promise.all(
      vmids.map(async (vmid) => {
        await checkCt(vmid);
        progress.set((p) => p && { ...p, done: p.done + 1 });
      }),
    );
  } finally {
    progress.set(null);
  }
}

/** After an update in `vmid`: what was read before it is out of date. */
export function forgetCt(vmid: number): void {
  queryClient.removeQueries({ queryKey: oneKey(vmid), exact: true });
  queryClient.removeQueries({ queryKey: [...KEY, "list"] });
}

export function ctSummary(r: CtResult): string {
  if (r.status === "unsupported") return "Not supported (not Debian or Ubuntu)";
  if (r.status === "no-lists") return "No package lists yet";
  if (r.status === "error") return "Could not read";
  const n = r.packages.length;
  if (!n) return r.held.length ? `Up to date, ${r.held.length} held back` : "Up to date";
  return `${n} ${n === 1 ? "update" : "updates"}`;
}

/** A valid snapshot name (starts with a letter, at most 40). */
export function updateSnapshotName(now = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `before-update-${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
}
