import { describe, expect, it } from "vitest";
import {
  addressError,
  blockComment,
  blockMessage,
  blockRuleBody,
  blockTargetError,
  EMPTY_RULE_FORM,
  findBlockRule,
  findBlockSetRule,
  findDisabledBlockRule,
  findDisabledBlockSetRule,
  isFirewallName,
  isIcmp,
  isIpOrCidr,
  isIpv6,
  moveBody,
  NO_BLOCK,
  portsError,
  ruleCreateBody,
  ruleToForm,
  ruleUpdateBody,
  sameCidr,
  validateRuleForm,
} from "./firewall-edit.ts";
import type { RuleForm } from "./firewall-edit.ts";
import type { FirewallRule } from "./firewall.ts";

const D = "0123456789abcdef0123456789abcdef01234567";
const form = (f: Partial<RuleForm>): RuleForm => ({ ...EMPTY_RULE_FORM, ...f });

describe("addresses", () => {
  it("accepts IPs and CIDRs of both versions", () => {
    for (const ok of ["203.0.113.7", "10.0.0.0/8", "0.0.0.0/0", "2001:db8::1", "2001:db8::/32", "::1", "::", "fe80::1:2:3:4", "::ffff:192.0.2.1", "1:2:3:4:5:6:7:8"])
      expect(isIpOrCidr(ok), ok).toBe(true);
    for (const bad of ["256.1.1.1", "1.2.3", "10.0.0.0/33", "2001:db8::/129", "1::2::3", "1:2:3:4:5:6:7:8:9", "abc", "", "10.0.0.1/", "01.2.3.4"])
      expect(isIpOrCidr(bad), bad).toBe(false);
    expect(isIpv6("2001:db8:0:0:0:0:0:1")).toBe(true);
  });
  it("validates source / destination lists, aliases and IP sets", () => {
    for (const ok of ["", "10.20.0.0/24", "10.0.0.1, 10.0.0.2", "10.0.0.1-10.0.0.9", "nas", "dc/nas", "guest/my_host", "+blocked", "+dc/lan", "+guest/blocked"])
      expect(addressError(ok), ok).toBeUndefined();
    expect(addressError("+blocked,10.0.0.1")).toMatch(/cannot be combined/);
    expect(addressError("+1bad")).toMatch(/IP set/);
    expect(addressError("10.0.0.1,,10.0.0.2")).toMatch(/Empty/);
    expect(addressError("10.0.0.1-2001:db8::1")).toMatch(/same IP version/);
    expect(addressError("10.0.0.300")).toMatch(/not an IP/);
    expect(addressError("a b")).toMatch(/not an IP/);
  });
  it("checks names like PVE", () => {
    expect(isFirewallName("blocked")).toBe(true);
    expect(isFirewallName("my-set_2")).toBe(true);
    expect(isFirewallName("1bad")).toBe(false);
    expect(isFirewallName("x")).toBe(false);
    expect(isFirewallName("a.b")).toBe(false);
  });
});

describe("portsError", () => {
  it("accepts numbers, ranges, lists and service names", () => {
    for (const ok of ["", "22", "80,443", "8000:8100", "ssh", "http, 8080"]) expect(portsError(ok), ok).toBeUndefined();
  });
  it("rejects the rest", () => {
    expect(portsError("70000")).toMatch(/65535/);
    expect(portsError("90:80")).toMatch(/backwards/);
    expect(portsError("80-90")).toMatch(/not a port/);
    expect(portsError("80,")).toMatch(/Empty/);
    expect(portsError("x!")).toMatch(/not a port/);
  });
});

