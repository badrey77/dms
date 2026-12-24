#!/bin/sh
# Runs INSIDE a throwaway ubuntu:24.04 / debian:12 container (see save-images.mjs --offline): downloads Docker Engine, the
# compose and buildx plugins and containerd, plus openssl and curl, with their COMPLETE dependency closure (libc6 included)
# into /out, and writes /out/Packages so devms.sh can use /out as a local apt repository. Usage: fetch-debs.sh ubuntu|debian
#
# Why the whole closure: a dependency already present in this container (libsystemd0, gpgv...) would otherwise be left out,
# and a server installed from an older point release has an older copy of it that the newer packages refuse
# ("Depends: libsystemd0 (= 255.4-1ubuntu8.19) but 8.17 is to be installed"). With the closure in a local repository, apt on
# the server keeps what it has when it is recent enough and upgrades from the bundle what is too old.
set -eu
ID="${1:?usage: fetch-debs.sh ubuntu|debian}"
PKGS="docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin openssl curl ca-certificates"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
# Tools needed here to add Docker's repository and to index /out (not part of the bundle).
apt-get install -y -qq --no-install-recommends ca-certificates curl gnupg apt-utils >/dev/null
install -m 0755 -d /etc/apt/keyrings
curl -fsSL "https://download.docker.com/linux/$ID/gpg" -o /etc/apt/keyrings/docker.asc
chmod a+r /etc/apt/keyrings/docker.asc
# shellcheck disable=SC1091
. /etc/os-release
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/$ID $VERSION_CODENAME stable" >/etc/apt/sources.list.d/docker.list
apt-get update -qq
# An empty dpkg status: apt resolves as for a system with nothing installed, so it downloads every dependency (one
# consistent choice per alternative), straight into /out.
: >/tmp/empty-status
mkdir -p /out/partial
# shellcheck disable=SC2086
apt-get install -y -qq --download-only --no-install-recommends -o Dir::State::status=/tmp/empty-status \
  -o Dir::Cache::archives=/out/ $PKGS >/dev/null
rm -rf /out/partial /out/lock
cd /out && apt-ftparchive packages . >Packages
find /out -name "*.deb" | wc -l
