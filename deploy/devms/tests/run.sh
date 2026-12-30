#!/usr/bin/env bash
# Plain-bash tests for the pure parts of devms.sh (config parsing/validation, rendering, secrets). No Docker, no root.
#   bash deploy/devms/tests/run.sh
# shellcheck disable=SC2034  # globals of the sourced devms.sh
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

# ---- LAN mode and offline install ------------------------------------------------------------------------------
lan_conf() { write_conf 'DEVMS_DOMAIN=dms.internal' 'DEVMS_ADMIN_EMAIL=a@b.co' 'DEVMS_COMPANY=X' 'DEVMS_COMPANY_SLUG=acme' 'DEVMS_NETWORK=lan' "$@"; }
lan_conf; conf_load "$D/c.conf"; conf_validate
eq "lan config valid" "${#CONF_ERRORS[@]}" 0
eq "lan: no warning for .internal" "${#CONF_WARNINGS[@]}" 0
t "lan mode on" is_lan_mode
eq "lan dns default hosts" "${CONF[DEVMS_LAN_DNS]}" hosts
eq "base domain in lan mode" "$(base_domain)" dms.internal
lan_conf 'DEVMS_DOMAIN=dms.local'; conf_load "$D/c.conf"; conf_validate
has "lan: .local rejected" "${CONF_ERRORS[*]}" "mDNS"
lan_conf 'DEVMS_DOMAIN=test'; conf_load "$D/c.conf"; conf_validate
has "lan: test mode rejected" "${CONF_ERRORS[*]}" "needs public DNS"
lan_conf 'DEVMS_DOMAIN=dms.example.com'; conf_load "$D/c.conf"; conf_validate
eq "lan: public suffix is only a warning" "${#CONF_ERRORS[@]}" 0
has "lan: public suffix warned" "${CONF_WARNINGS[*]}" "public suffix"
lan_conf 'DEVMS_LAN_DNS=bind' 'DEVMS_LAN_IP=300.1.1.1'; conf_load "$D/c.conf"; conf_validate
has "lan dns value" "${CONF_ERRORS[*]}" "DEVMS_LAN_DNS='bind'"
has "lan ip value" "${CONF_ERRORS[*]}" "DEVMS_LAN_IP='300.1.1.1'"
write_conf 'DEVMS_DOMAIN=dms.local' 'DEVMS_ADMIN_EMAIL=a@b.co' 'DEVMS_COMPANY=X' 'DEVMS_COMPANY_SLUG=acme' 'DEVMS_NETWORK=mesh'; conf_load "$D/c.conf"; conf_validate
has "network value" "${CONF_ERRORS[*]}" "DEVMS_NETWORK='mesh' must be internet or lan"
hasnt "internet mode keeps .local out of the lan rule" "${CONF_ERRORS[*]}" "mDNS"
write_conf 'DEVMS_DOMAIN=dms.example.com' 'DEVMS_ADMIN_EMAIL=a@b.co' 'DEVMS_COMPANY=X' 'DEVMS_COMPANY_SLUG=acme'; conf_load "$D/c.conf"; conf_validate
eq "default network is internet" "$(effective_network)" internet
OFFLINE_ACTIVE=1; eq "offline implies lan" "$(effective_network)" lan
CONF[DEVMS_NETWORK]=internet; eq "explicit network wins over offline" "$(effective_network)" internet
OFFLINE_ACTIVE=0
eq "class internal" "$(lan_domain_class dms.internal)" ok
eq "class home.arpa" "$(lan_domain_class dms.home.arpa)" ok
eq "class local" "$(lan_domain_class dms.local)" local
eq "class com" "$(lan_domain_class dms.example.com)" public

