import { describe, expect, it } from "vitest";
import {
  backupRequests,
  backupStorages,
  headerState,
  listGuests,
  planBulk,
  selectable,
  sendInOrder,
  skipReason,
  toggleSelection,
  visibleSelection,
  type BulkAction,
} from "./bulk.ts";
import type { AuthedMe, GuestResource } from "./pve-types.ts";

const guest = (vmid: number, o: Partial<GuestResource> = {}): GuestResource => ({
  id: `lxc/${vmid}`,
  type: "lxc",
  vmid,
  node: "pve1",
  name: `g${vmid}`,
  status: "running",
  ...o,
});
const me = (o: Partial<AuthedMe> = {}) => ({ authenticated: true, readOnly: false, protectedVmids: [103], ...o }) as AuthedMe;
const ids = (list: { id: string }[]) => list.map((g) => g.id);
const reasons = (plan: ReturnType<typeof planBulk>) => Object.fromEntries(plan.skip.map((s) => [s.vmid, s.reason]));

const running = guest(100);
const stopped = guest(101, { status: "stopped" });
const guarded = guest(103);
const locked = guest(104, { lock: "backup" });
const template = guest(9000, { template: 1, status: "stopped" });
const all = [running, stopped, guarded, locked, template];
const plan = (action: BulkAction, user = me()) => planBulk(action, listGuests(all), all, user);

describe("planBulk", () => {
  it("starts only what is not running, and names why the rest are skipped", () => {
    const p = plan("start");
    expect(ids(p.act)).toEqual(["lxc/101"]);
    expect(reasons(p)).toEqual({ 100: "already running", 103: "protected", 104: "locked (backup)", 9000: "a template" });
  });

  it.each(["shutdown", "reboot", "stop"] as const)("%s only touches running guests", (action) => {
    const p = plan(action);
    expect(ids(p.act)).toEqual(["lxc/100"]);
    expect(reasons(p)).toEqual({ 101: "not running", 103: "protected", 104: "locked (backup)", 9000: "a template" });
  });

  it("backs up stopped and protected guests, not locked ones or templates", () => {
    const p = plan("backup");
    expect(ids(p.act)).toEqual(["lxc/100", "lxc/101", "lxc/103"]);
    expect(reasons(p)).toEqual({ 104: "locked (backup)", 9000: "a template" });
  });

  it.each(["start", "shutdown", "reboot", "stop", "backup"] as const)("%s does nothing on a read-only server", (action) => {
    const p = plan(action, me({ readOnly: true }));
    expect(p.act).toEqual([]);
    expect(new Set(p.skip.map((s) => s.reason))).toEqual(new Set(["read-only server"]));
  });

  it("does nothing without a session", () => {
    expect(planBulk("stop", listGuests(all), all, undefined).act).toEqual([]);
  });

  it("uses the live guest, so one that became ineligible moves to skipped", () => {
    const listed = listGuests([running]);
    const now = { ...running, status: "stopped" };
    expect(planBulk("stop", listed, [now], me()).skip).toMatchObject([{ id: running.id, reason: "not running" }]);
    const moved = { ...running, node: "pve2" };
    expect(planBulk("stop", listed, [moved], me()).act).toEqual([moved]);
  });

  it("skips a guest that vanished, was renamed, or is no longer on screen", () => {
    const listed = listGuests([running]);
    expect(planBulk("stop", listed, [], me()).skip[0]?.reason).toBe("no longer on this host");
    expect(planBulk("stop", listed, [{ ...running, name: "other" }], me()).skip[0]?.reason).toBe("renamed or replaced");
    expect(planBulk("stop", listed, [running], me(), { visible: new Set() }).skip[0]?.reason).toBe("no longer in the list");
  });

  it("never adds a guest that was not listed when the dialog was read", () => {
    const other = guest(105);
    const listed = listGuests([running, stopped]);
    const approved = new Set(ids(planBulk("stop", listed, [running, stopped, other], me()).act));
    // The stopped one starts meanwhile, and another guest exists: neither joins.
    const later = [running, { ...stopped, status: "running" }, other];
    const p = planBulk("stop", listed, later, me(), { approved });
    expect(ids(p.act)).toEqual([running.id]);
    expect(p.skip).toMatchObject([{ id: stopped.id, reason: "changed while this was open" }]);
  });

  it("follows the protected list of the selected host", () => {
    expect(skipReason("stop", guarded, me({ protectedVmids: [] }))).toBeUndefined();
  });
});

