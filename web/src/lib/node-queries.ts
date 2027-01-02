/** Node screen: PVE shapes, queries and pure helpers. The PVE schema is loose, so every
 *  field is optional and numbers that may arrive as strings go through `toNum`. */
import { keepPreviousData, useQueries, useQuery } from "@tanstack/react-query";
import type { QueryFunctionContext, UseQueryResult } from "@tanstack/react-query";
import { SERVICE_TAIL } from "../../../server/src/log-read.ts";
import type { Reads } from "./ahead.ts";
import { pve, pvePath } from "./api.ts";
import { PRUNE_ORDER, parsePrune, skipsQuery } from "./backups.ts";
import type { PveChanges } from "./api.ts";
import type { NodeStatus } from "./pve-types.ts";
import { SLOW_POLL_MS, nodeRrdQuery, nodeStatusQuery, qk, rebootRequiredQuery, sensorsQuery, useNodeRrd } from "./queries.ts";
import type { RrdTimeframe } from "./queries.ts";
import { toNum } from "./storage-queries.ts";
import { readTail } from "./firewall-log.ts";
import type { ReadLogPage, TailCursor, TailRead } from "./firewall-log.ts";

// ---------------------------------------------------------------------------------------
// Shapes
// ---------------------------------------------------------------------------------------

export interface NodeStatusFull extends NodeStatus {
  ksm?: { shared?: number };
}

export interface Subscription {
  status?: string;
  message?: string;
  productname?: string;
  level?: string;
  nextduedate?: string;
  url?: string;
}

export interface NodeService {
  name?: string;
  service: string;
  desc?: string;
  /** running, dead, exited, failed ... */
  state?: string;
  /** active, inactive, failed ... */
  "active-state"?: string;
  /** enabled, disabled, static, masked, not-found */
  "unit-state"?: string;
}

export interface Disk {
  devpath: string;
  model?: string;
  serial?: string;
  size?: number;
  health?: string;
  /** What uses it: "LVM", "ext4", "BIOS boot", "partitions" ... */
  used?: string;
  /** Percent of life LEFT, or "N/A". */
  wearout?: number | string;
  type?: string;
  vendor?: string;
  mounted?: 0 | 1;
  gpt?: 0 | 1;
  rpm?: number | string;
  wwn?: string;
}

export interface SmartAttribute {
  id?: string | number;
  name?: string;
  value?: number | string;
  worst?: number | string;
  threshold?: number | string;
  raw?: string | number;
  fail?: string;
  flags?: string;
}

export interface Smart {
  health?: string;
  type?: "ata" | "text" | (string & {});
  attributes?: SmartAttribute[];
  text?: string;
  wearout?: number | string;
}

export interface ZfsPool {
  name: string;
  size?: number;
  alloc?: number;
  free?: number;
  frag?: number;
  dedup?: number;
  health?: string;
}

export interface LvmNode {
  name?: string;
  size?: number;
  free?: number;
  lvcount?: number;
  leaf?: 0 | 1;
  children?: LvmNode[];
}

export interface LvmThinPool {
  lv: string;
  vg?: string;
  lv_size?: number;
  used?: number;
  metadata_size?: number;
  metadata_used?: number;
}

export interface NetIface {
  iface: string;
  type?: string;
  active?: 0 | 1;
  autostart?: 0 | 1;
  exists?: 0 | 1;
  method?: string;
  method6?: string;
  address?: string;
  netmask?: string;
  cidr?: string;
  gateway?: string;
  address6?: string;
  netmask6?: string;
  cidr6?: string;
  gateway6?: string;
  bridge_ports?: string;
  bridge_vlan_aware?: 0 | 1;
  bridge_vids?: string;
  slaves?: string;
  bond_mode?: string;
  ovs_ports?: string;
  ovs_bonds?: string;
  ovs_bridge?: string;
  "vlan-raw-device"?: string;
  "vlan-id"?: number | string;
  mtu?: number | string;
  comments?: string;
  altnames?: string[];
  /** Present when /etc/network/interfaces.new changes this interface. */
  pending?: Record<string, unknown>;
}

export interface NodeDns {
  search?: string;
  dns1?: string;
  dns2?: string;
  dns3?: string;
}

export interface NodeTime {
  timezone?: string;
  /** UTC epoch seconds */
  time?: number;
  /** Epoch seconds shifted by the node's UTC offset */
  localtime?: number;
}

export interface AptPackage {
  Package: string;
  Title?: string;
  Description?: string;
  OldVersion?: string;
  Version?: string;
  Origin?: string;
  Priority?: string;
  Section?: string;
  Arch?: string;
  CurrentState?: string;
  RunningKernel?: string;
  ManagerVersion?: string;
}

export interface CertInfo {
  filename?: string;
  subject?: string;
  issuer?: string;
  notbefore?: number;
  notafter?: number;
  san?: string[];
  fingerprint?: string;
  "public-key-type"?: string;
  "public-key-bits"?: number;
}

export interface BackupJob {
  id: string;
  schedule?: string;
  storage?: string;
  enabled?: 0 | 1;
  all?: 0 | 1;
  vmid?: string;
  exclude?: string;
  pool?: string;
  mode?: string;
  compress?: string;
  comment?: string;
  "next-run"?: number;
  "prune-backups"?: Record<string, string | number> | string;
  remove?: 0 | 1 | string | number;
}

