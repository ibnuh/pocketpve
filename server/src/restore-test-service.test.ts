import { describe, expect, it } from "vitest";
import { LXC_VOLID, QEMU_VOLID, restoredConfig, World, type Fault, type Write } from "./restore-test.fake.ts";

async function run(world: World, volid = QEMU_VOLID, options: Parameters<World["server"]>[0] = {}) {
  const { tests, host } = world.server(options);
  const plan = await tests.plan(host, { node: "pve", volid });
  expect(plan.blocked).toBeNull();
  await tests.start(host, plan.planId!);
  await tests.idle();
  return { tests, host, plan, status: tests.status(host) };
}

const guestWrites = (world: World) => world.writes.filter((w) => w.vmid !== null);
const short = (w: Write) => `${w.method} ${w.path}`;

/** The originals are exactly as before. */
function originalsUntouched(world: World) {
  const fresh = new World();
  for (const id of [100, 103, 110]) expect(world.guests.get(id)).toEqual(fresh.guests.get(id));
  for (const v of fresh.volumes) expect(world.volumes).toContainEqual(v);
}

/** Every change went to the temporary guest, and every stop and delete found the marker on it. */
function onlyTheTemporaryGuest(world: World, vmid: number) {
  for (const w of guestWrites(world)) {
    expect(w.vmid).toBe(vmid);
    if (w.method === "DELETE" || w.path.endsWith("/status/stop")) expect(String(w.guest?.config.name ?? w.guest?.config.hostname)).toMatch(/^pp-test-[0-9a-f]{12}$/);
    if (w.method === "DELETE") expect(w.params).toEqual({ "destroy-unreferenced-disks": "0", purge: "0" });
    if (w.path.endsWith("/status/start")) {
      expect(Object.keys(w.guest!.config).filter((k) => /^(net|hostpci|usb|mp|dev)\d/.test(k))).toEqual([]);
      expect(w.guest!.config.onboot).toBe(0);
    }
    expect(w.params.force).toBeUndefined();
    expect(w.params.start).toBeUndefined();
  }
}

