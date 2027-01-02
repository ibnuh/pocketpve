import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app.ts";
import { loadConfig } from "../config.ts";
import { createHostRegistry, makeHost } from "../hosts.ts";
import type { Pve } from "../pve.ts";
import { signSession, verifySession } from "../session.ts";
import { describePve, formatDuration, summarise } from "./describe.ts";
import { sessionTag, uaFamily } from "./device.ts";
import { ACTIVITY_FILE, ActivityLog } from "./log.ts";
import type { AlertsDep } from "../routes/alerts.ts";
import { AuthStore } from "../auth/store.ts";
import { AgentStore, approvalPolicy } from "../agents/tokens.ts";
import { REFUSALS_MAX, REFUSALS_WINDOW_MS, RefusalBudget } from "./refusals.ts";
import { MAX_VALUE, asUpid, capValue, changedKeys, pickFields, PVE_ACTION_FIELDS } from "./redact.ts";
import type { ActivityEvent, ActivityInput } from "./types.ts";
import { pveStub } from "../test-support.ts";

const UPID = "UPID:proxmox:000A1B2C:0123ABCD:6566A1B2:vzstop:112:root@pam!pocketpve:";

const event = (over: Partial<ActivityEvent>): ActivityEvent => ({ id: 1, ts: 0, kind: "power", action: "guest.stop", ok: true, ...over });

describe("describePve", () => {
  it.each(["1", "yes", "on", "True"])("says a disk move with delete=%s deletes the old copy", (value) => {
    const d = describePve("POST", ["nodes", "pve", "qemu", "100", "move_disk"], { disk: "scsi0", storage: "zfs", delete: value });
    expect(summarise({ ...d, id: 1, ts: 0, ok: true })).toContain("old copy deleted");
  });

  it("classifies guest power actions with the guest from the path", () => {
    expect(describePve("POST", ["nodes", "pve", "lxc", "112", "status", "stop"], {})).toEqual({
      kind: "power",
      action: "guest.stop",
      node: "pve",
      guest: { type: "lxc", vmid: 112 },
    });
  });
  it("keeps only allow-listed parameters", () => {
    const d = describePve("POST", ["nodes", "pve", "qemu", "101", "snapshot"], { snapname: "before-upgrade", description: "x", vmstate: "1" });
    expect(d).toMatchObject({ kind: "backup", action: "snapshot.create", fields: { snapname: "before-upgrade" } });
    expect(d.fields).not.toHaveProperty("description");
  });
  it("names snapshots from the path and lists changed config keys by name only", () => {
    expect(describePve("DELETE", ["nodes", "pve", "qemu", "101", "snapshot", "old"], {})).toMatchObject({ action: "snapshot.delete", fields: { snapname: "old" } });
    expect(describePve("POST", ["nodes", "pve", "qemu", "101", "snapshot", "old", "rollback"], {})).toMatchObject({ action: "snapshot.rollback" });
    const config = describePve("PUT", ["nodes", "pve", "qemu", "101", "config"], { cores: "4", cipassword: "hunter2", delete: "net1,scsi2", digest: "abc" });
    expect(config.fields).toEqual({ keys: "cipassword, cores, net1, scsi2" });
    expect(JSON.stringify(config)).not.toContain("hunter2");
  });
  it("takes the guest of a backup or restore from the parameters", () => {
    expect(describePve("POST", ["nodes", "pve", "vzdump"], { vmid: "112", storage: "pbs", mode: "snapshot" })).toMatchObject({
      kind: "backup",
      action: "backup.create",
      guest: { vmid: 112 },
      fields: { vmid: "112", storage: "pbs", mode: "snapshot" },
    });
    expect(describePve("POST", ["nodes", "pve", "qemu"], { vmid: "120", archive: "pbs:backup/vm/120/x" })).toMatchObject({ action: "guest.restore", guest: { type: "qemu", vmid: 120 } });
    expect(describePve("POST", ["nodes", "pve", "lxc"], { vmid: "121", ostemplate: "local:vztmpl/x" })).toMatchObject({ action: "guest.create" });
  });
  it("keeps a parameter only for the actions that list it", () => {
    const monitor = describePve("POST", ["nodes", "pve", "qemu", "101", "monitor"], { command: "set_password vnc S3cret-monitor" });
    expect(JSON.stringify(monitor)).not.toContain("S3cret");
    const agent = describePve("POST", ["nodes", "pve", "qemu", "101", "agent", "exec"], { command: "echo S3cret-agent" });
    expect(JSON.stringify(agent)).not.toContain("S3cret");
    expect(describePve("POST", ["nodes", "pve", "status"], { command: "reboot" }).fields).toEqual({ command: "reboot" });
  });
  it("caps values taken from the path", () => {
    const long = "s".repeat(300);
    const d = describePve("DELETE", ["nodes", "pve", "qemu", "101", "snapshot", long], {});
    expect(String(d.fields?.snapname).length).toBe(MAX_VALUE);
  });
  it("classifies node actions", () => {
    expect(describePve("POST", ["nodes", "pve", "status"], { command: "reboot" })).toMatchObject({ kind: "power", action: "node.reboot" });
    expect(describePve("POST", ["nodes", "pve", "services", "pveproxy", "restart"], {})).toMatchObject({ action: "service.restart", fields: { service: "pveproxy" } });
    expect(describePve("DELETE", ["nodes", "pve", "storage", "local", "content", "local:iso/x.iso"], {})).toMatchObject({ action: "volume.delete" });
    expect(describePve("PUT", ["cluster", "options"], {})).toMatchObject({ kind: "config", action: "pve.write" });
    expect(describePve("DELETE", ["storage", "nas"], {})).toMatchObject({ kind: "config", action: "pve.delete" });
    expect(describePve("DELETE", ["nodes", "pve", "certificates", "custom"], {})).toMatchObject({ action: "pve.delete", node: "pve" });
    const away = describePve("POST", ["nodes", "pve", "migrateall"], { target: "pve2" });
    expect(away).toMatchObject({ kind: "power", action: "node.migrateall", node: "pve" });
    expect(summarise(event({ ...away, hostName: "home" }))).toBe("Migrated all guests off pve on home");
    expect(describePve("PUT", ["cluster", "backup", "backup-1"], {})).toMatchObject({ kind: "backup", action: "backup.job" });
    const gone = describePve("DELETE", ["cluster", "backup", "backup-1"], {});
    expect(gone).toMatchObject({ kind: "backup", action: "backup.job-delete" });
    expect(summarise(event({ ...gone, hostName: "home" }))).toBe("Deleted a backup job on home");
    const ha = describePve("PUT", ["cluster", "ha", "resources", "vm:101"], { state: "stopped" });
    expect(ha).toMatchObject({ kind: "config", action: "cluster.ha", fields: { sid: "vm:101", state: "stopped" } });
    expect(summarise(event({ ...ha, hostName: "home" }))).toBe("Changed the HA settings of vm:101 (stopped) on home");
    expect(describePve("POST", ["cluster", "ha", "resources"], { sid: "ct:102" }).fields).toEqual({ sid: "ct:102" });
    const tpl = describePve("POST", ["nodes", "pve", "aplinfo"], { storage: "local", template: "debian-12-standard_12.7-1_amd64.tar.zst" });
    expect(summarise(event({ ...tpl, hostName: "home" }))).toBe("Started downloading a template to local “debian-12-standard_12.7-1_amd64.tar.zst” on home");
    const dl = describePve("POST", ["nodes", "pve", "storage", "local", "download-url"], { url: "https://user:pw@example.com/x.iso", filename: "x.iso", content: "iso" });
    expect(dl.fields).toEqual({ storage: "local", filename: "x.iso", content: "iso" });
    expect(summarise(event({ ...dl, hostName: "home" }))).toBe("Started downloading “x.iso” to local on home");
    const oci = describePve("POST", ["nodes", "pve", "storage", "local", "oci-registry-pull"], { reference: "docker.io/library/alpine:latest", filename: "alpine" });
    expect(oci).toMatchObject({ action: "storage.oci-pull", fields: { storage: "local", reference: "docker.io/library/alpine:latest", filename: "alpine" } });
    expect(summarise(event({ ...oci, hostName: "home" }))).toBe("Started pulling “docker.io/library/alpine:latest” to local on home");
  });
});