export interface NotBackedUp {
  vmid: number;
  name?: string;
  type?: "qemu" | "lxc" | (string & {});
}

export interface ClusterStatusItem {
  type?: "node" | "cluster" | (string & {});
  name?: string;
  id?: string;
  online?: 0 | 1;
  local?: 0 | 1;
  ip?: string;
  quorate?: 0 | 1;
  nodes?: number;
  version?: number;
}

export interface SyslogLine {
  n: number;
  t: string;
}

/** One row of `nodes/{node}/rrddata`; any metric may be missing (a gap). */
export type RrdRow = { time: number } & Record<string, number | null | undefined>;

// ---------------------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------------------

type QueryParams = Record<string, string | number>;

const nodeGetQuery = <T>(node: string, path: string[], params?: QueryParams) => ({
  queryKey: ["pve", "nodes", node, ...path, params ?? {}],
  queryFn: ({ signal }: QueryFunctionContext) => pve.get<T>(pvePath("nodes", node, ...path), params, signal),
});

function useNodeGet<T>(
  node: string | undefined,
  path: string[],
  opts: { interval?: number | false; staleTime?: number; enabled?: boolean; params?: QueryParams } = {},
): UseQueryResult<T> {
  return useQuery({
    ...nodeGetQuery<T>(node ?? "", path, opts.params),
    enabled: !!node && opts.enabled !== false,
    refetchInterval: opts.interval ?? false,
    ...(opts.staleTime !== undefined ? { staleTime: opts.staleTime } : {}),
    placeholderData: keepPreviousData,
  });
}

const MIN = 60_000;

export const useSubscription = (node: string | undefined) =>
  useNodeGet<Subscription>(node, ["subscription"], { staleTime: 10 * MIN });
export const useServices = (node: string | undefined) =>
  useNodeGet<NodeService[]>(node, ["services"], { interval: SLOW_POLL_MS });
/** Runs smartctl on every disk: no polling, refreshed by hand. */
export const useDisks = (node: string | undefined) => useNodeGet<Disk[]>(node, ["disks", "list"], { staleTime: 5 * MIN });
export const useSmart = (node: string | undefined, disk: string | undefined) =>
  useNodeGet<Smart>(node, ["disks", "smart"], { staleTime: 5 * MIN, enabled: !!disk, params: { disk: disk ?? "" } });
/** SMART of every listed disk, for the warnings in the disk list. Same cache entries as
 *  `useSmart` (the sheet opens instantly), no polling, and no placeholder data: one
 *  disk's values must never show under another. Failures (USB bridges) are left out. */
export function useSmartWarnings(node: string | undefined, disks: string[]): { warnings: Map<string, string[]>; settled: boolean } {
  return useQueries({
    queries: disks.map((disk) => ({
      ...nodeGetQuery<Smart>(node ?? "", ["disks", "smart"], { disk }),
      enabled: !!node,
      staleTime: 5 * MIN,
      retry: false,
    })),
    combine: (results) => {
      const out = new Map<string, string[]>();
      results.forEach((r, i) => {
        const disk = disks[i];
        if (disk && r.data) out.set(disk, smartSummary(r.data).warnings);
      });
      return { warnings: out, settled: results.every((r) => !r.isPending) };
    },
  });
}
export const useZfs = (node: string | undefined) => useNodeGet<ZfsPool[]>(node, ["disks", "zfs"], { staleTime: 5 * MIN });
export const useLvm = (node: string | undefined) => useNodeGet<LvmNode>(node, ["disks", "lvm"], { staleTime: 5 * MIN });
export const useLvmThin = (node: string | undefined) =>
  useNodeGet<LvmThinPool[]>(node, ["disks", "lvmthin"], { staleTime: MIN, interval: MIN });
/** `nodes/<node>/network` with the pending-changes diff from its response headers, as ONE
 *  cache entry: the diff always belongs to the interface list it came with. */
export const networkQuery = (node: string) => ({
  queryKey: ["pve", "nodes", node, "network", {}],
  queryFn: ({ signal }: QueryFunctionContext): Promise<NetworkResult> => pve.getWithChanges<NetIface[]>(pvePath("nodes", node, "network"), undefined, signal),
});
function useNetworkQuery<T>(node: string | undefined, select: (r: NetworkResult) => T): UseQueryResult<T> {
  return useQuery({
    ...networkQuery(node ?? ""),
    enabled: !!node,
    refetchInterval: MIN,
    staleTime: MIN,
    placeholderData: keepPreviousData,
    select,
  });
}
interface NetworkResult {
  data: NetIface[];
  changes: PveChanges | undefined;
}
const selectIfaces = (r: NetworkResult) => r.data;
const selectChanges = (r: NetworkResult) => r.changes ?? null;
export const useNetwork = (node: string | undefined) => useNetworkQuery(node, selectIfaces);
/** Pending /etc/network/interfaces diff; `null` when nothing is pending. */
export const useNetworkChanges = (node: string | undefined) => useNetworkQuery(node, selectChanges);
export const useDns = (node: string | undefined) => useNodeGet<NodeDns>(node, ["dns"], { staleTime: 5 * MIN });
export const useNodeTime = (node: string | undefined) => useNodeGet<NodeTime>(node, ["time"], { staleTime: MIN });
/** Pending package updates as of the last `apt-get update` (cheap: reads a cache file). */
export const useAptUpdates = (node: string | undefined) =>
  useNodeGet<AptPackage[]>(node, ["apt", "update"], { staleTime: MIN, interval: 5 * MIN });
