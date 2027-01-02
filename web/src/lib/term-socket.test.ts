import { describe, expect, it, vi } from "vitest";
import {
  ACK_EVERY,
  ACK_MS,
  TermSocket,
  encodeInput,
  encodeResize,
  parseControl,
  termSocketPath,
  utf8Length,
  wsUrl,
} from "./term-socket.ts";
import type { SocketLike, TermState } from "./term-socket.ts";

describe("encodeInput", () => {
  it("uses the UTF-8 byte length, not the string length", () => {
    expect(encodeInput("ls\r")).toEqual(["0:3:ls\r"]);
    expect(encodeInput("é")).toEqual(["0:2:é"]);
    expect(encodeInput("日本")).toEqual(["0:6:日本"]);
    expect(encodeInput("😀")).toEqual(["0:4:😀"]);
    expect(encodeInput("a€😀")).toEqual(["0:8:a€😀"]);
  });
  it("sends nothing for empty input", () => {
    expect(encodeInput("")).toEqual([]);
  });
  it("counts half a surrogate pair as what is sent for it", () => {
    expect(encodeInput("\ud83d")).toEqual([`0:${utf8Length("\ud83d")}:\ud83d`]);
  });
  it("splits long input on code-point boundaries", () => {
    const frames = encodeInput("ab😀cd", 5);
    // "ab" (2) + emoji (4) would be 6 > 5: the emoji starts a new frame, never cut in half.
    expect(frames).toEqual(["0:2:ab", "0:5:😀c", "0:1:d"]);
  });
  it("keeps colons and control characters in the payload", () => {
    expect(encodeInput("a:b\x03")).toEqual(["0:4:a:b\x03"]);
  });
  it("round-trips a large paste", () => {
    const text = "äö😀x".repeat(700);
    const frames = encodeInput(text);
    expect(frames.length).toBeGreaterThan(1);
    let joined = "";
    for (const f of frames) {
      const m = /^0:(\d+):([\s\S]*)$/.exec(f);
      expect(m).not.toBeNull();
      expect(Number(m![1])).toBeLessThanOrEqual(1024);
      expect(utf8Length(m![2]!)).toBe(Number(m![1]));
      joined += m![2];
    }
    expect(joined).toBe(text);
  });
});

describe("encodeResize", () => {
  it("formats cols and rows", () => {
    expect(encodeResize(80, 24)).toBe("1:80:24:");
    expect(encodeResize(47.9, 30.2)).toBe("1:47:30:");
  });
  it("rejects nonsense sizes", () => {
    expect(encodeResize(0, 24)).toBeUndefined();
    expect(encodeResize(Number.NaN, 24)).toBeUndefined();
    expect(encodeResize(80, 0)).toBeUndefined();
  });
});

describe("parseControl", () => {
  it("reads ready and error", () => {
    expect(parseControl('{"type":"ready"}')).toEqual({ type: "ready" });
    expect(parseControl('{"type":"error","message":"CT 104 not running"}')).toEqual({ type: "error", message: "CT 104 not running" });
    expect(parseControl('{"type":"error"}')).toEqual({ type: "error", message: "Console error" });
  });
  it("ignores anything else", () => {
    expect(parseControl("OK")).toBeUndefined();
    expect(parseControl('{"type":"other"}')).toBeUndefined();
    expect(parseControl("null")).toBeUndefined();
  });
});

describe("urls", () => {
  it("builds the socket path", () => {
    expect(termSocketPath({ kind: "node", node: "proxmox" })).toBe("/api/console/term?kind=node&node=proxmox");
    expect(termSocketPath({ kind: "node", node: "proxmox", vmid: 5 })).toBe("/api/console/term?kind=node&node=proxmox");
    expect(termSocketPath({ kind: "lxc", node: "proxmox", vmid: 9000 })).toBe("/api/console/term?kind=lxc&node=proxmox&vmid=9000");
    expect(termSocketPath({ kind: "upgrade", node: "proxmox", vmid: 5 })).toBe("/api/console/term?kind=upgrade&node=proxmox");
  });
  it("adds a size that is known, and only a sane one", () => {
    const at = { kind: "lxc", node: "proxmox", vmid: 9000 } as const;
    expect(termSocketPath(at, { cols: 48, rows: 40 })).toBe("/api/console/term?kind=lxc&node=proxmox&vmid=9000&cols=48&rows=40");
    expect(termSocketPath(at, { cols: 0, rows: 40 })).toBe("/api/console/term?kind=lxc&node=proxmox&vmid=9000");
  });
  it("follows the page scheme", () => {
    expect(wsUrl("/x", { protocol: "https:", host: "pve.example:8443" })).toBe("wss://pve.example:8443/x");
    expect(wsUrl("/x", { protocol: "http:", host: "10.20.0.2:5173" })).toBe("ws://10.20.0.2:5173/x");
  });
});

