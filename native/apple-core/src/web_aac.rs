//! Pure-Rust local Apple Music AAC 256K resolver (`media-user-token` -> WebPlayback
//! -> `30:cbcp256` / `34:cbcp64` HLS -> Kotone FairPlay SPC v2 / CKC v1 -> `cbc2`
//! decrypt + standalone faststart M4A remux).
//!
//! Runs completely locally on both Windows and Android without Python, FFmpeg,
//! wrapper services, online decryption services, or the paused C++ `apple-auth` SDK.
//! Credentials (`media_user_token`) and FairPlay content keys stay in memory only
//! and are never written to logs, error messages, or returned to callers.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use serde::Serialize;
use serde_json::{Value, json};
use ureq::tls::{PemItem, RootCerts, TlsConfig, TlsProvider, parse_pem};
use ureq::{Agent, Proxy};

use crate::cbc2::decrypt_cbc2_to_m4a;
use crate::fairplay_license::{ContentKey, generate_spc, unwrap_ckc};

const AMP_API_URL: &str = "https://amp-api.music.apple.com";
const APPLE_MUSIC_HOMEPAGE: &str = "https://music.apple.com";
const APPLE_MUSIC_SEARCH_FALLBACK: &str = "https://music.apple.com/cn/search";
const APPLE_MUSIC_NEW_FALLBACK: &str = "https://music.apple.com/cn/new";
const WEBPLAYBACK_API_URL: &str =
    "https://play.itunes.apple.com/WebObjects/MZPlay.woa/wa/webPlayback";
const LICENSE_API_URL: &str =
    "https://play.itunes.apple.com/WebObjects/MZPlay.woa/wa/acquireWebPlaybackLicense";
const FAIRPLAY_CERT_URL: &str = "https://s.mzstatic.com/skdtool_2021_certbundle.bin";
const UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36";

const DEFAULT_ALLOWED_SUFFIXES: &[&str] = &[
    "apple.com",
    "itunes.com",
    "mzstatic.com",
    "aaplimg.com",
    "akamaized.net",
    "akamaiedge.net",
];

const DEV_TOKEN_TTL_SECS: u64 = 10 * 60 * 60;
const MAX_HTML_BYTES: usize = 4 * 1024 * 1024;
const MAX_SCRIPT_BYTES: usize = 16 * 1024 * 1024;
const MAX_PLAYLIST_BYTES: usize = 2 * 1024 * 1024;
const MAX_CERT_BYTES: usize = 1024 * 1024;
const MAX_SEGMENT_BYTES: usize = 16 * 1024 * 1024;
const MAX_SEGMENTS: usize = 600;
const DEFAULT_MAX_MEDIA_BYTES: usize = 80 * 1024 * 1024;
const MIN_MEDIA_BYTES: usize = 1024 * 1024;
const HARD_MAX_MEDIA_BYTES: usize = 160 * 1024 * 1024;

static BUNDLED_FAIRPLAY_CERT: &[u8] =
    include_bytes!(concat!(env!("CARGO_MANIFEST_DIR"), "/fixtures/fps_certbundle.bin"));

/// Expose the compiled-in FairPlay certificate bundle so Store ALAC/AAC resolves
/// avoid a cold-start HTTPS round-trip to `s.mzstatic.com`.
pub(crate) fn bundled_fairplay_certificate() -> &'static [u8] {
    BUNDLED_FAIRPLAY_CERT
}

/// Structured error mapped directly to the Hub / plugin error taxonomy.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WebAacError {
    pub code: &'static str,
    pub message: String,
    /// True when the track only provides legacy Widevine (`28:ctrp256`/`32:ctrp64`)
    /// without FairPlay (`30:cbcp256`/`34:cbcp64`), signaling hosts with Widevine
    /// fallback support that they may optionally fall back.
    pub widevine_only: bool,
}

impl WebAacError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            widevine_only: false,
        }
    }

    pub fn widevine_only(message: impl Into<String>) -> Self {
        Self {
            code: "drm_protected",
            message: message.into(),
            widevine_only: true,
        }
    }
}

impl std::fmt::Display for WebAacError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for WebAacError {}

/// Metadata produced by a completed pure-local AAC 256K resolve.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebAacResult {
    pub ok: bool,
    pub output_path: String,
    pub bytes: usize,
    pub codec: String,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub flavor: String,
    pub requested_codec: String,
    pub storefront: String,
    pub decryption: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct HlsKey {
    method: String,
    uri: String,
    keyformat: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct HlsSegment {
    url: String,
    byterange: Option<(u64, u64)>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum ParsedPlaylist {
    Master {
        variant: String,
    },
    Media {
        init: Option<String>,
        init_byterange: Option<(u64, u64)>,
        keys: Vec<HlsKey>,
        segments: Vec<HlsSegment>,
    },
}

#[derive(Debug, Clone)]
struct CachedDevToken {
    token: String,
    fetched_at: Instant,
}

fn dev_token_cache() -> &'static Mutex<Option<CachedDevToken>> {
    static CACHE: OnceLock<Mutex<Option<CachedDevToken>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(None))
}

fn configured_proxy() -> Result<Option<Proxy>, WebAacError> {
    if let Ok(explicit) = std::env::var("CODA_APPLE_PROXY") {
        let value = explicit.trim();
        if value.is_empty()
            || ["direct", "none", "off", "0"].contains(&value.to_ascii_lowercase().as_str())
        {
            return Ok(None);
        }
        let normalized = if value.contains("://") {
            value.to_string()
        } else {
            format!("http://{value}")
        };
        let proxy = Proxy::new(&normalized)
            .map_err(|_| WebAacError::new("network_error", "代理配置无效"))?;
        return Ok(Some(proxy));
    }
    Ok(Proxy::try_from_env())
}

fn make_web_agent() -> Result<Agent, WebAacError> {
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
    if certs.is_empty() {
        return Err(WebAacError::new("network_error", "无法加载内置 TLS 根证书"));
    }
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let tls = TlsConfig::builder()
        .provider(TlsProvider::Rustls)
        .root_certs(RootCerts::Specific(Arc::new(certs)))
        .unversioned_rustls_crypto_provider(provider)
        .build();
    let proxy = configured_proxy()?;
    let config = Agent::config_builder()
        .http_status_as_error(false)
        .max_redirects(5)
        .proxy(proxy)
        .max_idle_connections(16)
        .max_idle_connections_per_host(8)
        .timeout_connect(Some(Duration::from_secs(15)))
        .timeout_global(Some(Duration::from_secs(45)))
        .tls_config(tls)
        .build();
    Ok(config.into())
}

fn web_agent() -> Result<&'static Agent, WebAacError> {
    static AGENT: OnceLock<Result<Agent, WebAacError>> = OnceLock::new();
    match AGENT.get_or_init(make_web_agent) {
        Ok(agent) => Ok(agent),
        Err(err) => Err(err.clone()),
    }
}

