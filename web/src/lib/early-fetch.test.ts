import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EARLY_MS, request, takeEarly } from "./api.ts";
import { overviewQuery } from "./overview.ts";
import { resourcesQuery } from "./queries.ts";
import { REQUEST_HEADER } from "./stuck.ts";

const src = readFileSync(new URL("../../public/theme.js", import.meta.url), "utf8");

/** Runs web/public/theme.js and returns what it sent. */
function run(stored: Record<string, string>, { pathname = "/", search = "", early = true } = {}) {
  const sent: { url: string; init: RequestInit }[] = [];
  const window: { ppEarly?: Window["ppEarly"] } = {};
  const document = {
    documentElement: { setAttribute() {}, removeAttribute() {} },
    querySelector: () => null,
    currentScript: { hasAttribute: () => early },
  };
  runInNewContext(src, {
    localStorage: { getItem: (k: string) => stored[k] ?? null },
    document,
    window,
    location: { pathname, search },
    fetch: (url: string, init: RequestInit) => {
      sent.push({ url, init });
      return Promise.resolve(new Response("{}"));
    },
  });
  return { sent, early: window.ppEarly };
}

afterEach(() => vi.unstubAllGlobals());

describe("theme.js asks ahead", () => {
  it("sends what the app would send", async () => {
    const theirs: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      theirs.push({ url, init });
      return new Response("{}");
    });
    const context = { signal: undefined, meta: undefined, client: new QueryClient(), queryKey: ["x"] } as never;
    await request("GET", "/api/auth/me");
    await overviewQuery.queryFn(context);
    await resourcesQuery.queryFn(context).catch(() => {});

    const many = run({ "pocketpve.hosts": "many" }).sent;
    const one = run({ "pocketpve.hosts": "one" }, { pathname: "/guests" }).sent;
    for (const ours of [...many, ...one]) {
      const same = theirs.find((t) => t.url === ours.url)!;
      // The app also names its requests, to ask about them later; these are not asked about.
      const { [REQUEST_HEADER]: _name, ...headers } = same.init.headers as Record<string, string>;
      expect(ours.init.headers).toEqual(headers);
      expect(ours.init.credentials).toBe(same.init.credentials);
    }
    expect([...many, ...one].map((s) => s.url)).toEqual(["/api/auth/me", "/api/overview", "/api/auth/me", "/api/pve/cluster/resources"]);
  });

  it("names the selected host", () => {
    const { sent, early } = run({ "pocketpve.hosts": "many", "pocketpve.host": "b" });
    expect(early?.host).toBe("b");
    expect((sent[0]!.init.headers as Record<string, string>)["X-PocketPVE-Host"]).toBe("b");
  });

  it.each([
    ["a lock the server has not heard of", run({ "pocketpve.hosts": "one", "pocketpve.lockPending": "1" })],
    ["a host in the address", run({ "pocketpve.hosts": "many" }, { search: "?host=b" })],
    ["the demo", run({ "pocketpve.hosts": "one" }, { early: false })],
  ])("sends nothing: %s", (_, { sent }) => expect(sent).toEqual([]));

  it("asks only for the session without a sign-in", () => {
    expect(run({}).sent.map((s) => s.url)).toEqual(["/api/auth/me"]);
  });

  it("leaves a console's data alone", () => {
    expect(run({ "pocketpve.hosts": "one" }, { pathname: "/console/node" }).sent.map((s) => s.url)).toEqual(["/api/auth/me"]);
  });
});

describe("takeEarly", () => {
  const get: RequestInit = { method: "GET", headers: {} };
  const put = (response: Promise<Response>, at = Date.now(), host: string | null = null) =>
    vi.stubGlobal("window", { ppEarly: { at, host, sent: { "/api/auth/me": response } } });

  it("hands an answer out once", async () => {
    put(Promise.resolve(new Response('{"a":1}', { status: 401 })));
    const res = await takeEarly("/api/auth/me", get)!;
    expect([res.status, await res.text()]).toEqual([401, '{"a":1}']);
    expect(takeEarly("/api/auth/me", get)).toBeUndefined();
  });

  it("drops one that is old or for another host", () => {
    put(Promise.resolve(new Response()), Date.now() - EARLY_MS - 1);
    expect(takeEarly("/api/auth/me", get)).toBeUndefined();
    put(Promise.resolve(new Response()), Date.now(), "b");
    expect(takeEarly("/api/auth/me", get)).toBeUndefined();
  });

  it("asks again when the request failed", async () => {
    const failed = Promise.reject(new TypeError("offline"));
    failed.catch(() => {});
    put(failed);
    vi.stubGlobal("fetch", async () => new Response("again"));
    expect(await (await takeEarly("/api/auth/me", get)!).text()).toBe("again");
  });

  it("gives up when the caller does", async () => {
    put(new Promise<Response>(() => {}));
    const controller = new AbortController();
    const res = takeEarly("/api/auth/me", { ...get, signal: controller.signal })!;
    controller.abort();
    await expect(res).rejects.toThrow("aborted");
  });
});
