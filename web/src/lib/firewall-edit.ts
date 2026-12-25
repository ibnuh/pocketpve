/** Guest firewall writes, pure part: the rule form (validation, request bodies), the
 *  "block this IP" helpers and the checks for alias / IP set names and entries.
 *
 *  PVE behaviour this relies on (checked on PVE 9.2):
 *  - `POST .../firewall/rules` without `enable` creates a DISABLED rule and without `pos`
 *    inserts at position 0, so both are always sent.
 *  - `PUT .../rules/<pos>` leaves keys it is not sent untouched: clearing one needs
 *    `delete=key1,key2`.
 *  - `PUT .../rules/<pos> moveto=N` inserts the rule before the rule that was at N, counted
 *    before it is taken out: one up is `pos - 1`, one down is `pos + 2`.
 *  - A non-empty IP set cannot be deleted; its entries go first. */
import type { Params } from "./api.ts";
import type { FirewallRule } from "./firewall.ts";

export type RuleDirection = "in" | "out";
export type RuleAction = "ACCEPT" | "DROP" | "REJECT";
export type RuleMatchMode = "macro" | "proto";

export const RULE_ACTIONS: readonly RuleAction[] = ["ACCEPT", "DROP", "REJECT"];
export const LOG_LEVELS = ["nolog", "emerg", "alert", "crit", "err", "warning", "notice", "info", "debug"] as const;
/** Protocols offered in the form ("" is any). PVE takes any name from /etc/protocols too. */
export const PROTOCOLS = ["", "tcp", "udp", "icmp", "ipv6-icmp", "sctp", "dccp", "gre", "esp", "ah"] as const;
/** Protocols that have ports: dport / sport only make sense with these. */
export const PORT_PROTOCOLS = ["tcp", "udp", "sctp", "dccp", "udplite"];

export interface RuleForm {
  type: RuleDirection;
  action: RuleAction;
  mode: RuleMatchMode;
  macro: string;
  proto: string;
  dport: string;
  sport: string;
  icmpType: string;
  source: string;
  dest: string;
  /** "" (any) or netN. */
  iface: string;
  log: string;
  comment: string;
  enable: boolean;
}

export type RuleFormErrors = Partial<Record<keyof RuleForm, string>>;

export const EMPTY_RULE_FORM: RuleForm = {
  type: "in",
  action: "ACCEPT",
  mode: "proto",
  macro: "",
  proto: "tcp",
  dport: "",
  sport: "",
  icmpType: "",
  source: "",
  dest: "",
  iface: "",
  log: "nolog",
  comment: "",
  enable: true,
};

const str = (v: unknown): string => (v === undefined || v === null ? "" : String(v));
const asAction = (v: string): RuleAction => {
  const u = v.toUpperCase();
  return (RULE_ACTIONS as readonly string[]).includes(u) ? (u as RuleAction) : "ACCEPT";
};

/** A rule as read from PVE, as form values (a new rule when `r` is undefined). */
export function ruleToForm(r?: FirewallRule): RuleForm {
  if (!r) return { ...EMPTY_RULE_FORM };
  return {
    type: r.type?.toLowerCase() === "out" ? "out" : "in",
    action: asAction(str(r.action)),
    mode: r.macro ? "macro" : "proto",
    macro: str(r.macro),
    proto: str(r.proto).toLowerCase(),
    dport: str(r.dport),
    sport: str(r.sport),
    icmpType: str(r["icmp-type"]),
    source: str(r.source),
    dest: str(r.dest),
    iface: str(r.iface),
    log: r.log ? str(r.log) : "nolog",
    comment: str(r.comment),
    enable: r.enable === 1 || r.enable === "1",
  };
}

// --- addresses ------------------------------------------------------------------------------

const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

export function isIpv4(s: string): boolean {
  return IPV4.test(s);
}

