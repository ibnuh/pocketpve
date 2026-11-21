/** Backup coverage (`GET /api/backups`, docs/app-api.md#backup-coverage) and backup jobs
 *  (`cluster/backup`): the queries, the job form and what it sends, schedules in words. */
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import type { UseQueryResult } from "@tanstack/react-query";
import { app, pve, pvePath } from "./api.ts";
import type { Params } from "./api.ts";
import type { BackupJob } from "./node-queries.ts";
import { useSession } from "./queries.ts";

// ---------------------------------------------------------------------------------------
// Coverage (server shapes, see server/src/backups.ts)
// ---------------------------------------------------------------------------------------

export interface DiskHealth {
  devpath: string;
  serial: string;
  model?: string;
  health: string;
  reallocated?: number;
  pending?: number;
  uncorrectable?: number;
  mediaErrors?: number;
  problems: string[];
}

export interface GuestCoverage {
  vmid: number;
  type: "qemu" | "lxc";
  name?: string;
  node: string;
  template: boolean;
  last: { at: number; size: number; storage: string; node: string; volid: string } | null;
  lastAttempt: { at: number; ok: boolean; error?: string; upid: string } | null;
  count: number;
  bytes: number;
  storages: string[];
  copies: number;
  jobs: string[];
  excludedBy: string[];
  excludedVolumes: { id: string; name: string; reason: string }[];
  stale: boolean;
  noJob: boolean;
  singleCopy: boolean;
  onDegradedOnly: boolean;
  ageDays: number | null;
}

export interface BackupVolume {
  node: string;
  storage: string;
  volid: string;
  vmid: number | null;
  ctime: number;
  size: number;
  protected: boolean;
  subtype?: string;
  notes?: string;
}

export interface StorageCoverage {
  storage: string;
  node: string;
  type: string;
  path?: string;
  content: string[];
  allowsBackup: boolean;
  shared: boolean;
  disabled: boolean;
  backups: number;
  bytes: number;
  device: { source: string; disks: DiskHealth[] } | null;
  degraded: boolean;
  sameDeviceAs: string[];
  readable: boolean;
}

export interface JobRun {
  upid: string;
  node: string;
  starttime: number;
  endtime?: number;
  status?: string;
  user?: string;
  ok: boolean | null;
  vmid: number | null;
  failed: { vmid: number; ok: boolean; error?: string }[];
  guests: number | null;
}

export interface Coverage {
  checkedAt: number;
  staleDays: number;
  complete: boolean;
  deviceNote: string | null;
  failStreak: number;
  summary: { guests: number; stale: number; noJob: number; singleCopy: number; onDegradedOnly: number; orphans: number; orphanBytes: number };
  guests: GuestCoverage[];
  orphans: { vmid: number; volumes: BackupVolume[]; bytes: number; last: number }[];
  storages: StorageCoverage[];
  runs: JobRun[];
}

/** Per host (the request names it): under ["host"], so a host switch drops it; under
 *  ["pve"]-independent keys, so it is refetched by hand after backup changes. */
export const coverageKey = (days: number) => ["host", "backups", days] as const;

export function useCoverage(days: number): UseQueryResult<Coverage> {
  const me = useSession();
  return useQuery({
    queryKey: coverageKey(days),
    queryFn: ({ signal }) => app.get<Coverage>(`backups?days=${days}`, signal),
    enabled: !!me,
    // The server caches it for a minute; it reads every backup storage's content.
    staleTime: 60_000,
    refetchInterval: 2 * 60_000,
    placeholderData: keepPreviousData,
  });
}

/** What a mount point or disk left out of backups means, in words. */
export function excludedReason(reason: string): string {
  if (reason === "disabled" || reason === "backup=no") return "backup=0: not in backups";
  if (reason === "not a volume") return "bind mount: never in backups";
  return reason;
}

