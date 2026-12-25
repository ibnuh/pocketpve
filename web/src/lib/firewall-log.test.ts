import { describe, expect, it } from "vitest";
import {
  advanceTail,
  blockableSource,
  chainDirection,
  DEFAULT_FILTER,
  describePacket,
  holdNewer,
  LOG_CAP,
  matchesFilter,
  parseFwLog,
  parseFwLogLine,
  parseFwTime,
  pollStart,
  readTail,
  START_CURSOR,
} from "./firewall-log.ts";
import type { ReadLogPage } from "./firewall-log.ts";

// Lines in the documented `VMID LOGID CHAIN TIMESTAMP POLICY: PACKET_DETAILS` form, with
// the kernel's netfilter LOG fields; the logger lines are verbatim from a PVE 9.2 host.
const GUEST_POLICY_DROP =
  "9000 6 veth9000i0-IN 20/Nov/2026:10:01:30 +0800 policy DROP: IN=fwbr9000i0 OUT=fwbr9000i0 PHYSIN=fwln9000i0 PHYSOUT=veth9000i0 MAC=bc:24:11:00:00:01:52:54:00:12:34:56:08:00 SRC=203.0.113.7 DST=10.20.0.50 LEN=60 TOS=0x00 PREC=0x00 TTL=52 ID=40211 DF PROTO=TCP SPT=51544 DPT=22 SEQ=3120119181 ACK=0 WINDOW=64240 RES=0x00 SYN URGP=0";
const GUEST_RULE_ACCEPT =
  "101 6 tap101i0-IN 20/Nov/2026:10:02:11 +0800 ACCEPT: IN=fwbr101i0 OUT=fwbr101i0 PHYSIN=fwln101i0 PHYSOUT=tap101i0 MAC=bc:24:11:aa:bb:cc:52:54:00:12:34:56:08:00 SRC=10.20.0.20 DST=10.20.0.101 LEN=52 TOS=0x00 PREC=0x00 TTL=64 ID=0 DF PROTO=UDP SPT=5353 DPT=53 LEN=32";
const GUEST_REJECT_OUT =
  "101 4 tap101i0-OUT 20/Nov/2026:10:03:00 +0800 REJECT: IN=fwbr101i0 OUT=fwbr101i0 PHYSIN=tap101i0 PHYSOUT=fwln101i0 SRC=10.20.0.101 DST=10.0.0.5 LEN=60 PROTO=TCP SPT=40000 DPT=445 SYN URGP=0";
const HOST_ICMP =
  "0 6 PVEFW-HOST-IN 19/Nov/2026:23:59:59 -0500 DROP: IN=vmbr0 OUT= PHYSIN=eno1 MAC=aa:bb:cc:dd:ee:ff:11:22:33:44:55:66:08:00 SRC=198.51.100.9 DST=10.20.0.2 LEN=84 TOS=0x00 PREC=0x00 TTL=55 ID=1 DF PROTO=ICMP TYPE=8 CODE=0 ID=1234 SEQ=1";
const HOST_V6 =
  "0 6 PVEFW-HOST-IN 20/Nov/2026:10:05:00 +0000 policy REJECT: IN=vmbr0 OUT= MAC=33:33:00:00:00:01 SRC=2001:db8::7 DST=2001:db8::1 LEN=80 TC=0 HOPLIMIT=64 FLOWLBL=0 PROTO=TCP SPT=33000 DPT=8006 WINDOW=64800 SYN URGP=0";
const LOGGER_START = "0 5 - 20/Nov/2026:00:12:36 +0800 starting pvefw logger";
const LOGGER_TERM = "0 5 - 20/Nov/2026:07:38:18 +0800 received terminate request (signal)";

describe("parseFwTime", () => {
  it("applies the zone", () => {
    expect(parseFwTime("20/Nov/2026:10:01:30", "+0800")).toBe(Date.UTC(2026, 10, 20, 2, 1, 30));
    expect(parseFwTime("19/Nov/2026:23:59:59", "-0500")).toBe(Date.UTC(2026, 10, 20, 4, 59, 59));
  });
  it("rejects nonsense", () => {
    expect(parseFwTime("20/Foo/2026:10:01:30", "+0800")).toBeUndefined();
    expect(parseFwTime("20/Nov/2026:10:01:30", "CET")).toBeUndefined();
  });
});

