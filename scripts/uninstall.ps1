#Requires -Version 5.1
<#
.SYNOPSIS
    Per-user uninstaller for Arbiter.

.DESCRIPTION
    Stops the local service, removes startup registration, shortcuts and the
    Add/Remove Programs entry, optionally deletes the data directory, then
    removes the install directory after validating that it is really Arbiter's.

.PARAMETER InstallDir
    Install directory. Defaults to %LOCALAPPDATA%\Programs\Arbiter.

.PARAMETER KeepData
    Deprecated synonym for the default behaviour: keep the data directory
    (%USERPROFILE%\.arbiter or the path recorded at install time).

.PARAMETER RemoveData
    Also delete the data directory (config, token, history, logs). Only the
    path recorded in arbiter-install.json (or the default %USERPROFILE%\.arbiter)
    is eligible. Off by default: uninstalling never destroys user data unless
    this switch is passed explicitly.

.PARAMETER DryRun
    Print every action without changing anything.

.PARAMETER SkipServiceStop
    Do not stop the running service. Useful for non-destructive tests
    against a temporary install directory.

.PARAMETER SkipStartupRemoval
    Do not remove the HKCU Run value. Useful for non-destructive tests.

.PARAMETER SkipShortcuts
    Do not remove Start Menu or Desktop shortcuts.

.PARAMETER SkipUninstallEntry
    Do not remove the Add/Remove Programs registry entry.

.NOTES
    Deletion safety: the install directory is only deleted when it contains
    a valid arbiter-install.json marker written by install.ps1 (product =
    Arbiter) together with src\index.js, and is either under
    %LOCALAPPDATA%\Programs or was passed explicitly via -InstallDir.
    The data directory is only deleted when -RemoveData is passed and the
    path matches the dataDir recorded in that marker, or the default
    %USERPROFILE%\.arbiter when no marker dataDir is recorded. Anything else
    is left in place with a warning.
#>
[CmdletBinding()]
param(
    [string]$InstallDir = (Join-Path $env:LOCALAPPDATA 'Programs\Arbiter'),
    [switch]$KeepData,
    [switch]$RemoveData,
    [switch]$DryRun,
    [switch]$SkipServiceStop,
    [switch]$SkipStartupRemoval,
    [switch]$SkipShortcuts,
    [switch]$SkipUninstallEntry
)

$ErrorActionPreference = 'Stop'

$script:Version = '0.2.0'
$script:Port = 17373
if ($env:ARBITER_PORT -and $env:ARBITER_PORT -match '^\d+$') {
    $script:Port = [int]$env:ARBITER_PORT
}
$script:HealthUrl = "http://127.0.0.1:$($script:Port)/health"
$script:DataDir = if ($env:ARBITER_HOME) { $env:ARBITER_HOME } else { Join-Path $env:USERPROFILE '.arbiter' }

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

function Test-Health {
    param([int]$TimeoutSeconds = 2)
    try {
        $body = Invoke-RestMethod -Uri $script:HealthUrl -Method Get -TimeoutSec $TimeoutSeconds
        return ($body -and ([string]$body.name -eq 'arbiter'))
    }
    catch {
        return $false
    }
}

