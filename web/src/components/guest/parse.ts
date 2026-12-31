/** Pure parsers and shaping helpers for the guest screen (no React, no fetch): PVE
 *  property strings, the snapshot tree, guest interfaces. Tested in parse.test.ts. */
import { isMinorAddress } from "../../../../server/src/addresses.ts";
import { isIpv4, isIpv6 } from "../../lib/firewall-edit.ts";
import type { GuestType, PveTask } from "../../lib/pve-types.ts";
import { toNum } from "../../lib/storage-queries.ts";
import { formatMiB } from "./resources.ts";

// --- property strings -----------------------------------------------------------------

export interface PropString {
  /** First item when it has no `key=` (the volume of a disk, the path of a device). */
  head?: string;
  props: Record<string, string>;
  /** Keys in the order they appear. */
  order: string[];
}

/** "local-lvm:vm-1-disk-0,size=8G,ssd=1" -> head + props. Values keep any further `=`. */
export function parseProps(input: unknown): PropString {
  const out: PropString = { props: {}, order: [] };
  if (typeof input !== "string" && typeof input !== "number") return out;
  const parts = String(input)
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  parts.forEach((part, i) => {
    const eq = part.indexOf("=");
    if (eq <= 0) {
      if (i === 0) out.head = part;
      else {
        out.props[part] = "";
        out.order.push(part);
      }
      return;
    }
    const key = part.slice(0, eq);
    out.props[key] = part.slice(eq + 1);
    out.order.push(key);
  });
  return out;
}

const truthy = (v: string | undefined): boolean => v === "1" || v === "on" || v === "yes" || v === "true";
const falsy = (v: string | undefined): boolean => v === "0" || v === "off" || v === "no" || v === "false";

/** "280G" -> "280 GiB", "4M" -> "4 MiB", "512" (lxc: GiB implied is NOT assumed) -> "512". */
export function formatConfigSize(size: string | undefined): string | undefined {
  if (!size) return undefined;
  const m = /^(\d+(?:\.\d+)?)([KMGT])?$/i.exec(size.trim());
  if (!m) return size;
  const unit = m[2] ? `${m[2].toUpperCase()}iB` : "B";
  return `${m[1]} ${unit}`;
}

// --- disks ----------------------------------------------------------------------------

export type DiskKind = "disk" | "cdrom" | "cloudinit" | "efi" | "tpm" | "unused" | "rootfs" | "mountpoint";

export interface ParsedDisk {
  /** Config key: scsi0, rootfs, mp1 ... */
  key: string;
  kind: DiskKind;
  /** Storage id, absent for bind mounts, device paths and empty drives. */
  storage?: string;
  /** Volume name within the storage, or the host path of a bind mount, or "none". */
  volume: string;
  /** True when `volume` is a host path (lxc bind mount / device mount). */
  bind: boolean;
  /** Human size ("280 GiB"). */
  size?: string;
  /** lxc: where it is mounted inside the container. */
  mountpoint?: string;
  /** Short human flags: "ssd", "discard", "no backup", "read-only", "cache=none". */
  flags: string[];
}

const QEMU_DISK = /^(scsi|virtio|sata|ide)\d+$/;
export function isDiskKey(type: GuestType, key: string): boolean {
  if (type === "qemu") return QEMU_DISK.test(key) || key === "efidisk0" || key === "tpmstate0" || /^unused\d+$/.test(key);
  return key === "rootfs" || /^mp\d+$/.test(key) || /^unused\d+$/.test(key);
}

/** Whether a vzdump backup takes the disk's data. A VM's disk and a container's root disk are
 *  taken unless `backup=0`; a container's other mount points only with `backup=1`, and a
 *  bind or device mount never. */
export function inBackup(key: string, value: unknown): boolean {
  const p = parseProps(value);
  const { backup } = p.props;
  if (!/^mp\d+$/.test(key)) return !falsy(backup);
  return truthy(backup) && !(p.head ?? p.props.volume ?? "").startsWith("/");
}

const DISK_SKIP = new Set(["size", "media", "mp", "file", "volume"]);
const DISK_FLAG_LABEL: Record<string, string> = {
  ro: "read-only",
  "pre-enrolled-keys": "pre-enrolled keys",
};

