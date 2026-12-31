/** Network edits: the management-interface lock, staged interface writes, and applying
 *  the pending configuration with a watch on whether the host comes back. */
import { useMemo } from "react";
import { ApiError, errorMessage, pve, pvePath, type Params } from "./api.ts";
import { getHostId } from "./host.ts";
import { pageVisible } from "./page-visible.ts";
import { useClusterStatus, type ClusterStatusItem, type NetIface } from "./node-queries.ts";
import { queryClient, useSession } from "./queries.ts";
import { createStore, useStore } from "./store.ts";
import { isUpid, trackTask } from "./tasks.ts";
import type { TaskStatus } from "./pve-types.ts";

// ---------------------------------------------------------------------------------------
// Which interface carries the management IP (the server enforces the same rule)
// ---------------------------------------------------------------------------------------

export interface NetLocks {
  /** The node's own addresses. */
  ips: string[];
  /** Interfaces holding one of them. */
  mgmt: string[];
  /** `mgmt` plus the devices below them (bridge ports, bond members, VLAN parents). */
  locked: Set<string>;
}

/** Canonical IP (prefix dropped), or undefined. Good enough for comparing PVE's own strings. */
export function canonicalIp(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const ip = value.trim().replace(/\/\d+$/, "").replace(/%.*$/, "");
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return ip.split(".").map((p) => String(Number(p))).join(".");
  if (ip.includes(":")) {
    try {
      return new URL(`http://[${ip}]/`).hostname.slice(1, -1);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

const words = (v: unknown): string[] => (typeof v === "string" ? v.split(/[\s,;]+/).filter(Boolean) : []);

function lowerDevices(i: NetIface): string[] {
  const out = [...words(i.bridge_ports), ...words(i.slaves), ...words(i.ovs_ports), ...words(i.ovs_bonds), ...words(i.ovs_bridge)];
  if (i["vlan-raw-device"]) out.push(i["vlan-raw-device"]);
  const dot = /^(.+)\.\d+$/.exec(i.iface);
  if (dot?.[1]) out.push(dot[1]);
  return out;
}

export function computeLocks(ifaces: NetIface[], ips: string[]): NetLocks {
  const wanted = new Set(ips.map(canonicalIp).filter((x): x is string => !!x));
  const has = (i: NetIface) =>
    [i.address, i.cidr, i.address6, i.cidr6, i.pending?.address, i.pending?.cidr, i.pending?.address6, i.pending?.cidr6]
      .map(canonicalIp)
      .some((ip) => !!ip && wanted.has(ip));
  const mgmt = ifaces.filter(has).map((i) => i.iface);
  const byName = new Map(ifaces.map((i) => [i.iface, i]));
  const locked = new Set<string>();
  const visit = (name: string) => {
    if (locked.has(name)) return;
    locked.add(name);
    const i = byName.get(name);
    if (i) lowerDevices(i).forEach(visit);
    // An Open vSwitch port or bond names its bridge, whether or not the bridge lists it back.
    for (const port of ifaces) if (words(port.ovs_bridge).includes(name)) visit(port.iface);
  };
  mgmt.forEach(visit);
  return { ips: [...wanted], mgmt, locked };
}

/** The node's IP from cluster/status, plus the PVE URL's host when it is an IP of this node. */
export function nodeIps(status: ClusterStatusItem[] | undefined, node: string, pveUrl: string | undefined): string[] {
  const entry = status?.find((e) => e.type === "node" && e.name === node);
  const ips: string[] = [];
  const fromStatus = canonicalIp(entry?.ip);
  if (fromStatus) ips.push(fromStatus);
  let urlHost: string | undefined;
  try {
    urlHost = pveUrl ? new URL(pveUrl).hostname.replace(/^\[|\]$/g, "") : undefined;
  } catch {
    urlHost = undefined;
  }
  const fromUrl = canonicalIp(urlHost);
  if (fromUrl && entry?.local === 1) ips.push(fromUrl);
  return ips;
}

/** The lock for `node`; undefined while the inputs load. `mgmt` is empty when no interface
 *  holds the node's IP: then the server refuses every interface write there. */
export function useNetworkLocks(node: string, ifaces: NetIface[] | undefined): NetLocks | undefined {
  const status = useClusterStatus().data;
  const url = useSession()?.pve.url;
  return useMemo(() => {
    if (!ifaces || !status) return undefined;
    return computeLocks(ifaces, nodeIps(status, node, url));
  }, [ifaces, status, node, url]);
}

/** Why an interface cannot change (beyond its comment), or undefined. */
export function lockReason(iface: string, locks: NetLocks | undefined): string | undefined {
  if (!locks) return "Checking which interface carries this host's management IP…";
  if (!locks.mgmt.length)
    return "PocketPVE could not find the interface that carries this host's management IP, so it does not change interfaces here.";
  if (!locks.locked.has(iface)) return undefined;
  const ip = locks.ips.join(", ");
  if (locks.mgmt.includes(iface))
    return `${iface} carries this host's management IP (${ip}). A wrong address, gateway, port or autostart here would cut the host off, so only its comment can change in PocketPVE.`;
  return `${iface} sits below ${locks.mgmt.join(", ")}, which carries this host's management IP (${ip}). Changing or removing it would cut the host off, so only its comment can change in PocketPVE.`;
}

/** Interface types the edit sheet handles. OVS and SDN interfaces stay in the PVE UI. */
export const EDITABLE_TYPES = new Set(["bridge", "eth", "bond", "vlan"]);

/** A Linux bridge's name: vmbr0..vmbr9999 is what PVE's own UI offers. */
export const BRIDGE_NAME = /^vmbr\d{1,4}$/;

export function nextBridgeName(ifaces: NetIface[]): string {
  const used = new Set(ifaces.map((i) => i.iface));
  for (let n = 1; n < 10000; n++) if (!used.has(`vmbr${n}`)) return `vmbr${n}`;
  return "vmbr9999";
}

/** Devices a bridge may take as ports: physical NICs and bonds that no other bridge or
 *  bond uses and that are not part of the management interface. */
export function freePorts(ifaces: NetIface[], locks: NetLocks | undefined, bridge?: string): string[] {
  const taken = new Set<string>();
  for (const i of ifaces) if (i.iface !== bridge) [...words(i.bridge_ports), ...words(i.slaves)].forEach((d) => taken.add(d));
  return ifaces
    .filter((i) => (i.type === "eth" || i.type === "bond") && !taken.has(i.iface) && !locks?.locked.has(i.iface))
    .map((i) => i.iface)
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}

export interface IfaceEdit {
  comments: string;
  autostart: boolean;
  /** Bridges only. */
  vlanAware?: boolean;
  ports?: string[];
}

export interface IfaceForm {
  iface: string;
  /** What the host last said, and what the form holds. */
  server: Required<IfaceEdit>;
  fields: Required<IfaceEdit>;
  /** The host changed a field that had been edited here. */
  conflict: boolean;
}

/** The edit form over the newest read of its interface: a field nobody touched follows the
 *  host, an edited one stays. */
export function followIface(form: IfaceForm | undefined, i: NetIface): IfaceForm {
  const server = { comments: i.comments?.trim() ?? "", autostart: !!i.autostart, vlanAware: i.bridge_vlan_aware === 1, ports: words(i.bridge_ports) };
  if (form?.iface !== i.iface) return { iface: i.iface, server, fields: server, conflict: false };
  const fields: Record<string, unknown> = { ...form.fields };
  let { conflict } = form;
  const same = (a: unknown, b: unknown) => String(a) === String(b);
  for (const k of Object.keys(server) as (keyof IfaceEdit)[]) {
    if (same(form.fields[k], form.server[k])) fields[k] = server[k];
    else if (!same(server[k], form.server[k]) && !same(server[k], form.fields[k])) conflict = true;
  }
  return { iface: i.iface, server, fields: fields as unknown as Required<IfaceEdit>, conflict };
}

/**
 * The body of `PUT nodes/<n>/network/<iface>`. PVE merges the keys it gets, EXCEPT the
 * address: a PUT without `address`/`cidr` turns the interface to "manual" and drops it. So
 * the current addresses and gateways always go along unchanged.
 */
export function ifacePutBody(i: NetIface, edit: IfaceEdit): Params {
  const body: Params = { type: i.type ?? "" };
  const del: string[] = [];
  if (i.cidr) body.cidr = i.cidr;
  else if (i.address) Object.assign(body, { address: i.address, ...(i.netmask ? { netmask: i.netmask } : {}) });
  if (i.gateway) body.gateway = i.gateway;
  if (i.cidr6) body.cidr6 = i.cidr6;
  else if (i.address6) Object.assign(body, { address6: i.address6, ...(i.netmask6 ? { netmask6: i.netmask6 } : {}) });
  if (i.gateway6) body.gateway6 = i.gateway6;

  const comment = edit.comments.trim();
  if (comment) body.comments = comment;
  else if (i.comments?.trim()) del.push("comments");
  if (edit.autostart) body.autostart = true;
  else if (i.autostart) del.push("autostart");
  if (i.type === "bridge") {
    if (edit.vlanAware) body.bridge_vlan_aware = true;
    else if (i.bridge_vlan_aware) del.push("bridge_vlan_aware");
    const ports = (edit.ports ?? words(i.bridge_ports)).join(" ");
    if (ports) body.bridge_ports = ports;
    else if (i.bridge_ports) del.push("bridge_ports");
  }
  if (del.length) body.delete = del.join(",");
  return body;
}

/** On a locked interface only the comment may change: everything else goes out as it is. */
export function lockedEdit(i: NetIface, comments: string): IfaceEdit {
  return { comments, autostart: !!i.autostart, vlanAware: i.bridge_vlan_aware === 1, ports: words(i.bridge_ports) };
}

export const portsOf = (i: NetIface): string[] => words(i.bridge_ports);

/** The interfaces a pending diff changes, from the `auto`/`iface` stanza each +/- line falls in. */
export function changedIfaces(diff: string): Set<string> {
  const out = new Set<string>();
  let current: string | undefined;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("@@")) {
      current = undefined;
      continue;
    }
    const body = line.slice(1);
    const stanza = /^\s*(?:iface|auto|allow-\S+)\s+(\S+)/.exec(body);
    if (stanza) current = stanza[1];
    else if (/^[^\s#]/.test(body)) current = undefined; // "source …" and other top-level lines
    if ((line.startsWith("+") || line.startsWith("-")) && body.trim()) {
      if (stanza) out.add(stanza[1]!);
      else if (current) out.add(current);
      else out.add("?");
    }
  }
  return out;
}

/** Interfaces of the management path (the one with the IP and what it sits on) that a
 *  pending diff changes. */
export function managementTouched(diff: string, locks: NetLocks | undefined): string[] {
  return [...changedIfaces(diff)].filter((i) => locks?.locked.has(i));
}

// ---------------------------------------------------------------------------------------
// Apply, and watch the host come back
// ---------------------------------------------------------------------------------------

export const APPLY_WAIT_MS = 60_000;
/** After that the host counts as lost, and is still asked now and then until this long after
 *  the apply: a slow reload or a VPN can take more than a minute. */
export const APPLY_LATE_MS = 5 * 60_000;
const POLL_EVERY_MS = 2_000;
const LATE_POLL_MS = 10_000;
const PROBE_TIMEOUT_MS = 5_000;

export interface ApplyState {
  host: string | null;
  node: string;
  phase: "sending" | "waiting" | "back" | "error" | "lost";
  startedAt: number;
  /** The diff that was applied: what to undo by hand if the host does not come back. */
  diff: string;
  upid?: string;
  /** Error text (refused, or the reload task's exit status). */
  message?: string;
  /** Changes still pending after the host answered (the apply did not take). */
  stillPending?: boolean;
}

const applyStore = createStore<ApplyState | null>(null);
export const useApplyState = (node: string): ApplyState | null => {
  const s = useStore(applyStore);
  return s && s.node === node && s.host === getHostId() ? s : null;
};
export const dismissApply = () => applyStore.set(null);
export const applyPhase = () => applyStore.get()?.phase;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A GET that gives up after a few seconds instead of the server's 15 s. */
async function probe<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), PROBE_TIMEOUT_MS);
  try {
    return await fn(ctl.signal);
  } finally {
    clearTimeout(timer);
  }
}

