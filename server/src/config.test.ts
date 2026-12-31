import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.ts";
import { isTrustedProxy } from "./http.ts";
import { TEST_ENV } from "./test-support.ts";

const load = (extra: Record<string, string>) => loadConfig({ ...TEST_ENV, ...extra });

describe("switches", () => {
  it("read on and off in any case", () => {
    for (const on of ["1", "true", "YES", " on "]) expect(load({ READ_ONLY: on }).readOnly).toBe(true);
    for (const off of ["0", "False", "no", "off", "", " "]) expect(load({ READ_ONLY: off }).readOnly).toBe(false);
    expect(load({ ACTIVITY_LOG: "1" }).activityLog).toBe(true);
  });

  it("stop the start on any other value instead of leaving a guard off", () => {
    // `docker run --env-file` keeps quotes and comments.
    for (const value of ['"1"', "'true'", "1 # no changes", "enabled"])
      for (const name of ["READ_ONLY", "AUTH_REQUIRE_2FA", "OIDC_ONLY", "ALLOW_ACCESS_WRITES", "PVE_INSECURE", "ACTIVITY_LOG"])
        expect(() => load({ [name]: value })).toThrow(`${name} must be 1 (on) or 0 (off)`);
  });
});

describe("TRUSTED_PROXIES", () => {
  it("matches the peer however the address is written", () => {
    const { trustedProxies } = load({ TRUSTED_PROXIES: "2001:DB8:0:0::1, ::ffff:192.0.2.5, fe80::1%eth0" });
    for (const peer of ["2001:db8::1", "192.0.2.5", "::ffff:192.0.2.5", "fe80::1%eth0"]) expect([peer, isTrustedProxy(peer, trustedProxies)]).toEqual([peer, true]);
    expect(isTrustedProxy("2001:db8::2", trustedProxies)).toBe(false);
    expect(() => load({ TRUSTED_PROXIES: "192.0.2.0/24" })).toThrow(/not an IP address/);
  });
});
