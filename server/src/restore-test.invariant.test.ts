// Properties of "test this backup", with fast-check. FC_RUNS sets the run count.
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { classifyKey, cleanupStep, freeId, markerMatches, sanitise, startBlocker, testName, type GuestConfig, type TestGuestType } from "./restore-test.ts";
import { restoredConfig, QEMU_VOLID, LXC_VOLID, World, type Fault } from "./restore-test.fake.ts";

const runs = Number(process.env.FC_RUNS) || 300;
const VMID = 104;
const ctx = { vmid: VMID, storage: "local-lvm" };

const disk = fc.oneof(
  fc.constantFrom(
    "local-lvm:vm-104-disk-0,size=8G",
    "local-lvm:vm-104-cloudinit,media=cdrom",
    "local-lvm:vm-103-disk-0,size=8G",
    "local-lvm:vm-103-cloudinit,media=cdrom",
    "local-lvm:base-103-disk-0/vm-104-disk-0",
    "local:104/vm-104-disk-0.qcow2",
    "other:vm-104-disk-0",
    "local:iso/x.iso,media=cdrom",
    "none,media=cdrom",
    "cdrom,media=cdrom",
    "/dev/disk/by-id/ata-X",
    "/mnt/data,mp=/data",
    "local-lvm:vm-104-disk-1,import-from=local-lvm:vm-103-disk-0",
  ),
  fc.string({ maxLength: 40 }),
);
const KEYS = [
  "net0", "net3", "scsi0", "scsi1", "ide2", "sata0", "virtio0", "efidisk0", "tpmstate0", "unused0", "rootfs", "mp0", "mp1", "dev0", "hostpci0", "usb0",
  "serial0", "parallel0", "virtiofs0", "args", "hookscript", "lxc", "lock", "template", "protection", "vmstate", "onboot", "cores", "sockets", "numa", "numa0",
  "name", "hostname", "memory", "description", "agent", "features", "rng0", "ivshmem", "audio0", "cicustom", "cpu", "cdrom", "tags",
];
const key = fc.oneof({ weight: 8, arbitrary: fc.constantFrom(...KEYS) }, { weight: 1, arbitrary: fc.string({ minLength: 1, maxLength: 12 }) });
const value = fc.oneof(disk, fc.integer({ min: 0, max: 64 }), fc.constantFrom("socket", "/dev/ttyS0", "host=1-1", "1", "0", "serial0"));
const config = fc.dictionary(key, value, { maxKeys: 10 }) as fc.Arbitrary<GuestConfig>;
const type = fc.constantFrom<TestGuestType>("qemu", "lxc");

/** Written out again on purpose: what must never be in a started guest, whatever the code says. */
const REACHES_HOST = /^(net\d+|hostpci\d+|usb\d+|parallel\d+|virtiofs\d+|args|hookscript|lxc|dev\d+|lock|vmstate|rng0|ivshmem|tags)$/;
const DISK = /^(ide|sata|scsi|virtio|efidisk|tpmstate|rootfs|mp)\d*$|^cdrom$/;
const apply = (c: GuestConfig, plan: { remove: string[]; set: Record<string, number> }) => {
  const out: GuestConfig = { ...c, ...plan.set };
  for (const k of plan.remove) delete out[k];
  return out;
};

