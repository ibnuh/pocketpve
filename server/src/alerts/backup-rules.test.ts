import { describe, expect, it } from "vitest";
import { evaluate, muteLabel, muteSubject } from "./engine.ts";
import { applySettingsPatch, normalizeSettings } from "./settings.ts";
import { DEFAULT_SETTINGS, emptyState } from "./types.ts";
import type { AlertSettings, BackupsInfo, EngineState, Notification, Snapshot, TaskInfo } from "./types.ts";

const T0 = Date.UTC(2026, 10, 21, 8, 0, 0);
const MIN = 60_000;
const DAY_S = 86_400;
const nowS = () => Math.floor(T0 / 1000);

const info = (over: Partial<BackupsInfo> = {}): BackupsInfo => ({
  complete: true,
  guests: [
    { type: "lxc", vmid: 100, name: "proxy", template: false, lastAt: nowS() - 0.5 * DAY_S, lastStorage: "usb-backups" },
    { type: "qemu", vmid: 106, name: "files", template: false, lastAt: nowS() - 3.2 * DAY_S, lastStorage: "usb-backups" },
    { type: "lxc", vmid: 9000, name: "test", template: false, lastAt: null, lastStorage: null },
    { type: "qemu", vmid: 8000, name: "tpl", template: true, lastAt: null, lastStorage: null },
  ],
  degradedDisks: [
    {
      id: "ZA1B2C3D",
      devpath: "/dev/sda",
      model: "EXAMPLE-8TB",
      problems: ["1272 reallocated sectors", "40 pending sectors"],
      failing: false,
      storages: ["usb-backups"],
      guests: 27,
    },
  ],
  ...over,
});

function harness(settings: AlertSettings = DEFAULT_SETTINGS) {
  let state: EngineState = emptyState();
  let now = T0;
  return {
    get state() {
      return state;
    },
    check(backups: BackupsInfo | null, tasks: TaskInfo[] | null = null, jobRuns: Snapshot["jobRuns"] = null): Notification[] {
      now += MIN;
      const snap: Snapshot = { now, pve: { ok: true, guests: [], storages: [], tasks, disks: null }, temps: null, backups, jobRuns };
      const r = evaluate(state, snap, settings, "proxmox");
      state = r.state;
      return r.notifications;
    },
    open: () => state.alerts.filter((a) => a.resolvedAt === null),
  };
}

describe("guest not backed up in N days", () => {
  it("warns about stale and missing backups, never templates", () => {
    const h = harness();
    const notes = h.check(info());
    expect(notes.map((n) => n.title).sort()).toEqual(
      ["Only backups of 27 guests are on failing disk sda", "files not backed up in 3 days", "test has no backup"].sort(),
    );
    const files = h.open().find((a) => a.rule === "backupAge" && a.key === "backupage:qemu/106")!;
    expect(files).toMatchObject({ severity: "warning", url: "/backups" });
    expect(files.body).toBe("The newest backup of files (VM 106) is 3 days old, on usb-backups (alert after 2 days).");
    expect(muteSubject(files)).toBe("qemu/106");
    expect(muteLabel(files)).toBe("files");
    expect(h.check(info())).toEqual([]); // the same again: no push
  });

  it("clears after two good checks, holds while a storage is unreadable or not looked at", () => {
    const h = harness({ ...DEFAULT_SETTINGS, backupDegraded: { enabled: false } });
    h.check(info());
    expect(h.open()).toHaveLength(2);
    const fresh = info({ guests: info().guests.map((g) => ({ ...g, lastAt: nowS() })) });
    h.check(null); // not read this time
    h.check({ ...fresh, complete: false });
    h.check({ ...fresh, complete: false });
    expect(h.open()).toHaveLength(2);
    h.check(fresh);
    expect(h.open()).toHaveLength(2);
    h.check(fresh);
    expect(h.open()).toHaveLength(0);
  });

  it("goes out like any alert, and its clears reach channels that want resolves", () => {
    let state: EngineState = emptyState();
    const settings = { ...DEFAULT_SETTINGS, backupDegraded: { enabled: false } };
    const fresh = info({ guests: info().guests.map((g) => ({ ...g, lastAt: nowS() })) });
    const snap = (now: number, backups: BackupsInfo): Snapshot => ({ now, pve: { ok: true, guests: [], storages: [], tasks: null, disks: null }, temps: null, backups });
    let r = evaluate(state, snap(T0, info()), settings, "proxmox");
    expect(r.notifications.map((n) => n.kind)).toEqual(["open", "open"]);
    state = r.state;
    r = evaluate(state, snap(T0 + MIN, fresh), settings, "proxmox");
    state = r.state;
    r = evaluate(state, snap(T0 + 2 * MIN, fresh), settings, "proxmox");
    expect(r.notifications).toEqual([]); // notifyResolved is off: no push
    expect(r.quietResolves.map((n) => n.kind)).toEqual(["resolve", "resolve"]);
  });

  it("follows the threshold and can be turned off", () => {
    const h = harness({ ...DEFAULT_SETTINGS, backupAge: { enabled: true, days: 4 }, backupDegraded: { enabled: false } });
    h.check(info());
    expect(h.open().map((a) => a.key)).toEqual(["backupage:lxc/9000"]);
    const off = harness({ ...DEFAULT_SETTINGS, backupAge: { enabled: false, days: 2 }, backupDegraded: { enabled: false } });
    expect(off.check(info())).toEqual([]);
  });

  it("is muted per guest", () => {
    const settings: AlertSettings = {
      ...DEFAULT_SETTINGS,
      backupDegraded: { enabled: false },
      muted: [{ host: "proxmox", rule: "backupAge", subject: "lxc/9000", label: "test", createdAt: 0 }],
    };
    const h = harness(settings);
    h.check(info());
    expect(h.open().map((a) => a.key)).toEqual(["backupage:qemu/106"]);
  });
});

