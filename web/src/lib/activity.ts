import { keepPreviousData, useInfiniteQuery, useQuery, useQueryClient, type InfiniteData } from "@tanstack/react-query";
import type { ActivityEvent as StoredEvent, ActivityKind } from "../../../server/src/activity/types.ts";
import { request } from "./api.ts";

export type { ActivityKind };
/** As `/api/activity` answers it: the stored event with its one-line text. */
export type ActivityEvent = StoredEvent & { summary: string };

export interface ActivityPage {
  enabled: boolean;
  events: ActivityEvent[];
  nextBefore: number | null;
}

export interface ActivityFilter {
  host?: string | undefined;
  kind?: ActivityKind | undefined;
  q?: string | undefined;
}

export const KIND_LABEL: Record<ActivityKind, string> = {
  power: "Power",
  config: "Config",
  backup: "Backup",
  console: "Console",
  auth: "Sign-in",
  settings: "Settings",
  alert: "Alerts",
  agent: "Agents",
};
export const ACTIVITY_KINDS = Object.keys(KIND_LABEL) as ActivityKind[];
export const isActivityKind = (v: string | null): v is ActivityKind => v !== null && Object.hasOwn(KIND_LABEL, v);

const PAGE = 50;
const POLL_MS = 15_000;
/** Pages read to catch up before the list starts over from the newest one. */
const MAX_CATCH_UP = 5;

type Loaded = InfiniteData<ActivityPage, number | null>;
type GetPage = (before: number | undefined, limit: number) => Promise<ActivityPage>;

/**
 * What the log holds that the screen does not. Events are only ever added, with ids that go up,
 * so this asks for one and reads on only when that one is new. `restart`: the newest page, to
 * replace what is loaded (too far behind, or not the log that was read). null: nothing new.
 */
export async function newSince(newest: number, enabled: boolean, get: GetPage): Promise<{ add: ActivityEvent[] } | { restart: ActivityPage } | null> {
  const peek = await get(undefined, 1);
  const latest = peek.events[0]?.id ?? 0;
  if (peek.enabled === enabled && latest === newest) return null;
  if (peek.enabled === enabled && newest > 0 && latest > newest) {
    const add: ActivityEvent[] = [];
    let before: number | undefined;
    for (let i = 0; i < MAX_CATCH_UP; i++) {
      const page = await get(before, PAGE);
      add.push(...page.events.filter((e) => e.id > newest));
      if (page.nextBefore === null || page.events.some((e) => e.id <= newest)) return { add };
      before = page.nextBefore;
    }
  }
  return { restart: await get(undefined, PAGE) };
}

const newestOf = (data: Loaded): number => data.pages.find((p) => p.events.length)?.events[0]!.id ?? 0;

/** `add` (newest first) on top of the first page; older pages and where they start stay. */
export function withNew(data: Loaded, add: ActivityEvent[]): Loaded {
  const newest = newestOf(data);
  const [first, ...older] = data.pages;
  return { ...data, pages: [{ ...first!, events: [...add.filter((e) => e.id > newest), ...first!.events] }, ...older] };
}

/** The activity log, newest first; "Load older" fetches the next page. Every 15 s only what is
 *  new is asked for: the loaded pages cannot change. Not per host: the key is outside
 *  ["pve"] / ["host"], so it survives a host switch. */
export function useActivity(filter: ActivityFilter) {
  const queryClient = useQueryClient();
  const key = [filter.host ?? "", filter.kind ?? "", filter.q ?? ""];
  const get = (before: number | undefined, limit: number, signal: AbortSignal) =>
    request<ActivityPage>("GET", "/api/activity", {
      params: { host: filter.host, kind: filter.kind, q: filter.q || undefined, before, limit },
      signal,
    });
  const query = useInfiniteQuery({
    queryKey: ["activity", ...key],
    queryFn: ({ signal, pageParam }) => get(pageParam ?? undefined, PAGE, signal),
    initialPageParam: null as number | null,
    getNextPageParam: (last) => last.nextBefore,
    // Only until a first answer: a refetch here would read every loaded page again.
    refetchInterval: (q) => (q.state.data ? false : POLL_MS),
    refetchOnMount: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    placeholderData: keepPreviousData,
  });
  const data = query.isPlaceholderData ? undefined : query.data;
  useQuery({
    queryKey: ["activity-new", ...key],
    queryFn: async ({ signal }) => {
      const loaded = queryClient.getQueryData<Loaded>(["activity", ...key]);
      if (!loaded) return null;
      const found = await newSince(newestOf(loaded), loaded.pages[0]!.enabled, (before, limit) => get(before, limit, signal));
      if (found)
        queryClient.setQueryData<Loaded>(["activity", ...key], (now) =>
          "restart" in found ? { pages: [found.restart], pageParams: [null] } : now && withNew(now, found.add),
        );
      return null;
    },
    enabled: !!data,
    // The first page is as fresh as it gets when it arrives.
    initialData: null,
    initialDataUpdatedAt: query.dataUpdatedAt,
    staleTime: POLL_MS,
    refetchInterval: POLL_MS,
  });
  return query;
}

/** "Today", "Yesterday", or a short date. */
export function dayLabel(ms: number, nowMs: number): string {
  const key = (t: number) => new Date(t).toDateString();
  if (key(ms) === key(nowMs)) return "Today";
  // By the calendar: a day around a clock change is not 24 hours long.
  const yesterday = new Date(nowMs);
  yesterday.setDate(yesterday.getDate() - 1);
  if (key(ms) === yesterday.toDateString()) return "Yesterday";
  const d = new Date(ms);
  return d.toLocaleDateString(undefined, {
    weekday: "short",
    day: "numeric",
    month: "short",
    year: d.getFullYear() === new Date(nowMs).getFullYear() ? undefined : "numeric",
  });
}

/** Events grouped by local day, keeping their (newest first) order. */
export function groupByDay<T extends { ts: number }>(events: readonly T[]): { key: string; first: number; events: T[] }[] {
  const days: { key: string; first: number; events: T[] }[] = [];
  for (const e of events) {
    const key = new Date(e.ts).toDateString();
    const last = days[days.length - 1];
    if (last?.key === key) last.events.push(e);
    else days.push({ key, first: e.ts, events: [e] });
  }
  return days;
}

/** Field names as shown in the detail sheet. */
export const FIELD_LABEL: Record<string, string> = {
  snapname: "Snapshot",
  vmid: "Guest ID",
  newid: "New ID",
  storage: "Storage",
  target: "Target",
  keys: "Changed",
  method: "Method",
  term: "Console",
  alert: "Alert",
  alertId: "Alert id",
  duration: "Duration",
  name: "Name",
  service: "Service",
  volume: "Volume",
  mode: "Mode",
  command: "Command",
  pushDevice: "Notified device",
  count: "Count",
};
