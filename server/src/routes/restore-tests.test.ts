import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ActivityLog } from "../activity/log.ts";
import type { ActivityInput } from "../activity/types.ts";
import { summarise } from "../activity/describe.ts";
import { createApp } from "../app.ts";
import { loadConfig } from "../config.ts";
import { createHostRegistry, makeHost } from "../hosts.ts";
import { QEMU_VOLID, World } from "../restore-test.fake.ts";
import { createRestoreTests } from "../restore-test-service.ts";
import { FileTestStore, TESTS_FILE } from "../restore-test-store.ts";
import { signSession } from "../session.ts";

function setup() {
  const world = new World();
  const events: ActivityInput[] = [];
  const activity = { record: (e: ActivityInput) => events.push(e), query: async () => ({ events: [], nextBefore: null }) } as unknown as ActivityLog;
  const config = loadConfig({
    PVE_URL: "https://pve.test:8006",
    PVE_TOKEN_ID: "root@pam!test",
    PVE_TOKEN_SECRET: "secret",
    APP_PASSWORD: "a-long-test-password",
    SESSION_SECRET: "0123456789abcdef".repeat(3),
  });
  const hosts = createHostRegistry(config.hosts.map((h) => makeHost(h, { pve: world.pve() })));
  const tests = createRestoreTests({
    hosts,
    readOnly: false,
    store: world.store(),
    activity,
    now: () => world.clock,
    sleep: async (ms) => {
      world.clock += ms;
    },
  });
  const app = createApp({ config, hosts, restoreTests: tests, activity, vnc: async () => ({ id: "0".repeat(32), password: "pw" }), distDir: "/nonexistent" });
  const cookie = `pp_session=${signSession(config.sessionKey)}`;
  const send = (method: string, path: string, body?: unknown, headers: Record<string, string> = { cookie, "x-requested-with": "pocketpve" }) =>
    app.request(
      path,
      { method, headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined },
      { incoming: { url: path, headers: {}, socket: {} } as unknown as IncomingMessage },
    );
  return { world, tests, send, cookie, events };
}

const planPath = `/api/backup-tests/plan?node=pve&volid=${encodeURIComponent(QEMU_VOLID)}`;

describe("/api/backup-tests", () => {
  it("needs a session, the CSRF header and our own origin", async () => {
    const { send, cookie, world } = setup();
    expect((await send("GET", "/api/backup-tests", undefined, {})).status).toBe(401);
    expect((await send("POST", "/api/backup-tests", { planId: "a".repeat(12) }, { cookie })).status).toBe(403);
    const evil = { cookie, "x-requested-with": "pocketpve", origin: "https://evil.example", host: "pve.tail.ts.net" };
    expect((await send("POST", "/api/backup-tests", { planId: "a".repeat(12) }, evil)).status).toBe(403);
    expect(world.writes).toEqual([]);
  });

  it("plans, starts and reports a test", async () => {
    const { send, tests } = setup();
    const plan = (await (await send("GET", planPath)).json()) as { planId: string; vmid: number };
    expect(plan.planId).toMatch(/^[0-9a-f]{12}$/);
    const started = await send("POST", "/api/backup-tests", { planId: plan.planId });
    expect(started.status).toBe(201);
    const run = (await started.json()) as Record<string, unknown>;
    expect(run.vmid).toBe(plan.vmid);
    expect(run).not.toHaveProperty("token");
    await tests.idle();
    const status = (await (await send("GET", "/api/backup-tests")).json()) as { results: { outcome: string }[] };
    expect(status.results[0]!.outcome).toBe("passed");
  });

  it("logs the start, the result, the cleanup and a refused start, in words", async () => {
    const { send, tests, events } = setup();
    const { planId } = (await (await send("GET", planPath)).json()) as { planId: string };
    await send("POST", "/api/backup-tests", { planId });
    await tests.idle();
    expect((await send("POST", "/api/backup-tests", { planId })).status).toBe(409);
    // The middleware records after the answer has gone out.
    await new Promise((r) => setTimeout(r, 20));
    expect(events.map((e) => [e.action, e.ok])).toEqual([
      ["backup-test.start", true],
      ["backup-test.result", true],
      ["backup-test.cleanup", true],
      ["backup-test.start", false],
    ]);
    // Who started it: the route records that, the job knows no device.
    expect(events[0]).toMatchObject({ node: "pve", fields: { temp: 104 } });
    expect(events[0]!.session).toMatch(/^[\w-]{6}$/);
    const words = events.map((e) => summarise({ id: 0, ts: 0, ...e }));
    expect(words[0]).toMatch(/^Started a test of a backup of/);
    expect(words[1]).toMatch(/passed/);
    expect(words[2]).toMatch(/^Removed the temporary guest 104/);
    expect(words[3]).toMatch(/^Could not start a test/);
  });

  it("refuses bad input", async () => {
    const { send, world } = setup();
    expect((await send("GET", "/api/backup-tests/plan?node=pve&volid=nas:../../etc")).status).toBe(400);
    expect((await send("GET", "/api/backup-tests/plan?node=a/b&volid=nas:x")).status).toBe(400);
    expect((await send("POST", "/api/backup-tests", { planId: "nope" })).status).toBe(400);
    expect((await send("POST", "/api/backup-tests/zz/cancel")).status).toBe(400);
    expect((await send("POST", `/api/backup-tests/${"a".repeat(12)}/cancel`)).status).toBe(404);
    expect(world.writes).toEqual([]);
  });
});

describe("the test file", () => {
  it("is not started over when it cannot be read", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pp-tests-"));
    try {
      await FileTestStore.open(dir);
      await writeFile(join(dir, TESTS_FILE), "{");
      await expect(FileTestStore.open(dir)).rejects.toThrow("not valid JSON");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