pub fn validate_track_id(value: &str) -> Result<String, WebAacError> {
    let id = value.trim();
    if id.is_empty()
        || id.len() > 19
        || id.starts_with('0')
        || !id.bytes().all(|b| b.is_ascii_digit())
    {
        return Err(WebAacError::new(
            "track_unavailable",
            "缺少有效的 Apple Music 目录曲目 ID",
        ));
    }
    Ok(id.to_string())
}

pub fn validate_media_user_token(value: &str) -> Result<String, WebAacError> {
    let token = value.trim();
    if token.len() < 20
        || token.len() > 8192
        || token
            .bytes()
            .any(|b| b <= 0x20 || b == 0x7f)
    {
        return Err(WebAacError::new(
            "login_required",
            "缺少有效的 Apple Music 授权令牌",
        ));
    }
    Ok(token.to_string())
}

pub fn validate_language(value: &str) -> String {
    let trimmed = value.trim();
    if !trimmed.is_empty()
        && trimmed.len() <= 32
        && trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
    {
        trimmed.to_string()
    } else {
        "zh-Hans-CN".to_string()
    }
}

fn allowed_suffixes() -> Vec<String> {
    if let Ok(raw) = std::env::var("APPLE_DRM_ALLOWED_HOSTS") {
        let items: Vec<String> = raw
            .split(',')
            .map(|s| s.trim().to_ascii_lowercase().trim_start_matches('.').to_string())
            .filter(|s| !s.is_empty())
            .collect();
        if !items.is_empty() {
            return items;
        }
    }
    DEFAULT_ALLOWED_SUFFIXES
        .iter()
        .map(|s| (*s).to_string())
        .collect()
}

fn extract_https_host(url: &str) -> Option<&str> {
    let rest = url.strip_prefix("https://")?;
    let authority = rest.split(['/', '?', '#']).next()?;
    if authority.is_empty() || authority.contains('@') {
        return None;
    }
    let host = if let Some(bracketed) = authority.strip_prefix('[') {
        bracketed.split(']').next()?
    } else {
        authority.split(':').next()?
    };
    if host.is_empty() { None } else { Some(host) }
}

pub fn validate_remote_url(url: &str) -> Result<String, WebAacError> {
    let trimmed = url.trim();
    let Some(host_raw) = extract_https_host(trimmed) else {
        return Err(WebAacError::new(
            "track_unavailable",
            "Apple Music 返回了不受支持的媒体地址",
        ));
    };
    let host = host_raw.to_ascii_lowercase();
    let allowed = allowed_suffixes();
    let ok = allowed
        .iter()
        .any(|suffix| host == *suffix || host.ends_with(&format!(".{suffix}")));
    if !ok {
        return Err(WebAacError::new(
            "track_unavailable",
            "Apple Music 返回了不在允许列表内的媒体主机",
        ));
    }
    Ok(trimmed.to_string())
}

fn resolve_url(base: &str, relative: &str) -> String {
    let rel = relative.trim();
    if rel.starts_with("https://") || rel.starts_with("http://") || rel.starts_with("data:") || rel.starts_with("skd://") {
        return rel.to_string();
    }
    if let Some(rest) = rel.strip_prefix("//") {
        return format!("https://{rest}");
    }
    let base_no_frag = base.split('#').next().unwrap_or(base);
    let base_no_query = base_no_frag.split('?').next().unwrap_or(base_no_frag);
    let Some(scheme_end) = base_no_query.find("://") else {
        return rel.to_string();
    };
    let after_scheme = scheme_end + 3;
    let origin_end = base_no_query[after_scheme..]
        .find('/')
        .map(|i| after_scheme + i)
        .unwrap_or(base_no_query.len());
    let origin = &base_no_query[..origin_end];
    if rel.starts_with('/') {
        return format!("{origin}{rel}");
    }
    let dir = match base_no_query[origin_end..].rfind('/') {
        Some(slash) => &base_no_query[..origin_end + slash + 1],
        None => {
            return format!("{origin}/{rel}");
        }
    };
    format!("{dir}{rel}")
}

fn parse_attributes(raw: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let mut parts = Vec::new();
    let mut cur = String::new();
    let mut in_quotes = false;
    for ch in raw.chars() {
        match ch {
            '"' => {
                in_quotes = !in_quotes;
                cur.push(ch);
            }
            ',' if !in_quotes => {
                parts.push(std::mem::take(&mut cur));
            }
            _ => cur.push(ch),
        }
    }
    if !cur.is_empty() {
        parts.push(cur);
    }
    for part in parts {
        if let Some((k, v)) = part.split_once('=') {
            let key = k.trim().to_ascii_uppercase();
            let val = v.trim();
            let val = if val.len() >= 2 && val.starts_with('"') && val.ends_with('"') {
                &val[1..val.len() - 1]
            } else {
                val
            };
            map.insert(key, val.to_string());
        }
    }
    map
}

fn parse_byterange(raw: &str) -> Option<(Option<u64>, u64)> {
    let trimmed = raw.trim();
    if let Some((len_str, off_str)) = trimmed.split_once('@') {
        let length = len_str.parse::<u64>().ok()?;
        let offset = off_str.parse::<u64>().ok()?;
        Some((Some(offset), length))
    } else {
        let length = trimmed.parse::<u64>().ok()?;
        Some((None, length))
    }
}

fn parse_media_playlist(text: &str, base_url: &str) -> Result<ParsedPlaylist, WebAacError> {
    let lines: Vec<&str> = text
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();

    let mut variant_uri: Option<String> = None;
    for (idx, line) in lines.iter().enumerate() {
        if line.starts_with("#EXT-X-STREAM-INF:") {
            for candidate in &lines[idx + 1..] {
                if !candidate.starts_with('#') {
                    variant_uri = Some(resolve_url(base_url, candidate));
                    break;
                }
            }
            if variant_uri.is_some() {
                break;
            }
        }
        if line.starts_with("#EXT-X-MEDIA:") && line.contains("TYPE=AUDIO") {
            if let Some((_, rest)) = line.split_once(':') {
                let attrs = parse_attributes(rest);
                if let Some(uri) = attrs.get("URI").filter(|u| !u.is_empty()) {
                    variant_uri = Some(resolve_url(base_url, uri));
                    break;
                }
            }
        }
    }
    if let Some(uri) = variant_uri {
        return Ok(ParsedPlaylist::Master {
            variant: validate_remote_url(&uri)?,
        });
    }

    let mut init: Option<String> = None;
    let mut init_byterange: Option<(u64, u64)> = None;
    let mut keys: Vec<HlsKey> = Vec::new();
    let mut segments: Vec<HlsSegment> = Vec::new();
    let mut next_byterange: Option<(Option<u64>, u64)> = None;
    let mut byterange_ends: HashMap<String, u64> = HashMap::new();

    for line in lines {
        if let Some(rest) = line.strip_prefix("#EXT-X-MAP:") {
            let attrs = parse_attributes(rest);
            if let Some(uri) = attrs.get("URI").filter(|u| !u.is_empty()) {
                init = Some(validate_remote_url(&resolve_url(base_url, uri))?);
                if let Some(raw_range) = attrs.get("BYTERANGE") {
                    if let Some((off, len)) = parse_byterange(raw_range) {
                        init_byterange = Some((off.unwrap_or(0), len));
                    }
                }
            }
        } else if let Some(rest) = line.strip_prefix("#EXT-X-KEY:") {
            let attrs = parse_attributes(rest);
            let method = attrs.get("METHOD").cloned().unwrap_or_default();
            if method != "NONE" {
                if let Some(uri) = attrs.get("URI").filter(|u| !u.is_empty()) {
                    let resolved = if uri.starts_with("data:") || uri.starts_with("skd://") {
                        uri.clone()
                    } else {
                        resolve_url(base_url, uri)
                    };
                    keys.push(HlsKey {
                        method,
                        uri: resolved,
                        keyformat: attrs.get("KEYFORMAT").cloned().unwrap_or_default(),
                    });
                }
            }
        } else if let Some(rest) = line.strip_prefix("#EXT-X-BYTERANGE:") {
            next_byterange = parse_byterange(rest);
        } else if !line.starts_with('#') {
            let seg_url = validate_remote_url(&resolve_url(base_url, line))?;
            let seg_range = if let Some((opt_off, len)) = next_byterange.take() {
                let off = opt_off.unwrap_or_else(|| *byterange_ends.get(&seg_url).unwrap_or(&0));
                byterange_ends.insert(seg_url.clone(), off.saturating_add(len));
                Some((off, len))
            } else {
                None
            };
            segments.push(HlsSegment {
                url: seg_url,
                byterange: seg_range,
            });
        }
    }

    if segments.is_empty() {
        return Err(WebAacError::new(
            "track_unavailable",
            "Apple Music 媒体播放列表中没有可用分片",
        ));
    }
    if segments.len() > MAX_SEGMENTS {
        return Err(WebAacError::new(
            "track_unavailable",
            "Apple Music 媒体分片数量异常",
        ));
    }

    Ok(ParsedPlaylist::Media {
        init,
        init_byterange,
        keys,
        segments,
    })
}

