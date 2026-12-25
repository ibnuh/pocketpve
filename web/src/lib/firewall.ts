/** Proxmox firewall: response shapes and the pure helpers that turn them into words.
 *  Guest rule editing lives in firewall-edit.ts, the log parser in firewall-log.ts. */
import { parseNet } from "../components/guest/parse.ts";
import type { ParsedNet } from "../components/guest/parse.ts";
import type { Tone } from "./guests.ts";

/** `.../firewall/options` of a guest, the node or the cluster. Absent keys mean the default. */
export interface FirewallOptions {
  digest?: string;
  enable?: number | string;
  policy_in?: string;
  policy_out?: string;
  policy_forward?: string;
  log_level_in?: string;
  log_level_out?: string;
  dhcp?: number | string;
  ndp?: number | string;
  radv?: number | string;
  macfilter?: number | string;
  ipfilter?: number | string;
  [key: string]: unknown;
}

/** One entry of `.../firewall/rules` (or of a security group). */
export interface FirewallRule {
  pos: number;
  /** "in", "out", "forward" or "group" (then `action` is the security group name). */
  type: string;
  action: string;
  enable?: number | string;
  macro?: string;
  proto?: string;
  dport?: string;
  sport?: string;
  source?: string;
  dest?: string;
  iface?: string;
  comment?: string;
  log?: string;
  "icmp-type"?: string;
  ipversion?: number;
  /** Digest of the whole rules file this rule was read from. */
  digest?: string;
}

export interface FirewallAlias {
  name: string;
  cidr: string;
  comment?: string;
  digest?: string;
}

export interface FirewallIpset {
  name: string;
  comment?: string;
  digest?: string;
}

export interface FirewallIpsetEntry {
  cidr: string;
  nomatch?: number | boolean | string;
  comment?: string;
}

export interface SecurityGroup {
  group: string;
  comment?: string;
  digest?: string;
}

export const flagOn = (v: unknown): boolean => v === 1 || v === true || v === "1";
const off = (v: unknown): boolean => v === 0 || v === false || v === "0";

/** Whether a firewall is on. The guest and cluster default to off, the node to on. */
export function firewallEnabled(opts: FirewallOptions | undefined, defaultOn = false): boolean {
  const v = opts?.enable;
  if (v === undefined || v === null || v === "") return defaultOn;
  return defaultOn ? !off(v) : flagOn(v);
}

export type PolicyDirection = "in" | "out" | "forward";
const POLICY_DEFAULT: Record<PolicyDirection, string> = { in: "DROP", out: "ACCEPT", forward: "ACCEPT" };

/** Input / output policy, filling in the Proxmox default when the key is absent. */
export function firewallPolicy(opts: FirewallOptions | undefined, dir: PolicyDirection): { value: string; isDefault: boolean } {
  const v = opts?.[`policy_${dir}`];
  if (typeof v === "string" && v) return { value: v.toUpperCase(), isDefault: false };
  return { value: POLICY_DEFAULT[dir], isDefault: true };
}

/** A rule without `enable=1` is disabled (Proxmox writes it with a leading `|`). */
export const ruleEnabled = (r: Pick<FirewallRule, "enable">): boolean => flagOn(r.enable);

/** Rules in evaluation order (the API already returns them so, but never trust it). */
export const sortRules = <T extends Pick<FirewallRule, "pos">>(rules: readonly T[]): T[] =>
  [...rules].sort((a, b) => a.pos - b.pos);

/** Short direction label for the rule list. */
export function ruleDirection(type: string | undefined): string {
  switch ((type ?? "").toLowerCase()) {
    case "in":
      return "IN";
    case "out":
      return "OUT";
    case "forward":
      return "FWD";
    case "group":
      return "GROUP";
    default:
      return type ? type.toUpperCase() : "?";
  }
}

/** Long direction label for the rule detail sheet. */
export function ruleDirectionLong(type: string | undefined): string {
  switch ((type ?? "").toLowerCase()) {
    case "in":
      return "Incoming";
    case "out":
      return "Outgoing";
    case "forward":
      return "Forwarded";
    case "group":
      return "Security group";
    default:
      return type ?? "Unknown";
  }
}

export const isGroupRule = (r: Pick<FirewallRule, "type">): boolean => r.type?.toLowerCase() === "group";

