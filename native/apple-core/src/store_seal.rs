//! Cross-platform sealing for the Apple Store session snapshot.
//!
//! * Windows uses the current-user DPAPI (`CryptProtectData`) envelope
//!   `coda-dpapi-v1:<base64>` and needs no extra secret.
//! * Every other target uses `ring` AES-256-GCM with a fresh 96-bit random
//!   nonce per envelope, a 128-bit authentication tag, and a domain-separating
//!   AAD. The envelope is `coda-aes256gcm-v1:<base64(nonce || ciphertext || tag)>`.
//!   Its 256-bit key is returned separately to the plugin, which stores it in
//!   its own declared `coda.secrets` slot (`apple_store_session_key_v1`).
//!
//! Only the currently compiled platform's active scheme is accepted by
//! `open_sealed`. Both primitives are compiled on every target so that the
//! non-Windows AEAD path can be unit-tested on Windows as well.

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as B64_STD;

use crate::apple_auth::AppleAuthClient;

pub const DPAPI_SCHEME: &str = "windows-dpapi-v1";
pub const AES_SCHEME: &str = "ring-aes256gcm-v1";
pub const DPAPI_PREFIX: &str = "coda-dpapi-v1:";
pub const AES_PREFIX: &str = "coda-aes256gcm-v1:";
pub const AES_KEY_PREFIX: &str = "coda-aes256gcm-v1-key:";

const MAX_SNAPSHOT_BYTES: usize = 16 * 1024 * 1024;
const MAX_ENCODED_CHARS: usize = 24 * 1024 * 1024;

/// The sealing scheme advertised by this build and accepted by `open_sealed`.
pub fn active_scheme() -> &'static str {
    if cfg!(windows) { DPAPI_SCHEME } else { AES_SCHEME }
}

pub fn active_prefix() -> &'static str {
    if cfg!(windows) { DPAPI_PREFIX } else { AES_PREFIX }
}

/// Result of opening a sealed snapshot. `key` is `Some` only for the AES
/// scheme, so the caller can re-seal refreshed SDK state with the same key.
pub struct OpenedSealed {
    pub client: AppleAuthClient,
    pub key: Option<String>,
}

fn generate_random(bytes: &mut [u8]) -> Result<(), String> {
    use ring::rand::{SecureRandom, SystemRandom};
    SystemRandom::new()
        .fill(bytes)
        .map_err(|_| "secure random source unavailable".to_string())
}

pub fn random_token_hex(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes.max(1)];
    if generate_random(&mut buf).is_err() {
        return String::new();
    }
    hex::encode(buf)
}

/// Generate a fresh 256-bit key and return its opaque `coda.secrets` value.
pub fn generate_session_key() -> Result<String, String> {
    let mut key = [0u8; 32];
    generate_random(&mut key)?;
    Ok(format!("{AES_KEY_PREFIX}{}", B64_STD.encode(key)))
}

/// Parse a key saved by the plugin. Returns `None` for malformed values.
pub fn parse_session_key(value: &str) -> Option<[u8; 32]> {
    let payload = value.trim().strip_prefix(AES_KEY_PREFIX)?;
    if payload.len() > 128 {
        return None;
    }
    let decoded = B64_STD.decode(payload).ok()?;
    decoded.try_into().ok()
}

/// Seal arbitrary snapshot bytes with this platform's scheme.
///
/// For AES, `key` may carry an existing valid key; when absent or empty a
/// fresh key is generated and returned. Windows DPAPI returns `None` as key
/// regardless of input (the current Windows user is the implicit key).
pub fn seal_raw(
    raw: &[u8],
    key: Option<&str>,
) -> Result<(String, Option<String>), String> {
    #[cfg(windows)]
    let _ = key;
    if raw.is_empty() || raw.len() > MAX_SNAPSHOT_BYTES {
        return Err("snapshot size is out of range".to_string());
    }
    #[cfg(windows)]
    let result = {
        let protected = dpapi::protect(raw).map_err(|_| "DPAPI sealing failed".to_string());
        protected.map(|v| (format!("{DPAPI_PREFIX}{}", B64_STD.encode(v)), None))
    };
    #[cfg(not(windows))]
    let result = {
        let (key_value, key_bytes) = match key.map(str::trim).filter(|v| !v.is_empty()) {
            Some(existing) => {
                let bytes = parse_session_key(existing).ok_or_else(|| "session key is invalid".to_string())?;
                (existing.to_string(), bytes)
            }
            None => {
                let value = generate_session_key()?;
                let bytes = parse_session_key(&value).ok_or_else(|| "generated key is invalid".to_string())?;
                (value, bytes)
            }
        };
        aes_gcm::seal(raw, &key_bytes).map(|v| (v, Some(key_value)))
    };
    result
}