fn pick_fairplay_key_uri(keys: &[HlsKey]) -> Result<String, WebAacError> {
    for item in keys {
        let uri = item.uri.trim();
        let kf = item.keyformat.to_ascii_lowercase();
        if uri.starts_with("skd://") || kf.contains("streamingkeydelivery") {
            if !uri.starts_with("skd://") || uri.len() > 2048 {
                return Err(WebAacError::new(
                    "drm_protected",
                    "该曲目的 FairPlay 许可地址格式不受支持",
                ));
            }
            return Ok(uri.to_string());
        }
    }
    Err(WebAacError::new(
        "drm_protected",
        "该曲目没有可用的 FairPlay 许可地址",
    ))
}

fn pick_legacy_fairplay_asset(song: &Value) -> Result<(String, String), WebAacError> {
    let assets = song
        .get("assets")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    for flavor in ["30:cbcp256", "34:cbcp64"] {
        for asset in assets {
            if asset.get("flavor").and_then(Value::as_str) == Some(flavor) {
                if let Some(url) = asset.get("URL").and_then(Value::as_str) {
                    if !url.is_empty() {
                        return Ok((validate_remote_url(url)?, flavor.to_string()));
                    }
                }
            }
        }
    }
    for flavor in ["28:ctrp256", "32:ctrp64"] {
        if assets
            .iter()
            .any(|a| a.get("flavor").and_then(Value::as_str) == Some(flavor) && a.get("URL").is_some())
        {
            return Err(WebAacError::widevine_only(
                "该曲目仅提供 Widevine AAC 流，无 FairPlay 30:cbcp256 资产",
            ));
        }
    }
    Err(WebAacError::new(
        "track_unavailable",
        "该曲目没有可用的会员 AAC 音频流",
    ))
}

fn extract_index_script_path(html: &str) -> Option<String> {
    let bytes = html.as_bytes();
    let needle = b"assets/index";
    let mut start = 0;
    while let Some(pos) = html[start..].find("assets/index") {
        let abs = start + pos;
        let next = bytes.get(abs + needle.len()).copied().unwrap_or(0);
        if next == b'~' || next == b'-' {
            let tail = &html[abs..];
            if let Some(end) = tail.find(|c: char| matches!(c, '"' | '\'' | ' ' | '\t' | '\r' | '\n' | '<' | '>')) {
                let candidate = &tail[..end];
                if candidate.ends_with(".js") {
                    return Some(candidate.to_string());
                }
            }
        }
        start = abs + needle.len();
    }
    None
}

fn extract_developer_jwt(js: &str) -> Option<String> {
    let marker = "eyJ0eXAiOiJKV1QiLCJhbGciOiJFUzI1NiIs";
    if let Some(pos) = js.find(marker) {
        let tail = &js[pos..];
        let end = tail
            .find(|c: char| !c.is_ascii_alphanumeric() && c != '_' && c != '-' && c != '.')
            .unwrap_or(tail.len());
        let token = &tail[..end];
        if token.len() > 80 && token.split('.').count() == 3 {
            return Some(token.to_string());
        }
    }
    // Generic fallback for ES256 JWTs starting with `"eyJ` or `'eyJ`.
    let mut offset = 0;
    while let Some(pos) = js[offset..].find("eyJ") {
        let abs = offset + pos;
        let prev = abs.checked_sub(1).and_then(|i| js.as_bytes().get(i)).copied();
        if matches!(prev, Some(b'"' | b'\'')) {
            let tail = &js[abs..];
            let end = tail
                .find(|c: char| !c.is_ascii_alphanumeric() && c != '_' && c != '-' && c != '.')
                .unwrap_or(tail.len());
            let token = &tail[..end];
            if token.len() > 80 && token.split('.').count() == 3 {
                return Some(token.to_string());
            }
        }
        offset = abs + 3;
    }
    None
}

fn fetch_developer_token(force_refresh: bool) -> Result<String, WebAacError> {
    if let Ok(env_token) = std::env::var("APPLE_DEVELOPER_TOKEN") {
        let trimmed = env_token.trim();
        if !trimmed.is_empty() {
            return Ok(trimmed.to_string());
        }
    }
    if !force_refresh {
        if let Ok(guard) = dev_token_cache().lock() {
            if let Some(cached) = guard.as_ref() {
                if cached.fetched_at.elapsed() < Duration::from_secs(DEV_TOKEN_TTL_SECS) {
                    return Ok(cached.token.clone());
                }
            }
        }
    }

    let agent = web_agent()?;
    let mut script_path: Option<String> = None;
    for entry in [APPLE_MUSIC_SEARCH_FALLBACK, APPLE_MUSIC_NEW_FALLBACK, APPLE_MUSIC_HOMEPAGE] {
        let resp = agent
            .get(entry)
            .header("User-Agent", UA)
            .header("Accept-Language", "zh-CN,zh;q=0.9")
            .call();
        let Ok(mut response) = resp else { continue };
        if response.status().as_u16() != 200 {
            continue;
        }
        let Ok(body) = response
            .body_mut()
            .with_config()
            .limit(MAX_HTML_BYTES as u64)
            .read_to_string()
        else {
            continue;
        };
        if let Some(found) = extract_index_script_path(&body) {
            script_path = Some(found);
            break;
        }
    }
    let script_path = script_path.ok_or_else(|| {
        WebAacError::new("network_error", "无法获取 Apple Music 网页播放配置")
    })?;
    let script_url = format!("{APPLE_MUSIC_HOMEPAGE}/{}", script_path.trim_start_matches('/'));
    let mut script_resp = agent
        .get(&script_url)
        .header("User-Agent", UA)
        .header("Referer", "https://music.apple.com/")
        .call()
        .map_err(|_| WebAacError::new("network_error", "无法读取 Apple Music 网页播放脚本"))?;
    if script_resp.status().as_u16() != 200 {
        return Err(WebAacError::new("network_error", "无法读取 Apple Music 网页播放脚本"));
    }
    let script_text = script_resp
        .body_mut()
        .with_config()
        .limit(MAX_SCRIPT_BYTES as u64)
        .read_to_string()
        .map_err(|_| WebAacError::new("network_error", "读取 Apple Music 网页脚本失败"))?;
    let token = extract_developer_jwt(&script_text).ok_or_else(|| {
        WebAacError::new("network_error", "Apple Music 网页播放配置中缺少开发者令牌")
    })?;

    if let Ok(mut guard) = dev_token_cache().lock() {
        *guard = Some(CachedDevToken {
            token: token.clone(),
            fetched_at: Instant::now(),
        });
    }
    Ok(token)
}