export function parseDisk(key: string, value: unknown): ParsedDisk {
  const p = parseProps(value);
  const file = p.head ?? p.props.file ?? p.props.volume ?? "";
  const bind = file.startsWith("/");
  const colon = bind ? -1 : file.indexOf(":");
  const disk: ParsedDisk = {
    key,
    kind: "disk",
    volume: colon > 0 ? file.slice(colon + 1) : file || "none",
    bind,
    flags: [],
  };
  if (colon > 0) disk.storage = file.slice(0, colon);

  if (key === "rootfs") disk.kind = "rootfs";
  else if (/^mp\d+$/.test(key)) disk.kind = "mountpoint";
  else if (/^unused\d+$/.test(key)) disk.kind = "unused";
  else if (key.startsWith("efidisk")) disk.kind = "efi";
  else if (key.startsWith("tpmstate")) disk.kind = "tpm";
  else if (/cloudinit/.test(disk.volume)) disk.kind = "cloudinit";
  else if (p.props.media === "cdrom") disk.kind = "cdrom";

  const size = formatConfigSize(p.props.size);
  if (size) disk.size = size;
  if (p.props.mp) disk.mountpoint = p.props.mp;
  else if (key === "rootfs") disk.mountpoint = "/";

  for (const k of p.order) {
    if (DISK_SKIP.has(k)) continue;
    const v = p.props[k];
    if (k === "discard") {
      if (v === "on" || truthy(v)) disk.flags.push("discard");
      continue;
    }
    if (k === "backup") {
      // Backups include a disk unless told otherwise; only the exception is news.
      if (falsy(v)) disk.flags.push("no backup");
      continue;
    }
    if (truthy(v)) disk.flags.push(DISK_FLAG_LABEL[k] ?? k);
    else if (falsy(v)) continue;
    else disk.flags.push(v ? `${k}=${v}` : k);
  }
  // The exception is often not written: a mount point without `backup=1` is left out.
  if (disk.kind === "mountpoint" && !inBackup(key, value) && !disk.flags.includes("no backup")) disk.flags.push("no backup");
  return disk;
}

// --- network devices ------------------------------------------------------------------

export interface ParsedNet {
  key: string;
  /** qemu NIC model (virtio, e1000 ...) or lxc type (veth). */
  model?: string;
  /** lxc: interface name inside the container. */
  name?: string;
  mac?: string;
  bridge?: string;
  vlan?: string;
  /** undefined = not stated in the config. */
  firewall?: boolean;
  /** lxc static config: "dhcp", "192.168.1.5/24" ... */
  ip?: string;
  gw?: string;
  ip6?: string;
  gw6?: string;
  rate?: string;
  mtu?: string;
  linkDown: boolean;
  /** Everything else, as "key=value". */
  extra: string[];
}

const MAC = /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/i;
const NET_KNOWN = new Set(["bridge", "tag", "firewall", "ip", "gw", "ip6", "gw6", "rate", "mtu", "link_down", "name", "hwaddr", "type", "macaddr", "model"]);

export function parseNet(key: string, value: unknown): ParsedNet {
  const p = parseProps(value);
  const net: ParsedNet = { key, linkDown: truthy(p.props.link_down), extra: [] };
  const set = <K extends keyof ParsedNet>(k: K, v: ParsedNet[K] | undefined) => {
    if (v !== undefined && v !== "") net[k] = v;
  };
  // qemu: "<model>=<MAC>"; lxc: "hwaddr=<MAC>,type=veth,name=eth0"
  for (const k of p.order) {
    const v = p.props[k];
    if (NET_KNOWN.has(k)) continue;
    if (v !== undefined && MAC.test(v) && !net.mac) {
      net.model = k;
      net.mac = v.toUpperCase();
    } else net.extra.push(v ? `${k}=${v}` : k);
  }
  if (p.head && !net.model) net.model = p.head; // "virtio" without a MAC
  set("model", p.props.model ?? p.props.type ?? net.model);
  set("mac", (p.props.hwaddr ?? p.props.macaddr)?.toUpperCase() ?? net.mac);
  set("name", p.props.name);
  set("bridge", p.props.bridge);
  set("vlan", p.props.tag);
  set("ip", p.props.ip);
  set("gw", p.props.gw);
  set("ip6", p.props.ip6);
  set("gw6", p.props.gw6);
  set("rate", p.props.rate);
  set("mtu", p.props.mtu);
  if (p.props.firewall !== undefined) net.firewall = truthy(p.props.firewall);
  return net;
}

