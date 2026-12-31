/**
 * What an agent token may do: scopes, the kinds of action that wait for the owner's approval,
 * the Proxmox paths a token can never reach, and guest limits. Pure functions; the gate
 * (gate.ts) and the passthrough call them, and the unit tests drive them directly.
 *
 * Everything fails closed: an action that is not listed needs the admin scope and approval,
 * a path that is not on the read list needs admin, and a write whose target guests cannot be
 * proven to be inside a token's guest limit is refused.
 */
import { idList, isOutboundRead, paramGuests, pathVolid, truthy, volumeOwners } from "../pvepath.ts";
import type { GuestLimit } from "./tokens.ts";

export const SCOPES = ["read", "operate", "admin"] as const;
export type Scope = (typeof SCOPES)[number];
const RANK: Record<Scope, number> = { read: 0, operate: 1, admin: 2 };
export const scopeAllows = (have: Scope, need: Scope) => RANK[have] >= RANK[need];

/** Kinds of action an owner can make wait for approval, per token. */
export const APPROVAL_KEYS = [
  "start",
  "stop",
  "shutdown",
  "reboot",
  "snapshot",
  "backup",
  "rollback",
  "delete",
  "restore",
  "network",
  "firewall",
  "nodePower",
  "alerts",
  "config",
] as const;
export type ApprovalKey = (typeof APPROVAL_KEYS)[number];

/** Stop, shutdown, reboot, delete, restore, rollback, network, firewall (and anything unlisted) wait; start, snapshots, backups and alert actions do not. */
export const DEFAULT_APPROVAL: Record<ApprovalKey, boolean> = {
  start: false,
  stop: true,
  shutdown: true,
  reboot: true,
  snapshot: false,
  backup: false,
  rollback: true,
  delete: true,
  restore: true,
  network: true,
  firewall: true,
  nodePower: true,
  alerts: false,
  config: true,
};

export interface ActionPolicy {
  scope: Scope;
  key: ApprovalKey;
  /** Further kinds the action also is: it waits when any of them does. */
  also?: ApprovalKey[];
}

/** How Proxmox spells a false parameter. */
const NO = /^(0|false|no|off)$/i;

const op = (key: ApprovalKey): ActionPolicy => ({ scope: "operate", key });
const admin = (key: ApprovalKey, ...also: ApprovalKey[]): ActionPolicy => ({ scope: "admin", key, ...(also.length ? { also } : {}) });

/** By the activity log's action name (describePve, and the alert routes). */
const ACTIONS: Record<string, ActionPolicy> = {
  "guest.start": op("start"),
  "guest.resume": op("start"),
  "guest.shutdown": op("shutdown"),
  "guest.reboot": op("reboot"),
  // A hard stop, suspend or reset is not a clean power action: admin.
  "guest.stop": admin("stop"),
  "guest.suspend": admin("stop"),
  "guest.reset": admin("reboot"),
  "snapshot.create": op("snapshot"),
  "backup.create": op("backup"),
  // A backup that may stop its guest, or remove older backups (agentAction).
  "backup.risky": admin("backup", "delete", "stop"),
  "backup.prune": admin("delete"),
  "alert.ack": op("alerts"),
  "alert.unack": op("alerts"),
  "alert.snooze": op("alerts"),
  "alert.unsnooze": op("alerts"),
  "alert.dismiss": admin("alerts"),
  "snapshot.rollback": admin("rollback"),
  "snapshot.delete": admin("delete"),
  "guest.delete": admin("delete"),
  "volume.delete": admin("delete"),
  "guest.restore": admin("restore"),
  "node.network": admin("network"),
  "node.network-apply": admin("network"),
  "node.network-revert": admin("network"),
  "guest.network": admin("network", "config"),
  // A move can delete its source (`delete=1`); a disk delete write may carry a netN too.
  "guest.move-disk": admin("config", "delete"),
  "guest.delete-disk": admin("delete", "config", "network"),
  "guest.firewall": admin("firewall"),
  "node.firewall": admin("firewall"),
  "cluster.firewall": admin("firewall"),
  "node.reboot": admin("nodePower"),
  "node.shutdown": admin("nodePower"),
  "node.status": admin("nodePower"),
  "node.startall": admin("nodePower"),
  "node.stopall": admin("nodePower"),
  "node.suspendall": admin("nodePower"),
  "node.migrateall": admin("nodePower"),
  "cluster.bulk": admin("nodePower"),
  // To another cluster: it can stop the guest (restart, offline) and delete it here (delete=1).
  "guest.remote-migrate": admin("config", "stop", "delete"),
  // HA stops a guest whose state is set to stopped, and restarts one it relocates.
  "cluster.ha": admin("config", "stop"),
  // The guests of a deleted job get no more backups from it.
  "backup.job-delete": admin("config", "delete"),
  // Wiping a disk, or removing a pool on it.
  "node.disks": admin("config", "delete"),
  // Any other DELETE.
  "pve.delete": admin("config", "delete"),
  "node.wake": admin("nodePower"),
  "wol.send": admin("nodePower"),
};

