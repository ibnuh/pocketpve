import { afterEach, describe, expect, it } from "vitest";
import { forgetPowerTasks, notePowerTask, withPowerTasks } from "./power-state.ts";
import type { ClusterResource } from "./pve-types.ts";

const guest = (vmid: number, status: string) => ({ id: `lxc/${vmid}`, type: "lxc", vmid, node: "pve", status, uptime: 90, cpu: 0.2, mem: 5 }) as ClusterResource;
const node = { id: "node/pve", type: "node", node: "pve", status: "online" } as ClusterResource;
const states = (rows: ClusterResource[]) => rows.map((r) => r.status);

afterEach(forgetPowerTasks);

describe("the state a power task left a guest in", () => {
  it("stands until the poll catches up, and no longer than 15 s", () => {
    const old = [node, guest(104, "stopped"), guest(105, "running")];
    expect(notePowerTask("vzstart", "104", 1000)).toBe(true);
    expect(notePowerTask("vzshutdown", "105", 1000)).toBe(true);
    expect(states(withPowerTasks(old, 2000))).toEqual(["online", "running", "stopped"]);
    expect(withPowerTasks(old, 2000)[2]).toMatchObject({ uptime: 0, cpu: 0, mem: 0 });
    // Caught up: the poll's own row, untouched.
    const now = [node, guest(104, "running"), guest(105, "stopped")];
    expect(withPowerTasks(now, 3000)).toEqual(now);
    expect(states(withPowerTasks(old, 16_000))).toEqual(["online", "stopped", "running"]);
  });

  it("comes from power tasks only, and the last one counts", () => {
    for (const [type, id] of [["vzdump", "104"], ["vzreboot", "104"], ["startall", ""], ["vzstart", ""]] as const) expect(notePowerTask(type, id)).toBe(false);
    const rows = [guest(104, "stopped")];
    expect(withPowerTasks(rows)).toBe(rows);
    notePowerTask("vzstart", "104");
    notePowerTask("vzstop", "104");
    expect(states(withPowerTasks([guest(104, "running")]))).toEqual(["stopped"]);
  });

  it("is dropped with the followed tasks", () => {
    notePowerTask("vzstart", "104");
    forgetPowerTasks();
    expect(states(withPowerTasks([guest(104, "stopped")]))).toEqual(["stopped"]);
  });
});
