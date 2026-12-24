import { Hono } from "hono";
import type { AppEnv, Deps } from "../http.ts";
import { createOverview, type OverviewDeps } from "../overview.ts";

/** `GET /api/overview`: every host at once (docs/app-api.md#overview). Ignores `X-PocketPVE-Host`. */
export function overviewRoutes({ hosts, alerts, forecasts }: Deps, options: Omit<OverviewDeps, "hosts" | "openAlerts" | "handledGuests" | "forecasts"> = {}) {
  const app = new Hono<AppEnv>();
  const overview = createOverview({
    ...options,
    hosts: hosts.list,
    forecasts,
    // `open` holds only the alerts that need attention: acknowledged and snoozed ones are not counted or listed.
    openAlerts: () => (alerts && !("unavailable" in alerts) ? alerts.list().open : null),
    handledGuests: () => (alerts && !("unavailable" in alerts) ? alerts.handledGuests() : new Set<string>()),
  });
  app.get("/", async (c) => c.json(await overview.read()));
  return Object.assign(app, { downSince: overview.downSince });
}