describe("summarise", () => {
  const stop = event({ guest: { type: "lxc", vmid: 112, name: "media" }, hostName: "office", host: "home" });
  it("writes a plain sentence", () => {
    expect(summarise(stop)).toBe("Stopped CT 112 media on office");
    expect(summarise({ ...stop, ok: false })).toBe("Could not stop CT 112 media on office");
    expect(summarise(event({ action: "snapshot.create", kind: "backup", guest: { type: "qemu", vmid: 101 }, fields: { snapname: "pre" } }))).toBe("Took a snapshot of VM 101 “pre”");
    expect(summarise(event({ action: "guest.config", kind: "config", guest: { type: "qemu", vmid: 101 }, fields: { keys: "cores, memory" } }))).toBe(
      "Changed the configuration of VM 101 (cores, memory)",
    );
  });
  it("names a guest network change", () => {
    for (const [method, params] of [
      ["PUT", { net0: "virtio,bridge=vmbr0", digest: "a" }],
      ["PUT", { delete: "net1,ipconfig1" }],
      ["POST", { revert: "net0" }],
    ] as const)
      expect(describePve(method, ["nodes", "pve", "qemu", "101", "config"], params).action).toBe("guest.network");
    expect(describePve("PUT", ["nodes", "pve", "qemu", "101", "config"], { onboot: "1" }).action).toBe("guest.config");
    const d = describePve("PUT", ["nodes", "pve", "lxc", "112", "config"], { net0: "name=eth0", digest: "a" });
    expect(summarise(event({ ...d }))).toBe("Changed the network of CT 112 (net0)");
  });
  it("names a startup order change", () => {
    const writes: Record<string, string>[] = [{ startup: "order=1", digest: "a" }, { delete: "startup" }];
    for (const params of writes) {
      const d = describePve("PUT", ["nodes", "pve", "qemu", "101", "config"], params);
      expect(summarise(event({ ...d }))).toBe("Changed the startup order of VM 101");
    }
  });
  it("names disk moves and disk deletion", () => {
    const move = describePve("POST", ["nodes", "pve", "lxc", "112", "move_volume"], { volume: "rootfs", storage: "tank", delete: "1", digest: "a" });
    expect(summarise(event({ ...move }))).toBe("Moved a disk of CT 112 (rootfs to tank, old copy deleted)");
    const qm = describePve("POST", ["nodes", "pve", "qemu", "101", "move_disk"], { disk: "scsi0", storage: "tank" });
    expect(summarise(event({ ...qm }))).toBe("Moved a disk of VM 101 (scsi0 to tank)");
    for (const [path, params] of [
      ["config", { delete: "unused0", digest: "a" }],
      ["unlink", { idlist: "unused0" }],
    ] as [string, Record<string, string>][]) {
      const d = describePve("PUT", ["nodes", "pve", "qemu", "101", path], params);
      expect(d.action).toBe("guest.delete-disk");
      expect(summarise(event({ ...d }))).toBe("Deleted a disk of VM 101 (unused0)");
    }
    // Also a forced delete, and what comes along with it is named.
    const forced = describePve("PUT", ["nodes", "pve", "qemu", "101", "config"], { delete: "scsi1,net3", force: "1", cipassword: "x", sshkeys: "y" });
    expect(forced.action).toBe("guest.delete-disk");
    expect(summarise(event({ ...forced }))).toBe("Deleted a disk of VM 101 (scsi1; also changes cipassword, net3, sshkeys)");
    expect(describePve("PUT", ["nodes", "pve", "qemu", "101", "config"], { delete: "scsi1" }).action).toBe("guest.config");
  });
  it("knows a restore however it is asked for, and says when it overwrites", () => {
    for (const restore of ["1", "yes", "on", "true"])
      expect(describePve("POST", ["nodes", "pve", "lxc"], { vmid: "104", ostemplate: "local:backup/x", restore }).action, restore).toBe("guest.restore");
    expect(describePve("POST", ["nodes", "pve", "lxc"], { vmid: "104", ostemplate: "local:vztmpl/x", restore: "0" }).action).toBe("guest.create");
    const over = describePve("POST", ["nodes", "pve", "qemu"], { vmid: "104", archive: "local:backup/x", force: "1" });
    expect(summarise(event({ ...over }))).toBe("Restored VM 104, overwriting what is there");
  });
  it("names pruning and bulk actions for what they are", () => {
    const prune = describePve("DELETE", ["nodes", "pve", "storage", "tank", "prunebackups"], { vmid: "101" });
    expect([prune.action, summarise(event({ ...prune }))]).toEqual(["backup.prune", "Removed old backups on storage tank"]);
    const bulk = describePve("POST", ["cluster", "bulk-action", "guest", "shutdown"], { vms: "101,102" });
    expect([bulk.action, summarise(event({ ...bulk }))]).toEqual(["cluster.bulk", "Asked several guests to shutdown (101,102)"]);
  });
  it("drops characters that hide or turn text around", () => {
    expect(capValue("web\u202egnp.exe\u200b")).toBe("web gnp.exe");
  });
  it("does not repeat a host named like its node", () => {
    expect(summarise(event({ action: "node.reboot", node: "proxmox", host: "proxmox", hostName: "proxmox" }))).toBe("Rebooted node proxmox");
    expect(summarise(event({ action: "node.reboot", node: "pve1", hostName: "office" }))).toBe("Rebooted node pve1 on office");
  });
  it("covers sign-in, consoles, alerts and settings", () => {
    expect(summarise(event({ kind: "auth", action: "signin", fields: { method: "password+2fa" } }))).toBe("Signed in with password and code");
    expect(summarise(event({ kind: "auth", action: "signin", ok: false, ip: "10.0.0.9", fields: { method: "password" } }))).toBe(
      "Failed sign-in with password from 10.0.0.9",
    );
    expect(summarise(event({ kind: "auth", action: "signout" }))).toBe("Signed out");
    expect(summarise(event({ kind: "auth", action: "passkey.add", fields: { name: "Pixel" } }))).toBe("Added a passkey “Pixel”");
    expect(summarise(event({ kind: "console", action: "console.open", node: "proxmox", hostName: "proxmox", fields: { term: "node" } }))).toBe("Opened a shell on proxmox");
    expect(summarise(event({ kind: "console", action: "console.close", node: "proxmox", hostName: "proxmox", fields: { term: "node" }, durationS: 5 }))).toBe(
      "Closed a shell on proxmox after 5 s",
    );
    expect(summarise(event({ kind: "console", action: "console.close", node: "pve", hostName: "home", fields: { term: "upgrade" }, durationS: 125 }))).toBe(
      "Closed the upgrade terminal on pve on home after 2 min",
    );
    expect(summarise(event({ kind: "alert", action: "alert.snooze", host: "h", fields: { alert: "Storage local-lvm 91% full", duration: "1h" } }))).toBe(
      "Snoozed alert “Storage local-lvm 91% full” for 1h on h",
    );
    expect(summarise(event({ kind: "settings", action: "settings.alerts", fields: { keys: "quietHours" } }))).toBe("Changed alert settings (quietHours)");
    expect(summarise(event({ action: "wol.send", hostName: "office" }))).toBe("Sent Wake-on-LAN to office");
    expect(summarise(event({ kind: "config", action: "pve.write", method: "PUT", path: "cluster/options" }))).toBe("PUT cluster/options");
  });
  it("formats durations", () => {
    expect(formatDuration(42)).toBe("42 s");
    expect(formatDuration(3600 + 300)).toBe("1 h 5 min");
  });
});

