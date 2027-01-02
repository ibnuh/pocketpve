import { constants, createGunzip } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../app.ts";
import { loadConfig } from "../config.ts";
import { createHostRegistry, makeHost } from "../hosts.ts";
import { gatherLog, HEAD_LINES, PART_LINES, TASK_LINES, type LogEnd, type LogPart } from "../log-read.ts";
import { PveError, type Pve } from "../pve.ts";
import { signSession } from "../session.ts";
import { pveStub, TEST_ENV } from "../test-support.ts";

const TASK = "nodes/pve/tasks/UPID:pve:0003D2B1:02F1A9C4:676BC000:vzdump:100:root@pam:/log";

const MAX_REPLY = 32 * 1024 * 1024;

/** The app over a Proxmox with one log of `length` lines; `text` is a line's. `before` runs ahead of each read. */
function setup(length: number, { text = (n: number) => `line ${n}`, before = async () => {} }: { text?: (n: number) => string; before?: (read: number) => Promise<void> } = {}) {
  const config = loadConfig(TEST_ENV);
  const calls: string[] = [];
  const pve: Pve = {
    request: async (method, path) => {
      calls.push(`${method} ${decodeURIComponent(path)}`);
      await before(calls.length);
      const query = new URLSearchParams(path.split("?")[1]);
      const start = Number(query.get("start"));
      const limit = Number(query.get("limit"));
      const count = Math.max(0, Math.min(length - start, limit));
      const data = Array.from({ length: count }, (_, i) => ({ n: start + i + 1, t: text(start + i + 1) }));
      if (data.reduce((sum, r) => sum + r.t.length, 0) > MAX_REPLY) throw new PveError(502, "Proxmox sent an answer that is too long");
      return { status: 200, data, total: length };
    },
    ...pveStub("pve"),
  };
  const hosts = createHostRegistry(config.hosts.map((h) => makeHost(h, { pve })));
  const app = createApp({ config, hosts, vnc: async () => ({ id: "0".repeat(32), password: "pw" }), distDir: "/nonexistent" });
  const cookie = `pp_session=${signSession(config.sessionKey)}`;
  const open = (params: Record<string, string>, headers: Record<string, string> = { cookie }) => app.request(`/api/host/log?${new URLSearchParams(params)}`, { headers });
  return { app, open, calls, cookie };
}

/** What is in an answer: its parts as they came, all lines in order, and how it ended. */
function unpack(text: string) {
  const values = text.split("\n").filter(Boolean).map((l) => JSON.parse(l) as LogPart | LogEnd | { error: object });
  const log = gatherLog();
  const parts = values.filter((v): v is LogPart => "lines" in v);
  parts.forEach(log.add);
  return { parts, last: values.at(-1)!, numbers: log.log().lines.map((l) => Number(/^line (\d+)/.exec(l)![1])) };
}
const whole = async (res: Response) => {
  expect(res.status).toBe(200);
  return unpack(await res.text());
};
const upTo = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => from + i + 1);