eq "private ip picked" "$(printf '203.0.113.5/24\n192.168.1.20/24\n10.0.0.2/8\n' | pick_private_ip)" 192.168.1.20
eq "172.16/12 is private" "$(printf '172.20.0.9\n' | pick_private_ip)" 172.20.0.9
eq "172.32 is public" "$(printf '172.32.0.9\n' | pick_private_ip)" ""
eq "no private ip" "$(printf '8.8.8.8\n' | pick_private_ip)" ""
eq "hosts line" "$(render_hosts_lines 192.168.1.20 dms.internal acme)" "192.168.1.20 acme.dms.internal auth.dms.internal platform.dms.internal s3.dms.internal"
ht="$(render_hosts_txt 192.168.1.20 dms.internal acme)"
has "hosts.txt line" "$ht" "192.168.1.20 acme.dms.internal auth.dms.internal platform.dms.internal s3.dms.internal"
has "hosts.txt windows path" "$ht" 'C:\Windows\System32\drivers\etc\hosts'
has "hosts.txt unix path" "$ht" "/etc/hosts"
eq "hosts.txt has one data line" "$(grep -vc '^#' <<<"$ht")" 1
dm="$(render_dnsmasq_conf 192.168.1.20 dms.internal)"
has "dnsmasq answers the wildcard" "$dm" "address=/dms.internal/192.168.1.20"
# port 53: systemd-resolved's loopback stubs never conflict, the LAN address and the wildcard do
ss_resolved=$'udp UNCONN 0 0 127.0.0.53%lo:53 0.0.0.0:*\nudp UNCONN 0 0 127.0.0.54:53 0.0.0.0:*\ntcp LISTEN 0 4096 127.0.0.53%lo:53 0.0.0.0:*'
no "port 53: systemd-resolved is not a conflict" port53_conflict 192.168.1.20 <<<"$ss_resolved"
t "port 53: bound to the LAN ip" port53_conflict 192.168.1.20 <<<$'udp UNCONN 0 0 192.168.1.20:53 0.0.0.0:*'
t "port 53: wildcard bind" port53_conflict 192.168.1.20 <<<$'tcp LISTEN 0 10 0.0.0.0:53 0.0.0.0:*'
no "port 53: another address" port53_conflict 192.168.1.20 <<<$'udp UNCONN 0 0 192.168.1.99:53 0.0.0.0:*'
lan_conf 'DEVMS_LAN_IP=192.168.1.20' 'DEVMS_LAN_DNS=dnsmasq'; conf_load "$D/c.conf"; conf_validate
env_l="$(render_env dms.internal "$S" off off)"
has "env dnsmasq profile" "$env_l" "COMPOSE_PROFILES=dnsmasq"
has "env lan ip" "$env_l" "DEVMS_LAN_IP=192.168.1.20"
has "env dnsmasq image pinned" "$env_l" "DEVMS_DNSMASQ_IMAGE=dockurr/dnsmasq:"
has "env freshclam on when online" "$env_l" "DEVMS_CLAMAV_NO_FRESHCLAMD=false"
env_o="$(OFFLINE_ACTIVE=1 render_env dms.internal "$S" off on)"
has "env freshclam off offline" "$env_o" "DEVMS_CLAMAV_NO_FRESHCLAMD=true"
has "env profiles clamav+dnsmasq" "$env_o" "COMPOSE_PROFILES=clamav,dnsmasq"
lan_conf 'DEVMS_LAN_IP=192.168.1.20'; conf_load "$D/c.conf"
hasnt "no dnsmasq profile with hosts" "$(render_env dms.internal "$S" off off)" "dnsmasq,"
cf="$(render_caddyfile lan dms.internal off a@b.co)"
has "caddy lan uses the local CA certificate" "$cf" "tls /certs/server.crt /certs/server.key"
hasnt "caddy lan: no ACME, no ask" "$cf" "tls-ask"
hasnt "caddy lan: no on-demand" "$cf" "on_demand"
cr="$(render_client_readme 192.168.1.20 dms.internal acme hosts)"
has "readme: hosts line" "$cr" "192.168.1.20 acme.dms.internal auth.dms.internal platform.dms.internal s3.dms.internal"
has "readme: url" "$cr" "https://acme.dms.internal"
has "readme: dnsmasq text" "$(render_client_readme 192.168.1.20 dms.internal acme dnsmasq)" "answers *.dms.internal"
for f in render_trust_ca_windows render_trust_ca_linux render_client_readme; do
  hasnt "client file $f makes no network call" "$($f 192.168.1.20 dms.internal acme hosts)" "Invoke-WebRequest"
  hasnt "client file $f has no curl" "$($f 192.168.1.20 dms.internal acme hosts)" "curl"
