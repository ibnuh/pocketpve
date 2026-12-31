#!/usr/bin/env bash
# PocketPVE: create the Proxmox VE API token the app needs.
#
# Run this ON the Proxmox VE host, as root:
#
#   bash pve-setup.sh              least-privilege user, role and token (recommended)
#   bash pve-setup.sh --root       root@pam token: everything works, no restrictions
#   bash pve-setup.sh --rotate     replace the token secret
#   bash pve-setup.sh --remove     delete what this script created
#
# It prints a block of settings to paste into PocketPVE's .env file.
# On PVE 8, --vm-monitor adds VM.Monitor to show VM addresses from the guest agent; it also
# lets the token send QEMU monitor commands, which reach host files and commands.
set -euo pipefail

USER_ID="pocketpve@pve"
ROLE="PocketPVE"
TOKEN_NAME="pocketpve"
MODE="least"      # least | root
ACTION="setup"    # setup | remove
ROTATE=0
USER_SET=0
STRICT=0
NO_STRICT=0
VM_MONITOR=0

# What the least-privilege role is allowed to do. Names are the PVE 9 ones; anything
# this host does not know (older releases) is skipped with a note.
#   monitoring         Sys.Audit VM.Audit Datastore.Audit Pool.Audit SDN.Audit Mapping.Audit
#   node log           Sys.Syslog
#   guest agent info   VM.GuestAgent.Audit   (PVE 8: VM.Monitor, only with --vm-monitor)
#   guest power        VM.PowerMgmt
#   snapshots          VM.Snapshot VM.Snapshot.Rollback
#   backups            VM.Backup Datastore.AllocateSpace
#   consoles           VM.Console Sys.Console
#   pending updates,   Sys.Modify   (PVE requires it even to read the list of pending
#   stop any task                   package updates; it also allows changing node
#                                   network/DNS/time settings. Left out with --strict.)
WANTED_PRIVS=(
  Sys.Audit Sys.Syslog Sys.Console Sys.Modify
  VM.Audit VM.PowerMgmt VM.Console
  VM.Snapshot VM.Snapshot.Rollback VM.Backup
  VM.GuestAgent.Audit
  Datastore.Audit Datastore.AllocateSpace
  Pool.Audit SDN.Audit Mapping.Audit
)

usage() {
  cat <<'USAGE'
Usage: pve-setup.sh [options]

Creates an API token for PocketPVE on this Proxmox VE host and prints the
settings for PocketPVE's .env file. Run as root on the Proxmox VE host.

Modes
  (default)   Least privilege: user pocketpve@pve, role PocketPVE (monitoring,
              guest power, snapshots, backups, consoles, node log, pending
              updates, task control), an ACL on / and the token
              pocketpve@pve!pocketpve.
              Not possible with it: node reboot/shutdown and creating, deleting
              or reconfiguring guests.
  --strict    Like the default, but without Sys.Modify. Proxmox requires that
              privilege to list pending package updates and to stop tasks
              started by others, but it also allows changing node settings
              (network, DNS, time). With --strict those two features are lost.
  --no-strict Add Sys.Modify to a role that lacks it. Without this option a
              strict role stays strict when the script runs again.
  --vm-monitor
              PVE 8 only: add VM.Monitor, to show VM addresses from the guest
              agent. It also lets the token run commands in VMs and, with
              Sys.Modify, on this host. Give it each time the script runs.
  --root      Token root@pam!pocketpve with the full rights of root. Every
              feature works, including node power and node-level operations.
              Trade-off: whoever obtains this token (or the PocketPVE password)
              controls the whole host, so only use it on a network you trust.

Options
  --rotate            Replace an existing token with a new secret.
  --remove            Delete the token and, in the default mode, the ACL, user and
                      role, unless other tokens or users still need them. Combine
                      with --root to delete the root token.
  --user USER@REALM   User to create/use        (default: pocketpve@pve)
  --role NAME         Role to create/use        (default: PocketPVE)
  --token-name NAME   Token name                (default: pocketpve)
  -h, --help          Show this help.

Re-running is safe: an existing token is kept (its secret cannot be shown
again) unless --rotate is given, and so are privileges you added to the role.
USAGE
}

