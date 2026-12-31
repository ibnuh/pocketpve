import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import {
  clusterStorages,
  copiedBytes,
  haSid,
  migrateBlockers,
  migrateParams,
  nodeChoices,
  nodeQuery,
  nodeRows,
  nodeSummaries,
  parseCephPools,
  parseCephStatus,
  parseHaGroups,
  parseHaResources,
  parseHaRules,
  clusterMembers, lrmTone,
  parseHaStatus,
  parseMigratePrecheck,
  pickNode,
  rulesFor,
  sidGuest,
  targetStorages,
} from "./cluster.ts";
import type { ClusterResource, NodeResource, StorageResource } from "./pve-types.ts";
import { qk } from "./queries.ts";

const GiB = 1024 ** 3;
const node = (name: string, status = "online", o: Record<string, unknown> = {}) => ({ id: `node/${name}`, type: "node", node: name, status, ...o }) as NodeResource;
const guest = (type: "qemu" | "lxc", vmid: number, nodeName: string, status = "running", o: Record<string, unknown> = {}) =>
  ({ id: `${type}/${vmid}`, type, vmid, node: nodeName, status, ...o }) as ClusterResource;
const storage = (name: string, nodeName: string, o: Partial<StorageResource> = {}) =>
  ({ id: `storage/${nodeName}/${name}`, type: "storage", storage: name, node: nodeName, status: "available", content: "images,rootdir", ...o }) as StorageResource;

describe("node selection", () => {
  const nodes = [node("pve3"), node("pve1"), node("pve2", "offline")];

  it("sorts the node rows and ignores everything else", () => {
    expect(nodeRows([guest("qemu", 100, "pve1"), ...nodes]).map((n) => n.node)).toEqual(["pve1", "pve2", "pve3"]);
    expect(nodeRows(undefined)).toEqual([]);
    expect(nodeRows([node("pve10"), node("pve9")]).map((n) => n.node)).toEqual(["pve9", "pve10"]);
  });

  it("uses the requested node when the cluster has it", () => {
    expect(pickNode("pve3", nodes, "pve1")).toBe("pve3");
    // an offline node can still be looked at (its page says it is offline)
    expect(pickNode("pve2", nodes, "pve1")).toBe("pve2");
  });

  it("falls back to the local node for an unknown or missing request", () => {
    expect(pickNode("gone", nodes, "pve1")).toBe("pve1");
    expect(pickNode(undefined, nodes, "pve1")).toBe("pve1");
    expect(pickNode("", nodes, "pve1")).toBe("pve1");
  });

  it("waits for the node list before following a link to another node", () => {
    expect(pickNode("pve3", [], "pve1")).toBeUndefined();
    expect(pickNode("pve1", [], "pve1")).toBe("pve1");
    expect(pickNode(undefined, [], "pve1")).toBe("pve1");
    expect(pickNode(undefined, [], undefined)).toBeUndefined();
  });

  it("without a known local node takes the first online node", () => {
    expect(pickNode(undefined, [node("a", "offline"), node("b")], undefined)).toBe("b");
    expect(pickNode(undefined, [node("a", "offline")], null)).toBe("a");
    expect(pickNode(undefined, [node("a"), node("b")], "not-in-cluster")).toBe("a");
  });

  it("only adds ?node= for a node that is not the local one", () => {
    expect(nodeQuery("pve1", "pve1")).toBe("");
    expect(nodeQuery("pve2", "pve1")).toBe("?node=pve2");
    expect(nodeQuery("pve2", "pve1", "&")).toBe("&node=pve2");
    expect(nodeQuery("pve2", undefined)).toBe("");
  });

  it("summarises every node from the resources poll", () => {
    const res = [
      node("pve1", "online", { cpu: 0.2, maxcpu: 8, mem: 4 * GiB, maxmem: 16 * GiB, uptime: 100 }),
      node("pve2", "offline"),
      guest("qemu", 100, "pve1"),
      guest("lxc", 101, "pve1", "stopped"),
      guest("qemu", 9000, "pve1", "stopped", { template: 1 }),
      guest("lxc", 200, "pve2", "running"),
    ];
    const [a, b] = nodeSummaries(res);
    expect(a).toMatchObject({ node: "pve1", online: true, cpu: 0.2, guests: { running: 1, total: 2 } });
    expect(b).toMatchObject({ node: "pve2", online: false, guests: { running: 1, total: 1 } });
  });

  it("keeps one row per shared storage, the local node's", () => {
    const list = [
      storage("local", "pve1", { shared: 0 }),
      storage("nas", "pve1", { shared: 1, disk: 1 }),
      storage("local", "pve2", { shared: 0 }),
      storage("nas", "pve2", { shared: 1, disk: 2 }),
      storage("ceph", "pve2", { shared: 1 }),
      storage("ceph", "pve3", { shared: 1 }),
    ];
    const out = clusterStorages(list, "pve2");
    expect(out.map((s) => `${s.storage}@${s.node}`)).toEqual(["local@pve1", "nas@pve2", "local@pve2", "ceph@pve2"]);
    expect(clusterStorages(list, undefined).map((s) => `${s.storage}@${s.node}`)).toEqual(["local@pve1", "nas@pve1", "local@pve2", "ceph@pve2"]);
  });
});

