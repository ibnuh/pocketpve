#!/usr/bin/env bash
# PocketPVE: one-command install from the Proxmox VE host shell.
#
#   bash -c "$(curl -fsSL https://raw.githubusercontent.com/ibnuh/pocketpve/main/scripts/pve-install.sh)"
#
# Run it as root on the Proxmox VE host. It creates an API token (with pve-setup.sh), a
# small unprivileged Debian container, and installs PocketPVE inside it with install.sh.
# Running it again upgrades that container. See --help and docs/install.md.
#
# Everything lives in functions and `main` is called on the very last line, so a
# download that was cut off cannot run half a script. GITHUB_TOKEN, if set, authenticates
# the downloads from GitHub; --local installs from a checkout or tarball instead.
set -euo pipefail

REPO="${POCKETPVE_REPO:-ibnuh/pocketpve}"
REF="${POCKETPVE_REF:-main}"
TAG="pocketpve"                 # Proxmox tag that marks containers made by this script
ID_LABEL="pocketpve-install-id" # line in the container's notes and the API token's comment
APP_DIR="/opt/pocketpve"        # install.sh's default --dir

# Settings (flags; empty = choose automatically)
CTID=""
HOSTNAME_CT="pocketpve"
CORES=1
MEMORY=1024
SWAP=512
DISK=6
STORAGE=""
TEMPLATE_STORAGE=""
BRIDGE="vmbr0"
IP_CFG="dhcp"
GATEWAY=""
PORT=8600
PVE_URL=""
PASSWORD="${APP_PASSWORD:-}"
TOKEN_MODE="least"              # least | strict | root
VM_MONITOR=0                    # --vm-monitor: PVE 8 only, with the least mode
SSH_MODE=""                     # yes | no | "" (ask on a fresh install)
LOCAL_SRC=""
ASSUME_YES=0
ACTION="install"                # install | uninstall
CTID_GIVEN=0
PVE_URL_GIVEN=0
ADOPT=0                         # --adopt: take --ctid as the install, whatever the ids say

# State
WORK=""
LOG=""
SCRIPT_DIR=""
# Empty at the top level unless bash reads this script from a file (not with -c or a pipe).
SELF="${BASH_SOURCE[0]:-}"
SETUP_SH=""
INSTALL_SH=""
SOURCE_TGZ=""
TEMPLATE=""
PVE_IP=""
CT_IP=""
TOKEN_ID=""
TOKEN_SECRET=""
FINGERPRINT=""
PASSWORD_GENERATED=0
UPGRADE=0
SSH_DONE=0
INSTALL_ID=""                   # random, made at install
INSTALL_TOKEN=""                # an existing install's API token (find_install)
INSTALL_STATE=""                # match | none | differ | notoken
ID_RECORDED=0                   # the container and its token carry the same id
# What this run created, for the message on failure.
CREATED_CT=0
CREATED_TOKEN=""
CREATED_USER=""
ADDED_KEY=0
FINISHED=0

# --- output -------------------------------------------------------------------

if [ -t 1 ] && [ -z "${NO_COLOR:-}" ] && [ "${TERM:-dumb}" != "dumb" ]; then
  C_BOLD=$'\033[1m'; C_RED=$'\033[31m'; C_GREEN=$'\033[32m'
  C_YELLOW=$'\033[33m'; C_BLUE=$'\033[34m'; C_OFF=$'\033[0m'
else
  C_BOLD=""; C_RED=""; C_GREEN=""; C_YELLOW=""; C_BLUE=""; C_OFF=""
fi

step() { printf '%s==>%s %s%s%s\n' "$C_BLUE" "$C_OFF" "$C_BOLD" "$*" "$C_OFF"; }
ok()   { printf '    %sok%s  %s\n' "$C_GREEN" "$C_OFF" "$*"; }
info() { printf '    %s\n' "$*"; }
warn() { printf '    %swarning:%s %s\n' "$C_YELLOW" "$C_OFF" "$*" >&2; }
die()  { printf '\n%sError:%s %s\n' "$C_RED" "$C_OFF" "$*" >&2; exit 1; }

usage() {
  cat <<'USAGE'
PocketPVE: install from the Proxmox VE host

  bash -c "$(curl -fsSL https://raw.githubusercontent.com/ibnuh/pocketpve/main/scripts/pve-install.sh)"
  bash pve-install.sh [options]

Run as root on the Proxmox VE host. It creates an API token for PocketPVE, a small
unprivileged Debian 13 container, and installs PocketPVE inside it. You are shown
the choices first and can accept them with Enter or change them. Running it again
upgrades the container it made (found by the "pocketpve" tag) and keeps its settings.

Container
  --ctid N             Container ID (default: the next free one)
  --hostname NAME      Host name (default pocketpve)
  --cores N            CPU cores (default 1)
  --memory MB          Memory in MiB (default 1024)
  --disk GB            Root disk in GiB (default 6)
  --storage NAME       Storage for the root disk (default: first active storage
                       that holds containers)
  --template-storage NAME
                       Storage for the Debian template (default: first active
                       storage that holds templates)
  --bridge NAME        Network bridge (default vmbr0)
  --ip CIDR            Static address, e.g. 192.0.2.50/24 (default: DHCP)
  --gateway IP         Gateway for --ip

PocketPVE
  --port N             Port PocketPVE listens on (default 8600)
  --password PASS      Login password, at least 12 characters (default: generated
                       and shown once). Prefer APP_PASSWORD=... in the environment.
  --pve-url URL        Address the container uses to reach this host's API
                       (default: https://<this host's IP on the bridge>:8006)
  --root               Use a root@pam token: every feature works, but whoever gets
                       it (or the PocketPVE password) controls the host
  --strict             Least-privilege token without Sys.Modify. The role
                       PocketPVE is shared, so this applies to every
                       pocketpve@pve token on the host; without --strict a
                       strict role stays strict
  --vm-monitor         PVE 8 only: add VM.Monitor, to show VM addresses from the
                       guest agent. It also lets the token run commands in VMs
                       and, with Sys.Modify, on this host
  --ssh                Also let PocketPVE SSH into this host as root (host shell,
                       temperatures). Asked on a fresh install; default no
  --no-ssh             Do not ask about SSH

Source
  --ref REF            Git branch, tag or commit (default main)
  --local PATH         Install from a checked-out directory or a source tarball
                       on this host instead of downloading from GitHub

Other
  --yes, -y            Do not ask: accept the defaults and the given flags
  --uninstall          Destroy the container this script made (with --ctid, or the
                       one tagged "pocketpve"), delete its API token and its SSH key
  --adopt              With --ctid: you vouch that this container is the install, when
                       the script cannot tell (made by an earlier version, or its id and
                       the API token's differ). Check the container first
  --help, -h           Show this help

The API token is <user>!pocketpve-<ctid>: one per install, so an existing token is
never replaced. The user pocketpve@pve and role PocketPVE are shared by all installs.
USAGE
}

# --- small helpers ------------------------------------------------------------

have() { command -v "$1" >/dev/null 2>&1; }

# Text from the container, without what could drive the host's terminal: only printable
# ASCII, tab and newline pass.
clean() {
  local line LC_ALL=C
  while IFS= read -r line || [ -n "$line" ]; do
    printf '%s\n' "${line//[^[:print:]$'\t']/}"
  done
}

can_prompt() {
  [ "$ASSUME_YES" -eq 0 ] && { : </dev/tty; } 2>/dev/null
}

# ask VARNAME "Question" [default]
ask() {
  local __var="$1" __text="$2" __default="${3:-}" __reply=""
  printf '%s%s%s%s: ' "$C_BOLD" "$__text" "$C_OFF" "${__default:+ [$__default]}" >/dev/tty
  IFS= read -r __reply </dev/tty || true
  printf -v "$__var" '%s' "${__reply:-$__default}"
}

ask_secret() {
  local __var="$1" __text="$2" __reply=""
  printf '%s%s%s: ' "$C_BOLD" "$__text" "$C_OFF" >/dev/tty
  IFS= read -rs __reply </dev/tty || true
  printf '\n' >/dev/tty
  printf -v "$__var" '%s' "$__reply"
}

# yes_no "Question" DEFAULT(y|n): with --yes the default is taken.
yes_no() {
  local reply="" hint="[y/N]"
  [ "$2" = "y" ] && hint="[Y/n]"
  if ! can_prompt; then
    [ "$ASSUME_YES" -eq 1 ] || die "no terminal to ask \"$1\" on. Pass --yes to accept the defaults."
    [ "$2" = "y" ]
    return
  fi
  printf '%s%s%s %s: ' "$C_BOLD" "$1" "$C_OFF" "$hint" >/dev/tty
  IFS= read -r reply </dev/tty || true
  reply="${reply:-$2}"
  case "$reply" in y|Y|yes|YES|Yes) return 0 ;; *) return 1 ;; esac
}

