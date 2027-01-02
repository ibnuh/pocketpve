import { createServer as createHttps } from "node:https";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, type TestContext } from "vitest";
import { createGuestFind } from "./guest-find.ts";
import { CONNECTIONS, createPve, DOWN_WINDOW_MS, PveError, READS, readLane, TOGETHER, withSharedReads } from "./pve.ts";
import { pveTls } from "./tls.ts";

/** Long enough for a TLS handshake on a busy machine: the tests wait for it side by side. */
const CONNECT_MS = 2000;
/** For the tests whose host is on: there a slow handshake is a busy machine, not a result. */
const PATIENT_MS = 10_000;

/** A Proxmox that is switched off (TCP accepts, TLS never answers), or on. */
async function fakeHost(dir: string) {
  const state = {
    on: false, status: 200, statusText: undefined as string | undefined, hang: false, connects: 0, data: "ok" as unknown, total: undefined as unknown,
    /** Every path asked for, and the answers held back (`hold`) until `release` or `drop`. */
    asked: [] as string[],
    open: [] as { path: string; socket: unknown; answer: () => void; drop: () => void }[],
    hold: (_path: string): boolean => false,
    /** Answers with the path. */
    echo: false,
    /** Answered with 500 and a closed connection, as pveproxy does. */
    refuse: (_path: string): boolean => false,
    release: () => state.open.splice(0).forEach((o) => o.answer()),
    drop: () => state.open.splice(0).forEach((o) => o.drop()),
  };
  const held = new Set<Socket>();
  const https = createHttps({ key: readFileSync(join(dir, "k.pem")), cert: readFileSync(join(dir, "c.pem")) }, (req, res) => {
    const path = req.url!.replace("/api2/json/", "");
    state.asked.push(path);
    if (state.hang) return;
    const answer = () => {
      res.statusCode = state.status;
      if (state.statusText) res.statusMessage = state.statusText;
      res.setHeader("content-type", "application/json");
      if (state.refuse(path)) {
        res.statusCode = 500;
        res.setHeader("connection", "close");
      }
      res.end(JSON.stringify({ data: state.echo ? path : state.data, total: state.total }));
    };
    if (state.hold(path)) state.open.push({ path, socket: req.socket, answer, drop: () => req.socket.destroy() });
    else answer();
  });
  await new Promise<void>((r) => https.listen(0, "127.0.0.1", r));
  const front = createServer((socket) => {
    state.connects++;
    held.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => held.delete(socket));
    if (!state.on) return;
    const up = connect((https.address() as AddressInfo).port, "127.0.0.1");
    up.on("error", () => socket.destroy());
    socket.pipe(up).pipe(socket);
  });
  await new Promise<void>((r) => front.listen(0, "127.0.0.1", r));
  const config = {
    id: "h", name: "h", pveUrl: new URL(`https://127.0.0.1:${(front.address() as AddressInfo).port}`),
    tokenId: "a@pve!t", tokenSecret: "s", ca: null, fingerprint: null, insecure: true,
    protectedVmids: [], sshTarget: null, sshPort: null, wol: null,
  };
  const close = () => {
    for (const s of held) s.destroy();
    front.close();
    https.closeAllConnections();
    https.close();
  };
  return { state, config, close };
}

const outcome = async (p: Promise<unknown>, since = Date.now()) => {
  const result = await p.then(() => "ok", (e: PveError) => `${e.status} ${e.code ?? "answered"}`);
  return { result, ms: Date.now() - since };
};