done
has "windows trust script imports to the Root store" "$(render_trust_ca_windows)" 'Cert:\LocalMachine\Root'
has "windows trust script hosts switch" "$(render_trust_ca_windows)" "-AddHosts"

# ca_ensure for a LAN name: wildcard SAN
export MSYS_NO_PATHCONV=1 # Git Bash would rewrite the /O=... subject as a path
if command -v openssl >/dev/null 2>&1; then
  CAH="$(cygpath -m "$D" 2>/dev/null || echo "$D")/ca-home" # a native path for Windows openssl in Git Bash
  (HOME_DIR="$CAH" ca_ensure dms.internal >/dev/null 2>&1)
  has "lan cert covers *.base" "$(openssl x509 -in "$CAH/certs/server.crt" -noout -text 2>&1)" "DNS:*.dms.internal"
  t "ca.crt written" test -s "$CAH/certs/ca.crt"
fi

# bundle listing: prefix detection, normalisation, missing pieces
lst=$'devms-offline-1.0.0/MANIFEST.txt\ndevms-offline-1.0.0/images/devms-images.tar\ndevms-offline-1.0.0/debs/ubuntu-24.04-amd64/docker-ce_5%3a29-1_amd64.deb\ndevms-offline-1.0.0/debs/ubuntu-24.04-amd64/docker-ce-cli_5%3a29-1_amd64.deb\ndevms-offline-1.0.0/debs/ubuntu-24.04-amd64/containerd.io_2_amd64.deb\ndevms-offline-1.0.0/debs/ubuntu-24.04-amd64/docker-compose-plugin_2_amd64.deb\ndevms-offline-1.0.0/devms/'
eq "bundle prefix in a tar" "$(offline_find_prefix <<<"$lst")" "devms-offline-1.0.0/"
eq "bundle prefix at the root" "$(offline_find_prefix <<<$'./MANIFEST.txt\n./images/x')" ""
OFFLINE_FILES="$(offline_normalize "devms-offline-1.0.0/" <<<"$lst")"
has "normalised list" "$OFFLINE_FILES" "images/devms-images.tar"
eq "directories are dropped" "$(wc -l <<<"$OFFLINE_FILES")" 6
eq "complete bundle has no problem" "$(offline_problems ubuntu-24.04-amd64 1 1 0 "")" ""
has "other OS reported" "$(offline_problems debian-12-amd64 1 1 0 "")" "debs/debian-12-amd64/docker-ce_*.deb"
has "other arch reported" "$(offline_problems ubuntu-24.04-arm64 1 1 0 "")" "not built for this OS/architecture"
eq "docker present: no debs needed" "$(offline_problems debian-12-amd64 0 1 0 "")" ""
has "clamav snapshot missing" "$(offline_problems ubuntu-24.04-amd64 1 1 1 "")" "--with-clamav-db"
has "missing tool reported" "$(offline_problems ubuntu-24.04-amd64 1 1 0 "curl")" "'curl' is not installed"
has "images missing reported" "$(OFFLINE_FILES=MANIFEST.txt offline_problems ubuntu-24.04-amd64 0 1 0 "")" "images/devms-images.tar"
has "no manifest reported" "$(OFFLINE_FILES=x offline_problems k 0 0 0 "")" "MANIFEST.txt"
eq "os override" "$(DEVMS_FORCE_OS=debian:12:arm64 bash -c '. "$1"; os_facts; echo "$OS_ID-$OS_VER-$OS_ARCH"' _ "$HERE/../devms.sh")" "debian-12-arm64"

