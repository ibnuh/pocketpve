import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { app } from "./api.ts";
import { setHostId } from "./host.ts";
import { hostBriefs, hostCardView, hostCardViews, hostsLine, needsAttention, onHost, overviewKey, stoppedUnchecked, topStorages, type HostUp, type Overview } from "./overview.ts";
import { qk, queryClient } from "./queries.ts";
import { switchHost } from "./switch-host.ts";

afterEach(() => {
  setHostId(null);
  queryClient.clear();
  vi.unstubAllGlobals();
});

const up = (id: string, extra: Partial<HostUp> = {}): HostUp => ({
  id,
  name: id.toUpperCase(),
  ok: true,
  node: id,
  cpu: 0.1,
  mem: null,
  rootfs: null,
  uptime: 1,
  guests: { running: 0, total: 0 },
  guestList: [],
  alerts: { open: 0, critical: 0, items: [] },
  rebootRequired: false,
  storages: [],
  stoppedOnboot: [],
  ...extra,
});

describe("needsAttention", () => {
  it("joins alerts and stopped onboot guests of every host, critical first, each pointing at its host", () => {
    const overview: Overview = {
      generatedAt: 0,
      hosts: [
        up("a", {
          alerts: { open: 1, critical: 0, items: [{ id: "a/1", rule: "storage", severity: "warning", title: "local full", url: "/storage/local?host=a", firstSeen: 1 }] },
          stoppedOnboot: [{ type: "lxc", vmid: 101, name: "db" }],
        }),
        { id: "b", name: "B", ok: false, error: "down", alerts: { open: 1, critical: 1, items: [{ id: "b/1", rule: "unreachable", severity: "critical", title: "Host unreachable", url: "/?host=b", firstSeen: 2 }] } },
      ],
    };
    const items = needsAttention(overview);
    expect(items.map((i) => [i.hostName, i.title, i.url])).toEqual([
      ["B", "Host unreachable", "/?host=b"],
      ["A", "local full", "/storage/local?host=a"],
      ["A", "db is stopped but starts at boot", "/guests/lxc/101?host=a"],
    ]);
  });
  it("keeps the alert's time and drops the host name an alert about the host repeats", () => {
    const alert = (rule: string, title: string) => ({ id: rule, rule, severity: "warning" as const, title, url: "/", firstSeen: 5 });
    const items = needsAttention({
      generatedAt: 0,
      hosts: [up("a", { name: "lab", alerts: { open: 3, critical: 0, items: [alert("rebootRequired", "lab needs a reboot"), alert("unreachable", "lab is unreachable"), alert("guestStopped", "lab stopped unexpectedly")] } })],
    });
    expect(items.map((i) => [i.title, i.since, i.namesHost])).toEqual([
      ["lab needs a reboot", 5, true],
      ["lab is unreachable", 5, true],
      ["lab stopped unexpectedly", 5, false],
    ]);
  });
  it("tells an unknown list of stopped guests from an empty one", () => {
    const down = { id: "b", name: "B", ok: false as const, error: "down", alerts: null };
    expect(stoppedUnchecked({ generatedAt: 0, hosts: [up("a"), down] })).toBe(false);
    expect(stoppedUnchecked({ generatedAt: 0, hosts: [up("a"), up("c", { stoppedOnboot: null })] })).toBe(true);
  });
  it("is empty without data", () => {
    expect(needsAttention(undefined)).toEqual([]);
  });
});

describe("hostCardView", () => {
  const DAY = 86400;
  const host = (o: Partial<HostUp> = {}) =>
    up("a", {
      cpu: 0.1,
      mem: { used: 2, total: 8 },
      uptime: 3 * DAY + 100,
      guestList: [{ type: "qemu", vmid: 100, name: "db", status: "running", cpu: 0.2 }],
      stoppedOnboot: [],
      soonestFull: { storage: "local", node: "a", daysTo100: 9.4, full100At: 1, bytesPerDay: 2 },
      ...o,
    });

  it("keeps what the card draws and drops what it does not", () => {
    const v = hostCardView(host());
    expect(v).toMatchObject({ id: "a", cpu: 0.1, mem: { used: 2, total: 8 }, uptime: "3d", soonestFull: { storage: "local", node: "a", hint: "full in ~9 d", level: "warn" } });
    expect(v).not.toHaveProperty("guestList");
    expect(v).not.toHaveProperty("stoppedOnboot");
    // Not growing, or too far away: no line on the card.
    expect(hostCardView(host({ soonestFull: { storage: "local", node: "a", daysTo100: 9, full100At: 1, bytesPerDay: null } }))).toMatchObject({ soonestFull: null });
    expect(hostCardView(host({ soonestFull: null }))).toMatchObject({ soonestFull: null });
    const down = { id: "b", name: "B", ok: false as const, error: "unreachable", wol: true, alerts: null };
    expect(hostCardView(down)).toEqual(down);
  });

  it("does not notify the cards when a poll moves only what they do not draw", () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    const overview = (cpuGuest: number, uptime: number, hostCpu = 0.1): Overview => ({
      generatedAt: Date.now() + uptime,
      hosts: [
        host({ uptime, cpu: hostCpu, guestList: [{ type: "qemu", vmid: 100, status: "running", cpu: cpuGuest }], soonestFull: { storage: "local", node: "a", daysTo100: 9.4, full100At: uptime, bytesPerDay: uptime } }),
        { id: "b", name: "B", ok: false, error: "unreachable", alerts: null },
      ],
    });
    client.setQueryData(overviewKey, overview(0.2, 3 * DAY));
    const observer = new QueryObserver(client, { queryKey: overviewKey, queryFn: async () => overview(0, 0), select: hostCardViews });
    observer.trackProp("data");
    const seen: unknown[] = [];
    const off = observer.subscribe((r) => seen.push(r.data));
    const before = seen.length;
    const first = observer.getCurrentResult().data;

    // Guest usage, uptime seconds, forecast timestamps and generatedAt move: nothing to draw.
    client.setQueryData(overviewKey, overview(0.9, 3 * DAY + 5));
    expect(seen.length).toBe(before);
    expect(observer.getCurrentResult().data).toBe(first);

    // The host's CPU moves: only that card's view changes, the other keeps its identity.
    client.setQueryData(overviewKey, overview(0.9, 3 * DAY + 10, 0.5));
    expect(seen.length).toBe(before + 1);
    const next = observer.getCurrentResult().data;
    expect(next?.[0]).not.toBe(first?.[0]);
    expect(next?.[1]).toBe(first?.[1]);
    off();
  });
});

