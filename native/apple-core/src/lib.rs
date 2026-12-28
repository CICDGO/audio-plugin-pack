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

use std::ffi::{CStr, CString, c_char};
use std::fs;
use std::path::{Path, PathBuf};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as B64_STD;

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

// ============================================================================
// Platform-agnostic Coda Plugin Native C ABI v1
// - 3-symbol contract (`docs/plugin-native-host-spec.md`):
//     coda_plugin_abi_version / coda_plugin_call / coda_plugin_buffer_free
// - 4-symbol addon contract (`Coda-Omni/docs/PLUGIN_PROTOCOL.md` §5):
//     coda_addon_abi_version / coda_addon_info / coda_addon_invoke / coda_addon_free
// ============================================================================

struct PluginCallError {
    exit_code: i32,
    code: &'static str,
    message: String,
    widevine_only: bool,
}

impl PluginCallError {
    fn new(exit_code: i32, code: &'static str, message: impl Into<String>) -> Self {
        Self {
            exit_code,
            code,
            message: message.into(),
            widevine_only: false,
        }
    }
}

fn web_aac_exit_code(code: &str) -> i32 {
    match code {
        "login_required" => 2,
        "vip_required" => 3,
        "track_unavailable" => 4,
        "drm_protected" => 5,
        "network_error" => 6,
        _ => 7,
    }
}

fn random_hex_8() -> String {
    let mut bytes = [0u8; 8];
    if getrandom::fill(&mut bytes).is_err() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos() as u64)
            .unwrap_or(0x5eed_cafe);
        bytes = nanos.to_be_bytes();
    }
    hex::encode(bytes)
}

fn decode_hex_or_b64_field(
    req: &serde_json::Value,
    hex_key: &str,
    b64_key: &str,
    label: &str,
) -> Result<Vec<u8>, PluginCallError> {
    if let Some(hex_str) = req.get(hex_key).and_then(serde_json::Value::as_str) {
        return hex::decode(hex_str.trim())
            .map_err(|_| PluginCallError::new(1, "invalid_argument", format!("{label} 不是有效的十六进制字符串")));
    }
    if let Some(b64_str) = req.get(b64_key).and_then(serde_json::Value::as_str) {
        return B64_STD
            .decode(b64_str.trim())
            .map_err(|_| PluginCallError::new(1, "invalid_argument", format!("{label} 不是有效的 Base64 数据")));
    }
    Err(PluginCallError::new(1, "invalid_argument", format!("缺少必需参数 {label}")))
}

fn validate_work_dir(raw: &Path) -> Result<PathBuf, PluginCallError> {
    if raw.as_os_str().is_empty() {
        return Err(PluginCallError::new(1, "invalid_argument", "工作目录不能为空"));
    }
    fs::create_dir_all(raw)
        .map_err(|_| PluginCallError::new(7, "io_error", "无法创建插件工作目录"))?;
    let canonical = fs::canonicalize(raw)
        .map_err(|_| PluginCallError::new(7, "io_error", "无法规范化插件工作目录"))?;
    if !canonical.is_dir() {
        return Err(PluginCallError::new(1, "invalid_argument", "插件工作目录无效"));
    }
    Ok(canonical)
}

fn plugin_info_payload() -> serde_json::Value {
    serde_json::json!({
        "ok": true,
        "name": "itunes-core",
        "abiVersion": 1,
        "engine": media_engine_info(),
        "qualities": ["aac-256"],
        "alacPaused": true,
        "ops": ["info", "capabilities", "resolve_web_aac", "decrypt_cbc2_to_m4a"],
        "methods": ["info", "capabilities", "resolve_web_aac", "decrypt_cbc2_to_m4a"],
    })
}

