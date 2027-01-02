import { createServer, type Server } from "node:http";
import { connect as tcpConnect, type AddressInfo } from "node:net";
import { EventEmitter } from "node:events";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { loadConfig } from "./config.ts";
import { MAX_PENDING_VNC, createConsoles } from "./console.ts";
import { PveError, type Pve } from "./pve.ts";
import { SESSION_TTL_S, signSession } from "./session.ts";
import { createShells, hasPython, type Shells } from "./shell.ts";
import { createHostRegistry, makeHost, type Hosts } from "./hosts.ts";
import type { ActivityInput } from "./activity/types.ts";
import { AppLock } from "./auth/applock.ts";
import { Sessions } from "./auth/sessions.ts";
import { vncResponse } from "./vnc-login.ts";

// A stand-in for PVE: termproxy/vncproxy tickets plus the websocket they lead to.
const baseEnv = {
  PVE_URL: "https://pve.test:8006",
  PVE_TOKEN_ID: "root@pam!t",
  PVE_TOKEN_SECRET: "secret",
  APP_PASSWORD: "test-password-1",
  SESSION_SECRET: "0123456789abcdef".repeat(3),
};
const config = loadConfig(baseEnv);
const hostsWith = (pve: Pve, shells: Shells | null = null, upgrades: Shells | null = null) =>
  createHostRegistry([makeHost(config.hosts[0]!, { pve, shells, upgrades })]);
const cookie = `pp_session=${signSession(config.sessionKey)}`;
const upstreamSeen: string[] = [];
let upstream: WebSocketServer;
let server: Server;
let origin: string;
let consoles: ReturnType<typeof createConsoles>;
const recorded: ActivityInput[] = [];
let mainHosts: Hosts;

beforeAll(async () => {
  upstream = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise((r) => upstream.once("listening", r));
  upstream.on("connection", (ws, req) => {
    upstreamSeen.push(`connect ${req.url} [${req.headers["sec-websocket-protocol"]}]`);
    if (req.url?.includes("/qemu/")) {
      // A display with a password, as Proxmox sets it, that repeats what it is sent afterwards.
      const challenge = Buffer.alloc(16, 7);
      const turns: [string, Buffer][] = [
        ["RFB 003.008\n", Buffer.from([1, 2])],
        ["\x02", challenge],
        [vncResponse("vncpass1", challenge).toString("latin1"), Buffer.alloc(4)],
        ["\x01", Buffer.from("server-init")],
      ];
      ws.send(Buffer.from("RFB 003.008\n"));
      ws.on("message", (d: Buffer) => {
        const turn = turns.shift();
        if (!turn) return ws.send(d, { binary: true });
        if (d.toString("latin1") === turn[0]) ws.send(turn[1]);
        else ws.close();
      });
      return;
    }
    let authed = false;
    ws.on("message", (d) => {
      const text = d.toString();
      upstreamSeen.push(text);
      if (!authed) {
        authed = true;
        // "OK" glued to the first output, as termproxy may send it.
        return ws.send(Buffer.from(text === "root@pam!t:TICKET+/=\n" ? "OKwelcome" : "NO"));
      }
      const data = text.replace(/^0:\d+:/, "");
      if (data === "bye") ws.close();
      else if (text.startsWith("0:")) ws.send(Buffer.from(`echo:${data}`));
    });
  });
  const upstreamPort = (upstream.address() as AddressInfo).port;

  const pve: Pve = {
    request: async (_method, path) => ({ status: 200, data: { port: 5900, ticket: "TICKET+/=", user: "root@pam!t", password: path.endsWith("vncproxy") ? "vncpass1" : undefined } }),
    websocket: (path) => new WebSocket(`ws://127.0.0.1:${upstreamPort}/${path}`, ["binary"]),
    localNode: async () => "proxmox",
    close: async () => {},
  };
  // A second host whose PVE is down: a terminal that reaches it shows that host's error.
  const down: Pve = { ...pve, request: async () => Promise.reject(new PveError(502, "host b is down")) };
  mainHosts = createHostRegistry([makeHost(config.hosts[0]!, { pve }), makeHost({ ...config.hosts[0]!, id: "b", name: "B" }, { pve: down })]);
  consoles = createConsoles(config, mainHosts, {}, { record: (e) => void recorded.push(e) });
  server = createServer().on("upgrade", consoles.handleUpgrade);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  consoles.closeAll();
  server.close();
  upstream.close();
});

/** What a viewer answers during the login: its version, no password, and a shared display. */
const VNC_ANSWERS = "RFB 003.008\n\x01\x01";

const connect = (path: string) => new WebSocket(origin.replace("http", "ws") + path, { headers: { cookie }, origin });

/** Collects everything a socket receives until it closes. */
function collect(ws: WebSocket): Promise<{ control: string[]; binary: string; code: number }> {
  return new Promise((resolve, reject) => {
    const control: string[] = [];
    let binary = "";
    ws.on("message", (d, isBinary) => (isBinary ? (binary += d.toString()) : control.push(d.toString())));
    ws.on("close", (code) => resolve({ control, binary, code }));
    ws.on("error", reject);
  });
}

/** What the upgrade was answered with: 101 when it opened (and is closed again), 0 when the connection failed. */
const statusOf = (ws: WebSocket) =>
  new Promise<number>((resolve) => {
    ws.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
    ws.on("open", () => (resolve(101), ws.close()));
    ws.on("error", () => resolve(0));
  });

/** Sends a raw upgrade request and returns the status line the server answers with. */
function rawUpgrade(target: string, headers: Record<string, string> = {}): Promise<string> {
  const { port } = new URL(origin);
  return new Promise((resolve, reject) => {
    const socket = tcpConnect(Number(port), "127.0.0.1");
    let out = "";
    socket.on("data", (d) => (out += d.toString("latin1")));
    socket.on("end", () => resolve(out.split("\r\n")[0] ?? ""));
    socket.on("error", reject);
    const lines = [
      `GET ${target} HTTP/1.1`,
      `Host: ${new URL(origin).host}`,
      "Upgrade: websocket",
      "Connection: Upgrade",
      "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
      "Sec-WebSocket-Version: 13",
      ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
    ];
    socket.write(`${lines.join("\r\n")}\r\n\r\n`);
  });
}

