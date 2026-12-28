//! Store ALAC playback chain: subPlaybackDispatch -> Enhanced HLS -> Store FPS CKC
//! -> local CBCS decryption/remux.
//!
//! The authenticated Apple Account SDK signs all Store/FPS requests. HLS media
//! bytes are fetched over HTTPS and decrypted in memory by the Rust core; no
//! content key is passed to a helper process or written to disk.

use std::collections::HashMap;
use std::sync::OnceLock;
use std::time::Duration;

use base64::Engine as _;
use serde_json::{json, Value};
use ureq::Agent;
use ureq::tls::{PemItem, RootCerts, TlsConfig, TlsProvider, parse_pem};

use crate::apple_auth::{AppleAuthClient, decode_store_body};
use crate::fairplay_license::{ContentKey, generate_spc, unwrap_ckc};
use crate::{DecryptInput, decrypt_to_m4a};

const DISPATCH_ACTION: &str = "subDownload";
const DISPATCH_MIME: &str = "application/x-apple-plist";
const FPS_URL: &str = "https://play.itunes.apple.com/WebObjects/MZPlay.woa/music/fps";
const FPS_CERTIFICATE_URL: &str = "https://s.mzstatic.com/skdtool_2021_certbundle.bin";
const TRACK_SYNC: u32 = 302;
const MAX_PLAYLIST_BYTES: usize = 2 * 1024 * 1024;
const MAX_CERT_BYTES: usize = 64 * 1024;
const MAX_MEDIA_BYTES: usize = 180 * 1024 * 1024;
const MAX_SEGMENT_BYTES: usize = 32 * 1024 * 1024;

/// ALAC variant selected from an Enhanced HLS master playlist.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AlacVariant {
    pub uri: String,
    pub audio_group: String,
    pub codecs: String,
    pub bandwidth: u64,
    pub stable_variant_id: String,
    pub sample_rate: u32,
    pub bit_depth: u8,
}

/// One media-playlist segment (possibly a byte range of a shared asset).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HlsSegment {
    pub url: String,
    pub range: Option<(u64, u64)>,
}

/// Parsed media playlist needed for ALAC decryption.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HlsMedia {
    pub init_url: String,
    pub init_range: Option<(u64, u64)>,
    pub segments: Vec<HlsSegment>,
    pub fairplay_key_uris: Vec<String>,
}

/// Result metadata for a completed Store ALAC resolve.
#[derive(Debug, Clone)]
pub struct StoreAlacResult {
    pub output_path: String,
    pub bytes: usize,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub quality: String,
    pub key_uri: String,
    pub variant_url: String,
    pub decryption: String,
}

fn trim_ascii(value: &[u8]) -> &[u8] {
    let start = value
        .iter()
        .position(|b| !b.is_ascii_whitespace())
        .unwrap_or(value.len());
    let end = value
        .iter()
        .rposition(|b| !b.is_ascii_whitespace())
        .map(|index| index + 1)
        .unwrap_or(start);
    &value[start..end]
}

fn parse_attribute_list(text: &str) -> HashMap<String, String> {
    let mut result = HashMap::new();
    let mut current = String::new();
    let mut parts = Vec::new();
    let mut quoted = false;
    for character in text.chars() {
        match character {
            '"' => {
                quoted = !quoted;
                current.push(character);
            }
            ',' if !quoted => {
                parts.push(std::mem::take(&mut current));
            }
            _ => current.push(character),
        }
    }
    if !current.is_empty() {
        parts.push(current);
    }
    for part in parts {
        if let Some((key, value)) = part.split_once('=') {
            let key = key.trim().to_ascii_uppercase();
            let value = value.trim();
            let value = if value.len() >= 2 && value.starts_with('"') && value.ends_with('"') {
                &value[1..value.len() - 1]
            } else {
                value
            };
            result.insert(key, value.to_string());
        }
    }
    result
}

