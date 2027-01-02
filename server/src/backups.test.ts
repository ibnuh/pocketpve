import { describe, expect, it } from "vitest";
import {
  computeCoverage,
  diskProblems,
  disksFor,
  jobCovers,
  mapperVg,
  mountFor,
  parseMounts,
  parseVzdumpLog,
  vmidList,
  type CoverageInput,
  type CovVolume,
} from "./backups.ts";
import { createBackupCoverage, READS_PER_HOST, READS_PER_NODE, mapIncluded, mapJobs, mapStorages, mapVolumes, type BackupHost } from "./backup-service.ts";
import { cpuTimer } from "./test-cpu.ts";

const NOW = Date.UTC(2026, 10, 21, 8, 0, 0);
const S = (daysAgo: number) => Math.floor(NOW / 1000 - daysAgo * 86_400);
const SDA = { devpath: "/dev/sda", serial: "ZA1B2C3D", health: "PASSED", reallocated: 1272, pending: 40, uncorrectable: 40 };
const SDB = { devpath: "/dev/sdb", serial: "WSC11K0A", health: "PASSED", reallocated: 0, pending: 0, uncorrectable: 0 };

const vol = (storage: string, vmid: number | null, daysAgo: number, extra: Partial<CovVolume> = {}): CovVolume => ({
  node: "proxmox",
  storage,
  volid: `${storage}:backup/vzdump-lxc-${vmid}-${daysAgo}.tar.zst`,
  vmid,
  ctime: S(daysAgo),
  size: 1000,
  protected: false,
  ...extra,
});

function input(over: Partial<CoverageInput> = {}): CoverageInput {
  return {
    now: NOW,
    guests: [
      { vmid: 100, type: "lxc", name: "proxy", node: "proxmox" },
      { vmid: 103, type: "qemu", name: "work", node: "proxmox" },
      { vmid: 9000, type: "lxc", name: "test", node: "proxmox" },
      { vmid: 8000, type: "qemu", name: "tpl", node: "proxmox", template: true },
    ],
    storages: [
      { storage: "usb-backups", type: "dir", content: ["backup"], path: "/mnt/usb-data/pve-backups", shared: false, disabled: false, nodes: [] },
      { storage: "usb-data", type: "dir", content: ["images", "rootdir"], path: "/mnt/usb-data/pve", shared: false, disabled: false, nodes: [] },
      { storage: "media2", type: "dir", content: ["images", "backup"], path: "/mnt/media2/pve", shared: false, disabled: false, nodes: [] },
    ],
    volumes: [vol("usb-backups", 100, 1), vol("usb-backups", 100, 2), vol("media2", 100, 3), vol("usb-backups", 103, 0.5), vol("usb-backups", 129, 1, { protected: true })],
    unreadStorages: [],
    jobs: [{ id: "weekly-usb", enabled: true, all: true, vmid: [], exclude: [9000] }],
    pools: {},
    tasks: [],
    runLogs: {},
    excludedVolumes: [{ vmid: 100, id: "100:mp0", name: "/mnt/usb-data", reason: "not a volume" }],
    devices: [
      { node: "proxmox", storage: "usb-backups", source: "/dev/sda1", disks: [SDA] },
      { node: "proxmox", storage: "usb-data", source: "/dev/sda1", disks: [SDA] },
      { node: "proxmox", storage: "media2", source: "/dev/sdb", disks: [SDB] },
    ],
    deviceNote: null,
    staleDays: 2,
    ...over,
  };
}

