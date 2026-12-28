//! JSON-lines worker CLI used by the Windows Hub and for local diagnostics.
//!
//! The CLI reads one JSON request from stdin, processes a complete local file,
//! and writes one JSON response to stdout. A content key is accepted only via
//! the request body, never as a command-line argument or environment variable.

use std::io::{Read, Write};
use std::path::PathBuf;

use coda_apple_core::{
    DecryptInput, MediaError, PrefetchPolicy, QualityProfile, decrypt_cbc2_to_m4a, decrypt_fmp4,
    decrypt_to_m4a, media_engine_info, resolve_web_aac_to_file, store_playback_proof,
};
#[cfg(feature = "apple-auth")]
use base64::Engine as _;
#[cfg(feature = "apple-auth")]
use coda_apple_core::{AppleAuthClient, decode_store_body};
#[cfg(feature = "apple-auth")]
use coda_apple_core::apple_auth::{
    reset_transport_trace, transport_hops_snapshot, transport_proxy_mode, transport_trace_snapshot,
    TransportTrace,
};
use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Request {
    op: String,
    input_path: Option<String>,
    output_path: Option<String>,
    key_hex: Option<String>,
    iv_hex: Option<String>,
    profile: Option<String>,
    #[serde(default = "default_true")]
    repair_alac: bool,
    dsid: Option<u64>,
    machine_id_hex: Option<String>,
    profile_data_hex: Option<String>,
    sync_type: Option<u32>,
    now: Option<u64>,
    /// Numeric Apple Music catalog track ID for web-aac / store-alac.
    track_id: Option<String>,
    /// Apple Music web session media-user-token for pure-local AAC 256K (`web-aac`).
    media_user_token: Option<String>,
    language: Option<String>,
    max_bytes: Option<usize>,
    /// Base64 state snapshot for the Apple Account client.
    #[cfg(feature = "apple-auth")]
    state_base64: Option<String>,
    /// Path to read the state snapshot from / write the updated snapshot to.
    #[cfg(feature = "apple-auth")]
    state_path: Option<String>,
    #[cfg(feature = "apple-auth")]
    output_state_path: Option<String>,
    #[cfg(feature = "apple-auth")]
    email: Option<String>,
    #[cfg(feature = "apple-auth")]
    password: Option<String>,
    #[cfg(feature = "apple-auth")]
    two_factor: Option<String>,
    #[cfg(feature = "apple-auth")]
    url: Option<String>,
    #[cfg(feature = "apple-auth")]
    method: Option<String>,
    #[cfg(feature = "apple-auth")]
    headers: Option<Vec<(String, String)>>,
    #[cfg(feature = "apple-auth")]
    body_base64: Option<String>,
    /// `asc` / `plist` decoding of a signed Store response body.
    #[cfg(feature = "apple-auth")]
    decode: Option<String>,
}

