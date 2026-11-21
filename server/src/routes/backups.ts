import { Hono } from "hono";
import { failFrom } from "../http.ts";
import type { AppEnv } from "../http.ts";
import { backupHost, DEFAULT_STALE_DAYS, type BackupCoverage } from "../backup-service.ts";

/** `GET /api/backups`: backup coverage of the selected host (docs/app-api.md#backup-coverage). */
export function backupRoutes(coverage: BackupCoverage) {
  const app = new Hono<AppEnv>();
  app.get("/", async (c) => {
    const raw = c.req.query("days");
    const days = raw === undefined ? DEFAULT_STALE_DAYS : Number(raw);
    if (!Number.isInteger(days) || days < 1 || days > 90) return c.json({ message: "days must be a whole number from 1 to 90" }, 400);
    try {
      return c.json(await coverage.get(backupHost(c.var.host), { staleDays: days, fresh: c.req.query("fresh") === "1" }));
    } catch (e) {
      return failFrom(c, e);
    }
  });
  return app;
}
