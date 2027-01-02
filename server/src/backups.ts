/**
 * Backup coverage, pure: from what PVE says about guests, storages, backup volumes, backup jobs,
 * vzdump tasks (and their logs) and the disks under the storages, work out per guest when it was
 * last backed up, where, by which job, what is left out, and what is at risk. The I/O lives in
 * backup-service.ts; the alert engine and `GET /api/backups` both use the result.
 */

import { diskId } from "./alerts/types.ts";
import { countGuests } from "./backup-skips.ts";

export interface CovGuest {
  vmid: number;
  type: "qemu" | "lxc";
  name?: string;
  node: string;
  template?: boolean;
}

export interface CovStorage {
  storage: string;
  type: string;
  content: string[];
  path?: string;
  shared: boolean;
  disabled: boolean;
  /** Nodes it is limited to; empty: all nodes. */
  nodes: string[];
  /** lvm/lvmthin volume group, zfs pool. */
  vgname?: string;
}

export interface CovVolume {
  node: string;
  storage: string;
  volid: string;
  vmid: number | null;
  /** Epoch seconds. */
  ctime: number;
  size: number;
  protected: boolean;
  subtype?: string;
  notes?: string;
}

export interface CovJob {
  id: string;
  enabled: boolean;
  all: boolean;
  vmid: number[];
  exclude: number[];
  pool?: string;
  node?: string;
}

export interface CovTask {
  upid: string;
  node: string;
  /** Guest id of a one-off backup; empty for a job (bulk) run. */
  id: string;
  status?: string;
  user?: string;
  starttime: number;
  endtime?: number;
}

/** What one vzdump task log says per guest. */
export interface RunResult {
  vmid: number;
  ok: boolean;
  error?: string;
}

/** A volume a job leaves out (`included_volumes` with included=0). */
export interface ExcludedVolume {
  vmid: number;
  id: string;
  name: string;
  /** PVE's reason: `disabled` (backup=0), `not a volume` (bind mount), ... */
  reason: string;
}

export interface DiskHealth {
  devpath: string;
  serial: string;
  model?: string;
  health: string;
  reallocated?: number;
  pending?: number;
  uncorrectable?: number;
  mediaErrors?: number;
}

/** The block device(s) under a storage on a node, when known. */
export interface StorageDevice {
  node: string;
  storage: string;
  /** `/dev/sda1`, `/dev/mapper/pve-root`. */
  source: string;
  /** Whole disks under it (a partition's parent, an LVM VG's physical volumes). */
  disks: DiskHealth[];
}

export interface CoverageInput {
  /** Epoch ms. */
  now: number;
  guests: CovGuest[];
  storages: CovStorage[];
  volumes: CovVolume[];
  /** Storages whose content could not be read (`node/storage`): their backups are unknown. */
  unreadStorages: string[];
  jobs: CovJob[];
  /** Cluster nodes that do not answer: nothing on their own storages was read. */
  offlineNodes?: string[];
  /** Pool id -> member vmids, for pool jobs. A job's pool that is missing could not be read. */
  pools: Record<string, number[]>;
  tasks: CovTask[];
  /** upid -> per-guest results of that job run's log (only the runs that were read). */
  runLogs: Record<string, RunResult[]>;
  excludedVolumes: ExcludedVolume[];
  /** Mapped storages; storages missing here have an unknown device. */
  devices: StorageDevice[];
  /** Why devices could not be mapped (no SSH, read failed), or null when it was tried. */
  deviceNote: string | null;
  staleDays: number;
}

