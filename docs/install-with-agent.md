# Installing PocketPVE with an AI agent

This file is written for an AI agent (Claude Code, Codex, a homelab bot with shell access)
that installs PocketPVE for a person. It is the same procedure as
[install.md](install.md), as numbered steps with the decisions spelled out. People can read it too. Each command matches
the scripts it calls, but the procedure as a whole has **not been run end to end by an agent**
yet; report anything that does not work.

## Rules for the agent

1. **Never show a secret in the chat.** That covers the API token secret, `APP_PASSWORD`,
   `SESSION_SECRET`, TOTP secrets, private keys and the contents of `.env` or a hosts file. Keep them in
   files with mode 600 or in environment variables of the command that needs them. Tell the
   person *where* a secret is stored, never what it is.
2. **Never expose port 8600 to the internet.** No port forward, no public reverse proxy, no
   `tailscale funnel`. PocketPVE can stop guests and open root shells; it belongs on a LAN, a VPN
   or a tailnet.
3. **Stop and ask before anything destructive or hard to undo**: creating or destroying a
   container or VM, `pve-setup.sh --rotate` or `--remove`, `install.sh --uninstall`, overwriting
   an existing `.env`, editing `authorized_keys`, changing a firewall or `tailscale serve` config
   that already exists.
4. **Do not install on the Proxmox host itself.** `install.sh` refuses to, and it is bad
   practice. The Proxmox host only runs `scripts/pve-setup.sh`.
5. Follow the steps in order. If a command fails, show the person the error line (without
   secrets), explain it, and stop. Do not improvise workarounds that weaken security, such as
   `PVE_INSECURE=1`, a root token "to make it work", or listening on `0.0.0.0` behind a
   public address.

## Preconditions

- A Proxmox VE 9 host (PVE 8 probably works but is untested), and root on it, either through
  the agent's own SSH access or by giving the person commands to paste.
- A separate Linux machine for PocketPVE that reaches the Proxmox API on port 8006: a
  Debian 12/13 or Ubuntu 22.04+ VM or LXC container (1 core, 512 MB to 1 GB RAM, 4 GB disk),
  or any Linux box with Docker and the Compose plugin. It can be created in step 2.
- `curl` and `openssl` on the machines the agent runs commands on.

## Step 0: ask the person

Ask these questions, all at once, and wait for the answers. Suggest the default in brackets.

1. **Proxmox host.** Its address (IP or name) and how you can run commands there: SSH as
   root (`root@<host>`), you are running on the host, or the person pastes commands for you.
2. **Where PocketPVE runs.**
   - (a) An existing Debian/Ubuntu VM or LXC: native install with `install.sh` (default);
   - (b) an existing Linux box with Docker: `install.sh --docker`;
   - (c) a new LXC container on the Proxmox host, which you create and then use as (a).
     Ask for its VMID (or use the next free one), storage, bridge and network settings.
     If you can run commands on the Proxmox host, `scripts/pve-install.sh` does steps 1 to 4
     for this choice in one go; see "Shortcut for choice (c)" below.
3. **How they will open it.**
   - Tailscale on the PocketPVE machine with `tailscale serve` (default; HTTPS with no
     further setup);
   - a reverse proxy they already run (Caddy, nginx, Nginx Proxy Manager): ask for the
     public name, and whether the proxy runs on the PocketPVE machine or elsewhere (then its IP);
   - plain HTTP on the LAN only. The app then cannot be installed on a phone, and the
     password crosses the network in clear text. Say so.
4. **Protected guests.** Which VMIDs PocketPVE must never stop, change or delete. Always
   include the VM or container PocketPVE itself runs in. Suggest the router/firewall VM, DNS
   and NAS guests if the person has them.
5. **SSH features (optional).** Should PocketPVE get a root shell on the node and read
   temperatures over SSH? It is useful, but anyone with the PocketPVE password then has root
   on the host. Default: no.

## Shortcut for choice (c): one command on the Proxmox host

