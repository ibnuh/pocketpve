/** Node tabs: services, disks, network, DNS/time, updates, certificates, logs, notes. */
import { registerExtEffect } from "./effects.ts";
import type { DemoIface } from "./extras-model.ts";
import { GiB, MiB, base64Utf8, hashUnit, nodeOf, nodeX, pick, syslogDate } from "./extras-util.ts";
import { HttpError, Reply, bool, num, str } from "./router.ts";
import type { Ctx, Router } from "./router.ts";

const MIN = 60_000;

// --- services -------------------------------------------------------------------------------

const SERVICE_DESC: Record<string, string> = {
  pveproxy: "PVE API Proxy Server",
  pvedaemon: "PVE API Daemon",
  pvestatd: "PVE Status Daemon",
  "pve-cluster": "The Proxmox VE cluster filesystem",
  "pve-firewall": "Proxmox VE firewall",
  pvescheduler: "Proxmox VE scheduler",
  "pve-ha-crm": "PVE Cluster HA Resource Manager Daemon",
  "pve-ha-lrm": "PVE Local HA Resource Manager Daemon",
  "pve-lxc-syscalld": "Proxmox VE LXC Syscall Daemon",
  corosync: "Corosync Cluster Engine",
  chrony: "chrony, an NTP client/server",
  sshd: "OpenBSD Secure Shell server",
  postfix: "Postfix Mail Transport Agent (instance -)",
  cron: "Regular background program processing daemon",
  ksmtuned: "Kernel Samepage Merging (KSM) Tuning Daemon",
  spiceproxy: "PVE SPICE Proxy Server",
  "systemd-journald": "Journal Service",
  "systemd-timesyncd": "Network Time Synchronization",
  "proxmox-firewall": "Proxmox nftables firewall",
};

function services(c: Ctx) {
  const x = nodeX(c);
  return Object.entries(x.services).map(([service, running]) => {
    const absent = service === "systemd-timesyncd";
    const disabled = service === "proxmox-firewall";
    return {
      service,
      name: service,
      desc: SERVICE_DESC[service] ?? service,
      state: absent ? "unknown" : running ? "running" : "dead",
      "active-state": running ? "active" : "inactive",
      "unit-state": absent ? "not-found" : disabled ? "disabled" : "enabled",
    };
  });
}

// --- disks ----------------------------------------------------------------------------------

interface DiskSpec {
  devpath: string;
  model: string;
  serial: string;
  size: number;
  type: "nvme" | "ssd" | "hdd";
  used: string;
  wearout: number | string;
  rpm?: number;
  health?: string;
}

function disksFor(c: Ctx): DiskSpec[] {
  const n = nodeOf(c);
  const i = c.host.nodes.indexOf(n);
  const seed = c.host.id.length * 31 + i;
  const sn = (p: string, k: number) => `${p}${(0x5a17c0 + seed * 977 + k * 131).toString(16).toUpperCase()}`;
  const list: DiskSpec[] = [
    { devpath: "/dev/nvme0n1", model: "Samsung SSD 980 PRO 1TB", serial: sn("S5GXNX0T", 1), size: 1000.2 * 1000 ** 3, type: "nvme", used: "LVM", wearout: 93 - i * 4 },
    { devpath: "/dev/sda", model: "CT1000MX500SSD1", serial: sn("2245E6", 2), size: 1000.2 * 1000 ** 3, type: "ssd", used: c.host.id === "lab" ? "ceph osd.0" : "ZFS", wearout: 88 },
  ];
  if (c.host.id === "home" || c.host.id === "offsite")
    list.push(
      { devpath: "/dev/sdb", model: "WDC WD80EFZZ-68BTXN0", serial: sn("WD-CA0", 3), size: 8001.6 * 1000 ** 3, type: "hdd", used: "ZFS", wearout: "N/A", rpm: 5400 },
      { devpath: "/dev/sdc", model: "WDC WD80EFZZ-68BTXN0", serial: sn("WD-CA0", 4), size: 8001.6 * 1000 ** 3, type: "hdd", used: "ZFS", wearout: "N/A", rpm: 5400, health: c.host.id === "home" ? "PASSED" : "PASSED" },
    );
  return list;
}