fn default_true() -> bool {
    true
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Response {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    engine: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    output_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    input_bytes: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    output_bytes: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    bytes: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    codec: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    artist: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    album: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    flavor: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    requested_codec: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    storefront: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    decryption: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    widevine_only: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    alac_repair_enabled: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    proof_hex: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    state_base64: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    session: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    response: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    body_json: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    body_base64: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    status: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    headers: Option<Vec<(String, String)>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    transport: Option<serde_json::Value>,
}

impl Response {
    fn ok() -> Self {
        Self {
            ok: true,
            engine: Some(media_engine_info().to_string()),
            output_path: None,
            input_bytes: None,
            output_bytes: None,
            bytes: None,
            codec: None,
            title: None,
            artist: None,
            album: None,
            flavor: None,
            requested_codec: None,
            storefront: None,
            decryption: None,
            widevine_only: None,
            alac_repair_enabled: None,
            proof_hex: None,
            state_base64: None,
            session: None,
            response: None,
            body_json: None,
            body_base64: None,
            status: None,
            headers: None,
            code: None,
            message: None,
            transport: None,
        }
    }

    fn error(code: &str, message: impl Into<String>) -> Self {
        Self {
            ok: false,
            engine: Some(media_engine_info().to_string()),
            output_path: None,
            input_bytes: None,
            output_bytes: None,
            bytes: None,
            codec: None,
            title: None,
            artist: None,
            album: None,
            flavor: None,
            requested_codec: None,
            storefront: None,
            decryption: None,
            widevine_only: None,
            alac_repair_enabled: None,
            proof_hex: None,
            state_base64: None,
            session: None,
            response: None,
            body_json: None,
            body_base64: None,
            status: None,
            headers: None,
            code: Some(code.to_string()),
            message: Some(message.into()),
            transport: None,
        }
    }
}

#[cfg(feature = "apple-auth")]
fn safe_transport_snapshot(trace: &TransportTrace) -> serde_json::Value {
    let hops: Vec<serde_json::Value> = transport_hops_snapshot()
        .into_iter()
        .filter(|hop| !hop.request_method.is_empty())
        .map(|hop| serde_json::json!({
            "host": hop.host,
            "method": hop.request_method,
            "stage": hop.stage,
            "httpStatus": hop.http_status,
            "elapsedMs": hop.elapsed_ms,
            "ok": hop.ok,
        }))
        .collect();
    serde_json::json!({
        "proxyMode": transport_proxy_mode(),
        "requests": trace.requests,
        "successHttp": trace.success_http,
        "failures": trace.failures,
        "lastHost": trace.last_host,
        "lastStage": trace.last_stage,
        "lastHttpStatus": trace.last_http_status,
        "lastDetail": trace.last_detail,
        "lastElapsedMs": trace.last_elapsed_ms,
        "hops": hops,
    })
}

/// Emit sanitized transport state on both success and failure so the Hub
/// test shell can display the real failing stage. Only allow-listed host
/// names, fixed stage words, HTTP status and timing are ever present.
#[cfg(feature = "apple-auth")]
fn attach_transport(response: &mut Response, trace: &TransportTrace) {
    response.transport = Some(safe_transport_snapshot(trace));
}

/// Map internal diagnostics (which may include SDK/server text) to the
/// stable Hub error taxonomy. Only the fixed prefix is inspected; the
/// diagnostic detail is never forwarded.
fn classify_error(message: &str) -> (&'static str, String) {
    if message.starts_with("two_factor_required") {
        return ("two_factor_required", "Apple 要求输入双重认证验证码".to_string());
    }
    if message.starts_with("login_failed") {
        return ("login_failed", "Apple Account 登录失败，请检查账号、密码或验证码".to_string());
    }
    if message.starts_with("login_required") {
        return ("login_required", "尚未登录有效的 Apple Account/Apple Music 账号".to_string());
    }
    if message.starts_with("vip_required") {
        return ("vip_required", "当前 Apple Music 账号没有有效订阅".to_string());
    }
    if message.starts_with("network_error")
        || message.contains("Store transport:")
        || message.starts_with("fetch ")
    {
        return ("network_error", "连接 Apple 服务失败，请检查网络后重试".to_string());
    }
    if message.starts_with("track_unavailable") {
        return ("track_unavailable", "该曲目当前不可用".to_string());
    }
    if message.starts_with("drm_protected") {
        return ("drm_protected", "Apple 未授予该音质的 FairPlay 播放许可".to_string());
    }
    if message.starts_with("quality_unsupported") {
        return ("quality_unsupported", "当前音质不可用".to_string());
    }
    if message.starts_with("rate_limited") {
        return ("rate_limited", "请求过于频繁，请稍后重试".to_string());
    }
    ("decrypt_failed", "Apple Music 音频解码失败".to_string())
}

fn hex_bytes(value: &str, expected: usize, label: &str) -> Result<Vec<u8>, String> {
    let bytes = hex::decode(value.trim()).map_err(|_| format!("{label} is not valid hex"))?;
    if bytes.len() != expected {
        return Err(format!("{label} must be exactly {expected} bytes"));
    }
    Ok(bytes)
}

#[cfg(feature = "apple-auth")]
fn read_state_base64(
    inline: Option<&str>,
    path: Option<&str>,
) -> Result<Option<Vec<u8>>, String> {
    let raw = if let Some(value) = inline {
        value.to_string()
    } else if let Some(path) = path {
        std::fs::read_to_string(path).map_err(|e| format!("read state file: {e}"))?
    } else {
        return Ok(None);
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.starts_with('{') {
        // Also accept a raw JSON SDK snapshot for operator convenience.
        return Ok(Some(trimmed.as_bytes().to_vec()));
    }
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(trimmed)
        .map_err(|e| format!("state is not valid base64: {e}"))?;
    Ok(Some(decoded))
}

#[cfg(feature = "apple-auth")]
fn write_private_state(path: &str, data: &[u8]) -> Result<(), String> {
    use std::io::Write as _;
    use std::time::{SystemTime, UNIX_EPOCH};
    let path = PathBuf::from(path);
    let parent = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| std::path::Path::new("."));
    std::fs::create_dir_all(parent).map_err(|e| format!("create state directory: {e}"))?;
    // Write a private sibling and atomically replace the destination only
    // after the complete snapshot was flushed. A failed login or abrupt
    // process termination therefore leaves the previous session usable.
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp = parent.join(format!(".state-{}-{nonce}.tmp", std::process::id()));
    let mut options = std::fs::OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(0o600);
    }
    let result = (|| -> Result<(), String> {
        let mut file = options.open(&tmp).map_err(|e| format!("open temporary state file: {e}"))?;
        file.write_all(data).map_err(|e| format!("write temporary state file: {e}"))?;
        file.flush().map_err(|e| format!("flush temporary state file: {e}"))?;
        file.sync_all().map_err(|e| format!("sync temporary state file: {e}"))?;
        drop(file);
        std::fs::rename(&tmp, &path).map_err(|e| format!("replace state file: {e}"))?;
        Ok(())
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    result
}

#[cfg(feature = "apple-auth")]
fn plist_to_json(value: plist::Value) -> serde_json::Value {
    use serde_json::Value as J;
    match value {
        plist::Value::Dictionary(dict) => {
            let mut map = serde_json::Map::new();
            for (key, item) in dict {
                map.insert(key, plist_to_json(item));
            }
            J::Object(map)
        }
        plist::Value::Array(items) => J::Array(items.into_iter().map(plist_to_json).collect()),
        plist::Value::Boolean(v) => J::Bool(v),
        plist::Value::Integer(v) => {
            if let Some(i) = v.as_signed() {
                J::Number(i.into())
            } else if let Some(u) = v.as_unsigned() {
                J::Number(u.into())
            } else {
                J::Null
            }
        }
        plist::Value::Real(v) => serde_json::Number::from_f64(v)
            .map(J::Number)
            .unwrap_or(J::Null),
        plist::Value::String(v) => J::String(v),
        plist::Value::Data(v) => {
            J::String(base64::engine::general_purpose::STANDARD.encode(v))
        }
        plist::Value::Date(v) => J::String(format!("{v:?}")),
        plist::Value::Uid(v) => J::Number(v.get().into()),
        _ => J::Null,
    }
}

#[cfg(feature = "apple-auth")]
fn decode_store_document(
    raw_body: &[u8],
    requested: Option<&str>,
) -> Result<Option<serde_json::Value>, String> {
    if raw_body.is_empty() {
        return Ok(None);
    }
    let trimmed = raw_body.iter().position(|b| !b.is_ascii_whitespace()).unwrap_or(raw_body.len());
    let looks_plist = raw_body[trimmed..].starts_with(b"bplist")
        || raw_body[trimmed..].starts_with(b"<?xml")
        || raw_body[trimmed..].starts_with(b"<plist");
    let use_plist = requested == Some("plist") || (requested != Some("json") && looks_plist);
    if use_plist {
        let cursor = std::io::Cursor::new(raw_body);
        let value = plist::Value::from_reader(cursor)
            .map_err(|e| format!("Store response is not a valid plist: {e}"))?;
        Ok(Some(plist_to_json(value)))
    } else {
        let value: serde_json::Value =
            serde_json::from_slice(raw_body).map_err(|e| format!("Store response is not valid JSON: {e}"))?;
        Ok(Some(value))
    }
}

#[cfg(feature = "apple-auth")]
fn persist_snapshot(client: &AppleAuthClient, path: Option<&str>) -> Result<(), String> {
    if let Some(path) = path {
        let snapshot = client.snapshot()?;
        // The state file is base64 so an external launcher can round-trip it.
        // It is written atomically (private permissions on Unix), never
        // returned over stdout.
        let encoded = base64::engine::general_purpose::STANDARD.encode(snapshot);
        write_private_state(path, encoded.as_bytes())?;
    }
    Ok(())
}

#[cfg(feature = "apple-auth")]
fn safe_session_info(client: &AppleAuthClient) -> Result<serde_json::Value, String> {
    let info = client.store_session_info()?;
    Ok(serde_json::json!({
        "storefront": info.get("storefront").cloned().unwrap_or(serde_json::Value::Null),
        "guid": info.get("guid").cloned().unwrap_or(serde_json::Value::Null),
        "protocol": info.get("protocol").cloned().unwrap_or(serde_json::Value::Null),
    }))
}

fn handle(request: Request) -> Result<Response, String> {
    match request.op.as_str() {
        "info" => {
            #[cfg_attr(not(feature = "apple-auth"), allow(unused_mut))]
            let mut response = Response::ok();
            #[cfg(feature = "apple-auth")]
            attach_transport(&mut response, &transport_trace_snapshot());
            Ok(response)
        }
        "web-aac" => {
            let track_id = request.track_id.as_deref().unwrap_or("");
            let token = request.media_user_token.as_deref().unwrap_or("");
            let language = request.language.as_deref().unwrap_or("zh-Hans-CN");
            let output_path = request.output_path.as_deref().unwrap_or("");
            match resolve_web_aac_to_file(track_id, token, language, output_path, request.max_bytes)
            {
                Ok(result) => {
                    let mut response = Response::ok();
                    response.output_path = Some(result.output_path);
                    response.output_bytes = Some(result.bytes);
                    response.bytes = Some(result.bytes);
                    response.codec = Some(result.codec);
                    response.title = Some(result.title);
                    response.artist = Some(result.artist);
                    response.album = Some(result.album);
                    response.flavor = Some(result.flavor);
                    response.requested_codec = Some(result.requested_codec);
                    response.storefront = Some(result.storefront);
                    response.decryption = Some(result.decryption);
                    Ok(response)
                }
                Err(error) => {
                    let mut response = Response::error(error.code, error.message);
                    if error.widevine_only {
                        response.widevine_only = Some(true);
                    }
                    Ok(response)
                }
            }
        }
        "decrypt-cbc2" => {
            let input_path = PathBuf::from(request.input_path.ok_or("inputPath is required")?);
            let output_path = PathBuf::from(request.output_path.ok_or("outputPath is required")?);
            if input_path == output_path {
                return Err("inputPath and outputPath must differ".to_string());
            }
            let key = hex_bytes(request.key_hex.as_deref().unwrap_or(""), 16, "keyHex")?;
            let iv = hex_bytes(request.iv_hex.as_deref().unwrap_or(""), 16, "ivHex")?;
            let source = std::fs::read(&input_path).map_err(|e| format!("read input: {e}"))?;
            let bytes = decrypt_cbc2_to_m4a(&source, &key, &iv).map_err(|error: MediaError| {
                format!("{:?}: {}", error.kind, error.message)
            })?;
            std::fs::write(&output_path, &bytes).map_err(|e| format!("write output: {e}"))?;
            let mut response = Response::ok();
            response.output_path = Some(output_path.display().to_string());
            response.input_bytes = Some(source.len());
            response.output_bytes = Some(bytes.len());
            response.bytes = Some(bytes.len());
            response.codec = Some("aac".to_string());
            response.decryption = Some("fairplay-local-rust".to_string());
            Ok(response)
        }
        "auth-probe" => {
            // Local-only SDK availability/diagnostic operation. Never performs network I/O.
            #[cfg(feature = "apple-auth")]
            {
                let client = AppleAuthClient::open(None)?;
                let features = client.features()?;
                let mut response = Response::ok();
                response.session = Some(serde_json::json!({
                    "sdkFeatures": features,
                    "surface": "apple-auth-0.1.5",
                }));
                Ok(response)
            }
            #[cfg(not(feature = "apple-auth"))]
            {
                Err("apple-auth feature is not enabled in this build".to_string())
            }
        }
        "auth-snapshot" => {
            #[cfg(feature = "apple-auth")]
            {
                let client = AppleAuthClient::open(None)?;
                // Refuse to emit private state over stdout; callers use
                // outputStatePath instead.
                let _ = client;
                Err("decrypt_failed: state snapshots are persisted through outputStatePath, not returned".to_string())
            }
            #[cfg(not(feature = "apple-auth"))]
            {
                Err("apple-auth feature is not enabled in this build".to_string())
            }
        }
        "auth-login" => {
            #[cfg(feature = "apple-auth")]
            {
                reset_transport_trace();
                let state = read_state_base64(request.state_base64.as_deref(), request.state_path.as_deref())?;
                let client = AppleAuthClient::open(state.as_deref())?;
                let email = request.email.as_deref().ok_or("email is required")?;
                let password = request.password.as_deref().ok_or("password is required")?;
                let login_result = client.login(email, password, request.two_factor.as_deref());
                // Even a 2FA challenge can have advanced the device state that
                // must be reused for the code submission, so persist before
                // propagating the classified error.
                let _ = persist_snapshot(
                    &client,
                    request.output_state_path.as_deref().or(request.state_path.as_deref()),
                );
                let session = match login_result {
                    Ok(session) => session,
                    Err(error) => {
                        // Persist already attempted above. Capture the trace
                        // counter for this attempt; classify_error() returns
                        // the structured error code to the caller.
                        return Err(error);
                    }
                };
                let mut response = Response::ok();
                response.session = Some(serde_json::json!({
                    "storefront": session.get("storefront").cloned().unwrap_or(serde_json::Value::Null),
                    "guid": session.get("guid").cloned().unwrap_or(serde_json::Value::Null),
                    "protocol": session.get("protocol").cloned().unwrap_or(serde_json::Value::Null),
                }));
                attach_transport(&mut response, &transport_trace_snapshot());
                Ok(response)
            }
            #[cfg(not(feature = "apple-auth"))]
            {
                Err("apple-auth feature is not enabled in this build".to_string())
            }
        }
        "auth-store-request" => {
            #[cfg(feature = "apple-auth")]
            {
                let state = read_state_base64(request.state_base64.as_deref(), request.state_path.as_deref())?
                    .ok_or("state is required for a signed Store request")?;
                let client = AppleAuthClient::open(Some(&state))?;
                let url = request.url.as_deref().ok_or("url is required")?;
                let method = request.method.as_deref().unwrap_or("POST");
                let headers = request.headers.as_deref().unwrap_or(&[]);
                let body = request.body_base64.as_deref().map(|raw| {
                    base64::engine::general_purpose::STANDARD
                        .decode(raw)
                        .map_err(|e| format!("bodyBase64 is not valid base64: {e}"))
                }).transpose()?.unwrap_or_default();
                let (reply, _snapshot) = client.store_request(url, method, headers, &body)?;
                let _ = persist_snapshot(
                    &client,
                    request.output_state_path.as_deref().or(request.state_path.as_deref()),
                );
                let raw_body = decode_store_body(&reply).unwrap_or_default();
                let mut response = Response::ok();
                response.status = reply.get("status").and_then(serde_json::Value::as_i64);
                response.headers = reply.get("headers").and_then(|v| serde_json::from_value::<Vec<(String, String)>>(v.clone()).ok());
                response.body_base64 = reply.get("body").and_then(serde_json::Value::as_str).map(str::to_string);
                response.body_json = decode_store_document(&raw_body, request.decode.as_deref())?;
                response.response = Some(reply);
                Ok(response)
            }
            #[cfg(not(feature = "apple-auth"))]
            {
                Err("apple-auth feature is not enabled in this build".to_string())
            }
        }
        "auth-session-info" => {
            #[cfg(feature = "apple-auth")]
            {
                let state = read_state_base64(request.state_base64.as_deref(), request.state_path.as_deref())?
                    .ok_or("state is required")?;
                let client = AppleAuthClient::open(Some(&state))?;
                let mut response = Response::ok();
                response.session = Some(safe_session_info(&client)?);
                Ok(response)
            }
            #[cfg(not(feature = "apple-auth"))]
            {
                Err("apple-auth feature is not enabled in this build".to_string())
            }
        }
        "store-alac" => {
            #[cfg(feature = "apple-auth")]
            {
                let state = read_state_base64(request.state_base64.as_deref(), request.state_path.as_deref())?
                    .ok_or("login_required: state is required for Store ALAC")?;
                let client = AppleAuthClient::open(Some(&state))?;
                let track_id = request.track_id.as_deref().ok_or("trackId is required")?;
                let output_path = request.output_path.as_deref().ok_or("outputPath is required")?;
                let result = coda_apple_core::store_alac::resolve_store_alac(&client, track_id, output_path)?;
                persist_snapshot(
                    &client,
                    request.output_state_path.as_deref().or(request.state_path.as_deref()),
                )?;
                let mut response = Response::ok();
                response.output_path = Some(result.output_path.clone());
                response.output_bytes = Some(result.bytes);
                response.session = Some(serde_json::json!({
                    "trackId": track_id,
                    "quality": result.quality,
                    "title": result.title,
                    "artist": result.artist,
                    "album": result.album,
                    "variantUrl": result.variant_url,
                    "keyUri": result.key_uri,
                    "decryption": result.decryption,
                }));
                Ok(response)
            }
            #[cfg(not(feature = "apple-auth"))]
            {
                Err("apple-auth feature is not enabled in this build".to_string())
            }
        }
        "proof" => {
            let dsid = request.dsid.ok_or("dsid is required")?;
            let machine = hex_bytes(
                request.machine_id_hex.as_deref().unwrap_or(""),
                18,
                "machineIdHex",
            )?;
            let profile = hex_bytes(
                request.profile_data_hex.as_deref().unwrap_or(""),
                60,
                "profileDataHex",
            )?;
            let sync_type = request.sync_type.ok_or("syncType is required")?;
            let now = request.now.unwrap_or_else(|| {
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_secs())
                    .unwrap_or(0)
            });
            let packet = store_playback_proof(dsid, &machine, &profile, sync_type, now)
                .map_err(str::to_string)?;
            let mut response = Response::ok();
            response.proof_hex = Some(hex::encode(packet));
            Ok(response)
        }
        "decrypt" => {
            let input_path = PathBuf::from(request.input_path.ok_or("inputPath is required")?);
            let output_path = PathBuf::from(request.output_path.ok_or("outputPath is required")?);
            if input_path == output_path {
                return Err("inputPath and outputPath must differ".to_string());
            }
            let key = hex_bytes(request.key_hex.as_deref().unwrap_or(""), 16, "keyHex")?;
            let profile = match request.profile.as_deref().unwrap_or("alac-enhanced-hls") {
                "alac-enhanced-hls" => QualityProfile::AlacEnhancedHls,
                "alac-asset-hls" => QualityProfile::AlacAssetHls,
                "alac-music-video-hls" => QualityProfile::AlacMusicVideoHls,
                other => return Err(format!("unsupported profile: {other}")),
            };
            let source = std::fs::read(&input_path).map_err(|e| format!("read input: {e}"))?;
            let options = DecryptInput {
                profile,
                prefetch: PrefetchPolicy::EnhancedSongOnly,
                repair_alac: request.repair_alac,
            };
            let result = decrypt_to_m4a(&source, &key, options).map_err(|error: MediaError| {
                format!("{:?}: {}", error.kind, error.message)
            })?;
            std::fs::write(&output_path, &result.bytes)
                .map_err(|e| format!("write output: {e}"))?;
            let mut response = Response::ok();
            response.output_path = Some(output_path.display().to_string());
            response.input_bytes = Some(result.input_bytes);
            response.output_bytes = Some(result.output_bytes);
            response.alac_repair_enabled = Some(result.alac_repair_enabled);
            Ok(response)
        }
        "decrypt-fmp4" => {
            let input_path = PathBuf::from(request.input_path.ok_or("inputPath is required")?);
            let output_path = PathBuf::from(request.output_path.ok_or("outputPath is required")?);
            if input_path == output_path {
                return Err("inputPath and outputPath must differ".to_string());
            }
            let key = hex_bytes(request.key_hex.as_deref().unwrap_or(""), 16, "keyHex")?;
            let profile = match request.profile.as_deref().unwrap_or("alac-enhanced-hls") {
                "alac-enhanced-hls" => QualityProfile::AlacEnhancedHls,
                "alac-asset-hls" => QualityProfile::AlacAssetHls,
                "alac-music-video-hls" => QualityProfile::AlacMusicVideoHls,
                other => return Err(format!("unsupported profile: {other}")),
            };
            let source = std::fs::read(&input_path).map_err(|e| format!("read input: {e}"))?;
            let options = DecryptInput {
                profile,
                prefetch: PrefetchPolicy::EnhancedSongOnly,
                repair_alac: false,
            };
            let bytes = decrypt_fmp4(&source, &key, options).map_err(|error: MediaError| {
                format!("{:?}: {}", error.kind, error.message)
            })?;
            std::fs::write(&output_path, &bytes).map_err(|e| format!("write output: {e}"))?;
            let mut response = Response::ok();
            response.output_path = Some(output_path.display().to_string());
            response.input_bytes = Some(source.len());
            response.output_bytes = Some(bytes.len());
            response.alac_repair_enabled = Some(false);
            Ok(response)
        }
        other => Err(format!("unsupported op: {other}")),
    }
}

fn main() {
    let read_failure_code = "decrypt_failed";
    let mut input = String::new();
    if std::io::stdin().read_to_string(&mut input).is_err() {
        println!("{}", serde_json::to_string(&Response::error(read_failure_code, "failed to read request")).unwrap());
        return;
    }
    let response = match serde_json::from_str::<Request>(&input) {
        Ok(request) => match handle(request) {
            Ok(response) => response,
            Err(message) => {
                let (code, safe_message) = classify_error(&message);
                #[cfg_attr(not(feature = "apple-auth"), allow(unused_mut))]
                let mut response = Response::error(code, safe_message);
                #[cfg(feature = "apple-auth")]
                attach_transport(&mut response, &transport_trace_snapshot());
                response
            }
        },
        Err(_) => Response::error("decrypt_failed", "invalid request"),
    };
    let stdout = std::io::stdout();
    let mut lock = stdout.lock();
    let _ = writeln!(lock, "{}", serde_json::to_string(&response).unwrap());
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn info_and_decrypt_cbc2_request_parsing_works() {
        let info_req: Request = serde_json::from_str(r#"{"op":"info"}"#).unwrap();
        let info_res = handle(info_req).unwrap();
        assert!(info_res.ok);

        let err = handle(
            serde_json::from_str(
                r#"{"op":"decrypt-cbc2","inputPath":"nonexistent-in.mp4","outputPath":"nonexistent-out.m4a","keyHex":"00112233445566778899aabbccddeeff","ivHex":"102132435465768798a9bacbdcedfe0f"}"#,
            )
            .unwrap(),
        )
        .err()
        .unwrap();
        assert!(err.starts_with("read input:"), "unexpected err: {err}");

        let bad_web = handle(
            serde_json::from_str(
                r#"{"op":"web-aac","trackId":"bad-id","mediaUserToken":"short","outputPath":"out.m4a"}"#,
            )
            .unwrap(),
        )
        .unwrap();
        assert!(!bad_web.ok);
        assert_eq!(bad_web.code.as_deref(), Some("track_unavailable"));
    }
}
