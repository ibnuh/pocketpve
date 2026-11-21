import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTicker } from "./ticker.ts";

class FakeDoc extends EventTarget {
  visibilityState: DocumentVisibilityState = "visible";
  setVisible(v: boolean) {
    this.visibilityState = v ? "visible" : "hidden";
    this.dispatchEvent(new Event("visibilitychange"));
  }
}

describe("createTicker", () => {
  beforeEach(() => vi.useFakeTimers({ now: 1_000_000 }));
  afterEach(() => vi.useRealTimers());

  it("runs one timer for every subscriber, only while someone listens", () => {
    const doc = new FakeDoc();
    const ticker = createTicker(10_000, doc as unknown as Document);
    const a = vi.fn();
    const b = vi.fn();
    const offA = ticker.subscribe(a);
    const offB = ticker.subscribe(b);
    expect(vi.getTimerCount()).toBe(1);

    vi.advanceTimersByTime(9_999);
    expect(a).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
    expect(ticker.read()).toBe(1_010_000);

    offA();
    expect(vi.getTimerCount()).toBe(1);
    offB();
    expect(vi.getTimerCount()).toBe(0);
    // Nobody listens: reading gives the current time, not the last tick.
    vi.advanceTimersByTime(25_000);
    expect(ticker.read()).toBe(1_035_000);
  });

  it("pauses while hidden and ticks at once when visible again", () => {
    const doc = new FakeDoc();
    const ticker = createTicker(10_000, doc as unknown as Document);
    const fn = vi.fn();
    const off = ticker.subscribe(fn);

    doc.setVisible(false);
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(60_000);
    expect(fn).not.toHaveBeenCalled();

    doc.setVisible(true);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(ticker.read()).toBe(1_060_000);
    expect(vi.getTimerCount()).toBe(1);
    off();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not start while subscribed in a hidden document", () => {
    const doc = new FakeDoc();
    doc.visibilityState = "hidden";
    const ticker = createTicker(10_000, doc as unknown as Document);
    const off = ticker.subscribe(() => {});
    expect(vi.getTimerCount()).toBe(0);
    off();
  });
});
