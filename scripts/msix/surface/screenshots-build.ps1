# Claudally Store build: install it on a real PC and LEAVE it installed, for Store screenshots (#53).
#
#   (no switch)  stops the installer version's tray, registers this folder as a developer-mode
#                package, starts the Store build's tray, and (after asking) points Claude Desktop's
#                "Tally Prime" entry at it. Nothing is cleaned up: take the screenshots, then run
#                this again with -Remove.
#   -Remove      takes the Store build's entry out of Claude Desktop, hands the entry back to the
#                installer version if there is one, removes the package and restarts that tray.
#   -Unattended  for CI: no questions; connects without asking.
# Needs Developer Mode. Windows PowerShell 5.1. Keep this file ASCII.
param(
    [string]$Root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path,
    [switch]$Remove,
    [switch]$Unattended
)

$ErrorActionPreference = 'Stop'
$PackageName = 'JinaCode.Claudally.Dev'
$OutDir      = Join-Path $env:USERPROFILE 'ClaudallyStoreBuild-out'
$StateEnv    = Join-Path $env:LOCALAPPDATA 'Claudally\.env'
$EnvMarker   = Join-Path $OutDir 'env-created-by-store-build'
$ClassicRoot = Join-Path ${env:ProgramFiles} 'TallyMCP'
$Utf8NoBom   = New-Object System.Text.UTF8Encoding($false)

function Say([string]$Text, [string]$Color = 'Gray') { Write-Host $Text -ForegroundColor $Color }
function Step([string]$Text) { Write-Host ''; Write-Host "== $Text" -ForegroundColor Cyan }
function Ask([string]$Question) {
    if ($Unattended) { return $true }
    while ($true) {
        $a = Read-Host "$Question (type y or n, then Enter)"
        if ($a -match '^\s*y') { return $true }
        if ($a -match '^\s*n') { return $false }
    }
}
# Callers wrap this in @(): a single CIM object has no usable .Count in Windows PowerShell 5.1.
function Get-TrayProcesses {
    @(Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -like '*tally-mcp-tray.ps1*' })
}
function Stop-Trays { foreach ($t in @(Get-TrayProcesses)) { Stop-Process -Id $t.ProcessId -Force -ErrorAction SilentlyContinue } }
function Get-TestPackage { Get-AppxPackage -Name $PackageName -ErrorAction SilentlyContinue }
function Invoke-InPackage([string]$ScriptText, [string]$Name, [string]$PackageFamilyName) {
    # Runs a PowerShell snippet inside the package, as the tray would, and waits for its done-file.
    $wrapper = Join-Path $OutDir "$Name.ps1"
    $done = Join-Path $OutDir "$Name.done"
    if (Test-Path -LiteralPath $done) { Remove-Item -LiteralPath $done -Force }
    [System.IO.File]::WriteAllText($wrapper, ("`$env:CLAUDALLY_PACKAGED = '1'`r`n" + $ScriptText + "`r`nSet-Content -LiteralPath '$done' -Value 'done'`r`n"), $Utf8NoBom)
    try {
        Invoke-CommandInDesktopPackage -PackageFamilyName $PackageFamilyName -AppId 'Claudally' -Command 'powershell.exe' -Args "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$wrapper`""
        for ($i = 0; $i -lt 90 -and -not (Test-Path -LiteralPath $done); $i++) { Start-Sleep -Seconds 1 }
    } catch { }
    if (-not (Test-Path -LiteralPath $done)) { & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $wrapper | Out-Null }
}
function Test-ClaudePointsAtLauncher {
    $files = @(Join-Path $env:APPDATA 'Claude\claude_desktop_config.json')
    foreach ($d in @(Get-ChildItem -LiteralPath (Join-Path $env:LOCALAPPDATA 'Packages') -Directory -Filter 'Claude_*' -ErrorAction SilentlyContinue)) { $files += Join-Path $d.FullName 'LocalCache\Roaming\Claude\claude_desktop_config.json' }
    foreach ($d in @(Get-ChildItem -LiteralPath (Join-Path $env:LOCALAPPDATA 'Claude-Data') -Directory -Filter 'claude_*' -ErrorAction SilentlyContinue)) { $files += Join-Path $d.FullName 'claude_desktop_config.json' }
    foreach ($f in $files) { if ((Test-Path -LiteralPath $f) -and ((Get-Content -LiteralPath $f -Raw) -like '*claudally-mcp.exe*')) { return $true } }
    return $false
}

# A click inside a console window freezes the script until a key is pressed. Turn that off.
try {
    Add-Type -Namespace ClaudallyShots -Name ConsoleMode -MemberDefinition @'
[DllImport("kernel32.dll")] public static extern IntPtr GetStdHandle(int n);
[DllImport("kernel32.dll")] public static extern bool GetConsoleMode(IntPtr h, out uint mode);
[DllImport("kernel32.dll")] public static extern bool SetConsoleMode(IntPtr h, uint mode);
'@
    $hIn = [ClaudallyShots.ConsoleMode]::GetStdHandle(-10)
    $mode = 0
    if ([ClaudallyShots.ConsoleMode]::GetConsoleMode($hIn, [ref]$mode)) { [void][ClaudallyShots.ConsoleMode]::SetConsoleMode($hIn, (($mode -band (-bnot 0x40)) -bor 0x80)) }
} catch { }

New-Item -ItemType Directory -Path $OutDir -Force | Out-Null
$connectScript = Join-Path $Root 'scripts\installer\connect-client.ps1'
$classicConnect = Join-Path $ClassicRoot 'scripts\installer\connect-client.ps1'
$classicTray = Join-Path $ClassicRoot 'scripts\tray\tally-mcp-tray.ps1'

