#Requires -Version 5.1
<#
.SYNOPSIS
    Package the Arbiter browser extension.

.DESCRIPTION
    Builds the Firefox add-on (dist\arbiter-extension.xpi) and, with
    -Target chromium (or both, the default), also stages the Chromium build in
    dist\chromium\ and zips it as dist\arbiter-chromium.zip.

    The Firefox build zips the contents of extension\ so that manifest.json
    sits at the archive root. The Chromium build copies extension\ to
    dist\chromium\, swaps in manifest.chromium.json as manifest.json, and is
    meant to be loaded unpacked from Brave/Chrome.
#>
[CmdletBinding()]
param(
    [ValidateSet('both', 'firefox', 'chromium')]
    [string]$Target = 'both',
    [string]$SourceDir = '',
    [string]$OutputPath = '',
    [string]$ChromiumDir = '',
    [string]$ChromiumZipPath = ''
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

$root = Split-Path -Parent $PSScriptRoot
if ([string]::IsNullOrWhiteSpace($SourceDir)) { $SourceDir = Join-Path $root 'extension' }
if ([string]::IsNullOrWhiteSpace($OutputPath)) { $OutputPath = Join-Path $root 'dist\arbiter-extension.xpi' }
if ([string]::IsNullOrWhiteSpace($ChromiumDir)) { $ChromiumDir = Join-Path $root 'dist\chromium' }
if ([string]::IsNullOrWhiteSpace($ChromiumZipPath)) { $ChromiumZipPath = Join-Path $root 'dist\arbiter-chromium.zip' }

function Fail {
    param([string]$Message)
    Write-Host "ERROR: $Message" -ForegroundColor Red
    exit 1
}

function Read-Manifest {
    param([string]$Path, [string]$Label)

    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
        Fail "$Label not found at $Path"
    }
    try {
        return Get-Content -LiteralPath $Path -Raw -Encoding UTF8 | ConvertFrom-Json
    }
    catch {
        Fail "$Label is not valid JSON: $($_.Exception.Message)"
    }
}

function Assert-Manifest {
    param($Manifest, [string]$Label)

    foreach ($field in @('manifest_version', 'name', 'version')) {
        if (-not $Manifest.PSObject.Properties[$field]) {
            Fail "$Label is missing the required field '$field'."
        }
    }
    if ([int]$Manifest.manifest_version -lt 2 -or [int]$Manifest.manifest_version -gt 3) {
        Fail "Unsupported manifest_version $($Manifest.manifest_version) in $Label; expected 2 or 3."
    }
    Write-Host "Manifest OK ($Label): $($Manifest.name) $($Manifest.version) (MV$($Manifest.manifest_version))"
}

# Returns the paths the manifest points at, relative to the extension root.
function Get-ReferencedFiles {
    param($Manifest)

    $referenced = New-Object System.Collections.Generic.List[string]
    if ($Manifest.background) {
        if ($Manifest.background.service_worker) { $referenced.Add([string]$Manifest.background.service_worker) }
        foreach ($script in @($Manifest.background.scripts)) { $referenced.Add([string]$script) }
    }
    if ($Manifest.browser_action) { $referenced.Add([string]$Manifest.browser_action.default_popup) }
    if ($Manifest.action) { $referenced.Add([string]$Manifest.action.default_popup) }
    if ($Manifest.options_ui) { $referenced.Add([string]$Manifest.options_ui.page) }
    foreach ($entry in @($Manifest.content_scripts)) {
        foreach ($script in @($entry.js)) { $referenced.Add([string]$script) }
        foreach ($style in @($entry.css)) { $referenced.Add([string]$style) }
    }
    if ($Manifest.icons) {
        foreach ($size in $Manifest.icons.PSObject.Properties) { $referenced.Add([string]$size.Value) }
    }
    if ($Manifest.action -and $Manifest.action.default_icon) {
        foreach ($size in $Manifest.action.default_icon.PSObject.Properties) { $referenced.Add([string]$size.Value) }
    }
    return ($referenced | Where-Object { $_ } | Sort-Object -Unique)
}

function Assert-ReferencedFiles {
    param($Manifest, [string]$Dir, [string]$Label)

    $referenced = @(Get-ReferencedFiles -Manifest $Manifest)
    $missing = @($referenced | Where-Object { -not (Test-Path -LiteralPath (Join-Path $Dir $_)) })
    if ($missing.Count -gt 0) {
        Fail ("$Label references missing files: " + ($missing -join ', '))
    }
    Write-Host "Manifest references OK ($Label): $($referenced.Count) files"
}

