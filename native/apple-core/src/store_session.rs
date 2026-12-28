//! Persistent Store session support for the self-contained Coda Apple native core.
//!
//! Full AppleAuth SDK state snapshots are sealed through the cross-platform
//! `store_seal` layer before they are returned to the plugin host for storage
//! in declared `coda.secrets` slots. Windows uses current-user DPAPI
//! (`CryptProtectData`); other targets use `ring` AES-256-GCM with a random
//! 256-bit key kept in a separate secret slot. The plugin JavaScript never
//! persists an unsealed snapshot and passwords never persist at all.
//!
//! This module is compiled only when the optional `apple-auth` feature is on.
//! The pure-Rust media/AAC core remains available without that feature.

use serde_json::{Value, json};

use crate::apple_auth::AppleAuthClient;
use crate::store_alac::resolve_store_alac;
use crate::store_seal::{self, OpenedSealed, active_scheme};

const PROBE_TRACK_ID: &str = "6771326787";
const MAX_PASSWORD_BYTES: usize = 1024;
const MAX_EMAIL_CHARS: usize = 320;

/// Seal the current client snapshot with `key` (non-Windows) or DPAPI
/// (Windows). On non-Windows a missing key creates a fresh AES-256-GCM key.
fn seal_with_key(
    client: &AppleAuthClient,
    key: Option<&str>,
) -> Result<(String, Option<String>), String> {
    store_seal::seal_snapshot(client, key)
        .map_err(|_| "decrypt_failed: sealing Store session failed".to_string())
}

/// Attach the sealed snapshot and optional per-session key to a JSON reply.
fn attach_session(value: &mut Value, sealed: String, key: Option<String>) {
    if let Some(map) = value.as_object_mut() {
        map.insert("sealedSession".to_string(), Value::String(sealed));
        if let Some(key) = key.filter(|k| !k.is_empty()) {
            map.insert("sessionKey".to_string(), Value::String(key));
        }
        map.insert(
            "storePersistence".to_string(),
            Value::String(active_scheme().to_string()),
        );
    }
}

#[cfg(windows)]
fn seal_snapshot(client: &AppleAuthClient) -> Result<String, String> {
    seal_with_key(client, None).map(|(sealed, _)| sealed)
}

fn fixed_error(code: &str, message: &str, clear_saved: bool) -> Value {
    json!({
        "ok": false,
        "loggedIn": false,
        "code": code,
        "message": message,
        "clearSaved": clear_saved,
    })
}

fn storefront_of(client: &AppleAuthClient) -> String {
    client
        .store_session_info()
        .ok()
        .and_then(|info| info.get("storefront").and_then(Value::as_str).map(str::to_owned))
        .map(|v| v.trim().chars().take(48).collect::<String>())
        .unwrap_or_default()
}

fn classify_native_error(error: &str) -> (&'static str, &'static str) {
    if error.starts_with("two_factor_required") {
        ("two_factor_required", "Apple 要求输入双重认证验证码")
    } else if error.starts_with("login_failed") {
        ("login_failed", "Apple Account 登录失败，请检查账号、密码或验证码")
    } else if error.starts_with("login_required") {
        ("login_required", "Apple Store 登录态不存在或已失效")
    } else if error.starts_with("vip_required") {
        ("vip_required", "当前 Apple Music 账号没有有效的整曲许可")
    } else if error.starts_with("track_unavailable") {
        ("track_unavailable", "该曲目在当前区服或账号下不可用")
    } else if error.starts_with("drm_protected") {
        ("drm_protected", "Apple 未授予该音质的 FairPlay 播放许可")
    } else if error.starts_with("quality_unsupported") {
        ("quality_unsupported", "当前曲目没有可用的无损 ALAC 变体")
    } else if error.starts_with("rate_limited") {
        ("rate_limited", "请求过于频繁，请稍后再试")
    } else if error.starts_with("network_error")
        || error.starts_with("Store transport")
        || error.starts_with("fetch ")
    {
        ("network_error", "连接 Apple 服务失败，请检查网络后重试")
    } else {
        ("decrypt_failed", "Apple Music 原生解码失败")
    }
}

/// Check a saved Store session. With `probe=true`, issue one harmless signed
/// Store catalog dispatch as a lightweight "are my saved cookies still usable?"
/// request. Never stores the password; no password is accepted here.
pub fn session_status(sealed: &str, key: Option<&str>, probe: bool) -> Value {
    let opened = match store_seal::open_sealed(sealed, key) {
        Ok(opened) => opened,
        Err(_) => return fixed_error("login_required", "保存的 Apple Store 登录态已失效，请重新登录", true),
    };
    let reuse_key = opened.key.clone();
    let client = opened.client;
    if client.store_session_info().is_err() {
        return fixed_error("login_required", "保存的 Apple Store 登录态已失效，请重新登录", true);
    }
    let mut online_verified = false;
    if probe {
        match client.store_dispatch(PROBE_TRACK_ID) {
            Ok(_) => online_verified = true,
            Err(error) => {
                let (code, _) = classify_native_error(&error);
                if code == "login_required" || code == "login_failed" {
                    return fixed_error("login_required", "Apple Store 登录态已过期，请重新登录", true);
                }
                // network_error is inconclusive: keep the sealed session for a
                // later retry instead of forcing a disruptive re-login offline.
                if code == "network_error" {
                    let (refreshed, updated_key) = seal_with_key(&client, reuse_key.as_deref())
                        .unwrap_or_else(|_| (sealed.trim().to_string(), reuse_key.clone()));
                    let mut value = json!({
                        "ok": true,
                        "loggedIn": true,
                        "onlineVerified": false,
                        "warning": "network_error",
                        "storefront": storefront_of(&client),
                    });
                    attach_session(&mut value, refreshed, updated_key);
                    return value;
                }
                // Other Store-side refusals (e.g. catalog/market unavailability)
                // prove the request was authenticated; do not clear the session.
                online_verified = true;
            }
        }
    }
    let (sealed_updated, updated_key) = seal_with_key(&client, reuse_key.as_deref())
        .unwrap_or_else(|_| (sealed.trim().to_string(), reuse_key.clone()));
    let mut value = json!({
        "ok": true,
        "loggedIn": true,
        "onlineVerified": online_verified,
        "storefront": storefront_of(&client),
    });
    attach_session(&mut value, sealed_updated, updated_key);
    value
}

