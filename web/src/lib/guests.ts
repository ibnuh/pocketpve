import { pve, pvePath } from "./api.ts";
import type { GuestResource, GuestType } from "./pve-types.ts";
import { runTask } from "./tasks.ts";

export type Tone = "ok" | "off" | "paused" | "warn" | "err" | "accent";

export const GUEST_KIND: Record<GuestType, { short: string; long: string }> = {
  qemu: { short: "VM", long: "Virtual machine" },
  lxc: { short: "CT", long: "Container" },
};

export function guestName(g: Pick<GuestResource, "name" | "vmid" | "type">): string {
  return g.name?.trim() || `${GUEST_KIND[g.type].short} ${g.vmid}`;
}

export function guestPath(g: Pick<GuestResource, "type" | "vmid">): string {
  return `/guests/${g.type}/${g.vmid}`;
}

export function isRunning(g: Pick<GuestResource, "status">): boolean {
  return g.status === "running";
}

export function statusTone(status: string | undefined): Tone {
  switch (status) {
    case "running":
    case "online":
    case "available":
      return "ok";
    case "paused":
    case "suspended":
    case "prelaunch":
      return "paused";
    case "stopped":
    case "offline":
      return "off";
    default:
      return "warn";
  }
}

export function parseTags(tags: string | undefined): string[] {
  if (!tags) return [];
  return tags
    .split(/[;,\s]+/)
    .filter(Boolean);
}

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(\/\d{1,2})?$/;
/** Tags on this host often carry the guest IP: those render in monospace. */
export function isIpTag(tag: string): boolean {
  const m = IPV4.exec(tag);
  if (m) return m.slice(1, 5).every((p) => Number(p) <= 255);
  return tag.includes(":") && /^[0-9a-f:]+(\/\d{1,3})?$/i.test(tag) && tag.length > 3;
}

/** The address to show first: one on a local network before a VPN's or a public one. */
function addressRank(ip: string): number {
  if (/^192\.168\./.test(ip)) return 0;
  if (/^(10|172\.(1[6-9]|2\d|3[01]))\./.test(ip)) return 1;
  // 100.64.0.0/10: Tailscale and the like.
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip)) return 3;
  return ip.includes(":") ? 4 : 2;
}

/** The addresses among a guest's tags, the most useful first. */
export function ipTags(tags: string | undefined): string[] {
  return parseTags(tags)
    .filter(isIpTag)
    .sort((a, b) => addressRank(a) - addressRank(b));
}

export type PowerAction = "start" | "shutdown" | "reboot" | "stop";

export interface PowerActionDef {
  action: PowerAction;
  label: string;
  /** What the confirm sheet says will happen. Absent = no confirmation needed. */
  confirm?: string;
  destructive: boolean;
  /** Available in this guest state? */
  when: (g: GuestResource) => boolean;
}

export const POWER_ACTIONS: PowerActionDef[] = [
  { action: "start", label: "Start", destructive: false, when: (g) => !isRunning(g) },
  {
    action: "shutdown",
    label: "Shutdown",
    destructive: false,
    confirm: "The guest OS is asked to power off cleanly. Services on it stop until you start it again.",
    when: isRunning,
  },
  {
    action: "reboot",
    label: "Reboot",
    destructive: true,
    confirm: "The guest is shut down cleanly and started again. Services on it are unavailable meanwhile.",
    when: isRunning,
  },
  {
    action: "stop",
    label: "Stop",
    destructive: true,
    confirm: "This is like pulling the power cord: the guest is killed immediately and unsaved data may be lost.",
    when: isRunning,
  },
];

const QEMU_ACTION_LABEL = { reset: "Reset", suspend: "Pause", resume: "Resume" } as const;

/** Fire a power action and follow its task in the pill. */
export function runPowerAction(g: GuestResource, action: PowerAction | keyof typeof QEMU_ACTION_LABEL): Promise<string | undefined> {
  const label = POWER_ACTIONS.find((a) => a.action === action)?.label ?? QEMU_ACTION_LABEL[action as keyof typeof QEMU_ACTION_LABEL];
  return runTask(`${label} ${guestName(g)}`, () =>
    pve.post<string>(pvePath("nodes", g.node, g.type, g.vmid, "status", action)),
  );
}