describe.concurrent("a host that is switched off", () => {
  let dir: string;
  /** A host of the test's own, so the tests can wait for their timeouts side by side. */
  const start = async (t: TestContext, maxReply?: number) => {
    const host = await fakeHost(dir);
    t.onTestFinished(host.close);
    const time = { now: 0 };
    return { host, time, client: () => createPve(host.config, { connectTimeoutMs: CONNECT_MS, now: () => time.now, maxReply }) };
  };

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "pve-test-"));
    execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", join(dir, "k.pem"), "-out", join(dir, "c.pem"), "-days", "1", "-subj", "/CN=localhost"], { stdio: "ignore" });
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("fails every read that waits with the first failed connect", async (t) => {
    const { client } = await start(t);
    const pve = client();
    const since = Date.now();
    const all = await Promise.all([1, 2, 3, 4, 5, 6].map((i) => outcome(pve.request("GET", `r${i}`), since)));
    expect(all.map((o) => o.result)).toEqual(Array(6).fill("502 unreachable"));
    // One connect timeout for all of them, not six one after another.
    expect(Math.max(...all.map((o) => o.ms))).toBeLessThan(CONNECT_MS * 4);
  });

  it("then fails reads at once while one probe asks, but never writes or probes", async (t) => {
    const { host, client } = await start(t);
    const pve = client();
    await outcome(pve.request("GET", "first"));
    const before = host.state.connects;
    for (let i = 0; i < 3; i++) {
      const next = await outcome(pve.request("GET", `next${i}`));
      expect(next.result).toBe("502 unreachable");
      expect(next.ms).toBeLessThan(CONNECT_MS / 2);
    }
    await new Promise((r) => setTimeout(r, 100));
    // On a busy machine the one probe takes longer than that to arrive.
    await t.expect.poll(() => host.state.connects - before, { timeout: CONNECT_MS }).toBe(1);
    expect((await outcome(pve.request("GET", "version", { probe: true }))).ms).toBeGreaterThan(CONNECT_MS / 2);
    expect((await outcome(pve.request("POST", "write"))).ms).toBeGreaterThan(CONNECT_MS / 2);
  });

  it("is up again as soon as anything gets an answer, a refusal included", async (t) => {
    const { host, client } = await start(t);
    const pve = client();
    await outcome(pve.request("GET", "first"));
    host.state.on = true;
    host.state.status = 403;
    expect((await outcome(pve.request("GET", "version", { probe: true }))).result).toBe("403 answered");
    expect((await outcome(pve.request("GET", "next"))).result).toBe("403 answered");
  });

  it("finds out by itself: an old failure lets the next read through", async (t) => {
    const { host, time, client } = await start(t);
    const pve = client();
    await outcome(pve.request("GET", "first"));
    host.state.on = true;
    time.now += DOWN_WINDOW_MS;
    expect((await outcome(pve.request("GET", "next"))).result).toBe("ok");
  });

  it("does not remember a refusal as down", async (t) => {
    const { host, client } = await start(t);
    host.state.on = true;
    const pve = client();
    for (const status of [401, 500, 596]) {
      host.state.status = status;
      expect((await outcome(pve.request("GET", `s${status}`))).result).toBe(`${status} answered`);
    }
    host.state.status = 200;
    expect((await outcome(pve.request("GET", "fine"))).result).toBe("ok");
  });

  it("tells a request that left from one that never did", async (t) => {
    const { host, client } = await start(t);
    host.state.on = true;
    const pve = client();
    await pve.request("GET", "version"); // connected, so the time below is all spent waiting for the answer
    host.state.hang = true;
    expect((await outcome(pve.request("POST", "write", { timeoutMs: 500 }))).result).toBe("504 no-answer");
    host.state.hang = false;
    host.state.on = false;
    expect((await outcome(client().request("POST", "write"))).result).toBe("502 unreachable");
  });

  it("stops reading an answer that is too long", async (t) => {
    const { host, client } = await start(t, 100_000);
    host.state.on = true;
    const pve = client();
    host.state.data = "é".repeat(40_000);
    expect((await pve.request("GET", "version")).data).toBe(host.state.data);
    host.state.data = "x".repeat(200_000);
    await expect(pve.request("GET", "version")).rejects.toMatchObject({ status: 502, message: expect.stringMatching(/too long/) as string });
    // It is not taken for a host that is down.
    host.state.data = "ok";
    expect((await pve.request("GET", "version")).data).toBe("ok");
  });

  it("keeps a total that is a whole number, also as text, and no other", async (t) => {
    const { host, client } = await start(t);
    host.state.on = true;
    const pve = client();
    const totals = [];
    for (host.state.total of [20_000, "20000", 0, undefined, null, -1, 1.5, "", "1e3", true, [5]]) totals.push((await pve.request("GET", "log")).total);
    expect(totals).toEqual([20_000, 20_000, 0, ...Array(8).fill(undefined)]);
  });

  it("asks the host for a probe even when the answer would be shared", async (t) => {
    const { host, client } = await start(t);
    const pve = withSharedReads(client());
    await outcome(pve.request("GET", "cluster/resources", { maxAgeMs: 1000 }));
    host.state.on = true;
    expect((await outcome(pve.request("GET", "cluster/resources", { probe: true }))).result).toBe("ok");
  });
});

