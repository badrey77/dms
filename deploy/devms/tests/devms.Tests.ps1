# Pester tests (v3 and v5 compatible: no Should operators, plain assertions) for the pure parts of devms.ps1.
#   Invoke-Pester deploy\devms\tests
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
. (Join-Path $here '..\devms.ps1')

function Assert-True($cond, [string] $msg = 'assertion failed') { if (-not $cond) { throw $msg } }
function Assert-Equal($actual, $expected, [string] $msg = '') {
    if ("$actual" -ne "$expected") { throw "expected '$expected' but got '$actual' $msg" }
}
function Assert-Match($text, [string] $needle) { if ("$text" -notlike "*$needle*") { throw "missing '$needle' in: $text" } }

Describe 'Read-DevmsConf / Test-DevmsConf' {
    It 'parses quotes, comments and defaults' {
        $r = Read-DevmsConf @('# c', 'DEVMS_DOMAIN=dms.example.com', 'DEVMS_ADMIN_EMAIL = a@b.co  # boss', 'DEVMS_COMPANY="Acme, Inc. #1"', "DEVMS_COMPANY_SLUG='acme'", '', 'DEVMS_LANG=fr')
        Assert-Equal $r.Errors.Count 0
        Assert-Equal $r.Values['DEVMS_COMPANY'] 'Acme, Inc. #1'
        Assert-Equal $r.Values['DEVMS_ADMIN_EMAIL'] 'a@b.co'
        Assert-Equal $r.Values['DEVMS_COMPANY_SLUG'] 'acme'
        Assert-Equal $r.Values['DEVMS_HTTPS_PORT'] '443'
        Assert-Equal $r.Values['DEVMS_REGISTRY'] 'ghcr.io/badrey77'
        Assert-Equal @(Test-DevmsConf $r.Values).Count 0
    }
    It 'accepts CRLF files' {
        $r = Read-DevmsConf @("DEVMS_DOMAIN=test`r", "DEVMS_ADMIN_EMAIL=a@b.co`r", "DEVMS_COMPANY=X`r", "DEVMS_COMPANY_SLUG=xx`r")
        Assert-Equal @(Test-DevmsConf $r.Values).Count 0
    }
    It 'reports unknown keys and bad lines' {
        $r = Read-DevmsConf @('FOO=bar', 'garbage')
        Assert-Equal $r.Errors.Count 2
        Assert-Match ($r.Errors -join ' ') 'unknown key FOO'
    }
    It 'gives one clear message per problem' {
        $r = Read-DevmsConf @('DEVMS_DOMAIN=nope', 'DEVMS_ADMIN_EMAIL=x', 'DEVMS_COMPANY_SLUG=admin', 'DEVMS_LANG=de', 'DEVMS_HTTP_PORT=443', 'DEVMS_CLAMAV=maybe')
        $m = (Test-DevmsConf $r.Values) -join ' | '
        Assert-Match $m "DEVMS_DOMAIN='nope'"
        Assert-Match $m "DEVMS_ADMIN_EMAIL='x'"
        Assert-Match $m 'DEVMS_COMPANY is required'
        Assert-Match $m "DEVMS_COMPANY_SLUG='admin'"
        Assert-Match $m "DEVMS_LANG='de'"
        Assert-Match $m 'must differ'
        Assert-Match $m "DEVMS_CLAMAV='maybe'"
    }
    It 'validates domains and slugs' {
        Assert-True (Test-DevmsDomain 'dms.example.com'); Assert-True (Test-DevmsDomain 'test')
        Assert-True (-not (Test-DevmsDomain 'localhost')); Assert-True (-not (Test-DevmsDomain '10.0.0.5')); Assert-True (-not (Test-DevmsDomain 'DMS.example.com'))
        Assert-True (Test-DevmsSlug 'acme-corp'); Assert-True (-not (Test-DevmsSlug 'auth')); Assert-True (-not (Test-DevmsSlug 's3'))
        Assert-True (-not (Test-DevmsSlug 'a')); Assert-True (-not (Test-DevmsSlug 'acme-')); Assert-True (-not (Test-DevmsSlug 'Acme'))
    }
}

Describe 'Windows facts' {
    It 'supports Windows 10 21H2+, 11 and Server 2022+' {
        Assert-True (Test-SupportedWindowsBuild 19044 $false); Assert-True (-not (Test-SupportedWindowsBuild 19043 $false))
        Assert-True (Test-SupportedWindowsBuild 22631 $false)
        Assert-True (Test-SupportedWindowsBuild 20348 $true); Assert-True (-not (Test-SupportedWindowsBuild 17763 $true)); Assert-True (Test-SupportedWindowsBuild 26100 $true)
    }
    It 'knows where mirrored networking exists' {
        Assert-True (Test-MirroredSupported 22621 $false); Assert-True (-not (Test-MirroredSupported 22000 $false)); Assert-True (-not (Test-MirroredSupported 26100 $true))
    }
}

