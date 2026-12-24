/**
 * A pretend Proxmox VE and DATA_DIR for the "test this backup" job tests: tasks that take
 * (pretend) time, injected failures, and a process death at any operation, after which
 * nothing answers and nothing is written.
 */
import { loadConfig } from "./config.ts";
import { createHostRegistry, makeHost } from "./hosts.ts";
import { PveError, type Pve, type PveResult, type RequestOptions } from "./pve.ts";
import { createRestoreTests, type RestoreTestDeps } from "./restore-test-service.ts";
import { emptyData, parseData, type TestData, type TestStore } from "./restore-test-store.ts";
import type { ActivityInput } from "./activity/types.ts";

export type Config = Record<string, unknown>;
export interface FakeGuest {
  type: "qemu" | "lxc";
  config: Config;
  running: boolean;
}
interface Task {
  upid: string;
  type: string;
  id: string;
  end: number;
  exit: string;
  done: boolean;
  apply?: (exit: string) => void;
}
export interface Write {
  method: string;
  path: string;
  params: Record<string, string>;
  vmid: number | null;
  /** The guest at that id when the write arrived. */
  guest: FakeGuest | undefined;
}
/** `lost`: PVE did it, the answer never came (502). `refused`: PVE said no. */
export type Fault = "crash-before" | "crash-after" | "lost" | "refused";

export const QEMU_VOLID = "nas:backup/vzdump-qemu-103-2026_01_01-02_00_00.vma.zst";
export const LXC_VOLID = "nas:backup/vzdump-lxc-110-2026_01_01-02_00_00.tar.zst";
const GiB = 1024 ** 3;

export const QEMU_ARCHIVE = `agent: 1
cores: 4
memory: 4096
name: web
net0: virtio=BC:24:11:00:00:01,bridge=vmbr0
ide2: local:iso/debian.iso,media=cdrom
scsi0: local-lvm:vm-103-disk-0,size=16G
scsi1: /dev/disk/by-id/ata-DATA_1,size=8G
`;
export const LXC_ARCHIVE = `arch: amd64
cores: 2
hostname: pihole
memory: 512
mp0: /mnt/media,mp=/media
net0: name=eth0,bridge=vmbr0
rootfs: local-lvm:vm-110-disk-0,size=8G
`;

/** What a restore of the archives above leaves at `vmid`. */
export function restoredConfig(type: "qemu" | "lxc", vmid: number, storage: string, name: string): Config {
  return type === "qemu"
    ? {
        agent: "1",
        cores: 4,
        memory: "4096",
        name,
        net0: "virtio=BC:24:11:AA:BB:CC,bridge=vmbr0",
        ide2: "local:iso/debian.iso,media=cdrom",
        scsi0: `${storage}:vm-${vmid}-disk-0,size=16G`,
        scsi1: "/dev/disk/by-id/ata-DATA_1,size=8G",
        hostpci0: "0000:01:00",
        protection: 1,
        onboot: 0,
        digest: "abc",
      }
    : {
        arch: "amd64",
        cores: 2,
        hostname: name,
        memory: 512,
        mp0: "/mnt/media,mp=/media",
        net0: "name=eth0,bridge=vmbr0",
        rootfs: `${storage}:vm-${vmid}-disk-0,size=8G`,
        onboot: 0,
        digest: "abc",
      };
}

