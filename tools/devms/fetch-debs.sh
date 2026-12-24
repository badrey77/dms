#!/bin/sh
# Runs INSIDE a throwaway ubuntu:24.04 / debian:12 container (see save-images.mjs --offline): downloads Docker Engine, the
# compose and buildx plugins and containerd with every dependency a minimal system of that OS lacks, plus openssl, curl,
# ca-certificates and gnupg, into /out. Usage: fetch-debs.sh ubuntu|debian
set -eu
ID="${1:?usage: fetch-debs.sh ubuntu|debian}"
export DEBIAN_FRONTEND=noninteractive
# Keep every downloaded .deb (the base images delete them after install).
rm -f /etc/apt/apt.conf.d/docker-clean
echo 'APT::Keep-Downloaded-Packages "true";' >/etc/apt/apt.conf.d/99keep
apt-get update -qq
# Tools a minimal OS may lack: installed here (needed to add Docker's repository) and therefore kept in the cache.
apt-get install -y -qq ca-certificates curl gnupg openssl >/dev/null
install -m 0755 -d /etc/apt/keyrings
curl -fsSL "https://download.docker.com/linux/$ID/gpg" -o /etc/apt/keyrings/docker.asc
chmod a+r /etc/apt/keyrings/docker.asc
# shellcheck disable=SC1091
. /etc/os-release
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/$ID $VERSION_CODENAME stable" >/etc/apt/sources.list.d/docker.list
apt-get update -qq
apt-get install -y -qq --download-only docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin >/dev/null
cp /var/cache/apt/archives/*.deb /out/
find /out -name "*.deb" | wc -l