fn parse_byte_range(raw: &str) -> Option<(u64, Option<u64>)> {
    let trimmed = raw.trim();
    let (length, offset) = match trimmed.split_once('@') {
        Some((length, offset)) => (length, Some(offset)),
        None => (trimmed, None),
    };
    let length = length.parse::<u64>().ok()?;
    let offset = match offset {
        Some(value) => Some(value.parse::<u64>().ok()?),
        None => None,
    };
    Some((length, offset))
}

fn parse_alac_group(group: &str) -> Option<(u32, u8)> {
    let lower = group.trim().to_ascii_lowercase();
    let mut rest = lower.strip_prefix("audio-alac-")?;
    if let Some(stripped) = rest.strip_prefix("stereo-") {
        rest = stripped;
    }
    let (rate_text, depth_text) = rest.rsplit_once('-')?;
    let depth = depth_text.parse::<u8>().ok()?;
    if !matches!(depth, 16 | 20 | 24 | 32) {
        return None;
    }
    let number = rate_text.parse::<f64>().ok()?;
    if !number.is_finite() || number <= 0.0 {
        return None;
    }
    let rate = if number == 44.0 {
        44_100
    } else if number < 1000.0 {
        (number * 1000.0).round() as u32
    } else {
        number.round() as u32
    };
    if !(8_000..=384_000).contains(&rate) {
        return None;
    }
    Some((rate, depth))
}

fn join_url(base: &str, relative: &str) -> String {
    let relative = relative.trim();
    if relative.starts_with("http://") || relative.starts_with("https://") {
        return relative.to_string();
    }
    let scheme_end = base.find("://").map(|index| index + 3).unwrap_or(0);
    if relative.starts_with('/') {
        if let Some(host_end) = base[scheme_end..].find('/') {
            return format!("{}{}", &base[..scheme_end + host_end], relative);
        }
        return format!("{}{}", base.trim_end_matches('/'), relative);
    }
    match base.rfind('/') {
        Some(index) => format!("{}/{}", &base[..index], relative),
        None => relative.to_string(),
    }
}

/// Select the best ALAC variant from an Enhanced HLS master playlist.
pub fn select_alac_variant(master_text: &str) -> Result<AlacVariant, String> {
    let lines: Vec<&str> = master_text
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect();
    let mut best: Option<AlacVariant> = None;
    for (index, line) in lines.iter().enumerate() {
        let Some(attrs_text) = line.strip_prefix("#EXT-X-STREAM-INF:") else {
            continue;
        };
        let attrs = parse_attribute_list(attrs_text);
        let audio_group = attrs.get("AUDIO").cloned().unwrap_or_default();
        let codecs = attrs.get("CODECS").cloned().unwrap_or_default();
        let codec_lower = codecs.to_ascii_lowercase();
        let parsed = parse_alac_group(&audio_group);
        let is_alac = parsed.is_some()
            || codec_lower.split(',').any(|part| part.trim() == "alac")
            || codec_lower.contains("alac");
        if !is_alac {
            continue;
        }
        let Some(uri_line) = lines.iter().skip(index + 1).find(|line| !line.starts_with('#')) else {
            continue;
        };
        let bandwidth = attrs
            .get("AVERAGE-BANDWIDTH")
            .or_else(|| attrs.get("BANDWIDTH"))
            .and_then(|value| value.parse::<u64>().ok())
            .unwrap_or(0);
        let (sample_rate, bit_depth) = parsed.unwrap_or((0, 0));
        let candidate = AlacVariant {
            uri: uri_line.to_string(),
            audio_group: audio_group.clone(),
            codecs,
            bandwidth,
            stable_variant_id: attrs.get("STABLE-VARIANT-ID").cloned().unwrap_or_default(),
            sample_rate,
            bit_depth,
        };
        let better = match &best {
            None => true,
            Some(current) => {
                (candidate.sample_rate, candidate.bit_depth, candidate.bandwidth)
                    > (current.sample_rate, current.bit_depth, current.bandwidth)
            }
        };
        if better {
            best = Some(candidate);
        }
    }
    best.ok_or_else(|| "Enhanced HLS master has no ALAC variant".to_string())
}