function Test-ShortcutOwned {
    # A shortcut is only ours when one of its fields points into the install
    # directory. Never remove a same-named shortcut that belongs elsewhere.
    param([Parameter(Mandatory = $true)][string]$Path)
    try {
        $wsh = New-Object -ComObject WScript.Shell
        $link = $wsh.CreateShortcut($Path)
        foreach ($text in @([string]$link.TargetPath, [string]$link.Arguments, [string]$link.WorkingDirectory)) {
            if (-not [string]::IsNullOrWhiteSpace($text) -and $text.IndexOf($script:TargetDir, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
                return $true
            }
        }
    }
    catch {
        return $false
    }
    return $false
}

function Get-PidFileCandidates {
    $results = New-Object System.Collections.Generic.List[object]
    $pidFile = Join-Path $script:DataDir 'arbiter.pid'
    if (-not (Test-Path -LiteralPath $pidFile -PathType Leaf)) { return $results }

    $raw = Get-Content -LiteralPath $pidFile -Raw -ErrorAction SilentlyContinue
    if ([string]::IsNullOrWhiteSpace($raw)) { return $results }

    $candidatePid = $null
    if ($raw -match '"pid"\s*:\s*(\d+)') { $candidatePid = [int]$Matches[1] }
    elseif ($raw.Trim() -match '^(\d+)$') { $candidatePid = [int]$Matches[1] }
    elseif ($raw -match '(\d+)') { $candidatePid = [int]$Matches[1] }

    if ($candidatePid) {
        $results.Add([pscustomobject]@{ ProcessId = $candidatePid; Source = $pidFile })
    }
    return $results
}

function Get-NodeProcessCandidates {
    $results = New-Object System.Collections.Generic.List[object]
    try {
        $processes = @(Get-CimInstance -ClassName Win32_Process -Filter "Name='node.exe'" -ErrorAction Stop)
    }
    catch {
        return $results
    }

    foreach ($process in $processes) {
        $commandLine = [string]$process.CommandLine
        if ([string]::IsNullOrWhiteSpace($commandLine)) { continue }
        if ($commandLine -notmatch '(?i)src[\\/]index\.js') { continue }
        # Only processes started from THIS install directory. A bare "arbiter"
        # match would also hit a second, unrelated Arbiter install (for
        # example a sandbox or another user's copy) and kill its service.
        if ($commandLine.IndexOf($script:TargetDir, [System.StringComparison]::OrdinalIgnoreCase) -lt 0) { continue }
        $results.Add([pscustomobject]@{ ProcessId = [int]$process.ProcessId; Source = 'process scan' })
    }
    return $results
}

function Test-OwnedServiceProcess {
    param([int]$ProcessId)
    try {
        $process = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId=$ProcessId" -ErrorAction Stop
    }
    catch {
        return $null
    }
    if (-not $process) { return $null }

    $commandLine = [string]$process.CommandLine
    if ([string]::IsNullOrWhiteSpace($commandLine)) { return $null }
    if ($commandLine -notmatch '(?i)node(\.exe)?') { return $null }
    if ($commandLine -notmatch '(?i)src[\\/]index\.js') { return $null }
    if ($commandLine.IndexOf($script:TargetDir, [System.StringComparison]::OrdinalIgnoreCase) -lt 0) { return $null }

    return $process
}

function Stop-ArbiterService {
    $health = Test-Health -TimeoutSeconds 2
    if ($health) { Write-Detail "Service is responding at $($script:HealthUrl)" }

    $candidates = New-Object System.Collections.Generic.List[object]
    foreach ($item in @(Get-PidFileCandidates)) { $candidates.Add($item) }
    foreach ($item in @(Get-NodeProcessCandidates)) {
        $alreadyKnown = $false
        foreach ($existing in $candidates) {
            if ($existing.ProcessId -eq $item.ProcessId) { $alreadyKnown = $true; break }
        }
        if (-not $alreadyKnown) { $candidates.Add($item) }
    }

    if ($candidates.Count -eq 0) {
        if ($health) {
            Write-Warn 'The health endpoint responds, but no matching PID could be verified. Not killing any process.'
        }
        else {
            Write-Detail 'No running Arbiter service was found.'
        }
        return
    }

    $taskkill = Join-Path $env:SystemRoot 'System32\taskkill.exe'
    foreach ($candidate in $candidates) {
        $process = Test-OwnedServiceProcess -ProcessId $candidate.ProcessId
        if (-not $process) {
            Write-Warn "PID $($candidate.ProcessId) from $($candidate.Source) is not a verified Arbiter node process; skipping."
            continue
        }

        Write-Detail "Stopping PID $($candidate.ProcessId) (verified command line)."
        if ($DryRun) {
            Write-Plan "$taskkill /PID $($candidate.ProcessId) /T /F"
            continue
        }

        $output = & $taskkill /PID $candidate.ProcessId /T /F 2>&1
        if ($LASTEXITCODE -eq 0) {
            Write-Detail "Stopped PID $($candidate.ProcessId)."
        }
        else {
            Write-Warn "taskkill reported: $($output -join ' ')"
        }
    }

    if (-not $DryRun) {
        Start-Sleep -Milliseconds 500
        if (Test-Health -TimeoutSeconds 1) { Write-Warn 'The health endpoint still responds after stopping the verified process.' }
        else { Write-Detail 'Service stopped.' }
    }
}

# ---------------------------------------------------------------- start ------

Write-Host ''
Write-Host 'Arbiter uninstaller 0.2.0' -ForegroundColor Green
if ($DryRun) { Write-Host 'DRY RUN: nothing will be changed.' -ForegroundColor Yellow }

$script:TargetDir = Get-NormalizedPath $InstallDir
if (Test-ForbiddenDirectory $script:TargetDir) {
    Fail "Refusing to operate on a dangerous path: $script:TargetDir"
}

$explicitPath = $PSBoundParameters.ContainsKey('InstallDir')
$programsRoot = Get-NormalizedPath (Join-Path $env:LOCALAPPDATA 'Programs')
$underPrograms = $script:TargetDir.StartsWith($programsRoot + '\', [System.StringComparison]::OrdinalIgnoreCase)

# Provenance marker written by install.ps1. A directory Arbiter did not
# create must never be deleted just because it contains src\index.js.
$markerPath = Join-Path $script:TargetDir 'arbiter-install.json'
$script:InstallMarker = $null
$markerValid = $false
if (Test-Path -LiteralPath $markerPath -PathType Leaf) {
    try {
        $script:InstallMarker = Get-Content -LiteralPath $markerPath -Raw -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop
        if ($script:InstallMarker -and ([string]$script:InstallMarker.product) -eq 'Arbiter') {
            $markerValid = $true
        }
    }
    catch {
        Write-Warn "Install marker at $markerPath could not be read as Arbiter JSON; treating the directory as not created by Arbiter."
        $script:InstallMarker = $null
    }
}
$hasEntryPoint = Test-Path -LiteralPath (Join-Path $script:TargetDir 'src\index.js') -PathType Leaf
$deletionAllowed = $markerValid -and $hasEntryPoint -and ($underPrograms -or $explicitPath)

# The installer records the data directory it used. Prefer that over an
# unset/incorrect ARBITER_HOME in this shell, so the PID file lookup and the
# data policy target the same directory the service writes to.
if ($script:InstallMarker -and $script:InstallMarker.PSObject.Properties['dataDir'] -and -not [string]::IsNullOrWhiteSpace([string]$script:InstallMarker.dataDir)) {
    $script:DataDir = [string]$script:InstallMarker.dataDir
}

# Use the port the installer actually configured for the health probe.
if ($script:InstallMarker -and $script:InstallMarker.PSObject.Properties['port']) {
    $markerPort = 0
    if ([int]::TryParse([string]$script:InstallMarker.port, [ref]$markerPort) -and $markerPort -gt 0 -and $markerPort -le 65535) {
        $script:Port = $markerPort
        $script:HealthUrl = "http://127.0.0.1:$($script:Port)/health"
    }
}

Write-Step 'Target'
Write-Detail "Install directory: $script:TargetDir"
Write-Detail "Data directory:    $script:DataDir"
Write-Detail "Install marker:    $(if ($markerValid) { 'valid arbiter-install.json' } else { 'no valid arbiter-install.json marker' })"
if (-not $markerValid) {
    Write-Warn 'No valid arbiter-install.json marker was found; the install directory will not be deleted (Arbiter only deletes directories it created).'
}
elseif (-not $hasEntryPoint) {
    Write-Warn 'src\index.js was not found in the install directory; it will not be deleted.'
}
elseif (-not ($underPrograms -or $explicitPath)) {
    Write-Warn 'Install directory is not under LOCALAPPDATA\Programs and was not passed explicitly; it will not be deleted.'
}

Write-Step 'Stopping the service'
if ($SkipServiceStop) {
    Write-Detail 'Skipped (-SkipServiceStop).'
}
else {
    Stop-ArbiterService
}

Write-Step 'Removing startup registration'
if ($SkipStartupRemoval) {
    Write-Detail 'Skipped (-SkipStartupRemoval).'
}
else {
    $runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
    $runEntry = $null
    if (Test-Path $runKey) {
        $runEntry = (Get-ItemProperty -Path $runKey -Name 'Arbiter' -ErrorAction SilentlyContinue).Arbiter
    }
    if ($runEntry) {
        if ($runEntry.IndexOf($script:TargetDir, [System.StringComparison]::OrdinalIgnoreCase) -lt 0) {
            Write-Warn "Leaving HKCU Run value Arbiter because it points at another installation: $runEntry"
        }
        elseif ($DryRun) { Write-Plan "Remove HKCU Run value Arbiter ($runEntry)" }
        else {
            Remove-ItemProperty -Path $runKey -Name 'Arbiter' -Force -ErrorAction SilentlyContinue
            Write-Detail 'Removed HKCU Run value Arbiter.'
        }
    }
    else {
        Write-Detail 'No HKCU Run value found.'
    }
}

Write-Step 'Removing shortcuts'
if ($SkipShortcuts) {
    Write-Detail 'Skipped (-SkipShortcuts).'
}
else {
    $startMenu = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Arbiter'
    $desktop = [Environment]::GetFolderPath('Desktop')
    if ([string]::IsNullOrWhiteSpace($desktop)) { $desktop = Join-Path $env:USERPROFILE 'Desktop' }

    if (Test-Path -LiteralPath $startMenu) {
        $ownedLinks = @(Get-ChildItem -LiteralPath $startMenu -File -ErrorAction SilentlyContinue | Where-Object { Test-ShortcutOwned -Path $_.FullName })
        if ($ownedLinks.Count -gt 0) {
            foreach ($link in $ownedLinks) {
                if ($DryRun) { Write-Plan "Remove $($link.FullName)" }
                else {
                    Remove-Item -LiteralPath $link.FullName -Force -ErrorAction SilentlyContinue
                    Write-Detail "Removed $($link.Name) from the Start Menu."
                }
            }
            $remaining = @(Get-ChildItem -LiteralPath $startMenu -Force -ErrorAction SilentlyContinue)
            if ($remaining.Count -eq 0 -and -not $DryRun) {
                Remove-Item -LiteralPath $startMenu -Force -ErrorAction SilentlyContinue
            }
        }
        elseif (-not $DryRun) {
            Write-Warn "Leaving $startMenu because it contains no shortcut that points at $script:TargetDir."
        }
    }
    else {
        Write-Detail "No Start Menu folder at $startMenu"
    }

    foreach ($name in @('Arbiter Control Panel.lnk', 'Arbiter Extension Folder.lnk', 'Uninstall Arbiter.lnk')) {
        $shortcutPath = Join-Path $desktop $name
        if (Test-Path -LiteralPath $shortcutPath) {
            if (-not (Test-ShortcutOwned -Path $shortcutPath)) {
                Write-Warn "Leaving desktop shortcut $name because it points at another installation."
                continue
            }
            if ($DryRun) { Write-Plan "Remove $shortcutPath" }
            else {
                Remove-Item -LiteralPath $shortcutPath -Force -ErrorAction SilentlyContinue
                Write-Detail "Removed $name from the desktop."
            }
        }
    }
}

Write-Step 'Removing uninstall entry'
if ($SkipUninstallEntry) {
    Write-Detail 'Skipped (-SkipUninstallEntry).'
}
else {
    $uninstallKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Arbiter'
    if (Test-Path $uninstallKey) {
        $entryLocation = $null
        try {
            $entryLocation = (Get-ItemProperty -Path $uninstallKey -Name 'InstallLocation' -ErrorAction Stop).InstallLocation
        }
        catch {
            $entryLocation = $null
        }
        if ($entryLocation -and (Get-NormalizedPath ([string]$entryLocation)) -ne $script:TargetDir) {
            Write-Warn "Leaving HKCU uninstall entry because it belongs to another installation: $entryLocation"
        }
        elseif ($DryRun) { Write-Plan "Remove registry key $uninstallKey" }
        else {
            Remove-Item -Path $uninstallKey -Recurse -Force
            Write-Detail 'Removed HKCU uninstall entry.'
        }
    }
    else {
        Write-Detail 'No uninstall registry entry found.'
    }
}

Write-Step 'Data directory'
$expectedDataDir = Get-NormalizedPath (Join-Path $env:USERPROFILE '.arbiter')
$dataDirNormalized = Get-NormalizedPath $script:DataDir
# Only the data directory recorded by the installer itself may be deleted.
# Older markers have no dataDir field; those fall back to the default path.
# A custom ARBITER_HOME set only in the uninstaller's shell must never, by
# itself, authorise deleting that directory.
$allowedDataDir = $expectedDataDir
if ($script:InstallMarker -and $script:InstallMarker.PSObject.Properties['dataDir'] -and -not [string]::IsNullOrWhiteSpace([string]$script:InstallMarker.dataDir)) {
    $allowedDataDir = Get-NormalizedPath ([string]$script:InstallMarker.dataDir)
}
if ($KeepData) {
    Write-Detail "Kept $script:DataDir (-KeepData)."
}
elseif (-not $RemoveData) {
    Write-Detail "Kept $script:DataDir (pass -RemoveData to delete config, token, history and logs)."
}
elseif (-not (Test-Path -LiteralPath $script:DataDir)) {
    Write-Detail "No data directory at $script:DataDir"
}
elseif ($dataDirNormalized -ne $allowedDataDir) {
    Write-Warn "Data directory does not match the path recorded at install time ($allowedDataDir); leaving it alone: $script:DataDir. If that folder really is Arbiter data you no longer need, delete it manually."
}
elseif (Test-ForbiddenDirectory $dataDirNormalized) {
    Write-Warn "Refusing to delete a dangerous data path: $script:DataDir"
}
elseif ($dataDirNormalized -eq $script:TargetDir -or $script:TargetDir.StartsWith($dataDirNormalized + '\', [System.StringComparison]::OrdinalIgnoreCase)) {
    Write-Warn "Refusing to delete the data directory because it contains the install directory: $script:DataDir"
}
else {
    if ($DryRun) { Write-Plan "Remove $script:DataDir (token, config, history, logs)" }
    else {
        Remove-Item -LiteralPath $script:DataDir -Recurse -Force
        Write-Detail "Removed $script:DataDir"
    }
}

Write-Step 'Install directory'
if (-not (Test-Path -LiteralPath $script:TargetDir)) {
    Write-Detail 'Install directory does not exist; nothing to remove.'
}
elseif (-not $markerValid) {
    Write-Warn "Skipped deletion: $script:TargetDir has no valid arbiter-install.json marker, so Arbiter did not create it (or the marker was removed). Remove it manually if you are sure."
}
elseif (-not $hasEntryPoint) {
    Write-Warn "Skipped deletion: $script:TargetDir does not contain src\index.js, so it is not a complete Arbiter install."
}
elseif (-not $deletionAllowed) {
    Write-Warn "Skipped deletion of $script:TargetDir (not under LOCALAPPDATA\Programs and not passed explicitly)."
}
else {
    if ($DryRun) {
        Write-Plan "Remove $script:TargetDir recursively (verified arbiter-install.json marker + src\index.js)"
    }
    else {
        $oldLocation = (Get-Location).Path
        Set-Location -LiteralPath $env:TEMP
        try {
            Remove-Item -LiteralPath $script:TargetDir -Recurse -Force -ErrorAction SilentlyContinue
        }
        finally {
            if (Test-Path -LiteralPath $oldLocation) {
                Set-Location -LiteralPath $oldLocation
            }
            else {
                Set-Location -LiteralPath $env:TEMP
            }
        }

        if (Test-Path -LiteralPath $script:TargetDir) {
            Write-Warn 'Some files were still in use; scheduling removal after this process exits.'
            $command = '/c timeout /t 2 /nobreak >nul & rmdir /s /q "' + $script:TargetDir + '"'
            Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\cmd.exe') -ArgumentList $command -WindowStyle Hidden | Out-Null
        }
        else {
            Write-Detail "Removed $script:TargetDir"
        }
    }
}

Write-Step 'Done'
if ($DryRun) {
    Write-Host ''
    Write-Host 'Dry run complete. Nothing was changed.' -ForegroundColor Yellow
}
else {
    Write-Host ''
    Write-Host 'Arbiter has been uninstalled.' -ForegroundColor Green
    if ($KeepData -or -not $RemoveData) { Write-Host "Your data was kept in $script:DataDir" -ForegroundColor DarkGray }
}