Describe 'WSL files and networking' {
    It 'detects and sets mirrored mode without touching other settings' {
        Assert-Equal (Get-WslNetworkingMode "[wsl2]`nmemory=8GB`n") 'nat'
        Assert-Equal (Get-WslNetworkingMode "[wsl2]`nNetworkingMode = Mirrored`n") 'mirrored'
        $t = Set-WslConfigMirrored "[wsl2]`nmemory=8GB`n"
        Assert-Match $t 'memory=8GB'; Assert-Match $t 'networkingMode=mirrored'
        Assert-Equal (Get-WslNetworkingMode $t) 'mirrored'
        Assert-Match (Set-WslConfigMirrored '') '[wsl2]'
        Assert-Match (Set-WslConfigMirrored "[wsl2]`nnetworkingMode=nat`n") 'networkingMode=mirrored'
    }
    It 'writes a wsl.conf with systemd and no Windows PATH' {
        $t = Get-WslConfText
        Assert-Match $t 'systemd=true'; Assert-Match $t 'appendWindowsPath=false'
    }
    It 'reads the expected SHA256 of the root filesystem' {
        $h = 'a' * 64
        Assert-Equal (Get-ExpectedSha256 @("$h *ubuntu-noble-wsl-amd64-wsl.rootfs.tar.gz", ('b' * 64) + ' *other') 'ubuntu-noble-wsl-amd64-wsl.rootfs.tar.gz') $h
        Assert-True ($null -eq (Get-ExpectedSha256 @('nonsense') 'x'))
        $sums = @("$h *ubuntu-24.04.3-wsl-amd64.wsl", "$h *ubuntu-24.04.5-wsl-amd64.wsl", "$h *ubuntu-24.04.4-wsl-amd64.wsl",
            "$h *ubuntu-24.04.5-wsl-amd64.manifest", "$h *ubuntu-24.04.5-wsl-arm64.wsl")
        Assert-Equal (Select-RootfsFileName $sums 'AMD64') 'ubuntu-24.04.5-wsl-amd64.wsl'
        Assert-Equal (Select-RootfsFileName $sums 'ARM64') 'ubuntu-24.04.5-wsl-arm64.wsl'
        Assert-True ($null -eq (Select-RootfsFileName @('nonsense') 'AMD64'))
        Assert-True ((Get-RootfsBase 'AMD64') -match 'releases\.ubuntu\.com/noble$')
    }
    It 'builds the netsh port proxy commands for both ports' {
        $c = Get-PortProxyCommands @(80, 443) '172.20.1.5'
        Assert-Equal $c.Count 4
        Assert-Match ($c -join ' | ') 'listenport=443 listenaddress=0.0.0.0 connectport=443 connectaddress=172.20.1.5'
    }
    It 'names the process holding a port' {
        $l = @([pscustomobject]@{ LocalPort = 443; OwningProcess = 4 }, [pscustomobject]@{ LocalPort = 80; OwningProcess = 99 }, [pscustomobject]@{ LocalPort = 8080; OwningProcess = 5 })
        $h = Get-PortHolders @(80, 443) $l @{ 99 = 'com.docker.backend' }
        Assert-Equal @($h).Count 2
        Assert-Match (($h | ForEach-Object { $_.Process }) -join ' ') 'com.docker.backend'
        Assert-Match (($h | ForEach-Object { $_.Process }) -join ' ') 'http.sys'
    }
    It 'validates distro names' {
        Assert-True (Test-DistroName 'devms'); Assert-True (-not (Test-DistroName 'a b')); Assert-True (-not (Test-DistroName '1x'))
    }
}

