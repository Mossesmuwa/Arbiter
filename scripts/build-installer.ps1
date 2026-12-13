#Requires -Version 5.1
<#
.SYNOPSIS
    Build dist\ArbiterSetup-0.1.0.exe (Inno Setup, then IExpress fallback).

.DESCRIPTION
    Stages the runtime payload in installer\payload\, then:
      1. Uses Inno Setup (ISCC.exe) when available.
      2. Otherwise builds a self-extracting IExpress package that runs install.cmd.
      3. If neither tool can produce an EXE, writes a ZIP + install.cmd and
         prints exact instructions.
    Nothing is claimed as built unless the output file exists afterwards.

.PARAMETER Version
    Product version. Defaults to 0.1.0.

.PARAMETER SkipPayload
    Reuse an existing installer\payload\ directory.

.PARAMETER DryRun
    Validate sources and report the tools/paths that would be used. No writes.
#>
[CmdletBinding()]
param(
    [string]$Version = '0.1.0',
    [switch]$SkipPayload,
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

$root = Split-Path -Parent $PSScriptRoot
$installerDir = Join-Path $root 'installer'
$payloadDir = Join-Path $installerDir 'payload'
$distDir = Join-Path $root 'dist'
$issPath = Join-Path $installerDir 'arbiter.iss'
$setupExe = Join-Path $distDir "ArbiterSetup-$Version.exe"
$setupZip = Join-Path $distDir "ArbiterSetup-$Version.zip"

function Write-Step {
    param([string]$Message)
    Write-Host ''
    Write-Host "== $Message" -ForegroundColor Cyan
}

function Write-Detail {
    param([string]$Message)
    Write-Host "   $Message"
}

function Write-Plan {
    param([string]$Message)
    Write-Host "   [dry-run] $Message" -ForegroundColor Yellow
}

function Write-Warn {
    param([string]$Message)
    Write-Host "   WARNING: $Message" -ForegroundColor Yellow
}

function Copy-Tree {
    param([string]$Source, [string]$Destination)
    if (-not (Test-Path -LiteralPath $Source -PathType Container)) { return }
    New-Item -ItemType Directory -Force -Path $Destination | Out-Null
    foreach ($child in @(Get-ChildItem -LiteralPath $Source -Force)) {
        Copy-Item -LiteralPath $child.FullName -Destination $Destination -Recurse -Force
    }
}

function Copy-ProductionDependencies {
    param([string]$SourceRoot, [string]$TargetRoot)
    $source = Join-Path $SourceRoot 'node_modules'
    if (-not (Test-Path -LiteralPath $source -PathType Container)) { return 0 }

    $target = Join-Path $TargetRoot 'node_modules'
    New-Item -ItemType Directory -Force -Path $target | Out-Null
    $sourcePrefix = $source.TrimEnd('\') + '\'

    $npm = Get-Command npm.cmd -ErrorAction SilentlyContinue
    $packagePaths = New-Object System.Collections.Generic.List[string]
    if ($npm) {
        try {
            Push-Location $SourceRoot
            $lines = & $npm.Source ls --omit=dev --parseable --all --silent 2>$null
        }
        catch {
            $lines = @()
        }
        finally {
            Pop-Location
        }
        foreach ($line in @($lines)) {
            if ($null -eq $line) { continue }
            $text = ([string]$line).Trim()
            if ($text.StartsWith($sourcePrefix, [System.StringComparison]::OrdinalIgnoreCase) -and (Test-Path -LiteralPath $text -PathType Container)) {
                $packagePaths.Add($text)
            }
        }
    }

    if ($packagePaths.Count -eq 0) {
        Copy-Tree -Source $source -Destination $target
        return -1
    }

    $copied = New-Object System.Collections.Generic.List[string]
    foreach ($packagePath in @($packagePaths | Sort-Object -Unique | Sort-Object { $_.Length })) {
        $covered = $false
        foreach ($existing in $copied) {
            if ($packagePath.StartsWith($existing + '\', [System.StringComparison]::OrdinalIgnoreCase)) {
                $covered = $true
                break
            }
        }
        if ($covered) { continue }

        $relative = $packagePath.Substring($sourcePrefix.Length).Trim('\')
        if ([string]::IsNullOrWhiteSpace($relative)) { continue }
        Copy-Tree -Source $packagePath -Destination (Join-Path $target $relative)
        $copied.Add($packagePath)
    }
    return $copied.Count
}

function New-FolderZip {
    param([string]$SourceDirectory, [string]$DestinationZip)
    if (Test-Path -LiteralPath $DestinationZip) { Remove-Item -LiteralPath $DestinationZip -Force }
    [System.IO.Compression.ZipFile]::CreateFromDirectory(
        $SourceDirectory,
        $DestinationZip,
        [System.IO.Compression.CompressionLevel]::Optimal,
        $false
    )
}

function Stage-Payload {
    Write-Step 'Staging payload'
    if ($SkipPayload) {
        Write-Detail 'Skipping staging (-SkipPayload); using existing payload.'
        # A reused payload must still be complete AND current. Reusing an old
        # payload used to ship stale install.ps1/uninstall.ps1 logic silently,
        # so check every file the staging step would produce and warn when the
        # staged launchers no longer match scripts\.
        $expected = @(
            'src\index.js',
            'package.json',
            'dist\arbiter-extension.xpi',
            'OpenControlPanel.vbs',
            'stop-service.ps1',
            'scripts\install.ps1',
            'scripts\uninstall.ps1',
            'scripts\start-background.js',
            'scripts\launch-hidden.vbs'
        )
        foreach ($item in $expected) {
            if (-not (Test-Path -LiteralPath (Join-Path $payloadDir $item) -PathType Leaf)) {
                throw "installer\payload is missing $item; run without -SkipPayload so it is staged."
            }
        }
        $staleCount = 0
        foreach ($name in @('install.ps1', 'uninstall.ps1', 'start-background.js', 'launch-hidden.vbs')) {
            $repoFile = Join-Path $root ('scripts\' + $name)
            $stagedFile = Join-Path $payloadDir ('scripts\' + $name)
            if ((Test-Path -LiteralPath $repoFile -PathType Leaf) -and
                ((Get-FileHash -LiteralPath $repoFile -Algorithm SHA256).Hash -ne (Get-FileHash -LiteralPath $stagedFile -Algorithm SHA256).Hash)) {
                Write-Warn "installer\payload\scripts\$name differs from scripts\$name; this build would ship stale installer logic."
                $staleCount++
            }
        }
        if ($staleCount -gt 0) {
            Write-Warn 'Re-run without -SkipPayload (or stage the payload again) before shipping this artifact.'
        }
        return
    }

    foreach ($required in @('src\index.js', 'package.json')) {
        if (-not (Test-Path -LiteralPath (Join-Path $root $required))) {
            throw "Cannot stage payload: $required is missing. The app sources must exist before building the installer."
        }
    }

    if ($DryRun) {
        Write-Plan "Recreate $payloadDir"
    }
    else {
        if (Test-Path -LiteralPath $payloadDir) {
            Remove-Item -LiteralPath $payloadDir -Recurse -Force
        }
        New-Item -ItemType Directory -Force -Path $payloadDir | Out-Null
    }

    $directories = @('src', 'public', 'extension', 'docs')
    foreach ($directory in $directories) {
        $source = Join-Path $root $directory
        if (-not (Test-Path -LiteralPath $source -PathType Container)) {
            Write-Warn "Optional payload directory not present: $directory"
            continue
        }
        if ($DryRun) {
            Write-Plan "Copy $directory\ -> payload\$directory\"
        }
        else {
            Copy-Tree -Source $source -Destination (Join-Path $payloadDir $directory)
        }
    }

    foreach ($file in @('package.json')) {
        $source = Join-Path $root $file
        if (-not (Test-Path -LiteralPath $source -PathType Leaf)) { continue }
        if ($DryRun) { Write-Plan "Copy $file" }
        else { Copy-Item -LiteralPath $source -Destination (Join-Path $payloadDir $file) -Force }
    }

    $scriptFiles = @('install.ps1', 'uninstall.ps1', 'start-background.js', 'launch-hidden.vbs')
    $scriptTarget = Join-Path $payloadDir 'scripts'
    if (-not $DryRun) { New-Item -ItemType Directory -Force -Path $scriptTarget | Out-Null }
    foreach ($name in $scriptFiles) {
        $source = Join-Path $root ('scripts\' + $name)
        if (-not (Test-Path -LiteralPath $source -PathType Leaf)) { throw "Missing script: $source" }
        if ($DryRun) { Write-Plan "Copy scripts\$name" }
        else { Copy-Item -LiteralPath $source -Destination (Join-Path $scriptTarget $name) -Force }
    }

    foreach ($asset in @(
        @{ Source = 'installer\assets\OpenControlPanel.vbs'; Target = 'OpenControlPanel.vbs' },
        @{ Source = 'installer\assets\stop-service.ps1'; Target = 'stop-service.ps1' }
    )) {
        $source = Join-Path $root $asset.Source
        if (-not (Test-Path -LiteralPath $source -PathType Leaf)) { throw "Missing installer asset: $source" }
        if ($DryRun) { Write-Plan "Copy $($asset.Source) -> payload\$($asset.Target)" }
        else { Copy-Item -LiteralPath $source -Destination (Join-Path $payloadDir $asset.Target) -Force }
    }

    # The installed service serves dist\arbiter-extension.xpi from the app
    # root (/download/extension.xpi), so build it fresh here: copying
    # whatever stale XPI happens to be in dist\ would ship outdated
    # extension code (this happened: the repo XPI lagged the sources).
    $xpiSource = Join-Path $root 'dist\arbiter-extension.xpi'
    if ($DryRun) {
        Write-Plan 'Build dist\arbiter-extension.xpi with scripts\build-extension.ps1 and copy to payload\dist\'
    }
    else {
        $windowsPowerShell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
        $buildExtension = Join-Path $root 'scripts\build-extension.ps1'
        if (-not (Test-Path -LiteralPath $buildExtension -PathType Leaf)) { throw "Missing extension build script: $buildExtension" }
        & $windowsPowerShell -NoProfile -ExecutionPolicy Bypass -File $buildExtension
        if ($LASTEXITCODE -ne 0) { throw "Extension build failed with exit code $LASTEXITCODE; refusing to stage an installer without a fresh XPI." }
        if (-not (Test-Path -LiteralPath $xpiSource -PathType Leaf)) { throw "Extension build did not produce $xpiSource" }
        $payloadDist = Join-Path $payloadDir 'dist'
        New-Item -ItemType Directory -Force -Path $payloadDist | Out-Null
        Copy-Item -LiteralPath $xpiSource -Destination (Join-Path $payloadDist 'arbiter-extension.xpi') -Force
        Write-Detail 'Built and staged dist\arbiter-extension.xpi'
    }

    if ($DryRun) {
        Write-Plan 'Copy production node_modules'
    }
    else {
        $count = Copy-ProductionDependencies -SourceRoot $root -TargetRoot $payloadDir
        if ($count -eq -1) { Write-Detail 'Copied node_modules (npm unavailable; full tree).' }
        else { Write-Detail "Copied $count production dependency package(s)." }
    }
}

function Find-Iscc {
    $command = Get-Command ISCC.exe -ErrorAction SilentlyContinue
    if ($command) { return $command.Source }
    $candidates = @(
        (Join-Path ${env:ProgramFiles(x86)} 'Inno Setup 6\ISCC.exe'),
        (Join-Path $env:ProgramFiles 'Inno Setup 6\ISCC.exe'),
        (Join-Path $env:LOCALAPPDATA 'Programs\Inno Setup 6\ISCC.exe'),
        (Join-Path ${env:ProgramFiles(x86)} 'Inno Setup 5\ISCC.exe')
    )
    foreach ($candidate in $candidates) {
        if ($candidate -and (Test-Path -LiteralPath $candidate -PathType Leaf)) { return $candidate }
    }
    return $null
}

function Find-IExpress {
    $candidate = Join-Path $env:SystemRoot 'System32\iexpress.exe'
    if (Test-Path -LiteralPath $candidate -PathType Leaf) { return $candidate }
    return $null
}

function Build-WithInno {
    param([string]$Iscc)
    Write-Step 'Building EXE with Inno Setup'
    if ($DryRun) {
        Write-Plan "$Iscc /Qp /DMyAppVersion=$Version `"$issPath`""
        return $null
    }
    if (Test-Path -LiteralPath $setupExe) { Remove-Item -LiteralPath $setupExe -Force }
    $arguments = @('/Qp', "/DMyAppVersion=$Version", $issPath)
    $process = Start-Process -FilePath $Iscc -ArgumentList $arguments -Wait -PassThru -NoNewWindow
    if ($process.ExitCode -ne 0) {
        Write-Warn "ISCC exited with code $($process.ExitCode)."
        return $null
    }
    if (Test-Path -LiteralPath $setupExe -PathType Leaf) {
        Write-Detail "Built $setupExe"
        return $setupExe
    }
    Write-Warn "ISCC succeeded but $setupExe was not found."
    return $null
}

function New-IExpressStaging {
    param([string]$StageDir)
    if (Test-Path -LiteralPath $StageDir) { Remove-Item -LiteralPath $StageDir -Recurse -Force }
    New-Item -ItemType Directory -Force -Path $StageDir | Out-Null

    Copy-Item -LiteralPath (Join-Path $installerDir 'install.cmd') -Destination (Join-Path $StageDir 'install.cmd') -Force
    New-FolderZip -SourceDirectory $payloadDir -DestinationZip (Join-Path $StageDir 'payload.zip')

    $readme = @(
        'Arbiter - Human-approved execution for AI.',
        '',
        'This self-extracting package installs Arbiter for the current Windows user.',
        'If this file was extracted manually:',
        '  1. Keep install.cmd and payload.zip in the same folder.',
        '  2. Double-click install.cmd.',
        '',
        'The installer does not require administrator rights.',
        'Uninstall from Settings > Apps, or from the Start Menu shortcut.'
    ) -join "`r`n"
    [System.IO.File]::WriteAllText((Join-Path $StageDir 'README-INSTALL.txt'), $readme + "`r`n", (New-Object System.Text.UTF8Encoding($false)))
}

function Build-WithIExpress {
    param([string]$IExpress)
    Write-Step 'Building EXE with IExpress'
    $stageDir = Join-Path ([System.IO.Path]::GetTempPath()) ('arbiter-iexpress-' + [guid]::NewGuid().ToString('N'))
    try {
        if ($DryRun) {
            Write-Plan "Stage install.cmd + payload.zip in $stageDir"
            Write-Plan "$IExpress /N /Q <sed>"
            Write-Plan "Target: $setupExe"
            return $null
        }

        New-IExpressStaging -StageDir $stageDir
        $sedPath = Join-Path $stageDir 'arbiter.sed'
        $source0 = $stageDir.TrimEnd('\') + '\'
        $fileNames = @('install.cmd', 'payload.zip', 'README-INSTALL.txt')
        $sedLines = New-Object System.Collections.Generic.List[string]
        $sedLines.Add('[Version]')
        $sedLines.Add('Class=IEXPRESS')
        $sedLines.Add('SEDVersion=3')
        $sedLines.Add('[Options]')
        $sedLines.Add('PackagePurpose=InstallApp')
        $sedLines.Add('ShowInstallProgramWindow=1')
        $sedLines.Add('HideExtractAnimation=1')
        $sedLines.Add('UseLongFileName=1')
        $sedLines.Add('InsideCompressed=0')
        $sedLines.Add('CAB_FixedSize=0')
        $sedLines.Add('CAB_ResvCodeSigning=0')
        $sedLines.Add('RebootMode=N')
        $sedLines.Add('InstallPrompt=')
        $sedLines.Add('DisplayLicense=')
        $sedLines.Add('FinishMessage=')
        $sedLines.Add('TargetName=' + $setupExe)
        $sedLines.Add('FriendlyName=Arbiter Setup ' + $Version)
        $sedLines.Add('AppLaunched=install.cmd')
        $sedLines.Add('PostInstallCmd=<None>')
        $sedLines.Add('AdminQuietInstCmd=')
        $sedLines.Add('UserQuietInstCmd=')
        $sedLines.Add('SourceFiles=SourceFiles')
        $sedLines.Add('[Strings]')
        for ($i = 0; $i -lt $fileNames.Count; $i++) {
            $sedLines.Add("FILE$i=$($fileNames[$i])")
        }
        $sedLines.Add('[SourceFiles]')
        $sedLines.Add('SourceFiles0=' + $source0)
        $sedLines.Add('[SourceFiles0]')
        for ($i = 0; $i -lt $fileNames.Count; $i++) {
            $sedLines.Add("%FILE$i%=")
        }
        [System.IO.File]::WriteAllText($sedPath, (($sedLines -join "`r`n") + "`r`n"), [System.Text.Encoding]::ASCII)

        if (Test-Path -LiteralPath $setupExe) { Remove-Item -LiteralPath $setupExe -Force }
        $process = Start-Process -FilePath $IExpress -ArgumentList @('/N', '/Q', $sedPath) -Wait -PassThru -WindowStyle Hidden
        if ($process.ExitCode -ne 0) {
            Write-Warn "IExpress exited with code $($process.ExitCode)."
        }
        if (Test-Path -LiteralPath $setupExe -PathType Leaf) {
            Write-Detail "Built $setupExe"
            return $setupExe
        }
        Write-Warn "IExpress did not produce $setupExe."
        if (Test-Path -LiteralPath $setupExe) { Remove-Item -LiteralPath $setupExe -Force -ErrorAction SilentlyContinue }
        return $null
    }
    finally {
        if (-not $DryRun -and (Test-Path -LiteralPath $stageDir)) {
            Remove-Item -LiteralPath $stageDir -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}

function Build-ZipFallback {
    Write-Step 'Building ZIP fallback package'
    if ($DryRun) {
        Write-Plan "Only if the EXE build above fails: create $setupZip with install.cmd, payload.zip, README-INSTALL.txt"
        return $null
    }
    $stageDir = Join-Path ([System.IO.Path]::GetTempPath()) ('arbiter-zip-' + [guid]::NewGuid().ToString('N'))
    try {
        New-IExpressStaging -StageDir $stageDir
        if (Test-Path -LiteralPath $setupZip) { Remove-Item -LiteralPath $setupZip -Force }
        New-FolderZip -SourceDirectory $stageDir -DestinationZip $setupZip
        Write-Detail "Built $setupZip"
        return $setupZip
    }
    finally {
        if (Test-Path -LiteralPath $stageDir) {
            Remove-Item -LiteralPath $stageDir -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}

# ---------------------------------------------------------------- main -------

Write-Host ''
Write-Host "Arbiter installer build $Version" -ForegroundColor Green

Stage-Payload

Write-Step 'Detecting packaging tools'
$iscc = Find-Iscc
$iexpress = Find-IExpress
if ($iscc) { Write-Detail "Inno Setup: $iscc" } else { Write-Detail 'Inno Setup: not found' }
if ($iexpress) { Write-Detail "IExpress:   $iexpress" } else { Write-Detail 'IExpress:   not found' }
Write-Detail "Target EXE: $setupExe"

if (-not $DryRun) {
    if (-not (Test-Path -LiteralPath $distDir -PathType Container)) {
        New-Item -ItemType Directory -Force -Path $distDir | Out-Null
    }
}

$artifact = $null
if ($DryRun) {
    if ($iscc -and (Test-Path -LiteralPath $issPath -PathType Leaf)) {
        $null = Build-WithInno -Iscc $iscc
    }
    if ($iexpress) {
        $null = Build-WithIExpress -IExpress $iexpress
    }
    $null = Build-ZipFallback

    Write-Step 'Result'
    Write-Host 'Dry run complete. No artifacts were written.' -ForegroundColor Yellow
    exit 0
}

if ($iscc -and (Test-Path -LiteralPath $issPath -PathType Leaf)) {
    $artifact = Build-WithInno -Iscc $iscc
    if (-not $artifact) { Write-Warn 'Falling back to the next packaging method.' }
}

if (-not $artifact -and $iexpress) {
    $artifact = Build-WithIExpress -IExpress $iexpress
    if (-not $artifact) { Write-Warn 'Falling back to a ZIP package.' }
}

if (-not $artifact) {
    $artifact = Build-ZipFallback
}

Write-Step 'Result'

if ($artifact) {
    $size = [math]::Round((Get-Item -LiteralPath $artifact).Length / 1MB, 2)
    Write-Host "Built: $artifact ($size MB)" -ForegroundColor Green
    if ($artifact.EndsWith('.zip', [System.StringComparison]::OrdinalIgnoreCase)) {
        Write-Host ''
        Write-Host 'A self-extracting EXE could not be produced on this machine.' -ForegroundColor Yellow
        Write-Host 'To install Arbiter:' -ForegroundColor Cyan
        Write-Host "  1. Extract $artifact to a folder."
        Write-Host '  2. Run install.cmd.'
        Write-Host 'The package installs per-user and creates an uninstall entry.'
    }
    exit 0
}

Write-Host 'No installer artifact was produced.' -ForegroundColor Red
Write-Host 'Install Inno Setup 6 (https://jrsoftware.org/isinfo.php) and re-run this script.' -ForegroundColor Yellow
exit 1
