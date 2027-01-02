import { describe, expect, it, vi } from "vitest";
import { commandRow, guestCommands } from "../components/QuickSwitcher.tsx";
import type { AuthedMe, GuestResource } from "./pve-types.ts";

// Node's own localStorage warns when the modules behind the switcher touch it.
vi.hoisted(() => vi.stubGlobal("localStorage", undefined));

const me = { authenticated: true, readOnly: false, protectedVmids: [] } as unknown as AuthedMe;
const web = { id: "lxc/104", type: "lxc", vmid: 104, node: "pve", name: "web", status: "running" } as GuestResource;
const actions = (hostName: string | undefined) =>
  guestCommands(me)
    .filter((c) => c.when(web))
    .map((c) => commandRow(web, c, { me, cluster: false, hostName, onConfirmPower: () => {} }));

describe("quick switcher commands", () => {
  it("name their host on All hosts, like the guests above them", () => {
    const stop = actions("lab").find((a) => a.key === "action:stop:lxc/104");
    expect(stop?.detail).toBe("lab · CT 104");
    expect(actions("lab").every((a) => a.detail?.startsWith("lab · "))).toBe(true);
    expect(actions(undefined).find((a) => a.key === "action:stop:lxc/104")?.detail).toBe("CT 104");
  });

  it("are those the guest's state and the server allow", () => {
    const offered = (who: Partial<AuthedMe>, g: Partial<GuestResource>) =>
      guestCommands({ ...me, ...who } as AuthedMe)
        .filter((c) => c.when({ ...web, ...g } as GuestResource))
        .map((c) => c.action);
    expect(offered({}, {})).toEqual(["console", "shutdown", "reboot", "stop"]);
    expect(offered({}, { status: "stopped" })).toEqual(["start"]);
    expect(offered({ protectedVmids: [104] }, {})).toEqual(["console"]);
    expect(offered({ readOnly: true }, {})).toEqual([]);
  });
});