describe("all backups on a degraded disk", () => {
  it("raises one alert per disk, mutable by serial, and clears when a second copy exists", () => {
    const h = harness({ ...DEFAULT_SETTINGS, backupAge: { enabled: false, days: 2 } });
    const [n] = h.check(info());
    expect(n).toMatchObject({ severity: "warning", url: "/backups", title: "Only backups of 27 guests are on failing disk sda" });
    expect(n?.body).toBe("usb-backups is on EXAMPLE-8TB sda (serial ZA1B2C3D): 1272 reallocated sectors, 40 pending sectors. Keep a second copy on another disk.");
    const a = h.open()[0]!;
    expect(muteSubject(a)).toBe("ZA1B2C3D");
    expect(muteLabel(a)).toBe("sda (serial ZA1B2C3D)");
    // Disks unknown this time: held.
    h.check(info({ degradedDisks: null }));
    h.check(info({ degradedDisks: null }));
    expect(h.open()).toHaveLength(1);
    h.check(info({ degradedDisks: [] }));
    h.check(info({ degradedDisks: [] }));
    expect(h.open()).toHaveLength(0);
  });

  it("is critical when SMART health itself fails", () => {
    const h = harness({ ...DEFAULT_SETTINGS, backupAge: { enabled: false, days: 2 } });
    const disk = info().degradedDisks![0]!;
    h.check(info({ degradedDisks: [{ ...disk, failing: true, guests: 1, problems: ["SMART FAILED"] }] }));
    expect(h.open()[0]).toMatchObject({ severity: "critical", title: "Only backups of 1 guest are on failing disk sda" });
  });
});

describe("backup job failed", () => {
  const run = (day: number, status: string, upid = `UPID:proxmox:1:2:${day}:vzdump::root@pam:`): TaskInfo => ({
    upid,
    type: "vzdump",
    id: "",
    node: "proxmox",
    starttime: nowS() - day * DAY_S,
    endtime: nowS() - day * DAY_S + 1800,
    status,
  });

  it("says how many job runs in a row failed", () => {
    const h = harness({ ...DEFAULT_SETTINGS, backupAge: { enabled: false, days: 2 }, backupDegraded: { enabled: false } });
    h.check(null, [run(5, "OK")]); // baseline
    const notes = h.check(null, [run(5, "OK"), run(3, "job errors"), run(2, "job errors"), run(1, "job errors")]);
    expect(notes.map((n) => n.title)).toEqual([
      "Backup job failed on proxmox",
      "Backup job failed on proxmox, 2 runs in a row",
      "Backup job failed on proxmox, 3 runs in a row",
    ]);
    // Bulk runs stay one alert per run, and cannot be muted (no guest).
    expect(muteSubject(h.open()[0]!)).toBeNull();
  });

  it("counts earlier nights from the coverage's run history when cluster/tasks no longer lists them", () => {
    const h = harness({ ...DEFAULT_SETTINGS, backupAge: { enabled: false, days: 2 }, backupDegraded: { enabled: false } });
    h.check(null, [run(5, "OK")]); // baseline
    const history = [
      { node: "proxmox", starttime: nowS() - 4 * DAY_S, failed: false },
      { node: "proxmox", starttime: nowS() - 3 * DAY_S, failed: true },
      { node: "proxmox", starttime: nowS() - 2 * DAY_S, failed: true },
      { node: "other", starttime: nowS() - 1.5 * DAY_S, failed: false },
    ];
    expect(h.check(null, [run(1, "job errors")], history).map((n) => n.title)).toEqual(["Backup job failed on proxmox, 3 runs in a row"]);
  });
});

describe("backup alert settings", () => {
  it("validates the threshold", () => {
    expect(normalizeSettings({}).backupAge).toEqual({ enabled: true, days: 2 });
    expect(normalizeSettings({}).backupDegraded).toEqual({ enabled: true });
    const ok = applySettingsPatch(DEFAULT_SETTINGS, { backupAge: { days: 7 }, backupDegraded: { enabled: false } });
    expect("settings" in ok && ok.settings.backupAge.days).toBe(7);
    expect("settings" in ok && ok.settings.backupDegraded.enabled).toBe(false);
    expect(applySettingsPatch(DEFAULT_SETTINGS, { backupAge: { days: 0 } })).toEqual({ errors: { "backupAge.days": "must be a whole number from 1 to 60" } });
    expect(applySettingsPatch(DEFAULT_SETTINGS, { muted: [{ host: "proxmox", rule: "backupAge", subject: "qemu/106" }] })).toHaveProperty("settings");
  });
});