/** A PVE 9.2 answer of GET nodes/<n>/qemu/<vmid>/migrate for a running VM (names changed). */
const QEMU_RUNNING = {
  not_allowed_nodes: { pve3: { unavailable_storages: ["local-zfs"] } },
  "mapped-resources": [],
  "has-dbus-vmstate": 1,
  allowed_nodes: ["pve2"],
  running: 1,
  "mapped-resource-info": {},
  local_resources: [],
  local_disks: [
    { is_tpmstate: 0, is_unused: 0, drivename: "ide2", replicate: 1, is_attached: 1, volid: "local-zfs:vm-106-cloudinit", shared: 0, is_cloudinit: 1, is_vmstate: 0, cdrom: 1 },
    { is_cloudinit: 0, replicate: 1, is_unused: 0, drivename: "scsi0", is_tpmstate: 0, shared: 0, is_attached: 1, volid: "local-zfs:vm-106-disk-1", size: 32 * GiB, cdrom: 0, is_vmstate: 0 },
    { shared: 0, volid: "local-zfs:vm-106-disk-0", is_attached: 1, cdrom: 0, size: 4 * 1024 * 1024, is_vmstate: 0, replicate: 1, drivename: "efidisk0", is_unused: 0, is_tpmstate: 0, is_cloudinit: 0 },
  ],
};

describe("nodeChoices", () => {
  it("keeps just the name and status, sorted", () => {
    const res = [guest("qemu", 100, "pve1"), node("pve2", "offline", { cpu: 0.2 }), node("pve1", "online", { uptime: 10 })];
    expect(nodeChoices(res)).toEqual([
      { node: "pve1", status: "online" },
      { node: "pve2", status: "offline" },
    ]);
    expect(nodeChoices(undefined)).toEqual([]);
  });

  it("does not notify a node screen when only CPU/memory/uptime jitter", () => {
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
    const first = [node("pve1", "online", { cpu: 0.1, uptime: 100 }), node("pve2", "online", { cpu: 0.2, uptime: 200 })];
    client.setQueryData(qk.resources, first);
    const observer = new QueryObserver(client, {
      queryKey: qk.resources,
      queryFn: async () => first,
      select: nodeChoices,
    });
    observer.trackProp("data"); // what the picker/header read (the React adapter tracks this)
    const seen: unknown[] = [];
    const unsubscribe = observer.subscribe((result) => seen.push(result.data));
    const afterSubscribe = seen.length;

    client.setQueryData(qk.resources, [
      node("pve1", "online", { cpu: 0.9, mem: 4 * GiB, uptime: 105 }),
      node("pve2", "online", { cpu: 0.8, mem: 8 * GiB, uptime: 205 }),
    ]);
    expect(seen.length).toBe(afterSubscribe);

    // A node going offline is a real change: the picker and the page header must update.
    client.setQueryData(qk.resources, [node("pve1", "offline"), node("pve2", "online")]);
    expect(seen.length).toBe(afterSubscribe + 1);
    expect(observer.getCurrentResult().data?.[0]).toEqual({ node: "pve1", status: "offline" });
    unsubscribe();
  });
});