describe("backup", () => {
  const list = [guest(120, { node: "pve2" }), guest(103), guest(101, { status: "stopped" }), guest(110, { node: "pve2" })];

  it("sends one task per node with a vmid list, never pruning", () => {
    const requests = backupRequests(list, "nas", "stop", me({ protectedVmids: [] }));
    expect(requests.map((r) => [r.node, r.body.vmid])).toEqual([
      ["pve1", "101,103"],
      ["pve2", "110,120"],
    ]);
    for (const r of requests) {
      expect(r.body).toEqual({ vmid: r.body.vmid, storage: "nas", mode: "stop", compress: "zstd", "notes-template": "{{guestname}}", remove: 0 });
    }
  });

  it("locks every task to snapshot mode when one guest is protected", () => {
    const requests = backupRequests(list, "nas", "stop", me());
    expect(requests.map((r) => r.body.mode)).toEqual(["snapshot", "snapshot"]);
    expect(requests.every((r) => r.body.remove === 0 && !("prune-backups" in r.body))).toBe(true);
  });

  it("offers only storages that take backups on every node", () => {
    const pve1 = [
      { storage: "nas", content: "backup", avail: 50 },
      { storage: "local", content: "iso,backup", avail: 9 },
      { storage: "lvm", content: "images" },
      { storage: "off", content: "backup", active: 0 as const },
    ];
    const pve2 = [
      { storage: "nas", content: "backup", avail: 40 },
      { storage: "local", content: "iso" },
      { storage: "off", content: "backup" },
    ];
    expect(backupStorages([pve1]).map((s) => s.storage)).toEqual(["nas", "local"]);
    expect(backupStorages([pve1, pve2])).toEqual([{ storage: "nas", content: "backup", avail: 40 }]);
    expect(backupStorages([pve1, []])).toEqual([]);
    expect(backupStorages([])).toEqual([]);
  });
});

describe("selection", () => {
  const order = ["a", "b", "c", "d"];

  it("leaves templates out", () => {
    expect([running, template].filter(selectable)).toEqual([running]);
  });

  it("toggles one row, and a range with shift in either direction", () => {
    expect([...toggleSelection(new Set(), order, "b", true)]).toEqual(["b"]);
    expect([...toggleSelection(new Set(["b"]), order, "d", true, "b", true)]).toEqual(["b", "c", "d"]);
    expect([...toggleSelection(new Set(["d"]), order, "b", true, "d", true)].sort()).toEqual(["b", "c", "d"]);
    expect([...toggleSelection(new Set(order), order, "c", false, "a", true)]).toEqual(["d"]);
  });

  it("treats shift without a shown anchor as a plain click", () => {
    expect([...toggleSelection(new Set(), order, "c", true, "hidden", true)]).toEqual(["c"]);
    expect([...toggleSelection(new Set(), order, "c", true, undefined, true)]).toEqual(["c"]);
  });

  it("drops what the filter hides, and keeps the same set otherwise", () => {
    const selected = new Set(["a", "c"]);
    expect(visibleSelection(selected, order)).toBe(selected);
    expect([...visibleSelection(selected, ["c", "d"])]).toEqual(["c"]);
    expect(visibleSelection(selected, []).size).toBe(0);
  });

  it("gives the header checkbox its state", () => {
    expect(headerState(order, new Set())).toBe("none");
    expect(headerState(order, new Set(["a"]))).toBe("some");
    expect(headerState(order, new Set(order))).toBe("all");
    expect(headerState([], new Set())).toBe("none");
  });
});

describe("sendInOrder", () => {
  it("goes one at a time and carries on after a failure", async () => {
    const log: string[] = [];
    const result = await sendInOrder(
      [1, 2, 3],
      async (n) => {
        log.push(`start ${n}`);
        await Promise.resolve();
        log.push(`end ${n}`);
        return n !== 2;
      },
      () => true,
    );
    expect(log).toEqual(["start 1", "end 1", "start 2", "end 2", "start 3", "end 3"]);
    expect(result).toEqual({ failed: [2], unsent: [] });
  });

  it("sends nothing more once the host was switched", async () => {
    let host = "home";
    const sent: number[] = [];
    const result = await sendInOrder(
      [1, 2, 3],
      async (n) => {
        sent.push(n);
        host = "lab";
        return true;
      },
      () => host === "home",
    );
    expect(sent).toEqual([1]);
    expect(result.unsent).toEqual([2, 3]);
  });
});
