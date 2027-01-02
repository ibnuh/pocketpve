import { QueryClient, focusManager, keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import type { QueryFunctionContext, QueryKey, UseQueryResult } from "@tanstack/react-query";
import { useCallback, useEffect } from "react";
import { ApiError, app, dropEarlyRequests, pve, pvePath, setUnauthorizedHandler } from "./api.ts";
import type { ReadOptions } from "./api.ts";
import { heldBy, shareHeld } from "./delta.ts";
import { currentHost, getHostId, reconcileHost, useHostId, withHost } from "./host.ts";
import { forgetHosts } from "./host-memory.ts";
import type { ClusterStatusItem } from "./node-queries.ts";
import type {
  AuthedMe,
  ClusterResource,
  GuestResource,
  Me,
  NodeRrdPoint,
  NodeStatus,
  PveTask,
  RebootStatus,
  Sensors,
  TempHistory,
  StorageResource,
} from "./pve-types.ts";
import { isGuest, isStorage } from "./pve-types.ts";
import { formatUptime, shortPveVersion } from "./format.ts";
import { withPowerTasks } from "./power-state.ts";
import { forgetTouch, settleLock } from "./lock-pending.ts";
import { neverResend } from "./stuck.ts";
import { clearTrackedTasks } from "./tasks.ts";
import { needsMaxRows } from "./rrd-stats.ts";

/** Live data cadence. React Query pauses interval refetching while the tab is hidden
 *  (refetchIntervalInBackground defaults to false) and refetches on focus/reconnect. */
export const POLL_MS = 5000;
export const SLOW_POLL_MS = 15000;

/** One quick retry for flaky mobile networks; never retry a refusal. */
const retryOnce = (count: number, error: Error): boolean => {
  if (error instanceof ApiError && error.status >= 400 && error.status < 500) return false;
  return count < 1;
};

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // Do not let React Query pause requests on navigator.onLine=false (it is unreliable
      // on phones, and a paused query would leave a spinner instead of an error).
      networkMode: "always",
      staleTime: 2000,
      gcTime: 10 * 60_000,
      retry: retryOnce,
      retryDelay: 800,
      refetchOnWindowFocus: true,
      refetchOnReconnect: true,
    },
    // Mutations hit a production hypervisor: never repeat one automatically.
    mutations: { retry: false, networkMode: "always" },
  },
});

/** Query keys. Later screens add their own under ["pve", ...] so that
 *  `queryClient.invalidateQueries({ queryKey: ["pve"] })` refreshes everything PVE. */
export const qk = {
  me: ["me"] as const,
  resources: ["pve", "cluster", "resources"] as const,
  nodeStatus: (node: string) => ["pve", "nodes", node, "status"] as const,
  nodeRrd: (node: string, timeframe: string) => ["pve", "nodes", node, "rrddata", timeframe] as const,
  clusterTasks: ["pve", "cluster", "tasks"] as const,
  sensors: ["host", "sensors"] as const,
  rebootRequired: ["host", "reboot-required"] as const,
};

/** Everything cached except the session itself. */
const notMe = (q: { queryKey: QueryKey }) => q.queryKey[0] !== "me";

/** Drops everything loaded for the session: every cached answer but `me`, the results of
 *  changes (a new agent token, typed secrets), what is remembered of other hosts, and the
 *  followed tasks. */
export function dropSessionData(client: QueryClient = queryClient): void {
  dropEarlyRequests();
  neverResend();
  void client.cancelQueries({ predicate: notMe });
  client.removeQueries({ predicate: notMe });
  client.getMutationCache().clear();
  forgetHosts();
  clearTrackedTasks();
  forgetTouch();
}

/**
 * Ends the session on this device: signed out, or the cookie expired (a 401). Drops every
 * cached answer except `me` (nothing from the old session stays readable in memory), stops
 * following tasks, shows the login screen at once, and asks `me` again so the login screen
 * gets the server's sign-in options (OIDC button, OIDC_ONLY) instead of a bare placeholder.
 */
export function clearSession(client: QueryClient = queryClient): void {
  dropSessionData(client);
  saveHostsHint(null);
  client.setQueryData<Me>(qk.me, { authenticated: false });
  void client.invalidateQueries({ queryKey: qk.me });
}

setUnauthorizedHandler(() => clearSession());

/** Whether the server had one host or several at the last sign-in: known before `me` answers,
 *  it says which data the first screen will want (lib/early.ts). Nothing sensitive. */
export type HostsHint = "one" | "many";
const HINT_KEY = "pocketpve.hosts";

