/**
 * Agent API tokens (`<DATA_DIR>/agents.json`, mode 600, atomic writes like auth.json).
 *
 * A token is `ppa_` + 43 base64url characters (32 random bytes). It is shown once, when it is
 * made; the file keeps only HMAC-SHA256(pepper, token), where the pepper is a random key kept
 * in the same file. A token cannot be recovered from the file: a lost one is revoked and a new
 * one made.
 *
 * A damaged file stops the server, like auth.json: starting without it could not lose a
 * credential, but it would silently forget revocations. Missing means "no tokens".
 */
import { createHmac, randomBytes } from "node:crypto";
import { join } from "node:path";
import { jsonSaver, readIfThere } from "../alerts/store.ts";
import { parseIdentity, type OidcIdentity } from "../session.ts";
import { APPROVAL_KEYS, DEFAULT_APPROVAL, SCOPES, scopeAllows, type ApprovalKey, type Scope } from "./policy.ts";

export const AGENTS_FILE = "agents.json";
export const TOKEN_PREFIX = "ppa_";
const TOKEN_RE = /^ppa_[A-Za-z0-9_-]{43}$/;
export const MAX_TOKENS = 50;
export const DEFAULT_RATE_PER_MIN = 60;
export const DEFAULT_APPROVAL_TIMEOUT_MIN = 15;
/** How often last-used times reach the disk at most; the memory copy is always current. */
const TOUCH_SAVE_MS = 60_000;

export interface GuestLimit {
  /** Guest ids this token may act on. */
  vmids: number[];
  /** ...or any guest carrying one of these Proxmox tags. */
  tags: string[];
}

export interface AgentToken {
  /** The OIDC user who made it, when one did: it works only while the access rules allow them. */
  owner?: OidcIdentity;
  /** Public id, 12 base64url characters; names the token in URLs and the activity log. */
  id: string;
  name: string;
  /** base64url HMAC-SHA256(pepper, token). */
  hash: string;
  /** The first characters of the token (`ppa_Ab12`), so the owner can tell them apart. */
  prefix: string;
  scope: Scope;
  /** Host ids it may use; null = every host. */
  hosts: string[] | null;
  /** Guests it may use; null = every guest. */
  guests: GuestLimit | null;
  ratePerMin: number;
  /** Which kinds of action wait for the owner's approval. */
  approval: Record<ApprovalKey, boolean>;
  approvalTimeoutMin: number;
  createdAt: number;
  expiresAt: number | null;
  revokedAt: number | null;
  lastUsedAt: number | null;
  lastIp: string | null;
}

/** `blocked`: the OIDC user who made it may no longer sign in. */
export type TokenStatus = "active" | "expired" | "revoked" | "blocked";
/** What the owner's screens see: everything but the hash and who made it. */
export type PublicToken = Omit<AgentToken, "hash" | "owner"> & { status: TokenStatus };