// --- config view ----------------------------------------------------------------------

export interface ConfigRow {
  label: string;
  value: string;
  mono?: boolean;
  wrap?: boolean;
}
export interface ConfigGroup {
  title: string;
  rows: ConfigRow[];
}
export interface ConfigView {
  groups: ConfigGroup[];
  disks: ParsedDisk[];
  nets: ParsedNet[];
  /** Keys nothing above understood (never secrets). */
  raw: ConfigRow[];
  cloudInit: boolean;
}

/** Never rendered, not even in the raw list. */
const SECRET_KEYS = new Set(["cipassword", "sshkeys"]);
const HIDDEN_KEYS = new Set(["digest"]);

const OS_TYPES: Record<string, string> = {
  l26: "Linux (6.x - 2.6 kernel)",
  l24: "Linux (2.4 kernel)",
  win11: "Windows 11 / 2022 / 2025",
  win10: "Windows 10 / 2016 / 2019",
  win8: "Windows 8 / 2012",
  win7: "Windows 7 / 2008 R2",
  wvista: "Windows Vista / 2008",
  wxp: "Windows XP / 2003",
  w2k: "Windows 2000",
  solaris: "Solaris",
  other: "Other",
};
const BIOS: Record<string, string> = { ovmf: "OVMF (UEFI)", seabios: "SeaBIOS" };

const yesNo = (v: unknown): string => (truthy(String(v)) ? "Yes" : "No");
const natural = (a: string, b: string): number => a.localeCompare(b, undefined, { numeric: true });

/** QEMU `memory` is "4096" or (PVE 8+) "current=4096[,max=...]"; LXC sends a number. */
export function parseMemoryMiB(v: unknown): number | undefined {
  const p = parseProps(v);
  const s = p.props.current ?? p.head;
  return s && Number.isFinite(Number(s)) ? Number(s) : undefined;
}

function mib(v: unknown): string | undefined {
  const n = toNum(v);
  return n === undefined ? undefined : formatMiB(n);
}

/** "order=8,up=30,down=60" -> "order 8 · wait 30 s after start · 60 s shutdown timeout" */
export function describeStartup(v: unknown): string {
  const p = parseProps(v);
  const order = p.props.order ?? p.head;
  const out: string[] = [];
  if (order && order !== "any") out.push(`order ${order}`);
  if (p.props.up) out.push(`wait ${p.props.up} s after start`);
  if (p.props.down) out.push(`${p.props.down} s shutdown timeout`);
  return out.join(" · ") || String(v);
}

/** "order=scsi0;net0" -> "scsi0, net0"; the legacy "cdn" form is passed through. */
export function describeBoot(v: unknown): string {
  const p = parseProps(v);
  if (p.props.order !== undefined) return p.props.order.split(";").filter(Boolean).join(", ") || "none";
  return String(v);
}

/** Flags of a "k=1,k2=0,k3=x" string that are on, plus non-boolean ones as k=v. */
export function enabledFlags(v: unknown): string[] {
  const p = parseProps(v);
  const out: string[] = [];
  if (p.head) out.push(p.head);
  for (const k of p.order) {
    const val = p.props[k];
    if (truthy(val)) out.push(k);
    else if (!falsy(val)) out.push(val ? `${k}=${val}` : k);
  }
  return out;
}

export function agentEnabled(v: unknown): boolean {
  if (v === undefined || v === null) return false;
  const p = parseProps(v);
  return truthy(p.props.enabled ?? p.head);
}

