/** The demo's simulated world: plain JSON, so it can be stored in IndexedDB as a whole.
 *  All names, addresses and numbers are invented (most come from web/scripts/fixtures*.mjs). */
import type { Alert, AlertSettings } from "../lib/alerts.ts";
import type { LastResult } from "../lib/channels.ts";
import type { ActivityEvent } from "../lib/activity.ts";
import type { GuestType } from "../lib/pve-types.ts";
import type { HostExtras } from "./extras-model.ts";
import type { DemoAgents } from "./routes-agents.ts";

/** Bump when the shape changes: a stored state of another version is replaced by a fresh seed. */
export const SCHEMA = 1;

export interface DemoSnapshot {
  name: string;
  description: string;
  snaptime: number;
  parent?: string;
  vmstate: 0 | 1;
  /** Disk entries it still has from before they were moved. */
  disks?: Record<string, string>;
}

export interface DemoGuest {
  type: GuestType;
  vmid: number;
  node: string;
  status: "running" | "stopped" | "paused";
  /** Epoch ms of the last status change (uptime, and where the metrics start or stop). */
  since: number;
  /** PVE config keys as PVE returns them (name, cores, memory, tags, description, disks...). */
  config: Record<string, string | number>;
  /** Pending changes of a running VM (applied on its next start). `null` = a pending delete. */
  pending: Record<string, string | number | null>;
  snapshots: DemoSnapshot[];
  /** Usage profile: typical CPU fraction and memory fraction while running. */
  load: { cpu: number; mem: number; disk: number; net: number };
  lock?: string;
  hastate?: string;
  /** Containers: the package lists were fetched / the packages updated (epoch ms). */
  listsAt?: number;
  updated?: number;
}

export interface DemoVolume {
  volid: string;
  content: "iso" | "vztmpl" | "backup" | "import";
  size: number;
  ctime: number;
  format?: string;
  vmid?: number;
  subtype?: "qemu" | "lxc";
  notes?: string;
  protected?: 0 | 1;
}

export interface DemoStorage {
  storage: string;
  /** Node it lives on; shared storages are listed once per node by cluster/resources. */
  nodes: string[];
  plugintype: string;
  content: string;
  shared: 0 | 1;
  total: number;
  /** Used bytes apart from guest disks and volumes, at `growthT0`. */
  base: number;
  /** Bytes per day the base grows by (drives the forecast); 0 = steady. */
  growth: number;
  growthT0: number;
  /** Files on it (ISO images, templates, backups). Guest disks are derived from configs. */
  volumes: DemoVolume[];
}

export interface DemoNode {
  node: string;
  ip: string;
  cpuModel: string;
  cpus: number;
  memTotal: number;
  rootTotal: number;
  /** Epoch ms of the last boot. */
  bootedAt: number;
  online: boolean;
  description?: string;
}

export interface DemoTask {
  upid: string;
  node: string;
  type: string;
  id: string;
  user: string;
  /** Epoch ms. */
  start: number;
  /** Planned run time in ms. */
  duration: number;
  /** Set once finished: "OK", "WARNINGS: 1" or an error. */
  status?: string;
  end?: number;
  /** Full log; lines are revealed in step with the progress. */
  log: string[];
  /** What happens to the world when it finishes successfully. */
  effect?: Effect;
  /** Planned exit status (default "OK"). */
  exit?: string;
}

/** Task effects: data, not closures, so a task survives a reload half way. */
export type Effect =
  | { k: "power"; type: GuestType; vmid: number; to: "running" | "stopped" | "paused"; restart?: boolean }
  | { k: "snapshot"; type: GuestType; vmid: number; snap: DemoSnapshot }
  | { k: "delsnapshot"; type: GuestType; vmid: number; name: string }
  | { k: "rollback"; type: GuestType; vmid: number; name: string; start: boolean }
  | { k: "backup"; vmids: number[]; storage: string; notes?: string; protected?: boolean; size: number[] }
  | { k: "volume-delete"; storage: string; volid: string }
  /** The guest was added (locked) when the task started; this unlocks it. */
  | { k: "create"; type: GuestType; vmid: number; start: boolean }
  | { k: "destroy"; type: GuestType; vmid: number }
  | { k: "resize"; type: GuestType; vmid: number; disk: string; size: string }
  | { k: "migrate"; type: GuestType; vmid: number; target: string }
  | { k: "move-disk"; type: GuestType; vmid: number; disk: string; storage: string; deleteOld: boolean }
  | { k: "download"; storage: string; volume: DemoVolume }
  | { k: "node"; node: string; what: string }
  | { k: "ext"; name: string; data: unknown };

export interface DemoHost {
  id: string;
  name: string;
  url: string;
  /** Cluster name; undefined for a standalone node. */
  cluster?: string;
  nodes: DemoNode[];
  guests: DemoGuest[];
  storages: DemoStorage[];
  tasks: DemoTask[];
  protectedVmids: number[];
  /** Asleep (powered off) until woken through Wake-on-LAN. */
  online: boolean;
  wol: boolean;
  /** Epoch ms of the last wake request. */
  wakeAt?: number;
  rebootRequired: boolean;
  /** Next task PID (UPIDs differ). */
  pid: number;
  /** Node-level state owned by the extra routes (network, firewall, services, ...). */
  x: HostExtras;
}

export interface DemoState {
  schema: number;
  createdAt: number;
  hosts: DemoHost[];
  alerts: Alert[];
  alertSettings: AlertSettings;
  /** The outage ping (added later: older stored states have none). */
  ping?: { enabled: boolean; lan: boolean; target: string | null; last: LastResult | null };
  activity: ActivityEvent[];
  nextActivityId: number;
  /** Signed out from Settings: the login screen shows (any password signs in again). */
  signedOut?: boolean;
  /** Agent tokens and approvals (added later: older stored states have none). */
  agents?: DemoAgents;
}
