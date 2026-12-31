#!/usr/bin/env bash
# PocketPVE installer.
#
#   curl -fsSL https://ibnuhx.com/pocketpve/install.sh | sudo bash
#
# Installs PocketPVE on a Debian 12/13 or Ubuntu 22.04+ machine (VM or LXC container;
# not on the Proxmox VE host itself). Running it again upgrades and keeps your settings.
# See `install.sh --help` and docs/install.md.
#
# Everything lives in functions and `main` is called on the very last line, so a
# download that was cut off cannot run half a script.
set -euo pipefail

DEFAULT_REPO="ibnuh/pocketpve"
DEFAULT_IMAGE="ghcr.io/ibnuh/pocketpve"
NODE_MAJOR=24            # package.json "engines": node >=24
PNPM_FALLBACK="12.18.0"  # only if the fetched package.json lacks "packageManager" (a fork)
SERVICE="pocketpve"
SVC_USER="pocketpve"

# Settings; each has a flag and most an environment variable (see usage).
REPO="${POCKETPVE_REPO:-$DEFAULT_REPO}"
REF="${POCKETPVE_REF:-}"
DIR="${POCKETPVE_DIR:-/opt/pocketpve}"
LOCAL_SRC=""
IMAGE="${POCKETPVE_IMAGE:-}"
MODE=""                  # native | docker (empty: decide later)
ASSUME_YES=0
UNINSTALL=0
CFG_PVE_URL="${PVE_URL:-}"
CFG_TOKEN_ID="${PVE_TOKEN_ID:-}"
CFG_TOKEN_SECRET="${PVE_TOKEN_SECRET:-}"
CFG_PASSWORD="${APP_PASSWORD:-}"
CFG_FINGERPRINT="${PVE_FINGERPRINT:-}"
CFG_CA_FILE="${PVE_CA_FILE:-}"
CFG_PORT="${PORT:-}"
CFG_LISTEN="${POCKETPVE_LISTEN:-}"

PASSWORD_GENERATED=0
TRUST_NOTE=""
WORK=""
LOG=""
NODE_BIN=""
SYSTEMD=0
FRESH=1
SVC_STOPPED=0                   # 1 while an upgrade has the running service stopped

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
PocketPVE installer

  curl -fsSL https://ibnuhx.com/pocketpve/install.sh | sudo bash
  curl -fsSL .../install.sh | sudo bash -s -- [options]
  sudo bash install.sh [options]

Run it on a Debian 12/13 or Ubuntu 22.04+ machine, VM or LXC container. Not on
the Proxmox VE host. Running it again upgrades PocketPVE and keeps .env.

Connection (asked interactively when not given; environment variable in brackets)
  --pve-url URL          Proxmox API address, e.g. https://pve.example.lan:8006  [PVE_URL]
  --token-id ID          API token id, e.g. pocketpve@pve!pocketpve              [PVE_TOKEN_ID]
  --token-secret SECRET  API token secret. Prefer the environment variable:
                         arguments are visible in the process list.              [PVE_TOKEN_SECRET]
  --fingerprint FP       SHA-256 fingerprint of the Proxmox certificate          [PVE_FINGERPRINT]
  --ca-file PATH         Proxmox CA certificate (/etc/pve/pve-root-ca.pem),
                         instead of a fingerprint                                [PVE_CA_FILE]
  --password PASSWORD    Password for the PocketPVE login; generated when empty.
                         Prefer APP_PASSWORD=... in the environment.             [APP_PASSWORD]

Install
  --port N               Port to listen on (default 8600)                        [PORT]
  --listen ADDR          Address to listen on (default 0.0.0.0 = reachable from
                         your network; 127.0.0.1 = only through a reverse proxy
                         or `tailscale serve` on this machine)                   [POCKETPVE_LISTEN]
  --dir PATH             Install directory, new or empty (default /opt/pocketpve) [POCKETPVE_DIR]
  --docker               Run the container image with Docker Compose instead of
                         installing Node.js and a systemd service
  --image IMAGE          Container image for --docker                            [POCKETPVE_IMAGE]
  --ref REF              Git branch, tag or commit to install (default main).
                         With --docker: the image tag (main -> edge, v1.2.3 -> 1.2.3)  [POCKETPVE_REF]
  --local PATH           Install from a checked-out directory or a source tarball
                         instead of downloading from GitHub
  --yes, -y              Never ask: use the given values and defaults, and trust
                         the certificate the Proxmox host presents (shown in the output)
  --uninstall            Stop and remove PocketPVE, including its .env
  --help, -h             Show this help

Optional settings picked up from the environment on a first install:
  PROTECTED_VMIDS, READ_ONLY, SSH_TARGET, SSH_PORT, APP_ALLOWED_HOSTS
USAGE
}

# --- small helpers ------------------------------------------------------------

cleanup() {
  # Stopped for an upgrade that did not get as far as replacing it: the old version runs on.
  if [ "$SVC_STOPPED" -eq 1 ]; then
    systemctl start "$SERVICE" >/dev/null 2>&1 || true
  fi
  if [ -n "$WORK" ] && [ -d "$WORK" ]; then
    rm -rf "$WORK"
  fi
}

# quiet DESCRIPTION COMMAND...: run with output captured; show it only on failure.
quiet() {
  local what="$1"
  shift
  if ! "$@" >"$LOG" 2>&1 </dev/null; then
    printf '\n%s%s failed. Last lines of output:%s\n' "$C_RED" "$what" "$C_OFF" >&2
    tail -n 40 "$LOG" >&2 || true
    exit 1
  fi
}

have() { command -v "$1" >/dev/null 2>&1; }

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

# ask_secret VARNAME "Question": input is not shown.
ask_secret() {
  local __var="$1" __text="$2" __reply=""
  printf '%s%s%s: ' "$C_BOLD" "$__text" "$C_OFF" >/dev/tty
  IFS= read -rs __reply </dev/tty || true
  printf '\n' >/dev/tty
  printf -v "$__var" '%s' "$__reply"
}

confirm() {
  local reply=""
  if [ "$ASSUME_YES" -eq 1 ]; then
    return 0
  fi
  can_prompt || return 1
  printf '%s%s%s [y/N]: ' "$C_BOLD" "$1" "$C_OFF" >/dev/tty
  IFS= read -r reply </dev/tty || true
  case "$reply" in y|Y|yes|YES|Yes) return 0 ;; *) return 1 ;; esac
}

random_hex() { od -An -N"$1" -tx1 /dev/urandom | tr -d ' \n'; }

# Values end up in an env file read by node, Docker and Compose, whose parsers differ on
# quotes, '#', '$' and spaces. Refusing those characters keeps one file valid for all.
env_safe() {
  case "$1" in
    *[[:space:]\"\'\`\#\$\\]*) return 1 ;;
    "") return 1 ;;
    *) return 0 ;;
  esac
}

# The value of KEY in an env file (first match, surrounding quotes removed).
env_get() {
  sed -n "s/^$2=//p" "$1" 2>/dev/null | head -n 1 | sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'\$/\1/"
}

# The server refuses to start when one of these holds anything else.
SWITCHES="READ_ONLY ALLOW_ACCESS_WRITES AUTH_REQUIRE_2FA OIDC_ONLY PVE_INSECURE ACTIVITY_LOG"

is_switch() {
  case "${1,,}" in ""|1|true|yes|on|0|false|no|off) return 0 ;; *) return 1 ;; esac
}

