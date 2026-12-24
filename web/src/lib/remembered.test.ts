import { afterEach, describe, expect, it, vi } from "vitest";
import { rememberCount, rememberedCount } from "./remembered.ts";

afterEach(() => vi.unstubAllGlobals());

describe("remembered counts", () => {
  it("returns what was saved, and the fallback before that or for junk", () => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v) });
    expect(rememberedCount("x", 2)).toBe(2);
    rememberCount("x", 0);
    expect(rememberedCount("x", 2)).toBe(0);
    store.set("pocketpve.rows.x", "many");
    expect(rememberedCount("x", 2)).toBe(2);
  });

  it("falls back when storage is blocked", () => {
    const blocked = () => {
      throw new Error("blocked");
    };
    vi.stubGlobal("localStorage", { getItem: blocked, setItem: blocked });
    rememberCount("x", 1);
    expect(rememberedCount("x", 3)).toBe(3);
  });
});
