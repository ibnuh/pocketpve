<h1 align="center">
  <img src="web/public/icons/icon.svg" width="48" height="48" alt="" valign="middle">&nbsp;PocketPVE
</h1>

<p align="center">
  <strong>Your Proxmox VE hosts, run from your phone.</strong><br>
  A self-hosted, phone-first web app. No cloud, no account. MIT licensed.
</p>

<p align="center">
  <a href="docs/features.md">Features</a> ·
  <a href="docs/screenshots.md">Screenshots</a> ·
  <a href="docs/install.md">Install guide</a> ·
  <a href="docs/configuration.md">Configuration</a> ·
  <a href="docs/security.md">Security model</a> ·
  <a href="docs/agents.md">AI agents</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/readme/hero-light.webp">
    <img src="docs/assets/readme/hero-dark.webp" width="880" alt="Three phones running PocketPVE: a container's summary with power buttons and live usage, the all-hosts Home with two hosts running and one down, and the alerts list. Callouts read: storage 91% full, full in about 32 days; snapshots and backups; alerts pushed to your phone.">
  </picture>
</p>

PocketPVE lets you check every host at a glance, restart a guest, take a snapshot before you
change something, answer an alert, or open a console with a proper key bar, from an app on
your home screen that fits a thumb.

A small Node server runs next to Proxmox on your own network and holds the API token, so
the browser never sees a Proxmox credential. Reach it over Tailscale, WireGuard or your LAN;
it is not meant for the open internet. Built and tested against Proxmox VE 9.

## Screenshots

<table>
  <tr>
    <td align="center" valign="top" width="25%"><a href="site/assets/screens/console-light.webp"><img src="site/assets/screens/console-light.webp#gh-light-mode-only" width="180" alt="Container terminal with the two-row on-screen key bar"></a><a href="site/assets/screens/console-dark.webp"><img src="site/assets/screens/console-dark.webp#gh-dark-mode-only" width="180" alt="Container terminal with the two-row on-screen key bar"></a><br><sub>Console with a key bar</sub></td>
    <td align="center" valign="top" width="25%"><a href="site/assets/screens/storage-forecast-light.webp"><img src="site/assets/screens/storage-forecast-light.webp#gh-light-mode-only" width="180" alt="Storage at 91% with a forecast: full in about 32 days, projected on the month chart"></a><a href="site/assets/screens/storage-forecast-dark.webp"><img src="site/assets/screens/storage-forecast-dark.webp#gh-dark-mode-only" width="180" alt="Storage at 91% with a forecast: full in about 32 days, projected on the month chart"></a><br><sub>Storage fill forecast</sub></td>
    <td align="center" valign="top" width="25%"><a href="site/assets/screens/backups-light.webp"><img src="site/assets/screens/backups-light.webp#gh-light-mode-only" width="180" alt="Backups screen: guests without a recent backup, guests in no job, single copies and backups of a deleted guest"></a><a href="site/assets/screens/backups-dark.webp"><img src="site/assets/screens/backups-dark.webp#gh-dark-mode-only" width="180" alt="Backups screen: guests without a recent backup, guests in no job, single copies and backups of a deleted guest"></a><br><sub>Backup coverage</sub></td>
    <td align="center" valign="top" width="25%"><a href="site/assets/screens/guest-firewall-light.webp"><img src="site/assets/screens/guest-firewall-light.webp#gh-light-mode-only" width="180" alt="Guest firewall with its policies and rules, Block IP and Add rule"></a><a href="site/assets/screens/guest-firewall-dark.webp"><img src="site/assets/screens/guest-firewall-dark.webp#gh-dark-mode-only" width="180" alt="Guest firewall with its policies and rules, Block IP and Add rule"></a><br><sub>Guest firewall</sub></td>
  </tr>
</table>

Click a thumbnail to open it full size. All 30 screens, in light and dark, are in
[docs/screenshots.md](docs/screenshots.md). The screenshots use invented demo data.

## Features

- **Hosts**: several Proxmox installs in one app, an all-hosts Home, Wake-on-LAN, and
  clusters with HA, Ceph status and migration.
- **Guests**: search, power actions with a confirmation, live graphs, notes, new container
  and VM wizards, cloning and editing.
- **Snapshots and backups**: take and roll back snapshots, see which guests lack a recent
  backup, manage backup jobs and restore.
- **Firewall, storage and node**: guest firewall rules, storage fill forecasts, downloads,
  services, disks and SMART, the journal, updates and network changes.
