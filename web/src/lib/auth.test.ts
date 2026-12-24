import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "./api.ts";
import { loginError, logout, passkeyError, signOutOthers, takeOidcError, unlockError } from "./auth.ts";

afterEach(() => vi.unstubAllGlobals());

describe("takeOidcError", () => {
  it("answers a sentence for any code, also a name every object has", () => {
    for (const code of ["__proto__", "constructor", "toString", "nope"]) {
      vi.stubGlobal("window", { location: { href: `https://example.com/?oidc_error=${code}` }, history: { state: null, replaceState: () => {} } });
      expect(takeOidcError(), code).toMatch(/could not be verified/);
    }
  });
});

describe("too many wrong codes", () => {
  it("is said in the server's words on the sign-in and lock screens", () => {
    const message = "Too many wrong codes. Use a recovery code or a passkey, or try again later.";
    const refused = new ApiError(429, message);
    expect(loginError(refused, "code")).toBe(message);
    expect(unlockError(refused, "code")).toBe(message);
    expect(passkeyError(refused)).toBe(message);
  });
});

describe("logout", () => {
  const answer = (status: number) => vi.stubGlobal("fetch", async () => new Response("{}", { status }));

  it("counts as signed out only after a success or a 401", async () => {
    for (const status of [200, 401]) {
      answer(status);
      await expect(logout(), String(status)).resolves.toBeUndefined();
    }
    for (const status of [403, 500, 502, 503, 504]) {
      answer(status);
      await expect(logout(), String(status)).rejects.toMatchObject({ status });
    }
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("offline");
    });
    await expect(logout()).rejects.toMatchObject({ status: 0 });
  });
});

describe("sign out other devices", () => {
  it("names this browser's push endpoint, so that its notifications stay", async () => {
    const sent: unknown[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)));
      return new Response("{}", { status: 200 });
    });
    const getSubscription = async () => ({ endpoint: "https://push.example.lan/this" });
    vi.stubGlobal("navigator", { serviceWorker: { getRegistration: async () => ({ pushManager: { getSubscription } }) } });
    await signOutOthers("pw");
    vi.stubGlobal("navigator", {});
    await signOutOthers("pw");
    expect(sent).toEqual([{ password: "pw", endpoint: "https://push.example.lan/this" }, { password: "pw" }]);
  });
});
