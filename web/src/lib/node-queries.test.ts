import { describe, expect, it } from "vitest";
import {
  appendLog,
  backupSelection,
  certCommonName,
  certTone,
  column,
  daysUntil,
  downsample,
  filterTerms,
  matchesTerms,
  flattenLvm,
  groupIfaces,
  hasKernelUpdate,
  upgradeSummary,
  changelogView,
  hasMetric,
  healthTone,
  isJournalCursor,
  leadingInt,
  LOG_BLOCK,
  logSeverity,
  parseLogLine,
  parseSmartText,
  pruneSummary,
  datesBefore,
  serviceLevel,
  stopIsOneWay,
  smartSummary,
  sortServices,
  splitJournal,
} from "./node-queries.ts";
import type { LogBlock, RrdRow } from "./node-queries.ts";

describe("downsample", () => {
  const rows: RrdRow[] = Array.from({ length: 1440 }, (_, i) => ({ time: 1000 + i * 60, cpu: i % 2 ? 0.2 : 0.4, net: i }));
  it("returns the rows untouched (sorted) when they already fit", () => {
    const few = [{ time: 3, cpu: 1 }, { time: 1, cpu: 2 }];
    expect(downsample(few, 300)).toEqual([{ time: 1, cpu: 2 }, { time: 3, cpu: 1 }]);
  });
  it("averages buckets down to at most max points", () => {
    const out = downsample(rows, 300);
    expect(out.length).toBeLessThanOrEqual(300);
    expect(out.length).toBe(288); // buckets of 5
    expect(out[0]?.cpu).toBeCloseTo((0.4 + 0.2 + 0.4 + 0.2 + 0.4) / 5);
    expect(out[0]?.net).toBe(2);
    expect(out[0]?.time).toBe(1000 + 4 * 60);
    expect(out.at(-1)?.time).toBe(rows.at(-1)?.time);
  });
  it("keeps gaps: a metric missing in the whole bucket stays missing, partial buckets average what exists", () => {
    const gappy: RrdRow[] = [
      { time: 1, cpu: 0.5 },
      { time: 2 },
      { time: 3 },
      { time: 4, cpu: null },
      { time: 5, cpu: 0.1 },
      { time: 6, cpu: 0.3 },
    ];
    const out = downsample(gappy, 3);
    expect(out).toHaveLength(3);
    expect(out[0]?.cpu).toBe(0.5);
    expect(out[1] && "cpu" in out[1]).toBe(false);
    expect(out[2]?.cpu).toBeCloseTo(0.2);
    expect(column(out, "cpu")).toEqual([0.5, null, expect.closeTo(0.2)]);
  });
  it("maps columns and detects metrics", () => {
    const r: RrdRow[] = [{ time: 1, used: 5, total: 10 }, { time: 2, total: 10 }];
    expect(column(r, "used", (v, row) => (row.total ? v / row.total : null))).toEqual([0.5, null]);
    expect(hasMetric(r, "used")).toBe(true);
    expect(hasMetric(r, "arcsize")).toBe(false);
    expect(hasMetric([{ time: 1, arcsize: 4800 }], "arcsize", 1024 ** 2)).toBe(false);
  });
});

const NVME = `
SMART/Health Information (NVMe Log 0x02, NSID 0x1)
Critical Warning:                   0x00
Temperature:                        52 Celsius
Available Spare:                    100%
Available Spare Threshold:          10%
Percentage Used:                    22%
Data Units Read:                    61,543,920 [31.5 TB]
Data Units Written:                 191,477,782 [98.0 TB]
Power Cycles:                       726
Power On Hours:                     11,013
Unsafe Shutdowns:                   295
Media and Data Integrity Errors:    0
Warning  Comp. Temperature Time:    0
Temperature Sensor 1:               52 Celsius
Temperature Sensor 2:               54 Celsius
`;

const ATA = [
  { id: "  5", name: "Reallocated_Sector_Ct", value: 100, worst: 99, threshold: 10, raw: "1272", fail: "-" },
  { id: "  9", name: "Power_On_Hours", value: 80, worst: 80, threshold: 0, raw: "17850h+23m+05.899s", fail: "-" },
  { id: " 12", name: "Power_Cycle_Count", value: 100, worst: 100, threshold: 20, raw: "191", fail: "-" },
  { id: "190", name: "Airflow_Temperature_Cel", value: 65, worst: 37, threshold: 40, raw: "35 (0 63 39 34 0)", fail: "Past" },
  { id: "194", name: "Temperature_Celsius", value: 35, worst: 63, threshold: 0, raw: "36 (0 25 0 0 0)", fail: "-" },
  { id: "197", name: "Current_Pending_Sector", value: 100, worst: 100, threshold: 0, raw: "40", fail: "-" },
  { id: "198", name: "Offline_Uncorrectable", value: 100, worst: 100, threshold: 0, raw: "0", fail: "-" },
];