/** Proxmox's own wait before it gives up on a clean shutdown (or, for a container's reboot, kills it). */
const CLEAN_SHUTDOWN_S = 60;

/**
 * `vzdump` parameters that reach no further than the guests it names and the backup it makes.
 * Anything else (stop, script, dumpdir, tmpdir, mailto, maxfiles, pool, exclude...) makes the
 * backup more than a plain one.
 */
const PLAIN_VZDUMP = new Set([
  "vmid",
  "storage",
  "mode",
  "remove",
  "compress",
  "notes-template",
  "protected",
  "zstd",
  "pigz",
  "bwlimit",
  "ionice",
  "performance",
  "fleecing",
  "lockwait",
  "stopwait",
  "quiet",
  "node",
  "notification-mode",
  "mailnotification",
  "stdexcludes",
]);
/** Switches that change nothing when they are off. */
const PLAIN_WHEN_OFF = new Set(["all", "stop", "stdout"]);

const plainParam = ([k, v]: [string, string]) => PLAIN_VZDUMP.has(k) || (PLAIN_WHEN_OFF.has(k) && !truthy(v)) || (k === "prune-backups" && !v);

/**
 * What an action really is for a token, by its parameters. A backup that is not a plain one
 * (snapshot mode, old backups kept, nothing beyond the named guests) can stop the guest, remove
 * its older backups or reach the rest of the node. A start that also says how to start is a
 * change of the guest. A shutdown or reboot whose parameters end in a kill is the hard action (admin, and its approval). `forceStop` kills when the time is up; so
 * does the reboot of a container and the shutdown of an HA guest, whatever `forceStop` says, so
 * a `timeout` shorter than Proxmox's own is a kill too.
 */
export function agentAction(action: string, params: Record<string, string>): string {
  if (action === "backup.create") {
    const plain = params.mode === "snapshot" && params.remove !== undefined && NO.test(params.remove) && Object.entries(params).every(plainParam);
    return plain ? action : "backup.risky";
  }
  // Proxmox lets a start replace the machine type or the CPU of the configuration, among others.
  if (action === "guest.start") return Object.keys(params).every((k) => k === "timeout") ? action : "guest.change";
  const hard = action === "guest.shutdown" ? "guest.stop" : action === "guest.reboot" ? "guest.reset" : null;
  if (!hard) return action;
  const { timeout } = params;
  const hurried = timeout !== undefined && !(/^\d{1,9}$/.test(timeout) && Number(timeout) >= CLEAN_SHUTDOWN_S);
  return truthy(params.forceStop) || hurried ? hard : action;
}

