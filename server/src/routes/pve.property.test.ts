// Property tests for the PVE passthrough route: what must never reach PVE, whatever the request.
import type { IncomingMessage } from "node:http";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { loadConfig } from "../config.ts";
import { createHostRegistry, makeHost } from "../hosts.ts";
import type { Pve } from "../pve.ts";
import { unavailable } from "../reboot.ts";
import { signSession } from "../session.ts";

const config = loadConfig({
  PVE_URL: "https://pve.test:8006",
  PVE_TOKEN_ID: "root@pam!test",
  PVE_TOKEN_SECRET: "secret",
  APP_PASSWORD: "correct horse",
  SESSION_SECRET: "0123456789abcdef".repeat(3),
  PROTECTED_VMIDS: "103",
});
const calls: string[] = [];
const pve: Pve = {
  request: async (method, path) => {
    calls.push(`${method} ${path}`);
    if (path === "cluster/ha/rules/r1") return { status: 200, data: { resources: "vm:103" } };
    if (path === "cluster/ha/resources") return { status: 200, data: [{ sid: "vm:103", group: "g1" }] };
    return { status: 200, data: "UPID:x" };
  },
  websocket: () => {
    throw new Error("not used");
  },
  localNode: async () => "proxmox",
  close: async () => {},
};
const app = createApp({
  config,
  hosts: createHostRegistry(
    config.hosts.map((h) =>
      makeHost(h, {
        pve,
        rebootRequired: { read: async () => ({ ...unavailable(1), available: true, required: false, source: "api" }), invalidate: () => {} },
      }),
    ),
  ),
  vnc: async () => ({ id: "0".repeat(32), password: "pw" }),
  distDir: "/nonexistent",
});
const cookie = `pp_session=${signSession(config.sessionKey)}`;
/** As the Node server hands it over: the raw request target, not a parsed URL. */
const send = (method: string, path: string) =>
  app.request(
    path,
    { method, headers: { cookie, "x-requested-with": "pocketpve" } },
    { incoming: { url: path, headers: {}, socket: {} } as unknown as IncomingMessage },
  );

const word = fc.stringMatching(/^[a-z0-9]{1,8}$/);
const pathPart = fc.constantFrom("version", "cluster/resources", "nodes/proxmox/status", "nodes/proxmox/vzdump", "nodes/proxmox/lxc/104/status/start");

describe("PVE passthrough HA groups", () => {
  it("asks Proxmox who is in a group and never forwards a change to one that holds a protected guest", async () => {
    calls.length = 0;
    for (const method of ["PUT", "DELETE"]) expect((await send(method, "/api/pve/cluster/ha/groups/g1")).status).toBe(403);
    expect(calls.filter((c) => !c.startsWith("GET"))).toEqual([]);
    expect((await send("DELETE", "/api/pve/cluster/ha/groups/g2")).status).toBe(200);
  });
});

describe("PVE passthrough HA rules", () => {
  it("never forwards a change to a rule that holds a protected guest, even one that names no guest", async () => {
    calls.length = 0;
    for (const method of ["PUT", "DELETE"]) expect((await send(method, "/api/pve/cluster/ha/rules/r1")).status).toBe(403);
    expect(calls.filter((c) => !c.startsWith("GET"))).toEqual([]);
  });
});

describe("PVE passthrough (property)", () => {
  // pvepath.ts: the guest agent is an allowlist of reports, "so that a command not named here ... is refused".
  it("never forwards an unlisted guest agent command, by GET or POST, however the path is spelled", async () => {
    const reports = /^(ping|info|network-get-interfaces|get-(fsinfo|host-name|memory-block-info|memory-blocks|osinfo|time|timezone|users|vcpus))$/;
    const command = fc.oneof(fc.constantFrom("exec", "file-read", "file-write", "get-anything"), fc.stringMatching(/^[a-z-]{1,20}$/)).filter((c) => !reports.test(c));
    // Some letters upper case, some percent-encoded.
    const spell = (s: string) =>
      fc
        .array(fc.constantFrom("plain", "upper", "encoded"), { minLength: s.length, maxLength: s.length })
        .map((how) => [...s].map((ch, i) => (how[i] === "upper" ? ch.toUpperCase() : how[i] === "encoded" ? `%${ch.charCodeAt(0).toString(16).padStart(2, "0")}` : ch)).join(""));
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("GET", "POST"),
        fc.constantFrom("103", "104"),
        command.chain((c) => fc.tuple(spell("agent"), spell(c), fc.constant(c))),
        fc.boolean(),
        async (method, id, [agent, spelled, plain], asParameter) => {
          calls.length = 0;
          // A GET has no command parameter: `GET .../agent` is the index.
          const path = asParameter && method === "POST" ? `${agent}?command=${plain}` : `${agent}/${spelled}`;
          const r = await send(method, `/api/pve/nodes/proxmox/qemu/${id}/${path}`);
          expect(r.status).toBe(403);
          expect(calls).toEqual([]);
        },
      ),
    );
  });

  // routes/pve.ts: 'No ";": PVE splits parameters on it as well as on "&", which URLSearchParams
  // (and so the guard below) does not.'
  it("never forwards a request whose query string holds a raw ';', whatever the method or position", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("GET", "POST", "PUT", "DELETE"),
        pathPart,
        fc.array(fc.tuple(word, word), { maxLength: 4 }),
        fc.nat(),
        fc.tuple(word, word),
        async (method, path, pairs, at, [k, v]) => {
          const parts = pairs.map(([a, b]) => `${a}=${b}`);
          const i = at % (parts.length + 1);
          // Glue a hidden parameter onto a neighbour with ";" (or start the query with it).
          parts.splice(i, 0, `${i === 0 ? "" : "x=1"};${k}=${v}`);
          calls.length = 0;
          const r = await send(method, `/api/pve/${path}?${parts.join("&")}`);
          expect(r.status).toBe(400);
          expect(calls).toEqual([]);
        },
      ),
    );
  });

  // routes/pve.ts: "Work from the raw request target: a parsed URL would already have collapsed `..`."
  it("never forwards a path with a dot segment, so `..` cannot re-root the request", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("GET", "POST", "DELETE"),
        fc.array(word, { minLength: 1, maxLength: 3 }),
        fc.constantFrom("..", ".", "%2e%2e", "%2E%2E", ".%2e", "%2e"),
        fc.array(word, { minLength: 1, maxLength: 3 }),
        async (method, before, dots, after) => {
          calls.length = 0;
          const r = await send(method, `/api/pve/${[...before, dots, ...after].join("/")}`);
          expect(r.status).toBe(400);
          expect(calls).toEqual([]);
        },
      ),
    );
  });
});
