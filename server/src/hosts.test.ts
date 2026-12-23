import type { IncomingMessage } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createApp } from "./app.ts";
import { loadConfig } from "./config.ts";
import { createHostRegistry, makeHost } from "./hosts.ts";
import type { Pve } from "./pve.ts";
import { unavailable } from "./reboot.ts";
import { signSession } from "./session.ts";

const dir = mkdtempSync(join(tmpdir(), "pocketpve-hosts-"));
afterAll(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }));

const SECRET_A = "aaaaaaaa-1111-2222-3333-444444444444";
const SECRET_B = "bbbbbbbb-1111-2222-3333-444444444444";
const PEM = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n";
writeFileSync(join(dir, "ca.pem"), PEM);

const login = { APP_PASSWORD: "correct horse", SESSION_SECRET: "0123456789abcdef".repeat(3) };
const goodHosts = [
  {
    id: "home",
    name: "Home lab",
    url: "https://pve-a.test:8006",
    tokenId: "root@pam!a",
    tokenSecret: SECRET_A,
    caFile: "ca.pem",
    sshTarget: "root@pve-a",
    sshPort: 2222,
    protectedVmids: [101, "102"],
  },
  { id: "office", url: "https://pve-b.test:8006", tokenId: "root@pam!b", tokenSecret: SECRET_B, fingerprint: "ab".repeat(32) },
];

let n = 0;
/** Writes `content` (JSON unless it is a string) to a fresh hosts file and returns its path. */
function hostsFile(content: unknown): string {
  const path = join(dir, `hosts-${n++}.json`);
  writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content));
  return path;
}

const errorOf = (env: Record<string, string>): string => {
  try {
    loadConfig({ ...login, ...env });
  } catch (e) {
    return (e as Error).message;
  }
  throw new Error("loadConfig did not fail");
};

describe("HOSTS_FILE", () => {
  it("reads every host, in order", () => {
    const c = loadConfig({ ...login, HOSTS_FILE: hostsFile(goodHosts) });
    expect(c.hosts.map((h) => [h.id, h.name, h.pveUrl.origin, h.tokenId, h.protectedVmids, h.sshTarget, h.sshPort])).toEqual([
      ["home", "Home lab", "https://pve-a.test:8006", "root@pam!a", [101, 102], "root@pve-a", 2222],
      // No name: the host name of the URL.
      ["office", "pve-b.test", "https://pve-b.test:8006", "root@pam!b", [], null, null],
    ]);
    // caFile is relative to the hosts file; the fingerprint is normalised.
    expect(c.hosts[0]!.ca).toBe(PEM);
    expect(c.hosts[1]!.fingerprint).toBe("AB".repeat(32));
    expect(c.hosts[1]!.tokenSecret).toBe(SECRET_B);
  });

  it("refuses per-host environment variables next to it", () => {
    const msg = errorOf({ HOSTS_FILE: hostsFile(goodHosts), PVE_URL: "https://x.test:8006", PROTECTED_VMIDS: "100" });
    expect(msg).toMatch(/HOSTS_FILE is set, so PVE_URL, PROTECTED_VMIDS must be empty/);
  });

  it("reports a broken file without quoting it", () => {
    const text = `[{"id":"a","tokenSecret":"${SECRET_A}",}]`;
    const msg = errorOf({ HOSTS_FILE: hostsFile(text) });
    expect(msg).toMatch(/is not valid JSON/);
    expect(msg).not.toContain(SECRET_A.slice(0, 8));
    expect(errorOf({ HOSTS_FILE: join(dir, "missing.json") })).toMatch(/cannot be read/);
    for (const bad of [[], {}, "null", [1]]) expect(errorOf({ HOSTS_FILE: hostsFile(bad) })).toMatch(/JSON array of 1 to 32 hosts|must be an object/);
  });

  it("lists every problem, names the host, and never prints a secret", () => {
    const msg = errorOf({
      HOSTS_FILE: hostsFile([
        { ...goodHosts[0], url: "http://pve-a.test", protectedVmid: [100], protectedVmids: ["10x"], sshTarget: "-oProxyCommand=x" },
        { ...goodHosts[1], id: "home", tokenId: "nope", fingerprint: "12" },
        { id: "Bad Id!", tokenSecret: SECRET_B },
        { id: "c", url: "https://c.test", tokenId: "u@pve!t", tokenSecret: 5, insecure: "yes", sshPort: 0 },
      ]),
    });
    for (const expected of [
      'host "home": url must be an https:// URL',
      'host "home": unknown key "protectedVmid"',
      'host "home": protectedVmids contains "10x"',
      'host "home": sshTarget must look like user@host',
      'host "home" is listed twice',
      'host "home": tokenId must look like user@realm!tokenname',
      'host "home": fingerprint must be a SHA-256',
      "entry 3: id must be",
      "entry 3: url is required",
      'host "c": tokenSecret must be a string',
      'host "c": insecure must be true or false',
      'host "c": sshPort must be a number',
    ])
      expect(msg).toContain(expected);
    expect(msg).not.toContain(SECRET_A);
    expect(msg).not.toContain(SECRET_B);
  });

  it("makes the environment host `default` when there is no file", () => {
    const c = loadConfig({ ...login, PVE_URL: "https://pve.test:8006", PVE_TOKEN_ID: "root@pam!t", PVE_TOKEN_SECRET: "s", PROTECTED_VMIDS: "7" });
    expect(c.hosts.map((h) => [h.id, h.name, h.protectedVmids])).toEqual([["default", "pve.test", [7]]]);
  });
});

