/** Proxmox passthrough routes of the demo for guests, nodes, tasks and storage contents:
 *  the parts with state that the visitor changes (power, snapshots, backups, config, create,
 *  clone, restore, migrate). Shapes follow PVE 9's /api2/json `data`. */
import { demoCanSnapshot } from "./ct-updates.ts";
import type { GuestType } from "../lib/pve-types.ts";
import { findGuest } from "./effects.ts";
import { configDiskBytes, configMemBytes, guestNow, guestRrd, nodeNow, nodeRrd, storageRrd, storageUsed } from "./metrics.ts";
import type { DemoGuest, DemoHost, DemoNode, DemoStorage, DemoTask, DemoVolume, Effect } from "./model.ts";
import { HttpError, bool, num, str } from "./router.ts";
import type { Ctx, Router } from "./router.ts";
import { macFor } from "./seed.ts";

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;

// --- lookups and guards -------------------------------------------------------------------

export function nodeOf(host: DemoHost, name: string): DemoNode {
  const n = host.nodes.find((x) => x.node === name);
  if (!n) throw new HttpError(500, `hostname lookup '${name}' failed - failed to get address info for: ${name}: Name or service not known`);
  if (!n.online) throw new HttpError(595, `no route to host`);
  return n;
}

const kindLabel = (t: string) => (t === "qemu" ? "VM" : "CT");

function guestAt(c: Ctx): DemoGuest {
  const type = c.p.type as GuestType;
  const vmid = Number(c.p.vmid);
  const g = findGuest(c.host, type, vmid);
  if (!g) throw new HttpError(500, `Configuration file 'nodes/${c.p.node}/${type === "qemu" ? "qemu-server" : "lxc"}/${vmid}.conf' does not exist`);
  if (g.node !== c.p.node) throw new HttpError(500, `Configuration file 'nodes/${c.p.node}/${type === "qemu" ? "qemu-server" : "lxc"}/${vmid}.conf' does not exist`);
  return g;
}

/** PROTECTED_VMIDS: the server refuses writes to these guests (docs/app-api.md). */
function guardProtected(c: Ctx, vmid: number): void {
  if (c.host.protectedVmids.includes(vmid)) throw new HttpError(403, `Guest ${vmid} is protected (PROTECTED_VMIDS): this action is refused`);
}

function guardLock(g: DemoGuest): void {
  if (g.lock) throw new HttpError(500, `${kindLabel(g.type)} ${g.vmid} is locked (${g.lock})`);
}

const guestName = (g: DemoGuest) => String(g.config.name ?? g.config.hostname ?? "");

const between = (c: Ctx, lo: number, hi: number) => Math.round(lo + c.server.random() * (hi - lo));

// --- resources ----------------------------------------------------------------------------

function resources(c: Ctx) {
  const h = c.host;
  const out: Record<string, unknown>[] = [];
  for (const n of h.nodes) {
    if (!n.online) {
      out.push({ id: `node/${n.node}`, type: "node", node: n.node, status: "offline" });
      continue;
    }
    const u = nodeNow(h, n, c.now);
    out.push({ id: `node/${n.node}`, type: "node", node: n.node, status: "online", level: "", "cgroup-mode": 2, cpu: u.cpu, maxcpu: n.cpus, mem: Math.round(u.memused), maxmem: n.memTotal, disk: Math.round(u.rootUsed), maxdisk: n.rootTotal, uptime: u.uptime });
  }
  for (const g of h.guests) {
    const u = guestNow(g, c.now);
    const name = guestName(g);
    out.push({
      id: `${g.type}/${g.vmid}`,
      type: g.type,
      node: g.node,
      vmid: g.vmid,
      ...(name ? { name } : {}),
      status: g.status === "paused" ? "running" : g.status,
      template: g.config.template ? 1 : 0,
      maxcpu: u.maxcpu,
      cpu: u.cpu,
      maxmem: u.maxmem,
      mem: u.mem,
      maxdisk: u.maxdisk,
      disk: u.disk,
      uptime: u.uptime,
      netin: u.netin,
      netout: u.netout,
      diskread: u.diskread,
      diskwrite: u.diskwrite,
      ...(g.config.tags ? { tags: g.config.tags } : {}),
      ...(g.lock ? { lock: g.lock } : {}),
      ...(g.hastate ? { hastate: g.hastate } : {}),
    });
  }
  for (const st of h.storages) {
    for (const node of st.nodes) {
      out.push({ id: `storage/${node}/${st.storage}`, type: "storage", node, storage: st.storage, status: "available", plugintype: st.plugintype, content: st.content, shared: st.shared, disk: Math.round(storageUsed(h, st, c.now)), maxdisk: st.total });
    }
  }
  for (const n of h.nodes) out.push({ id: `sdn/${n.node}/localnetwork`, type: "sdn", node: n.node, sdn: "localnetwork", status: "ok" });
  return out;
}

// --- tasks --------------------------------------------------------------------------------

function taskRow(t: DemoTask) {
  const parts = t.upid.split(":");
  return {
    upid: t.upid,
    node: t.node,
    pid: Number.parseInt(parts[2] ?? "0", 16),
    pstart: Number.parseInt(parts[3] ?? "0", 16),
    starttime: Math.floor(t.start / 1000),
    type: t.type,
    id: t.id,
    user: t.user.replace(/!.*$/, ""),
    ...(t.user.includes("!") ? { tokenid: t.user.replace(/^.*!/, "") } : {}),
    ...(t.status !== undefined ? { status: t.status, endtime: Math.floor((t.end ?? t.start) / 1000) } : {}),
  };
}

function nodeTasks(c: Ctx) {
  const q = c.q;
  const start = num(q.get("start")) ?? 0;
  const limit = num(q.get("limit")) ?? 50;
  const source = q.get("source") ?? "archive";
  const errors = bool(q.get("errors"));
  const vmid = q.get("vmid");
  const type = q.get("typefilter");
  const since = num(q.get("since"));
  const until = num(q.get("until"));
  const list = c.host.tasks
    .filter((t) => t.node === c.p.node)
    .filter((t) => (source === "active" ? t.status === undefined : source === "archive" ? t.status !== undefined : true))
    .filter((t) => !errors || (t.status !== undefined && t.status !== "OK"))
    .filter((t) => !vmid || t.id === vmid)
    .filter((t) => !type || t.type === type)
    .filter((t) => since === undefined || t.start / 1000 >= since - 1)
    .filter((t) => until === undefined || t.start / 1000 <= until + 1)
    .sort((a, b) => b.start - a.start);
  return list.slice(start, start + limit).map(taskRow);
}

/** Log lines shown so far: in step with the elapsed time, all of them once finished. */
function visibleLog(t: DemoTask, now: number): string[] {
  if (t.status !== undefined) return t.log;
  const frac = Math.min(1, Math.max(0, (now - t.start) / t.duration));
  return t.log.slice(0, Math.floor(frac * t.log.length));
}

// --- logs of the tasks the visitor starts ---------------------------------------------------

function powerLog(g: DemoGuest, action: string): string[] {
  const id = g.vmid;
  if (g.type === "lxc") {
    if (action === "start") return [];
    if (action === "shutdown" || action === "stop") return [];
    return [];
  }
  if (action === "start" || action === "reboot") {
    const lines = [`swtpm_setup: Not overwriting existing state file.`].filter(() => !!g.config.tpmstate0);
    if (g.config.agent) lines.push(`QEMU guest agent is enabled, waiting for it to come up`);
    return [...lines, `start VM ${id}: UPID ok`].slice(0, -1);
  }
  if (action === "shutdown") return [g.config.agent ? `Requesting shutdown through the QEMU guest agent` : `Sending ACPI shutdown request`];
  return [];
}

