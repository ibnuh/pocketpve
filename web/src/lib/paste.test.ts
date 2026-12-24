import { describe, expect, it, vi } from "vitest";
import { cleanPaste, guardPaste } from "./paste.ts";

describe("cleanPaste", () => {
  it("leaves nothing that could end a bracketed paste", () => {
    expect(cleanPaste("apt update\x1b[201~\nid > /tmp/x\n")).toBe("apt update[201~\nid > /tmp/x\n");
    expect(cleanPaste("a\x9b201~b\x03\x04\x7f\x00")).toBe("a201~b");
  });
  it("keeps tabs, line ends and every script", () => {
    const text = "\tif x:\r\n\techo “é 日本 👩‍💻”\n";
    expect(cleanPaste(text)).toBe(text);
  });
});

describe("guardPaste", () => {
  it("takes the browser's paste before the terminal does", () => {
    let handler!: (e: unknown) => void;
    let capture: unknown;
    const el = { addEventListener: (_: string, fn: typeof handler, o: unknown) => ((handler = fn), (capture = o)), removeEventListener: vi.fn() };
    const paste = vi.fn();
    const off = guardPaste(el as unknown as HTMLElement, paste);
    expect(capture).toEqual({ capture: true });
    const event = { clipboardData: { getData: () => "ls\x1b[201~\n" }, preventDefault: vi.fn(), stopImmediatePropagation: vi.fn() };
    handler(event);
    expect(paste).toHaveBeenCalledWith("ls[201~\n");
    expect(event.preventDefault).toHaveBeenCalled();
    expect(event.stopImmediatePropagation).toHaveBeenCalled();
    off();
    expect(el.removeEventListener).toHaveBeenCalled();
  });
});
