/** Shared shapes of the alert engine, its settings and the data one check collects. */

export type Severity = "warning" | "critical";
export const RULES = [
  "guestStopped",
  "taskFailed",
  "storage",
  "smart",
  "temperature",
  "rebootRequired",
  "unreachable",
  "storageForecast",
  "backupAge",
  "backupDegraded",
] as const;
export type RuleId = (typeof RULES)[number];

export interface Alert {
  /** Unique per occurrence: `<key>@<firstSeen in base 36>`. */
  id: string;
  /** What the alert is about (`storage:proxmox/local-lvm`); at most one open alert per key. */
  key: string;
  rule: RuleId;
  severity: Severity;
  title: string;
  body: string;
  /** Path inside the app, e.g. `/guests/qemu/106`. */
  url: string;
  /** Epoch milliseconds. */
  firstSeen: number;
  resolvedAt: number | null;
  /** Internal: consecutive checks the condition was clear (anti-flap). */
  clearStreak?: number;
  /** Internal, storage forecasts: when the last reading counted as clear was taken. */
  clearReading?: number;
  /** Internal: event alerts (failed task, SMART counter rise) close by themselves at this time. */
  expiresAt?: number;
  /** Internal, failed tasks: `type/id/endtime` so a later success of the same job resolves it. */
  task?: { type: string; id: string; /** Absent in alerts stored by 0.1.x. */ node?: string; endtime: number; /** Failures folded into this alert. */ count?: number };
  /** Acknowledged at (epoch ms): still open and listed, but not counted and not pushed. */
  ackedAt: number | null;
  /** The severity when it was acknowledged; rising above it ends the acknowledgement. */
  ackedSeverity?: Severity;
  /** Snoozed until (epoch ms): not counted and silent until then. */
  snoozedUntil: number | null;
  /** How it was closed by hand, when it was. */
  closedBy?: "dismissed" | "muted";
}

/** A per-host exception: this rule never raises for this subject on this host. */
export interface Mute {
  host: string;
  rule: RuleId;
  /** What the rule is about: `qemu/106` (guestStopped, backupAge), `106` (taskFailed), `proxmox/local-lvm` (storage, storageForecast), a disk serial (smart, backupDegraded), `chip/label`, `reboot`. */
  subject: string;
  /** For display: "web (VM 106)", "local-lvm on proxmox". */
  label: string;
  /** Epoch ms. */
  createdAt: number;
}

export interface AlertSettings {
  guestStopped: { enabled: boolean };
  taskFailed: { enabled: boolean; backupsOnly: boolean };
  storage: { enabled: boolean; warnPct: number; critPct: number };
  smart: { enabled: boolean };
  /** `crit`: alert at the sensor's crit (its high when it has no crit). `high`: already at high. */
  temperature: { enabled: boolean; threshold: "crit" | "high" };
  /** A new kernel or updated libraries wait for a reboot. */
  rebootRequired: { enabled: boolean };
  /** Alert after more than `checks` failed checks in a row. */
  unreachable: { enabled: boolean; checks: number };
  /** The fill forecast reaches 100 % within `warnDays` (warning) or `critDays` (critical). */
  storageForecast: { enabled: boolean; warnDays: number; critDays: number };
  /** A guest's newest backup is older than `days` (or there is none). */
  backupAge: { enabled: boolean; days: number };
  /** Every backup of some guests sits on a disk with SMART trouble. */
  backupDegraded: { enabled: boolean };
  /** Also push once when an alert resolves (recovery from "unreachable" is always pushed, unless acknowledged or snoozed). */
  notifyResolved: boolean;
  /** Subjects that never raise an alert (Settings > Notifications > Muted). */
  muted: Mute[];
  /** Only critical notifications go out between `start` and `end` (`HH:MM`, server-local). */
  quietHours: QuietHours;
}

export interface QuietHours {
  enabled: boolean;
  start: string;
  end: string;
}

/** An alert whose notification waits for the end of quiet hours. */
export interface HeldItem {
  host: string;
  alertId: string;
  /** As first held, for an alert no longer in the history by then. */
  title: string;
  severity: Severity;
  /** Its opening was never sent. */
  unsent: boolean;
  /** A "Resolved" note waits; `channels`: push does not get it. */
  resolve: "all" | "channels" | null;
}

export interface HeldState {
  items: HeldItem[];
  /** Alerts that did not fit (see MAX_HELD). */
  dropped: number;
}

export const DEFAULT_SETTINGS: AlertSettings = {
  guestStopped: { enabled: true },
  taskFailed: { enabled: true, backupsOnly: false },
  storage: { enabled: true, warnPct: 90, critPct: 95 },
  smart: { enabled: true },
  temperature: { enabled: true, threshold: "crit" },
  rebootRequired: { enabled: true },
  unreachable: { enabled: true, checks: 3 },
  storageForecast: { enabled: true, warnDays: 14, critDays: 3 },
  backupAge: { enabled: true, days: 2 },
  backupDegraded: { enabled: true },
  notifyResolved: false,
  muted: [],
  quietHours: { enabled: false, start: "22:00", end: "07:00" },
};

