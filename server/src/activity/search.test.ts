/** The search through the log's text against the plain way: every file parsed whole. */
import { readdirSync, readFileSync } from "node:fs";
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fc from "fast-check";
import { parseAst } from "vite";
import { SUMMARY_WORDS, summarise } from "./describe.ts";
import { ACTIVITY_FILE, ActivityLog, type ActivityQuery } from "./log.ts";
import { eachEvent, marksOf, matcher, parseLine, type ActivityFilter } from "./search.ts";
import { ACTIVITY_KINDS, type ActivityEvent } from "./types.ts";

const SOURCE = readFileSync(new URL("./describe.ts", import.meta.url), "utf8");
const ACTIONS = [...new Set([...SOURCE.matchAll(/"([a-z-]+(?:\.[a-z-]+)?)"/g)].map((m) => m[1]!)), "service.restart", "pve.write"];

const text = fc.oneof(
  fc.constantFrom("web", "web-01", "webhook", "Nas", "mail", "startup", "true", "12", "104", "a b", "192.0.2.7", "telegram", "password+2fa", "oidc", "upgrade", "passed", "backup.risky"),
  fc.constantFrom("\u212aelvin", "\u0130stanbul", "É1", "ΣΑΣ", "ß", "a\"b", "back\\slash", "tab\there", "line\nbreak", "…", "💾7", "\ud800"),
  fc.string({ maxLength: 6 }),
);
const value = fc.oneof(text, fc.integer({ min: -5, max: 5000 }), fc.boolean());
const FIELDS = [...new Set([...SOURCE.matchAll(/\bf(?:ields\?*)?\.(\w+)/g)].map((m) => m[1]!)), "size", "approval"];
const maybe = <T>(a: fc.Arbitrary<T>) => fc.option(a, { nil: undefined, freq: 2 });
const event: fc.Arbitrary<Omit<ActivityEvent, "id">> = fc.record({
  ts: fc.integer({ min: 1, max: 2e12 }),
  kind: fc.constantFrom(...ACTIVITY_KINDS),
  action: fc.oneof(fc.constantFrom(...ACTIONS), text),
  ok: fc.boolean(),
  status: maybe(fc.constantFrom(200, 500)),
  host: maybe(fc.constantFrom("h1", "h2", "É", 'q"')),
  hostName: maybe(text),
  device: maybe(text),
  session: maybe(text),
  agent: maybe(text),
  ip: maybe(text),
  method: maybe(fc.constantFrom("POST", "DELETE")),
  path: maybe(text),
  node: maybe(text),
  guest: maybe(fc.record({ type: fc.constantFrom("qemu" as const, "lxc" as const), vmid: fc.integer({ min: 1, max: 999 }), name: maybe(text) })),
  upid: maybe(text),
  fields: maybe(fc.dictionary(fc.constantFrom(...FIELDS), value, { maxKeys: 4 })),
  error: maybe(text),
  durationS: maybe(fc.double({ min: 0, max: 90_000, noNaN: true })),
});

/** What the search looks in, as the matcher puts it together. */
const searched = (e: ActivityEvent) =>
  [summarise(e), e.action, e.host, e.hostName, e.node, e.path, e.device, e.session, e.ip, e.upid, e.guest ? `${e.guest.vmid} ${e.guest.name ?? ""}` : "", ...Object.values(e.fields ?? {}).map(String)].filter(Boolean).join("\n");

const lines = (events: readonly object[]) => events.map((e) => JSON.stringify(e)).join("\n");
function found(events: readonly object[], filter: ActivityFilter, marks = marksOf(filter)): number[] {
  const match = matcher(filter);
  const out: number[] = [];
  const buf = Buffer.from(lines(events));
  eachEvent(buf, 0, buf.length, marks, (e) => {
    if (match(e)) out.push(e.id);
    return true;
  });
  return out;
}