describe("validateRuleForm", () => {
  it("passes a plain tcp rule", () => {
    expect(validateRuleForm(form({ proto: "tcp", dport: "22", source: "10.20.0.0/24" }))).toEqual({});
  });
  it("needs a known macro in macro mode", () => {
    expect(validateRuleForm(form({ mode: "macro" })).macro).toBe("Pick a macro");
    expect(validateRuleForm(form({ mode: "macro", macro: "Nope" }), { macros: ["SSH", "HTTP"] }).macro).toMatch(/Unknown/);
    expect(validateRuleForm(form({ mode: "macro", macro: "SSH" }), { macros: ["SSH"] })).toEqual({});
  });
  it("wants a port protocol for ports and icmp for an icmp type", () => {
    expect(validateRuleForm(form({ proto: "icmp", dport: "22" })).dport).toMatch(/need TCP/);
    expect(validateRuleForm(form({ proto: "", sport: "22" })).sport).toMatch(/need TCP/);
    expect(validateRuleForm(form({ proto: "tcp", icmpType: "echo-request" })).icmpType).toMatch(/needs protocol icmp/);
    expect(validateRuleForm(form({ proto: "icmp", icmpType: "echo-request" }))).toEqual({});
  });
  it("checks the interface against the guest's NICs", () => {
    expect(validateRuleForm(form({ iface: "eth0" })).iface).toMatch(/netN/);
    expect(validateRuleForm(form({ iface: "net3" }), { nics: ["net0"] }).iface).toMatch(/no net3/);
    expect(validateRuleForm(form({ iface: "net0" }), { nics: ["net0"] })).toEqual({});
    // Unknown NICs (config not loaded) and an unchanged value of the rule being edited pass.
    expect(validateRuleForm(form({ iface: "net3" }), { nics: undefined })).toEqual({});
    expect(validateRuleForm(form({ iface: "net3" }), { nics: ["net0"], original: { pos: 0, type: "in", action: "ACCEPT", iface: "net3" } })).toEqual({});
  });
  it("checks addresses, log level and comment", () => {
    const e = validateRuleForm(form({ source: "nope nope", dest: "+x", log: "loud", comment: "a\nb" }));
    expect(Object.keys(e).sort()).toEqual(["comment", "dest", "log", "source"]);
  });
});

describe("ruleCreateBody", () => {
  it("sends only what is set, always pos and enable", () => {
    expect(ruleCreateBody(form({ proto: "tcp", dport: " 80, 443 ", source: "10.0.0.0/8", comment: " web ", log: "info" }), D)).toEqual({
      pos: 0,
      type: "in",
      action: "ACCEPT",
      enable: 1,
      proto: "tcp",
      dport: "80,443",
      source: "10.0.0.0/8",
      log: "info",
      comment: "web",
      digest: D,
    });
  });
  it("drops proto and ports in macro mode, and ports for portless protocols", () => {
    expect(ruleCreateBody(form({ mode: "macro", macro: "SSH", proto: "tcp", dport: "22", enable: false, type: "out", action: "REJECT" }), undefined, 3)).toEqual({
      pos: 3,
      type: "out",
      action: "REJECT",
      enable: 0,
      macro: "SSH",
    });
    expect(ruleCreateBody(form({ proto: "icmp", dport: "22", icmpType: "echo-request" }), undefined)).toEqual({
      pos: 0,
      type: "in",
      action: "ACCEPT",
      enable: 1,
      proto: "icmp",
      "icmp-type": "echo-request",
    });
  });
});

describe("ruleUpdateBody", () => {
  const original: FirewallRule = { pos: 2, type: "in", action: "ACCEPT", macro: "SSH", source: "+dc/lan", comment: "ssh", enable: 1, log: "info", digest: D };
  it("is undefined when nothing changed", () => {
    expect(ruleUpdateBody(ruleToForm(original), original)).toBeUndefined();
  });
  it("sends changes and deletes what was emptied", () => {
    const f = { ...ruleToForm(original), mode: "proto" as const, proto: "tcp", dport: "2222", comment: "", log: "nolog" };
    expect(ruleUpdateBody(f, original)).toEqual({ proto: "tcp", dport: "2222", delete: "macro,log,comment", digest: D });
  });
  it("flips enable and action", () => {
    const f = { ...ruleToForm(original), enable: false, action: "DROP" as const };
    expect(ruleUpdateBody(f, original)).toEqual({ action: "DROP", enable: 0, digest: D });
  });
  it("round-trips a rule read with string flags", () => {
    const r: FirewallRule = { pos: 0, type: "out", action: "drop", proto: "udp", dport: "53", enable: "1", log: "nolog" };
    const f = ruleToForm(r);
    expect(f).toMatchObject({ type: "out", action: "DROP", mode: "proto", proto: "udp", dport: "53", enable: true, log: "nolog" });
    // Same values in PVE's spelling: nothing to send.
    expect(ruleUpdateBody(f, r)).toBeUndefined();
    expect(ruleUpdateBody({ ...f, dport: "53,5353" }, r)).toEqual({ dport: "53,5353" });
  });
});