/// Parse an ALAC media playlist, including BYTERANGE segments and FairPlay URIs.
pub fn parse_media_playlist(media_text: &str, base_url: &str) -> Result<HlsMedia, String> {
    let mut init_url = String::new();
    let mut init_range: Option<(u64, u64)> = None;
    let mut segments = Vec::new();
    let mut fairplay_key_uris = Vec::new();
    let mut pending_range: Option<(u64, Option<u64>)> = None;
    let mut range_ends: HashMap<String, u64> = HashMap::new();
    for raw_line in media_text.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        if let Some(attrs_text) = line.strip_prefix("#EXT-X-MAP:") {
            let attrs = parse_attribute_list(attrs_text);
            if let Some(uri) = attrs.get("URI") {
                init_url = join_url(base_url, uri);
                if let Some(range_text) = attrs.get("BYTERANGE") {
                    if let Some((length, offset)) = parse_byte_range(range_text) {
                        init_range = Some((offset.unwrap_or(0), length));
                    }
                }
            }
            continue;
        }
        if let Some(range_text) = line.strip_prefix("#EXT-X-BYTERANGE:") {
            pending_range = parse_byte_range(range_text);
            continue;
        }
        if let Some(attrs_text) = line.strip_prefix("#EXT-X-KEY:") {
            let attrs = parse_attribute_list(attrs_text);
            if let Some(uri) = attrs.get("URI") {
                if uri.starts_with("skd://") && !fairplay_key_uris.contains(uri) {
                    fairplay_key_uris.push(uri.clone());
                }
            }
            continue;
        }
        if line.starts_with('#') {
            continue;
        }
        let url = join_url(base_url, line);
        let range = if let Some((length, offset)) = pending_range.take() {
            let start = match offset {
                Some(start) => start,
                None => *range_ends.get(&url).unwrap_or(&0),
            };
            range_ends.insert(url.clone(), start + length);
            Some((start, length))
        } else {
            None
        };
        segments.push(HlsSegment { url, range });
    }
    if segments.is_empty() {
        return Err("ALAC media playlist has no media segments".to_string());
    }
    if segments.len() > 600 {
        return Err("ALAC media playlist has too many segments".to_string());
    }
    if init_url.is_empty() {
        return Err("ALAC media playlist has no EXT-X-MAP init segment".to_string());
    }
    Ok(HlsMedia {
        init_url,
        init_range,
        segments,
        fairplay_key_uris,
    })
}

/// Pick the licensed content key URI, excluding the fixed prefetch key.
pub fn select_content_key_uri(uris: &[String]) -> Result<String, String> {
    let candidates: Vec<&String> = uris
        .iter()
        .filter(|uri| !uri.contains("P000000000") && !uri.contains("/s1/e1"))
        .collect();
    candidates
        .last()
        .map(|uri| (*uri).clone())
        .ok_or_else(|| "ALAC media playlist has no licensed FairPlay key URI".to_string())
}

fn make_public_agent() -> Result<Agent, String> {
    let mozilla = include_bytes!(concat!(env!("CARGO_MANIFEST_DIR"), "/vendor/certs/mozilla-ca.pem"));
    let apple = include_bytes!(concat!(env!("CARGO_MANIFEST_DIR"), "/vendor/certs/apple-roots.pem"));
    let mut certs = Vec::new();
    for bundle in [mozilla.as_slice(), apple.as_slice()] {
        for item in parse_pem(bundle) {
            if let Ok(PemItem::Certificate(cert)) = item {
                certs.push(cert);
            }
        }
    }
    let provider = std::sync::Arc::new(rustls::crypto::ring::default_provider());
    let tls = TlsConfig::builder()
        .provider(TlsProvider::Rustls)
        .root_certs(RootCerts::Specific(std::sync::Arc::new(certs)))
        .unversioned_rustls_crypto_provider(provider)
        .build();
    let config = Agent::config_builder()
        .http_status_as_error(false)
        .max_redirects(5)
        .timeout_global(Some(Duration::from_secs(60)))
        .tls_config(tls)
        .build();
    Ok(config.into())
}

