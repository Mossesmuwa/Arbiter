#Requires -Version 5.1
<#
.SYNOPSIS
    Per-user installer for Arbiter - human-approved execution for AI.

.DESCRIPTION
    Copies the application payload, installs hidden launch scripts, registers
    optional startup, creates shortcuts, registers an uninstall entry and
    starts the local service. No administrator rights are required.

.PARAMETER InstallDir
    Target directory. Defaults to %LOCALAPPDATA%\Programs\Arbiter.

.PARAMETER DataDir
    Data directory for config, token, history, logs and the PID file.
    Defaults to %USERPROFILE%\.arbiter, or ARBITER_HOME when that is set.

.PARAMETER Port
    Loopback port for the local service. Defaults to 17373, or ARBITER_PORT
    when that is set.

.PARAMETER NoStartup
    Do not add the HKCU Run entry.

.PARAMETER NoStart
    Do not start the service after installing.

.PARAMETER DryRun
    Print every action without writing files, registry values or shortcuts.

.PARAMETER Force
    Allow installing over a non-empty directory that does not look like an
    existing Arbiter installation.

.PARAMETER SkipCopy
    Internal switch used by the EXE installer: files are already in place.

.PARAMETER SkipShortcuts
    Internal switch used by the EXE installer: shortcuts are created by Inno.

.PARAMETER SkipUninstallEntry
    Internal switch used by the EXE installer: Add/Remove entry is owned by Inno.
#>
[CmdletBinding()]
param(
    [string]$InstallDir = (Join-Path $env:LOCALAPPDATA 'Programs\Arbiter'),
    [string]$DataDir = '',
    [int]$Port = 0,
    [switch]$NoStartup,
    [switch]$NoStart,
    [switch]$DryRun,
    [switch]$Force,
    [switch]$SkipCopy,
    [switch]$SkipShortcuts,
    [switch]$SkipUninstallEntry
)

$ErrorActionPreference = 'Stop'

$script:Product = 'Arbiter'
$script:Version = '0.1.0'
$script:StepNumber = 0
# Resolve the port in a single assignment: $script:Port and the $Port
# parameter are the same script-scope variable, so assigning the default
# first would clobber the -Port value before it is read.
$script:Port = if ($Port -gt 0) {
    $Port
}
elseif ($env:ARBITER_PORT -and $env:ARBITER_PORT -match '^\d+$') {
    [int]$env:ARBITER_PORT
}
else {
    17373
}
$script:ControlUrl = "http://127.0.0.1:$($script:Port)/"
$script:HealthUrl = "http://127.0.0.1:$($script:Port)/health"
$script:SourceRoot = Split-Path -Parent $PSScriptRoot
# -DataDir wins over ARBITER_HOME; remember whether the location was chosen
# explicitly so the generated launcher bakes --data-dir instead of inheriting
# whatever environment happens to exist at logon.
$script:DataDirExplicit = $false
if (-not [string]::IsNullOrWhiteSpace($DataDir)) {
    $script:DataDir = $DataDir
    $script:DataDirExplicit = $true
}
elseif ($env:ARBITER_HOME) {
    $script:DataDir = $env:ARBITER_HOME
    $script:DataDirExplicit = $true
}
else {
    $script:DataDir = Join-Path $env:USERPROFILE '.arbiter'
}
$script:Wscript = Join-Path $env:SystemRoot 'System32\wscript.exe'
$script:PowerShell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'

function Write-Step {
    param([string]$Message)
    $script:StepNumber++
    Write-Host ''
    Write-Host ('[{0}] {1}' -f $script:StepNumber, $Message) -ForegroundColor Cyan
}

function Write-Detail {
    param([string]$Message)
    Write-Host "    $Message"
}

function Write-Plan {
    param([string]$Message)
    Write-Host "    [dry-run] $Message" -ForegroundColor Yellow
}

function Write-Warn {
    param([string]$Message)
    Write-Host "    WARNING: $Message" -ForegroundColor Yellow
}