/** "Guest needs attention" in one tone. */
export function guestTone(g: GuestCoverage): "ok" | "warn" | "err" | "off" {
  if (g.template) return "off";
  if (g.last === null || g.onDegradedOnly) return "err";
  if (g.stale || g.noJob || g.singleCopy || g.lastAttempt?.ok === false) return "warn";
  return "ok";
}

export type GuestFilter = "all" | "attention" | "stale" | "nojob" | "single";

export function filterGuests(list: GuestCoverage[], f: GuestFilter): GuestCoverage[] {
  const real = list.filter((g) => !g.template || f === "all");
  switch (f) {
    case "attention":
      return real.filter((g) => guestTone(g) !== "ok");
    case "stale":
      return real.filter((g) => g.stale);
    case "nojob":
      return real.filter((g) => g.noJob);
    case "single":
      return real.filter((g) => g.singleCopy || g.onDegradedOnly);
    default:
      return real;
  }
}

// ---------------------------------------------------------------------------------------
// Backup jobs: the form
// ---------------------------------------------------------------------------------------

export type Selection = "all" | "include" | "exclude" | "pool";
export type Retention = "storage" | "keep" | "never";
export type NotifyMode = "auto" | "notification-system" | "legacy-sendmail" | "none";

export interface JobForm {
  selection: Selection;
  /** Guests to back up (`include`) or to leave out (`exclude`). */
  vmids: number[];
  pool: string;
  storage: string;
  schedule: string;
  mode: "snapshot" | "suspend" | "stop";
  compress: "zstd" | "gzip" | "lzo" | "0";
  retention: Retention;
  keepLast: string;
  keepDaily: string;
  keepWeekly: string;
  keepMonthly: string;
  /** keep-all, keep-hourly, keep-yearly of a stored job: not editable here, but kept. */
  keepOther: Record<string, string>;
  notesTemplate: string;
  comment: string;
  enabled: boolean;
  notify: NotifyMode;
  mailto: string;
  mailWhen: "always" | "failure";
}

/** The fields of a job this form edits (the rest stays as it is). */
export interface JobConfig extends BackupJob {
  "notes-template"?: string;
  remove?: 0 | 1 | string | number;
  "notification-mode"?: string;
  mailto?: string;
  mailnotification?: string;
  node?: string;
}

export const SCHEDULE_PRESETS = [
  { value: "02:00", label: "Daily 02:00" },
  { value: "sun 03:00", label: "Weekly Sun 03:00" },
] as const;

export const newJobForm = (storage = ""): JobForm => ({
  selection: "all",
  vmids: [],
  pool: "",
  storage,
  schedule: "02:00",
  mode: "snapshot",
  compress: "zstd",
  retention: "keep",
  keepLast: "",
  keepDaily: "7",
  keepWeekly: "4",
  keepMonthly: "",
  keepOther: {},
  notesTemplate: "{{guestname}}",
  comment: "",
  enabled: true,
  notify: "auto",
  mailto: "",
  mailWhen: "always",
});

export function parsePrune(prune: BackupJob["prune-backups"]): Record<string, string> {
  if (!prune) return {};
  if (typeof prune === "string")
    return Object.fromEntries(
      prune
        .split(",")
        .map((p) => p.split("=").map((x) => x.trim()))
        .filter((p): p is [string, string] => p.length === 2 && !!p[0]),
    );
  return Object.fromEntries(Object.entries(prune).map(([k, v]) => [k, String(v)]));
}

const ids = (s: string | undefined) =>
  (s ?? "")
    .split(/[,;\s]+/)
    .filter((x) => /^\d+$/.test(x))
    .map(Number);
const off = (v: unknown) => v !== undefined && v !== null && /^(0|false|no)$/i.test(String(v));