Describe 'Dry-run plan and boot script' {
    $conf = (Read-DevmsConf @('DEVMS_DOMAIN=dms.example.com', 'DEVMS_ADMIN_EMAIL=a@b.co', 'DEVMS_COMPANY=X', 'DEVMS_COMPANY_SLUG=xx')).Values
    It 'plans a first install with port forwarding' {
        $p = (Get-DevmsPlan $conf 'devms' $false 'nat' $false $false) -join "`n"
        Assert-Match $p 'wsl --import devms'; Assert-Match $p 'portproxy'; Assert-Match $p 'Scheduled task'; Assert-Match $p 'SHA256'
        Assert-Match $p 'wsl --terminate devms'
        Assert-True ($p -notlike '*wsl --shutdown*') 'the plan must never shut WSL down'
    }
    It 'skips import for an existing distro and portproxy when mirrored' {
        $p = (Get-DevmsPlan $conf 'devms' $true 'mirrored' $true $true) -join "`n"
        Assert-True ($p -notlike '*wsl --import*'); Assert-Match $p 'Mirrored networking is active'; Assert-True ($p -notlike '*netsh*')
    }
    It 'mentions the offline images' {
        Assert-Match ((Get-DevmsPlan $conf 'devms' $false 'nat' $false $true) -join "`n") '--images'
    }
    It 'boot script keeps the distro alive and never shuts WSL down' {
        $b = Get-BootScriptText
        Assert-Match $b 'sleep'; Assert-Match $b 'portproxy'
        Assert-True ($b -notlike '*--shutdown*')
    }
    It 'boot script reads -Ports 18080,18443 from the task command line as two ports' {
        $head = (Get-BootScriptText) -split '\$keep = \$null' | Select-Object -First 1
        $f = Join-Path ([IO.Path]::GetTempPath()) ('devms-boot-' + [guid]::NewGuid().ToString('N') + '.ps1')
        Set-Content -Path $f -Value ($head + "`n`$PortList -join '|'") -Encoding ASCII
        try { $out = (& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $f -Distro devms -Ports 18080,18443 | Out-String).Trim() }
        finally { Remove-Item -Force $f }
        Assert-Equal $out '18080|18443'
    }
    It 'names tasks and rules per distro' {
        Assert-Match (Get-TaskName 'devms') 'devms'; Assert-Match (Get-FirewallRuleName 'x1') 'x1'
    }
    It 'records the trusted CA per distro under ProgramData (uninstall removes exactly that certificate)' {
        $r = Get-TrustedCaRecord 'devms-a'
        Assert-True ($r.StartsWith((Join-Path $env:ProgramData 'devms'))) $r
        Assert-True ($r.EndsWith('devms-a-trusted-ca.txt')) $r
    }
}

Describe 'devms.ps1 dry run (separate process, nothing changes)' {
    It 'prints the plan for a valid config and exits 0' {
        $tmp = Join-Path ([IO.Path]::GetTempPath()) ('devms-pester-' + [guid]::NewGuid().ToString('N'))
        New-Item -ItemType Directory -Path $tmp | Out-Null
        Set-Content -Path (Join-Path $tmp 'devms.conf') -Value @('DEVMS_DOMAIN=test', 'DEVMS_ADMIN_EMAIL=a@b.co', 'DEVMS_COMPANY=Acme', 'DEVMS_COMPANY_SLUG=acme')
        $out = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $here '..\devms.ps1') install -Config (Join-Path $tmp 'devms.conf') -DryRun -SkipChecks 2>&1 | Out-String
        $code = $LASTEXITCODE
        Remove-Item -Recurse -Force $tmp
        Assert-Equal $code 0
        Assert-Match $out 'configuration is valid'; Assert-Match $out 'Plan'; Assert-Match $out 'dry run finished'
    }
    It 'rejects an invalid config with exit code 2' {
        $tmp = Join-Path ([IO.Path]::GetTempPath()) ('devms-pester-' + [guid]::NewGuid().ToString('N'))
        New-Item -ItemType Directory -Path $tmp | Out-Null
        Set-Content -Path (Join-Path $tmp 'devms.conf') -Value @('DEVMS_DOMAIN=nope')
        $out = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $here '..\devms.ps1') install -Config (Join-Path $tmp 'devms.conf') -DryRun 2>&1 | Out-String
        $code = $LASTEXITCODE
        Remove-Item -Recurse -Force $tmp
        Assert-Equal $code 2
        Assert-Match $out 'DEVMS_ADMIN_EMAIL is required'
    }
}

