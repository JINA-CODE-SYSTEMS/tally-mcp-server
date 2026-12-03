# Claudally Store build: test on a real PC with Tally and Claude Desktop (#53).
#
# What CI cannot show: the tray on a real desktop, whether any terminal window appears, typing into
# Tally from a package, and Claude Desktop starting the packaged server.
#
# What it does on this PC, in order:
#   1. stops a running Claudally tray (from the installer version), because only one tray can run;
#   2. registers this folder as a developer-mode package (needs Developer Mode);
#   3. starts the tray from its Start menu entry and checks the first-run settings appear;
#   4. runs the server hidden, the way Claude Desktop does, and calls: status, list of open companies,
#      screenshot, TWO KEYS (Down then Up), screenshot. Have Tally on "Gateway of Tally";
#   5. ASKS before touching Claude Desktop: if you agree, points Claude's "Tally Prime" entry at this
#      test build, then waits for you to restart Claude and try it;
#   6. puts everything back: Claude's entry returns to the installer version (or is removed if there
#      is none), the test package is removed, and the installer version's tray is started again.
# The report holds outcomes only: no company names, figures or screenshots.
#
# -Unattended is for CI: no questions, no Claude Desktop step.
# Windows PowerShell 5.1. Keep this file ASCII.
param(
    [string]$Root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path,
    [switch]$Unattended
)

$ErrorActionPreference = 'Stop'
$PackageName  = 'JinaCode.Claudally.Dev'
$AliasPath    = Join-Path $env:LOCALAPPDATA 'Microsoft\WindowsApps\claudally-mcp.exe'
$NodeExe      = Join-Path $Root 'node-portable\node.exe'
$OutDir       = Join-Path $env:USERPROFILE 'ClaudallyStoreTest-out'
$StateReal    = Join-Path $env:LOCALAPPDATA 'Claudally'
$ClassicRoot  = Join-Path ${env:ProgramFiles} 'TallyMCP'
$Utf8NoBom    = New-Object System.Text.UTF8Encoding($false)
$report       = [ordered]@{ windowsBuild = "$([System.Environment]::OSVersion.Version)"; unattended = [bool]$Unattended }

function Write-Text([string]$Path, [string]$Text) { [System.IO.File]::WriteAllText($Path, $Text, $Utf8NoBom) }
function Say([string]$Text, [string]$Color = 'Gray') { Write-Host $Text -ForegroundColor $Color }
function Step([string]$Text) { Write-Host ''; Write-Host "== $Text" -ForegroundColor Cyan }
function Ask([string]$Question) {
    if ($Unattended) { return $false }
    # An empty answer is asked again: a key pressed to un-freeze the window must not count as "no".
    while ($true) {
        $a = Read-Host "$Question (type y or n, then Enter)"
        if ($a -match '^\s*y') { return $true }
        if ($a -match '^\s*n') { return $false }
    }
}
# True while some Claudally tray holds the one-tray-per-user lock, whichever version it is and even
# when its process cannot be seen from here (for example one started with higher rights).
function Test-TrayLockHeld {
    $m = $null
    try {
        if (-not [System.Threading.Mutex]::TryOpenExisting('TallyMCP.Tray.Singleton.v1', [ref]$m)) { return $false }
        $got = $false
        try { $got = $m.WaitOne(0) } catch [System.Threading.AbandonedMutexException] { $got = $true }
        if ($got) { $m.ReleaseMutex(); return $false }
        return $true
    } catch { return $true } finally { if ($m) { $m.Dispose() } }
}
function Remove-TestPackage { Get-AppxPackage -Name $PackageName -ErrorAction SilentlyContinue | Remove-AppxPackage -ErrorAction SilentlyContinue }
# Callers wrap this in @(): a single CIM object has no usable .Count in Windows PowerShell 5.1.
function Get-TrayProcesses {
    @(Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -like '*tally-mcp-tray.ps1*' })
}