export function buildConfigView(type: GuestType, cfg: Record<string, unknown>): ConfigView {
  const left = new Map<string, unknown>(Object.entries(cfg));
  const take = (key: string): unknown => {
    const v = left.get(key);
    left.delete(key);
    return v;
  };
  const has = (v: unknown): boolean => v !== undefined && v !== null && v !== "";
  const str = (v: unknown): string => String(v);
  const keysLike = (re: RegExp): string[] => [...left.keys()].filter((k) => re.test(k)).sort(natural);
  const groups: ConfigGroup[] = [];
  const push = (title: string, rows: (ConfigRow | false | undefined)[]) => {
    const real = rows.filter((r): r is ConfigRow => !!r);
    if (real.length) groups.push({ title, rows: real });
  };
  const row = (label: string, v: unknown, opts: Partial<ConfigRow> = {}): ConfigRow | false =>
    has(v) && { label, value: str(v), ...opts };

  // Shown elsewhere on the screen (header, notes card, quick settings).
  for (const k of ["name", "hostname", "description", "tags", "onboot", "template", "lock"]) take(k);

  const cores = take("cores");
  const sockets = take("sockets");
  const nSockets = Number(sockets ?? 1) || 1;
  const coreText = has(cores)
    ? nSockets > 1
      ? `${nSockets * Number(cores)} (${nSockets} sockets × ${str(cores)})`
      : str(cores)
    : type === "lxc"
      ? "all host cores"
      : undefined;
  push("CPU", [
    row("Cores", coreText),
    row("Type", take("cpu"), { mono: true }),
    row("vCPUs online", take("vcpus")),
    row("CPU limit", take("cpulimit")),
    row("CPU units", take("cpuunits")),
    row("NUMA", has(left.get("numa")) && truthy(str(left.get("numa"))) ? "Yes" : undefined),
  ]);
  take("numa");

  const balloon = take("balloon");
  push("Memory", [
    row("Memory", mib(parseMemoryMiB(take("memory")))),
    has(balloon) && { label: "Ballooning", value: Number(balloon) === 0 ? "Off" : `minimum ${mib(balloon)}` },
    row("Shares", take("shares")),
    type === "lxc" && row("Swap", mib(take("swap"))),
  ]);

  const disks = keysLike(/^(scsi|virtio|sata|ide|efidisk|tpmstate|unused|mp)\d+$|^rootfs$/)
    .filter((k) => isDiskKey(type, k))
    .map((k) => parseDisk(k, take(k)));
  const diskOrder: DiskKind[] = ["rootfs", "disk", "mountpoint", "efi", "tpm", "cloudinit", "cdrom", "unused"];
  disks.sort((a, b) => diskOrder.indexOf(a.kind) - diskOrder.indexOf(b.kind) || natural(a.key, b.key));

  const nets = keysLike(/^net\d+$/).map((k) => parseNet(k, take(k)));

  // Cloud-init (qemu)
  let cloudInit = disks.some((d) => d.kind === "cloudinit");
  if (type === "qemu") {
    const pw = take("cipassword");
    const keys = take("sshkeys");
    let keyCount = 0;
    if (typeof keys === "string") {
      let decoded = keys;
      try {
        decoded = decodeURIComponent(keys);
      } catch {
        /* keep as is */
      }
      keyCount = decoded.split("\n").filter((l) => l.trim()).length;
    }
    const rows: (ConfigRow | false)[] = [
      row("User", take("ciuser"), { mono: true }),
      has(pw) && { label: "Password", value: "set" },
      keyCount > 0 && { label: "SSH keys", value: `${keyCount} ${keyCount === 1 ? "key" : "keys"}` },
      ...keysLike(/^ipconfig\d+$/).map((k) => row(`IP config ${k.replace("ipconfig", "net")}`, take(k), { mono: true, wrap: true })),
      row("Custom files", take("cicustom"), { mono: true, wrap: true }),
      row("Type", take("citype")),
      has(left.get("ciupgrade")) && { label: "Upgrade packages", value: yesNo(left.get("ciupgrade")) },
    ];
    take("ciupgrade");
    if (rows.some(Boolean)) cloudInit = true;
    if (cloudInit) {
      rows.push(row("DNS server", take("nameserver"), { mono: true, wrap: true }), row("Search domain", take("searchdomain"), { mono: true }));
      push("Cloud-init", rows.some(Boolean) ? rows : [{ label: "Drive", value: "attached" }]);
    }
  }

  take("startup"); // next to "Start at boot"
  const agent = take("agent");
  const os = take("ostype");
  const bios = take("bios");
  const protection = take("protection");
  const features = take("features");
  const unpriv = take("unprivileged");
  push(type === "qemu" ? "Boot and options" : "Options", [
    type === "qemu" && row("Boot order", has(left.get("boot")) ? describeBoot(left.get("boot")) : undefined, { mono: true }),
    row("OS type", has(os) ? (type === "qemu" ? (OS_TYPES[str(os)] ?? str(os)) : str(os)) : undefined),
    type === "lxc" && row("Architecture", take("arch")),
    type === "lxc" && { label: "Unprivileged", value: yesNo(unpriv ?? 0) },
    type === "lxc" && row("Features", has(features) ? enabledFlags(features).join(", ") || "none" : undefined),
    row("BIOS", has(bios) ? (BIOS[str(bios)] ?? str(bios)) : type === "qemu" ? "SeaBIOS" : undefined),
    row("Machine", take("machine"), { mono: true }),
    row("SCSI controller", take("scsihw"), { mono: true }),
    row("Display", take("vga"), { mono: true }),
    type === "qemu" && {
      label: "Guest agent",
      value: agentEnabled(agent)
        ? ["enabled", ...enabledFlags(agent).filter((f) => f !== "enabled" && f !== "1")].join(" · ").replaceAll("_", " ")
        : "disabled",
    },
    ...keysLike(/^serial\d+$/).map((k) => row(`Serial port ${k.replace("serial", "")}`, take(k), { mono: true })),
    row("Protection", has(protection) && truthy(str(protection)) ? "Yes" : undefined),
    row("Timezone", take("timezone")),
    type === "lxc" && row("DNS server", take("nameserver"), { mono: true, wrap: true }),
    type === "lxc" && row("Search domain", take("searchdomain"), { mono: true }),
    row("Hotplug", take("hotplug")),
    row("Console mode", take("cmode")),
  ]);
  take("boot");

  const pass: (ConfigRow | false)[] = [
    ...keysLike(/^hostpci\d+$/).map((k) => row(`PCI ${k.replace("hostpci", "")}`, take(k), { mono: true, wrap: true })),
    ...keysLike(/^usb\d+$/).map((k) => row(`USB ${k.replace("usb", "")}`, take(k), { mono: true, wrap: true })),
    ...keysLike(/^dev\d+$/).map((k) => row(`Device ${k.replace("dev", "")}`, take(k), { mono: true, wrap: true })),
  ];
  // lxc: raw `lxc.*` lines arrive as [key, value] pairs.
  const lxcLines = take("lxc");
  const rawLxc: ConfigRow[] = [];
  if (Array.isArray(lxcLines)) {
    let n = 0;
    for (const pair of lxcLines) {
      if (!Array.isArray(pair)) continue;
      const k = String(pair[0] ?? "");
      const v = String(pair[1] ?? "").replace(/\s+/g, " ").trim();
      if (k === "lxc.mount.entry") pass.push({ label: `Mount ${n++}`, value: v, mono: true, wrap: true });
      else rawLxc.push({ label: k, value: v || "(empty)", mono: true, wrap: true });
    }
  }
  push("Passthrough", pass);

  const raw: ConfigRow[] = [...left.entries()]
    .filter(([k]) => !SECRET_KEYS.has(k) && !HIDDEN_KEYS.has(k))
    .sort(([a], [b]) => natural(a, b))
    .map(([k, v]) => ({ label: k, value: typeof v === "object" ? JSON.stringify(v) : String(v), mono: true, wrap: true }));
  raw.push(...rawLxc);

  return { groups, disks, nets, raw, cloudInit };
}