describe("parseFwLogLine", () => {
  it("reads a guest policy drop", () => {
    const l = parseFwLogLine({ n: 7, t: GUEST_POLICY_DROP });
    expect(l).toMatchObject({
      n: 7,
      vmid: 9000,
      level: 6,
      chain: "veth9000i0-IN",
      time: Date.UTC(2026, 10, 20, 2, 1, 30),
      action: "DROP",
      policy: true,
      direction: "in",
      proto: "tcp",
      src: "203.0.113.7",
      dst: "10.20.0.50",
      spt: 51544,
      dpt: 22,
      inIf: "fwbr9000i0",
      message: undefined,
    });
  });
  it("reads a rule accept over UDP and keeps the first LEN", () => {
    const l = parseFwLogLine({ n: 1, t: GUEST_RULE_ACCEPT });
    expect(l).toMatchObject({ vmid: 101, action: "ACCEPT", policy: false, direction: "in", proto: "udp", spt: 5353, dpt: 53 });
  });
  it("reads outgoing rejects", () => {
    const l = parseFwLogLine({ n: 2, t: GUEST_REJECT_OUT });
    expect(l).toMatchObject({ level: 4, action: "REJECT", direction: "out", dpt: 445, src: "10.20.0.101" });
  });
  it("reads ICMP without ports, with the type", () => {
    const l = parseFwLogLine({ n: 3, t: HOST_ICMP });
    expect(l).toMatchObject({ vmid: 0, proto: "icmp", icmpType: 8, spt: undefined, dpt: undefined, outIf: undefined, src: "198.51.100.9" });
    expect(describePacket(l)).toBe("icmp type 8");
  });
  it("reads IPv6", () => {
    const l = parseFwLogLine({ n: 4, t: HOST_V6 });
    expect(l).toMatchObject({ src: "2001:db8::7", dst: "2001:db8::1", proto: "tcp", dpt: 8006, policy: true, action: "REJECT", time: Date.UTC(2026, 10, 20, 10, 5) });
  });
  it("keeps logger lines as messages", () => {
    const a = parseFwLogLine({ n: 1, t: LOGGER_START });
    expect(a).toMatchObject({ vmid: 0, level: 5, chain: undefined, action: undefined, message: "starting pvefw logger" });
    const b = parseFwLogLine({ n: 2, t: LOGGER_TERM });
    expect(b.action).toBeUndefined();
    expect(b.message).toBe("received terminate request (signal)");
  });
  it("keeps anything unparseable as raw text", () => {
    const l = parseFwLogLine({ n: 9, t: "garbage line" });
    expect(l).toMatchObject({ n: 9, raw: "garbage line", message: "garbage line", vmid: undefined, action: undefined });
  });
});

describe("parseFwLog", () => {
  it("drops the empty-log placeholder", () => {
    expect(parseFwLog([{ n: 1, t: "no content" }])).toEqual([]);
    expect(parseFwLog(undefined)).toEqual([]);
    expect(parseFwLog([{ n: 1, t: LOGGER_START }, { n: 2, t: GUEST_POLICY_DROP }]).map((l) => l.n)).toEqual([1, 2]);
  });
});

describe("chainDirection", () => {
  it("reads the suffix", () => {
    expect(chainDirection("tap101i0-IN")).toBe("in");
    expect(chainDirection("PVEFW-HOST-OUT")).toBe("out");
    expect(chainDirection("PVEFW-FORWARD")).toBe("forward");
    expect(chainDirection("PVEFW-smurflog")).toBeUndefined();
    expect(chainDirection(undefined)).toBeUndefined();
  });
});

describe("holdNewer", () => {
  const rows = (...ns: number[]) => ns.map((n) => ({ n }));
  it("shows everything without a hold", () => {
    const list = rows(5, 4, 3);
    expect(holdNewer(list, undefined)).toEqual({ lines: list, pending: 0 });
  });
  it("keeps the same array when nothing newer arrived", () => {
    const list = rows(5, 4, 3);
    expect(holdNewer(list, 5).lines).toBe(list);
    expect(holdNewer(list, 7)).toEqual({ lines: list, pending: 0 });
  });
  it("holds back the lines newer than the hold and counts them", () => {
    expect(holdNewer(rows(9, 8, 6, 5, 4), 5)).toEqual({ lines: rows(5, 4), pending: 3 });
  });
  it("counts only filtered lines: the hold is a line number, not a position", () => {
    // 6 and 7 were filtered out; 5 was the newest line when the reader scrolled away.
    expect(holdNewer(rows(9, 8, 4, 2), 5)).toEqual({ lines: rows(4, 2), pending: 2 });
  });
  it("does not hold when only new lines match: there is nothing older on screen", () => {
    expect(holdNewer(rows(9, 8), 5)).toEqual({ lines: rows(9, 8), pending: 0 });
  });
});

