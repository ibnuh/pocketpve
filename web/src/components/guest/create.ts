/** Pure logic behind creating and cloning guests (no React, no fetch): validation and the
 *  exact request bodies sent to `POST nodes/<node>/(qemu|lxc)` and
 *  `POST nodes/<node>/(qemu|lxc)/<vmid>/clone`. Tested in create.test.ts. */
import type { GuestType } from "../../lib/pve-types.ts";
import type { NodeStorage } from "../../lib/storage-queries.ts";
import { isDiskKey, parseDisk, parseProps } from "./parse.ts";
import { parseSizeBytes } from "./resources.ts";

// --- shared validation -------------------------------------------------------------------

/** PVE's `dns-name` format, used for a VM name and a CT hostname. */
const DNS_NAME = /^(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?\.)*[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?$/;

/** Why a VM name / CT hostname is invalid, or undefined. */
export function dnsNameError(name: string, required: boolean): string | undefined {
  const t = name.trim();
  if (!t) return required ? "Enter a name." : undefined;
  if (t.length > 128) return "At most 128 characters.";
  if (!DNS_NAME.test(t)) return "Letters, digits, dashes and dots only; no dash at the start or end.";
  return undefined;
}

const octets = (s: string) => s.split(".");

/** `192.168.1.20` (no prefix). */
export function isIPv4(s: string): boolean {
  const parts = octets(s);
  return parts.length === 4 && parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255 && (p === "0" || !p.startsWith("0")));
}

/** A loose IPv6 check: hex groups and colons, at most one `::`. */
export function isIPv6(s: string): boolean {
  if (!/^[0-9a-fA-F:]+$/.test(s) || !s.includes(":")) return false;
  const dbl = s.split("::").length - 1;
  if (dbl > 1) return false;
  const groups = s.split(":").filter((g) => g !== "");
  if (groups.some((g) => g.length > 4)) return false;
  return dbl === 1 ? groups.length < 8 : groups.length === 8;
}

/** Why `192.168.1.20/24` (or an IPv6 CIDR) is not a valid address with prefix, or undefined. */
export function cidrError(text: string, family: 4 | 6): string | undefined {
  const t = text.trim();
  if (!t) return "Enter an address with its prefix.";
  const m = /^([^/]+)\/(\d{1,3})$/.exec(t);
  const example = family === 4 ? "192.168.1.20/24" : "2001:db8::20/64";
  if (!m) return `Address with prefix, like ${example}.`;
  const ok = family === 4 ? isIPv4(m[1]!) : isIPv6(m[1]!);
  const prefix = Number(m[2]);
  if (!ok || prefix > (family === 4 ? 32 : 128)) return `Address with prefix, like ${example}.`;
  return undefined;
}

/** Why the optional gateway is invalid, or undefined. */
export function gatewayError(text: string, family: 4 | 6): string | undefined {
  const t = text.trim();
  if (!t) return undefined;
  return (family === 4 ? isIPv4(t) : isIPv6(t)) ? undefined : `Not an IPv${family} address.`;
}

/** PVE's minimum for a container root password. */
export const PASSWORD_MIN = 5;

const SSH_KEY = /^(?:ssh-(?:rsa|dss|ed25519)|ecdsa-sha2-nistp(?:256|384|521)|sk-(?:ssh-ed25519|ecdsa-sha2-nistp256)@openssh\.com)\s+[A-Za-z0-9+/=]+(?:\s.*)?$/;

/** The non-empty lines of an authorized_keys text. */
export const sshKeyLines = (text: string): string[] =>
  text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.startsWith("#"));

/** Why the SSH public keys text is invalid, or undefined (empty is fine). */
export function sshKeysError(text: string): string | undefined {
  const lines = sshKeyLines(text);
  const bad = lines.findIndex((l) => !SSH_KEY.test(l));
  if (bad >= 0) return lines.length > 1 ? `Line ${bad + 1} is not an SSH public key.` : "Not an SSH public key (ssh-ed25519 AAAA… comment).";
  return undefined;
}

/** Password / key checks of the container form. */
export function credentialErrors(password: string, confirm: string, keys: string): { password?: string; confirm?: string; keys?: string } {
  const out: { password?: string; confirm?: string; keys?: string } = {};
  const keyErr = sshKeysError(keys);
  if (keyErr) out.keys = keyErr;
  if (password === "" && sshKeyLines(keys).length === 0) out.password = "Set a password, an SSH key, or both.";
  else if (password !== "" && password.length < PASSWORD_MIN) out.password = `At least ${PASSWORD_MIN} characters.`;
  else if (password !== "" && password !== confirm) out.confirm = "The passwords do not match.";
  return out;
}

