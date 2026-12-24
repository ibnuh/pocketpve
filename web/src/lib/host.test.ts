import { afterEach, describe, expect, it, vi } from "vitest";
import { pve } from "./api.ts";
import { getHostId, reconcileHost, setHostId, takeHostParam, withHost } from "./host.ts";
import { mutationBlock } from "./queries.ts";
import type { AuthedMe, HostInfo } from "./pve-types.ts";
import { wsUrl } from "./term-socket.ts";

const host = (id: string, node: string, protectedVmids: number[], sensors = false): HostInfo => ({
  id,
  name: id.toUpperCase(),
  pve: { url: `https://${id}.test:8006`, tokenId: `root@pam!${id}` },
  node,
  protectedVmids,
  features: { sensors, nodeShell: "pve" },
});
const a = host("a", "node-a", [100], true);
const b = host("b", "node-b", [200]);
const me: AuthedMe = { authenticated: true, ...a, readOnly: false, hosts: [a, b] };

afterEach(() => {
  setHostId(null);
  vi.unstubAllGlobals();
});

describe("withHost", () => {
  it("puts the selected host's node, guards and features on top", () => {
    expect(withHost(me, "b")).toMatchObject({ node: "node-b", protectedVmids: [200], features: { sensors: false }, pve: b.pve });
    expect(withHost(me, null)).toMatchObject({ node: "node-a", protectedVmids: [100] });
    // An id the server does not have: the first host.
    expect(withHost(me, "gone")).toMatchObject({ node: "node-a" });
    // A server without `hosts` (older version) is left alone.
    const { hosts: _, ...old } = me;
    expect(withHost(old, "b")).toEqual(old);
  });
  it("makes mutationBlock follow the selected host", () => {
    const onB = withHost(me, "b") as AuthedMe;
    expect(mutationBlock(onB, 200)).toMatch(/protected/);
    expect(mutationBlock(onB, 100)).toBeUndefined();
    expect(mutationBlock(withHost(me, "a") as AuthedMe, 100)).toMatch(/protected/);
  });
});

describe("host selection", () => {
  it("takes ?host= out of a deep link", () => {
    const replace = vi.fn();
    expect(takeHostParam({ href: "https://app.test/guests/qemu/100?host=b&x=1#top" }, replace)).toBe("b");
    expect(replace).toHaveBeenCalledWith("/guests/qemu/100?x=1#top");
    expect(takeHostParam({ href: "https://app.test/" }, replace)).toBeNull();
    expect(takeHostParam(undefined)).toBeNull();
    // Taken off the address, but not used: the browser would refuse to send it in a header.
    for (const bad of ["%E2%82%AC", "a%0Ab", "A", "", "x".repeat(33)]) {
      expect(takeHostParam({ href: `https://app.test/?host=${bad}` }, replace)).toBeNull();
      expect(replace).toHaveBeenLastCalledWith("/");
    }
  });
  it("forgets an id the server does not list", () => {
    setHostId("b");
    reconcileHost(["a", "b"]);
    expect(getHostId()).toBe("b");
    reconcileHost(["a"]);
    expect(getHostId()).toBeNull();
  });
  it("names the host in websocket URLs", () => {
    const loc = { protocol: "https:", host: "app.test" };
    expect(wsUrl("/api/console/term?kind=node&node=n", loc, "b")).toBe("wss://app.test/api/console/term?kind=node&node=n&host=b");
    expect(wsUrl("/api/console/vnc/abc", loc, "b c")).toBe("wss://app.test/api/console/vnc/abc?host=b%20c");
    expect(wsUrl("/x", loc, null)).toBe("wss://app.test/x");
  });
});

describe("api client", () => {
  it("sends X-PocketPVE-Host only when a host is selected", async () => {
    const fetch = vi.fn(async () => new Response("[]"));
    vi.stubGlobal("fetch", fetch);
    await pve.get("version");
    setHostId("b");
    await pve.get("version");
    const headers = fetch.mock.calls.map((c) => (c as unknown as [string, RequestInit])[1].headers as Record<string, string>);
    expect(headers[0]).not.toHaveProperty("X-PocketPVE-Host");
    expect(headers[1]).toMatchObject({ "X-PocketPVE-Host": "b" });
  });
  it("drops a read that comes back after the host was switched, but not a write", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    vi.stubGlobal("fetch", async () => {
      await gate;
      return new Response('"UPID:x"');
    });
    setHostId("a");
    const read = pve.get("cluster/resources");
    const write = pve.post("nodes/n/qemu/101/status/start");
    setHostId("b");
    release();
    await expect(read).rejects.toMatchObject({ name: "AbortError" });
    await expect(write).resolves.toBe("UPID:x");
  });
});
