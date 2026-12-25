/** Backups in the demo: stateful backup jobs (`cluster/backup`), the cluster storage config
 *  (`storage`), pools, schedule analysis and the coverage report (`GET /api/backups`), worked
 *  out by the server's own pure coverage function from the simulated hosts. */
import { computeCoverage, parseVzdumpLog } from "../../../server/src/backups.ts";
import type { CovJob, CovStorage, CovVolume, RunResult, StorageDevice } from "../../../server/src/backups.ts";
import { backupJobs } from "./routes-cluster.ts";
import type { DemoHost } from "./model.ts";
import { HttpError, num, str } from "./router.ts";
import type { Ctx, Router } from "./router.ts";

type Job = Record<string, string | number>;

const ids = (v: unknown): number[] =>
  String(v ?? "")
    .split(/[,;\s]+/)
    .filter((x) => /^\d+$/.test(x))
    .map(Number);

/** The host's jobs, seeded from the defaults on first use. */
export function jobsOf(c: Ctx): Job[] {
  if (!c.host.x.jobs) {
    c.host.x.jobs = backupJobs(c).map((j) => {
      const out: Job = {};
      for (const [k, v] of Object.entries(j)) {
        if (k === "next-run" || v === undefined) continue;
        out[k] = typeof v === "object" ? Object.entries(v as Record<string, unknown>).map(([a, b]) => `${a}=${String(b)}`).join(",") : (v as string | number);
      }
      return out;
    });
  }
  return c.host.x.jobs;
}

const EVENT_WORDS: Record<string, string> = { minutely: "*/1", hourly: "*:00", daily: "00:00", weekly: "mon 00:00", monthly: "00:00", yearly: "00:00", annually: "00:00" };

/** Next runs of a calendar event, for the simple shapes ("02:00", "sun 03:30", "mon..fri",
 *  "*\/30", "*\/2:00", "daily"). Empty for anything else. */
export function nextRuns(schedule: string, nowMs: number, count: number): number[] {
  const word = schedule.trim().toLowerCase();
  const s = EVENT_WORDS[word] ?? word;
  const out: number[] = [];
  const every = /^\*\/(\d+)$/.exec(s);
  if (every) {
    const step = Number(every[1]) * 60_000;
    if (!step) return out;
    let t = Math.ceil(nowMs / step) * step;
    while (out.length < count) out.push(Math.floor((t += step) / 1000));
    return out;
  }
  const m = /^(?:([a-z.,]+)(?:\s+|$))?(?:(\d{1,2}|\*(?:\/\d+)?):(\d{2}))?$/.exec(s);
  if (!m || (!m[1] && !m[2])) return out;
  const dows = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
  const allowed = new Set<number>();
  for (const part of m[1]?.split(",") ?? []) {
    const [from = "", to = from, extra] = part.split("..");
    let i = dows.indexOf(from);
    const end = dows.indexOf(to);
    if (i < 0 || end < 0 || extra !== undefined) return out;
    for (; i !== end; i = (i + 1) % 7) allowed.add(i);
    allowed.add(end);
  }
  const min = Number(m[3] ?? 0);
  let hours = [Number(m[2] ?? 0)];
  if (m[2]?.startsWith("*")) {
    const step = Number(m[2].slice(2) || 1);
    if (!step) return out;
    hours = Array.from({ length: 24 }, (_, h) => h).filter((h) => h % step === 0);
  }
  if (min > 59 || hours[0]! > 23) return out;
  for (let i = 0; i < 400 && out.length < count; i++) {
    for (const hour of hours) {
      const d = new Date(nowMs);
      d.setDate(d.getDate() + i);
      d.setHours(hour, min, 0, 0);
      if (d.getTime() <= nowMs || (allowed.size && !allowed.has(d.getDay()))) continue;
      if ((word === "monthly" && d.getDate() !== 1) || ((word === "yearly" || word === "annually") && (d.getMonth() || d.getDate() !== 1))) continue;
      if (out.length < count) out.push(Math.floor(d.getTime() / 1000));
    }
  }
  return out;
}

function withNextRun(j: Job, now: number) {
  return { ...j, ...(Number(j.enabled ?? 1) !== 0 && j.schedule ? { "next-run": nextRuns(String(j.schedule), now, 1)[0] } : {}) };
}