fn dispatch_plugin_op(
    op: &str,
    req: &serde_json::Value,
    work_dir: Option<&Path>,
) -> Result<serde_json::Value, PluginCallError> {
    match op {
        "info" | "capabilities" => Ok(plugin_info_payload()),
        "resolve_web_aac" => {
            let track_raw = req
                .get("trackId")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("");
            let track_id = web_aac::validate_track_id(track_raw).map_err(|e| {
                PluginCallError::new(web_aac_exit_code(e.code), e.code, e.message)
            })?;
            let token_raw = req
                .get("mediaUserToken")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("");
            let token = web_aac::validate_media_user_token(token_raw).map_err(|e| {
                PluginCallError::new(web_aac_exit_code(e.code), e.code, e.message)
            })?;
            let language = req
                .get("language")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("zh-Hans-CN");
            let max_bytes = req
                .get("maxBytes")
                .and_then(serde_json::Value::as_u64)
                .and_then(|v| usize::try_from(v).ok())
                .filter(|&v| v > 0);
            let return_base64 = req
                .get("returnBase64")
                .and_then(serde_json::Value::as_bool)
                .unwrap_or(false);
            let filename = format!("aac-{}-{}.m4a", track_id, random_hex_8());

            if let Some(dir) = work_dir.filter(|_| !return_base64) {
                let canonical = validate_work_dir(dir)?;
                let out_path = canonical.join(&filename);
                let out_str = out_path.to_str().ok_or_else(|| {
                    PluginCallError::new(7, "io_error", "输出路径不是有效的 UTF-8")
                })?;
                let res = resolve_web_aac_to_file(&track_id, &token, language, out_str, max_bytes)
                    .map_err(|e| PluginCallError {
                        exit_code: web_aac_exit_code(e.code),
                        code: e.code,
                        message: e.message,
                        widevine_only: e.widevine_only,
                    })?;
                Ok(serde_json::json!({
                    "ok": true,
                    "relativePath": filename,
                    "mimeType": "audio/mp4",
                    "ext": "m4a",
                    "quality": "aac-256",
                    "bytes": res.bytes,
                    "codec": res.codec,
                    "title": res.title,
                    "artist": res.artist,
                    "album": res.album,
                    "flavor": res.flavor,
                    "requestedCodec": res.requested_codec,
                    "storefront": res.storefront,
                    "decryption": res.decryption,
                }))
            } else {
                let temp_path = std::env::temp_dir().join(&filename);
                let temp_str = temp_path.to_str().ok_or_else(|| {
                    PluginCallError::new(7, "io_error", "临时输出路径不是有效的 UTF-8")
                })?;
                let resolved = resolve_web_aac_to_file(&track_id, &token, language, temp_str, max_bytes);
                let res = match resolved {
                    Ok(r) => r,
                    Err(e) => {
                        let _ = fs::remove_file(&temp_path);
                        return Err(PluginCallError {
                            exit_code: web_aac_exit_code(e.code),
                            code: e.code,
                            message: e.message,
                            widevine_only: e.widevine_only,
                        });
                    }
                };
                let bytes = fs::read(&temp_path);
                let _ = fs::remove_file(&temp_path);
                let audio_bytes = bytes.map_err(|_| {
                    PluginCallError::new(7, "io_error", "读取解密后的音频输出失败")
                })?;
                Ok(serde_json::json!({
                    "ok": true,
                    "audioBase64": B64_STD.encode(&audio_bytes),
                    "mimeType": "audio/mp4",
                    "ext": "m4a",
                    "quality": "aac-256",
                    "bytes": audio_bytes.len(),
                    "codec": res.codec,
                    "title": res.title,
                    "artist": res.artist,
                    "album": res.album,
                    "flavor": res.flavor,
                    "requestedCodec": res.requested_codec,
                    "storefront": res.storefront,
                    "decryption": res.decryption,
                }))
            }
        }
        "decrypt_cbc2_to_m4a" => {
            let input_b64 = req
                .get("inputBase64")
                .and_then(serde_json::Value::as_str)
                .ok_or_else(|| PluginCallError::new(1, "invalid_argument", "缺少必需参数 inputBase64"))?;
            let input = B64_STD
                .decode(input_b64.trim())
                .map_err(|_| PluginCallError::new(1, "invalid_argument", "inputBase64 不是有效的 Base64 数据"))?;
            let key = decode_hex_or_b64_field(req, "keyHex", "keyBase64", "key")?;
            let iv = decode_hex_or_b64_field(req, "ivHex", "ivBase64", "iv")?;
            let return_base64 = req
                .get("returnBase64")
                .and_then(serde_json::Value::as_bool)
                .unwrap_or(false);
            let m4a = decrypt_cbc2_to_m4a(&input, &key, &iv).map_err(|e| {
                PluginCallError::new(media_error_code(e.kind), "decrypt_failed", e.message)
            })?;
            if let Some(dir) = work_dir.filter(|_| !return_base64) {
                let canonical = validate_work_dir(dir)?;
                let filename = format!("cbc2-{}.m4a", random_hex_8());
                let out_path = canonical.join(&filename);
                fs::write(&out_path, &m4a)
                    .map_err(|_| PluginCallError::new(7, "io_error", "写入解密后的 M4A 文件失败"))?;
                Ok(serde_json::json!({
                    "ok": true,
                    "relativePath": filename,
                    "mimeType": "audio/mp4",
                    "ext": "m4a",
                    "bytes": m4a.len(),
                }))
            } else {
                Ok(serde_json::json!({
                    "ok": true,
                    "audioBase64": B64_STD.encode(&m4a),
                    "mimeType": "audio/mp4",
                    "ext": "m4a",
                    "bytes": m4a.len(),
                }))
            }
        }
        _ => Err(PluginCallError::new(1, "unsupported_op", "不支持的原生操作")),
    }
}

