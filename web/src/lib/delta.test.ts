import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GET_TIMEOUT_MS } from "./api.ts";
import { applyPatch, heldOf } from "./delta.ts";
import { setHostId } from "./host.ts";
import { forgetPowerTasks, notePowerTask, withPowerTasks } from "./power-state.ts";
import type { ClusterResource } from "./pve-types.ts";
import { qk, resourcesQuery } from "./queries.ts";

const rows = (cpu = 0.1) =>
  [
    { id: "lxc/100", type: "lxc", vmid: 100, node: "pve", status: "stopped", cpu: 0 },
    { id: "qemu/101", type: "qemu", vmid: 101, node: "pve", status: "running", cpu },
  ] as ClusterResource[];

type Answer = { status?: number; tag?: string; body?: unknown };
const clients: QueryClient[] = [];

/** A screen that reads the resources, and a server that gives these answers in turn. */
function screen(...answers: Answer[]) {
  const sent: Record<string, string>[] = [];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    sent.push(init.headers as Record<string, string>);
    const { status = 200, tag, body } = answers.shift()!;
    return new Response(body === undefined ? null : JSON.stringify(body), { status, headers: tag ? { ETag: tag } : {} });
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(client);
  const select = vi.fn((d: ClusterResource[]) => d.map((r) => r.status));
  const observer = new QueryObserver(client, { ...resourcesQuery, select });
  observer.trackProp("data");
  const drawn = vi.fn();
  const read = async () => {
    await client.refetchQueries({ queryKey: qk.resources });
    return client.getQueryData<ClusterResource[]>(qk.resources)!;
  };
  return { client, sent, select, drawn, read, start: () => observer.subscribe(drawn) };
}

afterEach(() => {
  for (const c of clients.splice(0)) c.clear();
  forgetPowerTasks();
  setHostId(null);
  vi.unstubAllGlobals();
});

describe("applyPatch", () => {
  it("keeps every part that did not change", () => {
    const old = { hosts: [{ id: "a", list: [1, 2] }, { id: "b", list: [3] }], at: 1 };
    const next = applyPatch(old, { at: 2, hosts: { "1": { list: [[4, 5]] } } }) as typeof old;
    expect(next).toEqual({ hosts: [{ id: "a", list: [1, 2] }, { id: "b", list: [4, 5] }], at: 2 });
    expect(next.hosts[0]).toBe(old.hosts[0]);
    expect(old.hosts[1]!.list).toEqual([3]);
  });
});