# offline dry-run plan: zero network. Shims record any call to a network-capable tool; none may happen.
mk_bundle() { # mk_bundle DIR
  mkdir -p "$1/images" "$1/debs/ubuntu-24.04-amd64" "$1/debs/debian-12-amd64"
  printf 'devms-offline-bundle: 1\ndevms-version: 1.2.3\narch: amd64\n' >"$1/MANIFEST.txt"
  : >"$1/images/devms-images.tar"
  local p os
  for os in ubuntu-24.04-amd64 debian-12-amd64; do
    for p in docker-ce docker-ce-cli containerd.io docker-compose-plugin openssl curl; do : >"$1/debs/$os/${p}_1_amd64.deb"; done
  done
}
mk_bundle "$D/bundle"
SH="$D/shims"; mkdir -p "$SH"; NETLOG="$D/netcalls.log"; : >"$NETLOG"
for tool in curl wget apt-get apt dpkg nslookup dig; do
  printf '#!/bin/sh\necho "%s $*" >>"%s"\nexit 99\n' "$tool" "$NETLOG" >"$SH/$tool"; chmod +x "$SH/$tool"
done
# a docker that is "not installed yet" (compose fails) and records any call
printf '#!/bin/sh\necho "docker $*" >>"%s"\nexit 1\n' "$NETLOG" >"$SH/docker"; chmod +x "$SH/docker"
lan_conf 'DEVMS_LAN_IP=192.168.1.20'
offplan="$(PATH="$SH:$PATH" DEVMS_FORCE_OS=ubuntu:24.04:amd64 DEVMS_HOME="$D/home2" bash "$HERE/../devms.sh" --dry-run --skip-checks --config "$D/c.conf" install --offline "$D/bundle" 2>&1)"
has "offline plan: installs docker from the bundle" "$offplan" "apt-get install -y --no-install-recommends docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin"
has "offline plan: the bundle is the only package source" "$offplan" "(source: file:$D/bundle/debs/ubuntu-24.04-amd64 only)"
has "offline apt options: own sources and lists only" "$(offline_apt_opts /x | tr "\n" " ")" "-o Dir::Etc::sourcelist=/x/sources.list -o Dir::Etc::sourceparts=- -o Dir::State::Lists=/x/lists"
has "offline plan: loads the bundled images" "$offplan" "docker load -i $D/bundle/images/devms-images.tar"
has "offline plan: version from the bundle" "$offplan" "installing the version the offline bundle carries, 1.2.3"
has "offline plan: lan mode" "$offplan" "LAN mode: hostnames use dms.internal on 192.168.1.20"
has "offline plan: client files" "$offplan" "trust-ca-windows.ps1"
hasnt "offline plan: no compose pull" "$offplan" "compose pull"
hasnt "offline plan: no apt-get update" "$offplan" "apt-get update"
hasnt "offline plan: no docker repo" "$offplan" "download.docker.com"
hasnt "offline plan: no ipify" "$offplan" "ipify"
hasnt "offline plan: no nip.io" "$offplan" "nip.io"
hasnt "offline plan: no curl download" "$offplan" "curl -fsSL"
eq "offline plan: no network tool was called" "$(grep -vE '^docker (compose version|info|--version)' "$NETLOG" | grep -c . || true)" 0
t "offline dry run wrote nothing" test ! -e "$D/home2/secrets.env"
# a bundle without this OS names the missing piece
rm -rf "$D/bundle/debs/ubuntu-24.04-amd64"
offplan="$(PATH="$SH:$PATH" DEVMS_FORCE_OS=ubuntu:24.04:amd64 DEVMS_HOME="$D/home2" bash "$HERE/../devms.sh" --dry-run --config "$D/c.conf" install --offline "$D/bundle" 2>&1)"; rc=$?
has "missing OS packages named" "$offplan" "the offline bundle lacks debs/ubuntu-24.04-amd64/docker-ce_*.deb"
mk_bundle "$D/bundle"
# offline implies lan; DEVMS_DOMAIN=test is refused
write_conf 'DEVMS_DOMAIN=test' 'DEVMS_ADMIN_EMAIL=a@b.co' 'DEVMS_COMPANY=X' 'DEVMS_COMPANY_SLUG=acme'
offplan="$(PATH="$SH:$PATH" DEVMS_FORCE_OS=ubuntu:24.04:amd64 DEVMS_HOME="$D/home2" bash "$HERE/../devms.sh" --dry-run --config "$D/c.conf" install --offline "$D/bundle" 2>&1)"; rc=$?
eq "offline + DEVMS_DOMAIN=test exits 2" "$rc" 2
has "offline + test explained" "$offplan" "needs public DNS"
# explicit ClamAV on without a snapshot is refused, with the way out
lan_conf 'DEVMS_LAN_IP=192.168.1.20' 'DEVMS_CLAMAV=on'
offplan="$(PATH="$SH:$PATH" DEVMS_FORCE_OS=ubuntu:24.04:amd64 DEVMS_HOME="$D/home2" bash "$HERE/../devms.sh" --dry-run --config "$D/c.conf" install --offline "$D/bundle" 2>&1)"
has "clamav on without snapshot: refused" "$offplan" "--with-clamav-db"
has "clamav on without snapshot: or switch off" "$offplan" "DEVMS_CLAMAV=off"
mkdir -p "$D/bundle/clamav-db"; : >"$D/bundle/clamav-db/main.cvd"; : >"$D/bundle/clamav-db/daily.cvd"
offplan="$(PATH="$SH:$PATH" DEVMS_FORCE_OS=ubuntu:24.04:amd64 DEVMS_HOME="$D/home2" bash "$HERE/../devms.sh" --dry-run --config "$D/c.conf" install --offline "$D/bundle" 2>&1)"
has "clamav snapshot used" "$offplan" "copy $D/bundle/clamav-db/* to"
hasnt "clamav on with snapshot: no refusal" "$offplan" "--with-clamav-db"
# an internet-mode dry run is unchanged: it still pulls
write_conf 'DEVMS_DOMAIN=dms.example.com' 'DEVMS_ADMIN_EMAIL=a@b.co' 'DEVMS_COMPANY=Acme' 'DEVMS_COMPANY_SLUG=acme'
plan="$(DEVMS_HOME="$D/home3" bash "$HERE/../devms.sh" --dry-run --skip-checks --config "$D/c.conf" install 2>&1)"
has "internet plan still pulls" "$plan" "[dry-run] compose pull"
hasnt "internet plan is not lan" "$plan" "LAN mode"

