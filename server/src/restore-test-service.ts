/**
 * The "test this backup" job (decisions in restore-test.ts): restore to a new guest, take its
 * network away, start it, watch it, delete it. One per host. The job is written to the store
 * before each step, so a restart finds the temporary guest and finishes the cleanup; it never
 * resumes the test itself. Every write goes through guardDecision, and stop and delete only
 * follow a config read that carries this job's marker.
 */
import { randomBytes } from "node:crypto";
import type { Activity } from "./activity/log.ts";
import type { Host, Hosts } from "./hosts.ts";
import { PveError } from "./pve.ts";
import { encodePvePath, guardDecision, toForm, volumeOwners } from "./pvepath.ts";
import {
  agentEnabled,
  AGENT_WAIT_MS,
  backupType,
  cleanupStep,
  freeId,
  memoryFits,
  memoryNeeded,
  memoryReserve,
  parseArchive,
  sanitise,
  spaceNeeded,
  startBlocker,
  testName,
  testNotes,
  WATCH_SECONDS,
  type GuestConfig,
  type Observed,
  type PendingItem,
  type TestCopy,
  type TestGuestType,
  type TestResult,
  type TestRun,
} from "./restore-test.ts";
import { MAX_RESULTS, type TestStore } from "./restore-test-store.ts";

const POLL_MS = 2000;
const WATCH_POLL_MS = 5000;
const AGENT_POLL_MS = 10_000;
/** A read that keeps failing this long ends the step. */
const UNREACHABLE_MS = 10 * 60_000;
const RESTORE_LIMIT_MS = 24 * 3600_000;
const TASK_LIMIT_MS = 15 * 60_000;
/** How long a restore whose answer was lost may take to show up. */
const RESTORE_APPEARS_MS = 30_000;
export const CLEANUP_TRIES = 20;
const PLAN_TTL_MS = 15 * 60_000;
/** How long a deleted copy is still named: its tasks stay in Proxmox's list for a while. */
const PAST_COPY_MS = 3600_000;

export interface TestPlan {
  /** Present when the test can be started. */
  planId: string | null;
  blocked: string | null;
  type: TestGuestType;
  node: string;
  volid: string;
  sourceVmid: number;
  sourceName: string;
  backupTime: number;
  vmid: number;
  name: string;
  storage: string;
  storages: { storage: string; avail: number; fits: boolean }[];
  /** Bytes; null when the backup does not state its disk sizes. */
  spaceNeeded: number | null;
  memoryNeeded: number;
  memoryAvailable: number;
  memoryReserve: number;
}

export interface TestRequest {
  node: string;
  volid: string;
  storage?: string;
}

export type PublicRun = Omit<TestRun, "token" | "restoreUpid">;

export class TestRefused extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
class Halted extends Error {}
class Cancelled extends Error {}
class Verdict extends Error {
  outcome: "failed" | "unsafe";
  ranSeconds: number;
  constructor(outcome: "failed" | "unsafe", message: string, ranSeconds = 0) {
    super(message);
    this.outcome = outcome;
    this.ranSeconds = ranSeconds;
  }
}

