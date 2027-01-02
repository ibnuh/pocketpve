import type { IncomingMessage } from "node:http";
import { describe, expect, it } from "vitest";
import { createApp } from "./app.ts";
import { MAX_CHANGES_BYTES, changesHeaders } from "./routes/pve.ts";
import { loadConfig } from "./config.ts";
import { clientIp, forwardedHost, hostAllowed, isHttps, isTrustedProxy, requestHost } from "./http.ts";
import { createHostRegistry, makeHost } from "./hosts.ts";
import { PveError, pveErrorFrom, type Pve, type PveResult } from "./pve.ts";
import { parseTermTarget, sameOrigin } from "./console.ts";
import { unavailable } from "./reboot.ts";
import { signSession } from "./session.ts";
import { pveStub, TEST_ENV } from "./test-support.ts";

const env = {
  ...TEST_ENV,
  PROTECTED_VMIDS: "103",
};

function setup(extra: Record<string, string> = {}, respond: () => unknown = () => "UPID:x", extras: Partial<PveResult> = {}) {
  const config = loadConfig({ ...env, ...extra });
  const calls: string[] = [];
  const pve: Pve = {
    request: async (method, path, options) => {
      calls.push(`${method} ${path}${options?.form ? ` [${options.form}]` : ""}`);
      return { status: 200, data: respond(), ...extras };
    },
    ...pveStub("proxmox"),
  };
  const app = createApp({
    config,
    hosts: createHostRegistry(
      config.hosts.map((h) =>
        makeHost(h, {
          pve,
          rebootRequired: { read: async () => ({ ...unavailable(1), available: true, required: true, source: "api" }), invalidate: () => {} },
        }),
      ),
    ),
    vnc: async () => ({ id: "0".repeat(32), password: "pw" }),
    distDir: "/nonexistent",
  });
  const cookie = `pp_session=${signSession(config.sessionKey)}`;
  const send = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
    app.request(
      path,
      {
        method,
        headers: { cookie, "x-requested-with": "pocketpve", ...(body ? { "content-type": "application/json" } : {}), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
      // The passthrough reads the raw request target, as the Node server provides it.
      { incoming: { url: path, headers: {}, socket: {} } as unknown as IncomingMessage },
    );
  return { app, calls, send, cookie };
}

describe("a protected guest's disk attached to another guest", () => {
  it("is not moved, copied or deleted", async () => {
    const { send, calls } = setup({ PROTECTED_VMIDS: "103" }, () => ({ scsi1: "local-lvm:vm-103-disk-0", unused0: "local-lvm:vm-103-disk-1" }));
    const guest = "/api/pve/nodes/proxmox/qemu/105";
    expect((await send("POST", `${guest}/move_disk`, { disk: "scsi1", storage: "sata", delete: 1 })).status).toBe(403);
    expect((await send("PUT", `${guest}/config`, { delete: "unused0" })).status).toBe(403);
    expect(calls.filter((c) => !c.startsWith("GET"))).toEqual([]);
    // Keeping the old copy still hands the content to another guest.
    expect((await send("POST", `${guest}/move_disk`, { disk: "scsi1", storage: "sata" })).status).toBe(403);
    expect((await send("POST", `${guest}/move_disk`, { disk: "unused0", "target-vmid": 106 })).status).toBe(403);
    expect(calls.filter((c) => !c.startsWith("GET"))).toEqual([]);
  });
});

describe("a body that arrives after the session ended", () => {
  /** Sends a request without its body; the answer comes after `finish`. */
  const hold = (app: ReturnType<typeof setup>["app"], method: string, path: string, cookie: string, body: unknown) => {
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    const bytes = new TextEncoder().encode(JSON.stringify(body));
    const init = {
      method,
      headers: { cookie, "x-requested-with": "pocketpve", "content-type": "application/json", "content-length": String(bytes.length) },
      body: new ReadableStream<Uint8Array>({ start: (controller) => void (stream = controller) }),
      duplex: "half",
    } as RequestInit;
    const answer = Promise.resolve(app.request(path, init, { incoming: { url: path, headers: {}, socket: {} } as unknown as IncomingMessage }));
    return { answer, finish: () => (stream.enqueue(bytes), stream.close()) };
  };
  const cookieOf = (res: Response) => res.headers.getSetCookie()[0]!.split(";")[0]!;

  it("changes nothing, on any route", async () => {
    for (const [end, status] of [["/api/auth/logout", 401], ["/api/lock/lock", 423], ["/api/security/sign-out-others", 401]] as const) {
      const { app, calls, send } = setup();
      // Just verified, as making a token asks; one session for the owner, one whose cookie was copied.
      const signIn = async () => cookieOf(await send("POST", "/api/auth/login", { password: "correct horse" }, { cookie: "" }));
      const owner = await signIn();
      const copied = cookieOf(await send("POST", "/api/lock/settings", { minutes: 5 }, { cookie: await signIn() }));
      const made = (await (await send("POST", "/api/agents", { name: "bot", scope: "read" }, { cookie: owner })).json()) as { token: { id: string } };
      const requests = [
        ["POST", "/api/agents", { name: "mine", scope: "admin" }],
        ["PUT", `/api/agents/${made.token.id}`, { name: "bot", scope: "admin" }],
        ["POST", `/api/agents/${made.token.id}/revoke`, {}],
        ["DELETE", `/api/agents/${made.token.id}`, {}],
        ["POST", "/api/approvals/none/approve", {}],
        ["POST", "/api/approvals/none/deny", {}],
        ["POST", "/api/pve/nodes/proxmox/qemu/104/status/stop", {}],
        ["POST", "/api/console/vnc", { node: "proxmox", vmid: 104 }],
      ] as const;
      const held = requests.map(([method, path, body]) => ({ path, ...hold(app, method, path, copied, body) }));
      await new Promise((r) => setTimeout(r, 20));
      const by = end === "/api/security/sign-out-others" ? owner : copied;
      expect((await send("POST", end, { password: "correct horse" }, { cookie: by })).status).toBe(200);
      for (const h of held) h.finish();
      for (const h of held) expect([end, h.path, (await h.answer).status]).toEqual([end, h.path, status]);
      expect(calls.filter((c) => !c.startsWith("GET"))).toEqual([]);
      const { tokens } = (await (await send("GET", "/api/agents", undefined, { cookie: owner })).json()) as { tokens: unknown[] };
      expect(tokens).toEqual([expect.objectContaining({ name: "bot", scope: "read", revokedAt: null })]);
    }
  });
});

describe("config", () => {
  it("lists every problem at once", () => {
    expect(() => loadConfig({ PVE_URL: "http://x", SESSION_SECRET: "short", PORT: "0" })).toThrow(
      /PVE_URL must be an https.*PVE_TOKEN_ID is required.*SESSION_SECRET must be at least 32.*PORT/s,
    );
  });
  it("refuses a weak APP_PASSWORD or SESSION_SECRET", () => {
    expect(() => loadConfig({ ...env, APP_PASSWORD: "elevenchars" })).toThrow(/APP_PASSWORD must be at least 12/);
    expect(() => loadConfig({ ...env, SESSION_SECRET: "k".repeat(40) })).toThrow(/SESSION_SECRET must be at least 32 random/);
    expect(() => loadConfig({ ...env, SESSION_SECRET: "0123456789abcdef".repeat(2).slice(0, 31) })).toThrow(/SESSION_SECRET/);
    const same = "0123456789abcdef".repeat(2);
    expect(() => loadConfig({ ...env, APP_PASSWORD: same, SESSION_SECRET: same })).toThrow(/must not be the same/);
    expect(loadConfig({ ...env, APP_PASSWORD: "twelve-chars" }).appPassword).toBe("twelve-chars");
  });
  it("never puts secret values in its error messages", () => {
    try {
      loadConfig({ ...env, APP_PASSWORD: "hunter2", SESSION_SECRET: "tooshort-secret" });
    } catch (e) {
      expect((e as Error).message).not.toMatch(/hunter2|tooshort-secret|secret"/);
    }
  });
  it("binds sessions to the password: changing it logs everyone out", () => {
    const a = loadConfig(env);
    const b = loadConfig({ ...env, APP_PASSWORD: "another password" });
    expect(a.sessionKey).not.toBe(b.sessionKey);
    expect(a.sessionKey).not.toContain(env.SESSION_SECRET);
    expect(loadConfig(env).sessionKey).toBe(a.sessionKey);
  });
  it("applies defaults", () => {
    const c = loadConfig(env);
    const h = c.hosts[0]!;
    expect([c.port, c.host, c.readOnly, h.insecure, h.sshTarget, h.protectedVmids]).toEqual([8600, "127.0.0.1", false, false, null, [103]]);
    expect([c.hosts.length, h.id, h.name, h.pveUrl.origin]).toEqual([1, "default", "pve.test", "https://pve.test:8006"]);
    expect([h.sshPort, c.allowedHosts, c.staticDir, c.allowAccessWrites]).toEqual([null, [], null, false]);
    expect(loadConfig({ ...env, ALLOW_ACCESS_WRITES: "1" }).allowAccessWrites).toBe(true);
  });
  it("takes SSH_TARGET only as a plain user@host, with an optional SSH_PORT", () => {
    for (const bad of ["-oProxyCommand=x", "root@-host", "root@pro xmox", "root @proxmox", "proxmox", "root@", "root@host;id", "root@host -p 1", "a@b@c", "root@host/x"])
      expect(() => loadConfig({ ...env, SSH_TARGET: bad }), bad).toThrow(/SSH_TARGET/);
    const c = loadConfig({ ...env, SSH_TARGET: "root@pve-1.example.net", SSH_PORT: "2222" }).hosts[0]!;
    expect([c.sshTarget, c.sshPort]).toEqual(["root@pve-1.example.net", 2222]);
    for (const bad of ["0", "70000", "22 -oX", "-1", "2e3"]) expect(() => loadConfig({ ...env, SSH_PORT: bad }), bad).toThrow(/SSH_PORT/);
  });
  it("parses APP_ALLOWED_HOSTS and STATIC_DIR", () => {
    const c = loadConfig({ ...env, APP_ALLOWED_HOSTS: " PVE.tail.ts.net, 127.0.0.1:8600 ,[::1]:8600,", STATIC_DIR: "/srv/app" });
    expect([c.allowedHosts, c.staticDir]).toEqual([["pve.tail.ts.net", "127.0.0.1:8600", "[::1]:8600"], "/srv/app"]);
    expect(() => loadConfig({ ...env, APP_ALLOWED_HOSTS: "https://pve.example" })).toThrow(/APP_ALLOWED_HOSTS/);
  });
});

describe("app guards", () => {
  it("answers 401 without a session and 403 without the CSRF header", async () => {
    const { app, calls, send } = setup();
    expect((await app.request("/api/pve/version")).status).toBe(401);
    expect((await app.request("/api/host/sensors")).status).toBe(401);
    expect((await send("POST", "/api/pve/nodes/proxmox/qemu/100/status/start", undefined, { "x-requested-with": "" })).status).toBe(403);
    expect((await app.request("/api/auth/login", { method: "POST", body: "{}" })).status).toBe(403);
    expect((await app.request("/api/health")).status).toBe(200);
    expect(await (await app.request("/api/auth/me")).json()).toEqual({ authenticated: false, login: { password: true, oidc: null } });
    expect(calls).toEqual([]);
  });

  it("says without a session which named requests arrived", async () => {
    const { app } = setup();
    const id = "0123456789abcdef";
    const ask = async (list: string) => (await app.request(`/api/health?requests=${list}`)).json();
    expect(await (await app.request("/api/health")).json()).toEqual({ ok: true });
    expect(await ask(id)).toEqual({ ok: true, received: [] });
    const refused = await app.request("/api/pve/version", { headers: { "X-PocketPVE-Request": id } });
    expect([refused.status, refused.headers.get("X-PocketPVE-Request")]).toEqual([401, "1"]);
    expect(await ask(`${id},x`)).toEqual({ ok: true, received: [id] });
  });

  it("never forwards a write to a protected guest", async () => {
    const { calls, send } = setup();
    for (const [method, path] of [
      ["POST", "nodes/proxmox/qemu/103/status/stop"],
      ["POST", "nodes/proxmox/qemu/103/status/shutdown"],
      ["POST", "nodes/proxmox/qemu/103/status/reboot"],
      ["POST", "nodes/proxmox/qemu/%3103/status/stop"],
      ["POST", "nodes/proxmox/qemu/0103/status/stop"],
      ["DELETE", "nodes/proxmox/qemu/103"],
      ["PUT", "nodes/proxmox/qemu/103/config"],
      ["POST", "nodes/proxmox/lxc/103/status/stop"],
      ["POST", "nodes/proxmox/stopall"],
    ] as const) {
      const res = await send(method, `/api/pve/${path}`, method === "PUT" ? { memory: 1 } : undefined);
      expect([path, res.status]).toEqual([path, 403]);
      expect(((await res.json()) as { message: string }).message).toMatch(/protected/);
    }
    expect(calls).toEqual([]);
  });

  it("never forwards a migration of a protected guest, VM or container, but lets the precheck through", async () => {
    const { calls, send } = setup();
    for (const [path, body] of [
      ["nodes/proxmox/qemu/103/migrate", { target: "pve2", online: true, "with-local-disks": true, targetstorage: "local-lvm" }],
      ["nodes/proxmox/lxc/103/migrate", { target: "pve2", restart: true, timeout: 180 }],
      ["nodes/proxmox/lxc/103/migrate?target=pve2&restart=1", undefined],
    ] as const) {
      const res = await send("POST", `/api/pve/${path}`, body);
      expect([path, res.status]).toEqual([path, 403]);
      expect(((await res.json()) as { message: string }).message).toMatch(/protected/);
    }
    expect(calls).toEqual([]);
    expect((await send("GET", "/api/pve/nodes/proxmox/qemu/103/migrate")).status).toBe(200);
    expect(calls).toHaveLength(1);
  });

  it("refuses the same write when vms arrives in the query string", async () => {
    const { calls, send } = setup();
    expect((await send("POST", "/api/pve/nodes/proxmox/stopall?vms=103")).status).toBe(403);
    // Sent twice (body and query): PVE would use the query string's value, so it is refused outright.
    expect((await send("POST", "/api/pve/nodes/proxmox/stopall?vms=103", { vms: "100" })).status).toBe(400);
    expect(calls).toEqual([]);
  });

  it("refuses a parameter sent twice or with a NUL, whatever the guard would say", async () => {
    const { calls, send } = setup();
    for (const [path, body] of [
      // PVE lets the query string win: the body's protected=1 would be what the guard saw.
      ["nodes/proxmox/storage/local/content/local:backup/vzdump-qemu-103-2026_01_01-00_00_00.vma.zst?protected=0", { protected: 1 }],
      ["nodes/proxmox/storage/local/content/local:backup/vzdump-qemu-103-2026_01_01-00_00_00.vma.zst?protected=1&protected=0", undefined],
      ["nodes/proxmox/vzdump?remove=0&remove=1", { vmid: "103", mode: "snapshot" }],
      ["nodes/proxmox/qemu/100/config?description=a%00b", undefined],
      ["nodes/proxmox/qemu/100/config?v%6Did=1&vmid=2", undefined],
    ] as const) {
      const res = await send(path.includes("content/") ? "PUT" : "POST", `/api/pve/${path}`, body);
      expect([path, res.status]).toEqual([path, 400]);
    }
    expect(calls).toEqual([]);
  });

  it("sends PVE the parameters the guards saw, whatever follows a second '='", async () => {
    const { calls, send } = setup();
    // PVE would read `vm-103-disk-0` and drop `=z`; the guards see the whole value.
    expect((await send("PUT", "/api/pve/nodes/proxmox/qemu/100/config?scsi1=local-lvm:vm-103-disk-0=z")).status).toBe(200);
    expect((await send("POST", "/api/pve/nodes/proxmox/qemu/100/status/start?a=b+c&timeout")).status).toBe(200);
    expect((await send("GET", "/api/pve/nodes/proxmox/tasks?limit=5=6")).status).toBe(200);
    expect(calls.map((c) => c.slice(c.indexOf("?")).split(" ")[0])).toEqual(["?scsi1=local-lvm%3Avm-103-disk-0%3Dz", "?a=b+c&timeout=", "?limit=5%3D6"]);
  });

  it("knows cdrom as another name for ide2", async () => {
    const { calls, send } = setup();
    for (const [method, path, body] of [
      ["PUT", "nodes/proxmox/qemu/100/config", { cdrom: "local-lvm:vm-103-disk-0,media=disk" }],
      ["POST", "nodes/proxmox/qemu/100/config", { cdrom: "local-lvm:0,import-from=local-lvm:vm-103-disk-0,media=disk" }],
      ["POST", "nodes/proxmox/qemu", { vmid: 200, cdrom: "local-lvm:vm-103-disk-0" }],
    ] as const)
      expect([path, (await send(method, `/api/pve/${path}`, body)).status]).toEqual([path, 403]);
    expect(calls).toEqual([]);
    expect((await send("PUT", "/api/pve/nodes/proxmox/qemu/100/config", { cdrom: "local:iso/debian.iso" })).status).toBe(200);
  });

  it("refuses the guest agent's commands and the QEMU monitor to a session, reads and writes alike", async () => {
    const message = "Guest agent commands are not available through PocketPVE";
    for (const extra of [{}, { READ_ONLY: "1" }, { PROTECTED_VMIDS: "", ALLOW_ACCESS_WRITES: "1" }] as Record<string, string>[]) {
      const { calls, send } = setup(extra);
      for (const id of [103, 104]) {
        const vm = `/api/pve/nodes/proxmox/qemu/${id}`;
        for (const path of [`${vm}/agent/file-read?file=%2Fetc%2Fshadow`, `${vm}/agent/exec-status?pid=1`, `${vm}/%61gent/File%2Dread?file=a`, `${vm}/monitor`]) {
          const res = await send("GET", path);
          expect([path, res.status, await res.json()]).toEqual([path, 403, { message }]);
        }
        for (const [path, body] of [
          [`${vm}/agent/exec`, { command: ["id"] }],
          [`${vm}/agent/set-user-password`, { username: "root", password: "x" }],
          [`${vm}/agent`, { command: "shutdown" }],
          [`${vm}/agent?command=fsfreeze-freeze`, undefined],
          [`${vm}/%41GENT?c%6Fmmand=%66strim`, undefined],
          [`${vm}/monitor`, { command: "info status" }],
        ] as const) {
          const res = await send("POST", path, body);
          expect([path, res.status, await res.json()]).toEqual([path, 403, { message }]);
        }
      }
      expect(calls).toEqual([]);
      expect((await send("GET", "/api/pve/nodes/proxmox/qemu/103/agent/network-get-interfaces")).status).toBe(200);
      expect((await send("GET", "/api/pve/nodes/proxmox/qemu/104/agent")).status).toBe(200);
      if (!("READ_ONLY" in extra)) expect((await send("POST", "/api/pve/nodes/proxmox/qemu/104/agent", { command: "ping" })).status).toBe(200);
    }
  });

  it("fuzz: no spelling of a protected or blocked write reaches PVE", async () => {
    const { calls, send } = setup();
    // Deterministic pseudo-random choices, so a failure can be replayed.
    let seed = 0x9e3779b9;
    const rand = (n: number) => ((seed = (Math.imul(seed ^ (seed >>> 15), 0x2c1b3c6d) + 0x6d2b79f5) >>> 0) % n);
    const pick = <T,>(xs: readonly T[]): T => xs[rand(xs.length)]!;
    const encodeSome = (seg: string) =>
      [...seg].map((ch) => (rand(3) === 0 ? `%${ch.charCodeAt(0).toString(16).padStart(2, "0")}` : rand(4) === 0 ? ch.toUpperCase() : ch)).join("");
    const vmids = ["103", "0103", "00103", "103.0", "103,104", "+103", "103%00"];
    const writes: [string, string][] = [
      ["POST", "nodes/proxmox/qemu/{id}/status/stop"],
      ["POST", "nodes/proxmox/lxc/{id}/status/shutdown"],
      ["PUT", "nodes/proxmox/qemu/{id}/config"],
      ["DELETE", "nodes/proxmox/qemu/{id}"],
      ["POST", "nodes/proxmox/qemu/{id}/snapshot/s1/rollback"],
      ["POST", "nodes/proxmox/qemu/{id}/agent/exec"],
      ["POST", "nodes/proxmox/qemu/{id}/firewall/rules"],
      ["DELETE", "nodes/proxmox/qemu/{id}/firewall/rules/0"],
      ["POST", "access/users"],
      ["PUT", "access/acl"],
      ["POST", "access/users/root@pam/token/x"],
      ["POST", "nodes/proxmox/execute"],
    ];
    const bodyKeys = ["vmid", "newid", "target-vmid", "vms"];
    for (let i = 0; i < 400; i++) {
      const [method, template] = pick(writes);
      const path = template
        .replace("{id}", pick(vmids))
        .split("/")
        .map((seg) => (rand(2) ? encodeSome(seg) : seg))
        .join("/");
      const extra = rand(2) ? { [pick(bodyKeys)]: pick(["103", "103,1", 103, [100, 103]]) } : undefined;
      const query = rand(3) === 0 ? `?${pick(bodyKeys)}=${pick(["103", "100%2C103", "0103"])}` : "";
      const res = await send(method, `/api/pve/${path}${query}`, extra);
      expect([method, path, query, res.status >= 400]).toEqual([method, path, query, true]);
    }
    expect(calls).toEqual([]);
  });

  it("refuses reads that make the node connect elsewhere in read-only mode only", async () => {
    const ro = setup({ READ_ONLY: "1" });
    for (const path of [
      "nodes/proxmox/query-url-metadata?url=http%3A%2F%2F10.0.0.1%2F",
      "nodes/proxmox/Query-Url-Metadata?url=x",
      "nodes/proxmox/query-oci-repo-tags?reference=docker.io%2Flibrary%2Falpine",
      "nodes/proxmox/scan/nfs?server=10.0.0.1",
      "nodes/proxmox/scan/pbs?server=10.0.0.1&username=a&password=b",
      "cluster/acme/meta?directory=http%3A%2F%2F10.0.0.1%2F",
    ]) {
      expect([path, (await ro.send("GET", `/api/pve/${path}`)).status]).toEqual([path, 403]);
    }
    expect(ro.calls).toEqual([]);
    expect((await ro.send("GET", "/api/pve/nodes/proxmox/scan/lvm")).status).toBe(200);
    const rw = setup();
    expect((await rw.send("GET", "/api/pve/nodes/proxmox/query-url-metadata?url=https%3A%2F%2Fexample.org%2Fa.iso")).status).toBe(200);
  });

  it("refuses reads that make the node connect elsewhere without the app's header: an <img> on the same site has the cookie", async () => {
    const { app, calls, cookie } = setup();
    for (const path of ["nodes/proxmox/query-url-metadata?url=http%3A%2F%2F10.0.0.1%2F", "nodes/proxmox/scan/nfs?server=10.0.0.1"])
      expect([path, (await app.request(`/api/pve/${path}`, { headers: { cookie } })).status]).toEqual([path, 403]);
    expect(calls).toEqual([]);
    expect((await app.request("/api/pve/version", { headers: { cookie } })).status).toBe(200);
  });

  it("refuses path tricks before they reach PVE", async () => {
    const { calls, send } = setup();
    for (const path of ["nodes/%2e%2e/qemu/103", "nodes/proxmox/qemu%2F103/status/stop", "nodes/proxmox//qemu/103", "nodes/a%20b"]) {
      expect([path, (await send("POST", `/api/pve/${path}`)).status]).toEqual([path, 400]);
    }
    expect(calls).toEqual([]);
  });

  it("read-only refuses all writes and consoles", async () => {
    const { calls, send } = setup({ READ_ONLY: "1" });
    expect((await send("POST", "/api/pve/nodes/proxmox/qemu/100/status/start")).status).toBe(403);
    expect((await send("PUT", "/api/pve/cluster/options", { keyboard: "de" })).status).toBe(403);
    expect((await send("DELETE", "/api/pve/nodes/proxmox/lxc/109")).status).toBe(403);
    expect((await send("POST", "/api/console/vnc", { node: "proxmox", vmid: 106 })).status).toBe(403);
    expect((await send("POST", "/api/pve/nodes/proxmox/apt/update")).status).toBe(403);
    expect((await send("GET", "/api/pve/version")).status).toBe(200);
    expect(calls).toEqual(["GET version"]);
  });

  it("guards node power with READ_ONLY only, not with PROTECTED_VMIDS", async () => {
    // Rebooting the host takes the protected guest down with it; that stays the owner's call.
    const open = setup();
    expect((await open.send("POST", "/api/pve/nodes/proxmox/status", { command: "reboot" })).status).toBe(200);
    expect(open.calls).toEqual(["POST nodes/proxmox/status [command=reboot]"]);

    const readOnly = setup({ READ_ONLY: "1" });
    for (const command of ["reboot", "shutdown"]) {
      const res = await readOnly.send("POST", "/api/pve/nodes/proxmox/status", { command });
      expect([res.status, await res.json()]).toEqual([403, { message: "PocketPVE is in read-only mode" }]);
    }
    expect((await readOnly.send("POST", "/api/pve/nodes/proxmox/status?command=reboot")).status).toBe(403);
    expect((await readOnly.send("GET", "/api/pve/nodes/proxmox/status")).status).toBe(200);
    expect(readOnly.calls).toEqual(["GET nodes/proxmox/status"]);
  });

  it("answers 421 for hosts outside APP_ALLOWED_HOSTS, before anything else", async () => {
    const { app, calls, send } = setup({ APP_ALLOWED_HOSTS: "pve.tail.ts.net,127.0.0.1:8600" });
    const status = async (path: string, headers: Record<string, string>) => (await send("GET", path, undefined, headers)).status;
    expect(await status("/api/pve/version", { host: "pve.tail.ts.net" })).toBe(200);
    expect(await status("/api/pve/version", { host: "PVE.tail.ts.net:443" })).toBe(200);
    expect(await status("/api/pve/version", { host: "127.0.0.1:8600", "x-forwarded-host": "pve.tail.ts.net" })).toBe(200);
    expect(calls.length).toBe(3);

    // A rebound name, a wrong port, a forged forwarded host, and no Host at all.
    expect(await status("/api/pve/version", { host: "evil.example" })).toBe(421);
    expect(await status("/api/pve/version", { host: "127.0.0.1:9999" })).toBe(421);
    expect(await status("/api/pve/version", { host: "evil.example", "x-forwarded-host": "pve.tail.ts.net" })).toBe(421);
    expect(await status("/api/pve/version", { host: "pve.tail.ts.net", "x-forwarded-host": "evil.example" })).toBe(421);
    expect((await app.request("/api/pve/version")).status).toBe(421);
    for (const path of ["/api/auth/me", "/", "/guests"]) expect([path, await status(path, { host: "evil.example" })]).toEqual([path, 421]);
    expect(await status("/api/health", { host: "evil.example" })).toBe(200);
    const login = await send("POST", "/api/auth/login", { password: "correct horse" }, { host: "evil.example" });
    expect([login.status, login.headers.get("set-cookie")]).toEqual([421, null]);
    expect(calls.length).toBe(3);

    // Unset: every host is served.
    expect((await setup().send("GET", "/api/pve/version", undefined, { host: "anything.example" })).status).toBe(200);
  });

  it("forwards allowed requests with form bodies, queries and encoded UPIDs", async () => {
    const { calls, send } = setup();
    expect(await (await send("POST", "/api/pve/nodes/proxmox/qemu/104/status/shutdown", { forceStop: true, timeout: 30, x: null })).json()).toBe("UPID:x");
    await send("POST", "/api/pve/nodes/proxmox/qemu/103/snapshot", { snapname: "s1" });
    await send("GET", "/api/pve/nodes/proxmox/tasks/UPID%3Aproxmox%3A00AB%3Aroot%40pam%21t%3A/log?start=0&limit=50");
    await send("DELETE", "/api/pve/nodes/proxmox/qemu/104/snapshot/s1?force=1");
    expect(calls).toEqual([
      "POST nodes/proxmox/qemu/104/status/shutdown [forceStop=1&timeout=30]",
      "POST nodes/proxmox/qemu/103/snapshot [snapname=s1]",
      "GET nodes/proxmox/tasks/UPID%3Aproxmox%3A00AB%3Aroot%40pam!t%3A/log?start=0&limit=50",
      "DELETE nodes/proxmox/qemu/104/snapshot/s1?force=1",
    ]);
  });

  it("tells a poll that nothing changed only after the checks, and after asking Proxmox", async () => {
    let cpu = 0.1;
    const { calls, send } = setup({}, () => [{ id: "qemu/104", type: "qemu", vmid: 104, cpu }]);
    const path = "/api/pve/cluster/resources";
    const first = await send("GET", path);
    const held = { "if-none-match": first.headers.get("etag")!, "a-im": "pocketpve-patch" };
    // A write drops what was read before it: the next answer is compared with a new read.
    await send("POST", "/api/pve/nodes/proxmox/qemu/104/status/start", {});
    const same = await send("GET", path, undefined, held);
    expect([same.status, await same.text(), same.headers.get("cache-control")]).toEqual([304, "", "no-store"]);
    cpu = 0.2;
    await send("POST", "/api/pve/nodes/proxmox/qemu/104/status/stop", {});
    const changed = await send("GET", path, undefined, held);
    expect([changed.status, await changed.json()]).toEqual([226, { "0": { cpu: 0.2 } }]);
    expect(changed.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(calls.filter((c) => c.startsWith("GET"))).toHaveLength(3);
    expect((await send("GET", path, undefined, { ...held, cookie: "" })).status).toBe(401);
    expect((await send("GET", path, undefined, { ...held, "x-pocketpve-host": "nope" })).status).toBe(400);
    expect(calls.filter((c) => c.startsWith("GET"))).toHaveLength(3);
  });

  it("caches cluster/resources briefly and sets security headers", async () => {
    const { calls, send } = setup({}, () => []);
    const [a] = await Promise.all([send("GET", "/api/pve/cluster/resources"), send("GET", "/api/pve/cluster/resources")]);
    await send("GET", "/api/pve/cluster/resources");
    expect(calls).toEqual(["GET cluster/resources"]);
    expect(a.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(a.headers.get("x-content-type-options")).toBe("nosniff");
    expect(a.headers.get("access-control-allow-origin")).toBeNull();
    expect(a.headers.get("permissions-policy")).toContain("camera=()");
    expect(a.headers.get("permissions-policy")).not.toMatch(/publickey|clipboard|fullscreen|wake-lock/);
    // Plain http: no HSTS (browsers ignore it there anyway).
    expect(a.headers.get("strict-transport-security")).toBeNull();
  });

  it("sends HSTS on responses that came over HTTPS, the SPA included", async () => {
    const { app } = setup();
    const incoming = { url: "/", headers: { "x-forwarded-proto": "https" }, socket: { remoteAddress: "127.0.0.1" } } as unknown as IncomingMessage;
    for (const path of ["/", "/api/health", "/api/auth/me"]) {
      const res = await app.request(path, {}, { incoming });
      expect([path, res.headers.get("strict-transport-security")]).toEqual([path, "max-age=31536000"]);
    }
    // A client that is not a trusted proxy cannot claim HTTPS.
    const spoofed = { url: "/", headers: { "x-forwarded-proto": "https" }, socket: { remoteAddress: "203.0.113.9" } } as unknown as IncomingMessage;
    expect((await app.request("/api/health", {}, { incoming: spoofed })).headers.get("strict-transport-security")).toBeNull();
  });

  it("builds the CSP's websocket origin only from a trusted proxy's X-Forwarded-Host", async () => {
    const { app } = setup();
    const from = (remoteAddress: string) =>
      ({ url: "/", headers: { host: "127.0.0.1:8600", "x-forwarded-host": "evil.example" }, socket: { remoteAddress } }) as unknown as IncomingMessage;
    const csp = async (remoteAddress: string) =>
      (await app.request("/api/health", { headers: { host: "127.0.0.1:8600", "x-forwarded-host": "evil.example" } }, { incoming: from(remoteAddress) })).headers.get(
        "content-security-policy",
      );
    expect(await csp("127.0.0.1")).toContain("wss://evil.example");
    const untrusted = await csp("203.0.113.9");
    expect(untrusted).not.toContain("evil.example");
    expect(untrusted).toContain("wss://127.0.0.1:8600");
  });

  it("maps PVE failures", async () => {
    const { send } = setup({}, () => {
      throw pveErrorFrom(500, "Configuration file 'x' does not exist", { data: null });
    });
    const res = await send("GET", "/api/pve/nodes/proxmox/qemu/999/status/current");
    expect([res.status, await res.json()]).toEqual([500, { message: "Configuration file 'x' does not exist" }]);

    const denied = setup({}, () => {
      throw new PveError(401, "invalid token");
    });
    expect((await denied.send("GET", "/api/pve/version")).status).toBe(502);
  });
});

describe("session renewal", () => {
  it("re-issues the cookie once it is older than a day", async () => {
    const { app } = setup();
    const secret = loadConfig(env).sessionKey;
    const now = Math.floor(Date.now() / 1000);
    const fresh = await app.request("/api/auth/me", { headers: { cookie: `pp_session=${signSession(secret, now - 60)}` } });
    expect(fresh.headers.get("set-cookie")).toBeNull();
    const old = await app.request("/api/pve/version", { headers: { cookie: `pp_session=${signSession(secret, now - 2 * 86400)}` } });
    expect(old.status).toBe(200);
    expect(old.headers.get("set-cookie")).toMatch(/^pp_session=[\w-]+\.[\w-]+; Path=\/; HttpOnly; SameSite=Strict; Max-Age=2592000$/);
    const expired = await app.request("/api/pve/version", { headers: { cookie: `pp_session=${signSession(secret, now - 31 * 86400)}` } });
    expect(expired.status).toBe(401);
  });

  it("logs in with the right password only", async () => {
    const { app } = setup();
    const login = (password: unknown) =>
      app.request("/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json", "x-requested-with": "pocketpve" },
        body: JSON.stringify({ password }),
      });
    expect((await login("wrong")).status).toBe(401);
    expect((await login(["correct horse"])).status).toBe(401);
    const ok = await login("correct horse");
    expect([ok.status, await ok.json()]).toEqual([200, { ok: true }]);
    expect(ok.headers.get("set-cookie")).toContain("pp_session=");
  });

  it("counts a burst of concurrent wrong guesses before any of them is answered", async () => {
    const { app } = setup();
    const login = (password: string) =>
      app.request(
        "/api/auth/login",
        { method: "POST", headers: { "content-type": "application/json", "x-requested-with": "pocketpve" }, body: JSON.stringify({ password }) },
        { incoming: { headers: {}, socket: { remoteAddress: "192.0.2.7" } } as unknown as IncomingMessage },
      );
    const statuses = (await Promise.all(Array.from({ length: 20 }, () => login("wrong")))).map((r) => r.status);
    expect(statuses.filter((s) => s === 401)).toHaveLength(5);
    expect(statuses.filter((s) => s === 429)).toHaveLength(15);
    expect((await login("correct horse")).status).toBe(429);
  });

  it("refuses a query string with ';', which PVE would split into hidden parameters", async () => {
    const { send, calls } = setup();
    const r = await send("POST", "/api/pve/nodes/proxmox/vzdump?x=1;vmid=103&mode=snapshot&remove=0");
    expect(r.status).toBe(400);
    expect((await send("GET", "/api/pve/cluster/resources?type=vm%3Bx")).status).toBe(200);
    expect(calls).toEqual(["GET cluster/resources?type=vm%3Bx"]);
  });

  it("refuses writes under access/ by default", async () => {
    const { send, calls } = setup({ PROTECTED_VMIDS: "" });
    expect((await send("POST", "/api/pve/access/users/root@pam/token/x", { privsep: 0 })).status).toBe(403);
    expect((await send("GET", "/api/pve/access/users")).status).toBe(200);
    expect(calls).toEqual(["GET access/users"]);
    const open = setup({ PROTECTED_VMIDS: "", ALLOW_ACCESS_WRITES: "1" });
    expect((await open.send("POST", "/api/pve/access/users/root@pam/token/x", { privsep: 0 })).status).toBe(200);
  });

  it("forwards PVE's top-level changes as a base64 X-PVE-Changes header", async () => {
    const diff = "--- /etc/network/interfaces\n+++ /etc/network/interfaces.new\n+auto vmbr1 é\n";
    const { send } = setup({}, () => [{ iface: "vmbr0" }], { changes: diff });
    const r = await send("GET", "/api/pve/nodes/proxmox/network");
    expect(await r.json()).toEqual([{ iface: "vmbr0" }]);
    expect(Buffer.from(r.headers.get("x-pve-changes")!, "base64").toString("utf8")).toBe(diff);
    const plain = await setup().send("GET", "/api/pve/version");
    expect(plain.headers.get("x-pve-changes")).toBeNull();
  });

  it("forwards PVE's top-level total as X-PVE-Total", async () => {
    const path = "/api/pve/nodes/proxmox/firewall/log?start=0&limit=500";
    const total = async (extras?: Partial<PveResult>) => (await setup({}, () => [{ n: 1, t: "x" }], extras).send("GET", path)).headers.get("x-pve-total");
    expect(await total({ total: 20_000 })).toBe("20000");
    expect(await total({ total: 0 })).toBe("0");
    expect(await total()).toBeNull();
  });

  it("cuts a long changes text on a character boundary and says so", () => {
    const short = changesHeaders("é".repeat(10));
    expect(short["X-PVE-Changes-Truncated"]).toBeUndefined();
    const long = changesHeaders("é".repeat(MAX_CHANGES_BYTES)); // 2 bytes each
    expect(long["X-PVE-Changes-Truncated"]).toBe("1");
    const text = Buffer.from(long["X-PVE-Changes"]!, "base64").toString("utf8");
    expect(text).toBe("é".repeat(MAX_CHANGES_BYTES / 2));
    expect(long["X-PVE-Changes"]!.length).toBeLessThanOrEqual(8 * 1024);
    const odd = changesHeaders(`a${"é".repeat(MAX_CHANGES_BYTES)}`);
    expect(Buffer.from(odd["X-PVE-Changes"]!, "base64").toString("utf8")).not.toContain("\uFFFD");
  });

  it("refuses oversized bodies", async () => {
    const { send } = setup();
    const big = await send("POST", "/api/auth/login", { password: "x".repeat(8000) });
    expect(big.status).toBe(413);
    const huge = await send("PUT", "/api/pve/nodes/proxmox/qemu/100/config", { description: "x".repeat(300 * 1024) });
    expect(huge.status).toBe(413);
  });

  it("refuses a write that names a foreign Origin", async () => {
    const { send, calls } = setup();
    const evil = await send("POST", "/api/pve/nodes/proxmox/qemu/100/status/start", undefined, { origin: "https://evil.example", host: "pve.tail.ts.net" });
    expect(evil.status).toBe(403);
    const ok = await send("POST", "/api/pve/nodes/proxmox/qemu/100/status/start", undefined, { origin: "https://pve.tail.ts.net", host: "pve.tail.ts.net" });
    expect(ok.status).toBe(200);
    expect(calls).toEqual(["POST nodes/proxmox/qemu/100/status/start"]);
  });
});

describe("pveErrorFrom", () => {
  it("prefers the body message and keeps field errors", () => {
    const e = pveErrorFrom(400, "Parameter verification failed.", { data: null, message: "bad\n", errors: { vmid: "invalid format\n" } });
    expect([e.status, e.message, e.errors]).toEqual([400, "bad", { vmid: "invalid format" }]);
  });
  it("falls back to the status text, then to the code", () => {
    expect(pveErrorFrom(595, "no route to host", undefined).message).toBe("no route to host");
    expect(pveErrorFrom(500, "", { data: null }).message).toBe("PVE error 500");
  });
});

describe("request helpers", () => {
  it("trusts X-Forwarded-For only from loopback", () => {
    expect(clientIp("127.0.0.1", "100.64.0.7")).toBe("100.64.0.7");
    expect(clientIp("::ffff:127.0.0.1", "1.1.1.1, 100.64.0.7")).toBe("100.64.0.7");
    expect(clientIp("::1", undefined)).toBe("::1");
    expect(clientIp("192.168.1.9", "100.64.0.7")).toBe("192.168.1.9");
    // A reverse proxy on another machine is believed only when listed in TRUSTED_PROXIES.
    expect(clientIp("10.20.0.146", "100.64.0.7", ["10.20.0.146"])).toBe("100.64.0.7");
    expect(clientIp("::ffff:10.20.0.146", "1.1.1.1, 100.64.0.7", ["10.20.0.146"])).toBe("100.64.0.7");
    expect(clientIp("10.20.0.147", "100.64.0.7", ["10.20.0.146"])).toBe("10.20.0.147");
  });

  it("leaves out a port the proxy adds, so that each connection is not another client", () => {
    expect(clientIp("127.0.0.1", "192.0.2.7:51234")).toBe("192.0.2.7");
    expect(clientIp("127.0.0.1", "[2001:db8::7]:51234")).toBe("2001:db8::7");
    expect(clientIp("127.0.0.1", "[2001:db8::7]")).toBe("2001:db8::7");
    expect(clientIp("127.0.0.1", "2001:db8::7")).toBe("2001:db8::7");
    expect(clientIp("127.0.0.1", "::ffff:192.0.2.7")).toBe("::ffff:192.0.2.7");
  });

  it("matches allowed hosts by name, with or without a port", () => {
    const allowed = ["pve.tail.ts.net", "127.0.0.1:8600"];
    expect(hostAllowed([], "anything")).toBe(true);
    expect(hostAllowed([], undefined)).toBe(true);
    expect(hostAllowed(allowed, "pve.tail.ts.net")).toBe(true);
    expect(hostAllowed(allowed, "Pve.Tail.Ts.Net:8443")).toBe(true);
    expect(hostAllowed(allowed, "127.0.0.1:8600")).toBe(true);
    expect(hostAllowed(allowed, "127.0.0.1")).toBe(false);
    expect(hostAllowed(allowed, "127.0.0.1:1")).toBe(false);
    // A browser leaves the default port out.
    expect(hostAllowed(["pve.example.com:443"], "pve.example.com")).toBe(true);
    expect(hostAllowed(["pve.example.com:443"], "pve.example.com:8443")).toBe(false);
    expect(hostAllowed(["localhost:80"], "localhost")).toBe(true);
    expect(hostAllowed(["localhost:80"], "localhost:8600")).toBe(false);
    expect(hostAllowed(allowed, "pve.tail.ts.net.evil.example")).toBe(false);
    expect(hostAllowed(allowed, undefined)).toBe(false);
    expect(hostAllowed(allowed, "")).toBe(false);
    expect(hostAllowed(allowed, "127.0.0.1:8600", "pve.tail.ts.net, evil.example")).toBe(false);
    expect(hostAllowed(allowed, "127.0.0.1:8600", ["pve.tail.ts.net"])).toBe(true);
  });

  it("believes X-Forwarded-Proto and X-Forwarded-Host only from a trusted proxy, and reads their last hop", () => {
    const req = (remoteAddress: string | undefined, headers: Record<string, string>, encrypted = false) =>
      ({ headers, socket: { remoteAddress, ...(encrypted ? { encrypted: true } : {}) } }) as unknown as IncomingMessage;
    expect(isTrustedProxy("127.0.0.1")).toBe(true);
    expect(isTrustedProxy("::1")).toBe(true);
    expect(isTrustedProxy("::ffff:127.0.0.1")).toBe(true);
    expect(isTrustedProxy("10.0.0.5")).toBe(false);
    expect(isTrustedProxy("::ffff:10.0.0.5", ["10.0.0.5"])).toBe(true);
    expect(isTrustedProxy(undefined)).toBe(false);

    expect(isHttps(undefined)).toBe(false);
    expect(isHttps(req("203.0.113.9", {}, true))).toBe(true); // TLS on the socket itself
    expect(isHttps(req("127.0.0.1", { "x-forwarded-proto": "https" }))).toBe(true);
    expect(isHttps(req("203.0.113.9", { "x-forwarded-proto": "https" }))).toBe(false); // spoofed
    expect(isHttps(req("10.0.0.5", { "x-forwarded-proto": "https" }), ["10.0.0.5"])).toBe(true);
    expect(isHttps(req(undefined, { "x-forwarded-proto": "https" }))).toBe(false);
    // Several proxies: the last one (ours) decides, not what the client sent first.
    expect(isHttps(req("127.0.0.1", { "x-forwarded-proto": "https, http" }))).toBe(false);
    expect(isHttps(req("127.0.0.1", { "x-forwarded-proto": "http, HTTPS" }))).toBe(true);

    const fwd = { host: "127.0.0.1:8600", "x-forwarded-host": "evil.example, Pve.Tail.Ts.Net" };
    expect(forwardedHost(fwd, req("127.0.0.1", fwd))).toBe("pve.tail.ts.net");
    expect(forwardedHost(fwd, req("203.0.113.9", fwd))).toBeUndefined();
    expect(forwardedHost(fwd, req("10.0.0.5", fwd), ["10.0.0.5"])).toBe("pve.tail.ts.net");
    expect(forwardedHost(fwd, undefined)).toBe("pve.tail.ts.net"); // app.request() in tests
    expect(requestHost(fwd, req("203.0.113.9", fwd))).toBe("127.0.0.1:8600");
    expect(requestHost(fwd, req("127.0.0.1", fwd))).toBe("pve.tail.ts.net");
    expect(requestHost({}, undefined)).toBeUndefined();
  });

  it("refuses a websocket origin whose scheme is not the connection's", () => {
    const req = (remoteAddress: string, headers: Record<string, string>, encrypted = false) =>
      ({ headers, socket: { remoteAddress, ...(encrypted ? { encrypted: true } : {}) } }) as unknown as IncomingMessage;
    const plain = { origin: "http://pve.tail.ts.net", host: "pve.tail.ts.net" };
    const secure = { origin: "https://pve.tail.ts.net", host: "pve.tail.ts.net" };
    expect(sameOrigin(plain, req("192.0.2.1", plain))).toBe(true);
    expect(sameOrigin(secure, req("192.0.2.1", secure))).toBe(false); // https page, plain connection
    expect(sameOrigin(plain, req("192.0.2.1", plain, true))).toBe(false); // http page, TLS connection
    expect(sameOrigin(secure, req("192.0.2.1", secure, true))).toBe(true);
    const proxied = { ...secure, host: "127.0.0.1:8600", "x-forwarded-host": "pve.tail.ts.net", "x-forwarded-proto": "https" };
    expect(sameOrigin(proxied, req("127.0.0.1", proxied))).toBe(true);
    // The same headers from a client that is not a proxy: neither the host nor the scheme counts.
    expect(sameOrigin(proxied, req("192.0.2.1", proxied))).toBe(false);
    const spoofedHostOnly = { origin: "http://pve.tail.ts.net", host: "127.0.0.1:8600", "x-forwarded-host": "pve.tail.ts.net" };
    expect(sameOrigin(spoofedHostOnly, req("192.0.2.1", spoofedHostOnly))).toBe(false);
    expect(sameOrigin(spoofedHostOnly, req("127.0.0.1", spoofedHostOnly))).toBe(true);
  });

  it("checks the websocket origin against the host", () => {
    expect(sameOrigin({ origin: "https://pve.tail.ts.net", host: "pve.tail.ts.net" })).toBe(true);
    expect(sameOrigin({ origin: "http://phone:5173", host: "127.0.0.1:8600", "x-forwarded-host": "phone:5173" })).toBe(true);
    expect(sameOrigin({ origin: "https://evil.example", host: "pve.tail.ts.net" })).toBe(false);
    expect(sameOrigin({ origin: "null", host: "pve.tail.ts.net" })).toBe(false);
    expect(sameOrigin({ host: "pve.tail.ts.net" })).toBe(false);
  });

  it("validates terminal targets", () => {
    const q = (s: string) => parseTermTarget(new URLSearchParams(s));
    expect(q("kind=node&node=proxmox")).toEqual({ kind: "node", node: "proxmox", vmid: null });
    expect(q("kind=lxc&node=proxmox&vmid=109")).toEqual({ kind: "lxc", node: "proxmox", vmid: 109 });
    expect(q("kind=qemu&node=proxmox")).toBeNull();
    expect(q("kind=upgrade&node=proxmox")).toEqual({ kind: "upgrade", node: "proxmox", vmid: null });
    expect(q("kind=upgrade&node=proxmox&vmid=100")).toBeNull();
    expect(q("kind=upgrade&node=a;b")).toBeNull();
    expect(q("kind=lxc&node=proxmox&vmid=109/../../x")).toBeNull();
    expect(q("kind=node&node=a/b")).toBeNull();
    expect(q("kind=spice&node=proxmox&vmid=1")).toBeNull();
  });
});

describe("the guest search route", () => {
  it("needs a session and does not depend on the chosen host", async () => {
    const { app, send } = setup({}, () => [{ type: "lxc", vmid: 101, node: "proxmox", name: "db", status: "stopped" }]);
    expect((await app.request("/api/guests/find")).status).toBe(401);
    const res = await send("GET", "/api/guests/find", undefined, { "x-pocketpve-host": "gone" });
    expect(await res.json()).toMatchObject({ guests: [{ host: "default", vmid: 101, name: "db" }] });
  });
});
