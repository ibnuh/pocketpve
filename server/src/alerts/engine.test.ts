import { describe, expect, it } from "vitest";
import { applyAction, CLEAR_CHECKS, closeMuted, EVENT_TTL_MS, evaluate, muteLabel, muteSubject, needsAttention, normalizeAlert, publicAlert } from "./engine.ts";
import { DEFAULT_SETTINGS, emptyState } from "./types.ts";
import type { Alert, AlertSettings, DiskInfo, EngineState, GuestInfo, Mute, Notification, RebootInfo, Snapshot, StorageInfo, TaskInfo, TempReading } from "./types.ts";
import { cpuTimer } from "../test-cpu.ts";

const T0 = Date.UTC(2026, 10, 20, 8, 0, 0);
const MIN = 60_000;

interface World {
  guests: GuestInfo[];
  storages: StorageInfo[];
  tasks: TaskInfo[] | null;
  disks: DiskInfo[] | null;
  temps: TempReading[] | null;
  reboot: RebootInfo | null;
  down: boolean;
}

/** The host id the harness state belongs to (mutes are per host). */
const HOST = "home";

/** Drives the engine like the checker does: one call per minute on a fake clock. */
function harness(world: Partial<World> = {}, settings: AlertSettings = DEFAULT_SETTINGS) {
  const w: World = { guests: [], storages: [], tasks: [], disks: null, temps: null, reboot: null, down: false, ...world };
  let state: EngineState = emptyState();
  let now = T0;
  const sent: Notification[] = [];
  const h = {
    w,
    settings,
    get state() {
      return state;
    },
    get now() {
      return now;
    },
    nowSec: () => Math.floor(now / 1000),
    /** Runs one check and returns the notifications it produced. */
    check(advanceMs = MIN): Notification[] {
      now += advanceMs;
      const snap: Snapshot = {
        now,
        pve: w.down
          ? { ok: false, error: "Proxmox is unreachable (ECONNREFUSED)" }
          : { ok: true, guests: w.guests, storages: w.storages, tasks: w.tasks, disks: w.disks },
        temps: w.temps,
        reboot: w.reboot,
      };
      const r = evaluate(state, snap, h.settings, HOST);
      state = r.state;
      sent.push(...r.notifications);
      return r.notifications;
    },
    open: () => state.alerts.filter((a) => a.resolvedAt === null),
    /** What the badge counts. */
    counting: () => state.alerts.filter((a) => needsAttention(a, now)),
    /** A user action, as the routes apply it; throws when the engine refuses. */
    act(alert: Alert | undefined, action: Parameters<typeof applyAction>[2]) {
      if (!alert) throw new Error("no alert");
      const r = applyAction(state, alert.id, action, now);
      if ("error" in r) throw new Error(r.error);
      state = r.state;
      return r.alert;
    },
    sent,
  };
  return h;
}

const guest = (vmid: number, status: string, type: "qemu" | "lxc" = "qemu", name = `g${vmid}`): GuestInfo => ({ type, vmid, name, node: "pve", status });
const task = (over: Partial<TaskInfo> & Pick<TaskInfo, "type" | "id">): TaskInfo => ({
  upid: `UPID:pve:${over.type}:${over.id}:${over.starttime ?? 0}:`,
  node: "pve",
  starttime: 0,
  ...over,
});

describe("guest stopped", () => {
  it("alerts once when a running guest stops without a task, and resolves when it runs again", () => {
    const h = harness({ guests: [guest(106, "running")] });
    expect(h.check()).toEqual([]); // baseline
    h.w.guests = [guest(106, "stopped")];
    const n = h.check();
    expect(n).toHaveLength(1);
    expect(n[0]).toMatchObject({ kind: "open", severity: "critical", url: "/guests/qemu/106", title: "g106 stopped unexpectedly" });
    expect(h.check()).toEqual([]);
    expect(h.check()).toEqual([]);
    expect(h.open()).toHaveLength(1);

    h.w.guests = [guest(106, "running")];
    for (let i = 0; i < CLEAR_CHECKS; i++) expect(h.check()).toEqual([]); // resolve is silent by default
    expect(h.open()).toHaveLength(0);
    expect(h.state.alerts[0]?.resolvedAt).toBe(h.now);
  });

  it("stays quiet when a user stop or shutdown task explains the stop", () => {
    for (const type of ["qmstop", "qmshutdown", "vzshutdown", "qmigrate"]) {
      const h = harness({ guests: [guest(106, "running")] });
      h.check();
      h.w.guests = [guest(106, "stopped")];
      h.w.tasks = [task({ type, id: "106", starttime: h.nowSec(), endtime: h.nowSec() + 30, status: "OK" })];
      expect(h.check(), type).toEqual([]);
    }
  });

  it("counts a still-running stop task and a bulk backup without an id", () => {
    const h = harness({ guests: [guest(106, "running"), guest(107, "running")] });
    h.check();
    h.w.guests = [guest(106, "stopped"), guest(107, "stopped")];
    h.w.tasks = [task({ type: "qmshutdown", id: "106", starttime: h.nowSec() }), task({ type: "vzdump", id: "", starttime: h.nowSec() })];
    expect(h.check()).toEqual([]);
  });

  it("ignores old stop tasks, guests that were never seen running, and vanished guests", () => {
    const h = harness({ guests: [guest(106, "running"), guest(108, "stopped")] });
    h.w.tasks = [task({ type: "qmstop", id: "106", starttime: h.nowSec() - 3600, endtime: h.nowSec() - 3590, status: "OK" })];
    h.check();
    h.w.guests = [guest(106, "stopped"), guest(108, "stopped")];
    expect(h.check()).toHaveLength(1); // the hour-old stop does not explain this one
    h.w.guests = [guest(108, "stopped")]; // 106 destroyed
    h.check();
    h.check();
    expect(h.open()).toHaveLength(0);
  });

  it("takes a new baseline after an outage instead of reporting every guest", () => {
    const h = harness({ guests: [guest(106, "running")] });
    h.check();
    h.w.down = true;
    h.check();
    h.w.down = false;
    h.w.guests = [guest(106, "stopped")];
    expect(h.check()).toEqual([]);
  });

  it("does not compare when the task list could not be read", () => {
    const h = harness({ guests: [guest(106, "running")] });
    h.check();
    h.w.guests = [guest(106, "stopped")];
    h.w.tasks = null;
    expect(h.check()).toEqual([]);
    h.w.tasks = [task({ type: "qmstop", id: "106", starttime: h.nowSec() - 30, endtime: h.nowSec(), status: "OK" })];
    expect(h.check()).toEqual([]);
  });
});