# The same rule as install.sh: values must be safe in an env file read by node and Docker.
env_safe() {
  case "$1" in
    *[[:space:]\"\'\`\#\$\\]*) return 1 ;;
    "") return 1 ;;
    *) return 0 ;;
  esac
}

gen_password() {
  local raw
  raw="$(head -c 96 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | cut -c1-20)"
  [ "${#raw}" -eq 20 ] || die "could not generate a password"
  printf '%s-%s-%s-%s' "${raw:0:5}" "${raw:5:5}" "${raw:10:5}" "${raw:15:5}"
}

# A container's tags contain exactly "pocketpve".
ct_tagged() {
  local conf="/etc/pve/lxc/$1.conf" tags
  [ -f "$conf" ] || return 1
  tags="$(awk '/^\[/{exit} /^tags:/{sub(/^tags: */,""); print; exit}' "$conf")"
  [[ ";${tags//,/;};" == *";$TAG;"* ]]
}

ct_exists() { [ -f "/etc/pve/lxc/$1.conf" ]; }

ct_running() { pct status "$1" 2>/dev/null | grep -q 'status: running'; }

# Runs a command in the container with stdin detached (so a piped script is not eaten).
# Its error output is cleaned; stdout is for the caller to check or clean.
ct() { { pct exec "$CTID" -- "$@" </dev/null 2>&1 1>&3 3>&- | clean >&2; } 3>&1; }

user_exists() {
  pveum user list --output-format json 2>/dev/null | perl -MJSON::PP -e '
    local $/; my $l = decode_json(<STDIN>); exit((grep { $_->{userid} eq $ARGV[0] } @$l) ? 0 : 1)' "$1"
}

token_exists() {
  local user="${1%%!*}" name="${1#*!}"
  pveum user token list "$user" --output-format json 2>/dev/null | perl -MJSON::PP -e '
    local $/; my $t = <STDIN>; exit 1 unless $t; my $l = decode_json($t);
    exit((grep { $_->{tokenid} eq $ARGV[0] } @$l) ? 0 : 1)' "$name"
}

# --- which container is ours --------------------------------------------------
#
# Tags and notes can be set by whoever may edit a container's options, and a CT ID can be
# used again after its container is gone. So the install writes one random id into both the
# container's notes and the comment of its API token, which only an admin of this host can
# write. Upgrade and uninstall go ahead when the two agree.

new_install_id() {
  local id
  id="$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
  [[ "$id" =~ ^[0-9a-f]{32}$ ]] || die "could not make an install id"
  printf '%s' "$id"
}

# The id in a text: exactly one line "pocketpve-install-id=<32 hex>", else nothing.
install_id_in() {
  local found
  found="$(sed -n "s/^$ID_LABEL=\([0-9a-f]\{32\}\)\r\{0,1\}\$/\1/p" <<<"$1")"
  if [[ "$found" =~ ^[0-9a-f]{32}$ ]]; then
    printf '%s' "$found"
  fi
}

# TEXT with its id line replaced by one for ID. The owner's own lines stay.
with_install_id() {
  local rest
  rest="$(sed "/^$ID_LABEL=/d" <<<"$1")"
  if [ -n "$rest" ]; then
    printf '%s\n' "$rest"
  fi
  printf '%s=%s' "$ID_LABEL" "$2"
}

# A container's notes, decoded. Fails rather than answer "empty" when they cannot be read.
ct_description() {
  local node json
  node="$(readlink /etc/pve/local 2>/dev/null || true)"
  node="${node##*/}"
  json="$(pvesh get "/nodes/${node:-localhost}/lxc/$1/config" --output-format json </dev/null)" || return 1
  perl -MJSON::PP -e '
    local $/; my $c = decode_json(<STDIN>); binmode STDOUT, ":utf8";
    print $c->{description} // ""' <<<"$json"
}

token_comment() {
  local user="${1%%!*}" name="${1#*!}"
  pveum user token list "$user" --output-format json 2>/dev/null | perl -MJSON::PP -e '
    local $/; my $t = <STDIN>; exit 1 unless $t; binmode STDOUT, ":utf8";
    for (@{ decode_json($t) }) { print $_->{comment} // "" if $_->{tokenid} eq $ARGV[0] }' "$name"
}

set_token_id() {
  pveum user token modify "${1%%!*}" "${1#*!}" --comment "$ID_LABEL=$2" </dev/null >/dev/null \
    || die "could not write the install id to the API token $1"
}

# Sets INSTALL_TOKEN and INSTALL_STATE for CT $CTID.
find_install() {
  local desc desc_id user full token_id recorded
  INSTALL_TOKEN=""
  INSTALL_STATE="notoken"
  desc="$(ct_description "$CTID")" || die "could not read the notes of CT $CTID"
  desc_id="$(install_id_in "$desc")"
  recorded="$(ct_token)"
  for user in pocketpve@pve root@pam; do
    full="$user!pocketpve-$CTID"
    token_exists "$full" || continue
    token_id="$(install_id_in "$(token_comment "$full")")"
    if [ -n "$token_id" ] && [ "$token_id" = "$desc_id" ]; then
      INSTALL_TOKEN="$full"
      INSTALL_STATE="match"
      return 0
    fi
    if [ -z "$INSTALL_TOKEN" ] || [ "$full" = "$recorded" ]; then
      INSTALL_TOKEN="$full"
    fi
    if [ -n "$token_id$desc_id" ]; then
      INSTALL_STATE="differ"
    elif [ "$INSTALL_STATE" != "differ" ]; then
      INSTALL_STATE="none"
    fi
  done
}

ct_hostname() { pct config "$CTID" </dev/null | sed -n 's/^hostname: //p'; }

# Before an upgrade touches CT $CTID: it is the install, or the admin says it is.
claim_install() {
  local why desc id
  find_install
  case "$INSTALL_STATE" in
    match) ID_RECORDED=1; return 0 ;;
    notoken)
      die "CT $CTID has the \"$TAG\" tag, but this host has no API token pocketpve-$CTID for it, so
       it is not treated as an install of this script. Nothing was changed. Upgrade from inside
       the container with install.sh, or pass another --ctid." ;;
    none)
      why="CT $CTID (host name $(ct_hostname)) was installed by an earlier version of this script, which