/** Whole GiB between 1 and 64 TiB. */
export function diskSizeError(gib: number): string | undefined {
  if (!Number.isInteger(gib) || gib < 1) return "At least 1 GiB.";
  if (gib > 65536) return "At most 64 TiB.";
  return undefined;
}

// --- storages ---------------------------------------------------------------------------

/** Enabled, active storages of the node that hold `content` (images, rootdir, iso, vztmpl). */
export function storagesFor(storages: readonly NodeStorage[] | undefined, content: string): NodeStorage[] {
  return (storages ?? []).filter(
    (s) =>
      s.enabled !== 0 &&
      s.active !== 0 &&
      (s.content ?? "")
        .split(",")
        .map((c) => c.trim())
        .includes(content),
  );
}

/** The storage to start with: the one with the most free space. */
export function roomiestStorage(list: readonly NodeStorage[]): string {
  let best: NodeStorage | undefined;
  for (const s of list) if (!best || (s.avail ?? 0) > (best.avail ?? 0)) best = s;
  return best?.storage ?? "";
}

/** Bridges of the node (Linux and OVS), sorted with vmbr0 first. */
export function bridgesOf(ifaces: readonly { iface: string; type?: string | undefined }[] | undefined): string[] {
  return (ifaces ?? [])
    .filter((i) => i.type === "bridge" || i.type === "OVSBridge")
    .map((i) => i.iface)
    .sort((a, b) => (a === "vmbr0" ? -1 : b === "vmbr0" ? 1 : a.localeCompare(b, undefined, { numeric: true })));
}

/** `local:vztmpl/debian-13-standard_13.1-2_amd64.tar.zst` -> `debian-13-standard_13.1-2_amd64.tar.zst`. */
export const volumeFile = (volid: string): string => volid.slice(volid.lastIndexOf("/") + 1) || volid;

const DISTROS: Record<string, string> = {
  almalinux: "AlmaLinux",
  archlinux: "Arch Linux",
  centos: "CentOS",
  opensuse: "openSUSE",
  rockylinux: "Rocky Linux",
};

/** `ubuntu-24.04-standard_24.04-2_amd64.tar.zst` -> "Ubuntu 24.04 (standard)". Names that
 *  do not follow Proxmox's template scheme are shown as they are. */
export function templateLabel(file: string): string {
  const m = /^([a-z]+)(?:-(\d+(?:\.\d+)*))?-([a-z][a-z0-9-]*)_/.exec(file);
  if (!m) return file;
  const [, distro = "", version, flavour = ""] = m;
  const name = DISTROS[distro] ?? distro.charAt(0).toUpperCase() + distro.slice(1);
  return `${name}${version ? ` ${version}` : ""} (${flavour.replaceAll("-", " ")})`;
}

/** Picker labels for template volumes; two that read the same are told apart by volume id. */
export function templateOptions(volids: readonly string[]): { value: string; label: string }[] {
  const labels = volids.map((v) => templateLabel(volumeFile(v)));
  return volids.map((value, i) => ({
    value,
    label: labels.indexOf(labels[i]!) === labels.lastIndexOf(labels[i]!) ? labels[i]! : value.replace(":vztmpl/", ": "),
  }));
}

// --- network ----------------------------------------------------------------------------

export type Ip4Mode = "dhcp" | "static" | "none";
export type Ip6Mode = "auto" | "dhcp" | "static" | "none";

export interface NetForm {
  bridge: string;
  ip4: Ip4Mode;
  address4: string;
  gateway4: string;
  ip6: Ip6Mode;
  address6: string;
  gateway6: string;
  firewall: boolean;
}

export const DEFAULT_NET: NetForm = {
  bridge: "vmbr0",
  ip4: "dhcp",
  address4: "",
  gateway4: "",
  ip6: "none",
  address6: "",
  gateway6: "",
  firewall: true,
};

export function netErrors(n: NetForm): Partial<Record<"bridge" | "address4" | "gateway4" | "address6" | "gateway6", string>> {
  const out: Partial<Record<"bridge" | "address4" | "gateway4" | "address6" | "gateway6", string>> = {};
  if (!n.bridge) out.bridge = "Pick a bridge.";
  if (n.ip4 === "static") {
    const a = cidrError(n.address4, 4);
    const g = gatewayError(n.gateway4, 4);
    if (a) out.address4 = a;
    if (g) out.gateway4 = g;
  }
  if (n.ip6 === "static") {
    const a = cidrError(n.address6, 6);
    const g = gatewayError(n.gateway6, 6);
    if (a) out.address6 = a;
    if (g) out.gateway6 = g;
  }
  return out;
}