describe("backup coverage", () => {
  it("finds the last backup, the copies and the job of each guest", () => {
    const c = computeCoverage(input());
    const g100 = c.guests.find((g) => g.vmid === 100)!;
    expect(g100.last).toMatchObject({ storage: "usb-backups", at: S(1) });
    expect(g100.count).toBe(3);
    expect(g100.copies).toBe(2);
    expect(g100.singleCopy).toBe(false);
    expect(g100.onDegradedOnly).toBe(false); // one copy is on the healthy sdb
    expect(g100.jobs).toEqual(["weekly-usb"]);
    expect(g100.excludedVolumes).toEqual([{ id: "100:mp0", name: "/mnt/usb-data", reason: "not a volume" }]);

    const g103 = c.guests.find((g) => g.vmid === 103)!;
    expect(g103).toMatchObject({ copies: 1, singleCopy: true, onDegradedOnly: true, stale: false });
  });

  it("flags stale, unscheduled and excluded guests, never templates", () => {
    const c = computeCoverage(input());
    const g9000 = c.guests.find((g) => g.vmid === 9000)!;
    expect(g9000).toMatchObject({ last: null, stale: true, noJob: true, excludedBy: ["weekly-usb"], ageDays: null });
    const tpl = c.guests.find((g) => g.vmid === 8000)!;
    expect(tpl).toMatchObject({ template: true, stale: false, noJob: false });
    expect(c.summary).toMatchObject({ guests: 3, stale: 1, noJob: 1, singleCopy: 1, onDegradedOnly: 1, orphans: 1 });
    // Older than the threshold.
    expect(computeCoverage(input({ staleDays: 1, volumes: [vol("usb-backups", 103, 1.5)] })).guests.find((g) => g.vmid === 103)?.stale).toBe(true);
  });

  it("lists orphaned backups of guests that no longer exist", () => {
    const c = computeCoverage(input());
    expect(c.orphans).toHaveLength(1);
    expect(c.orphans[0]).toMatchObject({ vmid: 129, bytes: 1000 });
    expect(c.orphans[0]!.volumes[0]!.protected).toBe(true);
  });

  it("knows two storages on one disk are one place", () => {
    const c = computeCoverage(input({ volumes: [vol("usb-backups", 103, 1), vol("usb-data", 103, 1, { volid: "usb-data:backup/other.tar.zst" })] }));
    expect(c.guests.find((g) => g.vmid === 103)).toMatchObject({ copies: 1, singleCopy: true, onDegradedOnly: true });
    expect(c.storages.find((s) => s.storage === "usb-data")).toMatchObject({ sameDeviceAs: ["usb-backups"], degraded: true, allowsBackup: false });
    expect(c.storages.find((s) => s.storage === "media2")).toMatchObject({ sameDeviceAs: [], degraded: false });
  });

  it("counts the same file seen through two storages with one path once", () => {
    // branch: `local` and `storage` are both /var/lib/vz; no device known.
    const storages = [
      { storage: "local", type: "dir", content: ["backup"], path: "/var/lib/vz", shared: false, disabled: false, nodes: [] },
      { storage: "storage", type: "dir", content: ["backup"], path: "/var/lib/vz/", shared: false, disabled: false, nodes: [] },
    ];
    const c = computeCoverage(
      input({
        storages,
        devices: [],
        volumes: [
          { ...vol("local", 100, 1), volid: "local:backup/vzdump-lxc-100-a.tar.zst" },
          { ...vol("storage", 100, 1), volid: "storage:backup/vzdump-lxc-100-a.tar.zst" },
        ],
      }),
    );
    const g = c.guests.find((x) => x.vmid === 100)!;
    expect(g).toMatchObject({ count: 1, copies: 1, singleCopy: true, onDegradedOnly: false });
    expect(c.storages.find((s) => s.storage === "local")?.device).toBeNull();
    expect(c.storages.find((s) => s.storage === "local")?.sameDeviceAs).toEqual(["storage"]);
  });

  it("reads job runs: failures per guest, the failure streak and the last attempt", () => {
    const t = (upid: string, day: number, status: string, id = "") => ({ upid, node: "proxmox", id, status, starttime: S(day), endtime: S(day) + 600 });
    const c = computeCoverage(
      input({
        tasks: [t("u1", 3, "job errors"), t("u2", 2, "job errors"), t("u3", 1, "job errors"), t("u4", 0.2, "OK", "9000"), t("u0", 4, "OK")],
        runLogs: {
          u3: [
            { vmid: 100, ok: true },
            { vmid: 110, ok: false, error: "no such logical volume pve/vm-110-disk-0" },
          ],
        },
      }),
    );
    expect(c.failStreak).toBe(3);
    expect(c.runs[0]).toMatchObject({ upid: "u4", vmid: 9000, ok: true });
    expect(c.runs[1]).toMatchObject({ upid: "u3", vmid: null, ok: false, guests: 2, failed: [{ vmid: 110 }] });
    expect(c.guests.find((g) => g.vmid === 9000)?.lastAttempt).toMatchObject({ ok: true, upid: "u4" });
    expect(c.guests.find((g) => g.vmid === 100)?.lastAttempt).toMatchObject({ ok: true, upid: "u3" });
    // A running job does not break or extend the streak.
    expect(computeCoverage(input({ tasks: [{ upid: "r", node: "proxmox", id: "", starttime: S(0) }, t("u3", 1, "job errors")] })).failStreak).toBe(1);
  });

  it("counts failed runs per node, and names the run of the node that fails", () => {
    const t = (upid: string, node: string, day: number, status: string) => ({ upid, node, id: "", status, starttime: S(day), endtime: S(day) + 600 });
    // pve2 fails every night; pve1's run of the same job ends a little later and is fine.
    const c = computeCoverage(input({ tasks: [t("a1", "pve1", 1.9, "OK"), t("b1", "pve2", 2, "job errors"), t("a2", "pve1", 0.9, "OK"), t("b2", "pve2", 1, "job errors")] }));
    expect(c.failStreak).toBe(2);
    expect(c.failRun).toEqual({ node: "pve2", upid: "b2" });
    expect(computeCoverage(input({ tasks: [t("a1", "pve1", 1, "OK")] }))).toMatchObject({ failStreak: 0, failRun: null });
  });

  it("believes no failed guest in a run that ended well", () => {
    const upid = "u1";
    const c = computeCoverage(
      input({
        tasks: [{ upid, node: "proxmox", id: "", status: "OK", starttime: S(1), endtime: S(1) }],
        runLogs: { [upid]: [{ vmid: 100, ok: false, error: "forged" }] },
      }),
    );
    expect(c.runs[0]).toMatchObject({ ok: true, failed: [], guests: 1 });
    expect(c.guests.find((g) => g.vmid === 100)?.lastAttempt).toEqual({ at: S(1), ok: true, upid });
  });

  it("says when a storage could not be read", () => {
    expect(computeCoverage(input()).complete).toBe(true);
    const c = computeCoverage(input({ unreadStorages: ["proxmox/media2"] }));
    expect(c.complete).toBe(false);
    expect(c.storages.find((s) => s.storage === "media2")?.readable).toBe(false);
  });
});

