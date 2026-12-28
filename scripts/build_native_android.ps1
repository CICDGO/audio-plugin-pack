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

    [string]$AppleAuthLib = 'C:\CodaHubRuntime\apple-auth-build-android',

    [switch]$AppleAuth,

    [switch]$SkipJni,

    [switch]$SkipVerify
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
$env:CODA_APPLE_AUTH_ANDROID_LIB = $AppleAuthLib
if (-not $AppleAuth) { $env:CODA_APPLE_AUTH_SKIP = '1' } else { Remove-Item Env:CODA_APPLE_AUTH_SKIP -ErrorAction SilentlyContinue }
$env:CARGO_TARGET_DIR = $TargetDir
# Android 15+ devices can use 16 KiB pages; align every PT_LOAD to 0x4000.
$env:RUSTFLAGS = '-C link-arg=-Wl,-z,max-page-size=16384'
$readelf = Join-Path $toolchainBin 'llvm-readelf.exe'

$installed = & rustup target list --installed
$built = @()
foreach ($abi in $Abis) {
    $cfg = $abiConfig[$abi]
    $triple = $cfg.Triple
    if ($installed -notcontains $triple) {
        throw "Rust target $triple is not installed. Run: rustup target add $triple"
    }
    if ($AppleAuth -and $abi -ne 'arm64-v8a') {
        throw "Apple Store SDK (apple-auth) is only prebuilt for arm64-v8a; requested ABI '$abi' keeps pure-Rust AAC. Build arm64-v8a separately with -Abis arm64-v8a -AppleAuth."
    }
    if ($AppleAuth -and -not (Test-Path -LiteralPath (Join-Path $AppleAuthLib 'libapple_auth_sdk.a'))) {
        throw "Android apple-auth static library not found in $AppleAuthLib (set -AppleAuthLib)"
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
    if ($AppleAuth) {
        $cargoArgs += '--features'
        $cargoArgs += 'apple-auth'
        Write-Host "Building $abi with Store SDK (apple-auth): $AppleAuthLib"
    }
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
    if (-not $SkipVerify) {
        if (-not (Test-Path -LiteralPath $readelf)) {
            throw "llvm-readelf not found at $readelf; cannot verify ELF alignment/exports"
        }
        $program = & $readelf -l $so 2>&1 | Out-String
        $loadAligns = @([regex]::Matches($program, 'LOAD\s+0x[0-9a-fA-F]+\s+0x[0-9a-fA-F]+\s+0x[0-9a-fA-F]+\s+0x[0-9a-fA-F]+\s+0x[0-9a-fA-F]+\s+0x[0-9a-fA-F]+\s+(?:R E|RW |R  )\s+0x([0-9a-fA-F]+)') | ForEach-Object { $_.Groups[1].Value })
        if ($loadAligns.Count -eq 0) {
            $loadAligns = @([regex]::Matches($program, '(?m)^\s*LOAD\s+.*\s0x([0-9a-fA-F]+)\s*$') | ForEach-Object { $_.Groups[1].Value })
        }
        if ($loadAligns.Count -eq 0) {
            throw "Could not parse PT_LOAD entries from $so"
        }
        $misaligned = @($loadAligns | Where-Object { [Convert]::ToInt64($_, 16) -lt 0x4000 })
        if ($misaligned.Count -gt 0) {
            throw "Android 16 KiB alignment check failed for $so (PT_LOAD align: $($loadAligns -join ', '))"
        }
        $symbols = & $readelf --dyn-syms --wide $so 2>&1 | Out-String
        $required = @('coda_addon_abi_version', 'coda_addon_info', 'coda_addon_invoke', 'coda_addon_free',
            'coda_plugin_abi_version', 'coda_plugin_call', 'coda_plugin_buffer_free')
        foreach ($symbol in $required) {
            if ($symbols -notmatch "(?m)\s$symbol\s*$") {
                throw "Required exported symbol missing from ${so}: $symbol"
            }
        }
        if ($AppleAuth) {
            $rodata = & $readelf -p .rodata $so 2>&1 | Out-String
            foreach ($capability in @('store_resolve_alac', 'store_login_begin', 'store_login_verify', 'ring-aes256gcm-v1')) {
                if ($rodata -notmatch [regex]::Escape($capability)) {
                    throw "Store/ALAC capability marker '$capability' missing from $so"
                }
            }
        }
        Write-Host "Verified $so : PT_LOAD align = $($loadAligns -join ', ') ; ABI exports ok ; AppleAuth = $AppleAuth"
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
