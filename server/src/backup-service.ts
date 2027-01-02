/**
 * Collects what backup coverage needs from one host (backups.ts does the thinking) and caches it:
 * the volumes, jobs and tasks for COVERAGE_TTL_MS, the disks under the storages (SMART, and the
 * mounts read over SSH with a fixed `findmnt`) for DEVICES_TTL_MS, finished job logs for good.
 * What was read does not depend on when a backup counts as old, so one read serves every `staleDays`.
 * Reads run side by side, at most READS_PER_NODE on one node and READS_PER_HOST through one host.
 * `GET /api/backups` and the alert checker both read from here.
 */
import { get, smartCounters, str } from "./alerts/service.ts";
import {
  computeCoverage,
  disksFor,
  jobSelector,
  mapperVg,
  mountFor,
  parseMounts,
  parseVzdumpLog,
  vmidList,
  type CovGuest,
  type CovJob,
  type CovStorage,
  type CovTask,
  type CovVolume,
  type Coverage,
  type CoverageInput,
  type DiskHealth,
  type DiskListEntry,
  type ExcludedVolume,
  type RunResult,
  type StorageDevice,
} from "./backups.ts";
import { applySkips, type BackupSkip } from "./backup-skips.ts";
import type { BackupSkipStore } from "./backup-skip-store.ts";
import type { Host } from "./hosts.ts";
import { createLimit } from "./limit.ts";
import { isRecord, type Pve } from "./pve.ts";
import { runSsh } from "./sensors.ts";

export const COVERAGE_TTL_MS = 60_000;
export const DEVICES_TTL_MS = 30 * 60_000;
/** Job runs whose log is read (per node, newest first). */
export const LOGS_PER_NODE = 4;
export const TASK_LIMIT = 60;
/** Proxmox answers with three workers per node: one stays free for whoever else is asking. */
export const READS_PER_NODE = 2;
/** Through one host, whatever the number of nodes. Those that wait for a storage or a disk also take
 *  turns with the slow reads of other screens (READS in pve.ts). */
export const READS_PER_HOST = 3;
export const DEFAULT_STALE_DAYS = 2;

export interface BackupHost {
  id: string;
  pve: Pve;
  /** Runs the fixed mount listing on the host over SSH; null without SSH. */
  mounts: (() => Promise<string>) | null;
}

/** The host as coverage needs it: the mount listing is a FIXED command, nothing from a request reaches it. */
export function backupHost(host: Pick<Host, "id" | "pve"> & { config: Pick<Host["config"], "sshTarget" | "sshPort"> }): BackupHost {
  const { sshTarget, sshPort } = host.config;
  return {
    id: host.id,
    pve: host.pve,
    mounts: sshTarget ? () => runSsh(sshTarget, sshPort, ["findmnt", "-rn", "-o", "SOURCE,TARGET"], 10_000) : null,
  };
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : Number.isFinite(Number(v)) && v !== "" && v !== null && v !== undefined ? Number(v) : undefined);
const list = (v: unknown) => (Array.isArray(v) ? v.filter(isRecord) : []);
const enc = encodeURIComponent;

export function mapStorages(data: unknown): CovStorage[] {
  return list(data).map((s) => ({
    storage: str(s.storage),
    type: str(s.type),
    content: str(s.content).split(",").map((c) => c.trim()).filter(Boolean),
    ...(typeof s.path === "string" ? { path: s.path } : {}),
    shared: Number(s.shared) === 1 || ["nfs", "cifs", "pbs", "cephfs", "glusterfs", "rbd", "iscsi"].includes(str(s.type)),
    disabled: Number(s.disable) === 1,
    nodes: str(s.nodes).split(",").map((n) => n.trim()).filter(Boolean),
    ...(typeof s.vgname === "string" ? { vgname: s.vgname } : {}),
  }));
}

export function mapJobs(data: unknown): CovJob[] {
  return list(data)
    .filter((j) => str(j.type || "vzdump") === "vzdump")
    .map((j) => ({
      id: str(j.id),
      enabled: j.enabled === undefined || Number(j.enabled) !== 0,
      all: Number(j.all) === 1,
      vmid: vmidList(j.vmid),
      exclude: vmidList(j.exclude),
      ...(typeof j.pool === "string" && j.pool ? { pool: j.pool } : {}),
      ...(typeof j.node === "string" && j.node ? { node: j.node } : {}),
    }));
}

