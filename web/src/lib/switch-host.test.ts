import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLockedHandler, setUnauthorizedHandler } from "./api.ts";
import { showLocked } from "./applock.ts";
import { MEMORY_MS, answerTime, forgetHosts, isScreenKey } from "./host-memory.ts";
import { getHostId, setHostId } from "./host.ts";
import { overviewKey } from "./overview.ts";
import { clearSession, qk, queryClient } from "./queries.ts";
import { switchHost } from "./switch-host.ts";
import { warmHost } from "./warm-host.ts";

const info = (id: string, node: string | null = `node-${id}`, sensors = false) => ({
  id,
  name: id,
  pve: { url: "", tokenId: "" },
  node,
  protectedVmids: [],
  features: { sensors },
});
const session = (...hosts: ReturnType<typeof info>[]) => ({ authenticated: true, locked: false, hosts });
const overview = (...hosts: [id: string, ok: boolean][]) => ({ generatedAt: 0, hosts: hosts.map(([id, ok]) => ({ id, name: id, ok })) });
const cached = (key: readonly unknown[]) => queryClient.getQueryData(key);

/** Answers every read with "<path> of <host>"; `calls` lists them. */
let calls: string[];
let answer: (path: string, host: string) => Response | Promise<Response>;
beforeEach(() => {
  calls = [];
  answer = (path, host) => new Response(JSON.stringify(path === "cluster/resources" ? [{ id: `node/n-${host}`, type: "node", node: `n-${host}` }] : `${path} of ${host}`));
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const host = (init?.headers as Record<string, string>)["X-PocketPVE-Host"] ?? "first";
    const path = url.split("?")[0]!.replace(/^\/api\/(pve\/)?/, "");
    if (path === "auth/me") return new Response('{"authenticated":false}');
    calls.push(`${path} @${host}`);
    return answer(path, host);
  });
  queryClient.setQueryData(qk.me, session(info("a"), info("b")));
});
afterEach(() => {
  vi.useRealTimers();
  queryClient.clear();
  forgetHosts();
  setHostId(null);
  setUnauthorizedHandler(() => clearSession());
  setLockedHandler(() => showLocked());
  vi.unstubAllGlobals();
});

describe("isScreenKey", () => {
  it("covers what the main screens read, whatever the node", () => {
    for (const key of [qk.resources, qk.clusterTasks, qk.sensors, qk.nodeStatus("x"), qk.nodeRrd("x", "hour"), ["host", "backups", 2], ["pve", "nodes", "x", "subscription", {}]])
      expect(isScreenKey(key), JSON.stringify(key)).toBe(true);
  });

  it("leaves out everything else", () => {
    for (const key of [
      ["pve", "guest", "lxc", 100, "config"],
      ["pve", "cluster", "nextid"],
      ["host", "ct-updates", 100],
      ["host", "backup-test-plan", "n", "v", "", ""],
      ["pve", "nodes", "x", "disks", "smart", { disk: "/dev/sda" }],
      ["pve", "nodes", "x", "tasks", "UPID:x", "status"],
      qk.nodeRrd("x", "year"),
    ])
      expect(isScreenKey(key), JSON.stringify(key)).toBe(false);
  });
});

describe("switching away and back", () => {
  it("brings a host's screens back as outdated, and never shows them under another host", () => {
    // No stored choice means the first host.
    queryClient.setQueryData(qk.resources, ["of a"]);
    queryClient.setQueryData(["pve", "guest", "lxc", 100, "config"], "of a");
    switchHost("b");
    expect(cached(qk.resources)).toBeUndefined();
    queryClient.setQueryData(qk.resources, ["of b"]);

    switchHost("a");
    expect(cached(qk.resources)).toEqual(["of a"]);
    expect(queryClient.getQueryState(qk.resources)?.isInvalidated).toBe(true);
    expect(cached(["pve", "guest", "lxc", 100, "config"])).toBeUndefined();

    switchHost("b");
    expect(cached(qk.resources)).toEqual(["of b"]);
  });

  it("keeps the time an answer was read, and drops it after ten minutes", () => {
    vi.useFakeTimers({ now: 1_000_000 });
    switchHost("a");
    queryClient.setQueryData(qk.resources, ["of a"]);
    switchHost("b");
    vi.setSystemTime(1_000_000 + MEMORY_MS - 1);
    switchHost("a");
    expect(queryClient.getQueryState(qk.resources)?.dataUpdatedAt).toBe(1_000_000);
    switchHost("b");
    vi.setSystemTime(1_000_000 + MEMORY_MS);
    switchHost("a");
    expect(cached(qk.resources)).toBeUndefined();
  });

  it("does not show a host the overview calls down as it was", () => {
    switchHost("a");
    queryClient.setQueryData(qk.resources, ["of a"]);
    switchHost("b");
    queryClient.setQueryData(overviewKey, overview(["a", false], ["b", true]));
    switchHost("a");
    expect(cached(qk.resources)).toBeUndefined();
  });

  it("forgets every host on sign-out and on app lock", () => {
    for (const end of [() => clearSession(), () => showLocked({ refetch: false })]) {
      queryClient.setQueryData(qk.me, session(info("a"), info("b")));
      setHostId("a");
      queryClient.setQueryData(qk.resources, ["of a"]);
      switchHost("b");
      expect(answerTime("a", qk.resources)).toBeGreaterThan(0);
      end();
      expect(answerTime("a", qk.resources)).toBe(0);
    }
  });
});

