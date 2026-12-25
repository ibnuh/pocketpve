import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Reading } from "./sensors.ts";
import { COMPACT_MS, JOURNAL_FILE, MIN_JOURNAL_CAP, TEMPS_FILE, addSample, createTempHistory, normalizeHost, query, summarize, type HostHistory } from "./temp-history.ts";

const proxmox: Reading[] = [
  { chip: "coretemp-isa-0000", label: "Package id 0", temp: 44, high: 80, crit: 100 },
  { chip: "coretemp-isa-0000", label: "Core 0", temp: 37, high: 80, crit: 100 },
  { chip: "coretemp-isa-0000", label: "Core 20", temp: 50, high: 80, crit: 100 },
  { chip: "jc42-i2c-0-19", label: "temp1", temp: 38.187, high: 0, crit: 0 },
  { chip: "jc42-i2c-0-1b", label: "temp1", temp: 36.9, high: 0, crit: 0 },
  { chip: "nvme-pci-0200", label: "Composite", temp: 51.85, high: 84.85, crit: 84.85 },
  { chip: "nvme-pci-0200", label: "Sensor 1", temp: 51.85, high: 65261.85 },
  { chip: "nvme-pci-0300", label: "Composite", temp: 40, high: 84.85, crit: 84.85 },
  { chip: "acpitz-acpi-0", label: "temp1", temp: 16.8 },
  { chip: "gigabyte_wmi-virtual-0", label: "temp1", temp: 36 },
  { chip: "gigabyte_wmi-virtual-0", label: "temp2", temp: 44 },
  { chip: "r8169_0_400:00-mdio-0", label: "temp1", temp: 48.5, high: 120 },
];

describe("summarize", () => {
  it("reduces readings to a CPU, each drive and the hottest of each other kind", () => {
    const s = summarize(proxmox);
    expect(s.map((x) => [x.series.key, x.series.label, x.value])).toEqual([
      ["cpu:coretemp-isa-0000", "CPU", 44],
      ["drive:nvme-pci-0200", "NVMe 1", 51.85],
      ["drive:nvme-pci-0300", "NVMe 2", 40],
      ["other:mainboard", "Mainboard", 44],
      ["other:memory", "Memory", 38.187],
      ["other:network", "Network", 48.5],
    ]);
    // Bogus limits (0, 65261) are dropped; real ones kept.
    expect(s[0]!.series).toMatchObject({ high: 80, crit: 100 });
    expect(s.find((x) => x.series.label === "Memory")!.series.high).toBeUndefined();
  });

  it("uses the hottest core when a CPU chip has no package reading, and Tctl on AMD", () => {
    expect(summarize([{ chip: "coretemp-isa-0000", label: "Core 0", temp: 30 }, { chip: "coretemp-isa-0000", label: "Core 1", temp: 41 }])[0]!.value).toBe(41);
    expect(summarize([{ chip: "k10temp-pci-00c3", label: "Tctl", temp: 71.6 }])[0]!.series.label).toBe("CPU");
  });

  it("ignores unknown chips and absurd values", () => {
    expect(summarize([{ chip: "acpitz-acpi-0", label: "temp1", temp: 27.8 }, { chip: "coretemp-isa-0000", label: "Core 0", temp: 65261 }])).toEqual([]);
  });
});

const empty = (): HostHistory => normalizeHost(undefined);
const cpu = (v: number) => summarize([{ chip: "coretemp-isa-0000", label: "Package id 0", temp: v }]);

