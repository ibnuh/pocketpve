import { describe, expect, it } from "vitest";
import { createApp } from "./app.ts";
import { loadConfig } from "./config.ts";
import { createHostRegistry, makeHost } from "./hosts.ts";
import type { Pve } from "./pve.ts";
import { NODE_WAIT_MS } from "./routes/auth.ts";
import { signSession } from "./session.ts";
import { pveStub, TEST_ENV } from "./test-support.ts";

/** A host that answers nothing until `back()`. */
function setup() {
  const config = loadConfig(TEST_ENV);
  let asked = 0;
  let back: (node: string) => void = () => {};
  const node = new Promise<string>((resolve) => (back = resolve));
  const pve: Pve = {
    request: async () => ({ status: 200, data: null }),
    ...pveStub("pve"),
    localNode: () => {
      asked++;
      return node;
    },
  };
  const app = createApp({ config, hosts: createHostRegistry(config.hosts.map((h) => makeHost(h, { pve }))), vnc: async () => ({ id: "0".repeat(32), password: "pw" }), distDir: "/nonexistent" });
  const cookie = `pp_session=${signSession(config.sessionKey)}`;
  const me = async () => {
    const started = performance.now();
    const res = await app.request("/api/auth/me", { headers: { cookie } });
    return { node: ((await res.json()) as { node: string | null }).node, ms: performance.now() - started };
  };
  return {
    app,
    me,
    asked: () => asked,
    back: (name: string) => back(name),
  };
}

describe.concurrent("/me and a host that hangs", () => {
  it("waits for it once, briefly, then not at all, and has its name once it is back", async () => {
    const { me, back } = setup();
    const first = await me();
    expect(first.node).toBeNull();
    expect(first.ms).toBeGreaterThanOrEqual(NODE_WAIT_MS - 20);
    expect(first.ms).toBeLessThan(NODE_WAIT_MS * 4);
    const second = await me();
    expect(second.node).toBeNull();
    expect(second.ms).toBeLessThan(NODE_WAIT_MS / 2);
    back("pve1");
    expect((await me()).node).toBe("pve1");
  });

  it("is asked at start without being waited for", async () => {
    const { app, me, asked, back } = setup();
    expect(app.warm()).toBeUndefined();
    expect(asked()).toBe(1);
    await new Promise((r) => setTimeout(r, NODE_WAIT_MS + 50));
    expect((await me()).ms).toBeLessThan(NODE_WAIT_MS / 2);
    back("pve1");
    expect((await me()).node).toBe("pve1");
  });
});

describe("the overview at start", () => {
  it("is read for several hosts without being waited for", () => {
    const asked: string[] = [];
    const config = loadConfig(TEST_ENV);
    const hosts = [config.hosts[0]!, { ...config.hosts[0]!, id: "other" }].map((h) =>
      makeHost(h, {
        pve: {
          request: (_method, path) => {
            asked.push(`${h.id} ${path}`);
            return new Promise<never>(() => {});
          },
          ...pveStub("pve"),
          localNode: () => new Promise<never>(() => {}),
        },
      }),
    );
    createApp({ config, hosts: createHostRegistry(hosts), vnc: async () => ({ id: "0".repeat(32), password: "pw" }), distDir: "/nonexistent" }).warm();
    expect(asked).toEqual(["default cluster/resources", "other cluster/resources"]);
  });
});
