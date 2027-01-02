// Pure helpers for the PVE passthrough: path validation, body encoding and the write guard.
// (backupJobRefusal and haRuleRefusal, at the end, are the ones that read from Proxmox.)
import type { Pve } from "./pve.ts";

/** Characters PVE uses in path segments: ids, UPIDs (`:`, `@`, `!`), storage and volume names. */
const SEGMENT = /^[A-Za-z0-9._:@!+=,~-]+$/;
/** Volume names after `nodes/<n>/storage/<s>/content/` are file names a user may have copied onto
 *  the storage by hand ("Debian (1).iso"): anything but control characters, `/` and `\`. */
const VOLUME_SEGMENT = /^[^\u0000-\u001f\u007f/\\]+$/;
const isVolumeSegment = (segments: string[], i: number) =>
  i >= 5 && segments[0] === "nodes" && segments[2] === "storage" && segments[4] === "content";

/**
 * Splits the raw (still percent-encoded) path after `/api/pve/` into decoded segments.
 * Each segment is decoded exactly once and must then be plain: that rules out `..`,
 * encoded slashes, double encoding and anything that could re-root the upstream URL.
 */
export function parsePvePath(raw: string): string[] | null {
  if (!raw || raw.length > 1024) return null;
  const segments: string[] = [];
  for (const part of raw.split("/")) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(part);
    } catch {
      return null;
    }
    if (decoded === "." || decoded === "..") return null;
    if (!SEGMENT.test(decoded) && !(isVolumeSegment(segments, segments.length) && VOLUME_SEGMENT.test(decoded)))
      return null;
    segments.push(decoded);
  }
  return segments;
}

export const encodePvePath = (segments: string[]) => segments.map(encodeURIComponent).join("/");

/** JSON object to x-www-form-urlencoded the way PVE expects it. */
export function toForm(body: unknown): string {
  if (body === null || body === undefined) return "";
  if (typeof body !== "object" || Array.isArray(body)) throw new TypeError("request body must be a JSON object");
  const form = new URLSearchParams();
  for (const [key, value] of Object.entries(body)) {
    if (value === null || value === undefined) continue;
    if (typeof value === "boolean") form.append(key, value ? "1" : "0");
    else if (typeof value === "string" || typeof value === "number") form.append(key, String(value));
    else if (Array.isArray(value) && value.every((v) => typeof v === "string" || typeof v === "number"))
      form.append(key, value.join(","));
    else throw new TypeError(`unsupported value for "${key}"`);
  }
  return form.toString();
}

/** A query string in one spelling: every parameter as `name=value`, with anything special encoded. */
export const canonicalQuery = (raw: string): string => new URLSearchParams(raw).toString();

/**
 * The parameters PVE will see: the form body and the query string together. PVE reads both and
 * lets the query string win, and it joins a repeated name into one multi-value: either way the
 * guards could look at a different value than the one PVE uses. So a name may appear once, in
 * one of the two places, and a value may not hold a NUL (PVE's multi-value separator). Returns
 * the parameters, or the refusal message.
 */
export function mergeParams(form: string, query: string): Record<string, string> | string {
  const params: Record<string, string> = Object.create(null);
  for (const source of [form, query])
    for (const [k, v] of new URLSearchParams(source)) {
      const name = JSON.stringify(k.slice(0, 64));
      if (Object.hasOwn(params, k)) return `Parameter ${name} is sent more than once (body and query string, or twice)`;
      if (k.includes("\0") || v.includes("\0")) return `Parameter ${name} contains a NUL character`;
      params[k] = v;
    }
  return params;
}

/**
 * Reads that make the node itself connect to an address named in the request: URL metadata for
 * a download, OCI registry tags, NFS/CIFS/PBS/iSCSI/GlusterFS scans and ACME directories. They
 * change nothing, but they let a session probe the network around the Proxmox host, so
 * READ_ONLY refuses them along with the writes that use them.
 */
