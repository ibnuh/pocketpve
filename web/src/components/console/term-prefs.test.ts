import { describe, expect, it } from "vitest";
import { DEFAULT_KEYS, MAX_CUSTOM_KEYS } from "./keybar-config.ts";
import { DEFAULT_PREFS, LIMITS, PREFS_VERSION, clampNum, parsePrefs, serializePrefs, snippetPayload } from "./term-prefs.ts";

const stored = (o: unknown) => JSON.stringify(o);

describe("parsePrefs", () => {
  it("gives the defaults for nothing, junk or the wrong shape", () => {
    for (const raw of [null, "", "{", "null", "42", '"x"', "[1,2]"]) expect(parsePrefs(raw)).toEqual(DEFAULT_PREFS);
  });

  it("migrates the legacy text size (v0)", () => {
    expect(parsePrefs(null, "17").fontSize).toBe(17);
    expect(parsePrefs(null, "999").fontSize).toBe(LIMITS.fontSize.max);
    expect(parsePrefs(null, "abc").fontSize).toBe(DEFAULT_PREFS.fontSize);
    // A v1 entry wins over the legacy key.
    expect(parsePrefs(stored({ v: 1, fontSize: 11 }), "17").fontSize).toBe(11);
    // A v1 entry without a size does not pick up the legacy one.
    expect(parsePrefs(stored({ v: 1 }), "17").fontSize).toBe(DEFAULT_PREFS.fontSize);
  });

  it("round-trips its own output", () => {
    const p = { ...DEFAULT_PREFS, scheme: "glacier" as const, font: "jetbrains" as const, fontSize: 15, bell: "vibrate" as const };
    const s = serializePrefs(p);
    expect(JSON.parse(s).v).toBe(PREFS_VERSION);
    expect(parsePrefs(s)).toEqual(p);
  });

  it("clamps and snaps numbers, and rejects non-numbers", () => {
    const p = parsePrefs(stored({ v: 1, fontSize: 3, lineHeight: 9, letterSpacing: -5, scrollback: 1e9 }));
    expect(p.fontSize).toBe(LIMITS.fontSize.min);
    expect(p.lineHeight).toBe(LIMITS.lineHeight.max);
    expect(p.letterSpacing).toBe(0);
    expect(p.scrollback).toBe(LIMITS.scrollback.max);
    expect(parsePrefs(stored({ v: 1, fontSize: "14.4", lineHeight: 1.234 })).fontSize).toBe(14);
    expect(parsePrefs(stored({ v: 1, lineHeight: 1.234 })).lineHeight).toBe(1.25);
    expect(parsePrefs(stored({ v: 1, fontSize: NaN, scrollback: "lots", lineHeight: null })).fontSize).toBe(DEFAULT_PREFS.fontSize);
    expect(clampNum(Infinity, 1, 2, 1.5)).toBe(1.5);
    expect(clampNum(true, 1, 2, 1.5)).toBe(1.5);
  });

  it("falls back on unknown enums and non-booleans", () => {
    const p = parsePrefs(stored({ v: 1, scheme: "<script>", font: "Comic Sans", cursorStyle: "beam", bell: 1, copyOnSelect: "yes", wakeLock: false }));
    expect(p.scheme).toBe(DEFAULT_PREFS.scheme);
    expect(p.font).toBe(DEFAULT_PREFS.font);
    expect(p.cursorStyle).toBe("block");
    expect(p.bell).toBe(DEFAULT_PREFS.bell);
    expect(p.copyOnSelect).toBe(false);
    expect(p.wakeLock).toBe(false);
  });

  it("tolerates a future version by validating each field", () => {
    expect(parsePrefs(stored({ v: 99, scheme: "ember", extra: { a: 1 } })).scheme).toBe("ember");
  });
});