/// Authenticate and decrypt the raw snapshot inside an envelope produced by
/// this platform's active scheme. Returns the raw bytes and (for AES) the key
/// so refreshed snapshots can be re-sealed under the same key.
pub fn open_raw(
    sealed: &str,
    key: Option<&str>,
) -> Result<(Vec<u8>, Option<String>), String> {
    #[cfg(windows)]
    {
        let _ = key;
        let payload = sealed
            .trim()
            .strip_prefix(DPAPI_PREFIX)
            .ok_or_else(|| "login_required: sealed Store session format is invalid".to_string())?;
        if payload.len() > MAX_ENCODED_CHARS {
            return Err("login_required: sealed Store session is too large".to_string());
        }
        let protected = B64_STD
            .decode(payload)
            .map_err(|_| "login_required: sealed Store session is not valid base64".to_string())?;
        let mut raw = dpapi::unprotect(&protected)
            .map_err(|_| "login_required: sealed Store session cannot be decrypted for this user".to_string())?;
        // Caller owns and clears the decrypted state after use.
        let _ = &mut raw;
        Ok((raw, None))
    }
    #[cfg(not(windows))]
    {
        let key_value = key
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .ok_or_else(|| "login_required: sealed Store session key is missing".to_string())?;
        let key_bytes = parse_session_key(key_value)
            .ok_or_else(|| "login_required: sealed Store session key is invalid".to_string())?;
        let raw = aes_gcm::open(sealed, &key_bytes)?;
        Ok((raw, Some(key_value.to_string())))
    }
}

/// Seal an AppleAuth client snapshot.
pub fn seal_snapshot(
    client: &AppleAuthClient,
    key: Option<&str>,
) -> Result<(String, Option<String>), String> {
    let mut raw = client.snapshot()?;
    let result = seal_raw(&raw, key);
    raw.fill(0);
    result
}

/// Open an in-memory AppleAuth client from a sealed snapshot.
pub fn open_sealed(sealed: &str, key: Option<&str>) -> Result<OpenedSealed, String> {
    let (mut raw, key) = open_raw(sealed, key)?;
    let opened = AppleAuthClient::open(Some(&raw));
    raw.fill(0);
    let client = opened.map_err(|_| "login_required: sealed Store session is corrupt or unsupported".to_string())?;
    Ok(OpenedSealed { client, key })
}

/// `ring` AES-256-GCM authenticated encryption.
mod aes_gcm {
    use super::{AES_PREFIX, MAX_ENCODED_CHARS, MAX_SNAPSHOT_BYTES, B64_STD};
    use base64::Engine as _;
    use ring::aead::{Aad, AES_256_GCM, LessSafeKey, Nonce, UnboundKey};

    const NONCE_LEN: usize = 12;
    const TAG_LEN: usize = 16;
    /// Domain separation: these bytes are authenticated but not encrypted.
    const AAD: &[u8] = b"coda-omni-hub/apple-store-session/aes-256-gcm/v1";

    fn key_from(bytes: &[u8; 32]) -> Result<LessSafeKey, ()> {
        let unbound = UnboundKey::new(&AES_256_GCM, bytes).map_err(|_| ())?;
        Ok(LessSafeKey::new(unbound))
    }

    fn random_nonce() -> Result<[u8; NONCE_LEN], ()> {
        use ring::rand::{SecureRandom, SystemRandom};
        let mut nonce = [0u8; NONCE_LEN];
        SystemRandom::new().fill(&mut nonce).map_err(|_| ())?;
        Ok(nonce)
    }

    /// Returns `coda-aes256gcm-v1:<base64(nonce || ciphertext || tag)>`.
    pub fn seal(plaintext: &[u8], key: &[u8; 32]) -> Result<String, String> {
        if plaintext.is_empty() || plaintext.len() > MAX_SNAPSHOT_BYTES {
            return Err("snapshot size is out of range".to_string());
        }
        let key = key_from(key).map_err(|_| "invalid AES-256 key".to_string())?;
        let nonce = random_nonce().map_err(|_| "secure random source unavailable".to_string())?;
        let mut in_out = plaintext.to_vec();
        in_out.reserve(TAG_LEN);
        key.seal_in_place_append_tag(
            Nonce::assume_unique_for_key(nonce),
            Aad::from(AAD),
            &mut in_out,
        )
        .map_err(|_| "AES-256-GCM sealing failed".to_string())?;
        let mut combined = Vec::with_capacity(NONCE_LEN + in_out.len());
        combined.extend_from_slice(&nonce);
        combined.extend_from_slice(&in_out);
        in_out.fill(0);
        Ok(format!("{AES_PREFIX}{}", B64_STD.encode(&combined)))
    }