/** The container's `net0`: `name=eth0,bridge=vmbr0,ip=dhcp,ip6=auto,firewall=1`. */
export function ctNet0(n: NetForm): string {
  const parts = ["name=eth0", `bridge=${n.bridge}`];
  if (n.ip4 === "dhcp") parts.push("ip=dhcp");
  else if (n.ip4 === "static") {
    parts.push(`ip=${n.address4.trim()}`);
    if (n.gateway4.trim()) parts.push(`gw=${n.gateway4.trim()}`);
  }
  if (n.ip6 === "auto" || n.ip6 === "dhcp") parts.push(`ip6=${n.ip6}`);
  else if (n.ip6 === "static") {
    parts.push(`ip6=${n.address6.trim()}`);
    if (n.gateway6.trim()) parts.push(`gw6=${n.gateway6.trim()}`);
  }
  if (n.firewall) parts.push("firewall=1");
  return parts.join(",");
}

/** "DHCP", "192.168.1.20/24 via 192.168.1.1", "SLAAC", "none". */
export function describeIp(n: NetForm, family: 4 | 6): string {
  const mode = family === 4 ? n.ip4 : n.ip6;
  if (mode === "dhcp") return "DHCP";
  if (mode === "auto") return "SLAAC";
  if (mode === "none") return "None";
  const a = (family === 4 ? n.address4 : n.address6).trim();
  const g = (family === 4 ? n.gateway4 : n.gateway6).trim();
  return g ? `${a} via ${g}` : a;
}

// --- container --------------------------------------------------------------------------

export interface CtForm {
  vmid: number;
  ostemplate: string;
  hostname: string;
  password: string;
  sshKeys: string;
  unprivileged: boolean;
  nesting: boolean;
  cores: number;
  /** MiB */
  memory: number;
  /** MiB */
  swap: number;
  storage: string;
  /** GiB */
  diskGiB: number;
  net: NetForm;
  start: boolean;
}

export type CreateBody = Record<string, string | number>;

/** Body of `POST nodes/<node>/lxc`. Empty password / keys are left out (never sent empty). */
export function ctBody(f: CtForm): CreateBody {
  const body: CreateBody = {
    vmid: f.vmid,
    ostemplate: f.ostemplate,
    hostname: f.hostname.trim(),
    unprivileged: f.unprivileged ? 1 : 0,
    cores: f.cores,
    memory: f.memory,
    swap: f.swap,
    rootfs: `${f.storage}:${f.diskGiB}`,
    net0: ctNet0(f.net),
  };
  if (f.nesting) body.features = "nesting=1";
  if (f.password) body.password = f.password;
  const keys = sshKeyLines(f.sshKeys);
  if (keys.length) body["ssh-public-keys"] = keys.join("\n");
  if (f.start) body.start = 1;
  return body;
}

// --- virtual machine --------------------------------------------------------------------

export type OsType = "l26" | "win11" | "win10" | "other";
export const OS_TYPES: { value: OsType; label: string }[] = [
  { value: "l26", label: "Linux (6.x / 2.6 kernel)" },
  { value: "win11", label: "Windows 11 / 2022 / 2025" },
  { value: "win10", label: "Windows 10 / 2016 / 2019" },
  { value: "other", label: "Other" },
];
export type Bios = "seabios" | "ovmf";

/** PVE's own default CPU type for new VMs. */
export const VM_CPU = "x86-64-v2-AES";

export interface VmForm {
  vmid: number;
  name: string;
  /** ISO volume id, or "" for no CD drive. */
  iso: string;
  ostype: OsType;
  bios: Bios;
  cores: number;
  /** MiB */
  memory: number;
  storage: string;
  /** GiB */
  diskGiB: number;
  bridge: string;
  firewall: boolean;
  agent: boolean;
  start: boolean;
}

/** Windows 11 wants UEFI and a TPM; the wizard switches to OVMF for it. */
export const needsTpm = (f: Pick<VmForm, "ostype" | "bios">): boolean => f.ostype === "win11" && f.bios === "ovmf";

/**
 * Body of `POST nodes/<node>/qemu`, as PVE's wizard would send it: q35, virtio-scsi-single
 * with an iothread disk, a virtio NIC, the agent on. OVMF adds an EFI disk (and for Windows
 * 11 a TPM) on the same storage as the disk. Without an ISO there is no CD drive.
 */
