/** Storage screens: PVE shapes, queries and the pure helpers behind the content browser.
 *  Every field is optional in practice (the PVE schema is loose); go through `toNum`
 *  and lib/format.ts. */
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import type { QueryFunctionContext, UseQueryResult } from "@tanstack/react-query";
import type { Reads } from "./ahead.ts";
import { pve, pvePath } from "./api.ts";
import { isGuest, isStorage } from "./pve-types.ts";
import type { ClusterResource, GuestResource } from "./pve-types.ts";
import { SLOW_POLL_MS, qk, queryClient } from "./queries.ts";
import type { RrdTimeframe } from "./queries.ts";

/** PVE sends some numbers as strings ("1793501047", "5425") or as "N/A". */
export function toNum(v: unknown): number | undefined {
  if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

/** One row of `nodes/{node}/storage`. */
export interface NodeStorage {
  storage: string;
  type?: string;
  /** Comma separated content types */
  content?: string;
  active?: 0 | 1;
  enabled?: 0 | 1;
  shared?: 0 | 1;
  total?: number;
  used?: number;
  avail?: number;
  used_fraction?: number;
}

/** One row of `nodes/{node}/storage/{storage}/content`. */
export interface StorageVolume {
  volid: string;
  content?: string;
  format?: string;
  size?: number | string;
  used?: number | string;
  /** Epoch seconds; a string on LVM storages. */
  ctime?: number | string;
  vmid?: number | string;
  notes?: string;
  protected?: 0 | 1 | boolean;
  /** Proxmox Backup Server only */
  verification?: { state?: string; upid?: string };
  encrypted?: string;
  parent?: string;
  subtype?: string;
}

export interface StorageRrdPoint {
  time: number;
  total?: number;
  used?: number;
}

export const storageKeys = {
  list: (node: string) => ["pve", "nodes", node, "storage"] as const,
  rrd: (node: string, storage: string, tf: string) => ["pve", "nodes", node, "storage", storage, "rrddata", tf] as const,
  content: (node: string, storage: string) => ["pve", "nodes", node, "storage", storage, "content"] as const,
};

/** The storages of a node as the shared resources poll already knows them, to stand in while the
 *  detailed list loads. That poll leaves out what is disabled, so a storage missing here may
 *  still exist. */
export function storagesSoFar(node: string | undefined, resources = queryClient.getQueryData<ClusterResource[]>(qk.resources)): NodeStorage[] | undefined {
  const rows = resources?.filter(isStorage).filter((s) => s.node === node);
  // Without its content types nothing could tell what a storage is for.
  if (!rows?.length || rows.some((s) => s.content === undefined)) return undefined;
  return rows.map((s) => {
    const st: NodeStorage = { storage: s.storage, active: s.status === undefined || s.status === "available" ? 1 : 0 };
    if (s.plugintype) st.type = s.plugintype;
    if (s.content !== undefined) st.content = s.content;
    if (s.disk !== undefined) st.used = s.disk;
    if (s.maxdisk !== undefined) {
      st.total = s.maxdisk;
      st.avail = Math.max(0, s.maxdisk - (s.disk ?? 0));
    }
    if (s.shared !== undefined) st.shared = s.shared;
    return st;
  });
}

const storagesQuery = (node: string) => ({
  queryKey: storageKeys.list(node),
  queryFn: ({ signal }: QueryFunctionContext) => pve.get<NodeStorage[]>(pvePath("nodes", node, "storage"), undefined, signal),
});
const storageRrdQuery = (node: string, storage: string, timeframe: RrdTimeframe) => ({
  queryKey: storageKeys.rrd(node, storage, timeframe),
  queryFn: ({ signal }: QueryFunctionContext) =>
    pve.get<StorageRrdPoint[]>(pvePath("nodes", node, "storage", storage, "rrddata"), { timeframe, cf: "AVERAGE" }, signal),
});
const storageContentQuery = (node: string, storage: string) => ({
  queryKey: storageKeys.content(node, storage),
  queryFn: ({ signal }: QueryFunctionContext) => pve.get<StorageVolume[]>(pvePath("nodes", node, "storage", storage, "content"), undefined, signal),
});

/** What the storage screens ask for first (lib/ahead.ts): the list, and one storage's own page. */
export const storageReads = (node: string, storage?: string): Reads => [
  storagesQuery(node),
  ...(storage ? [storageContentQuery(node, storage), storageRrdQuery(node, storage, "day")] : []),
];

export function useNodeStorages(node: string | undefined): UseQueryResult<NodeStorage[]> {
  return useQuery({
    ...storagesQuery(node ?? ""),
    enabled: !!node,
    refetchInterval: SLOW_POLL_MS,
    placeholderData: (prev) => prev ?? storagesSoFar(node),
    select: (d) => [...d].sort((a, b) => a.storage.localeCompare(b.storage)),
  });
}

export function useStorageRrd(
  node: string | undefined,
  storage: string | undefined,
  timeframe: RrdTimeframe,
): UseQueryResult<StorageRrdPoint[]> {
  return useQuery({
    ...storageRrdQuery(node ?? "", storage ?? "", timeframe),
    enabled: !!node && !!storage,
    staleTime: 60_000,
    refetchInterval: 5 * 60_000,
    placeholderData: keepPreviousData,
  });
}

/** Everything on a storage, fetched once and filtered in the browser (chips, counts and
 *  search then cost nothing). Listing a big storage is slow, so it is cached for a minute
 *  and only refreshed on demand or after a mutation (runTask invalidates ["pve"]). */
export function useStorageContent(node: string | undefined, storage: string | undefined): UseQueryResult<StorageVolume[]> {
  return useQuery({
    ...storageContentQuery(node ?? "", storage ?? ""),
    enabled: !!node && !!storage,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });
}

// ---------------------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------------------

/** API path of one volume. Volume ids contain a slash ("local:backup/vzdump-….zst") and
 *  the proxy wants it literal (it rejects %2F), so every piece becomes its own segment. */
export function volumePath(node: string, storage: string, volid: string): string {
  return pvePath("nodes", node, "storage", storage, "content", ...volid.split("/").filter(Boolean));
}
/** What the proxy accepts in a volume path segment (server/src/pvepath.ts VOLUME_SEGMENT). */
/** Mirrors the server: volume segments may be any file name without control characters or `\\`. */
const PROXY_SEGMENT = /^[^\u0000-\u001f\u007f\\]+$/;

/** Why a volume cannot be changed or deleted through the proxy, if it cannot. PVE only
 *  takes the volume id in the URL path, and the proxy refuses path segments with other
 *  characters than PROXY_SEGMENT. Files that Proxmox writes itself never have them (uploads
 *  and downloads are renamed to `[A-Za-z0-9_.-]`, backups are `vzdump-…`), but an ISO,
 *  template or snippet copied onto the storage by hand can ("Debian 13 (netinst).iso"). */
export function volumePathBlock(volid: string): string | undefined {
  const parts = volid.split("/").filter(Boolean);
  if (parts.every((p) => p !== "." && p !== ".." && PROXY_SEGMENT.test(p))) return undefined;
  return "The file name has characters (control characters or a backslash) that PocketPVE cannot send to Proxmox. Rename the file on the storage, or use the Proxmox web interface.";
}

export interface ParsedVolid {
  storage: string;
  /** Everything after "storage:" */
  path: string;
  /** Last path component: the file or LV name. */
  name: string;
}

export function parseVolid(volid: string): ParsedVolid {
  const i = volid.indexOf(":");
  const storage = i >= 0 ? volid.slice(0, i) : "";
  const path = i >= 0 ? volid.slice(i + 1) : volid;
  return { storage, path, name: path.slice(path.lastIndexOf("/") + 1) };
}

export interface BackupName {
  guestType: "qemu" | "lxc";
  vmid: number;
  /** Local wall-clock time the backup started, as written in the file name. */
  stamp: string;
}

/** "vzdump-lxc-100-2026_09_27-02_00_04.tar.zst" -> lxc, 100, "2026-09-27 02:00:04". */
export function parseBackupName(name: string): BackupName | undefined {
  const m = /^vzdump-(qemu|lxc)-(\d+)-(\d{4})_(\d\d)_(\d\d)-(\d\d)_(\d\d)_(\d\d)/.exec(name);
  if (!m) return undefined;
  return {
    guestType: m[1] as "qemu" | "lxc",
    vmid: Number(m[2]),
    stamp: `${m[3]}-${m[4]}-${m[5]} ${m[6]}:${m[7]}:${m[8]}`,
  };
}

/** The guest a volume belongs to: the API's vmid, else the id inside the name
 *  ("vm-103-disk-0", "base-9000-disk-0", "vzdump-qemu-103-…"). */
export function volumeVmid(v: Pick<StorageVolume, "volid" | "vmid">): number | undefined {
  const direct = toNum(v.vmid);
  if (direct !== undefined) return direct;
  const { name } = parseVolid(v.volid);
  const m = /^(?:vm|base|subvol|basevol)-(\d+)-/.exec(name);
  if (m) return Number(m[1]);
  return parseBackupName(name)?.vmid;
}

export const isProtected = (v: Pick<StorageVolume, "protected">): boolean => v.protected === 1 || v.protected === true;

/** Content types in display order, with labels. Unknown types fall back to the raw name. */
export const CONTENT_TYPES = ["images", "rootdir", "backup", "iso", "vztmpl", "snippets", "import"] as const;
const CONTENT_LABEL: Record<string, { one: string; many: string }> = {
  images: { one: "VM disk", many: "VM disks" },
  rootdir: { one: "CT volume", many: "CT volumes" },
  backup: { one: "Backup", many: "Backups" },
  iso: { one: "ISO image", many: "ISO images" },
  vztmpl: { one: "CT template", many: "CT templates" },
  snippets: { one: "Snippet", many: "Snippets" },
  import: { one: "Import", many: "Imports" },
};
export function contentLabel(type: string | undefined, many = false): string {
  if (!type) return many ? "Other" : "Volume";
  const l = CONTENT_LABEL[type];
  return l ? (many ? l.many : l.one) : type;
}

/** "images,rootdir" -> ["images", "rootdir"] in display order. */
export function splitContent(content: string | undefined): string[] {
  const list = (content ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const rank = (t: string) => {
    const i = (CONTENT_TYPES as readonly string[]).indexOf(t);
    return i < 0 ? CONTENT_TYPES.length : i;
  };
  return list.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

/** Content types actually present, in display order, with their counts. */
export function contentCounts(items: StorageVolume[]): { type: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const v of items) {
    const t = v.content ?? "other";
    counts.set(t, (counts.get(t) ?? 0) + 1);
  }
  return splitContent([...counts.keys()].join(",")).map((type) => ({ type, count: counts.get(type) ?? 0 }));
}

export type VolumeSort = "name" | "size" | "date";

/** Filter by content type and free text (volid, notes, format, vmid, guest name). */
export function filterVolumes(
  items: StorageVolume[],
  opts: { content?: string; q?: string; guestName?: (vmid: number) => string | undefined },
): StorageVolume[] {
  const terms = (opts.q ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  return items.filter((v) => {
    if (opts.content && (v.content ?? "other") !== opts.content) return false;
    if (terms.length === 0) return true;
    const vmid = volumeVmid(v);
    const hay = [v.volid, v.notes, v.format, vmid, vmid !== undefined ? opts.guestName?.(vmid) : undefined]
      .filter((x) => x !== undefined && x !== null)
      .join("\n")
      .toLowerCase();
    return terms.every((t) => hay.includes(t));
  });
}

/** One collator for all comparisons: localeCompare with options builds one per call, which
 *  makes sorting a big storage more than ten times slower. */
const volidOrder = new Intl.Collator(undefined, { numeric: true });

/** Name ascending; size and date descending (biggest / newest first). Does not mutate. */
export function sortVolumes(items: StorageVolume[], sort: VolumeSort): StorageVolume[] {
  const byName = (a: StorageVolume, b: StorageVolume) => volidOrder.compare(a.volid, b.volid);
  const out = [...items];
  if (sort === "size") return out.sort((a, b) => (toNum(b.size) ?? -1) - (toNum(a.size) ?? -1) || byName(a, b));
  if (sort === "date") return out.sort((a, b) => (toNum(b.ctime) ?? -1) - (toNum(a.ctime) ?? -1) || byName(a, b));
  return out.sort(byName);
}

/** What the storage screens show of a guest. */
export type GuestLabel = Pick<GuestResource, "vmid" | "type" | "name">;

/** `useResources` select for those fields only. CPU, memory and uptime move on every poll;
 *  without them React Query keeps the same array, so the volume list is not rebuilt. Sorted
 *  because a different row order from PVE would count as a change. */
export function selectGuestLabels(data: ClusterResource[]): GuestLabel[] {
  return data
    .filter(isGuest)
    .map(({ vmid, type, name }) => (name === undefined ? { vmid, type } : { vmid, type, name }))
    .sort((a, b) => a.vmid - b.vmid);
}

export interface VolumeGroup {
  /** "guest:103" or "type:iso" */
  key: string;
  vmid?: number;
  /** The guest out of the shared resources poll; undefined when no such guest exists. */
  guest?: GuestLabel;
  /** Content type of a non-guest group. */
  content?: string;
  items: StorageVolume[];
  /** Sum of the volume sizes. */
  size: number;
  /** Newest ctime in the group (epoch seconds). */
  latest?: number;
}

/** Group volumes by guest (disks, CT volumes, backups) and everything else by content
 *  type. Item order inside a group is kept, so sort first. Guest groups come first,
 *  ordered by vmid; pass `bySize` to put the biggest group first instead. */
export function groupVolumes(
  items: StorageVolume[],
  guests: readonly GuestLabel[] | undefined,
  bySize = false,
): VolumeGroup[] {
  const byVmid = new Map<number, GuestLabel>();
  for (const g of guests ?? []) byVmid.set(g.vmid, g);
  const groups = new Map<string, VolumeGroup>();
  for (const v of items) {
    const vmid = volumeVmid(v);
    const key = vmid !== undefined ? `guest:${vmid}` : `type:${v.content ?? "other"}`;
    let g = groups.get(key);
    if (!g) {
      g = { key, items: [], size: 0 };
      if (vmid !== undefined) {
        g.vmid = vmid;
        const guest = byVmid.get(vmid);
        if (guest) g.guest = guest;
      } else g.content = v.content ?? "other";
      groups.set(key, g);
    }
    g.items.push(v);
    g.size += toNum(v.size) ?? 0;
    const t = toNum(v.ctime);
    if (t !== undefined && (g.latest === undefined || t > g.latest)) g.latest = t;
  }
  const rank = (t: string | undefined) => {
    const i = (CONTENT_TYPES as readonly string[]).indexOf(t ?? "");
    return i < 0 ? CONTENT_TYPES.length : i;
  };
  return [...groups.values()].sort((a, b) => {
    if ((a.vmid === undefined) !== (b.vmid === undefined)) return a.vmid === undefined ? 1 : -1;
    if (bySize && a.size !== b.size) return b.size - a.size;
    if (a.vmid !== undefined && b.vmid !== undefined) return a.vmid - b.vmid;
    return rank(a.content) - rank(b.content);
  });
}

/** Only files PVE can recreate or that are plain uploads may be deleted from here.
 *  Guest disks (images, rootdir) are NEVER offered: removing one destroys a guest. */
export function isDeletable(v: Pick<StorageVolume, "content">): boolean {
  return v.content === "backup" || v.content === "iso" || v.content === "vztmpl";
}

/** Why a deletable volume cannot be deleted right now, or undefined. */
export function deleteBlock(v: Pick<StorageVolume, "content" | "protected">): string | undefined {
  if (!isDeletable(v)) return "Guest disks cannot be deleted from the storage browser.";
  if (isProtected(v)) return "This backup is protected. Remove the protection first.";
  return undefined;
}

/** What the user types to unlock the delete button: short enough for a phone keyboard,
 *  specific enough to make them look at what they are deleting. */
export function deleteConfirmText(v: Pick<StorageVolume, "volid" | "vmid" | "content">): string {
  if (v.content === "backup") {
    const vmid = volumeVmid(v);
    if (vmid !== undefined) return String(vmid);
  }
  return "delete";
}

export interface StorageTotals {
  used: number;
  total: number;
  avail: number;
  count: number;
  /** Storages that are enabled but not active. */
  offline: number;
}

export function storageTotals(list: NodeStorage[]): StorageTotals {
  const t: StorageTotals = { used: 0, total: 0, avail: 0, count: list.length, offline: 0 };
  for (const s of list) {
    if (s.enabled === 0) continue;
    if (s.active === 0) {
      t.offline++;
      continue;
    }
    t.used += toNum(s.used) ?? 0;
    t.total += toNum(s.total) ?? 0;
    t.avail += toNum(s.avail) ?? 0;
  }
  return t;
}