function smartOf(d: DiskSpec, pending: number) {
  if (d.type === "nvme") {
    return {
      health: "PASSED",
      type: "text",
      wearout: d.wearout,
      text: [
        "SMART/Health Information (NVMe Log 0x02)",
        "Critical Warning:                   0x00",
        "Temperature:                        41 Celsius",
        "Available Spare:                    100%",
        "Available Spare Threshold:          10%",
        `Percentage Used:                    ${100 - Number(d.wearout)}%`,
        "Data Units Read:                    48,211,904 [24.6 TB]",
        "Data Units Written:                 61,355,212 [31.4 TB]",
        "Host Read Commands:                 612,004,233",
        "Host Write Commands:                1,402,331,876",
        "Controller Busy Time:               2,113",
        "Power Cycles:                       71",
        "Power On Hours:                     14,882",
        "Unsafe Shutdowns:                   12",
        "Media and Data Integrity Errors:    0",
        "Error Information Log Entries:      0",
      ].join("\n"),
    };
  }
  const a = (id: number, name: string, value: number, worst: number, threshold: number, raw: string | number, flags = "-O--CK") => ({ id, name, value, worst, threshold, raw: String(raw), fail: "-", flags });
  const attrs =
    d.type === "hdd"
      ? [
          a(1, "Raw_Read_Error_Rate", 100, 100, 16, 0, "PO-R--"),
          a(5, "Reallocated_Sector_Ct", 100, 100, 5, 0, "PO--CK"),
          a(9, "Power_On_Hours", 98, 98, 0, 17_204),
          a(12, "Power_Cycle_Count", 100, 100, 0, 42),
          a(194, "Temperature_Celsius", 171, 171, 0, "38 (Min/Max 21/45)"),
          a(197, "Current_Pending_Sector", 100, 100, 0, pending),
          a(198, "Offline_Uncorrectable", 100, 100, 0, 0, "----CK"),
          a(199, "UDMA_CRC_Error_Count", 200, 200, 0, 0),
        ]
      : [
          a(1, "Raw_Read_Error_Rate", 100, 100, 0, 0),
          a(5, "Reallocate_NAND_Blk_Cnt", 100, 100, 10, 0),
          a(9, "Power_On_Hours", 100, 100, 0, 12_420),
          a(173, "Ave_Block-Erase_Count", 88, 88, 0, 182),
          a(194, "Temperature_Celsius", 65, 51, 0, "35 (Min/Max 18/49)"),
          a(202, "Percent_Lifetime_Remain", Number(d.wearout), Number(d.wearout), 1, 100 - Number(d.wearout)),
        ];
  return { health: "PASSED", type: "ata", attributes: attrs, wearout: d.wearout };
}

// --- network --------------------------------------------------------------------------------

function stanza(i: DemoIface): string[] {
  const out: string[] = [];
  if (i.autostart) out.push(`auto ${i.iface}`);
  const fam = i.method === "static" ? "static" : "manual";
  out.push(`iface ${i.iface} inet ${fam}`);
  if (i.cidr) out.push(`\taddress ${i.cidr}`);
  if (i.gateway) out.push(`\tgateway ${i.gateway}`);
  if (i.type === "bridge") {
    out.push(`\tbridge-ports ${i.bridge_ports || "none"}`, "\tbridge-stp off", "\tbridge-fd 0");
    if (i.bridge_vlan_aware) out.push("\tbridge-vlan-aware yes", `\tbridge-vids ${i.bridge_vids ?? "2-4094"}`);
  }
  if (i.type === "vlan" && i["vlan-raw-device"]) out.push(`\tvlan-raw-device ${i["vlan-raw-device"]}`);
  if (i.comments) out.push(`#${i.comments}`);
  return out;
}