describe("migration precheck", () => {
  it("parses the PVE 9 VM answer", () => {
    const p = parseMigratePrecheck(QEMU_RUNNING);
    expect(p.allowed).toEqual(["pve2"]);
    expect(p.notAllowed).toEqual({ pve3: { storages: ["local-zfs"], ha: [] } });
    expect(p.localDisks).toHaveLength(3);
    expect(p.localDisks[0]).toMatchObject({ drive: "ide2", cdrom: true, cloudinit: true });
    expect(copiedBytes(p)).toBe(32 * GiB + 4 * 1024 * 1024);
  });

  it("parses the PVE 9 container answer (kebab-case keys)", () => {
    const p = parseMigratePrecheck({
      "not-allowed-nodes": { pve3: { "blocking-ha-resources": [{ sid: "ct:120", cause: "resource-affinity" }] } },
      running: 1,
      "allowed-nodes": ["pve2"],
      "dependent-ha-resources": ["ct:121"],
    });
    expect(p.allowed).toEqual(["pve2"]);
    expect(p.notAllowed.pve3?.ha).toEqual([{ sid: "ct:120", cause: "resource-affinity" }]);
    expect(p.dependentHa).toEqual(["ct:121"]);
    expect(p.localDisks).toEqual([]);
  });

  it("treats a missing allowed list as unknown, never as 'nowhere'", () => {
    const p = parseMigratePrecheck({ running: 1, local_disks: [], local_resources: [] });
    expect(p.allowed).toBeUndefined();
    expect(migrateBlockers("qemu", true, "pve2", p).blockers).toEqual([]);
    expect(parseMigratePrecheck(null)).toMatchObject({ allowed: undefined, localDisks: [] });
  });

  it("a clean target has no blockers and a note about the copied disks", () => {
    const r = migrateBlockers("qemu", true, "pve2", parseMigratePrecheck(QEMU_RUNNING));
    expect(r.blockers).toEqual([]);
    expect(r.notes.join(" ")).toMatch(/2 local disks are copied to the target node while the VM runs/);
  });

  it("blocks a target that lacks a storage, until a target storage is picked", () => {
    const p = parseMigratePrecheck(QEMU_RUNNING);
    expect(migrateBlockers("qemu", true, "pve3", p).blockers).toEqual(["pve3 does not have local-zfs. Pick a target storage."]);
    expect(migrateBlockers("qemu", true, "pve3", p, { targetStorage: "local-lvm" }).blockers).toEqual([]);
  });

  it("blocks host devices, local ISOs, non-live mapped devices and HA rules", () => {
    const p = parseMigratePrecheck({
      running: 1,
      allowed_nodes: ["pve2"],
      local_resources: ["hostpci0", "usb1"],
      local_disks: [{ volid: "local:iso/debian.iso", drivename: "ide2", cdrom: 1, is_cloudinit: 0 }],
      "mapped-resource-info": { hostpci1: { "live-migration": 0 }, usb0: { "live-migration": 1 } },
      not_allowed_nodes: { pve3: { "blocking-ha-resources": [{ sid: "vm:101", cause: "node-affinity" }] } },
    });
    const b = migrateBlockers("qemu", true, "pve3", p).blockers.join("\n");
    expect(b).toMatch(/host devices .*hostpci0, usb1/);
    expect(b).toMatch(/local ISO is inserted \(ide2\)/);
    expect(b).toMatch(/Mapped devices cannot move while the VM runs \(hostpci1\)/);
    expect(b).toMatch(/HA node affinity of vm:101 keeps it off pve3/);
    // mapped devices only matter while it runs; the ISO is never copied
    const off = migrateBlockers("qemu", false, "pve2", p);
    expect(off.blockers.join("\n")).not.toMatch(/Mapped/);
    expect(off.notes).toEqual([]);
  });

  it("refuses a node PVE did not allow even without a reason", () => {
    const p = parseMigratePrecheck({ running: 0, allowed_nodes: ["pve2"], not_allowed_nodes: {} });
    expect(migrateBlockers("qemu", false, "pve3", p).blockers).toEqual(["PVE does not allow migrating it to pve3."]);
  });

  it("fails closed on a not-allowed node whose reason it cannot read", () => {
    const p = parseMigratePrecheck({ running: 1, allowed_nodes: ["pve2"], not_allowed_nodes: { pve3: { "unavailable-resources": ["mapping1"] } } });
    expect(p.notAllowed.pve3).toEqual({ storages: [], ha: [] });
    expect(migrateBlockers("qemu", true, "pve3", p).blockers).toEqual(["PVE does not allow migrating it to pve3."]);
    expect(migrateBlockers("qemu", true, "pve3", p, { targetStorage: "local-lvm" }).blockers).toEqual(["PVE does not allow migrating it to pve3."]);
    // Missing storages alone are resolved by a target storage, even though the node is not in allowed_nodes.
    const q = parseMigratePrecheck({ running: 1, allowed_nodes: ["pve2"], not_allowed_nodes: { pve3: { unavailable_storages: ["local-zfs"] } } });
    expect(migrateBlockers("qemu", true, "pve3", q, { targetStorage: "local-lvm" }).blockers).toEqual([]);
  });

  it("without a precheck there is nothing to say", () => {
    expect(migrateBlockers("lxc", true, "pve2", undefined)).toEqual({ blockers: [], notes: [] });
  });
});