# Top-level console windows: classic console host, or Windows Terminal. Used to catch a terminal
# that flashes up, by polling while something starts.
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class ClaudallyTestWindows {
    private delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
    [DllImport("user32.dll")] private static extern bool EnumWindows(EnumProc cb, IntPtr lParam);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetClassName(IntPtr hWnd, StringBuilder name, int max);
    public static long[] ConsoleWindows() {
        List<long> found = new List<long>();
        EnumWindows(delegate (IntPtr h, IntPtr l) {
            if (!IsWindowVisible(h)) return true;
            StringBuilder sb = new StringBuilder(128);
            GetClassName(h, sb, 128);
            string c = sb.ToString();
            if (c == "ConsoleWindowClass" || c == "CASCADIA_HOSTING_WINDOW_CLASS") found.Add(h.ToInt64());
            return true;
        }, IntPtr.Zero);
        return found.ToArray();
    }
}
'@

# Runs $Action, polling for console windows that were not there before until $Until returns true
# (or the timeout). Returns how many distinct new ones were seen.
function Watch-ConsoleWindows([scriptblock]$Action, [scriptblock]$Until, [int]$TimeoutSec) {
    $baseline = @{}
    foreach ($h in [ClaudallyTestWindows]::ConsoleWindows()) { $baseline[$h] = $true }
    $seen = @{}
    & $Action
    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    while ((Get-Date) -lt $deadline) {
        foreach ($h in [ClaudallyTestWindows]::ConsoleWindows()) { if (-not $baseline.ContainsKey($h)) { $seen[$h] = $true } }
        if (& $Until) { break }
        Start-Sleep -Milliseconds 50
    }
    return $seen.Count
}

function Invoke-InPackage([string]$ScriptText, [string]$Name, [string]$PackageFamilyName) {
    # Runs a PowerShell snippet inside the package, as the tray would, and waits for its done-file.
    $wrapper = Join-Path $OutDir "$Name.ps1"
    $done = Join-Path $OutDir "$Name.done"
    if (Test-Path -LiteralPath $done) { Remove-Item -LiteralPath $done -Force }
    Write-Text $wrapper ("`$env:CLAUDALLY_PACKAGED = '1'`r`n" + $ScriptText + "`r`nSet-Content -LiteralPath '$done' -Value 'done'`r`n")
    $context = 'package'
    try {
        Invoke-CommandInDesktopPackage -PackageFamilyName $PackageFamilyName -AppId 'Claudally' -Command 'powershell.exe' -Args "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$wrapper`""
        for ($i = 0; $i -lt 90 -and -not (Test-Path -LiteralPath $done); $i++) { Start-Sleep -Seconds 1 }
    } catch { $context = "outside the package ($($_.Exception.Message))" }
    if (-not (Test-Path -LiteralPath $done)) {
        if ($context -eq 'package') { $context = 'outside the package (no result from inside)' }
        & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $wrapper | Out-Null
    }
    return $context
}

function Read-ConnectResult([string]$File) {
    if (-not (Test-Path -LiteralPath $File)) { return @() }
    try {
        $r = Get-Content -LiteralPath $File -Raw | ConvertFrom-Json
        return @($r.results | ForEach-Object {
            [pscustomobject]@{ target = $_.target; file = $(if ($_.file) { $_.file.Replace($env:USERPROFILE, '~') }); state = $_.state; wrote = $_.wrote; needsFirstRun = $_.needsFirstRun; skipped = $_.skipped; error = $_.error }
        })
    } catch { return @([pscustomobject]@{ error = "unreadable result: $_" }) }
}