/** The scope and approval kind of an action; anything unlisted is an admin "config" change. */
export const actionPolicy = (action: string): ActionPolicy => (Object.hasOwn(ACTIONS, action) ? ACTIONS[action]! : admin("config"));

/**
 * Whether a token's policy makes this action wait for the owner. A protected backup always
 * does: retention never removes it. `stop` on a backup aborts the backups running on the node,
 * so it also waits like stopping a task. Parameters can also make any action stop a guest or
 * remove something later.
 */
export const needsApproval = (policy: Record<ApprovalKey, boolean>, action: string, params: Record<string, string> = {}): boolean => {
  const { key, also = [] } = actionPolicy(action);
  const keys = [key, ...also];
  // A container moves with `restart` by being stopped and started again.
  if (action === "guest.migrate" && truthy(params.restart)) keys.push("stop");
  // The stored job is not read, so a write has to say both: in another mode a run stops or
  // suspends the guests, and without remove=0 it prunes by the storage's retention.
  if (action === "backup.job") {
    const unset = (params.delete ?? "").split(/[,;\s]+/);
    if (params.mode !== "snapshot" || unset.includes("mode")) keys.push("stop");
    if (!NO.test(params.remove ?? "") || unset.includes("remove")) keys.push("delete");
  }
  // Retention makes a later run remove old backups.
  if (params["prune-backups"] || params.maxfiles) keys.push("delete");
  if (action.startsWith("backup.")) {
    if (truthy(params.protected)) return true;
    if (truthy(params.stop)) keys.push("config");
  }
  return keys.some((k) => policy[k] !== false);
};

/* ---------------------------------------------------------------- Proxmox paths */

/**
 * Path segments no token reaches, with any method and any scope: consoles and shells
 * (termproxy, vncproxy, spiceproxy, the websockets, vncshell), migration tunnels, the QEMU
 * monitor and sendkey (typing into a console), the guest agent (exec, file-read/-write,
 * passwords), `execute` (a batch of arbitrary calls) and file-restore (reading files out of
 * backups).
 */
const NEVER = new Set([
  "termproxy",
  "vncproxy",
  "spiceproxy",
  "vncwebsocket",
  "vncshell",
  "spiceshell",
  "mtunnel",
  "mtunnelwebsocket",
  "monitor",
  "sendkey",
  "agent",
  "execute",
  "file-restore",
]);

export const NO_SHELL = "Consoles, shells and command execution are never available to agent tokens";

/**
 * Positions in a path that hold a name the owner chose (a node, a storage, a snapshot, a
 * volume...), where a keyword above is just a name. Every other position is an endpoint, so a
 * keyword there is refused: this fails closed on paths not listed here.
 */
function nameSlots(s: readonly string[]): Set<number> {
  const slots = new Set<number>();
  const at = (i: number) => slots.add(i);
  if (s[0] === "nodes") {
    at(1);
    if (s[2] === "qemu" || s[2] === "lxc") {
      at(3); // vmid
      if (s[4] === "snapshot") at(5);
      if (s[4] === "firewall" && (s[5] === "ipset" || s[5] === "aliases" || s[5] === "rules")) at(6);
    } else if (s[2] === "storage") {
      at(3);
      // A volume id (`local:backup/vzdump-...`) may span the rest of the path.
      if (s[4] === "content") for (let i = 5; i < s.length; i++) at(i);
    } else if (s[2] === "network" || s[2] === "services" || s[2] === "tasks") at(3);
  } else if (s[0] === "storage" || s[0] === "pools") at(1);
  else if (s[0] === "cluster" && (s[1] === "backup" || s[1] === "replication")) at(2);
  else if (s[0] === "cluster" && s[1] === "ha" && (s[2] === "resources" || s[2] === "groups" || s[2] === "rules")) at(3);
  return slots;
}

