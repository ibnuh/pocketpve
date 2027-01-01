/** Shapes returned by the PVE API (unwrapped `data`) that the app relies on.
 *  Every numeric field is optional in practice: stopped guests and offline storages
 *  omit or zero them, so render through the helpers in format.ts. */

export type GuestType = "qemu" | "lxc";
export type GuestStatus = "running" | "stopped" | "paused" | "suspended" | "prelaunch" | "unknown";

interface ResourceBase {
  id: string;
  node?: string;
  status?: string;
}

export interface GuestResource extends ResourceBase {
  type: GuestType;
  node: string;
  vmid: number;
  name?: string;
  status?: GuestStatus | (string & {});
  /** Fraction of maxcpu, 0..1 */
  cpu?: number;
  maxcpu?: number;
  mem?: number;
  maxmem?: number;
  disk?: number;
  maxdisk?: number;
  /** Cumulative byte counters since guest start */
  netin?: number;
  netout?: number;
  diskread?: number;
  diskwrite?: number;
  uptime?: number;
  template?: 0 | 1;
  /** Semicolon separated */
  tags?: string;
  lock?: string;
  /** Host memory used by the guest (PVE 9) */
  memhost?: number;
  hastate?: string;
}

export interface StorageResource extends ResourceBase {
  type: "storage";
  node: string;
  storage: string;
  disk?: number;
  maxdisk?: number;
  /** Comma separated content types */
  content?: string;
  plugintype?: string;
  shared?: 0 | 1;
}

export interface NodeResource extends ResourceBase {
  type: "node";
  node: string;
  cpu?: number;
  maxcpu?: number;
  mem?: number;
  maxmem?: number;
  disk?: number;
  maxdisk?: number;
  uptime?: number;
  level?: string;
  "cgroup-mode"?: number;
}

export interface OtherResource extends ResourceBase {
  type: "pool" | "sdn" | "network" | (string & {});
  [key: string]: unknown;
}

export type ClusterResource = GuestResource | StorageResource | NodeResource | OtherResource;

export interface NodeStatus {
  /** Fraction 0..1 */
  cpu?: number;
  /** IO wait fraction 0..1 */
  wait?: number;
  loadavg?: [string, string, string] | string[];
  memory?: { total?: number; used?: number; free?: number; available?: number };
  swap?: { total?: number; used?: number; free?: number };
  rootfs?: { total?: number; used?: number; free?: number; avail?: number };
  cpuinfo?: { model?: string; cores?: number; cpus?: number; sockets?: number; mhz?: string | number };
  uptime?: number;
  pveversion?: string;
  kversion?: string;
  "current-kernel"?: { release?: string; sysname?: string; version?: string; machine?: string };
  "boot-info"?: { mode?: string; secureboot?: 0 | 1 };
}

export interface PveTask {
  upid: string;
  type: string;
  id?: string;
  user?: string;
  node: string;
  starttime?: number;
  endtime?: number;
  /** Absent while running; "OK" or an error text when finished. */
  status?: string;
  pid?: number;
  pstart?: number;
  saved?: string | number;
  /** Set when the task was started with an API token (user is then the token owner). */
  tokenid?: string;
}

export interface TaskStatus {
  upid?: string;
  status: "running" | "stopped";
  exitstatus?: string;
  type?: string;
  id?: string;
  user?: string;
  node?: string;
  starttime?: number;
  pid?: number;
}

export interface TaskLogLine {
  n: number;
  t: string;
}

/** One row of `nodes/{node}/rrddata`. Fields are missing for gaps. */
export interface NodeRrdPoint {
  time: number;
  cpu?: number;
  iowait?: number;
  loadavg?: number;
  memused?: number;
  memtotal?: number;
  swapused?: number;
  swaptotal?: number;
  netin?: number;
  netout?: number;
  rootused?: number;
  roottotal?: number;
  [key: string]: number | undefined;
}

