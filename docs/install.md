# Installing PocketPVE

Three steps: create an API token on the Proxmox host, run PocketPVE somewhere else on
your network, put HTTPS in front of it and add it to your phone's home screen. The
[one-command install](#one-command-on-the-proxmox-host) does the first two from the
Proxmox host shell.

Each section says what was actually tested. "Verified" means it was run against a real
Proxmox VE 9.2 host; "not verified" means it follows the documentation of the tool in
question but nobody ran it for this guide.

- [Requirements](#requirements)
- [One command on the Proxmox host](#one-command-on-the-proxmox-host) (token, container
  and install in one go)
- [Step 1: create the API token](#step-1-create-the-api-token)
- [Step 2: run PocketPVE](#step-2-run-pocketpve) (Docker, install script or by hand)
- [Step 3: HTTPS and your phone](#step-3-https-and-your-phone) (Tailscale, Caddy, Nginx
  Proxy Manager, nginx)
- [Configuration](#configuration-reference) (the full reference is
  [configuration.md](configuration.md)) · [Several Proxmox hosts](#several-proxmox-hosts)
- [What each kind of token can do](#what-each-kind-of-token-can-do)
- [SSH features](#ssh-features-root-shell-and-temperatures) · [Wake-on-LAN](#wake-on-lan)
- [Alerts](#alerts-and-push-notifications) and [notification channels](#notification-channels) · [Passkeys and TOTP](#passkeys-and-two-factor-sign-in)
  · [OpenID Connect](#openid-connect-sign-in) · [App lock](#app-lock)
- [The data directory and backups](#backing-up-data_dir)
- [Upgrading](#upgrading) · [Uninstalling](#uninstalling) · [Troubleshooting](#troubleshooting)

Prefer to have an AI agent do it? [install-with-agent.md](install-with-agent.md) is this guide
as numbered steps for an agent, with the questions it must ask you first.

## Requirements

- **Proxmox VE 9.** Tested on 9.2. On PVE 8 the setup script adds `VM.Monitor` (the
  older name for guest agent access) and skips privileges that release does not know;
  that path is not verified.
- **A machine for PocketPVE that is not the Proxmox host**: a small LXC container or VM
  (1 core, 512 MB to 1 GB RAM, 4 GB disk), or any Docker host. It must reach the Proxmox
  API on port 8006. The install script refuses to run on the Proxmox host itself.
  - Install script: Debian 12/13 or Ubuntu 22.04 or newer, with root access. It brings
    its own Node.js.
  - Docker: any host with Docker and the Compose plugin.
  - By hand: Node.js 24 or newer, pnpm, and for the SSH features `ssh` and `python3`.
- **A private network.** PocketPVE can stop guests and open consoles. Reach it over your
  LAN, a VPN or a tailnet; do not publish it to the internet.

## One command on the Proxmox host

The quickest way: one script, run in the Proxmox host shell as root, creates the API token
and a small container, installs PocketPVE in it and prints the address and password. You
never copy a token secret. It does not install PocketPVE on the host itself.

```sh
bash -c "$(curl -fsSL https://raw.githubusercontent.com/ibnuh/pocketpve/main/scripts/pve-install.sh)"
```

With flags, download it first, or add them after `_`:

```sh
curl -fsSLO https://raw.githubusercontent.com/ibnuh/pocketpve/main/scripts/pve-install.sh
bash pve-install.sh --help
bash -c "$(curl -fsSL .../scripts/pve-install.sh)" _ --ssh   # the same, without a file
```

It first shows what it will do and waits:

```
PocketPVE will be installed like this:

  Container    CT 110 "pocketpve", unprivileged Debian, starts at boot
  Resources    1 core, 1024 MiB memory, 6 GiB disk on local/local-lvm (template/disk)
  Network      vmbr0, DHCP
  Proxmox API  https://192.0.2.10:8006, token pocketpve@pve!pocketpve-110 (least privilege)
  Login        a generated password, shown at the end
  Port         8600

Enter to install, e to change these, Ctrl-C to cancel:
```

`e` asks for each value in turn (Enter keeps it). Then it asks whether PocketPVE may
SSH into the host as root (default no, see below), and:

1. checks that it runs as root on a Proxmox VE host with `pct`, `pvesh`, `pveum` and `pveam`;
2. downloads the Debian 13 standard template with `pveam` if no storage has it (Debian 12
   if 13 is not offered);
3. creates the container: unprivileged, `onboot=1`, tag `pocketpve`, the host's time zone,
   and `nesting=1` (Proxmox warns that systemd 257 in Debian 13 may need it; with a Debian
   12 template it stays off);
4. runs [scripts/pve-setup.sh](../scripts/pve-setup.sh) with `--token-name pocketpve-<ctid>`:
   the same user, role and ACL as [step 1](#step-1-create-the-api-token), and a token that
   is unique to this container. If that token already exists, the script stops: it never
   replaces or deletes an existing token;
5. copies [install.sh](../install.sh) into the container with `pct push` and runs it with
   `--yes`. The Proxmox address (the host's IP on the bridge, port 8006), the token, the
   fingerprint of the host's certificate, the password and `PROTECTED_VMIDS=<ctid>` (so
   PocketPVE can never stop its own container) go in through a mode-600 file that is
   deleted at once, never on a command line;
6. checks that the app answers, and prints:

```
==============================================================================
  PocketPVE is ready
==============================================================================
  Open        http://192.0.2.50:8600
  Password    xxxxx-xxxxx-xxxxx-xxxxx   (shown only now: save it)
  Container   CT 110 (pocketpve), starts at boot
  API token   pocketpve@pve!pocketpve-110
  SSH         off (enable later: re-run with --ssh)
==============================================================================
```

followed by the HTTPS, upgrade and removal commands. The password is generated (20 random
letters and digits) unless you typed one or set `APP_PASSWORD`; it is stored only in
`/opt/pocketpve/.env` in the container.

| Flag | Default | Meaning |
|---|---|---|
| `--ctid N` | next free ID | Container ID. An existing container is upgraded only if it carries the `pocketpve` tag |
| `--hostname NAME` | `pocketpve` | Container host name |
| `--cores N` | 1 | CPU cores |
| `--memory MB` | 1024 | Memory in MiB (swap 512) |
| `--disk GB` | 6 | Root disk in GiB |
| `--storage NAME` | first active storage with content `rootdir` | Where the disk goes |
| `--template-storage NAME` | first active storage with content `vztmpl` | Where the template goes |
| `--bridge NAME` | `vmbr0` | Network bridge |
| `--ip CIDR`, `--gateway IP` | DHCP | Static address, e.g. `--ip 192.0.2.50/24 --gateway 192.0.2.1` |
| `--port N` | 8600 | PocketPVE's port in the container |
| `--password PASS` | generated | Login password, 12+ characters, no spaces, quotes, `#`, `$` or backslashes. Prefer `APP_PASSWORD=... bash pve-install.sh` |
| `--pve-url URL` | `https://<host IP on the bridge>:8006` | How the container reaches the Proxmox API |
| `--root` | | A `root@pam!pocketpve-<ctid>` token: every feature works, and whoever gets it or the PocketPVE password controls the host |
| `--strict` | | Least privilege without `Sys.Modify`. The role `PocketPVE` is shared by every `pocketpve@pve` token on the host, so the last install (with or without `--strict`) sets it for all |
| `--ssh` / `--no-ssh` | ask, default no | Set up the SSH features without asking, or do not ask |
| `--ref REF` | `main` | Branch, tag or commit to install |
| `--local PATH` | | Install from a checkout or a source tarball on the host instead of GitHub (it is pushed into the container) |
| `--yes` | | Ask nothing: take the defaults and the flags. Without a terminal and without `--yes` the script stops |
| `--uninstall` | | Remove the container (see below) |

If `GITHUB_TOKEN` is set, the downloads from GitHub use it (also inside the container). To
install your own changes, use `--local` with a checkout or a tarball
(`git archive --format=tar.gz -o pocketpve.tar.gz HEAD`).

**SSH features.** With `--ssh`, or "y" at the question, the script adds the key that
`install.sh` created in the container to `/root/.ssh/authorized_keys` on the host (comment
`pocketpve-<ctid> (PocketPVE ...)`), writes the host's own SSH host keys into the
container's `known_hosts` (no trust on first use), sets `SSH_TARGET=root@<host IP>` and
tests a login. That gives temperatures and a root node shell, and also gives **anyone with
the PocketPVE password a root shell on the host**; see [SSH features](#ssh-features-root-shell-and-temperatures).
Re-running with `--ssh` turns it on for an existing install.

A tagged container is upgraded only when this host also has its `pocketpve-<ctid>` API token:
tags and notes can be edited by users who may configure a container, tokens of
`pocketpve@pve` and `root@pam` only by an administrator. If you removed or renamed that
token, upgrade from inside the container with `install.sh`.

**Running it again** finds the container by its `pocketpve` tag (or `--ctid`), asks
whether to upgrade it, and runs `install.sh` there again: `.env`, the password and the
token stay as they are. With more than one tagged container, pass `--ctid`. To create a
second install next to the first, answer "n" or pass a free `--ctid`. You can also
upgrade from inside the container like any [install script](#option-b-install-script)
install.

**When something fails** after the container or token was made, the script lists what
this run created and the commands to remove each; it removes nothing by itself. To start
over, run it with `--uninstall --ctid <ctid>` (removes the half-made container and its
token), fix the cause and install again.

**Uninstalling.** `bash pve-install.sh --uninstall --ctid <ctid>` (or with no `--ctid`
when only one container is tagged) shows what it will remove and asks: it stops and
destroys the container with its disks, deletes the token recorded in the container's
notes and removes its line from `authorized_keys`. The shared user `pocketpve@pve` and role
`PocketPVE` stay; once no install uses them, `bash pve-setup.sh --remove` deletes them.
By hand:

```sh
pct stop <ctid>; pct destroy <ctid> --purge
pveum user token remove pocketpve@pve pocketpve-<ctid>   # root@pam with --root
# and the line ending in "pocketpve-<ctid> (PocketPVE ..." in /root/.ssh/authorized_keys
```

**HTTPS.** For Tailscale in the container, which needs `/dev/net/tun`:

```sh
pct set <ctid> --dev0 /dev/net/tun && pct reboot <ctid>
pct enter <ctid>
curl -fsSL https://tailscale.com/install.sh | sh && tailscale up
tailscale serve --bg 8600
echo 'APP_ALLOWED_HOSTS=<machine>.<tailnet>.ts.net' >> /opt/pocketpve/.env && systemctl restart pocketpve
```

Other options are in [step 3](#step-3-https-and-your-phone). The app port stays open on
your LAN as plain HTTP; to close it, set `HOST=127.0.0.1` in `/opt/pocketpve/.env` and
restart.

Verified on PVE 9.2 with a Debian 13 template, piped into `bash` as in the one-liner, with
`--local` and a least-privilege token: container and token creation, install, login and
a Proxmox API call through the app, `--ssh` (temperatures read over SSH under the
hardened unit), `/dev/net/tun` passthrough, a re-run as upgrade, `--uninstall`, and the
refusals (an untagged existing container, a missing storage, no terminal without
`--yes`); interactively through a terminal, as `bash -c "$(...)"`: changing the plan with
`e`, cancelling, the SSH question, a failure inside the container (the list of what was
created) followed by `--uninstall` without `--ctid`. Not verified: the download from GitHub,
`--root`, `--strict`, a static `--ip`, the Debian 12 fallback
and the template download (the template was already present), Tailscale itself.

## Step 1: create the API token

On the **Proxmox host**, as root:

```sh
curl -fsSL https://raw.githubusercontent.com/ibnuh/pocketpve/main/scripts/pve-setup.sh | bash
```

It creates a user `pocketpve@pve` without a password, a role `PocketPVE`, an ACL entry on
`/` and the token `pocketpve@pve!pocketpve`, then prints the lines for PocketPVE's `.env`:

```
PVE_URL=https://pve.example.lan:8006
PVE_TOKEN_ID=pocketpve@pve!pocketpve
PVE_TOKEN_SECRET=xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx
PVE_FINGERPRINT=AA:BB:...
```

Proxmox shows the secret once, so copy the block now. Options (append `-s -- <option>`
to the `bash` at the end of the one-liner, or download the script and run it):

| Option | Effect |
|---|---|
| (none) | Least-privilege user, role and token. Running it again changes nothing and keeps the token. |
| `--strict` | The same without `Sys.Modify` (see [the matrix](#what-each-kind-of-token-can-do)). |
| `--root` | A `root@pam!pocketpve` token instead. Everything works, including node reboot/shutdown and creating or reconfiguring guests. The trade-off: whoever gets this token, or the PocketPVE password, controls the whole host. |
| `--rotate` | Replace the token with a new secret. The old one stops working immediately. |
| `--remove` | Delete the token and, in the default mode, the ACL entry, user and role. With `--root`: only the root token. |
| `--user`, `--role`, `--token-name` | Use other names. |

Verified on PVE 9.2: create, re-run, `--rotate`, `--strict`, `--root` and `--remove`.

### The same by hand

Least privilege (the same privileges the script grants on PVE 9):

```sh
pveum role add PocketPVE --privs "Sys.Audit,Sys.Syslog,Sys.Console,Sys.Modify,VM.Audit,VM.PowerMgmt,VM.Console,VM.Snapshot,VM.Snapshot.Rollback,VM.Backup,VM.GuestAgent.Audit,Datastore.Audit,Datastore.AllocateSpace,Pool.Audit,SDN.Audit,Mapping.Audit"
pveum user add pocketpve@pve --comment "PocketPVE API user"
pveum acl modify / --users pocketpve@pve --roles PocketPVE
pveum user token add pocketpve@pve pocketpve --privsep 0
```

Or a root token:

```sh
pveum user token add root@pam pocketpve --privsep 0
```

Then the certificate. Either the fingerprint of the node certificate:

```sh
openssl x509 -in /etc/pve/local/pve-ssl.pem -noout -fingerprint -sha256
```

or the cluster CA, which survives certificate renewals: copy `/etc/pve/pve-root-ca.pem`
to the PocketPVE machine and use `PVE_CA_FILE` (see [certificate trust](configuration.md#certificate-trust)).
If you installed your own certificate on the node (`/etc/pve/local/pveproxy-ssl.pem`
exists, for example from ACME), take the fingerprint of that file instead, or pin nothing
at all when it is issued by a public CA.

## Step 2: run PocketPVE

Pick one of the three. All three read the same settings from a `.env` file; see the
[configuration reference](#configuration-reference).

### Option A: Docker Compose

In a checkout of this repository, or in an empty directory with this file as
`docker-compose.yml`:

```yaml
services:
  pocketpve:
    image: ghcr.io/ibnuh/pocketpve:latest
    container_name: pocketpve
    restart: unless-stopped
    env_file: .env
    environment:
      HOST: 0.0.0.0
      PORT: "8600"
      DATA_DIR: /data
    ports:
      - "127.0.0.1:8600:8600"   # this machine only; "8600:8600" exposes it to the network
    volumes:
      - ./data:/data          # writable by uid 1000: alerts, passkeys, activity log
    read_only: true
    tmpfs:
      - /tmp
    cap_drop:
      - ALL
    security_opt:
      - no-new-privileges:true
```

Next to it, a `.env` (`chmod 600 .env`):

```
PVE_URL=https://pve.example.lan:8006
PVE_TOKEN_ID=pocketpve@pve!pocketpve
PVE_TOKEN_SECRET=xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx
PVE_FINGERPRINT=AA:BB:...
APP_PASSWORD=choose-a-long-password
SESSION_SECRET=output-of-openssl-rand-hex-32
```

```sh
docker compose up -d
docker compose logs -f      # "PocketPVE on http://0.0.0.0:8600 -> https://..."
```

The repository's [docker-compose.yml](../docker-compose.yml) is the same service with
more comments; there the published address and port come from `POCKETPVE_BIND` and
`POCKETPVE_PORT`.

Things to know:

- **Image tags.** `ghcr.io/ibnuh/pocketpve` is published by a GitHub workflow: `edge`
  follows `main`; a version tag `v1.2.3` publishes `1.2.3`, `1.2` and `latest` (and `1`
  from 1.0 on). To build the image yourself, run this in a checkout:
  `docker build -t ghcr.io/ibnuh/pocketpve:latest .`
- **`/data`** (`DATA_DIR` in the image) is where the server keeps its state:
  `alerts.json` (alerts, push subscriptions, the VAPID key pair), `channels.json`
  (notification channels), `auth.json` (passkeys, TOTP), `agents.json` (agent API tokens),
  `restore-tests.json` (backup tests),
  `temps.json` (temperature history) and `activity.jsonl` (the activity log); see [the data directory](#backing-up-data_dir).
  It also holds your optional files: the hosts file (`HOSTS_FILE=/data/hosts.json`), the CA
  certificate (`PVE_CA_FILE=/data/pve-root-ca.pem`) and the SSH key and `known_hosts` for
  the [SSH features](#ssh-features-root-shell-and-temperatures). The container runs as
  uid 1000, so the directory must be writable by uid 1000
  (`mkdir -p data && chown -R 1000:1000 data`). Mounted `:ro` (as older versions of this
  file did), alerts, passkeys, TOTP and the activity log are off; the rest works. File
  paths in `.env` are paths inside the container.
- **Name resolution.** The container must be able to resolve the host in `PVE_URL`.
  Names from mDNS (`.local`) and some VPN-only names do not resolve inside Docker. Use
  the IP address in `PVE_URL` (fine with `PVE_FINGERPRINT`; with `PVE_CA_FILE` only if
  the certificate lists that IP), or keep the name and map it:

  ```yaml
      extra_hosts:
        - "pve.example.lan:192.0.2.10"
  ```
- **`PORT` and `HOST` in `.env` are ignored** by this compose file: inside the container
  the server always listens on `0.0.0.0:8600`, and `ports:` decides what is reachable.

Verified with `docker run`: image build, start with a read-only root filesystem, all
capabilities dropped and `no-new-privileges`, non-root (uid 1000), health check, login,
Proxmox API calls, the built app being served, container and node consoles over
websockets, temperatures over SSH. Verified with Compose (the file above): start, port
publishing, login and a Proxmox API call. The image is about 110 MB compressed
(about 500 MB unpacked, most of it Node.js and the Debian base). Only linux/amd64 was
built and run; the arm64 image comes from the workflow and is not verified.

### Option B: install script

On a fresh Debian 12/13 or Ubuntu 22.04+ container or VM, as root (or replace `bash`
with `sudo bash`):

```sh
curl -fsSL https://raw.githubusercontent.com/ibnuh/pocketpve/main/install.sh | bash
```

Flags go after `-s --`, for example `... | bash -s -- --listen 127.0.0.1`. To read the
script first, download it and run `bash install.sh [flags]`; from a checkout or a source
tarball, `bash install.sh --local /path/to/pocketpve` installs that instead of
downloading from GitHub.

It asks for the Proxmox address, the token id and the token secret, shows the
certificate fingerprint of the Proxmox host and asks whether to trust it, and offers to
generate the login password. Then it:

1. installs `curl`, `openssl`, `xz-utils`, `openssh-client` and `python3` if missing;
2. downloads the current Node.js 24 from nodejs.org into `/opt/pocketpve/node`
   (checksum verified; a system Node.js 24 or newer outside home directories is used
   instead when present). Nothing is installed system-wide;
3. fetches PocketPVE, runs `pnpm install --frozen-lockfile` and `pnpm build` as an
   unprivileged user, and removes the build-only dependencies;
4. creates the system user `pocketpve`, writes `/opt/pocketpve/.env` (owned
   `root:pocketpve`, mode 640, so only root and the service user can read it) and a
   hardened systemd unit `pocketpve.service`, starts it and waits for it to answer;
5. logs in to the running app and asks Proxmox for its version, so a wrong token or
   certificate is reported immediately;
6. prints the address and, once, the generated password.

Layout: `/opt/pocketpve/app` (the code, owned by root), `/opt/pocketpve/node`,
`/opt/pocketpve/.env`, `/opt/pocketpve/data` (`DATA_DIR`, and the service user's home:
CA file, SSH key in `data/.ssh/`, and the place for a hosts file). The unit may write only to
`data/` (`ProtectSystem=strict`, `ReadWritePaths`) and cannot see `/home` or `/root`.

Running it again upgrades: the new version is built next to the old one and swapped in,
and `.env` is kept untouched.

Unattended use: every question has a flag or environment variable, and `--yes` never
asks. Pass the secret through the environment, not as an argument:

```sh
export PVE_TOKEN_SECRET=xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx
bash install.sh --yes \
  --pve-url https://pve.example.lan:8006 \
  --token-id 'pocketpve@pve!pocketpve' \
  --fingerprint AA:BB:...
```

| Flag | Environment | Meaning |
|---|---|---|
| `--pve-url` | `PVE_URL` | Proxmox address; a bare host gets `https://` and `:8006` |
| `--token-id` | `PVE_TOKEN_ID` | `user@realm!token` |
| `--token-secret` | `PVE_TOKEN_SECRET` | Token secret (arguments are visible in the process list: prefer the variable) |
| `--fingerprint` | `PVE_FINGERPRINT` | Pin this certificate fingerprint without asking |
| `--ca-file` | `PVE_CA_FILE` | Pin the Proxmox CA instead; the file is copied into the install |
| `--password` | `APP_PASSWORD` | Login password, at least 12 characters; generated when empty. No spaces, quotes, backticks, `#`, `$` or backslashes |
| `--port` | `PORT` | Listen port, default 8600 |
| `--listen` | `POCKETPVE_LISTEN` | Listen address, default `0.0.0.0`; use `127.0.0.1` with a proxy or `tailscale serve` on the same machine |
| `--dir` | `POCKETPVE_DIR` | Install directory, default `/opt/pocketpve` |
| `--docker` | | Run the container image with Docker Compose instead (writes `docker-compose.yml` and `.env` into the directory; needs Docker, not root) |
| `--image` | `POCKETPVE_IMAGE` | Image for `--docker` |
| `--ref` | `POCKETPVE_REF` | Branch, tag or commit, default `main`. With `--docker`: `main` means the `edge` image, `v1.2.3` the `1.2.3` image |
| `--local PATH` | | Install from a directory or tarball instead of GitHub. With `--docker`: build the image from that directory |
| `--yes` | | Never ask. **Also trusts whatever certificate the Proxmox host presents** unless `--fingerprint` or `--ca-file` is given; the fingerprint is printed |
| `--uninstall` | | Remove everything the installer created |

On a first install these are also copied from the environment into `.env` when set:
`PROTECTED_VMIDS`, `READ_ONLY`, `SSH_TARGET`, `SSH_PORT`, `APP_ALLOWED_HOSTS`.

Note the default: the installer listens on `0.0.0.0`, because it is meant for a dedicated
container that you reach from elsewhere. That is plain HTTP on your LAN until you do
step 3.

Without systemd (a plain Docker container, for example) everything is installed and the
command to start the server by hand is printed instead of a service being created.

Verified:

- Debian 13 and Ubuntu 24.04 (plain containers, no systemd): piped into `bash` without a
  terminal, Node.js download, build, server started by hand, login and a Proxmox API
  call; re-run as upgrade; `--uninstall`; refusal on a Proxmox host; refusal when a
  required value is missing and nothing can be asked.
- Debian 13 unprivileged LXC container on PVE 9.2 (systemd), with a least-privilege
  token: interactive prompts through a terminal while the script itself is piped,
  unattended install, service active and enabled, still up after a service restart and
  after a container reboot, re-run as upgrade with `.env` unchanged, `--uninstall`.
  The hardened unit also starts with the container's nesting feature turned off.
- `--docker --local` on a Docker host: image build, start, upgrade, uninstall.
- Not verified: Debian 12, Ubuntu 22.04, arm64, a full VM, and the download from GitHub
  for this repository (the download and unpack code was run against another public
  repository).

### Option C: by hand

Needs Node.js 24 or newer, pnpm (`corepack enable` provides the version pinned in
`package.json`), and for the SSH features `ssh` and `python3`.

```sh
git clone https://github.com/ibnuh/pocketpve.git
cd pocketpve
pnpm install --frozen-lockfile
pnpm build
cp .env.example .env && chmod 600 .env     # fill it in, see the reference below
pnpm start                                 # NODE_ENV=production node --env-file=.env server/src/index.ts
```

`.env.example` sets `HOST=127.0.0.1`, which is right with a reverse proxy or
`tailscale serve` on the same machine; use `HOST=0.0.0.0` to reach it from the network.

#### As a system service

A system service, for a checkout in `/opt/pocketpve/app` run by a dedicated user
(`useradd --system --home-dir /opt/pocketpve/data --shell /usr/sbin/nologin pocketpve`).
This is the unit the install script writes, minus its `PATH` line (which points at its
private Node.js) and the start limits; adjust the paths, put it in
`/etc/systemd/system/pocketpve.service`, then
`systemctl daemon-reload && systemctl enable --now pocketpve`:

```ini
[Unit]
Description=PocketPVE
After=network-online.target
Wants=network-online.target

[Service]
User=pocketpve
Group=pocketpve
WorkingDirectory=/opt/pocketpve/app
Environment=NODE_ENV=production
Environment=DATA_DIR=/opt/pocketpve/data
ExecStart=/usr/bin/node --env-file=/opt/pocketpve/.env server/src/index.ts
Restart=on-failure
RestartSec=3

NoNewPrivileges=yes
UMask=0077
ProtectSystem=strict
ReadWritePaths=/opt/pocketpve/data
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectControlGroups=yes
ProtectClock=yes
ProtectHostname=yes
RestrictNamespaces=yes
RestrictRealtime=yes
RestrictSUIDSGID=yes
LockPersonality=yes
SystemCallArchitectures=native
SystemCallFilter=@system-service
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX AF_NETLINK
CapabilityBoundingSet=

[Install]
WantedBy=multi-user.target
```

`ProtectHome=yes` hides `/home` and `/root`, so neither the checkout, the `node` binary,
the hosts file nor the SSH key may live there. `ProtectSystem=strict` makes everything
read-only, so add `ReadWritePaths=` for the `DATA_DIR` the server writes (the install
script uses `/opt/pocketpve/data` and sets `Environment=DATA_DIR=` to it). `.env` must be readable by the service user, and `ssh`
and `python3` must be on the service's `PATH` for the SSH features. A port below 1024
also needs `AmbientCapabilities=CAP_NET_BIND_SERVICE` and
`CapabilityBoundingSet=CAP_NET_BIND_SERVICE` (the install script adds them).

#### As a systemd user service

To run a checkout in your own home directory under your own user,
[deploy/pocketpve.service](../deploy/pocketpve.service) is a user unit. Read the comments
at its top first: the working directory and the path of the `node` binary are yours to
adjust (`readlink -f "$(command -v node)"` prints the real path when a version manager
is in use), and its file system sandboxing is off because it breaks `ssh` in a user unit.
`DATA_DIR` defaults to `data/` in the checkout.

```sh
mkdir -p ~/.config/systemd/user
cp deploy/pocketpve.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now pocketpve
loginctl enable-linger "$USER"      # keep it running when you are logged out
journalctl --user -u pocketpve -f
```

## Step 3: HTTPS and your phone

HTTPS is what lets a phone install PocketPVE as an app, makes the session cookie
`Secure`, and keeps the password off the network in clear text. Any of these works; the
proxy configurations below are **not verified** for this guide, the server-side rules
they rely on are.

What every proxy must do:

- **Forward websockets** (the consoles use them).
- **Keep the `Host` header**, or send the public name as `X-Forwarded-Host`. The server
  compares the `Origin` of every write (login included) and of every websocket with those
  headers and refuses a mismatch with `403` (verified: a foreign origin gets `403`). A
  proxy that rewrites `Host` without setting `X-Forwarded-Host` therefore breaks login,
  every action and the consoles, while pages that only read still load.
- **Send `X-Forwarded-Proto: https`**, so the cookie is marked `Secure`.

**Tailscale** on the PocketPVE machine (set `HOST=127.0.0.1`, or `--listen 127.0.0.1`
with the install script, so the plain HTTP port is not reachable from the network):

```sh
tailscale serve --bg 8600                 # https://<machine>.<tailnet>.ts.net/
tailscale serve --bg --https=8443 8600    # or on another HTTPS port, if 443 is taken
tailscale serve status                    # what is served
```

The app is then at `https://<machine>.<tailnet>.ts.net/` (or `:8443`), reachable only from
your tailnet. `tailscale serve` keeps `Host` and forwards websockets, and it connects from
loopback, so the login rate limit sees each client's real tailnet address without
`TRUSTED_PROXIES`. Set `APP_ALLOWED_HOSTS=<machine>.<tailnet>.ts.net` (add `:8443` if you
used that port). Never use `tailscale funnel` for PocketPVE: that publishes it to the
internet. Inside an unprivileged LXC container Tailscale needs `/dev/net/tun` passed
through; see Tailscale's LXC notes.

**Caddy** keeps `Host`, sets `X-Forwarded-For` and `X-Forwarded-Proto` and proxies
websockets without further settings. On the PocketPVE machine (PocketPVE on
`127.0.0.1:8600`):

```
pocketpve.example.lan {
    reverse_proxy 127.0.0.1:8600
}
```

On another machine, point it at PocketPVE's address and list Caddy's address in
`TRUSTED_PROXIES` on the PocketPVE side:

```
pocketpve.example.lan {
    reverse_proxy 192.0.2.20:8600
}
```

For a name that is only on your LAN, Caddy cannot get a public certificate by itself: use
`tls internal` (and install Caddy's root certificate on the phone) or a DNS challenge.

**Nginx Proxy Manager** usually runs in its own container or VM, so it reaches PocketPVE
over the network:

1. On the PocketPVE side: `HOST=0.0.0.0` (or the LAN address; with Docker,
   `POCKETPVE_BIND=0.0.0.0`), `APP_ALLOWED_HOSTS=pocketpve.example.lan` and
   `TRUSTED_PROXIES=<NPM's IP address>`.
2. In NPM, add a proxy host: domain `pocketpve.example.lan`, scheme `http`, the PocketPVE
   address and port 8600, **Websockets Support** on. Leave the `Host` header as NPM sends it
   (no custom `proxy_set_header Host`).
3. On the SSL tab request a certificate (a DNS challenge works for names that only resolve
   on your LAN) and turn on **Force SSL**.

Without websocket support everything works except the consoles and the upgrade terminal.
Without `TRUSTED_PROXIES`, forwarded headers from NPM are ignored: every client shares NPM's
address in the login rate limit and activity log, cookies lose `Secure`, HSTS is omitted,
derived OIDC redirect URIs use `http://`, and console upgrades answer `403`.

**Plain nginx**:

```nginx
location / {
    proxy_pass http://192.0.2.20:8600;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_read_timeout 1h;
}
```

Once HTTPS works, set `APP_ALLOWED_HOSTS=pocketpve.example.lan` so the server only
answers to that name. Every other `Host` then gets `421`, except the health check
`/api/health`, which answers on any address so that container and service checks keep
working.

When the proxy runs on another machine, PocketPVE has to listen on an address that
machine can reach: set `HOST=0.0.0.0` (or the LAN address) and keep `APP_ALLOWED_HOSTS`
set, so a request straight to `<ip>:8600` gets `421`. Put the proxy's IP in
`TRUSTED_PROXIES`, otherwise `X-Forwarded-For`, `X-Forwarded-Proto` and `X-Forwarded-Host`
from it are ignored (rate limits share the proxy's address, cookies lose `Secure`, HSTS is
omitted, and console upgrades answer `403`). A firewall rule that lets only the proxy reach
port 8600 is a good addition.

**Several addresses.** You can serve the same PocketPVE under two names, say a reverse
proxy name on the LAN and the Tailscale name. List both in `APP_ALLOWED_HOSTS`. Passkeys
are bound to the name they were made on, so add a passkey on each, and register an OIDC
redirect URI for each (see [passkeys](#passkeys-and-two-factor-sign-in) and
[OIDC](#openid-connect-sign-in)).

### Add it to the home screen

Open the HTTPS address on the phone and log in, then:

- **iOS, Safari**: Share button, then "Add to Home Screen".
- **Android, Chrome**: menu (three dots), then "Install app" (or "Add to Home screen").

The phone still needs to be on the network that reaches PocketPVE (Wi-Fi, VPN, tailnet).

## Configuration reference

Every setting, with its default and meaning, is in **[configuration.md](configuration.md)**,
and [.env.example](../.env.example) is a commented template. The ones you are most likely to
set beyond the token and the password:

- `APP_ALLOWED_HOSTS`: the name(s) you open PocketPVE under, once HTTPS works.
- `TRUSTED_PROXIES`: the IP of a reverse proxy on another machine.
- `PROTECTED_VMIDS`: the guest PocketPVE runs in, and anything else it must never stop.
- `SSH_TARGET`: the [SSH features](#ssh-features-root-shell-and-temperatures).
- `HOSTS_FILE`: [several Proxmox hosts](#several-proxmox-hosts).
- `OIDC_*`: [OpenID Connect sign-in](#openid-connect-sign-in).

Two traps, explained in [configuration.md](configuration.md#how-env-is-parsed): keep
values in `.env` unquoted and free of spaces, `#`, `$`, quotes and backslashes (Node,
Docker and Compose parse the file differently), and remember that variables already set in
the environment win over `.env`. Certificate trust options are compared in
[configuration.md](configuration.md#certificate-trust).

### Several Proxmox hosts

One PocketPVE can manage several unrelated Proxmox installs, each with its own token. (A
cluster is one host: its nodes show up together, with a node picker.)

1. Run step 1 on each Proxmox host and keep each printed block.
2. Write a `hosts.json` as shown in [configuration.md](configuration.md#several-proxmox-hosts),
   one entry per host, and `chmod 600` it. It holds token secrets, like `.env`.
3. Put it where the server can read it, and set `HOSTS_FILE` in `.env`:
   - **Docker**: `data/hosts.json` next to the compose file, owned by uid 1000
     (`chown 1000:1000 data/hosts.json`), and `HOSTS_FILE=/data/hosts.json`. A `caFile` in
     it is relative to the hosts file, so `data/pve-root-ca.pem` is `"caFile": "pve-root-ca.pem"`.
   - **Install script**: `/opt/pocketpve/data/hosts.json`, owned by `pocketpve`
     (`chown pocketpve: /opt/pocketpve/data/hosts.json`), and
     `HOSTS_FILE=/opt/pocketpve/data/hosts.json`. The service cannot read `/home` or `/root`.
   - **By hand**: anywhere the service user can read; `data/hosts.json` in the checkout
     with `HOSTS_FILE=./data/hosts.json` is simplest.
4. Empty the per-host lines in `.env` (`PVE_*`, `SSH_TARGET`, `SSH_PORT`,
   `PROTECTED_VMIDS`, `WOL_*`): the server refuses to start while both exist. Then restart.

The app then shows an all-hosts Home and a host switcher. One sign-in covers every host.
SSH features and Wake-on-LAN are set per host in the file (`sshTarget`, `wol`), and each
host's SSH target needs its own `known_hosts` entry.

## What each kind of token can do

Read access was probed on PVE 9.2 with a real least-privilege token (GET requests
only). Rows marked "expected" follow from the privileges in the role and Proxmox's own
permission checks; those actions were not exercised with a least-privilege token. The
root column is what a root token is allowed to do by definition; with one, only the
version call, `apt/update` and the consoles were run.

| Feature (Proxmox API) | Root token (`--root`) | Least privilege (default) | `--strict` |
|---|---|---|---|
| Guest and node overview (`cluster/resources`, `cluster/status`) | yes | yes, verified | yes, verified |
| Node status and graphs (`nodes/<node>/status`, `rrddata`) | yes | yes, verified | yes, verified |
| Tasks: list, status and log, including other users' (`cluster/tasks`, `nodes/<node>/tasks`) | yes | yes, verified | yes, verified |
| Node log (`syslog`, `journal`) | yes | yes, verified | yes, verified |
| Installed package versions and repositories (`apt/versions`, `apt/repositories`) | yes | yes, verified | yes, verified |
| Pending updates (`apt/update`) | yes | yes, verified | **no** (403, needs `Sys.Modify`), verified |
| Disks and SMART (`disks/list`, `disks/smart`, `disks/lvmthin`, `disks/zfs`) | yes | yes, verified | yes, verified |
| Node network, services, DNS, time, certificates, subscription | yes | yes, verified | yes, verified |
| Storage status, content and graphs (`storage/<id>/status`, `content`, `rrddata`) | yes | yes, verified | yes, verified |
| Guest status, config, pending changes, graphs, snapshot list (VMs and containers) | yes | yes, verified | yes, verified |
| Container interfaces (`lxc/<id>/interfaces`) | yes | yes, verified | yes, verified |
| Guest agent: `network-get-interfaces`, `get-osinfo`, `get-fsinfo` | yes | yes, verified | yes, verified |
| Backup jobs and guests without backup (`cluster/backup`, `backup-info`) | yes | yes, verified | yes, verified |
| Start, shut down, reboot, stop guests | yes | expected (`VM.PowerMgmt`) | expected |
| Create and delete snapshots; roll back | yes | expected (`VM.Snapshot`, `VM.Snapshot.Rollback`) | expected |
| Run a backup | yes | expected (`VM.Backup`, `Datastore.AllocateSpace`) | expected |
| Delete a backup | yes | not known; Proxmox may ask for `Datastore.Allocate` | not known |
| Guest consoles (container, serial, graphical) | yes (container console verified) | expected (`VM.Console`) | expected |
| Node console through Proxmox (a `login:` prompt) | yes | expected (`Sys.Console`) | expected |
| Refresh the package lists | yes | expected (`Sys.Modify`) | no |
| Stop a task started by someone else | yes | expected (`Sys.Modify`) | no |
| Reboot or shut down the node | yes | **no** (`Sys.PowerMgmt` is not in the role) | no |
| Create, clone, delete or restore guests | yes | **no** (`VM.Allocate`, `VM.Clone`, `Datastore.Allocate`, `SDN.Use` for the bridge) | no |
| Edit options, tags, notes, CPU, memory, disks | yes | **no** (`VM.Config.Options`, `VM.Config.CPU`, `VM.Config.Memory`, `VM.Config.Disk`) | no |
| Edit a guest's firewall rules, aliases and IP sets | yes | **no** (`VM.Config.Network`) | no |
| Apply or revert node network changes | yes | expected (`Sys.Modify`) | no |
| Create, edit and run backup jobs | yes | expected (`Sys.Modify`, `VM.Backup`) | run now only |
| Download ISOs, templates and OCI images onto a storage | yes (verified) | **no** (`Datastore.AllocateTemplate`, and `Sys.AccessNetwork` on the node) | no |
| Migrate a guest | yes | **no** (`VM.Migrate`) | no |
| Cluster status, HA and Ceph (read only) | yes | expected (`Sys.Audit`) | expected |
| Root shell, temperatures, upgrade terminal, reboot check, updates inside containers over SSH | independent of the token: see below | | |

The rows added for the newer features (create and below) follow Proxmox's permission
checks and were not exercised with a least-privilege token; downloads were tested with a
root token, and the app names the missing privilege before it starts one. Everything that
needs a privilege the role lacks fails with Proxmox's own "Permission check failed"
message. To grant one, append it to the role, for example
`pveum role modify PocketPVE --append --privs VM.Config.Options,VM.Config.CPU,VM.Config.Memory`,
or use `--root` if you want every feature. The privileges each screen needs are also listed
in [features.md](features.md).

In the "default" column, the full list of read requests was probed with the `--strict`
set of privileges, and the default role (the same plus `Sys.Modify`) was probed for
`apt/update` and `nodes/<node>/status`.

What `Sys.Modify` means: Proxmox requires it to *read* the list of pending updates and
to stop other users' tasks, but it also allows changing node settings such as network
configuration, DNS and time. That is why `--strict` exists. To add a single privilege
to the role later, for example node power:

```sh
pveum role modify PocketPVE --append --privs Sys.PowerMgmt
```

When a privilege is missing, the action fails in the app with Proxmox's own message,
which names it: `Permission check failed (/nodes/<node>, Sys.Modify)`.

## SSH features: root shell and temperatures

Two things are not available through the Proxmox API with a token:

- **A root shell on the node.** Through the API a token only ever gets a `login:` prompt.
- **Temperatures** (`sensors -j`; needs `apt install lm-sensors` on the Proxmox host).

The same connection also serves the host upgrade terminal, the reboot-required check and
[updates inside containers](features.md#updates-in-containers) (`pct exec`, so the SSH user
must be root).

With `SSH_TARGET=root@pve.example.lan` PocketPVE does these over SSH, using the system
`ssh` client with key authentication and, for the shell, `python3` to provide the
terminal. Without it: no temperatures, and the node console is Proxmox's login prompt.
Everything else is unaffected.

**Think before enabling it**: anyone with the PocketPVE password then has a root shell
on the Proxmox host, however limited the API token is.

Use a dedicated key without a passphrase, and record the host key explicitly: the
client runs non-interactively and refuses unknown hosts.

**Install script (systemd).** The installer already created a key for the service user.

```sh
# on the PocketPVE machine: show the public key
cat /opt/pocketpve/data/.ssh/id_ed25519.pub
# on the Proxmox host: append that line to /root/.ssh/authorized_keys
# back on the PocketPVE machine:
ssh-keyscan pve.example.lan >> /opt/pocketpve/data/.ssh/known_hosts
echo 'SSH_TARGET=root@pve.example.lan' >> /opt/pocketpve/.env
systemctl restart pocketpve
```

**Docker.** The image is configured to use `/data/ssh/id_ed25519` and
`/data/ssh/known_hosts` and to refuse hosts that are not listed there:

```sh
mkdir -p data/ssh
ssh-keygen -t ed25519 -N '' -C pocketpve -f data/ssh/id_ed25519
ssh-keyscan pve.example.lan > data/ssh/known_hosts
chown -R 1000:1000 data/ssh && chmod 600 data/ssh/id_ed25519
# append data/ssh/id_ed25519.pub to /root/.ssh/authorized_keys on the Proxmox host
echo 'SSH_TARGET=root@pve.example.lan' >> .env
docker compose up -d
```

The host in `SSH_TARGET` must be spelled exactly as in `known_hosts`. Compare the
`ssh-keyscan` output with the host's real key if your network is not trusted
(`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` on the Proxmox host).

Running the container under another uid with `user:` breaks the SSH features unless
that uid exists in the image: `ssh` refuses to run for a user without a passwd entry.

Verified: in the container, temperatures and a root node shell with a key and
`known_hosts` mounted read-only under `/data/ssh`; without `known_hosts` the features
turn themselves off ("Host key verification failed" in the log) and the rest keeps
working. Under the install script's systemd unit, set up by the
[one-command install](#one-command-on-the-proxmox-host) with `--ssh`: temperature readings
over SSH; a pseudo terminal can be opened under `PrivateDevices`. A root shell through
the app under that unit was **not** verified.

## Wake-on-LAN

PocketPVE can switch a powered-off (or suspended) host on with a Wake-on-LAN magic packet.
When the host does not answer, Home and the host switcher show **Wake host**; Settings has
a **Send wake packet** button for every host with Wake-on-LAN, whether it answers or not. After sending,
the app waits for Proxmox to answer, for up to 3 minutes. `READ_ONLY=1` refuses it.

### 1. Turn it on in the host

**BIOS/UEFI.** Enable the option, usually called *Wake on LAN*, *Power On By PCI-E*,
*Resume by PME* or *Remote wake up*. Turn **ErP / EuP Ready** (deep power saving) off, or
the network card has no power when the machine is off. Many boards only wake from a soft
power-off (`shutdown`), not after the power was cut.

**Network card.** Check it on the Proxmox host. Use the physical NIC (`nic0`, `enp3s0`,
`eno1`), not the `vmbr0` bridge: the bridge is a software device that does not exist while
the machine is off. It only shares the physical card's MAC address, so the MAC in
`ip -br link` is the same for both, and it is the card that has to listen.

```sh
ip -br link                       # the physical NIC and its MAC address
ethtool nic0 | grep -i wake       # "Supports Wake-on: ...g" and "Wake-on: g" is what you want
ethtool -s nic0 wol g             # g = wake on magic packet; lasts until the next reboot
```

(`apt install ethtool` if it is missing.) To keep it across reboots, add a line to the NIC's
stanza in `/etc/network/interfaces` (Proxmox uses ifupdown2), for example:

```
iface nic0 inet manual
        post-up /usr/sbin/ethtool -s nic0 wol g
```

and `ifreload -a`. A systemd unit (`ExecStart=/usr/sbin/ethtool -s nic0 wol g`,
`WantedBy=multi-user.target`) or a udev rule (`ACTION=="add", SUBSYSTEM=="net",
NAME=="nic0", RUN+="/usr/sbin/ethtool -s nic0 wol g"`) works too. Check with
`ethtool nic0 | grep Wake-on` after a reboot.

### 2. Tell PocketPVE how to reach it

A magic packet (6 bytes `0xFF` and the MAC address 16 times) is a broadcast. Routers and
VPNs do not forward it, so it has to start on the host's own LAN.

**PocketPVE is on the same LAN as the host.** PocketPVE sends a UDP broadcast itself:

```json
"wol": { "mac": "AA:BB:CC:DD:EE:FF", "broadcast": "192.168.1.255" }
```

or `WOL_MAC=AA:BB:CC:DD:EE:FF` and `WOL_BROADCAST=192.168.1.255` without a hosts file.
Use the LAN's broadcast address: the default `255.255.255.255` leaves only through the
interface of the default route. `port` (`WOL_PORT`) is 9 unless your setup needs 7. In
Docker, a container on the default bridge network cannot reach the LAN with a broadcast;
use `network_mode: host` or a relay (below).

**The host is at another site** (for example reached over Tailscale). Pick an always-on
machine on that LAN that PocketPVE can SSH into with a key (a Raspberry Pi, a NAS, a
router, another server) and let it send the packet:

```json
"wol": { "mac": "AA:BB:CC:DD:EE:FF", "via": "pi@pi.example.lan", "interface": "eth0" }
```

or `WOL_MAC` with `WOL_VIA=pi@pi.example.lan` (and `WOL_INTERFACE`). Set up the SSH key
and `known_hosts` as for [the SSH features](#ssh-features-root-shell-and-temperatures);
the relay user does not need root unless `etherwake` is used. PocketPVE runs one fixed
command there (`ssh -o BatchMode=yes -o ConnectTimeout=5 ... sh -c '...' pocketpve-wol <MAC>
[<interface>]`), with nothing from the request in it except the configured MAC address and
interface. That command uses, in this order:

- `etherwake -i <interface>` when an interface is set and etherwake is installed (needs
  root; it sends a raw Ethernet frame rather than UDP);
- `wakeonlan <MAC>` when no interface is set and wakeonlan is installed;
- otherwise `python3`, which sends a UDP broadcast to `255.255.255.255:9` (bound to the
  interface when one is set; kernels before 5.7 need root for that).

The relay must not be the host you want to wake: it is off. Another Proxmox host on the
same LAN works. To test a relay, `ssh pi@pi.example.lan` once by hand, then watch for the
packet on the target's LAN while you tap **Send wake packet** (on any Linux machine there:
`tcpdump -ni <nic> udp port 9 or ether proto 0x0842`).

Rules for both forms: the MAC address is written `AA:BB:CC:DD:EE:FF` (`-` or no separator
also works; multicast and all-zero addresses are refused), `broadcast` is an IPv4 address,
`via` follows the `sshTarget` rules, and `interface` is a plain interface name. `via` cannot
be combined with `broadcast` or `port`. Each problem is reported at start-up.

## Alerts and push notifications

The server checks the host once a minute and opens an alert for a guest that stopped
without a stop or shutdown task, a failed task (backups included), storage at 90 % (warning)
or 95 % (critical), SMART health that is not PASSED or rising reallocated, pending or
uncorrectable sector counts (read every 30 minutes), a temperature at the sensor's limit
(needs `SSH_TARGET`), a pending reboot (new kernel or updated libraries), a storage
forecast to fill up soon, and Proxmox not answering for more than 3 checks. With several hosts (`HOSTS_FILE`) every host is checked,
alerts name their host, and tapping a notification opens that host. Each alert is pushed
once when it opens (and once if it escalates to critical); nothing is repeated while it stays
open. Rules and thresholds are in Settings > Alert rules. In the Alerts screen each alert
can be acknowledged, snoozed (1 hour to 1 week), dismissed (one-off events) or muted for its
subject (a guest, a storage, a disk) on that host.

- **Storage.** Everything is in `DATA_DIR/alerts.json`, written atomically with mode 600.
  It holds the VAPID private key, so treat it like `.env`. Losing it (or moving `DATA_DIR`)
  generates new keys on the next start, and every phone has to enable notifications again.
  If the directory is not writable or the file is damaged, the server logs why and runs
  without alerts; it never replaces a damaged file.
- **Enabling on a phone.** Settings > Notifications > Enable notifications, on each device.
  Push needs HTTPS (or localhost). On iPhone and iPad it only works in the app added to the
  Home Screen (iOS 16.4 or later), not in a Safari tab. "Send test" checks the whole path.
- **Network.** The server sends notifications to the browser vendors' push services
  (`fcm.googleapis.com`, `jmt17.google.com`, `*.push.services.mozilla.com`, `*.push.apple.com`,
  `*.notify.windows.com`) over HTTPS, so it needs outbound internet access for push; other
  endpoints are refused. A notification carries a title, a short text and an in-app link,
  never tokens or passwords.
- **`READ_ONLY=1`** does not block alert settings or enabling push: they change PocketPVE,
  not Proxmox.
- **Other channels.** ntfy, Telegram, Gotify, email and a webhook are sent by the server
  itself, so they work with no browser subscribed; set them up in Settings > Notifications >
  Channels ([below](#notification-channels)). Their tokens and passwords are in
  `DATA_DIR/channels.json` (mode 600) and are never sent to the browser. They need outbound
  access to those services (and SMTP to your mail server).

### Notification channels

Browser push is easy to lose: on iPhone it only works in the installed app, and clearing
the browser's site data drops the subscription. So the server can also send every alert
itself, to any of these at once (Settings > Notifications > Channels). Each channel has
its own on switch, minimum severity (warnings and critical, or only critical) and "send
resolves", a **Send test** button that works before the channel is on, and a line with the
last result ("Delivered, 2 min ago", "Failed: HTTP 401, 5 min ago"). Set **App address** to
the URL you open PocketPVE at, so messages link straight to the alert.

Addresses must be `https://`; turn on **On my LAN** for an `http://` server on a private
address (192.168.x, 10.x, Tailscale). The server never connects to loopback or link-local
addresses (such as the cloud metadata address 169.254.169.254), checked after DNS, and never
follows redirects ([details](app-api.md#notification-channels)).

Tokens and passwords are kept in `DATA_DIR/channels.json` (mode 600) and never sent back
to the browser: the app only shows whether each one is set, and lets you replace or clear
it. A failing channel never holds up another one or the alert checks: each message is tried
up to 4 times (3 retries after 2, 6 and 15 s, for network errors, timeouts, 429 and 5xx),
with a 10 s timeout per attempt.

- **ntfy**: install the ntfy app and subscribe to a topic, then enter the same topic (on
  ntfy.sh anyone who knows it can read it, so make it long and random). Check it by hand:

  ```sh
  topic=pve-$(openssl rand -hex 12); echo "$topic"   # subscribe to this in the app
  curl -s "https://ntfy.sh/$topic/json?poll=1"       # after "Send test"
  ```

  For your own server set **Server** (`https://ntfy.example.com`, or `http://10.20.0.20`
  with **On my LAN**) and an access token
  (`tk_…`) or user name and password. Critical alerts are sent at priority 5, warnings at 4,
  resolves at 2; a tap opens the alert.
- **Telegram**: talk to [@BotFather](https://t.me/BotFather), `/newbot`, and copy the bot
  token. Send your bot any message, then find your chat id:

  ```sh
  curl -s "https://api.telegram.org/bot<token>/getUpdates" | grep -o '"chat":{"id":-\?[0-9]*'
  ```

  Groups have ids starting with `-`; for a channel, add the bot as an admin and use
  `@channelname`.
- **Gotify**: in Gotify, Apps > Create application, and copy its token. Enter the server
  URL (`https://gotify.example.com`) and that token. The token goes in the `X-Gotify-Key`
  header, never in the URL.
- **Email (SMTP)**: host, port, **STARTTLS** (usually 587; required, never optional) or
  **TLS** (465), user name and password, From and To (up to 10 addresses). With Gmail and
  other two-step sign-ins, use an app password:

  ```text
  smtp.gmail.com  587  STARTTLS  you@example.com  <app password>
  From: PocketPVE <you@example.com>   To: you@example.com
  ```

  A local relay without a login works too: leave the user name empty.
- **Webhook**: a `POST` with a JSON body (`event`, `severity`, `title`, `body`, `url`,
  `path`, `alert`, `sentAt`; see [the API docs](app-api.md#notification-channels)).
  Optionally a secret header (`X-Api-Key: …`) and a signing key, which adds
  `X-PocketPVE-Timestamp` and `X-PocketPVE-Signature: sha256=<HMAC-SHA256 of
  "<timestamp>.<body>">`. Verify it like this:

  ```js
  const expected = createHmac("sha256", key).update(`${req.headers["x-pocketpve-timestamp"]}.${rawBody}`).digest("hex");
  const ok = timingSafeEqual(Buffer.from(`sha256=${expected}`), Buffer.from(req.headers["x-pocketpve-signature"]));
  ```

**Daily summary** (optional): one message a day at the time you choose (in the server's
time zone), to the channels you pick: "All good", or per host the open alerts, backups
that failed in the last 24 hours, storage forecast to be full within 14 days and SMART
warnings. **Send one now** shows what it looks like. A restart neither repeats nor skips it.

Changing a channel, sending a test and removing one are written to the activity log (the
field names that changed, never a value). The server needs outbound HTTPS to the services
you use (and SMTP to your mail server).

**Quiet hours** (optional, Settings > Notifications): between a start and an end time, in the
server's time zone, only critical alerts are sent. The others arrive as one message when the
window ends. Agent approval and token notices and the daily summary are not held.

### Outage ping

PocketPVE often runs on the host it watches, so when that host dies nothing is left to tell
you. Turn on **Outage ping** (Settings > Notifications) with the URL of a monitor that runs
**somewhere else**: a check on [healthchecks.io](https://healthchecks.io), or a push monitor in
an Uptime Kuma on another machine. PocketPVE requests it after each alert check, about once a
minute, and the monitor alerts you when the requests stop. Allow a few minutes of grace there,
so a restart or an update does not page you. **Send test** sends one ping. A Proxmox host that
stops answering does not stop the pings (PocketPVE alerts you about that itself).

The URL holds a secret, so it is kept like the channel tokens and never shown again. It must
be `https://`, or `http://` to a private address with **On my LAN**.

## Passkeys and two-factor sign-in

Both are optional and set up in Settings > Security; adding either asks for the password
again.

- **Passkeys.** Sign in with face, fingerprint or the screen lock instead of the password,
  from the "Sign in with a passkey" button or the password field's suggestions. A passkey
  needs a secure address with a host name: `https://` (or `http://localhost`), not an IP
  address. It is bound to the host name it was made on, so with two addresses (say
  `https://pocketpve.example.lan` through a reverse proxy and
  `https://pocketpve.example-tailnet.ts.net` through Tailscale) add one on each; the list shows
  which address each passkey belongs to. When `APP_ALLOWED_HOSTS` is set, only listed
  names can register or use passkeys.
- **Authenticator app (TOTP).** Scan the QR code (drawn by the app itself, no outside
  service) with 1Password, Bitwarden, Google Authenticator, Aegis or similar and confirm one
  code. You get 10 recovery codes, shown once; each works once instead of a code. From then
  on a password sign-in also needs a code; a passkey sign-in does not. Codes allow one 30 s
  step of clock drift and each works once. Wrong codes count against the same limit as
  wrong passwords (5 in 5 minutes per client).
- **`AUTH_REQUIRE_2FA=1`.** Once a passkey or TOTP exists, the password alone no longer
  signs in: with TOTP the code is required (as always), and with passkeys but no TOTP only
  a passkey signs in. This rule is global: a passkey made on one address also turns the
  password-only sign-in off on the other, where that passkey does not work. Before turning
  it on, enrol TOTP (it works on every address) or add a passkey on each address.
- **Storage.** `DATA_DIR/auth.json`, written atomically with mode 600. Recovery codes are
  stored as scrypt hashes. The TOTP secret is stored as is, because the server needs it
  to check codes: anyone who can read the file can make codes, so protect it like `.env`
  and its backups. A damaged file stops the server with a message rather than starting
  without your second factor.
- **Sessions.** Adding or removing a passkey, turning TOTP on or off, or setting
  `AUTH_REQUIRE_2FA` does not sign anyone out; sessions already signed in keep working
  until they expire (30 days, rolling). To end every session, change `SESSION_SECRET` (or
  `APP_PASSWORD`).

**Locked out** (lost phone, lost authenticator and recovery codes, or no passkey for the
address you are on): on the server, stop PocketPVE, delete `DATA_DIR/auth.json` and start
it again. The password alone then signs in, and every passkey and the TOTP secret are
gone; set them up again in Settings. (In Docker: `docker compose stop`, delete
`auth.json` from the data volume, `docker compose start`. With a systemd service:
`systemctl stop`, delete, `systemctl start`.) Deleting the file while the server runs has
no effect: it reads the file at start. Remove the passkeys from your devices or password
manager too. If you still have a session, Settings > Security can turn TOTP off and remove
passkeys without a restart.

## OpenID Connect sign-in

PocketPVE can sign you in through your own identity provider (Authentik, Keycloak,
Authelia, Pocket ID, Zitadel...). It is optional and sits next to the password and passkeys;
`OIDC_ONLY=1` turns the password off.

1. **Register a client** at the provider: a confidential web client (or a public one with
   PKCE), Authorization Code flow, scopes `openid profile email`, ID tokens signed with an
   asymmetric key (RS256 or ES256: PocketPVE checks the signature against the provider's
   JWKS, so an HS256 token signed with the client secret is refused).
2. **Add the redirect URI for each address** you open PocketPVE on, for example
   `https://pocketpve.example.lan/api/auth/oidc/callback` and
   `https://pocketpve.example-tailnet.ts.net/api/auth/oidc/callback`. PocketPVE derives it from
   the address in use (listed in `APP_ALLOWED_HOSTS`, which is then required). To allow only
   one, set `OIDC_REDIRECT_URI`: a sign-in started on another address is sent there first.
   Settings > Security shows the redirect URI of the address you are on.
3. **Tell PocketPVE who may come in.** The server refuses to start without at least one of
   `OIDC_ALLOWED_SUBJECTS` (the provider's stable user id, `sub`), `OIDC_ALLOWED_EMAILS`
   (only when the provider says `email_verified: true`) or `OIDC_ALLOWED_GROUPS` (claim
   `OIDC_GROUPS_CLAIM`, default `groups`). Without that rule, anyone with an account at your
   provider would have a root shell on your hypervisor.

```env
OIDC_ISSUER=https://auth.example.dev/application/o/pocketpve/
OIDC_CLIENT_ID=pocketpve
OIDC_CLIENT_SECRET=...
OIDC_ALLOWED_GROUPS=pve-admins
OIDC_NAME=Authentik
APP_ALLOWED_HOSTS=pocketpve.example.lan
```

**Authentik.** Applications > Providers > Create > OAuth2/OpenID Provider. Client type
Confidential; redirect URIs as above (strict); Signing Key: pick a certificate (for example
the self-signed one), otherwise tokens are HS256 and refused. Create an Application with the
slug `pocketpve` for it. The issuer is `https://<authentik>/application/o/pocketpve/`, with
the trailing slash. The default `profile` scope sends a `groups` claim, so
`OIDC_ALLOWED_GROUPS` with an Authentik group is the simplest rule; for
`OIDC_ALLOWED_EMAILS`, make sure your e-mail scope mapping reports `email_verified: true`.

**Keycloak.** In your realm: Clients > Create client, type OpenID Connect, Client ID
`pocketpve`; Client authentication on; Standard flow only; Valid redirect URIs as above. Under
Advanced, set "Proof Key for Code Exchange Code Challenge Method" to S256. The issuer is
`https://<keycloak>/realms/<realm>` and the secret is on the Credentials tab. For groups, add
a "Group Membership" mapper to the client's dedicated scope with token claim name `groups` and
"Full group path" off, then `OIDC_ALLOWED_GROUPS=pve-admins`. Keycloak's `email_verified`
follows the user's "Email verified" flag.

**Authelia, Pocket ID and others** work the same way: the issuer is the provider's base
URL, `token_endpoint_auth_method` `client_secret_basic` (or `none` for a public client),
PKCE S256, and an RS256/ES256 signing key.

What happens: PocketPVE redirects to the provider with PKCE (S256), `state` and `nonce`,
then checks the ID token's signature (JWKS, refetched when the provider rotates its keys),
issuer, audience, expiry (30 s of clock skew) and nonce, asks the userinfo endpoint when the
e-mail or groups are missing, applies the rules and starts a normal 30-day session that
records the user. The activity log shows who signed in, and refusals with the reason. The
provider's own session decides whether you see its login page; signing out of PocketPVE
does not sign you out there. If sign-in fails, the server log says why
(`OIDC signin refused: ...`).

Try it without a real provider: `node scripts/oidc-mock.ts` starts a local test provider
that signs everyone in as `alice@example.test` (development only).

### App lock

Settings > Security > App lock, per device: lock after 1, 5, 15 or 60 minutes in the
background or without a touch, or right away with "Lock now". Unlock with a passkey (face,
fingerprint or screen lock), the password (and code), or the OIDC provider (which is asked
for a fresh login). The server enforces it: a locked session gets nothing from the API or
the consoles, even if someone bypasses the screen, and a server restart leaves it locked.
Turning the lock off or making it longer asks for a passkey or the password again when the
last check is older than five minutes.

## Backing up DATA_DIR

`DATA_DIR` is all the state PocketPVE has: `/opt/pocketpve/data` with the install script,
`data/` next to the compose file with Docker, `data/` in the checkout otherwise.

| File | Holds | Without it |
|---|---|---|
| `alerts.json` | Alert state and settings, mutes, push subscriptions, the VAPID key pair | New keys on the next start: every phone has to turn notifications on again |
| `channels.json` | Notification channels with their tokens and passwords, the daily summary, the outage ping URL | Set them up again |
| `auth.json` | Passkeys, the TOTP secret, hashed recovery codes | Every passkey and TOTP is gone; the password alone signs in |
| `activity.jsonl`, `.1` to `.3` | The activity log | The history is gone |
| `temps.json` | Temperature history | The temperature charts start over |
| `agents.json` | Agent API tokens (hashed) and their settings | Every agent token is gone; make new ones |
| your own files: `hosts.json`, `pve-root-ca.pem`, `ssh/` or `.ssh/` | Hosts, CA, SSH key and `known_hosts` | You set them up again |

Back up the directory together with `.env`. Both hold secrets (the token, the password, the
TOTP secret, the VAPID private key, channel tokens, the agent token pepper), so store the backup encrypted or on a machine you
trust as much as the Proxmox host. The server writes each file atomically, so a copy
taken while it runs is consistent per file; stop it first for a copy that is consistent as
a whole:

```sh
# install script
systemctl stop pocketpve
tar -C /opt/pocketpve -czf pocketpve-backup.tgz .env data
systemctl start pocketpve
# Docker, in the directory with docker-compose.yml
docker compose stop && tar -czf pocketpve-backup.tgz .env data && docker compose start
```

To restore, or to move PocketPVE to a new machine: install it there, stop it, unpack the
archive over the install directory, fix the owner (`chown -R pocketpve: /opt/pocketpve/data`
for the install script, `chown -R 1000:1000 data` for Docker) and start it. Sessions,
passkeys and push subscriptions carry over as long as `.env`, `auth.json` and
`alerts.json` do. A passkey only works on the host name it was made for, so a move to a new
address needs new passkeys.

If PocketPVE itself runs in a Proxmox guest, the guest's normal vzdump backup covers all
of this too.

## Upgrading

Back up `DATA_DIR` and `.env` first (above). Then:

- **Install script**: run it again (same command). `.env` and `data/` are kept, the new
  version is built next to the old one and swapped in. Verified.
- **Docker**: `docker compose pull && docker compose up -d`. A compose file from before
  alerts mounts `./data:/data:ro`: drop the `:ro`, add `DATA_DIR: /data` under
  `environment:` and `chown -R 1000:1000 data`, or alerts, passkeys and the activity log
  stay off. With a locally built image, rebuild and `docker compose up -d`.
- **By hand**: `git pull && pnpm install --frozen-lockfile && pnpm build`, then restart
  the service (`systemctl restart pocketpve`, or `systemctl --user restart pocketpve`).

Sessions survive an upgrade as long as `SESSION_SECRET` and `APP_PASSWORD` stay the same.
Read [CHANGELOG.md](../CHANGELOG.md) for settings that changed.

## Uninstalling

- **Install script**: `bash install.sh --uninstall` (add `--dir` if you chose one, and
  `--yes` when there is no terminal). Removes the service, the install directory
  including `.env` and the SSH key, and the `pocketpve` user. Packages it installed
  through apt stay. Verified.
- **Docker**: `docker compose down`, then delete the directory and, if you like, the
  image.
- **On the Proxmox host**: run the setup script with `--remove` (add `--root` for a root
  token). It deletes the token and, in the default mode, the user, ACL entry and role:

  ```sh
  curl -fsSL https://raw.githubusercontent.com/ibnuh/pocketpve/main/scripts/pve-setup.sh | bash -s -- --remove
  ```

  Also remove the key from `/root/.ssh/authorized_keys` if you enabled the SSH features.

## Troubleshooting

**The server exits with "Invalid configuration".** The lines below name every variable to
fix. `PVE_CA_FILE ... cannot be read` in a container means the path is not a path inside
the container, or the file is not readable by uid 1000.

**"Proxmox is unreachable (...)", HTTP 502.** The text in brackets is the cause.

- *certificate / self-signed / unable to verify*: no pin is configured, or `PVE_CA_FILE`
  is not the CA of this cluster.
- *hostname mismatch* with `PVE_CA_FILE`: `PVE_URL` uses a name or IP that is not in the
  certificate. Use one that is, or switch to `PVE_FINGERPRINT`.
- *PVE certificate does not match PVE_FINGERPRINT*: the node certificate was renewed or
  replaced. Get the new fingerprint (`pve-setup.sh` prints it) and update `.env`.
- *name resolution errors* (`ENOTFOUND`, `EAI_AGAIN`) in Docker: see "Name resolution"
  under Docker above.

**"Proxmox rejected the API token", HTTP 502.** Proxmox answered 401: wrong
`PVE_TOKEN_ID` or `PVE_TOKEN_SECRET`, or the token was deleted, rotated or has expired.
PocketPVE reports it as 502 on purpose, so the app does not mistake it for its own
session having ended.

**"Permission check failed (...)", HTTP 403.** The token works but its role lacks the
privilege named in the message. See [the matrix](#what-each-kind-of-token-can-do); add
the privilege to the role or use a root token. Other 403 answers come from PocketPVE
itself: `READ_ONLY`, a guest in `PROTECTED_VMIDS`, a request without the app's CSRF
header, or an `Origin` that does not match `Host` (see below).

**"Password sign-in is turned off on this server (AUTH_REQUIRE_2FA)".** A passkey exists
and TOTP does not. Sign in with a passkey made for this address, or see
[Locked out](#passkeys-and-two-factor-sign-in).

**"Passkeys need HTTPS" or "a host name, not an IP address".** WebAuthn only works in a
secure context and binds passkeys to a domain name. Open the app through its HTTPS name.

**The server exits with "Cannot load passkeys and two-factor settings".** `auth.json` in
`DATA_DIR` is damaged or unreadable. Fix it, or delete it to remove every passkey and TOTP.

**Login or every action answers 403 behind a proxy, reading works.** The proxy rewrites
`Host` and does not send `X-Forwarded-Host`, so the browser's `Origin` does not match and
the server refuses every write. Pass `Host` through (`proxy_set_header Host $host;` in
nginx) or set `X-Forwarded-Host` to the public name.

**Consoles do not connect behind a proxy, everything else works.**

- The proxy does not forward websockets: enable websocket support (Nginx Proxy Manager)
  or add the `Upgrade`/`Connection` headers (nginx).
- The proxy rewrites `Host` and does not send `X-Forwarded-Host`: the server then sees
  an `Origin` that does not match and refuses the upgrade with `403`. Pass `Host`
  through.
- A console that drops after about a minute of silence is a proxy idle timeout: raise
  it (`proxy_read_timeout` in nginx).

**Every request answers 421.** The name in the address bar is not in `APP_ALLOWED_HOSTS`.
If it is, the proxy replaces `Host`: add the name it sends as well.

**Login answers 429.** Five wrong passwords (or codes) within five minutes from one client
address; wait for the time in the `Retry-After` header. The client address is taken from
`X-Forwarded-For` only when the proxy connects from loopback or from an address in
`TRUSTED_PROXIES`. Behind a proxy on another machine without `TRUSTED_PROXIES`, or in
Docker (where the Docker gateway is the peer; list it in `TRUSTED_PROXIES` if your proxy
runs on the Docker host), all users share one counter.

**The app cannot be installed on the phone.** It is being opened over plain HTTP. Do
step 3.

**The node console shows `login:` instead of a root prompt.** The SSH shell is not
active: `SSH_TARGET` is empty or `python3` is missing (the server logs a warning at
start).

**No temperatures.** `SSH_TARGET` is empty, SSH fails (look for a `sensors:` line in the
log: host key not in `known_hosts`, key not authorised), or `lm-sensors` is not
installed on the Proxmox host.

**The service does not start after the install script.**
`journalctl -u pocketpve -n 50` shows why. If systemd reports a sandboxing error
(`status=226/NAMESPACE`) in an unprivileged LXC container, enable the container's
nesting feature (Options > Features in the Proxmox UI). That case did not occur in
testing on PVE 9.2 with Debian 13, with or without nesting.

**Where are the logs?** `journalctl -u pocketpve -f` (install script or system unit),
`journalctl --user -u pocketpve -f` (user unit) or `docker compose logs -f`.