describe("upgrade requests", () => {
  it("answers a malformed request target with 400 instead of crashing", async () => {
    expect(await rawUpgrade("//")).toBe("HTTP/1.1 400 Bad Request");
    expect(await rawUpgrade("http://[x")).toBe("HTTP/1.1 400 Bad Request");
    // Still serving.
    expect(await rawUpgrade("/api/console/term?kind=node&node=proxmox")).toBe("HTTP/1.1 401 Unauthorized");
  });
});

describe("app lock", () => {
  it("refuses a locked session's upgrade and closes its open console when it locks", async () => {
    const lock = new AppLock();
    const locked = createConsoles(config, mainHosts, {}, null, lock);
    const srv = createServer().on("upgrade", locked.handleUpgrade);
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const at = `127.0.0.1:${(srv.address() as AddressInfo).port}`;
    const lockedCookie = `pp_session=${signSession(config.sessionKey, undefined, "password", "sidA", { lock: 5 })}`;
    const open = () => new WebSocket(`ws://${at}/api/console/term?kind=lxc&node=proxmox&vmid=109`, { headers: { cookie: lockedCookie }, origin: `http://${at}` });
    try {
      // No record of the session (a restart): locked, so refused.
      const refused = await statusOf(open());
      expect(refused).toBe(423);
      lock.verify("sidA");
      const ws = open();
      const done = collect(ws);
      await new Promise((r) => ws.once("open", r));
      lock.lock("sidA");
      expect((await done).code).toBe(1008);
    } finally {
      locked.closeAll();
      srv.close();
    }
  });
});

describe("sessions ended early", () => {
  it("closes open consoles on \"sign out other devices\" and refuses the old cookie's upgrade", async () => {
    const signedIn = Sessions.memory(config.sessionKey);
    const consoles = createConsoles(config, mainHosts, {}, null, null, signedIn);
    const srv = createServer().on("upgrade", consoles.handleUpgrade);
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const at = `127.0.0.1:${(srv.address() as AddressInfo).port}`;
    const open = (value: string) =>
      new WebSocket(`ws://${at}/api/console/term?kind=lxc&node=proxmox&vmid=109`, { headers: { cookie: `pp_session=${value}` }, origin: `http://${at}` });
    const refused = (value: string) => statusOf(open(value));
    try {
      const old = signedIn.sign({ method: "password", sid: "other" });
      // Signed before the sign-out: a second later it would be a new cookie, and let in.
      const mine = signSession(config.sessionKey, undefined, "password", "mine");
      const ws = open(old);
      const done = collect(ws);
      await new Promise((r) => ws.once("open", r));
      await signedIn.endOthers("mine");
      expect((await done).code).toBe(1008);
      expect(await refused(old)).toBe(401);
      // The old cookie of the session that asked may finish requests, not open a console.
      expect(await refused(mine)).toBe(401);
      const fresh = open(signedIn.sign({ method: "password", sid: "mine" }));
      await new Promise((r) => fresh.once("open", r));
      fresh.close();
    } finally {
      consoles.closeAll();
      srv.close();
    }
  });
});

/** Sends the frame over and over in a session that locks 400 ms after the console opened. Gives the
 *  close code, or for a console that `stays`: "open" when it still is after a second. */
async function keepSending(ws: WebSocket, lock: AppLock, sid: string, frame: string | Buffer, stays: boolean) {
  const done = collect(ws).then(({ code }) => code);
  await new Promise((r) => ws.once("open", r));
  lock.verify(sid, Date.now() - 60_000 + 400); // not before: opening can take that long on a busy machine
  const busy = setInterval(() => ws.readyState === WebSocket.OPEN && ws.send(frame), 40);
  const code = await (stays ? Promise.race([done, new Promise((r) => setTimeout(() => r("open"), 1000))]) : done);
  clearInterval(busy);
  ws.close();
  return code;
}

