/** "Test this backup" in the demo (`/api/backup-tests`): a test that runs by the wall clock,
 *  and one passed and one failed result from earlier. The sizing rules are the server's. */
import { memoryFits, memoryNeeded, memoryReserve, spaceNeeded, testName } from "../../../server/src/restore-test.ts";
import type { TestResult } from "../../../server/src/restore-test.ts";
import type { PublicRun, TestPlan } from "../../../server/src/restore-test-service.ts";
import type { TestStatus } from "../lib/backup-tests.ts";
import { nodeNow, storageUsed } from "./metrics.ts";
import type { DemoGuest, DemoHost, DemoVolume } from "./model.ts";
import { HttpError, Reply, str } from "./router.ts";
import type { Ctx, Router } from "./router.ts";

const DAY = 86_400_000;
const GiB = 1024 ** 3;
/** Seconds from the start at which each phase begins; the watch is shorter than the real 60 s. */
const AT = { secure: 8, start: 10, watch: 14, stop: 29, end: 33 };

export interface DemoTests {
  run: PublicRun | null;
  results: TestResult[];
  last: TestStatus["last"];
  /** Plans handed out, by id. */
  plans: Record<string, TestPlan>;
}

const backups = (host: DemoHost) => host.storages.flatMap((s) => s.volumes.filter((v) => v.content === "backup" && v.vmid !== undefined).map((v) => ({ ...v, storage: s.storage })));
const nameOf = (g: DemoGuest | undefined) => String(g?.config.name ?? g?.config.hostname ?? "");
const typeOf = (v: DemoVolume) => v.subtype ?? (v.volid.includes("lxc") || v.volid.includes("/ct/") ? "lxc" : "qemu");

function seeded(c: Ctx): TestResult[] {
  if (c.host !== c.state.hosts[0]) return [];
  const newest = (vmid: number) => backups(c.host).filter((v) => v.vmid === vmid).sort((a, b) => b.ctime - a.ctime)[0];
  const result = (vmid: number, daysAgo: number, r: Pick<TestResult, "outcome" | "message" | "ranSeconds" | "agent">): TestResult[] => {
    const v = newest(vmid);
    return v ? [{ host: c.host.id, volid: v.volid, vmid, type: typeOf(v), backupTime: v.ctime, at: c.now - daysAgo * DAY, ...r }] : [];
  };
  return [
    ...result(101, 3, { outcome: "passed", message: "Started and stayed on for 60 s; the guest agent answered", ranSeconds: 60, agent: "answered" }),
    ...result(116, 5, { outcome: "failed", message: "The restore failed: zstd: data corruption detected", ranSeconds: 0, agent: "none" }),
  ];
}

/** The host's tests, moved on to now. */
function testsOf(c: Ctx): DemoTests {
  const t = (c.host.x.tests ??= { run: null, results: seeded(c), last: null, plans: {} });
  const run = t.run;
  if (!run) return t;
  const elapsed = (c.now - run.startedAt) / 1000;
  const end = (outcome: "passed" | "cancelled", message: string) => {
    t.last = { vmid: run.vmid, sourceVmid: run.sourceVmid, volid: run.volid, at: c.now, outcome, message };
    if (outcome === "passed") {
      const agent = run.type === "qemu" && String(c.host.guests.find((g) => g.vmid === run.sourceVmid)?.config.agent ?? "").startsWith("1") ? "answered" : "none";
      t.results = [
        { host: run.host, volid: run.volid, vmid: run.sourceVmid, type: run.type, backupTime: run.backupTime, at: c.now, outcome, message, ranSeconds: 60, agent },
        ...t.results.filter((r) => r.volid !== run.volid),
      ];
    }
    t.run = null;
  };
  if (run.cancel) {
    run.phase = "stop";
    if (c.now - (run.watchUntil ?? 0) > 3000) end("cancelled", "Cancelled");
  } else if (elapsed >= AT.end) end("passed", "Started and stayed on for 60 s");
  else {
    run.phase = elapsed < AT.secure ? "restore" : elapsed < AT.start ? "secure" : elapsed < AT.watch ? "start" : elapsed < AT.stop ? "watch" : "stop";
    if (run.phase === "watch") run.watchUntil = run.startedAt + AT.stop * 1000;
  }
  return t;
}