describe("failed tasks", () => {
  it("folds repeated failures of the same job into one alert with a count and one push", () => {
    const h = harness({ guests: [guest(103, "stopped", "qemu", "docker")] });
    h.check(); // baseline
    const failAt = (i: number) =>
      task({ type: "qmstart", id: "103", starttime: h.nowSec() + i, endtime: h.nowSec() + i + 1, status: "KVM virtualisation configured, but not available." });
    h.w.tasks = [failAt(10)];
    const first = h.check();
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ kind: "open", title: "Task failed: qmstart docker (VM 103)" });
    for (let i = 0; i < 5; i++) {
      h.w.tasks = [...h.w.tasks!, failAt(20 + i)];
      expect(h.check()).toEqual([]); // repeats are not pushed again
    }
    const open = h.open().filter((a) => a.rule === "taskFailed");
    expect(open).toHaveLength(1);
    expect(open[0]?.title).toBe("Task failed: qmstart docker (VM 103) (6×)");
    expect(open[0]?.body).toMatch(/^Failed 6 times on pve\. Last: KVM/);
  });

  it("follows a job that fails, works and fails twice again within one check", () => {
    const h = harness({ guests: [guest(103, "stopped", "qemu", "docker")] });
    h.check(); // baseline
    const ended = (i: number, status: string) => task({ type: "qmstart", id: "103", starttime: h.nowSec() + i, endtime: h.nowSec() + i + 1, status });
    h.w.tasks = [ended(10, "first"), ended(20, "OK"), ended(30, "second"), ended(40, "third")];
    expect(h.check().map((n) => n.kind)).toEqual(["open", "open"]);
    const [second, first] = h.state.alerts;
    expect(h.state.alerts).toHaveLength(2);
    expect(first).toMatchObject({ resolvedAt: h.now, task: { count: 1 } });
    expect(second).toMatchObject({ resolvedAt: null, id: `${first!.id}.1`, task: { count: 2 } });
  });

  it("ignores failures from before the first check, then alerts once per new failure", () => {
    const h = harness({ guests: [guest(106, "running")] });
    h.w.tasks = [task({ type: "vzdump", id: "106", starttime: h.nowSec() - 600, endtime: h.nowSec() - 500, status: "ERROR: old" })];
    expect(h.check()).toEqual([]);

    const fail = task({ type: "vzdump", id: "106", starttime: h.nowSec(), endtime: h.nowSec() + 30, status: "ERROR: job failed with err -5" });
    h.w.tasks = [fail, ...h.w.tasks];
    const n = h.check();
    expect(n).toHaveLength(1);
    expect(n[0]).toMatchObject({ kind: "open", severity: "critical", title: "Backup failed: g106 (VM 106)" });
    expect(n[0]?.url).toBe(`/tasks/${encodeURIComponent(fail.upid)}`);
    expect(h.check()).toEqual([]);
  });

  it("skips console sessions and warnings, and honours backupsOnly", () => {
    const h = harness({}, { ...DEFAULT_SETTINGS, taskFailed: { enabled: true, backupsOnly: true } });
    h.check();
    const t = h.nowSec() + 10;
    h.w.tasks = [
      task({ type: "vncshell", id: "", starttime: t, endtime: t, status: "command failed: exit code 1" }),
      task({ type: "vzstart", id: "9000", starttime: t, endtime: t, status: "WARNINGS: 1" }),
      task({ type: "qmstart", id: "106", starttime: t, endtime: t, status: "start failed" }),
    ];
    expect(h.check()).toEqual([]);
  });

  it("resolves a failed backup when the next backup of that guest succeeds, else expires", () => {
    const h = harness();
    h.check();
    const t = h.nowSec();
    h.w.tasks = [task({ type: "vzdump", id: "106", starttime: t, endtime: t + 5, status: "ERROR" })];
    h.check();
    expect(h.open()).toHaveLength(1);
    h.w.tasks = [...h.w.tasks, task({ type: "vzdump", id: "106", starttime: t + 100, endtime: t + 200, status: "OK" })];
    h.check();
    expect(h.open()).toHaveLength(0);

    h.w.tasks = [task({ type: "qmstart", id: "107", starttime: t + 300, endtime: t + 301, status: "boom" })];
    expect(h.check()).toHaveLength(1);
    h.check(EVENT_TTL_MS);
    expect(h.open()).toHaveLength(0);
    expect(h.check()).toEqual([]); // the same task is not raised again after it expired
  });

  it("resolves by a success on the same node only, except for a guest, which may have moved", () => {
    const h = harness();
    h.check();
    const t = h.nowSec();
    const run = (node: string, at: number, status: string, type = "vzdump", id = ""): TaskInfo =>
      task({ type, id, node, upid: `UPID:${node}:${type}:${id}:${at}:`, starttime: t + at, endtime: t + at + 1, status });
    h.w.tasks = [run("pve1", 0, "job errors"), run("pve1", 1, "failed", "srvreload", "networking"), run("pve1", 2, "ERROR", "vzdump", "106")];
    h.check();
    expect(h.open()).toHaveLength(3);
    h.w.tasks = [run("pve2", 10, "OK"), run("pve2", 11, "OK", "srvreload", "networking"), run("pve2", 12, "OK", "vzdump", "106")];
    h.check();
    expect(h.open().map((a) => a.task?.node)).toEqual(["pve1", "pve1"]);
    h.w.tasks = [run("pve1", 20, "OK"), run("pve1", 21, "OK", "srvreload", "networking")];
    h.check();
    expect(h.open()).toEqual([]);
  });

  it("keeps one alert per node for a job that is not a guest's, muted by its id on every node", () => {
    const h = harness();
    h.check();
    const t = h.nowSec();
    const fail = (node: string) => task({ type: "srvreload", id: "networking", node, upid: `UPID:${node}:x:`, starttime: t, endtime: t + 1, status: "failed" });
    h.w.tasks = [fail("pve1"), fail("pve2")];
    h.check();
    expect(h.open()).toHaveLength(2);
    expect(h.open().map(muteSubject)).toEqual(["networking", "networking"]);
  });

  it("still resolves a failed job stored before alerts named their node", () => {
    const h = harness();
    h.check();
    const t = h.nowSec();
    h.w.tasks = [task({ type: "vzdump", id: "", starttime: t, endtime: t + 1, status: "job errors" })];
    h.check();
    delete h.state.alerts[0]!.task!.node;
    h.w.tasks = [task({ type: "vzdump", id: "", node: "other", starttime: t + 10, endtime: t + 11, status: "OK" })];
    h.check();
    expect(h.open()).toEqual([]);
  });

  it("keeps secrets-free, bounded text", () => {
    const h = harness();
    h.check();
    h.w.tasks = [task({ type: "qmstart", id: "1", starttime: h.nowSec(), endtime: h.nowSec() + 1, status: "x".repeat(1000) })];
    const [n] = h.check();
    expect(n?.body.length).toBeLessThanOrEqual(200);
    expect(Object.keys(n ?? {}).sort()).toEqual(["alertId", "body", "kind", "severity", "title", "url"]);
  });
});