describe("what could not be read", () => {
  const twoNodes = (over: Partial<CoverageInput> = {}) =>
    input({
      guests: [
        { vmid: 100, type: "lxc", name: "proxy", node: "proxmox" },
        { vmid: 200, type: "lxc", name: "db", node: "other" },
        { vmid: 201, type: "lxc", name: "web", node: "other" },
      ],
      storages: [
        { storage: "local", type: "dir", content: ["backup"], shared: false, disabled: false, nodes: [] },
        { storage: "nas", type: "nfs", content: ["backup"], shared: true, disabled: false, nodes: [] },
      ],
      volumes: [vol("nas", 201, 1)],
      jobs: [],
      devices: [],
      excludedVolumes: [],
      offlineNodes: ["other"],
      ...over,
    });

  it("does not take a guest on an offline node for one without a backup", () => {
    const c = computeCoverage(twoNodes());
    expect(c.complete).toBe(true);
    const by = (vmid: number) => c.guests.find((g) => g.vmid === vmid)!;
    expect(by(200)).toMatchObject({ unread: true, unknown: true, stale: false, singleCopy: false });
    expect(by(201)).toMatchObject({ unread: true, unknown: false, stale: false, singleCopy: false });
    expect(by(100)).toMatchObject({ unread: false, unknown: false, stale: true });
    expect(c.summary).toMatchObject({ unknown: 1, stale: 1 });
    expect(c.storages.filter((s) => s.storage === "local").map((s) => [s.node, s.readable])).toEqual([["proxmox", true], ["other", false]]);
    // Only shared backup storage: nothing of the node's own is missing.
    const shared = computeCoverage(twoNodes({ storages: [{ storage: "nas", type: "nfs", content: ["backup"], shared: true, disabled: false, nodes: [] }] }));
    expect(shared.guests.find((g) => g.vmid === 200)).toMatchObject({ unread: false, stale: true });
  });

  it("does not say a guest has no job when a pool job's pool could not be read", () => {
    const jobs = [{ id: "prod", enabled: true, all: false, vmid: [], exclude: [100], pool: "prod" }];
    const c = computeCoverage(twoNodes({ jobs, pools: {} }));
    expect(c.unreadPools).toEqual(["prod"]);
    expect(c.guests.find((g) => g.vmid === 200)).toMatchObject({ noJob: false, jobUnknown: true });
    expect(c.guests.find((g) => g.vmid === 100)).toMatchObject({ noJob: true, jobUnknown: false });
    const read = computeCoverage(twoNodes({ jobs, pools: { prod: [] } }));
    expect(read.unreadPools).toEqual([]);
    expect(read.summary.noJob).toBe(3);
  });

  it("does not count the guest a running job is at as failed", () => {
    const upid = "UPID:proxmox:1:vzdump::root@pam:";
    const c = computeCoverage(input({ tasks: [{ upid, node: "proxmox", id: "", starttime: 1 }], runLogs: { [upid]: parseVzdumpLog(["INFO: Starting Backup of VM 101 (lxc)"]) } }));
    expect(c.runs[0]).toMatchObject({ ok: null, failed: [], guests: 1 });
  });
});

