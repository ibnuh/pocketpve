/**
 * Quiet hours: during them only critical notifications go out; the rest are held and summed
 * up in one message once they are over. Pure; the service keeps the held list in alerts.json.
 * What is held is which alerts, not the messages: the morning message is written from the
 * alerts as they are then, so one acknowledged, snoozed or muted meanwhile is left out.
 */
import type { Message } from "./channels/send.ts";
import { localParts } from "./channels/summary.ts";
import type { Alert, AlertSettings, HeldState, Notification, QuietHours, Severity } from "./types.ts";

export const MAX_HELD = 500;
const MAX_LINES = 10;

/** Start included, end not, server-local time; an end before the start crosses midnight. */
export function inQuietHours({ enabled, start, end }: QuietHours, now: number): boolean {
  if (!enabled || start === end) return false;
  const { time } = localParts(now);
  return start < end ? time >= start && time < end : time >= start || time < end;
}

/** Sent whatever the hour: anything critical but a resolve, and Proxmox answering again. */
export const breaksThrough = (note: Notification, alert: Alert | undefined) =>
  note.kind === "resolve" ? alert?.rule === "unreachable" : note.severity === "critical";

/** A critical notification is going out: its alert is no longer news for the morning. */
export function announced(held: HeldState, host: string, alertId: string): boolean {
  const before = held.items.length;
  held.items = held.items.filter((i) => i.host !== host || i.alertId !== alertId);
  return held.items.length !== before;
}

/** Records a held notification. `channelsOnly`: a resolve that push does not get (`notifyResolved` off). */
export function hold(held: HeldState, host: string, note: Notification, channelsOnly: boolean): void {
  let item = held.items.find((i) => i.host === host && i.alertId === note.alertId);
  if (!item) {
    if (held.items.length >= MAX_HELD) return void held.dropped++;
    item = { host, alertId: note.alertId, title: note.title, severity: note.severity, unsent: false, resolve: null };
    held.items.push(item);
  }
  if (note.kind === "open") item.unsent = true;
  if (note.kind === "resolve") item.resolve = channelsOnly ? "channels" : "all";
}

export interface MorningItem {
  /** `gone`: opened and closed without ever being sent. `resolved`: sent earlier, then closed. */
  state: "open" | "gone" | "resolved";
  severity: Severity;
  title: string;
  /** Whether push may list it (a resolve with `notifyResolved` off goes to channels only). */
  push: boolean;
}

export function morningItems(
  held: HeldState,
  find: (host: string, alertId: string) => { name: string | null; alert: Alert | undefined } | null,
  settings: AlertSettings,
  now: number,
): MorningItem[] {
  return held.items.flatMap((i): MorningItem[] => {
    const found = find(i.host, i.alertId);
    if (!found) return [];
    const a = found.alert;
    if (a) {
      const snoozed = a.snoozedUntil !== null && (a.resolvedAt !== null || a.snoozedUntil > now);
      if (a.closedBy || a.ackedAt !== null || snoozed || !settings[a.rule].enabled) return [];
    }
    const state = a && a.resolvedAt === null ? "open" : i.unsent ? "gone" : i.resolve ? "resolved" : null;
    if (!state) return [];
    const title = a?.title ?? i.title.replace(/^Resolved: /, "");
    return [{ state, severity: a?.severity ?? i.severity, title: found.name ? `${found.name}: ${title}` : title, push: state !== "resolved" || i.resolve === "all" }];
  });
}

function list(label: string, items: MorningItem[]): string {
  if (!items.length) return "";
  const lines = items.slice(0, MAX_LINES).map((i) => `• ${i.title}`);
  if (items.length > MAX_LINES) lines.push(`… and ${items.length - MAX_LINES} more`);
  return [`${label}:`, ...lines].join("\n");
}

/** The one message after quiet hours, or null when there is nothing to tell. */
export function morningMessage(items: readonly MorningItem[], dropped = 0): Message | null {
  if (!items.length) return null;
  const of = (state: MorningItem["state"]) => items.filter((i) => i.state === state);
  const open = of("open").sort((a, b) => (a.severity === b.severity ? 0 : a.severity === "critical" ? -1 : 1));
  const gone = of("gone").length;
  const resolved = of("resolved");
  const title = [open.length && `${open.length} still open`, gone && `${gone} came and went`, resolved.length && `${resolved.length} resolved`].filter(Boolean).join(", ");
  const body = [
    list("Still open", open),
    gone ? `${gone} ${gone === 1 ? "alert" : "alerts"} came and went during quiet hours.` : "",
    list("Resolved", resolved),
    dropped ? `${dropped} more held alerts are not listed; see the app.` : "",
  ];
  return {
    kind: "quiet",
    severity: open.some((i) => i.severity === "critical") ? "critical" : "warning",
    title: `Quiet hours over: ${title}`,
    body: body.filter(Boolean).join("\n\n"),
    path: "/alerts",
  };
}
