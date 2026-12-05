<#
.SYNOPSIS
    Tally MCP Server - status tray icon (issue #20).

.DESCRIPTION
    Polls service / agent task / agent process / Tally / public URL health every
    few seconds and surfaces a coloured tray icon plus a right-click action menu.
    Intended for non-developer operators on client deployments where the four
    Get-Service / Get-ScheduledTask / Get-CimInstance / Get-Process commands the
    issue calls out are not realistic.

    Lives in scripts/tray/ so it ships alongside the GUI agent without polluting
    the existing scripts/ root. Registered as a per-user at-logon scheduled task
    (TallyMCPTray) by firstrun-config.ps1, alongside the GUI agent task.

    No new runtime dependencies: WinForms NotifyIcon + System.Drawing for the
    icon, both already on every Win10+ box. Icons are drawn at startup as PNG
    bitmaps to avoid shipping resource files.

.PARAMETER InstallDir
    The TallyMCP install root. Defaults to the parent of this script's parent.
    Used to find the service .env (for MCP_DOMAIN) and logs folder.

.PARAMETER ServiceName
    Windows service name. Default 'TallyMCP'.

.PARAMETER AgentTaskName
    GUI agent scheduled task name. Default 'TallyMCPAgent'.

.PARAMETER PollIntervalSec
    Seconds between health polls. Default 5. Bump if the polls show up in
    Process Explorer too noisily; lower if you want faster feedback.

.PARAMETER ProbeTimeoutSec
    HTTP probe timeout for the public URL check. Default 3. Long enough for
    a healthy Caddy round-trip, short enough that one bad probe doesn't make
    the whole tray feel unresponsive.

.NOTES
    Quitting from the tray menu only hides the icon - it does NOT stop the
    service or kill the agent. The intent is "I want my taskbar back", not
    "I want to take TallyMCP down".
#>
[CmdletBinding()]
param(
    [string]$InstallDir = $null,
    [string]$ServiceName = 'TallyMCP',
    [string]$AgentTaskName = 'TallyMCPAgent',
    [int]$PollIntervalSec = 5,
    [int]$ProbeTimeoutSec = 3,
    # Passed by the "Open Tally MCP Dashboard" Start Menu / desktop shortcut. If this process becomes
    # the singleton tray it opens the dashboard immediately; if a tray is already running it just
    # signals that instance to show its dashboard and exits (see the single-instance guard below).
    [switch]$ShowDashboard
)

# Resolve InstallDir relative to this file when not provided. The tray script lives at
# <InstallDir>\scripts\tray\tally-mcp-tray.ps1, so we climb three Split-Path -Parents:
# file -> tray\ -> scripts\ -> <InstallDir>. Two splits land us inside scripts\, which
# made every Join-Path against InstallDir double up "scripts\" in dev mode.
if (-not $InstallDir -or -not $InstallDir.Trim()) {
    $InstallDir = Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $PSCommandPath))
}

