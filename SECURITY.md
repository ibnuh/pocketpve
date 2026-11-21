# Security policy

PocketPVE holds a Proxmox VE API token and can power off guests and, when configured,
open a root shell on the hypervisor. Security reports are taken seriously.

## Reporting a vulnerability

Please **do not open a public issue** for a security problem.

Report it privately through GitHub: go to the repository's **Security** tab and choose
**Report a vulnerability** (<https://github.com/ibnuh/pocketpve/security/advisories/new>).
Include what you found, how to reproduce it, the version or commit, and what an attacker
could do with it.

PocketPVE is maintained in spare time, so replies may take a few days. Once the problem
is confirmed, a fix is prepared in a private advisory, released, and the advisory
published with credit to you unless you prefer otherwise. Please give us a reasonable time to fix the problem before
you disclose it.

<!-- TODO(release-prep: security-audit): update the scope and add notes from the security re-audit once it merges. -->

## Supported versions

PocketPVE is young; only the latest release and `main` receive security fixes.

## Scope

In scope, for example:

- Bypassing the login, the session, passkeys, TOTP, OpenID Connect, the app lock, or the
  CSRF and origin checks.
- Getting the API token, the session secret or the password out of the server.
- Getting around `READ_ONLY`, `PROTECTED_VMIDS`, `APP_ALLOWED_HOSTS` or the network-change
  guard, or acting on one Proxmox host through another host's session.
- Secrets or request bodies reaching the activity log, push notifications or logs.
- Reaching a Proxmox API path or a console the server should refuse.
- Command or argument injection in the SSH features, `install.sh` or
  `scripts/pve-setup.sh`.
- Weaknesses in the container image or the systemd unit the installer writes.

Out of scope:

- Anything that requires the app password: a logged-in user is meant to control the host
  (see the security model in [README.md](README.md#security-model)).
- Exposing PocketPVE to the internet, or running it with `PVE_INSECURE=1`, against the
  documentation.
- Vulnerabilities in Proxmox VE itself; report those to Proxmox.