const NETWORK_SCANS = new Set(["nfs", "cifs", "pbs", "iscsi", "glusterfs"]);
export function isOutboundRead(segments: string[]): boolean {
  const s = segments.map((x) => x.toLowerCase());
  if (s[0] === "nodes" && s.length === 3 && (s[2] === "query-url-metadata" || s[2] === "query-oci-repo-tags")) return true;
  if (s[0] === "nodes" && s.length === 4 && s[2] === "scan" && NETWORK_SCANS.has(s[3]!)) return true;
  return s[0] === "cluster" && s[1] === "acme" && s.length === 3 && (s[2] === "meta" || s[2] === "tos");
}

export interface GuardInput {
  method: string;
  segments: string[];
  /** The request parameters (body and query string merged, values as PVE receives them). */
  body?: unknown;
  readOnly: boolean;
  protectedVmids: readonly number[];
  /** `ALLOW_ACCESS_WRITES=1`: let writes under `access/` (users, tokens, ACLs, realms) through. */
  allowAccessWrites?: boolean;
}

/** Guest sub-paths that stay allowed on a protected guest (POST only). */
const PROTECTED_ALLOWED = new Set(["snapshot", "termproxy", "vncproxy"]);
/** Bulk actions that take guests down; `vms` (comma list) limits them, absent means all. */
const BULK_DOWN = new Set(["stopall", "suspendall", "migrateall", "shutdown", "suspend", "migrate"]);
/**
 * Guest config keys whose value is a volume (`scsi0`, `mp1`, `rootfs`, `unused2`, ...), and
 * `cdrom`, which PVE takes as another name for `ide2` (a disk too, with `media=disk`).
 */
export const DISK_KEY = /^(?:cdrom|(?:ide|sata|scsi|virtio|efidisk|tpmstate|unused|mp|rootfs)\d*)$/;
/** Parameters that name a guest on routes outside `nodes/<node>/(qemu|lxc)/<vmid>`. */
const GUEST_PARAMS = ["vmid", "newid", "target-vmid"];

const params = (body: unknown): Record<string, unknown> =>
  body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};

const present = (v: unknown) => v !== undefined && v !== null && v !== "";
export const truthy = (v: unknown) => present(v) && !/^(0|false|no|off)$/i.test(String(v).trim());

/** A guest id from a path or a parameter, or null when it is not one. */
export function parseVmid(value: unknown): number | null {
  const s = typeof value === "number" ? String(value) : typeof value === "string" ? value : "";
  return /^[1-9]\d{2,8}$/.test(s) ? Number(s) : null;
}

/** A comma/space separated id list; anything that is not plain digits becomes NaN (fails closed). */
export function idList(value: unknown): number[] {
  const list = Array.isArray(value) ? value.map(String) : String(value).split(/[,;\s]+/);
  return list.filter((v) => v !== "").map((v) => (/^\d+$/.test(v) ? Number(v) : Number.NaN));
}

/**
 * Guests a volume id belongs to: disks (`vm-103-disk-0`, `base-`, `subvol-`, `basevol-`),
 * directory layouts (`local:103/...`, also without the storage), vzdump archives and PBS snapshots (`backup/vm/103/...`).
 */
export function volumeOwners(volid: string): number[] {
  const owners: number[] = [];
  const patterns = [
    /(?:^|[/:])(?:vm|base|subvol|basevol)-(\d+)-/g,
    /(?:^|[/:])vzdump-(?:qemu|lxc|openvz)-(\d+)-/g,
    /^(?:[^:/]+:)?(\d+)\//g,
    /(?:^|[/:])backup\/(?:vm|ct)\/(\d+)(?:\/|$)/g,
  ];
  for (const re of patterns) for (const m of volid.matchAll(re)) owners.push(Number(m[1]));
  return owners;
}

/**
 * The volume id of a `nodes/<n>/storage/<s>/content/<volume>` path. PVE takes the name without
 * its storage too (`content/103/custom.raw` is `local:103/custom.raw`).
 */
export function pathVolid(segments: readonly string[]): string {
  const volume = segments.slice(5).join("/");
  return volume.includes(":") ? volume : `${segments[3] ?? ""}:${volume}`;
}

