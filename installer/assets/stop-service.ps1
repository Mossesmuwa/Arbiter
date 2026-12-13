#Requires -Version 5.1
<#
.SYNOPSIS
    Stop a verified Arbiter service process. Used by the Inno Setup uninstaller.

.DESCRIPTION
    Reads %USERPROFILE%\.arbiter\arbiter.pid (or ARBITER_HOME), verifies that
    the process command line belongs to Arbiter, then kills its process tree.
    Never kills a process based on the PID file alone.

.PARAMETER InstallDir
    Optional install directory (Inno Setup passes {app}). When given, a
    command line that references this directory counts as verified even if
    it does not contain the word Arbiter (custom install folders).
#>
param(
    [string]$InstallDir = ''
)
$ErrorActionPreference = 'SilentlyContinue'

function Test-ArbiterCommandLine {
    param([string]$CommandLine)
    if ([string]::IsNullOrWhiteSpace($CommandLine)) { return $false }
    if ($CommandLine -notmatch '(?i)node(\.exe)?') { return $false }
    if ($CommandLine -notmatch '(?i)src[\\/]index\.js') { return $false }
    if ($CommandLine -match '(?i)arbiter') { return $true }
    if (-not [string]::IsNullOrWhiteSpace($InstallDir) -and $CommandLine.IndexOf($InstallDir, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) { return $true }
    return $false
}

$dataDir = if ($env:ARBITER_HOME) { $env:ARBITER_HOME } else { Join-Path $env:USERPROFILE '.arbiter' }
$pidFile = Join-Path $dataDir 'arbiter.pid'
$candidatePid = $null

if (Test-Path -LiteralPath $pidFile -PathType Leaf) {
    $raw = Get-Content -LiteralPath $pidFile -Raw
    if ($raw) {
        if ($raw -match '"pid"\s*:\s*(\d+)') { $candidatePid = [int]$Matches[1] }
        elseif ($raw.Trim() -match '^(\d+)$') { $candidatePid = [int]$Matches[1] }
        elseif ($raw -match '(\d+)') { $candidatePid = [int]$Matches[1] }
    }
}

if ($candidatePid) {
    $process = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId=$candidatePid"
    if ($process -and (Test-ArbiterCommandLine -CommandLine ([string]$process.CommandLine))) {
        & (Join-Path $env:SystemRoot 'System32\taskkill.exe') /PID $candidatePid /T /F | Out-Null
        exit 0
    }
}

# Fallback: scan only node processes whose command line is verified Arbiter.
foreach ($process in @(Get-CimInstance -ClassName Win32_Process -Filter "Name='node.exe'")) {
    if (Test-ArbiterCommandLine -CommandLine ([string]$process.CommandLine)) {
        & (Join-Path $env:SystemRoot 'System32\taskkill.exe') /PID $process.ProcessId /T /F | Out-Null
    }
}

exit 0