describe("rings", () => {
  it("averages and peaks samples per bucket, and fills gaps with empty rows", () => {
    const h = empty();
    const t0 = 1_700_000_000 - (1_700_000_000 % 3600);
    addSample(h, t0 + 5, cpu(40));
    addSample(h, t0 + 35, cpu(50));
    addSample(h, t0 + 65, cpu(42));
    addSample(h, t0 + 245, cpu(44)); // two minutes missing
    const r = query(h, "hour", t0 + 250);
    expect(r.step).toBe(60);
    expect(r.series.map((s) => s.label)).toEqual(["CPU"]);
    expect(r.rows).toEqual([
      { time: t0, "cpu:coretemp-isa-0000": 45, "cpu:coretemp-isa-0000:max": 50 },
      { time: t0 + 60, "cpu:coretemp-isa-0000": 42, "cpu:coretemp-isa-0000:max": 42 },
      { time: t0 + 120 },
      { time: t0 + 180 },
      { time: t0 + 240, "cpu:coretemp-isa-0000": 44, "cpu:coretemp-isa-0000:max": 44 },
    ]);
    expect(r.since).toBe(t0 + 5);
    // The year ring holds one (partial) day with every sample.
    expect(query(h, "year", t0 + 250).rows).toEqual([{ time: t0 - (t0 % 86400), "cpu:coretemp-isa-0000": 44, "cpu:coretemp-isa-0000:max": 50 }]);
  });

  it("only returns the timeframe's span and trims rings to their size", () => {
    const h = empty();
    const t0 = 1_700_000_040;
    for (let i = 0; i < 2000; i++) addSample(h, t0 + i * 60, cpu(40 + (i % 5)));
    const now = t0 + 1999 * 60;
    expect(h.rings[0]!.rows.length).toBe(1440);
    const hour = query(h, "hour", now).rows;
    expect(hour.length).toBeGreaterThanOrEqual(60);
    expect(hour.length).toBeLessThanOrEqual(62);
    expect(hour[0]!.time).toBeGreaterThanOrEqual(now - 3600 - 60);
  });

  it("an empty host has no rows", () => {
    expect(query(undefined, "day", 1000)).toEqual({ step: 60, series: [], rows: [], since: null });
  });

  it("answers byte for byte what the original row builder did", () => {
    // The rows loop before it was sped up, kept as the reference.
    const reference = (h: HostHistory, tf: "hour" | "day" | "week" | "month" | "year", now: number) => {
      const fast = query(h, tf, now);
      const { step } = fast;
      const tier = { hour: 0, day: 0, week: 1, month: 2, year: 3 }[tf];
      const span = { hour: 3600, day: 86400, week: 7 * 86400, month: 30 * 86400, year: 365 * 86400 }[tf];
      const ring = h.rings[tier]!;
      const from = now - span;
      const byT = new Map<number, Record<string, [number, number]>>();
      for (const [t, v] of ring.rows) if (t >= from - step) byT.set(t, v);
      if (ring.cur) {
        const v: Record<string, [number, number]> = {};
        for (const [k, [sum, n, peak]] of Object.entries(ring.cur.acc)) if (n > 0) v[k] = [Math.round((sum / n) * 10) / 10, Math.round(peak * 10) / 10];
        byT.set(ring.cur.t, v);
      }
      const times = [...byT.keys()].sort((a, b) => a - b);
      const rows: Record<string, number>[] = [];
      if (times.length) {
        const first = Math.max(times[0]!, Math.floor(from / step) * step);
        for (let t = first; t <= times[times.length - 1]!; t += step) {
          const row: Record<string, number> = { time: t };
          const v = byT.get(t);
          if (v) for (const [k, [avg, peak]] of Object.entries(v)) {
            row[k] = avg;
            row[`${k}:max`] = peak;
          }
          rows.push(row);
        }
      }
      return JSON.stringify({ ...fast, rows });
    };
    const h = empty();
    const t0 = 1_700_000_017;
    const series = [
      { key: "cpu:a", group: "cpu" as const, label: "CPU" },
      { key: "drive:b", group: "drive" as const, label: "NVMe" },
      { key: "12", group: "other" as const, label: "numeric key" },
    ];
    // Three days with gaps, and a series that comes and goes.
    for (let i = 0; i < 3 * 1440; i++) {
      if (i % 97 < 5) continue;
      const vals = series.filter((_, j) => j !== 1 || i % 500 < 300).map((s, j) => ({ series: s, value: 30 + j + (i % 13) / 3 }));
      addSample(h, t0 + i * 60 + (i % 7), vals);
    }
    const end = t0 + 3 * 1440 * 60;
    for (const tf of ["hour", "day", "week", "month", "year"] as const)
      for (const now of [end, end + 59, end + 60, end + 3601]) expect(JSON.stringify(query(h, tf, now))).toBe(reference(h, tf, now));
  });
});

