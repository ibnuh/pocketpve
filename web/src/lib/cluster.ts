/**
 * Clusters: several nodes behind one PocketPVE host. Pure helpers (node selection, the
 * migration precheck, HA and Ceph status) so they can be unit-tested; the hooks are in
 * cluster-queries.ts. Every shape below follows the PVE 9 API schema (apidoc.js) and was
 * checked against a standalone PVE 9.2 where possible; anything optional is treated as unknown.
 */
import type { ClusterResource, GuestResource, GuestType, NodeResource, StorageResource } from "./pve-types.ts";
import { toNum } from "./storage-queries.ts";

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x !== "") : []);
/** PVE sends booleans as 0/1 (and sometimes as "0"/"1" or true/false). */
const flag = (v: unknown): boolean => v === true || v === 1 || v === "1";

// ---------------------------------------------------------------------------------------
// Nodes
// ---------------------------------------------------------------------------------------

/** The node rows of cluster/resources, sorted by name. */
export function nodeRows(resources: readonly ClusterResource[] | undefined): NodeResource[] {
  return (resources ?? [])
    .filter((r): r is NodeResource => r.type === "node" && typeof (r as NodeResource).node === "string")
    .sort((a, b) => a.node.localeCompare(b.node, undefined, { numeric: true }));
}

/** Just the fields the node picker and "which node?" need. Selecting these keeps the shared
 *  resources poll's per-poll CPU/memory/uptime jitter from re-rendering every node screen. */
export type NodeChoice = Pick<NodeResource, "node" | "status">;

export function nodeChoices(resources: readonly ClusterResource[] | undefined): NodeChoice[] {
  return nodeRows(resources).map(({ node, status }) => ({ node, status }));
}

export const isOnline = (n: Pick<NodeResource, "status">): boolean => n.status === "online";

/**
 * Which node a node-level screen shows. `requested` comes from the URL (`?node=`), `local` is
 * the node PocketPVE's PVE_URL points at. A requested node is used when the cluster has it;
 * until the node list has loaded it is undefined (wait), so a stale or mistyped link never
 * sends requests for a node that does not exist. Otherwise the local node, otherwise the
 * first online node.
 */
export function pickNode(
  requested: string | null | undefined,
  nodes: readonly Pick<NodeResource, "node" | "status">[],
  local: string | null | undefined,
): string | undefined {
  const names = nodes.map((n) => n.node);
  if (requested && requested !== local) {
    if (names.length === 0) return undefined;
    if (names.includes(requested)) return requested;
  }
  if (local && (names.length === 0 || names.includes(local))) return local;
  return (nodes.find(isOnline) ?? nodes[0])?.node;
}

/** The query string for a node-level link: nothing for the local node, so single-node links stay as they were. */
export function nodeQuery(node: string | undefined, local: string | undefined, sep: "?" | "&" = "?"): string {
  return node && local && node !== local ? `${sep}node=${encodeURIComponent(node)}` : "";
}

export interface NodeSummary {
  node: string;
  online: boolean;
  cpu: number | undefined;
  mem: number | undefined;
  maxmem: number | undefined;
  uptime: number | undefined;
  guests: { running: number; total: number };
}

/** Per-node numbers for Home, from the shared resources poll alone (no request per node). */
export function nodeSummaries(resources: readonly ClusterResource[] | undefined): NodeSummary[] {
  const guests = (resources ?? []).filter((r): r is GuestResource => (r.type === "qemu" || r.type === "lxc") && !(r as GuestResource).template);
  return nodeRows(resources).map((n) => {
    const mine = guests.filter((g) => g.node === n.node);
    return {
      node: n.node,
      online: isOnline(n),
      cpu: n.cpu,
      mem: n.mem,
      maxmem: n.maxmem,
      uptime: n.uptime,
      guests: { running: mine.filter((g) => g.status === "running").length, total: mine.length },
    };
  });
}

/**
 * Storage rows for a list that covers the whole cluster: a shared storage appears once per
 * node in cluster/resources, so keep one row of it (the local node's when there is one); every
 * other row keeps its node so two `local` storages can be told apart.
 */