describe("matchesFilter", () => {
  const lines = parseFwLog([LOGGER_START, GUEST_POLICY_DROP, GUEST_RULE_ACCEPT, GUEST_REJECT_OUT, HOST_ICMP].map((t, i) => ({ n: i + 1, t })));
  const pick = (f: Partial<typeof DEFAULT_FILTER>) => lines.filter((l) => matchesFilter(l, { ...DEFAULT_FILTER, ...f })).map((l) => l.n);
  it("hides logger lines by default", () => {
    expect(pick({})).toEqual([2, 3, 4, 5]);
    expect(pick({ packetsOnly: false })).toEqual([1, 2, 3, 4, 5]);
  });
  it("filters by action and direction", () => {
    expect(pick({ action: "blocked" })).toEqual([2, 4, 5]);
    expect(pick({ action: "ACCEPT" })).toEqual([3]);
    expect(pick({ direction: "out" })).toEqual([4]);
    expect(pick({ action: "DROP", direction: "in" })).toEqual([2, 5]);
  });
  it("matches all words", () => {
    expect(pick({ q: "203.0.113.7" })).toEqual([2]);
    expect(pick({ q: "tcp 445" })).toEqual([4]);
    expect(pick({ q: "udp nothing" })).toEqual([]);
  });
});

describe("blockableSource", () => {
  it("offers the source of incoming packets only", () => {
    expect(blockableSource(parseFwLogLine({ n: 1, t: GUEST_POLICY_DROP }))).toBe("203.0.113.7");
    expect(blockableSource(parseFwLogLine({ n: 1, t: GUEST_REJECT_OUT }))).toBeUndefined();
    expect(blockableSource(parseFwLogLine({ n: 1, t: LOGGER_START }))).toBeUndefined();
  });
});

describe("tail paging", () => {
  it("starts at 0 and continues one line back", () => {
    expect(pollStart(START_CURSOR)).toBe(0);
    const first = advanceTail(START_CURSOR, [
      { n: 1, t: "a" },
      { n: 2, t: "b" },
    ]);
    expect(first.reset).toBe(false);
    if (first.reset) return;
    expect(first.fresh.map((r) => r.n)).toEqual([1, 2]);
    expect(pollStart(first.cursor)).toBe(1);
    const next = advanceTail(first.cursor, [
      { n: 2, t: "b" },
      { n: 3, t: "c" },
    ]);
    expect(next).toEqual({ reset: false, fresh: [{ n: 3, t: "c" }], cursor: { lastN: 3, lastText: "c" } });
  });
  it("keeps the cursor when nothing is new", () => {
    const c = { lastN: 2, lastText: "b" };
    expect(advanceTail(c, [{ n: 2, t: "b" }])).toEqual({ reset: false, fresh: [], cursor: c });
  });
  it("resets when the file was rotated", () => {
    const c = { lastN: 2, lastText: "b" };
    expect(advanceTail(c, [])).toEqual({ reset: true });
    expect(advanceTail(c, [{ n: 1, t: "no content" }])).toEqual({ reset: true });
    expect(advanceTail(c, [{ n: 2, t: "other" }])).toEqual({ reset: true });
  });
  it("ignores the empty-log placeholder on the first read", () => {
    expect(advanceTail(START_CURSOR, [{ n: 1, t: "no content" }])).toEqual({ reset: false, fresh: [], cursor: START_CURSOR });
  });
});

