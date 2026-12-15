/**
 * WebAuthn challenges handed out by the options endpoints. Each is bound to its purpose and
 * relying party, works once and expires after `ttlMs`. Kept in memory only: a restart simply
 * means the browser asks for a new one.
 */
export type ChallengeKind = "register" | "login" | "unlock";

export interface Challenge {
  kind: ChallengeKind;
  rpId: string;
  origin: string;
  expires: number;
}

export const CHALLENGE_TTL_MS = 2 * 60_000;

export class ChallengeStore {
  /**
   * One table per purpose, each capped on its own: the login options endpoint is open to
   * anyone, and a flood of login challenges must never push out a signed-in user's unlock or
   * registration challenge.
   */
  private buckets: Record<ChallengeKind, Map<string, Challenge>> = { login: new Map(), unlock: new Map(), register: new Map() };
  private ttlMs: number;
  private max: number;

  constructor(ttlMs = CHALLENGE_TTL_MS, max = 1000) {
    this.ttlMs = ttlMs;
    this.max = max;
  }

  /** Remembers a challenge. Past `max` of its kind the oldest go first (a Map keeps insertion order). */
  add(challenge: string, kind: ChallengeKind, rpId: string, origin: string, now = Date.now()): void {
    const entries = this.buckets[kind];
    this.sweep(entries, now);
    while (entries.size >= this.max) entries.delete(entries.keys().next().value!);
    entries.set(challenge, { kind, rpId, origin, expires: now + this.ttlMs });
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
