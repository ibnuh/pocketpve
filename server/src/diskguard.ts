import type { Pve } from "./pve.ts";
import { DISK_KEY, truthy, volumeOwners } from "./pvepath.ts";

// guardDecision sees only what a request says. "Move scsi1" and "delete unused0" name a config
// key, not the volume behind it, which may be a protected guest's disk attached to this one.
// So these look the volume up first. An HA group does not say which guests are in it, so
// changing one is looked up too.

export const words = (v: string | undefined) => (v ?? "").split(/[,;\s]+/).filter(Boolean);
/** A list of config keys, by the names the configuration uses: PVE takes `cdrom` for `ide2`. */
const keys = (v: string | undefined) => words(v).map((k) => (k === "cdrom" ? "ide2" : k));

/** The config keys whose volumes a guest write may destroy; empty for every other request. */
export function destroyedDisks(method: string, segments: readonly string[], params: Readonly<Record<string, string>>): string[] {
  const s = segments.map((x) => x.toLowerCase());
  if (s[0] !== "nodes" || (s[2] !== "qemu" && s[2] !== "lxc") || s.length !== 5) return [];
  const m = method.toUpperCase();
  if (m === "POST" && (s[4] === "move_disk" || s[4] === "move_volume")) return truthy(params.delete) ? [...keys(params.disk), ...keys(params.volume)] : [];
  if (m === "PUT" && s[4] === "unlink") return keys(params.idlist);
  // Without `force`, only an unusedN entry takes its volume with it; the rest is just detached.
  if ((m === "PUT" || m === "POST") && s[4] === "config") return keys(params.delete).filter((k) => DISK_KEY.test(k) && (k.startsWith("unused") || truthy(params.force)));
  return [];
}

/**
 * The config keys to look up before a guest write: those whose volumes it may destroy, and the
 * one a move or a resize names: a copy or `target-vmid` hands the content to another guest even
 * when the source stays.
 */
function guardedDisks(method: string, segments: readonly string[], params: Readonly<Record<string, string>>): string[] {
  const s = segments.map((x) => x.toLowerCase());
  const m = method.toUpperCase();
  const guest = s.length === 5 && s[0] === "nodes" && (s[2] === "qemu" || s[2] === "lxc");
  const named = guest && ((m === "POST" && (s[4] === "move_disk" || s[4] === "move_volume")) || (m === "PUT" && s[4] === "resize"));
  return named ? [...keys(params.disk), ...keys(params.volume)] : destroyedDisks(method, segments, params);
}

/**
 * The config of a guest whose every disk a request rewrites, whatever it names: a rollback
 * restores the content of all disks in the snapshot, and a template renames them. Else null.
 */
function wholeGuest(method: string, segments: readonly string[]): string[] | null {
  const s = segments.map((x) => x.toLowerCase());
  if (method.toUpperCase() !== "POST" || s[0] !== "nodes" || (s[2] !== "qemu" && s[2] !== "lxc")) return null;
  const guest = segments.slice(0, 4).map(encodeURIComponent).join("/");
  if (s.length === 5 && s[4] === "template") return [`${guest}/config`, `${guest}/config?current=1`];
  if (s.length === 7 && s[4] === "snapshot" && s[6] === "rollback") return [`${guest}/snapshot/${encodeURIComponent(segments[5]!)}/config`];
  return null;
}

/** The template a linked clone's volume starts with (`base-103-disk-0/vm-105-disk-0`). */
const CLONED_FROM = /^((?:file=|volume=)?[^:/]+:)(?:\d+\/)?base(?:vol)?-\d+-[^/]+\/(?=.)/;

/** Whose those volumes are, as [config key, guest id]; null when it cannot be looked up. */
async function diskOwners(pve: Pve, method: string, segments: readonly string[], params: Readonly<Record<string, string>>): Promise<[string, number][] | null> {
  const whole = wholeGuest(method, segments);
  const touched = guardedDisks(method, segments, params);
  if (!touched.length && !whole) return [];
  const config = `${segments.slice(0, 4).map(encodeURIComponent).join("/")}/config`;
  // With and without pending changes: either may be what Proxmox acts on.
  let configs: unknown[];
  try {
    configs = (await Promise.all((whole ?? [config, `${config}?current=1`]).map((p) => pve.request("GET", p)))).map((r) => r.data);
  } catch {
    return null;
  }
  const owners: [string, number][] = [];
  for (const cfg of configs)
    for (const key of whole ? Object.keys(cfg ?? {}).filter((k) => DISK_KEY.test(k) && !k.startsWith("unused")) : touched) {
      const value = cfg && typeof cfg === "object" ? (cfg as Record<string, unknown>)[key] : undefined;
      if (value === undefined) continue;
      // Rolling back a clone, or making it a template, leaves the template it came from as it is.
      const volume = whole ? String(value).replace(CLONED_FROM, "$1") : String(value);
      for (const f of volume.split(",")) for (const id of volumeOwners(f.replace(/^(file|volume)=/, ""))) owners.push([key, id]);
    }
  return owners;
}

const UNKNOWN_OWNER = "PocketPVE could not check whose disk that is, so it does not change it";

/** The refusal when one of those volumes is a protected guest's, or cannot be looked up. */
export async function diskRefusal(pve: Pve, protectedVmids: readonly number[], method: string, segments: readonly string[], params: Readonly<Record<string, string>>): Promise<string | null> {
  if (!protectedVmids.length) return null;
  const owners = await diskOwners(pve, method, segments, params);
  if (!owners) return UNKNOWN_OWNER;
  const hit = owners.find(([, id]) => protectedVmids.includes(id));
  return hit ? `${hit[0]} is a protected guest's disk (PROTECTED_VMIDS)` : null;
}

/** The same for an agent token limited to some guests: the disk behind the key may be another guest's. */
export async function foreignDiskRefusal(pve: Pve, allowed: (vmid: number) => boolean, method: string, segments: readonly string[], params: Readonly<Record<string, string>>): Promise<string | null> {
  const owners = await diskOwners(pve, method, segments, params);
  if (!owners) return UNKNOWN_OWNER;
  const hit = owners.find(([, id]) => !allowed(id));
  return hit ? `This token may not use guest ${hit[1]}, whose disk ${hit[0]} is` : null;
}

/** The refusal for changing or deleting an HA group that a protected guest is in, or cannot be looked up. */
export async function haGroupRefusal(pve: Pve, protectedVmids: readonly number[], method: string, segments: readonly string[]): Promise<string | null> {
  if (!protectedVmids.length || !["PUT", "DELETE"].includes(method.toUpperCase())) return null;
  if (segments.length !== 4 || segments.slice(0, 3).join("/").toLowerCase() !== "cluster/ha/groups") return null;
  let resources: unknown;
  try {
    resources = (await pve.request("GET", "cluster/ha/resources")).data;
  } catch {
    resources = undefined;
  }
  if (!Array.isArray(resources)) return "PocketPVE could not check which guests are in that HA group, so it does not change it";
  const hit = (resources as ({ sid?: unknown; group?: unknown } | null)[]).some(
    (r) => r?.group === segments[3] && protectedVmids.includes(Number(/^(?:vm|ct):(\d+)$/.exec(String(r?.sid))?.[1])),
  );
  return hit ? "That HA group holds a protected guest (PROTECTED_VMIDS)" : null;
}