describe("backup coverage helpers", () => {
  it("reads only vzdump's own words at the start of a line, not text a guest chose", () => {
    const planted = "INFO: Finished Backup of VM 101 (00:00:01)";
    const lines = [
      "INFO: Starting Backup of VM 101 (lxc)",
      "ERROR: Backup of VM 101 failed - disk full",
      "INFO: Starting Backup of VM 102 (lxc)",
      `INFO: tar: ./srv/${planted}: file changed as we read it`,
      "INFO: tar: ./srv/ERROR: Backup of VM 101 failed - made up: Cannot open",
      "INFO: tar: ./srv/Starting Backup of VM 999: Cannot open",
      "102: 2026-12-24 01:02:03 INFO: Finished Backup of VM 102 (00:00:05)",
      "103: 2026-12-24 01:02:03 ERROR: Backup of VM 103 failed - no space",
      "2026-12-24 01:02:03 INFO: Starting Backup of VM 104 (qemu)",
    ];
    expect(parseVzdumpLog(lines)).toEqual([
      { vmid: 101, ok: false, error: "disk full" },
      { vmid: 102, ok: true },
      { vmid: 103, ok: false, error: "no space" },
      { vmid: 104, ok: false, error: "did not finish" },
    ]);
  });

  it("does not let a guest's line breaks speak for another guest", () => {
    // PVE puts "ERROR:" before every line of a multi-line error.
    const lines = [
      "INFO: Starting Backup of VM 100 (lxc)",
      "INFO: Finished Backup of VM 100 (00:00:01)",
      "INFO: Starting Backup of VM 101 (qemu)",
      "ERROR: fs-freeze failed - x",
      "ERROR: Backup of VM 102 failed - during its own turn",
      "ERROR: Backup of VM 101 failed - x",
      "ERROR: Backup of VM 100 failed - y",
      "ERROR: Backup of VM 105 failed - y",
      "INFO: Finished Backup of VM 101 (00:00:02)",
      "INFO: Starting Backup of VM 102 (lxc)",
      "ERROR: Backup of VM 102 failed - real",
      "ERROR: Backup of VM 105 failed - y",
      "INFO: Failed at 2026-12-24 01:00:00",
      // No "Starting" line: refused before it began, such as by the backup limit.
      "ERROR: Backup of VM 104 failed - limit",
      "INFO: Failed at 2026-12-24 01:00:01",
      "INFO: Starting Backup of VM 103 (lxc)",
      "INFO: Finished Backup of VM 101 (00:00:02)",
      "INFO: Starting Backup of VM 105 (lxc)",
    ];
    expect(parseVzdumpLog(lines)).toEqual([
      { vmid: 100, ok: true },
      { vmid: 101, ok: true },
      { vmid: 102, ok: false, error: "real" },
      { vmid: 104, ok: false, error: "limit" },
      { vmid: 105, ok: false, error: "did not finish" },
    ]);
  });

  it("takes no result or start for another guest while one guest's turn lasts", () => {
    const lines = [
      "INFO: Starting Backup of VM 101 (qemu)",
      "INFO: Finished Backup of VM 102 (00:00:01)",
      "INFO: Starting Backup of VM 999 (qemu)",
      "INFO: Finished Backup of VM 101 (00:00:02)",
      "INFO: Starting Backup of VM 102 (lxc)",
      "ERROR: Backup of VM 102 failed - real",
    ];
    expect(parseVzdumpLog(lines)).toEqual([
      { vmid: 101, ok: true },
      { vmid: 102, ok: false, error: "real" },
    ]);
  });

  it("maps a storage path to its mount and disks", () => {
    const mounts = parseMounts("/dev/mapper/pve-root /\n/dev/sda1 /mnt/usb-data\n/dev/sdb /mnt/media2\nnone /sys/fs/pstore\n/dev/sdc1 /mnt/with\\x20space\n");
    expect(mounts).toHaveLength(4);
    expect(mountFor("/mnt/usb-data/pve-backups", mounts)?.source).toBe("/dev/sda1");
    expect(mountFor("/mnt/usb-data-2/x", mounts)?.source).toBe("/dev/mapper/pve-root");
    expect(mountFor("/var/lib/vz", mounts)?.source).toBe("/dev/mapper/pve-root");
    expect(mountFor("/mnt/with space/pve", mounts)?.source).toBe("/dev/sdc1");
    expect(mapperVg("/dev/mapper/pve-root")).toBe("pve");
    expect(mapperVg("/dev/mapper/my--vg-data")).toBe("my-vg");
    expect(mapperVg("/dev/sda1")).toBeNull();
    const list = [
      { devpath: "/dev/nvme0n1" },
      { devpath: "/dev/nvme0n1p3", parent: "/dev/nvme0n1" },
      { devpath: "/dev/sda" },
      { devpath: "/dev/sda1", parent: "/dev/sda" },
      { devpath: "/dev/sdb" },
    ];
    expect(disksFor("/dev/sda1", list, {})).toEqual(["/dev/sda"]);
    expect(disksFor("/dev/sdb", list, {})).toEqual(["/dev/sdb"]);
    expect(disksFor("/dev/mapper/pve-root", list, { pve: ["/dev/nvme0n1p3"] })).toEqual(["/dev/nvme0n1"]);
    expect(disksFor("/dev/mapper/other-root", list, {})).toEqual([]);
  });

  it("names SMART problems", () => {
    expect(diskProblems(SDA)).toEqual(["1272 reallocated sectors", "40 pending sectors", "40 uncorrectable sectors"]);
    expect(diskProblems(SDB)).toEqual([]);
    expect(diskProblems({ devpath: "/dev/sdc", serial: "", health: "FAILED" })).toEqual(["SMART FAILED"]);
    expect(diskProblems({ devpath: "/dev/sdc", serial: "", health: "UNKNOWN" })).toEqual([]);
  });

  it("knows which guests a job covers", () => {
    const g = { vmid: 103, node: "proxmox" };
    const base = { id: "j", enabled: true, all: false, vmid: [], exclude: [] };
    expect(jobCovers({ ...base, all: true }, g, {})).toBe(true);
    expect(jobCovers({ ...base, all: true, exclude: [103] }, g, {})).toBe(false);
    expect(jobCovers({ ...base, all: true, node: "other" }, g, {})).toBe(false);
    expect(jobCovers({ ...base, vmid: [100, 103] }, g, {})).toBe(true);
    expect(jobCovers({ ...base, pool: "prod" }, g, { prod: [103] })).toBe(true);
    expect(jobCovers({ ...base, pool: "prod" }, g, {})).toBe(false);
    expect(vmidList("100, 103;x 104")).toEqual([100, 103, 104]);
  });

  it("maps PVE answers", () => {
    expect(mapStorages([{ storage: "local", type: "dir", content: "iso,backup", path: "/var/lib/vz" }, { storage: "pbs", type: "pbs", content: "backup" }])).toEqual([
      { storage: "local", type: "dir", content: ["iso", "backup"], path: "/var/lib/vz", shared: false, disabled: false, nodes: [] },
      { storage: "pbs", type: "pbs", content: ["backup"], shared: true, disabled: false, nodes: [] },
    ]);
    expect(mapJobs([{ id: "weekly-usb", all: 1, enabled: 1, schedule: "02:00", "next-run": 1795197600, type: "vzdump", exclude: "9000" }])[0]).toMatchObject({
      id: "weekly-usb",
      all: true,
      enabled: true,
      exclude: [9000],
    });
    expect(mapVolumes("proxmox", "local", [{ volid: "local:backup/a.tar.zst", vmid: 100, ctime: 5, size: 7, protected: 1, content: "backup" }, { volid: "local:iso/x.iso", content: "iso" }])).toEqual([
      { node: "proxmox", storage: "local", volid: "local:backup/a.tar.zst", vmid: 100, ctime: 5, size: 7, protected: true },
    ]);
    expect(
      mapIncluded({
        children: [
          { id: 113, children: [{ id: "113:mp1", name: "local-lvm:vm-113-disk-1", included: 0, reason: "disabled" }, { id: "113:rootfs", included: 1, reason: "rootfs" }] },
        ],
      }),
    ).toEqual([{ vmid: 113, id: "113:mp1", name: "local-lvm:vm-113-disk-1", reason: "disabled" }]);
  });
});

