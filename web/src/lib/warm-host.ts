/** Loads the Home of the other hosts ahead of need, so that the first switch to one draws its
 *  numbers at once, like every later one (lib/host-memory.ts keeps them).
 *
 *  Quietly: a host the overview calls down is left alone, a failure is ignored, and at most
 *  two reads run at a time in the background, because a browser has few connections to one
 *  server and the screen in use comes first. */
import { focusManager } from "@tanstack/react-query";
import type { QueryFunctionContext, QueryKey } from "@tanstack/react-query";
import { pve } from "./api.ts";
import { forecastQuery } from "./forecast.ts";
import { answerTime, forgetHost, keepAnswer, memoryGeneration, putOutdated } from "./host-memory.ts";
import { hostKnownDown, overviewKey } from "./overview.ts";
import { isNode } from "./pve-types.ts";
import type { ClusterResource, HostInfo, Me } from "./pve-types.ts";
import { clusterTasksQuery, nodeRrdQuery, nodeStatusQuery, qk, queryClient, readAhead, resourcesQuery, selectedHostId, sensorsQuery } from "./queries.ts";

interface Read {
  queryKey: QueryKey;
  queryFn: (context: QueryFunctionContext) => Promise<unknown>;
}

/** Answers younger than this are not read again on a press. */
const FRESH_MS = 10_000;
/** How often the background refreshes what is kept, well inside MEMORY_MS. */
export const WARM_EVERY_MS = 4 * 60_000;
/** Lets the first screen load before anything else is asked for. */
const START_MS = 1000;
const TIMEOUT_MS = 10_000;
const BACKGROUND_LANES = 2;
/** With more hosts than this only a press loads ahead. */
const MAX_HOSTS = 6;

const warming = new Set<string>();

/** Reads one answer of `host` and puts it where a switch finds it. */
async function readFor(host: string, { queryKey, queryFn }: Read, signal: AbortSignal): Promise<unknown> {
  const generation = memoryGeneration();
  const data = await queryFn({ client: queryClient, queryKey, signal, meta: { early: true, host } });
  // Signed out or locked meanwhile: nothing may stay behind.
  if (generation !== memoryGeneration()) return undefined;
  const at = Date.now();
  // Switched to it meanwhile: its screen is waiting for exactly this.
  if (selectedHostId() !== host) keepAnswer(host, queryKey, data, at);
  else if (queryClient.getQueryData(queryKey) === undefined) putOutdated(queryClient, { queryKey, data, at });
  return data;
}

const sessionHosts = (): HostInfo[] => {
  const me = queryClient.getQueryData<Me>(qk.me);
  return me?.authenticated && !me.locked ? (me.hosts ?? []) : [];
};

/** Loads what the Home of a host shows, `lanes` reads at a time: on the press that precedes
 *  the tap, and in the background. Never rejects. */
export async function warmHost(id: string, { maxAge = FRESH_MS, lanes = Infinity }: { maxAge?: number; lanes?: number } = {}): Promise<void> {
  const host = sessionHosts().find((h) => h.id === id);
  if (!host || warming.has(id) || hostKnownDown(id)) return;
  if (id === selectedHostId()) return warmSelected(host, maxAge);
  if (Date.now() - answerTime(id, qk.resources) < maxAge) return;
  warming.add(id);
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), TIMEOUT_MS);
  try {
    // First and alone: it names the node when the server does not, and tells whether the host answers.
    const resources = (await readFor(id, resourcesQuery, abort.signal)) as ClusterResource[] | undefined;
    const queue = resources ? homeReads(host, resources) : [];
    const lane = async () => {
      for (let read = queue.shift(); read; read = queue.shift()) await readFor(id, read, abort.signal).catch(() => {});
    };
    await Promise.all(Array.from({ length: Math.min(lanes, queue.length) }, lane));
  } catch {
    // It does not answer: its screen must say so, not show what it was.
    forgetHost(id);
  } finally {
    clearTimeout(timer);
    warming.delete(id);
  }
}

/** The cluster's name and quorum: the same entry as `useClusterStatus` (node-queries.ts, which
 *  is too large to load at startup for this). */
const clusterStatusQuery: Read = {
  queryKey: ["pve", "cluster", "status"],
  queryFn: ({ signal, meta }) => pve.get("cluster/status", undefined, signal, readAhead(meta)),
};

/** Everything on Home besides the resources. */
function homeReads(host: HostInfo, resources: ClusterResource[]): Read[] {
  const nodes = resources.filter(isNode);
  const node = host.node ?? nodes[0]?.node;
  return [
    ...(node ? [nodeStatusQuery(node), nodeRrdQuery(node, "hour")] : []),
    ...(nodes.length > 1 ? [clusterStatusQuery] : []),
    clusterTasksQuery,
    ...(host.features.sensors ? [sensorsQuery] : []),
    forecastQuery,
  ];
}

/** The selected host, seen from "All hosts": its answers go straight into the cache. */
async function warmSelected(host: HostInfo, maxAge: number): Promise<void> {
  const ahead = (read: Read) => queryClient.prefetchQuery({ ...read, staleTime: maxAge, retry: false });
  await ahead(resourcesQuery);
  await Promise.all(homeReads(host, queryClient.getQueryData<ClusterResource[]>(qk.resources) ?? []).map(ahead));
}

/** Keeps every host's Home loaded while the app is visible. Returns the function that stops it. */
export function keepHostsWarm(): () => void {
  let timer: ReturnType<typeof setTimeout>;
  let stopped = false;
  const run = async () => {
    clearTimeout(timer);
    // Which hosts are down comes from the overview: wait for it.
    const known = queryClient.getQueryData(overviewKey) !== undefined;
    if (known && focusManager.isFocused()) {
      const hosts = sessionHosts();
      if (hosts.length <= MAX_HOSTS)
        for (const host of hosts) {
          if (stopped) return;
          await warmHost(host.id, { maxAge: WARM_EVERY_MS / 2, lanes: BACKGROUND_LANES });
        }
    }
    clearTimeout(timer);
    if (!stopped) timer = setTimeout(run, known ? WARM_EVERY_MS : START_MS);
  };
  timer = setTimeout(run, START_MS);
  const off = focusManager.subscribe((focused) => {
    if (!focused || stopped) return;
    clearTimeout(timer);
    timer = setTimeout(run, START_MS);
  });
  return () => {
    stopped = true;
    clearTimeout(timer);
    off();
  };
}