export const useAptVersions = (node: string | undefined, enabled: boolean) =>
  useNodeGet<AptPackage[]>(node, ["apt", "versions"], { staleTime: 5 * MIN, enabled });
export const useCertificates = (node: string | undefined) =>
  useNodeGet<CertInfo[]>(node, ["certificates", "info"], { staleTime: 10 * MIN });
/** Every column of nodes/{node}/rrddata. Same request and cache entry as Home's `useNodeRrd`
 *  (qk.nodeRrd), so Home and the Metrics tab share one poll instead of fetching it twice. */
export const useNodeRrdFull = (node: string | undefined, timeframe: RrdTimeframe) =>
  useNodeRrd(node, timeframe) as unknown as UseQueryResult<RrdRow[]>;

const clusterGetQuery = <T>(path: string[]) => ({
  queryKey: ["pve", "cluster", ...path],
  queryFn: ({ signal }: QueryFunctionContext) => pve.get<T>(pvePath("cluster", ...path), undefined, signal),
});

function useClusterGet<T>(path: string[], staleTime: number, interval: number | false = false): UseQueryResult<T> {
  return useQuery({
    ...clusterGetQuery<T>(path),
    staleTime,
    refetchInterval: interval,
    placeholderData: keepPreviousData,
  });
}
export const useBackupJobs = () => useClusterGet<BackupJob[]>(["backup"], MIN, 5 * MIN);
export const useNotBackedUp = () => useClusterGet<NotBackedUp[]>(["backup-info", "not-backed-up"], MIN, 5 * MIN);

/** What a tab of the Node screen asks for first (lib/ahead.ts). Not the log, which is a stream,
 *  nor the firewall (firewall-queries.ts). */
export function nodeReads(node: string, tab: string, sensors: boolean): Reads {
  const get = (...path: string[]) => nodeGetQuery(node, path);
  switch (tab) {
    case "overview":
      return [
        nodeStatusQuery(node),
        get("certificates", "info"),
        clusterGetQuery(["backup-info", "not-backed-up"]),
        skipsQuery,
        rebootRequiredQuery,
        sensors && sensorsQuery,
        clusterGetQuery(["backup"]),
        get("subscription"),
        nodeConfigQuery(node),
        get("apt", "update"),
      ];
    case "metrics":
      return [nodeRrdQuery(node, "hour")];
    case "services":
      return [get("services")];
    case "disks":
      return [get("disks", "list"), get("disks", "zfs"), get("disks", "lvmthin"), get("disks", "lvm")];
    case "network":
      // cluster/status says which interface carries the management address.
      return [networkQuery(node), get("dns"), get("time"), get("certificates", "info"), clusterGetQuery(["status"])];
    case "updates":
      return [get("apt", "update"), rebootRequiredQuery];
    default:
      return [];
  }
}

// ---------------------------------------------------------------------------------------
// Charts: downsampling
// ---------------------------------------------------------------------------------------

/** Reduce RRD rows to at most `max` points by averaging consecutive buckets. A metric
 *  that is missing in every row of a bucket stays missing (a gap), never zero. */
export function downsample(rows: RrdRow[], max = 300): RrdRow[] {
  const sorted = [...rows].filter((r) => Number.isFinite(r.time)).sort((a, b) => a.time - b.time);
  if (max < 1 || sorted.length <= max) return sorted;
  const size = Math.ceil(sorted.length / max);
  const out: RrdRow[] = [];
  for (let i = 0; i < sorted.length; i += size) {
    const bucket = sorted.slice(i, i + size);
    const sums = new Map<string, { sum: number; n: number }>();
    for (const row of bucket) {
      for (const key in row) {
        if (key === "time") continue;
        const v = row[key];
        if (typeof v !== "number" || !Number.isFinite(v)) continue;
        const s = sums.get(key);
        if (s) {
          s.sum += v;
          s.n++;
        } else sums.set(key, { sum: v, n: 1 });
      }
    }
    // Stamp the bucket with its last sample so the newest point keeps the newest time.
    const point: RrdRow = { time: (bucket[bucket.length - 1] as RrdRow).time };
    for (const [key, s] of sums) point[key] = s.sum / s.n;
    out.push(point);
  }
  return out;
}

/** One metric as a chart column: null where the row has no finite value. */
export function column(rows: RrdRow[], key: string, map?: (v: number, row: RrdRow) => number | null): (number | null)[] {
  return rows.map((r) => {
    const v = r[key];
    if (typeof v !== "number" || !Number.isFinite(v)) return null;
    return map ? map(v, r) : v;
  });
}

/** Does any row carry this metric (with a value above `min`)? */
export function hasMetric(rows: RrdRow[], key: string, min = Number.NEGATIVE_INFINITY): boolean {
  return rows.some((r) => {
    const v = r[key];
    return typeof v === "number" && Number.isFinite(v) && v > min;
  });
}

// ---------------------------------------------------------------------------------------
// SMART
// ---------------------------------------------------------------------------------------

/** "17850h+23m+05.899s" -> 17850, "35 (0 25 0 0 0)" -> 35, "61,543,920 [31.5 TB]" -> 61543920. */
export function leadingInt(raw: string | number | null | undefined): number | undefined {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : undefined;
  if (typeof raw !== "string") return undefined;
  const m = /^\s*(\d[\d,]*)/.exec(raw);
  if (!m?.[1]) return undefined;
  const n = Number(m[1].replace(/,/g, ""));
  return Number.isFinite(n) ? n : undefined;
}

