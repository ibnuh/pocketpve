import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { searchGuest, searchWords } from "./guest-search.ts";
import { GUEST_KIND, guestName, parseTags } from "./guests.ts";
import { matchingAddress } from "./quick-search.ts";

// A small vocabulary, so that guests and queries often meet.
const text = (joins: string[]) =>
  fc
    .array(fc.tuple(fc.oneof({ weight: 6, arbitrary: fc.constantFrom("web", "Web", "b", "ct", "vm", "1", "104", "é", "É", "Σ", "ας", "İ", "😀") }, { weight: 1, arbitrary: fc.string({ unit: "grapheme", maxLength: 3 }) }), fc.constantFrom(...joins)), { maxLength: 4 })
    .map((parts) => parts.flat().join(""));
const address = fc.constantFrom("192.0.2.1", "192.0.2.10", "2001:db8::5", "2001:DB8::10");
const guest = fc.record({
  type: fc.constantFrom("lxc" as const, "qemu" as const),
  vmid: fc.constantFrom(1, 10, 104, 1104),
  name: fc.option(text(["", "-", " ", "."]), { nil: undefined }),
  tags: fc.option(fc.oneof(text([";", ",", " ", "", "-"]), address), { nil: undefined }),
  addresses: fc.option(fc.array(address, { maxLength: 2 }), { nil: undefined }),
});

describe("the guest list's search", () => {
  /** As it was: every text of the guest in a list, made anew for each guest. */
  const plain: typeof searchGuest = (g, words, addresses, node) => {
    if (!words.length) return "named";
    const texts = [guestName(g), `${GUEST_KIND[g.type].short}${g.vmid}`, ...parseTags(g.tags), node ?? ""].map((t) => t.toLowerCase());
    let found: "named" | "address" = "named";
    for (const w of words) {
      if (texts.some((t) => t.includes(w))) continue;
      if (!matchingAddress(addresses, w)) return undefined;
      found = "address";
    }
    return found;
  };

  it("gives the same answer as comparing every text with every word", async () => {
    const words = fc.oneof(text([" ", "", "-"]).map(searchWords), fc.constantFrom("192.0.2.1", "ct 104", "2001:db8 web").map(searchWords), fc.array(text([";", ",", " ", ""]), { maxLength: 3 }));
    await fc.assert(
      fc.property(guest, words, fc.option(fc.constantFrom("pve", "web-node", "Σ1"), { nil: undefined }), (g, w, node) => {
        expect(searchGuest(g, w, g.addresses, node)).toBe(plain(g, w, g.addresses, node));
      }),
      { numRuns: Number(process.env.FC_RUNS ?? 2000) },
    );
  });
});