export interface AgentsData {
  version: 1;
  /** HMAC key for token hashes, base64url. */
  pepper: string;
  tokens: AgentToken[];
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const numOrNull = (v: unknown): number | null => (num(v) ? v : null);

export const emptyAgentsData = (): AgentsData => ({ version: 1, pepper: randomBytes(32).toString("base64url"), tokens: [] });

export function approvalPolicy(raw: unknown): Record<ApprovalKey, boolean> {
  const out = { ...DEFAULT_APPROVAL };
  if (isRecord(raw)) for (const k of APPROVAL_KEYS) if (typeof raw[k] === "boolean") out[k] = raw[k];
  return out;
}

function normalizeToken(t: unknown, i: number, bad: (what: string) => Error): AgentToken {
  if (!isRecord(t) || typeof t.id !== "string" || typeof t.name !== "string" || typeof t.hash !== "string" || !num(t.createdAt))
    throw bad(`token ${i + 1} is incomplete`);
  if (!SCOPES.includes(t.scope as Scope)) throw bad(`token ${i + 1} has an unknown scope`);
  // A limit, an expiry or a revocation that cannot be read must not count as none.
  const wrong = (["hosts", "guests", "expiresAt", "revokedAt"] as const).find((k) => {
    const v = t[k];
    if (v === undefined || v === null) return false;
    return k === "hosts" ? !Array.isArray(v) : k === "guests" ? !isRecord(v) : !num(v);
  });
  if (wrong) throw bad(`token ${i + 1} has a damaged "${wrong}"`);
  const owner = t.owner === undefined ? undefined : parseIdentity(t.owner);
  if (owner === null) throw bad(`token ${i + 1} has a damaged "owner"`);
  const hosts = Array.isArray(t.hosts) ? t.hosts.filter((h): h is string => typeof h === "string") : null;
  let guests: GuestLimit | null = null;
  if (isRecord(t.guests)) {
    const g = t.guests;
    guests = {
      vmids: Array.isArray(g.vmids) ? g.vmids.filter((v): v is number => Number.isInteger(v)) : [],
      tags: Array.isArray(g.tags) ? g.tags.filter((v): v is string => typeof v === "string") : [],
    };
  }
  return {
    ...(owner ? { owner } : {}),
    id: t.id,
    name: t.name,
    hash: t.hash,
    prefix: typeof t.prefix === "string" ? t.prefix : TOKEN_PREFIX,
    scope: t.scope as Scope,
    hosts,
    guests,
    // Held to what parseSettings accepts (1..600 a minute), whatever a hand edit put in the file.
    ratePerMin: num(t.ratePerMin) ? Math.min(600, Math.max(1, Math.round(t.ratePerMin))) : DEFAULT_RATE_PER_MIN,
    approval: approvalPolicy(t.approval),
    approvalTimeoutMin: num(t.approvalTimeoutMin) ? t.approvalTimeoutMin : DEFAULT_APPROVAL_TIMEOUT_MIN,
    createdAt: t.createdAt,
    expiresAt: numOrNull(t.expiresAt),
    revokedAt: numOrNull(t.revokedAt),
    lastUsedAt: numOrNull(t.lastUsedAt),
    lastIp: typeof t.lastIp === "string" ? t.lastIp : null,
  };
}

export function normalizeAgentsData(raw: unknown, file: string): AgentsData {
  const bad = (what: string) => new Error(`${file}: ${what}; fix the file, or delete it to remove every agent token`);
  if (!isRecord(raw)) throw bad("not a JSON object");
  if (raw.version !== 1) throw bad("unknown version");
  if (typeof raw.pepper !== "string" || raw.pepper.length < 32) throw bad("pepper is missing");
  if (!Array.isArray(raw.tokens)) throw bad("tokens is not a list");
  // Ids are unique in a file the store wrote. A hand edit that repeats one keeps the first
  // token and drops the rest, so revoking that id cannot leave a twin live.
  const seen = new Set<string>();
  const tokens: AgentToken[] = [];
  raw.tokens.forEach((t, i) => {
    const token = normalizeToken(t, i, bad);
    if (seen.has(token.id)) {
      console.warn(`${file}: token ${i + 1} repeats the id ${token.id}; it is ignored`);
      return;
    }
    seen.add(token.id);
    tokens.push(token);
  });
  return { version: 1, pepper: raw.pepper, tokens };
}

/** What the token itself says; `AgentStore.status` also applies the access rules. */
export function tokenStatus(t: AgentToken, now = Date.now()): Exclude<TokenStatus, "blocked"> {
  if (t.revokedAt !== null) return "revoked";
  if (t.expiresAt !== null && t.expiresAt <= now) return "expired";
  return "active";
}

/** Everything about a token the owner can set (create and update take the same shape). */
export interface TokenSettings {
  name: string;
  scope: Scope;
  hosts: string[] | null;
  guests: GuestLimit | null;
  ratePerMin: number;
  approval: Record<ApprovalKey, boolean>;
  approvalTimeoutMin: number;
  expiresAt: number | null;
}

const NAME_RE = /^[^\x00-\x1f\x7f]{1,40}$/;
const TAG_RE = /^[A-Za-z0-9_.+-]{1,64}$/;

/**
 * Checks a create or update body against the current settings (`base`); unknown keys are
 * ignored. `hostIds` are the hosts the server knows.
 */
export function parseSettings(
  input: unknown,
  base: TokenSettings | null,
  hostIds: readonly string[],
  now = Date.now(),
): { settings: TokenSettings } | { errors: Record<string, string> } {
  const errors: Record<string, string> = {};
  const b = isRecord(input) ? input : {};
  const has = (k: string) => Object.hasOwn(b, k);

  let name = base?.name ?? "";
  if (has("name") || !base) {
    name = typeof b.name === "string" ? b.name.trim() : "";
    if (!NAME_RE.test(name)) errors.name = "A name of 1 to 40 characters";
  }
  let scope: Scope = base?.scope ?? "read";
  if (has("scope")) {
    if (SCOPES.includes(b.scope as Scope)) scope = b.scope as Scope;
    else errors.scope = `One of ${SCOPES.join(", ")}`;
  }
  let hosts = base?.hosts ?? null;
  if (has("hosts")) {
    if (b.hosts === null) hosts = null;
    else if (Array.isArray(b.hosts) && b.hosts.length > 0 && b.hosts.every((h) => typeof h === "string" && hostIds.includes(h)))
      hosts = [...new Set(b.hosts as string[])];
    else errors.hosts = "null (every host) or a non-empty list of known host ids";
  }
  let guests = base?.guests ?? null;
  if (has("guests")) {
    if (b.guests === null) guests = null;
    else if (isRecord(b.guests)) {
      const vmids = Array.isArray(b.guests.vmids) ? b.guests.vmids : [];
      const tags = Array.isArray(b.guests.tags) ? b.guests.tags : [];
      if (!vmids.every((v) => Number.isInteger(v) && (v as number) >= 100 && (v as number) <= 999_999_999) || vmids.length > 500)
        errors.guests = "Guest ids are whole numbers from 100";
      else if (!tags.every((t) => typeof t === "string" && TAG_RE.test(t)) || tags.length > 50) errors.guests = "Tags are letters, digits and _.+-";
      else if (vmids.length === 0 && tags.length === 0) errors.guests = "Name at least one guest id or tag, or allow every guest";
      else guests = { vmids: [...new Set(vmids as number[])], tags: [...new Set((tags as string[]).map((t) => t.toLowerCase()))] };
    } else errors.guests = "null (every guest) or { vmids, tags }";
  }
  let ratePerMin = base?.ratePerMin ?? DEFAULT_RATE_PER_MIN;
  if (has("ratePerMin")) {
    if (Number.isInteger(b.ratePerMin) && (b.ratePerMin as number) >= 1 && (b.ratePerMin as number) <= 600) ratePerMin = b.ratePerMin as number;
    else errors.ratePerMin = "1 to 600 requests a minute";
  }
  let approvalTimeoutMin = base?.approvalTimeoutMin ?? DEFAULT_APPROVAL_TIMEOUT_MIN;
  if (has("approvalTimeoutMin")) {
    if (Number.isInteger(b.approvalTimeoutMin) && (b.approvalTimeoutMin as number) >= 1 && (b.approvalTimeoutMin as number) <= 1440)
      approvalTimeoutMin = b.approvalTimeoutMin as number;
    else errors.approvalTimeoutMin = "1 to 1440 minutes";
  }
  let approval = base?.approval ?? { ...DEFAULT_APPROVAL };
  if (has("approval")) {
    if (isRecord(b.approval) && Object.entries(b.approval).every(([k, v]) => APPROVAL_KEYS.includes(k as ApprovalKey) && typeof v === "boolean"))
      approval = { ...approval, ...(b.approval as Partial<Record<ApprovalKey, boolean>>) };
    else errors.approval = `An object of booleans with keys ${APPROVAL_KEYS.join(", ")}`;
  }
  let expiresAt = base?.expiresAt ?? null;
  if (has("expiresAt")) {
    if (b.expiresAt === null) expiresAt = null;
    else if (num(b.expiresAt) && b.expiresAt > now && b.expiresAt < now + 5 * 366 * 86_400_000) expiresAt = Math.floor(b.expiresAt);
    else errors.expiresAt = "null (never) or a time in the future, in epoch milliseconds";
  }
  if (Object.keys(errors).length) return { errors };
  return { settings: { name, scope, hosts, guests, ratePerMin, approval, approvalTimeoutMin, expiresAt } };
}

/**
 * Whether `next` gives a token more than `prev` did: a wider scope, more hosts or guests, a
 * higher rate limit, a later (or no) expiry, or an action that no longer waits for approval.
 * Those need the owner verified again; narrowing a token never does.
 */
export function widens(prev: TokenSettings, next: TokenSettings): string[] {
  const out: string[] = [];
  if (!scopeAllows(prev.scope, next.scope)) out.push("scope");
  if (prev.hosts !== null && (next.hosts === null || next.hosts.some((h) => !prev.hosts!.includes(h)))) out.push("hosts");
  if (
    prev.guests !== null &&
    (next.guests === null || next.guests.vmids.some((v) => !prev.guests!.vmids.includes(v)) || next.guests.tags.some((t) => !prev.guests!.tags.includes(t)))
  )
    out.push("guests");
  if (next.ratePerMin > prev.ratePerMin) out.push("ratePerMin");
  if (prev.expiresAt !== null && (next.expiresAt === null || next.expiresAt > prev.expiresAt)) out.push("expiresAt");
  if (APPROVAL_KEYS.some((k) => prev.approval[k] && !next.approval[k])) out.push("approval");
  return out;
}

export class AgentStore {
  readonly file: string | null;
  data: AgentsData;
  private readonly write: () => Promise<void>;
  private byHash = new Map<string, AgentToken>();
  private touchTimer: NodeJS.Timeout | null = null;
  /** Whether the user who made a token may still sign in (set by createAgents from the OIDC rules). */
  ownerAllowed: (owner: OidcIdentity) => boolean = () => true;

