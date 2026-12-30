import { describe, expect, it } from "vitest";
import { ipTags } from "./guests.ts";

describe("ipTags", () => {
  it("puts the local address before a VPN's, and leaves other tags out", () => {
    expect(ipTags("100.64.0.7;10.20.0.98;docker;192.168.7.25;203.0.113.4;tailscale")).toEqual(["192.168.7.25", "10.20.0.98", "203.0.113.4", "100.64.0.7"]);
    expect(ipTags("2001:db8::5;172.20.0.3")).toEqual(["172.20.0.3", "2001:db8::5"]);
    expect(ipTags(undefined)).toEqual([]);
  });
});