function networkDiff(live: DemoIface[], staged: DemoIface[]): string {
  const lines = ["--- /etc/network/interfaces", "+++ /etc/network/interfaces.new"];
  const names = [...new Set([...live.map((i) => i.iface), ...staged.map((i) => i.iface)])];
  for (const name of names) {
    const a = live.find((i) => i.iface === name);
    const b = staged.find((i) => i.iface === name);
    const sa = a ? stanza(a) : [];
    const sb = b ? stanza(b) : [];
    if (sa.join("\n") === sb.join("\n")) continue;
    lines.push(`@@ -1,${sa.length} +1,${sb.length} @@`);
    for (const l of sa) lines.push(`-${l}`);
    for (const l of sb) lines.push(`+${l}`);
    lines.push(" ");
  }
  return lines.length > 2 ? lines.join("\n") + "\n" : "";
}

function ifaceOut(i: DemoIface, live: DemoIface | undefined, staged: DemoIface | undefined): Record<string, unknown> {
  const base = live ?? staged!;
  const o: Record<string, unknown> = { ...base, active: live ? 1 : 0, exists: live && live.type === "eth" ? 1 : live ? 1 : 0, families: ["inet"], priority: 3 };
  if (base.cidr) {
    const [address, bits] = base.cidr.split("/");
    o.address = address;
    o.netmask = bits;
  }
  if (staged && live && JSON.stringify(staged) !== JSON.stringify(live)) {
    const pending: Record<string, unknown> = {};
    for (const k of new Set([...Object.keys(staged), ...Object.keys(live)]) as Set<keyof DemoIface>) {
      if (JSON.stringify(staged[k]) !== JSON.stringify(live[k])) pending[k] = staged[k] ?? null;
    }
    o.pending = pending;
  }
  if (!live && staged) o.pending = { ...staged };
  void i;
  return o;
}

const IFACE_KEYS = ["cidr", "gateway", "comments", "autostart", "bridge_ports", "bridge_vlan_aware", "bridge_vids", "mtu", "slaves", "bond_mode", "vlan-raw-device", "vlan-id"] as const;

function applyIfaceBody(target: DemoIface, body: Record<string, unknown>): void {
  const t = target as unknown as Record<string, unknown>;
  for (const k of IFACE_KEYS) {
    if (body[k] === undefined) continue;
    const v = body[k];
    if (k === "autostart" || k === "bridge_vlan_aware") t[k] = bool(v) ? 1 : 0;
    else if (k === "mtu" || k === "vlan-id") t[k] = num(v);
    else t[k] = String(v);
  }
  if (body.address !== undefined && body.netmask !== undefined) t.cidr = `${String(body.address)}/${String(body.netmask)}`;
  if (t.cidr) t.method = "static";
  for (const d of (str(body.delete) ?? "").split(",").map((s) => s.trim()).filter(Boolean)) delete t[d];
}

// --- apt ------------------------------------------------------------------------------------

function aptList(c: Ctx) {
  const pkg = (Package: string, OldVersion: string, Version: string, Title: string, Section = "admin", Priority = "optional") => ({
    Package,
    OldVersion,
    Version,
    Title,
    Description: `${Title}.`,
    Origin: Package.startsWith("proxmox") || Package.startsWith("pve") || Package.startsWith("libpve") ? "Proxmox" : "Debian",
    Priority,
    Section,
    Arch: "amd64",
  });
  const list = [
    pkg("pve-manager", "9.2.3", "9.2.5", "The Proxmox Virtual Environment"),
    pkg("proxmox-ve", "9.2.0", "9.2.1", "Proxmox Virtual Environment", "admin", "important"),
    pkg("libpve-storage-perl", "9.2.2", "9.2.4", "Proxmox VE storage management library", "perl"),
    pkg("qemu-server", "9.2.1", "9.2.2", "Qemu Server Tools"),
    pkg("openssl", "3.5.4-1~deb13u1", "3.5.4-1~deb13u2", "Secure Sockets Layer toolkit - cryptographic utility", "utils"),
    pkg("tzdata", "2026a-0+deb13u1", "2026b-0+deb13u1", "time zone and daylight-saving time data", "localization", "required"),
  ];
  if (c.host.id === "lab") list.push(pkg("proxmox-kernel-6.17", "6.17.2-1", "6.17.4-1", "Latest Proxmox Kernel Image", "kernel"), pkg("proxmox-kernel-6.17.4-1-pve-signed", "", "6.17.4-1", "Proxmox Kernel Image (signed)", "kernel"));
  return list;
}