  private constructor(file: string | null, data: AgentsData) {
    this.file = file;
    this.data = data;
    // A store without a file only lives in memory.
    this.write = file ? jsonSaver(file, () => this.data) : () => Promise.resolve();
    this.index();
  }

  static memory(data: AgentsData = emptyAgentsData()): AgentStore {
    return new AgentStore(null, data);
  }

  /** Reads `<dir>/agents.json`. Missing is fine; unreadable or damaged throws. Writes nothing. */
  static async open(dir: string): Promise<AgentStore> {
    const file = join(dir, AGENTS_FILE);
    const text = await readIfThere(file);
    if (text === null) return new AgentStore(file, emptyAgentsData());
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error(`${file} is not valid JSON; fix it, or delete it to remove every agent token`);
    }
    return new AgentStore(file, normalizeAgentsData(parsed, file));
  }

  private index(): void {
    this.byHash = new Map(this.data.tokens.map((t) => [t.hash, t]));
  }

  hashOf(token: string): string {
    return createHmac("sha256", Buffer.from(this.data.pepper, "base64url")).update(token).digest("base64url");
  }

  /** Saves the current data. Calls are serialized; each writes the newest data. */
  save(): Promise<void> {
    return this.write();
  }

  list(): AgentToken[] {
    return this.data.tokens;
  }

