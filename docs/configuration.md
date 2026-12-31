# Configuration reference

Every PocketPVE setting is an environment variable. `pnpm start`, the install script's
service and Compose's `env_file` all read them from `.env`; [.env.example](../.env.example)
is a commented template. The server checks the whole configuration at start, refuses to
start when anything is wrong, and lists every problem at once.

For the switches, `1`, `true`, `yes` and `on` count as on, `0`, `false`, `no` and `off` (or nothing)
as off, in any case. Any other value stops the start, quotes that `docker run --env-file` kept
included: a guard you turned on is never quietly off.

- [Settings most people change](#settings-most-people-change)
- [Proxmox connection](#proxmox-connection) · [Certificate trust](#certificate-trust)
- [Sign-in](#sign-in) · [OpenID Connect](#openid-connect)
- [Listening and reverse proxies](#listening-and-reverse-proxies)
- [Safety switches](#safety-switches)
- [SSH features](#ssh-features) · [Wake-on-LAN](#wake-on-lan)
- [Several Proxmox hosts (`HOSTS_FILE`)](#several-proxmox-hosts)
- [Data directory (`DATA_DIR`)](#data-directory)
- [Variables outside the server](#variables-outside-the-server)
- [How `.env` is parsed](#how-env-is-parsed)

## Settings most people change

Beyond the four `PVE_*` lines, `APP_PASSWORD` and `SESSION_SECRET`:

| Variable | Why |
|---|---|
| `APP_ALLOWED_HOSTS` | The name you open PocketPVE under; anything else gets `421` |
| `PROTECTED_VMIDS` | Guests the server will never stop or change, starting with the one PocketPVE runs in |
| `TRUSTED_PROXIES` | Your reverse proxy's IP, when it runs on another machine; with Docker also a proxy on the same machine (the Docker gateway) |
| `SSH_TARGET` | `root@<host>` for a real host shell, temperatures, the upgrade terminal and the reboot check |
| `HOSTS_FILE` | [Several Proxmox hosts](#several-proxmox-hosts) |
| `READ_ONLY` | No changes and no consoles at all |
| `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_ALLOWED_*` | Sign in through your identity provider |
| `DATA_DIR` | Where alerts, notification channels, passkeys and the activity log are kept (`./data`, `/data` in the image); [back it up](install.md#backing-up-data_dir) |

## Proxmox connection

| Variable | Required | Default | Meaning |
|---|---|---|---|
| `PVE_URL` | yes | | `https://host:port` of the Proxmox API. Scheme, host and port only; must be `https` |
| `PVE_TOKEN_ID` | yes | | API token id, `user@realm!tokenname` |
| `PVE_TOKEN_SECRET` | yes | | The token secret |
| `PVE_FINGERPRINT` | one of these, recommended | | SHA-256 fingerprint of the Proxmox certificate: `AA:BB:...`, plain hex or with a `sha256:` prefix. Wins when both are set |
| `PVE_CA_FILE` | | | Path to a PEM file with the CA that signed the Proxmox certificate, e.g. a copy of `/etc/pve/pve-root-ca.pem` |
| `PVE_INSECURE` | | off | Turns certificate verification off when neither of the two above is set. A last resort: anyone on the network path could read the token. The server prints a warning at start |

### Certificate trust

In order of preference for a default Proxmox install:

1. **`PVE_CA_FILE`**: a copy of `/etc/pve/pve-root-ca.pem`. Survives renewals of the node
   certificate. The host in `PVE_URL` must be a name or IP address the certificate was
   issued for: the node's host name, its FQDN and the addresses it had when the
   certificate was created. `scripts/pve-setup.sh` prints them.
2. **`PVE_FINGERPRINT`**: pins the exact certificate; any address works in `PVE_URL`.
   Has to be updated when the node certificate is renewed. This is what the install
   script sets up, because a Proxmox host presents only its own certificate and not the
   CA, so the CA cannot be fetched over the network.
3. **Neither**: the system certificate store is used. Right when the node has a
   certificate from a public CA (ACME).

## Sign-in

| Variable | Required | Default | Meaning |
|---|---|---|---|
| `APP_PASSWORD` | yes | | The login password, at least 12 characters. Changing it signs every session out |
| `SESSION_SECRET` | yes | | Signs the session cookie. At least 32 random characters (`openssl rand -hex 32`), not the same as the password. Changing it signs every session out |
| `AUTH_REQUIRE_2FA` | | off | Once a passkey or TOTP exists, the password alone no longer signs in. The rule is global: a passkey made on one address also turns the password-only sign-in off on another. See [passkeys and two-factor sign-in](install.md#passkeys-and-two-factor-sign-in) |

Passkeys, authenticator codes (TOTP) and the app lock have no variables: they are set up
in the app (Settings > Security) and stored in `DATA_DIR/auth.json`.

### OpenID Connect

Optional. Setting `OIDC_ISSUER` turns it on; [the install guide](install.md#openid-connect-sign-in)
has provider walk-throughs.

| Variable | Required | Default | Meaning |
|---|---|---|---|
| `OIDC_ISSUER` | | | The provider's issuer URL, exactly as its discovery document says (Authentik: with the trailing `/`) |
| `OIDC_CLIENT_ID` | with OIDC | | The client id registered at the provider |
| `OIDC_CLIENT_SECRET` | | | Its secret; empty for a public client (PKCE only) |
| `OIDC_REDIRECT_URI` | | derived | Empty: `https://<address in use>/api/auth/oidc/callback`, which needs `APP_ALLOWED_HOSTS`. Set it to allow only one address; a sign-in started elsewhere is sent there first |
| `OIDC_SCOPES` | | `openid profile email` | Scopes, separated by commas or spaces; must include `openid`. Add `groups` where the provider needs it |
| `OIDC_ALLOWED_SUBJECTS` | at least one of these three | | Comma list of the provider's stable user ids (`sub`) |
| `OIDC_ALLOWED_EMAILS` | | | Comma list of e-mail addresses; counted only when the provider marks them verified |
| `OIDC_ALLOWED_GROUPS` | | | Comma list of groups, read from the claim below |
| `OIDC_GROUPS_CLAIM` | | `groups` | The claim that lists the user's groups |
| `OIDC_NAME` | | the issuer's host name | Shown on the button: "Sign in with ..." |
| `OIDC_ONLY` | | off | Turns password sign-in (and password unlock) off; OIDC and passkeys remain. Needs `OIDC_ISSUER` |

A sign-in lasts 30 days from the last use. With OpenID Connect, its users' sessions and passkeys
also need the provider's word (a sign-in or unlock through it) within the last 30 days.

Changing who may sign in or how (the issuer, client id, allow lists, groups claim, `OIDC_ONLY`
or `AUTH_REQUIRE_2FA`) signs every session out at the next start.

Any one matching rule lets a user in. Without a rule the server refuses to start, so an
open provider can never let all of its users in. Setting other `OIDC_*` variables without
`OIDC_ISSUER` is an error too.

## Listening and reverse proxies

| Variable | Required | Default | Meaning |
|---|---|---|---|
| `PORT` | | `8600` | Listen port |
| `HOST` | | `127.0.0.1` | Listen address. `0.0.0.0` for all interfaces; the container image and the install script set it |
| `APP_ALLOWED_HOSTS` | | any | Comma list of `host` or `host:port` the app answers to. Other `Host` headers get `421` (DNS-rebinding protection), except `/api/health`. Required for OIDC without `OIDC_REDIRECT_URI`, and it limits the names passkeys can be made for. A passkey added on one port works on another only when that `host:port` is listed. List every address you use, not only that one |
| `TRUSTED_PROXIES` | | none | Comma list of reverse-proxy IP addresses (e.g. Nginx Proxy Manager on another machine; with Docker and a proxy on the same machine, the Docker gateway) whose `X-Forwarded-For`, `X-Forwarded-Proto` and `X-Forwarded-Host` headers are trusted (for rate limits, `Secure` cookies, HSTS, OIDC redirect URIs and console origins). Loopback is always trusted |
| `STATIC_DIR` | | `dist/` next to the server | Directory of the built frontend |

## Safety switches

| Variable | Required | Default | Meaning |
|---|---|---|---|
| `READ_ONLY` | | off | Refuses every change, host power and Wake-on-LAN included, and every console. Alert settings and push subscriptions still change, because they change PocketPVE, not Proxmox |
| `PROTECTED_VMIDS` | | none | Comma list of VMIDs the server will not stop, reconfigure, delete, roll back, restore over or migrate. Taking a snapshot, cloning into a new id and opening a console stay allowed. List the guest PocketPVE runs in |
| `ALLOW_ACCESS_WRITES` | | off | Lets changes to Proxmox users, tokens, ACLs and realms (`access/`) through the proxy. PocketPVE itself never needs them |

## SSH features

| Variable | Required | Default | Meaning |
|---|---|---|---|
| `SSH_TARGET` | | none | `user@host` reached with key authentication and no passphrase prompt. Enables the real node shell, host temperatures, the reboot-required check, the upgrade terminal and the lm-sensors install. Anyone with the app password then has a shell on the host as this user |
| `SSH_PORT` | | 22 | SSH port for `SSH_TARGET` |

Setup steps: [SSH features](install.md#ssh-features-root-shell-and-temperatures).

## Wake-on-LAN

| Variable | Required | Default | Meaning |
|---|---|---|---|
| `WOL_MAC` | | none | MAC address of the host's physical network card (not a bridge's); turns Wake-on-LAN on |
| `WOL_BROADCAST` | | `255.255.255.255` | IPv4 address the magic packet goes to from this machine, normally the LAN's broadcast address |
| `WOL_PORT` | | 9 | UDP port for that packet |
| `WOL_VIA` | | none | `user@host` of an always-on machine on the host's LAN that sends the packet over SSH instead. Not combined with `WOL_BROADCAST` or `WOL_PORT` |
| `WOL_INTERFACE` | | the relay's default route | Network interface on the `WOL_VIA` machine |

Setup steps: [Wake-on-LAN](install.md#wake-on-lan).

## Several Proxmox hosts

| Variable | Required | Default | Meaning |
|---|---|---|---|
| `HOSTS_FILE` | | none | JSON file listing several separate Proxmox installs. Replaces the per-host variables above |

One PocketPVE can manage several unrelated Proxmox VE installs, each with its own API
token. A cluster is one host: its nodes already show up together. Create the token on each
host as in [step 1 of the install guide](install.md#step-1-create-the-api-token), then list
the hosts:

```json
[
  {
    "id": "home",
    "name": "Home lab",
    "url": "https://pve.example.lan:8006",
    "tokenId": "pocketpve@pve!pocketpve",
    "tokenSecret": "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx",
    "caFile": "pve-root-ca.pem",
    "sshTarget": "root@pve.example.lan",
    "protectedVmids": [100],
    "wol": { "mac": "AA:BB:CC:DD:EE:FF", "broadcast": "10.20.0.255" }
  },
  {
    "id": "office",
    "name": "Office",
    "url": "https://10.20.0.5:8006",
    "tokenId": "pocketpve@pve!pocketpve",
    "tokenSecret": "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx",
    "fingerprint": "AA:BB:..."
  }
]
```

| Key | Required | Same as |
|---|---|---|
| `id` | yes | 1 to 32 lower-case letters, digits, `-` or `_`, starting with a letter or digit; unique. Keep it stable: phones store it |
| `name` | | Shown in the host switcher; default the host name in `url` |
| `url`, `tokenId`, `tokenSecret` | yes | `PVE_URL`, `PVE_TOKEN_ID`, `PVE_TOKEN_SECRET` |
| `fingerprint`, `caFile`, `insecure` | | `PVE_FINGERPRINT`, `PVE_CA_FILE` (relative to the hosts file), `PVE_INSECURE` (`true`) |
| `sshTarget`, `sshPort` | | `SSH_TARGET`, `SSH_PORT` |
| `protectedVmids` | | `PROTECTED_VMIDS`, as a list: `[100, 101]` |
| `wol` | | `WOL_*`, as an object: `{ "mac", "broadcast"?, "port"? }` or `{ "mac", "via", "interface"? }` |

- With `HOSTS_FILE` set, the per-host variables (`PVE_*`, `SSH_TARGET`, `SSH_PORT`,
  `PROTECTED_VMIDS`, `WOL_*`) must be empty; the server refuses to start otherwise, so a
  protected guest cannot lose its protection by sitting in the wrong place.
  `APP_PASSWORD`, `READ_ONLY` and everything else stay in `.env` and apply to every host.
- Unknown keys are an error too (a misspelt `protectedVmids` would otherwise drop it
  silently). Errors name the host and the key, never a secret.
- The file holds token secrets: `chmod 600` it, like `.env`, and make it readable by the
  user the server runs as. Where to put it for each install method:
  [the install guide](install.md#several-proxmox-hosts).
- The app shows a host switcher (Home header and Settings) and an all-hosts Home once there
  are two or more hosts. One sign-in covers every host. The selected host is kept per
  device; a link with `?host=<id>` selects that host.
- Without `HOSTS_FILE`, the `.env` settings make a single host with the id `default`.

## Data directory

| Variable | Required | Default | Meaning |
|---|---|---|---|
| `DATA_DIR` | | `./data` (`/data` in the image, `<dir>/data` with the install script) | Writable directory for the server's own state |
| `ACTIVITY_LOG` | | on | `0` (or `false`, `no`, `off`) turns the activity log off |
| `VAPID_SUBJECT` | | `https://github.com/ibnuh/pocketpve` | Contact sent to the push services with each notification: an `https://` URL (not localhost) or a `mailto:` address |

What the server writes there, with mode 600 and each file atomically (the two logs are appended to):

| File | Holds | If it is lost |
|---|---|---|
| `alerts.json` | Alert state and settings, mutes, push subscriptions and the VAPID key pair | New keys on the next start: every phone has to turn notifications on again |
| `channels.json` | Notification channels (ntfy, Telegram, Gotify, email, webhook) with their tokens and passwords, the daily summary and the outage ping URL | Set the channels up again |
| `auth.json` | Passkeys, the TOTP secret, hashed recovery codes | Every passkey and TOTP is gone; the password alone signs in. This is also the lockout escape |
| `sessions.json` | Sessions that signed out, or were signed out from another device, and which ones have the app lock on | Those that have not expired work again. A damaged file stops the server |
| `activity.jsonl` (+ `.1` to `.3`) | The activity log, rotated at 5 MB with 3 older files kept (20 MB at most) | The history is gone |
| `temps.json` | Temperature history (a year of per-minute to per-day samples), rewritten about once a day | The temperature charts start over |
| `temps.log` | The temperature samples since `temps.json` was rewritten, appended every 5 minutes and on shutdown | Up to a day of temperature samples is gone |
| `restore-tests.json` | [Backup tests](features.md#testing-a-backup): the running one, guests left behind, and the results | Results are gone; a test that was running leaves a `pp-test-…` guest to delete by hand |
| `backup-skips.json` | Guests marked as needing no backup | Their backup warnings come back |
| `agents.json` | [Agent API tokens](agents.md): each token's settings and an HMAC of it with a random pepper (never the token itself) | Every agent token is gone; make new ones. A damaged file stops the server so revocations are never forgotten |

`auth.json`, `alerts.json`, `channels.json` and `agents.json` hold secrets (the TOTP secret,
the VAPID private key, channel tokens and passwords, the agent token pepper):
protect the directory and its backups like `.env`. If `DATA_DIR` is not writable, alerts
and the activity log turn themselves off and the server logs why; a damaged `auth.json`
stops the server rather than starting without your second factor. Backing up and moving
the directory: [the install guide](install.md#backing-up-data_dir).

## Variables outside the server

- **Compose.** The repository's `docker-compose.yml` reads `POCKETPVE_BIND` (published
  address, default `127.0.0.1`) and `POCKETPVE_PORT` (published port, default `8600`).
  Inside the container the server always listens on `0.0.0.0:8600`, so `HOST` and `PORT`
  in `.env` are ignored there, and `DATA_DIR` is pinned to `/data`.
- **Install script.** `install.sh` takes `POCKETPVE_LISTEN`, `POCKETPVE_DIR`,
  `POCKETPVE_IMAGE` and `POCKETPVE_REF` as well as its flags, and on a first install copies
  `PROTECTED_VMIDS`, `READ_ONLY`, `SSH_TARGET`, `SSH_PORT` and `APP_ALLOWED_HOSTS` from
  its environment into `.env`. See [the install script](install.md#option-b-install-script).

## How `.env` is parsed

Node, Docker and Compose read `.env` differently. Verified with Node.js 24, Docker 29 and
Compose v2:

| In `.env` | `node --env-file` | `docker run --env-file` | Compose `env_file` |
|---|---|---|---|
| `A="quoted value"` | `quoted value` | `"quoted value"` (quotes kept) | `quoted value` |
| `B=plain # note` | `plain` | `plain # note` | `plain` |
| `C=has$dollar` | `has$dollar` | `has$dollar` | `has` (`$dollar` expanded) |

So keep values **unquoted and free of spaces, `#`, `$`, quotes and backslashes** and the
same file works everywhere. Generated secrets (`openssl rand -hex 32`) and Proxmox token
secrets are fine as they are.

Two more differences:

- `node --env-file` does **not** override variables that are already set in the
  environment. If a setting seems to be ignored, check the service's or shell's
  environment.
- Relative paths (`PVE_CA_FILE=./data/ca.pem`) are relative to the server's working
  directory. Use absolute paths; in a container, paths inside the container.
