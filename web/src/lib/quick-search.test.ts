import { describe, expect, it } from "vitest";
import { MAX_RESULTS, defaults, groupEntries, search } from "./quick-rank.ts";
import type { Command, Hit, QuickGroup, Searchable, SearchedGuest } from "./quick-rank.ts";
import { matchingAddress, wantsAddresses } from "./quick-search.ts";

type G = SearchedGuest & { name: string; addresses?: string[] };
type E = Searchable | G;

const isGuest = (e: E): e is G => "vmid" in e;
const guest = (vmid: number, name: string, o: { kind?: "ct" | "vm"; tags?: string[]; node?: string; running?: boolean; addresses?: string[] } = {}): G => ({
  type: o.kind === "vm" ? "qemu" : "lxc",
  vmid,
  name,
  tags: o.tags?.join(";"),
  node: o.node,
  status: o.running === false ? "stopped" : "running",
  ...(o.addresses ? { addresses: o.addresses } : {}),
});
const pageEntry = (...names: string[]): Searchable => ({ group: "page", names, main: true });
const shown = (h: Hit<Searchable, G, G>): E => (h.kind === "entry" ? h.entry : h.guest);
const isEntry = (e: E): e is Searchable => !isGuest(e);
const nameOf = (e: E): string => (isGuest(e) ? e.name : e.names[0]!);
const groupOf = (e: E): QuickGroup => (isGuest(e) ? "guest" : e.group);

/** One list of rows, as they are found on a cluster. */
const searchEntries = (list: readonly E[], query: string, commands: Command<G>[] = []): E[] => {
  const guests = list.filter(isGuest);
  const addresses = () => new Map(guests.map((g) => [`${g.type}/${g.vmid}`, g.addresses]));
  return search<Searchable, G, G>({ entries: list.filter(isEntry), guests, cluster: true, commands, addresses }, query).map(shown);
};
const defaultEntries = (list: readonly E[], favourite: readonly E[] = []) => {
  const { guests, list: hits } = defaults({ entries: list.filter(isEntry), guests: list.filter(isGuest) }, (g) => favourite.includes(g));
  return { guests, list: hits.map(shown) };
};

const entries: E[] = [
  guest(110, "pihole", { tags: ["dns", "network"] }),
  guest(111, "nginx-proxy-manager", { tags: ["network"] }),
  guest(112, "api"),
  guest(1100, "rapid"),
  guest(105, "truenas", { kind: "vm", tags: ["storage"] }),
  guest(120, "immich", { running: false, tags: ["media"], node: "pve2" }),
  pageEntry("Storage"),
  pageEntry("Backups"),
  pageEntry("Backup jobs"),
  pageEntry("Network", "Node network"),
];
const found = (q: string) => searchEntries(entries, q).map(nameOf);

describe("searchEntries", () => {
  it("ignores case", () => expect(found("PiHole")).toEqual(["pihole"]));

  it("needs every word", () => {
    expect(found("pi network")).toEqual(["pihole"]);
    expect(found("pihole media")).toEqual([]);
  });

  it("finds ids, exact first", () => {
    expect(found("110")).toEqual(["pihole", "rapid"]);
    expect(found("ct 110")).toEqual(["pihole", "rapid"]);
    expect(found("ct110")[0]).toBe("pihole");
    expect(found("vm 105")).toEqual(["truenas"]);
  });

  it("puts an exact id above a name that only starts with it", () => {
    expect(searchEntries([guest(5, "110-old"), guest(110, "pihole")], "110").map(nameOf)).toEqual(["pihole", "110-old"]);
  });

  it("ranks prefix, word prefix, substring, tag, node", () => {
    const list = [
      guest(1, "xx", { node: "api-node" }),
      guest(2, "yy", { tags: ["api"] }),
      guest(3, "rapid"),
      guest(4, "the-api"),
      guest(5, "apish"),
      guest(6, "api"),
    ];
    expect(searchEntries(list, "api").map(nameOf)).toEqual(["api", "apish", "the-api", "rapid", "yy", "xx"]);
  });

  it("puts an exact page above a tagged guest", () => {
    expect(found("storage")).toEqual(["Storage", "truenas"]);
    expect(found("network")).toEqual(["Network", "nginx-proxy-manager", "pihole"]);
  });

  it("keeps the given order of pages on a tie", () => expect(found("back")).toEqual(["Backups", "Backup jobs"]));

  it("puts running guests before stopped ones, then goes by name", () => {
    const list = [guest(1, "web-c", { running: false }), guest(2, "web-b"), guest(3, "web-a", { running: false }), guest(4, "web-d")];
    expect(searchEntries(list, "web").map(nameOf)).toEqual(["web-b", "web-d", "web-a", "web-c"]);
  });

  it("reads names as people do: accents, numbers, equal names in the order given", () => {
    const names = ["web-10", "web-é", "Web-2", "web-2", "web-f", "web-002", "web-e", "web-2"];
    const list = names.map((n, i) => guest(200 + i, n));
    const byLocale = [...list].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    expect(searchEntries(list, "web")).toEqual(byLocale);
  });

  it("does not match fuzzily", () => {
    expect(found("phl")).toEqual([]);
    expect(found("piholes")).toEqual([]);
  });

  it("is empty for a blank query and capped otherwise", () => {
    expect(found("  ")).toEqual([]);
    const many = Array.from({ length: 30 }, (_, i) => guest(200 + i, `web-${i}`));
    expect(searchEntries(many, "web")).toHaveLength(MAX_RESULTS);
  });
});