// Side by side: each test has a server and a lock of its own, and most of its time is waiting.
describe.concurrent("app lock timeout and sign-out", () => {
  // Not much shorter: a busy machine would miss a pong, and the socket is dropped (1006).
  const BEAT_MS = 600;
  async function serve(heartbeatMs: number) {
    const lock = new AppLock();
    const consoles = createConsoles(config, mainHosts, { heartbeatMs }, null, lock);
    const srv = createServer().on("upgrade", consoles.handleUpgrade);
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const at = `127.0.0.1:${(srv.address() as AddressInfo).port}`;
    const open = (sessionCookie: string) =>
      new WebSocket(`ws://${at}/api/console/term?kind=lxc&node=proxmox&vmid=109`, { headers: { cookie: sessionCookie }, origin: `http://${at}` });
    return { lock, open, close: () => (consoles.closeAll(), srv.close()) };
  }

  /** Keeps sending `frame` from a session about to lock: 1008 when the console closes, "open" when it stays. */
  function run(s: Awaited<ReturnType<typeof serve>>, sid: string, frame: string, stays = false) {
    s.lock.verify(sid);
    return keepSending(s.open(`pp_session=${signSession(config.sessionKey, undefined, "password", sid, { lock: 1 })}`), s.lock, sid, frame, stays);
  }

  it("closes an idle console once the app lock's time runs out, without waiting for input", async () => {
    const s = await serve(BEAT_MS);
    try {
      const sessionCookie = `pp_session=${signSession(config.sessionKey, undefined, "password", "sidIdle", { lock: 1 })}`;
      s.lock.verify("sidIdle");
      const ws = s.open(sessionCookie);
      const done = collect(ws);
      await new Promise((r) => ws.once("open", r));
      s.lock.verify("sidIdle", Date.now() - 60_000 + 500); // last active almost a minute ago
      const started = Date.now();
      const { code } = await done;
      expect(code).toBe(1008);
      expect(Date.now() - started).toBeLessThan(3000);
    } finally {
      s.close();
    }
  });

  it("closes a console when its session's 30 days are over", async () => {
    const s = await serve(BEAT_MS);
    try {
      const almost = Math.floor(Date.now() / 1000) - SESSION_TTL_S + 3;
      const ws = s.open(`pp_session=${signSession(config.sessionKey, almost, "password", "sidOld")}`);
      const done = collect(ws);
      await new Promise((r) => ws.once("open", r));
      expect((await done).code).toBe(1008);
    } finally {
      s.close();
    }
  });

  it("counts typing as activity, but not the page reporting what it has drawn", async () => {
    const s = await serve(BEAT_MS);
    try {
      // A log that keeps running on an unattended phone does not keep it unlocked.
      expect(await Promise.all([run(s, "sidWatch", "2:4096:"), run(s, "sidAway", "4:"), run(s, "sidType", "0:1:x", true)])).toEqual([1008, 1008, "open"]);
    } finally {
      s.close();
    }
  });

  it("does not count a resize or what the terminal answers by itself", async () => {
    const s = await serve(BEAT_MS);
    const input = (data: string) => `0:${Buffer.byteLength(data)}:${data}`;
    try {
      const replies = [
        "\x1b[24;80R",
        "\x1b[?1;2c",
        "\x1b[>0;276;0c",
        "\x1b[0n",
        "\x1b[I",
        "\x1b[O",
        "\x1b[?2004;1$y",
        "\x1b]11;rgb:0000/0000/0000\x1b\\",
        "\x1bP1$r0m\x1b\\",
      ];
      const frames = [...replies.map(input), "1:80:24:"];
      expect(await Promise.all(frames.map((frame, i) => run(s, `sidReply${i}`, frame)))).toEqual(frames.map(() => 1008));
      // Keys that look nearly the same do count: an arrow, and Alt+].
      expect(await Promise.all([run(s, "sidArrow", input("\x1b[A"), true), run(s, "sidAlt", input("\x1b]"), true)])).toEqual(["open", "open"]);
    } finally {
      s.close();
    }
  });

  it("counts VNC keys, pointer and paste as activity, not what the viewer sends by itself", async () => {
    const lock = new AppLock();
    const consoles = createConsoles(config, mainHosts, { heartbeatMs: BEAT_MS }, null, lock);
    const srv = createServer().on("upgrade", consoles.handleUpgrade);
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const at = `127.0.0.1:${(srv.address() as AddressInfo).port}`;
    const msg = (length: number, ...head: number[]) => Buffer.concat([Buffer.from(head), Buffer.alloc(length - head.length)]);
    const update = msg(10, 3, 1);
    const fence = msg(9, 248);
    const encodings = msg(12, 2, 0, 0, 2);
    const key = msg(8, 4, 1);
    const cutText = (length: number, flags: number) => {
      const b = msg(12, 6);
      b.writeInt32BE(length, 4);
      b[8] = flags;
      return b;
    };
    try {
      const run = async (sid: string, frame: Buffer, stays = false) => {
        lock.verify(sid);
        const { id } = await consoles.vnc(mainHosts.list[0]!, "proxmox", 100);
        const cookie = `pp_session=${signSession(config.sessionKey, undefined, "password", sid, { lock: 1 })}`;
        return keepSending(new WebSocket(`ws://${at}/api/console/vnc/${id}`, { headers: { cookie }, origin: `http://${at}` }), lock, sid, frame, stays);
      };
      const machine = [update, fence, encodings, msg(20, 0), msg(10, 150, 1), Buffer.concat([fence, update]), cutText(-4, 0x02), cutText(-4, 0x11)];
      expect(await Promise.all(machine.map((frame, i) => run(`sidAuto${i}`, frame)))).toEqual(machine.map(() => 1008));
      const person = [
        key,
        msg(6, 5),
        msg(7, 5, 0x80),
        msg(12, 255, 0),
        cutText(4, 0),
        cutText(-4, 0x08),
        Buffer.concat([update, fence, encodings, key]),
      ];
      expect(await Promise.all(person.map((frame, i) => run(`sidPerson${i}`, frame, true)))).toEqual(person.map(() => "open"));
    } finally {
      consoles.closeAll();
      srv.close();
    }
  });

  it("closes a console opened before the app lock was turned on, without waiting for input", async () => {
    const s = await serve(BEAT_MS);
    try {
      const ws = s.open(`pp_session=${signSession(config.sessionKey, undefined, "password", "sidLater")}`);
      const done = collect(ws);
      await new Promise((r) => ws.once("open", r));
      s.lock.start("sidLater", 1, Date.now() - 60_000 + 300);
      const { code } = await done;
      expect(code).toBe(1008);
    } finally {
      s.close();
    }
  });

  it("closes the console of a session without the app lock when that session signs out", async () => {
    const s = await serve(30_000);
    try {
      const ws = s.open(`pp_session=${signSession(config.sessionKey, undefined, "password", "sidPlain")}`);
      const done = collect(ws);
      await new Promise((r) => ws.once("open", r));
      s.lock.lock("sidPlain"); // what POST /api/auth/logout does
      expect((await done).code).toBe(1008);
    } finally {
      s.close();
    }
  });
});

