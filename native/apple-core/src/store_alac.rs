//! Store ALAC playback chain: subPlaybackDispatch -> Enhanced HLS -> Store FPS CKC
//! -> local CBCS decryption/remux.
//!
//! The authenticated Apple Account SDK signs all Store/FPS requests. HLS media
//! bytes are fetched over HTTPS and decrypted in memory by the Rust core; no
//! content key is passed to a helper process or written to disk.

use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use base64::Engine as _;
use serde_json::{json, Value};
use ureq::{Agent, Proxy};
use ureq::tls::{PemItem, RootCerts, TlsConfig, TlsProvider, parse_pem};

use crate::apple_auth::{AppleAuthClient, StorePlaybackIdentity, decode_store_body};
use crate::fairplay_license::{ContentKey, generate_spc, unwrap_ckc};
use crate::{DecryptInput, PrefetchPolicy, QualityProfile, decrypt_to_m4a};

const DISPATCH_ACTION: &str = "subDownload";
const DISPATCH_MIME: &str = "application/x-apple-plist";
const FPS_URL: &str = "https://play.itunes.apple.com/WebObjects/MZPlay.woa/music/fps";
const FPS_CERTIFICATE_URL: &str = "https://s.mzstatic.com/skdtool_2021_certbundle.bin";
const TRACK_SYNC: u32 = 302;
const MAX_PLAYLIST_BYTES: usize = 2 * 1024 * 1024;
const MAX_CERT_BYTES: usize = 64 * 1024;
const MAX_MEDIA_BYTES: usize = 180 * 1024 * 1024;
const MAX_SEGMENT_BYTES: usize = 32 * 1024 * 1024;
const MERGED_RANGE_MIN_CHUNK_BYTES: u64 = 2 * 1024 * 1024;
const MERGED_RANGE_MAX_CHUNK_BYTES: u64 = 6 * 1024 * 1024;
const MAX_DOWNLOAD_WORKERS: usize = 6;

/// Target audio tier resolved from a Store Enhanced HLS master playlist.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StoreQuality {
    /// Hi-Res Lossless ALAC strictly above 48 kHz (e.g., 24-bit / 96-192 kHz).
    Hires,
    /// Standard Lossless ALAC (prefers <= 48 kHz, e.g., 16/24-bit 44.1-48 kHz).
    Lossless,
    /// High Quality stereo AAC 256 kbps (`mp4a.40.2` / `audio-stereo-256`).
    Aac256,
}

impl StoreQuality {
    pub fn parse(raw: Option<&str>) -> Option<Self> {
        let norm = raw.unwrap_or("").trim().to_ascii_lowercase();
        match norm.as_str() {
            "" | "lossless" | "alac" | "sq" => Some(Self::Lossless),
            "hires" | "hi-res" | "alac-hires" | "hi_res" => Some(Self::Hires),
            "aac-256" | "aac256" | "aac" | "high" | "hq" => Some(Self::Aac256),
            _ => None,
        }
    }

    pub fn canonical_id(self) -> &'static str {
        match self {
            Self::Hires => "hires",
            Self::Lossless => "lossless",
            Self::Aac256 => "aac-256",
        }
    }

    pub fn actual_quality(self) -> &'static str {
        match self {
            Self::Hires => "alac-hires",
            Self::Lossless => "alac",
            Self::Aac256 => "aac-256",
        }
    }

    pub fn codec_name(self) -> &'static str {
        match self {
            Self::Hires | Self::Lossless => "alac",
            Self::Aac256 => "aac",
        }
    }
}

/// Summary of real audio tiers advertised by a track's Enhanced HLS master playlist.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct MasterVariantSummary {
    pub has_hires: bool,
    pub hires_sample_rate: u32,
    pub hires_bit_depth: u8,
    pub has_lossless: bool,
    pub lossless_sample_rate: u32,
    pub lossless_bit_depth: u8,
    pub has_aac256: bool,
}

impl MasterVariantSummary {
    pub fn available_qualities(&self) -> Vec<&'static str> {
        let mut out = Vec::with_capacity(3);
        if self.has_hires {
            out.push("hires");
        }
        if self.has_lossless {
            out.push("lossless");
        }
        if self.has_aac256 {
            out.push("aac-256");
        }
        out
    }
}

