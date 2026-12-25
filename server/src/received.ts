/**
 * Which requests reached this server. The app names its reads (`X-PocketPVE-Request`), and asks
 * `GET /api/health?requests=` about one that stays silent: only one that never arrived, or whose
 * answer got lost, is sent again (web/src/lib/stuck.ts). Kept in memory, no session needed: an
 * answer says nothing to who does not know the random id.
 */
import type { MiddlewareHandler } from "hono";

export const REQUEST_HEADER = "x-pocketpve-request";
const ID = /^[0-9a-f]{16}$/;
/** More ids than this in one question are ignored. */
export const MAX_ASKED = 50;

export type Progress = "running" | "answered";

export function createReceived(keep = 2000) {
  // Apart, so that a flood of requests can push out finished ones only: forgetting one that
  // still runs would have it sent a second time.
  const running = new Set<string>();
  const answered = new Set<string>();

  const middleware: MiddlewareHandler = async (c, next) => {
    const id = c.req.header(REQUEST_HEADER);
    if (!id || !ID.test(id)) return next();
    running.add(id);
    try {
      await next();
      // Tells the app that asking works here (no proxy drops the header).
      c.res.headers.set(REQUEST_HEADER, "1");
    } finally {
      running.delete(id);
      answered.add(id);
      if (answered.size > keep) answered.delete(answered.values().next().value!);
    }
  };

  /** What became of each id in a comma list. One that never arrived is left out. */
  const progress = (list: string): Record<string, Progress> => {
    const out: Record<string, Progress> = {};
    for (const id of list.split(",", MAX_ASKED)) if (running.has(id)) out[id] = "running";
    else if (answered.has(id)) out[id] = "answered";
    return out;
  };
  return { middleware, progress };
}
