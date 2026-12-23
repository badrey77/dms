#!/usr/bin/env bash
# Plain-bash tests for the pure parts of devms.sh (config parsing/validation, rendering, secrets). No Docker, no root.
#   bash deploy/devms/tests/run.sh
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export DEVMS_HOME; DEVMS_HOME="$(mktemp -d)"
# shellcheck source=../devms.sh disable=SC1091
source "$HERE/../devms.sh"
set +e
trap 'rm -rf "$DEVMS_HOME"' EXIT

PASS=0; FAIL=0
t() { # t NAME COMMAND...  (passes when the command succeeds)
  local name="$1"; shift
  if "$@" >/dev/null 2>&1; then PASS=$((PASS + 1)); else FAIL=$((FAIL + 1)); echo "FAIL: $name"; fi
}
no() { local name="$1"; shift; if "$@" >/dev/null 2>&1; then FAIL=$((FAIL + 1)); echo "FAIL (should be rejected): $name"; else PASS=$((PASS + 1)); fi; }
eq() { if [[ "$2" == "$3" ]]; then PASS=$((PASS + 1)); else FAIL=$((FAIL + 1)); echo "FAIL: $1: expected '$3' got '$2'"; fi; }
has() { if grep -qF -- "$3" <<<"$2"; then PASS=$((PASS + 1)); else FAIL=$((FAIL + 1)); echo "FAIL: $1: missing '$3'"; fi; }
hasnt() { if grep -qF -- "$3" <<<"$2"; then FAIL=$((FAIL + 1)); echo "FAIL: $1: unexpected '$3'"; else PASS=$((PASS + 1)); fi; }

D="$(mktemp -d)"
write_conf() { printf '%s\n' "$@" >"$D/c.conf"; }

# ---- validators -------------------------------------------------------------------------------------------------
t "domain ok" valid_domain dms.example.com
t "domain test" valid_domain test
no "domain bare label" valid_domain localhost
no "domain ip" valid_domain 10.0.0.5
no "domain upper" valid_domain DMS.example.com
no "domain underscore" valid_domain my_dms.example.com
t "email ok" valid_email a.b+c@example.co
no "email bad" valid_email "a@b"
t "slug ok" valid_slug acme-corp
no "slug reserved auth" valid_slug auth
no "slug reserved s3" valid_slug s3
no "slug digit start" valid_slug 1acme
no "slug trailing dash" valid_slug acme-
no "slug one char" valid_slug a
no "slug upper" valid_slug Acme
t "port ok" valid_port 8443
no "port zero" valid_port 0
no "port big" valid_port 70000
no "port text" valid_port http
t "smtp empty" valid_smtp_url ""
t "smtp starttls" valid_smtp_url "smtp://u:p@mail.example.com:587"
t "smtps" valid_smtp_url "smtps://mail.example.com"
no "smtp http" valid_smtp_url "http://mail.example.com"
t "version latest" valid_version latest
t "version semver" valid_version 1.2.3
t "registry" valid_registry ghcr.io/badrey77
no "registry upper" valid_registry GHCR.io/X

# ---- config file parsing ----------------------------------------------------------------------------------------
write_conf '# c' 'DEVMS_DOMAIN=dms.example.com' 'DEVMS_ADMIN_EMAIL = admin@example.com  # boss' 'DEVMS_COMPANY="Example, Inc. #1"' "DEVMS_COMPANY_SLUG='example'" '' 'DEVMS_LANG=fr'
conf_load "$D/c.conf"; conf_validate
eq "valid config has no errors" "${#CONF_ERRORS[@]}" 0
eq "quoted value with hash" "${CONF[DEVMS_COMPANY]}" "Example, Inc. #1"
eq "single quotes" "${CONF[DEVMS_COMPANY_SLUG]}" example
eq "trailing comment stripped" "${CONF[DEVMS_ADMIN_EMAIL]}" admin@example.com
eq "default http port" "${CONF[DEVMS_HTTP_PORT]}" 80
eq "default registry" "${CONF[DEVMS_REGISTRY]}" ghcr.io/badrey77
eq "lang from file" "${CONF[DEVMS_LANG]}" fr

