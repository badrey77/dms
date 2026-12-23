#!/usr/bin/env bash
# devMS: a DevStack-like installer for a small but production-grade DMS (one company, one server).
#
#   sudo ./devms.sh install                 # reads ./devms.conf (4 required keys), installs Docker if needed, starts everything
#   sudo ./devms.sh install --images dms.tar    # offline: images from `docker save` (tools/devms/save-images.mjs)
#   devms status | logs [service] | start | stop | upgrade [version] | backup | restore <file>
#   devms platform on|off | uninstall [--purge] | version | help
#
# Ubuntu 24.04 / Debian 12, run as root. Everything lives under /opt/devms (override: DEVMS_HOME).
# Pure functions (config parsing/validation, rendering) are unit-tested without Docker: deploy/devms/tests/run.sh.
# shellcheck disable=SC2034  # configuration globals are consumed by other functions / sourced tests

set -Eeuo pipefail

DEVMS_SCRIPT_VERSION="1.0.0"
# Resolve the /usr/local/bin/devms symlink: later commands (upgrade) look for their files next to the real script.
SRC_DIR="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
HOME_DIR="${DEVMS_HOME:-/opt/devms}"
CONF_KEYS=(DEVMS_DOMAIN DEVMS_ADMIN_EMAIL DEVMS_COMPANY DEVMS_COMPANY_SLUG DEVMS_VERSION DEVMS_DATA_DIR DEVMS_LANG
  DEVMS_SMTP_URL DEVMS_OCR_ARABIC DEVMS_BACKUP DEVMS_CLAMAV DEVMS_IMAP DEVMS_HTTP_PORT DEVMS_HTTPS_PORT
  DEVMS_REGISTRY DEVMS_REGISTRY_TOKEN DEVMS_TEST_IP)
RESERVED_SLUGS=(www api app auth platform admin console static mail status s3)

# Third-party images (pinned). Application images come from ${DEVMS_REGISTRY}/dms-<name>:${DEVMS_VERSION}.
IMG_MINIO="pgsty/silo:RELEASE.2026-12-07T07-00-00Z"
IMG_KEYCLOAK="quay.io/keycloak/keycloak:26.8"
IMG_GOTENBERG="gotenberg/gotenberg:8"
IMG_CLAMAV="clamav/clamav:1.5"
IMG_CADDY="caddy:2-alpine"
IMG_POSTGRES="postgres:16-alpine"
APP_IMAGES=(api worker web console imaging)

# ----------------------------------------------------------------------------------------------------------------------
# options and output
# ----------------------------------------------------------------------------------------------------------------------
OPT_YES=0
OPT_DRY=0
OPT_PURGE=0
OPT_SKIP_CHECKS=0
OPT_NO_BACKUP=0
OPT_IMAGES=""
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
on_exit() { local rc=$?; ((rc == 0 || DIED)) || err "a step failed (exit $rc)${LOG_FILE:+: the last lines of $LOG_FILE say why}"; return "$rc"; }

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
  CONF[DEVMS_BACKUP]=on
  CONF[DEVMS_CLAMAV]=auto
  CONF[DEVMS_IMAP]=off
  CONF[DEVMS_HTTP_PORT]=80
  CONF[DEVMS_HTTPS_PORT]=443
  CONF[DEVMS_REGISTRY]=ghcr.io/badrey77
  CONF[DEVMS_REGISTRY_TOKEN]=""
  CONF[DEVMS_TEST_IP]=""
}

is_conf_key() { local k; for k in "${CONF_KEYS[@]}"; do [[ "$k" == "$1" ]] && return 0; done; return 1; }

