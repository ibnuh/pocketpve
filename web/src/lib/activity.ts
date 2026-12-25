import { keepPreviousData, useInfiniteQuery } from "@tanstack/react-query";
import { request } from "./api.ts";

/** Mirrors server/src/activity/types.ts. */
export type ActivityKind = "power" | "config" | "backup" | "console" | "auth" | "settings" | "alert" | "agent";

export interface ActivityEvent {
  id: number;
  ts: number;
  kind: ActivityKind;
  action: string;
  ok: boolean;
  status?: number;
  host?: string;
  hostName?: string;
  device?: string;
  session?: string;
  /** Done by an agent token: its name. */
  agent?: string;
  ip?: string;
  method?: string;
  path?: string;
  node?: string;
  guest?: { type: "qemu" | "lxc"; vmid: number; name?: string };
  upid?: string;
  fields?: Record<string, string | number | boolean>;
  error?: string;
  durationS?: number;
  summary: string;
}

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

/** The activity log, newest first; "Load older" fetches the next page. Not per host: the
 *  key is outside ["pve"] / ["host"], so it survives a host switch. */
export function useActivity(filter: ActivityFilter) {
  return useInfiniteQuery({
    queryKey: ["activity", filter.host ?? "", filter.kind ?? "", filter.q ?? ""],
    queryFn: ({ signal, pageParam }) =>
      request<ActivityPage>("GET", "/api/activity", {
        params: { host: filter.host, kind: filter.kind, q: filter.q || undefined, before: pageParam ?? undefined, limit: PAGE },
        signal,
      }),
    initialPageParam: null as number | null,
    getNextPageParam: (last) => last.nextBefore,
    refetchInterval: 15_000,
    placeholderData: keepPreviousData,
  });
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
