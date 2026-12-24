import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import type { PveTask } from "./pve-types.ts";
import { appendLogRows, listedTask } from "./task-queries.ts";

describe("listedTask", () => {
  const upid = "UPID:pve:0001:0002:6720C000:vzstart:104:root@pam:";
  const running: PveTask = { upid, type: "vzstart", id: "104", node: "pve", starttime: 100 };
  const done: PveTask = { ...running, endtime: 103, status: "OK" };
  const other: PveTask = { ...done, upid: "other" };

  it("finds the row in any loaded list, and prefers one that saw the end", () => {
    const client = new QueryClient();
    expect(listedTask(upid, client)).toBeUndefined();
    client.setQueryData(["pve", "nodes", "pve", "tasks", upid, "status"], { status: "running" });
    client.setQueryData(["pve", "cluster", "tasks"], [other, running]);
    expect(listedTask(upid, client)).toEqual(running);
    client.setQueryData(["pve", "nodes", "pve", "tasks", "history", "all", null, "", "older"], { pages: [[other], [done]], pageParams: [50, 100] });
    expect(listedTask(upid, client)).toEqual(done);
    client.clear();
  });
});

describe("appendLogRows", () => {
  it("appends in order", () => {
    const lines: string[] = [];
    expect(appendLogRows(lines, [{ n: 1, t: "a" }, { n: 2, t: "b" }])).toBe(2);
    expect(appendLogRows(lines, [{ n: 3, t: "c" }])).toBe(1);
    expect(lines).toEqual(["a", "b", "c"]);
  });
  it("ignores overlap and an empty page", () => {
    const lines = ["a", "b"];
    expect(appendLogRows(lines, [{ n: 2, t: "b" }, { n: 3, t: "c" }])).toBe(1);
    expect(appendLogRows(lines, [])).toBe(0);
    expect(lines).toEqual(["a", "b", "c"]);
  });
  it("keeps the first line of a log that starts late and fills gaps", () => {
    const lines: string[] = [];
    appendLogRows(lines, [{ n: 1, t: "first" }]);
    appendLogRows(lines, [{ n: 4, t: "fourth" }]);
    expect(lines).toEqual(["first", "", "", "fourth"]);
  });
  it("skips malformed rows", () => {
    const lines: string[] = [];
    appendLogRows(lines, [{ n: 0, t: "x" }, { n: Number.NaN, t: "y" }, { n: 1, t: 5 as unknown as string }]);
    expect(lines).toEqual(["5"]);
  });
});
