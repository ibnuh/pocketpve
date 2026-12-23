/** What finished tasks do to the demo world. */
import type { DemoGuest, DemoHost, Effect } from "./model.ts";
import type { DemoServer } from "./server.ts";
import { guestStarted } from "./alerting.ts";

type ExtEffect = (server: DemoServer, host: DemoHost, data: unknown, at: number) => void;
const ext = new Map<string, ExtEffect>();

/** Effects of the extra routes (`{ k: "ext", name, data }`). */
export function registerExtEffect(name: string, fn: ExtEffect): void {
  ext.set(name, fn);
}

export function findGuest(host: DemoHost, type: string, vmid: number): DemoGuest | undefined {
  return host.guests.find((g) => g.type === type && g.vmid === vmid);
}

function mustGuest(host: DemoHost, type: string, vmid: number): DemoGuest {
  const g = findGuest(host, type, vmid);
  if (!g) throw new Error(`Configuration file 'nodes/…/${type}/${vmid}.conf' does not exist`);
  return g;
}

/** Pending VM changes take effect on a (re)start. */
function applyPending(g: DemoGuest): void {
  for (const [k, v] of Object.entries(g.pending)) {
    if (v === null) delete g.config[k];
    else g.config[k] = v;
  }
  g.pending = {};
}

export function setStatus(server: DemoServer, host: DemoHost, g: DemoGuest, to: DemoGuest["status"], at: number): void {
  const was = g.status;
  if (to === "running" && was !== "running") applyPending(g);
  if (was === to) return;
  g.status = to;
  if (!(was === "paused" || to === "paused")) g.since = at;
  if (to === "running") guestStarted(server, host, g, at);
}

