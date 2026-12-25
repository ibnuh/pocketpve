import { afterEach, describe, expect, it, vi } from "vitest";
import { clearTrackedTasks, pollDelay, trackTask } from "./tasks.ts";

afterEach(() => {
  clearTrackedTasks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("following a task", () => {
  it("asks nothing while the page is hidden", async () => {
    vi.useFakeTimers();
    const doc = Object.assign(new EventTarget(), { visibilityState: "hidden" });
    vi.stubGlobal("document", doc);
    const fetched = vi.fn(async (_url: string) => new Response(JSON.stringify({ data: { status: "running" } })));
    vi.stubGlobal("fetch", fetched);

    trackTask("UPID:proxmox:0001:0002:0003:qmstart:100:root@pam:", "Start VM 100");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetched).not.toHaveBeenCalled();

    doc.visibilityState = "visible";
    doc.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);
    expect(fetched.mock.calls[0]?.[0]).toContain("/status");
  });

  it("asks every second in the first minute, then less often, and sees the end within 3 s", async () => {
    vi.useFakeTimers();
    let status: object = { status: "running" };
    const fetched = vi.fn(async (_url: string) => new Response(JSON.stringify(status)));
    vi.stubGlobal("fetch", fetched);
    const reads = async (ms: number) => {
      const before = fetched.mock.calls.length;
      await vi.advanceTimersByTimeAsync(ms);
      return fetched.mock.calls.length - before;
    };

    trackTask("UPID:proxmox:0001:0002:0003:vzdump:100:root@pam:", "Backup 100");
    expect(await reads(60_000)).toBeGreaterThanOrEqual(59);
    await reads(4 * 60_000);
    expect(await reads(60_000)).toBe(20);

    status = { status: "stopped", exitstatus: "OK" };
    expect(await reads(3000)).toBe(1);
    expect(await reads(60_000)).toBe(0);
  });

  it.each([
    ["at the start", 0, 1000],
    ["at 60 s", 60_000, 1000],
    ["at 2 minutes", 120_000, 2000],
    ["at 3 minutes", 180_000, 3000],
    ["at 1 hour", 3_600_000, 3000],
    ["when the clock moved back", -60_000, 1000],
  ])("waits the right time %s", (_when, age, wait) => {
    expect(pollDelay(age)).toBe(wait);
  });
});
