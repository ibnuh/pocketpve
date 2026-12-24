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

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

/** The addresses a guest can be found by, IPv4 first, out of `lxc/{id}/interfaces` or
 *  `qemu/{id}/agent/network-get-interfaces`. */
export function reachableAddresses(raw: unknown): string[] {
  const list: unknown = Array.isArray(raw) ? raw : isRecord(raw) ? raw.result : undefined;
  const found = new Set<string>();
  for (const iface of Array.isArray(list) ? list.filter(isRecord) : []) {
    if (CONTAINER_BRIDGE.test(String(iface.name ?? ""))) continue;
    const listed = Array.isArray(iface["ip-addresses"]) ? iface["ip-addresses"].filter(isRecord).map((a) => a["ip-address"]) : [];
    for (const value of [...listed, iface.inet, iface.inet6]) {
      const address = typeof value === "string" ? value.split("/")[0] : "";
      if (address && !isMinorAddress(address)) found.add(address);
    }
  }
  return [...found].sort((a, b) => Number(a.includes(":")) - Number(b.includes(":")));
}
