<#
.SYNOPSIS
  devMS for Windows: installs the devMS stack (see devms.sh) inside a dedicated WSL2 distro.

.DESCRIPTION
  Windows 10 21H2+, Windows 11, Windows Server 2022/2025. Run from an elevated PowerShell:

    .\devms.ps1 install                      # reads .\devms.conf (same file as on Linux)
    .\devms.ps1 install -Images .\devms-images.tar
    .\devms.ps1 install -Offline D:\devms-offline-1.0.0      # fully offline: no download of any kind (LAN mode)
    .\devms.ps1 status | logs [service] | start | stop | upgrade [version] | backup | restore <file>
    .\devms.ps1 platform on|off | uninstall [-Purge] | version | help
    .\devms.ps1 doctor                                  # read-only virtualization / WSL diagnosis
    .\devms.ps1 info | user list | user set-password <email> | user reset-admin

  WSL itself is installed when it is missing (or only the Windows built-in one is there): online with "wsl --install", offline
  with the .msi of the bundle. When Windows needs a reboot, the script can continue by itself at your next sign-in.

  A WSL2 distro named "devms" is imported from the official Ubuntu 24.04 WSL root filesystem, Docker Engine runs inside it
  (not Docker Desktop), systemd is enabled, and devms.sh does the real work. Windows side: port forwarding
  (netsh portproxy) or mirrored networking, firewall rules, and a scheduled task that starts the distro at boot and keeps it
  alive. Nothing else on the machine is touched: no "wsl --shutdown", no change to %UserProfile%\.wslconfig unless you pass
  -ConfigureWslNetworking, and other distros / Docker Desktop are left alone.

.PARAMETER DistroName
  Name of the WSL distro to create (default devms).
.PARAMETER ConfigureWslNetworking
  Write networkingMode=mirrored into %UserProfile%\.wslconfig (a backup is kept). It affects ALL WSL distros and needs a WSL
  restart (wsl --shutdown, which this script never runs) to take effect.
.PARAMETER DryRun
  Print the plan and the read-only checks; change nothing.
.PARAMETER Offline
  An offline bundle (folder, or .tar extracted with tar.exe) made by tools/devms/save-images.mjs --offline. The Ubuntu root
  filesystem (SHA256-checked), the images, Docker Engine and ClamAV signatures all come from it: no download, no wsl --update.
  Without a value this is also detected: a MANIFEST.txt next to the script's folder (the bundle root) or an offline\ folder.
  Offline implies DEVMS_NETWORK=lan unless set.
.PARAMETER FixVirtualization
  Consent to repair what "doctor" reports as fixable: bcdedit hypervisorlaunchtype auto, start the Host Compute Service
  (vmcompute), enable the Windows features. A reboot usually follows.
.PARAMETER Reboot
  Reboot without asking when a reboot is required (the install resumes at the next sign-in).
.PARAMETER NoResume
  When a reboot is required, only stop (exit code 3): no scheduled task, no question.
.PARAMETER AddHostsEntries
  LAN mode: add the devMS names to THIS Windows machine's hosts file (a marked block, replaced on re-run).
.PARAMETER TrustCA
  LAN mode: import the devMS certificate authority into THIS machine's Trusted Root store.
#>
[CmdletBinding()]
param(
    [Parameter(Position = 0)] [string] $Command = 'help',
    [Parameter(Position = 1, ValueFromRemainingArguments = $true)] [string[]] $Rest = @(),
    [string] $Config = '',
    [string] $Images = '',
    [string] $RootfsPath = '',
    [string] $Offline = '',
    [string] $DistroName = 'devms',
    [string] $InstallDir = '',
    [switch] $Yes,
    [switch] $DryRun,
    [switch] $Purge,
    [switch] $SkipChecks,
    [switch] $NoBackup,
    [switch] $ConfigureWslNetworking,
    [switch] $AddHostsEntries,
    [switch] $TrustCA,
    [switch] $FixVirtualization,
    [switch] $Reboot,
    [switch] $NoResume,
    [switch] $Resumed            # set by the resume task only
)

Set-StrictMode -Version 2
$ErrorActionPreference = 'Stop'
$script:DevmsPsVersion = '2.2.2'
$script:BoundParams = $PSBoundParameters
$script:ReservedSlugs = @('www', 'api', 'app', 'auth', 'platform', 'admin', 'console', 'static', 'mail', 'status', 's3')
$script:ConfKeys = @('DEVMS_DOMAIN', 'DEVMS_ADMIN_EMAIL', 'DEVMS_COMPANY', 'DEVMS_COMPANY_SLUG', 'DEVMS_VERSION', 'DEVMS_DATA_DIR',
    'DEVMS_LANG', 'DEVMS_SMTP_URL', 'DEVMS_OCR_ARABIC', 'DEVMS_OCR_MODELS', 'DEVMS_BACKUP', 'DEVMS_CLAMAV', 'DEVMS_IMAP', 'DEVMS_HTTP_PORT',
    'DEVMS_HTTPS_PORT', 'DEVMS_REGISTRY', 'DEVMS_REGISTRY_TOKEN', 'DEVMS_TEST_IP', 'DEVMS_NETWORK', 'DEVMS_LAN_DNS', 'DEVMS_LAN_IP')

# ---------------------------------------------------------------------------------------------------------------------
# output
# ---------------------------------------------------------------------------------------------------------------------
function Write-Step([string] $Text) { Write-Host ''; Write-Host "==> $Text" -ForegroundColor Cyan }
function Write-Info([string] $Text) { Write-Host "    $Text" }
function Write-Ok([string] $Text) { Write-Host '    [ok] ' -ForegroundColor Green -NoNewline; Write-Host $Text }
function Write-Warn([string] $Text) { Write-Host '    [warn] ' -ForegroundColor Yellow -NoNewline; Write-Host $Text }
function Write-Fail([string] $Text) { Write-Host '[error] ' -ForegroundColor Red -NoNewline; Write-Host $Text }

# Do-Step: run a change, or only announce it with -DryRun.
function Do-Step([string] $Description, [scriptblock] $Action) {
    if ($script:IsDry) { Write-Host '    [dry-run] ' -ForegroundColor Yellow -NoNewline; Write-Host $Description; return }
    Write-Info $Description
    & $Action
}

# ---------------------------------------------------------------------------------------------------------------------
# configuration (pure, mirrors devms.sh)
# ---------------------------------------------------------------------------------------------------------------------
function Get-DevmsDefaults {
    @{
        DEVMS_VERSION = 'latest'; DEVMS_DATA_DIR = '/opt/devms/data'; DEVMS_LANG = 'en'; DEVMS_SMTP_URL = ''
        DEVMS_OCR_ARABIC = 'on'; DEVMS_OCR_MODELS = 'fast'; DEVMS_BACKUP = 'on'; DEVMS_CLAMAV = 'auto'; DEVMS_IMAP = 'off'
        DEVMS_HTTP_PORT = '80'; DEVMS_HTTPS_PORT = '443'; DEVMS_REGISTRY = 'ghcr.io/badrey77'
        DEVMS_REGISTRY_TOKEN = ''; DEVMS_TEST_IP = ''; DEVMS_NETWORK = ''; DEVMS_LAN_DNS = 'hosts'; DEVMS_LAN_IP = ''
    }
}

# Read-DevmsConf: KEY=VALUE lines, quotes optional, # comments. Returns @{ Values = hashtable; Errors = string[] }. Never executes anything.
function Read-DevmsConf([string[]] $Lines, [string] $Source = 'devms.conf') {
    $values = Get-DevmsDefaults
    $errors = New-Object System.Collections.Generic.List[string]
    $n = 0
    foreach ($raw in $Lines) {
        $n++
        $line = $raw.TrimEnd("`r")
        if ($line -match '^\s*(#.*)?$') { continue }
        if ($line -notmatch '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$') { $errors.Add("${Source}:${n}: not a KEY=VALUE line"); continue }
        $key = $Matches[1]; $val = $Matches[2].Trim()
        if ($val -match '^"(.*)"$' -or $val -match "^'(.*)'$") { $val = $Matches[1] }
        else { $val = ($val -replace '\s+#.*$', '').Trim() }
        if ($script:ConfKeys -notcontains $key) { $errors.Add("${Source}:${n}: unknown key $key"); continue }
        $values[$key] = $val
    }
    foreach ($k in $script:ConfKeys) {
        $envVal = [Environment]::GetEnvironmentVariable($k)
        if ($envVal) { $values[$k] = $envVal }
    }
    @{ Values = $values; Errors = @($errors) }
}

function Test-DevmsDomain([string] $d) {
    if ($d -eq 'test') { return $true }
    if ($d.Length -gt 253) { return $false }
    if ($d -match '^[0-9.]+$') { return $false }
    return ($d -cmatch '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$')
}
function Test-DevmsEmail([string] $e) { return ($e -match '^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$') }
function Test-DevmsSlug([string] $s) {
    if ($s -cnotmatch '^[a-z][a-z0-9-]{0,30}[a-z0-9]$') { return $false }
    return ($script:ReservedSlugs -notcontains $s)
}
function Test-DevmsPort([string] $p) { return (($p -match '^[0-9]{1,5}$') -and ([int]$p -ge 1) -and ([int]$p -le 65535)) }

# internet | lan ("" = internet, or lan with an offline install)
function Get-EffectiveNetwork([hashtable] $v, [bool] $Offline = $false) {
    if ($v['DEVMS_NETWORK']) { return $v['DEVMS_NETWORK'] }
    if ($Offline) { return 'lan' }
    return 'internet'
}
# ok | local | public: .local is mDNS and clashes with Bonjour/Avahi; public suffixes only warn.
function Get-LanDomainClass([string] $d) {
    $tld = ($d -split '\.')[-1]
    if ($tld -eq 'local') { return 'local' }
    if ($tld -in 'internal', 'lan', 'home', 'corp', 'intranet', 'private', 'localdomain', 'arpa') { return 'ok' }
    return 'public'
}
# Warnings for a valid configuration (the same ones devms.sh prints).
function Get-DevmsConfWarnings([hashtable] $v, [bool] $Offline = $false) {
    $w = @()
    if ((Get-EffectiveNetwork $v $Offline) -eq 'lan' -and $v['DEVMS_DOMAIN'] -and $v['DEVMS_DOMAIN'] -ne 'test' -and (Get-LanDomainClass $v['DEVMS_DOMAIN']) -eq 'public') {
        $w += "DEVMS_DOMAIN='$($v['DEVMS_DOMAIN'])' ends in a public suffix: in LAN mode nothing prevents a clash with the real internet name. A private suffix such as .internal is recommended"
    }
    return @($w)
}

# Test-DevmsConf: same rules as conf_validate in devms.sh. Returns the list of error messages (empty = valid).
function Test-DevmsConf([hashtable] $v, [bool] $Offline = $false) {
    $e = New-Object System.Collections.Generic.List[string]
    foreach ($k in 'DEVMS_DOMAIN', 'DEVMS_ADMIN_EMAIL', 'DEVMS_COMPANY', 'DEVMS_COMPANY_SLUG') {
        if (-not $v.ContainsKey($k) -or [string]::IsNullOrWhiteSpace([string]$v[$k])) { $e.Add("$k is required (see devms.conf.example)") }
    }
    if ($v['DEVMS_DOMAIN'] -and -not (Test-DevmsDomain $v['DEVMS_DOMAIN'])) { $e.Add("DEVMS_DOMAIN='$($v['DEVMS_DOMAIN'])' is not a domain name (example: dms.example.com) nor the word 'test'") }
    if ($v['DEVMS_ADMIN_EMAIL'] -and -not (Test-DevmsEmail $v['DEVMS_ADMIN_EMAIL'])) { $e.Add("DEVMS_ADMIN_EMAIL='$($v['DEVMS_ADMIN_EMAIL'])' is not an e-mail address") }
    if ($v['DEVMS_COMPANY'] -and $v['DEVMS_COMPANY'].Length -gt 100) { $e.Add('DEVMS_COMPANY is too long (max 100 characters)') }
    if ($v['DEVMS_COMPANY_SLUG'] -and -not (Test-DevmsSlug $v['DEVMS_COMPANY_SLUG'])) {
        $e.Add("DEVMS_COMPANY_SLUG='$($v['DEVMS_COMPANY_SLUG'])' must be 2-32 characters: lowercase letters, digits and dashes, starting with a letter, not ending with a dash, and not one of: $($script:ReservedSlugs -join ' ')")
    }
    if ($v['DEVMS_LANG'] -notin 'en', 'fr', 'ar') { $e.Add("DEVMS_LANG='$($v['DEVMS_LANG'])' must be en, fr or ar") }
    foreach ($k in 'DEVMS_OCR_ARABIC', 'DEVMS_BACKUP', 'DEVMS_IMAP') {
        if ($v[$k] -notin 'on', 'off') { $e.Add("$k='$($v[$k])' must be on or off") }
    }
    if ($v['DEVMS_OCR_MODELS'] -cnotin 'fast', 'best') { $e.Add("DEVMS_OCR_MODELS='$($v['DEVMS_OCR_MODELS'])' must be fast or best") }
    if ($v['DEVMS_CLAMAV'] -notin 'on', 'off', 'auto') { $e.Add("DEVMS_CLAMAV='$($v['DEVMS_CLAMAV'])' must be on, off or auto") }
    foreach ($k in 'DEVMS_HTTP_PORT', 'DEVMS_HTTPS_PORT') {
        if (-not (Test-DevmsPort $v[$k])) { $e.Add("$k='$($v[$k])' must be a port number (1-65535)") }
    }
    if ($v['DEVMS_HTTP_PORT'] -eq $v['DEVMS_HTTPS_PORT']) { $e.Add('DEVMS_HTTP_PORT and DEVMS_HTTPS_PORT must differ') }
    if ($v['DEVMS_SMTP_URL'] -and $v['DEVMS_SMTP_URL'] -notmatch '^smtps?://([^@/\s]+@)?[A-Za-z0-9.-]+(:[0-9]{1,5})?(\?\S*)?$') {
        $e.Add('DEVMS_SMTP_URL is not valid: expected smtp://[user:password@]host[:port][?from=address] or smtps://...')
    }
    if ($v['DEVMS_TEST_IP'] -and $v['DEVMS_TEST_IP'] -notmatch '^((25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])\.){3}(25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])$') {
        $e.Add("DEVMS_TEST_IP='$($v['DEVMS_TEST_IP'])' is not an IPv4 address")
    }
    if ($v['DEVMS_NETWORK'] -and $v['DEVMS_NETWORK'] -notin 'internet', 'lan') { $e.Add("DEVMS_NETWORK='$($v['DEVMS_NETWORK'])' must be internet or lan") }
    if ($v['DEVMS_LAN_DNS'] -notin 'hosts', 'dnsmasq') { $e.Add("DEVMS_LAN_DNS='$($v['DEVMS_LAN_DNS'])' must be hosts or dnsmasq") }
    if ($v['DEVMS_LAN_IP'] -and $v['DEVMS_LAN_IP'] -notmatch '^((25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])\.){3}(25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])$') {
        $e.Add("DEVMS_LAN_IP='$($v['DEVMS_LAN_IP'])' is not an IPv4 address")
    }
    if ((Get-EffectiveNetwork $v $Offline) -eq 'lan' -and $v['DEVMS_DOMAIN']) {
        if ($v['DEVMS_DOMAIN'] -eq 'test') { $e.Add('DEVMS_DOMAIN=test needs public DNS (nip.io): in LAN/offline mode use a private name such as dms.internal') }
        elseif ((Get-LanDomainClass $v['DEVMS_DOMAIN']) -eq 'local') { $e.Add("DEVMS_DOMAIN='$($v['DEVMS_DOMAIN'])' ends in .local, which is reserved for mDNS (Bonjour/Avahi) and clashes with it: use a name such as dms.internal") }
    }
    foreach ($k in $script:ConfKeys) {
        if ($v[$k] -and $v[$k] -match '["`\\]') { $e.Add("$k must not contain double quotes, backslashes or backticks") }
    }
    return @($e)
}