export function hostsHint(): HostsHint | null {
  try {
    const v = typeof window === "undefined" ? null : window.localStorage.getItem(HINT_KEY);
    return v === "one" || v === "many" ? v : null;
  } catch {
    return null;
  }
}

function saveHostsHint(hint: HostsHint | null): void {
  try {
    if (typeof window === "undefined") return;
    if (hint) window.localStorage.setItem(HINT_KEY, hint);
    else window.localStorage.removeItem(HINT_KEY);
  } catch {
    /* private mode or storage disabled: no early request next time */
  }
}

/** Drops what may have been requested before `me` answered, requests in flight included. */
function dropEarly(client: QueryClient): void {
  const early = (q: { queryKey: QueryKey }) => q.queryKey[0] === "pve" || q.queryKey[0] === "overview";
  void client.cancelQueries({ predicate: early });
  client.removeQueries({ predicate: early });
}

/** Above what the server needs for `me` (it waits 3 s for a host that is down), short enough
 *  that a stalled server soon shows the error screen. */
export const ME_TIMEOUT_MS = 8000;

/** Session + server configuration. Never 401s. The per-host fields (`node`,
 *  `protectedVmids`, `features`, `pve`) are those of the selected host (lib/host.ts). */
async function fetchMe({ signal, client }: QueryFunctionContext): Promise<Me> {
  let me: Me;
  try {
    // A lock the server has not heard of yet comes first, or it would answer "unlocked".
    await settleLock();
    me = await app.get<Me>("auth/me", signal, { timeoutMs: ME_TIMEOUT_MS });
  } catch (error) {
    // First load failed: a stalled early request must not be what Retry waits for.
    if (!client.getQueryData(qk.me)) dropEarly(client);
    throw error;
  }
  if (!me.authenticated) saveHostsHint(null);
  if (!me.authenticated || me.locked) {
    // Nothing loaded before, or asked for early, may stay behind.
    dropSessionData(client);
    return me;
  }
  saveHostsHint((me.hosts?.length ?? 1) > 1 ? "many" : "one");
  // Before any PVE request goes out: drop a stored host id the server does not have.
  const sent = getHostId();
  const before = selectedHostId(client);
  if (me.hosts) reconcileHost(me.hosts.map((h) => h.id));
  // The server was restarted with other hosts, or an early read named the dropped id: what is
  // cached is another host's now. Mounted screens ask again at once.
  if (getHostId() !== sent || (before !== undefined && before !== currentHost(me, sent)?.id)) {
    clearTrackedTasks();
    for (const queryKey of [["pve"], ["host"]]) void client.resetQueries({ queryKey });
  }
  return me;
}

const ME_STALE_MS = 60_000;

const meQuery = {
  queryKey: qk.me,
  queryFn: fetchMe,
  staleTime: ME_STALE_MS,
  // A server that did not answer in time will not on the second try: show the error screen.
  retry: (count: number, error: Error) => !(error instanceof ApiError && error.timedOut) && retryOnce(count, error),
};

/** Starts `auth/me` at startup, while the route chunks are still loading; `useMe` then finds
 *  it in flight or done instead of asking only once the shell renders. */
export function prefetchMe(client: QueryClient = queryClient): Promise<void> {
  return client.prefetchQuery(meQuery);
}

/** The selected host's id, outside React; undefined while signed out or locked. */
export function selectedHostId(client: QueryClient = queryClient): string | undefined {
  const me = client.getQueryData<Me>(qk.me);
  return me?.authenticated && !me.locked ? currentHost(me, getHostId())?.id : undefined;
}

/** `useSession` outside React. */
export function currentSession(client: QueryClient = queryClient): AuthedMe | undefined {
  const data = client.getQueryData<Me>(qk.me);
  const me = data && withHost(data, getHostId());
  return me?.authenticated && !me.locked ? me : undefined;
}

/** `useNodeName` outside React. */
export function selectedNodeName(client: QueryClient = queryClient): string | undefined {
  const me = currentSession(client);
  if (!me) return undefined;
  return me.node ?? client.getQueryData<ClusterResource[]>(qk.resources)?.find((r) => r.type === "node")?.node;
}

/** What a read ahead of need puts in `meta`: `early` for one sent quietly (no sign-out on a
 *  401), `host` for one that goes to another host than the selected one. */
export const readAhead = (meta: QueryFunctionContext["meta"]): ReadOptions => ({
  noAuthRedirect: !!meta?.early,
  ...(typeof meta?.host === "string" ? { host: meta.host } : {}),
});

/* What Home reads, shared by its hooks and the reads ahead of need (early.ts, warm-host.ts). */