# ---- access summary ---------------------------------------------------------------------------------------------
conf_defaults
CONF[DEVMS_COMPANY]="Acme"; CONF[DEVMS_COMPANY_SLUG]=acme; CONF[DEVMS_ADMIN_EMAIL]=boss@acme.co; CONF[DEVMS_LAN_IP]=192.168.1.20
acc="$(render_access_info dms.internal lan off)"
has "access: app url" "$acc" "https://acme.dms.internal"
has "access: admin console" "$acc" "https://auth.dms.internal/admin/"
has "access: s3" "$acc" "https://s3.dms.internal"
has "access: admin email" "$acc" "boss@acme.co"
has "access: reset command" "$acc" "sudo devms user reset-admin"
has "access: email off" "$acc" "E-mail is OFF"
has "access: set-password" "$acc" "sudo devms user set-password <email>"
has "access: hosts line" "$acc" "192.168.1.20 acme.dms.internal auth.dms.internal platform.dms.internal s3.dms.internal"
has "access: platform off" "$acc" "Platform       : off"
CONF[DEVMS_SMTP_URL]="smtp://u:secretpw@mail.example.com:587"; CONF[DEVMS_HTTPS_PORT]=8443
acc="$(render_access_info dms.example.com domain on devms)"
has "access: port suffix" "$acc" "https://platform.dms.example.com:8443"
has "access: windows commands" "$acc" '.\devms.ps1 user reset-admin'
hasnt "access: smtp on" "$acc" "E-mail is OFF"
hasnt "access: no smtp password" "$acc" "secretpw"
hasnt "access: no hosts line in domain mode" "$acc" "hosts file"
acc="$(render_access_info dms.internal lan off devms)"
has "access: windows client folder" "$acc" '%ProgramData%\devms\devms-client'

