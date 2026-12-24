/**
 * WebAuthn challenges handed out by the options endpoints. Each is bound to its purpose and
 * relying party, works once and expires after `ttlMs`. A restart simply means the browser asks
 * for a new one.
 *
 * Sign-in is open to anyone, so its challenges are not stored: random bytes, an expiry and an
 * HMAC under a key made at start. A flood of them therefore cannot push out anybody's pending
 * one. Only a challenge that signed someone in is remembered, until it expires. Unlocking and
 * registering need a session, and their challenges are kept in memory.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export type ChallengeKind = "register" | "unlock";

export interface Challenge {
  kind: ChallengeKind;
  rpId: string;
  origin: string;
  expires: number;
  /** The session that asked, for unlock challenges. */
  owner?: string | undefined;
}

export const CHALLENGE_TTL_MS = 2 * 60_000;
/** Pending challenges one session may hold, so that it cannot push out another's. */
export const CHALLENGES_PER_OWNER = 3;

/** A sign-in challenge: random bytes, the expiry (epoch ms), the MAC. */
const NONCE = 32;
const BODY = NONCE + 8;
const LENGTH = BODY + 32;

export class ChallengeStore {
  /** One table per purpose, each capped on its own. */
  private buckets: Record<ChallengeKind, Map<string, Challenge>> = { unlock: new Map(), register: new Map() };
  /** Sign-in challenges already used, with their expiry. */
  private used = new Map<string, number>();
  private key = randomBytes(32);
  private ttlMs: number;
  private max: number;

  constructor(ttlMs = CHALLENGE_TTL_MS, max = 1000) {
    this.ttlMs = ttlMs;
    this.max = max;
  }

  private mac(body: Buffer, rpId: string, origin: string): Buffer {
    return createHmac("sha256", this.key).update(JSON.stringify(["login", rpId, origin])).update(body).digest();
  }

  /** A new sign-in challenge (the bytes to put in the options). */
  issueLogin(rpId: string, origin: string, now = Date.now()): Buffer<ArrayBuffer> {
    const body = Buffer.alloc(BODY);
    randomBytes(NONCE).copy(body);
    body.writeBigUInt64BE(BigInt(now + this.ttlMs), NONCE);
    return Buffer.concat([body, this.mac(body, rpId, origin)]);
  }

  /** Whether this is a live sign-in challenge of ours for this relying party, not used yet. */
  checkLogin(challenge: string, rpId: string, origin: string, now = Date.now()): boolean {
    const bytes = Buffer.from(challenge, "base64url");
    // One spelling only: the used ones are remembered by their text.
    if (bytes.length !== LENGTH || bytes.toString("base64url") !== challenge) return false;
    const body = bytes.subarray(0, BODY);
    if (!timingSafeEqual(bytes.subarray(BODY), this.mac(body, rpId, origin))) return false;
    return Number(body.readBigUInt64BE(NONCE)) > now && !this.used.has(challenge);
  }

  /**
   * Spends a sign-in challenge, once `checkLogin` passed and the passkey verified. False when
   * it was spent or ran out meanwhile. Only verified sign-ins get here, so no stranger can
   * fill the set.
   */
  useLogin(challenge: string, now = Date.now()): boolean {
    for (const [key, expires] of this.used) if (expires <= now) this.used.delete(key);
    const expires = Number(Buffer.from(challenge, "base64url").readBigUInt64BE(NONCE));
    if (expires <= now || this.used.has(challenge)) return false;
    this.used.set(challenge, expires);
    return true;
  }

  /**
   * Remembers a challenge. Past `CHALLENGES_PER_OWNER` of one owner, that owner's oldest goes;
   * past `max` of its kind the oldest of all go (a Map keeps insertion order).
   */
  add(challenge: string, kind: ChallengeKind, rpId: string, origin: string, now = Date.now(), owner?: string): void {
    const entries = this.buckets[kind];
    this.sweep(entries, now);
    if (owner !== undefined) {
      const own = [...entries].filter(([, e]) => e.owner === owner).map(([key]) => key);
      for (const key of own.slice(0, Math.max(0, own.length - CHALLENGES_PER_OWNER + 1))) entries.delete(key);
    }
    while (entries.size >= this.max) entries.delete(entries.keys().next().value!);
    entries.set(challenge, { kind, rpId, origin, expires: now + this.ttlMs, owner });
  }

  /**
   * Removes and returns the challenge when it exists, has not expired and was made for this
   * kind and relying party. It is removed in every case, so a wrong use burns it too.
   */
  take(challenge: string, kind: ChallengeKind, rpId: string, now = Date.now()): Challenge | null {
    let entry: Challenge | undefined;
    for (const entries of Object.values(this.buckets)) {
      const found = entries.get(challenge);
      if (!found) continue;
      entries.delete(challenge);
      entry ??= found;
    }
    if (!entry || entry.expires <= now || entry.kind !== kind || entry.rpId !== rpId) return null;
    return entry;
  }

  /** Drops every pending challenge of one kind. */
  clear(kind: ChallengeKind): void {
    this.buckets[kind].clear();
  }

  private sweep(entries: Map<string, Challenge>, now: number): void {
    for (const [key, entry] of entries) if (entry.expires <= now) entries.delete(key);
  }

  /** Challenges held, all kinds together. */
  get size(): number {
    let n = 0;
    for (const entries of Object.values(this.buckets)) n += entries.size;
    return n;
  }
}

/** The challenge a browser signed, read from `response.clientDataJSON` (base64url JSON). */
export function clientChallenge(response: unknown): string | null {
  const data = (response as { response?: { clientDataJSON?: unknown } } | null)?.response?.clientDataJSON;
  if (typeof data !== "string" || data.length > 4096) return null;
  try {
    const parsed = JSON.parse(Buffer.from(data, "base64url").toString("utf8")) as { challenge?: unknown };
    return typeof parsed.challenge === "string" ? parsed.challenge : null;
  } catch {
    return null;
  }
}