describe("SMART", () => {
  it("parses leading integers out of raw values", () => {
    expect(leadingInt("17850h+23m+05.899s")).toBe(17850);
    expect(leadingInt("35 (0 25 0 0 0)")).toBe(35);
    expect(leadingInt("61,543,920 [31.5 TB]")).toBe(61543920);
    expect(leadingInt(7)).toBe(7);
    expect(leadingInt("N/A")).toBeUndefined();
    expect(leadingInt(undefined)).toBeUndefined();
  });
  it("parses the NVMe text log into rows", () => {
    const rows = parseSmartText(NVME);
    expect(rows[0]).toEqual({ label: "Critical Warning", value: "0x00" });
    expect(rows.find((r) => r.label === "Warning Comp. Temperature Time")?.value).toBe("0");
    expect(rows.some((r) => r.label.startsWith("SMART/Health"))).toBe(false);
  });
  it("extracts the NVMe numbers without confusing similar labels", () => {
    const s = smartSummary({ health: "PASSED", type: "text", text: NVME });
    expect(s).toMatchObject({
      temperature: 52,
      powerOnHours: 11013,
      powerCycles: 726,
      percentUsed: 22,
      availableSpare: 100,
      spareThreshold: 10,
      mediaErrors: 0,
      unsafeShutdowns: 295,
      written: "98.0 TB",
    });
    expect(s.warnings).toEqual([]);
  });
  it("flags NVMe trouble", () => {
    const bad = NVME.replace("0x00", "0x04").replace("Available Spare:                    100%", "Available Spare:                    8%").replace("22%", "97%");
    expect(smartSummary({ type: "text", text: bad }).warnings).toHaveLength(3);
  });
  it("extracts ATA attributes and warns despite a PASSED health", () => {
    const s = smartSummary({ health: "PASSED", type: "ata", attributes: ATA });
    expect(s).toMatchObject({ temperature: 36, powerOnHours: 17850, powerCycles: 191, reallocated: 1272, pending: 40, uncorrectable: 0 });
    expect(s.warnings).toEqual([
      "1272 reallocated sectors",
      "40 sectors pending reallocation",
      "Airflow Temperature Cel was below its threshold in the past",
    ]);
  });
  it("reads a SAS disk's temperature, power-on hours and grown defects", () => {
    const text = [
      "",
      "Current Drive Temperature:     34 C",
      "Drive Trip Temperature:        60 C",
      "Accumulated power on time, hours:minutes 31842:17",
      "Elements in grown defect list: 12",
    ].join("\n");
    const s = smartSummary({ health: "OK", type: "text", text });
    expect(s).toMatchObject({ temperature: 34, powerOnHours: 31842, reallocated: 12 });
    expect(s.warnings).toEqual(["12 grown defects (bad sectors)"]);
    expect(smartSummary({ type: "text", text: "Elements in grown defect list: 0\n" }).warnings).toEqual([]);
  });
  it("tolerates a disk without SMART data", () => {
    expect(smartSummary({ health: "UNKNOWN" })).toEqual({ warnings: [] });
    expect(smartSummary(undefined)).toEqual({ warnings: [] });
  });
  it("maps health words to tones", () => {
    expect(healthTone("PASSED")).toBe("ok");
    expect(healthTone("UNKNOWN")).toBe("off");
    expect(healthTone(undefined)).toBe("off");
    expect(healthTone("FAILED!")).toBe("err");
    expect(healthTone("DEGRADED")).toBe("warn");
  });
});

describe("flattenLvm", () => {
  it("reads volume groups and their physical volumes out of the tree", () => {
    const tree = { leaf: 0 as const, children: [{ name: "pve", leaf: 0 as const, size: 100, free: 10, lvcount: 39, children: [{ name: "/dev/nvme0n1p3", leaf: 1 as const, size: 100, free: 10 }] }] };
    expect(flattenLvm(tree)).toEqual([{ name: "pve", size: 100, free: 10, lvcount: 39, pvs: [{ name: "/dev/nvme0n1p3", size: 100, free: 10 }] }]);
    expect(flattenLvm(undefined)).toEqual([]);
    expect(flattenLvm({ leaf: 0 })).toEqual([]);
  });
});