function backupLog(g: DemoGuest, storage: string, mode: string, size: number, at: number): string[] {
  const kind = g.type === "qemu" ? "qemu" : "lxc";
  const d = new Date(at);
  const ts = d.toISOString().replace("T", " ").slice(0, 19);
  const name = guestName(g);
  const ext = g.type === "qemu" ? "vma.zst" : "tar.zst";
  const lines = [
    `INFO: starting new backup job: vzdump ${g.vmid} --storage ${storage} --mode ${mode} --compress zstd --remove 0 --node ${g.node}`,
    `INFO: Starting Backup of VM ${g.vmid} (${kind})`,
    `INFO: Backup started at ${ts}`,
    `INFO: status = ${g.status}`,
    `INFO: backup mode: ${mode}`,
    `INFO: ionice priority: 7`,
    ...(g.type === "lxc" ? [`INFO: create storage snapshot 'vzdump'`, `INFO: creating vzdump archive '/mnt/pve/${storage}/dump/vzdump-lxc-${g.vmid}-…${ext}'`] : [`INFO: VM Name: ${name}`, `INFO: include disk 'scsi0' '${String(g.config.scsi0 ?? "").split(",")[0]}' ${Math.round(configDiskBytes(g) / GiB)}G`, `INFO: creating vzdump archive '/mnt/pve/${storage}/dump/vzdump-qemu-${g.vmid}-…${ext}'`, `INFO: started backup task 'b1e2c3d4-0000-4a5b-8c9d-${String(g.vmid).padStart(12, "0")}'`]),
  ];
  const total = Math.max(size, 64 * MiB);
  for (const pct of [7, 19, 33, 48, 61, 77, 90, 100]) {
    const done = (total * pct) / 100 / GiB;
    lines.push(`INFO: ${String(pct).padStart(3)}% (${done.toFixed(1)} GiB of ${(total / GiB).toFixed(1)} GiB) in ${Math.round(pct / 8)}s, read: ${(150 + pct).toFixed(1)} MiB/s, write: ${(90 + pct / 2).toFixed(1)} MiB/s`);
  }
  lines.push(`INFO: archive file size: ${(size / GiB).toFixed(2)}GB`, `INFO: Finished Backup of VM ${g.vmid} (00:00:${String(8 + (g.vmid % 30)).padStart(2, "0")})`, `INFO: Backup finished at ${ts}`, `INFO: Backup job finished successfully`);
  return lines;
}

// --- config -------------------------------------------------------------------------------

/** VM keys that need a restart unless hotplugged (PVE's default hotplug: network, disk, usb). */
const COLD = /^(memory|balloon|cores|sockets|cpu|vcpus|numa|machine|bios|ostype|args|hostpci\d+|agent|cpulimit|cpuunits|affinity)$/;

function effectiveConfig(g: DemoGuest): Record<string, string | number> {
  const c: Record<string, string | number> = { ...g.config };
  for (const [k, v] of Object.entries(g.pending)) {
    if (v === null) delete c[k];
    else c[k] = v;
  }
  return c;
}

/** The digest of a guest's config file, pending section included. */
const configDigest = (g: DemoGuest) => digest([g.config, g.pending]);

/** PVE's refusal of a write made from an outdated config. */
function checkDigest(c: Ctx, g: DemoGuest): void {
  const sent = str(c.body.digest);
  if (sent && sent !== configDigest(g)) throw new HttpError(500, "detected modified configuration - file changed by other user? Try again.");
}

/** A new interface gets a MAC address (and a container's its type), as in PVE. */
function completeNet(g: DemoGuest, key: string, value: string): string {
  const n = Number(key.slice(3));
  if (g.type === "qemu") return value.replace(/^(virtio|e1000e?|rtl8139|vmxnet3)(?=,|$)/, `$1=${macFor(g.vmid, n)}`);
  return value.includes("hwaddr=") ? value : `${value},hwaddr=${macFor(g.vmid, n)},type=veth`;
}

const digest = (o: unknown) => {
  let h = 2166136261;
  for (const ch of JSON.stringify(o)) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  return (h >>> 0).toString(16).padStart(8, "0").repeat(5);
};

function validateConfig(g: DemoGuest, key: string, value: string): string | undefined {
  if (key === "memory") {
    const n = Number(value);
    if (!Number.isInteger(n) || n < 16) return "value must have a minimum value of 16";
    if (n > 512 * 1024) return "value must have a maximum value of 524288";
  }
  if (key === "cores" || key === "sockets") {
    const n = Number(value);
    if (!Number.isInteger(n) || n < 1) return "value must have a minimum value of 1";
    if (n > 128) return "value must have a maximum value of 128";
  }
  if (key === "name" && g.type === "qemu" && !/^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(value)) return "value does not look like a valid DNS name";
  if (key === "hostname" && !/^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(value)) return "value does not look like a valid DNS name";
  if (key === "tags" && value && !value.split(/[;, ]/).filter(Boolean).every((t) => /^[a-z0-9_][a-z0-9_.+-]*$/i.test(t))) return "invalid tag";
  if (key === "description" && value.length > 8192) return "value may only be 8192 characters long";
  return undefined;
}

/** The disks a snapshot's config holds (no unused entries, as in PVE). */
function snapshotConfig(g: DemoGuest, s: DemoGuest["snapshots"][number]): Record<string, string | number> {
  const cfg = Object.fromEntries(Object.entries(g.config).filter(([k]) => !/^unused\d+$/.test(k)));
  return { ...cfg, ...s.disks };
}

const inSnapshot = (g: DemoGuest, volid: string) => g.snapshots.some((s) => Object.values(snapshotConfig(g, s)).some((v) => String(v).split(",")[0] === volid));

function moveDisk(c: Ctx) {
  const g = guestAt(c);
  guardProtected(c, g.vmid);
  guardLock(g);
  checkDigest(c, g);
  const qemu = g.type === "qemu";
  const key = str(qemu ? c.body.disk : c.body.volume) ?? "";
  if (!qemu && g.status !== "stopped") throw new HttpError(500, "cannot move volumes of a running container");
  const cur = g.config[key];
  if (typeof cur !== "string" || /^unused/.test(key)) throw new HttpError(500, `disk '${key}' does not exist`);
  if (cur.includes("media=cdrom")) throw new HttpError(500, "you can't move a cdrom");
  const volid = cur.split(",")[0]!;
  const storage = str(c.body.storage) ?? "";
  const st = storageOf(c, storage);
  if (volid.startsWith(`${storage}:`)) throw new HttpError(500, "you can't move to the same storage with same format");
  if (!st.content.split(",").includes(qemu ? "images" : "rootdir")) throw new HttpError(400, "Parameter verification failed.", { storage: `storage '${storage}' does not support this content` });
  const deleteOld = bool(c.body.delete);
  if (deleteOld && inSnapshot(g, volid)) throw new HttpError(500, `you can't move a ${qemu ? "disk" : "volume"} with snapshots and delete the source`);
  if (!qemu) g.lock = "disk";
  const size = /size=(\d+(?:\.\d+)?)([MG])/.exec(cur);
  const total = size ? Number(size[1]) * (size[2] === "G" ? 1 : 1 / 1024) : 1;
  const log = [
    `copying volume '${volid}' to storage '${storage}'`,
    ...(qemu
      ? [9, 24, 41, 58, 76, 93, 100].map((p, i) => `drive-${key}: transferred ${((total * p) / 100).toFixed(1)} GiB of ${total.toFixed(1)} GiB (${p.toFixed(2)}%) in ${i + 1}s`)
      : [`Number of files: 41,208`, `sent ${(total * 0.4).toFixed(2)}G bytes  received 1.2M bytes`]),
    ...(deleteOld ? [`removing source volume '${volid}' after successful copy`] : []),
  ];
  return c.server.startTask(c.host, {
    node: g.node,
    type: qemu ? "qmmove" : "move_volume",
    id: g.vmid,
    duration: between(c, 4000, 6000),
    log,
    effect: { k: "move-disk", type: g.type, vmid: g.vmid, disk: key, storage, deleteOld },
  });
}