fn check_subscription(
    media_user_token: &str,
    developer_token: &mut String,
    language: &str,
) -> Result<String, WebAacError> {
    let agent = web_agent()?;
    let url = format!("{AMP_API_URL}/v1/me/account?meta=subscription&l={language}");
    for attempt in 0..2 {
        let mut resp = agent
            .get(&url)
            .header("Accept", "*/*")
            .header("Accept-Language", "zh-CN,zh;q=0.9,en;q=0.8")
            .header("Origin", APPLE_MUSIC_HOMEPAGE)
            .header("Referer", "https://music.apple.com/")
            .header("User-Agent", UA)
            .header("Authorization", &format!("Bearer {developer_token}"))
            .header("Media-User-Token", media_user_token)
            .header("Cookie", &format!("media-user-token={media_user_token}"))
            .call()
            .map_err(|_| WebAacError::new("network_error", "连接 Apple Music 账号服务超时"))?;
        let status = resp.status().as_u16();
        if (status == 401 || status == 403) && attempt == 0 {
            if let Ok(fresh) = fetch_developer_token(true) {
                *developer_token = fresh;
                continue;
            }
        }
        if status == 401 || status == 403 {
            return Err(WebAacError::new(
                "login_required",
                "Apple Music 登录已失效或该授权不能用于网页播放",
            ));
        }
        if status == 429 {
            return Err(WebAacError::new(
                "network_error",
                "Apple Music 账号服务请求过于频繁，请稍后重试",
            ));
        }
        if !(200..300).contains(&status) {
            return Err(WebAacError::new(
                "network_error",
                "Apple Music 账号服务暂不可用",
            ));
        }
        let body = resp
            .body_mut()
            .with_config()
            .limit(1024 * 1024)
            .read_to_vec()
            .map_err(|_| WebAacError::new("network_error", "读取 Apple Music 账号响应失败"))?;
        let data: Value = serde_json::from_slice(&body).map_err(|_| {
            WebAacError::new("network_error", "Apple Music 账号服务返回了无法解析的响应")
        })?;
        let subscription = data
            .get("meta")
            .and_then(|m| m.get("subscription"))
            .and_then(Value::as_object);
        if let Some(sub) = subscription {
            if sub.get("active").and_then(Value::as_bool) == Some(false) {
                return Err(WebAacError::new(
                    "vip_required",
                    "当前 Apple Music 账号没有有效的订阅",
                ));
            }
            let storefront = sub
                .get("storefront")
                .and_then(Value::as_str)
                .unwrap_or("us")
                .to_ascii_uppercase();
            return Ok(storefront);
        }
        return Ok("US".to_string());
    }
    Err(WebAacError::new(
        "login_required",
        "Apple Music 登录已失效或该授权不能用于网页播放",
    ))
}

fn fetch_webplayback(
    media_user_token: &str,
    developer_token: &str,
    track_id: &str,
    language: &str,
) -> Result<Value, WebAacError> {
    let agent = web_agent()?;
    let payload = json!({
        "salableAdamId": track_id,
        "language": language,
    });
    let payload_bytes = serde_json::to_vec(&payload)
        .map_err(|_| WebAacError::new("decrypt_failed", "构造 webPlayback 请求失败"))?;
    let mut resp = agent
        .post(WEBPLAYBACK_API_URL)
        .header("Accept", "*/*")
        .header("Accept-Language", "zh-CN,zh;q=0.9,en;q=0.8")
        .header("Origin", APPLE_MUSIC_HOMEPAGE)
        .header("Referer", "https://music.apple.com/")
        .header("User-Agent", UA)
        .header("Content-Type", "application/json")
        .header("Authorization", &format!("Bearer {developer_token}"))
        .header("Media-User-Token", media_user_token)
        .header("Cookie", &format!("media-user-token={media_user_token}"))
        .send(payload_bytes.as_slice())
        .map_err(|_| WebAacError::new("network_error", "连接 Apple Music 播放服务超时"))?;
    let status = resp.status().as_u16();
    if status == 401 || status == 403 {
        return Err(WebAacError::new(
            "login_required",
            "Apple Music 要求重新登录后才能获取会员整曲",
        ));
    }
    if status == 404 {
        return Err(WebAacError::new(
            "track_unavailable",
            "该曲目在账号所在地区不可用",
        ));
    }
    if !(200..300).contains(&status) {
        return Err(WebAacError::new(
            "network_error",
            "Apple Music 播放服务暂不可用",
        ));
    }
    let body = resp
        .body_mut()
        .with_config()
        .limit(4 * 1024 * 1024)
        .read_to_vec()
        .map_err(|_| WebAacError::new("network_error", "读取 Apple Music 播放响应失败"))?;
    let data: Value = serde_json::from_slice(&body)
        .map_err(|_| WebAacError::new("network_error", "Apple Music 播放响应格式无效"))?;
    let songs = data.get("songList").and_then(Value::as_array);
    let Some(first) = songs.and_then(|s| s.first()) else {
        return Err(WebAacError::new(
            "vip_required",
            "当前账号无权获取该曲目的完整音频",
        ));
    };
    if !first.is_object() {
        return Err(WebAacError::new(
            "vip_required",
            "当前账号无权获取该曲目的完整音频",
        ));
    }
    Ok(first.clone())
}