class FakeSocket implements SocketLike {
  binaryType = "blob";
  readyState = 0;
  sent: string[] = [];
  closed = false;
  onopen: SocketLike["onopen"] = null;
  onmessage: SocketLike["onmessage"] = null;
  onerror: SocketLike["onerror"] = null;
  onclose: SocketLike["onclose"] = null;
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    this.closed = true;
  }
  // --- test drivers ---
  open(): void {
    this.readyState = 1;
    this.onopen?.({});
  }
  text(data: string): void {
    this.onmessage?.({ data });
  }
  binary(bytes: number[]): void {
    this.onmessage?.({ data: new Uint8Array(bytes).buffer });
  }
  end(code = 1000): void {
    this.readyState = 3;
    this.onclose?.({ code });
  }
}

function setup(timeout?: number, canSkip?: () => boolean) {
  const sockets: FakeSocket[] = [];
  const states: TermState[] = [];
  const data: number[][] = [];
  const drawn: (() => void)[] = [];
  const term = new TermSocket({
    url: () => "ws://x/api/console/term?kind=lxc&node=proxmox&vmid=9000",
    createSocket: () => {
      const s = new FakeSocket();
      sockets.push(s);
      return s;
    },
    onState: (s) => states.push(s),
    onData: (b, done) => {
      data.push([...b]);
      drawn.push(done);
    },
    ...(canSkip ? { canSkip } : {}),
  });
  return { term, sockets, states, data, drawn, last: () => sockets[sockets.length - 1]! };
}

