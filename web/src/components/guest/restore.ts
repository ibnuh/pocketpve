/** Pure logic behind restoring a vzdump backup (no React, no fetch): the backup's
 *  configuration summary, the target storages, form validation and the exact request
 *  body sent to `POST nodes/<node>/(qemu|lxc)`. Tested in restore.test.ts. */
import type { GuestType } from "../../lib/pve-types.ts";
import type { NodeStorage } from "../../lib/storage-queries.ts";
import { parseBackupName, toNum } from "../../lib/storage-queries.ts";
import { isDiskKey, parseDisk } from "./parse.ts";
import { parseMemoryMiB, parseSizeBytes } from "./resources.ts";

export type RestoreMode = "replace" | "new";

// --- the backup's configuration ---------------------------------------------------------

export interface BackupDisk {
  key: string;
  storage?: string;
  /** "8 GiB" as written in the config. */
  size?: string;
  bytes?: number;
  /** lxc: where it is mounted. */
  mountpoint?: string;
}

export interface BackupConfigSummary {
  /** VM name or CT hostname. */
  name?: string;
  cores?: number;
  sockets?: number;
  /** MiB, as in the config. */
  memory?: number;
  /** lxc only, MiB. */
  swap?: number;
  ostype?: string;
  unprivileged?: boolean;
  disks: BackupDisk[];
  /** Sum of the disk sizes; undefined when no disk states one. */
  diskBytes?: number;
}

/**
 * `GET nodes/<n>/vzdump/extractconfig` returns the guest config as raw text. Only the
 * current config counts: parsing stops at the first `[snapshot]` or `[pve:pending]`
 * section. Comment lines (the description, `#qmdump#map:...`) are skipped, and so are
 * CD drives, cloud-init drives, unused volumes and lxc bind mounts: they are not restored
 * as disks of their own.
 */
export function parseBackupConfig(text: unknown, type: GuestType): BackupConfigSummary {
  const out: BackupConfigSummary = { disks: [] };
  if (typeof text !== "string") return out;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("[")) break;
    if (!line || line.startsWith("#")) continue;
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    if (isDiskKey(type, key)) {
      const d = parseDisk(key, value);
      if (d.kind === "unused" || d.kind === "cdrom" || d.kind === "cloudinit" || d.bind) continue;
      const sizeRaw = /(?:^|,)size=([^,]+)/.exec(value)?.[1];
      const disk: BackupDisk = { key };
      if (d.storage) disk.storage = d.storage;
      if (d.size) disk.size = d.size;
      const bytes = parseSizeBytes(sizeRaw);
      if (bytes !== undefined) disk.bytes = bytes;
      if (type === "lxc" && d.mountpoint) disk.mountpoint = d.mountpoint;
      out.disks.push(disk);
      continue;
    }
    const n = toNum(value);
    if (key === "name" || key === "hostname") out.name = value;
    else if (key === "cores" && n !== undefined) out.cores = n;
    else if (key === "sockets" && n !== undefined) out.sockets = n;
    else if (key === "memory") {
      const memory = parseMemoryMiB(value);
      if (memory !== undefined) out.memory = memory;
    }
    else if (key === "swap" && type === "lxc" && n !== undefined) out.swap = n;
    else if (key === "ostype") out.ostype = value;
    else if (key === "unprivileged") out.unprivileged = value === "1";
  }
  const sized = out.disks.filter((d) => d.bytes !== undefined);
  if (sized.length) out.diskBytes = sized.reduce((a, d) => a + (d.bytes ?? 0), 0);
  return out;
}

/** "4 cores" / "2 sockets × 4 cores" / undefined. */
export function describeCpu(s: Pick<BackupConfigSummary, "cores" | "sockets">): string | undefined {
  if (s.cores === undefined) return undefined;
  const cores = `${s.cores} ${s.cores === 1 ? "core" : "cores"}`;
  return s.sockets && s.sockets > 1 ? `${s.sockets} sockets × ${cores}` : cores;
}

/** Which kind of guest a backup volume restores to: the API's `subtype`, else the file
 *  name (`vzdump-lxc-…`), else a PBS snapshot path (`backup/ct/…`). */
export function backupGuestType(v: { volid: string; subtype?: string | undefined }): GuestType | undefined {
  if (v.subtype === "qemu" || v.subtype === "lxc") return v.subtype;
  const name = v.volid.slice(v.volid.lastIndexOf("/") + 1);
  const parsed = parseBackupName(name);
  if (parsed) return parsed.guestType;
  const pbs = /(?:^|[:/])backup\/(vm|ct)\/\d+(?:\/|$)/.exec(v.volid) ?? /(?:^|:)(vm|ct)\/\d+\//.exec(v.volid);
  if (pbs) return pbs[1] === "vm" ? "qemu" : "lxc";
  return undefined;
}

// --- target storage ---------------------------------------------------------------------

/** Content type a restored guest's disks need: VM disks or CT volumes. */
export const diskContent = (type: GuestType): "images" | "rootdir" => (type === "qemu" ? "images" : "rootdir");

