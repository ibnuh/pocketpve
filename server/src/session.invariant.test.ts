// Invariants of session cookies and the login limiter (docs/invariants.md).
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { Sessions } from "./auth/sessions.ts";
import { LOCK_MINUTES, LoginLimiter, SESSION_TTL_S, claimsOf, limiterKey, signClaims, verifySession, type AuthMethod, type SessionClaims } from "./session.ts";

const numRuns = Number(process.env.FC_RUNS) || 100;
const SECRET = "0123456789abcdef".repeat(3);
const NOW = 1_800_000_000;

const claimsArb: fc.Arbitrary<SessionClaims> = fc.record(
  {
    method: fc.constantFrom<AuthMethod>("password", "password+2fa", "passkey", "oidc"),
    sid: fc.stringMatching(/^[A-Za-z0-9_-]{1,32}$/),
    sub: fc.string({ minLength: 1, maxLength: 60 }),
    email: fc.string({ minLength: 1, maxLength: 60 }),
    lock: fc.constantFrom(...LOCK_MINUTES),
  },
  { requiredKeys: ["method", "sid"] },
);
/** What signSession keeps of a claim: control characters dropped, at most 200 code units. */
const cap = (v: string | undefined) => {
  const c = v?.replace(/[\x00-\x1f\x7f]/g, "").slice(0, 200);
  return c ? c : undefined;
};

describe("session cookie", () => {
  it("S1: verify(sign(claims)) gives back the claims (after the documented capping), and the times", () => {
    fc.assert(
      fc.property(claimsArb, fc.integer({ min: 0, max: SESSION_TTL_S - 1 }), (claims, age) => {
        const s = verifySession(SECRET, signClaims(SECRET, claims, NOW), NOW + age);
        expect(s).not.toBeNull();
        expect(s!.iat).toBe(NOW);
        expect(s!.exp).toBe(NOW + SESSION_TTL_S);
        const want: SessionClaims = { method: claims.method, sid: claims.sid };
        if (cap(claims.sub)) want.sub = cap(claims.sub);
        if (cap(claims.email)) want.email = cap(claims.email);
        if (claims.lock) want.lock = claims.lock;
        expect(claimsOf(s!)).toEqual(want);
      }),
      { numRuns },
    );
  });

  it("S2: claimsOf/signClaims is a fixed point: re-signing a verified session changes no claim", () => {
    fc.assert(
      fc.property(claimsArb, (claims) => {
        const a = verifySession(SECRET, signClaims(SECRET, claims, NOW), NOW)!;
        const b = verifySession(SECRET, signClaims(SECRET, claimsOf(a), NOW + 5), NOW + 5)!;
        expect(claimsOf(b)).toEqual(claimsOf(a));
      }),
      { numRuns },
    );
  });

  it("S3: a cookie is refused at and after its expiry, and with another secret", () => {
    fc.assert(
      fc.property(claimsArb, fc.nat(10 * SESSION_TTL_S), (claims, late) => {
        const token = signClaims(SECRET, claims, NOW);
        expect(verifySession(SECRET, token, NOW + SESSION_TTL_S + late)).toBeNull();
        expect(verifySession(`${SECRET}x`, token, NOW)).toBeNull();
      }),
      { numRuns },
    );
  });

  it("S4: changing any one character of the payload part is refused", () => {
    fc.assert(
      fc.property(claimsArb, fc.nat(), fc.constantFrom(..."ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_."), (claims, pos, ch) => {
        const token = signClaims(SECRET, claims, NOW);
        const dot = token.indexOf(".");
        const i = pos % dot;
        fc.pre(token[i] !== ch);
        const forged = token.slice(0, i) + ch + token.slice(i + 1);
        expect(verifySession(SECRET, forged, NOW)).toBeNull();
      }),
      { numRuns },
    );
  });

  // S5: Buffer.from(x, "base64url") ignores the unused low bits of the last character and any
  // character outside the alphabet, so the signature part has other spellings that verify.
  // Malleability only: the payload is still authenticated (S4), nothing is forged.
  // Shrunk input: append "!" to the cookie.
  it("S5: exactly one spelling of a signed cookie verifies (was a counterexample)", () => {
    const token = signClaims(SECRET, { method: "password", sid: "abc" }, NOW);
    expect(verifySession(SECRET, token, NOW)).not.toBeNull();
    expect(verifySession(SECRET, `${token}!`, NOW)).toBeNull();
  });
});