/** `smartctl` NVMe health log as label/value pairs, in order. */
export function parseSmartText(text: string | undefined): { label: string; value: string }[] {
  const out: { label: string; value: string }[] = [];
  for (const line of (text ?? "").split("\n")) {
    const m = /^([^:]+):\s+(.*\S)\s*$/.exec(line);
    if (!m?.[1] || !m[2]) continue;
    out.push({ label: m[1].replace(/\s+/g, " ").trim(), value: m[2] });
  }
  return out;
}

export interface SmartSummary {
  /** °C */
  temperature?: number;
  powerOnHours?: number;
  powerCycles?: number;
  reallocated?: number;
  pending?: number;
  uncorrectable?: number;
  /** NVMe: percent of rated endurance consumed (may exceed 100). */
  percentUsed?: number;
  /** NVMe: percent */
  availableSpare?: number;
  spareThreshold?: number;
  mediaErrors?: number;
  unsafeShutdowns?: number;
  /** NVMe "Data Units Written" human part, e.g. "98.0 TB" */
  written?: string;
  /** Things worth worrying about even when the overall health says PASSED. */
  warnings: string[];
}

const attrId = (a: SmartAttribute): number | undefined => toNum(typeof a.id === "string" ? a.id.trim() : a.id);

/** Pull the numbers people actually look at out of either SMART format. */
export function smartSummary(smart: Smart | undefined): SmartSummary {
  const s: SmartSummary = { warnings: [] };
  if (!smart) return s;
  const set = <K extends keyof SmartSummary>(key: K, value: SmartSummary[K] | undefined) => {
    if (value !== undefined) s[key] = value;
  };

  if (smart.attributes?.length) {
    const byId = new Map<number, SmartAttribute>();
    for (const a of smart.attributes) {
      const id = attrId(a);
      if (id !== undefined && !byId.has(id)) byId.set(id, a);
    }
    const raw = (id: number) => leadingInt(byId.get(id)?.raw);
    set("temperature", raw(194) ?? raw(190));
    set("powerOnHours", raw(9));
    set("powerCycles", raw(12));
    set("reallocated", raw(5));
    set("pending", raw(197));
    set("uncorrectable", raw(198));
    if (s.reallocated) s.warnings.push(`${s.reallocated} reallocated sectors`);
    if (s.pending) s.warnings.push(`${s.pending} sectors pending reallocation`);
    if (s.uncorrectable) s.warnings.push(`${s.uncorrectable} uncorrectable sectors`);
    for (const a of smart.attributes) {
      const fail = (a.fail ?? "").trim();
      if (!fail || fail === "-") continue;
      const name = (a.name ?? `attribute ${String(a.id ?? "?").trim()}`).replace(/_/g, " ");
      s.warnings.push(/now/i.test(fail) ? `${name} is failing now` : `${name} was below its threshold in the past`);
    }
  }

  if (smart.text) {
    const rows = parseSmartText(smart.text);
    const find = (re: RegExp) => rows.find((r) => re.test(r.label))?.value;
    set("temperature", leadingInt(find(/^Temperature$/i)));
    set("powerOnHours", leadingInt(find(/^Power On Hours$/i)));
    set("powerCycles", leadingInt(find(/^Power Cycles$/i)));
    set("percentUsed", leadingInt(find(/^Percentage Used$/i)));
    set("availableSpare", leadingInt(find(/^Available Spare$/i)));
    set("spareThreshold", leadingInt(find(/^Available Spare Threshold$/i)));
    set("mediaErrors", leadingInt(find(/^Media and Data Integrity Errors$/i)));
    set("unsafeShutdowns", leadingInt(find(/^Unsafe Shutdowns$/i)));
    // SAS and SCSI disks word theirs differently.
    set("temperature", leadingInt(find(/^Current Drive Temperature$/i)));
    set("powerOnHours", leadingInt(/^Accumulated power on time, hours:minutes\s+(\d+)/m.exec(smart.text)?.[1]));
    const defects = leadingInt(find(/^Elements in grown defect list$/i));
    set("reallocated", defects);
    if (defects) s.warnings.push(`${defects} grown defects (bad sectors)`);
    const written = /\[([^\]]+)\]/.exec(find(/^Data Units Written$/i) ?? "")?.[1];
    set("written", written);
    const crit = find(/^Critical Warning$/i);
    if (crit && !/^0x0+$/i.test(crit) && crit !== "0") s.warnings.push(`Critical warning flag ${crit}`);
    if (s.availableSpare !== undefined && s.spareThreshold !== undefined && s.availableSpare <= s.spareThreshold)
      s.warnings.push(`Available spare ${s.availableSpare}% is at or below the ${s.spareThreshold}% threshold`);
    if (s.percentUsed !== undefined && s.percentUsed >= 90) s.warnings.push(`${s.percentUsed}% of rated endurance used`);
    if (s.mediaErrors) s.warnings.push(`${s.mediaErrors} media and data integrity errors`);
  }
  return s;
}

