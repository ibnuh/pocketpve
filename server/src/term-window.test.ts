import { afterEach, describe, expect, it, vi } from "vitest";
import { FIRST_WINDOW, MIN_WINDOW, createWindow } from "./term-window.ts";

/** A link and a page that draws, in steps of a millisecond. The program always has more to print. */
function flood(link: { rtt: number; rate: number; draw: number }) {
  let now = 1000;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const window = createWindow();
  const REPORT = 16 * 1024;
  const wire: { at: number; bytes: number }[] = [];
  const reports: { at: number; total: number }[] = [];
  let free = 0;
  let arrived = 0;
  let drawn = 0;
  let reported = 0;
  let sent = 0;
  window.drawn(0);
  /** Runs for `ms`; the share of what link and page could do, and how far behind the page is. */
  const run = (ms: number) => {
    const from = { now, drawn };
    const behind: number[] = [];
    while (now < from.now + ms) {
      now++;
      while (reports[0] && reports[0].at <= now) window.drawn(reports.shift()!.total);
      while (window.open()) {
        const bytes = Math.min(window.piece(), 64 * 1024); // the program's own pieces are no larger
        free = Math.max(free, now) + bytes / link.rate;
        wire.push({ at: free + link.rtt / 2, bytes });
        window.sent(bytes);
        sent += bytes;
      }
      window.hold();
      while (wire[0] && wire[0].at <= now) arrived += wire.shift()!.bytes;
      drawn = Math.min(arrived, drawn + link.draw);
      if (drawn - reported >= REPORT || (drawn === arrived && drawn > reported)) reports.push({ at: now + link.rtt / 2, total: (reported = drawn) });
      behind.push((sent - drawn) / Math.min(link.rate, link.draw));
    }
    const late = behind.slice(-Math.ceil(ms / 2)).sort((a, b) => a - b);
    return { used: (drawn - from.drawn) / ms / Math.min(link.rate, link.draw), behindMs: late[late.length >> 1]! };
  };
  return { window, run, link };
}

describe("output window", () => {
  afterEach(() => void vi.restoreAllMocks());

  // Bytes per ms: 125 is 1 Mbit/s.
  it.each([
    { rtt: 300, rate: 125, draw: 20_000 },
    { rtt: 120, rate: 1000, draw: 20_000 },
    { rtt: 120, rate: 6250, draw: 20_000 },
    { rtt: 10, rate: 12_500, draw: 20_000 },
    { rtt: 120, rate: 6250, draw: 1300 }, // a slow phone on a fast link
  ])("fills a link of $rate bytes/ms with a round trip of $rtt ms, and hardly queues", (link) => {
    const t = flood(link);
    t.run(3000);
    const { used, behindMs } = t.run(5000);
    expect(used).toBeGreaterThan(0.9);
    // Half a round trip on the way down and half for the report, and little more than a frame or two.
    expect(behindMs).toBeLessThan(link.rtt * 1.3 + 50 + MIN_WINDOW / Math.min(link.rate, link.draw) / 2);
  });

  it("finds its way when the network changes, in both directions", () => {
    const t = flood({ rtt: 10, rate: 6250, draw: 20_000 });
    t.run(3000);
    Object.assign(t.link, { rtt: 200, rate: 2500 });
    t.run(3000);
    expect(t.run(3000).used).toBeGreaterThan(0.85);
    Object.assign(t.link, { rtt: 20, rate: 12_500 });
    t.run(12_000);
    const back = t.run(3000);
    expect(back.used).toBeGreaterThan(0.85);
    expect(back.behindMs).toBeLessThan(80);
  });

  it.each([{ rtt: 120, rate: 1000 }, { rtt: 200, rate: 375 }, { rtt: 60, rate: 3000 }])("does not creep up with the queue it makes itself ($rtt ms, $rate bytes/ms)", (link) => {
    const t = flood({ ...link, draw: 20_000 });
    t.run(5000);
    // Half a round trip on the way, a piece and a half of room, and never more in a whole minute.
    for (let i = 0; i < 12; i++) expect(t.run(5000).behindMs).toBeLessThan(link.rtt / 2 + 85);
  });

  it("soon fills a fast link to somewhere far away", () => {
    const t = flood({ rtt: 300, rate: 6250, draw: 20_000 });
    t.run(3000); // four doublings, two round trips each
    expect(t.run(1000).used).toBeGreaterThan(0.9);
  });

  it("learns nothing from a program that prints little", () => {
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const window = createWindow();
    window.drawn(0);
    for (let total = 10; total < 2000; total += 10) {
      window.sent(10);
      now += 100;
      window.drawn(total);
    }
    expect(window.size()).toBe(FIRST_WINDOW);
  });
});
