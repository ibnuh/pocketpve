import { describe, expect, it } from "vitest";
import { BUILTIN_KEYS, DEFAULT_KEYS, addKey, decodeKeyBytes, encodeKeyBytes, moveKey, removeKey, resolveKey } from "./keybar-config.ts";

describe("catalogue", () => {
  it("has the requested keys and a default that resolves", () => {
    for (const id of ["esc", "tab", "ctrl", "alt", "left", "right", "up", "down", "home", "end", "pgup", "pgdn", "ctrl-c", "s:|", "s:~", "s:/", "s:-", "s:_", "s::", "s:;", "f1", "f12"])
      expect(BUILTIN_KEYS.has(id), id).toBe(true);
    expect(DEFAULT_KEYS.every((id) => BUILTIN_KEYS.has(id))).toBe(true);
    expect(new Set(DEFAULT_KEYS).size).toBe(DEFAULT_KEYS.length);
    expect(DEFAULT_KEYS.slice(0, 8)).toEqual(["esc", "tab", "ctrl", "alt", "left", "down", "up", "right"]);
    // Shift is offered, but the classic default bar stays as it was.
    expect(BUILTIN_KEYS.get("shift")).toMatchObject({ kind: "mod", mod: "shift", label: "Shift", name: "Shift (applies to the next key)" });
    expect(DEFAULT_KEYS).not.toContain("shift");
  });
  it("resolves custom keys as raw bytes", () => {
    expect(resolveKey("c:k1", [{ id: "k1", label: "sudo", data: "sudo " }])).toMatchObject({ kind: "raw", data: "sudo ", label: "sudo" });
    expect(resolveKey("c:k2", [])).toBeUndefined();
    expect(resolveKey("bogus", [])).toBeUndefined();
  });
});

describe("editing the bar", () => {
  const keys = ["a", "b", "c"];
  it("moves, removes and adds", () => {
    expect(moveKey(keys, 0, 1)).toEqual(["b", "a", "c"]);
    expect(moveKey(keys, 2, -1)).toEqual(["a", "c", "b"]);
    expect(moveKey(keys, 0, -1)).toEqual(keys);
    expect(moveKey(keys, 2, 1)).toEqual(keys);
    expect(removeKey(keys, 1)).toEqual(["a", "c"]);
    expect(addKey(keys, "d")).toEqual(["a", "b", "c", "d"]);
    expect(addKey(keys, "a")).toEqual(keys);
  });
});

describe("custom key bytes", () => {
  it("decodes escapes and caret notation", () => {
    expect(decodeKeyBytes("\\e[A")).toEqual({ ok: true, data: "\x1b[A" });
    expect(decodeKeyBytes("\\x1b:wq\\r")).toEqual({ ok: true, data: "\x1b:wq\r" });
    expect(decodeKeyBytes("^C")).toEqual({ ok: true, data: "\x03" });
    expect(decodeKeyBytes("^c^[^?")).toEqual({ ok: true, data: "\x03\x1b\x7f" });
    expect(decodeKeyBytes("a^ b\\\\")).toEqual({ ok: true, data: "a^ b\\" });
    expect(decodeKeyBytes("\\u00e9\\t\\n\\0")).toEqual({ ok: true, data: "é\t\n\x00" });
    expect(decodeKeyBytes("sudo ")).toEqual({ ok: true, data: "sudo " });
  });
  it("rejects bad input", () => {
    expect(decodeKeyBytes("").ok).toBe(false);
    expect(decodeKeyBytes("\\").ok).toBe(false);
    expect(decodeKeyBytes("\\q").ok).toBe(false);
    expect(decodeKeyBytes("\\xZZ").ok).toBe(false);
    expect(decodeKeyBytes("x".repeat(65)).ok).toBe(false);
  });
  it("encodes to a form that decodes back", () => {
    for (const data of ["\x1b[A", "\x03", "a^Cb", "back\\slash", "\r\n\t", "\x7f", "é", "\x00"]) {
      const r = decodeKeyBytes(encodeKeyBytes(data));
      expect(r, JSON.stringify(data)).toEqual({ ok: true, data });
    }
    expect(encodeKeyBytes("\x1b[A")).toBe("\\e[A");
    expect(encodeKeyBytes("\x03")).toBe("^C");
  });
});
