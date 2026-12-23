/** Pure logic of moving a disk to another storage and deleting an unused one (no React, no
 *  fetch). Tested in movedisk.test.ts. */
import type { NodeStorage } from "../../lib/storage-queries.ts";
import type { GuestType } from "../../lib/pve-types.ts";
import { storagesFor } from "./create.ts";
import { isDiskKey, parseDisk, parseProps } from "./parse.ts";
import { THIN, parseSizeBytes } from "./resources.ts";

export interface VolumeRef {
  /** Config key: scsi0, rootfs, mp1, unused0 ... */
  key: string;
  /** "local-lvm:vm-101-disk-0" */
  volid: string;
  storage: string;
  /** The part after "storage:". */
  volume: string;
  bytes?: number;
}

const MOVABLE = { qemu: /^((scsi|virtio|sata|ide)\d+|efidisk0|tpmstate0)$/, lxc: /^(rootfs|mp\d+)$/ };
const UNUSED = /^unused\d+$/;

function volumeRef(key: string, value: unknown): VolumeRef | undefined {
  const d = parseDisk(key, value);
  if (!d.storage || d.bind) return undefined;
  const ref: VolumeRef = { key, volid: `${d.storage}:${d.volume}`, storage: d.storage, volume: d.volume };
  const bytes = parseSizeBytes(parseProps(value).props.size);
  if (bytes !== undefined) ref.bytes = bytes;
  return ref;
}

/** The volume of a disk that can be moved: not a CD drive, cloud-init drive, bind or device
 *  mount or physical disk. */
export function movableVolume(type: GuestType, key: string, value: unknown): VolumeRef | undefined {
  if (!MOVABLE[type].test(key)) return undefined;
  const kind = parseDisk(key, value).kind;
  return kind === "cdrom" || kind === "cloudinit" ? undefined : volumeRef(key, value);
}

export function unusedVolume(key: string, value: unknown): VolumeRef | undefined {
  return UNUSED.test(key) ? volumeRef(key, value) : undefined;
}

/** Whether PVE counts the volume as this guest's, going by its file name (a linked clone's
 *  `base-9000-disk-0/vm-105-disk-0` belongs to 105). */
export function ownedBy(volid: string, vmid: number): boolean {
  const name = volid.slice(Math.max(volid.lastIndexOf("/"), volid.indexOf(":")) + 1);
  return new RegExp(`^(vm|base|subvol|basevol)-${vmid}-`).test(name);
}

/** Every volume the snapshot configs still point to. */
export function snapshotVolumes(type: GuestType, configs: readonly Record<string, unknown>[]): Set<string> {
  const out = new Set<string>();
  for (const cfg of configs)
    for (const [key, value] of Object.entries(cfg)) {
      if (!isDiskKey(type, key)) continue;
      const ref = volumeRef(key, value);
      if (ref) out.add(ref.volid);
    }
  return out;
}

/** Storages of the node that can take the disk: active, right content, not where it is. */
export function moveTargets(type: GuestType, storages: readonly NodeStorage[] | undefined, from: string): NodeStorage[] {
  return storagesFor(storages, type === "qemu" ? "images" : "rootdir").filter((s) => s.storage !== from);
}

export interface Fit {
  level: "ok" | "warn" | "block";
  /** Why, when not ok. */
  note?: "too-big" | "worst-case" | "unknown";
}

/** Does a disk of `bytes` fit? A thin or file storage only takes what the disk holds, so
 *  there the disk's size is the worst case and only warns. */
export function fit(target: Pick<NodeStorage, "avail" | "type"> | undefined, bytes: number | undefined): Fit {
  if (target?.avail === undefined || bytes === undefined) return { level: "warn", note: "unknown" };
  if (bytes <= target.avail) return { level: "ok" };
  const sparse = THIN.has(target.type ?? "") || ["dir", "nfs", "cifs", "cephfs", "glusterfs"].includes(target.type ?? "");
  return sparse ? { level: "warn", note: "worst-case" } : { level: "block", note: "too-big" };
}

export function moveRequest(type: GuestType, key: string, storage: string, deleteSource: boolean, digest: unknown) {
  return {
    path: type === "qemu" ? "move_disk" : "move_volume",
    body: {
      [type === "qemu" ? "disk" : "volume"]: key,
      storage,
      ...(deleteSource ? { delete: 1 } : {}),
      ...(typeof digest === "string" ? { digest } : {}),
    },
  };
}
