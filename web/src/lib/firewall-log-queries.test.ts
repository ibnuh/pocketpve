import { beforeEach, describe, expect, it, vi } from "vitest";
import { LOG_CAP, type FwLogRow } from "./firewall-log.ts";
import { pve } from "./api.ts";
import { useFirewallLog } from "./firewall-log-queries.ts";

// The hook on a bare React: state lives in `state`, effects run once, by hand.
const hooks = vi.hoisted(() => ({ state: undefined as unknown, effects: [] as (() => void)[] }));
vi.mock("react", () => ({
  useState: (initial: unknown) => {
    hooks.state = initial;
    return [initial, (next: unknown) => (hooks.state = typeof next === "function" ? (next as (s: unknown) => unknown)(hooks.state) : next)];
  },
  useRef: (current: unknown) => ({ current }),
  useCallback: (fn: unknown) => fn,
  useEffect: (fn: () => void) => hooks.effects.push(fn),
}));
vi.mock("./api.ts", () => ({ pve: { getWithTotal: vi.fn() } }));
vi.mock("./log-open.ts", async () => ({ openLog: (await import("./test-log-server.ts")).openLogOver((path, params) => pve.getWithTotal(path, params as never)) }));

const get = vi.mocked(pve.getWithTotal);
const rows = (from: number, count: number): FwLogRow[] => Array.from({ length: count }, (_, i) => ({ n: from + i, t: `0 5 - line ${from + i}` }));
/** The log as PVE serves it: `limit` lines from line `start`, and how many there are. */
const serve = (total: number) => async (_path: string, params?: unknown) => {
  const { start, limit } = params as { start: number; limit: number };
  return { data: rows(start + 1, Math.max(0, Math.min(limit, total - start))), total };
};
const lines = () => (hooks.state as { lines: { n: number }[] }).lines.map((l) => l.n);
/** The numbers of the lines kept of a log with `total` lines. */
const tail = (total: number) => rows(1, total).slice(-LOG_CAP).map((l) => l.n);
const settle = () => new Promise((r) => setTimeout(r, 0));

/** Mounts the hook with follow on; returns its Reload and one follow tick. */
async function mount() {
  hooks.effects = [];
  let tick = () => {};
  vi.stubGlobal("document", { visibilityState: "visible", addEventListener: () => {}, removeEventListener: () => {} });
  vi.stubGlobal("setInterval", (fn: () => void) => (tick = fn));
  const log = useFirewallLog("nodes/pve/firewall/log", true);
  for (const effect of hooks.effects) effect();
  await settle();
  return { reload: log.reload, tick: async () => (tick(), await settle()) };
}

beforeEach(() => {
  get.mockReset();
  vi.unstubAllGlobals();
});

describe("useFirewallLog after a failed load", () => {
  // 20,000 lines: the load skips to the end.
  it.each([3, 20_000])("does not append the whole log again after a failed reload (%i lines)", async (total) => {
    get.mockImplementation(serve(total));
    const log = await mount();
    get.mockRejectedValueOnce(new Error("offline"));
    log.reload();
    await settle();
    await log.tick();
    expect(lines()).toEqual(tail(total));
  });

  it.each([2700, 20_000])("starts over when a first load failed on its second page (%i lines)", async (total) => {
    get.mockImplementationOnce(serve(total)).mockRejectedValueOnce(new Error("offline"));
    const log = await mount();
    expect(get).toHaveBeenCalledTimes(2);
    get.mockImplementation(serve(total));
    await log.tick();
    expect(lines()).toEqual(tail(total));
  });
});

describe("useFirewallLog while it follows", () => {
  const failing = () => (hooks.state as { failing?: boolean }).failing;
  it("says when new lines cannot be read, until one read works again", async () => {
    get.mockImplementation(serve(3));
    const log = await mount();
    get.mockRejectedValueOnce(new Error("offline"));
    await log.tick();
    expect([failing(), lines()]).toEqual([true, [1, 2, 3]]);
    await log.tick();
    expect(failing()).toBe(false);
  });
});
