/**
 * "Test this backup", the decisions only: what a restored guest's config may keep before it is
 * started, which id and space it may take, and what cleanup may do to what it finds. No I/O;
 * restore-test-service.ts runs the job. Everything fails closed: a config key that is not
 * listed here stops the guest from being started.
 */
import { volumeOwners } from "./pvepath.ts";

export type TestGuestType = "qemu" | "lxc";

/** What the test wrote about one backup. */
export interface TestResult {
  host: string;
  volid: string;
  /** The guest the backup was taken of. */
  vmid: number;
  type: TestGuestType;
  /** Epoch seconds. */
  backupTime: number;
  /** Epoch milliseconds. */
  at: number;
  /** `unsafe`: it was restored but never started. */
  outcome: "passed" | "failed" | "unsafe";
  message: string;
  ranSeconds: number;
  /** `none`: a VM without the guest agent, or a container; `unchecked`: it could not be asked. */
  agent: "answered" | "silent" | "none" | "unchecked";
}

/** The end of the newest test on a host, cancelled ones included. */
export interface TestEnd {
  volid: string;
  at: number;
  outcome: TestResult["outcome"] | "cancelled";
  message: string;
}

export type TestPhase = "restore" | "secure" | "start" | "watch" | "stop" | "delete" | "leftover";

/** A temporary guest a test has made, and when (epoch ms; `to` null while the job runs). */
export interface TestCopy {
  vmid: number;
  /** Once the job is over, only a guest of this name is the copy: the id may be another's by now. */
  name: string | null;
  from: number;
  to: number | null;
}

export const isCopy = (copies: readonly TestCopy[], g: { vmid: number; name?: string }) => copies.some((c) => c.vmid === g.vmid && (c.name === null || c.name === g.name));

export interface TestRun {
  id: string;
  host: string;
  node: string;
  type: TestGuestType;
  volid: string;
  sourceVmid: number;
  sourceName: string;
  backupTime: number;
  /** Target storage of the temporary guest's disks. */
  storage: string;
  /** The temporary guest. */
  vmid: number;
  name: string;
  /** Random per job; in the guest's name from the restore on, and in its notes once secured. */
  token: string;
  phase: TestPhase;
  restoreUpid?: string;
  /** The notes carrying the token were written. */
  marked: boolean;
  startedAt: number;
  cancel: boolean;
  /** Set before cleanup, so a restart keeps it. */
  verdict?: Pick<TestResult, "outcome" | "message" | "ranSeconds" | "agent">;
  cancelled?: boolean;
  restoreWarned?: boolean;
  /** The result is stored and logged; a later Retry only cleans up. */
  reported?: boolean;
  /** Why the temporary guest is still there. */
  leftover?: string;
  /** While watching: when the 60 s are over (epoch ms). */
  watchUntil?: number;
}

export const WATCH_SECONDS = 60;
export const AGENT_WAIT_MS = 5 * 60_000;
export const MAX_CORES = 2;
const MiB = 1024 ** 2;
const GiB = 1024 ** 3;

export const testName = (token: string) => `pp-test-${token}`;
export const testNotes = (run: Pick<TestRun, "token" | "sourceVmid">) =>
  `PocketPVE restore test ${run.token}: a temporary copy of guest ${run.sourceVmid} without network. It is deleted automatically.`;

export type GuestConfig = Record<string, unknown>;

/* ---------------------------------------------------------------- volumes */

/** The volume id in a disk value (`local-lvm:vm-105-disk-0,size=8G`), or "" when none. */
function volidOf(value: string): string {
  const first = value.split(",")[0] ?? "";
  return first.replace(/^(file|volume)=/, "");
}

const OWN_NAME = /^(?:(\d+)\/)?(?:vm|base|subvol|basevol)-(\d+)-(?:disk-\d+|cloudinit)(?:\.(?:raw|qcow2|vmdk|subvol))?$/;

/** The storage of a value that is nothing but a volume of guest `vmid`; null otherwise. */
export function ownVolumeStorage(value: string, vmid: number): string | null {
  const m = /^([A-Za-z][A-Za-z0-9._-]*):([^:]+)$/.exec(volidOf(value));
  if (!m) return null;
  const name = OWN_NAME.exec(m[2]!);
  if (!name || Number(name[2]) !== vmid || (name[1] !== undefined && Number(name[1]) !== vmid)) return null;
  // No other field may name somebody else's volume (`import-from=`).
  const foreign = value.split(",").some((f) => volumeOwners(f.slice(f.indexOf("=") + 1)).some((id) => id !== vmid));
  return foreign ? null : m[1]!;
}