export function clusterStorages<T extends Pick<StorageResource, "storage" | "node" | "shared">>(list: readonly T[], local: string | undefined): T[] {
  const out: T[] = [];
  const shared = new Map<string, number>();
  for (const st of list) {
    if (!st.shared) {
      out.push(st);
      continue;
    }
    const at = shared.get(st.storage);
    if (at === undefined) {
      shared.set(st.storage, out.length);
      out.push(st);
    } else if (st.node === local) out[at] = st;
  }
  return out;
}

export interface ClusterMember {
  id?: string | undefined;
  name?: string | undefined;
  ip?: string | undefined;
  online?: unknown;
}

/** The members of the cluster: cluster/status's node rows, or, until it answers (and when it
 *  cannot), those of the resources poll, which has all but the address. */
export function clusterMembers(status: readonly (ClusterMember & { type?: string })[] | undefined, nodes: readonly NodeResource[]): ClusterMember[] {
  if (!status) return nodes.map((n) => ({ id: `node/${n.node}`, name: n.node, online: isOnline(n) }));
  return status.filter((x) => x.type === "node").sort((a, b) => String(a.name).localeCompare(String(b.name)));
}

// ---------------------------------------------------------------------------------------
// Migration
// ---------------------------------------------------------------------------------------

export interface LocalDisk {
  volid: string;
  size: number | undefined;
  drive: string | undefined;
  cdrom: boolean;
  cloudinit: boolean;
  vmstate: boolean;
}

export interface MigratePrecheck {
  /** Nodes PVE says the guest can go to; undefined when PVE did not say (older PVE, or a
   *  running VM on PVE 8), which means "unknown", never "none". */
  allowed: string[] | undefined;
  /** Why each node is not allowed (storages missing there, HA rules). */
  notAllowed: Record<string, { storages: string[]; ha: { sid: string; cause: string }[] }>;
  localDisks: LocalDisk[];
  /** Host devices (`hostpci0`, `usb1`) that tie the VM to this node. */
  localResources: string[];
  /** Mapped devices that cannot move while the VM runs. */
  mappedNotLive: string[];
  /** HA resources that move along (positive affinity). */
  dependentHa: string[];
}

/**
 * `GET nodes/<n>/qemu/<vmid>/migrate` (snake case keys) or `GET nodes/<n>/lxc/<vmid>/migrate`
 * (PVE 9, kebab case keys). Unknown fields are ignored and missing ones stay empty.
 */
export function parseMigratePrecheck(data: unknown): MigratePrecheck {
  const d = isRecord(data) ? data : {};
  const allowedRaw = d.allowed_nodes ?? d["allowed-nodes"];
  const notRaw = d.not_allowed_nodes ?? d["not-allowed-nodes"];
  const notAllowed: MigratePrecheck["notAllowed"] = {};
  if (isRecord(notRaw)) {
    for (const [node, why] of Object.entries(notRaw)) {
      if (!isRecord(why)) continue;
      const ha = (Array.isArray(why["blocking-ha-resources"]) ? why["blocking-ha-resources"] : [])
        .filter(isRecord)
        .map((x) => ({ sid: String(x.sid ?? "?"), cause: String(x.cause ?? "") }));
      notAllowed[node] = { storages: strings(why.unavailable_storages ?? why["unavailable-storages"]), ha };
    }
  }
  const localDisks: LocalDisk[] = (Array.isArray(d.local_disks) ? d.local_disks : []).filter(isRecord).map((x) => ({
    volid: String(x.volid ?? "?"),
    size: toNum(x.size),
    drive: str(x.drivename),
    cdrom: flag(x.cdrom),
    cloudinit: flag(x.is_cloudinit),
    vmstate: flag(x.is_vmstate),
  }));
  const mapped = isRecord(d["mapped-resource-info"]) ? d["mapped-resource-info"] : {};
  const mappedNotLive = Object.entries(mapped)
    .filter(([, v]) => isRecord(v) && "live-migration" in v && !flag(v["live-migration"]))
    .map(([k]) => k);
  return {
    allowed: Array.isArray(allowedRaw) ? strings(allowedRaw) : undefined,
    notAllowed,
    localDisks,
    localResources: strings(d.local_resources),
    mappedNotLive,
    dependentHa: strings(d["dependent-ha-resources"]),
  };
}