write_conf 'DEVMS_DOMAIN=nope' 'DEVMS_ADMIN_EMAIL=x' 'DEVMS_COMPANY=' 'DEVMS_COMPANY_SLUG=admin' 'DEVMS_LANG=de' 'DEVMS_HTTP_PORT=443' 'DEVMS_CLAMAV=maybe' 'DEVMS_BACKUP=yes'
conf_load "$D/c.conf"; conf_validate
msgs="${CONF_ERRORS[*]}"
has "domain msg" "$msgs" "DEVMS_DOMAIN='nope'"
has "email msg" "$msgs" "DEVMS_ADMIN_EMAIL='x'"
has "company required" "$msgs" "DEVMS_COMPANY is required"
has "slug msg" "$msgs" "DEVMS_COMPANY_SLUG='admin'"
has "lang msg" "$msgs" "DEVMS_LANG='de'"
has "ports differ" "$msgs" "must differ"
has "clamav msg" "$msgs" "DEVMS_CLAMAV='maybe'"
has "backup msg" "$msgs" "DEVMS_BACKUP='yes'"

write_conf 'DEVMS_DOMAIN=test' 'FOO=bar' 'garbage line'
conf_load "$D/c.conf"; msgs="${CONF_ERRORS[*]}"
has "unknown key" "$msgs" "unknown key FOO"
has "bad line" "$msgs" "not a KEY=VALUE line"

write_conf 'DEVMS_DOMAIN=test' 'DEVMS_ADMIN_EMAIL=a@b.co' 'DEVMS_COMPANY=X' 'DEVMS_COMPANY_SLUG=xx' 'DEVMS_REGISTRY_TOKEN=a"b'
conf_load "$D/c.conf"; conf_validate; has "quote in value" "${CONF_ERRORS[*]}" "must not contain double quotes"

write_conf 'DEVMS_DOMAIN=test' 'DEVMS_ADMIN_EMAIL=a@b.co' 'DEVMS_COMPANY=X' 'DEVMS_COMPANY_SLUG=xx'
(DEVMS_HTTPS_PORT=8443 conf_load "$D/c.conf" && eq "env overrides file" "${CONF[DEVMS_HTTPS_PORT]}" 8443) 
conf_load "$D/does-not-exist"; has "missing file" "${CONF_ERRORS[*]}" "cannot read"
# the config file is never executed
# shellcheck disable=SC2016
write_conf 'DEVMS_DOMAIN=test' 'DEVMS_COMPANY=$(touch '"$D"'/pwned)'
conf_load "$D/c.conf"; t "config not executed" test ! -e "$D/pwned"

# ---- derived ----------------------------------------------------------------------------------------------------
write_conf 'DEVMS_DOMAIN=test' 'DEVMS_ADMIN_EMAIL=a@b.co' 'DEVMS_COMPANY=X' 'DEVMS_COMPANY_SLUG=xx'
conf_load "$D/c.conf"
t "test mode" is_test_mode
eq "nip.io base" "$(base_domain 192.168.1.20)" 192-168-1-20.nip.io
eq "no suffix on 443" "$(port_suffix)" ""
CONF[DEVMS_HTTPS_PORT]=8443
eq "suffix" "$(port_suffix)" ":8443"
eq "url_of" "$(url_of xx a.b)" "https://xx.a.b:8443"
CONF[DEVMS_HTTPS_PORT]=443
eq "os ubuntu" "$(os_supported ubuntu 24.04 && echo y)" y
eq "os old ubuntu" "$(os_supported ubuntu 22.04 && echo n || echo rejected)" rejected
eq "os debian" "$(os_supported debian 12 && echo y)" y
eq "clamav auto 8" "$(clamav_enabled auto 8)" off
eq "clamav auto 16" "$(clamav_enabled auto 16)" on
eq "clamav off 32" "$(clamav_enabled off 32)" off
eq "clamav on 8" "$(clamav_enabled on 8)" on