function plan(c: Ctx): TestPlan {
  const node = c.q.get("node") ?? "";
  const volid = c.q.get("volid") ?? "";
  const v = backups(c.host).find((x) => x.volid === volid);
  const n = c.host.nodes.find((x) => x.node === node);
  if (!v || !n) throw new HttpError(404, "That backup is no longer on the storage");
  const t = testsOf(c);
  const type = typeOf(v);
  const guest = c.host.guests.find((g) => g.vmid === v.vmid);
  const used = new Set([...c.host.guests.map((g) => g.vmid), ...backups(c.host).map((b) => b.vmid!)]);
  let vmid = 100;
  while (used.has(vmid)) vmid++;

  const disks = Object.values(guest?.config ?? {}).reduce<number>((sum, value) => {
    const size = /(?:^|,)size=(\d+)G/.exec(String(value));
    return sum + (size && !String(value).includes("media=cdrom") ? Number(size[1]) * GiB : 0);
  }, 0);
  const need = spaceNeeded(disks || v.size * 3);
  const storages = c.host.storages
    .filter((s) => s.nodes.includes(node) && s.content.split(",").includes(type === "qemu" ? "images" : "rootdir"))
    .map((s) => {
      const avail = Math.max(0, Math.round(s.total - storageUsed(c.host, s, c.now)));
      return { storage: s.storage, avail, fits: avail >= need };
    });
  const wanted = c.q.get("storage");
  const chosen = storages.find((s) => s.storage === wanted) ?? storages.find((s) => s.fits) ?? storages[0];
  const sample = nodeNow(c.host, n, c.now);
  const memory = Number(guest?.config.memory ?? 2048) * 1024 ** 2;
  const available = Math.max(0, Math.round(n.memTotal - sample.memused));
  const blocked = t.run
    ? "A backup is already being tested on this host"
    : !chosen
      ? `No storage on ${node} can hold the temporary guest`
      : !chosen.fits
        ? `Not enough space on ${chosen.storage}`
        : !memoryFits(memory, available, n.memTotal)
          ? `Not enough memory free on ${node}`
          : null;
  const planId = blocked ? null : Math.floor(c.server.random() * 0xffffffffffff).toString(16).padStart(12, "0");
  const out: TestPlan = {
    planId,
    blocked,
    type,
    node,
    volid,
    sourceVmid: v.vmid!,
    sourceName: nameOf(guest),
    backupTime: v.ctime,
    vmid,
    name: testName(planId ?? "000000000000"),
    storage: chosen?.storage ?? "",
    storages,
    spaceNeeded: need,
    memoryNeeded: memoryNeeded(memory),
    memoryAvailable: available,
    memoryReserve: memoryReserve(n.memTotal),
  };
  if (planId) t.plans = { [planId]: out };
  return out;
}

export function registerTests(r: Router): void {
  r.get("backup-tests", (c): TestStatus => {
    const t = testsOf(c);
    return { available: true, reason: null, active: t.run, leftovers: [], results: t.results, last: t.last };
  });
  r.get("backup-tests/plan", plan);
  r.post("backup-tests", (c) => {
    const t = testsOf(c);
    const p = t.plans[str(c.body.planId) ?? ""];
    if (!p) throw new HttpError(409, "Look at the details again before starting");
    if (t.run) throw new HttpError(409, "A backup is already being tested on this host");
    t.plans = {};
    t.run = {
      id: p.planId!,
      host: c.host.id,
      node: p.node,
      type: p.type,
      volid: p.volid,
      sourceVmid: p.sourceVmid,
      sourceName: p.sourceName,
      backupTime: p.backupTime,
      storage: p.storage,
      vmid: p.vmid,
      name: p.name,
      phase: "restore",
      marked: false,
      startedAt: c.now,
      cancel: false,
    };
    c.server.startTask(c.host, { node: p.node, type: p.type === "qemu" ? "qmrestore" : "vzrestore", id: p.vmid, duration: AT.secure * 1000 });
    return new Reply(t.run, 201);
  });
  r.post("backup-tests/:id/cancel", (c) => {
    const run = testsOf(c).run;
    if (!run || run.id !== c.p.id) throw new HttpError(404, "That test is not there any more");
    run.cancel = true;
    // In the demo this holds when the cancel was asked, to time the cleanup.
    run.watchUntil = c.now;
    return { ok: true };
  });
}
