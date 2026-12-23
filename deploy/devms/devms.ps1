<#
.SYNOPSIS
  devMS for Windows: installs the devMS stack (see devms.sh) inside a dedicated WSL2 distro.

.DESCRIPTION
  Windows 10 21H2+, Windows 11, Windows Server 2022/2025. Run from an elevated PowerShell:

    .\devms.ps1 install                      # reads .\devms.conf (same file as on Linux)
    .\devms.ps1 install -Images .\devms-images.tar
    .\devms.ps1 status | logs [service] | start | stop | upgrade [version] | backup | restore <file>
    .\devms.ps1 platform on|off | uninstall [-Purge] | version | help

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
#>
[CmdletBinding()]
param(
    [Parameter(Position = 0)] [string] $Command = 'help',
    [Parameter(Position = 1, ValueFromRemainingArguments = $true)] [string[]] $Rest = @(),
    [string] $Config = '',
    [string] $Images = '',
    [string] $RootfsPath = '',
    [string] $DistroName = 'devms',
    [string] $InstallDir = '',
    [switch] $Yes,
    [switch] $DryRun,
    [switch] $Purge,
    [switch] $SkipChecks,
    [switch] $NoBackup,
    [switch] $ConfigureWslNetworking
)

Set-StrictMode -Version 2
$ErrorActionPreference = 'Stop'
$script:DevmsPsVersion = '1.0.0'
$script:ReservedSlugs = @('www', 'api', 'app', 'auth', 'platform', 'admin', 'console', 'static', 'mail', 'status', 's3')
$script:ConfKeys = @('DEVMS_DOMAIN', 'DEVMS_ADMIN_EMAIL', 'DEVMS_COMPANY', 'DEVMS_COMPANY_SLUG', 'DEVMS_VERSION', 'DEVMS_DATA_DIR',
    'DEVMS_LANG', 'DEVMS_SMTP_URL', 'DEVMS_OCR_ARABIC', 'DEVMS_BACKUP', 'DEVMS_CLAMAV', 'DEVMS_IMAP', 'DEVMS_HTTP_PORT',
    'DEVMS_HTTPS_PORT', 'DEVMS_REGISTRY', 'DEVMS_REGISTRY_TOKEN', 'DEVMS_TEST_IP')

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
        DEVMS_OCR_ARABIC = 'on'; DEVMS_BACKUP = 'on'; DEVMS_CLAMAV = 'auto'; DEVMS_IMAP = 'off'
        DEVMS_HTTP_PORT = '80'; DEVMS_HTTPS_PORT = '443'; DEVMS_REGISTRY = 'ghcr.io/badrey77'
        DEVMS_REGISTRY_TOKEN = ''; DEVMS_TEST_IP = ''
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

