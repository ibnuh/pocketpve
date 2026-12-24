import { describe, expect, it } from "vitest";
import {
  actionTone,
  blockWarnings,
  firewallEnabled,
  firewallPolicy,
  formatAddress,
  nicLabel,
  nicsWithoutFirewall,
  referencedGroups,
  ruleAddresses,
  ruleDirection,
  ruleDirectionLong,
  ruleEnabled,
  ruleMatch,
  rulesSummary,
  sortRules,
} from "./firewall.ts";
import type { FirewallRule } from "./firewall.ts";

const rule = (r: Partial<FirewallRule>): FirewallRule => ({ pos: 0, type: "in", action: "ACCEPT", ...r });

describe("firewallEnabled", () => {
  it("defaults to off for a guest or the cluster", () => {
    expect(firewallEnabled({ digest: "x" })).toBe(false);
    expect(firewallEnabled(undefined)).toBe(false);
    expect(firewallEnabled({ enable: 1 })).toBe(true);
    expect(firewallEnabled({ enable: "1" })).toBe(true);
    expect(firewallEnabled({ enable: 0 })).toBe(false);
  });
  it("defaults to on for the node", () => {
    expect(firewallEnabled({ digest: "x" }, true)).toBe(true);
    expect(firewallEnabled({ enable: 0 }, true)).toBe(false);
    expect(firewallEnabled({ enable: "0" }, true)).toBe(false);
    expect(firewallEnabled({ enable: 1 }, true)).toBe(true);
  });
});

describe("firewallPolicy", () => {
  it("fills in the Proxmox defaults", () => {
    expect(firewallPolicy({}, "in")).toEqual({ value: "DROP", isDefault: true });
    expect(firewallPolicy({}, "out")).toEqual({ value: "ACCEPT", isDefault: true });
    expect(firewallPolicy(undefined, "forward")).toEqual({ value: "ACCEPT", isDefault: true });
  });
  it("uses what is set", () => {
    expect(firewallPolicy({ policy_in: "ACCEPT" }, "in")).toEqual({ value: "ACCEPT", isDefault: false });
    expect(firewallPolicy({ policy_out: "reject" }, "out")).toEqual({ value: "REJECT", isDefault: false });
  });
});

describe("rule flags and order", () => {
  it("treats a missing enable as disabled", () => {
    expect(ruleEnabled({ enable: 1 })).toBe(true);
    expect(ruleEnabled({ enable: 0 })).toBe(false);
    expect(ruleEnabled({})).toBe(false);
  });
  it("sorts by position without mutating", () => {
    const list = [rule({ pos: 2 }), rule({ pos: 0 }), rule({ pos: 1 })];
    expect(sortRules(list).map((r) => r.pos)).toEqual([0, 1, 2]);
    expect(list[0]!.pos).toBe(2);
  });
});

describe("ruleDirection", () => {
  it("labels known and unknown directions", () => {
    expect(ruleDirection("in")).toBe("IN");
    expect(ruleDirection("out")).toBe("OUT");
    expect(ruleDirection("forward")).toBe("FWD");
    expect(ruleDirection("group")).toBe("GROUP");
    expect(ruleDirection("weird")).toBe("WEIRD");
    expect(ruleDirection(undefined)).toBe("?");
    expect(ruleDirectionLong("in")).toBe("Incoming");
    expect(ruleDirectionLong("group")).toBe("Security group");
  });
});

describe("actionTone", () => {
  it("colours the three actions and anything else as accent", () => {
    expect(actionTone("ACCEPT")).toBe("ok");
    expect(actionTone("drop")).toBe("err");
    expect(actionTone("REJECT")).toBe("warn");
    expect(actionTone("webservers")).toBe("accent");
  });
});

describe("ruleMatch", () => {
  it("shows a macro", () => {
    expect(ruleMatch(rule({ macro: "SSH" }))).toBe("SSH");
  });
  it("shows protocol and ports", () => {
    expect(ruleMatch(rule({ proto: "TCP", dport: "80,443" }))).toBe("tcp 80,443");
    expect(ruleMatch(rule({ proto: "udp", dport: "53", sport: "1024:65535" }))).toBe("udp 53 from port 1024:65535");
    expect(ruleMatch(rule({ dport: "8080" }))).toBe("port 8080");
  });
  it("shows an icmp type", () => {
    expect(ruleMatch(rule({ proto: "icmp", "icmp-type": "echo-request" }))).toBe("icmp echo-request");
  });
  it("says any when nothing restricts the traffic", () => {
    expect(ruleMatch(rule({}))).toBe("any");
  });
  it("names the group of a group rule", () => {
    expect(ruleMatch(rule({ type: "group", action: "webservers" }))).toBe("group webservers");
  });
});

