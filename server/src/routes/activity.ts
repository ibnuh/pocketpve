import { Hono } from "hono";
import type { ActivityLog } from "../activity/log.ts";
import { fail, type AppEnv } from "../http.ts";

const intParam = (v: string | undefined): number | undefined => (v && /^\d{1,15}$/.test(v) ? Number(v) : undefined);

/** `/api/activity`: the activity log, newest first; behind the session like every API route. */
export function activityRoutes(log: ActivityLog | null | undefined) {
  const app = new Hono<AppEnv>();

  app.get("/", async (c) => {
    if (!log) return c.json({ enabled: false, events: [], nextBefore: null });
    const q = c.req.query();
    const page = await log.query({
      host: q.host || undefined,
      kind: q.kind || undefined,
      q: q.q || undefined,
      before: intParam(q.before),
      limit: intParam(q.limit),
    });
    return c.json({ enabled: true, ...page });
  });

  app.get("/export", async (c) => {
    if (!log) return fail(c, 404, "The activity log is off (ACTIVITY_LOG=0)");
    const day = new Date().toISOString().slice(0, 10);
    c.header("Content-Type", "application/x-ndjson; charset=utf-8");
    c.header("Content-Disposition", `attachment; filename="pocketpve-activity-${day}.jsonl"`);
    const { bytes, stream } = await log.exportStream();
    c.header("Content-Length", String(bytes));
    if (c.req.method !== "HEAD") return c.body(stream);
    await stream.cancel();
    return c.body(null);
  });

  return app;
}
