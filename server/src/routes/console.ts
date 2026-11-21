import { Hono } from "hono";
import type { AppEnv, Deps } from "../http.ts";
import { NODE_NAME, fail, failFrom, parseVmid } from "../http.ts";

export function consoleRoutes({ config, vnc }: Deps) {
  const app = new Hono<AppEnv>();

  app.post("/vnc", async (c) => {
    if (config.readOnly) return fail(c, 403, "PocketPVE is in read-only mode");
    const body = (await c.req.json().catch(() => null)) as { node?: unknown; vmid?: unknown } | null;
    const vmid = parseVmid(body?.vmid);
    if (typeof body?.node !== "string" || !NODE_NAME.test(body.node) || vmid === null)
      return fail(c, 400, "node and vmid are required");
    try {
      return c.json(await vnc(c.var.host, body.node, vmid));
    } catch (e) {
      return failFrom(c, e);
    }
  });

  return app;
}