# ---- users ------------------------------------------------------------------------------------------------------
pw="$(gen_password)"
eq "password length" "${#pw}" 16
t "password classes" bash -c '[[ $1 =~ [A-Z] && $1 =~ [a-z] && $1 =~ [0-9] && $1 != *[0O1lI]* ]]' _ "$pw"
no "passwords differ" test "$pw" = "$(gen_password)"
eq "json escape" "$(json_escape 'a"b\c')" 'a\"b\\c'
users='[ {
  "id" : "11-aa",
  "username" : "boss@acme.co",
  "enabled" : true,
  "email" : "boss@acme.co",
  "access" : { "manage" : true, "email" : "nested@x.co" },
  "requiredActions" : [ "UPDATE_PASSWORD", "CONFIGURE_TOTP" ]
}, {
  "id" : "22-bb",
  "username" : "odd \"name\" {x}",
  "enabled" : false,
  "requiredActions" : [ ]
} ]'
tsv="$(kc_users_tsv <<<"$users")"
eq "users tsv 1" "$(sed -n 1p <<<"$tsv")" "$(printf '11-aa\tboss@acme.co\ttrue\tUPDATE_PASSWORD,CONFIGURE_TOTP')"
eq "users tsv 2" "$(sed -n 2p <<<"$tsv")" "$(printf '22-bb\todd "name" {x}\tfalse\t')"
eq "users tsv empty" "$(kc_users_tsv <<<'[ ]')" ""

# user commands against a fake docker: it records its arguments and the script it receives on stdin
UH="$D/uhome"; mkdir -p "$UH/bin"
cat >"$UH/bin/docker" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$FAKE/args"
in="$(cat)"; printf '%s\n----\n' "$in" >>"$FAKE/stdin"
case "$in" in
  *credentials\"*) printf '@@11-aa\n[ { "type" : "password" } ]\n@@22-bb\n[ ]\n' ;;
  *"get users "*) printf '%s\n' "$USERS" ;;
esac
EOF
chmod +x "$UH/bin/docker"
printf '%s\n' 'DEVMS_DOMAIN=dms.internal' 'DEVMS_ADMIN_EMAIL=boss@acme.co' 'DEVMS_COMPANY=Acme' 'DEVMS_COMPANY_SLUG=acme' 'DEVMS_NETWORK=lan' >"$UH/devms.conf"
printf 'DEVMS_BASE_DOMAIN=dms.internal\nDEVMS_MODE=lan\n' >"$UH/state.env"
# need_root is bypassed by sourcing the script and replacing the function
devms_user() { FAKE="$UH" USERS="$users" PATH="$UH/bin:$PATH" DEVMS_HOME="$UH" bash -c 'source "$1"; need_root() { :; }; shift; main "$@"' _ "$HERE/../devms.sh" user "$@" 2>&1; }
out="$(devms_user list)"; rc=$?
eq "user list succeeds" "$rc" 0
has "user list: has password" "$out" "boss@acme.co                             yes      yes       UPDATE_PASSWORD,CONFIGURE_TOTP"
has "user list: no password" "$out" "no       no        -"
: >"$UH/stdin"; : >"$UH/args"
out="$(devms_user reset-admin)"; rc=$?
eq "reset-admin succeeds" "$rc" 0
new="$(sed -n 's/^  password : \([A-Za-z0-9]*\).*/\1/p' <<<"$out")"
eq "reset-admin prints a password" "${#new}" 16
sent="$(cat "$UH/stdin")"
has "reset-admin: temporary" "$sent" '"temporary":true'
has "reset-admin: password sent on stdin" "$sent" "$new"
hasnt "no password in the docker arguments" "$(cat "$UH/args")" "$new"
hasnt "audit log has no password" "$(cat "$UH/logs/user.log")" "$new"
has "audit log records the action" "$(cat "$UH/logs/user.log")" "set-password boss@acme.co temporary"
: >"$UH/stdin"
out="$(printf 'My-Own-Passw0rd\r\n' | devms_user set-password BOSS@acme.co --permanent --password-stdin)"; rc=$?
eq "set-password --permanent succeeds" "$rc" 0
sent="$(cat "$UH/stdin")"
has "permanent" "$sent" '"value":"My-Own-Passw0rd","temporary":false'
has "permanent drops only UPDATE_PASSWORD" "$sent" "requiredActions=[\"CONFIGURE_TOTP\"]"
hasnt "a given password is not echoed" "$out" "My-Own-Passw0rd"
out="$(devms_user set-password nobody@acme.co)"; rc=$?
eq "unknown user fails" "$rc" 1
has "unknown user explained" "$out" "no user nobody@acme.co"
hasnt "unknown user: no generic failure" "$out" "a step failed"
out="$(devms_user set-password 'x;rm -rf /@a.co')"; eq "bad e-mail rejected" "$?" 1
out="$(devms_user add a@b.co)"; has "unknown subcommand shows usage" "$out" "usage: devms user"