export class World {
  clock = 1_800_000_000_000;
  guests = new Map<number, FakeGuest>([
    [100, { type: "qemu", running: true, config: { name: "router", scsi0: "local-lvm:vm-100-disk-0,size=8G", net0: "virtio,bridge=vmbr0" } }],
    [103, { type: "qemu", running: true, config: { name: "web", scsi0: "local-lvm:vm-103-disk-0,size=16G", net0: "virtio,bridge=vmbr0" } }],
    [110, { type: "lxc", running: true, config: { hostname: "pihole", rootfs: "local-lvm:vm-110-disk-0,size=8G" } }],
  ]);
  volumes: { storage: string; volid: string; vmid: number; content: string; subtype?: string; ctime: number }[] = [
    { storage: "nas", volid: QEMU_VOLID, vmid: 103, content: "backup", subtype: "qemu", ctime: 1_767_232_800 },
    { storage: "nas", volid: LXC_VOLID, vmid: 110, content: "backup", subtype: "lxc", ctime: 1_767_232_800 },
    { storage: "local-lvm", volid: "local-lvm:vm-103-disk-0", vmid: 103, content: "images", ctime: 1 },
    // Left over from a deleted guest: id 101 is not fresh.
    { storage: "local-lvm", volid: "local-lvm:vm-101-disk-0", vmid: 101, content: "images", ctime: 1 },
  ];
  jobs: Record<string, unknown>[] = [{ id: "backup-1", vmid: "102,103" }];
  ha: Record<string, unknown>[] = [];
  replication: Record<string, unknown>[] = [];
  memory = { total: 64 * GiB, available: 32 * GiB, free: 20 * GiB };
  storageAvail = 500 * GiB;
  archives: Record<string, string> = { [QEMU_VOLID]: QEMU_ARCHIVE, [LXC_VOLID]: LXC_ARCHIVE };
  restored: typeof restoredConfig = restoredConfig;
  /** Exit status of a task by type. */
  /** Set to behave like the datacenter's unique next-id option. */
  usedIds: Set<number> | null = null;
  exits: Partial<Record<string, string>> = {};
  durations: Partial<Record<string, number>> = {};
  /** The agent answers this long after the start. */
  agentAfter = 20_000;
  /** The temporary guest stops by itself this long after the start. */
  dieAfter: number | null = null;
  startedAt = 0;
  tasks: Task[] = [];
  writes: Write[] = [];
  /** Operations so far: requests and saves. */
  ops = 0;
  faults = new Map<number, Fault>();
  dead = false;
  died: Promise<void>;
  private die!: () => void;
  disk: string = JSON.stringify(emptyData());
  activity: ActivityInput[] = [];
  notes: { title: string }[] = [];
  saveFails = false;
  private pid = 0;

  constructor() {
    this.died = new Promise((r) => (this.die = r));
  }

  private kill(): Promise<never> {
    this.dead = true;
    this.die();
    return new Promise<never>(() => {});
  }

  private tick(): void {
    for (const t of this.tasks) {
      if (t.done || t.end > this.clock) continue;
      t.done = true;
      t.apply?.(t.exit);
    }
    if (this.dieAfter !== null && this.startedAt && this.clock - this.startedAt >= this.dieAfter) {
      const temp = this.temp();
      if (temp) temp[1].running = false;
    }
  }

  temp(): [number, FakeGuest] | undefined {
    return [...this.guests].find(([, g]) => String(g.config.name ?? g.config.hostname ?? "").startsWith("pp-test-"));
  }

  private task(type: string, id: number, apply?: (exit: string) => void): string {
    const upid = `UPID:pve:${(++this.pid).toString(16)}:0:0:${type}:${id}:root@pam!pp:`;
    this.tasks.push({ upid, type, id: String(id), end: this.clock + (this.durations[type] ?? 3000), exit: this.exits[type] ?? "OK", done: false, ...(apply ? { apply } : {}) });
    return upid;
  }