export function isIpv6(s: string): boolean {
  if (!s.includes(":") || /[^0-9a-fA-F:.]/.test(s)) return false;
  let body = s;
  let groupsFromV4 = 0;
  // An embedded IPv4 tail ("::ffff:192.0.2.1") counts as two groups.
  const lastColon = s.lastIndexOf(":");
  if (s.slice(lastColon + 1).includes(".")) {
    if (!isIpv4(s.slice(lastColon + 1))) return false;
    body = `${s.slice(0, lastColon + 1)}0`;
    groupsFromV4 = 1;
  }
  const doubles = body.split("::").length - 1;
  if (doubles > 1) return false;
  const groups = body.split(":");
  if (doubles === 0) {
    if (groups.length + groupsFromV4 !== 8) return false;
    return groups.every((g) => /^[0-9a-fA-F]{1,4}$/.test(g));
  }
  const [head = "", tail = ""] = body.split("::");
  const parts = [...(head ? head.split(":") : []), ...(tail ? tail.split(":") : [])];
  if (parts.length + groupsFromV4 > 7) return false;
  return parts.every((g) => /^[0-9a-fA-F]{1,4}$/.test(g));
}

/** A single IPv4/IPv6 address or CIDR ("203.0.113.7", "10.0.0.0/8", "2001:db8::/32"). */
export function isIpOrCidr(s: string): boolean {
  const [ip = "", prefix, extra] = s.split("/");
  if (extra !== undefined) return false;
  const v4 = isIpv4(ip);
  const v6 = !v4 && isIpv6(ip);
  if (!v4 && !v6) return false;
  if (prefix === undefined) return true;
  if (!/^\d{1,3}$/.test(prefix)) return false;
  return Number(prefix) <= (v4 ? 32 : 128);
}

/** Alias and IP set names (PVE: `[A-Za-z][A-Za-z0-9\-\_]+`). */
export const isFirewallName = (s: string): boolean => /^[A-Za-z][A-Za-z0-9_-]+$/.test(s);