die() { printf 'Error: %s\n' "$*" >&2; exit 1; }
info() { printf '==> %s\n' "$*" >&2; }
note() { printf '    %s\n' "$*" >&2; }

while [ $# -gt 0 ]; do
  case "$1" in
    --root) MODE="root" ;;
    --rotate) ROTATE=1 ;;
    --strict) STRICT=1 ;;
    --no-strict) NO_STRICT=1 ;;
    --vm-monitor) VM_MONITOR=1 ;;
    --remove) ACTION="remove" ;;
    --user) [ $# -ge 2 ] || die "--user needs a value"; USER_ID="$2"; USER_SET=1; shift ;;
    --role) [ $# -ge 2 ] || die "--role needs a value"; ROLE="$2"; shift ;;
    --token-name) [ $# -ge 2 ] || die "--token-name needs a value"; TOKEN_NAME="$2"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; die "unknown option: $1" ;;
  esac
  shift
done

if [ "$MODE" = "root" ]; then
  [ "$STRICT" -eq 0 ] || die "--strict only applies to the least-privilege mode"
  [ "$NO_STRICT" -eq 0 ] || die "--no-strict only applies to the least-privilege mode"
  [ "$VM_MONITOR" -eq 0 ] || die "--vm-monitor only applies to the least-privilege mode"
  [ "$USER_SET" -eq 0 ] || die "--root always uses root@pam; do not combine it with --user"
  USER_ID="root@pam"
fi
[ "$STRICT" -eq 0 ] || [ "$NO_STRICT" -eq 0 ] || die "use --strict or --no-strict, not both"
[ "$STRICT" -eq 0 ] || [ "$VM_MONITOR" -eq 0 ] || die "use --strict or --vm-monitor, not both"
[[ "$USER_ID" =~ ^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+$ ]] || die "invalid user: $USER_ID"
[[ "$ROLE" =~ ^[A-Za-z0-9_-]+$ ]] || die "invalid role name: $ROLE"
[[ "$TOKEN_NAME" =~ ^[A-Za-z][A-Za-z0-9._-]+$ ]] || die "invalid token name: $TOKEN_NAME"
if [ "$MODE" = "least" ] && [ "$USER_ID" = "root@pam" ]; then
  die "the least-privilege mode needs its own user; use --root for a root@pam token"
fi

[ "$(id -u)" -eq 0 ] || die "run this as root on the Proxmox VE host"
command -v pveum >/dev/null 2>&1 || die "pveum not found: this must run on the Proxmox VE host itself"
[ -d /etc/pve ] || die "/etc/pve not found: this must run on the Proxmox VE host itself"

TOKEN_ID="${USER_ID}!${TOKEN_NAME}"

# --- small JSON helpers (perl and JSON::PP are part of every PVE install) -----

# json_has FIELD VALUE: reads a JSON array of objects, succeeds if one has FIELD == VALUE.
json_has() {
  perl -MJSON::PP -e '
    my ($field, $value) = @ARGV;
    local $/; my $list = decode_json(<STDIN>);
    exit((grep { defined $_->{$field} && $_->{$field} eq $value } @$list) ? 0 : 1);
  ' "$1" "$2"
}

role_exists() { pveum role list --output-format json | json_has roleid "$1"; }
user_exists() { pveum user list --output-format json | json_has userid "$1"; }
token_exists() {
  user_exists "$USER_ID" || return 1
  pveum user token list "$USER_ID" --output-format json | json_has tokenid "$TOKEN_NAME"
}

role_has_priv() {
  pveum role list --output-format json | perl -MJSON::PP -e '
    my ($id, $priv) = @ARGV;
    local $/; my $list = decode_json(<STDIN>);
    exit((grep { $_->{roleid} eq $id && grep { $_ eq $priv } split(/,/, $_->{privs} // "") } @$list) ? 0 : 1);
  ' "$1" "$2"
}

# The privileges of role ID, one per line (nothing when there is no such role).
role_privs() {
  pveum role list --output-format json | perl -MJSON::PP -e '
    local $/; my $list = decode_json(<STDIN>);
    for my $role (@$list) {
      next unless $role->{roleid} eq $ARGV[0];
      print join("\n", split(/,/, $role->{privs} // "")), "\n";
    }
  ' "$1"
}

# Every privilege this PVE release knows (the built-in Administrator role has them all).
known_privs() { role_privs Administrator; }

# --- remove -------------------------------------------------------------------

# The user's tokens besides TOKEN_NAME.
other_tokens() {
  pveum user token list "$USER_ID" --output-format json | perl -MJSON::PP -e '
    local $/; my $l = decode_json(<STDIN>);
    print join(" ", sort grep { $_ ne $ARGV[0] } map { $_->{tokenid} } @$l)' "$TOKEN_NAME"
}

# Was the user created here (or by hand as docs/install.md shows)?
made_user() {
  pveum user list --output-format json | perl -MJSON::PP -e '
    local $/; my $l = decode_json(<STDIN>);
    exit((grep { $_->{userid} eq $ARGV[0] && ($_->{comment} // "") =~ /^PocketPVE API user/ } @$l) ? 0 : 1)' "$USER_ID"
}

# Does nobody but USER_ID have the role? Not true either when the list cannot be read.
role_unused() {
  pveum acl list --output-format json | perl -MJSON::PP -e '
    local $/; my $l = decode_json(<STDIN>);
    exit((grep { $_->{roleid} eq $ARGV[0] && $_->{ugid} ne $ARGV[1] } @$l) ? 1 : 0)' "$ROLE" "$USER_ID"
}

remove() {
  if token_exists; then
    pveum user token remove "$USER_ID" "$TOKEN_NAME" >/dev/null
    info "Removed token $TOKEN_ID"
  else
    info "Token $TOKEN_ID does not exist"
  fi
  if [ "$MODE" = "root" ]; then
    return 0
  fi
  if user_exists "$USER_ID"; then
    local others
    others="$(other_tokens)"
    if [ -n "$others" ]; then
      info "Keeping user $USER_ID and role $ROLE: it still has the token(s) $others"
      note "Other PocketPVE installs use them. Remove each with --remove --token-name NAME."
      return 0
    fi
    pveum acl delete / --users "$USER_ID" --roles "$ROLE" >/dev/null 2>&1 || true
    # --user may name an account that was there before.
    if made_user; then
      pveum user delete "$USER_ID" >/dev/null
      info "Removed user $USER_ID and its ACL entry"
    else
      info "Removed the ACL entry; keeping user $USER_ID, which this script did not make"
    fi
  else
    info "User $USER_ID does not exist"
  fi
  if ! role_exists "$ROLE"; then
    info "Role $ROLE does not exist"
  elif role_unused; then
    pveum role delete "$ROLE" >/dev/null
    info "Removed role $ROLE"
  else
    info "Keeping role $ROLE: others may still have it"
  fi
}

# --- setup --------------------------------------------------------------------

setup_role_and_user() {
  local known priv privs="" skipped="" kept=""
  known="$(known_privs)"
  [ -n "$known" ] || die "could not read the privilege list from 'pveum role list'"
  # Running again (--rotate, another install) must not give older tokens more rights.
  if [ "$STRICT" -eq 0 ] && [ "$NO_STRICT" -eq 0 ] && role_exists "$ROLE" \
      && ! role_has_priv "$ROLE" Sys.Modify; then
    STRICT=1
    local widen="--no-strict"
    [ "$USER_ID" = "pocketpve@pve" ] || widen="$widen --user $USER_ID"
    [ "$ROLE" = "PocketPVE" ] || widen="$widen --role $ROLE"
    [ "$TOKEN_NAME" = "pocketpve" ] || widen="$widen --token-name $TOKEN_NAME"
    info "Role $ROLE has no Sys.Modify: keeping it strict (to add it: bash pve-setup.sh $widen)"
  fi
  for priv in "${WANTED_PRIVS[@]}"; do
    if [ "$STRICT" -eq 1 ]; then
      case "$priv" in Sys.Modify) continue ;; esac
    fi
    if grep -qxF "$priv" <<<"$known"; then
      privs="${privs:+$privs,}$priv"
    else
      skipped="${skipped:+$skipped, }$priv"
    fi
  done

  # PVE 9 split VM.Monitor up and no longer has it.
  if [ "$VM_MONITOR" -eq 1 ]; then
    if grep -qxF VM.Monitor <<<"$known"; then
      privs="$privs,VM.Monitor"
    else
      info "--vm-monitor does nothing here: this PVE release has no VM.Monitor"
    fi
  elif role_exists "$ROLE" && role_has_priv "$ROLE" VM.Monitor; then
    # One "==>" line: pve-install.sh shows only those.
    info "Removing VM.Monitor from role $ROLE (it reaches host files and commands): VM addresses from the guest agent are no longer shown; to keep them, run this again with --vm-monitor"
  fi

  # Privileges added by hand (docs/install.md) stay. The ones this script manages are decided
  # above, so --strict and a run without --vm-monitor still take theirs away.
  for priv in $(role_privs "$ROLE"); do
    case " ${WANTED_PRIVS[*]} VM.Monitor " in *" $priv "*) continue ;; esac
    privs="$privs,$priv"
    kept="${kept:+$kept }$priv"
  done
  [ -z "$kept" ] || info "Keeping privileges added to role $ROLE: $kept"

  if role_exists "$ROLE"; then
    pveum role modify "$ROLE" --privs "$privs" >/dev/null
    info "Role $ROLE updated"
  else
    pveum role add "$ROLE" --privs "$privs" >/dev/null
    info "Role $ROLE created"
  fi
  note "privileges: ${privs//,/ }"
  if [ -n "$skipped" ]; then
    note "not known to this PVE release (skipped): $skipped"
  fi

  if user_exists "$USER_ID"; then
    info "User $USER_ID already exists"
  else
    pveum user add "$USER_ID" --comment "PocketPVE API user (no password, token only)" >/dev/null
    info "User $USER_ID created (no password: it can only be used through its token)"
  fi

  pveum acl modify / --users "$USER_ID" --roles "$ROLE" >/dev/null
  info "ACL: $USER_ID has role $ROLE on / (all nodes, guests and storages)"
}

SECRET=""
setup_token() {
  local out comment="PocketPVE" old
  if token_exists; then
    if [ "$ROTATE" -eq 0 ]; then
      info "Token $TOKEN_ID already exists: keeping it"
      note "Proxmox shows a token secret only once, so it cannot be printed again."
      note "Run again with --rotate to replace it with a new secret (the old one"
      note "stops working immediately, so update PocketPVE's .env afterwards)."
      return 0
    fi
    # pve-install.sh keeps its install id in the comment: the new token gets the same one.
    old="$(pveum user token list "$USER_ID" --output-format json | perl -MJSON::PP -e '
      local $/; my $l = decode_json(<STDIN>); binmode STDOUT, ":utf8";
      for (@$l) { print $_->{comment} // "" if $_->{tokenid} eq $ARGV[0] }' "$TOKEN_NAME")"
    comment="${old:-$comment}"
    pveum user token remove "$USER_ID" "$TOKEN_NAME" >/dev/null
    info "Old token $TOKEN_ID removed"
  fi
  out="$(pveum user token add "$USER_ID" "$TOKEN_NAME" --privsep 0 \
    --comment "$comment" --output-format json)"
  SECRET="$(perl -MJSON::PP -e 'local $/; print decode_json(<STDIN>)->{value} // ""' <<<"$out")"
  [ -n "$SECRET" ] || die "token was created but its secret could not be read from pveum"
  info "Token $TOKEN_ID created (privilege separation off: it has the rights of $USER_ID)"
}

print_result() {
  local cert="/etc/pve/local/pve-ssl.pem" custom=0 fp="" names="" host
  if [ -s /etc/pve/local/pveproxy-ssl.pem ]; then
    cert="/etc/pve/local/pveproxy-ssl.pem"
    custom=1
  fi
  if command -v openssl >/dev/null 2>&1 && [ -s "$cert" ]; then
    # The secret below is shown only once: nothing about the certificate may end the script.
    fp="$(openssl x509 -in "$cert" -noout -fingerprint -sha256 2>/dev/null | cut -d= -f2 || true)"
    names="$(openssl x509 -in "$cert" -noout -ext subjectAltName 2>/dev/null \
      | tr ',' '\n' | sed -n 's/^ *DNS://p; s/^ *IP Address://p' | tr '\n' ' ' || true)"
  fi
  host="$(hostname -f 2>/dev/null || hostname)"

  cat <<BLOCK

# ---- paste into PocketPVE's .env ---------------------------------------------
PVE_URL=https://${host}:8006
PVE_TOKEN_ID=${TOKEN_ID}
PVE_TOKEN_SECRET=${SECRET:-<unchanged: the secret you saved earlier, or re-run with --rotate>}
PVE_FINGERPRINT=${fp:-<run: openssl x509 -in $cert -noout -fingerprint -sha256>}
# ------------------------------------------------------------------------------
BLOCK

  {
    echo
    echo "Notes"
    echo "  * PVE_URL must be an address the PocketPVE machine can reach. With a pinned"
    echo "    fingerprint any address works (IP or name)."
    if [ "$custom" -eq 1 ]; then
      echo "  * This host serves a custom certificate (pveproxy-ssl.pem). If it is issued by"
      echo "    a public CA (ACME / Let's Encrypt), remove the PVE_FINGERPRINT line: the"
      echo "    certificate is then checked like any website's, and survives renewals."
    else
      echo "  * The fingerprint changes when the node certificate is renewed. To avoid that,"
      echo "    pin the cluster CA instead: copy /etc/pve/pve-root-ca.pem to the PocketPVE"
      echo "    machine and set PVE_CA_FILE=/path/to/pve-root-ca.pem in place of"
      echo "    PVE_FINGERPRINT. PVE_URL must then use a name or IP from the certificate:"
      echo "      ${names:-(see: openssl x509 -in $cert -noout -ext subjectAltName)}"
      echo "    Show the CA with:  cat /etc/pve/pve-root-ca.pem"
    fi
    if [ -n "$SECRET" ]; then
      echo "  * The token secret is shown only this once. Store it in .env (mode 600)."
    fi
    if [ "$MODE" = "root" ]; then
      echo "  * This is a root token: it can do anything on this host. Remove it with:"
      echo "      bash pve-setup.sh --root --remove"
    else
      echo "  * Least-privilege token. Not possible with it: node reboot/shutdown and"
      echo "    creating, deleting or reconfiguring guests. For those: bash pve-setup.sh --root"
      if [ "$STRICT" -eq 1 ]; then
        echo "  * --strict: no Sys.Modify, so the pending-updates list and stopping other"
        echo "    users' tasks are unavailable too."
      fi
      if [ "$VM_MONITOR" -eq 0 ] && grep -qxF VM.Monitor <<<"$(known_privs)"; then
        echo "  * No VM.Monitor, so no VM addresses from the guest agent on PVE 8. To add it"
        echo "    (see --help for what else it allows): --vm-monitor"
      fi
    fi
  } >&2
}

if [ "$ACTION" = "remove" ]; then
  remove
  exit 0
fi

if [ "$MODE" = "least" ]; then
  setup_role_and_user
fi
setup_token
print_result