/** A local ISO (not the cloud-init drive, which PVE regenerates on the target). */
const isLocalIso = (d: LocalDisk) => d.cdrom && !d.cloudinit;
/** Disks whose data has to be copied to the target node. */
export const copiedDisks = (p: MigratePrecheck): LocalDisk[] => p.localDisks.filter((d) => !d.cdrom);
export const copiedBytes = (p: MigratePrecheck): number => copiedDisks(p).reduce((n, d) => n + (d.size ?? 0), 0);

export interface MigrateCheck {
  /** Reasons the migration to this target cannot start. */
  blockers: string[];
  /** Worth knowing, but PVE will go ahead. */
  notes: string[];
}

/** What stands between this guest and `target`, from the precheck (when there is one). */
export function migrateBlockers(
  type: GuestType,
  running: boolean,
  target: string | undefined,
  p: MigratePrecheck | undefined,
  opts: { targetStorage?: string } = {},
): MigrateCheck {
  const blockers: string[] = [];
  const notes: string[] = [];
  if (!p) return { blockers, notes };
  if (type === "qemu") {
    if (p.localResources.length)
      blockers.push(`Uses host devices that only exist on this node (${p.localResources.join(", ")}). Remove them, or map them in the PVE UI.`);
    const isos = p.localDisks.filter(isLocalIso);
    if (isos.length)
      blockers.push(`A local ISO is inserted (${isos.map((d) => d.drive ?? d.volid).join(", ")}). Eject it first.`);
    if (running && p.mappedNotLive.length)
      blockers.push(`Mapped devices cannot move while the VM runs (${p.mappedNotLive.join(", ")}). Shut it down first.`);
    if (p.localDisks.some((d) => d.vmstate)) notes.push("Has a saved RAM state on local storage; it is copied along.");
  }
  const disks = copiedDisks(p);
  if (disks.length) {
    const live = type === "qemu" && running;
    notes.push(
      `${disks.length} local ${disks.length === 1 ? "disk is" : "disks are"} copied to the target node${live ? " while the VM runs" : ""}.`,
    );
  }
  if (p.dependentHa.length) notes.push(`HA resources move along with it: ${p.dependentHa.join(", ")}.`);
  if (target) {
    const why = p.notAllowed[target];
    const before = blockers.length;
    if (why?.storages.length && !opts.targetStorage)
      blockers.push(`${target} does not have ${why.storages.join(", ")}. Pick a target storage.`);
    for (const h of why?.ha ?? [])
      blockers.push(`HA ${h.cause === "node-affinity" ? "node affinity" : h.cause === "resource-affinity" ? "resource affinity" : "rule"} of ${h.sid} keeps it off ${target}.`);
    // Fail closed: PVE refused this node for a reason not parsed above (or none given).
    // Missing storages are the one reason a target storage resolves.
    const storageResolved = !!why?.storages.length && !!opts.targetStorage && !why.ha.length;
    const refused = !!why || (!!p.allowed && !p.allowed.includes(target));
    if (refused && blockers.length === before && !storageResolved) blockers.push(`PVE does not allow migrating it to ${target}.`);
  }
  return { blockers, notes };
}

export interface MigrateOptions {
  target: string;
  running: boolean;
  /** "" or undefined keeps every disk on a storage of the same name. */
  targetStorage?: string;
  /** Restart migration of a running container: seconds to wait for its shutdown. */
  timeout?: number;
  /** The precheck saw disks that have to be copied (VMs only). */
  localDisks?: boolean;
}

/**
 * The body of `POST nodes/<n>/(qemu|lxc)/<vmid>/migrate`. A running VM migrates live
 * (`online`, plus `with-local-disks` when it has local disks); a running container cannot,
 * so it does a restart migration (shut down, move, start). Stopped guests move offline.
 * The storage map is `targetstorage` for VMs and `target-storage` for containers.
 */