/** A job that backs up a protected guest must be snapshot mode, without pruning. */
function guardJob(c: Ctx, j: Job): void {
  const prot = c.host.protectedVmids;
  if (!prot.length) return;
  const includes = j.pool ? true : Number(j.all ?? 0) ? prot.some((v) => !ids(j.exclude).includes(v)) : ids(j.vmid).some((v) => prot.includes(v));
  if (!includes) return;
  if ((j.mode && j.mode !== "snapshot") || j["prune-backups"] !== undefined || String(j.remove ?? "1") !== "0")
    throw new HttpError(403, "This job includes a protected guest (PROTECTED_VMIDS): it must use snapshot mode, remove=0 and no prune-backups");
}

const JOB_ID = /^[A-Za-z][A-Za-z0-9_-]{1,40}$/;

function applyBody(j: Job, body: Record<string, unknown>): void {
  for (const k of String(body.delete ?? "").split(",").map((x) => x.trim()).filter(Boolean)) delete j[k];
  for (const [k, v] of Object.entries(body)) {
    if (k === "delete" || k === "digest" || k === "id" || v === undefined || v === null) continue;
    j[k] = typeof v === "boolean" ? (v ? 1 : 0) : (v as string | number);
  }
  for (const k of ["enabled", "all"]) if (j[k] !== undefined) j[k] = Number(j[k]) ? 1 : 0;
  if (!Number(j.all ?? 0)) delete j.all;
}

// --- storage config -------------------------------------------------------------------------

interface StorageCfg {
  storage: string;
  type: string;
  content: string;
  shared: 0 | 1;
  nodes: string[];
}

/** One entry per storage name (a cluster's "local" exists on each node). */
function storageConfigs(h: DemoHost): StorageCfg[] {
  const map = new Map<string, StorageCfg>();
  for (const st of h.storages) {
    const cur = map.get(st.storage);
    if (cur) cur.nodes.push(...st.nodes);
    else map.set(st.storage, { storage: st.storage, type: st.plugintype, content: st.content, shared: st.shared, nodes: [...st.nodes] });
  }
  return [...map.values()];
}

const digest = (s: string) => {
  let h = 2166136261;
  for (const ch of s) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  return (h >>> 0).toString(16).padStart(8, "0").repeat(5);
};

function storageEntry(h: DemoHost, cfg: StorageCfg) {
  const extra: Record<string, unknown> =
    cfg.type === "dir"
      ? { path: "/var/lib/vz", "prune-backups": "keep-all=1" }
      : cfg.type === "nfs"
        ? { server: "10.20.0.10", export: `/mnt/tank/${cfg.storage}`, path: `/mnt/pve/${cfg.storage}`, "prune-backups": "keep-daily=7,keep-weekly=4", options: "vers=4.2" }
        : cfg.type === "cephfs"
          ? { path: `/mnt/pve/${cfg.storage}`, fs_name: "cephfs" }
          : cfg.type === "lvmthin"
            ? { vgname: "pve", thinpool: "data" }
            : cfg.type === "zfspool"
              ? { pool: "tank", sparse: 1 }
              : cfg.type === "rbd"
                ? { pool: cfg.storage, krbd: 0 }
                : {};
  const nodesKey = !cfg.shared && h.nodes.length > 1 && cfg.nodes.length < h.nodes.length ? { nodes: cfg.nodes.join(",") } : {};
  return { storage: cfg.storage, type: cfg.type, content: cfg.content, ...(cfg.shared ? { shared: 1 } : {}), ...extra, ...nodesKey, digest: digest(JSON.stringify(cfg)) };
}

// --- coverage ---------------------------------------------------------------------------------