describe("a macro rule with ports set elsewhere", () => {
  const original: FirewallRule = { pos: 0, type: "in", action: "ACCEPT", macro: "SSH", sport: "1000", dport: "2222", enable: 1 };
  it("keeps the ports while the macro is untouched", () => {
    expect(ruleUpdateBody(ruleToForm(original), original)).toBeUndefined();
    expect(ruleUpdateBody({ ...ruleToForm(original), comment: "x" }, original)).toEqual({ comment: "x" });
  });
  it("drops them when the rule stops being that macro", () => {
    expect(ruleUpdateBody({ ...ruleToForm(original), macro: "HTTP" }, original)).toEqual({ macro: "HTTP", delete: "dport,sport" });
    expect(ruleUpdateBody({ ...ruleToForm(original), mode: "proto", proto: "" }, original)).toEqual({ delete: "macro,dport,sport" });
  });
});

describe("isIcmp", () => {
  it("knows every name the form treats as ICMP", () => {
    for (const p of ["icmp", "ipv6-icmp", "icmpv6"]) expect(isIcmp(p), p).toBe(true);
    expect(isIcmp("tcp")).toBe(false);
  });
});

describe("moveBody", () => {
  it("uses PVE's insert-before index", () => {
    expect(moveBody({ pos: 2, digest: D }, "up", 5)).toEqual({ moveto: 1, digest: D });
    expect(moveBody({ pos: 2, digest: D }, "down", 5)).toEqual({ moveto: 4, digest: D });
    expect(moveBody({ pos: 0 }, "up", 5)).toBeUndefined();
    expect(moveBody({ pos: 4 }, "down", 5)).toBeUndefined();
  });
});