export function jobToForm(j: JobConfig): JobForm {
  const prune = parsePrune(j["prune-backups"]);
  const selection: Selection = j.pool ? "pool" : j.all ? (ids(j.exclude).length ? "exclude" : "all") : "include";
  const retention: Retention = off(j.remove) ? "never" : Object.keys(prune).length ? "keep" : "storage";
  const mode = j.mode === "stop" || j.mode === "suspend" ? j.mode : "snapshot";
  const compress = j.compress === "gzip" || j.compress === "lzo" || j.compress === "0" ? j.compress : "zstd";
  const notify = (["auto", "notification-system", "legacy-sendmail", "none"] as const).find((m) => m === j["notification-mode"]) ?? "auto";
  return {
    selection,
    vmids: selection === "include" ? ids(j.vmid) : ids(j.exclude),
    pool: j.pool ?? "",
    storage: j.storage ?? "",
    schedule: j.schedule ?? "",
    mode,
    compress,
    retention,
    keepLast: prune["keep-last"] ?? "",
    keepDaily: prune["keep-daily"] ?? "",
    keepWeekly: prune["keep-weekly"] ?? "",
    keepMonthly: prune["keep-monthly"] ?? "",
    keepOther: Object.fromEntries(Object.entries(prune).filter(([k]) => ["keep-all", "keep-hourly", "keep-yearly"].includes(k))),
    notesTemplate: j["notes-template"] ?? "",
    comment: j.comment ?? "",
    enabled: j.enabled !== 0,
    notify,
    mailto: j.mailto ?? "",
    mailWhen: j.mailnotification === "failure" ? "failure" : "always",
  };
}

/** Whether the job would back up a protected guest (a pool: its members are not known here). */
export function includesProtected(f: Pick<JobForm, "selection" | "vmids">, protectedVmids: readonly number[]): boolean {
  if (!protectedVmids.length) return false;
  if (f.selection === "pool") return true;
  if (f.selection === "include") return f.vmids.some((v) => protectedVmids.includes(v));
  if (f.selection === "all") return true;
  return protectedVmids.some((v) => !f.vmids.includes(v));
}

/** The form with what the server requires for a protected guest applied. */
export function effectiveForm(f: JobForm, protectedVmids: readonly number[]): JobForm {
  return includesProtected(f, protectedVmids) ? { ...f, mode: "snapshot", retention: "never" } : f;
}

const PRUNE_ORDER = ["keep-all", "keep-last", "keep-hourly", "keep-daily", "keep-weekly", "keep-monthly", "keep-yearly"];
/** `keep-weekly=4,keep-daily=7` -> `keep-daily=7,keep-weekly=4`: one spelling, to compare. */
function canonicalPrune(prune: Record<string, string>): string {
  return Object.entries(prune)
    .sort(([a], [b]) => PRUNE_ORDER.indexOf(a) - PRUNE_ORDER.indexOf(b))
    .map(([k, v]) => `${k}=${v}`)
    .join(",");
}

export function retentionString(f: Pick<JobForm, "keepLast" | "keepDaily" | "keepWeekly" | "keepMonthly"> & { keepOther?: Record<string, string> }): string {
  const keep: Record<string, string> = {};
  for (const [k, v] of Object.entries(f.keepOther ?? {})) if (/^\d+$/.test(v) && Number(v) > 0) keep[k] = String(Number(v));
  for (const [k, v] of [
    ["keep-last", f.keepLast],
    ["keep-daily", f.keepDaily],
    ["keep-weekly", f.keepWeekly],
    ["keep-monthly", f.keepMonthly],
  ] as const) {
    const n = v.trim();
    if (/^\d+$/.test(n) && Number(n) > 0) keep[k] = String(Number(n));
  }
  return canonicalPrune(keep);
}

export interface FormErrors {
  [field: string]: string;
}

