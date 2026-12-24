import { QueryObserver } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lockNow, showLocked, unlockWithPassword, watchIdle } from "./applock.ts";
import { lockPending, settleLock } from "./lock-pending.ts";
import type { Me } from "./pve-types.ts";
import { clearSession, prefetchMe, qk, queryClient } from "./queries.ts";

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

describe("showLocked and a session check under way", () => {
  it("is not undone by the older answer", async () => {
    const answers: ((r: Response) => void)[] = [];
    vi.stubGlobal("fetch", () => new Promise<Response>((r) => answers.push(r)));
    queryClient.setQueryData(qk.me, unlockedMe);
    const queryFn = ({ signal }: { signal: AbortSignal }) => fetch("/api/auth/me", { signal }).then((r) => r.json() as Promise<Me>);
    const observer = new QueryObserver(queryClient, { queryKey: qk.me, queryFn, staleTime: Infinity });
    const unsubscribe = observer.subscribe(() => {});
    void queryClient.invalidateQueries({ queryKey: qk.me });
    await new Promise((r) => setTimeout(r, 5));

    showLocked({ refetch: false });
    const me = () => queryClient.getQueryData<Me>(qk.me);
    expect(me()).toMatchObject({ locked: true });
    answers[0]!(new Response(JSON.stringify(unlockedMe)));
    await new Promise((r) => setTimeout(r, 5));
    expect(me()).toMatchObject({ locked: true });
    expect(queryClient.getQueryState(qk.me)).toMatchObject({ status: "success", fetchStatus: "idle" });

    // Asking again still works.
    const again = queryClient.invalidateQueries({ queryKey: qk.me });
    await new Promise((r) => setTimeout(r, 5));
    answers[1]!(new Response(JSON.stringify({ ...unlockedMe, locked: true, fresh: true })));
    await again;
    expect(me()).toMatchObject({ fresh: true });
    unsubscribe();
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

describe("watchIdle", () => {
  afterEach(() => vi.useRealTimers());

  it("locks on the first key after the limit instead of starting over", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const win = new EventTarget();
    vi.stubGlobal("window", win);
    vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible", documentElement: { dataset: {} } }));
    const fetched = vi.fn((_url: string) => new Promise<Response>(() => {}));
    vi.stubGlobal("fetch", fetched);
    queryClient.setQueryData(qk.me, unlockedMe);
    const stop = watchIdle(1);
    const key = () => {
      const e = new Event("keydown", { cancelable: true });
      win.dispatchEvent(e);
      return e.defaultPrevented;
    };

    vi.setSystemTime(Date.now() + 59_000);
    expect(key()).toBe(false);
    expect(fetched).not.toHaveBeenCalled();
    vi.setSystemTime(Date.now() + 60_000);
    expect(key()).toBe(true);
    expect(queryClient.getQueryData<Me>(qk.me)).toMatchObject({ locked: true });
    expect(fetched.mock.calls[0]?.[0]).toBe("/api/lock/lock");
    stop();
  });

  it("runs the idle time on across a hide and show", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const doc = Object.assign(new EventTarget(), { visibilityState: "visible", documentElement: { dataset: {} } });
    vi.stubGlobal("window", new EventTarget());
    vi.stubGlobal("document", doc);
    vi.stubGlobal("fetch", () => new Promise<Response>(() => {}));
    queryClient.setQueryData(qk.me, unlockedMe);
    const stop = watchIdle(5);
    const locked = () => (queryClient.getQueryData<Me>(qk.me) as { locked?: boolean }).locked;
    const away = (seconds: number) => {
      doc.visibilityState = "hidden";
      doc.dispatchEvent(new Event("visibilitychange"));
      vi.setSystemTime(Date.now() + seconds * 1000);
      doc.visibilityState = "visible";
      doc.dispatchEvent(new Event("visibilitychange"));
    };

    vi.setSystemTime(Date.now() + 170_000);
    away(60); // another app for a moment, within the limit
    expect(locked()).toBe(false);
    away(80); // 310 s since the last touch or key
    expect(locked()).toBe(true);
    stop();
  });

  it("swallows the click of a touch that came too late, also once the watcher is gone", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const win = new EventTarget();
    vi.stubGlobal("window", win);
    vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible", documentElement: { dataset: {} } }));
    vi.stubGlobal("fetch", () => new Promise<Response>(() => {}));
    queryClient.setQueryData(qk.me, unlockedMe);
    const stop = watchIdle(1);
    const send = (type: string) => {
      const e = new Event(type, { cancelable: true });
      win.dispatchEvent(e);
      return e.defaultPrevented;
    };

    send("pointerdown");
    expect(send("click")).toBe(false);
    vi.setSystemTime(Date.now() + 60_000);
    send("pointerdown");
    stop(); // the lock screen takes the shell away
    expect(send("click")).toBe(true);
    expect(send("click")).toBe(false);
  });
});

describe("the idle time across a reload", () => {
  const KEY = "pocketpve.lastTouch";
  const store = new Map<string, string>();
  let win: EventTarget;
  let doc: EventTarget & { visibilityState: string };

  beforeEach(() => {
    store.clear();
    vi.useFakeTimers({ toFake: ["Date"] });
    win = new EventTarget();
    doc = Object.assign(new EventTarget(), { visibilityState: "visible", documentElement: { dataset: {} } });
    vi.stubGlobal("window", win);
    vi.stubGlobal("document", doc);
    vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) });
    vi.stubGlobal("fetch", () => new Promise<Response>(() => {}));
    queryClient.setQueryData(qk.me, unlockedMe);
  });
  afterEach(() => vi.useRealTimers());

  const locked = () => (queryClient.getQueryData<Me>(qk.me) as { locked?: boolean }).locked;
  const later = (seconds: number) => vi.setSystemTime(Date.now() + seconds * 1000);
  const key = () => win.dispatchEvent(new Event("keydown", { cancelable: true }));
  const stored = () => Number(store.get(KEY));

  it("goes on from the last touch, and locks at once past the limit", () => {
    watchIdle(1)();
    later(40);
    const again = watchIdle(1);
    expect(locked()).toBe(false);
    again();
    later(30); // 70 s since the last input, two reloads
    watchIdle(1)();
    expect(locked()).toBe(true);
    expect(store.has(KEY)).toBe(false);
  });

  it("is written every few seconds and when the page is hidden", () => {
    const stop = watchIdle(5);
    later(1);
    key();
    const first = stored();
    expect(first).toBe(Date.now());
    later(2);
    key();
    expect(stored()).toBe(first);
    doc.visibilityState = "hidden";
    doc.dispatchEvent(new Event("visibilitychange"));
    expect(stored()).toBe(Date.now());
    later(2);
    key();
    win.dispatchEvent(new Event("pagehide"));
    expect(stored()).toBe(Date.now());
    stop();
  });

  it("counts a check with the provider that took longer than the limit, and nothing older", () => {
    const verified = (verifiedAgo: number) =>
      queryClient.setQueryData(qk.me, { ...unlockedMe, lock: { minutes: 1, locked: false, unlockedUntil: null, verifiedAgo } } as unknown as Me);
    store.set(KEY, String(Date.now() - 90_000));
    verified(2_000);
    watchIdle(1)();
    expect(locked()).toBe(false);
    expect(stored()).toBe(Date.now() - 2_000);
    // The lock turned on long after the sign-in starts from now.
    store.delete(KEY);
    verified(3_600_000);
    watchIdle(1)();
    expect(locked()).toBe(false);
    // And going away and back without a check still locks.
    store.set(KEY, String(Date.now() - 90_000));
    verified(80_000);
    watchIdle(1)();
    expect(locked()).toBe(true);
  });

  it("takes a future or nonsense time as now", () => {
    for (const bad of [String(Date.now() + 3_600_000), "soon", "-5"]) {
      store.set(KEY, bad);
      watchIdle(1)();
      expect(locked()).toBe(false);
      expect(stored()).toBe(Date.now());
    }
  });

  it("is gone after a lock, a sign-out and an unlock, so that the next one starts from now", async () => {
    store.set(KEY, "1000");
    showLocked({ refetch: false });
    expect(store.has(KEY)).toBe(false);
    store.set(KEY, "1000");
    clearSession();
    expect(store.has(KEY)).toBe(false);
    store.set(KEY, "1000");
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ ok: true })));
    await unlockWithPassword("x");
    expect(store.has(KEY)).toBe(false);
  });

  it("counts a touch in another tab, and does not bring back a time another tab removed", () => {
    const stop = watchIdle(1);
    later(50);
    store.set(KEY, String(Date.now())); // the other tab
    later(20);
    key();
    expect(locked()).toBe(false);
    store.delete(KEY); // the other tab locked
    later(10);
    key();
    doc.visibilityState = "hidden";
    doc.dispatchEvent(new Event("visibilitychange"));
    expect(store.has(KEY)).toBe(false);
    stop();
  });
});
