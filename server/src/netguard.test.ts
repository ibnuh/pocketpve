import type { IncomingMessage } from "node:http";
import { describe, expect, it } from "vitest";
import { createApp } from "./app.ts";
import { loadConfig } from "./config.ts";
import { createHostRegistry, makeHost } from "./hosts.ts";
import { canonicalIp, computeLocks, createNetGuard, isNetIfaceWrite, netWriteDecision, prefixOf } from "./netguard.ts";
import type { NetIfaceConfig } from "./netguard.ts";
import type { Pve } from "./pve.ts";
import { unavailable } from "./reboot.ts";
import { signSession } from "./session.ts";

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
    expect(prefixOf("255.255.255.0")).toBe("24");
    expect(prefixOf("24")).toBe("24");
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
    websocket: () => {
      throw new Error("not used");
    },
    localNode: async () => "proxmox",
    close: async () => {},
  };
  return { pve, calls };
}

describe("createNetGuard", () => {
  it("caches the lookup per node and reads the current config for a PUT", async () => {
    let t = 0;
    const { pve, calls } = fakePve();
    const g = createNetGuard(pve, new URL("https://pve.test:8006"), () => t);
    expect(await g.check("DELETE", ["nodes", "proxmox", "network", "vmbr0"], {})).toMatch(/management IP/);
    expect(await g.check("DELETE", ["nodes", "proxmox", "network", "vmbr1"], {})).toBeNull();
    expect(calls).toEqual(["GET cluster/status", "GET nodes/proxmox/network"]);
    expect(await g.check("PUT", ["nodes", "proxmox", "network", "vmbr0"], { type: "bridge", cidr: "10.20.0.179/24", comments: "x" })).toBeNull();
    expect(calls.at(-1)).toBe("GET nodes/proxmox/network/vmbr0");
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
    const g = createNetGuard(pve, new URL("https://pve.test:8006"));
    expect(await g.check("DELETE", ["nodes", "proxmox", "network", "vmbr1"], {})).toMatch(/could not tell/);
    expect(await g.check("POST", ["nodes", "proxmox", "network"], { iface: "vmbr99", type: "bridge" })).toMatch(/could not tell/);
    fail = false;
    expect(await g.check("DELETE", ["nodes", "proxmox", "network", "vmbr1"], {})).toBeNull();

    const down: Pve = { ...pve, request: async () => Promise.reject(new Error("unreachable")) };
    expect(await createNetGuard(down, new URL("https://pve.test:8006")).check("DELETE", ["nodes", "proxmox", "network", "vmbr1"], {})).toMatch(/could not tell/);
  });
});

describe("passthrough", () => {
  it("refuses at the API and never forwards the write", async () => {
    const config = loadConfig({
      PVE_URL: "https://pve.test:8006",
      PVE_TOKEN_ID: "root@pam!test",
      PVE_TOKEN_SECRET: "secret",
      APP_PASSWORD: "correct horse",
      SESSION_SECRET: "0123456789abcdef".repeat(3),
    });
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