export function validateJob(f: JobForm): FormErrors {
  const e: FormErrors = {};
  if (!f.storage) e.storage = "Pick a storage that allows backups";
  if (!f.schedule.trim()) e.schedule = "Enter a schedule";
  if (f.selection === "include" && !f.vmids.length) e.vmids = "Pick at least one guest";
  if (f.selection === "pool" && !f.pool.trim()) e.pool = "Enter a pool";
  for (const k of ["keepLast", "keepDaily", "keepWeekly", "keepMonthly"] as const)
    if (f[k].trim() && !/^\d+$/.test(f[k].trim())) e[k] = "A whole number";
  if (f.retention === "keep" && !retentionString(f)) e.keepDaily = "Keep at least one backup, or use the storage's retention";
  if (f.notify === "legacy-sendmail" && !f.mailto.trim()) e.mailto = "Enter an e-mail address";
  return e;
}

/** Every job parameter the form sets, as PVE stores it (strings; absent: not set). */
function formParams(f: JobForm): Record<string, string> {
  const p: Record<string, string> = {
    storage: f.storage,
    schedule: f.schedule.trim(),
    mode: f.mode,
    compress: f.compress,
    enabled: f.enabled ? "1" : "0",
  };
  if (f.selection === "pool") p.pool = f.pool.trim();
  else if (f.selection === "include") p.vmid = f.vmids.join(",");
  else {
    p.all = "1";
    if (f.selection === "exclude" && f.vmids.length) p.exclude = f.vmids.join(",");
  }
  if (f.selection !== "all" && f.selection !== "exclude") p.all = "0";
  if (f.retention === "keep") p["prune-backups"] = retentionString(f);
  if (f.retention === "never") p.remove = "0";
  if (f.notesTemplate.trim()) p["notes-template"] = f.notesTemplate.trim();
  if (f.comment.trim()) p.comment = f.comment.trim();
  if (f.notify !== "auto") p["notification-mode"] = f.notify;
  if (f.notify === "legacy-sendmail") {
    p.mailto = f.mailto.trim();
    p.mailnotification = f.mailWhen;
  }
  return p;
}

const SELECTION_KEYS = ["all", "vmid", "exclude", "pool"];
/** Keys the server's protected-guest guard reads together: sent together. */
const GUARDED_KEYS = [...SELECTION_KEYS, "mode", "prune-backups", "remove"];

/** The stored job as this form would send it: fields the form does not show never count as changes. */
const storedParams = (j: JobConfig): Record<string, string> => formParams(jobToForm(j));

/**
 * The body of `POST cluster/backup` (with `id`) or, given the stored job, of
 * `PUT cluster/backup/<id>`: only what changed, `delete` for what was cleared, and the
 * selection, mode and pruning together whenever one of them changes (the server's guard
 * must see the whole picture when a protected guest may be included).
 */
/** What differs between the stored job and the wanted parameters: changed keys, cleared keys. */
function diffParams(have: Record<string, string>, want: Record<string, string>) {
  const body: Params = {};
  const del: string[] = [];
  for (const [k, v] of Object.entries(want)) if (have[k] !== v) body[k] = v;
  // `all` and `enabled` are always in `want`; `remove=1` is PVE's default, absent is the same.
  for (const k of Object.keys(have)) if (!(k in want) && !(k === "remove" && have.remove === "1")) del.push(k);
  return { body, del, guarded: GUARDED_KEYS.some((k) => k in body || del.includes(k)) };
}

export function jobBody(f: JobForm, protectedVmids: readonly number[], stored?: JobConfig, id?: string): Params {
  if (!stored) {
    const want = formParams(effectiveForm(f, protectedVmids));
    return { ...(id ? { id } : {}), ...want, ...(want.all === "0" ? { all: undefined } : {}) };
  }
  const have = storedParams(stored);
  // An edit that leaves guests, mode and pruning alone (schedule, storage, enabled, notes) is
  // sent as it is: a job set up before keeps its retention. Otherwise the protected-guest
  // rules apply and the guarded keys go together.
  let { body, del, guarded } = diffParams(have, formParams(f));
  if (guarded) {
    const want = formParams(effectiveForm(f, protectedVmids));
    ({ body, del } = diffParams(have, want));
    for (const k of GUARDED_KEYS) if (want[k] !== undefined) body[k] = want[k];
  }
  if (del.length) body.delete = del.join(",");
  return body;
}

