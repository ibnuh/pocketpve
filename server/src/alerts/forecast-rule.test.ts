import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createStorageForecasts } from "../forecast-service.ts";
import type { Pve } from "../pve.ts";
import { unavailable } from "../reboot.ts";
import { evaluate, fillIn, formatSize, muteLabel, muteSubject } from "./engine.ts";
import { createAlerts } from "./service.ts";
import { applySettingsPatch, normalizeSettings } from "./settings.ts";
import { AlertStore } from "./store.ts";
import { DEFAULT_SETTINGS, emptyState } from "./types.ts";
import type { AlertSettings, EngineState, ForecastInfo, Notification, Snapshot } from "./types.ts";
import { pveStub } from "../test-support.ts";

const GiB = 1024 ** 3;
const T0 = Date.UTC(2026, 10, 20, 8, 0, 0);
const MIN = 60_000;

const fc = (daysTo100: number | null, trend: ForecastInfo["trend"] = daysTo100 === null ? "steady" : "growing"): ForecastInfo => ({
  node: "proxmox",
  storage: "local-lvm",
  trend,
  daysTo100,
  bytesPerDay: trend === "growing" ? 1.2 * GiB : 0,
  used: 93 * GiB,
  total: 100 * GiB,
});

function harness(settings: AlertSettings = DEFAULT_SETTINGS) {
  let state: EngineState = emptyState();
  let now = T0;
  return {
    check(forecasts: ForecastInfo[] | null): Notification[] {
      now += MIN;
      const snap: Snapshot = { now, pve: { ok: true, guests: [], storages: [], tasks: null, disks: null }, temps: null, forecasts };
      const r = evaluate(state, snap, settings, "home");
      state = r.state;
      return r.notifications;
    },
    open: () => state.alerts.filter((a) => a.resolvedAt === null),
  };
}

describe("storage filling up (engine)", () => {
  it("warns within 14 days, escalates within 3, with a readable text", () => {
    const h = harness();
    expect(h.check([fc(30)])).toEqual([]);
    expect(h.check([fc(10)])).toMatchObject([
      {
        kind: "open",
        severity: "warning",
        title: "Storage local-lvm full in about 10 days",
        body: "local-lvm on proxmox is 93% full and growing about 1.2 GiB/day; at this rate it is full in about 10 days (warning within 14 days).",
        url: "/storage/local-lvm",
      },
    ]);
    expect(h.check([fc(9)])).toEqual([]); // the same condition again: no push
    expect(h.check([fc(2.4)])).toMatchObject([{ kind: "escalate", severity: "critical", title: "Storage local-lvm full in about 2 days" }]);
    expect(h.check([fc(0)])[0]).toBeUndefined();
    expect(h.open()[0]?.title).toBe("Storage local-lvm is full");
    expect(h.open()[0]?.key).toBe("storagefc:proxmox/local-lvm");
  });

  it("has hysteresis, so a date hovering around a threshold does not flap", () => {
    const h = harness();
    h.check([fc(2)]);
    h.check([fc(4.5)]); // above 3 but within 3 + 2: stays critical
    expect(h.open()[0]?.severity).toBe("critical");
    h.check([fc(6)]);
    expect(h.open()[0]?.severity).toBe("warning");
    h.check([fc(15)]); // past 14 but within 14 + 2: held open
    h.check([fc(15.5)]);
    expect(h.open()).toHaveLength(1);
    h.check([fc(20)]);
    h.check([fc(20)]);
    expect(h.open()).toHaveLength(0);
  });

  it("clears when the storage turns steady, never on unknown or a check without forecasts", () => {
    const h = harness();
    h.check([fc(5)]);
    for (let i = 0; i < 5; i++) h.check([fc(null, "unknown")]);
    for (let i = 0; i < 5; i++) h.check(null);
    expect(h.open()).toHaveLength(1);
    h.check([fc(null)]);
    h.check([fc(null)]);
    expect(h.open()).toHaveLength(0);
  });

  it("uses custom thresholds, can be turned off and muted per storage", () => {
    const custom = harness({ ...DEFAULT_SETTINGS, storageForecast: { enabled: true, warnDays: 30, critDays: 7 } });
    expect(custom.check([fc(20)])).toMatchObject([{ severity: "warning" }]);
    const off = harness({ ...DEFAULT_SETTINGS, storageForecast: { ...DEFAULT_SETTINGS.storageForecast, enabled: false } });
    expect(off.check([fc(1)])).toEqual([]);
    const muted = harness({ ...DEFAULT_SETTINGS, muted: [{ host: "home", rule: "storageForecast", subject: "proxmox/local-lvm", label: "x", createdAt: 0 }] });
    expect(muted.check([fc(1)])).toEqual([]);

    const h = harness();
    h.check([fc(1)]);
    const a = h.open()[0]!;
    expect(muteSubject(a)).toBe("proxmox/local-lvm");
    expect(muteLabel(a)).toBe("local-lvm on proxmox");
  });

  it("formats sizes and days", () => {
    expect(formatSize(1.2 * GiB)).toBe("1.2 GiB");
    expect(formatSize(512 * 1024 ** 2)).toBe("512 MiB");
    expect(formatSize(12.34 * GiB)).toBe("12.3 GiB");
    expect(fillIn(0)).toBe("now");
    expect(fillIn(0.4)).toBe("within a day");
    expect(fillIn(1.2)).toBe("in about 1 day");
  });
});

