import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, GET_TIMEOUT_MS, app, decodePveChanges, hostScoped, pve, request, setLockedHandler, setUnauthorizedHandler } from "./api.ts";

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

/** A fetch that answers only as far as `send` says, and fails on abort as the real one does. */
function stalledFetch(send: "nothing" | "headers") {
  return vi.fn((_url: string, init?: RequestInit) => {
    const aborted = () => new DOMException("aborted", "AbortError");
    if (init?.signal?.aborted) return Promise.reject(aborted());
    if (send === "nothing")
      return new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(aborted())));
    const body = new ReadableStream({
      start: (c) => init?.signal?.addEventListener("abort", () => c.error(aborted())),
    });
    return Promise.resolve(new Response(body));
  });
}

describe("GET time limit", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  const settle = (p: Promise<unknown>) => p.then(() => "resolved", (e: unknown) => e);

  it.each(["nothing", "headers"] as const)("turns a stall after %s into ApiError 0", async (send) => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", stalledFetch(send));
    const result = settle(app.get("alerts"));
    await vi.advanceTimersByTimeAsync(GET_TIMEOUT_MS);
    const err = (await result) as ApiError;
    expect(err).toBeInstanceOf(ApiError);
    expect([err.status, err.timedOut, err.message]).toEqual([0, true, "The PocketPVE server did not answer in time"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ["backups?days=2", 120_000],
    ["backup-tests/plan?node=n&volid=v", 120_000],
    ["forecast/storage", 60_000],
    // The server itself waits up to 210 s for a check, then 60 s for the read.
    ["host/updates/101", 300_000],
  ])("gives the slow read %s longer", async (path, ms) => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", stalledFetch("nothing"));
    let state = "waiting";
    void settle(app.get(path)).then(() => (state = "done"));
    await vi.advanceTimersByTimeAsync(ms - 1);
    expect(state).toBe("waiting");
    await vi.advanceTimersByTimeAsync(1);
    expect(state).toBe("done");
  });

  it("takes an override", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", stalledFetch("nothing"));
    const short = settle(app.get("alerts", undefined, { timeoutMs: 1000 }));
    await vi.advanceTimersByTimeAsync(1000);
    expect(await short).toBeInstanceOf(ApiError);
  });

  it("leaves a caller's abort an AbortError", async () => {
    vi.stubGlobal("fetch", stalledFetch("headers"));
    const controller = new AbortController();
    const result = settle(app.get("alerts", controller.signal));
    controller.abort();
    expect((await result as Error).name).toBe("AbortError");
    expect((await settle(app.get("alerts", controller.signal)) as Error).name).toBe("AbortError");
  });

  it.each(["POST", "PUT", "DELETE"])("never limits a %s", async (method) => {
    vi.useFakeTimers();
    const fetch = stalledFetch("nothing");
    vi.stubGlobal("fetch", fetch);
    void request(method, "/api/pve/nodes/n/qemu/1/status/stop", { timeoutMs: 1 });
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(fetch.mock.calls[0]![1]!.signal).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("noAuthRedirect", () => {
  const unauthorized = vi.fn();
  const locked = vi.fn();
  afterEach(() => {
    setUnauthorizedHandler(() => {});
    setLockedHandler(() => {});
    vi.unstubAllGlobals();
  });

  it.each([401, 423])("keeps a %i from signing out or locking", async (status) => {
    setUnauthorizedHandler(unauthorized);
    setLockedHandler(locked);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status })));
    await expect(app.get("overview", undefined, { noAuthRedirect: true })).rejects.toMatchObject({ status });
    expect(unauthorized).not.toHaveBeenCalled();
    expect(locked).not.toHaveBeenCalled();
  });
});
