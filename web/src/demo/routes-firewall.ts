/** Firewall: the guest firewall is stateful (options, rules, IP sets, aliases); the node and
 *  datacenter firewall are read-only, as in PocketPVE. Logs are computed from the clock. */
import type { DemoFw, DemoFwRule } from "./extras-model.ts";
import { digestOf, fwDate, hashUnit, nodeOf, pick } from "./extras-util.ts";
import type { DemoGuest } from "./model.ts";
import { HttpError, bool, num, str } from "./router.ts";
import type { Ctx, Router } from "./router.ts";

const DAY = 86_400_000;
const STALE = "detected modified configuration - file changed by other user? Try again.";

export const MACROS: { macro: string; descr: string }[] = [
  ["Amanda", "Amanda Backup"],
  ["BGP", "Border Gateway Protocol traffic"],
  ["Ceph", "Ceph Storage Cluster traffic (Ceph Monitors, OSD & MDS Daemons)"],
  ["DHCPfwd", "Forwarded DHCP traffic"],
  ["DNS", "Domain Name System traffic (upd and tcp)"],
  ["FTP", "File Transfer Protocol"],
  ["Git", "Git distributed revision control traffic"],
  ["HTTP", "Hypertext Transfer Protocol (WWW)"],
  ["HTTPS", "Hypertext Transfer Protocol (WWW) over SSL"],
  ["ICMP", "Internet Control Message Protocol"],
  ["IMAP", "Internet Message Access Protocol"],
  ["IMAPS", "Internet Message Access Protocol over SSL"],
  ["MySQL", "MySQL server"],
  ["NFS", "Network File System (NFS) traffic"],
  ["NTP", "Network Time Protocol (ntpd)"],
  ["Ping", "ICMP echo request"],
  ["PostgreSQL", "PostgreSQL server"],
  ["RDP", "Microsoft Remote Desktop Protocol traffic"],
  ["SMB", "Microsoft SMB traffic"],
  ["SMTP", "Simple Mail Transfer Protocol"],
  ["SNMP", "Simple Network Management Protocol"],
  ["SSH", "Secure shell traffic"],
  ["Syslog", "Syslog protocol (RFC 5424) traffic"],
  ["Telnet", "Telnet traffic"],
  ["VNC", "VNC traffic for VNC display's 0 - 99"],
  ["Web", "WWW traffic (HTTP and HTTPS)"],
].map(([macro, descr]) => ({ macro: macro!, descr: descr! }));

const DC_ALIASES = [
  { name: "lan", cidr: "10.20.0.0/24", comment: "Home LAN" },
  { name: "nas", cidr: "10.20.0.10", comment: "TrueNAS" },
  { name: "vpn", cidr: "10.66.0.0/24", comment: "WireGuard clients" },
];
const DC_IPSETS = [{ name: "management", comment: "Hosts allowed to reach the web UI and SSH", entries: [{ cidr: "10.20.0.0/24" }, { cidr: "10.66.0.0/24", comment: "VPN" }] }];

// --- guest scope ------------------------------------------------------------------------------

function guestOf(c: Ctx): DemoGuest {
  const type = c.p.type;
  if (type !== "qemu" && type !== "lxc") throw new HttpError(501, `Method 'GET /nodes/${c.p.node}/${type}' not implemented`);
  const vmid = Number(c.p.vmid);
  const g = c.host.guests.find((x) => x.type === type && x.vmid === vmid);
  if (!g) throw new HttpError(500, `Configuration file 'nodes/${c.p.node}/${type === "qemu" ? "qemu-server" : "lxc"}/${c.p.vmid}.conf' does not exist`);
  return g;
}

const emptyFw = (): DemoFw => ({ options: {}, rules: [], ipsets: [], aliases: [] });

/** The guest's firewall for reading (a default one when it never had any). */
function readFw(c: Ctx): DemoFw {
  const g = guestOf(c);
  return c.host.x.fw[`${g.type}/${g.vmid}`] ?? emptyFw();
}

/** The guest's firewall for a write: checks protection and the digest, creates it on demand. */
function writeFw(c: Ctx, checkDigest = true): DemoFw {
  const g = guestOf(c);
  if (c.host.protectedVmids.includes(g.vmid)) throw new HttpError(403, `Guest ${g.vmid} is protected on this server (PROTECTED_VMIDS)`);
  const key = `${g.type}/${g.vmid}`;
  const fw = (c.host.x.fw[key] ??= emptyFw());
  const digest = str(c.body.digest);
  if (checkDigest && digest && digest !== digestOf(fw)) throw new HttpError(500, STALE);
  return fw;
}