function aptVersions(c: Ctx) {
  const n = nodeOf(c);
  const v = (Package: string, Version: string, Title: string, extra: Record<string, string> = {}) => ({ Package, Version, OldVersion: Version, Title, CurrentState: "Installed", ...extra });
  return [
    v("proxmox-ve", "9.2.0", "Proxmox Virtual Environment", { RunningKernel: "6.17.2-1-pve", ManagerVersion: "9.2.3" }),
    v("pve-manager", "9.2.3", "The Proxmox Virtual Environment"),
    v("proxmox-kernel-helper", "9.0.4", "Function for various kernel maintenance tasks"),
    v("proxmox-kernel-6.17.2-1-pve-signed", "6.17.2-1", "Proxmox Kernel Image (signed)"),
    v("ceph-fuse", c.host.id === "lab" ? "19.2.3-pve2" : "19.2.3-pve2", "FUSE-based client for the Ceph distributed file system"),
    v("corosync", "3.1.9-pve2", "cluster engine daemon and utilities"),
    v("libpve-storage-perl", "9.2.2", "Proxmox VE storage management library"),
    v("lxc-pve", "6.0.5-1", "Linux containers userspace tools"),
    v("pve-qemu-kvm", "10.0.2-4", "Full virtualization on x86 hardware"),
    v("qemu-server", "9.2.1", "Qemu Server Tools"),
    v("zfsutils-linux", "2.3.4-pve1", "command-line tools to manage OpenZFS filesystems"),
    v("pve-firewall", "6.0.3", "Proxmox VE Firewall"),
  ].map((p) => ({ ...p, node: n.node }));
}

function changelog(name: string, version: string | undefined): string {
  if (!name) throw new HttpError(400, "Parameter verification failed.", { name: "property is missing and it is not optional" });
  const v = version ?? "1.0.1";
  const prev = v.replace(/(\d+)(\D*)$/, (_m, d: string, rest: string) => `${Math.max(0, Number(d) - 1)}${rest}`);
  const prev2 = prev.replace(/(\d+)(\D*)$/, (_m, d: string, rest: string) => `${Math.max(0, Number(d) - 1)}${rest}`);
  const entry = (ver: string, lines: string[], date: string) =>
    `${name} (${ver}) trixie; urgency=medium\n\n${lines.map((l) => `  * ${l}`).join("\n")}\n\n -- Proxmox Support Team <support@proxmox.com>  ${date}\n`;
  return [
    entry(v, ["fix a race when several tasks update the same config at once", "improve error messages for unreachable storages", "translations update"], "Tue, 11 Nov 2026 10:12:44 +0100"),
    entry(prev, ["api: return the pending changes for network interfaces", "ui: small layout fixes"], "Mon, 20 Oct 2026 15:03:10 +0200"),
    entry(prev2, ["initial release for this cycle"], "Thu, 02 Oct 2026 09:41:00 +0200"),
  ].join("\n");
}

// --- logs -----------------------------------------------------------------------------------

const JOURNAL_STEP = 9000;
const UNITS: [string, string[]][] = [
  ["pvedaemon", ["<root@pam!pocketpve> successful auth for user 'root@pam!pocketpve'", "worker exit", "starting 1 worker(s)", "worker {pid} started"]],
  ["pveproxy", ["worker {pid} finished", "starting 1 worker(s)", "worker {pid} started"]],
  ["pvestatd", ["status update time (0.{ms} seconds)", "status update time (1.{ms} seconds)"]],
  ["systemd", ["Started session-{pid}.scope - Session {pid} of User root.", "Starting pve-daily-update.service - Daily PVE download activities...", "Finished pve-daily-update.service - Daily PVE download activities."]],
  ["sshd", ["Accepted publickey for root from 10.20.0.21 port {port} ssh2: ED25519 SHA256:kq3Hb1Zf0d3m0", "pam_unix(sshd:session): session closed for user root"]],
  ["pve-firewall", ["status update error: unable to resolve 'ipset' — no such set +blocked"]],
  ["kernel", ["vmbr0: port 3(tap101i0) entered forwarding state", "EXT4-fs (dm-12): mounted filesystem with ordered data mode. Quota mode: none."]],
  ["chronyd", ["Selected source 10.20.0.1 (ntp.lan)", "System clock wrong by 0.000412 seconds"]],
  ["pvescheduler", ["starting task UPID:{node}:0000{pid}:00ABCDEF:6740A1B2:vzdump::root@pam:", "INFO: Finished Backup of VM 112 (00:01:12)"]],
];

