/** The all-hosts overview (`GET /api/overview`, docs/app-api.md#overview) and Home's view mode. */
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import type { QueryFunctionContext, UseQueryResult } from "@tanstack/react-query";
import { app } from "./api.ts";
import { heldBy, shareHeld } from "./delta.ts";
import { forecastLevel, fullHint } from "./forecast.ts";
import { formatUptime } from "./format.ts";
import { currentHost, useHostId } from "./host.ts";
import type { GuestType } from "./pve-types.ts";
import { POLL_MS, queryClient, readAhead, useSession } from "./queries.ts";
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
  /** Proxmox gave no answer at all, as opposed to refusing. */
  noAnswer?: boolean;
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
  structuralSharing: shareHeld,
  queryFn: (context: QueryFunctionContext) => app.get<Overview>("overview", context.signal, { ...readAhead(context.meta), held: heldBy(context) }),
};

/** The last overview says this host does not answer. False when there is no overview yet. */
export const hostKnownDown = (id: string): boolean => queryClient.getQueryData<Overview>(overviewKey)?.hosts.find((h) => h.id === id)?.ok === false;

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
      soonestFull: { storage: string; node: string; hint: string; level: "normal" | "warn" | "crit" } | null;
    });

export function hostCardView(h: HostSummary): HostCardView {
  if (!h.ok) return h;
  const { guestList: _guests, stoppedOnboot: _stopped, soonestFull, uptime, ...rest } = h;
  const f = soonestFull ? { ...soonestFull, trend: "growing" as const } : undefined;
  const hint = fullHint(f);
  return {
    ...rest,
    uptime: formatUptime(uptime, true),
    soonestFull: soonestFull && hint ? { storage: soonestFull.storage, node: soonestFull.node, hint, level: forecastLevel(f) } : null,
  };
}

export const hostCardViews = (o: Overview): HostCardView[] => o.hosts.map(hostCardView);

/** What a list of hosts shows of each: the dot, the alert count, and in the picker a line of text. */
export interface HostBrief {
  id: string;
  ok: boolean;
  alerts: { open: number; critical: number } | null;
  /** Of a host that answers. */
  guests?: HostUp["guests"];
  rebootRequired?: boolean | null;
}

export const hostBriefs = (o: Overview): HostBrief[] =>
  o.hosts.map((h) => ({
    id: h.id,
    ok: h.ok,
    alerts: h.alerts && { open: h.alerts.open, critical: h.alerts.critical },
    ...(h.ok ? { guests: h.guests, rebootRequired: h.rebootRequired } : {}),
  }));

/** The resolved id of the selected host ("default" on a single-host server). */
export function useCurrentHostId(): string | undefined {
  const me = useSession();
  const id = useHostId();
  return me ? currentHost(me, id)?.id : undefined;
}

/** An in-app path on a given host: `openAlertUrl` switches to it before navigating. */
export const onHost = (path: string, hostId: string): string =>
  `${path}${path.includes("?") ? "&" : "?"}host=${encodeURIComponent(hostId)}`;

/** A host that answers does not know yet whether a stopped guest should have started at boot. */
export const stoppedUnchecked = (overview: Overview): boolean => overview.hosts.some((h) => h.ok && h.stoppedOnboot === null);

export interface AttentionItem {
  key: string;
  hostId: string;
  hostName: string;
  severity: "critical" | "warning";
  title: string;
  /** In-app path with `?host=`. */
  url: string;
  kind: "alert" | "stopped";
  /** When the alert opened (ms); a stopped guest has no time. */
  since?: number;
  /** The title starts with the host's name ("lab needs a reboot"), so nothing need repeat it. */
  namesHost?: boolean;
}

const namesHost = (a: Pick<OverviewAlert, "rule" | "title">, hostName: string): boolean =>
  // Only the alerts about the host itself: elsewhere the first word may be a guest of that name.
  (a.rule === "unreachable" || a.rule === "rebootRequired") && a.title.startsWith(`${hostName} `);

/** Open alerts and stopped start-at-boot guests of every host, critical first. */
export function needsAttention(overview: Overview | undefined): AttentionItem[] {
  const items: AttentionItem[] = [];
  for (const h of overview?.hosts ?? []) {
    for (const a of h.alerts?.items ?? [])
      items.push({ key: `a:${a.id}`, hostId: h.id, hostName: h.name, severity: a.severity, title: a.title, url: a.url, kind: "alert", since: a.firstSeen, namesHost: namesHost(a, h.name) });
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

/** The parts of the "All hosts" subtitle; a narrow screen leaves out the least important
 *  words. `down` is null with every host answering; guests are those of the hosts that do. */
export interface HostsLine {
  hosts: string;
  down: string | null;
  running: string | null;
}

export function hostsLine(overview: Overview): HostsLine {
  const up = overview.hosts.filter((h) => h.ok);
  const down = overview.hosts.length - up.length;
  const total = up.reduce((n, h) => n + h.guests.total, 0);
  return {
    hosts: `${overview.hosts.length} ${overview.hosts.length === 1 ? "host" : "hosts"}`,
    down: down ? `${down} down` : null,
    running: up.length ? `${up.reduce((n, h) => n + h.guests.running, 0)} of ${total}` : null,
  };
}

/* ---------------------------------------------------------------- One host's storages */

export interface RankedStorage {
  storage: string;
  status?: string;
  disk?: number;
  maxdisk?: number;
}

/** The `limit` storages worth a place on Home: unavailable, critical, warned, then the
 *  fullest. Fill counts in steps of 5 % with the name as tie break, so rows do not trade
 *  places while the numbers wobble. */
export function topStorages<T extends RankedStorage>(list: readonly T[], limit: number, level: (s: T) => "normal" | "warn" | "crit"): T[] {
  const rank = (s: T): number => {
    if (s.status !== undefined && s.status !== "available") return 0;
    const l = level(s);
    return l === "crit" ? 1 : l === "warn" ? 2 : 3;
  };
  const step = (s: T) => (s.maxdisk ? Math.round(((s.disk ?? 0) / s.maxdisk) * 20) : -1);
  return [...list].sort((a, b) => rank(a) - rank(b) || step(b) - step(a) || a.storage.localeCompare(b.storage)).slice(0, limit);
}

/* ---------------------------------------------------------------- Home's view mode */

export type HomeView = "all" | "host";

/** In memory: the app opens on "All hosts" (with several hosts) and remembers the choice
 *  until reload. A module store, not component state: the shell remounts screens on a switch. */
const view = createStore<HomeView>("all");
export const useHomeView = (): HomeView => useStore(view);
export const setHomeView = (v: HomeView): void => view.set(v);
