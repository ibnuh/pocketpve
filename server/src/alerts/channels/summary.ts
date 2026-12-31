/**
 * The daily summary: one message, "All good" or what needs a look per host. Pure; the
 * notifier hands it what the checker already knows (engine state and the forecast cache),
 * so building it never reads Proxmox.
 */
import type { Alert, Severity } from "../types.ts";
import type { Message } from "./send.ts";

/** Storages whose forecast reaches 100 % sooner than this are listed. */
export const SUMMARY_FORECAST_DAYS = 14;
const DAY_MS = 24 * 3600_000;
const MAX_LINES_PER_PART = 15;

export interface SummaryForecast {
  node: string;
  storage: string;
  daysTo100: number | null;
  trend: string;
  /** Every node lists it: it is named once, without one. */
  shared?: boolean;
}

export interface SummaryHostInput {
  name: string;
  reachable: boolean;
  /** Every alert the engine keeps for the host (open and recently resolved). */
  alerts: readonly Alert[];
  /** Alerts that count (`needsAttention`). */
  counting: (a: Alert) => boolean;
  forecasts: readonly SummaryForecast[];
}

export interface SummaryHost {
  name: string;
  reachable: boolean;
  open: { title: string; severity: Severity }[];
  failedBackups: { title: string; at: number }[];
  filling: { storage: string; node: string | null; days: number }[];
  smart: { title: string; severity: Severity }[];
}

const isBackupFailure = (a: Alert) => a.rule === "taskFailed" && a.task?.type === "vzdump";

/** What one host contributes. Rules this file does not know (added later) still show under open alerts. */
export function summarizeHost(h: SummaryHostInput, now: number): SummaryHost {
  const since = now - DAY_MS;
  const open: SummaryHost["open"] = [];
  const smart: SummaryHost["smart"] = [];
  const failedBackups: SummaryHost["failedBackups"] = [];
  for (const a of h.alerts) {
    if (isBackupFailure(a)) {
      const at = a.task?.endtime ? a.task.endtime * 1000 : a.firstSeen;
      if (at >= since) failedBackups.push({ title: a.title, at });
      continue;
    }
    if (a.resolvedAt !== null) continue;
    switch (a.rule) {
      case "smart":
        // Listed even when acknowledged or snoozed: a dying disk is worth a daily reminder.
        smart.push({ title: a.title, severity: a.severity });
        break;
      case "storageForecast":
        break; // the forecast part lists every storage under the threshold
      default:
        if (h.counting(a)) open.push({ title: a.title, severity: a.severity });
    }
  }
  const filling = h.forecasts
    .filter((f) => f.trend === "growing" && f.daysTo100 !== null && f.daysTo100 < SUMMARY_FORECAST_DAYS)
    .map((f) => ({ storage: f.storage, node: f.shared ? null : f.node, days: f.daysTo100! }))
    .sort((a, b) => a.days - b.days)
    // The soonest of a shared storage's entries.
    .filter((f, i, all) => f.node !== null || all.findIndex((x) => x.node === null && x.storage === f.storage) === i);
  open.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === "critical" ? -1 : 1));
  failedBackups.sort((a, b) => b.at - a.at);
  return { name: h.name, reachable: h.reachable, open, failedBackups, filling, smart };
}

const empty = (h: SummaryHost) => h.reachable && !h.open.length && !h.failedBackups.length && !h.filling.length && !h.smart.length;

function part(label: string, lines: string[]): string[] {
  if (!lines.length) return [];
  const shown = lines.slice(0, MAX_LINES_PER_PART);
  if (lines.length > shown.length) shown.push(`… and ${lines.length - shown.length} more`);
  return [`${label}:`, ...shown.map((l) => `• ${l}`)];
}

const daysText = (d: number) => (d < 1 ? "less than a day" : `about ${Math.round(d)} day${Math.round(d) === 1 ? "" : "s"}`);

export function buildSummary(hosts: readonly SummaryHost[], multi: boolean): Message {
  const bad = hosts.filter((h) => !empty(h));
  const critical = bad.some((h) => !h.reachable || h.open.some((o) => o.severity === "critical") || h.failedBackups.length || h.smart.some((s) => s.severity === "critical"));
  if (!bad.length)
    return {
      kind: "summary",
      severity: "warning",
      title: "PocketPVE daily: all good",
      body: multi ? `All good on ${hosts.map((h) => h.name).join(", ")}: no open alerts, no failed backups.` : "All good: no open alerts, no failed backups.",
      path: "/alerts",
    };
  const openCount = bad.reduce((n, h) => n + h.open.length, 0);
  const lines: string[] = [];
  for (const h of bad) {
    const block = [
      ...(h.reachable ? [] : ["Proxmox is not answering."]),
      ...part("Open alerts", h.open.map((o) => (o.severity === "critical" ? `${o.title} (critical)` : o.title))),
      ...part("Backups failed in the last 24 h", h.failedBackups.map((b) => b.title)),
      ...part(`Storage full within ${SUMMARY_FORECAST_DAYS} days`, h.filling.map((f) => `${f.storage}${multi || !f.node ? "" : ` on ${f.node}`}: ${daysText(f.days)}`)),
      ...part("Disk health (SMART)", h.smart.map((s) => s.title)),
    ];
    if (multi) lines.push(`${h.name}`, ...block.map((l) => `  ${l}`), "");
    else lines.push(...block, "");
  }
  const parts: string[] = [];
  if (openCount) parts.push(`${openCount} open alert${openCount === 1 ? "" : "s"}`);
  const backups = bad.reduce((n, h) => n + h.failedBackups.length, 0);
  if (backups) parts.push(`${backups} failed backup${backups === 1 ? "" : "s"}`);
  if (!parts.length) parts.push("needs a look");
  return { kind: "summary", severity: critical ? "critical" : "warning", title: `PocketPVE daily: ${parts.join(", ")}`, body: lines.join("\n").trim(), path: "/alerts" };
}

/** `YYYY-MM-DD` and `HH:MM` in the server's time zone. */
export function localParts(now: number): { date: string; time: string } {
  const d = new Date(now);
  const p = (n: number) => String(n).padStart(2, "0");
  return { date: `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`, time: `${p(d.getHours())}:${p(d.getMinutes())}` };
}

/** True when today's summary is due: the time has come and it was not sent today. */
export function summaryDue(settings: { enabled: boolean; time: string }, lastDate: string | null, now: number): boolean {
  if (!settings.enabled) return false;
  const { date, time } = localParts(now);
  return lastDate !== date && time >= settings.time;
}
