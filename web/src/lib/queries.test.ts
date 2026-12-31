import { QueryClient, QueryClientProvider, QueryObserver, focusManager } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getHostId, setHostId } from "./host.ts";
import { shortPveVersion } from "./format.ts";
import { POLL_MS, SLOW_POLL_MS, clearSession, mutationBlock, nodeHeadline, prefetchMe, qk, shellPollCheckMs, shellPollTick, useNodeStatus } from "./queries.ts";
import type { AuthedMe, HostInfo } from "./pve-types.ts";

afterEach(() => {
  focusManager.setFocused(undefined);
  setHostId(null);
  vi.unstubAllGlobals();
});

const key = ["pve", "cluster", "resources"] as const;

/** A client whose query at `key` answered `ageMs` ago, with an enabled observer (as the shell has). */
function clientWithAnswer(ageMs: number, now: number) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const queryFn = vi.fn(async () => ["fresh"]);
  client.setQueryData(key, ["old"], { updatedAt: now - ageMs });
  const observer = new QueryObserver(client, { queryKey: key, queryFn, refetchInterval: false, staleTime: Infinity });
  const unsubscribe = observer.subscribe(() => {});
  return { client, queryFn, unsubscribe };
}

describe("shellPollTick", () => {
  it("leaves a query alone that a screen keeps fresh", async () => {
    const now = Date.now();
    const { client, queryFn, unsubscribe } = clientWithAnswer(4_000, now);
    expect(await shellPollTick(client, key, 15_000, now)).toBe(false);
    expect(queryFn).not.toHaveBeenCalled();
    unsubscribe();
  });

  it("refetches once the last answer is as old as the interval", async () => {
    const now = Date.now();
    const { client, queryFn, unsubscribe } = clientWithAnswer(14_500, now);
    expect(await shellPollTick(client, key, 15_000, now)).toBe(true);
    expect(queryFn).toHaveBeenCalledTimes(1);
    expect(client.getQueryData(key)).toEqual(["fresh"]);
    unsubscribe();
  });

  it("counts a failed answer as an answer (no hammering an unreachable server)", async () => {
    const now = Date.now();
    const { client, queryFn, unsubscribe } = clientWithAnswer(60_000, now);
    const query = client.getQueryCache().find({ queryKey: key, exact: true })!;
    query.setState({ errorUpdatedAt: now - 2_000 });
    expect(await shellPollTick(client, key, 15_000, now)).toBe(false);
    expect(queryFn).not.toHaveBeenCalled();
    unsubscribe();
  });

  it("does nothing while the app is hidden", async () => {
    const now = Date.now();
    const { client, queryFn, unsubscribe } = clientWithAnswer(60_000, now);
    focusManager.setFocused(false);
    expect(await shellPollTick(client, key, 15_000, now)).toBe(false);
    expect(queryFn).not.toHaveBeenCalled();
    unsubscribe();
  });

  it("checks a few times per interval", () => {
    expect(shellPollCheckMs(15_000)).toBe(5_000);
    expect(shellPollCheckMs(1_500)).toBe(1_000);
  });
});