# ---------------------------------------------------------------------------
# Microsoft Store (MSIX) install (#53). The package folder is read-only and its path changes with
# every update, so two things differ from the classic installer, and both are decided here once:
#   $StateDir            where .env and logs live. The install folder for the classic installer;
#                        the per-user folder the package's launcher names for a Store install.
#   $Script:OwnEntryNeedle  the text that marks an AI app's config entry as ours. The install path
#                        for the classic installer; the claudally-mcp.exe alias for a Store install,
#                        whose entry names that launcher and no path inside the package.
# A Store install also has no service, no scheduled tasks, no installer to re-run and no update
# check of its own (the Store updates it), so the menu items for those are hidden further down.
# ---------------------------------------------------------------------------
$Script:Packaged = ($env:CLAUDALLY_PACKAGED -eq '1')
$StateDir = $InstallDir
if ($env:CLAUDALLY_STATE_DIR -and [System.IO.Path]::IsPathRooted($env:CLAUDALLY_STATE_DIR)) {
    $StateDir = $env:CLAUDALLY_STATE_DIR.TrimEnd('\')
}
$Script:OwnEntryNeedle = $InstallDir
if ($Script:Packaged) {
    $Script:OwnEntryNeedle = Join-Path $env:LOCALAPPDATA 'Microsoft\WindowsApps\claudally-mcp.exe'
    # First run. There is no installer wizard to write the settings file, so write the local-mode
    # defaults the wizard would have. Never overwrites: after the first run this file is the user's.
    try {
        $firstRunEnv = Join-Path $StateDir '.env'
        if (-not (Test-Path -LiteralPath $firstRunEnv)) {
            New-Item -ItemType Directory -Force -Path $StateDir | Out-Null
            $firstRunLines = @(
                '# Written on first run of the Microsoft Store build of Claudally. Edit from the tray menu.',
                'DEPLOYMENT_MODE=local',
                'TALLY_HOST=127.0.0.1',
                'TALLY_PORT=9000',
                'ENABLE_GUI_CONTROL=true',
                'READONLY_MODE=false',
                'UPDATE_CHECK=false'
            )
            [System.IO.File]::WriteAllText($firstRunEnv, (($firstRunLines -join "`r`n") + "`r`n"), (New-Object System.Text.UTF8Encoding($false)))
        }
    } catch { }
    # Where Tally lives. The installer's wizard asks; here it is worked out, on every start until it
    # is found (Tally may be installed or opened after Claudally). Only ADDS keys that are missing:
    # a value already in the file, typed by the person or found earlier, is never changed.
    try {
        $envText = [System.IO.File]::ReadAllText($firstRunEnv)
        $has = { param($k) $envText -match "(?m)^\s*$k\s*=\s*\S" }
        if (-not ((& $has 'TALLY_EXE_PATH') -and (& $has 'TALLY_DATA_PATH') -and (& $has 'TALLY_INI_PATH'))) {
            $tallyExe = $null
            # A running Tally is the best evidence of which copy this person uses.
            try { $tallyExe = @(Get-Process -Name 'tally' -ErrorAction SilentlyContinue | ForEach-Object { $_.Path } | Where-Object { $_ })[0] } catch { }
            if (-not $tallyExe) {
                foreach ($c in @((Join-Path $env:ProgramFiles 'TallyPrimeEditLog\tally.exe'), (Join-Path $env:ProgramFiles 'TallyPrime\tally.exe'))) {
                    if (Test-Path -LiteralPath $c) { $tallyExe = $c; break }
                }
            }
            $tallyIni = $null; $tallyData = $null
            if ($tallyExe) {
                $c = Join-Path (Split-Path -Parent $tallyExe) 'tally.ini'
                if (Test-Path -LiteralPath $c) {
                    $tallyIni = $c
                    # tally.ini names the data folder Tally itself uses: "Data = C:\...".
                    foreach ($line in [System.IO.File]::ReadAllLines($c)) {
                        if ($line -match '^\s*Data\s*=\s*(.+?)\s*$') {
                            $d = $Matches[1].Trim('"')
                            if ([System.IO.Path]::IsPathRooted($d) -and (Test-Path -LiteralPath $d)) { $tallyData = $d.TrimEnd('\') }
                            break
                        }
                    }
                }
            }
            if (-not $tallyData) {
                foreach ($c in @((Join-Path $env:PUBLIC 'TallyPrimeEditLog\data'), (Join-Path $env:PUBLIC 'TallyPrime\data'))) {
                    if (Test-Path -LiteralPath $c) { $tallyData = $c; break }
                }
            }
            $found = @()
            # Values are double-quoted, backslashes as they are: the form the installer writes.
            foreach ($pair in @(@('TALLY_EXE_PATH', $tallyExe), @('TALLY_DATA_PATH', $tallyData), @('TALLY_INI_PATH', $tallyIni))) {
                if ($pair[1] -and -not (& $has $pair[0]) -and $pair[1].IndexOfAny([char[]]@(34, 13, 10)) -lt 0) { $found += ('{0}="{1}"' -f $pair[0], $pair[1]) }
            }
            if ($found.Count -gt 0) {
                $sep = if ($envText.EndsWith("`n") -or $envText -eq '') { '' } else { "`r`n" }
                [System.IO.File]::AppendAllText($firstRunEnv, ($sep + ($found -join "`r`n") + "`r`n"), (New-Object System.Text.UTF8Encoding($false)))
            }
        }
    } catch { }
}

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

# ---------------------------------------------------------------------------
# Single-instance guard. Exactly one tray should run per interactive session (the TallyMCPTray
# at-logon task). The "Open Tally MCP Dashboard" Start Menu / desktop shortcut launches this script
# too; rather than stack a second tray icon, a second launch signals the running instance to pop its
# dashboard, then exits. The names have NO "Global\" prefix, so they are scoped to this desktop
# session - i.e. exactly one tray per logged-in user, which is what we want.
$script:SingletonMutex      = New-Object System.Threading.Mutex($false, 'TallyMCP.Tray.Singleton.v1')
$script:ShowDashboardSignal = New-Object System.Threading.EventWaitHandle($false, [System.Threading.EventResetMode]::AutoReset, 'TallyMCP.Tray.ShowDashboard.v1')
$ownsSingleton = $false
try   { $ownsSingleton = $script:SingletonMutex.WaitOne(0) }
catch [System.Threading.AbandonedMutexException] { $ownsSingleton = $true }  # a prior tray died without releasing; we own it now
if (-not $ownsSingleton) {
    # Another tray already owns this session. Ask it to show the dashboard, then exit so the shortcut
    # click behaves like "bring the app to the front" instead of launching a duplicate tray icon.
    [void]$script:ShowDashboardSignal.Set()
    return
}

# Dot-source the Manage Companies dialog (defines Show-ManageCompaniesDialog). Lives next
# to this script so it ships in the same scripts/tray/ install payload.
$ManageDialogPath = Join-Path (Split-Path -Parent $PSCommandPath) 'manage-companies-dialog.ps1'
if (Test-Path -LiteralPath $ManageDialogPath) { . $ManageDialogPath }

# The rest of the tray lives in helper files next to this one (all shipped by tally-mcp.iss), split
# out so this file stays readable. Each only defines functions (plus a little script-scoped state):
#   tray-coordination.ps1 - AI-activity frame (#22) and restart countdown (#25), coordination files
#   tray-tally.ps1        - start Tally / XML server / copies / Tally on another computer (#33 #34 #37)
#   tally-ini-xml.ps1     - the tally.ini edit behind "Switch on Tally's XML server" (#33)
#   tray-ai-apps.ps1      - per-app connection status and late-install offers (#38 #39)
# A missing or broken helper costs only its own feature: every call site is wrapped.
$script:TrayDir = Split-Path -Parent $PSCommandPath
foreach ($trayHelper in @('tray-coordination.ps1', 'tray-tally.ps1', 'tally-ini-xml.ps1', 'tray-ai-apps.ps1')) {
    $trayHelperPath = Join-Path $script:TrayDir $trayHelper
    if (Test-Path -LiteralPath $trayHelperPath) {
        try { . $trayHelperPath } catch { }
    }
}

# ---------------------------------------------------------------------------
# State container shared between the polling timer and the menu handlers.
# Single Hashtable rather than a class so the script stays easy to copy-paste-debug.
# ---------------------------------------------------------------------------
$State = [hashtable]::Synchronized(@{
    Service          = $null   # ServiceController | $null
    AgentTask        = $null   # ScheduledTask object | $null
    AgentProcess     = $null   # Process | $null
    TallyProcess     = $null   # Process | $null
    TallyCount       = 0       # how many tally.exe are running (>1 is the multi-version ambiguity)
    TallyXmlOk       = $null   # $true / $false / $null (not probed because Tally is closed)
    PublicUrl        = ''      # full probe URL or '' if no MCP_DOMAIN set
    PublicUrlOk      = $null   # $true / $false / $null (not configured)
    LoadedCompany    = ''      # best-effort name of currently loaded company, or ''
    LastLoadedAlias  = ''      # alias of most recently Test'd company (highest lastLoadedAt in registry)
    LastPoll         = $null
    LastError        = $null
    PreviousStatus   = $null   # for toast on degradation: 'green'/'yellow'/'red'/'gray'
    AgentWasRunning  = $false  # for toast on agent crash
    ServiceWasRunning = $false # for toast on service stop
    DeploymentMode   = 'remote' # local | remote, from .env. Decides which rows MEAN anything.
    LatestVersion    = ''      # newest published version, or '' if unknown/not checked
    UpdateAvailable  = $false  # LatestVersion is newer than the one installed
    ClientConfigured = $null   # $true / $false / $null (not checked yet) - local mode only
    ClaudeLoad       = $null   # 'loaded' / 'restart' / 'missing' / $null (Claude Desktop not running, or too early to say)
    PreviousClaudeLoad = $null
    TallyHost        = '127.0.0.1' # TALLY_HOST from .env
    TallyPort        = 9000    # TALLY_PORT from .env
    TallyIsRemote    = $false  # TALLY_HOST is another computer: no process checks, no frame, no launch
    TallyPortOwnerPid = 0      # with several copies open: the one listening on TallyPort, or 0
    TallyPortOwnerAt = [datetime]::MinValue
    CoordDir         = ''      # TALLY_DATA_PATH (coordination folder)
})

# ---------------------------------------------------------------------------
# .env parsing - minimal. We only need MCP_DOMAIN to decide whether to probe a
# public URL. Reusing dotenv would mean shipping node, which defeats the
# zero-dependency goal.
# ---------------------------------------------------------------------------
function Read-EnvValue {
    param([string]$EnvPath, [string]$Key)
    if (-not (Test-Path -LiteralPath $EnvPath)) { return '' }
    foreach ($line in (Get-Content -LiteralPath $EnvPath -ErrorAction SilentlyContinue)) {
        $trimmed = $line.Trim()
        if (-not $trimmed -or $trimmed.StartsWith('#')) { continue }
        $eq = $trimmed.IndexOf('=')
        if ($eq -lt 1) { continue }
        $k = $trimmed.Substring(0, $eq).Trim()
        if ($k -ne $Key) { continue }
        $v = $trimmed.Substring($eq + 1).Trim()
        # Strip surrounding double-quotes (firstrun-config.ps1 quotes values that may contain '#').
        # For quoted values, '#' inside the quotes is part of the value, not a comment.
        if ($v.Length -ge 2 -and $v.StartsWith('"') -and $v.EndsWith('"')) {
            return $v.Substring(1, $v.Length - 2) -replace '\\"', '"'
        }
        # Unquoted values: strip inline '# comment' (dotenv-style). Matters for .env files
        # copied from .env.example, where empty values like `TALLY_DATA_PATH=    # description`
        # would otherwise return the comment text as the value.
        $hash = $v.IndexOf('#')
        if ($hash -ge 0) { $v = $v.Substring(0, $hash).TrimEnd() }
        return $v
    }
    return ''
}

# Every claude_desktop_config.json Claude Desktop might read. The classic installer reads the real
# %APPDATA% one; the packaged (MSIX) build reads a private copy under its package folder and never
# the real one. client-config.mts writes both, so "connected" has to look at both.
function Get-ClaudeConfigFiles {
    $files = @(Join-Path (Join-Path $env:APPDATA 'Claude') 'claude_desktop_config.json')
    $pkgRoot = Join-Path $env:LOCALAPPDATA 'Packages'
    foreach ($pkg in @(Get-ChildItem -LiteralPath $pkgRoot -Directory -Filter 'Claude_*' -ErrorAction SilentlyContinue)) {
        $files += Join-Path $pkg.FullName 'LocalCache\Roaming\Claude\claude_desktop_config.json'
    }
    # Later packaged builds keep their data in %LOCALAPPDATA%\Claude-Data\claude_<id> instead.
    foreach ($dd in @(Get-ChildItem -LiteralPath (Join-Path $env:LOCALAPPDATA 'Claude-Data') -Directory -Filter 'claude_*' -ErrorAction SilentlyContinue)) {
        $files += Join-Path $dd.FullName 'claude_desktop_config.json'
    }
    return $files
}

# Did Claude Desktop actually START Tally, as opposed to us having written its config?
# The server records a "sighting" each time a client completes the MCP handshake
# (src/client-sighting.mts). If Claude Desktop has been running for a while and no sighting is newer
# than its start, it is reading its settings from somewhere we did not write - which is exactly how
# the packaged build failed silently - and the user is told, instead of the tray saying "connected".
#   'loaded'  - started Tally since Claude last launched
#   'restart' - our entry was written after Claude launched; it reads config only at startup
#   'missing' - running long enough, entry written before launch, and still no sighting
#   $null     - Claude Desktop is not running, or it is too early to say
function Get-ClaudeLoadState {
    param([string]$InstallRoot)
    try {
        # claude.exe is also the name of Claude Code's CLI, so match on where it lives: the packaged
        # build under WindowsApps\Claude_*, the classic one under %LOCALAPPDATA%\AnthropicClaude.
        $procs = Get-ClaudeDesktopProcesses
        if ($procs.Count -eq 0) { return $null }
        # Sort, not Measure-Object -Minimum: Windows PowerShell 5.1 only measures numbers.
        $started = ($procs | Where-Object { $_.StartTime } | Sort-Object StartTime | Select-Object -First 1).StartTime
        if (-not $started) { return $null }

        # Sightings land in our own LOCALAPPDATA, or - when Windows virtualizes the packaged app's
        # child processes - in that package's private LocalCache\Local. Look in both.
        $globs = @(
            (Join-Path $env:LOCALAPPDATA 'Claudally\clients\*.json'),
            (Join-Path $env:LOCALAPPDATA 'Packages\Claude_*\LocalCache\Local\Claudally\clients\*.json')
        )
        foreach ($g in $globs) {
            foreach ($f in @(Get-ChildItem -Path $g -File -ErrorAction SilentlyContinue)) {
                try {
                    $s = Get-Content -LiteralPath $f.FullName -Raw | ConvertFrom-Json
                    # Claude Code (the CLI) also names itself claude-*; it is not Claude Desktop.
                    if ($s.client -match 'claude' -and $s.client -notmatch 'code' -and ([datetime]$s.seenAt).ToLocalTime() -ge $started.AddSeconds(-5)) {
                        return 'loaded'
                    }
                } catch { }
            }
        }

        $needles = @($InstallRoot, $InstallRoot.Replace('\', '\\'))
        $newestOurs = $null
        foreach ($cfg in (Get-ClaudeConfigFiles)) {
            if (-not (Test-Path -LiteralPath $cfg)) { continue }
            $raw = Get-Content -LiteralPath $cfg -Raw -ErrorAction SilentlyContinue
            if (-not $raw) { continue }
            $hit = $false
            foreach ($n in $needles) { if ($raw.IndexOf($n, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) { $hit = $true } }
            if ($hit) {
                $t = (Get-Item -LiteralPath $cfg).LastWriteTime
                if (-not $newestOurs -or $t -gt $newestOurs) { $newestOurs = $t }
            }
        }
        if (-not $newestOurs) { return $null }   # not configured at all: Test-ClientConfigured says so
        if ($newestOurs -gt $started) { return 'restart' }
        # Claude starts its MCP servers at launch; three minutes is generous for a slow machine.
        if (((Get-Date) - $started).TotalMinutes -lt 3) { return $null }
        return 'missing'
    } catch {
        return $null
    }
}

# Claude Desktop processes (not Claude Code's CLI, which is also claude.exe).
function Get-ClaudeDesktopProcesses {
    return @(Get-Process -Name 'claude' -ErrorAction SilentlyContinue | Where-Object {
        $_.Path -and ($_.Path -match '\\WindowsApps\\Claude_' -or $_.Path -match '\\AnthropicClaude\\')
    })
}

# Quit and relaunch Claude Desktop, so it reads the entry we just wrote. Only ever called after the
# user said yes in a dialog that warns about unsent messages.
function Restart-ClaudeDesktop {
    $procs = Get-ClaudeDesktopProcesses
    $exe = ($procs | Select-Object -First 1).Path
    $procs | Stop-Process -Force -ErrorAction SilentlyContinue
    $deadline = (Get-Date).AddSeconds(10)
    while ((Get-ClaudeDesktopProcesses).Count -gt 0 -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 300 }
    # A packaged app cannot be started from its WindowsApps path; it starts through its AppID.
    $app = $null
    try { $app = Get-StartApps -ErrorAction Stop | Where-Object { $_.Name -eq 'Claude' } | Select-Object -First 1 } catch { }
    if ($app) { Start-Process 'explorer.exe' "shell:AppsFolder\$($app.AppID)"; return $true }
    if ($exe -and $exe -notmatch '\\WindowsApps\\') { Start-Process $exe; return $true }
    return $false
}

# The one-click answer to "Claude is not loading Tally": write the entry wherever this version knows
# Claude reads it (silently - no console window), then offer to restart Claude. Non-technical users
# should never need the Start Menu item, a config file, or a PowerShell prompt.
function Invoke-ClaudeAutoFix {
    $script = Join-Path $InstallDir 'scripts\installer\connect-client.ps1'
    if (-not (Test-Path -LiteralPath $script)) {
        [System.Windows.Forms.MessageBox]::Show("The connect step is missing from this install ($script). Reinstall Claudally to repair it.", 'Claudally', 'OK', 'Warning') | Out-Null
        return
    }
    $p = Start-Process -FilePath 'powershell.exe' -WindowStyle Hidden -Wait -PassThru `
            -ArgumentList "-ExecutionPolicy Bypass -NoProfile -File `"$script`" -InstallDir `"$InstallDir`" -Target claude-desktop"
    if ($p.ExitCode -eq 1) {
        $ans = [System.Windows.Forms.MessageBox]::Show(
            "Claudally could not update Claude's settings automatically.`r`n`r`nOpen the detailed connect window to see why?",
            'Claudally', 'YesNo', 'Warning')
        if ($ans -eq 'Yes') { $miConnectClaude.PerformClick() }
        return
    }
    if ((Get-ClaudeDesktopProcesses).Count -eq 0) {
        [System.Windows.Forms.MessageBox]::Show("Tally is set up for Claude. Open Claude and the Tally tools will be there.", 'Claudally', 'OK', 'Information') | Out-Null
        return
    }
    $ans = [System.Windows.Forms.MessageBox]::Show(
        "Tally is set up for Claude. Claude has to restart to load it.`r`n`r`nRestart Claude now? Anything you have typed but not sent in Claude may be lost.",
        'Claudally', 'YesNo', 'Question')
    if ($ans -eq 'Yes') {
        if (-not (Restart-ClaudeDesktop)) {
            [System.Windows.Forms.MessageBox]::Show("Claude was closed. Open it again from the Start Menu.", 'Claudally', 'OK', 'Information') | Out-Null
        }
    } else {
        [System.Windows.Forms.MessageBox]::Show("When you are ready: quit Claude from its icon near the clock (closing the window is not enough), then open it again.", 'Claudally', 'OK', 'Information') | Out-Null
    }
}

# In local mode there is no service to interrogate, so "is it working?" becomes "is this user's
# Claude pointed at this install?". The tray runs as that user, so it can just read the file -
# no elevation, no IPC. Returns $true / $false, or $null when we cannot tell.
function Test-ClientConfigured {
    param([string]$InstallRoot)
    try {
        # Connected means at least one app we auto-connect points at this install: Claude Desktop,
        # or Cursor (whose global config lives under the profile folder).
        $candidates = @(Get-ClaudeConfigFiles) + @(
            (Join-Path (Join-Path $env:USERPROFILE '.cursor') 'mcp.json')
        )
        # JSON stores a Windows path with doubled backslashes, so look for that form too.
        $needles = @($InstallRoot, $InstallRoot.Replace('\', '\\'))
        foreach ($cfg in $candidates) {
            if (-not (Test-Path -LiteralPath $cfg)) { continue }
            $raw = Get-Content -LiteralPath $cfg -Raw -ErrorAction Stop
            if (-not $raw) { continue }
            # Match on the install path rather than the entry name: the name is cosmetic and a user
            # may rename it, but an entry that does not point HERE is not this install being wired up.
            foreach ($needle in $needles) {
                if ($raw.IndexOf($needle, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) { return $true }
            }
        }
        return $false
    } catch {
        return $null
    }
}

# Write (replace or append) a single KEY=VALUE in .env, preserving all other lines. Writes in place
# rather than tmp+rename: firstrun-config.ps1 grants the agent user FullControl on the .env FILE
# (icacls ${AgentTaskUser}:F) but not the Program Files directory, so we can rewrite the file but not
# create a sibling .tmp there. Used by the "Allow the AI assistant to control Tally" toggle.
function Set-EnvValue {
    param([string]$EnvPath, [string]$Key, [string]$Value)
    $lines = @()
    if (Test-Path -LiteralPath $EnvPath) { $lines = @(Get-Content -LiteralPath $EnvPath -ErrorAction SilentlyContinue) }
    $replaced = $false
    $out = foreach ($line in $lines) {
        $trimmed = $line.Trim()
        if ($trimmed -and -not $trimmed.StartsWith('#')) {
            $eq = $trimmed.IndexOf('=')
            if ($eq -ge 1 -and $trimmed.Substring(0, $eq).Trim() -eq $Key) {
                $replaced = $true
                "$Key=$Value"
                continue
            }
        }
        $line
    }
    if (-not $replaced) { $out = @($out) + "$Key=$Value" }
    Set-Content -LiteralPath $EnvPath -Value $out -Encoding UTF8
}

# ---------------------------------------------------------------------------
# Icon drawing. WinForms wants a System.Drawing.Icon, so we draw a 16x16 bitmap
# with a coloured filled circle and convert via Icon.FromHandle. We allocate
# all three colour variants once at startup and switch refs at poll time.
# ---------------------------------------------------------------------------
function New-StatusIcon {
    param([System.Drawing.Color]$Fill, [System.Drawing.Color]$Border)
    $bmp = New-Object System.Drawing.Bitmap 16, 16
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $brush = New-Object System.Drawing.SolidBrush $Fill
    $pen = New-Object System.Drawing.Pen $Border, 1.0
    $g.FillEllipse($brush, 1, 1, 13, 13)
    $g.DrawEllipse($pen, 1, 1, 13, 13)
    $g.Dispose(); $brush.Dispose(); $pen.Dispose()
    $hicon = $bmp.GetHicon()
    $icon = [System.Drawing.Icon]::FromHandle($hicon)
    return @{ Icon = $icon; Bitmap = $bmp; Hicon = $hicon }
}

$IconGreen  = New-StatusIcon -Fill ([System.Drawing.Color]::FromArgb(46,160,67))   -Border ([System.Drawing.Color]::FromArgb(20,80,30))
$IconYellow = New-StatusIcon -Fill ([System.Drawing.Color]::FromArgb(218,165,32))  -Border ([System.Drawing.Color]::FromArgb(120,90,15))
$IconRed    = New-StatusIcon -Fill ([System.Drawing.Color]::FromArgb(218,54,51))   -Border ([System.Drawing.Color]::FromArgb(120,25,25))
$IconGray   = New-StatusIcon -Fill ([System.Drawing.Color]::FromArgb(150,150,150)) -Border ([System.Drawing.Color]::FromArgb(80,80,80))

# Icon.FromHandle does NOT take ownership of the HICON. We must DestroyIcon ourselves on shutdown
# or the GDI handles leak for the tray's lifetime. P/Invoke once and reuse on Quit.
Add-Type -Namespace TallyTray -Name User32 -MemberDefinition @"
[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern bool DestroyIcon(System.IntPtr hIcon);
"@
function Dispose-StatusIcon {
    param([hashtable]$IconBundle)
    if (-not $IconBundle) { return }
    try { $IconBundle.Icon.Dispose() } catch {}
    try { $IconBundle.Bitmap.Dispose() } catch {}
    try { [void][TallyTray.User32]::DestroyIcon($IconBundle.Hicon) } catch {}
}

# ---------------------------------------------------------------------------
# Health polling. Each probe is wrapped in try/catch so a transient failure on
# one (e.g. agent task lookup raising on a domain-joined box without RSAT)
# never breaks the whole tray.
# ---------------------------------------------------------------------------
# --- Update notification --------------------------------------------------------------------------
#
# Installed copies had no way to learn that a newer release exists, so every update needed an email
# to every customer. That is the whole reason this exists, and it deliberately stops at TELLING the
# user: it downloads nothing and runs nothing.
#
# That boundary is what keeps it cheap and safe. An updater that fetches and executes code is a
# remote code execution channel into every customer machine and needs a signed manifest, key custody
# and a rotation policy before a line of it is written (#177). A notifier needs none of that - the
# worst a hostile response can do is show a wrong version number, and the download link below is
# HARDCODED rather than taken from the response, so it cannot redirect anyone anywhere.
#
# Honesty note: this is an outbound network call from a product sold on "nothing leaves your
# machine". It sends no data beyond the HTTP request itself, it is skipped entirely when
# UPDATE_CHECK=false in .env, and it runs at most once a day.
$Script:ReleasesPageUrl = 'https://github.com/JINA-CODE-SYSTEMS/tally-mcp-server/releases/latest'
$Script:ReleasesApiUrl  = 'https://api.github.com/repos/JINA-CODE-SYSTEMS/tally-mcp-server/releases/latest'
$Script:UpdateCheck     = @{ Shell = $null; Handle = $null; Manual = $false }

# Where the last check is remembered, so restarting the tray does not re-hit the API. Under
# LOCALAPPDATA because the install root is usually Program Files and not user-writable.
function Get-UpdateStampPath {
    $dir = Join-Path $env:LOCALAPPDATA 'Claudally'
    if (-not (Test-Path -LiteralPath $dir)) {
        try { New-Item -ItemType Directory -Path $dir -Force | Out-Null } catch { return $null }
    }
    return (Join-Path $dir 'update-check.json')
}

# -1 / 0 / 1, comparing dotted numeric versions. A prerelease suffix ("1.0.0-rc.1") is dropped
# BEFORE comparison, so an rc never reads as newer than the release it precedes.
function Compare-ProductVersion {
    param([string]$A, [string]$B)
    $norm = {
        param($v)
        $t = ([string]$v).Trim().TrimStart('v', 'V')
        $dash = $t.IndexOf('-')
        if ($dash -ge 0) { $t = $t.Substring(0, $dash) }
        $parts = @($t -split '\.')
        $nums = @()
        foreach ($p in $parts) { if ($p -match '^\d+$') { $nums += [int]$p } else { $nums += 0 } }
        while ($nums.Count -lt 3) { $nums += 0 }
        return $nums
    }
    $x = & $norm $A
    $y = & $norm $B
    for ($i = 0; $i -lt 3; $i++) {
        if ($x[$i] -gt $y[$i]) { return 1 }
        if ($x[$i] -lt $y[$i]) { return -1 }
    }
    return 0
}

# The installed version, read rather than asserted (the dashboard header learned this lesson
# already: it once claimed a version that had never existed).
function Get-InstalledVersion {
    try {
        $pkg = Join-Path $InstallDir 'package.json'
        if (Test-Path -LiteralPath $pkg) {
            return [string](Get-Content -LiteralPath $pkg -Raw | ConvertFrom-Json).version
        }
    } catch { }
    return ''
}

function Test-UpdateCheckEnabled {
    # Opt-OUT. Default on, because the alternative is the position this replaces: an install base
    # that can only be reached by email.
    # The Microsoft Store updates a Store install; pointing its users at the installer download
    # would give them a second, unmanaged copy.
    if ($Script:Packaged) { return $false }
    try { return ((Read-EnvValue -EnvPath (Join-Path $StateDir '.env') -Key 'UPDATE_CHECK') -ne 'false') }
    catch { return $true }
}

# Fires the HTTP call on a background runspace. It MUST NOT run on the UI thread: the status poll
# ticks every few seconds on that thread, and a request to a host that blackholes packets would
# freeze the tray for the whole timeout.
function Start-UpdateCheck {
    # -Manual: the user clicked "Check for updates". It skips the once-a-day window and reports the
    # answer in a dialog whatever it is, including "you are up to date" and "could not check".
    param([switch]$Manual)
    if ($Manual) { $Script:UpdateCheck.Manual = $true }
    if ($Script:UpdateCheck.Handle) { return }        # one in flight is enough; it will report
    if (-not (Test-UpdateCheckEnabled)) {
        if ($Manual) {
            $Script:UpdateCheck.Manual = $false
            $ans = [System.Windows.Forms.MessageBox]::Show(
                "You have Claudally $(Get-InstalledVersion).`r`n`r`nUpdate checks are turned off on this PC (UPDATE_CHECK=false in the settings file), so Claudally did not look anything up.`r`n`r`nOpen the releases page in your browser to check yourself?",
                'Check for updates', 'YesNo', 'Information')
            if ($ans -eq 'Yes') { try { Start-Process $Script:ReleasesPageUrl | Out-Null } catch { } }
        }
        return
    }

    $stamp = Get-UpdateStampPath
    if (-not $Manual -and $stamp -and (Test-Path -LiteralPath $stamp)) {
        try {
            $prev = Get-Content -LiteralPath $stamp -Raw | ConvertFrom-Json
            # Serve the remembered answer and skip the call entirely inside the 24h window.
            if ($prev.checkedAt -and ((Get-Date) - [datetime]$prev.checkedAt).TotalHours -lt 24) {
                if ($prev.latest) { Set-UpdateState -Latest ([string]$prev.latest) }
                return
            }
        } catch { }
    }

    try {
        $ps = [PowerShell]::Create()
        [void]$ps.AddScript({
            param($url, $timeoutSec)
            try {
                # Some Windows builds still default to TLS 1.0, which api.github.com refuses.
                [System.Net.ServicePointManager]::SecurityProtocol = [System.Net.SecurityProtocolType]::Tls12
                $r = Invoke-RestMethod -Uri $url -TimeoutSec $timeoutSec -ErrorAction Stop `
                        -Headers @{ 'User-Agent' = 'Claudally-Tray'; 'Accept' = 'application/vnd.github+json' }
                return [string]$r.tag_name
            } catch {
                # Offline, rate-limited, proxied, blocked. All the same answer: say nothing.
                return ''
            }
        }).AddArgument($Script:ReleasesApiUrl).AddArgument($ProbeTimeoutSec + 7)
        $Script:UpdateCheck.Shell  = $ps
        $Script:UpdateCheck.Handle = $ps.BeginInvoke()
    } catch {
        $Script:UpdateCheck.Shell = $null; $Script:UpdateCheck.Handle = $null
    }
}

# The answer to a manual check. The download link is the constant releases page, as everywhere else.
function Show-UpdateCheckResult {
    param([string]$Tag)
    $installed = Get-InstalledVersion
    if (-not $Tag) {
        $ans = [System.Windows.Forms.MessageBox]::Show(
            "You have Claudally $installed.`r`n`r`nCould not reach GitHub to check for a newer version (offline, or blocked by a firewall or proxy).`r`n`r`nOpen the releases page in your browser instead?",
            'Check for updates', 'YesNo', 'Warning')
        if ($ans -eq 'Yes') { try { Start-Process $Script:ReleasesPageUrl | Out-Null } catch { } }
        return
    }
    $latest = $Tag.TrimStart('v', 'V')
    if ($installed -and (Compare-ProductVersion -A $latest -B $installed) -gt 0) {
        $ans = [System.Windows.Forms.MessageBox]::Show(
            "Claudally $latest is available. You have $installed.`r`n`r`nDownload the installer and run it; your settings and companies are kept. Afterwards quit your AI app completely and reopen it.`r`n`r`nOpen the download page now?",
            'Update available', 'YesNo', 'Information')
        if ($ans -eq 'Yes') { try { Start-Process $Script:ReleasesPageUrl | Out-Null } catch { } }
    } else {
        [System.Windows.Forms.MessageBox]::Show("You have Claudally $installed, the latest release. Nothing to do.", 'Check for updates', 'OK', 'Information') | Out-Null
    }
}

function Set-UpdateState {
    param([string]$Latest)
    if (-not $Latest) { return }
    $installed = Get-InstalledVersion
    $State.LatestVersion = $Latest.TrimStart('v', 'V')
    if ($installed) {
        $State.UpdateAvailable = ((Compare-ProductVersion -A $Latest -B $installed) -gt 0)
    }
}

# Collected from the normal status tick. IsCompleted is a non-blocking check, so this costs nothing
# on the ticks where the answer is not back yet.
function Complete-UpdateCheck {
    if (-not $Script:UpdateCheck.Handle) { return }
    if (-not $Script:UpdateCheck.Handle.IsCompleted) { return }
    $tag = ''
    try {
        $out = $Script:UpdateCheck.Shell.EndInvoke($Script:UpdateCheck.Handle)
        if ($out) { $tag = [string]($out | Where-Object { $_ } | Select-Object -Last 1) }
    } catch { }
    finally {
        try { $Script:UpdateCheck.Shell.Dispose() } catch { }
        $Script:UpdateCheck.Shell = $null
        $Script:UpdateCheck.Handle = $null
    }
    if ($Script:UpdateCheck.Manual) {
        $Script:UpdateCheck.Manual = $false
        Show-UpdateCheckResult -Tag $tag
    }
    if ($tag) {
        Set-UpdateState -Latest $tag
        # Only a SUCCESSFUL check is stamped. Stamping a failure would silence checks for 24h every
        # time the machine happened to be offline when the tray started - which is most laptops.
        try {
            $stamp = Get-UpdateStampPath
            if ($stamp) {
                @{ checkedAt = (Get-Date).ToString('o'); latest = $tag } |
                    ConvertTo-Json -Compress | Set-Content -LiteralPath $stamp -Encoding UTF8
            }
        } catch { }
    }
}

function Invoke-StatusPoll {
    $State.LastPoll = Get-Date
    $State.LastError = $null

    try {
        $State.Service = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
    } catch { $State.Service = $null; $State.LastError = "service: $_" }

    # Mode first: every judgement below depends on it. An install predating the key reads as
    # 'remote', which is what it is.
    try {
        $mode = Read-EnvValue (Join-Path $StateDir '.env') 'DEPLOYMENT_MODE'
        if ($mode -eq 'local') { $State.DeploymentMode = 'local' } else { $State.DeploymentMode = 'remote' }
    } catch { $State.DeploymentMode = 'remote' }
    if ($State.DeploymentMode -eq 'local') {
        $State.ClientConfigured = Test-ClientConfigured $Script:OwnEntryNeedle
        $State.ClaudeLoad = Get-ClaudeLoadState $Script:OwnEntryNeedle
    } else {
        $State.ClientConfigured = $null
        $State.ClaudeLoad = $null
    }

    # Where Tally is (#37) and where the coordination files are (#22 #25). Read once per poll; the
    # fast timers and the overlay thread only ever use these cached values.
    try {
        $ep = Get-TallyEndpoint
        $State.TallyHost = $ep.Host
        $State.TallyPort = $ep.Port
        $State.TallyIsRemote = $ep.IsRemote
    } catch { $State.TallyHost = '127.0.0.1'; $State.TallyPort = 9000; $State.TallyIsRemote = $false }
    try {
        $coord = Read-EnvValue -EnvPath (Join-Path $StateDir '.env') -Key 'TALLY_DATA_PATH'
        if (-not $coord) { $coord = 'C:\Users\Public\TallyPrimeEditLog\data' }
        $State.CoordDir = $coord
    } catch { $State.CoordDir = 'C:\Users\Public\TallyPrimeEditLog\data' }

    try {
        # Get-ScheduledTask returns CIM instance objects; .State is 'Running' / 'Ready' / 'Disabled' / etc.
        $State.AgentTask = Get-ScheduledTask -TaskName $AgentTaskName -ErrorAction SilentlyContinue
    } catch { $State.AgentTask = $null }

    try {
        # Find the actual running agent process (different from "task is registered"). The task can
        # be Ready (idle/registered) while the process has crashed; we want to know about that.
        # CIM filter on Name, then substring-match the command line. Loose match is fine - we only
        # care that the agent script is somewhere in the args.
        $procs = Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'" -ErrorAction SilentlyContinue |
            Where-Object { $_.CommandLine -and $_.CommandLine -like '*tally-gui-agent-v2.ps1*' }
        if ($procs) {
            $State.AgentProcess = $procs | Select-Object -First 1
        } else {
            $State.AgentProcess = $null
        }
    } catch { $State.AgentProcess = $null }

    try {
        # Count them. More than one running Tally is the condition that makes company loading
        # ambiguous (the server refuses to guess which to drive), and the tray is where a user can
        # actually see and fix it - so surface the count rather than quietly taking the first.
        # A Tally on another computer (#37) is not ours to count: any tally.exe here is unrelated.
        if ($State.TallyIsRemote) {
            $allTally = @()
        } else {
            $allTally = @(Get-Process -Name 'tally' -ErrorAction SilentlyContinue)
        }
        $State.TallyCount   = $allTally.Count
        $State.TallyProcess = if ($allTally.Count -gt 0) { $allTally[0] } else { $null }
    } catch { $State.TallyProcess = $null; $State.TallyCount = 0 }

    # With several copies open, which one holds the XML port? The frame goes around that one, and
    # the copies dialog marks it. A CIM query, so only when it matters and at most every 30 s.
    try {
        if ($State.TallyCount -gt 1) {
            if (((Get-Date) - $State.TallyPortOwnerAt).TotalSeconds -ge 30) {
                $State.TallyPortOwnerPid = Get-TallyPortOwnerPid -Port $State.TallyPort
                $State.TallyPortOwnerAt  = Get-Date
            }
        } else {
            $State.TallyPortOwnerPid = 0
            $State.TallyPortOwnerAt  = [datetime]::MinValue
        }
    } catch { $State.TallyPortOwnerPid = 0 }

    # Hand the overlay thread what it needs, and tidy activity files of servers that are gone.
    try {
        $script:OverlayShared.Dir          = $State.CoordDir
        $script:OverlayShared.Enabled      = (-not $State.TallyIsRemote)
        $script:OverlayShared.PortOwnerPid = [int]$State.TallyPortOwnerPid
    } catch { }
    try { Remove-StaleActivityFiles -Dir $State.CoordDir } catch { }

    # Public URL probe is optional - if MCP_DOMAIN is unset, the operator is running localhost-only
    # and there's nothing to probe externally. Probe the local OAuth metadata endpoint instead so
    # at least one signal of "the HTTP listener is up" reaches the tray.
    try {
        $envFile = Join-Path $StateDir '.env'
        $domain = Read-EnvValue -EnvPath $envFile -Key 'MCP_DOMAIN'
        if ($domain) {
            $base = $domain
            if ($base -notmatch '^https?://') { $base = "https://$base" }
            $base = $base.TrimEnd('/')
            $State.PublicUrl = "$base/.well-known/oauth-protected-resource"
        } else {
            $State.PublicUrl = 'http://127.0.0.1:3000/.well-known/oauth-protected-resource'
        }
        $resp = Invoke-WebRequest -Uri $State.PublicUrl -UseBasicParsing -TimeoutSec $ProbeTimeoutSec -ErrorAction Stop
        $State.PublicUrlOk = ($resp.StatusCode -ge 200 -and $resp.StatusCode -lt 500)
    } catch {
        $State.PublicUrlOk = $false
    }

    # Pick the alias with the most recent lastLoadedAt timestamp from the company
    # registry. Used by the "Reload last company" menu item. Silently empty if
    # the registry file is missing, malformed, or no entries have ever been tested.
    try {
        $envFile = Join-Path $StateDir '.env'
        $dataPath = Read-EnvValue -EnvPath $envFile -Key 'TALLY_DATA_PATH'
        if (-not $dataPath) { $dataPath = 'C:\Users\Public\TallyPrimeEditLog\data' }
        $regPath = Join-Path $dataPath '.tally-mcp-companies.json'
        if (Test-Path -LiteralPath $regPath) {
            $raw = (Get-Content -LiteralPath $regPath -Raw -Encoding UTF8 -ErrorAction SilentlyContinue) -replace '^\uFEFF', ''
            if ($raw) {
                $parsed = $raw | ConvertFrom-Json -ErrorAction Stop
                $latest = $parsed.companies | Where-Object { $_.lastLoadedAt } |
                    Sort-Object { try { [datetime]$_.lastLoadedAt } catch { [datetime]::MinValue } } -Descending |
                    Select-Object -First 1
                $State.LastLoadedAlias = if ($latest) { [string]$latest.alias } else { '' }
            }
        }
    } catch { $State.LastLoadedAlias = '' }

    # Best-effort "what's loaded right now" via the Tally XML server (Test-TallyXml in tray-tally.ps1:
    # a short TCP connect first, then the "List of Companies" export). Fast (<200ms when Tally is up;
    # a refused connect is instant). Skipped if a local Tally isn't running, so a closed Tally reads
    # as "closed" rather than "XML server off". A Tally on another computer (#37) is always probed,
    # since its process cannot be seen from here.
    if ($State.TallyProcess -or $State.TallyIsRemote) {
        try {
            $probeHost = '127.0.0.1'
            if ($State.TallyIsRemote) { $probeHost = $State.TallyHost }
            $probe = Test-TallyXml -HostName $probeHost -Port $State.TallyPort -TimeoutSec 2
            $State.LoadedCompany = $probe.Company
            # Tally answered. This is the distinction the tray used to discard: "the process exists"
            # and "the process is reachable" are different things, and a fresh Tally has its data
            # connection switched OFF - so the common first-run state was a tray cheerfully reporting
            # "Running" while nothing worked.
            $State.TallyXmlOk = [bool]$probe.Ok
        } catch {
            $State.LoadedCompany = ''
            $State.TallyXmlOk = $false
        }
    } else {
        $State.LoadedCompany = ''
        $State.TallyXmlOk = $null
    }
}

# One phrase for "how is Tally", shared by the tooltip, the menu row and the dashboard (#33 #34 #37).
#   Word   - short status for the dashboard pill
#   Detail - plain sentence
#   Health - green / amber / red / gray
#   Remedy - '' or the one-click fix: start-tally / enable-xml / copies
function Get-TallyStatusInfo {
    $port = $State.TallyPort
    if ($State.TallyIsRemote) {
        $where = "$($State.TallyHost):$port"
        if ($State.TallyXmlOk -eq $true) {
            $d = "on $where"
            if ($State.LoadedCompany) { $d += " - $($State.LoadedCompany)" }
            return @{ Word = 'Connected'; Detail = $d; Health = 'green'; Remedy = '' }
        }
        return @{ Word = 'Unreachable'; Detail = "Tally on $where is not answering - is it open there, with its XML server on?"; Health = 'red'; Remedy = '' }
    }
    $starting = $false
    try { $starting = [bool]$script:TallyReady.Active } catch { }
    if (-not $State.TallyProcess) {
        return @{ Word = 'Closed'; Detail = 'Tally is closed'; Health = 'gray'; Remedy = 'start-tally' }
    }
    if ($State.TallyCount -gt 1) {
        return @{ Word = "$($State.TallyCount) copies open"; Detail = "You have $($State.TallyCount) copies of Tally open"; Health = 'amber'; Remedy = 'copies' }
    }
    if ($State.TallyXmlOk -eq $false) {
        if ($starting) { return @{ Word = 'Starting'; Detail = 'Tally is starting...'; Health = 'amber'; Remedy = '' } }
        return @{ Word = 'XML server off'; Detail = 'Tally is open but its XML server is off'; Health = 'amber'; Remedy = 'enable-xml' }
    }
    $d = ''
    if ($State.LoadedCompany) { $d = $State.LoadedCompany }
    return @{ Word = 'Running'; Detail = $d; Health = 'green'; Remedy = '' }
}

# Runs a remedy named by Get-TallyStatusInfo (dashboard button, menu row, balloon click).
function Invoke-TallyRemedy {
    param([string]$Remedy)
    switch ($Remedy) {
        'start-tally' { Start-TallyFromTray }
        'enable-xml'  { Invoke-EnableTallyXmlServer }
        'copies'      { Show-TallyCopiesDialog }
    }
}

# ---------------------------------------------------------------------------
# Status -> icon colour. Green = everything we expect to be running is running.
# Yellow = at least one degraded but core service is up (e.g. agent down but
# service alive - load-company will fail but read-only tools still work).
# Red = the MCP service itself is down or missing.
# Gray = first poll hasn't completed yet.
# ---------------------------------------------------------------------------
function Get-OverallStatus {
    if (-not $State.LastPoll) { return 'gray' }
    $serviceOk = $State.Service -and $State.Service.Status -eq 'Running'
    $agentOk   = ($State.AgentTask -and $State.AgentTask.State -in @('Running', 'Ready')) -and $State.AgentProcess
    $urlOk     = $State.PublicUrlOk -eq $true

    # LOCAL MODE (#172 D1). There is no service and no public URL by design, so judging health on
    # either would paint the tray permanently red on a correctly working install - the exact
    # failure #172 rules out ("must not show red for the absence of things that correctly do not
    # exist in this mode"). What matters locally is whether Claude is pointed at us; the server
    # itself is started on demand by the client and is SUPPOSED to be absent the rest of the time.
    if ($State.DeploymentMode -eq 'local') {
        if ($State.ClientConfigured -eq $false) { return 'yellow' }
        # A Store install has no agent task: the server drives Tally's screen itself, in this session.
        if ($agentOk -or $Script:Packaged) { return 'green' }
        return 'yellow'
    }

    if (-not $serviceOk) { return 'red' }
    if ($agentOk -and $urlOk) { return 'green' }
    # Service running but something downstream is degraded - yellow rather than red. The MCP
    # endpoint may still be reachable and useful for read-only tools even with no agent.
    return 'yellow'
}

function Format-Tooltip {
    $lines = @("TallyMCP")
    if (-not $State.LastPoll) {
        $lines += '  (initializing...)'
        return ($lines -join "`r`n")
    }
    # Tally first: the tooltip is clipped to 63 characters, and "is Tally reachable, and if not, what
    # do I do" is the line a user most needs to see without opening anything.
    try {
        $ti = Get-TallyStatusInfo
        $tl = $ti.Detail
        if ($ti.Word -eq 'Running') { $tl = 'Tally running'; if ($ti.Detail) { $tl += " - $($ti.Detail)" } }
        elseif ($ti.Word -eq 'Connected') { $tl = "Tally connected $($ti.Detail)" }
        elseif ($ti.Remedy -eq 'start-tally') { $tl = 'Tally is closed - right-click > Start Tally' }
        elseif ($ti.Remedy -eq 'enable-xml') { $tl = "Tally open, XML server off" }
        $lines += "  $tl"
    } catch { }
    if ($State.DeploymentMode -eq 'local') {
        $lines += "  Mode:     on this computer (no service, no open port)"
        if ($State.ClaudeLoad -eq 'loaded') { $lines += "  Assistant: connected (Claude started Tally)" }
        elseif ($State.ClaudeLoad -eq 'restart') { $lines += "  Assistant: restart Claude to load Tally" }
        elseif ($State.ClaudeLoad -eq 'missing') { $lines += "  Assistant: Claude is NOT loading Tally" }
        elseif ($State.ClientConfigured -eq $true) { $lines += "  Assistant: connected" }
        elseif ($State.ClientConfigured -eq $false) { $lines += "  Assistant: not connected yet" }
    } elseif ($State.Service) {
        $lines += "  Service:  $($State.Service.Status)"
    } else {
        $lines += "  Service:  not installed"
    }
    if ($State.AgentTask) {
        $procPart = if ($State.AgentProcess) { "PID $($State.AgentProcess.ProcessId)" } else { 'no process' }
        $lines += "  Agent:    $($State.AgentTask.State) ($procPart)"
    } else {
        $lines += "  Agent:    task not registered"
    }
    if ($null -ne $State.PublicUrlOk) {
        $urlState = if ($State.PublicUrlOk) { 'OK' } else { 'unreachable' }
        $lines += "  URL:      $urlState"
    }
    return ($lines -join "`r`n")
}

# ---------------------------------------------------------------------------
# Tray icon + menu setup
# ---------------------------------------------------------------------------
$tray = New-Object System.Windows.Forms.NotifyIcon
$tray.Icon = $IconGray.Icon
$tray.Text = 'TallyMCP (initializing)'  # NotifyIcon.Text is capped at 63 chars on older Win versions
$tray.Visible = $true

$menu = New-Object System.Windows.Forms.ContextMenuStrip

# Header items - these are status read-outs, not actions. Disabled but not hidden.
$miHeader = $menu.Items.Add('TallyMCP - polling...')
$miHeader.Enabled = $false

$miServiceState = $menu.Items.Add('  Service: -')
$miServiceState.Enabled = $false
$miAgentState = $menu.Items.Add('  Agent task: -')
$miAgentState.Enabled = $false
$miTallyState = $menu.Items.Add('  Tally: -')
# Normally a dead label like the rows around it. It becomes clickable only when there IS a problem
# worth explaining (see the poll handler), because this is the one screen a non-technical user will
# find on their own - and the two states below are the two that otherwise strand them completely.
$miTallyState.Enabled = $false
$miTallyState.Add_Click({
    try {
        if ($State.TallyIsRemote) {
            if ($State.TallyXmlOk -ne $true) {
                [System.Windows.Forms.MessageBox]::Show(
                    "Claudally is set to use the Tally on $($State.TallyHost), port $($State.TallyPort), and it is not answering.`r`n`r`nOn that computer: open Tally, switch its XML server on ($(Get-TallyXmlMenuPath -Port $State.TallyPort)), and make sure Windows Firewall lets this computer in on port $($State.TallyPort).`r`n`r`nIf Tally is on this computer after all, right-click the tray icon and choose 'Tally is on this computer'.",
                    'Tally is not reachable', 'OK', 'Warning') | Out-Null
            }
            return
        }
        if (-not $State.TallyProcess) {
            $ans = [System.Windows.Forms.MessageBox]::Show("Tally is closed. Your AI assistant can only work with Tally while it is open.`r`n`r`nStart Tally now?", 'Tally is closed', 'YesNo', 'Question')
            if ($ans -eq 'Yes') { Start-TallyFromTray }
            return
        }
        # Several copies: the list with a Close button per copy (#34). The message box further down
        # stays as the fallback if that dialog is unavailable.
        if ($State.TallyCount -gt 1 -and (Get-Command Show-TallyCopiesDialog -ErrorAction SilentlyContinue)) {
            Show-TallyCopiesDialog
            return
        }
        if ($State.TallyXmlOk -eq $false) {
            $msg = @"
Tally Prime is open, but your AI assistant cannot read from it yet:
its XML server (the data connection) is switched off.

Tally ships with it switched OFF. Claudally can switch it on for you -
Tally has to be closed for a moment while its settings file is changed.

Or do it yourself, in Tally Prime:

  1. Press F1  (Help)
  2. Choose  Settings
  3. Choose  Connectivity
  4. Choose  Client/Server Configuration
  5. Set  'TallyPrime acts as'  to  Server
  6. Set  Port  to  $($State.TallyPort)
  7. Press Ctrl+A to accept

Leave Tally open. The connection only works while Tally is running.

If it is already set to Server, look at the Tally window: a message box waiting
for an answer (a licence reminder, for example) stops Tally responding until
someone clears it.

Switch it on for you now?
"@
            $ans = [System.Windows.Forms.MessageBox]::Show($msg.Trim(), 'Tally is not connected yet', 'YesNo', 'Information')
            if ($ans -eq 'Yes') { Invoke-EnableTallyXmlServer }
        }
        elseif ($State.TallyCount -gt 1) {
            $msg = @"
You have $($State.TallyCount) copies of Tally open at the same time.

Only one of them can hold the data connection, and your AI assistant can only work with
that one. Loading or switching a company will be refused while it is unclear
which copy you mean - deliberately, because keystrokes sent to the wrong copy
would land in a different company's window.

Either:

  - Close the copies you are not using, or
  - Turn the connection on in the copy you DO want your AI assistant to use:
    F1 > Settings > Connectivity > Client/Server Configuration,
    'TallyPrime acts as' = Server, Port = $($State.TallyPort), then Ctrl+A.
"@
            [System.Windows.Forms.MessageBox]::Show($msg.Trim(), 'More than one Tally is open', 'OK', 'Warning') | Out-Null
        }
    } catch { }
})
$miUrlState = $menu.Items.Add('  Public URL: -')
$miUrlState.Enabled = $false

# Shown ONLY when there is actually a newer release (see Update-TrayUi). A permanently visible
# "you are up to date" row is noise; a row that appears is information.
$miUpdate = $menu.Items.Add('Update available')
$miUpdate.Visible = $false
$miUpdate.Font = New-Object System.Drawing.Font($menu.Font, [System.Drawing.FontStyle]::Bold)
$miUpdate.Add_Click({
    try {
        # The URL is a constant in this script, never a value taken from the API response, so a
        # hostile or spoofed response cannot send anyone to a download of its choosing.
        Start-Process $Script:ReleasesPageUrl | Out-Null
    } catch { }
})

# Only balloons that set $script:BalloonAction do anything when clicked ("Claude is not loading
# Tally", "Connect Cursor to Tally?", "Tally's XML server is off"); the flag is cleared when any
# balloon closes, so clicking a later, unrelated balloon never runs an action.
$script:BalloonAction = ''
$tray.Add_BalloonTipClicked({
    $act = $script:BalloonAction; $script:BalloonAction = ''
    try {
        if ($act -eq 'fix-claude') { Invoke-ClaudeAutoFix }
        elseif ($act -eq 'enable-xml') { Invoke-EnableTallyXmlServer }
        elseif ($act -eq 'start-tally') { Start-TallyFromTray }
        elseif ($act -like 'connect:*') {
            # "connect:<target>|<label>" from Invoke-LateInstallOffers (#39).
            $parts = $act.Substring(8).Split('|')
            $label = $parts[0]
            if ($parts.Count -gt 1) { $label = $parts[1] }
            Invoke-ConnectApp -Target $parts[0] -Label $label
        }
    } catch { }
})
$tray.Add_BalloonTipClosed({ $script:BalloonAction = '' })

# Always there, unlike the row above: lets the user ask now instead of waiting for the daily check.
$miCheckUpdates = $menu.Items.Add('Check for updates...')
$miCheckUpdates.Add_Click({ try { Start-UpdateCheck -Manual } catch { } })

[void]$menu.Items.Add('-')

# Action items
$miOpenLogs = $menu.Items.Add('Open logs folder')
$miOpenLogs.Add_Click({
    # Store install: there is no service, so no logs folder is ever written. What a person (or
    # support) wants there is the settings folder. Windows keeps a Store app's AppData folder in a
    # private place that File Explorer does not find under the usual name, so open that real place.
    if ($Script:Packaged) {
        $real = $StateDir
        try {
            $leaf = (Split-Path -Leaf $InstallDir) -split '_'
            if ($leaf.Count -ge 2) {
                $private = Join-Path $env:LOCALAPPDATA ("Packages\{0}_{1}\LocalCache\Local\Claudally" -f $leaf[0], $leaf[-1])
                if (Test-Path -LiteralPath $private) { $real = $private }
            }
        } catch { }
        if (Test-Path -LiteralPath $real) { Start-Process -FilePath 'explorer.exe' -ArgumentList "`"$real`"" }
        else { [System.Windows.Forms.MessageBox]::Show("The settings folder was not found at $real", 'Claudally', 'OK', 'Warning') | Out-Null }
        return
    }
    $logsDir = Join-Path $StateDir 'logs'
    if (Test-Path -LiteralPath $logsDir) {
        Start-Process -FilePath 'explorer.exe' -ArgumentList $logsDir
    } else {
        [System.Windows.Forms.MessageBox]::Show("Logs folder not found at $logsDir", 'TallyMCP', 'OK', 'Warning') | Out-Null
    }
})

# Opens File Explorer with the registry .json highlighted. Useful for support
# scenarios where you need to email someone the file, or hand-edit a stray entry.
$miOpenRegistry = $menu.Items.Add('Open registry file')
$miOpenRegistry.Add_Click({
    $envFile = Join-Path $StateDir '.env'
    $dataPath = Read-EnvValue -EnvPath $envFile -Key 'TALLY_DATA_PATH'
    if (-not $dataPath) { $dataPath = 'C:\Users\Public\TallyPrimeEditLog\data' }
    $regPath = Join-Path $dataPath '.tally-mcp-companies.json'
    if (Test-Path -LiteralPath $regPath) {
        Start-Process -FilePath 'explorer.exe' -ArgumentList "/select,`"$regPath`""
    } elseif (Test-Path -LiteralPath $dataPath) {
        $msg = "Registry file does not exist yet:`n  $regPath`n`nIt is created on the first Add or Import CSV. Opening the parent folder instead."
        [System.Windows.Forms.MessageBox]::Show($msg, 'TallyMCP', 'OK', 'Information') | Out-Null
        Start-Process -FilePath 'explorer.exe' -ArgumentList $dataPath
    } else {
        [System.Windows.Forms.MessageBox]::Show("Registry data folder not found: $dataPath", 'TallyMCP', 'OK', 'Warning') | Out-Null
    }
})

$miRestartService = $menu.Items.Add('Restart service')
$miRestartService.Add_Click({
    try {
        # Service control needs admin. RunAs verb prompts UAC; the actual stop/start runs
        # in a separate elevated PowerShell so the tray (running unelevated as the user) doesn't
        # have to be admin itself.
        # IMPORTANT: do NOT use Restart-Service / Stop-Service. Node-under-NSSM does not have a
        # working SIGTERM/SIGINT handler in service context, so graceful stop hangs reliably and
        # SCM ends up in StopPending. Mirror deploy.ps1's pattern: taskkill node, then Start-Service.
        $cmd = @"
taskkill /F /IM node.exe 2>`$null | Out-Null
Start-Sleep -Seconds 3
Start-Service -Name '$ServiceName' -ErrorAction Stop
Start-Sleep -Seconds 2
Get-Service -Name '$ServiceName' | Out-String | Write-Host
Start-Sleep -Seconds 3
"@
        Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile', '-Command', $cmd) -Verb RunAs -WindowStyle Hidden
    } catch {
        [System.Windows.Forms.MessageBox]::Show("Restart failed: $_", 'TallyMCP', 'OK', 'Error') | Out-Null
    }
})

# Fully stop the service (leaves it Stopped, not respawned). Use 'Restart service' to start it again.
$miStopService = $menu.Items.Add('Stop service')
$miStopService.Add_Click({
    try {
        $confirm = [System.Windows.Forms.MessageBox]::Show(
            "Stop the TallyMCP service?`n`nAll MCP tools become unavailable (any AI assistant session using them will fail) until you start it again with `"Restart service`".",
            'TallyMCP', 'OKCancel', 'Warning')
        if ($confirm -ne 'OK') { return }
        # Elevated, like Restart. Use `sc.exe stop` (non-blocking - it sends the STOP control and
        # returns immediately, so this can't hang the hidden window in StopPending), which puts NSSM
        # into stopping mode, then taskkill node as a fallback: on a pre-#23 install whose graceful
        # stop stalls, killing node lets NSSM finish reaching Stopped. Because the service is already
        # stopping, NSSM will NOT respawn the killed process.
        $cmd = @"
sc.exe stop '$ServiceName' | Out-Null
Start-Sleep -Seconds 2
taskkill /F /IM node.exe 2>`$null | Out-Null
Start-Sleep -Seconds 2
sc.exe query '$ServiceName' | Out-String | Write-Host
"@
        Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile', '-Command', $cmd) -Verb RunAs -WindowStyle Hidden
    } catch {
        [System.Windows.Forms.MessageBox]::Show("Stop failed: $_", 'TallyMCP', 'OK', 'Error') | Out-Null
    }
})

$miRestartAgent = $menu.Items.Add('Restart GUI agent')
$miRestartAgent.Add_Click({
    try {
        # If the agent task was never registered (e.g. the install didn't finish the agent step),
        # Start-ScheduledTask below throws a cryptic "cannot find the file specified". Detect that
        # up front and point the operator at Reconfigure, which registers the task.
        if (-not (Get-ScheduledTask -TaskName $AgentTaskName -ErrorAction SilentlyContinue)) {
            [System.Windows.Forms.MessageBox]::Show(
                "The GUI agent scheduled task ('$AgentTaskName') is not registered, so there is nothing to restart.`n`nRun `"Reconfigure...`" to register it (or re-run the installer). Make sure the Windows user shown in the wizard is your actual logon name.",
                'TallyMCP', 'OK', 'Warning') | Out-Null
            return
        }
        # Agent task runs as the current user already, so no elevation needed.
        Stop-ScheduledTask -TaskName $AgentTaskName -ErrorAction SilentlyContinue
        # Also kill any leftover powershell.exe instances running the agent script - Stop-ScheduledTask
        # ends the task, but if the agent was launched manually it's not a task instance.
        # Tighten the match: also require -File pointing at the bundled agent path, so we don't
        # accidentally kill a maintainer's own PowerShell window that happens to have the script
        # name in scrollback or a different command line.
        $bundledAgent = Join-Path $InstallDir 'scripts\tally-gui-agent-v2.ps1'
        Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'" -ErrorAction SilentlyContinue |
            Where-Object {
                $_.CommandLine -and
                $_.CommandLine -like "*-File*" -and
                $_.CommandLine -like "*$bundledAgent*"
            } |
            ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }

        # Wait for the task to actually report not-Running before starting again. Stop-ScheduledTask
        # returns before the underlying process is fully gone; a too-quick Start can collide with
        # the engine still tearing down the previous instance.
        $deadline = (Get-Date).AddSeconds(5)
        while ((Get-Date) -lt $deadline) {
            $t = Get-ScheduledTask -TaskName $AgentTaskName -ErrorAction SilentlyContinue
            if (-not $t -or $t.State -ne 'Running') { break }
            Start-Sleep -Milliseconds 200
        }

        Start-ScheduledTask -TaskName $AgentTaskName -ErrorAction Stop
    } catch {
        [System.Windows.Forms.MessageBox]::Show("Restart agent failed: $_", 'TallyMCP', 'OK', 'Error') | Out-Null
    }
})

# Toggle assistant-driven GUI control (ENABLE_GUI_CONTROL). Checkable; reflects current .env at build
# time. Enabling warns (arbitrary keystroke injection + screenshots) and restarts the service so the
# server re-reads .env. Since #23 the server loads .env by absolute path, so a plain restart applies it.
$miGuiControl = $menu.Items.Add('Allow the AI assistant to control Tally (advanced)')
$miGuiControl.Checked = ((Read-EnvValue -EnvPath (Join-Path $StateDir '.env') -Key 'ENABLE_GUI_CONTROL') -eq 'true')
$miGuiControl.Add_Click({
    try {
        $envFile = Join-Path $StateDir '.env'
        $cur = Read-EnvValue -EnvPath $envFile -Key 'ENABLE_GUI_CONTROL'
        $newVal = if ($cur -eq 'true') { 'false' } else { 'true' }
        if ($newVal -eq 'true') {
            $warn = "Enable assistant-driven GUI control?`n`nThis lets the AI assistant capture screenshots of the Tally window and send arbitrary keystrokes to it. Only enable on a machine you trust."
            if ($State.DeploymentMode -ne 'local') { $warn += "`n`nThe service will restart to apply the change." }
            if ([System.Windows.Forms.MessageBox]::Show($warn, 'TallyMCP', 'OKCancel', 'Warning') -ne 'OK') { return }
        }
        Set-EnvValue -EnvPath $envFile -Key 'ENABLE_GUI_CONTROL' -Value $newVal
        $this.Checked = ($newVal -eq 'true')
        # Local mode (and every Store install) has no service to restart: asking Windows for
        # administrator permission to start one that does not exist only fails out of sight.
        if ($State.DeploymentMode -eq 'local') {
            $what = if ($newVal -eq 'true') { 'Saved: your AI assistant may look at and control the Tally window.' } else { 'Saved: your AI assistant may no longer look at or control the Tally window.' }
            Invoke-EnvChangeApply -What $what -AlreadyConfirmed
            return
        }
        # Same elevated restart as 'Restart service' (node-under-NSSM: taskkill + Start-Service).
        $cmd = @"
taskkill /F /IM node.exe 2>`$null | Out-Null
Start-Sleep -Seconds 3
Start-Service -Name '$ServiceName' -ErrorAction Stop
"@
        Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile', '-Command', $cmd) -Verb RunAs -WindowStyle Hidden
    } catch {
        [System.Windows.Forms.MessageBox]::Show("Toggle GUI control failed: $_", 'TallyMCP', 'OK', 'Error') | Out-Null
    }
})

# Toggle "show each posted voucher in Tally" (SHOW_AFTER_POST, #23). Same shape as the GUI-control
# toggle above: checkable, reflects .env at build time, and the server only reads .env when it
# starts - so in remote mode the service is restarted (after a confirmation that says so), and in
# local mode, where each AI app starts its own server, the user is told to restart the AI app.
$miShowAfterPost = $menu.Items.Add('Show each posted voucher in Tally')
$miShowAfterPost.Checked = ((Read-EnvValue -EnvPath (Join-Path $StateDir '.env') -Key 'SHOW_AFTER_POST') -eq 'true')
$miShowAfterPost.Add_Click({
    try {
        $envFile = Join-Path $StateDir '.env'
        $cur = Read-EnvValue -EnvPath $envFile -Key 'SHOW_AFTER_POST'
        $newVal = if ($cur -eq 'true') { 'false' } else { 'true' }
        $isLocal = ($State.DeploymentMode -eq 'local')
        if (-not $isLocal) {
            $ask = if ($newVal -eq 'true') {
                "Show each posted voucher in Tally?`n`nAfter your AI assistant posts a voucher, Tally opens it on screen so you can check it.`n`nThe service will restart to apply the change."
            } else {
                "Stop showing posted vouchers in Tally?`n`nThe service will restart to apply the change."
            }
            if ([System.Windows.Forms.MessageBox]::Show($ask, 'TallyMCP', 'OKCancel', 'Question') -ne 'OK') { return }
        }
        Set-EnvValue -EnvPath $envFile -Key 'SHOW_AFTER_POST' -Value $newVal
        $this.Checked = ($newVal -eq 'true')
        $what = if ($newVal -eq 'true') { 'Saved: Tally will open each voucher your AI assistant posts, so you can check it.' } else { 'Saved: posted vouchers will no longer be opened in Tally.' }
        # Already asked above, in words that name the service restart.
        Invoke-EnvChangeApply -What $what -AlreadyConfirmed
    } catch {
        [System.Windows.Forms.MessageBox]::Show("Toggle voucher display failed: $_", 'TallyMCP', 'OK', 'Error') | Out-Null
    }
})

# Start Tally (#33). The one-click remedy when Tally is closed; after starting it the tray watches the
# XML port for up to 90 s and says when Tally is ready (or how to switch its XML server on).
$miLaunchTally = $menu.Items.Add('Start Tally')
$miLaunchTally.Add_Click({ try { Start-TallyFromTray } catch { [System.Windows.Forms.MessageBox]::Show("Launch failed: $_", 'TallyMCP', 'OK', 'Error') | Out-Null } })

# Switch on Tally's XML server by editing tally.ini (#33). Only while Tally is closed; offers to close
# it gracefully first. Hidden while Tally is on another computer.
$miEnableXml = $menu.Items.Add("Switch on Tally's XML server...")
$miEnableXml.Add_Click({ try { Invoke-EnableTallyXmlServer } catch { [System.Windows.Forms.MessageBox]::Show("Switching on the XML server failed: $_", 'Claudally', 'OK', 'Error') | Out-Null } })

# Every running copy of Tally, each with a Close button (#34). Shown only while more than one is open.
$miTallyCopies = $menu.Items.Add('Copies of Tally open...')
$miTallyCopies.Visible = $false
$miTallyCopies.Add_Click({ try { Show-TallyCopiesDialog } catch { } })

# Tally on another computer (#37): test and save TALLY_HOST / TALLY_PORT, and the way back.
$miRemoteTally = $menu.Items.Add('Tally is on another computer...')
$miRemoteTally.Add_Click({ try { Show-RemoteTallyDialog } catch { [System.Windows.Forms.MessageBox]::Show("Failed: $_", 'Claudally', 'OK', 'Error') | Out-Null } })
$miLocalTally = $menu.Items.Add('Tally is on this computer')
$miLocalTally.Visible = $false
$miLocalTally.Add_Click({
    try {
        $ans = [System.Windows.Forms.MessageBox]::Show("Use the Tally on this computer again, instead of the one on $($State.TallyHost)?", 'Claudally', 'YesNo', 'Question')
        if ($ans -eq 'Yes') { Set-TallyOnThisComputer }
    } catch { }
})

# Reloads whichever company was most recently Test'd via the Manage Companies
# dialog (looked up by max(lastLoadedAt) on each poll). Decrypts the stored
# password via the DPAPI helper, then hands the load off to the GUI agent IPC
# (same path the dialog's Test button uses). Disabled when no alias has ever
# been Test'd or when the helper functions aren't loaded.
$miReloadLast = $menu.Items.Add('Reload last company')
$miReloadLast.Enabled = $false
$miReloadLast.Add_Click({
    if (-not $State.LastLoadedAlias) { return }
    $alias = $State.LastLoadedAlias
    $envFile = Join-Path $StateDir '.env'
    $dataPath = Read-EnvValue -EnvPath $envFile -Key 'TALLY_DATA_PATH'
    if (-not $dataPath) { $dataPath = 'C:\Users\Public\TallyPrimeEditLog\data' }
    $regPath = Join-Path $dataPath '.tally-mcp-companies.json'
    $dpapi   = Join-Path $InstallDir 'scripts\dpapi-helper.ps1'
    if (-not (Get-Command Read-CompanyRegistry -ErrorAction SilentlyContinue) -or
        -not (Get-Command Invoke-LoadCompanyViaAgent -ErrorAction SilentlyContinue)) {
        [System.Windows.Forms.MessageBox]::Show("Manage Companies helpers not loaded. Reinstall TallyMCP to restore.", 'TallyMCP', 'OK', 'Warning') | Out-Null
        return
    }
    try {
        $reg = Read-CompanyRegistry -Path $regPath
        $entry = $reg.companies | Where-Object { $_.alias -eq $alias } | Select-Object -First 1
        if (-not $entry) {
            [System.Windows.Forms.MessageBox]::Show("Alias '$alias' is no longer in the registry.", 'TallyMCP', 'OK', 'Warning') | Out-Null
            return
        }
        $plain = ''
        if ($entry.passwordEnc) {
            try { $plain = Unprotect-PasswordViaHelper -HelperPath $dpapi -Blob $entry.passwordEnc }
            catch {
                [System.Windows.Forms.MessageBox]::Show("Could not decrypt password for '$alias': $_", 'TallyMCP', 'OK', 'Error') | Out-Null
                return
            }
        }
        $tray.ShowBalloonTip(2500, 'TallyMCP', "Reloading '$alias'...", [System.Windows.Forms.ToolTipIcon]::Info)
        $result = Invoke-LoadCompanyViaAgent -RegistryPath $regPath -FolderId $entry.folderId -Username $entry.username -Password $plain
        if ($result.ok) {
            $tray.ShowBalloonTip(4000, 'TallyMCP', "Reloaded '$alias': $($result.message)", [System.Windows.Forms.ToolTipIcon]::Info)
        } else {
            $tray.ShowBalloonTip(6000, 'TallyMCP - reload failed', "Couldn't reload '$alias' - $($result.message)", [System.Windows.Forms.ToolTipIcon]::Warning)
        }
    } catch {
        [System.Windows.Forms.MessageBox]::Show("Reload last company failed: $_", 'TallyMCP', 'OK', 'Error') | Out-Null
    }
})

$miManageCompanies = $menu.Items.Add('Manage Companies...')
$miManageCompanies.Add_Click({
    if (-not (Get-Command Show-ManageCompaniesDialog -ErrorAction SilentlyContinue)) {
        [System.Windows.Forms.MessageBox]::Show("Manage Companies dialog script not loaded.`nExpected: $ManageDialogPath", 'TallyMCP', 'OK', 'Warning') | Out-Null
        return
    }
    # Resolve registry + DPAPI helper paths from InstallDir. Falls back to the install-time
    # default if TALLY_DATA_PATH is unset; the dialog itself handles a missing file gracefully.
    $envFile = Join-Path $StateDir '.env'
    $dataPath = Read-EnvValue -EnvPath $envFile -Key 'TALLY_DATA_PATH'
    if (-not $dataPath) { $dataPath = 'C:\Users\Public\TallyPrimeEditLog\data' }
    $registryPath = Join-Path $dataPath '.tally-mcp-companies.json'
    $dpapiHelper  = Join-Path $InstallDir 'scripts\dpapi-helper.ps1'
    if (-not (Test-Path -LiteralPath $dpapiHelper)) {
        [System.Windows.Forms.MessageBox]::Show("DPAPI helper not found at: $dpapiHelper`nReinstall TallyMCP to restore.", 'TallyMCP', 'OK', 'Warning') | Out-Null
        return
    }
    try {
        Show-ManageCompaniesDialog -RegistryPath $registryPath -DpapiHelperPath $dpapiHelper
    } catch {
        [System.Windows.Forms.MessageBox]::Show("Manage Companies dialog failed: $_", 'TallyMCP', 'OK', 'Error') | Out-Null
    }
})

# Points Claude Desktop at this install by merging an entry into claude_desktop_config.json.
# NOT elevated, deliberately: that file lives in %APPDATA%, which is per-user. Running it as an
# admin who never opens Claude writes the wrong profile, and the user then sees no Tally tools with
# nothing anywhere explaining why. connect-client.ps1 documents the same rule.
$miConnectClaude = $menu.Items.Add('Connect your AI assistant to Tally')
$miConnectClaude.Add_Click({
    $script = Join-Path $InstallDir 'scripts\installer\connect-client.ps1'
    if (-not (Test-Path -LiteralPath $script)) {
        [System.Windows.Forms.MessageBox]::Show("Connect script not found at: $script", 'Claudally', 'OK', 'Warning') | Out-Null
        return
    }
    $connectArgs = "-ExecutionPolicy Bypass -NoProfile -NoExit -File `"$script`" -InstallDir `"$InstallDir`""
    Start-Process -FilePath 'powershell.exe' -ArgumentList $connectArgs
})

# Shown only while Claude Desktop is running without Tally loaded (see Get-ClaudeLoadState).
$miFixClaude = New-Object System.Windows.Forms.ToolStripMenuItem 'Fix: Claude is not loading Tally'
$miFixClaude.Font = New-Object System.Drawing.Font($menu.Font, [System.Drawing.FontStyle]::Bold)
$miFixClaude.Visible = $false
$miFixClaude.Add_Click({ try { Invoke-ClaudeAutoFix } catch { } })
[void]$menu.Items.Insert(0, $miFixClaude)

# For any MCP client we have no auto-connect for (a custom agent, another AI app): prints the stdio
# launch block and, when the install serves HTTP, the URL, and copies both to the clipboard.
# Read-only and not elevated - it only reads this install's .env.
$miConnectionDetails = $menu.Items.Add('Connection details for other AI apps...')
$miConnectionDetails.Add_Click({
    $script = Join-Path $InstallDir 'scripts\installer\connection-details.ps1'
    if (-not (Test-Path -LiteralPath $script)) {
        [System.Windows.Forms.MessageBox]::Show("Connection details script not found at: $script", 'Claudally', 'OK', 'Warning') | Out-Null
        return
    }
    $detailsArgs = "-ExecutionPolicy Bypass -NoProfile -NoExit -File `"$script`" -InstallDir `"$InstallDir`""
    Start-Process -FilePath 'powershell.exe' -ArgumentList $detailsArgs
})

$miReconfigure = $menu.Items.Add('Reconfigure...')
$miReconfigure.Add_Click({
    $script = Join-Path $InstallDir 'scripts\installer\firstrun-config.ps1'
    if (-not (Test-Path -LiteralPath $script)) {
        [System.Windows.Forms.MessageBox]::Show("Reconfigure script not found at: $script", 'TallyMCP', 'OK', 'Warning') | Out-Null
        return
    }
    # Reconfigure modifies .env and re-registers the NSSM service, both admin-only operations.
    # Build a single -ArgumentList string with the path values wrapped in embedded double-quotes.
    # Windows PowerShell 5.1 joins an ARRAY -ArgumentList with single spaces and does NOT quote
    # elements containing spaces, so the default install path C:\Program Files\TallyMCP (has a
    # space) would truncate -File / -InstallDir and the elevated window would error out. Mirror
    # firstrun-config.ps1's idiom (`"$path`"). -NoExit leaves the window open so the operator
    # can read the result.
    $reconfigArgs = "-ExecutionPolicy Bypass -NoProfile -NoExit -File `"$script`" -InstallDir `"$InstallDir`""
    Start-Process -FilePath 'powershell.exe' -ArgumentList $reconfigArgs -Verb RunAs
})

[void]$menu.Items.Add('-')

# Store install: nothing to restart, re-run or update by hand (see the note at the top).
if ($Script:Packaged) {
    $miOpenLogs.Text = 'Open settings folder'
    foreach ($mi in @($miServiceState, $miAgentState, $miUrlState, $miCheckUpdates, $miRestartService, $miStopService, $miRestartAgent, $miReconfigure)) {
        if ($mi) { $mi.Visible = $false }
    }
}

$miQuit = $menu.Items.Add('Quit (hide tray)')
$miQuit.Add_Click({
    $tray.Visible = $false
    $tray.Dispose()
    [System.Windows.Forms.Application]::Exit()
})

$tray.ContextMenuStrip = $menu

# ---------------------------------------------------------------------------
# Dashboard window (double-click target). Single modeless Form that mirrors
# the tray menu's status read-out + actions, plus the JINA CODE SYSTEMS brand
# and the bundled LICENSE text. Built lazily on first double-click and re-used
# on subsequent opens (so the logo bitmap is loaded once, not per-open).
#
# Wired to the existing menu items via PerformClick so the dashboard buttons
# and the right-click menu share one implementation per action.
# ---------------------------------------------------------------------------
$Dashboard       = $null     # the Form instance, or $null if never opened / disposed
$DashboardLabels = $null     # per-row hashtable { Pill; Dot; Word; Detail } of the live status widgets
$DashboardAiList = $null     # the scrolling panel inside the "AI apps" card
$script:DashboardStartTallyBtn = $null
$script:AiAppsSignature = '' # what the AI apps rows currently show, so they are rebuilt only on change
$script:AiAppsRefreshAt = [datetime]::MinValue
$script:AiAppsBusy      = $false   # an app row's Fix/Connect is running: do not rebuild the rows under it

# ---------------------------------------------------------------------------
# Dashboard skin helpers (flat/modern reskin). All best-effort: any failure degrades
# gracefully (e.g. a square pill instead of a rounded one) rather than breaking the form.
# ---------------------------------------------------------------------------

# Rounded-rectangle region for pills/dots. R is the corner radius; R = height/2 gives a full pill.
function New-RoundedRegion {
    param([int]$W, [int]$H, [int]$R)
    try {
        if ($R * 2 -gt $W) { $R = [int]($W / 2) }
        if ($R * 2 -gt $H) { $R = [int]($H / 2) }
        $d = 2 * $R
        $gp = New-Object System.Drawing.Drawing2D.GraphicsPath
        $gp.AddArc(0, 0, $d, $d, 180, 90)
        $gp.AddArc($W - $d, 0, $d, $d, 270, 90)
        $gp.AddArc($W - $d, $H - $d, $d, $d, 0, 90)
        $gp.AddArc(0, $H - $d, $d, $d, 90, 90)
        $gp.CloseFigure()
        return New-Object System.Drawing.Region $gp
    } catch { return $null }
}

# Colours for a health state: dot fill, pill background tint, pill text.
function Get-HealthPalette {
    param([string]$Health)
    switch ($Health) {
        'green' { @{ Dot = [System.Drawing.Color]::FromArgb(22,163,74);  Bg = [System.Drawing.Color]::FromArgb(220,247,233); Text = [System.Drawing.Color]::FromArgb(21,128,61) } }
        'amber' { @{ Dot = [System.Drawing.Color]::FromArgb(217,119,6);  Bg = [System.Drawing.Color]::FromArgb(254,243,199); Text = [System.Drawing.Color]::FromArgb(146,64,14) } }
        'red'   { @{ Dot = [System.Drawing.Color]::FromArgb(220,69,69);  Bg = [System.Drawing.Color]::FromArgb(254,226,226); Text = [System.Drawing.Color]::FromArgb(153,27,27) } }
        default { @{ Dot = [System.Drawing.Color]::FromArgb(156,163,175); Bg = [System.Drawing.Color]::FromArgb(243,244,246); Text = [System.Drawing.Color]::FromArgb(75,85,99) } }
    }
}

# A borderless "card": white panel with a 1px light border drawn in Paint + an optional bold header.
function New-DashCard {
    param([int]$X, [int]$Y, [int]$W, [int]$H, [System.Windows.Forms.AnchorStyles]$Anchor, [string]$Title)
    $card = New-Object System.Windows.Forms.Panel
    $card.Location  = New-Object System.Drawing.Point $X, $Y
    $card.Size      = New-Object System.Drawing.Size $W, $H
    $card.BackColor = [System.Drawing.Color]::White
    $card.Anchor    = $Anchor
    $card.Add_Paint({
        param($s, $e)
        $pen = New-Object System.Drawing.Pen ([System.Drawing.Color]::FromArgb(229,231,235))
        $e.Graphics.DrawRectangle($pen, 0, 0, $s.ClientSize.Width - 1, $s.ClientSize.Height - 1)
        $pen.Dispose()
    })
    # Redraw the whole border when the card is resized (anchored cards grow with the window),
    # otherwise the right/bottom edge can smear.
    $card.Add_Resize({ param($s, $e) $s.Invalidate() })
    if ($Title) {
        $hl = New-Object System.Windows.Forms.Label
        $hl.Text      = $Title
        $hl.Font      = New-Object System.Drawing.Font 'Segoe UI Semibold', 10
        $hl.ForeColor = [System.Drawing.Color]::FromArgb(55,65,81)
        $hl.BackColor = [System.Drawing.Color]::Transparent
        $hl.AutoSize  = $true
        $hl.Location  = New-Object System.Drawing.Point 14, 10
        $card.Controls.Add($hl)
    }
    return $card
}

# Flat button styling with brand-accent hover. Kind = 'primary' (orange) | 'danger' (red) | 'secondary'.
function Set-FlatButton {
    param($Btn, [string]$Kind = 'secondary')
    $Btn.FlatStyle = [System.Windows.Forms.FlatStyle]::Flat
    $Btn.Font      = New-Object System.Drawing.Font 'Segoe UI', 9
    $Btn.Cursor    = [System.Windows.Forms.Cursors]::Hand
    $Btn.UseVisualStyleBackColor = $false
    switch ($Kind) {
        'primary' {
            $Btn.BackColor = [System.Drawing.Color]::FromArgb(255,140,0)
            $Btn.ForeColor = [System.Drawing.Color]::White
            $Btn.FlatAppearance.BorderSize = 0
            $Btn.FlatAppearance.MouseOverBackColor = [System.Drawing.Color]::FromArgb(255,158,46)
            $Btn.FlatAppearance.MouseDownBackColor = [System.Drawing.Color]::FromArgb(230,126,0)
        }
        'danger' {
            $Btn.BackColor = [System.Drawing.Color]::White
            $Btn.ForeColor = [System.Drawing.Color]::FromArgb(185,28,28)
            $Btn.FlatAppearance.BorderColor = [System.Drawing.Color]::FromArgb(252,205,205)
            $Btn.FlatAppearance.BorderSize = 1
            $Btn.FlatAppearance.MouseOverBackColor = [System.Drawing.Color]::FromArgb(254,242,242)
        }
        default {
            $Btn.BackColor = [System.Drawing.Color]::White
            $Btn.ForeColor = [System.Drawing.Color]::FromArgb(55,65,81)
            $Btn.FlatAppearance.BorderColor = [System.Drawing.Color]::FromArgb(209,213,219)
            $Btn.FlatAppearance.BorderSize = 1
            $Btn.FlatAppearance.MouseOverBackColor = [System.Drawing.Color]::FromArgb(243,244,246)
        }
    }
}

# Update one status row: colour the pill/dot/text, size the pill to its word, slide the detail after it.
function Set-StatusRow {
    param($Row, [string]$Word, [string]$Detail, [string]$Health)
    if (-not $Row) { return }
    $pal = Get-HealthPalette $Health
    $Row.Word.Text      = $Word
    $Row.Word.ForeColor  = $pal.Text
    $Row.Pill.BackColor = $pal.Bg
    $Row.Dot.BackColor  = $pal.Dot
    $Row.Detail.Text    = $Detail
    $pillW = 26 + $Row.Word.PreferredWidth + 12
    $Row.Pill.Width = $pillW
    $rgn = New-RoundedRegion $pillW $Row.Pill.Height ([int]($Row.Pill.Height / 2))
    if ($rgn) { $Row.Pill.Region = $rgn }
    $Row.Detail.Left = $Row.Pill.Right + 10
}

function Show-Dashboard {
    if ($Dashboard -and -not $Dashboard.IsDisposed) {
        # Already open - just bring to front. Set TopMost briefly so it pops above
        # other windows even when called from a tray click that has no input focus.
        if ($Dashboard.WindowState -eq [System.Windows.Forms.FormWindowState]::Minimized) {
            $Dashboard.WindowState = [System.Windows.Forms.FormWindowState]::Normal
        }
        $Dashboard.TopMost = $true; $Dashboard.TopMost = $false
        $Dashboard.Activate()
        return
    }

    $form = New-Object System.Windows.Forms.Form
    $form.Text          = 'Claudally - Dashboard'
    $form.Size          = New-Object System.Drawing.Size 660, 720
    $form.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen
    $form.MinimumSize   = New-Object System.Drawing.Size 580, 640
    # Light-grey canvas so the white cards read as raised surfaces (modern flat look).
    $form.BackColor     = [System.Drawing.Color]::FromArgb(244, 245, 247)
    $form.Font          = New-Object System.Drawing.Font 'Segoe UI', 9
    $form.AutoScaleMode = [System.Windows.Forms.AutoScaleMode]::Dpi

    # --- Header band: Claudally logo + product name + publisher + version, with a thin orange
    #     brand rule along its bottom edge. White, anchored top, fixed height. ---
    $header = New-Object System.Windows.Forms.Panel
    $header.Dock      = [System.Windows.Forms.DockStyle]::Top
    $header.Height    = 96
    $header.BackColor = [System.Drawing.Color]::White
    $form.Controls.Add($header)

    $accent = New-Object System.Windows.Forms.Panel
    $accent.Dock      = [System.Windows.Forms.DockStyle]::Bottom
    $accent.Height    = 3
    $accent.BackColor = [System.Drawing.Color]::FromArgb(255, 140, 0)
    $header.Controls.Add($accent)

    # Prefer the Claudally brand mark; fall back to the legacy JINA logo if it isn't present.
    $logoPath = Join-Path $PSScriptRoot 'assets\claudally-logo.png'
    if (-not (Test-Path -LiteralPath $logoPath)) { $logoPath = Join-Path $PSScriptRoot 'assets\jina-logo.png' }
    if (Test-Path -LiteralPath $logoPath) {
        $pic = New-Object System.Windows.Forms.PictureBox
        $pic.SizeMode = [System.Windows.Forms.PictureBoxSizeMode]::Zoom
        $pic.Location = New-Object System.Drawing.Point 20, 16
        $pic.Size     = New-Object System.Drawing.Size 64, 64
        try { $pic.Image = [System.Drawing.Image]::FromFile($logoPath) } catch {}
        $header.Controls.Add($pic)
    }

    # The window's own icon: what the title bar and the taskbar show. Without it the taskbar shows
    # PowerShell's icon, because PowerShell is the program hosting this window. A separate taskbar
    # identity also stops Windows grouping it with the person's own PowerShell windows.
    try {
        if (-not ('ClaudallyTaskbar.Shell' -as [type])) {
            Add-Type -Namespace ClaudallyTaskbar -Name Shell -MemberDefinition '[DllImport("shell32.dll", CharSet = CharSet.Unicode)] public static extern int SetCurrentProcessExplicitAppUserModelID(string id);'
        }
        [void][ClaudallyTaskbar.Shell]::SetCurrentProcessExplicitAppUserModelID('JinaCodeSystems.Claudally')
    } catch { }
    try {
        $icoPath = Join-Path $InstallDir 'assets\tally-mcp.ico'
        if (Test-Path -LiteralPath $icoPath) {
            $form.Icon = New-Object System.Drawing.Icon $icoPath
        } elseif (Test-Path -LiteralPath $logoPath) {
            $iconBmp = New-Object System.Drawing.Bitmap ([System.Drawing.Image]::FromFile($logoPath)), 48, 48
            $form.Icon = [System.Drawing.Icon]::FromHandle($iconBmp.GetHicon())
        }
    } catch { }

    $lblProduct = New-Object System.Windows.Forms.Label
    $lblProduct.Text      = 'Claudally'
    $lblProduct.Font      = New-Object System.Drawing.Font 'Segoe UI Semibold', 18
    $lblProduct.ForeColor = [System.Drawing.Color]::FromArgb(31, 41, 55)
    $lblProduct.BackColor = [System.Drawing.Color]::Transparent
    $lblProduct.AutoSize  = $true
    $lblProduct.Location  = New-Object System.Drawing.Point 100, 18
    $header.Controls.Add($lblProduct)

    $lblPublisher = New-Object System.Windows.Forms.Label
    $lblPublisher.Text      = 'by JINA CODE SYSTEMS LLP'
    $lblPublisher.Font      = New-Object System.Drawing.Font 'Segoe UI', 9
    $lblPublisher.ForeColor = [System.Drawing.Color]::FromArgb(107, 114, 128)
    $lblPublisher.BackColor = [System.Drawing.Color]::Transparent
    $lblPublisher.AutoSize  = $true
    $lblPublisher.Location  = New-Object System.Drawing.Point 102, 52
    $header.Controls.Add($lblPublisher)

    # Read the real version rather than asserting one. This said 'v1.1.0' while package.json said
    # 0.1.0 - a version that has never existed - so the one place a customer looks to answer "what
    # am I running?" was wrong, and any support conversation starting from it started from a lie.
    $displayVersion = 'unknown'
    try {
        $pkgPath = Join-Path $InstallDir 'package.json'
        if (Test-Path -LiteralPath $pkgPath) {
            $pkgVersion = (Get-Content -LiteralPath $pkgPath -Raw | ConvertFrom-Json).version
            if ($pkgVersion) { $displayVersion = "v$pkgVersion" }
        }
    } catch { }

    $lblVersion = New-Object System.Windows.Forms.Label
    $lblVersion.Text      = $displayVersion
    $lblVersion.Font      = New-Object System.Drawing.Font 'Segoe UI', 9
    $lblVersion.ForeColor = [System.Drawing.Color]::FromArgb(156, 163, 175)
    $lblVersion.BackColor = [System.Drawing.Color]::Transparent
    $lblVersion.AutoSize  = $true
    $lblVersion.Location  = New-Object System.Drawing.Point 102, 70
    $header.Controls.Add($lblVersion)

    # --- Status card: 4 live rows (Service / Agent / Tally / Public URL), each a health "pill"
    #     (coloured dot + word) plus a plain detail string. Refreshed by Update-DashboardUi. ---
    $status = New-DashCard 16 104 600 150 ([System.Windows.Forms.AnchorStyles]::Top -bor [System.Windows.Forms.AnchorStyles]::Left -bor [System.Windows.Forms.AnchorStyles]::Right) 'Status'
    $form.Controls.Add($status)

    $labels = @{}
    $rowY = 42
    # A Store install has no GUI agent task (the server works Tally's screen itself), so that row
    # would only ever say "Not registered" in red. Leave it out there.
    $statusRows = @('Service','Agent','Tally','PublicUrl')
    if ($Script:Packaged) { $statusRows = @('Service','Tally','PublicUrl') }
    foreach ($name in $statusRows) {
        $caption = New-Object System.Windows.Forms.Label
        $caption.Text      = switch ($name) {
            'Service'   { if ($State.DeploymentMode -eq 'local') { 'Mode' } else { 'Service' } }
            'Agent'     { 'GUI agent' }
            'Tally'     { 'Tally' }
            'PublicUrl' { if ($State.DeploymentMode -eq 'local') { 'AI assistant' } else { 'Public URL' } }
        }
        $caption.Location  = New-Object System.Drawing.Point 16, ($rowY + 2)
        $caption.Size      = New-Object System.Drawing.Size 84, 18
        $caption.Font      = New-Object System.Drawing.Font 'Segoe UI Semibold', 9
        $caption.ForeColor = [System.Drawing.Color]::FromArgb(55, 65, 81)
        $caption.BackColor = [System.Drawing.Color]::Transparent
        $status.Controls.Add($caption)

        # Pill: rounded tinted badge holding the dot + status word.
        $pill = New-Object System.Windows.Forms.Panel
        $pill.Location  = New-Object System.Drawing.Point 104, ($rowY - 1)
        $pill.Size      = New-Object System.Drawing.Size 96, 22
        $pill.BackColor = [System.Drawing.Color]::FromArgb(243, 244, 246)
        $rgn0 = New-RoundedRegion 96 22 11
        if ($rgn0) { $pill.Region = $rgn0 }
        $status.Controls.Add($pill)

        $dot = New-Object System.Windows.Forms.Panel
        $dot.Location  = New-Object System.Drawing.Point 11, 7
        $dot.Size      = New-Object System.Drawing.Size 8, 8
        $dot.BackColor = [System.Drawing.Color]::FromArgb(156, 163, 175)
        $dotRgn = New-RoundedRegion 8 8 4
        if ($dotRgn) { $dot.Region = $dotRgn }
        $pill.Controls.Add($dot)

        $word = New-Object System.Windows.Forms.Label
        $word.Text      = '-'
        $word.Font      = New-Object System.Drawing.Font 'Segoe UI Semibold', 9
        $word.ForeColor = [System.Drawing.Color]::FromArgb(75, 85, 99)
        $word.BackColor = [System.Drawing.Color]::Transparent
        $word.AutoSize  = $true
        $word.Location  = New-Object System.Drawing.Point 24, 3
        $pill.Controls.Add($word)

        $detail = New-Object System.Windows.Forms.Label
        $detail.Text      = ''
        $detail.Font      = New-Object System.Drawing.Font 'Segoe UI', 9
        $detail.ForeColor = [System.Drawing.Color]::FromArgb(107, 114, 128)
        $detail.BackColor = [System.Drawing.Color]::Transparent
        $detail.AutoEllipsis = $true
        $detail.Location  = New-Object System.Drawing.Point 210, ($rowY + 2)
        $detail.Size      = New-Object System.Drawing.Size 372, 18
        $detail.Anchor    = [System.Windows.Forms.AnchorStyles]::Top -bor [System.Windows.Forms.AnchorStyles]::Left -bor [System.Windows.Forms.AnchorStyles]::Right
        $status.Controls.Add($detail)

        $labels[$name] = @{ Pill = $pill; Dot = $dot; Word = $word; Detail = $detail }
        $rowY += 27
    }

    # One-click remedy beside the Tally row (#33 #34): Start Tally / Switch on XML server / See the
    # copies. Shown only while there is something to fix; Update-DashboardUi sets its text and Tag.
    $tallyRowCtl = $labels['Tally']
    $remedyBtn = New-Object System.Windows.Forms.Button
    $remedyBtn.Size     = New-Object System.Drawing.Size 150, 24
    $remedyBtn.Location = New-Object System.Drawing.Point (600 - 14 - 150), ($tallyRowCtl.Detail.Top - 3)
    $remedyBtn.Anchor   = [System.Windows.Forms.AnchorStyles]::Top -bor [System.Windows.Forms.AnchorStyles]::Right
    $remedyBtn.Visible  = $false
    $remedyBtn.Tag      = ''
    Set-FlatButton $remedyBtn 'primary'
    $remedyBtn.Add_Click({ try { Invoke-TallyRemedy -Remedy ([string]$this.Tag) } catch { } })
    $status.Controls.Add($remedyBtn)
    $remedyBtn.BringToFront()
    $tallyRowCtl.Remedy = $remedyBtn

    # --- Actions card: 3x3 grid of flat buttons. Each .PerformClick()s the corresponding
    # right-click ToolStripMenuItem so the implementation stays in one place. ---
    # Which actions exist depends on the deployment mode. In local mode there is no service to
    # restart or stop and no public URL to copy, so offering those buttons describes a system the
    # user does not have, and 'Restart service' sitting there as the PRIMARY action is actively
    # misleading. Connecting Claude is the primary thing to do locally, so it takes that slot.
    $isLocal = ($State.DeploymentMode -eq 'local')

    $btnSpecs = @()
    if (-not $isLocal) {
        $btnSpecs += @{ Text = 'Restart service'; Kind = 'primary'; Click = { $miRestartService.PerformClick() } }
    }
    $btnSpecs += @{ Text = 'Connect your AI assistant to Tally'; Kind = $(if ($isLocal) { 'primary' } else { 'secondary' }); Click = { $miConnectClaude.PerformClick() } }
    # Store install: no agent task to restart, no installer to re-run, and the Store does the updating.
    if (-not $Script:Packaged) { $btnSpecs += @{ Text = 'Restart GUI agent';   Kind = 'secondary'; Click = { $miRestartAgent.PerformClick() } } }
    # Called directly rather than through PerformClick: these menu items are hidden while Tally is on
    # another computer, and a hidden ToolStripMenuItem ignores PerformClick.
    $btnSpecs += @{ Text = 'Start Tally';         Kind = 'secondary'; Click = { try { Start-TallyFromTray } catch { } } }
    $btnSpecs += @{ Text = 'Manage Companies...'; Kind = 'secondary'; Click = { $miManageCompanies.PerformClick() } }
    $btnSpecs += @{ Text = $(if ($Script:Packaged) { 'Open settings folder' } else { 'Open logs' }); Kind = 'secondary'; Click = { $miOpenLogs.PerformClick() } }
    if (-not $Script:Packaged) {
        $btnSpecs += @{ Text = 'Reconfigure...';      Kind = 'secondary'; Click = { $miReconfigure.PerformClick() } }
        $btnSpecs += @{ Text = 'Check for updates';   Kind = 'secondary'; Click = { $miCheckUpdates.PerformClick() } }
    }
    $btnSpecs += @{ Text = 'Assistant GUI control...'; Kind = 'secondary'; Click = { $miGuiControl.PerformClick() } }
    $btnSpecs += @{ Text = 'Show posted vouchers...'; Kind = 'secondary'; Click = { $miShowAfterPost.PerformClick() } }
    $btnSpecs += @{ Text = 'Tally on another PC...'; Kind = 'secondary'; Click = { try { Show-RemoteTallyDialog } catch { } } }
    if (-not $isLocal) {
        $btnSpecs += @{ Text = 'Copy public URL'; Kind = 'secondary'; Click = {
            if ($State.PublicUrl) {
                try { [System.Windows.Forms.Clipboard]::SetText($State.PublicUrl) } catch {}
            }
        } }
        $btnSpecs += @{ Text = 'Stop service';    Kind = 'danger';    Click = { $miStopService.PerformClick() } }
    }

    # Size the card to the rows the buttons actually need. Remote mode has thirteen actions (five
    # rows) and local ten (four), so a fixed height would clip the last row in one mode or leave a
    # band of dead white in the other.
    $btnRows      = [math]::Ceiling($btnSpecs.Count / 3)
    $actionsH     = 42 + ($btnRows * 42) + 6

    $actions = New-DashCard 16 266 600 $actionsH ([System.Windows.Forms.AnchorStyles]::Top -bor [System.Windows.Forms.AnchorStyles]::Left -bor [System.Windows.Forms.AnchorStyles]::Right) 'Actions'
    $form.Controls.Add($actions)

    # Positions are computed, not hardcoded: the button list now varies with mode, and fixed X/Y
    # would leave holes in the grid the moment an entry is dropped.
    $btnIndex = 0
    foreach ($spec in $btnSpecs) {
        $col = $btnIndex % 3
        $row = [math]::Floor($btnIndex / 3)
        $btn = New-Object System.Windows.Forms.Button
        $btn.Text     = $spec.Text
        $btn.Location = New-Object System.Drawing.Point (14 + 188 * $col), (42 + 42 * $row)
        $btn.Size     = New-Object System.Drawing.Size 182, 34
        Set-FlatButton $btn $spec.Kind
        $btn.Add_Click($spec.Click)
        $actions.Controls.Add($btn)
        # Greyed out while Tally is on another computer (#37); see Update-DashboardUi.
        if ($spec.Text -eq 'Start Tally') { $script:DashboardStartTallyBtn = $btn }
        $btnIndex++
    }

    # --- AI apps card (#38): one row per app - configured? started Tally? - with Fix / Connect.
    #     Rows are built by Update-AiAppsCard (and rebuilt only when what they say changes). ---
    $aiY = 266 + $actionsH + 12
    $aiH = 132
    $aiCard = New-DashCard 16 $aiY 600 $aiH ([System.Windows.Forms.AnchorStyles]::Top -bor [System.Windows.Forms.AnchorStyles]::Left -bor [System.Windows.Forms.AnchorStyles]::Right) 'AI apps'
    $form.Controls.Add($aiCard)
    $aiList = New-Object System.Windows.Forms.Panel
    $aiList.Location   = New-Object System.Drawing.Point 12, 34
    $aiList.Size       = New-Object System.Drawing.Size 576, ($aiH - 40)
    $aiList.Anchor     = [System.Windows.Forms.AnchorStyles]::Top -bor [System.Windows.Forms.AnchorStyles]::Left -bor [System.Windows.Forms.AnchorStyles]::Right
    $aiList.AutoScroll = $true
    $aiList.BackColor  = [System.Drawing.Color]::White
    $aiCard.Controls.Add($aiList)

    # Grow the window for the extra cards, but never past the screen: on a small screen the window
    # scrolls instead (and the License card then keeps a fixed height rather than following the
    # bottom edge, which is what lets it scroll).
    $licY  = $aiY + $aiH + 12
    $wantH = $licY + 150 + 58
    $fits  = $true
    try {
        $waH = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea.Height
        if ($waH -gt 200 -and $wantH -gt $waH) { $wantH = $waH; $fits = $false }
    } catch { }
    $form.MinimumSize = New-Object System.Drawing.Size $form.MinimumSize.Width, ([Math]::Min($wantH, $licY + 100 + 58))
    $form.Height      = $wantH
    $licH = 150
    $licAnchor = [System.Windows.Forms.AnchorStyles]::Top -bor [System.Windows.Forms.AnchorStyles]::Left -bor [System.Windows.Forms.AnchorStyles]::Right
    if ($fits) {
        $licH = [Math]::Max(100, $form.ClientSize.Height - $licY - 12)
        $licAnchor = $licAnchor -bor [System.Windows.Forms.AnchorStyles]::Bottom
    } else {
        $form.AutoScroll = $true
    }

    # --- License card: read-only viewer of the bundled LICENSE file. Anchored to all four sides
    # so the user can resize the window to read more without horizontal scroll. ---
    $licenseGroup = New-DashCard 16 $licY 600 $licH $licAnchor 'License'
    $form.Controls.Add($licenseGroup)

    $licenseBox = New-Object System.Windows.Forms.TextBox
    $licenseBox.Multiline  = $true
    $licenseBox.ReadOnly   = $true
    $licenseBox.ScrollBars = [System.Windows.Forms.ScrollBars]::Vertical
    $licenseBox.WordWrap   = $true
    $licenseBox.Font       = New-Object System.Drawing.Font 'Consolas', 9
    $licenseBox.BorderStyle = [System.Windows.Forms.BorderStyle]::None
    $licenseBox.BackColor  = [System.Drawing.Color]::FromArgb(250, 250, 250)
    $licenseBox.ForeColor  = [System.Drawing.Color]::FromArgb(75, 85, 99)
    # Sit inside the card, clear of its header label; anchored all four so it grows with the card.
    $licenseBox.Location   = New-Object System.Drawing.Point 12, 36
    $licenseBox.Size       = New-Object System.Drawing.Size 576, ($licH - 50)
    $licenseBox.Anchor     = [System.Windows.Forms.AnchorStyles]::Top -bor [System.Windows.Forms.AnchorStyles]::Bottom -bor [System.Windows.Forms.AnchorStyles]::Left -bor [System.Windows.Forms.AnchorStyles]::Right
    # The shipped LICENSE (AGPL v3) is ~34KB; default TextBox.MaxLength = 32767 chars
    # would silently truncate the closing sections of the license, which is exactly the
    # opposite of what an operator opening this dialog wants to see. 0 disables the cap.
    $licenseBox.MaxLength  = 0
    # LICENSE is copied to the install root by the installer (see tally-mcp.iss [Files]).
    $licensePath = Join-Path $InstallDir 'LICENSE'
    if (Test-Path -LiteralPath $licensePath) {
        try {
            $licenseBox.Text = (Get-Content -LiteralPath $licensePath -Raw -ErrorAction Stop)
        } catch {
            $licenseBox.Text = "Unable to read LICENSE file at $licensePath`r`n$_"
        }
    } else {
        $licenseBox.Text = "LICENSE file not found at $licensePath."
    }
    $licenseGroup.Controls.Add($licenseBox)

    # Clear the script-scoped references when the form is disposed so the next double-click
    # creates a fresh one rather than touching a dead handle. Use the script: scope explicitly
    # since the closure runs outside the Show-Dashboard function frame. The PictureBox + its
    # backing Image dispose automatically as child controls of the form.
    $form.add_FormClosed({
        $script:Dashboard = $null
        $script:DashboardLabels = $null
        $script:DashboardAiList = $null
    })

    $script:Dashboard = $form
    $script:DashboardLabels = $labels
    $script:DashboardAiList = $aiList
    $script:AiAppsSignature = ''
    $script:AiAppsRefreshAt = [datetime]::MinValue
    Update-DashboardUi  # populate immediately so it doesn't flash a row of '-' before the next poll tick
    $form.Show()
    $form.Activate()
}

function Update-DashboardUi {
    if (-not $script:Dashboard -or $script:Dashboard.IsDisposed -or -not $script:DashboardLabels) { return }

    # Service row. In local mode there is no service and never will be, so reporting "Not
    # installed" describes a fault that does not exist; report the MODE instead, which is the
    # thing the user actually wants confirmed.
    if ($State.DeploymentMode -eq 'local') {
        Set-StatusRow $script:DashboardLabels['Service'] 'On this computer' 'no service, no open port' 'green'
    } elseif ($State.Service) {
        $s = "$($State.Service.Status)"
        $sh = switch ($s) { 'Running' { 'green' } 'Stopped' { 'red' } default { 'amber' } }
        Set-StatusRow $script:DashboardLabels['Service'] $s '' $sh
    } else {
        Set-StatusRow $script:DashboardLabels['Service'] 'Not installed' '' 'gray'
    }

    # GUI agent (no such row on a Store install)
    if (-not $script:DashboardLabels.ContainsKey('Agent')) {
    } elseif ($State.AgentTask) {
        if ($State.AgentProcess) {
            $ah = if ($State.AgentTask.State -eq 'Running') { 'green' } else { 'amber' }
            Set-StatusRow $script:DashboardLabels['Agent'] "$($State.AgentTask.State)" "PID $($State.AgentProcess.ProcessId)" $ah
        } else {
            Set-StatusRow $script:DashboardLabels['Agent'] "$($State.AgentTask.State)" 'no process running' 'amber'
        }
    } else {
        Set-StatusRow $script:DashboardLabels['Agent'] 'Not registered' '' 'red'
    }

    # Tally (#33 #34 #37): closed / open but XML server off / several copies / on another computer,
    # each with its one-click remedy beside the row.
    try {
        $ti = Get-TallyStatusInfo
        $tallyRow = $script:DashboardLabels['Tally']
        Set-StatusRow $tallyRow $ti.Word $ti.Detail $ti.Health
        $rb = $tallyRow.Remedy
        if ($rb -and -not $rb.IsDisposed) {
            $rt = switch ($ti.Remedy) {
                'start-tally' { 'Start Tally' }
                'enable-xml'  { 'Switch on XML server' }
                'copies'      { 'See the copies...' }
                default       { '' }
            }
            $rb.Tag = [string]$ti.Remedy
            if ($rt) { $rb.Text = $rt }
            $rb.Visible = [bool]$rt
            # Keep the detail text clear of the button.
            $avail = $tallyRow.Detail.Parent.ClientSize.Width - 14 - $tallyRow.Detail.Left
            if ($rt) { $avail = $rb.Left - 8 - $tallyRow.Detail.Left }
            if ($avail -gt 40) { $tallyRow.Detail.Width = $avail }
        }
        $sb = $script:DashboardStartTallyBtn
        if ($sb -and -not $sb.IsDisposed) { $sb.Enabled = -not $State.TallyIsRemote }
    } catch {
        if ($State.TallyProcess) {
            Set-StatusRow $script:DashboardLabels['Tally'] 'Running' "$($State.LoadedCompany)" 'green'
        } else {
            Set-StatusRow $script:DashboardLabels['Tally'] 'Not running' '' 'gray'
        }
    }

    # Public URL row. Local mode has no public URL by design, so the row is repurposed to the
    # question that actually decides whether the product works there: is Claude pointed at us?
    if ($State.DeploymentMode -eq 'local') {
        if ($State.ClientConfigured -eq $true) {
            Set-StatusRow $script:DashboardLabels['PublicUrl'] 'Connected' 'quit and reopen your AI assistant if tools are missing' 'green'
        } elseif ($State.ClientConfigured -eq $false) {
            Set-StatusRow $script:DashboardLabels['PublicUrl'] 'Not connected' 'use Connect your AI assistant to Tally' 'amber'
        } else {
            Set-StatusRow $script:DashboardLabels['PublicUrl'] 'Unknown' 'could not read the MCP client config' 'gray'
        }
    } elseif ($null -eq $State.PublicUrlOk) {
        Set-StatusRow $script:DashboardLabels['PublicUrl'] 'Not configured' '' 'gray'
    } elseif ($State.PublicUrlOk) {
        Set-StatusRow $script:DashboardLabels['PublicUrl'] 'OK' "$($State.PublicUrl)" 'green'
    } else {
        Set-StatusRow $script:DashboardLabels['PublicUrl'] 'Unreachable' "$($State.PublicUrl)" 'red'
    }

    try { Update-AiAppsCard } catch { }
}

# The "AI apps" card (#38). Re-reads sightings and config files at most every 15 s while the dashboard
# is open, and rebuilds the rows only when what they say has changed (no flicker every poll).
function Update-AiAppsCard {
    param([switch]$Force)
    $panel = $script:DashboardAiList
    if (-not $panel -or $panel.IsDisposed) { return }
    # A row's Fix/Connect is still on the stack (its message boxes pump the timers): rebuilding now
    # would dispose the very button whose click handler is running.
    if ($script:AiAppsBusy) { return }
    if (-not $Force -and ((Get-Date) - $script:AiAppsRefreshAt).TotalSeconds -lt 15) { return }
    $script:AiAppsRefreshAt = Get-Date

    $rows = @(Get-AiAppRows -InstallRoot $Script:OwnEntryNeedle)
    $sig = (@($rows | ForEach-Object { "$($_.Key)|$($_.Text)|$($_.Action)" }) -join ';')
    if ($sig -eq $script:AiAppsSignature -and $panel.Controls.Count -gt 0) { return }
    $script:AiAppsSignature = $sig

    $panel.SuspendLayout()
    try {
        foreach ($old in @($panel.Controls)) { try { $old.Dispose() } catch { } }
        $w = $panel.ClientSize.Width
        if ($rows.Count -eq 0) {
            $none = New-Object System.Windows.Forms.Label
            $none.Text      = "No AI app on this PC is connected to Tally yet. Use 'Connect your AI assistant to Tally'."
            $none.Location  = New-Object System.Drawing.Point 2, 4
            $none.Size      = New-Object System.Drawing.Size ($w - 4), 36
            $none.ForeColor = [System.Drawing.Color]::FromArgb(107, 114, 128)
            $panel.Controls.Add($none)
            return
        }
        $y = 0
        foreach ($r in $rows) {
            $pal = Get-HealthPalette $r.Health

            $dot = New-Object System.Windows.Forms.Panel
            $dot.Location  = New-Object System.Drawing.Point 2, ($y + 9)
            $dot.Size      = New-Object System.Drawing.Size 8, 8
            $dot.BackColor = $pal.Dot
            $dotRgn = New-RoundedRegion 8 8 4
            if ($dotRgn) { $dot.Region = $dotRgn }
            $panel.Controls.Add($dot)

            $name = New-Object System.Windows.Forms.Label
            $name.Text      = [string]$r.Label
            $name.Font      = New-Object System.Drawing.Font 'Segoe UI Semibold', 9
            $name.ForeColor = [System.Drawing.Color]::FromArgb(55, 65, 81)
            $name.Location  = New-Object System.Drawing.Point 16, ($y + 4)
            $name.Size      = New-Object System.Drawing.Size 120, 20
            $name.AutoEllipsis = $true
            $panel.Controls.Add($name)

            $txt = New-Object System.Windows.Forms.Label
            $txt.Text      = [string]$r.Text
            $txt.ForeColor = $(if ($r.Health -eq 'amber') { $pal.Text } else { [System.Drawing.Color]::FromArgb(107, 114, 128) })
            $txt.Location  = New-Object System.Drawing.Point 140, ($y + 4)
            $txt.Size      = New-Object System.Drawing.Size ([Math]::Max(80, $w - 140 - 124)), 20
            $txt.AutoEllipsis = $true
            $txt.Anchor    = [System.Windows.Forms.AnchorStyles]::Top -bor [System.Windows.Forms.AnchorStyles]::Left -bor [System.Windows.Forms.AnchorStyles]::Right
            $panel.Controls.Add($txt)

            if ($r.Action) {
                $b = New-Object System.Windows.Forms.Button
                $b.Text     = $(if ($r.Action -eq 'fix') { 'Fix' } else { 'Connect' })
                $b.Size     = New-Object System.Drawing.Size 100, 24
                $b.Location = New-Object System.Drawing.Point ([Math]::Max(240, $w - 118)), ($y + 1)
                $b.Anchor   = [System.Windows.Forms.AnchorStyles]::Top -bor [System.Windows.Forms.AnchorStyles]::Right
                Set-FlatButton $b $(if ($r.Action -eq 'fix') { 'primary' } else { 'secondary' })
                # Per-row data rides on the button, never on a loop variable read after the loop.
                $b.Tag = @{ Action = $r.Action; Target = $r.Target; Label = $r.Label }
                $b.Add_Click({
                    $script:AiAppsBusy = $true
                    try { Invoke-AiAppAction -Info $this.Tag } catch { }
                    finally {
                        $script:AiAppsBusy = $false
                        $script:AiAppsRefreshAt = [datetime]::MinValue
                    }
                })
                $panel.Controls.Add($b)
            }
            $y += 28
        }
    } finally {
        $panel.ResumeLayout()
    }
}

# Double-click the tray icon -> open the dashboard (Logs is still one click away in
# the right-click menu and as a dashboard button).
$tray.add_DoubleClick({ Show-Dashboard })

# ---------------------------------------------------------------------------
# Polling timer. Drives the icon colour + menu header text from $State after
# Invoke-StatusPoll updates it. Runs on the WinForms message loop thread so
# we can safely touch UI properties from inside the handler.
# ---------------------------------------------------------------------------
function Update-TrayUi {
    $status = Get-OverallStatus
    switch ($status) {
        'green'  { $tray.Icon = $IconGreen.Icon }
        'yellow' { $tray.Icon = $IconYellow.Icon }
        'red'    { $tray.Icon = $IconRed.Icon }
        default  { $tray.Icon = $IconGray.Icon }
    }
    $miHeader.Text = "TallyMCP - $status"

    # "Reload last company" enable + dynamic text
    if ($State.LastLoadedAlias) {
        $miReloadLast.Enabled = $true
        $miReloadLast.Text    = "Reload last company: $($State.LastLoadedAlias)"
    } else {
        $miReloadLast.Enabled = $false
        $miReloadLast.Text    = 'Reload last company (none yet)'
    }

    # Toast notifications fire only on STATE TRANSITIONS so a sustained bad
    # state doesn't spam the user. Three triggers:
    #   1. Overall status degrades from green to anything non-green.
    #   2. Service was Running and is now anything else.
    #   3. Agent process was running and has now disappeared.
    # And one "all clear" trigger when we transition back to green.
    if ($State.PreviousStatus -and $State.PreviousStatus -ne $status) {
        if ($status -eq 'red') {
            $tray.ShowBalloonTip(8000, 'TallyMCP - service down', "The MCP service is not running. Tools will be unreachable.", [System.Windows.Forms.ToolTipIcon]::Error)
        } elseif ($status -eq 'yellow' -and $State.PreviousStatus -eq 'green') {
            $tray.ShowBalloonTip(6000, 'TallyMCP - degraded', "Something downstream is unhealthy. Open the dashboard to see details.", [System.Windows.Forms.ToolTipIcon]::Warning)
        } elseif ($status -eq 'green' -and $State.PreviousStatus -in @('yellow', 'red')) {
            $tray.ShowBalloonTip(4000, 'TallyMCP - healthy', "All services back up.", [System.Windows.Forms.ToolTipIcon]::Info)
        }
    }
    $serviceRunning = ($State.Service -and $State.Service.Status -eq 'Running')
    if ($State.ServiceWasRunning -and -not $serviceRunning) {
        $tray.ShowBalloonTip(8000, 'TallyMCP - service stopped', "The Windows service stopped unexpectedly. Right-click tray > Restart service.", [System.Windows.Forms.ToolTipIcon]::Error)
    }
    $agentRunning = ($State.AgentProcess -ne $null)
    if ($State.AgentWasRunning -and -not $agentRunning) {
        $tray.ShowBalloonTip(6000, 'TallyMCP - agent stopped', "The GUI agent process is no longer running. Password-protected company loading will fail until restarted.", [System.Windows.Forms.ToolTipIcon]::Warning)
    }
    # Configured-but-not-loaded is the failure that used to be silent, so it gets said out loud once.
    if ($State.ClaudeLoad -eq 'missing' -and $State.PreviousClaudeLoad -ne 'missing') {
        $script:BalloonAction = 'fix-claude'
        $tray.ShowBalloonTip(15000, 'Claude is not loading Tally',
            "Click here to fix it. Claudally will update Claude's settings and offer to restart Claude.",
            [System.Windows.Forms.ToolTipIcon]::Warning)
    }
    $miFixClaude.Visible = ($State.ClaudeLoad -in @('missing', 'restart'))
    $miFixClaude.Text = $(if ($State.ClaudeLoad -eq 'restart') { 'Restart Claude to load Tally' } else { 'Fix: Claude is not loading Tally' })
    $State.PreviousClaudeLoad = $State.ClaudeLoad
    $State.PreviousStatus    = $status
    $State.ServiceWasRunning = $serviceRunning
    $State.AgentWasRunning   = $agentRunning

    if ($State.Service) {
        $miServiceState.Text = "  Service:  $($State.Service.Status)"
    } else {
        $miServiceState.Text = "  Service:  not installed"
    }

    if ($State.AgentTask) {
        $procPart = if ($State.AgentProcess) { "PID $($State.AgentProcess.ProcessId)" } else { 'no process' }
        $miAgentState.Text = "  Agent:    $($State.AgentTask.State) ($procPart)"
    } else {
        $miAgentState.Text = "  Agent:    task not registered"
    }

    if ($State.UpdateAvailable -and $State.LatestVersion) {
        $miUpdate.Text = "Update available: $($State.LatestVersion)  -  click to download"
        $miUpdate.Visible = $true
    } else {
        $miUpdate.Visible = $false
    }

    # The status row is the only place a non-technical user will look, so make it the thing that
    # explains itself when it is unhappy. Enabled only while there is something to explain or fix:
    # closed -> start it, XML server off -> switch it on, several copies -> pick which to close,
    # another computer not answering -> what to check there.
    try {
        $ti = Get-TallyStatusInfo
        switch ($ti.Remedy) {
            'start-tally' { $miTallyState.Text = "  Tally:    closed  -  click to start it" }
            'enable-xml'  { $miTallyState.Text = "  Tally:    open, but its XML server is off  -  click to fix" }
            'copies'      { $miTallyState.Text = "  Tally:    $($State.TallyCount) copies open  -  click to choose" }
            default {
                if ($State.TallyIsRemote -and $State.TallyXmlOk -ne $true) {
                    $miTallyState.Text = "  Tally:    on $($State.TallyHost), NOT reachable  -  click for help"
                } elseif ($State.TallyIsRemote) {
                    $cmpR = if ($State.LoadedCompany) { " - $($State.LoadedCompany)" } else { '' }
                    $miTallyState.Text = "  Tally:    on $($State.TallyHost), connected$cmpR"
                } elseif ($ti.Word -eq 'Starting') {
                    $miTallyState.Text = "  Tally:    starting..."
                } else {
                    $cmp = if ($State.LoadedCompany) { " - $($State.LoadedCompany)" } else { '' }
                    $miTallyState.Text = "  Tally:    Running$cmp"
                }
            }
        }
        $miTallyState.Enabled = [bool]$ti.Remedy -or ($State.TallyIsRemote -and $State.TallyXmlOk -ne $true)
    } catch {
        $miTallyState.Enabled = ($State.TallyXmlOk -eq $false) -or ($State.TallyCount -gt 1)
    }

    # Tally-process actions mean nothing for a Tally on another computer (#37).
    $isRemoteTally = [bool]$State.TallyIsRemote
    $miLaunchTally.Visible  = -not $isRemoteTally
    $miEnableXml.Visible    = -not $isRemoteTally
    $miTallyCopies.Visible  = (-not $isRemoteTally) -and ($State.TallyCount -gt 1)
    $miLocalTally.Visible   = $isRemoteTally
    $miRemoteTally.Text     = $(if ($isRemoteTally) { "Tally is on another computer ($($State.TallyHost))..." } else { 'Tally is on another computer...' })

    if ($null -eq $State.PublicUrlOk) {
        $miUrlState.Text = "  Public URL: not configured"
    } elseif ($State.PublicUrlOk) {
        $miUrlState.Text = "  Public URL: OK"
    } else {
        $miUrlState.Text = "  Public URL: unreachable"
    }

    # NotifyIcon.Text caps at 63 chars in legacy .NET Framework (which is what PowerShell 5
    # binds against), even on Win10/11. Newer .NET Core/.NET 5+ allow 127, but we can't rely
    # on that here. Clamp to 63 to avoid the "Text length must be less than 64 characters"
    # exception that the old-style WinForms NotifyIcon throws.
    $tip = Format-Tooltip
    if ($tip.Length -gt 63) { $tip = $tip.Substring(0, 63) }
    $tray.Text = $tip
}

# ---------------------------------------------------------------------------
# Store update (#68). A Store install lives in a folder named after its version. When the Store
# updates Claudally it installs the new version in a new folder and removes the old one, but it
# does not close this tray: the tray is a PowerShell process, which Windows does not count as part
# of the package. Left alone it would go on running from a folder that no longer exists, and every
# action that reads from the install folder would fail ("Connect script not found at ...").
# So on each poll: if this script's own file has gone, find where the package lives now and start
# the tray from there, then exit. If the package is nowhere for two minutes it was uninstalled, and
# the tray exits.
# ---------------------------------------------------------------------------
$script:TrayScriptPath   = $PSCommandPath
$script:InstallGonePolls = 0
$script:TrayHandingOver  = $false

function Get-CurrentPackageDir {
    # The folder name is <Name>_<Version>_<Architecture>__<PublisherId>; the name finds the package.
    $name = ((Split-Path -Leaf $InstallDir) -split '_')[0]
    if (-not $name) { return $null }
    $found = @(Get-AppxPackage -Name $name -ErrorAction Stop | Where-Object { $_.InstallLocation }) |
        Sort-Object { [version]$_.Version } -Descending | Select-Object -First 1
    if ($found) { return ([string]$found.InstallLocation).TrimEnd('\') }
    return $null
}

function Exit-Tray {
    try { $tray.Visible = $false; $tray.Dispose() } catch { }
    [System.Windows.Forms.Application]::Exit()
}

function Invoke-InstallMovedCheck {
    if (-not $Script:Packaged -or $script:TrayHandingOver) { return }
    if (Test-Path -LiteralPath $script:TrayScriptPath) { $script:InstallGonePolls = 0; return }
    $script:InstallGonePolls++

    $newDir = $null
    try { $newDir = Get-CurrentPackageDir } catch { }
    $newScript = $null
    if ($newDir) { $newScript = Join-Path $newDir 'scripts\tray\tally-mcp-tray.ps1' }
    if (-not $newScript -or -not (Test-Path -LiteralPath $newScript)) {
        # Mid-update the old folder can be gone a moment before the new one is registered: wait.
        # Still nothing after two minutes means Claudally was uninstalled.
        $pollMs = [Math]::Max(1000, $PollIntervalSec * 1000)
        if ($script:InstallGonePolls * $pollMs -ge 120000) { $script:TrayHandingOver = $true; Exit-Tray }
        return
    }

    $dashboardOpen = $false
    try { $dashboardOpen = [bool]($script:Dashboard -and -not $script:Dashboard.IsDisposed -and $script:Dashboard.Visible) } catch { }
    $arguments = "-ExecutionPolicy Bypass -NoProfile -File `"$newScript`" -InstallDir `"$newDir`""
    if ($dashboardOpen) { $arguments += ' -ShowDashboard' }

    # The new tray refuses to start while this one holds the single-instance mutex, so let go first.
    $script:TrayHandingOver = $true
    try { $script:SingletonMutex.ReleaseMutex() } catch { }
    try {
        # Started as Claudally.exe starts it: no console is ever created, so nothing flashes. The
        # environment (CLAUDALLY_PACKAGED, CLAUDALLY_STATE_DIR) is inherited from this process.
        $psi = New-Object System.Diagnostics.ProcessStartInfo
        $psi.FileName = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
        $psi.Arguments = $arguments
        $psi.UseShellExecute = $false
        $psi.CreateNoWindow = $true
        if (Test-Path -LiteralPath $StateDir) { $psi.WorkingDirectory = $StateDir }
        $started = [System.Diagnostics.Process]::Start($psi)
        if ($started) { $started.Dispose() }
    } catch {
        # Could not start the new one: stay up, take the mutex back and try again on the next poll.
        try { [void]$script:SingletonMutex.WaitOne(0) } catch { }
        $script:TrayHandingOver = $false
        return
    }
    Exit-Tray
}

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = [Math]::Max(1000, $PollIntervalSec * 1000)
$timer.Add_Tick({
    try { Invoke-InstallMovedCheck } catch { }
    if ($script:TrayHandingOver) { return }
    Invoke-StatusPoll
    Complete-UpdateCheck
    Update-TrayUi
    Update-DashboardUi
    # At most every few minutes: offer to connect Cursor / Windsurf / LM Studio installed after us (#39).
    try { Invoke-LateInstallOffers } catch { }
})

# First poll synchronously so the icon shows real status from the moment the tray appears
# (Timer's first Tick fires AFTER Interval elapses; otherwise the icon would sit gray for
# ~5 seconds and look broken).
Invoke-StatusPoll
Update-TrayUi
$timer.Start()

# The AI-activity frame (#22) runs on its own thread with its own 200 ms timer (see
# tray-coordination.ps1 for why); the first poll above has already handed it the coordination folder.
try { Start-ActivityOverlay } catch { }

# Restart countdown (#25): a cheap file check four times a second on the UI thread. Show(), not
# ShowDialog(), so this message loop - and every other timer - keeps running while it is up.
$coordTimer = New-Object System.Windows.Forms.Timer
$coordTimer.Interval = 250
$coordTimer.Add_Tick({
    try { Update-RestartCountdown } catch { }
})
$coordTimer.Start()

# Watch for "show dashboard" requests from a second launch (the Open Dashboard shortcut). Poll the
# named event on the UI thread so Show-Dashboard runs on the WinForms message-loop thread (WinForms
# requires UI calls on that thread). WaitOne(0) is a non-blocking kernel check - cheap to poll.
$showDashTimer = New-Object System.Windows.Forms.Timer
$showDashTimer.Interval = 400
$showDashTimer.Add_Tick({
    try { if ($script:ShowDashboardSignal.WaitOne(0)) { Show-Dashboard } } catch {}
})
$showDashTimer.Start()

# First check 20s after launch: late enough that the tray is already usable and a laptop resuming
# from sleep has probably found its network. Then every 6 hours, because a tray left running for
# weeks used to check exactly once and never hear of a later release. The 24h stamp still keeps the
# actual network call to about once a day.
$updateTimer = New-Object System.Windows.Forms.Timer
$updateTimer.Interval = 20000
$updateTimer.Add_Tick({
    $updateTimer.Interval = 6 * 60 * 60 * 1000
    try { Start-UpdateCheck } catch { }
}.GetNewClosure())
$updateTimer.Start()

# Launched via the Open Dashboard shortcut while no tray was running yet -> THIS process is now the
# singleton tray, so open the dashboard immediately. (When a tray is already running, that launch
# takes the -not $ownsSingleton branch above and signals us through $ShowDashboardSignal instead.)
if ($ShowDashboard) { Show-Dashboard }

[System.Windows.Forms.Application]::Run()

# Cleanup on Application.Exit (which also ends the overlay thread's message loop; the Stop flag is
# the belt to that brace).
try { Stop-ActivityOverlay } catch { }
try { Stop-TallyReadyWatch } catch { }
try { $coordTimer.Dispose() } catch { }
$tray.Visible = $false
$tray.Dispose()
$timer.Dispose()
# Free GDI HICONs we allocated via Bitmap.GetHicon (Icon.FromHandle did not take ownership).
Dispose-StatusIcon $IconGreen
Dispose-StatusIcon $IconYellow
Dispose-StatusIcon $IconRed
Dispose-StatusIcon $IconGray
