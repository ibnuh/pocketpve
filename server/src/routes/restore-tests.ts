/** `/api/backup-tests`: "test this backup" on the selected host (docs/app-api.md#backup-tests). */
import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { addAudit } from "../activity/middleware.ts";
import { failFrom, fail, NODE_NAME, type AppEnv, type Ctx } from "../http.ts";
import { TestRefused, type RestoreTests } from "../restore-test-service.ts";

/** A vzdump archive or PBS snapshot: a storage, then a file name or `backup/<type>/<id>/<time>`. */
const VOLID = /^[A-Za-z][A-Za-z0-9._-]*:[A-Za-z0-9._:/-]{1,240}$/;
const STORAGE = /^[A-Za-z][A-Za-z0-9._-]{0,99}$/;
const ID = /^[0-9a-f]{12,32}$/;

const text = (v: unknown, re: RegExp) => (typeof v === "string" && re.test(v) && !v.includes("..") ? v : null);

async function answer(c: Ctx, work: () => unknown, status = 200) {
  try {
    return c.json(((await work()) ?? { ok: true }) as object, status as ContentfulStatusCode);
  } catch (e) {
    if (e instanceof TestRefused) return fail(c, e.status, e.message);
    return failFrom(c, e);
  }
}

export function restoreTestRoutes(tests: RestoreTests) {
  const app = new Hono<AppEnv>();
  app.get("/", (c) => c.json(tests.status(c.var.host)));
  app.get("/plan", (c) => {
    const node = text(c.req.query("node"), NODE_NAME);
    const volid = text(c.req.query("volid"), VOLID);
    const storage = c.req.query("storage");
    if (!node || !volid || (storage && !text(storage, STORAGE))) return fail(c, 400, "node and volid are needed");
    return answer(c, () => tests.plan(c.var.host, { node, volid, ...(storage ? { storage } : {}) }));
  });
  app.post("/", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { planId?: unknown } | null;
    const planId = text(body?.planId, ID);
    if (!planId) return fail(c, 400, "planId is needed");
    return answer(
      c,
      async () => {
        const run = await tests.start(c.var.host, planId);
        addAudit(c, { node: run.node, guest: { type: run.type, vmid: run.sourceVmid, ...(run.sourceName ? { name: run.sourceName } : {}) }, fields: { temp: run.vmid } });
        return run;
      },
      201,
    );
  });
  app.post("/:id/:action{cancel|retry|forget}", (c) => {
    const id = text(c.req.param("id"), ID);
    if (!id) return fail(c, 400, "Unknown test");
    const action = c.req.param("action") as "cancel" | "retry" | "forget";
    addAudit(c, { fields: { test: id } });
    return answer(c, () => tests[action](c.var.host, id));
  });
  return app;
}
