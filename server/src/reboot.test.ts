import { describe, expect, it, vi } from "vitest";
import type { Pve } from "./pve.ts";
import {
  REBOOT_CACHE_MS,
  checkViaApi,
  compareKernels,
  createRebootCheck,
  evaluateReboot,
  kernelOfPackage,
  newestKernel,
  parseRebootReport,
} from "./reboot.ts";

// Captured from a PVE 9 host running 7.0.14-28 with 7.0.14-30 installed.
const report = `@@kernel 7.0.14-28-pve
@@flag 0
@@deb proxmox-kernel-7.0 ii
@@deb proxmox-kernel-7.0.14-26-pve un
@@deb proxmox-kernel-7.0.14-26-pve-signed ii
@@deb proxmox-kernel-7.0.14-28-pve ii
@@deb proxmox-kernel-7.0.14-30-pve un
@@deb proxmox-kernel-7.0.14-30-pve-signed ii
@@deb proxmox-kernel-helper ii
@@deb pve-kernel-7.0.14-28-pve un
@@end
`;

describe("kernel packages", () => {
  it("maps image packages to their release and skips everything else", () => {
    expect(kernelOfPackage("proxmox-kernel-7.0.14-30-pve-signed")).toBe("7.0.14-30-pve");
    expect(kernelOfPackage("proxmox-kernel-6.8.12-4-pve")).toBe("6.8.12-4-pve");
    expect(kernelOfPackage("pve-kernel-5.15.158-2-pve")).toBe("5.15.158-2-pve");
    for (const other of ["proxmox-kernel-7.0", "proxmox-kernel-helper", "proxmox-headers-7.0.14-30-pve", "proxmox-ve", "pve-kernel-6.2"])
      expect([other, kernelOfPackage(other)]).toEqual([other, null]);
  });
  it("compares releases numerically", () => {
    expect(compareKernels("6.8.12-10-pve", "6.8.12-9-pve")).toBeGreaterThan(0);
    expect(compareKernels("6.8.9-1-pve", "6.8.12-1-pve")).toBeLessThan(0);
    expect(compareKernels("7.0.14-28-pve", "7.0.14-28-pve")).toBe(0);
    expect(compareKernels("7.0.0-1-pve", "6.17.2-3-pve")).toBeGreaterThan(0);
  });
  it("finds the newest installed image", () => {
    expect(newestKernel(["proxmox-kernel-6.8.12-9-pve-signed", "proxmox-kernel-6.8.12-10-pve-signed", "proxmox-kernel-6.8"])).toBe("6.8.12-10-pve");
    expect(newestKernel(["proxmox-ve", "proxmox-kernel-helper"])).toBeNull();
  });
});

describe("evaluateReboot", () => {
  it("needs a reboot when a newer kernel is installed or the flag is set", () => {
    const base = { source: "api" as const, flag: null, now: 1 };
    expect(evaluateReboot({ ...base, runningKernel: "6.8.12-9-pve", installed: ["proxmox-kernel-6.8.12-10-pve-signed"] })).toMatchObject({
      required: true,
      kernelPending: true,
      newestKernel: "6.8.12-10-pve",
    });
    expect(evaluateReboot({ ...base, runningKernel: "6.8.12-10-pve", installed: ["proxmox-kernel-6.8.12-10-pve-signed"] })).toMatchObject({
      required: false,
      kernelPending: false,
    });
    // An older kernel left installed, or a newer running one, is no reason.
    expect(evaluateReboot({ ...base, runningKernel: "6.8.12-10-pve", installed: ["proxmox-kernel-6.8.12-4-pve"] }).required).toBe(false);
    expect(
      evaluateReboot({ source: "ssh", runningKernel: "6.8.12-10-pve", installed: [], flag: true, packages: ["libc6", "libc6"] }),
    ).toMatchObject({ required: true, kernelPending: false, flag: true, packages: ["libc6"] });
    expect(evaluateReboot({ ...base, runningKernel: null, installed: ["proxmox-kernel-6.8.12-10-pve"] }).required).toBe(false);
  });
});