export const resourcesQuery = {
  queryKey: qk.resources,
  structuralSharing: shareHeld,
  queryFn: async (context: QueryFunctionContext) => {
    const { signal, meta } = context;
    const rows = await pve.get<ClusterResource[]>("cluster/resources", undefined, signal, { ...readAhead(meta), held: heldBy(context) });
    // Followed tasks are the selected host's, so another host's rows are left alone.
    return meta?.host === undefined ? withPowerTasks(rows) : rows;
  },
};

export const nodeStatusQuery = (node: string) => ({
  queryKey: qk.nodeStatus(node),
  queryFn: ({ signal, meta }: QueryFunctionContext) => pve.get<NodeStatus>(pvePath("nodes", node, "status"), undefined, signal, readAhead(meta)),
});

export const nodeRrdQuery = (node: string, timeframe: RrdTimeframe) => ({
  queryKey: qk.nodeRrd(node, timeframe),
  queryFn: ({ signal, meta }: QueryFunctionContext) =>
    pve.get<NodeRrdPoint[]>(pvePath("nodes", node, "rrddata"), { timeframe, cf: "AVERAGE" }, signal, readAhead(meta)),
});

export const clusterTasksQuery = {
  queryKey: qk.clusterTasks,
  structuralSharing: shareHeld,
  queryFn: (context: QueryFunctionContext) =>
    pve.get<PveTask[]>("cluster/tasks", undefined, context.signal, { ...readAhead(context.meta), held: heldBy(context) }),
};

/** The cluster's name and quorum. */
export const clusterStatusQuery = {
  queryKey: ["pve", "cluster", "status"] as const,
  queryFn: ({ signal, meta }: QueryFunctionContext) => pve.get<ClusterStatusItem[]>("cluster/status", undefined, signal, readAhead(meta)),
};

export const sensorsQuery = {
  queryKey: qk.sensors,
  queryFn: ({ signal, meta }: QueryFunctionContext) => app.get<Sensors>("host/sensors", signal, readAhead(meta)),
};

export const rebootRequiredQuery = {
  queryKey: qk.rebootRequired,
  queryFn: ({ signal }: QueryFunctionContext) => app.get<RebootStatus>("host/reboot-required", signal),
};

export function useMe(): UseQueryResult<Me> {
  const hostId = useHostId();
  return useQuery({
    ...meQuery,
    select: useCallback((me: Me) => withHost(me, hostId), [hostId]),
    refetchInterval: 5 * 60_000,
  });
}

/** `me` for screens behind the login gate (the shell guarantees it is loaded). */
export function useSession(): AuthedMe | undefined {
  const { data } = useMe();
  return data?.authenticated && !data.locked ? data : undefined;
}

/** Guard helper for mutations: why the server would refuse this, or undefined if it is
 *  allowed. Mirrors the server guards in docs/app-api.md:
 *  - READ_ONLY refuses every non-GET under /api/pve, and consoles too.
 *  - PROTECTED_VMIDS refuses every non-GET for that guest EXCEPT creating a snapshot,
 *    cloning it and opening a console: pass kind "snapshot-create", "clone-source" or
 *    "console" for those (a clone's NEW id is checked like any change). */
export function mutationBlock(
  me: AuthedMe | undefined,
  vmid?: number,
  kind: "change" | "snapshot-create" | "clone-source" | "console" = "change",
): string | undefined {
  if (!me) return "Not signed in";
  if (me.readOnly) return "The server is in read-only mode (READ_ONLY=1).";
  if (kind === "console") return undefined;
  if (kind === "change" && vmid !== undefined && me.protectedVmids.includes(vmid))
    return `Guest ${vmid} is protected on the server (PROTECTED_VMIDS): power, config and delete actions are refused. Snapshots and the console still work.`;
  return undefined;
}

/**
 * Keeps one query at most `ms` old while the app is visible, for the shell (connection pill,
 * nav badges). Unlike a `refetchInterval` it never adds a request when a screen already polls
 * the same query faster: it only fetches when the cached answer (or error) is older than `ms`.
 * The query needs an enabled observer (the shell's own `useQuery` with `refetchInterval: false`).
 */
export function useShellPoll(queryKey: QueryKey, ms: number): void {
  const client = useQueryClient();
  const key = JSON.stringify(queryKey);
  useEffect(() => {
    const queryKey = JSON.parse(key) as QueryKey;
    const timer = setInterval(() => void shellPollTick(client, queryKey, ms), shellPollCheckMs(ms));
    return () => clearInterval(timer);
  }, [client, key, ms]);
}

/** How often `useShellPoll` looks at the query's age. */
export const shellPollCheckMs = (ms: number): number => Math.max(1000, Math.round(ms / 3));

