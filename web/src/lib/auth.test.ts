import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "./api.ts";
import { loginError, logout, onPageRestored, passkeyError, signOutOthers, takeOidcError, totpOffMessage, unlockError, noPasswordHint } from "./auth.ts";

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

describe("onPageRestored", () => {
  it("runs for a page from the back/forward cache only, until undone", () => {
    const target = new EventTarget();
    const fn = vi.fn();
    const off = onPageRestored(fn, target);
    const show = (persisted: boolean) => target.dispatchEvent(Object.assign(new Event("pageshow"), { persisted }));
    show(false);
    expect(fn).not.toHaveBeenCalled();
    show(true);
    off();
    show(true);
    expect(fn).toHaveBeenCalledTimes(1);
  });
});

describe("turning the codes off", () => {
  const key = { id: "k", name: "Phone", createdAt: 1, lastUsedAt: null, rpId: "pve.example.lan", origin: "https://pve.example.lan", backedUp: true };
  const state = { require2fa: true, passkeys: [key], rpId: "pve.example.lan", oidc: null };
  it("says when the password stops signing in (AUTH_REQUIRE_2FA with a passkey)", () => {
    expect(totpOffMessage(state)).toMatch(/password stops signing in/);
    expect(totpOffMessage(state)).not.toMatch(/add one here/);
    expect(totpOffMessage({ ...state, rpId: "other.example.lan" })).toMatch(/add one here/);
  });
  it("otherwise says that the password alone signs in again", () => {
    for (const s of [{ ...state, require2fa: false }, { ...state, passkeys: [] }]) expect(totpOffMessage(s)).toMatch(/no longer ask for a code/);
  });
});

describe("noPasswordHint", () => {
  const none = { password: false, passkey: false, oidc: null };

  it("says where to go when nothing on this screen can let one in", () => {
    expect(noPasswordHint("sign-in", none)).toBe("Passkeys need HTTPS and a host name. Open PocketPVE at the address your passkey was added at.");
    expect(noPasswordHint("unlock", none)).toBe("Nothing can unlock it at this address. Open PocketPVE at the address you signed in at, or the one your passkey was added at.");
  });

  it("points away from a passkey button that may hold none, at sign-in", () => {
    expect(noPasswordHint("sign-in", { ...none, passkey: true })).toBe("Only a passkey signs in here. If yours was added at another address, open PocketPVE there.");
  });

  it("says nothing where there is another way, or how to unlock is not known yet", () => {
    expect(noPasswordHint("sign-in", { ...none, password: true })).toBeNull();
    expect(noPasswordHint("sign-in", { ...none, oidc: { name: "Example" } })).toBeNull();
    expect(noPasswordHint("unlock", { ...none, passkey: true })).toBeNull();
    expect(noPasswordHint("unlock", { ...none, unknown: true })).toBeNull();
  });
});