// --- pending changes ------------------------------------------------------------------

export interface PendingItem {
  key: string;
  value?: unknown;
  pending?: unknown;
  delete?: number;
}
export interface PendingChange {
  key: string;
  from: string | undefined;
  /** undefined = the key will be removed. */
  to: string | undefined;
}

/** Items that differ from the running config (PVE lists every key; only some are pending). */
export function pendingChanges(items: PendingItem[] | undefined): PendingChange[] {
  const out: PendingChange[] = [];
  for (const it of items ?? []) {
    if (HIDDEN_KEYS.has(it.key)) continue;
    const secret = SECRET_KEYS.has(it.key);
    const show = (v: unknown) => (v === undefined || v === null ? undefined : secret ? "(hidden)" : String(v));
    if (it.delete) out.push({ key: it.key, from: show(it.value), to: undefined });
    else if (it.pending !== undefined) out.push({ key: it.key, from: show(it.value), to: show(it.pending) });
  }
  return out.sort((a, b) => natural(a.key, b.key));
}

// --- snapshots ------------------------------------------------------------------------

export interface Snapshot {
  name: string;
  description?: string;
  /** Epoch seconds; absent on the `current` pseudo entry. */
  snaptime?: number;
  parent?: string;
  vmstate?: 0 | 1;
  running?: 0 | 1;
}

