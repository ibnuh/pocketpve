import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const get = vi.hoisted(() => vi.fn());
vi.mock("./api.ts", async (original) => ({ ...(await original<typeof import("./api.ts")>()), pve: { get } }));

import { qk, queryClient } from "./queries.ts";
import { waitForTask } from "./task-wait.ts";

const UPID = "UPID:pve:000A1B2C:0123ABCD:6566A1B2:qmclone:112:root@pam!pocketpve:";

describe("waitForTask and the app lock", () => {
  let visibility = "hidden";
  let listeners: (() => void)[] = [];
  const store = new Map<string, string>();
  const show = () => {
    visibility = "visible";
    for (const fn of [...listeners]) fn();
  };

  beforeEach(() => {
    visibility = "hidden";
    listeners = [];
    store.clear();
    get.mockReset().mockResolvedValue({ status: "stopped", exitstatus: "OK" });
    vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) });
    vi.stubGlobal("document", {
      get visibilityState() {
        return visibility;
      },
      addEventListener: (_: string, fn: () => void) => listeners.push(fn),
      removeEventListener: (_: string, fn: () => void) => (listeners = listeners.filter((l) => l !== fn)),
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("asks nothing from a hidden page while a lock is on, and goes on once it is shown", async () => {
    store.set("pocketpve.lockMinutes", "5");
    const done = waitForTask(UPID, async () => {});
    await new Promise((r) => setTimeout(r, 10));
    expect(get).not.toHaveBeenCalled();
    show();
    expect(await done).toBe(true);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("also waits when only the session says a lock is on (nothing could be stored)", async () => {
    queryClient.setQueryData(qk.me, { authenticated: true, locked: false, lock: { minutes: 5 } });
    const done = waitForTask(UPID, async () => {});
    await new Promise((r) => setTimeout(r, 10));
    expect(get).not.toHaveBeenCalled();
    show();
    expect(await done).toBe(true);
    queryClient.clear();
  });

  it("goes on in the background without a lock", async () => {
    expect(await waitForTask(UPID, async () => {})).toBe(true);
  });
});