# conf_load FILE: KEY=VALUE lines (quotes allowed, # comments). Never sourced: nothing in the file is executed.
# Environment variables with the same names override the file. Unknown keys are errors.
CONF_ERRORS=()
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
  v="${CONF[DEVMS_CLAMAV]}"
  [[ "$v" == on || "$v" == off || "$v" == auto ]] || CONF_ERRORS+=("DEVMS_CLAMAV='$v' must be on, off or auto")
  for k in DEVMS_HTTP_PORT DEVMS_HTTPS_PORT; do
    valid_port "${CONF[$k]}" || CONF_ERRORS+=("$k='${CONF[$k]}' must be a port number (1-65535)")
  done
  [[ "${CONF[DEVMS_HTTP_PORT]}" != "${CONF[DEVMS_HTTPS_PORT]}" ]] || CONF_ERRORS+=("DEVMS_HTTP_PORT and DEVMS_HTTPS_PORT must differ")
  valid_registry "${CONF[DEVMS_REGISTRY]}" || CONF_ERRORS+=("DEVMS_REGISTRY='${CONF[DEVMS_REGISTRY]}' is not a registry path (example: ghcr.io/badrey77)")
  v="${CONF[DEVMS_TEST_IP]}"
  [[ -z "$v" ]] || valid_ip4 "$v" || CONF_ERRORS+=("DEVMS_TEST_IP='$v' is not an IPv4 address")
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
  if ! is_test_mode; then
    check_dns
    [[ "${CONF[DEVMS_HTTP_PORT]}" == 80 ]] || warn "Let's Encrypt validates on port 80: with DEVMS_HTTP_PORT=${CONF[DEVMS_HTTP_PORT]} certificates need a port-80 forward to it"
  fi
  if ((PREFLIGHT_FAILS > 0)) && ! ((OPT_DRY)); then die "$PREFLIGHT_FAILS preflight check(s) failed (fix them, or re-run with --skip-checks at your own risk)"; fi
  return 0
}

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
  if [[ -n "$dbin" ]] && docker info --format '{{.OperatingSystem}}' 2>/dev/null | grep -qi 'docker desktop'; then
    local msg="docker in this system talks to Docker Desktop. devMS needs its own Docker Engine: turn off Docker Desktop's WSL integration for this distro (Settings > Resources > WSL integration), or use devms.ps1, which creates a dedicated distro"
    ((OPT_DRY)) || die "$msg"
    warn "$msg"; return 0
  fi
  if [[ -n "$dbin" ]] && "$dbin" compose version >/dev/null 2>&1; then
    ok "Docker $(docker --version | awk '{print $3}' | tr -d ,) with the compose plugin"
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

