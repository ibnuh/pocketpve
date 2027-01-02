import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { PTY_HELPER, UPGRADE_COMMAND, createShells, hasPython, parseTermFrame, sshShellCommand, type Shells } from "./shell.ts";
import { FIRST_WINDOW } from "./term-window.ts";

// The bridge is exercised for real: the python helper runs /bin/sh on a pseudo terminal,
// standing in for ssh. Skipped where python3 is missing (the server then falls back as well).
const python = hasPython();

const input = (text: string) => `0:${Buffer.byteLength(text)}:${text}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function gone(pid: number, ms = 4000): Promise<boolean> {
  for (const deadline = Date.now() + ms; Date.now() < deadline; await sleep(25)) if (!alive(pid)) return true;
  return !alive(pid);
}

describe("parseTermFrame", () => {
  const parse = (s: string) => parseTermFrame(Buffer.from(s));
  it("cuts input by utf-8 byte length, colons included", () => {
    expect(parse("0:2:hi")).toEqual({ type: "input", data: Buffer.from("hi") });
    expect(parse("0:5:a:b:c")).toEqual({ type: "input", data: Buffer.from("a:b:c") });
    expect(parse(input("é✓"))).toEqual({ type: "input", data: Buffer.from("é✓") });
    expect(parse("0:2:hixx")).toEqual({ type: "input", data: Buffer.from("hi") });
  });
  it("accepts sane resizes only, clamping oversized ones to 1000", () => {
    expect(parse("1:100:30:")).toEqual({ type: "resize", cols: 100, rows: 30 });
    expect(parse("1:99999:30:")).toEqual({ type: "resize", cols: 1000, rows: 30 });
    for (const bad of ["1:0:30:", "1:100:30", "1:100:-3:", "1:9999999999:30:", "1:100:30:\n7 7", "2", "0::x", "0:x:y", "0:0:", "hello"])
      expect([bad, parse(bad)]).toEqual([bad, null]);
  });
});

describe("parseTermFrame, flow control", () => {
  it("reads what was drawn and the request to skip, and nothing that only looks like them", () => {
    const parse = (s: string) => parseTermFrame(Buffer.from(s));
    expect(parse("2:0:")).toEqual({ type: "ack", total: 0 });
    expect(parse("2:123456789:")).toEqual({ type: "ack", total: 123456789 });
    expect(parse("3:")).toEqual({ type: "skip" });
    expect(parse("4:")).toEqual({ type: "unwatched" });
    for (const bad of ["2", "2:", "2::", "2:-1:", "2:1e9:", "2:1", "2:1234567890123456:", "3", "3:x", "4", "4:x"]) expect([bad, parse(bad)]).toEqual([bad, null]);
  });
});

describe("sshShellCommand", () => {
  it("is a fixed argv with the target after --", () => {
    expect(sshShellCommand("root@proxmox", null)).toEqual([
      "ssh", "-tt", "-o", "EscapeChar=none", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "-o", "ServerAliveInterval=30", "-o", "ServerAliveCountMax=3", "--", "root@proxmox",
    ]);
    expect(sshShellCommand("root@proxmox", 2222).slice(-4)).toEqual(["-p", "2222", "--", "root@proxmox"]);
  });
  it("puts the fixed upgrade command after the target", () => {
    expect(sshShellCommand("root@proxmox", null, UPGRADE_COMMAND).slice(-3)).toEqual(["--", "root@proxmox", "apt-get dist-upgrade"]);
  });
});

describe.skipIf(!python)("pty helper", () => {
  const run = (args: string[]) => spawn("python3", [PTY_HELPER, ...args], { stdio: ["pipe", "pipe", "pipe", "pipe"] });
  const exit = (child: ReturnType<typeof run>) =>
    new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
      let out = "";
      let err = "";
      child.stdout!.on("data", (d: Buffer) => (out += d.toString()));
      child.stderr!.on("data", (d: Buffer) => (err += d.toString()));
      child.on("close", (code) => resolve({ code, out, err }));
    });

  it("exits with the command's status and relays its output", async () => {
    const res = await exit(run(["--size", "91x17", "--", "/bin/sh", "-c", "stty size; exit 7"]));
    expect([res.code, res.out.trim()]).toEqual([7, "17 91"]);
    expect((await exit(run(["--", "/bin/sh", "-c", "kill -TERM $$"]))).code).toBe(128 + 15);
    expect((await exit(run(["--", "/nonexistent/command"]))).code).toBe(127);
    expect((await exit(run(["--bogus"]))).code).toBe(64);
  });

  it("keeps the command's stderr apart from the terminal", async () => {
    const split = await exit(run(["--", "/bin/sh", "-c", "echo on-terminal; echo on-stderr >&2"]));
    expect([split.out.trim(), split.err.trim()]).toEqual(["on-terminal", "on-stderr"]);
  });

  it.each(["close stdin", "SIGTERM", "SIGKILL"])("leaves no process behind on %s", async (how) => {
    // The session ignores SIGHUP in a background job to make it hard.
    // The job says when its trap is set: killed before that, the hangup would take it along.
    const child = run(["--", "/bin/sh", "-c", "echo $$; (trap '' HUP; echo ready; sleep 300) & echo $!; sleep 300"]);
    let out = "";
    child.stdout!.on("data", (d: Buffer) => (out += d.toString()));
    while (!/ready/.test(out) || out.trim().split(/\s+/).length < 3) await sleep(20);
    const [shell, job] = out.trim().split(/\s+/).filter((word) => word !== "ready").map(Number) as [number, number];
    expect([alive(shell), alive(job)]).toEqual([true, true]);

    if (how === "close stdin") child.stdin!.end();
    else child.kill(how as NodeJS.Signals);
    expect(await gone(shell)).toBe(true);
    // A helper that is killed outright cannot clean up; the kernel's hangup still ends the session leader.
    if (how !== "SIGKILL") expect(await gone(job)).toBe(true);
    else process.kill(job, "SIGKILL");
  });
});

describe.skipIf(!python)("shell bridge", () => {
  let server: Server;
  let wss: WebSocketServer;
  let url: string;
  let shells: Shells;
  let next: { shells: Shells } | null = null;

  beforeAll(async () => {
    // Like a login over ssh, the session greets first: that output is what makes it "ready".
    // (The prompt of this local sh goes to stderr, which the bridge keeps off the terminal until then.)
    shells = createShells({ command: ["/bin/sh", "-c", "echo welcome; exec /bin/sh"], max: 2, sizeWaitMs: 100 });
    wss = new WebSocketServer({ noServer: true });
    server = createServer().on("upgrade", (req, socket, head) =>
      wss.handleUpgrade(req, socket, head, (ws) => (next?.shells ?? shells).attach(ws, "shell test")),
    );
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  });
  afterAll(() => {
    shells.closeAll();
    server.close();
  });

  function open(onOpen?: (ws: WebSocket) => void) {
    const ws = new WebSocket(url);
    const control: { type: string; message?: string }[] = [];
    let output = "";
    let isClosed = false;
    ws.on("message", (d, isBinary) => (isBinary ? (output += d.toString()) : control.push(JSON.parse(d.toString()))));
    const closed = new Promise<void>((r) => ws.on("close", () => ((isClosed = true), r())));
    if (onOpen) ws.on("open", () => onOpen(ws));
    const waitFor = async (what: string, test: () => boolean) => {
      for (const deadline = Date.now() + 5000; !test(); await sleep(15)) {
        if (isClosed || Date.now() > deadline) throw new Error(`${what}: ${isClosed ? "closed" : "timed out"}; output ${JSON.stringify(output)}`);
      }
    };
    return { ws, control, output: () => output, closed, waitFor, send: (text: string) => ws.send(input(text)) };
  }

  it("starts at the first resize, queues early input, resizes and passes utf-8 through", async () => {
    const term = open((ws) => {
      ws.send("1:100:30:");
      ws.send(input("stty size; echo early-$((40+2))\n")); // before ready: queued
      ws.send("2"); // not a frame we know
      ws.send(Buffer.from(input("echo binary-frame\n"))); // binary frames are ignored
    });
    await term.waitFor("early command", () => term.output().includes("early-42"));
    expect(term.control).toEqual([{ type: "ready" }]);
    expect(term.output()).toMatch(/\b30 100\r?\n/);
    expect(term.output()).not.toContain("binary-frame");

    term.ws.send("1:132:43:");
    term.send("stty size; echo resized\n");
    await term.waitFor("resize", () => /\b43 132\r?\n[^]*resized\r?\n/.test(term.output()));

    // 2 + 3 bytes of UTF-8 must reach the command intact: printf counts them.
    term.send("printf '%s' 'é✓' | wc -c; echo count:$(printf '%s' 'é✓' | od -An -tx1 | tr -d ' \\n')\n");
    await term.waitFor("utf-8", () => term.output().includes("count:c3a9e29c93"));

    term.send("exit 3\n");
    await term.closed;
    expect(term.control).toEqual([{ type: "ready" }]);
    expect(shells.active).toBe(0);
  });

  it("writes nothing to the shell once the server has started closing the socket", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pp-shell-"));
    // "late" speaks only after a while, so input typed before that is queued.
    const slow = createShells({ command: ["/bin/sh", "-c", "sleep 0.5; echo late; exec /bin/sh"], sizeWaitMs: 50 });
    next = { shells: slow };
    try {
      for (const [name, waitMs] of [["queued", 200], ["typed", 800]] as const) {
        const upgraded = new Promise<WebSocket>((r) => {
          const handle = wss.handleUpgrade.bind(wss);
          wss.handleUpgrade = (req, socket, head, done) => {
            wss.handleUpgrade = handle;
            handle(req, socket, head, (ws, request) => (r(ws), done(ws, request)));
          };
        });
        const term = open();
        const served = await upgraded;
        await new Promise((r) => term.ws.once("open", r));
        term.ws.send("1:80:24:");
        if (name === "queued") term.send(`touch ${join(dir, name)}\n`);
        await sleep(waitMs);
        (term.ws as unknown as { _socket: { pause(): void } })._socket.pause();
        served.close(1008, "Locked");
        if (name === "typed") term.send(`touch ${join(dir, name)}\n`);
        await sleep(800);
        expect(existsSync(join(dir, name))).toBe(false);
        term.ws.terminate();
        await term.closed;
      }
    } finally {
      next = null;
      slow.closeAll();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("starts at 80x24 when no resize arrives", async () => {
    // The quotes keep the echoed command line from matching the marker before the output does.
    const term = open((ws) => ws.send(input('stty size; echo "si""zed"\n')));
    try {
      await term.waitFor("size", () => /\bsized\r\n/.test(term.output()));
      expect(term.output()).toMatch(/\b24 80\r?\n/);
    } finally {
      term.ws.close();
      await term.closed;
    }
  });

  it("kills the session when the browser goes away", async () => {
    const term = open((ws) => {
      ws.send("1:80:24:");
      ws.send(input("echo pid:$$:\n"));
    });
    await term.waitFor("pid", () => /pid:\d+:\r/.test(term.output()));
    const pid = Number(/pid:(\d+):\r/.exec(term.output())![1]);
    expect(alive(pid)).toBe(true);
    term.ws.terminate();
    expect(await gone(pid)).toBe(true);
    for (const deadline = Date.now() + 2000; shells.active > 0 && Date.now() < deadline; ) await sleep(20);
    expect(shells.active).toBe(0);
  });

  it("answers shells over the limit with an error frame", async () => {
    const a = open((ws) => ws.send("1:80:24:"));
    const b = open((ws) => ws.send("1:80:24:"));
    await a.waitFor("ready", () => a.control.length > 0);
    await b.waitFor("ready", () => b.control.length > 0);
    const c = open();
    await c.closed;
    expect(c.control).toEqual([{ type: "error", message: expect.stringContaining("Too many shells") }]);
    a.ws.close();
    b.ws.close();
    await Promise.all([a.closed, b.closed]);
  });

  it("reports stderr in an error frame when the command dies before any output", async () => {
    next = { shells: createShells({ command: ["/bin/sh", "-c", "echo 'noise' >&2; echo 'root@host: Permission denied (publickey).' >&2; exit 255"], sizeWaitMs: 20 }) };
    const term = open();
    await term.closed;
    expect(term.control).toEqual([{ type: "error", message: "Node shell failed: root@host: Permission denied (publickey)." }]);
    expect(term.output()).toBe("");

    next = { shells: createShells({ command: ["/bin/sh", "-c", "exit 9"], sizeWaitMs: 20 }) };
    const silent = open();
    await silent.closed;
    expect(silent.control).toEqual([{ type: "error", message: "Node shell ended before it was ready (exit 9)" }]);

    next = { shells: createShells({ command: ["/bin/sh"], python: "/nonexistent/python3", sizeWaitMs: 20 }) };
    const noPython = open();
    await noPython.closed;
    expect(noPython.control[0]?.message).toMatch(/^Cannot start the shell helper/);
    // The failed spawn is forgotten: nothing left to count or to kill.
    expect(next.shells.active).toBe(0);
    expect(() => next!.shells.closeAll()).not.toThrow();
    next = null;
  });

  it("says that the connection to the host broke, and stays quiet when the shell was left", async () => {
    const ending = async (line: string, status: number) => {
      next = { shells: createShells({ command: ["/bin/sh", "-c", `echo welcome; sleep 0.2; echo '${line}' >&2; exit ${status}`], sizeWaitMs: 20 }) };
      const term = open();
      await term.closed;
      next = null;
      return term.control;
    };
    const lost = "Timeout, server pve.example.lan not responding.";
    expect(await ending(lost, 255)).toEqual([{ type: "ready" }, { type: "error", message: `Connection to the host lost: ${lost}` }]);
    // What ssh prints when sshd goes away (checked with OpenSSH 10.2).
    const both = "Connection to pve.example.lan closed by remote host.\nConnection to pve.example.lan closed.";
    expect((await ending(both, 255)).at(-1)?.message).toBe("Connection to the host lost: Connection to pve.example.lan closed by remote host.");
    // `exit` after a command that failed with 255 ends the shell with it.
    expect(await ending("Connection to pve.example.lan closed.", 255)).toEqual([{ type: "ready" }]);
    expect(await ending("Connection to pve.example.lan closed.", 0)).toEqual([{ type: "ready" }]);
  });

  it("puts the end of an interrupted command's output before the line that says how it ended", async () => {
    next = {
      shells: createShells({
        command: ["/bin/sh", "-c", "trap 'echo; echo last-words; exit 130' INT; echo go; while :; do yes a-line-of-a-runaway-command | head -c 1000000; done"],
        sizeWaitMs: 20,
        reportExit: "the command",
      }),
    };
    const term = open((ws) => {
      ws.send("2:0:");
      ws.send("1:80:24:");
    });
    await term.waitFor("flood", () => term.output().length > FIRST_WINDOW);
    await sleep(300);
    term.send("\x03");
    term.ws.send("3:");
    await term.closed;
    next = null;
    expect(term.output()).toMatch(/last-words\s+\x1b\[1m--- the command ended with exit status 130 ---\x1b\[0m\r\n$/);
  });

  it("keeps a flood short for a page that reports, and gets to the prompt right after Ctrl+C", async () => {
    // The page draws nothing until it says so: whatever arrives was underway without its consent.
    next = { shells: createShells({ command: ["/bin/sh", "-c", "trap 'echo; echo stopped-$((40+2)); exec cat' INT; echo go; while :; do yes a-line-of-a-runaway-command | head -c 1000000; done"], sizeWaitMs: 20 }) };
    const term = open((ws) => {
      ws.send("2:0:");
      ws.send("1:80:24:");
    });
    try {
      await term.waitFor("flood", () => term.output().length > FIRST_WINDOW);
      await sleep(300);
      const before = term.output().length;
      expect(before).toBeLessThan(FIRST_WINDOW + 128 * 1024);
      term.send("\x03");
      term.ws.send("3:");
      await term.waitFor("prompt", () => term.output().includes("stopped-42"));
      expect(term.output().slice(before)).toContain("of output skipped ---");
      expect(term.output().length - before).toBeLessThan(16 * 1024);
    } finally {
      term.ws.close();
      await term.closed;
      next = null;
    }
  });

  // Retried: a program that loses the processor in the middle of its write splits the screen on any
  // machine. Without the helper's wait it comes in four pieces on every try.
  it("passes the redraw of a full screen on in one piece", { retry: 5 }, async () => {
    next = { shells: createShells({ command: ["/bin/sh", "-c", "echo go; sleep 0.3; f=$(mktemp); head -c 14000 /dev/zero | tr '\\0' x > $f; cat $f; rm $f; sleep 1"], sizeWaitMs: 20 }) };
    const term = open((ws) => ws.send("1:80:24:"));
    const pieces: number[] = [];
    term.ws.on("message", (d: Buffer, isBinary: boolean) => isBinary && d.includes("xxx") && pieces.push(d.length));
    try {
      await term.waitFor("redraw", () => pieces.reduce((a, b) => a + b, 0) >= 14000);
      // The kernel hands it out in at least four.
      expect(pieces.length).toBeLessThanOrEqual(2);
    } finally {
      term.ws.close();
      await term.closed;
      next = null;
    }
  });

  it("holds browser input back while the terminal is busy, and loses none of it", async () => {
    // Raw mode, so the bytes arrive as sent; the command reads nothing for a while.
    next = { shells: createShells({ command: ["/bin/sh", "-c", "stty raw -echo; echo go; sleep 1; head -c 600000 | wc -c"], sizeWaitMs: 20 }) };
    const term = open((ws) => ws.send("1:80:24:"));
    try {
      await term.waitFor("ready", () => term.control.length > 0);
      const chunk = "x".repeat(2000);
      for (let i = 0; i < 300; i++) term.send(chunk);
      await term.waitFor("count", () => /\b600000\b/.test(term.output()));
    } finally {
      term.ws.close();
      await term.closed;
      next = null;
    }
  });
});