describe("input after lock or sign-out", () => {
  async function serve(sid: string) {
    const lock = new AppLock();
    const events: string[] = [];
    const consoles = createConsoles(config, mainHosts, { heartbeatMs: 30_000, closeGraceMs: 300 }, { record: (e) => void events.push(e.action) }, lock);
    const srv = createServer().on("upgrade", consoles.handleUpgrade);
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const at = `127.0.0.1:${(srv.address() as AddressInfo).port}`;
    /** A client that has stopped reading: it never sees, so never answers, the server's close. */
    const openDeaf = async (claims: { lock?: number } = {}, path = "term?kind=lxc&node=proxmox&vmid=109") => {
      const sessionCookie = `pp_session=${signSession(config.sessionKey, undefined, "password", sid, claims)}`;
      const ws = new WebSocket(`ws://${at}/api/console/${path}`, { headers: { cookie: sessionCookie }, origin: `http://${at}` });
      let first: () => void;
      const spoken = new Promise<void>((r) => (first = r));
      ws.once("message", () => first());
      ws.on("error", () => {});
      await spoken; // ready, or the VNC greeting
      (ws as unknown as { _socket: { pause(): void } })._socket.pause();
      return ws;
    };
    const gone = async () => {
      for (const deadline = Date.now() + 2000; !events.includes("console.close") && Date.now() < deadline; ) await new Promise((r) => setTimeout(r, 20));
      return events.includes("console.close");
    };
    return { lock, openDeaf, gone, consoles, close: () => (consoles.closeAll(), srv.close()) };
  }
  const settle = () => new Promise((r) => setTimeout(r, 100));

  it("forwards nothing once the lock has run out, and drops a client that ignores the close", async () => {
    const s = await serve("sidLate");
    try {
      s.lock.verify("sidLate", Date.now() - 60_000 + 500);
      const ws = await s.openDeaf({ lock: 1 });
      await new Promise((r) => setTimeout(r, 600));
      ws.send("0:5:late1");
      ws.send("0:5:late2");
      await settle();
      expect(upstreamSeen.filter((t) => t.includes("late"))).toEqual([]);
      expect(await s.gone()).toBe(true);
      ws.terminate();
    } finally {
      s.close();
    }
  });

  it("forwards nothing after sign-out", async () => {
    const s = await serve("sidOut");
    try {
      const ws = await s.openDeaf();
      ws.send("0:6:before");
      await settle();
      s.lock.lock("sidOut");
      ws.send("0:5:after");
      await settle();
      expect(upstreamSeen).toContain("0:6:before");
      expect(upstreamSeen).not.toContain("0:5:after");
      expect(await s.gone()).toBe(true);
      ws.terminate();
    } finally {
      s.close();
    }
  });

  it("forwards no VNC input after sign-out", async () => {
    const s = await serve("sidVnc");
    try {
      const echoed: string[] = [];
      upstream.once("connection", (peer) => peer.on("message", (d) => echoed.push(d.toString("latin1"))));
      const { id } = await s.consoles.vnc(mainHosts.list[0]!, "proxmox", 100);
      const ws = await s.openDeaf({}, `vnc/${id}`);
      ws.send(VNC_ANSWERS);
      ws.send("key-before");
      await settle();
      s.lock.lock("sidVnc");
      ws.send("key-after");
      await settle();
      expect(echoed).toHaveLength(5); // the server's own login, and the key
      expect(echoed.at(-1)).toBe("key-before");
      ws.terminate();
    } finally {
      s.close();
    }
  });

  it("locks a console that was opened before the app lock was turned on, on its next input", async () => {
    const s = await serve("sidNew");
    try {
      const ws = await s.openDeaf();
      s.lock.verify("sidNew", Date.now() - 120_000);
      s.lock.start("sidNew", 1, Date.now() - 120_000); // turned on two minutes ago, idle since
      ws.send("0:5:stale");
      await settle();
      expect(upstreamSeen).not.toContain("0:5:stale");
      expect(await s.gone()).toBe(true);
      ws.terminate();
    } finally {
      s.close();
    }
  });
});

describe("host selection", () => {
  it("opens the terminal on the host named in ?host=, and refuses an unknown one", async () => {
    expect(await rawUpgrade("/api/console/term?kind=node&node=proxmox&host=nope", { cookie, origin })).toBe("HTTP/1.1 400 Bad Request");
    const { control } = await collect(connect("/api/console/term?kind=lxc&node=proxmox&vmid=109&host=b"));
    expect(control).toEqual(['{"type":"error","message":"host b is down"}']);
  });
});

describe("terminal bridge", () => {
  it("does the ticket handshake, strips OK, queues early input and closes with upstream", async () => {
    upstreamSeen.length = 0;
    const ws = connect("/api/console/term?kind=lxc&node=proxmox&vmid=109");
    const done = collect(ws);
    ws.on("open", () => {
      ws.send("1:80:24:"); // before ready: must be queued, not dropped
      ws.send("0:2:hi");
      ws.send("2"); // not ours to forward
      ws.send(Buffer.from("0:3:bin")); // binary frames are ignored
      setTimeout(() => ws.send("0:3:bye"), 150);
    });
    const { control, binary, code } = await done;
    expect(control).toEqual(['{"type":"ready"}']);
    expect(binary).toBe("welcomeecho:hi");
    expect(code).toBe(1005);
    expect(upstreamSeen).toEqual([
      "connect /nodes/proxmox/lxc/109/vncwebsocket?port=5900&vncticket=TICKET%2B%2F%3D [binary]",
      "root@pam!t:TICKET+/=\n",
      "1:80:24:",
      "0:2:hi",
      "0:3:bye",
    ]);
  });

  it("starts with the size in the address, and keeps the page's own reports to itself", async () => {
    upstreamSeen.length = 0;
    const ws = connect("/api/console/term?kind=lxc&node=proxmox&vmid=109&cols=48&rows=40");
    const done = collect(ws);
    ws.on("open", () => {
      ws.send("2:0:");
      ws.send("3:");
      ws.send("4:");
      setTimeout(() => ws.send("0:3:bye"), 100);
    });
    await done;
    expect(upstreamSeen.slice(2)).toEqual(["1:48:40:", "0:3:bye"]);

    upstreamSeen.length = 0;
    const odd = connect("/api/console/term?kind=lxc&node=proxmox&vmid=109&cols=48:40:%0a0:3:bye&rows=1");
    const oddDone = collect(odd);
    odd.on("open", () => setTimeout(() => odd.send("0:3:bye"), 100));
    await oddDone;
    expect(upstreamSeen.slice(2)).toEqual(["0:3:bye"]);
  });

  it("uses the node path for the node shell", async () => {
    upstreamSeen.length = 0;
    const ws = connect("/api/console/term?kind=node&node=proxmox");
    const done = collect(ws);
    ws.on("open", () => ws.send("0:3:bye"));
    await done;
    expect(upstreamSeen[0]).toMatch(/^connect \/nodes\/proxmox\/vncwebsocket\?/);
  });
});