export interface GuestCoverage {
  vmid: number;
  type: "qemu" | "lxc";
  name?: string;
  node: string;
  template: boolean;
  last: { at: number; size: number; storage: string; node: string; volid: string } | null;
  /** Most recent attempt seen in task history (job run log or one-off task), if any. */
  lastAttempt: { at: number; ok: boolean; error?: string; upid: string } | null;
  count: number;
  bytes: number;
  storages: string[];
  /** Distinct physical places holding a backup of it (storages on one disk count once). */
  copies: number;
  jobs: string[];
  /** Left out of an all-guests job by its exclude list. */
  excludedBy: string[];
  excludedVolumes: { id: string; name: string; reason: string }[];
  stale: boolean;
  /** Its node is offline and has backup storage of its own: some backups may not have been seen. */
  unread: boolean;
  /** `unread`, and no recent backup among those that were seen: neither backed up nor not. */
  unknown: boolean;
  noJob: boolean;
  /** No job was seen to select it, but a pool job's pool could not be read. */
  jobUnknown: boolean;
  singleCopy: boolean;
  /** Every backup of it sits on a disk with SMART trouble. */
  onDegradedOnly: boolean;
  ageDays: number | null;
  /** Marked "no backup needed" (backup-skips.ts): none of the flags above is set. */
  skipped: boolean;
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
  /** null: unknown (not mapped). */
  device: { source: string; disks: (DiskHealth & { problems: string[] })[] } | null;
  degraded: boolean;
  /** Another storage on the same device(s): backups on both are not two copies. */
  sameDeviceAs: string[];
  readable: boolean;
}

export interface Orphan {
  vmid: number;
  volumes: CovVolume[];
  bytes: number;
  last: number;
}

export interface JobRun {
  upid: string;
  node: string;
  starttime: number;
  endtime?: number;
  status?: string;
  ok: boolean | null;
  /** Guest id of a one-off backup; null for a job run. */
  vmid: number | null;
  failed: RunResult[];
  /** Guests the log mentions (job runs whose log was read). */
  guests: number | null;
  user?: string;
}

export interface Coverage {
  checkedAt: number;
  staleDays: number;
  guests: GuestCoverage[];
  orphans: Orphan[];
  storages: StorageCoverage[];
  runs: JobRun[];
  /** Consecutive failed job runs of one node, the worst node's (0 when every node's last one was fine). */
  failStreak: number;
  /** The newest of those runs; null when none failed. */
  failRun: { node: string; upid: string } | null;
  deviceNote: string | null;
  /** Every backup storage on an online node was read: without that, ages and copies may be understated. */
  complete: boolean;
  /** Pools of enabled jobs that could not be read. */
  unreadPools: string[];
  summary: {
    guests: number;
    /** Marked "no backup needed": counted in `guests` and in nothing else. */
    skipped: number;
    stale: number;
    unknown: number;
    noJob: number;
    singleCopy: number;
    onDegradedOnly: number;
    orphans: number;
    orphanBytes: number;
  };
}

const DAY_S = 86_400;

/** The SMART problems of a disk, in words; empty when none are known. */
export function diskProblems(d: DiskHealth): string[] {
  const out: string[] = [];
  const health = d.health.trim().toUpperCase();
  if (health && !["PASSED", "OK", "UNKNOWN", "N/A"].includes(health)) out.push(`SMART ${health}`);
  if ((d.reallocated ?? 0) > 0) out.push(`${d.reallocated} reallocated sectors`);
  if ((d.pending ?? 0) > 0) out.push(`${d.pending} pending sectors`);
  if ((d.uncorrectable ?? 0) > 0) out.push(`${d.uncorrectable} uncorrectable sectors`);
  if ((d.mediaErrors ?? 0) > 0) out.push(`${d.mediaErrors} media errors`);
  return out;
}

/** `100,103 104` -> [100, 103, 104]; junk is dropped. */
export function vmidList(v: unknown): number[] {
  if (Array.isArray(v)) return v.map(Number).filter((n) => Number.isInteger(n) && n > 0);
  if (typeof v === "number") return Number.isInteger(v) && v > 0 ? [v] : [];
  if (typeof v !== "string") return [];
  return v
    .split(/[,;\s]+/)
    .filter((x) => /^\d+$/.test(x))
    .map(Number);
}

type GuestPlace = Pick<CovGuest, "vmid" | "node">;