describe("block this IP", () => {
  it("validates the target", () => {
    expect(blockTargetError("203.0.113.7")).toBeUndefined();
    expect(blockTargetError("203.0.113.0/24")).toBeUndefined();
    expect(blockTargetError("2001:db8::/64")).toBeUndefined();
    expect(blockTargetError("")).toMatch(/Enter/);
    expect(blockTargetError("0.0.0.0/0")).toMatch(/everything/);
    expect(blockTargetError("nas")).toMatch(/Not an IP/);
  });
  it("builds a top DROP rule with the dated comment", () => {
    const comment = blockComment(new Date(2026, 10, 5, 23, 0));
    expect(comment).toBe("Blocked from PocketPVE 2026-11-05");
    expect(blockRuleBody(" 203.0.113.7 ", comment, D)).toEqual({ pos: 0, type: "in", action: "DROP", source: "203.0.113.7", enable: 1, comment, digest: D });
  });
  const drop = (over: Partial<FirewallRule> = {}): FirewallRule => ({ pos: 0, type: "in", action: "DROP", source: "203.0.113.7", enable: 1, ...over });
  const accept = (over: Partial<FirewallRule> = {}): FirewallRule => ({ pos: 0, type: "in", action: "ACCEPT", enable: 1, ...over });
  const IP = "203.0.113.7";

  it("finds a rule that already blocks the address", () => {
    for (const r of [drop(), drop({ action: "REJECT" }), drop({ source: "203.0.113.0/24" }), drop({ source: "192.0.2.1,203.0.113.7/32" }), drop({ source: "203.0.113.1-203.0.113.9" })])
      expect(findBlockRule([r], IP), r.source).toBe(r);
    expect(findBlockRule([drop({ source: "2001:db8::/32" })], "2001:db8:1::5")).toBeDefined();
    expect(findBlockRule([drop()], "203.0.113.8")).toBeUndefined();
    expect(findBlockRule([drop()], "203.0.113.0/24")).toBeUndefined();
  });
  it("does not count a rule that is off or narrowed", () => {
    const narrowed: Partial<FirewallRule>[] = [{ enable: 0 }, { type: "out" }, { dest: "192.0.2.1" }, { iface: "net0" }, { dport: "22" }, { sport: "22" }, { proto: "tcp" }, { macro: "SSH" }, { source: "nas" }];
    for (const over of narrowed) expect(findBlockRule([drop(over)], IP), JSON.stringify(over)).toBeUndefined();
  });
  it("does not count a rule behind one that could let the address in", () => {
    for (const before of [accept(), accept({ source: "203.0.113.0/24", proto: "tcp", dport: "22" }), accept({ source: "nas" }), accept({ source: "+lan" }), { pos: 0, type: "group", action: "web", enable: 1 }])
      expect(findBlockRule([drop({ pos: 1 }), before], IP), JSON.stringify(before)).toBeUndefined();
    for (const before of [accept({ source: "192.0.2.0/24" }), accept({ source: "2001:db8::1" }), accept({ enable: 0 })])
      expect(findBlockRule([before, drop({ pos: 1 })], IP), JSON.stringify(before)).toBeDefined();
  });
  it("offers to switch on only an exact rule that would then work", () => {
    expect(findDisabledBlockRule([drop({ enable: 0 })], IP)).toBeDefined();
    expect(findDisabledBlockRule([drop({ enable: 0, source: "203.0.113.0/24" })], IP)).toBeUndefined();
    expect(findDisabledBlockRule([drop({ enable: 0, dport: "22" })], IP)).toBeUndefined();
    expect(findDisabledBlockRule([accept(), drop({ pos: 1, enable: 0 })], IP)).toBeUndefined();
  });
  it("holds the set's rule to the same conditions", () => {
    expect(findBlockSetRule([drop({ source: "+guest/blocked" })], IP)).toBeDefined();
    expect(findBlockSetRule([drop({ source: "+blocked" })], IP)).toBeDefined();
    for (const over of [{ enable: 0 }, { type: "out" }, { dport: "22" }, { source: "+dc/blocked" }]) expect(findBlockSetRule([drop({ source: "+blocked", ...over })], IP)).toBeUndefined();
    expect(findBlockSetRule([accept(), drop({ pos: 1, source: "+blocked" })], IP)).toBeUndefined();
    expect(findDisabledBlockSetRule([drop({ source: "+blocked", enable: 0 })], IP)).toBeDefined();
  });
  it("says what happened", () => {
    expect(blockMessage({ ...NO_BLOCK, createdRule: true }, IP, "rule")).toBeUndefined();
    expect(blockMessage({ ...NO_BLOCK, already: true, by: "203.0.113.0/24" }, IP, "rule")?.title).toBe(`${IP} is already blocked by a rule for 203.0.113.0/24`);
    expect(blockMessage({ ...NO_BLOCK, createdRule: true, passedOver: true }, IP, "rule")?.detail).toMatch(/did not block/);
    expect(blockMessage({ ...NO_BLOCK, already: true, createdRule: true }, IP, "ipset")?.detail).toMatch(/added at the top/);
    expect(blockMessage({ ...NO_BLOCK, excluded: ["203.0.113.7"] }, "203.0.113.0/24", "ipset")?.detail).toMatch(/Still allowed/);
  });
  it("compares host CIDRs with plain addresses", () => {
    expect(sameCidr("203.0.113.7", "203.0.113.7/32")).toBe(true);
    expect(sameCidr("2001:db8::1/128", "2001:DB8::1")).toBe(true);
    expect(sameCidr("203.0.113.0/24", "203.0.113.0")).toBe(false);
  });
});