# Test-DevmsConf: same rules as conf_validate in devms.sh. Returns the list of error messages (empty = valid).
function Test-DevmsConf([hashtable] $v) {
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
function Get-DevmsPlan([hashtable] $Conf, [string] $Distro, [bool] $DistroExists, [string] $Networking, [bool] $Mirrored, [bool] $Offline, [bool] $ConfigureNet = $false) {
    $http = [int]$Conf['DEVMS_HTTP_PORT']; $https = [int]$Conf['DEVMS_HTTPS_PORT']
    $plan = New-Object System.Collections.Generic.List[string]
    $plan.Add('Check administrator rights, Windows build, virtualization, WSL features, free RAM and disk, Windows ports')
    $plan.Add('Enable the WSL and Virtual Machine Platform features if missing (a reboot is then required: the script stops and asks you to re-run it)')
    if ($DistroExists) { $plan.Add("Distro '$Distro' already exists: keep it (idempotent re-run)") }
    else {
        $plan.Add('Download the official Ubuntu 24.04 WSL root filesystem and verify its SHA256')
        $plan.Add("wsl --import $Distro <install dir> <rootfs> --version 2")
    }
    $plan.Add("Write /etc/wsl.conf in '$Distro' (systemd=true, appendWindowsPath=false) and wsl --terminate $Distro (only this distro)")
    $plan.Add("Copy devms.sh, compose.yml, templates and your devms.conf into '$Distro'")
    $installCmd = 'run devms.sh install inside the distro'
    if ($Offline) { $installCmd += ' with --images' }
    $plan.Add($installCmd + ' (Docker Engine, secrets, images, migrations, company bootstrap)')
    if ($Mirrored) { $plan.Add('Mirrored networking is active: no port forwarding needed') }
    else {
        $plan.Add("netsh interface portproxy: Windows ports $http and $https -> the distro's IP (refreshed at boot)")
        if ($ConfigureNet) { $plan.Add('Write networkingMode=mirrored into %UserProfile%\.wslconfig (backup kept); effective after you restart WSL yourself') }
    }
    $plan.Add("Windows Firewall rule '$(Get-FirewallRuleName $Distro)' for TCP $http,$https")
    $plan.Add("Scheduled task '$(Get-TaskName $Distro)': at boot start the distro, keep it alive, refresh the port forwarding")
    return @($plan)
}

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
# Windows / WSL probes (impure)
# ---------------------------------------------------------------------------------------------------------------------
function Test-IsAdmin {
    $id = [Security.Principal.WindowsIdentity]::GetCurrent()
    return (New-Object Security.Principal.WindowsPrincipal($id)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Get-WindowsFacts {
    $os = Get-CimInstance Win32_OperatingSystem
    $cs = Get-CimInstance Win32_ComputerSystem
    $cpu = Get-CimInstance Win32_Processor | Select-Object -First 1
    [pscustomobject]@{
        Build = [int]$os.BuildNumber; Caption = $os.Caption; IsServer = ($os.ProductType -ne 1)
        RamGb = [math]::Round($cs.TotalPhysicalMemory / 1GB, 1); FreeRamGb = [math]::Round($os.FreePhysicalMemory / 1MB, 1)
        Virtualization = ([bool]$cs.HypervisorPresent -or [bool]$cpu.VirtualizationFirmwareEnabled)
        Arch = $env:PROCESSOR_ARCHITECTURE; Cores = [int]$cs.NumberOfLogicalProcessors
    }
}

# wsl.exe writes list output as UTF-16.
function Get-WslDistros {
    $old = [Console]::OutputEncoding
    try {
        [Console]::OutputEncoding = [Text.Encoding]::Unicode
        $out = & wsl.exe --list --quiet 2>$null
    } finally { [Console]::OutputEncoding = $old }
    if (-not $out) { return @() }
    return @($out | ForEach-Object { ($_ -replace "`0", '').Trim() } | Where-Object { $_ })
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

function Install-WslFeatures {
    $changed = $false
    foreach ($f in 'Microsoft-Windows-Subsystem-Linux', 'VirtualMachinePlatform') {
        $state = (& dism.exe /online /get-featureinfo /featurename:$f 2>$null | Select-String 'State : (\w+)').Matches
        $enabled = ($state.Count -gt 0 -and $state[0].Groups[1].Value -eq 'Enabled')
        if ($enabled) { Write-Ok "$f is enabled"; continue }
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
    & wsl.exe --import $script:Distro $Dir $Rootfs --version 2
    $rc = $LASTEXITCODE
    # The download (about 370 MB in %TEMP%) is not needed once imported; a -RootfsPath file given by the user is kept.
    if ($downloaded) { Remove-Item -Force $Rootfs -ErrorAction SilentlyContinue }
    if ($rc -ne 0) { throw "wsl --import failed ($rc)" }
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

function Invoke-WindowsPreflight([hashtable] $Conf, [int[]] $Ports) {
    Write-Step 'Windows preflight checks'
    function Fail([string] $m) { if ($SkipChecks) { Write-Warn "$m (ignored: -SkipChecks)" } else { Write-Fail $m; $script:PfFails++ } }
    $script:PfFails = 0
    if (Test-IsAdmin) { Write-Ok 'running as administrator' } elseif ($script:IsDry) { Write-Warn 'not elevated (a real run needs an administrator PowerShell)' } else { Fail 'run this script from an elevated (administrator) PowerShell' }
    $f = Get-WindowsFacts
    if (Test-SupportedWindowsBuild $f.Build $f.IsServer) { Write-Ok "$($f.Caption) (build $($f.Build))" } else { Fail "$($f.Caption) build $($f.Build) is not supported (Windows 10 21H2+, Windows 11, Server 2022/2025)" }
    if ($f.Virtualization) { Write-Ok 'virtualization is available' } else { Fail 'virtualization is off: enable VT-x/AMD-V in the BIOS (in a VM: enable nested virtualization)' }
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
    if ($Conf['DEVMS_DOMAIN'] -ne 'test') { Test-WindowsDns $Conf }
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

function Invoke-Install {
    Write-Step "devMS $script:DevmsPsVersion for Windows"
    $confPath = $Config
    if (-not $confPath) { foreach ($c in @((Join-Path (Get-Location) 'devms.conf'), (Join-Path $PSScriptRoot 'devms.conf'))) { if (Test-Path $c) { $confPath = $c; break } } }
    if (-not $confPath -or -not (Test-Path $confPath)) { throw 'no devms.conf found: copy devms.conf.example to devms.conf, fill the 4 required keys, or pass -Config <file>' }
    $parsed = Read-DevmsConf (Get-Content -Path $confPath) $confPath
    $errs = @($parsed.Errors) + @(Test-DevmsConf $parsed.Values)
    if ($errs.Count -gt 0) { foreach ($e in $errs) { Write-Fail $e }; exit 2 }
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
    foreach ($p in (Get-DevmsPlan $conf $script:Distro $exists $mode $mirrored ([bool]$Images) ([bool]$ConfigureWslNetworking))) { Write-Info "- $p" }
    Invoke-WindowsPreflight $conf $ports
    if ($script:IsDry) { Write-Info ''; Write-Info 'dry run finished: nothing was changed'; return }

    Write-Step 'WSL2'
    if (Install-WslFeatures) {
        Write-Warn 'Windows features were enabled: a REBOOT is required. Restart the machine, then run this command again.'
        exit 3
    }
    & wsl.exe --status 2>&1 | Out-Null
    if ($LASTEXITCODE -ne 0) {
        Write-Info 'installing/updating the WSL package'
        & wsl.exe --update 2>&1 | Out-Null
        if ($LASTEXITCODE -ne 0) { & wsl.exe --update --web-download 2>&1 | Out-Null }
    }
    if (-not $exists) {
        Import-DevmsDistro $script:InstallPath $RootfsPath $f.Arch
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
    $envs = 'DEVMS_ASSUME_DNS=1'
    if ($conf['DEVMS_DOMAIN'] -eq 'test' -and -not $conf['DEVMS_TEST_IP']) { $envs += " DEVMS_TEST_IP=$(Get-HostLanIp)" }
    $flags = '--config devms.conf'
    if ($Images) {
        if (-not (Test-Path $Images)) { throw "image archive not found: $Images" }
        $wslPath = (& wsl.exe -d $script:Distro -u root --exec wslpath -a (Resolve-Path $Images).Path)
        $flags += " --images '$wslPath'"
    }
    if ($Yes) { $flags += ' --yes' }
    if ($SkipChecks) { $flags += ' --skip-checks' }
    $rc = Invoke-WslRoot @('--cd', '/root/devms-src', '--exec', '/bin/bash', '-c', "env $envs bash devms.sh install $flags")
    if ($rc -ne 0) { throw "devms.sh install failed ($rc). Logs: wsl -d $($script:Distro) -u root -- ls /opt/devms/logs" }

    Write-Step 'Windows networking, firewall and autostart'
    Set-WindowsNetworking $ports $mirrored
    Register-BootTask $ports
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
    Write-Ok 'devMS is installed. Manage it with:  .\devms.ps1 status | logs | stop | start | backup | upgrade | uninstall'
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
        Do-Step "devms uninstall $flags inside the distro" { $null = Invoke-WslRoot @('--exec', '/bin/bash', '-c', "/usr/local/bin/devms uninstall $flags") }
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
    $rule = Get-FirewallRuleName $script:Distro
    Do-Step "remove firewall rule '$rule'" { Get-NetFirewallRule -DisplayName $rule -ErrorAction SilentlyContinue | Remove-NetFirewallRule }
    if ($Purge) {
        if ($exists) { Do-Step "wsl --unregister $($script:Distro) (only this distro)" { & wsl.exe --unregister $script:Distro | Out-Null } }
        Do-Step "remove $basePath and $dataDir\$($script:Distro)-ca.crt" {
            if (Test-Path $basePath) { Remove-Item -Recurse -Force $basePath -ErrorAction SilentlyContinue }
            Remove-Item -Force (Join-Path $dataDir "$($script:Distro)-ca.crt") -ErrorAction SilentlyContinue
            if ((Test-Path $dataDir) -and -not (Get-ChildItem -Force $dataDir)) { Remove-Item -Force $dataDir }
        }
    }
    Write-Ok 'done'
}

# Commands that run inside the distro as they are.
function Invoke-Passthrough([string] $Cmd) {
    if ((Get-WslDistros) -notcontains $script:Distro) { throw "distro '$($script:Distro)' not found: run '.\devms.ps1 install' first" }
    $parts = @($Cmd) + @($Rest)
    if ($Yes) { $parts += '--yes' }
    if ($NoBackup) { $parts += '--no-backup' }
    if ($DryRun) { $parts += '--dry-run' }
    if ($Cmd -eq 'restore' -and $Rest.Count -gt 0 -and (Test-Path $Rest[0])) {
        $parts[1] = (& wsl.exe -d $script:Distro -u root --exec wslpath -a (Resolve-Path $Rest[0]).Path)
    }
    $line = ($parts | ForEach-Object { "'" + ($_ -replace "'", "'\''") + "'" }) -join ' '
    $rc = Invoke-WslRoot @('--exec', '/bin/bash', '-c', "/usr/local/bin/devms $line")
    exit $rc
}

function Show-Usage {
    @"
devMS $script:DevmsPsVersion for Windows (WSL2)

Usage: .\devms.ps1 <command> [options]      (elevated PowerShell)

Commands:
  install [-Images FILE]   install or repair (idempotent); reads .\devms.conf (-Config FILE)
  status | logs [service] | start | stop
  upgrade [version]        backup, pull (or load -Images), migrate, restart
  backup | restore <file>  backups live inside the distro under <data>/backups
  platform on|off          platform console (platform.<domain>)
  uninstall [-Purge]       remove task, port forwarding, firewall rules (and the distro with -Purge)
  version | help

Options: -DistroName devms  -Yes  -DryRun  -SkipChecks  -NoBackup  -Purge  -ConfigureWslNetworking  -RootfsPath FILE  -InstallDir DIR
"@
}

function Main {
    $script:Distro = $DistroName
    $script:IsDry = [bool]$DryRun
    if (-not (Test-DistroName $script:Distro)) { Write-Fail "invalid -DistroName '$DistroName'"; exit 2 }
    $script:InstallPath = $InstallDir
    if (-not $script:InstallPath) { $script:InstallPath = Join-Path $env:ProgramData "devms\$($script:Distro)" }
    switch ($Command.ToLower()) {
        'install' { Invoke-Install }
        'uninstall' { Invoke-Uninstall }
        { $_ -in 'status', 'logs', 'start', 'stop', 'upgrade', 'backup', 'restore', 'platform' } { Invoke-Passthrough $Command.ToLower() }
        'version' { Write-Host "devMS $script:DevmsPsVersion (Windows wrapper)" }
        'help' { Show-Usage }
        default { Write-Fail "unknown command: $Command"; Show-Usage; exit 2 }
    }
}

# Dot-sourcing (Pester) loads the functions only.
if ($MyInvocation.InvocationName -ne '.') { Main }