# Distro names: letters, digits, dash/underscore, 2-32 chars (used in file names and task names).
function Test-DistroName([string] $n) { return ($n -match '^[A-Za-z][A-Za-z0-9_-]{1,31}$') }

# ---------------------------------------------------------------------------------------------------------------------
# pure helpers: Windows facts, WSL files, networking
# ---------------------------------------------------------------------------------------------------------------------
# Windows 10 21H2 = build 19044; Windows 11 = 22000+; Server 2022 = 20348; Server 2025 = 26100.
function Test-SupportedWindowsBuild([int] $Build, [bool] $IsServer) {
    if ($IsServer) { return ($Build -ge 20348) }
    return ($Build -ge 19044)
}

# Mirrored networking needs Windows 11 22H2 (build 22621) or later.
function Test-MirroredSupported([int] $Build, [bool] $IsServer) { return ((-not $IsServer) -and ($Build -ge 22621)) }

function Get-WslNetworkingMode([string] $WslConfigText) {
    if ($WslConfigText -match '(?im)^\s*networkingMode\s*=\s*mirrored\s*$') { return 'mirrored' }
    return 'nat'
}

function Set-WslConfigMirrored([string] $Text) {
    if ($null -eq $Text) { $Text = '' }
    if ($Text -match '(?im)^\s*networkingMode\s*=') { return ($Text -replace '(?im)^\s*networkingMode\s*=.*$', 'networkingMode=mirrored') }
    if ($Text -match '(?im)^\[wsl2\]\s*$') { return ($Text -replace '(?im)^(\[wsl2\]\s*)$', "`$1`nnetworkingMode=mirrored") }
    $sep = ''
    if ($Text.Length -gt 0 -and -not $Text.EndsWith("`n")) { $sep = "`n" }
    return ($Text + $sep + "[wsl2]`nnetworkingMode=mirrored`n")
}

# /etc/wsl.conf of the devms distro: systemd for the services, no Windows PATH (a Windows docker.exe must never shadow the
# Linux one), root as default user.
function Get-WslConfText {
    return "[boot]`nsystemd=true`n`n[interop]`nenabled=true`nappendWindowsPath=false`n`n[user]`ndefault=root`n"
}

# Parse the lines of SHA256SUMS ("<hash> *<file>") and return the hash of one file, or $null.
function Get-ExpectedSha256([string[]] $SumsLines, [string] $FileName) {
    foreach ($l in $SumsLines) {
        if ($l -match '^([0-9a-fA-F]{64})\s+\*?(.+)$' -and $Matches[2].Trim() -eq $FileName) { return $Matches[1].ToLower() }
    }
    return $null
}

# Ubuntu publishes the 24.04 WSL images as ubuntu-24.04.<n>-wsl-<arch>.wsl (a rootfs tarball): amd64 on releases.ubuntu.com,
# arm64 on cdimage.ubuntu.com. (cloud-images.ubuntu.com/wsl no longer carries root filesystems.)
function Get-RootfsBase([string] $Arch) {
    if ($Arch -match 'ARM') { return 'https://cdimage.ubuntu.com/releases/noble/release' }
    return 'https://releases.ubuntu.com/noble'
}

# Pick the newest point release listed in SHA256SUMS for the architecture, or $null.
function Select-RootfsFileName([string[]] $SumsLines, [string] $Arch) {
    $a = if ($Arch -match 'ARM') { 'arm64' } else { 'amd64' }
    $best = $null; $bestN = -1
    foreach ($l in $SumsLines) {
        if ($l -match "\*?(ubuntu-24\.04(?:\.(\d+))?-wsl-$a\.wsl)\s*$") {
            $n = if ($Matches[2]) { [int]$Matches[2] } else { 0 }
            if ($n -gt $bestN) { $bestN = $n; $best = $Matches[1] }
        }
    }
    return $best
}

# Invoke-WebRequest returns byte[] for text/plain in Windows PowerShell 5.1: decode before splitting.
function Get-WebTextLines([string] $Uri) {
    $c = (Invoke-WebRequest -UseBasicParsing -Uri $Uri).Content
    if ($c -is [byte[]]) { $c = [Text.Encoding]::UTF8.GetString($c) }
    return ($c -replace "`r", '') -split "`n"
}

# netsh commands that forward the Windows ports to the distro (NAT mode). Returns an array of argument strings.
function Get-PortProxyCommands([int[]] $Ports, [string] $TargetIp) {
    $cmds = @()
    foreach ($p in $Ports) {
        $cmds += "interface portproxy delete v4tov4 listenport=$p listenaddress=0.0.0.0"
        $cmds += "interface portproxy add v4tov4 listenport=$p listenaddress=0.0.0.0 connectport=$p connectaddress=$TargetIp"
    }
    return $cmds
}

function Get-FirewallRuleName([string] $Distro) { return "devMS ($Distro) HTTP/HTTPS" }
function Get-TaskName([string] $Distro) { return "devMS ($Distro) boot" }
function Get-TrustedCaRecord([string] $Distro) { return (Join-Path (Join-Path $env:ProgramData 'devms') "$Distro-trusted-ca.txt") }

# Who is holding a port on Windows. Returns objects with Port, Process, Pid. Pure over the data passed in.
function Get-PortHolders([int[]] $Ports, $Listeners, $ProcessById) {
    $out = @()
    foreach ($l in $Listeners) {
        if ($Ports -contains [int]$l.LocalPort) {
            $name = 'unknown'
            if ($ProcessById.ContainsKey([int]$l.OwningProcess)) { $name = $ProcessById[[int]$l.OwningProcess] }
            if ([int]$l.OwningProcess -eq 4) { $name = 'System (http.sys: IIS, World Wide Web Publishing Service or another HTTP.SYS service)' }
            $out += [pscustomobject]@{ Port = [int]$l.LocalPort; Process = $name; Pid = [int]$l.OwningProcess }
        }
    }
    return $out
}

# The dry-run plan: what install would do, in order. Pure (no Windows calls).
function Get-DevmsPlan([hashtable] $Conf, [string] $Distro, [bool] $DistroExists, [string] $Networking, [bool] $Mirrored, [bool] $Offline, [bool] $ConfigureNet = $false,
    [bool] $FullOffline = $false, [bool] $AddHosts = $false, [bool] $TrustCa = $false) {
    $http = [int]$Conf['DEVMS_HTTP_PORT']; $https = [int]$Conf['DEVMS_HTTPS_PORT']
    $plan = New-Object System.Collections.Generic.List[string]
    $plan.Add('Check administrator rights, Windows build, virtualization, WSL features, free RAM and disk, Windows ports')
    $plan.Add('Enable the WSL and Virtual Machine Platform features if missing (a reboot is then required: the install can resume by itself at your next sign-in)')
    if ($FullOffline) { $plan.Add('Install WSL from the .msi of the offline bundle (SHA256-checked) if it is missing or only built into Windows') }
    else { $plan.Add('Install WSL (wsl --install --no-distribution) if it is missing or only built into Windows') }
    if ($DistroExists) { $plan.Add("Distro '$Distro' already exists: keep it (idempotent re-run)") }
    elseif ($FullOffline) {
        $plan.Add('Use the Ubuntu 24.04 WSL root filesystem from the offline bundle (no download) and verify its SHA256')
        $plan.Add("wsl --import $Distro <install dir> <rootfs> --version 2")
    }
    else {
        $plan.Add('Download the official Ubuntu 24.04 WSL root filesystem and verify its SHA256')
        $plan.Add("wsl --import $Distro <install dir> <rootfs> --version 2")
    }
    $plan.Add("Write /etc/wsl.conf in '$Distro' (systemd=true, appendWindowsPath=false) and wsl --terminate $Distro (only this distro)")
    $plan.Add("Copy devms.sh, compose.yml, templates and your devms.conf into '$Distro'")
    $installCmd = 'run devms.sh install inside the distro'
    if ($FullOffline) { $installCmd += ' with --offline (Docker Engine from the bundled .deb files, images and ClamAV signatures from the bundle; no network)' }
    elseif ($Offline) { $installCmd += ' with --images' }
    $plan.Add($installCmd + ' (Docker Engine, secrets, images, migrations, company bootstrap)')
    if ($Conf['DEVMS_OCR_MODELS'] -eq 'best') {
        $from = if ($FullOffline) { 'from the offline bundle' } else { 'downloaded from github.com/tesseract-ocr' }
        $plan.Add("OCR models: best (tessdata_best $from, mounted into the imaging service)")
    } else { $plan.Add('OCR models: fast (in the imaging image)') }
    if ($Mirrored) { $plan.Add('Mirrored networking is active: no port forwarding needed') }
    else {
        $plan.Add("netsh interface portproxy: Windows ports $http and $https -> the distro's IP (refreshed at boot)")
        if ($ConfigureNet) { $plan.Add('Write networkingMode=mirrored into %UserProfile%\.wslconfig (backup kept); effective after you restart WSL yourself') }
    }
    $plan.Add("Windows Firewall rule '$(Get-FirewallRuleName $Distro)' for TCP $http,$https")
    $plan.Add("Scheduled task '$(Get-TaskName $Distro)': at boot start the distro, keep it alive, refresh the port forwarding")
    if ((Get-EffectiveNetwork $Conf $FullOffline) -eq 'lan') {
        $plan.Add("LAN mode: client files (ca.crt, hosts.txt, trust scripts) copied to %ProgramData%\devms\$Distro-client")
        if ($AddHosts) { $plan.Add('Add the devMS names to this machine''s hosts file (-AddHostsEntries)') }
        if ($TrustCa) { $plan.Add('Import the devMS certificate authority into this machine''s Trusted Root store (-TrustCA)') }
    }
    return @($plan)
}

# ---------------------------------------------------------------------------------------------------------------------
# offline bundle and LAN mode (pure helpers)
# ---------------------------------------------------------------------------------------------------------------------
# Missing pieces of an offline bundle folder for Windows (the debs are checked by devms.sh inside the distro).
function Get-OfflineBundleProblems([string] $Dir, [string] $Arch = 'amd64', [bool] $NeedRootfs = $true, [bool] $NeedWslMsi = $false, [bool] $NeedOcrBest = $false) {
    $p = @()
    if (-not (Test-Path (Join-Path $Dir 'MANIFEST.txt'))) { $p += 'MANIFEST.txt (this does not look like a devMS offline bundle: build one with node tools/devms/save-images.mjs --offline)' }
    if (-not (Test-Path (Join-Path $Dir 'images\devms-images.tar'))) { $p += 'images\devms-images.tar (the container images)' }
    if ($NeedRootfs) {
        $a = if ($Arch -match 'ARM') { 'arm64' } else { 'amd64' }
        $wsl = @(Get-ChildItem -Path (Join-Path $Dir 'windows') -Filter "ubuntu-24.04*-wsl-$a.wsl" -ErrorAction SilentlyContinue)
        if ($wsl.Count -eq 0) { $p += "windows\ubuntu-24.04*-wsl-$a.wsl (Ubuntu 24.04 WSL root filesystem for ${a}: rebuild the bundle with --arch $a)" }
        elseif (-not (Test-Path "$($wsl[0].FullName).sha256")) { $p += "windows\$($wsl[0].Name).sha256 (checksum of the root filesystem)" }
    }
    if ($NeedOcrBest) {
        foreach ($l in 'eng', 'ara', 'fas', 'urd', 'fra', 'osd') {
            if (-not (Test-Path (Join-Path $Dir "ocr\tessdata_best\$l.traineddata"))) { $p += "ocr\tessdata_best\$l.traineddata (OCR best models: rebuild the bundle with a current save-images.mjs, or set DEVMS_OCR_MODELS=fast)" }
        }
    }
    if ($NeedWslMsi) {
        $m = if ($Arch -match 'ARM') { 'arm64' } else { 'x64' }
        $names = @(Get-ChildItem -Path (Join-Path $Dir 'windows') -Filter "wsl.*.$m.msi" -ErrorAction SilentlyContinue | ForEach-Object { $_.Name })
        $msi = Select-BundleWslMsi $names $Arch
        if (-not $msi) { $p += "windows\wsl.<version>.$m.msi (the WSL installer, needed because WSL is not installed here: rebuild the bundle with a current save-images.mjs, or install WSL yourself)" }
        elseif (-not (Test-Path (Join-Path $Dir "windows\$msi.sha256"))) { $p += "windows\$msi.sha256 (checksum of the WSL installer)" }
    }
    return @($p)
}