export interface SnapshotRow {
  snap: Snapshot;
  /** Indentation level: 0 is the line leading to the current state. */
  depth: number;
  /** The `current` pseudo entry ("You are here"). */
  isCurrent: boolean;
  /** Set when the row above is not this snapshot's parent (so the UI can say "from X"). */
  from?: string;
}

/** Order snapshots as an indented timeline: parents before children; the chain that leads
 *  to the current state stays at the left edge and side branches are indented under the
 *  snapshot they forked from. Orphans (missing parent) and cycles still show up. */
export function orderSnapshots(list: Snapshot[]): SnapshotRow[] {
  const byName = new Map(list.map((s) => [s.name, s]));
  const children = new Map<string, Snapshot[]>();
  const roots: Snapshot[] = [];
  for (const s of list) {
    if (s.parent && s.parent !== s.name && byName.has(s.parent)) {
      const arr = children.get(s.parent) ?? [];
      arr.push(s);
      children.set(s.parent, arr);
    } else roots.push(s);
  }
  const time = (s: Snapshot) => (s.name === "current" ? Number.POSITIVE_INFINITY : (s.snaptime ?? 0));
  const byTime = (a: Snapshot, b: Snapshot) => time(a) - time(b) || a.name.localeCompare(b.name);

  // Which snapshots are ancestors of `current`?
  const trunk = new Set<string>();
  for (let s = byName.get("current"), guard = 0; s && guard <= list.length; guard++) {
    trunk.add(s.name);
    s = s.parent ? byName.get(s.parent) : undefined;
  }

  const out: SnapshotRow[] = [];
  const seen = new Set<string>();
  const visit = (s: Snapshot, depth: number) => {
    if (seen.has(s.name)) return;
    seen.add(s.name);
    const row: SnapshotRow = { snap: s, depth, isCurrent: s.name === "current" };
    const prev = out[out.length - 1];
    if (s.parent && byName.has(s.parent) && prev && prev.snap.name !== s.parent) row.from = s.parent;
    out.push(row);
    const kids = [...(children.get(s.name) ?? [])].sort(byTime);
    if (!kids.length) return;
    // The child continuing the main line: towards `current`, else the newest.
    const main = kids.find((k) => trunk.has(k.name)) ?? kids[kids.length - 1];
    for (const k of kids) if (k !== main) visit(k, depth + 1);
    if (main) visit(main, depth);
  };
  for (const r of [...roots].sort(byTime)) visit(r, 0);
  for (const s of [...list].sort(byTime)) visit(s, 0); // anything left: a cycle
  return out;
}

/** Why PVE would refuse this snapshot name, or undefined when it is fine. */
export function snapshotNameError(name: string, existing: readonly string[] = []): string | undefined {
  if (!name) return "Give the snapshot a name.";
  if (!/^[A-Za-z]/.test(name)) return "Must start with a letter.";
  if (!/^[A-Za-z0-9_-]+$/.test(name)) return "Only letters, digits, _ and - are allowed.";
  if (name.length < 2) return "At least 2 characters.";
  if (name.length > 40) return "At most 40 characters.";
  if (name === "current") return "\"current\" is reserved.";
  if (existing.includes(name)) return "A snapshot with this name already exists.";
  return undefined;
}

/** Default name for a new snapshot: "snap-20261120-1405" (local time). */
export function defaultSnapshotName(now: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `snap-${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}`;
}

// --- tags -----------------------------------------------------------------------------

export function tagError(tag: string): string | undefined {
  if (!/^[a-z0-9_][a-z0-9_+.-]*$/i.test(tag)) return "Tags use letters, digits and _ - + . and cannot start with - + or .";
  return undefined;
}

// --- guest interfaces -----------------------------------------------------------------

export interface GuestAddress {
  address: string;
  prefix?: number;
  family: 4 | 6;
  /** Loopback or link-local: hidden unless the user asks for everything. */
  minor: boolean;
}
export interface GuestInterface {
  name: string;
  mac?: string;
  addresses: GuestAddress[];
}

/** A guest answers for itself through its agent, as much and whatever it likes. */
const MAX_INTERFACES = 64;
const MAX_ADDRESSES = 256;
const MAX_NAME = 64;

/** An IPv4 or IPv6 address and nothing else (IPv6 may name a zone, "fe80::1%eth0"). What
 *  passes here is offered for copying, so it cannot carry spaces or line breaks. */
