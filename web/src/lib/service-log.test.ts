import { describe, expect, it } from "vitest";
import { START_CURSOR } from "./firewall-log.ts";
import type { ReadLogPage, TailCursor } from "./firewall-log.ts";
import { LOG_KEPT, SERVICE_TAIL, readServiceLog } from "./node-queries.ts";

/** A journal as Proxmox pages it (PVE::Tools dump_journal): lines `from`..`to` still in the period,
 *  numbered from 1 whichever is the first. Every read is one journalctl run over all of them. */
function journal(to: number, { total }: { total?: (real: number) => number | undefined } = {}) {
  const j = { from: 1, to, before: (_run: number) => {}, empty: "-- No entries --" };
  const starts: number[] = [];
  const read: ReadLogPage = async (start, limit) => {
    starts.push(start);
    if (starts.length > 100) throw new Error("endless");
    j.before(starts.length);
    const lines = Math.max(0, j.to - j.from + 1);
    const data = lines
      ? Array.from({ length: Math.max(0, Math.min(limit, lines - start)) }, (_, i) => ({ n: start + i + 1, t: `line ${j.from + start + i}` }))
      : start === 0 ? [{ n: 1, t: j.empty }] : [];
    const real = lines || 1;
    return { data, total: total ? total(real) : real };
  };
  return { j, starts, read, open: () => readServiceLog(read, START_CURSOR), follow: (c: TailCursor) => ((starts.length = 0), readServiceLog(read, c)) };
}
const lines = (from: number, to: number) => Array.from({ length: Math.max(0, to - from + 1) }, (_, i) => `line ${from + i}`);
const texts = (r: { fresh: { t: string }[] }) => r.fresh.map((x) => x.t);
const last = (to: number, count = SERVICE_TAIL) => lines(Math.max(1, to - count + 1), to);

describe("a service's log", () => {
  it.each([
    [1, 1, 1], [300, 1, 1], [4999, 1, 1], [5000, 2, 2], [5001, 2, 2], [5200, 2, 2], [5201, 2, 2],
    [12_000, 2, 3], [39_000, 2, 8], [40_000, 2, 8], [90_000, 2, 8],
  ])("of %i lines opens on the newest in %i runs of journalctl (%i without a total)", async (to, runs, blind) => {
    const l = journal(to);
    const r = await l.open();
    expect(texts(r)).toEqual(last(to));
    expect([r.cursor.lastN, r.replace, r.short, l.starts.length]).toEqual([to, true, false, runs]);

    const b = journal(to, { total: () => undefined });
    const s = await b.open();
    expect(b.starts).toHaveLength(blind);
    // Then the newest lines are out of reach, and it says so.
    expect(s.short).toBe(to >= 40_000);
    if (!s.short) expect(texts(s)).toEqual(last(to));
  });

  it("without a line is empty, whichever words stand for that, and shows what comes", async () => {
    for (const empty of ["-- No entries --", "no content"]) {
      const l = journal(0);
      l.j.empty = empty;
      const r = await l.open();
      expect([r.fresh, r.short, l.starts.length]).toEqual([[], false, 1]);
      l.j.to = 2;
      expect(texts(await l.follow(r.cursor))).toEqual(["line 1", "line 2"]);
    }
  });

  it.each([1, 200, 4800, 5000, 11_000])("has no gap and nothing twice when %i lines arrive before the second read", async (more) => {
    const l = journal(20_000);
    l.j.before = (run) => run === 2 && (l.j.to += more);
    const r = await l.open();
    expect(texts(r)).toEqual(last(20_000 + more));
    expect(r.short).toBe(false);
  });

  it("of a service that logs faster than it is read ends, and says that newer lines exist", async () => {
    const l = journal(20_000);
    l.j.before = () => (l.j.to += 6000);
    const r = await l.open();
    expect(r.short).toBe(true);
    expect(l.starts.length).toBeLessThanOrEqual(8);
    expect(r.fresh).toHaveLength(SERVICE_TAIL);
  });

  it.each([0, 7, 4999, 5000, 11_900, 12_100, 13_000, 9_000_000])("reads on or again when the total says %i of 12,000 lines", async (says) => {
    const l = journal(12_000, { total: () => says });
    const r = await l.open();
    expect(texts(r).at(-1)).toBe("line 12000");
    expect(texts(r)).toEqual(lines(12_000 - r.fresh.length + 1, 12_000));
    expect(l.starts.length).toBeLessThanOrEqual(5);
  });

  it.each([1, 150, 5000, 19_999])("shows its real end when the oldest %i lines go before the second read", async (gone) => {
    const l = journal(20_000);
    l.j.before = (run) => run === 2 && (l.j.from += gone);
    const r = await l.open();
    const shown = texts(r);
    expect(shown.length).toBeGreaterThan(0);
    expect(shown).toEqual(last(20_000, shown.length));
    expect(r.short).toBe(false);
  });

  it("goes on after the period's start moved while it was followed", async () => {
    for (const [gone, more] of [[1, 0], [1, 1], [500, 700], [5, 9000], [19_990, 0], [20_000, 0], [20_000, 30]] as const) {
      const l = journal(20_000);
      const { cursor } = await l.open();
      l.j.from += gone;
      l.j.to += more;
      const r = await l.follow(cursor);
      expect(r.replace, `${gone} gone, ${more} new`).toBe(true);
      expect(texts(r).at(-1)).toBe(l.j.to >= l.j.from ? `line ${l.j.to}` : undefined);
      expect(texts(r)).toEqual(last(l.j.to, r.fresh.length));
      expect(r.cursor.lastN).toBe(Math.max(0, l.j.to - l.j.from + 1));
      expect(l.starts.length).toBeLessThanOrEqual(4);
    }
  });

  it("follows in one run, and has no hole after a long pause", async () => {
    const l = journal(3000);
    const { cursor } = await l.open();
    expect(await l.follow(cursor)).toEqual({ fresh: [], cursor, replace: false, short: false });
    l.j.to = 3003;
    const three = await l.follow(cursor);
    expect([texts(three), three.replace, l.starts]).toEqual([lines(3001, 3003), false, [2999]]);
    for (const to of [3800, 60_000]) {
      l.j.to = to;
      const r = await l.follow(cursor);
      const kept = [...(r.replace ? [] : lines(2801, 3000)), ...texts(r)].slice(-LOG_KEPT);
      expect(kept).toEqual(last(to, LOG_KEPT));
      expect(l.starts.length).toBeLessThanOrEqual(2);
    }
  });
});
