import { describe, expect, it } from "vitest";
import { passkeyAddressRefusal, passwordLoginPolicy, relyingParty, requestRpId } from "./policy.ts";
import { emptyAuthData, type StoredPasskey } from "./store.ts";

const passkey = { id: "x", rpId: "a.test" } as StoredPasskey;
const totp = { secret: "JBSWY3DPEHPK3PXP", enabledAt: 1, lastCounter: null };

describe("passwordLoginPolicy", () => {
  it("lets the password alone in while nothing else is set up", () => {
    expect(passwordLoginPolicy(emptyAuthData(), false)).toBe("password");
    expect(passwordLoginPolicy(emptyAuthData(), true)).toBe("password");
  });

  it("asks for a code whenever TOTP is on", () => {
    expect(passwordLoginPolicy({ passkeys: [], totp }, false)).toBe("password+totp");
    expect(passwordLoginPolicy({ passkeys: [passkey], totp }, true)).toBe("password+totp");
  });

  it("keeps password-only sign-in next to passkeys unless AUTH_REQUIRE_2FA is set", () => {
    expect(passwordLoginPolicy({ passkeys: [passkey], totp: null }, false)).toBe("password");
    expect(passwordLoginPolicy({ passkeys: [passkey], totp: null }, true)).toBe("refused");
  });
});

describe("passkeyAddressRefusal", () => {
  const added = { origin: "https://pve.example.com" };
  const at = (origin: string) => ({ origin, rpId: "pve.example.com" });

  it("wants the address the passkey was added at, or a host:port the owner listed", () => {
    expect(passkeyAddressRefusal(added, at("https://pve.example.com"), [])).toBeNull();
    for (const allowed of [[], ["pve.example.com"], ["pve.example.com:443"]])
      expect(passkeyAddressRefusal(added, at("https://pve.example.com:8443"), allowed)).toMatch(/added at https:\/\/pve\.example\.com\. .* APP_ALLOWED_HOSTS on the server has to name pve\.example\.com:8443, next to every other address you use/);
    expect(passkeyAddressRefusal(added, at("https://pve.example.com:8443"), ["pve.example.com", "pve.example.com:8443"])).toBeNull();
    const old = { origin: "https://pve.example.com:8443" };
    expect(passkeyAddressRefusal(old, at("https://pve.example.com"), ["pve.example.com"])).toMatch(/pve\.example\.com:443/);
    expect(passkeyAddressRefusal(old, at("https://pve.example.com"), ["pve.example.com:443"])).toBeNull();
  });
});

describe("relyingParty", () => {
  const h = (origin: string | undefined, host: string, extra: Record<string, string> = {}) => ({ origin, host, ...extra });

  it("takes rpId and origin from the Origin header", () => {
    expect(relyingParty(h("https://pocket.example.dev", "pocket.example.dev"), [])).toEqual({ origin: "https://pocket.example.dev", rpId: "pocket.example.dev" });
    expect(relyingParty(h("https://pve-app.tail.ts.net:8443", "pve-app.tail.ts.net:8443"), [])).toEqual({ origin: "https://pve-app.tail.ts.net:8443", rpId: "pve-app.tail.ts.net" });
    expect(relyingParty(h("http://localhost:5194", "localhost:5194"), [])).toEqual({ origin: "http://localhost:5194", rpId: "localhost" });
  });

  it("believes X-Forwarded-Host like the CSRF check does", () => {
    expect(relyingParty(h("https://pocket.example.dev", "127.0.0.1:8600", { "x-forwarded-host": "pocket.example.dev" }), [])).toMatchObject({ rpId: "pocket.example.dev" });
  });

  it("checks APP_ALLOWED_HOSTS, with or without a port", () => {
    const allowed = ["pocket.example.dev", "pve-app.tail.ts.net"];
    expect(relyingParty(h("https://pve-app.tail.ts.net:8443", "pve-app.tail.ts.net:8443"), allowed)).toMatchObject({ rpId: "pve-app.tail.ts.net" });
    expect(relyingParty(h("https://evil.test", "evil.test"), allowed)).toMatch(/APP_ALLOWED_HOSTS/);
    expect(relyingParty(h("https://pve-app.tail.ts.net:8443", "pve-app.tail.ts.net:8443"), ["pve-app.tail.ts.net:443"])).toMatch(/APP_ALLOWED_HOSTS/);
  });

  it("refuses what cannot carry a passkey", () => {
    expect(relyingParty(h(undefined, "a.test"), [])).toMatch(/Origin/);
    expect(relyingParty(h("null", "a.test"), [])).toMatch(/not a URL/);
    expect(relyingParty(h("http://a.test", "a.test"), [])).toMatch(/HTTPS/);
    expect(relyingParty(h("https://192.168.1.5:8600", "192.168.1.5:8600"), [])).toMatch(/IP address/);
    expect(relyingParty(h("http://127.0.0.1:5194", "127.0.0.1:5194"), [])).toMatch(/IP address/);
    expect(relyingParty(h("https://a.test", "b.test"), [])).toMatch(/does not match/);
  });

  it("reads the page's host name for display", () => {
    expect(requestRpId({ host: "pve-app.tail.ts.net:8443" })).toBe("pve-app.tail.ts.net");
    expect(requestRpId({ host: "127.0.0.1:8600", "x-forwarded-host": "pocket.example.dev" })).toBe("pocket.example.dev");
    expect(requestRpId({})).toBeNull();
  });
});
