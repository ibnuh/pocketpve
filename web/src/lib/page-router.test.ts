import * as fc from "fast-check";
import { UNSAFE_createMemoryHistory as createMemoryHistory, UNSAFE_createRouter as createRouter, UNSAFE_defaultMapRouteProperties as mapRouteProperties } from "react-router";
import type { DataRouter, RouteObject } from "react-router";
import { describe, expect, it } from "vitest";
import { createPageRouter } from "./page-router.ts";
import type { PageRouter } from "./page-router.ts";

const Page = () => null;

/** The shape of router.tsx: a frame, a page that is here from the start and pages that load. */
function table() {
  const loads: (() => void)[] = [];
  const lazy = () => new Promise<{ Component: typeof Page }>((resolve) => loads.push(() => resolve({ Component: Page })));
  const routes: RouteObject[] = [
    {
      Component: Page,
      ErrorBoundary: Page,
      HydrateFallback: Page,
      children: [
        { index: true, Component: Page },
        { path: "guests", lazy, handle: "guests" },
        { path: "guests/:type/:vmid", lazy, ErrorBoundary: Page },
        { path: "*", lazy },
      ],
    },
  ];
  return { routes, loads };
}

const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
};

/** One of the two routers with everything it says, without the random keys. */
function watch(make: (routes: RouteObject[], history: ReturnType<typeof createMemoryHistory>) => PageRouter, entries: string[]) {
  const { routes, loads } = table();
  const history = createMemoryHistory({ initialEntries: entries });
  const router = make(routes, history);
  const keys: string[] = [];
  const nth = (key: string) => (keys.includes(key) ? keys.indexOf(key) : keys.push(key) - 1);
  const place = (l: DataRouter["state"]["location"] | undefined) => l && { at: l.pathname + l.search + l.hash, state: l.state, key: nth(l.key) };
  const pages = (m: DataRouter["state"]["matches"] | undefined) =>
    m?.map(({ route, params, pathname, pathnameBase }) => ({ id: route.id, path: route.path, handle: route.handle, params: { ...params }, pathname, pathnameBase, loads: !!route.lazy, element: !!route.element, error: !!route.errorElement, fallback: !!route.hydrateFallbackElement }));
  const log: unknown[] = [];
  const say = (flushSync?: boolean) => {
    const s = router.state;
    log.push({
      action: s.historyAction,
      location: place(s.location),
      matches: pages(s.matches),
      initialized: s.initialized,
      fallback: s.renderFallback,
      going: s.navigation.state,
      to: place(s.navigation.location),
      by: s.navigation.historyAction,
      scroll: s.restoreScrollPosition,
      keepScroll: s.preventScrollReset,
      blocked: [...s.blockers].map(([k, b]) => [k, b.state, place(b.location)]),
      errors: s.errors,
      entry: [history.index, place(history.location)],
      flushSync,
    });
  };
  say();
  router.subscribe((_, opts) => say(opts.flushSync));
  return { router, loads, log };
}

const mine = (entries: string[]) => watch((routes, history) => createPageRouter(routes, history).initialize(), entries);
const library = (entries: string[]) => watch((routes, history) => createRouter({ routes, history, mapRouteProperties }).initialize(), entries);

type Step =
  | { do: "go"; to: string | { pathname?: string; search?: string; hash?: string }; opts: { replace?: boolean; state?: unknown; preventScrollReset?: boolean; flushSync?: boolean } }
  | { do: "back"; by: number }
  | { do: "load" | "wait" | "proceed" | "reset" | "unblock" }
  | { do: "scroll"; y: number }
  | { do: "restore"; saved: number }
  | { do: "block"; pops: boolean };