/** Whether saving this edit changes guests, mode or pruning (then the protected-guest rules apply). */
export const touchesGuarded = (f: JobForm, stored: JobConfig): boolean => diffParams(storedParams(stored), formParams(f)).guarded;

// ---------------------------------------------------------------------------------------
// Run now: the job's parameters for `POST nodes/<node>/vzdump`, per node
// ---------------------------------------------------------------------------------------

export interface GuestRef {
  vmid: number;
  node: string;
  template?: boolean | 0 | 1;
}

/** Job keys that are not vzdump parameters, or are replaced by the per-node guest list. */
const RUN_SKIP = new Set(["id", "type", "schedule", "enabled", "next-run", "comment", "repeat-missed", "node", "all", "vmid", "exclude", "pool", "starttime", "dow", "remove", "prune-backups", "digest"]);

export interface RunPlan {
  node: string;
  body: Params;
}

/** Guests the job backs up, per node (PVE's own "Run now" does the same). */
export function runPlan(j: JobConfig, guests: GuestRef[], protectedVmids: readonly number[], poolMembers: number[] = []): { plans: RunPlan[]; protectedIncluded: boolean; blocked?: string } {
  const exclude = ids(j.exclude);
  const pick = (g: GuestRef) =>
    !g.template &&
    (!j.node || j.node === g.node) &&
    (j.pool ? poolMembers.includes(g.vmid) && !exclude.includes(g.vmid) : j.all ? !exclude.includes(g.vmid) : ids(j.vmid).includes(g.vmid));
  const chosen = guests.filter(pick);
  const protectedIncluded = chosen.some((g) => protectedVmids.includes(g.vmid));
  if (protectedIncluded && j.mode && j.mode !== "snapshot")
    return { plans: [], protectedIncluded, blocked: `This job uses ${j.mode} mode and includes a protected guest; PocketPVE only backs up protected guests in snapshot mode.` };
  // Everything the job sets goes along (bandwidth, fleecing, zstd threads, performance, ...),
  // except what only a schedule has and the selection, which becomes a per-node vmid list.
  const base: Params = { mode: "snapshot" };
  for (const [k, v] of Object.entries(j as unknown as Record<string, unknown>)) {
    if (RUN_SKIP.has(k) || v === undefined || v === null || v === "") continue;
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") base[k] = v;
    else if (typeof v === "object" && !Array.isArray(v) && k !== "prune-backups")
      base[k] = Object.entries(v as Record<string, unknown>).map(([a, b]) => `${a}=${String(b)}`).join(",");
    // Lists (exclude-path) cannot travel as one form field here: left to the job's own runs.
  }
  if (protectedIncluded) {
    base.remove = 0;
  } else {
    const prune = parsePrune(j["prune-backups"]);
    if (Object.keys(prune).length) base["prune-backups"] = canonicalPrune(prune);
    if (off(j.remove)) base.remove = 0;
  }
  const nodes = [...new Set(chosen.map((g) => g.node))].sort();
  return {
    plans: nodes.map((node) => ({ node, body: { ...base, vmid: chosen.filter((g) => g.node === node).map((g) => g.vmid).sort((a, b) => a - b).join(",") } })),
    protectedIncluded,
  };
}

// ---------------------------------------------------------------------------------------
// Schedules
// ---------------------------------------------------------------------------------------

const DAYS: Record<string, string> = { mon: "Monday", tue: "Tuesday", wed: "Wednesday", thu: "Thursday", fri: "Friday", sat: "Saturday", sun: "Sunday" };
const plural = (d: string) => `${DAYS[d]}s`;