/** How long the page has been hidden since the last `take`. */
function hiddenTime(now: () => number) {
  const doc = typeof document === "undefined" ? undefined : document;
  let from: number | undefined;
  let sum = 0;
  const note = () => {
    if (from !== undefined) sum += now() - from;
    from = doc?.visibilityState === "hidden" ? now() : undefined;
  };
  note();
  doc?.addEventListener("visibilitychange", note);
  return {
    take(): number {
      note();
      const t = sum;
      sum = 0;
      return t;
    },
    stop: () => doc?.removeEventListener("visibilitychange", note),
  };
}

/**
 * `PUT nodes/<node>/network`, then poll (every few seconds for a minute, then slower) in view (a hidden page asks nothing:
 * every request counts as use for the app lock; nor does it while another host is selected). The host counts as back when the
 * reload task has stopped (when its status can be read at all) and a fresh read of the
 * network config answers. A dropped connection or a 5xx on the apply itself means "sent,
 * outcome unknown": it is watched the same way. Only a 4xx is a refusal.
 */
export async function applyNetwork(node: string, diff: string, now: () => number = Date.now): Promise<void> {
  const host = getHostId();
  // Moved on by the time spent hidden, which is not part of the minute (nor of its counter).
  let startedAt = now();
  const hidden = hiddenTime(now);
  const set = (patch: Partial<ApplyState>) => applyStore.set((s) => (s && s.startedAt === startedAt ? { ...s, ...patch } : s));
  applyStore.set({ host, node, phase: "sending", startedAt, diff });
  const mine = () => applyStore.get()?.startedAt === startedAt;

  let upid: string | undefined;
  try {
    const r = await pve.put<unknown>(pvePath("nodes", node, "network"));
    if (isUpid(r)) {
      upid = r;
      trackTask(r, "Apply network changes");
    }
  } catch (e) {
    if (e instanceof ApiError && e.status >= 400 && e.status < 500) {
      set({ phase: "error", message: errorMessage(e) });
      hidden.stop();
      return;
    }
    // Sent; the answer was lost. Watch for the host anyway.
  }
  set({ phase: "waiting", ...(upid ? { upid } : {}) });

  let taskDone = !upid;
  let exit: string | undefined;
  // Time with another host selected, when nothing can be asked: not part of the minute either.
  let away = 0;
  while (mine()) {
    const next = startedAt + hidden.take() + away;
    away = 0;
    set({ startedAt: next });
    startedAt = next;
    const elapsed = now() - startedAt;
    if (elapsed >= APPLY_LATE_MS) break;
    const late = elapsed >= APPLY_WAIT_MS;
    if (late) set({ phase: "lost" });
    await sleep(late ? LATE_POLL_MS : POLL_EVERY_MS);
    await pageVisible();
    if (!mine()) break;
    if (getHostId() !== host) {
      away = late ? LATE_POLL_MS : POLL_EVERY_MS;
      continue;
    }
    try {
      if (!taskDone && upid) {
        const s = await probe((signal) => pve.get<TaskStatus>(pvePath("nodes", node, "tasks", upid, "status"), undefined, signal));
        if (s.status !== "stopped") continue;
        taskDone = true;
        exit = s.exitstatus;
      }
      const net = await probe((signal) => pve.getWithChanges<NetIface[]>(pvePath("nodes", node, "network"), undefined, signal));
      void queryClient.invalidateQueries({ queryKey: ["pve"] });
      const good = !exit || exit === "OK" || /^WARNINGS/i.test(exit);
      if (!good) {
        set({ phase: "error", message: `The host answers, but the reload ended with: ${exit}` });
        break;
      }
      // Without a task to follow, pending changes that remain mean the apply has not run yet.
      if (!upid && net.changes && now() - startedAt < APPLY_WAIT_MS - POLL_EVERY_MS) continue;
      set({ phase: "back", stillPending: !!net.changes });
      break;
    } catch {
      // Unreachable for now: keep trying until the minute is up.
    }
  }
  hidden.stop();
  if (mine() && applyStore.get()?.phase === "waiting") set({ phase: "lost" });
}

/** `DELETE nodes/<node>/network`: drops /etc/network/interfaces.new. */
export const revertNetwork = (node: string) => pve.del<null>(pvePath("nodes", node, "network"));
