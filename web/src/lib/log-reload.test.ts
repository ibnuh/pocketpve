import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useLogStream } from "../components/node/LogsTab.tsx";
import { pve } from "./api.ts";
import { openLog } from "./log-open.ts";
import { useTaskLog } from "./task-queries.ts";
import { openLogOver } from "./test-log-server.ts";

// The hooks on a bare React: `render` calls the hook again, effects run when their deps change.
const slots = vi.hoisted(() => ({ all: [] as { value?: unknown; deps?: unknown[]; end?: unknown }[], at: 0, effects: [] as (() => void)[] }));
vi.mock("react", async (original) => {
  const slot = () => (slots.all[slots.at++] ??= {});
  const memo = (make: () => unknown, deps: unknown[]) => {
    const s = slot();
    if (!s.deps || deps.some((d, i) => d !== s.deps![i])) Object.assign(s, { value: make(), deps });
    return s.value;
  };
  return {
    ...(await original<typeof import("react")>()),
    useState: (initial: unknown) => {
      const s = slot();
      if (!("value" in s)) s.value = initial;
      return [s.value, (next: unknown) => (s.value = typeof next === "function" ? (next as (v: unknown) => unknown)(s.value) : next)];
    },
    useRef: (current: unknown) => (slot().value ??= { current }),
    useCallback: (fn: unknown, deps: unknown[]) => memo(() => fn, deps),
    useEffect: (fn: () => unknown, deps: unknown[]) => {
      const s = slot();
      if (s.deps && deps.every((d, i) => d === s.deps![i])) return;
      s.deps = deps;
      slots.effects.push(() => {
        if (typeof s.end === "function") s.end();
        s.end = fn();
      });
    },
  };
});
vi.mock("./api.ts", async (original) => ({ ...(await original<typeof import("./api.ts")>()), pve: { get: vi.fn(), getWithTotal: vi.fn() } }));

// The server's own reader, over the same mocks: of a task's log Proxmox's answer has the number of lines too.
vi.mock("./log-open.ts", async () => ({
  openLog: vi.fn(
    (await import("./test-log-server.ts")).openLogOver(async (path, params) =>
      path.endsWith("/syslog") ? await pve.getWithTotal(path, params as never) : { data: await pve.get(path, params as never), total: undefined },
    ),
  ),
}));

function render<T>(hook: () => T): T {
  slots.at = 0;
  const result = hook();
  for (const effect of slots.effects.splice(0)) effect();
  return result;
}

interface Page {
  start: number;
  limit: number;
}
let total = 0;
const page = (params: unknown) => {
  const { start, limit } = params as Page;
  return Array.from({ length: Math.max(0, Math.min(limit, total - start)) }, (_, i) => ({ n: start + i + 1, t: `line ${start + i + 1}` }));
};
const upTo = (last: number, count = last) => Array.from({ length: count }, (_, i) => `line ${last - count + i + 1}`);
const offline = new Error("offline");