/**
 * Whether a vzdump run or backup job selects a protected guest. `null` when the request does
 * not touch the selection at all (a backup job edit that only changes, say, the schedule).
 */
function backupSelectsProtected(p: Record<string, unknown>, protectedVmids: readonly number[], needsSelection: boolean): boolean | null {
  const bad = (id: number) => !Number.isFinite(id) || protectedVmids.includes(id);
  if (truthy(p.all)) {
    // "all" covers every guest that is not excluded, so each protected one must be excluded.
    const excluded = new Set(present(p.exclude) ? idList(p.exclude) : []);
    return !protectedVmids.every((id) => excluded.has(id));
  }
  if (present(p.pool)) return true; // pool members are not known here
  if (present(p.vmid)) return idList(p.vmid).some(bad);
  // A job edit that changes the exclude list or deletes settings (`delete=exclude,mode`) may
  // pull a protected guest into an existing all-guests job or reset its mode: not knowable here.
  if (present(p.exclude) || present(p.delete)) return true;
  return needsSelection ? true : null;
}

/**
 * Guests whose volumes the disk keys of a guest config write (`scsi0`, `rootfs`, `mp1`) name.
 * Every comma field is read, not only the first: `import-from=`, `file=` and `volume=` name a
 * volume too (`scsi0=local-lvm:0,import-from=local-lvm:vm-103-disk-0`).
 */
export function diskVolumeOwners(p: Record<string, unknown>): number[] {
  const owners: number[] = [];
  for (const [key, value] of Object.entries(p)) {
    if (!DISK_KEY.test(key)) continue;
    for (const field of String(value).split(",")) {
      const eq = field.indexOf("=");
      owners.push(...volumeOwners(eq === -1 ? field : field.slice(eq + 1)));
    }
  }
  return owners;
}

/**
 * Every guest a write's parameters name besides the one in its path: `vmid`, `newid`,
 * `target-vmid` (ids that are not plain digits come back as NaN, so callers fail closed), the
 * owners of every volume in a disk key, and the owners of a restore's backup and a volume
 * copy's `target`. Used by the agent-token guest limit (agents/policy.ts guestTargets).
 * guardDecision (PROTECTED_VMIDS) reads the same disk fields through diskVolumeOwners; a
 * differential test (agents/policy.invariant.test.ts, A1) keeps the two in agreement.
 */
export function paramGuests(body: unknown): number[] {
  const p = params(body);
  const ids: number[] = [];
  for (const key of GUEST_PARAMS) if (present(p[key])) ids.push(...idList(p[key]));
  ids.push(...diskVolumeOwners(p));
  // A restore names its backup in `archive` (qemu) or `ostemplate` (lxc, restore=1).
  for (const key of ["archive", "ostemplate", "target"]) if (present(p[key])) ids.push(...volumeOwners(String(p[key])));
  return ids;
}

/**
 * Guest agent commands that only report something and take no input. An allowlist, so that a
 * command not named here (also one a later Proxmox adds) is refused.
 */
const AGENT_REPORTS = new Set([
  "ping", "info", "get-fsinfo", "get-host-name", "get-memory-block-info", "get-memory-blocks", "get-osinfo",
  "get-time", "get-timezone", "get-users", "get-vcpus", "network-get-interfaces",
]);

/** Whether a request (lower-case segments) reaches into a VM: the raw QEMU monitor, or the guest agent. */
function reachesIntoGuest(method: string, s: readonly string[], body: unknown): boolean {
  if (s[0] !== "nodes" || s[2] !== "qemu") return false;
  if (s[4] === "monitor") return true;
  if (s[4] !== "agent") return false;
  // `POST .../agent` names the command in a parameter; a GET there only lists the commands.
  if (s.length === 5) return method !== "GET" && !AGENT_REPORTS.has(String(params(body).command ?? ""));
  return s.length !== 6 || !AGENT_REPORTS.has(s[5]!);
}

const HA_RULE_REFUSAL = "HA rules for a protected guest are not allowed (PROTECTED_VMIDS)";