Describe 'LAN mode and offline install' {
    function New-LanConf([string[]] $Extra = @()) {
        (Read-DevmsConf (@('DEVMS_DOMAIN=dms.internal', 'DEVMS_ADMIN_EMAIL=a@b.co', 'DEVMS_COMPANY=X', 'DEVMS_COMPANY_SLUG=xx') + $Extra)).Values
    }
    It 'accepts a private name in LAN mode and defaults the new keys' {
        $c = New-LanConf @('DEVMS_NETWORK=lan')
        Assert-Equal @(Test-DevmsConf $c).Count 0
        Assert-Equal $c['DEVMS_LAN_DNS'] 'hosts'
        Assert-Equal (Get-EffectiveNetwork $c $false) 'lan'
    }
    It 'default network is internet, offline implies lan unless set' {
        $c = New-LanConf
        Assert-Equal (Get-EffectiveNetwork $c $false) 'internet'
        Assert-Equal (Get-EffectiveNetwork $c $true) 'lan'
        $c['DEVMS_NETWORK'] = 'internet'
        Assert-Equal (Get-EffectiveNetwork $c $true) 'internet'
    }
    It 'rejects .local and DEVMS_DOMAIN=test in LAN mode, warns on public suffixes' {
        $m = (Test-DevmsConf (New-LanConf @('DEVMS_NETWORK=lan', 'DEVMS_DOMAIN=dms.local'))) -join ' | '
        Assert-Match $m 'mDNS'
        $m = (Test-DevmsConf (New-LanConf @('DEVMS_DOMAIN=test')) $true) -join ' | '
        Assert-Match $m 'needs public DNS'
        $c = New-LanConf @('DEVMS_NETWORK=lan', 'DEVMS_DOMAIN=dms.example.com')
        Assert-Equal @(Test-DevmsConf $c).Count 0
        Assert-Match ((Get-DevmsConfWarnings $c) -join ' ') 'public suffix'
        Assert-Equal @(Get-DevmsConfWarnings (New-LanConf @('DEVMS_NETWORK=lan'))).Count 0
    }
    It 'validates the new keys' {
        $m = (Test-DevmsConf (New-LanConf @('DEVMS_NETWORK=mesh', 'DEVMS_LAN_DNS=bind', 'DEVMS_LAN_IP=300.1.1.1'))) -join ' | '
        Assert-Match $m "DEVMS_NETWORK='mesh'"; Assert-Match $m "DEVMS_LAN_DNS='bind'"; Assert-Match $m "DEVMS_LAN_IP='300.1.1.1'"
    }
    It 'full offline plan: bundled rootfs, --offline, no download, hosts and CA only with the switches' {
        $c = New-LanConf
        $p = (Get-DevmsPlan $c 'devms' $false 'nat' $false $false $false $true $false $false) -join "`n"
        Assert-Match $p 'offline bundle'; Assert-Match $p '--offline'; Assert-Match $p 'no network'
        Assert-True ($p -notlike '*Download the official*') 'an offline plan must not download anything'
        Assert-True ($p -notlike '*wsl --update*'); Assert-True ($p -notlike '*wsl --shutdown*')
        Assert-True ($p -notlike '*hosts file*') 'hosts file untouched without -AddHostsEntries'
        Assert-True ($p -notlike '*Trusted Root*') 'CA store untouched without -TrustCA'
        $p = (Get-DevmsPlan $c 'devms' $false 'nat' $false $false $false $true $true $true) -join "`n"
        Assert-Match $p 'hosts file'; Assert-Match $p 'Trusted Root'
    }
    It 'online plan is unchanged and still downloads the rootfs' {
        $c = (Read-DevmsConf @('DEVMS_DOMAIN=dms.example.com', 'DEVMS_ADMIN_EMAIL=a@b.co', 'DEVMS_COMPANY=X', 'DEVMS_COMPANY_SLUG=xx')).Values
        Assert-Match ((Get-DevmsPlan $c 'devms' $false 'nat' $false $false) -join "`n") 'Download the official Ubuntu'
    }
    It 'hosts block is replaced, not duplicated, and removable' {
        $orig = "127.0.0.1 localhost`r`n"
        $a = Set-HostsBlock $orig @('192.168.1.20 acme.dms.internal') 'devms'
        $b = Set-HostsBlock $a @('192.168.1.21 acme.dms.internal') 'devms'
        Assert-Equal ([regex]::Matches($b, 'BEGIN devMS').Count) 1
        Assert-Match $b '192.168.1.21'; Assert-True ($b -notlike '*192.168.1.20*')
        Assert-Match $b '127.0.0.1 localhost'
        Assert-Equal (Remove-HostsBlock $b 'devms') $orig
        Assert-Match (Set-HostsBlock $b @('10.0.0.1 x') 'other') 'BEGIN devMS (other)'
    }
    It 'reads the data lines of hosts.txt' {
        $l = Get-HostsDataLines @('# comment', '', '192.168.1.20 acme.dms.internal auth.dms.internal platform.dms.internal s3.dms.internal')
        Assert-Equal @($l).Count 1
    }
    It 'checks the bundle folder and the manifest' {
        $d = Join-Path ([IO.Path]::GetTempPath()) ('devms-bundle-' + [guid]::NewGuid().ToString('N'))
        New-Item -ItemType Directory -Path "$d\images", "$d\windows" | Out-Null
        try {
            Assert-Equal @(Get-OfflineBundleProblems $d 'AMD64').Count 3
            Set-Content "$d\MANIFEST.txt" @('devms-offline-bundle: 1', 'devms-version: 1.2.3', 'arch: amd64')
            Set-Content "$d\images\devms-images.tar" 'x'
            Set-Content "$d\windows\ubuntu-24.04.5-wsl-amd64.wsl" 'x'
            Assert-Match ((Get-OfflineBundleProblems $d 'AMD64') -join ' ') '.sha256'
            Set-Content "$d\windows\ubuntu-24.04.5-wsl-amd64.wsl.sha256" 'abc  x'
            Assert-Equal @(Get-OfflineBundleProblems $d 'AMD64').Count 0
            Assert-Match ((Get-OfflineBundleProblems $d 'ARM64') -join ' ') 'arm64'
            Assert-Equal (Get-ManifestValue (Get-Content "$d\MANIFEST.txt") 'devms-version') '1.2.3'
        } finally { Remove-Item -Recurse -Force $d }
    }
    It 'refuses DEVMS_LAN_DNS=dnsmasq on Windows and never runs a DNS lookup in LAN mode (separate process dry run)' {
        $tmp = Join-Path ([IO.Path]::GetTempPath()) ('devms-pester-' + [guid]::NewGuid().ToString('N'))
        New-Item -ItemType Directory -Path "$tmp\images", "$tmp\windows" | Out-Null
        Set-Content "$tmp\MANIFEST.txt" @('devms-offline-bundle: 1', 'devms-version: 1.2.3', 'arch: amd64')
        Set-Content "$tmp\images\devms-images.tar" 'x'
        Set-Content "$tmp\windows\ubuntu-24.04.5-wsl-amd64.wsl" 'x'
        Set-Content "$tmp\windows\ubuntu-24.04.5-wsl-amd64.wsl.sha256" 'abc  x'
        $ps1 = Join-Path $here '..\devms.ps1'
        try {
            Set-Content "$tmp\a.conf" @('DEVMS_DOMAIN=dms.internal', 'DEVMS_ADMIN_EMAIL=a@b.co', 'DEVMS_COMPANY=Acme', 'DEVMS_COMPANY_SLUG=acme', 'DEVMS_LAN_DNS=dnsmasq')
            $out = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $ps1 install -Config "$tmp\a.conf" -Offline $tmp -DryRun -SkipChecks 2>&1 | Out-String
            Assert-Equal $LASTEXITCODE 2; Assert-Match $out 'not supported on Windows'
            Set-Content "$tmp\b.conf" @('DEVMS_DOMAIN=dms.internal', 'DEVMS_ADMIN_EMAIL=a@b.co', 'DEVMS_COMPANY=Acme', 'DEVMS_COMPANY_SLUG=acme')
            $out = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $ps1 install -Config "$tmp\b.conf" -Offline $tmp -DryRun -SkipChecks 2>&1 | Out-String
            Assert-Equal $LASTEXITCODE 0
            Assert-Match $out 'offline bundle'; Assert-Match $out 'no network access will be used'; Assert-Match $out 'dry run finished'
            Assert-True ($out -notlike '*DNS:*') 'no DNS/public-address check in LAN mode'
            Assert-True ($out -notlike '*downloading*')
        } finally { Remove-Item -Recurse -Force $tmp }
    }
}