/** Why one entry of a source/destination is not valid, or undefined when it is. */
function addressEntryError(e: string): string | undefined {
  if (!e) return "Empty entry in the list";
  if (isIpOrCidr(e)) return undefined;
  const range = e.split("-");
  if (range.length === 2 && range.every((x) => isIpv4(x) || isIpv6(x))) {
    if (isIpv4(range[0]!) !== isIpv4(range[1]!)) return `${e}: both ends of a range must be the same IP version`;
    return undefined;
  }
  const name = e.replace(/^(dc|guest)\//, "");
  if (isFirewallName(name)) return undefined;
  return `${e} is not an IP, CIDR, range or alias`;
}

/** Source / destination: empty (any), "+ipset" (alone), or a comma list of IPs, CIDRs,
 *  ranges and alias names. Returns the error text, or undefined when valid. */
export function addressError(value: string): string | undefined {
  const v = value.trim();
  if (!v) return undefined;
  if (v.includes("+") && (!v.startsWith("+") || v.includes(","))) return "An IP set (+name) cannot be combined with other addresses";
  if (v.startsWith("+")) {
    const name = v.slice(1).replace(/^(dc|guest)\//, "");
    return isFirewallName(name) ? undefined : "An IP set is written +name (letters, digits, - and _)";
  }
  const parts = v.split(",").map((p) => p.trim());
  for (const p of parts) {
    const err = addressEntryError(p);
    if (err) return err;
  }
  return undefined;
}

/** Ports: a comma list of numbers (0-65535), ranges "a:b" and service names ("ssh"). */
export function portsError(value: string): string | undefined {
  const v = value.trim();
  if (!v) return undefined;
  for (const raw of v.split(",")) {
    const p = raw.trim();
    if (!p) return "Empty entry in the list";
    if (/^[a-z][a-z0-9-]*$/i.test(p)) continue;
    const m = /^(\d{1,5})(?::(\d{1,5}))?$/.exec(p);
    if (!m) return `${p} is not a port, a range like 8000:8100 or a service name`;
    const a = Number(m[1]);
    const b = m[2] === undefined ? a : Number(m[2]);
    if (a > 65535 || b > 65535) return `${p}: ports go up to 65535`;
    if (b < a) return `${p}: the range runs backwards`;
  }
  return undefined;
}

const COMMENT_MAX = 400;

/** Field errors of the form; an empty object means it can be sent. `macros` (when known)
 *  are the names from `GET cluster/firewall/macros`; `nics` the guest's netN keys. */
export function validateRuleForm(
  f: RuleForm,
  opts: { macros?: readonly string[] | undefined; nics?: readonly string[] | undefined; original?: FirewallRule | undefined } = {},
): RuleFormErrors {
  const e: RuleFormErrors = {};
  if (f.type !== "in" && f.type !== "out") e.type = "Pick a direction";
  if (!(RULE_ACTIONS as readonly string[]).includes(f.action)) e.action = "Pick an action";
  if (f.mode === "macro") {
    if (!f.macro) e.macro = "Pick a macro";
    else if (opts.macros && opts.macros.length && !opts.macros.includes(f.macro)) e.macro = `Unknown macro ${f.macro}`;
  } else {
    const proto = f.proto.trim().toLowerCase();
    if (proto && !/^[a-z0-9][a-z0-9.+_-]*$/.test(proto)) e.proto = "Not a protocol name or number";
    const ported = PORT_PROTOCOLS.includes(proto);
    if (f.dport.trim()) e.dport = ported ? portsError(f.dport) : "Ports need TCP, UDP, SCTP or DCCP";
    if (f.sport.trim()) e.sport = ported ? portsError(f.sport) : "Ports need TCP, UDP, SCTP or DCCP";
    if (f.icmpType.trim()) {
      if (proto !== "icmp" && proto !== "ipv6-icmp" && proto !== "icmpv6") e.icmpType = "An ICMP type needs protocol icmp or ipv6-icmp";
      else if (!/^[a-z0-9-]+$/i.test(f.icmpType.trim())) e.icmpType = "Not an ICMP type (e.g. echo-request or 8)";
    }
  }
  e.source = addressError(f.source);
  e.dest = addressError(f.dest);
  if (f.iface && !/^net\d+$/.test(f.iface)) e.iface = "Interface is netN";
  else if (f.iface && opts.nics && !opts.nics.includes(f.iface) && f.iface !== opts.original?.iface) e.iface = `This guest has no ${f.iface}`;
  if (!(LOG_LEVELS as readonly string[]).includes(f.log)) e.log = "Pick a log level";
  if (f.comment.length > COMMENT_MAX) e.comment = `At most ${COMMENT_MAX} characters`;
  if (/[\r\n]/.test(f.comment)) e.comment = "One line only";
  for (const k of Object.keys(e) as (keyof RuleForm)[]) if (e[k] === undefined) delete e[k];
  return e;
}

/** The rule's fields as PVE keys, with "" for what the form leaves empty. */
function ruleFields(f: RuleForm): Record<string, string | number> {
  const macro = f.mode === "macro";
  const proto = macro ? "" : f.proto.trim().toLowerCase();
  const ported = PORT_PROTOCOLS.includes(proto);
  const icmp = proto === "icmp" || proto === "ipv6-icmp" || proto === "icmpv6";
  const list = (s: string) =>
    s
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean)
      .join(",");
  return {
    type: f.type,
    action: f.action,
    enable: f.enable ? 1 : 0,
    macro: macro ? f.macro : "",
    proto,
    dport: ported ? list(f.dport) : "",
    sport: ported ? list(f.sport) : "",
    "icmp-type": icmp ? f.icmpType.trim() : "",
    source: list(f.source),
    dest: list(f.dest),
    iface: f.iface,
    log: f.log === "nolog" ? "" : f.log,
    comment: f.comment.trim(),
  };
}

/** Body of `POST .../firewall/rules`: a new rule at `pos` (default the top). */
export function ruleCreateBody(f: RuleForm, digest: string | undefined, pos = 0): Params {
  const body: Params = { pos };
  for (const [k, v] of Object.entries(ruleFields(f))) if (v !== "") body[k] = v;
  if (digest) body.digest = digest;
  return body;
}

const CLEARABLE = ["macro", "proto", "dport", "sport", "icmp-type", "source", "dest", "iface", "log", "comment"] as const;

/** Body of `PUT .../firewall/rules/<pos>`: what changed, plus `delete=` for the fields the
 *  form emptied that the rule had. Undefined when nothing changed. */
export function ruleUpdateBody(f: RuleForm, original: FirewallRule): Params | undefined {
  const next = ruleFields(f);
  const body: Params = {};
  const del: string[] = [];
  const before = ruleFields(ruleToForm(original));
  for (const [k, v] of Object.entries(next)) {
    if (v === "") {
      // A macro rule may carry ports set elsewhere: the form does not show them, so it keeps them.
      if ((k === "dport" || k === "sport") && f.mode === "macro" && original.macro === f.macro) continue;
      if ((CLEARABLE as readonly string[]).includes(k) && str((original as unknown as Record<string, unknown>)[k]) !== "") del.push(k);
      continue;
    }
    if (String(v) !== String(before[k])) body[k] = v;
  }
  // A rule written as "log nolog" by hand is the same as no log key.
  if (del.includes("log") && original.log === "nolog") del.splice(del.indexOf("log"), 1);
  if (del.length) body.delete = del.join(",");
  if (Object.keys(body).length === 0) return undefined;
  if (original.digest) body.digest = original.digest;
  return body;
}

/** Body of a move: one place up or down. Undefined when the rule is already at that end. */
export function moveBody(rule: Pick<FirewallRule, "pos" | "digest">, dir: "up" | "down", count: number): Params | undefined {
  const pos = Number(rule.pos);
  if (dir === "up" && pos <= 0) return undefined;
  if (dir === "down" && pos >= count - 1) return undefined;
  const body: Params = { moveto: dir === "up" ? pos - 1 : pos + 2 };
  if (rule.digest) body.digest = rule.digest;
  return body;
}

// --- block this IP --------------------------------------------------------------------------

/** Name of the guest-level IP set the "block" action fills. */
export const BLOCK_SET = "blocked";

const pad = (n: number) => String(n).padStart(2, "0");
/** "Blocked from PocketPVE 2026-11-20" (local date). */
export function blockComment(d: Date): string {
  return `Blocked from PocketPVE ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** What may be blocked: one IPv4/IPv6 address or CIDR, never everything. */
export function blockTargetError(value: string): string | undefined {
  const v = value.trim();
  if (!v) return "Enter an IP address or CIDR";
  if (!isIpOrCidr(v)) return "Not an IP address or CIDR (e.g. 203.0.113.7 or 203.0.113.0/24)";
  const prefix = v.split("/")[1];
  if (prefix !== undefined && Number(prefix) === 0) return "A /0 would block everything";
  return undefined;
}

/** `POST .../firewall/rules` body: DROP incoming from `cidr`, enabled, at the top. */
export function blockRuleBody(cidr: string, comment: string, digest: string | undefined): Params {
  const body: Params = { pos: 0, type: "in", action: "DROP", source: cidr.trim(), enable: 1, comment };
  if (digest) body.digest = digest;
  return body;
}

/** "203.0.113.7" and "203.0.113.7/32" are the same entry. */
export function sameCidr(a: string, b: string): boolean {
  const norm = (s: string) => {
    const t = s.trim().toLowerCase();
    if (t.endsWith("/32") && isIpv4(t.slice(0, -3))) return t.slice(0, -3);
    if (t.endsWith("/128") && isIpv6(t.slice(0, -4))) return t.slice(0, -4);
    return t;
  };
  return norm(a) === norm(b);
}

/** A network as its first and last address. */
interface Net {
  family: 4 | 6;
  first: bigint;
  last: bigint;
}

const v4Value = (s: string): bigint => s.split(".").reduce((n, o) => n * 256n + BigInt(o), 0n);

function v6Value(s: string): bigint {
  // An embedded IPv4 tail is two groups.
  const tail = s.slice(s.lastIndexOf(":") + 1);
  let text = s;
  if (tail.includes(".")) {
    const v = v4Value(tail);
    text = `${s.slice(0, -tail.length)}${(v >> 16n).toString(16)}:${(v & 0xffffn).toString(16)}`;
  }
  const [head = "", rest] = text.split("::");
  const left = head ? head.split(":") : [];
  const right = rest ? rest.split(":") : [];
  const gap = rest === undefined ? [] : new Array<string>(8 - left.length - right.length).fill("0");
  return [...left, ...gap, ...right].reduce((n, g) => (n << 16n) + BigInt(`0x${g}`), 0n);
}

/** An address, CIDR or "first-last" range; undefined for a name (alias, IP set). */
function netOf(value: string): Net | undefined {
  const v = value.trim();
  const range = v.split("-");
  if (range.length === 2) {
    const [a, b] = [netOf(range[0]!), netOf(range[1]!)];
    return a && b && a.family === b.family ? { family: a.family, first: a.first, last: b.last } : undefined;
  }
  if (!isIpOrCidr(v)) return undefined;
  const [ip = "", prefix] = v.split("/");
  const family = isIpv4(ip) ? 4 : 6;
  const bits = family === 4 ? 32 : 128;
  const host = (1n << BigInt(bits - Number(prefix ?? bits))) - 1n;
  const at = family === 4 ? v4Value(ip) : v6Value(ip);
  return { family, first: at - (at & host), last: at | host };
}

/** Is every address of `inner` in `outer`? False when either is not an address. */
export function cidrContains(outer: string, inner: string): boolean {
  const [o, i] = [netOf(outer), netOf(inner)];
  return !!o && !!i && o.family === i.family && o.first <= i.first && i.last <= o.last;
}

const enabled = (r: FirewallRule): boolean => r.enable === 1 || r.enable === "1";
const incoming = (r: FirewallRule): boolean => r.type?.toLowerCase() === "in";
const drops = (r: FirewallRule): boolean => incoming(r) && ["DROP", "REJECT"].includes(r.action?.toUpperCase());
/** Drops whatever the source sends: no destination, interface, port, protocol or macro. */
const dropsAll = (r: FirewallRule): boolean => drops(r) && !r.dest && !r.iface && !r.dport && !r.sport && !r.proto && !r.macro && !r["icmp-type"];

/** Could this enabled rule let something from `cidr` in? A security group or a name we cannot
 *  see into counts as yes. */
function mayAccept(r: FirewallRule, cidr: string): boolean {
  if (r.type?.toLowerCase() === "group") return true;
  if (!incoming(r) || r.action?.toUpperCase() !== "ACCEPT") return false;
  const target = netOf(cidr);
  if (!r.source?.trim() || !target) return true;
  return r.source.split(",").some((part) => {
    const n = netOf(part);
    return !n || (n.family === target.family && n.first <= target.last && target.first <= n.last);
  });
}

/** The first rule that `counts`, unless a rule before it could accept the address. */
function firstInTime(rules: readonly FirewallRule[], cidr: string, counts: (r: FirewallRule) => boolean): FirewallRule | undefined {
  for (const r of [...rules].sort((a, b) => Number(a.pos) - Number(b.pos))) {
    if (counts(r)) return r;
    if (enabled(r) && mayAccept(r, cidr)) return undefined;
  }
  return undefined;
}

const dropsSet = (r: FirewallRule): boolean => dropsAll(r) && [`+${BLOCK_SET}`, `+guest/${BLOCK_SET}`].includes(r.source?.trim() ?? "");
const sourceCovers = (r: FirewallRule, cidr: string): boolean => !!r.source?.split(",").some((part) => cidrContains(part, cidr));

/** The rule that blocks all incoming traffic from `cidr` as the rules stand. */
export const findBlockRule = (rules: readonly FirewallRule[], cidr: string): FirewallRule | undefined =>
  firstInTime(rules, cidr, (r) => enabled(r) && dropsAll(r) && sourceCovers(r, cidr));

/** A rule for exactly `cidr` that would block it once switched on. */
export const findDisabledBlockRule = (rules: readonly FirewallRule[], cidr: string): FirewallRule | undefined =>
  firstInTime(rules, cidr, (r) => !enabled(r) && dropsAll(r) && sameCidr(r.source ?? "", cidr));

/** The rule that drops the `blocked` set ("+blocked" or "+guest/blocked") for `cidr`. */
export const findBlockSetRule = (rules: readonly FirewallRule[], cidr: string): FirewallRule | undefined =>
  firstInTime(rules, cidr, (r) => enabled(r) && dropsSet(r));

export const findDisabledBlockSetRule = (rules: readonly FirewallRule[], cidr: string): FirewallRule | undefined =>
  firstInTime(rules, cidr, (r) => !enabled(r) && dropsSet(r));

/** Is there an incoming DROP or REJECT naming exactly this source, working or not? */
export const hasDropFor = (rules: readonly FirewallRule[], source: string): boolean =>
  rules.some((r) => drops(r) && sameCidr(r.source ?? "", source));

/** What `blockIp` did. */
export interface BlockResult {
  /** It was already there: the rule or the set entry. Nothing about it was written. */
  already: boolean;
  createdSet: boolean;
  createdRule: boolean;
  enabledRule: boolean;
  /** A rule was added although one for this source exists, because that one did not block it. */
  passedOver: boolean;
  /** The source of the rule that already blocks the address. */
  by?: string;
  /** The set entry excluded the address (nomatch) and was replaced. */
  replaced: boolean;
  /** Excluded entries inside the blocked network: these still get through. */
  excluded: string[];
}

export const NO_BLOCK: BlockResult = { already: false, createdSet: false, createdRule: false, enabledRule: false, passedOver: false, replaced: false, excluded: [] };

/** What to tell the owner beyond "done"; undefined when a plain block was made. */
export function blockMessage(res: BlockResult, cidr: string, method: "rule" | "ipset"): { title: string; detail?: string } | undefined {
  const notes: string[] = [];
  let title: string | undefined;
  if (method === "rule") {
    if (res.already) title = res.by && !sameCidr(res.by, cidr) ? `${cidr} is already blocked by a rule for ${res.by}` : `${cidr} is already blocked by a rule`;
    else if (res.enabledRule) title = `Switched on the existing rule for ${cidr}`;
    else if (res.passedOver) {
      title = `Added a new rule for ${cidr}`;
      notes.push("The rule already there did not block it.");
    }
  } else {
    if (res.already) title = `${cidr} was already in ${BLOCK_SET}`;
    else if (res.replaced) title = `${cidr} is no longer excluded from ${BLOCK_SET}`;
    if (res.already && res.createdRule) notes.push(`Nothing blocked the set, so a DROP rule for it was added at the top.`);
    if (res.already && res.enabledRule) notes.push("The set's DROP rule was off and is now on.");
    if (res.excluded.length) {
      title ??= `Added ${cidr} to ${BLOCK_SET}`;
      notes.push(`Still allowed, excluded in the set: ${res.excluded.join(", ")}.`);
    }
  }
  return title ? { title, ...(notes.length ? { detail: notes.join(" ") } : {}) } : undefined;
}