fn download_bytes(
    url: &str,
    range: Option<(u64, u64)>,
    max_bytes: usize,
) -> Result<Vec<u8>, WebAacError> {
    let valid_url = validate_remote_url(url)?;
    let agent = web_agent()?;
    let mut last_err: Option<WebAacError> = None;
    for attempt in 0..2 {
        let mut req = agent
            .get(&valid_url)
            .header("User-Agent", UA)
            .header("Accept", "*/*");
        if let Some((offset, length)) = range {
            if length == 0 || length as usize > max_bytes {
                return Err(WebAacError::new(
                    "track_unavailable",
                    "Apple Music 分片范围异常",
                ));
            }
            req = req.header(
                "Range",
                &format!("bytes={offset}-{}", offset + length.saturating_sub(1)),
            );
        }
        match req.call() {
            Ok(mut resp) => {
                let status = resp.status().as_u16();
                if status == 401 || status == 403 {
                    return Err(WebAacError::new(
                        "login_required",
                        "Apple Music 拒绝了当前媒体会话",
                    ));
                }
                if status == 404 {
                    return Err(WebAacError::new(
                        "track_unavailable",
                        "Apple Music 媒体资源不存在",
                    ));
                }
                if status != 200 && status != 206 {
                    last_err = Some(WebAacError::new(
                        "network_error",
                        format!("Apple Music 媒体下载失败（{status}）"),
                    ));
                } else {
                    let mut body = resp
                        .body_mut()
                        .with_config()
                        .limit(max_bytes as u64 + 1)
                        .read_to_vec()
                        .map_err(|_| WebAacError::new("network_error", "下载 Apple Music 音频分片超时"))?;
                    if body.len() > max_bytes {
                        return Err(WebAacError::new(
                            "track_unavailable",
                            "Apple Music 媒体分片超过大小限制",
                        ));
                    }
                    if let Some((offset, length)) = range {
                        if status == 200 {
                            let start = offset as usize;
                            let end = start.saturating_add(length as usize).min(body.len());
                            if start > body.len() || end < start {
                                return Err(WebAacError::new(
                                    "track_unavailable",
                                    "Apple Music 分片字节范围越界",
                                ));
                            }
                            body = body[start..end].to_vec();
                        }
                    }
                    return Ok(body);
                }
            }
            Err(_) => {
                last_err = Some(WebAacError::new(
                    "network_error",
                    "下载 Apple Music 音频分片超时",
                ));
            }
        }
        if attempt == 0 {
            std::thread::sleep(Duration::from_millis(250));
        }
    }
    Err(last_err.unwrap_or_else(|| WebAacError::new("network_error", "下载 Apple Music 音频分片失败")))
}

fn load_media_playlist(url: &str, max_bytes: usize, depth: usize) -> Result<ParsedPlaylist, WebAacError> {
    if depth > 2 {
        return Err(WebAacError::new(
            "track_unavailable",
            "Apple Music 播放列表嵌套层级异常",
        ));
    }
    let raw = download_bytes(url, None, max_bytes.min(MAX_PLAYLIST_BYTES))?;
    let text = String::from_utf8(raw).map_err(|_| {
        WebAacError::new("track_unavailable", "Apple Music 播放列表编码无效")
    })?;
    match parse_media_playlist(&text, url)? {
        ParsedPlaylist::Master { variant } => load_media_playlist(&variant, max_bytes, depth + 1),
        media => Ok(media),
    }
}

fn load_fairplay_certificate() -> Result<Vec<u8>, WebAacError> {
    if let Ok(path) = std::env::var("APPLE_FAIRPLAY_CERT_FILE") {
        let trimmed = path.trim();
        if !trimmed.is_empty() {
            let bytes = std::fs::read(trimmed).map_err(|_| {
                WebAacError::new("decrypt_failed", "Apple FairPlay 证书文件不存在")
            })?;
            if bytes.is_empty() || bytes.len() > MAX_CERT_BYTES {
                return Err(WebAacError::new("decrypt_failed", "Apple FairPlay 证书体积异常"));
            }
            return Ok(bytes);
        }
    }
    if !BUNDLED_FAIRPLAY_CERT.is_empty() {
        return Ok(BUNDLED_FAIRPLAY_CERT.to_vec());
    }
    static REMOTE_CERT: OnceLock<Result<Vec<u8>, WebAacError>> = OnceLock::new();
    match REMOTE_CERT.get_or_init(|| download_bytes(FAIRPLAY_CERT_URL, None, MAX_CERT_BYTES)) {
        Ok(bytes) => Ok(bytes.clone()),
        Err(err) => Err(err.clone()),
    }
}

pub fn parse_fairplay_reply(raw_body: &[u8], status_code: u16) -> Result<Vec<u8>, WebAacError> {
    if status_code == 401 || status_code == 403 {
        return Err(WebAacError::new(
            "login_required",
            "Apple Music 拒绝了当前会话的 FairPlay 许可",
        ));
    }
    if status_code == 429 {
        return Err(WebAacError::new(
            "network_error",
            "Apple FairPlay 许可服务请求过于频繁",
        ));
    }
    if !(200..300).contains(&status_code) {
        return Err(WebAacError::new(
            "network_error",
            format!("Apple FairPlay 许可服务不可用（{status_code}）"),
        ));
    }
    let reply: Value = serde_json::from_slice(raw_body).map_err(|_| {
        WebAacError::new("network_error", "Apple FairPlay 许可服务返回了无法解析的响应")
    })?;
    let Some(obj) = reply.as_object() else {
        return Err(WebAacError::new(
            "network_error",
            "Apple FairPlay 许可服务返回了无效响应",
        ));
    };
    let license_b64 = obj.get("license").and_then(Value::as_str).unwrap_or("");
    if license_b64.is_empty() {
        let status = obj.get("status").and_then(Value::as_i64);
        let detail = match status {
            Some(-1002) => "Apple 未授予该音轨的 FairPlay 许可（不支持或账号权限不足）".to_string(),
            Some(-1001) => "Apple 拒绝了 FairPlay 许可请求（请求参数或音轨无效）".to_string(),
            Some(code) => format!("Apple 拒绝了 FairPlay 许可请求（status={code}）"),
            None => "未授予该音质的播放许可".to_string(),
        };
        return Err(WebAacError::new("drm_protected", detail));
    }
    let raw = base64::engine::general_purpose::STANDARD
        .decode(license_b64)
        .map_err(|_| WebAacError::new("decrypt_failed", "Apple FairPlay 许可不是有效的 Base64"))?;
    if raw.len() < 44 || raw.len() > 8 * 1024 * 1024 {
        return Err(WebAacError::new(
            "decrypt_failed",
            "Apple FairPlay 许可体积异常",
        ));
    }
    Ok(raw)
}

