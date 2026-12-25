import { createSocket, type Socket } from "node:dgram";
import { isIP } from "node:net";
import { runSsh } from "./sensors.ts";

/**
 * Wake-on-LAN for a Proxmox host. A magic packet is a layer-2 broadcast, so it only reaches
 * machines on the sender's LAN: either PocketPVE sends it itself (`broadcast`), or an SSH relay
 * on the host's LAN does (`via`).
 */
export interface WolConfig {
  /** Upper-case `AA:BB:CC:DD:EE:FF`. */
  mac: string;
  /** Sent from this machine: IPv4 broadcast (or unicast) address and UDP port. Ignored with `via`. */
  broadcast: string;
  port: number;
  /** `user@host` of a machine on the host's LAN that sends the packet over SSH. */
  via: string | null;
  /** Network interface on the relay to send from. */
  interface: string | null;
}

export const DEFAULT_BROADCAST = "255.255.255.255";
export const DEFAULT_PORT = 9;

/** Normalises `aa:bb:cc:dd:ee:ff`, `aa-bb-…` or `aabbccddeeff`; null for anything else, or a
 *  multicast, broadcast or all-zero address (no NIC has one). */
export function normalizeMac(raw: string): string | null {
  const s = raw.trim();
  if (!/^[0-9A-Fa-f]{2}([:-]?)[0-9A-Fa-f]{2}(\1[0-9A-Fa-f]{2}){4}$/.test(s)) return null;
  const hex = s.replace(/[:-]/g, "").toUpperCase();
  if (hex === "000000000000" || (parseInt(hex.slice(0, 2), 16) & 1) === 1) return null;
  return hex.match(/../g)!.join(":");
}

/** 6 x 0xFF, then the MAC 16 times: 102 bytes. */
export function magicPacket(mac: string): Buffer {
  const normal = normalizeMac(mac);
  if (!normal) throw new Error("invalid MAC address");
  const bytes = Buffer.from(normal.replace(/:/g, ""), "hex");
  return Buffer.concat([Buffer.alloc(6, 0xff), ...Array.from({ length: 16 }, () => bytes)]);
}

/** Same rule as SSH_TARGET: a plain user@host that can never be read as an ssh option. */
export const SSH_TARGET = /^[A-Za-z_][A-Za-z0-9._-]*@[A-Za-z0-9][A-Za-z0-9._-]*$/;
/** Linux interface names: at most 15 characters, never starting with "-". */
const IFACE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,14}$/;

interface RawWol {
  mac?: string | undefined;
  broadcast?: string | undefined;
  port?: string | undefined;
  via?: string | undefined;
  interface?: string | undefined;
}

function checkWol(raw: RawWol, n: Record<keyof RawWol, string>, problems: string[]): WolConfig | null {
  const before = problems.length;
  const mac = raw.mac ? normalizeMac(raw.mac) : null;
  if (!raw.mac) problems.push(`${n.mac} is required for Wake-on-LAN`);
  else if (!mac) problems.push(`${n.mac} must be a MAC address like AA:BB:CC:DD:EE:FF`);
  if (raw.via) {
    if (!SSH_TARGET.test(raw.via)) problems.push(`${n.via} must look like user@host (letters, digits, dot, dash and underscore only)`);
    if (raw.broadcast || raw.port) problems.push(`${n.via} sends the packet from the relay, so ${n.broadcast} and ${n.port} must be empty`);
  } else if (raw.interface) problems.push(`${n.interface} only applies with ${n.via}`);
  if (raw.interface && !IFACE.test(raw.interface)) problems.push(`${n.interface} must be a network interface name (up to 15 letters, digits, ".", "-", "_")`);
  if (raw.broadcast && isIP(raw.broadcast) !== 4) problems.push(`${n.broadcast} must be an IPv4 address such as 192.168.1.255`);
  let port = DEFAULT_PORT;
  if (raw.port) {
    port = /^\d{1,5}$/.test(raw.port) ? Number(raw.port) : Number.NaN;
    if (!(port >= 1 && port <= 65535)) problems.push(`${n.port} must be a number between 1 and 65535`);
  }
  if (problems.length > before || !mac) return null;
  return { mac, broadcast: raw.broadcast || DEFAULT_BROADCAST, port, via: raw.via || null, interface: raw.interface || null };
}

const WOL_KEYS = ["mac", "broadcast", "port", "via", "interface"] as const;

/** `wol` of a HOSTS_FILE entry: `{ mac, broadcast?, port? }` or `{ mac, via, interface? }`. */
export function wolFromFile(value: unknown, label: string, problems: string[]): WolConfig | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) {
    problems.push(`${label}: wol must be an object like { "mac": "AA:BB:CC:DD:EE:FF" }`);
    return null;
  }
  const v = value as Record<string, unknown>;
  const raw: RawWol = {};
  for (const key of Object.keys(v))
    if (!(WOL_KEYS as readonly string[]).includes(key)) problems.push(`${label}: unknown key "wol.${key}"`);
  for (const key of WOL_KEYS) {
    const x = v[key];
    if (x === undefined || x === null || x === "") continue;
    if (typeof x === "string") raw[key] = x.trim();
    else if (key === "port" && typeof x === "number") raw.port = String(x);
    else problems.push(`${label}: wol.${key} must be a ${key === "port" ? "number" : "string"}`);
  }
  return checkWol(raw, Object.fromEntries(WOL_KEYS.map((k) => [k, `${label}: wol.${k}`])) as Record<keyof RawWol, string>, problems);
}

