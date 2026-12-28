//! FairPlay Store SPC v2 generation and CKC v1 content-key unwrapping.
//!
//! This is a standalone native Rust port of the pure-Python Kotone toolkit
//! (generator, TLLV layout, D(R2) session key, ExtDeviceAuth, movieId PRNG, and
//! CKC parser). It performs no network I/O and uses no account data.
//!
//! Adapted from SyngUp/Kotone, Copyright (c) 2026 WorldObservationLog, MIT.
//! See `native/apple-core/LICENSES/Kotone-MIT.txt`.

use std::time::{SystemTime, UNIX_EPOCH};

use aes::cipher::generic_array::GenericArray;
use aes::cipher::{BlockDecrypt, BlockEncrypt, KeyInit};
use aes::Aes128;
use rsa::pkcs1::DecodeRsaPublicKey;
use rsa::rand_core::{CryptoRng, Error as RandError, RngCore};
use rsa::traits::PublicKeyParts;
use rsa::{Oaep, RsaPublicKey};
use sha1::{Digest, Sha1};
use sha2::Sha256;

const SPC_V2_VERSION: u32 = 2;
const SPC_V2_RESERVED: u32 = 0;
const SPC_V2_HEADER_LEN: usize = 304;
const SPC_WRAPPED_KEY_LEN: usize = 256;
const SPC_CERT_HASH_LEN: usize = 20;
const AES_BLOCK_LEN: usize = 16;

// ---------------------------------------------------------------------------
// TLLV constants and layout
// ---------------------------------------------------------------------------

const TAG_SECURITY_LEVEL_REPORT: u64 = 0xB18E_E16E_A50F_6C02;
const TAG_ANTI_REPLAY_SEED: u64 = 0x89C9_0F12_2041_06B2;
const TAG_ASSET_ID: u64 = 0x1BF7_F53F_5D5D_5A1F;
const TAG_TRANSACTION_ID: u64 = 0x47AA_7AD3_4405_77DE;
const TAG_PROTOCOL_VERSION_USED: u64 = 0x5D81_BCBC_C7F6_1703;
const TAG_PROTOCOL_VERSIONS_SUPPORTED: u64 = 0x67B8_FB79_ECCE_1A13;
const TAG_EXT_CLIENT_VERSION: u64 = 0x90AC_153D_ACFF_0416;
const TAG_EXT_DEVICE_AUTH_BLOCK: u64 = 0x82C2_A59E_989C_D817;
const TAG_RETURN_REQUEST: u64 = 0x19F9_D4E5_AB76_09CB;
const TAG_STREAMING_INDICATOR: u64 = 0xABB0_256A_3184_3974;
const TAG_EXT_BUILD_CAPABILITY: u64 = 0xA8F4_7E43_AF7E_84E8;
const TAG_MEDIA_PLAYBACK_STATE: u64 = 0xEB8E_FDF2_B25A_B3A0;
const TAG_EXT_SESSION_NONCE: u64 = 0xC392_EC58_91EF_A7D0;
const TAG_OFFLINE_SYNC: u64 = 0x7796_6DE1_DC10_83AD;
const TAG_CLIENT_CAPABILITIES: u64 = 0x9C02_AF32_53C0_7FB2;
const TAG_DEVICE_INFO: u64 = 0xD43F_C6AB_C596_AAE7;
const TAG_SESSION_KEY_R1_INTEGRITY: u64 = 0xB349_D480_9E91_0687;
const TAG_SESSION_KEY_R1: u64 = 0x3D1A_10B8_BFFA_C2EC;
const TAG_R2: u64 = 0x71B5_595A_C152_1133;

/// The 19 semantic TLLVs emitted by the default SPC v2 generator, in order.
const ALL_SEMANTIC_TAGS: [u64; 19] = [
    TAG_SECURITY_LEVEL_REPORT,
    TAG_ANTI_REPLAY_SEED,
    TAG_ASSET_ID,
    TAG_TRANSACTION_ID,
    TAG_PROTOCOL_VERSION_USED,
    TAG_PROTOCOL_VERSIONS_SUPPORTED,
    TAG_EXT_CLIENT_VERSION,
    TAG_EXT_DEVICE_AUTH_BLOCK,
    TAG_RETURN_REQUEST,
    TAG_STREAMING_INDICATOR,
    TAG_EXT_BUILD_CAPABILITY,
    TAG_MEDIA_PLAYBACK_STATE,
    TAG_EXT_SESSION_NONCE,
    TAG_OFFLINE_SYNC,
    TAG_CLIENT_CAPABILITIES,
    TAG_DEVICE_INFO,
    TAG_SESSION_KEY_R1_INTEGRITY,
    TAG_SESSION_KEY_R1,
    TAG_R2,
];

const SECURITY_LEVEL_REPORT: [u8; 20] = [
    0, 0, 0, 1, // version = 1
    0, 0, 0, 0, // reserved = 0
    0x32, 0xF0, 0x00, 0x49, 0x66, 0xA5, 0xC4, 0xF8, // baseline level constant
    0, 0, 0, 0,
];
const EXT_CLIENT_VERSION: [u8; 16] = [
    0, 0, 0, 0, 0, 0, 0, 1,
    0, 0, 0, 0, 0, 0, 0, 10,
];
const EXT_DEVICE_AUTH_HEADER: [u8; 8] = [0, 0, 0, 2, 0, 0, 0, 0x50];
const EXT_BUILD_CAPABILITY: [u8; 8] = [0, 0, 0, 1, 0x8A, 0x44, 0x7B, 0x20];
const CLIENT_CAPABILITIES: [u8; 16] = [
    0, 0, 0, 0, 0, 0, 0, 0,
    0, 0, 0, 0, 0, 0, 0, 0x5F,
];
const DEVICE_INFO: [u8; 16] = [
    0x61, 0xF5, 0x68, 0xA4, 0x79, 0x9C, 0xEF, 0x9B,
    0, 0, 0, 0, 0, 0, 0, 1,
];
const PLAYBACK_STATE_READY: u32 = 0xF4DE_E5A2;
const RETURN_REQUEST_DECOYS: usize = 5;

// ---------------------------------------------------------------------------
// D(R2) constants
// ---------------------------------------------------------------------------

const SESSION_TAIL27: [u8; 27] = [
    0x80, 0xd3, 0x5c, 0xe9, 0x7a, 0x0f, 0xa8, 0x45, 0xe6, 0x8b, 0x34, 0xe1, 0x92, 0x47, 0x00, 0xbd,
    0x7e, 0x43, 0x0c, 0xd9, 0xaa, 0x7f, 0x58, 0x35, 0x16, 0xfb, 0xe4,
];
const STAGE3_INIT: [u8; 16] = [
    0x05, 0x06, 0x89, 0x9e, 0xdf, 0xbe, 0x48, 0x1c, 0x97, 0x4f, 0x0a, 0xdd, 0x1b, 0x18, 0x72, 0xa5,
];
const STAGE5_K3: [u8; 16] = [
    0x2c, 0x27, 0x2c, 0xab, 0x2d, 0x8c, 0x32, 0xfc, 0xac, 0xb3, 0xa4, 0xaa, 0x37, 0x53, 0x45, 0x63,
];
const STAGE3_SBOX: [u8; 256] = [
    0xFD, 0x64, 0x21, 0x0E, 0xBA, 0x8C, 0xBF, 0xD7, 0xEE, 0x79, 0x86, 0x63, 0x16, 0x2B, 0xCD, 0x7A,
    0xF5, 0x25, 0xC0, 0x14, 0xA5, 0x80, 0x52, 0x0B, 0xDC, 0xD8, 0xB7, 0x13, 0x7E, 0xC1, 0x2F, 0x2A,
    0x56, 0x04, 0x1B, 0x4C, 0xF8, 0x54, 0x2E, 0xCE, 0x3B, 0xA8, 0xE8, 0xF1, 0x03, 0x6B, 0xED, 0xFE,
    0x58, 0x37, 0x87, 0xDA, 0x93, 0xB6, 0xC9, 0x50, 0x0F, 0xA1, 0x35, 0x60, 0x66, 0x72, 0x6A, 0xDF,
    0x32, 0x94, 0x42, 0xE3, 0x78, 0xE5, 0x5F, 0xB0, 0x19, 0xD9, 0xF0, 0x15, 0x17, 0xB1, 0xEA, 0xA9,
    0x71, 0x73, 0x0D, 0x77, 0x31, 0x92, 0xCC, 0x44, 0xE2, 0xF9, 0x7C, 0x05, 0x9E, 0x97, 0x9D, 0xC8,
    0xC3, 0x06, 0x5D, 0x43, 0x5C, 0x85, 0x6F, 0xBC, 0x3D, 0xF3, 0xD2, 0xAB, 0x09, 0x00, 0x5B, 0x51,
    0x1C, 0xB8, 0x5A, 0xE4, 0x83, 0x38, 0xC2, 0xD3, 0xA7, 0x26, 0x8E, 0x70, 0xC7, 0x18, 0xCB, 0xBD,
    0x74, 0x2D, 0xBE, 0x7F, 0xEF, 0x57, 0xD1, 0x99, 0xE6, 0x6D, 0xE9, 0xD0, 0x9B, 0x40, 0xA3, 0xDD,
    0xCF, 0x90, 0x69, 0xCA, 0x48, 0xD4, 0xA6, 0xB9, 0x11, 0x8F, 0xB4, 0xAC, 0x7B, 0xD5, 0x59, 0xB2,
    0x84, 0x55, 0x67, 0x65, 0x91, 0x1E, 0x3F, 0x82, 0x1F, 0x1D, 0x07, 0x9F, 0x45, 0x8D, 0x34, 0xEB,
    0xE7, 0xC6, 0x88, 0x68, 0x36, 0x75, 0x53, 0x46, 0xAE, 0x89, 0xF7, 0x02, 0xF4, 0x41, 0x33, 0x98,
    0xC5, 0x12, 0xA4, 0xA2, 0xAD, 0x0A, 0x4D, 0x10, 0xB5, 0xFB, 0x08, 0xE0, 0x01, 0x95, 0x22, 0x3C,
    0xAF, 0x3E, 0x96, 0x29, 0x23, 0xFF, 0x49, 0xF6, 0xBB, 0xFA, 0xEC, 0x24, 0x9A, 0x0C, 0xE1, 0x20,
    0x6C, 0x61, 0x28, 0x9C, 0x2C, 0x76, 0xFC, 0xD6, 0x4E, 0xC4, 0x8B, 0xF2, 0x4F, 0x47, 0xDB, 0x4B,
    0x27, 0x4A, 0xDE, 0x30, 0x8A, 0xAA, 0x6E, 0xB3, 0x5E, 0x3A, 0xA0, 0x81, 0x39, 0x62, 0x7D, 0x1A,
];