describe("storage", () => {
  const st = (pct: number): StorageInfo => ({ node: "pve", storage: "local-lvm", status: "available", disk: pct, maxdisk: 100 });

  it("warns at 90, escalates once at 95, de-escalates quietly and clears with hysteresis", () => {
    const h = harness({ storages: [st(85)] });
    expect(h.check()).toEqual([]);
    h.w.storages = [st(91)];
    expect(h.check()).toMatchObject([{ kind: "open", severity: "warning", title: "Storage local-lvm at 91%", url: "/storage/local-lvm" }]);
    h.w.storages = [st(92)];
    expect(h.check()).toEqual([]); // only the title changes
    expect(h.open()[0]?.title).toBe("Storage local-lvm at 92%");
    h.w.storages = [st(96)];
    expect(h.check()).toMatchObject([{ kind: "escalate", severity: "critical" }]);
    h.w.storages = [st(92)];
    expect(h.check()).toEqual([]);
    expect(h.open()[0]?.severity).toBe("warning");
    h.w.storages = [st(89)]; // inside the hysteresis band
    h.check();
    h.check();
    h.check();
    expect(h.open()).toHaveLength(1);
    h.w.storages = [st(80)];
    h.check();
    expect(h.open()).toHaveLength(1); // one clear check is not enough
    h.check();
    expect(h.open()).toHaveLength(0);
    expect(h.sent).toHaveLength(2);
  });

  it("does not push escalate again when usage hovers around the critical level", () => {
    const h = harness({ storages: [st(96)] });
    expect(h.check()).toMatchObject([{ kind: "open", severity: "critical" }]);
    for (const p of [94, 96, 94, 95, 93.5]) {
      h.w.storages = [st(p)];
      expect(h.check(), String(p)).toEqual([]);
    }
    expect(h.open()[0]?.severity).toBe("critical");
    h.w.storages = [st(92)];
    h.check();
    expect(h.open()[0]?.severity).toBe("warning");
    h.w.storages = [st(96)];
    expect(h.check()).toMatchObject([{ kind: "escalate" }]);
  });

  it("does not flap open/closed on one noisy reading", () => {
    const h = harness({ storages: [st(91)] });
    h.check();
    h.w.storages = [st(50)];
    h.check();
    h.w.storages = [st(91)];
    expect(h.check()).toEqual([]);
    expect(h.state.alerts).toHaveLength(1);
  });

  it("treats a storage without numbers as unknown, and uses custom thresholds", () => {
    const h = harness({ storages: [st(91)] }, { ...DEFAULT_SETTINGS, storage: { enabled: true, warnPct: 80, critPct: 90 } });
    expect(h.check()).toMatchObject([{ severity: "critical" }]);
    h.w.storages = [{ node: "pve", storage: "local-lvm", status: "unknown" }];
    for (let i = 0; i < 5; i++) h.check();
    expect(h.open()).toHaveLength(1);
  });

  it("pushes a resolve when notifyResolved is on", () => {
    const h = harness({ storages: [st(91)] }, { ...DEFAULT_SETTINGS, notifyResolved: true });
    h.check();
    h.w.storages = [st(10)];
    h.check();
    expect(h.check()).toMatchObject([{ kind: "resolve", title: "Resolved: Storage local-lvm at 91%" }]);
  });
});