    /// Authenticates and decrypts an envelope; every failure is a login-required
    /// style error that never reveals decrypted state.
    pub fn open(sealed: &str, key: &[u8; 32]) -> Result<Vec<u8>, String> {
        let payload = sealed
            .trim()
            .strip_prefix(AES_PREFIX)
            .ok_or_else(|| "login_required: sealed Store session format is invalid".to_string())?;
        if payload.len() > MAX_ENCODED_CHARS {
            return Err("login_required: sealed Store session is too large".to_string());
        }
        let mut combined = B64_STD
            .decode(payload)
            .map_err(|_| "login_required: sealed Store session is not valid base64".to_string())?;
        if combined.len() < NONCE_LEN + TAG_LEN + 1 {
            combined.fill(0);
            return Err("login_required: sealed Store session is truncated".to_string());
        }
        let key = key_from(key).map_err(|_| "login_required: sealed Store session key is invalid".to_string())?;
        let mut nonce = [0u8; NONCE_LEN];
        nonce.copy_from_slice(&combined[..NONCE_LEN]);
        let mut in_out = combined.split_off(NONCE_LEN);
        combined.fill(0);
        let plain = key.open_in_place(Nonce::assume_unique_for_key(nonce), Aad::from(AAD), &mut in_out);
        match plain {
            Ok(opened) => {
                let result = opened.to_vec();
                in_out.fill(0);
                Ok(result)
            }
            Err(_) => {
                in_out.fill(0);
                Err("login_required: sealed Store session failed authentication".to_string())
            }
        }
    }
}

#[cfg(windows)]
mod dpapi {
    use std::ffi::c_void;
    use std::ptr;

    #[repr(C)]
    struct DataBlob {
        cb_data: u32,
        pb_data: *mut u8,
    }

    #[link(name = "crypt32")]
    unsafe extern "system" {
        fn CryptProtectData(
            p_data_in: *const DataBlob,
            sz_data_descr: *const u16,
            p_optional_entropy: *const DataBlob,
            pv_reserved: *mut c_void,
            p_prompt_struct: *const c_void,
            dw_flags: u32,
            p_data_out: *mut DataBlob,
        ) -> i32;
        fn CryptUnprotectData(
            p_data_in: *const DataBlob,
            ppsz_data_descr: *mut *mut u16,
            p_optional_entropy: *const DataBlob,
            pv_reserved: *mut c_void,
            p_prompt_struct: *const c_void,
            dw_flags: u32,
            p_data_out: *mut DataBlob,
        ) -> i32;
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn LocalFree(h_mem: *mut c_void) -> *mut c_void;
    }

    const CRYPTPROTECT_UI_FORBIDDEN: u32 = 0x1;
    const ENTROPY: &[u8] = b"coda-omni-hub/apple-store-session/v1";

    fn run(data: &[u8], protect: bool) -> Result<Vec<u8>, ()> {
        if data.is_empty() || data.len() > 16 * 1024 * 1024 {
            return Err(());
        }
        let mut input = data.to_vec();
        let mut entropy = ENTROPY.to_vec();
        let in_blob = DataBlob { cb_data: input.len() as u32, pb_data: input.as_mut_ptr() };
        let entropy_blob = DataBlob { cb_data: entropy.len() as u32, pb_data: entropy.as_mut_ptr() };
        let mut out_blob = DataBlob { cb_data: 0, pb_data: ptr::null_mut() };
        let ok = unsafe {
            if protect {
                CryptProtectData(&in_blob, ptr::null(), &entropy_blob, ptr::null_mut(), ptr::null(), CRYPTPROTECT_UI_FORBIDDEN, &mut out_blob)
            } else {
                CryptUnprotectData(&in_blob, ptr::null_mut(), &entropy_blob, ptr::null_mut(), ptr::null(), CRYPTPROTECT_UI_FORBIDDEN, &mut out_blob)
            }
        };
        input.fill(0);
        entropy.fill(0);
        if ok == 0 || out_blob.pb_data.is_null() {
            return Err(());
        }
        let result = unsafe { std::slice::from_raw_parts(out_blob.pb_data, out_blob.cb_data as usize) }.to_vec();
        unsafe { LocalFree(out_blob.pb_data as *mut c_void) };
        Ok(result)
    }

