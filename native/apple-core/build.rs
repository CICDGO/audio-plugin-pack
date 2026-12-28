//! Link the vendored, MIT-licensed Apple Account SDK for Store ALAC.
//!
//! * Windows: MSVC static libraries live in the caller-provided
//!   `CODA_APPLE_AUTH_LIB` directory (see `scripts/build_native_windows.ps1`).
//! * Android arm64-v8a: NDK arm64 static libraries live in
//!   `CODA_APPLE_AUTH_ANDROID_LIB` (default `C:/CodaHubRuntime/apple-auth-build-android`,
//!   API 26 CMake build with ANDROID_STL=c++_static). Other Android ABIs have no
//!   prebuilt SDK and keep the pure-Rust media/AAC core.
//! * All other targets keep the pure-Rust media/AAC core; Store auth is not
//!   linked and is not advertised by `info`.
//!
//! `CODA_APPLE_AUTH_SKIP=1` remains an explicit opt-out for native experiments.

use std::path::PathBuf;

fn env_path(name: &str) -> Option<PathBuf> {
    std::env::var(name).ok().filter(|v| !v.trim().is_empty()).map(PathBuf::from)
}

fn main() {
    for key in [
        "CODA_APPLE_AUTH_LIB",
        "CODA_APPLE_AUTH_ANDROID_LIB",
        "CODA_APPLE_AUTH_SKIP",
        "ANDROID_NDK_HOME",
        "ANDROID_NDK_ROOT",
        "CARGO_CFG_TARGET_OS",
        "CARGO_CFG_TARGET_ARCH",
    ] {
        println!("cargo:rerun-if-env-changed={key}");
    }
    if std::env::var("CARGO_FEATURE_APPLE_AUTH").is_err() {
        return;
    }
    if std::env::var("CODA_APPLE_AUTH_SKIP").as_deref() == Ok("1") {
        println!("cargo:warning=CODA_APPLE_AUTH_SKIP=1: Apple Account SDK not linked");
        return;
    }
    let target_os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    let target_arch = std::env::var("CARGO_CFG_TARGET_ARCH").unwrap_or_default();
    if target_os == "windows" {
        link_windows();
    } else if target_os == "android" && target_arch == "aarch64" {
        link_android_arm64();
    } else {
        println!(
            "cargo:warning=apple-auth SDK is only prebuilt for Windows and Android arm64-v8a; continuing without Store SDK on {target_os}/{target_arch}"
        );
    }
}

fn link_windows() {
    let lib_dir = env_path("CODA_APPLE_AUTH_LIB")
        .unwrap_or_else(|| PathBuf::from("C:/CodaHubRuntime/apple-auth-build-win-ninja"));
    println!("cargo:rustc-link-search=native={}", lib_dir.display());
    let deps = lib_dir.join("_deps");
    let mbed = deps.join("mbedtls-build").join("library");
    if mbed.is_dir() {
        println!("cargo:rustc-link-search=native={}", mbed.display());
    }
    println!("cargo:rustc-link-lib=static=apple_auth_sdk");
    println!("cargo:rustc-link-lib=static=plist");
    println!("cargo:rustc-link-lib=static=mbedx509");
    println!("cargo:rustc-link-lib=static=mbedcrypto");
    // C++ runtime: the MSVC-built SDK carries its /DEFAULTLIB directives.
    for lib in ["advapi32", "crypt32", "bcrypt", "user32", "ole32", "ws2_32", "shlwapi"] {
        println!("cargo:rustc-link-lib={lib}");
    }
}

fn link_android_arm64() {
    let lib_dir = env_path("CODA_APPLE_AUTH_ANDROID_LIB")
        .unwrap_or_else(|| PathBuf::from("C:/CodaHubRuntime/apple-auth-build-android"));
    if !lib_dir.join("libapple_auth_sdk.a").is_file() {
        panic!(
            "Android arm64 apple-auth static library not found in {}. Set CODA_APPLE_AUTH_ANDROID_LIB or pass -AppleAuthAndroidLib to scripts/build_native_android.ps1",
            lib_dir.display()
        );
    }
    println!("cargo:rustc-link-search=native={}", lib_dir.display());
    let mbed = lib_dir.join("_deps").join("mbedtls-build").join("library");
    if mbed.is_dir() {
        println!("cargo:rustc-link-search=native={}", mbed.display());
    }
    // C++ static runtime bundled with the Android NDK sysroot. The SDK is built
    // with -fPIC -fvisibility=hidden and ANDROID_STL=c++_static (API 26).
    let ndk = env_path("ANDROID_NDK_HOME").or_else(|| env_path("ANDROID_NDK_ROOT"));
    let mut have_cxx = false;
    if let Some(ndk) = ndk {
        let sysroot_lib = ndk
            .join("toolchains")
            .join("llvm")
            .join("prebuilt")
            .join("windows-x86_64")
            .join("sysroot")
            .join("usr")
            .join("lib")
            .join("aarch64-linux-android");
        if sysroot_lib.join("libc++_static.a").is_file() {
            println!("cargo:rustc-link-search=native={}", sysroot_lib.display());
            have_cxx = true;
        }
    }
    if !have_cxx {
        println!(
            "cargo:warning=NDK aarch64 sysroot libc++_static.a not located via ANDROID_NDK_HOME; relying on the Android linker's default C++ runtime search paths"
        );
    }
    // Static libraries are order sensitive for GNU/LLD: SDK -> plist/mbed -> C++ runtime.
    println!("cargo:rustc-link-lib=static=apple_auth_sdk");
    println!("cargo:rustc-link-lib=static=plist");
    println!("cargo:rustc-link-lib=static=mbedx509");
    println!("cargo:rustc-link-lib=static=mbedcrypto");
    println!("cargo:rustc-link-lib=static=mbedtls");
    println!("cargo:rustc-link-lib=static=c++_static");
    println!("cargo:rustc-link-lib=static=c++abi");
    for lib in ["dl", "log", "m"] {
        println!("cargo:rustc-link-lib={lib}");
    }
}