const isCloudInit = (value: string) => /(?:^|[:/])(?:vm-\d+-)?cloudinit(?:\.(?:raw|qcow2|vmdk))?$/.test(volidOf(value));

/** Any field of the value names a volume of `vmid`. */
const namesOwn = (value: string, vmid: number) => value.split(",").some((f) => volumeOwners(f.slice(f.indexOf("=") + 1)).includes(vmid));

/* ---------------------------------------------------------------- config allowlist */

const QEMU_KEEP = new Set(
  (
    "acpi agent allow-ksm arch balloon bios boot bootdisk cipassword citype ciupgrade ciuser cores cpu cpulimit cpuunits " +
    "description digest hotplug keyboard kvm localtime machine memory meta migrate_downtime migrate_speed name nameserver numa " +
    "onboot ostype parent reboot scsihw searchdomain shares smbios1 smp sockets sshkeys startdate startup tablet tdf " +
    "template protection vga vmgenid"
  ).split(" "),
);
const LXC_KEEP = new Set(
  (
    "arch cmode console cores cpulimit cpuunits debug description digest entrypoint env features hostname memory nameserver " +
    "onboot ostype parent searchdomain startup swap template protection timezone tty unprivileged"
  ).split(" "),
);
// `tags`: a tag can put a guest inside an agent token's limit, which the temporary copy must not be.
const QEMU_REMOVE = /^(tags|net\d+|hostpci\d+|usb\d+|parallel\d+|virtiofs\d+|numa\d+|args|hookscript|rng0|audio0|ivshmem|hugepages|keephugepages|affinity|freeze|cicustom|watchdog|spice_enhancements|vcpus)$/;
const LXC_REMOVE = /^(tags|net\d+|dev\d+|hookscript)$/;
const QEMU_DISK = /^(ide|sata|scsi|virtio|efidisk|tpmstate)\d+$|^cdrom$/;
const LXC_DISK = /^(rootfs|mp\d+)$/;

export type KeyRule =
  | { rule: "keep" }
  | { rule: "remove" }
  /** Not started. `keepGuest`: deleting it could delete data this test did not make. */
  | { rule: "refuse"; reason: string; keepGuest?: boolean };

export interface ConfigContext {
  vmid: number;
  /** The target storage of the restore. */
  storage: string;
}

const KEEP: KeyRule = { rule: "keep" };
const REMOVE: KeyRule = { rule: "remove" };
const refuse = (reason: string, keepGuest = false): KeyRule => ({ rule: "refuse", reason, ...(keepGuest ? { keepGuest } : {}) });
const on = (v: unknown) => v !== undefined && v !== null && v !== "" && !/^(0|false|no|off)$/i.test(String(v).trim());

const unexpectedOwn = (key: string) => refuse(`${key} names a disk of the temporary id on another storage than the restore used`, true);

/** What happens to one key of a freshly restored guest's config. */
export function classifyKey(type: TestGuestType, key: string, value: unknown, { vmid, storage }: ConfigContext): KeyRule {
  const text = typeof value === "string" || typeof value === "number" ? String(value) : "";
  // Unused disks are attached to nothing. They are never detached: that is how Proxmox deletes a volume.
  if (/^unused\d+$/.test(key)) {
    const own = ownVolumeStorage(text, vmid);
    return own !== storage && namesOwn(text, vmid) ? unexpectedOwn(key) : KEEP;
  }
  if (type === "qemu" ? QEMU_DISK.test(key) : LXC_DISK.test(key)) {
    const own = ownVolumeStorage(text, vmid);
    if (own === storage) return KEEP;
    if (namesOwn(text, vmid)) return unexpectedOwn(key);
    if (type === "qemu" && /^none(,|$)/.test(text)) return KEEP;
    // Proxmox frees a cloud-init volume when its drive is changed, whoever it belongs to.
    if (type === "qemu" && isCloudInit(text)) return refuse(`${key} is a cloud-init drive of another guest, which cannot be detached without deleting it`);
    if (key === "rootfs") return refuse("the root disk is not a volume of the temporary container");
    return REMOVE;
  }
  if (type === "qemu" && /^serial\d+$/.test(key)) return text === "socket" ? KEEP : REMOVE;
  if (/^ipconfig\d+$/.test(key) && type === "qemu") return KEEP;
  if (key === "lock") return refuse(`it is locked (${text.slice(0, 40)})`);
  if (key === "template" && on(value)) return refuse("it is a template, which cannot be started");
  if (key === "protection" && on(value)) return REMOVE;
  if ((type === "qemu" ? QEMU_REMOVE : LXC_REMOVE).test(key)) return REMOVE;
  if ((type === "qemu" ? QEMU_KEEP : LXC_KEEP).has(key)) return KEEP;
  if (type === "lxc" && key === "lxc") return refuse("it has raw LXC settings, which cannot be removed through the API");
  return refuse(`it has a setting this version does not know (${key.slice(0, 40)})`);
}

