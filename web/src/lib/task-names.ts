/** Human titles for PVE tasks. Pure (type-only imports) so it can be unit tested and
 *  reused by any screen: `taskTitle(task, guests)`. */
import type { GuestResource, GuestType } from "./pve-types.ts";

/** What the task's `id` field refers to. */
export type TaskTarget = "qemu" | "lxc" | "guest" | "service" | "volume" | "storage" | "disk" | "none";

interface TaskDef {
  /** Verb phrase; the target is appended ("Start" + "CT 104"). */
  label: string;
  target: TaskTarget;
  /** Title when the task has no id (e.g. a backup job over many guests). */
  bare?: string;
}

const vm = (label: string): TaskDef => ({ label, target: "qemu" });
const ct = (label: string): TaskDef => ({ label, target: "lxc" });
const plain = (label: string): TaskDef => ({ label, target: "none" });

const DEFS: Record<string, TaskDef> = {
  // --- virtual machines ---
  qmstart: vm("Start"),
  qmstop: vm("Stop"),
  qmshutdown: vm("Shutdown"),
  qmreboot: vm("Reboot"),
  qmreset: vm("Reset"),
  qmsuspend: vm("Suspend"),
  qmpause: vm("Pause"),
  qmresume: vm("Resume"),
  qmsnapshot: vm("Snapshot"),
  qmrollback: vm("Rollback"),
  qmdelsnapshot: vm("Delete snapshot of"),
  qmcreate: vm("Create"),
  qmdestroy: vm("Destroy"),
  qmclone: vm("Clone"),
  qmmigrate: vm("Migrate"),
  qmigrate: vm("Migrate"),
  qmrestore: vm("Restore"),
  qmconfig: vm("Configure"),
  qmtemplate: vm("Convert to template"),
  qmmove: vm("Move disk of"),
  qmdisk: vm("Change disk of"),
  // --- containers ---
  vzstart: ct("Start"),
  vzstop: ct("Stop"),
  vzshutdown: ct("Shutdown"),
  vzreboot: ct("Reboot"),
  vzsuspend: ct("Suspend"),
  vzresume: ct("Resume"),
  vzsnapshot: ct("Snapshot"),
  vzrollback: ct("Rollback"),
  vzdelsnapshot: ct("Delete snapshot of"),
  vzcreate: ct("Create"),
  vzdestroy: ct("Destroy"),
  vzclone: ct("Clone"),
  vzmigrate: ct("Migrate"),
  vzrestore: ct("Restore"),
  vztemplate: ct("Convert to template"),
  vzmount: ct("Mount"),
  vzumount: ct("Unmount"),
  push_file: ct("Push file to"),
  pull_file: ct("Pull file from"),
  // --- either kind ---
  vzdump: { label: "Backup", target: "guest", bare: "Backup job" },
  vncproxy: { label: "Console", target: "guest", bare: "Console" },
  spiceproxy: { label: "SPICE console", target: "guest", bare: "SPICE console" },
  resize: { label: "Resize disk of", target: "guest", bare: "Resize disk" },
  move_volume: { label: "Move volume of", target: "guest", bare: "Move volume" },
  hamigrate: { label: "HA migrate", target: "guest" },
  hastart: { label: "HA start", target: "guest" },
  hastop: { label: "HA stop", target: "guest" },
  hashutdown: { label: "HA shutdown", target: "guest" },
  // --- node ---
  vncshell: plain("Node shell"),
  spiceshell: plain("Node shell (SPICE)"),
  termproxy: plain("Node shell"),
  startall: plain("Start all guests"),
  stopall: plain("Stop all guests"),
  suspendall: plain("Suspend all guests"),
  migrateall: plain("Migrate all guests"),
  aptupdate: plain("Update package database"),
  "auth-realm-sync": plain("Sync realm"),
  reboot: plain("Reboot node"),
  shutdown: plain("Shut down node"),
  // --- services ---
  srvstart: { label: "Start service", target: "service" },
  srvstop: { label: "Stop service", target: "service" },
  srvrestart: { label: "Restart service", target: "service" },
  srvreload: { label: "Reload service", target: "service" },
  // --- storage content ---
  imgdel: { label: "Erase", target: "volume", bare: "Erase data" },
  unknownimgdel: { label: "Erase", target: "volume", bare: "Erase data" },
  imgcopy: { label: "Copy", target: "volume", bare: "Copy data" },
  download: { label: "Download", target: "volume", bare: "Download" },
  ociregistrypull: { label: "Pull OCI image", target: "volume", bare: "Pull OCI image" },
  upload: { label: "Upload", target: "volume", bare: "Upload" },
  "prune-backups": { label: "Prune backups on", target: "storage", bare: "Prune backups" },
  prune: { label: "Prune backups on", target: "storage", bare: "Prune backups" },
  "garbage-collection": { label: "Garbage collection on", target: "storage", bare: "Garbage collection" },
  // --- disks, ZFS, LVM ---
  zfscreate: { label: "Create ZFS pool", target: "storage" },
  zfsremove: { label: "Remove ZFS pool", target: "storage" },
  lvmcreate: { label: "Create LVM volume group", target: "storage" },
  lvmremove: { label: "Remove LVM volume group", target: "storage" },
  lvmthincreate: { label: "Create LVM thin pool", target: "storage" },
  lvmthinremove: { label: "Remove LVM thin pool", target: "storage" },
  dircreate: { label: "Create directory storage", target: "storage" },
  dirremove: { label: "Remove directory storage", target: "storage" },
  diskinit: { label: "Initialize disk", target: "disk" },
  wipedisk: { label: "Wipe disk", target: "disk" },
};