function journalLine(node: string, idx: number): string {
  const u = hashUnit(idx, 7);
  const [unit, msgs] = UNITS[Math.floor(u * u * UNITS.length)]!;
  const pid = 1000 + Math.floor(hashUnit(idx, 3) * 60000);
  const msg = pick(msgs, hashUnit(idx, 5))
    .replaceAll("{pid}", String(pid))
    .replaceAll("{ms}", String(100 + Math.floor(hashUnit(idx, 9) * 899)))
    .replaceAll("{port}", String(40000 + (pid % 20000)))
    .replaceAll("{node}", node);
  return `${syslogDate(idx * JOURNAL_STEP)} ${node} ${unit}${unit === "kernel" ? "" : `[${pid}]`}: ${msg}`;
}

const cursor = (idx: number) => `s=6d656d6f;i=${idx.toString(16)};b=d3m0b007;m=${(idx * 9).toString(16)};t=${(idx * JOURNAL_STEP * 1000).toString(16)};x=0`;

function journal(c: Ctx): string[] {
  const n = nodeOf(c);
  const last = Math.floor(c.now / JOURNAL_STEP);
  const start = str(c.q.get("startcursor"));
  let from: number;
  if (start) {
    const m = /;i=([0-9a-f]+);/.exec(start);
    from = m ? Number.parseInt(m[1]!, 16) + 1 : last - 50;
  } else from = last - Math.min(5000, num(c.q.get("lastentries")) ?? 500) + 1;
  from = Math.max(from, last - 5000);
  const out = [cursor(Math.max(0, from - 1))];
  for (let i = from; i <= last; i++) out.push(journalLine(n.node, i));
  out.push(cursor(last));
  return out;
}

function syslog(c: Ctx) {
  const n = nodeOf(c);
  const service = str(c.q.get("service"));
  const startN = num(c.q.get("start")) ?? 0;
  const limit = num(c.q.get("limit")) ?? 50;
  const step = 4 * MIN;
  const count = 180;
  const first = Math.floor(c.now / step) - count + 1;
  const rows: { n: number; t: string }[] = [];
  for (let k = 0; k < count; k++) {
    const idx = first + k;
    let line = journalLine(n.node, idx * 31 + 3);
    if (service) {
      const msgs = UNITS.find(([u]) => u === service)?.[1] ?? [`${service} heartbeat ok`];
      line = `${syslogDate(idx * step)} ${n.node} ${service}[${1200 + (idx % 400)}]: ${pick(msgs, hashUnit(idx, 2)).replaceAll("{pid}", String(1200 + (idx % 400))).replaceAll("{ms}", "412").replaceAll("{port}", "51022").replaceAll("{node}", n.node)}`;
    }
    rows.push({ n: k + 1, t: line });
  }
  const page = rows.slice(startN, startN + limit);
  return page.length ? page : [{ n: startN + 1, t: "-- No entries --" }];
}

// --- register -------------------------------------------------------------------------------

