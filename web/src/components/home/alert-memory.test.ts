import { describe, expect, it } from "vitest";
import type { HostSummary } from "../../lib/overview.ts";
import { nextAlertCounts, parseAlertCounts } from "./alert-memory.ts";

const host = (id: string, open?: number) => ({ id, ...(open === undefined ? {} : { alerts: { open, critical: 0, items: [] } }) }) as unknown as HostSummary;

describe("remembered alert counts", () => {
  it("drops whatever is not a positive whole number", () => {
    expect(parseAlertCounts('{"a":2,"b":0,"c":"3","d":1.5}')).toEqual({ a: 2 });
    expect(parseAlertCounts("nonsense")).toEqual({});
    expect(parseAlertCounts(null)).toEqual({});
  });

  it("takes the new numbers, keeps those of a silent host and forgets removed hosts", () => {
    expect(nextAlertCounts({ a: 1, b: 4, gone: 2 }, [host("a", 0), host("b"), host("c", 3)])).toEqual({ b: 4, c: 3 });
  });
});
