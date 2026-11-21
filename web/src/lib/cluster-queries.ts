/**
 * Hooks for clusters (see cluster.ts for the parsing). Nothing here asks PVE for anything
 * cluster-only on a standalone node: HA queries need more than one node, Ceph needs more than
 * one node or a Ceph storage. Endpoints that may simply not exist (Ceph without Ceph, HA
 * rules on PVE 8, HA groups on PVE 9) answer `null` instead of an error: PVE's refusal is
 * the answer, cached for the session and kept under a ["host", ...] key so a finished task
 * (which refreshes every ["pve"] query) does not ask again. One 500 in the server log per
 * session, not one per screen.
 */
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import type { Query, UseQueryResult } from "@tanstack/react-query";
import { ApiError, pve, pvePath } from "./api.ts";
import {
  hasCephStorage,
  nodeChoices,
  nodeRows,
  parseCephPools,
  parseCephStatus,
  parseHaGroups,
  parseHaResources,
  parseHaRules,
  parseHaStatus,
  parseMigratePrecheck,
  pickNode,
} from "./cluster.ts";
import type { CephPool, CephStatus, HaResource, HaRule, HaStatus, MigratePrecheck, NodeChoice } from "./cluster.ts";
import type { ClusterStatusItem } from "./node-queries.ts";
import type { GuestType, NodeResource } from "./pve-types.ts";
import { useResources, useSession } from "./queries.ts";

const MIN = 60_000;

/** Poll while it works; after an error stay quiet until something else refetches. */
function pollOk<T>(ms: number) {
  return (q: Query<T, Error, T, readonly unknown[]>): number | false => (q.state.status === "error" ? false : ms);
}

/** Every node of the host's cluster (one on a standalone install), sorted by name. */
export function useNodes(): NodeResource[] | undefined {
  return useResources(nodeRows).data;
}

/** Name and status only, for screens that just pick a node or show whether it is online. */
export function useNodeChoices(): NodeChoice[] | undefined {
  return useResources(nodeChoices).data;
}

/** More than one node: the switch for every piece of cluster UI. */
export function useIsCluster(): boolean {
  return useResources((d) => d.filter((r) => r.type === "node").length > 1).data ?? false;
}

/**
 * The node PVE_URL points at, i.e. the one behind SSH_TARGET (node shell, sensors, upgrade,
 * reboot check). `me.node` is null when the host was slow to answer /me; then cluster/status
 * says which node is `local`.
 */
export function useLocalNode(): string | undefined {
  const me = useSession();
  // Same key and request as useClusterStatus(), but only asked when /me has no node.
  const status = useQuery({
    queryKey: ["pve", "cluster", "status"],
    queryFn: ({ signal }) => pve.get<ClusterStatusItem[]>("cluster/status", undefined, signal),
    enabled: !!me && !me.node,
    staleTime: MIN,
  });
  return me?.node ?? status.data?.find((x) => x.type === "node" && x.local)?.name ?? undefined;
}

const EMPTY_NODES: NodeChoice[] = [];

/** The node a node-level screen shows: `?node=` when the cluster has it, else the local node. */
export function useSelectedNode(requested: string | null | undefined): {
  node: string | undefined;
  local: string | undefined;
  isLocal: boolean;
  nodes: NodeChoice[];
} {
  const nodes = useNodeChoices() ?? EMPTY_NODES;
  const local = useLocalNode();
  const node = pickNode(requested, nodes, local);
  // With a single node there is nothing else it could be: treat it as local even before /me knows.
  return { node, local, isLocal: !!node && (node === local || (!local && nodes.length <= 1)), nodes };
}

/** HA status and resources exist on every PVE: errors are real errors, polling stops on one. */
function useClusterRead<T>(path: string[], parse: (d: unknown) => T, enabled: boolean, interval = MIN): UseQueryResult<T> {
  return useQuery({
    queryKey: ["pve", ...path],
    queryFn: async ({ signal }) => parse(await pve.get<unknown>(pvePath(...path), undefined, signal)),
    enabled,
    retry: false,
    staleTime: 30_000,
    refetchInterval: pollOk<T>(interval),
    refetchOnWindowFocus: (q) => q.state.status !== "error",
    placeholderData: keepPreviousData,
  });
}