function daysInWords(spec: string): string | null {
  const parts = spec.toLowerCase().split(",");
  const words: string[] = [];
  for (const p of parts) {
    const range = /^(mon|tue|wed|thu|fri|sat|sun)\.\.(mon|tue|wed|thu|fri|sat|sun)$/.exec(p);
    if (range) words.push(`${DAYS[range[1]!]} to ${DAYS[range[2]!]}`);
    else if (DAYS[p]) words.push(plural(p));
    else return null;
  }
  return words.join(", ");
}

function timeInWords(spec: string): string | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(spec);
  if (m) return `${m[1]!.padStart(2, "0")}:${m[2]}`;
  const every = /^\*\/(\d+)$/.exec(spec);
  if (every) return `every ${every[1]} minutes`;
  const hourly = /^(\*|\d{1,2}(?:\.\.\d{1,2})?)(?:\/(\d+))?:(\d{2})$/.exec(spec);
  if (hourly) {
    const [, h, step, min] = hourly;
    if (h === "*" && !step) return `every hour at :${min}`;
    if (h === "*" && step) return `every ${step} hours at :${min}`;
    if (step) return `every ${step} hours from ${h!.padStart(2, "0")}:${min}`;
  }
  return null;
}

/** "Every day at 02:00", "Sundays at 03:00", "Monday to Friday at 22:30"; null when it is
 *  something this does not put into words (the next runs from PVE still show). */
export function describeSchedule(schedule: string): string | null {
  const s = schedule.trim().toLowerCase().replace(/\s+/g, " ");
  if (!s) return null;
  const words: Record<string, string> = {
    daily: "Every day at 00:00",
    weekly: "Mondays at 00:00",
    monthly: "The first of every month at 00:00",
    hourly: "Every hour",
    minutely: "Every minute",
    yearly: "Every 1 January at 00:00",
    annually: "Every 1 January at 00:00",
  };
  if (words[s]) return words[s];
  const parts = s.split(" ");
  if (parts.length === 1) {
    const t = timeInWords(parts[0]!);
    if (!t) return null;
    return /^\d/.test(t) ? `Every day at ${t}` : t[0]!.toUpperCase() + t.slice(1);
  }
  if (parts.length === 2) {
    const d = daysInWords(parts[0]!);
    const t = timeInWords(parts[1]!);
    if (!d || !t) return null;
    return /^\d/.test(t) ? `${d} at ${t}` : `${d}, ${t}`;
  }
  return null;
}

/** Next runs from PVE (`cluster/jobs/schedule-analyze`), epoch seconds. */
export function useScheduleRuns(schedule: string): UseQueryResult<number[]> {
  const s = schedule.trim();
  return useQuery({
    queryKey: ["pve", "cluster", "jobs", "schedule-analyze", s],
    queryFn: ({ signal }) =>
      pve
        .get<{ timestamp: number }[]>(pvePath("cluster", "jobs", "schedule-analyze"), { schedule: s, iterations: 3 }, signal)
        .then((r) => r.map((x) => x.timestamp)),
    enabled: s.length > 0,
    staleTime: 60_000,
    retry: false,
  });
}

/** Next job id: `backup-<random>` like PVE's own UI (ids are `[A-Za-z][A-Za-z0-9_-]*`). */
export function newJobId(): string {
  const hex = Array.from(crypto.getRandomValues(new Uint8Array(4)), (b) => b.toString(16).padStart(2, "0")).join("");
  return `backup-${hex}`;
}

/** `PUT storage/<id>` body that adds `backup` to a storage's content types (the list is replaced as a whole). */
export function addBackupContent(content: string | undefined, digest?: string): Params {
  const list = (content ?? "")
    .split(",")
    .map((c) => c.trim())
    .filter(Boolean);
  if (!list.includes("backup")) list.push("backup");
  return { content: list.join(","), ...(digest ? { digest } : {}) };
}
