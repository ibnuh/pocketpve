/** The demo's activity log: every write the visitor makes, with a one-line summary written
 *  the server's way (docs/app-api.md#activity-log). */
import { describePve, summarise } from "../../../server/src/activity/describe.ts";
import type { ActivityEvent } from "../lib/activity.ts";
import type { DemoHost } from "./model.ts";
import type { Body } from "./router.ts";
import type { DemoServer } from "./server.ts";

const MAX = 600;
const isUpid = (v: unknown): v is string => typeof v === "string" && v.startsWith("UPID:");
const DEVICE = "Demo browser";
const SESSION = "demo01";

type Draft = Omit<ActivityEvent, "id" | "ts" | "device" | "session">;

export function record(server: DemoServer, e: Draft): void {
  const s = server.state;
  s.activity.unshift({ id: s.nextActivityId++, ts: server.now(), device: DEVICE, session: SESSION, ...e });
  if (s.activity.length > MAX) s.activity.length = MAX;
}

/** A write under /api/pve, answered with `status`: named and worded by the server's own code. */
export function recordWrite(server: DemoServer, host: DemoHost, method: string, path: string, body: Body, status: number, data: unknown, error: string | undefined): void {
  const rel = path.replace(/^pve\//, "");
  // The server sees form parameters: strings, with booleans as 1 and 0.
  const params: Record<string, string> = {};
  for (const [k, v] of Object.entries(body)) if (v !== undefined && v !== null) params[k] = typeof v === "boolean" ? String(Number(v)) : String(v);
  const described = describePve(method, rel.split("/"), params);
  if (described.guest) {
    const g = host.guests.find((x) => x.vmid === described.guest!.vmid);
    const name = String(g?.config.name ?? g?.config.hostname ?? "");
    described.guest = { ...described.guest, ...(g ? { type: g.type } : {}), ...(name ? { name } : {}) };
  }
  const event = {
    ...described,
    ok: status < 400,
    status,
    host: host.id,
    hostName: host.name,
    method,
    path: `/api2/json/${rel}`,
    ...(isUpid(data) ? { upid: data } : {}),
    ...(error ? { error: error.slice(0, 200) } : {}),
  };
  record(server, { ...event, summary: summarise({ id: 0, ts: 0, ...event }) });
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