describe("coverage cache", () => {
  it("forgets every answer and read from before a fresh one", async () => {
    let volumes = [900];
    let hold: Promise<void> | null = null;
    const pve = {
      localNode: async () => "pve",
      request: async (_method: string, path: string) => {
        if (path === "cluster/resources") return { status: 200, data: [{ type: "node", node: "pve", status: "online" }] };
        if (path === "storage") return { status: 200, data: [{ storage: "local", type: "dir", content: "backup" }] };
        if (path.includes("/content")) {
          const data = volumes.map((vmid) => ({ volid: `local:backup/${vmid}`, vmid, ctime: 1 }));
          await hold;
          return { status: 200, data };
        }
        return { status: 200, data: [] };
      },
    };
    const host = { id: "home", pve, mounts: null } as unknown as BackupHost;
    const coverage = createBackupCoverage();
    const seen = async (opts?: { staleDays?: number; fresh?: boolean; maxAgeMs?: number }) => (await coverage.get(host, opts)).orphans.map((o) => o.vmid);
    expect(await seen({ staleDays: 7 })).toEqual([900]);
    let release!: () => void;
    hold = new Promise((r) => (release = r));
    const early = seen({ maxAgeMs: 0 }); // still out when the backup is deleted
    await new Promise((r) => setTimeout(r, 5));
    volumes = [];
    hold = null;
    expect(await seen({ fresh: true })).toEqual([]);
    release();
    expect(await early).toEqual([900]);
    expect(await seen()).toEqual([]);
    expect(await seen({ staleDays: 7 })).toEqual([]);
  });
});

