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
 * - never loopback, link-local (169.254/16, metadata at 169.254.169.254; fe80::/10), the
 *   metadata addresses inside private ranges (100.100.100.200, fd00:ec2::254, fd20:ce::254),
 *   unspecified, multicast, broadcast, reserved or documentation ranges.
 * Private ranges are allowed because self-hosted ntfy and Gotify on the LAN or tailnet are the
 * usual setup; those hosts are already reachable from this server by design.
 *
 * SMTP (email) follows the https rule: a public or private address, never the blocked ones, and
 * never `localhost` / `*.localhost`. `guardedConnect` opens the TCP connection with the same
 * per-connection DNS check, and nodemailer runs SMTP (and TLS) over that socket.
 */
import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { BlockList, connect as netConnect, isIP, type Socket } from "node:net";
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
  // ::/96 holds :: and ::1, and the deprecated IPv4-compatible ::a.b.c.d. IPv4-mapped
  // (::ffff:0:0/96) is not in it: it is classified as its IPv4 address before this list.
  ["::", 96],
  // SIIT IPv4-translated (::ffff:0:a.b.c.d), local-use NAT64, site-local (deprecated),
  // 6to4 and Teredo: each can carry an IPv4 address that the IPv4 rules never see.
  ["::ffff:0:0:0", 96],
  ["64:ff9b:1::", 48],
  ["fec0::", 10],
  ["2002::", 16],
  ["2001::", 32],
  ["fe80::", 10],
  ["ff00::", 8],
  ["2001:db8::", 32],
  ["64:ff9b::", 96],
  ["100::", 64],
] as const)
  blocked.addSubnet(net, bits, "ipv6");

// Cloud metadata services that answer inside the private ranges allowed below.
blocked.addAddress("100.100.100.200", "ipv4");
blocked.addAddress("fd00:ec2::254", "ipv6");
blocked.addAddress("fd20:ce::254", "ipv6");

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
  let raw = ip.replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  const v = isIP(raw);
  if (!v) return "blocked";
  if (v === 6) {
    // The canonical form (lower case, zeros compressed, mapped IPv4 in hex), so every spelling
    // of one address (0:0:0:0:0:ffff:7f00:1, ::FFFF:127.0.0.1) takes the same path below.
    raw = canonicalIPv6(raw);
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

function canonicalIPv6(raw: string): string {
  try {
    return new URL(`http://[${raw}]/`).hostname.replace(/^\[|\]$/g, "");
  } catch {
    return raw.toLowerCase();
  }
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
export function guardedLookup(allowed: ReadonlySet<AddressClass>) {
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

/** Where an SMTP server may be: public or private, never loopback, link-local/metadata, unspecified, multicast or reserved. */
export const SMTP_ALLOWED: ReadonlySet<AddressClass> = new Set(["public", "private"]);

const isLocalhostName = (host: string) => /^localhost\.?$|\.localhost\.?$/i.test(host);

/**
 * The host to connect to (brackets of an IPv6 literal removed), or BlockedAddressError when it
 * is `localhost` / `*.localhost` or an IP literal outside `allowed`. A name is checked again on
 * the addresses DNS returns, by `guardedLookup`, when it is connected to.
 */
export function checkHostEgress(host: string, allowed: ReadonlySet<AddressClass> = SMTP_ALLOWED): string {
  const h = host.trim().replace(/^\[|\]$/g, "");
  if (!h || isLocalhostName(h)) throw new BlockedAddressError();
  if (isIP(h.replace(/%.*$/, "")) && !allowed.has(classifyAddress(h))) throw new BlockedAddressError();
  return h;
}

/**
 * A TCP connection under the egress policy: the host is checked as a literal, and every address
 * DNS returns for a name is checked inside the connection (no rebinding to loopback or the
 * metadata service). Resolves once connected; rejects with BlockedAddressError, a network error,
 * or a timeout (code ETIMEDOUT) after `timeoutMs`.
 */
export function guardedConnect(
  host: string,
  port: number,
  { allowed = SMTP_ALLOWED, timeoutMs = CONNECT_TIMEOUT_MS }: { allowed?: ReadonlySet<AddressClass>; timeoutMs?: number } = {},
): Promise<Socket> {
  let h: string;
  try {
    h = checkHostEgress(host, allowed);
  } catch (e) {
    return Promise.reject(e);
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const sock = netConnect({ host: h, port, lookup: guardedLookup(allowed) as never });
    const finish = (err: Error | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.removeListener("error", finish);
      if (err) {
        sock.destroy();
        reject(err);
      } else resolve(sock);
    };
    const timer = setTimeout(() => finish(Object.assign(new Error("connection timed out"), { code: "ETIMEDOUT" })), timeoutMs);
    timer.unref?.();
    sock.once("connect", () => finish(null));
    sock.on("error", finish);
  });
}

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