describe("redaction", () => {
  it("never keeps a secret-looking key, even when a caller lists it", () => {
    const params = { password: "p", code: "123456", tokenSecret: "t", response: "r", snapname: "ok" };
    expect(pickFields(params, ["password", "code", "tokenSecret", "response", "snapname"])).toEqual({ snapname: "ok" });
  });
  it("does not list secret keys in the PVE allow-list", () => {
    const kept = Object.values(PVE_ACTION_FIELDS).flat();
    for (const k of ["password", "cipassword", "sshkeys", "code", "tokenSecret", "response", "description", "notes"]) expect(kept).not.toContain(k);
  });
  it("caps values and drops objects", () => {
    expect(String(capValue("x".repeat(500))).length).toBe(MAX_VALUE);
    expect(capValue({ a: 1 })).toBeUndefined();
    expect(capValue("a\u0000b\nc")).toBe("a b c");
  });
  it("lists key names only and caps them", () => {
    const many = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`net${i}`, "secret-value"]));
    const keys = changedKeys(many)!;
    expect(keys).toMatch(/, \+14$/);
    expect(keys).not.toContain("secret-value");
  });
  it("accepts UPIDs only", () => {
    expect(asUpid(UPID)).toBe(UPID);
    expect(asUpid("PVE:root@pam:ticket")).toBeUndefined();
    expect(asUpid({ ticket: "x" })).toBeUndefined();
  });
});

