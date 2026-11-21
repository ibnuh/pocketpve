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
  private entries = new Map<string, Challenge>();
  private ttlMs: number;
  private max: number;

  constructor(ttlMs = CHALLENGE_TTL_MS, max = 1000) {
    this.ttlMs = ttlMs;
    this.max = max;
  }

  /**
   * Remembers a challenge. The login options endpoint is open to anyone, so the table is
   * capped: past `max` the oldest entries go first (a Map keeps insertion order).
   */
  add(challenge: string, kind: ChallengeKind, rpId: string, origin: string, now = Date.now()): void {
    this.sweep(now);
    while (this.entries.size >= this.max) this.entries.delete(this.entries.keys().next().value!);
    this.entries.set(challenge, { kind, rpId, origin, expires: now + this.ttlMs });
  }

  /**
   * Removes and returns the challenge when it exists, has not expired and was made for this
   * kind and relying party. It is removed in every case, so a wrong use burns it too.
   */
  take(challenge: string, kind: ChallengeKind, rpId: string, now = Date.now()): Challenge | null {
    const entry = this.entries.get(challenge);
    if (!entry) return null;
    this.entries.delete(challenge);
    if (entry.expires <= now || entry.kind !== kind || entry.rpId !== rpId) return null;
    return entry;
  }

  private sweep(now: number): void {
    for (const [key, entry] of this.entries) if (entry.expires <= now) this.entries.delete(key);
  }

  get size(): number {
    return this.entries.size;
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
