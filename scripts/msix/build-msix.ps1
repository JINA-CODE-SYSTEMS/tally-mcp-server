<#
.SYNOPSIS
    Builds Claudally as an MSIX package for the Microsoft Store (#53).

.DESCRIPTION
    Stages a self-contained copy (compiled server, production node_modules, node.exe, the scripts the
    server calls, the claudally-mcp launcher), fills in the manifest and runs makeappx.

    The package is left UNSIGNED unless -SignPfx is given: the Store signs what it publishes. Sign
    only to install a build by hand, with a certificate whose subject equals -Publisher.

    Windows PowerShell 5.1. Keep this file ASCII.

.PARAMETER IdentityName
    Package identity name. For a Store submission: Partner Center > Product identity > Package/Identity/Name.

.PARAMETER Publisher
    Package publisher, e.g. "CN=XXXXXXXX-XXXX-XXXX-XXXX-XXXXXXXXXXXX". From the same Partner Center page.

.PARAMETER Store
    Take IdentityName, Publisher and PublisherDisplayName from packaging/msix/store-identity.json,
    the values Partner Center issued. This is the package to upload to the Store, unsigned.

.PARAMETER NodeExe
    The node.exe to bundle. By default the build downloads the Node version pinned in
    build-installer.ps1 and refuses it unless it matches the hash pinned there.
#>
param(
    [string]$IdentityName = 'JinaCode.Claudally.Dev',
    [string]$Publisher = 'CN=Claudally Dev',
    [string]$PublisherDisplayName = 'JINA CODE SYSTEMS LLP',
    [string]$Version,
    [string]$OutDir,
    [string]$NodeExe,
    [switch]$SkipBuild,
    # Use the identity Partner Center issued (packaging/msix/store-identity.json): the package to upload.
    [switch]$Store,
    [string]$SignPfx,
    [string]$SignPassword
)

$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$stage = Join-Path $repoRoot 'msix-staging'
if (-not $OutDir) { $OutDir = Join-Path $repoRoot 'dist-msix' }
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

function Invoke-Checked([string]$What, [scriptblock]$Block) {
    & $Block
    if ($LASTEXITCODE -ne 0) { throw "$What failed with exit code $LASTEXITCODE" }
}

function Find-SdkTool([string]$Name) {
    $kits = Join-Path ${env:ProgramFiles(x86)} 'Windows Kits\10\bin'
    $found = Get-ChildItem -Path $kits -Filter $Name -Recurse -ErrorAction SilentlyContinue |
        Where-Object { $_.FullName -match '\\10\.[0-9.]+\\x64\\' } |
        Sort-Object { [version]($_.FullName -replace '^.*\\(10\.[0-9.]+)\\x64\\.*$', '$1') } -Descending |
        Select-Object -First 1
    if (-not $found) { throw "$Name not found under $kits. Install the Windows SDK." }
    return $found.FullName
}

if ($Store) {
    $identity = Get-Content -LiteralPath (Join-Path $repoRoot 'packaging\msix\store-identity.json') -Raw | ConvertFrom-Json
    $IdentityName = $identity.identityName
    $Publisher = $identity.publisher
    $PublisherDisplayName = $identity.publisherDisplayName
    Write-Host "Store identity: $IdentityName / $Publisher" -ForegroundColor Cyan
}

$pkg = Get-Content -LiteralPath (Join-Path $repoRoot 'package.json') -Raw | ConvertFrom-Json
if (-not $Version) { $Version = "$($pkg.version).0" }
if ($Version -notmatch '^\d+\.\d+\.\d+\.\d+$') { throw "Version must have four numeric parts (got '$Version'). The Store requires the last one to be 0." }

Push-Location $repoRoot
try {
    if (-not $SkipBuild) {
        Write-Host '==> npm ci + build' -ForegroundColor Cyan
        Invoke-Checked 'npm ci' { npm ci --ignore-scripts }
        Invoke-Checked 'npm run build' { npm run build }
    }
    if (-not (Test-Path -LiteralPath (Join-Path $repoRoot 'dist\index.mjs'))) { throw 'dist\index.mjs is missing: build first, or drop -SkipBuild.' }

    Write-Host "==> Staging in $stage" -ForegroundColor Cyan
    if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force }
    New-Item -ItemType Directory -Path $stage -Force | Out-Null

    Copy-Item -Path (Join-Path $repoRoot 'dist') -Destination $stage -Recurse
    # Tests and their helpers are not part of the product.
    Get-ChildItem -Path (Join-Path $stage 'dist') -Recurse -File |
        Where-Object { $_.Name -like '*.test.mjs' -or $_.Name -like '*.test.mjs.map' -or $_.Name -like 'testkit-*' } |
        Remove-Item -Force
    foreach ($dir in @('pull', 'push')) { Copy-Item -Path (Join-Path $repoRoot $dir) -Destination $stage -Recurse }
    foreach ($file in @('package.json', 'package-lock.json', 'LICENSE')) { Copy-Item -LiteralPath (Join-Path $repoRoot $file) -Destination $stage }

    # Production dependencies only, installed fresh so the working tree's node_modules is untouched.
    Push-Location $stage
    try { Invoke-Checked 'npm ci --omit=dev' { npm ci --omit=dev --ignore-scripts --no-audit --no-fund } } finally { Pop-Location }

    # The scripts the server itself runs (resolveScriptPath in src/mcp.mts).
    $stageScripts = Join-Path $stage 'scripts'
    New-Item -ItemType Directory -Path $stageScripts -Force | Out-Null
    foreach ($file in @('tally-gui-agent-v2.ps1', 'dpapi-helper.ps1', 'TallyUI.cs')) { Copy-Item -LiteralPath (Join-Path $repoRoot "scripts\$file") -Destination $stageScripts }

    # The tray, and the two installer scripts it runs (connect an AI app, show connection details).
    # firstrun-config.ps1 and the rest of scripts\installer are the classic installer's and stay out.
    Copy-Item -Path (Join-Path $repoRoot 'scripts\tray') -Destination $stageScripts -Recurse
    New-Item -ItemType Directory -Path (Join-Path $stageScripts 'installer') -Force | Out-Null
    foreach ($file in @('connect-client.ps1', 'connection-details.ps1')) { Copy-Item -LiteralPath (Join-Path $repoRoot "scripts\installer\$file") -Destination (Join-Path $stageScripts 'installer') }

    $csc = 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe'
    if (-not (Test-Path -LiteralPath $csc)) { throw "csc.exe not found at $csc" }
    Write-Host '==> Compiling TallyUI.dll, ClaudallyMcp.exe and Claudally.exe' -ForegroundColor Cyan
    Invoke-Checked 'TallyUI.dll compile' { & $csc /nologo /target:library /reference:System.Drawing.dll "/out:$(Join-Path $stageScripts 'TallyUI.dll')" (Join-Path $repoRoot 'scripts\TallyUI.cs') }
    Invoke-Checked 'ClaudallyMcp.exe compile' { & $csc /nologo /target:exe /platform:x64 /optimize+ "/out:$(Join-Path $stage 'ClaudallyMcp.exe')" (Join-Path $repoRoot 'packaging\msix\ClaudallyMcp.cs') }

    # The tray launcher is a windowed program (winexe): it has no console, so none can flash.
    $icon = Join-Path $repoRoot 'scripts\installer\assets\tally-mcp.ico'
    Invoke-Checked 'Claudally.exe compile' { & $csc /nologo /target:winexe /platform:x64 /optimize+ "/win32icon:$icon" "/out:$(Join-Path $stage 'Claudally.exe')" (Join-Path $repoRoot 'packaging\msix\Claudally.cs') }
    Copy-Item -LiteralPath (Join-Path $stage 'Claudally.exe') -Destination (Join-Path $stage 'ClaudallyStartup.exe')

    if (-not $NodeExe) {
        # Bundle the same pinned Node the classic installer ships. The version and hash are read from
        # build-installer.ps1, so there is one pin to bump; the download is refused on any mismatch.
        $pinSource = Get-Content -LiteralPath (Join-Path $repoRoot 'scripts\installer\build-installer.ps1') -Raw
        if ($pinSource -notmatch "\`$NodeVersion\s*=\s*'([0-9.]+)'") { throw 'Could not read $NodeVersion from build-installer.ps1' }
        $pinVersion = $Matches[1]
        if ($pinSource -notmatch "\`$NodeExeSha256\s*=\s*'([0-9a-fA-F]{64})'") { throw 'Could not read $NodeExeSha256 from build-installer.ps1' }
        $pinSha = $Matches[1]
        $cacheDir = Join-Path $repoRoot 'msix-staging-cache'
        New-Item -ItemType Directory -Path $cacheDir -Force | Out-Null
        $NodeExe = Join-Path $cacheDir "node-v$pinVersion-win-x64.exe"
        if (-not (Test-Path -LiteralPath $NodeExe) -or (Get-FileHash -LiteralPath $NodeExe -Algorithm SHA256).Hash -ne $pinSha) {
            Write-Host "==> Downloading pinned Node.js v$pinVersion" -ForegroundColor Cyan
            [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
            Invoke-WebRequest -Uri "https://nodejs.org/dist/v$pinVersion/win-x64/node.exe" -OutFile $NodeExe -UseBasicParsing
        }
        $actual = (Get-FileHash -LiteralPath $NodeExe -Algorithm SHA256).Hash
        if ($actual -ne $pinSha) {
            Remove-Item -LiteralPath $NodeExe -Force
            throw "node.exe v$pinVersion does not match the pinned hash (expected $pinSha, got $actual)."
        }
        Write-Host "    node.exe v$pinVersion matches the pinned hash" -ForegroundColor Green
    }
    # node-portable\node.exe: the same place the classic installer puts it, so every script agrees.
    New-Item -ItemType Directory -Path (Join-Path $stage 'node-portable') -Force | Out-Null
    Copy-Item -LiteralPath $NodeExe -Destination (Join-Path $stage 'node-portable\node.exe')

    Write-Host '==> Logos' -ForegroundColor Cyan
    Add-Type -AssemblyName System.Drawing
    $assets = Join-Path $stage 'assets'
    New-Item -ItemType Directory -Path $assets -Force | Out-Null
    # The dashboard window's icon (title bar and taskbar), in the same place the installer puts it.
    Copy-Item -LiteralPath (Join-Path $repoRoot 'scripts\installer\assets\tally-mcp.ico') -Destination $assets
    $source = [System.Drawing.Image]::FromFile((Join-Path $repoRoot 'scripts\tray\assets\claudally-logo.png'))
    try {
        foreach ($logo in @(@('StoreLogo', 50), @('Square44x44Logo', 44), @('Square150x150Logo', 150))) {
            $bmp = New-Object System.Drawing.Bitmap($logo[1], $logo[1])
            $g = [System.Drawing.Graphics]::FromImage($bmp)
            $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
            $g.DrawImage($source, 0, 0, $logo[1], $logo[1])
            $g.Dispose()
            $bmp.Save((Join-Path $assets "$($logo[0]).png"), [System.Drawing.Imaging.ImageFormat]::Png)
            $bmp.Dispose()
        }
    } finally { $source.Dispose() }

    Write-Host '==> Manifest' -ForegroundColor Cyan
    $xmlEscape = { param($s) [System.Security.SecurityElement]::Escape($s) }
    $manifest = [System.IO.File]::ReadAllText((Join-Path $repoRoot 'packaging\msix\AppxManifest.template.xml'))
    $manifest = $manifest.Replace('__IDENTITY_NAME__', (& $xmlEscape $IdentityName)).Replace('__PUBLISHER__', (& $xmlEscape $Publisher)).Replace('__PUBLISHER_DISPLAY_NAME__', (& $xmlEscape $PublisherDisplayName)).Replace('__VERSION__', $Version)
    [System.IO.File]::WriteAllText((Join-Path $stage 'AppxManifest.xml'), $manifest, $Utf8NoBom)

    New-Item -ItemType Directory -Path $OutDir -Force | Out-Null
    $msix = Join-Path $OutDir "Claudally-$Version$(if ($Store) { '-store' }).msix"
    $makeappx = Find-SdkTool 'makeappx.exe'
    Write-Host "==> makeappx ($makeappx)" -ForegroundColor Cyan
    Invoke-Checked 'makeappx pack' { & $makeappx pack /d $stage /p $msix /o | Select-Object -Last 12 | ForEach-Object { Write-Host $_ } }

    if ($SignPfx) {
        $signtool = Find-SdkTool 'signtool.exe'
        Write-Host '==> signtool' -ForegroundColor Cyan
        Invoke-Checked 'signtool sign' { & $signtool sign /fd SHA256 /f $SignPfx /p $SignPassword $msix }
    }

    $size = [Math]::Round((Get-Item -LiteralPath $msix).Length / 1MB, 1)
    Write-Host "Built $msix ($size MB)$(if (-not $SignPfx) { ' - unsigned' })" -ForegroundColor Green
} finally { Pop-Location }
