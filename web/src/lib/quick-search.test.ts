import { describe, expect, it } from "vitest";
import { MAX_RESULTS, defaultEntries, groupEntries, rankEntry, searchEntries } from "./quick-search.ts";
import type { Searchable } from "./quick-search.ts";

type E = Searchable & { favourite?: boolean; main?: boolean };

const guest = (vmid: number, name: string, o: Partial<E> & { kind?: "ct" | "vm" } = {}): E => {
  const { kind = "ct", ...rest } = o;
  return { group: "guest", names: [name], ids: [String(vmid), `${kind} ${vmid}`, `${kind}${vmid}`], running: true, ...rest };
};
const pageEntry = (...names: string[]): E => ({ group: "page", names, main: true });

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
const found = (q: string) => searchEntries(entries, q).map((e) => e.names[0]);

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

  it("ranks prefix, word prefix, substring, tag, node", () => {
    const list = [
      guest(1, "xx", { node: "api-node" }),
      guest(2, "yy", { tags: ["api"] }),
      guest(3, "rapid"),
      guest(4, "the-api"),
      guest(5, "apish"),
      guest(6, "api"),
    ];
    expect(searchEntries(list, "api").map((e) => e.names[0])).toEqual(["api", "apish", "the-api", "rapid", "yy", "xx"]);
  });

  it("puts an exact page above a tagged guest", () => {
    expect(found("storage")).toEqual(["Storage", "truenas"]);
    expect(found("network")).toEqual(["Network", "nginx-proxy-manager", "pihole"]);
  });

  it("keeps the given order of pages on a tie", () => expect(found("back")).toEqual(["Backups", "Backup jobs"]));

  it("puts running guests before stopped ones, then goes by name", () => {
    const list = [guest(1, "web-c", { running: false }), guest(2, "web-b"), guest(3, "web-a", { running: false }), guest(4, "web-d")];
    expect(searchEntries(list, "web").map((e) => e.names[0])).toEqual(["web-b", "web-d", "web-a", "web-c"]);
  });

  it("does not match fuzzily", () => {
    expect(found("phl")).toEqual([]);
    expect(rankEntry(entries[0]!, "piholes")).toBeUndefined();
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
    expect(list.map((e) => e.names[0])).toEqual(["api", "nginx-proxy-manager", "pihole", "rapid", "truenas", "Storage", "Backups", "Backup jobs", "Network"]);
  });

  it("shows favourites instead when there are any, stopped ones too", () => {
    const list = [guest(1, "a"), guest(2, "b", { favourite: true, running: false })];
    expect(defaultEntries(list)).toEqual({ guests: "favourites", list: [list[1]] });
  });
});

describe("groupEntries", () => {
  it("orders groups by their best match", () => {
    expect(groupEntries(searchEntries(entries, "storage")).map(([g]) => g)).toEqual(["page", "guest"]);
  });
});
