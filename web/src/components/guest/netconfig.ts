/** Pure logic of editing a guest's network interfaces (no React, no fetch). A `netN` or
 *  `ipconfigN` value is kept as its ordered parts, so saving rewrites only what the user
 *  changed: unknown keys, their order and the MAC address stay as they were. Tested in
 *  netconfig.test.ts. */
import type { GuestType } from "../../lib/pve-types.ts";
import { cidrError, gatewayError, staticIpErrors } from "./create.ts";
import { parseDisk } from "./parse.ts";

export interface Part {
  key: string;
  /** Absent for a bare word ("virtio" without a MAC). */
  value?: string;
}

export function splitParts(raw: string): Part[] {
  if (raw === "") return [];
  return raw.split(",").map((s) => {
    const eq = s.indexOf("=");
    return eq < 0 ? { key: s } : { key: s.slice(0, eq), value: s.slice(eq + 1) };
  });
}

export const joinParts = (parts: readonly Part[]): string => parts.map((p) => (p.value === undefined ? p.key : `${p.key}=${p.value}`)).join(",");

const get = (parts: readonly Part[], key: string): string | undefined => parts.find((p) => p.key === key)?.value;

/** Set a key in place (or append it); `undefined` removes it. */
export function setPart(parts: readonly Part[], key: string, value: string | undefined): Part[] {
  if (value === undefined) return parts.filter((p) => p.key !== key);
  return parts.some((p) => p.key === key) ? parts.map((p) => (p.key === key ? { key, value } : p)) : [...parts, { key, value }];
}

export const NIC_MODELS = [
  { value: "virtio", label: "VirtIO (paravirtualized)" },
  { value: "e1000", label: "Intel E1000" },
  { value: "e1000e", label: "Intel E1000E" },
  { value: "rtl8139", label: "Realtek RTL8139" },
  { value: "vmxnet3", label: "VMware vmxnet3" },
];

const MAC = /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/i;
/** Keys of a VM's netN that are never the model ("<model>=<MAC>" is). */
const QEMU_NET_KEYS = new Set(["bridge", "tag", "firewall", "link_down", "mtu", "queues", "rate", "trunks", "macaddr", "host-tunnel"]);

/** Which part names the NIC model: "model=virtio", "virtio=<MAC>" or a bare "virtio". */
function modelPart(parts: readonly Part[]): { index: number; model: string } | undefined {
  for (const [index, p] of parts.entries()) {
    if (p.key === "model" && p.value !== undefined) return { index, model: p.value };
    if (!QEMU_NET_KEYS.has(p.key) && (p.value === undefined ? index === 0 : MAC.test(p.value))) return { index, model: p.key };
  }
  return undefined;
}

export function macOf(type: GuestType, raw: string): string | undefined {
  const parts = splitParts(raw);
  if (type === "lxc") return get(parts, "hwaddr");
  const m = modelPart(parts);
  return m && parts[m.index]!.key !== "model" ? parts[m.index]!.value : get(parts, "macaddr");
}

// --- the form ------------------------------------------------------------------------

/** "none" leaves the key out; "manual" (containers) is kept when the config says so. */
export type IpMode = "dhcp" | "auto" | "static" | "none" | "manual";

export interface IpForm {
  ip4: IpMode;
  address4: string;
  gateway4: string;
  ip6: IpMode;
  address6: string;
  gateway6: string;
}

export interface NicForm extends IpForm {
  bridge: string;
  vlan: string;
  firewall: boolean;
  mtu: string;
  /** VMs */
  model: string;
  linkDown: boolean;
  /** Containers: the name inside the guest (asked for a new interface only). */
  name: string;
}

function ipMode(v: string | undefined): IpMode {
  if (v === undefined || v === "") return "none";
  return v === "dhcp" || v === "auto" || v === "manual" ? v : "static";
}

export function ipFromParts(parts: readonly Part[]): IpForm {
  const ip = get(parts, "ip");
  const ip6 = get(parts, "ip6");
  return {
    ip4: ipMode(ip),
    address4: ipMode(ip) === "static" ? ip! : "",
    gateway4: get(parts, "gw") ?? "",
    ip6: ipMode(ip6),
    address6: ipMode(ip6) === "static" ? ip6! : "",
    gateway6: get(parts, "gw6") ?? "",
  };
}

function applyIp(parts: Part[], before: IpForm, after: IpForm): Part[] {
  let out = parts;
  for (const [ipKey, gwKey, mode, address, gateway] of [
    ["ip", "gw", "ip4", "address4", "gateway4"],
    ["ip6", "gw6", "ip6", "address6", "gateway6"],
  ] as const) {
    const next = after[mode];
    const modeChanged = next !== before[mode];
    if (modeChanged || (next === "static" && after[address].trim() !== before[address])) {
      out = setPart(out, ipKey, next === "none" ? undefined : next === "static" ? after[address].trim() : next);
    }
    // A gateway only goes with a static address.
    if (next !== "static") {
      if (modeChanged) out = setPart(out, gwKey, undefined);
    } else if (modeChanged || after[gateway].trim() !== before[gateway]) out = setPart(out, gwKey, after[gateway].trim() || undefined);
  }
  return out;
}