did not record which container it made. This host has the API token $INSTALL_TOKEN." ;;
    *)
      why="CT $CTID (host name $(ct_hostname)): the install id in its notes does not match the one of the
API token $INSTALL_TOKEN. It may not be the container this script made: another one can
take over a CT ID, and copying, restoring or editing can lose the id." ;;
  esac
  if [ "$ADOPT" -eq 0 ]; then
    can_prompt || die "$why
Nothing was changed. If CT $CTID is your PocketPVE container, run this again with
--adopt --ctid $CTID."
    printf '\n%s\n' "$why" >/dev/tty
    yes_no "Is CT $CTID your PocketPVE container?" n || die "Nothing was changed."
  fi
  id="$(new_install_id)"
  desc="$(ct_description "$CTID")" || die "could not read the notes of CT $CTID"
  pct set "$CTID" --description "$(with_install_id "$desc" "$id")" </dev/null >/dev/null \
    || die "could not write the install id to the notes of CT $CTID"
  set_token_id "$INSTALL_TOKEN" "$id"
  ID_RECORDED=1
  ok "Recorded CT $CTID as this install"
}

token_user() {
  case "$TOKEN_MODE" in
    root) printf 'root@pam' ;;
    *) printf 'pocketpve@pve' ;;
  esac
}

on_exit() {
  local rc=$?
  if [ "$rc" -ne 0 ] && [ "$FINISHED" -eq 0 ]; then
    if [ "$CREATED_CT" -eq 1 ] || [ -n "$CREATED_TOKEN" ] || [ "$ADDED_KEY" -eq 1 ]; then
      {
        printf '\n%sThe install did not finish.%s This run created:\n' "$C_YELLOW" "$C_OFF"
        [ "$CREATED_CT" -eq 0 ] || printf '  * container %s        remove: pct stop %s; pct destroy %s --purge\n' "$CTID" "$CTID" "$CTID"
        if [ -n "$CREATED_TOKEN" ]; then
          printf '  * API token %s   remove: pveum user token remove %s %s\n' "$CREATED_TOKEN" "${CREATED_TOKEN%%!*}" "${CREATED_TOKEN#*!}"
        fi
        if [ -n "$CREATED_USER" ]; then
          printf '  * user %s, role PocketPVE and its ACL on / (shared by every PocketPVE install;\n' "$CREATED_USER"
          printf '    remove only if nothing else uses them: bash pve-setup.sh --remove)\n'
        fi
        [ "$ADDED_KEY" -eq 0 ] || printf '  * a line ending in "pocketpve-%s" in /root/.ssh/authorized_keys\n' "$CTID"
        printf 'Nothing was removed automatically. To start over, remove them (for the\n'
        local adopt=""
        [ "$ID_RECORDED" -eq 1 ] || adopt=" --adopt"
        printf 'container and token: bash pve-install.sh --uninstall --ctid %s%s), fix the\n' "$CTID" "$adopt"
        printf 'problem and run the install again.\n' 
      } >&2
    fi
  fi
  if [ -n "$WORK" ] && [ -d "$WORK" ]; then
    rm -rf "$WORK"
  fi
}

# --- arguments ----------------------------------------------------------------

parse_args() {
  local opt val
  while [ $# -gt 0 ]; do
    opt="$1"
    case "$opt" in
      --*=*) val="${opt#*=}"; opt="${opt%%=*}"; set -- "$opt" "$val" "${@:2}" ;;
    esac
    case "$opt" in
      --ctid|--hostname|--cores|--memory|--disk|--storage|--template-storage|--bridge|--ip|--gateway|--port|--password|--pve-url|--ref|--local)
        [ $# -ge 2 ] || die "$opt needs a value"
        val="$2"
        case "$opt" in
          --ctid) CTID="$val"; CTID_GIVEN=1 ;;
          --hostname) HOSTNAME_CT="$val" ;;
          --cores) CORES="$val" ;;
          --memory) MEMORY="$val" ;;
          --disk) DISK="$val" ;;
          --storage) STORAGE="$val" ;;
          --template-storage) TEMPLATE_STORAGE="$val" ;;
          --bridge) BRIDGE="$val" ;;
          --ip) IP_CFG="$val" ;;
          --gateway) GATEWAY="$val" ;;
          --port) PORT="$val" ;;
          --password) PASSWORD="$val" ;;
          --pve-url) PVE_URL="$val"; PVE_URL_GIVEN=1 ;;
          --ref) REF="$val" ;;
          --local) LOCAL_SRC="$val" ;;
        esac
        shift 2
        ;;
      --root) TOKEN_MODE="root"; shift ;;
      --strict) TOKEN_MODE="strict"; shift ;;
      --vm-monitor) VM_MONITOR=1; shift ;;
      --ssh) SSH_MODE="yes"; shift ;;
      --no-ssh) SSH_MODE="no"; shift ;;
      --yes|-y) ASSUME_YES=1; shift ;;
      --uninstall) ACTION="uninstall"; shift ;;
      --adopt) ADOPT=1; shift ;;
      --help|-h) usage; exit 0 ;;
      *) usage >&2; die "unknown option: $opt" ;;
    esac
  done
  [ "$ADOPT" -eq 0 ] || [ "$CTID_GIVEN" -eq 1 ] || die "--adopt needs --ctid: say which container you mean"
  [ "$VM_MONITOR" -eq 0 ] || [ "$TOKEN_MODE" = "least" ] || die "--vm-monitor cannot be used with --strict or --root"
}

