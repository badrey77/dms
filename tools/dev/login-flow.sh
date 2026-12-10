#!/usr/bin/env bash
# Drive the BFF login (Authorization Code + PKCE through Keycloak) with curl, like a browser would.
# usage: tools/dev/login-flow.sh <tenant-host:port> <username> <password> [idp-alias]
#   e.g. tools/dev/login-flow.sh acme.localhost:3000 alice demo
#        tools/dev/login-flow.sh globex.localhost:3000 gina demo globex-sso
# Prints the cookie jar path; then e.g.: curl -b <jar> http://acme.localhost:3000/api/v1/me
set -euo pipefail
HOSTPORT=$1 USERNAME=$2 PASSWORD=$3 IDP=${4:-}
JAR=$(mktemp)
RESOLVE=(--resolve "${HOSTPORT}:127.0.0.1" --resolve "auth.localhost:8180:127.0.0.1")
# Keycloak marks its cookies Secure even over http; browsers accept that on *.localhost, curl does not:
# clear the jar's secure column after every call.
kc_curl() {
  local rc=0
  curl -s "${RESOLVE[@]}" -c "$JAR" -b "$JAR" "$@" || rc=$?
  awk 'BEGIN { FS = OFS = "\t" } NF >= 7 { $4 = "FALSE" } { print }' "$JAR" > "$JAR.tmp" && mv "$JAR.tmp" "$JAR"
  return $rc
}
C=(kc_curl)

form_action() { grep -o 'action="[^"]*"' | head -1 | sed 's/action="//; s/"$//; s/&amp;/\&/g'; }

# 1. /auth/login → Keycloak authorization endpoint
AUTH_URL=$("${C[@]}" -o /dev/null -w '%{redirect_url}' "http://${HOSTPORT}/auth/login?returnTo=/")
PAGE=$("${C[@]}" "$AUTH_URL")
if [ -n "$IDP" ]; then
  # 2a. brokered: follow the IdP button to the corporate realm's login page
  BROKER=$(echo "$PAGE" | grep -o "href=\"[^\"]*broker/${IDP}/login[^\"]*\"" | head -1 | sed 's/href="//; s/"$//; s/&amp;/\&/g')
  [ -n "$BROKER" ] || { echo "IdP button ${IDP} not found" >&2; exit 1; }
  case "$BROKER" in http*) ;; *) BROKER="http://auth.localhost:8180${BROKER}" ;; esac
  PAGE=$("${C[@]}" -L "$BROKER")
fi
ACTION=$(echo "$PAGE" | form_action)
[ -n "$ACTION" ] || { echo "login form not found" >&2; exit 1; }
# 3. post credentials; follow redirects (broker endpoint, first-broker-login, …) until our callback
NEXT=$("${C[@]}" -o /tmp/login-last.html -w '%{redirect_url}' --data-urlencode "username=${USERNAME}" --data-urlencode "password=${PASSWORD}" "$ACTION")
for _ in 1 2 3 4 5 6 7 8; do
  [ -z "$NEXT" ] && break
  case "$NEXT" in "http://${HOSTPORT}/auth/callback"*) break ;; esac
  NEXT=$("${C[@]}" -o /tmp/login-last.html -w '%{redirect_url}' "$NEXT")
done
case "$NEXT" in "http://${HOSTPORT}/auth/callback"*) ;; *) echo "did not reach the callback; last page in /tmp/login-last.html" >&2; exit 1 ;; esac
# 4. callback → session cookie
"${C[@]}" -o /dev/null -w 'callback: %{http_code} → %{redirect_url}\n' "$NEXT" >&2
echo "$JAR"