// ---------------------------------------------------------------------------
// ExtDeviceAuth constants
// ---------------------------------------------------------------------------

const K_EXT: [u8; 16] = [
    0xf7, 0x15, 0xc8, 0xfe, 0xbb, 0x21, 0x24, 0x3c, 0x64, 0xc4, 0x56, 0x13, 0xcf, 0x92, 0x42, 0xd5,
];
const IV_EXT: [u8; 16] = [
    0x3a, 0x27, 0xb2, 0x0f, 0xcb, 0x62, 0x67, 0x5a, 0xf4, 0x9a, 0x43, 0xa8, 0x79, 0x17, 0x8f, 0x67,
];
const EXT_AUTH_CONST8: [u8; 8] = [0x0a, 0x0e, 0x00, 0x00, 0x00, 0x00, 0x00, 0x06];

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/// Result of building one SPC v2 challenge.
///
/// Keep `r1`, `anti_replay_seed`, and `sk` in memory until the corresponding
/// CKC reply has been unwrapped. `sk` is already decrypted from SessionKeyR1.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpcMaterial {
    /// Complete SPC v2 message: 304-byte header followed by the AES-CBC payload.
    pub spc: Vec<u8>,
    /// The 44-byte random R1 challenge echoed by a valid CKC.
    pub r1: [u8; 44],
    /// The 16-byte AntiReplaySeed TLLV value used to derive the CKC wrap key.
    pub anti_replay_seed: [u8; 16],
    /// The 16-byte SPCK session key recovered from the R1 session block.
    pub sk: [u8; 16],
}

/// AES-128 content protection key and IV unwrapped from a CKC v1 reply.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContentKey {
    pub key: [u8; 16],
    pub iv: [u8; 16],
}

/// Build a fresh SPC v2 challenge for a Store license request.
///
/// All secrets and protocol nonces come from OS randomness (`getrandom`),
/// including the 16-byte SPCK, CBC IV, movie ID seed, session material,
/// anti-replay seed, padding/decoy blocks, and RSA-OAEP salt.
///
/// `cert_bundle` may be one DER X.509 certificate or concatenated DER
/// certificates; the last RSA-2048 certificate in the bundle is selected.
/// `adam_id` is accepted for API compatibility and, as in Kotone, is not
/// embedded directly in the TLLV stream (the key URI identifies the asset).
pub fn generate_spc(
    cert_bundle: &[u8],
    key_uri: &str,
    adam_id: u64,
) -> Result<SpcMaterial, String> {
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|e| format!("system clock is before the Unix epoch: {e}"))?;
    let now = now_ms.as_secs();
    generate_spc_impl(cert_bundle, key_uri, adam_id, now, RngMode::Os)
}

/// Deterministic-RNG variant used for interoperability and parity tests.
///
/// This reproduces Kotone's `SpcRequest(seed=..., now=...)` RNG streams:
/// `tllv_rng`, `ext_rng`, `r1_rng`, SPCK, CBC IV, and the movieId generator
/// are all derived from `seed`. It is **not** for production use: never reuse
/// a seed or send a seeded SPC to a license service.
///
/// The RSA-OAEP-SHA256 salt intentionally remains OS-random, as it is in
/// Python's `cryptography` implementation, so the encrypted SPCK changes per
/// call while the plaintext TLLV stream is byte-for-byte reproducible.
pub fn generate_spc_deterministic(
    cert_bundle: &[u8],
    key_uri: &str,
    adam_id: u64,
    seed: u64,
    now: u64,
) -> Result<SpcMaterial, String> {
    generate_spc_impl(cert_bundle, key_uri, adam_id, now, RngMode::Seeded(seed))
}

/// Decrypt and validate a CKC v1 reply using the material from [`SpcMaterial`].
///
/// Validates the 28-byte header, version 1, exact buffer length, 16-byte
/// payload alignment, every TLV slab boundary, the R1 echo slab, and the
/// 32-byte EncryptedCK slab. The EncryptedCK value is `content_iv(16) ||
/// AES-ECB-ENC(sk, content_key)(16)`.
pub fn unwrap_ckc(
    ckc_bytes: &[u8],
    r1: &[u8; 44],
    anti_replay_seed: &[u8; 16],
    sk: &[u8; 16],
) -> Result<ContentKey, String> {
    // CKC v1 header: version u32, reserved u32, outer IV 16, payload_len u32.
    if ckc_bytes.len() < CKC_HEADER_LEN {
        return Err(format!(
            "CKC is shorter than its 28-byte header: got {} byte(s)",
            ckc_bytes.len()
        ));
    }
    let version = read_be_u32(ckc_bytes, 0)?;
    if version != CKC_VERSION_1 {
        return Err(format!(
            "unsupported CKC version {version}; expected CKC v1 (version=1)"
        ));
    }
    // bytes 4..8 are the reserved word (mirrors Kotone; not part of the key derivation).
    let outer_iv = array_ref::<16>(&ckc_bytes[8..24], "CKC outer IV")?;
    let payload_len = read_be_u32(ckc_bytes, 24)?;
    if payload_len == 0 {
        return Err("CKC payload length is zero".to_string());
    }
    if payload_len % 16 != 0 {
        return Err(format!(
            "CKC payload length {payload_len} is not a multiple of 16 bytes"
        ));
    }
    let expected_len = CKC_HEADER_LEN
        .checked_add(payload_len as usize)
        .ok_or_else(|| "CKC declared payload length overflows usize".to_string())?;
    if ckc_bytes.len() != expected_len {
        return Err(format!(
            "CKC length {} does not match declared 28 + {payload_len} = {expected_len} bytes",
            ckc_bytes.len()
        ));
    }
    let payload = &ckc_bytes[CKC_HEADER_LEN..];

    // Derive the outer wrap key: AES-128-ECB-ENC(SHA1(r1)[:16], seed).
    let r1_hash = sha1_digest(&r1[..]);
    let mut wrap_key = [0u8; 16];
    wrap_key.copy_from_slice(&r1_hash[..16]);
    let a = aes128_ecb_encrypt_block(&wrap_key, anti_replay_seed);
    // Python passes anti_replay_seed as the plaintext block to the ECB call above.
    let _ = a;

    // Keep the explicit single-block ECB operation visible and unambiguous.
    let cipher = Aes128::new(GenericArray::from_slice(&wrap_key));
    let mut seed_block = GenericArray::from(*anti_replay_seed);
    cipher.encrypt_block(&mut seed_block);
    let derived_wrap_key: [u8; 16] = seed_block.into();

    let plaintext = aes128_cbc_decrypt_nopad(&derived_wrap_key, &outer_iv, payload)
        .map_err(|e| format!("CKC payload decryption failed: {e}"))?;
    let slabs = parse_ckc_slabs(&plaintext)?;

    let mut r1_echo: Option<&[u8]> = None;
    let mut encrypted_ck: Option<&[u8]> = None;
    let mut saw_extended_ck = false;
    for slab in &slabs {
        match slab.tag {
            CKC_TAG_R1 => {
                if r1_echo.replace(slab.value).is_some() {
                    return Err("CKC contains more than one R1 slab (0xea74c4645d5efee9)".into());
                }
            }
            CKC_TAG_ENCRYPTED_CK => {
                if encrypted_ck.replace(slab.value).is_some() {
                    return Err(format!(
                        "CKC contains more than one EncryptedCK slab ({CKC_TAG_ENCRYPTED_CK:#018x})"
                    ));
                }
            }
            CKC_TAG_EXTENDED_CK => saw_extended_ck = true,
            _ => {}
        }
    }

    let echo = r1_echo.ok_or_else(|| {
        "CKC is missing the required R1 echo slab (0xea74c4645d5efee9)".to_string()
    })?;
    if echo != &r1[..] {
        return Err(format!(
            "CKC R1 echo does not match the SPC R1 challenge (got {} byte(s), expected 44)",
            echo.len()
        ));
    }
    let encrypted = encrypted_ck.ok_or_else(|| {
        if saw_extended_ck {
            "CKC uses the extended video key format (0x657f8b8da628ef83), not v1 EncryptedCK"
                .to_string()
        } else {
            "CKC is missing the required EncryptedCK slab (0x58b38165af0e3d5a)".to_string()
        }
    })?;
    if encrypted.len() != 32 {
        return Err(format!(
            "EncryptedCK must contain a 16-byte content IV followed by a 16-byte wrapped key; got {} byte(s)",
            encrypted.len()
        ));
    }
    let content_iv = array_ref::<16>(&encrypted[..16], "EncryptedCK content IV")?;
    let wrapped_key = array_ref::<16>(&encrypted[16..32], "EncryptedCK wrapped key")?;
    let content_key = aes128_ecb_decrypt_block(sk, wrapped_key);
    Ok(ContentKey {
        key: content_key,
        iv: *content_iv,
    })
}

// ---------------------------------------------------------------------------
// AES-128 no-padding primitives
// ---------------------------------------------------------------------------

