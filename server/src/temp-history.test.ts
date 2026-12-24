import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Reading } from "./sensors.ts";
import { TEMPS_FILE, addSample, createTempHistory, normalizeHost, query, summarize, type HostHistory } from "./temp-history.ts";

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

it("answers with the same object until a bucket boundary", async () => {
  let at = 1_700_000_010_000;
  const temps = await createTempHistory({ dir: null, hosts: [{ id: "a", hasSensors: true, sensors: async () => ({ available: false }) as never }], now: () => at });
  const first = temps.query("a", "day");
  at += 1000;
  expect(temps.query("a", "day")).toBe(first);
  at += 60_000;
  expect(temps.query("a", "day")).not.toBe(first);
});