fn fetch_fairplay_content_key(
    media_user_token: &str,
    developer_token: &str,
    track_id: &str,
    key_uri: &str,
) -> Result<ContentKey, WebAacError> {
    let adam_id: u64 = track_id
        .parse()
        .map_err(|_| WebAacError::new("track_unavailable", "缺少有效的 Apple Music 目录曲目 ID"))?;
    let cert = load_fairplay_certificate()?;
    let spc = generate_spc(&cert, key_uri, adam_id)
        .map_err(|_| WebAacError::new("decrypt_failed", "本地 FairPlay SPC 生成失败"))?;
    let payload = json!({
        "challenge": base64::engine::general_purpose::STANDARD.encode(&spc.spc),
        "key-system": "com.apple.fps",
        "uri": key_uri,
        "adamId": track_id,
        "isLibrary": false,
        "user-initiated": true,
    });
    let payload_bytes = serde_json::to_vec(&payload)
        .map_err(|_| WebAacError::new("decrypt_failed", "构造 FairPlay 许可请求失败"))?;
    let agent = web_agent()?;
    let mut resp = agent
        .post(LICENSE_API_URL)
        .header("Accept", "*/*")
        .header("Accept-Language", "zh-CN,zh;q=0.9,en;q=0.8")
        .header("Origin", APPLE_MUSIC_HOMEPAGE)
        .header("Referer", "https://music.apple.com/")
        .header("User-Agent", UA)
        .header("Content-Type", "application/json")
        .header("Authorization", &format!("Bearer {developer_token}"))
        .header("Media-User-Token", media_user_token)
        .header("Cookie", &format!("media-user-token={media_user_token}"))
        .send(payload_bytes.as_slice())
        .map_err(|_| WebAacError::new("network_error", "连接 Apple FairPlay 许可服务超时"))?;
    let status = resp.status().as_u16();
    let body = resp
        .body_mut()
        .with_config()
        .limit(8 * 1024 * 1024)
        .read_to_vec()
        .map_err(|_| WebAacError::new("network_error", "读取 Apple FairPlay 许可响应失败"))?;
    let raw_ckc = parse_fairplay_reply(&body, status)?;
    unwrap_ckc(&raw_ckc, &spc.r1, &spc.anti_replay_seed, &spc.sk)
        .map_err(|_| WebAacError::new("decrypt_failed", "Apple FairPlay 许可解包失败"))
}

const MERGED_RANGE_CHUNK_BYTES: u64 = 2 * 1024 * 1024;
const SUBSCRIPTION_CACHE_TTL_SECS: u64 = 300;

#[derive(Debug, Clone)]
struct CachedSubscription {
    storefront: String,
    fetched_at: Instant,
}

fn subscription_cache() -> &'static Mutex<HashMap<[u8; 32], CachedSubscription>> {
    static CACHE: OnceLock<Mutex<HashMap<[u8; 32], CachedSubscription>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn token_fingerprint(token: &str) -> [u8; 32] {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(b"coda-web-aac-token-v1\0");
    hasher.update(token.as_bytes());
    hasher.finalize().into()
}

fn get_cached_storefront(token: &str) -> Option<String> {
    let key = token_fingerprint(token);
    let guard = subscription_cache().lock().ok()?;
    let entry = guard.get(&key)?;
    if entry.fetched_at.elapsed() < Duration::from_secs(SUBSCRIPTION_CACHE_TTL_SECS) {
        Some(entry.storefront.clone())
    } else {
        None
    }
}

fn put_cached_storefront(token: &str, storefront: &str) {
    let key = token_fingerprint(token);
    if let Ok(mut guard) = subscription_cache().lock() {
        if guard.len() >= 16 {
            guard.clear();
        }
        guard.insert(
            key,
            CachedSubscription {
                storefront: storefront.to_string(),
                fetched_at: Instant::now(),
            },
        );
    }
}

fn invalidate_cached_storefront(token: &str) {
    let key = token_fingerprint(token);
    if let Ok(mut guard) = subscription_cache().lock() {
        guard.remove(&key);
    }
}

/// Detect contiguous single-file BYTERANGE layout (init + all segments on the
/// same URL) and coalesce into larger parallel range requests to eliminate
/// dozens of per-segment HTTP round-trips.
fn plan_contiguous_range_chunks(
    init: Option<&str>,
    init_byterange: Option<(u64, u64)>,
    segments: &[HlsSegment],
    max_bytes: usize,
) -> Option<(String, Vec<(u64, u64)>)> {
    let first = segments.first()?;
    let first_range = first.byterange?;
    if first_range.1 == 0 {
        return None;
    }
    let url = first.url.as_str();
    let (start_offset, mut expected_next) = match (init, init_byterange) {
        (Some(init_url), Some((init_off, init_len))) => {
            if init_url != url || init_len == 0 || init_off.checked_add(init_len)? != first_range.0 {
                return None;
            }
            (init_off, init_off + init_len)
        }
        (None, None) => (first_range.0, first_range.0),
        _ => return None,
    };
    for seg in segments {
        let (off, len) = seg.byterange?;
        if seg.url != url || len == 0 || off != expected_next {
            return None;
        }
        expected_next = off.checked_add(len)?;
    }
    let total_len = expected_next.checked_sub(start_offset)?;
    if total_len == 0 || total_len as usize > max_bytes {
        return None;
    }
    let chunk_size = if total_len <= MERGED_RANGE_CHUNK_BYTES {
        total_len
    } else {
        let target = total_len.div_ceil(6);
        target.max(MERGED_RANGE_CHUNK_BYTES).min(MAX_SEGMENT_BYTES as u64)
    };
    let mut chunks = Vec::new();
    let mut cursor = start_offset;
    while cursor < expected_next {
        let len = (expected_next - cursor).min(chunk_size);
        chunks.push((cursor, len));
        cursor += len;
    }
    Some((url.to_string(), chunks))
}

fn download_encrypted_media(
    init: Option<&str>,
    init_byterange: Option<(u64, u64)>,
    segments: &[HlsSegment],
    max_bytes: usize,
) -> Result<Vec<u8>, WebAacError> {
    if let Some((shared_url, chunks)) = plan_contiguous_range_chunks(init, init_byterange, segments, max_bytes) {
        let coalesced: Vec<HlsSegment> = chunks
            .into_iter()
            .map(|(off, len)| HlsSegment {
                url: shared_url.clone(),
                byterange: Some((off, len)),
            })
            .collect();
        return download_segments_parallel(None, None, &coalesced, max_bytes);
    }
    download_segments_parallel(init, init_byterange, segments, max_bytes)
}

