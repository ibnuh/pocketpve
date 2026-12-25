/** The service worker's navigation handling (web/public/sw.js), run against a fake scope. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import source from "../../public/sw.js?raw";

const page = (name: string) => `<script type="module" src="/assets/${name}.js"></script>`;

/** A same-origin network response ("basic", which a constructed one is not). */
function answer(body: string | ReadableStream, type = "text/html", status = 200): Response {
  const res = new Response(body, { status, headers: { "content-type": type } });
  Object.defineProperty(res, "type", { value: "basic" });
  return res;
}

let stored: Map<string, string>;
let network: (url: string) => Promise<Response>;
type Listener = (event: unknown) => void;
let listeners: Record<string, Listener>;
let full: boolean;

beforeEach(() => {
  vi.useFakeTimers();
  stored = new Map();
  listeners = {};
  full = false;
  const cache = {
    match: async (key: string) => (stored.has(key) ? new Response(stored.get(key)) : undefined),
    put: async (key: string, res: Response) => {
      if (full) throw new DOMException("full", "QuotaExceededError");
      stored.set(key, await res.text());
    },
    keys: async () => [],
  };
  const self = {
    location: { href: "https://app.test/sw.js", origin: "https://app.test" },
    addEventListener: (type: string, fn: Listener) => (listeners[type] = fn),
  };
  new Function("self", "caches", "fetch", source)(self, { open: async () => cache }, (r: string | { url: string }) =>
    network(typeof r === "string" ? r : "/"),
  );
});
afterEach(() => vi.useRealTimers());

function navigate() {
  let response!: Promise<Response>;
  const waits: Promise<unknown>[] = [];
  listeners.fetch!({
    request: { method: "GET", mode: "navigate", cache: "default", url: "https://app.test/" },
    respondWith: (p: Promise<Response>) => (response = p),
    waitUntil: (p: Promise<unknown>) => waits.push(p),
  });
  let body: string | undefined;
  void response.then(async (r) => (body = r.type === "error" ? "error" : await r.text()));
  return { body: () => body, finished: () => Promise.all(waits) };
}
const after = <T>(ms: number, value: () => T) => new Promise<T>((r) => setTimeout(() => r(value()), ms));

describe("service worker navigation", () => {
  it("lets a fast network win and stores its page", async () => {
    stored.set("/", page("old"));
    network = () => after(100, () => answer(page("new")));
    const nav = navigate();
    await vi.advanceTimersByTimeAsync(100);
    expect(nav.body()).toBe(page("new"));
    await nav.finished();
    expect(stored.get("/")).toBe(page("new"));
  });

  it("serves the cached shell after the limit, then stores the late page with its assets", async () => {
    stored.set("/", page("old"));
    network = (url) => (url === "/" ? after(9000, () => answer(page("new"))) : Promise.resolve(answer("js", "text/javascript")));
    const nav = navigate();
    await vi.advanceTimersByTimeAsync(2499);
    expect(nav.body()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(nav.body()).toBe(page("old"));
    await vi.advanceTimersByTimeAsync(7000);
    await nav.finished();
    expect([stored.get("/"), stored.get("/assets/new.js")]).toEqual([page("new"), "js"]);
  });

  it.each(["refused", "unreachable"])("keeps the old shell when a late page's asset is %s", async (how) => {
    stored.set("/", page("old"));
    network = (url) => {
      if (url === "/") return after(3000, () => answer(page("new")));
      return how === "refused" ? Promise.resolve(answer("no", "text/plain", 404)) : Promise.reject(new TypeError("offline"));
    };
    const nav = navigate();
    await vi.advanceTimersByTimeAsync(3000);
    await nav.finished();
    expect(nav.body()).toBe(page("old"));
    expect(stored.get("/")).toBe(page("old"));
  });

  it("does not wait for, or cache, a body that stalls", async () => {
    stored.set("/", page("old"));
    network = () => Promise.resolve(answer(new ReadableStream()));
    const nav = navigate();
    await vi.advanceTimersByTimeAsync(2500);
    expect(nav.body()).toBe(page("old"));
    expect(stored.get("/")).toBe(page("old"));
  });

  it("waits for the network when nothing is cached", async () => {
    network = () => after(30_000, () => answer(page("new")));
    const nav = navigate();
    await vi.advanceTimersByTimeAsync(29_999);
    expect(nav.body()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(nav.body()).toBe(page("new"));
  });

  it("falls back to the shell when the network fails", async () => {
    stored.set("/", page("old"));
    network = () => Promise.reject(new TypeError("offline"));
    const nav = navigate();
    await vi.advanceTimersByTimeAsync(0);
    expect(nav.body()).toBe(page("old"));
  });
});

describe("service worker assets", () => {
  it("answers with what was fetched when the cache takes no more", async () => {
    full = true;
    network = () => Promise.resolve(answer("js", "text/javascript"));
    let response!: Promise<Response>;
    listeners.fetch!({
      request: { method: "GET", mode: "cors", cache: "default", url: "https://app.test/assets/a.js" },
      respondWith: (p: Promise<Response>) => (response = p),
    });
    expect(await (await response).text()).toBe("js");
  });
});

describe("push links", () => {
  it("never leave the app", async () => {
    const shown: string[] = [];
    const self = {
      location: { href: "https://app.test/sw.js", origin: "https://app.test" },
      addEventListener: (type: string, fn: Listener) => (listeners[type] = fn),
      registration: { showNotification: async (_: string, o: { data: { url: string } }) => void shown.push(o.data.url) },
    };
    new Function("self", "caches", "fetch", source)(self, {}, () => {});
    for (const url of ["/guests/qemu/1?host=a", "//evil.test", "/\\evil.test", "/\t/evil.test", "/x/..//evil.test", 7])
      listeners.push!({ data: { json: () => ({ title: "x", url }) }, waitUntil: () => {} });
    expect(shown).toEqual(["/guests/qemu/1?host=a", "/alerts", "/alerts", "/alerts", "/alerts", "/alerts"]);
  });
});