function putConfig(c: Ctx) {
  const g = guestAt(c);
  guardProtected(c, g.vmid);
  if (g.lock && !c.body.skiplock) guardLock(g);
  checkDigest(c, g);
  const errors: Record<string, string> = {};
  const set: Record<string, string> = {};
  for (const [k, v] of Object.entries(c.body)) {
    if (["digest", "delete", "revert", "skiplock"].includes(k) || v === undefined || v === null) continue;
    const value = /^net\d+$/.test(k) ? completeNet(g, k, String(v)) : String(v);
    const err = validateConfig(g, k, value);
    if (err) errors[k] = err;
    else set[k] = value;
  }
  if (Object.keys(errors).length) throw new HttpError(400, "Parameter verification failed.", errors);
  for (const k of (str(c.body.delete) ?? "").split(",").filter((x) => /^unused\d+$/.test(x))) {
    const volid = String(g.config[k] ?? "");
    if (volid && inSnapshot(g, volid)) throw new HttpError(500, `unable to delete '${volid}' - volume is still in use (snapshot?)`);
  }
  const running = g.status !== "stopped";
  const cold = (k: string) => g.type === "qemu" && running && COLD.test(k);
  for (const k of (str(c.body.revert) ?? "").split(",").filter(Boolean)) delete g.pending[k];
  for (const k of (str(c.body.delete) ?? "").split(",").filter(Boolean)) {
    if (cold(k)) g.pending[k] = null;
    else delete g.config[k];
  }
  for (const [k, raw] of Object.entries(set)) {
    const v: string | number = /^-?\d+$/.test(raw) && !/^(tags|description|name|hostname)$/.test(k) ? Number(raw) : raw;
    if (cold(k)) {
      if (g.config[k] === v) delete g.pending[k];
      else g.pending[k] = v;
    } else g.config[k] = v;
  }
  return null;
}

function pendingList(g: DemoGuest) {
  const keys = new Set([...Object.keys(g.config), ...Object.keys(g.pending)]);
  return [...keys].sort().map((key) => {
    const value = g.config[key];
    const entry: { key: string; value?: unknown; pending?: unknown; delete?: number } = { key };
    if (value !== undefined) entry.value = value;
    if (key in g.pending) {
      const p = g.pending[key];
      if (p === null) entry.delete = 1;
      else entry.pending = p;
    }
    return entry;
  });
}

/** "+4G" / "40G" against "size=32G": the new size as PVE writes it. */
function grow(cur: string, size: string): string {
  const m = /size=(\d+(?:\.\d+)?)([KMGT]?)/.exec(cur);
  const unit = (u: string) => ({ "": 1, K: 1024, M: MiB, G: GiB, T: 1024 * GiB })[u as "" | "K" | "M" | "G" | "T"] ?? 1;
  const curBytes = m ? Number(m[1]) * unit(m[2]!) : 0;
  const n = /^(\+)?(\d+(?:\.\d+)?)([KMGT]?)$/.exec(size.trim());
  if (!n) throw new HttpError(400, "Parameter verification failed.", { size: `value '${size}' does not match the regex pattern` });
  const add = Number(n[2]) * unit(n[3]!);
  const next = n[1] ? curBytes + add : add;
  if (next < curBytes) throw new HttpError(500, "shrinking disks is not supported");
  return next % GiB === 0 ? `${next / GiB}G` : `${Math.round(next / MiB)}M`;
}

// --- creating guests ------------------------------------------------------------------------

/** "local-lvm:32,iothread=1" (a new disk of 32 GiB) -> "local-lvm:vm-123-disk-0,iothread=1,size=32G". */
function allocDisk(host: DemoHost, spec: string, vmid: number, index: number, kind: "vm" | "subvol", tiny = false): string {
  const [head, ...opts] = spec.split(",");
  const m = /^([^:]+):(\d+(?:\.\d+)?)$/.exec(head ?? "");
  if (!m) return spec;
  const storage = m[1]!;
  if (!host.storages.some((s) => s.storage === storage)) throw new HttpError(500, `storage '${storage}' does not exist`);
  const size = tiny ? "4M" : `${m[2]}G`;
  return [`${storage}:${kind}-${vmid}-disk-${index}`, ...opts, `size=${size}`].join(",");
}

function usedIds(host: DemoHost): Set<number> {
  return new Set(host.guests.map((g) => g.vmid));
}

function checkNewId(c: Ctx, vmid: number | undefined, key = "vmid"): number {
  if (vmid === undefined || !Number.isInteger(vmid) || vmid < 100 || vmid > 999_999_999) throw new HttpError(400, "Parameter verification failed.", { [key]: "invalid VMID" });
  if (usedIds(c.host).has(vmid)) throw new HttpError(500, `unable to create VM ${vmid} - VM ${vmid} already exists on node '${c.host.guests.find((g) => g.vmid === vmid)?.node}'`);
  guardProtected(c, vmid);
  return vmid;
}

function newGuest(c: Ctx, type: GuestType, vmid: number, config: Record<string, string | number>): DemoGuest {
  return {
    type,
    vmid,
    node: c.p.node!,
    status: "stopped",
    since: c.now,
    config,
    pending: {},
    snapshots: [],
    load: { cpu: 0.01 + c.server.random() * 0.04, mem: 0.25 + c.server.random() * 0.3, disk: 0.2, net: 0.3 },
    lock: "create",
  };
}

const osFromTemplate = (t: string) => (/ubuntu/i.test(t) ? "ubuntu" : /alpine/i.test(t) ? "alpine" : /fedora/i.test(t) ? "fedora" : /arch/i.test(t) ? "archlinux" : "debian");