fn download_segments_parallel(
    init: Option<&str>,
    init_byterange: Option<(u64, u64)>,
    segments: &[HlsSegment],
    max_bytes: usize,
) -> Result<Vec<u8>, WebAacError> {
    let mut total_bytes = 0usize;
    let init_bytes = if let Some(init_url) = init {
        let b = download_bytes(init_url, init_byterange, max_bytes)?;
        total_bytes = total_bytes.saturating_add(b.len());
        if total_bytes > max_bytes {
            return Err(WebAacError::new(
                "track_unavailable",
                "该曲目音频超过大小限制",
            ));
        }
        b
    } else {
        Vec::new()
    };

    let worker_count = segments.len().clamp(1, 6);
    let next_index = AtomicUsize::new(0);
    let accumulated = AtomicUsize::new(total_bytes);
    let slots: Mutex<Vec<Option<Vec<u8>>>> = Mutex::new(vec![None; segments.len()]);
    let first_error: Mutex<Option<WebAacError>> = Mutex::new(None);

    std::thread::scope(|scope| {
        for _ in 0..worker_count {
            scope.spawn(|| loop {
                if first_error.lock().map(|g| g.is_some()).unwrap_or(true) {
                    break;
                }
                let idx = next_index.fetch_add(1, Ordering::Relaxed);
                if idx >= segments.len() {
                    break;
                }
                let seg = &segments[idx];
                match download_bytes(&seg.url, seg.byterange, MAX_SEGMENT_BYTES.min(max_bytes)) {
                    Ok(bytes) => {
                        let new_total = accumulated.fetch_add(bytes.len(), Ordering::Relaxed) + bytes.len();
                        if new_total > max_bytes {
                            if let Ok(mut err_slot) = first_error.lock() {
                                if err_slot.is_none() {
                                    *err_slot = Some(WebAacError::new(
                                        "track_unavailable",
                                        "该曲目音频超过服务端大小限制",
                                    ));
                                }
                            }
                            break;
                        }
                        if let Ok(mut guard) = slots.lock() {
                            guard[idx] = Some(bytes);
                        }
                    }
                    Err(err) => {
                        if let Ok(mut err_slot) = first_error.lock() {
                            if err_slot.is_none() {
                                *err_slot = Some(err);
                            }
                        }
                        break;
                    }
                }
            });
        }
    });

    if let Some(err) = first_error.into_inner().ok().flatten() {
        return Err(err);
    }

    let parts = slots
        .into_inner()
        .map_err(|_| WebAacError::new("decrypt_failed", "合并音频分片失败"))?;
    let total_len: usize = init_bytes.len()
        + parts
            .iter()
            .map(|p| p.as_ref().map(Vec::len).unwrap_or(0))
            .sum::<usize>();
    if total_len < 128 {
        return Err(WebAacError::new(
            "track_unavailable",
            "Apple Music 返回的音频内容为空",
        ));
    }
    if total_len > max_bytes {
        return Err(WebAacError::new(
            "track_unavailable",
            "该曲目音频超过服务端大小限制",
        ));
    }
    let mut out = Vec::with_capacity(total_len);
    out.extend_from_slice(&init_bytes);
    for slot in parts {
        let Some(chunk) = slot else {
            return Err(WebAacError::new(
                "network_error",
                "下载 Apple Music 音频分片不完整",
            ));
        };
        out.extend_from_slice(&chunk);
    }
    Ok(out)
}

fn write_file_atomic(output_path: &Path, data: &[u8]) -> Result<(), WebAacError> {
    let parent = output_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    std::fs::create_dir_all(parent)
        .map_err(|_| WebAacError::new("decrypt_failed", "创建解码输出目录失败"))?;
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp = parent.join(format!(".aac-{}-{nonce}.tmp", std::process::id()));
    let write_res = std::fs::write(&tmp, data);
    if write_res.is_err() {
        let _ = std::fs::remove_file(&tmp);
        return Err(WebAacError::new("decrypt_failed", "写入解码输出文件失败"));
    }
    if std::fs::rename(&tmp, output_path).is_err() {
        // On Windows rename over an existing file can fail; fall back to remove + rename.
        let _ = std::fs::remove_file(output_path);
        if std::fs::rename(&tmp, output_path).is_err() {
            let _ = std::fs::remove_file(&tmp);
            return Err(WebAacError::new("decrypt_failed", "保存解码输出文件失败"));
        }
    }
    Ok(())
}

/// Resolve one Apple Music catalog track to a local plaintext AAC 256K M4A file
/// using `media-user-token` + pure-Rust Kotone FairPlay SPC/CKC + `cbc2` decryption.
pub fn resolve_web_aac_to_file(
    track_id: &str,
    media_user_token: &str,
    language: &str,
    output_path: &str,
    max_bytes: Option<usize>,
) -> Result<WebAacResult, WebAacError> {
    resolve_web_aac_to_file_with_hint(track_id, media_user_token, language, output_path, max_bytes, None)
}

