/**
 * Outbound HTTP for notification channels, guarded against being pointed at the server itself
 * or its cloud metadata service (SSRF). The check runs on the addresses DNS actually returned,
 * inside the connection (undici `connect.lookup`), so a name that resolves differently later
 * (DNS rebinding) is checked again on every connection.
 *
 * Policy:
 * - https to a public or private address;
 * - http only when the owner marked the channel as on the LAN, and then only to a private
 *   address (10/8, 172.16/12, 192.168/16, 100.64/10 incl. Tailscale, fc00::/7);
 * - never loopback, link-local (169.254/16, metadata at 169.254.169.254; fe80::/10),
 *   unspecified, multicast, broadcast, reserved or documentation ranges.
 * Private ranges are allowed because self-hosted ntfy and Gotify on the LAN or tailnet are the
 * usual setup; those hosts are already reachable from this server by design.
 */
import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { BlockList, isIP } from "node:net";
import { Agent, fetch as undiciFetch } from "undici";

export type AddressClass = "public" | "private" | "blocked";

const blocked = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const)
  blocked.addSubnet(net, bits, "ipv4");
for (const [net, bits] of [
  ["::", 128],
  ["::1", 128],
  ["fe80::", 10],
  ["ff00::", 8],
  ["2001:db8::", 32],
  ["64:ff9b::", 96],
  ["100::", 64],
] as const)
  blocked.addSubnet(net, bits, "ipv6");

const priv = new BlockList();
for (const [net, bits] of [
  ["10.0.0.0", 8],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
  ["100.64.0.0", 10],
] as const)
  priv.addSubnet(net, bits, "ipv4");
priv.addSubnet("fc00::", 7, "ipv6");

/** What kind of address `ip` is; anything that is not an IP is blocked. */
export function classifyAddress(ip: string): AddressClass {
  const raw = ip.replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  const v = isIP(raw);
  if (!v) return "blocked";
  if (v === 6) {
    // IPv4-mapped (::ffff:a.b.c.d or ::ffff:7f00:1) is the IPv4 address.
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(raw);
    if (mapped) return classifyAddress(mapped[1]!);
    const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(raw);
    if (hex) {
      const n = (parseInt(hex[1]!, 16) << 16) | parseInt(hex[2]!, 16);
      return classifyAddress([n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join("."));
    }
    if (blocked.check(raw, "ipv6")) return "blocked";
    return priv.check(raw, "ipv6") ? "private" : "public";
  }
  if (raw === "255.255.255.255" || blocked.check(raw, "ipv4")) return "blocked";
  return priv.check(raw, "ipv4") ? "private" : "public";
}

/** `lan`: the owner marked the target as on the LAN, which allows http:// to private addresses only. */
export interface EgressPolicy {
  lan?: boolean;
}

const allowedFor = (protocol: string, policy: EgressPolicy): Set<AddressClass> =>
  protocol === "https:" ? new Set(["public", "private"]) : policy.lan && protocol === "http:" ? new Set(["private"]) : new Set();

export class BlockedAddressError extends Error {
  readonly code = "EBLOCKED";
  constructor() {
    super("blocked address");
  }
}

type LookupCb = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

/** A `net.connect` lookup that only hands out addresses in `allowed`. */
export function guardedLookup(allowed: Set<AddressClass>) {
  return (hostname: string, options: { all?: boolean; family?: number }, cb: LookupCb) => {
    dnsLookup(hostname, { all: true, family: options?.family ?? 0 }, (err, addrs) => {
      if (err) return cb(err, "");
      const ok = (addrs as LookupAddress[]).filter((a) => allowed.has(classifyAddress(a.address)));
      if (!ok.length) return cb(new BlockedAddressError(), "");
      if (options?.all) cb(null, ok);
      else cb(null, ok[0]!.address, ok[0]!.family);
    });
  };
}

export const CONNECT_TIMEOUT_MS = 5_000;

const agents = new Map<string, Agent>();
function agentFor(key: "https" | "lan", allowed: Set<AddressClass>): Agent {
  let a = agents.get(key);
  if (!a) {
    a = new Agent({
      connect: { timeout: CONNECT_TIMEOUT_MS, lookup: guardedLookup(allowed) as never },
      headersTimeout: 10_000,
      bodyTimeout: 10_000,
      connections: 4,
    });
    agents.set(key, a);
  }
  return a;
}

/**
 * fetch with the egress policy: the scheme and an IP-literal host are checked here, names are
 * checked on every connection by the agent's lookup. Redirects are returned, never followed.
 */
export async function guardedFetch(url: string, init: RequestInit, policy: EgressPolicy = {}): Promise<Response> {
  const u = new URL(url);
  const allowed = allowedFor(u.protocol, policy);
  if (!allowed.size) throw new BlockedAddressError();
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) && !allowed.has(classifyAddress(host))) throw new BlockedAddressError();
  if (/^localhost$|\.localhost$/i.test(host)) throw new BlockedAddressError();
  const dispatcher = agentFor(u.protocol === "https:" ? "https" : "lan", allowed);
  const res = await undiciFetch(url, { ...(init as object), redirect: "manual", dispatcher } as Parameters<typeof undiciFetch>[1]);
  return res as unknown as Response;
}