function isAddress(s: string): boolean {
  const zone = s.indexOf("%");
  if (zone < 0) return isIpv4(s) || isIpv6(s);
  return isIpv6(s.slice(0, zone)) && /^[A-Za-z0-9._-]{1,64}$/.test(s.slice(zone + 1));
}

/** Normalise `lxc/{id}/interfaces` (array; types inet/inet6, string prefix) and
 *  `qemu/{id}/agent/network-get-interfaces` ({result: [...]}; types ipv4/ipv6). */
export function normaliseInterfaces(raw: unknown): GuestInterface[] {
  const list: unknown = Array.isArray(raw) ? raw : (raw as { result?: unknown } | null | undefined)?.result;
  if (!Array.isArray(list)) return [];
  const out: GuestInterface[] = [];
  for (const item of list) {
    if (out.length >= MAX_INTERFACES) break;
    if (!item || typeof item !== "object") continue;
    const it = item as Record<string, unknown>;
    const name = typeof it.name === "string" ? it.name.slice(0, MAX_NAME) : "?";
    const iface: GuestInterface = { name, addresses: [] };
    const mac = it["hardware-address"] ?? it.hwaddr;
    if (typeof mac === "string" && mac && mac !== "00:00:00:00:00:00") iface.mac = mac.slice(0, MAX_NAME).toUpperCase();
    const seen = new Set<string>();
    const add = (address: unknown, prefix: unknown, family?: unknown) => {
      if (iface.addresses.length >= MAX_ADDRESSES) return;
      if (typeof address !== "string" || !isAddress(address) || seen.has(address)) return;
      seen.add(address);
      const fam: 4 | 6 = family === "ipv6" || family === "inet6" || address.includes(":") ? 6 : 4;
      const addr: GuestAddress = { address, family: fam, minor: isMinorAddress(address) };
      const p = Number(prefix);
      if (prefix !== undefined && prefix !== null && prefix !== "" && Number.isInteger(p) && p >= 0 && p <= (fam === 4 ? 32 : 128)) addr.prefix = p;
      iface.addresses.push(addr);
    };
    if (Array.isArray(it["ip-addresses"])) {
      for (const a of it["ip-addresses"] as Record<string, unknown>[]) add(a?.["ip-address"], a?.prefix, a?.["ip-address-type"]);
    }
    for (const k of ["inet", "inet6"] as const) {
      const v = it[k];
      if (typeof v === "string" && v) {
        const [address, prefix] = v.split("/");
        add(address, prefix, k);
      }
    }
    iface.addresses.sort((a, b) => a.family - b.family || Number(a.minor) - Number(b.minor));
    out.push(iface);
  }
  return out;
}

/** The address people mean: a routable one, IPv4 first, and not a bridge the guest made for
 *  its own containers or tunnels unless nothing else has one. */
export function mainAddress(list: readonly GuestInterface[]): string | undefined {
  const own = list.filter((i) => !/^(docker|veth|br-|virbr|cni|flannel|cali|tailscale|wg|tun)/.test(i.name));
  for (const ifaces of [own, list]) {
    const found = ifaces.flatMap((i) => i.addresses).filter((a) => !a.minor);
    const best = found.find((a) => a.family === 4) ?? found[0];
    if (best) return best.address;
  }
  return undefined;
}

// --- filesystems ----------------------------------------------------------------------

export interface GuestFilesystem {
  /** The device as the agent names it ("sda1", a Windows volume id, a ZFS dataset). */
  name: string;
  mountpoint: string;
  used: number;
  total: number;
  /** used/total, 0..1. */
  fraction: number;
}

/** Images, memory and layered views: full by design, or not a disk at all. */
const NO_DISK =
  /^(squashfs|erofs|iso9660|cdfs|udf|tmpfs|ramfs|devtmpfs|devfs|overlay|overlayfs|aufs|proc|procfs|sysfs|cgroup2?|devpts|efivarfs|fdescfs|autofs|nullfs|fuse\.(squashfuse|snapfuse|lxcfs))$/;