function devicesFor(h: DemoHost, storages: CovStorage[]): StorageDevice[] {
  const out: StorageDevice[] = [];
  for (const st of storages) {
    const nodes = st.nodes.length ? st.nodes : h.nodes.map((n) => n.node);
    for (const node of nodes) {
      const i = h.nodes.findIndex((n) => n.node === node);
      const disk = { devpath: "/dev/nvme0n1", serial: `S6DEMO${String(i + 1).padStart(4, "0")}${h.id.slice(0, 2).toUpperCase()}`, model: "Samsung SSD 980 PRO 1TB", health: "PASSED" };
      if (st.type === "dir") out.push({ node, storage: st.storage, source: "/dev/mapper/pve-root", disks: [disk] });
      else if (st.type === "nfs") out.push({ node, storage: st.storage, source: `10.20.0.10:/mnt/tank/${st.storage}`, disks: [] });
      else if (st.type === "cephfs") out.push({ node, storage: st.storage, source: "10.30.0.11,10.30.0.12,10.30.0.13:/", disks: [] });
    }
  }
  return out;
}

function coverage(c: Ctx) {
  const h = c.host;
  if (!h.online) throw new HttpError(502, `Cannot reach ${h.name}`);
  const days = Math.min(90, Math.max(1, num(c.q.get("days")) ?? c.state.alertSettings.backupAge?.days ?? 2));
  const storages: CovStorage[] = storageConfigs(h).map((s) => ({
    storage: s.storage,
    type: s.type,
    content: s.content.split(",").filter(Boolean),
    ...(s.type === "dir" ? { path: "/var/lib/vz" } : s.type === "nfs" || s.type === "cephfs" ? { path: `/mnt/pve/${s.storage}` } : {}),
    shared: !!s.shared,
    disabled: false,
    nodes: s.shared ? [] : [...new Set(s.nodes)],
  }));
  const volumes: CovVolume[] = [];
  for (const st of h.storages) {
    if (!st.content.split(",").includes("backup")) continue;
    for (const v of st.volumes) {
      if (v.content !== "backup") continue;
      volumes.push({ node: st.nodes[0]!, storage: st.storage, volid: v.volid, vmid: v.vmid ?? null, ctime: v.ctime, size: v.size, protected: !!v.protected, ...(v.subtype ? { subtype: v.subtype } : {}), ...(v.notes ? { notes: v.notes } : {}) });
    }
  }
  const jobs: CovJob[] = jobsOf(c).map((j) => ({
    id: String(j.id),
    enabled: Number(j.enabled ?? 1) !== 0,
    all: !!Number(j.all ?? 0),
    vmid: ids(j.vmid),
    exclude: ids(j.exclude),
    ...(j.pool ? { pool: String(j.pool) } : {}),
    ...(j.storage ? { storage: String(j.storage) } : {}),
    ...(j.schedule ? { schedule: String(j.schedule), nextRun: nextRuns(String(j.schedule), c.now, 1)[0] } : {}),
    ...(j.node ? { node: String(j.node) } : {}),
    ...(j.mode ? { mode: String(j.mode) } : {}),
    ...(j.comment ? { comment: String(j.comment) } : {}),
  }));
  const vz = h.tasks.filter((t) => t.type === "vzdump");
  const runLogs: Record<string, RunResult[]> = {};
  for (const t of vz) if (!t.id && t.status !== undefined) runLogs[t.upid] = parseVzdumpLog(t.log);
  return computeCoverage({
    now: c.now,
    guests: h.guests.map((g) => ({ vmid: g.vmid, type: g.type, name: String(g.config.name ?? g.config.hostname ?? ""), node: g.node, status: g.status, template: !!g.config.template })),
    storages,
    volumes,
    unreadStorages: [],
    offlineNodes: h.nodes.filter((n) => !n.online).map((n) => n.node),
    jobs,
    // The demo has no pools: a pool job selects nothing.
    pools: Object.fromEntries(jobs.flatMap((j) => (j.pool ? [[j.pool, []]] : []))),
    tasks: vz.map((t) => ({ upid: t.upid, node: t.node, id: t.id, ...(t.status !== undefined ? { status: t.status, endtime: Math.floor((t.end ?? t.start) / 1000) } : {}), user: t.user, starttime: Math.floor(t.start / 1000) })),
    runLogs,
    excludedVolumes: [],
    devices: devicesFor(h, storages),
    deviceNote: null,
    staleDays: days,
  });
}