describe("test this backup", () => {
  it("restores, strips the network, starts, watches, stops and deletes a VM", async () => {
    const world = new World();
    const { plan, status } = await run(world);
    // 100 and 103 are guests, 101 has a left-over disk, 102 is in a job.
    expect(plan.vmid).toBe(104);
    expect(guestWrites(world).map(short)).toEqual([
      "POST nodes/pve/qemu",
      "PUT nodes/pve/qemu/104/config",
      "POST nodes/pve/qemu/104/status/start",
      "POST nodes/pve/qemu/104/agent/ping",
      "POST nodes/pve/qemu/104/agent/ping",
      "POST nodes/pve/qemu/104/agent/ping",
      "POST nodes/pve/qemu/104/status/stop",
      "DELETE nodes/pve/qemu/104",
    ]);
    expect(world.writes[0]!.params).toEqual({ vmid: "104", storage: "local-lvm", unique: "1", onboot: "0", archive: QEMU_VOLID, name: plan.name });
    expect(world.writes[1]!.params.delete).toBe("net0,ide2,scsi1,hostpci0,protection");
    expect(world.writes[1]!.params.cores).toBe("2");
    onlyTheTemporaryGuest(world, 104);
    originalsUntouched(world);
    expect(world.guests.has(104)).toBe(false);
    expect(status.active).toBeNull();
    expect(status.leftovers).toEqual([]);
    expect(status.results[0]).toMatchObject({ outcome: "passed", agent: "answered", vmid: 103, volid: QEMU_VOLID });
    expect(status.results[0]!.ranSeconds).toBeGreaterThanOrEqual(60);
    expect(world.activity.map((e) => e.action)).toEqual(["backup-test.result", "backup-test.cleanup"]);
    expect(world.data().runs).toEqual([]);
  });

  it("names its temporary guest while it runs and for a while after, so alerts can pass it over", async () => {
    const world = new World();
    const { tests, host } = world.server();
    const plan = await tests.plan(host, { node: "pve", volid: QEMU_VOLID });
    await tests.start(host, plan.planId!);
    expect(tests.copies(host.id)).toEqual([{ vmid: plan.vmid, name: null, from: expect.any(Number), to: null }]);
    await tests.idle();
    expect(tests.copies(host.id)).toEqual([{ vmid: plan.vmid, name: plan.name, from: expect.any(Number), to: expect.any(Number) }]);
  });

  it("does the same for a container and drops its bind mount", async () => {
    const world = new World();
    const { status, plan } = await run(world, LXC_VOLID);
    expect(world.writes[1]!.params.delete).toBe("mp0,net0");
    expect(status.results[0]).toMatchObject({ outcome: "passed", agent: "none", message: expect.stringContaining("what is inside was not checked") });
    onlyTheTemporaryGuest(world, plan.vmid);
    originalsUntouched(world);
    expect(world.temp()).toBeUndefined();
  });

  it.each([
    ["the restore task fails", (w: World) => (w.exits.qmrestore = "zstd: corrupt input"), "failed", /restore failed: zstd/],
    ["it does not start", (w: World) => (w.exits.qmstart = "start failed: QEMU exited"), "failed", /did not start/],
    ["it stops again", (w: World) => (w.dieAfter = 20_000), "failed", /then was stopped after \d+ s/],
    ["the agent never answers", (w: World) => (w.agentAfter = 1e9), "failed", /guest agent did not answer within 5 minutes/],
    [
      "a raw setting is unknown",
      (w: World) => (w.restored = (...a) => ({ ...restoredConfig(...a), "brand-new": "/dev/sda" })),
      "unsafe",
      /does not know \(brand-new\)/,
    ],
    [
      "a cloud-init drive belongs to the original",
      (w: World) => (w.restored = (...a) => ({ ...restoredConfig(...a), ide0: "local-lvm:vm-103-cloudinit,media=cdrom" })),
      "unsafe",
      /cloud-init drive of another guest/,
    ],
  ])("reports and cleans up when %s", async (_name, arrange, outcome, text) => {
    const world = new World();
    arrange(world);
    const { status } = await run(world);
    expect(status.results[0]).toMatchObject({ outcome });
    expect(status.results[0]!.message).toMatch(text);
    expect(status.leftovers).toEqual([]);
    expect(world.temp()).toBeUndefined();
    expect(world.guests.has(104)).toBe(false);
    originalsUntouched(world);
    if (outcome === "unsafe") expect(world.writes.some((w) => w.path.endsWith("/status/start"))).toBe(false);
    onlyTheTemporaryGuest(world, 104);
  });

  it("leaves a guest alone whose disk of the temporary id is on another storage", async () => {
    const world = new World();
    world.restored = (...a) => ({ ...restoredConfig(...a), scsi2: `other:vm-${a[1]}-disk-0,size=1G` });
    const { status } = await run(world);
    expect(world.writes.some((w) => w.method === "DELETE" || w.path.endsWith("/start"))).toBe(false);
    expect(status.leftovers[0]).toMatchObject({ vmid: 104, leftover: expect.stringContaining("may not have made") });
    expect(world.notes).toHaveLength(1);
  });

  it("never stops or deletes a guest that lost the marker", async () => {
    const world = new World();
    world.restored = (...a) => ({ ...restoredConfig(...a), name: "somebody-elses" });
    const { status } = await run(world);
    expect(guestWrites(world).map(short)).toEqual(["POST nodes/pve/qemu"]);
    expect(status.leftovers[0]!.leftover).toMatch(/does not carry this test's marker/);
  });

  it("cancels during the restore and while watching, and still cleans up", async () => {
    for (const phase of ["restore", "watch"] as const) {
      const world = new World();
      world.durations.qmrestore = 60_000;
      const { tests, host } = world.server();
      const plan = await tests.plan(host, { node: "pve", volid: QEMU_VOLID });
      const started = await tests.start(host, plan.planId!);
      while (tests.status(host).active?.phase !== phase) {
        expect(tests.status(host).active, `never reached ${phase}`).not.toBeNull();
        await Promise.resolve();
      }
      await tests.cancel(host, started.id);
      await tests.idle();
      expect(tests.status(host).last).toMatchObject({ outcome: "cancelled" });
      expect(tests.status(host).results).toEqual([]);
      expect(world.temp()).toBeUndefined();
      expect(world.guests.has(plan.vmid)).toBe(false);
      originalsUntouched(world);
    }
  });

  it("keeps a failed cleanup visible, and Retry finishes it", async () => {
    const world = new World();
    world.exits.qmdestroy = "storage is offline";
    const { tests, host, status } = await run(world);
    expect(status.leftovers[0]).toMatchObject({ vmid: 104, leftover: expect.stringContaining("storage is offline") });
    expect(status.results[0]).toMatchObject({ outcome: "passed" });
    expect(world.notes).toHaveLength(1);
    delete world.exits.qmdestroy;
    tests.retry(host, status.leftovers[0]!.id);
    await tests.idle();
    expect(tests.status(host).leftovers).toEqual([]);
    expect(world.temp()).toBeUndefined();
    expect(world.activity.filter((e) => e.action === "backup-test.result")).toHaveLength(1);
  });

  it("Forget only drops the record", async () => {
    const world = new World();
    world.exits.qmdestroy = "no";
    const { tests, host, status } = await run(world);
    const writes = world.writes.length;
    await tests.forget(host, status.leftovers[0]!.id);
    expect(world.writes).toHaveLength(writes);
    expect(tests.status(host).leftovers).toEqual([]);
  });

  it("starts nothing without a writable DATA_DIR, in read-only mode, or without room", async () => {
    const world = new World();
    const off = world.server({ store: { unavailable: "no DATA_DIR" } });
    expect(off.tests.status(off.host)).toMatchObject({ available: false, reason: "no DATA_DIR" });
    await expect(off.tests.plan(off.host, { node: "pve", volid: QEMU_VOLID })).rejects.toThrow("no DATA_DIR");
    const ro = world.server({ readOnly: true });
    expect(await ro.tests.plan(ro.host, { node: "pve", volid: QEMU_VOLID })).toMatchObject({ planId: null, blocked: "PocketPVE is in read-only mode" });
    const full = world.server();
    world.storageAvail = 17 * 1024 ** 3;
    expect((await full.tests.plan(full.host, { node: "pve", volid: QEMU_VOLID })).blocked).toMatch(/the test needs 27.4 GiB/);
    world.storageAvail = 500 * 1024 ** 3;
    world.memory.available = 8 * 1024 ** 3;
    expect((await full.tests.plan(full.host, { node: "pve", volid: QEMU_VOLID })).blocked).toMatch(/memory free/);
    expect(world.writes).toEqual([]);

    const disk = new World();
    const { tests, host } = disk.server();
    const plan = await tests.plan(host, { node: "pve", volid: QEMU_VOLID });
    disk.saveFails = true;
    await expect(tests.start(host, plan.planId!)).rejects.toThrow("cannot write");
    expect(disk.writes).toEqual([]);
  });

  it("sees a deleted guest as gone when the datacenter never reuses ids", async () => {
    const world = new World();
    world.usedIds = new Set([104]);
    const { plan, status } = await run(world);
    expect(plan.vmid).toBe(105);
    expect(status.leftovers).toEqual([]);
    expect(world.temp()).toBeUndefined();
  });

  it("tests a protected guest's backup as a new guest and never takes a protected id", async () => {
    const world = new World();
    const { plan, status } = await run(world, QEMU_VOLID, { protectedVmids: [103, 104] });
    expect(plan.vmid).toBe(105);
    expect(status.results[0]).toMatchObject({ outcome: "passed" });
    originalsUntouched(world);
  });

  it("runs one test at a time on a host, and refuses a plan that is out of date", async () => {
    const world = new World();
    const { tests, host } = world.server();
    const a = await tests.plan(host, { node: "pve", volid: QEMU_VOLID });
    const b = await tests.plan(host, { node: "pve", volid: LXC_VOLID });
    await tests.start(host, a.planId!);
    await expect(tests.start(host, b.planId!)).rejects.toThrow("already being tested");
    await tests.idle();
    world.guests.set(104, { type: "lxc", running: false, config: { hostname: "new" } });
    await expect(tests.start(host, b.planId!)).rejects.toThrow("is taken now");
    await expect(tests.start(host, b.planId!)).rejects.toThrow("Look at the details again");
  });
});

/** Runs a whole test with faults, restarting after a death, and returns the settled server. */
async function withFaults(faults: [number, Fault][], volid = QEMU_VOLID) {
  const world = new World();
  let server = world.server();
  const planned = await server.tests.plan(server.host, { node: "pve", volid });
  const planOps = world.ops;
  // Faults are counted from the start of the job.
  world.faults = new Map(faults.map(([n, f]) => [planOps + n, f]));
  const start = server.tests.start(server.host, planned.planId!).then(
    () => server.tests.idle(),
    () => {},
  );
  await Promise.race([start, world.died]);
  while (world.dead) {
    // The process is gone; a new one starts from what is on disk.
    world.dead = false;
    world.faults = new Map();
    world.died = new Promise(() => {});
    server = world.server();
    server.tests.resume();
    await server.tests.idle();
  }
  return { world, plan: planned, ...server, ops: world.ops - planOps };
}

/** After anything: the originals are whole, and the temporary guest is gone or reported. */
function settled({ world, plan, tests, host }: Awaited<ReturnType<typeof withFaults>>) {
  onlyTheTemporaryGuest(world, plan.vmid);
  originalsUntouched(world);
  const status = tests.status(host);
  expect(status.active).toBeNull();
  if (world.guests.has(plan.vmid)) expect(status.leftovers.map((r) => r.vmid)).toContain(plan.vmid);
}

describe("a restart or a failure at any step", () => {
  for (const volid of [QEMU_VOLID, LXC_VOLID]) {
    for (const fault of ["crash-before", "crash-after", "lost", "refused"] as const) {
      it(`${fault} at every operation of ${volid.includes("qemu") ? "a VM" : "a container"} test`, async () => {
        const { ops } = await withFaults([], volid);
        expect(ops).toBeGreaterThan(30);
        for (let n = 1; n <= ops; n++) {
          const result = await withFaults([[n, fault]], volid);
          try {
            settled(result);
            // One fault is always recovered from: nothing is left behind.
            expect(result.world.temp(), `left behind`).toBeUndefined();
            expect(result.world.guests.has(result.plan.vmid)).toBe(false);
          } catch (e) {
            throw new Error(`${fault} at operation ${n}: ${(e as Error).message}\n${result.world.writes.map(short).join("\n")}\n${JSON.stringify(result.world.data())}`);
          }
        }
      }, 240_000);
    }
  }

  it("a second crash during the recovery is recovered from too", async () => {
    const { ops } = await withFaults([]);
    for (let n = 1; n <= ops; n += 3) {
      const world = new World();
      const first = world.server();
      const planned = await first.tests.plan(first.host, { node: "pve", volid: QEMU_VOLID });
      world.faults = new Map([[world.ops + n, "crash-after"]]);
      await Promise.race([first.tests.start(first.host, planned.planId!).then(() => first.tests.idle(), () => {}), world.died]);
      for (let second = 2; world.dead; second += 3) {
        world.dead = false;
        world.died = new Promise<void>(() => {});
        world.faults = second < 20 ? new Map([[world.ops + second, "crash-after"]]) : new Map();
        const next = world.server();
        let died = () => {};
        const dead = new Promise<void>((r) => (died = r));
        const watch = setInterval(() => world.dead && died(), 1);
        next.tests.resume();
        await Promise.race([next.tests.idle(), dead]);
        clearInterval(watch);
      }
      expect(world.temp(), `crash at ${n}`).toBeUndefined();
      originalsUntouched(world);
    }
  }, 120_000);
});
