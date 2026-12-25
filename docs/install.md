# Installing PocketPVE

The [one-command install](#one-command-on-the-proxmox-host) is the quickest way. Otherwise
there are three steps: create an API token on the Proxmox host, run PocketPVE somewhere else
on your network, and put HTTPS in front of it so your phone can install it.

- [What you need](#what-you-need)
- [One command on the Proxmox host](#one-command-on-the-proxmox-host)
- [Step 1: create the API token](#step-1-create-the-api-token)
- [Step 2: run PocketPVE](#step-2-run-pocketpve): [Docker](#option-a-docker-compose),
  [install script](#option-b-install-script) or [by hand](#option-c-by-hand)
- [Step 3: HTTPS and your phone](#step-3-https-and-your-phone)
- [What each kind of token can do](#what-each-kind-of-token-can-do)
- Optional: [several hosts](#several-proxmox-hosts) ·
  [root shell and temperatures](#ssh-features-root-shell-and-temperatures) ·
  [Wake-on-LAN](#wake-on-lan) · [alerts](#alerts-and-push-notifications) and
  [channels](#notification-channels) · [passkeys and codes](#passkeys-and-two-factor-sign-in) ·
  [OpenID Connect](#openid-connect-sign-in) · [app lock](#app-lock)
- [Backing up](#backing-up-data_dir) · [Upgrading](#upgrading) ·
  [Uninstalling](#uninstalling) · [Troubleshooting](#troubleshooting)

## What you need

- **Proxmox VE 9**, and root on it once.
- **A machine for PocketPVE that is not the Proxmox host**: a small Debian or Ubuntu
  container or VM (1 core, 512 MB to 1 GB of memory, 4 GB of disk) or any Docker host. It must
  reach the Proxmox API on port 8006.
- **A private network.** PocketPVE can stop guests and open consoles. Reach it over your LAN,
  a VPN or a tailnet; do not publish it to the internet.

**What has been tested:** Proxmox VE 9.2; the one-command install with Debian 13; the install
script on Debian 13 and Ubuntu 24.04; the container image on amd64. **Not tested
yet:** Proxmox VE 8, Debian 12, Ubuntu 22.04, arm64, the proxy examples in step 3, and
downloading the installers from GitHub.

## One command on the Proxmox host

In the Proxmox host's shell, as root:

```sh
bash -c "$(curl -fsSL https://raw.githubusercontent.com/ibnuh/pocketpve/main/scripts/pve-install.sh)"
```

It shows its plan and waits: Enter installs, `e` changes the values, Ctrl-C cancels. It then
creates an unprivileged Debian 13 container (1 core, 1 GiB of memory, 6 GiB of disk, DHCP on
`vmbr0`), an API token used only by that container, and installs PocketPVE in it. At the end it
prints the address and a generated password, which is shown only once and kept in
`/opt/pocketpve/.env` in the container. PocketPVE can never stop its own container: its ID goes
into `PROTECTED_VMIDS`.

Options go after `_`, or download the script first. `--help` lists them all:

```sh
curl -fsSLO https://raw.githubusercontent.com/ibnuh/pocketpve/main/scripts/pve-install.sh
bash pve-install.sh --help
bash pve-install.sh --ip 192.0.2.50/24 --gateway 192.0.2.1 --storage local-zfs
```

- **`--ssh`** also gives PocketPVE a root login on the host, for temperatures and the host
  shell. The script asks about it (default no), because **anyone with the PocketPVE password
  then has a root shell on the host** ([SSH features](#ssh-features-root-shell-and-temperatures)).
- **`--root`** and **`--strict`** choose another [kind of token](#what-each-kind-of-token-can-do).
  An upgrade keeps the token it has: to narrow it later, run
  `pve-setup.sh --strict --token-name pocketpve-<ctid>` on the host (this does nothing for a root
  token).
- **Running it again** offers to upgrade the container it made and keeps `.env`, the password
  and the token. It finds the container by its `pocketpve` tag, and checks that it is the one it
  made: the `pocketpve-<ctid>` token and the container's notes carry the same random id (the
  `pocketpve-install-id=` line, which you should leave in place). If you removed or renamed
  that token, upgrade from inside the container with [install.sh](#option-b-install-script).
  Pass `--ctid` when there are several.
- **`--adopt --ctid <ctid>`** says that this container is your install when the script cannot
  tell: it was made by an earlier version, or the two ids differ. In a terminal the upgrade
  asks instead. `--yes` alone never adopts. Check the container first: an upgrade sends it
  `GITHUB_TOKEN`, and with `--ssh` it gets root on the host.
- **If it fails halfway**, it lists what it created and how to remove it. Nothing is removed
  by itself.
- **`--uninstall`** shows what it will remove and asks. It destroys the container and deletes its
  token and SSH key. It refuses a container whose id it cannot match (add `--adopt --ctid <ctid>`,
  also for an install made by an earlier version and never upgraded since). The user `pocketpve@pve` and the role `PocketPVE` stay, because other
  installs may use them; `bash pve-setup.sh --remove` deletes them.

**Tailscale in the container** needs `/dev/net/tun`:

```sh
pct set <ctid> --dev0 /dev/net/tun && pct reboot <ctid>
pct enter <ctid>
curl -fsSL https://tailscale.com/install.sh | sh && tailscale up
tailscale serve --bg 8600
echo 'APP_ALLOWED_HOSTS=<machine>.<tailnet>.ts.net' >> /opt/pocketpve/.env && systemctl restart pocketpve
```

[Step 3](#step-3-https-and-your-phone) has the other ways to get HTTPS. The port stays open on
your LAN as plain HTTP; `HOST=127.0.0.1` in `/opt/pocketpve/.env` closes it.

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
| (none) | Least-privilege user, role and token. Running it again keeps the token and any privileges you added to the role. |
| `--strict` | The same without `Sys.Modify` (see [the table](#what-each-kind-of-token-can-do)). A strict role stays strict when you run the script again. |
| `--no-strict` | Add `Sys.Modify` to a strict role. |
| `--vm-monitor` | PVE 8 only: add `VM.Monitor`, to show VM addresses from the guest agent. It allows [much more](#what-each-kind-of-token-can-do). Give it on every run: without it the script takes `VM.Monitor` away. Not with `--strict` or `--root`. |
| `--root` | A `root@pam!pocketpve` token instead. Everything works, including node reboot/shutdown and creating or reconfiguring guests. The trade-off: whoever gets this token, or the PocketPVE password, controls the whole host. |
| `--rotate` | Replace the token with a new secret. The old one stops working immediately. |
| `--remove` | Delete the token and, in the default mode, the ACL entry, user and role. With `--root`: only the root token. |
| `--user`, `--role`, `--token-name` | Use other names. |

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

- **Image tags.** `latest` is the newest release, `1.2.3` and `1.2` are fixed versions, and
  `edge` follows `main`. To build it yourself: `docker build -t ghcr.io/ibnuh/pocketpve:latest .`
- **`data/`** holds the server's state ([what is in it](configuration.md#data-directory)) and
  your own files, such as a hosts file or an SSH key. It must be writable by uid 1000:
  `mkdir -p data && sudo chown 1000:1000 data`. File paths in `.env` are paths inside the
  container, such as `/data/hosts.json`.
- **Name resolution.** `.local` and some VPN names do not resolve inside Docker. Use the IP
  address in `PVE_URL` with `PVE_FINGERPRINT`, or map the name:

  ```yaml
      extra_hosts:
        - "pve.example.lan:192.0.2.10"
  ```
- **`PORT` and `HOST` in `.env` are ignored.** The server always listens on `0.0.0.0:8600`
  in the container, and `ports:` decides what is reachable.

### Option B: install script

On a fresh Debian 12/13 or Ubuntu 22.04+ container or VM, as root (or replace `bash`
with `sudo bash`):

```sh
curl -fsSL https://raw.githubusercontent.com/ibnuh/pocketpve/main/install.sh | bash
```

It asks for the values from step 1, shows the certificate fingerprint of the Proxmox host and
asks whether to trust it, and offers to generate the password. Everything goes into
`/opt/pocketpve`, with its own copy of Node.js and a hardened systemd service `pocketpve` that
can write only to `data/`. At the end it signs in and asks Proxmox for its version, so a wrong
token shows up at once. **Run it again to upgrade**; `.env` stays as it is.

It listens on `0.0.0.0`, which is plain HTTP on your LAN until you do step 3. With a proxy or
`tailscale serve` on the same machine, listen on this machine only:

```sh
curl -fsSL https://raw.githubusercontent.com/ibnuh/pocketpve/main/install.sh | bash -s -- --listen 127.0.0.1
```

`--docker` runs the container image instead, and `--local PATH` installs a checkout. `--help`
lists every flag and its environment variable.

For an unattended install, pass the secret and the password through the environment, not as
arguments (every user of the machine can read a command line):

```sh
export PVE_TOKEN_SECRET=xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx
export APP_PASSWORD=choose-a-long-password   # leave out to have one generated
bash install.sh --yes \
  --pve-url https://pve.example.lan:8006 \
  --token-id 'pocketpve@pve!pocketpve' \
  --fingerprint AA:BB:...
```

Without `--fingerprint` or `--ca-file`, `--yes` trusts whatever certificate the host presents.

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

For a checkout in `/opt/pocketpve/app` and a dedicated user
(`useradd --system --home-dir /opt/pocketpve/data --shell /usr/sbin/nologin pocketpve`),
adjust the paths, save this as `/etc/systemd/system/pocketpve.service`, then run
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

The service cannot see `/home` or `/root`, so the checkout, `node`, the hosts file and the SSH
key must live elsewhere, and it can write only to `DATA_DIR`. The service user must be able to
read `.env`. A port below 1024 also needs `AmbientCapabilities=CAP_NET_BIND_SERVICE` and
`CapabilityBoundingSet=CAP_NET_BIND_SERVICE`.

#### As a systemd user service

To run a checkout in your home directory as yourself, use
[deploy/pocketpve.service](../deploy/pocketpve.service). Set the working directory and the path
of `node` in it first; its comments say how.

```sh
mkdir -p ~/.config/systemd/user
cp deploy/pocketpve.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now pocketpve
loginctl enable-linger "$USER"      # keep it running when you are logged out
journalctl --user -u pocketpve -f
```

## Step 3: HTTPS and your phone

A phone installs the app, receives push and uses passkeys only over HTTPS, and it keeps the
password off the network in clear text.

**Tailscale** on the PocketPVE machine (set `HOST=127.0.0.1`, or `--listen 127.0.0.1`
with the install script, so the plain HTTP port is not reachable from the network):

```sh
tailscale serve --bg 8600                 # https://<machine>.<tailnet>.ts.net/
tailscale serve --bg --https=8443 8600    # or on another HTTPS port, if 443 is taken
tailscale serve status                    # what is served
```

The app is then at `https://<machine>.<tailnet>.ts.net/`, reachable only from your tailnet. Set
`APP_ALLOWED_HOSTS=<machine>.<tailnet>.ts.net` (with `:8443` if you used that port). Never use
`tailscale funnel`: that publishes PocketPVE to the internet. An unprivileged LXC container
needs [`/dev/net/tun`](#one-command-on-the-proxmox-host) passed through.

**A reverse proxy** must do three things:

- **forward websockets**, which the consoles use;
- **keep the `Host` header**, or send the public name as `X-Forwarded-Host`. Otherwise every
  change, the sign-in and the consoles answer `403`, while pages that only read still load;
- **send `X-Forwarded-Proto: https`**, so the session cookie is marked `Secure`.

When the proxy runs on another machine, PocketPVE has to listen where it can be reached
(`HOST=0.0.0.0`, or `POCKETPVE_BIND=0.0.0.0` with Docker), and the proxy's IP address goes into
`TRUSTED_PROXIES`. Without that its forwarded headers are ignored: all users share one login
rate limit, cookies lose `Secure` and consoles answer `403`.

With Docker this also applies to a proxy (or `tailscale serve`) on the same machine: the
container sees the Docker gateway as the client, so put its address in `TRUSTED_PROXIES` and
run `docker compose up -d`. To show the address:

```sh
docker inspect pocketpve -f '{{range .NetworkSettings.Networks}}{{.Gateway}}{{end}}'
```

It can change if the Compose network is removed and created again (`docker compose down`).

**Caddy** does all of this by itself:

```
pocketpve.example.lan {
    reverse_proxy 127.0.0.1:8600
}
```

For a name that exists only on your LAN, use `tls internal` (and install Caddy's root
certificate on the phone) or a DNS challenge.

**Nginx Proxy Manager**: add a proxy host with scheme `http`, PocketPVE's address and port
8600, and turn **Websockets Support** on. Do not add a custom `Host` header. On the SSL tab,
request a certificate (a DNS challenge works for LAN names) and turn on **Force SSL**.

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

Once HTTPS works, set `APP_ALLOWED_HOSTS=pocketpve.example.lan` so the server only answers to
that name; any other gets `421` (except the health check `/api/health`).

**Two addresses**, say a proxy name on the LAN and the Tailscale name: list both in
`APP_ALLOWED_HOSTS`. Passkeys belong to one name, so add a passkey on each name, and register an
OpenID Connect redirect URI for each address.

### Add it to the home screen

Open the HTTPS address on the phone and sign in, then:

- **iOS, Safari**: Share button, then "Add to Home Screen".
- **Android, Chrome**: menu (three dots), then "Install app" (or "Add to Home screen").

The phone still needs to be on the network that reaches PocketPVE (Wi-Fi, VPN, tailnet).

## Configuration reference

Every setting is in **[configuration.md](configuration.md)**, starting with
[the ones most people change](configuration.md#settings-most-people-change).
[.env.example](../.env.example) is a commented template. Keep values in `.env` unquoted and
free of spaces, `#`, `$`, quotes and backslashes.

### Several Proxmox hosts

One PocketPVE can manage several unrelated Proxmox installs, each with its own token. (A
cluster is one host: its nodes show up together, with a node picker.)

1. Run step 1 on each Proxmox host and keep each printed block.
2. Write a `hosts.json` as shown in [configuration.md](configuration.md#several-proxmox-hosts),
   one entry per host, and `chmod 600` it. It holds token secrets, like `.env`.
3. Put it where the server can read it, and set `HOSTS_FILE` in `.env`:
   - **Docker**: `data/hosts.json` next to the compose file, owned by uid 1000
     (`sudo install -T -o 1000 -g 1000 -m 600 hosts.json data/hosts.json`), and
     `HOSTS_FILE=/data/hosts.json`. A `caFile` in it is relative to the hosts file, so
     `data/pve-root-ca.pem` is `"caFile": "pve-root-ca.pem"`.
   - **Install script**: `/opt/pocketpve/data/hosts.json`, owned by `pocketpve`
     (`install -T -o pocketpve -g pocketpve -m 600 hosts.json /opt/pocketpve/data/hosts.json`), and
     `HOSTS_FILE=/opt/pocketpve/data/hosts.json`. The service cannot read `/home` or `/root`.
     To change it later, edit your copy and run `install` again: it replaces the file, where an
     editor run as root in the service's folder would follow a link put there.
   - **By hand**: anywhere the service user can read; `data/hosts.json` in the checkout
     with `HOSTS_FILE=./data/hosts.json` is simplest.
4. Empty the per-host lines in `.env` (`PVE_*`, `SSH_TARGET`, `SSH_PORT`,
   `PROTECTED_VMIDS`, `WOL_*`): the server refuses to start while both exist. Then restart.

The app then shows an all-hosts Home and a host switcher. One sign-in covers every host.
SSH features and Wake-on-LAN are set per host in the file (`sshTarget`, `wol`), and each
host's SSH target needs its own `known_hosts` entry.

## What each kind of token can do

A root token (`--root`) can do everything. For the others:

| | Default | `--strict` | Privileges to add |
|---|---|---|---|
| See everything: hosts, guests, storage, disks, network, tasks, logs, backups, cluster, HA and Ceph status | yes | yes | |
| Start, stop and reboot guests; snapshots; backups; consoles | yes | yes | |
| List pending updates, refresh the package lists, stop other users' tasks | yes | no | `Sys.Modify` |
| Create and edit backup jobs; apply or revert node network changes | yes | no | `Sys.Modify` |
| Delete a backup | perhaps | perhaps | `Datastore.Allocate` |
| Reboot or shut down the node | no | no | `Sys.PowerMgmt` |
| Create, clone, delete or restore guests | no | no | `VM.Allocate`, `VM.Clone`, `Datastore.Allocate`, `SDN.Use` for the bridge |
| Change options, tags, notes, CPU, memory, disks | no | no | `VM.Config.Options`, `VM.Config.CPU`, `VM.Config.Memory`, `VM.Config.Disk` |
| Change a guest's network or firewall | no | no | `VM.Config.Network` |
| Download ISOs, templates and OCI images | no | no | `Datastore.AllocateTemplate`, and `Sys.AccessNetwork` on the node |
| Migrate a guest | no | no | `VM.Migrate` |

Add the privileges for the features you use to the role:

```sh
pveum role modify PocketPVE --append --privs VM.Config.Options,VM.Config.CPU,VM.Config.Memory
```

Running `pve-setup.sh` again keeps them; `--remove` and a new run start over.

If one is missing, the action fails with Proxmox's own message, which names it: `Permission
check failed (/nodes/<node>, Sys.Modify)`. [features.md](features.md) lists what each screen
needs. What a token can read was checked on Proxmox VE 9.2; the rest follows Proxmox's
documented permissions and was not tried with every token.

`--strict` exists because `Sys.Modify`, which Proxmox requires just to list pending updates,
also allows changing the node's network, DNS and time.

On PVE 8, VM addresses from the guest agent need `VM.Monitor`, which the role does not have unless
you add it with `--vm-monitor`. It also lets the token run guest agent commands in VMs and, with
`Sys.Modify`, send any QEMU monitor command, which reaches files and commands on the host. PVE 9
has separate privileges and is not affected.

## SSH features: root shell and temperatures

Two things are not available through the Proxmox API with a token:

- **A root shell on the node.** Through the API a token only ever gets a `login:` prompt.
- **Temperatures** (`sensors -j`; needs `apt install lm-sensors` on the Proxmox host).

With `SSH_TARGET=root@pve.example.lan` PocketPVE does both over SSH, with a key. The same
connection serves the host's upgrade terminal, the reboot-required check and
[updates inside containers](features.md#updates-in-containers). Without it, the node console is
Proxmox's login prompt and everything else is unaffected.

**Think before enabling it**: anyone with the PocketPVE password then has a root shell
on the Proxmox host, however limited the API token is.

Use a key without a passphrase, and record the host's key: PocketPVE refuses unknown hosts.

**Install script (systemd).** The installer already created a key for the service user.

```sh
# on the PocketPVE machine: show the public key
runuser -u pocketpve -- cat /opt/pocketpve/data/.ssh/id_ed25519.pub
# on the Proxmox host: append that line to /root/.ssh/authorized_keys
# back on the PocketPVE machine:
ssh-keyscan pve.example.lan | runuser -u pocketpve -- tee -a /opt/pocketpve/data/.ssh/known_hosts >/dev/null
echo 'SSH_TARGET=root@pve.example.lan' >> /opt/pocketpve/.env
systemctl restart pocketpve
```

**Docker.** The image is configured to use `/data/ssh/id_ed25519` and
`/data/ssh/known_hosts` and to refuse hosts that are not listed there. With the container
running, make them from inside it (the data directory is the container's, so root should not
write into it):

```sh
docker compose exec -T pocketpve mkdir -p /data/ssh
docker compose exec -T pocketpve ssh-keygen -q -t ed25519 -N '' -C pocketpve -f /data/ssh/id_ed25519
docker compose exec -T pocketpve sh -c 'ssh-keyscan pve.example.lan > /data/ssh/known_hosts'
docker compose exec -T pocketpve cat /data/ssh/id_ed25519.pub
# append that line to /root/.ssh/authorized_keys on the Proxmox host
echo 'SSH_TARGET=root@pve.example.lan' >> .env
docker compose up -d
```

The host in `SSH_TARGET` must be spelled exactly as in `known_hosts`. Compare the
`ssh-keyscan` output with the host's real key if your network is not trusted
(`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` on the Proxmox host).

Do not run the container under another uid with `user:`: `ssh` refuses to run for a user that
does not exist in the image.

## Wake-on-LAN

PocketPVE can switch a powered-off or suspended host on. When a host does not answer, Home and
the host switcher show **Wake host**; Settings has **Send wake packet** for testing.

### 1. Turn it on in the host

**BIOS/UEFI.** Enable the option, usually called *Wake on LAN*, *Power On By PCI-E*,
*Resume by PME* or *Remote wake up*. Turn **ErP / EuP Ready** (deep power saving) off, or
the network card has no power when the machine is off. Many boards only wake from a soft
power-off (`shutdown`), not after the power was cut.

**Network card.** On the Proxmox host, use the physical card (`nic0`, `enp3s0`, `eno1`), not
the `vmbr0` bridge, which does not exist while the machine is off:

```sh
ip -br link                       # the physical NIC and its MAC address
ethtool nic0 | grep -i wake       # "Supports Wake-on: ...g" and "Wake-on: g" is what you want
ethtool -s nic0 wol g             # g = wake on magic packet; lasts until the next reboot
```

To keep it across reboots, add a line to the card's stanza in `/etc/network/interfaces`, then
run `ifreload -a`:

```
iface nic0 inet manual
        post-up /usr/sbin/ethtool -s nic0 wol g
```

### 2. Tell PocketPVE how to reach it

Routers and VPNs do not forward a wake packet, so it has to start on the host's own LAN.

**PocketPVE is on the same LAN**: set `WOL_MAC=AA:BB:CC:DD:EE:FF` and
`WOL_BROADCAST=192.168.1.255`, or in a hosts file:

```json
"wol": { "mac": "AA:BB:CC:DD:EE:FF", "broadcast": "192.168.1.255" }
```

Use the LAN's own broadcast address; the default `255.255.255.255` leaves only through the
default route. A Docker container on the default bridge network cannot reach the LAN this way:
use `network_mode: host` or a relay.

**The host is at another site**: pick an always-on machine on that LAN that PocketPVE can SSH
into with a key (a Raspberry Pi, a NAS, another Proxmox host) and let it send the packet. Set
`WOL_MAC`, `WOL_VIA=pi@pi.example.lan` and, if needed, `WOL_INTERFACE`, or:

```json
"wol": { "mac": "AA:BB:CC:DD:EE:FF", "via": "pi@pi.example.lan", "interface": "eth0" }
```

Set up the key and `known_hosts` as for [the SSH features](#ssh-features-root-shell-and-temperatures).
The relay uses `etherwake` (needs root and an interface), `wakeonlan` or `python3`, whichever it
has. To see whether the packet arrives, run `tcpdump -ni <nic> udp port 9 or ether proto 0x0842`
on another machine on that LAN while you tap **Send wake packet**.

## Alerts and push notifications

The server checks every host once a minute and opens an alert for:

- a guest that stopped by itself, or a failed task or backup;
- storage at 90 % (warning) or 95 % (critical), or forecast to fill up soon;
- a disk whose SMART health is not PASSED or whose bad sector counts rise;
- a temperature at the sensor's limit (needs `SSH_TARGET`), or a pending reboot;
- Proxmox not answering for more than 3 checks.

Each alert is sent once when it opens, and again only if it becomes critical. Thresholds are in
Settings > Alert rules; an alert can be acknowledged, snoozed, dismissed or muted.

**Push on a phone**: Settings > Notifications > Enable notifications, on each device. It needs
HTTPS, and on iPhone and iPad the app added to the Home Screen (iOS 16.4 or later). The server
needs outbound HTTPS to the browser vendors' push services. "Send test" checks the whole path.

### Notification channels

Browser push is easy to lose: clearing the browser's data drops it. The server can also send
every alert itself, to several channels at once (Settings > Notifications > Channels). Each has
its own minimum severity and a **Send test** button. Set **App address** to the URL you open
PocketPVE at, so messages link to the alert.

Addresses must be `https://`; turn on **On my LAN** for an `http://` server on a private
address. Loopback and link-local addresses are refused, and redirects are not followed.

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

**Daily summary** (optional): one message a day with open alerts, failed backups, storage
filling up and SMART warnings, or "All good".

**Quiet hours** (optional, Settings > Notifications): between a start and an end time, in the
server's time zone, only critical alerts are sent. The others arrive as one message when the
window ends. Agent approval and token notices and the daily summary are not held.

### Outage ping

PocketPVE often runs on the host it watches, so when that host dies nothing is left to tell
you. Turn on **Outage ping** (Settings > Notifications) with the URL of a monitor that runs
**somewhere else**: a check on [healthchecks.io](https://healthchecks.io), or a push monitor in
an Uptime Kuma on another machine. PocketPVE requests it about once a minute, and the monitor
alerts you when the requests stop. Allow a few minutes of grace there, so a restart does not
page you.

## Passkeys and two-factor sign-in

Both are optional and set up in Settings > Security.

- **Passkeys** sign you in with face, fingerprint or the screen lock. They need `https://` and
  a host name, not an IP address, and belong to the address they were made on: with two host names,
  add one on each. A browser keeps one passkey per name, so for another port of the same name (also
  after moving ports), list every address you use in `APP_ALLOWED_HOSTS`, with that `host:port`.
- **Authenticator app (TOTP).** Scan the QR code and confirm one code. You get 10 recovery
  codes, shown once. From then on a password sign-in also needs a code; a passkey does not.
- **`AUTH_REQUIRE_2FA=1`** turns off signing in with the password alone once a passkey or TOTP
  exists. It counts for every address, so set up TOTP, or a passkey that works on each address, first.
- Once the password alone no longer signs in, changing passkeys or codes also asks you to
  verify it is you (passkey, code or recovery code, or your identity provider).

Both are stored in `DATA_DIR/auth.json`. Whoever can read that file can make codes, so protect
it like `.env`. Adding or removing a passkey or codes does not sign anyone out; to do that, use
**Sign out other devices** in Settings > Security, or change `SESSION_SECRET`. Changing `AUTH_REQUIRE_2FA` or an `OIDC_*` access setting does,
at the next start.

**Locked out** (lost phone, or no passkey for this address): stop PocketPVE, delete
`DATA_DIR/auth.json` and start it again. The password alone then signs in, and every passkey
and TOTP is gone. Deleting the file while the server runs has no effect.

## OpenID Connect sign-in

PocketPVE can sign you in through your own identity provider (Authentik, Keycloak,
Authelia, Pocket ID, Zitadel...), next to the password and passkeys. `OIDC_ONLY=1` turns the
password off.

1. **Register a client** at the provider: a confidential web client with the Authorization Code
   flow, scopes `openid profile email`, and ID tokens signed with RS256 or ES256. Tokens signed
   with the client secret (HS256) are refused.
2. **Add the redirect URI** for each address you open PocketPVE on:
   `https://pocketpve.example.lan/api/auth/oidc/callback`. Settings > Security shows the one for
   the address you are on. The addresses must be in `APP_ALLOWED_HOSTS`; to allow only one, set
   `OIDC_REDIRECT_URI`.
3. **Say who may come in**, with at least one of `OIDC_ALLOWED_SUBJECTS`, `OIDC_ALLOWED_EMAILS`
   (only when the provider marks them verified) or `OIDC_ALLOWED_GROUPS`. The server refuses to
   start without one, because otherwise anyone with an account at your provider could come in.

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

**Authelia, Pocket ID and others** work the same way: the issuer is the provider's base URL,
with PKCE S256 and `client_secret_basic` (or `none` for a public client).

With OIDC and the app lock, open PocketPVE on one address and set `OIDC_REDIRECT_URI`, because
the app lock is kept per address. Actions that need a fresh check ask the provider when the
login was; a provider that does not say (Google) is trusted at every sign-in.

If sign-in fails, the server log says why (`OIDC signin refused: ...`). Signing out of
PocketPVE does not sign you out at the provider.
The provider has to vouch for you at least every 30 days (a sign-in or unlock through it), or
your session and passkeys stop working until you do.

### App lock

Settings > Security > App lock, per device: lock after 1, 5, 15 or 60 minutes without use, or
right away with "Lock now". Unlock with a passkey, the password or a fresh OpenID Connect
sign-in. The server enforces it, so a locked session gets nothing from the API or the consoles.
While any device has it on, every OpenID Connect sign-in asks the provider for a fresh login.

## Backing up DATA_DIR

`DATA_DIR` and `.env` are all PocketPVE has: `/opt/pocketpve/data` with the install script,
`data/` next to the compose file with Docker. [What each file holds](configuration.md#data-directory).
Both contain secrets, so keep the backup encrypted or on a machine you trust as much as the
Proxmox host. If PocketPVE runs in a Proxmox guest, the guest's normal backup covers it.

```sh
# install script
systemctl stop pocketpve
tar -C /opt/pocketpve -czf pocketpve-backup.tgz .env data
systemctl start pocketpve
# Docker, in the directory with docker-compose.yml
docker compose stop && tar -czf pocketpve-backup.tgz .env data && docker compose start
```

To restore, or to move to a new machine: install PocketPVE there, stop it, unpack the archive
over the install directory, fix the owner (`chown -R pocketpve: /opt/pocketpve/data`, or
`chown -R 1000:1000 data` for Docker) and start it. Passkeys work only on the host name they
were made for.

## Upgrading

Back up first (above), and read [CHANGELOG.md](../CHANGELOG.md) for settings that changed.

- **One-command install or install script**: run it again. `.env` and `data/` are kept.
- **Docker**: `docker compose pull && docker compose up -d`.
- **By hand**: `git pull && pnpm install --frozen-lockfile && pnpm build`, then restart the
  service.

## Uninstalling

- **One-command install**: `bash pve-install.sh --uninstall` on the Proxmox host.
- **Install script**: `bash install.sh --uninstall`. Removes the service, the install directory
  with `.env` and the SSH key, and the `pocketpve` user. Packages from apt stay. If you installed
  with `--dir`, give the same `--dir` here (and when upgrading).
- **Docker**: `docker compose down`, then delete the directory.
- **On the Proxmox host**, delete the token, user and role (add `--root` for a root token), and
  remove PocketPVE's key from `/root/.ssh/authorized_keys` if you enabled the SSH features:

  ```sh
  curl -fsSL https://raw.githubusercontent.com/ibnuh/pocketpve/main/scripts/pve-setup.sh | bash -s -- --remove
  ```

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

**"Permission check failed (...)", HTTP 403.** The token works but its role lacks the
privilege named in the message. See [the table](#what-each-kind-of-token-can-do); add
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
address; wait for the time in the `Retry-After` header. Ten wrong authenticator codes from all
addresses together within 15 minutes also stop authenticator codes for a while: sign in with a
recovery code or a passkey instead, and change the password, because whoever sent them knew it. The client address is taken from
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
nesting feature (Options > Features in the Proxmox UI).

**Where are the logs?** `journalctl -u pocketpve -f` (install script or system unit),
`journalctl --user -u pocketpve -f` (user unit) or `docker compose logs -f`.
