import { describe, expect, it } from "vitest";
import { createApp } from "./app.ts";
import { loadConfig } from "./config.ts";
import { createHostRegistry, makeHost } from "./hosts.ts";
import { signSession } from "./session.ts";
import { PveError, TOGETHER, type Pve, type PveResult } from "./pve.ts";
import { unavailable, type RebootStatus } from "./reboot.ts";
import { createOverview, ONBOOT_MAX_AGE_MS, ONBOOT_TTL_MS, STALE_DOWN_MS, summarize, type OverviewAlertInput, type OverviewHostOk, type OverviewSource } from "./overview.ts";
import { pveStub, TEST_ENV } from "./test-support.ts";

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
    ...pveStub(node),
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
    expect([...down.pve.calls].sort()).toEqual(["cluster/resources", "nodes/pve1/status"]);
  });

  it("asks for the node status along with the resources, but a host that was down only one thing", async () => {
    let t = 0;
    let answer = () => {};
    let on = true;
    const a = host("a", async (path) => {
      if (!on) throw new PveError(502, "Proxmox is unreachable (ECONNREFUSED)", undefined, "unreachable");
      if (path === "cluster/resources") await new Promise<void>((r) => (answer = r));
      return healthy(path);
    });
    const ov = createOverview({ hosts: [a], now: () => t });
    const first = ov.read();
    await expect.poll(() => a.pve.calls).toContain("nodes/pve1/status");
    answer();
    expect((await first).hosts[0]).toMatchObject({ ok: true, uptime: STATUS.uptime });
    on = false;
    for (const expected of [["cluster/resources", "nodes/pve1/status"], ["cluster/resources"]]) {
      t += 6000;
      a.pve.calls.length = 0;
      expect((await ov.read()).hosts[0]!.ok).toBe(false);
      expect([...a.pve.calls].sort()).toEqual(expected);
    }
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

describe("createOverview: onboot reads behind the answer", () => {
  const nodeRow = (node: string) => ({ type: "node", node, status: "online", cpu: 0.1, mem: GiB, maxmem: 8 * GiB, disk: GiB, maxdisk: 10 * GiB, uptime: 50 });
  const stoppedCts = (count: number, node = "pve1", first = 200) =>
    Array.from({ length: count }, (_, i) => ({ type: "lxc", vmid: first + i, node, name: `ct-${first + i}`, status: "stopped", template: 0 }));
  /** A host with these stopped containers; `config` answers their config reads. */
  const withStopped = (resources: unknown[], config: (vmid: number, path: string) => unknown) =>
    host("a", (path) => {
      if (path === "cluster/resources") return resources;
      if (path.endsWith("/status")) return STATUS;
      const vmid = /\/lxc\/(\d+)\/config$/.exec(path)?.[1];
      if (vmid) return config(Number(vmid), path);
      throw new PveError(404, `unexpected ${path}`);
    });
  const configReads = (source: { pve: { calls: string[] } }) => source.pve.calls.filter((p) => p.endsWith("/config")).length;
  const listed = async (ov: { read(): Promise<{ hosts: unknown[] }> }) => (await ov.read()).hosts.map((h) => (h as OverviewHostOk).stoppedOnboot?.map((g) => g.vmid) ?? null)[0];
  const gate = () => {
    let open = () => {};
    const opened = new Promise<void>((resolve) => (open = resolve));
    return { open, opened };
  };
  const settled = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

  it("answers after the short wait, says unknown, and has the whole list at the next call", async () => {
    const g = gate();
    const a = withStopped([nodeRow("pve1"), ...stoppedCts(8)], async () => (await g.opened, { onboot: 1 }));
    const ov = createOverview({ hosts: [a], onbootWaitMs: 30 });
    const started = performance.now();
    expect(await listed(ov)).toBeNull();
    expect(performance.now() - started).toBeLessThan(1000); // not the 3 s deadline
    g.open();
    await settled(5);
    // Within the 5 s the answer is cached for, and without asking for anything else again.
    expect(await listed(ov)).toHaveLength(8);
    expect(configReads(a)).toBe(8);
    const resourceReads = () => a.pve.calls.filter((p) => p === "cluster/resources").length;
    expect(resourceReads()).toBe(1);
    // One object as long as nothing changes: the route serialises it once.
    expect(await ov.read()).toBe(await ov.read());
    expect(resourceReads()).toBe(1);
  });

  it("never claims an empty list while a guest is unread or its read fails", async () => {
    const g = gate();
    let broken = true;
    const a = withStopped([nodeRow("pve1"), ...stoppedCts(3)], async (vmid) => {
      if (vmid !== 202) return {};
      await g.opened;
      if (broken) throw new PveError(500, "configuration file does not exist");
      return {};
    });
    const ov = createOverview({ hosts: [a], ttlMs: 0, onbootWaitMs: 20 });
    expect(await listed(ov)).toBeNull(); // two known to be off, one not read
    g.open();
    await settled();
    expect(await listed(ov)).toBeNull();
    broken = false;
    expect(await listed(ov)).toEqual([]);
  });

  it("lists the guests it knows while others are still unread", async () => {
    const a = withStopped([nodeRow("pve1"), ...stoppedCts(2)], (vmid) => (vmid === 200 ? { onboot: 1 } : never()));
    expect(await listed(createOverview({ hosts: [a], onbootWaitMs: 20 }))).toEqual([200]);
  });

  it("refreshes old flags behind the answer, in one run, and waits only when it starts it", async () => {
    let t = 1000;
    let hold = gate();
    hold.open();
    let on201 = 0;
    const a = withStopped([nodeRow("pve1"), ...stoppedCts(2)], async (vmid) => (await hold.opened, { onboot: vmid === 200 ? 1 : on201 }));
    const ov = createOverview({ hosts: [a], now: () => t, ttlMs: 0, onbootWaitMs: 300 });
    expect(await listed(ov)).toEqual([200]);
    t += ONBOOT_TTL_MS;
    on201 = 1;
    hold = gate();
    expect(await listed(ov)).toEqual([200]);
    const started = performance.now();
    expect(await listed(ov)).toEqual([200]);
    expect(performance.now() - started).toBeLessThan(200);
    expect(configReads(a)).toBe(4);
    hold.open();
    await settled(5);
    expect(await listed(ov)).toEqual([200, 201]);
    expect(configReads(a)).toBe(4);
  });

  it("shows a quick refresh in the same answer", async () => {
    let t = 0;
    let on = 0;
    const a = withStopped([nodeRow("pve1"), ...stoppedCts(1)], () => ({ onboot: on }));
    const ov = createOverview({ hosts: [a], now: () => t, ttlMs: 0 });
    expect(await listed(ov)).toEqual([]);
    on = 1;
    t += ONBOOT_TTL_MS;
    expect(await listed(ov)).toEqual([200]);
  });

  it("does not trust an empty list from long ago", async () => {
    let t = 0;
    let config: () => unknown = () => ({});
    const a = withStopped([nodeRow("pve1"), ...stoppedCts(1)], () => config());
    const ov = createOverview({ hosts: [a], now: () => t, ttlMs: 0, onbootWaitMs: 10 });
    expect(await listed(ov)).toEqual([]);
    config = never;
    t += ONBOOT_MAX_AGE_MS;
    expect(await listed(ov)).toBeNull();
  });

  it("reads a guest again right after its config was written, and drops a read that overlapped", async () => {
    let on = 0;
    let hold: ReturnType<typeof gate> | null = null;
    const a = withStopped([nodeRow("pve1"), ...stoppedCts(1)], async () => {
      const answer = { onboot: on };
      await hold?.opened;
      return answer;
    });
    const ov = createOverview({ hosts: [a], onbootWaitMs: 20 });
    expect(await listed(ov)).toEqual([]);
    hold = gate();
    ov.configWritten("a", "lxc", 200);
    expect(await listed(ov)).toBeNull(); // this read has the old flag
    on = 1;
    ov.configWritten("a", "lxc", 200);
    hold.open();
    await settled(5);
    hold = null;
    expect(await listed(ov)).toEqual([200]);
    expect(configReads(a)).toBe(3);
  });

  it("reads 3 configs at a time for the whole host, whatever the number of nodes", async () => {
    let running = 0;
    let most = 0;
    const nodes = ["pve1", "pve2", "pve3"];
    const a = withStopped([...nodes.map(nodeRow), ...nodes.flatMap((n, i) => stoppedCts(4, n, 300 + 10 * i))], async () => {
      most = Math.max(most, ++running);
      await settled(2);
      running--;
      return { onboot: 1 };
    });
    expect(await listed(createOverview({ hosts: [a], onbootWaitMs: 2000 }))).toHaveLength(12);
    expect(most).toBe(3);
    expect(a.pve.calls).toContain("nodes/pve3/lxc/320/config");
  });

  it("stops when the host cannot be reached, and reads the rest once it can", async () => {
    let up = false;
    const a = withStopped([nodeRow("pve1"), nodeRow("pve2"), ...stoppedCts(12)], async (vmid) => {
      await settled(2);
      if (!up && vmid !== 200) throw new PveError(502, "Proxmox is unreachable (ECONNREFUSED)", undefined, "unreachable");
      return { onboot: 1 };
    });
    const ov = createOverview({ hosts: [a], ttlMs: 0, onbootWaitMs: 1000 });
    await ov.read();
    expect(configReads(a)).toBeLessThanOrEqual(4);
    up = true;
    expect(await listed(ov)).toHaveLength(12);
  });

  it("stops when a later answer finds the host down", async () => {
    const g = gate();
    let up = true;
    const a = host("a", async (path) => {
      if (path === "cluster/resources") {
        if (!up) throw new PveError(502, "Proxmox is unreachable (ECONNREFUSED)", undefined, "unreachable");
        return [nodeRow("pve1"), nodeRow("pve2"), ...stoppedCts(12)];
      }
      if (path.endsWith("/config")) return await g.opened, { onboot: 1 };
      return STATUS;
    });
    const ov = createOverview({ hosts: [a], ttlMs: 0, onbootWaitMs: 10 });
    await ov.read();
    up = false;
    expect((await ov.read()).hosts[0]).toMatchObject({ ok: false });
    g.open();
    await settled(5);
    expect(configReads(a)).toBe(3);
  });

  it("sends the reads of a single node together, and never those of a cluster", async () => {
    const asked = async (...nodes: string[]) => {
      const a = withStopped([...nodes.map(nodeRow), ...stoppedCts(3)], () => ({ onboot: 1 }));
      const options: unknown[] = [];
      const { request } = a.pve;
      a.pve.request = (method, path, o) => (path.endsWith("/config") && options.push(o?.together ?? false), request(method, path, o));
      expect(await listed(createOverview({ hosts: [a] }))).toHaveLength(3);
      return options;
    };
    expect(await asked("pve1")).toEqual([true, true, true]);
    // Also those of the node asked: behind a shared address that may be another one at any time.
    expect(await asked("pve1", "pve2")).toEqual([false, false, false]);
  });

  it("asks a single node that cannot be reached for no more than is under way", async () => {
    const most = TOGETHER.connections * TOGETHER.depth;
    let up = false;
    const a = withStopped([nodeRow("pve1"), ...stoppedCts(3 * most)], async () => {
      await settled(2);
      if (!up) throw new PveError(502, "Proxmox is unreachable (ECONNREFUSED)", undefined, "unreachable");
      return { onboot: 1 };
    });
    const ov = createOverview({ hosts: [a], ttlMs: 0, onbootWaitMs: 1000 });
    await ov.read();
    expect(configReads(a)).toBe(most);
    up = true;
    expect(await listed(ov)).toHaveLength(3 * most);
  });

  it("skips the rest of a cluster node that does not answer, not the other nodes", async () => {
    const a = withStopped([nodeRow("pve1"), nodeRow("pve2"), ...stoppedCts(10, "pve2", 200), ...stoppedCts(10, "pve1", 300)], async (_, path) => {
      await settled(1);
      if (path.startsWith("nodes/pve2/")) throw new PveError(504, "Proxmox did not answer in time", undefined, "no-answer");
      return { onboot: 1 };
    });
    expect(await listed(createOverview({ hosts: [a], onbootWaitMs: 1000 }))).toHaveLength(10);
    expect(a.pve.calls.filter((p) => p.startsWith("nodes/pve2/") && p.endsWith("/config"))).toHaveLength(3);
  });
});

describe("GET /api/overview", () => {

  it("needs a session and answers every host whatever X-PocketPVE-Host says", async () => {
    const config = loadConfig(TEST_ENV);
    const app = createApp({
      config,
      hosts: createHostRegistry(config.hosts.map((h) => makeHost(h, { pve: fakePve(healthy), rebootRequired: { ...reboot(false), invalidate: () => {} } }))),
      vnc: async () => ({ id: "x", password: "y" }),
      distDir: "/nonexistent",
    });
    expect((await app.request("/api/overview")).status).toBe(401);
    // A phone may still name a host that was removed from HOSTS_FILE.
    const res = await app.request("/api/overview", { headers: { cookie: `pp_session=${signSession(config.sessionKey)}`, "x-pocketpve-host": "removed" } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { hosts: OverviewHostOk[] };
    expect(body.hosts).toHaveLength(1);
    expect(body.hosts[0]).toMatchObject({ id: "default", ok: true, alerts: null, guests: { running: 1, total: 3 } });
  });

  it("shows a start at boot change made through the app at the next call", async () => {
    let onboot = 1;
    const config = loadConfig(TEST_ENV);
    const pve = fakePve((path) => (path === "nodes/pve1/lxc/101/config" ? { onboot } : healthy(path)));
    const app = createApp({
      config,
      hosts: createHostRegistry(config.hosts.map((h) => makeHost(h, { pve, rebootRequired: { ...reboot(false), invalidate: () => {} } }))),
      vnc: async () => ({ id: "x", password: "y" }),
      distDir: "/nonexistent",
    });
    const headers = { cookie: `pp_session=${signSession(config.sessionKey)}`, "x-requested-with": "pocketpve", "content-type": "application/json" };
    const listed = async () => ((await (await app.request("/api/overview", { headers })).json()) as { hosts: OverviewHostOk[] }).hosts[0]!.stoppedOnboot;
    expect(await listed()).toHaveLength(1);
    onboot = 0;
    expect((await app.request("/api/pve/nodes/pve1/lxc/101/config", { method: "PUT", headers, body: '{"onboot":0}' })).status).toBe(200);
    expect(await listed()).toEqual([]);
  });
});
