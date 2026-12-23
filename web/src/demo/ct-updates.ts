/** Container package updates in the demo: invented lists, one set per container. */
import type { CtContainer, CtPackage, CtResult } from "../lib/ct-updates.ts";
import { record } from "./activity.ts";
import type { DemoGuest, DemoHost } from "./model.ts";
import { HttpError } from "./router.ts";
import type { Ctx, Router } from "./router.ts";

const HOUR = 3_600_000;
const p = (name: string, from: string | null, to: string, security = false): CtPackage => ({ name, from, to, security });

const COMMON = [
  p("libssl3t64", "3.5.1-1", "3.5.1-1+deb13u1", true),
  p("openssl", "3.5.1-1", "3.5.1-1+deb13u1", true),
  p("libc6", "2.41-12", "2.41-12+deb13u1"),
  p("tzdata", "2025b-4", "2025c-1"),
];
const MANY = [
  ...COMMON,
  p("curl", "8.14.1-2", "8.14.1-2+deb13u2", true),
  p("libcurl4t64", "8.14.1-2", "8.14.1-2+deb13u2", true),
  p("jellyfin-server", "10.11.0+deb13", "10.11.4+deb13"),
  p("jellyfin-web", "10.11.0+deb13", "10.11.4+deb13"),
  p("jellyfin-ffmpeg7", "7.1.1-7-trixie", "7.1.2-4-trixie"),
  p("libsystemd0", "257.7-1", "257.9-1~deb13u1"),
  p("systemd", "257.7-1", "257.9-1~deb13u1"),
  p("libva-amdgpu-drm2", null, "1:2.22.0-1"),
];

interface Profile {
  packages?: CtPackage[];
  held?: string[];
  restart?: boolean;
  /** Not Debian or Ubuntu. */
  other?: boolean;
  /** Storage without snapshots. */
  noSnapshot?: boolean;
}

const PROFILES: Record<number, Profile> = {
  110: { packages: COMMON.slice(0, 3) },
  111: { packages: [] },
  112: { packages: MANY, held: ["intel-media-va-driver"], restart: true },
  114: { packages: COMMON.slice(0, 2) },
  115: { other: true },
  116: { packages: [p("postgresql-17", "17.6-0+deb13u1", "17.7-0+deb13u1", true), p("postgresql-client-17", "17.6-0+deb13u1", "17.7-0+deb13u1", true)] },
  119: { packages: COMMON.slice(2), noSnapshot: true },
};
const profile = (vmid: number): Profile => PROFILES[vmid] ?? { packages: vmid % 2 ? COMMON : COMMON.slice(2) };

export const demoCanSnapshot = (vmid: number) => !profile(vmid).noSnapshot;

export function demoCtResult(g: DemoGuest, now: number): CtResult {
  const base = { readAt: now, listsAt: null, packages: [], security: 0, held: [], removed: [], rebootRequired: false };
  const pr = profile(g.vmid);
  if (pr.other) return { ...base, status: "unsupported" };
  const packages = g.updated ? [] : [...(pr.packages ?? [])].sort((a, b) => Number(b.security) - Number(a.security) || a.name.localeCompare(b.name));
  return {
    ...base,
    status: "ok",
    listsAt: g.listsAt ?? now - (7 + (g.vmid % 30)) * HOUR,
    packages,
    security: packages.filter((x) => x.security).length,
    held: g.updated ? [] : (pr.held ?? []),
    rebootRequired: !!pr.restart,
  };
}

const running = (h: DemoHost) =>
  h.guests.filter((g) => g.type === "lxc" && g.node === h.nodes[0]!.node && g.status === "running" && !g.config.template).sort((a, b) => a.vmid - b.vmid);

const describe = (h: DemoHost, g: DemoGuest): CtContainer => ({
  vmid: g.vmid,
  name: String(g.config.hostname ?? g.config.name ?? `CT ${g.vmid}`),
  protected: h.protectedVmids.includes(g.vmid),
});

function find(c: Ctx): DemoGuest {
  const vmid = Number(c.p.vmid);
  const g = c.host.online ? running(c.host).find((x) => x.vmid === vmid) : undefined;
  if (!g) throw new HttpError(404, `CT ${vmid} is not a running container on the node behind SSH_TARGET`);
  return g;
}

export function registerCtUpdates(r: Router): void {
  r.get("host/updates", (c) => {
    if (!c.host.online) throw new HttpError(502, `Cannot reach ${c.host.name}`);
    return { available: true, node: c.host.nodes[0]!.node, containers: running(c.host).map((g) => ({ ...describe(c.host, g), result: null })) };
  });
  r.get("host/updates/:vmid", (c) => {
    const g = find(c);
    return { ...describe(c.host, g), result: demoCtResult(g, c.now) };
  });
  r.post("host/updates/:vmid/check", async (c) => {
    const g = find(c);
    const ct = describe(c.host, g);
    if (ct.protected) throw new HttpError(403, `CT ${g.vmid} is protected (PROTECTED_VMIDS): PocketPVE only reads it`);
    g.listsAt = c.now;
    record(c.server, {
      kind: "config",
      action: "guest.apt-update",
      ok: true,
      host: c.host.id,
      hostName: c.host.name,
      node: g.node,
      guest: { type: "lxc", vmid: g.vmid, name: ct.name },
      summary: `Checked for updates in CT ${g.vmid} ${ct.name} on ${c.host.name}`,
    });
    return { ...ct, result: demoCtResult(g, c.now) };
  });
}

/** What the update terminal prints. */
export function demoCtUpgradeLines(g: DemoGuest, now: number): string[] {
  const list = demoCtResult(g, now).packages;
  const fresh = list.filter((x) => !x.from).length;
  return [
    "Reading package lists... Done",
    "Building dependency tree... Done",
    "Calculating upgrade... Done",
    "The following packages will be upgraded:",
    `  ${list.map((x) => x.name).join(" ")}`,
    `${list.length - fresh} upgraded, ${fresh} newly installed, 0 to remove and 0 not upgraded.`,
    "(demo: nothing is installed for real)",
    ...list.slice(0, 4).flatMap((x) => [`Unpacking ${x.name} (${x.to}) ...`, `Setting up ${x.name} (${x.to}) ...`]),
    "",
    `--- apt-get dist-upgrade in CT ${g.vmid} finished ---`,
  ];
}