describe("invariants", () => {
  it("whatever the config, what is started holds nothing that reaches the host or another guest", () => {
    fc.assert(
      fc.property(type, config, (t, c) => {
        const plan = sanitise(t, c, ctx);
        if (!plan.ok) return;
        const after = apply(c, plan);
        // The sanitiser alone leaves nothing to remove: startBlocker is a second check, not the first.
        for (const [k, v] of Object.entries(after)) expect(classifyKey(t, k, v, ctx)).toEqual({ rule: "keep" });
        if (startBlocker(t, after, [], ctx) !== null) return;
        for (const [k, v] of Object.entries(after)) {
          expect(k).not.toMatch(REACHES_HOST);
          if (/^serial\d+$/.test(k)) expect(v).toBe("socket");
          if (DISK.test(k) && !(t === "qemu" && /^none(,|$)/.test(String(v)))) {
            expect(String(v).split(",")[0]).toMatch(/^local-lvm:(104\/)?(vm|base|subvol|basevol)-104-(disk-\d+|cloudinit)(\.\w+)?$/);
            expect(String(v)).not.toMatch(/(vm|base|subvol|basevol)-103-/);
          }
        }
        expect(Number(after.onboot)).toBe(0);
        expect(Number(after.cores ?? 1)).toBeLessThanOrEqual(2);
      }),
      { numRuns: runs * 3 },
    );
  });

  it("never detaches an unused disk, a disk of the temporary id, or another guest's cloud-init drive", () => {
    fc.assert(
      fc.property(type, config, (t, c) => {
        const plan = sanitise(t, c, ctx);
        if (!plan.ok) return;
        for (const k of plan.remove) {
          expect(k).not.toMatch(/^unused/);
          if (DISK.test(k)) {
            expect(String(c[k])).not.toMatch(/(vm|base|subvol|basevol)-104-(?!.*(vm|base|subvol|basevol)-103-)/);
            if (t === "qemu") expect(String(c[k]).split(",")[0]).not.toMatch(/cloudinit/);
          }
        }
      }),
      { numRuns: runs * 3 },
    );
  });

  it("stops or deletes only a guest that carries the marker", () => {
    const token = "0123456789ab";
    const name = fc.constantFrom(testName(token), testName("ffffffffffff"), "web", undefined);
    const notes = fc.constantFrom(`x ${token} y`, "copied notes", undefined);
    fc.assert(
      fc.property(type, config, name, notes, fc.boolean(), fc.boolean(), (t, c, n, d, marked, running) => {
        const seen: GuestConfig = { ...c, [t === "qemu" ? "name" : "hostname"]: n, description: d };
        const job = { type: t, name: testName(token), token, marked, vmid: VMID, storage: "local-lvm" };
        const step = cleanupStep(job, { exists: true, config: seen, running });
        if (step.do === "leave" || step.do === "wait") return;
        expect(n).toBe(testName(token));
        if (marked) expect(d).toContain(token);
        expect(markerMatches(job, seen)).toBe(true);
      }),
      { numRuns: runs * 3 },
    );
  });

  it("takes an id nothing knows", () => {
    fc.assert(
      fc.property(fc.integer({ min: -5, max: 300 }), fc.array(fc.integer({ min: 100, max: 300 })), (from, taken) => {
        const id = freeId(from, new Set(taken));
        expect(taken).not.toContain(id);
        expect(id).toBeGreaterThanOrEqual(100);
      }),
      { numRuns: runs },
    );
  });

  it("whatever the restore leaves and wherever it fails or dies, only the temporary guest is changed", async () => {
    const fault = fc.tuple(fc.integer({ min: 1, max: 80 }), fc.constantFrom<Fault>("crash-before", "crash-after", "lost", "refused"));
    await fc.assert(
      fc.asyncProperty(type, config, fc.array(fault, { maxLength: 3 }), async (t, extra, faults) => {
        const world = new World();
        world.restored = (...a) => {
          const base = restoredConfig(...a);
          // The adversarial keys, never the marker itself.
          const { name: _n, hostname: _h, ...rest } = extra;
          return { ...base, ...rest };
        };
        const originals = new World();
        let server = world.server();
        const plan = await server.tests.plan(server.host, { node: "pve", volid: t === "qemu" ? QEMU_VOLID : LXC_VOLID });
        world.faults = new Map(faults.map(([n, f]) => [world.ops + n, f]));
        const first = server.tests.start(server.host, plan.planId!).then(
          () => server.tests.idle(),
          () => {},
        );
        await Promise.race([first, world.died]);
        for (let i = 0; world.dead && i < 5; i++) {
          world.dead = false;
          world.died = new Promise<void>(() => {});
          world.faults = new Map();
          server = world.server();
          server.tests.resume();
          await server.tests.idle();
        }
        for (const id of [100, 103, 110]) expect(world.guests.get(id)).toEqual(originals.guests.get(id));
        for (const v of originals.volumes) expect(world.volumes).toContainEqual(v);
        for (const w of world.writes) {
          if (w.vmid === null) continue;
          expect(w.vmid).toBe(plan.vmid);
          const named = String(w.guest?.config.name ?? w.guest?.config.hostname);
          if (w.method === "DELETE" || w.path.endsWith("/status/stop")) expect(named).toBe(plan.name);
          if (w.path.endsWith("/status/start")) for (const k of Object.keys(w.guest!.config)) expect(k).not.toMatch(REACHES_HOST);
        }
        const status = server.tests.status(server.host);
        if (world.guests.has(plan.vmid)) expect(status.leftovers.map((r) => r.vmid)).toContain(plan.vmid);
      }),
      { numRuns: runs },
    );
  }, 120_000);
});