smtp_parse "smtp://user%40x:p%24ss@mail.example.com:2525?from=dms@example.com"
eq "smtp host" "$SMTP_HOST" mail.example.com; eq "smtp port" "$SMTP_PORT" 2525; eq "smtp user" "$SMTP_USER" "user@x"
# shellcheck disable=SC2016
eq "smtp pass decoded" "$SMTP_PASS" 'p$ss'; eq "smtp security" "$SMTP_SECURITY" starttls; eq "smtp from" "$SMTP_FROM" dms@example.com
smtp_parse "smtps://mail.example.com"; eq "smtps port" "$SMTP_PORT" 465; eq "smtps security" "$SMTP_SECURITY" ssl
smtp_parse "smtp://relay.lan:25"; eq "plain relay" "$SMTP_SECURITY" none
smtp_parse ""; eq "smtp empty" "$SMTP_HOST" ""

# ---- secrets ----------------------------------------------------------------------------------------------------
S="$D/secrets.env"
secrets_ensure "$S"
eq "all secrets generated" "$(grep -c '=' "$S")" "${#SECRET_KEYS[@]}"
[[ "$(uname -s)" == MINGW* || "$(uname -s)" == MSYS* ]] || eq "secrets mode 600" "$(stat -c %a "$S")" 600
before="$(cat "$S")"
secrets_ensure "$S"
eq "secrets not regenerated" "$(cat "$S")" "$before"
eq "nothing added on rerun" "$SECRETS_ADDED" 0
sed -i '/^S3_SECRET_KEY=/d' "$S"
secrets_ensure "$S"
eq "only the missing one added" "$SECRETS_ADDED" 1
t "unique values" test "$(cut -d= -f2- "$S" | sort -u | wc -l)" -eq "${#SECRET_KEYS[@]}"
hasnt "no default passwords" "$(cat "$S")" "admin"
eq "kms key shape" "$(secrets_get "$S" MINIO_KMS_SECRET_KEY | grep -c '^devms-key:.\{44\}$')" 1
printf 'SECRETS_KEY=old\nKEYCLOAK_ADMIN_PASSWORD=oldkc\n' >"$D/old.env"
secrets_adopt "$D/old.env" "$S" SECRETS_KEY KEYCLOAK_ADMIN_PASSWORD
eq "adopt replaces" "$(secrets_get "$S" SECRETS_KEY)" old
eq "adopt keeps count" "$(grep -c '^SECRETS_KEY=' "$S")" 1

# ---- rendering --------------------------------------------------------------------------------------------------
write_conf 'DEVMS_DOMAIN=dms.example.com' 'DEVMS_ADMIN_EMAIL=a@b.co' 'DEVMS_COMPANY=X' 'DEVMS_COMPANY_SLUG=acme' 'DEVMS_SMTP_URL=smtp://u:pw@mail.example.com:587' 'DEVMS_OCR_ARABIC=off'
conf_load "$D/c.conf"; conf_validate
envf="$(render_env dms.example.com "$S" off off)"
has "env base" "$envf" "DEVMS_BASE_DOMAIN=dms.example.com"
has "env smtp host" "$envf" "DEVMS_SMTP_HOST=mail.example.com"
has "env smtp pass quoted" "$envf" "DEVMS_SMTP_PASSWORD='pw'"
has "env ocr eng" "$envf" "DEVMS_OCR_DEFAULT=eng"
has "env no profiles" "$envf" "COMPOSE_PROFILES="
hasnt "env no operator password" "$envf" PLATFORM_OPERATOR_PASSWORD
has "env has db secret" "$envf" "DMS_API_PASSWORD='"
has "env api mailer uses the smtp server" "$envf" "DEVMS_NOTIFY_SMTP_HOST=mail.example.com"
has "env api mailer starttls" "$envf" "DEVMS_NOTIFY_SMTP_SECURITY=starttls"
envp="$(render_env dms.example.com "$S" on on)"
has "profiles" "$envp" "COMPOSE_PROFILES=clamav,platform"
has "scan on with clamav" "$envp" "DEVMS_MALWARE_SCAN=clamav"
has "scan off without clamav" "$envf" "DEVMS_MALWARE_SCAN=off"

