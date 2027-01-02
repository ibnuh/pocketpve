# Changelog

All notable changes to PocketPVE are listed here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Changed

- Consoles and other screens no longer stall while someone searches, filters or exports a long
  activity log, or pages back in it. Old pages open at once, and searches need far less memory.
- "All hosts" knows three to four times sooner which stopped guests should have started at boot, on a
  single host with many of them over a slow connection.
- An open app uses far less data and keeps the phone less busy: each refresh of Home, the guest list
  and the tasks now sends only what changed since the last one, and next to nothing when nothing did.
- The app opens sooner, most of all on a slow or distant connection: it downloads less to start, a
  repeat visit over plain HTTP waits for one round trip less, and the server itself starts faster. The
  login screen no longer waits behind the logo once it is ready.
- The quick switcher (Ctrl+K) keeps up with typing on large clusters. With 5,000 guests on a
  slow device a key took half a second, often more, and an arrow key a third of a second.
- Updated dependencies, among them the ones that send email (nodemailer 11.2) and serve the app
  (@hono/node-server 2.2).
- Terminals print as fast as the connection carries (on a fast one to somewhere far away they used
  a seventh of it), and Ctrl+C in a flood answers sooner on a slow one.
- A VM's display opens four round trips to the server sooner: half a second on a phone connection
  with a delay of 120 ms.
- Hosts with hundreds of guests: the guest list opens, scrolls, searches and takes in new numbers
  several times faster, and scrolls without dropping frames on a slow phone.
- Going back from a guest to a long list shows the same rows as before, not some a little further up.
- Long logs open in one round trip, with the lines you look at first at the front. Following a
  service makes Proxmox read only the new lines, no longer the whole log every time.
- Searching a long task log is faster.
- Backup coverage asks Proxmox for less and is there sooner, "Old after" answers at once, and with
  hundreds of guests the Backups screen stays responsive.

### Fixed

- "Jump to error" lands on the error in a long log with wrapped lines. It could stop thousands of
  lines away.
- On a very slow link an answer that is still arriving is no longer given up after 20 seconds, and a
  task log that breaks off goes on where it stopped.

## [0.3.0] - 2027-01-02

Upgrade soon: this closes several security holes. It also fixes many smaller faults across the
whole app, and makes slow networks, clusters and long consoles faster.

### Before you upgrade

- An on/off setting that holds anything but `1`/`0`, `true`/`false`, `yes`/`no` or `on`/`off` now
  stops the server and the installer, and is named. Before, `READ_ONLY="1"` with the quotes kept
  (`docker run --env-file` does that) or a typo was silently read as off.
- `install.sh --dir` takes only a new or empty folder, or an existing PocketPVE. Run without the
  `--dir` of the first time, it names the existing folder instead of installing a second copy.
- Shift+F6 in a console now moves to the buttons above it, and no longer reaches the program in it
  (Midnight Commander renames a file with it).

### Security

- After "Sign out other devices", a copied cookie can no longer change anything. It could for 30
  seconds more, and create an agent token in that time.
- A request that sends its body slowly is judged by the session as it is once the body has arrived.
- The network guard knows the alternative names Proxmox VE 9 gives network cards, so the card of the
  management bridge stays locked.
- Sign-in attempts are limited per address again behind a proxy that writes `ip:port` in
  `X-Forwarded-For`.
- Passkey requests belong to the session that asked, and a used two-factor code stays used when the
  server stops right after.
- A disk of a protected guest that is attached to another guest is safe when that guest is rolled
  back or made into a template: both are refused.
- Agent tokens: a change that could not be saved is undone, and starting a guest with extra
  parameters needs `admin`. Agents are told to treat guest names, notes and logs as data.
- Agent tokens can no longer make the node look up a web address, a registry or a network storage
  they name. Those reads never waited for approval. Downloads still do.

### Added

- Shift+F6 moves between a console and the buttons above it. "Screen reader support" is a new switch
  in the terminal settings, off by default.
- An app left open checks once an hour whether PocketPVE was updated, and offers "Reload".
- The browser tab and its history show the name of the screen or the guest.
- Restore warns before it replaces a guest with another name, and names the disks a backup does not
  hold.
- `PUT /api/alerts/settings` takes `unmute`.

### Changed

- A first visit downloads 9% less and shows Home about 10% sooner on a slow connection.
- A cluster node that is off no longer slows the pages of the others (3.1 s before, under 0.1 s now),
  and "All hosts" answers sooner.
- Pasting a long text into a console no longer freezes the page (200 KB: 1.35 s before, 0.08 s now).
- The activity log asks only for what is new, and following a long task log takes less work.
- AI agents get `list_hosts` and `list_backups` two to three times sooner, and smaller answers.
- Alerts: a shared storage alerts once, not once per node, and muting it mutes it for all nodes.
  Channels wait as long as they are asked to, and messages arrive in order.
- "Run now" of a backup job names the excluded paths that this run cannot leave out.
- Stopping `pveproxy`, `pvedaemon` or `pve-cluster` says that PocketPVE cannot start it again.

### Fixed

- A double tap on a confirm button, or in a guest's menu, did the action twice.
- Guests: saving CPU and memory, notes or tags no longer undoes what someone else changed meanwhile.
  Mount points that backups leave out are marked.
- Guest list and search: "ct 112" and two words find something, actions name their host with several
  hosts, "Stopped" leaves out templates, and warnings have a sign besides the colour.
