import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FwLogRow } from "./firewall-log.ts";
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
vi.mock("./api.ts", () => ({ pve: { get: vi.fn() } }));

const get = vi.mocked(pve.get);
const rows = (from: number, count: number): FwLogRow[] => Array.from({ length: count }, (_, i) => ({ n: from + i, t: `0 5 - line ${from + i}` }));
/** The log as PVE serves it: `limit` lines from line `start`. */
const serve = (total: number) => async (_path: string, params?: unknown) => {
  const { start, limit } = params as { start: number; limit: number };
  return rows(start + 1, Math.max(0, Math.min(limit, total - start)));
};
const lines = () => (hooks.state as { lines: { n: number }[] }).lines.map((l) => l.n);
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
  it("does not append the whole log again after a failed reload", async () => {
    get.mockImplementation(serve(3));
    const log = await mount();
    get.mockRejectedValueOnce(new Error("offline"));
    log.reload();
    await settle();
    await log.tick();
    expect(lines()).toEqual([1, 2, 3]);
  });

  it("starts over when a first load failed on its second page", async () => {
    get.mockImplementationOnce(serve(700)).mockRejectedValueOnce(new Error("offline"));
    const log = await mount();
    get.mockImplementation(serve(700));
    await log.tick();
    expect(lines()).toEqual(Array.from({ length: 700 }, (_, i) => i + 1));
  });
});