describe("migration request body", () => {
  it("migrates a running VM live, with its local disks", () => {
    expect(migrateParams("qemu", { target: "pve2", running: true, localDisks: true })).toEqual({ target: "pve2", online: 1, "with-local-disks": 1 });
    expect(migrateParams("qemu", { target: "pve2", running: true, targetStorage: "ceph" })).toEqual({ target: "pve2", online: 1, targetstorage: "ceph" });
  });

  it("migrates a stopped VM offline, with no live-only parameters", () => {
    expect(migrateParams("qemu", { target: "pve2", running: false, localDisks: true })).toEqual({ target: "pve2" });
  });

  it("restart-migrates a running container with a timeout and target-storage", () => {
    expect(migrateParams("lxc", { target: "pve2", running: true, timeout: 60, targetStorage: "local-lvm" })).toEqual({
      target: "pve2",
      restart: 1,
      timeout: 60,
      "target-storage": "local-lvm",
    });
    expect(migrateParams("lxc", { target: "pve2", running: true })).toMatchObject({ restart: 1, timeout: 180 });
    expect(migrateParams("lxc", { target: "pve2", running: false, timeout: 60 })).toEqual({ target: "pve2" });
  });

  it("offers only the target node's storages that hold this kind of disk", () => {
    const list = [
      storage("local-lvm", "pve2"),
      storage("local", "pve2", { content: "iso,vztmpl,backup" }),
      storage("ct-only", "pve2", { content: "rootdir" }),
      storage("gone", "pve2", { status: "unknown" }),
      storage("local-lvm", "pve1"),
    ];
    expect(targetStorages(list, "pve2", "qemu").map((s) => s.storage)).toEqual(["local-lvm"]);
    expect(targetStorages(list, "pve2", "lxc").map((s) => s.storage)).toEqual(["ct-only", "local-lvm"]);
  });
});

describe("cluster members", () => {
  const nodes = [{ node: "pve1", status: "online" }, { node: "pve2", status: "offline" }] as NodeResource[];
  it("come from the resources poll while cluster/status has no answer", () => {
    expect(clusterMembers(undefined, nodes)).toEqual([
      { id: "node/pve1", name: "pve1", online: true },
      { id: "node/pve2", name: "pve2", online: false },
    ]);
  });
  it("are cluster/status's node rows once it has", () => {
    const status = [{ type: "cluster", name: "lab" }, { type: "node", name: "pve2", ip: "192.0.2.2" }, { type: "node", name: "pve1", ip: "192.0.2.1" }];
    expect(clusterMembers(status, nodes).map((m) => m.ip)).toEqual(["192.0.2.1", "192.0.2.2"]);
  });
});

