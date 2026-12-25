import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET_TIMEOUT_MS } from "./api.ts";

/** One request the browser sent, and what became of it. */
interface Call {
  method: string;
  id: string | undefined;
  aborted: boolean;
  answer: (body?: string) => void;
}
let calls: Call[];
let asked: string[][];
/** What the server says about an id: "running", "answered" or never arrived. */
let progress: (id: string) => string | undefined;
let serverThere: boolean;
/** The server echoes the header: it knows what the question means. */
let knows: boolean;
let api: typeof import("./api.ts");
let stuck: typeof import("./stuck.ts");

const reads = () => calls.filter((c) => c.method === "GET");
const settle = (p: Promise<unknown>) => p.then((v) => v, (e: unknown) => e);

beforeEach(async () => {
  vi.useFakeTimers();
  vi.resetModules();
  [api, stuck] = [await import("./api.ts"), await import("./stuck.ts")];
  calls = [];
  asked = [];
  progress = () => undefined;
  serverThere = true;
  knows = true;
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
    const gone = () => new DOMException("aborted", "AbortError");
    if (url.startsWith("/api/health")) {
      const ids = url.split("=")[1]!.split(",");
      asked.push(ids);
      expect(init.credentials).toBe("omit");
      if (!serverThere) return new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(gone())));
      return Promise.resolve(new Response(JSON.stringify({ ok: true, requests: Object.fromEntries(ids.map((id) => [id, progress(id)])) })));
    }
    return new Promise<Response>((resolve, reject) => {
      const headers = knows ? { [stuck.REQUEST_HEADER]: "1" } : undefined;
      const call: Call = {
        method: init.method!,
        id: (init.headers as Record<string, string>)[stuck.REQUEST_HEADER],
        aborted: false,
        answer: (body = "1") => resolve(new Response(body, { headers })),
      };
      calls.push(call);
      const abort = () => {
        call.aborted = true;
        reject(gone());
      };
      if (init.signal?.aborted) abort();
      init.signal?.addEventListener("abort", abort);
    });
  });
  // The first answer shows that the server knows the header.
  const first = api.app.get("alerts");
  calls[0]!.answer();
  await first;
  calls = [];
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("a read without an answer", () => {
  it("is sent again when the server never got it, and only then", async () => {
    const result = settle(api.app.get("alerts"));
    await vi.advanceTimersByTimeAsync(stuck.ASK_AFTER_MS - 1);
    expect(asked).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(asked).toEqual([[calls[0]!.id]]);
    expect(calls.map((c) => c.aborted)).toEqual([true, false]);
    expect(calls[1]!.id).not.toBe(calls[0]!.id);
    calls[1]!.answer("2");
    expect(await result).toBe(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("is left alone while the server works on it, and asked about less and less", async () => {
    progress = () => "running";
    const result = settle(api.app.get("alerts"));
    await vi.advanceTimersByTimeAsync(GET_TIMEOUT_MS - 1);
    expect(calls).toHaveLength(1);
    expect(asked).toHaveLength(3); // after 1.5, 4.5 and 10.5 s
    calls[0]!.answer("7");
    expect(await result).toBe(7);
  });

  it("is sent again when its answer got lost, but not at the first word of it", async () => {
    progress = () => "answered";
    void settle(api.app.get("alerts"));
    await vi.advanceTimersByTimeAsync(stuck.ASK_AFTER_MS);
    expect([calls.length, asked.length]).toEqual([1, 1]);
    await vi.advanceTimersByTimeAsync(stuck.ASK_AGAIN_MS);
    expect([calls.length, asked.length]).toEqual([2, 2]);
  });

  it("takes an answer that came between the two questions", async () => {
    progress = () => "answered";
    const result = settle(api.app.get("alerts"));
    await vi.advanceTimersByTimeAsync(stuck.ASK_AFTER_MS);
    calls[0]!.answer("3");
    expect(await result).toBe(3);
    await vi.advanceTimersByTimeAsync(GET_TIMEOUT_MS);
    expect([calls.length, asked.length]).toEqual([1, 1]);
  });

  it("fails as before, at the same moment, when nothing gets through", async () => {
    serverThere = false;
    const result = settle(api.app.get("alerts"));
    await vi.advanceTimersByTimeAsync(GET_TIMEOUT_MS);
    expect(await result).toMatchObject({ status: 0, timedOut: true, message: "The PocketPVE server did not answer in time" });
    expect(calls).toHaveLength(1);
    expect(asked.length).toBeLessThanOrEqual(3);
  });

  it("is sent again at most once for each connection, within one time limit", async () => {
    const result = settle(api.app.get("alerts"));
    await vi.advanceTimersByTimeAsync(GET_TIMEOUT_MS);
    expect(await result).toMatchObject({ status: 0, timedOut: true });
    expect(calls).toHaveLength(1 + stuck.CONNECTIONS);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toHaveLength(1 + stuck.CONNECTIONS);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("shares one question with the others, and waits its turn behind six", async () => {
    for (let i = 0; i < 8; i++) void settle(api.app.get(`alerts/${i}`));
    await vi.advanceTimersByTimeAsync(stuck.ASK_AFTER_MS);
    expect(asked.map((ids) => ids.length)).toEqual([8]);
    expect(calls.slice(0, 8).map((c) => c.aborted)).toEqual([true, true, true, true, true, true, false, false]);
  });

  it("ends for good when the caller gives up", async () => {
    const controller = new AbortController();
    const result = settle(api.app.get("alerts", controller.signal));
    await vi.advanceTimersByTimeAsync(stuck.ASK_AFTER_MS);
    controller.abort();
    expect(((await result) as Error).name).toBe("AbortError");
    await vi.advanceTimersByTimeAsync(60_000);
    expect([calls.length, asked.length]).toEqual([2, 1]);
  });

  it("is not sent again after a lock or sign-out", async () => {
    void settle(api.app.get("alerts"));
    stuck.neverResend();
    await vi.advanceTimersByTimeAsync(GET_TIMEOUT_MS);
    expect([calls.length, asked.length]).toEqual([1, 0]);
  });

  it("waits until the page can be seen: a read counts as use for the app lock", async () => {
    const page = Object.assign(new EventTarget(), { visibilityState: "hidden" });
    vi.stubGlobal("document", page);
    void settle(api.app.get("alerts"));
    await vi.advanceTimersByTimeAsync(10_000);
    expect([calls.length, asked.length]).toEqual([1, 0]);
    page.visibilityState = "visible";
    page.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);
    expect([calls.length, asked.length]).toEqual([2, 1]);
  });
});

describe("nothing extra is sent", () => {
  it.each(["POST", "PUT", "DELETE"])("for a %s, however long it takes", async (method) => {
    void settle(api.request(method, "/api/pve/nodes/n/qemu/1/status/stop"));
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect([calls.length, asked.length]).toEqual([1, 0]);
    expect(calls[0]!.id).toBeUndefined();
  });

  it("for a write beside a read that is sent again", async () => {
    void settle(api.app.post("alerts/check"));
    void settle(api.app.get("alerts"));
    await vi.advanceTimersByTimeAsync(GET_TIMEOUT_MS);
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
    expect(calls.find((c) => c.method === "POST")!.aborted).toBe(false);
    expect(reads().length).toBeGreaterThan(1);
  });

  it("while answers come promptly", async () => {
    for (let i = 0; i < 5; i++) {
      const p = api.app.get("alerts");
      await vi.advanceTimersByTimeAsync(1000);
      calls.at(-1)!.answer();
      await p;
    }
    expect([calls.length, asked.length]).toEqual([5, 0]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("to a server, or through a proxy, that does not know the header", async () => {
    vi.resetModules();
    [api, stuck] = [await import("./api.ts"), await import("./stuck.ts")];
    knows = false;
    const first = api.app.get("alerts");
    calls[0]!.answer();
    await first;
    void settle(api.app.get("alerts"));
    await vi.advanceTimersByTimeAsync(GET_TIMEOUT_MS);
    expect([calls.length, asked.length]).toEqual([2, 0]);
  });
});