validate_settings() {
  [[ "$CTID" =~ ^[1-9][0-9]{2,8}$ ]] || die "--ctid must be a number from 100 up"
  [[ "$HOSTNAME_CT" =~ ^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$ ]] || die "--hostname must be a plain host name"
  [[ "$CORES" =~ ^[1-9][0-9]?$ ]] || die "--cores must be a number"
  [[ "$MEMORY" =~ ^[0-9]+$ ]] && [ "$MEMORY" -ge 512 ] || die "--memory must be at least 512 (MiB)"
  [[ "$DISK" =~ ^[0-9]+$ ]] && [ "$DISK" -ge 4 ] || die "--disk must be at least 4 (GiB)"
  [[ "$PORT" =~ ^[0-9]{1,5}$ ]] && [ "$PORT" -ge 1 ] && [ "$PORT" -le 65535 ] || die "--port must be between 1 and 65535"
  [[ "$BRIDGE" =~ ^[A-Za-z0-9._-]+$ ]] && [ -d "/sys/class/net/$BRIDGE" ] || die "bridge $BRIDGE does not exist on this host (--bridge)"
  if [ "$IP_CFG" != "dhcp" ]; then
    [[ "$IP_CFG" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}/[0-9]{1,2}$ ]] || die "--ip must look like 192.0.2.50/24 (or dhcp)"
    [ -z "$GATEWAY" ] || [[ "$GATEWAY" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || die "--gateway must be an IPv4 address"
  elif [ -n "$GATEWAY" ]; then
    warn "--gateway is only used with --ip: ignored"
    GATEWAY=""
  fi
  [ -n "$STORAGE" ] || die "no storage for containers found; pass --storage"
  pvesm status --content rootdir 2>/dev/null | awk 'NR>1{print $1}' | grep -qxF "$STORAGE" \
    || die "storage $STORAGE does not exist or does not hold containers (pvesm status --content rootdir)"
  [ -n "$TEMPLATE_STORAGE" ] || die "no storage for templates found; pass --template-storage"
  pvesm status --content vztmpl 2>/dev/null | awk 'NR>1{print $1}' | grep -qxF "$TEMPLATE_STORAGE" \
    || die "storage $TEMPLATE_STORAGE does not exist or does not hold templates (pvesm status --content vztmpl)"
  if [ -n "$PASSWORD" ]; then
    env_safe "$PASSWORD" || die "the password must not contain spaces, quotes, backticks, #, \$ or backslashes"
    [ "${#PASSWORD}" -ge 12 ] || die "the password must be at least 12 characters"
  fi
}

# --- preflight ----------------------------------------------------------------

preflight() {
  [ "$(id -u)" -eq 0 ] || die "run this as root on the Proxmox VE host"
  { [ -d /etc/pve ] && have pveversion; } || die "this is not a Proxmox VE host (no /etc/pve or pveversion). Run it in the Proxmox host shell."
  local cmd
  for cmd in pct pvesh pveum pveam pvesm perl curl openssl tar; do
    have "$cmd" || die "$cmd not found on this host"
  done
  ok "$(pveversion | cut -d/ -f1-2)"
}

# Finds an existing container to upgrade, or decides the settings for a new one.
choose_target() {
  local found=() id
  if [ "$CTID_GIVEN" -eq 1 ]; then
    [[ "$CTID" =~ ^[0-9]+$ ]] || die "--ctid must be a number"
    if ct_exists "$CTID"; then
      ct_tagged "$CTID" || die "CT $CTID exists and was not made by this script (no \"$TAG\" tag). Pick a free --ctid."
      UPGRADE=1
    fi
    return 0
  fi
  local conf
  for conf in /etc/pve/lxc/*.conf; do
    [ -f "$conf" ] || continue
    id="${conf##*/}"
    id="${id%.conf}"
    if ct_tagged "$id"; then found+=("$id"); fi
  done
  if [ "${#found[@]}" -gt 1 ]; then
    die "several containers are tagged \"$TAG\" (${found[*]}). Say which one with --ctid."
  fi
  if [ "${#found[@]}" -eq 1 ]; then
    if [ "$ACTION" = "uninstall" ] || yes_no "PocketPVE is already in CT ${found[0]}. Upgrade it?" y; then
      CTID="${found[0]}"
      UPGRADE=1
      return 0
    fi
    info "Creating another one. (Next time pass --ctid to choose directly.)"
  fi
  [ "$ACTION" = "install" ] || die "no container tagged \"$TAG\" found on this node; pass --ctid"
  CTID="$(pvesh get /cluster/nextid </dev/null)"
}

detect_defaults() {
  if [ -z "$STORAGE" ]; then
    STORAGE="$(pvesm status --content rootdir 2>/dev/null | awk 'NR>1 && $3=="active"{print $1; exit}')"
  fi
  if [ -z "$TEMPLATE_STORAGE" ]; then
    TEMPLATE_STORAGE="$(pvesm status --content vztmpl 2>/dev/null | awk 'NR>1 && $3=="active"{print $1; exit}')"
  fi
}

bridge_ip() {
  ip -4 -o addr show dev "$BRIDGE" scope global 2>/dev/null | awk '{print $4}' | cut -d/ -f1 | head -n 1
}

resolve_pve_url() {
  if [ -n "$PVE_URL" ]; then
    PVE_URL="${PVE_URL%/}"
    [[ "$PVE_URL" =~ ^https://([A-Za-z0-9._-]+)(:[0-9]+)?$ ]] || die "--pve-url must look like https://192.0.2.10:8006"
    PVE_IP="${BASH_REMATCH[1]}"
    return 0
  fi
  PVE_IP="$(bridge_ip)"
  [ -n "$PVE_IP" ] || die "$BRIDGE has no IPv4 address on this host, so the container could not reach the API. Pass --pve-url https://<address>:8006"
  PVE_URL="https://$PVE_IP:8006"
}

show_plan() {
  local net="$IP_CFG"
  [ "$net" = "dhcp" ] && net="DHCP"
  [ -z "$GATEWAY" ] || net="$net via $GATEWAY"
  cat <<EOF

${C_BOLD}PocketPVE will be installed like this:${C_OFF}

  Container    CT $CTID "$HOSTNAME_CT", unprivileged Debian, starts at boot
  Resources    $CORES core, $MEMORY MiB memory, $DISK GiB disk on $TEMPLATE_STORAGE/$STORAGE (template/disk)
  Network      $BRIDGE, $net
  Proxmox API  $PVE_URL, token $(token_user)!pocketpve-$CTID ($(token_desc))
  Login        $(if [ -n "$PASSWORD" ]; then echo "the password you chose"; else echo "a generated password, shown at the end"; fi)
  Port         $PORT

EOF
}

token_desc() {
  case "$TOKEN_MODE" in
    root) printf 'root: full rights' ;;
    strict) printf 'least privilege, strict' ;;
    *) printf 'least privilege'; [ "$VM_MONITOR" -eq 0 ] || printf ', with VM.Monitor on PVE 8' ;;
  esac
}

edit_plan() {
  local reply
  ask CTID "Container ID" "$CTID"
  ask HOSTNAME_CT "Host name" "$HOSTNAME_CT"
  ask CORES "CPU cores" "$CORES"
  ask MEMORY "Memory (MiB)" "$MEMORY"
  ask DISK "Disk (GiB)" "$DISK"
  ask STORAGE "Storage for the disk" "$STORAGE"
  ask BRIDGE "Bridge" "$BRIDGE"
  ask IP_CFG "Address: dhcp or a static one like 192.0.2.50/24" "$IP_CFG"
  if [ "$IP_CFG" != "dhcp" ]; then
    ask GATEWAY "Gateway" "$GATEWAY"
  fi
  ask PORT "Port" "$PORT"
  ask reply "Token: least (recommended), strict or root" "$TOKEN_MODE"
  case "$reply" in
    least|strict|root) TOKEN_MODE="$reply" ;;
    *) warn "unknown token kind \"$reply\": keeping $TOKEN_MODE" ;;
  esac
  if [ "$TOKEN_MODE" != "least" ] && [ "$VM_MONITOR" -eq 1 ]; then
    VM_MONITOR=0
    warn "--vm-monitor only goes with the least token: left out"
  fi
  ask_secret PASSWORD "Login password (hidden; Enter = generate one)"
}