/** Whether a rule's `resources` names a protected guest, or something that is not a guest id. */
function haRuleHolds(resources: unknown, protectedVmids: readonly number[]): boolean {
  return String(resources)
    .split(/[,;\s]+/)
    .filter(Boolean)
    .map((r) => /^(?:vm:|ct:)?(\d+)$/.exec(r)?.[1])
    .some((id) => id === undefined || protectedVmids.includes(Number(id)));
}

/** Returns the refusal message, or null when the request may go to PVE. */
export function guardDecision(input: GuardInput): string | null {
  const method = input.method.toUpperCase();
  const s = input.segments.map((x) => x.toLowerCase());
  // Commands and files as root inside a VM, with no guest login. Judged before the method and the
  // settings: `file-read` is a GET, and no setting turns this off.
  if (reachesIntoGuest(method, s, input.body)) return "Guest agent commands are not available through PocketPVE";

  if (method === "GET") return null;
  if (input.readOnly) return "PocketPVE is in read-only mode";

  // A stolen session must not be able to mint lasting credentials (users, API tokens, ACLs,
  // passwords, TFA, realms) or log in to PVE as someone else.
  if (s[0] === "access" && !input.allowAccessWrites)
    return "Changing Proxmox users, tokens and permissions is disabled in PocketPVE (ALLOW_ACCESS_WRITES)";
  // `execute` runs a list of arbitrary API calls on the node, which would walk straight past every guard.
  if (s[0] === "nodes" && s.length === 3 && s[2] === "execute") return "nodes/<node>/execute is not available through PocketPVE";

  if (input.protectedVmids.length === 0) return null;
  const isProtected = (id: number) => input.protectedVmids.includes(id);
  const bad = (id: number) => !Number.isFinite(id) || isProtected(id);
  const p = params(input.body);

  if (s[0] === "nodes" && (s[2] === "qemu" || s[2] === "lxc") && s[3] !== undefined) {
    // Compare numerically ("0103" is 103) and treat anything that is not plain digits as protected.
    const vmid = /^\d+$/.test(s[3]) ? Number(s[3]) : Number.NaN;
    // A clone only reads its source, so a protected guest may be cloned; the new id is
    // checked below like any other target.
    const clone = method === "POST" && s.length === 5 && s[4] === "clone";
    if (bad(vmid)) {
      const allowed = method === "POST" && s.length === 5 && (PROTECTED_ALLOWED.has(s[4]!) || clone);
      if (!allowed) return `Guest ${s[3]} is protected (PROTECTED_VMIDS)`;
    }
    // The clone's new id must be given and must not name a protected guest (fail closed).
    if (clone && (!present(p.newid) || idList(p.newid).some(bad) || idList(p.newid).length !== 1))
      return "That would overwrite a protected guest (PROTECTED_VMIDS)";
    // Moving a disk to another guest changes that guest's configuration.
    if (present(p["target-vmid"]) && idList(p["target-vmid"]).some(bad))
      return "That would change a protected guest (PROTECTED_VMIDS)";
    // Attaching a protected guest's disk to another guest.
    if (diskVolumeOwners(p).some(isProtected)) return "That disk belongs to a protected guest (PROTECTED_VMIDS)";
    return null;
  }

  // Creating a guest with a protected id (restore with force=1) overwrites it, and a new
  // guest must not be handed a protected guest's disk (`scsi0=local-lvm:vm-103-disk-0`).
  if (s[0] === "nodes" && s.length === 3 && (s[2] === "qemu" || s[2] === "lxc") && method === "POST") {
    if (!present(p.vmid) || idList(p.vmid).some(bad)) return "That would overwrite a protected guest (PROTECTED_VMIDS)";
    if (diskVolumeOwners(p).some(isProtected)) return "That disk belongs to a protected guest (PROTECTED_VMIDS)";
    return null;
  }

  const bulk =
    (s[0] === "nodes" && s.length === 3 && BULK_DOWN.has(s[2]!)) ||
    (s[0] === "cluster" && s[1] === "bulk-action" && s[2] === "guest" && s.length === 4 && BULK_DOWN.has(s[3]!));
  if (bulk) {
    // A list that names no guest (`,`) is refused too: it must not reach Proxmox as "all".
    const vms = params(input.body).vms;
    const targets = present(vms) ? idList(vms) : null;
    if (targets === null || targets.length === 0 || targets.some(bad)) return "This bulk action would include a protected guest (PROTECTED_VMIDS)";
    return null;
  }

  // Backups: a protected guest may be backed up, but only in snapshot mode (stop and suspend
  // take it down), and neither a one-off run nor a job may prune (remove=0): pruning, by the
  // job's retention or the storage's, would delete the guest's older backups.
  const vzdump = s[0] === "nodes" && s.length === 3 && s[2] === "vzdump";
  const backupJob = s[0] === "cluster" && s[1] === "backup" && (s.length === 2 || s.length === 3) && method !== "DELETE";
  if (vzdump || backupJob) {
    const selects = backupSelectsProtected(p, input.protectedVmids, vzdump || method === "POST");
    const changesMode = present(p.mode) || present(p["prune-backups"]) || present(p.remove);
    if (selects === true || (selects === null && changesMode)) {
      if (String(p.mode ?? "") !== "snapshot")
        return "A backup that includes a protected guest must use mode=snapshot (PROTECTED_VMIDS)";
      if (present(p["prune-backups"]))
        return "A backup that includes a protected guest cannot override the retention (PROTECTED_VMIDS)";
      // Runs and jobs prune by default (remove=1); they must opt out so the guest's old backups stay.
      if (!present(p.remove) || truthy(p.remove))
        return "A backup that includes a protected guest must not prune old backups (send remove=0) (PROTECTED_VMIDS)";
      // `delete=remove` (or mode) would bring the default back after the check.
      if (present(p.delete) && String(p.delete).split(/[,;\s]+/).some((k) => ["mode", "remove"].includes(k.trim().toLowerCase())))
        return "A backup that includes a protected guest must keep mode=snapshot and remove=0 (PROTECTED_VMIDS)";
    }
    return null;
  }

  // Volumes: never delete or unprotect a protected guest's disks or backups.
  if (s[0] === "nodes" && s[2] === "storage" && s[4] === "content" && s.length >= 6) {
    const volid = pathVolid(input.segments);
    if (volumeOwners(volid).some(isProtected)) {
      if (method === "DELETE") return "This volume belongs to a protected guest (PROTECTED_VMIDS)";
      if (method === "PUT" && present(p.protected) && !truthy(p.protected))
        return "This volume belongs to a protected guest and stays protected (PROTECTED_VMIDS)";
    }
    // A copy named for a protected guest (`target=vm-103-disk-9`) shows up in its configuration.
    if (method === "POST" && present(p.target) && volumeOwners(String(p.target)).some(isProtected))
      return "That would add a volume to a protected guest (PROTECTED_VMIDS)";
  }
  if (s[0] === "nodes" && s[2] === "storage" && s[4] === "prunebackups" && s.length === 5 && method === "DELETE") {
    if (!present(p.vmid) || idList(p.vmid).some(bad)) return "Pruning would include a protected guest's backups (PROTECTED_VMIDS)";
    return null;
  }

  // HA can stop, migrate or remove a guest on its own.
  if (s[0] === "cluster" && s[1] === "ha" && s[2] === "resources") {
    const sid = s.length >= 4 ? s[3] : String(p.sid ?? "");
    const m = /^(?:vm:|ct:)?(\d+)$/.exec(sid ?? "");
    if (!(s.length === 3 && method !== "POST") && (!m || isProtected(Number(m[1]))))
      return "HA changes to a protected guest are not allowed (PROTECTED_VMIDS)";
    return null;
  }

  // HA rules (PVE 9) place and move the guests they list in `resources` ("vm:103,ct:104").
  if (s[0] === "cluster" && s[1] === "ha" && s[2] === "rules" && present(p.resources))
    return haRuleHolds(p.resources, input.protectedVmids) ? HA_RULE_REFUSAL : null;

  // Storage replication jobs (`<vmid>-<n>`) snapshot the guest's disks and copy them away.
  const replication =
    (s[0] === "cluster" && s[1] === "replication" && s.length <= 3) || (s[0] === "nodes" && s[2] === "replication" && s.length >= 4);
  if (replication) {
    const id = s[0] === "cluster" ? (s.length === 3 ? s[2] : String(p.id ?? "")) : s[3];
    const m = /^(\d+)-\d+$/.exec(id ?? "");
    if (!m || isProtected(Number(m[1]))) return "Replication of a protected guest is not changed here (PROTECTED_VMIDS)";
    return null;
  }

  // A pool's `vms` decides which guests the pool's backup jobs and permissions reach.
  for (const key of s[0] === "pools" ? [...GUEST_PARAMS, "vms"] : GUEST_PARAMS)
    if (present(p[key]) && idList(p[key]).some(bad)) return "That would change a protected guest (PROTECTED_VMIDS)";
  return null;
}