describe("the marks of a search", () => {
  it("never leave out an event that matches, whatever part of its text is searched for", async () => {
    await fc.assert(
      fc.property(fc.array(event, { minLength: 1, maxLength: 8 }), fc.nat(), fc.nat(), fc.integer({ min: 1, max: 24 }), fc.boolean(), maybe(fc.constantFrom("h1", "É", 'q"')), (raw, which, at, length, upper, host) => {
        const events = raw.map((e, i) => ({ id: i + 1, ...e })) as ActivityEvent[];
        const all = searched(JSON.parse(JSON.stringify(events[which % events.length])) as ActivityEvent);
        const from = at % all.length;
        const piece = all.slice(from, from + length);
        const filter = { q: upper ? piece.toUpperCase() : piece, host };
        expect(found(events, filter)).toEqual(found(events, filter, null));
      }),
      { numRuns: 20_000 },
    );
  });

  it("are there for what people search for, so that few lines are parsed", () => {
    expect(marksOf({ q: "web-01" })).toEqual({ any: ["web-01"], lower: true });
    expect(marksOf({ q: "Stopped VM 104 on attic" })?.any[0]).toBe("attic");
    expect(marksOf({ q: "104" })?.any).toEqual(["104", '"durations":']);
    expect(marksOf({ kind: "power, auth" })?.any).toEqual(['"kind":"power"', '"kind":"auth"']);
    expect(marksOf({ q: "stopped" })).toBeNull();
    expect(marksOf({})).toBeNull();
  });

  it("hold for every letter: only two outside ASCII have a lower case with an ASCII letter in it", () => {
    const odd: string[] = [];
    for (let code = 0x80; code <= 0x10ffff; code++) {
      const c = String.fromCodePoint(code);
      if (/[\x00-\x7f]/.test(c.toLowerCase())) odd.push(c);
    }
    expect(odd).toEqual(["\u0130", "\u212a"]);
  });

  it("know every fixed word of a summary", () => {
    const code = stripTypeScriptTypes(SOURCE.slice(SOURCE.indexOf("-- summary */") + 13, SOURCE.indexOf("export const SUMMARY_WORDS")).replaceAll("export ", "").replace(/\/\*\*[^/]*$/, ""));
    const words = new Set<string>();
    const add = (s: string) => s.toLowerCase().match(/[a-z0-9._/:@+-]+/g)?.forEach((w) => words.add(w));
    type Node = { type: string; value?: any; key?: { name?: string }; callee?: { property?: unknown } };
    const walk = (n: unknown, parent: Node, key: string): void => {
      if (Array.isArray(n)) return n.forEach((x) => walk(x, parent, key));
      if (typeof n !== "object" || n === null) return;
      const node = n as Node;
      // `telegram: "Telegram"`: shown only for the stored word itself.
      if (node.type === "Property" && node.key?.name === String(node.value?.value).toLowerCase()) return;
      // Names that are only compared or looked up are not shown.
      const compared =
        parent.type === "BinaryExpression" || parent.type === "MemberExpression" || (parent.type === "SwitchCase" && key === "test") || (parent.type === "Property" && key === "key") || (parent.type === "CallExpression" && key === "arguments" && !!parent.callee?.property);
      if (node.type === "Literal" && typeof node.value === "string" && !compared) add(node.value);
      if (node.type === "TemplateElement") add(node.value.cooked);
      for (const [k, v] of Object.entries(n)) walk(v, node, k);
    };
    walk(parseAst(code), { type: "" }, "");
    expect(words.size).toBeGreaterThan(200);
    expect([...words].filter((w) => !SUMMARY_WORDS.includes(w))).toEqual([]);
  });
});

