import { describe, expect, it, vi } from "vitest";
import { createSensors, createSensorsInstaller, parseSensors, SshError, sshEnv } from "./sensors.ts";

const sample = {
  "coretemp-isa-0000": {
    Adapter: "ISA adapter",
    "Package id 0": { temp1_input: 45.0, temp1_max: 80.0, temp1_crit: 100.0, temp1_crit_alarm: 0.0 },
    "Core 0": { temp2_input: 43.0, temp2_max: 80.0, temp2_crit: 100.0 },
  },
  "nvme-pci-0100": {
    Adapter: "PCI adapter",
    Composite: { temp1_input: 38.85, temp1_max: 84.85, temp1_min: -273.15, temp1_crit: 84.85, temp1_alarm: 0.0 },
    "Sensor 1": { temp2_input: 38.85 },
  },
  "nct6798-isa-0290": {
    Adapter: "ISA adapter",
    in0: { in0_input: 0.4, in0_max: 1.7 },
    fan1: { fan1_input: 1200.0, fan1_min: 0.0 },
    SYSTIN: { temp1_input: 33.0, temp1_max: 80.0, temp1_max_hyst: 75.0, temp1_type: 4.0 },
    intrusion0: { intrusion0_alarm: 1.0 },
  },
  "acpitz-acpi-0": { Adapter: "ACPI interface", temp1: { temp1_input: 27.8 } },
};

describe("parseSensors", () => {
  it("collects every temperature input with its limits", () => {
    expect(parseSensors(sample)).toEqual([
      { chip: "coretemp-isa-0000", label: "Package id 0", temp: 45, high: 80, crit: 100 },
      { chip: "coretemp-isa-0000", label: "Core 0", temp: 43, high: 80, crit: 100 },
      { chip: "nvme-pci-0100", label: "Composite", temp: 38.85, high: 84.85, crit: 84.85 },
      { chip: "nvme-pci-0100", label: "Sensor 1", temp: 38.85 },
      { chip: "nct6798-isa-0290", label: "SYSTIN", temp: 33, high: 80 },
      { chip: "acpitz-acpi-0", label: "temp1", temp: 27.8 },
    ]);
  });

  it("ignores fans, voltages and malformed input", () => {
    expect(parseSensors({ chip: { fan1: { fan1_input: 900 }, in0: { in0_input: 1 }, bad: { temp1_input: "hot" } } })).toEqual([]);
    expect(parseSensors(null)).toEqual([]);
  });
});

describe("createSensors", () => {
  it("is unavailable without a target", async () => {
    expect(await createSensors(null)()).toEqual({ available: false, readings: [], reason: "no-ssh" });
  });

  it("dedupes concurrent reads and caches the result", async () => {
    let runs = 0;
    const read = createSensors("root@host", async () => {
      runs++;
      return JSON.stringify(sample);
    });
    const [a, b] = await Promise.all([read(), read()]);
    expect(a.available).toBe(true);
    expect(a.readings).toHaveLength(6);
    expect(b).toBe(a);
    await read();
    expect(runs).toBe(1);
  });

  it("reports unavailable when the command fails or prints junk", async () => {
    const failing = createSensors("root@host", async () => {
      throw new Error("ssh exited with 255");
    });
    expect(await failing()).toEqual({ available: false, readings: [], reason: "error" });
    expect(await createSensors("root@host", async () => "not json")()).toEqual({ available: false, readings: [], reason: "error" });
  });

  it("tells a missing lm-sensors (exit 127) apart from an unreachable host (255)", async () => {
    const missing = createSensors("root@host", async () => {
      throw new SshError("ssh exited with 127: bash: sensors: command not found", 127);
    });
    expect(await missing()).toMatchObject({ available: false, reason: "not-installed" });
    const down = createSensors("root@host", async () => {
      throw new SshError("ssh exited with 255: connect timed out", 255);
    });
    expect(await down()).toMatchObject({ available: false, reason: "unreachable" });
  });
  it("logs a lasting problem once, again when it changes, and when it is over", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      let out: () => string = () => {
        throw new SshError("ssh exited with 127: sensors: command not found", 127);
      };
      const read = createSensors("root@host", async () => out());
      const again = () => (read.invalidate(), read());
      await again();
      await again();
      expect(warn.mock.calls).toEqual([["sensors (root@host): ssh exited with 127: sensors: command not found"]]);
      out = () => {
        throw new SshError("ssh exited with 255: timed out", 255);
      };
      await again();
      await again();
      expect(warn).toHaveBeenCalledTimes(2);
      expect(log).not.toHaveBeenCalled();
      out = () => "{}";
      await again();
      await again();
      expect(log.mock.calls).toEqual([["sensors (root@host): working again"]]);
    } finally {
      warn.mockRestore();
      log.mockRestore();
    }
  });
});

describe("invalidate", () => {
  it("neither caches nor joins a read that began before it", async () => {
    const reads: ((e: Error | string) => void)[] = [];
    const read = createSensors("root@host", () => new Promise((resolve, reject) => reads.push((v) => (typeof v === "string" ? resolve(v) : reject(v)))));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const before = read();
    read.invalidate();
    const after = read();
    expect(reads).toHaveLength(2);
    reads[1]!(JSON.stringify(sample));
    expect((await after).available).toBe(true);
    reads[0]!(new SshError("not found", 127));
    expect((await before).reason).toBe("not-installed");
    expect((await read()).available).toBe(true);
    vi.restoreAllMocks();
  });
});

describe("createSensorsInstaller", () => {
  it("runs one install at a time and re-reads sensors afterwards", async () => {
    let installed = false;
    let installs = 0;
    const read = createSensors("root@host", async () => {
      if (!installed) throw new SshError("not found", 127);
      return JSON.stringify(sample);
    });
    expect((await read()).reason).toBe("not-installed");
    const install = createSensorsInstaller("root@host", null, read, async () => {
      installs++;
      installed = true;
      return "";
    });
    await Promise.all([install(), install()]);
    expect(installs).toBe(1);
    expect((await read()).available).toBe(true);
  });

  it("refuses without an SSH target", async () => {
    await expect(createSensorsInstaller(null, null, createSensors(null))()).rejects.toThrow(/SSH_TARGET/);
  });
});

describe("sshEnv", () => {
  it("passes what ssh needs and none of the server's secrets", () => {
    const env = sshEnv({ PATH: "/usr/bin", HOME: "/h", SSH_AUTH_SOCK: "/s", PVE_TOKEN_SECRET: "x", APP_PASSWORD: "y", SESSION_SECRET: "z", NODE_OPTIONS: "--inspect" });
    expect(env).toEqual({ PATH: "/usr/bin", HOME: "/h", SSH_AUTH_SOCK: "/s" });
  });
});
