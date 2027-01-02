import { Hono } from "hono";
import type { Agents } from "../agents/service.ts";
import { fail, type AppEnv } from "../http.ts";

/** `POST /api/mcp`: one stateless MCP exchange; GET (an SSE stream) and DELETE are not offered. */
export function mcpRoutes(agents: Agents) {
  const app = new Hono<AppEnv>();
  app.post("/", async (c) => {
    const principal = agents.agentOf(c);
    if (!principal) return fail(c, 401, "MCP needs an agent token: Authorization: Bearer ppa_…");
    // One JSON-RPC message per request: a batch would run many tool calls for one charge
    // against the token's rate limit (tool calls are internal requests, never counted again).
    let parsedBody: unknown;
    try {
      parsedBody = JSON.parse(await c.req.text());
    } catch {
      return c.json({ jsonrpc: "2.0", error: { code: -32700, message: "Parse error: Invalid JSON" }, id: null }, 400);
    }
    if (Array.isArray(parsedBody))
      return c.json({ jsonrpc: "2.0", error: { code: -32600, message: "Batch requests are not supported" }, id: null }, 400);
    const { answerMcp } = await import("../agents/mcp.ts");
    return answerMcp(agents, principal, c.req.raw, parsedBody);
  });
  app.on(["GET", "DELETE"], "/", (c) => c.json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed: this MCP server is stateless (POST only)" }, id: null }, 405));
  return app;
}