export function registerBackups(r: Router): void {
  r.get("backups", coverage);

  r.get("pve/cluster/backup", (c) => jobsOf(c).map((j) => withNextRun(j, c.now)));
  r.get("pve/cluster/backup/:id", (c) => {
    const j = jobsOf(c).find((x) => x.id === c.p.id);
    if (!j) throw new HttpError(500, `job '${c.p.id}' does not exist`);
    return withNextRun(j, c.now);
  });
  r.post("pve/cluster/backup", (c) => {
    const id = str(c.body.id) ?? "";
    if (!JOB_ID.test(id)) throw new HttpError(400, "Parameter verification failed.", { id: "invalid format - invalid configuration ID" });
    const jobs = jobsOf(c);
    if (jobs.some((j) => j.id === id)) throw new HttpError(500, `Job '${id}' already exists`);
    if (!str(c.body.storage)) throw new HttpError(400, "Parameter verification failed.", { storage: "property is missing and it is not optional" });
    const j: Job = { id, type: "vzdump", enabled: 1 };
    applyBody(j, c.body);
    guardJob(c, j);
    jobs.push(j);
    return null;
  });
  r.put("pve/cluster/backup/:id", (c) => {
    const jobs = jobsOf(c);
    const i = jobs.findIndex((x) => x.id === c.p.id);
    if (i < 0) throw new HttpError(500, `job '${c.p.id}' does not exist`);
    const next = { ...jobs[i]! };
    applyBody(next, c.body);
    const touched = ["all", "vmid", "exclude", "pool", "mode", "prune-backups", "remove"].some((k) => k in c.body || String(c.body.delete ?? "").includes(k));
    if (touched) guardJob(c, next);
    jobs[i] = next;
    return null;
  });
  r.del("pve/cluster/backup/:id", (c) => {
    const jobs = jobsOf(c);
    const i = jobs.findIndex((x) => x.id === c.p.id);
    if (i < 0) throw new HttpError(500, `job '${c.p.id}' does not exist`);
    jobs.splice(i, 1);
    return null;
  });
  r.get("pve/cluster/backup-info/not-backed-up", (c) => {
    const covered = new Set<number>();
    for (const j of jobsOf(c)) {
      if (Number(j.enabled ?? 1) === 0) continue;
      if (Number(j.all ?? 0)) {
        const ex = new Set(ids(j.exclude));
        for (const g of c.host.guests) if (!ex.has(g.vmid)) covered.add(g.vmid);
      }
      for (const id of ids(j.vmid)) covered.add(id);
    }
    return c.host.guests
      .filter((g) => !covered.has(g.vmid) && !g.config.template)
      .map((g) => ({ vmid: g.vmid, name: String(g.config.name ?? g.config.hostname ?? ""), type: g.type }));
  });
  r.get("pve/cluster/jobs/schedule-analyze", (c) => {
    const s = c.q.get("schedule") ?? "";
    if (!s.trim()) throw new HttpError(400, "Parameter verification failed.", { schedule: "property is missing and it is not optional" });
    const n = Math.min(10, num(c.q.get("iterations")) ?? 10);
    const runs = nextRuns(s, c.now, n);
    if (!runs.length) throw new HttpError(400, "Parameter verification failed.", { schedule: `value '${s}' is not a valid calendar event` });
    return runs.map((t) => ({ timestamp: t, utc: new Date(t * 1000).toISOString().replace("T", " ").slice(0, 19) }));
  });

  r.get("pve/storage", (c) => storageConfigs(c.host).map((s) => storageEntry(c.host, s)));
  r.get("pve/storage/:id", (c) => {
    const s = storageConfigs(c.host).find((x) => x.storage === c.p.id);
    if (!s) throw new HttpError(500, `storage '${c.p.id}' does not exist`);
    return storageEntry(c.host, s);
  });
  r.put("pve/storage/:id", (c) => {
    const list = c.host.storages.filter((s) => s.storage === c.p.id);
    if (!list.length) throw new HttpError(500, `storage '${c.p.id}' does not exist`);
    const content = str(c.body.content);
    if (content !== undefined) for (const s of list) s.content = content;
    return null;
  });
  r.get("pve/pools", () => []);
  r.get("pve/pools/:pool", (c) => {
    throw new HttpError(500, `pool '${c.p.pool}' does not exist`);
  });
}