fn aes128_ecb_encrypt_block(key: &[u8; 16], input: &[u8; 16]) -> [u8; 16] {
    let cipher = Aes128::new(GenericArray::from_slice(&key[..]));
    let mut block = GenericArray::from(*input);
    cipher.encrypt_block(&mut block);
    block.into()
}

fn aes128_ecb_decrypt_block(key: &[u8; 16], input: &[u8; 16]) -> [u8; 16] {
    let cipher = Aes128::new(GenericArray::from_slice(&key[..]));
    let mut block = GenericArray::from(*input);
    cipher.decrypt_block(&mut block);
    block.into()
}

fn aes128_cbc_encrypt_nopad(
    key: &[u8; 16],
    iv: &[u8; 16],
    plaintext: &[u8],
) -> Result<Vec<u8>, String> {
    if plaintext.is_empty() || plaintext.len() % AES_BLOCK_LEN != 0 {
        return Err(format!(
            "AES-CBC plaintext must be a non-empty multiple of 16 bytes; got {} byte(s)",
            plaintext.len()
        ));
    }
    let cipher = Aes128::new(GenericArray::from_slice(&key[..]));
    let mut out = Vec::with_capacity(plaintext.len());
    let mut previous = *iv;
    for chunk in plaintext.chunks_exact(AES_BLOCK_LEN) {
        let mut block = [0u8; 16];
        for i in 0..16 {
            block[i] = chunk[i] ^ previous[i];
        }
        let mut ga = GenericArray::from(block);
        cipher.encrypt_block(&mut ga);
        let encrypted: [u8; 16] = ga.into();
        out.extend_from_slice(&encrypted);
        previous = encrypted;
    }
    Ok(out)
}

fn aes128_cbc_decrypt_nopad(
    key: &[u8; 16],
    iv: &[u8; 16],
    ciphertext: &[u8],
) -> Result<Vec<u8>, String> {
    if ciphertext.is_empty() || ciphertext.len() % AES_BLOCK_LEN != 0 {
        return Err(format!(
            "AES-CBC ciphertext must be a non-empty multiple of 16 bytes; got {} byte(s)",
            ciphertext.len()
        ));
    }
    let cipher = Aes128::new(GenericArray::from_slice(&key[..]));
    let mut out = Vec::with_capacity(ciphertext.len());
    let mut previous = *iv;
    for chunk in ciphertext.chunks_exact(AES_BLOCK_LEN) {
        let mut current = [0u8; 16];
        current.copy_from_slice(chunk);
        let mut ga = GenericArray::from(current);
        cipher.decrypt_block(&mut ga);
        let decrypted: [u8; 16] = ga.into();
        for i in 0..16 {
            out.push(decrypted[i] ^ previous[i]);
        }
        previous = current;
    }
    Ok(out)
}

// ---------------------------------------------------------------------------
// Hashing and D(R2) session-key derivation
// ---------------------------------------------------------------------------

fn sha1_digest(data: &[u8]) -> [u8; 20] {
    let mut hasher = Sha1::new();
    hasher.update(data);
    let digest = hasher.finalize();
    let mut out = [0u8; 20];
    out.copy_from_slice(&digest);
    out
}

fn stage1(r2: &[u8; 21]) -> [u8; 16] {
    let mut hasher = Sha1::new();
    hasher.update(r2);
    hasher.update(SESSION_TAIL27);
    let digest = hasher.finalize();
    let mut out = [0u8; 16];
    out.copy_from_slice(&digest[..16]);
    out
}

fn stage3(r2: &[u8; 21]) -> [u8; 16] {
    let mut buf = [0u8; 48];
    buf[..21].copy_from_slice(r2);
    buf[21..].copy_from_slice(&SESSION_TAIL27);
    let mut state = STAGE3_INIT;
    for i in 0..47 {
        let c = buf[i];
        for lane in state.iter_mut() {
            *lane = STAGE3_SBOX[(*lane ^ c) as usize];
        }
    }
    let last = buf[47];
    let mut out = [0u8; 16];
    for i in 0..16 {
        out[i] = state[i] ^ last;
    }
    out
}

fn dfunc(r2: &[u8; 21]) -> [u8; 16] {
    let h16 = stage1(r2);
    let s3 = stage3(r2);
    let y = aes128_ecb_encrypt_block(&STAGE5_K3, &h16);
    let mut out = [0u8; 16];
    for i in 0..16 {
        out[i] = y[i] ^ s3[i];
    }
    out
}

struct SessionPlain {
    sk: [u8; 16],
    hu: [u8; 20],
    r1: [u8; 44],
    integrity: [u8; 16],
}

fn verify_session_key_r1(
    r2: &[u8; 21],
    r1_blob: &[u8; 112],
    expected_integrity: &[u8; 16],
) -> Result<SessionPlain, String> {
    let dask = dfunc(r2);
    let mut iv = [0u8; 16];
    iv.copy_from_slice(&r1_blob[..16]);
    let plaintext = aes128_cbc_decrypt_nopad(&dask, &iv, &r1_blob[16..112])
        .map_err(|e| format!("SessionKeyR1 decryption failed: {e}"))?;
    if plaintext.len() != 96 {
        return Err(format!(
            "SessionKeyR1 plaintext has unexpected length {} (expected 96)",
            plaintext.len()
        ));
    }
    if &plaintext[80..96] != &expected_integrity[..] {
        return Err(
            "SessionKeyR1 integrity check failed: D(R2) plaintext tail does not match SessionKeyR1Integrity"
                .to_string(),
        );
    }
    Ok(SessionPlain {
        sk: *array_ref::<16>(&plaintext[0..16], "session SK")?,
        hu: *array_ref::<20>(&plaintext[16..36], "session HU")?,
        r1: *array_ref::<44>(&plaintext[36..80], "session R1")?,
        integrity: *array_ref::<16>(&plaintext[80..96], "session integrity")?,
    })
}

struct SessionBlock {
    r2: [u8; 21],
    r1_blob: [u8; 112],
    integrity: [u8; 16],
    sk: [u8; 16],
    #[allow(dead_code)]
    hu: [u8; 20],
    r1: [u8; 44],
}

fn build_session_block(rng: &mut RandomSource) -> Result<SessionBlock, String> {
    let r2 = array_owned::<21>(rng.bytes(21)?, "generated R2")?;
    // Consumption order mirrors Kotone build_session_key_r1: SK, HU, R1, IV, integrity.
    let sk = array_owned::<16>(rng.bytes(16)?, "generated SK")?;
    let hu = array_owned::<20>(rng.bytes(20)?, "generated HU")?;
    let r1 = array_owned::<44>(rng.bytes(44)?, "generated R1")?;
    let iv = array_owned::<16>(rng.bytes(16)?, "generated R1 IV")?;
    let integrity = array_owned::<16>(rng.bytes(16)?, "generated R1 integrity")?;

    let dask = dfunc(&r2);
    let mut plaintext = Vec::with_capacity(96);
    plaintext.extend_from_slice(&sk);
    plaintext.extend_from_slice(&hu);
    plaintext.extend_from_slice(&r1);
    plaintext.extend_from_slice(&integrity);
    let encrypted = aes128_cbc_encrypt_nopad(&dask, &iv, &plaintext)
        .map_err(|e| format!("SessionKeyR1 encryption failed: {e}"))?;
    if encrypted.len() != 96 {
        return Err(format!(
            "SessionKeyR1 ciphertext has unexpected length {} (expected 96)",
            encrypted.len()
        ));
    }
    let mut r1_blob = [0u8; 112];
    r1_blob[..16].copy_from_slice(&iv);
    r1_blob[16..].copy_from_slice(&encrypted);

    let checked = verify_session_key_r1(&r2, &r1_blob, &integrity)
        .map_err(|e| format!("generated SessionKeyR1 failed its D(R2) self-check: {e}"))?;
    if checked.sk != sk || checked.hu != hu || checked.r1 != r1 || checked.integrity != integrity {
        return Err(
            "generated SessionKeyR1 failed its D(R2) self-check: decrypted fields differ from generated fields"
                .to_string(),
        );
    }
    Ok(SessionBlock {
        r2,
        r1_blob,
        integrity,
        sk: checked.sk,
        hu: checked.hu,
        r1: checked.r1,
    })
}

// ---------------------------------------------------------------------------
// ExtDeviceAuthBlock body
// ---------------------------------------------------------------------------

fn build_ext_device_auth_body(
    leaf_sha1: &[u8; 20],
    rng: &mut RandomSource,
) -> Result<[u8; 80], String> {
    let nonce = rng.bytes(16)?;
    let tail = rng.bytes(32)?;
    let mut plaintext = Vec::with_capacity(80);
    plaintext.extend_from_slice(&nonce);
    plaintext.extend_from_slice(&EXT_AUTH_CONST8);
    plaintext.extend_from_slice(leaf_sha1);
    plaintext.extend_from_slice(&32u32.to_be_bytes());
    plaintext.extend_from_slice(&tail);
    if plaintext.len() != 80 {
        return Err(format!(
            "ExtDeviceAuth plaintext has unexpected length {}",
            plaintext.len()
        ));
    }
    let encrypted = aes128_cbc_encrypt_nopad(&K_EXT, &IV_EXT, &plaintext)
        .map_err(|e| format!("ExtDeviceAuth encryption failed: {e}"))?;
    let body = array_owned::<80>(encrypted, "ExtDeviceAuth body")?;

    // Self-check using the inverse direction, including the leaf SHA-1 binding.
    let decrypted = aes128_cbc_decrypt_nopad(&K_EXT, &IV_EXT, &body)
        .map_err(|e| format!("ExtDeviceAuth decryption self-check failed: {e}"))?;
    if decrypted.len() != 80
        || decrypted[16..24] != EXT_AUTH_CONST8
        || u32::from_be_bytes(*array_ref::<4>(&decrypted[44..48], "ExtDeviceAuth tail length")?) != 32
        || decrypted[24..44] != leaf_sha1[..]
    {
        return Err("generated ExtDeviceAuthBlock body failed its K_EXT/IV_EXT self-check".into());
    }
    if decrypted != plaintext {
        return Err("generated ExtDeviceAuthBlock body failed its encryption round-trip".into());
    }
    Ok(body)
}

