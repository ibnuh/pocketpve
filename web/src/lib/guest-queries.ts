/** Queries and mutations of the guest detail screen. Everything lives under
 *  ["pve", "guest", type, vmid, ...] (or ["pve", "nodes", node, ...]) so that runTask's
 *  invalidation of ["pve"] refreshes it. No keepPreviousData across guests: showing
 *  another guest's numbers for a moment would be worse than a skeleton. */
import { useQueries, useQuery } from "@tanstack/react-query";
import type { UseQueryResult } from "@tanstack/react-query";
import { pve, pvePath } from "./api.ts";
import type { GuestType, PveTask } from "./pve-types.ts";
import { POLL_MS, SLOW_POLL_MS } from "./queries.ts";
import type { RrdTimeframe } from "./queries.ts";

export interface GuestRef {
  node: string;
  type: GuestType;
  vmid: number;
}

/** `nodes/{node}/{type}/{vmid}/status/current`. lxc reports pressure as strings. */
export interface GuestStatus {
  status?: string;
  /** qemu: "running", "paused", "stopped", "suspended" ... */
  qmpstatus?: string;
  name?: string;
  /** Fraction of the allocated cores, 0..1 */
  cpu?: number;
  cpus?: number;
  mem?: number;
  maxmem?: number;
  memhost?: number;
  disk?: number;
  maxdisk?: number;
  swap?: number;
  maxswap?: number;
  uptime?: number;
  netin?: number;
  netout?: number;
  diskread?: number;
  diskwrite?: number;
  pid?: number;
  lock?: string;
  template?: 0 | 1;
  tags?: string;
  /** qemu: 1 when the config enables the guest agent. */
  agent?: 0 | 1;
  ha?: { managed?: 0 | 1; state?: string; group?: string };
  "running-qemu"?: string;
  "running-machine"?: string;
  pressurecpusome?: number | string;
  pressurecpufull?: number | string;
  pressureiosome?: number | string;
  pressureiofull?: number | string;
  pressurememorysome?: number | string;
  pressurememoryfull?: number | string;
}

export type GuestConfig = Record<string, unknown>;

export interface GuestRrdPoint {
  time: number;
  [key: string]: number | undefined;
}

export interface SnapshotInfo {
  name: string;
  description?: string;
  snaptime?: number;
  parent?: string;
  vmstate?: 0 | 1;
  running?: 0 | 1;
}

export interface NodeStorage {
  storage: string;
  type?: string;
  /** Comma separated content types */
  content?: string;
  active?: 0 | 1;
  enabled?: 0 | 1;
  shared?: 0 | 1;
  total?: number;
  used?: number;
  avail?: number;
}

export interface BackupVolume {
  volid: string;
  ctime?: number;
  size?: number;
  format?: string;
  notes?: string;
  protected?: 0 | 1 | boolean;
  subtype?: string;
  vmid?: number;
  verification?: { state?: string; upid?: string };
  encrypted?: string;
}

export interface PendingEntry {
  key: string;
  value?: unknown;
  pending?: unknown;
  delete?: number;
}

const base = (g: GuestRef) => ["pve", "guest", g.type, g.vmid] as const;
export const guestKeys = {
  all: base,
  status: (g: GuestRef) => [...base(g), "status"] as const,
  config: (g: GuestRef) => [...base(g), "config"] as const,
  pending: (g: GuestRef) => [...base(g), "pending"] as const,
  interfaces: (g: GuestRef) => [...base(g), "interfaces"] as const,
  rrd: (g: GuestRef, timeframe: string) => [...base(g), "rrd", timeframe] as const,
  snapshots: (g: GuestRef) => [...base(g), "snapshots"] as const,
  tasks: (g: GuestRef) => [...base(g), "tasks"] as const,
  backups: (g: GuestRef, storage: string) => [...base(g), "backups", storage] as const,
  // Same key as storageKeys.list: one cache entry for nodes/{node}/storage.
  nodeStorages: (node: string) => ["pve", "nodes", node, "storage"] as const,
};

export const guestApi = (g: GuestRef, ...rest: (string | number)[]): string =>
  pvePath("nodes", g.node, g.type, g.vmid, ...rest);

