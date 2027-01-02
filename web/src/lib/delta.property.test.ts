// What the server says changed, put into what the app still has, is what the server has now.
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createTracker } from "../../../server/src/delta.ts";
import { applyPatch } from "./delta.ts";

const wire = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/** Few keys and values, so that equal parts, and changes of one of them, are common. */
const { json } = fc.letrec((tie) => ({
  leaf: fc.oneof(fc.constantFrom(null, true, 0, 1, 0.5, "", "a"), fc.constant([]), fc.constant({})),
  json: fc.oneof(
    { maxDepth: 4, depthSize: "small" },
    tie("leaf"),
    fc.array(tie("json"), { maxLength: 4 }),
    fc.dictionary(fc.constantFrom("id", "cpu", "mem", "0", "1", "constructor"), tie("json"), { maxKeys: 4 }),
  ),
}));

const row = fc.record({ id: fc.integer({ min: 0, max: 5 }).map(String), cpu: fc.integer({ min: 0, max: 2 }), lock: fc.option(fc.constant("backup"), { nil: undefined }) });
const rows = fc.uniqueArray(row, { selector: (r) => r.id, maxLength: 6 });

/** Every value read, each told to an app that has any of those before it. */
function follow(values: unknown[], key?: string) {
  const tracker = createTracker(key);
  const before: { tag: string; value: unknown }[] = [];
  for (const value of values) {
    tracker.take(value);
    for (const old of before) {
      const since = tracker.known(old.tag);
      if (since === undefined) continue;
      const text = JSON.stringify(old.value);
      const now = since === tracker.version ? old.value : applyPatch(old.value, wire(tracker.patch(since)));
      expect(now).toEqual(wire(tracker.value));
      // React compares with the old one: it must still be the old one.
      expect(JSON.stringify(old.value)).toBe(text);
    }
    before.push({ tag: tracker.tag, value: wire(tracker.value) });
  }
  return before;
}

describe("a patch (property)", () => {
  it("turns any earlier value into the current one", () => {
    return fc.assert(
      fc.property(fc.array(json, { minLength: 2, maxLength: 6 }), (values) => {
        const seen = follow(values.map(wire));
        seen.forEach((s, i) => expect(s.value).toEqual(wire(values[i])));
      }),
      { numRuns: 1000 },
    );
  });

  it("does so for lists of rows, and has every row whatever the order", () => {
    const byId = (list: unknown) => [...(list as { id: string }[])].sort((a, b) => a.id.localeCompare(b.id));
    return fc.assert(
      fc.property(fc.array(rows, { minLength: 2, maxLength: 6 }), (values) => {
        const seen = follow(values.map(wire), "id");
        seen.forEach((s, i) => expect(byId(s.value)).toEqual(byId(wire(values[i]))));
      }),
      { numRuns: 1000 },
    );
  });

  it("does so for lists that repeat a row, or have some without a name", () => {
    const loose = fc.array(fc.record({ id: fc.constantFrom("a", "b", "c", "d"), cpu: fc.integer({ min: 0, max: 2 }) }, { requiredKeys: ["cpu"] }), { maxLength: 4 });
    const sorted = (list: unknown) => (list as unknown[]).map((r) => JSON.stringify(Object.entries(r as object).sort())).sort();
    return fc.assert(
      fc.property(fc.array(loose, { minLength: 2, maxLength: 6 }), (values) => {
        const seen = follow(values.map(wire), "id");
        seen.forEach((s, i) => expect(sorted(s.value)).toEqual(sorted(values[i])));
      }),
      { numRuns: 2000 },
    );
  });

  it("is never more than the other fields beside one called __proto__", () => {
    const seen = follow([JSON.parse('{"__proto__":{"a":1},"z":1}'), JSON.parse('{"__proto__":{"a":2},"z":2}')]);
    expect(seen.map((s) => JSON.stringify(s.value))).toEqual(['{"z":1}', '{"z":2}']);
  });

  it("is not needed when only the order of rows and keys changed", () => {
    return fc.assert(
      fc.property(rows.chain((list) => fc.tuple(fc.constant(list), fc.shuffledSubarray(list, { minLength: list.length }))), ([list, shuffled]) => {
        const tracker = createTracker("id");
        tracker.take(wire(list));
        const { tag } = tracker;
        tracker.take(wire(shuffled.map((r) => Object.fromEntries(Object.entries(r).reverse()))));
        expect(tracker.tag).toBe(tag);
      }),
    );
  });
});
