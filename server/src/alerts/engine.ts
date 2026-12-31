/**
 * The alert engine: a pure function from (previous state, what one check saw, settings) to
 * (next state, notifications to push). No timers, no I/O, so it is tested with fake data and
 * a fake clock.
 *
 * Deduplication: at most one open alert per `key`. A push goes out when an alert opens, when
 * it escalates from warning to critical, and (optionally) when it resolves; never for a
 * check that merely sees the same condition again. Conditions (storage, temperature, SMART
 * health, a stopped guest) resolve after CLEAR_CHECKS clear checks in a row; events (a failed
 * task, a SMART counter that rose) resolve by a later success or expire after EVENT_TTL_MS.
 * Something the check could not see ("unknown") never opens or resolves anything.
 *
 * By hand (pure functions below, used by the routes): an acknowledged alert stays open but
 * neither counts nor pushes, unless its severity rises above what was acknowledged (that
 * ends the acknowledgement and pushes the escalation). A snoozed alert neither counts nor
 * pushes until `snoozedUntil`; if it is still open then, it counts again and pushes once
 * ("Still: …"). An event alert (`expiresAt`) can be dismissed, which resolves it now. A
 * muted subject (`settings.muted`, per host) never raises, and its open alerts close
 * silently. A muted rule still updates its baselines (guests, task cursor, SMART counters),
 * so unmuting does not replay history.
 */
import { diskId, RULES, serialPart } from "./types.ts";
import type {
  Alert,
  AlertSettings,
  Mute,
  DiskInfo,
  EngineState,
  GuestInfo,
  Notification,
  RuleId,
  Severity,
  Snapshot,
  StorageInfo,
  TaskInfo,
  TempReading,
  RebootInfo,
  ForecastInfo,
  BackupsInfo,
  JobRunInfo,
} from "./types.ts";

export const CLEAR_CHECKS = 2;
export const EVENT_TTL_MS = 24 * 3600_000;
export const HISTORY_MS = 7 * 24 * 3600_000;
export const MAX_RESOLVED = 200;
/** A task can reach cluster/tasks after a later one has: its node's clock is behind, or its list arrived late. */
export const LATE_TASK_S = 600;
/** Storage and temperature must drop this far below the threshold before the alert clears. */
export const STORAGE_HYSTERESIS_PCT = 2;
export const TEMP_HYSTERESIS_C = 3;
/** A storage forecast alert clears once the fill date is this many days past the warning (and drops from critical this many days past it). */
export const FORECAST_HYSTERESIS_DAYS = 2;

/** Tasks that stop a guest on purpose (or take it away), so its stop is not unexpected. */
const STOP_TASKS = new Set([
  "qmstop", "qmshutdown", "qmreboot", "qmsuspend", "qmdestroy", "qmigrate", "qmrollback", "qmrestore",
  "vzstop", "vzshutdown", "vzreboot", "vzsuspend", "vzdestroy", "vzmigrate", "vzrollback", "vzrestore",
  "vzdump", "stopall", "suspendall", "migrateall", "hastop",
]);
/** Bulk tasks run with an empty id and may cover any guest. */
const BULK_TASKS = new Set(["vzdump", "stopall", "suspendall", "migrateall"]);
const CONSOLE_TASKS = new Set(["vncproxy", "vncshell", "spiceproxy", "termproxy"]);
const HEALTHY = new Set(["PASSED", "OK"]);
const UNKNOWN = new Set(["", "UNKNOWN", "N/A"]);

const rank = (s: Severity) => (s === "critical" ? 2 : 1);

export function isFailedTask(t: Pick<TaskInfo, "status">): boolean {
  return !!t.status && t.status !== "OK" && t.status !== "RUNNING" && !/^WARNINGS/i.test(t.status);
}

/**
 * What a mute of this alert covers, or null when it cannot be muted (unreachable, bulk
 * tasks without a guest). Derived from the key.
 */
export function muteSubject(a: Pick<Alert, "rule" | "key">): string | null {
  const [prefix, ...rest] = a.key.split(":");
  const tail = rest.join(":");
  switch (a.rule) {
    case "guestStopped":
      return prefix === "guest" && tail ? tail : null;
    case "taskFailed": {
      // `task:<type>:<id>` or `nodetask:<node>:<type>:<id>`; `task:<upid>` (a bulk task) has no subject.
      if ((prefix !== "task" && prefix !== "nodetask") || tail.startsWith("UPID:")) return null;
      const typed = prefix === "nodetask" ? rest.slice(1).join(":") : tail;
      const i = typed.indexOf(":");
      return i > 0 && i < typed.length - 1 ? typed.slice(i + 1) : null;
    }
    case "storage":
      return prefix === "storage" && tail ? tail : null;
    case "storageForecast":
      return prefix === "storagefc" && tail ? tail : null;
    case "smart":
      return (prefix === "smart" || prefix === "smartinc") && tail ? tail : null;
    case "temperature":
      return prefix === "temp" && tail ? tail : null;
    case "rebootRequired":
      return "reboot";
    case "backupAge":
      return prefix === "backupage" && tail ? tail : null;
    case "backupDegraded":
      return prefix === "backupdisk" && tail ? tail : null;
    default:
      return null;
  }
}

