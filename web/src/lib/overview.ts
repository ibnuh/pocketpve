/** The all-hosts overview (`GET /api/overview`, docs/app-api.md#overview) and Home's view mode. */
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import type { QueryFunctionContext, UseQueryResult } from "@tanstack/react-query";
import { app } from "./api.ts";
import { forecastLevel, fullHint } from "./forecast.ts";
import { formatUptime } from "./format.ts";
import { currentHost, useHostId } from "./host.ts";
import type { GuestType } from "./pve-types.ts";
import { POLL_MS, useSession } from "./queries.ts";
import { createStore, useStore } from "./store.ts";

export interface Usage {
  used: number;
  total: number;
}

export interface OverviewGuest {
  type: GuestType;
  vmid: number;
  name?: string;
  status: string;
  cpu?: number;
  mem?: number;
  maxmem?: number;
}

export interface OverviewAlert {
  id: string;
  rule: string;
  severity: "warning" | "critical";
  title: string;
  url: string;
  firstSeen: number;
}

/** Alerts that need attention only: acknowledged and snoozed ones are not counted or listed. */
export type HostAlerts = { open: number; critical: number; items: OverviewAlert[] } | null;

export interface HostUp {
  id: string;
  name: string;
  ok: true;
  node: string | null;
  cpu: number | null;
  mem: Usage | null;
  rootfs: Usage | null;
  uptime: number | null;
  guests: { running: number; total: number };
  /** Missing from servers older than this field. */
  nodes?: { online: number; total: number };
  guestList: OverviewGuest[];
  alerts: HostAlerts;
  rebootRequired: boolean | null;
  storages: { storage: string; node: string; used: number; total: number }[];
  stoppedOnboot: { type: GuestType; vmid: number; name?: string }[] | null;
  /** The growing storage that fills up first (hourly forecast); absent from older servers. */
  soonestFull?: { storage: string; node: string; daysTo100: number; full100At: number | null; bytesPerDay: number | null } | null;
}

export interface HostDown {
  id: string;
  name: string;
  ok: false;
  error: string;
  /** Wake-on-LAN is configured (absent from servers without it). */
  wol?: boolean;
  alerts: HostAlerts;
}

export type HostSummary = HostUp | HostDown;

export interface Overview {
  generatedAt: number;
  hosts: HostSummary[];
}

/** Outside ["pve"] and ["host"]: it covers every host, so switching hosts must not drop it
 *  (switch-host.ts removes exactly those two) and `request()` lets it through a switch. */
export const overviewKey = ["overview"] as const;

/** Shared by `useOverview` and the early request at startup, which sets `meta.early`. */
export const overviewQuery = {
  queryKey: overviewKey,
  queryFn: ({ signal, meta }: QueryFunctionContext) => app.get<Overview>("overview", signal, { noAuthRedirect: !!meta?.early }),
};

export function useOverview<T = Overview>(
  options: { enabled?: boolean; interval?: number | false; select?: (data: Overview) => T } = {},
): UseQueryResult<T> {
  const me = useSession();
  const { enabled = true, interval = POLL_MS, select } = options;
  return useQuery({
    ...overviewQuery,
    enabled: enabled && !!me,
    refetchInterval: interval,
    placeholderData: keepPreviousData,
    ...(select ? { select } : {}),
  });
}

/** What a host card draws, nothing else: no guest list, no forecast timestamps, the uptime
 *  as its compact text. Selected per poll, React Query's structural sharing then keeps a
 *  host's view object while none of this changed, so the memoised card skips the render.
 *  Gauge values stay raw (the meter width follows them). */
export type HostCardView =
  | HostDown
  | (Omit<HostUp, "guestList" | "stoppedOnboot" | "soonestFull" | "uptime"> & {
      uptime: string;
      /** The storage that fills up first, when it is under the hint horizon. */
      soonestFull: { storage: string; hint: string; level: "normal" | "warn" | "crit" } | null;
    });

export function hostCardView(h: HostSummary): HostCardView {
  if (!h.ok) return h;
  const { guestList: _guests, stoppedOnboot: _stopped, soonestFull, uptime, ...rest } = h;
  const f = soonestFull ? { ...soonestFull, trend: "growing" as const } : undefined;
  const hint = fullHint(f);
  return {
    ...rest,
    uptime: formatUptime(uptime, true),
    soonestFull: soonestFull && hint ? { storage: soonestFull.storage, hint, level: forecastLevel(f) } : null,
  };
}

export const hostCardViews = (o: Overview): HostCardView[] => o.hosts.map(hostCardView);

/** The resolved id of the selected host ("default" on a single-host server). */
export function useCurrentHostId(): string | undefined {
  const me = useSession();
  const id = useHostId();
  return me ? currentHost(me, id)?.id : undefined;
}

/** An in-app path on a given host: `openAlertUrl` switches to it before navigating. */
export const onHost = (path: string, hostId: string): string =>
  `${path}${path.includes("?") ? "&" : "?"}host=${encodeURIComponent(hostId)}`;

export interface AttentionItem {
  key: string;
  hostId: string;
  hostName: string;
  severity: "critical" | "warning";
  title: string;
  /** In-app path with `?host=`. */
  url: string;
  kind: "alert" | "stopped";
}

/** Open alerts and stopped start-at-boot guests of every host, critical first. */
export function needsAttention(overview: Overview | undefined): AttentionItem[] {
  const items: AttentionItem[] = [];
  for (const h of overview?.hosts ?? []) {
    for (const a of h.alerts?.items ?? [])
      items.push({ key: `a:${a.id}`, hostId: h.id, hostName: h.name, severity: a.severity, title: a.title, url: a.url, kind: "alert" });
    if (!h.ok) continue;
    for (const g of h.stoppedOnboot ?? [])
      items.push({
        key: `g:${h.id}/${g.type}/${g.vmid}`,
        hostId: h.id,
        hostName: h.name,
        severity: "warning",
        title: `${g.name || `${g.type === "qemu" ? "VM" : "CT"} ${g.vmid}`} is stopped but starts at boot`,
        url: onHost(`/guests/${g.type}/${g.vmid}`, h.id),
        kind: "stopped",
      });
  }
  const rank = (i: AttentionItem) => (i.severity === "critical" ? 0 : 1);
  return items.sort((a, b) => rank(a) - rank(b));
}

/* ---------------------------------------------------------------- Home's view mode */

export type HomeView = "all" | "host";

/** In memory: the app opens on "All hosts" (with several hosts) and remembers the choice
 *  until reload. A module store, not component state: the shell remounts screens on a switch. */
const view = createStore<HomeView>("all");
export const useHomeView = (): HomeView => useStore(view);
export const setHomeView = (v: HomeView): void => view.set(v);