describe("SMART", () => {
  const disk = (over: Partial<DiskInfo> = {}): DiskInfo => ({ devpath: "/dev/sda", serial: "ZA1B", model: "DISK8T", health: "PASSED", counters: { reallocated: 1272, pending: 0 }, ...over });

  it("accepts an existing non-zero baseline, alerts when a counter rises, once", () => {
    const h = harness({ disks: [disk()] });
    expect(h.check()).toEqual([]);
    h.w.disks = [disk({ counters: { reallocated: 1280, pending: 0 } })];
    expect(h.check()).toMatchObject([{ kind: "open", severity: "warning", body: "DISK8T sda: reallocated sectors 1272 → 1280." }]);
    h.w.disks = [disk({ counters: { reallocated: 1290, pending: 2 } })];
    expect(h.check()).toEqual([]);
    expect(h.open()[0]?.body).toContain("pending sectors 0 → 2");
    expect(h.state.smart.ZA1B).toEqual({ reallocated: 1290, pending: 2 });
  });

  it("keeps the rising alert open a day past the latest rise", () => {
    const at = (reallocated: number) => [disk({ counters: { reallocated } })];
    const h = harness({ disks: at(0) });
    h.check();
    h.w.disks = at(1);
    h.check();
    h.w.disks = at(2);
    expect(h.check(EVENT_TTL_MS - 2 * MIN)).toEqual([]);
    h.check(EVENT_TTL_MS - 2 * MIN);
    expect(h.open()).toHaveLength(1);
    h.check(5 * MIN);
    expect(h.open()).toHaveLength(0);
  });

  it("alerts on bad health, never on UNKNOWN, and skips checks without disk data", () => {
    const usb = disk({ devpath: "/dev/sdc", serial: "USB", health: "UNKNOWN", counters: {} });
    const h = harness({ disks: [disk(), usb] });
    expect(h.check()).toEqual([]);
    h.w.disks = [disk({ health: "FAILED" }), usb];
    expect(h.check()).toMatchObject([{ severity: "critical", title: "Disk sda: SMART FAILED" }]);
    h.w.disks = null; // SMART is not read on every check
    h.check();
    h.check();
    expect(h.open()).toHaveLength(1);
    h.w.disks = [disk(), usb];
    h.check();
    h.check();
    expect(h.open()).toHaveLength(0);
  });
});

describe("temperature", () => {
  const r = (temp: number, extra: Partial<TempReading> = { high: 80, crit: 100 }): TempReading => ({ chip: "coretemp-isa-0000", label: "Package id 0", temp, ...extra });

  it("alerts at crit by default, at high when asked, and ignores bogus limits", () => {
    const h = harness({ temps: [r(85), r(70, { label: "x", crit: 0 }), r(70, { label: "y", crit: 65261 })] });
    expect(h.check()).toEqual([]);
    h.w.temps = [r(101)];
    expect(h.check()).toMatchObject([{ severity: "critical", title: "Package id 0 at 101 °C", url: "/node" }]);

    const hh = harness({ temps: [r(85)] }, { ...DEFAULT_SETTINGS, temperature: { enabled: true, threshold: "high" } });
    expect(hh.check()).toMatchObject([{ severity: "warning" }]);
    hh.w.temps = [r(100)];
    expect(hh.check()).toMatchObject([{ kind: "escalate", severity: "critical" }]);
  });

  it("keeps a critical temperature critical near the limit", () => {
    const h = harness({ temps: [r(101)] }, { ...DEFAULT_SETTINGS, temperature: { enabled: true, threshold: "high" } });
    expect(h.check()).toHaveLength(1);
    for (const t of [99, 100, 98, 101]) {
      h.w.temps = [r(t)];
      expect(h.check(), String(t)).toEqual([]);
    }
  });

  it("uses high when a sensor has no crit, holds near the limit and keeps alerts while sensors are unavailable", () => {
    const h = harness({ temps: [r(90, { high: 90 })] });
    expect(h.check()).toHaveLength(1);
    h.w.temps = [r(88, { high: 90 })];
    h.check();
    h.check();
    expect(h.open()).toHaveLength(1);
    h.w.temps = null;
    h.check();
    h.check();
    expect(h.open()).toHaveLength(1);
    h.w.temps = [r(60, { high: 90 })];
    h.check();
    h.check();
    expect(h.open()).toHaveLength(0);
  });
});