describe("createTempHistory", () => {
  let dir: string | null = null;
  afterEach(async () => {
    vi.useRealTimers();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
    dir = null;
  });

  it("samples hosts with sensors, persists and reloads", async () => {
    vi.useFakeTimers();
    dir = await mkdtemp(join(tmpdir(), "temps-"));
    let clock = 1_700_000_000_000;
    let calls = 0;
    const hosts = [
      { id: "a", hasSensors: true, sensors: async () => (calls++, { available: true, readings: proxmox }) },
      { id: "b", hasSensors: false, sensors: async () => ({ available: false, readings: [], reason: "no-ssh" as const }) },
    ];
    const t = await createTempHistory({ dir, hosts, now: () => clock });
    t.start();
    await vi.advanceTimersByTimeAsync(3000);
    clock += 60_000;
    await vi.advanceTimersByTimeAsync(60_000);
    t.stop();
    expect(calls).toBe(2);
    expect(t.query("a", "hour").rows.length).toBeGreaterThanOrEqual(1);
    expect(t.query("b", "hour")).toMatchObject({ available: false, rows: [] });
    await t.flush();
    vi.useRealTimers();
    const saved = JSON.parse(await readFile(join(dir, TEMPS_FILE), "utf8"));
    expect(Object.keys(saved.hosts)).toEqual(["a"]);
    const again = await createTempHistory({ dir, hosts, now: () => clock });
    expect(again.query("a", "hour")).toEqual(t.query("a", "hour"));
  });

  it("backs off from a host that does not answer", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const t = await createTempHistory({
      dir: null,
      hosts: [{ id: "x", hasSensors: true, sensors: async () => (calls++, { available: false, readings: [], reason: "unreachable" as const }) }],
    });
    t.start();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    t.stop();
    // 2 s, then 2, 4, 8, 15, 15, 15 min…: far fewer than one try a minute.
    expect(calls).toBeGreaterThan(2);
    expect(calls).toBeLessThan(10);
  });

  it("starts empty from a damaged file", async () => {
    dir = await mkdtemp(join(tmpdir(), "temps-"));
    await writeFile(join(dir, TEMPS_FILE), "{nope");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const t = await createTempHistory({ dir, hosts: [] });
    expect(t.query("a", "day").rows).toEqual([]);
    warn.mockRestore();
  });
});