cors="$(render_cors dms.example.com)"
has "cors: company hosts" "$cors" "<AllowedOrigin>https://*.dms.example.com</AllowedOrigin>"
hasnt "cors: no dev origins" "$cors" "localhost"
cf="$(render_caddyfile domain dms.example.com off a@b.co)"
has "caddy ask" "$cf" "ask http://api:3000/internal/tls-ask"
has "caddy email" "$cf" "email a@b.co"
has "caddy on demand" "$cf" "on_demand"
has "caddy hsts" "$cf" "Strict-Transport-Security"
has "caddy blocks internal" "$cf" "@internal path /internal"
has "caddy auth host" "$cf" "@auth host auth.dms.example.com"
has "caddy s3 host" "$cf" "@s3 host s3.dms.example.com"
hasnt "caddy no console when off" "$cf" "reverse_proxy console:8080"
has "caddy platform host 404 when off" "$cf" "Platform console off"
has "caddy redir plain" "$cf" "redir https://{host}{uri} permanent"
cf="$(render_caddyfile domain dms.example.com on a@b.co)"; has "caddy platform on" "$cf" "@platform host platform.dms.example.com"
CONF[DEVMS_HTTPS_PORT]=8443; CONF[DEVMS_HTTP_PORT]=8080
cf="$(render_caddyfile test 1-2-3-4.nip.io off a@b.co)"
has "caddy test tls files" "$cf" "tls /certs/server.crt /certs/server.key"
hasnt "caddy test no ask" "$cf" "tls-ask"
has "caddy redir with port" "$cf" "redir https://{host}:8443{uri} permanent"
has "caddy ports" "$cf" "https_port 8443"
if command -v docker >/dev/null 2>&1 && [[ "${DEVMS_TEST_CADDY:-0}" == 1 ]]; then
  printf '%s' "$cf" >"$D/Caddyfile"
  t "caddy validates (test)" docker run --rm -v "$D/Caddyfile:/etc/caddy/Caddyfile:ro" caddy:2-alpine caddy adapt --config /etc/caddy/Caddyfile
fi

# ---- backup retention -------------------------------------------------------------------------------------------
mkdir -p "$D/bk"
for i in 1 2 3 4 5 6 7 8 9; do touch -d "2026-01-0$i" "$D/bk/devms-2026010$i-000000.tar.gz"; done
backup_prune "$D/bk" 7 >/dev/null
eq "keeps 7" "$(find "$D/bk" -type f | wc -l)" 7
t "oldest pruned" test ! -e "$D/bk/devms-20260101-000000.tar.gz"
t "newest kept" test -e "$D/bk/devms-20260109-000000.tar.gz"

# ---- dry run plan (no root, no docker, nothing written) ---------------------------------------------------------
write_conf 'DEVMS_DOMAIN=dms.example.com' 'DEVMS_ADMIN_EMAIL=a@b.co' 'DEVMS_COMPANY=Acme' 'DEVMS_COMPANY_SLUG=acme'
plan="$(DEVMS_HOME="$D/home" bash "$HERE/../devms.sh" --dry-run --skip-checks --config "$D/c.conf" install 2>&1)"
has "plan: valid config" "$plan" "configuration is valid"
has "plan: compose pull" "$plan" "[dry-run] compose pull"
has "plan: bootstrap" "$plan" "devms-bootstrap.js --slug acme"
has "plan: systemd" "$plan" "systemctl enable devms.service"
t "dry run wrote nothing" test ! -e "$D/home/secrets.env"
write_conf 'DEVMS_DOMAIN=bad'
plan="$(DEVMS_HOME="$D/home" bash "$HERE/../devms.sh" --dry-run --config "$D/c.conf" install 2>&1)"; rc=$?
eq "invalid config exits 2" "$rc" 2
has "invalid config message" "$plan" "DEVMS_ADMIN_EMAIL is required"

# ---- offline archive version ------------------------------------------------------------------------------------
eq "archive version from docker load output" "$(printf 'Loaded image: caddy:2-alpine\nLoaded image: ghcr.io/x/dms-api:1.0.0\nLoaded image: ghcr.io/x/dms-web:1.0.0\n' | loaded_app_version ghcr.io/x)" "1.0.0"
eq "archive version: other registry ignored" "$(printf 'Loaded image: ghcr.io/y/dms-api:2.0.0\n' | loaded_app_version ghcr.io/x)" ""

echo "devms.sh tests: $PASS passed, $FAIL failed"
((FAIL == 0))
