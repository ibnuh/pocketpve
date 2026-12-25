/** A pretend terminal for the demo: implements the browser side of `WS /api/console/term`
 *  (lib/term-socket.ts's SocketLike) without any network, with a tiny shell that answers
 *  from the demo's simulated hosts. Enough to try the key bar, snippets and terminal
 *  settings: help, ls, uptime, free -h, df -h, pveversion, qm list, pct list, echo,
 *  clear, exit and a few more. */
import type { SocketLike } from "../lib/term-socket.ts";
import { record } from "./activity.ts";
import { demoCtUpgradeLines } from "./ct-updates.ts";
import { GiB } from "./extras-util.ts";
import { configDiskBytes, configMemBytes, guestNow, nodeNow, storageUsed } from "./metrics.ts";
import type { DemoGuest, DemoHost } from "./model.ts";
import type { DemoServer } from "./server.ts";
import { demoServer } from "./server.ts";

const enc = new TextEncoder();

const human = (b: number) => {
  const units = ["B", "Ki", "Mi", "Gi", "Ti"];
  let v = b;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 10 || i === 0 ? Math.round(v) : v.toFixed(1)}${units[i]}`;
};
const pad = (s: string | number, n: number) => String(s).padEnd(n);
const lpad = (s: string | number, n: number) => String(s).padStart(n);

function uptimeText(seconds: number, load: number, now: number): string {
  const d = new Date(now);
  const clock = [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":");
  const days = Math.floor(seconds / 86_400);
  const h = Math.floor((seconds % 86_400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const up = `${days ? `${days} day${days === 1 ? "" : "s"}, ` : ""}${String(h).padStart(2)}:${String(m).padStart(2, "0")}`;
  return ` ${clock} up ${up},  1 user,  load average: ${load.toFixed(2)}, ${(load * 1.07).toFixed(2)}, ${(load * 1.02).toFixed(2)}`;
}

interface Session {
  host: DemoHost;
  node: string;
  /** The guest whose console this is; undefined for the node shell. */
  guest: DemoGuest | undefined;
  hostname: string;
}

const HELP = [
  "This is a pretend shell: nothing here runs on a real machine.",
  "",
  "  help              this text",
  "  ls [-l] [dir]     list files",
  "  cat <file>        show a file",
  "  uptime            how long it has been up",
  "  free -h           memory",
  "  df -h             disk space",
  "  pveversion        Proxmox VE version          (node shell)",
  "  qm list           virtual machines            (node shell)",
  "  pct list          containers                  (node shell)",
  "  echo <text>       print text",
  "  whoami, hostname, date, uname -a",
  "  clear             clear the screen (or Ctrl+L)",
  "  exit              end the session (or Ctrl+D)",
  "",
  "Up/Down recall earlier commands, Tab completes a command name.",
];

const COMMANDS = ["help", "ls", "cat", "uptime", "free", "df", "pveversion", "qm", "pct", "echo", "whoami", "hostname", "date", "uname", "clear", "exit", "history"];

const FILES: Record<string, string[]> = {
  "notes.txt": ["Things to do on the homelab:", "- move immich to the new pool", "- renew the UPS battery", "- try PocketPVE's demo terminal (done!)"],
  "backup.sh": ["#!/bin/sh", "# nightly off-site copy", "vzdump --all --storage backup-nas --mode snapshot --compress zstd"],
};

function run(s: Session, line: string, now: number): { out: string[]; clear?: boolean; exit?: boolean } {
  const argv = line.trim().split(/\s+/).filter(Boolean);
  const [cmd, ...args] = argv;
  if (!cmd) return { out: [] };
  const nodeShell = !s.guest;
  const h = s.host;
  const n = h.nodes.find((x) => x.node === s.node) ?? h.nodes[0]!;
  switch (cmd) {
    case "help":
      return { out: HELP };
    case "clear":
      return { out: [], clear: true };
    case "exit":
    case "logout":
      return { out: ["logout"], exit: true };
    case "echo":
      return { out: [args.join(" ").replace(/^["']|["']$/g, "")] };
    case "whoami":
      return { out: ["root"] };
    case "hostname":
      return { out: [s.hostname] };
    case "date":
      return { out: [new Date(now).toString().replace(/ GMT.*$/, "")] };
    case "uname":
      return { out: [args.includes("-a") ? `Linux ${s.hostname} 6.17.2-1-pve #1 SMP PREEMPT_DYNAMIC PMX 6.17.2-1 (2026-10-21T08:02Z) x86_64 GNU/Linux` : "Linux"] };
    case "history":
      return { out: [] };
    case "ls": {
      const long = args.some((a) => a.startsWith("-") && a.includes("l"));
      const dir = args.find((a) => !a.startsWith("-"));
      if (dir === "/") return { out: ["bin  boot  dev  etc  home  lib  lib64  media  mnt  opt  proc  root  run  sbin  srv  sys  tmp  usr  var"] };
      if (dir && dir !== "~" && dir !== ".") return { out: [`ls: cannot access '${dir}': No such file or directory`] };
      const names = Object.keys(FILES);
      if (!long) return { out: [names.join("  ")] };
      return { out: [`total 8`, ...names.map((f) => `-rw-r--r-- 1 root root ${lpad(FILES[f]!.join("\n").length + 1, 4)} Nov 20 21:14 ${f}`)] };
    }
    case "cat": {
      const f = args[0];
      if (!f) return { out: [] };
      const body = FILES[f.replace(/^\.\//, "")];
      return { out: body ?? [`cat: ${f}: No such file or directory`] };
    }
    case "uptime": {
      if (s.guest) {
        const u = guestNow(s.guest, now);
        return { out: [uptimeText(u.uptime, u.cpu * u.maxcpu, now)] };
      }
      const u = nodeNow(h, n, now);
      return { out: [uptimeText(u.uptime, u.loadavg, now)] };
    }
    case "free": {
      const total = s.guest ? configMemBytes(s.guest) : n.memTotal;
      const used = s.guest ? guestNow(s.guest, now).mem : nodeNow(h, n, now).memused;
      const f = (b: number) => (args.includes("-h") ? human(b) : String(Math.round(b / 1024)));
      const cache = Math.min(total - used, total * 0.18);
      return {
        out: [
          `               total        used        free      shared  buff/cache   available`,
          `Mem:     ${lpad(f(total), 11)} ${lpad(f(used), 11)} ${lpad(f(total - used - cache), 11)} ${lpad(f(total * 0.002), 11)} ${lpad(f(cache), 11)} ${lpad(f(total - used), 11)}`,
          `Swap:    ${lpad(f(s.guest ? Number(s.guest.config.swap ?? 0) * 1024 ** 2 : 8 * GiB), 11)} ${lpad(f(s.guest ? 0 : 312 * 1024 ** 2), 11)} ${lpad(f(s.guest ? Number(s.guest.config.swap ?? 0) * 1024 ** 2 : 8 * GiB - 312 * 1024 ** 2), 11)}`,
        ],
      };
    }
    case "df": {
      const f = (b: number) => (args.includes("-h") ? human(b) : String(Math.round(b / 1024)));
      const head = `Filesystem            Size  Used Avail Use% Mounted on`;
      const row = (fs: string, size: number, used: number, at: string) => `${pad(fs, 20)} ${lpad(f(size), 5)} ${lpad(f(used), 5)} ${lpad(f(size - used), 5)} ${lpad(Math.round((used / size) * 100) + "%", 4)} ${at}`;
      if (s.guest) {
        const size = configDiskBytes(s.guest) || 8 * GiB;
        return { out: [head, row(`/dev/mapper/pve-vm--${s.guest.vmid}--disk--0`, size, size * s.guest.load.disk, "/"), row("none", 492 * 1024, 0, "/dev"), row("tmpfs", 2 * GiB, 0, "/dev/shm")] };
      }
      const u = nodeNow(h, n, now);
      const lines = [head, row("udev", 31 * GiB, 0, "/dev"), row("/dev/mapper/pve-root", n.rootTotal, u.rootUsed, "/"), row("/dev/nvme0n1p2", 1022 * 1024 ** 2, 12 * 1024 ** 2, "/boot/efi"), row("/dev/fuse", 128 * 1024 ** 2, 48 * 1024, "/etc/pve")];
      for (const st of h.storages) if (st.plugintype === "nfs" || st.plugintype === "cephfs") lines.push(row(st.plugintype === "nfs" ? `10.20.0.10:/mnt/tank/${st.storage}` : "10.30.0.11,10.30.0.12,10.30.0.13:/", st.total, storageUsed(h, st, now), `/mnt/pve/${st.storage}`));
      return { out: lines };
    }
    case "pveversion":
      if (!nodeShell) return { out: [`-bash: pveversion: command not found`] };
      return { out: [`pve-manager/9.2.3/8f1b2c3d4e5f6a7b (running kernel: 6.17.2-1-pve)`] };
    case "qm": {
      if (!nodeShell) return { out: [`-bash: qm: command not found`] };
      if (args[0] !== "list") return { out: [`USAGE: qm <COMMAND> [ARGS] [OPTIONS]`, `       qm list`, ``, `(in the demo only "qm list" is simulated)`] };
      const vms = h.guests.filter((g) => g.type === "qemu" && g.node === n.node).sort((a, b) => a.vmid - b.vmid);
      return {
        out: [
          `      VMID NAME                 STATUS     MEM(MB)    BOOTDISK(GB) PID       `,
          ...vms.map((g) => {
            const run = g.status !== "stopped";
            return `${lpad(g.vmid, 10)} ${pad(String(g.config.name ?? ""), 20)} ${pad(g.status, 10)} ${pad(g.config.memory ?? 0, 10)} ${lpad((configDiskBytes(g) / GiB).toFixed(2), 12)} ${pad(run ? 10_000 + g.vmid * 7 : 0, 10)}`;
          }),
        ],
      };
    }
    case "pct": {
      if (!nodeShell) return { out: [`-bash: pct: command not found`] };
      if (args[0] !== "list") return { out: [`USAGE: pct <COMMAND> [ARGS] [OPTIONS]`, `       pct list`, ``, `(in the demo only "pct list" is simulated)`] };
      const cts = h.guests.filter((g) => g.type === "lxc" && g.node === n.node).sort((a, b) => a.vmid - b.vmid);
      return { out: [`VMID       Status     Lock         Name                `, ...cts.map((g) => `${pad(g.vmid, 10)} ${pad(g.status, 10)} ${pad(g.lock ?? "", 12)} ${String(g.config.hostname ?? "")}`)] };
    }
    default:
      return { out: [`-bash: ${cmd}: command not found`] };
  }
}