export function vmBody(f: VmForm): CreateBody {
  const body: CreateBody = {
    vmid: f.vmid,
    ostype: f.ostype,
    machine: "q35",
    bios: f.bios,
    cpu: VM_CPU,
    sockets: 1,
    cores: f.cores,
    memory: f.memory,
    scsihw: "virtio-scsi-single",
    scsi0: `${f.storage}:${f.diskGiB},iothread=1`,
    net0: `virtio,bridge=${f.bridge}${f.firewall ? ",firewall=1" : ""}`,
    agent: f.agent ? "enabled=1" : "enabled=0",
    boot: f.iso ? "order=scsi0;ide2;net0" : "order=scsi0;net0",
  };
  const name = f.name.trim();
  if (name) body.name = name;
  if (f.iso) body.ide2 = `${f.iso},media=cdrom`;
  if (f.bios === "ovmf") body.efidisk0 = `${f.storage}:1,efitype=4m,pre-enrolled-keys=1`;
  if (needsTpm(f)) body.tpmstate0 = `${f.storage}:1,version=v2.0`;
  if (f.start) body.start = 1;
  return body;
}

// --- clone ------------------------------------------------------------------------------

/** Storage types whose volumes a linked clone can share (both kinds of guest). */
const LINKED_TYPES = new Set(["lvmthin", "zfspool", "rbd", "btrfs"]);
/** File storages: VM disks in qcow2 can be linked-cloned there. */
const FILE_TYPES = new Set(["dir", "nfs", "cifs", "glusterfs", "cephfs"]);

export interface SourceDisk {
  key: string;
  storage: string;
  volume: string;
  bytes?: number;
}

/** The source guest's volumes a clone copies (CD drives, cloud-init, bind mounts and unused
 *  volumes are not cloned as disks). */
export function cloneDisks(type: GuestType, cfg: Record<string, unknown> | undefined): SourceDisk[] {
  const out: SourceDisk[] = [];
  for (const [key, value] of Object.entries(cfg ?? {})) {
    if (!isDiskKey(type, key)) continue;
    const d = parseDisk(key, value);
    if (d.kind === "unused" || d.kind === "cdrom" || d.kind === "cloudinit" || d.bind || !d.storage) continue;
    const disk: SourceDisk = { key, storage: d.storage, volume: d.volume };
    const bytes = parseSizeBytes(parseProps(value).props.size);
    if (bytes !== undefined) disk.bytes = bytes;
    out.push(disk);
  }
  return out;
}

/** Total size of the disks (undefined when none states one). */
export function disksBytes(disks: readonly SourceDisk[]): number | undefined {
  const sized = disks.filter((d) => d.bytes !== undefined);
  return sized.length ? sized.reduce((a, d) => a + (d.bytes ?? 0), 0) : undefined;
}

/**
 * Why a linked clone is not possible, or undefined when it is. Only a template can be
 * linked-cloned, and only when every disk sits on a storage that can share it: LVM-thin,
 * ZFS, Ceph RBD, Btrfs, or (VMs) a qcow2 file on a directory storage. EFI and TPM state
 * volumes are copied anyway.
 */
export function linkedCloneBlock(
  type: GuestType,
  template: boolean,
  disks: readonly SourceDisk[],
  storages: readonly NodeStorage[] | undefined,
): string | undefined {
  if (!template) return "Only a template can be linked-cloned.";
  if (!storages) return "Checking the storages…";
  for (const d of disks) {
    if (type === "qemu" && (d.key.startsWith("efidisk") || d.key.startsWith("tpmstate"))) continue;
    const st = storages.find((s) => s.storage === d.storage)?.type ?? "";
    if (LINKED_TYPES.has(st)) continue;
    if (type === "qemu" && FILE_TYPES.has(st) && /\.qcow2$/.test(d.volume)) continue;
    return `${d.key} is on ${d.storage}${st ? ` (${st})` : ""}, which cannot share it with a linked clone.`;
  }
  return undefined;
}

export interface CloneRequest {
  type: GuestType;
  newid: number;
  /** VM name / CT hostname; empty lets PVE name it "Copy-of-…". */
  name: string;
  full: boolean;
  /** Full clone only; "" keeps each disk on its storage. */
  storage: string;
}

/** Body of `POST nodes/<node>/(qemu|lxc)/<vmid>/clone`. `storage` only goes with a full
 *  clone (PVE refuses it on a linked one). There is no `start`: the caller starts the guest
 *  when the clone task has finished. */
export function cloneBody(r: CloneRequest): CreateBody {
  const body: CreateBody = { newid: r.newid, full: r.full ? 1 : 0 };
  const name = r.name.trim();
  if (name) body[r.type === "qemu" ? "name" : "hostname"] = name;
  if (r.full && r.storage) body.storage = r.storage;
  return body;
}

/** Free space check for a new disk: undefined when unknown. */
export function fitsGiB(s: Pick<NodeStorage, "avail"> | undefined, gib: number): boolean | undefined {
  if (s?.avail === undefined) return undefined;
  return gib * 1024 ** 3 <= s.avail;
}
