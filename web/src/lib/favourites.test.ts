import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FAVOURITES_KEY,
  MAX_FAVOURITES,
  getFavourites,
  isFavourite,
  parseFavourites,
  reloadFavourites,
  toggle,
  toggleFavourite,
  type Favourite, isGone } from "./favourites.ts";

const web: Favourite = { host: "home", type: "qemu", vmid: 100 };
const db: Favourite = { host: "home", type: "lxc", vmid: 100 };
const away: Favourite = { host: "branch", type: "qemu", vmid: 100 };

describe("favourite list", () => {
  it("tells guests apart by host, type and vmid", () => {
    const list = [web];
    expect(isFavourite(list, { host: "home", type: "qemu", vmid: 100 })).toBe(true);
    expect(isFavourite(list, { host: "home", type: "lxc", vmid: 100 })).toBe(false);
    expect(isFavourite(list, { host: "branch", type: "qemu", vmid: 100 })).toBe(false);
  });

  it("toggles on and off, keeping the order", () => {
    let list = toggleFavourite([], web);
    list = toggleFavourite(list, db);
    list = toggleFavourite(list, away);
    expect(list.map((f) => `${f.host}/${f.type}`)).toEqual(["home/qemu", "home/lxc", "branch/qemu"]);
    list = toggleFavourite(list, { host: "home", type: "lxc", vmid: 100 });
    expect(list).toEqual([web, away]);
  });
});

describe("parseFavourites", () => {
  it("drops broken entries and duplicates", () => {
    const raw = JSON.stringify([web, web, { host: "", type: "qemu", vmid: 1 }, { host: "x", type: "vm", vmid: 1 }, { host: "x", type: "lxc", vmid: "5" }, null, db]);
    expect(parseFavourites(raw)).toEqual([web, db]);
  });
  it("survives garbage", () => {
    expect(parseFavourites(null)).toEqual([]);
    expect(parseFavourites("{")).toEqual([]);
    expect(parseFavourites('{"a":1}')).toEqual([]);
  });
  it("caps the list", () => {
    const many = Array.from({ length: MAX_FAVOURITES + 20 }, (_, i) => ({ host: "h", type: "lxc", vmid: 100 + i }));
    expect(parseFavourites(JSON.stringify(many))).toHaveLength(MAX_FAVOURITES);
  });
});

describe("stored favourites", () => {
  function fakeStorage() {
    const data = new Map<string, string>();
    const localStorage = {
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => void data.set(k, v),
      removeItem: (k: string) => void data.delete(k),
    };
    vi.stubGlobal("window", { localStorage, addEventListener: () => {} });
    return data;
  }
  afterEach(() => {
    vi.unstubAllGlobals();
    reloadFavourites();
  });

  it("writes to localStorage and reads it back, per host", () => {
    const data = fakeStorage();
    reloadFavourites();
    toggle(web);
    toggle(away);
    expect(JSON.parse(data.get(FAVOURITES_KEY)!)).toEqual([web, away]);
    // A fresh load (another page load) sees the same list.
    reloadFavourites();
    expect(getFavourites()).toEqual([web, away]);
    toggle(web);
    toggle(away);
    expect(data.has(FAVOURITES_KEY)).toBe(false);
  });

  it("reads a list with guest names and takes the names out of storage", () => {
    const data = fakeStorage();
    data.set(FAVOURITES_KEY, JSON.stringify([{ ...web, name: "web" }, { ...away, name: "branch-web" }]));
    reloadFavourites();
    expect(getFavourites()).toEqual([web, away]);
    expect(data.get(FAVOURITES_KEY)).toBe(JSON.stringify([web, away]));
  });

  it("keeps working in memory when storage throws", () => {
    vi.stubGlobal("window", {
      localStorage: {
        getItem: () => {
          throw new Error("denied");
        },
        setItem: () => {
          throw new Error("denied");
        },
        removeItem: () => {},
      },
      addEventListener: () => {},
    });
    reloadFavourites();
    expect(getFavourites()).toEqual([]);
    toggle(web);
    expect(getFavourites()).toEqual([web]);
  });
});

describe("isGone", () => {
  const fav = { host: "default", type: "lxc" as const, vmid: 110 };
  it("is true only for a guest its host's list lacks", () => {
    expect(isGone(fav, [{ type: "lxc", vmid: 110 }])).toBe(false);
    expect(isGone(fav, [{ type: "qemu", vmid: 110 }])).toBe(true);
    expect(isGone(fav, [])).toBe(true);
    expect(isGone(fav, undefined)).toBe(false);
  });
});
