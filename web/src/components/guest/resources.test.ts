import { describe, expect, it } from "vitest";
import {
  fromTyped,
  memoryUnit,
  toTyped,
  applyTiming,
  describePendingValue,
  formFromConfig,
  formatMiB,
  growParam,
  memoryPresets,
  memoryValue,
  parseGrowGiB,
  parseHotplug,
  parseMemoryMiB,
  parseSizeBytes,
  resizableDisks,
  resourceChanges,
  newErrors,
  resourceErrors,
  stepMemory,
  usageAfterGrow,
  withMemory,
} from "./resources.ts";

const GiB = 1024 ** 3;

describe("typed values", () => {
  it("reads a number in the unit shown", () => {
    expect(fromTyped("6", memoryUnit(4096), 64, 65536)).toBe(6144);
    expect(fromTyped("1,5", memoryUnit(2048), 64, 65536)).toBe(1536);
    expect(fromTyped("768", memoryUnit(512), 64, 65536)).toBe(768);
    expect(toTyped(1536, memoryUnit(1536))).toBe("1.5");
  });
  it("rounds and clamps, and ignores what is no number", () => {
    expect(fromTyped("100.6", { suffix: "GiB" }, 1, 65536)).toBe(101);
    expect(fromTyped("0.333", { round: 0.01 }, 0, 4)).toBe(0.33);
    expect(fromTyped("999999", {}, 1, 16)).toBe(16);
    expect(fromTyped("-3", {}, 1, 16)).toBe(1);
    expect(fromTyped("", {}, 1, 16)).toBeUndefined();
    expect(fromTyped("4 GiB", {}, 1, 16)).toBeUndefined();
  });
});

describe("memory values", () => {
  it("parses the plain and the property-string forms", () => {
    expect(parseMemoryMiB("4096")).toBe(4096);
    expect(parseMemoryMiB(256)).toBe(256);
    expect(parseMemoryMiB("current=2048,max=65536")).toBe(2048);
    expect(parseMemoryMiB(undefined)).toBeUndefined();
    expect(parseMemoryMiB("lots")).toBeUndefined();
  });
  it("keeps other properties when writing", () => {
    expect(memoryValue("4096", 8192)).toBe(8192);
    expect(memoryValue(256, 512)).toBe(512);
    expect(memoryValue("current=2048,max=65536", 4096)).toBe("current=4096,max=65536");
  });
  it("formats MiB and GiB", () => {
    expect(formatMiB(512)).toBe("512 MiB");
    expect(formatMiB(1024)).toBe("1 GiB");
    expect(formatMiB(1536)).toBe("1.5 GiB");
    expect(formatMiB(6144)).toBe("6 GiB");
    expect(formatMiB(undefined)).toBe("–");
  });
  it("steps on a grid that coarsens with size, within limits", () => {
    expect(stepMemory(256, 1, 16, 65536)).toBe(384);
    expect(stepMemory(256, -1, 16, 65536)).toBe(128);
    expect(stepMemory(300, 1, 16, 65536)).toBe(384);
    expect(stepMemory(300, -1, 16, 65536)).toBe(256);
    expect(stepMemory(1024, 1, 16, 65536)).toBe(1536);
    expect(stepMemory(1024, -1, 16, 65536)).toBe(896);
    expect(stepMemory(4096, 1, 16, 65536)).toBe(5120);
    expect(stepMemory(4096, -1, 16, 65536)).toBe(3584);
    expect(stepMemory(128, -1, 16, 65536)).toBe(16);
    expect(stepMemory(64000, 1, 16, 64130)).toBe(64130);
  });
  it("offers presets within the host's memory", () => {
    expect(memoryPresets(6000)).toEqual([512, 1024, 2048, 4096]);
    expect(memoryPresets(65536, 1024)).toEqual([1024, 2048, 4096, 8192, 16384, 32768, 65536]);
  });
});

describe("hotplug and apply timing", () => {
  it("parses the defaults", () => {
    expect([...parseHotplug(undefined)].sort()).toEqual(["disk", "network", "usb"]);
    expect([...parseHotplug("1")].sort()).toEqual(["disk", "network", "usb"]);
    expect(parseHotplug("0").size).toBe(0);
    expect([...parseHotplug("disk,network,usb,memory,cpu")].sort()).toEqual(["cpu", "disk", "memory", "network", "usb"]);
  });
  it("knows what a running VM applies live", () => {
    const plain = {};
    expect(applyTiming("qemu", true, plain, "memory")).toBe("reboot");
    expect(applyTiming("qemu", true, plain, "cores")).toBe("reboot");
    expect(applyTiming("qemu", true, plain, "cpulimit")).toBe("now");
    expect(applyTiming("qemu", true, plain, "balloon")).toBe("now");
    expect(applyTiming("qemu", true, plain, "vcpus")).toBe("reboot");
    const hot = { hotplug: "disk,network,usb,memory,cpu", numa: 1 };
    expect(applyTiming("qemu", true, hot, "memory")).toBe("now");
    expect(applyTiming("qemu", true, hot, "vcpus")).toBe("now");
    expect(applyTiming("qemu", true, hot, "cores")).toBe("reboot");
    // Memory hotplug needs NUMA as well.
    expect(applyTiming("qemu", true, { hotplug: "memory" }, "memory")).toBe("reboot");
  });
  it("applies everything at once on a stopped VM and on containers", () => {
    expect(applyTiming("qemu", false, {}, "cores")).toBe("now");
    expect(applyTiming("lxc", true, {}, "memory")).toBe("now");
    expect(applyTiming("lxc", true, {}, "cores")).toBe("now");
  });
});

