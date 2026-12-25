import { describe, expect, it } from "vitest";
import { memoryStore } from "./db.ts";
import { storageUsed } from "./metrics.ts";
import { nextRuns } from "./routes-backups.ts";
import { DemoServer } from "./server.ts";
import { runShellCommand } from "./shell.ts";
import { START_CURSOR } from "../lib/firewall-log.ts";
import { readServiceLog } from "../lib/node-queries.ts";

/** A server with a hand-driven clock, no latency and a fixed random sequence. */
function setup(store = memoryStore()) {
  let now = Date.UTC(2026, 10, 20, 12, 0, 0);
  let seed = 1;
  const server = new DemoServer({
    store,
    now: () => now,
    latency: () => 0,
    random: () => {
      seed = (seed * 16807) % 2147483647;
      return seed / 2147483647;
    },
  });
  const call = async (method: string, path: string, body?: unknown, host?: string) => {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (host) headers["X-PocketPVE-Host"] = host;
    const res = await server.fetch(`/api/${path}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const text = await res.text();
    return { status: res.status, data: text ? JSON.parse(text) : undefined, headers: res.headers };
  };
  return { server, call, store, tick: (ms: number) => (now += ms) };
}

type Guest = { vmid: number; status: string; type: string; lock?: string };
const guestRow = (list: Guest[], vmid: number) => list.find((r) => r.vmid === vmid && (r.type === "qemu" || r.type === "lxc"));

describe("demo server: power task flow", () => {
  it("stops a running container through a task with a log, then the status flips", async () => {
    const { call, tick } = setup();
    const before = await call("GET", "pve/cluster/resources");
    expect(guestRow(before.data, 112)?.status).toBe("running");

    const res = await call("POST", "pve/nodes/proxmox/lxc/112/status/stop");
    expect(res.status).toBe(200);
    const upid: string = res.data;
    expect(upid).toMatch(/^UPID:proxmox:[0-9A-F]{8}:[0-9A-F]{8}:[0-9A-F]{8}:vzstop:112:root@pam!pocketpve:$/);

    const running = await call("GET", `pve/nodes/proxmox/tasks/${encodeURIComponent(upid)}/status`);
    expect(running.data).toMatchObject({ status: "running", type: "vzstop", id: "112" });
    expect(guestRow((await call("GET", "pve/cluster/resources")).data, 112)?.status).toBe("running");
    const active = await call("GET", "pve/nodes/proxmox/tasks?source=active");
    expect(active.data.map((t: { upid: string }) => t.upid)).toContain(upid);

    tick(5000);
    const done = await call("GET", `pve/nodes/proxmox/tasks/${encodeURIComponent(upid)}/status`);
    expect(done.data).toMatchObject({ status: "stopped", exitstatus: "OK" });
    const log = await call("GET", `pve/nodes/proxmox/tasks/${encodeURIComponent(upid)}/log?start=0&limit=500`);
    expect(log.data.at(-1)).toEqual({ n: log.data.length, t: "TASK OK" });
    expect(guestRow((await call("GET", "pve/cluster/resources")).data, 112)?.status).toBe("stopped");
    const current = await call("GET", "pve/nodes/proxmox/lxc/112/status/current");
    expect(current.data).toMatchObject({ status: "stopped", uptime: 0, cpu: 0 });

    // The visitor's action is in the activity log.
    const activity = await call("GET", "activity?limit=5");
    expect(activity.data.events[0]).toMatchObject({ kind: "power", action: "guest.stop", ok: true, upid, summary: "Stopped CT 112 jellyfin on home" });
  });

  it("answers refusals with the API's error shape", async () => {
    const { call } = setup();
    const again = await call("POST", "pve/nodes/proxmox/lxc/112/status/start");
    expect(again.status).toBe(500);
    expect(again.data).toEqual({ message: "CT 112 already running" });
    const prot = await call("POST", "pve/nodes/proxmox/qemu/103/status/stop");
    expect(prot.status).toBe(403);
    expect(prot.data.message).toMatch(/protected/);
    const missing = await call("GET", "pve/nodes/proxmox/qemu/999/config");
    expect(missing.status).toBe(500);
    const badHost = await call("GET", "pve/cluster/resources", undefined, "nope");
    expect(badHost.status).toBe(400);
  });

  it("puts cold VM changes in pending until the next start", async () => {
    const { call, tick } = setup();
    expect((await call("PUT", "pve/nodes/proxmox/qemu/101/config", { memory: 6144 })).status).toBe(200);
    const pending = await call("GET", "pve/nodes/proxmox/qemu/101/pending");
    expect(pending.data.find((e: { key: string }) => e.key === "memory")).toEqual({ key: "memory", value: 4096, pending: 6144 });
    await call("POST", "pve/nodes/proxmox/qemu/101/status/reboot");
    tick(10_000);
    const cfg = await call("GET", "pve/nodes/proxmox/qemu/101/config?current=1");
    expect(cfg.data.memory).toBe(6144);
    expect((await call("GET", "pve/nodes/proxmox/qemu/101/pending")).data.some((e: { pending?: unknown }) => e.pending !== undefined)).toBe(false);
    const bad = await call("PUT", "pve/nodes/proxmox/lxc/112/config", { memory: 3 });
    expect(bad.status).toBe(400);
    expect(bad.data.errors.memory).toMatch(/minimum/);
  });
});

describe("demo server: snapshots", () => {
  it("creates and deletes a snapshot through tasks", async () => {
    const { call, tick } = setup();
    const list = async () => ((await call("GET", "pve/nodes/proxmox/lxc/112/snapshot")).data as { name: string; parent?: string }[]);
    expect((await list()).map((s) => s.name)).toEqual(["pre-upgrade", "current"]);

    const upid = (await call("POST", "pve/nodes/proxmox/lxc/112/snapshot", { snapname: "demo-1", description: "from the test" })).data;
    expect(upid).toContain(":vzsnapshot:112:");
    expect((await list()).map((s) => s.name)).not.toContain("demo-1");
    tick(5000);
    const after = await list();
    expect(after.find((s) => s.name === "demo-1")).toMatchObject({ description: "from the test" });
    expect(after.find((s) => s.name === "current")?.parent).toBe("demo-1");

    const dup = await call("POST", "pve/nodes/proxmox/lxc/112/snapshot", { snapname: "demo-1" });
    expect(dup.status).toBe(500);
    expect(dup.data.message).toBe("snapshot name 'demo-1' already used");

    await call("DELETE", "pve/nodes/proxmox/lxc/112/snapshot/demo-1");
    tick(5000);
    expect((await list()).map((s) => s.name)).toEqual(["pre-upgrade", "current"]);
  });
});

describe("demo server: alerts", () => {
  it("acknowledges, snoozes and undoes", async () => {
    const { call, tick } = setup();
    const list = async () => (await call("GET", "alerts")).data;
    const first = await list();
    const id = "home:guestStopped:lxc/120";
    expect(first.open.map((a: { id: string }) => a.id)).toContain(id);
    const openBefore = first.hosts.find((h: { id: string }) => h.id === "home").open;

    expect((await call("POST", "alerts/ack", { id })).data).toMatchObject({ id, ackedAt: expect.any(Number) });
    const acked = await list();
    expect(acked.open.map((a: { id: string }) => a.id)).not.toContain(id);
    expect(acked.acknowledged.map((a: { id: string }) => a.id)).toContain(id);
    expect(acked.hosts.find((h: { id: string }) => h.id === "home").open).toBe(openBefore - 1);

    await call("POST", "alerts/snooze", { id, duration: "1h" });
    const snoozed = await list();
    expect(snoozed.snoozed.map((a: { id: string }) => a.id)).toEqual([id]);
    expect(snoozed.acknowledged.map((a: { id: string }) => a.id)).not.toContain(id);
    tick(3600_000 + 1);
    expect((await list()).open.map((a: { id: string }) => a.id)).toContain(id);

    expect((await call("POST", "alerts/ack", { id: "nope" })).status).toBe(404);
    expect((await call("POST", "alerts/dismiss", { id })).status).toBe(409);
  });

  it("resolves a stopped-guest alert when the guest is started", async () => {
    const { call, tick } = setup();
    await call("POST", "pve/nodes/proxmox/lxc/120/status/start");
    tick(5000);
    const l = (await call("GET", "alerts")).data;
    expect(l.open.map((a: { id: string }) => a.id)).not.toContain("home:guestStopped:lxc/120");
    expect(l.recent.map((a: { id: string }) => a.id)).toContain("home:guestStopped:lxc/120");
  });
});

describe("demo server: persistence and reset", () => {
  it("keeps state across instances and resets to the seed", async () => {
    const store = memoryStore();
    const a = setup(store);
    await a.call("POST", "pve/nodes/proxmox/lxc/112/status/stop");
    a.tick(5000);
    await a.call("GET", "pve/cluster/resources");

    const b = setup(store);
    expect(guestRow((await b.call("GET", "pve/cluster/resources")).data, 112)?.status).toBe("stopped");

    await b.server.reset();
    expect(guestRow((await b.call("GET", "pve/cluster/resources")).data, 112)?.status).toBe("running");
    const c = setup(store);
    expect(guestRow((await c.call("GET", "pve/cluster/resources")).data, 112)?.status).toBe("running");
    expect((await c.call("GET", "activity?limit=50")).data.events.some((e: { action: string }) => e.action === "guest.stop")).toBe(false);
  });
});

describe("demo server: hosts", () => {
  it("wakes the sleeping host", async () => {
    const { call, tick } = setup();
    expect((await call("GET", "pve/cluster/resources", undefined, "offsite")).status).toBe(502);
    expect((await call("POST", "hosts/offsite/wake")).data).toMatchObject({ sent: true });
    expect((await call("GET", "hosts/offsite/status")).data).toEqual({ online: false });
    tick(25_000);
    expect((await call("GET", "hosts/offsite/status")).data).toEqual({ online: true });
    expect((await call("GET", "pve/cluster/resources", undefined, "offsite")).status).toBe(200);
  });

  it("summarises every host in the overview", async () => {
    const { call } = setup();
    const o = (await call("GET", "overview")).data;
    expect(o.hosts.map((h: { id: string; ok: boolean }) => [h.id, h.ok])).toEqual([
      ["home", true],
      ["lab", true],
      ["offsite", false],
    ]);
    expect(o.hosts[1].nodes).toEqual({ online: 3, total: 3 });
  });
});

describe("demo shell", () => {
  it("lists the host's VMs and containers", async () => {
    const { server } = setup();
    await server.init();
    const host = server.state.hosts[0]!;
    const s = { host, node: "proxmox", guest: undefined, hostname: "proxmox" };
    const qm = runShellCommand(s, "qm list", server.now()).out;
    expect(qm[0]).toMatch(/VMID NAME\s+STATUS/);
    expect(qm.some((l) => /\b100 opnsense\s+running/.test(l))).toBe(true);
    expect(runShellCommand(s, "pct list", server.now()).out.some((l) => /^112\s+running\s+jellyfin/.test(l))).toBe(true);
    expect(runShellCommand(s, "nope", server.now()).out).toEqual(["-bash: nope: command not found"]);
    expect(runShellCommand(s, "exit", server.now()).exit).toBe(true);
  });
});

describe("demo server: backups", () => {
  it("keeps backup jobs and runs a multi-guest vzdump", async () => {
    const { call, tick } = setup();
    const jobs = (await call("GET", "pve/cluster/backup")).data as { id: string }[];
    expect(jobs.length).toBeGreaterThan(0);
    expect((await call("POST", "pve/cluster/backup", { id: "backup-test1", storage: "backup-nas", schedule: "03:00", vmid: "110,111", mode: "snapshot", enabled: 1 })).status).toBe(200);
    expect((await call("PUT", "pve/cluster/backup/backup-test1", { enabled: 0, delete: "schedule" })).status).toBe(200);
    const job = async () => ((await call("GET", "pve/cluster/backup")).data as { id: string; schedule?: string }[]).find((j) => j.id === "backup-test1");
    expect(await job()).toMatchObject({ enabled: 0, vmid: "110,111" });
    expect((await job())!.schedule).toBeUndefined();
    await call("DELETE", "pve/cluster/backup/backup-test1");
    expect(await job()).toBeUndefined();

    const before = (await call("GET", "pve/nodes/proxmox/storage/backup-nas/content?content=backup")).data.length;
    const upid = (await call("POST", "pve/nodes/proxmox/vzdump", { vmid: "110,111", storage: "backup-nas", mode: "snapshot" })).data;
    expect(upid).toContain(":vzdump::");
    tick(20_000);
    expect((await call("GET", "pve/nodes/proxmox/storage/backup-nas/content?content=backup")).data.length).toBe(before + 2);
    const cov = (await call("GET", "backups?days=2")).data;
    expect(cov.guests.find((g: { vmid: number }) => g.vmid === 110).ageDays).toBeLessThan(1);
    expect(cov.runs[0].upid).toBe(upid);

    for (const j of jobs) await call("DELETE", `pve/cluster/backup/${j.id}`);
    const { summary, guests } = (await call("GET", "backups?days=2")).data;
    const { type, vmid } = guests.find((g: { noJob: boolean }) => g.noJob);
    await call("POST", "backups/skipped", { guests: [{ type, vmid }], skip: true });
    expect((await call("GET", "backups?days=2")).data.summary).toMatchObject({ skipped: 1, noJob: summary.noJob - 1 });
  });
});

describe("demo server: agents and approvals", () => {
  it("lists tokens and runs an approved request", async () => {
    const { call, tick } = setup();
    const st = (await call("GET", "agents")).data;
    expect(st.tokens.length).toBe(2);
    expect(st.pending).toBe(1);
    const made = (await call("POST", "agents", { name: "ci-bot", scope: "read" })).data;
    expect(made.token).toMatchObject({ name: "ci-bot", status: "active" });
    expect((await call("POST", `agents/${made.token.id}/revoke`)).data.status).toBe("revoked");

    const ok = (await call("POST", "approvals/apr-1/approve")).data;
    expect(ok).toMatchObject({ status: "executed", result: { status: 200 } });
    expect((await call("POST", "approvals/apr-1/deny")).status).toBe(409);
    tick(5000);
    const rows = (await call("GET", "pve/cluster/resources")).data as Guest[];
    expect(guestRow(rows, 120)?.status).toBe("running");
  });
});

describe("demo container updates", () => {
  it("lists, reads and checks, and refuses a protected container", async () => {
    const { call } = setup();
    const list = (await call("GET", "host/updates")).data as { containers: { vmid: number; protected: boolean }[] };
    expect(list.containers.map((c) => c.vmid)).toContain(112);
    const read = (await call("GET", "host/updates/112")).data as { result: { security: number; rebootRequired: boolean } };
    expect(read.result.security).toBeGreaterThan(0);
    expect(read.result.rebootRequired).toBe(true);
    expect((await call("POST", "host/updates/112/check", {})).status).toBe(200);
    expect((await call("GET", "host/updates/120")).status).toBe(404);
  });
});

describe("demo server: outage ping and quiet hours", () => {
  it("keeps only the ping URL's host and checks the quiet times", async () => {
    const { call } = setup();
    expect((await call("GET", "alerts/channels")).data.ping).toEqual({ enabled: false, lan: false, urlSet: false, target: null, last: null });
    expect((await call("POST", "alerts/ping/test")).status).toBe(409);
    expect((await call("PUT", "alerts/ping", { enabled: true })).status).toBe(400);
    const saved = await call("PUT", "alerts/ping", { url: "https://hc.example.com/ping/token-123", enabled: true });
    expect(saved.data.ping).toMatchObject({ enabled: true, urlSet: true, target: "https://hc.example.com" });
    expect(JSON.stringify((await call("GET", "alerts/channels")).data)).not.toContain("token-123");
    expect((await call("POST", "alerts/ping/test")).data.view.ping.urlSet).toBe(true);

    expect((await call("PUT", "alerts/settings", { quietHours: { enabled: true } })).data.quietHours).toEqual({ enabled: true, start: "22:00", end: "07:00" });
    expect((await call("PUT", "alerts/settings", { quietHours: { end: "22:00" } })).status).toBe(400);
  });
});

describe("demo server: guest editing", () => {
  it("moves a disk, keeps the old one as unused, and deletes it", async () => {
    const { call, tick } = setup();
    const path = "pve/nodes/proxmox/qemu/105";
    const before = (await call("GET", `${path}/config`)).data;
    expect((await call("POST", `${path}/move_disk`, { disk: "scsi0", storage: "sata-data", digest: "0" })).status).toBe(500);
    const res = await call("POST", `${path}/move_disk`, { disk: "scsi0", storage: "sata-data", digest: before.digest });
    expect(res.status).toBe(200);
    tick(10_000);
    const after = (await call("GET", `${path}/config`)).data;
    expect(after.scsi0).toBe("sata-data:vm-105-disk-0,iothread=1,size=32G");
    expect(after.unused1).toBe("local-lvm:vm-105-disk-0");
    expect((await call("PUT", `${path}/config`, { delete: "unused1", digest: after.digest })).status).toBe(200);
    expect((await call("GET", `${path}/config`)).data.unused1).toBeUndefined();
    expect((await call("GET", "activity?limit=1")).data.events[0].summary).toBe("Deleted a disk of VM 105 truenas (unused1) on home");
  });

  it("moves only a stopped container's volume and keeps what a snapshot uses", async () => {
    const { call, tick } = setup();
    const path = "pve/nodes/proxmox/lxc/112";
    const move = { volume: "rootfs", storage: "sata-data" };
    expect((await call("POST", `${path}/move_volume`, move)).data.message).toMatch(/running/);
    await call("POST", `${path}/status/stop`);
    tick(10_000);
    expect((await call("POST", `${path}/move_volume`, { ...move, delete: 1 })).data.message).toMatch(/snapshots/);
    expect((await call("POST", `${path}/move_volume`, move)).status).toBe(200);
    tick(10_000);
    const snap = (await call("GET", `${path}/snapshot/pre-upgrade/config`)).data;
    expect(snap.rootfs).toMatch(/^local-lvm:/);
    expect((await call("PUT", `${path}/config`, { delete: "unused0" })).data.message).toMatch(/in use/);
  });


  it("saves a network change once, then refuses the old digest", async () => {
    const { call, store } = setup();
    const path = "pve/nodes/proxmox/lxc/112/config";
    const before = (await call("GET", path)).data;
    const body = { net1: "name=eth1,bridge=vmbr1,ip=dhcp", digest: before.digest };
    expect((await call("PUT", path, body)).status).toBe(200);
    const stale = await call("PUT", path, { delete: "net1", digest: before.digest });
    expect(stale.status).toBe(500);
    expect(stale.data.message).toMatch(/modified configuration/);

    const current = (await call("GET", path)).data;
    expect((await call("PUT", path, { startup: "order=2,up=30", digest: current.digest })).status).toBe(200);
    expect((await call("GET", "activity?limit=1")).data.events[0].summary).toBe("Changed the startup order of CT 112 jellyfin on home");
    await call("PUT", path, { delete: "net1", digest: "0" });

    const fresh = setup(store);
    const after = (await fresh.call("GET", path)).data;
    expect(after.net1).toMatch(/^name=eth1,bridge=vmbr1,ip=dhcp,hwaddr=BC:24:11:[0-9A-F:]{8},type=veth$/);
    expect((await fresh.call("GET", "activity?limit=1")).data.events[0]).toMatchObject({ ok: false });
  });
});

describe("demo server: audit regressions", () => {
  it("records a backup of several guests without naming one", async () => {
    const { call } = setup();
    expect((await call("POST", "pve/nodes/proxmox/vzdump", { vmid: "110,111", storage: "backup-nas" })).status).toBe(200);
    const [event] = (await call("GET", "activity?limit=1")).data.events;
    expect(event.summary).toBe("Started a backup on proxmox on home");
    expect(event.guest).toBeUndefined();
  });

  it("checks calendar events", () => {
    const now = Date.UTC(2026, 10, 20, 12, 0, 0);
    for (const bad of ["foo", "*/0", "*/0:00", "mon..foo 02:00", "25:00", "02:75"]) expect(nextRuns(bad, now, 3), bad).toEqual([]);
    const gap = (s: string) => {
      const [a, b] = nextRuns(s, now, 2);
      return (b! - a!) / 3600;
    };
    expect(gap("sun")).toBe(7 * 24);
    expect(gap("weekly")).toBe(7 * 24);
    expect(gap("daily")).toBe(24);
    expect(gap("hourly")).toBe(1);
    expect(gap("*/2:00")).toBe(2);
    expect(gap("*/30")).toBe(0.5);
    expect(new Date(nextRuns("monthly", now, 1)[0]! * 1000).getDate()).toBe(1);
  });

  it("takes an IPv6 firewall source that starts with a letter", async () => {
    const { call } = setup();
    for (const source of ["fd00:20::5", "fe80::1"]) {
      const res = await call("POST", "pve/nodes/proxmox/lxc/112/firewall/rules", { type: "in", action: "ACCEPT", source });
      expect(res.status, source).toBe(200);
    }
    expect((await call("POST", "pve/nodes/proxmox/lxc/112/firewall/rules", { type: "in", action: "ACCEPT", source: "nosuch" })).status).toBe(400);
  });

  it("unlocks the guests of a stopped task", async () => {
    const { call } = setup();
    const locks = async () => ((await call("GET", "pve/cluster/resources")).data as Guest[]).filter((g) => g.lock).map((g) => g.vmid);
    const before = await locks();
    const backup = (await call("POST", "pve/nodes/proxmox/vzdump", { vmid: "110,111", storage: "backup-nas" })).data as string;
    expect(await locks()).toEqual(expect.arrayContaining([110, 111]));
    await call("DELETE", `pve/nodes/proxmox/tasks/${encodeURIComponent(backup)}`);
    expect(await locks()).toEqual(before);
    const clone = (await call("POST", "pve/nodes/proxmox/lxc/112/clone", { newid: 9100 })).data as string;
    await call("DELETE", `pve/nodes/proxmox/tasks/${encodeURIComponent(clone)}`);
    expect(await locks()).toEqual(before);
  });

  it("reports the same thin pool usage on the node and the storage", async () => {
    const { call } = setup();
    const pool = (await call("GET", "pve/nodes/proxmox/disks/lvmthin")).data[0];
    const list = (await call("GET", "pve/nodes/proxmox/storage")).data as { storage: string; used: number }[];
    const storage = list.find((s) => s.storage === "local-lvm")!;
    expect(pool.used).toBe(storage.used);
  });

  it("seeds a storage alert that its own settings would raise", async () => {
    const { server, call } = setup();
    await call("GET", "auth/me");
    const home = server.state!.hosts.find((h) => h.id === "home")!;
    const st = home.storages.find((s) => s.storage === "local-lvm")!;
    const alert = server.state!.alerts.find((a) => a.id === "home:storage:proxmox/local-lvm")!;
    const pct = (at: number) => (100 * storageUsed(home, st, at)) / st.total;
    expect(pct(alert.firstSeen)).toBeGreaterThanOrEqual(server.state!.alertSettings.storage.warnPct);
    const now = Date.UTC(2026, 10, 20, 12, 0, 0);
    expect(alert.title).toBe(`Storage local-lvm is ${Math.round(pct(now))}% full`);
    expect(alert.body).toContain(`${Math.round(storageUsed(home, st, now) / 1024 ** 3)} GiB of 794 GiB`);
  });
});

describe("demo server: a service's log", () => {
  it("is read to its end and followed, like Proxmox's", async () => {
    const { call, tick } = setup();
    const read = async (start: number, limit: number) => {
      const { data, headers } = await call("GET", `pve/nodes/proxmox/syslog?service=pveproxy&start=${start}&limit=${limit}`);
      return { data, total: Number(headers.get("X-PVE-Total")) };
    };
    const opened = await readServiceLog(read, START_CURSOR);
    expect([opened.fresh.length, opened.cursor.lastN, opened.short]).toEqual([180, 180, false]);
    expect((await readServiceLog(read, opened.cursor)).fresh).toEqual([]);
    tick(4 * 60_000);
    const later = await readServiceLog(read, opened.cursor);
    expect(later.replace).toBe(true);
    expect(later.fresh.slice(0, -1).map((r) => r.t)).toEqual(opened.fresh.slice(1).map((r) => r.t));
  });
});
