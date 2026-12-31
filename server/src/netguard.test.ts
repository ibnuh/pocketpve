import type { IncomingMessage } from "node:http";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "./app.ts";
import { loadConfig } from "./config.ts";
import { createHostRegistry, makeHost } from "./hosts.ts";
import { canonicalIp, computeLocks, createNetGuard, isNetIfaceWrite, isSdnSubnetWrite, netWriteDecision } from "./netguard.ts";
import type { NetIfaceConfig } from "./netguard.ts";
import type { Pve } from "./pve.ts";
import { unavailable } from "./reboot.ts";
import { signSession } from "./session.ts";
import { pveStub, TEST_ENV } from "./test-support.ts";

const VMBR0: NetIfaceConfig = {
  iface: "vmbr0",
  type: "bridge",
  address: "10.20.0.179",
  netmask: "24",
  cidr: "10.20.0.179/24",
  gateway: "10.20.0.1",
  bridge_ports: "nic0",
  autostart: 1,
  comments: "uplink",
};
const IFACES: NetIfaceConfig[] = [
  VMBR0,
  { iface: "nic0", type: "eth" },
  { iface: "nic1", type: "eth" },
  { iface: "vmbr1", type: "bridge", bridge_ports: "nic1" },
];
const STATUS = [{ type: "cluster", name: "lab" }, { type: "node", name: "proxmox", ip: "10.20.0.179", local: 1 }];
const locks = computeLocks(IFACES, ["10.20.0.179"]);
const decide = (method: string, path: string, params: Record<string, string> = {}, current?: NetIfaceConfig) =>
  netWriteDecision({ method, segments: path.split("/"), params, locks, ...(current ? { current } : {}) });

describe("helpers", () => {
  it("canonicalises IPs and masks", () => {
    expect(canonicalIp("10.20.0.179/24")).toBe("10.20.0.179");
    expect(canonicalIp("2001:DB8:0:0::1/64")).toBe("2001:db8::1");
    expect(canonicalIp("vmbr0")).toBeUndefined();
  });
  it("picks the interface writes the guard looks at", () => {
    expect(isNetIfaceWrite("DELETE", ["nodes", "pve", "network", "vmbr0"])).toBe(true);
    expect(isNetIfaceWrite("PUT", ["nodes", "pve", "network", "vmbr0"])).toBe(true);
    expect(isNetIfaceWrite("POST", ["nodes", "pve", "network"])).toBe(true);
    // Apply and revert are not interface writes.
    expect(isNetIfaceWrite("PUT", ["nodes", "pve", "network"])).toBe(false);
    expect(isNetIfaceWrite("DELETE", ["nodes", "pve", "network"])).toBe(false);
  });
});

describe("computeLocks", () => {
  it("locks the interface with the node's IP and everything below it", () => {
    expect(locks.mgmt).toEqual(["vmbr0"]);
    expect([...locks.locked].sort()).toEqual(["nic0", "vmbr0"]);
  });
  it("follows bonds and VLAN parents", () => {
    const l = computeLocks(
      [
        { iface: "vmbr0.10", type: "vlan", cidr: "10.0.0.2/24" },
        { iface: "vmbr0", type: "bridge", bridge_ports: "bond0" },
        { iface: "bond0", type: "bond", slaves: "eno1 eno2" },
      ],
      ["10.0.0.2"],
    );
    expect([...l.locked].sort()).toEqual(["bond0", "eno1", "eno2", "vmbr0", "vmbr0.10"]);
  });
});

