//! Link the vendored, MIT-licensed Apple Account SDK on Windows.
//!
//! The CMake-built static libraries live in the caller-provided
//! `CODA_APPLE_AUTH_LIB` directory (produced by scripts/build_native_windows.ps1).
//! On non-Windows targets the SDK is not linked; the Rust media core remains
//! fully functional, while Store auth is supplied by a platform-native bridge.

use std::path::PathBuf;

fn main() {
    println!("cargo:rerun-if-env-changed=CODA_APPLE_AUTH_LIB");
    println!("cargo:rerun-if-env-changed=CODA_APPLE_AUTH_SKIP");
    if std::env::var("CARGO_FEATURE_APPLE_AUTH").is_err() {
        return;
    }
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("windows") {
        return;
    }
    if std::env::var("CODA_APPLE_AUTH_SKIP").as_deref() == Ok("1") {
        println!("cargo:warning=CODA_APPLE_AUTH_SKIP=1: Apple Account SDK not linked");
        return;
    }
    let lib_dir = std::env::var("CODA_APPLE_AUTH_LIB")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from(
            "C:/CodaHubRuntime/apple-auth-build-win-ninja",
        ));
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
    // C++ runtime: the MSVC-built SDK carries its /DEFAULTLIB directives;
    // non-Windows hosts have no SDK linked here.
    for lib in ["advapi32", "crypt32", "bcrypt", "user32", "ole32", "ws2_32", "shlwapi"] {
        println!("cargo:rustc-link-lib={lib}");
    }
}
