import { Hono } from "hono";
import { addAudit } from "../activity/middleware.ts";
import { guestLabel } from "../activity/describe.ts";
import { get } from "../alerts/service.ts";
import type { AlertsDep } from "./alerts.ts";
import { sharedJson } from "../answer.ts";
import { fail, failFrom } from "../http.ts";
import type { AppEnv } from "../http.ts";
import { backupHost, DEFAULT_STALE_DAYS, mapGuests, type BackupCoverage } from "../backup-service.ts";
import { countGuests, type BackupSkip } from "../backup-skips.ts";
import type { Coverage } from "../backups.ts";
import { isCopy, type TestCopy } from "../restore-test.ts";
import { isRecord } from "../pve.ts";

const MAX_GUESTS = 1000;

/** The guests a request names, or null when it is not a list of them. */
function guestRefs(v: unknown): Pick<BackupSkip, "type" | "vmid">[] | null {
  if (!Array.isArray(v) || !v.length || v.length > MAX_GUESTS) return null;
  const out = new Map<number, Pick<BackupSkip, "type" | "vmid">>();
  for (const g of v as unknown[]) {
    if (!isRecord(g) || (g.type !== "qemu" && g.type !== "lxc") || typeof g.vmid !== "number" || !Number.isInteger(g.vmid) || g.vmid <= 0) return null;
    out.set(g.vmid, { type: g.type, vmid: g.vmid });
  }
  return [...out.values()];
}

/** Coverage without the temporary guests of backup tests. */
function withoutCopies(c: Coverage, copies: readonly TestCopy[]): Coverage {
  const guests = c.guests.filter((g) => !isCopy(copies, g));
  return guests.length === c.guests.length ? c : { ...c, guests, summary: { ...c.summary, ...countGuests(guests) } };
}

/** `/api/backups`: backup coverage of the selected host, and its guests that need no backup
 *  (docs/app-api.md#backup-coverage). */
export function backupRoutes(coverage: BackupCoverage, alerts?: AlertsDep, copies?: (hostId: string) => readonly TestCopy[]) {
  const app = new Hono<AppEnv>();
  app.get("/", async (c) => {
    const raw = c.req.query("days");
    const days = raw === undefined ? DEFAULT_STALE_DAYS : Number(raw);
    if (!Number.isInteger(days) || days < 1 || days > 90) return c.json({ message: "days must be a whole number from 1 to 90" }, 400);
    try {
      const fresh = c.req.query("fresh");
      const read = await coverage.get(backupHost(c.var.host), { staleDays: days, fresh: fresh === "backups" ? fresh : fresh === "1" });
      const answer = withoutCopies(read, copies?.(c.var.host.id) ?? []);
      return await sharedJson(c, answer, answer);
    } catch (e) {
      return failFrom(c, e);
    }
  });
  app.get("/skipped", (c) => c.json({ guests: coverage.skips?.list(c.var.host.id) ?? [] }));
  // Changes nothing in Proxmox, so it works on a read-only server too, like muting an alert.
  app.post("/skipped", async (c) => {
    const { skips } = coverage;
    if (!skips) return fail(c, 503, "The server cannot use its DATA_DIR (see the server log)");
    const body: unknown = await c.req.json().catch(() => null);
    const refs = isRecord(body) ? guestRefs(body.guests) : null;
    if (!isRecord(body) || !refs || typeof body.skip !== "boolean") return fail(c, 400, "guests (type and vmid) and skip (true or false) are needed");
    const { id, pve } = c.var.host;
    let guests: BackupSkip[] = refs;
    try {
      if (body.skip) {
        const present = mapGuests(await get(pve, "cluster/resources")).guests;
        const missing = refs.find((r) => !present.some((g) => g.vmid === r.vmid && g.type === r.type));
        if (missing) return fail(c, 404, `${guestLabel(missing)} does not exist`);
        guests = refs.map((r) => {
          const name = present.find((g) => g.vmid === r.vmid)?.name;
          return name ? { ...r, name } : r;
        });
      }
      await skips.set(id, guests, body.skip);
      if (body.skip && alerts && !("unavailable" in alerts)) await alerts.closeBackupAge(id, guests);
    } catch (e) {
      return failFrom(c, e);
    }
    addAudit(c, {
      action: body.skip ? "backup.skip" : "backup.unskip",
      ...(guests.length === 1 ? { guest: guests[0]! } : { fields: { count: guests.length, vmids: guests.map((g) => g.vmid).join(", ").slice(0, 200) } }),
    });
    return c.json({ guests: skips.list(id) });
  });
  return app;
}
