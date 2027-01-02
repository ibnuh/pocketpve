import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { loadConfig } from "./config.ts";
import { createConsoles } from "./console.ts";
import { createHostRegistry, makeHost } from "./hosts.ts";
import type { Pve } from "./pve.ts";
import { signSession } from "./session.ts";

// A login that fails at what the display or the browser sends, in a way nobody thought of.
vi.mock("./vnc-login.ts", () => {
  const take = (bytes: Buffer) => {
    if (bytes.includes("bad")) throw new TypeError("not thought of");
    return bytes;
  };
  return { createVncLogin: () => ({ fromHost: (bytes: Buffer) => [take(bytes)], fromBrowser: take, refused: false }) };
});

it("ends only the console whose login throws", async () => {
  // Vitest itself would catch what nobody does; the real server stops.
  const uncaught = vi.fn();
  const before = process.listeners("uncaughtException");
  process.removeAllListeners("uncaughtException").on("uncaughtException", uncaught);
  const config = loadConfig({ PVE_URL: "https://pve.example.lan:8006", PVE_TOKEN_ID: "root@pam!t", PVE_TOKEN_SECRET: "secret", APP_PASSWORD: "test-password-1", SESSION_SECRET: "0123456789abcdef".repeat(3) });
  const display = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise((r) => display.once("listening", r));
  const greet: string[] = [];
  display.on("connection", (ws) => {
    ws.send(Buffer.from(greet.shift() ?? "hello"));
    ws.on("message", (d: Buffer) => ws.send(Buffer.from(d.toString().replace("say-b-a-d", "bad"))));
  });
  const pve: Pve = {
    request: async () => ({ status: 200, data: { port: 5900, ticket: "T" } }),
    websocket: (path) => new WebSocket(`ws://127.0.0.1:${(display.address() as AddressInfo).port}/${path}`, ["binary"]),
    localNode: async () => "proxmox",
    close: async () => {},
  };
  const hosts = createHostRegistry([makeHost(config.hosts[0]!, { pve })]);
  const consoles = createConsoles(config, hosts, {});
  const server = createServer().on("upgrade", consoles.handleUpgrade);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const open = async () => {
    const { id } = await consoles.vnc(hosts.list[0]!, "proxmox", 106);
    const ws = new WebSocket(`${origin.replace("http", "ws")}/api/console/vnc/${id}`, { headers: { cookie: `pp_session=${signSession(config.sessionKey)}` }, origin });
    const closed = new Promise((r) => ws.once("close", r));
    await new Promise((r) => ws.once("message", r));
    return { ws, closed };
  };
  try {
    const other = await open();
    // Before its browser is there, then at what the browser sends, then at what the display does.
    greet.push("bad");
    await consoles.vnc(hosts.list[0]!, "proxmox", 106).catch(() => {});
    await vi.waitFor(() => expect(display.clients.size).toBe(1));
    for (const text of ["bad", "say-b-a-d"]) {
      const { ws, closed } = await open();
      ws.send(Buffer.from(text));
      await closed;
      await vi.waitFor(() => expect(display.clients.size).toBe(1));
    }
    const echo = new Promise((r) => other.ws.once("message", (d) => r(String(d))));
    other.ws.send(Buffer.from("still here"));
    expect(await echo).toBe("still here");
    expect(uncaught).not.toHaveBeenCalled();
  } finally {
    process.removeAllListeners("uncaughtException");
    for (const l of before) process.on("uncaughtException", l);
    consoles.closeAll();
    server.close();
    display.close();
  }
});