/** `jobCovers` for many guests: the job's lists are read once, not once per guest. */
export function jobSelector(job: CovJob, pools: Record<string, number[]>): (g: GuestPlace) => boolean {
  const named = job.pool || !job.all ? new Set(job.pool ? pools[job.pool] : job.vmid) : null;
  const exclude = new Set(job.pool || job.all ? job.exclude : []);
  return (g) => (!job.node || job.node === g.node) && (!named || named.has(g.vmid)) && !exclude.has(g.vmid);
}

/** Whether a job backs up this guest (for a `node`-limited job, only guests on that node). */
export function jobCovers(job: CovJob, g: GuestPlace, pools: Record<string, number[]>): boolean {
  return jobSelector(job, pools)(g);
}

/** What may stand before vzdump's own text: the guest id and time a job log puts there. */
const LOG_PREFIX = String.raw`^(?:\d+: )?(?:\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} )?`;
const FINISHED = new RegExp(LOG_PREFIX + String.raw`INFO: Finished Backup of VM (\d+)\b`);
const FAILED = new RegExp(LOG_PREFIX + String.raw`ERROR: Backup of VM (\d+) failed([^]*)`);
const STARTING = new RegExp(LOG_PREFIX + String.raw`INFO: Starting Backup of VM (\d+)\b`);
const FAILED_AT = new RegExp(LOG_PREFIX + String.raw`INFO: Failed at `);

/** A log line can hold a guest agent's error text of any length: only this much is matched. */
const MAX_LOG_LINE = 4000;

/**
 * Per-guest results of a vzdump log: "INFO: Starting Backup of VM 102 (lxc)", then
 * "INFO: Finished Backup of VM 102 (00:01:10)" or "ERROR: Backup of VM 110 failed - <why>"
 * and "INFO: Failed at ...". A guest that cannot be backed up at all gets no "Starting" line.
 * Only at the start of a line: the rest of a line can hold text a guest chose, such as a file name.
 *
 * A guest's error text can also hold line breaks, so whole lines can be its own. PVE does one
 * guest at a time, by rising id: a line counts only for the guest whose turn it is. The lines
 * of an error all begin "ERROR:", so they can never close that turn and start another.
 */
export function parseVzdumpLog(lines: readonly string[]): RunResult[] {
  const results = new Map<number, RunResult>();
  let current = 0;
  let open = false;
  for (const full of lines) {
    const line = full.slice(0, MAX_LOG_LINE);
    if (FAILED_AT.test(line)) {
      open = false;
      continue;
    }
    let m = FINISHED.exec(line);
    if (m) {
      // Over an earlier "failed" line of the same turn too: that one was inside the error text.
      if (open && Number(m[1]) === current) {
        results.set(current, { vmid: current, ok: true });
        open = false;
      }
      continue;
    }
    m = FAILED.exec(line);
    if (m) {
      const vmid = Number(m[1]);
      if (open ? vmid !== current : vmid <= current) continue;
      current = vmid;
      open = true;
      if (!results.has(vmid))
        results.set(vmid, { vmid, ok: false, error: (m[2] ?? "").trim().replace(/^-/, "").trim().slice(0, 200) || "failed" });
      continue;
    }
    m = STARTING.exec(line);
    if (m && Number(m[1]) > current && (!open || results.has(current))) {
      current = Number(m[1]);
      open = true;
    }
  }
  // The turn that never got a result.
  if (open && !results.has(current)) results.set(current, { vmid: current, ok: false, error: "did not finish" });
  return [...results.values()];
}

