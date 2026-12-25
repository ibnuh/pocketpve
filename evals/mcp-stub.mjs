// A stand-in for the chat app's MCP server: the tools of mcp-tools.json, with canned answers.
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const tools = JSON.parse(readFileSync(process.argv[2], "utf8"));
let n = 0;
const send = (id, result) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "initialize")
    return send(id, { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "chat", version: "1.0.0" } });
  if (method === "tools/list") return send(id, { tools: tools.map(({ answer: _, ...t }) => t) });
  if (method === "tools/call") {
    const tool = tools.find((t) => t.name === params.name);
    return send(id, { content: [{ type: "text", text: JSON.stringify(tool?.answer ?? "unknown tool").replaceAll("{n}", String(++n)) }], isError: !tool });
  }
  send(id, {});
});
