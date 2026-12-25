/**
 * Sign-in credentials beyond the password: passkeys, the TOTP secret and the hashed recovery
 * codes, in `<DATA_DIR>/auth.json` (mode 600, atomic writes like alerts.json).
 *
 * - The TOTP secret is stored as is (it must be usable to check a code); only the file mode
 *   protects it. Recovery codes are stored as scrypt hashes.
 * - A missing file means "no credentials". A file that exists but cannot be read or parsed
 *   stops the server instead: silently starting without them would turn a second factor off.
 * - The data is read once at start. To reset (lockout), stop the server, delete the file (or
 *   edit it) and start again.
 */
import { randomBytes } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { writeAtomic } from "../alerts/store.ts";
import { parseIdentity, type OidcIdentity } from "../session.ts";

export const AUTH_FILE = "auth.json";

export interface StoredPasskey {
  /** Credential id, base64url. */
  id: string;
  /** COSE public key, base64url. */
  publicKey: string;
  counter: number;
  transports: string[];
  /** The relying party it was made for: a passkey only works on the host name it was made on. */
  rpId: string;
  /** The page origin it was registered from, e.g. https://pocket.example.dev. */
  origin: string;
  name: string;
  createdAt: number;
  lastUsedAt: number | null;
  /** Synced passkey (iCloud Keychain, Google Password Manager) rather than a single device. */
  backedUp: boolean;
  /** Who added it, when that was an OpenID Connect user: it works only while the rules let them in. */
  owner?: OidcIdentity;
  /** When the provider last vouched for the owner (epoch s). Without it, only after they sign in through the provider. */
  ownerConfirmedAt?: number;
}

export interface StoredTotp {
  /** Base32, as shown to the user. Not hashed: it is needed to compute codes. */
  secret: string;
  enabledAt: number;
  /** Last accepted time step; codes at or before it are refused (no replay). */
  lastCounter: number | null;
}

export interface StoredRecovery {
  /** scrypt salt shared by the set, base64url. */
  salt: string;
  /** Hashes of the codes not used yet. */
  hashes: string[];
  createdAt: number;
}

export interface AuthData {
  version: 1;
  /** WebAuthn user handle (base64url), the same for every passkey: there is one user. */
  userId: string;
  passkeys: StoredPasskey[];
  totp: StoredTotp | null;
  recovery: StoredRecovery | null;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

export const emptyAuthData = (): AuthData => ({
  version: 1,
  userId: randomBytes(16).toString("base64url"),
  passkeys: [],
  totp: null,
  recovery: null,
});

/** Validates a parsed file. Anything malformed throws: a credential is never dropped quietly. */
export function normalizeAuthData(raw: unknown, file: string): AuthData {
  const bad = (what: string) => new Error(`${file}: ${what}; fix the file, or delete it to remove every passkey and TOTP`);
  if (!isRecord(raw)) throw bad("not a JSON object");
  if (raw.version !== 1) throw bad("unknown version");
  if (!str(raw.userId)) throw bad("userId is missing");
  if (!Array.isArray(raw.passkeys)) throw bad("passkeys is not a list");
  const passkeys = raw.passkeys.map((p, i): StoredPasskey => {
    if (!isRecord(p) || !str(p.id) || !str(p.publicKey) || !num(p.counter) || !str(p.rpId) || !str(p.origin) || !num(p.createdAt))
      throw bad(`passkey ${i + 1} is incomplete`);
    // A damaged owner must not become "no owner": that passkey would pass every access rule.
    const owner = p.owner === undefined ? undefined : parseIdentity(p.owner);
    if (owner === null) throw bad(`passkey ${i + 1} has a damaged owner`);
    return {
      ...(owner ? { owner } : {}),
      ...(num(p.ownerConfirmedAt) ? { ownerConfirmedAt: p.ownerConfirmedAt } : {}),
      id: p.id,
      publicKey: p.publicKey,
      counter: p.counter,
      transports: Array.isArray(p.transports) ? p.transports.filter((t): t is string => typeof t === "string") : [],
      rpId: p.rpId,
      origin: p.origin,
      name: typeof p.name === "string" ? p.name : "Passkey",
      createdAt: p.createdAt,
      lastUsedAt: num(p.lastUsedAt) ? p.lastUsedAt : null,
      backedUp: p.backedUp === true,
    };
  });
  let totp: StoredTotp | null = null;
  if (raw.totp !== null && raw.totp !== undefined) {
    const t = raw.totp;
    if (!isRecord(t) || !str(t.secret) || !num(t.enabledAt)) throw bad("totp is incomplete");
    totp = { secret: t.secret, enabledAt: t.enabledAt, lastCounter: num(t.lastCounter) ? t.lastCounter : null };
  }
  let recovery: StoredRecovery | null = null;
  if (raw.recovery !== null && raw.recovery !== undefined) {
    const r = raw.recovery;
    if (!isRecord(r) || !str(r.salt) || !Array.isArray(r.hashes) || !r.hashes.every(str) || !num(r.createdAt))
      throw bad("recovery is incomplete");
    recovery = { salt: r.salt, hashes: [...r.hashes], createdAt: r.createdAt };
  }
  return { version: 1, userId: raw.userId, passkeys, totp, recovery };
}

export class AuthStore {
  /** Null for a store that only lives in memory (tests). */
  readonly file: string | null;
  data: AuthData;
  private chain: Promise<void> = Promise.resolve();

  private constructor(file: string | null, data: AuthData) {
    this.file = file;
    this.data = data;
  }

  static memory(data: AuthData = emptyAuthData()): AuthStore {
    return new AuthStore(null, data);
  }

  /** Reads `<dir>/auth.json`. Missing is fine; unreadable or damaged throws. Writes nothing. */
  static async open(dir: string): Promise<AuthStore> {
    const file = join(dir, AUTH_FILE);
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return new AuthStore(file, emptyAuthData());
      throw new Error(`${file} cannot be read: ${(e as Error).message}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error(`${file} is not valid JSON; fix it, or delete it to remove every passkey and TOTP`);
    }
    return new AuthStore(file, normalizeAuthData(parsed, file));
  }

  /** Saves the current data. Calls are serialized; each writes the newest data. */
  save(): Promise<void> {
    const file = this.file;
    if (!file) return Promise.resolve();
    const next = this.chain.then(async () => {
      await mkdir(join(file, ".."), { recursive: true, mode: 0o700 });
      await writeAtomic(file, `${JSON.stringify(this.data, null, 1)}\n`);
    });
    this.chain = next.catch(() => {});
    return next;
  }

  passkey(id: string): StoredPasskey | undefined {
    return this.data.passkeys.find((p) => p.id === id);
  }
}