/// First login-stage (email + password) or second-stage (pending sealed state
/// + six-digit 2FA code). Passwords stay only inside the worker process and
/// are never included in the returned value or errors.
pub fn login(
    email: &str,
    password: &str,
    two_factor: Option<&str>,
    pending_session: Option<&str>,
    key: Option<&str>,
) -> Value {
    let email = email.trim();
    if email.is_empty() || email.chars().count() > MAX_EMAIL_CHARS || !email.contains('@') || email.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return fixed_error("login_failed", "请输入有效的 Apple Account 邮箱", false);
    }
    if password.is_empty() || password.len() > MAX_PASSWORD_BYTES {
        return fixed_error("login_failed", "请输入 Apple Account 密码", false);
    }
    let code = two_factor.map(str::trim).filter(|s| !s.is_empty());
    if let Some(value) = code {
        if value.len() != 6 || !value.bytes().all(|b| b.is_ascii_digit()) {
            return fixed_error("login_failed", "请输入 6 位 Apple 双重认证验证码", false);
        }
    }
    let pending_input = pending_session.filter(|s| !s.trim().is_empty());
    let opened: Option<OpenedSealed> = match pending_input {
        Some(pending) => match store_seal::open_sealed(pending, key) {
            Ok(opened) => Some(opened),
            Err(_) => return fixed_error("login_required", "双重认证会话已失效，请重新输入账号密码", false),
        },
        None => None,
    };
    let reuse_key = opened.as_ref().and_then(|opened| opened.key.clone());
    let client = match opened {
        Some(opened) => opened.client,
        None => match AppleAuthClient::open(None) {
            Ok(client) => client,
            Err(_) => return fixed_error("decrypt_failed", "无法初始化 Apple 原生登录核心", false),
        },
    };
    match client.login(email, password, code) {
        Ok(_) => {
            let (sealed_session, session_key) = match seal_with_key(&client, reuse_key.as_deref()) {
                Ok(value) => value,
                Err(_) => return fixed_error("decrypt_failed", "无法安全保存 Apple Store 登录态", false),
            };
            let mut value = json!({
                "ok": true,
                "loggedIn": true,
                "needsTwoFactor": false,
                "storefront": storefront_of(&client),
            });
            attach_session(&mut value, sealed_session, session_key);
            value
        }
        Err(error) if error.starts_with("two_factor_required") => {
            let (pending, session_key) = match seal_with_key(&client, reuse_key.as_deref()) {
                Ok((pending, session_key)) if !pending.is_empty() => (pending, session_key),
                _ => return fixed_error("decrypt_failed", "无法保存双重认证会话", false),
            };
            let mut value = json!({
                "ok": true,
                "loggedIn": false,
                "needsTwoFactor": true,
                "message": "Apple 要求双重认证，请输入发送到受信任设备的 6 位验证码",
            });
            attach_session(&mut value, pending, session_key);
            if let Some(map) = value.as_object_mut() {
                let sealed_value = map.remove("sealedSession").unwrap_or(Value::Null);
                map.insert("pendingSession".to_string(), sealed_value);
                map.remove("loggedIn");
                map.insert("loggedIn".to_string(), Value::Bool(false));
            }
            value
        }
        Err(error) => {
            let (code, message) = classify_native_error(&error);
            // A wrong 2FA code: keep the sealed pending state so the plugin can
            // invite a retry without asking the user to retype their password.
            if code == "login_failed" && pending_session.is_some() {
                let (pending, session_key) = match seal_with_key(&client, reuse_key.as_deref()) {
                    Ok((pending, session_key)) if !pending.is_empty() => (pending, session_key),
                    _ => return fixed_error("decrypt_failed", "无法刷新双重认证会话", false),
                };
                let mut value = json!({
                    "ok": false,
                    "loggedIn": false,
                    "needsTwoFactor": true,
                    "code": code,
                    "message": message,
                });
                attach_session(&mut value, pending, session_key);
                if let Some(map) = value.as_object_mut() {
                    let sealed_value = map.remove("sealedSession").unwrap_or(Value::Null);
                    map.insert("pendingSession".to_string(), sealed_value);
                }
                return value;
            }
            fixed_error(code, message, code == "login_required")
        }
    }
}

const PENDING_KIND: &str = "coda-store-login-pending-v1";

/// Temporary credential context kept only as a sealed pending challenge.
/// Its plaintext exists briefly inside one native call and is wiped on drop.
struct PendingLogin {
    email: String,
    password: String,
    state: Vec<u8>,
}

impl Drop for PendingLogin {
    fn drop(&mut self) {
        self.state.fill(0);
        // SAFETY: `password` is owned by this value and never read again.
        unsafe { self.password.as_bytes_mut().fill(0) };
    }
}

/// Seal the account credentials with the SDK's interrupted login state so a
/// later `store_login_verify` can complete 2FA without the plugin JavaScript or
/// the host ever holding the password. The blob is always encrypted (DPAPI on
/// Windows, AES-256-GCM elsewhere).
fn pending_from_client(
    client: &AppleAuthClient,
    email: &str,
    password: &str,
    key: Option<&str>,
) -> Result<(String, Option<String>), String> {
    let mut state = client.snapshot()?;
    if state.is_empty() {
        state.fill(0);
        return Err("two-factor login state is empty".to_string());
    }
    let mut envelope = json!({
        "kind": PENDING_KIND,
        "email": email,
        "passwordBase64": base64::Engine::encode(&base64::engine::general_purpose::STANDARD, password.as_bytes()),
        "stateBase64": base64::Engine::encode(&base64::engine::general_purpose::STANDARD, &state),
    })
    .to_string();
    let sealed = store_seal::seal_raw(envelope.as_bytes(), key);
    state.fill(0);
    // SAFETY: `envelope` owns this UTF-8 buffer and is never read again.
    unsafe { envelope.as_bytes_mut().fill(0) };
    sealed
}

