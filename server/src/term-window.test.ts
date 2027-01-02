import { afterEach, describe, expect, it, vi } from "vitest";
import { FIRST_WINDOW, MIN_WINDOW, createWindow } from "./term-window.ts";

/** A link and a page that draws, in steps of a millisecond. The program always has more to print. */
function flood(link: { rtt: number; rate: number; draw: number; batch?: number; jitter?: number }) {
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
  /** Nothing moves between these two times, in either direction: what is due then comes after it. */
  let pause = { from: 0, to: 0 };
  const due = (at: number) => (at >= pause.from && at < pause.to ? pause.to : at);
  /** A phone's uplink may have its turn only every `batch` ms. */
  const uplink = (at: number) => (link.batch ? Math.ceil(at / link.batch) * link.batch : at);
  /** Up to `jitter` ms late, the same in every run, and never out of order. */
  let seed = 7919;
  let latest = 0;
  const late = () => ((seed = (seed * 16_807) % 2_147_483_647) / 2_147_483_647) * (link.jitter ?? 0);
  const send = (bytes: number) => {
    free = Math.max(free, due(now)) + bytes / link.rate;
    wire.push({ at: due(free + link.rtt / 2 + late()), bytes });
    window.sent(bytes);
    sent += bytes;
  };
  /** Runs for `ms`; the share of what link and page could do, and how far behind the page is. */
  const run = (ms: number, printing = true) => {
    const from = { now, drawn };
    const behind: number[] = [];
    let most = 0;
    while (now < from.now + ms) {
      now++;
      while (reports[0] && reports[0].at <= now) window.drawn(reports.shift()!.total);
      while (printing && window.open()) send(Math.min(window.piece(), 64 * 1024)); // the program's own pieces are no larger
      if (printing) window.hold();
      while (wire[0] && wire[0].at <= now) arrived += wire.shift()!.bytes;
      drawn = Math.min(arrived, drawn + link.draw);
      if (drawn - reported >= REPORT || (drawn === arrived && drawn > reported)) reports.push({ at: (latest = Math.max(latest, uplink(due(now + link.rtt / 2 + late())))), total: (reported = drawn) });
      most = Math.max(most, sent - drawn);
      behind.push((sent - drawn) / Math.min(link.rate, link.draw));
    }
    const second = behind.slice(-Math.ceil(ms / 2)).sort((a, b) => a - b);
    return { used: (drawn - from.drawn) / ms / Math.min(link.rate, link.draw), behindMs: second[second.length >> 1]!, most };
  };
  const pauseFor = (ms: number, after = 0) => void (pause = { from: now + after, to: now + after + ms });
  return { window, run, link, send, pauseFor };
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
    // Half a round trip on the way, a piece and a half of room, half a piece that is rounded up, and
    // never more in a whole minute.
    for (let i = 0; i < 12; i++) expect(t.run(5000).behindMs).toBeLessThan(link.rtt / 2 + 85 + 17);
  });

  it("soon fills a fast link to somewhere far away", () => {
    const t = flood({ rtt: 300, rate: 6250, draw: 20_000 });
    t.run(3000); // four doublings, two round trips each
    expect(t.run(1000).used).toBeGreaterThan(0.9);
  });

  describe.each([{ rtt: 120, rate: 1000 }, { rtt: 60, rate: 3000 }, { rtt: 10, rate: 12_500 }])("when the radio pauses ($rtt ms, $rate bytes/ms)", (link) => {
    /** The most that is ever underway on this link without a pause, and a little. */
    const usual = () => flood({ ...link, draw: 20_000 }).run(15_000).most * 1.5;

    it("does not take the pause for the link, whenever it comes", () => {
      const limit = usual();
      for (let at = 500; at < 13_000; at += 250)
        for (const ms of [300, 2000]) {
          const t = flood({ ...link, draw: 20_000 });
          t.run(at);
          t.pauseFor(ms);
          expect(t.run(ms + 3000).most, `${ms} ms at ${at}`).toBeLessThan(limit);
          expect(t.run(3000).used, `${ms} ms at ${at}`).toBeGreaterThan(0.9);
        }
    });

    it("nor one at the start of the next flood, or before a lone character", () => {
      const limit = usual();
      for (const idle of [1000, 12_000])
        for (const ms of [300, 1000, 2000, 5000]) {
          const t = flood({ ...link, draw: 20_000 });
          t.run(4000);
          t.run(idle, false);
          t.pauseFor(ms);
          expect(t.run(ms + 3000).most, `flood, ${ms} ms after ${idle}`).toBeLessThan(limit);

          const lone = flood({ ...link, draw: 20_000 });
          lone.run(4000);
          lone.run(idle, false);
          lone.pauseFor(ms);
          lone.send(1);
          lone.run(ms + 1000, false);
          expect(lone.run(3000).most, `character, ${ms} ms after ${idle}`).toBeLessThan(limit);
        }
    });

    it("nor one right after connecting", () => {
      const limit = usual();
      const t = flood({ ...link, draw: 20_000 });
      t.pauseFor(5000);
      t.send(20);
      t.run(6000, false);
      expect(t.run(5000).most).toBeLessThan(limit);
    });

    it("but follows a link that stays slower, also after a pause", () => {
      for (let at = 1000; at < 13_000; at += 500) {
        const t = flood({ ...link, draw: 20_000 });
        t.run(at);
        t.pauseFor(1000);
        Object.assign(t.link, { rtt: link.rtt * 4 });
        t.run(1000 + link.rtt * 4 * 15);
        expect(t.run(3000).used, `at ${at}`).toBeGreaterThan(0.9);
      }
    });
  });

  it.each([{ rtt: 200, rate: 375 }, { rtt: 120, rate: 1000 }, { rtt: 60, rate: 3000 }, { rtt: 120, rate: 6250 }, { rtt: 10, rate: 12_500 }])("fills an unsteady link after someone has typed ($rtt ms, $rate bytes/ms)", (link) => {
    const t = flood({ ...link, draw: 20_000, jitter: 10 });
    const type = () => (t.send(1), t.run(link.rtt + 150, false));
    for (let i = 0; i < 8; i++) type(); // a character crosses the link sooner than a piece of a flood
    let used = 0;
    const floods = 8;
    for (let i = 0; i < floods; i++) {
      t.run(1500);
      used += t.run(1500).used / floods;
      t.run(600 + link.rtt, false);
      type();
    }
    expect(used).toBeGreaterThan(0.94);
  });

  it.each([{ rtt: 120, rate: 1000, batch: 30 }, { rtt: 60, rate: 3000, batch: 15 }, { rtt: 20, rate: 6250, batch: 15 }])("is not led astray by reports that come in bunches ($rtt ms, every $batch ms)", (link) => {
    const t = flood({ ...link, draw: 20_000 });
    t.run(5000);
    const { used, most } = t.run(30_000);
    expect(used).toBeGreaterThan(0.95);
    expect(most / link.rate).toBeLessThan((link.rtt + link.batch) * 1.3 + 50 + 17);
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