describe("Proxmox unreachable", () => {
  it("alerts after more than N failed checks, once, and always pushes the recovery", () => {
    const h = harness({ storages: [{ node: "pve", storage: "s", status: "available", disk: 99, maxdisk: 100 }] });
    h.check();
    expect(h.open()).toHaveLength(1);
    h.w.down = true;
    for (let i = 0; i < 3; i++) expect(h.check()).toEqual([]);
    expect(h.check()).toMatchObject([{ kind: "open", severity: "critical", title: "Proxmox is unreachable", url: "/" }]);
    for (let i = 0; i < 5; i++) expect(h.check()).toEqual([]);
    expect(h.open()).toHaveLength(2); // the storage alert is left alone while blind
    h.w.down = false;
    expect(h.check()).toMatchObject([{ kind: "resolve", title: "Resolved: Proxmox is unreachable" }]);
    expect(h.state.pveFailures).toBe(0);
  });

  it("does not alert for a short blip", () => {
    const h = harness();
    h.check();
    h.w.down = true;
    h.check();
    h.check();
    h.w.down = false;
    h.check();
    expect(h.sent).toEqual([]);
  });
});

describe("settings and housekeeping", () => {
  it("closes a rule's alerts silently when it is disabled and does not reopen them", () => {
    const h = harness({ storages: [{ node: "pve", storage: "s", status: "available", disk: 99, maxdisk: 100 }] });
    h.check();
    h.settings = { ...DEFAULT_SETTINGS, storage: { ...DEFAULT_SETTINGS.storage, enabled: false } };
    expect(h.check()).toEqual([]);
    expect(h.open()).toHaveLength(0);
    h.check();
    expect(h.state.alerts).toHaveLength(1);
  });

  it("forgets resolved alerts after a week and reports changes only when something changed", () => {
    const h = harness({ storages: [{ node: "pve", storage: "s", status: "available", disk: 99, maxdisk: 100 }] });
    h.check();
    h.w.storages = [];
    h.check();
    h.check();
    expect(h.state.alerts).toHaveLength(1);
    h.check(8 * 24 * 3600_000);
    expect(h.state.alerts).toHaveLength(0);
    const quiet = evaluate(h.state, { now: h.now + MIN, pve: { ok: true, guests: [], storages: [], tasks: [], disks: null }, temps: null }, DEFAULT_SETTINGS);
    expect(quiet.changed).toBe(false);
  });

  it("does not mutate the previous state and hides internal fields from the API", () => {
    const h = harness({ storages: [{ node: "pve", storage: "s", status: "available", disk: 99, maxdisk: 100 }] });
    h.check();
    const before = structuredClone(h.state);
    evaluate(h.state, { now: h.now + MIN, pve: { ok: false, error: "x" }, temps: null }, DEFAULT_SETTINGS);
    expect(h.state).toEqual(before);
    expect(Object.keys(publicAlert(h.state.alerts[0]!)).sort()).toEqual([
      "ackedAt",
      "body",
      "closedBy",
      "event",
      "firstSeen",
      "id",
      "mutable",
      "resolvedAt",
      "rule",
      "severity",
      "snoozedUntil",
      "subjectLabel",
      "title",
      "url",
    ]);
  });
});

describe("reboot required", () => {
  it("opens once while a reboot is pending, clears after the reboot and ignores unknown", () => {
    const h = harness();
    const snap = (reboot: { required: boolean; kernelPending?: boolean; runningKernel?: string; newestKernel?: string } | null) => {
      const r = evaluate(h.state, { now: h.now, pve: { ok: true, guests: [], storages: [], tasks: [], disks: null }, temps: null, reboot }, DEFAULT_SETTINGS);
      return r;
    };
    let r = snap({ required: true, kernelPending: true, runningKernel: "7.0.1-1-pve", newestKernel: "7.0.2-1-pve" });
    expect(r.notifications).toMatchObject([{ kind: "open", severity: "warning", title: "Reboot required", url: "/node?tab=updates" }]);
    expect(r.notifications[0]?.body).toBe("Kernel 7.0.2-1-pve is installed but 7.0.1-1-pve is running.");
    let state = r.state;
    for (const reboot of [{ required: true }, null, null]) {
      r = evaluate(state, { now: h.now, pve: { ok: true, guests: [], storages: [], tasks: [], disks: null }, temps: null, reboot }, DEFAULT_SETTINGS);
      expect(r.notifications).toEqual([]);
      state = r.state;
    }
    expect(state.alerts.filter((a) => a.resolvedAt === null)).toHaveLength(1);
    for (let i = 0; i < CLEAR_CHECKS; i++)
      state = evaluate(state, { now: h.now, pve: { ok: true, guests: [], storages: [], tasks: [], disks: null }, temps: null, reboot: { required: false } }, DEFAULT_SETTINGS).state;
    expect(state.alerts.filter((a) => a.resolvedAt === null)).toHaveLength(0);
  });
});

const HOUR = 3600_000;
const store = (pct: number, storage = "local-lvm", node = "proxmox"): StorageInfo => ({ node, storage, status: "available", disk: pct, maxdisk: 100 });
const mute = (over: Partial<Mute> & Pick<Mute, "rule" | "subject">): Mute => ({ host: HOST, label: over.subject, createdAt: T0, ...over });
const withMutes = (...muted: Mute[]): AlertSettings => ({ ...DEFAULT_SETTINGS, muted });

