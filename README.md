# PocketPVE

A phone-first web app for Proxmox VE. Check every host at a glance, restart a guest, take a
snapshot before you change something, answer an alert, or open a console with a proper
key bar, from an app on your home screen that fits a thumb.

A small Node server runs next to Proxmox on your own network and holds the API token, so
the browser never sees a Proxmox credential. Reach it over Tailscale, WireGuard or your LAN;
it is not meant for the open internet. Built and tested against Proxmox VE 9. MIT licensed.

<p align="center">
  <img src="site/assets/screens/home-hosts-dark.webp" width="240" alt="All-hosts Home: cards for three Proxmox hosts with CPU, memory, alerts, a pending reboot and Wake host for one that is down">
  <img src="site/assets/screens/guest-detail-dark.webp" width="240" alt="Container detail with power actions and live usage">
  <img src="site/assets/screens/alerts-light.webp" width="240" alt="Alerts: open alerts per host, one snoozed and one acknowledged">
</p>
<p align="center">
  <img src="site/assets/screens/console-dark.webp" width="240" alt="Container terminal with the two-row on-screen key bar">
  <img src="site/assets/screens/storage-forecast-dark.webp" width="240" alt="Storage at 91% with a forecast: full in about 32 days, projected on the month chart">
  <img src="site/assets/screens/backups-dark.webp" width="240" alt="Backups screen: guests without a recent backup, guests in no job, single copies and backups of a deleted guest">
</p>
<p align="center">
  <img src="site/assets/screens/guest-firewall-dark.webp" width="240" alt="Guest firewall with its policies and rules, Block IP and Add rule">
  <img src="site/assets/screens/create-ct-dark.webp" width="240" alt="New container form with a template, VMID, hostname and password">
  <img src="site/assets/screens/themes-light.webp" width="240" alt="Settings, Appearance: light and dark mode and the colour themes">
</p>

The screenshots use invented demo data.

## Features

The full list, with the Proxmox privileges each feature needs, is in
[docs/features.md](docs/features.md).

- **Hosts**: several Proxmox installs from one PocketPVE, an all-hosts Home, a dashboard
  per host, favourite guests, Wake-on-LAN for a host that is off, and clusters with a node
  picker, HA and Ceph status and guest migration.
- **Guests**: a fast, searchable list; start, shut down, reboot and stop with a
  confirmation for anything destructive; live usage and graphs; Markdown notes; new
  container and VM wizards, cloning, and editing CPU, memory, disks, tags and start at boot.
- **Snapshots and backups**: take, roll back and delete snapshots; a Backups screen that
  shows which guests have a recent backup, where the copies are and what is at risk;
  create, edit and run backup jobs; restore a backup over its guest or as a new one.
- **Firewall**: edit a guest's rules, aliases and IP sets, block an address in one tap, and
  follow the firewall log live.
- **Storage**: usage and content, a fill forecast with "full in ~N days", and downloads of
  ISO images, container templates and OCI images straight onto a storage.
- **Node**: services, disks and SMART, the journal, pending updates with an upgrade
  terminal and a reboot-required check, network changes with apply and revert, and host
  power.
- **Consoles**: terminals for containers, serial VMs and the host, with an on-screen key
  bar, snippets and terminal themes and fonts; a graphical console for VMs.