/** A short name for what a mute covers, for the Muted list. */
export function muteLabel(a: Alert): string {
  const subject = muteSubject(a) ?? a.key;
  switch (a.rule) {
    case "guestStopped":
      return a.title.replace(/ stopped unexpectedly$/, "") || subject;
    case "taskFailed": {
      const m = /^(?:Backup failed|Task failed: \S+):? ?([^]*?)(?: \(\d+×\))?$/.exec(a.title);
      return m?.[1] || subject;
    }
    case "storage":
    case "storageForecast": {
      const [node, storage] = subject.split("/");
      return storage ? `${storage} on ${node}` : subject;
    }
    case "smart":
      return (/^Disk (\S+):/.exec(a.title)?.[1] ?? "disk") + serialPart(subject);
    case "temperature": {
      const i = subject.lastIndexOf("/");
      return i > 0 ? `${subject.slice(i + 1)} (${subject.slice(0, i)})` : subject;
    }
    case "rebootRequired":
      return "Reboot alerts";
    case "backupAge":
      return /^(.*?) (?:not backed up|has no backup)/.exec(a.title)?.[1] || subject;
    case "backupDegraded":
      return (/ disk (\S+)$/.exec(a.title)?.[1] ?? "disk") + serialPart(subject);
    default:
      return subject;
  }
}

const muteId = (rule: RuleId, subject: string) => `${rule}\n${subject}`;

/** The mutes of one host, as a lookup set. */
function mutesOf(muted: readonly Mute[] | undefined, host: string | undefined): Set<string> {
  return new Set((muted ?? []).filter((m) => host !== undefined && m.host === host).map((m) => muteId(m.rule, m.subject)));
}

const isMuted = (mutes: Set<string>, a: Pick<Alert, "rule" | "key">) => {
  const subject = muteSubject(a);
  return subject !== null && mutes.has(muteId(a.rule, subject));
};

const acked = (a: Alert) => a.ackedAt !== null && a.ackedAt !== undefined;
const snoozed = (a: Alert, now: number) => a.snoozedUntil !== null && a.snoozedUntil !== undefined && a.snoozedUntil > now;

/**
 * THE definition of an alert that counts (nav badge, app icon, `open` in the API): not
 * resolved, not acknowledged, not snoozed. Everything that shows an alert count uses this.
 */
export function needsAttention(a: Alert, now: number): boolean {
  return a.resolvedAt === null && !acked(a) && !snoozed(a, now);
}

/** The alert as the API shows it: the internal bookkeeping fields stay on the server. */
export function publicAlert(a: Alert) {
  return {
    id: a.id,
    rule: a.rule,
    severity: a.severity,
    title: a.title,
    body: a.body,
    url: a.url,
    firstSeen: a.firstSeen,
    resolvedAt: a.resolvedAt,
    ackedAt: a.ackedAt ?? null,
    snoozedUntil: a.snoozedUntil ?? null,
    closedBy: a.closedBy ?? null,
    /** An event (failed task, SMART counters rising) that can be dismissed. */
    event: a.expiresAt !== undefined,
    /** Whether "Mute this subject" is offered, and what it would be called. */
    mutable: muteSubject(a) !== null,
    subjectLabel: muteSubject(a) !== null ? muteLabel(a) : null,
  };
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const timeOrNull = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);

/**
 * Migration of a stored alert: fields added later get their defaults, nothing is dropped.
 * Returns null for something that is not an alert at all (no id or key).
 */