- **Consoles**: terminals for containers, serial VMs and the host with an on-screen key bar,
  and a graphical console for VMs.
- **Alerts**: pushed to your phone or sent to ntfy, Telegram, Gotify, email or a webhook,
  with snooze, acknowledge and mute.
- **Security**: passkeys, authenticator codes, OpenID Connect, an app lock, protected
  guests, a read-only mode and an activity log.
- **AI agents**: scoped tokens for Claude Code, Claude Desktop or a bot over MCP or REST,
  with your approval for risky actions and no shell tool ([docs/agents.md](docs/agents.md)).
- **The app**: installs on iOS and Android, light and dark with nine colour themes.

The full list, with the Proxmox privileges each feature needs, is in
[docs/features.md](docs/features.md).

## Quick start

You need a Proxmox VE 9 host. PocketPVE itself runs somewhere else on the same network: a
small Debian or Ubuntu LXC container or VM, or any Docker host. **Do not install it on the
Proxmox host itself.** [docs/install.md](docs/install.md) explains every step and option;
an AI agent with shell access can follow [docs/install-with-agent.md](docs/install-with-agent.md)
for you.

<!-- TODO(release-prep: public-urls): the raw.githubusercontent.com and ghcr.io URLs work only once the repository and image are public. -->

### Easiest: one command on the Proxmox host

In the Proxmox host shell, as root:

```sh
bash -c "$(curl -fsSL https://raw.githubusercontent.com/ibnuh/pocketpve/main/scripts/pve-install.sh)"
```

It shows what it will do and waits for Enter: a new unprivileged Debian 13 container (1 core,
1 GiB memory, 6 GiB disk, DHCP on `vmbr0`) and a least-privilege API token. Then it creates
both, installs PocketPVE in the container and prints its address and a generated password.
Running it again upgrades. `--root`, `--ssh`, `--ctid`, `--yes` and the other flags are in
[the install guide](docs/install.md#one-command-on-the-proxmox-host). Then add HTTPS (step 3
below).

### Or step by step

**1. Create an API token** on the Proxmox host, as root:

```sh
curl -fsSL https://raw.githubusercontent.com/ibnuh/pocketpve/main/scripts/pve-setup.sh | bash
```