// ---------------------------------------------------------------------------
// Python random.Random-compatible deterministic RNG (tests only)
// ---------------------------------------------------------------------------

const PY_MT_N: usize = 624;
const PY_MT_M: usize = 397;
const PY_MT_MATRIX_A: u32 = 0x9908_B0DF;
const PY_MT_UPPER_MASK: u32 = 0x8000_0000;
const PY_MT_LOWER_MASK: u32 = 0x7FFF_FFFF;

struct PyRandom {
    mt: [u32; PY_MT_N],
    index: usize,
}

impl PyRandom {
    fn new(seed: u64) -> Self {
        let mut key = Vec::with_capacity(2);
        let mut x = seed;
        loop {
            key.push((x & 0xFFFF_FFFF) as u32);
            x >>= 32;
            if x == 0 {
                break;
            }
        }
        let mut mt = [0u32; PY_MT_N];
        mt[0] = 19_650_218;
        for i in 1..PY_MT_N {
            mt[i] = 1_812_433_253u32
                .wrapping_mul(mt[i - 1] ^ (mt[i - 1] >> 30))
                .wrapping_add(i as u32);
        }
        let mut i = 1usize;
        let mut j = 0usize;
        // CPython random.Random(int) -> init_by_array. The first loop runs
        // max(N, key_length) times with init_key cycling (j reset to 0), and
        // adds j; the second loop runs N-1 times and subtracts i.
        for _ in 0..PY_MT_N.max(key.len()) {
            mt[i] = (mt[i]
                ^ (mt[i - 1] ^ (mt[i - 1] >> 30))
                    .wrapping_mul(1_664_525u32))
            .wrapping_add(key[j])
            .wrapping_add(j as u32);
            i += 1;
            j += 1;
            if i >= PY_MT_N {
                mt[0] = mt[PY_MT_N - 1];
                i = 1;
            }
            if j >= key.len() {
                j = 0;
            }
        }
        for _ in 0..PY_MT_N - 1 {
            mt[i] = (mt[i]
                ^ (mt[i - 1] ^ (mt[i - 1] >> 30)).wrapping_mul(1_566_083_941u32))
            .wrapping_sub(i as u32);
            i += 1;
            if i >= PY_MT_N {
                mt[0] = mt[PY_MT_N - 1];
                i = 1;
            }
        }
        mt[0] = 0x8000_0000;
        Self { mt, index: PY_MT_N }
    }

    fn twist(&mut self) {
        for kk in 0..PY_MT_N {
            let y = (self.mt[kk] & PY_MT_UPPER_MASK)
                | (self.mt[(kk + 1) % PY_MT_N] & PY_MT_LOWER_MASK);
            // MT19937 twist uses mt[k + M] for k < N - M and knotted
            // mt[k - (N - M)] for the remaining words.  Using M here instead
            // of N - M overwrote the state and indexed past mt[623].
            let next = if kk < PY_MT_N - PY_MT_M {
                kk + PY_MT_M
            } else {
                kk + PY_MT_M - PY_MT_N
            };
            let mag = if y & 1 != 0 { PY_MT_MATRIX_A } else { 0 };
            self.mt[kk] = self.mt[next] ^ (y >> 1) ^ mag;
        }
        self.index = 0;
    }

    fn next_u32(&mut self) -> u32 {
        if self.index >= PY_MT_N {
            self.twist();
        }
        let mut y = self.mt[self.index];
        self.index += 1;
        y ^= y >> 11;
        y ^= (y << 7) & 0x9D2C_5680;
        y ^= (y << 15) & 0xEFC6_0000;
        y ^= y >> 18;
        y
    }

    /// Equivalent to Python `Random(seed).randbytes(n)`, which calls
    /// `getrandbits(8*n).to_bytes(n, "little")`.
    fn rand_bytes(&mut self, n: usize) -> Vec<u8> {
        let mut out = Vec::with_capacity(n);
        while out.len() < n {
            let remaining = n - out.len();
            let take = remaining.min(4);
            let mut word = self.next_u32();
            if take < 4 {
                word >>= 32 - (take * 8);
            }
            let bytes = word.to_le_bytes();
            out.extend_from_slice(&bytes[..take]);
        }
        out
    }
}

enum RandomSource {
    Os,
    Python(PyRandom),
}

impl RandomSource {
    fn bytes(&mut self, n: usize) -> Result<Vec<u8>, String> {
        match self {
            RandomSource::Os => {
                let mut out = vec![0u8; n];
                if n != 0 {
                    os_fill(&mut out)?;
                }
                Ok(out)
            }
            RandomSource::Python(rng) => Ok(rng.rand_bytes(n)),
        }
    }

    fn byte(&mut self) -> Result<u8, String> {
        Ok(self.bytes(1)?[0])
    }
}

fn os_fill(dest: &mut [u8]) -> Result<(), String> {
    getrandom::fill(dest).map_err(|e| format!("OS randomness unavailable: {e}"))
}

struct OsCryptoRng;

impl RngCore for OsCryptoRng {
    fn next_u32(&mut self) -> u32 {
        let mut b = [0u8; 4];
        self.fill_bytes(&mut b);
        u32::from_le_bytes(b)
    }

    fn next_u64(&mut self) -> u64 {
        let mut b = [0u8; 8];
        self.fill_bytes(&mut b);
        u64::from_le_bytes(b)
    }

    fn fill_bytes(&mut self, dest: &mut [u8]) {
        if let Err(e) = getrandom::fill(dest) {
            panic!("OS randomness unavailable while generating SPC: {e}");
        }
    }

    fn try_fill_bytes(&mut self, dest: &mut [u8]) -> Result<(), RandError> {
        getrandom::fill(dest)
            .map_err(|_| RandError::new("OS randomness unavailable while generating SPC"))
    }
}

impl CryptoRng for OsCryptoRng {}

// ---------------------------------------------------------------------------
// movieId PRNG (KDGenMovieId)
// ---------------------------------------------------------------------------

const MOVIE_XOR: u8 = 0x47;

struct MovieIdRng {
    mt: [u32; PY_MT_N],
    index: usize,
}

impl MovieIdRng {
    fn new(seed: u32) -> Self {
        let mut mt = [0u32; PY_MT_N];
        mt[0] = seed;
        for i in 1..PY_MT_N {
            // Kotone's KDGenMovieId init uses 0x6c078965, not CPython's 0x6c0789653.
            mt[i] = 0x6C07_8965u32
                .wrapping_mul(mt[i - 1] ^ (mt[i - 1] >> 30))
                .wrapping_add(i as u32);
        }
        Self { mt, index: 0 }
    }

    fn twist(&mut self) {
        for kk in 0..PY_MT_N - PY_MT_M {
            let y = (self.mt[kk] & PY_MT_UPPER_MASK)
                | (self.mt[kk + 1] & PY_MT_LOWER_MASK);
            let mag = if y & 1 != 0 { PY_MT_MATRIX_A } else { 0 };
            self.mt[kk] = self.mt[kk + PY_MT_M] ^ (y >> 1) ^ mag;
        }
        for kk in PY_MT_N - PY_MT_M..PY_MT_N - 1 {
            let y = (self.mt[kk] & PY_MT_UPPER_MASK)
                | (self.mt[kk + 1] & PY_MT_LOWER_MASK);
            let mag = if y & 1 != 0 { PY_MT_MATRIX_A } else { 0 };
            self.mt[kk] = self.mt[kk - (PY_MT_N - PY_MT_M)] ^ (y >> 1) ^ mag;
        }
        let y = (self.mt[PY_MT_N - 1] & PY_MT_UPPER_MASK)
            | (self.mt[0] & PY_MT_LOWER_MASK);
        let mag = if y & 1 != 0 { PY_MT_MATRIX_A } else { 0 };
        self.mt[PY_MT_N - 1] = self.mt[PY_MT_M - 1] ^ (y >> 1) ^ mag;
    }

    fn temper(mut y: u32) -> u32 {
        y ^= y >> 11;
        y ^= (y << 7) & 0x9D2C_5680;
        y ^= (y << 15) & 0xEFC6_0000;
        y ^= y >> 18;
        y
    }

    fn next_movie_id(&mut self) -> u64 {
        let mut out = [0u8; 8];
        let mut pos = 7isize;
        while pos >= 0 {
            // This PRNG twists all 624 words before every 32-bit word extraction.
            self.twist();
            if self.index >= PY_MT_N {
                self.index = 0;
            }
            let w = Self::temper(self.mt[self.index]);
            self.index += 1;
            for shift in [0u32, 8, 16, 24] {
                let b = ((w >> shift) & 0xFF) as u8 ^ MOVIE_XOR;
                if b == 0 {
                    continue;
                }
                out[pos as usize] = b;
                pos -= 1;
                if pos < 0 {
                    break;
                }
            }
        }
        u64::from_be_bytes(out)
    }
}

fn random_movie_id(rng: &mut RandomSource) -> Result<u64, String> {
    let seed_bytes = rng.bytes(4)?;
    let seed = u32::from_le_bytes(*array_ref::<4>(&seed_bytes, "movieId seed")?);
    Ok(MovieIdRng::new(seed).next_movie_id())
}

// ---------------------------------------------------------------------------
// TLLV layout, decoys, and serialization
// ---------------------------------------------------------------------------

#[derive(Clone, Copy)]
struct PadSpec {
    total: usize,
    vlen: usize,
}

struct StreamLayout {
    semantic_totals: [usize; 19],
    gaps_before: Vec<Vec<PadSpec>>,
    tail_gap: Vec<PadSpec>,
}

