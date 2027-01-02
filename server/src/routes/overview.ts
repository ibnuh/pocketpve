import { Hono } from "hono";
import { createPolled } from "../answer.ts";
import type { AppEnv, Deps } from "../http.ts";
import { createOverview } from "../overview.ts";

/** `GET /api/overview`: every host at once (docs/app-api.md#overview). Ignores `X-PocketPVE-Host`. */
export function overviewRoutes({ hosts, alerts, forecasts }: Deps) {
  const app = new Hono<AppEnv>();
  const overview = createOverview({
    hosts: hosts.list,
    forecasts,
    // `open` holds only the alerts that need attention: acknowledged and snoozed ones are not counted or listed.
    openAlerts: () => (alerts && !("unavailable" in alerts) ? alerts.list().open : null),
    handledGuests: () => (alerts && !("unavailable" in alerts) ? alerts.handledGuests() : new Set<string>()),
  });
  const answer = createPolled();
  app.get("/", async (c) => answer(c, await overview.read()));
  /** Reads once ahead of the first request, which then knows which hosts are down. */
  const warm = () => void (hosts.list.length > 1 && overview.read().catch((e: Error) => console.warn(`overview: ${e.message}`)));
  return Object.assign(app, { warm, downSince: overview.downSince, configWritten: overview.configWritten });
}