/**
 * Why a token may never call this Proxmox path (any method), or null. A keyword is refused in
 * every endpoint position (`nodes/<n>/termproxy`, `nodes/<n>/qemu/<id>/agent/exec`,
 * `nodes/<n>/storage/<s>/file-restore/...`), but not where it is a name the owner chose (a
 * node called "monitor", a snapshot called "agent").
 */
export function pveForbidden(segments: readonly string[]): string | null {
  const s = segments.map((x) => x.toLowerCase());
  if (s[0] === "access") return "Proxmox users, tokens and permissions are not available to agent tokens";
  const names = nameSlots(s);
  if (s.some((x, i) => NEVER.has(x) && !names.has(i))) return NO_SHELL;
  // A read never waits for approval, so these would let a token probe the owner's network unasked.
  if (isOutboundRead(s)) return "Reads that make the Proxmox node contact another address are not available to agent tokens";
  return null;
}

/**
 * Parameters that make Proxmox run something on the host, refused for every token whatever its
 * scope: a backup job's hook `script`, a guest's `hookscript`, and raw QEMU `args`.
 */
export function hostScriptRefusal(method: string, segments: readonly string[], params: Record<string, string>): string | null {
  if (method.toUpperCase() === "GET") return null;
  const s = segments.map((x) => x.toLowerCase());
  const keys = new Set(Object.keys(params).map((k) => k.toLowerCase()));
  if (s[0] === "cluster" && s[1] === "backup" && s.length <= 3 && keys.has("script")) return "Backup hook scripts are not available to agent tokens";
  if (s[0] === "nodes" && s[2] === "vzdump" && keys.has("script")) return "Backup hook scripts are not available to agent tokens";
  const guestConfig = s[0] === "nodes" && (s[2] === "qemu" || s[2] === "lxc") && (s.length === 3 || (s.length === 5 && s[4] === "config"));
  if (guestConfig && (keys.has("hookscript") || keys.has("args")))
    return "Hook scripts and raw QEMU arguments run on the host and are not available to agent tokens";
  return null;
}

/** GETs a read or operate token may make: status, metrics, tasks and logs, configs, storage, snapshots. */
const READ_PATHS: RegExp[] = [
  /^version$/,
  /^cluster\/(resources|status|tasks|log|nextid|options)$/,
  /^cluster\/ha\/(status\/current|status\/manager_status|resources(\/[^/]+)?|groups|rules)$/,
  /^cluster\/backup(\/[^/]+)?$/,
  /^cluster\/backup-info\/not-backed-up$/,
  /^cluster\/firewall\/macros$/,
  /^nodes(\/[^/]+)?$/,
  /^nodes\/[^/]+\/(status|rrddata|version|time|dns|netstat|syslog|journal|hosts)$/,
  /^nodes\/[^/]+\/tasks(\/[^/]+(\/(log|status))?)?$/,
  /^nodes\/[^/]+\/network(\/[^/]+)?$/,
  /^nodes\/[^/]+\/storage(\/[^/]+(\/(status|rrddata|content(\/.+)?))?)?$/,
  /^nodes\/[^/]+\/disks\/(list|smart|lvm|lvmthin|zfs|directory)$/,
  /^nodes\/[^/]+\/services(\/[^/]+(\/state)?)?$/,
  /^nodes\/[^/]+\/apt\/(update|versions)$/,
  /^nodes\/[^/]+\/vzdump\/defaults$/,
  /^nodes\/[^/]+\/(qemu|lxc)$/,
  /^nodes\/[^/]+\/(qemu|lxc)\/\d+(\/(status(\/current)?|config|pending|rrddata|snapshot(\/[^/]+(\/config)?)?|firewall(\/(rules(\/\d+)?|options|log|refs|aliases|ipset(\/[^/]+)?))?))?$/,
  /^storage(\/[^/]+)?$/,
  /^pools(\/[^/]+)?$/,
];

/** Whether a GET is on the read list (admin tokens may read anything not forbidden). */
export function isReadPath(segments: readonly string[]): boolean {
  const p = segments.map((x) => x.toLowerCase()).join("/");
  return READ_PATHS.some((re) => re.test(p));
}