const capped = (v: unknown, max: number) => Number(v) >= 1 && Number(v) <= max;

export type SanitisePlan =
  | { ok: true; remove: string[]; set: Record<string, number> }
  | { ok: false; reason: string; keepGuest: boolean };

/** The one config change that makes a restored guest safe to start, or why there is none. */
export function sanitise(type: TestGuestType, config: GuestConfig, ctx: ConfigContext): SanitisePlan {
  const remove: string[] = [];
  let refusal: { reason: string; keepGuest: boolean } | null = null;
  for (const [key, value] of Object.entries(config)) {
    const k = classifyKey(type, key, value, ctx);
    if (k.rule === "remove") remove.push(key);
    else if (k.rule === "refuse" && (!refusal || (k.keepGuest && !refusal.keepGuest))) refusal = { reason: k.reason, keepGuest: !!k.keepGuest };
  }
  if (refusal) return { ok: false, ...refusal };
  const set: Record<string, number> = { onboot: 0 };
  // Unset is one core for a VM, every core of the node for a container.
  if (type === "qemu" ? config.cores !== undefined && !capped(config.cores, MAX_CORES) : !capped(config.cores, MAX_CORES)) set.cores = MAX_CORES;
  if (type === "qemu") {
    if (config.sockets !== undefined && !capped(config.sockets, 1)) set.sockets = 1;
    if (on(config.numa)) set.numa = 0;
  }
  return { ok: true, remove, set };
}

export interface PendingItem {
  key?: unknown;
  pending?: unknown;
  delete?: unknown;
}

/** The last look before starting: why this config must not be started, or null. */
export function startBlocker(type: TestGuestType, config: GuestConfig, pending: readonly PendingItem[], ctx: ConfigContext): string | null {
  for (const [key, value] of Object.entries(config)) {
    const k = classifyKey(type, key, value, ctx);
    if (k.rule === "remove") return `${key} is still in its config`;
    if (k.rule === "refuse") return k.reason;
  }
  const waiting = pending.find((p) => p.pending !== undefined || on(p.delete));
  if (waiting) return `a change to ${String(waiting.key)} is still pending`;
  if (on(config.onboot)) return "it would start at boot";
  if (!capped(config.cores ?? (type === "qemu" ? 1 : undefined), MAX_CORES) || !capped(config.sockets ?? 1, 1)) return "its CPU cores were not capped";
  if (type === "lxc" && config.rootfs === undefined) return "it has no root disk";
  return null;
}

/* ---------------------------------------------------------------- may it be touched */

/** Whether this config is the guest this job created. */
export function markerMatches(run: Pick<TestRun, "type" | "name" | "token" | "marked">, config: GuestConfig): boolean {
  if (!run.token || run.name !== testName(run.token)) return false;
  if (config[run.type === "qemu" ? "name" : "hostname"] !== run.name) return false;
  return !run.marked || String(config.description ?? "").includes(run.token);
}

/** A disk of the temporary id on a storage the restore did not use: deleting the guest would delete it. */
export function destroyRisk(config: GuestConfig, { vmid, storage }: ConfigContext): string | null {
  for (const [key, value] of Object.entries(config)) {
    if (!(QEMU_DISK.test(key) || LXC_DISK.test(key) || /^(unused\d+|vmstate)$/.test(key))) continue;
    const text = String(value);
    if (namesOwn(text, vmid) && ownVolumeStorage(text, vmid) !== storage) return `${key} is a disk of this id that the test may not have made`;
  }
  return null;
}

export type Observed =
  | { exists: false }
  | { exists: true; config: GuestConfig; running: boolean };

export type CleanupStep =
  | { do: "done" }
  | { do: "wait"; reason: string }
  | { do: "leave"; reason: string }
  | { do: "unprotect" | "stop" | "delete" };

