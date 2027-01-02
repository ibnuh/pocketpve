import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { MAX_MODES, SKIP_TAIL, createOutput, type OutputSource } from "./term-output.ts";
import { FIRST_WINDOW } from "./term-window.ts";

/** A browser that keeps what it is sent, and a source that knows whether it is held back. */
function setup() {
  const got: Buffer[] = [];
  const browser = {
    readyState: WebSocket.OPEN as number,
    bufferedAmount: 0,
    send: (data: Buffer, _options: object, sent: () => void) => {
      got.push(data);
      sent();
    },
  };
  const source: OutputSource & { paused: boolean } = { paused: false, pause: () => void (source.paused = true), resume: () => void (source.paused = false) };
  const output = createOutput(browser as unknown as WebSocket);
  return { browser, source, output, got, text: () => Buffer.concat(got).toString("latin1"), bytes: () => got.reduce((n, b) => n + b.length, 0) };
}
const KB = 1024;
const block = (n: number, char = "x") => Buffer.from(`${char.repeat(n - 1)}\n`);

describe("output window", () => {
  it("keeps at most a window of undrawn output underway, and goes on as it is drawn", () => {
    const t = setup();
    t.output.ack(0);
    while (!t.source.paused) t.output.send(block(16 * KB), t.source);
    expect(t.bytes()).toBeGreaterThan(FIRST_WINDOW);
    expect(t.bytes()).toBeLessThanOrEqual(FIRST_WINDOW + 16 * KB);
    t.output.ack(0);
    expect(t.source.paused).toBe(true); // nothing drawn yet
    t.output.ack(20 * KB); // room again: waiting for more of it would leave the link idle
    expect(t.source.paused).toBe(false);
  });

  it("never holds a page back that does not report, unless its socket is full", () => {
    const t = setup();
    for (let i = 0; i < 64; i++) t.output.send(block(64 * KB), t.source);
    expect(t.source.paused).toBe(false);
    t.browser.bufferedAmount = 5 * KB * KB;
    t.output.send(block(KB), t.source);
    expect(t.source.paused).toBe(true);
    t.browser.bufferedAmount = 0;
    t.output.send(block(KB), t.source); // its "sent" callback finds the socket empty again
    expect(t.source.paused).toBe(false);
  });

  it("does not hold output back for a page in the background, and does again once it is back", () => {
    const t = setup();
    t.output.ack(0);
    while (!t.source.paused) t.output.send(block(16 * KB), t.source);
    t.output.unwatched();
    expect(t.source.paused).toBe(false);
    for (let i = 0; i < 64; i++) t.output.send(block(16 * KB), t.source);
    expect(t.source.paused).toBe(false);
    t.output.ack(t.bytes() / 2); // back, with a lot still to draw
    t.output.send(block(KB), t.source);
    expect(t.source.paused).toBe(true);
  });

  it("does not trust a report of more than was sent, or one that goes backwards", () => {
    const t = setup();
    t.output.ack(10 ** 12);
    while (!t.source.paused) t.output.send(block(16 * KB), t.source);
    expect(t.bytes()).toBeLessThanOrEqual(FIRST_WINDOW + 16 * KB);
    t.output.ack(t.bytes());
    expect(t.source.paused).toBe(false);
    t.output.ack(0);
    t.output.send(block(KB), t.source);
    expect(t.source.paused).toBe(false);
  });

  it("does not fill its memory for a page that reports what it never got", () => {
    const t = setup();
    t.output.ack(0);
    t.browser.bufferedAmount = 5 * KB * KB; // nothing leaves the socket
    for (let i = 0; i < 64; i++) {
      t.output.send(block(16 * KB), t.source);
      t.output.ack(10 ** 12);
    }
    expect(t.source.paused).toBe(true);
    expect(t.bytes()).toBe(0);
  });

  it("lets go of what it holds when the session is over", () => {
    const t = setup();
    t.output.ack(0);
    while (!t.source.paused) t.output.send(block(16 * KB), t.source);
    t.browser.readyState = WebSocket.CLOSED;
    t.output.close();
    expect(t.source.paused).toBe(false);
  });
});