/**
 * A backup job edit that leaves the guests, mode and retention alone (enabled, schedule...)
 * says nothing about what the stored job does, and may run one that stops or prunes a protected
 * guest. So the job is read, and the result of the edit judged.
 */
export async function backupJobRefusal(
  pve: Pick<Pve, "request">,
  protectedVmids: readonly number[],
  method: string,
  segments: readonly string[],
  changes: Readonly<Record<string, string>>,
): Promise<string | null> {
  const s = segments.map((x) => x.toLowerCase());
  if (!protectedVmids.length || method.toUpperCase() !== "PUT" || s.length !== 3 || s[0] !== "cluster" || s[1] !== "backup") return null;
  // An edit that names guests, mode or retention is judged by guardDecision.
  if (backupSelectsProtected(changes, protectedVmids, false) !== null) return null;
  if (present(changes.mode) || present(changes["prune-backups"]) || present(changes.remove)) return null;
  let job: unknown;
  try {
    job = (await pve.request("GET", `cluster/backup/${encodeURIComponent(segments[2]!)}`)).data;
  } catch {
    job = undefined;
  }
  if (!job || typeof job !== "object" || Array.isArray(job)) return "PocketPVE could not read that backup job, so it does not change it (PROTECTED_VMIDS)";
  const after: Record<string, unknown> = { ...job, ...changes };
  // A job that ends up disabled does not run.
  if (present(after.enabled) && !truthy(after.enabled)) return null;
  if (!backupSelectsProtected(after, protectedVmids, true)) return null;
  if (after.mode === "snapshot" && present(after.remove) && !truthy(after.remove)) return null;
  return "That backup job may stop a protected guest or prune its backups: it needs mode=snapshot and remove=0 (PROTECTED_VMIDS)";
}

/**
 * Changing the nodes, strictness, affinity or `disable` of an HA rule, or deleting it, can move
 * the guests it holds, and the request need not name them. So the stored rule is read: the
 * guests sent are judged by guardDecision, the ones already in it here.
 */
export async function haRuleRefusal(
  pve: Pick<Pve, "request">,
  protectedVmids: readonly number[],
  method: string,
  segments: readonly string[],
): Promise<string | null> {
  if (!protectedVmids.length || !["PUT", "DELETE"].includes(method.toUpperCase())) return null;
  if (segments.length !== 4 || segments.slice(0, 3).join("/").toLowerCase() !== "cluster/ha/rules") return null;
  let rule: unknown;
  try {
    rule = (await pve.request("GET", `cluster/ha/rules/${encodeURIComponent(segments[3]!)}`)).data;
  } catch {
    rule = undefined;
  }
  const resources = (rule as { resources?: unknown } | null | undefined)?.resources;
  if (typeof resources !== "string") return "PocketPVE could not read that HA rule, so it does not change it (PROTECTED_VMIDS)";
  return haRuleHolds(resources, protectedVmids) ? HA_RULE_REFUSAL : null;
}
