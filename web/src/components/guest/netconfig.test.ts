import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { applyIpconfig, applyNet, formFromNet, freeName, freeNetIndex, gatewayWarning, hasCloudInit, isStaleConfig, joinParts, macOf, newNet, newNicForm, nicChanges, nicErrors, splitParts } from "./netconfig.ts";
import type { NicForm } from "./netconfig.ts";

const CT = "name=eth0,bridge=vmbr0,firewall=1,gw=10.20.0.1,hwaddr=BC:24:11:AA:BB:CC,ip=10.20.0.5/24,type=veth";
const VM = "virtio=BC:24:11:00:00:01,bridge=vmbr0,firewall=1,queues=4";

const word = fc.stringMatching(/^[a-z][a-z0-9_-]{0,8}$/);
const value = fc.stringMatching(/^[A-Za-z0-9:./;_=-]{0,12}$/);
/** A netN with the MAC, the usual keys and keys nobody here knows, in any order. */
const netArb = (type: "qemu" | "lxc") => {
  const mac = fc.constant(type === "qemu" ? "virtio=BC:24:11:00:00:01" : "hwaddr=BC:24:11:00:00:01");
  const known = fc.subarray(["bridge=vmbr0", "tag=20", "firewall=1", "firewall=0", "mtu=1500", "link_down=1", "rate=10", ...(type === "lxc" ? ["name=eth0", "ip=10.0.0.2/24", "gw=10.0.0.1", "ip6=auto", "type=veth"] : [])]);
  const unknown = fc.array(fc.tuple(word, value).map(([k, v]) => `x-${k}=${v}`), { maxLength: 3 });
  return fc
    .tuple(mac, known, unknown)
    .map(([m, k, u]) => [m, ...new Map([...k, ...u].map((s) => [s.split("=")[0], s])).values()])
    .chain((all) => fc.shuffledSubarray(all, { minLength: all.length }))
    .map((p) => p.join(","));
};

const EDITS: Partial<NicForm>[] = [{ bridge: "vmbr1" }, { vlan: "30" }, { vlan: "" }, { firewall: true }, { firewall: false }, { mtu: "" }, { linkDown: false }];
const KEY_OF: Record<string, string> = { bridge: "bridge", vlan: "tag", firewall: "firewall", mtu: "mtu", linkDown: "link_down" };

describe("netN round trip", () => {
  it("split then join gives the same string", () => {
    fc.assert(fc.property(fc.string(), (s) => {
      expect(joinParts(splitParts(s))).toBe(s);
    }));
  });

  for (const type of ["qemu", "lxc"] as const) {
    it(`${type}: an unchanged form changes nothing`, () => {
      fc.assert(fc.property(netArb(type), (raw) => {
        const f = formFromNet(type, raw);
        expect(applyNet(type, raw, f, { ...f })).toBe(raw);
      }));
    });

    it(`${type}: one edit leaves every other part, and the MAC, as they were and in order`, () => {
      fc.assert(fc.property(netArb(type), fc.constantFrom(...EDITS), (raw, edit) => {
        const before = formFromNet(type, raw);
        const out = applyNet(type, raw, before, { ...before, ...edit });
        const key = KEY_OF[Object.keys(edit)[0]!]!;
        const others = (s: string) => splitParts(s).filter((p) => p.key !== key);
        expect(others(out)).toEqual(others(raw));
        expect(macOf(type, out)).toBe(macOf(type, raw));
        expect(formFromNet(type, out)).toEqual({ ...before, ...edit });
      }));
    });
  }
});

describe("editing", () => {
  it("changes a VM model and keeps the MAC, whichever way it is written", () => {
    const f = formFromNet("qemu", VM);
    expect(applyNet("qemu", VM, f, { ...f, model: "e1000" })).toBe("e1000=BC:24:11:00:00:01,bridge=vmbr0,firewall=1,queues=4");
    const long = "model=virtio,macaddr=BC:24:11:00:00:01,bridge=vmbr0";
    const g = formFromNet("qemu", long);
    expect(applyNet("qemu", long, g, { ...g, model: "e1000" })).toBe("model=e1000,macaddr=BC:24:11:00:00:01,bridge=vmbr0");
  });

  it("switches a container between static, DHCP and none", () => {
    const f = formFromNet("lxc", CT);
    expect(applyNet("lxc", CT, f, { ...f, ip4: "dhcp" })).toBe("name=eth0,bridge=vmbr0,firewall=1,hwaddr=BC:24:11:AA:BB:CC,ip=dhcp,type=veth");
    expect(applyNet("lxc", CT, f, { ...f, ip4: "none", ip6: "auto" })).toBe("name=eth0,bridge=vmbr0,firewall=1,hwaddr=BC:24:11:AA:BB:CC,type=veth,ip6=auto");
    expect(applyNet("lxc", CT, f, { ...f, gateway4: "" })).not.toContain("gw=");
  });

  it("keeps an off-subnet gateway and ip=manual that were not touched", () => {
    const raw = "name=eth0,bridge=vmbr0,ip=manual,ip6=2001:db8::5/64,gw6=fe80::1";
    const f = formFromNet("lxc", raw);
    expect(applyNet("lxc", raw, f, { ...f, vlan: "5" })).toBe(`${raw},tag=5`);
  });

  it("writes cloud-init addresses into ipconfig only", () => {
    const f = formFromNet("qemu", VM, "ip=dhcp");
    expect(applyNet("qemu", VM, f, { ...f, ip4: "static", address4: "10.0.0.9/24" })).toBe(VM);
    expect(applyIpconfig("ip=dhcp", f, { ...f, ip4: "static", address4: "10.0.0.9/24", gateway4: "10.0.0.1" })).toBe("ip=10.0.0.9/24,gw=10.0.0.1");
    expect(applyIpconfig("ip=dhcp", f, { ...f, ip4: "none" })).toBe("");
  });

  it("builds new interfaces", () => {
    expect(newNet("qemu", newNicForm("qemu", "vmbr0", "", false))).toBe("virtio,bridge=vmbr0,firewall=1");
    expect(newNet("lxc", { ...newNicForm("lxc", "vmbr1", "eth1", false), vlan: "7", ip6: "auto" })).toBe("name=eth1,bridge=vmbr1,tag=7,firewall=1,ip=dhcp,ip6=auto");
    expect(freeNetIndex(["net0", "net2", "name"])).toBe(1);
    expect(freeName({ net0: "name=eth0", net1: "name=lan" })).toBe("eth1");
    expect(hasCloudInit({ ide2: "local-lvm:vm-100-cloudinit,media=cdrom" })).toBe(true);
    expect(hasCloudInit({ ide2: "none,media=cdrom" })).toBe(false);
  });
});

