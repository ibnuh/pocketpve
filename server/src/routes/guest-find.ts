import { Hono } from "hono";
import { createGuestFind, type GuestFindDeps } from "../guest-find.ts";
import type { AppEnv, Deps } from "../http.ts";

/** `GET /api/guests/find[?addresses=1]`: the guests of every host (docs/app-api.md#guest-search).
 *  Ignores `X-PocketPVE-Host`. Not on the agent allowlist. */
export function guestRoutes({ hosts }: Deps, downSince?: GuestFindDeps["downSince"]) {
  const app = new Hono<AppEnv>();
  const find = createGuestFind({ hosts: hosts.list, ...(downSince ? { downSince } : {}) });
  app.get("/find", async (c) => c.json(await find.read(c.req.query("addresses") === "1")));
  return app;
}
