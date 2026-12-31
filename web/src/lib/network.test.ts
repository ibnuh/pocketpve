import { describe, expect, it, vi } from "vitest";
import { HOST_HEADER, setHostId } from "./host.ts";
import type { NetIface } from "./node-queries.ts";
import { APPLY_LATE_MS, applyNetwork, applyPhase, changedIfaces, managementTouched, dismissApply, computeLocks, followIface, freePorts, ifacePutBody, lockReason, lockedEdit, nextBridgeName, nodeIps } from "./network.ts";

const VMBR0: NetIface = {
  iface: "vmbr0",
  type: "bridge",
  address: "10.20.0.179",
  netmask: "24",
  cidr: "10.20.0.179/24",
  gateway: "10.20.0.1",
  bridge_ports: "nic0",
  autostart: 1,
};
const IFACES: NetIface[] = [
  VMBR0,
  { iface: "nic0", type: "eth" },
  { iface: "nic1", type: "eth" },
  { iface: "nic2", type: "eth" },
  { iface: "vmbr1", type: "bridge", bridge_ports: "nic1", comments: "lab" },
];

describe("management lock", () => {
  const locks = computeLocks(IFACES, nodeIps([{ type: "node", name: "proxmox", ip: "10.20.0.179", local: 1 }], "proxmox", "https://pve.tail.ts.net:8006"));
  it("finds the interface with the node's IP and its port", () => {
    expect(locks.mgmt).toEqual(["vmbr0"]);
    expect([...locks.locked].sort()).toEqual(["nic0", "vmbr0"]);
    expect(lockReason("vmbr0", locks)).toMatch(/management IP \(10\.20\.0\.179\)/);
    expect(lockReason("nic0", locks)).toMatch(/sits below vmbr0/);
    expect(lockReason("vmbr1", locks)).toBeUndefined();
  });
  it("uses an IP PVE URL for the local node, and says when nothing matched", () => {
    expect(nodeIps([{ type: "node", name: "proxmox", local: 1 }], "proxmox", "https://10.20.0.179:8006")).toEqual(["10.20.0.179"]);
    expect(nodeIps([{ type: "node", name: "other", local: 0, ip: "10.0.0.2" }], "other", "https://10.20.0.179:8006")).toEqual(["10.0.0.2"]);
    expect(lockReason("vmbr1", computeLocks(IFACES, ["10.9.9.9"]))).toMatch(/could not find/);
    expect(lockReason("vmbr1", undefined)).toMatch(/Checking/);
  });
  it("offers only free, unlocked ports", () => {
    expect(freePorts(IFACES, locks)).toEqual(["nic2"]);
    expect(freePorts(IFACES, locks, "vmbr1")).toEqual(["nic1", "nic2"]);
  });
});

describe("management lock over Open vSwitch", () => {
  const ovs: NetIface[] = [
    { iface: "vmbr0", type: "OVSBridge", cidr: "192.0.2.10/24", ovs_ports: "bond0" },
    { iface: "bond0", type: "OVSBond", ovs_bonds: "eno1 eno2", ovs_bridge: "vmbr0" },
    { iface: "eno1", type: "eth" },
    { iface: "eno2", type: "eth" },
    // Names its bridge; the bridge does not list it back.
    { iface: "mgmt0", type: "OVSIntPort", ovs_bridge: "vmbr0" },
    { iface: "eno3", type: "eth" },
  ];
  it("follows the links the server's guard follows", () => {
    const locks = computeLocks(ovs, ["192.0.2.10"]);
    expect([...locks.locked].sort()).toEqual(["bond0", "eno1", "eno2", "mgmt0", "vmbr0"]);
    expect(freePorts(ovs, locks)).toEqual(["eno3"]);
  });
});

describe("ifacePutBody", () => {
  it("always resends the address and gateway (PVE drops an omitted address)", () => {
    expect(ifacePutBody(VMBR0, lockedEdit(VMBR0, "uplink"))).toEqual({
      type: "bridge",
      cidr: "10.20.0.179/24",
      gateway: "10.20.0.1",
      comments: "uplink",
      autostart: true,
      bridge_ports: "nic0",
    });
  });
  it("deletes what was cleared", () => {
    const vmbr1 = IFACES[4]!;
    expect(ifacePutBody({ ...vmbr1, autostart: 1, bridge_vlan_aware: 1 }, { comments: " ", autostart: false, vlanAware: false, ports: [] })).toEqual({
      type: "bridge",
      delete: "comments,autostart,bridge_vlan_aware,bridge_ports",
    });
    expect(ifacePutBody(vmbr1, { comments: "lab", autostart: true, vlanAware: true, ports: ["nic1", "nic2"] })).toEqual({
      type: "bridge",
      comments: "lab",
      autostart: true,
      bridge_vlan_aware: true,
      bridge_ports: "nic1 nic2",
    });
  });
});