const KIND: Record<GuestType, string> = { qemu: "VM", lxc: "CT" };

export interface TaskLike {
  type: string;
  id?: string | null | undefined;
}

type GuestLike = Pick<GuestResource, "vmid" | "type" | "name">;

export interface TaskInfo {
  /** Full one-line title: "Start web-01", "Backup CT 104", "Restart service pveproxy". */
  title: string;
  /** Verb phrase alone: "Start". */
  action: string;
  /** Set when `id` is a vmid. */
  vmid?: number;
  /** The guest, when it still exists in the resources poll. */
  guest?: GuestLike;
  /** "CT 104" / "VM 106" / "Guest 104" (kind unknown: the guest is gone). */
  guestLabel?: string;
  /** Route of the guest, when it exists. */
  guestPath?: string;
  /** False when the type is not in the table and the raw type is shown. */
  known: boolean;
}

function parseVmid(id: string | null | undefined): number | undefined {
  if (!id || !/^\d{1,9}$/.test(id)) return undefined;
  const n = Number(id);
  return n > 0 ? n : undefined;
}

/** "storage:backup/vzdump-lxc-104-….tar.zst" -> "vzdump-lxc-104-….tar.zst" */
function volumeName(id: string): string {
  const afterStorage = id.includes(":") ? id.slice(id.indexOf(":") + 1) : id;
  return afterStorage.split("/").pop() || id;
}

/** "qmshutdown" -> "Qmshutdown" is useless; unknown types are shown raw but spaced. */
function fallbackLabel(type: string): string {
  const s = type.replace(/[_-]+/g, " ").trim();
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : "Task";
}

/** Everything a row or header needs to describe a task. `guests` is the shared resources
 *  poll (`useGuests().data`); it may be undefined while loading. */
export function taskInfo(task: TaskLike, guests?: readonly GuestLike[] | null): TaskInfo {
  const type = task.type || "";
  const id = task.id ?? "";
  const def = DEFS[type];
  const action = def?.label ?? fallbackLabel(type);
  const target: TaskTarget = def?.target ?? "none";

  if (target === "qemu" || target === "lxc" || target === "guest") {
    const vmid = parseVmid(id);
    if (vmid === undefined) return { title: def?.bare ?? (id ? `${action} ${id}` : action), action, known: true };
    const guest = guests?.find((g) => g.vmid === vmid && (target === "guest" || g.type === target)) ??
      // The type table says "VM" but the id now belongs to a CT (id reused): still name it.
      guests?.find((g) => g.vmid === vmid);
    const kind = guest ? KIND[guest.type] : target === "guest" ? "Guest" : KIND[target];
    const guestLabel = `${kind} ${vmid}`;
    const name = guest?.name?.trim();
    const info: TaskInfo = { title: `${action} ${name || guestLabel}`, action, vmid, guestLabel, known: true };
    if (guest) {
      info.guest = guest;
      info.guestPath = `/guests/${guest.type}/${guest.vmid}`;
    }
    return info;
  }

  if (!def) return { title: id ? `${action} ${id}` : action, action, known: false };
  // Storage content tasks use "<vmid>@<storage>" as their id (observed: imgdel "9000@local").
  const owned = target === "volume" ? /^(\d{1,9})@(.+)$/.exec(id) : null;
  if (owned) {
    const vmid = Number(owned[1]);
    const guest = guests?.find((g) => g.vmid === vmid);
    const guestLabel = `${guest ? KIND[guest.type] : "Guest"} ${vmid}`;
    const info: TaskInfo = {
      title: `${action} data of ${guest?.name?.trim() || guestLabel} on ${owned[2]}`,
      action,
      vmid,
      guestLabel,
      known: true,
    };
    if (guest) {
      info.guest = guest;
      info.guestPath = `/guests/${guest.type}/${guest.vmid}`;
    }
    return info;
  }
  if (!id || target === "none") return { title: def.bare && !id ? def.bare : action, action, known: true };
  const subject = target === "volume" ? volumeName(id) : id;
  return { title: `${action} ${subject}`, action, known: true };
}

/** One-line human title of a task: "Shutdown web-01", "Backup CT 104", "Restart service
 *  pveproxy". Falls back to the raw type for tasks the table does not know. */
export function taskTitle(task: TaskLike, guests?: readonly GuestLike[] | null): string {
  return taskInfo(task, guests).title;
}

export type TaskOutcome = "running" | "ok" | "warning" | "error";

/** Classify a list `status` / status-endpoint `exitstatus`. Still running: undefined/empty
 *  (cluster/tasks) or the literal "RUNNING" (nodes/{node}/tasks with source=active|all). */
export function taskOutcome(status: string | null | undefined): TaskOutcome {
  if (!status || status === "RUNNING") return "running";
  if (status === "OK") return "ok";
  if (/^WARNINGS/i.test(status)) return "warning";
  return "error";
}

/** Short word for the outcome, shown next to the icon (status is never colour alone). */
export function outcomeLabel(status: string | null | undefined): string {
  switch (taskOutcome(status)) {
    case "running":
      return "Running";
    case "ok":
      return "OK";
    case "warning": {
      const n = /(\d+)/.exec(status ?? "")?.[1];
      return n ? `${n} warning${n === "1" ? "" : "s"}` : "Warnings";
    }
    default:
      return status ?? "Failed";
  }
}

/** PVE shows API-token users as "root@pam!token"; the list gives user + tokenid apart. */
export function taskUser(task: { user?: string | undefined; tokenid?: string | undefined }): string {
  const user = task.user ?? "";
  if (task.tokenid && !user.includes("!")) return `${user}!${task.tokenid}`;
  return user;
}