Describe 'WSL package' {
    It 'tells modern, built-in and missing apart, whatever the display language' {
        $m = Get-WslPackageState $true 0 "Version WSL : 2.1.5.0`nVersion du noyau : 5.15.146.1-2"
        Assert-Equal $m.State 'modern'; Assert-Equal $m.Version '2.1.5.0'
        Assert-Equal (Get-WslPackageState $true -1 'Invalid command line option: --version').State 'inbox'
        Assert-Equal (Get-WslPackageState $true 1 '').State 'inbox'
        Assert-Equal (Get-WslPackageState $false 1 '').State 'missing'
    }
    It 'strips the NUL characters of UTF-16 output' {
        Assert-Equal (ConvertFrom-WslOutput @("E`0r`0r`0o`0r`0", "`0", 'x')) "Error`nx"
    }
    It 'picks the newest WSL installer of the architecture and reads msiexec codes' {
        $n = @('wsl.2.9.1.0.x64.msi', 'wsl.2.10.0.0.x64.msi', 'wsl.3.0.5.0.arm64.msi', 'other.msi')
        Assert-Equal (Select-BundleWslMsi $n 'AMD64') 'wsl.2.10.0.0.x64.msi'
        Assert-Equal (Select-BundleWslMsi $n 'ARM64') 'wsl.3.0.5.0.arm64.msi'
        Assert-Equal (Select-BundleWslMsi @() 'AMD64') ''
        Assert-Equal (Get-MsiExitResult 0) 'ok'; Assert-Equal (Get-MsiExitResult 3010) 'reboot'; Assert-Equal (Get-MsiExitResult 1641) 'reboot'; Assert-Equal (Get-MsiExitResult 1603) 'failed'
    }
    It 'asks the offline bundle for the WSL installer only when WSL is missing' {
        $d = Join-Path ([IO.Path]::GetTempPath()) ('devms-msi-' + [guid]::NewGuid().ToString('N'))
        New-Item -ItemType Directory -Path "$d\images", "$d\windows" | Out-Null
        try {
            Set-Content "$d\MANIFEST.txt" 'devms-offline-bundle: 1'
            Set-Content "$d\images\devms-images.tar" 'x'
            Assert-Equal @(Get-OfflineBundleProblems $d 'AMD64' $false).Count 0
            Assert-Match ((Get-OfflineBundleProblems $d 'AMD64' $false $true) -join ' ') 'wsl.<version>.x64.msi'
            Set-Content "$d\windows\wsl.3.0.5.0.x64.msi" 'x'
            Assert-Match ((Get-OfflineBundleProblems $d 'AMD64' $false $true) -join ' ') 'wsl.3.0.5.0.x64.msi.sha256'
            Set-Content "$d\windows\wsl.3.0.5.0.x64.msi.sha256" 'abc  x'
            Assert-Equal @(Get-OfflineBundleProblems $d 'AMD64' $false $true).Count 0
        } finally { Remove-Item -Recurse -Force $d }
    }
}

