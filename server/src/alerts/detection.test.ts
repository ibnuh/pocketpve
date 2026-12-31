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

describe("disks without a serial number", () => {
  it("keeps each one's SMART counters apart", () => {
    const h = harness();
    const disk = (devpath: string, reallocated: number): DiskInfo => ({ devpath, serial: "unknown", health: "PASSED", counters: { reallocated } });
    const disks = [disk("/dev/sda", 0), disk("/dev/sdb", 8)];
    for (let i = 0; i < 3; i++) expect(h.check({ disks })).toEqual([]);
  });
});