/** PVE answered, and the answer is "this does not exist here" (500 "binary not installed",
 *  501 no such method, 400/403/404). Unreachable or timed out (502/504, network) is not. */
export const isAbsent = (e: unknown): boolean => e instanceof ApiError && e.status >= 400 && e.status <= 501 && e.status !== 401;

/** An endpoint that may not exist: `null` when PVE says so, then never asked again this session. */
function useMaybe<T>(path: string[], parse: (d: unknown) => T, enabled: boolean, interval: number): UseQueryResult<T | null> {
  return useQuery<T | null, Error, T | null, readonly unknown[]>({
    queryKey: ["host", "maybe", ...path],
    queryFn: async ({ signal }) => {
      try {
        return parse(await pve.get<unknown>(pvePath(...path), undefined, signal));
      } catch (e) {
        if (isAbsent(e)) return null;
        throw e;
      }
    },
    enabled,
    retry: false,
    staleTime: (q) => (q.state.data === null ? Infinity : 30_000),
    refetchInterval: (q) => (q.state.data === null || q.state.status === "error" ? false : interval),
    refetchOnWindowFocus: (q) => q.state.data !== null && q.state.status !== "error",
    placeholderData: keepPreviousData,
  });
}

export const useHaStatus = (enabled: boolean): UseQueryResult<HaStatus> =>
  useClusterRead(["cluster", "ha", "status", "current"], parseHaStatus, enabled, 15_000);
export const useHaResources = (enabled: boolean): UseQueryResult<HaResource[]> =>
  useClusterRead(["cluster", "ha", "resources"], parseHaResources, enabled);

/** HA rules (PVE 9), or the HA groups on PVE 8, which has no rules endpoint. Groups are only
 *  asked for once rules failed: on PVE 9 they answer 500 ("migrated to rules"). */
export function useHaRules(enabled: boolean): { data: HaRule[] | undefined; isLoading: boolean } {
  const rules = useMaybe(["cluster", "ha", "rules"], parseHaRules, enabled, 5 * MIN);
  const groups = useMaybe(["cluster", "ha", "groups"], parseHaGroups, enabled && rules.data === null, 5 * MIN);
  return { data: rules.data ?? groups.data ?? undefined, isLoading: rules.isLoading || groups.isLoading };
}

/** Whether to ask for Ceph at all. */
export function useMayHaveCeph(): boolean {
  const cluster = useIsCluster();
  const storage = useResources(hasCephStorage).data ?? false;
  return cluster || storage;
}

/** `cluster/ceph/status`; an error ("binary not installed: /usr/bin/ceph-mon") means no Ceph. */
export const useCephStatus = (enabled: boolean): UseQueryResult<CephStatus | null> =>
  useMaybe(["cluster", "ceph", "status"], parseCephStatus, enabled, 30_000);

export const useCephPools = (node: string | undefined, enabled: boolean): UseQueryResult<CephPool[] | null> =>
  useMaybe(["nodes", node ?? "", "ceph", "pool"], parseCephPools, enabled && !!node, MIN);

/** `GET nodes/<n>/(qemu|lxc)/<vmid>/migrate`: what could stop a migration. Containers only
 *  have it since PVE 9; an error there just means no precheck. */
export function useMigratePrecheck(g: { node: string; type: GuestType; vmid: number } | undefined): UseQueryResult<MigratePrecheck> {
  return useQuery({
    queryKey: ["pve", "nodes", g?.node ?? "", g?.type ?? "", g?.vmid ?? 0, "migrate"],
    queryFn: async ({ signal }) =>
      parseMigratePrecheck(await pve.get<unknown>(pvePath("nodes", g?.node ?? "", g?.type ?? "", g?.vmid ?? 0, "migrate"), undefined, signal)),
    enabled: !!g,
    retry: false,
    staleTime: 10_000,
    refetchOnWindowFocus: false,
  });
}