/** Path of one volume on a storage. A volume id contains a slash
 *  ("local:backup/vzdump-….zst") which the proxy wants as a literal "/" (it rejects
 *  "%2F"), so each part of the volid becomes its own path segment. */
export function contentPath(node: string, storage: string, volid: string): string {
  return pvePath("nodes", node, "storage", storage, "content", ...volid.split("/").filter(Boolean));
}

type Opt = GuestRef | undefined;
const ref = (g: Opt): GuestRef => g ?? { node: "", type: "lxc", vmid: 0 };

export function useGuestStatus(g: Opt): UseQueryResult<GuestStatus> {
  return useQuery({
    queryKey: guestKeys.status(ref(g)),
    queryFn: ({ signal }) => pve.get<GuestStatus>(guestApi(ref(g), "status", "current"), undefined, signal),
    enabled: !!g,
    refetchInterval: POLL_MS,
  });
}

export function useGuestConfig(g: Opt): UseQueryResult<GuestConfig> {
  return useQuery({
    queryKey: guestKeys.config(ref(g)),
    queryFn: ({ signal }) => pve.get<GuestConfig>(guestApi(ref(g), "config"), undefined, signal),
    enabled: !!g,
    staleTime: 10_000,
    refetchInterval: 60_000,
  });
}

export function useGuestPending(g: Opt, enabled = true): UseQueryResult<PendingEntry[]> {
  return useQuery({
    queryKey: guestKeys.pending(ref(g)),
    queryFn: ({ signal }) => pve.get<PendingEntry[]>(guestApi(ref(g), "pending"), undefined, signal),
    enabled: !!g && enabled,
    staleTime: 10_000,
    refetchInterval: 60_000,
  });
}

/** Addresses seen inside the guest. qemu needs a responding guest agent: the request
 *  fails otherwise, which is normal, so it is never retried and callers stay quiet. */
export function useGuestInterfaces(g: Opt, enabled: boolean): UseQueryResult<unknown> {
  return useQuery({
    queryKey: guestKeys.interfaces(ref(g)),
    queryFn: ({ signal }) =>
      pve.get<unknown>(
        ref(g).type === "qemu" ? guestApi(ref(g), "agent", "network-get-interfaces") : guestApi(ref(g), "interfaces"),
        undefined,
        signal,
      ),
    enabled: !!g && enabled,
    retry: false,
    staleTime: 10_000,
    refetchInterval: 30_000,
  });
}

export function useGuestRrd(g: Opt, timeframe: RrdTimeframe): UseQueryResult<GuestRrdPoint[]> {
  return useQuery({
    queryKey: guestKeys.rrd(ref(g), timeframe),
    queryFn: ({ signal }) =>
      pve.get<GuestRrdPoint[]>(guestApi(ref(g), "rrddata"), { timeframe, cf: "AVERAGE" }, signal),
    enabled: !!g,
    staleTime: 30_000,
    refetchInterval: timeframe === "hour" ? 60_000 : 5 * 60_000,
    // Keep the old chart while another timeframe of the SAME guest loads.
    placeholderData: (prev, prevQuery) => {
      const k = prevQuery?.queryKey;
      return k && g && k[2] === g.type && k[3] === g.vmid ? prev : undefined;
    },
  });
}

export function useGuestSnapshots(g: Opt): UseQueryResult<SnapshotInfo[]> {
  return useQuery({
    queryKey: guestKeys.snapshots(ref(g)),
    queryFn: ({ signal }) => pve.get<SnapshotInfo[]>(guestApi(ref(g), "snapshot"), undefined, signal),
    enabled: !!g,
    // Snapshots change through tasks, and runTask refreshes every ["pve"] query when one ends.
    staleTime: 10_000,
    refetchInterval: 60_000,
  });
}

export function useGuestTasks(g: Opt, limit = 30): UseQueryResult<PveTask[]> {
  return useQuery({
    queryKey: guestKeys.tasks(ref(g)),
    queryFn: ({ signal }) =>
      pve.get<PveTask[]>(pvePath("nodes", ref(g).node, "tasks"), { vmid: ref(g).vmid, limit, source: "all" }, signal),
    enabled: !!g,
    refetchInterval: SLOW_POLL_MS,
    select: (d) => [...d].sort((a, b) => (b.starttime ?? 0) - (a.starttime ?? 0)),
  });
}

