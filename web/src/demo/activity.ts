/** The demo's activity log: every write the visitor makes, with a one-line summary written
 *  the way the server writes it (docs/app-api.md#activity-log). */
import type { ActivityEvent, ActivityKind } from "../lib/activity.ts";
import type { GuestType } from "../lib/pve-types.ts";
import type { DemoHost } from "./model.ts";
import type { Body } from "./router.ts";
import type { DemoServer } from "./server.ts";

const MAX = 600;
const isUpid = (v: unknown): v is string => typeof v === "string" && v.startsWith("UPID:");
const DEVICE = "Demo browser";
const SESSION = "demo01";

const POWER_PAST: Record<string, string> = {
  start: "Started",
  stop: "Stopped",
  shutdown: "Shut down",
  reboot: "Rebooted",
  reset: "Reset",
  suspend: "Suspended",
  resume: "Resumed",
};

type Draft = Omit<ActivityEvent, "id" | "ts" | "device" | "session">;

export function record(server: DemoServer, e: Draft): void {
  const s = server.state;
  s.activity.unshift({ id: s.nextActivityId++, ts: server.now(), device: DEVICE, session: SESSION, ...e });
  if (s.activity.length > MAX) s.activity.length = MAX;
}

function guestOf(host: DemoHost, type: string, vmid: number): { type: GuestType; vmid: number; name?: string } {
  const g = host.guests.find((x) => x.type === type && x.vmid === vmid);
  const name = g ? String(g.config.name ?? g.config.hostname ?? "") : "";
  return { type: type as GuestType, vmid, ...(name ? { name } : {}) };
}

const guestLabel = (g: { type: string; vmid: number; name?: string }) => `${g.type === "qemu" ? "VM" : "CT"} ${g.vmid}${g.name ? ` ${g.name}` : ""}`;

const pick = (body: Body, keys: string[]) => {
  const out: Record<string, string | number | boolean> = {};
  for (const k of keys) {
    const v = body[k];
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") out[k] = typeof v === "string" ? v.slice(0, 64) : v;
  }
  return out;
};