describe("acknowledge", () => {
  it("keeps the alert open but uncounted and silent, until it escalates to critical", () => {
    const h = harness({ storages: [store(91)] });
    expect(h.check()).toMatchObject([{ kind: "open", severity: "warning" }]);
    const a = h.act(h.open()[0], { type: "ack" });
    expect(a).toMatchObject({ ackedAt: h.now, ackedSeverity: "warning", resolvedAt: null });
    expect(h.counting()).toEqual([]);
    h.w.storages = [store(92)];
    expect(h.check()).toEqual([]); // the text changes, no push
    expect(h.open()[0]?.title).toBe("Storage local-lvm at 92%");
    expect(h.counting()).toEqual([]);

    h.w.storages = [store(96)];
    expect(h.check()).toMatchObject([{ kind: "escalate", severity: "critical" }]);
    expect(h.open()[0]).toMatchObject({ ackedAt: null, severity: "critical" });
    expect(h.counting()).toHaveLength(1);
  });

  it("stays silent when acknowledged at critical, even across a dip to warning and back", () => {
    const h = harness({ storages: [store(97)] });
    h.check();
    h.act(h.open()[0], { type: "ack" });
    h.w.storages = [store(91)];
    expect(h.check()).toEqual([]);
    expect(h.open()[0]?.severity).toBe("warning");
    h.w.storages = [store(97)];
    expect(h.check()).toEqual([]);
    expect(h.open()[0]?.ackedAt).not.toBeNull();
  });

  it("resolves without a push even with notifyResolved, and comes back as a fresh alert", () => {
    const h = harness({ storages: [store(91)] }, { ...DEFAULT_SETTINGS, notifyResolved: true });
    h.check();
    const first = h.act(h.open()[0], { type: "ack" });
    h.w.storages = [store(50)];
    for (let i = 0; i < CLEAR_CHECKS; i++) expect(h.check()).toEqual([]);
    expect(h.open()).toEqual([]);
    h.w.storages = [store(91)];
    expect(h.check()).toMatchObject([{ kind: "open" }]);
    expect(h.open()[0]).toMatchObject({ ackedAt: null, snoozedUntil: null });
    expect(h.open()[0]?.id).not.toBe(first.id);
    expect(h.counting()).toHaveLength(1);
  });

  it("can be undone, and a failed task folded into an acknowledged alert stays silent", () => {
    const h = harness({ tasks: [] });
    h.check();
    const t0 = h.nowSec();
    const fail = (n: number) => task({ type: "qmstart", id: "106", starttime: t0, endtime: t0 + n, status: "start failed: BIOS" });
    h.w.tasks = [fail(1)];
    expect(h.check()).toHaveLength(1);
    h.act(h.open()[0], { type: "ack" });
    h.w.tasks = [fail(1), fail(5)];
    expect(h.check()).toEqual([]);
    expect(h.open()[0]?.title).toMatch(/\(2×\)$/);
    h.act(h.open()[0], { type: "unack" });
    expect(h.counting()).toHaveLength(1);
  });
});

describe("snooze", () => {
  it("is silent and uncounted for its time, then counts again and pushes once", () => {
    const h = harness({ storages: [store(91)] });
    h.check();
    const a = h.act(h.open()[0], { type: "snooze", duration: "1h" });
    expect(a.snoozedUntil).toBe(h.now + HOUR);
    expect(h.counting()).toEqual([]);
    h.w.storages = [store(96)];
    for (let i = 0; i < 58; i++) expect(h.check()).toEqual([]); // escalation too: silent until the time passes
    expect(h.open()[0]?.severity).toBe("critical");
    expect(h.counting()).toEqual([]);
    expect(h.check()).toEqual([]); // 59 min
    const n = h.check(); // 60 min
    expect(n).toEqual([expect.objectContaining({ kind: "remind", title: "Still: Storage local-lvm at 96%", severity: "critical" })]);
    expect(h.open()[0]?.snoozedUntil).toBeNull();
    expect(h.counting()).toHaveLength(1);
    expect(h.check()).toEqual([]);
  });

  it("counts again as soon as the time passes, before the next check", () => {
    const h = harness({ storages: [store(91)] });
    h.check();
    const a = h.act(h.open()[0], { type: "snooze", duration: "8h" });
    expect(needsAttention(a, h.now + 8 * HOUR - 1)).toBe(false);
    expect(needsAttention(a, h.now + 8 * HOUR)).toBe(true);
  });

  it("does not remind when the condition is clearing as the snooze ends", () => {
    const h = harness({ storages: [store(91)] }, { ...DEFAULT_SETTINGS, notifyResolved: true });
    h.check();
    h.act(h.open()[0], { type: "snooze", duration: "1h" });
    h.check(HOUR - 1);
    h.w.storages = [store(50)];
    expect(h.check(1)).toEqual([]); // first clear check at the snooze's end
    expect(h.open()[0]?.snoozedUntil).not.toBeNull();
    expect(h.check()).toEqual([]); // resolved: no "Still", and a snoozed alert resolves silently
    expect(h.open()).toEqual([]);
  });

  it("wakes while Proxmox is unreachable too, and supports the long durations", () => {
    const h = harness({ reboot: { required: true } });
    h.check();
    h.act(h.open()[0], { type: "snooze", duration: "1w" });
    h.check(7 * 24 * HOUR - MIN);
    h.w.down = true;
    expect(h.check()).toEqual([expect.objectContaining({ kind: "remind", title: "Still: Reboot required" })]);
    h.act(h.open().find((a) => a.rule === "rebootRequired"), { type: "snooze", duration: "1d" });
    expect(h.open()[0]?.snoozedUntil).toBe(h.now + 24 * HOUR);
  });

  it("replaces an acknowledgement and is replaced by one", () => {
    const h = harness({ storages: [store(91)] });
    h.check();
    h.act(h.open()[0], { type: "ack" });
    expect(h.act(h.open()[0], { type: "snooze", duration: "1h" })).toMatchObject({ ackedAt: null });
    expect(h.act(h.open()[0], { type: "ack" })).toMatchObject({ snoozedUntil: null });
    h.act(h.open()[0], { type: "snooze", duration: "1h" });
    expect(h.act(h.open()[0], { type: "unsnooze" })).toMatchObject({ snoozedUntil: null, ackedAt: null });
    expect(h.counting()).toHaveLength(1);
  });
});

