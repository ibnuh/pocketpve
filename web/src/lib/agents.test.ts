import { describe, expect, it } from "vitest";
import { RISKY_ACTIONS, approvalTimeLeft, approvalsPollMs, mcpSnippets, parseGuestLimit, type AgentToken } from "./agents.ts";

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
    expect(RISKY_ACTIONS.test("guest.start")).toBe(false);
    expect(RISKY_ACTIONS.test("snapshot.create")).toBe(false);
  });
});