describe("GET /api/host/log", () => {
  it("needs a session, and an agent token is not one", async () => {
    const { app, open, calls } = setup(5);
    expect((await open({ path: TASK }, {})).status).toBe(401);
    const send = (path: string, body: unknown, cookie = "") =>
      app.request(path, { method: "POST", headers: { cookie, "x-requested-with": "pocketpve", "content-type": "application/json" }, body: JSON.stringify(body) }, { incoming: { url: path, headers: {}, socket: {} } });
    const cookie = (await send("/api/auth/login", { password: TEST_ENV.APP_PASSWORD })).headers.getSetCookie()[0]!.split(";")[0]!;
    const { secret } = (await (await send("/api/agents", { name: "bot", scope: "admin" }, cookie)).json()) as { secret: string };
    expect(secret).toMatch(/^ppa_/);
    expect((await open({ path: TASK }, { authorization: `Bearer ${secret}` })).status).toBe(403);
    expect(calls).toEqual([]);
  });

  it("opens logs and nothing else", async () => {
    const { open, calls } = setup(5);
    for (const params of [
      {},
      { path: "" },
      { path: "nodes/pve/status" },
      { path: "nodes/pve/../pve/firewall/log" },
      { path: "nodes/%2e%2e/firewall/log" },
      { path: "nodes/pve;x/firewall/log" },
      { path: "cluster/firewall/log" },
      { path: "nodes/pve/qemu/1/firewall/log" },
      { path: "nodes/pve/tasks/other/log" },
      { path: TASK, from: "-1" },
      { path: TASK, from: "x" },
      { path: "nodes/pve/syslog" },
      { path: "nodes/pve/syslog", service: "a&limit=1", since: "2026-12-01" },
      { path: "nodes/pve/syslog", service: "pveproxy", since: "yesterday" },
    ] as Record<string, string>[])
      expect([params, (await open(params)).status]).toEqual([params, 400]);
    expect(calls).toEqual([]);
  });

  it("gives an ended task's log from its start, a running one's from its end, in one read of Proxmox", async () => {
    const { open, calls } = setup(3050);
    const ended = await whole(await open({ path: TASK }));
    expect(ended.parts.map((p) => [p.from, p.lines.length])).toEqual([[0, HEAD_LINES], [200, PART_LINES], [2200, 850]]);
    expect([ended.numbers, ended.last]).toEqual([upTo(0, 3050), { end: 3050, more: false }]);
    const running = await whole(await open({ path: TASK, newest: "1" }));
    // From the end up, cut where the app's blocks of lines meet.
    expect(running.parts.map((p) => [p.from, p.lines.length])).toEqual([[2800, 250], [800, PART_LINES], [0, 800]]);
    expect([running.numbers, running.last]).toEqual([upTo(0, 3050), { end: 3050, more: false }]);
    expect(calls).toEqual(Array(2).fill(`GET ${TASK}?start=0&limit=${TASK_LINES}`));
  });

  it("goes on from a line, and says that there are more", async () => {
    const { open } = setup(TASK_LINES + 10);
    expect((await whole(await open({ path: TASK }))).last).toEqual({ end: TASK_LINES, more: true });
    const rest = await whole(await open({ path: TASK, from: String(TASK_LINES) }));
    expect([rest.numbers, rest.last]).toEqual([upTo(TASK_LINES, TASK_LINES + 10), { end: TASK_LINES + 10, more: false }]);
  });

  it("gives the lines that are missing between two others, from the last one up", async () => {
    const { open, calls } = setup(9000);
    const hole = await whole(await open({ path: TASK, from: "400", to: "3000", newest: "1" }));
    expect(hole.parts.map((p) => p.from)).toEqual([2800, 800, 400]);
    expect(hole.numbers).toEqual(upTo(400, 3000));
    expect(calls).toEqual([`GET ${TASK}?start=400&limit=2600`]);
    expect((await open({ path: TASK, from: "5", to: "5" })).status).toBe(400);
  });

  it("reads in parts when all of it is longer than an answer of Proxmox may be, also when only the middle is", async () => {
    const long = setup(20_000, { text: (n) => `line ${n} ${"x".repeat(3000)}` });
    expect((await whole(await long.open({ path: TASK }))).numbers).toEqual(upTo(0, 20_000));
    const middle = setup(12_000, { text: (n) => `line ${n} ${n > 6000 && n <= 9000 ? "x".repeat(12_000) : ""}` });
    const all = await whole(await middle.open({ path: TASK }));
    expect([all.numbers, all.last]).toEqual([upTo(0, 12_000), { end: 12_000, more: false }]);
  });

  it("gives what it read when a later read fails, and the failure to whoever goes on from there", async () => {
    // One line that no answer can hold.
    const { open } = setup(7000, { text: (n) => `line ${n} ${n === 6500 ? "x".repeat(MAX_REPLY) : n < 5000 ? "x".repeat(6000) : ""}` });
    const some = await whole(await open({ path: TASK }));
    const { end } = some.last as LogEnd;
    expect(end).toBeGreaterThanOrEqual(5000);
    expect([some.numbers, some.last]).toEqual([upTo(0, end), { end, more: true }]);
    expect((await whole(await open({ path: TASK, from: String(end) }))).last).toMatchObject({ error: { status: 502, message: "Proxmox sent an answer that is too long" } });
    // At once, when Proxmox never answered: as a status.
    const down = setup(5, { before: async () => Promise.reject(new PveError(502, "Proxmox is unreachable (x)", undefined, "unreachable")) });
    const res = await down.open({ path: TASK });
    expect([res.status, await res.json()]).toEqual([502, { message: "Proxmox is unreachable (x)", code: "unreachable" }]);
  });

  it.each(["identity", "gzip"])("is heard from after each read of Proxmox, and reads no more when nobody waits (%s)", async (encoding) => {
    const go: (() => void)[] = [];
    const { open, calls, cookie } = setup(20_000, { text: (n) => `line ${n} ${"x".repeat(3000)}`, before: () => new Promise((resolve) => go.push(resolve)) });
    const answer = open({ path: TASK }, { cookie, "accept-encoding": encoding });
    await vi.waitFor(() => expect(go).toHaveLength(1));
    go[0]!();
    // The second read has not been answered.
    const res = await Promise.race([answer, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("silent")), 1000))]);
    const reader = res.body!.getReader();
    expect((await reader.read()).value!.length).toBeGreaterThan(0);
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    await reader.cancel();
    go[1]!();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls).toHaveLength(2);
  });

  it("is heard from between the reads of a long service log too, which ends with its newest lines", async () => {
    let second!: () => void;
    const { open, calls } = setup(25_000, { before: (read) => (read === 2 ? new Promise((resolve) => (second = resolve)) : Promise.resolve()) });
    const answer = open({ path: "nodes/pve/syslog", service: "pveproxy", since: "2026-12-01" });
    const res = await Promise.race([answer, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("silent")), 1000))]);
    second();
    const log = await whole(res);
    expect([log.numbers, log.last]).toEqual([upTo(24_800, 25_000), { end: 25_000, more: false }]);
    expect(calls).toHaveLength(2);
  });

  it("sends each part so that it can be read before the others are there", async () => {
    const { open, cookie } = setup(5000);
    const res = await open({ path: TASK }, { cookie, "accept-encoding": "gzip" });
    expect(res.headers.get("content-encoding")).toBe("gzip");
    const reader = res.body!.getReader();
    const chunks: Uint8Array[] = [];
    for (let r = await reader.read(); !r.done; r = await reader.read()) chunks.push(r.value);
    const read = (part: Uint8Array) =>
      new Promise<string>((resolve, reject) => {
        const out: Buffer[] = [];
        createGunzip({ finishFlush: constants.Z_SYNC_FLUSH })
          .on("data", (b: Buffer) => out.push(b))
          .on("end", () => resolve(Buffer.concat(out).toString()))
          .on("error", reject)
          .end(part);
      });
    expect(chunks[0]!.length).toBeLessThan(1448);
    expect(unpack(await read(chunks[0]!)).numbers).toEqual(upTo(0, HEAD_LINES));
    expect(unpack(await read(Buffer.concat(chunks.slice(0, 2)))).numbers).toEqual(upTo(0, HEAD_LINES + PART_LINES));
    expect(unpack(await read(Buffer.concat(chunks))).numbers).toEqual(upTo(0, 5000));
  });
});