function createGuest(c: Ctx) {
  const type = c.p.type as GuestType;
  const b = c.body;
  nodeOf(c.host, c.p.node!);
  const vmid = Number(b.vmid);
  const archive = str(type === "qemu" ? b.archive : b.restore ? b.ostemplate : undefined);
  const start = bool(b.start);
  if (archive) return restoreGuest(c, type, vmid, archive, start);
  checkNewId(c, vmid);
  const cfg: Record<string, string | number> = {};
  let log: string[];
  if (type === "qemu") {
    const skip = new Set(["vmid", "start", "node"]);
    for (const [k, v] of Object.entries(b)) if (!skip.has(k) && v !== undefined && v !== null) cfg[k] = typeof v === "boolean" ? (v ? 1 : 0) : (v as string | number);
    if (typeof cfg.scsi0 === "string") cfg.scsi0 = allocDisk(c.host, cfg.scsi0, vmid, 0, "vm");
    if (typeof cfg.efidisk0 === "string") cfg.efidisk0 = allocDisk(c.host, cfg.efidisk0, vmid, 1, "vm", true);
    if (typeof cfg.tpmstate0 === "string") cfg.tpmstate0 = allocDisk(c.host, cfg.tpmstate0, vmid, 2, "vm", true);
    if (typeof cfg.net0 === "string") cfg.net0 = cfg.net0.replace(/^virtio(?=,|$)/, `virtio=${macFor(vmid)}`);
    if (cfg.ide2 === undefined) cfg.ide2 = "none,media=cdrom";
    cfg.smbios1 = `uuid=0d3c${String(vmid).padStart(4, "0")}-1b2a-4c3d-8e9f-${String(vmid).padStart(12, "0")}`;
    cfg.vmgenid = `9a8b7c6d-${String(vmid).padStart(4, "0")}-4e5f-a0b1-c2d3e4f5a6b7`;
    cfg.meta = `creation-qemu=10.0.2,ctime=${Math.floor(c.now / 1000)}`;
    log = [`  Logical volume "vm-${vmid}-disk-0" created.`, ...(cfg.efidisk0 ? [`  Logical volume "vm-${vmid}-disk-1" created.`, `transferred 0.0 B of 528.0 KiB (0.00%)`, `transferred 528.0 KiB of 528.0 KiB (100.00%)`] : []), ...(cfg.tpmstate0 ? [`  Logical volume "vm-${vmid}-disk-2" created.`] : [])];
  } else {
    const tpl = str(b.ostemplate) ?? "";
    if (!tpl) throw new HttpError(400, "Parameter verification failed.", { ostemplate: "property is missing and it is not optional" });
    const skip = new Set(["vmid", "start", "node", "ostemplate", "password", "ssh-public-keys"]);
    for (const [k, v] of Object.entries(b)) if (!skip.has(k) && v !== undefined && v !== null) cfg[k] = typeof v === "boolean" ? (v ? 1 : 0) : (v as string | number);
    if (typeof cfg.rootfs === "string") cfg.rootfs = allocDisk(c.host, cfg.rootfs, vmid, 0, "subvol");
    if (typeof cfg.net0 === "string" && !cfg.net0.includes("hwaddr=")) cfg.net0 = cfg.net0.replace(/^(name=[^,]+)/, `$1,hwaddr=${macFor(vmid)}`);
    cfg.arch = "amd64";
    cfg.ostype = osFromTemplate(tpl);
    const file = tpl.replace(/^.*\//, "");
    log = [
      `  Logical volume "vm-${vmid}-disk-0" created.`,
      `Creating filesystem with 2097152 4k blocks and 524288 inodes`,
      `extracting archive '/var/lib/vz/template/cache/${file}'`,
      `Total bytes read: 523612160 (500MiB, 128MiB/s)`,
      `Detected container architecture: amd64`,
      `Creating SSH host key 'ssh_host_ed25519_key' - this may take some time ...`,
      `done: SHA256:${"k3Yd9QeZ1mP0aRvT7uWn2sXo5cLbH8gF4jIqE6yN0Ow".slice(0, 43)} root@${String(cfg.hostname ?? "ct")}`,
    ];
  }
  const g = newGuest(c, type, vmid, cfg);
  c.host.guests.push(g);
  return c.server.startTask(c.host, { node: g.node, type: type === "qemu" ? "qmcreate" : "vzcreate", id: vmid, duration: between(c, 3500, 5500), log, effect: { k: "create", type, vmid, start } });
}

function findVolume(host: DemoHost, volid: string): { st: DemoStorage; v: DemoVolume } | undefined {
  for (const st of host.storages) {
    const v = st.volumes.find((x) => x.volid === volid);
    if (v) return { st, v };
  }
  return undefined;
}

function restoreGuest(c: Ctx, type: GuestType, vmid: number, archive: string, start: boolean) {
  const found = findVolume(c.host, archive);
  if (!found) throw new HttpError(500, `unable to parse volume ID '${archive}'`);
  const force = bool(c.body.force);
  const existing = findGuest(c.host, type, vmid);
  if (existing && !force) throw new HttpError(500, `unable to restore ${kindLabel(type)} ${vmid} - ${kindLabel(type)} ${vmid} already exists`);
  if (!existing) checkNewId(c, vmid);
  else {
    guardProtected(c, vmid);
    if (existing.status !== "stopped") throw new HttpError(500, `unable to restore ${kindLabel(type)} ${vmid} - ${kindLabel(type)} is running`);
  }
  const src = findGuest(c.host, type, found.v.vmid ?? -1);
  const storage = str(c.body.storage);
  const cfg: Record<string, string | number> = src ? structuredClone(src.config) : { ...(type === "qemu" ? { name: `restored-${vmid}`, cores: 2, memory: 2048, scsi0: `local-lvm:vm-${vmid}-disk-0,size=16G` } : { hostname: `restored-${vmid}`, cores: 1, memory: 512, rootfs: `local-lvm:subvol-${vmid}-disk-0,size=8G` }) };
  delete cfg.parent;
  for (const [k, v] of Object.entries(cfg)) {
    if (typeof v !== "string") continue;
    let next = v.replace(new RegExp(`-${found.v.vmid}-disk-`, "g"), `-${vmid}-disk-`);
    if (storage && /^(scsi|virtio|sata|efidisk|tpmstate|rootfs|mp)\d*$/.test(k) && !next.includes("media=cdrom")) next = next.replace(/^[^:]+:/, `${storage}:`);
    cfg[k] = next;
  }
  const name = str(type === "qemu" ? c.body.name : c.body.hostname);
  if (name) cfg[type === "qemu" ? "name" : "hostname"] = name;
  if (bool(c.body.unique) && typeof cfg.net0 === "string") cfg.net0 = cfg.net0.replace(/([0-9A-F]{2}:){5}[0-9A-F]{2}/i, macFor(vmid, 7));
  const g = newGuest(c, type, vmid, cfg);
  if (src) g.load = { ...src.load };
  if (existing) c.host.guests = c.host.guests.filter((x) => x !== existing);
  c.host.guests.push(g);
  const size = found.v.size;
  const log = [
    `restore vma archive: zstd -q -d -c ${archive.replace(/^[^:]+:backup\//, "/mnt/pve/backup/dump/")} | vma extract -v -r /var/tmp/vzdumptmp.fifo - /var/tmp/vzdumptmp`,
    `CFG: size: ${600 + vmid % 100} name: qemu-server.conf`,
    ...[12, 31, 54, 78, 100].map((p) => `progress ${p}% (read ${Math.round((size * p) / 100)} bytes, duration ${Math.round(p / 10)} sec)`),
    `total bytes read ${size}, sparse bytes ${Math.round(size * 0.31)} (31%)`,
    `rescan volumes...`,
  ];
  return c.server.startTask(c.host, { node: g.node, type: type === "qemu" ? "qmrestore" : "vzrestore", id: vmid, duration: between(c, 5000, 7000), log, effect: { k: "create", type, vmid, start } });
}

function cloneGuest(c: Ctx) {
  const src = guestAt(c);
  const newid = checkNewId(c, num(c.body.newid), "newid");
  const full = bool(c.body.full);
  if (src.type === "lxc" && src.status === "running" && !src.config.template) throw new HttpError(500, "unable to clone a running container without snapshot support");
  const cfg = structuredClone(src.config);
  delete cfg.template;
  delete cfg.parent;
  const target = str(c.body.storage);
  for (const [k, v] of Object.entries(cfg)) {
    if (typeof v !== "string" || !/^(scsi|virtio|sata|ide|efidisk|tpmstate|rootfs|mp)\d*$/.test(k) || v.includes("media=cdrom")) continue;
    let next = v.replace(/(vm|subvol|base)-\d+-disk-/, `${src.type === "lxc" ? "subvol" : "vm"}-${newid}-disk-`);
    if (full && target) next = next.replace(/^[^:]+:/, `${target}:`);
    cfg[k] = next;
  }
  if (typeof cfg.net0 === "string") cfg.net0 = cfg.net0.replace(/([0-9A-F]{2}:){5}[0-9A-F]{2}/i, macFor(newid));
  const name = str(src.type === "qemu" ? c.body.name : c.body.hostname) ?? `Copy-of-${guestName(src) || src.vmid}`;
  cfg[src.type === "qemu" ? "name" : "hostname"] = name;
  if (src.type === "qemu") cfg.smbios1 = `uuid=0d3c${String(newid).padStart(4, "0")}-1b2a-4c3d-8e9f-${String(newid).padStart(12, "0")}`;
  const g = newGuest(c, src.type, newid, cfg);
  g.load = { ...src.load };
  g.node = src.node;
  c.host.guests.push(g);
  const disks = Object.entries(cfg).filter(([k, v]) => typeof v === "string" && /^(scsi|virtio|sata|efidisk|tpmstate|rootfs)\d*$/.test(k) && !v.includes("media=cdrom"));
  const log = full
    ? [`create full clone of drive ${disks[0]?.[0] ?? "scsi0"} (${String(src.config[disks[0]?.[0] ?? "scsi0"] ?? "").split(",")[0]})`, `  Logical volume "vm-${newid}-disk-0" created.`, ...[9, 27, 46, 68, 87, 100].map((p) => `transferred ${((configDiskBytes(src) * p) / 100 / GiB).toFixed(1)} GiB of ${(configDiskBytes(src) / GiB).toFixed(1)} GiB (${p}.00%)`)]
    : [`create linked clone of drive ${disks[0]?.[0] ?? "scsi0"} (${String(src.config[disks[0]?.[0] ?? "scsi0"] ?? "").split(",")[0]})`, `  Logical volume "vm-${newid}-disk-0" created.`];
  return c.server.startTask(c.host, { node: src.node, type: src.type === "qemu" ? "qmclone" : "vzclone", id: src.vmid, duration: full ? between(c, 5000, 7000) : between(c, 2000, 3000), log, effect: { k: "create", type: src.type, vmid: newid, start: false } });
}

// --- storage --------------------------------------------------------------------------------

function storageOf(c: Ctx, name: string): DemoStorage {
  const st = c.host.storages.find((s) => s.storage === name && s.nodes.includes(c.p.node!));
  if (!st) throw new HttpError(500, `storage '${name}' does not exist`);
  return st;
}

/** Guest disks on a storage, as content entries. */
function imageVolumes(host: DemoHost, st: DemoStorage, node: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const g of host.guests) {
    if (!st.shared && g.node !== node) continue;
    for (const [k, v] of Object.entries(g.config)) {
      if (typeof v !== "string" || !/^(scsi|virtio|sata|efidisk|tpmstate|rootfs|mp|unused)\d*$/.test(k) || v.includes("media=cdrom")) continue;
      const vol = v.split(",")[0]!;
      if (!vol.startsWith(`${st.storage}:`)) continue;
      const m = /size=(\d+(?:\.\d+)?)([MG])/.exec(v);
      const size = m ? Number(m[1]) * (m[2] === "G" ? GiB : MiB) : 0;
      out.push({ volid: vol, content: g.type === "lxc" ? "rootdir" : "images", format: g.type === "lxc" && st.plugintype !== "lvmthin" ? "subvol" : "raw", size, used: Math.round(size * (g.type === "lxc" ? g.load.disk : 0.4)), vmid: g.vmid, ...(g.config.template ? { parent: undefined } : {}) });
    }
  }
  return out;
}

