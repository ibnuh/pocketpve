import { constants, createGunzip } from "node:zlib";
import { describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { loadConfig } from "../config.ts";
import { createHostRegistry, makeHost } from "../hosts.ts";
import { answerLines, HEAD_LINES, TASK_LINES, type LogAnswer } from "../log-read.ts";
import { PveError, type Pve } from "../pve.ts";
import { signSession } from "../session.ts";
import { pveStub, TEST_ENV } from "../test-support.ts";

const TASK = "nodes/pve/tasks/UPID:pve:0003D2B1:02F1A9C4:676BC000:vzdump:100:root@pam:/log";

/** The app over a Proxmox with one log of `length` lines, whose answers hold at most `most` lines. */
function setup(length: number, most = Infinity) {
  const config = loadConfig(TEST_ENV);
  const calls: string[] = [];
  const pve: Pve = {
    request: async (method, path) => {
      calls.push(`${method} ${decodeURIComponent(path)}`);
      const query = new URLSearchParams(path.split("?")[1]);
      const start = Number(query.get("start"));
      const limit = Number(query.get("limit"));
      const count = Math.max(0, Math.min(length - start, limit));
      if (count > most) throw new PveError(502, "Proxmox sent an answer that is too long");
      return { status: 200, data: Array.from({ length: count }, (_, i) => ({ n: start + i + 1, t: `line ${start + i + 1}` })), total: length };
    },
    ...pveStub("pve"),
  };
  const hosts = createHostRegistry(config.hosts.map((h) => makeHost(h, { pve })));
  const app = createApp({ config, hosts, vnc: async () => ({ id: "0".repeat(32), password: "pw" }), distDir: "/nonexistent" });
  const cookie = `pp_session=${signSession(config.sessionKey)}`;
  const open = (params: Record<string, string>, headers: Record<string, string> = { cookie }) => app.request(`/api/host/log?${new URLSearchParams(params)}`, { headers });
  return { app, open, calls, cookie };
}

const numbers = (answer: LogAnswer) => answerLines(answer).lines.map((l) => Number(l.slice(5)));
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
    const ended = (await (await open({ path: TASK })).json()) as LogAnswer;
    expect(ended[0]).toMatchObject({ from: 0, end: 3050, more: false });
    expect(ended[0].lines).toHaveLength(HEAD_LINES);
    expect(numbers(ended)).toEqual(upTo(0, 3050));
    const running = (await (await open({ path: TASK, newest: "1" })).json()) as LogAnswer;
    expect(running[0]).toMatchObject({ from: 2800, end: 3050 });
    expect(numbers(running)).toEqual(upTo(0, 3050));
    expect(calls).toEqual(Array(2).fill(`GET ${TASK}?start=0&limit=${TASK_LINES}`));
  });

  it("goes on from a line, and says that there are more", async () => {
    const { open } = setup(TASK_LINES + 10);
    const first = (await (await open({ path: TASK })).json()) as LogAnswer;
    expect(first[0]).toMatchObject({ end: TASK_LINES, more: true });
    const rest = (await (await open({ path: TASK, from: String(TASK_LINES) })).json()) as LogAnswer;
    expect(rest[0]).toMatchObject({ from: TASK_LINES, end: TASK_LINES + 10, more: false });
    expect(numbers(rest)).toEqual(upTo(TASK_LINES, TASK_LINES + 10));
  });

  it("reads in parts when all of it is longer than an answer of Proxmox may be", async () => {
    const { open, calls } = setup(12_000, 5000);
    expect(numbers((await (await open({ path: TASK })).json()) as LogAnswer)).toEqual(upTo(0, 12_000));
    expect(calls).toHaveLength(4);
    expect((await setup(12_000, 100).open({ path: TASK })).status).toBe(502);
  });

  it("sends the first part so that it can be read before the others are there", async () => {
    const { open, cookie } = setup(5000);
    const res = await open({ path: TASK }, { cookie, "accept-encoding": "gzip" });
    expect(res.headers.get("content-encoding")).toBe("gzip");
    const bytes = Buffer.from(await res.arrayBuffer());
    const read = (part: Buffer) =>
      new Promise<string>((resolve, reject) => {
        const out: Buffer[] = [];
        createGunzip({ finishFlush: constants.Z_SYNC_FLUSH })
          .on("data", (b: Buffer) => out.push(b))
          .on("end", () => resolve(Buffer.concat(out).toString()))
          .on("error", reject)
          .end(part);
      });
    const [line, more] = (await read(bytes.subarray(0, 1448))).split("\n");
    expect(more).toBeDefined();
    expect((JSON.parse(line!.slice(1, -1)) as LogAnswer[0]).lines).toEqual(upTo(0, HEAD_LINES).map((n) => `line ${n}`));
    expect(numbers(JSON.parse(await read(bytes)) as LogAnswer)).toEqual(upTo(0, 5000));
  });
});