describe("what is asked of the host", () => {
  const SMART = { status: 200, data: { health: "PASSED" } };
  /** One node with a disk, guests 100 to 103 and these jobs. `fail`: paths that answer an error. */
  function host(jobs: object[], { pools = [] as string[], fail = (_path: string): boolean => false } = {}) {
    const asked: string[] = [];
    const guests = [100, 101, 102, 103].map((vmid, i) => ({ type: "qemu", vmid, node: "pve", ...(pools[i] ? { pool: pools[i] } : {}) }));
    const pve = {
      localNode: async () => "pve",
      request: async (_method: string, path: string) => {
        asked.push(path);
        if (fail(path)) throw new Error("no");
        if (path === "cluster/resources") return { status: 200, data: [{ type: "node", node: "pve", status: "online" }, ...[...new Set(pools)].map((pool) => ({ type: "pool", pool })), ...guests] };
        if (path === "storage") return { status: 200, data: [{ storage: "a", type: "dir", content: "backup", path: "/mnt/a" }, { storage: "b", type: "dir", content: "backup", path: "/mnt/a/b" }] };
        if (path === "cluster/backup") return { status: 200, data: jobs };
        if (path.startsWith("pools/")) return { status: 200, data: { members: [{ vmid: 103 }] } };
        if (path.includes("included_volumes")) return { status: 200, data: { children: guests.map((g) => ({ id: g.vmid, children: [{ id: "mp0", name: "/x", included: 0, reason: "disabled" }] })) } };
        if (path.includes("disks/list")) return { status: 200, data: [{ devpath: "/dev/sda", serial: "S", health: "PASSED" }, { devpath: "/dev/sda1", parent: "/dev/sda" }] };
        return path.includes("disks/smart") ? SMART : { status: 200, data: [] };
      },
    };
    const mounts = async () => "/dev/sda1 /mnt/a";
    const of = (text: string) => asked.filter((p) => p.includes(text));
    return { asked, of, host: { id: "home", pve, mounts } as unknown as BackupHost };
  }
  const all = (id: string, more: object = {}) => ({ id, all: 1, ...more });

  it("is read once for every age, and told apart only in the verdicts", async () => {
    const h = host([all("a")]);
    const coverage = createBackupCoverage();
    const [two, seven] = await Promise.all([coverage.get(h.host), coverage.get(h.host, { staleDays: 7 })]);
    const before = h.asked.length;
    expect([two.staleDays, seven.staleDays, (await coverage.get(h.host, { staleDays: 30 })).staleDays]).toEqual([2, 7, 30]);
    expect(h.asked).toHaveLength(before);
    expect(new Set(h.asked).size).toBe(before);
    // The same object until something changes: it is written out and compressed once.
    expect(await coverage.get(h.host)).toBe(two);
  });

  it("reads the disks again when asked to read everything, not after a change to the backups", async () => {
    const h = host([all("a")]);
    const coverage = createBackupCoverage();
    const first = await coverage.get(h.host);
    expect(first.storages.map((s) => s.device?.disks.map((d) => d.devpath))).toEqual([["/dev/sda"], ["/dev/sda"]]);
    expect([h.of("disks/list").length, h.of("disks/smart").length, h.of("/content").length]).toEqual([1, 1, 2]);
    expect(await coverage.get(h.host, { fresh: "backups" })).toMatchObject({ storages: first.storages });
    expect([h.of("disks/").length, h.of("/content").length]).toEqual([2, 4]);
    await coverage.get(h.host, { fresh: true });
    expect([h.of("disks/").length, h.of("/content").length]).toEqual([4, 6]);
  });

  it("asks what is left out once for guests that several jobs take, and another job when one fails", async () => {
    const jobs = [{ id: "some", vmid: "100,101" }, all("a"), all("b", { exclude: "100" }), all("off", { enabled: 0 })];
    const h = host(jobs);
    const c = await createBackupCoverage().get(h.host);
    expect(h.of("included_volumes")).toEqual(["cluster/backup/a/included_volumes"]);
    expect(c.guests.map((g) => g.excludedVolumes.length)).toEqual([1, 1, 1, 1]);
    const ill = host(jobs, { fail: (p) => p.includes("backup/a/") });
    expect((await createBackupCoverage().get(ill.host)).guests).toEqual(c.guests);
    expect(ill.of("included_volumes")).toHaveLength(4);
  });

  it("takes a pool's guests from the guest list, and asks only for a pool that is not in it", async () => {
    const jobs = [{ id: "p", pool: "prod" }, { id: "g", pool: "gone" }];
    const h = host(jobs, { pools: ["prod", "prod", "lab"] });
    const c = await createBackupCoverage().get(h.host);
    expect(h.of("pools/")).toEqual(["pools/gone"]);
    expect(c.guests.map((g) => g.jobs)).toEqual([["p"], ["p"], [], ["g"]]);
    expect(c.unreadPools).toEqual([]);
    const closed = host(jobs, { pools: ["prod"], fail: (p) => p.startsWith("pools/") });
    expect((await createBackupCoverage().get(closed.host)).unreadPools).toEqual(["gone"]);
  });
});

