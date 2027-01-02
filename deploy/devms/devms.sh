#!/usr/bin/env bash
# devMS: a DevStack-like installer for a small but production-grade DMS (one company, one server).
#
#   sudo ./devms.sh install                 # reads ./devms.conf (4 required keys), installs Docker if needed, starts everything
#   sudo ./devms.sh install --images dms.tar    # images from `docker save` (tools/devms/save-images.mjs)
#   sudo ./devms.sh install --offline BUNDLE    # fully offline: Docker debs + images from an offline bundle, LAN mode
#   devms status | logs [service] | start | stop | upgrade [version] | backup | restore <file>
#   devms platform on|off | uninstall [--purge] | version | help
#   devms info | user list | user set-password <email> | user reset-admin | ocr-models fast|best
#
# Ubuntu 24.04 / Debian 12, run as root. Everything lives under /opt/devms (override: DEVMS_HOME).
# Pure functions (config parsing/validation, rendering) are unit-tested without Docker: deploy/devms/tests/run.sh.
# shellcheck disable=SC2034  # configuration globals are consumed by other functions / sourced tests

set -Eeuo pipefail

DEVMS_SCRIPT_VERSION="2.2.1"
# Resolve the /usr/local/bin/devms symlink: later commands (upgrade) look for their files next to the real script.
SRC_DIR="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
HOME_DIR="${DEVMS_HOME:-/opt/devms}"
CONF_KEYS=(DEVMS_DOMAIN DEVMS_ADMIN_EMAIL DEVMS_COMPANY DEVMS_COMPANY_SLUG DEVMS_VERSION DEVMS_DATA_DIR DEVMS_LANG
  DEVMS_SMTP_URL DEVMS_OCR_ARABIC DEVMS_OCR_MODELS DEVMS_BACKUP DEVMS_CLAMAV DEVMS_IMAP DEVMS_HTTP_PORT DEVMS_HTTPS_PORT
  DEVMS_REGISTRY DEVMS_REGISTRY_TOKEN DEVMS_TEST_IP DEVMS_NETWORK DEVMS_LAN_DNS DEVMS_LAN_IP)
RESERVED_SLUGS=(www api app auth platform admin console static mail status s3)

# Third-party images (pinned). Application images come from ${DEVMS_REGISTRY}/dms-<name>:${DEVMS_VERSION}.
IMG_MINIO="pgsty/silo:RELEASE.2026-12-07T07-00-00Z"
IMG_KEYCLOAK="quay.io/keycloak/keycloak:26.8"
IMG_GOTENBERG="gotenberg/gotenberg:8"
IMG_CLAMAV="clamav/clamav:1.5"
IMG_CADDY="caddy:2-alpine"
IMG_POSTGRES="postgres:16-alpine"
IMG_DNSMASQ="dockurr/dnsmasq:2.93"
APP_IMAGES=(api worker web console imaging)
# OCR: the image carries tessdata_fast; "best" mounts these tessdata_best files and replaces the whole tessdata folder.
OCR_LANGS=(eng ara fas urd fra osd)
TESSDATA_BEST_URL="https://github.com/tesseract-ocr/tessdata_best/raw/main"

# ----------------------------------------------------------------------------------------------------------------------
# options and output
# ----------------------------------------------------------------------------------------------------------------------
OPT_YES=0
OPT_DRY=0
OPT_PURGE=0
OPT_SKIP_CHECKS=0
OPT_NO_BACKUP=0
OPT_TEMPORARY=""        # user set-password: "" (= temporary) | 1 | 0
OPT_PASSWORD_STDIN=0
OPT_GC_NOW=0            # document purge/empty-trash: free the disk now (15-minute grace instead of 24 h)
OPT_CONFIRM_NAME=""     # document purge: the exact document name (asked when missing)
OPT_OLDER_DAYS=""       # document empty-trash: only documents trashed more than N days ago
OPT_IMAGES=""
OPT_OFFLINE=""          # --offline BUNDLE (dir or .tar); "auto" = look next to the script
OFFLINE_ACTIVE=0        # 1 once an offline bundle is in use: no network call of any kind
OFFLINE_DIR=""          # the (extracted) bundle directory
OFFLINE_TMP=""          # extraction directory to remove at exit
VERSION_ADOPTED=0
OPT_CONF=""
LOG_FILE=""
INSTALL_BASE=""
INSTALL_MODE=""

if [[ -t 1 ]]; then
  C_RED=$'\033[31m'; C_GRN=$'\033[32m'; C_YEL=$'\033[33m'; C_BLU=$'\033[34m'; C_BLD=$'\033[1m'; C_OFF=$'\033[0m'
else
  C_RED=""; C_GRN=""; C_YEL=""; C_BLU=""; C_BLD=""; C_OFF=""
fi

_log() { [[ -n "$LOG_FILE" && -d "$(dirname "$LOG_FILE")" ]] && printf '%s %s\n' "$(date +%H:%M:%S)" "$*" >>"$LOG_FILE" || true; }
step() { printf '\n%s==>%s %s%s%s\n' "$C_BLU" "$C_OFF" "$C_BLD" "$*" "$C_OFF"; _log "STEP $*"; }
info() { printf '    %s\n' "$*"; _log "INFO $*"; }
ok() { printf '    %s[ok]%s %s\n' "$C_GRN" "$C_OFF" "$*"; _log "OK $*"; }
warn() { printf '    %s[warn]%s %s\n' "$C_YEL" "$C_OFF" "$*" >&2; _log "WARN $*"; }
err() { printf '%s[error]%s %s\n' "$C_RED" "$C_OFF" "$*" >&2; _log "ERROR $*"; }
die() { DIED=1; err "$*"; exit 1; }
DIED=0
# A command that fails under set -e exits silently (its output went to the log): say where to look.
on_exit() { local rc=$?; [[ -z "$OFFLINE_TMP" ]] || rm -rf "$OFFLINE_TMP"; [[ -z "$OFFLINE_APT_DIR" ]] || rm -rf "$OFFLINE_APT_DIR"; ((rc == 0 || DIED)) || err "a step failed (exit $rc)${LOG_FILE:+: the last lines of $LOG_FILE say why}"; return "$rc"; }

# run CMD...: print it and skip in dry-run, otherwise run it with its output appended to the install log.
run() {
  if ((OPT_DRY)); then
    printf '    %s[dry-run]%s %s\n' "$C_YEL" "$C_OFF" "$*"
    return 0
  fi
  _log "RUN $*"
  if [[ -n "$LOG_FILE" && -d "$(dirname "$LOG_FILE")" ]]; then "$@" >>"$LOG_FILE" 2>&1; else "$@"; fi
}

# write_file PATH MODE: stdin -> file (dry-run: only says so)
write_file() {
  local path="$1" mode="${2:-644}"
  if ((OPT_DRY)); then
    cat >/dev/null
    printf '    %s[dry-run]%s write %s (%s)\n' "$C_YEL" "$C_OFF" "$path" "$mode"
    return 0
  fi
  mkdir -p "$(dirname "$path")"
  local tmp
  tmp="$(mktemp "${path}.XXXXXX")"
  cat >"$tmp"
  chmod "$mode" "$tmp"
  mv -f "$tmp" "$path"
}

confirm() {
  ((OPT_YES)) && return 0
  ((OPT_DRY)) && return 0
  local a
  read -r -p "    $1 [y/N] " a || a=""
  [[ "$a" =~ ^[Yy]([Ee][Ss])?$ ]]
}

# ----------------------------------------------------------------------------------------------------------------------
# configuration: parse, defaults, validation (pure)
# ----------------------------------------------------------------------------------------------------------------------
declare -A CONF=()

conf_defaults() {
  CONF[DEVMS_VERSION]=latest
  CONF[DEVMS_DATA_DIR]="$HOME_DIR/data"
  CONF[DEVMS_LANG]=en
  CONF[DEVMS_SMTP_URL]=""
  CONF[DEVMS_OCR_ARABIC]=on
  CONF[DEVMS_OCR_MODELS]=fast   # fast (in the image) | best (more accurate, slower)
  CONF[DEVMS_BACKUP]=on
  CONF[DEVMS_CLAMAV]=auto
  CONF[DEVMS_IMAP]=off
  CONF[DEVMS_HTTP_PORT]=80
  CONF[DEVMS_HTTPS_PORT]=443
  CONF[DEVMS_REGISTRY]=ghcr.io/badrey77
  CONF[DEVMS_REGISTRY_TOKEN]=""
  CONF[DEVMS_TEST_IP]=""
  CONF[DEVMS_NETWORK]=""     # internet | lan ("" = internet, or lan with an offline install)
  CONF[DEVMS_LAN_DNS]=hosts  # lan mode name resolution: hosts | dnsmasq
  CONF[DEVMS_LAN_IP]=""      # lan mode: this server's address for the clients ("" = detect)
}

is_conf_key() { local k; for k in "${CONF_KEYS[@]}"; do [[ "$k" == "$1" ]] && return 0; done; return 1; }

