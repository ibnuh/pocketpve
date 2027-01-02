/** Alerts (`/api/alerts`) and Web Push on this device. See docs/app-api.md#alerts. */
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { QueryFunctionContext, UseQueryResult } from "@tanstack/react-query";
import { useEffect } from "react";
import type { AlertSettings, Mute, RuleId, Severity } from "../../../server/src/alerts/types.ts";
import { app, request } from "./api.ts";
import { sameSession } from "./host-memory.ts";
import { takeHostParam } from "./host.ts";
import { useSession } from "./queries.ts";
import { setHomeView } from "./overview.ts";
import { switchHost } from "./switch-host.ts";

export type { AlertSettings, Mute, RuleId, Severity };

export interface Alert {
  id: string;
  rule: RuleId;
  severity: Severity;
  title: string;
  body: string;
  /** Path inside the app, with `?host=<id>` of the Proxmox host it is about. */
  url: string;
  /** Host id and display name (several hosts: HOSTS_FILE). */
  host: string;
  hostName: string;
  /** Epoch milliseconds. */
  firstSeen: number;
  resolvedAt: number | null;
  /** Acknowledged: listed apart, not counted, not pushed (unless it escalates). */
  ackedAt: number | null;
  /** Snoozed until: not counted and silent until then. */
  snoozedUntil: number | null;
  closedBy: "dismissed" | "muted" | null;
  /** An event (failed task, SMART errors rising) that can be dismissed. */
  event: boolean;
  /** "Mute this subject" applies; `subjectLabel` names it. */
  mutable: boolean;
  subjectLabel: string | null;
}

export interface AlertList {
  /** Only the alerts that count: unresolved, not acknowledged, not snoozed. */
  open: Alert[];
  acknowledged: Alert[];
  snoozed: Alert[];
  recent: Alert[];
  checkedAt: number | null;
  pveReachable: boolean;
  /** `open`/`critical`: alerts that count, per host. */
  hosts: { id: string; name: string; reachable: boolean; checkedAt: number | null; open: number; critical: number }[];
}

/**
 * Why an empty list of open alerts is not an all-clear, or null when it is one: a host that does
 * not answer (nothing new is seen there) or one that was not checked since the server started.
 * `hostId` "all": every host.
 */
export function notAllClear(data: Pick<AlertList, "hosts">, hostId: string): { title: string; description: string } | null {
  const hosts = data.hosts.filter((h) => hostId === "all" || h.id === hostId);
  const down = hosts.filter((h) => !h.reachable);
  const who = data.hosts.length > 1 ? down.map((h) => h.name).join(", ") : "Proxmox";
  if (down.length)
    return {
      title: `${who} ${down.length > 1 ? "are" : "is"} not answering`,
      description: "Nothing new can be seen there until it answers again.",
    };
  if (hosts.some((h) => h.checkedAt === null))
    return { title: "Not checked yet", description: "PocketPVE checks every minute. The first check is still to come." };
  return null;
}

/** The values a rule offers plus the one it has: the API takes others, and a list without it
 *  would show its first entry instead. */
export const withCurrent = (values: number[], current: number): number[] => (values.includes(current) ? values : [...values, current].sort((a, b) => a - b));

export type SettingsPatch = {
  [K in keyof AlertSettings]?: AlertSettings[K] extends unknown[] ? AlertSettings[K] : AlertSettings[K] extends object ? Partial<AlertSettings[K]> : AlertSettings[K];
} & { /** Takes one mute out, leaving those added since the list was read. */ unmute?: Pick<Mute, "host" | "rule" | "subject"> };

/** Outside ["pve"]: invalidating PVE data must not refetch these. */
export const alertKeys = {
  list: ["alerts", "list"] as const,
  settings: ["alerts", "settings"] as const,
  key: ["alerts", "push-key"] as const,
  device: ["alerts", "device"] as const,
};

export function useAlerts(): UseQueryResult<AlertList> {
  const me = useSession();
  return useQuery({
    queryKey: alertKeys.list,
    queryFn: ({ signal }) => app.get<AlertList>("alerts", signal),
    enabled: !!me,
    refetchInterval: 30_000,
    placeholderData: keepPreviousData,
  });
}

/** Alerts that count (`open`: not acknowledged, not snoozed), for the nav badge; also
 *  mirrored on the installed app's icon where supported. */
export function useOpenAlertCount(): { count: number; critical: boolean } {
  const open = useAlerts().data?.open ?? [];
  const count = open.length;
  useEffect(() => {
    const nav = navigator as Navigator & { setAppBadge?: (n?: number) => Promise<void>; clearAppBadge?: () => Promise<void> };
    if (count > 0) void nav.setAppBadge?.(count).catch(() => {});
    else void nav.clearAppBadge?.().catch(() => {});
  }, [count]);
  return { count, critical: open.some((a) => a.severity === "critical") };
}