describe("device", () => {
  it("names the User-Agent family", () => {
    expect(uaFamily("Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Mobile Safari/537.36")).toBe("Android Chrome");
    expect(uaFamily("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1")).toBe(
      "iPhone Safari",
    );
    expect(uaFamily("Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:132.0) Gecko/20100101 Firefox/132.0")).toBe("Windows Firefox");
    expect(uaFamily(undefined)).toBe("Unknown device");
  });
  it("keeps the session id when the cookie rolls over", () => {
    const key = "k".repeat(64);
    const a = signSession(key, 1000, "password", "sid-1");
    const b = signSession(key, 2000, "password", "sid-1");
    const tag = sessionTag(key, verifySession(key, a, 1000));
    expect(tag).toHaveLength(6);
    expect(sessionTag(key, verifySession(key, b, 2000))).toBe(tag);
    expect(a).not.toContain(tag!);
  });
});

describe("ActivityLog", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "pp-activity-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  });

  it("does not glue the next event onto a line a power cut left unfinished", async () => {
    await writeFile(join(dir, ACTIVITY_FILE), `${JSON.stringify(event({ id: 1 }))}\n{"id":2,"ts"`);
    const log = await ActivityLog.open(dir);
    log.record({ kind: "power", action: "guest.reboot", ok: true });
    await log.flush();
    const again = await ActivityLog.open(dir);
    expect((await again.query({})).events.map((e) => e.action)).toEqual(["guest.reboot", "guest.stop"]);
  });

  it("appends JSON lines with mode 600 and reads them back after a restart", async () => {
    const log = await ActivityLog.open(dir);
    log.record({ kind: "power", action: "guest.start", ok: true });
    log.record({ kind: "power", action: "guest.stop", ok: true });
    await log.flush();
    const file = join(dir, ACTIVITY_FILE);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await readFile(file, "utf8")).trim().split("\n")).toHaveLength(2);
    const again = await ActivityLog.open(dir);
    again.record({ kind: "power", action: "guest.reboot", ok: true });
    const page = await again.query({});
    expect(page.events.map((e) => [e.id, e.action])).toEqual([
      [3, "guest.reboot"],
      [2, "guest.stop"],
      [1, "guest.start"],
    ]);
  });

  it("rotates by size and keeps a fixed number of files", async () => {
    const log = await ActivityLog.open(dir, { maxBytes: 400, keep: 2 });
    for (let i = 0; i < 40; i++) {
      log.record({ kind: "config", action: "pve.write", ok: true, path: `nodes/pve/x${i}` });
      await log.flush();
    }
    const files = [ACTIVITY_FILE, `${ACTIVITY_FILE}.1`, `${ACTIVITY_FILE}.2`];
    for (const f of files) {
      const s = await stat(join(dir, f));
      expect(s.size).toBeLessThanOrEqual(400);
      expect(s.mode & 0o777).toBe(0o600);
    }
    await expect(stat(join(dir, `${ACTIVITY_FILE}.3`))).rejects.toThrow();
    const exported = (await new Response((await log.exportStream()).stream).text()).trim().split("\n").map((l) => JSON.parse(l) as ActivityEvent);
    const ids = exported.map((e) => e.id);
    expect(ids).toEqual([...ids].sort((a, b) => a - b));
    expect(ids.at(-1)).toBe(40);
  });

  it("pages newest first, from memory into the files", async () => {
    const log = await ActivityLog.open(dir, { tailSize: 5 });
    for (let i = 1; i <= 23; i++) log.record({ kind: i % 2 ? "power" : "config", action: "pve.write", ok: true, host: i % 3 ? "a" : "b", path: `p${i}` });
    await log.flush();
    const seen: number[] = [];
    let before: number | undefined;
    for (let n = 0; n < 10; n++) {
      const page = await log.query({ limit: 4, before });
      seen.push(...page.events.map((e) => e.id));
      if (page.nextBefore === null) break;
      before = page.nextBefore;
    }
    expect(seen).toEqual(Array.from({ length: 23 }, (_, i) => 23 - i));

    const filtered = await log.query({ kind: "power", host: "a", limit: 100 });
    expect(filtered.events.every((e) => e.kind === "power" && e.host === "a")).toBe(true);
    expect(filtered.events.map((e) => e.id)).toEqual([23, 19, 17, 13, 11, 7, 5, 1]);
    expect((await log.query({ q: "P17" })).events.map((e) => e.id)).toEqual([17]);

    // After a restart only the newest 5 are in memory; older pages still come from disk.
    const again = await ActivityLog.open(dir, { tailSize: 5 });
    const old = await again.query({ before: 4 });
    expect(old.events.map((e) => e.id)).toEqual([3, 2, 1]);
    expect(old.nextBefore).toBeNull();
  });

  it("skips damaged lines and never throws from record", async () => {
    await writeFile(join(dir, ACTIVITY_FILE), 'not json\n{"id":7,"ts":1,"kind":"power","action":"guest.start","ok":true}\n', { mode: 0o600 });
    const warn = vi.fn();
    const log = await ActivityLog.open(dir, { warn });
    expect((await log.query({})).events.map((e) => e.id)).toEqual([7]);
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => log.record({ kind: "power", action: "x", ok: true, fields: cyclic as never })).not.toThrow();
    log.record({ kind: "power", action: "guest.stop", ok: true });
    expect((await log.query({})).events[0]!.id).toBe(9);
  });

  it("reports a write failure once and keeps the event in memory", async () => {
    const warn = vi.fn();
    const log = await ActivityLog.open(join(dir, "sub"), { warn });
    await rm(join(dir, "sub"), { recursive: true });
    await writeFile(join(dir, "sub"), "a file, not a directory");
    log.record({ kind: "power", action: "guest.start", ok: true });
    log.record({ kind: "power", action: "guest.stop", ok: true });
    await log.flush();
    expect(warn).toHaveBeenCalledTimes(1);
    expect((await log.query({})).events).toHaveLength(2);
  });
});