/** `findmnt -rn -o SOURCE,TARGET` output -> mounts (findmnt escapes spaces as \x20). */
export function parseMounts(out: string): { source: string; target: string }[] {
  const unescape = (s: string) => s.replace(/\\x([0-9a-fA-F]{2})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
  return out
    .split("\n")
    .map((l) => l.trim().split(/\s+/))
    .filter((p) => p.length >= 2 && p[0]!.startsWith("/dev/") && p[1]!.startsWith("/"))
    .map((p) => ({ source: unescape(p[0]!), target: unescape(p[1]!) }));
}

/** Without trailing slashes (the lookbehind keeps a long run of them from going quadratic). */
const trimSlashes = (path: string) => path.replace(/(?<!\/)\/+$/, "");

/** The mount that holds `path`: the longest target that is `path` or a parent of it. */
export function mountFor(path: string, mounts: readonly { source: string; target: string }[]): { source: string; target: string } | undefined {
  const clean = trimSlashes(path) || "/";
  let best: { source: string; target: string } | undefined;
  for (const m of mounts) {
    const t = trimSlashes(m.target) || "/";
    const inside = t === "/" || clean === t || clean.startsWith(`${t}/`);
    if (inside && (!best || t.length > trimSlashes(best.target).length)) best = m;
  }
  return best;
}

/** `pve-root` -> `pve` (LVM doubles a dash inside a name: `my--vg-root` is VG `my-vg`). */
export function mapperVg(source: string): string | null {
  const m = /^\/dev\/mapper\/(.+)$/.exec(source);
  if (!m) return null;
  const name = m[1]!;
  for (let i = 0; i < name.length; i++) {
    if (name[i] !== "-") continue;
    if (name[i + 1] === "-") {
      i++;
      continue;
    }
    return name.slice(0, i).replaceAll("--", "-");
  }
  return null;
}

export interface DiskListEntry {
  devpath: string;
  parent?: string;
  serial?: string;
  model?: string;
  health?: string;
}

/**
 * The whole disks behind a mount source: a disk itself, a partition's parent, or the physical
 * volumes of an LVM volume group (`vgs` maps a VG name to its PV device paths).
 */
export function disksFor(source: string, list: readonly DiskListEntry[], vgs: Record<string, string[]>): string[] {
  const byPath = new Map(list.map((d) => [d.devpath, d]));
  const whole = (dev: string): string | undefined => {
    const d = byPath.get(dev);
    if (!d) return undefined;
    return d.parent ? d.parent : d.devpath;
  };
  const vg = mapperVg(source);
  const devs = vg ? (vgs[vg] ?? []) : [source];
  const out = new Set<string>();
  for (const dev of devs) {
    const w = whole(dev);
    if (w) out.add(w);
  }
  return [...out];
}

/** Where the backups on a storage physically live, for counting copies: the disks, else the storage itself. */
function locationOf(st: StorageCoverage | undefined, node: string, storage: string): string {
  if (!st) return `storage:${node}/${storage}`;
  if (st.device && st.device.disks.length) return `disks:${st.node}:${st.device.disks.map((d) => d.devpath).sort().join("+")}`;
  if (st.shared) return `shared:${st.storage}`;
  if (st.path) return `path:${st.node}:${trimSlashes(st.path)}`;
  return `storage:${st.node}/${st.storage}`;
}

/** What a backup's storage says about it. */
interface Place {
  /** Backups with one location are one copy. */
  location: string;
  /** Files of one name under this key are the same file. */
  files: string;
  degraded: boolean;
}
interface Held {
  v: CovVolume;
  place: Place;
}

/** Items by key, each group in the order of the list. */
function groupBy<K, V>(list: readonly V[], key: (v: V) => K): Map<K, V[]> {
  const out = new Map<K, V[]>();
  for (const v of list) {
    const k = key(v);
    const group = out.get(k);
    if (group) group.push(v);
    else out.set(k, [v]);
  }
  return out;
}

export function computeCoverage(input: CoverageInput): Coverage {
  const nowS = Math.floor(input.now / 1000);
  const unread = new Set(input.unreadStorages);

  // An offline node's own backup storages cannot be listed. That is not `complete: false`,
  // which would hold every guest's alert for as long as any node is off.
  const offline = new Set(input.offlineNodes ?? []);
  const unreadNodes = new Set(
    [...offline].filter((node) => input.storages.some((s) => !s.shared && !s.disabled && s.content.includes("backup") && (!s.nodes.length || s.nodes.includes(node)))),
  );

  // Storages, one entry per node they live on (shared ones once, on the node that was read).
  const devKey = (node: string, storage: string) => `${node}/${storage}`;
  const devices = new Map(input.devices.map((d) => [devKey(d.node, d.storage), d]));
  const nodes = [...new Set(input.guests.map((g) => g.node).concat(input.volumes.map((v) => v.node), input.devices.map((d) => d.node)))];
  const storages: StorageCoverage[] = [];
  const byStorage = groupBy(input.volumes, (v) => v.storage);
  for (const st of input.storages) {
    const inStorage = byStorage.get(st.storage) ?? [];
    const byNode = st.shared ? null : groupBy(inStorage, (v) => v.node);
    const on = st.shared ? [inStorage[0]?.node ?? st.nodes[0] ?? nodes[0] ?? ""] : st.nodes.length ? st.nodes : nodes;
    for (const node of on) {
      const vols = byNode ? (byNode.get(node) ?? []) : inStorage;
      const dev = devices.get(devKey(node, st.storage));
      const disks = dev ? dev.disks.map((d) => ({ ...d, problems: diskProblems(d) })) : [];
      storages.push({
        storage: st.storage,
        node,
        type: st.type,
        ...(st.path ? { path: st.path } : {}),
        content: st.content,
        allowsBackup: st.content.includes("backup"),
        shared: st.shared,
        disabled: st.disabled,
        backups: vols.length,
        bytes: vols.reduce((s, v) => s + v.size, 0),
        device: dev ? { source: dev.source, disks } : null,
        degraded: disks.some((d) => d.problems.length > 0),
        sameDeviceAs: [],
        readable: !unread.has(devKey(node, st.storage)) && (st.shared || !offline.has(node)),
      });
    }
  }
  for (const a of storages) {
    if (!a.device?.disks.length) continue;
    const mine = new Set(a.device.disks.map((d) => d.devpath));
    a.sameDeviceAs = storages
      .filter((b) => b !== a && b.node === a.node && b.device?.disks.some((d) => mine.has(d.devpath)))
      .map((b) => b.storage);
  }
  // A storage without a mapped device but with the same path as another one (branch's `local`
  // and `storage` are both /var/lib/vz) is the same place too.
  for (const a of storages) {
    if (!a.path) continue;
    for (const b of storages)
      if (b !== a && b.node === a.node && b.path && trimSlashes(b.path) === trimSlashes(a.path) && !a.sameDeviceAs.includes(b.storage))
        a.sameDeviceAs.push(b.storage);
  }
  // Everything a backup's place says is worked out once per place: there are a few of those, and
  // thousands of backups. The storage is the first match in list order.
  const places = new Map<string, Map<string, Place>>();
  const placeOf = ({ node, storage }: CovVolume): Place => {
    let ofNode = places.get(node);
    if (!ofNode) places.set(node, (ofNode = new Map()));
    let place = ofNode.get(storage);
    if (!place) {
      const st = storages.find((s) => s.storage === storage && (s.shared || s.node === node));
      place = { location: locationOf(st, node, storage), files: st ? locationOf(st, node, storage) : storage, degraded: !!st?.degraded };
      ofNode.set(storage, place);
    }
    return place;
  };

  // The same file seen through two storages with one path counts once.
  const seen = new Map<string, Set<string>>();
  const volumesOf = new Map<number | null, Held[]>();
  for (const v of input.volumes) {
    const place = placeOf(v);
    let files = seen.get(place.files);
    if (!files) seen.set(place.files, (files = new Set()));
    const before = files.size;
    if (files.add(v.volid.slice(v.volid.indexOf(":") + 1)).size === before) continue;
    const mine = volumesOf.get(v.vmid);
    if (mine) mine.push({ v, place });
    else volumesOf.set(v.vmid, [{ v, place }]);
  }

  // Job runs, newest first.
  const runs: JobRun[] = input.tasks
    .slice()
    .sort((a, b) => b.starttime - a.starttime)
    .map((t) => {
      const done = typeof t.endtime === "number";
      const ok = !done ? null : t.status === "OK" || /^WARNINGS/i.test(t.status ?? "");
      const log = input.runLogs[t.upid];
      const vmid = /^\d+$/.test(t.id) ? Number(t.id) : null;
      return {
        upid: t.upid,
        node: t.node,
        starttime: t.starttime,
        ...(done ? { endtime: t.endtime } : {}),
        ...(t.status ? { status: t.status } : {}),
        ...(t.user ? { user: t.user } : {}),
        ok,
        vmid,
        // PVE ends a run in an error when any guest failed: a "failed" line in a good run is forged.
        // While it runs, the guest it is at has no result yet: that is not a failure.
        failed: ok ? [] : (log ?? []).filter((r) => !r.ok && (done || r.error !== "did not finish")),
        guests: log ? log.length : null,
      };
    });
  // Each node runs its own part of a job: one node's good run says nothing about another's.
  let failStreak = 0;
  let failRun: Coverage["failRun"] = null;
  for (const [node, ofNode] of groupBy(runs.filter((r) => r.vmid === null && r.ok !== null), (r) => r.node)) {
    const fine = ofNode.findIndex((r) => r.ok);
    const streak = fine < 0 ? ofNode.length : fine;
    // Equal streaks: the first found, which is the one with the newest run.
    if (streak <= failStreak) continue;
    failStreak = streak;
    failRun = { node, upid: ofNode[0]!.upid };
  }

  // Latest attempt per guest from job logs and one-off tasks.
  const attempts = new Map<number, GuestCoverage["lastAttempt"]>();
  const note = (vmid: number, a: NonNullable<GuestCoverage["lastAttempt"]>) => {
    const prev = attempts.get(vmid);
    if (!prev || a.at > prev.at) attempts.set(vmid, a);
  };
  for (const r of runs) {
    if (r.ok === null) continue;
    const at = r.endtime ?? r.starttime;
    if (r.vmid !== null) note(r.vmid, { at, ok: !!r.ok, ...(r.ok ? {} : { error: r.status ?? "failed" }), upid: r.upid });
    for (const res of input.runLogs[r.upid] ?? [])
      note(res.vmid, { at, ok: r.ok || res.ok, ...(!r.ok && res.error ? { error: res.error } : {}), upid: r.upid });
  }

  const excludedOf = groupBy(input.excludedVolumes, (x) => x.vmid);
  const enabledJobs = input.jobs.filter((j) => j.enabled);
  const unreadPoolJobs = enabledJobs.filter((j) => j.pool && !input.pools[j.pool]);
  const selectors = enabledJobs.map((j) => ({ id: j.id, covers: jobSelector(j, input.pools) }));
  const excluders = input.jobs.filter((j) => j.all || j.pool).map((j) => ({ id: j.id, exclude: new Set(j.exclude) }));
  const guests: GuestCoverage[] = input.guests
    .slice()
    .sort((a, b) => a.vmid - b.vmid)
    .map((g) => {
      const mine = (volumesOf.get(g.vmid) ?? []).slice().sort((a, b) => b.v.ctime - a.v.ctime);
      const newest = mine[0]?.v;
      const copies = new Set(mine.map((x) => x.place.location)).size;
      const stores = [...new Set(mine.map((x) => x.v.storage))];
      const onDegradedOnly = mine.length > 0 && mine.every((x) => x.place.degraded);
      const jobs = selectors.filter((j) => j.covers(g)).map((j) => j.id);
      const excludedBy = excluders.filter((j) => j.exclude.has(g.vmid)).map((j) => j.id);
      const ageDays = newest ? Math.max(0, (nowS - newest.ctime) / DAY_S) : null;
      const exVols = excludedOf.get(g.vmid) ?? [];
      const uniqueEx = [...new Map(exVols.map((x) => [x.id, { id: x.id, name: x.name, reason: x.reason }])).values()];
      const unread = !g.template && unreadNodes.has(g.node);
      const old = !g.template && (ageDays === null || ageDays > input.staleDays);
      const jobUnknown = !g.template && !jobs.length && unreadPoolJobs.some((j) => (!j.node || j.node === g.node) && !j.exclude.includes(g.vmid));
      return {
        vmid: g.vmid,
        type: g.type,
        ...(g.name ? { name: g.name } : {}),
        node: g.node,
        template: !!g.template,
        last: newest ? { at: newest.ctime, size: newest.size, storage: newest.storage, node: newest.node, volid: newest.volid } : null,
        lastAttempt: attempts.get(g.vmid) ?? null,
        count: mine.length,
        bytes: mine.reduce((s, x) => s + x.v.size, 0),
        storages: stores,
        copies,
        jobs,
        excludedBy,
        excludedVolumes: uniqueEx,
        stale: old && !unread,
        unread,
        unknown: old && unread,
        noJob: !g.template && jobs.length === 0 && !jobUnknown,
        jobUnknown,
        singleCopy: !g.template && !unread && copies === 1,
        onDegradedOnly: !g.template && onDegradedOnly,
        ageDays,
        skipped: false,
      };
    });

  const known = new Set(input.guests.map((g) => g.vmid));
  const orphans: Orphan[] = [];
  for (const [vmid, held] of volumesOf) {
    if (vmid === null || known.has(vmid)) continue;
    const vols = held.map((x) => x.v).sort((a, b) => b.ctime - a.ctime);
    orphans.push({ vmid, volumes: vols, bytes: vols.reduce((s, v) => s + v.size, 0), last: vols[0]!.ctime });
  }
  orphans.sort((a, b) => a.vmid - b.vmid);

  return {
    checkedAt: input.now,
    staleDays: input.staleDays,
    guests,
    orphans,
    storages,
    runs,
    failStreak,
    failRun,
    deviceNote: input.deviceNote,
    complete: unread.size === 0,
    unreadPools: [...new Set(unreadPoolJobs.map((j) => j.pool!))],
    summary: {
      ...countGuests(guests),
      orphans: orphans.length,
      orphanBytes: orphans.reduce((s, o) => s + o.bytes, 0),
    },
  };
}

/** What the alert rules need: guest ages, and the failing disks that hold some guests' only backups. */
export function backupsAlertInfo(c: Coverage): {
  complete: boolean;
  guests: { type: "qemu" | "lxc"; vmid: number; name?: string; template: boolean; lastAt: number | null; lastStorage: string | null; unread: boolean }[];
  degradedDisks: { id: string; devpath: string; model?: string; problems: string[]; failing: boolean; storages: string[]; guests: number }[] | null;
} {
  const guests = c.guests.map((g) => ({
    type: g.type,
    vmid: g.vmid,
    ...(g.name ? { name: g.name } : {}),
    // Neither is ever too old.
    template: g.template || g.skipped,
    lastAt: g.last?.at ?? null,
    lastStorage: g.last?.storage ?? null,
    unread: g.unread,
  }));
  // Nothing mapped at all (no SSH, read failed): unknown, which must not clear an open alert.
  const mapped = c.storages.some((s) => s.device !== null);
  if (!mapped || !c.complete) return { complete: c.complete, guests, degradedDisks: null };
  const disks = new Map<string, { id: string; devpath: string; model?: string; problems: string[]; failing: boolean; storages: Set<string>; guests: Set<number> }>();
  for (const g of c.guests) {
    if (!g.onDegradedOnly) continue;
    for (const name of g.storages) {
      const st = c.storages.find((s) => s.storage === name && (s.shared || s.node === g.last?.node || s.node === g.node));
      for (const d of st?.device?.disks ?? []) {
        if (!d.problems.length) continue;
        const id = diskId(d);
        const entry = disks.get(id) ?? {
          id,
          devpath: d.devpath,
          ...(d.model ? { model: d.model } : {}),
          problems: d.problems,
          failing: d.problems.some((p) => p.startsWith("SMART ")),
          storages: new Set<string>(),
          guests: new Set<number>(),
        };
        entry.storages.add(name);
        entry.guests.add(g.vmid);
        disks.set(id, entry);
      }
    }
  }
  return {
    complete: c.complete,
    guests,
    degradedDisks: [...disks.values()].map((d) => ({ ...d, storages: [...d.storages].sort(), guests: d.guests.size })),
  };
}
