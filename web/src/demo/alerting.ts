/** The demo's alert state (docs/app-api.md#alerts): what counts, the list the app reads,
 *  acknowledge / snooze / dismiss / mute, and the alerts the visitor's own actions raise. */
import type { Alert, AlertList, Mute, RuleId } from "../lib/alerts.ts";
import type { DemoGuest, DemoHost, DemoState } from "./model.ts";
import { HttpError } from "./router.ts";
import type { DemoServer } from "./server.ts";

const WEEK = 7 * 86_400_000;
const SNOOZE: Record<string, number> = { "1h": 3600_000, "8h": 8 * 3600_000, "1d": 86_400_000, "1w": WEEK };

/** Unresolved, not acknowledged, not snoozed (or the snooze has passed). */
export const counts = (a: Alert, now: number) => a.resolvedAt === null && a.ackedAt === null && !(a.snoozedUntil !== null && a.snoozedUntil > now);

/** A snooze that ran out is cleared (it counts again). */
function wake(state: DemoState, now: number): void {
  for (const a of state.alerts) if (a.snoozedUntil !== null && a.snoozedUntil <= now) a.snoozedUntil = null;
}

const severityRank = (a: Alert) => (a.severity === "critical" ? 0 : 1);

export function alertList(state: DemoState, now: number): AlertList {
  wake(state, now);
  const live = state.alerts.filter((a) => a.resolvedAt === null);
  const open = live.filter((a) => counts(a, now)).sort((a, b) => severityRank(a) - severityRank(b) || b.firstSeen - a.firstSeen);
  return {
    open,
    acknowledged: live.filter((a) => a.ackedAt !== null),
    snoozed: live.filter((a) => a.snoozedUntil !== null && a.snoozedUntil > now).sort((a, b) => (a.snoozedUntil ?? 0) - (b.snoozedUntil ?? 0)),
    recent: state.alerts.filter((a) => a.resolvedAt !== null && now - a.resolvedAt < WEEK).sort((a, b) => (b.resolvedAt ?? 0) - (a.resolvedAt ?? 0)),
    checkedAt: now - 20_000,
    pveReachable: state.hosts.every((h) => h.online),
    hosts: state.hosts.map((h) => {
      const mine = open.filter((a) => a.host === h.id);
      return { id: h.id, name: h.name, reachable: h.online, checkedAt: now - 20_000, open: mine.length, critical: mine.filter((a) => a.severity === "critical").length };
    }),
  };
}

function find(state: DemoState, id: unknown): Alert {
  const a = state.alerts.find((x) => x.id === id);
  if (!a) throw new HttpError(404, "No such alert");
  return a;
}

export type AlertAction = "ack" | "unack" | "snooze" | "unsnooze" | "dismiss" | "mute";

/** One alert action; answers what the server answers. */
export function alertAction(state: DemoState, action: AlertAction, body: Record<string, unknown>, now: number): unknown {
  const a = find(state, body.id);
  if (action === "ack" || action === "snooze" || action === "dismiss") if (a.resolvedAt !== null) throw new HttpError(409, "This alert is already resolved");
  switch (action) {
    case "ack":
      a.ackedAt = now;
      a.snoozedUntil = null;
      return a;
    case "unack":
      a.ackedAt = null;
      return a;
    case "snooze": {
      const ms = SNOOZE[String(body.duration)];
      if (!ms) throw new HttpError(400, "Invalid duration", { duration: "one of 1h, 8h, 1d, 1w" });
      a.snoozedUntil = now + ms;
      a.ackedAt = null;
      return a;
    }
    case "unsnooze":
      a.snoozedUntil = null;
      return a;
    case "dismiss":
      if (!a.event) throw new HttpError(409, "Only events can be dismissed; this one clears by itself");
      a.resolvedAt = now;
      a.closedBy = "dismissed";
      return a;
    case "mute": {
      if (!a.mutable) throw new HttpError(409, "This alert cannot be muted");
      const subject = a.id.split(":").slice(2).join(":") || a.rule;
      const mute: Mute = { host: a.host, rule: a.rule, subject, label: a.subjectLabel ?? subject, createdAt: now };
      state.alertSettings.muted = [...state.alertSettings.muted.filter((m) => !(m.host === mute.host && m.rule === mute.rule && m.subject === mute.subject)), mute];
      for (const x of state.alerts) {
        if (x.resolvedAt === null && x.host === a.host && x.rule === a.rule && x.id === a.id) {
          x.resolvedAt = now;
          x.closedBy = "muted";
        }
      }
      return { mute, settings: state.alertSettings };
    }
  }
}

const isMuted = (state: DemoState, host: string, rule: RuleId, subject: string) => state.alertSettings.muted.some((m) => m.host === host && m.rule === rule && m.subject === subject);

const label = (g: DemoGuest) => `${g.type === "qemu" ? "VM" : "CT"} ${g.vmid} ${String(g.config.name ?? g.config.hostname ?? "")}`.trim();

/** A guest set to start at boot stopped: open "guest stopped" (as the checker would a minute later). */
export function guestStopped(server: DemoServer, host: DemoHost, g: DemoGuest, at: number): void {
  const state = server.state;
  if (!g.config.onboot || g.config.template || !state.alertSettings.guestStopped.enabled) return;
  const subject = `${g.type}/${g.vmid}`;
  if (isMuted(state, host.id, "guestStopped", subject)) return;
  const id = `${host.id}:guestStopped:${subject}`;
  if (state.alerts.some((a) => a.id === id && a.resolvedAt === null)) return;
  // A resolved alert of the same id stays in "recent" under its own id.
  for (const a of state.alerts) if (a.id === id) a.id = `${id}@${a.firstSeen}`;
  state.alerts.unshift({
    id,
    rule: "guestStopped",
    severity: "warning",
    title: `${label(g)} is stopped`,
    body: "It is set to start at boot but is not running.",
    url: `/guests/${g.type}/${g.vmid}?host=${host.id}`,
    host: host.id,
    hostName: host.name,
    firstSeen: at,
    resolvedAt: null,
    ackedAt: null,
    snoozedUntil: null,
    closedBy: null,
    event: false,
    mutable: true,
    subjectLabel: label(g),
  });
}

/** Running again: the "stopped" alert resolves. */
export function guestStarted(server: DemoServer, host: DemoHost, g: DemoGuest, at: number): void {
  const id = `${host.id}:guestStopped:${g.type}/${g.vmid}`;
  for (const a of server.state.alerts) if (a.id === id && a.resolvedAt === null) a.resolvedAt = at;
}

/** A woken host answers again. */
export function hostReachable(state: DemoState, host: DemoHost, at: number): void {
  for (const a of state.alerts) if (a.host === host.id && a.rule === "unreachable" && a.resolvedAt === null) a.resolvedAt = at;
}

/** Open alerts of one host for the overview (critical first, at most 10). */
export function hostAlerts(state: DemoState, hostId: string, now: number) {
  const open = state.alerts.filter((a) => a.host === hostId && counts(a, now)).sort((a, b) => severityRank(a) - severityRank(b) || b.firstSeen - a.firstSeen);
  return {
    open: open.length,
    critical: open.filter((a) => a.severity === "critical").length,
    items: open.slice(0, 10).map((a) => ({ id: a.id, rule: a.rule, severity: a.severity, title: a.title, url: a.url, firstSeen: a.firstSeen })),
  };
}
