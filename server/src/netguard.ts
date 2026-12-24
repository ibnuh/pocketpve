// The management-interface guard: PocketPVE must never cut a host off its own network.
//
// The interface that carries the node's IP (the one cluster/status reports, or the IP in
// PVE_URL), and every device below it (bridge ports, bond members, a VLAN's parent; with Open
// vSwitch also an internal port's bridge), is
// "locked": it cannot be deleted, given to another bridge or bond, or changed in any way
// except its comment. No other interface may take an address inside the management network.
// Writes go to /etc/network/interfaces.new only, but one tap on Apply
// makes them live, and two of the hosts are a trip to another city away.
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import type { Pve } from "./pve.ts";

export interface NetIfaceConfig {
  iface: string;
  type?: string;
  [key: string]: unknown;
}

export interface NetLocks {
  /** The node's own addresses, canonical. */
  ips: string[];
  /** Interfaces holding one of `ips`. */
  mgmt: string[];
  /** `mgmt` plus everything they sit on (ports, members, parents). */
  locked: Set<string>;
  /** The networks of the `mgmt` interfaces, current and pending. */
  nets: IfaceAddress[];
}

interface IfaceAddress {
  iface: string;
  ip: string;
  /** Undefined when none can be read. */
  prefix: number | undefined;
}

