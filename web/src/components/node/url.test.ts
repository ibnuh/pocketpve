import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createUrlSync } from "./url.ts";

/** A fake URL param: `write` records the call, `land` simulates the router committing. */
function setup(initial = "") {
  let url = initial;
  const writes: string[] = [];
  const sync = createUrlSync(
    () => url,
    (v) => writes.push(v),
    300,
  );
  const land = (v: string) => {
    url = v;
    return sync.observe(v);
  };
  return { sync, writes, land };
}

describe("createUrlSync", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("writes once after the quiet period, with the last value typed", () => {
    const { sync, writes } = setup();
    for (const v of ["w", "we", "web"]) {
      sync.change(v);
      vi.advanceTimersByTime(200);
    }
    expect(writes).toEqual([]);
    vi.advanceTimersByTime(100);
    expect(writes).toEqual(["web"]);
    vi.advanceTimersByTime(1000);
    expect(writes).toEqual(["web"]);
  });

  it("flush writes a pending value at once, and only once", () => {
    const { sync, writes } = setup();
    sync.change("db");
    sync.flush();
    expect(writes).toEqual(["db"]);
    vi.advanceTimersByTime(1000);
    sync.flush();
    expect(writes).toEqual(["db"]);
  });

  it("does not write a value the URL already holds", () => {
    const { sync, writes } = setup("web");
    sync.change("we");
    sync.change("web");
    vi.advanceTimersByTime(300);
    expect(writes).toEqual([]);
  });

  it("ignores the echo of its own write, keeping text typed since", () => {
    const { sync, writes, land } = setup();
    sync.change("web");
    vi.advanceTimersByTime(300);
    sync.change("web-0"); // typed before the router committed "web"
    expect(land("web")).toBe(false);
    vi.advanceTimersByTime(300);
    expect(writes).toEqual(["web", "web-0"]);
  });

  it("adopts a URL change from elsewhere and drops the pending write", () => {
    const { sync, writes, land } = setup("web");
    sync.change("webx");
    expect(land("db")).toBe(true); // back/forward or a link
    vi.advanceTimersByTime(1000);
    expect(writes).toEqual([]);
  });

  it("treats a later change to the value it once wrote as external", () => {
    const { sync, land } = setup();
    sync.change("web");
    sync.flush();
    expect(land("web")).toBe(false);
    expect(land("")).toBe(true); // "clear filters"
    expect(land("web")).toBe(true); // back to a link with ?q=web
  });

  it("cancel forgets the pending value (unmount)", () => {
    const { sync, writes } = setup();
    sync.change("web");
    sync.cancel();
    vi.advanceTimersByTime(1000);
    sync.flush();
    expect(writes).toEqual([]);
  });

  it("clearing the field writes the empty value", () => {
    const { sync, writes } = setup("web");
    sync.change("");
    vi.advanceTimersByTime(300);
    expect(writes).toEqual([""]);
  });
});