describe("pages from the files", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "pp-search-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  });

  /** Every event of the files, newest first, each file read and parsed whole. */
  const everything = () =>
    readdirSync(dir)
      .sort((a, b) => a.length - b.length || a.localeCompare(b))
      .flatMap((f) => readFileSync(join(dir, f), "utf8").split("\n").map(parseLine).filter((e) => e !== null).reverse());

  async function expectSame(log: ActivityLog, query: ActivityQuery) {
    const match = matcher(query);
    const all = everything().filter((e) => e.id < (query.before ?? Infinity) && match(e));
    const limit = query.limit ?? 50;
    const page = await log.query(query);
    expect(page.events).toEqual(all.slice(0, limit).map((e) => ({ ...e, summary: summarise(e) })));
    expect(page.nextBefore).toBe(all.length > limit ? all[limit - 1]!.id : null);
  }

  const query = fc.record(
    {
      before: fc.integer({ min: 0, max: 1300 }),
      limit: fc.integer({ min: 1, max: 200 }),
      kind: fc.constantFrom("power", "auth,config", "agent", "none"),
      host: fc.constantFrom("h1", "h2"),
      q: fc.constantFrom("web", "P7", "p77", "9 min", "stopped", "on attic", "12", "absent"),
    },
    { requiredKeys: [] },
  );

  it("are the same as from files parsed whole, with long, damaged and missing lines and after a restart", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(fc.tuple(fc.integer({ min: 1, max: 40 }), fc.integer({ min: 0, max: 6000 })), { minLength: 1, maxLength: 25 }), fc.integer({ min: 1, max: 300 }), fc.array(query, { minLength: 1, maxLength: 12 }), fc.nat(), async (bursts, tailSize, queries, seed) => {
        for (const f of readdirSync(dir)) await rm(join(dir, f));
        const options = { tailSize, maxBytes: 90_000, keep: 3 };
        let log = await ActivityLog.open(dir, options);
        let n = seed % 1000;
        for (const [count, pad] of bursts) {
          for (let i = 0; i < count; i++, n++)
            log.record({
              kind: ACTIVITY_KINDS[n % ACTIVITY_KINDS.length]!,
              action: n % 3 ? "guest.stop" : "console.close",
              ok: n % 5 !== 0,
              host: n % 2 ? "h1" : "h2",
              hostName: "attic",
              path: `p${n}${i === 0 ? "é".repeat(pad) : ""}`,
              ...(n % 3 ? {} : { durationS: n % 4000 }),
            });
          await log.flush();
          // A crash in the middle of a line, or something else writing into the file.
          if (n % 4 === 0) {
            await appendFile(join(dir, ACTIVITY_FILE), pad % 2 ? '{"id":7' : `${"x".repeat(pad * 4)}\n\n`);
            log = await ActivityLog.open(dir, options);
          }
        }
        for (const q of [{}, ...queries]) await expectSame(log, q);
      }),
      { numRuns: 60 },
    );
  });

  it("find every event from any id on, one page after the other", async () => {
    const log = await ActivityLog.open(dir, { tailSize: 10, maxBytes: 60_000 });
    for (let i = 0; i < 1000; i++) log.record({ kind: "power", action: "guest.stop", ok: true, path: "x".repeat(i % 7 === 0 ? 300 : 20) });
    await log.flush();
    for (let before = 1; before <= 1001; before += 7) await expectSame(log, { before, limit: 3 });
  });

  it("find lines something else wrote in its own layout", async () => {
    const spaced = (id: number) => `{ "ts": 1, "id": ${id}, "kind": "power", "action": "guest.stop", "ok": true, "host": "h1", "path": "\\u0070${id}" }\n`;
    await writeFile(join(dir, ACTIVITY_FILE), Array.from({ length: 600 }, (_, i) => spaced(i + 1)).join(""));
    const log = await ActivityLog.open(dir, { tailSize: 5 });
    for (const q of [{}, { q: "p17" }, { host: "h1", before: 300 }, { kind: "power", before: 50 }]) await expectSame(log, q);
  });

  /** The answer of the version before this search: every file parsed whole, ids in any order. */
  function plainly(tail: ActivityEvent[], truncated: boolean, { before = Infinity, limit = 50, ...filter }: ActivityQuery) {
    const match = matcher(filter);
    const oldest = tail[0]?.id ?? Infinity;
    const all = tail.filter((e) => e.id < before && match(e)).reverse();
    if (truncated) all.push(...everything().filter((e) => e.id < Math.min(before, oldest) && match(e)));
    return { events: all.slice(0, limit).map((e) => ({ ...e, summary: summarise(e) })), nextBefore: all.length > limit ? all[limit - 1]!.id : null };
  }

  it("are the same when the ids in the files do not grow: two servers' files, or an older part put back", async () => {
    const line = (id: number) => JSON.stringify({ id, ts: 1, kind: id % 3 ? "power" : "auth", action: "guest.stop", ok: true, host: id % 2 ? "h1" : "h2", path: `p${id}${"x".repeat((id * 37) % 300)}` });
    const range = (from: number, count: number) => Array.from({ length: count }, (_, i) => from + i);
    const ids = fc.oneof(
      // Two counters, each going on for a while.
      fc.tuple(fc.integer({ min: 1, max: 900 }), fc.integer({ min: 1, max: 900 }), fc.array(fc.integer({ min: 1, max: 60 }), { minLength: 4, maxLength: 24 })).map(([a, b, runs]) => {
        const next = [a, b];
        return runs.flatMap((n, i) => range((next[i % 2]! += n) - n, n));
      }),
      // Blocks in any order.
      fc.array(fc.tuple(fc.integer({ min: 1, max: 1200 }), fc.integer({ min: 1, max: 300 })), { minLength: 2, maxLength: 5 }).map((blocks) => blocks.flatMap(([from, count]) => range(from, count))),
    );
    await fc.assert(
      fc.asyncProperty(ids, fc.integer({ min: 1, max: 3 }), fc.integer({ min: 1, max: 120 }), fc.boolean(), fc.array(fc.integer({ min: 1, max: 1500 }), { maxLength: 30 }), fc.array(query, { minLength: 4, maxLength: 12 }), async (all, files, tailSize, torn, later, queries) => {
        for (const f of readdirSync(dir)) await rm(join(dir, f));
        const each = Math.ceil(all.length / files);
        for (let f = 0; f < files; f++) {
          const text = all.slice(f * each, (f + 1) * each).map(line).join("\n");
          const name = f === files - 1 ? ACTIVITY_FILE : `${ACTIVITY_FILE}.${files - 1 - f}`;
          await writeFile(join(dir, name), torn && f === 0 ? text : `${text}\n`);
        }
        const kept = everything();
        const tail = kept.slice(0, tailSize).reverse();
        const truncated = kept.length >= tailSize;
        const log = await ActivityLog.open(dir, { tailSize });
        for (const q of [{}, ...queries]) expect(await log.query(q)).toEqual(plainly(tail, truncated, q));
        // Another server writes into the file this one has read.
        for (const id of later) {
          await appendFile(join(dir, ACTIVITY_FILE), `\n${line(id)}`);
          const q = { before: id + 1, limit: 5 };
          expect(await log.query(q)).toEqual(plainly(tail, truncated, q));
        }
        // And this one goes on after the largest id there was.
        log.record({ kind: "power", action: "guest.start", ok: true });
        expect((await log.query({ limit: 1 })).events[0]!.id).toBeGreaterThan(Math.max(...tail.map((e) => e.id)));
        await log.flush();
      }),
      { numRuns: 150 },
    );
  });

  it("are right when a file is written anew in place while the server runs", async () => {
    const line = (id: number) => JSON.stringify({ id, ts: 1, kind: "power", action: "guest.stop", ok: true, path: "x".repeat(300) });
    const write = (ids: number[]) => writeFile(join(dir, ACTIVITY_FILE), ids.map((id) => `${line(id)}\n`).join(""));
    const upTo = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
    await write(upTo(900));
    const log = await ActivityLog.open(dir, { tailSize: 1 });
    await expectSame(log, { before: 400, limit: 5 });
    // Same length, then longer.
    for (const ids of [[...upTo(900).slice(450), ...upTo(450)], [...upTo(900).slice(300), ...upTo(900).slice(0, 400)]]) {
      await write(ids);
      for (const before of [400, 200, 700]) await expectSame(log, { before, limit: 5 });
    }
  });

  it("show each event once while the files are rotated", async () => {
    const log = await ActivityLog.open(dir, { tailSize: 3, maxBytes: 3000, keep: 3 });
    const add = () => log.record({ kind: "power", action: "guest.stop", ok: true, host: "h1" });
    for (let i = 0; i < 60; i++) add();
    for (let i = 0; i < 40; i++) {
      await log.flush();
      for (let k = 0; k < 20; k++) add();
      const ids = (await log.query({ host: "h1", limit: 200 })).events.map((e) => e.id);
      expect(ids).toEqual([...new Set(ids)].sort((a, b) => b - a));
    }
  });

  it("export what was there when it was asked for, also when the files are rotated while it is sent", async () => {
    const log = await ActivityLog.open(dir, { maxBytes: 20_000, keep: 2, warn: vi.fn() });
    const add = async (count: number) => {
      for (let i = 0; i < count; i++) log.record({ kind: "power", action: "guest.stop", ok: true });
      await log.flush();
    };
    await add(150);
    await add(150);
    await add(100);
    const before = everything().map((e) => e.id).reverse();
    const { bytes, stream } = await log.exportStream();
    await add(300);
    await add(300);
    const sent = await new Response(stream).text();
    expect(Buffer.byteLength(sent)).toBe(bytes);
    expect(sent.trim().split("\n").map((l) => (JSON.parse(l) as ActivityEvent).id)).toEqual(before);
    await (await log.exportStream()).stream.cancel();
  });
});