describe("limiterKey", () => {
  /** An IPv6 address as 8 groups, written out in one of the spellings RFC 4291 allows. */
  const v6 = fc.array(fc.oneof(fc.constant(0), fc.integer({ min: 0, max: 0xffff })), { minLength: 8, maxLength: 8 });
  const spell = (g: number[], pad: boolean, upper: boolean, compressAt: number | null) => {
    const hex = g.map((x) => {
      const h = x.toString(16);
      const s = pad ? h.padStart(4, "0") : h;
      return upper ? s.toUpperCase() : s;
    });
    if (compressAt === null) return hex.join(":");
    // Compress the run of zero groups that starts at compressAt (must be a zero group).
    let end = compressAt;
    while (end < 8 && g[end] === 0) end++;
    return `${hex.slice(0, compressAt).join(":")}::${hex.slice(end).join(":")}`;
  };
  it("S6: every spelling of one IPv6 address gets the same /64 key, and that key names the first 4 groups", () => {
    fc.assert(
      fc.property(v6, fc.boolean(), fc.boolean(), fc.nat(7), (g, pad, upper, at) => {
        const canonical = `${g.slice(0, 4).map((x) => x.toString(16)).join(":")}::/64`;
        expect(limiterKey(spell(g, false, false, null))).toBe(canonical);
        expect(limiterKey(spell(g, pad, upper, null))).toBe(canonical);
        if (g[at] === 0) expect(limiterKey(spell(g, pad, upper, at))).toBe(canonical);
      }),
      { numRuns },
    );
  });
  // S6c (fixed): the IPv4-mapped prefix used to be stripped by text (/^::ffff:/), so the
  // non-canonical spelling "::ffff:0:0:0:0:0:0" of 0:ffff:: lost its first two groups. Now only
  // a dotted-quad tail is treated as IPv4. Found by S6 (shrunk).
  it("S6c: '::ffff:0:0:0:0:0:0' and '0:ffff::' (one address) share a key", () => {
    expect(limiterKey("::ffff:0:0:0:0:0:0")).toBe(limiterKey("0:ffff::"));
  });
  it("S6b: an IPv4-mapped address is keyed like the IPv4 address", () => {
    fc.assert(
      fc.property(fc.ipV4(), (ip) => {
        expect(limiterKey(`::ffff:${ip}`)).toBe(limiterKey(ip));
        expect(limiterKey(`::FFFF:${ip}`)).toBe(ip);
      }),
      { numRuns },
    );
  });
});