describe("RefusalBudget", () => {
  afterEach(() => void vi.useRealTimers());
  const refused: ActivityInput = { kind: "auth", action: "signin", ok: false };

  it("writes so many per window, then counts, and says how many when the window ends", () => {
    vi.useFakeTimers();
    const events: ActivityInput[] = [];
    const budget = new RefusalBudget({ record: (e) => void events.push(e) });
    for (let i = 0; i < REFUSALS_MAX + 500; i++) budget.record(refused);
    expect(events).toHaveLength(REFUSALS_MAX);
    vi.advanceTimersByTime(REFUSALS_WINDOW_MS);
    expect(events).toHaveLength(REFUSALS_MAX + 1);
    expect(events.at(-1)).toMatchObject({ action: "signin.refused", ok: false, fields: { count: 500 } });
    expect(summarise(event(events.at(-1)!))).toBe("500 more refused sign-in attempts");
    budget.record(refused);
    expect(events).toHaveLength(REFUSALS_MAX + 2);
  });

  it("writes the count with the next event when the timer has not run", () => {
    const events: ActivityInput[] = [];
    const budget = new RefusalBudget({ record: (e) => void events.push(e) });
    for (let i = 0; i <= REFUSALS_MAX; i++) budget.record(refused, 1000);
    budget.record(refused, 1000 + REFUSALS_WINDOW_MS);
    expect(events.slice(REFUSALS_MAX).map((e) => e.action)).toEqual(["signin.refused", "signin"]);
  });
});

/* ---------------------------------------------------------------- through the app */

const SECRETS = ["S3cret-password-xyz", "S3cret-code-123456", "S3cret-token-abc", "S3cret-response-def", "S3cret-cipass", "S3cret-ssh", "S3cret-query", "S3cret-ticket"];

