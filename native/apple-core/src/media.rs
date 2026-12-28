//! Public media-processing API: FairPlay fMP4 decryption and standalone M4A remux.
//!
//! The low-level decryptor and remuxer work on complete in-memory buffers. No
//! key or decrypted sample is written to a temporary file by this crate; the
//! host decides where and when to commit the final plaintext file.

use std::fmt;

use crate::decrypt::Mp4Decryptor;
use crate::remux;

/// Error category suitable for mapping to host-facing protocol errors.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ErrorKind {
    InvalidArgument,
    MalformedMedia,
    UnsupportedMedia,
    CryptoFailure,
    IoFailure,
}

/// Native core error.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MediaError {
    pub kind: ErrorKind,
    pub message: String,
}

impl MediaError {
    fn invalid(message: impl Into<String>) -> Self {
        Self {
            kind: ErrorKind::InvalidArgument,
            message: message.into(),
        }
    }

    fn from_core(message: &str) -> Self {
        let kind = if message.contains("Malformed") || message.contains("metadata") {
            ErrorKind::MalformedMedia
        } else if message.contains("key") || message.contains("Key") || message.contains("cipher") {
            ErrorKind::CryptoFailure
        } else {
            ErrorKind::UnsupportedMedia
        };
        Self {
            kind,
            message: message.to_string(),
        }
    }
}

impl fmt::Display for MediaError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.message)
    }
}

impl std::error::Error for MediaError {}

/// Decryption profile supported by the low-level CBCS/CENC engine.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QualityProfile {
    /// Apple Enhanced HLS songs: two cbcs sample descriptions, where description
    /// index 1 is protected by the fixed prefetch key and index 2 by the CKC key.
    AlacEnhancedHls,
    /// Asset HLS audio: one or more cbcs descriptions using the licensed key.
    AlacAssetHls,
    /// Music-video audio with zero KID placeholders and a separately licensed key.
    AlacMusicVideoHls,
}

/// Explicit prefetch-key policy passed to the decryptor.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PrefetchPolicy {
    /// Enable Apple's fixed prefetch key only for an Enhanced HLS song with
    /// exactly two cbcs descriptions. This is the default Store ALAC profile.
    EnhancedSongOnly,
    /// Never use the fixed prefetch key; require the supplied CKC key for all
    /// descriptions.
    Never,
}

/// Options for a single fMP4 decryption/remux operation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DecryptInput {
    pub profile: QualityProfile,
    pub prefetch: PrefetchPolicy,
    /// Perform syntax-only ALAC END/padding repair after remuxing.
    pub repair_alac: bool,
}

impl DecryptInput {
    pub fn alac_enhanced_hls() -> Self {
        Self {
            profile: QualityProfile::AlacEnhancedHls,
            prefetch: PrefetchPolicy::EnhancedSongOnly,
            repair_alac: true,
        }
    }
}

/// Decryption/remux result and byte accounting.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MediaOutput {
    pub bytes: Vec<u8>,
    pub input_bytes: usize,
    pub output_bytes: usize,
    /// Whether syntax-only ALAC END/padding repair was enabled for this output.
    pub alac_repair_enabled: bool,
}

/// Return native engine capabilities for diagnostics and status endpoints.
pub fn media_engine_info() -> &'static str {
    "coda-apple-core/0.2 aac-cbc2+fairplay+cbcs+remux"
}

/// Decrypt one complete fMP4 stream in place and return the decrypted fMP4.
///
/// The input must contain `moov` plus all `moof`/`mdat` fragments; the
/// decryptor preserves byte offsets in the initialization section by renaming
/// protected `sinf` boxes to `free`. Use [`decrypt_to_m4a`] for a standalone,
/// seekable M4A.
pub fn decrypt_fmp4(
    source: &[u8],
    key: &[u8],
    input: DecryptInput,
) -> Result<Vec<u8>, MediaError> {
    if key.len() != 16 {
        return Err(MediaError::invalid(
            "FairPlay content key must contain exactly 16 bytes",
        ));
    }
    if source.is_empty() {
        return Err(MediaError::invalid("encrypted media input is empty"));
    }
    let enhanced_song = input.profile == QualityProfile::AlacEnhancedHls
        && input.prefetch == PrefetchPolicy::EnhancedSongOnly;
    let asset_song_cbcs = input.profile == QualityProfile::AlacAssetHls;
    let music_video_cbcs = input.profile == QualityProfile::AlacMusicVideoHls;
    let mut decryptor = Mp4Decryptor::new(
        Some(key.to_vec()),
        None,
        enhanced_song,
        asset_song_cbcs,
        music_video_cbcs,
    )
    .map_err(MediaError::from_core)?
    .ok_or_else(|| MediaError::invalid("decryptor was not initialized"))?;
    let mut working = source.to_vec();
    decryptor
        .decrypt_part(&mut working)
        .map_err(MediaError::from_core)?;
    Ok(working)
}

/// Decrypt an fMP4 stream and remux the plaintext samples into a standalone
/// seekable M4A file.
pub fn decrypt_to_m4a(
    source: &[u8],
    key: &[u8],
    input: DecryptInput,
) -> Result<MediaOutput, MediaError> {
    let decrypted = decrypt_fmp4(source, key, input)?;
    let output = remux::remux(&decrypted, input.repair_alac).map_err(MediaError::from_core)?;
    Ok(MediaOutput {
        input_bytes: source.len(),
        output_bytes: output.len(),
        bytes: output,
        alac_repair_enabled: input.repair_alac,
    })
}