describe("helpers", () => {
  it("names the next free bridge", () => {
    expect(nextBridgeName(IFACES)).toBe("vmbr2");
  });
  it("tells which interfaces a diff changes", () => {
    const diff = [
      "--- /etc/network/interfaces",
      "+++ /etc/network/interfaces.new",
      "@@ -5,9 +5,14 @@",
      " auto vmbr0",
      " iface vmbr0 inet static",
      "-\taddress 10.20.0.179/24",
      "+\taddress 10.20.0.180/24",
      " \tgateway 10.20.0.1",
      "+",
      "+auto vmbr99",
      "+iface vmbr99 inet manual",
      "+\tbridge-ports none",
      "",
    ].join("\n");
    expect([...changedIfaces(diff)].sort()).toEqual(["vmbr0", "vmbr99"]);
    expect([...changedIfaces("@@ -1 +1 @@\n+\tbridge-vlan-aware yes\n")]).toEqual(["?"]);
  });
});

describe("what of the management path a diff touches", () => {
  const locks = computeLocks(IFACES, ["10.20.0.179"]);
  it("includes the ports under the management bridge", () => {
    expect(managementTouched("@@ -3,3 +3,4 @@\n iface nic0 inet manual\n+\tmtu 9000\n", locks)).toEqual(["nic0"]);
    expect(managementTouched("@@ -1 +1,2 @@\n+auto nic1\n+iface nic1 inet manual\n", locks)).toEqual([]);
  });
});

describe("applying a change the host answers late to", () => {
  it("says it is lost after a minute and keeps asking, so a late answer still counts", async () => {
    vi.useFakeTimers();
    let answers = false;
    const reads: number[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      if (init.method === "PUT") return new Response(JSON.stringify({ data: null }));
      reads.push(Date.now());
      if (!answers) throw new TypeError("unreachable");
      return new Response(JSON.stringify([]));
    });
    let done = false;
    void applyNetwork("proxmox", "+iface vmbr1").then(() => (done = true));
    await vi.advanceTimersByTimeAsync(70_000);
    expect(applyPhase()).toBe("lost");
    expect(done).toBe(false);
    answers = true;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(applyPhase()).toBe("back");
    expect(done).toBe(true);
    dismissApply();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("gives up after some minutes", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      if (init.method === "PUT") return new Response(JSON.stringify({ data: null }));
      throw new TypeError("unreachable");
    });
    let done = false;
    void applyNetwork("proxmox", "+iface vmbr1").then(() => (done = true));
    await vi.advanceTimersByTimeAsync(APPLY_LATE_MS + 20_000);
    expect([applyPhase(), done]).toEqual(["lost", true]);
    dismissApply();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
});

describe("applying while the page is hidden", () => {
  it("asks nothing, and the minute waits for the page to be back", async () => {
    vi.useFakeTimers();
    const doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
    vi.stubGlobal("document", doc);
    const reads: number[] = [];
    let answers = false;
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      if (init.method === "PUT") return new Response(JSON.stringify({ data: null }));
      reads.push(Date.now());
      if (!answers) throw new TypeError("unreachable");
      return new Response(JSON.stringify({ data: [] }));
    });
    const see = (state: string) => {
      doc.visibilityState = state;
      doc.dispatchEvent(new Event("visibilitychange"));
    };

    let done = false;
    void applyNetwork("proxmox", "+iface vmbr1").then(() => (done = true));
    await vi.advanceTimersByTimeAsync(10_000);
    const before = reads.length;
    see("hidden");
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(reads.length).toBe(before);

    see("visible");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(done).toBe(false); // about 20 s of the minute are used up
    answers = true;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(done).toBe(true);
    dismissApply();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
});

describe("applying while another host is selected", () => {
  it("waits, and goes on watching once the host is selected again", async () => {
    vi.useFakeTimers();
    const reads: string[] = [];
    let answers = false;
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      if (init.method === "PUT") return new Response(JSON.stringify({ data: null }));
      reads.push((init.headers as Record<string, string>)[HOST_HEADER]!);
      if (!answers) throw new TypeError("unreachable");
      return new Response(JSON.stringify([]));
    });
    setHostId("a");
    let done = false;
    void applyNetwork("proxmox", "+iface vmbr1").then(() => (done = true));
    await vi.advanceTimersByTimeAsync(10_000);
    setHostId("b");
    const before = reads.length;
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect([done, reads.length]).toEqual([false, before]);
    setHostId("a");
    answers = true;
    await vi.advanceTimersByTimeAsync(4_000);
    expect(done).toBe(true);
    expect(new Set(reads)).toEqual(new Set(["a"]));
    dismissApply();
    setHostId(null);
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
});

describe("the edit form under a poll", () => {
  const i: NetIface = { iface: "vmbr1", type: "bridge", comments: "lab\n", autostart: 1, bridge_ports: "eno1" };
  const typed = () => {
    const form = followIface(undefined, i);
    return { ...form, fields: { ...form.fields, comments: "mine" } };
  };

  it("keeps what was typed and follows the host in the rest", () => {
    const next = followIface(typed(), { ...i, active: 1, autostart: 0, bridge_ports: "eno1 eno2" });
    expect(next.fields).toEqual({ comments: "mine", autostart: false, vlanAware: false, ports: ["eno1", "eno2"] });
    expect(next.conflict).toBe(false);
  });
  it("says when the host changed what was typed over", () => {
    const next = followIface(typed(), { ...i, comments: "theirs" });
    expect([next.fields.comments, next.conflict]).toEqual(["mine", true]);
  });
  it("starts over for another interface", () => {
    expect(followIface(typed(), { iface: "vmbr2" }).fields.comments).toBe("");
  });
});
