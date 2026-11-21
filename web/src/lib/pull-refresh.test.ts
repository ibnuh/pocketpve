import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DIRECTION_SLOP,
  IDLE,
  PULL_MAX,
  PULL_THRESHOLD,
  atLeast,
  justArmed,
  lockDirection,
  resist,
  step,
  type PullState,
} from "./pull-refresh.ts";

describe("resist", () => {
  it("is zero for no or upward travel", () => {
    expect(resist(0)).toBe(0);
    expect(resist(-40)).toBe(0);
    expect(resist(Number.NaN)).toBe(0);
  });
  it("follows the finger closely at first, then stiffens below the max", () => {
    expect(resist(10)).toBeGreaterThan(9.5);
    expect(resist(100)).toBeLessThan(100);
    expect(resist(1000)).toBeLessThan(PULL_MAX);
    for (let d = 1; d < 400; d += 7) expect(resist(d + 7)).toBeGreaterThan(resist(d));
  });
  it("needs a deliberate pull to reach the threshold", () => {
    expect(resist(80)).toBeLessThan(PULL_THRESHOLD);
    expect(resist(110)).toBeGreaterThanOrEqual(PULL_THRESHOLD);
  });
});

describe("lockDirection", () => {
  it("waits for the slop", () => {
    expect(lockDirection(3, DIRECTION_SLOP - 1)).toBe("pending");
  });
  it("claims mostly vertical moves down", () => {
    expect(lockDirection(2, 12)).toBe("pull");
    expect(lockDirection(-8, 10)).toBe("pull");
  });
  it("leaves sideways swipes and upward moves alone", () => {
    expect(lockDirection(12, 4)).toBe("ignore");
    expect(lockDirection(10, 10)).toBe("ignore");
    expect(lockDirection(0, -12)).toBe("ignore");
  });
});

const run = (events: Parameters<typeof step>[1][], from: PullState = IDLE) => events.reduce(step, from);

describe("step", () => {
  it("refreshes after a release past the threshold", () => {
    const s = run([{ type: "start", x: 100, y: 10 }, { type: "move", x: 101, y: 22 }, { type: "move", x: 102, y: 160 }]);
    expect(s).toMatchObject({ phase: "pulling", armed: true });
    expect(step(s, { type: "end" })).toEqual({ phase: "refreshing" });
  });
  it("springs back after a short pull", () => {
    const s = run([{ type: "start", x: 0, y: 0 }, { type: "move", x: 0, y: 40 }]);
    expect(s).toMatchObject({ phase: "pulling", armed: false });
    expect(step(s, { type: "end" })).toBe(IDLE);
  });
  it("disarms when the finger goes back up", () => {
    const s = run([{ type: "start", x: 0, y: 0 }, { type: "move", x: 0, y: 200 }, { type: "move", x: 0, y: 30 }]);
    expect(s).toMatchObject({ phase: "pulling", armed: false });
  });
  it("measures from the touch start, not the lock point", () => {
    const s = run([{ type: "start", x: 0, y: 0 }, { type: "move", x: 0, y: 12 }]);
    expect(s).toMatchObject({ phase: "pulling", distance: resist(12) });
  });
  it("ignores a horizontal swipe for the rest of the gesture", () => {
    const s = run([{ type: "start", x: 0, y: 0 }, { type: "move", x: 20, y: 2 }, { type: "move", x: 20, y: 300 }]);
    expect(s).toEqual({ phase: "ignored" });
    expect(step(s, { type: "end" })).toBe(IDLE);
  });
  it("cancel never refreshes", () => {
    const s = run([{ type: "start", x: 0, y: 0 }, { type: "move", x: 0, y: 300 }, { type: "cancel" }]);
    expect(s).toBe(IDLE);
  });
  it("holds the refresh until settled and ignores new touches meanwhile", () => {
    const r: PullState = { phase: "refreshing" };
    expect(run([{ type: "start", x: 0, y: 0 }, { type: "move", x: 0, y: 300 }, { type: "end" }, { type: "cancel" }], r)).toBe(r);
    expect(step(r, { type: "settled" })).toBe(IDLE);
  });
  it("justArmed fires once per crossing", () => {
    const a = run([{ type: "start", x: 0, y: 0 }, { type: "move", x: 0, y: 50 }]);
    const b = step(a, { type: "move", x: 0, y: 200 });
    const c = step(b, { type: "move", x: 0, y: 220 });
    expect(justArmed(a, b)).toBe(true);
    expect(justArmed(b, c)).toBe(false);
  });
});

describe("atLeast", () => {
  afterEach(() => vi.useRealTimers());
  it("waits for the minimum even when the work is instant", async () => {
    vi.useFakeTimers();
    let done = false;
    void atLeast(Promise.resolve(), 400).then(() => (done = true));
    await vi.advanceTimersByTimeAsync(399);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toBe(true);
  });
  it("waits for slow work and swallows its error", async () => {
    vi.useFakeTimers();
    let done = false;
    void atLeast(new Promise((_, rej) => setTimeout(() => rej(new Error("x")), 900)), 400).then(() => (done = true));
    await vi.advanceTimersByTimeAsync(800);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(100);
    expect(done).toBe(true);
  });
  it("gives up on work that never settles", async () => {
    vi.useFakeTimers();
    let done = false;
    void atLeast(new Promise(() => {}), 400, 5000).then(() => (done = true));
    await vi.advanceTimersByTimeAsync(4999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toBe(true);
  });
});
