//! Shared native Apple Music media-processing & FairPlay AAC 256K core.
//!
//! - FairPlay SPC v2 generation & CKC v1 unwrapping (`fairplay_license.rs`, adapted from
//!   SyngUp/Kotone MIT).
//! - Pure-Rust local AAC 256K resolver (`web_aac.rs` + `cbc2.rs`) using `media-user-token`
//!   for both Windows Hub and standalone Android clients (no Python, FFmpeg, wrapper, or
//!   C++ SDK required).
//! - CBCS/CENC decryptor, seekable MP4 remuxer and ALAC END-frame repair adapted from
//!   Gamdl 5.0 (MIT); see `LICENSES/Gamdl-MIT.txt` and `LICENSES/Kotone-MIT.txt`.

mod alac;
#[cfg(feature = "apple-auth")]
pub mod apple_auth;
pub mod cbc2;
mod decrypt;
pub mod fairplay_license;
mod fairplay_session_constants;
mod input;
mod media;
mod remux;
#[cfg(feature = "apple-auth")]
pub mod store_alac;
mod store_playback;
pub mod web_aac;

use std::ffi::{CStr, c_char};

pub use cbc2::decrypt_cbc2_to_m4a;
pub use media::{
    DecryptInput, MediaError, MediaOutput, PrefetchPolicy, QualityProfile, decrypt_fmp4,
    decrypt_to_m4a, media_engine_info,
};
pub use store_playback::store_playback_proof;
pub use web_aac::{WebAacError, WebAacResult, resolve_web_aac_to_file};
#[cfg(feature = "apple-auth")]
pub use apple_auth::{AppleAuthClient, decode_store_body};

/// Opaque owned byte buffer exchanged across the C ABI.
#[repr(C)]
pub struct CodaBuffer {
    pub data: *mut u8,
    pub len: usize,
    pub capacity: usize,
}

impl CodaBuffer {
    fn empty() -> Self {
        Self {
            data: std::ptr::null_mut(),
            len: 0,
            capacity: 0,
        }
    }

    fn from_vec(vec: Vec<u8>) -> Self {
        let mut boxed = vec.into_boxed_slice();
        let len = boxed.len();
        let data = boxed.as_mut_ptr();
        std::mem::forget(boxed);
        Self {
            data,
            len,
            capacity: len,
        }
    }
}

fn profile_from_u32(value: u32) -> Option<QualityProfile> {
    match value {
        0 => Some(QualityProfile::AlacEnhancedHls),
        1 => Some(QualityProfile::AlacAssetHls),
        2 => Some(QualityProfile::AlacMusicVideoHls),
        _ => None,
    }
}

/// Return a code suitable for C/FFI error mapping.
fn media_error_code(kind: media::ErrorKind) -> i32 {
    match kind {
        media::ErrorKind::InvalidArgument => 1,
        media::ErrorKind::MalformedMedia => 2,
        media::ErrorKind::UnsupportedMedia => 3,
        media::ErrorKind::CryptoFailure => 4,
        media::ErrorKind::IoFailure => 5,
    }
}

/// Decrypt an fMP4 buffer and return a newly allocated M4A buffer.
///
/// The caller owns `output` on success and must release it with
/// [`coda_apple_buffer_free`]. On failure `output` is left empty.
///
/// # Safety
/// Input pointers must reference contiguous readable buffers of the stated
/// lengths (`input_len`/`key_len`), and `output` must be a valid writable
/// pointer to a `CodaBuffer`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn coda_apple_decrypt_to_m4a(
    input: *const u8,
    input_len: usize,
    key: *const u8,
    key_len: usize,
    profile: u32,
    repair_alac: i32,
    output: *mut CodaBuffer,
) -> i32 {
    if input.is_null() || key.is_null() || output.is_null() || input_len == 0 {
        return 1;
    }
    let source = unsafe { std::slice::from_raw_parts(input, input_len) };
    let key_slice = unsafe { std::slice::from_raw_parts(key, key_len) };
    let Some(profile) = profile_from_u32(profile) else {
        return 1;
    };
    let options = DecryptInput {
        profile,
        prefetch: PrefetchPolicy::EnhancedSongOnly,
        repair_alac: repair_alac != 0,
    };
    match decrypt_to_m4a(source, key_slice, options) {
        Ok(result) => {
            unsafe {
                *output = CodaBuffer::from_vec(result.bytes);
            }
            0
        }
        Err(error) => {
            unsafe {
                *output = CodaBuffer::empty();
            }
            media_error_code(error.kind)
        }
    }
}