It creates the least-privilege user `pocketpve@pve` and prints `PVE_URL`, `PVE_TOKEN_ID`,
`PVE_TOKEN_SECRET` and `PVE_FINGERPRINT`. **Proxmox shows the secret only once, so copy the
block.** The default token covers monitoring, power, snapshots, backups and consoles; creating
or reconfiguring guests, firewall edits, downloads, migration and host power need more
privileges or a root token (`-s -- --root`). See
[what each token can do](docs/install.md#what-each-kind-of-token-can-do).

**2. Run PocketPVE**, one of:

- **Docker Compose**, next to this repository's [docker-compose.yml](docker-compose.yml)
  and [.env.example](.env.example):

  ```sh
  cp .env.example .env && chmod 600 .env
  # fill in the lines from step 1, APP_PASSWORD and SESSION_SECRET (openssl rand -hex 32)
  mkdir -p data && sudo chown 1000:1000 data
  docker compose up -d
  ```

  Port 8600 is published on `127.0.0.1` only (`POCKETPVE_BIND=0.0.0.0` in `.env` opens it to
  your network). Until a release is tagged, use the `ghcr.io/ibnuh/pocketpve:edge` image or
  build one from a checkout ([Option A](docs/install.md#option-a-docker-compose)).
- **The install script**, as root on a fresh Debian 12/13 or Ubuntu 22.04+ container or VM:

  ```sh
  curl -fsSL https://raw.githubusercontent.com/ibnuh/pocketpve/main/install.sh | bash
  ```

  It asks for the values from step 1 and starts a hardened systemd service on
  `0.0.0.0:8600`; running it again upgrades. Add `-s -- --listen 127.0.0.1` when HTTPS comes
  from `tailscale serve` or a proxy on the same machine, or `-s -- --help` for every flag
  ([Option B](docs/install.md#option-b-install-script)).
- **By hand** with Node.js 24+ and pnpm, as a systemd service
  ([Option C](docs/install.md#option-c-by-hand)).

**3. Add HTTPS and install it on your phone.** A phone installs the app, receives push and
uses passkeys only over HTTPS. The shortest way is Tailscale on the PocketPVE machine:

```sh
tailscale serve --bg 8600
```

Open `https://<machine>.<tailnet>.ts.net/`, sign in, and choose "Add to Home Screen"
(Safari) or "Install app" (Chrome). Caddy, nginx and Nginx Proxy Manager work too; see
[HTTPS and your phone](docs/install.md#step-3-https-and-your-phone).

## Security model

PocketPVE can power off guests and, with `SSH_TARGET`, open a root shell on your
hypervisor. **Treat its sign-in like a root password.**

- **Private network only.** Reach it over a VPN or your LAN, never through a port forward.
- **The token stays on the server.** The browser talks only to PocketPVE, which checks each
  request before forwarding it to Proxmox, and pins the Proxmox certificate.
- **Server-side guard rails.** `PROTECTED_VMIDS`, `READ_ONLY` and the guard against cutting
  a host off its management address hold whatever the app or an agent token asks.
- **Least privilege.** The default token cannot touch host power, users or guest hardware.
  `SSH_TARGET` gives anyone with the sign-in a shell as that user, whatever the token allows.
- **Accountability.** The activity log records every action, sign-in and console, never
  request bodies or secrets.

The full model, covering sign-in, request checks, agent tokens and outbound connections, is
in [docs/security.md](docs/security.md). To report a vulnerability, see
[SECURITY.md](SECURITY.md).

## Limitations

- **Tested on Proxmox VE 9.** PVE 8 may work but is not verified, and clusters have not been
  tried at large production scale.
- **One login.** A single shared password (plus passkeys, TOTP or OIDC for the same
  person); no accounts, roles or per-user permissions.
- **Not the whole Proxmox UI.** No user and permission management, datacenter or node
  firewall, storage, SDN, HA or Ceph configuration, or Proxmox Backup Server management.
- **The default token is read-mostly.** Many write features need more privileges
  ([docs/features.md](docs/features.md)).
- **SSH features cover one node per host**, the one `SSH_TARGET` points at.
- **HTTPS is required** to install the app, receive push and use passkeys. On iOS, push only
  works in the app added to the Home Screen.
- **Early software.** Version 0.1.0; expect rough edges. See [CHANGELOG.md](CHANGELOG.md).

## Configuration and several hosts

Everything is an environment variable in `.env`. [.env.example](.env.example) is the
commented template, and [docs/configuration.md](docs/configuration.md) is the full reference,
starting with [the settings most people change](docs/configuration.md#settings-most-people-change).
The server refuses to start on an invalid configuration and lists every problem.

One PocketPVE can look after several separate Proxmox installs, listed in a JSON file named
by `HOSTS_FILE`. The app then opens on an all-hosts Home with a host switcher, and one
sign-in covers every host. A cluster counts as one host. See
[several Proxmox hosts](docs/configuration.md#several-proxmox-hosts).

## Documentation

| Guide | What it covers |
|---|---|
| [Install guide](docs/install.md) | Every install option, HTTPS, token privileges, SSH, Wake-on-LAN, alerts, sign-in, backups, upgrading, uninstalling |
| [Troubleshooting](docs/install.md#troubleshooting) | Invalid configuration, certificate and token errors, `403` or `421` behind a proxy, consoles that do not connect, `429` on sign-in |
| [Install with an AI agent](docs/install-with-agent.md) | The install guide as steps for an agent with shell access |
| [Configuration](docs/configuration.md) | Every environment variable and the `HOSTS_FILE` format |
| [Features](docs/features.md) | Everything the app does and the privileges each feature needs |
| [Screenshots](docs/screenshots.md) | Every screen, light and dark |
| [Security model](docs/security.md) | How PocketPVE protects the access it holds |
| [AI agents](docs/agents.md) | Scoped tokens, approvals and the MCP endpoint |
| [App API](docs/app-api.md) | The HTTP API between the app and the server |
| [Changelog](CHANGELOG.md) | What changed in each version |

## Development

See [CONTRIBUTING.md](CONTRIBUTING.md). In short: Node.js 26 (24 is the minimum), pnpm,
`pnpm install`, a `.env`, then `pnpm dev`. Before a pull request:
`pnpm typecheck && pnpm test && pnpm build`.

## License

[MIT](LICENSE). The optional terminal fonts (JetBrains Mono, Fira Code) are bundled under the
SIL Open Font License 1.1; see [web/src/assets/fonts/NOTICE.md](web/src/assets/fonts/NOTICE.md).
