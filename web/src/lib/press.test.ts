import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { onTapStart } from "./press.ts";

const fire = (type: string, pointerId = 1) => window.dispatchEvent(Object.assign(new Event(type), { pointerId }));

describe("the press that precedes a tap", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("window", new EventTarget());
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  const press = (pointerType: string) => {
    const fn = vi.fn();
    onTapStart({ pointerType, pointerId: 1 }, fn);
    return fn;
  };

  it("counts at once for a mouse", () => {
    expect(press("mouse")).toHaveBeenCalledTimes(1);
  });

  it("counts once for a finger that rests, or lifts sooner", () => {
    const rests = press("touch");
    expect(rests).not.toHaveBeenCalled();
    vi.advanceTimersByTime(100);
    fire("pointerup");
    expect(rests).toHaveBeenCalledTimes(1);

    const lifts = press("touch");
    fire("pointerup", 2); // another finger
    expect(lifts).not.toHaveBeenCalled();
    fire("pointerup");
    vi.advanceTimersByTime(100);
    expect(lifts).toHaveBeenCalledTimes(1);
  });

  it("does not count for a finger that scrolls", () => {
    const scrolls = press("touch");
    fire("pointercancel");
    vi.advanceTimersByTime(100);
    fire("pointerup");
    expect(scrolls).not.toHaveBeenCalled();
  });
});
