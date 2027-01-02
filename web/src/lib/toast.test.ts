import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dismissToast, holdToast, releaseToast, toast, toasts } from "./toast.ts";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  for (const t of toasts()) dismissToast(t.id);
  vi.runAllTimers();
  vi.useRealTimers();
});

const open = () => toasts().filter((t) => !t.closing).map((t) => t.title);

describe("toasts", () => {
  it("stays while it is held, and its time starts over when it is let go", () => {
    const id = toast("Acknowledged", { action: { label: "Undo", onClick: () => {} } });
    vi.advanceTimersByTime(4000);
    holdToast(id);
    vi.advanceTimersByTime(60_000);
    expect(open()).toEqual(["Acknowledged"]);
    releaseToast(id);
    vi.advanceTimersByTime(4999);
    expect(open()).toEqual(["Acknowledged"]);
    vi.advanceTimersByTime(1);
    expect(open()).toEqual([]);
  });

  it("does not come back when it is let go after it was dismissed", () => {
    const id = toast("Saved");
    holdToast(id);
    dismissToast(id);
    releaseToast(id);
    vi.runAllTimers();
    expect(toasts()).toEqual([]);
  });
});