export const alertSettingsQuery = {
  queryKey: alertKeys.settings,
  queryFn: ({ signal }: QueryFunctionContext) => app.get<AlertSettings>("alerts/settings", signal),
};

export function useAlertSettings(): UseQueryResult<AlertSettings> {
  return useQuery({ ...alertSettingsQuery, staleTime: 60_000 });
}

export function useUpdateAlertSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (patch: SettingsPatch) => request<AlertSettings>("PUT", "/api/alerts/settings", { body: patch }),
    onMutate: sameSession,
    onSuccess: (s, _v, current) => {
      if (current()) qc.setQueryData(alertKeys.settings, s);
      void qc.invalidateQueries({ queryKey: alertKeys.list });
    },
  });
}

export type SnoozeDuration = "1h" | "8h" | "1d" | "1w";
export const SNOOZE_OPTIONS: { value: SnoozeDuration; label: string; ms: number }[] = [
  { value: "1h", label: "1 hour", ms: 3600_000 },
  { value: "8h", label: "8 hours", ms: 8 * 3600_000 },
  { value: "1d", label: "1 day", ms: 24 * 3600_000 },
  { value: "1w", label: "1 week", ms: 7 * 24 * 3600_000 },
];

export type AlertAction = { type: "ack" | "unack" | "unsnooze" | "dismiss" | "mute" } | { type: "snooze"; duration: SnoozeDuration };

/** Acknowledge, snooze, dismiss or mute one alert; refreshes the list (and settings after a mute). */
export function useAlertAction() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ alert, action }: { alert: Alert; action: AlertAction }) =>
      request<unknown>("POST", `/api/alerts/${action.type}`, { body: action.type === "snooze" ? { id: alert.id, duration: action.duration } : { id: alert.id } }),
    onSuccess: (_r, { action }) => {
      void qc.invalidateQueries({ queryKey: alertKeys.list });
      if (action.type === "mute") void qc.invalidateQueries({ queryKey: alertKeys.settings });
    },
  });
}

/* ------------------------------------------------------------------ push on this device */

export type PushSupport =
  /** Push can be enabled here. */
  | "ok"
  /** iPhone/iPad in a Safari tab: push needs the app on the home screen (iOS 16.4+). */
  | "ios-install"
  /** Plain http: push (and service workers) need HTTPS or localhost. */
  | "insecure"
  /** The service worker is not running (development server, or it failed to register). */
  | "no-worker"
  /** The browser has no Push API. */
  | "unsupported";

const isIos = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const isStandalone = () =>
  window.matchMedia?.("(display-mode: standalone)").matches || (navigator as Navigator & { standalone?: boolean }).standalone === true;

export function pushSupport(hasWorker: boolean): PushSupport {
  if (!window.isSecureContext) return "insecure";
  const api = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
  if (isIos() && (!isStandalone() || !api)) return "ios-install";
  if (!api) return "unsupported";
  if (!hasWorker) return "no-worker";
  return "ok";
}

export function base64UrlToBytes(s: string): Uint8Array<ArrayBuffer> {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4);
  const bin = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function sameKey(a: ArrayBuffer | null | undefined, publicKey: string): boolean {
  if (!a) return false;
  const want = base64UrlToBytes(publicKey);
  const got = new Uint8Array(a);
  return got.length === want.length && got.every((b, i) => b === want[i]);
}

async function registration(): Promise<ServiceWorkerRegistration | undefined> {
  if (!("serviceWorker" in navigator)) return undefined;
  return navigator.serviceWorker.getRegistration("/").catch(() => undefined);
}

/** A device the server pushes to. */
export interface PushDevice {
  id: string;
  device: string;
  /** Epoch ms; 0 when unknown. */
  createdAt: number;
  current: boolean;
}

export interface DeviceState {
  support: PushSupport;
  permission: NotificationPermission | "unsupported";
  /** This browser has a subscription and the server knows it. */
  subscribed: boolean;
  /** How many devices the server pushes to. */
  devices: number;
  list: PushDevice[];
}