describe("resource form", () => {
  const vm = { cores: 4, sockets: 1, memory: "4096", balloon: 2048 };
  const ct = { cores: 1, memory: 256, swap: 0 };

  it("reads a VM and a container", () => {
    expect(formFromConfig("qemu", vm)).toMatchObject({ cores: 4, sockets: 1, cpulimit: 0, memory: 4096, balloon: 2048 });
    expect(formFromConfig("qemu", { memory: "2048" }).balloon).toBe(2048); // unset = on, min = memory
    expect(formFromConfig("qemu", { memory: "2048", balloon: 0 }).balloon).toBeUndefined();
    expect(formFromConfig("lxc", ct)).toMatchObject({ cores: 1, memory: 256, swap: 0, balloon: undefined });
    expect(formFromConfig("lxc", { memory: 512 }).cores).toBe(0); // no limit
  });

  it("sends only what changed", () => {
    const f = formFromConfig("qemu", vm);
    expect(resourceChanges("qemu", vm, f)).toEqual({});
    expect(resourceChanges("qemu", vm, { ...f, cores: 6 })).toEqual({ cores: 6 });
    expect(resourceChanges("qemu", vm, { ...f, cpulimit: 1.5 })).toEqual({ cpulimit: 1.5 });
    expect(resourceChanges("qemu", { ...vm, cpulimit: 2 }, { ...f, cpulimit: 0 })).toEqual({ delete: "cpulimit" });
    expect(resourceChanges("lxc", ct, { ...formFromConfig("lxc", ct), cores: 2, memory: 512 })).toEqual({ cores: 2, memory: 512 });
    expect(resourceChanges("lxc", ct, { ...formFromConfig("lxc", ct), cores: 0 })).toEqual({ delete: "cores" });
    expect(resourceChanges("lxc", ct, { ...formFromConfig("lxc", ct), swap: 512 })).toEqual({ swap: 512 });
  });

  it("keeps balloon <= memory", () => {
    const f = formFromConfig("qemu", vm);
    const smaller = withMemory(f, 1024);
    expect(smaller.balloon).toBe(1024);
    expect(resourceChanges("qemu", vm, smaller)).toEqual({ memory: 1024, balloon: 1024 });
    const bigger = withMemory(f, 8192);
    expect(bigger.balloon).toBe(2048);
    expect(resourceChanges("qemu", vm, bigger)).toEqual({ memory: 8192 });
  });

  it("lets an unset balloon follow the memory without writing it", () => {
    const cfg = { cores: 2, memory: "2048" };
    const f = withMemory(formFromConfig("qemu", cfg), 4096);
    expect(f.balloon).toBe(4096);
    expect(resourceChanges("qemu", cfg, f)).toEqual({ memory: 4096 });
    expect(resourceChanges("qemu", cfg, { ...f, balloon: 1024 })).toEqual({ memory: 4096, balloon: 1024 });
  });

  it("validates against the node", () => {
    const limits = { cpus: 20, memMiB: 64000 };
    const f = formFromConfig("qemu", vm);
    expect(resourceErrors("qemu", f, limits)).toEqual({});
    expect(resourceErrors("qemu", { ...f, cores: 12, sockets: 2 }, limits).cores).toMatch(/24 vCPUs/);
    expect(resourceErrors("qemu", { ...f, memory: 70000 }, limits).memory).toMatch(/host has/);
    expect(resourceErrors("qemu", { ...f, balloon: 8192 }, limits).balloon).toMatch(/At most the memory/);
    expect(resourceErrors("qemu", { ...f, cpulimit: 5 }, limits).cpulimit).toMatch(/At most 4/);
    expect(resourceErrors("qemu", { ...f, vcpus: 5 }, limits).vcpus).toMatch(/At most 4/);
    expect(resourceErrors("qemu", { ...f, memory: 8 }, limits).memory).toMatch(/16 MiB/);
    const c = formFromConfig("lxc", ct);
    expect(resourceErrors("lxc", c, limits)).toEqual({});
    expect(resourceErrors("lxc", { ...c, cores: 21 }, limits).cores).toMatch(/20 CPUs/);
    // No core limit: cpulimit may go up to the host's CPUs.
    expect(resourceErrors("lxc", { ...c, cores: 0, cpulimit: 8 }, limits)).toEqual({});
    expect(resourceErrors("lxc", { ...c, swap: -1 }, limits).swap).toBeTruthy();
  });
});