describe("key bar config", () => {
  it("reads the key layout; stored prefs from before it existed get classic", () => {
    expect(parsePrefs(stored({ v: 1, keys: ["esc"] })).keyLayout).toBe("classic");
    expect(parsePrefs(null).keyLayout).toBe("classic");
    expect(parsePrefs(stored({ v: 1, keyLayout: "laptop" })).keyLayout).toBe("laptop");
    expect(parsePrefs(stored({ v: 1, keyLayout: "pad" })).keyLayout).toBe("pad");
    expect(parsePrefs(stored({ v: 1, keyLayout: "dvorak" })).keyLayout).toBe("classic");
    expect(parsePrefs(stored({ v: 1, keyLayout: 3 })).keyLayout).toBe("classic");
    const p = parsePrefs(stored({ v: 1, keyLayout: "split" }));
    expect(parsePrefs(serializePrefs(p)).keyLayout).toBe("split");
  });
  it("hides the bar with a mouse unless asked for, also for older stored prefs", () => {
    expect(parsePrefs(null).keyBarWithMouse).toBe(false);
    expect(parsePrefs(stored({ v: 1, keyLayout: "pad" })).keyBarWithMouse).toBe(false);
    expect(parsePrefs(stored({ v: 1, keyBarWithMouse: "yes" })).keyBarWithMouse).toBe(false);
    const p = parsePrefs(stored({ v: 1, keyBarWithMouse: true }));
    expect(parsePrefs(serializePrefs(p)).keyBarWithMouse).toBe(true);
  });
  it("shows typing at once and draws with the GPU unless turned off, also for older stored prefs", () => {
    expect(parsePrefs(stored({ v: 1 }))).toMatchObject({ instantEcho: true, gpu: true });
    const p = parsePrefs(stored({ v: 1, instantEcho: false, gpu: false }));
    expect(parsePrefs(serializePrefs(p))).toMatchObject({ instantEcho: false, gpu: false });
  });
  it("defaults when missing, keeps an explicitly empty bar", () => {
    expect(parsePrefs(stored({ v: 1 })).keys).toEqual(DEFAULT_KEYS);
    expect(parsePrefs(stored({ v: 1, keys: [] })).keys).toEqual([]);
  });

  it("drops unknown ids, duplicates and keys of deleted custom keys", () => {
    const p = parsePrefs(
      stored({ v: 1, keys: ["esc", "esc", "nope", 5, "c:gone", "c:k1", "f12"], customKeys: [{ id: "k1", label: "sudo", data: "sudo " }] }),
    );
    expect(p.keys).toEqual(["esc", "c:k1", "f12"]);
  });

  it("validates custom keys", () => {
    const p = parsePrefs(
      stored({
        v: 1,
        customKeys: [
          { id: "a", label: "ok", data: "\x1b[A" },
          { id: "a", label: "dup id", data: "x" },
          { id: "b", label: "", data: "x" },
          { id: "c", label: "empty", data: "" },
          { id: "d", label: "long", data: "x".repeat(65) },
          { id: "../x", label: "bad\u0007label that is too long", data: "y" },
          "junk",
        ],
      }),
    );
    expect(p.customKeys.map((k) => k.label)).toEqual(["ok", "dup id", "bad labe"]);
    expect(p.customKeys[0]).toEqual({ id: "a", label: "ok", data: "\x1b[A" });
    expect(new Set(p.customKeys.map((k) => k.id)).size).toBe(3);
    expect(p.customKeys.every((k) => /^[A-Za-z0-9_-]+$/.test(k.id))).toBe(true);
    const many = Array.from({ length: 50 }, (_, i) => ({ id: `k${i}`, label: `k${i}`, data: "x" }));
    expect(parsePrefs(stored({ v: 1, customKeys: many })).customKeys).toHaveLength(MAX_CUSTOM_KEYS);
  });
});

describe("snippets", () => {
  it("validates and caps snippets", () => {
    const p = parsePrefs(
      stored({
        v: 1,
        snippets: [
          { id: "s1", name: "Disk", text: "df -h", enter: true },
          { id: "s2", text: "uptime" },
          { id: "s3", name: "blank", text: "   " },
          { id: "s4", name: "x".repeat(200), text: "y".repeat(10_000), enter: false },
          { name: "<b>html</b>", text: "echo hi" },
          null,
        ],
      }),
    );
    expect(p.snippets).toHaveLength(4);
    expect(p.snippets[0]).toEqual({ id: "s1", name: "Disk", text: "df -h", enter: true });
    expect(p.snippets[1]).toMatchObject({ name: "uptime", enter: true });
    expect(p.snippets[2]!.name).toHaveLength(LIMITS.snippetName);
    expect(p.snippets[2]!.text).toHaveLength(LIMITS.snippetText);
    expect(p.snippets[2]!.enter).toBe(false);
    // Stored as plain text; rendering is React text, never HTML.
    expect(p.snippets[3]!.name).toBe("<b>html</b>");
    const many = Array.from({ length: 150 }, (_, i) => ({ id: `s${i}`, name: `s${i}`, text: "ls" }));
    expect(parsePrefs(stored({ v: 1, snippets: many })).snippets).toHaveLength(LIMITS.snippets);
  });

  it("builds the bytes to send", () => {
    expect(snippetPayload({ text: "echo pocketpve-ok", enter: true })).toBe("echo pocketpve-ok\r");
    expect(snippetPayload({ text: "echo hi", enter: false })).toBe("echo hi");
    expect(snippetPayload({ text: "a\nb\r\nc\n\n", enter: true })).toBe("a\rb\rc\r");
    expect(snippetPayload({ text: "ls\n", enter: false })).toBe("ls");
  });
});