/* ---------------------------------------------------------------- backups */

/** Parameters an operate token may send with `POST nodes/<node>/vzdump`. */
const OPERATE_VZDUMP = new Set(["vmid", "storage", "mode", "compress", "notes-template", "protected", "remove"]);

/**
 * Extra rules for "back up now", after `hostScriptRefusal` (which refuses a hook `script` from
 * any token). An operate token backs up named guests in snapshot mode only, never removing or
 * pruning old backups. It has to say so: Proxmox prunes by the storage's retention when
 * `remove` is left out, and takes a missing `mode` from the node's vzdump.conf.
 */
export function vzdumpRefusal(params: Record<string, string>, scope: Scope): string | null {
  if (scope === "admin") return null;
  const extra = Object.keys(params).filter((k) => !OPERATE_VZDUMP.has(k));
  if (extra.length) return `An operate token cannot set ${extra.join(", ")} on a backup (admin can)`;
  if (!params.vmid) return "An operate token backs up named guests only (vmid)";
  if (params.mode !== "snapshot") return "An operate token backs up in snapshot mode only (send mode=snapshot)";
  if (params.remove === undefined || !NO.test(params.remove)) return "An operate token cannot remove old backups (send remove=0)";
  return null;
}

/* ---------------------------------------------------------------- guest limits */

/** The guests a request acts on, as far as it can be told. */
export type Targets = { kind: "none" } | { kind: "guests"; vmids: number[] } | { kind: "unknown" };

const ID = /^\d+$/;

/**
 * The guest a Proxmox task id names, or null. Most guest tasks carry the bare vmid; removing or
 * pruning a guest's backups carries `<vmid>@<storage>`; `vm/102@x`, `ct:102` and a job `102-1`
 * are read the same way. Anything else is about the node: a storage, a disk, a service, nothing.
 */
export function taskGuest(id: unknown): number | null {
  const m = typeof id === "string" ? /^(?:(?:vm|ct|qemu|lxc)[/:])?(\d+)(?:$|[@-])/i.exec(id) : null;
  return m && Number(m[1]) >= 100 ? Number(m[1]) : null;
}

/** The guest of a task by its UPID (`UPID:node:pid:pstart:start:type:id:user:`). */
const upidGuest = (upid: string): number | null => taskGuest(upid.split(":")[6]);
const unique = (ids: number[]) => [...new Set(ids)];

/** The guest of an HA service id (`vm:101`, `ct:101`, or the bare id), or null. */
const haGuest = (sid: unknown): number | null => {
  const m = typeof sid === "string" ? /^(?:vm:|ct:)?(\d+)$/i.exec(sid) : null;
  return m ? Number(m[1]) : null;
};

/**
 * The guests a Proxmox request touches. A GET on the read list, outside a guest path, touches
 * none (its listing is filtered instead) unless its query names a `vmid` or `resource`; any other
 * GET is `unknown` (the configuration inside a backup, the volumes of a job), and so is a write
 * that names no guest, or names them in a way that cannot be listed (`all`, `pool`, `exclude`).
 */
export function guestTargets(method: string, segments: readonly string[], params: Record<string, string>): Targets {
  const targets = pathTargets(method, segments, params);
  // A read can name a guest in its query too: `cluster/nextid?vmid=N` answers whether N is
  // taken, and `cluster/ha/rules?resource=vm:N` whether N shares a rule with another guest.
  const { vmid, resource } = params;
  if (method.toUpperCase() !== "GET" || (vmid === undefined && resource === undefined) || targets.kind === "unknown") return targets;
  const named = vmid === undefined ? [] : idList(vmid);
  // One that names no guest becomes NaN, which no limit allows.
  if (resource !== undefined) named.push(haGuest(resource) ?? Number.NaN);
  return { kind: "guests", vmids: unique([...(targets.kind === "guests" ? targets.vmids : []), ...named]) };
}