/** One check of `useShellPoll`: refetches when the query's last answer is about `ms` old. */
export async function shellPollTick(client: QueryClient, queryKey: QueryKey, ms: number, now = Date.now()): Promise<boolean> {
  if (!focusManager.isFocused()) return false; // hidden: refetchOnWindowFocus catches up on return
  const query = client.getQueryCache().find({ queryKey, exact: true });
  if (!query || query.state.fetchStatus !== "idle") return false;
  const age = now - Math.max(query.state.dataUpdatedAt, query.state.errorUpdatedAt);
  // A little slack, so a check that lands just before the deadline does not wait a round.
  if (age < ms - 1000) return false;
  await client.refetchQueries({ queryKey, exact: true });
  return true;
}

/** THE shared poll: every component reads cluster resources through this one query.
 *  Screens that show live figures from it poll it every POLL_MS. The shell, and screens that only
 *  need names, pass `interval: false`: the shell's `useShellPoll` keeps the answer recent. */
export function useResources<T = ClusterResource[]>(
  select?: (data: ClusterResource[]) => T,
  { interval = POLL_MS, notifyOnChangeProps }: { interval?: number | false; notifyOnChangeProps?: (keyof UseQueryResult)[] } = {},
): UseQueryResult<T> {
  return useQuery({
    ...resourcesQuery,
    refetchInterval: interval,
    ...(notifyOnChangeProps ? { notifyOnChangeProps } : {}),
    placeholderData: keepPreviousData,
    ...(select ? { select } : {}),
  });
}

export const selectGuests = (data: ClusterResource[]): GuestResource[] => data.filter(isGuest);
const selectStorages = (data: ClusterResource[]): StorageResource[] =>
  data.filter(isStorage).sort((a, b) => a.storage.localeCompare(b.storage));

export const useGuests = (): UseQueryResult<GuestResource[]> => useResources(selectGuests);
export const useStorages = (): UseQueryResult<StorageResource[]> => useResources(selectStorages);

/** One guest out of the shared poll (no extra request). */
export function useGuest(type: string | undefined, vmid: number | undefined): GuestResource | undefined {
  return useResources(useCallback((d: ClusterResource[]) => d.find((g): g is GuestResource => isGuest(g) && g.vmid === vmid && g.type === type), [type, vmid])).data;
}

/** Whether this cluster node is offline: nothing on it can be read or controlled. */
export const useNodeOffline = (node: string | undefined): boolean =>
  useResources((d) => d.some((r) => r.type === "node" && r.node === node && r.status === "offline")).data === true;

/** The node the app manages: `me.node`, falling back to the first node PVE reports. Only the
 *  fallback polls: a node the session already names needs no new answers. */
export function useNodeName(): string | undefined {
  const me = useSession();
  const { data } = useResources((d) => d.find((r) => r.type === "node")?.node, { interval: me?.node ? false : POLL_MS });
  return me?.node ?? data ?? undefined;
}

/** One node's live status. Every read reaches Proxmox, so a caller that shows none of the live
 *  numbers passes a longer `interval`, or `false` to read once.
 *  `select` narrows what the caller re-renders on: React Query structurally shares the selected
 *  value, so a poll that changes none of it does not notify. Pass a stable (module-level) one. */
export function useNodeStatus<T = NodeStatus>(
  node: string | undefined,
  select?: (s: NodeStatus) => T,
  { interval = POLL_MS }: { interval?: number | false } = {},
): UseQueryResult<T> {
  return useQuery({
    ...nodeStatusQuery(node ?? ""),
    enabled: !!node,
    refetchInterval: interval,
    placeholderData: keepPreviousData,
    ...(select ? { select } : {}),
  });
}

/** What a node screen's header shows, already formatted: the header re-renders only when
 *  this text changes (uptime in hours/days moves rarely), not on every CPU/memory sample. */
export interface NodeHeadline {
  version: string;
  uptime: string;
  /** "Intel Core i5-8500T", without (R)/(TM) and the "CPU @ …" tail; absent when unknown. */
  cpuModel?: string;
}

export function nodeHeadline(s: NodeStatus): NodeHeadline {
  return {
    version: shortPveVersion(s.pveversion),
    uptime: formatUptime(s.uptime),
    ...(s.cpuinfo?.model ? { cpuModel: s.cpuinfo.model.replace(/\((R|TM)\)/gi, "").replace(/\s+CPU.*$/, "") } : {}),
  };
}

export type RrdTimeframe = "hour" | "day" | "week" | "month" | "year";