Describe 'Virtualization doctor' {
    function New-Report([hashtable] $Change = @{}) {
        $r = @{ FirmwareEnabled = $false; HypervisorPresent = $true; LaunchType = 'auto'; VmcomputeExists = $true; VmcomputeStatus = 'Running'
            VmcomputeStartType = 'Manual'; Model = 'OptiPlex 7090'; Manufacturer = 'Dell Inc.'; WslFeature = 'enabled'; VmpFeature = 'enabled' }
        foreach ($k in $Change.Keys) { $r[$k] = $Change[$k] }
        return [pscustomobject]$r
    }
    function Get-Text($v) { return (($v.Lines | ForEach-Object { $_.Text }) -join ' | ') }

    It 'reads hypervisorlaunchtype from localized bcdedit output' {
        Assert-Equal (Get-BcdLaunchType @('Chargeur de demarrage Windows', 'identificateur          {current}', 'hypervisorlaunchtype    Auto')) 'auto'
        Assert-Equal (Get-BcdLaunchType @('hypervisorlaunchtype    Off')) 'off'
        Assert-Equal (Get-BcdLaunchType @('device  partition=C:')) 'unset'
        Assert-Equal (Get-BcdLaunchType @('Acces refuse.') 1) 'unknown'
    }
    It 'is ok on a healthy machine (the firmware flag reads False while the hypervisor runs)' {
        Assert-Equal (Get-VirtualizationVerdict (New-Report)).Verdict 'ok'
        Assert-Equal (Get-VirtualizationVerdict (New-Report @{ VmcomputeStatus = 'Stopped' })).Verdict 'ok'
        Assert-Equal (Get-VirtualizationVerdict (New-Report @{ LaunchType = 'unknown' })).Verdict 'ok'
    }
    It 'blocks when the firmware has virtualization off' {
        $v = Get-VirtualizationVerdict (New-Report @{ HypervisorPresent = $false })
        Assert-Equal $v.Verdict 'blocking'; Assert-Match (Get-Text $v) 'BIOS'
    }
    It 'sees firmware enabled but hypervisor not started' {
        $off = Get-VirtualizationVerdict (New-Report @{ HypervisorPresent = $false; FirmwareEnabled = $true; LaunchType = 'off' })
        Assert-Equal $off.Verdict 'fixable'; Assert-Equal ($off.Fixes -join ',') 'bcdedit'
        $auto = Get-VirtualizationVerdict (New-Report @{ HypervisorPresent = $false; FirmwareEnabled = $true; VmcomputeStatus = 'Stopped' })
        Assert-Equal $auto.Verdict 'needs-reboot'
    }
    It 'marks disabled features and a disabled vmcompute as fixable, pending ones as needing a reboot' {
        $v = Get-VirtualizationVerdict (New-Report @{ HypervisorPresent = $false; FirmwareEnabled = $true; WslFeature = 'disabled'; VmpFeature = 'disabled'; VmcomputeExists = $false; VmcomputeStatus = ''; LaunchType = 'unset' })
        Assert-Equal $v.Verdict 'fixable'; Assert-Equal ($v.Fixes -join ',') 'enable-features'
        Assert-Equal ((Get-VirtualizationVerdict (New-Report @{ VmcomputeStartType = 'Disabled'; VmcomputeStatus = 'Stopped' })).Fixes -join ',') 'vmcompute'
        Assert-Equal (Get-VirtualizationVerdict (New-Report @{ VmpFeature = 'pending' })).Verdict 'needs-reboot'
    }
    It 'advises nested virtualization in a virtual machine' {
        $hv = @{ Model = 'Virtual Machine'; Manufacturer = 'Microsoft Corporation' }
        Assert-Equal (Get-VirtualMachineKind $hv.Model $hv.Manufacturer) 'Hyper-V'
        Assert-Equal (Get-VirtualMachineKind 'Surface Laptop' 'Microsoft Corporation') ''
        Assert-Equal (Get-VirtualMachineKind 'VMware7,1' 'VMware, Inc.') 'VMware'
        Assert-Equal (Get-VirtualMachineKind 'VirtualBox' 'innotek GmbH') 'VirtualBox'
        Assert-Equal (Get-VirtualMachineKind 'Standard PC (i440FX + PIIX, 1996)' 'QEMU') 'KVM'
        $v = Get-VirtualizationVerdict (New-Report ($hv + @{ VmcomputeStatus = 'Stopped' }))
        Assert-Equal $v.Verdict 'ok'; Assert-Match (Get-Text $v) 'ExposeVirtualizationExtensions'
        $b = Get-VirtualizationVerdict (New-Report @{ HypervisorPresent = $false; Model = 'Standard PC (Q35 + ICH9, 2009)'; Manufacturer = 'QEMU' })
        Assert-Equal $b.Verdict 'blocking'; Assert-Match (Get-Text $b) 'host'
    }
}