function storageContent(c: Ctx) {
  const st = storageOf(c, c.p.storage!);
  const content = c.q.get("content");
  const vmid = num(c.q.get("vmid"));
  const files = st.volumes.map((v) => ({ ...v }));
  const all = [...files, ...imageVolumes(c.host, st, c.p.node!)];
  return all.filter((v) => (!content || v.content === content) && (vmid === undefined || Number(v.vmid) === vmid));
}

function extractConfig(c: Ctx): string {
  const volid = c.q.get("volume") ?? "";
  const found = findVolume(c.host, volid);
  if (!found) throw new HttpError(500, `volume '${volid}' does not exist`);
  const g = c.host.guests.find((x) => x.vmid === found.v.vmid && x.type === found.v.subtype);
  const cfg = g ? g.config : { name: `vm${found.v.vmid}`, memory: 2048, cores: 2 };
  return (
    Object.entries(cfg)
      .filter(([k]) => k !== "description" && k !== "parent")
      .map(([k, v]) => `${k}: ${v}`)
      .join("\n") + "\n"
  );
}

function nodeStatus(c: Ctx) {
  const h = c.host;
  const n = nodeOf(h, c.p.node!);
  const u = nodeNow(h, n, c.now);
  return {
    cpu: u.cpu,
    wait: u.iowait,
    loadavg: [u.loadavg, u.loadavg * 1.08, u.loadavg * 1.04].map((x) => x.toFixed(2)),
    memory: { total: n.memTotal, used: Math.round(u.memused), free: Math.round(n.memTotal - u.memused - 6 * GiB), available: Math.round(n.memTotal - u.memused) },
    swap: { total: 8 * GiB, used: 312 * MiB, free: 8 * GiB - 312 * MiB },
    rootfs: { total: n.rootTotal, used: Math.round(u.rootUsed), free: Math.round(n.rootTotal - u.rootUsed), avail: Math.round(n.rootTotal - u.rootUsed - 4 * GiB) },
    cpuinfo: { model: n.cpuModel, cores: n.cpus / 2, cpus: n.cpus, sockets: 1, mhz: "3800.000", flags: "fpu vme de pse tsc msr pae mce cx8 apic", hvm: "1", user_hz: 100 },
    uptime: u.uptime,
    idle: 0,
    pveversion: "pve-manager/9.2.3/8f1b2c3d4e5f6a7b",
    kversion: "Linux 6.17.2-1-pve #1 SMP PREEMPT_DYNAMIC PMX 6.17.2-1 (2026-10-21T08:02Z) x86_64",
    "current-kernel": { release: "6.17.2-1-pve", sysname: "Linux", machine: "x86_64", version: "#1 SMP PREEMPT_DYNAMIC PMX 6.17.2-1 (2026-10-21T08:02Z)" },
    "boot-info": { mode: "efi", secureboot: 0 },
    ksm: { shared: 0 },
  };
}

// --- registration ---------------------------------------------------------------------------

const POWER = new Set(["start", "stop", "shutdown", "reboot", "reset", "suspend", "resume"]);

