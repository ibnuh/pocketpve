import { describe, expect, it } from "vitest";
import { createApp } from "./app.ts";
import { loadConfig } from "./config.ts";
import { createHostRegistry, makeHost } from "./hosts.ts";
import { signSession } from "./session.ts";
import { PveError, type Pve, type PveResult } from "./pve.ts";
import { unavailable, type RebootStatus } from "./reboot.ts";
import { createOverview, DOWN_GRACE_MS, STALE_DOWN_MS, summarize, type OverviewAlertInput, type OverviewHostOk, type OverviewSource } from "./overview.ts";

const GiB = 1024 ** 3;
const RESOURCES = [
  { type: "node", node: "pve1", cpu: 0.25, mem: 4 * GiB, maxmem: 16 * GiB, disk: 10 * GiB, maxdisk: 100 * GiB, uptime: 99 },
  { type: "qemu", vmid: 100, node: "pve1", name: "web", status: "running", cpu: 0.1, mem: GiB, maxmem: 2 * GiB, template: 0 },
  { type: "lxc", vmid: 101, node: "pve1", name: "db", status: "stopped", template: 0 },
  { type: "lxc", vmid: 102, node: "pve1", name: "scratch", status: "stopped", template: 0 },
  { type: "qemu", vmid: 9000, node: "pve1", name: "tmpl", status: "stopped", template: 1 },
  { type: "storage", storage: "local", node: "pve1", disk: 90, maxdisk: 100, status: "available" },
  { type: "storage", storage: "big", node: "pve1", disk: 10, maxdisk: 100, status: "available" },
];
const STATUS = { cpu: 0, memory: { used: 5 * GiB, total: 16 * GiB }, rootfs: { used: 20 * GiB, total: 100 * GiB }, uptime: 123 };

type Handler = (path: string) => Promise<unknown> | unknown;

function fakePve(handler: Handler, node: string | null = "pve1"): Pve & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async request(_method: string, path: string): Promise<PveResult> {
      calls.push(path);
      return { status: 200, data: await handler(path) };
    },
    websocket: () => {
      throw new Error("not used");
    },
    localNode: async () => node,
    close: async () => {},
  };
}

const reboot = (required: boolean): { read(): Promise<RebootStatus> } => ({
  read: async () => ({ ...unavailable(0), available: true, required, source: "ssh" }),
});

const healthy: Handler = (path) => {
  if (path === "cluster/resources") return RESOURCES;
  if (path === "nodes/pve1/status") return STATUS;
  if (path === "nodes/pve1/lxc/101/config") return { onboot: 1 };
  if (path === "nodes/pve1/lxc/102/config") return {};
  throw new PveError(404, `unexpected ${path}`);
};

const host = (id: string, handler: Handler, required = false): OverviewSource & { pve: { calls: string[] } } => ({
  id,
  name: id.toUpperCase(),
  pve: fakePve(handler),
  rebootRequired: reboot(required),
});

const never = () => new Promise<never>(() => {});

describe("summarize", () => {
  it("counts guests without templates, lists full storages and falls back to the resources CPU", () => {
    const s = summarize({ id: "a", name: "A" }, RESOURCES, "pve1", STATUS);
    expect(s.guests).toEqual({ running: 1, total: 3 });
    expect(s.guestList.map((g) => g.vmid)).toEqual([100, 101, 102]);
    expect(s.storages).toEqual([{ storage: "local", node: "pve1", used: 90, total: 100 }]);
    expect(s.cpu).toBe(0.25); // node status said 0 (pvestatd warming up)
    expect(s.mem).toEqual({ used: 5 * GiB, total: 16 * GiB });
    expect(s.rootfs).toEqual({ used: 20 * GiB, total: 100 * GiB });
  });

  it("counts the nodes of a cluster, online and in total", () => {
    const cluster = [
      ...RESOURCES.map((r) => (r.type === "node" ? { ...r, status: "online" } : r)),
      { type: "node", node: "pve2", status: "online", cpu: 0.5 },
      { type: "node", node: "pve3", status: "offline" },
    ];
    expect(summarize({ id: "a", name: "A" }, cluster, "pve1", STATUS).nodes).toEqual({ online: 2, total: 3 });
    expect(summarize({ id: "a", name: "A" }, cluster, "pve1", STATUS).cpu).toBe(0.25); // still the local node
    expect(summarize({ id: "a", name: "A" }, RESOURCES, "pve1", STATUS).nodes.total).toBe(1);
  });

  it("uses the resources node entry when the node status is missing", () => {
    const s = summarize({ id: "a", name: "A" }, RESOURCES, null, undefined);
    expect(s.node).toBe("pve1");
    expect(s.mem).toEqual({ used: 4 * GiB, total: 16 * GiB });
    expect(s.rootfs).toEqual({ used: 10 * GiB, total: 100 * GiB });
    expect(s.uptime).toBe(99);
  });
});