describe("Open vSwitch", () => {
  // The management address on an internal port (VLAN 10) of a bridge whose uplink is a bond.
  const MGMT: NetIfaceConfig = { iface: "mgmt0", type: "OVSIntPort", cidr: "192.0.2.10/24", gateway: "192.0.2.1", ovs_bridge: "vmbr0", ovs_options: "tag=10", autostart: 1 };
  const BRIDGE: NetIfaceConfig = { iface: "vmbr0", type: "OVSBridge", ovs_ports: "bond0 mgmt0", autostart: 1 };
  const BOND: NetIfaceConfig = { iface: "bond0", type: "OVSBond", ovs_bridge: "vmbr0", ovs_bonds: "eno1 eno2", ovs_options: "bond_mode=balance-slb", autostart: 1 };
  const ovs: NetIfaceConfig[] = [
    MGMT,
    BRIDGE,
    BOND,
    { iface: "eno1", type: "eth" },
    { iface: "eno2", type: "eth" },
    { iface: "eno3", type: "eth" },
    { iface: "vmbr1", type: "OVSBridge", ovs_ports: "lab0" },
    { iface: "lab0", type: "OVSIntPort", ovs_bridge: "vmbr1" },
  ];
  const l = computeLocks(ovs, ["192.0.2.10"]);
  const write = (method: string, path: string, params: Record<string, string> = {}, current?: NetIfaceConfig) =>
    netWriteDecision({ method, segments: path.split("/"), params, locks: l, ...(current ? { current } : {}) });

  it("locks the internal port's bridge, that bridge's ports and the bond's members", () => {
    expect(l.mgmt).toEqual(["mgmt0"]);
    expect([...l.locked].sort()).toEqual(["bond0", "eno1", "eno2", "mgmt0", "vmbr0"]);
    for (const iface of l.locked) expect(write("DELETE", `nodes/proxmox/network/${iface}`)).toMatch(/management/);
    expect(write("DELETE", "nodes/proxmox/network/vmbr1")).toBeNull();
    // A bond that names the bridge counts even when the bridge's list leaves it out.
    const unlisted = computeLocks([MGMT, { ...BRIDGE, ovs_ports: "mgmt0" }, BOND], ["192.0.2.10"]);
    expect([...unlisted.locked].sort()).toEqual(["bond0", "eno1", "eno2", "mgmt0", "vmbr0"]);
  });

  it("refuses changing ovs_bridge, ovs_ports or ovs_bonds of a locked device", () => {
    const port = { type: "OVSIntPort", cidr: "192.0.2.10/24", gateway: "192.0.2.1", ovs_bridge: "vmbr0", ovs_options: "tag=10" };
    expect(write("PUT", "nodes/proxmox/network/mgmt0", { ...port, comments: "x" }, MGMT)).toBeNull();
    expect(write("PUT", "nodes/proxmox/network/mgmt0", { ...port, ovs_bridge: "vmbr1" }, MGMT)).toMatch(/ovs_bridge/);
    const bridge = { type: "OVSBridge", ovs_ports: "mgmt0 bond0" };
    expect(write("PUT", "nodes/proxmox/network/vmbr0", bridge, BRIDGE)).toBeNull();
    for (const ovs_ports of ["", "mgmt0"]) expect(write("PUT", "nodes/proxmox/network/vmbr0", { ...bridge, ovs_ports }, BRIDGE)).toMatch(/ovs_ports/);
    const bond = { type: "OVSBond", ovs_bridge: "vmbr0", ovs_bonds: "eno2 eno1" };
    expect(write("PUT", "nodes/proxmox/network/bond0", bond, BOND)).toBeNull();
    expect(write("PUT", "nodes/proxmox/network/bond0", { ...bond, ovs_bonds: "eno1" }, BOND)).toMatch(/ovs_bonds/);
    expect(write("PUT", "nodes/proxmox/network/bond0", { ...bond, delete: "ovs_bonds" }, BOND)).toMatch(/only its comment/);
  });

  it("refuses handing a locked device to another bridge or bond", () => {
    expect(write("POST", "nodes/proxmox/network", { iface: "bond1", type: "OVSBond", ovs_bridge: "vmbr1", ovs_bonds: "eno3 eno1" })).toMatch(/eno1/);
    expect(write("PUT", "nodes/proxmox/network/vmbr1", { type: "OVSBridge", ovs_ports: "lab0 bond0" })).toMatch(/bond0/);
    expect(write("POST", "nodes/proxmox/network", { iface: "bond1", type: "OVSBond", ovs_bridge: "vmbr1", ovs_bonds: "eno3" })).toBeNull();
  });
});

describe("other names of a device (altnames)", () => {
  const nics: NetIfaceConfig[] = [
    { iface: "nic0", type: "eth", altnames: ["enp1s0", "enx02aa00000001"] },
    { iface: "nic1", type: "eth", altnames: ["enp2s0"] },
  ];
  const write = (l: ReturnType<typeof computeLocks>, method: string, path: string, params: Record<string, string> = {}) =>
    netWriteDecision({ method, segments: path.split("/"), params, locks: l });

  it("lock the device whichever name its bridge uses", () => {
    for (const bridge_ports of ["nic0", "enp1s0"]) {
      const l = computeLocks([{ ...VMBR0, bridge_ports }, ...nics], ["10.20.0.179"]);
      expect([...l.locked].sort()).toEqual(["enp1s0", "enx02aa00000001", "nic0", "vmbr0"]);
      expect(write(l, "DELETE", "nodes/proxmox/network/nic0")).toMatch(/part of the management interface/);
      for (const port of ["nic0", "enp1s0", "enx02aa00000001"]) {
        expect(write(l, "POST", "nodes/proxmox/network", { iface: "vmbr2", type: "bridge", bridge_ports: port })).toMatch(/cannot be added/);
        expect(write(l, "POST", "nodes/proxmox/network", { iface: port, type: "eth" })).toMatch(/part of the management interface/);
      }
      expect(write(l, "POST", "nodes/proxmox/network", { iface: "vmbr2", type: "bridge", bridge_ports: "enp2s0" })).toBeNull();
    }
  });
});

