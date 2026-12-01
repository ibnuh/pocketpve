// The credential boundary and the response framing of the passthrough (docs/invariants.md,
// rows B1-B3): the browser never receives the Proxmox API token, whatever Proxmox answers.
import type { IncomingMessage } from "node:http";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createApp } from "./app.ts";
import { loadConfig } from "./config.ts";
import { createHostRegistry, makeHost } from "./hosts.ts";
import { PveError, type Pve } from "./pve.ts";
import { unavailable } from "./reboot.ts";
import { CHANGES_HEADER, CHANGES_TRUNCATED_HEADER, MAX_CHANGES_BYTES, changesHeaders } from "./routes/pve.ts";
import { signSession } from "./session.ts";

const numRuns = Number(process.env.FC_RUNS) || 100;
const SECRET = "5e17a2b4-dead-beef-cafe-0123456789ab";
const TOKEN_ID = "root@pam!pocketpve";

function setup(respond: { current: (method: string, path: string) => unknown }) {
  const config = loadConfig({
    PVE_URL: "https://pve.test:8006",
    PVE_TOKEN_ID: TOKEN_ID,
    PVE_TOKEN_SECRET: SECRET,
    APP_PASSWORD: "correct horse battery",
    SESSION_SECRET: "0123456789abcdef".repeat(3),
    PROTECTED_VMIDS: "103",
  });
  const pve: Pve = {
    request: async (method, path) => {
      const r = respond.current(method, path);
      if (r instanceof Error) throw r;
      return { status: 200, data: r };
    },
    websocket: () => {
      throw new Error("not used");
    },
    localNode: async () => "pve",
    close: async () => {},
  };
  const app = createApp({
    config,
    hosts: createHostRegistry(
      config.hosts.map((h) =>
        makeHost(h, { pve, rebootRequired: { read: async () => ({ ...unavailable(1), available: true, required: false, source: "api" }), invalidate: () => {} } }),
      ),
    ),
    vnc: async () => ({ id: "0".repeat(32), password: "pw" }),
    distDir: "/nonexistent",
  });
  const cookie = `pp_session=${signSession(config.sessionKey)}`;
  const send = (method: string, path: string, body?: unknown, withCookie = true) =>
    app.request(
      path,
      {
        method,
        headers: { ...(withCookie ? { cookie } : {}), "x-requested-with": "pocketpve", ...(body ? { "content-type": "application/json" } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
      { incoming: { url: path, headers: {}, socket: {} } as unknown as IncomingMessage },
    );
  return { send, hostId: config.hosts[0]!.id };
}

const ROUTES: [string, string, unknown?][] = [
  ["GET", "/api/health"], ["GET", "/api/auth/me"], ["GET", "/api/overview"], ["GET", "/api/host/sensors"], ["GET", "/api/host/sensors/history"],
  ["GET", "/api/host/reboot-required"], ["GET", "/api/activity"], ["GET", "/api/security"], ["GET", "/api/agents"], ["GET", "/api/approvals"],
  ["GET", "/api/pve/version"], ["GET", "/api/pve/cluster/resources"], ["GET", "/api/pve/nodes/pve/status"], ["GET", "/api/pve/nodes/pve/qemu/100/config"],
  ["POST", "/api/pve/nodes/pve/qemu/100/status/start", {}], ["POST", "/api/pve/nodes/pve/qemu/103/status/stop", {}], ["PUT", "/api/pve/access/users/x", {}],
  ["GET", "/api/pve/../../etc/passwd"], ["GET", "/api/nope"], ["POST", "/api/auth/login", { password: "wrong" }],
];

const leaks = (text: string) =>
  [SECRET, Buffer.from(SECRET).toString("base64"), encodeURIComponent(SECRET), `PVEAPIToken=${TOKEN_ID}`].some((s) => text.includes(s));

describe("credential boundary", () => {
  it("B1: no response body or header carries the Proxmox token secret, for any Proxmox answer or error", async () => {
    const respond = { current: (_m: string, _p: string): unknown => null };
    const { send } = setup(respond);
    const answer = fc.oneof(
      fc.jsonValue({ maxDepth: 3 }),
      fc.string().map((m) => new PveError(500, m)),
      fc.constantFrom(new PveError(401, "authentication failure"), new PveError(504, "Proxmox did not answer in time"), new Error("socket hang up")),
    );
    await fc.assert(
      fc.asyncProperty(answer, fc.constantFrom(...ROUTES), fc.boolean(), async (a, [method, path, body], withCookie) => {
        respond.current = () => a;
        const res = await send(method, path, body, withCookie);
        const text = await res.text();
        expect(leaks(text)).toBe(false);
        for (const [k, v] of res.headers) expect(leaks(`${k}: ${v}`)).toBe(false);
      }),
      { numRuns },
    );
  });
});

describe("changesHeaders", () => {
  it("B2: the header decodes to a UTF-8 prefix of `changes`, never splits a character, fits MAX_CHANGES_BYTES, and is flagged iff cut", () => {
    fc.assert(
      fc.property(fc.oneof(fc.string({ unit: "grapheme", maxLength: 3000 }), fc.string({ unit: "binary", maxLength: 9000 }), fc.string({ maxLength: 8000 })), (changes) => {
        const h = changesHeaders(changes);
        const bytes = Buffer.from(h[CHANGES_HEADER]!, "base64");
        const full = Buffer.from(changes, "utf8");
        expect(bytes.length).toBeLessThanOrEqual(MAX_CHANGES_BYTES);
        expect(full.subarray(0, bytes.length).equals(bytes)).toBe(true);
        // Never ends inside a multi-byte character: decoding is lossless.
        expect(Buffer.from(bytes.toString("utf8"), "utf8").equals(bytes)).toBe(true);
        expect(h[CHANGES_TRUNCATED_HEADER] === "1").toBe(bytes.length < full.length);
        // A cut keeps as much as fits (at most 3 bytes short of the limit).
        if (bytes.length < full.length) expect(bytes.length).toBeGreaterThan(MAX_CHANGES_BYTES - 4);
      }),
      { numRuns },
    );
  });
});
