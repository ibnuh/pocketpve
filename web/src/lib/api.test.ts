import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, app, decodePveChanges, hostScoped, pve } from "./api.ts";

/** What the server does: base64 of the UTF-8 bytes. */
const b64 = (text: string) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));

describe("decodePveChanges", () => {
  const diff = "--- /etc/network/interfaces\n+++ /etc/network/interfaces.new\n@@ -1,2 +1,2 @@\n-iface vmbr0 inet manual\n+iface vmbr0 inet static # Brücke ✓\n";

  it("decodes base64 of UTF-8, multi-byte characters included", () => {
    expect(decodePveChanges(new Headers({ "X-PVE-Changes": b64(diff) }))).toEqual({ diff, truncated: false });
  });
  it("reports a diff the server cut", () => {
    const h = new Headers({ "X-PVE-Changes": b64(diff), "X-PVE-Changes-Truncated": "1" });
    expect(decodePveChanges(h)?.truncated).toBe(true);
  });
  it("is undefined when nothing is pending or the header is broken", () => {
    expect(decodePveChanges(new Headers())).toBeUndefined();
    expect(decodePveChanges(new Headers({ "X-PVE-Changes": "" }))).toBeUndefined();
    expect(decodePveChanges(new Headers({ "X-PVE-Changes": b64("  \n") }))).toBeUndefined();
    expect(decodePveChanges(new Headers({ "X-PVE-Changes": "not base64!" }))).toBeUndefined();
    // Valid base64, invalid UTF-8.
    expect(decodePveChanges(new Headers({ "X-PVE-Changes": btoa("\xff\xfe") }))).toBeUndefined();
  });
});

describe("pve.getWithChanges", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("returns the body and the decoded header of the same response", async () => {
    const fetch = vi.fn(async () =>
      new Response(JSON.stringify([{ iface: "vmbr0" }]), { headers: { "X-PVE-Changes": b64("+auto vmbr1\n") } }),
    );
    vi.stubGlobal("fetch", fetch);
    const r = await pve.getWithChanges<{ iface: string }[]>("nodes/n/network");
    expect(r).toEqual({ data: [{ iface: "vmbr0" }], changes: { diff: "+auto vmbr1\n", truncated: false } });
    expect(fetch).toHaveBeenCalledWith("/api/pve/nodes/n/network", expect.objectContaining({ method: "GET" }));
  });
});

describe("hostScoped", () => {
  it("is true for the reads of the selected host", () => {
    for (const url of ["/api/pve/cluster/resources", "/api/host/sensors", "/api/forecast/storage", "/api/backups", "/api/backups?fresh=1", "/api/console/vnc"])
      expect(hostScoped(url), url).toBe(true);
  });
  it("is false for reads that are the same whichever host is selected", () => {
    for (const url of ["/api/auth/me", "/api/overview", "/api/hosts/h2/wake", "/api/activity", "/api/alerts", "/api/agents", "/api/security", "/api/backupsx", "/api/hostx"])
      expect(hostScoped(url), url).toBe(false);
  });
});

describe("ApiError.need", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("carries what the server wants first", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ message: "Verify it is you first", need: "verify" }), { status: 403 })));
    const err = await app.post("security/passkeys/x/delete").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).need).toBe("verify");
  });
});