describe("netWriteDecision", () => {
  it("refuses deleting the management interface or its port", () => {
    expect(decide("DELETE", "nodes/proxmox/network/vmbr0")).toMatch(/vmbr0 carries the management IP/);
    expect(decide("DELETE", "nodes/proxmox/network/nic0")).toMatch(/part of the management interface/);
    expect(decide("DELETE", "nodes/proxmox/network/vmbr1")).toBeNull();
  });

  it("lets the comment change when everything else is sent unchanged", () => {
    const same = { type: "bridge", cidr: "10.20.0.179/24", gateway: "10.20.0.1", bridge_ports: "nic0", autostart: "1" };
    expect(decide("PUT", "nodes/proxmox/network/vmbr0", { ...same, comments: "new" }, VMBR0)).toBeNull();
    expect(decide("PUT", "nodes/proxmox/network/vmbr0", { ...same, delete: "comments" }, VMBR0)).toBeNull();
    // address + dotted netmask is the same address
    expect(decide("PUT", "nodes/proxmox/network/vmbr0", { type: "bridge", address: "10.20.0.179", netmask: "255.255.255.0" }, VMBR0)).toBeNull();
  });

  it("refuses PUTs that change or drop the address, cidr or gateway", () => {
    const put = (p: Record<string, string>) => decide("PUT", "nodes/proxmox/network/vmbr0", { type: "bridge", ...p }, VMBR0);
    expect(put({ cidr: "10.20.0.180/24" })).toMatch(/address/);
    expect(put({ cidr: "10.20.0.179/16" })).toMatch(/address/);
    expect(put({ address: "10.20.0.180" })).toMatch(/address/);
    // PVE makes an interface "manual" when a PUT has no address: that drops it.
    expect(put({ comments: "x" })).toMatch(/address/);
    expect(put({ cidr: "10.20.0.179/24", gateway: "10.20.0.254" })).toMatch(/gateway/);
    expect(put({ cidr: "10.20.0.179/24", delete: "gateway" })).toMatch(/only its comment/);
    expect(put({ cidr: "10.20.0.179/24", delete: "cidr" })).toMatch(/only its comment/);
    expect(put({ cidr: "10.20.0.179/24", bridge_ports: "nic1" })).toMatch(/bridge_ports/);
    expect(put({ cidr: "10.20.0.179/24", autostart: "0" })).toMatch(/autostart/);
    expect(put({ cidr: "10.20.0.179/24", cidr6: "fd00::1/64" })).toMatch(/address/);
    // Unreadable current config: refuse.
    expect(decide("PUT", "nodes/proxmox/network/vmbr0", { type: "bridge", cidr: "10.20.0.179/24" })).toMatch(/could not be read/);
  });

  it("refuses handing a locked port or the management IP to another interface", () => {
    expect(decide("POST", "nodes/proxmox/network", { iface: "vmbr2", type: "bridge", bridge_ports: "nic0" })).toMatch(/nic0 is part/);
    expect(decide("PUT", "nodes/proxmox/network/vmbr1", { type: "bridge", bridge_ports: "nic1,nic0" })).toMatch(/nic0/);
    expect(decide("POST", "nodes/proxmox/network", { iface: "vmbr2", type: "bridge", cidr: "10.20.0.179/24" })).toMatch(/management IP/);
    // An isolated bridge and edits elsewhere are fine.
    expect(decide("POST", "nodes/proxmox/network", { iface: "vmbr99", type: "bridge", autostart: "1" })).toBeNull();
    expect(decide("PUT", "nodes/proxmox/network/vmbr1", { type: "bridge", bridge_vlan_aware: "1", bridge_ports: "nic1" })).toBeNull();
  });
});