function Get-ClaudeConfigs {
    $files = @(Join-Path $env:APPDATA 'Claude\claude_desktop_config.json')
    foreach ($d in @(Get-ChildItem -LiteralPath (Join-Path $env:LOCALAPPDATA 'Packages') -Directory -Filter 'Claude_*' -ErrorAction SilentlyContinue)) { $files += Join-Path $d.FullName 'LocalCache\Roaming\Claude\claude_desktop_config.json' }
    foreach ($d in @(Get-ChildItem -LiteralPath (Join-Path $env:LOCALAPPDATA 'Claude-Data') -Directory -Filter 'claude_*' -ErrorAction SilentlyContinue)) { $files += Join-Path $d.FullName 'claude_desktop_config.json' }
    return @($files | Where-Object { Test-Path -LiteralPath $_ })
}
function Test-ClaudePointsAtLauncher {
    foreach ($f in Get-ClaudeConfigs) { if ((Get-Content -LiteralPath $f -Raw) -like '*claudally-mcp.exe*') { return $true } }
    return $false
}

# --- preflight -----------------------------------------------------------------------------------

# A click inside a console window starts a text selection and freezes the script until a key is
# pressed. Turn that off for this window (QuickEdit), so a stray click cannot stall the test.
try {
    Add-Type -Namespace ClaudallyTest -Name ConsoleMode -MemberDefinition @'
[DllImport("kernel32.dll")] public static extern IntPtr GetStdHandle(int n);
[DllImport("kernel32.dll")] public static extern bool GetConsoleMode(IntPtr h, out uint mode);
[DllImport("kernel32.dll")] public static extern bool SetConsoleMode(IntPtr h, uint mode);
'@
    $hIn = [ClaudallyTest.ConsoleMode]::GetStdHandle(-10)
    $mode = 0
    if ([ClaudallyTest.ConsoleMode]::GetConsoleMode($hIn, [ref]$mode)) {
        [void][ClaudallyTest.ConsoleMode]::SetConsoleMode($hIn, (($mode -band (-bnot 0x40)) -bor 0x80))
    }
} catch { }