describe.concurrent("the pinned websocket agent", () => {
  it("gives up on a TLS handshake that never finishes", async () => {
    const held: Socket[] = [];
    const silent = createServer((s) => void held.push(s.on("error", () => {})));
    await new Promise<void>((r) => silent.listen(0, "127.0.0.1", r));
    const agent = pveTls({ ca: null, fingerprint: "A".repeat(64), insecure: false }, undefined, 200).ws.agent as unknown as {
      createConnection(o: { host: string; port: number }, cb: (e: Error | null) => void): void;
    };
    try {
      const err = await new Promise<Error | null>((r) => agent.createConnection({ host: "127.0.0.1", port: (silent.address() as AddressInfo).port }, r));
      expect(err?.message).toMatch(/timed out/);
    } finally {
      for (const s of held) s.destroy();
      silent.close();
    }
  });
});

describe.concurrent("the turns of reads", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "pve-turns-"));
    execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", join(dir, "k.pem"), "-out", join(dir, "c.pem"), "-days", "1", "-subj", "/CN=localhost"], { stdio: "ignore" });
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  /** A host that answers nothing until told to: `open` holds the paths it was asked for. */
  async function holding(t: TestContext, connectTimeoutMs = PATIENT_MS) {
    const host = await fakeHost(dir);
    t.onTestFinished(host.close);
    host.state.on = true;
    host.state.hold = () => true;
    return { host, open: host.state.open, pve: createPve(host.config, { connectTimeoutMs }) };
  }
  const agent = (vmid: number) => `nodes/pve/qemu/${vmid}/agent/network-get-interfaces`;
  const content = (i: number) => `nodes/pve/storage/s${i}/content`;
  const paths = (open: { path: string }[]) => open.map((o) => o.path);

  it("tells slow reads, Home's reads and others apart", () => {
    expect(readLane(agent(100))).toBe("agent");
    const slow = ["nodes/a/storage", "nodes/a/storage?format=1", "nodes/a/storage/nas/content?content=backup", "nodes/a/storage/nas/content/nas:backup/x.zst", "nodes/a/storage/nas/status", "nodes/a/disks/list", "nodes/a/disks/smart?disk=/dev/sda", "nodes/a/scan/nfs?server=192.0.2.1", "nodes/a/apt/changelog?name=x"];
    expect(slow.map(readLane)).toEqual(slow.map(() => "slow"));
    const home = ["version", "cluster/resources", "cluster/resources?type=vm", "cluster/tasks", "nodes/a/status"];
    expect(home.map(readLane)).toEqual(home.map(() => "home"));
    const other = ["nodes/a/qemu/100/status/current", "nodes/a/qemu/100/config", "nodes/a/lxc/101/interfaces", "nodes/a/storage/nas/rrddata?timeframe=month", "nodes/a/storage/nas", "nodes/a/disks/zfs", "storage", "cluster/status", "nodes/storage/qemu/100/config?x=/agent/"];
    expect(other.map(readLane)).toEqual(other.map(() => "other"));
  });

  it("lets a write and a probe through whatever reads hang, and no more reads than there are turns", async (t) => {
    const { host, open, pve } = await holding(t);
    const hanging = Array.from({ length: 12 }, (_, i) => [agent(i), content(i), `nodes/n${i}/status`, `nodes/pve/qemu/${i}/config`]).flat().map((p) => outcome(pve.request("GET", p)));
    await t.expect.poll(() => open.length, { timeout: PATIENT_MS }).toBe(READS.slow + READS.home + READS.other);
    host.state.hold = (path) => !/start|version/.test(path);
    expect((await outcome(pve.request("POST", "nodes/pve/qemu/100/status/start"))).result).toBe("ok");
    expect((await outcome(pve.request("GET", "version", { probe: true }))).result).toBe("ok");
    expect(open.length).toBe(READS.slow + READS.home + READS.other);
    expect(paths(open).filter((p) => /agent|content/.test(p)).sort()).toEqual([agent(0), content(0)].sort());
    expect(host.state.connects).toBeLessThanOrEqual(CONNECTIONS);
    // Every turn comes back: all of them are answered in the end.
    host.state.hold = () => false;
    host.state.release();
    expect((await Promise.all(hanging)).map((o) => o.result)).toEqual(hanging.map(() => "ok"));
  });

  it("lets Home's reads pass when slow and unknown reads hang", async (t) => {
    const { host, open, pve } = await holding(t);
    const hanging = Array.from({ length: 8 }, (_, i) => [content(i), `nodes/pve/unknown${i}`]).flat().map((p) => outcome(pve.request("GET", p)));
    await t.expect.poll(() => open.length, { timeout: PATIENT_MS }).toBe(READS.slow + READS.other);
    host.state.hold = () => false;
    const home = await Promise.all(["cluster/resources", "nodes/pve/status", "cluster/tasks"].map((p) => outcome(pve.request("GET", p))));
    expect(home.map((o) => o.result)).toEqual(["ok", "ok", "ok"]);
    host.state.release();
    await Promise.all(hanging);
  });

  it("counts the wait for a turn, and never sends what timed out waiting", async (t) => {
    const { host, open, pve } = await holding(t);
    const hanging = [0, 1].map((i) => outcome(pve.request("GET", content(i))));
    await t.expect.poll(() => open.length, { timeout: PATIENT_MS }).toBe(2);
    expect((await outcome(pve.request("GET", content(2), { timeoutMs: 200 }))).result).toBe("504 unreachable");
    host.state.hold = () => false;
    host.state.release();
    await Promise.all(hanging);
    expect((await outcome(pve.request("GET", content(3)))).result).toBe("ok");
    expect(host.state.asked).not.toContain(content(2));
  });

  it("keeps the turn of a slow read whose caller gave up until Proxmox is done with it", async (t) => {
    const { host, open, pve } = await holding(t);
    // Two connections ahead of time: the 700 ms below are then all spent waiting for an answer.
    host.state.hold = () => false;
    await Promise.all([pve.request("GET", "version"), pve.request("GET", "cluster/tasks")]);
    host.state.hold = () => true;
    const gaveUp = await Promise.all([0, 1].map((i) => outcome(pve.request("GET", content(i), { timeoutMs: 700 }))));
    expect(gaveUp.map((o) => o.result)).toEqual(["504 no-answer", "504 no-answer"]);
    const next = outcome(pve.request("GET", content(2)));
    await new Promise((r) => setTimeout(r, 200));
    expect(paths(open)).toEqual([content(0), content(1)]);
    host.state.hold = () => false;
    host.state.release();
    expect((await next).result).toBe("ok");
  });

  it("asks guest agents one by one, so that a storage always has a turn", async (t) => {
    const { host, open, pve } = await holding(t);
    const hanging = [0, 1, 2].map((i) => outcome(pve.request("GET", agent(i))));
    await t.expect.poll(() => open.length, { timeout: PATIENT_MS }).toBe(1);
    host.state.hold = (path) => path.includes("/agent/");
    expect((await outcome(pve.request("GET", content(0)))).result).toBe("ok");
    expect(paths(open)).toEqual([agent(0)]);
    host.state.hold = () => false;
    host.state.release();
    expect((await Promise.all(hanging)).map((o) => o.result)).toEqual(["ok", "ok", "ok"]);
  });

  it("gives turns back after refusals, dropped connections and time outs", async (t) => {
    const { host, open, pve } = await holding(t);
    for (const [kind, turns] of [["agent/a", READS.agent], ["config", READS.other]] as const) {
      const path = (i: number) => `nodes/pve/qemu/${i}/${kind}`;
      host.state.hold = () => false;
      host.state.status = 500;
      const refused = await Promise.all([0, 1, 2, 3, 4, 5].map((i) => outcome(pve.request("GET", path(i)))));
      expect(refused.map((o) => o.result)).toEqual(refused.map(() => "500 answered"));
      host.state.status = 200;
      host.state.hold = () => true;
      const dropped = Array.from({ length: turns }, (_, i) => outcome(pve.request("GET", path(i))));
      await t.expect.poll(() => open.length, { timeout: PATIENT_MS }).toBe(turns);
      host.state.hold = () => false;
      host.state.drop();
      expect((await Promise.all(dropped)).map((o) => o.result)).toEqual(dropped.map(() => "502 no-answer"));
      expect((await Promise.all([0, 1, 2, 3, 4, 5].map((i) => outcome(pve.request("GET", path(i)))))).every((o) => o.result === "ok")).toBe(true);
    }
    host.state.hold = () => true;
    const late = await Promise.all([0, 1, 2, 3].map((i) => outcome(pve.request("GET", `late${i}`, { timeoutMs: 700 }))));
    expect(late.map((o) => o.result)).toEqual(late.map(() => "504 no-answer"));
    host.state.hold = () => false;
    expect((await outcome(pve.request("GET", "after"))).result).toBe("ok");
  });

  it("fails reads that wait for a turn with the first failed connect, and asks for none of them", async (t) => {
    const { host, pve } = await holding(t, CONNECT_MS);
    host.state.on = false;
    const since = Date.now();
    const all = await Promise.all(Array.from({ length: 12 }, (_, i) => outcome(pve.request("GET", i % 2 ? agent(i) : content(i)), since)));
    expect(all.map((o) => o.result)).toEqual(all.map(() => "502 unreachable"));
    expect(Math.max(...all.map((o) => o.ms))).toBeLessThan(CONNECT_MS * 2);
    expect(host.state.connects).toBe(READS.slow);
  });

  const config = (i: number) => `nodes/pve/lxc/${i}/config`;
  const most = TOGETHER.connections * TOGETHER.depth;

  it("writes reads sent together behind each other on few connections, each with its own answer", async (t) => {
    const { host, open, pve } = await holding(t);
    host.state.echo = true;
    const reads = Array.from({ length: most + 10 }, (_, i) => pve.request("GET", config(i), { together: true }));
    await t.expect.poll(() => open.length, { timeout: PATIENT_MS }).toBe(most);
    expect(host.state.connects).toBe(TOGETHER.connections);
    host.state.hold = () => false;
    host.state.release();
    expect((await Promise.all(reads)).map((r) => r.data)).toEqual(reads.map((_, i) => config(i)));
    expect(host.state.connects).toBe(TOGETHER.connections);
    expect(host.state.asked).toHaveLength(reads.length);
  });

  it("spreads a few reads over the connections", async (t) => {
    const { host, open, pve } = await holding(t);
    const reads = Array.from({ length: 2 * TOGETHER.connections }, (_, i) => pve.request("GET", config(i), { together: true }));
    await t.expect.poll(() => open.length, { timeout: PATIENT_MS }).toBe(reads.length);
    const sockets = [...new Set(open.map((o) => o.socket))];
    expect(sockets.map((s) => open.filter((o) => o.socket === s).length)).toEqual(Array(TOGETHER.connections).fill(2));
    host.state.release();
    await Promise.all(reads);
  });

  it("takes one turn for each connection of those, and gives it back", async (t) => {
    const { host, open, pve } = await holding(t);
    const ask = (i: number, together: boolean) => outcome(pve.request("GET", config(i), { together }));
    const hanging = Array.from({ length: most }, (_, i) => ask(i, true));
    await t.expect.poll(() => open.length, { timeout: PATIENT_MS }).toBe(most);
    hanging.push(...Array.from({ length: READS.other }, (_, i) => ask(100 + i, false)));
    const left = READS.other - TOGETHER.connections;
    await t.expect.poll(() => open.length, { timeout: PATIENT_MS }).toBe(most + left);
    await new Promise((r) => setTimeout(r, 100));
    expect(open.length).toBe(most + left);
    host.state.hold = (path) => !/start|cluster/.test(path);
    expect((await outcome(pve.request("POST", "nodes/pve/qemu/100/status/start"))).result).toBe("ok");
    expect((await outcome(pve.request("GET", "cluster/resources"))).result).toBe("ok");
    host.state.hold = () => false;
    host.state.release();
    expect((await Promise.all(hanging)).every((o) => o.result === "ok")).toBe(true);
    // All turns are there again.
    host.state.hold = () => true;
    const again = Array.from({ length: READS.other }, (_, i) => ask(200 + i, false));
    await t.expect.poll(() => open.length, { timeout: PATIENT_MS }).toBe(READS.other);
    // And one that waits for a turn gives up in time.
    expect((await outcome(pve.request("GET", config(300), { together: true, timeoutMs: 200 }))).result).toBe("504 unreachable");
    host.state.hold = () => false;
    host.state.release();
    await Promise.all(again);
    expect((await ask(301, true)).result).toBe("ok");
    expect(host.state.asked).not.toContain(config(300));
  });

  it("asks again for what was behind a read whose answer closed the connection", async (t) => {
    const { host, pve } = await holding(t);
    host.state.hold = () => false;
    host.state.echo = true;
    host.state.refuse = (path) => path === config(3);
    const all = await Promise.all(Array.from({ length: 2 * most }, (_, i) => pve.request("GET", config(i), { together: true }).then((r) => r.data, (e: PveError) => e.status)));
    expect(all).toEqual(all.map((_, i) => (i === 3 ? 500 : config(i))));
  });

  it("goes with the limit of the address search: all guests are read, none twice", async (t) => {
    const { host, pve } = await holding(t);
    host.state.hold = () => false;
    const guests = Array.from({ length: 12 }, (_, i) => ({ type: "qemu", vmid: 100 + i, node: "pve", status: "running" }));
    host.state.data = guests;
    const find = createGuestFind({ hosts: [{ id: "h", pve: withSharedReads(pve) }] });
    const [found] = await Promise.all([find.read(true), find.read(true), ...[1, 2, 3].map((i) => pve.request("GET", `nodes/pve/storage/s${i}/content`))]);
    expect(found.partial).toBeUndefined();
    expect(host.state.asked.filter((p) => p.includes("/agent/")).sort()).toEqual(guests.map((g) => agent(g.vmid)).sort());
  });
});

