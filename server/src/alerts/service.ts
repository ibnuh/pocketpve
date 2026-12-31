/**
 * The checker loop and the API the routes use. Every CHECK_MS it reads every Proxmox host
 * (resources and tasks every time, SMART every SMART_MS, sensors and the reboot-required
 * check, storage forecasts from an hourly RRD cache), runs the engine on that host's own state, saves what changed and pushes the
 * notifications. Hosts are read in parallel, so a slow one never delays the others; the
 * requests to one host are sequential (pveproxy has three workers). A check never overlaps
 * the previous one: the next is scheduled only once it has finished.
 */
import { isRecord, type Pve } from "../pve.ts";
import type { StorageForecasts } from "../forecast-service.ts";
import { backupHost, type BackupCoverage } from "../backup-service.ts";
import { backupsAlertInfo } from "../backups.ts";
import { isCopy, type TestCopy } from "../restore-test.ts";
import { uaFamily } from "../activity/device.ts";
import type { RebootStatus } from "../reboot.ts";
import type { SensorsResult } from "../sensors.ts";
import { applyAction, closeMuted, evaluate, muteLabel, muteSubject, needsAttention, publicAlert, type AlertAction } from "./engine.ts";
import type { Notifier } from "./channels/notifier.ts";
import type { Message } from "./channels/send.ts";
import { announced, breaksThrough, hold, inQuietHours, morningItems, morningMessage, type MorningItem } from "./quiet.ts";
import { summarizeHost } from "./channels/summary.ts";
import { createPusher, parseSubscription, type Send } from "./push.ts";
import { addMute, applySettingsPatch } from "./settings.ts";
import type { AlertStore } from "./store.ts";
import { emptyState } from "./types.ts";
import type { Alert, AlertSettings, BackupsInfo, JobRunInfo, Mute, DiskInfo, EngineState, ForecastInfo, RebootInfo, GuestInfo, Notification, SmartCounters, Snapshot, StorageInfo, TaskInfo } from "./types.ts";

export const CHECK_MS = 60_000;
export const SMART_MS = 30 * 60_000;
/** Backup coverage (volumes, jobs, tasks) is read this often per host. */
export const BACKUPS_MS = 10 * 60_000;
/** After a failed SMART or backup read: soon enough after a blip, rare enough for a disk that times SMART out. */
export const RETRY_MS = 5 * 60_000;
/** More notifications than this from one check are sent as one summary. */
export const MAX_PUSHES_PER_CHECK = 3;
/**
 * cluster/resources and cluster/tasks go through the host's shared read cache: an answer the
 * overview or a phone got this long ago is used instead of asking again.
 */
export const SHARED_MAX_AGE_MS = 5000;

export const str = (v: unknown) => (typeof v === "string" ? v : v === undefined || v === null ? "" : String(v));
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

export async function get(pve: Pve, path: string, maxAgeMs?: number): Promise<unknown> {
  return (await pve.request("GET", path, maxAgeMs === undefined ? {} : { maxAgeMs })).data;
}

export function mapResources(data: unknown): { guests: GuestInfo[]; storages: StorageInfo[] } {
  const guests: GuestInfo[] = [];
  const storages: StorageInfo[] = [];
  for (const r of Array.isArray(data) ? data.filter(isRecord) : []) {
    if ((r.type === "qemu" || r.type === "lxc") && typeof r.vmid === "number") {
      const g: GuestInfo = { type: r.type, vmid: r.vmid, node: str(r.node), status: str(r.status), template: Number(r.template) === 1 };
      if (typeof r.name === "string") g.name = r.name;
      guests.push(g);
    } else if (r.type === "storage" && typeof r.storage === "string") {
      const s: StorageInfo = { node: str(r.node), storage: r.storage };
      if (typeof r.status === "string") s.status = r.status;
      if (Number(r.shared) === 1) s.shared = true;
      const disk = num(r.disk);
      const maxdisk = num(r.maxdisk);
      if (disk !== undefined) s.disk = disk;
      if (maxdisk !== undefined) s.maxdisk = maxdisk;
      storages.push(s);
    }
  }
  return { guests, storages };
}

