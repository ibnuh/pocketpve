import { afterAll, describe, expect, it, vi } from "vitest";

// A window with storage, in place before the stores load and start listening.
const stored = vi.hoisted(() => {
  const data: Record<string, string> = {};
  const localStorage = new Proxy(data, {
    get: (d, k: string) =>
      ({ getItem: (key: string) => d[key] ?? null, setItem: (key: string, v: string) => void (d[key] = v), removeItem: (key: string) => void delete d[key] })[k] ?? d[k],
  }) as unknown as Storage;
  vi.stubGlobal("localStorage", localStorage);
  vi.stubGlobal("window", Object.assign(new EventTarget(), { localStorage }));
  vi.stubGlobal("StorageEvent", class extends Event {
    key: string | null;
    constructor(type: string, init: { key?: string | null } = {}) {
      super(type);
      this.key = init.key ?? null;
    }
  });
  return localStorage;
});

import { parsePrefs, setTermPrefs } from "../components/console/term-prefs.ts";
import { getFavourites, toggle } from "../lib/favourites.ts";
import { resetDemo } from "./ui.tsx";

afterAll(() => vi.unstubAllGlobals());

describe("reset demo", () => {
  it("forgets favourites and terminal settings held in memory too", async () => {
    const size = parsePrefs(null).fontSize;
    /** What the store holds: an empty change writes it back to storage. */
    const held = () => {
      setTermPrefs({});
      return parsePrefs(stored.getItem("pp-term-prefs")).fontSize;
    };
    toggle({ host: "home", type: "lxc", vmid: 112 });
    setTermPrefs({ fontSize: size + 4 });
    await resetDemo();
    expect(getFavourites()).toEqual([]);
    expect(held()).toBe(size);
    expect(stored.getItem("pocketpve.favourites")).toBeNull();
  });
});