/** Windows volumes without a drive letter or folder: recovery and boot partitions nobody can clear. */
const UNNAMED_VOLUME = /^(system reserved$|\\\\\?\\volume\{)/i;
const MAX_FILESYSTEMS = 256;
const MAX_MOUNTPOINT = 512;

/** `qemu/{id}/agent/get-fsinfo` ({result: [...]}), fullest first. Entries that say nothing are
 *  left out, and a filesystem mounted more than once is listed once, at its shortest path.
 *  `total-bytes` is what a user can fill, as `df` counts it; the privileged total adds the
 *  blocks reserved for root and only stands in when the other is absent. */
export function parseFilesystems(raw: unknown): GuestFilesystem[] {
  const list: unknown = Array.isArray(raw) ? raw : (raw as { result?: unknown } | null | undefined)?.result;
  if (!Array.isArray(list)) return [];
  const found = new Map<string, GuestFilesystem>();
  const datasets = new Map<string, Map<string, { used: number; free: number }>>();
  for (const item of list.slice(0, MAX_FILESYSTEMS)) {
    if (!item || typeof item !== "object") continue;
    const it = item as Record<string, unknown>;
    const mountpoint = typeof it.mountpoint === "string" ? it.mountpoint.slice(0, MAX_MOUNTPOINT) : "";
    const type = typeof it.type === "string" ? it.type.toLowerCase() : "";
    if (!mountpoint || NO_DISK.test(type) || UNNAMED_VOLUME.test(mountpoint)) continue;
    const total = toNum(it["total-bytes"]) ?? toNum(it["total-bytes-privileged"]);
    const used = toNum(it["used-bytes"]);
    if (total === undefined || total <= 0 || used === undefined || used < 0) continue;
    const name = typeof it.name === "string" ? it.name.slice(0, MAX_MOUNTPOINT) : "";
    // Bind mounts and btrfs subvolumes repeat the device and its size. ZFS datasets have
    // names of their own, but share the pool that is named first.
    const key = type === "zfs" && name ? `zfs ${name.split("/")[0]}` : `${type} ${name || mountpoint} ${total}`;
    if (type === "zfs" && name) {
      const pool = datasets.get(key) ?? new Map<string, { used: number; free: number }>();
      datasets.set(key, pool.set(name, { used, free: Math.max(0, total - used) }));
    }
    const had = found.get(key);
    if (had && had.mountpoint.length <= mountpoint.length) continue;
    found.set(key, { name, mountpoint, used, total, fraction: Math.min(1, used / total) });
  }
  // A dataset counts as its total what it holds plus what the pool has free: an almost empty one
  // looks roomy on a full pool. All of them together against that free space tell the truth.
  for (const [key, pool] of datasets) {
    const row = found.get(key);
    if (!row) continue;
    row.used = 0;
    let free = 0;
    for (const d of pool.values()) {
      row.used += d.used;
      free = Math.max(free, d.free);
    }
    row.total = row.used + free;
    row.fraction = row.used / row.total;
  }
  return [...found.values()].sort((a, b) => b.fraction - a.fraction || a.mountpoint.localeCompare(b.mountpoint));
}

/** A path as its start and its last part, so that a long one is cut in the middle: the end is
 *  what tells two apart. The second part is empty when there is nothing to keep. */
export function splitPath(path: string): [head: string, tail: string] {
  // The last separator that something follows: not the one that ends "C:\".
  const at = Math.max(path.lastIndexOf("/", path.length - 2), path.lastIndexOf("\\", path.length - 2));
  return at > 0 ? [path.slice(0, at), path.slice(at)] : [path, ""];
}

// --- misc -----------------------------------------------------------------------------

/** The task that explains why a guest is stopped: its failed start, or the shutdown or stop
 *  that was its last power action. Undefined when the newest one says neither (it went
 *  down from inside, or nothing is in the history). */
export function stopReason(tasks: readonly PveTask[]): { task: PveTask; kind: "failed" | "shutdown" | "stop" } | undefined {
  const task = [...tasks].sort((a, b) => (b.starttime ?? 0) - (a.starttime ?? 0)).find((t) => /^(qm|vz|ha)(start|stop|shutdown|reboot)$/.test(t.type));
  if (!task?.endtime) return undefined;
  const action = task.type.slice(2);
  const failed = !!task.status && task.status !== "OK" && !/^WARNINGS/i.test(task.status);
  if (action === "start" || action === "reboot") return failed ? { task, kind: "failed" } : undefined;
  return failed ? undefined : { task, kind: action as "shutdown" | "stop" };
}

export function formatPressure(v: number | null | undefined): string {
  if (v === undefined || v === null || !Number.isFinite(v)) return "–";
  return `${v.toFixed(v >= 10 ? 1 : 2)}%`;
}