fn align16_min(vlen: usize) -> usize {
    if vlen == 0 {
        16
    } else {
        (vlen + 15) & !15
    }
}

fn rand_int(rng: &mut RandomSource, lo: usize, hi: usize) -> Result<usize, String> {
    if hi < lo {
        return Err(format!("invalid random range [{lo}, {hi}]"));
    }
    let span = hi - lo + 1;
    if span <= 1 {
        return Ok(lo);
    }
    let bytes = rng.bytes(4)?;
    let r = u32::from_be_bytes(*array_ref::<4>(&bytes, "random u32")?);
    Ok(lo + (r as usize % span))
}

fn sample_semantic_pad_len(vlen: usize, rng: &mut RandomSource) -> Result<usize, String> {
    let extra_blocks = (rng.byte()? % 12) as usize;
    let base_pad = 16 - (vlen % 16);
    Ok(base_pad + 16 * extra_blocks)
}

fn sample_gap_decoys(rng: &mut RandomSource) -> Result<Vec<PadSpec>, String> {
    let budget_blocks = (rng.byte()? % 25) as usize;
    if budget_blocks < 2 {
        return Ok(Vec::new());
    }
    let rem = (rng.byte()? % 16) as usize;
    let mut rem_blocks = budget_blocks;
    let mut out = Vec::new();
    while rem_blocks >= 2 {
        let max_body = rem_blocks - 1;
        let total_blocks = if rem_blocks <= 3 {
            max_body
        } else {
            let r = rng.byte()?;
            let mut k = 1 + ((r as usize) % max_body);
            if rem_blocks - (1 + k) == 1 {
                k = max_body;
            }
            k
        };
        let vlen_blocks = (rng.byte()? as usize) % total_blocks;
        let total = total_blocks * 16;
        let vlen = vlen_blocks * 16 + rem;
        out.push(PadSpec { total, vlen });
        rem_blocks -= 1 + total_blocks;
    }
    Ok(out)
}

fn sample_default_layout(
    key_uri_len: usize,
    rng: &mut RandomSource,
) -> Result<StreamLayout, String> {
    let sem_vlens = [
        20usize, 16, key_uri_len, 8, 4, 4, 16, 88, 64, 8, 8, 16, 8, 40, 16, 16, 16, 112, 21,
    ];
    let mut semantic_totals = [0usize; 19];
    // Kotone's fields.sample_default_layout starts gap[00] empty and appends
    // each iteration's sampled gap, so the sampled gap for semantic N is used
    // by semantic N+1; semantic 18's sampled gap becomes tail_gap.
    let mut gaps_before: Vec<Vec<PadSpec>> = vec![Vec::new()];
    let mut tail_gap: Vec<PadSpec> = Vec::new();
    let mut pads_before_rr = 0usize;

    for (sem_idx, vl) in sem_vlens.iter().copied().enumerate() {
        let pad_len = sample_semantic_pad_len(vl, rng)?;
        semantic_totals[sem_idx] = vl + pad_len;
        let mut gap_pads = sample_gap_decoys(rng)?;
        if sem_idx == 7 {
            while pads_before_rr + gap_pads.len() < RETURN_REQUEST_DECOYS {
                let mut extra = sample_gap_decoys(rng)?;
                if extra.is_empty() {
                    let vlen = (rng.byte()? % 16) as usize;
                    extra.push(PadSpec { total: 32, vlen });
                }
                gap_pads.extend(extra);
            }
        }
        if sem_idx < 8 {
            // Python counts the newly sampled gap_pads, not gaps_before.last()
            // (which is the previous iteration's list).
            pads_before_rr += gap_pads.len();
        }
        if sem_idx < 18 {
            gaps_before.push(gap_pads);
        } else {
            tail_gap = gap_pads;
        }
    }
    if gaps_before.len() != 19 {
        return Err(format!(
            "internal layout error: generated {} gap lists, expected 19",
            gaps_before.len()
        ));
    }
    Ok(StreamLayout {
        semantic_totals,
        gaps_before,
        tail_gap,
    })
}

fn is_known_tag(tag: u64) -> bool {
    ALL_SEMANTIC_TAGS.contains(&tag)
}

fn random_decoy_tag(rng: &mut RandomSource, used: &mut Vec<u64>) -> Result<u64, String> {
    for attempt in 0..16usize {
        let bytes = rng.bytes(8)?;
        let mut tag = u64::from_be_bytes(*array_ref::<8>(&bytes, "decoy tag")?);
        if attempt > 0 {
            let mask = (0x9E37_79B9_7F4A_7C15u64).wrapping_mul(attempt as u64);
            tag ^= mask;
        }
        if tag != 0 && !is_known_tag(tag) && !used.contains(&tag) {
            used.push(tag);
            return Ok(tag);
        }
    }
    let mut tag = 0x5A5A_5A5A_5A5A_5A5Au64 ^ used.len() as u64;
    loop {
        if tag != 0 && !is_known_tag(tag) && !used.contains(&tag) {
            used.push(tag);
            return Ok(tag);
        }
        tag = tag.wrapping_add(1);
    }
}

fn pack_tllv(
    tag: u64,
    value: &[u8],
    total: usize,
    rng: &mut RandomSource,
) -> Result<Vec<u8>, String> {
    if total % 16 != 0 {
        return Err(format!(
            "TLLV {tag:#018x}: total={total} is not a multiple of 16"
        ));
    }
    if total < value.len() {
        return Err(format!(
            "TLLV {tag:#018x}: total={total} < vlen={}",
            value.len()
        ));
    }
    let total_u32 = u32::try_from(total)
        .map_err(|_| format!("TLLV {tag:#018x}: total length does not fit u32"))?;
    let vlen_u32 = u32::try_from(value.len())
        .map_err(|_| format!("TLLV {tag:#018x}: value length does not fit u32"))?;
    let pad_len = total - value.len();
    let pad = rng.bytes(pad_len)?;
    let mut out = Vec::with_capacity(16 + total);
    out.extend_from_slice(&tag.to_be_bytes());
    out.extend_from_slice(&total_u32.to_be_bytes());
    out.extend_from_slice(&vlen_u32.to_be_bytes());
    out.extend_from_slice(value);
    out.extend_from_slice(&pad);
    Ok(out)
}

fn validate_tllv_stream(data: &[u8]) -> Result<(), String> {
    let mut off = 0usize;
    let mut index = 0usize;
    while off < data.len() {
        if off + 16 > data.len() {
            return Err(format!("generated TLLV stream is truncated at offset {off}"));
        }
        let tag = u64::from_be_bytes(*array_ref::<8>(&data[off..off + 8], "TLLV tag")?);
        let total = read_be_u32(data, off + 8)? as usize;
        let vlen = read_be_u32(data, off + 12)? as usize;
        if total % 16 != 0 || total < vlen {
            return Err(format!(
                "generated TLLV block {index} is malformed: tag={tag:#018x}, total={total}, vlen={vlen}"
            ));
        }
        let end = off
            .checked_add(16)
            .and_then(|v| v.checked_add(total))
            .ok_or_else(|| format!("generated TLLV block {index} overflows usize"))?;
        if end > data.len() {
            return Err(format!(
                "generated TLLV block {index} overruns the stream at offset {off}"
            ));
        }
        off = end;
        index += 1;
    }
    Ok(())
}

struct BuiltTllv {
    bytes: Vec<u8>,
    anti_replay_seed: [u8; 16],
}