    pub fn protect(data: &[u8]) -> Result<Vec<u8>, ()> { run(data, true) }
    pub fn unprotect(data: &[u8]) -> Result<Vec<u8>, ()> { run(data, false) }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key_bytes(value: &str) -> [u8; 32] {
        parse_session_key(value).expect("valid generated key")
    }

    #[test]
    fn aes_gcm_roundtrip_uses_unique_nonces_and_prefix() {
        let key1 = generate_session_key().unwrap();
        let key2 = generate_session_key().unwrap();
        assert_ne!(key1, key2);
        assert!(key1.starts_with(AES_KEY_PREFIX));
        assert_eq!(key_bytes(&key1).len(), 32);

        let plain = b"store-snapshot-secret-material";
        let sealed_a = aes_gcm::seal(plain, &key_bytes(&key1)).unwrap();
        let sealed_b = aes_gcm::seal(plain, &key_bytes(&key1)).unwrap();
        assert!(sealed_a.starts_with(AES_PREFIX));
        assert_ne!(sealed_a, sealed_b, "fresh random nonce per seal");
        assert!(!sealed_a.contains("store-snapshot-secret-material"));
        let raw_a = B64_STD.decode(sealed_a.strip_prefix(AES_PREFIX).unwrap()).unwrap();
        let raw_b = B64_STD.decode(sealed_b.strip_prefix(AES_PREFIX).unwrap()).unwrap();
        assert_ne!(&raw_a[..12], &raw_b[..12], "nonce prefix differs");
        assert_eq!(aes_gcm::open(&sealed_a, &key_bytes(&key1)).unwrap(), plain);
        assert_eq!(aes_gcm::open(&sealed_b, &key_bytes(&key1)).unwrap(), plain);
    }

    #[test]
    fn aes_gcm_rejects_tamper_wrong_key_and_malformed_envelopes() {
        let key1 = generate_session_key().unwrap();
        let key2 = generate_session_key().unwrap();
        let sealed = aes_gcm::seal(b"another-secret-payload", &key_bytes(&key1)).unwrap();
        let mut raw = B64_STD.decode(sealed.strip_prefix(AES_PREFIX).unwrap()).unwrap();
        // Wrong key cannot authenticate.
        assert!(aes_gcm::open(&sealed, &key_bytes(&key2)).is_err());
        // Flip one ciphertext/tag bit at several positions.
        for pos in [12, raw.len() / 2, raw.len() - 1] {
            let mut copy = raw.clone();
            copy[pos] ^= 0x5a;
            let altered = format!("{AES_PREFIX}{}", B64_STD.encode(&copy));
            assert!(aes_gcm::open(&altered, &key_bytes(&key1)).is_err(), "tamper at {pos}");
        }
        // Tamper with nonce/AAD-bound header.
        raw[0] ^= 0x01;
        let altered = format!("{AES_PREFIX}{}", B64_STD.encode(&raw));
        assert!(aes_gcm::open(&altered, &key_bytes(&key1)).is_err());
        // Malformed inputs.
        assert!(aes_gcm::open("coda-dpapi-v1:AAAA", &key_bytes(&key1)).is_err());
        assert!(aes_gcm::open(&format!("{AES_PREFIX}!!!!"), &key_bytes(&key1)).is_err());
        assert!(aes_gcm::open(&format!("{AES_PREFIX}{}", B64_STD.encode(b"short")), &key_bytes(&key1)).is_err());
        assert!(parse_session_key("not-a-key").is_none());
        assert!(parse_session_key(&format!("{AES_KEY_PREFIX}{}", B64_STD.encode([0u8; 16]))).is_none());
    }

    #[cfg(windows)]
    #[test]
    fn dpapi_roundtrip_and_tamper_rejection() {
        let raw = b"test-store-snapshot-material";
        let protected = dpapi::protect(raw).expect("DPAPI protect on Windows");
        assert_ne!(protected, raw);
        assert_eq!(dpapi::unprotect(&protected).unwrap(), raw);
        let mut tampered = protected.clone();
        tampered[0] ^= 0xff;
        assert!(dpapi::unprotect(&tampered).is_err());
        assert!(dpapi::unprotect(b"not-dpapi").is_err());
    }
}
