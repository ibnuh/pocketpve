import { QueryObserver } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { lockNow, showLocked } from "./applock.ts";
import { lockPending, settleLock } from "./lock-pending.ts";
import type { Me } from "./pve-types.ts";
import { prefetchMe, qk, queryClient } from "./queries.ts";

afterEach(async () => {
  // Whatever a test left waiting to be sent.
  vi.stubGlobal("fetch", async () => new Response("{}"));
  await settleLock();
  queryClient.clear();
  vi.unstubAllGlobals();
});

const unlockedMe = { authenticated: true, locked: false, lock: { minutes: 5, locked: false, unlockedUntil: null } } as unknown as Me;

describe("showLocked", () => {
  it("drops every cached answer but the session and shows the lock screen", () => {
    queryClient.setQueryData(qk.me, unlockedMe);
    for (const k of [["pve", "x"], ["host"], ["agents"], ["backups"], ["forecast", "storage"], ["alerts"]]) queryClient.setQueryData(k, 1);
    vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
    showLocked({ refetch: false });
    expect(queryClient.getQueryCache().getAll().map((q) => q.queryKey)).toEqual([qk.me]);
    expect(queryClient.getQueryData<Me>(qk.me)).toMatchObject({ authenticated: true, locked: true });
  });
});

describe("lockNow", () => {
  it("asks the session again only after the server has locked", async () => {
    const calls: string[] = [];
    let release!: () => void;
    const locked = new Promise<void>((r) => (release = r));
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        calls.push(url);
        if (url === "/api/lock/lock") await locked;
        const body = url === "/api/auth/me" ? { ...unlockedMe, locked: true } : { ok: true };
        return new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
      }),
    );
    queryClient.setQueryData(qk.me, unlockedMe);
    const observer = new QueryObserver(queryClient, { queryKey: qk.me, queryFn: () => fetch("/api/auth/me").then((r) => r.json()), staleTime: Infinity });
    const unsubscribe = observer.subscribe(() => {});

    const done = lockNow();
    await new Promise((r) => setTimeout(r, 20));
    expect(calls).toEqual(["/api/lock/lock"]);
    release();
    await done;
    expect(calls).toEqual(["/api/lock/lock", "/api/auth/me"]);
    unsubscribe();
  });
});

describe("a lock the server could not be told about", () => {
  it("stays, and is sent before the session is asked for again", async () => {
    let online = false;
    let locked = false;
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      if (!online) throw new TypeError("offline");
      calls.push(url);
      if (url === "/api/lock/lock") locked = true;
      return new Response(JSON.stringify(url === "/api/auth/me" ? { ...unlockedMe, locked } : { ok: true }));
    });
    queryClient.setQueryData(qk.me, unlockedMe);
    await lockNow();
    expect(lockPending()).toBe(true);
    expect(queryClient.getQueryData<Me>(qk.me)).toMatchObject({ locked: true });
    online = true;
    await queryClient.invalidateQueries({ queryKey: qk.me });
    await prefetchMe();
    expect(calls).toEqual(["/api/lock/lock", "/api/auth/me"]);
    expect(queryClient.getQueryData<Me>(qk.me)).toMatchObject({ locked: true });
    expect(lockPending()).toBe(false);
  });
  it("is settled by any answer of the server's own", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ message: "unauthenticated" }), { status: 401 }));
    await lockNow();
    expect(lockPending()).toBe(false);
  });
});