export type HealthTone = "ok" | "warn" | "err" | "off";
/** PASSED / OK -> ok, UNKNOWN or missing -> off, anything else -> err. */
export function healthTone(health: string | undefined): HealthTone {
  const h = (health ?? "").toUpperCase();
  if (h === "PASSED" || h === "OK" || h === "ONLINE") return "ok";
  if (!h || h === "UNKNOWN") return "off";
  if (h === "DEGRADED") return "warn";
  return "err";
}

/** "7.28 TiB HDD, 5425 rpm" style media description. */
export function diskKind(d: Pick<Disk, "type" | "rpm">): string {
  const t = (d.type ?? "").toLowerCase();
  const label = t === "nvme" ? "NVMe SSD" : t === "ssd" ? "SSD" : t === "hdd" ? "HDD" : t === "usb" ? "USB" : t || "Disk";
  const rpm = toNum(d.rpm);
  return rpm && rpm > 0 ? `${label} ${rpm} rpm` : label;
}

// ---------------------------------------------------------------------------------------
// LVM
// ---------------------------------------------------------------------------------------

export interface VolumeGroupInfo {
  name: string;
  size?: number;
  free?: number;
  lvcount?: number;
  pvs: { name: string; size?: number; free?: number }[];
}

/** `disks/lvm` is a tree (root -> volume groups -> physical volumes). */
export function flattenLvm(tree: LvmNode | undefined): VolumeGroupInfo[] {
  return (tree?.children ?? [])
    .filter((vg) => !!vg.name)
    .map((vg) => {
      const out: VolumeGroupInfo = {
        name: vg.name as string,
        pvs: (vg.children ?? [])
          .filter((pv) => !!pv.name)
          .map((pv) => {
            const p: VolumeGroupInfo["pvs"][number] = { name: pv.name as string };
            if (pv.size !== undefined) p.size = pv.size;
            if (pv.free !== undefined) p.free = pv.free;
            return p;
          }),
      };
      if (vg.size !== undefined) out.size = vg.size;
      if (vg.free !== undefined) out.free = vg.free;
      if (vg.lvcount !== undefined) out.lvcount = vg.lvcount;
      return out;
    });
}

// ---------------------------------------------------------------------------------------
// Services
// ---------------------------------------------------------------------------------------

export type ServiceLevel = "failed" | "down" | "running" | "unused" | "off" | "absent";

/** Only have work to do in a cluster: stopped on a standalone node is how it should be. */
const CLUSTER_ONLY = new Set(["corosync", "pve-ha-crm", "pve-ha-lrm"]);

/** failed: systemd says so. down: enabled but not running (worth a look). unused: the same
 *  for a cluster service on a standalone node, which is normal. off: disabled and stopped. absent: unit not installed. */
export function serviceLevel(s: NodeService, standalone = false): ServiceLevel {
  const unit = s["unit-state"] ?? "";
  const active = s["active-state"] ?? "";
  if (active === "failed" || s.state === "failed") return "failed";
  if (unit === "not-found") return "absent";
  if (s.state === "running" || active === "active") return "running";
  if (unit === "enabled" || unit === "enabled-runtime") return standalone && CLUSTER_ONLY.has(s.service) ? "unused" : "down";
  return "off";
}

// "unused" sorts with the running ones, by name: nothing to look at.
const SERVICE_ORDER: Record<ServiceLevel, number> = { failed: 0, down: 1, running: 2, unused: 2, off: 3, absent: 4 };
export const serviceName = (s: NodeService): string => s.name || s.service;

export function sortServices(list: NodeService[], standalone = false): NodeService[] {
  return [...list].sort(
    (a, b) => SERVICE_ORDER[serviceLevel(a, standalone)] - SERVICE_ORDER[serviceLevel(b, standalone)] || serviceName(a).localeCompare(serviceName(b)),
  );
}

/** Without these the API PocketPVE speaks to does not answer, so it cannot start them again. */
const API_PATH = new Set(["pveproxy", "pvedaemon", "pve-cluster"]);

export const stopIsOneWay = (service: string): boolean => API_PATH.has(service);

/** Services whose restart cuts the branch this app sits on. */
export function serviceRisk(service: string): string | undefined {
  switch (service) {
    case "pveproxy":
      return "PocketPVE reaches Proxmox through pveproxy: the app shows errors until it is back.";
    case "pvedaemon":
      return "pvedaemon runs the API calls: tasks and actions fail until it is back.";
    case "pve-cluster":
      return "pve-cluster provides /etc/pve: guests cannot be started or changed while it is down.";
    case "sshd":
      return "Open SSH sessions survive a restart, but new logins (and the temperature readings) fail while it is stopped.";
    case "pvestatd":
      return "pvestatd collects status data: usage numbers and charts freeze while it is down.";
    default:
      return undefined;
  }
}

// ---------------------------------------------------------------------------------------
// Network
// ---------------------------------------------------------------------------------------

export type IfaceGroup = "bridge" | "bond" | "physical" | "vlan" | "other";
export const IFACE_GROUPS: { key: IfaceGroup; label: string }[] = [
  { key: "bridge", label: "Bridges" },
  { key: "bond", label: "Bonds" },
  { key: "physical", label: "Physical" },
  { key: "vlan", label: "VLANs" },
  { key: "other", label: "Other" },
];

export function ifaceGroup(type: string | undefined): IfaceGroup {
  const t = (type ?? "").toLowerCase();
  if (t === "bridge" || t === "ovsbridge") return "bridge";
  if (t === "bond" || t === "ovsbond") return "bond";
  if (t === "eth") return "physical";
  if (t === "vlan") return "vlan";
  return "other";
}