export function mapGuests(resources: unknown): { guests: CovGuest[]; nodes: string[]; offlineNodes: string[] } {
  const guests: CovGuest[] = [];
  const nodes: string[] = [];
  const offlineNodes: string[] = [];
  for (const r of list(resources)) {
    if ((r.type === "qemu" || r.type === "lxc") && typeof r.vmid === "number")
      guests.push({ vmid: r.vmid, type: r.type, node: str(r.node), template: Number(r.template) === 1, ...(typeof r.name === "string" ? { name: r.name } : {}) });
    else if (r.type === "node" && typeof r.node === "string") (r.status === undefined || r.status === "online" ? nodes : offlineNodes).push(r.node);
  }
  return { guests, nodes, offlineNodes };
}

/**
 * The members of every pool that is listed here, which saves asking for each pool. Proxmox lists the
 * pools the token may audit (an empty one too), and names a guest's pool on the same condition.
 */
export function mapPools(resources: unknown): Record<string, number[]> {
  const rows = list(resources);
  const pools: Record<string, number[]> = {};
  for (const r of rows) if (r.type === "pool" && typeof r.pool === "string") pools[r.pool] = [];
  for (const r of rows) if ((r.type === "qemu" || r.type === "lxc") && typeof r.vmid === "number" && typeof r.pool === "string") pools[r.pool]?.push(r.vmid);
  return pools;
}

/**
 * Jobs whose `included_volumes` say all there is to know. What is left out of a guest's backup is in
 * the guest's own config, so one job answers for all others that take the same guests, and for each
 * of them Proxmox reads the config of every guest. First the jobs to ask, then the ones to try if
 * one of those fails. A job whose pool is not known may hold any guest.
 */
export function jobsToAsk(jobs: readonly CovJob[], guests: readonly CovGuest[], pools: Record<string, number[]>, known: ReadonlySet<number> = new Set()): CovJob[] {
  const missing = new Set(guests.map((g) => g.vmid).filter((id) => !known.has(id)));
  const sized = jobs.map((job) => {
    const covers = jobSelector(job, pools);
    return { job, vmids: guests.filter(covers).map((g) => g.vmid), open: !!job.pool && !pools[job.pool] };
  });
  return sized
    .sort((a, b) => b.vmids.length - a.vmids.length)
    .filter(({ vmids, open }) => {
      const adds = vmids.some((id) => missing.has(id));
      for (const id of vmids) missing.delete(id);
      return adds || open;
    })
    .map(({ job }) => job);
}

export function mapVolumes(node: string, storage: string, data: unknown): CovVolume[] {
  return list(data)
    .filter((v) => str(v.content || "backup") === "backup" && typeof v.volid === "string")
    .map((v) => {
      const vmid = num(v.vmid);
      return {
        node,
        storage,
        volid: str(v.volid),
        vmid: vmid !== undefined && Number.isInteger(vmid) ? vmid : null,
        ctime: num(v.ctime) ?? 0,
        size: num(v.size) ?? 0,
        protected: Number(v.protected) === 1,
        ...(typeof v.subtype === "string" ? { subtype: v.subtype } : {}),
        ...(typeof v.notes === "string" ? { notes: v.notes.slice(0, 200) } : {}),
      };
    });
}

export function mapIncluded(data: unknown): ExcludedVolume[] {
  const out: ExcludedVolume[] = [];
  const children = isRecord(data) ? list(data.children) : [];
  for (const g of children) {
    const vmid = num(g.id);
    if (vmid === undefined) continue;
    for (const v of list(g.children))
      if (Number(v.included) === 0) out.push({ vmid, id: str(v.id), name: str(v.name), reason: str(v.reason) || "excluded" });
  }
  return out;
}

/** Runs `work` when its turn comes; `node` does the work, null for the node that the app talks to. */
type InTurn = <T>(node: string | null, work: () => Promise<T>) => Promise<T>;
type Read = (node: string | null, path: string, maxAgeMs?: number) => Promise<unknown>;

function createTurns(): InTurn {
  const host = createLimit(READS_PER_HOST);
  const nodes = new Map<string | null, ReturnType<typeof createLimit>>();
  return (node, work) => {
    let limit = nodes.get(node);
    if (!limit) nodes.set(node, (limit = createLimit(READS_PER_NODE)));
    return limit(() => host(work));
  };
}