describe("skipping after Ctrl+C", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  /** Behind by a full window, then interrupted. */
  function interrupted() {
    const t = setup();
    t.output.ack(0);
    while (!t.source.paused) t.output.send(block(16 * KB), t.source);
    t.got.length = 0;
    t.output.skip();
    expect(t.source.paused).toBe(false); // read at full speed from here on
    return t;
  }

  it("leaves out what was waiting, and shows its end and a note", () => {
    const t = interrupted();
    for (let i = 0; i < 20; i++) t.output.send(block(50 * KB, "y"), t.source);
    expect(t.bytes()).toBe(0);
    t.output.send(Buffer.from("^C\r\nroot@pve:~# "), t.source);
    expect(t.bytes()).toBeLessThan(SKIP_TAIL + 200);
    expect(t.text()).toMatch(/^\x18\x1b\[0m\r\n\x1b\[2m--- 1\.0 MB of output skipped ---\x1b\[0m\r\n/);
    expect(t.text().endsWith("^C\r\nroot@pve:~# ")).toBe(true);
    // Afterwards everything arrives again.
    t.output.send(Buffer.from("ls\r\n"), t.source);
    expect(t.text().endsWith("# ls\r\n")).toBe(true);
  });

  it("shows what follows the terminal's ^C at once, also when it arrives in two halves and the window is full", () => {
    const t = interrupted();
    t.output.send(block(50 * KB, "y"), t.source);
    t.output.send(Buffer.from("yyy^"), t.source);
    expect(t.bytes()).toBe(0);
    t.output.send(Buffer.from("C"), t.source);
    expect(t.text().endsWith("yyy^C")).toBe(true);
    t.output.send(Buffer.from("\r\n# "), t.source);
    expect(t.text().endsWith("yyy^C\r\n# ")).toBe(true);
  });

  it("waits for the program to stop where the terminal prints no ^C", () => {
    const t = interrupted();
    t.output.send(block(50 * KB, "y"), t.source);
    t.output.send(Buffer.from("# "), t.source);
    expect(t.bytes()).toBe(0);
    vi.advanceTimersByTime(60);
    expect(t.text().endsWith("# ")).toBe(true);
  });

  it("is not led on by a flood that is full of ^C", () => {
    const t = interrupted();
    for (let i = 0; i < 40; i++) t.output.send(block(50 * KB, "^C"), t.source);
    vi.advanceTimersByTime(60);
    expect(t.text().match(/skipped ---/g)!.length).toBeLessThanOrEqual(2);
    expect(t.bytes()).toBeLessThan(3 * SKIP_TAIL + 64 * KB);
  });

  it("shows it all, without a note, when there is little", () => {
    const t = interrupted();
    t.output.send(Buffer.from("last line\r\n^C\r\n# "), t.source);
    vi.advanceTimersByTime(60);
    expect(t.text()).toBe("last line\r\n^C\r\n# ");
  });

  it("keeps the mode switches of what it leaves out, the last of each", () => {
    const t = interrupted();
    t.output.send(Buffer.from("\x1b[?25l\x1b[?2004l\x1b[?10"), t.source);
    t.output.send(Buffer.from("49h"), t.source); // cut between two pieces
    t.output.send(block(40 * KB), t.source);
    t.output.send(Buffer.from("\x1b[?25h\x1b[31mred\x1b[?1049l\n"), t.source);
    t.output.send(block(40 * KB), t.source);
    t.output.send(Buffer.from("# "), t.source);
    vi.advanceTimersByTime(60);
    const [, modes] = /skipped ---\x1b\[0m\r\n((?:\x1b\[\?[\d;]+[hl])*)/.exec(t.text())!;
    expect(modes).toBe("\x1b[?2004l\x1b[?25h\x1b[?1049l");
    expect(t.text().endsWith("# ")).toBe(true);
  });

  it("remembers a limited number of mode switches, the latest ones", () => {
    const t = interrupted();
    t.output.send(Buffer.from(Array.from({ length: 5000 }, (_, i) => `\x1b[?${10_000 + i}h`).join("")), t.source);
    t.output.send(Buffer.from("\x1b[?1049h\x1b[?2004h\x1b[?1000h\x1b[?25l"), t.source);
    t.output.send(block(40 * KB), t.source);
    vi.advanceTimersByTime(60);
    const [, modes] = /skipped ---\x1b\[0m\r\n((?:\x1b\[\?[\d;]+[hl])*)/.exec(t.text())!;
    expect(modes!.match(/\x1b/g)).toHaveLength(MAX_MODES);
    expect(modes!.endsWith("\x1b[?1049h\x1b[?2004h\x1b[?1000h\x1b[?25l")).toBe(true);
  });

  it("stops skipping when the program goes on printing", () => {
    const t = interrupted();
    for (let i = 0; i < 100; i++) {
      t.output.send(block(50 * KB), t.source);
      vi.advanceTimersByTime(20);
    }
    expect(t.text()).toContain("of output skipped ---");
    expect(t.source.paused).toBe(true); // back to the window
  });

  it("also skips right after output was let go: more of it is on its way", () => {
    const t = setup();
    t.output.ack(0);
    while (!t.source.paused) t.output.send(block(16 * KB), t.source);
    t.output.ack(t.bytes()); // all drawn, and the program was just told to go on
    expect(t.source.paused).toBe(false);
    t.output.skip();
    for (let i = 0; i < 20; i++) t.output.send(block(50 * KB), t.source);
    vi.advanceTimersByTime(60);
    expect(t.text()).toContain("1.0 MB of output skipped ---");
  });

  /** The link stalls for a moment, then the rest of what was interrupted arrives. */
  const stall = (t: ReturnType<typeof setup>) => {
    t.output.send(block(20 * KB), t.source);
    vi.advanceTimersByTime(60);
    expect(t.bytes()).toBeGreaterThan(0); // taken for the end
    t.got.length = 0;
  };
  const rest = (t: ReturnType<typeof setup>) => {
    for (let i = 0; i < 20 && !t.source.paused; i++) t.output.send(block(50 * KB), t.source);
  };

  it("goes on skipping when the link only stalled", () => {
    const t = interrupted();
    stall(t);
    rest(t);
    t.output.send(Buffer.from("^C\r\n# "), t.source);
    vi.advanceTimersByTime(60);
    expect(t.text()).toContain("of output skipped ---");
    expect(t.text().endsWith("^C\r\n# ")).toBe(true);
    expect(t.bytes()).toBeLessThan(300 * KB);
  });

  it("leaves nothing out of the answer to what was typed since, or much later", () => {
    for (const next of [(t: ReturnType<typeof setup>) => t.output.typed(), () => vi.advanceTimersByTime(5000)]) {
      const t = interrupted();
      stall(t);
      next(t);
      rest(t);
      vi.advanceTimersByTime(60);
      expect(t.source.paused).toBe(true); // the window, as ever
      expect(t.text()).not.toContain("skipped");
    }
  });

  it("does nothing when nothing is waiting", () => {
    const t = setup();
    t.output.ack(0);
    t.output.send(Buffer.from("# "), t.source);
    t.output.skip();
    t.output.send(Buffer.from("^C\r\n# "), t.source);
    expect(t.text()).toBe("# ^C\r\n# ");
  });

  it("sends what it kept when the session ends meanwhile", () => {
    const t = interrupted();
    t.output.send(Buffer.from("logout\r\n"), t.source);
    t.output.close();
    expect(t.text()).toBe("logout\r\n");
  });
});