/** The form of an existing interface. `ipRaw` is a VM's cloud-init `ipconfigN`. */
export function formFromNet(type: GuestType, raw: string, ipRaw = ""): NicForm {
  const parts = splitParts(raw);
  const on = (v: string | undefined) => v === "1" || v === "on" || v === "yes" || v === "true";
  return {
    bridge: get(parts, "bridge") ?? "",
    vlan: get(parts, "tag") ?? "",
    firewall: on(get(parts, "firewall")),
    mtu: get(parts, "mtu") ?? "",
    model: type === "qemu" ? (modelPart(parts)?.model ?? "") : "",
    linkDown: on(get(parts, "link_down")),
    name: type === "lxc" ? (get(parts, "name") ?? "") : "",
    ...ipFromParts(type === "lxc" ? parts : splitParts(ipRaw)),
  };
}

/** The new `netN`: `raw` with the fields that differ between `before` and `after`. */
export function applyNet(type: GuestType, raw: string, before: NicForm, after: NicForm): string {
  let parts = splitParts(raw);
  if (after.bridge !== before.bridge) parts = setPart(parts, "bridge", after.bridge);
  if (after.vlan.trim() !== before.vlan) parts = setPart(parts, "tag", after.vlan.trim() || undefined);
  if (after.firewall !== before.firewall) parts = setPart(parts, "firewall", after.firewall ? "1" : "0");
  if (after.linkDown !== before.linkDown) parts = setPart(parts, "link_down", after.linkDown ? "1" : undefined);
  if (after.mtu.trim() !== before.mtu) parts = setPart(parts, "mtu", after.mtu.trim() || undefined);
  if (type === "qemu" && after.model !== before.model) {
    const m = modelPart(parts);
    if (m) {
      const p = parts[m.index]!;
      parts = parts.map((x, i) => (i !== m.index ? x : p.key === "model" ? { key: "model", value: after.model } : { ...p, key: after.model }));
    }
  }
  if (type === "lxc") parts = applyIp(parts, before, after);
  return joinParts(parts);
}

/** The new `ipconfigN` of a VM with cloud-init ("" when nothing is left of it). */
export function applyIpconfig(raw: string, before: IpForm, after: IpForm): string {
  return joinParts(applyIp(splitParts(raw), before, after));
}

export function newNicForm(type: GuestType, bridge: string, name: string, cloudInit: boolean): NicForm {
  return {
    bridge,
    vlan: "",
    firewall: true,
    mtu: "",
    model: type === "qemu" ? "virtio" : "",
    linkDown: false,
    name,
    ...ipFromParts([]),
    ip4: type === "lxc" || cloudInit ? "dhcp" : "none",
  };
}

/** `netN` of a new interface; PVE picks the MAC address. */
export function newNet(type: GuestType, f: NicForm): string {
  const parts: Part[] = type === "qemu" ? [{ key: f.model }] : [{ key: "name", value: f.name.trim() }];
  const empty: NicForm = { ...newNicForm(type, "", f.name, false), model: f.model, firewall: false, ip4: "none" };
  return applyNet(type, joinParts(parts), empty, f);
}

/** The lowest `netN` number no key uses. */
export function freeNetIndex(keys: Iterable<string>): number {
  const used = new Set<number>();
  for (const k of keys) {
    const m = /^net(\d+)$/.exec(k);
    if (m) used.add(Number(m[1]));
  }
  let i = 0;
  while (used.has(i)) i++;
  return i;
}

const netKeys = (cfg: Record<string, unknown>) => Object.keys(cfg).filter((k) => /^net\d+$/.test(k));

/** Interface names a container already uses. */
export function usedNames(cfg: Record<string, unknown>, except?: string): Set<string> {
  return new Set(netKeys(cfg).filter((k) => k !== except).map((k) => get(splitParts(String(cfg[k])), "name") ?? ""));
}

export function freeName(cfg: Record<string, unknown>): string {
  const used = usedNames(cfg);
  let i = 0;
  while (used.has(`eth${i}`)) i++;
  return `eth${i}`;
}

export const hasCloudInit = (cfg: Record<string, unknown>): boolean =>
  Object.entries(cfg).some(([k, v]) => /^(scsi|virtio|sata|ide)\d+$/.test(k) && parseDisk(k, v).kind === "cloudinit");

// --- validation ----------------------------------------------------------------------

export type NicErrors = Partial<Record<"bridge" | "vlan" | "mtu" | "name" | "address4" | "gateway4" | "address6" | "gateway6", string>>;

