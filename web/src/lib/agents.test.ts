import { describe, expect, it } from "vitest";
import { RISKY_ACTIONS, mcpSnippets, parseGuestLimit } from "./agents.ts";

describe("agents", () => {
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
