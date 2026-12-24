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