/// Decrypt an fMP4 buffer in place and return the decrypted fMP4 buffer.
///
/// # Safety
/// Same pointer contract as [`coda_apple_decrypt_to_m4a`].
#[unsafe(no_mangle)]
pub unsafe extern "C" fn coda_apple_decrypt_fmp4(
    input: *const u8,
    input_len: usize,
    key: *const u8,
    key_len: usize,
    profile: u32,
    output: *mut CodaBuffer,
) -> i32 {
    if input.is_null() || key.is_null() || output.is_null() || input_len == 0 {
        return 1;
    }
    let source = unsafe { std::slice::from_raw_parts(input, input_len) };
    let key_slice = unsafe { std::slice::from_raw_parts(key, key_len) };
    let Some(profile) = profile_from_u32(profile) else {
        return 1;
    };
    let options = DecryptInput {
        profile,
        prefetch: PrefetchPolicy::EnhancedSongOnly,
        repair_alac: false,
    };
    match decrypt_fmp4(source, key_slice, options) {
        Ok(bytes) => {
            unsafe {
                *output = CodaBuffer::from_vec(bytes);
            }
            0
        }
        Err(error) => {
            unsafe {
                *output = CodaBuffer::empty();
            }
            media_error_code(error.kind)
        }
    }
}

/// Decrypt a legacy FairPlay `cbc2` AAC fMP4 buffer and return a standalone seekable M4A.
///
/// # Safety
/// `input`, `key` (16 bytes), and `iv` (16 bytes) must point to readable buffers of the
/// stated lengths; `output` must be a valid writable pointer to a `CodaBuffer`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn coda_apple_decrypt_cbc2_to_m4a(
    input: *const u8,
    input_len: usize,
    key: *const u8,
    key_len: usize,
    iv: *const u8,
    iv_len: usize,
    output: *mut CodaBuffer,
) -> i32 {
    if input.is_null() || key.is_null() || iv.is_null() || output.is_null() || input_len == 0 {
        return 1;
    }
    let source = unsafe { std::slice::from_raw_parts(input, input_len) };
    let key_slice = unsafe { std::slice::from_raw_parts(key, key_len) };
    let iv_slice = unsafe { std::slice::from_raw_parts(iv, iv_len) };
    match decrypt_cbc2_to_m4a(source, key_slice, iv_slice) {
        Ok(bytes) => {
            unsafe {
                *output = CodaBuffer::from_vec(bytes);
            }
            0
        }
        Err(error) => {
            unsafe {
                *output = CodaBuffer::empty();
            }
            media_error_code(error.kind)
        }
    }
}