fn public_agent() -> Result<&'static Agent, String> {
    static AGENT: OnceLock<Result<Agent, String>> = OnceLock::new();
    match AGENT.get_or_init(make_public_agent) {
        Ok(agent) => Ok(agent),
        Err(error) => Err(error.clone()),
    }
}

/// Fetch public HLS/FPS certificate bytes over HTTPS with a bounded response.
pub fn https_get(url: &str, range: Option<(u64, u64)>, max_bytes: usize) -> Result<Vec<u8>, String> {
    if !url.starts_with("https://") {
        return Err("HLS media and certificate requests require HTTPS".to_string());
    }
    let mut request = public_agent()?
        .get(url)
        .header("User-Agent", "Music/6.0 Android/14 model/Pixel 8 build/1447 (dt:66)")
        .header("Accept", "*/*");
    if let Some((offset, length)) = range {
        request = request.header("Range", &format!("bytes={offset}-{}", offset + length.saturating_sub(1)));
    }
    let mut response = request
        .call()
        .map_err(|error| format!("fetch {url}: {error}"))?;
    let status = response.status().as_u16();
    if status != 200 && status != 206 {
        return Err(format!("fetch {url} returned HTTP {status}"));
    }
    let mut body = response
        .body_mut()
        .with_config()
        .limit(max_bytes as u64 + 1)
        .read_to_vec()
        .map_err(|error| format!("read response from {url}: {error}"))?;
    if body.len() > max_bytes {
        return Err(format!("response from {url} exceeds {max_bytes} bytes"));
    }
    if let Some((offset, length)) = range {
        if status == 200 {
            let start = offset as usize;
            let end = start.saturating_add(length as usize).min(body.len());
            if start > body.len() || end < start {
                return Err(format!("range {offset}+{length} exceeds response from {url}"));
            }
            body = body[start..end].to_vec();
        }
    }
    Ok(body)
}

fn fetch_text(url: &str, max_bytes: usize) -> Result<String, String> {
    let bytes = https_get(url, None, max_bytes)?;
    String::from_utf8(bytes).map_err(|_| format!("response from {url} is not UTF-8"))
}

/// Download and cache Apple's public FairPlay certificate bundle.
pub fn load_fairplay_certificate() -> Result<Vec<u8>, String> {
    static CERT: OnceLock<Result<Vec<u8>, String>> = OnceLock::new();
    match CERT.get_or_init(|| https_get(FPS_CERTIFICATE_URL, None, MAX_CERT_BYTES)) {
        Ok(bytes) => Ok(bytes.clone()),
        Err(error) => Err(error.clone()),
    }
}

fn plist_to_json(value: plist::Value) -> Value {
    match value {
        plist::Value::Dictionary(dict) => {
            let mut map = serde_json::Map::new();
            for (key, item) in dict {
                map.insert(key, plist_to_json(item));
            }
            Value::Object(map)
        }
        plist::Value::Array(items) => Value::Array(items.into_iter().map(plist_to_json).collect()),
        plist::Value::Boolean(value) => Value::Bool(value),
        plist::Value::Integer(value) => value
            .as_signed()
            .map(|n| Value::Number(n.into()))
            .or_else(|| value.as_unsigned().map(|n| Value::Number(n.into())))
            .unwrap_or(Value::Null),
        plist::Value::Real(value) => serde_json::Number::from_f64(value)
            .map(Value::Number)
            .unwrap_or(Value::Null),
        plist::Value::String(value) => Value::String(value),
        plist::Value::Data(value) => Value::String(base64::engine::general_purpose::STANDARD.encode(value)),
        plist::Value::Date(value) => Value::String(format!("{value:?}")),
        plist::Value::Uid(value) => Value::Number(value.get().into()),
        _ => Value::Null,
    }
}