describe("HA", () => {
  it("tones an LRM by its state", () => {
    expect(["active", "idle", "maintenance mode", "lost_agent_lock", "old timestamp - dead?", "unable to read lrm status"].map(lrmTone)).toEqual(["ok", "off", "warn", "err", "err", "warn"]);
  });

  it("parses the status: quorum, manager, LRMs, services and PVE 9 fencing", () => {
    // The wording of pve-ha-manager's PVE/API2/HA/Status.pm: "<node> (<state>, ..., <date>)".
    const when = "Fri Jan  1 10:00:00 2027";
    const s = parseHaStatus([
      { id: "quorum", type: "quorum", quorate: 1, status: "OK", node: "pve1" },
      { id: "master", type: "master", node: "pve2", status: `pve2 (active, ${when}) - static load CRS`, timestamp: 1700000000 },
      { id: "lrm:pve3", type: "lrm", node: "pve3", status: `pve3 (idle, watchdog standby, ${when})` },
      { id: "lrm:pve1", type: "lrm", node: "pve1", status: `pve1 (active, watchdog active, ${when})` },
      { id: "lrm:pve4", type: "lrm", node: "pve4", status: `pve4 (old timestamp - dead?, ${when})` },
      { id: "lrm:pve5", type: "lrm", node: "pve5", status: "pve5 (unable to read lrm status)" },
      { id: "service:vm:100", type: "service", sid: "vm:100", node: "pve1", state: "started", request_state: "started", crm_state: "started", status: "vm:100 (pve1, started)" },
      { id: "fencing", type: "fencing", "armed-state": "armed", status: "armed (CRM watchdog active)", node: "pve1" },
    ]);
    expect(s.quorate).toBe(true);
    expect(s.master).toEqual({ node: "pve2", status: "active" });
    expect(s.lrms.map((l) => [l.node, l.status])).toEqual([
      ["pve1", "active"],
      ["pve3", "idle"],
      ["pve4", "old timestamp - dead?"],
      ["pve5", "unable to read lrm status"],
    ]);
    expect(s.services).toEqual([{ sid: "vm:100", node: "pve1", state: "started", requested: "started", crm: "started" }]);
    expect(s.fencing).toBe("armed");
  });

  it("parses what a standalone PVE 9.2 node answers (no manager, no services)", () => {
    const s = parseHaStatus([
      { id: "quorum", quorate: 1, status: "OK", type: "quorum", node: "proxmox" },
      { "armed-state": "standby", node: "proxmox", type: "fencing", status: "standby (CRM watchdog standby)", id: "fencing" },
    ]);
    expect(s).toEqual({ quorate: true, master: undefined, lrms: [], services: [], fencing: "standby" });
    expect(parseHaStatus("nonsense")).toMatchObject({ quorate: undefined, services: [] });
  });

  it("parses resources, defaulting the state to started", () => {
    expect(parseHaResources([{ sid: "vm:100", group: "prefer-a", max_restart: 2, max_relocate: 1 }, { sid: "ct:110", state: "ignored" }])).toEqual([
      { sid: "vm:100", state: "started", group: "prefer-a", maxRestart: 2, maxRelocate: 1 },
      { sid: "ct:110", state: "ignored", group: undefined, maxRestart: undefined, maxRelocate: undefined },
    ]);
  });

  it("parses PVE 9 rules and PVE 8 groups into one shape", () => {
    const rules = parseHaRules([
      { rule: "db-on-fast", type: "node-affinity", resources: "vm:100,ct:110", nodes: "pve1:2,pve2", strict: 1 },
      { rule: "keep-apart", type: "resource-affinity", resources: "vm:100,vm:101", affinity: "negative", disable: 1 },
    ]);
    expect(rules[0]).toMatchObject({ id: "db-on-fast", kind: "node-affinity", resources: ["vm:100", "ct:110"], nodes: ["pve1:2", "pve2"], strict: true });
    expect(rules[1]).toMatchObject({ kind: "resource-affinity", affinity: "negative", disabled: true });
    const groups = parseHaGroups([{ group: "prefer-a", nodes: "pve1,pve2", restricted: 1 }]);
    expect(groups[0]).toMatchObject({ id: "prefer-a", kind: "group", nodes: ["pve1", "pve2"], strict: true });
    expect(rulesFor("vm:100", undefined, rules).map((r) => r.id)).toEqual(["db-on-fast", "keep-apart"]);
    expect(rulesFor("vm:100", "prefer-a", groups).map((r) => r.id)).toEqual(["prefer-a"]);
    expect(rulesFor("ct:999", undefined, rules)).toEqual([]);
  });

  it("maps guests to HA ids and back", () => {
    expect(haSid({ type: "qemu", vmid: 100 })).toBe("vm:100");
    expect(haSid({ type: "lxc", vmid: 110 })).toBe("ct:110");
    expect(sidGuest("vm:100")).toEqual({ type: "qemu", vmid: 100 });
    expect(sidGuest("ct:110")).toEqual({ type: "lxc", vmid: 110 });
    expect(sidGuest("100")).toBeUndefined();
    expect(sidGuest("fa:something")).toBeUndefined();
  });
});

