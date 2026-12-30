<h1 align="center">
  <img src="web/public/icons/icon.svg" width="48" height="48" alt="" valign="middle">&nbsp;PocketPVE
</h1>

<p align="center">
  <strong>Your Proxmox VE hosts, run from your phone.</strong><br>
  A self-hosted, phone-first web app. No cloud, no account. MIT licensed.
</p>

<p align="center">
  <a href="https://ibnuhx.com/pocketpve"><strong>Website</strong></a> ·
  <a href="https://ibnuhx.com/pocketpve/demo"><strong>Try the demo</strong></a> ·
  <a href="https://ibnuhx.com/pocketpve#watch">Video</a> ·
  <a href="https://ibnuhx.com/pocketpve/install">Install guide</a> ·
  <a href="docs/features.md">Features</a> ·
  <a href="docs/security.md">Security model</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/readme/hero-light.webp">
    <img src="docs/assets/readme/hero-dark.webp" width="880" alt="Three phones running PocketPVE: a container's summary with power buttons and live usage, the all-hosts Home with two hosts running and one down, and the alerts list. Callouts read: storage 91% full, full in about 32 days; snapshots and backups; alerts pushed to your phone.">
  </picture>
</p>

Check every host, restart a guest, take a snapshot before you change something, answer an
alert or open a console with a proper key bar, from an app on your home screen.

A small Node server on your own network holds the Proxmox API token, so the browser never
sees it. Reach it over your LAN, Tailscale or WireGuard; it is not meant for the open
internet.

## See it in use

<p align="center">
  <a href="https://ibnuhx.com/pocketpve#watch"><img src="docs/assets/readme/video.webp" width="760" alt="Play the video on the website: PocketPVE on a phone shows three hosts, one of them down with a Wake host button."></a><br>
  <sub>One minute of PocketPVE, or a two-minute tour of every main screen, <a href="https://ibnuhx.com/pocketpve#watch">on the website</a>.</sub>
</p>