`scripts/pve-install.sh` creates a per-container token (`pocketpve@pve!pocketpve-<ctid>`),
an unprivileged Debian 13 container and the install, and passes the secrets into the
container without printing them ([details and flags](install.md#one-command-on-the-proxmox-host)).
After the person agrees to the container settings, run on the Proxmox host as root, with
the output in a private file because it contains the generated password:

```sh
umask 077
bash -c "$(curl -fsSL https://raw.githubusercontent.com/ibnuh/pocketpve/main/scripts/pve-install.sh)" \
  _ --yes --ctid <vmid> [--storage <storage>] [--bridge <bridge>] [--ssh] > /root/pocketpve-install.txt 2>&1
grep -v '^  Password' /root/pocketpve-install.txt     # safe to show
```

Tell the person the password is on the `Password` line of `/root/pocketpve-install.txt` on the
Proxmox host and to delete the file once it is saved. Pass `--ssh` only if they chose the SSH
features in step 0. Protected guests other than the container itself (which is added
automatically) go into `/opt/pocketpve/.env` in the container afterwards. Then continue with
step 5.

## Step 1: create the API token on the Proxmox host

Run on the **Proxmox host** as root. Capture the output in a private file instead of
printing it:

```sh
umask 077
curl -fsSL https://raw.githubusercontent.com/ibnuh/pocketpve/main/scripts/pve-setup.sh \
  | bash > /root/pocketpve-token.txt
grep -E '^PVE_(URL|TOKEN_ID|FINGERPRINT)=' /root/pocketpve-token.txt   # safe to show
```

- This creates the least-privilege user `pocketpve@pve`, role `PocketPVE` and token
  `pocketpve@pve!pocketpve`. Do not use `--root` unless the person asks for it after you have
  explained the trade-off (whoever holds that token or the PocketPVE password controls the
  host). `--strict` drops `Sys.Modify` and with it the pending-updates list.
- If the token already exists, the script keeps it and the secret line reads
  `<unchanged: ...>`. Ask before running it again with `--rotate`, which invalidates the old
  secret at once.
- The token's privileges: [what each kind of token can do](install.md#what-each-kind-of-token-can-do).

Move the four lines to the PocketPVE machine without displaying them, for example from
the PocketPVE machine:

```sh
umask 077
ssh root@<proxmox-host> "grep -E '^PVE_' /root/pocketpve-token.txt" > /root/pocketpve-token.env
ssh root@<proxmox-host> "shred -u /root/pocketpve-token.txt"
```

`PVE_URL` uses the host's own name (`hostname -f`). If the PocketPVE machine cannot resolve
it, replace it with the host's IP address in `/root/pocketpve-token.env` (the fingerprint
pin works with any address).

## Step 2 (only for choice c): create an LXC container for PocketPVE

Ask first. Then on the Proxmox host, with the values the person gave you:

```sh
pveam update
pveam available --section system | grep debian-13      # pick the newest standard template
pveam download local <template-file>
pct create <vmid> local:vztmpl/<template-file> \
  --hostname pocketpve --unprivileged 1 --features nesting=1 \
  --cores 1 --memory 1024 --rootfs <storage>:4 \
  --net0 name=eth0,bridge=<bridge>,ip=dhcp --onboot 1 --start 1
```

Add `<vmid>` to the protected guests. Run the next steps inside it (`pct enter <vmid>`, or
SSH once the person has set it up).

## Step 3: install PocketPVE

On the **PocketPVE machine** as root. Generate the login password into the environment of
the installer only; the installer writes it to `.env` (`root:pocketpve` mode 640 for a native
install, so the service user can read it; mode 600 with `--docker`) and, because it was given,
does not print it. It generates `SESSION_SECRET` itself.

```sh
set -a; . /root/pocketpve-token.env; set +a          # PVE_URL, PVE_TOKEN_ID, PVE_TOKEN_SECRET, PVE_FINGERPRINT
export APP_PASSWORD="$(openssl rand -hex 16)"
export PROTECTED_VMIDS=<comma list from step 0>
# optional, from step 0: export SSH_TARGET=root@<proxmox-host>
# with a reverse proxy: export APP_ALLOWED_HOSTS=<public name>

curl -fsSL https://raw.githubusercontent.com/ibnuh/pocketpve/main/install.sh \
  | bash -s -- --yes --listen <listen>                # add --docker for choice (b)
unset APP_PASSWORD PVE_TOKEN_SECRET
shred -u /root/pocketpve-token.env
```

- `<listen>` is `127.0.0.1` when HTTPS comes from `tailscale serve` or a proxy on this
  machine, and `0.0.0.0` when a proxy on another machine or LAN-only access needs to reach it.
- `--yes` never asks. Because `PVE_FINGERPRINT` is set, it pins that certificate instead
  of trusting whatever the host presents.
- The installer logs in and asks Proxmox for its version through PocketPVE. "Connected to
  Proxmox VE 9.x" means the token and certificate pin work.
- Files: native install in `/opt/pocketpve` (`.env` owned `root:pocketpve` with mode 640, so
  the `pocketpve` service user can read it; `data/`; the service `pocketpve`); `--docker`
  writes `docker-compose.yml`, `.env` (mode 600) and `data/` into `/opt/pocketpve` too.
- `--docker` pulls `ghcr.io/ibnuh/pocketpve:edge` (the `main` branch); `--docker --local
  <checkout>` builds the image from a checkout instead.

## Step 4: SSH features (only if chosen)

Native install: the installer created a key for the service user. Ask before touching the
Proxmox host's `authorized_keys`, then:

```sh
cat /opt/pocketpve/data/.ssh/id_ed25519.pub     # a public key: fine to show
# on the Proxmox host: append that line to /root/.ssh/authorized_keys
ssh-keyscan <proxmox-host> >> /opt/pocketpve/data/.ssh/known_hosts
systemctl restart pocketpve
```

`SSH_TARGET` must name the host exactly as it appears in `known_hosts`. For Docker, see
[SSH features](install.md#ssh-features-root-shell-and-temperatures).

## Step 5: HTTPS

- **Tailscale** (PocketPVE listening on `127.0.0.1`): install and log in to Tailscale if
  needed (the person approves the login link), then

  ```sh
  tailscale serve --bg 8600
  tailscale status --json | sed -n 's/.*"DNSName": *"\([^"]*\)\.".*/\1/p' | head -n1
  ```

  The second line prints the machine's name, `<machine>.<tailnet>.ts.net`. Never use
  `tailscale funnel`.
- **Reverse proxy**: give the person the settings from
  [step 3 of the install guide](install.md#step-3-https-and-your-phone). It must forward
  websockets and keep the `Host` header. If it runs on another machine, add its IP to
  `TRUSTED_PROXIES`.

Then pin the name: add `APP_ALLOWED_HOSTS=<name>` to `/opt/pocketpve/.env` (keep its owner
and mode: `root:pocketpve` 640 for a native install, 600 for Docker) and restart
(`systemctl restart pocketpve`, or `docker compose up -d` in `/opt/pocketpve`).

## Step 6: verify

```sh
curl -fsS http://127.0.0.1:8600/api/health                    # {"ok":true}
pw="$(sed -n 's/^APP_PASSWORD=//p' /opt/pocketpve/.env)"
printf '{"password":"%s"}' "$pw" | curl -sS -o /dev/null -w '%{http_code}\n' \
  -H 'Content-Type: application/json' -H 'X-Requested-With: pocketpve' \
  -H 'Host: <name in APP_ALLOWED_HOSTS, if set>' \
  --data @- http://127.0.0.1:8600/api/auth/login              # 200
unset pw
```

The password goes through stdin, so it never appears in the process list. A `429` means five
failed attempts: wait five minutes. If something fails, check the troubleshooting section
of [install.md](install.md#troubleshooting) and `journalctl -u pocketpve -n 50` (or
`docker compose logs`).

## Step 7: hand over

Tell the person:

- the address (`https://<name>/`);
- that the password is `APP_PASSWORD` in `/opt/pocketpve/.env` on the PocketPVE machine,
  readable by root only (and, for a native install, the `pocketpve` service user)
  (`sudo grep APP_PASSWORD /opt/pocketpve/.env`). Suggest moving it to
  their password manager;
- which guests are protected, and whether the SSH features are on;
- next steps in the app: "Add to Home Screen" on the phone, then Settings > Security for a
  passkey or an authenticator app, and Settings > Notifications for push alerts;
- that `/opt/pocketpve/data` holds state worth backing up
  ([backing up DATA_DIR](install.md#backing-up-data_dir)).

## Rollback

Ask before each step.

- Remove PocketPVE: `bash install.sh --uninstall --yes` on the PocketPVE machine (download
  the script first). It removes the service or containers, `/opt/pocketpve` with `.env` and the
  SSH key, and the `pocketpve` user.
- Remove the token: on the Proxmox host,
  `curl -fsSL https://raw.githubusercontent.com/ibnuh/pocketpve/main/scripts/pve-setup.sh | bash -s -- --remove`.
- Remove the key line from `/root/.ssh/authorized_keys` on the Proxmox host if step 4 ran.
- Stop serving: `tailscale serve reset` (this clears every `serve` setting on that machine,
  so check `tailscale serve status` first).
- Destroy the container from step 2 only if you created it and the person confirms:
  `pct stop <vmid> && pct destroy <vmid>`.