confirm_plan() {
  local reply
  while true; do
    validate_settings
    if ct_exists "$CTID"; then
      die "CT $CTID already exists. Pick a free --ctid."
    fi
    [ "$CTID_GIVEN" -eq 0 ] || pvesh get /cluster/nextid --vmid "$CTID" >/dev/null 2>&1 </dev/null \
      || die "ID $CTID is in use (a VM or a container on another node)."
    resolve_pve_url
    show_plan
    if ! can_prompt; then
      [ "$ASSUME_YES" -eq 1 ] || die "no terminal to ask questions on. Pass --yes to accept these settings."
      return 0
    fi
    printf '%sEnter%s to install, %se%s to change these, Ctrl-C to cancel: ' "$C_BOLD" "$C_OFF" "$C_BOLD" "$C_OFF" >/dev/tty
    IFS= read -r reply </dev/tty || true
    case "$reply" in
      "") return 0 ;;
      e|E)
        [ "$PVE_URL_GIVEN" -eq 1 ] || PVE_URL=""
        CTID_GIVEN=1
        edit_plan
        ;;
      *) ;;
    esac
  done
}

ask_ssh() {
  [ -z "$SSH_MODE" ] || return 0
  SSH_MODE="no"
  can_prompt || return 0
  cat >/dev/tty <<EOF

${C_BOLD}Optional: SSH from PocketPVE to this host${C_OFF}
PocketPVE can show temperatures and open a real root shell on this node over SSH.
That means adding PocketPVE's key to /root/.ssh/authorized_keys here: ${C_YELLOW}anyone
with the PocketPVE password then has root on this host${C_OFF}, whatever the token allows.
You can turn it on later (docs/install.md, "SSH features").
EOF
  if yes_no "Enable root SSH for PocketPVE?" n; then
    SSH_MODE="yes"
  fi
}

# --- sources --------------------------------------------------------------------

fetch() {
  local url="https://raw.githubusercontent.com/$REPO/$REF/$1" auth=()
  # From a file: every user of this host can read a command line.
  if [ -n "${GITHUB_TOKEN:-}" ]; then
    (umask 077; printf 'Authorization: token %s\n' "$GITHUB_TOKEN" >"$WORK/github-header")
    auth=(-H "@$WORK/github-header")
  fi
  curl -fsSL "${auth[@]}" -o "$2" "$url" </dev/null || die "could not download $url"
}

get_sources() {
  local top
  if [ -n "$LOCAL_SRC" ]; then
    if [ -d "$LOCAL_SRC" ]; then
      top="$LOCAL_SRC"
      SOURCE_TGZ="$WORK/source.tar.gz"
      tar -C "$LOCAL_SRC" --exclude=node_modules --exclude=./dist --exclude=./.git \
        --exclude='./.env*' --exclude=./data --exclude=./shots -czf "$SOURCE_TGZ" .
    elif [ -f "$LOCAL_SRC" ]; then
      mkdir -p "$WORK/src"
      tar -C "$WORK/src" -xf "$LOCAL_SRC" --no-same-owner || die "--local $LOCAL_SRC is not a tarball tar can read"
      top="$WORK/src"
      [ -f "$top/package.json" ] || top="$(find "$WORK/src" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
      SOURCE_TGZ="$LOCAL_SRC"
    else
      die "--local $LOCAL_SRC is neither a directory nor a file"
    fi
    [ -f "$top/install.sh" ] && [ -f "$top/scripts/pve-setup.sh" ] \
      || die "--local $LOCAL_SRC does not look like PocketPVE (install.sh or scripts/pve-setup.sh missing)"
    cp "$top/install.sh" "$WORK/install.sh"
    cp "$top/scripts/pve-setup.sh" "$WORK/pve-setup.sh"
    ok "Source: $LOCAL_SRC"
  elif [ -n "$SCRIPT_DIR" ] && [ -f "$SCRIPT_DIR/pve-setup.sh" ] && [ -f "$SCRIPT_DIR/../install.sh" ]; then
    # Run from a checkout: use its scripts; install.sh still downloads the app at --ref.
    cp "$SCRIPT_DIR/pve-setup.sh" "$WORK/pve-setup.sh"
    cp "$SCRIPT_DIR/../install.sh" "$WORK/install.sh"
    ok "Scripts from $SCRIPT_DIR/..; app from github.com/$REPO at $REF"
  else
    fetch scripts/pve-setup.sh "$WORK/pve-setup.sh"
    fetch install.sh "$WORK/install.sh"
    ok "Source: github.com/$REPO at $REF"
  fi
  SETUP_SH="$WORK/pve-setup.sh"
  INSTALL_SH="$WORK/install.sh"
  { bash -n "$SETUP_SH" && bash -n "$INSTALL_SH"; } || die "the downloaded scripts are damaged"
}

# --- container --------------------------------------------------------------------

find_template() {
  local arch os list available="" name
  arch="$(dpkg --print-architecture 2>/dev/null || echo amd64)"
  list="$(pveam list "$TEMPLATE_STORAGE" 2>/dev/null </dev/null | awk 'NR>1{print $1}')"
  # Debian 13 first (already present, else downloaded), then Debian 12 the same way.
  for os in debian-13 debian-12; do
    TEMPLATE="$(grep -E "/${os}-standard_[^/]*_${arch}\.tar\.(zst|gz|xz)$" <<<"$list" | sort -V | tail -n 1 || true)"
    if [ -n "$TEMPLATE" ]; then
      ok "Template $TEMPLATE"
      return 0
    fi
    if [ -z "$available" ]; then
      info "Looking up the Debian templates (pveam update)"
      pveam update >/dev/null 2>&1 </dev/null || warn "pveam update failed; trying the cached list"
      available="$(pveam available --section system 2>/dev/null </dev/null | awk '{print $2}')"
      available="${available:-none}"
    fi
    name="$(grep -E "^${os}-standard_.*_${arch}\.tar\.(zst|gz|xz)$" <<<"$available" | sort -V | tail -n 1 || true)"
    if [ -n "$name" ]; then
      info "Downloading $name"
      pveam download "$TEMPLATE_STORAGE" "$name" >"$LOG" 2>&1 </dev/null || { tail -n 20 "$LOG" >&2; die "pveam download $name failed"; }
      TEMPLATE="$TEMPLATE_STORAGE:vztmpl/$name"
      ok "Template $TEMPLATE downloaded"
      return 0
    fi
  done
  die "no Debian 13 or 12 template for $arch on $TEMPLATE_STORAGE or in 'pveam available'"
}

create_ct() {
  local net="name=eth0,bridge=$BRIDGE,ip=$IP_CFG" desc features=()
  [ "$IP_CFG" = "dhcp" ] || [ -z "$GATEWAY" ] || net="$net,gw=$GATEWAY"
  desc="PocketPVE, installed by scripts/pve-install.sh.
API token: $(token_user)!pocketpve-$CTID
Upgrade: run pve-install.sh again. Remove: pve-install.sh --uninstall --ctid $CTID
$ID_LABEL=$INSTALL_ID"
  # Nesting only where Proxmox asks for it: systemd 257 (Debian 13) warns without it.
  # Debian 12 runs without it, and PocketPVE itself does not need it.
  case "$TEMPLATE" in
    */debian-12-*) ;;
    *) features=(--features nesting=1) ;;
  esac
  info "Creating CT $CTID"
  if ! pct create "$CTID" "$TEMPLATE" \
      --hostname "$HOSTNAME_CT" --cores "$CORES" --memory "$MEMORY" --swap "$SWAP" \
      --rootfs "$STORAGE:$DISK" --net0 "$net" --unprivileged 1 --onboot 1 "${features[@]}" \
      --timezone host --tags "$TAG" --description "$desc" >"$LOG" 2>&1 </dev/null; then
    tail -n 20 "$LOG" >&2
    ct_exists "$CTID" && CREATED_CT=1
    die "pct create failed"
  fi
  CREATED_CT=1
  # Proxmox's own warnings, not the LVM thin-pool notes it repeats on every create.
  grep '^WARN:' "$LOG" | sed 's/^/    /' >&2 || true
  pct start "$CTID" >"$LOG" 2>&1 </dev/null || { tail -n 20 "$LOG" >&2; die "pct start $CTID failed"; }
  ok "CT $CTID created and started"
}

