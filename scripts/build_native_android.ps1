[CmdletBinding()]
param(
    [string[]]$Abis = @('arm64-v8a'),

    [ValidateSet('debug', 'release')]
    [string]$Profile = 'release',

    [ValidateRange(21, 35)]
    [int]$ApiLevel = 26,

    [string]$Ndk = $env:ANDROID_NDK_HOME,

    [string]$TargetDir = 'C:\CodaHubRuntime\coda-apple-core-android-target',

    [string]$OutDir = 'C:\CodaHubRuntime\coda-apple-android-out\jniLibs',

    [switch]$SkipJni
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
$manifest = Join-Path $repoRoot 'native\apple-core\Cargo.toml'
$jniSource = Join-Path $repoRoot 'native\apple-core\android\jni\coda_apple_android.c'

if ([string]::IsNullOrWhiteSpace($Ndk)) {
    if (Test-Path -LiteralPath 'C:\CodaHubRuntime\android-ndk\source.properties') {
        $Ndk = 'C:\CodaHubRuntime\android-ndk'
    } elseif (Test-Path -LiteralPath 'D:\Android\Sdk\ndk') {
        $Ndk = Get-ChildItem -LiteralPath 'D:\Android\Sdk\ndk' -Directory |
            Sort-Object Name -Descending |
            Select-Object -First 1 -ExpandProperty FullName
    }
}
if ([string]::IsNullOrWhiteSpace($Ndk) -or
    -not (Test-Path -LiteralPath (Join-Path $Ndk 'source.properties'))) {
    throw 'Android NDK not found. Pass -Ndk <path> or set ANDROID_NDK_HOME.'
}

$toolchainBin = Join-Path $Ndk 'toolchains\llvm\prebuilt\windows-x86_64\bin'
$abiConfig = @{
    'arm64-v8a'   = @{ Triple = 'aarch64-linux-android';     Clang = "aarch64-linux-android$ApiLevel-clang.cmd" }
    'armeabi-v7a' = @{ Triple = 'armv7-linux-androideabi';   Clang = "armv7a-linux-androideabi$ApiLevel-clang.cmd" }
    'x86_64'      = @{ Triple = 'x86_64-linux-android';      Clang = "x86_64-linux-android$ApiLevel-clang.cmd" }
}
$resolvedAbis = @()
foreach ($entry in $Abis) {
    foreach ($part in ($entry -split ',')) {
        $trimmed = $part.Trim()
        if ([string]::IsNullOrWhiteSpace($trimmed)) { continue }
        if (-not $abiConfig.ContainsKey($trimmed)) {
            throw "Unsupported ABI '$trimmed'. Supported ABIs: arm64-v8a, armeabi-v7a, x86_64"
        }
        if ($resolvedAbis -notcontains $trimmed) { $resolvedAbis += $trimmed }
    }
}
if ($resolvedAbis.Count -eq 0) {
    throw 'At least one ABI must be specified.'
}
$Abis = $resolvedAbis

$env:ANDROID_NDK_HOME = $Ndk
$env:ANDROID_NDK_ROOT = $Ndk
$env:CODA_APPLE_AUTH_SKIP = '1'
$env:CARGO_TARGET_DIR = $TargetDir
# Android 15+ devices can use 16 KiB pages; align every PT_LOAD to 0x4000.
$env:RUSTFLAGS = '-C link-arg=-Wl,-z,max-page-size=16384'

$installed = & rustup target list --installed
$built = @()
foreach ($abi in $Abis) {
    $cfg = $abiConfig[$abi]
    $triple = $cfg.Triple
    if ($installed -notcontains $triple) {
        throw "Rust target $triple is not installed. Run: rustup target add $triple"
    }
    $cc = Join-Path $toolchainBin $cfg.Clang
    if (-not (Test-Path -LiteralPath $cc)) {
        throw "NDK compiler wrapper not found: $cc (check -Ndk and -ApiLevel)"
    }

    $envTarget = $triple.Replace('-', '_')
    Set-Item -Path "Env:CC_$($envTarget)" -Value $cc
    Set-Item -Path "Env:AR_$($envTarget)" -Value (Join-Path $toolchainBin 'llvm-ar.exe')
    Set-Item -Path "Env:CARGO_TARGET_$($envTarget.ToUpperInvariant())_LINKER" -Value $cc

    $cargoArgs = @('build', '--locked', '--manifest-path', $manifest, '--lib',
        '--target', $triple, '--no-default-features')
    if ($Profile -eq 'release') {
        $cargoArgs += '--release'
    }
    & cargo @cargoArgs
    if ($LASTEXITCODE -ne 0) {
        throw "cargo build failed for $triple (exit $LASTEXITCODE)"
    }

    $so = Join-Path $TargetDir "$triple\$Profile\libcoda_apple_core.so"
    if (-not (Test-Path -LiteralPath $so)) {
        throw "Expected core library was not produced: $so"
    }
    $abiOut = Join-Path $OutDir $abi
    New-Item -ItemType Directory -Force -Path $abiOut | Out-Null
    Copy-Item -LiteralPath $so -Destination (Join-Path $abiOut 'libcoda_apple_core.so') -Force

    if (-not $SkipJni) {
        if (-not (Test-Path -LiteralPath $jniSource)) {
            throw "JNI wrapper source not found: $jniSource"
        }
        $jniSo = Join-Path $abiOut 'libcoda_apple_android.so'
        & $cc -std=c11 -O2 -fPIC -shared '-Wl,--no-undefined' `
            '-Wl,-soname,libcoda_apple_android.so' '-Wl,-z,max-page-size=16384' `
            $jniSource "-L$abiOut" -lcoda_apple_core -o $jniSo
        if ($LASTEXITCODE -ne 0) {
            throw "JNI wrapper build failed for $abi (exit $LASTEXITCODE)"
        }
    }
    $built += $abi
    Write-Host "Built $abi -> $abiOut"
}
Write-Host "Android core build complete ($($built -join ', '), $Profile, API $ApiLevel)."