write_config_files() { # write_config_files BASE MODE PLATFORM CLAMAV
  local base="$1" mode="$2" platform="$3" clam="$4"
  step "Rendering configuration"
  render_env "$base" "$(f_secrets)" "$platform" "$clam" | write_file "$(f_env)" 600
  # A directory mount (./caddy:/etc/caddy): write_file replaces the file, which a single-file bind mount would not see.
  render_caddyfile "$mode" "$base" "$platform" "${CONF[DEVMS_ADMIN_EMAIL]}" | write_file "$HOME_DIR/caddy/Caddyfile" 644
  ((OPT_DRY)) || rm -f "$HOME_DIR/Caddyfile"
  render_cors "$base" | write_file "$HOME_DIR/minio/cors.xml" 644
  # The installed configuration (kept for upgrade / restore / platform on|off). Values are re-validated on every load.
  if ((!OPT_DRY)); then
    local k
    {
      printf '# devMS configuration in use (copied by install; edit and re-run install to change it)\n'
      for k in "${CONF_KEYS[@]}"; do printf '%s="%s"\n' "$k" "${CONF[$k]:-}"; done
    } | write_file "$(f_conf)" 600
  fi
  state_set DEVMS_BASE_DOMAIN "$base"
  state_set DEVMS_MODE "$mode"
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
    fi
    return 0
  fi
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

print_summary() {
  local base slug suffix mode platform
  base="${INSTALL_BASE:-$(state_get DEVMS_BASE_DOMAIN)}"; slug="${CONF[DEVMS_COMPANY_SLUG]}"; suffix="$(port_suffix)"; mode="${INSTALL_MODE:-$(state_get DEVMS_MODE)}"
  platform="$(state_get DEVMS_PLATFORM)"
  printf '\n%s============================================================%s\n' "$C_GRN" "$C_OFF"
  printf ' %sdevMS is installed%s  (version %s, %s mode)\n' "$C_BLD" "$C_OFF" "${CONF[DEVMS_VERSION]}" "${mode:-?}"
  printf '%s============================================================%s\n' "$C_GRN" "$C_OFF"
  printf '  Company  : https://%s.%s%s\n' "$slug" "$base" "$suffix"
  printf '  Sign-in  : https://auth.%s%s (identity service)\n' "$base" "$suffix"
  if [[ "$platform" == on ]]; then printf '  Platform : https://platform.%s%s (operator console)\n' "$base" "$suffix"; else printf '  Platform : off (enable with: devms platform on)\n'; fi
  printf '  Secrets  : %s (root only; includes the Keycloak admin and platform operator passwords)\n' "$(f_secrets)"
  printf '  Log      : %s\n' "${LOG_FILE:-n/a}"
  if grep -q '^DEVMS_ADMIN_PASSWORD=' <<<"$BOOT_OUT"; then
    local pw user
    pw="$(sed -n 's/^DEVMS_ADMIN_PASSWORD=//p' <<<"$BOOT_OUT")"; user="$(sed -n 's/^DEVMS_ADMIN_USER=//p' <<<"$BOOT_OUT")"
    printf '\n  %sFirst sign-in%s\n    user     : %s\n    password : %s%s%s   <- shown once, not stored anywhere\n    You will be asked to choose a new password right away.\n' "$C_BLD" "$C_OFF" "$user" "$C_YEL" "$pw" "$C_OFF"
  elif [[ -n "$BOOT_OUT" ]]; then
    printf '\n  The admin %s already exists: its password is unchanged.\n' "${CONF[DEVMS_ADMIN_EMAIL]}"
  fi
  if [[ "$mode" == test ]]; then print_trust_instructions; fi
  printf '\n  Commands: devms status | logs | stop | start | backup | upgrade | uninstall\n\n'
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
  conf_validate || true
  if ((${#CONF_ERRORS[@]})); then
    local e; for e in "${CONF_ERRORS[@]}"; do err "$e"; done
    exit 2
  fi
  ok "configuration is valid"
  start_log install
  ((OPT_DRY)) && info "dry run: nothing will be changed"

  local ram clam mode base platform ip
  ram="$(mem_gb_exact 2>/dev/null || echo 0)"
  clam="$(clamav_enabled "${CONF[DEVMS_CLAMAV]}" "$ram")"
  if is_test_mode; then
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
  info "ClamAV: $clam, platform console: $platform, Arabic OCR: ${CONF[DEVMS_OCR_ARABIC]}"

  preflight
  docker_ensure
  ensure_tools
  sync_sources
  step "Secrets"
  secrets_ensure "$(f_secrets)"
  if ((SECRETS_ADDED > 0)); then ok "generated $SECRETS_ADDED secret(s) in $(f_secrets)"; else ok "existing secrets kept"; fi
  [[ "$mode" == test ]] && ca_ensure "$base"
  write_config_files "$base" "$mode" "$platform" "$clam"
  images_prepare
  ((VERSION_ADOPTED)) && write_config_files "$base" "$mode" "$platform" "$clam"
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
  printf 'Version: %s   Platform console: %s\n' "${CONF[DEVMS_VERSION]}" "$(state_get DEVMS_PLATFORM)"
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
  ((OPT_NO_BACKUP)) || cmd_backup
  [[ -z "$newv" ]] || CONF[DEVMS_VERSION]="$newv"
  local base mode platform clam
  base="$(state_get DEVMS_BASE_DOMAIN)"; mode="$(state_get DEVMS_MODE)"; platform="$(state_get DEVMS_PLATFORM)"
  clam="$(clamav_enabled "${CONF[DEVMS_CLAMAV]}" "$(mem_gb_exact)")"
  # New release files travel with the script that is running (a newer bundle), keep them in step.
  if [[ "$SRC_DIR" != "$HOME_DIR/src" ]]; then sync_sources; fi
  secrets_ensure "$(f_secrets)"
  write_config_files "$base" "$mode" "${platform:-off}" "$clam"
  images_prepare
  ((VERSION_ADOPTED)) && write_config_files "$base" "$mode" "${platform:-off}" "$clam"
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
  status                   container status and URLs
  logs [service]           follow logs
  start | stop             start / stop the stack
  upgrade [version]        backup, pull (or load --images), migrate, restart
  backup                   database + documents + config to <data>/backups/devms-<ts>.tar.gz (keeps 7)
  restore <file>           restore a backup (asks first)
  platform on|off          enable / disable the platform console (platform.<domain>)
  uninstall [--purge]      remove containers and services (keep data unless --purge)
  version | help

Options: --config FILE  --images FILE  --yes  --dry-run  --skip-checks  --no-backup  --purge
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
      --images) shift; OPT_IMAGES="${1:-}"; [[ -n "$OPT_IMAGES" ]] || die "--images needs a file" ;;
      --images=*) OPT_IMAGES="${1#--images=}" ;;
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
    uninstall) cmd_uninstall ;;
    version) echo "devMS $DEVMS_SCRIPT_VERSION" ;;
    help) usage ;;
    *) err "unknown command: $cmd"; usage >&2; exit 2 ;;
  esac
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then main "$@"; fi
