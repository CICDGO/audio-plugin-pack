[CmdletBinding()]
param(
    [ValidateSet('debug', 'release')]
    [string]$Profile = 'release',

    [switch]$Offline,

    [string]$OutDir = ''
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

Write-Host "Building coda-apple-core ($Profile, pure-Rust AAC 256K / FairPlay v3 ABI)..."
& cargo @cargoArgs
if ($LASTEXITCODE -ne 0) {
    throw "cargo build failed (exit $LASTEXITCODE)"
}

$targetDir = Join-Path $repoRoot "native\apple-core\target\$Profile"
$exe = Join-Path $targetDir 'coda-apple-core.exe'
$dll = Join-Path $targetDir 'coda_apple_core.dll'
if (-not (Test-Path -LiteralPath $exe) -or -not (Test-Path -LiteralPath $dll)) {
    throw "Expected Windows outputs not found in $targetDir"
}

if (-not [string]::IsNullOrWhiteSpace($OutDir)) {
    New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
    Copy-Item -LiteralPath $exe -Destination (Join-Path $OutDir 'coda-apple-core.exe') -Force
    Copy-Item -LiteralPath $dll -Destination (Join-Path $OutDir 'coda_apple_core.dll') -Force
    Write-Host "Copied Windows artifacts -> $OutDir"
}

Write-Host "Windows pure-Rust core ready:"
Write-Host "  - $exe ($((Get-Item -LiteralPath $exe).Length) bytes)"
Write-Host "  - $dll ($((Get-Item -LiteralPath $dll).Length) bytes)"
