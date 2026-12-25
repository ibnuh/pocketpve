import type { HostConfig } from "./config.ts";
import { createCtUpdates, type CtUpdates } from "./ct-updates.ts";
import { withSharedReads, type Pve } from "./pve.ts";
import { createRebootCheck, type RebootCheck } from "./reboot.ts";
import { createSensorsInstaller, type SensorsResult } from "./sensors.ts";
import type { Shells } from "./shell.ts";
import { createWaker, type Waker } from "./wol.ts";

/** Request header that picks the Proxmox host; websockets use the `host` query parameter. */
export const HOST_HEADER = "x-pocketpve-host";

/** One configured Proxmox VE install and everything the server keeps for it. */
export interface Host {
  id: string;
  name: string;
  config: HostConfig;
  pve: Pve;
  sensors: () => Promise<SensorsResult>;
  /** Installs lm-sensors over SSH (`POST /api/host/sensors/install`). */
  installSensors: () => Promise<void>;
  /** SSH node shells (SSH_TARGET + python3), or null for PVE's login prompt. */
  shells: Shells | null;
  /** How `kind=node` terminals are opened: a root shell over SSH, or PVE's login prompt. */
  nodeShell: "ssh" | "pve";
  /** `kind=upgrade` terminals (apt-get dist-upgrade over SSH), or null without SSH + python3. */
  upgrades: Shells | null;
  /** Package updates inside this host's containers (`/api/host/updates`). */
  ctUpdates: CtUpdates;
  /** `kind=ct-upgrade` terminals (apt-get dist-upgrade in a container), or null without SSH + python3. */
  ctUpgrades: Shells | null;
  /** `GET /api/host/reboot-required` for this host. */
  rebootRequired: RebootCheck;
  /** Sends a Wake-on-LAN packet (`POST /api/hosts/:id/wake`), or null without `wol`. */
  wake: Waker | null;
}

export interface Hosts {
  /** In configuration order; never empty. */
  readonly list: readonly Host[];
  /** The host a request names: none (missing or empty) means the first, an unknown id null. */
  pick(id: string | null | undefined): Host | null;
}

export function createHostRegistry(list: Host[]): Hosts {
  if (!list.length) throw new Error("at least one host is required");
  const byId = new Map(list.map((h) => [h.id, h]));
  return {
    list,
    pick: (id) => (id === null || id === undefined || id === "" ? list[0]! : (byId.get(id) ?? null)),
  };
}

export interface HostParts {
  pve: Pve;
  sensors?: (() => Promise<SensorsResult>) & { invalidate?: () => void };
  installSensors?: () => Promise<void>;
  shells?: Shells | null;
  upgrades?: Shells | null;
  ctUpdates?: CtUpdates;
  ctUpgrades?: Shells | null;
  rebootRequired?: RebootCheck;
  wake?: Waker | null;
}

export function makeHost(config: HostConfig, { pve: client, sensors, installSensors, shells = null, upgrades = null, ctUpdates, ctUpgrades = null, rebootRequired, wake }: HostParts): Host {
  // GETs that pass `maxAgeMs` share one cached read per host; writes drop the cache.
  const pve = withSharedReads(client);
  const read: (() => Promise<SensorsResult>) & { invalidate?: () => void } = sensors ?? (async (): Promise<SensorsResult> => ({ available: false, readings: [], reason: "no-ssh" }));
  return {
    id: config.id,
    name: config.name,
    config,
    pve,
    sensors: read,
    installSensors:
      installSensors ??
      createSensorsInstaller(config.sshTarget, config.sshPort, Object.assign(read, { invalidate: read.invalidate ?? (() => {}) })),
    shells,
    nodeShell: shells ? "ssh" : "pve",
    upgrades,
    ctUpdates: ctUpdates ?? createCtUpdates({ target: config.sshTarget, port: config.sshPort, pve, protectedVmids: config.protectedVmids }),
    ctUpgrades,
    rebootRequired: rebootRequired ?? createRebootCheck({ target: config.sshTarget, port: config.sshPort, name: config.id, pve }),
    wake: wake !== undefined ? wake : config.wol ? createWaker(config.wol) : null,
  };
}
