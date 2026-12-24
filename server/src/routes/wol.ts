import { Hono } from "hono";
import { fail } from "../http.ts";
import type { AppEnv, Deps } from "../http.ts";
import type { Host } from "../hosts.ts";
import { PveError } from "../pve.ts";
import type { WakeResult } from "../wol.ts";

/** Whether PVE answers at all: any HTTP answer counts, only a network failure or timeout does not. */
export async function pveOnline(host: Host, timeoutMs = 4000): Promise<boolean> {
  try {
    await host.pve.request("GET", "version", { timeoutMs, probe: true });
    return true;
  } catch (e) {
    return e instanceof PveError && e.status !== 502 && e.status !== 504;
  }
}

/**
 * `/api/hosts/:id/...`: per-host actions that name the host in the path, so they work on any
 * host, not just the one the device has selected (a powered-off host cannot be selected usefully).
 */
export function wolRoutes({ config, hosts }: Deps) {
  const app = new Hono<AppEnv>();
  // One send at a time per host; a second tap joins the running one.
  const running = new Map<string, Promise<WakeResult>>();

  const byId = (id: string): Host | null => (id ? hosts.pick(id) : null);

  app.post("/:id/wake", async (c) => {
    if (config.readOnly) return fail(c, 403, "PocketPVE is in read-only mode");
    const host = byId(c.req.param("id"));
    if (!host) return fail(c, 404, "Unknown Proxmox host");
    const wake = host.wake;
    if (!wake) return fail(c, 400, "Wake-on-LAN is not configured for this host (wol in HOSTS_FILE, or WOL_MAC)");
    let p = running.get(host.id);
    if (!p) {
      p = wake().finally(() => running.delete(host.id));
      running.set(host.id, p);
    }
    try {
      const result = await p;
      console.log(`wol: magic packet for ${host.id} sent (${result.method}${result.tool ? `, ${result.tool}` : ""})`);
      return c.json({ sent: true, ...result });
    } catch (e) {
      return fail(c, 502, `Sending the wake packet failed: ${(e as Error).message}`);
    }
  });

  app.get("/:id/status", async (c) => {
    const host = byId(c.req.param("id"));
    if (!host) return fail(c, 404, "Unknown Proxmox host");
    const online = await pveOnline(host);
    // The app asks /me as soon as a host is back, and /me does not wait for a name.
    if (online) await host.pve.localNode();
    return c.json({ online });
  });

  return app;
}