if ($Remove) {
    Say 'Claudally Store build: remove' 'Cyan'
    $pkg = Get-TestPackage
    if ($pkg) {
        Step '1. Take the Store build out of Claude Desktop'
        Invoke-InPackage -Name 'disconnect' -PackageFamilyName $pkg.PackageFamilyName -ScriptText "& '$connectScript' -InstallDir '$Root' -Target claude-desktop -Remove -Json | Out-Null"
    }
    if (Test-Path -LiteralPath $classicConnect) {
        & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $classicConnect -InstallDir $ClassicRoot -Target claude-desktop -Json | Out-Null
        Say '  Claude Desktop''s entry returned to the installer version'
    }
    $still = Test-ClaudePointsAtLauncher
    Say "  Claude Desktop still names the Store build: $still" $(if ($still) { 'Red' } else { 'Gray' })
    Step '2. Remove the package'
    Stop-Trays
    Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -like "*$Root*" } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    Get-TestPackage | Remove-AppxPackage -ErrorAction SilentlyContinue
    $gone = -not (Get-TestPackage)
    Say "  package removed: $gone" $(if ($gone) { 'Gray' } else { 'Red' })
    if ((Test-Path -LiteralPath $EnvMarker) -and (Test-Path -LiteralPath $StateEnv)) { Remove-Item -LiteralPath $StateEnv -Force -ErrorAction SilentlyContinue }
    if (Test-Path -LiteralPath $EnvMarker) { Remove-Item -LiteralPath $EnvMarker -Force -ErrorAction SilentlyContinue }
    if (Test-Path -LiteralPath $classicTray) {
        Start-Process -FilePath 'powershell.exe' -WindowStyle Hidden -ArgumentList "-ExecutionPolicy Bypass -NoProfile -WindowStyle Hidden -File `"$classicTray`" -InstallDir `"$ClassicRoot`""
        Say '  installer version''s tray started again'
    }
    Write-Host ''
    Say 'Done. Quit and reopen Claude Desktop so it goes back to the installer version.' 'Green'
    if ($still -or -not $gone) { exit 1 }
    exit 0
}

Say 'Claudally Store build: install for screenshots' 'Cyan'
if (-not (Test-Path -LiteralPath (Join-Path $Root 'AppxManifest.xml'))) { throw "AppxManifest.xml is missing from $Root. Extract the whole bundle." }
$dev = 0
try { $dev = (Get-ItemProperty -Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\AppModelUnlock' -Name 'AllowDevelopmentWithoutDevLicense' -ErrorAction Stop).AllowDevelopmentWithoutDevLicense } catch { $dev = 0 }
if ($dev -ne 1) {
    Say 'Developer Mode is OFF, and this needs it.' 'Red'
    Say 'Turn it on: Settings > Update & Security > For developers > Developer Mode > On. Then run this again.'
    exit 2
}

Step '1. Stop the installer version''s tray and register the Store build'
Stop-Trays
Start-Sleep -Seconds 2
Get-TestPackage | Remove-AppxPackage -ErrorAction SilentlyContinue
$envExisted = Test-Path -LiteralPath $StateEnv
Add-AppxPackage -Register (Join-Path $Root 'AppxManifest.xml')
$pkg = Get-TestPackage
if (-not $pkg) { throw 'The package did not register.' }
$pfn = $pkg.PackageFamilyName
Say "  registered, version $($pkg.Version)"

Step '2. Start Claudally from its Start menu entry'
Start-Process "shell:AppsFolder\$pfn!Claudally"
for ($i = 0; $i -lt 30 -and -not (Test-Path -LiteralPath $StateEnv); $i++) { Start-Sleep -Seconds 1 }
if (-not $envExisted -and (Test-Path -LiteralPath $StateEnv)) { Set-Content -LiteralPath $EnvMarker -Value 'yes' -Encoding ASCII }
Start-Sleep -Seconds 6
$running = (@(Get-TrayProcesses).Count -gt 0)
Say "  settings file present: $(Test-Path -LiteralPath $StateEnv); tray running: $running"
if (Test-Path -LiteralPath $StateEnv) {
    foreach ($k in @('TALLY_EXE_PATH', 'TALLY_DATA_PATH', 'TALLY_INI_PATH')) {
        $found = [bool](Select-String -LiteralPath $StateEnv -Pattern "^\s*$k\s*=\s*\S" -Quiet)
        Say "  found by itself: $k = $found"
    }
}

Step '3. Claude Desktop'
$connected = $false
if (Ask '  Point Claude Desktop''s "Tally Prime" entry at the Store build now?') {
    Invoke-InPackage -Name 'connect' -PackageFamilyName $pfn -ScriptText "& '$connectScript' -InstallDir '$Root' -Target claude-desktop -Json | Out-Null"
    $connected = Test-ClaudePointsAtLauncher
    Say "  Claude Desktop now names the Store build: $connected" $(if ($connected) { 'Gray' } else { 'Yellow' })
}

Write-Host ''
Say 'The Store build is installed and will stay until you remove it.' 'Green'
if ($connected) { Say 'Quit Claude Desktop completely (right-click its icon near the clock > Quit) and open it again.' 'Yellow' }
Say 'For the screenshots:'
Say '  - Claudally window: Start menu > Claudally.'
Say '  - Connection check: Claude Desktop > Settings > Desktop app > Extensions > Local MCP servers.'
Say 'When you are finished, double-click remove-claudally-store-build.cmd.'
if (-not $running) { exit 1 }
