import { Hono } from "hono";
import { fail } from "../http.ts";
import type { AppEnv, Deps } from "../http.ts";
import { sharedJson } from "../answer.ts";
import { TIMEFRAMES, type Timeframe } from "../temp-history.ts";

export function sensorRoutes({ config, temps }: Deps) {
  const app = new Hono<AppEnv>();
  app.get("/sensors", async (c) => c.json(await c.var.host.sensors()));
  // Temperature history sampled by PocketPVE itself (Proxmox keeps none).
  app.get("/sensors/history", (c) => {
    const tf = c.req.query("timeframe") ?? "hour";
    if (!TIMEFRAMES.includes(tf as Timeframe)) return fail(c, 400, "timeframe must be hour, day, week, month or year");
    if (!temps) return c.json({ available: false, step: 60, series: [], rows: [], since: null });
    const answer = temps.query(c.var.host.id, tf as Timeframe);
    return sharedJson(c, answer, answer);
  });
  // Installs lm-sensors on the selected host over SSH: a fixed apt-get command, nothing from
  // the request. Refused in read-only mode, like every other change.
  app.post("/sensors/install", async (c) => {
    if (config.readOnly) return fail(c, 403, "PocketPVE is in read-only mode");
    const host = c.var.host;
    if (!host.config.sshTarget) return fail(c, 400, "This host has no SSH_TARGET, so PocketPVE cannot install packages on it");
    try {
      await host.installSensors();
    } catch (e) {
      return fail(c, 502, `Installing lm-sensors failed: ${(e as Error).message}`);
    }
    return c.json(await host.sensors());
  });
  app.get("/reboot-required", async (c) => c.json(await c.var.host.rebootRequired.read()));
  return app;
}