/** Colour of an action. Status is never colour alone: the action word is always shown. */
export function actionTone(action: string | undefined): Tone {
  switch ((action ?? "").toUpperCase()) {
    case "ACCEPT":
      return "ok";
    case "DROP":
      return "err";
    case "REJECT":
      return "warn";
    default:
      return "accent";
  }
}

/** What traffic a rule matches: "SSH", "tcp 80,443", "icmp echo-request", "any". */
export function ruleMatch(r: FirewallRule): string {
  if (isGroupRule(r)) return `group ${r.action}`;
  const parts: string[] = [];
  if (r.macro) parts.push(r.macro);
  if (r.proto) parts.push(r.proto.toLowerCase());
  if (r["icmp-type"]) parts.push(r["icmp-type"]);
  if (r.dport) parts.push(r.proto || r.macro ? r.dport : `port ${r.dport}`);
  if (r.sport) parts.push(`from port ${r.sport}`);
  return parts.length ? parts.join(" ") : "any";
}

/** Proxmox address syntax made readable: "+name" is an IP set, "dc/" and "guest/" scope it. */
export function formatAddress(a: string | undefined): string {
  if (!a) return "any";
  return a.replace(/\s*,\s*/g, ", ");
}

/** Source and destination of a rule in one line, or undefined when both are "any". */
export function ruleAddresses(r: Pick<FirewallRule, "source" | "dest" | "iface">): string | undefined {
  const parts: string[] = [];
  if (r.source || r.dest) parts.push(`${formatAddress(r.source)} → ${formatAddress(r.dest)}`);
  if (r.iface) parts.push(`on ${r.iface}`);
  return parts.length ? parts.join(" ") : undefined;
}

/** Security groups the rules pull in, in the order of first use. */
export function referencedGroups(rules: readonly FirewallRule[]): string[] {
  const seen: string[] = [];
  for (const r of sortRules(rules)) if (isGroupRule(r) && r.action && !seen.includes(r.action)) seen.push(r.action);
  return seen;
}

/** The `netN` keys of a guest config, in interface order. */
export function netKeys(config: Record<string, unknown>): string[] {
  return Object.keys(config)
    .filter((k) => /^net\d+$/.test(k))
    .sort((a, b) => Number(a.slice(3)) - Number(b.slice(3)));
}

/** The guest's NICs that do not set `firewall=1`: the guest firewall does not filter them. */
export function nicsWithoutFirewall(config: Record<string, unknown> | undefined): ParsedNet[] {
  if (!config) return [];
  return netKeys(config)
    .map((k) => parseNet(k, config[k]))
    .filter((n) => n.firewall !== true);
}

/** "net0 (eth0)" for a container, "net0" for a VM. */
export const nicLabel = (n: Pick<ParsedNet, "key" | "name">): string => (n.name ? `${n.key} (${n.name})` : n.key);

/** One read a warning depends on: a TanStack query result fits. */
interface Read<T> {
  data: T | undefined;
  /** When it last failed, 0 if never. `isError` will not do: asking again clears it
   *  while there is no data. */
  errorUpdatedAt: number;
}

/** What keeps a block on a guest from applying. A read with nothing cached is named in
 *  `unread` once it has failed and sets `checking` until then, so silence never stands
 *  for either. */
export function blockWarnings(
  guest: Read<FirewallOptions>,
  datacenter: Read<FirewallOptions>,
  config: Read<Record<string, unknown>>,
): { guestOff: boolean; datacenterOff: boolean; unfiltered: ParsedNet[]; unread: string[]; checking: boolean } {
  const failed = (r: Read<unknown>) => !r.data && r.errorUpdatedAt > 0;
  return {
    guestOff: !!guest.data && !firewallEnabled(guest.data),
    datacenterOff: !!datacenter.data && !firewallEnabled(datacenter.data),
    unfiltered: nicsWithoutFirewall(config.data),
    unread: [failed(guest) && "the guest firewall", failed(datacenter) && "the datacenter firewall", failed(config) && "the network devices"].filter(
      (x) => x !== false,
    ),
    checking: [guest, datacenter, config].some((r) => !r.data && !failed(r)),
  };
}

/** Short count summary for a rule list header: "4 rules · 1 disabled". */
export function rulesSummary(rules: readonly FirewallRule[]): string {
  const disabled = rules.filter((r) => !ruleEnabled(r)).length;
  const base = `${rules.length} ${rules.length === 1 ? "rule" : "rules"}`;
  return disabled ? `${base} · ${disabled} disabled` : base;
}
