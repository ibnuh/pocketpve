/** Queries and mutations of the guest detail screen. Everything lives under
 *  ["pve", "guest", type, vmid, ...] (or ["pve", "nodes", node, ...]) so that runTask's
 *  invalidation of ["pve"] refreshes it. No keepPreviousData across guests: showing
 *  another guest's numbers for a moment would be worse than a skeleton. */
import { useQueries, useQuery } from "@tanstack/react-query";
import type { QueryFunctionContext, UseQueryResult } from "@tanstack/react-query";
import type { Reads } from "./ahead.ts";
import { pve, pvePath } from "./api.ts";
import type { GuestType, PveTask } from "./pve-types.ts";
import { POLL_MS, SLOW_POLL_MS } from "./queries.ts";
import type { RrdTimeframe } from "./queries.ts";
import { storagesSoFar, useNodeStorages } from "./storage-queries.ts";
import type { NodeStorage } from "./storage-queries.ts";
import { needsMaxRows } from "./rrd-stats.ts";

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
  // Under `config`, so that what refreshes the configuration refreshes this too.
  configNow: (g: GuestRef) => [...base(g), "config", "current"] as const,
  pending: (g: GuestRef) => [...base(g), "pending"] as const,
  interfaces: (g: GuestRef) => [...base(g), "interfaces"] as const,
  filesystems: (g: GuestRef) => [...base(g), "filesystems"] as const,
  rrd: (g: GuestRef, timeframe: string) => [...base(g), "rrd", timeframe] as const,
  rrdMax: (g: GuestRef, timeframe: string) => [...base(g), "rrd", timeframe, "max"] as const,
  snapshots: (g: GuestRef) => [...base(g), "snapshots"] as const,
  tasks: (g: GuestRef) => [...base(g), "tasks"] as const,
  backups: (g: GuestRef, storage: string) => [...base(g), "backups", storage] as const,
};

export const guestApi = (g: GuestRef, ...rest: (string | number)[]): string =>
  pvePath("nodes", g.node, g.type, g.vmid, ...rest);

type Opt = GuestRef | undefined;
const ref = (g: Opt): GuestRef => g ?? { node: "", type: "lxc", vmid: 0 };

/** What the hooks below ask, shared with the reads ahead of need (`guestReads`). */
const guestQuery = {
  status: (g: GuestRef) => ({
    queryKey: guestKeys.status(g),
    queryFn: ({ signal }: QueryFunctionContext) => pve.get<GuestStatus>(guestApi(g, "status", "current"), undefined, signal),
  }),
  config: (g: GuestRef) => ({
    queryKey: guestKeys.config(g),
    queryFn: ({ signal }: QueryFunctionContext) => pve.get<GuestConfig>(guestApi(g, "config"), undefined, signal),
  }),
  // `config` answers with the pending changes applied; this is what the guest has now.
  configNow: (g: GuestRef) => ({
    queryKey: guestKeys.configNow(g),
    queryFn: ({ signal }: QueryFunctionContext) => pve.get<GuestConfig>(guestApi(g, "config"), { current: 1 }, signal),
  }),
  pending: (g: GuestRef) => ({
    queryKey: guestKeys.pending(g),
    queryFn: ({ signal }: QueryFunctionContext) => pve.get<PendingEntry[]>(guestApi(g, "pending"), undefined, signal),
  }),
  // A VM's agent often does not answer, which is normal: never retried.
  interfaces: (g: GuestRef) => ({
    queryKey: guestKeys.interfaces(g),
    queryFn: ({ signal }: QueryFunctionContext) =>
      pve.get<unknown>(g.type === "qemu" ? guestApi(g, "agent", "network-get-interfaces") : guestApi(g, "interfaces"), undefined, signal),
    retry: false as const,
  }),
  rrd: (g: GuestRef, timeframe: RrdTimeframe) => ({
    queryKey: guestKeys.rrd(g, timeframe),
    queryFn: ({ signal }: QueryFunctionContext) => pve.get<GuestRrdPoint[]>(guestApi(g, "rrddata"), { timeframe, cf: "AVERAGE" }, signal),
  }),
  snapshots: (g: GuestRef) => ({
    queryKey: guestKeys.snapshots(g),
    queryFn: ({ signal }: QueryFunctionContext) => pve.get<SnapshotInfo[]>(guestApi(g, "snapshot"), undefined, signal),
  }),
  tasks: (g: GuestRef, limit: number) => ({
    queryKey: guestKeys.tasks(g),
    queryFn: ({ signal }: QueryFunctionContext) =>
      pve.get<PveTask[]>(pvePath("nodes", g.node, "tasks"), { vmid: g.vmid, limit, source: "all" }, signal),
  }),
  backups: (g: GuestRef, storage: string) => ({
    queryKey: guestKeys.backups(g, storage),
    queryFn: ({ signal }: QueryFunctionContext) =>
      pve.get<BackupVolume[]>(pvePath("nodes", g.node, "storage", storage, "content"), { content: "backup", vmid: g.vmid }, signal),
  }),
};
const TASKS_SHOWN = 30;

/** What a guest's screen asks for first on one of its tabs (lib/ahead.ts). Its firewall is in
 *  firewall-queries.ts. */
