import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { summarise } from "./activity/describe.ts";
import type { ActivityLog } from "./activity/log.ts";
import type { ActivityInput } from "./activity/types.ts";
import { createAlerts } from "./alerts/service.ts";
import { AlertStore } from "./alerts/store.ts";
import { DEFAULT_SETTINGS } from "./alerts/types.ts";
import { createApp } from "./app.ts";
import { createBackupCoverage } from "./backup-service.ts";
import { BackupSkipStore, SKIPS_FILE } from "./backup-skip-store.ts";
import type { Coverage } from "./backups.ts";
import { loadConfig } from "./config.ts";
import { createHostRegistry, makeHost } from "./hosts.ts";
import type { Pve } from "./pve.ts";
import { signSession } from "./session.ts";
import type { TestCopy } from "./restore-test.ts";
import type { RestoreTests } from "./restore-test-service.ts";

let dir: string;
beforeEach(async () => void (dir = await mkdtemp(join(tmpdir(), "pp-skips-"))));
afterEach(() => rm(dir, { recursive: true, force: true }));

async function setup({ store = true, copies }: { store?: boolean; copies?: () => TestCopy[] } = {}) {
  const guests = [
    { type: "lxc", vmid: 112, name: "media", node: "pve", status: "running" },
    { type: "qemu", vmid: 113, name: "scratch", node: "pve", status: "running" },
  ];
  const reads: string[] = [];
  const pve = {
    localNode: async () => "pve",
    request: async (_method: string, path: string) => {
      reads.push(path);
      if (path === "cluster/resources") return { status: 200, data: [{ type: "node", node: "pve", status: "online" }, ...guests] };
      if (path === "storage") return { status: 200, data: [{ storage: "local", type: "dir", content: "backup" }] };
      return { status: 200, data: [] };
    },
  } as unknown as Pve;
  const config = loadConfig({
    PVE_URL: "https://pve.example.lan:8006",
    PVE_TOKEN_ID: "root@pam!test",
    PVE_TOKEN_SECRET: "secret",
    APP_PASSWORD: "a-long-test-password",
    SESSION_SECRET: "0123456789abcdef".repeat(3),
    READ_ONLY: "1",
  });
  const hosts = createHostRegistry(config.hosts.map((h) => makeHost(h, { pve, rebootRequired: { read: async () => ({ available: false }) } as never })));
  const backups = createBackupCoverage({ skips: store ? await BackupSkipStore.open(dir) : null });
  const alertStore = await AlertStore.open(dir, () => ({ publicKey: "pub", privateKey: "priv" }));
  alertStore.data.settings = { ...DEFAULT_SETTINGS, smart: { enabled: false }, temperature: { enabled: false, threshold: "crit" } };
  let clock = Date.now();
  const alerts = createAlerts({ hosts: hosts.list, store: alertStore, vapidSubject: config.vapidSubject, backups, now: () => clock });
  const events: ActivityInput[] = [];
  const activity = { record: (e: ActivityInput) => events.push(e) } as unknown as ActivityLog;
  const restoreTests = copies ? ({ copies, temporary: () => [] } as unknown as RestoreTests) : undefined;
  const app = createApp({ config, hosts, backups, alerts, restoreTests, activity, vnc: async () => ({ id: "x", password: "y" }), distDir: "/nonexistent" });
  const cookie = `pp_session=${signSession(config.sessionKey)}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(
      path,
      { method, headers: { cookie, "x-requested-with": "pocketpve", "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) },
      { incoming: { url: path, headers: {}, socket: {} } as unknown as IncomingMessage },
    );
    return { status: res.status, data: (await res.json()) as unknown };
  };
  const coverage = async (query = "") => (await call("GET", `/api/backups${query}`)).data as Coverage;
  const skip = (list: unknown, on: unknown = true) => call("POST", "/api/backups/skipped", { guests: list, skip: on });
  const check = async () => {
    clock += 11 * 60_000;
    await alerts.check();
  };
  return { guests, reads, coverage, skip, call, alerts, check, events };
}

const CT = { type: "lxc", vmid: 112 };

describe("the temporary guest of a backup test", () => {
  it("is not listed or counted", async () => {
    const { coverage } = await setup({ copies: () => [{ vmid: 112, name: null, from: 0, to: null }] });
    const c = await coverage();
    expect(c.guests.map((g) => g.vmid)).toEqual([113]);
    expect(c.summary).toMatchObject({ guests: 1, stale: 1, noJob: 1 });
  });
});
const VM = { type: "qemu", vmid: 113 };

describe("guests that need no backup", () => {
  it("drops every warning about them, without reading the backups again, and gives them back", async () => {
    const { coverage, skip, call, reads } = await setup();
    expect((await coverage()).summary).toMatchObject({ guests: 2, skipped: 0, stale: 2, noJob: 2 });
    reads.length = 0;
    // The server is read-only: this changes nothing in Proxmox.
    expect(await skip([CT])).toEqual({ status: 200, data: { guests: [{ ...CT, name: "media" }] } });
    const c = await coverage();
    expect(c.summary).toMatchObject({ guests: 2, skipped: 1, stale: 1, noJob: 1 });
    expect(c.guests.find((g) => g.vmid === 112)).toMatchObject({ skipped: true, stale: false, noJob: false, last: null });
    expect(reads).toEqual(["cluster/resources"]);
    expect((await call("GET", "/api/backups/skipped")).data).toEqual({ guests: [{ ...CT, name: "media" }] });
    await skip([CT], false);
    expect((await coverage()).summary).toMatchObject({ skipped: 0, noJob: 2 });
  });

  it("warns again when the id belongs to another guest", async () => {
    const { coverage, skip, call, guests } = await setup();
    await skip([CT, VM]);
    guests[0] = { ...guests[0]!, name: "database" };
    guests.splice(1, 1);
    expect((await coverage("?fresh=1")).summary).toMatchObject({ guests: 1, skipped: 0, noJob: 1 });
    expect((await call("GET", "/api/backups/skipped")).data).toEqual({ guests: [] });
  });

  it("closes the open backup age alert and opens no new one", async () => {
    const { alerts, check, skip } = await setup();
    const open = () => alerts.list().open.filter((a) => a.rule === "backupAge").map((a) => a.title);
    for (let i = 0; i < 3; i++) await check();
    expect(open()).toHaveLength(2);
    await skip([CT]);
    expect(open()).toEqual(["scratch has no backup"]);
    for (let i = 0; i < 3; i++) await check();
    expect(open()).toEqual(["scratch has no backup"]);
  });

  it("refuses what is not a guest, and says so when nothing can be saved", async () => {
    const { skip } = await setup();
    for (const bad of [undefined, [], [{ type: "node", vmid: 1 }], [{ type: "lxc", vmid: "112" }]]) expect((await skip(bad)).status).toBe(400);
    expect((await skip([CT], "yes")).status).toBe(400);
    expect(await skip([{ type: "qemu", vmid: 112 }])).toMatchObject({ status: 404, data: { message: "VM 112 does not exist" } });
    const off = await setup({ store: false });
    expect((await off.skip([CT])).status).toBe(503);
    expect((await off.call("GET", "/api/backups/skipped")).data).toEqual({ guests: [] });
  });

  it("is in the activity log", async () => {
    const { skip, events } = await setup();
    await skip([CT]);
    await skip([CT, VM], false);
    await new Promise((r) => setTimeout(r, 5));
    const said = events.map((e) => summarise({ id: 0, ts: 0, ...e }));
    expect(said[0]).toMatch(/^Turned off backup warnings for CT 112 media/);
    expect(said[1]).toMatch(/^Turned on backup warnings for 2 guests/);
  });

  it("survives a restart, and leaves a damaged file alone", async () => {
    await (await BackupSkipStore.open(dir)).set("home", [{ type: "lxc", vmid: 112, name: "media" }], true);
    expect((await BackupSkipStore.open(dir)).list("home")).toEqual([{ type: "lxc", vmid: 112, name: "media" }]);
    await writeFile(join(dir, SKIPS_FILE), "{oops");
    await expect(BackupSkipStore.open(dir)).rejects.toThrow("not valid JSON");
    expect(await readFile(join(dir, SKIPS_FILE), "utf8")).toBe("{oops");
  });
});