describe("pending values", () => {
  it("adds units to memory keys", () => {
    expect(describePendingValue("memory", "8192")).toBe("8 GiB");
    expect(describePendingValue("balloon", "0")).toBe("off");
    expect(describePendingValue("cpulimit", "0")).toBe("unlimited");
    expect(describePendingValue("cores", "4")).toBe("4");
    expect(describePendingValue("memory", undefined)).toBeUndefined();
  });
});

describe("disk resize", () => {
  it("parses PVE sizes", () => {
    expect(parseSizeBytes("32G")).toBe(32 * GiB);
    expect(parseSizeBytes("512M")).toBe(512 * 1024 ** 2);
    expect(parseSizeBytes("1T")).toBe(1024 * GiB);
    expect(parseSizeBytes("1.5G")).toBe(1.5 * GiB);
    expect(parseSizeBytes("4096")).toBe(4096);
    expect(parseSizeBytes("x")).toBeUndefined();
  });

  it("lists only disks that can grow", () => {
    const vm = {
      scsi0: "local-lvm:vm-106-disk-1,discard=on,size=280G,ssd=1",
      virtio1: "local-lvm:vm-106-disk-2,size=8G",
      ide2: "local-lvm:vm-106-cloudinit,media=cdrom",
      sata0: "local:iso/debian.iso,media=cdrom,size=600M",
      ide0: "none,media=cdrom",
      efidisk0: "local-lvm:vm-106-disk-0,efitype=4m,size=4M",
      unused0: "local-lvm:vm-106-disk-9",
      net0: "virtio=BC:24:11:00:00:01,bridge=vmbr0",
    };
    expect(resizableDisks("qemu", vm).map((d) => d.key)).toEqual(["scsi0", "virtio1"]);
    expect(resizableDisks("qemu", vm)[0]).toMatchObject({ storage: "local-lvm", size: "280G", bytes: 280 * GiB });
    const ct = {
      rootfs: "local-lvm:vm-9000-disk-0,size=1G",
      mp0: "/mnt/media,mp=/media",
      mp1: "local-lvm:vm-9000-disk-1,mp=/data,size=10G",
      unused0: "local-lvm:vm-9000-disk-2",
    };
    expect(resizableDisks("lxc", ct).map((d) => d.key)).toEqual(["rootfs", "mp1"]);
  });

  it("accepts only positive grow amounts", () => {
    expect(parseGrowGiB("8")).toEqual({ gib: 8 });
    expect(parseGrowGiB(" 2.5 G")).toEqual({ gib: 2.5 });
    expect(parseGrowGiB("1,5")).toEqual({ gib: 1.5 });
    expect(parseGrowGiB("")).toHaveProperty("error");
    expect(parseGrowGiB("0")).toHaveProperty("error");
    expect(parseGrowGiB("-8")).toHaveProperty("error");
    expect(parseGrowGiB("8T")).toHaveProperty("error");
    expect(parseGrowGiB("0.0001")).toHaveProperty("error");
    expect(parseGrowGiB("100000")).toHaveProperty("error");
  });

  it("always sends a relative size", () => {
    expect(growParam(8)).toBe("+8G");
    expect(growParam(1)).toBe("+1G");
    expect(growParam(2.5)).toBe("+2560M");
  });

  it("projects storage usage", () => {
    expect(usageAfterGrow({ used: 80, total: 100 }, 5)).toBeCloseTo(0.85);
    expect(usageAfterGrow({ used: 80, total: 100 }, 15)).toBeCloseTo(0.95);
    expect(usageAfterGrow(undefined, 5)).toBeUndefined();
    expect(usageAfterGrow({ total: 0, used: 0 }, 5)).toBeUndefined();
  });
});

describe("errors the configuration already has", () => {
  const cfg = { cores: 2, sockets: 8, cpulimit: 32, memory: 2048 };
  const limits = { cpus: 64, memMiB: 65536 };
  it("do not stop another value from being saved", () => {
    const f = { ...formFromConfig("qemu", cfg), memory: 4096, balloon: 4096 };
    expect(newErrors("qemu", cfg, f, limits)).toEqual({});
  });
  it("still report what the user makes wrong", () => {
    const f = { ...formFromConfig("qemu", cfg), memory: 8 };
    expect(Object.keys(newErrors("qemu", cfg, f, limits))).toContain("memory");
    expect(newErrors("qemu", cfg, { ...formFromConfig("qemu", cfg), sockets: 9 }, limits)).toHaveProperty("sockets");
  });
});
