/**
 * Backup coverage worked out the plain way, for the tests only: each backup and each job is looked
 * at again for each guest. `computeCoverage` must give the same answer (backups.invariant.test.ts).
 */
import { countGuests } from "./backup-skips.ts";
import { diskProblems, type Coverage, type CoverageInput, type CovGuest, type CovJob, type CovVolume, type GuestCoverage, type JobRun, type Orphan, type StorageCoverage } from "./backups.ts";

const DAY_S = 86_400;

/** Whether a job backs up this guest (for a `node`-limited job, only guests on that node). */
function jobCovers(job: CovJob, g: Pick<CovGuest, "vmid" | "node">, pools: Record<string, number[]>): boolean {
  if (job.node && job.node !== g.node) return false;
  if (job.pool) return (pools[job.pool] ?? []).includes(g.vmid) && !job.exclude.includes(g.vmid);
  if (job.all) return !job.exclude.includes(g.vmid);
  return job.vmid.includes(g.vmid);
}

/** Without trailing slashes (the lookbehind keeps a long run of them from going quadratic). */
const trimSlashes = (path: string) => path.replace(/(?<!\/)\/+$/, "");

/** Where a backup physically lives, for counting copies: the disks, else the storage itself. */
function locationOf(st: StorageCoverage | undefined, volume: CovVolume): string {
  if (!st) return `storage:${volume.node}/${volume.storage}`;
  if (st.device && st.device.disks.length) return `disks:${st.node}:${st.device.disks.map((d) => d.devpath).sort().join("+")}`;
  if (st.shared) return `shared:${st.storage}`;
  if (st.path) return `path:${st.node}:${trimSlashes(st.path)}`;
  return `storage:${st.node}/${st.storage}`;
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

export function plainCoverage(input: CoverageInput): Coverage {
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
  // The first match in list order, as `find` would give it, looked up once per place.
  const found = new Map<string, StorageCoverage | undefined>();
  const storageAt = (node: string, storage: string) => {
    const k = devKey(node, storage);
    if (!found.has(k)) found.set(k, storages.find((s) => s.storage === storage && (s.shared || s.node === node)));
    return found.get(k);
  };

  // The same file seen through two storages with one path counts once.
  const seen = new Set<string>();
  const volumes = input.volumes.filter((v) => {
    const st = storageAt(v.node, v.storage);
    const file = v.volid.slice(v.volid.indexOf(":") + 1);
    const k = `${st ? locationOf(st, v) : v.storage}|${file}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });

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

  const volumesOf = groupBy(volumes, (v) => v.vmid);
  const excludedOf = groupBy(input.excludedVolumes, (x) => x.vmid);
  const enabledJobs = input.jobs.filter((j) => j.enabled);
  const unreadPoolJobs = enabledJobs.filter((j) => j.pool && !input.pools[j.pool]);
  const guests: GuestCoverage[] = input.guests
    .slice()
    .sort((a, b) => a.vmid - b.vmid)
    .map((g) => {
      const mine = (volumesOf.get(g.vmid) ?? []).slice().sort((a, b) => b.ctime - a.ctime);
      const newest = mine[0];
      const places = new Set(mine.map((v) => locationOf(storageAt(v.node, v.storage), v)));
      const stores = [...new Set(mine.map((v) => v.storage))];
      const onDegradedOnly =
        mine.length > 0 &&
        mine.every((v) => {
          const st = storageAt(v.node, v.storage);
          return !!st?.degraded;
        });
      const jobs = enabledJobs.filter((j) => jobCovers(j, g, input.pools)).map((j) => j.id);
      const excludedBy = input.jobs.filter((j) => (j.all || j.pool) && j.exclude.includes(g.vmid)).map((j) => j.id);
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
        bytes: mine.reduce((s, v) => s + v.size, 0),
        storages: stores,
        copies: places.size,
        jobs,
        excludedBy,
        excludedVolumes: uniqueEx,
        stale: old && !unread,
        unread,
        unknown: old && unread,
        noJob: !g.template && jobs.length === 0 && !jobUnknown,
        jobUnknown,
        singleCopy: !g.template && !unread && places.size === 1,
        onDegradedOnly: !g.template && onDegradedOnly,
        ageDays,
        skipped: false,
      };
    });

  const known = new Set(input.guests.map((g) => g.vmid));
  const orphanMap = new Map<number, CovVolume[]>();
  for (const v of volumes) {
    if (v.vmid === null || known.has(v.vmid)) continue;
    const mine = orphanMap.get(v.vmid);
    if (mine) mine.push(v);
    else orphanMap.set(v.vmid, [v]);
  }
  const orphans: Orphan[] = [...orphanMap.entries()]
    .map(([vmid, vols]) => ({
      vmid,
      volumes: vols.sort((a, b) => b.ctime - a.ctime),
      bytes: vols.reduce((s, v) => s + v.size, 0),
      last: Math.max(...vols.map((v) => v.ctime)),
    }))
    .sort((a, b) => a.vmid - b.vmid);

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