fn cstring_into_raw(text: String) -> *mut c_char {
    let clean = text.replace('\0', "");
    CString::new(clean)
        .unwrap_or_else(|_| CString::new("{\"error\":{\"code\":\"internal\",\"message\":\"serialization error\"}}").unwrap())
        .into_raw()
}

/// Platform-agnostic Coda Plugin Native C ABI version (v1).
#[unsafe(no_mangle)]
pub extern "C" fn coda_plugin_abi_version() -> u32 {
    1
}

/// Platform-agnostic JSON-in / JSON-out plugin native call entry point (C ABI v1).
///
/// Writes a UTF-8 JSON object to `resp_json_out` on both success and failure;
/// the caller must free it with [`coda_plugin_buffer_free`].
/// Any file output is strictly confined inside `work_dir_utf8` and returned as
/// a relative filename (`relativePath`), never echoing secret tokens or keys.
///
/// # Safety
/// `op_utf8` must be a valid NUL-terminated UTF-8 C string. `req_json_utf8` and
/// `work_dir_utf8` may be null or valid NUL-terminated UTF-8 C strings.
/// `resp_json_out` must be a valid writable pointer to a `CodaBuffer`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn coda_plugin_call(
    op_utf8: *const c_char,
    req_json_utf8: *const c_char,
    work_dir_utf8: *const c_char,
    resp_json_out: *mut CodaBuffer,
) -> i32 {
    if resp_json_out.is_null() {
        return 1;
    }
    let write_buf = |val: &serde_json::Value| {
        let bytes = serde_json::to_vec(val)
            .unwrap_or_else(|_| b"{\"ok\":false,\"code\":\"internal\"}".to_vec());
        unsafe {
            *resp_json_out = CodaBuffer::from_vec(bytes);
        }
    };
    let emit_err = |err: PluginCallError| -> i32 {
        write_buf(&serde_json::json!({
            "ok": false,
            "code": err.code,
            "message": err.message,
            "widevineOnly": err.widevine_only,
        }));
        err.exit_code
    };
    if op_utf8.is_null() {
        return emit_err(PluginCallError::new(1, "invalid_argument", "缺少操作名 op"));
    }
    let Ok(op) = unsafe { CStr::from_ptr(op_utf8) }.to_str() else {
        return emit_err(PluginCallError::new(1, "invalid_argument", "操作名不是有效的 UTF-8"));
    };
    let req_str = if req_json_utf8.is_null() {
        "{}"
    } else {
        match unsafe { CStr::from_ptr(req_json_utf8) }.to_str() {
            Ok(s) if !s.trim().is_empty() => s,
            Ok(_) => "{}",
            Err(_) => {
                return emit_err(PluginCallError::new(1, "invalid_argument", "请求 JSON 不是有效的 UTF-8"));
            }
        }
    };
    let req: serde_json::Value = match serde_json::from_str::<serde_json::Value>(req_str) {
        Ok(v) if v.is_object() => v,
        _ => {
            return emit_err(PluginCallError::new(1, "invalid_argument", "请求体必须是合法 JSON 对象"));
        }
    };
    let work_dir: Option<PathBuf> = if work_dir_utf8.is_null() {
        None
    } else {
        match unsafe { CStr::from_ptr(work_dir_utf8) }.to_str() {
            Ok(s) if !s.trim().is_empty() => Some(PathBuf::from(s.trim())),
            Ok(_) => None,
            Err(_) => {
                return emit_err(PluginCallError::new(1, "invalid_argument", "工作目录路径不是有效的 UTF-8"));
            }
        }
    };
    match dispatch_plugin_op(op.trim(), &req, work_dir.as_deref()) {
        Ok(payload) => {
            write_buf(&payload);
            0
        }
        Err(err) => emit_err(err),
    }
}

