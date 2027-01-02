/** Whether the selected host gives no answer: the one place that decides it. */
import { ApiError } from "./api.ts";
import { getHostId, useHostId, currentHost } from "./host.ts";
import { useOverview, type Overview } from "./overview.ts";
import type { HostInfo } from "./pve-types.ts";
import { qk, queryClient, useResources, useSession } from "./queries.ts";
import { createStore, useStore } from "./store.ts";

/** The last read of the resources that got no answer. Kept here because a query without data
 *  forgets its error each time it asks again. */
const unanswered = createStore<{ host: string | null } | null>(null);

queryClient.getQueryCache().subscribe((event) => {
  const key = event.query.queryKey;
  if (key.length !== qk.resources.length || !qk.resources.every((part, i) => key[i] === part)) return;
  if (event.type === "removed") return unanswered.set(null);
  if (event.type !== "updated") return;
  const { action } = event;
  if (action.type === "success") unanswered.set(null);
  else if ((action.type === "failed" || action.type === "error") && action.error instanceof ApiError && action.error.code) unanswered.set({ host: getHostId() });
});

/** How many blocks that say so are on screen: the dock need not say it again. */
export const blocksShown = createStore(0);

const loaded = () => true;

export interface HostDownState {
  host: HostInfo;
  /** There are answers from before: they stay on screen, marked stale. */
  cached: boolean;
}

/** The selected host when it gives no answer, else null. A refusal (bad token, missing
 *  permission) is an answer. */
export function useHostDown(): HostDownState | null {
  const me = useSession();
  const id = useHostId();
  const host = me ? currentHost(me, id) : undefined;
  const silent = (o: Overview) => o.hosts.some((h) => h.id === host?.id && !h.ok && !!h.noAnswer);
  const overview = useOverview({ enabled: (me?.hosts?.length ?? 0) > 1, interval: false, select: silent }).data === true;
  const failed = useStore(unanswered);
  const cached = useResources(loaded, { interval: false }).data === true;
  return host && (overview || (failed !== null && failed.host === id)) ? { host, cached } : null;
}
