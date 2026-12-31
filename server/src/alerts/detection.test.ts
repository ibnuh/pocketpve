import { describe, expect, it } from "vitest";
import { evaluate } from "./engine.ts";
import { DEFAULT_SETTINGS, emptyState } from "./types.ts";
import type { DiskInfo, EngineState, Mute, Notification, Snapshot, StorageInfo, TaskInfo } from "./types.ts";

const T0 = Date.UTC(2026, 10, 20, 8, 0, 0);
const S0 = T0 / 1000;

type Seen = { storages?: StorageInfo[]; tasks?: TaskInfo[]; disks?: DiskInfo[] };

function harness(settings = DEFAULT_SETTINGS) {
  let state: EngineState = emptyState();
  let now = T0;
  return {
    get state() {
      return state;
    },
    set state(s: EngineState) {
      state = s;
    },
    settings,
    check({ storages = [], tasks = [], disks }: Seen): Notification[] {
      now += 60_000;
      const snap: Snapshot = { now, pve: { ok: true, guests: [], storages, tasks, disks: disks ?? null }, temps: null };
      const r = evaluate(state, snap, this.settings, "home");
      state = r.state;
      return r.notifications;
    },
    open: () => state.alerts.filter((a) => a.resolvedAt === null),
  };
}

const failed = (node: string, id: string, endtime: number): TaskInfo => ({
  upid: `UPID:${node}:qmstart:${id}:${endtime}:`,
  type: "qmstart",
  id,
  node,
  starttime: endtime - 5,
  endtime,
  status: "command failed",
});

describe("tasks of a cluster", () => {
  it("alerts on a failure that shows up after a later task of another node", () => {
    const h = harness();
    h.check({});
    const a = failed("pve1", "101", S0 + 100);
    expect(h.check({ tasks: [a] })).toHaveLength(1);
    // pve2's clock is behind, or its task list reached the cluster later.
    const b = failed("pve2", "102", S0 + 90);
    expect(h.check({ tasks: [a, b] }).map((n) => n.title)).toEqual(["Task failed: qmstart 102"]);
    expect(h.check({ tasks: [a, b] })).toEqual([]);
  });

  it("alerts on a second failure that ends in the same second", () => {
    const h = harness();
    h.check({});
    const a = failed("pve1", "101", S0 + 100);
    h.check({ tasks: [a] });
    expect(h.check({ tasks: [a, failed("pve1", "102", S0 + 100)] })).toHaveLength(1);
  });

  it("does not replay what the first check saw, or what a state from before this version had passed", () => {
    const old = [failed("pve1", "101", S0 - 100), failed("pve1", "102", S0 - 50)];
    const h = harness();
    expect(h.check({ tasks: old })).toEqual([]);
    expect(h.check({ tasks: old })).toEqual([]);
    h.state = { ...h.state, taskCursor: S0 - 50 };
    delete h.state.taskSeen;
    expect(h.check({ tasks: old })).toEqual([]);
    expect(h.check({ tasks: old })).toEqual([]);
  });

  it("forgets the tasks that are too old to matter", () => {
    const h = harness();
    h.check({ tasks: [failed("pve1", "101", S0)] });
    h.check({ tasks: [failed("pve1", "102", S0 + 3600)] });
    expect(Object.values(h.state.taskSeen ?? {})).toEqual([S0 + 3600]);
  });
});

const shared = (node: string, pct: number, status = "available"): StorageInfo => ({ node, storage: "nas", status, shared: true, disk: pct, maxdisk: 100 });

describe("a shared storage", () => {
  it("is one alert, not one per node", () => {
    const h = harness();
    expect(h.check({ storages: [shared("pve1", 92), shared("pve2", 92), shared("pve3", 92)] })).toHaveLength(1);
    expect(h.open().map((a) => a.key)).toEqual(["storage:pve1/nas"]);
  });

  it("keeps one alert when the node it is named after stops answering", () => {
    const h = harness();
    h.check({ storages: [shared("pve1", 92), shared("pve2", 92)] });
    for (let i = 0; i < 4; i++) h.check({ storages: [shared("pve1", 92, "unknown"), shared("pve2", 92)] });
    expect(h.open()).toHaveLength(1);
  });

  it("stays quiet once it is muted under any node", () => {
    const mute: Mute = { host: "home", rule: "storage", subject: "pve2/nas", label: "nas", createdAt: 0 };
    const h = harness({ ...DEFAULT_SETTINGS, muted: [mute] });
    expect(h.check({ storages: [shared("pve1", 92), shared("pve2", 92)] })).toEqual([]);
  });

  it("leaves storages of the same name that are not shared apart", () => {
    const h = harness();
    const local = (node: string): StorageInfo => ({ node, storage: "local", status: "available", disk: 92, maxdisk: 100 });
    expect(h.check({ storages: [local("pve1"), local("pve2")] })).toHaveLength(2);
  });
});

describe("disks without a serial number", () => {
  it("keeps each one's SMART counters apart", () => {
    const h = harness();
    const disk = (devpath: string, reallocated: number): DiskInfo => ({ devpath, serial: "unknown", health: "PASSED", counters: { reallocated } });
    const disks = [disk("/dev/sda", 0), disk("/dev/sdb", 8)];
    for (let i = 0; i < 3; i++) expect(h.check({ disks })).toEqual([]);
  });
});