/// Free a `CodaBuffer` allocated by [`coda_plugin_call`].
///
/// # Safety
/// `buffer` must be null or point to a valid `CodaBuffer` produced by this library.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn coda_plugin_buffer_free(buffer: *mut CodaBuffer) {
    unsafe { coda_apple_buffer_free(buffer) }
}

/// Coda-Omni `PLUGIN_PROTOCOL.md` §5 addon C ABI version (v1).
#[unsafe(no_mangle)]
pub extern "C" fn coda_addon_abi_version() -> u32 {
    1
}

/// Coda-Omni `PLUGIN_PROTOCOL.md` §5 addon descriptor (free with [`coda_addon_free`]).
#[unsafe(no_mangle)]
pub extern "C" fn coda_addon_info() -> *mut c_char {
    cstring_into_raw(plugin_info_payload().to_string())
}

/// Coda-Omni `PLUGIN_PROTOCOL.md` §5 addon JSON invoke entry point (free with [`coda_addon_free`]).
///
/// # Safety
/// `method` and `req_json` must be null or valid NUL-terminated UTF-8 C strings.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn coda_addon_invoke(
    method: *const c_char,
    req_json: *const c_char,
) -> *mut c_char {
    let err_envelope = |code: &str, message: &str| -> *mut c_char {
        cstring_into_raw(
            serde_json::json!({
                "error": {
                    "code": code,
                    "message": message,
                }
            })
            .to_string(),
        )
    };
    if method.is_null() {
        return err_envelope("invalid_argument", "缺少方法名 method");
    }
    let Ok(op) = unsafe { CStr::from_ptr(method) }.to_str() else {
        return err_envelope("invalid_argument", "方法名不是有效的 UTF-8");
    };
    let req_str = if req_json.is_null() {
        "{}"
    } else {
        match unsafe { CStr::from_ptr(req_json) }.to_str() {
            Ok(s) if !s.trim().is_empty() => s,
            Ok(_) => "{}",
            Err(_) => return err_envelope("invalid_argument", "请求 JSON 不是有效的 UTF-8"),
        }
    };
    let req: serde_json::Value = match serde_json::from_str::<serde_json::Value>(req_str) {
        Ok(v) if v.is_object() => v,
        _ => return err_envelope("invalid_argument", "请求体必须是合法 JSON 对象"),
    };
    match dispatch_plugin_op(op.trim(), &req, None) {
        Ok(payload) => cstring_into_raw(serde_json::json!({ "ok": payload }).to_string()),
        Err(err) => err_envelope(err.code, &err.message),
    }
}

/// Free a C string allocated by [`coda_addon_info`] or [`coda_addon_invoke`].
///
/// # Safety
/// `ptr` must be null or a pointer returned by `coda_addon_info` / `coda_addon_invoke`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn coda_addon_free(ptr: *mut c_char) {
    if !ptr.is_null() {
        drop(unsafe { CString::from_raw(ptr) });
    }
}

#[cfg(test)]
mod plugin_abi_tests {
    use super::*;

    fn read_and_free_buf(buf: &mut CodaBuffer) -> serde_json::Value {
        assert!(!buf.data.is_null() && buf.len > 0);
        let slice = unsafe { std::slice::from_raw_parts(buf.data, buf.len) };
        let parsed: serde_json::Value = serde_json::from_slice(slice).expect("valid JSON");
        unsafe { coda_plugin_buffer_free(buf) };
        assert!(buf.data.is_null() && buf.len == 0 && buf.capacity == 0);
        parsed
    }

