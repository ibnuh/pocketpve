/**
 * Persistent alert data: VAPID keys, push subscriptions, settings and engine state, in one
 * JSON file (`<DATA_DIR>/alerts.json`, mode 600). Writes are serialized and atomic (temp file
 * in the same directory, fsync, rename). A file that exists but cannot be parsed is never
 * overwritten: new VAPID keys would orphan every phone's subscription.
 */
import { createHmac, randomBytes } from "node:crypto";
import { chmod, mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { normalizeAlert } from "./engine.ts";
import { MAX_HELD } from "./quiet.ts";
import { normalizeSettings } from "./settings.ts";
import { emptyState, type AlertSettings, type EngineState, type HeldItem, type HeldState } from "./types.ts";

export interface StoredSubscription {
  /** Names the device to the owner's list; says nothing about the endpoint. */
  id: string;
  endpoint: string;
  keys: { p256dh: string; auth: string };
  /** When it was added; 0 when the file does not say. */
  createdAt: number;
  /** "Android Chrome", from the User-Agent that subscribed. */
  device: string;
}

export const UNKNOWN_DEVICE = "Unknown device";
export const newSubscriptionId = () => randomBytes(9).toString("base64url");

/** Tells whether the sign-in credentials changed, without storing anything that signs a session. */
const fingerprint = (sessionKey: string) => createHmac("sha256", sessionKey).update("pocketpve-push-subscriptions").digest("base64url");

export interface VapidKeys {
  publicKey: string;
  privateKey: string;
}

export interface StoreData {
  version: 1;
  vapid: VapidKeys;
  subscriptions: StoredSubscription[];
  /** `fingerprint` of the session key the subscriptions were made under. */
  sessionFingerprint?: string;
  settings: AlertSettings;
  /** Engine state per Proxmox host id. */
  engines: Record<string, EngineState>;
  /** Notifications waiting for quiet hours to end. */
  held: HeldState;
}

export const STORE_FILE = "alerts.json";

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Fills what an older or hand-edited file lacks; drops what does not have the right shape. */
function normalize(raw: Record<string, unknown>, file: string): StoreData {
  const vapid = raw.vapid;
  if (!isRecord(vapid) || typeof vapid.publicKey !== "string" || typeof vapid.privateKey !== "string")
    throw new Error(`${file} has no VAPID keys; move it away to start over (phones must then enable push again)`);
  const subscriptions = Array.isArray(raw.subscriptions)
    ? raw.subscriptions
        .filter(
          (s): s is Record<string, unknown> & Pick<StoredSubscription, "endpoint" | "keys"> =>
            isRecord(s) && typeof s.endpoint === "string" && isRecord(s.keys) && typeof s.keys.p256dh === "string" && typeof s.keys.auth === "string",
        )
        // Entries from older releases get an id, and no device name.
        .map((s) => ({
          ...s,
          id: typeof s.id === "string" && s.id ? s.id : newSubscriptionId(),
          createdAt: typeof s.createdAt === "number" ? s.createdAt : 0,
          device: typeof s.device === "string" && s.device ? s.device.slice(0, 64) : UNKNOWN_DEVICE,
        }))
    : [];
  const engines: Record<string, EngineState> = {};
  if (isRecord(raw.engines)) for (const [id, e] of Object.entries(raw.engines)) if (isRecord(e)) engines[id] = normalizeEngine(e);
  return {
    version: 1,
    vapid: { publicKey: vapid.publicKey, privateKey: vapid.privateKey },
    subscriptions,
    ...(typeof raw.sessionFingerprint === "string" ? { sessionFingerprint: raw.sessionFingerprint } : {}),
    settings: normalizeSettings(raw.settings),
    engines,
    held: normalizeHeld(raw.held),
  };
}

function normalizeHeld(raw: unknown): HeldState {
  const v = isRecord(raw) ? raw : {};
  const items = Array.isArray(v.items)
    ? v.items.filter((i): i is HeldItem => isRecord(i) && typeof i.host === "string" && typeof i.alertId === "string" && typeof i.title === "string")
    : [];
  return { items: items.slice(0, MAX_HELD), dropped: typeof v.dropped === "number" ? v.dropped : 0 };
}

function normalizeEngine(e: Record<string, unknown>): EngineState {
  const base = emptyState();
  return {
    // Alerts from older files get the fields added since (ackedAt, snoozedUntil) as defaults.
    alerts: Array.isArray(e.alerts) ? e.alerts.map(normalizeAlert).filter((a) => a !== null) : base.alerts,
    guests: isRecord(e.guests) ? (e.guests as Record<string, string>) : base.guests,
    lastOkCheck: typeof e.lastOkCheck === "number" ? e.lastOkCheck : base.lastOkCheck,
    taskCursor: typeof e.taskCursor === "number" ? e.taskCursor : base.taskCursor,
    ...(isRecord(e.taskSeen) ? { taskSeen: e.taskSeen as Record<string, number> } : {}),
    smart: isRecord(e.smart) ? (e.smart as EngineState["smart"]) : base.smart,
    pveFailures: typeof e.pveFailures === "number" ? e.pveFailures : 0,
  };
}

/** The text of `file`, or null when there is none; any other failure names the file. */
export async function readIfThere(file: string): Promise<string | null> {
  try {
    return await readFile(file, "utf8");
  } catch (e) {
    const { code, message } = e as NodeJS.ErrnoException;
    if (code === "ENOENT") return null;
    // index.ts logs the code alone when the channels file cannot be read.
    throw Object.assign(new Error(`${file} cannot be read: ${message}`), { code });
  }
}

/** Writes `text` to `file` atomically with mode 600. */
export async function writeAtomic(file: string, text: string): Promise<void> {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const fh = await open(tmp, "wx", 0o600);
  try {
    try {
      await fh.writeFile(text, "utf8");
      await fh.sync();
    } finally {
      await fh.close();
    }
    await rename(tmp, file);
  } catch (e) {
    await unlink(tmp).catch(() => {});
    throw e;
  }
  await chmod(file, 0o600).catch(() => {});
}

/**
 * The save of one JSON file: calls are serialized, each writes what `data` answers by then,
 * and the directory is made again if it is missing.
 */
export function jsonSaver(file: string, data: () => unknown): () => Promise<void> {
  let chain: Promise<void> = Promise.resolve();
  return () => {
    const next = chain.then(async () => {
      await mkdir(dirname(file), { recursive: true, mode: 0o700 });
      await writeAtomic(file, `${JSON.stringify(data(), null, 1)}\n`);
    });
    chain = next.catch(() => {});
    return next;
  };
}

export class AlertStore {
  readonly file: string;
  data: StoreData;
  private readonly write: () => Promise<void>;

  private constructor(file: string, data: StoreData) {
    this.file = file;
    this.data = data;
    this.write = jsonSaver(file, () => this.data);
  }

  /** Drops every subscription made under other sign-in credentials. */
  private bindSessionKey(sessionKey: string): void {
    const now = fingerprint(sessionKey);
    const before = this.data.sessionFingerprint;
    if (before !== undefined && before !== now && this.data.subscriptions.length) {
      console.warn("alerts: the sign-in credentials changed: push notifications have to be enabled again on each device");
      this.data.subscriptions = [];
    }
    this.data.sessionFingerprint = now;
  }

  /**
   * Opens (or creates) the store. Throws when the directory is not writable or the file is damaged.
   * With `sessionKey`, push subscriptions end together with the sessions when it changes.
   */
  static async open(dir: string, generateKeys: () => VapidKeys | Promise<VapidKeys>, sessionKey?: string): Promise<AlertStore> {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, STORE_FILE);
    const text = await readIfThere(file);
    if (text === null) {
      const store = new AlertStore(file, {
        version: 1,
        vapid: await generateKeys(),
        subscriptions: [],
        settings: normalizeSettings(undefined),
        engines: {},
        held: normalizeHeld(undefined),
      });
      if (sessionKey !== undefined) store.bindSessionKey(sessionKey);
      await store.save(); // also proves the directory is writable
      return store;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error(`${file} is not valid JSON; fix it or move it away (phones must then enable push again)`);
    }
    if (!isRecord(parsed)) throw new Error(`${file} is not a JSON object`);
    const store = new AlertStore(file, normalize(parsed, file));
    if (sessionKey !== undefined) store.bindSessionKey(sessionKey);
    await store.save(); // rewrites with mode 600 and fails early when the file became read-only
    return store;
  }

  /** Saves the current data. Calls are serialized; each writes the newest data. */
  save(): Promise<void> {
    return this.write();
  }
}