- **Alerts**: a stopped guest, failed backups, full or filling storage, SMART, temperatures,
  a pending reboot, an unreachable host; pushed to your phone and sent to ntfy, Telegram,
  Gotify, email or a webhook, with an optional daily summary, and snooze, acknowledge and
  mute ([channels](docs/install.md#notification-channels)).
- **Security**: passkeys, authenticator codes, OpenID Connect, a server-enforced app lock,
  protected guests, a read-only mode and an activity log of everything done through it.
- **AI agents**: give Claude Code, Claude Desktop or a homelab bot its own scoped token
  (read, operate or admin, limited to some hosts and guests) instead of a Proxmox root
  token, over an MCP endpoint or the REST API. Risky actions wait for your approval on the
  phone, and there is no shell tool ([docs/agents.md](docs/agents.md)).
- **The app**: installs on iOS and Android, light and dark with nine colour themes,
  pull to refresh.

## Quick start

You need a Proxmox VE 9 host and somewhere else on the same network to run PocketPVE: a
small Debian or Ubuntu LXC container or VM, or any Docker host. Do not install it on the
Proxmox host itself. [docs/install.md](docs/install.md) explains every step and option;
an AI agent with shell access can follow [docs/install-with-agent.md](docs/install-with-agent.md)
for you.

<!-- TODO(release-prep: public-urls): the raw.githubusercontent.com and ghcr.io URLs work only once the repository and image are public. -->

**1. Create an API token** on the Proxmox host, as root:

```sh
curl -fsSL https://raw.githubusercontent.com/ibnuh/pocketpve/main/scripts/pve-setup.sh | bash
```

It creates the least-privilege user `pocketpve@pve` and token `pocketpve@pve!pocketpve`
and prints `PVE_URL`, `PVE_TOKEN_ID`, `PVE_TOKEN_SECRET` and `PVE_FINGERPRINT`. Proxmox
shows the secret only once, so copy the block. The default token covers monitoring, power,
snapshots, backups and consoles; creating or reconfiguring guests, firewall edits,
downloads, migration and host power need more privileges or a root token
(`-s -- --root`); see [what each token can do](docs/install.md#what-each-kind-of-token-can-do).

**2. Run PocketPVE**, one of:

- **Docker Compose**, in a directory with this repository's
  [docker-compose.yml](docker-compose.yml) and [.env.example](.env.example):

  ```sh
  cp .env.example .env && chmod 600 .env
  # fill in the lines from step 1, APP_PASSWORD and SESSION_SECRET (openssl rand -hex 32)
  mkdir -p data && sudo chown 1000:1000 data
  docker compose up -d
  ```

  It publishes port 8600 on `127.0.0.1` only (`POCKETPVE_BIND=0.0.0.0` in `.env` opens it to
  your network). The image is `ghcr.io/ibnuh/pocketpve`; until a release is tagged use
  `:edge`, or build it from a checkout with `docker build -t ghcr.io/ibnuh/pocketpve:latest .`.
- **The install script**, as root on a fresh Debian 12/13 or Ubuntu 22.04+ container or VM:

  ```sh
  curl -fsSL https://raw.githubusercontent.com/ibnuh/pocketpve/main/install.sh | bash
  ```

  It asks for the values from step 1, pins the Proxmox certificate, generates the password,
  installs a private Node.js and starts a hardened systemd service `pocketpve` on
  `0.0.0.0:8600`. Running it again upgrades. Add `-s -- --listen 127.0.0.1` when HTTPS
  comes from `tailscale serve` or a proxy on the same machine, `-s -- --docker` for
  Compose instead, `-s -- --help` for every flag.
- **systemd from a checkout** (Node.js 24+, pnpm): `pnpm install --frozen-lockfile &&
  pnpm build`, fill in `.env`, then use the system unit in
  [docs/install.md](docs/install.md#as-a-system-service) or the user unit
  [deploy/pocketpve.service](deploy/pocketpve.service).

**3. Add HTTPS and install it on your phone.** A phone installs the app, receives push and
uses passkeys only over HTTPS. The shortest way is Tailscale on the PocketPVE machine:

```sh
tailscale serve --bg 8600
```

Open `https://<machine>.<tailnet>.ts.net/`, sign in, and choose "Add to Home Screen"
(Safari) or "Install app" (Chrome). Caddy, nginx and Nginx Proxy Manager work too; see
[HTTPS and your phone](docs/install.md#step-3-https-and-your-phone).

## Configuration

Everything is an environment variable, read from `.env`; [.env.example](.env.example) is
the commented template and [docs/configuration.md](docs/configuration.md) the full
reference. The server refuses to start on an invalid configuration and lists every problem.
Beyond the four `PVE_*` lines, `APP_PASSWORD` and `SESSION_SECRET`, the settings you are
most likely to want:

| Variable | Why |
|---|---|
| `APP_ALLOWED_HOSTS` | The name you open PocketPVE under; anything else gets `421` |
| `PROTECTED_VMIDS` | Guests the server will never stop or change, starting with the one PocketPVE runs in |
| `TRUSTED_PROXIES` | Your reverse proxy's IP, when it runs on another machine |
| `SSH_TARGET` | `root@<host>` for a real host shell, temperatures, the upgrade terminal and the reboot check |
| `HOSTS_FILE` | Several Proxmox hosts (below) |
| `READ_ONLY` | No changes and no consoles at all |
| `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_ALLOWED_*` | Sign in through your identity provider |
| `DATA_DIR` | Where alerts, notification channels, passkeys and the activity log are kept (`./data`, `/data` in the image); [back it up](docs/install.md#backing-up-data_dir) |

## Several hosts

One PocketPVE can look after several separate Proxmox installs. List them in a JSON file
named by `HOSTS_FILE`, each with its own URL, token, certificate pin, SSH target, protected
guests and Wake-on-LAN, and leave the per-host variables in `.env` empty. The app then opens
on an all-hosts Home and gets a host switcher; one sign-in covers every host. A cluster
counts as one host: its nodes show up together, with a node picker. See
[docs/configuration.md](docs/configuration.md#several-proxmox-hosts) for the format and
[docs/install.md](docs/install.md#several-proxmox-hosts) for where the file goes.

## Security model

PocketPVE can power off guests and, with `SSH_TARGET`, open a root shell on your
hypervisor. Treat its sign-in like a root password.

- **Private network only.** Reach it over a VPN or your LAN, never through a port forward.
  There is one shared login, no user accounts or roles.
- **The token stays on the server.** The browser talks only to PocketPVE's `/api`, which
  checks each request before forwarding it to Proxmox; consoles are bridged by the server.
  Writes to Proxmox users, tokens and ACLs are refused unless `ALLOW_ACCESS_WRITES=1`.
- **Sign-in.** A password of at least 12 characters, rate limited, with an `HttpOnly`,
  `SameSite=Strict` session cookie. Optional passkeys, authenticator codes
  (with `AUTH_REQUIRE_2FA=1`, the password alone stops working once one of those is set up) and OpenID Connect with an
  allow-list (`OIDC_ONLY=1` turns the password off). An optional app lock, enforced by the
  server, locks idle sessions.
- **Request hygiene.** A CSRF header on every write, same-origin websockets, a strict
  Content-Security-Policy, a Permissions-Policy, HSTS over HTTPS, and `APP_ALLOWED_HOSTS`
  against DNS rebinding. A Proxmox parameter may be sent only once, so the guards check the
  value Proxmox uses. `X-Forwarded-For` is believed only from loopback and `TRUSTED_PROXIES`.
- **Guard rails.** `PROTECTED_VMIDS` and `READ_ONLY` are enforced by the server, whatever
  the app asks: protected guests also cannot be put into HA rules, replication or a
  pruning backup, and read-only mode also refuses reads that make the node connect to an
  address from the request. Network changes that would cut a host off its management
  address are refused.
- **Agent tokens.** Shown once, stored as an HMAC (`DATA_DIR/agents.json`, mode 600), sent as
  `Authorization: Bearer` (exempt from the CSRF header). They go through every guard above,
  never reach consoles, shells, sign-in, security or token settings, and risky actions wait
  for the owner's approval, then run exactly as asked, once. Making a token, or widening
  one, needs a passkey or the password verified in the last 5 minutes; the owner is
  notified when one is made, raised or revoked ([details](docs/agents.md#security-model)).
- **Outbound connections.** Notification channels keep their tokens on the server, speak
  `https` (plain `http` only to a private address you allow), never connect to loopback or
  link-local addresses and never follow redirects. Downloads onto a storage are fetched by
  the Proxmox node itself, from its own network.
- **TLS pinning.** The Proxmox certificate is checked against `PVE_FINGERPRINT` or
  `PVE_CA_FILE`.
- **Least privilege.** The default token from `pve-setup.sh` cannot touch the host's power,
  users or guest hardware; add privileges only for the features you use. `SSH_TARGET`
  gives anyone with the sign-in a shell as that user, whatever the token allows.
- **Accountability.** The activity log records every action, sign-in and console with the
  device and address, never request bodies or secrets.

The details are in [docs/install.md](docs/install.md#passkeys-and-two-factor-sign-in) and
[docs/app-api.md](docs/app-api.md). To report a vulnerability, see [SECURITY.md](SECURITY.md).

<!-- TODO(release-prep: security-audit): reconcile this summary with the security re-audit once it merges. -->

## Limitations

- **Tested on Proxmox VE 9.** PVE 8 may work (the setup script handles its older privilege
  names), but nobody has verified it. Cluster support has not been tried on a large
  production cluster.
- **One login.** A single shared password (plus passkeys, TOTP or OIDC for the same
  person); no accounts, roles or per-user permissions.
- **Not the whole Proxmox UI.** No user and permission management, no datacenter or node
  firewall editing, no storage, SDN, HA or Ceph configuration, and no Proxmox Backup Server
  management. Use the Proxmox web UI for those.
- **The default token is read-mostly.** Many write features need privileges the default
  role does not have (see [docs/features.md](docs/features.md)).
- **SSH features cover one node per host**, the one `SSH_TARGET` points at.
- **HTTPS is required** to install the app, receive push and use passkeys, which in practice
  means Tailscale or a reverse proxy with a certificate. On iOS, push only works in the app
  added to the Home Screen.
- **Early software.** This is version 0.1.0; expect rough edges. See
  [CHANGELOG.md](CHANGELOG.md).

## Troubleshooting

[docs/install.md](docs/install.md#troubleshooting) covers the common problems: the server
refusing an invalid configuration, certificate and token errors, `403` or `421` behind a
reverse proxy, consoles that do not connect, `429` on sign-in, and the host terminal
showing `login:`.

## Development

See [CONTRIBUTING.md](CONTRIBUTING.md). In short: Node.js 26 (24 is the minimum), pnpm,
`pnpm install`, a `.env`, then `pnpm dev`. Before a pull request:
`pnpm typecheck && pnpm test && pnpm build`.

## License

[MIT](LICENSE)

The optional terminal fonts (JetBrains Mono, Fira Code) are bundled under the SIL Open Font
License 1.1; see [web/src/assets/fonts/NOTICE.md](web/src/assets/fonts/NOTICE.md).