export function migrateParams(type: GuestType, o: MigrateOptions): Record<string, string | number> {
  const body: Record<string, string | number> = { target: o.target };
  if (type === "qemu") {
    if (o.running) {
      body.online = 1;
      if (o.localDisks) body["with-local-disks"] = 1;
    }
    if (o.targetStorage) body.targetstorage = o.targetStorage;
  } else {
    if (o.running) {
      body.restart = 1;
      body.timeout = Math.max(1, Math.round(o.timeout ?? 180));
    }
    if (o.targetStorage) body["target-storage"] = o.targetStorage;
  }
  return body;
}

/** Storages on `node` that can hold this guest's disks (for the target storage picker). */
export function targetStorages(storages: readonly StorageResource[], node: string, type: GuestType): StorageResource[] {
  const want = type === "qemu" ? "images" : "rootdir";
  return storages
    .filter((s) => s.node === node && (s.status === undefined || s.status === "available") && (s.content ?? "").split(",").includes(want))
    .sort((a, b) => a.storage.localeCompare(b.storage));
}

// ---------------------------------------------------------------------------------------
// HA
// ---------------------------------------------------------------------------------------

export interface HaStatus {
  quorate: boolean | undefined;
  master: { node: string; status: string } | undefined;
  lrms: { node: string; status: string }[];
  services: { sid: string; node: string; state: string; requested: string | undefined; crm: string | undefined }[];
  /** PVE 9: armed, standby, disarming or disarmed. */
  fencing: string | undefined;
}

/** "pve1 (active, watchdog active, Fri Jan  1 10:00:00 2027)" -> "active": PVE words the status of
 *  the manager and of each LRM as a sentence about its node, and only the state fits a phone. */
function haWord(node: string, status: unknown): string {
  const s = String(status ?? "");
  return s.startsWith(`${node} (`) ? s.slice(node.length + 2).split(/[,)]/)[0]! : s;
}

/** How an LRM's state reads: working, idle, in trouble, or something to look at. */
export function lrmTone(status: string): "ok" | "off" | "warn" | "err" {
  if (/^active/.test(status)) return "ok";
  if (/idle/.test(status)) return "off";
  return /wait|lost|old timestamp|dead|fence/.test(status) ? "err" : "warn";
}

/** `GET cluster/ha/status/current`. */
export function parseHaStatus(data: unknown): HaStatus {
  const rows = Array.isArray(data) ? data.filter(isRecord) : [];
  const quorum = rows.find((r) => r.type === "quorum");
  const master = rows.find((r) => r.type === "master");
  const fencing = rows.find((r) => r.type === "fencing");
  return {
    quorate: quorum ? flag(quorum.quorate) : undefined,
    master: master ? { node: String(master.node ?? "?"), status: haWord(String(master.node ?? "?"), master.status) } : undefined,
    lrms: rows
      .filter((r) => r.type === "lrm")
      .map((r) => ({ node: String(r.node ?? "?"), status: haWord(String(r.node ?? "?"), r.status) }))
      .sort((a, b) => a.node.localeCompare(b.node, undefined, { numeric: true })),
    services: rows
      .filter((r) => r.type === "service")
      .map((r) => ({
        sid: String(r.sid ?? String(r.id ?? "").replace(/^service:/, "")),
        node: String(r.node ?? ""),
        state: String(r.state ?? r.status ?? ""),
        requested: str(r.request_state),
        crm: str(r.crm_state),
      })),
    fencing: fencing ? str(fencing["armed-state"]) : undefined,
  };
}

export interface HaResource {
  sid: string;
  /** Requested state: started, stopped, ignored, disabled (or enabled on old PVE). */
  state: string;
  group: string | undefined;
  maxRestart: number | undefined;
  maxRelocate: number | undefined;
}