describe("addresses", () => {
  it("formats source, destination and interface", () => {
    expect(formatAddress(undefined)).toBe("any");
    expect(formatAddress("10.0.0.1,10.0.0.2")).toBe("10.0.0.1, 10.0.0.2");
    expect(ruleAddresses({})).toBeUndefined();
    expect(ruleAddresses({ source: "+dc/lan" })).toBe("+dc/lan → any");
    expect(ruleAddresses({ dest: "10.20.0.0/24", iface: "net0" })).toBe("any → 10.20.0.0/24 on net0");
    expect(ruleAddresses({ iface: "net1" })).toBe("on net1");
  });
});

describe("referencedGroups", () => {
  it("lists each group once in rule order", () => {
    const rules = [
      rule({ pos: 3, type: "group", action: "b" }),
      rule({ pos: 1, type: "group", action: "a" }),
      rule({ pos: 2, type: "in", action: "ACCEPT" }),
      rule({ pos: 4, type: "group", action: "a" }),
    ];
    expect(referencedGroups(rules)).toEqual(["a", "b"]);
  });
});

describe("nicsWithoutFirewall", () => {
  it("finds NICs without firewall=1, in key order", () => {
    const cfg = {
      net10: "virtio=BC:24:11:00:00:0A,bridge=vmbr0",
      net0: "virtio=BC:24:11:78:97:73,bridge=vmbr0,firewall=1",
      net2: "name=eth2,bridge=vmbr1,hwaddr=BC:24:11:00:00:02,type=veth,firewall=0",
      memory: 512,
    };
    const nics = nicsWithoutFirewall(cfg);
    expect(nics.map((n) => n.key)).toEqual(["net2", "net10"]);
    expect(nicLabel(nics[0]!)).toBe("net2 (eth2)");
    expect(nicLabel(nics[1]!)).toBe("net10");
  });
  it("is empty without a config or NICs", () => {
    expect(nicsWithoutFirewall(undefined)).toEqual([]);
    expect(nicsWithoutFirewall({ memory: 512 })).toEqual([]);
  });
});

describe("rulesSummary", () => {
  it("counts rules and disabled ones", () => {
    expect(rulesSummary([])).toBe("0 rules");
    expect(rulesSummary([rule({ enable: 1 })])).toBe("1 rule");
    expect(rulesSummary([rule({ enable: 1 }), rule({ enable: 0 })])).toBe("2 rules · 1 disabled");
  });
});

describe("blockWarnings", () => {
  const read = <T>(data?: T, errorUpdatedAt = 0) => ({ data, errorUpdatedAt });
  const onOpts = read({ enable: 1 });
  const filtered = read({ net0: "virtio=BC:24:11:00:00:01,bridge=vmbr0,firewall=1" });
  const none = { guestOff: false, datacenterOff: false, unfiltered: [], unread: [], checking: false };

  it("says nothing when the block applies", () => {
    expect(blockWarnings(onOpts, onOpts, filtered)).toEqual(none);
  });
  it("names a guest or datacenter firewall that is off", () => {
    expect(blockWarnings(read({}), onOpts, filtered)).toEqual({ ...none, guestOff: true });
    expect(blockWarnings(onOpts, read({ enable: 0 }), filtered)).toEqual({ ...none, datacenterOff: true });
  });
  it("lists the network devices that are not filtered", () => {
    const config = read({ net0: "virtio=BC:24:11:00:00:01,bridge=vmbr0,firewall=1", net1: "virtio=BC:24:11:00:00:02,bridge=vmbr1" });
    expect(blockWarnings(onOpts, onOpts, config).unfiltered.map((n) => n.key)).toEqual(["net1"]);
  });
  it("is still checking while a read is loading", () => {
    expect(blockWarnings(read(), read(), read())).toEqual({ ...none, checking: true });
    expect(blockWarnings(onOpts, onOpts, read())).toEqual({ ...none, checking: true });
  });
  it("names what could not be read", () => {
    const failed = read(undefined, 1);
    expect(blockWarnings(failed, failed, failed)).toEqual({
      ...none,
      unread: ["the guest firewall", "the datacenter firewall", "the network devices"],
    });
    expect(blockWarnings(onOpts, failed, filtered)).toEqual({ ...none, unread: ["the datacenter firewall"] });
  });
  it("keeps naming a failed read while it is tried again", () => {
    // What TanStack Query reports then: pending, no error, but the time of the last one.
    const retrying = { data: undefined, errorUpdatedAt: 1, isError: false, status: "pending" };
    expect(blockWarnings(onOpts, onOpts, retrying)).toEqual({ ...none, unread: ["the network devices"] });
  });
  it("goes by the cached answer when a later read fails", () => {
    expect(blockWarnings(read({ enable: 0 }, 1), onOpts, filtered)).toEqual({ ...none, guestOff: true });
  });
});