/** Push state of this device (browser subscription checked against the server). */
export const devicePushQuery = {
  queryKey: alertKeys.device,
  queryFn: async (): Promise<DeviceState> => {
    const reg = await registration();
    const support = pushSupport(!!reg);
    const permission = "Notification" in window ? Notification.permission : "unsupported";
    const sub = support === "ok" && reg ? await reg.pushManager.getSubscription().catch(() => null) : null;
    const status = await request<{ subscribed: boolean; devices: number; list: PushDevice[] }>("POST", "/api/alerts/push/status", {
      body: sub ? { endpoint: sub.endpoint } : {},
    });
    return { support, permission, subscribed: !!sub && status.subscribed, devices: status.devices, list: status.list };
  },
};

export function useDevicePush(): UseQueryResult<DeviceState> {
  return useQuery({ ...devicePushQuery, staleTime: 30_000 });
}

/** The VAPID key is fetched ahead of the tap, so the tap can ask for permission first thing. */
export function usePushKey(enabled: boolean): UseQueryResult<string> {
  return useQuery({
    queryKey: alertKeys.key,
    queryFn: ({ signal }) => app.get<{ publicKey: string }>("alerts/push/key", signal).then((r) => r.publicKey),
    enabled,
    staleTime: Infinity,
  });
}

/**
 * Call straight from a tap handler: the permission prompt must be the first await, while the
 * tap still counts as a user gesture (Safari is strict about it).
 */
export async function enablePush(publicKey: string): Promise<void> {
  const permission = await Notification.requestPermission();
  if (permission !== "granted")
    throw new Error(permission === "denied" ? "Notifications are blocked for this site. Allow them in the browser or system settings." : "Permission was not granted.");
  const reg = await registration();
  if (!reg) throw new Error("The service worker is not running. Reload the app and try again.");
  let sub = await reg.pushManager.getSubscription();
  // The server's key changed (new DATA_DIR): the old subscription can never be used again.
  if (sub && !sameKey(sub.options.applicationServerKey, publicKey)) {
    await sub.unsubscribe().catch(() => {});
    sub = null;
  }
  sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: base64UrlToBytes(publicKey) });
  await request("POST", "/api/alerts/push/subscription", { body: sub.toJSON() });
}

export async function disablePush(): Promise<void> {
  const sub = await (await registration())?.pushManager.getSubscription();
  if (!sub) return;
  await request("DELETE", "/api/alerts/push/subscription", { body: { endpoint: sub.endpoint } }).catch(() => {});
  await sub.unsubscribe();
}

/** Ends another device's notifications, or this one's (then the browser forgets its subscription too). */
export async function removePushDevice(d: PushDevice): Promise<void> {
  await request("DELETE", `/api/alerts/push/devices/${encodeURIComponent(d.id)}`);
  if (d.current) await forgetPush().catch(() => {});
}

export async function removeAllPushDevices(): Promise<void> {
  await request("DELETE", "/api/alerts/push/devices");
  await forgetPush().catch(() => {});
}

/** After signing out: no more notifications on this device. The push service then tells the
 *  server that the subscription is gone. */
export async function forgetPush(): Promise<void> {
  const sub = await (await registration())?.pushManager.getSubscription();
  await sub?.unsubscribe();
}

export async function sendTestPush(): Promise<{ sent: number; failed: number; removed: number }> {
  const sub = await (await registration())?.pushManager.getSubscription();
  return request("POST", "/api/alerts/test", { body: sub ? { endpoint: sub.endpoint } : {} });
}

/** A link inside this app as the browser would read it, or null: `/\host` and `/<tab>/host`
 *  begin with a slash and still lead to another site. */
export function inAppPath(url: string, origin: string): string | null {
  if (!url.startsWith("/")) return null;
  try {
    const u = new URL(url, origin);
    return u.origin === origin && !u.pathname.startsWith("//") ? u.pathname + u.search + u.hash : null;
  } catch {
    return null;
  }
}

/** Opens an alert's in-app link: switches to the host named by its `?host=` first. */
export function openAlertUrl(url: string, navigate: (path: string) => void): void {
  const inApp = inAppPath(url, window.location.origin);
  if (inApp === null) return;
  let path = inApp;
  const host = takeHostParam({ href: new URL(inApp, window.location.origin).href }, (rest) => (path = rest));
  if (host) {
    setHomeView("host");
    switchHost(host);
    if (path === "/") path = "/?view=host";
  }
  navigate(path);
}

/** Notification taps: the service worker asks an open window to go to the alert's page. */
export function listenForNotificationClicks(navigate: (url: string) => void): void {
  if (!("serviceWorker" in navigator)) return;
  navigator.serviceWorker.addEventListener("message", (e: MessageEvent) => {
    const d = e.data as { type?: unknown; url?: unknown } | null;
    if (d?.type === "navigate" && typeof d.url === "string") openAlertUrl(d.url, navigate);
  });
}