describe("TermSocket", () => {
  it("is connected only after the ready frame, and re-sends the size", () => {
    const t = setup();
    t.term.resize(47, 30);
    t.term.connect();
    expect(t.states.map((s) => s.status)).toEqual(["connecting"]);
    const ws = t.last();
    expect(ws.binaryType).toBe("arraybuffer");
    expect(ws.sent).toEqual([]); // not open yet
    ws.open();
    expect(ws.sent).toEqual(["2:0:", "1:47:30:"]); // it reports what it draws, and its size
    expect(t.term.state.status).toBe("connecting");
    expect(t.term.send("x")).toBe(false); // input before ready is dropped, not queued blindly
    ws.text('{"type":"ready"}');
    expect(t.term.state.status).toBe("connected");
    expect(ws.sent).toEqual(["2:0:", "1:47:30:", "1:47:30:"]);
  });

  it("frames input and resize once connected", () => {
    const t = setup();
    t.term.connect();
    const ws = t.last();
    ws.open();
    ws.text('{"type":"ready"}');
    expect(t.term.send("echo é\r")).toBe(true);
    t.term.resize(100, 40);
    t.term.resize(100, 40); // unchanged: not repeated
    expect(ws.sent).toEqual(["2:0:", "0:8:echo é\r", "1:100:40:"]);
  });

  it("passes binary output through as bytes", () => {
    const t = setup();
    t.term.connect();
    const ws = t.last();
    ws.open();
    ws.text('{"type":"ready"}');
    // "é" split across two frames must not be decoded per frame.
    ws.binary([0x68, 0xc3]);
    ws.binary([0xa9]);
    expect(t.data).toEqual([[0x68, 0xc3], [0xa9]]);
  });

  it("reports what has been drawn, not what has arrived, and only to the socket it came from", () => {
    const t = setup();
    t.term.connect();
    const first = t.last();
    first.open();
    first.text('{"type":"ready"}');
    const acks = (ws: FakeSocket) => ws.sent.filter((f) => f.startsWith("2:"));
    const piece = Array<number>(ACK_EVERY / 2).fill(65);
    for (let i = 0; i < 4; i++) first.binary(piece);
    expect(acks(first)).toEqual(["2:0:"]); // arrived, nothing drawn yet
    t.drawn[0]!();
    expect(acks(first)).toEqual(["2:0:"]); // not worth a frame yet
    t.drawn[1]!();
    expect(acks(first)).toEqual(["2:0:", `2:${ACK_EVERY}:`]);

    // A new connection counts from zero; what the old one still draws is not reported to it.
    first.end(1006);
    t.term.connect();
    const second = t.last();
    second.open();
    second.text('{"type":"ready"}');
    t.drawn[2]!();
    second.binary(piece);
    second.binary(piece);
    t.drawn[4]!();
    expect([acks(first).length, acks(second)]).toEqual([2, ["2:0:"]]);
  });

  it("reports as soon as all is drawn, once per frame at most", () => {
    let now = 1000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const t = setup();
    t.term.connect();
    const ws = t.last();
    ws.open();
    ws.text('{"type":"ready"}');
    const draw = (ms: number) => {
      now += ms;
      ws.binary([65]);
      t.drawn.at(-1)!();
    };
    draw(ACK_MS);
    draw(1);
    draw(1);
    expect(ws.sent).toEqual(["2:0:", "2:1:"]);
    draw(ACK_MS);
    expect(ws.sent).toEqual(["2:0:", "2:1:", "2:4:"]);
    vi.restoreAllMocks();
  });

  it("says when the page goes to the background, and reports again when it is back", () => {
    const t = setup();
    t.term.connect();
    const ws = t.last();
    ws.open();
    ws.text('{"type":"ready"}');
    t.term.setWatched(false);
    t.term.setWatched(false);
    ws.binary(Array<number>(ACK_EVERY).fill(65));
    t.drawn[0]!(); // drawn, but a report would bring the short window back
    expect(ws.sent).toEqual(["2:0:", "4:"]);
    t.term.setWatched(true);
    expect(ws.sent).toEqual(["2:0:", "4:", `2:${ACK_EVERY}:`]);

    // Reconnected in the background: silent from the start.
    t.term.setWatched(false);
    ws.end(1006);
    t.term.connect();
    t.last().open();
    expect(t.last().sent).toEqual([]);
  });

  it("asks to skip waiting output after Ctrl+C alone, and only where that is allowed", () => {
    let normal = true;
    const t = setup(undefined, () => normal);
    t.term.connect();
    const ws = t.last();
    ws.open();
    ws.text('{"type":"ready"}');
    t.term.send("\x03");
    t.term.send("a\x03"); // pasted text, not the key
    normal = false;
    t.term.send("\x03");
    expect(ws.sent.slice(1)).toEqual(["0:1:\x03", "3:", "0:2:a\x03", "0:1:\x03"]);

    const plain = setup();
    plain.term.connect();
    plain.last().open();
    plain.last().text('{"type":"ready"}');
    plain.term.send("\x03");
    expect(plain.last().sent.slice(1)).toEqual(["0:1:\x03"]);
  });

  it("reports the server's error message as the close reason", () => {
    const t = setup();
    t.term.connect();
    const ws = t.last();
    ws.open();
    ws.text('{"type":"error","message":"CT 9000 is not running"}');
    ws.end(1000);
    expect(t.term.state).toEqual({ status: "closed", reason: "CT 9000 is not running", wasConnected: false });
  });

  it("distinguishes refused, ended and lost connections", () => {
    const refused = setup();
    refused.term.connect();
    refused.last().end(1006);
    expect(refused.term.state).toMatchObject({ status: "closed", wasConnected: false });
    expect((refused.term.state as { reason: string }).reason).toMatch(/Could not connect/);

    const ended = setup();
    ended.term.connect();
    ended.last().open();
    ended.last().text('{"type":"ready"}');
    ended.last().end(1000);
    expect(ended.term.state).toEqual({ status: "closed", reason: "Session ended", wasConnected: true });

    const lost = setup();
    lost.term.connect();
    lost.last().open();
    lost.last().text('{"type":"ready"}');
    lost.last().end(1006);
    expect(lost.term.state).toEqual({ status: "closed", reason: "Connection lost", wasConnected: true });
  });

  it("never reconnects by itself; connect() starts a fresh attempt", () => {
    const t = setup();
    t.term.resize(80, 24);
    t.term.connect();
    t.term.connect(); // no second socket while connecting
    expect(t.sockets.length).toBe(1);
    const first = t.last();
    first.open();
    first.text('{"type":"ready"}');
    first.end(1006);
    expect(t.sockets.length).toBe(1);
    expect(t.term.send("x")).toBe(false);

    t.term.connect();
    expect(t.sockets.length).toBe(2);
    const second = t.last();
    second.open();
    second.text('{"type":"ready"}');
    expect(second.sent).toEqual(["2:0:", "1:80:24:", "1:80:24:"]);
    // late events from the first socket are ignored
    first.onclose?.({ code: 1006 });
    expect(t.term.state.status).toBe("connected");
    expect(t.states.map((s) => s.status)).toEqual(["connecting", "connected", "closed", "connecting", "connected"]);
  });

  it("times out when the server never gets ready", () => {
    vi.useFakeTimers();
    try {
      const t = setup();
      t.term.connect();
      t.last().open();
      vi.advanceTimersByTime(20_001);
      expect(t.last().closed).toBe(true);
      expect(t.term.state).toEqual({ status: "closed", reason: "Timed out waiting for the console", wasConnected: false });
    } finally {
      vi.useRealTimers();
    }
  });

  it("dispose closes silently, disconnect reports closed", () => {
    const a = setup();
    a.term.connect();
    a.last().open();
    a.term.dispose();
    expect(a.last().closed).toBe(true);
    a.last().end(1000);
    expect(a.states.map((s) => s.status)).toEqual(["connecting"]);

    const b = setup();
    b.term.connect();
    b.last().open();
    b.last().text('{"type":"ready"}');
    b.term.disconnect();
    expect(b.last().closed).toBe(true);
    b.last().end(1000);
    expect(b.states.map((s) => s.status)).toEqual(["connecting", "connected", "closed"]);
    expect(b.term.state).toEqual({ status: "closed", reason: "Disconnected", wasConnected: true });
  });
});
