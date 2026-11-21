import { describe, expect, it } from "vitest";
import { createApp } from "./app.ts";
import { loadConfig } from "./config.ts";
import { activeStorages, createStorageForecasts, soonestFull, type StorageForecast } from "./forecast-service.ts";
import { createHostRegistry, makeHost } from "./hosts.ts";
import { createOverview, type OverviewHostOk } from "./overview.ts";
import { PveError, type Pve } from "./pve.ts";
import { unavailable } from "./reboot.ts";
import { signSession } from "./session.ts";

const GiB = 1024 ** 3;
const NOW = 1_800_000_000;

const rrd = (perDay: number, nowGiB: number) =>
  Array.from({ length: 1440 }, (_, i) => {
    const age = (1439 - i) * 1800;
    return { time: NOW - age, used: (nowGiB - (perDay * age) / 86400) * GiB, total: 100 * GiB };
  });

const RESOURCES = [
  { type: "node", node: "pve1" },
  { type: "storage", storage: "fast", node: "pve1", status: "available", disk: 80 * GiB, maxdisk: 100 * GiB },
  { type: "storage", storage: "slow", node: "pve1", status: "available", disk: 50 * GiB, maxdisk: 100 * GiB },
  { type: "storage", storage: "flat", node: "pve1", status: "available", disk: 10 * GiB, maxdisk: 100 * GiB },
  { type: "storage", storage: "nas", node: "pve1", status: "unknown" },
];

function fakePve(): Pve & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async request(_m: string, path: string) {
      calls.push(path);
      if (path.startsWith("cluster/resources")) return { status: 200, data: RESOURCES };
      if (path === "nodes/pve1/status") return { status: 200, data: {} };
      const m = /^nodes\/pve1\/storage\/(\w+)\/rrddata/.exec(path);
      if (m?.[1] === "fast") return { status: 200, data: rrd(2, 80) };
      if (m?.[1] === "slow") return { status: 200, data: rrd(0.5, 50) };
      if (m?.[1] === "flat") return { status: 200, data: rrd(0, 10) };
      throw new PveError(404, `unexpected ${path}`);
    },
    websocket: () => {
      throw new Error("unused");
    },
    localNode: async () => "pve1",
    close: async () => {},
  };
}

describe("forecast helpers", () => {
  it("lists active storages and picks the one that fills first", () => {
    expect(activeStorages(RESOURCES)).toEqual([
      { node: "pve1", storage: "fast" },
      { node: "pve1", storage: "slow" },
      { node: "pve1", storage: "flat" },
    ]);
    const f = (storage: string, trend: StorageForecast["trend"], daysTo100: number | null) => ({ storage, trend, daysTo100 }) as StorageForecast;
    expect(soonestFull([f("a", "growing", 40), f("b", "steady", null), f("c", "growing", 9)])?.storage).toBe("c");
    expect(soonestFull([f("b", "steady", null)])).toBeNull();
  });
});

describe("GET /api/forecast/storage", () => {
  const env = {
    PVE_URL: "https://pve.test:8006",
    PVE_TOKEN_ID: "root@pam!test",
    PVE_TOKEN_SECRET: "secret",
    APP_PASSWORD: "correct horse",
    SESSION_SECRET: "0123456789abcdef".repeat(3),
  };

  it("answers the selected host's active storages from the cache", async () => {
    const config = loadConfig(env);
    const pve = fakePve();
    const forecasts = createStorageForecasts({ now: () => NOW * 1000 });
    const app = createApp({
      config,
      hosts: createHostRegistry(config.hosts.map((h) => makeHost(h, { pve, rebootRequired: { read: async () => unavailable(0), invalidate: () => {} } }))),
      vnc: async () => ({ id: "x", password: "y" }),
      distDir: "/nonexistent",
      forecasts,
    });
    expect((await app.request("/api/forecast/storage")).status).toBe(401);
    const get = () => app.request("/api/forecast/storage", { headers: { cookie: `pp_session=${signSession(config.sessionKey)}` } });
    const res = await get();
    expect(res.status).toBe(200);
    const body = (await res.json()) as { storages: StorageForecast[] };
    expect(body.storages.map((s) => [s.storage, s.trend])).toEqual([
      ["fast", "growing"],
      ["slow", "growing"],
      ["flat", "steady"],
    ]);
    expect(body.storages[0]).toMatchObject({ node: "pve1", daysTo100: 10, used: 80 * GiB, total: 100 * GiB, full100At: NOW + 10 * 86400 });
    // Through the host's shared read cache: the unfiltered cluster/resources, not a separate
    // `?type=storage` request, and the second poll is not another PVE read.
    expect(pve.calls.filter((p) => p.startsWith("cluster/resources"))).toEqual(["cluster/resources"]);
    await get();
    expect(pve.calls.filter((p) => p.startsWith("cluster/resources"))).toHaveLength(1);
    expect(pve.calls.filter((p) => p.includes("rrddata"))).toHaveLength(3);
  });
});

describe("overview soonest full", () => {
  it("shows the cached soonest-full storage and never waits for the RRD", async () => {
    const pve = fakePve();
    const forecasts = createStorageForecasts({ now: () => NOW * 1000 });
    const overview = createOverview({ hosts: [{ id: "a", name: "A", pve, rebootRequired: { read: async () => unavailable(0) } }], forecasts, ttlMs: 0 });
    const first = (await overview.read()).hosts[0] as OverviewHostOk;
    expect(first.soonestFull).toBeNull();
    await forecasts.ensure({ id: "a", pve }, activeStorages(RESOURCES)); // the background refresh, finished
    const later = (await overview.read()).hosts[0] as OverviewHostOk;
    expect(later.soonestFull).toEqual({ storage: "fast", node: "pve1", daysTo100: 10, full100At: NOW + 10 * 86400, bytesPerDay: 2 * GiB });
  });
});