    #[test]
    fn plugin_abi_v1_info_and_validation_never_echo_secrets() {
        assert_eq!(coda_plugin_abi_version(), 1);
        let op = CString::new("info").unwrap();
        let mut out = CodaBuffer::empty();
        let rc = unsafe { coda_plugin_call(op.as_ptr(), std::ptr::null(), std::ptr::null(), &mut out) };
        assert_eq!(rc, 0);
        let info = read_and_free_buf(&mut out);
        assert_eq!(info["ok"], true);
        assert_eq!(info["abiVersion"], 1);
        assert_eq!(info["alacPaused"], true);

        let resolve_op = CString::new("resolve_web_aac").unwrap();
        let secret_tok = "super-secret-media-user-token-0123456789";
        let bad_req = CString::new(
            serde_json::json!({ "trackId": "bad-id", "mediaUserToken": secret_tok }).to_string(),
        )
        .unwrap();
        let rc_bad = unsafe {
            coda_plugin_call(resolve_op.as_ptr(), bad_req.as_ptr(), std::ptr::null(), &mut out)
        };
        assert_ne!(rc_bad, 0);
        let err = read_and_free_buf(&mut out);
        assert_eq!(err["ok"], false);
        assert_eq!(err["code"], "track_unavailable");
        assert!(!err.to_string().contains(secret_tok));
    }

    #[test]
    fn plugin_abi_v1_decrypt_cbc2_writes_scoped_relative_file_and_base64() {
        let key = [0x11u8; 16];
        let iv = [0x22u8; 16];
        let p0: Vec<u8> = (1u8..=48).collect();
        let source = cbc2::tests::build_synthetic_cbc2_fmp4(b"cbc2", b"mp4a", &key, &iv, &[&p0]);

        let work = std::env::temp_dir().join(format!("coda-plugin-abi-test-{}", random_hex_8()));
        let work_c = CString::new(work.to_str().unwrap()).unwrap();
        let op = CString::new("decrypt_cbc2_to_m4a").unwrap();
        let req = CString::new(
            serde_json::json!({
                "inputBase64": B64_STD.encode(&source),
                "keyHex": hex::encode(key),
                "ivHex": hex::encode(iv),
            })
            .to_string(),
        )
        .unwrap();

        let mut out = CodaBuffer::empty();
        let rc = unsafe { coda_plugin_call(op.as_ptr(), req.as_ptr(), work_c.as_ptr(), &mut out) };
        assert_eq!(rc, 0);
        let res = read_and_free_buf(&mut out);
        assert_eq!(res["ok"], true);
        let rel = res["relativePath"].as_str().unwrap();
        assert!(!rel.contains('/') && !rel.contains('\\') && rel.ends_with(".m4a"));
        let disk_bytes = fs::read(work.join(rel)).unwrap();
        assert_eq!(disk_bytes.len(), res["bytes"].as_u64().unwrap() as usize);
        let _ = fs::remove_dir_all(&work);

        // Also verify Base64 mode (without work_dir) and coda_addon_* 4-symbol ABI.
        let rc_b64 = unsafe { coda_plugin_call(op.as_ptr(), req.as_ptr(), std::ptr::null(), &mut out) };
        assert_eq!(rc_b64, 0);
        let res_b64 = read_and_free_buf(&mut out);
        assert_eq!(
            B64_STD.decode(res_b64["audioBase64"].as_str().unwrap()).unwrap(),
            disk_bytes
        );

        assert_eq!(coda_addon_abi_version(), 1);
        let info_ptr = coda_addon_info();
        let info_str = unsafe { CStr::from_ptr(info_ptr) }.to_str().unwrap().to_owned();
        unsafe { coda_addon_free(info_ptr) };
        let info_val: serde_json::Value = serde_json::from_str(&info_str).unwrap();
        assert_eq!(info_val["abiVersion"], 1);

        let inv_ptr = unsafe { coda_addon_invoke(op.as_ptr(), req.as_ptr()) };
        let inv_str = unsafe { CStr::from_ptr(inv_ptr) }.to_str().unwrap().to_owned();
        unsafe { coda_addon_free(inv_ptr) };
        let inv_val: serde_json::Value = serde_json::from_str(&inv_str).unwrap();
        assert_eq!(
            B64_STD.decode(inv_val["ok"]["audioBase64"].as_str().unwrap()).unwrap(),
            disk_bytes
        );
    }
}