Describe 'OCR models' {
    It 'validates DEVMS_OCR_MODELS, plans it and asks the bundle only for best' {
        $r = Read-DevmsConf @('DEVMS_DOMAIN=dms.example.com', 'DEVMS_ADMIN_EMAIL=a@b.co', 'DEVMS_COMPANY=X', 'DEVMS_COMPANY_SLUG=xx')
        Assert-Equal $r.Values['DEVMS_OCR_MODELS'] 'fast'
        Assert-Match ((Get-DevmsPlan $r.Values 'devms' $false 'nat' $false $false) -join ' ') 'OCR models: fast'
        $r.Values['DEVMS_OCR_MODELS'] = 'best'
        Assert-Equal @(Test-DevmsConf $r.Values).Count 0
        Assert-Match ((Get-DevmsPlan $r.Values 'devms' $false 'nat' $false $false) -join ' ') 'tessdata_best downloaded'
        $r.Values['DEVMS_OCR_MODELS'] = 'good'
        Assert-Match ((Test-DevmsConf $r.Values) -join ' ') 'must be fast or best'
        $none = Join-Path ([IO.Path]::GetTempPath()) ('devms-none-' + [guid]::NewGuid().ToString('N'))
        Assert-Equal (@(Get-OfflineBundleProblems $none 'AMD64' $false $false $true).Count - @(Get-OfflineBundleProblems $none 'AMD64' $false).Count) 6
    }
}

Describe 'WSL errors' {
    It 'maps known codes to a remedy' {
        Assert-Match ((Get-WslErrorAdvice 'Error code: Wsl/Service/RegisterDistro/CreateVm/HCS/HCS_E_SERVICE_NOT_AVAILABLE') -join ' ') 'doctor'
        Assert-Match ((Get-WslErrorAdvice 'Error: 0x80370102') -join ' ') 'BIOS'
        Assert-Match ((Get-WslErrorAdvice 'HCS_E_HYPERV_NOT_INSTALLED') -join ' ') 'Virtual Machine Platform'
        Assert-Match ((Get-WslErrorAdvice '0x80370114') -join ' ') 'restart'
        Assert-Match ((Get-WslErrorAdvice 'WSL_E_VM_MODE_INVALID_STATE') -join ' ') 'restart'
        Assert-Match ((Get-WslErrorAdvice '0x8004032d') -join ' ') 'Subsystem for Linux'
        Assert-Match ((Get-WslErrorAdvice '0x80070422') -join ' ') 'disabled'
        Assert-Match ((Get-WslErrorAdvice 'Wsl/Service/RegisterDistro/ERROR_ALREADY_EXISTS') -join ' ') 'nothing existing was removed'
        Assert-Match ((Get-WslErrorAdvice 'Wsl/Service/RegisterDistro/E_FAIL') -join ' ') 'WSL service'
        Assert-Equal @(Get-WslErrorAdvice 'something else').Count 0
    }
}