export interface SensorReading {
  chip: string;
  label: string;
  temp: number;
  high?: number;
  crit?: number;
}

/** `GET /api/host/reboot-required` (see docs/app-api.md). */
export interface RebootStatus {
  available: boolean;
  required: boolean;
  source: "ssh" | "api" | null;
  flag: boolean | null;
  packages: string[];
  runningKernel: string | null;
  newestKernel: string | null;
  kernelPending: boolean;
  checkedAt: number;
}

/** A temperature series PocketPVE samples (`GET /api/host/sensors/history`). */
export interface TempSeries {
  key: string;
  group: "cpu" | "drive" | "other";
  label: string;
  high?: number;
  crit?: number;
}

export interface TempHistory {
  available: boolean;
  /** Bucket size in seconds. */
  step: number;
  series: TempSeries[];
  /** `time` plus `<key>` (average) and `<key>:max` (peak); rows without values are gaps. */
  rows: ({ time: number } & Record<string, number | undefined>)[];
  /** Oldest sample (s), or null when none yet. */
  since: number | null;
}

export interface Sensors {
  available: boolean;
  readings: SensorReading[];
  /** Why there are no readings (see GET /api/host/sensors). */
  reason?: "no-ssh" | "not-installed" | "unreachable" | "error";
}

export interface HostFeatures {
  sensors: boolean;
  /** What a node shell gives: a root shell over SSH, or PVE's login prompt. */
  nodeShell?: "ssh" | "pve";
  /** The upgrade terminal (apt-get dist-upgrade over SSH) exists. */
  upgrade?: boolean;
  /** Container package updates can be read and checked (`/api/host/updates`, needs SSH_TARGET). */
  ctUpdates?: boolean;
  /** Wake-on-LAN is configured (`POST /api/hosts/:id/wake`). */
  wol?: boolean;
}

/** One Proxmox host of the server (`me.hosts`). */
export interface HostInfo {
  id: string;
  name: string;
  pve: { url: string; tokenId: string };
  node: string | null;
  protectedVmids: number[];
  features: HostFeatures;
}

/** The app lock of this device (server-enforced; see docs/app-api.md#app-lock). */
export interface LockState {
  /** Minutes in the background or idle before it locks; null when the lock is off. */
  minutes: number | null;
  locked: boolean;
  /** Epoch ms when it locks unless there is activity first. */
  unlockedUntil: number | null;
  /** How long ago a passkey, password or provider check was verified (ms). */
  verifiedAgo?: number;
}

export type SignInMethod = "password" | "password+2fa" | "passkey" | "oidc";

export interface SignedOutMe {
  authenticated: false;
  /** How one can sign in here; absent from older servers (password only). */
  login?: { password: boolean; oidc: { name: string } | null };
}

/** A signed-in session whose app lock is closed: nothing about the hosts until it unlocks. */
export interface LockedMe {
  authenticated: true;
  locked: true;
  lock: LockState;
  unlock: { passkey: boolean; password: boolean; oidc: { name: string } | null };
}

export interface AuthedMe {
  authenticated: true;
  locked?: false;
  pve: { url: string; tokenId: string };
  node: string | null;
  protectedVmids: number[];
  readOnly: boolean;
  features: HostFeatures;
  hosts?: HostInfo[];
  lock?: LockState;
  session?: { method: SignInMethod; user?: string };
}

export type Me = SignedOutMe | LockedMe | AuthedMe;

export function isGuest(r: ClusterResource): r is GuestResource {
  return r.type === "qemu" || r.type === "lxc";
}
export function isStorage(r: ClusterResource): r is StorageResource {
  return r.type === "storage";
}
export function isNode(r: ClusterResource): r is NodeResource {
  return r.type === "node";
}

/** PVE sends some numbers as strings ("1793501047", "5425") or as "N/A". */
export function toNum(v: unknown): number | undefined {
  if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}