fn open_pending(sealed: &str, key: Option<&str>) -> Result<(PendingLogin, Option<String>), String> {
    let (mut raw, used_key) = store_seal::open_raw(sealed, key)?;
    let parsed: Value = serde_json::from_slice(&raw).map_err(|_| {
        raw.fill(0);
        "login_required: pending login challenge is invalid".to_string()
    })?;
    raw.fill(0);
    if parsed.get("kind").and_then(Value::as_str) != Some(PENDING_KIND) {
        return Err("login_required: pending login challenge has an unexpected type".to_string());
    }
    let email = parsed
        .get("email")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let password_b64 = parsed
        .get("passwordBase64")
        .and_then(Value::as_str)
        .ok_or_else(|| "login_required: pending login challenge is incomplete".to_string())?;
    let mut password_bytes = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, password_b64)
        .map_err(|_| "login_required: pending login challenge is corrupt".to_string())?;
    let password = String::from_utf8(std::mem::take(&mut password_bytes))
        .map_err(|_| "login_required: pending login challenge is corrupt".to_string())?;
    let state_b64 = parsed
        .get("stateBase64")
        .and_then(Value::as_str)
        .ok_or_else(|| "login_required: pending login challenge is incomplete".to_string())?;
    let state = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, state_b64)
        .map_err(|_| "login_required: pending login challenge is corrupt".to_string())?;
    if email.is_empty() || password.is_empty() || state.is_empty() {
        return Err("login_required: pending login challenge is incomplete".to_string());
    }
    Ok((PendingLogin { email, password, state }, used_key))
}

fn pending_error(error: &str) -> Value {
    if error.starts_with("login_required") {
        fixed_error("login_required", "双重认证挑战已失效，请重新输入账号密码", false)
    } else {
        fixed_error("decrypt_failed", "无法保存双重认证挑战", false)
    }
}

fn attach_pending(value: &mut Value, sealed: String, key: Option<String>) {
    if let Some(map) = value.as_object_mut() {
        map.insert("pendingSession".to_string(), Value::String(sealed));
        map.remove("sealedSession");
        if let Some(key) = key.filter(|k| !k.is_empty()) {
            map.insert("sessionKey".to_string(), Value::String(key));
        }
        map.insert(
            "storePersistence".to_string(),
            Value::String(active_scheme().to_string()),
        );
    }
}

/// First step of the platform-agnostic two-step Store login: submit email and
/// password. Returns either a signed-in sealed session or a sealed pending
/// challenge. The challenge encloses the temporary credentials so the second
/// step needs only the challenge and the 6-digit code.
pub fn login_begin(email: &str, password: &str, key: Option<&str>) -> Value {
    let email = email.trim();
    if email.is_empty() || email.chars().count() > MAX_EMAIL_CHARS || !email.contains('@') || email.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return fixed_error("login_failed", "请输入有效的 Apple Account 邮箱", false);
    }
    if password.is_empty() || password.len() > MAX_PASSWORD_BYTES {
        return fixed_error("login_failed", "请输入 Apple Account 密码", false);
    }
    let client = match AppleAuthClient::open(None) {
        Ok(client) => client,
        Err(_) => return fixed_error("decrypt_failed", "无法初始化 Apple 原生登录核心", false),
    };
    match client.login(email, password, None) {
        Ok(_) => {
            let (sealed_session, session_key) = match seal_with_key(&client, key) {
                Ok(value) => value,
                Err(_) => return fixed_error("decrypt_failed", "无法安全保存 Apple Store 登录态", false),
            };
            let mut value = json!({
                "ok": true,
                "loggedIn": true,
                "needsTwoFactor": false,
                "storefront": storefront_of(&client),
            });
            attach_session(&mut value, sealed_session, session_key);
            value
        }
        Err(error) if error.starts_with("two_factor_required") => {
            let (pending, session_key) = match pending_from_client(&client, email, password, key) {
                Ok((pending, session_key)) if !pending.is_empty() => (pending, session_key),
                Ok(_) => return fixed_error("decrypt_failed", "无法保存双重认证挑战", false),
                Err(err) => return pending_error(&err),
            };
            let mut value = json!({
                "ok": true,
                "loggedIn": false,
                "needsTwoFactor": true,
                "message": "Apple 要求双重认证，请输入发送到受信任设备的 6 位验证码",
            });
            attach_pending(&mut value, pending, session_key);
            value
        }
        Err(error) => {
            let (code, message) = classify_native_error(&error);
            fixed_error(code, message, false)
        }
    }
}

fn verify_challenge_reply(pending: &str, key: Option<&str>, ok: bool, code: &str, message: &str) -> Value {
    let mut value = json!({
        "ok": ok,
        "loggedIn": false,
        "needsTwoFactor": true,
        "code": code,
        "message": message,
    });
    attach_pending(&mut value, pending.trim().to_string(), key.map(str::to_string));
    value
}

