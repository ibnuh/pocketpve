import { describe, expect, it, vi } from "vitest";
import { resourceEntries } from "../components/QuickSwitcher.tsx";
import type { AuthedMe, ClusterResource } from "./pve-types.ts";

// Node's own localStorage warns when the modules behind the switcher touch it.
vi.hoisted(() => vi.stubGlobal("localStorage", undefined));

const me = { authenticated: true, readOnly: false, protectedVmids: [] } as unknown as AuthedMe;
const data: ClusterResource[] = [{ id: "lxc/104", type: "lxc", vmid: 104, node: "pve", name: "web", status: "running" } as ClusterResource];
const actions = (hostName: string | undefined) => resourceEntries(me, data, [], [], "default", hostName, () => {}).guestActions;

describe("quick switcher commands", () => {
  it("name their host on All hosts, like the guests above them", () => {
    const stop = actions("lab").find((a) => a.key === "action:stop:lxc/104");
    expect(stop?.detail).toBe("lab · CT 104");
    expect(actions("lab").every((a) => a.detail?.startsWith("lab · "))).toBe(true);
    expect(actions(undefined).find((a) => a.key === "action:stop:lxc/104")?.detail).toBe("CT 104");
  });
});
