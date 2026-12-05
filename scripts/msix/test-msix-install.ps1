<#
.SYNOPSIS
    Installs a built Claudally MSIX for real and checks it behaves (#53). CI only.

.DESCRIPTION
    Signs the package with a throwaway certificate, trusts that certificate machine-wide, installs
    the package with Add-AppxPackage (so it lands under WindowsApps, read-only, like a Store install)
    and verifies:
      1. the claudally-mcp alias exists and serves MCP over stdio;
      2. nothing but JSON-RPC appears on stdout;
      3. the server reads .env from the per-user state folder, not the package folder;
      4. the package folder was not written to;
      5. started hidden (as an AI app starts it) it still serves MCP and shows no window;
      6. the tray starts from the Start menu entry and writes first-run settings;
      7. killing the launcher takes the node process down with it.
      8. the connect step works from a PowerShell outside the package;
      9. updated while the tray is running, the tray moves to the new version's folder (#68).

    It trusts a certificate machine-wide and installs a package, so it refuses to run outside CI.
    Windows PowerShell 5.1. Keep this file ASCII.
#>
param(
    [Parameter(Mandatory = $true)][string]$Msix,
    [string]$Publisher = 'CN=Claudally Dev',
    [string]$IdentityName = 'JinaCode.Claudally.Dev'
)

$ErrorActionPreference = 'Stop'
if ($env:CI -ne 'true') { throw 'test-msix-install.ps1 only runs on a CI runner: it trusts a test certificate machine-wide.' }

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$failures = @()
function Assert-That([bool]$Condition, [string]$What) {
    if ($Condition) { Write-Host "  PASS  $What" -ForegroundColor Green }
    else { Write-Host "  FAIL  $What" -ForegroundColor Red; $script:failures += $What }
}
function Invoke-Native([scriptblock]$Block) {
    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try { $out = & $Block 2>&1 | ForEach-Object { "$_" } } finally { $ErrorActionPreference = $prev }
    return [pscustomobject]@{ Output = ($out -join "`n"); ExitCode = $LASTEXITCODE }
}
function Invoke-McpCheck([string[]]$Arguments) {
    $r = Invoke-Native { node (Join-Path $repoRoot 'scripts\msix\mcp-check.mjs') @Arguments }
    $line = ($r.Output -split "`n" | Where-Object { $_.Trim().StartsWith('{') } | Select-Object -Last 1)
    Write-Host "  $line"
    if (-not $line) { return [pscustomobject]@{ ok = $false; error = $r.Output } }
    return ($line | ConvertFrom-Json)
}

Write-Host '==> Sign with a throwaway certificate and trust it' -ForegroundColor Cyan
$cert = New-SelfSignedCertificate -Type Custom -Subject $Publisher -KeyUsage DigitalSignature -FriendlyName 'Claudally MSIX CI test' -CertStoreLocation 'Cert:\CurrentUser\My' -TextExtension @('2.5.29.37={text}1.3.6.1.5.5.7.3.3', '2.5.29.19={text}')
$pfx = Join-Path $env:RUNNER_TEMP 'claudally-ci-test.pfx'
$password = [guid]::NewGuid().ToString('N')
# A throwaway password for a throwaway certificate, built without ConvertTo-SecureString -AsPlainText.
$securePassword = New-Object System.Security.SecureString
foreach ($ch in $password.ToCharArray()) { $securePassword.AppendChar($ch) }
Export-PfxCertificate -Cert $cert -FilePath $pfx -Password $securePassword | Out-Null
$cer = Join-Path $env:RUNNER_TEMP 'claudally-ci-test.cer'
Export-Certificate -Cert $cert -FilePath $cer | Out-Null
Import-Certificate -FilePath $cer -CertStoreLocation 'Cert:\LocalMachine\TrustedPeople' | Out-Null

$signtool = Get-ChildItem -Path (Join-Path ${env:ProgramFiles(x86)} 'Windows Kits\10\bin') -Filter 'signtool.exe' -Recurse |
    Where-Object { $_.FullName -match '\\10\.[0-9.]+\\x64\\' } | Sort-Object FullName -Descending | Select-Object -First 1
$sign = Invoke-Native { & $signtool.FullName sign /fd SHA256 /f $pfx /p $password $Msix }
if ($sign.ExitCode -ne 0) { throw "signtool failed: $($sign.Output)" }

Write-Host '==> Install' -ForegroundColor Cyan
Get-AppxPackage -Name $IdentityName | Remove-AppxPackage -ErrorAction SilentlyContinue
Add-AppxPackage -Path $Msix
$pkg = Get-AppxPackage -Name $IdentityName
if (-not $pkg) { throw 'the package did not install' }
Write-Host "  Installed $($pkg.PackageFullName)"
Write-Host "  at $($pkg.InstallLocation)"
# Anything in the package folder with a later write time than this was written by a running Claudally.
Start-Sleep -Seconds 2
$installedAt = Get-Date

$alias = Join-Path $env:LOCALAPPDATA 'Microsoft\WindowsApps\claudally-mcp.exe'
$stateReal = Join-Path $env:LOCALAPPDATA 'Claudally'
$stateRedirected = Join-Path $env:LOCALAPPDATA "Packages\$($pkg.PackageFamilyName)\LocalCache\Local\Claudally"

try {
    Write-Host '==> Checks' -ForegroundColor Cyan
    Assert-That ($pkg.InstallLocation -like '*\WindowsApps\*') 'installed under WindowsApps, like a Store install'
    Assert-That (Test-Path -LiteralPath $alias) 'claudally-mcp.exe alias exists'

    $first = Invoke-McpCheck @($alias)
    Assert-That ([bool]$first.ok -and $first.tools -gt 0) "serves MCP over stdio through the alias ($($first.tools) tools)"
    Assert-That ($first.server -eq 'Claudally') 'identifies itself as Claudally'
    Assert-That (-not $first.nonJsonStdout) 'nothing but JSON-RPC on stdout'
    Assert-That ($first.readonly -eq $false) 'not read-only before any settings exist'

    # The launcher creates the state folder. Under default write virtualization a folder the package
    # creates is private to it; if a classic install already made %LOCALAPPDATA%\Claudally, that one is used.
    $state = if (Test-Path -LiteralPath $stateRedirected) { $stateRedirected } elseif (Test-Path -LiteralPath $stateReal) { $stateReal } else { $null }
    Assert-That ([bool]$state) "the launcher created the state folder ($state)"

    if ($state) {
        [System.IO.File]::WriteAllText((Join-Path $state '.env'), "READONLY_MODE=true`r`n", $Utf8NoBom)
        $second = Invoke-McpCheck @($alias)
        Assert-That ($second.readonly -eq $true) 'the server reads .env from the state folder'
        Remove-Item -LiteralPath (Join-Path $state '.env') -Force
    }

    $written = Get-ChildItem -LiteralPath $pkg.InstallLocation -Recurse -File -ErrorAction SilentlyContinue |
        Where-Object { $_.LastWriteTime -gt $installedAt } | Select-Object -First 5
    Assert-That (-not (Test-Path -LiteralPath (Join-Path $pkg.InstallLocation '.env'))) 'no .env in the package folder'
    Assert-That (-not $written) "no file in the package folder was written after install ($(($written | ForEach-Object { $_.Name }) -join ', '))"

    # An AI app starts the command hidden, with no console. It must still talk, and must not put a
    # terminal window on the user's desktop. The visible run above tells us whether this machine can
    # show the difference at all: started normally, the launcher owns a console window.
    $hiddenRun = Invoke-McpCheck @($alias, '--hidden')
    Assert-That ([bool]$hiddenRun.ok -and $hiddenRun.tools -gt 0) "serves MCP when started hidden, as an AI app starts it ($($hiddenRun.tools) tools)"
    if ($first.withVisibleWindow) {
        Assert-That (-not $hiddenRun.withVisibleWindow) "started hidden, no process shows a window (visible run showed: $($first.withVisibleWindow -join ', '); hidden run: $($hiddenRun.withVisibleWindow -join ', '))"
    } else {
        Write-Host '  NOTE  this machine shows no console window even for a normal start, so the no-window check cannot be made here' -ForegroundColor Yellow
    }

    # The tray, started the way the Start menu starts it. First run must write the settings file
    # into the state folder (there is no installer wizard to do it), and the tray must stay up.
    if ($state -and (Test-Path -LiteralPath (Join-Path $state '.env'))) { Remove-Item -LiteralPath (Join-Path $state '.env') -Force }
    $isTray = { Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -like '*tally-mcp-tray.ps1*' -and $_.CommandLine -like "*$($pkg.PackageFullName)*" } }
    # A stand-in Tally, so first run has something to find: an exe in the usual place whose tally.ini
    # names a data folder. Only created when this machine has no Tally there (a CI runner).
    $fakeTallyDir = Join-Path $env:ProgramFiles 'TallyPrime'
    $fakeData = Join-Path $env:TEMP 'claudally-fake-tally-data'
    $madeFakeTally = $false
    if (-not (Test-Path -LiteralPath $fakeTallyDir) -and -not (Test-Path -LiteralPath (Join-Path $env:ProgramFiles 'TallyPrimeEditLog')) -and -not (Get-Process -Name tally -ErrorAction SilentlyContinue)) {
        try {
            New-Item -ItemType Directory -Force -Path $fakeTallyDir, $fakeData | Out-Null
            Set-Content -LiteralPath (Join-Path $fakeTallyDir 'tally.exe') -Value 'not a program' -Encoding ASCII
            Set-Content -LiteralPath (Join-Path $fakeTallyDir 'tally.ini') -Value @('[Tally]', "Data = $fakeData", 'Client Server = Both') -Encoding ASCII
            $madeFakeTally = $true
        } catch { Write-Host "  NOTE  could not create a stand-in Tally ($($_.Exception.Message)); the detection check is skipped" -ForegroundColor Yellow }
    }
    Start-Process "shell:AppsFolder\$($pkg.PackageFamilyName)!Claudally"
    $trayEnv = $null
    for ($i = 0; $i -lt 40 -and -not $trayEnv; $i++) {
        Start-Sleep -Seconds 1
        foreach ($dir in @($stateRedirected, $stateReal)) { $candidate = Join-Path $dir '.env'; if (Test-Path -LiteralPath $candidate) { $trayEnv = $candidate } }
    }
    Assert-That ([bool]$trayEnv) "first run of the tray wrote the settings file ($trayEnv)"
    if ($trayEnv) { Assert-That ((Get-Content -LiteralPath $trayEnv -Raw) -match 'DEPLOYMENT_MODE=local') 'the first-run settings are local mode' }
    Start-Sleep -Seconds 10
    if ($madeFakeTally -and $trayEnv) {
        $envNow = Get-Content -LiteralPath $trayEnv -Raw
        Assert-That ($envNow.Contains('TALLY_EXE_PATH="' + (Join-Path $fakeTallyDir 'tally.exe') + '"')) 'first run found tally.exe'
        Assert-That ($envNow.Contains('TALLY_DATA_PATH="' + $fakeData + '"')) 'first run read the data folder from tally.ini'
        Assert-That ($envNow.Contains('TALLY_INI_PATH="' + (Join-Path $fakeTallyDir 'tally.ini') + '"')) 'first run found tally.ini'
    }
    if ($madeFakeTally) { Remove-Item -LiteralPath $fakeTallyDir -Recurse -Force -ErrorAction SilentlyContinue; Remove-Item -LiteralPath $fakeData -Recurse -Force -ErrorAction SilentlyContinue }
    $trayProcs = @(& $isTray)
    if ($trayProcs.Count -gt 0) {
        Write-Host "  PASS  the tray is running from the package (pid $($trayProcs[0].ProcessId))" -ForegroundColor Green
    } else {
        Write-Host '  NOTE  the tray process is not running after 10 seconds. A CI runner has no notification area, so this may be the runner; check on a real PC' -ForegroundColor Yellow
    }
    # The tray and the server are one application in the manifest. The server must still start
    # while the tray is up, and two AI apps must be able to run it at the same moment.
    $withTray = Invoke-McpCheck @($alias, '--hidden')
    Assert-That ($withTray.ok -eq $true) "serves MCP while the tray is running ($($withTray.tools) tools)"
    $pairOut = @(1, 2 | ForEach-Object { Join-Path $env:TEMP "claudally-pair-$_.json" })
    $pair = @($pairOut | ForEach-Object {
        Start-Process -FilePath (Get-Command node).Source -ArgumentList @("`"$(Join-Path $repoRoot 'scripts\msix\mcp-check.mjs')`"", "`"$alias`"", '--hidden') -NoNewWindow -PassThru -RedirectStandardOutput $_ -RedirectStandardError "$_.err"
    })
    $pair | ForEach-Object { [void]$_.WaitForExit(150000) }
    $pairOk = @($pairOut | ForEach-Object {
        $line = Get-Content -LiteralPath $_ -ErrorAction SilentlyContinue | Where-Object { $_.Trim().StartsWith('{') } | Select-Object -Last 1
        if ($line) { ($line | ConvertFrom-Json).ok -eq $true } else { $false }
    })
    Assert-That (($pairOk | Where-Object { $_ }).Count -eq 2) "two copies of the server run at the same time ($($pairOk -join ', '))"
    $trayProcs | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    if ($trayEnv) { Remove-Item -LiteralPath $trayEnv -Force -ErrorAction SilentlyContinue }

    $kill = Invoke-McpCheck @($alias, '--kill-test')
    Assert-That ([bool]$kill.killTest.passed) "killing the launcher stops node (children: $($kill.killTest.childPids -join ','); still alive: $($kill.killTest.stillAlive -join ','))"

    # The connect step, run the way the tray runs it on a real Store install: from an ordinary
    # PowerShell that is NOT inside the package. Windows refuses to start node.exe from the package
    # folder there ("Access is denied"), which broke "Connect your AI assistant" in the first Store
    # release. The scripts must reach node through the launcher instead.
    $directSaid = 'started'
    try { & (Join-Path $pkg.InstallLocation 'node-portable\node.exe') --version | Out-Null } catch { $directSaid = "$($_.Exception.Message)" }
    Write-Host "  (for the record) node started straight from the package folder, from outside the package: $directSaid"
    $claudeDir = Join-Path $env:APPDATA 'Claude'
    $claudeDirWasThere = Test-Path -LiteralPath $claudeDir
    $claudeConfig = Join-Path $claudeDir 'claude_desktop_config.json'
    $claudeConfigBackup = $null
    if (Test-Path -LiteralPath $claudeConfig) { $claudeConfigBackup = [System.IO.File]::ReadAllText($claudeConfig) }
    New-Item -ItemType Directory -Path $claudeDir -Force | Out-Null
    [System.IO.File]::WriteAllText($claudeConfig, '{}', $Utf8NoBom)
    try {
        $connectScript = Join-Path $pkg.InstallLocation 'scripts\installer\connect-client.ps1'
        $connect = Invoke-Native { powershell.exe -NoProfile -ExecutionPolicy Bypass -File $connectScript -InstallDir $pkg.InstallLocation -Target claude-desktop }
        Write-Host ($connect.Output -split "`n" | Select-Object -Last 6 | ForEach-Object { "    $_" } | Out-String).TrimEnd()
        $entry = $null
        try { $entry = ([System.IO.File]::ReadAllText($claudeConfig) | ConvertFrom-Json).mcpServers.'Tally Prime' } catch { }
        Assert-That ($connect.Output -notmatch 'Access is denied') 'the connect step is not refused by Windows'
        Assert-That ([bool]$entry) "the connect step wrote Claude's 'Tally Prime' entry from outside the package"
        Assert-That ($entry -and "$($entry.command)" -like '*\WindowsApps\claudally-mcp.exe') "the entry names the launcher ($($entry.command))"

        $detailsScript = Join-Path $pkg.InstallLocation 'scripts\installer\connection-details.ps1'
        $details = Invoke-Native { powershell.exe -NoProfile -ExecutionPolicy Bypass -File $detailsScript -InstallDir $pkg.InstallLocation -Json }
        Assert-That ($details.ExitCode -eq 0 -and $details.Output -match 'claudally-mcp\.exe') 'connection details can be read from outside the package'
    } finally {
        if ($null -ne $claudeConfigBackup) { [System.IO.File]::WriteAllText($claudeConfig, $claudeConfigBackup, $Utf8NoBom) }
        elseif ($claudeDirWasThere) { Remove-Item -LiteralPath $claudeConfig -Force -ErrorAction SilentlyContinue }
        else { Remove-Item -LiteralPath $claudeDir -Recurse -Force -ErrorAction SilentlyContinue }
    }

    # An update while the tray is running (#68). The Store installs the new version in a new folder
    # and removes the old one, and does not close the tray (a PowerShell process). The tray must
    # notice and carry on from the new folder; the first Store update left it running from a folder
    # that was gone, with every button failing. The "next version" is this same package, unpacked,
    # given a higher version number and packed again.
    Write-Host '==> Update over a running tray' -ForegroundColor Cyan
    $makeappx = Get-ChildItem -Path (Join-Path ${env:ProgramFiles(x86)} 'Windows Kits\10\bin') -Filter 'makeappx.exe' -Recurse |
        Where-Object { $_.FullName -match '\\10\.[0-9.]+\\x64\\' } | Sort-Object FullName -Descending | Select-Object -First 1
    $nextDir = Join-Path $env:RUNNER_TEMP ('claudally-next-' + [guid]::NewGuid().ToString('N'))
    $unpack = Invoke-Native { & $makeappx.FullName unpack /p $Msix /d $nextDir /o }
    if ($unpack.ExitCode -ne 0) { throw "makeappx unpack failed: $($unpack.Output)" }
    foreach ($generated in @('AppxSignature.p7x', 'AppxBlockMap.xml', '[Content_Types].xml')) {
        $generatedPath = Join-Path $nextDir $generated
        if (Test-Path -LiteralPath $generatedPath) { Remove-Item -LiteralPath $generatedPath -Force }
    }
    $nextManifestPath = Join-Path $nextDir 'AppxManifest.xml'
    $nextManifest = [System.IO.File]::ReadAllText($nextManifestPath)
    $v = [version]$pkg.Version
    $nextVersion = "$($v.Major).$($v.Minor).$($v.Build + 1).0"
    if (-not $nextManifest.Contains("Version=`"$($pkg.Version)`"")) { throw "the manifest does not carry Version=`"$($pkg.Version)`"" }
    [System.IO.File]::WriteAllText($nextManifestPath, $nextManifest.Replace("Version=`"$($pkg.Version)`"", "Version=`"$nextVersion`""), $Utf8NoBom)
    $nextMsix = Join-Path $env:RUNNER_TEMP "claudally-next-$nextVersion.msix"
    $pack = Invoke-Native { & $makeappx.FullName pack /d $nextDir /p $nextMsix /o }
    if ($pack.ExitCode -ne 0) { throw "makeappx pack failed: $($pack.Output)" }
    $signNext = Invoke-Native { & $signtool.FullName sign /fd SHA256 /f $pfx /p $password $nextMsix }
    if ($signNext.ExitCode -ne 0) { throw "signtool failed on the update package: $($signNext.Output)" }

    $allTrays = { @(Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -like '*tally-mcp-tray.ps1*' -and $_.CommandLine -like "*$IdentityName*" }) }
    Start-Process "shell:AppsFolder\$($pkg.PackageFamilyName)!Claudally"
    $oldTray = @()
    for ($i = 0; $i -lt 40 -and $oldTray.Count -eq 0; $i++) { Start-Sleep -Seconds 1; $oldTray = @(& $isTray) }
    Assert-That ($oldTray.Count -gt 0) "the tray is running from $($pkg.Version) before the update"
    Start-Sleep -Seconds 8

    $oldLocation = $pkg.InstallLocation
    $oldFullName = $pkg.PackageFullName
    Add-AppxPackage -Path $nextMsix -ForceTargetApplicationShutdown
    $pkgNext = Get-AppxPackage -Name $IdentityName
    Write-Host "  Updated to $($pkgNext.PackageFullName)"
    Assert-That ($pkgNext.Version -eq $nextVersion) "the update installed ($($pkgNext.Version))"
    Assert-That (-not (Test-Path -LiteralPath (Join-Path $oldLocation 'scripts\tray\tally-mcp-tray.ps1'))) "the old version's folder was removed by the update"
    $survivors = @(& $allTrays | Where-Object { $_.CommandLine -like "*$oldFullName*" })
    Write-Host "  (for the record) right after the update, trays still running from the old folder: $($survivors.Count)"

    $onNew = @(); $onOld = $survivors
    for ($i = 0; $i -lt 90; $i++) {
        Start-Sleep -Seconds 1
        $now = @(& $allTrays)
        $onNew = @($now | Where-Object { $_.CommandLine -like "*$($pkgNext.PackageFullName)*" })
        $onOld = @($now | Where-Object { $_.CommandLine -like "*$oldFullName*" })
        if ($onNew.Count -gt 0 -and $onOld.Count -eq 0) { break }
    }
    if ($survivors.Count -gt 0) {
        Assert-That ($onNew.Count -eq 1) "the tray restarted itself from the new version's folder ($($onNew.Count) running)"
    } else {
        Write-Host '  NOTE  the update closed the tray on this machine, so there was nothing left to move over. The Store did not close it on a real PC' -ForegroundColor Yellow
    }
    Assert-That ($onOld.Count -eq 0) "no tray is left running from the removed folder ($($onOld.Count) running)"
    & $allTrays | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    foreach ($dir in @($stateRedirected, $stateReal)) { Remove-Item -LiteralPath (Join-Path $dir '.env') -Force -ErrorAction SilentlyContinue }
    Remove-Item -LiteralPath $nextDir -Recurse -Force -ErrorAction SilentlyContinue
} finally {
    Get-AppxPackage -Name $IdentityName | Remove-AppxPackage -ErrorAction SilentlyContinue
    Get-ChildItem 'Cert:\LocalMachine\TrustedPeople' | Where-Object { $_.Thumbprint -eq $cert.Thumbprint } | Remove-Item -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath "Cert:\CurrentUser\My\$($cert.Thumbprint)" -ErrorAction SilentlyContinue
}

if ($failures.Count -gt 0) { throw "$($failures.Count) check(s) failed: $($failures -join '; ')" }
Write-Host 'All MSIX install checks passed.' -ForegroundColor Green