export function mapTasks(data: unknown): TaskInfo[] {
  return (Array.isArray(data) ? data.filter(isRecord) : [])
    .filter((t) => typeof t.upid === "string" && typeof t.type === "string")
    .map((t) => {
      const task: TaskInfo = { upid: str(t.upid), type: str(t.type), id: str(t.id), node: str(t.node), starttime: num(t.starttime) ?? 0 };
      const endtime = num(t.endtime);
      if (endtime !== undefined) task.endtime = endtime;
      if (typeof t.status === "string") task.status = t.status;
      return task;
    });
}

const leadingInt = (raw: unknown) => {
  const m = /^\s*(\d+)/.exec(str(raw));
  return m ? Number(m[1]) : undefined;
};

/** Counters from `nodes/<node>/disks/smart`: ATA attributes or the NVMe text log. */
export function smartCounters(data: unknown): SmartCounters {
  const c: SmartCounters = {};
  if (!isRecord(data)) return c;
  if (Array.isArray(data.attributes)) {
    for (const a of data.attributes.filter(isRecord)) {
      const id = Number(str(a.id).trim());
      const raw = leadingInt(a.raw);
      if (raw === undefined) continue;
      if (id === 5) c.reallocated = raw;
      else if (id === 197) c.pending = raw;
      else if (id === 198) c.uncorrectable = Math.max(c.uncorrectable ?? 0, raw);
    }
  }
  if (typeof data.text === "string") {
    const m = /Media and Data Integrity Errors:\s*([\d,]+)/.exec(data.text);
    if (m?.[1]) c.mediaErrors = Number(m[1].replaceAll(",", ""));
  }
  return c;
}

async function readDisks(pve: Pve): Promise<DiskInfo[]> {
  const node = await pve.localNode();
  if (!node) throw new Error("local node unknown");
  const base = `nodes/${encodeURIComponent(node)}/disks`;
  const list = await get(pve, `${base}/list`);
  const disks: DiskInfo[] = [];
  for (const d of Array.isArray(list) ? list.filter(isRecord) : []) {
    const devpath = str(d.devpath);
    if (!devpath) continue;
    const disk: DiskInfo = { devpath, serial: str(d.serial), health: str(d.health), counters: {} };
    if (typeof d.model === "string") disk.model = d.model;
    if (!["", "UNKNOWN"].includes(disk.health.toUpperCase())) {
      try {
        const smart = await get(pve, `${base}/smart?disk=${encodeURIComponent(devpath)}`);
        disk.counters = smartCounters(smart);
        if (isRecord(smart) && typeof smart.health === "string" && smart.health) disk.health = smart.health;
      } catch {
        // Keep the list's health and no counters: a missing reading is not a change.
      }
    }
    disks.push(disk);
  }
  return disks;
}

/** What the checker needs of a host (a subset of `Host` in hosts.ts). */
export interface AlertHost {
  id: string;
  name: string;
  pve: Pve;
  sensors: () => Promise<SensorsResult>;
  rebootRequired: { read(): Promise<RebootStatus> };
  /** SSH settings, for the mount listing behind backup coverage (absent: disks unknown). */
  config?: { sshTarget: string | null; sshPort: number | null };
}

export interface AlertsDeps {
  hosts: readonly AlertHost[];
  store: AlertStore;
  vapidSubject: string;
  send?: Send;
  now?: () => number;
  /** Storage fill forecasts, cached hourly per storage; without it the storageForecast rule never runs. */
  forecasts?: StorageForecasts;
  /** How old a shared cluster/resources or cluster/tasks answer may be (SHARED_MAX_AGE_MS). */
  sharedMaxAgeMs?: number;
  /** ntfy, Telegram, Gotify, email and webhook delivery; without it only Web Push. */
  notifier?: Notifier;
  /** Backup coverage; without it the backup rules never run. */
  backups?: BackupCoverage;
  /** The temporary guests of backup tests on a host. */
  copies?: (hostId: string) => readonly TestCopy[];
}