export const WOL_ENV = ["WOL_MAC", "WOL_BROADCAST", "WOL_PORT", "WOL_VIA", "WOL_INTERFACE"];

/** WOL_* for the single-host setup; none set means no Wake-on-LAN. */
export function wolFromEnv(get: (name: string) => string | undefined, problems: string[]): WolConfig | null {
  if (!WOL_ENV.some((name) => get(name) !== undefined)) return null;
  return checkWol(
    { mac: get("WOL_MAC"), broadcast: get("WOL_BROADCAST"), port: get("WOL_PORT"), via: get("WOL_VIA"), interface: get("WOL_INTERFACE") },
    { mac: "WOL_MAC", broadcast: "WOL_BROADCAST", port: "WOL_PORT", via: "WOL_VIA", interface: "WOL_INTERFACE" },
    problems,
  );
}

/** Sends the packet from this machine with a UDP broadcast. */
export function sendLocal(wol: Pick<WolConfig, "mac" | "broadcast" | "port">, socket: () => Socket = () => createSocket("udp4")): Promise<void> {
  const packet = magicPacket(wol.mac);
  return new Promise((resolve, reject) => {
    const s = socket();
    let done = false;
    const finish = (e?: Error | null) => {
      if (done) return;
      done = true;
      try {
        s.close();
      } catch {
        /* already closed */
      }
      if (e) reject(e);
      else resolve();
    };
    s.once("error", finish);
    // setBroadcast throws before the socket is bound.
    s.bind(0, () => {
      try {
        s.setBroadcast(true);
        s.send(packet, wol.port, wol.broadcast, (e) => finish(e));
      } catch (e) {
        finish(e as Error);
      }
    });
  });
}

/**
 * Runs on the relay as `sh -c '<this>' pocketpve-wol <MAC> [<interface>]`. Prefers etherwake
 * (with an interface; it sends a raw 0x0842 frame) or wakeonlan (without one; UDP port 9),
 * else python3 (UDP broadcast to port 9, bound to the interface when one is given). Prints
 * the tool it used. It contains no single quote, so the quoting below holds.
 */
export const RELAY_SCRIPT = `mac=$1 ifc=$2
if [ -n "$ifc" ] && command -v etherwake >/dev/null 2>&1; then echo etherwake; exec etherwake -i "$ifc" "$mac"; fi
if [ -z "$ifc" ] && command -v wakeonlan >/dev/null 2>&1; then echo wakeonlan; exec wakeonlan "$mac" >/dev/null; fi
command -v python3 >/dev/null 2>&1 || { echo "none of etherwake, wakeonlan or python3 is installed" >&2; exit 127; }
echo python3
exec python3 - "$mac" "$ifc" <<\\PY
import socket, sys
mac = bytes.fromhex(sys.argv[1].replace(":", ""))
s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
s.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
if sys.argv[2]:
    s.setsockopt(socket.SOL_SOCKET, 25, sys.argv[2].encode())  # SO_BINDTODEVICE
s.sendto(b"\\xff" * 6 + mac * 16, ("255.255.255.255", 9))
PY`;

/** The remote command: fixed except for the validated MAC and interface. ssh joins these with
 *  spaces and the relay's login shell parses the result, hence the single quotes. */
export function relayCommand(wol: Pick<WolConfig, "mac" | "interface">): string[] {
  const mac = normalizeMac(wol.mac);
  if (!mac) throw new Error("invalid MAC address");
  if (wol.interface !== null && !IFACE.test(wol.interface)) throw new Error("invalid interface name");
  return ["sh", "-c", `'${RELAY_SCRIPT}'`, "pocketpve-wol", mac, ...(wol.interface ? [wol.interface] : [])];
}

export interface WakeResult {
  /** How the packet left: from this machine, or from the SSH relay (and with which tool). */
  method: "local" | "relay";
  tool?: string;
}

export type Waker = () => Promise<WakeResult>;

type Run = (target: string, port: number | null, command: string[], timeout: number) => Promise<string>;

export function createWaker(wol: WolConfig, deps: { run?: Run; local?: typeof sendLocal } = {}): Waker {
  const { run = runSsh, local = sendLocal } = deps;
  if (wol.via) {
    const via = wol.via;
    const command = relayCommand(wol);
    return async () => {
      const out = await run(via, null, command, 20_000);
      const tool = out.trim().split("\n")[0];
      return tool ? { method: "relay", tool } : { method: "relay" };
    };
  }
  return async () => {
    await local(wol);
    return { method: "local" };
  };
}