# ---- OCR models -------------------------------------------------------------------------------------------------
conf_defaults
eq "ocr default" "${CONF[DEVMS_OCR_MODELS]}" fast
hasnt "fast: no TESSDATA_PREFIX" "$(render_ocr_env fast)" "TESSDATA_PREFIX="
has "best: TESSDATA_PREFIX" "$(render_ocr_env best)" "TESSDATA_PREFIX=/opt/tessdata-best"
write_conf 'DEVMS_DOMAIN=dms.example.com' 'DEVMS_ADMIN_EMAIL=a@b.co' 'DEVMS_COMPANY=Acme' 'DEVMS_COMPANY_SLUG=acme' 'DEVMS_OCR_MODELS=good'
out="$(DEVMS_HOME="$D/ocrhome" bash "$HERE/../devms.sh" --dry-run --skip-checks --config "$D/c.conf" install 2>&1)"; eq "ocr: bad value exits 2" "$?" 2
has "ocr: bad value explained" "$out" "must be fast or best"
write_conf 'DEVMS_DOMAIN=dms.example.com' 'DEVMS_ADMIN_EMAIL=a@b.co' 'DEVMS_COMPANY=Acme' 'DEVMS_COMPANY_SLUG=acme' 'DEVMS_OCR_MODELS=best'
out="$(DEVMS_HOME="$D/ocrhome" bash "$HERE/../devms.sh" --dry-run --skip-checks --config "$D/c.conf" install 2>&1)"
has "ocr: online plan downloads" "$out" "download eng ara fas urd fra osd"
t "ocr: dry run wrote nothing" test ! -e "$D/ocrhome/ocr"

OFFLINE_FILES="$(printf 'MANIFEST.txt\nimages/devms-images.tar\n')"
has "bundle without best models" "$(offline_problems ubuntu-24.04-amd64 0 1 0 "" 1)" "ocr/tessdata_best/urd.traineddata"
hasnt "fast needs no models" "$(offline_problems ubuntu-24.04-amd64 0 1 0 "" 0)" "tessdata"

# fetch from a bundle, verified against MANIFEST.txt
OB="$D/ocrbundle"; mkdir -p "$OB/ocr/tessdata_best"; echo "devms-offline-bundle: 1" >"$OB/MANIFEST.txt"
for l in eng ara fas urd fra osd; do echo "model $l" >"$OB/ocr/tessdata_best/$l.traineddata"; (cd "$OB" && sha256sum "ocr/tessdata_best/$l.traineddata" | tr -d '*') >>"$OB/MANIFEST.txt"; done
sed -i 's/ \{1,2\}ocr/  ocr/' "$OB/MANIFEST.txt"
ocr_fetch() { (HOME_DIR="$D/ocrinst" OFFLINE_ACTIVE=1 OFFLINE_DIR="$OB" OPT_DRY=0; tessdata_fetch) 2>&1; }
out="$(ocr_fetch)"; eq "ocr fetch from bundle" "$?" 0
t "ocr files verified" bash -c 'cd "$1" && sha256sum -c SHA256SUMS' _ "$D/ocrinst/ocr/tessdata-best"
has "ocr second fetch reuses" "$(ocr_fetch)" "already present"
echo tampered >"$D/ocrinst/ocr/tessdata-best/ara.traineddata"; echo tampered >"$OB/ocr/tessdata_best/ara.traineddata"
out="$(ocr_fetch)"; eq "damaged model refused" "$?" 1
has "damaged model explained" "$out" "does not match MANIFEST.txt"

