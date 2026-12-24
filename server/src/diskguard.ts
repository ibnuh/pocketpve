import type { Pve } from "./pve.ts";
import { DISK_KEY, volumeOwners } from "./pvepath.ts";

// guardDecision sees only what a request says. "Move scsi1 and delete the source" and "delete
// unused0" name a config key, not the volume behind it, which may be a protected guest's
// disk attached to this one. So these look the volume up first.

const truthy = (v: string | undefined) => !!v && !/^(0|false|no|off)$/i.test(v.trim());
const words = (v: string | undefined) => (v ?? "").split(/[,;\s]+/).filter(Boolean);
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

/** The refusal when one of those volumes is a protected guest's, or cannot be looked up. */
export async function diskRefusal(pve: Pve, protectedVmids: readonly number[], method: string, segments: readonly string[], params: Readonly<Record<string, string>>): Promise<string | null> {
  if (!protectedVmids.length) return null;
  const doomed = destroyedDisks(method, segments, params);
  if (!doomed.length) return null;
  const config = `${segments.slice(0, 4).map(encodeURIComponent).join("/")}/config`;
  // With and without pending changes: either may be what Proxmox acts on.
  let configs: unknown[];
  try {
    configs = (await Promise.all([config, `${config}?current=1`].map((p) => pve.request("GET", p)))).map((r) => r.data);
  } catch {
    return "PocketPVE could not check whose disk that is, so it does not delete it";
  }
  for (const cfg of configs)
    for (const key of doomed) {
      const value = cfg && typeof cfg === "object" ? (cfg as Record<string, unknown>)[key] : undefined;
      if (value !== undefined && String(value).split(",").some((f) => volumeOwners(f.replace(/^(file|volume)=/, "")).some((id) => protectedVmids.includes(id))))
        return `${key} is a protected guest's disk (PROTECTED_VMIDS)`;
    }
  return null;
}