describe("storage filling up (one reading an hour)", () => {
  it("clears only after two new readings, not the same one twice", () => {
    const h = harness();
    const at = (checkedAt: number, daysTo100: number | null) => [{ ...fc(daysTo100), checkedAt }];
    h.check(at(1, 10));
    for (let i = 0; i < 5; i++) h.check(at(2, null));
    expect(h.open()).toHaveLength(1);
    h.check(at(3, null));
    expect(h.open()).toHaveLength(0);
  });
});

describe("storage filling up (settings)", () => {
  it("validates the thresholds and defaults old files", () => {
    expect(normalizeSettings({}).storageForecast).toEqual({ enabled: true, warnDays: 14, critDays: 3 });
    expect(applySettingsPatch(DEFAULT_SETTINGS, { storageForecast: { warnDays: 30, critDays: 5 } })).toMatchObject({ settings: { storageForecast: { warnDays: 30, critDays: 5 } } });
    expect(applySettingsPatch(DEFAULT_SETTINGS, { storageForecast: { critDays: 14 } })).toEqual({ errors: { "storageForecast.critDays": "must be fewer days than the warning" } });
    expect(applySettingsPatch(DEFAULT_SETTINGS, { storageForecast: { warnDays: 0 } })).toEqual({ errors: { "storageForecast.warnDays": "must be a whole number from 2 to 90" } });
    expect(normalizeSettings({ storageForecast: { warnDays: 3, critDays: 9, enabled: false } }).storageForecast).toEqual({ enabled: false, warnDays: 14, critDays: 3 });
    expect(applySettingsPatch(DEFAULT_SETTINGS, { muted: [{ host: "home", rule: "storageForecast", subject: "proxmox/local-lvm" }] })).toHaveProperty("settings");
  });
});

/** Half-hourly RRD rows: `perDay` GiB a day up to `nowGiB` at `nowSec`. */
function rrd(nowSec: number, nowGiB: number, perDay: number, total = 100 * GiB) {
  return Array.from({ length: 1440 }, (_, i) => {
    const age = (1439 - i) * 1800;
    return { time: nowSec - age, used: (nowGiB - (perDay * age) / 86400) * GiB, total };
  });
}

describe("storage filling up (checker and cache)", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "pp-forecast-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  });

  it("reads each storage's RRD once an hour, not on every check", async () => {
    let clock = T0;
    const calls: string[] = [];
    const pve: Pve = {
      request: async (_m, path) => {
        calls.push(path);
        if (path === "cluster/resources")
          return {
            status: 200,
            data: [
              { type: "storage", storage: "local-lvm", node: "proxmox", status: "available", disk: 95 * GiB, maxdisk: 100 * GiB },
              { type: "storage", storage: "nas", node: "proxmox", status: "unknown" },
            ],
          };
        if (path === "cluster/tasks") return { status: 200, data: [] };
        if (path.includes("/rrddata?timeframe=month")) return { status: 200, data: rrd(Math.floor(clock / 1000), 95, 2.5) };
        throw new Error(`unexpected ${path}`);
      },
      ...pveStub("proxmox"),
    };
    const store = await AlertStore.open(dir, () => ({ publicKey: "p", privateKey: "k" }));
    store.data.settings = { ...DEFAULT_SETTINGS, smart: { enabled: false }, temperature: { enabled: false, threshold: "crit" }, rebootRequired: { enabled: false } };
    const forecasts = createStorageForecasts({ now: () => clock });
    const alerts = createAlerts({
      hosts: [{ id: "home", name: "Home", pve, sensors: async () => ({ available: false, readings: [] }), rebootRequired: { read: async () => unavailable(1) } }],
      store,
      vapidSubject: "https://x.test",
      now: () => clock,
      forecasts,
    });
    for (let i = 0; i < 90; i++) {
      await alerts.check();
      clock += MIN;
    }
    const rrdCalls = calls.filter((p) => p.includes("rrddata"));
    expect(rrdCalls).toEqual([
      "nodes/proxmox/storage/local-lvm/rrddata?timeframe=month&cf=AVERAGE",
      "nodes/proxmox/storage/local-lvm/rrddata?timeframe=month&cf=AVERAGE",
    ]);
    expect(calls.filter((p) => p === "cluster/resources")).toHaveLength(90);
    // 5 GiB free at 2.5 GiB a day: critical.
    const open = alerts.list().open.filter((a) => a.rule === "storageForecast");
    expect(open).toMatchObject([{ severity: "critical", title: "Storage local-lvm full in about 2 days", url: "/storage/local-lvm?host=home" }]);
    expect(forecasts.cached("home")).toHaveLength(1);
  });

  it("shares a request between callers, retries a failure only after a pause, and forgets removed storages", async () => {
    let clock = T0;
    let fail = true;
    let n = 0;
    const pve = {
      request: async () => {
        n++;
        await new Promise((r) => setTimeout(r, 1));
        if (fail) throw new Error("boom");
        return { status: 200, data: rrd(Math.floor(clock / 1000), 50, 1) };
      },
    } as unknown as Pve;
    const f = createStorageForecasts({ now: () => clock });
    const host = { id: "lab", pve };
    const ref = [{ node: "n1", storage: "tank" }];
    expect(await Promise.all([f.ensure(host, ref), f.ensure(host, ref)])).toEqual([[], []]);
    expect(n).toBe(1);
    await f.ensure(host, ref);
    expect(n).toBe(1); // within the retry pause
    clock += 5 * MIN;
    fail = false;
    const [got] = await f.ensure(host, ref);
    expect(n).toBe(2);
    expect(got).toMatchObject({ node: "n1", storage: "tank", trend: "growing", checkedAt: clock });
    expect(got!.bytesPerDay! / GiB).toBeCloseTo(1, 3);
    await f.ensure(host, []);
    expect(f.cached("lab")).toEqual([]);
  });
});
