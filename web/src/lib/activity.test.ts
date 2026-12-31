import { afterEach, describe, expect, it, vi } from "vitest";
import { dayLabel, groupByDay, isActivityKind, newSince, withNew, type ActivityEvent, type ActivityPage } from "./activity.ts";

describe("activity helpers", () => {
  it("groups newest-first events by local day", () => {
    const noon = new Date(2026, 10, 20, 12).getTime();
    const days = groupByDay([{ ts: noon + 1000 }, { ts: noon }, { ts: noon - 86_400_000 }, { ts: noon - 2 * 86_400_000 }]);
    expect(days.map((d) => d.events.length)).toEqual([2, 1, 1]);
    expect(dayLabel(days[0]!.first, noon)).toBe("Today");
    expect(dayLabel(days[1]!.first, noon)).toBe("Yesterday");
  });
  it("knows the filter kinds", () => {
    expect(isActivityKind("auth")).toBe(true);
    expect(isActivityKind("toString")).toBe(false);
    expect(isActivityKind(null)).toBe(false);
  });
});

describe("dayLabel around a clock change", () => {
  afterEach(() => vi.unstubAllEnvs());
  it.each([
    // The night after the 23-hour day, and the evening of the 25-hour one.
    ["spring", new Date(Date.UTC(2026, 2, 29, 22, 30)), Date.UTC(2026, 2, 29, 10)],
    ["autumn", new Date(Date.UTC(2026, 9, 25, 22, 30)), Date.UTC(2026, 9, 24, 10)],
  ])("names yesterday by the calendar (%s)", (_, now, then) => {
    vi.stubEnv("TZ", "Europe/Berlin");
    expect(dayLabel(then, now.getTime())).toBe("Yesterday");
  });
});

describe("newSince", () => {
  /** A log of events 1 to `n`, answering as /api/activity does; `asked` lists the limits asked for. */
  const log = (n: number) => {
    const asked: number[] = [];
    const get = async (before: number | undefined, limit: number): Promise<ActivityPage> => {
      asked.push(limit);
      const all = Array.from({ length: n }, (_, i) => ({ id: n - i }) as ActivityEvent).filter((e) => e.id < (before ?? Infinity));
      const events = all.slice(0, limit);
      return { enabled: true, events, nextBefore: all.length > limit ? events.at(-1)!.id : null };
    };
    return { get, asked };
  };
  const ids = (events: ActivityEvent[]) => events.map((e) => e.id);
  const span = (from: number, to: number) => Array.from({ length: from - to + 1 }, (_, i) => from - i);

  it("asks for one event when nothing is new", async () => {
    const l = log(300);
    expect(await newSince(300, true, l.get)).toBeNull();
    expect(l.asked).toEqual([1]);
  });

  it("returns exactly the newer events, over several pages", async () => {
    const l = log(420);
    const found = await newSince(300, true, l.get);
    expect(found && "add" in found && ids(found.add)).toEqual(span(420, 301));
    expect(l.asked).toEqual([1, 50, 50, 50]);
  });

  it("starts over when too much is new, or the log is not the one that was read", async () => {
    for (const [n, newest] of [[1000, 300], [20, 300], [30, 0]] as const) {
      const found = await newSince(newest, true, log(n).get);
      expect(found && "restart" in found && found.restart.events[0]!.id).toBe(n);
    }
  });

  it("puts them on top once, and leaves where older pages start", () => {
    const page = (events: number[], nextBefore: number | null): ActivityPage => ({ enabled: true, events: events.map((id) => ({ id }) as ActivityEvent), nextBefore });
    const data = { pages: [page([4, 3], 3), page([2, 1], null)], pageParams: [null, 3] };
    const next = withNew(data, page([6, 5, 4], 4).events);
    expect(next.pages.map((p) => [ids(p.events), p.nextBefore])).toEqual([[[6, 5, 4, 3], 3], [[2, 1], null]]);
    expect(next.pageParams).toEqual([null, 3]);
  });
});
