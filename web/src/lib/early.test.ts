import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLockedHandler, setUnauthorizedHandler } from "./api.ts";
import type { LoadPage } from "./ahead.ts";
import { linkHref, pageAt, startEarlyData, startScreenData } from "./early.ts";
import { getHostId, setHostId } from "./host.ts";
import { overviewKey, overviewQuery } from "./overview.ts";
import { clearSession, hostsHint, prefetchMe, qk, resourcesQuery } from "./queries.ts";

const info = (id: string) => ({ id, name: id, pve: { url: "", tokenId: "" }, node: id, protectedVmids: [], features: {} });
const signedIn = (...ids: string[]) => ({ authenticated: true, locked: false, hosts: ids.map(info) });

const store = new Map<string, string>();
/** Answers by path; `calls` lists what was asked and for which host. */
let calls: string[];
function serve(routes: Record<string, () => Response | Promise<Response>>) {
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const host = (init?.headers as Record<string, string>)["X-PocketPVE-Host"];
    calls.push(host ? `${url} @${host}` : url);
    return routes[url]!();
  });
}
const json = (body: unknown, status = 200) => () => new Response(JSON.stringify(body), { status });
const tick = () => new Promise((r) => setTimeout(r, 10));
const RESOURCES = "/api/pve/cluster/resources";

let client: QueryClient;
beforeEach(() => {
  calls = [];
  store.clear();
  client = new QueryClient();
  vi.stubGlobal("window", {
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    },
  });
});
afterEach(() => {
  client.clear();
  setHostId(null);
  setUnauthorizedHandler(() => {});
  setLockedHandler(() => {});
  vi.unstubAllGlobals();
});

describe("hosts hint", () => {
  it("follows what `me` says", async () => {
    serve({ "/api/auth/me": json(signedIn("a", "b")) });
    await prefetchMe(client);
    expect(hostsHint()).toBe("many");
    serve({ "/api/auth/me": json(signedIn("a")) });
    await client.refetchQueries({ queryKey: qk.me });
    expect(hostsHint()).toBe("one");
    serve({ "/api/auth/me": json({ authenticated: true, locked: true }) });
    await client.refetchQueries({ queryKey: qk.me });
    expect(hostsHint()).toBe("one");
    serve({ "/api/auth/me": json({ authenticated: false }) });
    await client.refetchQueries({ queryKey: qk.me });
    expect(hostsHint()).toBeNull();
  });

  it("goes with the session", () => {
    store.set("pocketpve.hosts", "one");
    clearSession(client);
    expect(hostsHint()).toBeNull();
  });

  it("is nothing when storage throws", () => {
    vi.stubGlobal("window", {
      get localStorage(): Storage {
        throw new Error("denied");
      },
    });
    expect(hostsHint()).toBeNull();
  });
});

describe("startEarlyData", () => {
  it("sends nothing without a remembered sign-in, or on a console", async () => {
    serve({});
    startEarlyData(client, "/");
    store.set("pocketpve.hosts", "one");
    startEarlyData(client, "/console/qemu/100");
    await tick();
    expect(calls).toEqual([]);
  });

  it.each([
    ["/", "many", "/api/overview"],
    ["/", "one", RESOURCES],
    ["/guests", "many", RESOURCES],
  ])("on %s with %s hosts asks %s, once", async (path, hint, url) => {
    store.set("pocketpve.hosts", hint);
    serve({ [url]: json([]) });
    startEarlyData(client, path);
    const query = (url === RESOURCES ? resourcesQuery : overviewQuery) as typeof resourcesQuery;
    // The screen mounting while the request is in flight, then again just after.
    for (let i = 0; i < 2; i++) {
      const stop = new QueryObserver(client, { ...query, staleTime: 2000 }).subscribe(() => {});
      await tick();
      stop();
    }
    expect(calls).toEqual([url]);
  });

  it.each([401, 423])("keeps a %i to itself, without retry or leftover error", async (status) => {
    const unauthorized = vi.fn();
    const locked = vi.fn();
    setUnauthorizedHandler(unauthorized);
    setLockedHandler(locked);
    store.set("pocketpve.hosts", "one");
    serve({ [RESOURCES]: json({}, status) });
    startEarlyData(client, "/");
    await tick();
    expect(calls).toEqual([RESOURCES]);
    expect([unauthorized.mock.calls.length, locked.mock.calls.length]).toEqual([0, 0]);
    expect(client.getQueryState(qk.resources)).toMatchObject({ status: "pending", error: null });
  });

  it.each([{ authenticated: false }, { authenticated: true, locked: true }])("drops the data when `me` says %o", async (me) => {
    store.set("pocketpve.hosts", "many");
    serve({ "/api/overview": json({ hosts: [] }), "/api/auth/me": () => tick().then(json(me)) });
    const done = prefetchMe(client);
    startEarlyData(client, "/");
    await done;
    expect(calls).toContain("/api/overview");
    expect(client.getQueryData(overviewKey)).toBeUndefined();
  });

  it("drops a request still in flight when `me` fails, so a retry asks afresh", async () => {
    store.set("pocketpve.hosts", "one");
    serve({ [RESOURCES]: () => new Promise<Response>(() => {}), "/api/auth/me": json({}, 400) }); // a 500 would be tried again first, 800 ms later
    const me = prefetchMe(client);
    startEarlyData(client, "/");
    await me;
    expect(client.getQueryState(qk.resources)).toBeUndefined();
  });

  it.each(["before", "after"])("forgets a read for a stale host id that answers %s `me`", async (when) => {
    setHostId("gone");
    store.set("pocketpve.hosts", "many");
    const wait = (first: boolean) => () => new Promise((r) => setTimeout(r, first ? 0 : 20));
    serve({
      [RESOURCES]: () => wait(when === "before")().then(json({ message: "unknown host" }, 400)),
      "/api/auth/me": () => wait(when === "after")().then(json(signedIn("a", "b"))),
    });
    const done = prefetchMe(client);
    startEarlyData(client, "/guests");
    await done;
    await new Promise((r) => setTimeout(r, 40));
    expect(getHostId()).toBeNull();
    expect(calls).toContain(`${RESOURCES} @gone`);
    expect(client.getQueryData(qk.resources)).toBeUndefined();
    expect(client.getQueryState(qk.resources)?.error ?? null).toBeNull();
  });
});