/// Second step: submit only the sealed pending challenge plus a 6-digit code.
/// The password is unsealed inside the native core, used for the SDK callback,
/// and wiped before returning. No credential is ever present in this result.
pub fn login_verify(pending_session: &str, two_factor: &str, key: Option<&str>) -> Value {
    let pending = pending_session.trim();
    if pending.is_empty() {
        return fixed_error("login_required", "双重认证挑战已失效，请重新输入账号密码", false);
    }
    let clean_code = two_factor.trim();
    if clean_code.len() != 6 || !clean_code.bytes().all(|b| b.is_ascii_digit()) {
        return verify_challenge_reply(pending, key, false, "login_failed", "请输入 6 位 Apple 双重认证验证码");
    }
    let (credentials, reuse_key) = match open_pending(pending, key) {
        Ok(value) => value,
        Err(_) => return fixed_error("login_required", "双重认证挑战已失效，请重新输入账号密码", false),
    };
    let client = match AppleAuthClient::open(Some(&credentials.state)) {
        Ok(client) => client,
        Err(_) => return fixed_error("login_required", "双重认证挑战已损坏，请重新登录", false),
    };
    let result = client.login(&credentials.email, &credentials.password, Some(clean_code));
    match result {
        Ok(_) => {
            let (sealed_session, session_key) = match seal_with_key(&client, reuse_key.as_deref()) {
                Ok(value) => value,
                Err(_) => return fixed_error("decrypt_failed", "无法安全保存 Apple Store 登录态", false),
            };
            let mut value = json!({
                "ok": true,
                "loggedIn": true,
                "needsTwoFactor": false,
                "storefront": storefront_of(&client),
            });
            attach_session(&mut value, sealed_session, session_key);
            drop(credentials);
            value
        }
        Err(error) if error.starts_with("login_failed") || error.starts_with("two_factor_required") => {
            let (refreshed, session_key) = match pending_from_client(
                &client,
                &credentials.email,
                &credentials.password,
                reuse_key.as_deref(),
            ) {
                Ok((refreshed, session_key)) => (refreshed, session_key),
                Err(_) => (pending.to_string(), reuse_key.clone()),
            };
            drop(credentials);
            verify_challenge_reply(
                &refreshed,
                session_key.as_deref(),
                false,
                "login_failed",
                "验证码未通过或已过期，请检查后重试",
            )
        }
        Err(error) => {
            let (code, message) = classify_native_error(&error);
            if code == "network_error" {
                let (refreshed, session_key) = match pending_from_client(
                    &client,
                    &credentials.email,
                    &credentials.password,
                    reuse_key.as_deref(),
                ) {
                    Ok((refreshed, session_key)) => (refreshed, session_key),
                    Err(_) => (pending.to_string(), reuse_key.clone()),
                };
                drop(credentials);
                return verify_challenge_reply(&refreshed, session_key.as_deref(), false, "network_error", message);
            }
            drop(credentials);
            fixed_error(if code == "login_required" { "login_required" } else { code }, message, code == "login_required")
        }
    }
}

/// Resolve Store ALAC and write the verified plaintext M4A to `output_path`.
/// The updated sealed session is included in a successful result so the host
/// plugin can refresh its declared `coda.secrets` slot.
pub fn resolve_alac(
    sealed: &str,
    key: Option<&str>,
    track_id: &str,
    output_path: &str,
) -> Result<Value, (&'static str, &'static str)> {
    let opened = store_seal::open_sealed(sealed, key).map_err(|_| {
        ("login_required", "保存的 Apple Store 登录态已失效，请重新登录")
    })?;
    let reuse_key = opened.key.clone();
    let client = opened.client;
    let result = resolve_store_alac(&client, track_id, output_path).map_err(|error| {
        let (code, message) = classify_native_error(&error);
        (code, message)
    })?;
    let (sealed_session, updated_key) = seal_with_key(&client, reuse_key.as_deref()).map_err(|_| {
        ("decrypt_failed", "Apple Store 登录态刷新失败")
    })?;
    let mut value = json!({
        "ok": true,
        "relativePath": std::path::Path::new(output_path).file_name().and_then(|s| s.to_str()).unwrap_or(""),
        "mimeType": "audio/mp4",
        "ext": "m4a",
        "quality": "alac",
        "codec": "alac",
        "bytes": result.bytes,
        "title": result.title,
        "artist": result.artist,
        "album": result.album,
        "decryption": "fairplay-local-rust",
    });
    attach_session(&mut value, sealed_session, updated_key);
    Ok(value)
}

pub fn seal_existing_snapshot(raw_snapshot: &[u8], key: Option<&str>) -> Result<(String, Option<String>), String> {
    let client = AppleAuthClient::open(Some(raw_snapshot))?;
    if client.store_session_info().is_err() {
        return Err("login_required: snapshot does not contain a usable Store session".to_string());
    }
    seal_with_key(&client, key)
}

/// Self-contained interactive login window drawn by this plugin DLL.
/// The host only transports JSON; no platform-specific UI is needed in the host.
/// `req` may carry optional `email`, `password`, and `pendingSession` (sealed).
#[cfg(windows)]
pub fn interactive_login(req: &Value) -> Value {
    ui::run(req)
}

#[cfg(not(windows))]
pub fn interactive_login(_req: &Value) -> Value {
    json!({
        "ok": false,
        "loggedIn": false,
        "code": "unsupported_op",
        "message": "原生 Store 登录窗口当前仅在 Windows 核心提供",
    })
}