function Fail {
    param([string]$Message)
    Write-Host ''
    Write-Host "ERROR: $Message" -ForegroundColor Red
    exit 1
}

function Get-NormalizedPath {
    param([Parameter(Mandatory = $true)][string]$Path)
    $full = [System.IO.Path]::GetFullPath($Path)
    if ($full.Length -gt 3) { $full = $full.TrimEnd('\', '/') }
    return $full
}

function Test-ForbiddenDirectory {
    param([Parameter(Mandatory = $true)][string]$Path)
    $candidate = Get-NormalizedPath $Path
    $driveRoot = [System.IO.Path]::GetPathRoot($candidate)
    if ($driveRoot) { $driveRoot = $driveRoot.TrimEnd('\', '/') }
    if ($candidate -eq $driveRoot) { return $true }

    $forbidden = New-Object System.Collections.Generic.List[string]
    foreach ($item in @($env:SystemRoot, (Join-Path $env:SystemRoot 'System32'), $env:USERPROFILE, $env:LOCALAPPDATA, $env:APPDATA, $env:ProgramData, $env:TEMP, $env:TMP, $env:ProgramFiles, ${env:ProgramFiles(x86)})) {
        if (-not [string]::IsNullOrWhiteSpace($item)) {
            $forbidden.Add((Get-NormalizedPath $item))
        }
    }
    if ($forbidden -contains $candidate) { return $true }

    $relative = $candidate.Substring($driveRoot.Length).Trim('\', '/')
    $segments = @($relative -split '[\\/]' | Where-Object { $_ })
    if ($segments.Count -lt 2) { return $true }
    return $false
}

function Get-NodeInfo {
    $command = Get-Command node.exe -ErrorAction SilentlyContinue
    if (-not $command) { $command = Get-Command node -ErrorAction SilentlyContinue }
    if (-not $command) { return $null }

    $exe = $command.Source
    if ([string]::IsNullOrWhiteSpace($exe)) { $exe = $command.Path }
    if ([string]::IsNullOrWhiteSpace($exe) -or -not (Test-Path -LiteralPath $exe -PathType Leaf)) { return $null }

    $versionText = (& $exe --version 2>$null | Select-Object -First 1)
    if (-not $versionText -or $versionText -notmatch '^v(\d+)\.(\d+)\.(\d+)') { return $null }

    return [pscustomobject]@{
        Path    = $exe
        Version = "$versionText".Trim()
        Major   = [int]$Matches[1]
    }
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
        $destination = Join-Path $target $relative
        Copy-Tree -Source $packagePath -Destination $destination
        $copied.Add($packagePath)
    }
    return $copied.Count
}

function Write-TextFile {
    param(
        [string]$Path,
        [string]$Content,
        [System.Text.Encoding]$Encoding = [System.Text.Encoding]::ASCII
    )
    if ($DryRun) {
        Write-Plan "Write $Path"
        return
    }
    $parent = Split-Path -Parent $Path
    if ($parent) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }
    [System.IO.File]::WriteAllText($Path, $Content, $Encoding)
}

function New-ServiceLauncherContent {
    param(
        [string]$NodeExe,
        [int]$Port = 17373,
        [string]$DataDir = '',
        [switch]$IncludeDataDir
    )
    $nodeLiteral = '"' + $NodeExe.Replace('"', '""') + '"'
    # The server reads its port from --port/config.json (ARBITER_PORT alone is
    # not honoured by src\index.js) and its data directory from --data-dir or
    # ARBITER_HOME at service-start time. At logon the installer's environment
    # is gone, so bake the install-time port in always, and the data directory
    # when ARBITER_HOME was explicitly set for this install. Without this the
    # control panel URL (baked with the custom port) and the service disagree.
    $cmdLine = 'cmd = Chr(34) & nodeExe & Chr(34) & " " & Chr(34) & base & "\src\index.js" & Chr(34) & " --background --port ' + $Port + '"'
    if ($IncludeDataDir -and -not [string]::IsNullOrWhiteSpace($DataDir)) {
        $dataLiteral = '"' + $DataDir.Replace('"', '""') + '"'
        $cmdLine = 'cmd = Chr(34) & nodeExe & Chr(34) & " " & Chr(34) & base & "\src\index.js" & Chr(34) & " --background --port ' + $Port + ' --data-dir " & Chr(34) & ' + $dataLiteral + ' & Chr(34)'
    }
    $lines = @(
        "' Arbiter background service launcher. Generated by install.ps1.",
        'Option Explicit',
        'Dim fso, shell, base, nodeExe, cmd',
        'Set fso = CreateObject("Scripting.FileSystemObject")',
        'Set shell = CreateObject("WScript.Shell")',
        'base = fso.GetParentFolderName(WScript.ScriptFullName)',
        "nodeExe = $nodeLiteral",
        'If Not fso.FileExists(nodeExe) Then nodeExe = "node.exe"',
        $cmdLine,
        'shell.CurrentDirectory = base',
        'shell.Run cmd, 0, False'
    )
    return (($lines -join "`r`n") + "`r`n")
}

function New-ControlPanelLauncherContent {
    param([string]$Url)
    $template = @'
' Arbiter control panel launcher. Generated by install.ps1.
' Opens Microsoft Edge in app mode and falls back to the default browser.
Option Explicit

Dim shell, fso, url, edge, candidates, i

url = "__URL__"
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

candidates = Array( _
  shell.ExpandEnvironmentStrings("%ProgramFiles(x86)%") & "\Microsoft\Edge\Application\msedge.exe", _
  shell.ExpandEnvironmentStrings("%ProgramFiles%") & "\Microsoft\Edge\Application\msedge.exe", _
  shell.ExpandEnvironmentStrings("%LOCALAPPDATA%") & "\Microsoft\Edge\Application\msedge.exe" _
)

edge = ""
For i = 0 To UBound(candidates)
  If fso.FileExists(candidates(i)) Then
    edge = candidates(i)
    Exit For
  End If
Next

If edge <> "" Then
  shell.Run Chr(34) & edge & Chr(34) & " --app=" & url, 1, False
Else
  shell.Run url, 1, False
End If
'@
    return ($template.Replace('__URL__', $Url) -replace "`r?`n", "`r`n")
}

function New-Shortcut {
    param(
        [string]$Path,
        [string]$TargetPath,
        [string]$Arguments = '',
        [string]$IconLocation = '',
        [string]$Description = '',
        [string]$WorkingDirectory = ''
    )
    if ($DryRun) {
        Write-Plan "Shortcut: $Path -> $TargetPath $Arguments"
        return
    }
    $parent = Split-Path -Parent $Path
    if ($parent) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }
    $wsh = New-Object -ComObject WScript.Shell
    $shortcut = $wsh.CreateShortcut($Path)
    $shortcut.TargetPath = $TargetPath
    if ($Arguments) { $shortcut.Arguments = $Arguments }
    if ($WorkingDirectory) { $shortcut.WorkingDirectory = $WorkingDirectory }
    if ($IconLocation) { $shortcut.IconLocation = $IconLocation }
    if ($Description) { $shortcut.Description = $Description }
    $shortcut.Save()
}

function Test-Health {
    param([int]$TimeoutSeconds = 2)
    try {
        # Any HTTP server can answer on this port; only call it healthy when
        # the body identifies an Arbiter service.
        $body = Invoke-RestMethod -Uri $script:HealthUrl -Method Get -TimeoutSec $TimeoutSeconds
        return ($body -and ([string]$body.name -eq 'arbiter'))
    }
    catch {
        return $false
    }
}

function Set-StartupEntry {
    param([string]$LauncherPath)
    $value = '"' + $script:Wscript + '" "' + $LauncherPath + '"'
    if ($DryRun) {
        Write-Plan "Set HKCU Run value Arbiter = $value"
        return
    }
    $key = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
    if (-not (Test-Path $key)) { New-Item -Path $key -Force | Out-Null }
    New-ItemProperty -Path $key -Name 'Arbiter' -Value $value -PropertyType String -Force | Out-Null
}

function Set-UninstallEntry {
    param([string]$TargetDir, [long]$EstimatedKb)
    $key = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Arbiter'
    $uninstallScript = Join-Path $TargetDir 'uninstall.ps1'
    $uninstallString = '"' + $script:PowerShell + '" -NoProfile -ExecutionPolicy Bypass -File "' + $uninstallScript + '"'
    if ($DryRun) {
        Write-Plan "Create uninstall registry key $key"
        Write-Plan "UninstallString = $uninstallString"
        return
    }
    if (-not (Test-Path $key)) { New-Item -Path $key -Force | Out-Null }
    $values = @{
        DisplayName     = 'Arbiter'
        DisplayVersion  = $script:Version
        Publisher       = 'Arbiter'
        InstallLocation = $TargetDir
        UninstallString = $uninstallString
        DisplayIcon     = (Join-Path $env:SystemRoot 'System32\shell32.dll') + ',13'
        InstallDate     = (Get-Date).ToString('yyyyMMdd')
        URLInfoAbout    = 'http://127.0.0.1:' + $script:Port + '/'
    }
    foreach ($name in $values.Keys) {
        New-ItemProperty -Path $key -Name $name -Value $values[$name] -PropertyType String -Force | Out-Null
    }
    New-ItemProperty -Path $key -Name 'NoModify' -Value 1 -PropertyType DWord -Force | Out-Null
    New-ItemProperty -Path $key -Name 'NoRepair' -Value 1 -PropertyType DWord -Force | Out-Null
    New-ItemProperty -Path $key -Name 'EstimatedSize' -Value ([int]$EstimatedKb) -PropertyType DWord -Force | Out-Null
}

# ---------------------------------------------------------------- start ------

Write-Host ''
Write-Host 'Arbiter installer 0.1.0' -ForegroundColor Green
Write-Host 'Human-approved execution for AI.' -ForegroundColor DarkGray
if ($DryRun) { Write-Host 'DRY RUN: no files, registry values or shortcuts will be changed.' -ForegroundColor Yellow }

Write-Step 'Checking Node.js'
$node = Get-NodeInfo
if (-not $node) {
    Fail 'Node.js 20 or newer was not found on PATH. Download the LTS installer from https://nodejs.org/en/download and run this installer again. You can also install it with: winget install OpenJS.NodeJS.LTS'
}
if ($node.Major -lt 20) {
    Fail "Node.js $($node.Version) is too old. Arbiter requires Node.js 20 or newer. Download it from https://nodejs.org/en/download (or run: winget install OpenJS.NodeJS.LTS)."
}
Write-Detail "Node.js $($node.Version) at $($node.Path)"

Write-Step 'Validating paths'
$target = Get-NormalizedPath $InstallDir
if (Test-ForbiddenDirectory $target) {
    Fail "Refusing to install into a dangerous location: $target. Choose a dedicated folder such as $env:LOCALAPPDATA\Programs\Arbiter."
}
if ($script:Port -lt 1 -or $script:Port -gt 65535) {
    Fail "Invalid port: $script:Port. Choose a port between 1 and 65535."
}
$dataDirNormalized = Get-NormalizedPath $script:DataDir
if ((Test-ForbiddenDirectory $dataDirNormalized) -or $dataDirNormalized -eq $target) {
    Fail "Refusing to use a dangerous data directory: $dataDirNormalized. Choose a dedicated folder such as $env:USERPROFILE\.arbiter."
}
Write-Detail "Install directory: $target"
Write-Detail "Data directory:    $dataDirNormalized"
Write-Detail "Service port:      $($script:Port)"
Write-Detail "Source directory:  $($script:SourceRoot)"

if (-not $DryRun -and -not $SkipCopy) {
    if (-not (Test-Path -LiteralPath (Join-Path $script:SourceRoot 'src\index.js') -PathType Leaf)) {
        Fail "Payload is incomplete: $($script:SourceRoot)\src\index.js is missing."
    }
    if (-not (Test-Path -LiteralPath (Join-Path $script:SourceRoot 'package.json') -PathType Leaf)) {
        Fail "Payload is incomplete: $($script:SourceRoot)\package.json is missing."
    }
}
elseif ($DryRun) {
    foreach ($required in @('src\index.js', 'package.json')) {
        if (-not (Test-Path -LiteralPath (Join-Path $script:SourceRoot $required))) {
            Write-Warn "Payload item missing for this dry run: $required (a real install would stop here)."
        }
    }
}

Write-Step 'Preparing install directory'
if (Test-Path -LiteralPath $target) {
    $existing = @(Get-ChildItem -LiteralPath $target -Force -ErrorAction SilentlyContinue)
    $looksInstalled = (Test-Path -LiteralPath (Join-Path $target 'src\index.js')) -or (Test-Path -LiteralPath (Join-Path $target 'arbiter-install.json'))
    if ($existing.Count -gt 0 -and -not $looksInstalled -and -not $Force) {
        Fail "Install directory exists and does not look like an Arbiter install: $target. Re-run with -Force only if you are sure."
    }
    Write-Detail 'Existing directory will be updated in place.'
}
elseif ($DryRun) {
    Write-Plan "Create $target"
}
else {
    New-Item -ItemType Directory -Force -Path $target | Out-Null
    Write-Detail "Created $target"
}

Write-Step 'Copying application payload'
$directories = @('src', 'public', 'extension', 'docs')
$files = @('package.json')
if ($SkipCopy) {
    Write-Detail 'Skipping payload copy (-SkipCopy).'
}
elseif ($DryRun) {
    foreach ($directory in $directories) {
        $source = Join-Path $script:SourceRoot $directory
        if (Test-Path -LiteralPath $source) {
            Write-Plan "Copy $source -> $target\$directory"
        }
        else {
            Write-Warn "Optional payload directory not present: $directory"
        }
    }
    foreach ($file in $files) {
        if (Test-Path -LiteralPath (Join-Path $script:SourceRoot $file)) {
            Write-Plan "Copy $file -> $target\$file"
        }
    }
    # The running service serves <install>\dist\arbiter-extension.xpi at
    # /download/extension.xpi. Without this file that endpoint 404s in an
    # installed copy even though the repo checkout has it.
    if (Test-Path -LiteralPath (Join-Path $script:SourceRoot 'dist\arbiter-extension.xpi') -PathType Leaf) {
        Write-Plan "Copy dist\arbiter-extension.xpi -> $target\dist\arbiter-extension.xpi"
    }
    else {
        Write-Warn 'Extension package not found (dist\arbiter-extension.xpi); the control panel download link will be unavailable until the installer is rebuilt.'
    }
    Write-Plan "Copy production node_modules -> $target\node_modules"
}
else {
    foreach ($directory in $directories) {
        $source = Join-Path $script:SourceRoot $directory
        if (Test-Path -LiteralPath $source -PathType Container) {
            Copy-Tree -Source $source -Destination (Join-Path $target $directory)
            Write-Detail "Copied $directory\"
        }
        else {
            Write-Warn "Optional payload directory not present: $directory"
        }
    }
    foreach ($file in $files) {
        $source = Join-Path $script:SourceRoot $file
        if (Test-Path -LiteralPath $source -PathType Leaf) {
            Copy-Item -LiteralPath $source -Destination (Join-Path $target $file) -Force
            Write-Detail "Copied $file"
        }
    }
    $xpiSource = Join-Path $script:SourceRoot 'dist\arbiter-extension.xpi'
    if (Test-Path -LiteralPath $xpiSource -PathType Leaf) {
        $xpiTargetDir = Join-Path $target 'dist'
        New-Item -ItemType Directory -Force -Path $xpiTargetDir | Out-Null
        Copy-Item -LiteralPath $xpiSource -Destination (Join-Path $xpiTargetDir 'arbiter-extension.xpi') -Force
        Write-Detail 'Copied dist\arbiter-extension.xpi'
    }
    else {
        Write-Warn 'Extension package not found (dist\arbiter-extension.xpi); the control panel download link will be unavailable until the installer is rebuilt.'
    }
    $dependencyCount = Copy-ProductionDependencies -SourceRoot $script:SourceRoot -TargetRoot $target
    if ($dependencyCount -eq -1) { Write-Detail 'Copied node_modules (npm not available; full tree copied).' }
    else { Write-Detail "Copied $dependencyCount production dependency package(s)." }

    foreach ($scriptName in @('uninstall.ps1', 'start-background.js', 'launch-hidden.vbs')) {
        $source = Join-Path $script:SourceRoot ('scripts\' + $scriptName)
        if (Test-Path -LiteralPath $source -PathType Leaf) {
            Copy-Item -LiteralPath $source -Destination (Join-Path $target $scriptName) -Force
        }
    }
    Write-Detail 'Copied launcher scripts.'
}

Write-Step 'Installing hidden launchers'
$serviceLauncher = Join-Path $target 'ArbiterService.vbs'
$controlLauncher = Join-Path $target 'OpenControlPanel.vbs'
$includeDataDir = $script:DataDirExplicit
Write-TextFile -Path $serviceLauncher -Content (New-ServiceLauncherContent -NodeExe $node.Path -Port $script:Port -DataDir $dataDirNormalized -IncludeDataDir:$includeDataDir)
Write-TextFile -Path $controlLauncher -Content (New-ControlPanelLauncherContent -Url $script:ControlUrl)

if (-not $DryRun) {
    # arbiter-install.json is the provenance marker: uninstall.ps1 only
    # deletes an install directory (and only the recorded data directory)
    # when this marker is present and valid.
    $marker = [ordered]@{
        product     = 'Arbiter'
        version     = $script:Version
        installedAt = (Get-Date).ToUniversalTime().ToString('o')
        installDir  = $target
        node        = $node.Path
        port        = $script:Port
        dataDir     = $dataDirNormalized
    }
    $markerPath = Join-Path $target 'arbiter-install.json'
    [System.IO.File]::WriteAllText($markerPath, ($marker | ConvertTo-Json), (New-Object System.Text.UTF8Encoding($false)))
}
Write-Detail "Service launcher: $serviceLauncher"
Write-Detail "Control panel launcher: $controlLauncher"

Write-Step 'Configuring startup'
if ($NoStartup) {
    Write-Detail 'Skipped (-NoStartup).'
}
else {
    Set-StartupEntry -LauncherPath $serviceLauncher
    if (-not $DryRun) { Write-Detail 'HKCU Run value Arbiter registered.' }
}

Write-Step 'Creating shortcuts'
if ($SkipShortcuts) {
    Write-Detail 'Skipped (-SkipShortcuts).'
}
else {
    $startMenu = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Arbiter'
    $desktop = [Environment]::GetFolderPath('Desktop')
    if ([string]::IsNullOrWhiteSpace($desktop)) { $desktop = Join-Path $env:USERPROFILE 'Desktop' }

    $shortcutSets = @($startMenu, $desktop)
    foreach ($folder in $shortcutSets) {
        New-Shortcut -Path (Join-Path $folder 'Arbiter Control Panel.lnk') -TargetPath $script:Wscript -Arguments ('"' + $controlLauncher + '"') -IconLocation ((Join-Path $env:SystemRoot 'System32\shell32.dll') + ',13') -Description 'Open the Arbiter control panel' -WorkingDirectory $target
        New-Shortcut -Path (Join-Path $folder 'Arbiter Extension Folder.lnk') -TargetPath (Join-Path $env:SystemRoot 'explorer.exe') -Arguments ('"' + (Join-Path $target 'extension') + '"') -IconLocation ((Join-Path $env:SystemRoot 'System32\shell32.dll') + ',3') -Description 'Open the Firefox extension folder' -WorkingDirectory $target
        New-Shortcut -Path (Join-Path $folder 'Uninstall Arbiter.lnk') -TargetPath $script:PowerShell -Arguments ('-NoProfile -ExecutionPolicy Bypass -File "' + (Join-Path $target 'uninstall.ps1') + '"') -IconLocation ((Join-Path $env:SystemRoot 'System32\shell32.dll') + ',31') -Description 'Uninstall Arbiter' -WorkingDirectory $target
    }
    if (-not $DryRun) { Write-Detail "Start Menu: $startMenu" ; Write-Detail "Desktop:    $desktop" }
}

Write-Step 'Registering uninstall entry'
if ($SkipUninstallEntry) {
    Write-Detail 'Skipped (-SkipUninstallEntry).'
}
else {
    $estimatedKb = 0
    if (-not $DryRun -and (Test-Path -LiteralPath $target)) {
        $sum = (Get-ChildItem -LiteralPath $target -Recurse -File -ErrorAction SilentlyContinue | Measure-Object -Property Length -Sum).Sum
        if ($sum) { $estimatedKb = [long]($sum / 1KB) }
    }
    Set-UninstallEntry -TargetDir $target -EstimatedKb $estimatedKb
    if (-not $DryRun) { Write-Detail 'HKCU uninstall entry Arbiter registered.' }
}

Write-Step 'Starting the service'
$healthy = Test-Health -TimeoutSeconds 2
if ($NoStart) {
    Write-Detail 'Skipped (-NoStart).'
}
elseif ($healthy) {
    Write-Detail "Service is already running at $($script:ControlUrl)"
}
elseif ($DryRun) {
    Write-Plan "Start hidden: $script:Wscript `"$serviceLauncher`""
    Write-Plan "Wait up to 15s for $($script:HealthUrl)"
}
else {
    Start-Process -FilePath $script:Wscript -ArgumentList ('"' + $serviceLauncher + '"') -WindowStyle Hidden | Out-Null
    $deadline = (Get-Date).AddSeconds(15)
    while ((Get-Date) -lt $deadline) {
        if (Test-Health -TimeoutSeconds 1) { $healthy = $true; break }
        Start-Sleep -Milliseconds 500
    }
    if ($healthy) { Write-Detail "Service is responding at $($script:ControlUrl)" }
    else { Write-Warn "The service did not answer $($script:HealthUrl) within 15 seconds. Start it later from the Start Menu shortcut or run: node `"$target\src\index.js`"" }
}

Write-Step 'Done'
Write-Host ''
if ($DryRun) {
    Write-Host "Dry run: Arbiter $($script:Version) would be installed." -ForegroundColor Yellow
}
else {
    Write-Host "Arbiter $($script:Version) is installed." -ForegroundColor Green
}
Write-Detail "Install directory: $target"
Write-Detail "Control panel:     $($script:ControlUrl)"
Write-Detail ("Startup:           " + $(if ($NoStartup) { 'disabled' } else { 'enabled (HKCU Run\Arbiter)' }))
Write-Detail ("Service:           " + $(if ($NoStart) { 'not started' } elseif ($healthy) { 'running' } else { 'not responding yet' }))
Write-Host ''
Write-Host 'Load the Firefox extension:' -ForegroundColor Cyan
Write-Host "  1. Open Firefox and go to about:debugging#/runtime/this-firefox"
Write-Host "  2. Choose 'Load Temporary Add-on...'"
Write-Host "  3. Select: $target\extension\manifest.json"
Write-Host '  For a permanent (unsigned) install, use Firefox Developer Edition/Nightly with'
Write-Host '  xpinstall.signatures.required=false and install the packaged XPI at:'
Write-Host "  $target\dist\arbiter-extension.xpi"
Write-Host '  (also served by the control panel at /download/extension.xpi when present).'
Write-Host ''
Write-Host 'Pair the extension: open the control panel, then Settings -> Pairing.' -ForegroundColor DarkGray
Write-Host 'Uninstall: Start Menu -> Uninstall Arbiter, or run uninstall.ps1 in the install folder.' -ForegroundColor DarkGray
if ($DryRun) { Write-Host ''; Write-Host 'Dry run complete. Nothing was changed.' -ForegroundColor Yellow }
