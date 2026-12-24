import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WAKE_POLL_MS, WAKE_TIMEOUT_MS, createWakeTracker } from "./wake.ts";

describe("wake tracker", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function setup(answers: boolean[], send: () => Promise<unknown> = async () => ({ sent: true })) {
    const probes: string[] = [];
    const woke: string[] = [];
    const t = createWakeTracker({
      send,
      online: async (id) => {
        probes.push(id);
        return answers.shift() ?? false;
      },
      onOnline: (id) => woke.push(id),
      now: () => Date.now(),
    });
    return { t, probes, woke, phase: (id = "b") => t.store.get()[id]?.phase };
  }

  it("goes sending, waiting, online", async () => {
    const { t, probes, woke, phase } = setup([false, false, true]);
    const p = t.wake("b");
    expect(phase()).toBe("sending");
    await p;
    expect(phase()).toBe("waiting");
    await vi.advanceTimersByTimeAsync(WAKE_POLL_MS * 2);
    expect(phase()).toBe("waiting");
    await vi.advanceTimersByTimeAsync(WAKE_POLL_MS);
    expect(phase()).toBe("online");
    expect(probes).toEqual(["b", "b", "b"]);
    expect(woke).toEqual(["b"]);
    await vi.advanceTimersByTimeAsync(WAKE_POLL_MS * 4);
    expect(probes).toHaveLength(3); // stopped polling
    await vi.advanceTimersByTimeAsync(60_000);
    expect(phase()).toBeUndefined(); // the button returns to normal
  });

  it("marks a second packet sent while waiting as a resend", async () => {
    const { t, phase } = setup([]);
    const first = t.wake("b");
    expect(t.store.get().b?.resend).toBeUndefined();
    await first;
    expect(phase()).toBe("waiting");
    const again = t.wake("b");
    expect(phase()).toBe("sending");
    expect(t.store.get().b?.resend).toBe(true);
    await again;
    expect(phase()).toBe("waiting");
  });

  it("gives up after the timeout", async () => {
    const { t, woke, phase } = setup([]);
    await t.wake("b");
    await vi.advanceTimersByTimeAsync(WAKE_TIMEOUT_MS + WAKE_POLL_MS);
    expect(phase()).toBe("timeout");
    expect(woke).toEqual([]);
  });

  it("keeps an error and rethrows it", async () => {
    const { t, phase } = setup([], async () => {
      throw new Error("Sending the wake packet failed: ssh exited with 255");
    });
    await expect(t.wake("b")).rejects.toThrow(/255/);
    expect(phase()).toBe("error");
    expect(t.store.get().b?.error).toMatch(/ssh exited/);
  });

  it("restarts the wait when sent again, with one poll loop", async () => {
    const { t, probes, phase } = setup([]);
    await t.wake("b");
    await vi.advanceTimersByTimeAsync(WAKE_TIMEOUT_MS - WAKE_POLL_MS);
    await t.wake("b");
    await vi.advanceTimersByTimeAsync(WAKE_POLL_MS * 3);
    expect(phase()).toBe("waiting");
    const before = probes.length;
    await vi.advanceTimersByTimeAsync(WAKE_POLL_MS);
    expect(probes.length).toBe(before + 1);
  });

  it("asks nothing while the page is hidden, and goes on when it shows again", async () => {
    let show = () => {};
    let shown: Promise<void> = new Promise((r) => (show = r));
    let probes = 0;
    const t = createWakeTracker({ send: async () => {}, online: async () => (probes++, false), visible: () => shown });
    await t.wake("b");
    await vi.advanceTimersByTimeAsync(WAKE_TIMEOUT_MS * 2);
    expect(probes).toBe(0);
    shown = Promise.resolve();
    show();
    await vi.advanceTimersByTimeAsync(0);
    // The time limit ran on while hidden: one last look, then done.
    expect(probes).toBe(1);
    expect(t.store.get().b?.phase).toBe("timeout");
  });

  it("tracks hosts separately", async () => {
    const { t, phase } = setup([]);
    await t.wake("a");
    expect(phase("a")).toBe("waiting");
    expect(phase("b")).toBeUndefined();
  });
});