function Assert-ZipLayout {
    param([string]$ZipPath, [string]$Label)

    $archive = [System.IO.Compression.ZipFile]::OpenRead($ZipPath)
    try {
        $names = @($archive.Entries | ForEach-Object { $_.FullName })
        if ($names -notcontains 'manifest.json') {
            Fail "Packaging error ($Label): manifest.json is not at the archive root."
        }
        foreach ($name in $names) {
            $normalized = $name.Replace('\', '/')
            if ($normalized.StartsWith('/') -or $normalized -match '(^|/)\.\.(/|$)') {
                Fail "Packaging error ($Label): unsafe archive entry '$name'."
            }
        }
        Write-Host "Archive layout OK ($Label): $($names.Count) entries, manifest.json at root."
    }
    finally {
        $archive.Dispose()
    }
}

Write-Host 'Arbiter extension build' -ForegroundColor Green
Write-Host "Target: $Target"
Write-Host "Source: $SourceDir"

if (-not (Test-Path -LiteralPath $SourceDir -PathType Container)) {
    Fail "Source directory not found at $SourceDir"
}

$built = New-Object System.Collections.Generic.List[string]

if ($Target -in @('both', 'firefox')) {
    $manifestPath = Join-Path $SourceDir 'manifest.json'
    $manifest = Read-Manifest -Path $manifestPath -Label 'manifest.json'
    Assert-Manifest -Manifest $manifest -Label 'firefox'
    # Catch missing files that the manifest references before packaging.
    Assert-ReferencedFiles -Manifest $manifest -Dir $SourceDir -Label 'firefox'

    $outputDir = Split-Path -Parent $OutputPath
    if (-not (Test-Path -LiteralPath $outputDir -PathType Container)) {
        New-Item -ItemType Directory -Force -Path $outputDir | Out-Null
    }

    $tempZip = Join-Path ([System.IO.Path]::GetTempPath()) ('arbiter-extension-' + [guid]::NewGuid().ToString('N') + '.zip')
    try {
        # Archive the contents of extension\ (not the folder itself) so that
        # manifest.json sits at the archive root, as Firefox requires.
        Compress-Archive -Path (Join-Path $SourceDir '*') -DestinationPath $tempZip -CompressionLevel Optimal -Force

        Assert-ZipLayout -ZipPath $tempZip -Label 'firefox'

        if (Test-Path -LiteralPath $OutputPath) {
            Remove-Item -LiteralPath $OutputPath -Force
        }
        Move-Item -LiteralPath $tempZip -Destination $OutputPath -Force
        $tempZip = $null
    }
    finally {
        if ($tempZip -and (Test-Path -LiteralPath $tempZip)) {
            Remove-Item -LiteralPath $tempZip -Force -ErrorAction SilentlyContinue
        }
    }

    $size = (Get-Item -LiteralPath $OutputPath).Length
    Write-Host "Built $OutputPath ($([math]::Round($size / 1KB, 1)) KB)" -ForegroundColor Green
    $built.Add($OutputPath)
}

if ($Target -in @('both', 'chromium')) {
    $chromiumManifestSource = Join-Path $SourceDir 'manifest.chromium.json'
    $manifest = Read-Manifest -Path $chromiumManifestSource -Label 'manifest.chromium.json'
    Assert-Manifest -Manifest $manifest -Label 'chromium'
    if (-not $manifest.background -or -not $manifest.background.service_worker) {
        Fail 'manifest.chromium.json must declare background.service_worker.'
    }
    if ($manifest.browser_specific_settings) {
        Fail 'manifest.chromium.json must not declare browser_specific_settings.'
    }
    Assert-ReferencedFiles -Manifest $manifest -Dir $SourceDir -Label 'chromium'

    # Stage a clean unpacked build: copy extension\, then swap manifests.
    if (Test-Path -LiteralPath $ChromiumDir) {
        Remove-Item -LiteralPath $ChromiumDir -Recurse -Force
    }
    New-Item -ItemType Directory -Force -Path $ChromiumDir | Out-Null
    Copy-Item -Path (Join-Path $SourceDir '*') -Destination $ChromiumDir -Recurse -Force

    Remove-Item -LiteralPath (Join-Path $ChromiumDir 'manifest.json') -Force
    Remove-Item -LiteralPath (Join-Path $ChromiumDir 'manifest.chromium.json') -Force
    Copy-Item -LiteralPath $chromiumManifestSource -Destination (Join-Path $ChromiumDir 'manifest.json') -Force

    # Re-validate against the staged tree so a bad copy job can never ship.
    $stagedManifest = Read-Manifest -Path (Join-Path $ChromiumDir 'manifest.json') -Label 'dist\chromium\manifest.json'
    Assert-ReferencedFiles -Manifest $stagedManifest -Dir $ChromiumDir -Label 'chromium (staged)'

    $zipDir = Split-Path -Parent $ChromiumZipPath
    if (-not (Test-Path -LiteralPath $zipDir -PathType Container)) {
        New-Item -ItemType Directory -Force -Path $zipDir | Out-Null
    }
    if (Test-Path -LiteralPath $ChromiumZipPath) {
        Remove-Item -LiteralPath $ChromiumZipPath -Force
    }
    Compress-Archive -Path (Join-Path $ChromiumDir '*') -DestinationPath $ChromiumZipPath -CompressionLevel Optimal -Force
    Assert-ZipLayout -ZipPath $ChromiumZipPath -Label 'chromium'

    $size = (Get-Item -LiteralPath $ChromiumZipPath).Length
    Write-Host "Built $ChromiumZipPath ($([math]::Round($size / 1KB, 1)) KB)" -ForegroundColor Green
    Write-Host "Unpacked Chromium build staged at $ChromiumDir"
    $built.Add($ChromiumDir)
    $built.Add($ChromiumZipPath)
}

Write-Host ''
foreach ($path in $built) { Write-Host "Artifact: $path" -ForegroundColor Green }
if ($Target -in @('both', 'firefox')) {
    Write-Host 'Firefox: install from about:addons -> gear menu -> Install Add-on From File.'
}
if ($Target -in @('both', 'chromium')) {
    Write-Host 'Chromium: brave://extensions -> Developer mode -> Load unpacked -> dist\chromium (see docs\BROWSERS.md).'
}