/** Canonical form of an IP (prefix and zone dropped), or undefined when it is not one. */
export function canonicalIp(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const ip = value.trim().replace(/\/\d+$/, "").replace(/%.*$/, "");
  const v = isIP(ip);
  if (v === 4) return ip.split(".").map((p) => String(Number(p))).join(".");
  if (v === 6) {
    try {
      return new URL(`http://[${ip}]/`).hostname.slice(1, -1);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** "255.255.255.0" or "24" to "24"; anything else unchanged. */
export function prefixOf(mask: unknown): string {
  const s = String(mask ?? "").trim();
  if (isIP(s) !== 4) return s;
  const bits = s.split(".").map((p) => Number(p).toString(2).padStart(8, "0")).join("");
  return /^1*0*$/.test(bits) ? String(bits.indexOf("0") < 0 ? 32 : bits.indexOf("0")) : s;
}

const list = (v: unknown): string[] => (typeof v === "string" ? v.split(/[\s,;]+/).filter(Boolean) : []);

/** The addresses an interface has, now or pending. */
function ifaceIps(i: NetIfaceConfig): string[] {
  const pending = i.pending && typeof i.pending === "object" ? (i.pending as Record<string, unknown>) : {};
  return [i.address, i.cidr, i.address6, i.cidr6, pending.address, pending.cidr, pending.address6, pending.cidr6]
    .map(canonicalIp)
    .filter((x): x is string => !!x);
}

/** The addresses of an interface configuration or of a request, each with its prefix length. */
function addressesOf(c: Record<string, unknown>, iface: string): IfaceAddress[] {
  const pair = (address: unknown, mask: unknown) => (address ? `${String(address)}/${String(mask ?? "")}` : undefined);
  return [c.cidr, pair(c.address, c.netmask), c.cidr6, pair(c.address6, c.netmask6)].flatMap((raw) => {
    if (typeof raw !== "string") return [];
    const [addr, mask] = raw.split("/");
    const ip = canonicalIp(addr);
    if (!ip) return [];
    const p = prefixOf(mask);
    const prefix = /^\d{1,3}$/.test(p) && Number(p) <= (isIP(ip) === 4 ? 32 : 128) ? Number(p) : undefined;
    return [{ iface, ip, prefix }];
  });
}

/** The management network that `a` equals or lies inside, if any. A wider one loses to it in routing. */
function insideNet(a: IfaceAddress, nets: IfaceAddress[]): IfaceAddress | undefined {
  const family = isIP(a.ip) === 4 ? "ipv4" : "ipv6";
  return nets.find((n) => {
    const bits = family === "ipv4" ? 32 : 128;
    if (isIP(n.ip) !== isIP(a.ip) || (a.prefix ?? bits) < (n.prefix ?? bits)) return false;
    const list = new BlockList();
    list.addSubnet(n.ip, n.prefix ?? bits, family);
    return list.check(a.ip, family);
  });
}

/** Devices an interface sits on: bridge ports, bond members, a VLAN's parent, an Open vSwitch port's bridge. */
function lowerDevices(i: NetIfaceConfig): string[] {
  const out = [...list(i.bridge_ports), ...list(i.slaves), ...list(i.ovs_ports), ...list(i.ovs_bonds), ...list(i.ovs_bridge)];
  if (typeof i["vlan-raw-device"] === "string") out.push(i["vlan-raw-device"]);
  // "eno1.20" is VLAN 20 on eno1.
  const dot = /^(.+)\.\d+$/.exec(i.iface);
  if (dot?.[1]) out.push(dot[1]);
  return out;
}

/** Which interfaces carry `ips`, and the set of interfaces that must stay as they are. */
export function computeLocks(ifaces: NetIfaceConfig[], ips: string[]): NetLocks {
  const wanted = new Set(ips.map(canonicalIp).filter((x): x is string => !!x));
  const mgmt = ifaces.filter((i) => ifaceIps(i).some((ip) => wanted.has(ip))).map((i) => i.iface);
  const byName = new Map(ifaces.map((i) => [i.iface, i]));
  const locked = new Set<string>();
  const visit = (name: string) => {
    if (locked.has(name)) return;
    locked.add(name);
    const i = byName.get(name);
    if (i) for (const d of lowerDevices(i)) visit(d);
    // An Open vSwitch port or bond names its bridge, whether or not the bridge lists it back.
    for (const port of ifaces) if (list(port.ovs_bridge).includes(name)) visit(port.iface);
  };
  mgmt.forEach(visit);
  const nets = ifaces
    .filter((i) => mgmt.includes(i.iface))
    .flatMap((i) => [...addressesOf(i, i.iface), ...(isRecord(i.pending) ? addressesOf(i.pending, i.iface) : [])])
    // Every interface has a link-local address: it is not a network to protect.
    .filter((a) => !/^fe[89ab][0-9a-f]:/.test(a.ip));
  return { ips: [...wanted], mgmt, locked, nets };
}

const truthy = (v: unknown) => v !== undefined && v !== null && v !== "" && !/^(0|false|no|off)$/i.test(String(v).trim());

/** Parameters that may change on a locked interface. Everything else must keep its value. */
const FREE_ON_LOCKED = new Set(["comments", "comments6"]);
const LIST_KEYS = new Set(["bridge_ports", "slaves", "ovs_ports", "ovs_bonds", "bridge_vids"]);
const BOOL_KEYS = new Set(["autostart", "bridge_vlan_aware"]);
/** Parameters that would hand a device to the new or changed interface. */
const PORT_KEYS = ["bridge_ports", "slaves", "ovs_ports", "ovs_bonds", "ovs_bridge", "vlan-raw-device"];

function sameValue(key: string, sent: string, current: unknown): boolean {
  if (LIST_KEYS.has(key)) {
    const a = list(sent).sort().join(" ");
    return a === list(current).sort().join(" ");
  }
  if (BOOL_KEYS.has(key)) return truthy(sent) === truthy(current);
  if (key === "netmask" || key === "netmask6") return prefixOf(sent) === prefixOf(current);
  if (key === "gateway" || key === "gateway6" || key === "address" || key === "address6")
    return canonicalIp(sent) !== undefined && canonicalIp(sent) === canonicalIp(current);
  return sent === String(current ?? "");
}

/** The v4 or v6 address a PUT leaves on the interface ("ip/prefix"), as PVE computes it. */
function addressAfter(params: Record<string, string>, current: NetIfaceConfig, v6: boolean): string | undefined {
  const [cidrK, addrK, maskK] = v6 ? ["cidr6", "address6", "netmask6"] : ["cidr", "address", "netmask"];
  const sent = params[cidrK] || (params[addrK] ? `${params[addrK]}/${params[maskK] ?? current[maskK] ?? ""}` : "");
  // PVE turns the interface to "manual" (no address) when a PUT leaves the address out.
  if (!sent) return undefined;
  const [ip, prefix] = sent.split("/");
  return `${canonicalIp(ip) ?? "?"}/${prefixOf(prefix)}`;
}
function currentAddress(current: NetIfaceConfig, v6: boolean): string | undefined {
  const [cidrK, addrK, maskK] = v6 ? ["cidr6", "address6", "netmask6"] : ["cidr", "address", "netmask"];
  const raw = typeof current[cidrK] === "string" ? (current[cidrK] as string) : current[addrK] ? `${String(current[addrK])}/${String(current[maskK] ?? "")}` : "";
  if (!raw) return undefined;
  const [ip, prefix] = raw.split("/");
  return `${canonicalIp(ip) ?? "?"}/${prefixOf(prefix)}`;
}

export interface NetWriteInput {
  method: string;
  /** `nodes/<node>/network[/<iface>]`, decoded. */
  segments: string[];
  params: Record<string, string>;
  locks: NetLocks;
  /** The interface's staged configuration (`GET nodes/<n>/network/<iface>`), for a PUT. */
  current?: NetIfaceConfig;
}

const WHY = "carries the management IP of this host";

/** Returns the refusal message for a network interface write, or null. */
export function netWriteDecision({ method, segments, params, locks, current }: NetWriteInput): string | null {
  const m = method.toUpperCase();
  const iface = segments[3];
  const isLocked = iface !== undefined && locks.locked.has(iface);
  const lockedName = (name: string) => (locks.mgmt.includes(name) ? `${name} ${WHY}` : `${name} is part of the management interface (${locks.mgmt.join(", ")})`);

  // Handing a locked device to another bridge or bond, or reusing the management IP, cuts the host off too.
  if (!isLocked && (m === "POST" || m === "PUT")) {
    for (const key of PORT_KEYS)
      for (const d of list(params[key]))
        if (locks.locked.has(d) && !(key === "vlan-raw-device")) return `Refused: ${lockedName(d)}; it cannot be added to another interface`;
    for (const key of ["address", "cidr", "address6", "cidr6"]) {
      const ip = canonicalIp(params[key]);
      if (ip && locks.ips.includes(ip)) return `Refused: ${ip} is the management IP of this host`;
    }
    // A second route to that network, or a narrower one, can take the host's answers with it.
    const had = current ? addressesOf(current, "") : [];
    for (const a of addressesOf(params, "")) {
      if (had.some((h) => h.ip === a.ip && (a.prefix === undefined || h.prefix === a.prefix))) continue;
      const net = insideNet(a, locks.nets);
      if (net) return `Refused: ${a.ip}${a.prefix === undefined ? "" : `/${a.prefix}`} is inside the management network of this host (${net.ip}/${net.prefix ?? "?"} on ${net.iface})`;
    }
    return null;
  }
  if (!isLocked) return null;

  if (m === "DELETE") return `Refused: ${lockedName(iface)}, so PocketPVE will not delete it`;
  if (m !== "PUT") return null;
  if (!current) return `Refused: the current configuration of ${iface} could not be read`;

  for (const k of list(params.delete))
    if (!FREE_ON_LOCKED.has(k)) return `Refused: ${lockedName(iface)}; only its comment can be changed here`;
  if (addressAfter(params, current, false) !== currentAddress(current, false) || addressAfter(params, current, true) !== currentAddress(current, true))
    return `Refused: ${lockedName(iface)}; its address cannot be changed or removed here`;
  for (const [k, v] of Object.entries(params)) {
    if (FREE_ON_LOCKED.has(k) || k === "delete") continue;
    if (k === "cidr" || k === "cidr6" || k === "address" || k === "address6" || k === "netmask" || k === "netmask6") continue; // compared above
    if (!sameValue(k, v, current[k])) {
      const what = k === "gateway" || k === "gateway6" ? "its gateway" : `"${k}"`;
      return `Refused: ${lockedName(iface)}; ${what} cannot be changed here`;
    }
  }
  return null;
}

/** Whether a request is an interface write the guard must look at. */
export function isNetIfaceWrite(method: string, segments: string[]): boolean {
  const m = method.toUpperCase();
  const s = segments.map((x) => x.toLowerCase());
  if (s[0] !== "nodes" || s[2] !== "network") return false;
  if (s.length === 3) return m === "POST"; // create; PUT (apply) and DELETE (revert) stay open
  return s.length === 4 && (m === "PUT" || m === "DELETE");
}

/** Whether a request gives an SDN virtual network a subnet, whose gateway becomes an address of every node. */
export function isSdnSubnetWrite(method: string, segments: string[]): boolean {
  const s = segments.map((x) => x.toLowerCase());
  return /^(POST|PUT)$/i.test(method) && s[0] === "cluster" && s[1] === "sdn" && s[2] === "vnets" && s[4] === "subnets" && s.length <= 6;
}

/** The refusal for a subnet whose gateway, or whose route when it is a single address, lies in a management network. */
export function subnetDecision(segments: string[], params: Record<string, string>, locks: NetLocks): string | null {
  // Named in full when it is made ("10.0.0.0/24"), and by its id after that ("zone-10.0.0.0-24").
  const [, net, bits] = /^(?:.*-)?([^/-]+)[/-](\d{1,3})$/.exec(segments[5] ?? params.subnet ?? "") ?? [];
  const single = net !== undefined && Number(bits) === (isIP(net) === 6 ? 128 : 32);
  for (const a of addressesOf({ cidr: params.gateway && `${params.gateway}/${bits ?? ""}`, cidr6: single ? `${net}/${bits}` : undefined }, "")) {
    if (locks.ips.includes(a.ip)) return `Refused: ${a.ip} is the management IP of a host`;
    const mgmt = insideNet(a, locks.nets);
    if (mgmt) return `Refused: ${a.ip} is inside the management network of a host (${mgmt.ip}/${mgmt.prefix ?? "?"} on ${mgmt.iface})`;
  }
  return null;
}

const TTL_MS = 5 * 60_000;
/** A host name in PVE_URL: how long its lookup may take, and how long the answer is used. */
const RESOLVE_WAIT_MS = 2000;
const RESOLVE_TTL_MS = 60_000;
export type ResolveName = (name: string) => Promise<string[]>;
const resolveWithDns: ResolveName = async (name) => (await lookup(name, { all: true })).map((a) => a.address);
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export interface NetGuard {
  /** The locks for a node: cached for five minutes; a failure is never cached and throws. */
  locks(node: string): Promise<NetLocks>;
  /** Decides a write that `isNetIfaceWrite` picked: the refusal message, or null. */
  check(method: string, segments: string[], params: Record<string, string>): Promise<string | null>;
  /** The same for one that `isSdnSubnetWrite` picked: SDN reaches every node of the cluster. */
  checkSubnet(segments: string[], params: Record<string, string>): Promise<string | null>;
}

/** One per host. `pveUrl` adds its IP, or what its name resolves to, as management addresses of the API's own node. */
export function createNetGuard(pve: Pve, pveUrl: URL, now: () => number = Date.now, resolveName: ResolveName = resolveWithDns): NetGuard {
  const cache = new Map<string, { at: number; locks: NetLocks }>();
  let named: { at: number; ips: string[] } | undefined;

  /** The addresses behind PVE_URL; after a failed lookup, the ones known from before (maybe none). */
  async function urlAddresses(): Promise<string[]> {
    const host = pveUrl.hostname.replace(/^\[|\]$/g, "");
    const literal = canonicalIp(host);
    if (literal) return [literal];
    if (named && now() - named.at < RESOLVE_TTL_MS) return named.ips;
    let timer: NodeJS.Timeout | undefined;
    try {
      const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error("lookup timed out")), RESOLVE_WAIT_MS)));
      const found = await Promise.race([resolveName(host), late]);
      named = { at: now(), ips: found.map(canonicalIp).filter((x): x is string => !!x) };
    } catch {
      // Keep what is known.
    } finally {
      clearTimeout(timer);
    }
    return named?.ips ?? [];
  }

  async function resolve(node: string): Promise<NetLocks> {
    const status = await pve.request("GET", "cluster/status");
    const entry = (Array.isArray(status.data) ? status.data.filter(isRecord) : []).find((e) => e.type === "node" && e.name === node);
    const ips: string[] = [];
    const statusIp = canonicalIp(entry?.ip);
    if (statusIp) ips.push(statusIp);
    if (entry ? Number(entry.local) === 1 : (await pve.localNode()) === node) ips.push(...(await urlAddresses()));
    if (!ips.length) throw new Error(`no IP is known for node ${node}`);
    const net = await pve.request("GET", `nodes/${encodeURIComponent(node)}/network`);
    const ifaces = (Array.isArray(net.data) ? net.data.filter(isRecord) : []).filter((i): i is NetIfaceConfig => typeof i.iface === "string");
    const locks = computeLocks(ifaces, ips);
    if (!locks.mgmt.length) throw new Error(`no interface of ${node} holds ${ips.join(" or ")}`);
    return locks;
  }

  async function locks(node: string): Promise<NetLocks> {
    const hit = cache.get(node);
    if (hit && now() - hit.at < TTL_MS) return hit.locks;
    const fresh = await resolve(node);
    cache.set(node, { at: now(), locks: fresh });
    return fresh;
  }

  return {
    locks,
    async check(method, segments, params) {
      const node = segments[1]!;
      let l: NetLocks;
      try {
        l = await locks(node);
      } catch (e) {
        return `PocketPVE could not tell which interface carries the management IP of ${node} (${(e as Error).message}), so it refuses interface changes there`;
      }
      const iface = segments[3];
      let current: NetIfaceConfig | undefined;
      if (method.toUpperCase() === "PUT" && iface !== undefined) {
        try {
          const r = await pve.request("GET", `nodes/${encodeURIComponent(node)}/network/${encodeURIComponent(iface)}`);
          if (isRecord(r.data)) current = { ...r.data, iface };
        } catch {
          current = undefined;
        }
      }
      return netWriteDecision({ method, segments, params, locks: l, ...(current ? { current } : {}) });
    },
    async checkSubnet(segments, params) {
      try {
        const status = (await pve.request("GET", "cluster/status")).data;
        const nodes = (Array.isArray(status) ? status.filter(isRecord) : []).filter((e) => e.type === "node" && typeof e.name === "string");
        if (!nodes.length) throw new Error("no node is known");
        for (const n of nodes) {
          const refusal = subnetDecision(segments, params, await locks(n.name as string));
          if (refusal) return refusal;
        }
        return null;
      } catch (e) {
        return `PocketPVE could not tell the management network of every node (${(e as Error).message}), so it refuses changes to SDN subnets`;
      }
    },
  };
}