function pathTargets(method: string, segments: readonly string[], params: Record<string, string>): Targets {
  const s = segments.map((x) => x.toLowerCase());
  const isGet = method.toUpperCase() === "GET";
  if (s[0] === "nodes" && (s[2] === "qemu" || s[2] === "lxc") && segments[3] !== undefined) {
    const id = ID.test(segments[3]) ? Number(segments[3]) : Number.NaN;
    if (!Number.isFinite(id)) return { kind: "unknown" };
    // A write may also name other guests: a disk move's target-vmid, a clone's newid, another
    // guest's disk attached or imported. Every one of them must be inside the limit.
    return { kind: "guests", vmids: isGet ? [id] : unique([id, ...paramGuests(params)]) };
  }
  if (isGet) {
    // A task's log or status names its guest in the UPID.
    if (s[0] === "nodes" && s[2] === "tasks" && segments[3]) {
      const id = upidGuest(segments[3]);
      return id === null ? { kind: "none" } : { kind: "guests", vmids: [id] };
    }
    // A volume of a guest (disk, backup).
    if (s[0] === "nodes" && s[2] === "storage" && s[4] === "content" && segments[5]) {
      const owners = volumeOwners(pathVolid(segments));
      return owners.length ? { kind: "guests", vmids: owners } : { kind: "none" };
    }
    // The state of every guest under HA, in one object that is not worth taking apart.
    if (s[0] === "cluster" && s[1] === "ha" && s[2] === "status" && s[3] === "manager_status") return { kind: "unknown" };
    if (s[0] === "cluster" && s[1] === "ha" && s[2] === "resources" && segments[3]) {
      const id = haGuest(segments[3]);
      return id === null ? { kind: "unknown" } : { kind: "guests", vmids: [id] };
    }
    return isReadPath(segments) ? { kind: "none" } : { kind: "unknown" };
  }
  if (s[0] === "nodes" && (s[2] === "qemu" || s[2] === "lxc") && segments.length === 3)
    // Creating or restoring a guest: its own id, plus any guest whose disk or backup it uses.
    return params.vmid ? { kind: "guests", vmids: unique(paramGuests(params)) } : { kind: "unknown" };
  if (s[0] === "nodes" && s[2] === "vzdump") {
    // `stop` aborts every backup job on the node; `dumpdir` and `tmpdir` write to host paths.
    if (truthy(params.all) || truthy(params.stop) || params.dumpdir || params.tmpdir || params.pool || params.exclude || !params.vmid)
      return { kind: "unknown" };
    return { kind: "guests", vmids: idList(params.vmid) };
  }
  if (s[0] === "nodes" && s[2] === "storage" && s[4] === "content" && segments[5]) {
    const owners = volumeOwners(pathVolid(segments));
    // A copy (`target=vm-103-disk-9`) lands in the guest it is named for.
    return owners.length ? { kind: "guests", vmids: unique([...owners, ...paramGuests(params)]) } : { kind: "unknown" };
  }
  return { kind: "unknown" };
}

/** A guest row (cluster/resources, nodes/<n>/qemu) inside a limit: its id is listed or it has a listed tag. */
export function rowAllowed(limit: GuestLimit, vmid: number, tags: string | undefined): boolean {
  if (limit.vmids.includes(vmid)) return true;
  if (!limit.tags.length || !tags) return false;
  return tags
    .split(/[;,\s]+/)
    .filter(Boolean)
    .some((t) => limit.tags.includes(t.toLowerCase()));
}

/**
 * The guest an alert is about, from the key in its id (`<host>/guest:qemu/106@...`,
 * `backupage:lxc/112@...`, `task:vzdump:106@...`, `task:UPID:...@...`), or null: a storage, a
 * disk, the node, a job. The engine adds `.1`, `.2`... to an id that is already taken.
 */
