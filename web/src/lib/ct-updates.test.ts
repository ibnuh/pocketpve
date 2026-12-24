import { describe, expect, it, vi } from "vitest";
import { checkCt, createPool, ctSummary, updateSnapshotName, type CtResult } from "./ct-updates.ts";
import { forgetHosts, sameSession } from "./host-memory.ts";
import { queryClient } from "./queries.ts";
import { termSocketPath } from "./term-socket.ts";

const result = (over: Partial<CtResult> = {}): CtResult => ({ status: "ok", readAt: 1, listsAt: null, packages: [], security: 0, held: [], removed: [], rebootRequired: false, ...over });
const pkg = { name: "a", from: "1", to: "2", security: true };

describe("container updates", () => {
  it("says what was found in one line", () => {
    expect(ctSummary(result())).toBe("Up to date");
    expect(ctSummary(result({ held: ["x"] }))).toBe("Up to date, 1 held back");
    expect(ctSummary(result({ packages: [pkg], security: 1 }))).toBe("1 update");
    expect(ctSummary(result({ packages: [pkg, { ...pkg, name: "b" }] }))).toBe("2 updates");
    expect(ctSummary(result({ status: "unsupported" }))).toContain("Not supported");
  });
  it("names the snapshot so Proxmox takes it", () => {
    const name = updateSnapshotName(new Date(2026, 11, 31, 23, 59, 59));
    expect(name).toBe("before-update-20261231-235959");
    expect(name).toMatch(/^[a-z][a-z0-9_-]{1,39}$/i);
  });
  it("runs a few at a time", async () => {
    const pool = createPool(2);
    let active = 0;
    let most = 0;
    await Promise.all(
      Array.from({ length: 7 }, () =>
        pool(async () => {
          most = Math.max(most, ++active);
          await new Promise((r) => setTimeout(r, 5));
          active--;
        }),
      ),
    );
    expect(most).toBe(2);
  });
  it("keeps no answer that arrives after a lock or sign-out", async () => {
    let answer!: () => void;
    const fetch = vi.fn(() => new Promise<Response>((resolve) => (answer = () => resolve(new Response('{"vmid":101}', { headers: { "Content-Type": "application/json" } })))));
    vi.stubGlobal("fetch", fetch);
    try {
      for (const locked of [false, true]) {
        queryClient.clear();
        const current = sameSession();
        const check = checkCt(101);
        await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(locked ? 2 : 1));
        if (locked) forgetHosts(); // what a lock and a sign-out both do
        answer();
        await check;
        expect(current()).toBe(!locked);
        expect(queryClient.getQueryData(["host", "ct-updates", 101]) !== undefined).toBe(!locked);
      }
    } finally {
      queryClient.clear();
      vi.unstubAllGlobals();
    }
  });
  it("names the container in the terminal address", () => {
    expect(termSocketPath({ kind: "ct-upgrade", node: "pve", vmid: 101 })).toBe("/api/console/term?kind=ct-upgrade&node=pve&vmid=101");
  });
});