describe("saving the temperature history", () => {
  const T0 = 1_700_000_040_000;
  const TFS = ["hour", "day", "week", "month", "year"] as const;
  let dir = "";
  let clock = T0;
  let high = 80;
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(async () => {
    vi.useFakeTimers();
    dir = await mkdtemp(join(tmpdir(), "temps-"));
    clock = T0;
    high = 80;
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(async () => {
    vi.useRealTimers();
    warn.mockRestore();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  });

  const snapshotFile = () => join(dir, TEMPS_FILE);
  const logFile = () => join(dir, JOURNAL_FILE);
  const snapshot = () => readFile(snapshotFile(), "utf8");
  const log = () => readFile(logFile(), "utf8").catch(() => null);
  type History = Awaited<ReturnType<typeof createTempHistory>>;
  const hosts = ["a", "b"].map((id, i) => ({
    id,
    hasSensors: true,
    sensors: async () => ({
      available: true,
      readings: [
        { chip: "coretemp-isa-0000", label: "Package id 0", temp: 40 + i * 10 + (clock / 60_000) % 7 + 0.3, high },
        { chip: "nvme-pci-0100", label: "Composite", temp: 35.1 + i },
      ],
    }),
  }));
  const open = () => createTempHistory({ dir, hosts, now: () => clock });
  /** One sample of each host, a minute after the last. */
  const sample = async (t: History) => {
    clock += 60_000;
    t.start();
    await vi.advanceTimersByTimeAsync(4000);
    t.stop();
  };
  const all = (t: History) => JSON.stringify(hosts.flatMap((h) => TFS.map((tf) => t.query(h.id, tf))));
  /** A history with a snapshot and `n` samples per host in the log. */
  const withLog = async (n: number) => {
    const t = await open();
    await sample(t);
    await t.flush();
    for (let i = 0; i < n; i++) {
      await sample(t);
      await t.flush();
    }
    return t;
  };

  it("appends to the log and leaves the snapshot alone, also over restarts", async () => {
    let t = await withLog(0);
    const before = await snapshot();
    const { ino } = await stat(snapshotFile());
    expect(await log()).toBeNull();
    for (let run = 1; run <= 3; run++) {
      await sample(t);
      if (run === 2) high = 90; // a limit that changes is saved too
      await sample(t);
      await t.flush();
      const back = await open();
      expect(all(back)).toBe(all(t));
      t = back;
    }
    expect(await snapshot()).toBe(before);
    expect((await stat(snapshotFile())).ino).toBe(ino);
    expect((await stat(logFile())).mode & 0o777).toBe(0o600);
    expect((await log())!.trim().split("\n")).toHaveLength(12);
    expect(t.query("a", "hour").series[0]!.high).toBe(90);
  });

  it("loses only the torn line when the log is cut off at any byte", async () => {
    high = 80;
    const t = await withLog(0);
    const states = [all(t)];
    const base = await snapshot();
    // Three lines, the state after each; the clock stands still so that only the samples count.
    const end = (clock += 10 * 60_000);
    const lines: string[] = [];
    for (let i = 1; i <= 3; i++) lines.push(`${JSON.stringify([2 + i, "a", end / 1000 - 600 + i * 60, { "cpu:coretemp-isa-0000": 50 + i, "drive:new": 30 }, i === 1 ? [{ key: "drive:new", group: "drive", label: "Drive" }] : undefined])}\n`);
    const text = lines.join("");
    states.length = 0;
    for (let i = 0; i <= 3; i++) {
      await writeFile(logFile(), lines.slice(0, i).join(""));
      states.push(all(await open()));
    }
    expect(new Set(states).size).toBe(4);
    vi.useRealTimers();
    for (let cut = 0; cut <= text.length; cut++) {
      await writeFile(logFile(), text.slice(0, cut));
      // A line that lacks only its newline is whole.
      const whole = lines.filter((_, i) => lines.slice(0, i + 1).join("").length - 1 <= cut).length;
      expect(all(await open()), `cut at ${cut}`).toBe(states[whole]);
    }
    expect(await snapshot()).toBe(base);
  });

  it.each(["torn", "without its newline", "with zeros"])("saves what follows a last line that is %s", async (how) => {
    await withLog(2);
    const text = (await log())!;
    await writeFile(logFile(), how === "torn" ? text.slice(0, -9) : how === "with zeros" ? `${text}\0\0\0\0` : text.slice(0, -1));
    const t = await open();
    await sample(t);
    await t.flush();
    await sample(t);
    await t.flush();
    expect(all(await open())).toBe(all(t));
  });

  it("changes nothing when the snapshot already holds the log (a crash between the two)", async () => {
    const t = await withLog(4);
    const old = (await log())!;
    clock += COMPACT_MS;
    await sample(t);
    await t.flush();
    expect(await log()).toBeNull();
    await writeFile(logFile(), old);
    const back = await open();
    expect(all(back)).toBe(all(t));
    // New lines after the stale ones count.
    await sample(back);
    await back.flush();
    expect((await log())!.startsWith(old)).toBe(true);
    expect(all(await open())).toBe(all(back));
  });

  it("folds the log into the snapshot after a day, also when restarted more often", async () => {
    let t = await withLog(1);
    for (let i = 0; i < 3; i++) {
      clock += COMPACT_MS / 4;
      t = await open();
      await sample(t);
      await t.flush();
      expect(await log()).not.toBeNull();
    }
    clock += COMPACT_MS / 4;
    t = await open();
    await sample(t);
    await t.flush();
    expect(await log()).toBeNull();
    expect((await stat(snapshotFile())).mode & 0o777).toBe(0o600);
    expect((await readdir(dir)).sort()).toEqual([TEMPS_FILE]);
    expect(all(await open())).toBe(all(t));
  });

  it("folds a log that has grown past its limit", async () => {
    await withLog(1);
    const text = (await log())!;
    await writeFile(logFile(), text + text.repeat(Math.ceil(MIN_JOURNAL_CAP / text.length)));
    const t = await open();
    await sample(t);
    await t.flush();
    expect(await log()).toBeNull();
    expect(all(await open())).toBe(all(t));
  });

  it("loads a file from before the log, and ignores a log older than such a file (a downgrade)", async () => {
    const t = await withLog(3);
    const { seq, ...old } = JSON.parse(await snapshot());
    expect(seq).toBe(2);
    const stale = await log();
    await writeFile(snapshotFile(), JSON.stringify(old));
    await rm(logFile());
    const without = all(await open());
    await writeFile(logFile(), stale!);
    const back = await open();
    expect(all(back)).toBe(without);
    expect(without).not.toBe(all(t));
    // The first save is a snapshot with a number, past those of the old log.
    await sample(back);
    await back.flush();
    expect(await log()).toBeNull();
    await writeFile(logFile(), stale!);
    expect(all(await open())).toBe(all(back));
  });

  it("starts over when the snapshot is gone, whatever the log says", async () => {
    await withLog(2);
    await rm(snapshotFile());
    expect((await open()).query("a", "day").rows).toEqual([]);
  });

  it("keeps every sample when saving fails, and saves them all once it works", async () => {
    const t = await withLog(0);
    // Neither an append nor removing the log works on a directory of that name.
    await mkdir(logFile());
    for (let i = 0; i < 3; i++) {
      await sample(t);
      await t.flush();
    }
    expect(warn).toHaveBeenCalledTimes(3);
    await rm(logFile(), { recursive: true });
    await t.flush();
    expect(all(await open())).toBe(all(t));
    await sample(t);
    await t.flush();
    expect((await log())!.trim().split("\n")).toHaveLength(2);
    expect(all(await open())).toBe(all(t));
  });

  it.skipIf(process.getuid?.() === 0)("goes on in memory in a read-only directory", async () => {
    const t = await withLog(0);
    const before = await snapshot();
    await chmod(dir, 0o500);
    try {
      await sample(t);
      await t.flush();
      await sample(t);
      await t.flush();
      expect(warn).toHaveBeenCalledTimes(2);
      expect(t.query("a", "hour").rows).toHaveLength(3);
      expect(await snapshot()).toBe(before);
    } finally {
      await chmod(dir, 0o700);
    }
    await t.flush();
    expect(all(await open())).toBe(all(t));
  });
});

it("answers with the same object until a bucket boundary", async () => {
  let at = 1_700_000_010_000;
  const temps = await createTempHistory({ dir: null, hosts: [{ id: "a", hasSensors: true, sensors: async () => ({ available: false }) as never }], now: () => at });
  const first = temps.query("a", "day");
  at += 1000;
  expect(temps.query("a", "day")).toBe(first);
  at += 60_000;
  expect(temps.query("a", "day")).not.toBe(first);
});
