# Security model

PocketPVE can power off guests and, with `SSH_TARGET`, open a root shell on your
hypervisor. Treat its sign-in like a root password.

This page describes how PocketPVE protects that access and what it expects from you.

- **Private network only.** Reach it over a VPN or your LAN, never through a port forward.
  There is one shared login, no user accounts or roles.
- **The token stays on the server.** The browser talks only to PocketPVE's `/api`, which
  checks each request before forwarding it to Proxmox; consoles are bridged by the server.
  Writes to Proxmox users, tokens and ACLs are refused unless `ALLOW_ACCESS_WRITES=1`.
- **Sign-in.** A password of at least 12 characters, rate limited, with an `HttpOnly`,
  `SameSite=Strict` session cookie. Optional passkeys, authenticator codes
  (with `AUTH_REQUIRE_2FA=1`, the password alone stops working once one of those is set up) and OpenID Connect with an
  allow-list (`OIDC_ONLY=1` turns the password off). Failed attempts are limited per client
  address; wrong authenticator codes also across all addresses, which recovery codes and
  passkeys are not held back by. Where the password alone no longer signs in, it does not add or
  remove passkeys or codes alone either: a fresh passkey, code or provider check is needed. An
  optional app lock, enforced by the server, locks idle sessions.
- **Ending sessions.** Signing out ends that session on the server, so a copy of its cookie
  stops working too. **Sign out other devices** (Settings > Security) ends every other one and
  its push notifications, for a lost phone or a removed passkey. Signing out on one device keeps
  its notifications until you remove it in Settings.
- **Removing someone.** After taking someone off the OIDC rules, restart PocketPVE: that ends
  their session, their passkeys, their notifications and the agent tokens they made (shown as
  blocked). Tokens made before that was kept, or in a password session, stay: revoke them in
  Settings, and look at the notification channels there too. Someone removed only at the provider
  (from a group there, or disabled) keeps their session and passkeys for at most 30 days after
  the provider last vouched for them; **Sign out other devices** ends both at once (or change
  `SESSION_SECRET`, which ends sessions but not passkeys). Their agent tokens, and passkeys added in a
  password session or before owners were kept, you have to remove yourself.
- **If the password leaked.** Changing `APP_PASSWORD` and `SESSION_SECRET` ends every session, but
  passkeys and agent tokens keep working: remove the ones you do not know in Settings, and look
  at the notification channels there too. The activity log shows each time the password was
  entered in Settings.
- **Push notifications.** Settings lists the subscribed devices so you can remove them. **Sign
  out other devices** removes all but the one you use, and changing `APP_PASSWORD`,
  `SESSION_SECRET` or a sign-in setting drops them all at the next start.
- **Request hygiene.** A CSRF header on every write, same-origin websockets, a strict
  Content-Security-Policy, a Permissions-Policy, HSTS over HTTPS, and `APP_ALLOWED_HOSTS`
  against DNS rebinding. A Proxmox parameter may be sent only once, so the guards check the
  value Proxmox uses. `X-Forwarded-For`, `X-Forwarded-Proto` and `X-Forwarded-Host` are
  believed only from loopback and `TRUSTED_PROXIES`.
- **Its own host name.** Browsers send a cookie to every port of a host name, so another service
  on the same name (or IP address) receives PocketPVE's session cookie when you open it. Give
  PocketPVE a name of its own. A passkey works only at the address it was added at: for another
  port of the same name, list that `host:port` in `APP_ALLOWED_HOSTS`, next to every other address you
  use.
- **Guard rails.** `PROTECTED_VMIDS` and `READ_ONLY` are enforced by the server, whatever
  the app asks: protected guests also cannot be put into HA rules, moved along by one, put into replication or a
  pruning backup, their disks are not moved, copied or deleted through another guest they are attached to,
  and read-only mode also refuses reads that make the node connect to an
  address from the request. Network changes that would cut a host off its management
  address are refused; of the cluster's virtual networks (SDN) only the subnets are judged, so
  leave the SDN privileges out of the token, as the default role does. An edit that enables or reschedules a stored backup job is judged by
  that job, so it cannot start one that stops or prunes a protected guest.
- **Updates inside containers** (`SSH_TARGET`). Fixed `pct exec` commands as root on the
  host; the only variable is a container id taken from the host's own list of running
  containers, never text from the request. What a container prints is treated as untrusted:
  capped, timed out, filtered and shown as text. It runs as root inside the container, so
  apt's hooks there run as they would in its own shell. The update terminal is interactive:
  whoever watches it answers apt, inside that container. Protected containers are only
  read, read-only mode refuses checks and updates, and agent tokens reach none of it.
  Leaving the terminal (or the app lock closing it) interrupts apt like the host upgrade
  does; see [features](features.md#updates-in-containers).
- **Restore tests** start a copy of a real machine and delete it again, so they fail closed.
  After the restore (never with `start` or `force`) the config is cut down by an allowlist
  before the start: only disks of the new id on the chosen storage stay; network devices, PCI,
  USB and serial passthrough, bind and device mounts, ISOs, `args`, hook scripts, tags and
  unknown keys do not. What cannot be removed stops the test. The job stops and deletes only the guest
  carrying its random marker, re-read just before, with `destroy-unreferenced-disks=0` and
  `purge=0`; when in doubt it leaves the guest and says so. It goes through the same
  `PROTECTED_VMIDS` and `READ_ONLY` guards as everything else, never changes the backup, and
  agent tokens cannot use it.
- **Agent tokens.** Shown once, stored as an HMAC (`DATA_DIR/agents.json`, mode 600), sent as
  `Authorization: Bearer` (exempt from the CSRF header). They go through every guard above,
  never reach consoles, shells, sign-in, security or token settings, and risky actions wait
  for the owner's approval, then run exactly as asked, once. Making a token, or widening
  one, needs a passkey or the password verified in the last 5 minutes; the owner is
  notified when one is made, raised or revoked ([details](agents.md#security-model)).
- **Outbound connections.** Notification channels (including SMTP email) and the outage ping
  keep their tokens and URL on the server, speak `https` (plain `http` only to a private address you allow), never
  connect to loopback, link-local or cloud metadata addresses and never follow redirects. Downloads onto a
  storage are fetched by the Proxmox node itself, from its own network.
- **TLS pinning.** The Proxmox certificate is checked against `PVE_FINGERPRINT` or
  `PVE_CA_FILE`.
- **Least privilege.** The default token from `pve-setup.sh` cannot touch the host's power,
  users or guest hardware; add privileges only for the features you use. On PVE 8 the role has
  `VM.Monitor` only with `--vm-monitor`: it lets the token run commands in VMs and, with
  `Sys.Modify`, on the host.
  PocketPVE itself passes on only the agent's reports (such as a VM's addresses), never its
  commands or the raw QEMU monitor; the API token can still use them outside PocketPVE. `SSH_TARGET`
  gives anyone with the sign-in a shell as that user, whatever the token allows. After you take its
  key off the host, a connection already open can be used for up to 10 minutes more: restart
  PocketPVE to end it at once.
- **Accountability.** The activity log records every action, sign-in and console with the
  device and address, never request bodies or secrets. Refused sign-ins are capped per hour, so
  a flood cannot push the history out.

The details are in [install.md](install.md#passkeys-and-two-factor-sign-in) and
[app-api.md](app-api.md). To report a vulnerability, see [SECURITY.md](../SECURITY.md).

