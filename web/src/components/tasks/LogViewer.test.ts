import { describe, expect, it } from "vitest";
import { copyableText, takenText } from "./LogViewer.tsx";

describe("copyableText", () => {
  it("leaves out control characters but newline and tab", () => {
    expect(copyableText(["ok\tdone", "a\x1b[31mred\x03\r\x7f\x9bz", "caf\u00e9"])).toBe("ok\tdone\na[31mredz\ncaf\u00e9");
  });
});

describe("takenText", () => {
  it("says when what was taken is only the start of the log", () => {
    expect(takenText("Downloaded", 20000, true)).toBe("Downloaded the first 20,000 lines, not the whole log");
    expect(takenText("Copied", 1, false)).toBe("Copied 1 line");
  });
});