const RULE_KEYS = ["type", "action", "macro", "proto", "dport", "sport", "source", "dest", "iface", "comment", "log", "icmp-type"] as const;

function setRuleFields(r: DemoFwRule, body: Record<string, unknown>): void {
  const t = r as unknown as Record<string, unknown>;
  for (const k of RULE_KEYS) {
    const v = str(body[k]);
    if (v !== undefined && v !== "") t[k] = v;
  }
  if (body.enable !== undefined) r.enable = bool(body.enable) ? 1 : 0;
  for (const d of (str(body.delete) ?? "").split(",").map((s) => s.trim()).filter(Boolean)) delete t[d];
}

function validateRule(r: DemoFwRule, fw: DemoFw): void {
  const errors: Record<string, string> = {};
  if (!["in", "out", "forward", "group"].includes(r.type)) errors.type = "value 'x' does not have a value in the enumeration 'in, out, forward, group'".replace("x", r.type ?? "");
  if (!r.action) errors.action = "property is missing and it is not optional";
  else if (r.type !== "group" && !["ACCEPT", "DROP", "REJECT"].includes(r.action)) errors.action = `value does not match the regex pattern`;
  if (r.macro && !MACROS.some((m) => m.macro === r.macro)) errors.macro = `unknown macro '${r.macro}'`;
  for (const k of ["source", "dest"] as const) {
    const v = r[k];
    if (!v) continue;
    if (v.startsWith("+")) {
      const name = v.slice(1).replace(/^(guest|dc)\//, "");
      if (!fw.ipsets.some((s) => s.name === name) && !DC_IPSETS.some((s) => s.name === name)) errors[k] = `no such ipset '${name}'`;
    } else if (/^[A-Za-z]/.test(v)) {
      const name = v.replace(/^(guest|dc)\//, "");
      if (!fw.aliases.some((a) => a.name === name) && !DC_ALIASES.some((a) => a.name === name)) errors[k] = `no such alias '${name}'`;
    } else if (!/^[0-9a-fA-F:.,/\-\s]+$/.test(v)) errors[k] = "invalid IP address or network";
  }
  if ((r.dport || r.sport) && !r.proto && !r.macro) errors.proto = "missing property - 'proto' is required with ports";
  if (Object.keys(errors).length) throw new HttpError(400, "Parameter verification failed.", errors);
}

function ruleList(fw: DemoFw) {
  const digest = digestOf(fw);
  return fw.rules.map((r, pos) => ({ ...r, pos, digest, ipversion: r.source?.includes(":") ? 6 : undefined }));
}

function rulePos(c: Ctx, fw: DemoFw): number {
  const pos = Number(c.p.pos);
  if (!Number.isInteger(pos) || pos < 0 || pos >= fw.rules.length) throw new HttpError(400, "no rule at position " + c.p.pos);
  return pos;
}

function validName(name: string, what: string): void {
  if (!/^[A-Za-z][A-Za-z0-9_-]+$/.test(name)) throw new HttpError(400, "Parameter verification failed.", { name: `invalid ${what} name '${name}'` });
}

function validCidr(cidr: string): void {
  if (!/^(\d{1,3}(\.\d{1,3}){3}(\/\d{1,2})?|[0-9a-fA-F:]+(\/\d{1,3})?)$/.test(cidr)) throw new HttpError(400, "Parameter verification failed.", { cidr: `value does not look like a valid CIDR network` });
}

// --- logs -------------------------------------------------------------------------------------

const CHAINS_GUEST = (vmid: number, type: string) => [`${type === "qemu" ? "tap" : "veth"}${vmid}i0-IN`, `${type === "qemu" ? "tap" : "veth"}${vmid}i0-OUT`];
const PROTO = ["TCP", "UDP", "TCP", "ICMP", "TCP"];
const ACTS = ["DROP", "ACCEPT", "ACCEPT", "REJECT", "DROP"];

function fwRow(n: number, at: number, vmid: number, chain: string): { n: number; t: string } {
  const u = hashUnit(n, vmid, 11);
  const action = pick(ACTS, hashUnit(n, vmid, 1));
  const proto = pick(PROTO, hashUnit(n, vmid, 2));
  const src = u < 0.6 ? `203.0.113.${1 + Math.floor(hashUnit(n, 3) * 250)}` : u < 0.85 ? `198.51.100.${1 + Math.floor(hashUnit(n, 4) * 250)}` : `10.20.0.${2 + Math.floor(hashUnit(n, 5) * 200)}`;
  const dst = `10.20.0.${vmid % 250 || 2}`;
  const id = Math.floor(hashUnit(n, 6) * 65000);
  const dpt = pick([22, 80, 443, 53, 3389, 8006, 8080, 25, 23, 5900], hashUnit(n, vmid, 7));
  const spt = 1024 + Math.floor(hashUnit(n, 8) * 60000);
  const packet =
    proto === "ICMP"
      ? `IN=vmbr0 OUT= SRC=${src} DST=${dst} LEN=84 TOS=0x00 PREC=0x00 TTL=57 ID=${id} PROTO=ICMP TYPE=8 CODE=0`
      : `IN=vmbr0 OUT= MAC=bc:24:11:00:00:01 SRC=${src} DST=${dst} LEN=60 TOS=0x00 PREC=0x00 TTL=52 ID=${id} PROTO=${proto} SPT=${spt} DPT=${dpt}${proto === "TCP" ? " WINDOW=64240 RES=0x00 SYN URGP=0" : " LEN=40"}`;
  const tz = -new Date(at).getTimezoneOffset();
  const zone = `${tz >= 0 ? "+" : "-"}${String(Math.floor(Math.abs(tz) / 60)).padStart(2, "0")}${String(Math.abs(tz) % 60).padStart(2, "0")}`;
  return { n, t: `${vmid} 6 ${chain} ${fwDate(at)} ${zone} ${hashUnit(n, 12) < 0.1 ? "policy " : ""}${action}: ${packet}` };
}

/** One page of a daily log: one line every `step` ms since local midnight. */
function logPage(c: Ctx, step: number, line: (n: number, at: number) => { n: number; t: string }) {
  const d = new Date(c.now);
  d.setHours(0, 0, 0, 0);
  const dayStart = d.getTime();
  const count = Math.max(1, Math.floor((c.now - dayStart) / step));
  const start = Math.max(0, num(c.q.get("start")) ?? 0);
  const limit = Math.min(5000, Math.max(1, num(c.q.get("limit")) ?? 50));
  const rows: { n: number; t: string }[] = [];
  for (let n = start + 1; n <= Math.min(count, start + limit); n++) rows.push(line(n, dayStart + n * step));
  return rows;
}

// --- register ---------------------------------------------------------------------------------

export function registerFirewall(r: Router): void {
  const G = "pve/nodes/:node/:type/:vmid/firewall";

  r.get(`${G}/options`, (c) => {
    const fw = readFw(c);
    return { ...fw.options, digest: digestOf(fw) };
  });
  r.put(`${G}/options`, (c) => {
    const fw = writeFw(c);
    for (const [k, v] of Object.entries(c.body)) {
      if (k === "digest" || k === "delete") continue;
      fw.options[k] = typeof v === "boolean" ? (v ? 1 : 0) : (v as string | number);
    }
    for (const d of (str(c.body.delete) ?? "").split(",").filter(Boolean)) delete fw.options[d];
    return null;
  });

  r.get(`${G}/rules`, (c) => ruleList(readFw(c)));
  r.get(`${G}/rules/:pos`, (c) => {
    const fw = readFw(c);
    return ruleList(fw)[rulePos(c, fw)];
  });
  r.post(`${G}/rules`, (c) => {
    const fw = writeFw(c);
    const rule: DemoFwRule = { type: "", action: "" };
    setRuleFields(rule, c.body);
    if (rule.enable === undefined) rule.enable = 0;
    validateRule(rule, fw);
    const pos = Math.min(fw.rules.length, Math.max(0, num(c.body.pos) ?? 0));
    fw.rules.splice(pos, 0, rule);
    return null;
  });
  r.put(`${G}/rules/:pos`, (c) => {
    const fw = writeFw(c);
    const pos = rulePos(c, fw);
    const moveto = num(c.body.moveto);
    if (moveto !== undefined) {
      const [rule] = fw.rules.splice(pos, 1);
      const to = Math.max(0, Math.min(fw.rules.length, moveto > pos ? moveto - 1 : moveto));
      fw.rules.splice(to, 0, rule!);
      return null;
    }
    const rule = structuredClone(fw.rules[pos]!);
    setRuleFields(rule, c.body);
    validateRule(rule, fw);
    fw.rules[pos] = rule;
    return null;
  });
  r.del(`${G}/rules/:pos`, (c) => {
    const fw = writeFw(c);
    fw.rules.splice(rulePos(c, fw), 1);
    return null;
  });

  r.get(`${G}/ipset`, (c) => {
    const fw = readFw(c);
    const digest = digestOf(fw);
    return fw.ipsets.map((s) => ({ name: s.name, ...(s.comment ? { comment: s.comment } : {}), digest }));
  });
  r.post(`${G}/ipset`, (c) => {
    const fw = writeFw(c);
    const name = str(c.body.name) ?? "";
    validName(name, "IPSet");
    const rename = str(c.body.rename);
    if (rename) {
      const s = fw.ipsets.find((x) => x.name === rename);
      if (!s) throw new HttpError(500, `no such IPSet '${rename}'`);
      s.name = name;
      return null;
    }
    if (fw.ipsets.some((s) => s.name === name)) throw new HttpError(500, `IPSet '${name}' already exists`);
    const comment = str(c.body.comment);
    fw.ipsets.push({ name, ...(comment ? { comment } : {}), entries: [] });
    return null;
  });
  r.get(`${G}/ipset/:name`, (c) => {
    const s = readFw(c).ipsets.find((x) => x.name === c.p.name);
    if (!s) throw new HttpError(500, `no such IPSet '${c.p.name}'`);
    return s.entries.map((e) => ({ ...e }));
  });
  r.post(`${G}/ipset/:name`, (c) => {
    const fw = writeFw(c);
    const s = fw.ipsets.find((x) => x.name === c.p.name);
    if (!s) throw new HttpError(500, `no such IPSet '${c.p.name}'`);
    const cidr = (str(c.body.cidr) ?? "").trim();
    validCidr(cidr);
    if (s.entries.some((e) => e.cidr === cidr)) throw new HttpError(500, `entry '${cidr}' already exists`);
    const comment = str(c.body.comment);
    s.entries.push({ cidr, ...(comment ? { comment } : {}), ...(bool(c.body.nomatch) ? { nomatch: 1 } : {}) });
    return null;
  });
  r.del(`${G}/ipset/:name`, (c) => {
    const fw = writeFw(c);
    const s = fw.ipsets.find((x) => x.name === c.p.name);
    if (!s) throw new HttpError(500, `no such IPSet '${c.p.name}'`);
    if (s.entries.length && !bool(c.body.force)) throw new HttpError(500, `IPSet '${s.name}' is not empty`);
    fw.ipsets = fw.ipsets.filter((x) => x !== s);
    return null;
  });
  r.del(`${G}/ipset/:name/*cidr`, (c) => {
    const fw = writeFw(c);
    const s = fw.ipsets.find((x) => x.name === c.p.name);
    if (!s) throw new HttpError(500, `no such IPSet '${c.p.name}'`);
    const before = s.entries.length;
    s.entries = s.entries.filter((e) => e.cidr !== c.p.cidr);
    if (s.entries.length === before) throw new HttpError(500, `no such IP/Network '${c.p.cidr}'`);
    return null;
  });

  r.get(`${G}/aliases`, (c) => {
    const fw = readFw(c);
    const digest = digestOf(fw);
    return fw.aliases.map((a) => ({ ...a, digest }));
  });
  r.post(`${G}/aliases`, (c) => {
    const fw = writeFw(c);
    const name = str(c.body.name) ?? "";
    validName(name, "alias");
    const cidr = (str(c.body.cidr) ?? "").trim();
    validCidr(cidr);
    if (fw.aliases.some((a) => a.name.toLowerCase() === name.toLowerCase())) throw new HttpError(500, `alias '${name}' already exists`);
    const comment = str(c.body.comment);
    fw.aliases.push({ name, cidr, ...(comment ? { comment } : {}) });
    return null;
  });
  r.del(`${G}/aliases/:name`, (c) => {
    const fw = writeFw(c);
    const before = fw.aliases.length;
    fw.aliases = fw.aliases.filter((a) => a.name !== c.p.name);
    if (fw.aliases.length === before) throw new HttpError(500, `no such alias '${c.p.name}'`);
    return null;
  });

  r.get(`${G}/refs`, (c) => {
    const fw = readFw(c);
    return [
      ...fw.aliases.map((a) => ({ type: "alias", name: a.name, ref: a.name, scope: "guest", ...(a.comment ? { comment: a.comment } : {}) })),
      ...fw.ipsets.map((s) => ({ type: "ipset", name: s.name, ref: `+${s.name}`, scope: "guest", ...(s.comment ? { comment: s.comment } : {}) })),
      ...DC_ALIASES.map((a) => ({ type: "alias", name: a.name, ref: `dc/${a.name}`, scope: "dc", comment: a.comment })),
      ...DC_IPSETS.map((s) => ({ type: "ipset", name: s.name, ref: `+dc/${s.name}`, scope: "dc", comment: s.comment })),
    ];
  });
  r.get(`${G}/log`, (c) => {
    const g = guestOf(c);
    const chains = CHAINS_GUEST(g.vmid, g.type);
    const fw = c.host.x.fw[`${g.type}/${g.vmid}`];
    // A firewall that is off logs nothing, as in PVE.
    if (!fw || !(fw.options.enable === 1 || fw.options.enable === "1")) return [{ n: 1, t: "no content" }];
    return logPage(c, 20_000 + (g.vmid % 7) * 1000, (n, at) => fwRow(n, at, g.vmid, pick(chains, hashUnit(n, g.vmid, 13))));
  });

  // --- node (read-only) ---
  r.get("pve/nodes/:node/firewall/options", (c) => {
    nodeOf(c);
    return { enable: 1, log_level_in: "nolog", log_level_out: "nolog", nosmurfs: 1, tcpflags: 1, digest: digestOf(c.p.node) };
  });
  r.get("pve/nodes/:node/firewall/rules", (c) => {
    nodeOf(c);
    const digest = digestOf(["node", c.p.node]);
    return [
      { pos: 0, type: "in", action: "ACCEPT", macro: "SSH", source: "+dc/management", enable: 1, comment: "SSH from the management set", digest },
      { pos: 1, type: "in", action: "ACCEPT", proto: "tcp", dport: "8006", source: "+dc/management", enable: 1, comment: "Web UI", digest },
      { pos: 2, type: "in", action: "ACCEPT", macro: "Ping", enable: 1, digest },
      { pos: 3, type: "in", action: "ACCEPT", macro: "Ceph", source: "10.99.30.0/24", enable: c.host.id === "lab" ? 1 : 0, comment: "Ceph on the storage VLAN", digest },
    ];
  });
  r.get("pve/nodes/:node/firewall/log", (c) => {
    nodeOf(c);
    const chains = ["PVEFW-HOST-IN", "PVEFW-FORWARD", "PVEFW-INPUT", "tap101i0-IN", "veth112i0-IN"];
    return logPage(c, 6000, (n, at) => {
      const vmid = pick([0, 0, 101, 112, 111], hashUnit(n, 21));
      return fwRow(n, at, vmid, pick(chains, hashUnit(n, 22)));
    });
  });
  for (const k of ["aliases", "ipset"]) r.get(`pve/nodes/:node/firewall/${k}`, () => []);

  // --- datacenter (read-only) ---
  r.get("pve/cluster/firewall/options", () => ({ enable: 1, policy_in: "DROP", policy_out: "ACCEPT", policy_forward: "ACCEPT", ebtables: 1, log_ratelimit: "burst=5,enable=1,rate=1/second", digest: digestOf("dc-options") }));
  r.get("pve/cluster/firewall/rules", () => {
    const digest = digestOf("dc-rules");
    return [
      { pos: 0, type: "in", action: "ACCEPT", source: "+management", proto: "tcp", dport: "8006", enable: 1, comment: "Web UI from the management set", digest },
      { pos: 1, type: "group", action: "webserver", enable: 1, comment: "Shared web server rules", digest },
    ];
  });
  r.get("pve/cluster/firewall/groups", () => [{ group: "webserver", comment: "HTTP and HTTPS from anywhere", digest: digestOf("groups") }]);
  r.get("pve/cluster/firewall/groups/:group", (c) => {
    if (c.p.group !== "webserver") throw new HttpError(500, `no such security group '${c.p.group}'`);
    const digest = digestOf("group-webserver");
    return [
      { pos: 0, type: "in", action: "ACCEPT", macro: "HTTP", enable: 1, digest },
      { pos: 1, type: "in", action: "ACCEPT", macro: "HTTPS", enable: 1, digest },
    ];
  });
  r.get("pve/cluster/firewall/aliases", () => DC_ALIASES.map((a) => ({ ...a, digest: digestOf(DC_ALIASES) })));
  r.get("pve/cluster/firewall/ipset", () => DC_IPSETS.map((s) => ({ name: s.name, comment: s.comment, digest: digestOf(DC_IPSETS) })));
  r.get("pve/cluster/firewall/ipset/:name", (c) => {
    const s = DC_IPSETS.find((x) => x.name === c.p.name);
    if (!s) throw new HttpError(500, `no such IPSet '${c.p.name}'`);
    return s.entries;
  });
  r.get("pve/cluster/firewall/macros", () => MACROS);
  r.get("pve/cluster/firewall/refs", () => [
    ...DC_ALIASES.map((a) => ({ type: "alias", name: a.name, ref: a.name, scope: "dc", comment: a.comment })),
    ...DC_IPSETS.map((s) => ({ type: "ipset", name: s.name, ref: `+${s.name}`, scope: "dc", comment: s.comment })),
  ]);
  void DAY;
}