describe("dismiss", () => {
  it("closes a failed-task alert now, silently; the next failure is a new alert", () => {
    const h = harness({ tasks: [] }, { ...DEFAULT_SETTINGS, notifyResolved: true });
    h.check();
    const t0 = h.nowSec();
    const fail = (n: number) => task({ type: "qmstart", id: "106", starttime: t0, endtime: t0 + n, status: "start failed" });
    h.w.tasks = [fail(1)];
    h.check();
    const a = h.act(h.open()[0], { type: "dismiss" });
    expect(a).toMatchObject({ resolvedAt: h.now, closedBy: "dismissed" });
    expect(publicAlert(a).closedBy).toBe("dismissed");
    expect(h.check()).toEqual([]);
    h.w.tasks = [fail(1), fail(70)];
    const n = h.check();
    expect(n).toMatchObject([{ kind: "open", title: "Task failed: qmstart 106" }]); // count starts over
    expect(h.open()[0]?.task?.count).toBe(1);
  });

  it("refuses conditions, resolved and unknown alerts", () => {
    const h = harness({ storages: [store(91)] });
    h.check();
    const id = h.open()[0]!.id;
    expect(applyAction(h.state, id, { type: "dismiss" }, h.now)).toMatchObject({ status: 409 });
    expect(applyAction(h.state, "nope", { type: "ack" }, h.now)).toMatchObject({ status: 404 });
    h.w.storages = [store(10)];
    h.check();
    h.check();
    expect(applyAction(h.state, id, { type: "ack" }, h.now)).toMatchObject({ status: 409 });
  });
});