describe("host registry", () => {
  const { hosts } = loadConfig({ ...login, HOSTS_FILE: hostsFile(goodHosts) });
  const pve = {} as Pve;
  const registry = createHostRegistry(hosts.map((h) => makeHost(h, { pve })));
  it("picks the named host, the first when none is named, and nothing for an unknown id", () => {
    expect([registry.pick("office")?.id, registry.pick(undefined)?.id, registry.pick("")?.id, registry.pick(null)?.id]).toEqual([
      "office",
      "home",
      "home",
      "home",
    ]);
    expect(registry.pick("nope")).toBeNull();
    expect(registry.pick("HOME")).toBeNull();
  });
});

/** Two hosts, each with its own fake PVE that records calls and answers with its id. */
function setup({ localNode = async (id) => `node-${id}` }: { localNode?: (id: string) => Promise<string | null> } = {}) {
  const config = loadConfig({ ...login, HOSTS_FILE: hostsFile(goodHosts) });
  const calls: string[] = [];
  const registry = createHostRegistry(
    config.hosts.map((h) => {
      const pve: Pve = {
        request: async (method, path) => {
          calls.push(`${h.id} ${method} ${path}`);
          return { status: 200, data: path === "cluster/resources" ? [{ host: h.id }] : `UPID:${h.id}` };
        },
        websocket: () => {
          throw new Error("not used");
        },
        localNode: () => localNode(h.id),
        close: async () => {},
      };
      return makeHost(h, {
        pve,
        sensors: async () => ({ available: true, readings: [{ chip: h.id, label: "t", temp: 1 }] }),
        rebootRequired: { read: async () => ({ ...unavailable(1), runningKernel: h.id }), invalidate: () => {} },
      });
    }),
  );
  const app = createApp({ config, hosts: registry, vnc: async (host) => ({ id: "0".repeat(32), password: host.id }), distDir: "/nonexistent" });
  const cookie = `pp_session=${signSession(config.sessionKey)}`;
  const send = (method: string, path: string, host?: string, body?: unknown) =>
    app.request(
      path,
      {
        method,
        headers: {
          cookie,
          "x-requested-with": "pocketpve",
          ...(host === undefined ? {} : { "x-pocketpve-host": host }),
          ...(body ? { "content-type": "application/json" } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
      { incoming: { url: path, headers: {}, socket: {} } as unknown as IncomingMessage },
    );
  return { calls, send };
}

describe("per-host requests", () => {
  it("sends each request to the host in X-PocketPVE-Host, the first by default, and refuses unknown ids", async () => {
    const { calls, send } = setup();
    expect(await (await send("GET", "/api/pve/version")).json()).toBe("UPID:home");
    expect(await (await send("GET", "/api/pve/version", "office")).json()).toBe("UPID:office");
    const unknown = await send("GET", "/api/pve/version", "nope");
    expect(unknown.status).toBe(400);
    expect(await unknown.json()).toEqual({ message: "Unknown Proxmox host (X-PocketPVE-Host)" });
    expect((await send("GET", "/api/host/sensors", "nope")).status).toBe(400);
    expect(calls).toEqual(["home GET version", "office GET version"]);
  });

  it("keeps the cluster/resources cache apart per host", async () => {
    const { calls, send } = setup();
    expect(await (await send("GET", "/api/pve/cluster/resources", "home")).json()).toEqual([{ host: "home" }]);
    expect(await (await send("GET", "/api/pve/cluster/resources", "office")).json()).toEqual([{ host: "office" }]);
    expect(await (await send("GET", "/api/pve/cluster/resources", "home")).json()).toEqual([{ host: "home" }]);
    expect(calls).toEqual(["home GET cluster/resources", "office GET cluster/resources"]);
  });

  it("applies each host's protected guests to that host only", async () => {
    const { calls, send } = setup();
    // 101 is protected on "home" only.
    const refused = await send("POST", "/api/pve/nodes/n/qemu/101/status/stop", "home");
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ message: expect.stringMatching(/protected/) });
    expect((await send("POST", "/api/pve/nodes/n/qemu/101/status/stop")).status).toBe(403);
    expect((await send("POST", "/api/pve/nodes/n/qemu/101/status/stop", "office")).status).toBe(200);
    expect((await send("DELETE", "/api/pve/nodes/n/lxc/102", "home")).status).toBe(403);
    expect((await send("DELETE", "/api/pve/nodes/n/lxc/102", "office")).status).toBe(200);
    expect(calls).toEqual(["office POST nodes/n/qemu/101/status/stop", "office DELETE nodes/n/lxc/102"]);
  });

  it("reads sensors, reboot-required and opens VNC on the selected host", async () => {
    const { send } = setup();
    expect(await (await send("GET", "/api/host/reboot-required", "office")).json()).toMatchObject({ runningKernel: "office" });
    expect(await (await send("GET", "/api/host/reboot-required")).json()).toMatchObject({ runningKernel: "home" });
    expect((await send("GET", "/api/host/reboot-required", "nope")).status).toBe(400);
    expect(await (await send("GET", "/api/host/sensors", "office")).json()).toMatchObject({ readings: [{ chip: "office" }] });
    expect(await (await send("POST", "/api/console/vnc", "office", { node: "n", vmid: 106 })).json()).toMatchObject({ password: "office" });
  });

  it("waits only once for the node name of a host that is down, and has it once the host is back", async () => {
    vi.useFakeTimers();
    try {
      let answer: (name: string) => void = () => {};
      let lookups = 0;
      const office = new Promise<string>((resolve) => (answer = resolve));
      const { send } = setup({ localNode: (id) => (id === "home" ? Promise.resolve("node-home") : (lookups++, office)) });
      const nodesAfter = async (ms: number) => {
        let nodes: (string | null)[] | undefined;
        void Promise.resolve(send("GET", "/api/auth/me"))
          .then((r) => r.json() as Promise<{ hosts: { node: string | null }[] }>)
          .then((me) => (nodes = me.hosts.map((h) => h.node)));
        await vi.advanceTimersByTimeAsync(ms);
        return nodes;
      };
      expect(await nodesAfter(2900)).toBeUndefined();
      await vi.advanceTimersByTimeAsync(100);
      expect(await nodesAfter(500)).toEqual(["node-home", null]);
      expect(await nodesAfter(500)).toEqual(["node-home", null]);
      expect(lookups).toBe(1); // still the first one, not one more per call
      answer("node-office");
      expect(await nodesAfter(0)).toEqual(["node-home", "node-office"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("lists the hosts in /api/auth/me, whatever host the request names", async () => {
    const { send } = setup();
    const me = await (await send("GET", "/api/auth/me", "stale-id")).json();
    expect(me).toEqual({
      authenticated: true,
      pve: { url: "https://pve-a.test:8006", tokenId: "root@pam!a" },
      node: "node-home",
      protectedVmids: [101, 102],
      readOnly: false,
      locked: false,
      lock: { minutes: null, locked: false, unlockedUntil: null },
      session: { method: "password" },
      features: { sensors: true, nodeShell: "pve", upgrade: false, ctUpdates: true, wol: false },
      hosts: [
        {
          id: "home",
          name: "Home lab",
          pve: { url: "https://pve-a.test:8006", tokenId: "root@pam!a" },
          node: "node-home",
          protectedVmids: [101, 102],
          features: { sensors: true, nodeShell: "pve", upgrade: false, ctUpdates: true, wol: false },
        },
        {
          id: "office",
          name: "pve-b.test",
          pve: { url: "https://pve-b.test:8006", tokenId: "root@pam!b" },
          node: "node-office",
          protectedVmids: [],
          features: { sensors: false, nodeShell: "pve", upgrade: false, ctUpdates: false, wol: false },
        },
      ],
    });
    expect(JSON.stringify(me)).not.toContain(SECRET_A);
  });
});