const OPEN = 1;
const CLOSED = 3;

/** A SocketLike that never touches the network. */
class FakeTermSocket implements SocketLike {
  binaryType = "arraybuffer";
  readyState = 0;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null = null;

  private server: DemoServer;
  private session: Session | undefined;
  private kind: string;
  private line = "";
  private history: string[] = [];
  private histPos = 0;
  private openedAt = 0;
  private upgrade: ReturnType<typeof setTimeout>[] = [];

  constructor(url: string, server: DemoServer) {
    this.server = server;
    const u = new URL(url, "http://demo.invalid");
    this.kind = u.searchParams.get("kind") ?? "node";
    setTimeout(() => void this.start(u.searchParams), 60);
  }

  private async start(q: URLSearchParams): Promise<void> {
    await this.server.init();
    if (this.readyState === CLOSED) return;
    this.readyState = OPEN;
    this.onopen?.({});
    const state = this.server.state;
    const host = state.hosts.find((h) => h.id === q.get("host")) ?? state.hosts[0]!;
    const node = q.get("node") ?? host.nodes[0]!.node;
    const vmid = Number(q.get("vmid"));
    const type = this.kind === "ct-upgrade" ? "lxc" : this.kind;
    const guest = type === "lxc" || type === "qemu" ? host.guests.find((g) => g.type === type && g.vmid === vmid) : undefined;
    if (!host.online) return this.fail(`Cannot reach ${host.name}`);
    if ((type === "lxc" || type === "qemu") && !guest) return this.fail(`${type === "qemu" ? "VM" : "CT"} ${vmid} does not exist`);
    if (this.kind === "ct-upgrade" && guest && host.protectedVmids.includes(guest.vmid)) return this.fail(`CT ${guest.vmid} is protected (PROTECTED_VMIDS): PocketPVE only reads it.`);
    if (guest && guest.status !== "running") return this.fail(`${guest.type === "qemu" ? "VM" : "CT"} ${guest.vmid} is not running`);
    this.session = { host, node, guest, hostname: guest ? String(guest.config.name ?? guest.config.hostname ?? `ct${vmid}`) : node };
    this.openedAt = Date.now();
    record(this.server, {
      kind: "console",
      action: "console.open",
      ok: true,
      host: host.id,
      hostName: host.name,
      node,
      ...(guest ? { guest: { type: guest.type, vmid: guest.vmid, name: this.session.hostname } } : {}),
      fields: { term: this.kind },
      summary: `Opened the ${guest ? `console of ${guest.type === "qemu" ? "VM" : "CT"} ${guest.vmid} ${this.session.hostname}` : this.kind === "upgrade" ? "upgrade terminal" : "node shell"} on ${host.name}`,
    });
    void this.server.persist();
    setTimeout(() => {
      if (this.readyState !== OPEN) return;
      this.onmessage?.({ data: JSON.stringify({ type: "ready" }) });
      if (this.kind === "upgrade") this.runUpgrade();
      else if (this.kind === "ct-upgrade") this.runCtUpgrade();
      else {
        this.write(
          [
            `Linux ${this.session!.hostname} 6.17.2-1-pve #1 SMP PREEMPT_DYNAMIC x86_64`,
            "",
            "\x1b[1mPocketPVE demo:\x1b[0m this is a pretend shell with simulated data.",
            "Type \x1b[1mhelp\x1b[0m to see what it knows.",
            "",
          ].join("\r\n") + "\r\n",
        );
        this.prompt();
      }
    }, 250);
  }