Describe 'Resume after reboot' {
    It 'rebuilds the command line with absolute paths and the -Resumed marker' {
        $bound = @{ Command = 'install'; Config = '.\devms.conf'; Yes = [switch]$true; DryRun = [switch]$false; DistroName = 'devms2'; Reboot = [switch]$true }
        $a = @(Get-ResumeArguments 'C:\dev ms\devms.ps1' 'install' $bound @{ Config = 'C:\dev ms\devms.conf'; Offline = 'D:\bundle\' })
        $line = $a -join ' '
        Assert-Equal $line '-NoProfile -ExecutionPolicy Bypass -File "C:\dev ms\devms.ps1" install -Config "C:\dev ms\devms.conf" -DistroName devms2 -Offline D:\bundle\ -Yes -Resumed'
    }
    It 'quotes a trailing backslash safely and refuses quotes' {
        Assert-Equal (ConvertTo-CommandLineArgument 'D:\my files\') '"D:\my files\\"'
        $threw = $false; try { ConvertTo-CommandLineArgument 'a"b' | Out-Null } catch { $threw = $true }
        Assert-True $threw
    }
    It 'names the task and the desktop file after the distro' {
        Assert-Equal (Get-ResumeTaskName 'devms') 'devMS (devms) resume'
        Assert-Equal (Get-AccessFileName 'devms') 'devMS access.txt'
        Assert-Equal (Get-AccessFileName 'qa') 'devMS access (qa).txt'
    }
}

Describe 'Linux spellings of the switches' {
    It 'maps --purge and friends for the commands devms.ps1 runs itself' {
        $r = Convert-NativeArgs 'uninstall' @('--purge', '--yes')
        Assert-Equal ($r.Switches -join ',') 'Purge,Yes'; Assert-Equal $r.Unknown.Count 0
        $r = Convert-NativeArgs 'Uninstall' @('--PURGE', '-y', '--dry-run')
        Assert-Equal ($r.Switches -join ',') 'Purge,Yes,DryRun'
    }
    It 'reports unknown words instead of ignoring them' {
        $r = Convert-NativeArgs 'uninstall' @('--purge-all')
        Assert-Equal ($r.Unknown -join ',') '--purge-all'; Assert-Equal $r.Switches.Count 0
    }
    It 'leaves the commands passed into the distro alone' {
        $r = Convert-NativeArgs 'document' @('empty-trash', '--yes', '--gc-now')
        Assert-Equal $r.Switches.Count 0; Assert-Equal $r.Unknown.Count 0
    }
}

Describe 'Offline bundle of passthrough commands' {
    It 'takes --offline PATH and --offline=PATH out of the words' {
        $r = Split-OfflineArgs @('ocr-models', 'best', '--offline', 'C:\devms\b')
        Assert-Equal ($r.Parts -join ' ') 'ocr-models best'; Assert-Equal $r.Offline 'C:\devms\b'
        $r = Split-OfflineArgs @('upgrade', '--offline=D:\x y\b.tar', '--yes')
        Assert-Equal ($r.Parts -join ' ') 'upgrade --yes'; Assert-Equal $r.Offline 'D:\x y\b.tar'
        $r = Split-OfflineArgs @('install', '--offline', '-Yes')
        Assert-Equal $r.Offline 'auto'; Assert-Equal ($r.Parts -join ' ') 'install -Yes'
        $r = Split-OfflineArgs @('ocr-models', 'fast')
        Assert-Equal $r.Offline ''; Assert-Equal $r.Parts.Count 2
    }
    It 'finds the bundle root inside the folder it was extracted to' {
        $base = Join-Path ([IO.Path]::GetTempPath()) ('devms-t-' + [guid]::NewGuid().ToString('N').Substring(0, 6))
        $root = Join-Path $base 'devms-offline-9.9.9'
        New-Item -ItemType Directory -Force -Path $root | Out-Null
        Set-Content -Path (Join-Path $root 'MANIFEST.txt') -Value 'x'
        try {
            Assert-Equal (Resolve-BundleRoot $base) $root
            Assert-Equal (Resolve-BundleRoot $root) $root
        } finally { Remove-Item -Recurse -Force $base }
    }
}