/** A write under /api/pve, answered with `status`. */
export function recordWrite(server: DemoServer, host: DemoHost, method: string, path: string, body: Body, status: number, data: unknown, error: string | undefined): void {
  const p = path.replace(/^pve\//, "").split("/");
  const ok = status < 400;
  const on = ` on ${host.name}`;
  let kind: ActivityKind = "config";
  let action = `pve.${method.toLowerCase()}`;
  let what = `${method} ${p.join("/")}`;
  let guest: ReturnType<typeof guestOf> | undefined;
  let fields: Record<string, string | number | boolean> | undefined;
  const node = p[0] === "nodes" ? p[1] : undefined;

  if (p[0] === "nodes" && (p[2] === "qemu" || p[2] === "lxc") && p[3]) {
    guest = guestOf(host, p[2], Number(p[3]));
    const gl = guestLabel(guest);
    const rest = p.slice(4).join("/");
    if (p[4] === "status" && p[5]) {
      kind = "power";
      action = `guest.${p[5]}`;
      what = ok ? `${POWER_PAST[p[5]] ?? p[5]} ${gl}` : `${p[5][0]!.toUpperCase()}${p[5].slice(1)} ${gl}`;
    } else if (rest === "snapshot" && method === "POST") {
      action = "snapshot.create";
      fields = pick(body, ["snapname"]);
      what = `Took snapshot ${String(body.snapname ?? "")} of ${gl}`;
    } else if (p[4] === "snapshot" && p[6] === "rollback") {
      kind = "power";
      action = "snapshot.rollback";
      fields = { snapname: p[5] ?? "" };
      what = `Rolled ${gl} back to ${p[5]}`;
    } else if (p[4] === "snapshot" && method === "DELETE") {
      action = "snapshot.delete";
      fields = { snapname: p[5] ?? "" };
      what = `Deleted snapshot ${p[5]} of ${gl}`;
    } else if (rest === "config") {
      const keys = [...Object.keys(body).filter((k) => k !== "digest" && k !== "delete"), ...String(body.delete ?? "").split(",").filter(Boolean)];
      const net = keys.some((k) => /^(net|ipconfig)\d+$/.test(k));
      const gone = keys.filter((k) => /^unused\d+$/.test(k));
      action = gone.length ? "guest.delete-disk" : net ? "guest.network" : "guest.config";
      fields = { keys: keys.join(", ") };
      what = gone.length ? `Deleted a disk of ${gl} (${gone.join(", ")})` : net ? `Changed the network of ${gl} (${keys.join(", ")})` : keys.join() === "startup" ? `Changed the startup order of ${gl}` : `Changed ${keys.join(", ")} of ${gl}`;
    } else if (rest === "move_disk" || rest === "move_volume") {
      action = "guest.move-disk";
      fields = pick(body, ["disk", "volume", "storage", "delete"]);
      what = `Moved a disk of ${gl} (${String(body.disk ?? body.volume)} to ${String(body.storage)}${body.delete ? ", old copy deleted" : ""})`;
    } else if (rest === "resize") {
      action = "disk.resize";
      fields = pick(body, ["disk", "size"]);
      what = `Grew ${String(body.disk)} of ${gl} by ${String(body.size).replace(/^\+/, "")}`;
    } else if (rest === "clone") {
      action = "guest.clone";
      fields = pick(body, ["newid", "full"]);
      what = `Cloned ${gl} to ${String(body.newid)}`;
    } else if (rest === "migrate") {
      kind = "power";
      action = "guest.migrate";
      fields = pick(body, ["target"]);
      what = `Migrated ${gl} to ${String(body.target)}`;
    } else if (p[4] === "firewall") {
      action = `firewall.${method === "POST" ? "add" : method === "DELETE" ? "delete" : "edit"}`;
      what = `Changed the firewall (${p.slice(5).join("/")}) of ${gl}`;
    }
  } else if (p[0] === "nodes" && (p[2] === "qemu" || p[2] === "lxc") && method === "POST") {
    const vmid = Number(body.vmid);
    guest = { type: p[2], vmid, ...(body.name || body.hostname ? { name: String(body.name ?? body.hostname) } : {}) };
    const restore = body.archive !== undefined || body.restore !== undefined;
    kind = restore ? "backup" : "config";
    action = restore ? "guest.restore" : "guest.create";
    what = `${restore ? "Restored" : "Created"} ${guestLabel(guest)}`;
  } else if (p[0] === "nodes" && p[2] === "vzdump") {
    kind = "backup";
    action = "backup.run";
    // A list of guests names none of them, as on the real server.
    if (/^\d+$/.test(String(body.vmid))) guest = guestOf(host, host.guests.find((g) => g.vmid === Number(body.vmid))?.type ?? "lxc", Number(body.vmid));
    fields = pick(body, ["vmid", "storage", "mode"]);
    what = `Backed up ${guest ? guestLabel(guest) : `guests ${String(body.vmid)}`} to ${String(body.storage)}`;
  } else if (p[0] === "nodes" && p[2] === "storage" && p[4] === "content") {
    kind = "backup";
    const volid = p.slice(5).join("/");
    action = method === "DELETE" ? "volume.delete" : "volume.update";
    what = method === "DELETE" ? `Deleted ${volid}` : `Changed ${volid}`;
  } else if (p[0] === "nodes" && p[2] === "status") {
    kind = "power";
    action = `node.${String(body.command ?? "status")}`;
    fields = pick(body, ["command"]);
    what = `${body.command === "shutdown" ? "Shut down" : "Rebooted"} node ${node}`;
  } else if (p[0] === "nodes" && p[2] === "tasks" && method === "DELETE") {
    kind = "power";
    action = "task.stop";
    what = `Stopped a task`;
  } else if (p[0] === "nodes" && p[2] === "services") {
    action = `service.${p[4]}`;
    what = `${p[4]} ${p[3]} on node ${node}`.replace(/^./, (c) => c.toUpperCase());
  } else if (p[0] === "nodes" && p[2] === "network") {
    action = "network.edit";
    what = method === "PUT" && !p[3] ? `Applied network changes on node ${node}` : method === "DELETE" && !p[3] ? `Reverted network changes on node ${node}` : `Changed network ${p[3] ?? ""} on node ${node}`;
  } else if (p[0] === "nodes" && p[2] === "apt") {
    action = "apt.update";
    what = `Refreshed the package lists on node ${node}`;
  }

  record(server, {
    kind,
    action,
    ok,
    status,
    host: host.id,
    hostName: host.name,
    method,
    path: `/api2/json/${path.replace(/^pve\//, "")}`,
    ...(node ? { node } : {}),
    ...(guest ? { guest } : {}),
    ...(fields ? { fields } : {}),
    ...(isUpid(data) ? { upid: data } : {}),
    ...(error ? { error: error.slice(0, 200) } : {}),
    summary: `${what}${on}${ok ? "" : " failed"}`,
  });
}

/** `GET /api/activity` */
export function activityPage(server: DemoServer, q: URLSearchParams) {
  const host = q.get("host");
  const kinds = (q.get("kind") ?? "").split(",").filter(Boolean);
  const text = (q.get("q") ?? "").toLowerCase();
  const before = Number(q.get("before") ?? "") || Infinity;
  const limit = Math.min(200, Math.max(1, Number(q.get("limit") ?? 50) || 50));
  const list = server.state.activity.filter(
    (e) =>
      e.id < before &&
      (!host || e.host === host) &&
      (!kinds.length || kinds.includes(e.kind)) &&
      (!text || JSON.stringify([e.summary, e.guest, e.path, e.node, e.device, e.fields]).toLowerCase().includes(text)),
  );
  const events = list.slice(0, limit);
  return { enabled: true, events, nextBefore: list.length > limit ? events[events.length - 1]!.id : null };
}