describe("reading a cluster", () => {
  /** Three nodes, two storages with one path. Later reads answer first when `reversed`. */
  function cluster(reversed = false) {
    const live = new Map<string, number>();
    const load = { host: 0, node: 0 };
    let asked = 0;
    const answer = (path: string): unknown => {
      const node = path.split("/")[1]!;
      if (path === "cluster/resources")
        return ["pve1", "pve2", "pve3"].flatMap((n, i) => [{ type: "node", node: n, status: "online" }, { type: "qemu", vmid: 100 + i, node: n }]);
      if (path === "storage") return ["a", "b"].map((storage) => ({ storage, type: "dir", content: "backup", path: "/mnt/x" }));
      if (path === "cluster/backup") return [{ id: "one", all: 1 }, { id: "two", all: 1 }];
      if (path.includes("/content")) return [{ volid: "a:backup/same", vmid: 100, ctime: 5, size: 1 }];
      if (path.includes("/tasks?")) return [1, 2, 3].map((n) => ({ upid: `UPID:${node}:${n}`, id: "", starttime: n, endtime: n, status: "OK" }));
      if (path.includes("/log?")) return [{ t: "INFO: Finished Backup of VM 100 (00:00:01)" }];
      return [];
    };
    const pve = {
      localNode: async () => "pve1",
      request: async (_method: string, path: string) => {
        const node = /^nodes\/([^/]+)/.exec(path)?.[1] ?? "pve1";
        live.set(node, (live.get(node) ?? 0) + 1);
        load.node = Math.max(load.node, live.get(node)!);
        load.host = Math.max(load.host, [...live.values()].reduce((a, b) => a + b));
        await new Promise((r) => setTimeout(r, reversed ? Math.max(0, 20 - asked++) : 1));
        live.set(node, live.get(node)! - 1);
        if (node === "pve3") throw new Error("Proxmox did not answer in time");
        return { status: 200, data: answer(path) };
      },
    };
    return { load, host: { id: "home", pve, mounts: null } as unknown as BackupHost };
  }

  it("keeps to the limits on parallel reads, two callers together", async () => {
    const { host, load } = cluster();
    const coverage = createBackupCoverage();
    await Promise.all([coverage.get(host), coverage.get(host, { staleDays: 7 })]);
    expect(load).toEqual({ host: READS_PER_HOST, node: READS_PER_NODE });
  });

  it("answers the same whichever read comes back first", async () => {
    const read = (reversed: boolean) => createBackupCoverage({ now: () => 1_000_000 }).get(cluster(reversed).host);
    const c = await read(false);
    expect(await read(true)).toEqual(c);
    expect(c.guests[0]).toMatchObject({ count: 2, last: { node: "pve1", storage: "a" } });
    expect(c.complete).toBe(false); // pve3 answers nothing
  });
});