/** The next thing cleanup may do, from a config read just now. */
export function cleanupStep(run: Pick<TestRun, "type" | "name" | "token" | "marked" | "vmid" | "storage">, seen: Observed): CleanupStep {
  if (!seen.exists) return { do: "done" };
  if (!markerMatches(run, seen.config))
    return { do: "leave", reason: "The guest with this id does not carry this test's marker, so it was left alone. Check it in Proxmox." };
  const risk = destroyRisk(seen.config, run);
  if (risk) return { do: "leave", reason: `Not deleted: ${risk}. Check it in Proxmox.` };
  if (seen.config.lock !== undefined) return { do: "wait", reason: `It is locked (${String(seen.config.lock).slice(0, 40)})` };
  if (on(seen.config.protection)) return { do: "unprotect" };
  return { do: seen.running ? "stop" : "delete" };
}

/* ---------------------------------------------------------------- the backup */

export function backupType(volid: string, subtype?: unknown): TestGuestType | null {
  if (subtype === "qemu" || subtype === "lxc") return subtype;
  const m = /(?:^|[/:])vzdump-(qemu|lxc)-\d+-/.exec(volid);
  if (m) return m[1] as TestGuestType;
  const pbs = /(?:^|:)backup\/(vm|ct)\/\d+\//.exec(volid);
  return pbs ? (pbs[1] === "vm" ? "qemu" : "lxc") : null;
}

export interface ArchiveInfo {
  template: boolean;
  memoryBytes: number;
  /** null: a disk states no size. */
  diskBytes: number | null;
  /** Every guest id a volume named anywhere in the config belongs to (snapshots included). */
  owners: number[];
  agent: boolean;
  name: string;
  firstStorage: string;
}

const UNITS: Record<string, number> = { "": 1, K: 1024, M: MiB, G: GiB, T: 1024 * GiB };

function sizeBytes(value: string): number | null {
  const m = /(?:^|,)size=(\d+(?:\.\d+)?)([KMGT]?)(?:,|$)/.exec(value);
  return m ? Math.ceil(Number(m[1]) * UNITS[m[2]!]!) : null;
}

export const agentEnabled = (value: unknown): boolean => /^(1(,|$)|(.*,)?enabled=1(,|$))/.test(String(value ?? ""));

/** Reads `vzdump/extractconfig`: the config as text, before anything is restored. */
export function parseArchive(type: TestGuestType, text: string): ArchiveInfo {
  const owners = new Set<number>();
  for (const token of text.split(/[\s,=]+/)) for (const id of volumeOwners(token)) owners.add(id);
  const info: ArchiveInfo = { template: false, memoryBytes: 512 * MiB, diskBytes: 0, owners: [...owners], agent: false, name: "", firstStorage: "" };
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("[")) break;
    const m = /^([a-z][\w-]*):(.*)$/.exec(line);
    if (!m) continue;
    const key = m[1]!;
    const value = m[2]!.trimStart();
    if (key === "template") info.template = on(value);
    else if (key === "memory") info.memoryBytes = (Number(/^(?:current=)?(\d+)/.exec(value)?.[1]) || 512) * MiB;
    else if (key === "agent") info.agent = type === "qemu" && agentEnabled(value);
    else if (key === "name" || key === "hostname") info.name = value;
    else if (type === "qemu" ? QEMU_DISK.test(key) : LXC_DISK.test(key)) {
      const volid = volidOf(value);
      // CD drives, disks left out of backups and container bind mounts are not restored. A VM's
      // physical disk is backed up, and becomes a new volume.
      if (/(^|,)(media=cdrom|backup=0)(,|$)/.test(value) || volid === "none" || (type === "lxc" && volid.startsWith("/"))) continue;
      info.firstStorage ||= volid.includes(":") ? volid.slice(0, volid.indexOf(":")) : "";
      const size = sizeBytes(value);
      info.diskBytes = size === null || info.diskBytes === null ? null : info.diskBytes + size;
    }
  }
  return info;
}

/* ---------------------------------------------------------------- id, space, memory */

/** The first id from `from` that nothing knows: guests, jobs, volumes, the backup, protection. */
export function freeId(from: number, taken: ReadonlySet<number>): number {
  let id = Math.max(100, Math.floor(from) || 100);
  while (taken.has(id)) id++;
  return id;
}

/** Disks are counted at full size, plus 10 % and 1 GiB. */
export const spaceNeeded = (diskBytes: number) => Math.ceil(diskBytes * 1.1) + GiB;
/** The guest's memory plus 256 MiB for the process around it. */
export const memoryNeeded = (memoryBytes: number) => memoryBytes + 256 * MiB;
/** What must stay free on the node after that: 1 GiB or a tenth of it. */
export const memoryReserve = (total: number) => Math.max(GiB, Math.ceil(total / 10));
export const memoryFits = (memoryBytes: number, available: number, total: number) => available - memoryNeeded(memoryBytes) >= memoryReserve(total);