export function useNodeRrd(node: string | undefined, timeframe: RrdTimeframe = "hour"): UseQueryResult<NodeRrdPoint[]> {
  return useQuery({
    ...nodeRrdQuery(node ?? "", timeframe),
    enabled: !!node,
    staleTime: 30_000,
    refetchInterval: timeframe === "hour" ? 60_000 : 5 * 60_000,
    placeholderData: keepPreviousData,
  });
}

/** The `cf=MAX` rows of a long timeframe, for the peaks beside the Metrics charts. */
export function useNodeRrdMax(node: string, timeframe: RrdTimeframe): UseQueryResult<NodeRrdPoint[]> {
  return useQuery({
    queryKey: [...qk.nodeRrd(node, timeframe), "max"],
    queryFn: ({ signal }) => pve.get<NodeRrdPoint[]>(pvePath("nodes", node, "rrddata"), { timeframe, cf: "MAX" }, signal),
    enabled: needsMaxRows(timeframe),
    staleTime: 30_000,
    refetchInterval: 5 * 60_000,
  });
}

const sortTasks = (d: PveTask[]): PveTask[] => [...d].sort((a, b) => (b.starttime ?? 0) - (a.starttime ?? 0));

/** Recent tasks of the whole cluster (running ones have no `endtime`/`status`).
 *  The shell's nav badge drives polling with `useShellPoll` (POLL_MS while a non-console task
 *  runs, SLOW_POLL_MS otherwise), so screens that show it pass `interval: false`. */
export function useClusterTasks(options?: { interval?: number | false }): UseQueryResult<PveTask[]>;
/** `select` narrows what the caller renders on, as in `useNodeStatus`. */
export function useClusterTasks<T>(options: { interval?: number | false; select: (tasks: PveTask[]) => T }): UseQueryResult<T>;
export function useClusterTasks<T>({ interval = POLL_MS, select }: { interval?: number | false; select?: (tasks: PveTask[]) => T } = {}): UseQueryResult<T | PveTask[]> {
  return useQuery<PveTask[], Error, T | PveTask[]>({
    ...clusterTasksQuery,
    refetchInterval: interval,
    placeholderData: keepPreviousData,
    // Stable, so the sort runs once per answer instead of on every render of every observer.
    select: select ?? sortTasks,
  });
}

export function useClusterStatus(): UseQueryResult<ClusterStatusItem[]> {
  return useQuery({ ...clusterStatusQuery, staleTime: 60_000, refetchInterval: 60_000, placeholderData: keepPreviousData });
}

export function useSensors(): UseQueryResult<Sensors> {
  const me = useSession();
  return useQuery({
    ...sensorsQuery,
    enabled: !!me?.features.sensors,
    refetchInterval: SLOW_POLL_MS,
    placeholderData: keepPreviousData,
  });
}

/** Temperature history PocketPVE samples itself (Proxmox keeps none). */
export function useTempHistory(timeframe: string, enabled = true): UseQueryResult<TempHistory> {
  const me = useSession();
  return useQuery({
    queryKey: [...qk.sensors, "history", timeframe],
    queryFn: ({ signal }) => app.get<TempHistory>(`host/sensors/history?timeframe=${encodeURIComponent(timeframe)}`, signal),
    enabled: enabled && !!me?.features.sensors,
    staleTime: 30_000,
    refetchInterval: timeframe === "hour" || timeframe === "day" ? 60_000 : 5 * 60_000,
    placeholderData: keepPreviousData,
  });
}

/** Whether the host needs a reboot (newer kernel installed, or Debian's reboot-required flag). */
export function useRebootRequired(): UseQueryResult<RebootStatus> {
  const me = useSession();
  return useQuery({
    ...rebootRequiredQuery,
    enabled: !!me,
    staleTime: 60_000,
    refetchInterval: 5 * 60_000,
    placeholderData: keepPreviousData,
  });
}

export function isRunningTask(t: PveTask): boolean {
  // Observed on PVE 9.2: nodes/{node}/tasks (source=active|all) lists a running task with
  // status "RUNNING"; cluster/tasks lists it without a status.
  return !t.endtime && (!t.status || t.status === "RUNNING");
}
export function isFailedTask(t: PveTask): boolean {
  return !!t.status && t.status !== "OK" && t.status !== "RUNNING" && !/^WARNINGS/i.test(t.status);
}
/** Console sessions are tasks in PVE; they are noise in "what went wrong" summaries. */
export function isConsoleTask(t: Pick<PveTask, "type">): boolean {
  return t.type === "vncproxy" || t.type === "vncshell" || t.type === "spiceproxy" || t.type === "termproxy";
}