describe("activity through the app", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "pp-activity-app-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  });

  async function setup(extra: Record<string, string> = {}, alerts?: AlertsDep, agentStore?: AgentStore, auth?: AuthStore) {
    const config = loadConfig({
      ...extra,
      PVE_URL: "https://pve.test:8006",
      PVE_TOKEN_ID: "root@pam!test",
      PVE_TOKEN_SECRET: "S3cret-token-abc",
      APP_PASSWORD: "correct horse battery",
      SESSION_SECRET: "0123456789abcdef".repeat(3),
    });
    let answer: unknown = UPID;
    const pve: Pve = {
      request: async (method, path) => {
        if (method === "GET" && path === "cluster/resources") return { status: 200, data: [{ type: "lxc", vmid: 112, name: "media", node: "pve" }] };
        return { status: 200, data: answer };
      },
      ...pveStub("pve"),
    };
    const activity = await ActivityLog.open(dir);
    const app = createApp({
      config,
      hosts: createHostRegistry(config.hosts.map((h) => makeHost(h, { pve, wake: async () => ({ method: "local" }), installSensors: async () => {} }))),
      vnc: async () => ({ id: "0".repeat(32), password: "pw" }),
      distDir: "/nonexistent",
      activity,
      ...(alerts ? { alerts } : {}),
      ...(agentStore ? { agentStore } : {}),
      ...(auth ? { auth } : {}),
    });
    const cookie = `pp_session=${signSession(config.sessionKey, undefined, "password", "dev1")}`;
    const ua = "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Mobile Safari/537.36";
    const send = (method: string, path: string, body?: unknown, withCookie = true) =>
      app.request(
        path,
        {
          method,
          headers: {
            ...(withCookie ? { cookie } : {}),
            "user-agent": ua,
            "x-requested-with": "pocketpve",
            ...(body ? { "content-type": "application/json" } : {}),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        },
        { incoming: { url: path, headers: { "x-forwarded-for": "203.0.113.7" }, socket: { remoteAddress: "127.0.0.1" } } as unknown as IncomingMessage },
      );
    const settle = async (count: number) => {
      await vi.waitFor(async () => expect((await activity.query({ limit: 200 })).events.length).toBeGreaterThanOrEqual(count));
      await activity.flush();
    };
    return { app, config, send, activity, settle, setAnswer: (v: unknown) => (answer = v) };
  }

  it("records a guest action with guest name, UPID, device and session", async () => {
    const { send, activity, settle } = await setup();
    await send("GET", "/api/pve/cluster/resources");
    expect((await send("POST", "/api/pve/nodes/pve/lxc/112/status/stop", {})).status).toBe(200);
    await settle(1);
    const [e] = (await activity.query({})).events;
    expect(e).toMatchObject({
      kind: "power",
      action: "guest.stop",
      ok: true,
      status: 200,
      host: "default",
      guest: { type: "lxc", vmid: 112, name: "media" },
      upid: UPID,
      device: "Android Chrome",
      method: "POST",
      path: "nodes/pve/lxc/112/status/stop",
      summary: "Stopped CT 112 media on pve.test",
    });
    expect(e!.session).toMatch(/^[A-Za-z0-9_-]{6}$/);
  });

  it("names a container backup as one, when the guest list has not been read yet", async () => {
    const { send, activity, settle } = await setup();
    expect((await send("POST", "/api/pve/nodes/pve/vzdump", { vmid: "112" })).status).toBe(200);
    await settle(1);
    expect((await activity.query({})).events[0]).toMatchObject({ guest: { type: "lxc", vmid: 112 }, summary: "Backed up CT 112 media on pve.test" });
  });

  it("never writes secrets or bodies to the log", async () => {
    const { send, activity, settle, setAnswer } = await setup();
    // Secrets in the body, the query string, a non-UPID answer, long and odd allow-listed values.
    setAnswer({ ticket: "S3cret-ticket", password: "S3cret-ticket" });
    await send("POST", `/api/pve/nodes/pve/qemu/101/config?ciuser=S3cret-query`, {
      cipassword: "S3cret-cipass",
      sshkeys: "S3cret-ssh",
      password: "S3cret-password-xyz",
      snapname: `${"a".repeat(200)}S3cret-password-xyz`,
      storage: 12345,
    });
    setAnswer("S3cret-ticket");
    await send("POST", "/api/pve/nodes/pve/qemu/101/termproxy", { password: "S3cret-password-xyz" });
    // Sign-in attempts carry the password, a code and a passkey response.
    await send("POST", "/api/auth/login", { password: "S3cret-password-xyz" }, false);
    await send("POST", "/api/auth/login", { password: "S3cret-password-xyz", code: "S3cret-code-123456" }, false);
    await send("POST", "/api/auth/passkey/login", { response: { id: "S3cret-response-def", response: "S3cret-response-def" } }, false);
    await send("POST", "/api/security/totp/disable", { password: "S3cret-password-xyz" });
    await send("POST", "/api/security/passkeys", { response: "S3cret-response-def", name: "Pixel" });
    await settle(7);
    const text = await readFile(join(dir, ACTIVITY_FILE), "utf8");
    const served = JSON.stringify(await activity.query({ limit: 200 }));
    for (const secret of SECRETS) {
      expect(text).not.toContain(secret);
      expect(served).not.toContain(secret);
    }
    expect(text).not.toContain("correct horse");
    const events = (await activity.query({ limit: 200 })).events;
    const config = events.find((e) => e.action === "guest.config")!;
    expect(config.fields).toMatchObject({ keys: "cipassword, ciuser, password, snapname, sshkeys, storage" });
    expect(config.upid).toBeUndefined();
    const failed = events.filter((e) => e.action === "signin");
    expect(failed.map((e) => [e.ok, e.fields?.method, e.ip])).toEqual([
      [false, "passkey", "203.0.113.7"],
      [false, "password+2fa", "203.0.113.7"],
      [false, "password", "203.0.113.7"],
    ]);
  });

  it("records push devices added and removed with the owner's address, and never an endpoint", async () => {
    const endpoint = "https://fcm.googleapis.com/fcm/send/S3cret-endpoint";
    let devices = [{ id: "d1", device: "iPhone Safari", createdAt: 0 }];
    const alerts = {
      subscribe: async () => ({ ok: true }),
      unsubscribe: async (e: string) => e === endpoint,
      deviceList: (e?: string) => devices.map((d) => ({ ...d, current: e === endpoint })),
      removeDevice: async (id: string) => devices.some((d) => d.id === id),
      removeAllDevices: async () => devices.splice(0).length,
    } as unknown as AlertsDep;
    const { send, activity, settle } = await setup({}, alerts);
    await send("POST", "/api/alerts/push/subscription", { endpoint });
    await send("DELETE", "/api/alerts/push/subscription", { endpoint });
    await send("DELETE", "/api/alerts/push/subscription", { endpoint: "https://fcm.googleapis.com/fcm/send/other" });
    await send("DELETE", "/api/alerts/push/devices/d1");
    await send("DELETE", "/api/alerts/push/devices/nope");
    await send("DELETE", "/api/alerts/push/devices");
    await send("DELETE", "/api/alerts/push/devices"); // nothing left to remove
    await settle(4);
    const events = (await activity.query({})).events.reverse();
    expect(events.map((e) => [e.action, e.summary, e.ip])).toEqual([
      ["push.subscribe", "Turned on push notifications for Android Chrome", "203.0.113.7"],
      ["push.remove", "Turned off push notifications for iPhone Safari", "203.0.113.7"],
      ["push.remove", "Turned off push notifications for iPhone Safari", "203.0.113.7"],
      ["push.remove-all", "Removed all push devices (1)", "203.0.113.7"],
    ]);
    expect(await readFile(join(dir, ACTIVITY_FILE), "utf8")).not.toContain("S3cret");
  });

  it("records the address of what a session does", async () => {
    const { send, activity, settle } = await setup();
    await send("POST", "/api/pve/nodes/pve/lxc/112/status/start", {});
    await send("POST", "/api/auth/logout", {});
    await settle(2);
    expect((await activity.query({})).events.map((e) => e.ip)).toEqual(["203.0.113.7", "203.0.113.7"]);
  });

  it("records a wrong password at the first step of adding a passkey or codes", async () => {
    const { send, activity, settle } = await setup();
    expect((await send("POST", "/api/security/passkeys/options", { password: "nope" })).status).toBe(403);
    expect((await send("POST", "/api/security/totp/setup", { password: "nope" })).status).toBe(403);
    expect((await send("POST", "/api/security/totp/setup", { password: "correct horse battery" })).status).toBe(200);
    await settle(3);
    const { events } = await activity.query({});
    expect(events.map((e) => [e.action, e.ok, e.error])).toEqual([
      ["password.check", true, undefined],
      ["totp.enable", false, "Wrong password"],
      ["passkey.add", false, "Wrong password"],
    ]);
  });

  it("records a right password answered with \"a code is needed\", within the refusals' budget", async () => {
    const auth = AuthStore.memory();
    auth.data.totp = { secret: "JBSWY3DPEHPK3PXP", enabledAt: 1, lastCounter: null };
    const { send, activity, settle } = await setup({}, undefined, undefined, auth);
    const password = "correct horse battery";
    expect((await send("POST", "/api/lock/unlock", { password })).status).toBe(200);
    await settle(1);
    for (let i = 0; i < REFUSALS_MAX * 2; i++) expect((await send("POST", "/api/auth/login", { password }, false)).status).toBe(200);
    await settle(REFUSALS_MAX);
    await new Promise((r) => setTimeout(r, 30));
    const events = (await activity.query({ limit: 200 })).events;
    expect(events).toHaveLength(REFUSALS_MAX);
    expect(events.every((e) => e.action === "password.code-asked" && e.summary === "Right password, code asked" && e.ip === "203.0.113.7")).toBe(true);
    expect(JSON.stringify(events)).not.toContain(password);
  });

  it("records a right password that only led to \"verify first\" or a refusal", async () => {
    const auth = AuthStore.memory();
    auth.data.totp = { secret: "JBSWY3DPEHPK3PXP", enabledAt: 1, lastCounter: null };
    const { send, activity, settle } = await setup({ AUTH_REQUIRE_2FA: "1" }, undefined, undefined, auth);
    const password = "correct horse battery";
    const paths = ["passkeys/options", "totp/setup", "totp/disable", "totp/recovery-codes", "sign-out-others"];
    for (const path of paths) expect((await send("POST", `/api/security/${path}`, { password })).status).toBe(403);
    // Nothing checked, nothing to say.
    expect((await send("POST", "/api/security/sign-out-others", {})).status).toBe(403);
    await settle(paths.length + 1);
    const { events } = await activity.query({});
    expect(events.map((e) => e.action)).toEqual(["signout.others", ...paths.map(() => "password.check")]);
    expect(events.at(-1)).toMatchObject({ kind: "auth", ok: true, summary: "Password entered in Settings" });
    expect(JSON.stringify(events)).not.toContain(password);
  });

  it("records sign-in with the new session, and sign-out", async () => {
    const { send, activity, settle } = await setup();
    const res = await send("POST", "/api/auth/login", { password: "correct horse battery" }, false);
    expect(res.status).toBe(200);
    await send("POST", "/api/auth/logout", {});
    await settle(2);
    const [out, inn] = (await activity.query({})).events;
    expect(out).toMatchObject({ action: "signout", kind: "auth" });
    expect(inn).toMatchObject({ action: "signin", ok: true, fields: { method: "password" }, device: "Android Chrome", ip: "203.0.113.7" });
    expect(inn!.session).toMatch(/^.{6}$/);
  });

  it("does not record unauthenticated writes, reads or rate-limited sign-ins", async () => {
    const { send, activity } = await setup();
    await send("POST", "/api/pve/nodes/pve/lxc/112/status/stop", {}, false);
    await send("GET", "/api/pve/version");
    for (let i = 0; i < 7; i++) await send("POST", "/api/auth/login", { password: "nope" }, false);
    await new Promise((r) => setTimeout(r, 30));
    const events = (await activity.query({ limit: 200 })).events;
    expect(events.every((e) => e.action === "signin")).toBe(true);
    expect(events).toHaveLength(5); // the 6th and 7th were answered 429
  });

  it("cannot be flooded with refused sign-ins, and still records what the owner does", async () => {
    const { send, activity, settle } = await setup({ OIDC_ONLY: "1", OIDC_ISSUER: "https://id.example.com", OIDC_CLIENT_ID: "pp", OIDC_ALLOWED_EMAILS: "a@example.com", OIDC_REDIRECT_URI: "https://pocket.example.com/api/auth/oidc/callback" });
    // This refusal counts against no limiter.
    for (let i = 0; i < REFUSALS_MAX * 3; i++) expect((await send("POST", "/api/auth/login", {}, false)).status).toBe(403);
    await send("POST", "/api/pve/nodes/pve/lxc/112/status/start", {});
    await settle(REFUSALS_MAX + 1);
    const events = (await activity.query({ limit: 200 })).events;
    expect(events.filter((e) => e.action === "signin")).toHaveLength(REFUSALS_MAX);
    expect(events.filter((e) => e.action === "guest.start")).toHaveLength(1);
  });

  it("cannot be flooded with an agent token's refused writes", async () => {
    const agentStore = AgentStore.memory();
    const made = await agentStore.create({ name: "reader", scope: "read", hosts: null, guests: null, ratePerMin: 600, approval: approvalPolicy({}), approvalTimeoutMin: 15, expiresAt: null });
    if ("error" in made) throw new Error(made.error);
    const { app, send, activity, settle } = await setup({}, undefined, agentStore);
    const agent = () =>
      app.request(
        "/api/pve/nodes/pve/lxc/112/status/stop",
        { method: "POST", headers: { authorization: `Bearer ${made.secret}` } },
        { incoming: { url: "/api/pve/nodes/pve/lxc/112/status/stop", headers: {}, socket: { remoteAddress: "10.0.0.9" } } as unknown as IncomingMessage },
      );
    for (let i = 0; i < REFUSALS_MAX * 2; i++) expect((await agent()).status).toBe(403);
    await send("POST", "/api/pve/nodes/pve/lxc/112/status/start", {});
    await settle(REFUSALS_MAX + 1);
    const events = (await activity.query({ limit: 200 })).events;
    expect(events.filter((e) => e.agent === "reader")).toHaveLength(REFUSALS_MAX);
    expect(events.filter((e) => e.action === "guest.start")).toHaveLength(1);
    expect(summarise(event({ kind: "agent", action: "agent.refused", ok: false, agent: "reader", fields: { count: 30 } }))).toBe("30 more refused requests from agent “reader”");
  });

  it("records nothing the session or lock gate refused, and little from a locked device", async () => {
    const { app, config, activity } = await setup();
    // A lock in the cookie and no entry on the server: locked.
    const cookie = `pp_session=${signSession(config.sessionKey, undefined, "password", "dev2", { lock: 5 })}`;
    const post = (path: string, body: unknown = {}) =>
      app.request(path, { method: "POST", headers: { cookie, "x-requested-with": "pocketpve", "content-type": "application/json" }, body: JSON.stringify(body) });
    for (const path of ["/api/security/totp/disable", "/api/alerts/settings", "/api/hosts/default/wake", "/api/pve/nodes/pve/lxc/112/status/stop"])
      expect((await post(path)).status).toBe(423);
    for (let i = 0; i < 5; i++) {
      expect((await post("/api/lock/lock")).status).toBe(200);
      expect((await post("/api/lock/settings", { minutes: 0 })).status).toBe(423);
      expect((await post("/api/lock/settings", { minutes: -3 })).status).toBe(400);
    }
    // A sign-out ends its session, so each needs one of its own to be recorded at all.
    for (let i = 0; i < REFUSALS_MAX * 2; i++) {
      const headers = { cookie: `pp_session=${signSession(config.sessionKey, undefined, "password", `dev${i + 3}`, { lock: 5 })}`, "x-requested-with": "pocketpve" };
      expect((await app.request("/api/auth/logout", { method: "POST", headers })).status).toBe(200);
    }
    await new Promise((r) => setTimeout(r, 30));
    await activity.flush();
    const events = (await activity.query({ limit: 200 })).events;
    expect(events.map((e) => e.action)).toEqual(Array(REFUSALS_MAX).fill("signout"));
  });

  it("says how many devices lost their notifications with them", async () => {
    const alerts = { removeOtherDevices: async () => 2 } as unknown as AlertsDep;
    const { send, activity, settle } = await setup({}, alerts);
    expect((await send("POST", "/api/security/sign-out-others", { password: "correct horse battery" })).status).toBe(200);
    await settle(1);
    const [e] = (await activity.query({})).events;
    expect(e!.summary).toBe("Signed out all other devices, notifications off on 2 devices");
  });

  it("records signing out the other devices", async () => {
    const { send, activity, settle } = await setup();
    expect((await send("POST", "/api/security/sign-out-others", { password: "wrong" })).status).toBe(403);
    expect((await send("POST", "/api/security/sign-out-others", { password: "correct horse battery" })).status).toBe(200);
    await settle(2);
    const events = (await activity.query({ limit: 10 })).events.filter((e) => e.action === "signout.others");
    expect(events.map((e) => [e.kind, e.ok, e.summary]).sort()).toEqual([
      ["auth", false, "Could not sign out other devices"],
      ["auth", true, "Signed out all other devices"],
    ]);
  });

  it("writes a request path on one console line", async () => {
    const { send } = await setup();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect((await send("POST", "/api/%0Aforged%1B%5B2J%E2%80%AE", {}, false)).status).toBe(401);
      expect(warn).toHaveBeenCalledTimes(1);
      const line = String(warn.mock.calls[0]![0]);
      expect(line).toContain("forged");
      expect(line).not.toMatch(/[\x00-\x1f\u202e]/);
    } finally {
      warn.mockRestore();
    }
  });

  it("records Wake-on-LAN, the sensors install and passkey changes", async () => {
    const { send, activity, settle } = await setup();
    expect((await send("POST", "/api/hosts/default/wake", {})).status).toBe(200);
    expect((await send("POST", "/api/host/sensors/install", {})).status).toBe(400); // no SSH target
    await send("POST", "/api/security/passkeys/nope/rename", { name: "Phone" });
    await settle(3);
    const events = (await activity.query({})).events;
    expect(events.map((e) => [e.action, e.kind, e.ok, e.host])).toEqual([
      ["passkey.rename", "auth", false, undefined],
      ["sensors.install", "config", false, "default"],
      ["wol.send", "power", true, "default"],
    ]);
    expect(events[1]!.error).toMatch(/SSH_TARGET/);
    expect(events[2]!.summary).toBe("Sent Wake-on-LAN to pve.test");
  });

  it("serves pages and an export", async () => {
    const { send, settle } = await setup();
    for (let i = 0; i < 5; i++) await send("POST", "/api/pve/nodes/pve/lxc/112/status/start", {});
    await settle(5);
    const first = (await (await send("GET", "/api/activity?limit=2&kind=power")).json()) as { events: ActivityEvent[]; nextBefore: number };
    expect(first.events).toHaveLength(2);
    const next = (await (await send("GET", `/api/activity?limit=10&before=${first.nextBefore}`)).json()) as { events: ActivityEvent[]; nextBefore: number | null };
    expect(next.events).toHaveLength(3);
    expect(next.nextBefore).toBeNull();
    const exp = await send("GET", "/api/activity/export");
    expect(exp.headers.get("content-type")).toContain("application/x-ndjson");
    expect((await exp.text()).trim().split("\n")).toHaveLength(5);
    expect((await send("GET", "/api/activity", undefined, false)).status).toBe(401);
  });
});