export function registerNode(r: Router): void {
  registerExtEffect("service", (_s, host, data, _at) => {
    const d = data as { node: string; service: string; running: boolean };
    const x = host.x.nodes[d.node];
    if (x && d.service in x.services) x.services[d.service] = d.running;
  });
  registerExtEffect("apt-update", (_s, host, data, at) => {
    const x = host.x.nodes[(data as { node: string }).node];
    if (x) x.aptUpdated = at;
  });
  registerExtEffect("network-apply", (_s, host, data) => {
    const x = host.x.nodes[(data as { node: string }).node];
    if (x?.net.staged) {
      x.net.live = x.net.staged;
      x.net.staged = null;
    }
  });

  r.get("pve/nodes/:node/subscription", (c) => {
    nodeOf(c);
    return {
      status: "notfound",
      message: "There is no subscription key",
      url: "https://www.proxmox.com/en/proxmox-virtual-environment/pricing",
    };
  });

  r.get("pve/nodes/:node/services", (c) => services(c));
  r.get("pve/nodes/:node/services/:service/state", (c) => services(c).find((s) => s.service === c.p.service) ?? {});
  r.post("pve/nodes/:node/services/:service/:cmd", (c) => {
    const n = nodeOf(c);
    const x = nodeX(c);
    const svc = c.p.service!;
    if (!(svc in x.services)) throw new HttpError(500, `unknown service '${svc}'`);
    const cmd = c.p.cmd!;
    if (!["start", "stop", "restart", "reload"].includes(cmd)) throw new HttpError(501, `Method 'POST /nodes/${n.node}/services/${svc}/${cmd}' not implemented`);
    return c.server.startTask(c.host, {
      node: n.node,
      type: `srv${cmd}`,
      id: svc,
      duration: 1200 + Math.floor(c.server.random() * 1300),
      log: [],
      effect: { k: "ext", name: "service", data: { node: n.node, service: svc, running: cmd !== "stop" } },
    });
  });

  r.get("pve/nodes/:node/disks/list", (c) =>
    disksFor(c).map((d) => ({
      devpath: d.devpath,
      model: d.model,
      serial: d.serial,
      size: d.size,
      health: d.health ?? "PASSED",
      used: d.used,
      wearout: d.wearout,
      type: d.type,
      vendor: d.model.startsWith("WDC") ? "ATA" : "",
      gpt: 1,
      mounted: 0,
      ...(d.rpm ? { rpm: d.rpm } : {}),
      wwn: `0x5000c500${d.serial.slice(-7).toLowerCase().padStart(8, "0")}`,
      by_id_link: `/dev/disk/by-id/${d.type === "nvme" ? "nvme" : "ata"}-${d.model.replaceAll(" ", "_")}_${d.serial}`,
    })),
  );
  r.get("pve/nodes/:node/disks/smart", (c) => {
    const disk = c.q.get("disk") ?? "";
    const d = disksFor(c).find((x) => x.devpath === disk);
    if (!d) throw new HttpError(400, "Parameter verification failed.", { disk: `no such disk '${disk}'` });
    // One of the home host's HDDs has a few pending sectors: something to look at.
    const pending = c.host.id === "home" && d.devpath === "/dev/sdc" ? 8 : 0;
    return smartOf(d, pending);
  });
  r.get("pve/nodes/:node/disks/zfs", (c) => {
    nodeOf(c);
    if (c.host.id === "lab") return [];
    if (c.host.id === "offsite") return [{ name: "tank", size: 7.27 * 1024 * GiB, alloc: 6.1 * 1024 * GiB, free: 1.17 * 1024 * GiB, frag: 18, dedup: 1, health: "ONLINE" }];
    return [
      { name: "rpool", size: 928 * GiB, alloc: 41 * GiB, free: 887 * GiB, frag: 3, dedup: 1, health: "ONLINE" },
      { name: "tank", size: 7.27 * 1024 * GiB, alloc: 3.9 * 1024 * GiB, free: 3.37 * 1024 * GiB, frag: 11, dedup: 1, health: "ONLINE" },
    ];
  });
  r.get("pve/nodes/:node/disks/lvm", (c) => {
    nodeOf(c);
    return {
      leaf: 0,
      children: [
        {
          name: "pve",
          size: 999 * GiB,
          free: 16 * GiB,
          lvcount: 4 + c.host.guests.length,
          leaf: 0,
          children: [{ name: "/dev/nvme0n1p3", size: 999 * GiB, free: 16 * GiB, leaf: 1 }],
        },
      ],
    };
  });
  r.get("pve/nodes/:node/disks/lvmthin", (c) => {
    nodeOf(c);
    const st = c.host.storages.find((s) => s.plugintype === "lvmthin" && s.nodes.includes(c.p.node!));
    const used = st ? Math.min(0.99, (st.base + st.growth * ((c.now - st.growthT0) / 86_400_000)) / st.total) : 0.4;
    return [{ lv: "data", vg: "pve", lv_size: st?.total ?? 794 * GiB, used: Math.round((st?.total ?? 794 * GiB) * used), metadata_size: 8 * GiB, metadata_used: Math.round(8 * GiB * 0.21) }];
  });

  r.get("pve/nodes/:node/network", (c) => {
    const x = nodeX(c);
    const { live, staged } = x.net;
    const names = [...new Set([...live.map((i) => i.iface), ...(staged ?? []).map((i) => i.iface)])];
    const data = names.map((name) => {
      const a = live.find((i) => i.iface === name);
      const b = staged?.find((i) => i.iface === name);
      return ifaceOut((a ?? b)!, a, staged ? b : a);
    });
    const diff = staged ? networkDiff(live, staged) : "";
    return new Reply(data, 200, diff ? { "X-PVE-Changes": base64Utf8(diff) } : {});
  });
  r.get("pve/nodes/:node/network/:iface", (c) => {
    const x = nodeX(c);
    const i = (x.net.staged ?? x.net.live).find((y) => y.iface === c.p.iface);
    if (!i) throw new HttpError(500, `interface does not exist`);
    return { ...i, active: 1 };
  });
  r.post("pve/nodes/:node/network", (c) => {
    const x = nodeX(c);
    const name = str(c.body.iface) ?? "";
    if (!/^[a-zA-Z][a-zA-Z0-9_.]{1,20}$/.test(name)) throw new HttpError(400, "Parameter verification failed.", { iface: "invalid format" });
    const staged = structuredClone(x.net.staged ?? x.net.live);
    if (staged.some((i) => i.iface === name)) throw new HttpError(400, "Parameter verification failed.", { iface: `interface already exists` });
    const type = str(c.body.type) ?? "bridge";
    const i: DemoIface = { iface: name, type, method: "manual", method6: "manual" };
    applyIfaceBody(i, c.body);
    staged.push(i);
    x.net.staged = staged;
    return null;
  });
  r.put("pve/nodes/:node/network/:iface", (c) => {
    const x = nodeX(c);
    const staged = structuredClone(x.net.staged ?? x.net.live);
    const i = staged.find((y) => y.iface === c.p.iface);
    if (!i) throw new HttpError(500, `interface does not exist`);
    applyIfaceBody(i, c.body);
    x.net.staged = staged;
    return null;
  });
  r.del("pve/nodes/:node/network/:iface", (c) => {
    const x = nodeX(c);
    const staged = structuredClone(x.net.staged ?? x.net.live);
    if (c.p.iface === "vmbr0") throw new HttpError(403, "Refused: vmbr0 holds the node's management address");
    if (!staged.some((y) => y.iface === c.p.iface)) throw new HttpError(500, "interface does not exist");
    x.net.staged = staged.filter((y) => y.iface !== c.p.iface);
    return null;
  });
  r.put("pve/nodes/:node/network", (c) => {
    const n = nodeOf(c);
    const x = nodeX(c);
    if (!x.net.staged) throw new HttpError(500, "no changes to apply");
    return c.server.startTask(c.host, {
      node: n.node,
      type: "srvreload",
      id: "networking",
      duration: 2500,
      log: ["ifreload -a", "info: requesting link dump", "info: requesting address dump", "info: loading builtin modules", "info: executing ifup on vmbr0"],
      effect: { k: "ext", name: "network-apply", data: { node: n.node } },
    });
  });
  r.del("pve/nodes/:node/network", (c) => {
    nodeX(c).net.staged = null;
    return null;
  });

  r.get("pve/nodes/:node/dns", (c) => {
    nodeOf(c);
    return { search: "home.arpa", dns1: "10.20.0.53", dns2: "10.20.0.1" };
  });
  r.get("pve/nodes/:node/time", (c) => {
    nodeOf(c);
    const t = Math.floor(c.now / 1000);
    const offset = -new Date(c.now).getTimezoneOffset() * 60;
    return { timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "Europe/Amsterdam", time: t, localtime: t + offset };
  });

  r.get("pve/nodes/:node/apt/update", (c) => {
    nodeOf(c);
    return aptList(c);
  });
  r.post("pve/nodes/:node/apt/update", (c) => {
    const n = nodeOf(c);
    return c.server.startTask(c.host, {
      node: n.node,
      type: "aptupdate",
      duration: 3500,
      user: "root@pam!pocketpve",
      log: [
        "starting apt-get update",
        "Hit:1 http://deb.debian.org/debian trixie InRelease",
        "Get:2 http://deb.debian.org/debian trixie-updates InRelease [47.3 kB]",
        "Get:3 http://security.debian.org/debian-security trixie-security InRelease [43.4 kB]",
        "Hit:4 http://download.proxmox.com/debian/pve trixie InRelease",
        "Fetched 90.7 kB in 1s (102 kB/s)",
        "Reading package lists...",
      ],
      effect: { k: "ext", name: "apt-update", data: { node: n.node } },
    });
  });
  r.get("pve/nodes/:node/apt/versions", (c) => aptVersions(c));
  r.get("pve/nodes/:node/apt/changelog", (c) => {
    nodeOf(c);
    return changelog(c.q.get("name") ?? "", c.q.get("version") ?? undefined);
  });
  r.get("pve/nodes/:node/apt/repositories", (c) => {
    nodeOf(c);
    return { files: [], errors: [], digest: "0", infos: [], "standard-repos": [] };
  });

  r.get("pve/nodes/:node/certificates/info", (c) => {
    const n = nodeOf(c);
    const day = 86_400;
    const t = Math.floor(c.now / 1000);
    return [
      {
        filename: "pve-root-ca.pem",
        subject: `/CN=Proxmox Virtual Environment/OU=${(0xab12cd + n.node.length).toString(16)}/O=PVE Cluster Manager CA`,
        issuer: `/CN=Proxmox Virtual Environment/OU=${(0xab12cd + n.node.length).toString(16)}/O=PVE Cluster Manager CA`,
        notbefore: t - 400 * day,
        notafter: t + 3250 * day,
        "public-key-type": "rsaEncryption",
        "public-key-bits": 4096,
        fingerprint: "3A:9C:51:0E:7D:22:B4:61:AF:08:C3:5E:90:1B:7F:44:D2:66:0A:13:8E:C9:5B:72:21:F0:3D:A8:4E:97:16:BC",
      },
      {
        filename: "pveproxy-ssl.pem",
        subject: `/CN=${n.node}.home.arpa`,
        issuer: "/C=US/O=Let's Encrypt/CN=R12",
        notbefore: t - 61 * day,
        notafter: t + 29 * day,
        san: [`${n.node}.home.arpa`, "pve.home.arpa"],
        "public-key-type": "id-ecPublicKey",
        "public-key-bits": 256,
        fingerprint: "71:0B:2E:C4:93:5A:18:FF:62:D0:47:9E:3C:A5:81:56:EB:24:0D:7F:B3:C8:19:6A:42:F1:05:9D:E7:30:8B:4C",
      },
    ];
  });

  r.get("pve/nodes/:node/journal", (c) => journal(c));
  r.get("pve/nodes/:node/syslog", (c) => syslog(c));

  r.get("pve/nodes/:node/config", (c) => {
    const n = nodeOf(c);
    return { ...(n.description ? { description: n.description } : {}), digest: `d3m0${n.node.length}${(n.description ?? "").length.toString(16)}`.padEnd(40, "0") };
  });
  r.put("pve/nodes/:node/config", (c) => {
    const n = nodeOf(c);
    if ((str(c.body.delete) ?? "").split(",").includes("description")) delete n.description;
    const d = str(c.body.description);
    if (d !== undefined) n.description = d;
    return null;
  });

  r.get("pve/nodes/:node/hosts", (c) => {
    const n = nodeOf(c);
    return { data: `127.0.0.1 localhost.localdomain localhost\n${n.ip} ${n.node}.home.arpa ${n.node}\n`, digest: "0" };
  });
  void MiB;
}