export interface SmartCounters {
  reallocated?: number;
  pending?: number;
  uncorrectable?: number;
  /** NVMe "Media and Data Integrity Errors". */
  mediaErrors?: number;
}

export interface EngineState {
  alerts: Alert[];
  /** Guest status from the last good check, `qemu/106` -> `running`. Null: take a new baseline. */
  guests: Record<string, string> | null;
  /** Epoch seconds of the last good check, for matching stop tasks. */
  lastOkCheck: number | null;
  /** Highest task endtime already looked at (epoch seconds). Null: baseline on the next check. */
  taskCursor: number | null;
  /** Tasks already looked at that ended within LATE_TASK_S of the cursor, `upid` -> endtime. */
  taskSeen?: Record<string, number>;
  /** SMART counters per disk serial. */
  smart: Record<string, SmartCounters>;
  pveFailures: number;
}

export const emptyState = (): EngineState => ({
  alerts: [],
  guests: null,
  lastOkCheck: null,
  taskCursor: null,
  smart: {},
  pveFailures: 0,
});

export interface GuestInfo {
  type: "qemu" | "lxc";
  vmid: number;
  name?: string;
  node: string;
  status: string;
  template?: boolean;
}

export interface StorageInfo {
  node: string;
  storage: string;
  /** One storage every node sees (NFS, PBS, Ceph). */
  shared?: boolean;
  status?: string;
  disk?: number;
  maxdisk?: number;
}

export interface TaskInfo {
  upid: string;
  type: string;
  id: string;
  node: string;
  starttime: number;
  endtime?: number;
  status?: string;
}

export interface DiskInfo {
  devpath: string;
  serial: string;
  model?: string;
  /** As PVE reports it: PASSED, OK, FAILED, UNKNOWN, ... */
  health: string;
  counters: SmartCounters;
}

/** What tells one disk from another: its serial, else its path (PVE says "unknown" when udev has none). */
export const diskId = (d: { serial: string; devpath: string }) => (d.serial && d.serial.toLowerCase() !== "unknown" ? d.serial : d.devpath);
/** " (serial X)" for a disk that has one. */
export const serialPart = (id: string) => (id.startsWith("/dev/") ? "" : ` (serial ${id})`);

export interface TempReading {
  chip: string;
  label: string;
  temp: number;
  high?: number;
  crit?: number;
}

/** Everything one check saw. `null` for a part means "not looked at this time": its alerts stay as they are. */
export interface Snapshot {
  /** Epoch milliseconds. */
  now: number;
  pve:
    | { ok: true; guests: GuestInfo[]; storages: StorageInfo[]; tasks: TaskInfo[] | null; disks: DiskInfo[] | null }
    | { ok: false; error: string };
  temps: TempReading[] | null;
  /** The host's reboot-required check; null when not looked at or unknown. */
  reboot?: RebootInfo | null;
  /** Storage fill forecasts (cached hourly by the checker); null or absent when not looked at. */
  forecasts?: ForecastInfo[] | null;
  /** Backup coverage (read every few minutes by the checker); null or absent when not looked at. */
  backups?: BackupsInfo | null;
  /** Backup job runs from the last coverage read (kept between reads), for "N runs in a row". */
  jobRuns?: JobRunInfo[] | null;
}

export interface JobRunInfo {
  node: string;
  /** Epoch seconds. */
  starttime: number;
  failed: boolean;
}

/** What the backup rules need of the coverage (see server/src/backups.ts). */
export interface BackupsInfo {
  /** False when a backup storage could not be read: ages are not trusted, nothing opens or clears. */
  complete: boolean;
  guests: { type: "qemu" | "lxc"; vmid: number; name?: string; template: boolean; lastAt: number | null; lastStorage: string | null; /** Some of its backups could not be read (offline node). */ unread?: boolean }[];
  /** Disks holding the only backups of some guests; null when the disks are not known. */
  degradedDisks: DegradedBackupDisk[] | null;
}

export interface DegradedBackupDisk {
  /** Serial, else the device path. */
  id: string;
  devpath: string;
  model?: string;
  problems: string[];
  /** SMART health itself fails (not just counters). */
  failing: boolean;
  storages: string[];
  /** Guests whose every backup is on this disk. */
  guests: number;
}

/** One storage's fill forecast, as the engine needs it (see server/src/forecast.ts). */
export interface ForecastInfo {
  node: string;
  storage: string;
  /** `unknown`: not enough data, inactive or not read: never opens or resolves anything. */
  trend: "growing" | "steady" | "unknown";
  /** Days until 100 % at the current rate; null unless growing. */
  daysTo100: number | null;
  bytesPerDay: number | null;
  /** When the history behind it was read (epoch ms): the same reading counts once towards clearing. */
  checkedAt?: number;
  used: number | null;
  total: number | null;
}

export interface RebootInfo {
  required: boolean;
  runningKernel?: string | null;
  newestKernel?: string | null;
  kernelPending?: boolean;
  packages?: string[];
}

/** What goes to the phone: never more than this. */
export interface PushPayload {
  title: string;
  body: string;
  url: string;
}

export interface Notification extends PushPayload {
  /** `remind`: a snooze ran out and the alert is still open. */
  kind: "open" | "escalate" | "resolve" | "remind";
  severity: Severity;
  alertId: string;
}