wait_for_network() {
  local _
  if ! ct_running "$CTID"; then
    pct start "$CTID" >"$LOG" 2>&1 </dev/null || { tail -n 20 "$LOG" >&2; die "pct start $CTID failed"; }
  fi
  for _ in $(seq 1 60); do
    CT_IP="$(pct exec "$CTID" -- ip -4 -o addr show scope global </dev/null 2>/dev/null | awk '{print $4}' | cut -d/ -f1 | head -n 1 || true)"
    # The container's own answer, printed and put into a URL below: an address or nothing.
    [[ "$CT_IP" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || CT_IP=""
    if [ -n "$CT_IP" ] && pct exec "$CTID" -- getent hosts deb.debian.org </dev/null >/dev/null 2>&1; then
      ok "Container address $CT_IP"
      return 0
    fi
    sleep 2
  done
  [ -n "$CT_IP" ] || die "CT $CTID got no IPv4 address in 2 minutes (DHCP on $BRIDGE?)"
  die "CT $CTID ($CT_IP) cannot resolve deb.debian.org: check its DNS and internet access"
}

# --- token ----------------------------------------------------------------------------

create_token() {
  local user name out err args=()
  user="$(token_user)"
  name="pocketpve-$CTID"
  if token_exists "$user!$name"; then
    die "the API token $user!$name already exists. It is left alone: delete it if it is
       left over from an old install (pveum user token remove $user $name), or pick another --ctid."
  fi
  if [ "$TOKEN_MODE" != "root" ] && ! user_exists "$user"; then
    CREATED_USER="$user"
  fi
  case "$TOKEN_MODE" in
    root) args=(--root) ;;
    strict) args=(--strict) ;;
  esac
  [ "$VM_MONITOR" -eq 0 ] || args+=(--vm-monitor)
  out="$WORK/setup.out"
  err="$WORK/setup.err"
  if ! bash "$SETUP_SH" "${args[@]}" --token-name "$name" >"$out" 2>"$err" </dev/null; then
    cat "$err" >&2
    die "pve-setup.sh failed"
  fi
  sed -n 's/^==> /    /p' "$err"
  TOKEN_ID="$(sed -n 's/^PVE_TOKEN_ID=//p' "$out")"
  TOKEN_SECRET="$(sed -n 's/^PVE_TOKEN_SECRET=//p' "$out")"
  FINGERPRINT="$(sed -n 's/^PVE_FINGERPRINT=//p' "$out")"
  rm -f "$out"
  [ "$TOKEN_ID" = "$user!$name" ] || die "pve-setup.sh did not report the token $user!$name"
  case "$TOKEN_SECRET" in
    ""|"<"*) die "pve-setup.sh did not return a new secret for $TOKEN_ID" ;;
  esac
  CREATED_TOKEN="$TOKEN_ID"
  case "$FINGERPRINT" in "<"*) FINGERPRINT="" ;; esac
  [ -n "$FINGERPRINT" ] || die "could not read this host's certificate fingerprint (openssl)"
  ok "Token $TOKEN_ID"
}

# An upgrade does not touch the token: say so when an option asked for another one.
kept_token_note() {
  case "$TOKEN_MODE" in
    strict)
      warn "an upgrade keeps the API token's rights, so --strict changes nothing here. To narrow
      them, run on this host: pve-setup.sh --strict --token-name pocketpve-$CTID
      (it changes the PocketPVE role, for every install that uses it). It does not change a
      root@pam token: replace that one with a new one." ;;
    root) warn "an upgrade keeps the API token, so --root changes nothing here." ;;
  esac
  [ "$VM_MONITOR" -eq 0 ] || warn "an upgrade keeps the API token's rights, so --vm-monitor changes nothing here. To add
      it (PVE 8), run on this host: pve-setup.sh --vm-monitor --token-name pocketpve-$CTID"
}

# --- install inside the container -----------------------------------------------------

run_install() {
  local args=(--yes) env_file="$WORK/install.env"
  if [ -n "$LOCAL_SRC" ]; then
    pct push "$CTID" "$SOURCE_TGZ" /root/pocketpve-source.tar.gz </dev/null
    args+=(--local /root/pocketpve-source.tar.gz)
  else
    args+=(--ref "$REF")
  fi
  pct push "$CTID" "$INSTALL_SH" /root/pocketpve-install.sh </dev/null
  (
    umask 077
    : >"$env_file"
    if [ "$UPGRADE" -eq 0 ]; then
      {
        # %q: the file is sourced by bash, and a password may hold ; & | ( ) < >.
        printf 'PVE_URL=%q\n' "$PVE_URL"
        printf 'PVE_TOKEN_ID=%q\n' "$TOKEN_ID"
        printf 'PVE_TOKEN_SECRET=%q\n' "$TOKEN_SECRET"
        printf 'PVE_FINGERPRINT=%q\n' "$FINGERPRINT"
        printf 'APP_PASSWORD=%q\n' "$PASSWORD"
        printf 'PORT=%q\n' "$PORT"
        printf 'POCKETPVE_LISTEN=0.0.0.0\n'
        # PocketPVE must never stop or delete the container it runs in.
        printf 'PROTECTED_VMIDS=%s\n' "$CTID"
      } >"$env_file"
    fi
    if [ -n "${GITHUB_TOKEN:-}" ]; then
      printf 'GITHUB_TOKEN=%q\n' "$GITHUB_TOKEN" >>"$env_file"
    fi
  )
  # Secrets travel in a mode-600 file, never on a command line.
  pct push "$CTID" "$env_file" /root/.pocketpve-install.env --perms 0600 </dev/null
  rm -f "$env_file"

  info "Running install.sh in CT $CTID (Node.js, dependencies and build: a few minutes)"
  # shellcheck disable=SC2016
  if ! pct exec "$CTID" -- bash -c '
        set -a; . /root/.pocketpve-install.env; set +a
        rm -f /root/.pocketpve-install.env
        bash /root/pocketpve-install.sh "$@"
        rc=$?
        rm -f /root/pocketpve-install.sh /root/pocketpve-source.tar.gz
        exit $rc' _ "${args[@]}" </dev/null 2>&1 | tee "$LOG" | clean | show_progress; then
    printf '\n%sinstall.sh failed in CT %s. Its last lines:%s\n' "$C_RED" "$CTID" "$C_OFF" >&2
    tail -n 30 "$LOG" | clean >&2
    die "the install inside CT $CTID failed. Log in with: pct enter $CTID"
  fi
  ok "PocketPVE installed in CT $CTID"
}