/** Interfaces by kind, active ones first, then by name. Empty groups are dropped. */
export function groupIfaces(list: NetIface[]): { key: IfaceGroup; label: string; items: NetIface[] }[] {
  return IFACE_GROUPS.map((g) => ({
    ...g,
    items: list
      .filter((i) => ifaceGroup(i.type) === g.key)
      .sort((a, b) => (b.active ?? 0) - (a.active ?? 0) || a.iface.localeCompare(b.iface, undefined, { numeric: true })),
  })).filter((g) => g.items.length > 0);
}

// ---------------------------------------------------------------------------------------
// Certificates, backup jobs, updates
// ---------------------------------------------------------------------------------------

/** Whole days until `notafter` (negative when expired). */
export function daysUntil(epochSeconds: number | undefined, nowMs: number): number | undefined {
  if (typeof epochSeconds !== "number" || !Number.isFinite(epochSeconds)) return undefined;
  return Math.floor((epochSeconds * 1000 - nowMs) / 86_400_000);
}

export function certTone(days: number | undefined): "ok" | "warn" | "err" | "off" {
  if (days === undefined) return "off";
  return days < 0 ? "err" : days < 30 ? "warn" : "ok";
}

/** "/OU=PVE Cluster Node/O=Proxmox/CN=proxmox.example" -> "proxmox.example" */
export function certCommonName(subject: string | undefined): string | undefined {
  const m = /(?:^|\/|,\s*)CN\s*=\s*([^/,]+)/.exec(subject ?? "");
  return m?.[1]?.trim();
}

/** "All guests", "3 guests", "Pool prod" for a backup job. */
export function backupSelection(job: Pick<BackupJob, "all" | "vmid" | "exclude" | "pool">): string {
  const count = (s: string | undefined) => (s ?? "").split(/[,;\s]+/).filter(Boolean).length;
  if (job.pool) return `Pool ${job.pool}`;
  if (job.all) {
    const ex = count(job.exclude);
    return ex ? `All guests except ${ex}` : "All guests";
  }
  const n = count(job.vmid);
  return n === 0 ? "No guests" : n === 1 ? `Guest ${job.vmid?.trim()}` : `${n} guests`;
}

/** `remove=0`: the job's retention setting is never acted on. */
export const neverPrunes = (job: { remove?: unknown }): boolean => job.remove !== undefined && /^(0|false)$/.test(String(job.remove));

/** {"keep-daily":"7","keep-weekly":"4"} or "keep-daily=7,keep-weekly=4" -> "7 daily, 4 weekly". */
export function pruneSummary(prune: BackupJob["prune-backups"]): string | undefined {
  if (!prune) return undefined;
  const parts = Object.entries(parsePrune(prune))
    .filter(([k, v]) => k.startsWith("keep-") && v !== "" && v !== "0")
    .sort(([a], [b]) => PRUNE_ORDER.indexOf(a) - PRUNE_ORDER.indexOf(b))
    .map(([k, v]) => (k === "keep-all" ? "everything" : `${v} ${k.slice(5)}`));
  return parts.length ? parts.join(", ") : undefined;
}

/** A pending kernel package means the node must reboot after upgrading. */
export function hasKernelUpdate(list: AptPackage[]): boolean {
  return list.some((p) => /^(proxmox|pve)-kernel-/.test(p.Package));
}

/** What the upgrade confirmation lists: how many packages, and the ones that matter most. */
export function upgradeSummary(list: AptPackage[]): { count: number; proxmoxVe: AptPackage | undefined; kernel: boolean } {
  const names = new Set(list.map((p) => p.Package));
  return { count: names.size, proxmoxVe: list.find((p) => p.Package === "proxmox-ve"), kernel: hasKernelUpdate(list) };
}

export interface ChangelogView {
  /** One string per release, newest first. */
  entries: string[];
  /** Releases left out (older than the installed one, or past the cap). */
  hidden: number;
  /** apt's complaint when there is no changelog ("E: Unable to locate package x"). */
  error?: string;
}

/**
 * Cuts a Debian changelog (the whole history, up to a megabyte) to what an upgrade brings:
 * the releases newer than `installed`. Without an installed version it keeps the newest few.
 * PVE answers a missing changelog with 200 and apt's error text ending in `RC: <code>`.
 */
export function changelogView(raw: string, installed?: string, max = 8): ChangelogView {
  const text = raw.replace(/\r\n/g, "\n").trim();
  if (/^E: /.test(text) || /\nRC: \d+$/.test(text)) {
    const first = text.split("\n").find((l) => l.startsWith("E: "));
    return { entries: [], hidden: 0, error: first ? first.slice(3) : "No changelog available" };
  }
  const entries: { version: string; text: string }[] = [];
  for (const block of text.split(/\n(?=\S+ \([^)\s]+\) )/)) {
    const m = /^\S+ \(([^)\s]+)\) /.exec(block);
    if (m) entries.push({ version: m[1]!, text: block.trimEnd() });
    else if (entries.length) entries[entries.length - 1]!.text += `\n${block.trimEnd()}`;
    else if (block.trim()) entries.push({ version: "", text: block.trimEnd() });
  }
  let keep = entries.length;
  const at = installed ? entries.findIndex((e) => e.version === installed) : -1;
  if (at >= 0) keep = at;
  if (keep === 0 && entries.length) keep = 1; // the installed release is the newest: show it
  keep = Math.min(keep, max);
  return { entries: entries.slice(0, keep).map((e) => e.text), hidden: entries.length - keep };
}