/** `GET cluster/ha/resources`. A missing state means PVE's default, "started". */
export function parseHaResources(data: unknown): HaResource[] {
  return (Array.isArray(data) ? data.filter(isRecord) : []).map((r) => ({
    sid: String(r.sid ?? "?"),
    state: str(r.state) ?? "started",
    group: str(r.group),
    maxRestart: toNum(r.max_restart),
    maxRelocate: toNum(r.max_relocate),
  }));
}

export interface HaRule {
  id: string;
  /** "node-affinity" or "resource-affinity" (PVE 9 rules), or "group" (PVE 8 groups). */
  kind: string;
  resources: string[];
  nodes: string[];
  strict: boolean;
  affinity: string | undefined;
  disabled: boolean;
}

const splitList = (v: unknown): string[] =>
  typeof v === "string" ? v.split(/[,;\s]+/).map((s) => s.trim()).filter(Boolean) : strings(v);

/** `GET cluster/ha/rules` (PVE 9). */
export function parseHaRules(data: unknown): HaRule[] {
  return (Array.isArray(data) ? data.filter(isRecord) : []).map((r) => ({
    id: String(r.rule ?? "?"),
    kind: String(r.type ?? "rule"),
    resources: splitList(r.resources),
    nodes: splitList(r.nodes),
    strict: flag(r.strict),
    affinity: str(r.affinity),
    disabled: flag(r.disable),
  }));
}

/** `GET cluster/ha/groups` (PVE 8; PVE 9 answers 500 "migrated to rules"). Shown as rules. */
export function parseHaGroups(data: unknown): HaRule[] {
  return (Array.isArray(data) ? data.filter(isRecord) : []).map((r) => ({
    id: String(r.group ?? "?"),
    kind: "group",
    resources: [],
    nodes: splitList(r.nodes),
    strict: flag(r.restricted),
    affinity: undefined,
    disabled: false,
  }));
}

const HA_TONE: Record<string, "ok" | "warn" | "err" | "off" | "accent"> = {
  started: "ok",
  stopped: "off",
  ignored: "off",
  disabled: "off",
  migrate: "accent",
  relocate: "accent",
  request_stop: "accent",
  starting: "accent",
  freeze: "warn",
  fence: "err",
  recovery: "err",
  error: "err",
};
/** Status colour of an HA state (started, migrate, fence, error...). */
export const haTone = (state: string): "ok" | "warn" | "err" | "off" | "accent" => HA_TONE[state] ?? "warn";

/** The HA resource id of a guest: `vm:100` or `ct:110`. */
export const haSid = (g: Pick<GuestResource, "type" | "vmid">): string => `${g.type === "qemu" ? "vm" : "ct"}:${g.vmid}`;

/** A guest's link from an HA sid (`vm:100`, `ct:110`, or a bare id). */
export function sidGuest(sid: string): { type: GuestType; vmid: number } | undefined {
  const m = /^(?:(vm|ct):)?(\d+)$/.exec(sid);
  if (!m?.[1]) return undefined;
  return { type: m[1] === "vm" ? "qemu" : "lxc", vmid: Number(m[2]) };
}

/** Rules (or the PVE 8 group) that name this guest. */
export function rulesFor(sid: string, group: string | undefined, rules: readonly HaRule[]): HaRule[] {
  return rules.filter((r) => (r.kind === "group" ? r.id === group : r.resources.includes(sid)));
}

// ---------------------------------------------------------------------------------------
// Ceph
// ---------------------------------------------------------------------------------------

export interface CephStatus {
  health: "HEALTH_OK" | "HEALTH_WARN" | "HEALTH_ERR" | (string & {});
  checks: { name: string; severity: string; message: string }[];
  osds: { total: number; up: number; in: number } | undefined;
  pgs: { total: number; states: { name: string; count: number }[]; clean: number } | undefined;
  usage: { used: number; total: number; avail: number | undefined } | undefined;
  mons: { total: number | undefined; quorum: string[] };
}

/** `GET cluster/ceph/status` (the JSON of `ceph status`). Ceph has moved fields between
 *  releases: `osdmap` is flat since Nautilus and nested (`osdmap.osdmap`) before; `monmap`
 *  lists `mons` on old releases and only counts them (`num_mons`) on new ones. */