export function nicErrors(type: GuestType, f: NicForm, opts: { ip: boolean; isNew: boolean; names?: Set<string> }): NicErrors {
  const out: NicErrors = {};
  if (!f.bridge) out.bridge = "Pick a bridge.";
  else if (!/^[A-Za-z][A-Za-z0-9_.-]*$/.test(f.bridge)) out.bridge = "A bridge name, like vmbr0.";
  const vlan = f.vlan.trim();
  if (vlan && !(/^\d+$/.test(vlan) && Number(vlan) >= 1 && Number(vlan) <= 4094)) out.vlan = "1 to 4094, or empty.";
  const mtu = f.mtu.trim();
  const [min, max] = type === "qemu" ? [1, 65520] : [64, 65535];
  if (mtu && !(/^\d+$/.test(mtu) && Number(mtu) >= min && Number(mtu) <= max)) out.mtu = `${min} to ${max}, or empty.`;
  if (type === "lxc" && opts.isNew) {
    const name = f.name.trim();
    if (!/^[A-Za-z][A-Za-z0-9_.-]{0,14}$/.test(name)) out.name = "Up to 15 letters and digits, like eth1.";
    else if (opts.names?.has(name)) out.name = `${name} is already used.`;
  }
  if (opts.ip) Object.assign(out, staticIpErrors(f));
  return out;
}

/** An address as a number: dotted IPv4, or IPv6 with `::` and maybe a dotted IPv4 tail.
 *  Expects a valid one. */
function addressBits(ip: string, family: 4 | 6): bigint {
  if (family === 4) return ip.split(".").reduce((n, o) => (n << 8n) | BigInt(o), 0n);
  const tail4 = /[^:]*\.[^:]*$/.exec(ip)?.[0];
  // The IPv4 tail stands for the last two groups.
  if (tail4) {
    const v4 = addressBits(tail4, 4);
    return addressBits(`${ip.slice(0, -tail4.length)}${(v4 >> 16n).toString(16)}:${(v4 & 0xffffn).toString(16)}`, 6);
  }
  const [head = "", tail] = ip.split("::");
  const groups = (s: string) => (s ? s.split(":") : []);
  const h = groups(head);
  const t = tail === undefined ? [] : groups(tail);
  return [...h, ...Array<string>(8 - h.length - t.length).fill("0"), ...t].reduce((n, g) => (n << 16n) | BigInt(`0x${g}`), 0n);
}

/** A warning when a valid gateway is outside the address's subnet. Some setups want that,
 *  so it never blocks. An IPv6 link-local gateway is normal. */
export function gatewayWarning(address: string, gateway: string, family: 4 | 6): string | undefined {
  const gw = gateway.trim();
  if (!gw || cidrError(address, family) || gatewayError(gw, family)) return undefined;
  if (family === 6 && /^fe[89ab]/i.test(gw)) return undefined;
  const [ip = "", prefix = ""] = address.trim().split("/");
  const shift = BigInt((family === 4 ? 32 : 128) - Number(prefix));
  if (addressBits(ip, family) >> shift === addressBits(gw, family) >> shift) return undefined;
  return `The gateway is outside ${address.trim()}. Check it, unless your network is set up that way.`;
}

// --- review --------------------------------------------------------------------------

export interface FieldChange {
  label: string;
  from: string;
  to: string;
}

/** "DHCP", "192.168.1.20/24 via 192.168.1.1", "SLAAC", "none". */
export function ipText(f: IpForm, family: 4 | 6): string {
  const mode = f[`ip${family}`];
  if (mode === "dhcp") return "DHCP";
  if (mode === "auto") return "SLAAC";
  if (mode === "manual") return "manual";
  if (mode === "none") return "none";
  const g = f[`gateway${family}`].trim();
  const a = f[`address${family}`].trim();
  return g ? `${a} via ${g}` : a;
}

/** Old and new values of what differs, for the review before saving. */
export function nicChanges(before: NicForm, after: NicForm, ip: boolean): FieldChange[] {
  const rows: [string, (f: NicForm) => string][] = [
    ["Bridge", (f) => f.bridge],
    ["VLAN tag", (f) => f.vlan.trim() || "none"],
    ["Model", (f) => f.model],
    ["Firewall", (f) => (f.firewall ? "on" : "off")],
    ["Link", (f) => (f.linkDown ? "down" : "up")],
    ["MTU", (f) => f.mtu.trim() || "default"],
    ...(ip
      ? ([
          ["IPv4", (f) => ipText(f, 4)],
          ["IPv6", (f) => ipText(f, 6)],
        ] as [string, (f: NicForm) => string][])
      : []),
  ];
  return rows.map(([label, text]) => ({ label, from: text(before), to: text(after) })).filter((c) => c.from !== c.to);
}

/** PVE's refusal of a write whose digest is out of date. */
export const isStaleConfig = (message: string): boolean => /modified configuration|file changed by other|digest/i.test(message);
export const STALE_CONFIG = "The configuration was changed elsewhere meanwhile, so nothing was saved. Close this and open it again to see the current values.";