describe("services", () => {
  const svc = (service: string, state: string, active: string, unit: string) => ({ service, name: service, state, "active-state": active, "unit-state": unit });
  it("classifies", () => {
    expect(serviceLevel(svc("pveproxy", "running", "active", "enabled"))).toBe("running");
    expect(serviceLevel(svc("corosync", "dead", "inactive", "enabled"))).toBe("down");
    expect(serviceLevel(svc("pve-ha-crm", "dead", "inactive", "disabled"))).toBe("off");
    expect(serviceLevel(svc("syslog", "dead", "inactive", "not-found"))).toBe("absent");
    expect(serviceLevel(svc("x", "failed", "failed", "enabled"))).toBe("failed");
    expect(serviceLevel(svc("journald", "running", "active", "static"))).toBe("running");
  });
  it("treats stopped cluster services as normal on a standalone node, but not failures", () => {
    const corosync = svc("corosync", "dead", "inactive", "enabled");
    const lrm = svc("pve-ha-lrm", "failed", "failed", "enabled");
    const cron = svc("cron", "dead", "inactive", "enabled");
    const zed = svc("zed", "running", "active", "enabled");
    expect(serviceLevel(corosync, true)).toBe("unused");
    expect(serviceLevel(corosync, false)).toBe("down");
    expect(serviceLevel(lrm, true)).toBe("failed");
    expect(serviceLevel(cron, true)).toBe("down");
    expect(sortServices([zed, corosync, cron, lrm], true).map((s) => s.service)).toEqual(["pve-ha-lrm", "cron", "corosync", "zed"]);
  });

  it("puts problems first and missing units last", () => {
    const sorted = sortServices([
      svc("chrony", "running", "active", "enabled"),
      svc("syslog", "dead", "inactive", "not-found"),
      svc("corosync", "dead", "inactive", "enabled"),
      svc("pve-ha-lrm", "dead", "inactive", "disabled"),
      svc("broken", "failed", "failed", "enabled"),
      svc("apache", "running", "active", "enabled"),
    ]);
    expect(sorted.map((s) => s.service)).toEqual(["broken", "corosync", "apache", "chrony", "pve-ha-lrm", "syslog"]);
  });
});

describe("network", () => {
  it("groups by kind, active first, dropping empty groups", () => {
    const g = groupIfaces([
      { iface: "nic1", type: "eth" },
      { iface: "vmbr0", type: "bridge", active: 1 },
      { iface: "nic0", type: "eth", active: 1 },
      { iface: "vmbr0.20", type: "vlan" },
      { iface: "wg0", type: "unknown" },
    ]);
    expect(g.map((x) => x.key)).toEqual(["bridge", "physical", "vlan", "other"]);
    expect(g[1]?.items.map((i) => i.iface)).toEqual(["nic0", "nic1"]);
  });
});