describe("prefetchMe", () => {
  const host = (id: string): HostInfo => ({
    id,
    name: id,
    pve: { url: `https://${id}.test:8006`, tokenId: "root@pam!t" },
    node: `node-${id}`,
    protectedVmids: [],
    features: { sensors: false, nodeShell: "pve" },
  });

  it("asks auth/me once and fills the session query, dropping an unknown stored host", async () => {
    const a = host("a");
    const me: AuthedMe = { authenticated: true, ...a, readOnly: false, hosts: [a] };
    const fetch = vi.fn(async (url: string) => {
      expect(url).toBe("/api/auth/me");
      return new Response(JSON.stringify(me), { status: 200 });
    });
    vi.stubGlobal("fetch", fetch);
    const storage = new Map<string, string>();
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => void storage.set(k, v),
        removeItem: (k: string) => void storage.delete(k),
      },
    });
    setHostId("gone");

    const client = new QueryClient();
    await prefetchMe(client);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(client.getQueryData(qk.me)).toEqual(me);
    expect(getHostId()).toBe(null);

    // The shell's useMe (same key, same staleTime) mounts on the prefetched answer.
    await prefetchMe(client);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe("a server restarted with other hosts", () => {
  const info = (id: string) => ({ id, name: id, pve: { url: "", tokenId: "" }, node: id, protectedVmids: [], features: {} });
  const me = (...ids: string[]) => ({ authenticated: true, locked: false, hosts: ids.map(info) });
  const NODES = ["pve", "nodes", "x", "status"];
  const BACKUPS = ["host", "backups", 7];

  async function restart(selected: string | null, before: string[], after: string[]) {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify(me(...after))));
    setHostId(selected);
    const client = new QueryClient();
    client.setQueryData(qk.me, me(...before), { updatedAt: 1 });
    for (const key of [NODES, BACKUPS, ["overview"]]) client.setQueryData(key, "old");
    await prefetchMe(client);
    return [NODES, BACKUPS, ["overview"]].map((key) => client.getQueryData(key));
  }

  it.each([
    ["the selected host is gone", "b", ["a", "b"], ["a"]],
    ["nothing was selected and another host is first", null, ["a", "b"], ["b", "a"]],
  ])("shows nothing of the previous host when %s", async (_, selected, before, after) => {
    expect(await restart(selected, before, after)).toEqual([undefined, undefined, "old"]);
    expect(getHostId()).toBeNull();
  });

  it("keeps everything while the host is the same", async () => {
    expect(await restart("b", ["a", "b"], ["b", "c"])).toEqual(["old", "old", "old"]);
  });
});

describe("nodeHeadline", () => {
  it("formats the header text and keeps it equal across CPU/memory-only changes", () => {
    const a = nodeHeadline({
      pveversion: "pve-manager/9.0.11/abc",
      uptime: 3 * 86400 + 4 * 3600 + 12,
      cpu: 0.1,
      memory: { used: 1, total: 8 },
      cpuinfo: { model: "Intel(R) Core(TM) i5-8500T CPU @ 2.10GHz" },
    });
    expect(a).toEqual({ version: shortPveVersion("pve-manager/9.0.11/abc"), uptime: "3d 4h", cpuModel: "Intel Core i5-8500T" });
    const b = nodeHeadline({ pveversion: "pve-manager/9.0.11/abc", uptime: 3 * 86400 + 4 * 3600 + 17, cpu: 0.9, memory: { used: 7, total: 8 }, cpuinfo: { model: "Intel(R) Core(TM) i5-8500T CPU @ 2.10GHz" } });
    expect(b).toEqual(a);
    expect(nodeHeadline({})).not.toHaveProperty("cpuModel");
  });

  it("does not notify a header observer when only the samples move", () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    const k = qk.nodeStatus("pve");
    const status = (cpu: number, uptime: number) => ({ pveversion: "pve-manager/9.0.11/abc", uptime, cpu, memory: { used: cpu * 8, total: 8 } });
    client.setQueryData(k, status(0.1, 90_000));
    const observer = new QueryObserver(client, { queryKey: k, queryFn: async () => status(0, 0), select: nodeHeadline });
    observer.trackProp("data");
    const seen: unknown[] = [];
    const off = observer.subscribe((r) => seen.push(r.data));
    const before = seen.length;
    client.setQueryData(k, status(0.7, 90_005));
    expect(seen.length).toBe(before);
    client.setQueryData(k, status(0.7, 90_000 + 3600));
    expect(seen.length).toBe(before + 1);
    off();
  });
});