describe("a polled answer", () => {
  it("is asked for by its tag, and when nothing changed nothing is selected or drawn", async () => {
    const s = screen({ tag: '"e.1"', body: rows() }, { status: 304, tag: '"e.1"' });
    s.start();
    await vi.waitFor(() => expect(s.client.getQueryData(qk.resources)).toBeDefined());
    const before = s.client.getQueryData(qk.resources);
    const [selected, drawn] = [s.select.mock.calls.length, s.drawn.mock.calls.length];
    expect(await s.read()).toBe(before);
    expect(s.sent[0]).not.toHaveProperty("If-None-Match");
    expect(s.sent[1]).toMatchObject({ "If-None-Match": '"e.1"', "A-IM": "pocketpve-patch" });
    expect(s.select).toHaveBeenCalledTimes(selected);
    expect(s.drawn).toHaveBeenCalledTimes(drawn);
  });

  it("takes a patch, and asks by its tag from then on", async () => {
    const s = screen({ tag: '"e.1"', body: rows() }, { status: 226, tag: '"e.2"', body: { "1": { cpu: 0.7 } } }, { status: 304 });
    await s.client.fetchQuery(resourcesQuery);
    const before = s.client.getQueryData<ClusterResource[]>(qk.resources)!;
    const after = (await s.client.fetchQuery(resourcesQuery)) as ClusterResource[];
    expect(after).toEqual(rows(0.7));
    expect(after[0]).toBe(before[0]);
    // Cached as it is, and it does not keep the older one in memory.
    expect(s.client.getQueryData(qk.resources)).toBe(after);
    expect(heldOf(after)).toEqual({ tag: '"e.2"', value: after });
    const cached = s.client.getQueryData(qk.resources);
    await s.client.fetchQuery(resourcesQuery);
    expect(s.client.getQueryData(qk.resources)).toBe(cached);
    expect(s.sent[2]).toMatchObject({ "If-None-Match": '"e.2"' });
  });

  it("is still known after a whole answer shared parts with the one before", async () => {
    const s = screen({ tag: '"e.1"', body: rows() }, { tag: '"f.1"', body: rows(0.5) }, { status: 226, tag: '"f.2"', body: { "1": { cpu: 0.6 } } });
    for (let i = 0; i < 3; i++) await s.client.fetchQuery(resourcesQuery);
    expect(s.sent[2]).toMatchObject({ "If-None-Match": '"f.1"' });
    expect(s.client.getQueryData(qk.resources)).toEqual(rows(0.6));
  });

  it("patches what the server sent, not what the app shows ahead of it", async () => {
    const s = screen({ tag: '"e.1"', body: rows() }, { status: 304 }, { status: 226, tag: '"e.2"', body: { "1": { cpu: 0.7 } } }, { status: 304 });
    await s.client.fetchQuery(resourcesQuery);
    notePowerTask("vzstart", "100");
    s.client.setQueryData<ClusterResource[]>(qk.resources, (d) => withPowerTasks(d!));
    const status = () => s.client.getQueryData<ClusterResource[]>(qk.resources)![0]!.status;
    expect(status()).toBe("running");
    await s.client.fetchQuery(resourcesQuery);
    await s.client.fetchQuery(resourcesQuery);
    expect(status()).toBe("running");
    // Not trusted any more: what the server said comes back, without it having to send it again.
    forgetPowerTasks();
    await s.client.fetchQuery(resourcesQuery);
    expect(s.client.getQueryData(qk.resources)).toEqual(rows(0.7));
  });

  it("is not asked about for another host, nor once the data is gone", async () => {
    const s = screen({ tag: '"e.1"', body: rows() }, { tag: '"g.1"', body: rows() }, { tag: '"e.1"', body: rows() });
    await s.client.fetchQuery(resourcesQuery);
    await s.client.fetchQuery({ ...resourcesQuery, meta: { host: "b" } });
    s.client.removeQueries({ queryKey: qk.resources });
    await s.client.fetchQuery(resourcesQuery);
    for (const headers of s.sent) expect(headers).not.toHaveProperty("If-None-Match");
  });

  it("without a tag, from an older server, is read whole each time", async () => {
    const s = screen({ body: rows() }, { body: rows(0.9) });
    await s.client.fetchQuery(resourcesQuery);
    expect(heldOf(s.client.getQueryData(qk.resources))).toBeUndefined();
    expect(await s.client.fetchQuery(resourcesQuery)).toEqual(rows(0.9));
  });

  describe("on a slow link", () => {
    const whole = () => new Response(JSON.stringify(rows()), { headers: { ETag: '"e.1"' } });
    const patch = '{"1":{"cpu":0.7}}';
    /** A patch in pieces with almost the whole limit between them; cut short, it goes silent. */
    const slowPatch = (pieces: number, init: RequestInit) =>
      new Response(
        new ReadableStream({
          async start(controller) {
            init.signal?.addEventListener("abort", () => controller.error(init.signal!.reason));
            for (let i = 0; i < pieces; i++) {
              await new Promise((resolve) => setTimeout(resolve, GET_TIMEOUT_MS - 1));
              controller.enqueue(new TextEncoder().encode(patch.slice(i * 6, i * 6 + 6)));
            }
            if (pieces * 6 >= patch.length) controller.close();
          },
        }),
        { status: 226, headers: { ETag: '"e.2"' } },
      );
    /** The whole answer, then patches of so many pieces. */
    function slowScreen(...pieces: number[]) {
      vi.useFakeTimers();
      const tags: unknown[] = [];
      vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
        tags.push((init.headers as Record<string, string>)["If-None-Match"]);
        return tags.length === 1 ? whole() : slowPatch(pieces.shift()!, init);
      });
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      clients.push(client);
      return { client, tags };
    }
    afterEach(() => void vi.useRealTimers());

    it("is patched however long the patch takes", async () => {
      const { client, tags } = slowScreen(3);
      await client.fetchQuery(resourcesQuery);
      const got = client.fetchQuery(resourcesQuery).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(3 * GET_TIMEOUT_MS);
      expect(await got).toEqual(rows(0.7));
      expect(tags).toEqual([undefined, '"e.1"']);
    });

    it("stays what it was when a patch is cut short, and is asked about by the same tag again", async () => {
      const { client, tags } = slowScreen(2, 3);
      const before = await client.fetchQuery(resourcesQuery);
      const cut = client.fetchQuery(resourcesQuery).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(3 * GET_TIMEOUT_MS);
      expect(await cut).toMatchObject({ status: 0, timedOut: true });
      expect(client.getQueryData(qk.resources)).toBe(before);
      const got = client.fetchQuery(resourcesQuery).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(3 * GET_TIMEOUT_MS);
      expect(await got).toEqual(rows(0.7));
      expect(tags).toEqual([undefined, '"e.1"', '"e.1"']);
    });
  });
});
