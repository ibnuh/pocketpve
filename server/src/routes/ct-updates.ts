import { Hono } from "hono";
import { addAudit } from "../activity/middleware.ts";
import { fail, failFrom, parseVmid } from "../http.ts";
import type { AppEnv, Ctx, Deps } from "../http.ts";

/**
 * `/api/host/updates`: package updates inside containers (docs/app-api.md). Owner sessions
 * only: agent tokens are refused because no rule in agents/service.ts lists these routes.
 */
export function ctUpdateRoutes({ config }: Deps) {
  const app = new Hono<AppEnv>();
  const noSsh = (c: Ctx) => fail(c, 400, "This host has no SSH_TARGET, so PocketPVE cannot look inside its containers");

  /** The container the request names, only if the host itself lists it as running on the SSH node. */
  async function find(c: Ctx) {
    const vmid = parseVmid(c.req.param("vmid"));
    if (vmid === null) return fail(c, 400, "vmid must be a container id");
    if (!c.var.host.config.sshTarget) return noSsh(c);
    const ct = await c.var.host.ctUpdates.find(vmid);
    return ct ?? fail(c, 404, `CT ${vmid} is not a running container on the node behind SSH_TARGET`);
  }

  app.get("/", async (c) => {
    try {
      return c.json(await c.var.host.ctUpdates.list());
    } catch (e) {
      return failFrom(c, e);
    }
  });

  app.get("/:vmid", async (c) => {
    try {
      const ct = await find(c);
      if (ct instanceof Response) return ct;
      return c.json({ vmid: ct.vmid, name: ct.name, protected: ct.protected, result: await c.var.host.ctUpdates.read(ct, c.req.query("fresh") === "1") });
    } catch (e) {
      return failFrom(c, e);
    }
  });

  app.post("/:vmid/check", async (c) => {
    const asked = parseVmid(c.req.param("vmid"));
    if (asked !== null) addAudit(c, { guest: { type: "lxc", vmid: asked } });
    if (config.readOnly) return fail(c, 403, "PocketPVE is in read-only mode");
    // Before anything is looked up or run.
    if (asked !== null && c.var.host.config.protectedVmids.includes(asked))
      return fail(c, 403, `CT ${asked} is protected (PROTECTED_VMIDS): PocketPVE only reads it`);
    try {
      const ct = await find(c);
      if (ct instanceof Response) return ct;
      addAudit(c, { node: ct.node, guest: { type: "lxc", vmid: ct.vmid, name: ct.name } });
      const result = await c.var.host.ctUpdates.check(ct);
      const error = result.error ?? result.warning;
      if (error) addAudit(c, { ok: false, error });
      return c.json({ vmid: ct.vmid, name: ct.name, protected: ct.protected, result });
    } catch (e) {
      return failFrom(c, e);
    }
  });

  return app;
}