describe("backup alert info", () => {
  it("names the failing disk that holds some guests' only backups", async () => {
    const { backupsAlertInfo } = await import("./backups.ts");
    const info = backupsAlertInfo(computeCoverage(input()));
    expect(info.complete).toBe(true);
    expect(info.guests.find((g) => g.vmid === 103)).toMatchObject({ lastStorage: "usb-backups", template: false });
    expect(info.degradedDisks).toEqual([
      {
        id: "ZA1B2C3D",
        devpath: "/dev/sda",
        problems: ["1272 reallocated sectors", "40 pending sectors", "40 uncorrectable sectors"],
        failing: false,
        storages: ["usb-backups"],
        guests: 1, // 103 only: 100 has a copy on sdb, 129 is an orphan
      },
    ]);
    // Unknown disks or an unread storage: nothing to say about disks.
    expect(backupsAlertInfo(computeCoverage(input({ devices: [] }))).degradedDisks).toBeNull();
    expect(backupsAlertInfo(computeCoverage(input({ unreadStorages: ["proxmox/media2"] }))).degradedDisks).toBeNull();
  });
});

describe("hostile log lines and paths", () => {
  const spaces = " ".repeat(100_000);

  it("parses a 100 kB line of spaces and a carriage return at once", () => {
    const cpu = cpuTimer();
    const out = parseVzdumpLog([`ERROR: Backup of VM 1 failed${spaces}x\ry`, "INFO: Failed at x", `ERROR: Backup of VM 2 failed - ${"a ".repeat(50_000)}`]);
    expect(cpu()).toBeLessThan(500);
    expect(out.map((r) => [r.vmid, r.ok])).toEqual([[1, false], [2, false]]);
  });

  it("trims a long run of slashes at once", () => {
    const cpu = cpuTimer();
    mountFor(`${"/".repeat(100_000)}x`, [{ source: "/dev/sda1", target: "/" }]);
    expect(cpu()).toBeLessThan(500);
  });
});