The [demo](https://ibnuhx.com/pocketpve/demo) runs in your browser with made-up data, nothing
to install.

<table>
  <tr>
    <td align="center" valign="top" width="25%"><a href="site/assets/screens/console-light.webp"><img src="site/assets/screens/console-light.webp#gh-light-mode-only" width="180" alt="Container terminal with the two-row on-screen key bar"></a><a href="site/assets/screens/console-dark.webp"><img src="site/assets/screens/console-dark.webp#gh-dark-mode-only" width="180" alt="Container terminal with the two-row on-screen key bar"></a><br><sub>Console with a key bar</sub></td>
    <td align="center" valign="top" width="25%"><a href="site/assets/screens/storage-forecast-light.webp"><img src="site/assets/screens/storage-forecast-light.webp#gh-light-mode-only" width="180" alt="Storage at 91% with a forecast: full in about 32 days, projected on the month chart"></a><a href="site/assets/screens/storage-forecast-dark.webp"><img src="site/assets/screens/storage-forecast-dark.webp#gh-dark-mode-only" width="180" alt="Storage at 91% with a forecast: full in about 32 days, projected on the month chart"></a><br><sub>Storage fill forecast</sub></td>
    <td align="center" valign="top" width="25%"><a href="site/assets/screens/backups-light.webp"><img src="site/assets/screens/backups-light.webp#gh-light-mode-only" width="180" alt="Backups screen: guests without a recent backup, guests in no job, single copies and backups of a deleted guest"></a><a href="site/assets/screens/backups-dark.webp"><img src="site/assets/screens/backups-dark.webp#gh-dark-mode-only" width="180" alt="Backups screen: guests without a recent backup, guests in no job, single copies and backups of a deleted guest"></a><br><sub>Backup coverage</sub></td>
    <td align="center" valign="top" width="25%"><a href="site/assets/screens/guest-firewall-light.webp"><img src="site/assets/screens/guest-firewall-light.webp#gh-light-mode-only" width="180" alt="Guest firewall with its policies and rules, Block IP and Add rule"></a><a href="site/assets/screens/guest-firewall-dark.webp"><img src="site/assets/screens/guest-firewall-dark.webp#gh-dark-mode-only" width="180" alt="Guest firewall with its policies and rules, Block IP and Add rule"></a><br><sub>Guest firewall</sub></td>
  </tr>
</table>

All 30 screens, in light and dark, are in [docs/screenshots.md](docs/screenshots.md).

## Why I built this

I run a few Proxmox hosts, and most of what I need to do on them is small: restart a
container, see why a backup failed, check whether a disk is filling up. The Proxmox web
interface is great on a desktop, but I'm usually on my phone when something breaks. I wanted
an app that does those jobs properly on a small screen and doesn't put my API token in a
browser.

Most of the code was written by AI coding agents, under my direction. I run it on my own
hosts. Read the [security model](docs/security.md) before you trust it with yours.

## Features

- **Hosts**: several Proxmox installs or clusters in one app, with Wake-on-LAN.
- **Guests**: search, power, live graphs, create, clone, edit and migrate.
- **Snapshots and backups**: roll back, restore, manage jobs, and see which guests have no
  recent backup.
- **Storage, node and firewall**: when a storage will be full, disks and SMART, updates, the
  journal, network changes and guest firewall rules.
- **Consoles**: terminals for containers, serial VMs and the host, and a graphical console
  for VMs.
- **Alerts**: by push, ntfy, Telegram, Gotify, email or a webhook.
- **Sign-in**: password, passkeys, authenticator codes or OpenID Connect, plus an app lock.
- **Bots and scripts**: limited tokens over REST or MCP, with your approval for risky actions
  ([docs/agents.md](docs/agents.md)).

The full list, with the Proxmox privileges each feature needs, is in
[docs/features.md](docs/features.md).

## Install

You need Proxmox VE 9. In the host's shell, as root:

```sh
bash -c "$(curl -fsSL https://ibnuhx.com/pocketpve/pve-install.sh)"
```

It shows its plan and waits for Enter. Then it creates a small unprivileged Debian container
with PocketPVE in it and a least-privilege API token, and prints the address and a generated
password. PocketPVE never runs on the host itself. Run the command again to upgrade;
`--uninstall` removes it.

To use Docker, an existing machine or a manual install instead, follow the
[install guide](https://ibnuhx.com/pocketpve/install). Every option is in
[docs/install.md](docs/install.md).

Your phone needs HTTPS to install the app, get push notifications and use passkeys. The
shortest way is [Tailscale](docs/install.md#step-3-https-and-your-phone) on the machine that runs PocketPVE:

```sh
tailscale serve --bg 8600
```

Open `https://<machine>.<tailnet>.ts.net/`, sign in, and choose "Add to Home Screen" (Safari)
or "Install app" (Chrome). Caddy, nginx and Nginx Proxy Manager work too.

## Security

PocketPVE can power off guests and, if you set `SSH_TARGET`, open a root shell on your
hypervisor. **Treat its sign-in like a root password** and keep it on a private network.

- The server checks each request before it reaches Proxmox, and pins the Proxmox certificate.
- `PROTECTED_VMIDS` and `READ_ONLY` are enforced on the server, whatever the app or a bot asks.
- The default token cannot touch host power, Proxmox users or guest hardware.
- The activity log records every action, sign-in and console.

More in [docs/security.md](docs/security.md). To report a vulnerability, see
[SECURITY.md](SECURITY.md).

## Limitations

- **Early software.** This is 0.2; expect rough edges.
- **Tested on Proxmox VE 9 only.** Version 8 may work. Large clusters have not been tried.
- **One user.** There are no accounts, roles or per-user permissions.
- **Not the whole Proxmox UI.** Users and permissions, storage, SDN, HA and Ceph
  configuration, the datacenter and node firewall and Proxmox Backup Server stay there.
- **Creating and changing guests needs more privileges** than the default token has
  ([which ones](docs/install.md#what-each-kind-of-token-can-do)).
- **SSH features cover one node per host**, the one in `SSH_TARGET`.

## Documentation

[Install guide](docs/install.md) ([troubleshooting](docs/install.md#troubleshooting)) ·
[Configuration](docs/configuration.md) ([several hosts](docs/configuration.md#several-proxmox-hosts)) ·
[Features](docs/features.md) · [Security model](docs/security.md) ·
[Bots and AI agents](docs/agents.md) · [Changelog](CHANGELOG.md) ·
[Contributing](CONTRIBUTING.md)

## License

[MIT](LICENSE). The bundled terminal fonts (JetBrains Mono, Fira Code) are under the
[SIL Open Font License](web/src/assets/fonts/NOTICE.md).

PocketPVE is an independent project, not affiliated with or endorsed by Proxmox Server
Solutions GmbH. Proxmox is their registered trademark.