  private handle(method: string, path: string, form: Record<string, string>): unknown {
    this.tick();
    const [route = "", query = ""] = path.split("?");
    const s = route.split("/").map(decodeURIComponent);
    const q = Object.fromEntries(new URLSearchParams(query));
    const params = method === "DELETE" ? q : form;
    const vmid = s[0] === "nodes" && (s[2] === "qemu" || s[2] === "lxc") ? Number(s[3] ?? params.vmid) : null;
    const guest = vmid === null ? undefined : this.guests.get(vmid);
    if (method !== "GET") this.writes.push({ method, path: route, params, vmid, guest: guest && structuredClone(guest) });
    const no = (status: number, message: string): never => {
      throw new PveError(status, message);
    };
    if (method === "GET") {
      if (route === "cluster/resources")
        return [
          { type: "node", node: "pve", status: "online" },
          ...[...this.guests].map(([id, g]) => ({ type: g.type, vmid: id, node: "pve", name: g.config.name ?? g.config.hostname })),
        ];
      if (route === "cluster/nextid") {
        if (q.vmid !== undefined) {
          if (this.guests.has(Number(q.vmid))) return no(400, `guest ID ${q.vmid} is already in use`);
          return this.usedIds?.has(Number(q.vmid)) ? no(400, `guest ID ${q.vmid} was used before`) : q.vmid;
        }
        let id = 100;
        while (this.guests.has(id) || this.usedIds?.has(id)) id++;
        return String(id);
      }
      if (route === "cluster/backup") return this.jobs;
      if (route === "cluster/replication") return this.replication;
      if (route === "cluster/ha/resources") return this.ha;
      if (s[2] === "status") return { memory: this.memory };
      if (s[2] === "storage" && s.length === 3)
        return [
          { storage: "local-lvm", content: "images,rootdir", avail: this.storageAvail, active: 1, enabled: 1 },
          { storage: "nas", content: "backup", avail: this.storageAvail, active: 1, enabled: 1 },
        ];
      if (s[2] === "storage" && s[4] === "content") return this.volumes.filter((v) => v.storage === s[3] && (!q.content || v.content === q.content));
      if (s[2] === "vzdump") return this.archives[q.volume!] ?? no(500, "no such volume");
      if (s[2] === "tasks" && s.length === 3)
        return this.tasks.filter((t) => !q.vmid || t.id === q.vmid).map((t) => ({ upid: t.upid, type: t.type, id: t.id, ...(t.done ? { endtime: 1, status: t.exit } : {}) }));
      if (s[2] === "tasks" && s[4] === "status") {
        const t = this.tasks.find((x) => x.upid === s[3]) ?? no(500, "no such task");
        return t.done ? { status: "stopped", exitstatus: t.exit } : { status: "running" };
      }
      if (vmid !== null) {
        if (!guest) return no(500, `Configuration file 'nodes/pve/${s[2]}/${vmid}.conf' does not exist`);
        if (s[4] === "config") return structuredClone(guest.config);
        if (s[4] === "pending") return Object.entries(guest.config).map(([key, value]) => ({ key, value }));
        if (s[4] === "status") return { status: guest.running ? "running" : "stopped" };
      }
      return no(501, `no mock for GET ${path}`);
    }
    if (s[2] === "tasks" && method === "DELETE") {
      const t = this.tasks.find((x) => x.upid === s[3] && !x.done);
      if (t) {
        t.exit = "interrupted by signal";
        t.end = this.clock;
      }
      return null;
    }
    if (vmid === null) return no(501, `no mock for ${method} ${path}`);
    const type = s[2] as "qemu" | "lxc";
    if (s.length === 3 && method === "POST") {
      if (guest) return no(400, `VM ${vmid} already exists`);
      const name = params[type === "qemu" ? "name" : "hostname"]!;
      const created: FakeGuest = { type, running: false, config: { lock: "create" } };
      this.guests.set(vmid, created);
      return this.task(type === "qemu" ? "qmrestore" : "vzrestore", vmid, (exit) => {
        if (exit !== "OK" && !exit.startsWith("WARNINGS")) return void this.guests.delete(vmid);
        created.config = this.restored(type, vmid, params.storage!, name);
        this.volumes.push({ storage: params.storage!, volid: `${params.storage}:vm-${vmid}-disk-0`, vmid, content: "images", ctime: 2 });
      });
    }
    if (!guest) return no(500, `Configuration file does not exist`);
    if (method === "PUT" && s[4] === "config") {
      for (const key of (params.delete ?? "").split(",").filter(Boolean)) delete guest.config[key];
      for (const [k, v] of Object.entries(params)) if (k !== "delete") guest.config[k] = /^\d+$/.test(v) ? Number(v) : v;
      return null;
    }
    if (method === "POST" && s[4] === "status" && s[5] === "start")
      return this.task("qmstart", vmid, (exit) => {
        if (exit !== "OK") return;
        guest.running = true;
        this.startedAt = this.clock;
      });
    if (method === "POST" && s[4] === "status" && s[5] === "stop") return this.task("qmstop", vmid, () => void (guest.running = false));
    if (method === "POST" && s[4] === "agent") return this.startedAt && this.clock - this.startedAt >= this.agentAfter ? null : no(500, "QEMU guest agent is not running");
    if (method === "DELETE" && s.length === 4) {
      if (guest.running) return no(500, "VM is running");
      if (guest.config.protection) return no(500, "can't remove VM - protection mode enabled");
      return this.task("qmdestroy", vmid, (exit) => {
        if (exit !== "OK") return;
        // As PVE does: only volumes the guest owns and names.
        const named = Object.values(guest.config).map((v) => String(v).split(",")[0]);
        this.volumes = this.volumes.filter((v) => !(v.vmid === vmid && named.includes(v.volid)));
        this.guests.delete(vmid);
        this.usedIds?.add(vmid);
      });
    }
    return no(501, `no mock for ${method} ${path}`);
  }

