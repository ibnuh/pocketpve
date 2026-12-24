import { describe, expect, it } from "vitest";
import { affinityRefusal, movedGuests } from "./haguard.ts";
import { PveError } from "./pve.ts";

const rule = (resources: string, over: object = {}) => ({ rule: "r1", type: "resource-affinity", affinity: "positive", resources, ...over });
const judge = async (rules: unknown, method: string, path: string, params: Record<string, string> = {}) => {
  const read: string[] = [];
  const pve = {
    request: async (_m: string, p: string) => {
      read.push(p);
      if (rules instanceof Error) throw rules;
      return { status: 200, data: rules };
    },
  };
  return { refusal: await affinityRefusal(pve, (id) => id !== 103, method, path.split("/"), params, "PROTECTED_VMIDS"), read };
};

const MOVES: [string, string, Record<string, string>?][] = [
  ["POST", "nodes/pve/qemu/104/migrate", { target: "b" }],
  ["POST", "nodes/pve/lxc/104/migrate", { target: "b" }],
  ["POST", "nodes/pve/migrateall", { vms: "99,104", target: "b" }],
  ["POST", "cluster/bulk-action/guest/migrate", { vms: "104", "target-node": "b" }],
  ["POST", "cluster/ha/resources/vm:104/migrate", { node: "b" }],
  ["POST", "cluster/ha/resources/104/relocate", { node: "b" }],
  ["POST", "cluster/ha/rules", { type: "node-affinity", resources: "vm:104", nodes: "b" }],
];

describe("affinityRefusal", () => {
  it("refuses a move that takes a protected guest along", async () => {
    for (const [method, path, params] of MOVES) {
      expect((await judge([rule("ct:103,vm:104")], method, path, params)).refusal, path).toMatch(/guest 103.*PROTECTED_VMIDS/);
      expect((await judge([rule("vm:104,vm:105")], method, path, params)).refusal, path).toBeNull();
    }
  });

  it("follows rules that share a guest", async () => {
    const chain = [rule("vm:103,vm:106"), rule("vm:105,vm:106"), rule("vm:104,vm:105")];
    expect((await judge(chain, "POST", "nodes/pve/qemu/104/migrate")).refusal).toMatch(/guest 103/);
  });

  it("judges a rule change by the guests the rule holds, too", async () => {
    const rules = [rule("vm:103,vm:104"), { rule: "home", type: "node-affinity", resources: "vm:104", nodes: "a" }];
    for (const method of ["PUT", "DELETE"]) expect((await judge(rules, method, "cluster/ha/rules/home", { nodes: "b" })).refusal).toMatch(/guest 103/);
    expect((await judge(rules.slice(1), "PUT", "cluster/ha/rules/home", { nodes: "b" })).refusal).toBeNull();
  });

  it("ignores rules that keep guests apart, place them, or are off", async () => {
    for (const over of [{ affinity: "negative" }, { type: "node-affinity", affinity: undefined }, { disable: 1 }])
      expect((await judge([rule("vm:103,vm:104", over)], "POST", "nodes/pve/qemu/104/migrate")).refusal).toBeNull();
  });

  it("fails closed when the rules cannot be read, but works on Proxmox VE 8, which has none", async () => {
    for (const bad of [new PveError(403, "no"), new PveError(502, "down"), null, ["x"], [rule(undefined as unknown as string)]])
      expect((await judge(bad, "POST", "nodes/pve/qemu/104/migrate")).refusal).toMatch(/could not read/);
    expect((await judge(new PveError(501, "not implemented"), "POST", "nodes/pve/qemu/104/migrate")).refusal).toBeNull();
  });

  it("reads nothing for other requests", async () => {
    for (const [method, path] of [["GET", "cluster/ha/rules/r1"], ["POST", "nodes/pve/qemu/104/status/start"], ["GET", "nodes/pve/qemu/104/migrate"], ["PUT", "cluster/ha/resources/vm:104"]] as const)
      expect(await judge(new Error("down"), method, path)).toEqual({ refusal: null, read: [] });
    expect(movedGuests("POST", ["nodes", "pve", "qemu", "104", "clone"], {})).toEqual([]);
  });
});