describe("hostBriefs", () => {
  it("is equal while only gauges, guest usage and alert texts move, and not when an alert opens", () => {
    const at = (cpu: number, open: number): Overview => ({
      generatedAt: cpu,
      hosts: [up("a", { cpu, uptime: cpu, guestList: [{ type: "qemu", vmid: 100, status: "running", cpu }], alerts: { open, critical: 0, items: [] } }), { id: "b", name: "B", ok: false, error: `down ${cpu}`, alerts: null }],
    });
    expect(hostBriefs(at(1, 0))).toEqual(hostBriefs(at(2, 0)));
    expect(hostBriefs(at(1, 0))).not.toEqual(hostBriefs(at(1, 1)));
    expect(hostBriefs(at(1, 0))[1]).toEqual({ id: "b", ok: false, alerts: null });
  });
});

describe("onHost", () => {
  it("adds the host parameter", () => {
    expect(onHost("/guests/qemu/100", "branch")).toBe("/guests/qemu/100?host=branch");
    expect(onHost("/node?tab=x", "a b")).toBe("/node?tab=x&host=a%20b");
  });
});

describe("switching hosts", () => {
  it("keeps the cross-host overview cached while dropping the host's own data", () => {
    queryClient.setQueryData(overviewKey, { generatedAt: 1, hosts: [] });
    queryClient.setQueryData(qk.resources, []);
    switchHost("b");
    expect(queryClient.getQueryData(overviewKey)).toEqual({ generatedAt: 1, hosts: [] });
    expect(queryClient.getQueryData(qk.resources)).toBeUndefined();
  });

  it("does not discard an overview read that straddles a switch", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    vi.stubGlobal("fetch", async () => {
      await gate;
      return new Response('{"generatedAt":2,"hosts":[]}');
    });
    setHostId("a");
    const read = app.get("overview");
    setHostId("b");
    release();
    await expect(read).resolves.toEqual({ generatedAt: 2, hosts: [] });
  });
});

describe("hostsLine", () => {
  const down = { id: "c", name: "C", ok: false as const, error: "down", alerts: null };
  it("totals the guests of the hosts that answer and names the ones that do not", () => {
    const hosts = [up("a", { guests: { running: 14, total: 17 } }), up("b", { guests: { running: 7, total: 9 } })];
    expect(hostsLine({ generatedAt: 0, hosts })).toEqual({ hosts: "2 hosts", down: null, running: "21 of 26" });
    expect(hostsLine({ generatedAt: 0, hosts: [...hosts, down] })).toEqual({ hosts: "3 hosts", down: "1 down", running: "21 of 26" });
    expect(hostsLine({ generatedAt: 0, hosts: [down] })).toEqual({ hosts: "1 host", down: "1 down", running: null });
  });
});

describe("topStorages", () => {
  const st = (storage: string, pct: number, status = "available") => ({ storage, disk: pct, maxdisk: 100, status });
  const level = (s: { disk: number }) => (s.disk >= 90 ? "crit" : s.disk >= 75 ? "warn" : "normal");
  const names = (list: ReturnType<typeof st>[], n = 3) => topStorages(list, n, level).map((s) => s.storage);

  it("shows the unavailable and warned ones first, then the fullest", () => {
    expect(names([st("a", 10), st("b", 50), st("c", 80), st("d", 95), st("e", 0, "inactive")], 4)).toEqual(["e", "d", "c", "b"]);
  });
  it("keeps its order while the numbers wobble", () => {
    expect(names([st("b", 41), st("a", 40)])).toEqual(["a", "b"]);
    expect(names([st("b", 40), st("a", 41)])).toEqual(["a", "b"]);
  });
});