  pve(): Pve {
    return {
      request: async (method: string, path: string, options: RequestOptions = {}): Promise<PveResult> => {
        if (this.dead) return new Promise<never>(() => {});
        const fault = this.faults.get(++this.ops);
        if (fault === "crash-before") return this.kill();
        if (fault === "refused") throw new PveError(500, "refused by the test");
        const data = this.handle(method, path, Object.fromEntries(new URLSearchParams(options.form ?? "")));
        if (fault === "crash-after") return this.kill();
        if (fault === "lost") throw new PveError(502, "Proxmox is unreachable (test)");
        return { status: 200, data };
      },
      websocket: () => {
        throw new Error("not used");
      },
      localNode: async () => "pve",
      close: async () => {},
    };
  }

  store(): TestStore {
    const data: TestData = parseData(this.disk, "test");
    return {
      data,
      save: async () => {
        if (this.dead) return new Promise<never>(() => {});
        const fault = this.faults.get(++this.ops);
        if (fault === "crash-before") return this.kill();
        if (this.saveFails || fault === "refused" || fault === "lost") throw new Error("disk full (test)");
        this.disk = JSON.stringify(data);
        if (fault === "crash-after") return this.kill();
      },
    };
  }

  /** A server process over this world. */
  server(options: { readOnly?: boolean; protectedVmids?: number[]; store?: RestoreTestDeps["store"] } = {}) {
    const config = loadConfig({
      PVE_URL: "https://pve.example.lan:8006",
      PVE_TOKEN_ID: "root@pam!test",
      PVE_TOKEN_SECRET: "00000000-0000-0000-0000-000000000000",
      APP_PASSWORD: "a-long-test-password",
      SESSION_SECRET: "abcdefghijklmnopqrstuvwxyz0123456789",
      ...(options.protectedVmids ? { PROTECTED_VMIDS: options.protectedVmids.join(",") } : {}),
    });
    const hosts = createHostRegistry(config.hosts.map((h) => makeHost(h, { pve: this.pve() })));
    const tests = createRestoreTests({
      hosts,
      readOnly: options.readOnly ?? false,
      store: options.store ?? this.store(),
      activity: { record: (e) => void this.activity.push(e) },
      notify: (n) => this.notes.push(n),
      now: () => this.clock,
      sleep: async (ms) => {
        this.clock += ms;
      },
    });
    return { tests, host: hosts.list[0]! };
  }

  data(): TestData {
    return parseData(this.disk, "test");
  }
}
