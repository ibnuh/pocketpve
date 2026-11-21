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

  it("carries the sign-in method, and reads cookies from before it existed as password", () => {
    expect(verifySession(secret, signSession(secret, now, "passkey"), now)?.method).toBe("passkey");
    const legacy = Buffer.from(JSON.stringify({ iat: now, exp: now + SESSION_TTL_S })).toString("base64url");
    const mac = createHmac("sha256", secret).update(legacy).digest("base64url");
    expect(verifySession(secret, `${legacy}.${mac}`, now)?.method).toBe("password");
    const odd = Buffer.from(JSON.stringify({ iat: now, exp: now + SESSION_TTL_S, m: "magic" })).toString("base64url");
    expect(verifySession(secret, `${odd}.${createHmac("sha256", secret).update(odd).digest("base64url")}`, now)).toBeNull();
  });

  it("expires after 30 days", () => {
    const token = signSession(secret, now);
    expect(verifySession(secret, token, now + SESSION_TTL_S - 1)).not.toBeNull();
    expect(verifySession(secret, token, now + SESSION_TTL_S)).toBeNull();
  });

  it("rejects another secret", () => {
    expect(verifySession("x".repeat(40), signSession(secret, now), now)).toBeNull();
  });

  it("rejects a tampered payload or signature", () => {
    const token = signSession(secret, now);
    const [payload, sig] = token.split(".") as [string, string];
    const forged = Buffer.from(JSON.stringify({ iat: now, exp: now + 10 * SESSION_TTL_S })).toString("base64url");
    expect(verifySession(secret, `${forged}.${sig}`, now)).toBeNull();
    expect(verifySession(secret, `${payload}.${sig.slice(0, -2)}AA`, now)).toBeNull();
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