# "key: value" header line of MANIFEST.txt lines, or ''.
function Get-ManifestValue([string[]] $Lines, [string] $Key) {
    foreach ($l in $Lines) { if ($l -match ('^' + [regex]::Escape($Key) + ':\s*(.*)$')) { return $Matches[1].Trim() } }
    return ''
}

# The hosts-file block of one distro: lines between "# BEGIN devMS (distro)" and "# END devMS (distro)".
function Remove-HostsBlock([string] $Text, [string] $Distro) {
    if ($null -eq $Text) { return '' }
    $b = [regex]::Escape("# BEGIN devMS ($Distro)"); $e = [regex]::Escape("# END devMS ($Distro)")
    return [regex]::Replace($Text, "(?ms)^$b.*?^$e[ \t]*\r?\n?", '')
}
function Set-HostsBlock([string] $Text, [string[]] $Lines, [string] $Distro) {
    $t = Remove-HostsBlock $Text $Distro
    if ($t.Length -gt 0 -and -not $t.EndsWith("`n")) { $t += "`r`n" }
    return ($t + "# BEGIN devMS ($Distro)`r`n" + ($Lines -join "`r`n") + "`r`n# END devMS ($Distro)`r`n")
}
# The data lines of client/hosts.txt (comments and blanks dropped).
function Get-HostsDataLines([string[]] $Lines) { return @($Lines | ForEach-Object { $_.TrimEnd("`r") } | Where-Object { $_ -and $_ -notmatch '^\s*#' }) }

# The boot script written to %ProgramData%\devms. Plain text, no dependency on this file.
function Get-BootScriptText {
    return @'
# devMS boot helper (generated by devms.ps1): keeps the WSL distro alive and the Windows port forwarding pointed at it.
# Ports is a string: under "powershell -File" an argument such as 18080,18443 arrives as one string, and a cast to [int[]]
# reads the comma as a thousands separator (1808018443).
param([string]$Distro = 'devms', [string]$Ports = '80,443')
$ErrorActionPreference = 'Continue'
$PortList = @($Ports -split '[,\s]+' | Where-Object { $_ -match '^\d+$' } | ForEach-Object { [int]$_ })
$keep = $null
function Get-DistroIp {
    $out = & wsl.exe -d $Distro -u root --exec hostname -I 2>$null
    if (-not $out) { return $null }
    $first = ("$out" -split '\s+' | Where-Object { $_ -match '^\d+\.\d+\.\d+\.\d+$' } | Select-Object -First 1)
    return $first
}
$last = ''
while ($true) {
    if ($null -eq $keep -or $keep.HasExited) {
        $keep = Start-Process -FilePath wsl.exe -ArgumentList @('-d', $Distro, '-u', 'root', '--exec', '/bin/sleep', 'infinity') -WindowStyle Hidden -PassThru
        Start-Sleep -Seconds 5
    }
    $ip = Get-DistroIp
    $mirrored = $false
    $cfg = Join-Path $env:USERPROFILE '.wslconfig'
    if (Test-Path $cfg) { $mirrored = (Get-Content $cfg -Raw) -match '(?im)^\s*networkingMode\s*=\s*mirrored\s*$' }
    if ($ip -and -not $mirrored -and $ip -ne $last) {
        foreach ($p in $PortList) {
            & netsh.exe interface portproxy delete v4tov4 listenport=$p listenaddress=0.0.0.0 | Out-Null
            & netsh.exe interface portproxy add v4tov4 listenport=$p listenaddress=0.0.0.0 connectport=$p connectaddress=$ip | Out-Null
        }
        $last = $ip
    }
    Start-Sleep -Seconds 20
}
'@
}

# ---------------------------------------------------------------------------------------------------------------------
# WSL package, virtualization, errors, resume (pure helpers)
# ---------------------------------------------------------------------------------------------------------------------
# wsl.exe writes UTF-16: whatever was not decoded leaves NUL characters behind.
function ConvertFrom-WslOutput([object[]] $Lines) {
    return ((@($Lines) | ForEach-Object { ("$_" -replace "`0", '').Trim() } | Where-Object { $_ }) -join "`n")
}

# modern: the Store/MSI package ("wsl --version" works; its labels are localized, so only the first version number counts).
# inbox: a wsl.exe without --version (Windows 10 built-in, or the stub that only offers to install WSL). missing: no wsl.exe.
function Get-WslPackageState([bool] $HasExe, [int] $VersionExit, [string] $VersionText) {
    if (-not $HasExe) { return @{ State = 'missing'; Version = '' } }
    $first = @("$VersionText" -split "`n")[0]
    if ($VersionExit -eq 0 -and $first -match '(\d+\.\d+\.\d+(\.\d+)?)') { return @{ State = 'modern'; Version = $Matches[1] } }
    return @{ State = 'inbox'; Version = '' }
}

# The newest wsl.<version>.<x64|arm64>.msi among file names, or ''.
function Select-BundleWslMsi([string[]] $Names, [string] $Arch) {
    $a = if ($Arch -match 'ARM') { 'arm64' } else { 'x64' }
    $best = ''; $bestV = $null
    foreach ($n in @($Names)) {
        if ($n -match "^wsl\.(\d+(\.\d+){1,3})\.$a\.msi$") {
            $v = [version]$Matches[1]
            if ($null -eq $bestV -or $v -gt $bestV) { $best = $n; $bestV = $v }
        }
    }
    return $best
}

# msiexec exit codes: 0 done; 3010 / 1641 done, reboot needed (or started); anything else failed.
function Get-MsiExitResult([int] $Code) {
    if ($Code -eq 0) { return 'ok' }
    if ($Code -eq 3010 -or $Code -eq 1641) { return 'reboot' }
    return 'failed'
}

# hypervisorlaunchtype from "bcdedit /enum {current}": the element name and its values are not localized.
function Get-BcdLaunchType([string[]] $Lines, [int] $ExitCode = 0) {
    if ($ExitCode -ne 0 -or @($Lines).Count -eq 0) { return 'unknown' }
    foreach ($l in $Lines) { if ($l -match '^\s*hypervisorlaunchtype\s+(\S+)') { if ($Matches[1] -eq 'Off') { return 'off' } else { return 'auto' } } }
    return 'unset'
}

# Which hypervisor this Windows runs under, from Win32_ComputerSystem; '' on real hardware.
function Get-VirtualMachineKind([string] $Model, [string] $Manufacturer) {
    $t = "$Manufacturer $Model"
    if ($t -match 'VMware') { return 'VMware' }
    if ($t -match 'VirtualBox|innotek') { return 'VirtualBox' }
    if ($t -match 'QEMU|KVM|Proxmox|Standard PC \(') { return 'KVM' }
    if ($t -match '\bXen\b|HVM domU') { return 'Xen' }
    if ($Model -eq 'Virtual Machine') { return 'Hyper-V' }
    return ''
}

function Get-NestedVirtualizationAdvice([string] $Kind) {
    switch ($Kind) {
        'Hyper-V' { return 'on the Hyper-V host, with the VM off: Set-VMProcessor -VMName <vm> -ExposeVirtualizationExtensions $true' }
        'VMware' { return 'in the VM settings (VM off): Processors, tick "Virtualize Intel VT-x/EPT or AMD-V/RVI"' }
        'VirtualBox' { return 'in the VM settings (VM off): System, Processor, tick "Enable Nested VT-x/AMD-V"' }
        'KVM' { return 'on the host (Proxmox: VM, Hardware, Processors): set the CPU type to "host" and enable nested virtualization in the kvm module' }
        default { return 'enable nested virtualization for this virtual machine on its host' }
    }
}

# Report (see Get-VirtualizationReport) -> @{ Verdict = ok|needs-reboot|fixable|blocking; Lines = @{Level; Text; Fix}; Fixes }.
# Levels: ok, info, warn, fix (repairable: enable-features | bcdedit | vmcompute), fail (only a person can solve it).
function Get-VirtualizationVerdict($Report) {
    $lines = New-Object System.Collections.Generic.List[object]
    $add = { param($Level, $Text, $Fix = '') $lines.Add([pscustomobject]@{ Level = $Level; Text = $Text; Fix = $Fix }) }
    $needReboot = $false
    $kind = Get-VirtualMachineKind $Report.Model $Report.Manufacturer
    $vmcomputeRuns = ($Report.VmcomputeExists -and $Report.VmcomputeStatus -eq 'Running')

    if (-not $Report.HypervisorPresent -and -not $Report.FirmwareEnabled) {
        if ($kind) { & $add 'fail' "this Windows runs in a virtual machine ($kind) without nested virtualization: $(Get-NestedVirtualizationAdvice $kind)" }
        else { & $add 'fail' 'virtualization is off in the firmware: enable Intel VT-x / AMD-V (SVM) in the BIOS/UEFI setup, then restart' }
    } elseif ($kind -and -not $Report.FirmwareEnabled -and -not $vmcomputeRuns) {
        # In a VM "a hypervisor is present" is the host's one: it says nothing about nested virtualization.
        & $add 'warn' "this Windows runs in a virtual machine ($kind): if WSL fails to start, $(Get-NestedVirtualizationAdvice $kind)"
    } else { & $add 'ok' 'CPU virtualization is enabled' }

    $allEnabled = $true
    foreach ($f in @(@('Windows Subsystem for Linux', $Report.WslFeature), @('Virtual Machine Platform', $Report.VmpFeature))) {
        $name = $f[0]
        switch ($f[1]) {
            'enabled' { & $add 'ok' "Windows feature '$name' is enabled" }
            'disabled' { $allEnabled = $false; & $add 'fix' "Windows feature '$name' is not enabled" 'enable-features' }
            'pending' { $allEnabled = $false; $needReboot = $true; & $add 'warn' "Windows feature '$name' is enabled but waits for a restart" }
            default { $allEnabled = $false; & $add 'info' "Windows feature '$name': unknown (run from an administrator PowerShell)" }
        }
    }

    switch ($Report.LaunchType) {
        'auto' { & $add 'ok' 'boot setting hypervisorlaunchtype is Auto' }
        'off' { & $add 'fix' 'boot setting hypervisorlaunchtype is Off: the Windows hypervisor is not started (bcdedit /set hypervisorlaunchtype auto)' 'bcdedit' }
        'unset' {
            if (-not $Report.HypervisorPresent -and $allEnabled) { & $add 'fix' 'boot setting hypervisorlaunchtype is not set and the hypervisor is not running (bcdedit /set hypervisorlaunchtype auto)' 'bcdedit' }
            else { & $add 'info' 'boot setting hypervisorlaunchtype is not set' }
        }
        default { & $add 'info' 'boot setting hypervisorlaunchtype: unknown (run from an administrator PowerShell)' }
    }

    if (-not $Report.VmcomputeExists) {
        if ($Report.VmpFeature -eq 'enabled') { $needReboot = $true; & $add 'warn' 'the Host Compute Service (vmcompute) does not exist yet: restart Windows' }
        else { & $add 'info' 'the Host Compute Service (vmcompute) comes with Virtual Machine Platform' }
    } elseif ($Report.VmcomputeStartType -eq 'Disabled') {
        & $add 'fix' 'the Host Compute Service (vmcompute) is disabled' 'vmcompute'
    } elseif ($Report.VmcomputeStatus -eq 'Running') { & $add 'ok' 'the Host Compute Service (vmcompute) is running' }
    else { & $add 'info' "the Host Compute Service (vmcompute) is $("$($Report.VmcomputeStatus)".ToLower()) (Windows starts it on demand)" }

    $fixes = @($lines | Where-Object { $_.Level -eq 'fix' } | ForEach-Object { $_.Fix } | Select-Object -Unique)
    if ($Report.HypervisorPresent) { & $add 'ok' 'a hypervisor is running' }
    elseif ($Report.FirmwareEnabled -and $fixes.Count -eq 0 -and $allEnabled) {
        $needReboot = $true
        & $add 'warn' 'the Windows hypervisor is not running: restart Windows (Restart, not Shut down). If it persists, check that no BIOS option blocks it (VT-d, Secure Virtual Machine) and that no other virtualization product disabled it'
    } else { & $add 'info' 'the Windows hypervisor is not running yet' }

    $verdict = 'ok'
    if (@($lines | Where-Object { $_.Level -eq 'fail' }).Count -gt 0) { $verdict = 'blocking' }
    elseif ($fixes.Count -gt 0) { $verdict = 'fixable' }
    elseif ($needReboot) { $verdict = 'needs-reboot' }
    return @{ Verdict = $verdict; Lines = $lines.ToArray(); Fixes = $fixes }
}

