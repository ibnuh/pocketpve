import { createServer as createHttps } from "node:https";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, type TestContext } from "vitest";
import { createPve, DOWN_WINDOW_MS, PveError, withSharedReads } from "./pve.ts";
import { pveTls } from "./tls.ts";

/** Long enough for a TLS handshake on a busy machine: the tests wait for it side by side. */
const CONNECT_MS = 2000;

/** A Proxmox that is switched off (TCP accepts, TLS never answers), or on. */
async function fakeHost(dir: string) {
  const state = { on: false, status: 200, hang: false, connects: 0, data: "ok", total: undefined as unknown };
  const held = new Set<Socket>();
  const https = createHttps({ key: readFileSync(join(dir, "k.pem")), cert: readFileSync(join(dir, "c.pem")) }, (_req, res) => {
    if (state.hang) return;
    res.statusCode = state.status;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ data: state.data, total: state.total }));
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
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(dir, "k.pem"), "-out", join(dir, "c.pem"), "-days", "1", "-subj", "/CN=localhost"], { stdio: "ignore" });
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
    expect(host.state.connects - before).toBe(1);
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

describe("the pinned websocket agent", () => {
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