describe("addresses inside the management network", () => {
  const l = computeLocks(
    [
      { ...VMBR0, cidr6: "2001:db8:1::5/64", pending: { cidr: "192.0.2.10/24" } },
      { iface: "nic0", type: "eth" },
      { iface: "nic1", type: "eth", address6: "fe80::1", netmask6: "64" },
    ],
    ["10.20.0.179"],
  );
  const post = (p: Record<string, string>) => netWriteDecision({ method: "POST", segments: ["nodes", "proxmox", "network"], params: p, locks: l });
  const put = (p: Record<string, string>, current?: NetIfaceConfig) =>
    netWriteDecision({ method: "PUT", segments: ["nodes", "proxmox", "network", "vmbr1"], params: p, locks: l, ...(current ? { current } : {}) });

  it("refuses the same or a narrower network, in every form", () => {
    expect(post({ cidr: "10.20.0.5/24" })).toBe("Refused: 10.20.0.5/24 is inside the management network of this host (10.20.0.179/24 on vmbr0)");
    expect(post({ cidr: "10.20.0.5/28" })).toMatch(/inside/);
    expect(post({ address: "10.20.0.5", netmask: "255.255.255.0" })).toMatch(/inside/);
    expect(post({ cidr: "192.0.2.20/24" })).toMatch(/inside/); // the pending address
    expect(post({ cidr6: "2001:db8:1::9/64" })).toMatch(/inside/);
    expect(post({ address6: "2001:db8:1::9", netmask6: "128" })).toMatch(/inside/);
    expect(post({ address: "10.20.0.5", netmask: "junk" })).toMatch(/inside/);
    expect(post({ address: "10.20.0.5" })).toMatch(/inside/);
    expect(put({ type: "bridge", cidr: "10.20.0.5/24" }, { iface: "vmbr1", cidr: "10.30.0.1/24" })).toMatch(/inside/);
    expect(put({ type: "bridge", cidr: "10.20.0.5/28" }, { iface: "vmbr1", cidr: "10.20.0.5/24" })).toMatch(/inside/);
    expect(put({ type: "bridge", cidr: "10.20.0.5/24" })).toMatch(/inside/);
  });

  it("allows wider and other networks, link-local, and an address the interface already has", () => {
    expect(post({ cidr: "10.20.0.5/16" })).toBeNull();
    expect(post({ cidr: "10.30.0.5/24" })).toBeNull();
    expect(post({ address: "10.30.0.5", netmask: "junk" })).toBeNull();
    expect(post({ cidr6: "2001:db8:2::9/64" })).toBeNull();
    expect(post({ cidr6: "2001:db8:1::9/48" })).toBeNull();
    expect(post({ cidr6: "fe80::9/64" })).toBeNull();
    const current = { iface: "vmbr1", address: "10.20.0.5", netmask: "24", autostart: 0 };
    expect(put({ type: "bridge", cidr: "10.20.0.5/24", comments: "x", autostart: "1" }, current)).toBeNull();
  });
});

function fakePve(over: { status?: () => unknown; network?: () => unknown } = {}) {
  const calls: string[] = [];
  const pve: Pve = {
    request: async (method, path, options) => {
      calls.push(`${method} ${path}${options?.form ? ` [${options.form}]` : ""}`);
      if (path === "cluster/status") return { status: 200, data: (over.status ?? (() => STATUS))() };
      if (path === "nodes/proxmox/network") return { status: 200, data: (over.network ?? (() => IFACES))() };
      if (path === "nodes/proxmox/network/vmbr0") return { status: 200, data: { ...VMBR0, iface: undefined } };
      return { status: 200, data: null };
    },
    ...pveStub("proxmox"),
  };
  return { pve, calls };
}

