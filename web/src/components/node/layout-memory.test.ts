import { beforeEach, describe, expect, it, vi } from "vitest";
import { recallHeight, rememberHeight } from "./layout-memory.ts";

const stored = new Map<string, string>();
const storage = { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => void stored.set(k, v) };

beforeEach(() => {
  stored.clear();
  vi.stubGlobal("window", { innerWidth: 390 });
  vi.stubGlobal("localStorage", storage);
});

describe("remembered block heights", () => {
  it("gives back what was stored, zero included", () => {
    expect(recallHeight("attention")).toBeUndefined();
    rememberHeight("attention", 94.46);
    expect(recallHeight("attention")).toBe(94.5);
    rememberHeight("attention", 0);
    expect(recallHeight("attention")).toBe(0);
  });

  it("does not carry a height over to another window width", () => {
    rememberHeight("attention", 94);
    vi.stubGlobal("window", { innerWidth: 1280 });
    expect(recallHeight("attention")).toBeUndefined();
  });

  it("is unknown when storage fails", () => {
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("denied");
      },
    });
    expect(() => rememberHeight("attention", 1)).not.toThrow();
    expect(recallHeight("attention")).toBeUndefined();
  });
});