- Settings: a typed time is saved as typed, and quick taps on summary channels are all kept. Alerts
  no longer say "All clear" before the first check.
- Sign-in: the password is not offered where `AUTH_REQUIRE_2FA` refuses it, a screen without any way
  in names the address to open, and more OpenID Connect providers work.
- Backups: "Test this backup" works on the storage screens, deleted backups leave the screen, and a
  job with no compression set no longer shows ZSTD. One node's good run no longer hides another
  node's failures.
- Tasks: the first line of a new task's log is not lost, and copying a log that is only partly loaded
  says so.
- Cluster: working nodes no longer show a high availability warning, and what cannot be read is an
  error with Retry instead of "0 of 0 online".
- Node: a degraded ZFS pool, nearly full thin pool metadata and defects of SAS disks are marked, and
  a change below the management interface is warned about.
- Alerts: disks without a serial number no longer repeat "SMART errors rising", late failures in a
  cluster still alert, and the temporary guest of a backup test does not.
- Consoles: a new shell after a drop starts on a clean screen, a host that vanishes is noticed, a
  pasted line starting with `~.` no longer hangs up, and Ctrl, Alt and AltGr work on the graphical
  console.
- An update cut off by a lost connection, or a proxy's error page, no longer breaks the installed app.
- The page behind an open sheet or menu no longer scrolls, a message stays while you reach for its
  button, and screen readers hear badges, countdowns and finished tasks once.
- Installers: an uninstall never deletes a folder, user or role that is not PocketPVE's, a Docker
  upgrade keeps a custom `--image`, and a password you gave is not replaced by a new one.

## [0.2.1] - 2026-12-31

A small release: one fix for a page that could freeze, and newer dependencies.

### Fixed

- Typing a long image name with a wrong character no longer freezes the page (pulling a Docker
  image as a container template).
- Demo: the "Simulated data" strip stays at the top instead of moving with the page as you scroll.

### Changed

- Updated dependencies, among them the ones that send email (nodemailer 11) and serve AI agents
  (MCP SDK 1.32.3).

## [0.2.0] - 2026-12-30

Upgrade soon: this fixes many security problems, found in an audit of the whole app. It is also
much faster, has real desktop screens, and shows more about your storage, memory and traffic.

### Before you upgrade

- **First upgrade of a container made by the Proxmox host script**: it asks you to confirm that
  the container is PocketPVE's, or needs `--adopt` when it cannot ask. The script then records an
  install id in the container's notes and in its API token, and later upgrades do not ask.
- With OpenID Connect or `AUTH_REQUIRE_2FA=1`, this update signs every device out once and drops
  its push subscription: sign in and turn notifications on again.
- **Proxmox VE 8**: the default role no longer has `VM.Monitor`, which reaches files and commands
  on the host. Running `pve-setup.sh` again takes it away, and VM addresses from the guest agent
  are then not shown; `--vm-monitor` keeps it. Until then an existing token keeps the right.
- A passkey works only at the address it was added at. If you moved PocketPVE to another port of
  the same name, list that `host:port` in `APP_ALLOWED_HOSTS` with every other address you use, or
  add a new passkey there.

### Security

From an audit of the whole app with Cloudflare's `security-audit` skill, run twice.

