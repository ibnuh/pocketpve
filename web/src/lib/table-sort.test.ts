import { expect, it } from "vitest";
import { sortRows } from "./table-sort.ts";

const by = (v: (string | number | undefined)[], dir: "asc" | "desc") => sortRows(v, (x) => x, dir);

it("sorts numbers by value and text the way people count", () => {
  expect(by([10, 9, 100], "asc")).toEqual([9, 10, 100]);
  expect(by(["vm-10", "VM-9", "vm-1"], "asc")).toEqual(["vm-1", "VM-9", "vm-10"]);
});

it("keeps rows without a value last in both directions", () => {
  expect(by([2, undefined, 1], "asc")).toEqual([1, 2, undefined]);
  expect(by([2, undefined, 1], "desc")).toEqual([2, 1, undefined]);
});

it("keeps the order of equal rows and does not touch the input", () => {
  const rows = [{ k: 1, n: "a" }, { k: 0, n: "b" }, { k: 1, n: "c" }];
  expect(sortRows(rows, (r) => r.k, "desc").map((r) => r.n)).toEqual(["a", "c", "b"]);
  expect(rows[0]?.n).toBe("a");
});
