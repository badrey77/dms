# devMS: a small DMS in one command

devMS installs a smaller but functional, production-grade DMS on a single server for **testing or a small business**: one
company, HTTPS, backups, restart at boot. It is the DevStack of this DMS: you write a 4-line config file, run one script.

| | |
|---|---|
| Linux | `deploy/devms/devms.sh` (Ubuntu 24.04 or Debian 12, as root) |
| Windows | `deploy/devms/devms.ps1` (Windows 10 21H2+, 11, Server 2022/2025; WSL2 underneath) |
| Config | `devms.conf` (same file on both), sample: `devms.conf.example` |
| Installed to | `/opt/devms` (config, `secrets.env`, logs); data in `DEVMS_DATA_DIR` (default `/opt/devms/data`) |

What runs: web, api, worker, PostgreSQL, MinIO, Keycloak (production mode), imaging (OCR: English, optional Arabic),
Gotenberg, optional ClamAV, and **Caddy** in front (HTTPS, Let's Encrypt). Not installed: mail catchers, demo data, dev clock,
build tools. The platform console (operator UI) is installed but **off** until you run `devms platform on`.

## Quick start (Linux)

```bash
# 1. get the bundle (or use a checkout of the repository: deploy/devms)
cp devms.conf.example devms.conf
$EDITOR devms.conf          # 4 required keys: DEVMS_DOMAIN, DEVMS_ADMIN_EMAIL, DEVMS_COMPANY, DEVMS_COMPANY_SLUG
sudo ./devms.sh install     # add --dry-run first to see the plan, --yes for non-interactive runs
```

At the end it prints the company URL and the admin's **one-time password** (shown once, never stored). You are asked to
choose a new password at first sign-in. Everything else (database passwords, Keycloak admin, session keys, platform operator)
is generated randomly into `/opt/devms/secrets.env` (root only). There are no default passwords anywhere.

Images-only offline or private-registry installs (Docker must be installable, see "Offline install" for a server with no internet at all):

```bash
node tools/devms/save-images.mjs --version 1.0.0          # on a machine with Docker + the repository
#   -> .tmp/devms/devms-images.tar (docker save) and devms-bundle.tar.gz (deploy/devms + assets)
tar xzf devms-bundle.tar.gz && cd devms && cp devms.conf.example devms.conf && $EDITOR devms.conf
sudo bash devms.sh install --images ../devms-images.tar
```

For a private registry set `DEVMS_REGISTRY` and `DEVMS_REGISTRY_TOKEN`.

## Quick start (Windows)

From an **elevated** PowerShell, in the folder with `devms.ps1` and `devms.conf`:

```powershell
.\devms.ps1 install -DryRun        # the plan and the read-only checks
.\devms.ps1 doctor                 # read-only: virtualization and WSL (no administrator needed)
.\devms.ps1 install                # installs WSL if needed; may ask for ONE reboot, then continues by itself
```

It creates a dedicated WSL2 distro `devms` (Ubuntu 24.04 official root filesystem, SHA256-checked, `-DistroName` to change the
name), runs Docker Engine inside it (not Docker Desktop), enables systemd, and runs `devms.sh` there. On the Windows side it
adds port forwarding (`netsh interface portproxy`, refreshed at boot) or uses mirrored networking, Windows Firewall rules for
the two ports, and a scheduled task that starts the distro at boot and keeps it alive.

Rules it follows: it never runs `wsl --shutdown` (that would stop your other distros and Docker Desktop; it only uses
`wsl --terminate devms`); it never edits `%UserProfile%\.wslconfig` unless you pass `-ConfigureWslNetworking` (Windows 11
22H2+: mirrored networking, affects every distro, takes effect after you restart WSL yourself). If Docker Desktop or IIS holds
port 80/443 the install stops and tells you which process it is. The scheduled task runs under the account that installed
(WSL distros belong to a Windows user). WSL2 gives a distro 50% of the host RAM by default: use a 16 GB host, or set `memory=`
in `.wslconfig`.

All other commands take the same names: `.\devms.ps1 status`, `logs`, `backup`, ... (they run `devms` inside the distro).

### WSL installer

The install looks at `wsl --version`. If it works, WSL is left as it is. If there is no `wsl.exe`, or only the one built into
Windows (no `--version`), the script enables the two Windows features and installs the WSL package:

* online: `wsl --install --no-distribution`, then `wsl --update --web-download` if that fails;
* offline: `msiexec /i wsl.<version>.<x64|arm64>.msi /qn /norestart` with the installer of the bundle, after checking its
  SHA256 (exit codes 3010 and 1641 mean "reboot needed").

Installing WSL restarts it: running distros and Docker Desktop are stopped by Windows at that moment (the script warns).

### Virtualization doctor

`.\devms.ps1 doctor` changes nothing and reports: virtualization in the BIOS/UEFI, whether a hypervisor runs, the boot setting
`hypervisorlaunchtype`, the Host Compute Service (`vmcompute`), the two Windows features, and whether Windows is itself a
virtual machine (with the nested virtualization setting to change on Hyper-V, VMware, VirtualBox or Proxmox). Some values need
an administrator PowerShell. Verdicts: `ok`, `needs-reboot`, `fixable`, `blocking` (exit code 0 only for `ok`).

The install runs the same checks. What is `fixable` beyond enabling features is repaired only with your consent:
`.\devms.ps1 install -FixVirtualization` (`bcdedit /set hypervisorlaunchtype auto`, start `vmcompute`), usually followed by
a reboot. When `wsl --import` fails, the message of WSL is shown with what to do about its error code, and a half-created
distro is removed.

### Resume after a reboot

When Windows needs a reboot, the script registers a one-shot task `devMS (devms) resume` and asks `Reboot now? [y/N]`
(`-Reboot`: yes without asking). At your next sign-in a window opens and runs the same command again (same options, absolute
paths); the task removes itself first. Sign in with the same account; keep the folder (or USB drive) with the script and the
bundle where it is. `-NoResume` keeps the old behaviour: stop with exit code 3 and re-run by hand. `DEVMS_*` environment
variables set only in your console are not carried over (use `devms.conf`).

## DNS and hostnames

With `DEVMS_DOMAIN=dms.example.com` and slug `acme`:

| Name | Purpose |
|---|---|
| `acme.dms.example.com` | the company workspace |
| `auth.dms.example.com` | sign-in (Keycloak) |
| `s3.dms.example.com` | object storage, used by the browser for uploads/downloads (presigned URLs) |
| `platform.dms.example.com` | platform console, only after `devms platform on` |

Create four A records to the server's public address, or one wildcard `*.dms.example.com`. Ports 80 and 443 must reach the
server (Let's Encrypt HTTP-01; certificates are requested on demand, per hostname, and only for names the API says exist, so
no wildcard certificate/DNS-01 is needed). Behind a NAT/router, forward 80 and 443. If you change `DEVMS_HTTP_PORT`/`DEVMS_HTTPS_PORT`,
URLs carry `:port` and Let's Encrypt still needs port 80 to reach Caddy's HTTP port (forward 80 to it).

## Test mode (no DNS, no public address)

`DEVMS_DOMAIN=test` uses names such as `acme.192-168-1-20.nip.io` (nip.io resolves them to the embedded IP; set
`DEVMS_TEST_IP` to override the detected address). The script generates its own certificate authority and a wildcard certificate;
browsers will warn until you trust `/opt/devms/certs/ca.crt` (the install prints the commands for Linux, macOS, Windows, Firefox).
On Windows, test mode uses the Windows host's LAN IP and prints the `certutil` command. If you run `devms.sh` yourself in a
WSL2 distro in NAT mode (not through `devms.ps1`), it picks `127.0.0.1` (`acme.127-0-0-1.nip.io`): the distro's own address
changes at every WSL restart, while Windows forwards localhost ports into WSL, so only that Windows machine can reach it. Set
`DEVMS_TEST_IP` to the Windows LAN IP and add port forwarding yourself for LAN access, and keep the distro running (WSL stops
an idle distro; `devms.ps1` installs a scheduled task for that).

## Offline install

For a server with **no internet at all**: no Docker apt repository, no image pulls, no Let's Encrypt, no public DNS, no
public-IP lookup. Everything comes from one bundle built on a connected machine (with Docker, Node and this repository):

```bash
node tools/devms/save-images.mjs --offline --version 1.0.0 [--arch amd64] [--with-clamav-db] [--keep-dir] [--no-build]
#   -> .tmp/devms/devms-offline-1.0.0.tar
```

| In the bundle | What it is for |
|---|---|
| `MANIFEST.txt` | versions (`devms-version`, `arch`, Docker packages per OS) and the SHA256 of every file (its hash lines are `sha256sum -c` compatible) |
| `images/devms-images.tar` | the application images and the pinned third-party images (including dnsmasq) |
| `devms/` | `devms.sh`, `devms.ps1`, `compose.yml`, templates, the Keycloak theme and MinIO bootstrap files |
| `debs/ubuntu-24.04-<arch>/`, `debs/debian-12-<arch>/` | Docker Engine, compose plugin, containerd, buildx, openssl, curl, ca-certificates **and their complete dependency closure** (libc6 included), with a `Packages` index: a local apt repository (fetched in throwaway `ubuntu:24.04` / `debian:12` containers with an empty dpkg status, so nothing the container already has is left out: `tools/devms/fetch-debs.sh`) |
| `windows/ubuntu-24.04.N-wsl-<arch>.wsl` + `.sha256` | the WSL root filesystem for `devms.ps1` (downloaded once into `<out>/cache/` and reused by later builds while its SHA256 matches) |
| `windows/wsl.<version>.<x64\|arm64>.msi` + `.sha256` | the latest WSL installer from github.com/microsoft/WSL, used only on a machine without WSL (about 350 MB) |
| `ocr/tessdata_best/` | the tessdata_best OCR models (about 55 MB), used with `DEVMS_OCR_MODELS=best` |
| `clamav-db/` | optional (`--with-clamav-db`): a ClamAV signature snapshot |

Linux (copy the `.tar` to the server, any medium):

```bash
tar xf devms-offline-1.0.0.tar && cd devms-offline-1.0.0/devms
cp devms.conf.example devms.conf && $EDITOR devms.conf      # DEVMS_DOMAIN=dms.internal (a private name, see LAN mode)
sudo bash devms.sh install --dry-run --offline ..           # the plan: no network action at all
sudo bash devms.sh install --offline ..                     # or just `install`: the bundle root next to devms/ (or ./offline/) is detected
sudo devms upgrade --offline /path/to/devms-offline-1.0.1   # later: backup, load the newer images, migrate (run it from the new bundle's devms/)
```

`--offline` takes a bundle folder or the `.tar` itself (extracted to `/var/tmp`, removed at the end). The installer installs Docker
from the bundle's `debs/<os>-<arch>/` used as the only apt source (a `file:` repository with its own lists directory: the
system's sources and lists are not touched). apt keeps a library the server already has when it is recent enough and upgrades it
from the bundle when the new packages need a newer one (a server installed from an older point release). It loads the images from the bundle, never pulls and
never calls the network. If the bundle lacks something for this OS or architecture the install stops before changing anything and
names the missing piece (for example `debs/debian-12-amd64/docker-ce_*.deb`). Offline implies `DEVMS_NETWORK=lan` unless you set it.
With `DEVMS_VERSION=latest` the bundle's own version is installed.

Windows: extract the `.tar` (`tar -xf`), then from an elevated PowerShell `.\devms\devms.ps1 install -Offline <bundle folder>` (also
detected when the bundle root is the parent of `devms\`). The root filesystem is taken from the bundle and verified by SHA256,
`wsl --update` is not run, nothing is downloaded (`-DryRun` shows it). When WSL is not installed, it comes from the bundle's
`.msi` (see "WSL installer"). `upgrade -Offline <extracted newer bundle>` works the same way.

**ClamAV offline**: with `DEVMS_CLAMAV=on` the bundled snapshot is copied to `<data>/clamav` and freshclam updates are switched off
(`CLAMAV_NO_FRESHCLAMD`). Without a snapshot an explicit `DEVMS_CLAMAV=on` is refused with the way out (`--with-clamav-db`, or
`DEVMS_CLAMAV=off`), and `auto` falls back to off with a warning. Signatures age: rebuild the bundle and `upgrade --offline` to refresh them.

## LAN mode

`DEVMS_NETWORK=lan` is for a private network with no public DNS and no Let's Encrypt (implied by an offline install):

* `DEVMS_DOMAIN` is a private name, recommended **`dms.internal`** (the IETF-reserved `.internal`; `.lan`, `.home.arpa`, `.corp`... also work).
  **`.local` is rejected** (mDNS: Bonjour/Avahi answer it and break resolution). A public suffix (`.com`...) only warns, and `test` is
  refused (it needs nip.io, i.e. public DNS).
* Certificates come from the script's own CA and a wildcard `*.dms.internal` certificate (the test-mode code): the clients must trust `ca.crt`.
* `DEVMS_LAN_IP` is the address the clients use (default: the primary private IPv4, printed). On Windows it is the host's LAN address.
* `DEVMS_LAN_DNS` chooses how clients resolve the four names (company, `auth`, `platform`, `s3`):
  * `hosts` (default): the install prints the exact line and writes it to `/opt/devms/client/hosts.txt`:
    `192.168.1.20 acme.dms.internal auth.dms.internal platform.dms.internal s3.dms.internal`
    for `C:\Windows\System32\drivers\etc\hosts` (Windows) or `/etc/hosts` (Linux/macOS). A hosts file has no wildcard, hence four names.
  * `dnsmasq`: a small container (`dockurr/dnsmasq`, pinned) answers `*.dms.internal` with the LAN address, **bound to that address on port 53 only**
    (Ubuntu's systemd-resolved keeps `127.0.0.53:53` and is not touched; preflight fails if something else holds port 53 on that address). Point
    the clients, or the router's DHCP, at the server's address; other names are forwarded to the server's own resolvers (with none reachable they time out). No extra container
    capability (NET_ADMIN is only for DHCP, which is not used). Linux only: WSL2
    port forwarding is TCP only, so `devms.ps1` refuses `dnsmasq`.

Client setup: copy `/opt/devms/client/` (Windows: `%ProgramData%\devms\devms-client\`) to every PC and run, as administrator/root,
`trust-ca-windows.ps1 [-AddHosts]` or `sudo ./trust-ca-linux.sh [--add-hosts]` (imports `ca.crt` into the system root store, and adds the
hosts line on request). macOS: `sudo security add-trusted-cert ...`; Firefox has its own store (Import `ca.crt`); `README-clients.txt`
repeats all of this with the server's real values. `devms.ps1` touches the Windows server's own hosts file only with
`-AddHostsEntries` and its certificate store only with `-TrustCA` (never by default; `uninstall` removes its hosts block and the CA it imported, by thumbprint).
Windows `curl.exe` (Schannel) fails on a private CA it cannot check for revocation: use `curl.exe --ssl-revoke-best-effort`;
browsers and PowerShell accept the trusted CA as is.

## Commands

```
devms.sh install [--images FILE] [--config FILE]   install / repair / re-run safely (never regenerates secrets)
devms status | logs [service] | start | stop
devms upgrade [version]    backup, pull (or --images), migrate, restart
devms backup | restore <file>
devms platform on|off
devms info                 addresses, admin e-mail, client setup (also /opt/devms/ACCESS.txt)
devms user list | user set-password <email> [--temporary|--permanent] [--password-stdin] | user reset-admin
devms ocr-models fast|best [--offline BUNDLE]   OCR quality (see "OCR models")
devms uninstall [--purge]  keeps your data unless --purge
devms version | help
Options: --yes  --dry-run  --skip-checks  --no-backup  --config FILE  --images FILE  --offline [BUNDLE]
```

### Access summary

At the end of `install`, and with `devms info` (`.\devms.ps1 info`), you get the addresses (application, sign-in, admin
console, platform, `s3`), the administrator's e-mail, what each computer needs in LAN/test mode, how to add users and the
everyday commands. It is kept in `/opt/devms/ACCESS.txt`; on Windows also on the Desktop (`devMS access.txt`) and in
`%ProgramData%\devms\devms-access.txt`. It contains **no password**.

### Users and passwords

Invite people in the application (Administration, Users). With e-mail off (`DEVMS_SMTP_URL` empty, the default offline) they
get no "set your password" message:

```bash
devms user list                            # enabled, has a password, pending actions
devms user set-password jane@acme.com      # prints a temporary password once; she changes it at first sign-in
devms user reset-admin                     # new one-time password for DEVMS_ADMIN_EMAIL
echo 'Long-Passw0rd' | devms user set-password jane@acme.com --permanent --password-stdin
```

On Windows: `.\devms.ps1 user ...` (with `--password-stdin` it asks for the password without showing it). The commands use
Keycloak's `kcadm.sh` inside its container; each password change is recorded (without the password) in `/opt/devms/logs/user.log`.

`install` is idempotent: re-running it repairs, applies a changed `devms.conf`, and upgrades if `DEVMS_VERSION` changed.
With `--images` and `DEVMS_VERSION` left at `latest`, install uses the version the archive carries (for example 1.0.0).
The install log is `/opt/devms/logs/install-<timestamp>.log`.

### Deleting a document permanently

Move it to the Trash first. Then use the Trash page (administrators: "Delete permanently", "Empty trash"), or on the server:

```
sudo devms document purge <document-id> [--confirm-name "<exact name>"] [--gc-now]     # Windows: .\devms.ps1 document purge <id> ...
sudo devms document empty-trash [--older-than-days 30] [--gc-now]
```

The document id is in its address (`.../documents/<id>`). `purge` asks for the exact name when `--confirm-name` is missing, and
both ask for confirmation unless `--yes`. Records and documents on legal hold are refused (they go through disposition). The files
leave storage at the next regular clean-up once they are 24 h old; `--gc-now` frees the disk at once (files younger than 15 minutes,
such as an upload in progress, are kept). This cannot be undone; backups made before still contain the document. Each call is
logged in `/opt/devms/logs/document.log`.

## Configuration

Required: `DEVMS_DOMAIN`, `DEVMS_ADMIN_EMAIL`, `DEVMS_COMPANY`, `DEVMS_COMPANY_SLUG`. Optional (defaults):
`DEVMS_VERSION=latest`, `DEVMS_DATA_DIR=/opt/devms/data`, `DEVMS_LANG=en` (en|fr|ar), `DEVMS_SMTP_URL=` (empty: e-mail off),
`DEVMS_OCR_ARABIC=on`, `DEVMS_OCR_MODELS=fast` (fast|best), `DEVMS_BACKUP=on`, `DEVMS_CLAMAV=auto` (on from 16 GB RAM), `DEVMS_IMAP=off`, `DEVMS_HTTP_PORT=80`,
`DEVMS_HTTPS_PORT=443`, `DEVMS_REGISTRY=ghcr.io/badrey77`, `DEVMS_REGISTRY_TOKEN=`, `DEVMS_TEST_IP=`, `DEVMS_NETWORK=internet` (internet|lan), `DEVMS_LAN_DNS=hosts`
(hosts|dnsmasq), `DEVMS_LAN_IP=`. Every key is validated and
errors name the key and the rule. The file is parsed, never executed; environment variables of the same names override it.

Without ClamAV (`DEVMS_CLAMAV=off`, or `auto` below 16 GB RAM) uploads are **not scanned for malware**: they are still hashed and
type-checked, and the scan engine is recorded as `disabled`. Turn it on (`DEVMS_CLAMAV=on`, re-run install) for files from
outside the company.

E-mail: `DEVMS_SMTP_URL=smtp://user:pass@host:587` (STARTTLS) or `smtps://...:465`, optional `?from=dms@example.com`; used for
Keycloak mails (password reset, invitations) and the API's own mails (workspace ready, workflow notifications). Port 25
means a plain relay (add `?tls=none` to force plain on another port); credentials are only ever sent over TLS.

## Backup, restore, upgrade

* `devms backup` writes `<data>/backups/devms-<timestamp>.tar.gz`: `pg_dump` of the application and Keycloak databases, a
  mirror of the MinIO buckets, and the config + `secrets.env`. **It contains secrets**: store it privately and off the server.
  A systemd timer runs it nightly at about 02:30 when `DEVMS_BACKUP=on`; the 7 newest are kept.
* `devms restore <file>` asks for confirmation, replaces the databases and documents, and adopts the data-bound secrets
  of the backup (session key, MinIO KMS key, Keycloak admin, platform operator). Install devMS first (same `devms.conf`) on a new
  server, then restore.
* `devms upgrade [version]` backs up, pulls the new images (or `--images`), runs migrations, restarts. Roll back with `restore`.
* **After upgrading to 2.2.0** (from any earlier version): sign in as an administrator of the workspace and click
  Admin > Pipeline > **Re-extract all text** once. It re-reads the text of the documents already stored (fixing the reading
  order of Arabic text extracted by older versions) and rebuilds search, so Arabic written in presentation forms is found.
  Redacted documents are left as they are; filing is not run again. If only search needs rebuilding,
  `POST /api/v1/admin/search/reindex` is enough.
* Keep a copy of `secrets.env` and the MinIO KMS key: without them stored documents cannot be decrypted.

## Sizing

Minimum: 4 CPU, 8 GB RAM, 50 GB disk (the stack is sized to fit 8 GB: roughly Postgres 1 GB, Keycloak 1.2 GB, API 1 GB,
worker 1.2 GB, imaging 1 GB, Gotenberg 1 GB, MinIO 0.75 GB, small web/Caddy). 16 GB recommended: enables ClamAV (3 GB, signature
database) and leaves room for OCR bursts. Disk grows with documents, plus 7 backups of everything.

## Security notes

* Only Caddy publishes ports. PostgreSQL, MinIO's console, Keycloak and the API are on the internal Docker network.
* The Keycloak admin console and `master` realm answer only to private-network source addresses (through Caddy); on Windows/WSL the
  source is always private, so there treat `auth.<domain>/admin` as reachable from the LAN and rely on the generated admin password.
* `/internal/*` (the certificate `ask` endpoint) and `/metrics` are never served through Caddy.
* Platform operator: user `operator`, password `PLATFORM_OPERATOR_PASSWORD` in `secrets.env`, console off by default.

## Troubleshooting

| Symptom | Check |
|---|---|
| `offline bundle not found` with `ocr-models` or `upgrade` (Windows) | before 2.2.2 only `-Offline <folder>` worked; `--offline C:\...` reached the distro as a Windows path. From 2.2.2 both spellings work, with the extracted folder, the folder you extracted it into, or the `.tar` |
| `uninstall --purge` left the data (Windows) | before 2.2.1 `devms.ps1` only knew `-Purge` and ignored `--purge`: run `.\devms.ps1 uninstall -Purge` (both spellings work from 2.2.1). It also works after a plain `uninstall` |
| `devms: command not found` when purging after a plain `uninstall` (Linux) | the plain uninstall removed `/usr/local/bin/devms`: run `sudo ./devms.sh uninstall --purge` from the bundle folder |
| Preflight says "port 80 in use" | stop the other web server, or change `DEVMS_HTTP_PORT`; on Windows Docker Desktop/IIS |
| Browser certificate error (real domain) | `devms logs caddy`: DNS not yet pointing here, or port 80 not reachable |
| Browser certificate error (test mode) | trust `/opt/devms/certs/ca.crt` |
| Sign-in redirects fail / "invalid redirect" | the URL must be exactly the printed one (same host and port) |
| An upload fails in the browser | `s3.<domain>` must resolve and be reachable like the company host |
| A service restarts | `devms status`, `devms logs <service>` (api, worker, keycloak, imaging...) |
| Forgot the admin password | `devms user reset-admin` (Windows: `.\devms.ps1 user reset-admin`) |
| An invited user never got an e-mail | `devms user set-password <email>` |
| `wsl --import` fails, `HCS_E_SERVICE_NOT_AVAILABLE`, `0x80370102` | `.\devms.ps1 doctor`, then `install -FixVirtualization` |
| `devms: unknown command: user` on an install made before 1.2.0 | run `install` again from the new folder (it copies the new scripts) |
| Install interrupted | just re-run `install`: it resumes and keeps secrets |

## OCR models

`DEVMS_OCR_MODELS=fast` (default) uses the Tesseract models of the imaging image (tessdata_fast). `best` uses
[tessdata_best](https://github.com/tesseract-ocr/tessdata_best) for `eng ara fas urd fra osd`: more accurate, mostly on Arabic
script and on difficult scans, but OCR is about 2-3 times slower and it takes about 55 MB more disk. Switch at any time:

```bash
devms ocr-models best        # Windows: .\devms.ps1 ocr-models best
devms ocr-models fast
```

Only the imaging container is re-created; the command then checks that all six languages load and says which set is active
(`devms status` and `devms info` show it too). If the switch fails, the previous set is restored. Also write the value into
your `devms.conf`, which the next `install` reads again. Documents already processed keep their text: use Admin > Pipeline > **Re-extract all text** (or
"Re-extract text" in a document's More actions menu) to OCR them again with the new models. The files live in `/opt/devms/ocr/tessdata-best/` with their `SHA256SUMS`; they are downloaded from GitHub, or on
an offline server copied from the bundle and checked against `MANIFEST.txt`
(`devms ocr-models best --offline <bundle>`; on Windows `-Offline <bundle folder or .tar>`, `--offline` works too).

## Tested on

**2.2.0** (2026-12-30): the application images of main at the loose-ends merge (re-extract text, Arabic presentation forms in
search, permanent deletion). On the Docker Desktop demo stack: re-extracting an Arabic scan and an English PDF through the real
imaging service, the 403/409 refusals and the presentation-form search pass; tenant isolation 496 passed, 0 failed. devMS
scripts: same unit tests as 1.2.0; not yet run on a real devMS install.

**1.2.0, OCR model switch** (2026-12-28, Docker Desktop, the 1.2.0 imaging image through `compose.yml`): `best` and `fast` switched
for real, the six languages load. On the synthetic Arabic page of the test corpus, `best` was about 2x slower and slightly more
confident (ara+eng 91.3 vs 90.1); it read one word `fast` got wrong and dropped one that `fast` read. One clean page does not
measure accuracy: compare on your own scans.

**1.2.0** (WSL installer, doctor, resume after reboot, user commands, access summary): unit tests only (Pester, `tests/run.sh`
with a fake docker, the bundle builder), plus `doctor` and `install -DryRun` non-elevated on Windows 11. Not yet run for real:
installing WSL (online and from the `.msi`), `-FixVirtualization`, the resume task and reboot, `user ...` against a real
Keycloak.

**2026-12-24, devMS 1.1.0 → 1.1.1, fully offline** on Windows 11 Home build 26300 (WSL 2.1.5, NAT networking, Docker Desktop
quit during the tests). Bundle: `save-images.mjs --offline --version 1.1.0 --with-clamav-db` (2.7 GB: images 1.8 GB, debs 94 MB
Ubuntu / 107 MB Debian, rootfs 371 MB, ClamAV snapshot 168 MB); 1.1.1 = the same bundle with re-tagged images. Three throwaway
WSL2 distros, systemd on, Windows interop off: `devms-off-ubuntu` (the official Ubuntu 24.04.5 WSL rootfs of the bundle, plus
`nftables` and `dnsutils` for the test), `devms-off-debian` (`docker export` of a `debian:12` container with systemd, iproute2,
nftables; no curl, no openssl), and `devms-off-win` (created by `devms.ps1`). Before each install the internet was cut inside
WSL with nftables (output and forward policy drop except loopback, RFC 1918, link-local; DNS only to the host itself and the
Docker bridges): `curl https://download.docker.com` and `getent hosts nip.io` fail. LAN mode, `DEVMS_DOMAIN=dms.internal`.
Checked from Windows with Playwright (Chromium) and curl (`--cacert ca.crt`, names given with `--resolve` / `--host-resolver-rules`;
on the Windows install through the real hosts file and the machine's trust store, without ignoring certificate errors):

| Check | Result |
|---|---|
| `install --dry-run --offline`: the plan has no network action (no pull, no repository, no curl) | pass |
| Ubuntu (`--offline <the .tar>`, ClamAV on, 18080/18443): Docker Engine 29.10.2 from the bundle, the system's apt sources and lists untouched, 12 images loaded, nothing pulled, all services healthy, also after a cold restart of the distro | pass (after fixes) |
| Debian (bundle extracted, auto-detected next to `devms/`, ClamAV off, 28080/28443): Docker, curl and openssl from the bundle, all services healthy | pass |
| One-time password → forced change → home; PDF + 300 dpi TIFF uploaded through the UI, downloaded back through `s3.dms.internal` byte-identical, OCR phrase found by search (both distros and Windows) | pass |
| ClamAV with the bundled snapshot, freshclam off: the EICAR file is rejected at upload | pass |
| api/worker never resolve `auth.`/`s3.dms.internal` (internal URLs only) | pass |
| `DEVMS_LAN_DNS=dnsmasq` (Ubuntu, systemd-resolved running): bound to `<LAN IP>:53` only, the four names and any `*.dms.internal` answer (also from Windows `nslookup`), other names forwarded (time out with the internet cut); runs without NET_ADMIN | pass (after fixes) |
| `upgrade --offline <1.1.1 folder>`: version taken from the manifest, backup first, images switched, password, documents and search kept | pass |
| Online re-install afterwards (`--images`, internet back): `DEVMS_OFFLINE=0`, freshclam running again | pass (after fixes) |
| Windows: `devms.ps1 install -Offline <tar-extracted bundle> -AddHostsEntries -TrustCA -Yes` (elevated, distro `devms-off-win` on D:): rootfs SHA256 verified, no `wsl --update`, no download in the transcript, hosts block and CA (LocalMachine\Root) added, portproxy, firewall rule, boot task | pass |
| Windows: a damaged rootfs (wrong SHA256) is refused | pass |
| Windows: `uninstall -Purge -Yes` removes the distro, task, portproxy, firewall rule, hosts block **and the CA** | pass (after fixes) |

Fixed by this test: the bundled `.deb` files lacked every dependency the build container already had, so a server from an
older point release could not install them (`libsystemd0 (= 8.19) but 8.17 is to be installed`): the full closure is now
fetched and used as a local repository; a re-install without `--offline` kept freshclam off; dnsmasq asked for NET_ADMIN and
fell back to a public resolver when the server had only one; `uninstall` left the CA imported by `-TrustCA`; transient
registry errors failed the bundle build (pulls are retried); every rebuild downloaded the rootfs again (cached now).

Not tested yet: arm64; a server whose packages are newer than the bundle's (apt keeps them when they satisfy the dependencies);
a machine without WSL (the offline path stops with the instructions); clients on another computer of a real LAN.

**2026-12-23, devMS 1.0.0 → 1.0.1, Linux installer for real** in a throwaway WSL2 distro (official Ubuntu 24.04.5 WSL image,
systemd on, NAT networking, Docker Engine 29 installed by the script, 16 GB / 20 CPU visible), Windows 11 Home build 26300 host,
images from `save-images.mjs` (`--images`, offline), test mode (`DEVMS_DOMAIN=test` → `127-0-0-1.nip.io`), ports 18080/18443,
`DEVMS_CLAMAV=off`. Checked from Windows with Playwright (Chromium) and curl:

| Check | Result |
|---|---|
| `install`: all services healthy; no mail catcher, demo service or dev clock; `DEV_CLOCK` unset; no default password in `.env`, `Caddyfile`, `devms.conf`; `secrets.env`/`.env` 600 | pass |
| First sign-in with the printed one-time password → forced password change → home page | pass |
| Upload a PDF and a 300 dpi scanned TIFF (presigned PUT to `s3.<base>`), processing, download back through `s3.<base>` byte-identical, OCR phrase found by search, Arabic preference renders RTL | pass |
| Second `install`: secrets unchanged, no password printed | pass |
| `platform on`: operator signs in at `platform.<base>`, sees the company; `platform off`: the host answers 404 | pass |
| `backup` → `uninstall --purge` → fresh `install` → `restore`: pre-backup password signs in, document back byte-identical, search works | pass |
| `upgrade 1.0.1 --images`: backup taken, images switched, data and secrets kept | pass |
| `tls-ask`: 200 for company/auth/platform/s3 hosts, 404 for unknown and nested hosts, 403 with `X-Forwarded-For`/`-Host`; `/internal/*` and `/metrics` 404 through Caddy | pass |
| `uninstall` keeps `/opt/devms/data` and secrets (re-install over it signs in again); `uninstall --purge` removes containers, volumes, units, files | pass |
| `devms.ps1 install -DryRun` (non-elevated): plan, preflight (warns not elevated, flags low C: space), changes nothing; Pester 20/20 | pass |

**2026-12-23, devMS 1.0.0, Windows installer for real** (elevated `devms.ps1`), Windows 11 Home build 26300, WSL 2.1.5, 32 GB /
20 CPU, WSL already enabled (no reboot), no `.wslconfig` (NAT networking, so `netsh portproxy`), Docker Desktop installed but
quit, two other distros (`Ubuntu`, `docker-desktop`) left stopped and untouched. Minimal `devms.conf` (the 4 keys, ports
18080/18443, `DEVMS_CLAMAV=off`), `-Images devms-images.tar`, `-InstallDir D:\devms-win`. Checked from Windows with Playwright
(Chromium) and curl against `testco.192-168-0-212.nip.io:18443` (the host's LAN IP):

| Check | Result |
|---|---|
| `install -DryRun` then `install`: Ubuntu 24.04.5 rootfs downloaded and SHA256-checked, distro `devms` imported on D:, systemd on, Docker Engine 29 inside (not Docker Desktop), all services healthy; the downloaded rootfs is deleted after import | pass (after fixes) |
| Windows side: portproxy 18080/18443 to the distro IP, firewall rule for both ports, scheduled task (S4U, at startup) running the boot helper with its keep-alive | pass (after fixes) |
| One-time password → forced password change → home; PDF + 300 dpi TIFF uploaded through the UI (presigned PUT to `s3.<base>`), PDF downloaded back byte-identical, text and OCR phrase found by search | pass |
| Boot without rebooting: task stopped, portproxy entries deleted, `wsl --terminate devms`, `Start-ScheduledTask`: site back in 12 s, portproxy re-created, same user signs in and uploads again | pass (after fixes) |
| Keep-alive: 10 min with no client, distro still running, site 200 | pass |
| Second `install`: secrets and `.env` unchanged, "password is unchanged", no password printed; `status`, `logs`, `stop`/`start`, `backup`, `version` through the wrapper (also with output redirected) | pass (after fixes) |
| Never `wsl --shutdown`, `.wslconfig` never created; other distros still registered and stopped | pass |
| `uninstall -Purge -Yes` (with and without `-InstallDir`): distro unregistered, task and its helper processes gone, portproxy entries and firewall rule removed, install dir and `%ProgramData%\devms` removed | pass (after fixes) |

Fixed by this test: the boot helper read `-Ports 18080,18443` as the single port 1808018443 (no forwarding after a reboot);
uninstall deleted the ports file before reading it (portproxy entries left), left the boot helper running and its folder,
and missed an install dir given with `-InstallDir`; a re-install was blocked by WSL's own `wslrelay` on the ports and kept
the old helper running; wrapper commands died on docker compose's stderr when output was redirected; `DEVMS_VERSION=latest`
with a 1.0.0 archive failed (the archive's version is now used); the rootfs download stayed in `%TEMP%`.

Not tested yet: a real reboot (the boot task was started by hand), WSL feature enablement and the reboot/resume path, mirrored
networking (`-ConfigureWslNetworking`), Windows Server 2022/2025 and Windows 10, LAN access from another computer, domain mode
with Let's Encrypt (on-demand TLS against real DNS), ClamAV on (16 GB host), e-mail delivery through an authenticated SMTP
server, arm64.

## Developing devMS itself

* Release images: tag `v1.2.3` runs `.github/workflows/release-images.yml` (api, worker, web, console, imaging; amd64, arm64 optional).
* Bootstrap CLI in the API image: `node dist/cli/devms-bootstrap.js --slug S --name N --admin-email E --lang en` (idempotent; creates
  the `platform` realm with its operator when `DEVMS_OPERATOR_PASSWORD` is set, the tenant, its Keycloak realm and the first admin with a
  temporary password; prints `KEY=value` lines).
* Offline bundle: `node tools/devms/save-images.mjs --offline` (see "Offline install"); `tools/devms/fetch-debs.sh` runs inside the throwaway OS containers.
* Tests: `bash deploy/devms/tests/run.sh` (config/rendering, offline plan with network shims, no Docker), shellcheck on `devms.sh`, Pester on `devms.ps1`
  (`Invoke-Pester deploy\devms\tests`), `node --test tools/devms`.