  private fail(message: string): void {
    this.onmessage?.({ data: JSON.stringify({ type: "error", message }) });
    this.finish(1011);
  }

  private write(text: string): void {
    if (this.readyState !== OPEN) return;
    const bytes = enc.encode(text);
    this.onmessage?.({ data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) });
  }

  private prompt(): void {
    this.write(`\x1b[1;32mroot@${this.session?.hostname ?? "pve"}\x1b[0m:\x1b[1;34m~\x1b[0m# `);
  }

  private runUpgrade(): void {
    const lines = [
      "Reading package lists... Done",
      "Building dependency tree... Done",
      "Reading state information... Done",
      "Calculating upgrade... Done",
      "The following packages will be upgraded:",
      "  libpve-common-perl proxmox-widget-toolkit pve-manager qemu-server",
      "4 upgraded, 0 newly installed, 0 to remove and 0 not upgraded.",
      "(demo: nothing is installed for real)",
      "Get:1 http://download.proxmox.com/debian/pve trixie/pve-no-subscription amd64 pve-manager all 9.2.4 [612 kB]",
      "Fetched 2,413 kB in 1s (2,198 kB/s)",
      "Unpacking pve-manager (9.2.4) over (9.2.3) ...",
      "Setting up pve-manager (9.2.4) ...",
      "",
      "--- apt-get dist-upgrade finished ---",
    ];
    this.play(lines);
  }

  private runCtUpgrade(): void {
    const g = this.session!.guest!;
    this.play(demoCtUpgradeLines(g, this.server.now()), () => {
      g.updated = this.server.now();
      void this.server.persist();
    });
  }

  /** Prints the lines like a running command, then ends the session. */
  private play(lines: string[], done?: () => void): void {
    lines.forEach((l, i) => this.upgrade.push(setTimeout(() => this.write(`${l}\r\n`), 300 + i * 260)));
    this.upgrade.push(
      setTimeout(() => {
        done?.();
        this.finish(1000);
      }, 600 + lines.length * 260),
    );
  }

  private submit(): void {
    const cmd = this.line;
    this.line = "";
    this.write("\r\n");
    if (cmd.trim()) {
      this.history.push(cmd);
      if (this.history.length > 100) this.history.shift();
    }
    this.histPos = this.history.length;
    const res = cmd.trim() === "history" ? { out: this.history.map((h, i) => `${lpad(i + 1, 5)}  ${h}`) } : run(this.session!, cmd, this.server.now());
    if (res.clear) this.write("\x1b[H\x1b[2J\x1b[3J");
    if (res.out.length) this.write(res.out.join("\r\n") + "\r\n");
    if (res.exit) {
      setTimeout(() => this.finish(1000), 120);
      return;
    }
    this.prompt();
  }

  private replaceLine(next: string): void {
    this.write("\r\x1b[K");
    this.line = next;
    this.prompt();
    this.write(next);
  }

  private input(data: string): void {
    if (!this.session || this.kind === "upgrade" || this.kind === "ct-upgrade") return;
    // Escape sequences first: arrows (history), the rest is ignored.
    if (data === "\x1b[A" || data === "\x1bOA") {
      if (this.histPos > 0) this.replaceLine(this.history[--this.histPos] ?? "");
      return;
    }
    if (data === "\x1b[B" || data === "\x1bOB") {
      if (this.histPos < this.history.length) {
        this.histPos++;
        this.replaceLine(this.history[this.histPos] ?? "");
      }
      return;
    }
    if (data.startsWith("\x1b")) return;
    for (const ch of data) {
      if (ch === "\r" || ch === "\n") this.submit();
      else if (ch === "\x7f" || ch === "\b") {
        if (this.line) {
          this.line = [...this.line].slice(0, -1).join("");
          this.write("\b \b");
        }
      } else if (ch === "\x03") {
        this.write("^C\r\n");
        this.line = "";
        this.prompt();
      } else if (ch === "\x04") {
        if (!this.line) {
          this.write("logout\r\n");
          setTimeout(() => this.finish(1000), 120);
          return;
        }
      } else if (ch === "\x0c") {
        this.write("\x1b[H\x1b[2J");
        this.prompt();
        this.write(this.line);
      } else if (ch === "\t") {
        if (!this.line.includes(" ")) {
          const hits = COMMANDS.filter((c) => c.startsWith(this.line));
          if (hits.length === 1) {
            const rest = hits[0]!.slice(this.line.length) + " ";
            this.line += rest;
            this.write(rest);
          } else if (hits.length > 1) {
            this.write(`\r\n${hits.join("  ")}\r\n`);
            this.prompt();
            this.write(this.line);
          }
        }
      } else if (ch >= " ") {
        this.line += ch;
        this.write(ch);
      }
    }
  }

  send(frame: string): void {
    if (this.readyState !== OPEN) return;
    const m = /^0:(\d+):([\s\S]*)$/.exec(frame);
    if (m) this.input(m[2]!);
  }

  close(): void {
    this.finish(1000);
  }

  private finish(code: number): void {
    if (this.readyState === CLOSED) return;
    const wasOpen = this.readyState === OPEN && !!this.session;
    this.readyState = CLOSED;
    for (const t of this.upgrade) clearTimeout(t);
    if (wasOpen && this.session) {
      const s = this.session;
      record(this.server, {
        kind: "console",
        action: "console.close",
        ok: true,
        host: s.host.id,
        hostName: s.host.name,
        node: s.node,
        ...(s.guest ? { guest: { type: s.guest.type, vmid: s.guest.vmid, name: s.hostname } } : {}),
        fields: { term: this.kind },
        durationS: Math.round((Date.now() - this.openedAt) / 1000),
        summary: `Closed the ${s.guest ? `console of ${s.guest.type === "qemu" ? "VM" : "CT"} ${s.guest.vmid} ${s.hostname}` : this.kind === "upgrade" ? "upgrade terminal" : "node shell"} on ${s.host.name}`,
      });
      void this.server.persist();
    }
    setTimeout(() => this.onclose?.({ code }), 0);
  }
}

/** `createSocket` for TermSocket in the demo build. */
export function createDemoSocket(url: string): SocketLike {
  return new FakeTermSocket(url, demoServer());
}

export { run as runShellCommand };
