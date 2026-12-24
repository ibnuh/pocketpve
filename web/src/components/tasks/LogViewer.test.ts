import { describe, expect, it } from "vitest";
import { copyableText } from "./LogViewer.tsx";

describe("copyableText", () => {
  it("leaves out control characters but newline and tab", () => {
    expect(copyableText(["ok\tdone", "a\x1b[31mred\x03\r\x7f\x9bz", "caf\u00e9"])).toBe("ok\tdone\na[31mredz\ncaf\u00e9");
  });
});