fn decode_document(body: &[u8]) -> Result<Value, String> {
    let trimmed = trim_ascii(body);
    if trimmed.is_empty() {
        return Err("Store response body is empty".to_string());
    }
    if trimmed.starts_with(b"{") || trimmed.starts_with(b"[") {
        return serde_json::from_slice(trimmed).map_err(|e| format!("Store JSON response invalid: {e}"));
    }
    let cursor = std::io::Cursor::new(trimmed);
    plist::Value::from_reader(cursor)
        .map(plist_to_json)
        .map_err(|e| format!("Store plist response invalid: {e}"))
}

fn check_store_document(status: i64, document: &Value, what: &str) -> Result<(), String> {
    if status != 200 {
        let code = match status {
            401 | 403 => "login_required",
            429 => "rate_limited",
            _ => "decrypt_failed",
        };
        return Err(format!("{code}: {what} returned HTTP {status}"));
    }
    let Some(object) = document.as_object() else {
        return Err(format!("decrypt_failed: {what} returned an unexpected document"));
    };
    let message_key = object
        .get("errorMessageKey")
        .and_then(Value::as_str)
        .unwrap_or("");
    let customer_message = object
        .get("customerMessage")
        .and_then(Value::as_str)
        .unwrap_or("");
    if message_key == "MZFinance.NoFairplayTokenFailureKey"
        || customer_message == "MZFinance.NoFairplayTokenFailureKey_message"
    {
        return Err(
            "vip_required: Store reported a missing FairPlay token; the account may not have an active subscription"
                .to_string(),
        );
    }
    if message_key == "MZCommerce.SlotLimitReachedFuseOffline"
        || customer_message == "MZCommerce.SlotLimitReachedFuseOffline_message"
    {
        return Err(
            "drm_protected: Apple Store reported an offline device authorization limit".to_string(),
        );
    }
    if object.get("m-allowed") == Some(&Value::Bool(false)) {
        return Err(format!(
            "vip_required: Store declined the {what} request (m-allowed=false)"
        ));
    }
    for key in ["failureType", "errorCode", "status"] {
        let Some(value) = object.get(key) else {
            continue;
        };
        let failed = match value {
            Value::Null => false,
            Value::String(text) => !text.is_empty() && text != "0",
            Value::Number(number) => number.as_i64().map(|n| n != 0).unwrap_or(true),
            _ => true,
        };
        if failed {
            return Err(format!(
                "track_unavailable: Store reported a failed {what} request ({key})"
            ));
        }
    }
    Ok(())
}

fn check_store_response(reply: &Value, what: &str) -> Result<Vec<u8>, String> {
    let status = reply.get("status").and_then(Value::as_i64).unwrap_or(0);
    if status != 200 {
        // Do not decode or echo a server-supplied error body: it may contain
        // account-specific identifiers or localization keys.
        check_store_document(status, &Value::Null, what)?;
    }
    let raw = decode_store_body(reply)
        .map_err(|error| format!("decrypt_failed: {what}: {error}"))?;
    let document = decode_document(&raw)
        .map_err(|error| format!("decrypt_failed: {what}: {error}"))?;
    check_store_document(status, &document, what)?;
    Ok(raw)
}