describe("validation", () => {
  it("takes an IPv6 address with a dotted IPv4 tail, and places it in its subnet", () => {
    expect(gatewayWarning("::ffff:192.0.2.10/120", "::ffff:192.0.2.1", 6)).toBeUndefined();
    expect(gatewayWarning("::ffff:192.0.2.10/120", "::ffff:c000:201", 6)).toBeUndefined();
    expect(gatewayWarning("::ffff:192.0.2.10/120", "::ffff:198.51.100.1", 6)).toMatch(/outside/);
  });

  const base = newNicForm("lxc", "vmbr0", "eth1", false);
  const errors = (patch: Partial<NicForm>) => nicErrors("lxc", { ...base, ...patch }, { ip: true, isNew: true, names: new Set(["eth0"]) });

  it("checks VLAN, MTU, name and addresses", () => {
    expect(errors({})).toEqual({});
    for (const vlan of ["0", "4095", "x", "1.5"]) expect(errors({ vlan }).vlan, vlan).toBeDefined();
    for (const vlan of ["1", "4094"]) expect(errors({ vlan }).vlan, vlan).toBeUndefined();
    expect(errors({ mtu: "63" }).mtu).toBeDefined();
    expect(errors({ name: "eth0" }).name).toContain("already");
    expect(errors({ ip4: "static", address4: "10.0.0.5", gateway4: "nope" })).toMatchObject({ address4: expect.any(String), gateway4: expect.any(String) });
    expect(errors({ bridge: "vmbr0,tag=1" }).bridge).toBeDefined();
  });

  it("warns about a gateway outside the subnet", () => {
    expect(gatewayWarning("192.168.1.20/24", "192.168.1.1", 4)).toBeUndefined();
    expect(gatewayWarning("192.168.1.20/24", "192.168.2.1", 4)).toContain("outside");
    expect(gatewayWarning("10.0.0.5/32", "10.0.0.1", 4)).toBeDefined();
    expect(gatewayWarning("2001:db8::5/64", "2001:db8::1", 6)).toBeUndefined();
    expect(gatewayWarning("2001:db8:0:1::5/64", "2001:db8::1", 6)).toBeDefined();
    expect(gatewayWarning("2001:db8::5/64", "fe80::1", 6)).toBeUndefined();
  });

  it("does not throw while an IPv6 address or gateway is being typed", () => {
    const full = "2001:db8::1:2";
    for (let n = 0; n <= full.length; n++) {
      const typed = full.slice(0, n);
      expect(() => gatewayWarning("2001:db8::5/64", typed, 6), typed).not.toThrow();
      expect(() => gatewayWarning(`${typed}/64`, "2001:db8::1", 6), typed).not.toThrow();
    }
    for (const bad of ["2001:db8:::1", "1:2:3:4:5:6:7:8:", ":::"]) expect(gatewayWarning("2001:db8::5/64", bad, 6), bad).toBeUndefined();
    expect(gatewayWarning(":1:2:3:4:5:6:7:8/64", "2001:db8::1", 6)).toBeUndefined();
  });

  it("lists old and new values", () => {
    const f = formFromNet("lxc", CT);
    expect(nicChanges(f, { ...f, vlan: "12", ip4: "dhcp" }, true)).toEqual([
      { label: "VLAN tag", from: "none", to: "12" },
      { label: "IPv4", from: "10.20.0.5/24 via 10.20.0.1", to: "DHCP" },
    ]);
  });

  it("knows PVE's stale digest refusal", () => {
    expect(isStaleConfig("detected modified configuration - file changed by other user? Try again.")).toBe(true);
    expect(isStaleConfig("unable to open file")).toBe(false);
  });
});