/// Cached dispatch + master playlist data for fast cross-quality switching.
#[derive(Debug, Clone)]
pub struct CachedMasterData {
    pub master_url: String,
    pub master_text: String,
    pub title: String,
    pub artist: String,
    pub album: String,
}

/// ALAC or AAC variant selected from an Enhanced HLS master playlist.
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

/// Parsed media playlist needed for Store Enhanced HLS decryption.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HlsMedia {
    pub init_url: String,
    pub init_range: Option<(u64, u64)>,
    pub segments: Vec<HlsSegment>,
    pub fairplay_key_uris: Vec<String>,
}

/// Result metadata for a completed Store audio resolve.
#[derive(Debug, Clone)]
pub struct StoreAlacResult {
    pub output_path: String,
    pub bytes: usize,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub quality: String,
    pub actual_quality: String,
    pub codec: String,
    pub sample_rate: u32,
    pub bit_depth: u8,
    pub summary: MasterVariantSummary,
    pub master_data: CachedMasterData,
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

fn collect_master_variants(master_text: &str) -> (Vec<AlacVariant>, Vec<AlacVariant>) {
    let lines: Vec<&str> = master_text
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect();
    let mut alac_variants = Vec::new();
    let mut aac_variants = Vec::new();
    for (index, line) in lines.iter().enumerate() {
        if let Some(attrs_text) = line.strip_prefix("#EXT-X-STREAM-INF:") {
            let attrs = parse_attribute_list(attrs_text);
            let audio_group = attrs.get("AUDIO").cloned().unwrap_or_default();
            let codecs = attrs.get("CODECS").cloned().unwrap_or_default();
            let codec_lower = codecs.to_ascii_lowercase();
            let group_lower = audio_group.to_ascii_lowercase();
            let Some(uri_line) = lines.iter().skip(index + 1).find(|l| !l.starts_with('#')) else {
                continue;
            };
            let bandwidth = attrs
                .get("AVERAGE-BANDWIDTH")
                .or_else(|| attrs.get("BANDWIDTH"))
                .and_then(|value| value.parse::<u64>().ok())
                .unwrap_or(0);
            let stable_variant_id = attrs.get("STABLE-VARIANT-ID").cloned().unwrap_or_default();
            let parsed_alac = parse_alac_group(&audio_group);
            let is_alac = parsed_alac.is_some()
                || codec_lower.split(',').any(|part| part.trim() == "alac")
                || codec_lower.contains("alac");
            if is_alac {
                let (sample_rate, bit_depth) = parsed_alac.unwrap_or((0, 0));
                alac_variants.push(AlacVariant {
                    uri: uri_line.to_string(),
                    audio_group,
                    codecs,
                    bandwidth,
                    stable_variant_id,
                    sample_rate,
                    bit_depth,
                });
                continue;
            }
            let is_aac_lc = (codec_lower.split(',').any(|part| part.trim() == "mp4a.40.2")
                || (group_lower.starts_with("audio-stereo-") && !codec_lower.contains("mp4a.40.5")))
                && !codec_lower.contains("ec-3")
                && !codec_lower.contains("ac-3")
                && !group_lower.contains("atmos")
                && !group_lower.contains("spatial")
                && !group_lower.contains("binaural")
                && !group_lower.contains("downmix")
                && !group_lower.contains("heaac");
            if is_aac_lc {
                aac_variants.push(AlacVariant {
                    uri: uri_line.to_string(),
                    audio_group,
                    codecs,
                    bandwidth,
                    stable_variant_id,
                    sample_rate: 44_100,
                    bit_depth: 16,
                });
            }
        } else if let Some(attrs_text) = line.strip_prefix("#EXT-X-MEDIA:") {
            let attrs = parse_attribute_list(attrs_text);
            if attrs.get("TYPE").map(|v| v.eq_ignore_ascii_case("AUDIO")) != Some(true) {
                continue;
            }
            let Some(uri) = attrs.get("URI").filter(|u| !u.trim().is_empty()) else {
                continue;
            };
            let group = attrs.get("GROUP-ID").cloned().unwrap_or_default();
            let group_lower = group.to_ascii_lowercase();
            let channels = attrs.get("CHANNELS").cloned().unwrap_or_default();
            if let Some((sample_rate, bit_depth)) = parse_alac_group(&group) {
                if !alac_variants.iter().any(|v| v.uri == *uri) {
                    alac_variants.push(AlacVariant {
                        uri: uri.clone(),
                        audio_group: group,
                        codecs: "alac".to_string(),
                        bandwidth: 0,
                        stable_variant_id: attrs.get("STABLE-RENDITION-ID").cloned().unwrap_or_default(),
                        sample_rate,
                        bit_depth,
                    });
                }
            } else if group_lower.starts_with("audio-stereo-")
                && !group_lower.contains("heaac")
                && !group_lower.contains("atmos")
                && !group_lower.contains("spatial")
                && !group_lower.contains("binaural")
                && !group_lower.contains("downmix")
                && (channels.is_empty() || channels == "2")
            {
                let hinted_bw = if group_lower.contains("256") {
                    256_000
                } else if group_lower.contains("128") {
                    128_000
                } else if group_lower.contains("64") {
                    64_000
                } else {
                    0
                };
                if !aac_variants.iter().any(|v| v.uri == *uri) {
                    aac_variants.push(AlacVariant {
                        uri: uri.clone(),
                        audio_group: group,
                        codecs: "mp4a.40.2".to_string(),
                        bandwidth: hinted_bw,
                        stable_variant_id: attrs.get("STABLE-RENDITION-ID").cloned().unwrap_or_default(),
                        sample_rate: 44_100,
                        bit_depth: 16,
                    });
                }
            }
        }
    }
    (alac_variants, aac_variants)
}

fn pick_hires_alac(alac_variants: &[AlacVariant]) -> Option<AlacVariant> {
    alac_variants
        .iter()
        .filter(|v| v.sample_rate > 48_000)
        .max_by_key(|v| (v.sample_rate, v.bit_depth, v.bandwidth))
        .cloned()
}

fn pick_standard_lossless_alac(alac_variants: &[AlacVariant]) -> Option<AlacVariant> {
    // Apple Music defines standard Lossless as up to 24-bit/48 kHz ALAC.
    // Preferring <= 48 kHz avoids needlessly downloading 120-160 MB 192 kHz
    // files when the user requested standard Lossless.
    let standard = alac_variants
        .iter()
        .filter(|v| v.sample_rate > 0 && v.sample_rate <= 48_000)
        .max_by_key(|v| (v.sample_rate, v.bit_depth, v.bandwidth))
        .cloned();
    if standard.is_some() {
        return standard;
    }
    // Fallback if a track has only unlabeled or exclusively >48 kHz ALAC.
    alac_variants
        .iter()
        .min_by_key(|v| (v.sample_rate, v.bit_depth, v.bandwidth))
        .cloned()
}

fn pick_aac_256(aac_variants: &[AlacVariant]) -> Option<AlacVariant> {
    aac_variants
        .iter()
        .max_by_key(|v| {
            let group_lower = v.audio_group.to_ascii_lowercase();
            let exact_256 = group_lower == "audio-stereo-256" || group_lower.ends_with("-256");
            let stereo = group_lower.contains("stereo") || v.codecs.to_ascii_lowercase().contains("mp4a.40.2");
            let prefers_non_ctrp = !group_lower.contains("ctrp");
            (exact_256, prefers_non_ctrp, stereo, v.bandwidth)
        })
        .cloned()
}

/// Inspect all real tiers available in an Enhanced HLS master playlist.
pub fn inspect_master_variants(master_text: &str) -> MasterVariantSummary {
    let (alac_variants, aac_variants) = collect_master_variants(master_text);
    let hires = pick_hires_alac(&alac_variants);
    let lossless = pick_standard_lossless_alac(&alac_variants);
    let aac = pick_aac_256(&aac_variants);
    MasterVariantSummary {
        has_hires: hires.is_some(),
        hires_sample_rate: hires.as_ref().map_or(0, |v| v.sample_rate),
        hires_bit_depth: hires.as_ref().map_or(0, |v| v.bit_depth),
        has_lossless: lossless.is_some(),
        lossless_sample_rate: lossless.as_ref().map_or(0, |v| v.sample_rate),
        lossless_bit_depth: lossless.as_ref().map_or(0, |v| v.bit_depth),
        has_aac256: aac.is_some(),
    }
}

/// Select the variant matching the requested official tier without mislabeling.
pub fn select_store_variant(master_text: &str, quality: StoreQuality) -> Result<AlacVariant, String> {
    let (alac_variants, aac_variants) = collect_master_variants(master_text);
    match quality {
        StoreQuality::Hires => pick_hires_alac(&alac_variants)
            .ok_or_else(|| "quality_unsupported: Enhanced HLS master has no Hi-Res Lossless ALAC variant".to_string()),
        StoreQuality::Lossless => pick_standard_lossless_alac(&alac_variants)
            .ok_or_else(|| "quality_unsupported: Enhanced HLS master has no ALAC variant".to_string()),
        StoreQuality::Aac256 => pick_aac_256(&aac_variants)
            .ok_or_else(|| "quality_unsupported: Enhanced HLS master has no AAC 256 variant".to_string()),
    }
}

/// Select the highest ALAC variant from an Enhanced HLS master playlist (kept for compatibility).
pub fn select_alac_variant(master_text: &str) -> Result<AlacVariant, String> {
    let (alac_variants, _) = collect_master_variants(master_text);
    alac_variants
        .into_iter()
        .max_by_key(|v| (v.sample_rate, v.bit_depth, v.bandwidth))
        .ok_or_else(|| "Enhanced HLS master has no ALAC variant".to_string())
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

fn configured_public_proxy() -> Result<Option<Proxy>, String> {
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
            .map_err(|_| "network_error: invalid proxy configuration".to_string())?;
        return Ok(Some(proxy));
    }
    Ok(Proxy::try_from_env())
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
    let proxy = configured_public_proxy()?;
    let config = Agent::config_builder()
        .http_status_as_error(false)
        .max_redirects(5)
        .proxy(proxy)
        .max_idle_connections(16)
        .max_idle_connections_per_host(8)
        .timeout_connect(Some(Duration::from_secs(15)))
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

/// Return Apple's public FairPlay certificate bundle. Uses the compiled-in
/// bundle immediately (0 RTT) and falls back to HTTPS only if empty.
pub fn load_fairplay_certificate() -> Result<Vec<u8>, String> {
    let bundled = crate::web_aac::bundled_fairplay_certificate();
    if !bundled.is_empty() && bundled.len() <= MAX_CERT_BYTES {
        return Ok(bundled.to_vec());
    }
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
        let identity = self.playback_identity()?;
        self.store_dispatch_with_identity(track_id, &identity)
    }

    /// Call Store `subDownload` reusing a pre-derived playback identity and
    /// skipping redundant full-state snapshot serialization.
    pub fn store_dispatch_with_identity(
        &self,
        track_id: &str,
        identity: &StorePlaybackIdentity,
    ) -> Result<Value, String> {
        if !track_id.bytes().all(|b| b.is_ascii_digit()) || track_id.is_empty() {
            return Err("Store dispatch needs a numeric catalog track ID".to_string());
        }
        let (_guid, proof) = self.playback_proof_with_identity(identity, TRACK_SYNC)?;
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
        let (reply, _) =
            self.store_request_with_snapshot(DISPATCH_ACTION, "POST", &headers, &body, false)?;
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
        self.store_fps_key_with_identity(track_id, key_uri, cert_bundle, &identity)
    }

    /// Call Store `/music/fps` reusing a pre-derived playback identity.
    pub fn store_fps_key_with_identity(
        &self,
        track_id: &str,
        key_uri: &str,
        cert_bundle: &[u8],
        identity: &StorePlaybackIdentity,
    ) -> Result<ContentKey, String> {
        let spc = generate_spc(
            cert_bundle,
            key_uri,
            track_id
                .parse::<u64>()
                .map_err(|_| "track ID must be numeric")?,
        )?;
        let payload = json!({
            "guid": identity.guid,
            "offline": "true",
            "adamId": track_id,
            "spc": base64::engine::general_purpose::STANDARD.encode(&spc.spc),
            "keyUri": key_uri,
        });
        let body =
            serde_json::to_vec(&payload).map_err(|e| format!("encode Store FPS request: {e}"))?;
        let headers = [
            ("Content-Type".to_string(), "application/json".to_string()),
            ("Accept".to_string(), "application/json".to_string()),
        ];
        let (reply, _) =
            self.store_request_with_snapshot(FPS_URL, "POST", &headers, &body, false)?;
        let raw = check_store_response(&reply, "Store FPS license")?;
        let decoded: Value = serde_json::from_slice(&raw)
            .map_err(|e| format!("Store FPS reply invalid JSON: {e}"))?;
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

/// Coalesce contiguous single-file BYTERANGE segments (init + all segments on
/// the same URL) into large parallel range chunks to avoid 15-30 serial RTTs.
pub(crate) fn plan_contiguous_media_chunks(media: &HlsMedia) -> Option<Vec<HlsSegment>> {
    let (init_off, init_len) = media.init_range?;
    if init_len == 0 || media.segments.is_empty() {
        return None;
    }
    let shared_url = media.init_url.as_str();
    let mut cursor = init_off.checked_add(init_len)?;
    for seg in &media.segments {
        let (off, len) = seg.range?;
        if seg.url != shared_url || len == 0 || off != cursor {
            return None;
        }
        cursor = off.checked_add(len)?;
    }
    let total_len = cursor.checked_sub(init_off)?;
    if total_len == 0 || total_len as usize > MAX_MEDIA_BYTES {
        return None;
    }
    let chunk_size = if total_len <= MERGED_RANGE_MIN_CHUNK_BYTES {
        total_len
    } else {
        total_len
            .div_ceil(MAX_DOWNLOAD_WORKERS as u64)
            .clamp(MERGED_RANGE_MIN_CHUNK_BYTES, MERGED_RANGE_MAX_CHUNK_BYTES)
            .min(MAX_SEGMENT_BYTES as u64)
    };
    let mut tasks = Vec::new();
    let mut pos = init_off;
    while pos < cursor {
        let len = (cursor - pos).min(chunk_size);
        tasks.push(HlsSegment {
            url: shared_url.to_string(),
            range: Some((pos, len)),
        });
        pos += len;
    }
    Some(tasks)
}

fn https_get_with_retry(url: &str, range: Option<(u64, u64)>, max_bytes: usize) -> Result<Vec<u8>, String> {
    match https_get(url, range, max_bytes) {
        Ok(bytes) => Ok(bytes),
        Err(first_err) => {
            if first_err.contains("HTTP 401")
                || first_err.contains("HTTP 403")
                || first_err.contains("HTTP 404")
                || first_err.contains("exceeds")
            {
                return Err(first_err);
            }
            std::thread::sleep(Duration::from_millis(180));
            https_get(url, range, max_bytes)
        }
    }
}

/// Download init + segments concurrently (coalescing contiguous single-file
/// BYTERANGE assets into large parallel chunks) and return the encrypted fMP4.
fn download_hls_media(media: &HlsMedia) -> Result<Vec<u8>, String> {
    let tasks: Vec<HlsSegment> = if let Some(coalesced) = plan_contiguous_media_chunks(media) {
        coalesced
    } else {
        let mut all = Vec::with_capacity(1 + media.segments.len());
        all.push(HlsSegment {
            url: media.init_url.clone(),
            range: media.init_range,
        });
        all.extend(media.segments.iter().cloned());
        all
    };

    if tasks.len() == 1 {
        let bytes = https_get_with_retry(&tasks[0].url, tasks[0].range, MAX_SEGMENT_BYTES.min(MAX_MEDIA_BYTES))?;
        if bytes.len() < 128 {
            return Err("Store media is empty".to_string());
        }
        return Ok(bytes);
    }

    let worker_count = tasks.len().clamp(1, MAX_DOWNLOAD_WORKERS);
    let next_index = AtomicUsize::new(0);
    let accumulated = AtomicUsize::new(0);
    let slots: Mutex<Vec<Option<Vec<u8>>>> = Mutex::new(vec![None; tasks.len()]);
    let first_error: Mutex<Option<String>> = Mutex::new(None);

    std::thread::scope(|scope| {
        for _ in 0..worker_count {
            scope.spawn(|| loop {
                if first_error.lock().map(|g| g.is_some()).unwrap_or(true) {
                    break;
                }
                let idx = next_index.fetch_add(1, Ordering::Relaxed);
                if idx >= tasks.len() {
                    break;
                }
                let task = &tasks[idx];
                match https_get_with_retry(&task.url, task.range, MAX_SEGMENT_BYTES) {
                    Ok(part) => {
                        let new_total = accumulated.fetch_add(part.len(), Ordering::Relaxed) + part.len();
                        if new_total > MAX_MEDIA_BYTES {
                            if let Ok(mut err_slot) = first_error.lock() {
                                if err_slot.is_none() {
                                    *err_slot = Some("Store media exceeds size limit".to_string());
                                }
                            }
                            break;
                        }
                        if let Ok(mut guard) = slots.lock() {
                            guard[idx] = Some(part);
                        }
                    }
                    Err(error) => {
                        if let Ok(mut err_slot) = first_error.lock() {
                            if err_slot.is_none() {
                                *err_slot = Some(format!("fetch HLS media chunk {idx}: {error}"));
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
        .map_err(|_| "failed to collect downloaded HLS chunks".to_string())?;
    let total_len: usize = parts
        .iter()
        .map(|p| p.as_ref().map_or(0, Vec::len))
        .sum();
    if total_len < 128 {
        return Err("Store media is empty".to_string());
    }
    if total_len > MAX_MEDIA_BYTES {
        return Err("Store media exceeds size limit".to_string());
    }
    let mut bytes = Vec::with_capacity(total_len);
    for slot in parts {
        let Some(chunk) = slot else {
            return Err("network_error: incomplete HLS media download".to_string());
        };
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

fn write_output_atomic(path: &std::path::Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent).map_err(|e| format!("create output directory: {e}"))?;
        }
    }
    let nonce = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| std::path::Path::new("."))
        .join(format!(".store-{}-{nonce}.tmp", std::process::id()));
    if let Err(e) = std::fs::write(&tmp, bytes) {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("write Store audio output: {e}"));
    }
    if std::fs::rename(&tmp, path).is_err() {
        let _ = std::fs::remove_file(path);
        if let Err(e) = std::fs::rename(&tmp, path) {
            let _ = std::fs::remove_file(&tmp);
            return Err(format!("commit Store audio output: {e}"));
        }
    }
    Ok(())
}

/// Resolve one catalog track at the requested Store tier (`Hires`, `Lossless`,
/// or `Aac256`), optionally reusing a pre-derived playback identity and cached
/// Enhanced HLS master playlist. Runs FairPlay license fetch and parallel media
/// download concurrently to minimize time-to-first-audio.
pub fn resolve_store_track(
    client: &AppleAuthClient,
    track_id: &str,
    quality: StoreQuality,
    output_path: &str,
    identity_hint: Option<&StorePlaybackIdentity>,
    cached_master: Option<&CachedMasterData>,
) -> Result<StoreAlacResult, String> {
    let track_id = track_id.trim();
    if track_id.is_empty() || !track_id.bytes().all(|b| b.is_ascii_digit()) {
        return Err("track ID must be numeric".to_string());
    }
    let owned_identity;
    let identity = match identity_hint {
        Some(existing) => existing,
        None => {
            owned_identity = client.playback_identity()?;
            &owned_identity
        }
    };
    let master_data = match cached_master {
        Some(cached) => cached.clone(),
        None => {
            let dispatch = client.store_dispatch_with_identity(track_id, identity)?;
            let master_url = dispatch_master_url(&dispatch, track_id)?;
            let (title, artist, album) = dispatch_metadata(&dispatch);
            let master_text = fetch_text(&master_url, MAX_PLAYLIST_BYTES)?;
            CachedMasterData {
                master_url,
                master_text,
                title,
                artist,
                album,
            }
        }
    };
    let summary = inspect_master_variants(&master_data.master_text);
    let variant = select_store_variant(&master_data.master_text, quality)?;
    let variant_url = join_url(&master_data.master_url, &variant.uri);
    let media_text = fetch_text(&variant_url, MAX_PLAYLIST_BYTES)?;
    let media = parse_media_playlist(&media_text, &variant_url)?;
    let key_uri = select_content_key_uri(&media.fairplay_key_uris)?;
    let certificate = load_fairplay_certificate()?;

    // Run Store FPS license exchange in parallel with concurrent HLS media download.
    let (key_res, media_res) = std::thread::scope(|scope| {
        let media_handle = scope.spawn(|| download_hls_media(&media));
        let key = client.store_fps_key_with_identity(track_id, &key_uri, &certificate, identity);
        let encrypted = media_handle
            .join()
            .unwrap_or_else(|_| Err("network_error: media download worker panicked".to_string()));
        (key, encrypted)
    });
    let content_key = key_res?;
    let encrypted = media_res?;
    let decrypt_opts = DecryptInput {
        profile: QualityProfile::AlacEnhancedHls,
        prefetch: PrefetchPolicy::EnhancedSongOnly,
        repair_alac: matches!(quality, StoreQuality::Hires | StoreQuality::Lossless),
    };
    let result = decrypt_to_m4a(&encrypted, &content_key.key, decrypt_opts)
        .map_err(|error| format!("Store audio decrypt/remux failed: {error}"))?;
    let path = std::path::Path::new(output_path);
    write_output_atomic(path, &result.bytes)?;
    Ok(StoreAlacResult {
        output_path: path.display().to_string(),
        bytes: result.bytes.len(),
        title: master_data.title.clone(),
        artist: master_data.artist.clone(),
        album: master_data.album.clone(),
        quality: quality.canonical_id().to_string(),
        actual_quality: quality.actual_quality().to_string(),
        codec: quality.codec_name().to_string(),
        sample_rate: variant.sample_rate,
        bit_depth: variant.bit_depth,
        summary,
        master_data,
        key_uri,
        variant_url,
        decryption: "fairplay-local-rust".to_string(),
    })
}

/// Resolve one catalog track to a local plaintext ALAC M4A using the Store
/// session held by this client.
pub fn resolve_store_alac(
    client: &AppleAuthClient,
    track_id: &str,
    output_path: &str,
) -> Result<StoreAlacResult, String> {
    resolve_store_track(client, track_id, StoreQuality::Lossless, output_path, None, None)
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

    #[test]
    fn selects_hires_lossless_and_aac256_strictly_without_mislabeling() {
        let master_with_hires = "#EXTM3U\n\
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"audio-stereo-256\",NAME=\"AAC 256\",CHANNELS=\"2\",URI=\"aac256.m3u8\"\n\
#EXT-X-STREAM-INF:BANDWIDTH=130000,CODECS=\"mp4a.40.2\",AUDIO=\"audio-stereo-128\"\n\
aac128.m3u8\n\
#EXT-X-STREAM-INF:BANDWIDTH=271365,CODECS=\"mp4a.40.2\",AUDIO=\"audio-stereo-256\"\n\
aac256.m3u8\n\
#EXT-X-STREAM-INF:BANDWIDTH=800000,CODECS=\"ec-3\",AUDIO=\"audio-atmos-2448\"\n\
atmos.m3u8\n\
#EXT-X-STREAM-INF:BANDWIDTH=950000,CODECS=\"alac\",AUDIO=\"audio-alac-stereo-44100-16\"\n\
alac44_16.m3u8\n\
#EXT-X-STREAM-INF:BANDWIDTH=1650000,CODECS=\"alac\",AUDIO=\"audio-alac-stereo-48000-24\"\n\
alac48_24.m3u8\n\
#EXT-X-STREAM-INF:BANDWIDTH=3400000,CODECS=\"alac\",AUDIO=\"audio-alac-stereo-96000-24\"\n\
alac96_24.m3u8\n\
#EXT-X-STREAM-INF:BANDWIDTH=5800000,CODECS=\"alac\",AUDIO=\"audio-alac-stereo-192000-24\"\n\
alac192_24.m3u8\n";

        let summary = inspect_master_variants(master_with_hires);
        assert!(summary.has_hires);
        assert_eq!(summary.hires_sample_rate, 192_000);
        assert_eq!(summary.hires_bit_depth, 24);
        assert!(summary.has_lossless);
        assert_eq!(summary.lossless_sample_rate, 48_000);
        assert_eq!(summary.lossless_bit_depth, 24);
        assert!(summary.has_aac256);
        assert_eq!(summary.available_qualities(), vec!["hires", "lossless", "aac-256"]);

        // Hi-Res strictly selects >48 kHz ALAC.
        let hi = select_store_variant(master_with_hires, StoreQuality::Hires).unwrap();
        assert_eq!(hi.uri, "alac192_24.m3u8");
        assert_eq!(hi.sample_rate, 192_000);
        // Standard Lossless prefers <=48 kHz (avoiding 192 kHz 150MB bloat).
        let std_ll = select_store_variant(master_with_hires, StoreQuality::Lossless).unwrap();
        assert_eq!(std_ll.uri, "alac48_24.m3u8");
        assert_eq!(std_ll.sample_rate, 48_000);
        // High Quality strictly selects stereo AAC 256 (never Atmos/ALAC).
        let aac = select_store_variant(master_with_hires, StoreQuality::Aac256).unwrap();
        assert_eq!(aac.uri, "aac256.m3u8");
        assert_eq!(aac.codecs, "mp4a.40.2");

        // Track without >48 kHz ALAC must NEVER mislabel 44.1 kHz as Hi-Res.
        let master_no_hires = "#EXTM3U\n\
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"audio-stereo-256\",NAME=\"AAC 256\",CHANNELS=\"2\",URI=\"media_aac256.m3u8\"\n\
#EXT-X-STREAM-INF:BANDWIDTH=950000,CODECS=\"alac\",AUDIO=\"audio-alac-stereo-44100-16\"\n\
alac44_16.m3u8\n";
        let summary2 = inspect_master_variants(master_no_hires);
        assert!(!summary2.has_hires);
        assert!(summary2.has_lossless);
        assert!(summary2.has_aac256);
        assert_eq!(summary2.available_qualities(), vec!["lossless", "aac-256"]);
        let hi_err = select_store_variant(master_no_hires, StoreQuality::Hires).unwrap_err();
        assert!(hi_err.starts_with("quality_unsupported:"), "{hi_err}");
        // Even when AAC 256 is declared only in EXT-X-MEDIA URI, it is still picked cleanly.
        let aac2 = select_store_variant(master_no_hires, StoreQuality::Aac256).unwrap();
        assert_eq!(aac2.uri, "media_aac256.m3u8");
    }

    #[test]
    fn coalesces_contiguous_byterange_segments_and_keeps_disjoint_segments_separate() {
        let mut segs = Vec::new();
        let mut off = 1024u64;
        for _ in 0..20 {
            segs.push(HlsSegment {
                url: "https://example.cdn/track/all.mp4".to_string(),
                range: Some((off, 500_000)),
            });
            off += 500_000;
        }
        let contiguous = HlsMedia {
            init_url: "https://example.cdn/track/all.mp4".to_string(),
            init_range: Some((0, 1024)),
            segments: segs,
            fairplay_key_uris: vec![],
        };
        let planned = plan_contiguous_media_chunks(&contiguous).expect("should coalesce");
        assert!(planned.len() <= 6, "20 tiny segments coalesce into <=6 large parallel chunks: got {}", planned.len());
        let total: u64 = planned.iter().map(|s| s.range.unwrap().1).sum();
        assert_eq!(total, 1024 + 20 * 500_000);
        assert_eq!(planned.first().unwrap().range.unwrap().0, 0);

        // Non-contiguous or multi-URL layout returns None so parallel per-segment download runs.
        let disjoint = HlsMedia {
            init_url: "https://example.cdn/track/init.mp4".to_string(),
            init_range: Some((0, 1024)),
            segments: vec![HlsSegment {
                url: "https://example.cdn/track/seg1.m4s".to_string(),
                range: None,
            }],
            fairplay_key_uris: vec![],
        };
        assert!(plan_contiguous_media_chunks(&disjoint).is_none());
    }

    #[test]
    fn bundled_fairplay_certificate_is_available_without_network() {
        let cert = load_fairplay_certificate().expect("bundled cert");
        assert!(cert.len() > 256);
    }
}