# What to do about an error printed by wsl.exe (codes are the same in every display language).
function Get-WslErrorAdvice([string] $Text) {
    $t = "$Text"
    $a = New-Object System.Collections.Generic.List[string]
    if ($t -match 'HCS_E_SERVICE_NOT_AVAILABLE') { $a.Add('The Windows hypervisor or the Host Compute Service is not running. Run .\devms.ps1 doctor, then install -FixVirtualization, and restart Windows.') }
    if ($t -match 'HCS_E_HYPERV_NOT_INSTALLED|0x80370102') { $a.Add('WSL2 cannot start a virtual machine: enable VT-x / AMD-V in the BIOS (in a VM: nested virtualization) and the "Virtual Machine Platform" feature, then restart. .\devms.ps1 doctor says which.') }
    if ($t -match '0x80370114') { $a.Add('A required Windows component is missing or not started: enable "Virtual Machine Platform", restart Windows, then run .\devms.ps1 doctor.') }
    if ($t -match 'WSL_E_VM_MODE_INVALID_STATE') { $a.Add('The WSL virtual machine is in a bad state: restart Windows and run the install again.') }
    if ($t -match '0x8004032d|WSL_E_WSL_OPTIONAL_COMPONENT_REQUIRED') { $a.Add('The "Windows Subsystem for Linux" feature is not active: enable it (the install does), restart Windows and run again.') }
    if ($t -match '0x80070422') { $a.Add('A service WSL needs is disabled: set "WSL Service" / "LxssManager" and "Hyper-V Host Compute Service" (vmcompute) to Manual, or run install -FixVirtualization.') }
    if ($t -match 'ERROR_ALREADY_EXISTS|0x800700b7') { $a.Add('A distro or disk file with this name already exists: use -DistroName or -InstallDir (nothing existing was removed).') }
    if ($t -match 'ERROR_DISK_FULL|0x80070070') { $a.Add('The disk is full: free space or use -InstallDir on another drive.') }
    if ($a.Count -eq 0 -and $t -match 'Wsl/Service/') { $a.Add('The WSL service refused the operation: restart Windows, then run .\devms.ps1 doctor.') }
    return @($a)
}

function Get-ResumeTaskName([string] $Distro) { return "devMS ($Distro) resume" }
function Get-AccessFileName([string] $Distro) { if ($Distro -eq 'devms') { return 'devMS access.txt' }; return "devMS access ($Distro).txt" }

# One argument of a Windows command line.
function ConvertTo-CommandLineArgument([string] $Value) {
    if ($Value -match '"') { throw "cannot pass an argument containing a double quote: $Value" }
    if ($Value -and $Value -notmatch '[\s&|<>()^;,'']') { return $Value }
    return '"' + ($Value -replace '(\\+)$', '$1$1') + '"'   # a trailing backslash would escape the closing quote
}

# The powershell.exe arguments that run the same command again after the reboot. $Bound = the bound parameters of this run,
# $Overrides = values to use instead (absolute paths: the task does not start in the current folder), $Rest = extra words.
function Get-ResumeArguments([string] $ScriptPath, [string] $CommandName, [System.Collections.IDictionary] $Bound, [System.Collections.IDictionary] $Overrides = @{}, [string[]] $Rest = @()) {
    $all = @{}
    foreach ($k in $Bound.Keys) { $all[$k] = $Bound[$k] }
    foreach ($k in $Overrides.Keys) { if ($Overrides[$k]) { $all[$k] = $Overrides[$k] } }
    $out = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', (ConvertTo-CommandLineArgument $ScriptPath), (ConvertTo-CommandLineArgument $CommandName))
    foreach ($w in @($Rest)) { if ($w) { $out += ConvertTo-CommandLineArgument $w } }
    foreach ($k in ($all.Keys | Sort-Object)) {
        if ($k -in 'Command', 'Rest', 'Resumed', 'Reboot') { continue }
        $v = $all[$k]
        if ($v -is [switch] -or $v -is [bool]) { if ([bool]$v) { $out += "-$k" }; continue }
        if ("$v") { $out += "-$k"; $out += ConvertTo-CommandLineArgument "$v" }
    }
    return @($out + '-Resumed')
}

# ---------------------------------------------------------------------------------------------------------------------
# Windows / WSL probes (impure)
# ---------------------------------------------------------------------------------------------------------------------
function Test-IsAdmin {
    $id = [Security.Principal.WindowsIdentity]::GetCurrent()
    return (New-Object Security.Principal.WindowsPrincipal($id)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Get-WindowsFacts {
    $os = Get-CimInstance Win32_OperatingSystem
    $cs = Get-CimInstance Win32_ComputerSystem
    [pscustomobject]@{
        Build = [int]$os.BuildNumber; Caption = $os.Caption; IsServer = ($os.ProductType -ne 1)
        RamGb = [math]::Round($cs.TotalPhysicalMemory / 1GB, 1); FreeRamGb = [math]::Round($os.FreePhysicalMemory / 1MB, 1)
        Arch = $env:PROCESSOR_ARCHITECTURE; Cores = [int]$cs.NumberOfLogicalProcessors
    }
}

# wsl.exe writes list output as UTF-16.
function Get-WslDistros {
    if (-not (Get-Command wsl.exe -ErrorAction SilentlyContinue)) { return @() }
    # Exit code first: without WSL, "wsl --list" prints an explanation that must not be read as distro names.
    $r = Invoke-WslCaptured @('--list', '--quiet') -NoStderr
    if ($r.ExitCode -ne 0 -or -not $r.Output) { return @() }
    return @($r.Output -split "`n")
}

# Run wsl.exe and return @{ ExitCode; Output } with its UTF-16 messages readable.
function Invoke-WslCaptured([string[]] $WslArgs, [switch] $NoStderr) {
    $oldEap = $ErrorActionPreference; $oldUtf8 = $env:WSL_UTF8; $oldEnc = $null
    try {
        $env:WSL_UTF8 = $null
        try { $oldEnc = [Console]::OutputEncoding; [Console]::OutputEncoding = [Text.Encoding]::Unicode } catch { }
        $ErrorActionPreference = 'Continue'   # stderr of a native command must not be fatal
        if ($NoStderr) { $out = @($null | & wsl.exe @WslArgs 2>$null) }
        else { $out = @($null | & wsl.exe @WslArgs 2>&1 | ForEach-Object { if ($_ -is [Management.Automation.ErrorRecord]) { $_.Exception.Message } else { "$_" } }) }
        $rc = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $oldEap; $env:WSL_UTF8 = $oldUtf8
        if ($oldEnc) { try { [Console]::OutputEncoding = $oldEnc } catch { } }
    }
    return @{ ExitCode = $rc; Output = (ConvertFrom-WslOutput $out) }
}

function Get-WslPackageInfo {
    if (-not (Get-Command wsl.exe -ErrorAction SilentlyContinue)) { return (Get-WslPackageState $false 1 '') }
    $r = Invoke-WslCaptured @('--version') -NoStderr
    return (Get-WslPackageState $true $r.ExitCode $r.Output)
}

# Does the wsl.exe that is there work at all (a built-in WSL with its kernel does)?
function Test-WslUsable {
    if (-not (Get-Command wsl.exe -ErrorAction SilentlyContinue)) { return $false }
    return ((Invoke-WslCaptured @('--status') -NoStderr).ExitCode -eq 0)
}

# enabled | disabled | pending | unknown. Win32_OptionalFeature answers without administrator rights.
function Get-WslFeatureState([string] $Name) {
    if (Get-Command Get-WindowsOptionalFeature -ErrorAction SilentlyContinue) {
        try {
            $state = "$((Get-WindowsOptionalFeature -Online -FeatureName $Name -ErrorAction Stop).State)"
            if ($state -eq 'Enabled') { return 'enabled' }
            if ($state -eq 'EnablePending') { return 'pending' }
            if ($state) { return 'disabled' }
        } catch { }
    }
    try {
        $c = Get-CimInstance Win32_OptionalFeature -Filter "Name='$Name'" -ErrorAction Stop
        if ($c) { if ($c.InstallState -eq 1) { return 'enabled' } else { return 'disabled' } }
    } catch { }
    return 'unknown'
}

# Read-only probes for Get-VirtualizationVerdict.
function Get-VirtualizationReport {
    $cs = Get-CimInstance Win32_ComputerSystem
    $cpu = Get-CimInstance Win32_Processor | Select-Object -First 1
    $bcd = @(); $rc = 1
    $old = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
    try { $bcd = @(& bcdedit.exe /enum '{current}' 2>$null); $rc = $LASTEXITCODE } catch { } finally { $ErrorActionPreference = $old }
    $svc = Get-Service -Name vmcompute -ErrorAction SilentlyContinue
    $start = ''
    if ($svc) { $w = Get-CimInstance Win32_Service -Filter "Name='vmcompute'" -ErrorAction SilentlyContinue; if ($w) { $start = "$($w.StartMode)" } }
    [pscustomobject]@{
        FirmwareEnabled = [bool]$cpu.VirtualizationFirmwareEnabled; HypervisorPresent = [bool]$cs.HypervisorPresent
        LaunchType = (Get-BcdLaunchType $bcd $rc)
        VmcomputeExists = [bool]$svc; VmcomputeStatus = $(if ($svc) { "$($svc.Status)" } else { '' }); VmcomputeStartType = $start
        Model = "$($cs.Model)"; Manufacturer = "$($cs.Manufacturer)"
        WslFeature = (Get-WslFeatureState 'Microsoft-Windows-Subsystem-Linux'); VmpFeature = (Get-WslFeatureState 'VirtualMachinePlatform')
    }
}

function Write-VerdictLines($Verdict) {
    foreach ($l in $Verdict.Lines) {
        switch ($l.Level) {
            'ok' { Write-Ok $l.Text }
            'info' { Write-Info $l.Text }
            'warn' { Write-Warn $l.Text }
            'fix' { Write-Warn "$($l.Text) [fixable]" }
            'fail' { Write-Fail $l.Text }
        }
    }
}

# -FixVirtualization: repair what the verdict marked fixable (the features are enabled by Install-WslFeatures). Returns
# $true when a reboot is needed.
function Repair-Virtualization($Verdict) {
    $reboot = $false; $script:VmcomputeFailed = $false
    if ($Verdict.Fixes -contains 'bcdedit') {
        Do-Step 'bcdedit /set hypervisorlaunchtype auto' {
            & bcdedit.exe /set hypervisorlaunchtype auto | Out-Null
            if ($LASTEXITCODE -ne 0) { throw 'bcdedit /set hypervisorlaunchtype auto failed (administrator PowerShell needed)' }
        }
        $reboot = $true
    }
    if ($Verdict.Fixes -contains 'vmcompute') {
        Do-Step 'set the Host Compute Service (vmcompute) to Manual and start it' {
            try { Set-Service -Name vmcompute -StartupType Manual; Start-Service -Name vmcompute }
            catch { Write-Warn "vmcompute did not start ($($_.Exception.Message)): a reboot may solve it"; $script:VmcomputeFailed = $true }
        }
        if ($script:VmcomputeFailed) { $reboot = $true }
    }
    return $reboot
}

function Invoke-WslRoot([string[]] $WslArgs, [switch] $Quiet) {
    $all = @('-d', $script:Distro, '-u', 'root') + $WslArgs
    # docker compose reports progress on stderr. With stderr redirected (2>&1, *> file, a transcript-less host) Windows
    # PowerShell turns each line into an error record, which $ErrorActionPreference = 'Stop' would make fatal: print them.
    $old = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        if ($Quiet) { & wsl.exe @all 2>&1 | Out-Null }
        else { & wsl.exe @all 2>&1 | ForEach-Object { if ($_ -is [Management.Automation.ErrorRecord]) { $_.Exception.Message } else { $_ } } | Out-Host }
        $rc = $LASTEXITCODE
    } finally { $ErrorActionPreference = $old }
    return $rc
}

function Get-DistroIpAddress {
    $out = & wsl.exe -d $script:Distro -u root --exec hostname -I 2>$null
    if (-not $out) { return $null }
    return ("$out" -split '\s+' | Where-Object { $_ -match '^\d+\.\d+\.\d+\.\d+$' } | Select-Object -First 1)
}

# Where WSL keeps the distro's virtual disk (it may differ from -InstallDir on a later run). $null if unknown.
function Get-DistroBasePath {
    $key = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Lxss'
    foreach ($k in (Get-ChildItem $key -ErrorAction SilentlyContinue)) {
        $p = Get-ItemProperty $k.PSPath -ErrorAction SilentlyContinue
        if ($p -and $p.PSObject.Properties['DistributionName'] -and $p.DistributionName -eq $script:Distro) { return ($p.BasePath -replace '^\\\\\?\\', '') }
    }
    return $null
}

# Is a TCP port listening inside our distro? (a wslrelay holder on a re-run is then our own localhost forwarding)
function Test-DistroListens([int] $Port) {
    if ((Get-WslDistros) -notcontains $script:Distro) { return $false }
    $out = & wsl.exe -d $script:Distro -u root --exec ss -Hltn "sport = :$Port" 2>$null
    return [bool]("$out".Trim())
}

# The boot helper (task action) and its keep-alive wsl.exe outlive Unregister-ScheduledTask: stop them by command line.
function Stop-BootHelpers {
    $boot = "$($script:Distro)-boot.ps1"
    foreach ($p in @(Get-CimInstance Win32_Process -Filter "Name='powershell.exe' OR Name='wsl.exe'" -ErrorAction SilentlyContinue)) {
        $cl = [string]$p.CommandLine
        $mine = ($cl -like "*$boot*") -or ($p.Name -eq 'wsl.exe' -and $cl -like "*-d $($script:Distro) -u root --exec /bin/sleep infinity*")
        if ($mine) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }
    }
}

function Get-HostLanIp {
    try {
        $route = Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction Stop | Sort-Object RouteMetric | Select-Object -First 1
        $ip = Get-NetIPAddress -InterfaceIndex $route.InterfaceIndex -AddressFamily IPv4 -ErrorAction Stop | Select-Object -First 1
        return $ip.IPAddress
    } catch { return '127.0.0.1' }
}