describe("loading a host ahead", () => {
  it("reads the other host's Home without touching the selected one", async () => {
    setHostId("a");
    queryClient.setQueryData(qk.resources, ["of a"]);
    await warmHost("b");
    expect(calls.every((c) => c.endsWith(" @b"))).toBe(true);
    expect(calls.map((c) => c.split(" ")[0]).sort()).toEqual(["cluster/resources", "cluster/tasks", "forecast/storage", "nodes/node-b/rrddata", "nodes/node-b/status"]);
    expect(getHostId()).toBe("a");
    expect(cached(qk.resources)).toEqual(["of a"]);
    expect(cached(qk.nodeStatus("node-b"))).toBeUndefined();

    switchHost("b");
    expect(cached(qk.nodeStatus("node-b"))).toBe("nodes/node-b/status of b");
    expect(cached(qk.clusterTasks)).toBe("cluster/tasks of b");
  });

  it("does not ask again while the answers are fresh", async () => {
    setHostId("a");
    await Promise.all([warmHost("b"), warmHost("b")]);
    const n = calls.length;
    await warmHost("b");
    expect(calls.length).toBe(n);
  });

  it("finds the node in the resources when the server does not name it", async () => {
    queryClient.setQueryData(qk.me, session(info("a"), info("b", null)));
    setHostId("a");
    await warmHost("b");
    expect(calls).toContain("nodes/n-b/status @b");
  });

  it("reads the cluster's state only where there is a cluster", async () => {
    setHostId("a");
    const plain = answer;
    answer = (path, host) => (path === "cluster/resources" ? new Response('[{"type":"node","node":"n1"},{"type":"node","node":"n2"}]') : plain(path, host));
    await warmHost("b");
    expect(calls).toContain("cluster/status @b");
  });

  it("fills the cache of the selected host, for All hosts", async () => {
    setHostId("a");
    await warmHost("a");
    expect(cached(qk.nodeStatus("node-a"))).toBe("nodes/node-a/status of a");
  });

  it("leaves a host that is down alone, and forgets one that stopped answering", async () => {
    setHostId("a");
    queryClient.setQueryData(overviewKey, overview(["a", true], ["b", false]));
    await warmHost("b");
    expect(calls).toEqual([]);

    queryClient.setQueryData(overviewKey, overview(["a", true], ["b", true]));
    await warmHost("b");
    expect(answerTime("b", qk.resources)).toBeGreaterThan(0);
    answer = () => new Response('{"message":"unreachable"}', { status: 502 });
    await warmHost("b", { maxAge: -1 });
    expect(answerTime("b", qk.resources)).toBe(0);
  });

  it("hands an answer that arrives after the switch to the screen waiting for it", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const plain = answer;
    answer = async (path, host) => {
      await gate;
      return plain(path, host);
    };
    setHostId("a");
    const warm = warmHost("b");
    switchHost("b");
    release();
    await warm;
    expect(cached(qk.nodeStatus("node-b"))).toBe("nodes/node-b/status of b");
  });

  it("keeps nothing that arrives after a sign-out, and a refusal signs nobody out", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const plain = answer;
    answer = async (path, host) => {
      await gate;
      return plain(path, host);
    };
    setHostId("a");
    const warm = warmHost("b");
    clearSession();
    release();
    await warm;
    expect(answerTime("b", qk.resources)).toBe(0);
    expect(calls).toEqual(["cluster/resources @b"]);

    const out = vi.fn();
    setUnauthorizedHandler(out);
    queryClient.setQueryData(qk.me, session(info("a"), info("b")));
    answer = () => new Response('{"message":"no"}', { status: 401 });
    await warmHost("b");
    expect(out).not.toHaveBeenCalled();
  });
});