# conf_load FILE: KEY=VALUE lines (quotes allowed, # comments). Never sourced: nothing in the file is executed.
# Environment variables with the same names override the file. Unknown keys are errors.
CONF_ERRORS=()
CONF_WARNINGS=()
conf_load() {
  local file="$1" line key val n=0
  CONF_ERRORS=()
  conf_defaults
  if [[ -n "$file" ]]; then
    [[ -r "$file" ]] || { CONF_ERRORS+=("cannot read configuration file: $file"); return 1; }
    while IFS= read -r line || [[ -n "$line" ]]; do
      n=$((n + 1))
      line="${line%$'\r'}"
      [[ "$line" =~ ^[[:space:]]*(#.*)?$ ]] && continue
      if [[ ! "$line" =~ ^[[:space:]]*([A-Za-z_][A-Za-z0-9_]*)[[:space:]]*=(.*)$ ]]; then
        CONF_ERRORS+=("$file:$n: not a KEY=VALUE line"); continue
      fi
      key="${BASH_REMATCH[1]}"; val="${BASH_REMATCH[2]}"
      val="${val#"${val%%[![:space:]]*}"}"; val="${val%"${val##*[![:space:]]}"}"
      if [[ "$val" =~ ^\"(.*)\"$ || "$val" =~ ^\'(.*)\'$ ]]; then val="${BASH_REMATCH[1]}"; else val="${val%%[[:space:]]#*}"; val="${val%"${val##*[![:space:]]}"}"; fi
      if ! is_conf_key "$key"; then CONF_ERRORS+=("$file:$n: unknown key $key"); continue; fi
      CONF[$key]="$val"
    done <"$file"
  fi
  for key in "${CONF_KEYS[@]}"; do
    if [[ -n "${!key:-}" ]]; then CONF[$key]="${!key}"; fi
  done
  ((${#CONF_ERRORS[@]} == 0))
}

valid_domain() {
  local d="$1"
  [[ "$d" == "test" ]] && return 0
  [[ ${#d} -le 253 && "$d" =~ ^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$ ]] || return 1
  [[ ! "$d" =~ ^[0-9.]+$ ]]
}
valid_email() { [[ "$1" =~ ^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$ ]]; }
valid_slug() {
  local s="$1" r
  [[ "$s" =~ ^[a-z][a-z0-9-]{0,30}[a-z0-9]$ ]] || return 1
  for r in "${RESERVED_SLUGS[@]}"; do [[ "$s" == "$r" ]] && return 1; done
  return 0
}
valid_port() { [[ "$1" =~ ^[0-9]{1,5}$ ]] && (("$1" >= 1 && "$1" <= 65535)); }
valid_onoff() { [[ "$1" == on || "$1" == off ]]; }
valid_ip4() { [[ "$1" =~ ^(([0-9]|[1-9][0-9]|1[0-9]{2}|2[0-4][0-9]|25[0-5])\.){3}([0-9]|[1-9][0-9]|1[0-9]{2}|2[0-4][0-9]|25[0-5])$ ]]; }
valid_version() { [[ "$1" == latest || "$1" =~ ^v?[0-9]+\.[0-9]+\.[0-9]+([-+][A-Za-z0-9.]+)?$ || "$1" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$ ]]; }
valid_registry() { [[ "$1" =~ ^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:[0-9]+)?(/[a-z0-9._-]+)*$ ]]; }
# LAN names: a private suffix. .local is mDNS (clashes with Bonjour/Avahi), so it is refused; public suffixes only warn.
lan_domain_class() { # prints ok | local | public
  local tld="${1##*.}"
  case "$tld" in
    local) echo local ;;
    internal | lan | home | corp | intranet | private | localdomain | arpa) echo ok ;;
    *) echo public ;;
  esac
}
effective_network() { if [[ -n "${CONF[DEVMS_NETWORK]:-}" ]]; then printf '%s' "${CONF[DEVMS_NETWORK]}"; elif ((OFFLINE_ACTIVE)); then printf lan; else printf internet; fi; }
is_lan_mode() { [[ "$(effective_network)" == lan ]]; }
valid_smtp_url() { [[ -z "$1" || "$1" =~ ^smtps?://([^@/[:space:]]+@)?[A-Za-z0-9.-]+(:[0-9]{1,5})?(\?[^[:space:]]*)?$ ]]; }

# conf_validate: fills CONF_ERRORS with one clear message per problem; returns non-zero when there are any.
conf_validate() {
  local k v
  for k in DEVMS_DOMAIN DEVMS_ADMIN_EMAIL DEVMS_COMPANY DEVMS_COMPANY_SLUG; do
    [[ -n "${CONF[$k]:-}" ]] || CONF_ERRORS+=("$k is required (see devms.conf.example)")
  done
  v="${CONF[DEVMS_DOMAIN]:-}"
  [[ -z "$v" ]] || valid_domain "$v" || CONF_ERRORS+=("DEVMS_DOMAIN='$v' is not a domain name (example: dms.example.com) nor the word 'test'")
  v="${CONF[DEVMS_ADMIN_EMAIL]:-}"
  [[ -z "$v" ]] || valid_email "$v" || CONF_ERRORS+=("DEVMS_ADMIN_EMAIL='$v' is not an e-mail address")
  v="${CONF[DEVMS_COMPANY]:-}"
  [[ -z "$v" || ${#v} -le 100 ]] || CONF_ERRORS+=("DEVMS_COMPANY is too long (max 100 characters)")
  v="${CONF[DEVMS_COMPANY_SLUG]:-}"
  [[ -z "$v" ]] || valid_slug "$v" || CONF_ERRORS+=("DEVMS_COMPANY_SLUG='$v' must be 2-32 characters: lowercase letters, digits and dashes, starting with a letter, not ending with a dash, and not one of: ${RESERVED_SLUGS[*]}")
  v="${CONF[DEVMS_VERSION]}"
  valid_version "$v" || CONF_ERRORS+=("DEVMS_VERSION='$v' is not 'latest' or a version/tag such as 1.2.3")
  v="${CONF[DEVMS_DATA_DIR]}"
  [[ "$v" == /* && "$v" != *[[:space:]]* && "$v" != "/" ]] || CONF_ERRORS+=("DEVMS_DATA_DIR='$v' must be an absolute path without spaces")
  v="${CONF[DEVMS_LANG]}"
  [[ "$v" == en || "$v" == fr || "$v" == ar ]] || CONF_ERRORS+=("DEVMS_LANG='$v' must be en, fr or ar")
  v="${CONF[DEVMS_SMTP_URL]}"
  valid_smtp_url "$v" || CONF_ERRORS+=("DEVMS_SMTP_URL is not valid: expected smtp://[user:password@]host[:port][?from=address] or smtps://... (percent-encode special characters of the password)")
  for k in DEVMS_OCR_ARABIC DEVMS_BACKUP DEVMS_IMAP; do
    valid_onoff "${CONF[$k]}" || CONF_ERRORS+=("$k='${CONF[$k]}' must be on or off")
  done
  v="${CONF[DEVMS_OCR_MODELS]}"
  [[ "$v" == fast || "$v" == best ]] || CONF_ERRORS+=("DEVMS_OCR_MODELS='$v' must be fast or best")
  v="${CONF[DEVMS_CLAMAV]}"
  [[ "$v" == on || "$v" == off || "$v" == auto ]] || CONF_ERRORS+=("DEVMS_CLAMAV='$v' must be on, off or auto")
  for k in DEVMS_HTTP_PORT DEVMS_HTTPS_PORT; do
    valid_port "${CONF[$k]}" || CONF_ERRORS+=("$k='${CONF[$k]}' must be a port number (1-65535)")
  done
  [[ "${CONF[DEVMS_HTTP_PORT]}" != "${CONF[DEVMS_HTTPS_PORT]}" ]] || CONF_ERRORS+=("DEVMS_HTTP_PORT and DEVMS_HTTPS_PORT must differ")
  valid_registry "${CONF[DEVMS_REGISTRY]}" || CONF_ERRORS+=("DEVMS_REGISTRY='${CONF[DEVMS_REGISTRY]}' is not a registry path (example: ghcr.io/badrey77)")
  v="${CONF[DEVMS_TEST_IP]}"
  [[ -z "$v" ]] || valid_ip4 "$v" || CONF_ERRORS+=("DEVMS_TEST_IP='$v' is not an IPv4 address")
  v="${CONF[DEVMS_NETWORK]:-}"
  [[ -z "$v" || "$v" == internet || "$v" == lan ]] || CONF_ERRORS+=("DEVMS_NETWORK='$v' must be internet or lan")
  v="${CONF[DEVMS_LAN_DNS]:-}"
  [[ "$v" == hosts || "$v" == dnsmasq ]] || CONF_ERRORS+=("DEVMS_LAN_DNS='$v' must be hosts or dnsmasq")
  v="${CONF[DEVMS_LAN_IP]:-}"
  [[ -z "$v" ]] || valid_ip4 "$v" || CONF_ERRORS+=("DEVMS_LAN_IP='$v' is not an IPv4 address")
  CONF_WARNINGS=()
  if is_lan_mode && [[ -n "${CONF[DEVMS_DOMAIN]:-}" ]]; then
    v="${CONF[DEVMS_DOMAIN]}"
    if [[ "$v" == test ]]; then
      CONF_ERRORS+=("DEVMS_DOMAIN=test needs public DNS (nip.io): in LAN/offline mode use a private name such as dms.internal")
    else
      case "$(lan_domain_class "$v")" in
        local) CONF_ERRORS+=("DEVMS_DOMAIN='$v' ends in .local, which is reserved for mDNS (Bonjour/Avahi) and clashes with it: use a name such as dms.internal") ;;
        public) CONF_WARNINGS+=("DEVMS_DOMAIN='$v' ends in a public suffix: in LAN mode nothing prevents a clash with the real internet name. A private suffix such as .internal is recommended") ;;
      esac
    fi
  fi
  for k in "${CONF_KEYS[@]}"; do
    v="${CONF[$k]:-}"
    [[ "$v" != *[\"\\\`]* ]] || CONF_ERRORS+=("$k must not contain double quotes, backslashes or backticks")
  done
  ((${#CONF_ERRORS[@]} == 0))
}

# ----------------------------------------------------------------------------------------------------------------------
# derived values (pure)
# ----------------------------------------------------------------------------------------------------------------------
is_test_mode() { [[ "${CONF[DEVMS_DOMAIN]:-}" == "test" ]]; }

# base_domain [IP]: the domain every hostname hangs from.
base_domain() {
  if is_test_mode; then
    local ip="${1:-${CONF[DEVMS_TEST_IP]:-}}"
    [[ -n "$ip" ]] || return 1
    printf '%s.nip.io' "${ip//./-}"
  else
    printf '%s' "${CONF[DEVMS_DOMAIN]}"
  fi
}
port_suffix() { if [[ "${CONF[DEVMS_HTTPS_PORT]}" == 443 ]]; then printf ''; else printf ':%s' "${CONF[DEVMS_HTTPS_PORT]}"; fi; }
url_of() { printf 'https://%s.%s%s' "$1" "$2" "$(port_suffix)"; } # url_of <label> <base>

# smtp_parse URL: sets SMTP_HOST SMTP_PORT SMTP_USER SMTP_PASS SMTP_SECURITY SMTP_FROM (empty URL: all empty)
urldecode() { local s="${1//+/ }"; printf '%b' "${s//%/\\x}"; }
smtp_parse() {
  local url="$1" scheme rest auth hostport query
  SMTP_HOST=""; SMTP_PORT=""; SMTP_USER=""; SMTP_PASS=""; SMTP_SECURITY=""; SMTP_FROM=""
  [[ -n "$url" ]] || return 0
  scheme="${url%%://*}"; rest="${url#*://}"
  query=""; [[ "$rest" == *\?* ]] && { query="${rest#*\?}"; rest="${rest%%\?*}"; }
  auth=""; hostport="$rest"
  if [[ "$rest" == *@* ]]; then auth="${rest%@*}"; hostport="${rest##*@}"; fi
  SMTP_HOST="${hostport%%:*}"
  if [[ "$hostport" == *:* ]]; then SMTP_PORT="${hostport##*:}"; elif [[ "$scheme" == smtps ]]; then SMTP_PORT=465; else SMTP_PORT=587; fi
  if [[ -n "$auth" ]]; then
    SMTP_USER="$(urldecode "${auth%%:*}")"
    [[ "$auth" == *:* ]] && SMTP_PASS="$(urldecode "${auth#*:}")"
  fi
  if [[ "$scheme" == smtps ]]; then SMTP_SECURITY=ssl; elif [[ "$SMTP_PORT" == 25 ]]; then SMTP_SECURITY=none; else SMTP_SECURITY=starttls; fi
  local kv
  for kv in ${query//&/ }; do
    case "$kv" in
      from=*) SMTP_FROM="$(urldecode "${kv#from=}")" ;;
      tls=none) SMTP_SECURITY=none ;;
    esac
  done
  return 0
}

# ----------------------------------------------------------------------------------------------------------------------
# LAN mode (pure renderers): private DNS name, own CA, hosts file or dnsmasq for name resolution
# ----------------------------------------------------------------------------------------------------------------------
# is_private_ip4 IP: RFC 1918 (10/8, 172.16/12, 192.168/16)
is_private_ip4() {
  valid_ip4 "$1" || return 1
  [[ "$1" =~ ^10\. || "$1" =~ ^192\.168\. || "$1" =~ ^172\.(1[6-9]|2[0-9]|3[01])\. ]]
}
# pick_private_ip: stdin = one IPv4 per line (or "addr/prefix"); prints the first private one, none: prints nothing.
pick_private_ip() {
  local l
  while IFS= read -r l; do
    l="${l%%/*}"; l="${l//[[:space:]]/}"
    if is_private_ip4 "$l"; then printf '%s' "$l"; return 0; fi
  done
  return 0
}
# lan_ip_resolve: DEVMS_LAN_IP, else the source address of the default route when private, else the first private address.
lan_ip_resolve() {
  local ip="${CONF[DEVMS_LAN_IP]:-}" dev
  if [[ -z "$ip" ]]; then
    dev="$(ip -4 route show default 2>/dev/null | awk '{for (i = 1; i < NF; i++) if ($i == "dev") {print $(i + 1); exit}}' || true)"
    [[ -z "$dev" ]] || ip="$(ip -4 -o addr show dev "$dev" scope global 2>/dev/null | awk '{print $4}' | pick_private_ip || true)"
  fi
  [[ -n "$ip" ]] || ip="$(ip -4 -o addr show scope global 2>/dev/null | awk '{print $4}' | pick_private_ip || true)"
  printf '%s' "$ip"
}
# lan_upstream_dns: up to two non-loopback resolvers of this server for dnsmasq to forward other names to (may print nothing).
lan_upstream_dns() {
  local f ns=()
  for f in /run/systemd/resolve/resolv.conf /etc/resolv.conf; do
    [[ -r "$f" ]] || continue
    while read -r k v _; do
      [[ "$k" == nameserver ]] && valid_ip4 "${v:-}" && [[ "$v" != 127.* ]] && ns+=("$v")
    done <"$f"
    ((${#ns[@]})) && break
  done
  ((${#ns[@]})) && printf '%s\n' "${ns[@]:0:2}"
  return 0
}

# render_hosts_lines IP BASE SLUG: the one hosts-file line every client needs.
render_hosts_lines() { printf '%s %s.%s auth.%s platform.%s s3.%s\n' "$1" "$3" "$2" "$2" "$2" "$2"; }

# render_hosts_txt IP BASE SLUG: the content of client/hosts.txt (the scripts read the non-comment lines).
render_hosts_txt() {
  cat <<EOT
# devMS: name resolution for the client computers of this LAN (hosts-file method).
# Add the line below to the hosts file of EVERY computer that opens devMS:
#   Windows       : C:\\Windows\\System32\\drivers\\etc\\hosts   (Notepad as administrator)
#   Linux / macOS : /etc/hosts                                  (sudo)
# or run client/trust-ca-windows.ps1 -AddHosts (Windows) / client/trust-ca-linux.sh --add-hosts (Linux, macOS).
# Then browse to https://$3.$2$(port_suffix)
EOT
  render_hosts_lines "$1" "$2" "$3"
}

# render_dnsmasq_conf IP BASE: every name under BASE answers IP; other names are forwarded (DNS1/DNS2 of the container).
render_dnsmasq_conf() {
  cat <<EOT
# Generated by devms.sh: do not edit (re-run 'devms.sh install' to regenerate).
address=/$2/$1
log-queries
EOT
}

# port53_conflict IP: stdin = output of 'ss -H -lntu "sport = :53"'. Succeeds (conflict) when something listens on
# IP:53 or on every address. systemd-resolved's 127.0.0.53 / 127.0.0.54 do not conflict with a LAN address.
port53_conflict() {
  local ip="$1" netid state rq sq local_addr rest
  while read -r netid state rq sq local_addr rest; do
    case "$local_addr" in
      "$ip":53 | 0.0.0.0:53 | \*:53 | \[::\]:53 | :::53) return 0 ;;
    esac
  done
  return 1
}

# render_client_readme BASE SLUG IP DNS
render_client_readme() {
  local base="$2" slug="$3" ip="$1" dns="$4"
  cat <<EOT
devMS: setting up a client computer (LAN mode)
================================================

Server : https://$slug.$base$(port_suffix)   (address $ip)

1. Trust the certificate authority (once per computer). devMS has its own CA because there is no public name here.
   Windows (administrator PowerShell) : .\\trust-ca-windows.ps1 [-AddHosts]
   Linux (Debian/Ubuntu)             : sudo ./trust-ca-linux.sh [--add-hosts]
   macOS                             : sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain ca.crt
   Firefox (has its own store)       : Settings > Privacy & Security > Certificates > View Certificates > Authorities > Import ca.crt
   Phones/tablets                    : install ca.crt as a CA certificate in the system settings.

2. Make the names resolve to $ip.
EOT
  if [[ "$dns" == dnsmasq ]]; then
    cat <<EOT
   This server runs a small DNS service (dnsmasq) that answers *.$base with $ip.
   Point the DNS server of each client at $ip, or better: in your router/DHCP set $ip as the DNS server of the LAN.
   (dnsmasq forwards every other name to the upstream resolvers it was given, if any.)
   If you prefer not to change DNS settings, use the hosts-file line instead:
EOT
  else
    cat <<EOT
   Hosts-file method: add this line to the hosts file of the computer
   (Windows: C:\\Windows\\System32\\drivers\\etc\\hosts, Linux/macOS: /etc/hosts), or pass --add-hosts / -AddHosts to the script above:
EOT
  fi
  printf '\n     %s\n\n' "$(render_hosts_lines "$ip" "$base" "$slug")"
  cat <<EOT
   A hosts file cannot use wildcards, which is why four names are listed. Each client browser must resolve all of them:
   the company name, auth (sign-in), s3 (uploads/downloads) and platform (operator console, if enabled).

3. Open https://$slug.$base$(port_suffix) in the browser.
EOT
}

render_trust_ca_windows() {
  cat <<'EOT'
<#
  devMS client setup for Windows. Run from an administrator PowerShell, in the folder with ca.crt and hosts.txt.
    .\trust-ca-windows.ps1              # imports ca.crt into the Trusted Root Certification Authorities of this computer
    .\trust-ca-windows.ps1 -AddHosts    # also adds the devMS lines of hosts.txt to the hosts file (replaced on re-run)
  Nothing leaves this computer: no download, no network call.
#>
param([switch] $AddHosts)
$ErrorActionPreference = 'Stop'
$id = [Security.Principal.WindowsIdentity]::GetCurrent()
if (-not (New-Object Security.Principal.WindowsPrincipal($id)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'run this script from an administrator PowerShell' }
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$crt = Join-Path $here 'ca.crt'
if (-not (Test-Path $crt)) { throw "ca.crt not found next to this script ($here)" }
Import-Certificate -FilePath $crt -CertStoreLocation Cert:\LocalMachine\Root | Out-Null
Write-Host 'devMS certificate authority trusted on this computer (Chrome, Edge). Firefox: import ca.crt in its own certificate manager.'
if ($AddHosts) {
    $lines = @(Get-Content (Join-Path $here 'hosts.txt') | Where-Object { $_ -and $_ -notmatch '^\s*#' })
    $hosts = Join-Path $env:SystemRoot 'System32\drivers\etc\hosts'
    $text = ''
    if (Test-Path $hosts) { $text = Get-Content $hosts -Raw }
    $text = [regex]::Replace($text, '(?ms)^# BEGIN devMS.*?^# END devMS\r?\n?', '')
    if ($text.Length -gt 0 -and -not $text.EndsWith("`n")) { $text += "`r`n" }
    $text += "# BEGIN devMS`r`n" + ($lines -join "`r`n") + "`r`n# END devMS`r`n"
    [IO.File]::WriteAllText($hosts, $text)
    Write-Host "hosts file updated: $($lines -join ' / ')"
}
EOT
}

render_trust_ca_linux() {
  cat <<'EOT'
#!/usr/bin/env bash
# devMS client setup for Linux (Debian/Ubuntu) and macOS. Run as root, in the folder with ca.crt and hosts.txt.
#   sudo ./trust-ca-linux.sh              # trust ca.crt system-wide
#   sudo ./trust-ca-linux.sh --add-hosts  # also add the devMS line of hosts.txt to /etc/hosts (replaced on re-run)
# Nothing leaves this computer: no download, no network call.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
[[ "$(id -u)" == 0 ]] || { echo "run as root: sudo $0 $*" >&2; exit 1; }
[[ -f "$here/ca.crt" ]] || { echo "ca.crt not found next to this script" >&2; exit 1; }
if [[ "$(uname -s)" == Darwin ]]; then
  security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain "$here/ca.crt"
else
  cp "$here/ca.crt" /usr/local/share/ca-certificates/devms-ca.crt
  update-ca-certificates
fi
echo "devMS certificate authority trusted (browsers using the system store). Firefox: import ca.crt in its own certificate manager."
if [[ "${1:-}" == --add-hosts ]]; then
  tmp="$(mktemp)"
  { sed '/^# BEGIN devMS$/,/^# END devMS$/d' /etc/hosts; echo "# BEGIN devMS"; grep -v '^[[:space:]]*#' "$here/hosts.txt" | grep -v '^[[:space:]]*$'; echo "# END devMS"; } >"$tmp"
  cat "$tmp" >/etc/hosts; rm -f "$tmp"
  echo "/etc/hosts updated"
fi
EOT
}

# lan_client_files BASE SLUG: writes $HOME_DIR/client/ (ca.crt, hosts.txt, trust scripts, README-clients.txt).
lan_client_files() {
  local base="$1" slug="$2" ip="${CONF[DEVMS_LAN_IP]}" dir="$HOME_DIR/client"
  step "Client files ($dir)"
  if ((OPT_DRY)); then info "[dry-run] write ca.crt, hosts.txt, trust-ca-windows.ps1, trust-ca-linux.sh, README-clients.txt in $dir"; return 0; fi
  mkdir -p "$dir"
  cp -f "$HOME_DIR/certs/ca.crt" "$dir/ca.crt"
  render_hosts_txt "$ip" "$base" "$slug" | write_file "$dir/hosts.txt" 644
  render_trust_ca_windows | write_file "$dir/trust-ca-windows.ps1" 644
  render_trust_ca_linux | write_file "$dir/trust-ca-linux.sh" 755
  render_client_readme "$ip" "$base" "$slug" "${CONF[DEVMS_LAN_DNS]}" | write_file "$dir/README-clients.txt" 644
  chmod 755 "$dir"
  ok "wrote the client files: copy the folder $dir to the client computers"
}

print_lan_instructions() {
  local base slug ip dns
  base="${INSTALL_BASE:-$(state_get DEVMS_BASE_DOMAIN)}"; slug="${CONF[DEVMS_COMPANY_SLUG]}"; ip="${CONF[DEVMS_LAN_IP]}"; dns="${CONF[DEVMS_LAN_DNS]}"
  printf '\n    %sLAN mode: set up the client computers%s  (this server: %s)\n' "$C_BLD" "$C_OFF" "$ip"
  printf '      1. Copy %s/client/ to each client and run trust-ca-windows.ps1 / trust-ca-linux.sh (trusts the devMS CA).\n' "$HOME_DIR"
  if [[ "$dns" == dnsmasq ]]; then
    printf '      2. DNS: point the clients (or your router/DHCP) at %s: dnsmasq answers *.%s with %s.\n' "$ip" "$base" "$ip"
    printf '         Without changing DNS settings, add this hosts-file line instead:\n'
  else
    printf '      2. Hosts file of every client (Windows: C:\\Windows\\System32\\drivers\\etc\\hosts; Linux/macOS: /etc/hosts):\n'
  fi
  printf '           %s\n' "$(render_hosts_lines "$ip" "$base" "$slug")"
  printf '         (also in %s/client/hosts.txt)\n' "$HOME_DIR"
}

# ----------------------------------------------------------------------------------------------------------------------
# offline bundle (tools/devms/save-images.mjs --offline): Docker debs, images, ClamAV signatures, all from local files
#   MANIFEST.txt  images/devms-images.tar  devms/  debs/<os>-<version>-<arch>/*.deb  clamav-db/*.c?d  windows/*.wsl
# ----------------------------------------------------------------------------------------------------------------------
OFFLINE_PREFIX=""   # path prefix of the bundle root inside a .tar
OFFLINE_FILES=""    # newline-separated list of the files of the bundle, relative to its root

# os_facts: sets OS_ID OS_VER OS_ARCH (DEVMS_FORCE_OS=id:version:arch overrides, for tests)
os_facts() {
  if [[ -n "${DEVMS_FORCE_OS:-}" ]]; then IFS=: read -r OS_ID OS_VER OS_ARCH <<<"$DEVMS_FORCE_OS"; return 0; fi
  OS_ID=""; OS_VER=""
  # shellcheck disable=SC1091
  if [[ -r /etc/os-release ]]; then OS_ID="$(. /etc/os-release && echo "${ID:-}")"; OS_VER="$(. /etc/os-release && echo "${VERSION_ID:-}")"; fi
  OS_ARCH="$(dpkg --print-architecture 2>/dev/null || true)"
  if [[ -z "$OS_ARCH" ]]; then case "$(uname -m)" in x86_64) OS_ARCH=amd64 ;; aarch64) OS_ARCH=arm64 ;; *) OS_ARCH="$(uname -m)" ;; esac; fi
}

# offline_normalize PREFIX: stdin = file list; prints the files under PREFIX with PREFIX removed.
offline_normalize() {
  local prefix="$1" l
  while IFS= read -r l; do
    l="${l#./}"
    [[ -z "$l" || "$l" == */ ]] && continue
    [[ "$l" == "$prefix"* ]] && printf '%s\n' "${l#"$prefix"}"
  done
}
# offline_find_prefix: stdin = file list; prints the directory part (with trailing /) of the shallowest MANIFEST.txt.
offline_find_prefix() {
  local l best="" bestn=999 n
  while IFS= read -r l; do
    l="${l#./}"
    [[ "$l" == MANIFEST.txt || "$l" == */MANIFEST.txt ]] || continue
    n="${l//[^\/]/}"; n=${#n}
    if ((n < bestn)); then best="${l%MANIFEST.txt}"; bestn=$n; fi
  done
  printf '%s' "$best"
}

# offline_has PATTERN: does the bundle list contain a file matching the extended regex?
offline_has() { grep -Eq -- "$1" <<<"$OFFLINE_FILES"; }

# offline_problems KEY NEED_DOCKER NEED_IMAGES NEED_CLAM "MISSING_TOOLS": prints one line per missing piece (pure over
# OFFLINE_FILES). Empty output = the bundle has everything this machine needs.
offline_problems() {
  local key="$1" need_docker="$2" need_images="$3" need_clam="$4" tools="$5" p t
  offline_has '^MANIFEST\.txt$' || echo "MANIFEST.txt (this does not look like a devMS offline bundle: build one with node tools/devms/save-images.mjs --offline)"
  ((need_images)) && { offline_has '^images/devms-images\.tar$' || echo "images/devms-images.tar (the container images)"; }
  if ((need_docker)); then
    for p in docker-ce docker-ce-cli containerd.io docker-compose-plugin; do
      offline_has "^debs/${key}/${p}_[^/]*\\.deb\$" || echo "debs/$key/${p}_*.deb (Docker Engine package for $key: this bundle was not built for this OS/architecture)"
    done
  fi
  for t in $tools; do
    case "$t" in openssl) p=openssl ;; curl) p=curl ;; *) p="$t" ;; esac
    offline_has "^debs/${key}/${p}_[^/]*\\.deb\$" || echo "debs/$key/${p}_*.deb (needed because '$t' is not installed on this server)"
  done
  if ((${6:-0})); then
    for t in "${OCR_LANGS[@]}"; do
      offline_has "^ocr/tessdata_best/$t\\.traineddata\$" || echo "ocr/tessdata_best/$t.traineddata (OCR best models: rebuild the bundle with a current save-images.mjs, or set DEVMS_OCR_MODELS=fast)"
    done
  fi
  if ((need_clam)); then
    offline_has '^clamav-db/[^/]+\.c[lv]d$' || echo "clamav-db/*.cvd (ClamAV signature snapshot: rebuild the bundle with --with-clamav-db, or set DEVMS_CLAMAV=off)"
  fi
  return 0
}

offline_key() { printf '%s-%s-%s' "$OS_ID" "$OS_VER" "$OS_ARCH"; }

# offline_manifest_get KEY: value of a "key: value" header line of MANIFEST.txt
offline_manifest_get() {
  local line
  if [[ -d "$OFFLINE_DIR" ]]; then
    [[ -r "$OFFLINE_DIR/MANIFEST.txt" ]] || return 0
    line="$(sed -n "s/^$1: //p" "$OFFLINE_DIR/MANIFEST.txt" | head -n1 || true)"
    printf '%s' "$line"; return 0
  elif [[ -f "$OFFLINE_DIR" ]]; then
    line="$(tar -xOf "$OFFLINE_DIR" "${OFFLINE_PREFIX}MANIFEST.txt" 2>/dev/null | sed -n "s/^$1: //p" | head -n1 || true)"
    printf '%s' "$line"; return 0
  fi
}

# offline_detect: sets OFFLINE_ACTIVE / OFFLINE_DIR from --offline PATH, or the offline/ folder (or the bundle root) next to the script.
offline_detect() {
  local src="$OPT_OFFLINE" d
  if [[ -z "$src" || "$src" == auto ]]; then
    for d in "$SRC_DIR/offline" "$SRC_DIR/.."; do
      [[ -f "$d/MANIFEST.txt" ]] && { src="$(cd "$d" && pwd)"; break; }
    done
    if [[ -z "$src" || "$src" == auto ]]; then
      [[ "$OPT_OFFLINE" == auto ]] && die "--offline: no offline bundle found next to the script (expected ./offline/ or the bundle root containing MANIFEST.txt)"
      return 0
    fi
  fi
  [[ -e "$src" ]] || die "offline bundle not found: $src"
  OFFLINE_ACTIVE=1
  OFFLINE_DIR="$(readlink -f "$src")"
}

# offline_prepare: lists the bundle (extracting a .tar unless dry-run), checks it against this machine, sets OFFLINE_DIR.
offline_prepare() { # offline_prepare NEED_DOCKER NEED_TOOLS NEED_CLAM
  step "Offline bundle"
  local need_docker="$1" tools="$2" need_clam="$3" list prefix pb strip n
  os_facts
  if [[ -d "$OFFLINE_DIR" ]]; then
    list="$(cd "$OFFLINE_DIR" && find . -type f | sed 's|^\./||')"
  elif [[ -f "$OFFLINE_DIR" ]]; then
    list="$(tar -tf "$OFFLINE_DIR")"
  else
    die "offline bundle is neither a directory nor a file: $OFFLINE_DIR"
  fi
  prefix="$(offline_find_prefix <<<"$list")"
  OFFLINE_PREFIX="$prefix"
  OFFLINE_FILES="$(offline_normalize "$prefix" <<<"$list")"
  info "bundle: $OFFLINE_DIR ($(wc -l <<<"$OFFLINE_FILES") files), target $(offline_key)"
  if [[ -f "$OFFLINE_DIR" ]] && ((!OPT_DRY)); then
    n="${prefix//[^\/]/}"; strip=${#n}
    OFFLINE_TMP="$(mktemp -d /var/tmp/devms-offline.XXXXXX)"
    info "extracting the bundle to $OFFLINE_TMP (removed when the install ends)"
    tar -xf "$OFFLINE_DIR" -C "$OFFLINE_TMP" --strip-components="$strip"
    OFFLINE_DIR="$OFFLINE_TMP"
  elif [[ -f "$OFFLINE_DIR" ]]; then
    info "[dry-run] a .tar bundle would be extracted to /var/tmp first"
  fi
  pb="$(offline_problems "$(offline_key)" "$need_docker" "$([[ -n "$OPT_IMAGES" ]] && echo 0 || echo 1)" "$need_clam" "$tools" "$(ocr_bundle_needed && echo 1 || echo 0)")"
  if [[ -n "$pb" ]]; then
    local l
    while IFS= read -r l; do pf_fail "the offline bundle lacks $l"; done <<<"$pb"
  else
    ok "the bundle has everything needed for this machine"
  fi
  local ba bv; ba="$(offline_manifest_get arch)"; bv="$(offline_manifest_get devms-version)"
  [[ -z "$ba" || -z "$OS_ARCH" || "$ba" == "$OS_ARCH" ]] || pf_fail "the bundle was built for $ba but this machine is $OS_ARCH"
  [[ -z "$bv" ]] || info "bundle version: $bv"
}

# docker_usable: a real, local Docker Engine with the compose plugin is already here.
is_docker_desktop() { local os; os="$(docker info --format '{{.OperatingSystem}}' 2>/dev/null || true)"; [[ "${os,,}" == *"docker desktop"* ]]; }
docker_usable() {
  local dbin; dbin="$(command -v docker 2>/dev/null || true)"
  [[ -n "$dbin" && "$dbin" != /mnt/* ]] || return 1
  is_docker_desktop && return 1
  "$dbin" compose version >/dev/null 2>&1
}
# missing_tools: the tools this installer needs that the system lacks.
missing_tools() { local t; for t in openssl curl; do command -v "$t" >/dev/null 2>&1 || printf '%s ' "$t"; done; }

# offline_apt_opts LISTS_DIR: apt options that make the bundle's debs/<os> folder the ONLY package source (a file: repository
# indexed by its Packages file, own lists directory): the system's sources and lists are neither used nor touched.
offline_apt_opts() {
  printf '%s\n' -o "Dir::Etc::sourcelist=$1/sources.list" -o Dir::Etc::sourceparts=- -o "Dir::State::Lists=$1/lists" \
    -o APT::Get::List-Cleanup=0 -o Acquire::Languages=none
}
OFFLINE_APT_DIR=""
# offline_install_debs PACKAGE...: installs the packages from the bundle. apt keeps what the system has when it is recent
# enough and takes the rest (or a newer copy of a library the new packages need) from the bundle; nothing is downloaded.
offline_install_debs() {
  local dir; dir="$OFFLINE_DIR/debs/$(offline_key)"
  info "installing $* from $dir (local repository, no network)"
  if ((OPT_DRY)); then printf '    %s[dry-run]%s apt-get install -y --no-install-recommends %s   (source: file:%s only)\n' "$C_YEL" "$C_OFF" "$*" "$dir"; return 0; fi
  compgen -G "$dir/*.deb" >/dev/null || die "the offline bundle has no .deb files for $(offline_key) (expected $dir/*.deb)"
  if [[ ! -f "$dir/Packages" ]]; then # bundle without an index: install the files themselves
    run env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-download --no-install-recommends "$dir"/*.deb ||
      die "installing the bundled packages failed (see $LOG_FILE)"
    return 0
  fi
  local opts=()
  if [[ -z "$OFFLINE_APT_DIR" ]]; then
    OFFLINE_APT_DIR="$(mktemp -d /var/tmp/devms-apt.XXXXXX)"
    mkdir -p "$OFFLINE_APT_DIR/lists/partial"
    ln -s "$dir" "$OFFLINE_APT_DIR/repo" # a path without spaces for the sources line
    printf 'deb [trusted=yes] file:%s/repo ./\n' "$OFFLINE_APT_DIR" >"$OFFLINE_APT_DIR/sources.list"
    mapfile -t opts < <(offline_apt_opts "$OFFLINE_APT_DIR")
    run apt-get "${opts[@]}" update || die "could not read the bundle's package index $dir/Packages (see $LOG_FILE)"
  fi
  mapfile -t opts < <(offline_apt_opts "$OFFLINE_APT_DIR")
  run env DEBIAN_FRONTEND=noninteractive apt-get "${opts[@]}" install -y --no-install-recommends "$@" ||
    die "installing $* from the bundle failed (see $LOG_FILE): the bundle may be older than this server's packages (rebuild it, or install them yourself)"
}

# clamav_offline_decide CLAM: sets CLAM_EFFECTIVE (on|off). ClamAV needs a signature database; offline it can only come
# from the bundle (or a database already installed).
CLAM_SNAPSHOT=0
CLAM_EFFECTIVE=off
clamav_offline_decide() {
  CLAM_EFFECTIVE="$1"
  [[ "$1" == on ]] || return 0
  if compgen -G "${CONF[DEVMS_DATA_DIR]}/clamav/*.c[lv]d" >/dev/null; then return 0; fi
  if offline_has '^clamav-db/[^/]+\.c[lv]d$'; then CLAM_SNAPSHOT=1; return 0; fi
  CLAM_EFFECTIVE=off
  if [[ "${CONF[DEVMS_CLAMAV]}" == on ]]; then
    pf_fail "DEVMS_CLAMAV=on but this offline bundle has no ClamAV signature snapshot and none is installed: rebuild the bundle with --with-clamav-db, or set DEVMS_CLAMAV=off (uploads are then not scanned for malware)"
  else
    warn "ClamAV stays off: no signature snapshot in the offline bundle (rebuild it with --with-clamav-db)"
  fi
}
clamav_install_snapshot() {
  ((CLAM_SNAPSHOT)) || return 0
  info "ClamAV: installing the bundled signature snapshot (freshclam stays off)"
  if ((OPT_DRY)); then info "[dry-run] copy $OFFLINE_DIR/clamav-db/* to ${CONF[DEVMS_DATA_DIR]}/clamav"; return 0; fi
  mkdir -p "${CONF[DEVMS_DATA_DIR]}/clamav"
  cp -f "$OFFLINE_DIR"/clamav-db/*.c[lv]d "${CONF[DEVMS_DATA_DIR]}/clamav/"
}

# ----------------------------------------------------------------------------------------------------------------------
# secrets (generated once, never regenerated)
# ----------------------------------------------------------------------------------------------------------------------
SECRET_KEYS=(POSTGRES_PASSWORD DMS_OWNER_PASSWORD DMS_API_PASSWORD DMS_WORKER_PASSWORD DMS_PLATFORM_PASSWORD DMS_RELAY_PASSWORD
  DMS_RECORDS_PASSWORD DMS_AUDIT_ADMIN_PASSWORD KEYCLOAK_DB_PASSWORD MINIO_ROOT_PASSWORD MINIO_KMS_SECRET_KEY S3_SECRET_KEY
  KEYCLOAK_ADMIN_PASSWORD SECRETS_KEY PLATFORM_OPERATOR_PASSWORD USAGE_WEBHOOK_SECRET)
# Secrets bound to restored data (not to the database roles of the new server): adopted from a backup on restore.
DATA_SECRET_KEYS=(SECRETS_KEY MINIO_KMS_SECRET_KEY KEYCLOAK_ADMIN_PASSWORD PLATFORM_OPERATOR_PASSWORD USAGE_WEBHOOK_SECRET)

rand_hex() { local n="${1:-24}"; od -An -N"$n" -tx1 /dev/urandom | tr -d ' \n'; }

gen_secret_value() {
  case "$1" in
    MINIO_KMS_SECRET_KEY) printf 'devms-key:%s' "$(head -c 32 /dev/urandom | base64 | tr -d '\n')" ;;
    SECRETS_KEY) rand_hex 32 ;;
    *) rand_hex 24 ;;
  esac
}

# secrets_has FILE KEY
secrets_has() { [[ -r "$1" ]] && grep -q "^$2=" "$1"; }
secrets_get() { [[ -r "$1" ]] && sed -n "s/^$2=//p" "$1" | head -n1; }

# secrets_ensure FILE: adds the missing keys only; existing values are never touched. Returns the number added in SECRETS_ADDED.
SECRETS_ADDED=0
secrets_ensure() {
  local file="$1" k added=0 content=""
  [[ -r "$file" ]] && content="$(cat "$file")"
  for k in "${SECRET_KEYS[@]}"; do
    if ! grep -q "^$k=" <<<"$content"; then
      content+="${content:+$'\n'}$k=$(gen_secret_value "$k")"
      added=$((added + 1))
    fi
  done
  SECRETS_ADDED=$added
  ((added == 0)) && return 0
  if ((OPT_DRY)); then printf '    %s[dry-run]%s generate %d secret(s) into %s\n' "$C_YEL" "$C_OFF" "$added" "$file"; return 0; fi
  mkdir -p "$(dirname "$file")"
  (umask 077; printf '%s\n' "$content" >"$file")
  chmod 600 "$file"
}

# secrets_adopt FROM TO KEY...: copy the named keys of an archived secrets file into the live one.
secrets_adopt() {
  local from="$1" to="$2" k v tmp
  shift 2
  for k in "$@"; do
    v="$(secrets_get "$from" "$k")"
    [[ -n "$v" ]] || continue
    tmp="$(mktemp)"
    grep -v "^$k=" "$to" >"$tmp" || true
    printf '%s=%s\n' "$k" "$v" >>"$tmp"
    (umask 077; cat "$tmp" >"$to")
    rm -f "$tmp"
  done
  chmod 600 "$to"
}

# ----------------------------------------------------------------------------------------------------------------------
# rendering (pure: stdout)
# ----------------------------------------------------------------------------------------------------------------------
# env_quote: the compose .env format keeps values literal inside single quotes; values here never contain a single quote.
render_env() { # render_env BASE_DOMAIN SECRETS_FILE PLATFORM(on|off) CLAMAV(on|off)
  local base="$1" secrets="$2" platform="$3" clam="$4" k profiles="" ocr smtp_from notify_host="" notify_port="25"
  smtp_parse "${CONF[DEVMS_SMTP_URL]}"
  [[ "$SMTP_PASS" != *\'* ]] || die "the SMTP password must not contain a single quote (percent-encode it as %27)"
  smtp_from="${SMTP_FROM:-no-reply@${base}}"
  [[ "${CONF[DEVMS_OCR_ARABIC]}" == on ]] && ocr=auto || ocr=eng
  # The API's own mailer uses the same server (plain, STARTTLS or implicit TLS; AUTH PLAIN over TLS only).
  if [[ -n "$SMTP_HOST" ]]; then notify_host="$SMTP_HOST"; notify_port="$SMTP_PORT"; fi
  [[ "$clam" == on ]] && profiles="clamav"
  [[ "$platform" == on ]] && profiles="${profiles:+$profiles,}platform"
  local dns_up=() nofresh=false
  if is_lan_mode && [[ "${CONF[DEVMS_LAN_DNS]}" == dnsmasq ]]; then
    profiles="${profiles:+$profiles,}dnsmasq"
    mapfile -t dns_up < <(lan_upstream_dns)
  fi
  # The run in progress decides (install/upgrade with or without --offline): a later online install turns freshclam back on.
  if ((OFFLINE_ACTIVE)); then nofresh=true; fi
  printf '%s\n' "# Generated by devms.sh: do not edit (re-run 'devms.sh install' to regenerate)."
  printf "COMPOSE_PROJECT_NAME=devms\n"
  printf "COMPOSE_PROFILES=%s\n" "$profiles"
  printf "DEVMS_BASE_DOMAIN=%s\n" "$base"
  printf "DEVMS_PORT_SUFFIX=%s\n" "$(port_suffix)"
  printf "DEVMS_HTTP_PORT=%s\n" "${CONF[DEVMS_HTTP_PORT]}"
  printf "DEVMS_HTTPS_PORT=%s\n" "${CONF[DEVMS_HTTPS_PORT]}"
  printf "DEVMS_DATA_DIR=%s\n" "${CONF[DEVMS_DATA_DIR]}"
  printf "DEVMS_REGISTRY=%s\n" "${CONF[DEVMS_REGISTRY]}"
  printf "DEVMS_VERSION=%s\n" "${CONF[DEVMS_VERSION]}"
  printf "DEVMS_OCR_DEFAULT=%s\n" "$ocr"
  printf "DEVMS_IMAP=%s\n" "${CONF[DEVMS_IMAP]}"
  # Without ClamAV the scan stage still hashes and type-checks uploads, but does not look for malware.
  if [[ "$clam" == on ]]; then printf "DEVMS_MALWARE_SCAN=clamav\n"; else printf "DEVMS_MALWARE_SCAN=off\n"; fi
  printf "DEVMS_MINIO_IMAGE=%s\nDEVMS_KEYCLOAK_IMAGE=%s\nDEVMS_GOTENBERG_IMAGE=%s\nDEVMS_CLAMAV_IMAGE=%s\nDEVMS_CADDY_IMAGE=%s\n" \
    "$IMG_MINIO" "$IMG_KEYCLOAK" "$IMG_GOTENBERG" "$IMG_CLAMAV" "$IMG_CADDY"
  printf "DEVMS_DNSMASQ_IMAGE=%s\nDEVMS_CLAMAV_NO_FRESHCLAMD=%s\n" "$IMG_DNSMASQ" "$nofresh"
  printf "DEVMS_LAN_IP=%s\nDEVMS_DNSMASQ_DNS1=%s\nDEVMS_DNSMASQ_DNS2=%s\n" "${CONF[DEVMS_LAN_IP]:-}" "${dns_up[0]:-1.0.0.1}" "${dns_up[1]:-${dns_up[0]:-1.1.1.1}}"
  printf "DEVMS_SMTP_HOST=%s\nDEVMS_SMTP_PORT=%s\nDEVMS_SMTP_FROM=%s\nDEVMS_SMTP_USER=%s\nDEVMS_SMTP_SECURITY=%s\n" \
    "${SMTP_HOST:-localhost}" "${SMTP_PORT:-25}" "$smtp_from" "$SMTP_USER" "${SMTP_SECURITY:-none}"
  # Passwords may contain $ or #: compose .env single quotes keep them literal.
  printf "DEVMS_SMTP_PASSWORD='%s'\n" "$SMTP_PASS"
  printf "DEVMS_NOTIFY_SMTP_HOST=%s\nDEVMS_NOTIFY_SMTP_PORT=%s\n" "${notify_host:-localhost}" "$notify_port"
  printf "DEVMS_NOTIFY_SMTP_SECURITY=%s\n" "${SMTP_SECURITY:-none}"
  for k in "${SECRET_KEYS[@]}"; do
    [[ "$k" == PLATFORM_OPERATOR_PASSWORD ]] && continue
    printf "%s='%s'\n" "$k" "$(secrets_get "$secrets" "$k")"
  done
}

# Per-bucket CORS for the browser's presigned PUT/GET (MinIO lets a bucket rule override MINIO_API_CORS_ALLOW_ORIGIN, so
# the development cors.xml from infra/minio must not reach a devMS server). render_cors BASE
render_cors() {
  cat <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!-- Generated by devms.sh: company hosts of this server only. -->
<CORSConfiguration>
  <CORSRule>
    <AllowedOrigin>https://*.${1}$(port_suffix)</AllowedOrigin>
    <AllowedMethod>GET</AllowedMethod>
    <AllowedMethod>HEAD</AllowedMethod>
    <AllowedMethod>PUT</AllowedMethod>
    <AllowedHeader>*</AllowedHeader>
    <ExposeHeader>ETag</ExposeHeader>
    <ExposeHeader>Content-Range</ExposeHeader>
    <ExposeHeader>Accept-Ranges</ExposeHeader>
    <ExposeHeader>Content-Length</ExposeHeader>
    <MaxAgeSeconds>3600</MaxAgeSeconds>
  </CORSRule>
</CORSConfiguration>
EOF
}

# render_caddyfile MODE(test|domain) BASE PLATFORM(on|off) ADMIN_EMAIL
render_caddyfile() {
  local mode="$1" base="$2" platform="$3" email="$4" https_port="${CONF[DEVMS_HTTPS_PORT]}" suffix tls hsts=""
  suffix="$(port_suffix)"
  cat <<EOF
# Generated by devms.sh: do not edit (re-run 'devms.sh install' to regenerate).
{
	http_port ${CONF[DEVMS_HTTP_PORT]}
	https_port ${https_port}
	auto_https disable_redirects
EOF
  if [[ "$mode" == domain ]]; then
    cat <<EOF
	email ${email}
	on_demand_tls {
		ask http://api:3000/internal/tls-ask
	}
EOF
    tls=$'\ttls {\n\t\ton_demand\n\t}'
    hsts=$'\t\tStrict-Transport-Security "max-age=31536000"'
  else
    tls=$'\ttls /certs/server.crt /certs/server.key'
  fi
  cat <<EOF
}

http:// {
	redir https://{host}${suffix}{uri} permanent
}

https:// {
${tls}
	encode zstd gzip
	header {
		X-Content-Type-Options nosniff
		Referrer-Policy strict-origin-when-cross-origin
		-Server
${hsts}
	}

	# Never reachable from outside: the TLS ask endpoint and metrics.
	@internal path /internal /internal/* /metrics /metrics/*
	handle @internal {
		respond "Not found" 404
	}

	# Keycloak. The master realm and the admin console answer to private networks only.
	@auth host auth.${base}
	handle @auth {
		@kcadmin path /admin /admin/* /realms/master /realms/master/*
		handle @kcadmin {
			@private remote_ip private_ranges
			handle @private {
				reverse_proxy keycloak:8080
			}
			handle {
				respond "Forbidden" 403
			}
		}
		handle {
			reverse_proxy keycloak:8080
		}
	}

	# Object storage: browsers upload and download through presigned URLs.
	@s3 host s3.${base}
	handle @s3 {
		reverse_proxy minio:9000
	}
EOF
  if [[ "$platform" == on ]]; then
    cat <<EOF

	# Platform console (devms.sh platform off removes this block).
	@platform host platform.${base}
	handle @platform {
		@papi path /api/* /auth/* /platform/* /health/*
		handle @papi {
			reverse_proxy api:3000
		}
		handle {
			reverse_proxy console:8080
		}
	}
EOF
  else
    cat <<EOF

	# Platform console off (devms.sh platform on): neither the console nor the platform API answer on its host.
	@platform host platform.${base}
	handle @platform {
		respond "Not found" 404
	}
EOF
  fi
  cat <<'EOF'

	# Company hosts: SPA from web, API and BFF auth from api. The event stream is never buffered.
	handle {
		@sse path /api/v1/me/stream
		handle @sse {
			reverse_proxy api:3000 {
				flush_interval -1
				transport http {
					read_timeout 1h
				}
			}
		}
		@api path /api/* /auth/* /platform/* /health/*
		handle @api {
			reverse_proxy api:3000
		}
		handle {
			reverse_proxy web:8080
		}
	}
}
EOF
}

# ----------------------------------------------------------------------------------------------------------------------
# system checks (small pure parsers + probes)
# ----------------------------------------------------------------------------------------------------------------------
os_supported() { # os_supported ID VERSION_ID
  case "$1:$2" in ubuntu:24.04 | debian:12) return 0 ;; *) return 1 ;; esac
}
mem_gb() { awk '/^MemTotal:/ {printf "%d", ($2 + 1048575) / 1048576}' /proc/meminfo; }
mem_gb_exact() { awk '/^MemTotal:/ {printf "%d", $2 / 1048576}' /proc/meminfo; }
clamav_enabled() { # clamav_enabled SETTING RAM_GB -> prints on|off
  case "$1" in on) echo on ;; off) echo off ;; *) (("$2" >= 16)) && echo on || echo off ;; esac
}
port_in_use() { command -v ss >/dev/null 2>&1 && [[ -n "$(ss -H -ltn "sport = :$1" 2>/dev/null || true)" ]]; }
detect_ip() { ip -4 route get 1.1.1.1 2>/dev/null | awk '{for (i = 1; i < NF; i++) if ($i == "src") {print $(i + 1); exit}}'; }
# Test-mode address. Inside a WSL2 distro in NAT mode the eth0 address is private to the WSL VM and changes at every WSL
# restart, so use 127.0.0.1: Windows forwards localhost ports into WSL (only this Windows machine can reach it; devms.ps1
# passes DEVMS_TEST_IP=<Windows LAN IP> and sets up port forwarding for LAN access).
wsl_nat() { command -v wslinfo >/dev/null 2>&1 && [[ "$(wslinfo --networking-mode 2>/dev/null || true)" == nat ]]; }
test_ip_default() { if wsl_nat; then echo 127.0.0.1; else detect_ip; fi; }

PREFLIGHT_FAILS=0
pf_fail() {
  if ((OPT_SKIP_CHECKS)); then warn "$* (ignored: --skip-checks)"; else err "$*"; PREFLIGHT_FAILS=$((PREFLIGHT_FAILS + 1)); fi
}

preflight() {
  step "Preflight checks"
  local id="" ver="" cpus ram disk_dir disk_gb p
  # shellcheck disable=SC1091
  if [[ -r /etc/os-release ]]; then id="$(. /etc/os-release && echo "${ID:-}")"; ver="$(. /etc/os-release && echo "${VERSION_ID:-}")"; fi
  if os_supported "$id" "$ver"; then ok "OS $id $ver"; else pf_fail "unsupported OS '$id $ver' (Ubuntu 24.04 or Debian 12 required)"; fi
  cpus="$(nproc 2>/dev/null || echo 1)"
  if ((cpus >= 4)); then ok "CPU: $cpus cores"; else pf_fail "$cpus CPU core(s): at least 4 required"; fi
  ram="$(mem_gb)"
  if ((ram >= 16)); then ok "RAM: ${ram} GB"; elif ((ram >= 8)); then warn "RAM: ${ram} GB (works, but 16 GB or more is recommended; ClamAV stays off)"; else pf_fail "${ram} GB of RAM: at least 8 GB required"; fi
  disk_dir="${CONF[DEVMS_DATA_DIR]}"
  while [[ ! -d "$disk_dir" && "$disk_dir" != "/" ]]; do disk_dir="$(dirname "$disk_dir")"; done
  disk_gb="$(df -Pk "$disk_dir" | awk 'NR==2 {printf "%d", $4 / 1048576}')"
  if ((disk_gb >= 50)); then ok "Disk: ${disk_gb} GB free under $disk_dir"; else pf_fail "${disk_gb} GB free under $disk_dir: at least 50 GB required"; fi
  for p in "${CONF[DEVMS_HTTP_PORT]}" "${CONF[DEVMS_HTTPS_PORT]}"; do
    if port_in_use "$p" && ! compose_running_caddy; then pf_fail "port $p is already in use (stop the other web server, or set DEVMS_HTTP_PORT / DEVMS_HTTPS_PORT)"; else ok "port $p is free"; fi
  done
  if is_lan_mode; then
    lan_preflight
  elif ! is_test_mode; then
    check_dns
    [[ "${CONF[DEVMS_HTTP_PORT]}" == 80 ]] || warn "Let's Encrypt validates on port 80: with DEVMS_HTTP_PORT=${CONF[DEVMS_HTTP_PORT]} certificates need a port-80 forward to it"
  fi
  if ((PREFLIGHT_FAILS > 0)) && ! ((OPT_DRY)); then die "$PREFLIGHT_FAILS preflight check(s) failed (fix them, or re-run with --skip-checks at your own risk)"; fi
  return 0
}

# LAN mode: no public DNS, no internet. Needs this server's private address (and a free port 53 on it for dnsmasq).
lan_preflight() {
  local ip="${CONF[DEVMS_LAN_IP]:-}"
  if [[ -z "$ip" ]]; then pf_fail "LAN mode: no private IPv4 address found on this server: set DEVMS_LAN_IP"; return 0; fi
  if is_private_ip4 "$ip"; then ok "LAN address $ip (clients reach the server there)"; else warn "DEVMS_LAN_IP=$ip is not a private (RFC 1918) address"; fi
  info "LAN mode: certificates come from devMS's own CA, no Let's Encrypt, no public DNS"
  if [[ "${CONF[DEVMS_LAN_DNS]}" == dnsmasq ]]; then
    if ! command -v ss >/dev/null 2>&1; then warn "ss not found: cannot check that port 53 is free on $ip"
    elif [[ -n "$(compose_running_dnsmasq)" ]]; then ok "port 53 on $ip is held by devMS's own dnsmasq"
    elif ss -H -lntu 'sport = :53' 2>/dev/null | port53_conflict "$ip"; then
      pf_fail "port 53 is already used on $ip (another DNS server?): stop it, or use DEVMS_LAN_DNS=hosts. systemd-resolved's 127.0.0.53 is fine and is not the problem"
    else ok "port 53 is free on $ip (dnsmasq)"; fi
  fi
}
compose_running_dnsmasq() { command -v docker >/dev/null 2>&1 && docker compose --project-name devms ps -q dnsmasq 2>/dev/null || true; }

compose_running_caddy() { command -v docker >/dev/null 2>&1 && [[ -n "$(docker compose --project-name devms ps -q caddy 2>/dev/null || true)" ]]; }

check_dns() {
  # The Windows wrapper (devms.ps1) checks DNS against the Windows host: from inside WSL this server's address is not the public one.
  [[ "${DEVMS_ASSUME_DNS:-0}" == 1 ]] && { info "DNS check skipped (done by the caller)"; return 0; }
  local base="${CONF[DEVMS_DOMAIN]}" h ips pub mine
  pub="$(curl -4 -fsS --max-time 5 https://api.ipify.org 2>/dev/null || true)"
  mine="$(hostname -I 2>/dev/null || true)"
  for h in "auth.$base" "${CONF[DEVMS_COMPANY_SLUG]}.$base"; do
    ips="$(getent ahostsv4 "$h" 2>/dev/null | awk '{print $1}' | sort -u | tr '\n' ' ' || true)"
    if [[ -z "$ips" ]]; then pf_fail "DNS: $h does not resolve (create A records for ${CONF[DEVMS_COMPANY_SLUG]}.$base, auth.$base, s3.$base and platform.$base, or a wildcard *.$base)"; continue; fi
    if { [[ -n "$pub" && " $ips" == *" $pub "* ]]; } || [[ " $mine" == *" ${ips%% *} "* ]]; then ok "DNS: $h -> ${ips% }"; else pf_fail "DNS: $h resolves to ${ips% } but this server is ${pub:-${mine%% *}}"; fi
  done
}

# ----------------------------------------------------------------------------------------------------------------------
# file layout
# ----------------------------------------------------------------------------------------------------------------------
f_conf() { echo "$HOME_DIR/devms.conf"; }
f_secrets() { echo "$HOME_DIR/secrets.env"; }
f_state() { echo "$HOME_DIR/state.env"; }
f_env() { echo "$HOME_DIR/.env"; }

state_get() { [[ -r "$(f_state)" ]] && sed -n "s/^$1=//p" "$(f_state)" | head -n1 || true; }
state_set() { # state_set KEY VALUE
  ((OPT_DRY)) && { printf '    %s[dry-run]%s state %s=%s\n' "$C_YEL" "$C_OFF" "$1" "$2"; return 0; }
  local f tmp; f="$(f_state)"; tmp="$(mktemp)"
  { [[ -r "$f" ]] && grep -v "^$1=" "$f" || true; printf '%s=%s\n' "$1" "$2"; } >"$tmp"
  mkdir -p "$HOME_DIR"; cat "$tmp" >"$f"; rm -f "$tmp"
}

find_asset() { # find_asset NAME -> directory of the asset (bundle or repo checkout)
  case "$1" in
    minio) for d in "$SRC_DIR/assets/minio" "$SRC_DIR/../../infra/minio"; do [[ -f "$d/bootstrap.sh" ]] && { echo "$d"; return 0; }; done ;;
    theme) for d in "$SRC_DIR/assets/keycloak-theme/dms" "$SRC_DIR/../../infra/keycloak/themes/dms"; do [[ -d "$d/login" ]] && { echo "$d"; return 0; }; done ;;
  esac
  return 1
}

compose() { docker compose --project-name devms --env-file "$(f_env)" -f "$HOME_DIR/compose.yml" "$@"; }

# ----------------------------------------------------------------------------------------------------------------------
# install steps
# ----------------------------------------------------------------------------------------------------------------------
need_root() { ((OPT_DRY)) || [[ "$(id -u)" == 0 ]] || die "run as root (sudo $0 ...)"; }

docker_ensure() {
  step "Docker Engine"
  local dbin
  dbin="$(command -v docker 2>/dev/null || true)"
  # In WSL, a docker found under /mnt/<drive> is Docker Desktop's Windows CLI (interop PATH): never use it.
  [[ "$dbin" == /mnt/* ]] && { info "ignoring $dbin (Docker Desktop's Windows CLI): devMS uses its own Docker Engine"; dbin=""; }
  if [[ -n "$dbin" ]] && is_docker_desktop; then
    local msg="docker in this system talks to Docker Desktop. devMS needs its own Docker Engine: turn off Docker Desktop's WSL integration for this distro (Settings > Resources > WSL integration), or use devms.ps1, which creates a dedicated distro"
    ((OPT_DRY)) || die "$msg"
    warn "$msg"; return 0
  fi
  if [[ -n "$dbin" ]] && "$dbin" compose version >/dev/null 2>&1; then
    ok "Docker $(docker --version | awk '{print $3}' | tr -d ,) with the compose plugin"
    return 0
  fi
  if ((OFFLINE_ACTIVE)); then
    info "installing Docker Engine and the compose plugin from the offline bundle"
    os_facts
    # shellcheck disable=SC2046  # word splitting of the tool names is intended
    offline_install_debs docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin $(missing_tools)
    run systemctl enable --now docker
    return 0
  fi
  local id=""
  # shellcheck disable=SC1091
  id="$(. /etc/os-release && echo "${ID:-ubuntu}")"
  info "installing Docker Engine and the compose plugin from the official apt repository"
  run apt-get update -y
  run apt-get install -y ca-certificates curl gnupg openssl
  run install -m 0755 -d /etc/apt/keyrings
  run bash -c "curl -fsSL https://download.docker.com/linux/${id}/gpg -o /etc/apt/keyrings/docker.asc && chmod a+r /etc/apt/keyrings/docker.asc"
  run bash -c ". /etc/os-release && echo \"deb [arch=\$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/${id} \$VERSION_CODENAME stable\" > /etc/apt/sources.list.d/docker.list"
  run apt-get update -y
  run apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
  run systemctl enable --now docker
}

ensure_tools() {
  local missing=() t
  for t in openssl curl; do command -v "$t" >/dev/null 2>&1 || missing+=("$t"); done
  ((${#missing[@]} == 0)) && return 0
  if ((OFFLINE_ACTIVE)); then os_facts; offline_install_debs "${missing[@]}"; return 0; fi
  run apt-get update -y
  run apt-get install -y "${missing[@]}"
}

sync_sources() {
  step "Installing files under $HOME_DIR"
  local theme minio
  theme="$(find_asset theme)" || die "Keycloak theme not found next to devms.sh (expected assets/keycloak-theme/dms or ../../infra/keycloak/themes/dms)"
  minio="$(find_asset minio)" || die "MinIO bootstrap files not found next to devms.sh (expected assets/minio or ../../infra/minio)"
  run mkdir -p "$HOME_DIR/logs" "$HOME_DIR/src" "$HOME_DIR/certs" "$HOME_DIR/backups" "${CONF[DEVMS_DATA_DIR]}"/{postgres,minio,caddy,inbox,clamav,backups}
  if ((!OPT_DRY)); then
    # Keep a private copy of the installer so later commands do not depend on where it was unpacked.
    if [[ "$SRC_DIR" != "$HOME_DIR/src" ]]; then
      rm -rf "$HOME_DIR/src"; mkdir -p "$HOME_DIR/src"
      cp -a "$SRC_DIR/devms.sh" "$SRC_DIR/compose.yml" "$SRC_DIR/postgres-init" "$HOME_DIR/src/"
      mkdir -p "$HOME_DIR/src/assets/keycloak-theme"
      cp -a "$minio" "$HOME_DIR/src/assets/minio"
      cp -a "$theme" "$HOME_DIR/src/assets/keycloak-theme/dms"
    fi
    rm -rf "$HOME_DIR/minio" "$HOME_DIR/keycloak-theme" "$HOME_DIR/postgres-init"
    mkdir -p "$HOME_DIR/keycloak-theme"
    cp -a "$minio" "$HOME_DIR/minio"
    cp -a "$theme" "$HOME_DIR/keycloak-theme/dms"
    cp -a "$SRC_DIR/postgres-init" "$HOME_DIR/postgres-init"
    chmod +x "$HOME_DIR/postgres-init/01-roles.sh"
    cp -f "$SRC_DIR/compose.yml" "$HOME_DIR/compose.yml"
    chmod 700 "$HOME_DIR"
    ln -sf "$HOME_DIR/src/devms.sh" /usr/local/bin/devms
    chmod +x "$HOME_DIR/src/devms.sh"
  else
    info "[dry-run] copy compose.yml, postgres-init, MinIO bootstrap and Keycloak theme; link /usr/local/bin/devms"
  fi
}

# Self-signed CA + wildcard certificate for test mode (valid 10 years for the CA, 2 years for the server cert).
ca_ensure() { # ca_ensure BASE
  local base="$1" dir="$HOME_DIR/certs"
  if ((OPT_DRY)); then info "[dry-run] generate a local CA and a wildcard certificate for *.$base in $dir"; return 0; fi
  mkdir -p "$dir"
  if [[ ! -f "$dir/ca.key" ]]; then
    openssl genrsa -out "$dir/ca.key" 4096 2>/dev/null
    openssl req -x509 -new -nodes -key "$dir/ca.key" -sha256 -days 3650 -subj "/O=devMS/CN=devMS local CA" -out "$dir/ca.crt"
    chmod 600 "$dir/ca.key"
  fi
  if [[ ! -f "$dir/server.crt" || "$(cat "$dir/server.base" 2>/dev/null || true)" != "$base" ]]; then
    openssl genrsa -out "$dir/server.key" 2048 2>/dev/null
    openssl req -new -key "$dir/server.key" -subj "/O=devMS/CN=*.$base" -out "$dir/server.csr"
    printf 'subjectAltName=DNS:*.%s,DNS:%s\nbasicConstraints=CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n' "$base" "$base" >"$dir/server.ext"
    openssl x509 -req -in "$dir/server.csr" -CA "$dir/ca.crt" -CAkey "$dir/ca.key" -CAcreateserial -out "$dir/server.crt" -days 730 -sha256 -extfile "$dir/server.ext" 2>/dev/null
    rm -f "$dir/server.csr" "$dir/server.ext"
    printf '%s' "$base" >"$dir/server.base"
  fi
  chmod 644 "$dir/ca.crt" "$dir/server.crt"; chmod 644 "$dir/server.key"
}

print_trust_instructions() {
  local crt="$HOME_DIR/certs/ca.crt"
  cat <<EOF

    ${C_BLD}Test mode: trust the devMS certificate authority${C_OFF}  ($crt)
      Linux (Debian/Ubuntu): sudo cp ca.crt /usr/local/share/ca-certificates/devms-ca.crt && sudo update-ca-certificates
      macOS:   sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain ca.crt
      Windows: certutil -addstore -f Root ca.crt   (administrator prompt)
      Firefox: Settings > Privacy & Security > Certificates > View Certificates > Authorities > Import
      Copy it first, e.g.:  scp root@<server>:$crt .
EOF
}

# The installed configuration (kept for upgrade / restore / platform on|off). Values are re-validated on every load.
write_installed_conf() {
  ((OPT_DRY)) && return 0
  local k
  {
    printf '# devMS configuration in use (copied by install; edit and re-run install to change it)\n'
    for k in "${CONF_KEYS[@]}"; do printf '%s="%s"\n' "$k" "${CONF[$k]:-}"; done
  } | write_file "$(f_conf)" 600
}

# ----------------------------------------------------------------------------------------------------------------------
# OCR models: tessdata_fast (in the imaging image) or tessdata_best (downloaded or from the offline bundle, mounted)
# ----------------------------------------------------------------------------------------------------------------------
ocr_dir() { printf '%s/ocr/tessdata-best' "$HOME_DIR"; }

# The imaging service reads ocr/imaging.env: TESSDATA_PREFIX is set only for "best", so "fast" is the image as it is.
render_ocr_env() { # render_ocr_env fast|best
  printf '# Generated by devms.sh (DEVMS_OCR_MODELS=%s)\n' "$1"
  [[ "$1" != best ]] || printf 'TESSDATA_PREFIX=/opt/tessdata-best\n'
}

write_ocr_env() {
  ((OPT_DRY)) || install -d -m 755 "$HOME_DIR/ocr" "$(ocr_dir)"
  render_ocr_env "${CONF[DEVMS_OCR_MODELS]}" | write_file "$HOME_DIR/ocr/imaging.env" 644
}

# All the files are there and match the checksums recorded when they were fetched.
tessdata_ok() {
  local d l; d="$(ocr_dir)"
  [[ -r "$d/SHA256SUMS" ]] || return 1
  for l in "${OCR_LANGS[@]}"; do [[ -s "$d/$l.traineddata" ]] && grep -q "[ *]$l\.traineddata$" "$d/SHA256SUMS" || return 1; done
  (cd "$d" && sha256sum -c SHA256SUMS >/dev/null 2>&1)
}

ocr_bundle_needed() { [[ "${CONF[DEVMS_OCR_MODELS]:-fast}" == best ]] && ! tessdata_ok; }

# Fetch the tessdata_best files: from the offline bundle (checked against MANIFEST.txt) or from GitHub.
tessdata_fetch() {
  local d l f src want try; d="$(ocr_dir)"
  if tessdata_ok; then ok "tessdata_best files already present and verified"; return 0; fi
  if ((OPT_DRY)); then info "[dry-run] $( ((OFFLINE_ACTIVE)) && echo "copy them from the offline bundle (ocr/tessdata_best, checked against MANIFEST.txt)" || echo "download ${OCR_LANGS[*]} from $TESSDATA_BEST_URL") into $d"; return 0; fi
  if ((!OFFLINE_ACTIVE)) && [[ "$(state_get DEVMS_OFFLINE)" == 1 ]]; then
    die "this is an offline install: give the bundle that carries the models (devms ocr-models best --offline <bundle folder or .tar>)"
  fi
  install -d -m 755 "$HOME_DIR/ocr" "$d"
  for l in "${OCR_LANGS[@]}"; do
    f="$d/$l.traineddata"
    if ((OFFLINE_ACTIVE)); then
      src="$OFFLINE_DIR/ocr/tessdata_best/$l.traineddata"
      [[ -f "$src" ]] || die "the offline bundle lacks ocr/tessdata_best/$l.traineddata"
      want="$(sed -n "s|^\([0-9a-f]\{64\}\)  ocr/tessdata_best/$l\.traineddata\r\{0,1\}\$|\1|p" "$OFFLINE_DIR/MANIFEST.txt" | head -n1)"
      cp -f "$src" "$f.part"
      [[ -n "$want" && "$(sha256sum "$f.part" | cut -d' ' -f1)" == "$want" ]] || { rm -f "$f.part"; die "ocr/tessdata_best/$l.traineddata does not match MANIFEST.txt: the bundle is damaged"; }
    else
      info "downloading $l.traineddata"
      for try in 1 2 3; do
        curl -fsSL --retry 2 --connect-timeout 20 -o "$f.part" "$TESSDATA_BEST_URL/$l.traineddata" && break
        ((try < 3)) || { rm -f "$f.part"; die "cannot download $TESSDATA_BEST_URL/$l.traineddata"; }
        sleep 5
      done
    fi
    chmod 644 "$f.part"; mv -f "$f.part" "$f"
  done
  (cd "$d" && for l in "${OCR_LANGS[@]}"; do sha256sum "$l.traineddata"; done >SHA256SUMS)
  ok "tessdata_best files in $d (checksums in SHA256SUMS)"
}

# TESSDATA_PREFIX replaces the whole folder: tesseract's output configs and PDF font come from the imaging image.
tessdata_support() {
  local d img; d="$(ocr_dir)"; img="$(app_image_ref imaging)"
  if ((OPT_DRY)); then info "[dry-run] copy tesseract's configs and pdf.ttf from $img into $d"; return 0; fi
  docker run --rm --network none --entrypoint sh "$img" -c 'cd /usr/share/tesseract-ocr/*/tessdata && tar -cf - configs tessconfigs pdf.ttf' 2>>"${LOG_FILE:-/dev/null}" |
    tar -xf - -C "$d" --no-same-owner || die "cannot copy tesseract's configuration files from $img"
  chmod -R a+rX "$d"
}

# Called once the imaging image is present.
ocr_models_apply() {
  [[ "${CONF[DEVMS_OCR_MODELS]}" == best ]] || return 0
  step "OCR models: tessdata_best"
  tessdata_fetch
  tessdata_support
}

# Inside the running imaging container: every language listed, and which folder they come from.
ocr_verify() { # ocr_verify fast|best
  local out l
  out="$(compose exec -T imaging tesseract --list-langs 2>&1 | tr -d '\r')" || { err "tesseract did not run in the imaging container: $out"; return 1; }
  for l in "${OCR_LANGS[@]}"; do
    grep -qx "$l" <<<"$out" || { err "language '$l' is missing in the imaging container: $out"; return 1; }
  done
  if [[ "$1" == best ]] && ! grep -q '/opt/tessdata-best' <<<"$out"; then err "the imaging container does not use /opt/tessdata-best: $out"; return 1; fi
  ok "OCR models: $1 (${OCR_LANGS[*]})"
}

# ocr_switch fast|best: write the setting and re-create only the imaging container.
ocr_switch() {
  write_ocr_env
  run compose up -d --no-deps --force-recreate imaging || return 1
  ((OPT_DRY)) && return 0
  (wait_service imaging 180) && ocr_verify "$1"
}

cmd_ocr_models() {
  local want="${1:-}" previous
  [[ "$want" == fast || "$want" == best ]] && [[ $# == 1 ]] || die "usage: devms ocr-models fast|best [--offline BUNDLE]"
  load_installed_conf; need_root; start_log ocr-models
  previous="${CONF[DEVMS_OCR_MODELS]}"
  step "OCR models: $previous -> $want"
  grep -q 'ocr/imaging.env' "$HOME_DIR/compose.yml" 2>/dev/null || ((OPT_DRY)) || die "this install predates OCR model selection: run 'install' (or 'upgrade') from the new version first"
  CONF[DEVMS_OCR_MODELS]="$want"
  if [[ "$want" == best ]]; then
    if ! tessdata_ok && [[ -n "$OPT_OFFLINE" ]]; then ocr_offline_open; fi
    tessdata_fetch
    tessdata_support
  fi
  if ! ocr_switch "$want"; then
    CONF[DEVMS_OCR_MODELS]="$previous"
    warn "switching failed: going back to '$previous'"
    ocr_switch "$previous" || true
    die "the OCR models were not changed (devms logs imaging)"
  fi
  write_installed_conf
  info "a later 'install' reads your devms.conf again: set DEVMS_OCR_MODELS=$want there too"
  info "documents already processed keep their text; reprocess them to OCR them again"
}

# ocr-models best --offline BUNDLE: a folder is used as is, from a .tar only the manifest and the models are extracted.
ocr_offline_open() {
  offline_detect
  ((OFFLINE_ACTIVE)) || die "--offline: no offline bundle found (give its folder or .tar)"
  [[ -f "$OFFLINE_DIR" ]] || return 0
  local list prefix n
  list="$(tar -tf "$OFFLINE_DIR")"; prefix="$(offline_find_prefix <<<"$list")"; n="${prefix//[^\/]/}"
  grep -q "^${prefix}ocr/tessdata_best/" <<<"$list" || die "this bundle has no ocr/tessdata_best/ folder: rebuild it with a current save-images.mjs"
  OFFLINE_TMP="$(mktemp -d /var/tmp/devms-offline.XXXXXX)"
  tar -xf "$OFFLINE_DIR" -C "$OFFLINE_TMP" --strip-components="${#n}" "${prefix}MANIFEST.txt" "${prefix}ocr"
  OFFLINE_DIR="$OFFLINE_TMP"
}

write_config_files() { # write_config_files BASE MODE PLATFORM CLAMAV
  local base="$1" mode="$2" platform="$3" clam="$4"
  step "Rendering configuration"
  render_env "$base" "$(f_secrets)" "$platform" "$clam" | write_file "$(f_env)" 600
  # A directory mount (./caddy:/etc/caddy): write_file replaces the file, which a single-file bind mount would not see.
  render_caddyfile "$mode" "$base" "$platform" "${CONF[DEVMS_ADMIN_EMAIL]}" | write_file "$HOME_DIR/caddy/Caddyfile" 644
  ((OPT_DRY)) || rm -f "$HOME_DIR/Caddyfile"
  render_cors "$base" | write_file "$HOME_DIR/minio/cors.xml" 644
  if is_lan_mode && [[ "${CONF[DEVMS_LAN_DNS]}" == dnsmasq ]]; then
    render_dnsmasq_conf "${CONF[DEVMS_LAN_IP]}" "$base" | write_file "$HOME_DIR/dnsmasq/devms.conf" 644
  fi
  write_ocr_env
  write_installed_conf
  state_set DEVMS_BASE_DOMAIN "$base"
  state_set DEVMS_MODE "$mode"
  state_set DEVMS_OFFLINE "$OFFLINE_ACTIVE"
  [[ -n "$(state_get DEVMS_PLATFORM)" ]] || state_set DEVMS_PLATFORM "$platform"
  ok "wrote $(f_env), $HOME_DIR/caddy/Caddyfile, $HOME_DIR/minio/cors.xml"
}

registry_login() {
  [[ -n "${CONF[DEVMS_REGISTRY_TOKEN]}" ]] || return 0
  local host="${CONF[DEVMS_REGISTRY]%%/*}"
  info "logging in to $host"
  if ((OPT_DRY)); then info "[dry-run] docker login $host"; return 0; fi
  printf '%s' "${CONF[DEVMS_REGISTRY_TOKEN]}" | docker login "$host" -u devms --password-stdin >>"${LOG_FILE:-/dev/null}" 2>&1 || die "registry login failed for $host"
}

# loaded_app_version REGISTRY < docker-load-output: the tag of the last "Loaded image: REGISTRY/dms-api:TAG" line.
loaded_app_version() {
  local reg="$1" line v=""
  while IFS= read -r line; do
    [[ "$line" == "Loaded image: $reg/dms-api:"* ]] && v="${line#"Loaded image: $reg/dms-api:"}"
  done
  printf '%s' "${v%%[[:space:]]*}"
}

app_image_ref() { printf '%s/dms-%s:%s' "${CONF[DEVMS_REGISTRY]}" "$1" "${CONF[DEVMS_VERSION]}"; }

images_prepare() {
  step "Container images"
  if ((OFFLINE_ACTIVE)); then
    [[ -n "$OPT_IMAGES" ]] || OPT_IMAGES="$OFFLINE_DIR/images/devms-images.tar"
    local bv; bv="$(offline_manifest_get devms-version)"
    if [[ "${CONF[DEVMS_VERSION]}" == latest && -n "$bv" ]] && valid_version "$bv"; then
      info "DEVMS_VERSION=latest: installing the version the offline bundle carries, $bv"
      CONF[DEVMS_VERSION]="$bv"; VERSION_ADOPTED=1
    fi
  fi
  if [[ -n "$OPT_IMAGES" ]]; then
    [[ -r "$OPT_IMAGES" || $OPT_DRY == 1 ]] || die "cannot read image archive $OPT_IMAGES"
    info "loading images from $OPT_IMAGES (offline install)"
    run docker load -i "$OPT_IMAGES"
    local a v
    if ((!OPT_DRY)); then
      # DEVMS_VERSION left at "latest" with an archive built for a release: install the release the archive carries.
      if [[ "${CONF[DEVMS_VERSION]}" == latest ]] && ! docker image inspect "$(app_image_ref api)" >/dev/null 2>&1; then
        v="$(loaded_app_version "${CONF[DEVMS_REGISTRY]}" <"${LOG_FILE:-/dev/null}")"
        if [[ -n "$v" ]] && valid_version "$v"; then
          info "DEVMS_VERSION=latest is not in the archive: installing the version it carries, $v"
          CONF[DEVMS_VERSION]="$v"; VERSION_ADOPTED=1
        fi
      fi
      for a in "${APP_IMAGES[@]}"; do
        docker image inspect "$(app_image_ref "$a")" >/dev/null 2>&1 || die "the archive does not contain $(app_image_ref "$a") (build it with: node tools/devms/save-images.mjs --registry ${CONF[DEVMS_REGISTRY]} --version ${CONF[DEVMS_VERSION]})"
      done
      ok "application images present"
      if ((OFFLINE_ACTIVE)); then
        local img need=("$IMG_MINIO" "$IMG_KEYCLOAK" "$IMG_GOTENBERG" "$IMG_CADDY" "$IMG_POSTGRES")
        [[ "$CLAM_EFFECTIVE" == on ]] && need+=("$IMG_CLAMAV")
        is_lan_mode && [[ "${CONF[DEVMS_LAN_DNS]}" == dnsmasq ]] && need+=("$IMG_DNSMASQ")
        for img in "${need[@]}"; do
          docker image inspect "$img" >/dev/null 2>&1 || die "the offline bundle's image archive does not contain $img (rebuild the bundle with save-images.mjs --offline; nothing is downloaded in offline mode)"
        done
        ok "third-party images present"
      fi
    fi
    return 0
  fi
  ((!OFFLINE_ACTIVE)) || die "offline mode has no image archive (internal error)"
  registry_login
  info "pulling images (a few GB on first install)"
  run compose pull
}

stack_up() {
  step "Starting the stack"
  run compose up -d --remove-orphans
}

wait_service() { # wait_service SERVICE TIMEOUT_SECONDS
  local svc="$1" timeout="$2" t=0 cid st
  ((OPT_DRY)) && { info "[dry-run] wait for $svc to be healthy"; return 0; }
  while ((t < timeout)); do
    cid="$(compose ps -q "$svc" 2>/dev/null | head -n1)"
    if [[ -n "$cid" ]]; then
      st="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$cid" 2>/dev/null || echo unknown)"
      [[ "$st" == healthy || "$st" == running ]] && { ok "$svc is $st"; return 0; }
      [[ "$st" == exited || "$st" == dead ]] && { compose logs --tail 40 "$svc" >&2 || true; die "$svc stopped unexpectedly (see 'devms logs $svc')"; }
    fi
    sleep 3; t=$((t + 3))
  done
  compose logs --tail 40 "$svc" >&2 || true
  die "$svc is not healthy after ${timeout}s (see 'devms logs $svc')"
}

migrate_db() {
  step "Database migrations"
  run compose up -d postgres
  wait_service postgres 300
  run compose run --rm --no-deps migrate
}

BOOT_OUT=""
bootstrap_company() {
  step "Creating the company ${CONF[DEVMS_COMPANY]} (${CONF[DEVMS_COMPANY_SLUG]})"
  if ((OPT_DRY)); then info "[dry-run] node dist/cli/devms-bootstrap.js --slug ${CONF[DEVMS_COMPANY_SLUG]} --name '${CONF[DEVMS_COMPANY]}' --admin-email ${CONF[DEVMS_ADMIN_EMAIL]} --lang ${CONF[DEVMS_LANG]}"; return 0; fi
  local op
  op="$(secrets_get "$(f_secrets)" PLATFORM_OPERATOR_PASSWORD)"
  # Idempotent, so retried: right after its first start Keycloak can report healthy and still answer 503 for a while.
  local try
  for try in 1 2 3 4 5 6; do
    if BOOT_OUT="$(compose run --rm --no-deps -T -e "DEVMS_OPERATOR_PASSWORD=$op" api node dist/cli/devms-bootstrap.js \
      --slug "${CONF[DEVMS_COMPANY_SLUG]}" --name "${CONF[DEVMS_COMPANY]}" --admin-email "${CONF[DEVMS_ADMIN_EMAIL]}" --lang "${CONF[DEVMS_LANG]}" 2>>"${LOG_FILE:-/dev/null}")"; then
      break
    fi
    ((try < 6)) || die "company bootstrap failed (see $LOG_FILE and 'devms logs keycloak')"
    info "bootstrap attempt $try failed, retrying in 10 s"
    sleep 10
  done
  grep -q '^DEVMS_TENANT=' <<<"$BOOT_OUT" || die "unexpected bootstrap output"
  ok "company ready"
}

health_check() {
  step "Health check"
  wait_service caddy 300
  local base host t=0 code
  base="${INSTALL_BASE:-$(state_get DEVMS_BASE_DOMAIN)}"
  host="${CONF[DEVMS_COMPANY_SLUG]}.$base"
  ((OPT_DRY)) && { info "[dry-run] GET https://$host$(port_suffix)/health/ready"; return 0; }
  while ((t < 120)); do
    code="$(curl -ks -o /dev/null -w '%{http_code}' --max-time 10 --resolve "$host:${CONF[DEVMS_HTTPS_PORT]}:127.0.0.1" "https://$host$(port_suffix)/health/ready" || true)"
    [[ "$code" == 200 ]] && { ok "https://$host$(port_suffix)/health/ready -> 200"; break; }
    sleep 3; t=$((t + 3))
  done
  [[ "$code" == 200 ]] || warn "the company URL did not answer 200 yet (last status ${code:-none}); the stack may still be requesting its certificate: check 'devms status' and 'devms logs caddy'"
  code="$(curl -ks -o /dev/null -w '%{http_code}' --max-time 10 --resolve "auth.$base:${CONF[DEVMS_HTTPS_PORT]}:127.0.0.1" "https://auth.$base$(port_suffix)/realms/t-${CONF[DEVMS_COMPANY_SLUG]}/.well-known/openid-configuration" || true)"
  if [[ "$code" == 200 ]]; then ok "Keycloak realm answers on auth.$base"; else warn "Keycloak realm check returned ${code:-none}"; fi
}

systemd_install() {
  step "systemd units (start at boot, nightly backup)"
  if ((!OPT_DRY)) && ! command -v systemctl >/dev/null 2>&1; then warn "systemd not available: the stack will not start at boot (docker's restart policy still restarts containers)"; return 0; fi
  write_file /etc/systemd/system/devms.service 644 <<EOF
[Unit]
Description=devMS document management stack
Requires=docker.service
After=docker.service network-online.target
Wants=network-online.target

[Service]
Type=oneshot
RemainAfterExit=yes
WorkingDirectory=$HOME_DIR
ExecStart=/usr/bin/docker compose --project-name devms --env-file $HOME_DIR/.env -f $HOME_DIR/compose.yml up -d --remove-orphans
ExecStop=/usr/bin/docker compose --project-name devms --env-file $HOME_DIR/.env -f $HOME_DIR/compose.yml stop
TimeoutStartSec=600
TimeoutStopSec=300

[Install]
WantedBy=multi-user.target
EOF
  write_file /etc/systemd/system/devms-backup.service 644 <<EOF
[Unit]
Description=devMS backup
After=devms.service

[Service]
Type=oneshot
ExecStart=$HOME_DIR/src/devms.sh backup --yes
EOF
  write_file /etc/systemd/system/devms-backup.timer 644 <<'EOF'
[Unit]
Description=devMS nightly backup

[Timer]
OnCalendar=*-*-* 02:30:00
RandomizedDelaySec=15min
Persistent=true

[Install]
WantedBy=timers.target
EOF
  run systemctl daemon-reload
  run systemctl enable devms.service
  if [[ "${CONF[DEVMS_BACKUP]}" == on ]]; then run systemctl enable --now devms-backup.timer; else run systemctl disable --now devms-backup.timer || true; fi
}

# render_access_info BASE MODE PLATFORM [WSL_DISTRO]: how to reach and run this install. Never contains a password:
# the text is written to a world-readable ACCESS.txt (and copied to the Windows desktop).
render_access_info() {
  local base="$1" mode="$2" platform="$3" distro="${4:-}" slug="${CONF[DEVMS_COMPANY_SLUG]}" sfx cmd ip
  sfx="$(port_suffix)"
  cmd="sudo devms"; [[ -z "$distro" ]] || cmd=".\\devms.ps1"
  printf 'devMS access: %s\n\n' "${CONF[DEVMS_COMPANY]:-$slug}"
  printf 'Addresses\n'
  printf '  Application    : https://%s.%s%s\n' "$slug" "$base" "$sfx"
  printf '  Sign-in        : https://auth.%s%s\n' "$base" "$sfx"
  printf '  Admin console  : https://auth.%s%s/admin/  (Keycloak, user "admin", password KEYCLOAK_ADMIN_PASSWORD in %s)\n' "$base" "$sfx" "$(f_secrets)"
  if [[ "$platform" == on ]]; then printf '  Platform       : https://platform.%s%s (operator console)\n' "$base" "$sfx"; else printf '  Platform       : off (%s platform on)\n' "$cmd"; fi
  printf '  File storage   : https://s3.%s%s (used by the browser for uploads and downloads)\n' "$base" "$sfx"
  printf '  OCR models     : %s (change: %s ocr-models fast|best)\n' "${CONF[DEVMS_OCR_MODELS]:-fast}" "$cmd"
  printf '\nAdministrator\n'
  printf '  Email          : %s\n' "${CONF[DEVMS_ADMIN_EMAIL]}"
  printf '  Password       : the one-time password was shown once at the end of the install and is stored nowhere.\n'
  printf '                   Lost or forgotten: %s user reset-admin\n' "$cmd"
  printf '\nAdding users\n'
  printf '  Invite them in the application (Administration, Users).\n'
  if [[ -z "${CONF[DEVMS_SMTP_URL]:-}" ]]; then
    printf '  E-mail is OFF: no "set your password" message is sent. After inviting, run:\n'
    printf '    %s user set-password <email>\n' "$cmd"
    printf '  and give the printed temporary password to the person.\n'
  else
    printf '  They receive an e-mail with a link to choose their password.\n'
    printf '  If it does not arrive: %s user set-password <email>\n' "$cmd"
  fi
  if [[ "$mode" == lan || "$mode" == test ]]; then
    printf '\nEach computer that uses devMS (%s mode)\n' "$mode"
    if [[ "$mode" == lan ]]; then
      ip="${CONF[DEVMS_LAN_IP]:-<server address>}"
      if [[ "${CONF[DEVMS_LAN_DNS]:-hosts}" == hosts ]]; then
        printf '  1. Names: add this line to the hosts file:\n     %s' "$(render_hosts_lines "$ip" "$base" "$slug")"; printf '\n'
      else
        printf '  1. Names: set the DNS server of the computer (or of the router) to %s\n' "$ip"
      fi
      if [[ -n "$distro" ]]; then
        printf '  2. Certificate: copy %%ProgramData%%\\devms\\%s-client to the computer and run trust-ca-windows.ps1 as administrator\n' "$distro"
        printf '     (Linux, macOS: trust-ca-linux.sh).\n'
      else
        printf '  2. Certificate: copy %s/client to the computer and run trust-ca-windows.ps1 as administrator\n' "$HOME_DIR"
        printf '     (Linux, macOS: trust-ca-linux.sh).\n'
      fi
    else
      if [[ -n "$distro" ]]; then
        printf '  Trust the certificate authority %%ProgramData%%\\devms\\%s-ca.crt (administrator): certutil -addstore -f Root <file>\n' "$distro"
      else
        printf '  Trust the certificate authority %s/certs/ca.crt\n' "$HOME_DIR"
      fi
    fi
  fi
  printf '\nCommands%s\n' "$([[ -z "$distro" ]] || printf ' (PowerShell, as administrator, in the devMS folder)')"
  printf '  %s status        %s logs [service]\n' "$cmd" "$cmd"
  printf '  %s backup        %s info\n' "$cmd" "$cmd"
  printf '  %s user list\n' "$cmd"
}

# write_access_info BASE MODE PLATFORM: prints the summary and keeps a copy in ACCESS.txt (when the folder is writable).
write_access_info() {
  local distro text
  distro="${DEVMS_WSL_DISTRO:-$(state_get DEVMS_WSL_DISTRO)}"
  text="$(render_access_info "$1" "$2" "$3" "$distro")"
  printf '%s\n' "$text"
  if ((!OPT_DRY)) && [[ -w "$HOME_DIR" ]]; then
    printf '%s\n' "$text" | write_file "$HOME_DIR/ACCESS.txt" 644
    printf '\n    (saved to %s)\n' "$HOME_DIR/ACCESS.txt"
  fi
}

print_summary() {
  local base mode platform
  base="${INSTALL_BASE:-$(state_get DEVMS_BASE_DOMAIN)}"; mode="${INSTALL_MODE:-$(state_get DEVMS_MODE)}"
  platform="$(state_get DEVMS_PLATFORM)"
  printf '\n%s============================================================%s\n' "$C_GRN" "$C_OFF"
  printf ' %sdevMS is installed%s  (version %s, %s mode)\n' "$C_BLD" "$C_OFF" "${CONF[DEVMS_VERSION]}" "${mode:-?}"
  printf '%s============================================================%s\n' "$C_GRN" "$C_OFF"
  write_access_info "$base" "${mode:-domain}" "${platform:-off}"
  printf '  Log            : %s\n' "${LOG_FILE:-n/a}"
  if [[ "$mode" == test ]]; then print_trust_instructions; fi
  if [[ "$mode" == lan ]]; then print_lan_instructions; fi
  if grep -q '^DEVMS_ADMIN_PASSWORD=' <<<"$BOOT_OUT"; then
    local pw user
    pw="$(sed -n 's/^DEVMS_ADMIN_PASSWORD=//p' <<<"$BOOT_OUT")"; user="$(sed -n 's/^DEVMS_ADMIN_USER=//p' <<<"$BOOT_OUT")"
    printf '\n  %sFirst sign-in%s\n    user     : %s\n    password : %s%s%s   <- shown once, not stored anywhere\n    You will be asked to choose a new password right away.\n' "$C_BLD" "$C_OFF" "$user" "$C_YEL" "$pw" "$C_OFF"
  elif [[ -n "$BOOT_OUT" ]]; then
    printf '\n  The admin %s already exists: its password is unchanged (lost: devms user reset-admin).\n' "${CONF[DEVMS_ADMIN_EMAIL]}"
  fi
  printf '\n'
}

# ----------------------------------------------------------------------------------------------------------------------
# users (Keycloak realm of the company, through kcadm.sh inside the keycloak container)
# ----------------------------------------------------------------------------------------------------------------------
# 16 characters without look-alikes (0 O 1 l I), at least one upper case letter, one lower case letter and one digit.
gen_password() {
  local a='ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789' p n
  while :; do
    p=''
    for n in $(od -An -N48 -tu1 /dev/urandom); do
      ((n < 224 && ${#p} < 16)) && p+="${a:n%${#a}:1}" # 224 = 4 * 56: no modulo bias
    done
    [[ ${#p} == 16 && "$p" =~ [A-Z] && "$p" =~ [a-z] && "$p" =~ [0-9] ]] && break
  done
  printf '%s' "$p"
}

json_escape() { local s="${1//\\/\\\\}"; printf '%s' "${s//\"/\\\"}"; }

# kc_users_tsv: kcadm's JSON array of users on stdin -> one "id<TAB>email<TAB>enabled<TAB>ACTION,ACTION" line each.
# No jq/python on a minimal server: a small scanner that only knows strings, braces and brackets.
kc_users_tsv() {
  awk '
    { all = all $0 " " }
    END {
      n = length(all); depth = 0; arr = 0; key = ""; want = 0
      for (i = 1; i <= n; i++) {
        c = substr(all, i, 1)
        if (c == "\"") {
          s = ""
          for (i++; i <= n; i++) {
            c = substr(all, i, 1)
            if (c == "\\") { i++; s = s substr(all, i, 1); continue }
            if (c == "\"") break
            s = s c
          }
          if (depth != 1) continue
          if (arr) { if (key == "requiredActions") acts = acts (acts == "" ? "" : ",") s; continue }
          if (want) { v[key] = s; want = 0 } else key = s
          continue
        }
        if (c == "{") { depth++; want = 0; if (depth == 1) { split("", v); acts = "" } }
        else if (c == "}") {
          if (depth == 1) printf "%s\t%s\t%s\t%s\n", v["id"], (v["email"] != "" ? v["email"] : v["username"]), v["enabled"], acts
          depth--
        }
        else if (c == "[") { if (depth == 1) { arr = 1; want = 0 } }
        else if (c == "]") arr = 0
        else if (c == ":" && depth == 1 && !arr) want = 1
        else if (want && depth == 1 && !arr && c ~ /[a-z0-9]/) {
          s = c
          while (substr(all, i + 1, 1) ~ /[a-z0-9.]/) s = s substr(all, ++i, 1)
          v[key] = s; want = 0
        }
      }
    }'
}

# The first lines of every script sent to the keycloak container: log in as the master admin with the password the
# container already has in its environment (it never appears on a command line), in a throwaway kcadm config file.
kc_prelude() {
  cat <<'EOF'
set -e
CFG="/tmp/devms-kcadm-$$.config"
trap 'rm -f "$CFG"' EXIT
export KC_OPTS="-Xmx128m"
kc() { /opt/keycloak/bin/kcadm.sh "$@" --config "$CFG"; }
login() { kc config credentials --server http://localhost:8080 --realm master --user admin >/dev/null; }
KC_CLI_PASSWORD="$KC_BOOTSTRAP_ADMIN_PASSWORD" login </dev/null || printf '%s\n' "$KC_BOOTSTRAP_ADMIN_PASSWORD" | login
EOF
}

# kc_run: the script on stdin runs in the keycloak container after the login; kcadm's messages go to the user log.
kc_run() { { kc_prelude; cat; } | compose exec -T keycloak bash -s 2>>"${USER_LOG:-/dev/null}"; }

kc_realm() { printf 't-%s' "${CONF[DEVMS_COMPANY_SLUG]}"; }

USER_LOG=""
user_log() { # user_log TEXT: audit line (never a password)
  [[ -n "$USER_LOG" ]] || return 0
  printf '%s %s (by %s)\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" "${SUDO_USER:-$(id -un)}" >>"$USER_LOG"
}

# kc_find_user EMAIL: the TSV line of that user; fails (with a message) when there is none.
kc_find_user() {
  local email="$1" json line
  json="$(kc_run <<<"kc get users -r '$(kc_realm)' -q 'email=$email' -q exact=true --fields id,username,email,enabled,requiredActions </dev/null")" ||
    die "cannot read the users from Keycloak: is devMS running (devms status)? Details: $USER_LOG"
  line="$(kc_users_tsv <<<"$json" | awk -F'\t' -v e="${email,,}" 'tolower($2) == e { print; exit }')"
  [[ -n "$line" ]] || die "no user $email in this company. Invite them in the application first (Administration, Users); 'devms user list' shows who exists."
  printf '%s\n' "$line"
}

user_list() {
  local json rows ids="" id email enabled actions creds="" has
  json="$(kc_run <<<"kc get users -r '$(kc_realm)' -q max=1000 --fields id,username,email,enabled,requiredActions </dev/null")" ||
    die "cannot read the users from Keycloak: is devMS running (devms status)? Details: $USER_LOG"
  rows="$(kc_users_tsv <<<"$json")"
  [[ -n "$rows" ]] || { info "no user in this company"; return 0; }
  while IFS=$'\t' read -r id _; do [[ "$id" =~ ^[A-Za-z0-9-]+$ ]] && ids+=" $id"; done <<<"$rows"
  creds="$(kc_run <<<"for id in$ids; do echo \"@@\$id\"; kc get \"users/\$id/credentials\" -r '$(kc_realm)' --fields type </dev/null; echo; done")" ||
    die "cannot read the users' credentials from Keycloak. Details: $USER_LOG"
  printf '%-40s %-8s %-9s %s\n' EMAIL ENABLED PASSWORD 'REQUIRED AT NEXT SIGN-IN'
  while IFS=$'\t' read -r id email enabled actions; do
    has=no
    awk -v id="@@$id" '/^@@/ { on = ($0 == id); next } on' <<<"$creds" | grep -Eq '"type"[[:space:]]*:[[:space:]]*"password"' && has=yes
    # "read" merges empty fields between tabs: enabled is always true/false, so only the last column can be empty.
    printf '%-40s %-8s %-9s %s\n' "$email" "$([[ "$enabled" == true ]] && echo yes || echo no)" "$has" "${actions:--}"
  done <<<"$rows"
}

# user_set_password EMAIL TEMPORARY(1|0)
user_set_password() {
  local email="$1" temporary="$2" line id enabled actions pw given=0 body a rest=""
  if ((OPT_PASSWORD_STDIN)); then
    IFS= read -r pw || true
    pw="${pw%$'\r'}"
    ((${#pw} >= 8)) || die "--password-stdin: the password must have at least 8 characters"
    [[ "$pw" != *[[:cntrl:]]* ]] || die "--password-stdin: the password must not contain control characters"
    given=1
  else
    pw="$(gen_password)"
  fi
  if ((OPT_DRY)); then info "[dry-run] set a $( ((temporary)) && echo temporary || echo permanent) password for $email in realm $(kc_realm)"; return 0; fi
  line="$(kc_find_user "$email")" || { DIED=1; exit 1; } # already explained
  IFS=$'\t' read -r id _ enabled actions <<<"$line"
  [[ "$id" =~ ^[A-Za-z0-9-]+$ ]] || die "unexpected user id from Keycloak"
  body="{\"type\":\"password\",\"value\":\"$(json_escape "$pw")\",\"temporary\":$( ((temporary)) && echo true || echo false)}"
  kc_run >/dev/null <<EOF || die "Keycloak refused the new password. Details: $USER_LOG"
kc update "users/$id/reset-password" -r '$(kc_realm)' -n -f - <<'DEVMS_BODY'
$body
DEVMS_BODY
EOF
  # A permanent password: also drop a pending "change your password" (invited users have one), keep the other actions.
  if ((!temporary)) && [[ ",$actions," == *,UPDATE_PASSWORD,* ]]; then
    for a in ${actions//,/ }; do [[ "$a" == UPDATE_PASSWORD || ! "$a" =~ ^[A-Za-z0-9_-]+$ ]] || rest+="${rest:+,}\"$a\""; done
    kc_run >/dev/null <<<"kc update 'users/$id' -r '$(kc_realm)' -s 'requiredActions=[$rest]' </dev/null" ||
      die "the password was set but Keycloak still asks for a change: see $USER_LOG"
  fi
  user_log "set-password $email $( ((temporary)) && echo temporary || echo permanent)"
  ok "password set for $email"
  printf '\n  user     : %s\n' "$email"
  if ((given)); then printf '  password : (the one you gave)\n'; else printf '  password : %s%s%s   <- shown once, not stored anywhere\n' "$C_YEL" "$pw" "$C_OFF"; fi
  if ((temporary)); then printf '  They must choose a new password at the first sign-in.\n'; fi
  printf '  Sign in  : %s\n\n' "$(url_of "${CONF[DEVMS_COMPANY_SLUG]}" "$(state_get DEVMS_BASE_DOMAIN)")"
  [[ "$enabled" == true ]] || warn "this user is disabled: enable it in the application before they can sign in"
}

cmd_user() {
  local sub="${1:-}" email="${2:-}" temporary=1
  local usage="usage: devms user list | user set-password <email> [--temporary|--permanent] [--password-stdin] | user reset-admin"
  case "$sub" in
    list | reset-admin) [[ $# == 1 ]] || die "$usage" ;;
    set-password)
      [[ $# == 2 ]] || die "$usage"
      valid_email "$email" || die "'$email' is not an e-mail address" ;;
    *) die "$usage" ;;
  esac
  [[ "$OPT_TEMPORARY" != 0 ]] || temporary=0
  [[ "$sub" != reset-admin || "$temporary" == 1 ]] || die "reset-admin always gives a one-time password (no --permanent)"
  load_installed_conf; need_root
  if ((!OPT_DRY)); then
    mkdir -p "$HOME_DIR/logs"; USER_LOG="$HOME_DIR/logs/user.log"
    : >>"$USER_LOG"; chmod 600 "$USER_LOG"
  fi
  case "$sub" in
    list) if ((OPT_DRY)); then info "[dry-run] list the users of realm $(kc_realm)"; else user_list; fi ;;
    set-password) user_set_password "$email" "$temporary" ;;
    reset-admin) user_set_password "${CONF[DEVMS_ADMIN_EMAIL]}" 1 ;;
  esac
}

# ----------------------------------------------------------------------------------------------------------------------
# documents: permanent deletion (devms-purge CLI of the API image; same rules as the web Trash page)
# ----------------------------------------------------------------------------------------------------------------------
cmd_document() {
  local sub="${1:-}" id="${2:-}" a=()
  local usage="usage: devms document purge <document-id> [--confirm-name NAME] [--gc-now] | document empty-trash [--older-than-days N] [--gc-now]"
  case "$sub" in
    purge)
      [[ $# == 2 ]] || die "$usage"
      [[ "$id" =~ ^[0-9a-fA-F-]{36}$ ]] || die "'$id' is not a document id (the id is in the document's address: .../documents/<id>)" ;;
    empty-trash)
      [[ $# == 1 ]] || die "$usage"
      [[ -z "$OPT_OLDER_DAYS" || "$OPT_OLDER_DAYS" =~ ^[0-9]{1,5}$ ]] || die "--older-than-days needs a whole number of days" ;;
    *) die "$usage" ;;
  esac
  load_installed_conf; need_root
  a=(--tenant "${CONF[DEVMS_COMPANY_SLUG]}")
  if [[ "$sub" == purge ]]; then
    a+=(--document "$id")
    if [[ -z "$OPT_CONFIRM_NAME" ]] && ((!OPT_YES && !OPT_DRY)); then
      read -r -p "    Type the document's exact name to confirm: " OPT_CONFIRM_NAME || OPT_CONFIRM_NAME=""
      [[ -n "$OPT_CONFIRM_NAME" ]] || die "cancelled: nothing was deleted"
    fi
    [[ -z "$OPT_CONFIRM_NAME" ]] || a+=(--confirm-name "$OPT_CONFIRM_NAME")
    confirm "Delete document $id permanently? This cannot be undone." || die "cancelled: nothing was deleted"
  else
    a+=(--empty-trash)
    [[ -z "$OPT_OLDER_DAYS" ]] || a+=(--older-than-days "$OPT_OLDER_DAYS")
    confirm "Delete EVERY document in the trash${OPT_OLDER_DAYS:+ trashed more than $OPT_OLDER_DAYS days ago} permanently (records and documents on legal hold are kept)? This cannot be undone." ||
      die "cancelled: nothing was deleted"
  fi
  ((!OPT_GC_NOW)) || a+=(--gc-now)
  if ((OPT_DRY)); then info "[dry-run] node dist/cli/devms-purge.js ${a[*]}"; return 0; fi
  mkdir -p "$HOME_DIR/logs"
  printf '%s document %s %s%s (by %s)\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$sub" "${id:-trash}" "${OPT_OLDER_DAYS:+ older-than-days=$OPT_OLDER_DAYS}" "${SUDO_USER:-$(id -un)}" >>"$HOME_DIR/logs/document.log"
  compose run --rm --no-deps -T api node dist/cli/devms-purge.js "${a[@]}" || die "the deletion was refused or failed (see the message above)"
  ((OPT_GC_NOW)) || info "the files leave storage at the next regular clean-up, once they are 24 h old; add --gc-now to free the disk at once"
  info "backups made before today still contain the document(s)"
}

# ----------------------------------------------------------------------------------------------------------------------
# commands
# ----------------------------------------------------------------------------------------------------------------------
load_installed_conf() {
  [[ -r "$(f_conf)" ]] || die "devMS is not installed here ($(f_conf) missing). Run: sudo ./devms.sh install"
  conf_load "$(f_conf)" || die "installed configuration is invalid: ${CONF_ERRORS[*]}"
}

start_log() {
  [[ -n "$LOG_FILE" ]] && return 0
  ((OPT_DRY)) && return 0
  mkdir -p "$HOME_DIR/logs"
  LOG_FILE="$HOME_DIR/logs/$1-$(date +%Y%m%d-%H%M%S).log"
  : >"$LOG_FILE"
  chmod 600 "$LOG_FILE"
}

cmd_install() {
  local conf="${OPT_CONF:-}"
  if [[ -z "$conf" ]]; then
    for c in ./devms.conf "$SRC_DIR/devms.conf" "$(f_conf)"; do [[ -r "$c" ]] && { conf="$c"; break; }; done
  fi
  [[ -n "$conf" ]] || die "no devms.conf found. Copy devms.conf.example to devms.conf, fill the 4 required keys and re-run (or pass --config FILE)."
  need_root
  step "devMS $DEVMS_SCRIPT_VERSION: reading $conf"
  conf_load "$conf" || true
  offline_detect
  conf_validate || true
  if ((${#CONF_ERRORS[@]})); then
    local e; for e in "${CONF_ERRORS[@]}"; do err "$e"; done
    exit 2
  fi
  ok "configuration is valid"
  local w; for w in "${CONF_WARNINGS[@]}"; do warn "$w"; done
  start_log install
  ((OPT_DRY)) && info "dry run: nothing will be changed"

  local ram clam mode base platform ip
  ram="$(mem_gb_exact 2>/dev/null || echo 0)"
  clam="$(clamav_enabled "${CONF[DEVMS_CLAMAV]}" "$ram")"
  CLAM_EFFECTIVE="$clam"
  CONF[DEVMS_NETWORK]="$(effective_network)"   # written to the installed devms.conf: later commands keep the mode
  if is_lan_mode; then
    mode='lan'; base="${CONF[DEVMS_DOMAIN]}"
    ip="$(lan_ip_resolve)"; CONF[DEVMS_LAN_IP]="$ip"
    info "LAN mode: hostnames use $base on $ip (own CA; name resolution by ${CONF[DEVMS_LAN_DNS]})"
  elif is_test_mode; then
    mode='test'
    ip="${CONF[DEVMS_TEST_IP]:-$(test_ip_default)}"
    [[ -n "$ip" ]] || die "cannot detect this server's IP for test mode: set DEVMS_TEST_IP"
    base="$(base_domain "$ip")"
    info "test mode: hostnames use $base (resolved by nip.io, no DNS setup needed)"
  else
    mode='domain'; base="${CONF[DEVMS_DOMAIN]}"
  fi
  INSTALL_BASE="$base"; INSTALL_MODE="$mode" # health_check/print_summary read these (state.env is not written on --dry-run)
  platform="$(state_get DEVMS_PLATFORM)"; platform="${platform:-off}"
  if ((OFFLINE_ACTIVE)); then
    offline_prepare "$(docker_usable && echo 0 || echo 1)" "$(missing_tools)" "$([[ "$clam" == on ]] && echo 1 || echo 0)"
    clamav_offline_decide "$clam"; clam="$CLAM_EFFECTIVE"
    info "offline mode: no network access will be used"
  fi
  info "ClamAV: $clam, platform console: $platform, Arabic OCR: ${CONF[DEVMS_OCR_ARABIC]}, OCR models: ${CONF[DEVMS_OCR_MODELS]}"

  preflight
  docker_ensure
  ensure_tools
  sync_sources
  clamav_install_snapshot
  step "Secrets"
  # Set by devms.ps1: the access summary then shows the Windows commands.
  [[ -z "${DEVMS_WSL_DISTRO:-}" ]] || ((OPT_DRY)) || state_set DEVMS_WSL_DISTRO "$DEVMS_WSL_DISTRO"
  secrets_ensure "$(f_secrets)"
  if ((SECRETS_ADDED > 0)); then ok "generated $SECRETS_ADDED secret(s) in $(f_secrets)"; else ok "existing secrets kept"; fi
  [[ "$mode" == test || "$mode" == lan ]] && ca_ensure "$base"
  write_config_files "$base" "$mode" "$platform" "$clam"
  [[ "$mode" == lan ]] && lan_client_files "$base" "${CONF[DEVMS_COMPANY_SLUG]}"
  images_prepare
  ((VERSION_ADOPTED)) && write_config_files "$base" "$mode" "$platform" "$clam"
  ocr_models_apply
  stack_up
  wait_service keycloak 600
  migrate_db
  wait_service api 300
  bootstrap_company
  health_check
  systemd_install
  print_summary
  ((OPT_DRY)) && info "dry run finished: nothing was changed"
  return 0
}

cmd_status() {
  load_installed_conf
  compose ps
  local base; base="$(state_get DEVMS_BASE_DOMAIN)"
  printf '\nCompany: %s\n' "$(url_of "${CONF[DEVMS_COMPANY_SLUG]}" "$base")"
  printf 'Version: %s   Platform console: %s   OCR models: %s\n' "${CONF[DEVMS_VERSION]}" "$(state_get DEVMS_PLATFORM)" "${CONF[DEVMS_OCR_MODELS]}"
}
cmd_info() {
  load_installed_conf
  local base mode platform
  base="$(state_get DEVMS_BASE_DOMAIN)"; mode="$(state_get DEVMS_MODE)"; platform="$(state_get DEVMS_PLATFORM)"
  write_access_info "$base" "${mode:-domain}" "${platform:-off}"
}

cmd_logs() { load_installed_conf; compose logs -f --tail 200 "$@"; }
cmd_start() { load_installed_conf; need_root; compose up -d --remove-orphans; }
cmd_stop() { load_installed_conf; need_root; compose stop; }

cmd_platform() {
  local want="${1:-}"
  [[ "$want" == on || "$want" == off ]] || die "usage: devms platform on|off"
  load_installed_conf; need_root
  local base mode clam
  base="$(state_get DEVMS_BASE_DOMAIN)"; mode="$(state_get DEVMS_MODE)"
  clam="$(clamav_enabled "${CONF[DEVMS_CLAMAV]}" "$(mem_gb_exact)")"
  state_set DEVMS_PLATFORM "$want"
  render_env "$base" "$(f_secrets)" "$want" "$clam" | write_file "$(f_env)" 600
  render_caddyfile "$mode" "$base" "$want" "${CONF[DEVMS_ADMIN_EMAIL]}" | write_file "$HOME_DIR/caddy/Caddyfile" 644
  if [[ "$want" == on ]]; then
    run docker compose --project-name devms --env-file "$(f_env)" -f "$HOME_DIR/compose.yml" --profile platform up -d console
  else
    run docker compose --project-name devms --env-file "$(f_env)" -f "$HOME_DIR/compose.yml" --profile platform rm -sf console
  fi
  run docker compose --project-name devms --env-file "$(f_env)" -f "$HOME_DIR/compose.yml" exec -T caddy caddy reload --config /etc/caddy/Caddyfile
  ok "platform console $want"
  if [[ "$want" == on ]]; then
    printf '    URL      : %s\n    operator : operator   password: see PLATFORM_OPERATOR_PASSWORD in %s\n' "$(url_of platform "$base")" "$(f_secrets)"
  fi
}

backup_prune() { # backup_prune DIR KEEP: newest KEEP archives stay
  local dir="$1" keep="$2" f n=0
  while IFS= read -r f; do
    n=$((n + 1))
    if ((n > keep)); then info "pruning $f"; run rm -f "$f"; fi
  done < <(find "$dir" -maxdepth 1 -name 'devms-*.tar.gz' -printf '%T@ %p\n' | sort -rn | cut -d' ' -f2-)
}

cmd_backup() {
  load_installed_conf; need_root; start_log backup
  local ts stage out dir="${CONF[DEVMS_DATA_DIR]}/backups" b
  ts="$(date +%Y%m%d-%H%M%S)"; out="$dir/devms-$ts.tar.gz"
  step "Backup -> $out"
  if ((OPT_DRY)); then info "[dry-run] pg_dump dms + keycloak, mirror MinIO buckets, add config and secrets, keep 7"; return 0; fi
  [[ -n "$(compose ps -q postgres)" ]] || die "the stack is not running (devms start)"
  mkdir -p "$dir"; stage="$(mktemp -d "$dir/.stage.XXXXXX")"
  mkdir -p "$stage/minio"
  info "PostgreSQL: dms and keycloak"
  compose exec -T postgres pg_dump -U postgres -Fc dms >"$stage/dms.dump"
  compose exec -T postgres pg_dump -U postgres -Fc keycloak >"$stage/keycloak.dump"
  info "MinIO: mirroring buckets"
  for b in dms-staging dms-primary dms-derived dms-quarantine dms-audit-archive; do
    compose run --rm --no-deps -T -v "$stage/minio:/out" --entrypoint sh minio-bootstrap -c \
      "mcli --quiet alias set dms http://minio:9000 \"\$MINIO_ROOT_USER\" \"\$MINIO_ROOT_PASSWORD\" >/dev/null && mkdir -p /out/$b && mcli --quiet mirror --overwrite dms/$b /out/$b >/dev/null" >>"${LOG_FILE:-/dev/null}" 2>&1 ||
      warn "bucket $b could not be mirrored"
  done
  mkdir -p "$stage/config"
  cp -a "$(f_conf)" "$(f_secrets)" "$(f_state)" "$stage/config/"
  [[ -d "$HOME_DIR/certs" ]] && cp -a "$HOME_DIR/certs" "$stage/config/certs"
  printf 'devms-backup 1\nversion=%s\ncreated=%s\n' "${CONF[DEVMS_VERSION]}" "$ts" >"$stage/MANIFEST"
  (umask 077; tar -C "$stage" -czf "$out" .)
  rm -rf "$stage"
  ok "backup written: $out ($(du -h "$out" | awk '{print $1}')). It contains secrets: keep it private."
  backup_prune "$dir" 7
}

cmd_restore() {
  local file="${1:-}"
  [[ -f "$file" ]] || die "usage: devms restore <backup.tar.gz>"
  load_installed_conf; need_root; start_log restore
  step "Restore from $file"
  warn "this REPLACES the current database, Keycloak data and stored documents with the backup"
  confirm "Continue?" || die "aborted"
  ((OPT_DRY)) && { info "[dry-run] stop app, pg_restore dms + keycloak, mirror MinIO back, adopt data-bound secrets, start"; return 0; }
  local tmp; tmp="$(mktemp -d)"
  tar -C "$tmp" -xzf "$file"
  [[ -f "$tmp/MANIFEST" && -f "$tmp/dms.dump" && -f "$tmp/keycloak.dump" ]] || die "not a devMS backup"
  secrets_adopt "$tmp/config/secrets.env" "$(f_secrets)" "${DATA_SECRET_KEYS[@]}"
  local base mode platform clam
  base="$(state_get DEVMS_BASE_DOMAIN)"; mode="$(state_get DEVMS_MODE)"; platform="$(state_get DEVMS_PLATFORM)"
  clam="$(clamav_enabled "${CONF[DEVMS_CLAMAV]}" "$(mem_gb_exact)")"
  render_env "$base" "$(f_secrets)" "${platform:-off}" "$clam" | write_file "$(f_env)" 600
  run compose stop caddy web console api worker keycloak
  run compose up -d postgres minio
  wait_service postgres 300; wait_service minio 300
  info "restoring PostgreSQL"
  compose exec -T postgres psql -U postgres -d postgres -qc "DROP DATABASE IF EXISTS keycloak WITH (FORCE)" >>"$LOG_FILE" 2>&1
  compose exec -T postgres psql -U postgres -d postgres -qc "CREATE DATABASE keycloak OWNER keycloak" >>"$LOG_FILE" 2>&1
  compose exec -T postgres pg_restore -U postgres -d keycloak --no-owner --role=keycloak <"$tmp/keycloak.dump" >>"$LOG_FILE" 2>&1 || warn "keycloak restore reported warnings (see log)"
  # A fresh database rather than pg_restore --clean: --clean cannot drop the inherited keys of partitioned tables (audit).
  compose exec -T postgres psql -U postgres -d postgres -qc "DROP DATABASE IF EXISTS dms WITH (FORCE)" >>"$LOG_FILE" 2>&1
  compose exec -T postgres psql -U postgres -d postgres -qc "CREATE DATABASE dms OWNER dms_owner" >>"$LOG_FILE" 2>&1
  compose exec -T postgres pg_restore -U postgres -d dms <"$tmp/dms.dump" >>"$LOG_FILE" 2>&1 || warn "dms restore reported warnings (see log)"
  info "restoring MinIO"
  # The backup holds the objects in clear and the adopted MINIO_KMS_SECRET_KEY may differ from the one this MinIO was
  # started with: its encrypted internal state (users, policies) would no longer open. Start it empty.
  run compose stop minio
  run find "${CONF[DEVMS_DATA_DIR]}/minio" -mindepth 1 -delete
  run compose up -d --force-recreate minio
  wait_service minio 300
  run compose run --rm --no-deps minio-bootstrap
  local b
  for b in "$tmp"/minio/*; do
    [[ -d "$b" ]] || continue
    compose run --rm --no-deps -T -v "$tmp/minio:/in:ro" --entrypoint sh minio-bootstrap -c \
      "mcli --quiet alias set dms http://minio:9000 \"\$MINIO_ROOT_USER\" \"\$MINIO_ROOT_PASSWORD\" >/dev/null && mcli --quiet mirror --overwrite /in/$(basename "$b") dms/$(basename "$b") >/dev/null" >>"$LOG_FILE" 2>&1 ||
      warn "bucket $(basename "$b") could not be restored"
  done
  run compose up -d --remove-orphans
  wait_service api 300
  rm -rf "$tmp"
  ok "restore finished. Sign in again; sessions of the backup time are gone."
}

cmd_upgrade() {
  local newv="${1:-}"
  load_installed_conf; need_root; start_log upgrade
  step "Upgrade ${newv:+to $newv}"
  [[ -z "$newv" ]] || valid_version "$newv" || die "'$newv' is not a version"
  offline_detect
  if ((OFFLINE_ACTIVE)); then
    offline_prepare 0 "" 0
    ((PREFLIGHT_FAILS == 0 || OPT_DRY)) || die "the offline bundle cannot be used (see above)"
    # An offline upgrade installs the version the (newer) bundle carries unless one is named.
    if [[ -z "$newv" ]]; then newv="$(offline_manifest_get devms-version)"; [[ -z "$newv" ]] || info "installing the bundle's version, $newv"; fi
  fi
  ((OPT_NO_BACKUP)) || cmd_backup
  [[ -z "$newv" ]] || CONF[DEVMS_VERSION]="$newv"
  local base mode platform clam
  base="$(state_get DEVMS_BASE_DOMAIN)"; mode="$(state_get DEVMS_MODE)"; platform="$(state_get DEVMS_PLATFORM)"
  clam="$(clamav_enabled "${CONF[DEVMS_CLAMAV]}" "$(mem_gb_exact)")"
  CLAM_EFFECTIVE="$clam"
  if ((OFFLINE_ACTIVE)); then
    clamav_offline_decide "$clam"; clam="$CLAM_EFFECTIVE"
    ((PREFLIGHT_FAILS == 0 || OPT_DRY)) || die "ClamAV is on but the bundle has no signature snapshot"
  fi
  # New release files travel with the script that is running (a newer bundle), keep them in step.
  if [[ "$SRC_DIR" != "$HOME_DIR/src" ]]; then sync_sources; fi
  secrets_ensure "$(f_secrets)"
  write_config_files "$base" "$mode" "${platform:-off}" "$clam"
  clamav_install_snapshot
  images_prepare
  ((VERSION_ADOPTED)) && write_config_files "$base" "$mode" "${platform:-off}" "$clam"
  ocr_models_apply
  run compose up -d postgres
  wait_service postgres 300
  run compose run --rm --no-deps migrate
  stack_up
  wait_service api 300
  bootstrap_company
  health_check
  ok "upgraded (version ${CONF[DEVMS_VERSION]})"
}

cmd_uninstall() {
  load_installed_conf; need_root; start_log uninstall
  step "Uninstall devMS"
  if ((OPT_PURGE)); then warn "--purge: ALL data (database, documents, backups, secrets) will be deleted"; else info "data under ${CONF[DEVMS_DATA_DIR]} and $HOME_DIR/secrets.env are kept (use --purge to delete them)"; fi
  confirm "Remove the devMS containers and services?" || die "aborted"
  if ((OPT_PURGE)); then confirm "Really delete all devMS data?" || die "aborted"; fi
  run compose down --remove-orphans
  run systemctl disable --now devms-backup.timer || true
  run systemctl disable devms.service || true
  run rm -f /etc/systemd/system/devms.service /etc/systemd/system/devms-backup.service /etc/systemd/system/devms-backup.timer /usr/local/bin/devms
  run systemctl daemon-reload || true
  if ((OPT_PURGE)); then
    run rm -rf "${CONF[DEVMS_DATA_DIR]}" "$HOME_DIR"
    ok "devMS and its data were removed"
  else
    ok "devMS was stopped and unregistered; data kept in ${CONF[DEVMS_DATA_DIR]}"
  fi
}

usage() {
  cat <<EOF
devMS $DEVMS_SCRIPT_VERSION: small, production-grade DMS on one server.

Usage: devms.sh [options] <command>

Commands:
  install [--images FILE]  install or repair (idempotent); reads devms.conf (--config FILE)
  install --offline BUNDLE fully offline: Docker, images and ClamAV signatures from an offline bundle (dir or .tar);
                           without BUNDLE: the offline/ folder next to this script. Implies DEVMS_NETWORK=lan.
  status                   container status and URLs
  logs [service]           follow logs
  start | stop             start / stop the stack
  upgrade [version]        backup, pull (or load --images / --offline BUNDLE), migrate, restart
  backup                   database + documents + config to <data>/backups/devms-<ts>.tar.gz (keeps 7)
  restore <file>           restore a backup (asks first)
  platform on|off          enable / disable the platform console (platform.<domain>)
  info                     addresses, admin e-mail, what to do on other computers (also in ACCESS.txt)
  ocr-models fast|best     OCR quality: fast (default) or best (more accurate, slower); re-creates imaging only
  user list                users of the company: enabled, has a password, pending actions
  user set-password EMAIL  new password, printed once (--temporary default, --permanent; --password-stdin)
  user reset-admin         new one-time password for the administrator of devms.conf
  document purge ID        delete a trashed document permanently (--confirm-name NAME, --gc-now; asks unless --yes)
  document empty-trash     delete every trashed document permanently (--older-than-days N, --gc-now; asks unless --yes)
  uninstall [--purge]      remove containers and services (keep data unless --purge)
  version | help

Options: --config FILE  --images FILE  --offline [BUNDLE]  --yes  --dry-run  --skip-checks  --no-backup  --purge
Files:   $HOME_DIR (config, secrets.env, logs/); data in DEVMS_DATA_DIR (default $HOME_DIR/data)
EOF
}

main() {
  trap on_exit EXIT
  local cmd="" args=()
  while (($#)); do
    case "$1" in
      --yes | -y) OPT_YES=1 ;;
      --dry-run) OPT_DRY=1 ;;
      --purge) OPT_PURGE=1 ;;
      --skip-checks) OPT_SKIP_CHECKS=1 ;;
      --no-backup) OPT_NO_BACKUP=1 ;;
      --temporary) OPT_TEMPORARY=1 ;;
      --permanent) OPT_TEMPORARY=0 ;;
      --password-stdin) OPT_PASSWORD_STDIN=1 ;;
      --gc-now) OPT_GC_NOW=1 ;;
      --confirm-name) shift; OPT_CONFIRM_NAME="${1:-}"; [[ -n "$OPT_CONFIRM_NAME" ]] || die "--confirm-name needs the document name" ;;
      --confirm-name=*) OPT_CONFIRM_NAME="${1#--confirm-name=}" ;;
      --older-than-days) shift; OPT_OLDER_DAYS="${1:-}" ;;
      --older-than-days=*) OPT_OLDER_DAYS="${1#--older-than-days=}" ;;
      --images) shift; OPT_IMAGES="${1:-}"; [[ -n "$OPT_IMAGES" ]] || die "--images needs a file" ;;
      --images=*) OPT_IMAGES="${1#--images=}" ;;
      --offline) if [[ -n "${2:-}" && "${2:0:1}" != "-" && "$2" != install && "$2" != upgrade ]]; then shift; OPT_OFFLINE="$1"; else OPT_OFFLINE=auto; fi ;;
      --offline=*) OPT_OFFLINE="${1#--offline=}" ;;
      --config) shift; OPT_CONF="${1:-}"; [[ -n "$OPT_CONF" ]] || die "--config needs a file" ;;
      --config=*) OPT_CONF="${1#--config=}" ;;
      -h | --help) cmd=help ;;
      -*) die "unknown option $1 (see: devms.sh help)" ;;
      *) if [[ -z "$cmd" ]]; then cmd="$1"; else args+=("$1"); fi ;;
    esac
    shift
  done
  case "${cmd:-help}" in
    install) cmd_install ;;
    status) cmd_status ;;
    logs) cmd_logs "${args[@]}" ;;
    start) cmd_start ;;
    stop) cmd_stop ;;
    upgrade) cmd_upgrade "${args[@]}" ;;
    backup) cmd_backup ;;
    restore) cmd_restore "${args[@]}" ;;
    platform) cmd_platform "${args[@]}" ;;
    info) cmd_info ;;
    user) cmd_user "${args[@]}" ;;
    document) cmd_document "${args[@]}" ;;
    ocr-models) cmd_ocr_models "${args[@]}" ;;
    uninstall) cmd_uninstall ;;
    version) echo "devMS $DEVMS_SCRIPT_VERSION" ;;
    help) usage ;;
    *) err "unknown command: $cmd"; usage >&2; exit 2 ;;
  esac
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then main "$@"; fi