# Shows install.sh's steps, results and warnings, not its closing summary.
show_progress() {
  local line
  while IFS= read -r line; do
    case "$line" in
      "==> "*) printf '    %s\n' "${line#==> }" ;;
      "    ok  "*|*"warning:"*) printf '      %s\n' "${line#    }" ;;
    esac
  done
}

# --- SSH ------------------------------------------------------------------------------------

setup_ssh() {
  local pub key_line ak="/root/.ssh/authorized_keys" kh="$WORK/known_hosts" f
  step "SSH from PocketPVE to this host"
  # One line only: whatever follows would land in authorized_keys as further keys.
  pub="$(ct head -n 1 "$APP_DIR/data/.ssh/id_ed25519.pub" 2>/dev/null || true)"
  [[ "$pub" =~ ^ssh-ed25519\ [A-Za-z0-9+/=]+(\ |$) ]] || die "no SSH key found in CT $CTID ($APP_DIR/data/.ssh/id_ed25519.pub)"
  key_line="$(awk '{print $1, $2}' <<<"$pub") pocketpve-$CTID (PocketPVE in CT $CTID: root SSH for the host shell and temperatures)"
  mkdir -p /root/.ssh
  chmod 700 /root/.ssh
  if [ -f "$ak" ] && grep -qF "$(awk '{print $2}' <<<"$pub")" "$ak"; then
    ok "Key already in $ak"
  else
    if [ -s "$ak" ] && [ -n "$(tail -c 1 "$ak")" ]; then
      printf '\n' >>"$ak"
    fi
    printf '%s\n' "$key_line" >>"$ak"
    ADDED_KEY=1
    ok "Key added to $ak (comment: pocketpve-$CTID)"
  fi

  # The host's own keys, so the container never has to trust the first connection.
  : >"$kh"
  for f in /etc/ssh/ssh_host_ed25519_key.pub /etc/ssh/ssh_host_ecdsa_key.pub /etc/ssh/ssh_host_rsa_key.pub; do
    [ -r "$f" ] && printf '%s %s\n' "$PVE_IP" "$(awk '{print $1, $2}' "$f")" >>"$kh"
  done
  [ -s "$kh" ] || die "no SSH host keys found in /etc/ssh"
  pct push "$CTID" "$kh" /root/.pocketpve-known_hosts </dev/null
  # shellcheck disable=SC2016
  ct bash -c '
    # As the service user: it owns that directory, so root must not follow links in it.
    f="$1/data/.ssh/known_hosts"
    as_svc() { runuser -u pocketpve -- "$@"; }
    as_svc touch "$f"
    while IFS= read -r l; do
      as_svc grep -qxF "$l" "$f" || printf "%s\n" "$l" | as_svc tee -a "$f" >/dev/null
    done </root/.pocketpve-known_hosts
    rm -f /root/.pocketpve-known_hosts
    as_svc chmod 600 "$f"
    if grep -q "^SSH_TARGET=" "$1/.env"; then
      [ "$(sed -n "s/^SSH_TARGET=//p" "$1/.env" | head -n 1)" = "$2" ] || echo "other"
    else
      printf "SSH_TARGET=%s\n" "$2" >>"$1/.env"
      echo "added"
    fi' _ "$APP_DIR" "root@$PVE_IP" >"$WORK/ssh.out"
  case "$(cat "$WORK/ssh.out")" in
    added) ok "SSH_TARGET=root@$PVE_IP" ;;
    other) warn "$APP_DIR/.env already has a different SSH_TARGET; left as it is" ;;
    *) ok "SSH_TARGET already set" ;;
  esac
  ok "Host keys of $PVE_IP recorded in $APP_DIR/data/.ssh/known_hosts"
  ct systemctl restart pocketpve | clean
  if ct runuser -u pocketpve -- env HOME="$APP_DIR/data" ssh -o BatchMode=yes -o ConnectTimeout=10 \
      "root@$PVE_IP" true >/dev/null 2>&1; then
    ok "The service user can log in to this host over SSH"
  else
    warn "A test SSH login from CT $CTID to root@$PVE_IP failed. Check sshd on this host"
    warn "(PermitRootLogin must allow keys) and docs/install.md, \"SSH features\"."
  fi
  SSH_DONE=1
}

# --- finish ---------------------------------------------------------------------------------

wait_app() {
  local _
  for _ in $(seq 1 30); do
    if curl -fsS -m 3 "http://$CT_IP:$PORT/api/health" 2>/dev/null </dev/null | grep -q '"ok":true'; then
      ok "http://$CT_IP:$PORT answers from this host"
      return 0
    fi
    sleep 1
  done
  warn "http://$CT_IP:$PORT does not answer from this host (a firewall?). Check: pct exec $CTID -- systemctl status pocketpve"
}