/** Storages of the node with their content types and free space. */
export function useNodeStorages(node: string | undefined): UseQueryResult<NodeStorage[]> {
  return useQuery({
    queryKey: guestKeys.nodeStorages(node ?? ""),
    queryFn: ({ signal }) => pve.get<NodeStorage[]>(pvePath("nodes", node ?? "", "storage"), undefined, signal),
    enabled: !!node,
    staleTime: 30_000,
    refetchInterval: 60_000,
  });
}

export function supportsBackup(s: NodeStorage): boolean {
  return (s.content ?? "").split(",").map((c) => c.trim()).includes("backup");
}

export interface GuestBackups {
  /** Newest first, from every storage that answered. */
  list: BackupVolume[];
  /** Backup-capable storages (undefined while the storage list loads). */
  storages: NodeStorage[] | undefined;
  /** Storages whose listing failed, with the reason. */
  failed: { storage: string; error: unknown }[];
  isLoading: boolean;
  /** Nothing could be loaded at all. */
  error: unknown;
  isFetching: boolean;
  refetch: () => void;
}

/** Backups of one guest across every storage that can hold backups. Each storage is its
 *  own query, so one offline storage does not blank the whole list. */
export function useGuestBackups(g: Opt): GuestBackups {
  const storagesQ = useNodeStorages(g?.node);
  const storages = storagesQ.data?.filter((s) => supportsBackup(s) && s.enabled !== 0);
  const results = useQueries({
    queries: (g ? (storages ?? []) : []).map((s) => ({
      queryKey: guestKeys.backups(ref(g), s.storage),
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        pve.get<BackupVolume[]>(
          pvePath("nodes", ref(g).node, "storage", s.storage, "content"),
          { content: "backup", vmid: ref(g).vmid },
          signal,
        ),
      refetchInterval: 60_000,
      staleTime: 5_000,
    })),
  });
  const list: BackupVolume[] = [];
  const failed: { storage: string; error: unknown }[] = [];
  results.forEach((r, i) => {
    if (r.data) list.push(...r.data);
    else if (r.isError) failed.push({ storage: storages?.[i]?.storage ?? "?", error: r.error });
  });
  list.sort((a, b) => (b.ctime ?? 0) - (a.ctime ?? 0) || a.volid.localeCompare(b.volid));
  const anyData = results.some((r) => r.data);
  return {
    list,
    storages,
    failed,
    isLoading: !storagesQ.data ? !storagesQ.isError : results.some((r) => r.isPending),
    error: !storagesQ.data && storagesQ.isError ? storagesQ.error : !anyData && failed[0] ? failed[0].error : undefined,
    isFetching: storagesQ.isFetching || results.some((r) => r.isFetching),
    refetch: () => {
      void storagesQ.refetch();
      for (const r of results) void r.refetch();
    },
  };
}

/** The guest config stored inside a backup (`vzdump/extractconfig`), as raw text. It never
 *  changes for a given archive, so it is fetched once per sheet opening. */
export function useBackupConfig(node: string | undefined, volid: string | undefined, enabled = true): UseQueryResult<string> {
  return useQuery({
    queryKey: ["pve", "nodes", node ?? "", "vzdump", "extractconfig", volid ?? ""],
    queryFn: ({ signal }) =>
      pve.get<string>(pvePath("nodes", node ?? "", "vzdump", "extractconfig"), { volume: volid ?? "" }, signal),
    enabled: enabled && !!node && !!volid,
    staleTime: Infinity,
    retry: false,
  });
}

/** The cluster's next free VMID (`cluster/nextid`); always asked afresh. */
export function useNextVmid(enabled: boolean): UseQueryResult<number> {
  return useQuery({
    queryKey: ["pve", "cluster", "nextid"],
    queryFn: async ({ signal }) => Number(await pve.get<string | number>(pvePath("cluster", "nextid"), undefined, signal)),
    enabled,
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });
}