export function alertGuest(id: unknown): number | null {
  if (typeof id !== "string") return null;
  const m = /^[^/]*\/(?:(?:guest|backupage):(?:qemu|lxc)\/(\d+)|task:(?:(UPID:.*)|[A-Za-z0-9_-]+:(.*)))@[0-9a-z]+(?:\.\d+)?$/.exec(id);
  if (!m) return null;
  const [, vmid, upid, task] = m;
  return upid !== undefined ? upidGuest(upid) : taskGuest(vmid ?? task);
}

/** Whether an alert's key says it is about a guest or a task, whether or not the guest can be told. */
export const guestOrTaskAlert = (id: unknown): boolean => typeof id === "string" && /^[^/]*\/(?:guest|backupage|task):/.test(id);

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Whether one guest (its id, and its Proxmox tags when the caller knows them) is inside a limit. */
export type GuestCheck = (vmid: number, tags?: string) => boolean;

/**
 * Drops guests outside the limit from listings: `cluster/resources`, `nodes/<n>/(qemu|lxc)`,
 * pool members, guests without a backup, HA resources and rules, network counters, storage
 * contents and task lists (a task of another guest). Other answers are returned as they are.
 */
export function filterListing(segments: readonly string[], data: unknown, allowed: GuestCheck): unknown {
  const p = segments.map((x) => x.toLowerCase()).join("/");
  const guestRow = (r: Record<string, unknown>) => {
    const id = typeof r.vmid === "number" ? r.vmid : Number(r.vmid);
    return Number.isFinite(id) && allowed(id, typeof r.tags === "string" ? r.tags : undefined);
  };
  const resourceRow = (r: unknown) => isRecord(r) && (r.type === "qemu" || r.type === "lxc" ? guestRow(r) : true);
  if (/^pools(\/[^/]+)?$/.test(p)) {
    const pool = (r: unknown) => (isRecord(r) && Array.isArray(r.members) ? { ...r, members: r.members.filter(resourceRow) } : r);
    return Array.isArray(data) ? data.map(pool) : pool(data);
  }
  if (!Array.isArray(data)) return data;
  if (p === "cluster/resources") return data.filter(resourceRow);
  if (/^nodes\/[^/]+\/(qemu|lxc|netstat)$/.test(p) || p === "cluster/backup-info/not-backed-up") return data.filter((r) => isRecord(r) && guestRow(r));
  if (p === "cluster/ha/resources" || p === "cluster/ha/status/current")
    return data.filter((r) => {
      const id = isRecord(r) ? haGuest(r.sid) : null;
      return id === null || allowed(id);
    });
  if (p === "cluster/ha/rules")
    return data.flatMap((r) => {
      if (!isRecord(r)) return [];
      const services = typeof r.resources === "string" ? r.resources.split(/[,;\s]+/).filter(Boolean) : [];
      const mine = services.filter((sid) => {
        const id = haGuest(sid);
        return id !== null && allowed(id);
      });
      if (!mine.length) return [];
      if (mine.length === services.length) return [r];
      // The comment is free text and Proxmox's conflict messages name services: either can name
      // the guests just dropped.
      const { comment: _, errors: __, ...rest } = r;
      return [{ ...rest, resources: mine.join(",") }];
    });
  // Volumes of a storage: a guest's disks and backups carry its vmid.
  if (/^nodes\/[^/]+\/storage\/[^/]+\/content$/.test(p))
    return data.filter((r) => isRecord(r) && (r.vmid === undefined || r.vmid === null || r.vmid === "" ? true : guestRow(r)));
  if (p === "cluster/tasks" || /^nodes\/[^/]+\/tasks$/.test(p))
    return data.filter((r) => {
      if (!isRecord(r)) return false;
      const id = taskGuest(r.id);
      return id === null || allowed(id);
    });
  return data;
}