describe("readTail", () => {
  const file = (n: number, name = "a") => Array.from({ length: n }, (_, i) => `${name}${i + 1}`);
  /** Answers like Proxmox. `next`: the log at each later read, to change it between two. */
  function log(lines: string[], { total = true, next = [] as string[][] } = {}) {
    const starts: number[] = [];
    const read: ReadLogPage = async (start, limit) => {
      const now = (starts.length > 0 && next[starts.length - 1]) || (starts.length > next.length && next.at(-1)) || lines;
      starts.push(start);
      const data = now.length ? now.slice(start, start + limit).map((t, i) => ({ n: start + i + 1, t })) : [{ n: 1, t: "no content" }];
      return { data, total: total ? now.length || 1 : undefined };
    };
    return { starts, read };
  }
  const texts = (r: { fresh: { t: string }[] }) => r.fresh.map((x) => x.t);

  it.each([
    [0, 1, 1],
    [400, 1, 1],
    [500, 2, 2],
    [501, 2, 2],
    [2000, 2, 2],
    [20_000, 2, 11],
  ])("reads the end of %i lines in %i reads, or %i without a total", async (n, reads, without) => {
    const lines = file(n);
    for (const [total, expected] of [[true, reads], [false, without]] as const) {
      const l = log(lines, { total });
      const r = await readTail(l.read, START_CURSOR);
      expect(texts(r)).toEqual(lines.slice(-LOG_CAP));
      expect(r.cursor.lastN).toBe(n);
      expect(l.starts).toHaveLength(expected);
    }
  });

  it("reads the end of 50,000 lines in 2 reads, and stops near 20,000 without a total", async () => {
    const lines = file(50_000);
    const l = log(lines);
    expect(texts(await readTail(l.read, START_CURSOR))).toEqual(lines.slice(-LOG_CAP));
    expect(l.starts).toEqual([0, 48_500]);
    const blind = log(lines, { total: false });
    const r = await readTail(blind.read, START_CURSOR);
    expect(blind.starts).toHaveLength(11);
    expect(r.cursor.lastN).toBe(20_490);
    expect(r.fresh).toHaveLength(LOG_CAP);
  });

  it.each([1, 500, 5000])("has no gap when %i lines arrive between the reads", async (more) => {
    const later = [...file(20_000), ...file(more, "b")];
    const r = await readTail(log(file(20_000), { next: [later] }).read, START_CURSOR);
    expect(texts(r)).toEqual(later.slice(-LOG_CAP));
  });

  it("starts over once, without skipping, when the log is rotated before the second read", async () => {
    const l = log(file(20_000), { next: [file(30, "b"), file(9000, "b")] });
    const r = await readTail(l.read, START_CURSOR);
    expect(l.starts).toEqual([0, 18_500, 0, 1999, 3998, 5997, 7996]);
    expect(texts(r)).toEqual(file(9000, "b").slice(-LOG_CAP));
    // Also when the second read overlaps the first.
    expect(texts(await readTail(log(file(1200), { next: [file(30, "b")] }).read, START_CURSOR))).toEqual(file(30, "b"));
    // Nothing logged since: that log is empty.
    expect((await readTail(log(file(20_000), { next: [[]] }).read, START_CURSOR)).fresh).toEqual([]);
  });

  it("keeps lines to show when the log is rotated at any later read", async () => {
    for (let at = 1; at < 12; at++) {
      const next = [...Array<string[]>(at - 1).fill(file(50_000)), file(30, "b")];
      const r = await readTail(log(file(50_000), { total: false, next }).read, START_CURSOR);
      expect(texts(r)).toEqual(at < 11 ? file(30, "b") : file(20_490).slice(-LOG_CAP));
    }
  });

  it("follows: new lines, a long absence, a rotation", async () => {
    const lines = file(20_000);
    const { cursor } = await readTail(log(lines).read, START_CURSOR);
    const follow = async (now: string[]) => {
      const l = log(now);
      const r = await readTail(l.read, cursor);
      return { replace: r.replace, texts: texts(r), starts: l.starts };
    };
    expect(await follow(lines)).toEqual({ replace: false, texts: [], starts: [19_999] });
    const more = file(9000, "b");
    expect(await follow([...lines, ...more.slice(0, 3)])).toEqual({ replace: false, texts: ["b1", "b2", "b3"], starts: [19_999] });
    expect(await follow([...lines, ...more])).toEqual({ replace: true, texts: more.slice(-LOG_CAP), starts: [19_999, 27_500] });
    expect(await follow(file(12, "b"))).toEqual({ replace: true, texts: file(12, "b"), starts: [19_999, 0] });
    const longer = file(30_000, "b");
    expect(await follow(longer)).toEqual({ replace: true, texts: longer.slice(-LOG_CAP), starts: [19_999, 0, 28_500] });
  });

  it("pages when the total is wrong", async () => {
    const l = log(file(3000));
    const r = await readTail(async (start, limit) => ({ ...(await l.read(start, limit)), total: 90_000 }), START_CURSOR);
    expect(texts(r)).toEqual(file(3000).slice(-LOG_CAP));
  });
});
