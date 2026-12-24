import { describe, expect, it } from "vitest";
import { EchoGuess, WORTH_IT_MS } from "./echo-guess.ts";

const COLS = 40;

/** A terminal row on a link with `lag` ms from key to echo; the host answers through `echo`. */
function typing(lag = 120) {
  const guess = new EchoGuess();
  let row = "# ";
  let x = 2;
  let y = 0;
  let now = 0;
  const view = () => ({ x, y, cols: COLS, text: (from: number, n: number) => row.padEnd(COLS).slice(from, from + n) });
  return {
    guess,
    key: (data: string) => guess.typed(data, view(), now),
    wait: (ms: number) => void (now += ms),
    /** The host prints at the cursor. */
    echo(text: string) {
      row = row.slice(0, x) + text;
      x += text.length;
      guess.output(view(), now);
    },
    line(prompt: string) {
      row = prompt;
      x = prompt.length;
      y++;
      guess.output(view(), now);
    },
    /** A new line when the scrollback is full: the row number stays. */
    scrolled(prompt: string) {
      row = prompt;
      x = prompt.length;
      guess.output(view(), now);
    },
    /** Moves the cursor without printing. */
    move(to: number) {
      x = to;
      guess.output(view(), now);
    },
    /** One character typed and echoed: the host is known to echo now. */
    warm(ch = "l") {
      this.key(ch);
      now += lag;
      this.echo(ch);
    },
  };
}

describe("EchoGuess", () => {
  it("shows characters at the cursor once the host has echoed one, and drops them as they arrive", () => {
    const t = typing();
    t.key("l");
    expect(t.guess.shown).toBe(""); // unknown yet whether this is echoed
    t.key("s");
    t.wait(120);
    t.echo("l");
    expect([t.guess.shown, t.guess.at.x]).toEqual(["s", 3]);
    t.key(" ");
    t.key("-");
    expect(t.guess.shown).toBe("s -");
    t.echo("s ");
    expect([t.guess.shown, t.guess.at.x]).toEqual(["-", 5]);
    t.echo("-");
    expect([t.guess.shown, t.guess.waiting]).toEqual(["", false]);
  });

  it("never shows what is typed at a password prompt", () => {
    const t = typing();
    t.warm("s");
    for (const ch of "udo -i") t.key(ch);
    t.wait(120);
    t.echo("udo -i");
    t.key("\r");
    t.wait(120);
    t.line("Password: ");
    for (const ch of "hunter2") {
      t.key(ch);
      expect(t.guess.shown).toBe("");
      t.wait(80);
    }
    t.key("\r");
    expect(t.guess.shown).toBe("");
  });

  it("never shows it when the prompt answers with stars either", () => {
    const t = typing();
    t.warm();
    t.key("\r");
    t.wait(120);
    t.line("Password: ");
    for (const ch of "hunter2") {
      t.key(ch);
      t.wait(60);
      t.echo("*");
      expect(t.guess.shown).toBe("");
    }
  });

  it("never shows a password typed ahead of its prompt", () => {
    const t = typing();
    t.warm();
    t.key("\r");
    for (const ch of "hunter2") {
      t.key(ch);
      expect(t.guess.shown).toBe("");
    }
    t.wait(120);
    t.line("Password: ");
    t.key("x");
    expect(t.guess.shown).toBe("");
  });

  it("does not carry an echo over to a line that output brought, with no control key between", () => {
    const next: ((t: ReturnType<typeof typing>) => void)[] = [
      (t) => t.line("Password: "), // after a one-key answer, or typed-ahead text
      (t) => t.scrolled("Password: "),
      (t) => t.move(0),
      (t) => (t.line("working"), t.line("# l")), // same column and text, another row
    ];
    for (const happen of next) {
      const t = typing();
      t.warm();
      happen(t);
      for (const ch of "hunter2") {
        t.key(ch);
        expect(t.guess.shown).toBe("");
      }
    }
  });

  it("keeps trusting the line while output leaves the input where it was", () => {
    const t = typing();
    t.warm();
    t.guess.output({ x: 3, y: 0, cols: COLS, text: (from, n) => "# l   12:00".slice(from, from + n) }, 200);
    t.key("s");
    expect(t.guess.shown).toBe("s");
  });

  it("starts over after every control key, and keeps what was typed before it until it arrives", () => {
    for (const control of ["\r", "\t", "\x1b[A", "\x7f", "\x03", "\x1b"]) {
      const t = typing();
      t.warm();
      t.key("s");
      t.key(control);
      expect(t.guess.shown).toBe("s");
      t.key("x"); // where this ends up is anyone's guess
      expect(t.guess.shown).toBe("s");
      t.echo("s");
      t.key("y");
      expect(t.guess.shown).toBe("");
    }
  });

  it("takes back a wrong guess: other text, a moved cursor, another line, or no answer", () => {
    const wrong: ((t: ReturnType<typeof typing>) => void)[] = [
      (t) => t.echo("X"),
      (t) => t.move(0),
      (t) => t.move(30),
      (t) => t.line("broadcast message"),
      (t) => (t.wait(1000), t.guess.expire(1120)),
    ];
    for (const happen of wrong) {
      const t = typing();
      t.warm();
      t.key("s");
      expect(t.guess.shown).toBe("s");
      happen(t);
      expect([t.guess.shown, t.guess.waiting]).toEqual(["", false]);
      t.key("t"); // and it has to earn the trust again
      expect(t.guess.shown).toBe("");
    }
  });

  it("waits longer for the echo on a very slow link", () => {
    const t = typing(1400);
    t.key("l");
    t.wait(1400);
    t.guess.expire(1400); // the first echo is what measures the link
    expect(t.guess.waiting).toBe(true);
    t.echo("l");
    t.key("s");
    t.wait(1500);
    t.guess.expire(2900);
    expect(t.guess.shown).toBe("s");
    t.guess.expire(1400 + 3 * 1400);
    expect([t.guess.shown, t.guess.deadline]).toEqual(["", undefined]);
  });

  it("stays out of the way on a quick link, of pastes, other scripts and the end of the row", () => {
    const quick = typing(WORTH_IT_MS / 4);
    quick.warm();
    quick.key("s");
    expect(quick.guess.shown).toBe("");

    for (const data of ["x".repeat(33), "é", "日本", "a\nb"]) {
      const t = typing();
      t.warm();
      t.key(data);
      expect(t.guess.shown).toBe("");
    }

    const t = typing();
    t.warm();
    for (let i = 0; i < COLS; i++) t.key("a");
    expect(t.guess.at.x + t.guess.shown.length).toBeLessThan(COLS);
  });
});