describe("defaultEntries", () => {
  it("shows running guests, then the main pages", () => {
    const { guests, list } = defaultEntries(entries);
    expect(guests).toBe("running");
    expect(list.map(nameOf)).toEqual(["api", "nginx-proxy-manager", "pihole", "rapid", "truenas", "Storage", "Backups", "Backup jobs", "Network"]);
  });

  it("offers the other hosts between the guests and the pages", () => {
    const list: E[] = [{ group: "page", names: ["Home"], main: true }, guest(101, "api"), { group: "host", names: ["Switch to lab", "lab"] }];
    expect(defaultEntries(list).list.map(nameOf)).toEqual(["api", "Switch to lab", "Home"]);
    expect(searchEntries(list, "lab").map(groupOf)).toEqual(["host"]);
  });

  it("shows favourites instead when there are any, stopped ones too", () => {
    const list = [guest(1, "a"), guest(2, "b", { running: false })];
    expect(defaultEntries(list, [list[1]!])).toEqual({ guests: "favourites", list: [list[1]] });
  });
});

describe("groupEntries", () => {
  it("orders groups by their best match", () => {
    expect(groupEntries(searchEntries(entries, "storage").map((e) => ({ group: groupOf(e) }))).map(([g]) => g)).toEqual(["page", "guest"]);
  });
});

describe("action entries", () => {
  it("finds action entries by name and alias", () => {
    const actions: E[] = [
      { group: "action", names: ["Switch to dark mode", "Dark theme"] },
      { group: "action", names: ["Switch to light mode", "Light theme"] },
      { group: "action", names: ["Refresh data", "Reload"] },
    ];
    const media = guest(112, "media");
    const reboot = { action: "reboot", label: "Reboot", aliases: ["reboot", "restart"], when: () => true };
    expect(searchEntries(actions, "theme").map(nameOf)).toEqual(["Switch to dark mode", "Switch to light mode"]);
    expect(searchEntries(actions, "reload").map(nameOf)).toEqual(["Refresh data"]);
    for (const q of ["reboot 112", "reboot ct112", "restart media", "Reboot: media"])
      expect(search({ entries: actions.filter(isEntry), guests: [media], commands: [reboot] }, q), q).toEqual([{ kind: "command", guest: media, command: reboot }]);
  });

  it("orders ties as guest, action, storage, page, host", () => {
    const tied: E[] = [
      { group: "host", names: ["backup"] },
      { group: "page", names: ["backup"] },
      { group: "storage", names: ["backup"] },
      { group: "action", names: ["backup"] },
      guest(101, "backup"),
    ];
    expect(searchEntries(tied, "backup").map(groupOf)).toEqual(["guest", "action", "storage", "page", "host"]);
  });
});

describe("searching by address", () => {
  it("asks for addresses only for what looks like part of one", () => {
    for (const q of ["10.20", "10.", "192.168.1.5", "fd00:", "fe80::1", "web 10.0"]) expect(wantsAddresses(q), q).toBe(true);
    for (const q of ["web", "112", "1.", "k3s", "ct:", "v1.2b", "...x"]) expect(wantsAddresses(q), q).toBe(false);
  });

  it("finds a guest by part of its address, below what matches by name or tag", () => {
    const tagged = guest(112, "tagged", { tags: ["10.20.0.96"] });
    const addressed = guest(113, "addressed", { addresses: ["10.20.0.96", "fd00::60"] });
    expect(searchEntries([addressed, tagged, guest(114, "other", { addresses: ["10.20.0.5"] })], "10.20.0.96")).toEqual([tagged, addressed]);
    expect(matchingAddress(addressed.addresses, "FD00::")).toBe("fd00::60");
    expect(matchingAddress(addressed.addresses, "addressed")).toBeUndefined();
  });
});