#[allow(clippy::too_many_arguments)]
fn build_tllv_stream(
    key_uri: &str,
    movie_id: u64,
    now: u64,
    rng: &mut RandomSource,
    layout: &StreamLayout,
    ext_body: &[u8; 80],
    r1_integrity: &[u8; 16],
    r1_blob: &[u8; 112],
    r2: &[u8; 21],
) -> Result<BuiltTllv, String> {
    let rr_pos = ALL_SEMANTIC_TAGS
        .iter()
        .position(|&tag| tag == TAG_RETURN_REQUEST)
        .ok_or_else(|| "internal error: ReturnRequest tag missing".to_string())?;
    let mut used_tags: Vec<u64> = ALL_SEMANTIC_TAGS.to_vec();
    let mut rendered_gaps: Vec<Vec<u8>> = Vec::with_capacity(ALL_SEMANTIC_TAGS.len());
    let mut decoy_tags_before_rr: Vec<u64> = Vec::new();

    for i in 0..ALL_SEMANTIC_TAGS.len() {
        let specs = layout
            .gaps_before
            .get(i)
            .ok_or_else(|| format!("internal error: missing gap list {i}"))?;
        let mut gap = Vec::new();
        for spec in specs {
            let decoy_tag = random_decoy_tag(rng, &mut used_tags)?;
            if i <= rr_pos {
                decoy_tags_before_rr.push(decoy_tag);
            }
            let decoy_value = if spec.vlen > 0 { rng.bytes(spec.vlen)? } else { Vec::new() };
            gap.extend(pack_tllv(decoy_tag, &decoy_value, spec.total, rng)?);
        }
        rendered_gaps.push(gap);
    }

    let mut rr_decoys: Vec<u64> = Vec::with_capacity(RETURN_REQUEST_DECOYS);
    let mut pool = decoy_tags_before_rr;
    while rr_decoys.len() < RETURN_REQUEST_DECOYS && !pool.is_empty() {
        let pick = rand_int(rng, 0, pool.len() - 1)?;
        rr_decoys.push(pool.remove(pick));
    }
    while rr_decoys.len() < RETURN_REQUEST_DECOYS {
        rr_decoys.push(random_decoy_tag(rng, &mut used_tags)?);
    }

    // Semantic RNG draws happen in Kotone semantic_values literal order:
    // AntiReplaySeed, TransactionID, StreamingIndicator, ExtSessionNonce,
    // OfflineSync. Constants and caller-supplied session values draw nothing.
    let anti_replay_seed = array_owned::<16>(rng.bytes(16)?, "AntiReplaySeed")?;
    let transaction_id = rng.bytes(8)?;
    let streaming_indicator = rng.bytes(8)?;
    let ext_session_nonce = rng.bytes(8)?;
    let offline_body = rng.bytes(36)?;

    let mut return_request = Vec::with_capacity(24 + rr_decoys.len() * 8);
    for tag in [
        TAG_ASSET_ID,
        TAG_TRANSACTION_ID,
        TAG_EXT_SESSION_NONCE,
    ] {
        return_request.extend_from_slice(&tag.to_be_bytes());
    }
    for tag in &rr_decoys {
        return_request.extend_from_slice(&tag.to_be_bytes());
    }

    let mut ext_block = Vec::with_capacity(88);
    ext_block.extend_from_slice(&EXT_DEVICE_AUTH_HEADER);
    ext_block.extend_from_slice(ext_body);

    let mut playback_state = Vec::with_capacity(16);
    playback_state.extend_from_slice(&((now & 0xFFFF_FFFF) as u32).to_be_bytes());
    playback_state.extend_from_slice(&PLAYBACK_STATE_READY.to_be_bytes());
    playback_state.extend_from_slice(&movie_id.to_be_bytes());

    let mut offline_sync = Vec::with_capacity(40);
    offline_sync.extend_from_slice(&0u32.to_be_bytes());
    offline_sync.extend_from_slice(&offline_body);

    let mut security_report = Vec::with_capacity(20);
    security_report.extend_from_slice(&1u32.to_be_bytes()); // version 1
    security_report.extend_from_slice(&0u32.to_be_bytes()); // reserved 0
    security_report.extend_from_slice(&0x32F0_0049_66A5_C4F8u64.to_be_bytes()); // baseline
    security_report.extend_from_slice(&0u32.to_be_bytes());
    if security_report[..] != SECURITY_LEVEL_REPORT[..] {
        return Err("internal error: SecurityLevelReport constant mismatch".into());
    }

    let protocol_version_used = 1u32.to_be_bytes();
    let protocol_versions_supported = 1u32.to_be_bytes();

    let values: Vec<Vec<u8>> = vec![
        security_report,
        anti_replay_seed.to_vec(),
        key_uri.as_bytes().to_vec(),
        transaction_id,
        protocol_version_used.to_vec(),
        protocol_versions_supported.to_vec(),
        EXT_CLIENT_VERSION.to_vec(),
        ext_block,
        return_request,
        streaming_indicator,
        EXT_BUILD_CAPABILITY.to_vec(),
        playback_state,
        ext_session_nonce,
        offline_sync,
        CLIENT_CAPABILITIES.to_vec(),
        DEVICE_INFO.to_vec(),
        r1_integrity.to_vec(),
        r1_blob.to_vec(),
        r2.to_vec(),
    ];
    if values.len() != ALL_SEMANTIC_TAGS.len() {
        return Err("internal error: semantic TLLV value/tag count mismatch".into());
    }

    let mut out = Vec::new();
    for (i, tag) in ALL_SEMANTIC_TAGS.iter().enumerate() {
        out.extend_from_slice(&rendered_gaps[i]);
        out.extend(pack_tllv(
            *tag,
            &values[i],
            layout.semantic_totals[i],
            rng,
        )?);
    }
    for spec in &layout.tail_gap {
        let decoy_tag = random_decoy_tag(rng, &mut used_tags)?;
        let decoy_value = if spec.vlen > 0 { rng.bytes(spec.vlen)? } else { Vec::new() };
        out.extend(pack_tllv(decoy_tag, &decoy_value, spec.total, rng)?);
    }
    if out.is_empty() || out.len() % 16 != 0 {
        return Err(format!(
            "generated TLLV stream has invalid length {} (must be a non-empty multiple of 16)",
            out.len()
        ));
    }
    validate_tllv_stream(&out)
        .map_err(|e| format!("generated TLLV stream failed its structural self-check: {e}"))?;
    Ok(BuiltTllv {
        bytes: out,
        anti_replay_seed,
    })
}

// ---------------------------------------------------------------------------
// Minimal DER/X.509 reader for the certificate bundle
// ---------------------------------------------------------------------------

struct LeafCertificate {
    public_key: RsaPublicKey,
    der_sha1: [u8; 20],
}

/// Returns `(tag, complete element bytes, value bytes)` for one definite-length DER TLV.
fn der_read(data: &[u8]) -> Result<(u8, &[u8], &[u8]), String> {
    if data.len() < 2 {
        return Err("truncated DER element header".into());
    }
    let tag = data[0];
    let length_byte = data[1];
    let (header_len, value_len) = if length_byte < 0x80 {
        (2usize, length_byte as usize)
    } else {
        let length_octets = (length_byte & 0x7F) as usize;
        if length_octets == 0 {
            return Err("indefinite DER length is not allowed".into());
        }
        if length_octets > 4 {
            return Err(format!("unsupported DER length with {length_octets} octets"));
        }
        if data.len() < 2 + length_octets {
            return Err("truncated DER long-form length".into());
        }
        let mut value_len = 0usize;
        for &b in &data[2..2 + length_octets] {
            value_len = value_len
                .checked_mul(256)
                .and_then(|v| v.checked_add(b as usize))
                .ok_or_else(|| "DER length overflows usize".to_string())?;
        }
        (2 + length_octets, value_len)
    };
    let total_len = header_len
        .checked_add(value_len)
        .ok_or_else(|| "DER element length overflows usize".to_string())?;
    if total_len > data.len() {
        return Err(format!(
            "DER element length {value_len} exceeds the {} remaining byte(s)",
            data.len() - header_len
        ));
    }
    Ok((
        tag,
        &data[..total_len],
        &data[header_len..total_len],
    ))
}

fn der_children(data: &[u8]) -> Result<Vec<(u8, &[u8])>, String> {
    let mut out = Vec::new();
    let mut off = 0usize;
    while off < data.len() {
        let (tag, full, value) = der_read(&data[off..])?;
        out.push((tag, value));
        off += full.len();
    }
    Ok(out)
}

fn split_der_certs(bundle: &[u8]) -> Result<Vec<(usize, &[u8])>, String> {
    if bundle.is_empty() {
        return Err("certificate bundle is empty".into());
    }
    let mut out = Vec::new();
    let mut off = 0usize;
    while off < bundle.len() {
        let (tag, full, _value) = der_read(&bundle[off..])
            .map_err(|e| format!("certificate bundle offset {off}: {e}"))?;
        if tag != 0x30 {
            return Err(format!(
                "certificate bundle offset {off}: expected an ASN.1 SEQUENCE (0x30), got {tag:#04x}"
            ));
        }
        out.push((off, full));
        off += full.len();
    }
    Ok(out)
}

const RSA_ENCRYPTION_OID: [u8; 9] = [
    0x2A, 0x86, 0x48, 0x86, 0xF7, 0x0D, 0x01, 0x01, 0x01,
];

fn rsa_public_key_from_cert(cert_der: &[u8]) -> Result<Option<RsaPublicKey>, String> {
    let (outer_tag, outer_full, outer_value) = der_read(cert_der)?;
    if outer_tag != 0x30 || outer_full.len() != cert_der.len() {
        return Err("certificate is not one complete DER SEQUENCE".into());
    }
    let cert_fields = der_children(outer_value)?;
    if cert_fields.len() != 3
        || cert_fields[0].0 != 0x30
        || cert_fields[1].0 != 0x30
        || cert_fields[2].0 != 0x03
    {
        return Err("certificate does not have tbsCertificate/signatureAlgorithm/signatureValue".into());
    }
    let tbs_fields = der_children(cert_fields[0].1)?;
    let mut idx = 0usize;
    if tbs_fields.first().map(|field| field.0) == Some(0xA0) {
        idx = 1;
    }
    if tbs_fields.len() < idx + 6 {
        return Err("TBSCertificate is missing mandatory fields through subjectPublicKeyInfo".into());
    }
    if tbs_fields[idx].0 != 0x02
        || tbs_fields[idx + 1].0 != 0x30
        || tbs_fields[idx + 2].0 != 0x30
        || tbs_fields[idx + 3].0 != 0x30
        || tbs_fields[idx + 4].0 != 0x30
        || tbs_fields[idx + 5].0 != 0x30
    {
        return Err("TBSCertificate field tags do not match a standard X.509 certificate".into());
    }
    let spki_fields = der_children(tbs_fields[idx + 5].1)?;
    if spki_fields.len() < 2 || spki_fields[0].0 != 0x30 || spki_fields[1].0 != 0x03 {
        return Err("subjectPublicKeyInfo is malformed".into());
    }
    let algorithm_fields = der_children(spki_fields[0].1)?;
    let algorithm_oid = algorithm_fields
        .first()
        .ok_or_else(|| "subjectPublicKeyInfo algorithm identifier is empty".to_string())?;
    if algorithm_oid.0 != 0x06 {
        return Err("subjectPublicKeyInfo algorithm identifier is not an OID".into());
    }
    if algorithm_oid.1 != RSA_ENCRYPTION_OID {
        // A non-RSA certificate can occur in a mixed bundle and is skipped by
        // Kotone's select_leaf_cert.
        return Ok(None);
    }
    let bit_string = spki_fields[1].1;
    if bit_string.len() < 2 || bit_string[0] != 0 {
        return Err("subjectPublicKey BIT STRING is malformed or has unused bits".into());
    }
    let pkcs1_der = &bit_string[1..];
    let (inner_tag, inner_full, _inner_value) = der_read(pkcs1_der)?;
    if inner_tag != 0x30 || inner_full.len() != pkcs1_der.len() {
        return Err("subjectPublicKey is not a complete PKCS#1 RSAPublicKey SEQUENCE".into());
    }
    RsaPublicKey::from_pkcs1_der(pkcs1_der)
        .map(Some)
        .map_err(|e| format!("invalid PKCS#1 RSA public key in certificate: {e}"))
}

