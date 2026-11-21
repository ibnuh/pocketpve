# Screenshots

Every screen of the app, from invented demo data. The thumbnails follow your light or dark
setting; click one to open it full size, or pick the dark or light version under it. What
each screen does, and the Proxmox privileges it needs, is in [features.md](features.md).

The images are produced by `site/scripts/capture.mjs` (see
[CONTRIBUTING.md](../CONTRIBUTING.md#screenshots-and-mocked-data)).

- [Hosts and Home](#hosts-and-home) · [Guests](#guests) · [Snapshots and backups](#snapshots-and-backups) · [Firewall and storage](#firewall-and-storage) · [Node](#node) · [Consoles](#consoles) · [Alerts, tasks and activity](#alerts-tasks-and-activity) · [Settings](#settings)

## Hosts and Home

See [Hosts and Home](features.md#hosts-and-home).

<table>
<tr>
  <td align="center" valign="top" width="25%"><picture><source media="(prefers-color-scheme: light)" srcset="../site/assets/screens/home-hosts-light.webp"><img src="../site/assets/screens/home-hosts-dark.webp" width="180" alt="All-hosts Home: Home lab and Office running with CPU, memory and root usage, a storage at 91% that fills in about 32 days, a pending reboot on Office, and the Lab host down with a Wake host button."></picture><br><sub>All-hosts Home<br><a href="../site/assets/screens/home-hosts-dark.webp">dark</a> · <a href="../site/assets/screens/home-hosts-light.webp">light</a></sub></td>
  <td align="center" valign="top" width="25%"><picture><source media="(prefers-color-scheme: light)" srcset="../site/assets/screens/home-light.webp"><img src="../site/assets/screens/home-dark.webp" width="180" alt="Dashboard of one host: favourite guests, then CPU, memory, load and CPU temperature, and storage meters for the root filesystem and the backups share."></picture><br><sub>One host's dashboard<br><a href="../site/assets/screens/home-dark.webp">dark</a> · <a href="../site/assets/screens/home-light.webp">light</a></sub></td>
</tr>
</table>

## Guests

See [Guests](features.md#guests) and [creating and changing guests](features.md#creating-and-changing-guests).

<table>
<tr>
  <td align="center" valign="top" width="25%"><picture><source media="(prefers-color-scheme: light)" srcset="../site/assets/screens/guests-light.webp"><img src="../site/assets/screens/guests-dark.webp" width="180" alt="Guest list with a search field, status filters and one row per VM or container showing live CPU and memory bars."></picture><br><sub>Guest list<br><a href="../site/assets/screens/guests-dark.webp">dark</a> · <a href="../site/assets/screens/guests-light.webp">light</a></sub></td>
  <td align="center" valign="top" width="25%"><picture><source media="(prefers-color-scheme: light)" srcset="../site/assets/screens/guests-search-light.webp"><img src="../site/assets/screens/guests-search-dark.webp" width="180" alt="Guest list filtered by a search for part of an IP address, showing the matching containers with CPU and memory usage."></picture><br><sub>Search by IP<br><a href="../site/assets/screens/guests-search-dark.webp">dark</a> · <a href="../site/assets/screens/guests-search-light.webp">light</a></sub></td>
  <td align="center" valign="top" width="25%"><picture><source media="(prefers-color-scheme: light)" srcset="../site/assets/screens/guest-detail-light.webp"><img src="../site/assets/screens/guest-detail-dark.webp" width="180" alt="Summary of container 112: status running, its IP address and tag, Shutdown, Reboot, Stop and Console buttons, and live CPU, memory, root disk, swap, network and disk IO."></picture><br><sub>Guest summary<br><a href="../site/assets/screens/guest-detail-dark.webp">dark</a> · <a href="../site/assets/screens/guest-detail-light.webp">light</a></sub></td>
  <td align="center" valign="top" width="25%"><picture><source media="(prefers-color-scheme: light)" srcset="../site/assets/screens/guest-metrics-light.webp"><img src="../site/assets/screens/guest-metrics-dark.webp" width="180" alt="Metrics tab for a container with a timeframe switch and line charts for CPU and memory over the last hour."></picture><br><sub>Metrics<br><a href="../site/assets/screens/guest-metrics-dark.webp">dark</a> · <a href="../site/assets/screens/guest-metrics-light.webp">light</a></sub></td>
</tr>
<tr>
  <td align="center" valign="top" width="25%"><picture><source media="(prefers-color-scheme: light)" srcset="../site/assets/screens/guest-config-light.webp"><img src="../site/assets/screens/guest-config-dark.webp" width="180" alt="Config tab of a container: start at boot, tags, notes, cores, memory, swap and disks, each with an Edit link."></picture><br><sub>Config<br><a href="../site/assets/screens/guest-config-dark.webp">dark</a> · <a href="../site/assets/screens/guest-config-light.webp">light</a></sub></td>
  <td align="center" valign="top" width="25%"><picture><source media="(prefers-color-scheme: light)" srcset="../site/assets/screens/guest-confirm-light.webp"><img src="../site/assets/screens/guest-confirm-dark.webp" width="180" alt="Confirmation sheet asking whether to stop container 112, naming the guest and the node, with Cancel and a red Stop button."></picture><br><sub>Confirm before stopping<br><a href="../site/assets/screens/guest-confirm-dark.webp">dark</a> · <a href="../site/assets/screens/guest-confirm-light.webp">light</a></sub></td>
  <td align="center" valign="top" width="25%"><picture><source media="(prefers-color-scheme: light)" srcset="../site/assets/screens/guest-protected-light.webp"><img src="../site/assets/screens/guest-protected-dark.webp" width="180" alt="Action sheet for a protected VM: the power actions are disabled with a note that the guest is protected on the server, while details and console stay available."></picture><br><sub>A protected guest<br><a href="../site/assets/screens/guest-protected-dark.webp">dark</a> · <a href="../site/assets/screens/guest-protected-light.webp">light</a></sub></td>
  <td align="center" valign="top" width="25%"><picture><source media="(prefers-color-scheme: light)" srcset="../site/assets/screens/create-ct-light.webp"><img src="../site/assets/screens/create-ct-dark.webp" width="180" alt="New container form: a Debian 13 template, VMID 130, hostname web-02 and a root password."></picture><br><sub>New container<br><a href="../site/assets/screens/create-ct-dark.webp">dark</a> · <a href="../site/assets/screens/create-ct-light.webp">light</a></sub></td>
</tr>
</table>

## Snapshots and backups

See [Snapshots, backups and restore](features.md#snapshots-backups-and-restore).

<table>
<tr>
  <td align="center" valign="top" width="25%"><picture><source media="(prefers-color-scheme: light)" srcset="../site/assets/screens/guest-snapshots-light.webp"><img src="../site/assets/screens/guest-snapshots-dark.webp" width="180" alt="Snapshots tab for a container: a Take snapshot button and two named snapshots with dates and descriptions, followed by the current state."></picture><br><sub>Snapshots<br><a href="../site/assets/screens/guest-snapshots-dark.webp">dark</a> · <a href="../site/assets/screens/guest-snapshots-light.webp">light</a></sub></td>
  <td align="center" valign="top" width="25%"><picture><source media="(prefers-color-scheme: light)" srcset="../site/assets/screens/guest-backups-light.webp"><img src="../site/assets/screens/guest-backups-dark.webp" width="180" alt="Backups tab for a container: a Back up now button and daily backups with size, storage and age; one is marked protected."></picture><br><sub>A guest's backups<br><a href="../site/assets/screens/guest-backups-dark.webp">dark</a> · <a href="../site/assets/screens/guest-backups-light.webp">light</a></sub></td>
  <td align="center" valign="top" width="25%"><picture><source media="(prefers-color-scheme: light)" srcset="../site/assets/screens/backups-light.webp"><img src="../site/assets/screens/backups-dark.webp" width="180" alt="Backups screen: needs attention lists 3 guests without a backup from the last 2 days, 2 guests in no backup job, 15 guests with backups in one place only and the backups of a deleted guest."></picture><br><sub>Backup coverage<br><a href="../site/assets/screens/backups-dark.webp">dark</a> · <a href="../site/assets/screens/backups-light.webp">light</a></sub></td>
</tr>
</table>

## Firewall and storage

See [Firewall](features.md#firewall) and [storage](features.md#storage).

<table>
<tr>
  <td align="center" valign="top" width="25%"><picture><source media="(prefers-color-scheme: light)" srcset="../site/assets/screens/guest-firewall-light.webp"><img src="../site/assets/screens/guest-firewall-dark.webp" width="180" alt="Firewall tab for container 112: firewall enabled with a DROP input policy, six rules with comments, and Block IP and Add rule buttons."></picture><br><sub>Guest firewall<br><a href="../site/assets/screens/guest-firewall-dark.webp">dark</a> · <a href="../site/assets/screens/guest-firewall-light.webp">light</a></sub></td>
  <td align="center" valign="top" width="25%"><picture><source media="(prefers-color-scheme: light)" srcset="../site/assets/screens/storage-light.webp"><img src="../site/assets/screens/storage-dark.webp" width="180" alt="Storage list: a total usage bar, then three storages with their type, usage, free space and content types; one is flagged at 91% used."></picture><br><sub>Storage list<br><a href="../site/assets/screens/storage-dark.webp">dark</a> · <a href="../site/assets/screens/storage-light.webp">light</a></sub></td>
  <td align="center" valign="top" width="25%"><picture><source media="(prefers-color-scheme: light)" srcset="../site/assets/screens/storage-forecast-light.webp"><img src="../site/assets/screens/storage-forecast-dark.webp" width="180" alt="Storage local-zfs at 91% with a forecast card: full in about 32 days at 2.4 GiB a day, and a dashed projection on the month chart."></picture><br><sub>Fill forecast<br><a href="../site/assets/screens/storage-forecast-dark.webp">dark</a> · <a href="../site/assets/screens/storage-forecast-light.webp">light</a></sub></td>
  <td align="center" valign="top" width="25%"><picture><source media="(prefers-color-scheme: light)" srcset="../site/assets/screens/storage-detail-light.webp"><img src="../site/assets/screens/storage-detail-dark.webp" width="180" alt="Detail of a backup storage with a usage history chart and a searchable list of backups grouped by guest."></picture><br><sub>Backup storage<br><a href="../site/assets/screens/storage-detail-dark.webp">dark</a> · <a href="../site/assets/screens/storage-detail-light.webp">light</a></sub></td>
</tr>
</table>

## Node

See [Node](features.md#node).

<table>
<tr>
  <td align="center" valign="top" width="25%"><picture><source media="(prefers-color-scheme: light)" srcset="../site/assets/screens/node-light.webp"><img src="../site/assets/screens/node-dark.webp" width="180" alt="Node overview: a notice that two guests are not in any backup job, then live CPU, memory, swap, root filesystem and load average."></picture><br><sub>Node overview<br><a href="../site/assets/screens/node-dark.webp">dark</a> · <a href="../site/assets/screens/node-light.webp">light</a></sub></td>
  <td align="center" valign="top" width="25%"><picture><source media="(prefers-color-scheme: light)" srcset="../site/assets/screens/node-services-light.webp"><img src="../site/assets/screens/node-services-dark.webp" width="180" alt="Services tab listing system services such as pveproxy, pvedaemon and pvestatd, each marked running."></picture><br><sub>Services<br><a href="../site/assets/screens/node-services-dark.webp">dark</a> · <a href="../site/assets/screens/node-services-light.webp">light</a></sub></td>
  <td align="center" valign="top" width="25%"><picture><source media="(prefers-color-scheme: light)" srcset="../site/assets/screens/node-disks-light.webp"><img src="../site/assets/screens/node-disks-dark.webp" width="180" alt="Disks tab listing three SSDs with SMART status passed and remaining life, and a ZFS pool at 84% used."></picture><br><sub>Disks and SMART<br><a href="../site/assets/screens/node-disks-dark.webp">dark</a> · <a href="../site/assets/screens/node-disks-light.webp">light</a></sub></td>
  <td align="center" valign="top" width="25%"><picture><source media="(prefers-color-scheme: light)" srcset="../site/assets/screens/node-updates-light.webp"><img src="../site/assets/screens/node-updates-dark.webp" width="180" alt="Updates tab: four updates available, a Reboot required notice for a newer kernel, Reboot node, Refresh package lists and Upgrade buttons, then the pending packages with their old and new versions."></picture><br><sub>Updates<br><a href="../site/assets/screens/node-updates-dark.webp">dark</a> · <a href="../site/assets/screens/node-updates-light.webp">light</a></sub></td>
</tr>
<tr>
  <td align="center" valign="top" width="25%"><picture><source media="(prefers-color-scheme: light)" srcset="../site/assets/screens/node-logs-light.webp"><img src="../site/assets/screens/node-logs-dark.webp" width="180" alt="Logs tab showing the last lines of the system journal with a filter field and a unit selector."></picture><br><sub>Journal<br><a href="../site/assets/screens/node-logs-dark.webp">dark</a> · <a href="../site/assets/screens/node-logs-light.webp">light</a></sub></td>
</tr>
</table>

## Consoles

See [Consoles](features.md#consoles).

<table>
<tr>
  <td align="center" valign="top" width="25%"><picture><source media="(prefers-color-scheme: light)" srcset="../site/assets/screens/console-light.webp"><img src="../site/assets/screens/console-dark.webp" width="180" alt="Terminal session in container 112 named media, showing a few shell commands and their output. Below it, two rows of extra keys: Esc, Tab, Ctrl, Alt, the four arrows and a keyboard toggle, then Snippets, Paste, Ctrl-C, Ctrl-D, Ctrl-Z and Ctrl-L."></picture><br><sub>Terminal with the key bar<br><a href="../site/assets/screens/console-dark.webp">dark</a> · <a href="../site/assets/screens/console-light.webp">light</a></sub></td>
</tr>
</table>

## Alerts, tasks and activity

See [Alerts](features.md#alerts) and [tasks and activity](features.md#tasks-and-activity).

<table>
<tr>
  <td align="center" valign="top" width="25%"><picture><source media="(prefers-color-scheme: light)" srcset="../site/assets/screens/alerts-light.webp"><img src="../site/assets/screens/alerts-dark.webp" width="180" alt="Alerts: a host not answering, a storage 91% full, a pending reboot and a failed VM start, with one snoozed alert."></picture><br><sub>Alerts<br><a href="../site/assets/screens/alerts-dark.webp">dark</a> · <a href="../site/assets/screens/alerts-light.webp">light</a></sub></td>
  <td align="center" valign="top" width="25%"><picture><source media="(prefers-color-scheme: light)" srcset="../site/assets/screens/tasks-light.webp"><img src="../site/assets/screens/tasks-dark.webp" width="180" alt="Task list grouped into running, today and yesterday, each task with its result, guest, user and duration; one failed start shows its error text."></picture><br><sub>Tasks<br><a href="../site/assets/screens/tasks-dark.webp">dark</a> · <a href="../site/assets/screens/tasks-light.webp">light</a></sub></td>
  <td align="center" valign="top" width="25%"><picture><source media="(prefers-color-scheme: light)" srcset="../site/assets/screens/task-running-light.webp"><img src="../site/assets/screens/task-running-dark.webp" width="180" alt="Guest list with a progress pill above the tab bar showing a reboot task in progress."></picture><br><sub>A task in progress<br><a href="../site/assets/screens/task-running-dark.webp">dark</a> · <a href="../site/assets/screens/task-running-light.webp">light</a></sub></td>
  <td align="center" valign="top" width="25%"><picture><source media="(prefers-color-scheme: light)" srcset="../site/assets/screens/task-log-light.webp"><img src="../site/assets/screens/task-log-dark.webp" width="180" alt="Detail of a running backup task with its status, guest, user and start time, a Stop task button and the live log output underneath."></picture><br><sub>Live task log<br><a href="../site/assets/screens/task-log-dark.webp">dark</a> · <a href="../site/assets/screens/task-log-light.webp">light</a></sub></td>
</tr>
<tr>
  <td align="center" valign="top" width="25%"><picture><source media="(prefers-color-scheme: light)" srcset="../site/assets/screens/activity-light.webp"><img src="../site/assets/screens/activity-dark.webp" width="180" alt="Activity log for today: a snapshot, a console, a reboot, a failed start, a memory change, a snoozed alert and a passkey sign-in, each with its result and device."></picture><br><sub>Activity log<br><a href="../site/assets/screens/activity-dark.webp">dark</a> · <a href="../site/assets/screens/activity-light.webp">light</a></sub></td>
</tr>
</table>

## Settings

See [Sign-in and security](features.md#sign-in-and-security) and [the app](features.md#the-app).

<table>
<tr>
  <td align="center" valign="top" width="25%"><picture><source media="(prefers-color-scheme: light)" srcset="../site/assets/screens/settings-light.webp"><img src="../site/assets/screens/settings-dark.webp" width="180" alt="Security settings: two passkeys, authenticator codes turned on, and the app lock."></picture><br><sub>Security settings<br><a href="../site/assets/screens/settings-dark.webp">dark</a> · <a href="../site/assets/screens/settings-light.webp">light</a></sub></td>
  <td align="center" valign="top" width="25%"><picture><source media="(prefers-color-scheme: light)" srcset="../site/assets/screens/themes-light.webp"><img src="../site/assets/screens/themes-dark.webp" width="180" alt="Appearance settings: system, dark or light mode and a grid of colour themes."></picture><br><sub>Appearance and themes<br><a href="../site/assets/screens/themes-dark.webp">dark</a> · <a href="../site/assets/screens/themes-light.webp">light</a></sub></td>
</tr>
</table>