  get(id: string): AgentToken | undefined {
    return this.data.tokens.find((t) => t.id === id);
  }

  status(t: AgentToken, now = Date.now()): TokenStatus {
    const status = tokenStatus(t, now);
    return status === "active" && t.owner && !this.ownerAllowed(t.owner) ? "blocked" : status;
  }

  public(t: AgentToken, now = Date.now()): PublicToken {
    const { hash: _hash, owner: _owner, ...rest } = t;
    return { ...rest, status: this.status(t, now) };
  }

  private drop(id: string): void {
    this.data.tokens = this.data.tokens.filter((t) => t.id !== id);
    this.index();
  }

  /** Makes a token; the secret is in the answer and nowhere else. */
  async create(settings: TokenSettings, now = Date.now(), owner?: OidcIdentity): Promise<{ token: AgentToken; secret: string } | { error: string }> {
    if (this.data.tokens.length >= MAX_TOKENS) return { error: `At most ${MAX_TOKENS} tokens; delete a revoked one first` };
    const secret = `${TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
    const id = randomBytes(9).toString("base64url");
    const token: AgentToken = {
      ...(owner ? { owner } : {}),
      id,
      hash: this.hashOf(secret),
      prefix: secret.slice(0, 8),
      ...settings,
      createdAt: now,
      revokedAt: null,
      lastUsedAt: null,
      lastIp: null,
    };
    this.data.tokens.push(token);
    this.index();
    try {
      await this.save();
    } catch (e) {
      // Nobody ever got its secret.
      this.drop(id);
      throw e;
    }
    return { token, secret };
  }

  /** When it cannot be saved, a token that got more goes back to what it was; a narrowed one stays narrow. */
  async update(id: string, settings: TokenSettings): Promise<AgentToken | null> {
    const t = this.get(id);
    if (!t) return null;
    const before: AgentToken = { ...t };
    Object.assign(t, settings);
    try {
      await this.save();
    } catch (e) {
      // Only what is still as set here: another change may have come in meanwhile.
      if (widens(before, settings).length)
        for (const k of Object.keys(settings) as (keyof TokenSettings)[]) if (t[k] === settings[k]) Object.assign(t, { [k]: before[k] });
      throw e;
    }
    return t;
  }

  async revoke(id: string, now = Date.now()): Promise<AgentToken | null> {
    const t = this.get(id);
    if (!t) return null;
    if (t.revokedAt === null) t.revokedAt = now;
    await this.save();
    return t;
  }

  /** When it cannot be saved the token stays in the list, revoked, so that deleting it can be tried again. */
  async remove(id: string, now = Date.now()): Promise<boolean> {
    const t = this.get(id);
    if (!t) return false;
    this.drop(id);
    try {
      await this.save();
    } catch (e) {
      t.revokedAt ??= now;
      this.data.tokens.push(t);
      this.index();
      throw e;
    }
    return true;
  }

  /** The live token a presented secret belongs to; null when unknown, revoked, expired or blocked. */
  verify(secret: string, now = Date.now()): AgentToken | null {
    if (!TOKEN_RE.test(secret)) return null;
    // Looked up by the HMAC: without the pepper a caller cannot steer it, so timing tells nothing.
    const t = this.byHash.get(this.hashOf(secret));
    return t && this.status(t, now) === "active" ? t : null;
  }

  /** A live token by id (approved requests run as the token that asked, if it is still live). */
  live(id: string, now = Date.now()): AgentToken | null {
    const t = this.get(id);
    return t && this.status(t, now) === "active" ? t : null;
  }

  /** Notes a use; written to disk at most once a minute. */
  touch(t: AgentToken, ip: string, now = Date.now()): void {
    t.lastUsedAt = now;
    t.lastIp = ip.slice(0, 64);
    if (this.touchTimer || !this.file) return;
    this.touchTimer = setTimeout(() => {
      this.touchTimer = null;
      this.save().catch((e: Error) => console.warn(`agents: cannot save: ${e.message}`));
    }, TOUCH_SAVE_MS);
    this.touchTimer.unref();
  }

  /** Writes a pending last-used update now (shutdown). */
  async flush(): Promise<void> {
    if (!this.touchTimer) return;
    clearTimeout(this.touchTimer);
    this.touchTimer = null;
    await this.save();
  }
}