Say 'Claudally Store build: real-PC test' 'Cyan'
if (-not (Test-Path -LiteralPath (Join-Path $Root 'AppxManifest.xml'))) { throw "AppxManifest.xml is missing from $Root. Extract the whole bundle." }
$dev = 0
try { $dev = (Get-ItemProperty -Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\AppModelUnlock' -Name 'AllowDevelopmentWithoutDevLicense' -ErrorAction Stop).AllowDevelopmentWithoutDevLicense } catch { $dev = 0 }
if ($dev -ne 1) {
    Say 'Developer Mode is OFF, and this test needs it.' 'Red'
    Say 'Turn it on: Settings > Update & Security > For developers > Developer Mode > On. Then run this again.'
    exit 2
}
$tallyUp = $false
try { $tcp = New-Object System.Net.Sockets.TcpClient; $tcp.Connect('127.0.0.1', 9000); $tallyUp = $tcp.Connected; $tcp.Close() } catch { $tallyUp = $false }
$report.tallyPortOpen = $tallyUp
if (-not $tallyUp) { Say 'WARNING: nothing answers on port 9000. Open Tally with a company loaded, or the Tally checks will fail.' 'Yellow' }
elseif (-not $Unattended) { Say 'Tally is answering. Please leave it on the "Gateway of Tally" screen: the test presses Down, then Up.' 'Yellow' }

New-Item -ItemType Directory -Path $OutDir -Force | Out-Null
$classicInstalled = Test-Path -LiteralPath (Join-Path $ClassicRoot 'dist\index.mjs')
$report.classicInstallPresent = $classicInstalled
$stateEnv = Join-Path $StateReal '.env'
$stateEnvExistedBefore = Test-Path -LiteralPath $stateEnv
$pfn = $null
$connected = $false

try {
    Step '1. Stop a running Claudally tray'
    $oldTrays = @(Get-TrayProcesses)
    $lockBefore = Test-TrayLockHeld
    foreach ($t in $oldTrays) { Stop-Process -Id $t.ProcessId -Force -ErrorAction SilentlyContinue }
    if ($lockBefore -and $oldTrays.Count -eq 0) {
        # A tray is running that this window cannot see. Ask Task Scheduler to end it.
        & schtasks.exe /End /TN TallyMCPTray 2>&1 | Out-Null
    }
    Start-Sleep -Seconds 2
    $lockAfter = Test-TrayLockHeld
    $report.trayStoppedFirst = ($oldTrays.Count -gt 0) -or ($lockBefore -and -not $lockAfter)
    $report.trayBefore = [ordered]@{ seen = $oldTrays.Count; lockHeld = $lockBefore; lockHeldAfterStopping = $lockAfter }
    Say "  tray processes seen: $($oldTrays.Count); a tray was running: $lockBefore; still running after stopping: $lockAfter"
    if ($lockAfter) {
        Say '  An older Claudally tray is still running and could not be stopped from here.' 'Yellow'
        Say '  Right-click the Claudally icon near the clock and choose "Quit (hide tray)".' 'Yellow'
        if (-not $Unattended) {
            [void](Read-Host '  Press Enter once you have done that')
            $lockAfter = Test-TrayLockHeld
            $report.trayBefore.lockHeldAfterManualQuit = $lockAfter
            if (-not $lockAfter) { $report.trayStoppedFirst = $true }
        }
    }

    Step '2. Register the test package'
    Remove-TestPackage
    Add-AppxPackage -Register (Join-Path $Root 'AppxManifest.xml')
    $pkg = Get-AppxPackage -Name $PackageName
    $pfn = $pkg.PackageFamilyName
    $report.registered = $true
    $report.aliasExists = Test-Path -LiteralPath $AliasPath
    Say "  registered; command alias present: $($report.aliasExists)"
    $stateRedirected = Join-Path $env:LOCALAPPDATA "Packages\$pfn\LocalCache\Local\Claudally"

    Step '3. Start the tray from its Start menu entry'
    $trayWindows = Watch-ConsoleWindows -TimeoutSec 20 -Action { Start-Process "shell:AppsFolder\$pfn!Claudally" } -Until {
        (Test-Path -LiteralPath $stateEnv) -or (Test-Path -LiteralPath (Join-Path $stateRedirected '.env'))
    }
    $trayWindows += Watch-ConsoleWindows -TimeoutSec 8 -Action { } -Until { $false }
    $envFile = $null
    foreach ($c in @((Join-Path $stateRedirected '.env'), $stateEnv)) { if (Test-Path -LiteralPath $c) { $envFile = $c } }
    $trayNow = @(Get-TrayProcesses)
    $report.tray = [ordered]@{
        firstRunSettingsWritten = [bool]$envFile
        settingsInPrivateFolder = ($envFile -and $envFile.StartsWith($stateRedirected))
        running = ($trayNow.Count -gt 0)
        lockHeld = (Test-TrayLockHeld)
        consoleWindowsSeen = $trayWindows
    }
    Say "  settings written: $([bool]$envFile); tray running: $($trayNow.Count -gt 0); terminal windows seen: $trayWindows"
    if (-not $Unattended) { $report.tray.dashboardLooksRight = (Ask '  A Claudally dashboard window should have opened. Did it, and does it look right?') }

    # First run does not yet find where Tally keeps its data (a known gap). Borrow it from the
    # installer version if there is one, so the screen checks below test packaging and not that gap.
    $report.borrowedTallyPaths = $false
    $classicEnv = Join-Path $ClassicRoot '.env'
    if ($envFile -and (Test-Path -LiteralPath $classicEnv)) {
        $extra = @(Get-Content -LiteralPath $classicEnv | Where-Object { $_ -match '^\s*(TALLY_DATA_PATH|TALLY_EXE_PATH)\s*=\s*\S' })
        if ($extra.Count -gt 0) { Add-Content -LiteralPath $envFile -Value $extra -Encoding ASCII; $report.borrowedTallyPaths = $true }
    }

    Step '4. Run the server hidden, as Claude Desktop does'
    $callsFile = Join-Path $OutDir 'calls.json'
    Write-Text $callsFile '[{"name":"status"},{"name":"list-loaded-companies"},{"name":"gui-screenshot"},{"name":"gui-send-keys","args":{"keys":[{"action":"key","value":"down"},{"action":"wait","value":"400"},{"action":"key","value":"up"}]}},{"name":"gui-screenshot"}]'
    $callOut = Join-Path $OutDir 'calls-out.json'
    if (Test-Path -LiteralPath $callOut) { Remove-Item -LiteralPath $callOut -Force }
    if (-not $Unattended) { Say '  Please do NOT touch the keyboard or mouse until this step finishes (about a minute)...' 'Yellow'; Start-Sleep -Seconds 8 }
    $script:serverProc = $null
    $serverWindows = Watch-ConsoleWindows -TimeoutSec 420 -Action {
        $script:serverProc = Start-Process -FilePath $NodeExe -ArgumentList @("`"$(Join-Path $Root '_test\mcp-call.mjs')`"", "`"$AliasPath`"", "`"$callsFile`"", '--hidden') -NoNewWindow -PassThru -RedirectStandardOutput $callOut -RedirectStandardError (Join-Path $OutDir 'calls-err.txt')
    } -Until { $script:serverProc -and $script:serverProc.HasExited }
    $server = $null
    try { $server = (Get-Content -LiteralPath $callOut | Where-Object { $_.Trim().StartsWith('{') } | Select-Object -Last 1) | ConvertFrom-Json } catch { }
    $report.serverHidden = [ordered]@{ result = $server; consoleWindowsSeen = $serverWindows }
    if ($server) {
        Say "  handshake ok: $($server.ok), tools: $($server.tools), terminal windows seen: $serverWindows"
        foreach ($c in $server.calls) {
            $detail = if ($c.error) { "ERROR $($c.error)" } elseif ($c.code) { "refused: $($c.code) $($c.message)" } elseif ($c.imageChars) { 'ok (image)' } else { 'ok' }
            Say ("    {0,-22} {1}" -f $c.name, $detail)
        }
    } else { Say '  no result from the server run' 'Red' }

    Step '5. Claude Desktop'
    $report.claude = [ordered]@{ attempted = $false }
    $doClaude = $Unattended
    if (-not $Unattended) {
        Say '  The next step points Claude Desktop''s "Tally Prime" entry at this TEST build.'
        Say '  It is put back at the end of this script. Claude''s config is backed up before any change.'
        $doClaude = Ask '  Connect Claude Desktop to the test build now?'
    }
    if ($doClaude) {
        $report.claude.attempted = $true
        $connectOut = Join-Path $OutDir 'connect.json'
        if (Test-Path -LiteralPath $connectOut) { Remove-Item -LiteralPath $connectOut -Force }
        $ctx = Invoke-InPackage -Name 'connect' -PackageFamilyName $pfn -ScriptText "& '$(Join-Path $Root 'scripts\installer\connect-client.ps1')' -InstallDir '$Root' -Target claude-desktop -Json | Out-File -LiteralPath '$connectOut' -Encoding utf8"
        $report.claude.ranIn = $ctx
        $report.claude.results = @(Read-ConnectResult $connectOut)
        $report.claude.configPointsAtLauncher = (Test-ClaudePointsAtLauncher)
        $connected = [bool]$report.claude.configPointsAtLauncher
        Say "  connect ran in: $ctx; Claude's config now names the launcher: $($report.claude.configPointsAtLauncher)"
        foreach ($r in $report.claude.results) { Say ("    {0}: wrote={1} state={2} {3}{4}" -f $r.file, $r.wrote, $r.state, $r.skipped, $r.error) }

        if ($connected -and -not $Unattended) {
            Say ''
            Say '  NOW: quit Claude Desktop completely (right-click its tray icon > Quit), open it again,' 'Yellow'
            Say '  start a new chat and type:  Use the Tally Prime status tool and show me the result.' 'Yellow'
            Say '  Watch for any terminal window appearing.' 'Yellow'
            [void](Read-Host '  Press Enter here once Claude has answered (or failed)')
            $packagedNode = @(Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -like "*$Root*" })
            $report.claude.packagedServerRunning = ($packagedNode.Count -gt 0)
            Say "  the test build's server is running under Claude: $($packagedNode.Count -gt 0)"
            $report.claude.claudeAnswered = (Ask '  Did Claude show the Tally status?')
            $report.claude.terminalAppeared = (Ask '  Did any terminal window appear while Claude started or answered?')
        }
    }
} catch {
    $report.failed = "$($_.Exception.Message)"
    Say "FAILED: $($_.Exception.Message)" 'Red'
} finally {
    Step '6. Put everything back'
    $restore = [ordered]@{}
    try {
        if ($connected) {
            $classicConnect = Join-Path $ClassicRoot 'scripts\installer\connect-client.ps1'
            # Take the test build's entry out first. An installer version from before the Store build
            # does not recognise an entry that names the launcher, and refuses to replace it.
            if ($pfn) { [void](Invoke-InPackage -Name 'disconnect' -PackageFamilyName $pfn -ScriptText "& '$(Join-Path $Root 'scripts\installer\connect-client.ps1')' -InstallDir '$Root' -Target claude-desktop -Remove -Json | Out-Null") }
            if (Test-Path -LiteralPath $classicConnect) {
                & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $classicConnect -InstallDir $ClassicRoot -Target claude-desktop -Json | Out-Null
                $restore.claudeEntry = 'returned to the installer version'
            } else {
                $restore.claudeEntry = 'removed (no installer version to return it to)'
            }
            $restore.claudeStillPointsAtLauncher = (Test-ClaudePointsAtLauncher)
        }
    } catch { $restore.claudeEntryError = "$($_.Exception.Message)" }
    foreach ($t in Get-TrayProcesses) { Stop-Process -Id $t.ProcessId -Force -ErrorAction SilentlyContinue }
    Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -like "*$Root*" } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    Remove-TestPackage
    $restore.packageRemoved = -not (Get-AppxPackage -Name $PackageName -ErrorAction SilentlyContinue)
    if (-not $stateEnvExistedBefore -and (Test-Path -LiteralPath $stateEnv)) { Remove-Item -LiteralPath $stateEnv -Force -ErrorAction SilentlyContinue }
    if ($report.trayStoppedFirst -and $classicInstalled) {
        try {
            Start-Process -FilePath 'powershell.exe' -WindowStyle Hidden -ArgumentList "-ExecutionPolicy Bypass -NoProfile -WindowStyle Hidden -File `"$(Join-Path $ClassicRoot 'scripts\tray\tally-mcp-tray.ps1')`" -InstallDir `"$ClassicRoot`""
            $restore.classicTrayRestarted = $true
        } catch { $restore.classicTrayRestarted = $false }
    }
    $report.restore = $restore
    Say "  $(($restore.GetEnumerator() | ForEach-Object { "$($_.Key)=$($_.Value)" }) -join '; ')"
}

$json = $report | ConvertTo-Json -Depth 8
$desktop = [Environment]::GetFolderPath('Desktop')
if (-not $desktop -or -not (Test-Path -LiteralPath $desktop)) { $desktop = $OutDir }
$reportFile = Join-Path $desktop 'claudally-store-test-report.json'
Write-Text $reportFile $json
try { Set-Clipboard -Value $json } catch { }
Write-Host ''
Say 'Done.' 'Green'
Say "Report saved to: $reportFile"
Say 'It is also on the clipboard: paste it back into the chat.'
if ($connected -and -not $Unattended) { Say 'Restart Claude Desktop once more so it goes back to the installer version.' 'Yellow' }