/** What was read of a host: everything coverage needs but the age that counts as old. */
type Facts = Omit<CoverageInput, "staleDays">;
interface Collected {
  at: number;
  facts: Facts;
  /** By `staleDays`, worked out when first asked for. */
  coverage: Map<number, Coverage>;
}

/** `true` reads everything anew; "backups" everything but the disks, which no change to backups,
 *  jobs or a storage's settings moves, and whose SMART data takes the host longest. */
export type Fresh = boolean | "backups";

interface Devices {
  at: number;
  list: StorageDevice[];
  note: string | null;
}

/** `skips`: the guests that need no backup; null when they cannot be kept. */
export function createBackupCoverage({ now = Date.now, skips = null }: { now?: () => number; skips?: BackupSkipStore | null } = {}) {
  const cache = new Map<string, Collected>();
  /** The coverage last handed out, and the skipped guests it was made for. */
  const shown = new WeakMap<Coverage, { skipped: readonly BackupSkip[]; coverage: Coverage }>();
  const devicesCache = new Map<string, Devices>();
  const logs = new Map<string, RunResult[]>();
  const pending = new Map<string, { generation: number; job: Promise<Collected> }>();
  /** Per host, raised by a fresh read: what started before it may describe what has since changed. */
  const generations = new Map<string, number>();
  const generationOf = (id: string) => generations.get(id) ?? 0;
  /** Per host, so that two reads of it at once share the limits. */
  const turns = new Map<string, InTurn>();

  async function readLog(read: Read, t: CovTask): Promise<RunResult[] | null> {
    const hit = logs.get(t.upid);
    if (hit) return hit;
    try {
      const data = await read(t.node, `nodes/${enc(t.node)}/tasks/${enc(t.upid)}/log?limit=20000`);
      const lines = list(data).map((l) => str(l.t));
      const results = parseVzdumpLog(lines);
      if (typeof t.endtime === "number") {
        logs.set(t.upid, results);
        if (logs.size > 300) logs.delete(logs.keys().next().value!);
      }
      return results;
    } catch {
      return null;
    }
  }

  async function readDevices(host: BackupHost, read: Read, storages: CovStorage[], localNode: string | null): Promise<Devices> {
    const at = now();
    if (!host.mounts) return { at, list: [], note: "Disks under the storages are not known: this host has no SSH_TARGET, so its mount points cannot be read." };
    if (!localNode) return { at, list: [], note: "Disks under the storages are not known: the host's node name is unknown." };
    try {
      const node = enc(localNode);
      // None of these waits for another: the disk list takes longest, and each disk's SMART data needs it.
      const listing = read(null, `nodes/${node}/disks/list?include-partitions=1`);
      const readLvm = async () => {
        const vgs: Record<string, string[]> = {};
        try {
          const lvm = await read(null, `nodes/${node}/disks/lvm`);
          for (const vg of isRecord(lvm) ? list(lvm.children) : []) vgs[str(vg.name)] = list(vg.children).map((pv) => str(pv.name));
        } catch {
          // No LVM: mapper sources stay unknown.
        }
        return vgs;
      };
      const here = storages.filter((st) => !st.shared && (!st.nodes.length || st.nodes.includes(localNode)));
      const onLvm = (st: CovStorage) => !st.path && (st.type === "lvm" || st.type === "lvmthin") && !!st.vgname;
      const lvm = here.some(onLvm) ? readLvm() : null;
      listing.catch(() => {});
      const mounts = parseMounts(await host.mounts());
      const disks: DiskListEntry[] = list(await listing).map((d) => ({
        devpath: str(d.devpath),
        ...(typeof d.parent === "string" ? { parent: d.parent } : {}),
        serial: str(d.serial),
        ...(typeof d.model === "string" ? { model: d.model } : {}),
        health: str(d.health),
      }));
      const sources = here.flatMap((st) => {
        if (onLvm(st)) return [{ st, source: `LVM ${st.vgname}`, device: `/dev/mapper/${st.vgname!.replaceAll("-", "--")}-lv` }];
        const source = st.path ? mountFor(st.path, mounts)?.source : undefined;
        return source ? [{ st, source, device: source }] : [];
      });
      const vgs = await (lvm ?? (sources.some((s) => mapperVg(s.device)) ? readLvm() : {}));
      const healthOf = async (d: DiskListEntry): Promise<DiskHealth> => {
        const h: DiskHealth = { devpath: d.devpath, serial: d.serial ?? "", health: d.health ?? "", ...(d.model ? { model: d.model } : {}) };
        if (!["", "UNKNOWN"].includes((d.health ?? "").toUpperCase())) {
          try {
            const smart = await read(null, `nodes/${node}/disks/smart?disk=${enc(d.devpath)}`);
            Object.assign(h, smartCounters(smart));
            if (isRecord(smart) && typeof smart.health === "string" && smart.health) h.health = smart.health;
          } catch {
            // Health from the list only.
          }
        }
        return h;
      };
      const mapped = sources.map((s) => ({ ...s, whole: disksFor(s.device, disks, vgs) })).filter((s) => s.whole.length);
      // Once per disk, however many storages are on it.
      const health = new Map<string, DiskHealth>();
      await Promise.all(
        [...new Set(mapped.flatMap((s) => s.whole))].map(async (devpath) => {
          const d = disks.find((x) => x.devpath === devpath);
          if (d) health.set(devpath, await healthOf(d));
        }),
      );
      const out: StorageDevice[] = mapped.map(({ st, source, whole }) => ({ node: localNode, storage: st.storage, source, disks: whole.flatMap((dev) => health.get(dev) ?? []) }));
      return { at, list: out, note: null };
    } catch (e) {
      return { at, list: [], note: `Disks under the storages are not known: ${(e as Error).message.slice(0, 160)}` };
    }
  }

  async function collect(host: BackupHost, generation: number): Promise<Facts> {
    const { pve } = host;
    const inTurn = turns.get(host.id) ?? createTurns();
    turns.set(host.id, inTurn);
    let localNode: string | null = null;
    const ask: Read = (node, path, maxAgeMs) => inTurn(node === localNode ? null : node, () => get(pve, path, maxAgeMs));
    const first = [ask(null, "cluster/resources", 5000), ask(null, "storage"), ask(null, "cluster/backup")] as const;
    const local = inTurn(null, () => pve.localNode()).catch(() => null);
    // The first one to fail, in this order, is the answer; the others may fail unheard.
    for (const p of first) p.catch(() => {});
    const resources = await first[0];
    const { guests, nodes, offlineNodes } = mapGuests(resources);
    await skips?.prune(host.id, guests).catch((e: Error) => console.warn(`Cannot save the guests that need no backup: ${e.message}`));
    const storages = mapStorages(await first[1]);
    const jobs = mapJobs(await first[2]);
    localNode = await local;

    // Everything below handles its own failures. Lists keep the order of what was asked, not of
    // the answers: the same file seen through two storages counts for the first one.
    const unread: string[] = [];
    const readVolumes = async () => {
      const backupStores = storages.filter((s) => s.content.includes("backup") && !s.disabled);
      const places = backupStores.flatMap((st) => {
        const on = nodes.filter((n) => !st.nodes.length || st.nodes.includes(n));
        return (st.shared ? on.slice(0, 1) : on).map((node) => ({ node, storage: st.storage }));
      });
      const lists = await Promise.all(places.map(async ({ node, storage }) => {
        try {
          return mapVolumes(node, storage, await ask(node, `nodes/${enc(node)}/storage/${enc(storage)}/content?content=backup`));
        } catch {
          unread.push(`${node}/${storage}`);
          return [];
        }
      }));
      return lists.flat();
    };

    const pools = mapPools(resources);
    const readPools = () => Promise.all([...new Set(jobs.map((j) => j.pool).filter((p): p is string => !!p && !pools[p]))].map(async (pool) => {
      try {
        const data = await ask(null, `pools/${enc(pool)}`);
        pools[pool] = (isRecord(data) ? list(data.members) : []).map((m) => num(m.vmid)).filter((v): v is number => v !== undefined);
      } catch (e) {
        // A pool that is gone has no members; one that could not be read stays unknown.
        if (/does not exist/i.test((e as Error).message)) pools[pool] = [];
      }
    }));

    const readExcluded = async (): Promise<ExcludedVolume[]> => {
      await readPools();
      const known = new Set<number>();
      const found: ExcludedVolume[] = [];
      const askAbout = (some: CovJob[]) => Promise.all(some.map(async (j) => {
        try {
          const answer = mapIncluded(await ask(null, `cluster/backup/${enc(j.id)}/included_volumes`));
          for (const g of guests.filter(jobSelector(j, pools))) known.add(g.vmid);
          return answer;
        } catch {
          // Older PVE or no permission: mount point exclusions are just not shown.
          return [];
        }
      }));
      const asked = jobsToAsk(jobs, guests, pools);
      found.push(...(await askAbout(asked)).flat());
      const others = jobs.filter((j) => !asked.includes(j) && guests.some((g) => !known.has(g.vmid) && jobSelector(j, pools)(g)));
      if (others.length) found.push(...(await askAbout(others)).flat());
      return found;
    };

    const runLogs: Record<string, RunResult[]> = {};
    const readTasks = async (node: string): Promise<CovTask[]> => {
      let tasks: CovTask[];
      try {
        const data = await ask(node, `nodes/${enc(node)}/tasks?typefilter=vzdump&limit=${TASK_LIMIT}&source=all`);
        tasks = list(data)
          .filter((t) => typeof t.upid === "string")
          .map((t) => ({
            upid: str(t.upid),
            node,
            id: str(t.id),
            starttime: num(t.starttime) ?? 0,
            ...(num(t.endtime) !== undefined ? { endtime: num(t.endtime) } : {}),
            ...(typeof t.status === "string" ? { status: t.status } : {}),
            ...(typeof t.user === "string" ? { user: t.user } : {}),
          }));
      } catch {
        // A node that does not answer has no history here.
        return [];
      }
      const jobRuns = tasks.filter((t) => t.id === "").sort((a, b) => b.starttime - a.starttime).slice(0, LOGS_PER_NODE);
      await Promise.all(jobRuns.map(async (t) => {
        const r = await readLog(ask, t);
        if (r) runLogs[t.upid] = r;
      }));
      return tasks;
    };

    const devicesNow = async (): Promise<Devices> => {
      const known = devicesCache.get(host.id);
      if (known && now() - known.at < DEVICES_TTL_MS) return known;
      const devices = await readDevices(host, ask, storages, localNode);
      if (generation === generationOf(host.id)) devicesCache.set(host.id, devices);
      return devices;
    };

    const [devices, volumes, excluded, tasks] = await Promise.all([
      devicesNow(),
      readVolumes(),
      readExcluded(),
      Promise.all(nodes.map(readTasks)),
    ]);

    return {
      now: now(),
      guests,
      offlineNodes,
      storages,
      volumes,
      unreadStorages: unread,
      jobs,
      pools,
      tasks: tasks.flat(),
      runLogs,
      excludedVolumes: excluded,
      devices: devices.list,
      deviceNote: devices.note,
    };
  }

  async function read(host: BackupHost, maxAgeMs: number, fresh: Fresh): Promise<Collected> {
    const { id } = host;
    if (fresh) {
      generations.set(id, generationOf(id) + 1);
      if (fresh !== "backups") devicesCache.delete(id);
      cache.delete(id);
    }
    const generation = generationOf(id);
    const hit = cache.get(id);
    if (hit && now() - hit.at < maxAgeMs) return hit;
    const running = pending.get(id);
    if (running?.generation === generation) return running.job;
    const job: Promise<Collected> = collect(host, generation)
      .then((facts) => {
        const collected = { at: now(), facts, coverage: new Map<number, Coverage>() };
        if (generation === generationOf(id)) cache.set(id, collected);
        return collected;
      })
      .finally(() => {
        if (pending.get(id)?.job === job) pending.delete(id);
      });
    pending.set(id, { generation, job });
    return job;
  }

  return {
    skips,
    /** Coverage of one host, at most `maxAgeMs` old; concurrent callers share one read, whatever
     *  their `staleDays`. `fresh` reads anew and forgets what was read before.
     *  The skipped guests are always those of now. While nothing changes the answer is the same object. */
    async get(host: BackupHost, { staleDays = DEFAULT_STALE_DAYS, maxAgeMs = COVERAGE_TTL_MS, fresh = false as Fresh } = {}): Promise<Coverage> {
      const { facts, coverage } = await read(host, maxAgeMs, fresh);
      let of = coverage.get(staleDays);
      if (!of) coverage.set(staleDays, (of = computeCoverage({ ...facts, staleDays })));
      const skipped = skips?.list(host.id) ?? [];
      const last = shown.get(of);
      if (last?.skipped === skipped) return last.coverage;
      const result = applySkips(of, skipped);
      shown.set(of, { skipped, coverage: result });
      return result;
    },
  };
}

export type BackupCoverage = ReturnType<typeof createBackupCoverage>;
