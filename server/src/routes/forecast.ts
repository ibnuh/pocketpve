import { Hono } from "hono";
import { failFrom } from "../http.ts";
import type { AppEnv } from "../http.ts";
import { activeStorages, type StorageForecasts } from "../forecast-service.ts";
import { SHARED_MAX_AGE_MS } from "../overview.ts";

/** `GET /api/forecast/storage`: fill forecasts of the selected host's active storages (docs/app-api.md#storage-forecast). */
export function forecastRoutes(forecasts: StorageForecasts) {
  const app = new Hono<AppEnv>();
  app.get("/storage", async (c) => {
    const host = c.var.host;
    let resources: unknown;
    try {
      // The unfiltered list through the host's shared read cache: a phone's Home, the alert
      // checker or the overview usually got it moments ago, and the storages are filtered
      // out of it below. `?type=storage` would be a separate PVE read every poll.
      resources = (await host.pve.request("GET", "cluster/resources", { maxAgeMs: SHARED_MAX_AGE_MS })).data;
    } catch (e) {
      return failFrom(c, e);
    }
    return c.json({ storages: await forecasts.ensure(host, activeStorages(resources)) });
  });
  return app;
}
