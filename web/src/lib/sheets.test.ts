import { afterEach, describe, expect, it, vi } from "vitest";
import { closeTopSheet, joinSheets, sheetOpen } from "./sheets.ts";

class FakeWatcher {
  static live: FakeWatcher[] = [];
  onclose: (() => void) | null = null;
  constructor() {
    FakeWatcher.live.push(this);
  }
  destroy() {
    FakeWatcher.live = FakeWatcher.live.filter((w) => w !== this);
  }
  /** What Back does: the watcher is spent, then told. */
  back() {
    this.destroy();
    this.onclose?.();
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  FakeWatcher.live = [];
});

describe("open sheets", () => {
  it("closes only the top one", () => {
    const below = vi.fn();
    const top = vi.fn();
    const a = joinSheets({ close: below });
    const b = joinSheets({ close: top });
    closeTopSheet();
    expect(top).toHaveBeenCalledOnce();
    expect(below).not.toHaveBeenCalled();
    b();
    closeTopSheet();
    expect(below).toHaveBeenCalledOnce();
    a();
    expect(sheetOpen()).toBe(false);
  });

  it("ignores a CloseWatcher that is not a constructor (markup named like the global)", () => {
    vi.stubGlobal("CloseWatcher", {});
    joinSheets({ close: () => {} })();
  });

  it("keeps one CloseWatcher while any sheet is open, a new one after it fired", () => {
    vi.stubGlobal("CloseWatcher", FakeWatcher);
    const close = vi.fn(); // a sheet that stays open
    const a = joinSheets({ close });
    const b = joinSheets({ close });
    expect(FakeWatcher.live).toHaveLength(1);
    FakeWatcher.live[0]!.back();
    FakeWatcher.live[0]!.back();
    expect(close).toHaveBeenCalledTimes(2);
    b();
    a();
    expect(FakeWatcher.live).toHaveLength(0);
  });
});