# Language-independent: Get-WindowsOptionalFeature returns the State enum whatever the display language. dism.exe output is
# localized ("Etat : Active" on French Windows), so the fallback asks dism for English output (/English).
function Test-WslFeatureEnabled([string] $Name) {
    if (Get-Command Get-WindowsOptionalFeature -ErrorAction SilentlyContinue) {
        try {
            $feat = Get-WindowsOptionalFeature -Online -FeatureName $Name -ErrorAction Stop
            if ($null -ne $feat) { return ("$($feat.State)" -eq 'Enabled') }
        } catch { }
    }
    $out = @(& dism.exe /online /get-featureinfo /featurename:$Name /English 2>$null)
    foreach ($l in $out) { if ($l -match '^\s*State\s*:\s*(\w+)') { return ($Matches[1] -eq 'Enabled') } }
    return $false
}

function Install-WslFeatures {
    $changed = $false
    foreach ($f in 'Microsoft-Windows-Subsystem-Linux', 'VirtualMachinePlatform') {
        if (Test-WslFeatureEnabled $f) { Write-Ok "$f is enabled"; continue }
        Do-Step "enable Windows feature $f" { & dism.exe /online /enable-feature /featurename:$f /all /norestart | Out-Null }
        $changed = $true
    }
    return $changed
}

function Test-WindowsPorts([int[]] $Ports) {
    $listeners = @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object { $Ports -contains $_.LocalPort })
    $procs = @{}
    foreach ($p in (Get-Process -ErrorAction SilentlyContinue)) { $procs[[int]$p.Id] = $p.ProcessName }
    $holders = Get-PortHolders -Ports $Ports -Listeners $listeners -ProcessById $procs
    # Our own portproxy listens through iphlpsvc: not a conflict.
    return @($holders | Where-Object { $_.Process -ne 'svchost' })
}

# ---------------------------------------------------------------------------------------------------------------------
# install
# ---------------------------------------------------------------------------------------------------------------------
function Copy-TextLf([string] $From, [string] $To) {
    $bytes = [IO.File]::ReadAllBytes($From)
    $text = [Text.Encoding]::UTF8.GetString($bytes) -replace "`r`n", "`n"
    New-Item -ItemType Directory -Force -Path (Split-Path $To) | Out-Null
    [IO.File]::WriteAllBytes($To, (New-Object Text.UTF8Encoding($false)).GetBytes($text))
}