impl AppleAuthClient {
    /// Call Store `subDownload` with the derived playback identity and sbsync
    /// proof. Returns the parsed dispatch document.
    pub fn store_dispatch(&self, track_id: &str) -> Result<Value, String> {
        if !track_id.bytes().all(|b| b.is_ascii_digit()) || track_id.is_empty() {
            return Err("Store dispatch needs a numeric catalog track ID".to_string());
        }
        let identity = self.playback_identity()?;
        let (_guid, proof) = self.playback_proof(TRACK_SYNC)?;
        let mut document = plist::Dictionary::new();
        document.insert("guid".to_string(), plist::Value::String(identity.guid.clone()));
        document.insert("salableAdamId".to_string(), plist::Value::String(track_id.to_string()));
        document.insert("price".to_string(), plist::Value::String("0".to_string()));
        document.insert("pricingParameters".to_string(), plist::Value::String("SUBS".to_string()));
        document.insert("productType".to_string(), plist::Value::String("S".to_string()));
        document.insert("sbsync".to_string(), plist::Value::String(proof));
        let mut body = Vec::new();
        plist::Value::Dictionary(document)
            .to_writer_xml(&mut body)
            .map_err(|e| format!("encode Store dispatch plist: {e}"))?;
        let headers = [
            ("Content-Type".to_string(), DISPATCH_MIME.to_string()),
            ("Accept".to_string(), "*/*".to_string()),
        ];
        let (reply, _snapshot) = self.store_request(DISPATCH_ACTION, "POST", &headers, &body)?;
        let raw = check_store_response(&reply, "Store subDownload")?;
        decode_document(&raw)
    }

    /// Call Store `/music/fps` with a freshly generated SPC and unwrap the CKC.
    pub fn store_fps_key(
        &self,
        track_id: &str,
        key_uri: &str,
        cert_bundle: &[u8],
    ) -> Result<ContentKey, String> {
        let identity = self.playback_identity()?;
        let spc = generate_spc(cert_bundle, key_uri, track_id.parse::<u64>().map_err(|_| "track ID must be numeric")?)?;
        let payload = json!({
            "guid": identity.guid,
            "offline": "true",
            "adamId": track_id,
            "spc": base64::engine::general_purpose::STANDARD.encode(&spc.spc),
            "keyUri": key_uri,
        });
        let body = serde_json::to_vec(&payload).map_err(|e| format!("encode Store FPS request: {e}"))?;
        let headers = [
            ("Content-Type".to_string(), "application/json".to_string()),
            ("Accept".to_string(), "application/json".to_string()),
        ];
        let (reply, _snapshot) = self.store_request(FPS_URL, "POST", &headers, &body)?;
        let raw = check_store_response(&reply, "Store FPS license")?;
        let decoded: Value = serde_json::from_slice(&raw).map_err(|e| format!("Store FPS reply invalid JSON: {e}"))?;
        let encoded = decoded
            .get("ckc")
            .and_then(Value::as_str)
            .ok_or_else(|| "decrypt_failed: Store FPS reply carried no ckc".to_string())?;
        let ckc = base64::engine::general_purpose::STANDARD
            .decode(encoded)
            .map_err(|_| "Store FPS ckc is not valid base64".to_string())?;
        unwrap_ckc(&ckc, &spc.r1, &spc.anti_replay_seed, &spc.sk)
            .map_err(|error| format!("decrypt_failed: {error}"))
    }
}

fn dispatch_master_url(document: &Value, track_id: &str) -> Result<String, String> {
    let songs = document
        .get("songList")
        .and_then(Value::as_array)
        .ok_or_else(|| "track_unavailable: Store dispatch had no songList".to_string())?;
    let song = songs
        .iter()
        .find(|item| {
            item.get("songId")
                .map(|id| match id {
                    Value::String(value) => value == track_id,
                    Value::Number(value) => value.to_string() == track_id,
                    _ => false,
                })
                .unwrap_or(false)
        })
        .ok_or_else(|| {
            "track_unavailable: Store dispatch did not include the requested song".to_string()
        })?;
    for key in ["mp-hls-playlist-url", "hls-playlist-url"] {
        if let Some(url) = song.get(key).and_then(Value::as_str) {
            if url.starts_with("https://") {
                return Ok(url.to_string());
            }
        }
    }
    Err("track_unavailable: Store dispatch had no Enhanced HLS master URL".to_string())
}