describe("mute", () => {
  it("derives the subject from the key, and refuses unreachable and bulk tasks", () => {
    expect(muteSubject({ rule: "guestStopped", key: "guest:qemu/106" })).toBe("qemu/106");
    expect(muteSubject({ rule: "taskFailed", key: "task:qmstart:106" })).toBe("106");
    expect(muteSubject({ rule: "taskFailed", key: "task:UPID:pve:00001:vzdump::root@pam:" })).toBeNull();
    expect(muteSubject({ rule: "storage", key: "storage:proxmox/local-lvm" })).toBe("proxmox/local-lvm");
    expect(muteSubject({ rule: "smart", key: "smartinc:S3Z" })).toBe("S3Z");
    expect(muteSubject({ rule: "smart", key: "smart:S3Z" })).toBe("S3Z");
    expect(muteSubject({ rule: "temperature", key: "temp:coretemp-isa-0000/Core 0" })).toBe("coretemp-isa-0000/Core 0");
    expect(muteSubject({ rule: "rebootRequired", key: "reboot" })).toBe("reboot");
    expect(muteSubject({ rule: "unreachable", key: "unreachable" })).toBeNull();
  });

  it("never raises or pushes a muted guest, for stops and for any of its failed tasks", () => {
    const settings = withMutes(mute({ rule: "guestStopped", subject: "qemu/106" }), mute({ rule: "taskFailed", subject: "106" }));
    const h = harness({ guests: [guest(106, "running"), guest(107, "running")] }, settings);
    h.check();
    h.w.guests = [guest(106, "stopped"), guest(107, "stopped")];
    h.w.tasks = [
      task({ type: "qmstart", id: "106", starttime: h.nowSec(), endtime: h.nowSec() + 1, status: "start failed" }),
      task({ type: "vzdump", id: "106", starttime: h.nowSec(), endtime: h.nowSec() + 2, status: "backup failed" }),
    ];
    const n = h.check();
    expect(n.map((x) => x.title)).toEqual(["g107 stopped unexpectedly"]);
    expect(h.open().map((a) => a.key)).toEqual(["guest:qemu/107"]);
  });

  it("closes an open alert of the subject silently, and keeps baselines moving so unmuting replays nothing", () => {
    const h = harness({ tasks: [], storages: [store(93), store(95, "tank")] }, { ...DEFAULT_SETTINGS, notifyResolved: true });
    h.check();
    expect(h.open()).toHaveLength(2);
    h.settings = withMutes(mute({ rule: "storage", subject: "proxmox/local-lvm" }), mute({ rule: "taskFailed", subject: "106" }));
    h.settings.notifyResolved = true;
    expect(h.check()).toEqual([]);
    const closed = h.state.alerts.find((a) => a.key === "storage:proxmox/local-lvm");
    expect(closed).toMatchObject({ resolvedAt: h.now, closedBy: "muted" });
    expect(h.open().map((a) => a.key)).toEqual(["storage:proxmox/tank"]);
    h.w.tasks = [task({ type: "qmstart", id: "106", starttime: h.nowSec(), endtime: h.nowSec() + 1, status: "start failed" })];
    expect(h.check()).toEqual([]);
    const cursor = h.state.taskCursor;
    expect(cursor).toBe(h.nowSec() - 59);

    h.settings = DEFAULT_SETTINGS; // unmuted
    const n = h.check();
    expect(n.map((x) => x.title)).toEqual(["Storage local-lvm at 93%"]); // the condition is still there
    expect(h.open().some((a) => a.rule === "taskFailed")).toBe(false); // the old failure is not replayed
  });

  it("covers both SMART alerts of a disk and only applies on its own host", () => {
    const disk = (health: string, reallocated: number): DiskInfo => ({ devpath: "/dev/sda", serial: "S3Z", health, counters: { reallocated } });
    const settings = withMutes(mute({ rule: "smart", subject: "S3Z" }), mute({ host: "lab", rule: "storage", subject: "proxmox/local-lvm" }));
    const h = harness({ disks: [disk("PASSED", 0)], storages: [store(93)] }, settings);
    expect(h.check().map((x) => x.title)).toEqual(["Storage local-lvm at 93%"]); // the "lab" mute does not apply to "home"
    h.w.disks = [disk("FAILED", 5)];
    expect(h.check()).toEqual([]);
    expect(h.open().map((a) => a.key)).toEqual(["storage:proxmox/local-lvm"]);
    expect(h.state.smart.S3Z).toEqual({ reallocated: 5 }); // counters still tracked

    // The same mute applied by the route at once, for an alert that exists.
    const other = closeMuted(h.state, [mute({ rule: "storage", subject: "proxmox/local-lvm" })], "lab", h.now);
    expect(other.changed).toBe(false);
    const mine = closeMuted(h.state, [mute({ rule: "storage", subject: "proxmox/local-lvm" })], HOST, h.now);
    expect(mine.changed).toBe(true);
    expect(mine.state.alerts.filter((a) => a.resolvedAt === null)).toEqual([]);
    expect(h.open()).toHaveLength(1); // pure: the input is untouched
  });

  it("mutes reboot-required and temperature per host", () => {
    const settings = withMutes(mute({ rule: "rebootRequired", subject: "reboot" }), mute({ rule: "temperature", subject: "nvme-pci-0100/Composite" }));
    const h = harness({ reboot: { required: true }, temps: [{ chip: "nvme-pci-0100", label: "Composite", temp: 90, crit: 85 }] }, settings);
    expect(h.check()).toEqual([]);
    expect(h.open()).toEqual([]);
  });
});

describe("migration of stored alerts", () => {
  it("fills the new fields with defaults and keeps everything else", () => {
    const old = { id: "storage:proxmox/local-lvm@abc", key: "storage:proxmox/local-lvm", rule: "storage", severity: "warning", title: "t", body: "b", url: "/s", firstSeen: 1, resolvedAt: null, clearStreak: 1, future: { x: 1 } };
    expect(normalizeAlert(old)).toEqual({ ...old, ackedAt: null, snoozedUntil: null });
    expect(normalizeAlert({ ...old, ackedAt: 5 })).toMatchObject({ ackedAt: 5, ackedSeverity: "warning" });
    expect(normalizeAlert({ ...old, snoozedUntil: "soon", closedBy: "aliens" })).not.toHaveProperty("closedBy");
    expect(normalizeAlert({ ...old, snoozedUntil: "soon" })?.snoozedUntil).toBeNull();
    expect(normalizeAlert({ id: 1, key: "x" })).toBeNull();
    expect(normalizeAlert("nope")).toBeNull();
  });

  it("runs an old alert through the engine as if it were never acknowledged or snoozed", () => {
    const h = harness({ storages: [store(91)] });
    h.check();
    const legacy: EngineState = structuredClone(h.state);
    for (const a of legacy.alerts) {
      delete (a as Partial<Alert>).ackedAt;
      delete (a as Partial<Alert>).snoozedUntil;
    }
    expect(needsAttention(legacy.alerts[0]!, h.now)).toBe(true);
    h.w.storages = [store(96)];
    const r = evaluate(legacy, { now: h.now + MIN, pve: { ok: true, guests: [], storages: h.w.storages, tasks: [], disks: null }, temps: null }, DEFAULT_SETTINGS, HOST);
    expect(r.notifications).toMatchObject([{ kind: "escalate" }]);
  });
});

describe("muteLabel with a hostile title", () => {
  it("answers at once for a 100 kB title with a line break", () => {
    const alert = { rule: "taskFailed", key: "task:x:100", title: `Task failed: ${"a".repeat(100_000)}\nb` } as Alert;
    const cpu = cpuTimer();
    muteLabel(alert);
    expect(cpu()).toBeLessThan(500);
  });
});