describe("createOverview", () => {
  it("summarises every host, with alerts, reboot and stopped onboot guests", async () => {
    const alerts: OverviewAlertInput[] = [
      { id: "a/1", rule: "storage", severity: "warning", title: "local is 90% full", url: "/storage/local?host=a", host: "a", firstSeen: 1 },
      { id: "a/2", rule: "smart", severity: "critical", title: "Disk failing", url: "/node?host=a", host: "a", firstSeen: 2 },
      { id: "b/1", rule: "storage", severity: "warning", title: "other host", url: "/?host=b", host: "b", firstSeen: 3 },
    ];
    const ov = createOverview({ hosts: [host("a", healthy, true)], openAlerts: () => alerts });
    const { hosts } = await ov.read();
    const a = hosts[0] as OverviewHostOk;
    expect(a.ok).toBe(true);
    expect(a.rebootRequired).toBe(true);
    expect(a.alerts?.open).toBe(2);
    expect(a.alerts?.critical).toBe(1);
    expect(a.alerts?.items[0]?.title).toBe("Disk failing"); // critical first
    expect(a.stoppedOnboot).toEqual([{ type: "lxc", vmid: 101, name: "db" }]);
  });

  it("does not list a guest twice when it already has a 'stopped unexpectedly' alert", async () => {
    const alerts: OverviewAlertInput[] = [
      { id: "a/g", rule: "guestStopped", severity: "critical", title: "db stopped", url: "/guests/lxc/101?host=a", host: "a", firstSeen: 1 },
    ];
    const a = host("a", healthy);
    const { hosts } = await createOverview({ hosts: [a], openAlerts: () => alerts }).read();
    expect((hosts[0] as OverviewHostOk).stoppedOnboot).toEqual([]);
    expect(a.pve.calls).not.toContain("nodes/pve1/lxc/101/config");
  });

  it("does not list a stopped guest whose stop is acknowledged, snoozed or muted", async () => {
    const a = host("a", healthy);
    const { hosts } = await createOverview({ hosts: [a], openAlerts: () => [], handledGuests: () => new Set(["a/lxc/101"]) }).read();
    expect((hosts[0] as OverviewHostOk).stoppedOnboot).toEqual([]);
    const other = await createOverview({ hosts: [host("a", healthy)], openAlerts: () => [], handledGuests: () => new Set(["b/lxc/101"]) }).read();
    expect((other.hosts[0] as OverviewHostOk).stoppedOnboot).toEqual([{ type: "lxc", vmid: 101, name: "db" }]);
  });

  it("reports a host that fails as down and still answers for the others", async () => {
    const down = host("down", () => {
      throw new PveError(502, "Proxmox is unreachable (ECONNREFUSED)");
    });
    const { hosts } = await createOverview({ hosts: [down, host("a", healthy)] }).read();
    expect(hosts[0]).toMatchObject({ id: "down", ok: false, error: "Proxmox is unreachable (ECONNREFUSED)", alerts: null });
    expect(hosts[1]).toMatchObject({ id: "a", ok: true });
    // No further reads on a host that did not answer cluster/resources.
    expect(down.pve.calls).toEqual(["cluster/resources"]);
  });

  it("says whether a down host has Wake-on-LAN, and nothing more about it", async () => {
    const fail = () => {
      throw new PveError(502, "Proxmox is unreachable (ECONNREFUSED)");
    };
    const sleepy = { ...host("sleepy", fail), wake: async () => ({ method: "local" }) };
    const { hosts } = await createOverview({ hosts: [sleepy, host("plain", fail)] }).read();
    expect(hosts.map((h) => !h.ok && h.wol)).toEqual([true, false]);
    expect(JSON.stringify(hosts)).not.toMatch(/mac|via|local/i);
  });

  it("gives up on a host that does not answer within the timeout, without waiting for it", async () => {
    const hung = host("hung", never);
    const started = Date.now();
    const { hosts } = await createOverview({ hosts: [hung, host("a", healthy)], timeoutMs: 80 }).read();
    expect(Date.now() - started).toBeLessThan(1000);
    expect(hosts[0]).toMatchObject({ id: "hung", ok: false, error: "Proxmox did not answer in time" });
    expect(hosts[1]).toMatchObject({ id: "a", ok: true });
  });

  it("keeps a host up when only the slow extras miss the deadline", async () => {
    const slow = host("slow", (path) => (path === "cluster/resources" ? RESOURCES : never()));
    slow.rebootRequired = { read: never };
    const { hosts } = await createOverview({ hosts: [slow], timeoutMs: 80 }).read();
    const s = hosts[0] as OverviewHostOk;
    expect(s.ok).toBe(true);
    expect(s.rebootRequired).toBeNull();
    expect(s.cpu).toBe(0.25);
    expect(s.stoppedOnboot).toBeNull();
  });

  it("caches the answer for the TTL and shares one run between concurrent callers", async () => {
    let t = 1000;
    const a = host("a", healthy);
    const ov = createOverview({ hosts: [a], now: () => t, ttlMs: 5000 });
    const [x, y] = await Promise.all([ov.read(), ov.read()]);
    expect(x).toBe(y);
    const reads = () => a.pve.calls.filter((p) => p === "cluster/resources").length;
    expect(reads()).toBe(1);
    t += 4000;
    await ov.read();
    expect(reads()).toBe(1);
    t += 2000;
    await ov.read();
    expect(reads()).toBe(2);
    // onboot is cached far longer: the config was read once.
    expect(a.pve.calls.filter((p) => p.endsWith("/101/config"))).toHaveLength(1);
  });

  it("shows the last reboot answer while a newer one is read, instead of waiting for SSH", async () => {
    let finish: (s: RebootStatus) => void = () => {};
    const last = { ...unavailable(0), available: true, required: true, source: "ssh" as const };
    const source: OverviewSource = {
      ...host("a", healthy),
      rebootRequired: { read: () => new Promise<RebootStatus>((r) => (finish = r)), peek: () => last },
    };
    const { hosts } = await createOverview({ hosts: [source] }).read();
    expect((hosts[0] as OverviewHostOk).rebootRequired).toBe(true);
    finish({ ...last, required: false });
  });

  it("asks for cluster/resources and node status through the shared read cache", async () => {
    const seen: [string, unknown][] = [];
    const pve = fakePve(healthy);
    const source = host("a", healthy);
    source.pve = { ...pve, request: async (m: string, path: string, options?: unknown) => (seen.push([path, options]), pve.request(m, path)) } as typeof source.pve;
    await createOverview({ hosts: [source] }).read();
    expect(seen.find(([p]) => p === "cluster/resources")?.[1]).toMatchObject({ maxAgeMs: expect.any(Number) });
    expect(seen.find(([p]) => p === "nodes/pve1/status")?.[1]).toMatchObject({ maxAgeMs: expect.any(Number) });
  });

  it("forgets the onboot flag of a guest that is gone", async () => {
    let list = RESOURCES;
    const a = host("a", (path) => (path === "cluster/resources" ? list : healthy(path)));
    let t = 0;
    const overview = createOverview({ hosts: [a], now: () => t, ttlMs: 0 });
    await overview.read();
    list = RESOURCES.filter((r) => r.vmid !== 101);
    t += 1;
    await overview.read();
    list = RESOURCES;
    t += 1;
    await overview.read(); // 101 is back: its config is read again, not taken from before
    expect(a.pve.calls.filter((p) => p.endsWith("/101/config"))).toHaveLength(2);
  });

  it("answers without alerts when the alerts service is off or throws", async () => {
    const { hosts } = await createOverview({
      hosts: [host("a", healthy)],
      openAlerts: () => {
        throw new Error("boom");
      },
    }).read();
    expect((hosts[0] as OverviewHostOk).alerts).toBeNull();
  });
});