export function normalizeAlert(raw: unknown): Alert | null {
  if (!isRecord(raw) || typeof raw.id !== "string" || typeof raw.key !== "string") return null;
  const a = { ...raw } as unknown as Alert;
  a.resolvedAt = timeOrNull(raw.resolvedAt);
  a.ackedAt = timeOrNull(raw.ackedAt);
  a.snoozedUntil = timeOrNull(raw.snoozedUntil);
  if (raw.ackedSeverity !== "warning" && raw.ackedSeverity !== "critical") delete a.ackedSeverity;
  if (a.ackedAt !== null && !a.ackedSeverity) a.ackedSeverity = a.severity;
  if (raw.closedBy !== "dismissed" && raw.closedBy !== "muted") delete a.closedBy;
  return a;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

class Run {
  notifications: Notification[] = [];
  /** Resolves not pushed only because `notifyResolved` is off; channels with "send resolves" get them. */
  quietResolves: Notification[] = [];
  changed = false;
  /** Keys that were raised or held this check; open condition alerts not in here count as clear. */
  private touched = new Set<string>();
  /** For alerts whose source is read less often than checks run: key -> when it was read. */
  readonly readings = new Map<string, number>();
  private readonly s: EngineState;
  private readonly now: number;
  private readonly settings: AlertSettings;
  private readonly mutes: Set<string>;
  /** Every alert id, and the open alert of each key: looked up per guest, so not by scanning `s.alerts`. */
  private readonly ids: Set<string>;
  private readonly openByKey: Map<string, Alert>;

  constructor(s: EngineState, now: number, settings: AlertSettings, mutes: Set<string>) {
    this.s = s;
    this.now = now;
    this.settings = settings;
    this.mutes = mutes;
    this.ids = new Set(s.alerts.map((a) => a.id));
    this.openByKey = new Map(s.alerts.filter((a) => a.resolvedAt === null).map((a) => [a.key, a]));
  }

  open(key: string): Alert | undefined {
    return this.openByKey.get(key);
  }

  muted(rule: RuleId, key: string): boolean {
    return isMuted(this.mutes, { rule, key });
  }

  push(a: Alert, kind: Notification["kind"], to: Notification[] = this.notifications) {
    const resolved = kind === "resolve";
    to.push({
      kind,
      severity: a.severity,
      alertId: a.id,
      title: resolved ? `Resolved: ${a.title}` : kind === "remind" ? `Still: ${a.title}` : a.title,
      body: resolved ? "Back to normal." : a.body,
      url: a.url,
    });
  }

  raise(
    rule: RuleId,
    key: string,
    severity: Severity,
    text: { title: string; body: string; url: string },
    extra: Pick<Alert, "expiresAt"> = {},
  ): Alert | undefined {
    this.touched.add(key);
    if (this.muted(rule, key)) return undefined;
    const existing = this.open(key);
    if (existing) {
      if (existing.clearStreak) {
        existing.clearStreak = 0;
        this.changed = true;
      }
      if (existing.title !== text.title || existing.body !== text.body || existing.url !== text.url) {
        Object.assign(existing, text);
        this.changed = true;
      }
      if (existing.severity !== severity) {
        const up = rank(severity) > rank(existing.severity);
        existing.severity = severity;
        this.changed = true;
        if (up) {
          if (acked(existing) && rank(severity) > rank(existing.ackedSeverity ?? "warning")) {
            // Worse than what was acknowledged: it needs attention again.
            existing.ackedAt = null;
            delete existing.ackedSeverity;
            this.push(existing, "escalate");
          } else if (!acked(existing) && !snoozed(existing, this.now)) this.push(existing, "escalate");
        }
      }
      return existing;
    }
    // `key@now`, unique: an alert that opened, cleared and opened again within one `now`
    // (several checks on one timestamp) gets a `.1`, `.2`... suffix from the ids already kept.
    const base = `${key}@${this.now.toString(36)}`;
    let id = base;
    for (let n = 1; this.ids.has(id); n++) id = `${base}.${n}`;
    const alert: Alert = {
      id,
      key,
      rule,
      severity,
      ...text,
      firstSeen: this.now,
      resolvedAt: null,
      ackedAt: null,
      snoozedUntil: null,
      ...extra,
    };
    this.s.alerts.push(alert);
    this.ids.add(id);
    this.openByKey.set(key, alert);
    this.changed = true;
    this.push(alert, "open");
    return alert;
  }

  /** The condition is still there but did not reach the threshold this time (hysteresis, unknown). */
  hold(key: string) {
    this.touched.add(key);
    const a = this.open(key);
    if (a?.clearStreak) {
      a.clearStreak = 0;
      this.changed = true;
    }
  }

  /** `optional`: a clear the user may want to hear about (`notify` is `notifyResolved`); when not notified it goes to `quietResolves`. */
  resolve(a: Alert, notify: boolean, optional = false) {
    a.resolvedAt = this.now;
    this.openByKey.delete(a.key);
    delete a.clearStreak;
    delete a.clearReading;
    this.changed = true;
    // Acknowledged and snoozed alerts stay silent to the end (also one whose snooze ran out
    // while it was clearing: it never woke).
    if (acked(a) || (a.snoozedUntil ?? null) !== null) return;
    if (notify) this.push(a, "resolve");
    else if (optional) this.push(a, "resolve", this.quietResolves);
  }

  /** Counts a clear check for each open condition alert of `rule` that was not raised or held. */
  sweep(rule: RuleId) {
    for (const a of this.s.alerts) {
      if (a.rule !== rule || a.resolvedAt !== null || a.expiresAt !== undefined || this.touched.has(a.key)) continue;
      const reading = this.readings.get(a.key);
      if (reading !== undefined) {
        // The same reading again is not a second clear check (a streak of 0 was since interrupted).
        if (a.clearStreak && a.clearReading === reading) continue;
        a.clearReading = reading;
      }
      a.clearStreak = (a.clearStreak ?? 0) + 1;
      this.changed = true;
      if (a.clearStreak >= CLEAR_CHECKS) this.resolve(a, this.settings.notifyResolved, true);
    }
  }

  closeRule(rule: RuleId) {
    for (const a of this.s.alerts) if (a.rule === rule && a.resolvedAt === null) this.resolve(a, false);
  }
}

const isGuestId = (id: string) => /^\d+$/.test(id);
const guestKey = (g: Pick<GuestInfo, "type" | "vmid">) => `${g.type}/${g.vmid}`;
const guestLabel = (g: GuestInfo) => `${g.name || (g.type === "qemu" ? "VM" : "CT")} (${g.type === "qemu" ? "VM" : "CT"} ${g.vmid})`;

function explainedStop(g: GuestInfo, tasks: TaskInfo[], since: number | null): boolean {
  return tasks.some((t) => {
    if (!STOP_TASKS.has(t.type)) return false;
    if (t.id !== String(g.vmid) && !(t.id === "" && BULK_TASKS.has(t.type))) return false;
    if (!t.endtime) return true; // still running
    // Recent enough to be the reason; a shutdown can start before the previous check.
    return since === null || t.endtime >= since - 120;
  });
}

function checkGuests(run: Run, s: EngineState, guests: GuestInfo[], tasks: TaskInfo[], enabled: boolean) {
  const prev = s.guests;
  const next: Record<string, string> = {};
  for (const g of guests) {
    if (g.template) continue;
    const key = guestKey(g);
    next[key] = g.status;
    const alertKey = `guest:${key}`;
    if (!enabled) continue;
    if (g.status === "running") continue; // open alert (if any) clears in the sweep
    if (run.open(alertKey)) {
      run.hold(alertKey);
      continue;
    }
    if (prev?.[key] === "running" && g.status === "stopped" && !explainedStop(g, tasks, s.lastOkCheck)) {
      run.raise("guestStopped", alertKey, "critical", {
        title: `${g.name || `${g.type === "qemu" ? "VM" : "CT"} ${g.vmid}`} stopped unexpectedly`,
        body: `${guestLabel(g)} was running and stopped without a stop or shutdown task. It may have crashed or shut itself down.`,
        url: `/guests/${g.type}/${g.vmid}`,
      });
    }
  }
  if (enabled) run.sweep("guestStopped");
  if (JSON.stringify(prev) !== JSON.stringify(next)) {
    s.guests = next;
    run.changed = true;
  }
}

/**
 * Failed job runs (vzdump without a guest) in a row on this node, ending with `t`. The
 * snapshot's `cluster/tasks` holds only the latest few tasks, so the backup coverage's run
 * history (`jobRuns`, from the node's own task list) fills in the earlier nights.
 */
function jobFailStreak(t: TaskInfo, tasks: TaskInfo[], history: JobRunInfo[]): number {
  const runs = new Map<number, boolean>();
  for (const r of history) if (r.node === t.node) runs.set(r.starttime, r.failed);
  for (const x of tasks)
    if (x.type === "vzdump" && x.id === "" && x.node === t.node && typeof x.endtime === "number") runs.set(x.starttime, isFailedTask(x));
  let n = 0;
  for (const [, failed] of [...runs.entries()].filter(([start]) => start <= t.starttime).sort((a, b) => b[0] - a[0])) {
    if (!failed) break;
    n++;
  }
  return Math.max(n, 1);
}

function taskTitle(t: TaskInfo, guests: GuestInfo[], tasks: TaskInfo[], history: JobRunInfo[]): string {
  const g = t.id ? guests.find((x) => String(x.vmid) === t.id) : undefined;
  const subject = g ? guestLabel(g) : t.id;
  if (t.type === "vzdump" && !t.id) {
    // A scheduled job (or a bulk run): several nights in a row is what must not go unnoticed.
    const streak = jobFailStreak(t, tasks, history);
    return `Backup job failed on ${t.node}${streak > 1 ? `, ${streak} runs in a row` : ""}`;
  }
  if (t.type === "vzdump") return subject ? `Backup failed: ${subject}` : "Backup failed";
  return `Task failed: ${t.type}${subject ? ` ${subject}` : ""}`;
}

/** The same type and guest, or type, id and node: a guest may have moved to another node. */
const sameJob = (a: { type: string; id: string; node?: string }, b: TaskInfo) =>
  a.type === b.type && a.id === b.id && (isGuestId(b.id) || !a.node || a.node === b.node);

/** The looked-at tasks that could still show up as new, `upid` -> endtime. */
function seenTasks(seen: Record<string, number>, ended: TaskInfo[], cursor: number): Record<string, number> {
  const all = { ...seen };
  for (const t of ended) all[t.upid] = t.endtime ?? 0;
  return Object.fromEntries(Object.entries(all).filter(([, end]) => end > cursor - LATE_TASK_S));
}

function checkTasks(run: Run, s: EngineState, tasks: TaskInfo[], guests: GuestInfo[], settings: AlertSettings, now: number, history: JobRunInfo[]) {
  const ended = tasks.filter((t) => typeof t.endtime === "number" && !CONSOLE_TASKS.has(t.type));
  const maxEnd = ended.reduce((m, t) => Math.max(m, t.endtime ?? 0), 0);
  if (s.taskCursor === null) {
    // Baseline: what failed before we started watching is history, not news.
    s.taskCursor = maxEnd || Math.floor(now / 1000);
    s.taskSeen = seenTasks({}, ended, s.taskCursor);
    run.changed = true;
    return;
  }
  const cursor = s.taskCursor;
  const rule = settings.taskFailed;
  // A state from an older version knows only its cursor: nothing before it is looked at again.
  const floor = s.taskSeen ? cursor - LATE_TASK_S : cursor;
  const seen = s.taskSeen ?? {};
  const fresh = ended.filter((t) => (t.endtime ?? 0) > floor && seen[t.upid] !== t.endtime);
  for (const t of fresh.sort((a, b) => (a.endtime ?? 0) - (b.endtime ?? 0))) {
    const endtime = t.endtime ?? 0;
    if (isFailedTask(t)) {
      if (!rule.enabled || (rule.backupsOnly && t.type !== "vzdump")) continue;
      // A late one that a success already seen has settled.
      if (ended.some((x) => Object.hasOwn(seen, x.upid) && !isFailedTask(x) && sameJob(t, x) && (x.endtime ?? 0) > endtime)) continue;
      // One alert per job (type + guest): a script retrying a failing start every few minutes
      // gives one alert with a count, not one notification per attempt. Bulk tasks (no id)
      // stay one alert per task.
      // A guest may have moved to another node; anything else with one id on two nodes is two things.
      const key = !t.id ? `task:${t.upid}` : isGuestId(t.id) ? `task:${t.type}:${t.id}` : `nodetask:${t.node}:${t.type}:${t.id}`;
      const previous = run.open(key)?.task?.count ?? 0;
      const count = previous + 1;
      const status = clip(t.status ?? "failed", 160);
      const alert = run.raise(
        "taskFailed",
        key,
        t.type === "vzdump" ? "critical" : "warning",
        {
          title: count > 1 ? `${taskTitle(t, guests, tasks, history)} (${count}×)` : taskTitle(t, guests, tasks, history),
          body: count > 1 ? `Failed ${count} times on ${t.node}. Last: ${status}` : `${status} (on ${t.node})`,
          url: `/tasks/${encodeURIComponent(t.upid)}`,
        },
      );
      if (!alert) continue; // muted
      // A repeat keeps the alert open for another TTL and remembers the latest attempt.
      alert.expiresAt = now + EVENT_TTL_MS;
      alert.task = { type: t.type, id: t.id, node: t.node, endtime, count };
      run.changed = true;
    } else {
      // A later success of the same job (type and guest, or type, id and node) settles the earlier failure.
      for (const a of s.alerts) {
        if (a.rule === "taskFailed" && a.resolvedAt === null && a.task && a.task.endtime < endtime && sameJob(a.task, t))
          run.resolve(a, settings.notifyResolved, true);
      }
    }
  }
  const next = Math.max(cursor, maxEnd);
  const keep = seenTasks(seen, ended, next);
  if (next !== cursor || JSON.stringify(keep) !== JSON.stringify(seen)) {
    s.taskCursor = next;
    s.taskSeen = keep;
    run.changed = true;
  }
}

/**
 * Every node lists a shared storage, so one full NAS would alert once per node: one entry is
 * left of each. It is named after the node it is muted under, else the one with the open alert,
 * else the first; what it says comes from a node that can read it.
 */
function onePerShared<T extends { node: string; storage: string }>(
  run: Run,
  rule: "storage" | "storageForecast",
  items: T[],
  shared: ReadonlySet<string>,
  readable: (item: T) => boolean,
): T[] {
  const out = items.filter((i) => !shared.has(i.storage));
  for (const name of shared) {
    const group = items.filter((i) => i.storage === name).sort((a, b) => a.node.localeCompare(b.node));
    if (!group.length) continue;
    const key = (i: T) => `${rule === "storage" ? "storage" : "storagefc"}:${i.node}/${i.storage}`;
    const named = group.find((i) => run.muted(rule, key(i))) ?? group.find((i) => run.open(key(i))) ?? group[0]!;
    out.push({ ...(group.find(readable) ?? named), node: named.node });
  }
  return out;
}

const available = (st: StorageInfo) => st.status === undefined || st.status === "available";
const sharedNames = (storages: StorageInfo[]) => new Set(storages.filter((s) => s.shared).map((s) => s.storage));

function checkStorage(run: Run, storages: StorageInfo[], settings: AlertSettings) {
  const { warnPct, critPct } = settings.storage;
  for (const st of onePerShared(run, "storage", storages, sharedNames(storages), available)) {
    const key = `storage:${st.node}/${st.storage}`;
    if (!available(st)) {
      run.hold(key); // inactive or unknown: not a reason to open or clear
      continue;
    }
    if (typeof st.disk !== "number" || typeof st.maxdisk !== "number" || !(st.maxdisk > 0)) {
      run.hold(key);
      continue;
    }
    const pct = (st.disk / st.maxdisk) * 100;
    // Once critical, it stays critical until it drops clearly below the critical level, so a
    // value hovering around it does not push an "escalate" on every upward crossing.
    const stayCritical = run.open(key)?.severity === "critical" && pct >= critPct - STORAGE_HYSTERESIS_PCT && pct >= warnPct;
    const severity: Severity | null = pct >= critPct || stayCritical ? "critical" : pct >= warnPct ? "warning" : null;
    const shown = Math.floor(pct);
    const text = (sev: Severity) => ({
      title: `Storage ${st.storage} at ${shown}%`,
      body: `${st.storage} on ${st.node} is ${shown}% full (${sev === "critical" ? "critical" : "warning"} at ${sev === "critical" ? critPct : warnPct}%).`,
      url: `/storage/${encodeURIComponent(st.storage)}`,
    });
    if (severity) {
      run.raise("storage", key, severity, text(severity));
    } else if (run.open(key) && pct >= warnPct - STORAGE_HYSTERESIS_PCT) {
      // Held open just below the warning level: a critical alert drops to warning here, so a
      // storage is never shown more severe than a fuller one already shown as a warning.
      if (run.open(key)?.severity === "critical") run.raise("storage", key, "warning", text("warning"));
      else run.hold(key);
    }
  }
  run.sweep("storage");
}

/** "1.2 GiB": binary units for alert texts. */
export function formatSize(bytes: number): string {
  const units = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
  let v = Math.abs(bytes);
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  const shown = (x: number) => (x >= 100 || i === 0 ? Math.round(x) : x >= 10 ? x.toFixed(1) : x.toFixed(2).replace(/0$/, ""));
  // 1023.7 KiB would round to "1024 KiB": bump the unit instead, as formatBytes does.
  if (Number(shown(v)) >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${shown(v)} ${units[i]}`;
}

/** "in about 5 days", "within a day", "now". */
export function fillIn(days: number): string {
  if (days <= 0) return "now";
  if (days < 1) return "within a day";
  const d = Math.round(days);
  return `in about ${d} ${d === 1 ? "day" : "days"}`;
}

function checkForecasts(run: Run, forecasts: ForecastInfo[], storages: StorageInfo[], settings: AlertSettings) {
  const { warnDays, critDays } = settings.storageForecast;
  for (const f of onePerShared(run, "storageForecast", forecasts, sharedNames(storages), (f) => f.trend !== "unknown")) {
    const key = `storagefc:${f.node}/${f.storage}`;
    const open = run.open(key);
    if (f.checkedAt !== undefined) run.readings.set(key, f.checkedAt);
    if (f.trend === "unknown") {
      run.hold(key); // not enough data or not read: not a reason to open or clear
      continue;
    }
    const days = f.trend === "growing" ? f.daysTo100 : null;
    if (days === null) continue; // steady: an open alert clears in the sweep
    // Once open, it stays open (and critical stays critical) until the date moves clearly further out.
    const stayCritical = open?.severity === "critical" && days <= critDays + FORECAST_HYSTERESIS_DAYS;
    const severity: Severity | null = days <= critDays || stayCritical ? "critical" : days <= warnDays ? "warning" : null;
    if (severity) {
      const pct = f.used !== null && f.total ? Math.floor((f.used / f.total) * 100) : null;
      const growing = f.bytesPerDay !== null ? `growing about ${formatSize(f.bytesPerDay)}/day` : "growing";
      const state = pct === null ? growing : `${pct}% full and ${growing}`;
      run.raise("storageForecast", key, severity, {
        title: days <= 0 ? `Storage ${f.storage} is full` : `Storage ${f.storage} full ${fillIn(days)}`,
        body: `${f.storage} on ${f.node} is ${state}; at this rate it is full ${fillIn(days)} (${severity} within ${severity === "critical" ? critDays : warnDays} days).`,
        url: `/storage/${encodeURIComponent(f.storage)}`,
      });
    } else if (open && days <= warnDays + FORECAST_HYSTERESIS_DAYS) {
      run.hold(key);
    }
  }
  run.sweep("storageForecast");
}

const validTemp = (v: number | undefined) => (typeof v === "number" && v > 20 && v < 150 ? v : undefined);

function checkTemps(run: Run, temps: TempReading[], settings: AlertSettings) {
  const mode = settings.temperature.threshold;
  for (const r of temps) {
    const key = `temp:${r.chip}/${r.label}`;
    const crit = validTemp(r.crit);
    const high = validTemp(r.high);
    let severity: Severity | null = null;
    let limit: number | undefined;
    const stayCritical = crit !== undefined && run.open(key)?.severity === "critical" && r.temp >= crit - TEMP_HYSTERESIS_C;
    if (crit !== undefined && (r.temp >= crit || stayCritical)) [severity, limit] = ["critical", crit];
    else if (high !== undefined && r.temp >= high && (mode === "high" || crit === undefined)) [severity, limit] = ["warning", high];
    const lowest = mode === "high" || crit === undefined ? high ?? crit : crit;
    if (severity && limit !== undefined) {
      const t = Math.round(r.temp);
      run.raise("temperature", key, severity, {
        title: `${r.label} at ${t} °C`,
        body: `${r.label} (${r.chip}) reads ${t} °C, at or above its ${severity === "critical" ? "critical" : "high"} limit of ${Math.round(limit)} °C.`,
        url: "/node",
      });
    } else if (run.open(key) && lowest !== undefined && r.temp >= lowest - TEMP_HYSTERESIS_C) {
      run.hold(key);
    }
  }
  run.sweep("temperature");
}

const COUNTER_NAMES: Record<string, string> = {
  reallocated: "reallocated sectors",
  pending: "pending sectors",
  uncorrectable: "uncorrectable sectors",
  mediaErrors: "media errors",
};

function checkSmart(run: Run, s: EngineState, disks: DiskInfo[], enabled: boolean, now: number) {
  for (const d of disks) {
    const id = diskId(d);
    const name = d.devpath.replace(/^\/dev\//, "");
    const health = d.health.trim().toUpperCase();
    const key = `smart:${id}`;
    if (enabled) {
      if (UNKNOWN.has(health)) run.hold(key);
      else if (!HEALTHY.has(health))
        run.raise("smart", key, "critical", {
          title: `Disk ${name}: SMART ${clip(health, 24)}`,
          body: `${d.model ?? "Disk"} ${name}${serialPart(id)} reports SMART health ${clip(health, 40)}. Back up its data and plan a replacement.`,
          url: "/node?tab=disks",
        });
    }

    const prev = s.smart[id];
    const rises: string[] = [];
    for (const field of Object.keys(COUNTER_NAMES) as (keyof typeof d.counters)[]) {
      const cur = d.counters[field];
      const old = prev?.[field];
      if (typeof cur === "number" && typeof old === "number" && cur > old) rises.push(`${COUNTER_NAMES[field]} ${old} → ${cur}`);
    }
    if (enabled && rises.length) {
      // One open "rising" alert per disk: later rises update it without another push.
      const incKey = `smartinc:${id}`;
      const alert = run.raise("smart", incKey, "warning", {
        title: `Disk ${name}: SMART errors rising`,
        body: `${d.model ?? "Disk"} ${name}: ${rises.join(", ")}.`,
        url: "/node?tab=disks",
      }, { expiresAt: now + EVENT_TTL_MS });
      if (alert) {
        // Another rise: the window starts again.
        alert.expiresAt = now + EVENT_TTL_MS;
        run.changed = true;
      }
    }
    const merged = { ...prev };
    for (const [field, v] of Object.entries(d.counters)) if (typeof v === "number") merged[field as keyof typeof merged] = v;
    if (JSON.stringify(merged) !== JSON.stringify(prev ?? {})) {
      s.smart[id] = merged;
      run.changed = true;
    }
  }
  if (enabled) run.sweep("smart");
}

function checkReboot(run: Run, r: RebootInfo) {
  if (r.required) {
    const kernel = r.kernelPending && r.newestKernel ? `Kernel ${r.newestKernel} is installed but ${r.runningKernel ?? "an older one"} is running.` : "";
    const pkgs = r.packages?.length ? `Updated packages: ${clip(r.packages.slice(0, 6).join(", "), 120)}.` : "";
    run.raise("rebootRequired", "reboot", "warning", {
      title: "Reboot required",
      body: [kernel, pkgs].filter(Boolean).join(" ") || "Installed updates take effect after a reboot.",
      url: "/node?tab=updates",
    });
  }
  run.sweep("rebootRequired");
}

/** "3 days", "1 day", "20 hours". */
function age(seconds: number): string {
  const days = seconds / 86_400;
  if (days < 1) {
    const h = Math.max(1, Math.round(seconds / 3600));
    return `${h} ${h === 1 ? "hour" : "hours"}`;
  }
  const d = Math.floor(days);
  return `${d} ${d === 1 ? "day" : "days"}`;
}

function checkBackupAge(run: Run, b: BackupsInfo, days: number, now: number) {
  const nowS = Math.floor(now / 1000);
  for (const g of b.guests) {
    if (g.template) continue;
    const key = `backupage:${g.type}/${g.vmid}`;
    // A storage that could not be read may hold a newer backup: neither open nor clear.
    if (!b.complete) {
      run.hold(key);
      continue;
    }
    const since = g.lastAt === null ? null : nowS - g.lastAt;
    if (since !== null && since <= days * 86_400) continue; // fine: an open alert clears in the sweep
    // An offline node's storage may hold a newer one.
    if (g.unread) {
      run.hold(key);
      continue;
    }
    const kind = g.type === "qemu" ? "VM" : "CT";
    const name = g.name || `${kind} ${g.vmid}`;
    run.raise("backupAge", key, "warning", {
      title: since === null ? `${name} has no backup` : `${name} not backed up in ${age(since)}`,
      body:
        since === null
          ? `No backup of ${name} (${kind} ${g.vmid}) was found on any backup storage.`
          : `The newest backup of ${name} (${kind} ${g.vmid}) is ${age(since)} old${g.lastStorage ? `, on ${g.lastStorage}` : ""} (alert after ${days} ${days === 1 ? "day" : "days"}).`,
      url: "/backups",
    });
  }
  run.sweep("backupAge");
}

function checkBackupDisks(run: Run, disks: NonNullable<BackupsInfo["degradedDisks"]>) {
  for (const d of disks) {
    if (d.guests <= 0) continue;
    const name = d.devpath.replace(/^\/dev\//, "");
    const who = d.guests === 1 ? "1 guest" : `${d.guests} guests`;
    run.raise("backupDegraded", `backupdisk:${d.id}`, d.failing ? "critical" : "warning", {
      title: `Only backups of ${who} are on failing disk ${name}`,
      body: `${d.storages.join(", ")} ${d.storages.length === 1 ? "is" : "are"} on ${d.model ?? "disk"} ${name}${serialPart(d.id)}: ${clip(d.problems.join(", "), 140)}. Keep a second copy on another disk.`,
      url: "/backups",
    });
  }
  run.sweep("backupDegraded");
}

function prune(s: EngineState, now: number): boolean {
  const before = s.alerts.length;
  const open = s.alerts.filter((a) => a.resolvedAt === null);
  const resolved = s.alerts
    .filter((a) => a.resolvedAt !== null && a.resolvedAt > now - HISTORY_MS)
    .sort((a, b) => (b.resolvedAt ?? 0) - (a.resolvedAt ?? 0))
    .slice(0, MAX_RESOLVED);
  s.alerts = [...open, ...resolved].sort((a, b) => a.firstSeen - b.firstSeen);
  return s.alerts.length !== before;
}

export interface Evaluation {
  state: EngineState;
  notifications: Notification[];
  /** Resolves left out of `notifications` only because `notifyResolved` is off (for channels with "send resolves"). */
  quietResolves: Notification[];
  /** Something worth saving changed. */
  changed: boolean;
}

/** Snoozes that ran out: the alert counts again and pushes once, unless it is clearing. */
function wake(run: Run, s: EngineState, now: number) {
  for (const a of s.alerts) {
    if (a.resolvedAt !== null || a.snoozedUntil === null || a.snoozedUntil === undefined || a.snoozedUntil > now) continue;
    if (a.clearStreak) continue; // it resolves on the next check or is held, then it wakes
    a.snoozedUntil = null;
    run.changed = true;
    if (!acked(a)) run.push(a, "remind");
  }
}

/** Closes the open alerts of muted subjects, silently. Pure: returns a new state. */
export function closeMuted(prev: EngineState, muted: readonly Mute[], host: string, now: number): { state: EngineState; changed: boolean } {
  const s = structuredClone(prev);
  const mutes = mutesOf(muted, host);
  let changed = false;
  for (const a of s.alerts)
    if (a.resolvedAt === null && isMuted(mutes, a)) {
      a.resolvedAt = now;
      a.closedBy = "muted";
      delete a.clearStreak;
      changed = true;
    }
  return { state: s, changed };
}

/**
 * @param host The host this state belongs to; only its mutes in `settings.muted` apply.
 */
export function evaluate(prev: EngineState, snap: Snapshot, settings: AlertSettings, host?: string): Evaluation {
  const now = snap.now;
  const muted = closeMuted(prev, settings.muted, host ?? "", now);
  const s: EngineState = muted.state;
  const run = new Run(s, now, settings, mutesOf(settings.muted, host));
  if (muted.changed) run.changed = true;

  for (const rule of RULES)
    if (!settings[rule].enabled) run.closeRule(rule);
  for (const a of s.alerts) if (a.resolvedAt === null && a.expiresAt !== undefined && a.expiresAt <= now) run.resolve(a, false);

  if (!snap.pve.ok) {
    s.pveFailures += 1;
    run.changed = true;
    // Guests come back from an outage (maybe a host reboot) with a fresh baseline.
    s.guests = null;
    if (settings.unreachable.enabled && s.pveFailures > settings.unreachable.checks && !run.open("unreachable"))
      run.raise("unreachable", "unreachable", "critical", {
        title: "Proxmox is unreachable",
        body: `PocketPVE could not reach the Proxmox API for ${s.pveFailures} checks in a row: ${clip(snap.pve.error, 120)}`,
        url: "/",
      });
    wake(run, s, now);
    if (prune(s, now)) run.changed = true;
    return { state: s, notifications: run.notifications, quietResolves: run.quietResolves, changed: run.changed };
  }

  if (s.pveFailures !== 0) {
    s.pveFailures = 0;
    run.changed = true;
  }
  const down = run.open("unreachable");
  if (down) run.resolve(down, true); // recovery is always worth a push (unless acknowledged or snoozed)

  const { guests, storages, tasks, disks } = snap.pve;
  if (tasks) {
    checkGuests(run, s, guests, tasks, settings.guestStopped.enabled);
    checkTasks(run, s, tasks, guests, settings, now, snap.jobRuns ?? []);
  }
  if (settings.storage.enabled) checkStorage(run, storages, settings);
  if (disks) checkSmart(run, s, disks, settings.smart.enabled, now);
  if (snap.temps && settings.temperature.enabled) checkTemps(run, snap.temps, settings);
  if (snap.reboot && settings.rebootRequired.enabled) checkReboot(run, snap.reboot);
  if (snap.forecasts && settings.storageForecast.enabled) checkForecasts(run, snap.forecasts, storages, settings);
  // Backups are read every few checks: without them this time, their alerts stay as they are.
  if (snap.backups && settings.backupAge.enabled) checkBackupAge(run, snap.backups, settings.backupAge.days, now);
  if (snap.backups?.degradedDisks && settings.backupDegraded.enabled) checkBackupDisks(run, snap.backups.degradedDisks);

  // The stop-task window starts at the last check that could compare guests.
  if (tasks) s.lastOkCheck = Math.floor(now / 1000);
  wake(run, s, now);
  if (prune(s, now)) run.changed = true;
  return { state: s, notifications: run.notifications, quietResolves: run.quietResolves, changed: run.changed };
}

/* ------------------------------------------------------------------ actions by hand */

export const SNOOZE_DURATIONS = { "1h": 3600_000, "8h": 8 * 3600_000, "1d": 24 * 3600_000, "1w": 7 * 24 * 3600_000 } as const;
export type SnoozeDuration = keyof typeof SNOOZE_DURATIONS;

export type AlertAction =
  | { type: "ack" }
  | { type: "unack" }
  | { type: "snooze"; duration: SnoozeDuration }
  | { type: "unsnooze" }
  | { type: "dismiss" };

export type ActionResult = { state: EngineState; alert: Alert } | { error: string; status: 404 | 409 };

/**
 * Applies a user action to one alert (by its engine id). Pure: returns a new state.
 * Acknowledge and snooze replace each other; both need an open alert. Dismiss needs an open
 * event alert and resolves it now, without a push.
 */
export function applyAction(prev: EngineState, alertId: string, action: AlertAction, now: number): ActionResult {
  const s = structuredClone(prev);
  const a = s.alerts.find((x) => x.id === alertId);
  if (!a) return { error: "No such alert", status: 404 };
  if (a.resolvedAt !== null) return { error: "The alert is already resolved", status: 409 };
  switch (action.type) {
    case "ack":
      a.ackedAt = now;
      a.ackedSeverity = a.severity;
      a.snoozedUntil = null;
      break;
    case "unack":
      a.ackedAt = null;
      delete a.ackedSeverity;
      break;
    case "snooze":
      a.snoozedUntil = now + SNOOZE_DURATIONS[action.duration];
      a.ackedAt = null;
      delete a.ackedSeverity;
      break;
    case "unsnooze":
      a.snoozedUntil = null;
      break;
    case "dismiss":
      if (a.expiresAt === undefined) return { error: "Only events (failed tasks, rising SMART errors) can be dismissed; this one clears by itself", status: 409 };
      a.resolvedAt = now;
      a.closedBy = "dismissed";
      delete a.clearStreak;
      break;
  }
  return { state: s, alert: a };
}
