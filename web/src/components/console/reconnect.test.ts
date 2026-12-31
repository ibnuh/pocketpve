import { Terminal } from "@xterm/xterm";
import { describe, expect, it } from "vitest";
import { NEW_SESSION } from "./reconnect.ts";

const write = (t: Terminal, data: string) => new Promise<void>((done) => t.write(data, done));
const line = (t: Terminal, y: number) => t.buffer.active.getLine(y)?.translateToString(true);

describe("NEW_SESSION", () => {
  it("leaves nothing of a full-screen program that was open when the connection dropped", async () => {
    const t = new Terminal({ cols: 40, rows: 6, allowProposedApi: true });
    await write(t, "$ htop\r\n");
    // htop: its own screen, the mouse, application cursor keys, a scroll region, no cursor. Then a cut off sequence.
    await write(t, "\x1b[?1049h\x1b[?1002h\x1b[?1006h\x1b[?1h\x1b[?2004h\x1b[?1004h\x1b[?25l\x1b[2;4r\x1b[41mcpu\x1b]0;tit");
    await write(t, `${NEW_SESSION}after`);
    expect(t.buffer.active.type).toBe("normal");
    expect(t.modes).toMatchObject({ mouseTrackingMode: "none", applicationCursorKeysMode: false, bracketedPasteMode: false, sendFocusMode: false });
    expect(line(t, 0)).toBe("$ htop");
    expect(line(t, 1)).toBe("after");
    expect(t.buffer.active.getLine(1)?.getCell(0)?.isBgDefault()).toBe(true);
    t.dispose();
  });

  it("goes on where the cursor is at a plain prompt", async () => {
    const t = new Terminal({ cols: 40, rows: 6, allowProposedApi: true });
    await write(t, "one\r\ntwo\r\n$ ");
    await write(t, `${NEW_SESSION}after`);
    expect([line(t, 0), line(t, 1), line(t, 2)]).toEqual(["one", "two", "$ after"]);
    t.dispose();
  });
});
