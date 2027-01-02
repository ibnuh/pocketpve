import type { Terminal } from "@xterm/xterm";

/** The text on the screen, or of the whole scrollback, for copying. */
export function screenText(t: Terminal, all: boolean): string {
  const buf = t.buffer.active;
  const from = all ? 0 : buf.viewportY;
  const to = all ? buf.length : Math.min(buf.length, buf.viewportY + t.rows);
  const out: string[] = [];
  for (let y = from; y < to; y++) {
    const line = buf.getLine(y);
    if (!line) continue;
    const text = line.translateToString(true);
    // Re-join lines that only wrapped because the screen is narrow.
    if (line.isWrapped && out.length) out[out.length - 1] += text;
    else out.push(text);
  }
  while (out.length && out[out.length - 1] === "") out.pop();
  return out.join("\n");
}