# Stage the files devms.sh needs in a temp dir (LF line endings), ready to be copied into the distro.
function New-StagingDir([string] $Source, [string] $ConfPath) {
    $stage = Join-Path ([IO.Path]::GetTempPath()) ("devms-stage-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
    New-Item -ItemType Directory -Force -Path $stage | Out-Null
    foreach ($f in 'devms.sh', 'compose.yml') { Copy-TextLf (Join-Path $Source $f) (Join-Path $stage $f) }
    foreach ($f in Get-ChildItem (Join-Path $Source 'postgres-init') -File) { Copy-TextLf $f.FullName (Join-Path $stage "postgres-init\$($f.Name)") }
    $minio = @((Join-Path $Source 'assets\minio'), (Join-Path $Source '..\..\infra\minio')) | Where-Object { Test-Path (Join-Path $_ 'bootstrap.sh') } | Select-Object -First 1
    $theme = @((Join-Path $Source 'assets\keycloak-theme\dms'), (Join-Path $Source '..\..\infra\keycloak\themes\dms')) | Where-Object { Test-Path (Join-Path $_ 'login') } | Select-Object -First 1
    if (-not $minio -or -not $theme) { throw 'MinIO bootstrap files / Keycloak theme not found next to devms.ps1 (use the bundle made by tools/devms/save-images.mjs, or run from the repository).' }
    foreach ($f in Get-ChildItem $minio -File) { Copy-TextLf $f.FullName (Join-Path $stage "assets\minio\$($f.Name)") }
    # The theme holds fonts (binary): copy as is.
    Copy-Item -Recurse -Force $theme (Join-Path $stage 'assets\keycloak-theme\dms') -ErrorAction Stop
    if ($ConfPath) { Copy-TextLf $ConfPath (Join-Path $stage 'devms.conf') }
    return $stage
}

# A file of the offline bundle, checked against its .sha256 file (and the SHA256 listed in MANIFEST.txt).
function Confirm-BundleFile([string] $Path, [string] $Bundle, [string] $Label) {
    $name = Split-Path $Path -Leaf
    $want = ((Get-Content "$Path.sha256" -TotalCount 1) -split '\s+')[0].ToLower()
    $got = (Get-FileHash -Algorithm SHA256 -Path $Path).Hash.ToLower()
    if ($got -ne $want) { throw "checksum mismatch for $name (got $got, expected $want): the bundle is damaged" }
    $manifest = @(Get-Content (Join-Path $Bundle 'MANIFEST.txt') | Where-Object { $_ -match ('^' + $got + '\s+') })
    if ($manifest.Count -eq 0) { Write-Warn "$name is not listed in MANIFEST.txt with this checksum" }
    Write-Ok "$Label verified (SHA256)"
}

# The bundled Ubuntu 24.04 rootfs, verified.
function Get-BundleRootfs([string] $Bundle, [string] $Arch) {
    $a = if ($Arch -match 'ARM') { 'arm64' } else { 'amd64' }
    $f = @(Get-ChildItem (Join-Path $Bundle 'windows') -Filter "ubuntu-24.04*-wsl-$a.wsl" | Select-Object -First 1)
    if ($f.Count -eq 0) { throw "no ubuntu-24.04 WSL root filesystem for $a in $Bundle\windows" }
    Confirm-BundleFile $f[0].FullName $Bundle 'bundled root filesystem'
    return $f[0].FullName
}

# Install the WSL package when "wsl --version" does not work. Returns $true when a reboot is needed.
function Install-WslPackage([string] $Bundle, [string] $Arch) {
    $info = Get-WslPackageInfo
    if ($info.State -eq 'modern') { Write-Ok "WSL $($info.Version) is installed"; return $false }
    Write-Info $(if ($info.State -eq 'missing') { 'WSL is not installed' } else { 'only the Windows built-in wsl.exe is present (no WSL package)' })
    if (@(Get-WslDistros).Count -gt 0) { Write-Warn 'installing WSL restarts it: the distros that are running (Docker Desktop too) will be stopped by Windows' }
    if ($Bundle) {
        $names = @(Get-ChildItem (Join-Path $Bundle 'windows') -Filter 'wsl.*.msi' -ErrorAction SilentlyContinue | ForEach-Object { $_.Name })
        $name = Select-BundleWslMsi $names $Arch
        if (-not $name) {
            if (Test-WslUsable) { Write-Warn 'the bundle has no WSL installer: keeping the built-in WSL'; return $false }
            throw 'WSL is not installed and the offline bundle has no wsl.<version>.msi: rebuild it with node tools/devms/save-images.mjs --offline, or copy the .msi from github.com/microsoft/WSL/releases to this machine and install it'
        }
        $msi = (Resolve-Path (Join-Path $Bundle "windows\$name")).Path
        Confirm-BundleFile $msi $Bundle 'bundled WSL installer'
        $log = Join-Path ([IO.Path]::GetTempPath()) 'devms-wsl-msi.log'
        Write-Info "msiexec /i $name /qn /norestart (log: $log)"
        $p = Start-Process -FilePath msiexec.exe -ArgumentList "/i `"$msi`" /qn /norestart /l*v `"$log`"" -Wait -PassThru
        $result = Get-MsiExitResult $p.ExitCode
        if ($result -eq 'failed') { throw "the WSL installer failed (msiexec exit code $($p.ExitCode)). Log: $log" }
        if ($result -eq 'reboot') { return $true }
    } else {
        Write-Info 'wsl --install --no-distribution (downloads WSL, this can take several minutes)'
        $r = Invoke-WslCaptured @('--install', '--no-distribution')
        if ($r.ExitCode -ne 0) {
            Write-Warn "that failed ($($r.ExitCode)): trying wsl --update --web-download"
            $first = $r.Output
            $r = Invoke-WslCaptured @('--update', '--web-download')
            if ($r.ExitCode -ne 0) {
                if (Test-WslUsable) { Write-Warn "WSL could not be updated, keeping the built-in one: $($r.Output)"; return $false }
                $advice = @(Get-WslErrorAdvice "$first`n$($r.Output)") -join "`n"
                throw "WSL could not be installed.`n$first`n$($r.Output)`n$advice`nYou can install it by hand from github.com/microsoft/WSL/releases (wsl.<version>.msi), then run this again."
            }
        }
    }
    $after = Get-WslPackageInfo
    if ($after.State -eq 'modern') { Write-Ok "WSL $($after.Version) installed"; return $false }
    return $true
}

function Import-DevmsDistro([string] $Dir, [string] $Rootfs, [string] $Arch) {
    New-Item -ItemType Directory -Force -Path $Dir | Out-Null
    $downloaded = -not $Rootfs
    if (-not $Rootfs) {
        [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
        $base = Get-RootfsBase $Arch
        $sums = Get-WebTextLines "$base/SHA256SUMS"
        $name = Select-RootfsFileName $sums $Arch
        if (-not $name) { throw "no Ubuntu 24.04 WSL image listed in $base/SHA256SUMS" }
        $Rootfs = Join-Path ([IO.Path]::GetTempPath()) $name
        Write-Info "downloading $base/$name (about 350 MB)"
        $ProgressPreference = 'SilentlyContinue'   # the progress bar makes 5.1 downloads many times slower
        Invoke-WebRequest -UseBasicParsing -Uri "$base/$name" -OutFile $Rootfs
        $want = Get-ExpectedSha256 $sums $name
        if (-not $want) { throw "no checksum for $name in SHA256SUMS" }
        $got = (Get-FileHash -Algorithm SHA256 -Path $Rootfs).Hash.ToLower()
        if ($got -ne $want) { Remove-Item -Force $Rootfs; throw "checksum mismatch for $name (got $got, expected $want)" }
        Write-Ok 'root filesystem verified (SHA256)'
    }
    # Only a distro that this call creates may be removed after a failure.
    $mine = ((Get-WslDistros) -notcontains $script:Distro) -and (-not (Get-DistroBasePath)) -and (-not (Test-Path (Join-Path $Dir 'ext4.vhdx')))
    $r = Invoke-WslCaptured @('--import', $script:Distro, $Dir, $Rootfs, '--version', '2')
    $rc = $r.ExitCode
    # The download (about 370 MB in %TEMP%) is not needed once imported; a -RootfsPath file given by the user is kept.
    if ($downloaded) { Remove-Item -Force $Rootfs -ErrorAction SilentlyContinue }
    if ($rc -ne 0) {
        $base = Get-DistroBasePath
        if ($mine -and $base -and $base.TrimEnd('\') -eq $Dir.TrimEnd('\')) {
            Write-Info "removing the half-created distro '$($script:Distro)'"
            $null = Invoke-WslCaptured @('--unregister', $script:Distro)
        }
        $advice = @(Get-WslErrorAdvice $r.Output)
        if ($advice.Count -eq 0) { $advice = @('Run .\devms.ps1 doctor for a diagnosis.') }
        throw "wsl --import failed ($rc). WSL says:`n$($r.Output)`nWhat to do: $($advice -join ' ')"
    }
}

function Set-DistroConfig {
    $conf = (Get-WslConfText).Replace("`r", '')
    $b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($conf))
    & wsl.exe -d $script:Distro -u root --exec /bin/sh -c "echo $b64 | base64 -d > /etc/wsl.conf"
    if ($LASTEXITCODE -ne 0) { throw 'cannot write /etc/wsl.conf' }
    # Only this distro: --terminate, never --shutdown (that would stop the user's other distros and Docker Desktop).
    & wsl.exe --terminate $script:Distro | Out-Null
    Start-Sleep -Seconds 3
}

function Copy-ToDistro([string] $Stage) {
    $null = Invoke-WslRoot @('--exec', '/bin/sh', '-c', 'rm -rf /root/devms-src && mkdir -p /root/devms-src') -Quiet
    $dest = "\\wsl.localhost\$($script:Distro)\root\devms-src"
    $tries = 0
    while (-not (Test-Path $dest) -and $tries -lt 20) { Start-Sleep -Seconds 1; $tries++ }
    if (-not (Test-Path $dest)) { throw "cannot reach the distro file system at $dest" }
    Copy-Item -Recurse -Force (Join-Path $Stage '*') $dest
}

function Set-WindowsNetworking([int[]] $Ports, [bool] $Mirrored) {
    Do-Step 'start the IP Helper service (needed by netsh portproxy)' { Set-Service iphlpsvc -StartupType Automatic; Start-Service iphlpsvc -ErrorAction SilentlyContinue }
    if (-not $Mirrored) {
        $ip = Get-DistroIpAddress
        if (-not $ip) { throw 'cannot read the distro IP address' }
        foreach ($c in (Get-PortProxyCommands $Ports $ip)) {
            Do-Step "netsh $c" { & netsh.exe ($c -split ' ') | Out-Null }
        }
    }
    $rule = Get-FirewallRuleName $script:Distro
    Do-Step "firewall rule '$rule' (TCP $($Ports -join ','))" {
        Get-NetFirewallRule -DisplayName $rule -ErrorAction SilentlyContinue | Remove-NetFirewallRule
        New-NetFirewallRule -DisplayName $rule -Direction Inbound -Protocol TCP -LocalPort $Ports -Action Allow -Profile Any | Out-Null
    }
    if ($Mirrored) { Write-Info 'Mirrored networking: if the distro is not reachable from the LAN, allow it in the Hyper-V firewall (Set-NetFirewallHyperVVMSetting -Name ''{40E0AC32-46A5-438A-A0B2-2B479E8F2E90}'' -DefaultInboundAction Allow).' }
}

function Register-BootTask([int[]] $Ports) {
    $dir = Join-Path $env:ProgramData 'devms'
    $boot = Join-Path $dir "$($script:Distro)-boot.ps1"
    $name = Get-TaskName $script:Distro
    Do-Step "write $boot and register the scheduled task '$name' (at startup, as $env:USERDOMAIN\$env:USERNAME)" {
        New-Item -ItemType Directory -Force -Path $dir | Out-Null
        # A re-run must not leave the previous helper running its old copy of the script.
        if (Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue) { Stop-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue }
        Stop-BootHelpers
        Set-Content -Path $boot -Value (Get-BootScriptText) -Encoding ASCII
        $arg = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$boot`" -Distro $($script:Distro) -Ports $($Ports -join ',')"
        $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $arg
        $trigger = New-ScheduledTaskTrigger -AtStartup
        # WSL distros belong to the Windows user that imported them, so the task runs as that user (S4U: no stored password).
        $principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType S4U -RunLevel Highest
        $settings = New-ScheduledTaskSettingsSet -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
        Set-Content -Path (Join-Path $dir "$($script:Distro)-ports.txt") -Value ($Ports -join ',') -Encoding ASCII
        Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
        Start-ScheduledTask -TaskName $name
    }
}

function Invoke-WindowsPreflight([hashtable] $Conf, [int[]] $Ports, [string] $Network = 'internet') {
    Write-Step 'Windows preflight checks'
    function Fail([string] $m) { if ($SkipChecks) { Write-Warn "$m (ignored: -SkipChecks)" } else { Write-Fail $m; $script:PfFails++ } }
    $script:PfFails = 0
    if (Test-IsAdmin) { Write-Ok 'running as administrator' } elseif ($script:IsDry) { Write-Warn 'not elevated (a real run needs an administrator PowerShell)' } else { Fail 'run this script from an elevated (administrator) PowerShell' }
    $f = Get-WindowsFacts
    if (Test-SupportedWindowsBuild $f.Build $f.IsServer) { Write-Ok "$($f.Caption) (build $($f.Build))" } else { Fail "$($f.Caption) build $($f.Build) is not supported (Windows 10 21H2+, Windows 11, Server 2022/2025)" }
    $script:Virt = Get-VirtualizationVerdict (Get-VirtualizationReport)
    foreach ($l in $script:Virt.Lines) {
        if ($l.Level -eq 'fail') { Fail $l.Text }
        elseif ($l.Level -eq 'fix' -and $l.Fix -eq 'enable-features') { Write-Info "$($l.Text) (the install enables it)" }
        elseif ($l.Level -eq 'fix' -and -not $FixVirtualization) { Fail "$($l.Text): re-run with -FixVirtualization to let devMS repair it" }
        elseif ($l.Level -eq 'fix') { Write-Warn "$($l.Text): will be repaired (-FixVirtualization)" }
        elseif ($l.Level -eq 'warn') { Write-Warn $l.Text }
        elseif ($l.Level -eq 'ok') { Write-Ok $l.Text }
    }
    if ($f.Arch -match 'ARM') { Write-Warn 'ARM64 Windows: the arm64 images must exist in your registry' }
    if ($f.RamGb -ge 16) { Write-Ok "RAM: $($f.RamGb) GB" }
    elseif ($f.RamGb -ge 12) { Write-Warn "RAM: $($f.RamGb) GB. WSL2 gives a distro 50% of the host RAM by default (devMS needs 8 GB): set memory=8GB in .wslconfig or add RAM" }
    else { Fail "RAM: $($f.RamGb) GB: at least 12 GB (16 GB recommended) is required to give 8 GB to WSL2" }
    if ($f.Cores -ge 4) { Write-Ok "CPU: $($f.Cores) logical processors" } else { Fail "$($f.Cores) logical processors: at least 4 required" }
    $drive = (Split-Path -Qualifier $script:InstallPath).TrimEnd(':')
    $free = [math]::Round((Get-PSDrive -Name $drive).Free / 1GB, 0)
    if ($free -ge 60) { Write-Ok "disk: $free GB free on ${drive}:" } else { Fail "disk: $free GB free on ${drive}: (at least 60 GB needed: the distro's virtual disk lives there)" }
    $holders = @(Test-WindowsPorts $Ports | Sort-Object Port, Process -Unique)
    # On a re-run, wslrelay (WSL's localhost forwarding) holds the ports for our own distro: not a conflict.
    $relayed = @($holders | Where-Object { $_.Process -eq 'wslrelay' } | Where-Object { Test-DistroListens $_.Port })
    foreach ($h in $relayed) { Write-Ok "Windows port $($h.Port) is relayed by WSL to the '$($script:Distro)' distro itself" }
    $holders = @($holders | Where-Object { $relayed -notcontains $_ })
    foreach ($h in $holders) { Fail "Windows port $($h.Port) is used by $($h.Process) (pid $($h.Pid)). Docker Desktop or IIS must release it (or change DEVMS_HTTP_PORT / DEVMS_HTTPS_PORT)" }
    if (-not $holders -and -not $relayed) { Write-Ok "Windows ports $($Ports -join ', ') are free" }
    # Public-DNS and public-address checks only where they make sense: never in LAN/offline mode (no network call there).
    if ($Network -eq 'internet' -and $Conf['DEVMS_DOMAIN'] -ne 'test') { Test-WindowsDns $Conf }
    if ($script:PfFails -gt 0 -and -not $script:IsDry) { throw "$($script:PfFails) preflight check(s) failed (fix them, or re-run with -SkipChecks at your own risk)" }
}

function Test-WindowsDns([hashtable] $Conf) {
    $base = $Conf['DEVMS_DOMAIN']
    $pub = $null
    try { $pub = (Invoke-RestMethod -UseBasicParsing -Uri 'https://api.ipify.org' -TimeoutSec 5).ToString().Trim() } catch { $pub = $null }
    foreach ($h in @("auth.$base", "$($Conf['DEVMS_COMPANY_SLUG']).$base")) {
        $ips = @()
        try { $ips = @(Resolve-DnsName -Name $h -Type A -ErrorAction Stop | Where-Object { $_.IPAddress } | ForEach-Object { $_.IPAddress }) } catch { $ips = @() }
        if ($ips.Count -eq 0) { Write-Warn "DNS: $h does not resolve. Create A records for <slug>.$base, auth.$base, s3.$base, platform.$base (or *.$base) pointing to this machine's public address"; continue }
        if ($pub -and ($ips -contains $pub)) { Write-Ok "DNS: $h -> $($ips -join ', ')" }
        else { Write-Warn "DNS: $h resolves to $($ips -join ', ') but this machine's public address is $pub (Let's Encrypt needs ports 80/443 of this machine reachable under that name)" }
    }
}

function Unregister-ResumeTask {
    $name = Get-ResumeTaskName $script:Distro
    if (Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue) {
        try { Unregister-ScheduledTask -TaskName $name -Confirm:$false; Write-Info "removed the scheduled task '$name'" }
        catch { Write-Warn "could not remove the scheduled task '$name': $($_.Exception.Message)" }
    }
}

# A reboot is needed: register the one-shot task that continues at the next sign-in, ask, and stop (exit 3).
function Request-DevmsReboot([System.Collections.IDictionary] $Paths) {
    if ($Resumed) { throw 'Windows still asks for a change after the restart. Run .\devms.ps1 doctor to see what is missing (BIOS virtualization, hypervisor), fix it, then run install again (-SkipChecks ignores the diagnosis).' }
    Write-Warn 'a REBOOT of Windows is required to finish setting up WSL'
    if ($NoResume) { Write-Info 'restart the machine, then run this command again'; exit 3 }
    $who = "$env:USERDOMAIN\$env:USERNAME"
    $name = Get-ResumeTaskName $script:Distro
    $arguments = @(Get-ResumeArguments $PSCommandPath 'install' $script:BoundParams $Paths) -join ' '
    try {
        $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $arguments -WorkingDirectory $PSScriptRoot
        $trigger = New-ScheduledTaskTrigger -AtLogOn -User $who
        # Interactive: the window is visible, and it shows the one-time password at the end.
        $principal = New-ScheduledTaskPrincipal -UserId $who -LogonType Interactive -RunLevel Highest
        $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
        Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
    } catch {
        Write-Warn "cannot register the resume task ($($_.Exception.Message)): after the restart, run this command again"
        exit 3
    }
    Write-Ok "after the restart, sign in as $who : the install continues by itself in a new window (task '$name')"
    $go = [bool]$Reboot
    if (-not $go -and -not $Yes) { try { $go = ((Read-Host '    Reboot now? [y/N]') -match '^[Yy]') } catch { $go = $false } }
    if ($go) {
        try { Restart-Computer } catch { Write-Warn "Windows did not restart ($($_.Exception.Message)): restart it yourself" }
    } else { Write-Info 'restart Windows when convenient (save your work first)' }
    exit 3
}

# The access summary written by devms.sh, copied to the Desktop and %ProgramData%\devms (it holds no password).
function Save-AccessCopy {
    $source = "\\wsl.localhost\$($script:Distro)\opt\devms\ACCESS.txt"
    if (-not (Test-Path $source)) { Write-Warn "no access summary yet ($source)"; return }
    $text = [IO.File]::ReadAllText($source) -replace "`r?`n", "`r`n"
    $dataDir = Join-Path $env:ProgramData 'devms'
    $targets = @((Join-Path $dataDir "$($script:Distro)-access.txt"))
    $desktop = [Environment]::GetFolderPath('Desktop')
    if ($desktop) { $targets += Join-Path $desktop (Get-AccessFileName $script:Distro) }
    foreach ($t in $targets) {
        try { New-Item -ItemType Directory -Force -Path (Split-Path $t) | Out-Null; [IO.File]::WriteAllText($t, $text, [Text.Encoding]::UTF8); Write-Ok "access summary: $t" }
        catch { Write-Warn "cannot write ${t}: $($_.Exception.Message)" }
    }
}

function Invoke-Doctor {
    Write-Step "devMS doctor $script:DevmsPsVersion (read-only)"
    if (-not (Test-IsAdmin)) { Write-Info 'not elevated: some settings cannot be read (run from an administrator PowerShell for the full report)' }
    $f = Get-WindowsFacts
    if (Test-SupportedWindowsBuild $f.Build $f.IsServer) { Write-Ok "$($f.Caption) (build $($f.Build))" } else { Write-Warn "$($f.Caption) build $($f.Build) is not supported" }
    Write-Info "RAM $($f.RamGb) GB, $($f.Cores) logical processors, $($f.Arch)"
    Write-Step 'Virtualization'
    $v = Get-VirtualizationVerdict (Get-VirtualizationReport)
    Write-VerdictLines $v
    Write-Step 'WSL'
    $pkg = Get-WslPackageInfo
    switch ($pkg.State) {
        'modern' { Write-Ok "WSL package $($pkg.Version)" }
        'inbox' { Write-Warn 'no WSL package (only the Windows built-in wsl.exe): install adds it' }
        default { Write-Warn 'WSL is not installed: install adds it' }
    }
    if ((Get-WslDistros) -contains $script:Distro) { Write-Ok "distro '$($script:Distro)' exists" } else { Write-Info "distro '$($script:Distro)' is not installed" }
    if (Get-ScheduledTask -TaskName (Get-ResumeTaskName $script:Distro) -ErrorAction SilentlyContinue) { Write-Warn 'an install is waiting to resume at the next sign-in' }
    Write-Step "Verdict: $($v.Verdict)"
    switch ($v.Verdict) {
        'ok' { Write-Ok 'virtualization is ready for WSL2' }
        'needs-reboot' { Write-Info 'restart Windows, then run doctor again' }
        'fixable' {
            if (@($v.Fixes | Where-Object { $_ -ne 'enable-features' }).Count -gt 0) { Write-Info 'repair with: .\devms.ps1 install -FixVirtualization   (administrator)' }
            else { Write-Info 'the install enables the missing features: .\devms.ps1 install   (administrator)' }
        }
        'blocking' { Write-Info 'fix the [error] line(s) above first' }
    }
    if ($v.Verdict -ne 'ok') { exit 1 }
}

# The offline bundle folder: -Offline <folder|.tar>, or detected next to this script (the bundle root holding MANIFEST.txt,
# or an offline\ folder). A .tar is extracted with tar.exe into a temp folder (removed at the end). Returns $null when online.
function Resolve-OfflineBundle {
    $src = $Offline
    if (-not $src -or $src -eq 'auto') {
        foreach ($d in @((Join-Path $PSScriptRoot 'offline'), (Join-Path $PSScriptRoot '..'))) {
            if (Test-Path (Join-Path $d 'MANIFEST.txt')) { $src = (Resolve-Path $d).Path; break }
        }
        if ($Offline -eq 'auto' -and (-not $src -or $src -eq 'auto')) { throw '-Offline: no offline bundle found next to the script (expected offline\ or the bundle root holding MANIFEST.txt)' }
        if (-not $src -or $src -eq 'auto') { return $null }
    }
    if (-not (Test-Path $src)) { throw "offline bundle not found: $src" }
    $item = Get-Item $src
    if ($item.PSIsContainer) {
        if (-not (Test-Path (Join-Path $item.FullName 'MANIFEST.txt'))) {
            $inner = @(Get-ChildItem $item.FullName -Directory | Where-Object { Test-Path (Join-Path $_.FullName 'MANIFEST.txt') })
            if ($inner.Count -eq 1) { return $inner[0].FullName }
        }
        return $item.FullName
    }
    if ($script:IsDry) { Write-Info "[dry-run] $src is a .tar: it would be extracted with tar.exe first"; return $null }
    $tmp = Join-Path ([IO.Path]::GetTempPath()) ('devms-offline-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
    New-Item -ItemType Directory -Force -Path $tmp | Out-Null
    $script:OfflineTmp = $tmp
    Write-Info "extracting $src to $tmp (removed when the install ends)"
    & tar.exe -xf $item.FullName -C $tmp
    if ($LASTEXITCODE -ne 0) { throw "tar.exe could not extract ${src}" }
    $root = @(Get-ChildItem $tmp -Recurse -Filter MANIFEST.txt | Sort-Object { $_.FullName.Length } | Select-Object -First 1)
    if ($root.Count -eq 0) { throw "no MANIFEST.txt in ${src}: not a devMS offline bundle" }
    return $root[0].DirectoryName
}

# Copy the LAN client files out of the distro, then (only when asked) hosts entries and CA trust on THIS machine.
function Install-LanClientSide([hashtable] $Conf) {
    $dest = Join-Path (Join-Path $env:ProgramData 'devms') "$($script:Distro)-client"
    New-Item -ItemType Directory -Force -Path $dest | Out-Null
    Copy-Item -Recurse -Force "\\wsl.localhost\$($script:Distro)\opt\devms\client\*" $dest
    Write-Ok "client files for the other computers: $dest (ca.crt, hosts.txt, trust-ca-windows.ps1, trust-ca-linux.sh, README-clients.txt)"
    $hostsLines = Get-HostsDataLines (Get-Content (Join-Path $dest 'hosts.txt'))
    if ($AddHostsEntries) {
        $hostsFile = Join-Path $env:SystemRoot 'System32\drivers\etc\hosts'
        $text = ''
        if (Test-Path $hostsFile) { $text = Get-Content $hostsFile -Raw }
        [IO.File]::WriteAllText($hostsFile, (Set-HostsBlock $text $hostsLines $script:Distro))
        Write-Ok "hosts file of this machine updated: $($hostsLines -join ' / ')"
    } else { Write-Info "this machine's hosts file was NOT changed. Re-run with -AddHostsEntries, or add this line yourself:"; foreach ($l in $hostsLines) { Write-Info "  $l" } }
    if ($TrustCA) {
        $cert = Import-Certificate -FilePath (Join-Path $dest 'ca.crt') -CertStoreLocation Cert:\LocalMachine\Root
        # Recorded so that uninstall removes exactly this certificate (and nothing it did not add).
        [IO.File]::WriteAllText((Get-TrustedCaRecord $script:Distro), "$($cert.Thumbprint)`n")
        Write-Ok "devMS certificate authority imported into this machine's Trusted Root store ($($cert.Thumbprint); Chrome, Edge; Firefox has its own store)"
    } else { Write-Info "the devMS CA was NOT trusted on this machine. Re-run with -TrustCA, or: certutil -addstore -f Root `"$(Join-Path $dest 'ca.crt')`"" }
    Write-Info 'Other computers: copy that folder and run trust-ca-windows.ps1 [-AddHosts] (Windows) or trust-ca-linux.sh [--add-hosts] (Linux, macOS) there.'
}

function Invoke-Install {
    Write-Step "devMS $script:DevmsPsVersion for Windows"
    $confPath = $Config
    if (-not $confPath) { foreach ($c in @((Join-Path (Get-Location) 'devms.conf'), (Join-Path $PSScriptRoot 'devms.conf'))) { if (Test-Path $c) { $confPath = $c; break } } }
    if (-not $confPath -or -not (Test-Path $confPath)) { throw 'no devms.conf found: copy devms.conf.example to devms.conf, fill the 4 required keys, or pass -Config <file>' }
    $bundle = Resolve-OfflineBundle
    $isOffline = [bool]$bundle
    $parsed = Read-DevmsConf (Get-Content -Path $confPath) $confPath
    $errs = @($parsed.Errors) + @(Test-DevmsConf $parsed.Values $isOffline)
    $network = Get-EffectiveNetwork $parsed.Values $isOffline
    if ($network -eq 'lan' -and $parsed.Values['DEVMS_LAN_DNS'] -eq 'dnsmasq') {
        $errs += 'DEVMS_LAN_DNS=dnsmasq is not supported on Windows: WSL2 port forwarding (netsh portproxy) is TCP only and DNS needs UDP 53. Use DEVMS_LAN_DNS=hosts, or run devms.sh on a Linux server'
    }
    if ($errs.Count -gt 0) { foreach ($e in $errs) { Write-Fail $e }; exit 2 }
    foreach ($w in (Get-DevmsConfWarnings $parsed.Values $isOffline)) { Write-Warn $w }
    if (-not (Test-DistroName $script:Distro)) { throw "invalid -DistroName '$($script:Distro)'" }
    Write-Ok "configuration is valid ($confPath)"
    $conf = $parsed.Values
    $ports = @([int]$conf['DEVMS_HTTP_PORT'], [int]$conf['DEVMS_HTTPS_PORT'])
    $exists = ((Get-WslDistros) -contains $script:Distro)
    $wslcfg = Join-Path $env:USERPROFILE '.wslconfig'
    $cfgText = ''
    if (Test-Path $wslcfg) { $cfgText = Get-Content $wslcfg -Raw }
    $mode = Get-WslNetworkingMode $cfgText
    $mirrored = ($mode -eq 'mirrored')
    $f = Get-WindowsFacts
    if (-not $mirrored -and (Test-MirroredSupported $f.Build $f.IsServer)) {
        Write-Info 'Windows 11 22H2+ detected: mirrored networking is recommended (re-run with -ConfigureWslNetworking to set it in .wslconfig; it affects all your WSL distros). Using port forwarding for now.'
    }
    Write-Step 'Plan'
    foreach ($p in (Get-DevmsPlan $conf $script:Distro $exists $mode $mirrored ([bool]$Images) ([bool]$ConfigureWslNetworking) $isOffline ([bool]$AddHostsEntries) ([bool]$TrustCA))) { Write-Info "- $p" }
    if ($isOffline) {
        Write-Step 'Offline bundle'
        $needWsl = ((Get-WslPackageInfo).State -ne 'modern') -and -not (Test-WslUsable)
        $problems = @(Get-OfflineBundleProblems $bundle $f.Arch (-not $exists -and -not $RootfsPath) $needWsl (-not $exists -and $conf['DEVMS_OCR_MODELS'] -eq 'best'))
        foreach ($pr in $problems) { Write-Fail "the offline bundle lacks $pr" }
        if ($problems.Count -gt 0) { if ($script:IsDry) { Write-Warn 'a real run would stop here' } else { throw 'the offline bundle is incomplete' } }
        else { Write-Ok "bundle: $bundle (no network access will be used)" }
    } elseif ($network -eq 'lan') { Write-Info 'LAN mode: certificates come from devMS''s own CA, no Let''s Encrypt, no public DNS' }
    Invoke-WindowsPreflight $conf $ports $network
    if ($script:IsDry) { Write-Info ''; Write-Info 'dry run finished: nothing was changed'; return }

    Write-Step 'WSL2'
    $needReboot = $false
    if ($FixVirtualization -and (Repair-Virtualization $script:Virt)) { $needReboot = $true }
    if (Install-WslFeatures) { Write-Info 'Windows features were enabled'; $needReboot = $true }
    if (Install-WslPackage $bundle $f.Arch) { $needReboot = $true }
    if ($script:Virt.Verdict -eq 'needs-reboot' -and -not $SkipChecks) { $needReboot = $true }
    if ($needReboot) {
        # Absolute paths: after the reboot the command starts from another folder.
        $paths = @{ Config = (Resolve-Path $confPath).Path }
        if ($isOffline) { $paths['Offline'] = if ($Offline -and $Offline -ne 'auto') { (Resolve-Path $Offline).Path } else { (Resolve-Path $bundle).Path } }
        if ($Images) { $paths['Images'] = (Resolve-Path $Images).Path }
        if ($RootfsPath) { $paths['RootfsPath'] = (Resolve-Path $RootfsPath).Path }
        if ($InstallDir) { $paths['InstallDir'] = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($InstallDir) }
        if ($script:OfflineTmp) { Remove-Item -Recurse -Force $script:OfflineTmp -ErrorAction SilentlyContinue }
        Request-DevmsReboot $paths
    }
    if (-not $exists) {
        $rootfs = $RootfsPath
        if ($isOffline -and -not $rootfs) { $rootfs = Get-BundleRootfs $bundle $f.Arch }
        Import-DevmsDistro $script:InstallPath $rootfs $f.Arch
        Write-Ok "distro '$($script:Distro)' imported into $($script:InstallPath)"
    } else { Write-Ok "distro '$($script:Distro)' already exists" }
    Set-DistroConfig
    if ($ConfigureWslNetworking) {
        Write-Step 'WSL networking'
        if (Test-MirroredSupported $f.Build $f.IsServer) {
            if (Test-Path $wslcfg) { Copy-Item $wslcfg "$wslcfg.devms-backup" -Force }
            [IO.File]::WriteAllText($wslcfg, (Set-WslConfigMirrored $cfgText))
            Write-Warn "networkingMode=mirrored written to $wslcfg (backup: $wslcfg.devms-backup). It applies to ALL WSL distros and takes effect after you restart WSL yourself (wsl --shutdown stops every distro and Docker Desktop: this script never runs it)."
        } else { Write-Warn 'mirrored networking needs Windows 11 22H2 or later: keeping port forwarding' }
    }

    Write-Step 'Copying devMS into the distro'
    $stage = New-StagingDir $PSScriptRoot $confPath
    try { Copy-ToDistro $stage } finally { Remove-Item -Recurse -Force $stage -ErrorAction SilentlyContinue }
    Write-Ok 'files copied to /root/devms-src'

    Write-Step 'Running devms.sh inside the distro'
    $envs = "DEVMS_ASSUME_DNS=1 DEVMS_WSL_DISTRO=$($script:Distro)"
    if ($conf['DEVMS_DOMAIN'] -eq 'test' -and -not $conf['DEVMS_TEST_IP']) { $envs += " DEVMS_TEST_IP=$(Get-HostLanIp)" }
    # LAN mode: the clients reach the Windows machine, not the distro (whose address is private to WSL and changes).
    if ($network -eq 'lan' -and -not $conf['DEVMS_LAN_IP']) { $envs += " DEVMS_LAN_IP=$(Get-HostLanIp)" }
    $flags = '--config devms.conf'
    if ($Images) {
        if (-not (Test-Path $Images)) { throw "image archive not found: $Images" }
        $wslPath = (& wsl.exe -d $script:Distro -u root --exec wslpath -a (Resolve-Path $Images).Path)
        $flags += " --images '$wslPath'"
    }
    if ($isOffline) {
        $wslBundle = (& wsl.exe -d $script:Distro -u root --exec wslpath -a (Resolve-Path $bundle).Path)
        $flags += " --offline '$wslBundle'"
    }
    if ($Yes) { $flags += ' --yes' }
    if ($SkipChecks) { $flags += ' --skip-checks' }
    $rc = Invoke-WslRoot @('--cd', '/root/devms-src', '--exec', '/bin/bash', '-c', "env $envs bash devms.sh install $flags")
    if ($rc -ne 0) { throw "devms.sh install failed ($rc). Logs: wsl -d $($script:Distro) -u root -- ls /opt/devms/logs" }

    Write-Step 'Windows networking, firewall and autostart'
    Set-WindowsNetworking $ports $mirrored
    Register-BootTask $ports
    if ($network -eq 'lan') { Install-LanClientSide $conf }
    if ($conf['DEVMS_DOMAIN'] -eq 'test') {
        $dest = Join-Path $env:ProgramData 'devms'
        New-Item -ItemType Directory -Force -Path $dest | Out-Null
        $crt = Join-Path $dest "$($script:Distro)-ca.crt"
        Copy-Item "\\wsl.localhost\$($script:Distro)\opt\devms\certs\ca.crt" $crt -Force
        Write-Host ''
        Write-Host "    Test mode: trust the devMS certificate authority on this Windows machine (administrator prompt):" -ForegroundColor Cyan
        Write-Host "      certutil -addstore -f Root `"$crt`""
        Write-Host '    Other computers: copy that file and import it as a trusted root authority.'
    }
    Write-Host ''
    Save-AccessCopy
    Unregister-ResumeTask
    if ($script:OfflineTmp) { Remove-Item -Recurse -Force $script:OfflineTmp -ErrorAction SilentlyContinue }
    Write-Ok 'devMS is installed. Manage it with:  .\devms.ps1 info | status | user | logs | stop | start | backup | upgrade | uninstall'
}

function Invoke-Uninstall {
    Write-Step "Uninstall devMS ('$($script:Distro)')"
    if ($Purge) { Write-Warn "-Purge: the distro '$($script:Distro)' and ALL its data (database, documents, backups, secrets) will be deleted" }
    else { Write-Info "the distro and its data are kept (use -Purge to delete them)" }
    if (-not $script:IsDry -and -not $Yes) {
        $a = Read-Host 'Continue? [y/N]'
        if ($a -notmatch '^[Yy]') { throw 'aborted' }
    }
    $exists = ((Get-WslDistros) -contains $script:Distro)
    if ($exists) {
        $flags = '--yes'
        if ($Purge) { $flags += ' --purge' }
        # A plain uninstall already removed /usr/local/bin/devms: skip it then. With -Purge the distro is unregistered below
        # anyway, so a failure inside it must not stop that.
        $inner = "if [ -x /usr/local/bin/devms ]; then /usr/local/bin/devms uninstall $flags; else echo 'devms is already unregistered inside the distro'; fi"
        if ($Purge) {
            try { Do-Step "devms uninstall $flags inside the distro" { $null = Invoke-WslRoot @('--exec', '/bin/bash', '-c', $inner) } }
            catch { Write-Warn "devms uninstall inside the distro failed ($($_.Exception.Message)); the distro is deleted anyway" }
        }
        else { Do-Step "devms uninstall $flags inside the distro" { $null = Invoke-WslRoot @('--exec', '/bin/bash', '-c', $inner) } }
    }
    # Read the forwarded ports before the files that record them are removed.
    $dataDir = Join-Path $env:ProgramData 'devms'
    $ports = @(80, 443)
    $portsFile = Join-Path $dataDir "$($script:Distro)-ports.txt"
    if (Test-Path $portsFile) { $ports = @((Get-Content $portsFile -Raw).Trim() -split ',' | ForEach-Object { [int]$_ }) }
    $basePath = Get-DistroBasePath
    if (-not $basePath) { $basePath = $script:InstallPath }
    $task = Get-TaskName $script:Distro
    Do-Step "stop and remove scheduled task '$task'" {
        Stop-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue
        Unregister-ScheduledTask -TaskName $task -Confirm:$false -ErrorAction SilentlyContinue
        Stop-BootHelpers
        Remove-Item -Force (Join-Path $dataDir "$($script:Distro)-boot.ps1"), $portsFile -ErrorAction SilentlyContinue
    }
    # devms.ps1 1.0.0's boot helper read "-Ports 18080,18443" as the single port 1808018443: remove that entry too.
    $legacy = ($ports | ForEach-Object { "$_" }) -join ''
    foreach ($p in @($ports) + @($legacy)) {
        Do-Step "netsh interface portproxy delete v4tov4 listenport=$p" { & netsh.exe interface portproxy delete v4tov4 listenport=$p listenaddress=0.0.0.0 2>&1 | Out-Null }
    }
    Do-Step "remove the resume task and the access summary files" {
        Unregister-ResumeTask
        $desktop = [Environment]::GetFolderPath('Desktop')
        if ($desktop) { Remove-Item -Force (Join-Path $desktop (Get-AccessFileName $script:Distro)) -ErrorAction SilentlyContinue }
        Remove-Item -Force (Join-Path $dataDir "$($script:Distro)-access.txt") -ErrorAction SilentlyContinue
    }
    $rule = Get-FirewallRuleName $script:Distro
    Do-Step "remove firewall rule '$rule'" { Get-NetFirewallRule -DisplayName $rule -ErrorAction SilentlyContinue | Remove-NetFirewallRule }
    $hostsFile = Join-Path $env:SystemRoot 'System32\drivers\etc\hosts'
    if ((Test-Path $hostsFile) -and ((Get-Content $hostsFile -Raw) -like "*# BEGIN devMS ($($script:Distro))*")) {
        Do-Step "remove the devMS block of the hosts file ($hostsFile)" { [IO.File]::WriteAllText($hostsFile, (Remove-HostsBlock (Get-Content $hostsFile -Raw) $script:Distro)) }
    }
    # The CA that -TrustCA imported (its thumbprint was recorded at install): removed like the hosts block.
    $caRecord = Get-TrustedCaRecord $script:Distro
    if (Test-Path $caRecord) {
        $thumb = (Get-Content $caRecord -Raw).Trim()
        Do-Step "remove the devMS certificate authority $thumb from the Trusted Root store" {
            if ($thumb -match '^[0-9A-Fa-f]{40}$') { Remove-Item -Force "Cert:\LocalMachine\Root\$thumb" -ErrorAction SilentlyContinue }
            Remove-Item -Force $caRecord -ErrorAction SilentlyContinue
        }
    }
    if ($Purge) {
        if ($exists) { Do-Step "wsl --unregister $($script:Distro) (only this distro)" { & wsl.exe --unregister $script:Distro | Out-Null } }
        Do-Step "remove $basePath and $dataDir\$($script:Distro)-ca.crt" {
            if (Test-Path $basePath) { Remove-Item -Recurse -Force $basePath -ErrorAction SilentlyContinue }
            Remove-Item -Force (Join-Path $dataDir "$($script:Distro)-ca.crt") -ErrorAction SilentlyContinue
            Remove-Item -Recurse -Force (Join-Path $dataDir "$($script:Distro)-client") -ErrorAction SilentlyContinue
            if ((Test-Path $dataDir) -and -not (Get-ChildItem -Force $dataDir)) { Remove-Item -Force $dataDir }
        }
    }
    Write-Ok 'done'
}

# Takes --offline <path> / --offline=<path> out of the words passed to the distro: @{ Parts = the rest; Offline = path or '' }.
function Split-OfflineArgs([string[]] $Parts) {
    $out = @(); $off = ''
    for ($i = 0; $i -lt $Parts.Count; $i++) {
        $w = $Parts[$i]
        if ($w -match '^--offline=(.+)$') { $off = $Matches[1]; continue }
        if ($w -eq '--offline') {
            if ($i + 1 -lt $Parts.Count -and $Parts[$i + 1] -notlike '-*') { $off = $Parts[$i + 1]; $i++ } else { $off = 'auto' }
            continue
        }
        $out += $w
    }
    return @{ Parts = $out; Offline = $off }
}

# A folder given as the bundle: itself when it holds MANIFEST.txt, else its only subfolder that does (C:\devms holding
# devms-offline-X). A .tar is returned as is (devms.sh extracts what it needs).
function Resolve-BundleRoot([string] $Path) {
    if (-not (Test-Path $Path -PathType Container)) { return $Path }
    if (Test-Path (Join-Path $Path 'MANIFEST.txt')) { return $Path }
    $inner = @(Get-ChildItem $Path -Directory -ErrorAction SilentlyContinue | Where-Object { Test-Path (Join-Path $_.FullName 'MANIFEST.txt') })
    if ($inner.Count -eq 1) { return $inner[0].FullName }
    return $Path
}

# Commands that run inside the distro as they are.
function Invoke-Passthrough([string] $Cmd, [switch] $NoExit) {
    if ((Get-WslDistros) -notcontains $script:Distro) { throw "distro '$($script:Distro)' not found: run '.\devms.ps1 install' first" }
    $parts = @($Cmd) + @($Rest)
    if ($Yes) { $parts += '--yes' }
    if ($NoBackup) { $parts += '--no-backup' }
    if ($DryRun) { $parts += '--dry-run' }
    # The bundle of upgrade / ocr-models: -Offline <bundle> or the Linux spelling --offline <bundle> / --offline=<bundle>.
    # Its Windows path is turned into the distro's path (/mnt/c/...), which is what devms.sh can open.
    $split = Split-OfflineArgs $parts
    $parts = $split.Parts
    $bundle = $Offline
    if (-not $bundle -and $split.Offline) { $bundle = $split.Offline }
    if ($bundle -and $Cmd -notin 'upgrade', 'ocr-models') { throw "-Offline is not an option of $Cmd" }
    if ($bundle -eq 'auto') { throw "--offline needs the bundle folder for ${Cmd}, e.g. --offline C:\devms\devms-offline-$($script:DevmsPsVersion)" }
    if ($bundle) {
        if (-not (Test-Path $bundle)) { throw "offline bundle not found on this PC: $bundle (give the extracted bundle folder, e.g. C:\devms\devms-offline-$($script:DevmsPsVersion), or its .tar)" }
        $path = Resolve-BundleRoot (Resolve-Path $bundle).Path
        $parts += '--offline'
        $parts += (& wsl.exe -d $script:Distro -u root --exec wslpath -a $path)
    }
    if ($Cmd -eq 'restore' -and $Rest.Count -gt 0 -and (Test-Path $Rest[0])) {
        $parts[1] = (& wsl.exe -d $script:Distro -u root --exec wslpath -a (Resolve-Path $Rest[0]).Path)
    }
    $line = ($parts | ForEach-Object { "'" + ($_ -replace "'", "'\''") + "'" }) -join ' '
    $run = @('--exec', '/bin/bash', '-c', "env DEVMS_WSL_DISTRO=$($script:Distro) /usr/local/bin/devms $line")
    if ($Cmd -eq 'user' -and $Rest -contains '--password-stdin') {
        # From a pipe, or asked without echo. Sent to devms.sh on stdin, never on a command line.
        if ([Console]::IsInputRedirected) { $password = [Console]::In.ReadLine() }
        else {
            $secure = Read-Host 'New password' -AsSecureString
            $password = (New-Object Net.NetworkCredential('', $secure)).Password
        }
        $OutputEncoding = New-Object Text.UTF8Encoding($false)
        $password | & wsl.exe -d $script:Distro -u root @run
        $rc = $LASTEXITCODE
    } else { $rc = Invoke-WslRoot $run }
    if ($rc -ne 0 -or -not $NoExit) { exit $rc }
}

function Show-Usage {
    @"
devMS $script:DevmsPsVersion for Windows (WSL2)

Usage: .\devms.ps1 <command> [options]      (elevated PowerShell; doctor and help also work without)

Commands:
  install [-Images FILE]   install or repair (idempotent); reads .\devms.conf (-Config FILE)
  install -Offline BUNDLE  fully offline (no download of any kind): rootfs, Docker, images from the bundle; LAN mode
  status | logs [service] | start | stop
  upgrade [version]        backup, pull (or load -Images), migrate, restart
  backup | restore <file>  backups live inside the distro under <data>/backups
  platform on|off          platform console (platform.<domain>)
  doctor                   read-only diagnosis of virtualization and WSL, with what to do
  info                     addresses, admin e-mail, client setup (also saved on the Desktop)
  ocr-models fast|best     OCR quality: fast (default) or best (more accurate, slower)
  user list                users of the company
  user set-password EMAIL  new password, printed once (--temporary default, --permanent, --password-stdin)
  user reset-admin         new one-time password for the administrator of devms.conf
  document purge ID        delete a trashed document permanently (--confirm-name NAME, --gc-now; -Yes skips the question)
  document empty-trash     delete every trashed document permanently (--older-than-days N, --gc-now)
  uninstall [-Purge]       remove task, port forwarding, firewall rules (and the distro with -Purge; --purge works too)
  version | help

Options: -DistroName devms  -Yes  -DryRun  -SkipChecks  -NoBackup  -Purge  -ConfigureWslNetworking  -RootfsPath FILE  -InstallDir DIR
         -Offline BUNDLE  -AddHostsEntries  -TrustCA     (LAN/offline: only these two switches touch this machine's hosts file / certificate store)
         -FixVirtualization (repair what doctor marks fixable)  -Reboot (reboot without asking)  -NoResume
"@
}

# Commands devms.ps1 runs itself (not passed into the distro) take PowerShell switches. People often type the Linux spelling
# (`uninstall --purge`): map those tokens to the switches, and report anything else instead of ignoring it.
$script:NativeCommands = @('install', 'uninstall', 'doctor')
$script:LinuxSpellings = @{ '--purge' = 'Purge'; '--yes' = 'Yes'; '-y' = 'Yes'; '--dry-run' = 'DryRun'; '--no-backup' = 'NoBackup'; '--skip-checks' = 'SkipChecks' }
function Convert-NativeArgs([string] $Cmd, [string[]] $Tokens) {
    $r = @{ Switches = @(); Unknown = @() }
    if ($script:NativeCommands -notcontains $Cmd.ToLower()) { return $r }
    foreach ($tok in @($Tokens)) {
        if (-not $tok) { continue }
        $k = $tok.ToLower()
        if ($script:LinuxSpellings.ContainsKey($k)) { $r.Switches += $script:LinuxSpellings[$k] } else { $r.Unknown += $tok }
    }
    return $r
}

function Main {
    $script:Distro = $DistroName
    $words = $Rest
    if ($script:NativeCommands -contains $Command.ToLower()) {
        # install --offline <bundle> (the Linux spelling of -Offline)
        $split = Split-OfflineArgs @($Rest)
        $words = $split.Parts
        if ($split.Offline -and -not $Offline) { Set-Variable -Scope Script -Name Offline -Value $split.Offline }
    }
    $native = Convert-NativeArgs $Command $words
    if ($native.Unknown.Count) { Write-Fail "unknown option(s) for ${Command}: $($native.Unknown -join ' ') (PowerShell switches: -Purge -Yes -DryRun ...; see help)"; exit 2 }
    foreach ($sw in $native.Switches) { Set-Variable -Scope Script -Name $sw -Value ([switch]$true) }
    $script:IsDry = [bool]$DryRun
    $script:OfflineTmp = $null
    if (-not (Test-DistroName $script:Distro)) { Write-Fail "invalid -DistroName '$DistroName'"; exit 2 }
    $script:InstallPath = $InstallDir
    if (-not $script:InstallPath) { $script:InstallPath = Join-Path $env:ProgramData "devms\$($script:Distro)" }
    # The one-shot resume task goes first: it must never run twice.
    if ($Resumed) { Unregister-ResumeTask }
    try {
        switch ($Command.ToLower()) {
            'install' { Invoke-Install }
            'uninstall' { Invoke-Uninstall }
            'doctor' { Invoke-Doctor }
            'info' { Invoke-Passthrough 'info' -NoExit; if (-not $script:IsDry) { Save-AccessCopy } }
            { $_ -in 'status', 'logs', 'start', 'stop', 'upgrade', 'backup', 'restore', 'platform', 'user', 'document', 'ocr-models' } { Invoke-Passthrough $Command.ToLower() }
            'version' { Write-Host "devMS $script:DevmsPsVersion (Windows wrapper)" }
            'help' { Show-Usage }
            default { Write-Fail "unknown command: $Command"; Show-Usage; exit 2 }
        }
    } catch {
        Write-Host ''
        Write-Fail $_.Exception.Message
        exit 1
    } finally {
        # The window opened by the resume task closes with the script: keep the result readable.
        if ($Resumed) { $null = Read-Host 'Press Enter to close this window' }
    }
}

# Dot-sourcing (Pester) loads the functions only.
if ($MyInvocation.InvocationName -ne '.') { Main }
