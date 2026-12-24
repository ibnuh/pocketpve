/** Which of a guest's addresses count. Shared with the frontend, so that the guest page and the
 *  search agree (web/src/components/guest/parse.ts). */

/** Loopback and link-local: no way to reach the guest from anywhere else. */
export function isMinorAddress(address: string): boolean {
  const a = address.toLowerCase();
  if (a.includes(":")) return a === "::1" || /^fe[89ab][0-9a-f]:/.test(a);
  return a.startsWith("127.") || a.startsWith("169.254.");
}

/** Bridges a guest made for its own containers: the same 172.17.0.1 sits in many guests. */
const CONTAINER_BRIDGE = /^(docker|veth|br-|virbr|cni|flannel|cali)/;

/** What a guest may report: more than this from one guest is left out. */
const MAX_INTERFACES = 64;
const MAX_ADDRESSES = 256;
const MAX_ADDRESS_LENGTH = 64;

/** Whether a string is an IPv4 or IPv6 address (no `node:net`: the frontend imports this file). */
function isAddress(a: string): boolean {
  if (a.length > MAX_ADDRESS_LENGTH) return false;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(a)) return a.split(".").every((part) => Number(part) <= 255);
  const bare = a.replace(/%[\w.-]+$/, "");
  if (!bare.includes(":") || !/^[0-9a-fA-F:.]+$/.test(bare)) return false;
  try {
    new URL(`http://[${bare}]/`);
    return true;
  } catch {
    return false;
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

/** The addresses a guest can be found by, IPv4 first, out of `lxc/{id}/interfaces` or
 *  `qemu/{id}/agent/network-get-interfaces`. */
export function reachableAddresses(raw: unknown): string[] {
  const list: unknown = Array.isArray(raw) ? raw : isRecord(raw) ? raw.result : undefined;
  const found = new Set<string>();
  // Every field is the guest's choice. Container bridges go first, so that a guest with many of
  // them still shows its own interfaces.
  const interfaces = (Array.isArray(list) ? list.filter(isRecord) : [])
    .filter((i) => !CONTAINER_BRIDGE.test(typeof i.name === "string" ? i.name : ""))
    .slice(0, MAX_INTERFACES);
  for (const iface of interfaces) {
    const listed = Array.isArray(iface["ip-addresses"]) ? iface["ip-addresses"].slice(0, MAX_ADDRESSES).filter(isRecord).map((a) => a["ip-address"]) : [];
    for (const value of [...listed, iface.inet, iface.inet6]) {
      if (found.size >= MAX_ADDRESSES) break;
      const address = typeof value === "string" ? value.split("/", 1)[0]! : "";
      if (isAddress(address) && !isMinorAddress(address)) found.add(address);
    }
  }
  return [...found].sort((a, b) => Number(a.includes(":")) - Number(b.includes(":")));
}