describe("Ceph", () => {
  it("parses a Reef-style status (flat osdmap, counted monitors)", () => {
    const c = parseCephStatus({
      health: { status: "HEALTH_WARN", checks: { OSD_DOWN: { severity: "HEALTH_WARN", summary: { message: "1 osds down", count: 1 } } } },
      osdmap: { epoch: 120, num_osds: 6, num_up_osds: 5, num_in_osds: 6 },
      pgmap: {
        num_pgs: 129,
        pgs_by_state: [
          { state_name: "active+clean", count: 120 },
          { state_name: "active+undersized+degraded", count: 9 },
        ],
        bytes_used: 600 * GiB,
        bytes_avail: 5400 * GiB,
        bytes_total: 6000 * GiB,
      },
      monmap: { epoch: 3, num_mons: 3 },
      quorum_names: ["pve1", "pve2"],
    });
    expect(c.health).toBe("HEALTH_WARN");
    expect(c.checks).toEqual([{ name: "OSD_DOWN", severity: "HEALTH_WARN", message: "1 osds down" }]);
    expect(c.osds).toEqual({ total: 6, up: 5, in: 6 });
    expect(c.pgs).toMatchObject({ total: 129, clean: 120 });
    expect(c.pgs?.states[0]?.name).toBe("active+clean");
    expect(c.usage).toEqual({ used: 600 * GiB, total: 6000 * GiB, avail: 5400 * GiB });
    expect(c.mons).toEqual({ total: 3, quorum: ["pve1", "pve2"] });
  });

  it("parses an old status (nested osdmap, listed monitors, overall_status)", () => {
    const c = parseCephStatus({
      health: { overall_status: "HEALTH_OK" },
      osdmap: { osdmap: { num_osds: 3, num_up_osds: 3, num_in_osds: 3 } },
      pgmap: { pgs_by_state: [{ state_name: "active+clean", count: 64 }] },
      monmap: { mons: [{ name: "a" }, { name: "b" }, { name: "c" }] },
      quorum_names: ["a", "b", "c"],
    });
    expect(c.health).toBe("HEALTH_OK");
    expect(c.osds).toEqual({ total: 3, up: 3, in: 3 });
    expect(c.pgs).toMatchObject({ total: 64, clean: 64 });
    expect(c.usage).toBeUndefined();
    expect(c.mons.total).toBe(3);
  });

  it("survives an empty or odd answer", () => {
    expect(parseCephStatus(undefined)).toEqual({ health: "unknown", checks: [], osds: undefined, pgs: undefined, usage: undefined, mons: { total: undefined, quorum: [] } });
  });

  it("parses pools and sorts internal ones last", () => {
    const pools = parseCephPools([
      { pool_name: ".mgr", size: 3, min_size: 2, pg_num: 1, bytes_used: 1000, percent_used: 0 },
      { pool_name: "vm-pool", size: 3, min_size: 2, pg_num: 128, bytes_used: 200 * GiB, percent_used: 0.12, type: "replicated" },
      { pool_name: "ct-pool", size: 2, min_size: 1, pg_num: 32, bytes_used: GiB, percent_used: "0.01" },
    ]);
    expect(pools.map((p) => p.name)).toEqual(["ct-pool", "vm-pool", ".mgr"]);
    expect(pools[1]).toMatchObject({ size: 3, minSize: 2, pgs: 128, percent: 0.12 });
    expect(pools[0]?.percent).toBe(0.01);
  });
});
