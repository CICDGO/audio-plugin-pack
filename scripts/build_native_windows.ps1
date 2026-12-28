[CmdletBinding()]
param(
    [ValidateSet('debug', 'release')]
    [string]$Profile = 'release',

    [switch]$Offline,

    [string]$OutDir = '',

    # v1.4.2 Windows native package includes the Store/ALAC bridge and DPAPI
    # persistent session support. Use -PureAac for the legacy pure-Rust AAC core.
    [switch]$PureAac,

    # Build only the cdylib (coda_apple_core.dll) so an already-running legacy
    # CLI worker (coda-apple-core.exe) is never overwritten.
    [switch]$LibOnly
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
$manifest = Join-Path $repoRoot 'native\apple-core\Cargo.toml'

$cargoArgs = @('build', '--locked', '--manifest-path', $manifest)
if ($Profile -eq 'release') {
    $cargoArgs += '--release'
}
if ($Offline) {
    $cargoArgs += '--offline'
}
if (-not $PureAac) {
    $cargoArgs += '--features'
    $cargoArgs += 'apple-auth'
}
if ($LibOnly) {
    $cargoArgs += '--lib'
}

$flavor = if ($PureAac) { 'pure-Rust AAC' } else { 'Store ALAC + DPAPI session (apple-auth)' }
Write-Host "Building coda-apple-core ($Profile, $flavor, lib-only=$LibOnly)..."
& cargo @cargoArgs
if ($LASTEXITCODE -ne 0) {
    throw "cargo build failed (exit $LASTEXITCODE)"
}

$targetDir = Join-Path $repoRoot "native\apple-core\target\$Profile"
$exe = Join-Path $targetDir 'coda-apple-core.exe'
$dll = Join-Path $targetDir 'coda_apple_core.dll'
if (-not (Test-Path -LiteralPath $dll) -or (-not $LibOnly -and -not (Test-Path -LiteralPath $exe))) {
    throw "Expected Windows outputs not found in $targetDir"
}

if (-not [string]::IsNullOrWhiteSpace($OutDir)) {
    New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
    if (-not $LibOnly) {
        Copy-Item -LiteralPath $exe -Destination (Join-Path $OutDir 'coda-apple-core.exe') -Force
    }
    Copy-Item -LiteralPath $dll -Destination (Join-Path $OutDir 'itunes_core.dll') -Force
    Copy-Item -LiteralPath $dll -Destination (Join-Path $OutDir 'coda_apple_core.dll') -Force
    Write-Host "Copied Windows artifacts -> $OutDir"
}

Write-Host "Windows core ready ($flavor):"
if (-not $LibOnly) {
    Write-Host "  - $exe ($((Get-Item -LiteralPath $exe).Length) bytes)"
}
Write-Host "  - $dll ($((Get-Item -LiteralPath $dll).Length) bytes)"