/** Slack for the clock of the node that ran a task. */
const CLOCK_SLACK_MS = 120_000;

/** The temporary guest of a backup test is not the owner's: neither it nor its tasks alert. */
const isCopyTask = (copies: readonly TestCopy[], t: TaskInfo) =>
  /^(qm|vz)/.test(t.type) &&
  copies.some((c) => t.id === String(c.vmid) && t.starttime * 1000 >= c.from - CLOCK_SLACK_MS && (c.to === null || t.starttime * 1000 <= c.to + CLOCK_SLACK_MS));

/** `url` with `host=<id>` added, so a tap opens the alert on the right host. */
export function withHostParam(url: string, hostId: string): string {
  const [path, hash = ""] = url.split("#", 2) as [string, string?];
  return `${path}${path.includes("?") ? "&" : "?"}host=${encodeURIComponent(hostId)}${hash ? `#${hash}` : ""}`;
}

interface Tagged {
  host: AlertHost;
  note: Notification;
  /** The alert it is about, as the engine holds it after the check. */
  alert?: Alert;
  /** A resolve that only channels with "send resolves" get (`notifyResolved` is off). */
  quiet?: boolean;
}

export function createAlerts({ hosts, store, vapidSubject, send, now = Date.now, forecasts, sharedMaxAgeMs = SHARED_MAX_AGE_MS, notifier, backups, copies }: AlertsDeps) {
  const pusher = createPusher(store, vapidSubject, send);
  // When each host's next SMART and backup read is due (absent: now).
  const nextSmart = new Map<string, number>();
  const nextBackups = new Map<string, number>();
  const readProblems = new Map<string, string>();
  const jobRuns = new Map<string, JobRunInfo[]>();
  const checkedAt = new Map<string, number>();
  /** Per host, the storages all its nodes share (as of the last check). */
  const sharedStorages = new Map<string, Set<string>>();
  let timer: NodeJS.Timeout | null = null;
  let running: Promise<void> | null = null;
  let stopped = false;
  const multi = hosts.length > 1;

  const engine = (id: string): EngineState => (store.data.engines[id] ??= emptyState());

  /** A lasting failed read is logged when it starts or changes, and once more when it is over. */
  function logRead(what: string, error: string | null) {
    if ((readProblems.get(what) ?? null) === error) return;
    if (error === null) {
      console.log(`alerts: ${what} read working again`);
      readProblems.delete(what);
    } else {
      console.warn(`alerts: ${what} read failed: ${error}`);
      readProblems.set(what, error);
    }
  }

  async function collect(host: AlertHost, settings: AlertSettings): Promise<Snapshot> {
    const { pve } = host;
    const at = now();
    let resources: unknown;
    try {
      resources = await get(pve, "cluster/resources", sharedMaxAgeMs);
    } catch (e) {
      return { now: at, pve: { ok: false, error: (e as Error).message }, temps: null };
    }
    const tasks = await get(pve, "cluster/tasks", sharedMaxAgeMs).then(mapTasks, () => null);
    let disks: DiskInfo[] | null = null;
    if (settings.smart.enabled && at >= (nextSmart.get(host.id) ?? 0)) {
      try {
        disks = await readDisks(pve);
        nextSmart.set(host.id, at + SMART_MS);
        logRead(`${host.id}: SMART`, null);
      } catch (e) {
        nextSmart.set(host.id, at + RETRY_MS);
        logRead(`${host.id}: SMART`, (e as Error).message);
      }
    }
    let temps = null;
    if (settings.temperature.enabled) {
      const r = await host.sensors();
      if (r.available) temps = r.readings;
    }
    let reboot: RebootInfo | null = null;
    if (settings.rebootRequired.enabled) {
      const r = await host.rebootRequired.read().catch(() => null);
      if (r?.available)
        reboot = { required: r.required, runningKernel: r.runningKernel, newestKernel: r.newestKernel, kernelPending: r.kernelPending, packages: r.packages };
    }
    const mapped = mapResources(resources);
    // Asked after the reads: a test that started meanwhile is known by now.
    const temporary = copies?.(host.id) ?? [];
    mapped.guests = mapped.guests.filter((g) => !isCopy(temporary, g));
    sharedStorages.set(host.id, new Set(mapped.storages.filter((s) => s.shared).map((s) => s.storage)));
    let fc: ForecastInfo[] | null = null;
    if (forecasts && settings.storageForecast.enabled) {
      // The RRD is read at most hourly per storage (the cache's TTL), not on every check.
      const active = mapped.storages.filter((s) => s.status === undefined || s.status === "available");
      const known = new Map((await forecasts.ensure(host, active)).map((f) => [`${f.node}/${f.storage}`, f]));
      fc = mapped.storages.map((s): ForecastInfo => {
        const f = known.get(`${s.node}/${s.storage}`);
        return f
          ? { node: s.node, storage: s.storage, trend: f.trend, daysTo100: f.daysTo100, bytesPerDay: f.bytesPerDay, checkedAt: f.checkedAt, used: f.used, total: f.total }
          : { node: s.node, storage: s.storage, trend: "unknown", daysTo100: null, bytesPerDay: null, used: null, total: null };
      });
    }
    let backupInfo: BackupsInfo | null = null;
    if (backups && (settings.backupAge.enabled || settings.backupDegraded.enabled || settings.taskFailed.enabled) && at >= (nextBackups.get(host.id) ?? 0)) {
      try {
        const bh = backupHost({ id: host.id, pve, config: { sshTarget: host.config?.sshTarget ?? null, sshPort: host.config?.sshPort ?? null } });
        const coverage = await backups.get(bh, { staleDays: settings.backupAge.days, maxAgeMs: BACKUPS_MS / 2 });
        const info = backupsAlertInfo(coverage);
        backupInfo = { ...info, guests: info.guests.filter((g) => !isCopy(temporary, g)) };
        jobRuns.set(
          host.id,
          coverage.runs.filter((r) => r.vmid === null && r.ok !== null).map((r) => ({ node: r.node, starttime: r.starttime, failed: r.ok === false })),
        );
        nextBackups.set(host.id, at + BACKUPS_MS);
        logRead(`${host.id}: backup coverage`, null);
      } catch (e) {
        nextBackups.set(host.id, at + RETRY_MS);
        logRead(`${host.id}: backup coverage`, (e as Error).message);
      }
    }
    return { now: at, pve: { ok: true, ...mapped, tasks: tasks?.filter((t) => !isCopyTask(temporary, t)) ?? null, disks }, temps, reboot, forecasts: fc, backups: backupInfo, jobRuns: jobRuns.get(host.id) ?? null };
  }

  /** The channels' copy of a notification: the same text as the push, plus what the alert is. */
  function toMessage({ host, note, alert }: Tagged): Message {
    const m: Message = {
      kind: note.kind,
      severity: note.severity,
      title: multi ? `${host.name}: ${note.title}` : note.title,
      body: note.body,
      path: withHostParam(note.url, host.id),
    };
    if (alert) m.alert = { id: `${host.id}/${alert.id}`, rule: alert.rule, host: host.id, hostName: host.name, firstSeen: alert.firstSeen, resolvedAt: alert.resolvedAt };
    return m;
  }

  /**
   * During quiet hours, keeps all but the critical notifications back. After them, hands out
   * what was held, once: the list is emptied and saved before anything is sent.
   */
  function quietHours(all: Tagged[]): { out: Tagged[]; morning: MorningItem[]; dropped: number; changed: boolean } {
    const { settings, held } = store.data;
    let changed = false;
    for (const t of all) if (t.note.kind !== "resolve" && breaksThrough(t.note, t.alert)) changed = announced(held, t.host.id, t.note.alertId) || changed;
    if (inQuietHours(settings.quietHours, now())) {
      const out = all.filter((t) => {
        if (breaksThrough(t.note, t.alert)) return true;
        hold(held, t.host.id, t.note, !!t.quiet);
        changed = true;
        return false;
      });
      return { out, morning: [], dropped: 0, changed };
    }
    if (!held.items.length && !held.dropped) return { out: all, morning: [], dropped: 0, changed };
    const morning = morningItems(
      held,
      (hostId, alertId) => {
        const host = hosts.find((h) => h.id === hostId);
        return host ? { name: multi ? host.name : null, alert: engine(hostId).alerts.find((a) => a.id === alertId) } : null;
      },
      settings,
      now(),
    );
    // What the morning message covers is not also sent on its own.
    const covered = new Set(held.items.map((i) => `${i.host}/${i.alertId}`));
    store.data.held = { items: [], dropped: 0 };
    return { out: all.filter((t) => !covered.has(`${t.host.id}/${t.note.alertId}`)), morning, dropped: held.dropped, changed: true };
  }

  function push(note: { title: string; body: string; url: string }, critical: boolean) {
    void pusher.sendAll(note, { urgency: critical ? "high" : "normal" }).catch((e: Error) => console.warn(`alerts: push failed: ${e.message}`));
  }

  function deliverMorning(items: MorningItem[], dropped: number) {
    if (!items.length) return;
    notifier?.dispatchEach((ch) =>
      morningMessage(
        items.filter((i) => (ch.minSeverity !== "critical" || i.severity === "critical") && (ch.sendResolved || i.state !== "resolved")),
        dropped,
      ),
    );
    const m = morningMessage(items.filter((i) => i.push), dropped);
    if (m && pusher.count() > 0) push({ title: m.title, body: m.body, url: m.path }, m.severity === "critical");
  }

  function deliver(all: Tagged[]) {
    if (!all.length) return;
    // Channels first and apart: a push failure (or no device at all) changes nothing for them.
    notifier?.dispatch(all.map(toMessage));
    const notes = all.filter((t) => !t.quiet);
    if (!notes.length || pusher.count() === 0) return;
    const shaped = notes.map(({ host, note }) => ({
      title: multi ? `${host.name}: ${note.title}` : note.title,
      body: note.body,
      url: withHostParam(note.url, host.id),
      severity: note.severity,
    }));
    const title = `${shaped.length} ${notes.every((t) => t.note.kind === "open") ? "new alerts" : "alert updates"}`;
    const batch =
      shaped.length > MAX_PUSHES_PER_CHECK
        ? [{ title, body: shaped.slice(0, 3).map((n) => n.title).join(" · "), url: "/alerts", severity: shaped.some((n) => n.severity === "critical") ? "critical" : "warning" }]
        : shaped;
    for (const n of batch) push({ title: n.title, body: n.body, url: n.url }, n.severity === "critical");
  }

  async function checkOnce(): Promise<void> {
    // Per host, in configuration order, so the pushes come out the same whichever host answers first.
    const notes: Tagged[][] = hosts.map(() => []);
    let changed = false;
    let complete = true;
    await Promise.all(
      hosts.map(async (host, i) => {
        try {
          const snap = await collect(host, store.data.settings);
          // Settings as they are now, not before the await: a mute saved meanwhile must hold.
          const result = evaluate(engine(host.id), snap, store.data.settings, host.id);
          store.data.engines[host.id] = result.state;
          checkedAt.set(host.id, snap.now);
          changed ||= result.changed;
          const byId = new Map(result.state.alerts.map((a) => [a.id, a]));
          for (const note of result.notifications) notes[i]!.push({ host, note, alert: byId.get(note.alertId) });
          for (const note of result.quietResolves ?? []) notes[i]!.push({ host, note, alert: byId.get(note.alertId), quiet: true });
        } catch (e) {
          complete = false;
          console.error(`alerts: ${host.id}: check failed:`, e);
        }
      }),
    );
    const quiet = quietHours(notes.flat());
    if (changed || quiet.changed) await store.save().catch((e: Error) => console.warn(`alerts: cannot save: ${e.message}`));
    deliverMorning(quiet.morning, quiet.dropped);
    deliver(quiet.out);
    // The outage ping: only once a whole pass is through, so a hung or failing checker stops it.
    // An unreachable Proxmox host is a result like any other, not a failure.
    if (complete && !stopped) void notifier?.ping();
  }

  function check(): Promise<void> {
    running ??= checkOnce()
      .catch((e: Error) => console.error("alerts: check failed:", e))
      .finally(() => (running = null));
    return running;
  }

  function schedule(ms: number) {
    if (stopped) return;
    timer = setTimeout(() => void check().finally(() => schedule(CHECK_MS)), ms);
    timer.unref();
  }

  /** `<host id>/<engine id>` from the API back to the host and the engine's alert id. */
  const find = (id: string): { host: AlertHost; alertId: string } | null => {
    for (const host of hosts) if (id.startsWith(`${host.id}/`)) return { host, alertId: id.slice(host.id.length + 1) };
    return null;
  };

  const shown = (host: AlertHost, a: Alert) => ({
    ...publicAlert(a),
    id: `${host.id}/${a.id}`,
    url: withHostParam(a.url, host.id),
    host: host.id,
    hostName: host.name,
  });

  /** What the daily summary reports: from the engine state and the forecast cache, nothing read. */
  notifier?.setSummarySource(() => ({
    multi,
    hosts: hosts.map((h) =>
      summarizeHost(
        {
          name: h.name,
          reachable: engine(h.id).pveFailures === 0,
          alerts: engine(h.id).alerts,
          counting: (a) => needsAttention(a, now()),
          forecasts: (forecasts?.cached(h.id) ?? []).map((f) => ({ ...f, shared: !!sharedStorages.get(h.id)?.has(f.storage) })),
        },
        now(),
      ),
    ),
  }));

  return {
    start(firstDelayMs = 5000) {
      stopped = false;
      schedule(firstDelayMs);
      notifier?.start();
    },
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      notifier?.stop();
    },
    /** Notification channels; null when the service runs without them. */
    channels: notifier ?? null,
    check,
    /**
     * `open`: the alerts that count (see `needsAttention`: unresolved, not acknowledged, not
     * snoozed); `hosts[].open`/`critical` count those per host. Acknowledged and snoozed
     * alerts are listed apart and never counted.
     */
    list() {
      const at = now();
      const raw = hosts.flatMap((h) => engine(h.id).alerts.map((a) => ({ a, view: shown(h, a) })));
      const all = raw.map((r) => r.view);
      const counting = raw.filter((r) => needsAttention(r.a, at)).map((r) => r.view);
      const unresolved = raw.filter((r) => r.a.resolvedAt === null && !needsAttention(r.a, at)).map((r) => r.view);
      const status = hosts.map((h) => {
        const mine = counting.filter((a) => a.host === h.id);
        return {
          id: h.id,
          name: h.name,
          reachable: engine(h.id).pveFailures === 0,
          checkedAt: checkedAt.get(h.id) ?? null,
          open: mine.length,
          critical: mine.filter((a) => a.severity === "critical").length,
        };
      });
      const times = status.map((s) => s.checkedAt).filter((t): t is number => t !== null);
      return {
        open: counting.sort((a, b) => b.firstSeen - a.firstSeen),
        acknowledged: unresolved.filter((a) => a.ackedAt !== null).sort((a, b) => (b.ackedAt ?? 0) - (a.ackedAt ?? 0)),
        snoozed: unresolved.filter((a) => a.ackedAt === null).sort((a, b) => (a.snoozedUntil ?? 0) - (b.snoozedUntil ?? 0)),
        recent: all.filter((a) => a.resolvedAt !== null).sort((a, b) => (b.resolvedAt ?? 0) - (a.resolvedAt ?? 0)),
        checkedAt: times.length ? Math.min(...times) : null,
        pveReachable: status.every((s) => s.reachable),
        hosts: status,
      };
    },
    /** Acknowledge, snooze, dismiss (and undo the first two) one alert by its API id. */
    async act(id: string, action: AlertAction) {
      const found = find(id);
      if (!found) return { error: "No such alert", status: 404 as const };
      const result = applyAction(engine(found.host.id), found.alertId, action, now());
      if ("error" in result) return result;
      store.data.engines[found.host.id] = result.state;
      await store.save();
      return { alert: shown(found.host, result.alert) };
    },
    /** Mutes what the alert is about on its host and closes its open alerts at once. */
    async mute(id: string): Promise<{ error: string; status: 404 | 409 } | { mute: Mute; settings: AlertSettings }> {
      const found = find(id);
      const alert = found && engine(found.host.id).alerts.find((a) => a.id === found.alertId);
      if (!found || !alert) return { error: "No such alert", status: 404 };
      const subject = muteSubject(alert);
      if (subject === null) return { error: "This alert cannot be muted", status: 409 };
      const mute = { host: found.host.id, rule: alert.rule, subject, label: muteLabel(alert), createdAt: now() };
      store.data.settings = { ...store.data.settings, muted: addMute(store.data.settings.muted, mute) };
      store.data.engines[found.host.id] = closeMuted(engine(found.host.id), store.data.settings.muted, found.host.id, now()).state;
      await store.save();
      return { mute, settings: store.data.settings };
    },
    /** Closes, silently, the open backup age alerts of guests that need no backup (any more). */
    async closeBackupAge(host: string, guests: readonly { type: string; vmid: number }[]): Promise<void> {
      const about = guests.map((g): Mute => ({ host, rule: "backupAge", subject: `${g.type}/${g.vmid}`, label: "", createdAt: 0 }));
      const { state, changed } = closeMuted(engine(host), about, host, now());
      if (!changed) return;
      store.data.engines[host] = state;
      await store.save();
    },
    /** `<host>/<type>/<vmid>` of guests whose stop is acknowledged, snoozed or muted (for the overview). */
    handledGuests(): Set<string> {
      const at = now();
      const out = new Set<string>();
      for (const m of store.data.settings.muted) if (m.rule === "guestStopped") out.add(`${m.host}/${m.subject}`);
      for (const h of hosts)
        for (const a of engine(h.id).alerts) {
          if (a.rule !== "guestStopped" || a.resolvedAt !== null || needsAttention(a, at)) continue;
          const subject = muteSubject(a);
          if (subject) out.add(`${h.id}/${subject}`);
        }
      return out;
    },
    settings: () => store.data.settings,
    async updateSettings(patch: unknown) {
      const result = applySettingsPatch(store.data.settings, patch);
      if ("errors" in result) return result;
      store.data.settings = result.settings;
      await store.save();
      return result;
    },
    publicKey: () => store.data.vapid.publicKey,
    async subscribe(input: unknown, userAgent?: string) {
      const parsed = parseSubscription(input);
      if ("error" in parsed) return parsed;
      await pusher.subscribe(parsed.subscription, uaFamily(userAgent));
      return { ok: true as const };
    },
    unsubscribe: (endpoint: string) => pusher.unsubscribe(endpoint),
    isSubscribed: (endpoint: string) => pusher.isSubscribed(endpoint),
    devices: () => pusher.count(),
    deviceList: (endpoint?: string) => pusher.list(endpoint),
    removeDevice: (id: string) => pusher.remove(id),
    removeAllDevices: () => pusher.removeAll(),
    removeOtherDevices: (endpoint?: string) => pusher.removeOthers(endpoint),
    /** A push to every device that is not about an alert (an agent waiting for approval). */
    notify: (note: { title: string; body: string; url: string }) => {
      // Every enabled channel (as critical, so a channel set to critical-only still gets it), then push.
      notifier?.dispatch([{ kind: "open", severity: "critical", title: note.title, body: note.body, path: note.url }]);
      push(note, true);
    },
    test: (only?: string) =>
      pusher.sendAll({ title: "PocketPVE test", body: "Push notifications work on this device.", url: "/alerts" }, only === undefined ? {} : { only }),
  };
}

export type Alerts = ReturnType<typeof createAlerts>;
