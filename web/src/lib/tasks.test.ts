import { afterEach, describe, expect, it, vi } from "vitest";
import { clearTrackedTasks, trackTask } from "./tasks.ts";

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
});