export interface RestoreTestDeps {
  hosts: Hosts;
  readOnly: boolean;
  /** Or why there is none: without a writable DATA_DIR no test is started. */
  store: TestStore | { unavailable: string };
  activity?: Activity | null | undefined;
  notify?: ((note: { title: string; body: string; url: string }) => void) | undefined;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const list = (v: unknown) => (Array.isArray(v) ? v.filter(isRecord) : []);
const record = (v: unknown): Record<string, unknown> => (isRecord(v) ? v : {});
const enc = encodeURIComponent;
const message = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 300);
const okExit = (exit: string) => exit === "OK" || /^WARNINGS/.test(exit);
const gib = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GiB`;

export function createRestoreTests(deps: RestoreTestDeps) {
  const now = deps.now ?? Date.now;
  const sleepers = new Set<() => void>();
  let halted = false;
  const rawSleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => {
    const done = () => (clearTimeout(timer), sleepers.delete(done), resolve());
    const timer = setTimeout(done, ms);
    timer.unref();
    sleepers.add(done);
  }));
  async function sleep(ms: number): Promise<void> {
    if (!halted) await rawSleep(ms);
    if (halted) throw new Halted();
  }

  const store = "unavailable" in deps.store ? null : deps.store;
  const unavailable = "unavailable" in deps.store ? deps.store.unavailable : null;
  const plans = new Map<string, { plan: TestPlan; host: string; token: string; at: number }>();
  /** Hosts with a test being started or running. */
  const busy = new Set<string>();
  const jobs = new Map<string, Promise<void>>();
  /** Copies deleted lately, and when the jobs of left-over ones ended. */
  let past: (TestCopy & { host: string })[] = [];
  const endedAt = new Map<string, number>();

  async function read(host: Host, path: string): Promise<unknown> {
    return (await host.pve.request("GET", path)).data;
  }

  /** Every change the job makes, through the same guard as the app's own requests. */
  async function write(host: Host, method: "POST" | "PUT" | "DELETE", segments: string[], params: Record<string, string | number> = {}): Promise<unknown> {
    const refusal = guardDecision({ method, segments, body: params, readOnly: deps.readOnly, protectedVmids: host.config.protectedVmids });
    if (refusal) throw new TestRefused(403, refusal);
    const path = encodePvePath(segments);
    const form = toForm(params);
    const result = method === "DELETE" ? await host.pve.request(method, form ? `${path}?${form}` : path) : await host.pve.request(method, path, { form });
    return result.data;
  }

  const save = () => store!.save();
  /** For the steps where going on matters more than the file (cleanup). */
  const saveQuietly = () => save().catch((e: unknown) => console.warn(`restore test: cannot save: ${message(e)}`));

  async function setPhase(run: TestRun, phase: TestRun["phase"]): Promise<void> {
    run.phase = phase;
    await save();
  }

  /* ---------------------------------------------------------------- planning */

  /** Every id that something on the cluster already knows. */
  async function takenIds(host: Host, resources: Record<string, unknown>[]): Promise<Set<number>> {
    const taken = new Set<number>(host.config.protectedVmids);
    const add = (v: unknown) => {
      for (const s of String(v ?? "").split(/[,;\s]+/)) if (/^\d+$/.test(s)) taken.add(Number(s));
    };
    for (const r of resources) if (r.type === "qemu" || r.type === "lxc") add(r.vmid);
    // These three fail closed: without them the id cannot be called fresh.
    for (const job of list(await read(host, "cluster/backup"))) {
      add(job.vmid);
      add(job.exclude);
    }
    for (const job of list(await read(host, "cluster/replication"))) add(job.guest ?? String(job.id ?? "").split("-")[0]);
    for (const res of list(await read(host, "cluster/ha/resources"))) add(String(res.sid ?? "").replace(/^\w+:/, ""));
    // Disks and backups left over from deleted guests. A storage that cannot be read is
    // skipped: the ids the backup names are excluded separately.
    const nodes = resources.filter((r) => r.type === "node" && (r.status === undefined || r.status === "online")).map((r) => String(r.node));
    for (const node of nodes) {
      for (const st of list(await read(host, `nodes/${enc(node)}/storage`))) {
        if (!/(^|,)(images|rootdir|backup)(,|$)/.test(String(st.content ?? "")) || Number(st.active) === 0 || Number(st.enabled) === 0) continue;
        const volumes = await read(host, `nodes/${enc(node)}/storage/${enc(String(st.storage))}/content`).catch(() => []);
        for (const v of list(volumes)) {
          add(v.vmid);
          for (const id of volumeOwners(String(v.volid ?? ""))) taken.add(id);
        }
      }
    }
    return taken;
  }

  async function isFree(host: Host, vmid: number): Promise<boolean> {
    try {
      await read(host, `cluster/nextid?vmid=${vmid}`);
      return true;
    } catch (e) {
      // PVE answers 400 for a used id.
      if (e instanceof PveError && e.status === 400) return false;
      throw e;
    }
  }

  /**
   * Whether a guest holds this id. Not the same as isFree: with the datacenter's unique next-id
   * option, the id of a deleted guest is neither taken by a guest nor free.
   */
  async function guestExists(host: Host, vmid: number): Promise<boolean> {
    try {
      await read(host, `cluster/nextid?vmid=${vmid}`);
      return false;
    } catch (e) {
      if (!(e instanceof PveError && e.status === 400)) throw e;
      return !/was used before|next-id range/.test([e.message, ...Object.values(e.errors ?? {})].join(" "));
    }
  }

  async function buildPlan(host: Host, request: TestRequest, token: string): Promise<TestPlan> {
    const { node, volid } = request;
    const source = enc(volid.slice(0, volid.indexOf(":")));
    const volume = list(await read(host, `nodes/${enc(node)}/storage/${source}/content?content=backup`)).find((v) => v.volid === volid);
    if (!volume) throw new TestRefused(404, "That backup is no longer on the storage");
    const type = backupType(volid, volume.subtype);
    const sourceVmid = Number(volume.vmid ?? volumeOwners(volid)[0]);
    if (!type || !Number.isInteger(sourceVmid)) throw new TestRefused(400, "This backup does not say which kind of guest it holds");
    const archiveText = await read(host, `nodes/${enc(node)}/vzdump/extractconfig?volume=${enc(volid)}`);
    if (typeof archiveText !== "string") throw new TestRefused(502, "Proxmox did not return the configuration in the backup");
    const archive = parseArchive(type, archiveText);

    const resources = list(await read(host, "cluster/resources"));
    const taken = await takenIds(host, resources);
    for (const id of [...archive.owners, sourceVmid]) taken.add(id);
    let vmid = freeId(Number(await read(host, "cluster/nextid")), taken);
    for (let tries = 0; !(await isFree(host, vmid)); tries++) {
      if (tries >= 20) throw new TestRefused(409, "No free guest id was found");
      taken.add(vmid);
      vmid = freeId(vmid, taken);
    }

    const need = archive.diskBytes === null ? null : spaceNeeded(archive.diskBytes);
    const content = type === "qemu" ? "images" : "rootdir";
    const storages = list(await read(host, `nodes/${enc(node)}/storage`))
      .filter((s) => Number(s.enabled ?? 1) !== 0 && Number(s.active ?? 1) !== 0 && String(s.content ?? "").split(",").includes(content))
      .map((s) => {
        const avail = Number(s.avail) || 0;
        return { storage: String(s.storage), avail, fits: need !== null && avail >= need };
      });
    const fitting = storages.filter((s) => s.fits);
    const storage = request.storage || (fitting.find((s) => s.storage === archive.firstStorage) ?? fitting[0] ?? storages[0])?.storage || "";
    const picked = storages.find((s) => s.storage === storage);

    const memory = record(record(await read(host, `nodes/${enc(node)}/status`)).memory);
    const total = Number(memory.total) || 0;
    const available = Number(memory.available ?? memory.free) || 0;

    let blocked: string | null = null;
    if (deps.readOnly) blocked = "PocketPVE is in read-only mode";
    else if (archive.template) blocked = "This is a backup of a template, which cannot be started";
    else if (!picked) blocked = `No storage on ${node} can hold its disks`;
    else if (need === null) blocked = "The backup does not state its disk sizes, so the space it needs is not known";
    else if (!picked.fits) blocked = `${storage} has ${gib(picked.avail)} free; the test needs ${gib(need)}`;
    else if (!memoryFits(archive.memoryBytes, available, total))
      blocked = `${node} has ${gib(available)} of memory free; the guest needs ${gib(memoryNeeded(archive.memoryBytes))} and ${gib(memoryReserve(total))} must stay free`;

    const guest = resources.find((r) => r.type === type && r.vmid === sourceVmid);
    return {
      planId: null,
      blocked,
      type,
      node,
      volid,
      sourceVmid,
      sourceName: String(guest?.name ?? archive.name).slice(0, 64),
      backupTime: Number(volume.ctime) || 0,
      vmid,
      name: testName(token),
      storage,
      storages,
      spaceNeeded: need,
      memoryNeeded: memoryNeeded(archive.memoryBytes),
      memoryAvailable: available,
      memoryReserve: memoryReserve(total),
    };
  }

  /* ---------------------------------------------------------------- the test */

  const guestPath = (run: TestRun, ...rest: string[]) => ["nodes", run.node, run.type, String(run.vmid), ...rest];
  const guestUrl = (run: TestRun, rest: string) => `${encodePvePath(guestPath(run))}/${rest}`;

  /** A task's exit status, once it ends. */
  async function waitTask(host: Host, node: string, upid: string, limitMs: number, tick?: () => Promise<void>): Promise<string> {
    const deadline = now() + limitMs;
    let failingSince: number | null = null;
    for (;;) {
      try {
        const status = record(await read(host, `nodes/${enc(node)}/tasks/${enc(upid)}/status`));
        if (status.status === "stopped") return String(status.exitstatus ?? "unknown");
        failingSince = null;
      } catch (e) {
        failingSince ??= now();
        if (now() - failingSince > UNREACHABLE_MS) throw e;
      }
      if (now() > deadline) throw new Error("the Proxmox task did not finish in time");
      await tick?.();
      await sleep(POLL_MS);
    }
  }

  const checkCancel = (run: TestRun) => {
    if (run.cancel) throw new Cancelled();
  };

  async function restore(host: Host, run: TestRun): Promise<void> {
    await setPhase(run, "restore");
    checkCancel(run);
    // Never `start` or `force`. The name is the marker and onboot=0 holds from the first moment.
    const params = {
      vmid: run.vmid,
      storage: run.storage,
      unique: 1,
      onboot: 0,
      ...(run.type === "qemu" ? { archive: run.volid, name: run.name } : { ostemplate: run.volid, restore: 1, hostname: run.name }),
    };
    const upid = await write(host, "POST", ["nodes", run.node, run.type], params);
    if (typeof upid !== "string") throw new Verdict("failed", "Proxmox did not return a restore task");
    run.restoreUpid = upid;
    await save();
    let stopped = false;
    const exit = await waitTask(host, run.node, upid, RESTORE_LIMIT_MS, async () => {
      if (!run.cancel || stopped) return;
      stopped = true;
      // Proxmox removes what a stopped restore had made; if it will not stop, the job waits.
      await write(host, "DELETE", ["nodes", run.node, "tasks", upid]).catch(() => {});
    });
    checkCancel(run);
    if (!okExit(exit)) throw new Verdict("failed", `The restore failed: ${exit}`);
    if (exit !== "OK") run.restoreWarned = true;
  }

  async function readConfig(host: Host, run: TestRun): Promise<GuestConfig> {
    return record(await read(host, guestUrl(run, "config?current=1")));
  }

  /** Takes the network and everything that reaches the host out of the restored config. */
  async function secure(host: Host, run: TestRun): Promise<GuestConfig> {
    await setPhase(run, "secure");
    checkCancel(run);
    const config = await readConfig(host, run);
    if (config[run.type === "qemu" ? "name" : "hostname"] !== run.name)
      throw new Verdict("unsafe", "The restored guest does not carry this test's name, so it was not started");
    const ctx = { vmid: run.vmid, storage: run.storage };
    const plan = sanitise(run.type, config, ctx);
    if (!plan.ok) throw new Verdict("unsafe", `Could not be tested safely: ${plan.reason}`);
    try {
      await write(host, "PUT", guestPath(run, "config"), {
        ...plan.set,
        description: testNotes(run),
        ...(plan.remove.length ? { delete: plan.remove.join(",") } : {}),
      });
    } catch (e) {
      throw new Verdict("unsafe", `Could not be tested safely: Proxmox did not allow removing ${plan.remove.join(", ") || "settings"} (${message(e)})`);
    }
    run.marked = true;
    await save();
    const after = await readConfig(host, run);
    const pending = list(await read(host, guestUrl(run, "pending"))) as PendingItem[];
    const blocker = startBlocker(run.type, after, pending, ctx);
    if (blocker) throw new Verdict("unsafe", `Could not be tested safely: ${blocker}`);
    return after;
  }

  async function start(host: Host, run: TestRun): Promise<void> {
    await setPhase(run, "start");
    checkCancel(run);
    let exit: string;
    try {
      const upid = await write(host, "POST", guestPath(run, "status", "start"));
      exit = typeof upid === "string" ? await waitTask(host, run.node, upid, TASK_LIMIT_MS) : "no task";
    } catch (e) {
      if (e instanceof Halted) throw e;
      throw new Verdict("failed", `It did not start: ${message(e)}`);
    }
    if (!okExit(exit)) throw new Verdict("failed", `It did not start: ${exit}`);
  }

  /** null while it runs; what it is doing instead otherwise. */
  async function notRunning(host: Host, run: TestRun): Promise<string | null> {
    const s = record(await read(host, guestUrl(run, "status/current")));
    if (s.status !== "running") return "stopped";
    const qmp = typeof s.qmpstatus === "string" ? s.qmpstatus : "running";
    return qmp === "running" ? null : qmp;
  }

  async function watch(host: Host, run: TestRun, config: GuestConfig): Promise<NonNullable<TestRun["verdict"]>> {
    const started = now();
    run.watchUntil = started + WATCH_SECONDS * 1000;
    await setPhase(run, "watch");
    const agent = run.type === "qemu" && agentEnabled(config.agent);
    let answered: TestResult["agent"] = agent ? "silent" : "none";
    let failingSince: number | null = null;
    let lastPing = 0;
    const seconds = () => Math.round((now() - started) / 1000);
    for (;;) {
      checkCancel(run);
      let state: string | null = null;
      let seen = false;
      try {
        state = await notRunning(host, run);
        seen = true;
        failingSince = null;
      } catch (e) {
        failingSince ??= now();
        if (now() - failingSince > UNREACHABLE_MS) throw new Verdict("failed", `It started, but could not be checked: ${message(e)}`);
      }
      if (state) throw new Verdict("failed", `It started, then was ${state} after ${seconds()} s`, seconds());
      if (seen && answered === "silent" && now() - lastPing >= AGENT_POLL_MS) {
        lastPing = now();
        try {
          await write(host, "POST", guestPath(run, "agent", "ping"));
          answered = "answered";
        } catch (e) {
          if (e instanceof PveError && (e.status === 401 || e.status === 403)) answered = "unchecked";
        }
      }
      const watched = seen && now() >= run.watchUntil;
      if (watched && (answered !== "silent" || now() - started >= AGENT_WAIT_MS)) break;
      await sleep(WATCH_POLL_MS);
    }
    const ran = seconds();
    if (answered === "silent")
      throw new Verdict("failed", `It started and stayed on for ${ran} s, but the guest agent did not answer within ${AGENT_WAIT_MS / 60_000} minutes`, ran);
    const inside = {
      answered: "the guest agent answered",
      none: run.type === "qemu" ? "what is inside was not checked (no guest agent)" : "what is inside was not checked",
      unchecked: "the guest agent could not be asked (no permission), so what is inside was not checked",
      silent: "",
    }[answered];
    const warned = run.restoreWarned ? ". The restore logged warnings" : "";
    return { outcome: "passed", message: `Started and stayed on for ${ran} s; ${inside}${warned}`, ranSeconds: ran, agent: answered };
  }

  async function runTest(host: Host, run: TestRun): Promise<void> {
    try {
      await restore(host, run);
      const config = await secure(host, run);
      await start(host, run);
      run.verdict = await watch(host, run, config);
    } catch (e) {
      if (e instanceof Halted) throw e;
      if (e instanceof Cancelled) run.cancelled = true;
      else if (e instanceof Verdict) run.verdict = { outcome: e.outcome, message: e.message, ranSeconds: e.ranSeconds, agent: "none" };
      else {
        const what = run.phase === "restore" ? "Proxmox refused the restore" : "The test could not be finished";
        run.verdict = { outcome: "failed", message: `${what}: ${message(e)}`, ranSeconds: 0, agent: "none" };
      }
      // A definite answer from PVE (not a lost one) means nothing was created.
      const refused = run.phase === "restore" && !run.restoreUpid && (e instanceof TestRefused || (e instanceof PveError && e.status !== 502 && e.status !== 504));
      if (refused) refusedRuns.add(run.id);
    }
  }

  const refusedRuns = new Set<string>();

  /* ---------------------------------------------------------------- cleanup */

  async function restoreRunning(host: Host, run: TestRun): Promise<boolean> {
    if (run.restoreUpid) return record(await read(host, `nodes/${enc(run.node)}/tasks/${enc(run.restoreUpid)}/status`)).status !== "stopped";
    const tasks = list(await read(host, `nodes/${enc(run.node)}/tasks?vmid=${run.vmid}&source=all&limit=50`));
    return tasks.some((t) => /^(qm|vz)restore$/.test(String(t.type)) && String(t.id) === String(run.vmid) && t.endtime === undefined);
  }

  /** Waits out a restore that may still be writing the temporary guest. */
  async function settleRestore(host: Host, run: TestRun): Promise<void> {
    const appearBy = !run.restoreUpid && !refusedRuns.has(run.id) ? now() + RESTORE_APPEARS_MS : 0;
    const deadline = now() + RESTORE_LIMIT_MS;
    let failingSince: number | null = null;
    for (;;) {
      try {
        if (!(await restoreRunning(host, run))) {
          if (now() >= appearBy || (await guestExists(host, run.vmid))) return;
        }
        failingSince = null;
      } catch (e) {
        failingSince ??= now();
        if (now() - failingSince > UNREACHABLE_MS) throw e;
      }
      if (now() > deadline) throw new Error("the restore is still running");
      await sleep(POLL_MS);
    }
  }

  async function observe(host: Host, run: TestRun): Promise<Observed> {
    try {
      const status = record(await read(host, guestUrl(run, "status/current")));
      // The config last: the marker is checked on what was read just before the change.
      const config = await readConfig(host, run);
      return { exists: true, config, running: status.status !== "stopped" };
    } catch (e) {
      // Gone only when the cluster says no guest has the id.
      if (!(await guestExists(host, run.vmid).catch(() => true))) return { exists: false };
      throw e;
    }
  }

  /** Stops and deletes the temporary guest. null when it is gone, else why it is still there. */
  async function cleanup(host: Host, run: TestRun): Promise<string | null> {
    run.phase = "stop";
    await saveQuietly();
    try {
      await settleRestore(host, run);
    } catch (e) {
      if (e instanceof Halted) throw e;
      return `Proxmox could not be asked about the restore: ${message(e)}`;
    }
    let failures = 0;
    let last = "";
    for (let steps = 0; failures < CLEANUP_TRIES && steps < CLEANUP_TRIES * 3; steps++) {
      try {
        const step = cleanupStep(run, await observe(host, run));
        if (step.do === "done") return null;
        if (step.do === "leave") return refusedRuns.has(run.id) ? null : step.reason;
        if (step.do === "wait") throw new Error(step.reason);
        if (step.do === "unprotect") await write(host, "PUT", guestPath(run, "config"), { delete: "protection" });
        else {
          run.phase = step.do;
          await saveQuietly();
          const upid =
            step.do === "stop"
              ? await write(host, "POST", guestPath(run, "status", "stop"))
              : // Nothing outside this guest: no unreferenced disks, no job or HA entries.
                await write(host, "DELETE", guestPath(run), { "destroy-unreferenced-disks": 0, purge: 0 });
          if (typeof upid === "string") {
            const exit = await waitTask(host, run.node, upid, TASK_LIMIT_MS);
            if (!okExit(exit)) throw new Error(exit);
          }
        }
      } catch (e) {
        if (e instanceof Halted) throw e;
        last = message(e);
        if (e instanceof TestRefused) break;
        failures++;
        await sleep(Math.min(30_000, POLL_MS * failures));
      }
    }
    return `It could not be deleted: ${last || "it is still there"}`;
  }

  /* ---------------------------------------------------------------- the end */

  function log(host: Host, run: TestRun, action: string, ok: boolean, error?: string, result?: string): void {
    deps.activity?.record({
      kind: "backup",
      action,
      ok,
      host: host.id,
      hostName: host.name,
      node: run.node,
      guest: { type: run.type, vmid: run.sourceVmid, ...(run.sourceName ? { name: run.sourceName } : {}) },
      fields: { temp: run.vmid, ...(result ? { result } : {}) },
      ...(error ? { error: error.slice(0, 300) } : {}),
    });
  }

  async function finish(host: Host, run: TestRun, leftover: string | null): Promise<void> {
    const data = store!.data;
    const ended = now();
    if (leftover) endedAt.set(run.id, ended);
    else {
      endedAt.delete(run.id);
      past = [...past.filter((c) => ended - c.to! < PAST_COPY_MS), { host: run.host, vmid: run.vmid, name: run.name, from: run.startedAt, to: ended }];
    }
    // The result is written once: a later Retry of the cleanup only cleans up.
    const verdict = run.verdict;
    if (!run.reported) {
      run.reported = true;
      const at = now();
      const outcome = verdict?.outcome ?? "cancelled";
      const text = verdict?.message ?? (run.cancel ? "Cancelled" : "Interrupted by a server restart");
      data.last[run.host] = { volid: run.volid, at, outcome, message: text };
      if (verdict) {
        data.results = [
          { host: run.host, volid: run.volid, vmid: run.sourceVmid, type: run.type, backupTime: run.backupTime, at, ...verdict },
          ...data.results.filter((r) => !(r.host === run.host && r.volid === run.volid)),
        ].slice(0, MAX_RESULTS);
      }
      log(host, run, "backup-test.result", outcome === "passed" || outcome === "cancelled", outcome === "passed" || outcome === "cancelled" ? undefined : text, outcome);
    }
    log(host, run, "backup-test.cleanup", !leftover, leftover ?? undefined);
    if (leftover) {
      run.phase = "leftover";
      run.leftover = leftover;
      delete run.watchUntil;
      deps.notify?.({ title: "Backup test left a guest behind", body: `Guest ${run.vmid} (${run.name}) on ${host.name} was not deleted.`, url: "/backups" });
    } else data.runs = data.runs.filter((r) => r.id !== run.id);
    refusedRuns.delete(run.id);
    await saveQuietly();
  }

  /** Runs `work` for a job, holding the host until it ends. */
  function launch(run: TestRun, work: () => Promise<void>): void {
    busy.add(run.host);
    const job = work()
      .catch((e: unknown) => {
        if (!(e instanceof Halted)) console.error(`restore test ${run.id} on ${run.host}: ${message(e)}`);
      })
      .finally(() => {
        busy.delete(run.host);
        jobs.delete(run.id);
      });
    jobs.set(run.id, job);
  }

  const publicRun = ({ token: _token, restoreUpid: _upid, ...run }: TestRun): PublicRun => run;

  function requireStore(): TestStore {
    if (!store) throw new TestRefused(503, unavailable!);
    return store;
  }

  function find(host: Host, id: string): TestRun {
    const run = requireStore().data.runs.find((r) => r.id === id && r.host === host.id);
    if (!run) throw new TestRefused(404, "That test is not there any more");
    return run;
  }

  return {
    /** The guests on a host that are copies made by a test, left-over ones included. */
    temporary: (hostId: string): number[] => (store?.data.runs ?? []).filter((r) => r.host === hostId).map((r) => r.vmid),

    /** The same with their names and times, those deleted lately too: for what should not alert. */
    copies: (hostId: string): TestCopy[] => [
      ...(store?.data.runs ?? [])
        .filter((r) => r.host === hostId)
        .map((r): TestCopy => {
          const over = r.phase === "leftover";
          return { vmid: r.vmid, name: over ? r.name : null, from: r.startedAt, to: over ? (endedAt.get(r.id) ?? r.startedAt) : null };
        }),
      ...past.filter((c) => c.host === hostId && now() - c.to! < PAST_COPY_MS).map(({ host: _host, ...c }) => c),
    ],

    status(host: Host) {
      const data = store?.data;
      const runs = data?.runs.filter((r) => r.host === host.id) ?? [];
      const reason = unavailable ?? (deps.readOnly ? "PocketPVE is in read-only mode" : null);
      return {
        available: !reason,
        reason,
        active: runs.filter((r) => r.phase !== "leftover").map(publicRun)[0] ?? null,
        leftovers: runs.filter((r) => r.phase === "leftover").map(publicRun),
        results: data?.results.filter((r) => r.host === host.id) ?? [],
        last: data?.last[host.id] ?? null,
      };
    },

    /** What a test of this backup would do, and whether it can. Changes nothing. */
    async plan(host: Host, request: TestRequest): Promise<TestPlan> {
      requireStore();
      const token = randomBytes(6).toString("hex");
      const plan = await buildPlan(host, request, token);
      if (busy.has(host.id)) plan.blocked = "A backup is already being tested on this host";
      for (const [id, p] of plans) if (now() - p.at > PLAN_TTL_MS || plans.size > 20) plans.delete(id);
      if (!plan.blocked) {
        plan.planId = token;
        plans.set(token, { plan, host: host.id, token, at: now() });
      }
      return plan;
    },

    /** Starts what a plan showed, after checking it all again. */
    async start(host: Host, planId: string): Promise<PublicRun> {
      const { data } = requireStore();
      if (deps.readOnly) throw new TestRefused(403, "PocketPVE is in read-only mode");
      const planned = plans.get(planId);
      if (!planned || planned.host !== host.id || now() - planned.at > PLAN_TTL_MS) throw new TestRefused(409, "Look at the details again before starting");
      if (busy.has(host.id)) throw new TestRefused(409, "A backup is already being tested on this host");
      busy.add(host.id);
      let run: TestRun;
      try {
        plans.delete(planId);
        const shown = planned.plan;
        const fresh = await buildPlan(host, { node: shown.node, volid: shown.volid, storage: shown.storage }, planned.token);
        if (fresh.blocked) throw new TestRefused(409, fresh.blocked);
        if (fresh.vmid !== shown.vmid) throw new TestRefused(409, `Guest id ${shown.vmid} is taken now: look at the details again`);
        run = {
          id: randomBytes(8).toString("hex"),
          host: host.id,
          node: fresh.node,
          type: fresh.type,
          volid: fresh.volid,
          sourceVmid: fresh.sourceVmid,
          sourceName: fresh.sourceName,
          backupTime: fresh.backupTime,
          storage: fresh.storage,
          vmid: fresh.vmid,
          name: fresh.name,
          token: planned.token,
          phase: "restore",
          marked: false,
          startedAt: now(),
          cancel: false,
        };
        data.runs.push(run);
        try {
          await save();
        } catch (e) {
          data.runs = data.runs.filter((r) => r !== run);
          throw new TestRefused(503, `The server cannot write to its DATA_DIR, so no test is started (${message(e)})`);
        }
      } catch (e) {
        busy.delete(host.id);
        throw e;
      }
      launch(run, async () => {
        await runTest(host, run);
        await finish(host, run, await cleanup(host, run));
      });
      return publicRun(run);
    },

    async cancel(host: Host, id: string): Promise<PublicRun> {
      const run = find(host, id);
      if (run.phase !== "leftover" && !run.verdict) {
        run.cancel = true;
        await saveQuietly();
      }
      return publicRun(run);
    },

    /** Tries the cleanup of a left-over guest again, with the same checks. */
    retry(host: Host, id: string): PublicRun {
      const run = find(host, id);
      if (run.phase !== "leftover" || jobs.has(run.id)) return publicRun(run);
      if (busy.has(host.id)) throw new TestRefused(409, "A test is running on this host; try again when it has finished");
      run.phase = "delete";
      delete run.leftover;
      launch(run, async () => finish(host, run, await cleanup(host, run)));
      return publicRun(run);
    },

    /** Stops tracking a left-over guest. Changes nothing on Proxmox. */
    async forget(host: Host, id: string): Promise<void> {
      const run = find(host, id);
      if (run.phase !== "leftover") throw new TestRefused(409, "Only a left-over guest can be dismissed");
      const data = store!.data;
      data.runs = data.runs.filter((r) => r !== run);
      await save();
    },

    /** After a start of the server: cleans up after jobs a restart interrupted. */
    resume(): void {
      for (const run of store?.data.runs ?? []) {
        if (run.phase === "leftover" || jobs.has(run.id)) continue;
        const host = deps.hosts.list.find((h) => h.id === run.host);
        if (!host) {
          run.phase = "leftover";
          run.leftover = "Its Proxmox host is no longer configured";
          continue;
        }
        // A restart says nothing about the backup, so no result unless one was reached.
        if (!run.verdict) run.cancelled = true;
        launch(run, async () => finish(host, run, await cleanup(host, run)));
      }
    },

    /** Ends every wait; the jobs stay in the store for the next start. */
    stop(): void {
      halted = true;
      for (const wake of [...sleepers]) wake();
    },

    /** Resolves when no job is running (tests). */
    async idle(): Promise<void> {
      while (jobs.size) await Promise.all(jobs.values());
    },
  };
}

export type RestoreTests = ReturnType<typeof createRestoreTests>;