describe("LoginLimiter", () => {
  type Op = { kind: "fail" | "check"; ip: number; dt: number };
  const ops = fc.array(fc.record({ kind: fc.constantFrom<"fail" | "check">("fail", "check"), ip: fc.nat(9), dt: fc.nat(120_000) }), { maxLength: 60 });
  it("S7: memory stays bounded (maxKeys + 1 shared bucket), retryAfter stays within [0, window]", () => {
    fc.assert(
      fc.property(ops, (list: Op[]) => {
        const lim = new LoginLimiter(3, 300_000, 4);
        let now = 1_000_000;
        for (const op of list) {
          now += op.dt;
          const ip = `10.0.0.${op.ip}`;
          if (op.kind === "fail") lim.fail(ip, now);
          else {
            const r = lim.retryAfter(ip, now);
            expect(r).toBeGreaterThanOrEqual(0);
            expect(r).toBeLessThanOrEqual(300);
          }
          expect(lim.size).toBeLessThanOrEqual(4 + 1);
        }
      }),
      { numRuns },
    );
  });

  it("S7b: while the table has room, a client with max failures in the window is blocked", () => {
    fc.assert(
      fc.property(ops, (list: Op[]) => {
        const max = 3;
        const windowMs = 300_000;
        // Precondition: 10 client addresses, room for 16 (the overflow bucket is never used; see S7c).
        const lim = new LoginLimiter(max, windowMs, 16);
        let now = 1_000_000;
        const log = new Map<string, number[]>();
        for (const op of list) {
          now += op.dt;
          const ip = `10.0.0.${op.ip}`;
          if (op.kind === "fail") {
            lim.fail(ip, now);
            log.set(ip, [...(log.get(ip) ?? []), now]);
          } else {
            const recent = (log.get(ip) ?? []).filter((t) => now - t < windowMs);
            expect(lim.retryAfter(ip, now) > 0).toBe(recent.length >= max);
          }
        }
      }),
      { numRuns },
    );
  });

  // S7c (fixed): failures counted in the shared overflow bucket (table full) used to be
  // forgotten for that client once the table drained (it was keyed by its own, empty entry
  // again). A client with no failures of its own is now held to the overflow bucket. Shrunk:
  // maxKeys 4, four clients fail at 0 s, X fails 3 times at 200 s, X is not blocked at 301 s.
  it("S7c: failures counted while the table was full still block the client afterwards", () => {
    const lim = new LoginLimiter(3, 300_000, 4);
    for (const ip of ["10.0.0.1", "10.0.0.2", "10.0.0.3", "10.0.0.4"]) lim.fail(ip, 0);
    for (let i = 0; i < 3; i++) lim.fail("10.9.9.9", 200_000);
    expect(lim.retryAfter("10.9.9.9", 301_000)).toBeGreaterThan(0);
    // Partly in overflow, partly on its own entry once there is room: still counted together.
    const mixed = new LoginLimiter(3, 300_000, 4);
    for (const ip of ["10.0.0.1", "10.0.0.2", "10.0.0.3", "10.0.0.4"]) mixed.fail(ip, 0);
    for (let i = 0; i < 2; i++) mixed.fail("10.9.9.9", 200_000);
    mixed.fail("10.9.9.9", 301_000);
    expect(mixed.retryAfter("10.9.9.9", 301_001)).toBeGreaterThan(0);
    // A client whose entry predates the flood is held to its own failures only.
    const known = new LoginLimiter(3, 300_000, 2);
    known.fail("10.0.0.1", 0);
    known.fail("10.0.0.2", 0);
    for (let i = 0; i < 3; i++) known.fail("10.9.9.9", 1000);
    expect(known.retryAfter("10.9.9.9", 1001)).toBeGreaterThan(0);
    expect(known.retryAfter("10.0.0.1", 1001)).toBe(0);
  });
});

describe("ending sessions", () => {
  it("never lets a cookie issued before \"sign out other devices\" back in, and lets every later one", () => {
    const step = fc.record({ op: fc.constantFrom("signin" as const, "out" as const, "others" as const), pick: fc.nat(20), wait: fc.integer({ min: 0, max: 100 }) });
    fc.assert(
      fc.property(fc.array(step, { maxLength: 30 }), (steps) => {
        const sessions = Sessions.memory(SECRET);
        let now = NOW;
        const made: { sid: string; token: string; dead: boolean }[] = [];
        for (const { op, pick, wait } of steps) {
          now += wait;
          const one = made[pick % Math.max(1, made.length)];
          if (op === "signin") {
            const sid = `s${made.length}`;
            made.push({ sid, token: sessions.sign({ method: "password", sid }, now), dead: false });
          } else if (op === "out" && one) {
            void sessions.revoke(one.sid, now);
            one.dead = true;
          } else if (op === "others") {
            void sessions.endOthers("none", now);
            for (const c of made) c.dead = true;
          }
          for (const c of made) expect(sessions.verify(c.token, now) === null).toBe(c.dead);
        }
      }),
    );
  });
});
