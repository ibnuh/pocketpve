import { describe, expect, it } from "vitest";
import type { TrackedTask } from "../lib/tasks.ts";
import { finishedSince } from "./TaskDock.tsx";

const task = (upid: string, state: TrackedTask["state"], exit?: string): TrackedTask => ({ upid, label: `Stop ${upid}`, state, startedAt: 0, ...(exit ? { exit } : {}) });

describe("finishedSince", () => {
  it("names each task once, as it finishes", () => {
    const seen = new Map<string, TrackedTask["state"]>();
    expect(finishedSince(seen, [task("a", "running"), task("b", "running")])).toBe("");
    expect(finishedSince(seen, [task("a", "ok"), task("b", "running")])).toBe("Stop a: done");
    expect(finishedSince(seen, [task("a", "ok"), task("b", "error", "no space")])).toBe("Stop b: failed, no space");
    expect(finishedSince(seen, [task("b", "error", "no space")])).toBe("");
  });

  it("says nothing of a task it never saw running", () => {
    expect(finishedSince(new Map(), [task("a", "ok")])).toBe("");
  });
});