describe("certificates, backup jobs, updates", () => {
  it("counts days until expiry", () => {
    const now = Date.UTC(2026, 10, 20);
    expect(daysUntil(now / 1000 + 86400 * 10 + 5, now)).toBe(10);
    expect(daysUntil(now / 1000 - 1, now)).toBe(-1);
    expect(daysUntil(undefined, now)).toBeUndefined();
    expect(certTone(400)).toBe("ok");
    expect(certTone(12)).toBe("warn");
    expect(certTone(-1)).toBe("err");
    expect(certTone(undefined)).toBe("off");
  });
  it("finds the common name", () => {
    expect(certCommonName("/OU=PVE Cluster Node/O=Proxmox Virtual Environment/CN=proxmox.example.dev")).toBe("proxmox.example.dev");
    expect(certCommonName("/CN=Proxmox Virtual Environment/OU=abc/O=PVE Cluster Manager CA")).toBe("Proxmox Virtual Environment");
    expect(certCommonName(undefined)).toBeUndefined();
  });
  it("describes what a backup job covers and keeps", () => {
    expect(backupSelection({ all: 1 })).toBe("All guests");
    expect(backupSelection({ all: 1, exclude: "103,110" })).toBe("All guests except 2");
    expect(backupSelection({ vmid: "100,101,102" })).toBe("3 guests");
    expect(backupSelection({ vmid: "100" })).toBe("Guest 100");
    expect(backupSelection({ pool: "prod" })).toBe("Pool prod");
    expect(pruneSummary({ "keep-weekly": "4", "keep-daily": "7" })).toBe("7 daily, 4 weekly");
    expect(pruneSummary("keep-last=3,keep-monthly=0")).toBe("3 last");
    expect(pruneSummary(undefined)).toBeUndefined();
  });
  it("cuts a changelog to the releases an upgrade brings", () => {
    const log = [
      "pve-manager (9.2.31) trixie; urgency=medium",
      "",
      "  * ui: fix things",
      "",
      " -- Proxmox Support Team <support@proxmox.com>  Mon, 02 Nov 2026 10:00:00 +0100",
      "",
      "pve-manager (9.2.30) trixie; urgency=medium",
      "",
      "  * api: more things",
      "",
      " -- Proxmox Support Team <support@proxmox.com>  Mon, 26 Oct 2026 10:00:00 +0100",
      "",
      "pve-manager (9.2.29) trixie; urgency=medium",
      "",
      "  * old",
      "",
      " -- Proxmox Support Team <support@proxmox.com>  Mon, 19 Oct 2026 10:00:00 +0100",
    ].join("\n");
    const since = changelogView(log, "9.2.29");
    expect(since.entries).toHaveLength(2);
    expect(since.entries[0]).toMatch(/^pve-manager \(9\.2\.31\)[\s\S]*fix things[\s\S]*\+0100$/);
    expect(since.entries[1]).toMatch(/^pve-manager \(9\.2\.30\)/);
    expect(since.hidden).toBe(1);
    expect(changelogView(log, "9.2.31")).toMatchObject({ hidden: 2 });
    expect(changelogView(log, "9.2.31").entries[0]).toMatch(/9\.2\.31/);
    expect(changelogView(log, undefined, 1)).toMatchObject({ hidden: 2 });
    expect(changelogView(log, "1.0").entries).toHaveLength(3);
    // Epochs and tildes are part of the version.
    expect(changelogView("libfoo (1:2.0~rc1-1) trixie; urgency=low\n\n  * x\n", "1:1.0").entries).toHaveLength(1);
  });
  it("reports a missing changelog", () => {
    expect(changelogView("E: Unable to locate package nope\nE: No packages found\nRC: 100")).toEqual({
      entries: [],
      hidden: 0,
      error: "Unable to locate package nope",
    });
  });
  it("summarises an upgrade", () => {
    expect(upgradeSummary([])).toEqual({ count: 0, proxmoxVe: undefined, kernel: false });
    const list = [
      { Package: "pve-manager", Arch: "amd64" },
      { Package: "libc6", Arch: "amd64" },
      { Package: "libc6", Arch: "i386" },
      { Package: "proxmox-ve", OldVersion: "9.1.0", Version: "9.2.0" },
    ];
    expect(upgradeSummary(list)).toEqual({ count: 3, proxmoxVe: list[3], kernel: false });
    expect(upgradeSummary([...list, { Package: "proxmox-kernel-7.0.14-30-pve-signed" }]).kernel).toBe(true);
  });
  it("spots kernel updates", () => {
    expect(hasKernelUpdate([{ Package: "pve-docs" }, { Package: "proxmox-kernel-7.0" }])).toBe(true);
    expect(hasKernelUpdate([{ Package: "proxmox-headers-7.0" }])).toBe(false);
  });
});