#[cfg(windows)]
mod ui {
    use super::*;
    use std::ffi::c_void;
    use std::ptr::{null, null_mut};
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicPtr, Ordering};

    type HWND = *mut c_void;
    type HINSTANCE = *mut c_void;
    type HBRUSH = *mut c_void;
    type HFONT = *mut c_void;
    type WPARAM = usize;
    type LPARAM = isize;
    type LRESULT = isize;

    const WM_DESTROY: u32 = 0x0002;
    const WM_CLOSE: u32 = 0x0010;
    const WM_COMMAND: u32 = 0x0111;
    const WM_SETFONT: u32 = 0x0030;
    const BN_CLICKED: u32 = 0;
    const SW_SHOW: i32 = 5;
    const WS_OVERLAPPED: u32 = 0x00000000;
    const WS_CAPTION: u32 = 0x00C00000;
    const WS_SYSMENU: u32 = 0x00080000;
    const WS_MINIMIZEBOX: u32 = 0x00020000;
    const WS_CHILD: u32 = 0x40000000;
    const WS_VISIBLE: u32 = 0x10000000;
    const WS_TABSTOP: u32 = 0x00010000;
    const WS_BORDER: u32 = 0x00800000;
    const ES_AUTOHSCROLL: u32 = 0x00000080;
    const ES_PASSWORD: u32 = 0x00000020;
    const BS_DEFPUSHBUTTON: u32 = 0x00000001;
    const WS_EX_APPWINDOW: u32 = 0x00040000;
    const WS_EX_TOPMOST: u32 = 0x00000008;
    const GWLP_USERDATA: i32 = -21;
    const COLOR_WINDOW_BRUSH: HBRUSH = 6 as HBRUSH;
    const IDC_EMAIL: i32 = 101;
    const IDC_PASSWORD: i32 = 102;
    const IDC_CODE: i32 = 103;
    const IDC_STATUS: i32 = 104;
    const IDC_LOGIN: i32 = 105;
    const IDC_CANCEL: i32 = 106;

    static DIALOG_GUARD: Mutex<()> = Mutex::new(());
    static ACTIVE_DIALOG: AtomicPtr<DialogState> = AtomicPtr::new(null_mut());

    #[repr(C)]
    struct WndClassExW {
        cb_size: u32,
        style: u32,
        lpfn_wndproc: unsafe extern "system" fn(HWND, u32, WPARAM, LPARAM) -> LRESULT,
        cb_cls_extra: i32,
        cb_wnd_extra: i32,
        h_instance: HINSTANCE,
        h_icon: *mut c_void,
        h_cursor: *mut c_void,
        hbr_background: HBRUSH,
        lpsz_menu_name: *const u16,
        lpsz_class_name: *const u16,
        h_icon_sm: *mut c_void,
    }

    #[link(name = "user32")]
    unsafe extern "system" {
        fn RegisterClassExW(class: *const WndClassExW) -> u16;
        fn CreateWindowExW(
            ex_style: u32,
            class_name: *const u16,
            window_name: *const u16,
            style: u32,
            x: i32,
            y: i32,
            width: i32,
            height: i32,
            parent: HWND,
            menu: *mut c_void,
            instance: HINSTANCE,
            param: *mut c_void,
        ) -> HWND;
        fn DefWindowProcW(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT;
        fn GetMessageW(msg: *mut c_void, hwnd: HWND, min: u32, max: u32) -> i32;
        fn TranslateMessage(msg: *const c_void) -> i32;
        fn DispatchMessageW(msg: *const c_void) -> LRESULT;
        fn PostQuitMessage(code: i32);
        fn ShowWindow(hwnd: HWND, cmd: i32) -> i32;
        fn UpdateWindow(hwnd: HWND) -> i32;
        fn DestroyWindow(hwnd: HWND) -> i32;
        fn GetModuleHandleW(name: *const u16) -> HINSTANCE;
        fn LoadCursorW(instance: HINSTANCE, name: *const u16) -> *mut c_void;
        fn SendMessageW(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT;
        fn GetWindowTextLengthW(hwnd: HWND) -> i32;
        fn GetWindowTextW(hwnd: HWND, buf: *mut u16, max: i32) -> i32;
        fn SetWindowTextW(hwnd: HWND, text: *const u16) -> i32;
        fn EnableWindow(hwnd: HWND, enable: i32) -> i32;
        fn SetFocus(hwnd: HWND) -> HWND;
        fn SetForegroundWindow(hwnd: HWND) -> i32;
        fn GetSystemMetrics(index: i32) -> i32;
        fn SetWindowLongPtrW(hwnd: HWND, index: i32, value: isize) -> isize;
        fn GetWindowLongPtrW(hwnd: HWND, index: i32) -> isize;
    }

    #[link(name = "gdi32")]
    unsafe extern "system" {
        fn GetStockObject(index: i32) -> *mut c_void;
        fn DeleteObject(obj: *mut c_void) -> i32;
    }

    struct DialogState {
        submit_requested: bool,
        cancel_requested: bool,
        needs_code: bool,
        pending_session: Option<String>,
        title_email: HWND,
        title_password: HWND,
        title_code: HWND,
        edit_email: HWND,
        edit_password: HWND,
        edit_code: HWND,
        status: HWND,
        login_button: HWND,
        font: HFONT,
    }

    fn wide(text: &str) -> Vec<u16> {
        text.encode_utf16().chain(std::iter::once(0)).collect()
    }

    unsafe fn set_text(hwnd: HWND, text: &str) {
        let w = wide(text);
        unsafe { SetWindowTextW(hwnd, w.as_ptr()) };
    }

    unsafe fn read_edit(hwnd: HWND) -> String {
        let len = unsafe { GetWindowTextLengthW(hwnd) }.max(0) as usize;
        let mut buf = vec![0u16; len.saturating_add(1)];
        let written = unsafe { GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32) }.max(0) as usize;
        String::from_utf16_lossy(&buf[..written.min(buf.len())])
    }

    unsafe fn add_child(
        parent: HWND,
        instance: HINSTANCE,
        class: &str,
        text: &str,
        style: u32,
        x: i32,
        y: i32,
        w: i32,
        h: i32,
        id: i32,
        font: HFONT,
    ) -> HWND {
        let class_w = wide(class);
        let text_w = wide(text);
        let menu = if id > 0 { id as usize as *mut c_void } else { null_mut() };
        let hwnd = unsafe {
            CreateWindowExW(
                0,
                class_w.as_ptr(),
                text_w.as_ptr(),
                style,
                x,
                y,
                w,
                h,
                parent,
                menu,
                instance,
                null_mut(),
            )
        };
        if !hwnd.is_null() && !font.is_null() {
            unsafe { SendMessageW(hwnd, WM_SETFONT, font as WPARAM, 1) };
        }
        hwnd
    }

    unsafe extern "system" fn window_proc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        unsafe {
            match msg {
                WM_COMMAND => {
                    let id = (wparam & 0xffff) as i32;
                    let notify = ((wparam >> 16) & 0xffff) as u32;
                    let ptr = ACTIVE_DIALOG.load(Ordering::SeqCst);
                    if !ptr.is_null() && notify == BN_CLICKED {
                        let state = &mut *ptr;
                        if id == IDC_LOGIN {
                            state.submit_requested = true;
                            return 0;
                        } else if id == IDC_CANCEL {
                            state.cancel_requested = true;
                            return 0;
                        }
                    }
                    DefWindowProcW(hwnd, msg, wparam, lparam)
                }
                WM_CLOSE => {
                    let ptr = ACTIVE_DIALOG.load(Ordering::SeqCst);
                    if !ptr.is_null() {
                        let state = &mut *ptr;
                        state.cancel_requested = true;
                    }
                    0
                }
                WM_DESTROY => {
                    PostQuitMessage(0);
                    0
                }
                _ => DefWindowProcW(hwnd, msg, wparam, lparam),
            }
        }
    }

    fn open_sealed_windows(sealed: &str) -> Result<AppleAuthClient, String> {
        store_seal::open_sealed(sealed, None).map(|opened| opened.client)
    }

    pub fn run(req: &Value) -> Value {
        let _guard = DIALOG_GUARD.lock().unwrap_or_else(|poison| poison.into_inner());
        let pending_session = req
            .get("pendingSession")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        // A sealed pending challenge carries an in-progress 2FA login (not a
        // signed-in SDK snapshot), so it is validated with `open_pending`.
        let pending_email = match pending_session.as_deref() {
            Some(pending) => match open_pending(pending, None) {
                Ok((credentials, _)) => Some(credentials.email.clone()),
                Err(_) => {
                    return json!({
                        "ok": false,
                        "loggedIn": false,
                        "code": "login_required",
                        "message": "双重认证会话已失效，请重新输入账号密码",
                        "clearSaved": true,
                    });
                }
            },
            None => None,
        };
        let mut pending_mode = pending_session.is_some();
        let prefill_email = pending_email.clone().unwrap_or_else(|| {
            req.get("email").and_then(Value::as_str).unwrap_or("").trim().to_string()
        });
        let prefill_password = if pending_mode {
            String::new()
        } else {
            req.get("password").and_then(Value::as_str).unwrap_or("").to_string()
        };
        let mut fresh_client = match AppleAuthClient::open(None) {
            Ok(client) => Some(client),
            Err(_) => return fixed_error("decrypt_failed", "无法初始化 Apple 原生登录核心", false),
        };
        let need_code = pending_mode;
        unsafe {
            let instance = GetModuleHandleW(null());
            let class_name = wide("CodaAppleStoreLoginWindowV1");
            let class = WndClassExW {
                cb_size: std::mem::size_of::<WndClassExW>() as u32,
                style: 0,
                lpfn_wndproc: window_proc,
                cb_cls_extra: 0,
                cb_wnd_extra: 0,
                h_instance: instance,
                h_icon: null_mut(),
                h_cursor: LoadCursorW(null_mut(), 32512usize as *const u16),
                hbr_background: COLOR_WINDOW_BRUSH,
                lpsz_menu_name: null(),
                lpsz_class_name: class_name.as_ptr(),
                h_icon_sm: null_mut(),
            };
            let _ = RegisterClassExW(&class);
            let title = wide("Coda Apple Store 登录");
            let hwnd = CreateWindowExW(
                WS_EX_APPWINDOW | WS_EX_TOPMOST,
                class_name.as_ptr(),
                title.as_ptr(),
                WS_OVERLAPPED | WS_CAPTION | WS_SYSMENU | WS_MINIMIZEBOX,
                160,
                90,
                536,
                490,
                null_mut(),
                null_mut(),
                instance,
                null_mut(),
            );
            if hwnd.is_null() {
                return fixed_error("decrypt_failed", "无法创建插件登录窗口", false);
            }
            let font = GetStockObject(17) as HFONT; // DEFAULT_GUI_FONT
            let static_style = WS_CHILD | WS_VISIBLE;
            let edit_style = WS_CHILD | WS_VISIBLE | WS_TABSTOP | WS_BORDER | ES_AUTOHSCROLL;
            let button_style = WS_CHILD | WS_VISIBLE | WS_TABSTOP;
            let _ = SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0);

            let _ = add_child(hwnd, instance, "STATIC", "Coda Apple Music · Store 登录", static_style, 22, 16, 476, 30, 0, font);
            let _ = add_child(
                hwnd,
                instance,
                "STATIC",
                "Store ALAC 登录态使用 Windows DPAPI 加密保存在本机。密码不保存，不写入日志或普通存储。首次可能需要 Apple 双重认证。",
                static_style,
                22,
                47,
                476,
                44,
                0,
                font,
            );
            let l_email = add_child(hwnd, instance, "STATIC", "Apple Account 邮箱", static_style, 22, 96, 476, 20, 0, font);
            let e_email = add_child(hwnd, instance, "EDIT", &prefill_email, edit_style, 22, 116, 476, 30, IDC_EMAIL, font);
            let l_password = add_child(hwnd, instance, "STATIC", "密码（只在本机原生核心内存中使用）", static_style, 22, 156, 476, 20, 0, font);
            let e_password = add_child(hwnd, instance, "EDIT", &prefill_password, edit_style | ES_PASSWORD, 22, 176, 476, 30, IDC_PASSWORD, font);
            let l_code = add_child(hwnd, instance, "STATIC", "Apple 双重认证验证码（如 Apple 要求，6 位数字）", static_style, 22, 216, 476, 20, 0, font);
            let e_code = add_child(hwnd, instance, "EDIT", "", edit_style, 22, 236, 476, 30, IDC_CODE, font);
            if pending_mode {
                EnableWindow(e_email, 0);
                EnableWindow(e_password, 0);
            }
            let status_text = if need_code {
                "Apple 要求双重认证。请输入发送到受信任设备的 6 位验证码。"
            } else {
                "请输入 Apple Account 邮箱和密码。"
            };
            let status = add_child(hwnd, instance, "STATIC", status_text, static_style, 22, 276, 476, 54, IDC_STATUS, font);
            let login_button = add_child(hwnd, instance, "BUTTON", "登录 / 验证", button_style | BS_DEFPUSHBUTTON, 270, 344, 108, 34, IDC_LOGIN, font);
            let cancel_button = add_child(hwnd, instance, "BUTTON", "取消", button_style, 390, 344, 108, 34, IDC_CANCEL, font);
            let _ = add_child(
                hwnd,
                instance,
                "STATIC",
                "登录态只由插件携带的原生核心解封；不同 Windows 用户或其他设备无法解封。",
                static_style,
                22,
                394,
                476,
                38,
                0,
                font,
            );

            let mut state = DialogState {
                submit_requested: false,
                cancel_requested: false,
                needs_code: need_code,
                pending_session: pending_session.clone(),
                title_email: l_email,
                title_password: l_password,
                title_code: l_code,
                edit_email: e_email,
                edit_password: e_password,
                edit_code: e_code,
                status,
                login_button,
                font,
            };
            let state_ptr: *mut DialogState = &mut state;
            ACTIVE_DIALOG.store(state_ptr, Ordering::SeqCst);
            let _ = ShowWindow(hwnd, SW_SHOW);
            let _ = UpdateWindow(hwnd);
            let _ = SetForegroundWindow(hwnd);
            if need_code {
                SetFocus(e_code);
            } else {
                SetFocus(e_email);
            }
            let mut message = [0u64; 16];
            let mut final_result: Option<Value> = None;
            loop {
                let ret = GetMessageW(message.as_mut_ptr() as *mut c_void, null_mut(), 0, 0);
                if ret <= 0 {
                    break;
                }
                TranslateMessage(message.as_ptr() as *const c_void);
                DispatchMessageW(message.as_ptr() as *const c_void);
                if state.cancel_requested {
                    final_result = Some(json!({
                        "ok": false,
                        "loggedIn": false,
                        "code": "login_cancelled",
                        "message": "已取消 Apple Account 登录",
                        "pendingSession": pending_session,
                    }));
                    break;
                }
                if state.submit_requested {
                    state.submit_requested = false;
                    let email = read_edit(state.edit_email);
                    let mut password = read_edit(state.edit_password);
                    let code = read_edit(state.edit_code).trim().to_string();
                    let email_trimmed = email.trim();
                    if pending_mode {
                        // Complete the two-step challenge with the sealed
                        // credential block; nothing is persisted for the flow.
                        if code.len() != 6 || !code.bytes().all(|b| b.is_ascii_digit()) {
                            set_text(state.status, "请输入发送到受信任设备的 6 位数字验证码。");
                            SetFocus(state.edit_code);
                            continue;
                        }
                        EnableWindow(state.login_button, 0);
                        set_text(state.status, "正在验证 Apple 双重认证验证码，请稍候…");
                        UpdateWindow(hwnd);
                        let Some(pending_value) = state.pending_session.clone() else {
                            EnableWindow(state.login_button, 1);
                            continue;
                        };
                        let result = login_verify(&pending_value, &code, None);
                        if result.get("ok") == Some(&Value::Bool(true))
                            && result.get("loggedIn") == Some(&Value::Bool(true))
                        {
                            final_result = Some(result);
                            break;
                        }
                        if result.get("needsTwoFactor") == Some(&Value::Bool(true)) {
                            if let Some(refreshed) = result.get("pendingSession").and_then(Value::as_str) {
                                state.pending_session = Some(refreshed.to_string());
                            }
                            set_text(
                                state.status,
                                result.get("message").and_then(Value::as_str)
                                    .unwrap_or("验证码未通过或已过期，请检查后重试。"),
                            );
                            set_text(state.edit_code, "");
                            EnableWindow(state.login_button, 1);
                            SetFocus(state.edit_code);
                            UpdateWindow(hwnd);
                            continue;
                        }
                        // The challenge is no longer usable (e.g. expired):
                        // fall back to entering the email and password again.
                        pending_mode = false;
                        state.needs_code = false;
                        state.pending_session = None;
                        EnableWindow(state.edit_email, 1);
                        EnableWindow(state.edit_password, 1);
                        set_text(state.edit_email, "");
                        set_text(state.edit_password, "");
                        set_text(state.edit_code, "");
                        set_text(
                            state.status,
                            result.get("message").and_then(Value::as_str)
                                .unwrap_or("双重认证挑战已失效，请重新输入 Apple Account 邮箱和密码。"),
                        );
                        EnableWindow(state.login_button, 1);
                        SetFocus(state.edit_email);
                        UpdateWindow(hwnd);
                        continue;
                    }
                    if email_trimmed.is_empty() || !email_trimmed.contains('@') || password.is_empty() {
                        set_text(state.status, "请输入有效的 Apple Account 邮箱和密码。");
                        password.as_bytes_mut().fill(0);
                        continue;
                    }
                    if state.needs_code && (code.len() != 6 || !code.bytes().all(|b| b.is_ascii_digit())) {
                        set_text(state.status, "请输入发送到受信任设备的 6 位数字验证码。");
                        SetFocus(state.edit_code);
                        password.as_bytes_mut().fill(0);
                        continue;
                    }
                    EnableWindow(state.login_button, 0);
                    set_text(state.status, "正在通过直连网络验证 Apple 账号，请稍候…");
                    UpdateWindow(hwnd);
                    let result = match fresh_client.as_ref() {
                        Some(client) => client.login(
                            email_trimmed,
                            &password,
                            if state.needs_code { Some(code.as_str()) } else { None },
                        ),
                        None => Err("login core unavailable".to_string()),
                    };
                    password.as_bytes_mut().fill(0);
                    match result {
                        Ok(_) => {
                            let Some(client) = fresh_client.as_ref() else { continue; };
                            let (sealed, session_key) = match seal_with_key(client, None) {
                                Ok(value) => value,
                                Err(_) => {
                                    set_text(state.status, "登录成功，但无法使用本机 DPAPI 安全保存会话。");
                                    EnableWindow(state.login_button, 1);
                                    continue;
                                }
                            };
                            let mut value = json!({
                                "ok": true,
                                "loggedIn": true,
                                "needsTwoFactor": false,
                                "storefront": storefront_of(&client),
                            });
                            attach_session(&mut value, sealed, session_key);
                            final_result = Some(value);
                            break;
                        }
                        Err(error) if error.starts_with("two_factor_required") => {
                            state.needs_code = true;
                            set_text(state.edit_code, "");
                            set_text(
                                state.status,
                                "Apple 要求双重认证。请把发送到受信任设备的 6 位数字验证码填在上方验证码框，再点击「登录 / 验证」。",
                            );
                            EnableWindow(state.login_button, 1);
                            SetFocus(state.edit_code);
                        }
                        Err(error) if error.starts_with("login_failed") => {
                            if state.needs_code {
                                set_text(state.status, "验证码未通过或已过期，请检查后重试；仍可重新输入密码获取新验证码。");
                                set_text(state.edit_code, "");
                                SetFocus(state.edit_code);
                            } else {
                                set_text(state.status, "Apple Account 邮箱或密码未通过，请检查后重试。");
                                SetFocus(state.edit_email);
                            }
                            EnableWindow(state.login_button, 1);
                        }
                        Err(error) => {
                            let (code, message) = classify_native_error(&error);
                            set_text(state.status, message);
                            if code == "two_factor_required" {
                                state.needs_code = true;
                                SetFocus(state.edit_code);
                            }
                            EnableWindow(state.login_button, 1);
                        }
                    }
                    UpdateWindow(hwnd);
                }
            }
            ACTIVE_DIALOG.store(null_mut(), Ordering::SeqCst);
            let _ = DestroyWindow(hwnd);
            let _ = (state.title_email, state.title_password, state.title_code, cancel_button);
            let _ = GetSystemMetrics(0);
            final_result.unwrap_or_else(|| {
                json!({
                    "ok": false,
                    "loggedIn": false,
                    "code": "login_cancelled",
                    "message": "登录窗口已关闭",
                    "pendingSession": pending_session,
                })
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sealed_envelope_is_not_plaintext_and_roundtrips_state() {
        let client = AppleAuthClient::open(None).expect("SDK in-memory client");
        let (sealed, session_key) = seal_with_key(&client, None).expect("seal empty client state");
        assert!(sealed.starts_with(store_seal::active_prefix()));
        assert!(!sealed.contains("apple-auth-state"));
        if cfg!(not(windows)) {
            assert!(session_key.as_deref().is_some_and(|k| k.starts_with(store_seal::AES_KEY_PREFIX)));
        }
        let opened = store_seal::open_sealed(&sealed, session_key.as_deref()).expect("open sealed state");
        let info = opened.client.store_session_info();
        assert!(info.is_err(), "fresh client has no signed-in Store session");
        // Invalid envelope must map to a re-login signal, never panic.
        assert!(store_seal::open_sealed(store_seal::active_prefix(), session_key.as_deref()).is_err());
        // Refreshing a recovered session reuses the key on AES and adds none on DPAPI.
        let (resealed, refreshed_key) = seal_with_key(&opened.client, session_key.as_deref()).unwrap();
        assert_ne!(sealed, resealed);
        if cfg!(windows) {
            assert!(refreshed_key.is_none());
        } else {
            assert_eq!(session_key, refreshed_key);
        }
    }

    #[test]
    fn login_input_validation_never_returns_credentials() {
        let result = login("not-an-email", "secret-password-xyz", None, None, None);
        assert_eq!(result["ok"], false);
        assert_eq!(result["code"], "login_failed");
        assert!(!result.to_string().contains("secret-password-xyz"));
        let bad_code = login("user@example.com", "secret-password-xyz", Some("12345"), None, None);
        assert_eq!(bad_code["ok"], false);
        assert!(!bad_code.to_string().contains("secret-password-xyz"));
        let bad_envelope = login_verify(
            &format!("{}AAAA", store_seal::active_prefix()),
            "123456",
            None,
        );
        assert_eq!(bad_envelope["ok"], false);
        assert_eq!(bad_envelope["code"], "login_required");
        assert!(!bad_envelope.to_string().contains("secret-password-xyz"));
        let bad_format = login_verify("not-reached-because-code-is-checked-first", "12345", None);
        assert_eq!(bad_format["code"], "login_failed");
        assert_eq!(bad_format["needsTwoFactor"], true);
        assert_eq!(bad_format["pendingSession"], "not-reached-because-code-is-checked-first");
        let bad_begin = login_begin("not-an-email", "secret-password-xyz", None);
        assert_eq!(bad_begin["code"], "login_failed");
        assert!(!bad_begin.to_string().contains("secret-password-xyz"));
    }

    #[test]
    fn pending_challenge_is_encrypted_and_wrong_type_rejected() {
        // A real 2FA challenge needs Apple; exercise the envelope format by
        // sealing a synthetic wrong-kind payload to ensure type confusion fails.
        let (blob, key) = store_seal::seal_raw(br#"{"kind":"something-else","email":"a@b.c","passwordBase64":"cA==","stateBase64":"eA=="}"#, None).unwrap();
        let err = match open_pending(&blob, key.as_deref()) {
            Ok(_) => panic!("wrong kind must be rejected"),
            Err(err) => err,
        };
        assert!(err.starts_with("login_required"));
        // Plaintext JSON is never accepted as a challenge without authentication.
        assert!(open_pending(r#"{"kind":"coda-store-login-pending-v1","email":"a@b.c","passwordBase64":"cA==","stateBase64":"eA=="}"#, None).is_err());
        // Tampering with an AES challenge must be detected.
        #[cfg(not(windows))]
        {
            let key_str = key.as_deref().unwrap();
            use base64::Engine as _;
            let prefix = store_seal::AES_PREFIX;
            let mut raw = base64::engine::general_purpose::STANDARD.decode(blob.strip_prefix(prefix).unwrap()).unwrap();
            raw[raw.len() - 1] ^= 0x01;
            let altered = format!("{prefix}{}", base64::engine::general_purpose::STANDARD.encode(raw));
            assert!(open_pending(&altered, Some(key_str)).is_err());
        }
    }
}
