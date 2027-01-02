import { describe, expect, it } from "vitest";
import { RISKY_ACTIONS, SETTLE_MS, VAGUE_ACTIONS, cardSettler, approvalTimeLeft, approvalTitle, approvalsPollMs, mcpSnippets, SHOWN_AT_FIRST, hasUnseen, parseGuestLimit, shortened, sortApprovals, spellOut, type AgentToken } from "./agents.ts";

describe("approvals", () => {
  it("keeps the request under your thumb where it is when another comes in", () => {
    const list = [
      { status: "pending", createdAt: 3 },
      { status: "denied", createdAt: 2 },
      { status: "pending", createdAt: 1 },
    ] as const;
    expect(sortApprovals(list).waiting.map((a) => a.createdAt)).toEqual([1, 3]);
    expect(sortApprovals(list).done.map((a) => a.createdAt)).toEqual([2]);
  });
  it("spells out what cannot be seen", () => {
    expect(spellOut("a\u202eb\u200bc\nd\u0007")).toBe("a\\u{202e}b\\u{200b}c\\nd\\u{7}");
    expect(spellOut("local-lvm:vm-1, é 日本")).toBe("local-lvm:vm-1, é 日本");
    // Characters that draw nothing without being controls: fillers, joiners, variation selectors.
    expect(spellOut("a\u3164\u115f\u034f\ufe0f\u{e0100}")).toBe("a\\u{3164}\\u{115f}\\u{34f}\\u{fe0f}\\u{e0100}");
    // Blanks that pass for a space, and one that is drawn as nothing.
    expect(spellOut("a b\u00a0c\u3000d\u2800")).toBe("a b\\u{a0}c\\u{3000}d\\u{2800}");
    expect(spellOut("مرحبا हिन्दी 한글 👍🏽")).toBe("مرحبا हिन्दी 한글 👍🏽");
  });
});

describe("agents", () => {
  it("says how long an approval still waits", () => {
    expect(approvalTimeLeft(-1)).toBe("timing out");
    expect(approvalTimeLeft(1000)).toBe("1 s left");
    expect(approvalTimeLeft(59_000)).toBe("59 s left");
    expect(approvalTimeLeft(61_000)).toBe("2 min left");
    expect(approvalTimeLeft(720 * 60_000)).toBe("12 h left");
    expect(approvalTimeLeft(3600_000)).toBe("1 h left");
    expect(approvalTimeLeft(3660_000)).toBe("1 h 1 min left");
    expect(approvalTimeLeft(48 * 3600_000)).toBe("2 d left");
  });
  it("asks for approvals less often while no token could ask for one", () => {
    const tokens = (...status: ("active" | "expired" | "revoked")[]) => ({ tokens: status.map((s) => ({ status: s }) as AgentToken) });
    expect(approvalsPollMs(tokens(), 0)).toBe(60_000);
    expect(approvalsPollMs(tokens("revoked", "expired"), 0)).toBe(60_000);
    expect(approvalsPollMs(tokens("revoked", "active"), 0)).toBe(10_000);
    // Not known yet, or something still waits.
    expect(approvalsPollMs(undefined, 0)).toBe(10_000);
    expect(approvalsPollMs(tokens(), 1)).toBe(10_000);
  });
  it("parses guest limits", () => {
    expect(parseGuestLimit("", " ")).toBeNull();
    expect(parseGuestLimit("104, 112", "agent-ok")).toEqual({ vmids: [104, 112], tags: ["agent-ok"] });
    expect(parseGuestLimit("abc", "")).toEqual({ error: expect.any(String) });
    expect(parseGuestLimit("", "bad tag!")).toEqual({ error: expect.any(String) });
  });
  it("builds MCP snippets for the current origin", () => {
    const s = mcpSnippets("https://pocket.example", "ppa_x");
    expect(s.url).toBe("https://pocket.example/api/mcp");
    expect(JSON.parse(s.desktop).mcpServers.pocketpve.env.POCKETPVE_AUTH).toBe("Bearer ppa_x");
    expect(s.claudeCode).toContain('--header "Authorization: Bearer ppa_x"');
    expect(JSON.parse(s.json).mcpServers.pocketpve).toEqual({ type: "http", url: s.url, headers: { Authorization: "Bearer ppa_x" } });
  });
  it("confirms risky approvals only", () => {
    expect(RISKY_ACTIONS.test("guest.reboot")).toBe(true);
    expect(RISKY_ACTIONS.test("snapshot.rollback")).toBe(true);
    for (const a of ["cluster.ha", "node.disks", "pve.delete", "backup.job-delete", "guest.remote-migrate"]) expect(RISKY_ACTIONS.test(a) && VAGUE_ACTIONS.test(a), a).toBe(true);
    expect(RISKY_ACTIONS.test("guest.start")).toBe(false);
    expect(RISKY_ACTIONS.test("snapshot.create")).toBe(false);
  });
});

describe("long values in an approval", () => {
  it("waits for every shortened value to be shown", () => {
    const long = "x".repeat(SHOWN_AT_FIRST + 1);
    const params = [
      { name: "a", value: long },
      { name: "b", value: long },
      { name: "c", value: "short" },
      { name: "password", value: null },
    ];
    expect(hasUnseen(params, new Set())).toBe(true);
    expect(hasUnseen(params, new Set(["a"]))).toBe(true);
    expect(hasUnseen(params, new Set(["a", "b"]))).toBe(false);
    expect(hasUnseen([{ name: "a", value: "x".repeat(SHOWN_AT_FIRST) }], new Set())).toBe(false);
    expect(shortened(long)).toHaveLength(SHOWN_AT_FIRST);
    expect(shortened("x".repeat(SHOWN_AT_FIRST - 1) + "👍")).toBe("x".repeat(SHOWN_AT_FIRST - 1));
  });
});

describe("approvalTitle", () => {
  it("spells out what cannot be seen in the sentence, and drops the host", () => {
    expect(approvalTitle("reboot CT 112 jelly\u202efin on pve", " on pve")).toBe("Reboot CT 112 jelly\\u{202e}fin");
  });
});

describe("a card that moved", () => {
  it("is not approved by a press meant for the one before it", () => {
    let now = 0;
    const cards = cardSettler(() => now);
    cards.show(["a:pending", "b:pending"]);
    expect(cards.settling()).toBe(false);
    cards.show(["a:pending", "b:pending", "c:pending"]); // added at the end: nothing moved
    expect(cards.settling()).toBe(false);
    for (const next of [["b:pending", "c:pending"], ["b:approved", "c:pending"], ["d:pending"], []]) {
      now += SETTLE_MS;
      expect(cards.settling()).toBe(false);
      cards.show(next);
      expect(cards.settling()).toBe(true);
      now += SETTLE_MS - 1;
      expect(cards.settling()).toBe(true);
      now += 1;
    }
    cards.moved(); // the page scrolled to the request a push opened
    expect(cards.settling()).toBe(true);
    now += SETTLE_MS;
    expect(cards.settling()).toBe(false);
  });
});