describe("logs", () => {
  const CUR = "s=6fe6a562581f4e3bafeae2ae3279eacc;i=5751a;b=2824fc99;m=2b678ca982;t=660a3ee7b90d8;x=9d3e0294ba0d7b5b";
  it("strips journal cursors and keeps the last one", () => {
    expect(isJournalCursor(CUR)).toBe(true);
    expect(isJournalCursor("Nov 20 00:50:57 proxmox systemd[1]: s=1;i=2; hello")).toBe(false);
    const end = CUR.replace("i=5751a", "i=57520");
    expect(splitJournal([CUR, "a", "b", end])).toEqual({ lines: ["a", "b"], cursor: end });
    expect(splitJournal([CUR, CUR])).toEqual({ lines: [], cursor: CUR });
    expect(splitJournal([])).toEqual({ lines: [], cursor: undefined });
  });
  it("filters case-insensitively with AND terms", () => {
    const lines = [{ text: "Nov 20 pveproxy[1]: worker exit" }, { text: "Nov 20 sshd[2]: Accepted publickey" }, { text: "Nov 20 pveproxy[3]: starting 1 worker(s)" }];
    const hits = (q: string) => lines.filter((l) => matchesTerms(l.text, filterTerms(q)));
    expect(hits("PVEPROXY")).toHaveLength(2);
    expect(hits("pveproxy exit")).toHaveLength(1);
    expect(hits("   ")).toHaveLength(3);
    expect(hits("nothing")).toEqual([]);
  });
  it("appends in blocks, leaving full blocks untouched", () => {
    const text = (n: number) => Array.from({ length: n }, (_, i) => `l${i}`);
    const a = appendLog([], 0, text(LOG_BLOCK + 10));
    expect(a.blocks.map((b) => b.lines.length)).toEqual([LOG_BLOCK, 10]);
    expect(a.nextId).toBe(LOG_BLOCK + 10);
    const b = appendLog(a.blocks, a.nextId, ["x"]);
    expect(b.blocks[0]).toBe(a.blocks[0]); // same identity: React skips it
    expect(b.blocks[1]).not.toBe(a.blocks[1]);
    expect(b.blocks[1]?.lines.at(-1)).toEqual({ id: LOG_BLOCK + 10, text: "x" });
    expect(appendLog(a.blocks, a.nextId, []).blocks).toBe(a.blocks);
  });
  it("caps the number of lines by dropping the oldest blocks", () => {
    let state: { blocks: LogBlock[]; nextId: number } = { blocks: [], nextId: 0 };
    for (let i = 0; i < 30; i++) state = appendLog(state.blocks, state.nextId, Array.from({ length: 37 }, (_, j) => `${i}-${j}`), 500);
    const total = state.blocks.reduce((n, b) => n + b.lines.length, 0);
    expect(total).toBeLessThanOrEqual(500);
    expect(total).toBeGreaterThan(500 - LOG_BLOCK);
    expect(state.blocks.at(-1)?.lines.at(-1)?.text).toBe("29-36");
    const ids = state.blocks.flatMap((b) => b.lines.map((l) => l.id));
    expect(ids).toEqual([...ids].sort((x, y) => x - y));
    expect(new Set(ids).size).toBe(ids.length);
  });
  it("parses syslog-style lines and leaves others whole", () => {
    expect(parseLogLine("Nov 20 00:50:57 proxmox systemd-logind[1160]: Removed session 3188.")).toEqual({
      date: "Nov 20",
      time: "00:50:57",
      unit: "systemd-logind[1160]",
      message: "Removed session 3188.",
    });
    expect(parseLogLine("Nov  1 10:26:39 proxmox kernel: usb 1-2: new device: x")).toEqual({
      date: "Nov 1",
      time: "10:26:39",
      unit: "kernel",
      message: "usb 1-2: new device: x",
    });
    expect(parseLogLine("-- No entries --")).toEqual({ message: "-- No entries --" });
  });
  it("guesses severity", () => {
    expect(logSeverity("pvestatd[1]: command failed: exit code 1")).toBe("err");
    expect(logSeverity("sshd[1]: Connection timed out")).toBe("warn");
    expect(logSeverity("systemd[1]: Started foo.")).toBeUndefined();
  });
});

describe("datesBefore (the log's date dividers)", () => {
  const block = (key: number, ...texts: string[]) => ({ key, lines: texts.map((text, i) => ({ id: key * 50 + i, text })) });
  const line = (day: number, msg: string) => `Dec ${day} 10:00:00 pve x[1]: ${msg}`;
  const blocks = [
    block(0, line(24, "needle"), line(25, "other")),
    block(1, line(25, "other")),
    block(2, line(25, "needle")),
  ];

  it("follows the lines on screen, not those the filter hides", () => {
    expect(datesBefore(blocks, ["needle"])).toEqual([undefined, "Dec 24", "Dec 24"]);
    expect(datesBefore(blocks, [])).toEqual([undefined, "Dec 25", "Dec 25"]);
  });
});

describe("stopping a service", () => {
  it("is one way for what the API itself runs on", () => {
    expect(["pveproxy", "pvedaemon", "pve-cluster", "pvestatd", "sshd"].filter(stopIsOneWay)).toEqual(["pveproxy", "pvedaemon", "pve-cluster"]);
  });
});