describe("startScreenData", () => {
  /** A screen that reads one thing about whatever the resources name. */
  const load: LoadPage = async (href, read) => {
    const node = client.getQueryData<{ node: string }[]>(qk.resources)?.[0]?.node;
    await read([!!node && { queryKey: ["pve", href, node], queryFn: async () => calls.push(`${href} of ${node}`) }]);
  };

  it("reads the screen in the address once the session and the resources are there", async () => {
    store.set("pocketpve.hosts", "one");
    serve({ "/api/auth/me": json(signedIn("a")), [RESOURCES]: () => tick().then(json([{ node: "n" }])) });
    await startScreenData(load, Promise.all([prefetchMe(client), startEarlyData(client, "/guests/lxc/1")]), client, "/guests/lxc/1?tab=tasks");
    expect(calls).toEqual([RESOURCES, "/api/auth/me", "/guests/lxc/1?tab=tasks of n"]);
  });

  it.each([{ authenticated: false }, { authenticated: true, locked: true }])("reads nothing when `me` says %o", async (me) => {
    serve({ "/api/auth/me": json(me) });
    const loaded = vi.fn(load);
    await startScreenData(loaded, prefetchMe(client), client, "/guests");
    expect(loaded).not.toHaveBeenCalled();
  });
});

describe("preload matching", () => {
  const here = { origin: "https://app.test", pathname: "/" };
  const press = { button: 0, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false };
  const link = (href: string, target = "") => ({ href, target });

  it("takes a plain press on an in-app link", () => {
    expect(linkHref(press, link("https://app.test/guests/qemu/1?host=b"), here, false)).toBe("/guests/qemu/1?host=b");
    expect(linkHref(press, link("https://app.test/demo/#/guests?x=1"), { ...here, pathname: "/demo/" }, true)).toBe("/guests?x=1");
    expect(linkHref(press, link("https://app.test/tasks?f=errors#top"), here, false)).toBe("/tasks?f=errors");
  });

  it("ignores everything that leaves this tab or the app", () => {
    expect(linkHref({ ...press, button: 2 }, link("https://app.test/guests"), here, false)).toBeNull();
    for (const key of ["ctrlKey", "metaKey", "shiftKey", "altKey"] as const)
      expect(linkHref({ ...press, [key]: true }, link("https://app.test/guests"), here, false)).toBeNull();
    expect(linkHref(press, link("https://app.test/guests", "_blank"), here, false)).toBeNull();
    expect(linkHref(press, link("https://pve.test:8006/guests"), here, false)).toBeNull();
    expect(linkHref(press, link("https://app.test/other/#/guests"), here, true)).toBeNull();
  });

  it("finds the page's import and address, never the console's", () => {
    const load = async () => ({ default: () => null });
    const routes = [
      {
        children: ["", "guests/:type/:vmid", "console/:kind/:vmid?", "*"].map((path) =>
          path ? { path, handle: load } : { index: true as const, handle: load },
        ),
      },
    ];
    expect(pageAt(routes, "/")?.load).toBe(load);
    const guest = pageAt(routes, "/guests/lxc/200?tab=config");
    expect(guest).toMatchObject({ load, params: { type: "lxc", vmid: "200" } });
    expect(guest?.search.get("tab")).toBe("config");
    expect(pageAt(routes, "/console/qemu/100")).toBeUndefined();
    expect(pageAt(routes, "/nowhere")).toBeUndefined();
  });
});