describe("parseRebootReport", () => {
  it("reads the real host output, ignoring packages that are not installed", () => {
    expect(parseRebootReport(report, 5)).toEqual({
      available: true,
      required: true,
      source: "ssh",
      flag: false,
      packages: [],
      runningKernel: "7.0.14-28-pve",
      newestKernel: "7.0.14-30-pve",
      kernelPending: true,
      checkedAt: 5,
    });
  });
  it("reads the flag and its packages", () => {
    const out = "@@kernel 6.8.12-10-pve\n@@flag 1\n@@pkg libc6\n@@pkg dbus\n@@deb proxmox-kernel-6.8.12-10-pve-signed ii \n@@end\n";
    expect(parseRebootReport(out)).toMatchObject({ required: true, flag: true, kernelPending: false, packages: ["libc6", "dbus"] });
  });
  it("refuses an incomplete answer", () => {
    expect(parseRebootReport(report.replace("@@end", ""))).toBeNull();
    expect(parseRebootReport("@@flag 0\n@@end\n")).toBeNull();
    expect(parseRebootReport("")).toBeNull();
  });
});

function fakePve(routes: Record<string, unknown>, local: string | null = "pve1"): Pve {
  return {
    request: vi.fn(async (_method: string, path: string) => {
      if (!(path in routes)) throw new Error(`unexpected ${path}`);
      return { status: 200, data: routes[path] };
    }),
    websocket: () => {
      throw new Error("no");
    },
    localNode: async () => local,
    close: async () => {},
  };
}

const apiRoutes = {
  "nodes/pve1/status": { "current-kernel": { release: "6.8.12-9-pve" } },
  "nodes/pve1/apt/versions": [
    { Package: "proxmox-ve", CurrentState: "Installed" },
    { Package: "proxmox-kernel-6.8.12-10-pve-signed", CurrentState: "Installed" },
    { Package: "proxmox-kernel-6.8.12-11-pve-signed", CurrentState: "NotInstalled" },
  ],
};

describe("checkViaApi", () => {
  it("compares the running kernel with the installed ones", async () => {
    expect(await checkViaApi(fakePve(apiRoutes))).toMatchObject({
      source: "api",
      required: true,
      flag: null,
      runningKernel: "6.8.12-9-pve",
      newestKernel: "6.8.12-10-pve",
    });
  });
  it("falls back to the first node when the local one is unknown", async () => {
    const pve = fakePve({ ...apiRoutes, nodes: [{ node: "pve1" }] }, null);
    expect((await checkViaApi(pve)).required).toBe(true);
  });
});

describe("createRebootCheck", () => {
  it("uses SSH, caches for a minute and forgets on invalidate", async () => {
    let t = 1000;
    const ssh = vi.fn(async () => report);
    const check = createRebootCheck({ target: "root@pve", pve: fakePve({}), ssh, now: () => t });
    expect((await check.read()).source).toBe("ssh");
    t += REBOOT_CACHE_MS - 1;
    await check.read();
    expect(ssh).toHaveBeenCalledTimes(1);
    t += 2;
    await check.read();
    expect(ssh).toHaveBeenCalledTimes(2);
    check.invalidate();
    await check.read();
    expect(ssh).toHaveBeenCalledTimes(3);
  });
  it("asks the API when SSH fails or is not configured", async () => {
    const failing = createRebootCheck({ target: "root@pve", pve: fakePve(apiRoutes), ssh: async () => Promise.reject(new Error("down")) });
    expect(await failing.read()).toMatchObject({ source: "api", required: true });
    const garbled = createRebootCheck({ target: "root@pve", pve: fakePve(apiRoutes), ssh: async () => "@@end\n" });
    expect((await garbled.read()).source).toBe("api");
    const ssh = vi.fn();
    const none = createRebootCheck({ target: null, pve: fakePve(apiRoutes), ssh });
    expect((await none.read()).source).toBe("api");
    expect(ssh).not.toHaveBeenCalled();
  });
  it("reports unavailable when nothing answers", async () => {
    const check = createRebootCheck({ target: null, pve: fakePve({}) });
    expect(await check.read()).toMatchObject({ available: false, required: false, source: null });
  });
});
