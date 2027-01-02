import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { POWER_ACTIONS, guestName, guestPath, isRunning } from "./guests.ts";
import type { GuestResource } from "./pve-types.ts";
import { modelCommands, modelDefaults, modelGuests, modelSearch } from "./quick-rank.model.ts";
import { compareNames, defaults, search } from "./quick-rank.ts";
import type { Command, QuickGroup, Searchable, SearchedGuest } from "./quick-rank.ts";

const RUNS = Number(process.env.FC_RUNS ?? 500);

// A small vocabulary, so that names, tags, commands and queries often meet.
const PIECES = ["web", "Web", "we", "b", "db", "api", "stop", "start", "console", "ct", "vm", "ct1", "off", "sto", "1", "10", "104", "04", "é", "É", "Σ", "ας", "İ", "ß", "漢", "😀", "𝒜"];
const text = (joins: string[], max = 4) =>
  fc.array(fc.tuple(fc.oneof({ weight: 6, arbitrary: fc.constantFrom(...PIECES) }, { weight: 1, arbitrary: fc.string({ unit: "grapheme", maxLength: 3 }) }), fc.constantFrom(...joins)), { maxLength: max }).map((parts) => parts.flat().join(""));
const address = fc.constantFrom("192.0.2.1", "192.0.2.10", "198.51.100.4", "2001:db8::5", "2001:DB8::10");
const guest = fc.record({
  type: fc.constantFrom("lxc" as const, "qemu" as const),
  vmid: fc.constantFrom(1, 4, 10, 100, 104, 110, 1040, 1104),
  name: fc.option(text(["", "-", " ", "  ", ".", ":", "_", "'"]), { nil: undefined }),
  tags: fc.option(fc.oneof(text([";", ",", " ", "", "-"]), address), { nil: undefined }),
  node: fc.constantFrom("pve", "web-node", "Σ1", "ct"),
  status: fc.constantFrom("running", "stopped", "paused"),
  template: fc.constantFrom(undefined, 0, 1),
  addresses: fc.option(fc.array(address, { maxLength: 2 }), { nil: undefined }),
});
const guests = fc.uniqueArray(guest, { maxLength: 30, selector: guestPath });
const few = fc.uniqueArray(guest, { maxLength: 6, selector: guestPath });
const ALIASES = { start: ["start", "boot"], shutdown: ["shutdown", "power off"], reboot: ["reboot", "restart"], stop: ["stop", "kill"] };
const commands: Command<SearchedGuest>[] = [
  { action: "console", label: "Console", aliases: ["console", "terminal", "shell"], when: (g) => isRunning(g as GuestResource) },
  ...POWER_ACTIONS.map((a) => ({ action: a.action, label: a.label, aliases: ALIASES[a.action], when: (g: SearchedGuest) => a.when(g as GuestResource) && g.vmid !== 110 })),
];
const entry = (group: QuickGroup) => fc.record({ group: fc.constant(group), names: fc.array(text([" ", "-"]), { minLength: 1, maxLength: 3 }), main: fc.boolean() });
const entries = fc
  .tuple(...(["action", "storage", "page", "host"] as const).map((g) => fc.array(entry(g), { maxLength: 4 })))
  .map((lists) => lists.flat().map((e, i) => ({ ...e, key: `entry ${i}` })));

/** Free text, or what a row is called, whole or cut short: those are what people type. */
const typed = fc.oneof(
  text([" ", "", "-", "  ", ";", ": "], 3),
  fc.constantFrom("192.0.2.1", "0.2.", "2001:db8", "web 192.0.2", "web-node", "104 pve"),
  fc.constantFrom("ct 104", "CT104", "stop 104", "stop vm 104", "console ct104", "start 0104", "t1", "power off web", "Stop: web"),
);
const queryFor = (list: readonly SearchedGuest[]) =>
  fc.oneof(
    typed,
    ...(list.length
      ? [
          fc
            .tuple(fc.constantFrom(...list), fc.constantFrom("", "stop ", "Stop: ", "console ", "kill ", "start "), fc.nat(12))
            .map(([g, verb, cut]) => [...`${verb}${guestName(g)}`].slice(0, cut > 8 ? undefined : verb.length + cut).join("")),
        ]
      : []),
  );

describe("compareNames", () => {
  it("orders any two names as the collator does", async () => {
    const order = new Intl.Collator(undefined, { numeric: true });
    const piece = fc.oneof(fc.constantFrom("web", "Web", "-", ".", " ", "é", "\u0301", "0", "00", "7", "07", "12", "120", "٣", "１"), fc.nat(2000).map(String), fc.string({ unit: "grapheme", maxLength: 2 }));
    const tail = fc.array(piece, { maxLength: 4 }).map((p) => p.join(""));
    await fc.assert(
      fc.property(tail, tail, tail, (start, a, b) => {
        expect(Math.sign(compareNames(start + a, start + b))).toBe(Math.sign(order.compare(start + a, start + b)));
      }),
      { numRuns: RUNS * 4 },
    );
  });
});

describe("the quick switcher's search", () => {
  it("finds what ranking and sorting every row would", async () => {
    const input = fc.record({ own: guests, found: few, list: entries, cluster: fc.boolean(), all: fc.boolean() }).chain((i) => fc.tuple(fc.constant(i), queryFor([...i.own, ...i.found])));
    await fc.assert(
      fc.property(input, ([{ own, found, list, cluster, all }, query]) => {
        const addresses = new Map(own.map((g) => [`${g.type}/${g.vmid}`, g.addresses]));
        const hits = search<Searchable & { key: string }, SearchedGuest, (typeof found)[number]>(
          { entries: list, guests: own, cluster, commands, addresses: () => addresses, found, foundAs: all ? "guest" : "other" },
          query,
        ).map((h) => (h.kind === "entry" ? h.entry.key : h.kind === "command" ? `${h.command.action} ${guestPath(h.guest)}` : `${h.kind === "found" ? "found " : ""}${guestPath(h.guest)}`));

        const group = (g: QuickGroup) => list.filter((e) => e.group === g);
        const here = [...modelGuests(own, { cluster, addresses }), ...group("action"), ...modelCommands(own, commands, cluster), ...group("storage"), ...group("page"), ...group("host")];
        const there = modelGuests(found, { addresses: new Map(found.map((g) => [`${g.type}/${g.vmid}`, g.addresses])), group: all ? "guest" : "other", prefix: "found " });
        expect(hits).toEqual(all ? modelSearch([...here, ...there], query) : [...modelSearch(here, query), ...modelSearch(there, query)]);
      }),
      { numRuns: RUNS },
    );
  });

  it("starts with the rows that sorting every one would put first", async () => {
    await fc.assert(
      fc.property(guests, entries, fc.array(fc.nat(30), { maxLength: 8 }), (own, list, stars) => {
        const starred = new Set<SearchedGuest>(stars.flatMap((i) => own[i] ?? []));
        const favourite = (g: SearchedGuest) => starred.has(g);
        const { guests: kind, list: hits } = defaults({ entries: list, guests: own }, favourite);
        expect({ guests: kind, list: hits.map((h) => (h.kind === "entry" ? h.entry.key : h.kind === "guest" ? guestPath(h.guest) : "")) }).toEqual(modelDefaults([...modelGuests(own, { favourite }), ...list]));
      }),
      { numRuns: RUNS },
    );
  });
});