describe("createNetGuard", () => {
  it("caches the lookup per node and reads the current config for a PUT", async () => {
    let t = 0;
    const { pve, calls } = fakePve();
    const g = createNetGuard(pve, new URL("https://pve.test:8006"), () => t, async () => []);
    expect(await g.check("DELETE", ["nodes", "proxmox", "network", "vmbr0"], {})).toMatch(/management IP/);
    expect(await g.check("DELETE", ["nodes", "proxmox", "network", "vmbr1"], {})).toBeNull();
    expect(calls).toEqual(["GET cluster/status", "GET nodes/proxmox/network"]);
    expect(await g.check("PUT", ["nodes", "proxmox", "network", "vmbr0"], { type: "bridge", cidr: "10.20.0.179/24", comments: "x" })).toBeNull();
    expect(calls.at(-1)).toBe("GET nodes/proxmox/network/vmbr0");
    await g.check("PUT", ["nodes", "proxmox", "network", "vmbr1"], { type: "bridge" });
    expect(calls.at(-1)).toBe("GET nodes/proxmox/network/vmbr1");
    t += 6 * 60_000;
    await g.check("DELETE", ["nodes", "proxmox", "network", "vmbr1"], {});
    expect(calls.filter((c) => c === "GET cluster/status").length).toBe(2);
  });

  it("uses an IP in PVE_URL for the API's own node", async () => {
    const { pve } = fakePve({ status: () => [{ type: "node", name: "proxmox", local: 1 }] });
    const g = createNetGuard(pve, new URL("https://10.20.0.179:8006"));
    expect((await g.locks("proxmox")).mgmt).toEqual(["vmbr0"]);
  });

  it("fails closed, and does not cache a failure", async () => {
    let fail = true;
    const { pve } = fakePve({ status: () => (fail ? [{ type: "node", name: "proxmox", ip: "10.9.9.9" }] : STATUS) });
    const g = createNetGuard(pve, new URL("https://pve.test:8006"), Date.now, async () => []);
    expect(await g.check("DELETE", ["nodes", "proxmox", "network", "vmbr1"], {})).toMatch(/could not tell/);
    expect(await g.check("POST", ["nodes", "proxmox", "network"], { iface: "vmbr99", type: "bridge" })).toMatch(/could not tell/);
    fail = false;
    expect(await g.check("DELETE", ["nodes", "proxmox", "network", "vmbr1"], {})).toBeNull();

    const down: Pve = { ...pve, request: async () => Promise.reject(new Error("unreachable")) };
    expect(await createNetGuard(down, new URL("https://pve.test:8006"), Date.now, async () => []).check("DELETE", ["nodes", "proxmox", "network", "vmbr1"], {})).toMatch(/could not tell/);
  });
});

describe("SDN subnets", () => {
  const make = (gateway: string | undefined, subnet = "10.20.0.0/24") => ({ path: "cluster/sdn/vnets/v1/subnets", params: { type: "subnet", subnet, ...(gateway ? { gateway } : {}) } });
  const guard = (over?: Parameters<typeof fakePve>[0]) => createNetGuard(fakePve(over).pve, new URL("https://pve.test:8006"), Date.now, async () => []);
  const ask = ({ path, params }: { path: string; params: Record<string, string> }, g = guard()) => g.checkSubnet(path.split("/"), params);

  it("picks creating and editing one", () => {
    const at = (p: string) => p.split("/");
    expect(isSdnSubnetWrite("POST", at("cluster/sdn/vnets/v1/subnets"))).toBe(true);
    expect(isSdnSubnetWrite("PUT", at("cluster/sdn/vnets/v1/subnets/z-10.20.0.0-24"))).toBe(true);
    for (const [m, p] of [["DELETE", "cluster/sdn/vnets/v1/subnets/z-10.20.0.0-24"], ["POST", "cluster/sdn/vnets"], ["PUT", "cluster/sdn"]] as const)
      expect(isSdnSubnetWrite(m, at(p))).toBe(false);
  });

  it("refuses a gateway inside the management network, and a route to one address in it", async () => {
    expect(await ask(make("10.20.0.50"))).toMatch(/inside the management network/);
    expect(await ask(make("10.20.0.179"))).toMatch(/is the management IP/);
    expect(await ask(make(undefined, "10.20.0.1/32"))).toMatch(/inside the management network/);
    expect(await ask({ path: "cluster/sdn/vnets/v1/subnets/z-10.20.0.0-24", params: { gateway: "10.20.0.50" } })).toMatch(/inside/);
    expect(await ask({ path: "cluster/sdn/vnets/v1/subnets/z-10.20.0.1-32", params: { snat: "1" } })).toMatch(/inside/);
  });

  it("allows other networks, a wider one, and a subnet without a gateway", async () => {
    expect(await ask(make("10.30.0.1", "10.30.0.0/24"))).toBeNull();
    expect(await ask(make("10.20.0.50", "10.20.0.0/16"))).toBeNull();
    expect(await ask(make(undefined))).toBeNull();
    expect(await ask({ path: "cluster/sdn/vnets/v1/subnets/z-10.30.0.0-24", params: { gateway: "10.30.0.1" } })).toBeNull();
  });

  it("looks at every node, and fails closed when one cannot be read", async () => {
    const two = () => [...STATUS, { type: "node", name: "other", ip: "10.40.0.2" }];
    expect(await ask(make("10.30.0.1", "10.30.0.0/24"), guard({ status: two }))).toMatch(/every node/);
    expect(await ask(make("10.30.0.1", "10.30.0.0/24"), guard({ status: () => [] }))).toMatch(/no node is known/);
  });
});