describe.skipIf(!hasPython())("node shell over ssh", () => {
  // /bin/sh stands in for ssh; "proxmox" is the node the fake PVE calls local.
  let shellServer: Server;
  let shellOrigin: string;
  const shells = createShells({ command: ["/bin/sh", "-c", "echo local-shell; exec /bin/sh"], sizeWaitMs: 50 });

  beforeAll(async () => {
    const upstreamPort = (upstream.address() as AddressInfo).port;
    const pve: Pve = {
      request: async () => ({ status: 200, data: { port: 5900, ticket: "TICKET+/=", user: "root@pam!t" } }),
      websocket: (path) => new WebSocket(`ws://127.0.0.1:${upstreamPort}/${path}`, ["binary"]),
      localNode: async () => "proxmox",
      close: async () => {},
    };
    const withShells = createConsoles(loadConfig({ ...baseEnv, APP_ALLOWED_HOSTS: "127.0.0.1" }), hostsWith(pve, shells));
    shellServer = createServer().on("upgrade", withShells.handleUpgrade);
    await new Promise<void>((r) => shellServer.listen(0, "127.0.0.1", r));
    shellOrigin = `http://127.0.0.1:${(shellServer.address() as AddressInfo).port}`;
  });
  afterAll(() => {
    shells.closeAll();
    shellServer.close();
  });
  const open = (path: string, headers: Record<string, string> = {}) =>
    new WebSocket(shellOrigin.replace("http", "ws") + path, { headers: { cookie, ...headers }, origin: shellOrigin });

  it("runs the local node on the pty bridge, first resize included, and never asks PVE", async () => {
    upstreamSeen.length = 0;
    const ws = open("/api/console/term?kind=node&node=proxmox");
    const done = collect(ws);
    ws.on("open", () => {
      ws.send("1:97:31:"); // sent at once: must survive the lookup of the local node
      ws.send("0:18:stty size; exit 0\n");
    });
    const { control, binary } = await done;
    expect(control).toEqual(['{"type":"ready"}']);
    expect(binary).toContain("local-shell");
    expect(binary).toMatch(/\b31 97\r\n/);
    expect(upstreamSeen).toEqual([]);
    expect(shells.active).toBe(0);
  });

  it("starts the shell at the size in the address, without waiting for a resize", async () => {
    const ws = open("/api/console/term?kind=node&node=proxmox&cols=61&rows=17");
    const done = collect(ws);
    ws.on("open", () => ws.send("0:18:stty size; exit 0\n"));
    expect((await done).binary).toMatch(/\b17 61\r\n/);
  });

  it("still uses termproxy for containers and for other nodes", async () => {
    for (const [path, upstreamPath] of [
      ["/api/console/term?kind=lxc&node=proxmox&vmid=109", "/nodes/proxmox/lxc/109/vncwebsocket"],
      ["/api/console/term?kind=node&node=other", "/nodes/other/vncwebsocket"],
    ] as const) {
      upstreamSeen.length = 0;
      const ws = open(path);
      const done = collect(ws);
      ws.on("open", () => ws.send("0:3:bye"));
      expect((await done).binary).toBe("welcome");
      expect(upstreamSeen[0]).toContain(`connect ${upstreamPath}?`);
    }
  });

  it("refuses upgrades for hosts outside APP_ALLOWED_HOSTS", async () => {
    const status = (headers: Record<string, string>) => statusOf(open("/api/console/term?kind=node&node=other", headers));
    expect(await status({ host: "evil.example" })).toBe(421);
    expect(await status({ "x-forwarded-host": "evil.example" })).toBe(421);
    expect(await status({})).toBe(101);
  });

  it("drops the connection of a refused upgrade even when the client keeps its half open", async () => {
    const sockets = new Set<import("node:net").Socket>();
    const track = (s: import("node:net").Socket) => {
      sockets.add(s);
      s.on("close", () => sockets.delete(s));
    };
    shellServer.on("connection", track);
    const client = tcpConnect({ port: (shellServer.address() as AddressInfo).port, host: "127.0.0.1", allowHalfOpen: true });
    client.write("GET /api/console/term?kind=node&node=other HTTP/1.1\r\nHost: pocket.test\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
    client.on("error", () => {});
    await new Promise((resolve) => client.on("end", resolve).resume());
    await expect.poll(() => sockets.size).toBe(0);
    shellServer.off("connection", track);
    client.destroy();
  });
});

describe("upgrade terminal", () => {
  it("is refused without SSH and never falls back to termproxy", async () => {
    const used: string[] = [];
    const pve: Pve = {
      request: async (_m, path) => (used.push(path), { status: 200, data: {} }),
      websocket: (path) => {
        used.push(path);
        throw new Error("not used");
      },
      localNode: async () => "proxmox",
      close: async () => {},
    };
    const noSsh = createConsoles(config, hostsWith(pve));
    const srv = createServer().on("upgrade", noSsh.handleUpgrade);
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const o = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    const { control } = await collect(new WebSocket(`${o.replace("http", "ws")}/api/console/term?kind=upgrade&node=proxmox`, { headers: { cookie }, origin: o }));
    expect(control).toEqual([JSON.stringify({ type: "error", message: "Upgrading from PocketPVE needs SSH_TARGET (and python3 on the PocketPVE machine)." })]);
    expect(used).toEqual([]);
    noSsh.closeAll();
    srv.close();
  });

  it("is refused in read-only mode", async () => {
    const readOnly = createConsoles(loadConfig({ ...baseEnv, READ_ONLY: "1" }), hostsWith({} as Pve));
    const ro = createServer().on("upgrade", readOnly.handleUpgrade);
    await new Promise<void>((r) => ro.listen(0, "127.0.0.1", r));
    const roOrigin = `http://127.0.0.1:${(ro.address() as AddressInfo).port}`;
    const status = await statusOf(new WebSocket(`${roOrigin.replace("http", "ws")}/api/console/term?kind=upgrade&node=proxmox`, { headers: { cookie }, origin: roOrigin }));
    expect(status).toBe(403);
    readOnly.closeAll();
    ro.close();
  });

  describe.skipIf(!hasPython())("over ssh", () => {
    // A script that prompts like apt-get stands in for `ssh … apt-get dist-upgrade`.
    let ended = 0;
    const upgrades = createShells({
      command: ["/bin/sh", "-c", "printf 'Do you want to continue? [Y/n] '; read a; echo got:$a; exit 3"],
      max: 1,
      sizeWaitMs: 50,
      name: "Upgrade",
      reportExit: "apt-get dist-upgrade",
      onEnd: () => ended++,
    });
    let up: Server;
    let upOrigin: string;
    beforeAll(async () => {
      const pve = { localNode: async () => "proxmox" } as Pve;
      // A second host without SSH: `?host=b` must not reach the first host's upgrade terminal.
      const hosts = createHostRegistry([
        makeHost(config.hosts[0]!, { pve, upgrades }),
        makeHost({ ...config.hosts[0]!, id: "b", name: "B" }, { pve }),
      ]);
      const withUpgrades = createConsoles(config, hosts);
      up = createServer().on("upgrade", withUpgrades.handleUpgrade);
      await new Promise<void>((r) => up.listen(0, "127.0.0.1", r));
      upOrigin = `http://127.0.0.1:${(up.address() as AddressInfo).port}`;
    });
    afterAll(() => {
      upgrades.closeAll();
      up.close();
    });
    const open = (path: string) => new WebSocket(upOrigin.replace("http", "ws") + path, { headers: { cookie }, origin: upOrigin });

    it("runs the command interactively, reports its exit status and allows one at a time", async () => {
      const ws = open("/api/console/term?kind=upgrade&node=proxmox");
      const done = collect(ws);
      ws.on("open", () => ws.send("1:80:24:"));
      // A second upgrade while the first is waiting for its answer.
      const second = new Promise<Awaited<ReturnType<typeof collect>>>((resolve, reject) =>
        ws.once("message", () => {
          collect(open("/api/console/term?kind=upgrade&node=proxmox"))
            .then((r) => {
              ws.send("0:2:n\n");
              resolve(r);
            })
            .catch(reject);
        }),
      );
      expect((await second).control).toEqual([JSON.stringify({ type: "error", message: "Upgrade is already running in another window." })]);
      const { control, binary } = await done;
      expect(control).toEqual(['{"type":"ready"}']);
      expect(binary).toContain("Do you want to continue? [Y/n]");
      expect(binary).toContain("got:n");
      expect(binary).toContain("--- apt-get dist-upgrade ended with exit status 3 ---");
      expect(ended).toBe(1);
      expect(upgrades.active).toBe(0);
    });

    it("runs on the host named in ?host=", async () => {
      const { control } = await collect(open("/api/console/term?kind=upgrade&node=proxmox&host=b"));
      expect(control).toEqual([JSON.stringify({ type: "error", message: "Upgrading from PocketPVE needs SSH_TARGET (and python3 on the PocketPVE machine)." })]);
      expect(upgrades.active).toBe(0);
    });

    it("only upgrades the node behind SSH_TARGET", async () => {
      const { control } = await collect(open("/api/console/term?kind=upgrade&node=other"));
      expect(control).toEqual([JSON.stringify({ type: "error", message: "Only proxmox, the node behind SSH_TARGET, can be upgraded from here." })]);
    });
  });
});

describe("vnc bridge", () => {
  it("logs in before the browser attaches, pipes binary, and is single use", async () => {
    const { id, password } = await consoles.vnc(mainHosts.list[0]!, "proxmox", 106);
    expect(password).toBe("vncpass1");
    await new Promise((r) => setTimeout(r, 100)); // the login is over before anyone listens

    const ws = connect(`/api/console/vnc/${id}`);
    let got = "";
    ws.on("message", (d: Buffer) => {
      got += d.toString("latin1");
      if (got.endsWith("server-init")) for (const part of [VNC_ANSWERS, "client-bytes"]) ws.send(Buffer.from(part));
      else if (got.endsWith("client-bytes")) ws.close();
    });
    await new Promise((r) => ws.on("close", r));
    // All it takes from the browser is there at once: no turn of the login waits for it.
    expect(got).toBe("RFB 003.008\n\x01\x01\0\0\0\0server-initclient-bytes");

    expect(await statusOf(connect(`/api/console/vnc/${id}`))).toBe(404);
  });

  it("limits how many VNC sessions can wait for a browser", async () => {
    const ids: string[] = [];
    for (let i = 0; i < MAX_PENDING_VNC; i++) ids.push((await consoles.vnc(mainHosts.list[0]!, "proxmox", 106)).id);
    await expect(consoles.vnc(mainHosts.list[0]!, "proxmox", 106)).rejects.toMatchObject({ status: 429 });
    // Claiming one frees a slot.
    const ws = connect(`/api/console/vnc/${ids[0]}`);
    await new Promise((r) => ws.on("open", r));
    await expect(consoles.vnc(mainHosts.list[0]!, "proxmox", 106)).resolves.toHaveProperty("id");
    ws.close();
  });
});

describe("a display that ends the login", () => {
  /** What the display answers to each thing it is sent, and then closes. */
  async function withDisplay(answers: Buffer[], ticket: object, use: (c: ReturnType<typeof createConsoles>, host: Hosts["list"][number], at: string, sockets: WebSocketServer) => Promise<void>) {
    const display = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise((r) => display.once("listening", r));
    display.on("connection", (ws) => {
      const turns = [...answers];
      const turn = () => {
        ws.send(turns.shift()!);
        if (!turns.length) ws.close();
      };
      turn();
      ws.on("message", () => turns.length && turn());
    });
    const pve: Pve = {
      request: async () => ({ status: 200, data: { port: 5900, ticket: "T", ...ticket } }),
      websocket: (path) => new WebSocket(`ws://127.0.0.1:${(display.address() as AddressInfo).port}/${path}`, ["binary"]),
      localNode: async () => "proxmox",
      close: async () => {},
    };
    const hosts = hostsWith(pve);
    recorded.length = 0;
    const own = createConsoles(config, hosts, { maxPendingVnc: 1 }, { record: (e) => void recorded.push(e) });
    const srv = createServer().on("upgrade", own.handleUpgrade);
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    try {
      await use(own, hosts.list[0]!, `http://127.0.0.1:${(srv.address() as AddressInfo).port}`, display);
    } finally {
      own.closeAll();
      srv.close();
      display.close();
    }
  }
  const open = (at: string, id: string) => new WebSocket(`${at.replace("http", "ws")}/api/console/vnc/${id}`, { headers: { cookie }, origin: at });
  const closedByAll = (display: WebSocketServer) => vi.waitFor(() => expect(display.clients.size).toBe(0));
  const reason = Buffer.concat([Buffer.from([0, 0, 0, 21]), Buffer.from("password check failed")]);
  const greeting = Buffer.from("RFB 003.008\n");

  it.each([
    { what: "the password", answers: [greeting, Buffer.from([1, 2]), Buffer.alloc(16, 7), Buffer.concat([Buffer.from([0, 0, 0, 1]), reason])], page: "RFB 003.008\n\x01\x01\0\0\0\x01\0\0\0\x15password check failed" },
    { what: "every kind of login", answers: [greeting, Buffer.concat([Buffer.from([0]), reason])], page: "RFB 003.008\n\0\0\0\0\x15password check failed" },
  ])("tells a browser that comes later that $what was refused", async ({ answers, page }) => {
    await withDisplay(answers, {}, async (own, host, at, display) => {
      const { id } = await own.vnc(host, "proxmox", 106);
      await closedByAll(display);
      await new Promise((r) => setTimeout(r, 60));
      // It still counts as one that waits for its browser.
      await expect(own.vnc(host, "proxmox", 106)).rejects.toMatchObject({ status: 429 });
      const { binary } = await collect(open(at, id));
      expect(binary).toBe(page);
      expect(await statusOf(open(at, id))).toBe(404);
      await expect(own.vnc(host, "proxmox", 106)).resolves.toHaveProperty("id");
    });
  });

  it("puts a refused display in the activity log once its browser came, and not before", async () => {
    await withDisplay([greeting, Buffer.concat([Buffer.from([0]), reason])], {}, async (own, host, at, display) => {
      const { id } = await own.vnc(host, "proxmox", 106);
      await closedByAll(display);
      expect(recorded).toEqual([]);
      await collect(open(at, id));
      await vi.waitFor(() => expect(recorded.map((e) => [e.action, e.fields?.term, e.guest?.vmid])).toEqual([["console.open", "vnc", 106], ["console.close", "vnc", 106]]));
    });
  });

  it("forgets a refusal nobody came for after 30 seconds", async () => {
    await withDisplay([greeting, Buffer.concat([Buffer.from([0]), reason])], {}, async (own, host, at, display) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const { id } = await own.vnc(host, "proxmox", 106);
        while (display.clients.size) await new Promise((r) => setImmediate(r));
        await vi.advanceTimersByTimeAsync(30_000);
        expect(await statusOf(open(at, id))).toBe(404);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it("forgets one that closes for another reason at once", async () => {
    await withDisplay([greeting, Buffer.from([1, 2])], {}, async (own, host, at, display) => {
      const { id } = await own.vnc(host, "proxmox", 106);
      await closedByAll(display);
      await vi.waitFor(() => expect(own.vnc(host, "proxmox", 106)).resolves.toHaveProperty("id"));
      expect(await statusOf(open(at, id))).toBe(404);
    });
  });

  it("does not take a password that is no text", async () => {
    await withDisplay([greeting, Buffer.from([1, 2]), Buffer.alloc(16, 7), Buffer.alloc(4)], { password: 12345678 }, async (own, host) => {
      await expect(own.vnc(host, "proxmox", 106)).rejects.toMatchObject({ status: 502 });
    });
  });
});

describe("VNC reservations", () => {
  it("never lets concurrent requests past the pending limit", async () => {
    const upstreamPort = (upstream.address() as AddressInfo).port;
    const slow: Pve = {
      request: () => new Promise((r) => setTimeout(() => r({ status: 200, data: { port: 5900, ticket: "T", password: "p" } }), 30)),
      websocket: (path) => new WebSocket(`ws://127.0.0.1:${upstreamPort}/${path}`, ["binary"]),
      localNode: async () => "proxmox",
      close: async () => {},
    };
    const limited = createConsoles(config, hostsWith(slow), { maxPendingVnc: 2 });
    try {
      const host = hostsWith(slow).list[0]!;
      const results = await Promise.allSettled(Array.from({ length: 6 }, () => limited.vnc(host, "proxmox", 106)));
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(2);
      expect(results.filter((r) => r.status === "rejected").map((r) => (r as PromiseRejectedResult).reason.status)).toEqual([429, 429, 429, 429]);
    } finally {
      limited.closeAll();
    }
  });

  it("fails instead of hanging when the upstream closes before it opens, and frees the slot", async () => {
    const silent: Pve = {
      request: async () => ({ status: 200, data: { port: 5900, ticket: "T" } }),
      websocket: () => {
        const fake = Object.assign(new EventEmitter(), { readyState: 0, terminate: () => {} });
        setTimeout(() => fake.emit("close", 1006, Buffer.alloc(0)), 10);
        return fake as unknown as WebSocket;
      },
      localNode: async () => "proxmox",
      close: async () => {},
    };
    const hosts = hostsWith(silent);
    const limited = createConsoles(config, hosts, { maxPendingVnc: 1 });
    try {
      await expect(limited.vnc(hosts.list[0]!, "proxmox", 106)).rejects.toMatchObject({ status: 502 });
      // The reservation was given back: the next attempt is not refused with 429.
      await expect(limited.vnc(hosts.list[0]!, "proxmox", 106)).rejects.toMatchObject({ status: 502 });
    } finally {
      limited.closeAll();
    }
  });
});

describe("upgrade checks", () => {
  const status = (path: string, headers: Record<string, string>, from: string | undefined) => statusOf(new WebSocket(origin.replace("http", "ws") + path, { headers, origin: from }));

  it("needs a session, a matching origin and a valid target", async () => {
    const path = "/api/console/term?kind=node&node=proxmox";
    expect(await status(path, {}, origin)).toBe(401);
    expect(await status(path, { cookie: `${cookie}x` }, origin)).toBe(401);
    expect(await status(path, { cookie }, "https://evil.example")).toBe(403);
    expect(await status(path, { cookie }, undefined)).toBe(403);
    expect(await status("/api/console/term?kind=lxc&node=proxmox", { cookie }, origin)).toBe(400);
    expect(await status("/api/console/other", { cookie }, origin)).toBe(404);
  });
});

describe("resource limits", () => {
  let limited: ReturnType<typeof createConsoles>;
  let limitedServer: Server;
  let limitedOrigin: string;
  let releaseTicket: () => void = () => {};
  const seen: string[] = [];

  beforeAll(async () => {
    const upstreamPort = (upstream.address() as AddressInfo).port;
    const pve: Pve = {
      // termproxy answers only when the test says so: input piles up before "ready".
      request: () =>
        new Promise((resolve) => {
          releaseTicket = () => resolve({ status: 200, data: { port: 5900, ticket: "TICKET+/=", user: "root@pam!t" } });
        }),
      websocket: (path) => {
        const ws = new WebSocket(`ws://127.0.0.1:${upstreamPort}/${path}`, ["binary"]);
        const send = ws.send.bind(ws);
        ws.send = ((data: string, ...rest: never[]) => {
          seen.push(String(data));
          return send(data, ...rest);
        }) as typeof ws.send;
        return ws;
      },
      localNode: async () => "proxmox",
      close: async () => {},
    };
    limited = createConsoles(config, hostsWith(pve), { maxConsoles: 1, heartbeatMs: 400 });
    limitedServer = createServer().on("upgrade", limited.handleUpgrade);
    await new Promise<void>((r) => limitedServer.listen(0, "127.0.0.1", r));
    limitedOrigin = `http://127.0.0.1:${(limitedServer.address() as AddressInfo).port}`;
  });

  afterAll(() => {
    limited.closeAll();
    limitedServer.close();
  });

  const open = (headers: Record<string, string> = {}, options: { autoPong?: boolean } = {}) =>
    new WebSocket(`${limitedOrigin.replace("http", "ws")}/api/console/term?kind=lxc&node=proxmox&vmid=109`, { headers: { cookie, ...headers }, origin: limitedOrigin, ...options });

  it("caps open consoles, holds at most 64 KiB of early input and drops sockets that stop answering pings", async () => {
    const first = open({}, { autoPong: false });
    const closed = new Promise<number>((resolve) => first.on("close", (code) => resolve(code)));
    await new Promise((r) => first.on("open", r));

    // A second console is refused while the first is open.
    expect(await statusOf(open())).toBe(503);

    // 100 KiB of input before the terminal is ready: only the first 64 KiB is kept.
    const chunk = `0:1024:${"x".repeat(1024)}`;
    for (let i = 0; i < 100; i++) first.send(chunk);
    await new Promise((r) => setTimeout(r, 50));
    releaseTicket();
    await new Promise((r) => setTimeout(r, 150));
    const forwarded = seen.filter((t) => t.startsWith("0:1024:"));
    expect(forwarded.length).toBeGreaterThan(0);
    expect(forwarded.join("").length).toBeLessThanOrEqual(64 * 1024);

    // With pongs off, the heartbeat terminates the socket after a missed ping.
    expect(await closed).toBe(1006);
  });
});

// Side by side: they mostly wait for heartbeats, each on a stand-in of its own.
describe.concurrent("a Proxmox host that vanishes", () => {
  /** A console on its own Proxmox stand-in, whose answers to pings the test switches off. */
  async function consoleOn(pongs: () => boolean) {
    const pve = new WebSocketServer({ port: 0, host: "127.0.0.1", autoPong: false });
    await new Promise((r) => pve.once("listening", r));
    let pings = 0;
    const welcomed = new Set<WebSocket>();
    pve.on("connection", (ws) => {
      ws.once("message", () => {
        ws.send(Buffer.from("OKwelcome"));
        welcomed.add(ws);
      });
      ws.on("ping", () => {
        pings++;
        if (pongs()) ws.pong();
      });
    });
    const client: Pve = {
      request: async () => ({ status: 200, data: { port: 5900, ticket: "T", user: "root@pam!t" } }),
      websocket: (path) => new WebSocket(`ws://127.0.0.1:${(pve.address() as AddressInfo).port}/${path}`, ["binary"]),
      localNode: async () => "proxmox",
      close: async () => {},
    };
    const own = createConsoles(config, hostsWith(client), { heartbeatMs: 400 });
    const http = createServer().on("upgrade", own.handleUpgrade);
    await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
    const at = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
    const ws = new WebSocket(`${at.replace("http", "ws")}/api/console/term?kind=lxc&node=proxmox&vmid=109`, { headers: { cookie }, origin: at });
    const stop = () => {
      own.closeAll();
      http.close();
      for (const c of pve.clients) c.terminate();
      pve.close();
    };
    // Like Proxmox, nothing before the answer to the ticket: the console would refuse it.
    const print = () => welcomed.forEach((c) => c.send(Buffer.from("output")));
    return { ws, pings: () => pings, print, stop };
  }

  it("closes the console with a reason once an answer stays out", async () => {
    let answers = true;
    const { ws, pings, stop } = await consoleOn(() => answers);
    try {
      const done = collect(ws);
      await expect.poll(pings, { timeout: 15_000 }).toBeGreaterThan(3);
      expect(ws.readyState).toBe(WebSocket.OPEN);
      answers = false;
      expect((await done).control).toEqual(['{"type":"ready"}', '{"type":"error","message":"Console connection failed: the Proxmox host stopped answering"}']);
    } finally {
      stop();
    }
  });

  it("keeps a console whose answers are stuck behind its output", async () => {
    let answers = true;
    const { ws, pings, print, stop } = await consoleOn(() => answers);
    const printing = setInterval(print, 20);
    try {
      await expect.poll(pings, { timeout: 15_000 }).toBeGreaterThan(2);
      answers = false;
      const before = pings();
      await expect.poll(pings, { timeout: 15_000 }).toBeGreaterThan(before + 4);
      expect(ws.readyState).toBe(WebSocket.OPEN);
    } finally {
      clearInterval(printing);
      stop();
    }
  });

  it("keeps the console of one that never answers pings", async () => {
    const { ws, pings, stop } = await consoleOn(() => false);
    try {
      await expect.poll(pings, { timeout: 15_000 }).toBeGreaterThan(5);
      expect(ws.readyState).toBe(WebSocket.OPEN);
    } finally {
      stop();
    }
  });
});

describe("activity log", () => {
  it("records each console's open and close with its target, host and duration", async () => {
    recorded.length = 0;
    const ws = connect("/api/console/term?kind=lxc&node=proxmox&vmid=109");
    const done = collect(ws);
    ws.on("open", () => setTimeout(() => ws.close(), 50));
    await done;
    await new Promise((r) => setTimeout(r, 50));
    const upgrade = collect(connect("/api/console/term?kind=upgrade&node=proxmox"));
    await upgrade;
    await new Promise((r) => setTimeout(r, 50));
    expect(recorded.map((e) => [e.action, e.fields?.term, e.guest?.vmid ?? null, e.host])).toEqual([
      ["console.open", "lxc", 109, "default"],
      ["console.close", "lxc", 109, "default"],
      ["console.open", "upgrade", null, "default"],
      ["console.close", "upgrade", null, "default"],
    ]);
    expect(recorded[1]!.durationS).toBeGreaterThanOrEqual(0);
    expect(recorded[0]!.session).toMatch(/^.{6}$/);
    expect(JSON.stringify(recorded)).not.toContain("TICKET");
  });
});