export function guestReads(g: GuestRef, tab: string, running: boolean): Reads {
  const byTab: Record<string, () => Reads> = {
    // A stopped guest says why, from its tasks.
    summary: () => [guestQuery.rrd(g, "hour"), !running && guestQuery.tasks(g, TASKS_SHOWN)],
    metrics: () => [guestQuery.rrd(g, "hour")],
    config: () => [guestQuery.pending(g)],
    firewall: () => [guestQuery.configNow(g)],
    backups: () => backupStorages(storagesSoFar(g.node))?.map((s) => guestQuery.backups(g, s.storage)) ?? [],
    tasks: () => [guestQuery.tasks(g, TASKS_SHOWN)],
  };
  return [
    guestQuery.status(g),
    guestQuery.config(g),
    guestQuery.snapshots(g),
    // Whether a VM can say its addresses takes its configuration.
    running && g.type === "lxc" && guestQuery.interfaces(g),
    ...(byTab[tab]?.() ?? []),
  ];
}

export function useGuestStatus(g: Opt): UseQueryResult<GuestStatus> {
  return useQuery({
    ...guestQuery.status(ref(g)),
    enabled: !!g,
    refetchInterval: POLL_MS,
  });
}

export function useGuestConfig(g: Opt): UseQueryResult<GuestConfig> {
  return useQuery({
    ...guestQuery.config(ref(g)),
    enabled: !!g,
    staleTime: 10_000,
    refetchInterval: 60_000,
  });
}

/** The configuration without pending changes: what the firewall filters by. */
export function useGuestConfigNow(g: Opt): UseQueryResult<GuestConfig> {
  return useQuery({
    ...guestQuery.configNow(ref(g)),
    enabled: !!g,
    staleTime: 10_000,
    refetchInterval: 60_000,
  });
}

export function useGuestPending(g: Opt, enabled = true): UseQueryResult<PendingEntry[]> {
  return useQuery({
    ...guestQuery.pending(ref(g)),
    enabled: !!g && enabled,
    staleTime: 10_000,
    refetchInterval: 60_000,
  });
}

/** Addresses seen inside the guest. qemu needs a responding guest agent: the request
 *  fails otherwise, which is normal, so it is never retried and callers stay quiet. */
export function useGuestInterfaces(g: Opt, enabled: boolean): UseQueryResult<unknown> {
  return useQuery({
    ...guestQuery.interfaces(ref(g)),
    enabled: !!g && enabled,
    staleTime: 10_000,
    refetchInterval: 30_000,
  });
}

/** The filesystems inside a VM, from its guest agent. They fill slowly and a silent agent
 *  takes seconds to say nothing, so: once a minute at most, never retried. */
export function useGuestFilesystems(g: Opt, enabled: boolean): UseQueryResult<unknown> {
  return useQuery({
    queryKey: guestKeys.filesystems(ref(g)),
    queryFn: ({ signal }) => pve.get<unknown>(guestApi(ref(g), "agent", "get-fsinfo"), undefined, signal),
    enabled: !!g && enabled,
    staleTime: 60_000,
    refetchInterval: 60_000,
    retry: false,
  });
}

export function useGuestRrd(g: Opt, timeframe: RrdTimeframe): UseQueryResult<GuestRrdPoint[]> {
  return useQuery({
    ...guestQuery.rrd(ref(g), timeframe),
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

/** The `cf=MAX` rows of a long timeframe, for the peaks beside the charts. No placeholder: the
 *  peaks of another period or guest must not show. */
export function useGuestRrdMax(g: Opt, timeframe: RrdTimeframe): UseQueryResult<GuestRrdPoint[]> {
  const of = ref(g);
  return useQuery({
    queryKey: guestKeys.rrdMax(of, timeframe),
    queryFn: ({ signal }: QueryFunctionContext) => pve.get<GuestRrdPoint[]>(guestApi(of, "rrddata"), { timeframe, cf: "MAX" }, signal),
    enabled: !!g && needsMaxRows(timeframe),
    staleTime: 30_000,
    refetchInterval: 5 * 60_000,
  });
}

export function useGuestSnapshots(g: Opt): UseQueryResult<SnapshotInfo[]> {
  return useQuery({
    ...guestQuery.snapshots(ref(g)),
    enabled: !!g,
    // Snapshots change through tasks, and runTask refreshes every ["pve"] query when one ends.
    staleTime: 10_000,
    refetchInterval: 60_000,
  });
}

export function useGuestTasks(g: Opt): UseQueryResult<PveTask[]> {
  return useQuery({
    ...guestQuery.tasks(ref(g), TASKS_SHOWN),
    enabled: !!g,
    refetchInterval: SLOW_POLL_MS,
    select: (d) => [...d].sort((a, b) => (b.starttime ?? 0) - (a.starttime ?? 0)),
  });
}

export function supportsBackup(s: NodeStorage): boolean {
  return (s.content ?? "").split(",").map((c) => c.trim()).includes("backup");
}
const backupStorages = (list: NodeStorage[] | undefined) => list?.filter((s) => supportsBackup(s) && s.enabled !== 0);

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
  const storages = backupStorages(storagesQ.data);
  const results = useQueries({
    queries: (g ? (storages ?? []) : []).map((s) => ({
      ...guestQuery.backups(ref(g), s.storage),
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