export function applyEffect(server: DemoServer, host: DemoHost, e: Effect, at: number): void {
  switch (e.k) {
    case "power": {
      const g = mustGuest(host, e.type, e.vmid);
      if (e.restart) {
        applyPending(g);
        g.since = at;
        return;
      }
      setStatus(server, host, g, e.to, at);
      return;
    }
    case "snapshot": {
      const g = mustGuest(host, e.type, e.vmid);
      if (g.snapshots.some((s) => s.name === e.snap.name)) throw new Error(`snapshot name '${e.snap.name}' already used`);
      g.snapshots.push(e.snap);
      // "current" now follows the new snapshot (PVE keeps this as `parent` in the config).
      g.config.parent = e.snap.name;
      return;
    }
    case "delsnapshot": {
      const g = mustGuest(host, e.type, e.vmid);
      const gone = g.snapshots.find((s) => s.name === e.name);
      if (!gone) throw new Error(`snapshot '${e.name}' does not exist`);
      // Children move up to the deleted snapshot's parent, as in PVE.
      for (const s of g.snapshots) if (s.parent === e.name) {
        if (gone.parent) s.parent = gone.parent;
        else delete s.parent;
      }
      g.snapshots = g.snapshots.filter((s) => s.name !== e.name);
      if (g.config.parent === e.name) {
        if (gone.parent) g.config.parent = gone.parent;
        else delete g.config.parent;
      }
      return;
    }
    case "rollback": {
      const g = mustGuest(host, e.type, e.vmid);
      if (!g.snapshots.some((s) => s.name === e.name)) throw new Error(`snapshot '${e.name}' does not exist`);
      setStatus(server, host, g, "stopped", at);
      g.config.parent = e.name;
      g.pending = {};
      if (e.start) setStatus(server, host, g, "running", at);
      return;
    }
    case "backup": {
      const st = host.storages.find((s) => s.storage === e.storage);
      if (!st) throw new Error(`storage '${e.storage}' does not exist`);
      e.vmids.forEach((vmid, i) => {
        const g = host.guests.find((x) => x.vmid === vmid);
        if (!g) return;
        delete g.lock;
        const ext = g.type === "qemu" ? "vma.zst" : "tar.zst";
        const d = new Date(at);
        const p = (n: number) => String(n).padStart(2, "0");
        const stamp = `${d.getFullYear()}_${p(d.getMonth() + 1)}_${p(d.getDate())}-${p(d.getHours())}_${p(d.getMinutes())}_${p(d.getSeconds())}`;
        const name = String(g.config.name ?? g.config.hostname ?? "");
        st.volumes.push({
          volid: `${e.storage}:backup/vzdump-${g.type}-${vmid}-${stamp}.${ext}`,
          content: "backup",
          size: e.size[i] ?? 1024 ** 3,
          ctime: Math.floor(at / 1000),
          format: ext,
          vmid,
          subtype: g.type,
          ...(e.notes ? { notes: e.notes.replaceAll("{{guestname}}", name).replaceAll("{{vmid}}", String(vmid)).replaceAll("{{node}}", g.node).replaceAll("{{cluster}}", host.cluster ?? host.name) } : {}),
          ...(e.protected ? { protected: 1 as const } : {}),
        });
      });
      return;
    }
    case "volume-delete": {
      const st = host.storages.find((s) => s.storage === e.storage);
      if (st) st.volumes = st.volumes.filter((v) => v.volid !== e.volid);
      return;
    }
    case "create": {
      const g = mustGuest(host, e.type, e.vmid);
      delete g.lock;
      g.since = at;
      if (e.start) setStatus(server, host, g, "running", at);
      return;
    }
    case "destroy": {
      host.guests = host.guests.filter((g) => !(g.type === e.type && g.vmid === e.vmid));
      return;
    }
    case "resize": {
      const g = mustGuest(host, e.type, e.vmid);
      const cur = g.config[e.disk];
      if (typeof cur !== "string") throw new Error(`disk '${e.disk}' does not exist`);
      g.config[e.disk] = /size=[^,]+/.test(cur) ? cur.replace(/size=[^,]+/, `size=${e.size}`) : `${cur},size=${e.size}`;
      return;
    }
    case "move-disk": {
      const g = mustGuest(host, e.type, e.vmid);
      delete g.lock;
      const cur = g.config[e.disk];
      if (typeof cur !== "string") throw new Error(`disk '${e.disk}' does not exist`);
      const [old = "", ...options] = cur.split(",");
      const used = new Set(Object.values(g.config).map((v) => String(v).split(",")[0]));
      const kind = e.type === "lxc" ? "subvol" : "vm";
      let n = 0;
      while (used.has(`${e.storage}:${kind}-${e.vmid}-disk-${n}`)) n++;
      g.config[e.disk] = [`${e.storage}:${kind}-${e.vmid}-disk-${n}`, ...options].join(",");
      if (e.deleteOld) return;
      // Snapshots stay on the old volume.
      for (const s of g.snapshots) s.disks = { [e.disk]: cur, ...s.disks };
      let free = 0;
      while (g.config[`unused${free}`] !== undefined) free++;
      g.config[`unused${free}`] = old;
      return;
    }
    case "migrate": {
      const g = mustGuest(host, e.type, e.vmid);
      g.node = e.target;
      delete g.lock;
      return;
    }
    case "download": {
      const st = host.storages.find((s) => s.storage === e.storage);
      if (!st) throw new Error(`storage '${e.storage}' does not exist`);
      if (st.volumes.some((v) => v.volid === e.volume.volid)) throw new Error(`refusing to override existing file '${e.volume.volid}'`);
      st.volumes.push({ ...e.volume, ctime: Math.floor(at / 1000) });
      return;
    }
    case "node": {
      const n = host.nodes.find((x) => x.node === e.node);
      if (n && e.what === "reboot") {
        n.bootedAt = at;
        host.rebootRequired = false;
      }
      return;
    }
    case "ext": {
      const fn = ext.get(e.name);
      if (fn) fn(server, host, e.data, at);
      return;
    }
  }
}