export function parseCephStatus(data: unknown): CephStatus {
  const d = isRecord(data) ? data : {};
  const health = isRecord(d.health) ? d.health : {};
  const checksRaw = isRecord(health.checks) ? health.checks : {};
  const checks = Object.entries(checksRaw)
    .filter(([, v]) => isRecord(v))
    .map(([name, v]) => {
      const c = v as Record<string, unknown>;
      const summary = isRecord(c.summary) ? c.summary : {};
      return { name, severity: String(c.severity ?? ""), message: String(summary.message ?? name) };
    })
    .sort((a, b) => (a.severity === b.severity ? 0 : a.severity === "HEALTH_ERR" ? -1 : 1));

  let osdmap = isRecord(d.osdmap) ? d.osdmap : undefined;
  if (osdmap && isRecord(osdmap.osdmap)) osdmap = osdmap.osdmap;
  const total = toNum(osdmap?.num_osds);
  const osds = total === undefined ? undefined : { total, up: toNum(osdmap?.num_up_osds) ?? 0, in: toNum(osdmap?.num_in_osds) ?? 0 };

  const pgmap = isRecord(d.pgmap) ? d.pgmap : undefined;
  const states = (Array.isArray(pgmap?.pgs_by_state) ? pgmap.pgs_by_state : [])
    .filter(isRecord)
    .map((s) => ({ name: String(s.state_name ?? "?"), count: toNum(s.count) ?? 0 }))
    .sort((a, b) => b.count - a.count);
  const pgTotal = toNum(pgmap?.num_pgs);
  const pgs =
    pgTotal === undefined && states.length === 0
      ? undefined
      : {
          total: pgTotal ?? states.reduce((n, s) => n + s.count, 0),
          states,
          clean: states.filter((s) => s.name === "active+clean").reduce((n, s) => n + s.count, 0),
        };
  const used = toNum(pgmap?.bytes_used);
  const capacity = toNum(pgmap?.bytes_total);
  const usage = used !== undefined && capacity ? { used, total: capacity, avail: toNum(pgmap?.bytes_avail) } : undefined;

  const monmap = isRecord(d.monmap) ? d.monmap : {};
  const monTotal = toNum(monmap.num_mons) ?? (Array.isArray(monmap.mons) ? monmap.mons.length : undefined);
  return {
    health: String(health.status ?? health.overall_status ?? "unknown"),
    checks,
    osds,
    pgs,
    usage,
    mons: { total: monTotal, quorum: strings(d.quorum_names) },
  };
}

export interface CephPool {
  name: string;
  size: number | undefined;
  minSize: number | undefined;
  pgs: number | undefined;
  used: number | undefined;
  /** 0..1 */
  percent: number | undefined;
  type: string | undefined;
}

/** `GET nodes/<n>/ceph/pool`; internal pools (`.mgr`, `device_health_metrics`) sort last. */
export function parseCephPools(data: unknown): CephPool[] {
  return (Array.isArray(data) ? data.filter(isRecord) : [])
    .map((p) => ({
      name: String(p.pool_name ?? p.pool ?? "?"),
      size: toNum(p.size),
      minSize: toNum(p.min_size),
      pgs: toNum(p.pg_num),
      used: toNum(p.bytes_used),
      percent: toNum(p.percent_used),
      type: str(p.type),
    }))
    .sort((a, b) => Number(a.name.startsWith(".") || a.name === "device_health_metrics") - Number(b.name.startsWith(".") || b.name === "device_health_metrics") || a.name.localeCompare(b.name));
}

export const cephTone = (health: string): "ok" | "warn" | "err" =>
  health === "HEALTH_OK" ? "ok" : health === "HEALTH_ERR" ? "err" : "warn";

/** Storages that point at Ceph: a reason to ask for its status on a single node too. */
export const hasCephStorage = (resources: readonly ClusterResource[] | undefined): boolean =>
  (resources ?? []).some((r) => r.type === "storage" && ((r as StorageResource).plugintype === "rbd" || (r as StorageResource).plugintype === "cephfs"));