/** A package's changelog (`apt/changelog`). PVE fetches it from the repository, so it can be
 *  slow or missing; no placeholder, or the previous package's text would show. */
export function useAptChangelog(node: string | undefined, name: string | undefined, version: string | undefined) {
  return useQuery({
    queryKey: ["pve", "nodes", node ?? "", "apt", "changelog", name ?? "", version ?? ""],
    queryFn: ({ signal }) =>
      pve.get<string>(pvePath("nodes", node ?? "", "apt", "changelog"), { name: name ?? "", ...(version ? { version } : {}) }, signal),
    enabled: !!node && !!name,
    staleTime: 60 * MIN,
    retry: false,
  });
}

// ---------------------------------------------------------------------------------------
// Logs
// ---------------------------------------------------------------------------------------

/** The journal API brackets its lines with cursor markers ("s=…;i=…;b=…"). */
export function isJournalCursor(line: string): boolean {
  return /^s=[0-9a-f]+;i=[0-9a-f]+;/.test(line);
}

/** Split a journal response into its log lines and the cursor to continue from. */
export function splitJournal(raw: string[]): { lines: string[]; cursor: string | undefined } {
  const lines: string[] = [];
  let cursor: string | undefined;
  for (const l of raw) {
    if (isJournalCursor(l)) cursor = l;
    else lines.push(l);
  }
  return { lines, cursor };
}

export interface LogLine {
  /** Monotonic within one viewer session. */
  id: number;
  text: string;
}

/** Lines are kept in fixed-size blocks so that appending only touches the last block:
 *  a block that is full never changes identity again and its DOM is never re-rendered. */
export interface LogBlock {
  key: number;
  lines: LogLine[];
}
export const LOG_BLOCK = 50;

/** Append lines, giving them ids from `nextId`, and drop the oldest whole blocks once
 *  more than `cap` lines are held. Untouched blocks keep their identity. */
export function appendLog(
  blocks: LogBlock[],
  nextId: number,
  add: string[],
  cap = 500,
): { blocks: LogBlock[]; nextId: number } {
  if (add.length === 0) return { blocks, nextId };
  const out = [...blocks];
  let id = nextId;
  for (const text of add) {
    const key = Math.floor(id / LOG_BLOCK);
    const last = out[out.length - 1];
    if (last && last.key === key) out[out.length - 1] = { key, lines: [...last.lines, { id, text }] };
    else out.push({ key, lines: [{ id, text }] });
    id++;
  }
  let total = out.reduce((n, b) => n + b.lines.length, 0);
  while (out.length > 1 && total > cap) {
    total -= (out.shift() as LogBlock).lines.length;
  }
  return { blocks: out, nextId: id };
}

/** Lines of a service's log shown at first, and kept while it is followed. */
export { SERVICE_TAIL };
export const LOG_KEPT = 500;
/** For each page Proxmox runs journalctl over the whole period, so nearly every log has to fit in
 *  the first one: a smaller page would cost most of them a second run. */
const SERVICE_PAGE = 5000;

/** Reads a service's log (`nodes/{node}/syslog`) from the cursor to its end, see `readTail`. */
export function readServiceLog(read: ReadLogPage, from: TailCursor): Promise<TailRead> {
  const keep = from.lastN === 0 ? SERVICE_TAIL : LOG_KEPT;
  return readTail(
    async (start, limit) => {
      const { data, total } = await read(start, limit);
      // What journalctl says of a period without a line counts as one.
      return { data: Array.isArray(data) ? data.filter((r: Partial<SyslogLine>) => r?.t !== "-- No entries --") : data, total };
    },
    from,
    { keep, first: SERVICE_PAGE, page: SERVICE_PAGE, maxPages: 8 },
  );
}

/** Where a service's log was read up to, and its newest lines: all of the last second that has one. */
export interface ServiceCursor extends TailCursor {
  /** That second as `syslog` takes it in `since`; undefined when it is not known. */
  since?: string | undefined;
  overlap: string[];
  /** Times in a row that a read from that second on did not begin with those lines. */
  misses: number;
}

/** The cursor after `lines`, the last ones read. `whole`: no line of the first one's second is missing.
 *  journalctl writes no year: it is the latest that is not ahead. */
export function serviceCursor(at: TailCursor, lines: readonly string[], whole: boolean, now = new Date(), misses = 0): ServiceCursor {
  const stamp = (text: string) => /^([A-Z][a-z]{2}) +(\d{1,2}) (\d\d:\d\d:\d\d) /.exec(text);
  let last: RegExpExecArray | null = null;
  // Only the first line of a message has its time.
  let i = lines.length - 1;
  while (i >= 0 && !(last = stamp(lines[i]!))) i--;
  let first = i;
  let before = i - 1;
  for (; last && before >= 0; before--) {
    const other = stamp(lines[before]!);
    if (other && other[0] !== last[0]) break;
    if (other) first = before;
  }
  const month = last ? MONTHS.indexOf(last[1]!) : -1;
  if (!last || month < 0 || (before < 0 && !whole)) return { ...at, overlap: [], misses };
  const pad = (n: number) => String(n).padStart(2, "0");
  // A day's room for a clock or a time zone that differs from this phone's.
  const ahead = new Date(now.getFullYear(), month, Number(last[2])).getTime() > now.getTime() + 86_400_000;
  const since = `${now.getFullYear() - (ahead ? 1 : 0)}-${pad(month + 1)}-${pad(Number(last[2]))} ${last[3]}`;
  return { ...at, since, overlap: lines.slice(first), misses };
}
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** `since`: the second to read from; undefined: the period the log was opened with. */
export type ReadServicePage = (start: number, limit: number, since?: string) => ReturnType<ReadLogPage>;