summary() {
  local url="http://$CT_IP:$PORT" line="=============================================================================="
  local token_line ssh_line
  token_line="${TOKEN_ID:-${INSTALL_TOKEN:-$(ct_token)}}"
  if [ "$SSH_DONE" -eq 1 ]; then
    ssh_line="on: root@$PVE_IP (anyone with the password has root on this host)"
  elif ct grep -q '^SSH_TARGET=' "$APP_DIR/.env" >/dev/null 2>&1; then
    ssh_line="on (unchanged)"
  else
    ssh_line="off (enable later: re-run with --ssh)"
  fi
  printf '\n%s%s%s\n' "$C_GREEN" "$line" "$C_OFF"
  if [ "$UPGRADE" -eq 1 ]; then
    printf '  %sPocketPVE is upgraded%s\n' "$C_BOLD" "$C_OFF"
  else
    printf '  %sPocketPVE is ready%s\n' "$C_BOLD" "$C_OFF"
  fi
  printf '%s%s%s\n' "$C_GREEN" "$line" "$C_OFF"
  printf '  Open        %s%s%s\n' "$C_BOLD" "$url" "$C_OFF"
  if [ "$UPGRADE" -eq 1 ]; then
    printf '  Password    unchanged (APP_PASSWORD in %s/.env in the container)\n' "$APP_DIR"
  elif [ "$PASSWORD_GENERATED" -eq 1 ]; then
    printf '  Password    %s%s%s   (shown only now: save it)\n' "$C_BOLD" "$PASSWORD" "$C_OFF"
  else
    printf '  Password    the one you chose\n'
  fi
  printf '  Container   CT %s (%s), starts at boot\n' "$CTID" "$(pct config "$CTID" </dev/null | sed -n 's/^hostname: //p')"
  printf '  API token   %s\n' "$token_line"
  printf '  SSH         %s\n' "$ssh_line"
  printf '%s%s%s\n' "$C_GREEN" "$line" "$C_OFF"
  cat <<EOF

${C_BOLD}Next: HTTPS${C_OFF}, needed to install the app on your phone. With Tailscale in the container:

  pct set $CTID --dev0 /dev/net/tun && pct reboot $CTID
  pct enter $CTID
  curl -fsSL https://tailscale.com/install.sh | sh && tailscale up
  tailscale serve --bg $PORT        # then open https://$(pct config "$CTID" </dev/null | sed -n 's/^hostname: //p').<tailnet>.ts.net
  echo 'APP_ALLOWED_HOSTS=<that name>' >> $APP_DIR/.env && systemctl restart pocketpve

Other ways (Caddy, Nginx Proxy Manager): docs/install.md, "Step 3: HTTPS and your phone".

${C_BOLD}Upgrade${C_OFF}    run the same command again on this host (it finds CT $CTID by its tag),
           or from inside the container (keeps $APP_DIR/.env):
             pct exec $CTID -- bash -c 'curl -fsSL https://raw.githubusercontent.com/$REPO/main/install.sh | bash'

${C_BOLD}Remove${C_OFF}     run this script with --uninstall --ctid $CTID, or by hand:
             pct stop $CTID; pct destroy $CTID --purge
             pveum user token remove ${token_line%%!*} ${token_line#*!}
EOF
  if [ "$SSH_DONE" -eq 1 ] || [ "$ssh_line" = "on (unchanged)" ]; then
    printf '             and delete the line ending in "pocketpve-%s" from /root/.ssh/authorized_keys\n' "$CTID"
  fi
}

# The token recorded in the container's description by this script, if any.
ct_token() {
  pct config "$CTID" </dev/null 2>/dev/null | sed -n 's/^description: //p' | sed 's/%0A/\n/g; s/%3A/:/g' \
    | sed -n 's/^API token: *\([^[:space:]]*\).*/\1/p' | head -n 1 \
    | grep -E "^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+!pocketpve-$CTID\$" || true
}

# --- uninstall ------------------------------------------------------------------------------

uninstall() {
  local token ak="/root/.ssh/authorized_keys" real tmp
  [ "$UPGRADE" -eq 1 ] || die "CT $CTID does not exist"
  find_install
  if [ "$INSTALL_STATE" != "match" ] && [ "$ADOPT" -eq 0 ]; then
    die "CT $CTID (host name $(ct_hostname)) has the \"$TAG\" tag, but it cannot be shown to be the
       container this script made: that takes the API token pocketpve-$CTID and the same
       install id in the token and in the container's notes. Nothing was removed. If it is
       your PocketPVE container, run this again with --uninstall --adopt --ctid $CTID."
  fi
  token="${INSTALL_TOKEN:-$(ct_token)}"
  # Only a token this script names: <user>!pocketpve-<ctid>.
  [[ "$token" =~ ^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+!pocketpve-$CTID$ ]] || token=""
  cat <<EOF

This removes:
  * CT $CTID ($(pct config "$CTID" </dev/null | sed -n 's/^hostname: //p')) and its disks
  * the API token ${token:-(none recorded for this container)}
  * lines ending in "pocketpve-$CTID" in $ak, if any
The user pocketpve@pve and the role PocketPVE stay (other installs may use them).
EOF
  if [ "$ASSUME_YES" -eq 0 ]; then
    can_prompt || die "no terminal to confirm on. Pass --yes."
    yes_no "Remove PocketPVE in CT $CTID?" n || die "Nothing was removed."
  fi
  if ct_running "$CTID"; then
    pct stop "$CTID" </dev/null
  fi
  pct destroy "$CTID" --purge </dev/null >/dev/null
  ok "CT $CTID destroyed"
  if [ -n "$token" ] && token_exists "$token"; then
    pveum user token remove "${token%%!*}" "${token#*!}" </dev/null >/dev/null
    ok "Token $token removed"
  fi
  if [ -f "$ak" ] && grep -q " pocketpve-$CTID (PocketPVE" "$ak"; then
    # /root/.ssh/authorized_keys is a link into /etc/pve on Proxmox: rewrite in place.
    real="$(readlink -f "$ak")"
    tmp="$WORK/ak"
    grep -v " pocketpve-$CTID (PocketPVE" "$real" >"$tmp" || true
    cat "$tmp" >"$real"
    ok "SSH key removed from $ak"
  fi
  printf '\n%sPocketPVE in CT %s is removed.%s\n' "$C_GREEN" "$CTID" "$C_OFF"
}

# --- main -------------------------------------------------------------------------------------

# The directory of this script's sibling files, only when it runs from its own file.
# Under `bash -c "$(curl ...)"` or a pipe nothing from the current directory is used.
find_script_dir() {
  if [ -n "$SELF" ] && [ "$SELF" = "$0" ] && [ -f "$SELF" ] \
      && grep -qxF '# PocketPVE: one-command install from the Proxmox VE host shell.' "$SELF"; then
    SCRIPT_DIR="$(cd "$(dirname "$SELF")" && pwd)"
  fi
}

main() {
  find_script_dir
  parse_args "$@"
  umask 022
  WORK="$(mktemp -d "${TMPDIR:-/tmp}/pocketpve-pve-install.XXXXXX")"
  LOG="$WORK/command.log"
  trap on_exit EXIT

  printf '%sPocketPVE installer for the Proxmox VE host%s\n' "$C_BOLD" "$C_OFF"
  step "Checking this host"
  preflight
  choose_target

  if [ "$ACTION" = "uninstall" ]; then
    uninstall
    FINISHED=1
    return 0
  fi

  if [ "$UPGRADE" -eq 1 ]; then
    claim_install
    step "Upgrading PocketPVE in CT $CTID"
    kept_token_note
    # A --pve-url given on the command line is checked now; otherwise the address comes
    # from the install's .env below, and the bridge default only if --ssh needs one.
    [ "$PVE_URL_GIVEN" -eq 0 ] || resolve_pve_url
    get_sources
    wait_for_network
    ct test -f "$APP_DIR/.pocketpve-install" >/dev/null 2>&1 \
      || die "CT $CTID has no PocketPVE install in $APP_DIR. Remove it, or pick another --ctid for a new one."
    PORT="$(ct sed -n 's/^PORT=//p' "$APP_DIR/.env" | head -n 1)"
    [[ "$PORT" =~ ^[0-9]{1,5}$ ]] || PORT=8600
    if [ "$PVE_URL_GIVEN" -eq 0 ]; then
      # The address the install already uses (it matters for --ssh).
      local url
      url="$(ct sed -n 's/^PVE_URL=//p' "$APP_DIR/.env" | head -n 1)"
      if [[ "$url" =~ ^https://([A-Za-z0-9._-]+)(:[0-9]+)?$ ]]; then
        PVE_URL="$url"
        PVE_IP="${BASH_REMATCH[1]}"
      fi
    fi
    if [ -z "$PVE_URL" ] && [ "$SSH_MODE" = "yes" ]; then
      resolve_pve_url
    fi
    run_install
  else
    detect_defaults
    confirm_plan
    ask_ssh
    if [ -z "$PASSWORD" ]; then
      PASSWORD="$(gen_password)"
      PASSWORD_GENERATED=1
    fi
    step "Getting the install scripts"
    get_sources
    step "Container"
    if token_exists "$(token_user)!pocketpve-$CTID"; then
      die "the API token $(token_user)!pocketpve-$CTID already exists. It is left alone: delete it
       if it is left over from an old install, or pick another --ctid."
    fi
    find_template
    INSTALL_ID="$(new_install_id)"
    create_ct
    wait_for_network
    step "API token"
    create_token
    set_token_id "$TOKEN_ID" "$INSTALL_ID"
    ID_RECORDED=1
    step "Installing PocketPVE"
    run_install
  fi
  if [ "$SSH_MODE" = "yes" ]; then
    setup_ssh
  fi
  wait_app
  FINISHED=1
  summary
}

main "$@"