describe("ACTIVITY_LOG", () => {
  const env = {
    PVE_URL: "https://pve.test:8006",
    PVE_TOKEN_ID: "root@pam!test",
    PVE_TOKEN_SECRET: "secret",
    APP_PASSWORD: "correct horse battery",
    SESSION_SECRET: "0123456789abcdef".repeat(3),
  };
  it("is on unless set to 0", () => {
    expect(loadConfig(env).activityLog).toBe(true);
    expect(loadConfig({ ...env, ACTIVITY_LOG: "" }).activityLog).toBe(true);
    expect(loadConfig({ ...env, ACTIVITY_LOG: "0" }).activityLog).toBe(false);
    expect(loadConfig({ ...env, ACTIVITY_LOG: "off" }).activityLog).toBe(false);
  });
  it("answers an empty, disabled log when off", async () => {
    const config = loadConfig({ ...env, ACTIVITY_LOG: "0" });
    const pve = { request: async () => ({ status: 200, data: null }), websocket: () => { throw new Error("x"); }, localNode: async () => "pve", close: async () => {} } as Pve;
    const app = createApp({ config, hosts: createHostRegistry(config.hosts.map((h) => makeHost(h, { pve }))), vnc: async () => ({ id: "", password: "" }), distDir: "/x", activity: null });
    const res = await app.request("/api/activity", { headers: { cookie: `pp_session=${signSession(config.sessionKey)}` } });
    expect(await res.json()).toEqual({ enabled: false, events: [], nextBefore: null });
  });
});