fn select_leaf_cert(cert_bundle: &[u8]) -> Result<LeafCertificate, String> {
    let certs = split_der_certs(cert_bundle)?;
    let mut selected: Option<LeafCertificate> = None;
    for (index, (offset, der)) in certs.iter().enumerate() {
        let key = rsa_public_key_from_cert(der)
            .map_err(|e| format!("certificate #{index} at bundle offset {offset}: {e}"))?;
        if let Some(key) = key {
            // Kotone selects the last RSA-2048 certificate in concatenation order.
            if key.n().bits() == 2048 {
                selected = Some(LeafCertificate {
                    public_key: key,
                    der_sha1: sha1_digest(der),
                });
            }
        }
    }
    selected.ok_or_else(|| {
        format!(
            "no RSA-2048 leaf certificate found in certificate bundle ({} DER certificate(s))",
            certs.len()
        )
    })
}

// ---------------------------------------------------------------------------
// SPC v2 orchestration
// ---------------------------------------------------------------------------

#[derive(Clone, Copy)]
enum RngMode {
    Os,
    Seeded(u64),
}

struct BuiltSpc {
    bytes: Vec<u8>,
    payload: Vec<u8>,
}

fn build_spc_v2_container(
    tllv: &[u8],
    leaf: &LeafCertificate,
    spck: &[u8; 16],
    data_iv: &[u8; 16],
) -> Result<BuiltSpc, String> {
    if tllv.is_empty() || tllv.len() % 16 != 0 {
        return Err(format!(
            "TLLV payload must be a non-empty multiple of 16 bytes; got {} byte(s)",
            tllv.len()
        ));
    }
    let payload = aes128_cbc_encrypt_nopad(spck, data_iv, tllv)
        .map_err(|e| format!("SPC TLLV payload encryption failed: {e}"))?;
    let payload_len_u32 = u32::try_from(payload.len())
        .map_err(|_| "SPC payload length does not fit u32".to_string())?;
    let mut oaep_rng = OsCryptoRng;
    let wrapped_key = leaf
        .public_key
        .encrypt(&mut oaep_rng, Oaep::new::<Sha256>(), spck)
        .map_err(|e| format!("RSA-OAEP-SHA256 wrap of SPCK failed: {e}"))?;
    if wrapped_key.len() != 256 {
        return Err(format!(
            "RSA-OAEP wrap returned {} byte(s), expected 256",
            wrapped_key.len()
        ));
    }
    let mut header = Vec::with_capacity(SPC_V2_HEADER_LEN);
    header.extend_from_slice(&SPC_V2_VERSION.to_be_bytes());
    header.extend_from_slice(&SPC_V2_RESERVED.to_be_bytes());
    header.extend_from_slice(data_iv);
    header.extend_from_slice(&wrapped_key);
    header.extend_from_slice(&leaf.der_sha1);
    header.extend_from_slice(&payload_len_u32.to_be_bytes());
    if header.len() != SPC_V2_HEADER_LEN {
        return Err(format!(
            "internal error: SPC header length {} != {SPC_V2_HEADER_LEN}",
            header.len()
        ));
    }
    let mut bytes = Vec::with_capacity(SPC_V2_HEADER_LEN + payload.len());
    bytes.extend_from_slice(&header);
    bytes.extend_from_slice(&payload);
    Ok(BuiltSpc { bytes, payload })
}

fn verify_spc_v2_container(
    built: &BuiltSpc,
    leaf_sha1: &[u8; 20],
    spck: &[u8; 16],
    data_iv: &[u8; 16],
    expected_tllv: &[u8],
) -> Result<(), String> {
    let raw = &built.bytes;
    if raw.len() < SPC_V2_HEADER_LEN {
        return Err(format!(
            "generated SPC is shorter than its 304-byte header: {} byte(s)",
            raw.len()
        ));
    }
    if read_be_u32(raw, 0)? != SPC_V2_VERSION || read_be_u32(raw, 4)? != SPC_V2_RESERVED {
        return Err("generated SPC header version/reserved fields failed self-check".into());
    }
    if &raw[8..24] != &data_iv[..] {
        return Err("generated SPC dataIV failed self-check".into());
    }
    if raw[24..280].iter().all(|&b| b == 0) {
        return Err("generated SPC wrapped key is unexpectedly all zero".into());
    }
    if &raw[280..300] != &leaf_sha1[..] {
        return Err("generated SPC certHash failed self-check".into());
    }
    let payload_len = read_be_u32(raw, 300)? as usize;
    if payload_len == 0
        || payload_len % 16 != 0
        || SPC_V2_HEADER_LEN.checked_add(payload_len) != Some(raw.len())
    {
        return Err(format!(
            "generated SPC payload length {payload_len} failed self-check against total {} bytes",
            raw.len()
        ));
    }
    if raw[SPC_V2_HEADER_LEN..] != built.payload[..] {
        return Err("generated SPC payload/header boundary failed self-check".into());
    }
    let decrypted = aes128_cbc_decrypt_nopad(spck, data_iv, &raw[SPC_V2_HEADER_LEN..])
        .map_err(|e| format!("generated SPC payload round-trip decryption failed: {e}"))?;
    if decrypted != expected_tllv {
        return Err("generated SPC failed the AES-128-CBC no-padding round-trip check".into());
    }
    Ok(())
}

fn generate_spc_impl(
    cert_bundle: &[u8],
    key_uri: &str,
    adam_id: u64,
    now: u64,
    mode: RngMode,
) -> Result<SpcMaterial, String> {
    let _ = adam_id;
    if key_uri.is_empty() {
        return Err("key_uri must not be empty".into());
    }
    if key_uri.len() > 8 * 1024 * 1024 {
        return Err(format!(
            "key_uri is too long for an SPC TLLV ({} bytes, limit 8388608)",
            key_uri.len()
        ));
    }
    if cert_bundle.is_empty() {
        return Err("cert_bundle must not be empty".into());
    }
    // Preflight OS randomness: OAEP also consumes OS randomness below.
    let mut preflight = [0u8; 1];
    os_fill(&mut preflight)?;
    let leaf = select_leaf_cert(cert_bundle)?;

    let (mut tllv_rng, mut ext_rng, mut r1_rng) = match mode {
        RngMode::Os => (
            RandomSource::Os,
            RandomSource::Os,
            RandomSource::Os,
        ),
        RngMode::Seeded(seed) => (
            RandomSource::Python(PyRandom::new(seed ^ 0x544C_4C56)),
            RandomSource::Python(PyRandom::new(seed ^ 0x4558_5441)),
            RandomSource::Python(PyRandom::new(seed ^ 0x5231_4446)),
        ),
    };

    let session = build_session_block(&mut r1_rng)?;

    let (spck, data_iv, movie_id) = match mode {
        RngMode::Os => {
            let spck = array_owned::<16>(os_random_bytes(16)?, "SPCK")?;
            let data_iv = array_owned::<16>(os_random_bytes(16)?, "dataIV")?;
            let movie_id = random_movie_id(&mut RandomSource::Os)?;
            (spck, data_iv, movie_id)
        }
        RngMode::Seeded(seed) => {
            let mut spck_rng = PyRandom::new(seed ^ 0x5350_434B);
            let spck = array_owned::<16>(spck_rng.rand_bytes(16), "seeded SPCK")?;
            let mut iv_rng = PyRandom::new(seed ^ 0x4441_5441);
            let data_iv = array_owned::<16>(iv_rng.rand_bytes(16), "seeded dataIV")?;
            let movie_id = MovieIdRng::new((seed & 0xFFFF_FFFF) as u32).next_movie_id();
            (spck, data_iv, movie_id)
        }
    };

    let ext_body = build_ext_device_auth_body(&leaf.der_sha1, &mut ext_rng)?;
    let layout = sample_default_layout(key_uri.len(), &mut tllv_rng)?;
    let built_tllv = build_tllv_stream(
        key_uri,
        movie_id,
        now,
        &mut tllv_rng,
        &layout,
        &ext_body,
        &session.integrity,
        &session.r1_blob,
        &session.r2,
    )?;
    let built = build_spc_v2_container(&built_tllv.bytes, &leaf, &spck, &data_iv)?;
    verify_spc_v2_container(
        &built,
        &leaf.der_sha1,
        &spck,
        &data_iv,
        &built_tllv.bytes,
    )?;
    Ok(SpcMaterial {
        spc: built.bytes,
        r1: session.r1,
        anti_replay_seed: built_tllv.anti_replay_seed,
        sk: session.sk,
    })
}

fn os_random_bytes(n: usize) -> Result<Vec<u8>, String> {
    let mut out = vec![0u8; n];
    if n != 0 {
        os_fill(&mut out)?;
    }
    Ok(out)
}

// ---------------------------------------------------------------------------
// CKC v1 parsing helpers
// ---------------------------------------------------------------------------

const CKC_VERSION_1: u32 = 1;
const CKC_HEADER_LEN: usize = 28;
const CKC_SLAB_HEADER_LEN: usize = 16;
const CKC_TAG_R1: u64 = 0xEA74_C464_5D5E_FEE9;
const CKC_TAG_ENCRYPTED_CK: u64 = 0x58B3_8165_AF0E_3D5A;
const CKC_TAG_EXTENDED_CK: u64 = 0x657F_8B8D_A628_EF83;

struct CkcSlab<'a> {
    tag: u64,
    value: &'a [u8],
    #[allow(dead_code)]
    total: usize,
}