# The value of KEY in an env file as the service will get it: the last one, without the quotes
# or comment that Node (native) and Compose (--docker) take off.
env_read() {
  local value
  value="$(sed -n "s/^[[:space:]]*\(export[[:space:]]\{1,\}\)\{0,1\}$2[[:space:]]*=[[:space:]]*//p" "$1" | tail -n 1)"
  case "$value" in
    \"*\"*) value="${value#\"}"; value="${value%%\"*}" ;;
    \'*\'*) value="${value#\'}"; value="${value%%\'*}" ;;
    *)
      if [ "$MODE" = "docker" ]; then
        value="${value%%[[:space:]]#*}"
      else
        value="${value%%#*}"
      fi ;;
  esac
  value="${value#"${value%%[![:space:]]*}"}"
  printf '%s' "${value%"${value##*[![:space:]]}"}"
}

# What a command run as the service user gets from this shell's environment. Everything else
# is dropped: it can hold the GitHub token, the Proxmox token secret and the login password,
# and dependency install and build scripts run this way.
SVC_ENV="LANG HTTP_PROXY HTTPS_PROXY NO_PROXY ALL_PROXY http_proxy https_proxy no_proxy all_proxy NODE_EXTRA_CA_CERTS"

as_svc() {
  local name keep="" cmd
  for name in $SVC_ENV; do
    [ -z "${!name+set}" ] || keep+="export $name=$(printf '%q' "${!name}")"$'\n'
  done
  if have runuser; then
    cmd=(runuser -u "$SVC_USER" -- "$@")
  else
    # shellcheck disable=SC2016
    cmd=(su -s /bin/sh "$SVC_USER" -c 'exec "$0" "$@"' -- "$@")
  fi
  # The kept values come in on fd 3: a proxy address may carry a password, and every user
  # of this machine can read a command line.
  # shellcheck disable=SC2016
  env -i "PATH=$PATH" "$BASH" -c '. /dev/fd/3; exec 3<&-; exec "$@"' _ "${cmd[@]}" 3<<<"$keep"
}

# Does process directory $2 (under $1) belong to this system? Docker on this machine may run a
# database under the same number: its processes are in a PID namespace of their own. One in our
# own cgroup came from this very run, in whatever namespace it put itself.
is_local_process() {
  local own
  own="$(cat "$1/self/cgroup" 2>/dev/null || true)"
  if [ -n "$own" ] && [ "$own" = "$(cat "$2/cgroup" 2>/dev/null || true)" ]; then
    return 0
  fi
  [ "$(readlink "$1/self/ns/pid" 2>/dev/null)" = "$(readlink "$2/ns/pid" 2>/dev/null)" ]
}

# Ends every process of the service user: a running service, or one a build script left
# behind. While one lives it can change files under root's hands.
stop_svc_processes() {
  local proc="${1:-/proc}" uid dir left _
  uid="$(id -u "$SVC_USER")"
  [ "$uid" != "0" ] || die "The user $SVC_USER must not be root."
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    left=0
    for dir in "$proc"/[0-9]*; do
      awk -v u="$uid" '/^State:/ && $2 == "Z" {exit} /^Uid:/ {for (i = 2; i <= 5; i++) if ($i == u) f = 1; exit} END {exit !f}' \
        "$dir/status" 2>/dev/null || continue
      is_local_process "$proc" "$dir" || continue
      left=1
      kill -KILL "${dir##*/}" 2>/dev/null || true
    done
    [ "$left" -eq 1 ] || return 0
    sleep 1
  done
  die "Processes of the user $SVC_USER keep running. Stop them, then run the installer again."
}

# --- argument parsing ---------------------------------------------------------

parse_args() {
  local opt val password_flag=0
  while [ $# -gt 0 ]; do
    opt="$1"
    val=""
    case "$opt" in
      --*=*) val="${opt#*=}"; opt="${opt%%=*}"; set -- "$opt" "$val" "${@:2}" ;;
    esac
    case "$opt" in
      --pve-url|--token-id|--token-secret|--password|--fingerprint|--ca-file|--port|--listen|--dir|--ref|--local|--image)
        [ $# -ge 2 ] || die "$opt needs a value"
        val="$2"
        case "$opt" in
          --pve-url) CFG_PVE_URL="$val" ;;
          --token-id) CFG_TOKEN_ID="$val" ;;
          --token-secret) CFG_TOKEN_SECRET="$val" ;;
          --password) CFG_PASSWORD="$val"; password_flag=1 ;;
          --fingerprint) CFG_FINGERPRINT="$val" ;;
          --ca-file) CFG_CA_FILE="$val" ;;
          --port) CFG_PORT="$val" ;;
          --listen) CFG_LISTEN="$val" ;;
          --dir) DIR="$val" ;;
          --ref) REF="$val" ;;
          --local) LOCAL_SRC="$val" ;;
          --image) IMAGE="$val" ;;
        esac
        shift 2
        ;;
      --docker) MODE="docker"; shift ;;
      --yes|-y) ASSUME_YES=1; shift ;;
      --uninstall) UNINSTALL=1; shift ;;
      --help|-h) usage; exit 0 ;;
      *) usage >&2; die "unknown option: $opt" ;;
    esac
  done

  [ "$password_flag" -eq 0 ] \
    || warn "--password is visible in the process list. Prefer APP_PASSWORD=... in the environment."

  case "$DIR" in
    /*) ;;
    *) die "--dir must be an absolute path" ;;
  esac
  # It goes unquoted into the systemd unit and, on an uninstall, into rm -rf.
  [[ "$DIR" =~ ^[A-Za-z0-9._/+-]+$ ]] || die "--dir may hold only letters, digits and . _ - + /"
  while [[ "$DIR" == *//* ]]; do DIR="${DIR//\/\///}"; done
  DIR="${DIR%/}"
  case "$DIR/" in */./*|*/../*) die "--dir must not contain . or .. parts" ;; esac
  case "$DIR" in
    ""|/|/opt|/usr|/usr/local|/etc|/var|/home|/root|/srv|/tmp|/bin|/sbin|/lib|/boot|/dev|/proc|/sys|/run)
      die "--dir $DIR is not a directory PocketPVE can own; use something like /opt/pocketpve" ;;
  esac
}

# --- preflight ----------------------------------------------------------------

refuse_on_pve_host() {
  if [ -d /etc/pve ] || have pveversion; then
    cat >&2 <<EOF

${C_RED}This looks like the Proxmox VE host itself.${C_OFF}

PocketPVE is not installed on the hypervisor: it would add Node.js and a web
service to the machine everything else depends on, and it could not be upgraded
or removed as cleanly as a guest.

Create a small container first (Debian 13, 1 core, 512 MB RAM, 4 GB disk is
plenty), then run this installer inside it:

  1. In the Proxmox UI: local storage > CT Templates > Templates > debian-13-standard,
     then "Create CT" (unprivileged, nesting enabled, DHCP).
  2. Open the container's console and run:
       apt-get update && apt-get install -y curl
       curl -fsSL https://ibnuhx.com/pocketpve/install.sh | bash

What does belong on this host is the token setup:  bash scripts/pve-setup.sh

Or let one command on this host do all of it (token, container and install):
  bash -c "\$(curl -fsSL https://ibnuhx.com/pocketpve/pve-install.sh)"
EOF
    exit 1
  fi
}

check_os() {
  local id="" version="" like=""
  if [ -r /etc/os-release ]; then
    id="$(sed -n 's/^ID=//p' /etc/os-release | tr -d '"' | head -n 1)"
    version="$(sed -n 's/^VERSION_ID=//p' /etc/os-release | tr -d '"' | head -n 1)"
    like="$(sed -n 's/^ID_LIKE=//p' /etc/os-release | tr -d '"' | head -n 1)"
  fi
  case "$id:$version" in
    debian:12*|debian:13*) ok "Debian $version" ;;
    ubuntu:22.04|ubuntu:24.04|ubuntu:2[5-9].*|ubuntu:[3-9]*) ok "Ubuntu $version" ;;
    *)
      if [ "$MODE" = "docker" ]; then
        info "Distribution: ${id:-unknown} ${version} (only Docker is needed in this mode)"
      elif have apt-get; then
        warn "${id:-unknown} ${version} (${like:-no ID_LIKE}) is not a tested distribution; continuing because apt-get exists."
      else
        die "Unsupported distribution (${id:-unknown} ${version}). Supported: Debian 12/13, Ubuntu 22.04+. Elsewhere, use --docker or the manual steps in docs/install.md."
      fi
      ;;
  esac
}

# An uninstall removes DIR as a whole, so it must never have held anything else.
check_dir_free() {
  [ -d "$DIR" ] && [ ! -f "$DIR/.pocketpve-install" ] || return 0
  [ -z "$(find "$DIR/" -mindepth 1 -maxdepth 1 ! -name lost+found | head -n 1)" ] \
    || die "$DIR is not empty and holds no install made by this script (uninstalling removes the
       whole directory). Pick an empty or new one with --dir."
}

# The folder the installed service runs from, or nothing.
service_dir() {
  local dir
  dir="$(sed -n 's/^WorkingDirectory=//p' "/etc/systemd/system/$SERVICE.service" 2>/dev/null | tail -n 1 || true)"
  dir="${dir%/}"
  printf '%s' "${dir%/app}"
}

# One service per machine: installing elsewhere (say, without the --dir of the first time)
# would point it at a new folder with new settings and leave the old one behind.
check_unit_dir() {
  local unit_dir
  unit_dir="$(service_dir)"
  [ -z "$unit_dir" ] || [ "$unit_dir" = "$DIR" ] || [ "$unit_dir" -ef "$DIR" ] \
    || die "PocketPVE is already installed in $unit_dir. To upgrade it, run the installer with
       --dir $unit_dir. To move it, uninstall it first. Nothing was changed."
}

# What is already installed in DIR decides the mode and whether this is an upgrade.
detect_existing() {
  local installed=""
  if [ -f "$DIR/.pocketpve-install" ]; then
    installed="$(sed -n 's/^mode=//p' "$DIR/.pocketpve-install" | head -n 1)"
  fi
  if [ -n "$installed" ]; then
    if [ "$MODE" = "docker" ] && [ "$installed" != "docker" ]; then
      die "$DIR holds a native install. Remove it first (--uninstall) or pick another --dir for --docker."
    fi
    MODE="$installed"
  fi
  [ -n "$MODE" ] || MODE="native"
  if [ -f "$DIR/.env" ]; then
    FRESH=0
  fi
}

apt_install() {
  local missing=() pkg
  for pkg in "$@"; do
    dpkg -s "$pkg" >/dev/null 2>&1 || missing+=("$pkg")
  done
  [ ${#missing[@]} -gt 0 ] || return 0
  info "Installing packages: ${missing[*]}"
  quiet "apt-get update" env DEBIAN_FRONTEND=noninteractive apt-get update
  quiet "apt-get install" env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends "${missing[@]}"
}

# --- configuration ------------------------------------------------------------

normalize_url() {
  local url="$1"
  url="${url%/}"
  case "$url" in
    https://*) ;;
    http://*) die "PVE_URL must use https:// (Proxmox only serves its API over TLS)" ;;
    *)
      # A bare host: Proxmox listens on 8006.
      case "$url" in
        \[*\]) url="https://$url:8006" ;; # the colons of an IPv6 address are not a port
        *:[0-9]*) url="https://$url" ;;
        *) url="https://$url:8006" ;;
      esac
      ;;
  esac
  printf '%s' "$url"
}

PVE_HOST=""
PVE_PORT=""
split_url() {
  local rest="${1#https://}"
  if [[ "$rest" =~ ^(\[[0-9A-Fa-f:]+\]|[A-Za-z0-9._-]+)(:([0-9]{1,5}))?$ ]]; then
    PVE_HOST="${BASH_REMATCH[1]}"
    PVE_PORT="${BASH_REMATCH[3]:-443}"
  else
    die "PVE_URL must be just https://host:port (got something with a path or user in it)"
  fi
}

# Prints the certificate the Proxmox host presents (PEM), or nothing.
fetch_cert() {
  local sni=()
  [[ "$PVE_HOST" =~ ^[0-9.]+$|^\[ ]] || sni=(-servername "$PVE_HOST")
  timeout 15 openssl s_client -connect "$PVE_HOST:$PVE_PORT" "${sni[@]}" </dev/null 2>/dev/null \
    | openssl x509 -outform PEM 2>/dev/null || true
}

# Succeeds when the certificate validates for PVE_HOST, with the system store or CAFILE.
cert_verifies() {
  local cafile="${1:-}" args=(-verify_return_error)
  if [[ "$PVE_HOST" =~ ^[0-9.]+$ ]]; then
    args+=(-verify_ip "$PVE_HOST")
  elif [[ "$PVE_HOST" =~ ^\[ ]]; then
    local bare="${PVE_HOST#[}"
    args+=(-verify_ip "${bare%]}")
  else
    args+=(-servername "$PVE_HOST" -verify_hostname "$PVE_HOST")
  fi
  [ -z "$cafile" ] || args+=(-CAfile "$cafile")
  timeout 15 openssl s_client -connect "$PVE_HOST:$PVE_PORT" "${args[@]}" </dev/null >/dev/null 2>&1
}

# Decides how the Proxmox certificate is trusted: CA file, fingerprint, or the system store.
setup_trust() {
  local pem fp
  if [ -n "$CFG_CA_FILE" ]; then
    [ -r "$CFG_CA_FILE" ] || die "--ca-file $CFG_CA_FILE cannot be read"
    grep -q 'BEGIN CERTIFICATE' "$CFG_CA_FILE" || die "--ca-file $CFG_CA_FILE is not a PEM certificate"
    if have openssl && ! cert_verifies "$CFG_CA_FILE"; then
      warn "The certificate at $PVE_HOST:$PVE_PORT did not validate against that CA for the name"
      warn "\"$PVE_HOST\". PocketPVE will refuse to connect unless PVE_URL uses a name or IP"
      warn "listed in the Proxmox certificate (or the host is simply unreachable right now)."
    else
      ok "Certificate validates against the given CA file"
    fi
    TRUST_NOTE="CA file"
    return 0
  fi

  if [ -n "$CFG_FINGERPRINT" ]; then
    CFG_FINGERPRINT="$(printf '%s' "$CFG_FINGERPRINT" | sed -e 's/^.*=//' | tr -d ' ' | tr '[:lower:]' '[:upper:]')"
    [[ "${CFG_FINGERPRINT//:/}" =~ ^[0-9A-F]{64}$ ]] || die "--fingerprint must be a SHA-256 fingerprint (64 hex digits, colons optional)"
    TRUST_NOTE="pinned fingerprint (given)"
    return 0
  fi

  have openssl || die "openssl is needed to read the Proxmox certificate. Install it, or pass --fingerprint."
  if cert_verifies; then
    ok "The Proxmox certificate is publicly trusted: no pinning needed"
    TRUST_NOTE="system certificate store"
    return 0
  fi

  pem="$(fetch_cert)"
  [ -n "$pem" ] || die "Could not get a certificate from $PVE_HOST:$PVE_PORT. Is PVE_URL right and reachable from this machine?"
  fp="$(openssl x509 -noout -fingerprint -sha256 <<<"$pem" | cut -d= -f2)"

  info "Proxmox uses a self-signed certificate by default, so PocketPVE pins the exact"
  info "certificate instead of trusting a public authority. The host presented:"
  info ""
  openssl x509 -noout -subject -enddate <<<"$pem" | sed 's/^/      /'
  info "  SHA-256 fingerprint:"
  info "  ${C_BOLD}${fp}${C_OFF}"
  info ""
  info "Compare it with the Proxmox UI (node > System > Certificates, pve-ssl.pem)"
  info "or with the PVE_FINGERPRINT line printed by scripts/pve-setup.sh."
  if [ "$ASSUME_YES" -eq 1 ]; then
    warn "--yes: trusting this certificate without confirmation."
  elif can_prompt; then
    confirm "Trust this certificate?" || die "Certificate not trusted. Nothing was installed. (Alternative: --ca-file with /etc/pve/pve-root-ca.pem.)"
  else
    die "Cannot ask whether to trust the certificate (no terminal). Pass --fingerprint, --ca-file or --yes."
  fi
  CFG_FINGERPRINT="$fp"
  TRUST_NOTE="pinned fingerprint (trusted on first use)"
}

# Settings taken from the environment as they are. One that cannot be written to .env stops the
# install: left out, it would run without the protection that was asked for.
OPTIONAL_ENV="PROTECTED_VMIDS READ_ONLY SSH_TARGET SSH_PORT APP_ALLOWED_HOSTS"

check_optional_env() {
  local name value
  for name in $OPTIONAL_ENV; do
    value="${!name:-}"
    case "$name" in
      # Lists: "100, 101" and "100 101" are "100,101".
      PROTECTED_VMIDS|APP_ALLOWED_HOSTS) value="$(tr -s '[:space:],' ',' <<<"$value")" ;;
      *) value="$(tr -d '[:space:]' <<<"$value")" ;;
    esac
    value="${value#,}"
    value="${value%,}"
    printf -v "$name" '%s' "$value"
    [ -z "$value" ] || env_safe "$value" || die "$name contains quotes, '#', '\$' or a backslash. Correct it, then run the installer again."
    case " $SWITCHES " in
      *" $name "*) is_switch "$value" || die "$name must be 1 or 0 (or true/false, yes/no, on/off). Correct it, then run the installer again." ;;
    esac
  done
}

collect_config() {
  step "Configuration"
  check_optional_env

  if [ -z "$CFG_PVE_URL" ]; then
    can_prompt || die "Missing --pve-url (or PVE_URL)."
    ask CFG_PVE_URL "Proxmox address (e.g. pve.example.lan or https://192.0.2.10:8006)"
  fi
  [ -n "$CFG_PVE_URL" ] || die "A Proxmox address is required."
  CFG_PVE_URL="$(normalize_url "$CFG_PVE_URL")"
  split_url "$CFG_PVE_URL"
  ok "Proxmox API: $CFG_PVE_URL"

  if [ -z "$CFG_TOKEN_ID" ]; then
    can_prompt || die "Missing --token-id (or PVE_TOKEN_ID)."
    info "No token yet? On the Proxmox host run scripts/pve-setup.sh (docs/install.md, step 1)."
    ask CFG_TOKEN_ID "API token id" "pocketpve@pve!pocketpve"
  fi
  [[ "$CFG_TOKEN_ID" =~ ^[^[:space:]!=]+@[^[:space:]!=]+![^[:space:]!=]+$ ]] \
    || die "The token id must look like user@realm!tokenname (e.g. pocketpve@pve!pocketpve)."

  if [ -z "$CFG_TOKEN_SECRET" ]; then
    can_prompt || die "Missing PVE_TOKEN_SECRET (environment variable) or --token-secret."
    ask_secret CFG_TOKEN_SECRET "API token secret (input hidden)"
  fi
  env_safe "$CFG_TOKEN_SECRET" || die "The token secret is empty or contains spaces or quotes; it should be a UUID."

  setup_trust

  if [ -z "$CFG_PASSWORD" ] && can_prompt; then
    ask_secret CFG_PASSWORD "Password for the PocketPVE login (hidden; empty = generate one)"
  fi
  if [ -z "$CFG_PASSWORD" ]; then
    CFG_PASSWORD="$(random_hex 12 | sed 's/\(......\)/\1-/g; s/-$//')"
    PASSWORD_GENERATED=1
  elif ! env_safe "$CFG_PASSWORD"; then
    die "The password must not contain spaces, quotes, backticks, #, \$ or backslashes (they are read differently by Node, Docker and Compose env files)."
  fi
  [ "${#CFG_PASSWORD}" -ge 12 ] || die "The password must be at least 12 characters (PocketPVE refuses to start with a shorter one)."

  [ -n "$CFG_PORT" ] || CFG_PORT="8600"
  [[ "$CFG_PORT" =~ ^[0-9]{1,5}$ ]] && [ "$CFG_PORT" -ge 1 ] && [ "$CFG_PORT" -le 65535 ] \
    || die "--port must be a number between 1 and 65535"
  [ -n "$CFG_LISTEN" ] || CFG_LISTEN="0.0.0.0"
  [[ "$CFG_LISTEN" =~ ^[0-9A-Fa-f.:]+$ ]] || die "--listen must be an IP address (0.0.0.0, 127.0.0.1, ...)"
  ok "Listening on $CFG_LISTEN:$CFG_PORT"
}

# Upgrades keep .env, but PocketPVE now refuses to start with a weak APP_PASSWORD or
# SESSION_SECRET. Stop before anything is replaced rather than leave a crash-looping service.
check_existing_env() {
  local env="$DIR/.env" password secret name
  [ -r "$env" ] || return 0
  for name in $SWITCHES; do
    is_switch "$(env_read "$env" "$name")" \
      || die "$env: $name must be 1 or 0 (or true/false, yes/no, on/off). This version refuses to
       start with anything else. Edit it first, then re-run. Nothing was changed."
  done
  password="$(env_get "$env" APP_PASSWORD)"
  secret="$(env_get "$env" SESSION_SECRET)"
  local distinct
  distinct="$(printf '%s' "$secret" | fold -w1 | sort -u | wc -l)"
  if [ "${#password}" -lt 12 ] || [ "${#secret}" -lt 32 ] || [ "$distinct" -lt 8 ] || [ "$password" = "$secret" ]; then
    die "$env has an APP_PASSWORD shorter than 12 characters, or a SESSION_SECRET that is shorter
       than 32 characters, not random or equal to the password. This version refuses to start
       with that. Edit it first (new secret: openssl rand -hex 32), then re-run. Nothing was changed."
  fi
}

# A first install asks for its settings; an upgrade keeps the .env it has.
configure() {
  if [ "$FRESH" -eq 1 ]; then
    collect_config
  else
    step "Upgrading the existing install in $DIR"
    check_existing_env
    info "Keeping $DIR/.env as it is."
  fi
}

# Optional settings taken from the environment on a first install.
optional_env_lines() {
  local name value
  for name in $OPTIONAL_ENV; do
    value="${!name:-}"
    [ -z "$value" ] || printf '%s=%s\n' "$name" "$value"
  done
}

# write_env CA_PATH_IN_ENV [extra lines...]
write_env() {
  local ca_path="$1" tmp="$DIR/.env.new"
  shift
  (
    umask 077
    {
      printf '# PocketPVE settings, written by install.sh. Reference: docs/install.md\n'
      printf '# Keep values unquoted and without spaces, #, $ or backslashes.\n'
      printf 'PVE_URL=%s\n' "$CFG_PVE_URL"
      printf 'PVE_TOKEN_ID=%s\n' "$CFG_TOKEN_ID"
      printf 'PVE_TOKEN_SECRET=%s\n' "$CFG_TOKEN_SECRET"
      if [ -n "$ca_path" ]; then
        printf 'PVE_CA_FILE=%s\n' "$ca_path"
      fi
      if [ -n "$CFG_FINGERPRINT" ]; then
        printf 'PVE_FINGERPRINT=%s\n' "$CFG_FINGERPRINT"
      fi
      printf 'APP_PASSWORD=%s\n' "$CFG_PASSWORD"
      printf 'SESSION_SECRET=%s\n' "$(random_hex 32)"
      local line
      for line in "$@"; do
        printf '%s\n' "$line"
      done
      optional_env_lines
    } >"$tmp"
  )
  chmod 600 "$tmp"
  mv -f "$tmp" "$DIR/.env"
}

# --- source -------------------------------------------------------------------

# Puts the PocketPVE source tree into $1 (must not exist yet).
fetch_source() {
  local dest="$1" tarball="" unpack top
  mkdir -p "$dest"
  if [ -n "$LOCAL_SRC" ] && [ -d "$LOCAL_SRC" ]; then
    info "Source: directory $LOCAL_SRC"
    tar -C "$LOCAL_SRC" \
      --exclude=node_modules --exclude=./dist --exclude=./.git --exclude='./.env*' \
      --exclude=./data --exclude=./shots -cf - . | tar -C "$dest" -xf - --no-same-owner
  else
    if [ -n "$LOCAL_SRC" ]; then
      [ -f "$LOCAL_SRC" ] || die "--local $LOCAL_SRC is neither a directory nor a file"
      info "Source: archive $LOCAL_SRC"
      tarball="$LOCAL_SRC"
    else
      tarball="$WORK/source.tar.gz"
      info "Source: github.com/$REPO at ${REF:-main}"
      if [ -n "${GITHUB_TOKEN:-}" ]; then
        # From a file: every user of this machine can read a command line.
        (umask 077; printf 'Authorization: Bearer %s\n' "$GITHUB_TOKEN" >"$WORK/github-header")
        quiet "Downloading the source" curl -fsSL -H "@$WORK/github-header" \
          -o "$tarball" "https://api.github.com/repos/$REPO/tarball/${REF:-main}"
      else
        quiet "Downloading the source" curl -fsSL -o "$tarball" \
          "https://github.com/$REPO/archive/${REF:-main}.tar.gz"
      fi
    fi
    unpack="$WORK/unpack"
    rm -rf "$unpack"
    mkdir -p "$unpack"
    quiet "Unpacking the source" tar -C "$unpack" -xf "$tarball" --no-same-owner
    top="$unpack"
    if [ ! -f "$top/package.json" ]; then
      # GitHub archives have a single top-level directory.
      top="$(find "$unpack" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
    fi
    [ -n "$top" ] && [ -f "$top/package.json" ] || die "The archive does not contain PocketPVE (no package.json found)."
    rm -rf "$top/node_modules" "$top/dist" "$top/.git"
    rm -f "$top"/.env "$top"/.env.local
    rmdir "$dest"
    mv "$top" "$dest"
  fi
  grep -q '"name": *"pocketpve"' "$dest/package.json" 2>/dev/null && [ -f "$dest/server/src/index.ts" ] \
    || die "That source is not PocketPVE (package.json name or server/src/index.ts missing)."
}

# --- Node.js ------------------------------------------------------------------

node_new_enough() {
  "$1" -e "process.exit(Number(process.versions.node.split('.')[0]) >= $NODE_MAJOR ? 0 : 1)" >/dev/null 2>&1
}

# Uses a system Node.js when it is new enough and usable by the service; otherwise
# installs the official build into DIR/node (nothing outside DIR is touched).
ensure_node() {
  local sys arch sums file version url current=""
  if have node; then
    sys="$(readlink -f "$(command -v node)")"
    case "$sys" in
      /home/*|/root/*) info "Ignoring $sys: the service user cannot use a Node.js inside a home directory" ;;
      *)
        if node_new_enough "$sys" && have npm; then
          NODE_BIN="$sys"
          ok "Using the system Node.js $("$NODE_BIN" -v)"
          return 0
        fi
        info "System Node.js $("$sys" -v 2>/dev/null || echo '?') is older than $NODE_MAJOR (or has no npm): installing a private copy"
        ;;
    esac
  fi

  case "$(uname -m)" in
    x86_64|amd64) arch="x64" ;;
    aarch64|arm64) arch="arm64" ;;
    armv7l) arch="armv7l" ;;
    *) die "No official Node.js build for $(uname -m). Use --docker or install Node.js $NODE_MAJOR yourself." ;;
  esac

  url="https://nodejs.org/dist/latest-v${NODE_MAJOR}.x"
  sums="$WORK/SHASUMS256.txt"
  quiet "Looking up the current Node.js $NODE_MAJOR release" curl -fsSL -o "$sums" "$url/SHASUMS256.txt"
  file="$(awk '{print $2}' "$sums" | grep -E "^node-v[0-9.]+-linux-${arch}\.tar\.xz$" | head -n 1)"
  [ -n "$file" ] || die "No linux-$arch build listed at $url"
  version="${file#node-}"
  version="${version%-linux-*}"

  if [ -x "$DIR/node/bin/node" ]; then
    current="$("$DIR/node/bin/node" -v 2>/dev/null || true)"
  fi
  if [ "$current" = "$version" ]; then
    chmod 755 "$DIR/node"
    NODE_BIN="$DIR/node/bin/node"
    ok "Node.js $version already installed in $DIR/node"
    return 0
  fi

  info "Downloading Node.js $version (official build from nodejs.org, checksum verified)"
  quiet "Downloading Node.js" curl -fsSL -o "$WORK/$file" "$url/$file"
  ( cd "$WORK" && grep " $file\$" "$sums" | sha256sum -c - >/dev/null 2>&1 ) \
    || die "Checksum mismatch for $file: download corrupted, try again."
  rm -rf "$DIR/node.new"
  mkdir -p "$DIR/node.new"
  quiet "Unpacking Node.js" tar -C "$DIR/node.new" -xJf "$WORK/$file" --strip-components=1 --no-same-owner
  node_new_enough "$DIR/node.new/bin/node" || die "The downloaded Node.js does not run on this machine."
  # Headers and docs are only needed to compile native add-ons; PocketPVE has none.
  rm -rf "$DIR/node.new/include" "$DIR/node.new/share"
  rm -rf "$DIR/node.old"
  if [ -d "$DIR/node" ]; then
    mv "$DIR/node" "$DIR/node.old"
  fi
  mv "$DIR/node.new" "$DIR/node"
  rm -rf "$DIR/node.old"
  NODE_BIN="$DIR/node/bin/node"
  ok "Node.js $("$NODE_BIN" -v) installed in $DIR/node"
}

# --- native install -----------------------------------------------------------

ensure_user() {
  if id "$SVC_USER" >/dev/null 2>&1; then
    return 0
  fi
  useradd --system --user-group --home-dir "$DIR/data" --no-create-home \
    --shell /usr/sbin/nologin --comment "PocketPVE" "$SVC_USER"
  ok "System user $SVC_USER created"
}

build_app() {
  local stage="$DIR/app.new" build="$DIR/.build" nodedir pnpm_version version
  nodedir="$(dirname "$NODE_BIN")"
  rm -rf "$stage" "$build"
  fetch_source "$stage"
  # Both are read now: once the tree belongs to the service user, root loads nothing from it.
  pnpm_version="$("$NODE_BIN" -e '
    const pm = require(process.argv[1]).packageManager || "";
    const m = /^pnpm@([0-9][0-9A-Za-z.-]*)/.exec(pm);
    process.stdout.write(m ? m[1] : "");
  ' "$stage/package.json" 2>/dev/null || true)"
  [ -n "$pnpm_version" ] || pnpm_version="$PNPM_FALLBACK"
  version="$("$NODE_BIN" -p 'require(process.argv[1]).version' "$stage/package.json" 2>/dev/null || echo '?')"

  mkdir -p "$build/home" "$build/tools"
  chown -R "$SVC_USER:$SVC_USER" "$stage" "$build"

  # Dependencies are installed and built as the unprivileged service user, then handed to root.
  local env=(env "HOME=$build/home" "PATH=$build/tools/bin:$nodedir:/usr/local/bin:/usr/bin:/bin" CI=1
    npm_config_update_notifier=false npm_config_fund=false npm_config_audit=false)
  info "Installing pnpm $pnpm_version"
  quiet "Installing pnpm" as_svc "${env[@]}" npm install --global --prefix "$build/tools" "pnpm@$pnpm_version"
  info "Installing dependencies (pnpm install --frozen-lockfile)"
  quiet "pnpm install" as_svc "${env[@]}" pnpm --dir "$stage" install --frozen-lockfile
  info "Building the frontend (pnpm build)"
  quiet "pnpm build" as_svc "${env[@]}" pnpm --dir "$stage" build
  [ -f "$stage/dist/index.html" ] || die "The build produced no dist/index.html."
  info "Removing build-only dependencies"
  quiet "pnpm prune" as_svc "${env[@]}" pnpm --dir "$stage" prune --prod

  # The service is replaced right after this anyway. With it and every build process gone,
  # nothing can swap a file for a link while root takes the tree back.
  if [ "$SYSTEMD" -eq 1 ]; then
    [ "$FRESH" -eq 1 ] || SVC_STOPPED=1
    systemctl stop "$SERVICE" >/dev/null 2>&1 || true
  fi
  stop_svc_processes

  rm -rf "$build"
  # Neither follows the links a build may have left in the tree.
  chown -R root:root "$stage"
  chmod -R u+rwX,go+rX,go-w "$stage"
  # The build may have put a link here: remove it, and only ever create a new file.
  rm -f "$stage/.pocketpve-ref"
  (
    set -C
    printf 'ref=%s\nsource=%s\ninstalled=%s\n' "${REF:-main}" "${LOCAL_SRC:-github.com/$REPO}" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
      >"$stage/.pocketpve-ref"
  )
  ok "Built PocketPVE $version"
}

swap_app() {
  rm -rf "$DIR/app.old"
  if [ -d "$DIR/app" ]; then
    mv "$DIR/app" "$DIR/app.old"
  fi
  mv "$DIR/app.new" "$DIR/app"
  rm -rf "$DIR/app.old"
}

write_unit() {
  local port caps=""
  port="$(env_get "$DIR/.env" PORT)"
  port="${port:-8600}"
  if [ "$port" -lt 1024 ] 2>/dev/null; then
    caps="AmbientCapabilities=CAP_NET_BIND_SERVICE
CapabilityBoundingSet=CAP_NET_BIND_SERVICE"
  else
    caps="CapabilityBoundingSet="
  fi
  cat >"/etc/systemd/system/$SERVICE.service" <<UNIT
# Written by the PocketPVE installer; re-running install.sh replaces this file.
# Local changes belong in a drop-in:  systemctl edit $SERVICE
[Unit]
Description=PocketPVE (phone UI for Proxmox VE)
Documentation=https://github.com/$DEFAULT_REPO
After=network-online.target
Wants=network-online.target
StartLimitIntervalSec=60
StartLimitBurst=5

[Service]
Type=simple
User=$SVC_USER
Group=$SVC_USER
WorkingDirectory=$DIR/app
Environment=NODE_ENV=production
# The server's state. Outside app/, which an upgrade replaces.
Environment=DATA_DIR=$DIR/data
Environment=PATH=$(dirname "$NODE_BIN"):/usr/local/bin:/usr/bin:/bin
ExecStart=$NODE_BIN --env-file=$DIR/.env server/src/index.ts
Restart=on-failure
RestartSec=3
TimeoutStopSec=10

# Hardening: the service reads its own directory, writes only DATA_DIR and talks to the network.
ReadWritePaths=$DIR/data
NoNewPrivileges=yes
UMask=0077
ProtectSystem=strict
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
$caps

[Install]
WantedBy=multi-user.target
UNIT
}

# The address behind a name such as localhost: the first one the system gives, which is the
# one node listens on. An address comes back as it is. python3 -I, here and below: without it
# a socket.py in the current folder would be imported, and run as root.
first_address() {
  python3 -I -c 'import socket, sys
print(socket.getaddrinfo(sys.argv[1], None, type=socket.SOCK_STREAM)[0][4][0])' "$1" 2>/dev/null || printf '%s' "$1"
}

health_url() {
  local listen="$1" port="$2"
  case "$listen" in
    ""|0.0.0.0|localhost) printf 'http://127.0.0.1:%s' "$port" ;;
    ::|::1) printf 'http://[::1]:%s' "$port" ;;
    *:*) printf 'http://[%s]:%s' "$listen" "$port" ;;
    *) printf 'http://%s:%s' "$listen" "$port" ;;
  esac
}

# With APP_ALLOWED_HOSTS set the server answers 421 to any other Host header (except on
# /api/health, which is exempt), so the login and Proxmox probes present the first
# allowed name.
PROBE_HOST=()
set_probe_host() {
  local allowed
  allowed="$(env_get "$DIR/.env" APP_ALLOWED_HOSTS)"
  allowed="${allowed%%,*}"
  # Never through a proxy from the environment: the probes are for this machine's service.
  PROBE_HOST=(--noproxy '*')
  if [ -n "$allowed" ]; then
    PROBE_HOST+=(-H "Host: $allowed")
  fi
}

wait_healthy() {
  local base="$1"
  set_probe_host
  for _ in $(seq 1 40); do
    if curl -fsS -m 3 "${PROBE_HOST[@]}" "$base/api/health" 2>/dev/null | grep -q '"ok":true'; then
      return 0
    fi
    sleep 1
  done
  return 1
}

# Whether the service itself listens where the probes of $1 (from health_url) arrive: on that
# address or on every address of its family. While it was stopped, anyone on this machine
# could have taken the port, and would get the password that verify_pve sends.
service_listens() {
  local host="${1#http://}" port pid addr fd inodes
  port="$(printf '%04X' "${host##*:}")"
  host="${host%:*}"
  host="${host#\[}"
  host="${host%\]}"
  pid="$(systemctl show -p MainPID --value "$SERVICE" 2>/dev/null)"
  [[ "$pid" =~ ^[1-9][0-9]*$ ]] || return 1
  # As /proc/net/tcp and tcp6 write it: hex, each 32-bit word in the machine's byte order.
  addr="$(python3 -I -c 'import socket, struct, sys
a = sys.argv[1]
b = socket.inet_pton(socket.AF_INET6 if ":" in a else socket.AF_INET, a)
print("".join("%08X" % w for w in struct.unpack("=%dI" % (len(b) // 4), b)))' "$host")" || return 1
  inodes=" $(cat /proc/net/tcp /proc/net/tcp6 2>/dev/null |
    awk -v addr="$addr:$port" -v any="${addr//?/0}:$port" \
      '$4 == "0A" && ($2 == addr || $2 == any) { printf "%s ", $10 }')"
  for fd in "/proc/$pid/fd/"*; do
    fd="$(readlink "$fd" 2>/dev/null || true)"
    fd="${fd#socket:[}"
    case "$inodes" in *" ${fd%]} "*) return 0 ;; esac
  done
  return 1
}

# The Docker form of service_listens: the container still runs, never restarted and publishes
# port $1. If it had exited, anyone on this machine could hold the port.
container_publishes() {
  local state
  state="$(docker inspect pocketpve -f '{{.State.Running}} {{.RestartCount}}{{range .NetworkSettings.Ports}}{{range .}} {{.HostPort}}{{end}}{{end}}' 2>/dev/null)" || return 1
  [[ "$state " == "true 0 "* && "$state " == *" $1 "* ]]
}

# Logs in with the app password and asks Proxmox for its version through PocketPVE.
# Proves the token and the certificate trust. The password travels on stdin, not argv.
verify_pve() {
  local base="$1" password jar code body login
  password="$(env_get "$DIR/.env" APP_PASSWORD)"
  env_safe "$password" || return 0
  jar="$WORK/cookies"
  login="$WORK/login.json"
  rm -f "$jar" "$login"
  code="$(printf '{"password":"%s"}' "$password" | curl -sS -m 10 -o "$login" -w '%{http_code}' -c "$jar" \
    "${PROBE_HOST[@]}" -H 'Content-Type: application/json' -H 'X-Requested-With: pocketpve' --data @- "$base/api/auth/login" || true)"
  # The password alone does not sign in once a second factor is required (an authenticator
  # code, AUTH_REQUIRE_2FA or OIDC_ONLY): that is not a Proxmox problem, so skip the check.
  if [ "$code" = "403" ] || { [ "$code" = "200" ] && grep -q '"need":"totp"' "$login" 2>/dev/null; }; then
    info "Skipped the Proxmox connection test: signing in needs more than the password here."
    rm -f "$jar" "$login"
    return 0
  fi
  if [ "$code" != "200" ]; then
    warn "Could not log in to PocketPVE to test the Proxmox connection (HTTP $code)."
    rm -f "$jar" "$login"
    return 0
  fi
  rm -f "$login"
  if ! grep -q 'pp_session' "$jar" 2>/dev/null; then
    info "Skipped the Proxmox connection test: the login set no session cookie."
    rm -f "$jar"
    return 0
  fi
  body="$WORK/version.json"
  code="$(curl -sS -m 25 -o "$body" -w '%{http_code}' -b "$jar" "${PROBE_HOST[@]}" "$base/api/pve/version" || true)"
  rm -f "$jar"
  if [ "$code" = "200" ]; then
    ok "Connected to Proxmox VE $(sed -n 's/.*"version":"\([^"]*\)".*/\1/p' "$body")"
    return 0
  fi
  warn "PocketPVE runs, but Proxmox answered HTTP $code: $(sed -n 's/.*"message":"\([^"]*\)".*/\1/p' "$body" | head -c 200)"
  warn "Check PVE_URL, the token and the certificate settings in $DIR/.env (docs/install.md, Troubleshooting)."
  return 1
}

install_native() {
  local base health_ok=1 listen port

  [ "$(id -u)" -eq 0 ] || die "Run the installer as root (sudo bash install.sh, or: curl ... | sudo bash)."
  case "$DIR" in
    /home/*|/root/*) die "--dir must not be inside /home or /root: the service is not allowed to see home directories." ;;
  esac
  have apt-get || die "apt-get not found. Supported: Debian 12/13 and Ubuntu 22.04+. Elsewhere use --docker."

  step "Preparing the system"
  check_os
  apt_install ca-certificates curl openssl tar xz-utils openssh-client python3
  if [ -d /run/systemd/system ] && have systemctl; then
    SYSTEMD=1
  else
    warn "systemd is not running here (a plain container?). Everything is installed, but no"
    warn "service is created: the command to start PocketPVE is printed at the end."
  fi

  check_unit_dir
  check_dir_free
  configure

  mkdir -p "$DIR"
  # Root's alone: the service user must not be able to rename or replace what is in it.
  chown root:root "$DIR"
  chmod 755 "$DIR"
  printf 'mode=native\n' >"$DIR/.pocketpve-install"

  step "Node.js"
  ensure_node

  step "PocketPVE"
  ensure_user
  build_app

  # Runtime data: optional CA file, the SSH key for the SSH features, and the server's state.
  mkdir -p "$DIR/data"

  if [ "$FRESH" -eq 1 ]; then
    local ca_path=""
    if [ -n "$CFG_CA_FILE" ]; then
      # data/ may be left from an earlier install: -T never writes into what a link there names.
      install -T -m 644 "$CFG_CA_FILE" "$DIR/data/pve-root-ca.pem"
      ca_path="$DIR/data/pve-root-ca.pem"
    fi
    write_env "$ca_path" "PORT=$CFG_PORT" "HOST=$CFG_LISTEN"
    ok "Wrote $DIR/.env (readable only by root and the service)"
  fi
  # The service user owns data/ and can plant links in it, so root only hands it over
  # (chown -R does not follow links) and everything inside is done as that user.
  chown -R "$SVC_USER:$SVC_USER" "$DIR/data"
  as_svc mkdir -p "$DIR/data/.ssh"
  if [ ! -f "$DIR/data/.ssh/id_ed25519" ] && have ssh-keygen; then
    as_svc ssh-keygen -q -t ed25519 -N '' -C "pocketpve" -f "$DIR/data/.ssh/id_ed25519" </dev/null
  fi
  as_svc touch "$DIR/data/.ssh/known_hosts"
  as_svc chmod 700 "$DIR/data" "$DIR/data/.ssh"
  # The service reads .env through its group but cannot rewrite its own configuration.
  chown "root:$SVC_USER" "$DIR/.env"
  chmod 640 "$DIR/.env"

  listen="$(env_get "$DIR/.env" HOST)"
  port="$(env_get "$DIR/.env" PORT)"
  listen="${listen:-127.0.0.1}"
  port="${port:-8600}"
  base="$(health_url "$(first_address "$listen")" "$port")"

  if [ "$SYSTEMD" -eq 1 ]; then
    step "Service"
    systemctl stop "$SERVICE" >/dev/null 2>&1 || true
    swap_app
    write_unit
    systemctl daemon-reload
    quiet "Enabling the service" systemctl enable "$SERVICE"
    SVC_STOPPED=0
    systemctl restart "$SERVICE" || true
    if wait_healthy "$base"; then
      if service_listens "$base"; then
        ok "Service $SERVICE is running and healthy"
        verify_pve "$base" || health_ok=0
      else
        warn "Something else than the service $SERVICE answers at $base. See: systemctl status $SERVICE"
        health_ok=0
      fi
    else
      printf '\n%sThe service did not become healthy. Recent log:%s\n' "$C_RED" "$C_OFF" >&2
      journalctl -u "$SERVICE" -n 25 --no-pager >&2 || true
      die "PocketPVE did not start. Fix the problem above (usually a setting in $DIR/.env), then: systemctl restart $SERVICE"
    fi
  else
    swap_app
  fi

  summary_native "$listen" "$port" "$health_ok"
}

# --- docker install -----------------------------------------------------------

# Sets IMAGE_PICKED: the one asked for, a local build, or the published one for --ref. A
# plain re-run keeps an image from elsewhere that the last install was told to use.
pick_image() {
  local tag was
  was="$(sed -n 's/^    image: //p' "$DIR/docker-compose.yml" 2>/dev/null | head -n 1 || true)"
  if [ -n "$IMAGE" ]; then
    IMAGE_PICKED="$IMAGE"
  elif [ -n "$LOCAL_SRC" ]; then
    IMAGE_PICKED="pocketpve:local"
  elif [ -z "$REF" ] && [ -n "$was" ] && [[ "$was" != "$DEFAULT_IMAGE:"* && "$was" != pocketpve:local ]]; then
    IMAGE_PICKED="$was"
  else
    case "${REF:-main}" in
      main) tag="edge" ;;
      v[0-9]*) tag="${REF#v}" ;;
      *) tag="$REF" ;;
    esac
    IMAGE_PICKED="$DEFAULT_IMAGE:$tag"
  fi
}

write_compose() {
  local image="$1"
  cat >"$DIR/docker-compose.yml" <<COMPOSE
# Written by the PocketPVE installer (same service as docker-compose.yml in the repository).
# Re-running install.sh replaces this file: local changes belong in docker-compose.override.yml.
# Settings are in .env next to this file; POCKETPVE_BIND and POCKETPVE_PORT there decide
# where the port is published.
services:
  pocketpve:
    image: $image
    container_name: pocketpve
    restart: unless-stopped
    env_file: .env
    environment:
      HOST: 0.0.0.0
      PORT: "8600"
      DATA_DIR: /data
    # Behind an HTTPS proxy on this machine the container sees the Docker gateway as the
    # client: set TRUSTED_PROXIES in .env to its address, shown by
    # docker inspect pocketpve -f '{{range .NetworkSettings.Networks}}{{.Gateway}}{{end}}'
    ports:
      - "\${POCKETPVE_BIND:-127.0.0.1}:\${POCKETPVE_PORT:-8600}:8600"
    volumes:
      # Writable: the server keeps its state here.
      - ./data:/data
    read_only: true
    tmpfs:
      - /tmp
    cap_drop:
      - ALL
    security_opt:
      - no-new-privileges:true
COMPOSE
}

install_docker() {
  local image base listen port health_ok=1

  step "Preparing"
  check_os
  have docker || die "Docker is not installed. Install it (https://docs.docker.com/engine/install/) or run without --docker."
  docker compose version >/dev/null 2>&1 || die "The Docker Compose plugin is missing (docker compose). Install docker-compose-plugin."
  docker info >/dev/null 2>&1 || die "Cannot talk to the Docker daemon. Run as root or as a user in the docker group."
  have curl || die "curl is needed."
  ok "$(docker --version)"

  pick_image
  image="$IMAGE_PICKED"

  check_dir_free
  configure

  # The marker first: a run cut short must leave a folder the next one accepts.
  { mkdir -p "$DIR" && printf 'mode=docker\n' >"$DIR/.pocketpve-install" && mkdir -p "$DIR/data/ssh"; } 2>/dev/null \
    || die "Cannot create $DIR. Run as root or choose a --dir you can write to."
  # The container runs as uid 1000 and keeps its state (alerts.json, auth.json, ...) and
  # the SSH key in data/, so all of it must belong to 1000:1000.
  if [ "$(id -u)" -eq 0 ]; then
    chown -R 1000:1000 "$DIR/data"
    chmod 700 "$DIR/data"
  elif [ "$(id -u)" -eq 1000 ] && [ "$(id -g)" -eq 1000 ]; then
    chmod 700 "$DIR/data"
  else
    # chown would fail (and stop the script) without root.
    chmod 700 "$DIR/data"
    warn "$DIR/data must belong to 1000:1000 (the user the container runs as), but you are $(id -u):$(id -g)."
    warn "Run: sudo chown -R 1000:1000 $DIR/data   Until then alerts, passkeys and the activity log stay off."
  fi

  step "Container image"
  if [ -n "$LOCAL_SRC" ] && [ -z "$IMAGE" ]; then
    [ -d "$LOCAL_SRC" ] || die "--docker --local needs a directory (with the Dockerfile) to build from."
    info "Building $image from $LOCAL_SRC"
    quiet "docker build" docker build -t "$image" "$LOCAL_SRC"
  else
    info "Pulling $image"
    quiet "docker pull" docker pull "$image"
  fi
  ok "Image $image"

  if [ "$FRESH" -eq 1 ]; then
    local ca_path=""
    if [ -n "$CFG_CA_FILE" ]; then
      # data/ belongs to the container's user: replace the file, never write through a link.
      rm -f "$DIR/data/pve-root-ca.pem"
      install -m 644 "$CFG_CA_FILE" "$DIR/data/pve-root-ca.pem"
      ca_path="/data/pve-root-ca.pem"
    fi
    write_env "$ca_path" "POCKETPVE_BIND=$CFG_LISTEN" "POCKETPVE_PORT=$CFG_PORT"
    ok "Wrote $DIR/.env (mode 600)"
  fi
  write_compose "$image"

  step "Container"
  ( cd "$DIR" && quiet "docker compose up" docker compose up -d --remove-orphans )
  listen="$(env_get "$DIR/.env" POCKETPVE_BIND)"
  port="$(env_get "$DIR/.env" POCKETPVE_PORT)"
  listen="${listen:-127.0.0.1}"
  port="${port:-8600}"
  base="$(health_url "$listen" "$port")"
  if wait_healthy "$base"; then
    if container_publishes "$port"; then
      ok "Container pocketpve is running and healthy"
      verify_pve "$base" || health_ok=0
    else
      warn "Something else than the container pocketpve may answer at $base. See: docker ps -a, docker logs pocketpve"
      health_ok=0
    fi
  else
    printf '\n%sThe container did not become healthy. Recent log:%s\n' "$C_RED" "$C_OFF" >&2
    ( cd "$DIR" && docker compose logs --tail 25 ) >&2 || true
    die "PocketPVE did not start. Fix the problem above (usually a setting in $DIR/.env), then: cd $DIR && docker compose up -d"
  fi

  summary_docker "$listen" "$port" "$health_ok"
}

# --- summaries ----------------------------------------------------------------

# The Proxmox host name for the hints at the end (from .env on an upgrade).
hint_host() {
  local url
  if [ -z "$PVE_HOST" ]; then
    url="$(env_get "$DIR/.env" PVE_URL)"
    url="${url#https://}"
    url="${url%%/*}"
    case "$url" in
      \[*) url="${url%%]*}]" ;;
      *) url="${url%%:*}" ;;
    esac
    PVE_HOST="$url"
  fi
  # ssh and ssh-keyscan take an IPv6 address bare.
  PVE_HOST="${PVE_HOST#[}"
  PVE_HOST="${PVE_HOST%]}"
  PVE_HOST="${PVE_HOST:-pve.example.lan}"
}

primary_ip() {
  local ip=""
  ip="$(hostname -I 2>/dev/null | awk '{print $1}' || true)"
  printf '%s' "${ip:-<this-machine>}"
}

print_access() {
  local listen="$1" port="$2"
  printf '\n%s%sPocketPVE is installed.%s\n\n' "$C_GREEN" "$C_BOLD" "$C_OFF"
  case "$listen" in
    127.*|localhost|::1) printf '  Address    http://127.0.0.1:%s  (this machine only: put a proxy in front)\n' "$port" ;;
    0.0.0.0|::) printf '  Address    http://%s:%s\n' "$(primary_ip)" "$port" ;;
    *) printf '  Address    http://%s:%s\n' "$listen" "$port" ;;
  esac
  if [ "$FRESH" -eq 1 ]; then
    if [ "$PASSWORD_GENERATED" -eq 1 ]; then
      printf '  Password   %s%s%s   (shown only now; it is APP_PASSWORD in %s/.env)\n' "$C_BOLD" "$CFG_PASSWORD" "$C_OFF" "$DIR"
    else
      printf '  Password   the one you chose (APP_PASSWORD in %s/.env)\n' "$DIR"
    fi
    printf '  Proxmox    %s as %s, certificate: %s\n' "$CFG_PVE_URL" "$CFG_TOKEN_ID" "$TRUST_NOTE"
  else
    printf '  Settings   unchanged (%s/.env)\n' "$DIR"
  fi
}

print_https_steps() {
  local port="$1" health_ok="$2"
  if [ "$health_ok" -eq 0 ]; then
    printf '\n%sThe Proxmox connection test failed: see the warning above.%s\n' "$C_YELLOW" "$C_OFF"
  fi
  cat <<EOF

${C_BOLD}Next: HTTPS${C_OFF} (needed to install it as an app on your phone, and to keep the
password off the network in clear text). Pick one:

  * Tailscale on this machine:   tailscale serve --bg $port
    then open https://<machine>.<tailnet>.ts.net on your phone.
  * A reverse proxy (Caddy, Nginx Proxy Manager, Traefik) pointing at this address,
    with websocket support enabled and the Host header passed through.

  Then on the phone: iOS Safari > Share > "Add to Home Screen";
  Android Chrome > menu > "Install app". Details: docs/install.md, step 3.
EOF
}

# DIR is not remembered anywhere: an upgrade or uninstall without --dir acts on the default.
again_hint() {
  printf 'run this installer again'
  [ "$DIR" = /opt/pocketpve ] || printf ' with --dir %s' "$DIR"
}

remove_hint() {
  printf 'install.sh --uninstall'
  [ "$DIR" = /opt/pocketpve ] || printf ' --dir %s' "$DIR"
}

summary_native() {
  local listen="$1" port="$2" health_ok="$3" target pub
  hint_host
  print_access "$listen" "$port"
  if [ "$SYSTEMD" -eq 1 ]; then
    cat <<EOF

  Service    systemctl status $SERVICE     journalctl -u $SERVICE -f
  Settings   $DIR/.env   (then: systemctl restart $SERVICE)
  Upgrade    $(again_hint)
  Remove     $(remove_hint)
EOF
  else
    cat <<EOF

${C_YELLOW}No systemd here, so nothing was started.${C_OFF} Start PocketPVE with:

  cd $DIR/app && runuser -u $SVC_USER -- env NODE_ENV=production DATA_DIR=$DIR/data \\
    $NODE_BIN --env-file=$DIR/.env server/src/index.ts
EOF
  fi
  print_https_steps "$port" "$health_ok"
  target="root@$PVE_HOST"
  # The service user can rewrite this file and the line below is pasted into a root shell
  # on the Proxmox host: print nothing but a key.
  pub="$(as_svc head -n 1 "$DIR/data/.ssh/id_ed25519.pub" 2>/dev/null | grep -oE '^ssh-ed25519 [A-Za-z0-9+/=]+' || true)"
  cat <<EOF

${C_BOLD}Optional: SSH features${C_OFF} (root shell on the node, host temperatures).
A dedicated key was created for the service. To enable them:

  1. On the Proxmox host, allow the key (one line):
       echo '${pub:-<contents of $DIR/data/.ssh/id_ed25519.pub>}${pub:+ pocketpve}' >> /root/.ssh/authorized_keys
  2. Here, record the host key and set the target:
       ssh-keyscan $PVE_HOST | runuser -u $SVC_USER -- tee -a $DIR/data/.ssh/known_hosts >/dev/null
       echo 'SSH_TARGET=$target' >> $DIR/.env
       systemctl restart $SERVICE
  Temperatures also need lm-sensors on the Proxmox host (apt install lm-sensors).
EOF
}

summary_docker() {
  local listen="$1" port="$2" health_ok="$3"
  hint_host
  print_access "$listen" "$port"
  cat <<EOF

  Container  cd $DIR && docker compose ps      docker compose logs -f
  Settings   $DIR/.env   (then: cd $DIR && docker compose up -d)
  Upgrade    $(again_hint)
  Remove     $(remove_hint)
EOF
  print_https_steps "$port" "$health_ok"
  cat <<EOF

${C_BOLD}Optional: SSH features${C_OFF} (root shell on the node, host temperatures).
The container looks for a key and known_hosts in $DIR/data/ssh. Make them from inside
the container, so that nothing on this machine writes into its data directory:

  cd $DIR
  docker compose exec -T pocketpve ssh-keygen -q -t ed25519 -N '' -C pocketpve -f /data/ssh/id_ed25519 </dev/null
  docker compose exec -T pocketpve sh -c 'ssh-keyscan $PVE_HOST > /data/ssh/known_hosts' </dev/null
  docker compose exec -T pocketpve cat /data/ssh/id_ed25519.pub </dev/null
  # add that line to /root/.ssh/authorized_keys on the Proxmox host
  echo 'SSH_TARGET=root@$PVE_HOST' >> .env
  docker compose up -d
EOF
}

# --- uninstall ----------------------------------------------------------------

uninstall() {
  local mode="" unit_dir=""
  step "Uninstalling PocketPVE from $DIR"
  if [ -f "$DIR/.pocketpve-install" ]; then
    mode="$(sed -n 's/^mode=//p' "$DIR/.pocketpve-install" | head -n 1)"
  fi
  if [ -z "$mode" ] && [ ! -f "/etc/systemd/system/$SERVICE.service" ]; then
    die "No PocketPVE install found in $DIR (use --dir if it lives elsewhere)."
  fi
  # The service and its user belong to the folder the unit runs from: removing them for
  # another one would leave that folder, with its secrets, behind.
  if [ "$mode" != "docker" ]; then
    unit_dir="$(service_dir)"
    if [ -n "$unit_dir" ] && [ "$unit_dir" != "$DIR" ] && ! [ "$unit_dir" -ef "$DIR" ]; then
      die "The $SERVICE service runs from $unit_dir, not $DIR. Nothing was removed. To uninstall it: install.sh --uninstall --dir $unit_dir"
    fi
  fi
  if ! confirm "Remove PocketPVE and $DIR, including .env with the API token and any SSH key?"; then
    die "Nothing was removed. (Without a terminal, pass --yes to confirm.)"
  fi

  if [ "$mode" = "docker" ]; then
    if have docker && [ -f "$DIR/docker-compose.yml" ]; then
      ( cd "$DIR" && docker compose down --remove-orphans >/dev/null 2>&1 ) \
        || die "docker compose down failed; nothing was removed. Fix Docker (or run: docker rm -f pocketpve), then run the uninstall again."
      ok "Container removed (the image is kept: docker image rm it if you like)"
    fi
  else
    [ "$(id -u)" -eq 0 ] || die "Run the uninstall as root."
    if [ -d /run/systemd/system ] && have systemctl; then
      systemctl disable --now "$SERVICE" >/dev/null 2>&1 || true
    fi
    if [ -f "/etc/systemd/system/$SERVICE.service" ]; then
      rm -f "/etc/systemd/system/$SERVICE.service"
      rm -rf "/etc/systemd/system/$SERVICE.service.d"
      if [ -d /run/systemd/system ] && have systemctl; then
        systemctl daemon-reload || true
        systemctl reset-failed "$SERVICE" >/dev/null 2>&1 || true
      fi
      ok "Service removed"
    fi
  fi

  if [ -f "$DIR/.pocketpve-install" ]; then
    rm -rf "$DIR"
    ok "Removed $DIR"
  fi
  if [ "$mode" != "docker" ] && id "$SVC_USER" >/dev/null 2>&1; then
    if userdel "$SVC_USER" >/dev/null 2>&1; then
      ok "System user $SVC_USER removed"
    else
      warn "Could not remove the user $SVC_USER."
    fi
  fi
  info "Packages installed as prerequisites (curl, openssl, python3, ...) were left in place."
  info "The API token still exists on the Proxmox host: bash pve-setup.sh --remove"
  printf '\n%sPocketPVE is uninstalled.%s\n' "$C_GREEN" "$C_OFF"
}

# --- main ---------------------------------------------------------------------

main() {
  parse_args "$@"

  # Installed files must be readable by the service user whatever umask the caller has.
  umask 022

  WORK="$(mktemp -d "${TMPDIR:-/tmp}/pocketpve-install.XXXXXX")"
  LOG="$WORK/command.log"
  trap cleanup EXIT

  printf '%sPocketPVE installer%s\n' "$C_BOLD" "$C_OFF"

  if [ "$UNINSTALL" -eq 1 ]; then
    uninstall
    return 0
  fi

  refuse_on_pve_host
  detect_existing
  if [ "$MODE" = "docker" ]; then
    install_docker
  else
    install_native
  fi
}

main "$@"