/** Runs a journey and returns what the router said, and which `navigate` calls had settled when. */
async function travel({ router, loads, log }: ReturnType<typeof watch>, steps: Step[]): Promise<unknown[]> {
  let y = 0;
  let calls = 0;
  const settled = new Set<number>();
  const pause = async () => {
    await settle();
    log.push({ settled: [...settled].sort((a, b) => a - b) });
  };
  for (const s of steps) {
    log.push(s.do);
    const call = calls++;
    const done = () => settled.add(call);
    if (s.do === "go") void router.navigate(s.to, s.opts).then(done);
    else if (s.do === "back") void router.navigate(s.by).then(done);
    else if (s.do === "load") loads.shift()?.();
    else if (s.do === "scroll") y = s.y;
    else if (s.do === "restore") router.enableScrollRestoration({ [router.state.location.key]: s.saved }, () => y);
    else if (s.do === "block") router.getBlocker("sheet", ({ historyAction }) => !s.pops || historyAction === "POP");
    else if (s.do === "unblock") router.deleteBlocker("sheet");
    else if (s.do === "proceed" || s.do === "reset") {
      const blocker = router.state.blockers.get("sheet");
      if (blocker?.state === "blocked") blocker[s.do]();
    }
    if (s.do !== "go" && s.do !== "back") await pause();
  }
  while (loads.length) {
    loads.shift()!();
    await pause();
  }
  await pause();
  return log;
}

const to = fc.oneof(
  fc.constantFrom("/", "/guests", "/guests/", "/guests/lxc/101", "/guests/qemu/7?tab=snapshots", "/nowhere/nas.local", "?tab=logs", "?", "#end", "/guests#end"),
  fc.record({ pathname: fc.constantFrom("/", "/guests"), search: fc.constantFrom("", "?a=1", "b=2"), hash: fc.constantFrom("", "#x") }, { requiredKeys: [] }),
);
const step: fc.Arbitrary<Step> = fc.oneof(
  { weight: 6, arbitrary: fc.record({ do: fc.constant("go" as const), to, opts: fc.record({ replace: fc.boolean(), state: fc.constantFrom(null, { from: "list" }), preventScrollReset: fc.boolean(), flushSync: fc.boolean() }, { requiredKeys: [] }) }) },
  { weight: 4, arbitrary: fc.record({ do: fc.constant("back" as const), by: fc.constantFrom(-2, -1, 1) }) },
  { weight: 5, arbitrary: fc.record({ do: fc.constantFrom("load" as const, "wait" as const) }) },
  { weight: 2, arbitrary: fc.record({ do: fc.constant("scroll" as const), y: fc.nat(900) }) },
  { weight: 1, arbitrary: fc.record({ do: fc.constant("restore" as const), saved: fc.nat(900) }) },
  { weight: 2, arbitrary: fc.record({ do: fc.constant("block" as const), pops: fc.boolean() }) },
  { weight: 2, arbitrary: fc.record({ do: fc.constantFrom("proceed" as const, "reset" as const, "unblock" as const) }) },
);

describe("the page router", () => {
  it("says what React Router's own router says, on any journey", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(fc.constantFrom("/", "/guests", "/guests/lxc/101?tab=x#y"), { minLength: 1, maxLength: 3 }), fc.array(step, { maxLength: 14 }), async (entries, steps) => {
        expect(await travel(mine(entries), steps)).toEqual(await travel(library(entries), steps));
      }),
      { numRuns: Number(process.env.FC_RUNS ?? 120) },
    );
  });

  it("keeps the screen until the next one's code is here", async () => {
    const { router, loads } = mine(["/"]);
    void router.navigate("/guests");
    expect([router.state.location.pathname, router.state.navigation.state]).toEqual(["/", "loading"]);
    loads[0]!();
    await settle();
    expect([router.state.location.pathname, router.state.navigation.state]).toEqual(["/guests", "idle"]);
  });

  it("opens the last of two taps, in whichever order their code arrives", async () => {
    const { router, loads } = mine(["/"]);
    void router.navigate("/guests");
    void router.navigate("/guests/lxc/101");
    loads[1]!();
    await settle();
    loads[0]!();
    await settle();
    expect(router.state.location.pathname).toBe("/guests/lxc/101");
  });

  it.each(["//evil.example", "https://evil.example/x", "javascript:alert(1)", "\\\\evil.example"])("never leaves the app: %s", async (url) => {
    const { router } = mine(["/"]);
    await expect(router.navigate(url)).rejects.toThrow();
    expect(router.state.location.pathname).toBe("/");
  });

  it("refuses a path relative to a route", async () => {
    await expect(mine(["/guests"]).router.navigate("../tasks")).rejects.toThrow("Not a path from the root");
  });
});
