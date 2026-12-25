/** Node-level state of a demo host that the extra routes own (routes-extras.ts):
 *  network, firewall and services. Stored with the host; plain JSON. Things that only grow
 *  (logs) are computed from the clock instead. */
import type { BackupSkip } from "../../../server/src/backup-skips.ts";
import type { DemoHost } from "./model.ts";
import type { DemoTests } from "./routes-tests.ts";

type Val = string | number;

export interface DemoIface {
  iface: string;
  type: string;
  method?: string;
  method6?: string;
  cidr?: string;
  gateway?: string;
  autostart?: 0 | 1;
  bridge_ports?: string;
  bridge_vlan_aware?: 0 | 1;
  bridge_vids?: string;
  slaves?: string;
  bond_mode?: string;
  "vlan-raw-device"?: string;
  "vlan-id"?: number;
  mtu?: number;
  comments?: string;
  altnames?: string[];
}

export interface DemoNodeX {
  /** service -> running? */
  services: Record<string, boolean>;
  net: { live: DemoIface[]; staged: DemoIface[] | null };
}

export interface DemoFwRule {
  type: string;
  action: string;
  enable?: number;
  macro?: string;
  proto?: string;
  dport?: string;
  sport?: string;
  source?: string;
  dest?: string;
  iface?: string;
  comment?: string;
  log?: string;
  "icmp-type"?: string;
}

export interface DemoFw {
  options: Record<string, Val>;
  rules: DemoFwRule[];
  ipsets: { name: string; comment?: string; entries: { cidr: string; comment?: string; nomatch?: number }[] }[];
  aliases: { name: string; cidr: string; comment?: string }[];
}

export interface HostExtras {
  nodes: Record<string, DemoNodeX>;
  /** Guest firewalls by "qemu/100". Created on first write for guests that have none. */
  fw: Record<string, DemoFw>;
  /** Backup jobs (`cluster/backup`), seeded on first read. */
  jobs?: Record<string, string | number>[];
  /** Guests marked "no backup needed". */
  skips?: BackupSkip[];
  /** Restore tests of backups, seeded on first read. */
  tests?: DemoTests;
}

const SERVICES_DOWN_STANDALONE = ["corosync", "pve-ha-crm", "pve-ha-lrm"];
export const SERVICE_NAMES = [
  "pveproxy",
  "pvedaemon",
  "pvestatd",
  "pve-cluster",
  "pve-firewall",
  "pvescheduler",
  "pve-ha-crm",
  "pve-ha-lrm",
  "pve-lxc-syscalld",
  "corosync",
  "chrony",
  "sshd",
  "postfix",
  "cron",
  "ksmtuned",
  "spiceproxy",
  "systemd-journald",
  "systemd-timesyncd",
  "proxmox-firewall",
];

function nodeNet(ip: string, n: number): DemoIface[] {
  const nic = (i: number) => (n % 2 === 0 ? `enp${i + 1}s0` : `eno${i + 1}`);
  const gw = ip.replace(/\.\d+$/, ".1");
  const list: DemoIface[] = [
    { iface: nic(0), type: "eth", method: "manual", method6: "manual", autostart: 0, altnames: [`enx${(0x02aa00 + n).toString(16)}0001`] },
    { iface: nic(1), type: "eth", method: "manual", method6: "manual", autostart: 0 },
    { iface: "vmbr0", type: "bridge", method: "static", method6: "manual", cidr: `${ip}/24`, gateway: gw, autostart: 1, bridge_ports: nic(0), bridge_vlan_aware: 1, bridge_vids: "2-4094", comments: "LAN" },
    { iface: "vmbr1", type: "bridge", method: "manual", method6: "manual", autostart: 1, bridge_ports: nic(1), comments: "WAN (OPNsense)" },
    { iface: "vmbr0.30", type: "vlan", method: "static", method6: "manual", cidr: `10.99.${30 + n}.2/24`, autostart: 1, "vlan-raw-device": "vmbr0", "vlan-id": 30, comments: "Storage VLAN" },
  ];
  return list;
}

const rule = (r: DemoFwRule): DemoFwRule => ({ enable: 1, ...r });

function guestFw(vmid: number, name: string): DemoFw | undefined {
  if (/nginx|proxy/.test(name))
    return {
      options: { enable: 1, policy_in: "DROP", log_level_in: "info" },
      rules: [
        rule({ type: "in", action: "ACCEPT", macro: "HTTPS", comment: "Public HTTPS" }),
        rule({ type: "in", action: "ACCEPT", macro: "HTTP", comment: "ACME and redirects" }),
        rule({ type: "in", action: "ACCEPT", proto: "tcp", dport: "81", source: "lan", comment: "Admin UI from the LAN" }),
        rule({ type: "in", action: "ACCEPT", macro: "SSH", source: "+admins", log: "info" }),
        { type: "in", action: "DROP", source: "203.0.113.0/24", comment: "Scanner range", enable: 0 },
      ],
      ipsets: [{ name: "admins", comment: "Admin laptops", entries: [{ cidr: "10.20.0.21", comment: "laptop" }, { cidr: "10.20.0.22", comment: "phone" }] }],
      aliases: [{ name: "lan", cidr: "10.20.0.0/24", comment: "Home LAN" }],
    };
  if (/pihole/.test(name))
    return {
      options: { enable: 1, policy_in: "DROP" },
      rules: [
        rule({ type: "in", action: "ACCEPT", macro: "DNS", source: "10.0.0.0/8", comment: "DNS from private ranges" }),
        rule({ type: "in", action: "ACCEPT", macro: "HTTP", source: "10.20.0.0/24", comment: "Admin page" }),
        rule({ type: "in", action: "ACCEPT", proto: "icmp", "icmp-type": "echo-request" }),
      ],
      ipsets: [],
      aliases: [],
    };
  if (/jellyfin/.test(name) || vmid === 101)
    return {
      options: { enable: 0 },
      rules: [rule({ type: "in", action: "ACCEPT", proto: "tcp", dport: vmid === 101 ? "8123" : "8096", comment: "Web UI" })],
      ipsets: [],
      aliases: [],
    };
  return undefined;
}

/** Seeded once per host, after its nodes, guests and storages exist. */
export function seedExtras(host: Omit<DemoHost, "x">): HostExtras {
  const nodes: Record<string, DemoNodeX> = {};
  host.nodes.forEach((n, i) => {
    const services: Record<string, boolean> = {};
    for (const s of SERVICE_NAMES) services[s] = !(host.nodes.length === 1 && SERVICES_DOWN_STANDALONE.includes(s)) && s !== "systemd-timesyncd" && s !== "proxmox-firewall";
    nodes[n.node] = { services, net: { live: nodeNet(n.ip, i), staged: null } };
  });
  const fw: Record<string, DemoFw> = {};
  for (const g of host.guests) {
    const f = guestFw(g.vmid, String(g.config.name ?? g.config.hostname ?? ""));
    if (f) fw[`${g.type}/${g.vmid}`] = f;
  }
  return { nodes, fw };
}
