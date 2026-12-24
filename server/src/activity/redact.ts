/**
 * What of a request may reach the activity log. Nothing is copied wholesale: only the keys
 * listed here, with short scalar values. Passwords, codes, token secrets, passkey responses,
 * push endpoints, cloud-init passwords and SSH keys are simply never on the list.
 */
import type { FieldValue } from "./types.ts";

/** Longest string value kept, in characters. */
export const MAX_VALUE = 64;
/** Longest error message kept. */
export const MAX_ERROR = 200;
/** Config changes: at most this many key names are listed. */
export const MAX_KEYS = 16;

/**
 * Request parameters worth keeping, per action (describe.ts names the actions). Anything not
 * listed for the action is dropped, so a key that is harmless on one path (`command` on
 * `nodes/<node>/status`) cannot carry something else on another (a QEMU monitor command).
 */
export const PVE_ACTION_FIELDS: Readonly<Record<string, readonly string[]>> = {
  "guest.start": ["timeout"],
  "guest.stop": ["timeout", "forceStop"],
  "guest.shutdown": ["timeout", "forceStop"],
  "guest.reboot": ["timeout"],
  "guest.delete": ["purge", "destroy-unreferenced-disks"],
  "guest.resize": ["disk", "size"],
  "guest.move-disk": ["disk", "volume", "storage", "target-vmid", "delete"],
  "guest.migrate": ["target", "online", "with-local-disks", "targetstorage", "target-storage", "restart", "timeout"],
  "guest.remote-migrate": ["target-vmid", "target-storage", "target-bridge", "online", "restart", "delete", "timeout"],
  "guest.clone": ["newid", "name", "target", "full", "storage"],
  "guest.create": ["vmid", "storage", "unique", "start"],
  "guest.restore": ["vmid", "storage", "unique", "force", "start"],
  "snapshot.create": ["snapname", "vmstate"],
  "backup.create": ["vmid", "storage", "mode", "compress", "remove"],
  "node.reboot": ["command"],
  "node.shutdown": ["command"],
  "storage.download": ["filename", "content"],
  "template.download": ["storage", "template"],
  "storage.oci-pull": ["reference", "filename"],
};

/** Every key any action keeps (for tests and docs). */
export const PVE_FIELDS: readonly string[] = [...new Set(Object.values(PVE_ACTION_FIELDS).flat())];

/** Keys whose values are never kept, whatever list a caller passes (defence in depth). */
const NEVER = /pass|secret|token|code|key|response|cookie|endpoint|auth|sshkeys|ticket|signature/i;

/** Control characters, and those that are invisible or turn the reading direction around. */
const UNSEEN = /[\x00-\x1f\x7f-\x9f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;

/** Request text on its way to the console: on one line, with no terminal escapes. */
export const logSafe = (text: string, max = 500): string => text.replace(UNSEEN, " ").slice(0, max);

/** One value, made safe: characters one cannot see removed, length capped; objects dropped. */
export function capValue(value: unknown, max = MAX_VALUE): FieldValue | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value !== "string") return undefined;
  const clean = value.replace(UNSEEN, " ").trim();
  if (!clean) return undefined;
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

/** The allow-listed keys of `params`, capped; undefined when none is there. */
export function pickFields(params: Record<string, unknown> | null | undefined, allow: readonly string[]): Record<string, FieldValue> | undefined {
  if (!params) return undefined;
  const out: Record<string, FieldValue> = {};
  for (const key of allow) {
    if (NEVER.test(key) || !Object.hasOwn(params, key)) continue;
    const v = capValue(params[key]);
    if (v !== undefined) out[key] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * The names (never the values) of the keys a config change touched, e.g. "cores, memory",
 * including the ones listed in PVE's `delete` parameter. Odd-looking names are left out.
 */
export function changedKeys(params: Record<string, unknown> | null | undefined, skip: readonly string[] = []): string | undefined {
  if (!params) return undefined;
  const names = new Set<string>();
  for (const key of Object.keys(params)) {
    if (key === "delete" || key === "digest" || skip.includes(key)) continue;
    names.add(key);
  }
  if (typeof params.delete === "string") for (const k of params.delete.split(/[,;\s]+/)) if (k) names.add(k);
  const valid = [...names].filter((k) => /^[A-Za-z][A-Za-z0-9_-]{0,40}$/.test(k)).sort();
  if (!valid.length) return undefined;
  const shown = valid.slice(0, MAX_KEYS).join(", ");
  return valid.length > MAX_KEYS ? `${shown}, +${valid.length - MAX_KEYS}` : shown;
}

export function capError(message: unknown): string | undefined {
  const v = capValue(message, MAX_ERROR);
  return typeof v === "string" ? v : undefined;
}

/** A PVE task id, as PVE writes it; anything else is not kept as one. */
export const UPID = /^UPID:[A-Za-z0-9-]{1,63}:[0-9A-Fa-f]{8}:[0-9A-Fa-f]{8}:[0-9A-Fa-f]{8}:[A-Za-z0-9._-]{1,64}:[A-Za-z0-9._@!-]{0,64}:[A-Za-z0-9._@!-]{1,128}:$/;

export function asUpid(value: unknown): string | undefined {
  return typeof value === "string" && value.length <= 400 && UPID.test(value) ? value : undefined;
}
