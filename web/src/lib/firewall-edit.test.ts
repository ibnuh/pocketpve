import { describe, expect, it } from "vitest";
import {
  addressError,
  blockComment,
  blockRuleBody,
  blockTargetError,
  EMPTY_RULE_FORM,
  findBlockRule,
  findBlockSetRule,
  isFirewallName,
  isIpOrCidr,
  isIpv6,
  moveBody,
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
  it("finds existing block rules", () => {
    const rules: FirewallRule[] = [
      { pos: 0, type: "in", action: "DROP", source: "203.0.113.7", enable: 1 },
      { pos: 1, type: "in", action: "DROP", source: "+guest/blocked", enable: 1 },
      { pos: 2, type: "out", action: "DROP", source: "+blocked", enable: 1 },
    ];
    expect(findBlockRule(rules, "203.0.113.7")?.pos).toBe(0);
    expect(findBlockRule(rules, "203.0.113.8")).toBeUndefined();
    expect(findBlockSetRule(rules)?.pos).toBe(1);
    expect(findBlockSetRule([{ pos: 0, type: "in", action: "DROP", source: "+blocked" }])?.pos).toBe(0);
    expect(findBlockSetRule([rules[2]!])).toBeUndefined();
  });
  it("compares host CIDRs with plain addresses", () => {
    expect(sameCidr("203.0.113.7", "203.0.113.7/32")).toBe(true);
    expect(sameCidr("2001:db8::1/128", "2001:DB8::1")).toBe(true);
    expect(sameCidr("203.0.113.0/24", "203.0.113.0")).toBe(false);
  });
});