fn dispatch_metadata(document: &Value) -> (String, String, String) {
    let metadata = document
        .get("songList")
        .and_then(Value::as_array)
        .and_then(|songs| songs.first())
        .and_then(|song| song.get("assets"))
        .and_then(Value::as_array)
        .and_then(|assets| {
            assets.iter().find_map(|asset| {
                let meta = asset.get("metadata").and_then(Value::as_object)?;
                Some((
                    meta.get("itemName").and_then(Value::as_str).unwrap_or("").to_string(),
                    meta.get("artistName").and_then(Value::as_str).unwrap_or("").to_string(),
                    meta.get("playlistName").and_then(Value::as_str).unwrap_or("").to_string(),
                ))
            })
        })
        .unwrap_or_default();
    metadata
}

/// Download init + segments and return the concatenated encrypted fMP4.
fn download_hls_media(media: &HlsMedia) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    let init = https_get(
        &media.init_url,
        media.init_range,
        MAX_SEGMENT_BYTES,
    )?;
    bytes.extend_from_slice(&init);
    for (index, segment) in media.segments.iter().enumerate() {
        let part = https_get(&segment.url, segment.range, MAX_SEGMENT_BYTES)
            .map_err(|error| format!("fetch ALAC segment {index}: {error}"))?;
        if bytes.len() + part.len() > MAX_MEDIA_BYTES {
            return Err("ALAC media exceeds size limit".to_string());
        }
        bytes.extend_from_slice(&part);
    }
    if bytes.len() < 128 {
        return Err("ALAC media is empty".to_string());
    }
    Ok(bytes)
}