beforeEach(() => {
  slots.all = [];
  vi.useFakeTimers();
  vi.stubGlobal("document", { visibilityState: "visible", addEventListener: () => {}, removeEventListener: () => {} });
});
afterEach(() => {
  for (const s of slots.all) if (typeof s.end === "function") s.end();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("a service's log after a failed load", () => {
  const get = vi.mocked(pve.getWithTotal);
  const log = () => render(() => useLogStream("pve", "pveproxy", true));
  const lines = () => log().state.blocks.flatMap((b) => b.lines.map((l) => l.text));
  const tick = () => vi.advanceTimersByTimeAsync(3000);
  beforeEach(() => {
    get.mockReset().mockImplementation(async (_path, params) => ({ data: page(params), total }) as never);
  });

  it("neither repeats nor drops lines when a poll fails", async () => {
    total = 30;
    log();
    await vi.advanceTimersByTimeAsync(0);
    total = 35;
    get.mockRejectedValueOnce(offline);
    await tick();
    expect(lines()).toEqual(upTo(30));
    total = 40;
    await tick();
    expect(lines()).toEqual(upTo(40));
  });

  it("does not append the whole log again when a later page of a poll fails", async () => {
    total = 30;
    log();
    await vi.advanceTimersByTimeAsync(0);
    total = 12_000;
    get.mockImplementationOnce(async (_path, params) => ({ data: page(params), total }) as never).mockRejectedValueOnce(offline);
    await tick();
    expect(lines()).toEqual(upTo(30));
    await tick();
    expect(lines()).toEqual(upTo(12_000, 500));
  });

  it("starts over when the first load failed on its second page", async () => {
    total = 30_000;
    get.mockImplementationOnce(async (_path, params) => ({ data: page(params), total }) as never).mockRejectedValueOnce(offline);
    log();
    await vi.advanceTimersByTimeAsync(0);
    expect(log().state.status).toBe("error");
    await tick();
    expect(lines()).toEqual(upTo(30_000, 200));
  });
});

describe("a running task's log after a failed load", () => {
  const get = vi.mocked(pve.get);
  const parsed = { node: "pve" } as Parameters<typeof useTaskLog>[1];
  const log = () => render(() => useTaskLog("UPID:pve:1", parsed, true, true));
  beforeEach(() => {
    get.mockReset().mockImplementation(async (_path, params) => page(params) as never);
  });

  it("goes on after the last line it has", async () => {
    total = 7000;
    log();
    await vi.advanceTimersByTimeAsync(0);
    expect(log().lines).toEqual(upTo(7000));
    total = 7010;
    get.mockRejectedValueOnce(offline);
    await vi.advanceTimersByTimeAsync(3000);
    expect(log().lines).toEqual(upTo(7010));
    // More than one poll's worth: read at once, like a log that is opened.
    total = 9000;
    await vi.advanceTimersByTimeAsync(1000);
    expect(log().lines).toEqual(upTo(9000));
    expect(get.mock.calls.map((c) => c[1])).toEqual([
      { start: 0, limit: 20_000 },
      { start: 7000, limit: 500 },
      { start: 7000, limit: 500 },
      { start: 7010, limit: 500 },
      { start: 7510, limit: 20_000 },
    ]);
  });

  /** The next log opened breaks off after this many parts. */
  const breakAfter = (parts: number, run?: () => void) =>
    vi.mocked(openLog).mockImplementationOnce(async (path, params, { onPart } = {}) => {
      let n = 0;
      await openLogOver(async (_path, params) => ({ data: page(params), total }))(path, params, { onPart: (p) => void (n++ < parts && onPart!(p)) });
      run?.();
      throw offline;
    });

  it("shows the newest lines first, keeps them when the others do not arrive, and asks only for those", async () => {
    total = 5000;
    breakAfter(2, () => expect(log()).toMatchObject({ count: 5000, gap: { from: 0, to: 2800 }, loading: false }));
    log();
    await vi.advanceTimersByTimeAsync(0);
    expect(log()).toMatchObject({ count: 5000, gap: { from: 0, to: 2800 }, error: undefined });
    expect(log().lines.slice(2800)).toEqual(upTo(5000, 2200));
    expect(log().lines[2799]).toBeUndefined();
    await vi.advanceTimersByTimeAsync(2000);
    expect(log()).toMatchObject({ lines: upTo(5000), count: 5000, gap: undefined });
    expect(get.mock.calls.map((c) => c[1])).toContainEqual({ start: 0, limit: 2800 });
  });

  it("keeps an ended task's lines when the others do not arrive, and goes on by itself while some come", async () => {
    total = 9000;
    breakAfter(2);
    breakAfter(1);
    for (let i = 0; i < 6; i++) breakAfter(0);
    const log = () => render(() => useTaskLog("UPID:pve:3", parsed, false, true));
    log();
    await vi.advanceTimersByTimeAsync(0);
    expect(log()).toMatchObject({ lines: upTo(2200), count: 2200, gap: undefined, error: undefined });
    await vi.advanceTimersByTimeAsync(2000);
    expect(log()).toMatchObject({ lines: upTo(2400), error: undefined });
    await vi.advanceTimersByTimeAsync(2000);
    expect(log()).toMatchObject({ lines: upTo(2400), error: offline });
    vi.mocked(openLog).mockReset().mockImplementation(openLogOver(async (_path, params) => ({ data: await pve.get("", params as never), total: undefined })));
    log().retry();
    log();
    await vi.advanceTimersByTimeAsync(0);
    expect(log()).toMatchObject({ lines: upTo(9000), count: 9000, error: undefined });
    expect(get.mock.calls.at(-1)![1]).toEqual({ start: 2400, limit: 20_000 });
  });

  it("goes on after Try again, once the tail gave up", async () => {
    total = 100;
    log();
    await vi.advanceTimersByTimeAsync(0);
    get.mockRejectedValue(offline);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(log().error).toBe(offline);
    total = 120;
    get.mockImplementation(async (_path, params) => page(params) as never);
    log().retry();
    log();
    await vi.advanceTimersByTimeAsync(0);
    expect(log().lines).toEqual(upTo(120));
  });
});

describe("a task that has written nothing yet", () => {
  const get = vi.mocked(pve.get);
  const parsed = { node: "pve" } as Parameters<typeof useTaskLog>[1];
  const log = () => render(() => useTaskLog("UPID:pve:2", parsed, true, true));

  it("keeps its first line, whatever stood in for the empty file", async () => {
    let written: string[] = [];
    // PVE answers an empty log file with one row "no content", as line 1.
    get.mockReset().mockImplementation(async (_path, params) => {
      const { start } = params as unknown as Page;
      return (written.length ? written.slice(start).map((t, i) => ({ n: start + i + 1, t })) : [{ n: 1, t: "no content" }]) as never;
    });
    log();
    await vi.advanceTimersByTimeAsync(0);
    expect(log().lines).toEqual([]);
    written = ["starting", "done"];
    await vi.advanceTimersByTimeAsync(1000);
    expect(log().lines).toEqual(["starting", "done"]);
  });
});
