# Features

What PocketPVE does, by area. "Needs" names what a screen needs beyond the default
least-privilege token from `scripts/pve-setup.sh` (see
[what each kind of token can do](install.md#what-each-kind-of-token-can-do)): a missing
Proxmox privilege, `SSH_TARGET`, or a setting. A root token (`--root`) covers every
privilege. Privileges for the newer write features follow Proxmox's permission checks and
were not all exercised with a least-privilege token.

- [Hosts and Home](#hosts-and-home) · [Guests](#guests) · [Creating and changing guests](#creating-and-changing-guests)
- [Snapshots, backups and restore](#snapshots-backups-and-restore) · [Firewall](#firewall)
- [Storage](#storage) · [Node](#node) · [Clusters](#clusters) · [Consoles](#consoles)
- [Alerts](#alerts) · [Tasks and activity](#tasks-and-activity) · [Sign-in and security](#sign-in-and-security)
- [The app](#the-app) · [Bots and AI agents](#bots-and-ai-agents)

## Hosts and Home

- **Single-host dashboard**: CPU, memory, load, storage meters, temperatures, top
  consumers, recent tasks, and what needs attention (guests without a backup job, a
  pending reboot, storage filling up).
- **Several Proxmox hosts** from one install (`HOSTS_FILE`), each with its own token,
  certificate pin, SSH target and protected guests. One sign-in covers all of them.
- **All-hosts Home**: one card per host with CPU, memory, guests, open alerts, reboot
  required, full storages, the storage that fills up first and stopped guests that should
  be running; every host one tap away on Home, in section headers and in the sidebar; `?host=<id>` links.
- **Quick to switch**: a host opens on the numbers it last showed (kept in memory for ten
  minutes, gone on sign-out and app lock) and refreshes right away.
- **When a host does not answer**, every screen of that host says so, with Wake (if set up),
  Retry and one tap to another host. Data already loaded stays on screen, marked as old. When
  PocketPVE itself cannot be reached, the app says that and keeps trying while it is in view.
- **Favourite guests**, starred per device and shown first.
- **Wake-on-LAN**: "Wake host" on a host that does not answer, sent from the PocketPVE
  machine or through an always-on relay on the host's LAN over SSH; the app waits up to 3
  minutes for Proxmox to answer. Needs `WOL_*` or `wol` in the hosts file
  ([setup](install.md#wake-on-lan)).

## Guests

- **Guest list** of every VM and container, with live CPU and memory, filters (running,
  stopped, VMs, containers), sorting and search by name, VMID, tag or IP address; node names in
  a cluster. The search also finds guests on your other hosts. Addresses come from running
  containers and from running VMs with the guest agent.
- **Power**: start from the list or the guest; shut down, reboot, stop, with a confirmation sheet that names the guest
  and the node for anything that can lose data, and a task pill that follows the action to
  its result. If Proxmox received a request but did not answer, the app says it may still run
  and points to Tasks.
- **Guest detail**: the main address on top (tap to copy), summary with addresses (guest
  agent or container interfaces), live
  usage, graphs (hour to year, each with its average and peak, and the data moved over network and disk in that period), configuration, snapshots, backups, firewall and the
  guest's tasks. A stopped guest says why (a failed start, or the last shutdown or stop) with a
  link to the task.
- **Filesystems of a VM**: on the Summary tab of a running VM whose guest agent answers, how
  full each filesystem inside it is, fullest first, read at most once a minute. Needs
  `VM.GuestAgent.Audit` (Proxmox VE 9) or `VM.Monitor` (Proxmox VE 8, `--vm-monitor`).
- **Notes** rendered as Markdown, as in Proxmox.
- **Protected guests** (`PROTECTED_VMIDS`): the server refuses power actions,
  configuration changes, deletion, rollback, restore over them and migration; the app
  disables those actions and says why.

## Creating and changing guests

Sizes and counts can be typed as well as stepped. What you set in the new guest forms is kept
(in memory, until Create, sign-out or app lock) while you look elsewhere.

| Feature | Needs |
|---|---|
| New container wizard (template, resources, network, password or SSH key) and New VM wizard (ISO, resources, disks, network) from the Guests screen's + menu | `VM.Allocate`, `Datastore.AllocateSpace`, `SDN.Use` on the bridge, `VM.Config.*` |
| Clone a guest into a new VMID (also allowed for protected guests) | `VM.Clone`, `VM.Allocate`, `Datastore.AllocateSpace` |
| Delete a guest | `VM.Allocate` |
| Options: start at boot, startup order and up and down delays, tags, notes | `VM.Config.Options`; Proxmox also wants `Sys.Modify` on `/` for the startup order |
| CPU cores, memory and swap, disk size (grow only) from the Config tab | `VM.Config.CPU`, `VM.Config.Memory`, `VM.Config.Disk`, `Datastore.AllocateSpace` |
| Move a disk to another storage of the node (VMs also while running; container volumes only when stopped), with free space shown and the old copy kept unless asked otherwise. A disk a snapshot uses cannot be deleted by the move | `VM.Config.Disk`, `Datastore.AllocateSpace` |
| Delete an unused disk of the guest, confirmed by typing its name (never one named for another guest, or one a snapshot uses) | `VM.Config.Disk`, `Datastore.AllocateSpace` |
| Network interfaces: add, edit and remove (bridge, VLAN tag, firewall, MTU; containers: IPv4 and IPv6 addresses; VMs: model, link up or down, and cloud-init addresses where the VM has cloud-init). Only changed values are written, the MAC address stays, and a change made elsewhere meanwhile is refused | `VM.Config.Network`, `SDN.Use` on the bridge; cloud-init addresses also allow `VM.Config.Cloudinit` |

## Snapshots, backups and restore

| Feature | Needs |
|---|---|
| Snapshots: take (with RAM for VMs), roll back, delete | default token |
| Backups: run now, list per guest, delete | default token; deleting may need `Datastore.Allocate` |
| Restore a backup over its guest (stopped first, confirmed by typing its name) or as a new guest with its own VMID, storage, name and fresh MAC addresses; a protected guest's backup only as a new guest | `VM.Allocate`, `VM.Backup`, `Datastore.AllocateSpace` |
| Backups screen (Storage › Backup coverage, also linked from Home and the node): per guest the last backup, its age, size and place, how many separate disks hold a copy, which job covers it and what it leaves out; guests with no recent backup or no job; backups of deleted guests; backup storages with the disk under them and its SMART state; recent runs with each failed guest | default token; the disks under a storage need `SSH_TARGET` |
| Backup jobs: create, edit, enable or disable, run now and delete, with schedule presets, the next runs in words and retention; allow the `backup` content type on a storage | default token for jobs and run now (`Sys.Modify`, `VM.Backup`; jobs not with `--strict`); `Datastore.Allocate` to change a storage's content types |
| Delete backups of deleted guests (typed confirmation; protected backups never) | `Datastore.Allocate` |
| [Test this backup](#testing-a-backup): restore it to a temporary guest without network, start it, then delete it | `VM.Allocate`, `VM.Backup`, `VM.PowerMgmt`, `Datastore.AllocateSpace`, the `VM.Config.*` privileges (`Disk`, `CDROM`, `CPU`, `Memory`, `Network`, `Options`, `HWType`, `Cloudinit`), `SDN.Use` on the bridges the backup names; a writable `DATA_DIR` |
| Dismiss backup warnings for guests that need no backup (temporary ones, for example), on every device; new guests still get them | default token; a writable `DATA_DIR` |
| Backup alerts: a guest not backed up in N days, only backups on a failing disk, a job that failed several runs in a row | default token |

A job that includes a protected guest must use snapshot mode and keep its backups
(`remove=0`, no `prune-backups`); the server refuses it otherwise.

### Testing a backup

A backup that exists is not a backup that works. "Test this backup" (on a backup of a guest
or of a storage, and "Test newest backup" on the Backups screen) restores it to a new guest,
takes out its network devices and everything that reaches the host, starts it, watches it for
60 s, stops it and deletes it. It runs on the server, one at a time per host, so the app can
be closed. You pick the storage and see the temporary id and name, the space needed and the
free memory first; with too little of either it does not start.

"Passed" means the restore ended OK, the guest started and was still running after 60 s, and,
for a VM with the guest agent enabled, that the agent answered within 5 minutes. Without an
agent (and for containers) nothing inside the guest is checked, and the result says so.

Limits:

- A backup whose config cannot be made safe is deleted again without being started ("could
  not be tested safely"): for example one with a disk that would belong to another guest.
- Proxmox itself only lets `root@pam` (not a token) restore some configs, such as raw PCI or
  USB devices or container bind mounts. Those report a failed restore.
- A backup job set to all guests that runs during a test may back up the temporary guest too.
- It uses CPU (capped at 2 cores), memory and disk on the node while it runs.
- No schedule: each test is started by hand.

## Firewall

| Feature | Needs |
|---|---|
| Guest firewall: turn it on or off, add, edit, move and delete rules (direction, action, macro or protocol and ports, source and destination with aliases and IP sets, interface, log level, comment) | `VM.Config.Network` |
| "Block IP": drop an address or CIDR on a guest, as a rule or through its `blocked` IP set | `VM.Config.Network` |
| Guest aliases and IP sets: create, fill, delete | `VM.Config.Network` |
| Firewall log for a guest and for the node, parsed and filtered, with a live tail; tap a line to block its source | default token |
| Node and datacenter rules | read only |

## Storage

- **Storage list and browser**: usage, content types, backups grouped by guest, ISO
  images, templates and disk images, with search and sorting.
- **Provisioned space** on a thin storage (LVM-thin, Ceph RBD, Btrfs): the total size of its
  guest disks against its capacity, linked clones in full. Snapshots take space this leaves out.
  Not shown for ZFS and file storages, where thin or not depends on settings. Proxmox lists guest
  disks only to a token with `VM.Config.Disk` on the guest (the default token lacks it) or
  `Datastore.Allocate` on the storage: with it on only some guests, only theirs are counted.
- **Storage forecast**: a fill trend from Proxmox's own storage history (one-off
  cleanups and short spikes ignored), "full in ~N days" on rows and Home, a dashed
  projection on the week, month and year charts, and an alert before it fills.
- **Downloads onto a storage** (Proxmox fetches them): ISO images, container templates and
  import files from a URL, with the file's name and size checked first, an optional
  checksum and links to official checksum lists; the node's container template catalogue;
  Docker/OCI images pulled as container templates (PVE 9). Needs
  `Datastore.AllocateTemplate` on the storage and `Sys.AccessNetwork` on the node (or
  `Sys.Audit` + `Sys.Modify` on `/` for URL downloads); the app names a missing privilege
  before it starts.

## Node

| Feature | Needs |
|---|---|
| Overview with what needs attention, graphs with average and peak and the data moved over the network, services, disks with SMART and ZFS pools, the system journal | default token |
| On the overview, what running guests have been given: memory and vCPUs against the node's, and the total with every guest started. Limits and ballooned memory are ceilings, not reservations; host and ZFS memory come on top; templates and guests the token cannot see are not counted, nor are the vCPUs of a container that may use every thread | default token |
| Host temperatures; offer to install lm-sensors when missing | `SSH_TARGET` |
| Temperature history charts on the Metrics tab (sampled by PocketPVE every minute, kept a year) | `SSH_TARGET`, writable `DATA_DIR` to keep it across restarts |
| Pending updates with changelogs | default token (`Sys.Modify`; not with `--strict`) |
| Upgrade terminal (`apt-get dist-upgrade` in a terminal you watch) and the "reboot required" banner and alert (new kernel or updated libraries) | `SSH_TARGET` |
| [Updates in containers](#updates-in-containers): pending packages per running Debian or Ubuntu container, check for updates, and update in a terminal with a snapshot first | `SSH_TARGET` as root; `VM.Snapshot` for the snapshot |
| Network: interfaces, pending changes, stage safe edits and new bridges, apply or revert; the server refuses a change that would cut the host off its management address or put another interface inside its network | default token (`Sys.Modify`; not with `--strict`) |
| Reboot or shut down the host | `Sys.PowerMgmt` |

### Updates in containers

On the Node screen's Updates tab and on a container's own screen: for each running LXC
container on the node behind `SSH_TARGET`, how many packages can be updated (security
updates counted apart where apt says so), each with its old and new version, the packages
held back, and "restart needed" when the container has `/run/reboot-required` (many
containers never create it).

- **Reading changes nothing in the container.** It is a simulated upgrade from the package
  lists the container already has, shown with their age. **Check for updates** (per
  container or all, three at a time) runs `apt-get update` first. Nothing is checked in the
  background; results stay in memory until the server restarts.
- **Update** offers a snapshot first (on by default) and waits for it; if it fails, the
  update does not start. A container whose storage cannot snapshot needs you to confirm
  going on without one (take a backup first). Then `apt-get dist-upgrade` runs in a terminal
  you watch, one container at a time per host.
- Keep the terminal open until it says it finished. Leaving it, the app lock or a lost
  connection interrupts apt-get, which can leave packages half installed; repair with
  `pct exec <id> -- dpkg --configure -a` in the host shell, or roll the snapshot back.
- `PROTECTED_VMIDS` containers are only read. `READ_ONLY` refuses checking and updating.
  Agent tokens reach none of this.
- Only Debian and Ubuntu (apt); others show "Not supported". **Virtual machines are not
  covered**: update them from inside.

## Clusters

- A node picker on the Node screen, node names on guest rows and in search, one row per
  node on Home.
- A Cluster tab: quorum and members, HA (manager, LRMs, resources, PVE 9 rules or PVE 8
  groups) and Ceph (health, OSDs, monitors, placement groups, pools), read only.
- **Migrate** a guest to another node: running VMs live with their local disks, running
  containers by restart migration, with an optional target storage and Proxmox's own
  precheck. Needs `VM.Migrate`; refused for protected guests.
- The SSH features cover the node behind `SSH_TARGET`; on other nodes the app says so and
  the node shell is Proxmox's terminal.

## Consoles

- **Terminal** (xterm.js) for containers, for VMs with a serial port and for the host, with
  an on-screen key bar (Esc, Tab, sticky Shift, Ctrl and Alt, arrows, F1 to F12, custom
  keys) in a layout of your choice (classic, laptop-style inverted T, one compact row, split
  rows, or a swipe pad for the arrows; landscape uses the compact row) and saved snippets.
- **Terminal settings**, per device and applied live: colour schemes (or match the app),
  bundled JetBrains Mono and Fira Code, size (also by pinch), line height, letter spacing,
  cursor, scrollback, bell, copy on select, Alt as Meta, keep the screen awake.
- **Keyboard and screen reader**: Shift+F6 moves between the console and the buttons above it, since
  Tab goes to the shell. "Screen reader support" in the terminal settings lets VoiceOver, TalkBack
  and others read the screen and new output.
- **Quick on a slow link**: typing shows at once, dimmed until the host has echoed it (never at
  a password prompt), and Ctrl+C stops a runaway command without waiting for what it had
  already printed; a note says how much was left out. Both the GPU drawing and the instant
  typing can be turned off in the terminal settings.
- **Touch**: scrolling follows the finger and a flick keeps going, also inside less, vim, htop
  and tmux. Hold to select a word, move on to select more, and copy it from the button that
  appears. Scrolled up, a button leads back to the latest output and says when there is more.
- **Reconnects** by itself after a drop, and at once when you come back to the app or the
  network returns. It is a new session: a program that ran in the old one has ended, so use
  tmux for long jobs.
- **Graphical console** (noVNC) for VMs.
- **Host shell**: a real shell over SSH with `SSH_TARGET`; otherwise Proxmox's login prompt
  (an API token cannot log in to the host).

## Alerts

- Checked on the server once a minute, for every host: a guest that stopped on its own,
  failed tasks and backups, full storage, a storage forecast, SMART trouble, high
  temperatures, a pending reboot and Proxmox not answering.
- **Push notifications** to installed phones, even with the app closed (iOS needs the app
  on the Home Screen, iOS 16.4+), linking to the right host.
- Acknowledge, snooze (1 hour to 1 week), dismiss, or mute a subject per host; rules and
  thresholds in Settings.
- **Notification channels**, sent by the server itself: ntfy, Telegram, Gotify, email
  (SMTP) and a signed webhook, several at once, each with its own minimum severity, "send
  resolves", a test button and its last result; retries with backoff, and tokens that never
  leave the server. An optional **daily summary** per host: open alerts, failed backups,
  storage filling up and SMART warnings, or "All good"
  ([setup per channel](install.md#notification-channels)).
- **Quiet hours**: between two times (server time) only critical notifications go out; the
  rest arrive as one message afterwards. Alerts still show in the app at once.
- **Outage ping**: PocketPVE requests a URL of an outside monitor after each check, so you
  hear when the host it runs on dies ([setup](install.md#outage-ping)). Needs no Proxmox
  privilege.

## Tasks and activity

- **Tasks**: running and recent tasks with their real Proxmox log, tailing live, failures
  kept with their error; the task pill shows download progress.
- **Activity log**: everything done through PocketPVE (power actions, changes with their
  task, consoles, the upgrade terminal, sign-ins with method and address, passkey and TOTP
  changes, alert actions, Wake-on-LAN), with the device and a short session id; filters,
  search and a JSON Lines export. Never request bodies or secrets. `ACTIVITY_LOG=0` turns it
  off.

## Sign-in and security

- Password sign-in with a rate limit, signed `HttpOnly` cookies, CSRF and origin checks,
  a strict Content-Security-Policy, a Permissions-Policy and HSTS, `APP_ALLOWED_HOSTS`,
  `READ_ONLY`, `PROTECTED_VMIDS` and TLS pinning. Proxmox parameters sent twice are refused,
  so the guards always check the value Proxmox uses. See the [security model](security.md).
- **Passkeys** (face, fingerprint or screen lock), per address.
- **Authenticator codes** (TOTP) with 10 hashed recovery codes; `AUTH_REQUIRE_2FA=1`
  turns password-only sign-in off.
- **OpenID Connect** (Authentik, Keycloak, Authelia, Pocket ID and others) with
  allow-lists; `OIDC_ONLY=1` turns the password off.
- **App lock**: locks the app after 1 to 60 minutes in the background or idle, enforced by
  the server; unlock with a passkey, the password or OIDC.

## The app

- Installs to the home screen on iOS and Android (Settings has an Install app section).
- Light and dark, nine colour themes, accent colours and a text size, per device.
- Pull to refresh on every screen except the console.
- Back closes the open sheet. A form with something typed or changed in it asks before Back, a
  drag or a tap beside it discards that.
- Built for a phone at 360 px and up, with 44 px touch targets.
- On a desktop (1200 px and wider): a labelled sidebar, a sortable guest table, two-column
  detail screens and dialogs instead of sheets. "/" jumps to the search field, and the
  console uses the whole window without the on-screen keys (Terminal options brings them back).
- Ctrl+K (Cmd+K on a Mac) opens a quick switcher from any screen but the console: type part
  of a guest's name, ID, tag or IP address (on any host), a storage, a page or a host, then Enter. Hosts are listed
  before you type. Shift+Enter opens a
  running guest's console.
- Checkboxes in the desktop guest table (Shift+click selects a range) to start, shut down,
  reboot, stop or back up several guests at once. The dialog lists every guest it acts on
  and every one it skips, with the reason; protected guests are only ever backed up, in
  snapshot mode. Backups run one after another per node and prune nothing.

## Bots and AI agents

Full guide: [agents.md](agents.md). Settings > Agents and the Approvals screen.

- **Agent tokens** for Claude Code, Claude Desktop, n8n or a homelab bot instead of a
  Proxmox token: read, operate or admin, optionally limited to some hosts, some guests (ids
  or tags), an expiry and a rate limit. Shown once; making or widening one needs a passkey
  or the password again; the owner is notified when one is made, raised or revoked.
- **MCP endpoint** (`/api/mcp`, Streamable HTTP) with 21 tools (guests, power, snapshots,
  backups, alerts, tasks, storage with the forecast, nodes, approvals) and the REST API with
  the same token. No shell or command tool, no consoles.
- **Approvals**: stop, shutdown, reboot, delete, restore, rollback, network and firewall
  changes wait for the owner by default (push and notification channels, 15 minutes); once
  approved the server runs exactly that request, once. Adjustable per token.
- **Audit**: everything an agent does is in the activity log with the token's name.