/// Resolve one catalog track to a local plaintext ALAC M4A using the Store
/// session held by this client.
pub fn resolve_store_alac(
    client: &AppleAuthClient,
    track_id: &str,
    output_path: &str,
) -> Result<StoreAlacResult, String> {
    let track_id = track_id.trim();
    if track_id.is_empty() || !track_id.bytes().all(|b| b.is_ascii_digit()) {
        return Err("track ID must be numeric".to_string());
    }
    let dispatch = client.store_dispatch(track_id)?;
    let master_url = dispatch_master_url(&dispatch, track_id)?;
    let (title, artist, album) = dispatch_metadata(&dispatch);
    let master_text = fetch_text(&master_url, MAX_PLAYLIST_BYTES)?;
    let variant = select_alac_variant(&master_text)
        .map_err(|error| format!("quality_unsupported: {error}"))?;
    let variant_url = join_url(&master_url, &variant.uri);
    let media_text = fetch_text(&variant_url, MAX_PLAYLIST_BYTES)?;
    let media = parse_media_playlist(&media_text, &variant_url)?;
    let key_uri = select_content_key_uri(&media.fairplay_key_uris)?;
    let certificate = load_fairplay_certificate()?;
    let content_key = client.store_fps_key(track_id, &key_uri, &certificate)?;
    let encrypted = download_hls_media(&media)?;
    let result = decrypt_to_m4a(&encrypted, &content_key.key, DecryptInput::alac_enhanced_hls())
        .map_err(|error| format!("ALAC decrypt/remux failed: {error}"))?;
    let path = std::path::Path::new(output_path);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("create output directory: {e}"))?;
    }
    std::fs::write(path, &result.bytes).map_err(|e| format!("write ALAC output: {e}"))?;
    Ok(StoreAlacResult {
        output_path: path.display().to_string(),
        bytes: result.bytes.len(),
        title,
        artist,
        album,
        quality: "alac".to_string(),
        key_uri,
        variant_url,
        decryption: "fairplay-local-rust".to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_alac_group_and_picks_best_variant() {
        assert_eq!(parse_alac_group("audio-alac-stereo-44100-16"), Some((44_100, 16)));
        assert_eq!(parse_alac_group("audio-alac-stereo-192000-24"), Some((192_000, 24)));
        let master = "#EXTM3U\n\
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"audio-stereo-256\"\n\
#EXT-X-STREAM-INF:BANDWIDTH=271365,CODECS=\"mp4a.40.2\",AUDIO=\"audio-stereo-256\"\n\
lossy.m3u8\n\
#EXT-X-STREAM-INF:BANDWIDTH=950000,CODECS=\"alac\",AUDIO=\"audio-alac-stereo-44100-16\",STABLE-VARIANT-ID=\"abc\"\n\
alac.m3u8\n";
        let variant = select_alac_variant(master).expect("alac");
        assert_eq!(variant.uri, "alac.m3u8");
        assert_eq!(variant.audio_group, "audio-alac-stereo-44100-16");
        assert_eq!(variant.sample_rate, 44_100);
        assert_eq!(variant.bit_depth, 16);
        assert_eq!(variant.stable_variant_id, "abc");
    }

    #[test]
    fn parses_media_playlist_ranges_and_skips_prefetch_key() {
        let media = "#EXTM3U\n\
#EXT-X-KEY:METHOD=SAMPLE-AES,URI=\"skd://itunes.apple.com/P000000000/s1/e1\",KEYFORMAT=\"com.apple.streamingkeydelivery\"\n\
#EXT-X-MAP:URI=\"all.mp4\",BYTERANGE=\"1020@0\"\n\
#EXTINF:14.9,\n#EXT-X-BYTERANGE:100@1020\nall.mp4\n\
#EXT-X-KEY:METHOD=SAMPLE-AES,URI=\"skd://itunes.apple.com/p1410342791/c23\",KEYFORMAT=\"com.apple.streamingkeydelivery\"\n\
#EXTINF:14.9,\n#EXT-X-BYTERANGE:200@1120\nall.mp4\n";
        let parsed = parse_media_playlist(media, "https://example.cdn/path/media.m3u8").unwrap();
        assert_eq!(parsed.init_url, "https://example.cdn/path/all.mp4");
        assert_eq!(parsed.init_range, Some((0, 1020)));
        assert_eq!(parsed.segments.len(), 2);
        assert_eq!(parsed.segments[0].range, Some((1020, 100)));
        assert_eq!(parsed.segments[1].range, Some((1120, 200)));
        assert_eq!(parsed.fairplay_key_uris.len(), 2);
        assert_eq!(
            select_content_key_uri(&parsed.fairplay_key_uris).unwrap(),
            "skd://itunes.apple.com/p1410342791/c23"
        );
    }

    #[test]
    fn store_documents_reject_http200_declines() {
        let declined = serde_json::json!({"m-allowed": false, "failureType": "-5000"});
        let err = check_store_document(200, &declined, "Store FPS license").unwrap_err();
        assert!(err.starts_with("vip_required:"), "{err}");
        let missing = serde_json::json!({"errorMessageKey": "MZFinance.NoFairplayTokenFailureKey"});
        let err = check_store_document(200, &missing, "Store FPS license").unwrap_err();
        assert!(err.starts_with("vip_required:"), "{err}");
        let failed = serde_json::json!({"errorCode": "-12881", "status": 0});
        let err = check_store_document(200, &failed, "Store dispatch").unwrap_err();
        assert!(err.starts_with("track_unavailable:"), "{err}");
        let ok = serde_json::json!({"status": 0, "songList": []});
        check_store_document(200, &ok, "Store dispatch").unwrap();
        let err = check_store_document(401, &ok, "Store FPS license").unwrap_err();
        assert!(err.starts_with("login_required:"), "{err}");
    }

    #[test]
    fn joins_relative_and_absolute_urls() {
        assert_eq!(
            join_url("https://example.cdn/a/b.m3u8", "c.m3u8"),
            "https://example.cdn/a/c.m3u8"
        );
        assert_eq!(
            join_url("https://example.cdn/a/b.m3u8", "/x/y.m3u8"),
            "https://example.cdn/x/y.m3u8"
        );
        assert_eq!(
            join_url("https://example.cdn/a/b.m3u8", "https://other.example/z"),
            "https://other.example/z"
        );
    }
}