/// Same as [`resolve_web_aac_to_file`], with an optional pre-fetched Apple Music
/// web developer JWT hint to eliminate cold-start HTML/JS token discovery RTTs.
pub fn resolve_web_aac_to_file_with_hint(
    track_id: &str,
    media_user_token: &str,
    language: &str,
    output_path: &str,
    max_bytes: Option<usize>,
    developer_token_hint: Option<&str>,
) -> Result<WebAacResult, WebAacError> {
    let track_id = validate_track_id(track_id)?;
    let token = validate_media_user_token(media_user_token)?;
    let language = validate_language(language);
    let out_raw = output_path.trim();
    if out_raw.is_empty() {
        return Err(WebAacError::new("decrypt_failed", "解码服务未配置输出路径"));
    }
    let out_path = PathBuf::from(out_raw);
    let is_m4a = out_path
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("m4a"));
    if !is_m4a {
        return Err(WebAacError::new("decrypt_failed", "解码服务输出格式无效"));
    }
    let max_bytes = max_bytes
        .unwrap_or(DEFAULT_MAX_MEDIA_BYTES)
        .clamp(MIN_MEDIA_BYTES, HARD_MAX_MEDIA_BYTES);

    let hint_clean = developer_token_hint
        .map(str::trim)
        .filter(|t| t.len() > 80 && t.split('.').count() == 3 && !t.bytes().any(|b| b <= 0x20 || b == 0x7f));
    let mut developer_token = match hint_clean {
        Some(hint) => {
            if let Ok(mut guard) = dev_token_cache().lock() {
                if guard.is_none() {
                    *guard = Some(CachedDevToken {
                        token: hint.to_string(),
                        fetched_at: Instant::now(),
                    });
                }
            }
            hint.to_string()
        }
        None => fetch_developer_token(false)?,
    };

    // Call webPlayback directly to avoid a redundant serial `/v1/me/account`
    // round-trip on every track; fall back to `check_subscription` only on
    // auth/entitlement failure so error classification stays accurate.
    let mut storefront = get_cached_storefront(&token).unwrap_or_else(|| "US".to_string());
    let song = match fetch_webplayback(&token, &developer_token, &track_id, &language) {
        Ok(song) => song,
        Err(err) if err.code == "login_required" => {
            invalidate_cached_storefront(&token);
            if let Ok(fresh) = fetch_developer_token(true) {
                developer_token = fresh;
                match fetch_webplayback(&token, &developer_token, &track_id, &language) {
                    Ok(song) => song,
                    Err(retry_err) => {
                        if retry_err.code == "login_required" || retry_err.code == "vip_required" {
                            storefront = check_subscription(&token, &mut developer_token, &language)?;
                            put_cached_storefront(&token, &storefront);
                        }
                        return Err(retry_err);
                    }
                }
            } else {
                return Err(err);
            }
        }
        Err(err) if err.code == "vip_required" => {
            storefront = check_subscription(&token, &mut developer_token, &language)?;
            put_cached_storefront(&token, &storefront);
            return Err(err);
        }
        Err(err) => return Err(err),
    };
    let (stream_url, flavor) = pick_legacy_fairplay_asset(&song)?;

    let ParsedPlaylist::Media {
        init,
        init_byterange,
        keys,
        segments,
    } = load_media_playlist(&stream_url, max_bytes, 0)?
    else {
        return Err(WebAacError::new(
            "track_unavailable",
            "Apple Music 未返回可解析的媒体播放列表",
        ));
    };
    let key_uri = pick_fairplay_key_uri(&keys)?;
    // Run FairPlay CKC license acquisition in parallel with concurrent media
    // download so the license round-trip is completely hidden behind media I/O.
    let (key_res, media_res) = std::thread::scope(|scope| {
        let key_handle = scope.spawn(|| {
            fetch_fairplay_content_key(&token, &developer_token, &track_id, &key_uri)
        });
        let encrypted = download_encrypted_media(
            init.as_deref(),
            init_byterange,
            &segments,
            max_bytes,
        );
        let key = key_handle.join().unwrap_or_else(|_| {
            Err(WebAacError::new("decrypt_failed", "FairPlay 许可线程异常"))
        });
        (key, encrypted)
    });
    let content_key = key_res?;
    let encrypted = media_res?;
    let m4a_bytes = decrypt_cbc2_to_m4a(&encrypted, &content_key.key, &content_key.iv)
        .map_err(|_| WebAacError::new("decrypt_failed", "Apple Music FairPlay 音频解密失败"))?;
    if m4a_bytes.len() < 1024 {
        return Err(WebAacError::new("decrypt_failed", "Apple Music 解码输出为空"));
    }
    write_file_atomic(&out_path, &m4a_bytes)?;

    let metadata = song
        .get("assets")
        .and_then(Value::as_array)
        .and_then(|a| a.first())
        .and_then(|first| first.get("metadata"))
        .and_then(Value::as_object);
    let title = metadata
        .and_then(|m| m.get("itemName"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let artist = metadata
        .and_then(|m| m.get("artistName"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let album = metadata
        .and_then(|m| m.get("playlistName"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();

    Ok(WebAacResult {
        ok: true,
        output_path: out_path.display().to_string(),
        bytes: m4a_bytes.len(),
        codec: "aac".to_string(),
        title,
        artist,
        album,
        flavor,
        requested_codec: "aac-legacy".to_string(),
        storefront,
        decryption: "fairplay-local-rust".to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_track_id_and_hosts() {
        assert_eq!(validate_track_id("6771326787").unwrap(), "6771326787");
        for bad in ["", "0", "i.private", "../1", "abc"] {
            assert_eq!(validate_track_id(bad).unwrap_err().code, "track_unavailable");
        }
        assert!(validate_remote_url("https://audio-ssl.itunes.apple.com/a/b.m4a").is_ok());
        for bad in [
            "http://audio-ssl.itunes.apple.com/a.m4a",
            "https://127.0.0.1/a.m4a",
            "https://evil.example/a.m4a",
            "https://user:pass@audio-ssl.itunes.apple.com/a.m4a",
        ] {
            assert_eq!(validate_remote_url(bad).unwrap_err().code, "track_unavailable");
        }
    }

    #[test]
    fn parses_master_and_byterange_media_playlists() {
        let master = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=256000,CODECS=\"mp4a.40.2\"\naudio/media.m3u8\n";
        let parsed = parse_media_playlist(master, "https://hls.itunes.apple.com/a/master.m3u8").unwrap();
        assert_eq!(
            parsed,
            ParsedPlaylist::Master {
                variant: "https://hls.itunes.apple.com/a/audio/media.m3u8".to_string()
            }
        );

        let media = concat!(
            "#EXTM3U\n",
            "#EXT-X-MAP:URI=\"r.mp4\",BYTERANGE=\"1020@0\"\n",
            "#EXT-X-KEY:METHOD=SAMPLE-AES,URI=\"skd://itunes.apple.com/v4/test\",KEYFORMAT=\"com.apple.streamingkeydelivery\"\n",
            "#EXTINF:1.0,\n#EXT-X-BYTERANGE:100@0\nr.mp4\n",
            "#EXTINF:1.0,\n#EXT-X-BYTERANGE:200\nr.mp4\n",
            "#EXT-X-ENDLIST\n"
        );
        let parsed_media = parse_media_playlist(media, "https://hls.itunes.apple.com/a/r.m3u8").unwrap();
        match parsed_media {
            ParsedPlaylist::Media {
                init,
                init_byterange,
                keys,
                segments,
            } => {
                assert_eq!(init.as_deref(), Some("https://hls.itunes.apple.com/a/r.mp4"));
                assert_eq!(init_byterange, Some((0, 1020)));
                assert_eq!(pick_fairplay_key_uri(&keys).unwrap(), "skd://itunes.apple.com/v4/test");
                assert_eq!(segments.len(), 2);
                assert_eq!(segments[0].byterange, Some((0, 100)));
                assert_eq!(segments[1].byterange, Some((100, 200)));
            }
            _ => panic!("expected media playlist"),
        }
    }

    #[test]
    fn picks_fairplay_asset_over_widevine_and_flags_widevine_only() {
        let both = json!({
            "assets": [
                {"flavor": "28:ctrp256", "URL": "https://audio-ssl.itunes.apple.com/wv.m3u8"},
                {"flavor": "30:cbcp256", "URL": "https://audio-ssl.itunes.apple.com/fp.m3u8"},
            ]
        });
        let (url, flavor) = pick_legacy_fairplay_asset(&both).unwrap();
        assert_eq!(url, "https://audio-ssl.itunes.apple.com/fp.m3u8");
        assert_eq!(flavor, "30:cbcp256");

        let wv_only = json!({
            "assets": [
                {"flavor": "28:ctrp256", "URL": "https://audio-ssl.itunes.apple.com/wv.m3u8"}
            ]
        });
        let err = pick_legacy_fairplay_asset(&wv_only).unwrap_err();
        assert_eq!(err.code, "drm_protected");
        assert!(err.widevine_only);
    }

    #[test]
    fn maps_fairplay_license_errors() {
        assert_eq!(parse_fairplay_reply(b"{}", 401).unwrap_err().code, "login_required");
        assert_eq!(parse_fairplay_reply(b"{\"status\":-1002}", 200).unwrap_err().code, "drm_protected");
        assert_eq!(
            parse_fairplay_reply(b"{\"license\":\"not-base64!!\"}", 200).unwrap_err().code,
            "decrypt_failed"
        );
    }

    #[test]
    fn coalesces_contiguous_web_aac_byteranges() {
        let mut segs = Vec::new();
        let mut off = 1024u64;
        for _ in 0..16 {
            segs.push(HlsSegment {
                url: "https://audio-ssl.itunes.apple.com/a/r.mp4".to_string(),
                byterange: Some((off, 500_000)),
            });
            off += 500_000;
        }
        let (url, chunks) = plan_contiguous_range_chunks(
            Some("https://audio-ssl.itunes.apple.com/a/r.mp4"),
            Some((0, 1024)),
            &segs,
            DEFAULT_MAX_MEDIA_BYTES,
        )
        .expect("contiguous segments should coalesce");
        assert_eq!(url, "https://audio-ssl.itunes.apple.com/a/r.mp4");
        assert!(chunks.len() <= 6, "16 segments should coalesce into <=6 large chunks: {}", chunks.len());
        let total: u64 = chunks.iter().map(|(_, len)| *len).sum();
        assert_eq!(total, 1024 + 16 * 500_000);
    }
}