/**
 * What a service wrote after the cursor. journalctl goes through the whole period it is asked for,
 * which for the log's two days takes it from a fifth of a second to several. So the period begins
 * with the newest line's second; its answer must begin with the lines known of that second. If not
 * (the journal was rotated, the clock was set), the log is read from its cursor in the old period,
 * and after two such answers in a row always.
 */
export async function followServiceLog(read: ReadServicePage, from: ServiceCursor, now = new Date()): Promise<Omit<TailRead, "cursor"> & { cursor: ServiceCursor }> {
  const { since, overlap, misses } = from;
  if (since !== undefined && misses < 2) {
    const { data } = await read(0, SERVICE_PAGE, since);
    const rows = (Array.isArray(data) ? (data as SyslogLine[]) : []).map((r) => r.t);
    // Older versions of journalctl begin with a line about the journal itself.
    if (/^-- (Logs begin|Journal begins) /.test(rows[0] ?? "")) rows.shift();
    if (rows.length < SERVICE_PAGE && overlap.every((t, i) => rows[i] === t)) {
      const fresh = rows.slice(overlap.length).map((t, i) => ({ n: from.lastN + i + 1, t }));
      const at = { lastN: from.lastN + fresh.length, lastText: rows.at(-1) };
      return { fresh: fresh.slice(-LOG_KEPT), cursor: fresh.length ? serviceCursor(at, rows, true, now) : { ...from, misses: 0 }, replace: false, short: false };
    }
  }
  const end = await readServiceLog(read, from);
  const fresh = end.fresh.map((r) => r.t);
  const [lines, whole] = end.replace ? [fresh, fresh.length === end.cursor.lastN] : [[...overlap, ...fresh], since !== undefined];
  return { ...end, cursor: serviceCursor(end.cursor, lines, whole, now, since === undefined ? misses : misses + 1) };
}

/** Lowercased search terms of a filter box; every term must match (AND). */
export function filterTerms(q: string): string[] {
  return q.toLowerCase().split(/\s+/).filter(Boolean);
}

export function matchesTerms(text: string, terms: string[]): boolean {
  if (terms.length === 0) return true;
  const hay = text.toLowerCase();
  return terms.every((t) => hay.includes(t));
}

export interface ParsedLogLine {
  /** "Nov 20" */
  date?: string;
  /** "00:50:57" */
  time?: string;
  /** "systemd-logind[1160]" */
  unit?: string;
  message: string;
}

/** "Nov 20 00:50:57 proxmox systemd-logind[1160]: Removed session." -> parts. The host
 *  name is dropped (there is one node). Lines in another format come back whole. */
export function parseLogLine(text: string): ParsedLogLine {
  const m = /^([A-Z][a-z]{2} +\d{1,2}) (\d\d:\d\d:\d\d) \S+ ([^\s:]+): ?(.*)$/s.exec(text);
  if (!m?.[1] || !m[2] || !m[3]) return { message: text };
  return { date: m[1].replace(/ +/, " "), time: m[2], unit: m[3], message: m[4] ?? "" };
}

/** For each block, the date of the last line shown before it: what its date dividers follow. */
export function datesBefore(blocks: readonly LogBlock[], terms: string[]): (string | undefined)[] {
  let date: string | undefined;
  return blocks.map((b) => {
    const before = date;
    for (let i = b.lines.length - 1; i >= 0; i--) {
      const text = b.lines[i]!.text;
      const d = matchesTerms(text, terms) ? parseLogLine(text).date : undefined;
      if (d) {
        date = d;
        break;
      }
    }
    return before;
  });
}

/** Rough severity of a line, for a subtle highlight (never the only signal). */
export function logSeverity(text: string): "err" | "warn" | undefined {
  if (/\b(error|failed|failure|fatal|panic|segfault|oom-kill|out of memory)\b/i.test(text)) return "err";
  if (/\b(warn(ing)?|timed? ?out|refused|denied)\b/i.test(text)) return "warn";
  return undefined;
}

// ---------------------------------------------------------------------------------------
// Node notes (`description` in nodes/<node>/config)
// ---------------------------------------------------------------------------------------

export interface NodeConfig {
  description?: string;
  digest?: string;
}

export const nodeConfigKey = (node: string) => ["pve", "node", node, "config"] as const;

const nodeConfigQuery = (node: string) => ({
  queryKey: nodeConfigKey(node),
  queryFn: ({ signal }: QueryFunctionContext) => pve.get<NodeConfig>(pvePath("nodes", node, "config"), undefined, signal),
});

export function useNodeConfig(node: string): UseQueryResult<NodeConfig> {
  return useQuery({
    ...nodeConfigQuery(node),
    staleTime: 10_000,
    refetchInterval: 60_000,
    placeholderData: keepPreviousData,
  });
}