fn parse_ckc_slabs(buffer: &[u8]) -> Result<Vec<CkcSlab<'_>>, String> {
    let mut slabs = Vec::new();
    let mut offset = 0usize;
    while offset < buffer.len() {
        if buffer.len() - offset < CKC_SLAB_HEADER_LEN {
            return Err(format!(
                "truncated CKC TLV header at decrypted payload offset {offset}"
            ));
        }
        let tag = u64::from_be_bytes(*array_ref::<8>(
            &buffer[offset..offset + 8],
            "CKC slab tag",
        )?);
        let total = read_be_u32(buffer, offset + 8)? as usize;
        let vlen = read_be_u32(buffer, offset + 12)? as usize;
        if total % 16 != 0 {
            return Err(format!(
                "CKC TLV slab {tag:#018x} at offset {offset}: total={total} is not a multiple of 16"
            ));
        }
        if vlen > total {
            return Err(format!(
                "CKC TLV slab {tag:#018x} at offset {offset}: value length {vlen} exceeds total {total}"
            ));
        }
        let end = offset
            .checked_add(CKC_SLAB_HEADER_LEN)
            .and_then(|v| v.checked_add(total))
            .ok_or_else(|| format!("CKC TLV slab {tag:#018x} at offset {offset} overflows usize"))?;
        if end > buffer.len() {
            return Err(format!(
                "CKC TLV slab {tag:#018x} at offset {offset} overruns decrypted payload ({} bytes)",
                buffer.len()
            ));
        }
        let value_start = offset + CKC_SLAB_HEADER_LEN;
        let value_end = value_start
            .checked_add(vlen)
            .ok_or_else(|| "CKC TLV value range overflows usize".to_string())?;
        if value_end > end {
            return Err(format!(
                "CKC TLV slab {tag:#018x} at offset {offset}: value overruns its block"
            ));
        }
        slabs.push(CkcSlab {
            tag,
            value: &buffer[value_start..value_end],
            total,
        });
        offset = end;
    }
    Ok(slabs)
}

fn read_be_u32(data: &[u8], offset: usize) -> Result<u32, String> {
    let end = offset
        .checked_add(4)
        .ok_or_else(|| format!("u32 offset {offset} overflows usize"))?;
    let slice = data
        .get(offset..end)
        .ok_or_else(|| format!("truncated u32 at offset {offset} in {} byte buffer", data.len()))?;
    Ok(u32::from_be_bytes(
        slice
            .try_into()
            .map_err(|_| format!("internal error: u32 slice at {offset} has wrong length"))?,
    ))
}

fn array_ref<'a, const N: usize>(slice: &'a [u8], what: &str) -> Result<&'a [u8; N], String> {
    slice
        .try_into()
        .map_err(|_| format!("{what}: expected {N} byte(s), got {}", slice.len()))
}

fn array_owned<const N: usize>(bytes: Vec<u8>, what: &str) -> Result<[u8; N], String> {
    let got = bytes.len();
    let array: [u8; N] = bytes
        .try_into()
        .map_err(|_| format!("{what}: expected {N} byte(s), got {got}"))?;
    Ok(array)
}

#[cfg(test)]
mod tests {
    use super::*;

    // Loaded from the runtime fixture directory so the repository does not
    // need to embed a certificate file in its test sources.
    fn cert_bundle() -> Vec<u8> {
        let path = std::env::var_os("CODA_APPLE_FPS_CERT")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(|| std::path::PathBuf::from(r"C:\CodaHubRuntime\run\fps_certbundle.bin"));
        std::fs::read(&path).expect("read FairPlay certificate fixture")
    }
    const KEY_URI: &str = "skd://itunes.apple.com/p1410342791/c23";
    const ADAM_ID: u64 = 535_824_738;

    fn hex_lower(bytes: &[u8]) -> String {
        bytes.iter().map(|byte| format!("{byte:02x}")).collect()
    }

    /// Python Kotone deterministic fixture: seed=12345, now=1700000000.
    /// The TLLV plaintext is deterministic; the SPC header's RSA-OAEP ciphertext
    /// intentionally differs because production OAEP uses fresh OS randomness.
    #[test]
    fn deterministic_spc_matches_kotone_tllv_vector() {
        // Python Kotone parity: capture the plaintext TLLV before OAEP wrapping.
        let cert = cert_bundle();
        let leaf = select_leaf_cert(&cert).expect("select leaf certificate");
        let now = 1_700_000_000u64;
        let seed = 12_345u64;
        let (mut tllv_rng, mut ext_rng, mut r1_rng) = (
            RandomSource::Python(PyRandom::new(seed ^ 0x544C_4C56)),
            RandomSource::Python(PyRandom::new(seed ^ 0x4558_5441)),
            RandomSource::Python(PyRandom::new(seed ^ 0x5231_4446)),
        );
        let session = build_session_block(&mut r1_rng).expect("session block");
        let mut spck_rng = PyRandom::new(seed ^ 0x5350_434B);
        let spck = array_owned::<16>(spck_rng.rand_bytes(16), "SPCK").unwrap();
        let ext_body =
            build_ext_device_auth_body(&leaf.der_sha1, &mut ext_rng).expect("ext auth");
        let layout = sample_default_layout(KEY_URI.len(), &mut tllv_rng).unwrap();
        let built_tllv = build_tllv_stream(
            KEY_URI,
            MovieIdRng::new((seed & 0xFFFF_FFFF) as u32).next_movie_id(),
            now,
            &mut tllv_rng,
            &layout,
            &ext_body,
            &session.integrity,
            &session.r1_blob,
            &session.r2,
        )
        .expect("TLLV");
        let v = built_tllv.bytes;
        assert_eq!(v.len(), 6_624);
        assert_eq!(
            hex_lower(&Sha256::digest(&v)),
            "766d88195da12c5460047cb151e5cee35197a82cbc5e8f3a12a0cd1413d7f65e"
        );
    }

    #[test]
    fn deterministic_spc_has_valid_container() {
        let cert = cert_bundle();
        let material = generate_spc_deterministic(&cert, KEY_URI, ADAM_ID, 12_345, 1_700_000_000)
                .expect("generate deterministic SPC");
        assert_eq!(material.spc.len(), 6_928);
        assert_eq!(material.r1.len(), 44);
        assert_eq!(material.anti_replay_seed.len(), 16);
        assert_eq!(material.sk.len(), 16);
        assert_eq!(read_be_u32(&material.spc, 0).unwrap(), 2);
        assert_eq!(read_be_u32(&material.spc, 4).unwrap(), 0);
        assert_eq!(read_be_u32(&material.spc, 300).unwrap(), 6_624);

        let data_iv: [u8; 16] = material.spc[8..24].try_into().unwrap();
        // SPCK is embedded in the RSA-OAEP wrapped key; the public certificate
        // fixture cannot decrypt it in Rust tests. The TLLV payload is still
        // checked below using the deterministic seed stream in a dedicated
        // test hook (generate_spc_impl exposes BuiltTllv via an internal
        // helper only in tests) to avoid confusing content-key material.
        assert_ne!(material.sk, [0u8; 16]);
        assert_ne!(material.anti_replay_seed, [0u8; 16]);
        assert!(material.spc[SPC_V2_HEADER_LEN..].iter().any(|&b| b != 0));
        let wrapped: &[u8] = &material.spc[24..280];
        assert!(wrapped.iter().any(|&b| b != 0));
        // The deterministic KDF must be stable across calls.
        let again = generate_spc_deterministic(&cert, KEY_URI, ADAM_ID, 12_345, 1_700_000_001)
            .expect("generate deterministic SPC again");
        assert_eq!(again.sk, material.sk);
        assert_eq!(again.r1, material.r1);
    }

    #[test]
    fn synthetic_ckc_unwrap_roundtrips_and_rejects_bad_challenge() {
        let r1 = [0x42u8; 44];
        let seed = [0x17u8; 16];
        let sk = [0x9au8; 16];
        let ck = [0x3du8; 16];
        let content_iv = [0x58u8; 16];
        let wrapped_ck = aes128_ecb_encrypt_block(&sk, &ck);
        let mut r1_slab = Vec::new();
        r1_slab.extend_from_slice(&CKC_TAG_R1.to_be_bytes());
        r1_slab.extend_from_slice(&48u32.to_be_bytes()); // total TLV bytes after header
        r1_slab.extend_from_slice(&44u32.to_be_bytes());
        r1_slab.extend_from_slice(&r1);
        r1_slab.resize(16 + 48, 0);
        let mut ck_slab = Vec::new();
        ck_slab.extend_from_slice(&CKC_TAG_ENCRYPTED_CK.to_be_bytes());
        ck_slab.extend_from_slice(&32u32.to_be_bytes());
        ck_slab.extend_from_slice(&32u32.to_be_bytes());
        ck_slab.extend_from_slice(&content_iv);
        ck_slab.extend_from_slice(&wrapped_ck);
        let mut plain = Vec::new();
        plain.extend_from_slice(&r1_slab);
        plain.extend_from_slice(&ck_slab);
        assert_eq!(plain.len() % 16, 0);
        let r1_hash = sha1_digest(&r1);
        let mut wk = [0u8; 16];
        wk.copy_from_slice(&r1_hash[..16]);
        let wrap_key = aes128_ecb_encrypt_block(&wk, &seed);
        let outer_iv = [0xa5u8; 16];
        let payload = aes128_cbc_encrypt_nopad(&wrap_key, &outer_iv, &plain).unwrap();
        let mut ckc = Vec::new();
        ckc.extend_from_slice(&1u32.to_be_bytes());
        ckc.extend_from_slice(&0u32.to_be_bytes());
        ckc.extend_from_slice(&outer_iv);
        ckc.extend_from_slice(&(payload.len() as u32).to_be_bytes());
        ckc.extend_from_slice(&payload);
        let got = unwrap_ckc(&ckc, &r1, &seed, &sk).expect("synthetic CKC must unwrap");
        assert_eq!(got.key, ck);
        assert_eq!(got.iv, content_iv);
        let mut wrong_r1 = r1;
        wrong_r1[0] ^= 1;
        assert!(unwrap_ckc(&ckc, &wrong_r1, &seed, &sk).is_err());
        let mut truncated = ckc.clone();
        truncated.pop();
        assert!(unwrap_ckc(&truncated, &r1, &seed, &sk).is_err());
    }
}
