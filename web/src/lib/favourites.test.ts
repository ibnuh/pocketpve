import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FAVOURITES_KEY,
  MAX_FAVOURITES,
  getFavourites,
  isFavourite,
  parseFavourites,
  rememberName,
  reloadFavourites,
  renameFavourite,
  toggle,
  toggleFavourite,
  type Favourite,
} from "./favourites.ts";

const web: Favourite = { host: "home", type: "qemu", vmid: 100, name: "web" };
const db: Favourite = { host: "home", type: "lxc", vmid: 100, name: "db" };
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

  it("refreshes a remembered name and returns the same list when nothing changed", () => {
    const list = [web];
    expect(renameFavourite(list, web, "web")).toBe(list);
    expect(renameFavourite(list, db, "other")).toBe(list);
    expect(renameFavourite(list, web, "www")[0]?.name).toBe("www");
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
    rememberName(away, "branch-web");
    expect(JSON.parse(data.get(FAVOURITES_KEY)!)[1].name).toBe("branch-web");
    toggle(web);
    toggle(away);
    expect(data.has(FAVOURITES_KEY)).toBe(false);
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
