/**
 * Which guests need no backup, per host, in `<DATA_DIR>/backup-skips.json` (mode 600, atomic).
 * A damaged file is never overwritten.
 */
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { jsonSaver, readIfThere } from "./alerts/store.ts";
import { isSkip, type BackupSkip } from "./backup-skips.ts";
import { isRecord } from "./pve.ts";

export const SKIPS_FILE = "backup-skips.json";

type Hosts = Record<string, BackupSkip[]>;

const isEntry = (v: unknown): v is BackupSkip =>
  isRecord(v) && (v.type === "qemu" || v.type === "lxc") && Number.isInteger(v.vmid) && (v.name === undefined || typeof v.name === "string");

function parse(text: string, file: string): Hosts {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error(`${file} is not valid JSON; fix it or move it away`);
  }
  if (!isRecord(raw) || !isRecord(raw.hosts)) throw new Error(`${file} is not a list of guests without backups; move it away`);
  return Object.fromEntries(Object.entries(raw.hosts).map(([id, list]) => [id, Array.isArray(list) ? list.filter(isEntry) : []]));
}

export class BackupSkipStore {
  private hosts: Hosts;
  private readonly save: () => Promise<void>;

  private constructor(file: string, hosts: Hosts) {
    this.hosts = hosts;
    this.save = jsonSaver(file, () => ({ version: 1, hosts: this.hosts }));
  }

  /** Throws when the directory is not writable or the file is damaged. */
  static async open(dir: string): Promise<BackupSkipStore> {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, SKIPS_FILE);
    const text = await readIfThere(file);
    const store = new BackupSkipStore(file, text === null ? {} : parse(text, file));
    await store.save(); // proves the directory is writable
    return store;
  }

  list(host: string): readonly BackupSkip[] {
    return this.hosts[host] ?? [];
  }

  /** Marks the guests, or takes the mark off. A failed save changes nothing. */
  async set(host: string, guests: readonly BackupSkip[], skip: boolean): Promise<void> {
    const ids = new Set(guests.map((g) => g.vmid));
    const others = this.list(host).filter((s) => !ids.has(s.vmid));
    await this.replace(host, skip ? [...others, ...guests].sort((a, b) => a.vmid - b.vmid) : others);
  }

  /** Forgets guests that are gone or whose id now belongs to another guest. */
  async prune(host: string, present: readonly { type: string; vmid: number; name?: string }[]): Promise<void> {
    // No guest at all is more likely an answer that went wrong than a host without guests.
    if (!present.length) return;
    const kept = this.list(host).filter((s) => present.some((g) => isSkip(s, g)));
    if (kept.length !== this.list(host).length) await this.replace(host, kept);
  }

  private async replace(host: string, next: BackupSkip[]): Promise<void> {
    const before = this.hosts;
    const after = { ...before, [host]: next };
    this.hosts = after;
    try {
      await this.save();
    } catch (e) {
      if (this.hosts === after) this.hosts = before;
      throw e;
    }
  }
}