describe.concurrent("the name of the node", () => {
  it("is asked for once by everyone who needs it at the start", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "pve-name-"));
    t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(dir, "k.pem"), "-out", join(dir, "c.pem"), "-days", "1", "-subj", "/CN=localhost"], { stdio: "ignore" });
    const host = await fakeHost(dir);
    t.onTestFinished(host.close);
    const pve = createPve(host.config, { connectTimeoutMs: CONNECT_MS });
    host.state.on = true;
    // No name in the first answer: asked for again.
    expect(await Promise.all([pve.localNode(), pve.localNode()])).toEqual([null, null]);
    host.state.data = [{ type: "node", name: "pve", local: 1 }];
    expect(await Promise.all([pve.localNode(), pve.localNode(), pve.localNode()])).toEqual(["pve", "pve", "pve"]);
    expect(await pve.localNode()).toBe("pve");
    expect(host.state.asked).toEqual(["cluster/status", "cluster/status"]);
  });
});

describe.concurrent("a cluster node that is off", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "pve-node-"));
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(dir, "k.pem"), "-out", join(dir, "c.pem"), "-days", "1", "-subj", "/CN=localhost"], { stdio: "ignore" });
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  /** pveproxy passes reads for the node "off" on, and says 595 only when it is told to. */
  async function cluster(t: TestContext) {
    const host = await fakeHost(dir);
    t.onTestFinished(host.close);
    const time = { now: 0 };
    host.state.on = true;
    host.state.hold = (path) => path.startsWith("nodes/off/");
    const pve = createPve(host.config, { connectTimeoutMs: CONNECT_MS, now: () => time.now });
    const get = (path: string, options = {}) => outcome(pve.request("GET", path, options));
    const toOff = () => host.state.asked.filter((p) => p.startsWith("nodes/off/")).length;
    const fail = (text = "No route to host") => {
      Object.assign(host.state, { status: 595, statusText: text });
      host.state.release();
      Object.assign(host.state, { status: 200, statusText: undefined });
    };
    return { host, time, pve, get, toOff, fail };
  }

  it("fails the reads that wait for it with the first answer, and later ones at once", async (t) => {
    const { host, get, toOff, fail } = await cluster(t);
    const page = Array.from({ length: 10 }, (_, i) => get(`nodes/off/r${i}`));
    const other = get("nodes/on/qemu/100/config");
    await t.expect.poll(() => host.state.open.length).toBe(READS.other);
    fail();
    expect((await Promise.all(page)).map((o) => o.result)).toEqual(page.map(() => "595 answered"));
    expect((await other).result).toBe("ok");
    expect((await get("nodes/off/again")).result).toBe("595 answered");
    expect(toOff()).toBe(READS.other);
  });

  it("asks again with one read after a while, and is back with its first answer", async (t) => {
    const { host, time, get, toOff, fail } = await cluster(t);
    const first = get("nodes/off/a");
    await t.expect.poll(() => host.state.open.length).toBe(1);
    fail();
    await first;
    time.now += DOWN_WINDOW_MS;
    const second = get("nodes/off/b");
    await t.expect.poll(() => host.state.open.length).toBe(1);
    expect((await get("nodes/off/c")).result).toBe("595 answered");
    expect(toOff()).toBe(2);
    host.state.release();
    expect((await second).result).toBe("ok");
    host.state.hold = () => false;
    expect((await get("nodes/off/d")).result).toBe("ok");
  });

  it("never holds back a write, a probe, another node, or what needs no answer from the node", async (t) => {
    const { host, pve, get, fail } = await cluster(t);
    const first = get("nodes/off/a");
    await t.expect.poll(() => host.state.open.length).toBe(1);
    fail();
    await first;
    host.state.hold = () => false;
    // The guest firewall is read from the cluster's own files.
    for (const path of ["nodes/on/status", "cluster/resources", "nodes/off/qemu/100/firewall/rules", "nodes/off/lxc/101/firewall/options"]) expect((await get(path)).result).toBe("ok");
    expect((await get("nodes/off/b")).result).toBe("595 answered");
    expect((await outcome(pve.request("POST", "nodes/off/qemu/100/status/start"))).result).toBe("ok");
    expect((await get("nodes/off/c")).result).toBe("ok");
  });

  it("does not remember a refused connection: that is pvedaemon on the node itself, and costs no time", async (t) => {
    const { host, get, fail } = await cluster(t);
    const first = get("nodes/off/a");
    await t.expect.poll(() => host.state.open.length).toBe(1);
    fail("Connection refused");
    expect((await first).result).toBe("595 answered");
    host.state.hold = () => false;
    expect((await get("nodes/off/b")).result).toBe("ok");
  });
});
