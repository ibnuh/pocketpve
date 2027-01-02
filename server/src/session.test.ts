import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { LoginLimiter, SESSION_TTL_S, limiterKey, readCookie, safeEqual, sessionCookie, signSession, verifySession } from "./session.ts";

const secret = "s".repeat(40);
const now = 1_800_000_000;

describe("session tokens", () => {
  it("verifies what it signed", () => {
    const token = signSession(secret, now);
    expect(verifySession(secret, token, now + 10)).toEqual({ iat: now, exp: now + SESSION_TTL_S, method: "password", sid: expect.stringMatching(/^[A-Za-z0-9_-]{12}$/) });
    expect(verifySession(secret, signSession(secret, now, "passkey", "abc"), now)?.sid).toBe("abc");
  });

  it("carries the sign-in method", () => {
    expect(verifySession(secret, signSession(secret, now, "passkey"), now)?.method).toBe("passkey");
  });

  it("refuses a rightly signed cookie without a method and a session id as signSession writes them", () => {
    const signed = (claims: object) => {
      const payload = Buffer.from(JSON.stringify({ iat: now, exp: now + SESSION_TTL_S, ...claims })).toString("base64url");
      return `${payload}.${createHmac("sha256", secret).update(payload).digest("base64url")}`;
    };
    expect(verifySession(secret, signed({ m: "password", sid: "abc" }), now)).not.toBeNull();
    const odd = [{}, { sid: "abc" }, { m: null, sid: "abc" }, { m: "magic", sid: "abc" }, { m: ["password"], sid: "abc" }, { m: "password" }, ...[null, "", 7, ["abc"], "a b", "a".repeat(33)].map((sid) => ({ m: "password", sid }))];
    for (const claims of odd) expect(verifySession(secret, signed(claims), now), JSON.stringify(claims)).toBeNull();
  });

  it("rejects a tampered payload or signature", () => {
    const token = signSession(secret, now);
    const [payload, sig] = token.split(".") as [string, string];
    const forged = Buffer.from(JSON.stringify({ iat: now, exp: now + 10 * SESSION_TTL_S })).toString("base64url");
    expect(verifySession(secret, `${forged}.${sig}`, now)).toBeNull();
    // One signature in a thousand ends in "AA" already, and `now` changes from run to run.
    expect(verifySession(secret, `${payload}.${sig.slice(0, -2)}${sig.endsWith("AA") ? "BB" : "AA"}`, now)).toBeNull();
    expect(verifySession(secret, `${payload}.`, now)).toBeNull();
    expect(verifySession(secret, payload, now)).toBeNull();
    expect(verifySession(secret, `${token}.x`, now)).toBeNull();
  });

  it("rejects garbage and tokens from the future", () => {
    expect(verifySession(secret, undefined, now)).toBeNull();
    expect(verifySession(secret, "", now)).toBeNull();
    expect(verifySession(secret, "a.b", now)).toBeNull();
    expect(verifySession(secret, signSession(secret, now + 3600), now)).toBeNull();
  });
});

describe("helpers", () => {
  it("compares strings", () => {
    expect(safeEqual("hunter2", "hunter2")).toBe(true);
    expect(safeEqual("hunter2", "hunter3")).toBe(false);
    expect(safeEqual("hunter2", "hunter22")).toBe(false);
    expect(safeEqual("", "x")).toBe(false);
  });

  it("reads one cookie out of the header", () => {
    expect(readCookie("a=1; pp_session=abc.def; b=2", "pp_session")).toBe("abc.def");
    expect(readCookie("xpp_session=no", "pp_session")).toBeUndefined();
    expect(readCookie(undefined, "pp_session")).toBeUndefined();
  });

  it("builds the cookie", () => {
    expect(sessionCookie("v", false)).toBe(`pp_session=v; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_TTL_S}`);
    expect(sessionCookie("v", true)).toMatch(/; Secure$/);
    expect(sessionCookie("", false, 0)).toContain("Max-Age=0");
  });
});

describe("LoginLimiter", () => {
  it("gives a client its own entry again as soon as one in a full table runs out", () => {
    const limiter = new LoginLimiter(2, 1000, 2);
    limiter.fail("192.0.2.1", 0);
    const at = limiter.fail("192.0.2.2", 500);
    const shared = (now: number) => limiter.retryAfter("192.0.2.9", now) > 0;
    limiter.fail("192.0.2.3", 600);
    limiter.fail("192.0.2.4", 700);
    expect(shared(999)).toBe(true);
    // The first entry is gone: 192.0.2.5 gets it, and one failure does not block it.
    limiter.fail("192.0.2.5", 1700);
    expect(limiter.retryAfter("192.0.2.5", 1700)).toBe(0);
    limiter.forgive("192.0.2.2", at);
    expect(limiter.size).toBeLessThanOrEqual(3);
  });

  it("blocks after 5 failures within 5 minutes, per client", () => {
    const limiter = new LoginLimiter();
    const t = 1_000_000;
    for (let i = 0; i < 4; i++) limiter.fail("a", t + i);
    expect(limiter.retryAfter("a", t + 10)).toBe(0);
    limiter.fail("a", t + 4);
    expect(limiter.retryAfter("a", t + 10)).toBeGreaterThan(0);
    expect(limiter.retryAfter("b", t + 10)).toBe(0);
    expect(limiter.retryAfter("a", t + 5 * 60_000 + 1)).toBe(0);
  });

  it("counts IPv6 clients per /64 and IPv4-mapped addresses as IPv4", () => {
    expect(limiterKey("2001:db8:1:2:aaaa::1")).toBe("2001:db8:1:2::/64");
    expect(limiterKey("2001:DB8:1:2:ffff:ffff:ffff:ffff")).toBe("2001:db8:1:2::/64");
    expect(limiterKey("2001:db8::5")).toBe("2001:db8:0:0::/64");
    expect(limiterKey("::ffff:192.0.2.1")).toBe("192.0.2.1");
    const limiter = new LoginLimiter();
    for (let i = 0; i < 5; i++) limiter.fail(`2001:db8:1:2::${i + 1}`, 1000);
    expect(limiter.retryAfter("2001:db8:1:2:dead::beef", 1001)).toBeGreaterThan(0);
  });

  it("puts new clients in one shared bucket once the table is full", () => {
    const limiter = new LoginLimiter(5, 60_000, 3);
    for (const ip of ["a", "b", "c"]) limiter.fail(ip, 1000);
    for (let i = 0; i < 5; i++) limiter.fail(`flood-${i}`, 1000);
    expect(limiter.size).toBe(4);
    expect(limiter.retryAfter("another-new-one", 1001)).toBeGreaterThan(0);
    expect(limiter.retryAfter("a", 1001)).toBe(0);
    // Expired entries make room again.
    expect(limiter.retryAfter("fresh", 1000 + 60_001)).toBe(0);
  });
});