describe("passthrough", () => {
  it("refuses at the API and never forwards the write", async () => {
    const config = loadConfig(TEST_ENV);
    const { pve, calls } = fakePve();
    const app = createApp({
      config,
      hosts: createHostRegistry(
        config.hosts.map((h) =>
          makeHost(h, { pve, rebootRequired: { read: async () => ({ ...unavailable(1), available: true, required: false, source: "api" }), invalidate: () => {} } }),
        ),
      ),
      vnc: async () => ({ id: "0".repeat(32), password: "pw" }),
      distDir: "/nonexistent",
    });
    const cookie = `pp_session=${signSession(config.sessionKey)}`;
    const send = (method: string, path: string, body?: unknown) =>
      app.request(
        path,
        {
          method,
          headers: { cookie, "x-requested-with": "pocketpve", ...(body ? { "content-type": "application/json" } : {}) },
          body: body === undefined ? undefined : JSON.stringify(body),
        },
        { incoming: { url: path, headers: {}, socket: {} } as unknown as IncomingMessage },
      );

    const del = await send("DELETE", "/api/pve/nodes/proxmox/network/vmbr0");
    expect(del.status).toBe(403);
    expect(((await del.json()) as { message: string }).message).toMatch(/management IP/);
    expect((await send("PUT", "/api/pve/nodes/proxmox/network/vmbr0", { type: "bridge", cidr: "10.0.0.1/24" })).status).toBe(403);
    expect((await send("PUT", "/api/pve/nodes/proxmox/network/vmbr0?gateway=10.0.0.1", { type: "bridge", cidr: "10.20.0.179/24" })).status).toBe(403);
    expect(calls.some((c) => c.startsWith("DELETE") || c.startsWith("PUT"))).toBe(false);

    expect((await send("POST", "/api/pve/cluster/sdn/vnets/v1/subnets", { subnet: "10.20.0.0/24", type: "subnet", gateway: "10.20.0.9" })).status).toBe(403);
    expect(calls.some((c) => c.startsWith("POST"))).toBe(false);

    // Creating an isolated bridge, revert and apply pass.
    expect((await send("POST", "/api/pve/nodes/proxmox/network", { iface: "vmbr99", type: "bridge", autostart: true })).status).toBe(200);
    expect((await send("DELETE", "/api/pve/nodes/proxmox/network")).status).toBe(200);
    expect((await send("PUT", "/api/pve/nodes/proxmox/network")).status).toBe(200);
    expect(calls.filter((c) => !c.startsWith("GET"))).toEqual([
      "POST nodes/proxmox/network [iface=vmbr99&type=bridge&autostart=1]",
      "DELETE nodes/proxmox/network",
      "PUT nodes/proxmox/network",
    ]);
  });
});

describe("a host name in PVE_URL", () => {
  const status = () => [{ type: "node", name: "proxmox", local: 1 }];
  const url = new URL("https://pve.example.com:8006");

  it("locks the interface behind what the name resolves to, and remembers it", async () => {
    let t = 0;
    let fail = false;
    const asked: string[] = [];
    const g = createNetGuard(fakePve({ status }).pve, url, () => t, async (name) => {
      asked.push(name);
      if (fail) throw new Error("no such name");
      return ["10.20.0.179"];
    });
    expect((await g.locks("proxmox")).mgmt).toEqual(["vmbr0"]);
    expect(asked).toEqual(["pve.example.com"]);
    fail = true;
    t += 6 * 60_000;
    expect((await g.locks("proxmox")).mgmt).toEqual(["vmbr0"]);
  });

  it("keeps working with the node's own IP when the name does not resolve", async () => {
    const { pve } = fakePve();
    const g = createNetGuard(pve, url, Date.now, async () => Promise.reject(new Error("no such name")));
    expect((await g.locks("proxmox")).mgmt.length).toBeGreaterThan(0);
  });

  it("does not wait for ever for a lookup", async () => {
    vi.useFakeTimers();
    try {
      const g = createNetGuard(fakePve().pve, url, Date.now, () => new Promise<string[]>(() => {}));
      const locks = g.locks("proxmox");
      await vi.advanceTimersByTimeAsync(3000);
      expect((await locks).mgmt.length).toBeGreaterThan(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