describe("createOverview with a host that is down", () => {
  const refused = () => {
    throw new PveError(502, "Proxmox is unreachable (ECONNREFUSED)");
  };
  /** A host whose behaviour the test changes between reads. */
  const switchable = (id: string, handler: Handler) => {
    const state = { handler };
    return { state, source: host(id, (path) => state.handler(path)) };
  };
  const reads = (source: { pve: { calls: string[] } }) => source.pve.calls.filter((p) => p === "cluster/resources").length;
  /** A cluster/resources answer the test gives when it likes. */
  const held = () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    return { release, handler: (async (path) => (await gate, healthy(path))) satisfies Handler };
  };
  const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

  it("waits the deadline once, then answers without the hanging host, one retry at a time", async () => {
    const b = switchable("b", never);
    let list = RESOURCES;
    const a = host("a", (path) => (path === "cluster/resources" ? list : healthy(path)));
    let t = 0;
    const ov = createOverview({ hosts: [b.source, a], now: () => t, ttlMs: 0, timeoutMs: 1000 });
    expect((await ov.read()).hosts[0]).toMatchObject({ ok: false, error: "Proxmox did not answer in time" });
    list = RESOURCES.filter((r) => r.vmid !== 102);
    const started = performance.now();
    const second = await ov.read();
    await ov.read();
    expect(performance.now() - started).toBeLessThan(900); // neither waited for the deadline
    expect(second.hosts[0]).toMatchObject({ ok: false, error: "Proxmox did not answer in time" });
    expect((second.hosts[1] as OverviewHostOk).guests.total).toBe(2);
    expect(reads(b.source)).toBe(2);
  });

  it("reports a host down after the deadline when it goes down", async () => {
    const b = switchable("b", healthy);
    const ov = createOverview({ hosts: [b.source], ttlMs: 0, timeoutMs: 80 });
    expect((await ov.read()).hosts[0]).toMatchObject({ ok: true });
    b.state.handler = never;
    expect((await ov.read()).hosts[0]).toMatchObject({ ok: false, error: "Proxmox did not answer in time" });
  });

  it("takes the newest error", async () => {
    const b = switchable("b", refused);
    const ov = createOverview({ hosts: [b.source], ttlMs: 0 });
    await ov.read();
    b.state.handler = () => {
      throw new PveError(401, "Bad token");
    };
    await ov.read(); // starts the retry that sees the new error
    await settled();
    expect((await ov.read()).hosts[0]).toMatchObject({ ok: false, error: "Bad token" });
  });

  it("sends the current alerts with a remembered down entry", async () => {
    const b = switchable("b", refused);
    let alerts: OverviewAlertInput[] = [];
    const ov = createOverview({ hosts: [b.source], openAlerts: () => alerts, ttlMs: 0 });
    await ov.read();
    b.state.handler = never;
    alerts = [{ id: "b/1", rule: "host", severity: "critical", title: "b is down", url: "/?host=b", host: "b", firstSeen: 1 }];
    expect((await ov.read()).hosts[0]).toMatchObject({ ok: false, alerts: { open: 1, critical: 1 } });
    alerts = [];
    expect((await ov.read()).hosts[0]).toMatchObject({ ok: false, alerts: { open: 0, critical: 0 } });
  });

  it("drops the cached answer when a retry finds the host up", async () => {
    const b = switchable("b", refused);
    let t = 0;
    const ov = createOverview({ hosts: [b.source], now: () => t });
    await ov.read();
    const back = held();
    b.state.handler = back.handler;
    t += 6000;
    expect((await ov.read()).hosts[0]).toMatchObject({ ok: false }); // cached from here on
    back.release();
    await settled();
    expect((await ov.read()).hosts[0]).toMatchObject({ ok: true }); // within the TTL
  });

  it("uses a retry that ends while other hosts are still being read", async () => {
    const a = switchable("a", healthy);
    const b = switchable("b", refused);
    const ov = createOverview({ hosts: [a.source, b.source], ttlMs: 0 });
    await ov.read();
    const slow = held();
    const back = held();
    a.state.handler = slow.handler;
    b.state.handler = back.handler;
    const pending = ov.read();
    back.release();
    await settled();
    slow.release();
    expect((await pending).hosts.map((h) => h.ok)).toEqual([true, true]);
  });

  it("does not keep a 'down' answer that was built while the host came back", async () => {
    // The retry gets a longer head start each round, so some round ends it in the gap between
    // the answer being put together and being cached.
    for (let hops = 0; hops < 60; hops++) {
      const a = switchable("a", healthy);
      const b = switchable("b", refused);
      let t = 0;
      const ov = createOverview({ hosts: [a.source, b.source], now: () => t });
      await ov.read();
      const slow = held();
      const back = held();
      a.state.handler = slow.handler;
      b.state.handler = back.handler;
      t += 6000;
      const pending = ov.read();
      await settled();
      back.release();
      for (let i = 0; i < hops; i++) await null;
      slow.release();
      await pending;
      await settled();
      expect((await ov.read()).hosts[1], `retry released ${hops} ticks early`).toMatchObject({ ok: true });
    }
  });

  it("shows a host that came back long ago as up on the first read", async () => {
    const b = switchable("b", refused);
    let t = 0;
    const ov = createOverview({ hosts: [b.source, host("a", healthy)], now: () => t, graceMs: 2000 });
    await ov.read();
    b.state.handler = async (path) => (await new Promise((r) => setTimeout(r, 20)), healthy(path));
    t += STALE_DOWN_MS + 1;
    expect((await ov.read()).hosts[0]).toMatchObject({ ok: true });
  });

  it("waits to the end for an old down host that answers within the grace", async () => {
    let up = false;
    // Alive at once, but the rest of the card takes longer than the grace.
    const back = host("b", async (path) => {
      if (!up) throw new PveError(502, "Proxmox is unreachable");
      if (path !== "cluster/resources") await new Promise((r) => setTimeout(r, 100));
      return healthy(path);
    });
    let t = 0;
    const ov = createOverview({ hosts: [back, host("a", healthy)], now: () => t, graceMs: 30 });
    await ov.read();
    up = true;
    t += STALE_DOWN_MS + 1;
    expect((await ov.read()).hosts.map((h) => h.ok)).toEqual([true, true]);
  });

  it("holds a read after the first one up only briefly for a host that hangs", async () => {
    let t = 0;
    const ov = createOverview({ hosts: [host("b", never), host("a", healthy)], now: () => t, timeoutMs: 1000 });
    await ov.read();
    // The retry is still running when the next build starts.
    t += STALE_DOWN_MS + 1;
    const started = performance.now();
    const { hosts } = await ov.read();
    expect(hosts.map((h) => h.ok)).toEqual([false, true]);
    expect(performance.now() - started).toBeLessThan(900); // the grace, not the deadline
  });

  it("gives up on an old down host after the grace", async () => {
    const b = switchable("b", refused);
    let t = 0;
    const ov = createOverview({ hosts: [b.source], now: () => t, graceMs: 30 });
    await ov.read();
    b.state.handler = never;
    t += STALE_DOWN_MS + 1;
    expect((await ov.read()).hosts[0]).toMatchObject({ ok: false, error: "Proxmox is unreachable (ECONNREFUSED)" });
  });
});

describe("GET /api/overview", () => {
  const env = {
    PVE_URL: "https://pve.test:8006",
    PVE_TOKEN_ID: "root@pam!test",
    PVE_TOKEN_SECRET: "secret",
    APP_PASSWORD: "correct horse",
    SESSION_SECRET: "0123456789abcdef".repeat(3),
  };

  it("needs a session and answers every host whatever X-PocketPVE-Host says", async () => {
    const config = loadConfig(env);
    const app = createApp({
      config,
      hosts: createHostRegistry(config.hosts.map((h) => makeHost(h, { pve: fakePve(healthy), rebootRequired: { ...reboot(false), invalidate: () => {} } }))),
      vnc: async () => ({ id: "x", password: "y" }),
      distDir: "/nonexistent",
    });
    expect((await app.request("/api/overview")).status).toBe(401);
    const res = await app.request("/api/overview", { headers: { cookie: `pp_session=${signSession(config.sessionKey)}` } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { hosts: OverviewHostOk[] };
    expect(body.hosts).toHaveLength(1);
    expect(body.hosts[0]).toMatchObject({ id: "default", ok: true, alerts: null, guests: { running: 1, total: 3 } });
  });
});