describe("clearSession", () => {
  it("drops every cached answer but the session, shows the login and asks the server again", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(qk.me, { authenticated: true });
    for (const k of [["pve", "x"], ["host", "sensors"], ["alerts"], ["security"], ["agents"], ["overview"]]) client.setQueryData(k, 1);
    // The login screen's observer: it must get the server's sign-in options (OIDC button).
    const queryFn = vi.fn(async () => ({ authenticated: false, login: { password: false, oidc: { name: "SSO" } } }));
    const observer = new QueryObserver(client, { queryKey: qk.me, queryFn, staleTime: Infinity });
    const unsubscribe = observer.subscribe(() => {});

    clearSession(client);
    expect(client.getQueryData(qk.me)).toEqual({ authenticated: false });
    expect(client.getQueryCache().getAll().map((q) => q.queryKey)).toEqual([qk.me]);
    await vi.waitFor(() => expect(queryFn).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(client.getQueryData(qk.me)).toMatchObject({ login: { oidc: { name: "SSO" } } }));
    unsubscribe();
  });

  it("drops the results of changes too: a new agent token must not stay in memory", async () => {
    const client = new QueryClient();
    await client.getMutationCache().build(client, { mutationFn: async () => ({ token: "secret" }) }).execute(undefined);
    expect(client.getMutationCache().getAll()).toHaveLength(1);
    clearSession(client);
    expect(client.getMutationCache().getAll()).toEqual([]);
    client.clear();
  });
});

describe("mutationBlock", () => {
  const me = (over: Partial<AuthedMe>) => ({ protectedVmids: [], readOnly: false, ...over }) as AuthedMe;
  it("refuses consoles in read-only mode, as the server does", () => {
    expect(mutationBlock(me({ readOnly: true }), 100, "console")).toMatch(/read-only/);
    expect(mutationBlock(me({}), 100, "console")).toBeUndefined();
  });
  it("still opens a console on a protected guest", () => {
    expect(mutationBlock(me({ protectedVmids: [100] }), 100, "console")).toBeUndefined();
    expect(mutationBlock(me({ protectedVmids: [100] }), 100)).toMatch(/protected/);
  });
});

describe("a session found locked or signed out through auth/me", () => {
  it.each([
    ["locked", { authenticated: true, locked: true }],
    ["signed out", { authenticated: false }],
  ])("%s: drops everything loaded, without asking for it again", async (_, me) => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify(me), { headers: { "Content-Type": "application/json" } }));
    const client = new QueryClient();
    const queryFn = vi.fn(async () => 1);
    for (const k of [["pve", "x"], ["host", "sensors"], ["agents"], ["hosts", "a", "online"]]) client.setQueryData(k, 1);
    const unsubscribe = new QueryObserver(client, { queryKey: ["agents"], queryFn, staleTime: Infinity }).subscribe(() => {});
    await prefetchMe(client);
    expect(client.getQueryCache().getAll().map((x) => x.queryKey)).toEqual([qk.me]);
    expect(queryFn).not.toHaveBeenCalled();
    unsubscribe();
    client.clear();
  });
});

describe("useNodeStatus", () => {
  const probe = (node: string | undefined, options?: { interval?: number | false }, withSelect = false) => {
    const client = new QueryClient();
    const Probe = () => (withSelect ? useNodeStatus(node, nodeHeadline, options) : useNodeStatus(node, undefined, options), null);
    renderToString(createElement(QueryClientProvider, { client }, createElement(Probe)));
    const query = client.getQueryCache().find({ queryKey: qk.nodeStatus(node ?? "") });
    const opts = query?.options as { enabled?: boolean; refetchInterval?: number | false } | undefined;
    const out = { enabled: opts?.enabled, refetchInterval: opts?.refetchInterval };
    client.clear();
    return out;
  };

  it("polls at POLL_MS by default and respects a custom interval", () => {
    expect(probe("pve")).toEqual({ enabled: true, refetchInterval: POLL_MS });
    expect(probe("pve", {})).toEqual({ enabled: true, refetchInterval: POLL_MS });
    expect(probe("pve", { interval: SLOW_POLL_MS }, true)).toEqual({ enabled: true, refetchInterval: SLOW_POLL_MS });
    expect(probe("pve", { interval: false })).toEqual({ enabled: true, refetchInterval: false });
    expect(probe(undefined, { interval: false })).toEqual({ enabled: false, refetchInterval: false });
  });
});