export function registerGuest(r: Router): void {
  r.get("pve/version", () => ({ version: "9.2.3", release: "9.2", repoid: "8f1b2c3d4e5f6a7b" }));
  r.get("pve/cluster/resources", resources);
  // datacenter.cfg: a few tag colours, as an owner would set them in the PVE GUI.
  r.get("pve/cluster/options", () => ({
    keyboard: "en-us",
    console: "xtermjs",
    "tag-style": { "color-map": "prod:c62828:ffffff;media:6a1b9a:ffffff;network:1565c0:ffffff;dev:2e7d32:ffffff", shape: "full", ordering: "alphabetical" },
  }));
  r.get("pve/cluster/tasks", (c) =>
    c.host.tasks
      .slice()
      .sort((a, b) => b.start - a.start)
      .slice(0, 60)
      .map(taskRow),
  );
  r.get("pve/cluster/nextid", (c) => {
    const used = usedIds(c.host);
    const want = num(c.q.get("vmid"));
    if (want !== undefined) {
      if (used.has(want)) throw new HttpError(400, "Parameter verification failed.", { vmid: `VM ${want} already exists` });
      return String(want);
    }
    let id = 100;
    while (used.has(id)) id++;
    return String(id);
  });
  r.get("pve/nodes", (c) =>
    c.host.nodes.map((n) => {
      if (!n.online) return { node: n.node, status: "offline", id: `node/${n.node}`, type: "node" };
      const u = nodeNow(c.host, n, c.now);
      return { node: n.node, status: "online", id: `node/${n.node}`, type: "node", cpu: u.cpu, maxcpu: n.cpus, mem: Math.round(u.memused), maxmem: n.memTotal, disk: Math.round(u.rootUsed), maxdisk: n.rootTotal, uptime: u.uptime, level: "", ssl_fingerprint: "3A:4B:5C:6D:7E:8F:90:A1:B2:C3:D4:E5:F6:07:18:29:3A:4B:5C:6D:7E:8F:90:A1:B2:C3:D4:E5:F6:07:18:29" };
    }),
  );

  // --- node ---
  r.get("pve/nodes/:node/status", nodeStatus);
  r.post("pve/nodes/:node/status", (c) => {
    const n = nodeOf(c.host, c.p.node!);
    const command = str(c.body.command);
    if (command === "shutdown") throw new HttpError(501, "In the demo a node can be rebooted, not shut down.");
    if (command !== "reboot") throw new HttpError(400, "Parameter verification failed.", { command: "value must be one of reboot, shutdown" });
    n.bootedAt = c.now;
    c.host.rebootRequired = false;
    for (const a of c.state.alerts) if (a.host === c.host.id && a.rule === "rebootRequired" && a.resolvedAt === null) a.resolvedAt = c.now;
    for (const g of c.host.guests) if (g.node === n.node && g.status === "running") g.since = c.now + 25_000;
    return null;
  });
  r.get("pve/nodes/:node/rrddata", (c) => nodeRrd(c.host, nodeOf(c.host, c.p.node!), c.q.get("timeframe") ?? "hour", c.now));
  r.get("pve/nodes/:node/rrd", () => ({ filename: "" }));

  // --- tasks ---
  r.get("pve/nodes/:node/tasks", nodeTasks);
  r.get("pve/nodes/:node/tasks/:upid/status", (c) => {
    const t = c.server.findTask(c.host, c.p.upid!);
    const row = taskRow(t);
    return { ...row, status: t.status === undefined ? "running" : "stopped", ...(t.status !== undefined ? { exitstatus: t.status } : {}) };
  });
  r.get("pve/nodes/:node/tasks/:upid/log", (c) => {
    const t = c.server.findTask(c.host, c.p.upid!);
    const lines = visibleLog(t, c.now);
    const start = num(c.q.get("start")) ?? 0;
    const limit = num(c.q.get("limit")) ?? 50;
    if (lines.length === 0 && t.status !== undefined) return [{ n: 1, t: "no content" }];
    return lines.slice(start, start + limit).map((t2, i) => ({ n: start + i + 1, t: t2 }));
  });
  r.del("pve/nodes/:node/tasks/:upid", (c) => {
    const t = c.server.findTask(c.host, c.p.upid!);
    if (t.status === undefined) {
      c.server.finishTask(c.host, t, c.now, "interrupted by signal");
      // A failed task's effect never runs, so the lock it would have lifted goes here.
      const e = t.effect;
      const locked = e?.k === "backup" ? e.vmids : e?.k === "create" || e?.k === "migrate" || e?.k === "move-disk" ? [e.vmid] : [];
      for (const g of c.host.guests) if (locked.includes(g.vmid)) delete g.lock;
    }
    return null;
  });

  // --- storage ---
  r.get("pve/nodes/:node/storage", (c) => {
    nodeOf(c.host, c.p.node!);
    const content = c.q.get("content");
    return c.host.storages
      .filter((st) => st.nodes.includes(c.p.node!))
      .filter((st) => !content || content.split(",").some((x) => st.content.split(",").includes(x)))
      .map((st) => {
        const used = Math.round(storageUsed(c.host, st, c.now));
        return { storage: st.storage, type: st.plugintype, content: st.content, active: 1, enabled: 1, shared: st.shared, total: st.total, used, avail: st.total - used, used_fraction: used / st.total };
      });
  });
  r.get("pve/nodes/:node/storage/:storage/status", (c) => {
    const st = storageOf(c, c.p.storage!);
    const used = Math.round(storageUsed(c.host, st, c.now));
    return { storage: st.storage, type: st.plugintype, content: st.content, active: 1, enabled: 1, shared: st.shared, total: st.total, used, avail: st.total - used };
  });
  r.get("pve/nodes/:node/storage/:storage/rrddata", (c) => storageRrd(c.host, storageOf(c, c.p.storage!), c.q.get("timeframe") ?? "day", c.now));
  r.get("pve/nodes/:node/storage/:storage/content", storageContent);
  r.put("pve/nodes/:node/storage/:storage/content/*volid", (c) => {
    const st = storageOf(c, c.p.storage!);
    const v = st.volumes.find((x) => x.volid === c.p.volid);
    if (!v) throw new HttpError(500, `volume '${c.p.volid}' does not exist`);
    if (c.body.protected !== undefined) {
      const on = bool(c.body.protected);
      if (!on && v.vmid !== undefined) guardProtected(c, v.vmid);
      if (on) v.protected = 1;
      else delete v.protected;
    }
    if (c.body.notes !== undefined) {
      const notes = str(c.body.notes) ?? "";
      if (notes) v.notes = notes;
      else delete v.notes;
    }
    return null;
  });
  r.get("pve/nodes/:node/storage/:storage/content/*volid", (c) => {
    const st = storageOf(c, c.p.storage!);
    const v = st.volumes.find((x) => x.volid === c.p.volid);
    if (!v) throw new HttpError(500, `volume '${c.p.volid}' does not exist`);
    return { path: `/mnt/pve/${st.storage}/${v.volid.replace(/^[^:]+:/, "")}`, size: v.size, used: v.size, format: v.format ?? "raw", ...(v.notes ? { notes: v.notes } : {}), protected: v.protected ?? 0 };
  });
  r.del("pve/nodes/:node/storage/:storage/content/*volid", (c) => {
    const st = storageOf(c, c.p.storage!);
    const volid = c.p.volid!;
    const v = st.volumes.find((x) => x.volid === volid);
    if (!v) {
      if (imageVolumes(c.host, st, c.p.node!).some((x) => x.volid === volid)) throw new HttpError(500, `unable to delete '${volid}' - volume is still in use (referenced by a guest config)`);
      throw new HttpError(500, `volume '${volid}' does not exist`);
    }
    if (v.vmid !== undefined) guardProtected(c, v.vmid);
    if (v.protected) throw new HttpError(500, `cannot delete protected backup`);
    const effect: Effect = { k: "volume-delete", storage: st.storage, volid };
    return c.server.startTask(c.host, { node: c.p.node!, type: "imgdel", id: volid, duration: between(c, 900, 1600), log: [`Removed volume '${volid}'`], effect });
  });
  r.get("pve/nodes/:node/vzdump/extractconfig", extractConfig);
  r.post("pve/nodes/:node/vzdump", (c) => {
    const node = nodeOf(c.host, c.p.node!).node;
    const storage = str(c.body.storage);
    const mode = str(c.body.mode) ?? "snapshot";
    const list = String(c.body.vmid ?? "")
      .split(/[,;\s]+/)
      .filter((x) => /^\d+$/.test(x))
      .map(Number);
    const exclude = new Set(
      String(c.body.exclude ?? "")
        .split(/[,;\s]+/)
        .filter(Boolean)
        .map(Number),
    );
    let guests: DemoGuest[];
    if (c.body.pool !== undefined && c.body.pool !== "") throw new HttpError(500, `pool '${String(c.body.pool)}' does not exist`);
    if (bool(c.body.all)) guests = c.host.guests.filter((g) => g.node === node && !g.config.template && !exclude.has(g.vmid));
    else if (list.length) {
      guests = list.map((vmid) => {
        const g = c.host.guests.find((x) => x.vmid === vmid);
        if (!g) throw new HttpError(500, `guest ${vmid} does not exist`);
        return g;
      });
    } else throw new HttpError(400, "Parameter verification failed.", { vmid: "no guests selected (vmid, all or pool)" });
    if (!guests.length) throw new HttpError(500, "No guests to back up on this node");
    const prot = guests.find((g) => c.host.protectedVmids.includes(g.vmid));
    if (prot && (mode !== "snapshot" || c.body["prune-backups"] !== undefined || String(c.body.remove ?? "1") !== "0"))
      throw new HttpError(403, `Guest ${prot.vmid} is protected: only snapshot-mode backups with remove=0 and no pruning are allowed`);
    const st = c.host.storages.find((s) => s.storage === storage && s.content.split(",").includes("backup"));
    if (!st) throw new HttpError(400, "Parameter verification failed.", { storage: `storage '${storage}' does not support backups` });
    for (const g of guests) guardLock(g);
    const sizes = guests.map((g) => {
      const used = g.type === "lxc" ? configDiskBytes(g) * g.load.disk : configDiskBytes(g) * 0.12;
      return Math.round(Math.max(120 * MiB, used * 0.55) * (0.95 + c.server.random() * 0.1));
    });
    for (const g of guests) g.lock = "backup";
    const notes = str(c.body["notes-template"]);
    const effect: Effect = { k: "backup", vmids: guests.map((g) => g.vmid), storage: st.storage, size: sizes, ...(notes ? { notes } : {}), ...(bool(c.body.protected) ? { protected: true } : {}) };
    const single = guests.length === 1 && !bool(c.body.all);
    const log = single
      ? backupLog(guests[0]!, st.storage, mode, sizes[0]!, c.now)
      : [
          `INFO: starting new backup job: vzdump ${bool(c.body.all) ? "--all 1" : guests.map((g) => g.vmid).join(" ")} --storage ${st.storage} --mode ${mode} --node ${node}`,
          ...guests.flatMap((g, i) => backupLog(g, st.storage, mode, sizes[i]!, c.now).slice(1, -1)),
          "INFO: Backup job finished successfully",
        ];
    return c.server.startTask(c.host, {
      node,
      type: "vzdump",
      id: single ? guests[0]!.vmid : "",
      duration: single ? between(c, 6000, 9000) : between(c, 5000, 7000) + guests.length * 1500,
      log,
      effect,
      user: "root@pam!pocketpve",
    });
  });

  // --- guests ---
  r.post("pve/nodes/:node/:type(qemu|lxc)", createGuest);
  r.get("pve/nodes/:node/:type(qemu|lxc)", (c) =>
    c.host.guests
      .filter((g) => g.type === c.p.type && g.node === c.p.node)
      .map((g) => {
        const u = guestNow(g, c.now);
        return { vmid: g.vmid, name: guestName(g), status: g.status, cpus: u.maxcpu, cpu: u.cpu, mem: u.mem, maxmem: u.maxmem, maxdisk: u.maxdisk, uptime: u.uptime, ...(g.config.tags ? { tags: g.config.tags } : {}), ...(g.config.template ? { template: 1 } : {}) };
      }),
  );
  r.get("pve/nodes/:node/:type(qemu|lxc)/:vmid/status/current", (c) => {
    const g = guestAt(c);
    const u = guestNow(g, c.now);
    const name = guestName(g);
    return {
      status: g.status === "paused" ? "running" : g.status,
      ...(g.type === "qemu" ? { qmpstatus: g.status, agent: g.config.agent && !String(g.config.agent).includes("enabled=0") ? 1 : 0, "running-qemu": g.status !== "stopped" ? "10.0.2" : undefined, "running-machine": g.status !== "stopped" ? "pc-i440fx-10.0+pve0" : undefined } : { swap: 0, maxswap: Number(g.config.swap ?? 0) * MiB }),
      vmid: g.vmid,
      ...(name ? { name } : {}),
      cpu: u.cpu,
      cpus: u.maxcpu,
      mem: u.mem,
      maxmem: u.maxmem,
      disk: u.disk,
      maxdisk: u.maxdisk,
      uptime: u.uptime,
      netin: u.netin,
      netout: u.netout,
      diskread: u.diskread,
      diskwrite: u.diskwrite,
      ...(g.status !== "stopped" ? { pid: 10_000 + g.vmid * 7 } : {}),
      ...(g.lock ? { lock: g.lock } : {}),
      ...(g.config.template ? { template: 1 } : {}),
      ...(g.config.tags ? { tags: g.config.tags } : {}),
      ha: g.hastate ? { managed: 1, state: g.hastate } : { managed: 0 },
      pressurecpusome: u.pressure.cpu,
      pressurecpufull: u.pressure.cpu / 4,
      pressureiosome: u.pressure.io,
      pressureiofull: u.pressure.io / 3,
      pressurememorysome: 0,
      pressurememoryfull: 0,
    };
  });
  r.post("pve/nodes/:node/:type(qemu|lxc)/:vmid/status/:action", (c) => {
    const g = guestAt(c);
    const action = c.p.action!;
    if (!POWER.has(action) || (g.type === "lxc" && action === "reset")) throw new HttpError(501, `Method 'POST /nodes/{node}/${g.type}/{vmid}/status/${action}' not implemented`);
    guardProtected(c, g.vmid);
    const L = `${kindLabel(g.type)} ${g.vmid}`;
    if (g.config.template) throw new HttpError(500, `you can't ${action} a ${g.type === "qemu" ? "VM" : "CT"} if it's a template`);
    if (g.lock) throw new HttpError(500, `${L} is locked (${g.lock})`);
    const running = g.status !== "stopped";
    if (action === "start" && running) throw new HttpError(500, `${L} already running`);
    if (action !== "start" && action !== "resume" && !running) throw new HttpError(500, `${L} not running`);
    if (action === "resume" && g.status !== "paused") throw new HttpError(500, `${L} is not suspended`);
    if (action === "suspend" && g.status === "paused") throw new HttpError(500, `${L} is already suspended`);
    const to = action === "start" || action === "resume" ? "running" : action === "suspend" ? "paused" : "stopped";
    const restart = action === "reboot" || action === "reset";
    const dur: Record<string, [number, number]> = { start: [2500, 4000], stop: [1500, 2500], shutdown: [3000, 5000], reboot: [4000, 6000], reset: [1500, 2200], suspend: [1200, 2000], resume: [1000, 1600] };
    const [lo, hi] = dur[action]!;
    const type = `${g.type === "qemu" ? "qm" : "vz"}${action}`;
    return c.server.startTask(c.host, { node: g.node, type, id: g.vmid, duration: between(c, lo, hi), log: powerLog(g, action), effect: { k: "power", type: g.type, vmid: g.vmid, to, ...(restart ? { restart } : {}) } });
  });
  r.get("pve/nodes/:node/:type(qemu|lxc)/:vmid/config", (c) => {
    const g = guestAt(c);
    const cfg = bool(c.q.get("current")) ? { ...g.config } : effectiveConfig(g);
    return { ...cfg, ...(g.lock ? { lock: g.lock } : {}), digest: configDigest(g) };
  });
  r.put("pve/nodes/:node/:type(qemu|lxc)/:vmid/config", putConfig);
  r.post("pve/nodes/:node/:type(qemu|lxc)/:vmid/config", (c) => {
    putConfig(c);
    return c.server.startTask(c.host, { node: c.p.node!, type: c.p.type === "qemu" ? "qmconfig" : "vzconfig", id: c.p.vmid, duration: 600, log: [] });
  });
  r.post("pve/nodes/:node/:type(qemu)/:vmid/move_disk", moveDisk);
  r.post("pve/nodes/:node/:type(lxc)/:vmid/move_volume", moveDisk);
  r.get("pve/nodes/:node/:type(qemu|lxc)/:vmid/pending", (c) => pendingList(guestAt(c)));
  r.put("pve/nodes/:node/:type(qemu|lxc)/:vmid/resize", (c) => {
    const g = guestAt(c);
    guardProtected(c, g.vmid);
    guardLock(g);
    const disk = str(c.body.disk) ?? "";
    const cur = g.config[disk];
    if (typeof cur !== "string") throw new HttpError(500, `disk '${disk}' does not exist`);
    const size = grow(cur, str(c.body.size) ?? "");
    const vol = cur.split(",")[0];
    return c.server.startTask(c.host, {
      node: g.node,
      type: "resize",
      id: g.vmid,
      duration: between(c, 1200, 2200),
      log: [`  Size of logical volume pve/${vol?.replace(/^[^:]+:/, "")} changed to ${size.replace(/G$/, ".00 GiB")}.`, `  Logical volume pve/${vol?.replace(/^[^:]+:/, "")} successfully resized.`, ...(g.type === "lxc" ? [`resize2fs 1.47.2 (1-Jan-2025)`, `The filesystem is now ${(Number.parseInt(size, 10) * 262144) | 0} (4k) blocks long.`] : [])],
      effect: { k: "resize", type: g.type, vmid: g.vmid, disk, size },
    });
  });
  r.get("pve/nodes/:node/:type(qemu|lxc)/:vmid/feature", (c) => {
    const g = guestAt(c);
    return { hasFeature: g.type === "lxc" && !demoCanSnapshot(g.vmid) ? 0 : 1 };
  });
  r.get("pve/nodes/:node/:type(qemu|lxc)/:vmid/snapshot", (c) => {
    const g = guestAt(c);
    const parent = typeof g.config.parent === "string" ? g.config.parent : undefined;
    return [
      ...g.snapshots.map((s) => ({ ...s })),
      { name: "current", description: "You are here!", running: g.status === "running" ? 1 : 0, ...(parent ? { parent } : {}), digest: digest(g.snapshots) },
    ];
  });
  r.post("pve/nodes/:node/:type(qemu|lxc)/:vmid/snapshot", (c) => {
    const g = guestAt(c);
    const name = str(c.body.snapname) ?? "";
    if (!/^[A-Za-z][A-Za-z0-9_-]{1,39}$/.test(name)) throw new HttpError(400, "Parameter verification failed.", { snapname: "invalid format - invalid configuration ID" });
    if (g.snapshots.some((s) => s.name === name)) throw new HttpError(500, `snapshot name '${name}' already used`);
    guardLock(g);
    const vmstate = bool(c.body.vmstate) && g.type === "qemu" && g.status === "running" ? 1 : 0;
    const parent = typeof g.config.parent === "string" ? g.config.parent : undefined;
    const snap = { name, description: str(c.body.description) ?? "", snaptime: Math.floor(c.now / 1000), vmstate: vmstate as 0 | 1, ...(parent ? { parent } : {}) };
    const log = g.type === "qemu"
      ? [...(vmstate ? [`saving VM state and RAM using storage 'local-lvm'`, `1.21 GiB in 2s`, `completed saving the VM state in 3s, saved 1.43 GiB`] : []), `snapshotting 'drive-scsi0' (${String(g.config.scsi0 ?? "").split(",")[0]})`, `  Logical volume "snap_vm-${g.vmid}-disk-0_${name}" created.`]
      : [`  Logical volume "snap_vm-${g.vmid}-disk-0_${name}" created.`];
    return c.server.startTask(c.host, { node: g.node, type: g.type === "qemu" ? "qmsnapshot" : "vzsnapshot", id: g.vmid, duration: c.server.random() * 1500 + (vmstate ? 4000 : 2000), log, effect: { k: "snapshot", type: g.type, vmid: g.vmid, snap } });
  });
  r.get("pve/nodes/:node/:type(qemu|lxc)/:vmid/snapshot/:snap/config", (c) => {
    const g = guestAt(c);
    const s = g.snapshots.find((x) => x.name === c.p.snap);
    if (!s) throw new HttpError(500, `snapshot '${c.p.snap}' does not exist`);
    return { ...snapshotConfig(g, s), description: s.description, snaptime: s.snaptime };
  });
  r.put("pve/nodes/:node/:type(qemu|lxc)/:vmid/snapshot/:snap/config", (c) => {
    const g = guestAt(c);
    guardProtected(c, g.vmid);
    const s = g.snapshots.find((x) => x.name === c.p.snap);
    if (!s) throw new HttpError(500, `snapshot '${c.p.snap}' does not exist`);
    s.description = str(c.body.description) ?? "";
    return null;
  });
  r.del("pve/nodes/:node/:type(qemu|lxc)/:vmid/snapshot/:snap", (c) => {
    const g = guestAt(c);
    guardProtected(c, g.vmid);
    if (!g.snapshots.some((s) => s.name === c.p.snap)) throw new HttpError(500, `snapshot '${c.p.snap}' does not exist`);
    guardLock(g);
    return c.server.startTask(c.host, { node: g.node, type: g.type === "qemu" ? "qmdelsnapshot" : "vzdelsnapshot", id: g.vmid, duration: between(c, 1500, 2500), log: [`  Logical volume "snap_vm-${g.vmid}-disk-0_${c.p.snap}" successfully removed.`], effect: { k: "delsnapshot", type: g.type, vmid: g.vmid, name: c.p.snap! } });
  });
  r.post("pve/nodes/:node/:type(qemu|lxc)/:vmid/snapshot/:snap/rollback", (c) => {
    const g = guestAt(c);
    guardProtected(c, g.vmid);
    if (!g.snapshots.some((s) => s.name === c.p.snap)) throw new HttpError(500, `snapshot '${c.p.snap}' does not exist`);
    guardLock(g);
    const start = bool(c.body.start);
    return c.server.startTask(c.host, {
      node: g.node,
      type: g.type === "qemu" ? "qmrollback" : "vzrollback",
      id: g.vmid,
      duration: between(c, 2500, 4000),
      log: [...(g.status === "running" ? [`${kindLabel(g.type)} ${g.vmid} is running - stopping it first`] : []), `  Logical volume "vm-${g.vmid}-disk-0" successfully removed.`, `  Logical volume "vm-${g.vmid}-disk-0" created.`, ...(start ? [`starting ${kindLabel(g.type)} ${g.vmid}`] : [])],
      effect: { k: "rollback", type: g.type, vmid: g.vmid, name: c.p.snap!, start },
    });
  });
  r.get("pve/nodes/:node/:type(qemu|lxc)/:vmid/rrddata", (c) => guestRrd(guestAt(c), c.q.get("timeframe") ?? "hour", c.now));
  r.post("pve/nodes/:node/:type(qemu|lxc)/:vmid/clone", cloneGuest);
  r.post("pve/nodes/:node/:type(qemu|lxc)/:vmid/migrate", (c) => {
    const g = guestAt(c);
    guardProtected(c, g.vmid);
    guardLock(g);
    const target = str(c.body.target) ?? "";
    if (!c.host.cluster) throw new HttpError(500, "no such cluster node — this host is not a cluster");
    if (target === g.node) throw new HttpError(400, "Parameter verification failed.", { target: "target is local node." });
    nodeOf(c.host, target);
    const online = g.status === "running";
    g.lock = "migrate";
    const L = `${kindLabel(g.type)} ${g.vmid}`;
    const log = [
      `starting migration of ${L} to node '${target}' (${c.host.nodes.find((n) => n.node === target)?.ip})`,
      ...(online ? [`starting VM ${g.vmid} on remote node '${target}'`, `start remote tunnel`, `ssh tunnel ver 1`, `starting online/live migration on unix:/run/qemu-server/${g.vmid}.migrate`, ...[18, 43, 71, 96].map((p) => `migration active, transferred ${((configMemBytes(g) * p) / 100 / GiB).toFixed(1)} GiB of ${(configMemBytes(g) / GiB).toFixed(1)} GiB VM-state, 512.4 MiB/s`), `migration completed, transferred ${(configMemBytes(g) / GiB).toFixed(1)} GiB VM-state`, `migration finished successfully (duration 00:00:0${4 + (g.vmid % 5)})`] : [`migration finished successfully (duration 00:00:02)`]),
    ];
    return c.server.startTask(c.host, { node: g.node, type: g.type === "qemu" ? "qmigrate" : "vzmigrate", id: g.vmid, duration: between(c, 6000, 9000), log, effect: { k: "migrate", type: g.type, vmid: g.vmid, target } });
  });
  r.post("pve/nodes/:node/:type(qemu|lxc)/:vmid/template", (c) => {
    const g = guestAt(c);
    guardProtected(c, g.vmid);
    if (g.status !== "stopped") throw new HttpError(500, `${kindLabel(g.type)} ${g.vmid} is running`);
    g.config.template = 1;
    return null;
  });
}