/// Resolve an Apple Music catalog track to a local plaintext AAC 256K M4A file
/// completely locally (no Python, FFmpeg, wrapper, or PC Hub required).
///
/// Writes a UTF-8 JSON result object to `result_json_out` on both success and failure
/// (the caller must free `result_json_out` with [`coda_apple_buffer_free`]).
/// Returns `0` on success, non-zero on failure. Never echoes `media_user_token`.
///
/// # Safety
/// `track_id`, `media_user_token`, `output_path` (and optional `language`, may be null)
/// must be valid null-terminated UTF-8 C strings. `result_json_out` must be a valid
/// writable pointer to a `CodaBuffer`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn coda_apple_resolve_web_aac_to_file(
    track_id: *const c_char,
    media_user_token: *const c_char,
    language: *const c_char,
    output_path: *const c_char,
    max_bytes: usize,
    result_json_out: *mut CodaBuffer,
) -> i32 {
    if result_json_out.is_null() {
        return 1;
    }
    let emit_err = |code: &str, message: &str, widevine_only: bool| -> i32 {
        let payload = serde_json::json!({
            "ok": false,
            "code": code,
            "message": message,
            "widevineOnly": widevine_only,
        });
        let bytes = serde_json::to_vec(&payload).unwrap_or_else(|_| b"{\"ok\":false,\"code\":\"decrypt_failed\"}".to_vec());
        unsafe {
            *result_json_out = CodaBuffer::from_vec(bytes);
        }
        match code {
            "login_required" => 2,
            "vip_required" => 3,
            "track_unavailable" => 4,
            "drm_protected" => 5,
            "network_error" => 6,
            _ => 7,
        }
    };
    if track_id.is_null() || media_user_token.is_null() || output_path.is_null() {
        return emit_err("track_unavailable", "缺少必需参数", false);
    }
    let Ok(track_id_str) = unsafe { CStr::from_ptr(track_id) }.to_str() else {
        return emit_err("track_unavailable", "曲目 ID 不是有效的 UTF-8", false);
    };
    let Ok(token_str) = unsafe { CStr::from_ptr(media_user_token) }.to_str() else {
        return emit_err("login_required", "授权令牌不是有效的 UTF-8", false);
    };
    let lang_str = if language.is_null() {
        "zh-Hans-CN"
    } else {
        unsafe { CStr::from_ptr(language) }
            .to_str()
            .unwrap_or("zh-Hans-CN")
    };
    let Ok(out_str) = unsafe { CStr::from_ptr(output_path) }.to_str() else {
        return emit_err("decrypt_failed", "输出路径不是有效的 UTF-8", false);
    };

    let limit = if max_bytes == 0 { None } else { Some(max_bytes) };
    match resolve_web_aac_to_file(track_id_str, token_str, lang_str, out_str, limit) {
        Ok(result) => {
            let bytes = serde_json::to_vec(&result)
                .unwrap_or_else(|_| b"{\"ok\":true}".to_vec());
            unsafe {
                *result_json_out = CodaBuffer::from_vec(bytes);
            }
            0
        }
        Err(error) => emit_err(error.code, &error.message, error.widevine_only),
    }
}

/// Free a buffer returned by this library. Passing a null data pointer is a
/// no-op; the struct is always zeroed afterwards.
///
/// # Safety
/// `buffer` must be null or point to a valid `CodaBuffer` produced by this
/// library and not yet freed.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn coda_apple_buffer_free(buffer: *mut CodaBuffer) {
    if buffer.is_null() {
        return;
    }
    let slot = unsafe { &mut *buffer };
    if !slot.data.is_null() {
        let slice = std::ptr::slice_from_raw_parts_mut(slot.data, slot.len);
        drop(unsafe { Box::from_raw(slice) });
    }
    slot.data = std::ptr::null_mut();
    slot.len = 0;
    slot.capacity = 0;
}

/// Generate a 708-byte Store subscription playback proof.
///
/// # Safety
/// `machine_id` (18B), `profile_data` (60B), and `output` (708B) must be
/// readable/writable contiguous buffers.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn coda_apple_store_playback_proof(
    dsid: u64,
    machine_id: *const u8,
    profile_data: *const u8,
    sync_type: u32,
    now: u64,
    output: *mut u8,
) -> i32 {
    if machine_id.is_null() || profile_data.is_null() || output.is_null() {
        return 1;
    }
    let machine = unsafe { std::slice::from_raw_parts(machine_id, 18) };
    let profile = unsafe { std::slice::from_raw_parts(profile_data, 60) };
    match store_playback_proof(dsid, machine, profile, sync_type, now) {
        Ok(packet) => {
            unsafe {
                std::ptr::copy_nonoverlapping(packet.as_ptr(), output, packet.len());
            }
            0
        }
        Err(_) => 1,
    }
}

/// C ABI version for host language bindings.
/// v3 adds `coda_apple_decrypt_cbc2_to_m4a` and `coda_apple_resolve_web_aac_to_file`.
#[unsafe(no_mangle)]
pub extern "C" fn coda_apple_core_version() -> u32 {
    3
}