- On Proxmox VE 8 with the default role, a signed-in session could run commands and read files as
  root inside a VM through its guest agent, without a guest login. Reading files worked for
  protected guests and in read-only mode too. PocketPVE now passes on only the agent's reports
  (such as a VM's addresses), and not the QEMU monitor.
- Signing out ends the session on the server: a copy of its cookie no longer works. Taking
  someone off the OpenID Connect rules (and restarting) now ends their sessions, the passkeys
  they added, their push subscriptions and the agent tokens they make from now on. Before, a
  session renewed itself for as long as it was used.
- Where the password alone does not sign in, it no longer adds or removes passkeys and codes
  alone either. A sign-in that the provider answers from its own open session no longer counts
  as a fresh check.
- Wrong authenticator codes are limited across all addresses, not only per address.
- App lock: tasks, logs and consoles left open in the background no longer keep it from locking,
  nor does another page on the same site, input that arrives after the timeout is dropped, and
  coming back to the app or reloading it does not start the time again. Locking and signing out
  also clear what the app still held in memory.
- `PROTECTED_VMIDS` now also covers pool changes, HA groups, bulk actions without a readable guest
  list, resizing or copying a protected guest's disk through another guest, switching on or
  rescheduling a stored backup job that would stop a protected guest or prune its backups, and
  changing or deleting an HA rule that holds one, and migrating a guest that an HA rule keeps
  together with one. A token limited to some guests cannot move others that way either.
- The network guard follows Open vSwitch ports and a host name in `PVE_URL`, and refuses to give
  another interface, or a virtual network (SDN), an address inside the management network.
- Agent tokens limited to some guests or hosts can no longer wake a whole host, reach another
  guest's attached disk, read other guests' task logs, or learn counts, ids and host names
  outside their limit, also from HA rules. A token revoked while its request is under way is refused.
- Approvals show paths as they read and values in full, spell out invisible characters, and
  ignore a tap on Approve right after the list moved.
- A guest can no longer stall the server or the app: with crafted backup log lines (which
  could also show another guest's backup as failed), endless or odd guest agent answers, or notes
  that are slow to show (those are now plain text). Text a guest reports as its IP address is
  checked before you can copy it, and a note cannot draw a window over the app.
- Another service on a port of PocketPVE's host name can no longer sign in with a passkey you use
  on its page.
- A recovery code that cannot be saved as used is not accepted, so it never works twice.
- Agent tokens limited to some guests do not reach the temporary copy a backup test makes.
- "Block this IP" no longer counts a rule that is off, narrower or below an accepting one as
  already blocking the address, and warns wherever the block would not apply.
- Nobody can push the history out of the activity log with refused requests, or forge lines in
  the server log. Every action records the client address, a started backup test names the device,
  and push devices are logged, and so is a right password that did not sign anyone in.
- An SSH key taken off the host stops working within 10 minutes, however busy the connection is.
- Webhooks and other notifications cannot be sent to cloud metadata addresses, and a mail server
  that never finishes cannot hold up the daily summary.
- Installers: an upgrade no longer sends the password to another program that took the port while
  the service was stopped, the build runs without the settings and `GITHUB_TOKEN` in its
  environment, root loads nothing from files the build could change, an uninstall needs the same
  proof as an upgrade, text from the container cannot control the host's terminal, the one-line
  install never runs a script from the current folder, and a setting with spaces in it is no
  longer dropped without a word. An upgrade says that it does not apply `--strict`.

### Added

- The licences of the libraries and fonts inside the app come with it, in Settings, under App.
- A running VM with the guest agent shows how full each of its filesystems is, on its Summary tab,
  fullest first (Proxmox VE 9: `VM.GuestAgent.Audit`, which the setup script grants; Proxmox VE 8:
  `VM.Monitor`, its `--vm-monitor` option).
- How much data moved in the chosen period: under the Network chart of a guest and of the node,
  and under a guest's Disk IO chart.
- Is there room for another guest? The Node screen shows the memory and vCPUs given to running
  guests against what the node has, and what every guest started would need.
- A thin storage's page (LVM-thin, Ceph RBD, Btrfs) shows the total size of its guest disks
  against its capacity. The API token needs `VM.Config.Disk` to see them, which the default token
  does not have.
- "16 guests are not in any backup job" can be dismissed, on the node's overview and the Backups
  screen: pick the guests that need no backup, and warnings and backup age alerts about them stop
  on every device. New guests still get them. To undo it, open the guest on the Backups screen.
- Settings > Security: **Sign out other devices**, for a lost phone or a removed passkey. It also
  takes them off push notifications, and passkeys of OpenID Connect users then need one sign-in
  through the provider.
- Settings > Notifications lists the devices that get push notifications, and removes them.

### Changed

- With a mouse, scrollbars are slim and take the app's colours, without arrows or a track.
- On a desktop, Approvals in the sidebar stands above Settings, so that a waiting request no
  longer pushes the favourites and the guest list down.
- On a desktop with a mouse the app no longer looks like a wide phone: controls and rows are smaller,
  action menus open at the button or the right click instead of in the middle of the screen,
  detail screens show where they belong (Guests / jellyfin) instead of a back arrow, and j/k move
  through table rows. The node's services are a sortable table. Phones and tablets are unchanged.
- On a desktop every row of the guest list is one line high: addresses among the tags have their own
  column (the local one first), tags that do not fit are counted, as in +2, and hovering a cell
  that is cut off shows all of it, in every table. The sidebar's guest list stays quick with
  hundreds of guests.
- Backup coverage opens faster when it was not read in the last minute: the host is asked for up to
  3 things at once (2 per node) instead of one after another.
- Home keeps updating, and a Start tap goes through at once, while silent guest agents or a storage
  that is not answering hold up other reads of the same host. Both used to wait until one of those
  gave up, often 3 seconds or more. Such reads now run two at a time, guest agents one by one, so many at
  once take longer: the first address search after a start, past several silent agents, for one.
- Fresh data about 2 seconds after coming back to the app, instead of 20, when its connections
  died unnoticed (the phone slept, or went from Wi-Fi to mobile data). Only reads that never
  reached the server are sent again, so a slow Proxmox host gets no extra work. Behind a reverse
  proxy with HTTP/2 it still takes 10 seconds or more, until the browser notices.
- A long guest list opens sooner, and so does the full list after a search: the first screen of
  guests is drawn at once and the rest right after it.
- On a desktop the sidebar lists every guest of the host, with its menu on a right click, and `g` then
  a letter goes to a screen (`g g` guests, `g s` storage; `?` lists them all).
- On a desktop, Home puts the host's four numbers in one row over two columns, and "Needs attention"
  and search matches on other hosts are tables.
- The quick switcher (Ctrl+K) keeps up with typing on hosts with hundreds of guests or more: each
  key and arrow takes a small part of the time it did.
- Searching for an IP address answers at once with the addresses read in the last hour, instead of
  waiting up to 4 seconds for silent guest agents, and goes on filling in the rest while it is open.
  "No match" appears only once every guest has answered, or after a minute.
- On a desktop, a guest's page has Console and the power buttons in its header on every tab, and a
  switcher next to the name (`[` and `]` step through the guests). Its snapshots, backups and tasks
  are sortable tables, and its hardware is listed as compact rows.
- A host with SSH but without `lm-sensors` sees about one login every ten minutes from PocketPVE
  instead of one almost every minute.
- Agents: `task_log` gives the end of a long task log instead of its start, with the errors and
  warnings before it, so an agent sees why a backup of many guests failed.
- A service's log on the node's Logs tab reads its end at once, so Proxmox searches the journal
  twice at most, and one of more than 40,000 lines no longer opens on old lines. The log of a
  running task opens in fewer reads.
- On a desktop, the node screens and the guest firewall show tables for firewall rules, disks, updates,
  network interfaces and the cluster, with details in a side drawer. The node shell, Reboot and Shut
  down are in the node's header on every tab.
- A reboot check that keeps failing is logged once, with the host, not every minute.
- Saving the temperature history writes far less to the disk: about 2 MB a day for one host instead
  of 130 MB. New samples go to `temps.log` in the data directory, and `temps.json` is rewritten about
  once a day. An older version ignores `temps.log`: after a downgrade, up to a day of samples is missing.
- The first visit after the server starts no longer keeps a small server busy for seconds: the
  build compresses the app's files, instead of the server on that visit. Building takes a few
  seconds longer.
- On a desktop, tasks, activity and alerts are tables, a task's log sits beside its facts, and Settings
  lists its sections at the side. The new container and new VM forms use two columns, with a summary,
  the host's headroom and Review always in view.
- New VM does not claim that there are no ISO images while it is still reading them
- A long firewall log opens at once, with two reads instead of one for every 500 lines, and one of
  more than 20,000 lines no longer opens on old lines.
- All hosts opens faster when guests are stopped: it no longer waits up to 3 seconds to learn which
  of them should start at boot. That is read in the background, and until it is known the page says
  so instead of "Nothing needs attention". Changing "Start at boot" in the app shows there at once.
- On a desktop, storages, their contents, ISO images, CT templates and everything on Backups (coverage,
  storages, jobs, runs) are tables that sort, with the common actions on each row and the rest on a
  right click.
- A failing SMART or backup read is retried every 5 minutes instead of every minute, and logged
  once until the error changes or it works again.
- Screens hardly move while they load: placeholders are as tall as what replaces them, and late
  answers no longer push down what you are reading. A stopped guest's Start button stays put, and
  the reason it stopped stands below it.
- Fewer reads of the Proxmox host: a guest's Config tab no longer polls node status while the edit
  sheet is closed, and node tabs without live numbers read it every 15 seconds instead of every 5.
- Home checks for cluster tasks every 15 seconds while nothing is running (every 5 seconds while a
  task runs, and right away when you start one in the app), cutting idle Proxmox reads.
- A task you follow for longer than a minute is read less often, at most 3 seconds apart instead of
  every second, so its end can show up to 3 seconds late.
- The app starts faster on a slow connection: the splash is part of the page, the first data is
  asked for while the scripts download, and those come in 5 files instead of 30.
- Approvals moved so that it pushes nothing when it appears: left of the search button on Home, and
  after Activity in the desktop sidebar. A guest's High availability card is below its live numbers.
- The server needs much less CPU for each request: answers under 1 KB are no longer compressed,
  and the temperature history is built once a minute instead of on every request.
- A shorter README and installation guide. The separate guide for installing with an AI agent is
  gone: the [website's guide](https://ibnuhx.com/pocketpve/install#agent) has a prompt that
  follows the normal one.
- Tasks, Storage and Templates ask Proxmox for the guest list less often: a lost connection or a
  renamed guest can take up to 15 seconds to show there, not 5.
- Agent tokens: a backup with `protected=1` always waits for approval, one with `stop` needs the
  `admin` scope, and a request with more than 200 parameters is refused. A write that a token is
  limited out of is answered the same whether or not the host exists.
- A webhook address and an ntfy topic can hold a secret, so Settings no longer shows the saved one.
- `pve-setup.sh` keeps a role made with `--strict` strict when it runs again; `--no-strict` widens
  it.
- With OpenID Connect, sessions and the passkeys added from them need a sign-in through the
  provider every 30 days, so that someone removed only there does not stay in.
- While any device has the app lock on, every OpenID Connect sign-in asks the provider for a
  fresh login.
- Agent tokens: HA changes, container migrations with a restart and migrations to another cluster
  now also wait for approval when stopping a guest does, and so does creating or editing a backup
  job unless the request says `mode=snapshot`. Disk changes, migrations to another cluster, backup
  retention, every other delete and, unless the request says `remove=0`, creating or editing a
  backup job also wait when deleting does. Migrating all guests off a node counts as host power.
- A guest's Backups tab lists storages by name, as the storage screens do, and refreshes them every
  15 seconds. With no earlier backup to go by, "Back up now" preselects the first by name.
- Back up now asks before it discards a changed mode, and no longer preselects an inactive storage.
- A guest's screens read like the others: "1m" for a month on Metrics, "1.5 GiB" of memory on
  Config, and the names of the Tasks page on Tasks.
- With `OIDC_ONLY`, removing a passkey uses the same sheet as other sign-in changes.
- The install guide's Docker steps download `docker-compose.yml` instead of having you copy it from
  the page, and the guide links to the configuration reference instead of keeping its own table.
- Demo: the activity log and the checks of alert settings work and read as on a real server. A demo
  opened before starts afresh once.
- The install commands download from `ibnuhx.com/pocketpve`, a copy of the scripts from the latest
  release. The app itself still comes from GitHub.

### Fixed

- On a desktop, screens reach the right edge of the window: an empty strip was kept there for the
  scrollbar, also when there was none.
- Tag text takes black where white was too faint to read on the tag's colour (and the other way
  round); the colour of the tag itself is the same as in Proxmox.
- With scrollbars that take room, as with a mouse on Windows or Linux, the sidebar, the Ctrl+K
  results and dialogs no longer get narrower or jump sideways when a scrollbar appears.
- Less moves while a screen loads: the cluster's facts, the template field of a new container, the
  HA row of a guest, and the notes of a VM whose filesystems arrive late.
- Peaks beside the Metrics charts are the true ones: they were taken from averaged points, so
  short bursts were missing (on a week, CPU could read 3% where it had reached 26%). Agents get
  the same from `guest_metrics` for a week.
- Every button, tab, switch and link now shows that a tap landed; many showed nothing on a phone.
- Easier to tap: a backup storage opens from its whole row, "Start after creating" from its whole
  card, and the host name under a page title, the address on a guest, the alert buttons, removing a
  tag and links inside text have larger touch areas.
- All hosts: pointing at a host fills its whole card, also when a card beside it is taller.
- Node charts say so when the temperature history cannot be read, with a Retry button, instead of
  showing a loading placeholder for ever, which also kept the phone busy.
- Backups: a guest on an offline node is no longer reported as having no backup, a pool that cannot
  be read no longer shows its guests as in no backup job, and a running job no longer shows the
  current guest as failed. Your changes show at once, and "Read again" says when it fails.
- Backup jobs: saving no longer does nothing because of a hidden retention field, and a job that
  never prunes says so everywhere.
- Alerts: a job that succeeds on one cluster node no longer clears the failed alert of another,
  "SMART errors rising" stays open for a day after the latest rise, and the reboot check sees
  backports kernels.
- Alerts: acknowledging or snoozing two in a row gives each its own message and Undo.
- Notifications: a group of resolves or reminders says "alert updates", a space before a trailing
  slash in the app address no longer removes the links, one bad stored setting no longer resets the
  others, and a removed channel no longer shows a late delivery result.
- Notification settings: turning quiet hours off is saved even while both times are equal, saving a
  port no longer leaves unsaved changes, and clearing the app address with Enter says the links are
  off.
- Storage: a storage no longer shows the backups or the "full in" forecast of another node's storage
  with the same name.
- Temperatures appear right after `lm-sensors` is installed.
- Network: the interface sheet keeps what you typed when the list refreshes, typing an IPv6 address
  or gateway no longer replaces the screen with an error, malformed IPv6 addresses are refused in
  the form, and those with a dotted IPv4 tail (`::ffff:192.0.2.1`) are accepted.
- Network: on Open vSwitch hosts every device under the management interface is shown as locked, New
  bridge shows every field Proxmox refused, and watching an apply continues after you switch host
  and back.
- Firewall: saving a macro rule no longer removes a port set outside PocketPVE, the rule form shows
  the ICMP type for `icmpv6` and says why Proxmox refused a rule, and the log no longer repeats or
  skips lines after a failed load.
- Consoles: another node's shell can switch to this node's shell, and VNC no longer shows Ctrl, Alt
  or Super as held after a reconnect.
- Terminal settings: the font hint goes away with the system font, and deleting the custom key being
  edited no longer throws away the typed text.
- New container and New VM no longer use a template or ISO that was deleted since you picked it.
  "New container from it" works without the template download privilege when the template is already
  there.
- Memory written as `current=4096` shows on the Config tab and in the restore summary.
- A filtered node log keeps its dates right, retrying a long service log no longer skips lines, and
  closing a disk's SMART details no longer flashes the loading state.
- Screens load when the browser's storage is full, when a page's address ends in a name with a dot
  (a storage `nas.local`), and when the browser remembers a host that was removed.
- A proxy's or sign-in portal's page is no longer taken for a successful action, and "Check for
  update" says when it could not check.
- Small wording and display fixes: a second right click on a row opens its menu again, Home names
  tasks as the Tasks page does, the Ctrl+K Shutdown confirmation is no longer red, "Yesterday" is
  right around a clock change, forecast rates no longer read "1024 MiB", and a host with one guest
  reads "1 guest".
- Activity log: a container backup is named as CT, a disk move says when it deletes the old copy,
  and no event is lost after a line cut short.
- Sign-in: a failed save while turning on two-factor codes no longer makes you scan the code again,
  and unlocking with a passkey records that it is now backed up.
- Container updates: an error while looking up the container is shown, instead of "not a running
  container".
- Agents: `list_backups` names the storages it could not read, `list_tasks` for a guest also finds
  its restore and backup tasks, and the example bot no longer crashes while waiting for an approval.
- `install.sh --uninstall` removes nothing when the service runs from another folder than `--dir`, a
  Docker uninstall deletes nothing when `docker compose down` fails, and `pve-install.sh
  --uninstall` no longer removes another user's token named only in hand-edited notes.
- Running `pve-setup.sh` again keeps privileges you added to the role. To reset a widened role, run
  it with `--remove` and then again.
- The installer adds port 8006 to an IPv6 address in brackets given without a port, and
  `pve-install.sh` says that `--gateway` without `--ip` is ignored.
- Website: the copy button shows when copying failed, and the Docker instructions say when
  `TRUSTED_PROXIES` is needed.
- Demo: the schedule check, IPv6 firewall rules, stopping a task, storage figures, the log of a
  backup of several guests, and Reset demo behave as they should.

## [0.1.1] - 2026-12-24

Security fixes from two reviews of 0.1.0. Upgrade if you rely on `PROTECTED_VMIDS`, use agent
tokens or the app lock, or gave PocketPVE a root API token. Nothing to change in your settings.

### Security

- `PROTECTED_VMIDS` and the guest limits of agent tokens could be got around by whoever was
  signed in or held an `admin` token: Proxmox reads a parameter with a second `=` differently
  than PocketPVE's checks did, and takes `cdrom` for `ide2`. Either way a protected guest's
  disk could be attached to another VM. Requests are now written anew before they are sent on.
- App lock: an OpenID Connect sign-in started from a link on another site no longer gives a
  locked device a new, unlocked session from the provider's open one. The device's lock is now
  known there too, so the provider is asked for a fresh login and the lock stays on.
- Approvals show every parameter a request sends, not only names behind "Request details", and
  the oldest request first, so a new one cannot move the button under your thumb. A forced disk
  delete, a restore, removing old backups, a backup that may stop its guest and bulk actions
  wait for approval as what they are, not as a configuration change or a plain backup.
- Agent tokens limited to some guests no longer get alerts about failed tasks and missing
  backups of others, their network counters or the HA manager's state.
- Pasting into a terminal drops control characters: copied text could end the paste early and
  run a command without Enter.
- App lock: it holds when the server cannot be reached at that moment, and an answer that comes
  late can no longer turn it off.
- Signing out also stops push notifications on that device, and says so when the server could
  not be reached instead of only looking signed out.
- A damaged limit, expiry or revocation in `agents.json` stops the server instead of counting
  as none.
- Agent tokens with the `operate` scope can no longer prune old backups or kill a guest. A
  backup has to say `mode=snapshot` and `remove=0` (Proxmox prunes when `remove` is left out),
  and a shutdown with `forceStop`, or a shutdown or reboot with a `timeout` under 60 seconds,
  counts as a hard stop: `admin` scope and its approval. The MCP tools are unchanged.
- Agent tokens limited to some guests no longer see other guests in pools, HA resources and the
  list of guests without a backup, nor read the configuration inside another guest's backup.
- Notification channels: a stored token or password is forgotten when the channel is pointed at
  another server, so it cannot be read out that way.
- Reads that make a Proxmox node connect to an address from the request need the app's own
  header, so an image or link elsewhere on the same domain cannot trigger them.
- Guest and node notes no longer load anything from, or link into, PocketPVE itself: a note
  could make the reader's browser call the API.
- A container's crafted answer to an update check could hold the server up for a second or more.
- Installer: upgrading from the Proxmox host needs the API token made for that container, not
  only its tag, before it gets an SSH key onto the host or is sent `GITHUB_TOKEN`. Root no
  longer follows links in the service's data directory, passwords and keys can no longer
  run as shell code, and `GITHUB_TOKEN` no longer shows in the process list.
- The build's GitHub Actions are pinned to exact commits.

## [0.1.0] - 2026-12-24

The first release. PocketPVE is a phone-first web app for Proxmox VE: a small Node server
on your network holds the API token and serves an installable app.

### Hosts and Home

- A dashboard per host: CPU, memory, load, storage, temperatures, top consumers, recent
  tasks and what needs attention.
- Temperature history on the Metrics tab (CPU, drives, board and devices; hour to year,
  with peaks). Proxmox keeps none, so PocketPVE samples the sensors over SSH once a minute
  and keeps RRD-style rings in `DATA_DIR/temps.json`.
- Several Proxmox hosts from one install (`HOSTS_FILE`), each with its own token,
  certificate trust, SSH target, protected guests and Wake-on-LAN. Every host is one tap away:
  a strip on Home, the header of each section on phones, the sidebar on desktop. Opening a
  host from the all-hosts Home and going Back returns to it. That Home shows each host's CPU,
  memory, guests, and full and soon-full storage, then one list of what needs attention on any
  of them: alerts, a pending reboot, stopped guests set to start at boot. Single-host `.env` setups work unchanged.
- Switching hosts shows the other host at once: its last numbers are kept for ten minutes and
  the first visit is loaded ahead, then everything refreshes. No placeholders in between.
- The screens of the nav bar open filled in: they are read quietly once Home is done, and any
  other screen is read from the moment its link is pressed. What still has to load keeps its
  place, so the page does not jump under your thumb. Not done when the browser is asked to
  save data.
- The connection pill names who is not answering, the host or PocketPVE, and waits 2.5
  seconds, so it does not flash when a phone wakes up.
- A screen left open uses little CPU and battery: it redraws only what changed, and usage bars
  move without an animation. The guest list stays smooth with hundreds of guests.
- Favourite guests, starred per device.
- A host that is switched off does not hold up the app: the hosts are asked as soon as the
  server starts, and one that did not answer is tried again in the background.
- Every screen of a host that does not answer says so within seconds, with Wake, Retry and the
  other hosts. What was already loaded stays on screen, marked as old. Requests to it fail
  together instead of queueing.
- Opened without a connection, the app says so and carries on by itself once there is one.
- Wake-on-LAN for a powered-off host, sent locally or through an SSH relay on the host's
  LAN, offered on Home, in the host switcher and in Settings.

### Guests

- Guest list with filters, sorting and search by name, VMID, tag or IP address, also of guests
  on your other hosts. Opening one of those switches host, and Back switches back.
- A stopped guest starts from its row in the list, and a guest's main address is at the top
  of its page: tap to copy.
- Start, shut down, reboot and stop, with a confirmation that names the guest and node for
  anything that can lose data, and a task pill that follows each action. The lists show the new
  state as soon as the task ends. An action Proxmox received but did not answer is not called
  failed: the app says it may still run and links to Tasks.
- A stopped guest says why on its Summary, with a link to the task. A guest on an offline
  cluster node says so and offers no power controls.
- Guest detail: summary with addresses, graphs, configuration, snapshots, backups,
  firewall and tasks; notes rendered as Markdown.
- New container and New VM wizards, cloning, and deleting guests. The wizards keep what you
  set while you fetch a template or an ISO image, and sizes and counts can be typed.
- Editing start at boot, tags, notes, CPU, memory and disk size.
- Moving a disk or container volume to another storage, with progress for VM disks, and
  deleting unused disks.
- Editing the startup order and the up and down delays.
- Editing network interfaces: bridge, VLAN tag, firewall, container and cloud-init
  addresses, VM model and link state; adding and removing interfaces, with old and new
  values shown before saving.
- Snapshots (take, roll back, delete), backups (run now, delete), and restoring a backup
  over its guest or as a new guest with its own VMID, storage, name and fresh MAC
  addresses.
- A Backups screen: per guest the last backup, its age, size and place, how many separate
  disks hold a copy, which job covers it and what it leaves out; guests with no recent
  backup or no job; backups of deleted guests (delete behind a typed confirm, protected
  ones never); backup storages with the disk under them and its SMART trouble; recent runs
  with each failed guest. Backup jobs can be created, edited, enabled or disabled, run now
  and deleted, with schedule presets, the next runs in words and retention. Jobs that
  include a protected guest must use snapshot mode and keep its backups.
- "Test this backup": the server restores it to a temporary guest without network, starts
  it, checks that it stays up (and that the guest agent answers, when the VM has one), then
  stops and deletes it. The result shows on the backup and on the guest's row in Backups.
- Backup alerts: a guest not backed up in N days (default 2), only backups on a failing
  disk, and a failed job's run count in a row.
- Guest firewall editing: rules (add, edit, move, delete, with macros, aliases and IP
  sets), "Block IP", guest aliases and IP sets, and the firewall log for a guest or node
  with filters and a live tail. Node and datacenter rules are shown read-only.

### Storage

- Storage list and content browser.
- Storage fill forecasts from Proxmox's storage history: "full in ~N days" on rows and
  Home, a projection on the charts, and an alert rule.
- Downloads onto a storage: ISO images, container templates and import files from a URL
  (name and size checked first, optional checksum), the node's template catalogue, and
  Docker/OCI images pulled as container templates (PVE 9), with download progress in the
  task pill.

### Node and clusters

- Node screen: overview, graphs, services, disks with SMART and ZFS pools, network,
  pending updates with changelogs, the system journal, and host reboot and shutdown.
- An upgrade terminal (`apt-get dist-upgrade` over SSH) and a reboot-required check after
  kernel or library updates.
- Updates inside containers over SSH: pending and security updates per running Debian or
  Ubuntu container, "Check for updates", and `apt-get dist-upgrade` in a terminal with a
  snapshot first. Protected containers are only read.
- Network changes: stage safe interface edits and new bridges, apply or revert pending
  changes; the server refuses changes that would cut a host off its management address.
- Clusters: a node picker, node names on guests, a Cluster tab with quorum, HA and Ceph
  (read-only), and migrating guests (live for VMs, restart migration for containers).
- Host temperatures over SSH, with an offer to install lm-sensors when it is missing.

### Consoles

- Terminals (xterm.js) for containers, serial VMs and the host, with an on-screen key bar,
  and a graphical console (noVNC) for VMs. A real host shell over SSH with `SSH_TARGET`.
- Terminal settings applied live: colour schemes, bundled JetBrains Mono and Fira Code,
  size (also by pinch), line height, letter spacing, cursor, scrollback, bell, copy on
  select, Alt as Meta and keep-awake; a customisable key bar with F1 to F12, custom keys
  and saved snippets.
- Key bar layouts (classic, laptop inverted T, compact, split, swipe pad) and a sticky Shift.
- A quick terminal on a phone's link: typing shows before the host echoes it, Ctrl+C stops a
  flood of output at once instead of after everything already underway, the GPU draws the text,
  and the connection opens while the terminal's code is still loading. Both the instant typing
  and the GPU can be turned off.
- Touch in the terminal: scrolling by the pixel with a flick, also in less, vim, htop and tmux;
  hold to select a word, drag to select more, and a Copy button; a button back to the latest
  output. A terminal that lost its connection reconnects as soon as you return to the app.

### Alerts, tasks and activity

- Alerts checked on the server every minute for every host: a guest that stopped on its
  own, failed tasks and backups, full storage, storage forecasts, SMART trouble,
  temperatures, a pending reboot and Proxmox going unreachable. Push notifications with the
  app closed, and acknowledge, snooze, dismiss and mute per subject.
- Notification channels sent by the server: ntfy, Telegram, Gotify, email (SMTP) and a
  signed webhook, several at once, each with its own minimum severity, "send resolves", a
  test button and a last-result line; retries with backoff, and a failing channel never
  holds up another. Tokens and passwords stay on the server (`DATA_DIR/channels.json`,
  mode 600); addresses must be `https` (or `http` to an allowed private address), loopback
  and link-local are refused after DNS, and redirects are not followed. An optional daily
  summary per host.
- Quiet hours: only critical notifications go out, on push and every channel; the rest are
  summed up in one message when quiet hours end.
- Outage ping: an outside monitor's URL is requested after each alert check, so you hear
  when PocketPVE or its host stops.
- Tasks with their live log.
- An activity log of everything done through PocketPVE (power actions, changes, consoles,
  sign-ins, security and alert changes, Wake-on-LAN) in `DATA_DIR/activity.jsonl`, with
  filters, search and an export; never request bodies or secrets. `ACTIVITY_LOG=0` turns it
  off.

### Sign-in and security

- The server holds the API token and proxies a guarded subset of the Proxmox API: a
  password with a rate limit, signed `HttpOnly` session cookies, CSRF and origin checks, a
  strict Content-Security-Policy, `APP_ALLOWED_HOSTS`, `TRUSTED_PROXIES`,
  `PROTECTED_VMIDS`, `READ_ONLY`, refusal of Proxmox permission changes unless
  `ALLOW_ACCESS_WRITES`, and TLS pinning by fingerprint or CA. A Permissions-Policy on
  every response and HSTS over HTTPS; Proxmox parameters sent twice (or with NUL bytes) are
  refused; protected guests are also kept out of HA rules, replication and pruning backups;
  read-only mode also refuses reads that make the node connect out.
- Passkeys, authenticator codes (TOTP) with recovery codes, and `AUTH_REQUIRE_2FA`.
- OpenID Connect sign-in with subject, e-mail or group allow-lists, and `OIDC_ONLY`.
- A server-enforced app lock after 1 to 60 minutes in the background or idle.

### AI agents and bots

- Agent tokens (Settings > Agents) let an LLM agent or a bot use your hosts without a
  Proxmox credential. Each token has a scope (`read`, `operate` or `admin`) and optional
  limits: an expiry, a list of hosts, a list of guests by VMID or tag, and a rate limit
  (default 60 requests a minute). The token is shown once; only a keyed hash is kept, in
  `DATA_DIR/agents.json` (mode 600).
- An MCP server at `POST /api/mcp` (Streamable HTTP, stateless) for Claude Code, Claude
  Desktop and other MCP clients, with tools for hosts, guests, metrics, tasks, alerts,
  power actions, snapshots, backups, storage and nodes. The same token works on the REST
  API with `Authorization: Bearer`, on an allowlist of routes.
- Approvals: risky actions (stop, shutdown, reboot, delete, restore, rollback, network,
  firewall and host power by default, set per token) wait for you. Your phone and every
  notification channel get the request; approving runs it once, exactly as it was sent,
  through every guard again. Requests expire after 15 minutes by default and a server
  restart drops them.
- Tokens pass the same guards as the app (`READ_ONLY`, `PROTECTED_VMIDS`, the
  management-interface guard, no `access/*` writes) and can never open a console or shell,
  run a command, or reach sign-in, security settings or other tokens, at any scope.
- Creating a token, or widening one, needs a passkey or the password verified in the last
  5 minutes, and sends a notification. Everything an agent does, and every approval,
  denial and token change, is in the activity log under the token's name.

### The app

- Quiet screens: each fact appears once, and a badge marks only what is out of the ordinary.
- Installs to the home screen on iOS and Android; light and dark, nine colour themes,
  accent colours and a text size.
- Pull to refresh.
- Colour marks what needs action and nothing else; every state also has a word or a shape.
  Text on tinted backgrounds meets WCAG AA in every theme's own colours, and small controls
  take a 44 px tap.
- A desktop layout from 1200 px: a labelled sidebar with the host menu, a sortable guest
  table, two-column detail screens, dialogs instead of sheets, "/" to search, and a console
  that uses the whole window. Phones and tablets keep their layout.
- A quick switcher on Ctrl+K (Cmd+K on a Mac) for guests, storages, pages and hosts.
- Several guests at once in the desktop table: start, shut down, reboot, stop or back up,
  after a dialog that lists who is included and who is skipped and why.
- On touch screens labels are not selectable, so a tap or long-press on Android does not
  select a word and open Chrome's Touch to Search bar; addresses, ids, commands, errors,
  notes and logs still are.
- Fast start on a phone: the first screen's code is preloaded and everything else loads
  when needed; screens poll only for what they show. On the server, hosts are read in
  parallel through a shared cache, and static files are revalidated with ETags and served
  compressed.
- Opens on a bad link: when the server does not answer within 2.5 seconds the stored app is
  shown, and a clear "did not answer" screen with Retry follows. The first screen's data is
  asked for together with the session check, and the guest screens load ahead of the first
  tap (not with the browser's data saver on).

### Install

- `scripts/pve-setup.sh` creates a least-privilege, strict or root API token.
- `scripts/pve-install.sh`: one command in the Proxmox host shell creates a per-install
  API token, an unprivileged Debian 13 container and the install, optionally with root
  SSH for temperatures and the host shell; running it again upgrades, `--uninstall`
  removes it.
- `install.sh` for Debian and Ubuntu (a hardened systemd service or Docker Compose), a
  container image, `docker-compose.yml` and a systemd user unit.
- Guides: [installation](docs/install.md), [configuration](docs/configuration.md),
  [features](docs/features.md), [AI agents and bots](docs/agents.md) and the
  [app API](docs/app-api.md).