/** Storages of the node that can hold the restored guest's disks (enabled and active). */
export function restoreStorages(storages: readonly NodeStorage[] | undefined, type: GuestType): NodeStorage[] {
  const want = diskContent(type);
  return (storages ?? []).filter(
    (s) =>
      s.enabled !== 0 &&
      s.active !== 0 &&
      (s.content ?? "")
        .split(",")
        .map((c) => c.trim())
        .includes(want),
  );
}

/** First of `preferred` that is a valid target, else the first target ("" when none). */
export function defaultStorage(targets: readonly NodeStorage[], ...preferred: (string | undefined)[]): string {
  for (const p of preferred) if (p && targets.some((t) => t.storage === p)) return p;
  return targets[0]?.storage ?? "";
}

/** What the restored disks need, for the free-space check: the disk sizes from the
 *  backup's config when known (an archive is compressed and sparse), else the archive size. */
export function restoreNeed(summary: BackupConfigSummary | undefined, archiveSize: number | undefined): number | undefined {
  return summary?.diskBytes ?? archiveSize;
}

/** Does `need` fit in the storage's free space? undefined when either is unknown. */
export function fitsStorage(s: Pick<NodeStorage, "avail"> | undefined, need: number | undefined): boolean | undefined {
  const avail = toNum(s?.avail);
  if (avail === undefined || need === undefined) return undefined;
  return need <= avail;
}

// --- form -------------------------------------------------------------------------------

export const MIN_VMID = 100;
export const MAX_VMID = 999_999_999;

/** Why the typed VMID cannot be used for a NEW guest, or undefined. */
export function vmidError(text: string, used: ReadonlySet<number> | readonly number[]): string | undefined {
  const t = text.trim();
  if (!t) return "Enter a VMID.";
  if (!/^\d+$/.test(t)) return "Digits only.";
  const n = Number(t);
  if (n < MIN_VMID || n > MAX_VMID) return `Between ${MIN_VMID} and ${MAX_VMID.toLocaleString("en")}.`;
  const has = Array.isArray(used) ? used.includes(n) : (used as ReadonlySet<number>).has(n);
  if (has) return `${n} is already in use.`;
  return undefined;
}

/** PVE's `dns-name` format, used for a VM name and a CT hostname. */
const DNS_NAME = /^(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?\.)*[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?$/;

/** Why the optional name is invalid, or undefined (empty keeps the name from the backup). */
export function restoreNameError(name: string): string | undefined {
  const t = name.trim();
  if (!t) return undefined;
  if (t.length > 128) return "At most 128 characters.";
  if (!DNS_NAME.test(t)) return "Letters, digits, dashes and dots only; no dash at the start or end.";
  return undefined;
}

/** For a new guest: the backup's own VMID when it is free (the guest was deleted), else
 *  the cluster's next free id. */
export function suggestVmid(sourceVmid: number | undefined, used: readonly number[], nextId: number | undefined): number | undefined {
  if (sourceVmid !== undefined && sourceVmid >= MIN_VMID && !used.includes(sourceVmid)) return sourceVmid;
  return nextId;
}

export interface RestoreRequest {
  mode: RestoreMode;
  type: GuestType;
  /** The guest to replace, or the new guest's id. */
  vmid: number;
  volid: string;
  /** Target storage for the disks; "" or undefined keeps the storages from the backup (VMs only). */
  storage?: string;
  /** New guest only: VM name / CT hostname; empty keeps the one from the backup. */
  name?: string;
  start?: boolean;
  /** New guest only: fresh MAC addresses, so it can run next to the original. */
  unique?: boolean;
}

export type RestoreBody = Record<string, string | number>;

/**
 * Body of `POST nodes/<node>/<type>`.
 * - VM: `archive=<volid>`; a CT: `ostemplate=<volid>` with `restore=1`.
 * - Replacing an existing guest adds `force=1` (PVE then overwrites it); a new guest never
 *   sends `force`, so an id that turned out to be taken fails instead of overwriting.
 * - A CT always names its storage: PVE would otherwise put the rootfs on `local`.
 */
export function restoreBody(r: RestoreRequest): RestoreBody {
  const body: RestoreBody = { vmid: r.vmid };
  if (r.type === "qemu") body.archive = r.volid;
  else {
    body.ostemplate = r.volid;
    body.restore = 1;
  }
  if (r.storage) body.storage = r.storage;
  if (r.mode === "replace") body.force = 1;
  else {
    const name = r.name?.trim();
    if (name) body[r.type === "qemu" ? "name" : "hostname"] = name;
    if (r.unique) body.unique = 1;
  }
  if (r.start) body.start = 1;
  return body;
}

/** Why the form cannot be submitted yet, or undefined. `block` is mutationBlock() for the
 *  target vmid; `running` is the state of the guest being replaced. */
export function restoreFormBlock(opts: {
  mode: RestoreMode;
  type: GuestType;
  block: string | undefined;
  running: boolean;
  storage: string;
  vmidError?: string | undefined;
  nameError?: string | undefined;
}): string | undefined {
  if (opts.block) return opts.block;
  if (opts.mode === "replace" && opts.running) return "Stop the guest first.";
  if (opts.mode === "new" && opts.vmidError) return opts.vmidError;
  if (opts.mode === "new" && opts.nameError) return opts.nameError;
  if (opts.type === "lxc" && !opts.storage) return "Pick a storage.";
  return undefined;
}