# the switch command, against a fake docker
OH="$D/ocrcmd"; mkdir -p "$OH/bin" "$OH/ocr"
cp "$UH/devms.conf" "$OH/"; cp "$UH/state.env" "$OH/"; cp "$HERE/../compose.yml" "$OH/"
cat >"$OH/bin/docker" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$FAKE/args"
case "$*" in
  *"ps -a -q imaging"* | *"ps -q imaging"*) echo abc123 ;;
  inspect*) echo "running healthy" ;;
  *"--list-langs"*) printf 'List of available languages in "/usr/share/tessdata/" (6):\nara\neng\nfas\nfra\nosd\nurd\n' ;;
esac
EOF
chmod +x "$OH/bin/docker"
ocr_cmd() { FAKE="$OH" PATH="$OH/bin:$PATH" DEVMS_HOME="$OH" bash -c 'source "$1"; need_root() { :; }; wait_service() { :; }; shift; main "$@"' _ "$HERE/../devms.sh" ocr-models "$@" 2>&1; }
out="$(ocr_cmd fast)"; eq "ocr-models fast" "$?" 0
has "ocr-models re-creates imaging only" "$(cat "$OH/args")" "up -d --no-deps --force-recreate imaging"
has "ocr-models reports the set" "$out" "OCR models: fast (eng ara fas urd fra osd)"
out="$(ocr_cmd turbo)"; eq "ocr-models bad argument" "$?" 1


# document purge / empty-trash against the same fake docker
devms_doc() { FAKE="$UH" USERS="$users" PATH="$UH/bin:$PATH" DEVMS_HOME="$UH" bash -c 'source "$1"; need_root() { :; }; shift; main "$@"' _ "$HERE/../devms.sh" document "$@" </dev/null 2>&1; }
DID=0b6f3c1e-2a4d-4c8e-9f10-123456789abc
: >"$UH/args"
out="$(devms_doc purge "$DID" --confirm-name 'Contrat 2024.pdf' --gc-now --yes)"; rc=$?
eq "document purge succeeds" "$rc" 0
args="$(cat "$UH/args")"
has "purge runs the CLI in the api image" "$args" "run --rm --no-deps -T api node dist/cli/devms-purge.js --tenant acme --document $DID --confirm-name Contrat 2024.pdf --gc-now"
has "purge is logged" "$(cat "$UH/logs/document.log")" "document purge $DID"
: >"$UH/args"
out="$(devms_doc empty-trash --older-than-days 30 --yes)"; rc=$?
eq "empty-trash succeeds" "$rc" 0
has "empty-trash passes the age" "$(cat "$UH/args")" "devms-purge.js --tenant acme --empty-trash --older-than-days 30"
hasnt "no --gc-now unless asked" "$(cat "$UH/args")" "--gc-now"
has "empty-trash says when files leave storage" "$out" "add --gc-now to free the disk at once"
: >"$UH/args"
out="$(devms_doc purge not-an-id --yes)"; eq "purge rejects a bad id" "$?" 1
out="$(devms_doc empty-trash --older-than-days 3x --yes)"; eq "empty-trash rejects a bad age" "$?" 1
out="$(devms_doc purge "$DID")"; eq "purge without a name and without a terminal is cancelled" "$?" 1
has "cancelled message" "$out" "nothing was deleted"
out="$(devms_doc wipe)"; eq "unknown document subcommand" "$?" 1
eq "nothing ran for refused commands" "$(cat "$UH/args")" ""
out="$(devms_doc purge "$DID" --dry-run)"; eq "purge --dry-run" "$?" 0
has "dry-run shows the CLI call" "$out" "[dry-run] node dist/cli/devms-purge.js --tenant acme --document $DID"

echo "devms.sh tests: $PASS passed, $FAIL failed"
((FAIL == 0))
