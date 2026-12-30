//! Apple Account / Store SDK bridge (Windows, linked from vendor/).
//!
//! The C++ SDK owns device provisioning, Apple Account/Store login, request
//! signing, cookies and state snapshots. Rust supplies the HTTPS transport
//! through the SDK's C callback ABI, so no Python or separate helper process
//! is involved. This module intentionally exposes no password or token
//! through `Debug`/`Display`.

use std::ffi::{CStr, CString, c_char, c_int, c_long, c_void};
use std::io::ErrorKind;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::ptr;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use base64::Engine as _;
use serde_json::{Value, json};
use ureq::{Agent, Proxy};
use ureq::tls::{PemItem, RootCerts, TlsConfig, TlsProvider, parse_pem};

const PLATFORM_ANDROID: c_int = 4;
const SESSION_STORE: c_int = 1;
const MAX_STATE_BYTES: usize = 16 * 1024 * 1024;
const VERIFY_AUTOMATIC: c_int = 0;
const VERIFY_TRUSTED_DEVICE: c_int = 1;
const VERIFY_SMS: c_int = 2;
const LOGIN_RECOVER_SMS_DELIVERY: u32 = 1;

#[repr(C)]
struct AauthClientBuffer {
    data: *mut u8,
    size: usize,
}

#[repr(C)]
struct AauthHttpRequest {
    url: *const c_char,
    method: *const c_char,
    headers_json: *const c_char,
    body: *const u8,
    body_size: usize,
}

#[repr(C)]
struct AauthHttpResponse {
    status: c_long,
    body: AauthClientBuffer,
    headers_json: AauthClientBuffer,
}

type TransportCallback = Option<
    unsafe extern "C" fn(
        context: *mut c_void,
        request: *const AauthHttpRequest,
        response: *mut AauthHttpResponse,
    ) -> c_int,
>;
type ObserverCallback = Option<
    unsafe extern "C" fn(*mut c_void, *const c_char, *const c_char, c_long, f64),
>;
type ClockCallback = Option<unsafe extern "C" fn(*mut c_void) -> i64>;

#[repr(C)]
struct AauthClientOptions {
    transport: TransportCallback,
    observer: ObserverCallback,
    clock: ClockCallback,
    context: *mut c_void,
}

#[repr(C)]
struct AauthClientConfig {
    directory: *const c_char,
    options: *const AauthClientOptions,
    platform: c_int,
    mac_device: *const c_void,
    iphone_device: *const c_void,
    serial_number: *const c_char,
    headers: *const c_void,
    headers_json: *const c_char,
    state: *const u8,
    state_size: usize,
}

type TwoFactorCallback =
    Option<unsafe extern "C" fn(*mut c_void, *mut c_char, usize, *mut usize) -> c_int>;
type PhoneSelectionCallback =
    Option<unsafe extern "C" fn(*mut c_void, *const c_char, *mut i64) -> c_int>;

#[repr(C)]
struct AauthVerificationOptions {
    method: c_int,
    phone_number_id: i64,
    code: TwoFactorCallback,
    select_phone: PhoneSelectionCallback,
    context: *mut c_void,
}

unsafe extern "C" {
    fn aauth_client_create(config: *const AauthClientConfig, output: *mut *mut c_void) -> c_int;
    fn aauth_client_free(client: *mut c_void);
    fn aauth_client_last_error() -> *const c_char;
    fn aauth_client_provision(client: *mut c_void) -> c_int;
    fn aauth_client_login_ex(
        client: *mut c_void,
        email: *const c_char,
        password: *const c_char,
        verification: *const AauthVerificationOptions,
        flags: u32,
        output: *mut *mut c_void,
    ) -> c_int;
    fn aauth_account_session_free(session: *mut c_void);
    fn aauth_client_state(client: *const c_void, output: *mut AauthClientBuffer) -> c_int;
    fn aauth_client_session_data(
        client: *const c_void,
        kind: c_int,
        output: *mut AauthClientBuffer,
    ) -> c_int;
    fn aauth_client_set_session_data(
        client: *mut c_void,
        kind: c_int,
        data: *const u8,
        size: usize,
    ) -> c_int;
    fn aauth_client_store_headers(
        client: *mut c_void,
        output: *mut AauthClientBuffer,
    ) -> c_int;
    fn aauth_client_store_provision(client: *mut c_void) -> c_int;
    fn aauth_client_android_music_store_login(
        client: *mut c_void,
        email: *const c_char,
        password: *const c_char,
        callback: TwoFactorCallback,
        context: *mut c_void,
        output: *mut *mut c_void,
    ) -> c_int;
    fn aauth_store_session_free(session: *mut c_void);
    fn aauth_store_session_from_plist(
        data: *const u8,
        size: usize,
        output: *mut *mut c_void,
    ) -> c_int;
    fn aauth_store_session_plist(
        session: *const c_void,
        output: *mut AauthClientBuffer,
    ) -> c_int;
    fn aauth_store_session_info(
        session: *const c_void,
        output: *mut AauthClientBuffer,
    ) -> c_int;
    fn aauth_store_session_headers(
        session: *const c_void,
        url: *const c_char,
        output: *mut AauthClientBuffer,
    ) -> c_int;
    fn aauth_client_store_request(
        client: *mut c_void,
        session: *mut c_void,
        request: *const AauthHttpRequest,
        output: *mut AauthClientBuffer,
    ) -> c_int;
    fn aauth_client_buffer_alloc(size: usize, output: *mut AauthClientBuffer) -> c_int;
    fn aauth_client_buffer_free(buffer: *mut AauthClientBuffer);
    fn aauth_client_features(output: *mut AauthClientBuffer) -> c_int;
}

fn last_sdk_error() -> String {
    unsafe {
        let p = aauth_client_last_error();
        if p.is_null() {
            return String::new();
        }
        CStr::from_ptr(p).to_string_lossy().trim().to_string()
    }
}

fn check(status: c_int, what: &str) -> Result<(), String> {
    if status == 0 {
        return Ok(());
    }
    let detail = last_sdk_error();
    // Status values are stable in apple_auth/c_api.h: 4 = network,
    // 5 = authentication. Persist a coarse machine code but never echo
    // account material contained in server-controlled error details.
    let code = match status {
        4 => "network_error",
        5 => "login_required",
        _ => "decrypt_failed",
    };
    if detail.is_empty() {
        Err(format!("{code}: {what} failed (SDK status {status})"))
    } else {
        Err(format!("{code}: {what} failed (SDK status {status}): {detail}"))
    }
}

unsafe fn take_buffer(mut buffer: AauthClientBuffer) -> Vec<u8> {
    let bytes = if buffer.size == 0 || buffer.data.is_null() {
        Vec::new()
    } else {
        unsafe { std::slice::from_raw_parts(buffer.data, buffer.size) }.to_vec()
    };
    unsafe { aauth_client_buffer_free(&mut buffer) };
    bytes
}

fn make_agent() -> Result<Agent, String> {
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
        return Err("no TLS root certificates could be loaded".to_string());
    }
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let tls = TlsConfig::builder()
        .provider(TlsProvider::Rustls)
        .root_certs(RootCerts::Specific(Arc::new(certs)))
        .unversioned_rustls_crypto_provider(provider)
        .build();
    let (proxy, proxy_mode) = configured_proxy()?;
    let _ = TRANSPORT_PROXY_MODE.set(proxy_mode.to_string());
    let config = Agent::config_builder()
        .http_status_as_error(false)
        // The SDK handles any Store redirect itself and updates cookies.
        .max_redirects(0)
        .max_redirects_will_error(false)
        .proxy(proxy)
        // Reuse recent TLS sessions across back-to-back Store requests
        // (e.g. subDownload -> FPS license) while retrying once on a fresh
        // connection if a local proxy or Apple edge closed an idle tunnel.
        .max_idle_connections(8)
        .max_idle_connections_per_host(4)
        .timeout_connect(Some(Duration::from_secs(15)))
        .timeout_global(Some(Duration::from_secs(45)))
        .tls_config(tls)
        .build();
    Ok(config.into())
}

fn make_fresh_agent() -> Result<Agent, String> {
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
        return Err("no TLS root certificates could be loaded".to_string());
    }
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let tls = TlsConfig::builder()
        .provider(TlsProvider::Rustls)
        .root_certs(RootCerts::Specific(Arc::new(certs)))
        .unversioned_rustls_crypto_provider(provider)
        .build();
    let (proxy, _) = configured_proxy()?;
    let config = Agent::config_builder()
        .http_status_as_error(false)
        .max_redirects(0)
        .max_redirects_will_error(false)
        .proxy(proxy)
        .max_idle_connections(0)
        .max_idle_connections_per_host(0)
        .timeout_connect(Some(Duration::from_secs(15)))
        .timeout_global(Some(Duration::from_secs(45)))
        .tls_config(tls)
        .build();
    Ok(config.into())
}

fn is_stale_pooled_connection_error(error: &ureq::Error) -> bool {
    match error {
        ureq::Error::Io(io) => matches!(
            io.kind(),
            ErrorKind::UnexpectedEof
                | ErrorKind::ConnectionReset
                | ErrorKind::ConnectionAborted
                | ErrorKind::BrokenPipe
        ),
        _ => false,
    }
}

/// Conservative, non-secret transport observability. Only an allow-listed
/// Apple hostname, a fixed stage word, and a numeric HTTP status are ever
/// recorded. URLs, paths, query strings, headers, bodies, account identifiers
/// and proxy credentials are intentionally excluded.
#[derive(Clone, Default)]
pub struct TransportTrace {
    pub requests: u64,
    pub success_http: u64,
    pub failures: u64,
    pub last_host: String,
    pub last_stage: String,
    pub last_http_status: Option<u16>,
    pub last_detail: String,
    pub last_elapsed_ms: u64,
    pub last_generation: u64,
}

static TRANSPORT_TRACE: OnceLock<Mutex<TransportTrace>> = OnceLock::new();
static TRANSPORT_PROXY_MODE: OnceLock<String> = OnceLock::new();

fn configured_proxy() -> Result<(Option<Proxy>, &'static str), String> {
    // Explicit operator override: CODA_APPLE_PROXY=direct disables proxy use.
    // Otherwise ureq's standard env order (ALL_PROXY / HTTPS_PROXY / HTTP_PROXY,
    // lowercase variants, NO_PROXY) is honored. Proxy URLs may carry
    // credentials, so they are never copied into errors, logs, or traces.
    if let Ok(explicit) = std::env::var("CODA_APPLE_PROXY") {
        let value = explicit.trim();
        if value.is_empty()
            || ["direct", "none", "off", "0"]
                .contains(&value.to_ascii_lowercase().as_str())
        {
            return Ok((None, "disabled_explicit"));
        }
        let normalized = if value.contains("://") {
            value.to_string()
        } else {
            format!("http://{value}")
        };
        let proxy = Proxy::new(&normalized)
            .map_err(|_| "network_error: invalid proxy configuration".to_string())?;
        return Ok((Some(proxy), "explicit_http_connect"));
    }
    if let Some(proxy) = Proxy::try_from_env() {
        return Ok((Some(proxy), "env_http_connect"));
    }
    Ok((None, "direct"))
}

/// Fixed label describing how the SDK transport chooses its proxy. Contains
/// no URL, credentials, or host address.
pub fn transport_proxy_mode() -> String {
    TRANSPORT_PROXY_MODE
        .get()
        .cloned()
        .unwrap_or_else(|| "uninitialized".to_string())
}

fn trace_slot() -> &'static Mutex<TransportTrace> {
    TRANSPORT_TRACE.get_or_init(|| Mutex::new(TransportTrace::default()))
}

/// Return a snapshot of the last SDK transport result. Safe to send to the
/// loopback Hub test shell: no account, URL, cookie, token, or body data can
/// enter this structure.
pub fn transport_trace_snapshot() -> TransportTrace {
    trace_slot().lock().map(|guard| guard.clone()).unwrap_or_default()
}

/// Reset per-attempt counters before a login attempt. This never erases the
/// last failure detail, so the Hub test shell can tell whether the request
/// actually reached Apple.
pub fn reset_transport_trace() {
    if let Ok(mut hops) = hops_slot().lock() {
        hops.clear();
    }
    if let Ok(mut guard) = trace_slot().lock() {
        guard.requests = 0;
        guard.success_http = 0;
        guard.failures = 0;
        guard.last_generation = guard.last_generation.wrapping_add(1);
    }
}

#[derive(Clone, Default, serde::Serialize)]
pub struct TransportHop {
    pub host: String,
    pub stage: String,
    pub http_status: Option<u16>,
    pub elapsed_ms: u64,
    pub ok: bool,
    pub request_method: String,
}
static TRANSPORT_HOPS: OnceLock<Mutex<Vec<TransportHop>>> = OnceLock::new();

fn hops_slot() -> &'static Mutex<Vec<TransportHop>> {
    TRANSPORT_HOPS.get_or_init(|| Mutex::new(Vec::new()))
}

fn record_hop(host: &str, stage: &str, status: Option<u16>, elapsed_ms: u64, method: &str) {
    if let Ok(mut hops) = hops_slot().lock() {
        if hops.len() < 64 {
            hops.push(TransportHop {
                host: sanitize_host(host),
                stage: stage.to_string(),
                http_status: status,
                elapsed_ms,
                ok: status.is_some(),
                request_method: method.to_string(),
            });
        }
    }
}

pub fn transport_hops_snapshot() -> Vec<TransportHop> {
    hops_slot().lock().map(|guard| guard.clone()).unwrap_or_default()
}

fn record_transport_result(
    host: &str,
    stage: &str,
    status: Option<u16>,
    detail: &str,
    elapsed_ms: u64,
) {
    record_hop(host, stage, status, elapsed_ms, "");
    let host = sanitize_host(host);
    if let Ok(mut guard) = trace_slot().lock() {
        guard.requests = guard.requests.saturating_add(1);
        if let Some(code) = status {
            guard.success_http = guard.success_http.saturating_add(1);
            guard.last_http_status = Some(code);
        } else {
            guard.failures = guard.failures.saturating_add(1);
            guard.last_http_status = None;
        }
        guard.last_host = host;
        guard.last_stage = stage.to_string();
        guard.last_detail = detail.to_string();
        guard.last_elapsed_ms = elapsed_ms;
        guard.last_generation = guard.last_generation.wrapping_add(1);
    }
}

/// Keep only a DNS name consisting of ASCII letters, digits, dots and hyphens.
/// Never allow a path, query, scheme, userinfo, brackets or other URL content.
fn sanitize_host(value: &str) -> String {
    let trimmed = value.trim().trim_end_matches('.');
    if trimmed.is_empty() || trimmed.len() > 253 {
        return "unknown".to_string();
    }
    if trimmed
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || byte == b'.' || byte == b'-')
    {
        trimmed.to_ascii_lowercase()
    } else {
        "unknown".to_string()
    }
}

fn allowed_trace_host(host: &str) -> bool {
    let host = sanitize_host(host);
    host == "apple.com"
        || host.ends_with(".apple.com")
        || host == "itunes.apple.com"
        || host.ends_with(".itunes.apple.com")
        || host.ends_with(".mzstatic.com")
}

/// Host-only extraction from the SDK request URL. Parsing is done manually to
/// ensure no userinfo, path or query is observed or copied into diagnostics.
fn host_from_https_url(url: &str) -> String {
    let Some(rest) = url.strip_prefix("https://") else {
        return "unknown".to_string();
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let host_port = authority.rsplit('@').next().unwrap_or(authority);
    let host = if host_port.starts_with('[') {
        host_port
            .split(']')
            .next()
            .unwrap_or("")
            .trim_start_matches('[')
    } else {
        host_port.split(':').next().unwrap_or(host_port)
    };
    sanitize_host(host)
}

fn classify_ureq_error(error: &ureq::Error) -> (&'static str, String) {
    use ureq::Error as E;
    match error {
        E::HostNotFound => ("dns", "host not found".to_string()),
        E::Timeout(timeout) => {
            let t = format!("{timeout:?}").to_ascii_lowercase();
            let stage = if t.contains("resolve") {
                "dns_timeout"
            } else if t.contains("connect") || t.contains("tls") {
                "connect_timeout"
            } else {
                "timeout"
            };
            (stage, "request timed out".to_string())
        }
        E::Rustls(e) => {
            let detail = format!("{e:?}");
            let stage = if detail.contains("UnknownIssuer")
                || detail.contains("BadSignature")
                || detail.contains("InvalidCertificate")
            {
                "tls_verify"
            } else {
                "tls"
            };
            let safe = if detail.contains("UnknownIssuer") {
                "unknown issuer"
            } else if detail.contains("BadSignature") {
                "bad signature"
            } else if detail.contains("CertificateExpired") {
                "expired certificate"
            } else if detail.contains("InvalidCertificate") {
                "invalid certificate"
            } else if detail.to_ascii_lowercase().contains("alert") {
                "tls alert"
            } else {
                "tls handshake failure"
            };
            (stage, safe.to_string())
        }
        E::Tls(message) => (
            "tls",
            if message.to_ascii_lowercase().contains("certificate") {
                "certificate verification failed".to_string()
            } else {
                "TLS handshake failed".to_string()
            },
        ),
        E::Io(io) => match io.kind() {
            ErrorKind::TimedOut | ErrorKind::WouldBlock => {
                ("timeout", "I/O timed out".to_string())
            }
            ErrorKind::ConnectionRefused => {
                ("connect", "connection refused".to_string())
            }
            ErrorKind::ConnectionReset | ErrorKind::ConnectionAborted => {
                ("connect", "connection reset".to_string())
            }
            ErrorKind::UnexpectedEof => {
                ("response_closed", "peer closed connection".to_string())
            }
            ErrorKind::NotFound => ("dns", "host not found".to_string()),
            _ => ("io", "I/O error".to_string()),
        },
        E::ConnectProxyFailed(_) => (
            "proxy_connect",
            "proxy CONNECT failed".to_string(),
        ),
        E::Protocol(_) => ("http", "HTTP protocol error".to_string()),
        E::Http(_) => ("http", "HTTP request error".to_string()),
        E::BodyStalled => ("timeout", "response body stalled".to_string()),
        E::BodyExceedsLimit(_) => ("http", "response body too large".to_string()),
        E::BadUri(_) => ("http", "invalid request URI".to_string()),
        _ => ("network", "transport error".to_string()),
    }
}

fn http_agent() -> Result<&'static Agent, String> {
    static AGENT: OnceLock<Result<Agent, String>> = OnceLock::new();
    match AGENT.get_or_init(make_agent) {
        Ok(agent) => Ok(agent),
        Err(error) => Err(error.clone()),
    }
}

unsafe fn alloc_response_buffer(data: &[u8]) -> Result<AauthClientBuffer, String> {
    if data.is_empty() {
        return Ok(AauthClientBuffer {
            data: ptr::null_mut(),
            size: 0,
        });
    }
    let mut buffer = AauthClientBuffer {
        data: ptr::null_mut(),
        size: 0,
    };
    let status = unsafe { aauth_client_buffer_alloc(data.len(), &mut buffer) };
    if status != 0 || buffer.data.is_null() || buffer.size != data.len() {
        return Err("SDK response buffer allocation failed".to_string());
    }
    unsafe { ptr::copy_nonoverlapping(data.as_ptr(), buffer.data, data.len()) };
    Ok(buffer)
}

unsafe fn transport_inner(
    request: *const AauthHttpRequest,
    response: *mut AauthHttpResponse,
) -> Result<(), String> {
    if request.is_null() || response.is_null() {
        return Err("null SDK transport request".to_string());
    }
    let req = unsafe { &*request };
    if req.url.is_null() || req.method.is_null() || req.headers_json.is_null() {
        return Err("incomplete SDK transport request".to_string());
    }
    let url = unsafe { CStr::from_ptr(req.url) }
        .to_str()
        .map_err(|_| "invalid request URL")?;
    let host = host_from_https_url(url);
    let trace_this = allowed_trace_host(&host);
    let started = Instant::now();
    if !url.starts_with("https://") {
        if trace_this {
            record_transport_result(&host, "rejected_scheme", None, "scheme rejected", 0);
        }
        return Err("SDK transport only permits HTTPS".to_string());
    }
    let method = unsafe { CStr::from_ptr(req.method) }
        .to_str()
        .map_err(|_| "invalid request method")?;
    let headers_text = unsafe { CStr::from_ptr(req.headers_json) }
        .to_str()
        .map_err(|_| "invalid request headers")?;
    let headers: serde_json::Map<String, Value> =
        serde_json::from_str(headers_text).map_err(|e| format!("invalid request headers JSON: {e}"))?;
    let body = if req.body_size == 0 || req.body.is_null() {
        Vec::new()
    } else {
        unsafe { std::slice::from_raw_parts(req.body, req.body_size) }.to_vec()
    };
    let agent = match http_agent() {
        Ok(agent) => agent,
        Err(message) => {
            if trace_this {
                record_transport_result(&host, "agent", None, "HTTP agent unavailable", started.elapsed().as_millis().min(999_999) as u64);
            }
            return Err(message);
        }
    };
    let build_outbound = || -> Result<ureq::http::Request<Vec<u8>>, String> {
        let mut builder = ureq::http::Request::builder()
            .method(method)
            .uri(url);
        for (name, value) in &headers {
            let Some(value) = value.as_str() else {
                continue;
            };
            builder = builder.header(name.as_str(), value);
        }
        builder
            .body(body.clone())
            .map_err(|e| format!("build Store request: {e}"))
    };
    let outbound = build_outbound()?;
    let run_result = match agent.run(outbound) {
        Ok(incoming) => Ok(incoming),
        Err(error) if is_stale_pooled_connection_error(&error) => {
            if let Ok(fresh_agent) = make_fresh_agent() {
                if let Ok(retry_req) = build_outbound() {
                    fresh_agent.run(retry_req)
                } else {
                    Err(error)
                }
            } else {
                Err(error)
            }
        }
        Err(error) => Err(error),
    };
    let mut incoming = match run_result {
        Ok(incoming) => {
            let status = incoming.status().as_u16();
            if trace_this {
                let elapsed_ms = started.elapsed().as_millis().min(999_999) as u64;
                record_hop(&host, "http_response", Some(status), elapsed_ms, method);
                record_transport_result(
                    &host,
                    "http_response",
                    Some(status),
                    "HTTP response received",
                    elapsed_ms,
                );
            }
            incoming
        }
        Err(error) => {
            let (stage, detail) = classify_ureq_error(&error);
            if trace_this {
                let elapsed_ms = started.elapsed().as_millis().min(999_999) as u64;
                record_hop(&host, stage, None, elapsed_ms, method);
                record_transport_result(&host, stage, None, &detail, elapsed_ms);
            }
            return Err(format!("Store transport: {error}"));
        }
    };
    let status = incoming.status().as_u16() as c_long;
    let mut response_headers: Vec<(String, String)> = Vec::new();
    for (name, value) in incoming.headers() {
        response_headers.push((
            name.as_str().to_string(),
            String::from_utf8_lossy(value.as_bytes()).to_string(),
        ));
    }
    let response_body = incoming
        .body_mut()
        .read_to_vec()
        .map_err(|e| {
            if trace_this {
                record_transport_result(
                    &host,
                    "body_read",
                    None,
                    "failed to read response body",
                    started.elapsed().as_millis().min(999_999) as u64,
                );
            }
            format!("read Store response: {e}")
        })?;
    let headers_bytes = serde_json::to_vec(&response_headers)
        .map_err(|e| format!("serialize Store response headers: {e}"))?;
    let body_buffer = unsafe { alloc_response_buffer(&response_body)? };
    unsafe {
        (*response).status = status;
        (*response).body = body_buffer;
    }
    let header_buffer = unsafe { alloc_response_buffer(&headers_bytes)? };
    unsafe {
        (*response).headers_json = header_buffer;
    }
    Ok(())
}

unsafe extern "C" fn transport_callback(
    _context: *mut c_void,
    request: *const AauthHttpRequest,
    response: *mut AauthHttpResponse,
) -> c_int {
    let result = catch_unwind(AssertUnwindSafe(|| unsafe {
        transport_inner(request, response)
    }));
    match result {
        Ok(Ok(())) => 0,
        _ => 1,
    }
}

struct TwoFactorContext {
    code: Option<Vec<u8>>,
    requested: bool,
}

/// Masked trusted phone number metadata returned by Apple's `secondaryAuth` endpoint.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct TrustedPhoneInfo {
    pub id: i64,
    #[serde(rename = "displayNumber")]
    pub display_number: String,
}

/// Requested 2FA delivery channel via GrandSlam (`gsa.apple.com`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TwoFactorChannel {
    Automatic,
    TrustedDevice,
    Sms,
}

/// Outcome of an official GrandSlam 2FA delivery request (push or SMS).
#[derive(Clone, Debug)]
pub struct TwoFactorDispatch {
    pub channel: &'static str,
    pub sent: bool,
    pub sms_only: bool,
    pub selected_phone_id: Option<i64>,
    pub selected_phone_display: Option<String>,
    pub phones: Vec<TrustedPhoneInfo>,
    pub detail_code: &'static str,
}

struct GsaTriggerContext {
    requested_phone_id: Option<i64>,
    selected_phone_id: Option<i64>,
    selected_phone_display: Option<String>,
    phones: Vec<TrustedPhoneInfo>,
    phone_callback_called: bool,
    code_requested: bool,
    delivery_http_status: Option<i64>,
    allows_trusted_device: Option<bool>,
}

fn parse_trusted_phones_json(raw: &str) -> (Vec<TrustedPhoneInfo>, Option<i64>, Option<bool>) {
    let Ok(Value::Array(items)) = serde_json::from_str::<Value>(raw) else {
        return (Vec::new(), None, None);
    };
    let mut phones = Vec::new();
    let mut delivery_http_status = None;
    let mut allows_trusted_device = None;
    for item in items.into_iter().take(32) {
        let Some(obj) = item.as_object() else { continue };
        if let Some(status) = obj.get("sms_delivery_status").and_then(Value::as_i64) {
            if status > 0 && delivery_http_status.is_none() {
                delivery_http_status = Some(status);
            }
        }
        if let Some(allowed) = obj.get("allows_trusted_device").and_then(Value::as_bool) {
            allows_trusted_device = Some(allowed);
        }
        let Some(id) = obj.get("id").and_then(Value::as_i64).filter(|&v| v > 0) else {
            continue;
        };
        if phones.iter().any(|p: &TrustedPhoneInfo| p.id == id) {
            continue;
        }
        let display = obj
            .get("display_number")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| {
                s.chars()
                    .filter(|c| !c.is_control())
                    .take(64)
                    .collect::<String>()
            })
            .unwrap_or_else(|| format!("受信任手机号 #{id}"));
        phones.push(TrustedPhoneInfo {
            id,
            display_number: display,
        });
    }
    (phones, delivery_http_status, allows_trusted_device)
}

unsafe extern "C" fn gsa_phone_selection_callback(
    context: *mut c_void,
    phones_json: *const c_char,
    selected: *mut i64,
) -> c_int {
    let result = catch_unwind(AssertUnwindSafe(|| {
        if context.is_null() || phones_json.is_null() || selected.is_null() {
            return -1;
        }
        let ctx = unsafe { &mut *(context as *mut GsaTriggerContext) };
        let Ok(raw) = unsafe { CStr::from_ptr(phones_json) }.to_str() else {
            return -1;
        };
        let (phones, delivery_status, allows_trusted) = parse_trusted_phones_json(raw);
        if !phones.is_empty() {
            ctx.phones = phones;
        }
        if let Some(allowed) = allows_trusted {
            ctx.allows_trusted_device = Some(allowed);
        }
        if let Some(http_status) = delivery_status {
            ctx.delivery_http_status = Some(http_status);
            return -1;
        }
        let chosen = ctx
            .requested_phone_id
            .and_then(|req_id| ctx.phones.iter().find(|p| p.id == req_id))
            .or_else(|| ctx.phones.first())
            .cloned();
        let Some(chosen) = chosen else {
            return -1;
        };
        ctx.phone_callback_called = true;
        ctx.selected_phone_id = Some(chosen.id);
        ctx.selected_phone_display = Some(chosen.display_number);
        unsafe { *selected = chosen.id };
        0
    }));
    result.unwrap_or(-1)
}

unsafe extern "C" fn gsa_code_cancel_callback(
    context: *mut c_void,
    _output: *mut c_char,
    _capacity: usize,
    _written: *mut usize,
) -> c_int {
    let result = catch_unwind(AssertUnwindSafe(|| {
        if context.is_null() {
            return -1;
        }
        let ctx = unsafe { &mut *(context as *mut GsaTriggerContext) };
        ctx.code_requested = true;
        -1
    }));
    result.unwrap_or(-1)
}

unsafe extern "C" fn two_factor_callback(
    context: *mut c_void,
    output: *mut c_char,
    capacity: usize,
    written: *mut usize,
) -> c_int {
    let result = catch_unwind(AssertUnwindSafe(|| {
        if context.is_null() || output.is_null() || written.is_null() {
            return -1;
        }
        let ctx = unsafe { &mut *(context as *mut TwoFactorContext) };
        let Some(code) = ctx.code.as_ref() else {
            // The SDK calls this callback when Apple requests a fresh
            // verification code. Remember that Apple reached the 2FA step,
            // then cancel this synchronous attempt; the host persists the
            // updated state and asks the user for the six-digit code.
            ctx.requested = true;
            return -1;
        };
        if code.len() > capacity {
            return -1;
        }
        unsafe {
            ptr::copy_nonoverlapping(code.as_ptr(), output as *mut u8, code.len());
            *written = code.len();
        }
        0
    }));
    result.unwrap_or(-1)
}

fn checked_cstring(value: &str, label: &str) -> Result<CString, String> {
    CString::new(value).map_err(|_| format!("{label} contains a NUL character"))
}

fn parse_json_buffer(bytes: Vec<u8>, what: &str) -> Result<Value, String> {
    serde_json::from_slice(&bytes).map_err(|e| format!("{what} returned invalid JSON: {e}"))
}

/// An in-memory Apple Account client. `snapshot` may be a state file produced
/// by earlier operations. No plaintext account state is accepted from the
/// network; callers decide where to persist it.
pub struct AppleAuthClient {
    handle: *mut c_void,
}

// SAFETY: `AppleAuthClient` owns its underlying C++ client handle exclusively
// and exposes no aliased interior pointers; callers storing it in a global
// cache guard all access with a `Mutex`.
unsafe impl Send for AppleAuthClient {}

/// Derived Store playback identity. No field may be formatted into logs.
#[derive(Clone)]
pub struct StorePlaybackIdentity {
    pub guid: String,
    pub dsid: u64,
    pub machine_id: [u8; 18],
    pub profile_data: [u8; 60],
}

impl std::fmt::Debug for StorePlaybackIdentity {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("StorePlaybackIdentity")
            .field("guid", &"<redacted>")
            .field("dsid", &"<redacted>")
            .finish()
    }
}

impl Drop for AppleAuthClient {
    fn drop(&mut self) {
        if !self.handle.is_null() {
            unsafe { aauth_client_free(self.handle) };
            self.handle = ptr::null_mut();
        }
    }
}

impl AppleAuthClient {
    /// Create an in-memory Android Music Store client, optionally restoring a
    /// previous SDK state snapshot.
    pub fn open(snapshot: Option<&[u8]>) -> Result<Self, String> {
        let mut options = AauthClientOptions {
            transport: Some(transport_callback),
            observer: None,
            clock: None,
            context: ptr::null_mut(),
        };
        let config = AauthClientConfig {
            directory: ptr::null(),
            options: &mut options,
            platform: PLATFORM_ANDROID,
            mac_device: ptr::null(),
            iphone_device: ptr::null(),
            serial_number: ptr::null(),
            headers: ptr::null(),
            headers_json: ptr::null(),
            state: snapshot.map_or(ptr::null(), |s| s.as_ptr()),
            state_size: snapshot.map_or(0, |s| s.len()),
        };
        if config.state_size > MAX_STATE_BYTES {
            return Err("Apple Account state snapshot is too large".to_string());
        }
        let mut handle: *mut c_void = ptr::null_mut();
        let status = unsafe { aauth_client_create(&config, &mut handle) };
        check(status, "create Apple Account client")?;
        if handle.is_null() {
            return Err("create Apple Account client returned no handle".to_string());
        }
        Ok(Self { handle })
    }

    /// Serialize the full SDK state (identity, ADI/profile and session records)
    /// for private persistence by the embedding host.
    pub fn snapshot(&self) -> Result<Vec<u8>, String> {
        let mut buffer = AauthClientBuffer {
            data: ptr::null_mut(),
            size: 0,
        };
        let status = unsafe { aauth_client_state(self.handle, &mut buffer) };
        check(status, "serialize Apple Account state")?;
        Ok(unsafe { take_buffer(buffer) })
    }

    fn session_data(&self) -> Result<Vec<u8>, String> {
        let mut buffer = AauthClientBuffer {
            data: ptr::null_mut(),
            size: 0,
        };
        let status = unsafe { aauth_client_session_data(self.handle, SESSION_STORE, &mut buffer) };
        check(status, "read Store session data")?;
        Ok(unsafe { take_buffer(buffer) })
    }

    fn set_session_data(&self, data: &[u8]) -> Result<(), String> {
        let status = unsafe {
            aauth_client_set_session_data(self.handle, SESSION_STORE, data.as_ptr(), data.len())
        };
        check(status, "save Store session data")
    }

    /// Read session metadata (account ID, storefront, GUID, user agent, protocol).
    pub fn store_session_info(&self) -> Result<Value, String> {
        let plist = self.session_data()?;
        if plist.is_empty() {
            return Err("login_required: no saved Apple Store session".to_string());
        }
        let mut session: *mut c_void = ptr::null_mut();
        let status = unsafe {
            aauth_store_session_from_plist(plist.as_ptr(), plist.len(), &mut session)
        };
        check(status, "restore Store session")?;
        if session.is_null() {
            return Err("restore Store session returned no handle".to_string());
        }
        let mut out = AauthClientBuffer {
            data: ptr::null_mut(),
            size: 0,
        };
        let result = (|| -> Result<Value, String> {
            let st = unsafe { aauth_store_session_info(session, &mut out) };
            check(st, "read Store session info")?;
            parse_json_buffer(unsafe { take_buffer(out) }, "Store session info")
        })();
        unsafe { aauth_store_session_free(session) };
        result
    }

    /// Read Apple Store session headers (including cookies) for an account HTTPS URL.
    pub fn store_session_headers(&self, url: &str) -> Result<Value, String> {
        let plist = self.session_data()?;
        if plist.is_empty() {
            return Err("login_required: no saved Apple Store session".to_string());
        }
        let url_c = checked_cstring(url, "Store URL")?;
        let mut session: *mut c_void = ptr::null_mut();
        let status = unsafe {
            aauth_store_session_from_plist(plist.as_ptr(), plist.len(), &mut session)
        };
        check(status, "restore Store session")?;
        if session.is_null() {
            return Err("restore Store session returned no handle".to_string());
        }
        let mut out = AauthClientBuffer {
            data: ptr::null_mut(),
            size: 0,
        };
        let result = (|| -> Result<Value, String> {
            let st = unsafe { aauth_store_session_headers(session, url_c.as_ptr(), &mut out) };
            check(st, "read Store session headers")?;
            parse_json_buffer(unsafe { take_buffer(out) }, "Store session headers")
        })();
        unsafe { aauth_store_session_free(session) };
        result
    }

    /// Return the SDK's feature JSON.
    pub fn features(&self) -> Result<Value, String> {
        let mut buffer = AauthClientBuffer {
            data: ptr::null_mut(),
            size: 0,
        };
        let status = unsafe { aauth_client_features(&mut buffer) };
        check(status, "read Apple Account features")?;
        parse_json_buffer(unsafe { take_buffer(buffer) }, "features")
    }

    /// Read the Store/AMD headers used by playlist licensing and playback proofs.
    pub fn store_headers(&self) -> Result<Value, String> {
        let mut buffer = AauthClientBuffer {
            data: ptr::null_mut(),
            size: 0,
        };
        let status = unsafe { aauth_client_store_headers(self.handle, &mut buffer) };
        check(status, "read Store headers")?;
        parse_json_buffer(unsafe { take_buffer(buffer) }, "store headers")
    }

    /// Build the NUL-terminated Store `authenticateAccount` password buffer.
    /// When a 6-digit 2FA code is already available (such as during
    /// `store_login_verify`), append it directly to the password so
    /// `StoreClient::login` submits `password + code` on its very first
    /// `authenticateAccount` POST instead of sending a bare-password
    /// `attempt="1"` request first (which would trigger a duplicate 2FA push
    /// on the user's trusted Apple devices).
    pub(crate) fn build_store_login_password_bytes(
        password: &str,
        two_factor_code: Option<&str>,
    ) -> Result<(Vec<u8>, bool), String> {
        if password.as_bytes().contains(&0) {
            return Err("Apple Account password contains a NUL character".to_string());
        }
        let clean_code = two_factor_code.map(str::trim).filter(|c| !c.is_empty());
        if let Some(code_str) = clean_code {
            if code_str.as_bytes().contains(&0) {
                return Err("Apple two-factor code contains a NUL character".to_string());
            }
        }
        let mut password_bytes =
            Vec::with_capacity(password.len() + clean_code.map_or(0, str::len) + 1);
        password_bytes.extend_from_slice(password.as_bytes());
        if let Some(code_str) = clean_code {
            password_bytes.extend_from_slice(code_str.as_bytes());
        }
        password_bytes.push(0);
        Ok((password_bytes, clean_code.is_some()))
    }

    /// Sign in with Apple Account credentials and persist the Store session
    /// into this client's in-memory state. Returns the SDK session info.
    pub fn login(
        &self,
        email: &str,
        password: &str,
        two_factor_code: Option<&str>,
    ) -> Result<Value, String> {
        let email_c = checked_cstring(email.trim(), "Apple Account email")?;
        let (mut password_bytes, had_code) =
            Self::build_store_login_password_bytes(password, two_factor_code)?;
        let mut ctx = TwoFactorContext {
            code: None,
            requested: false,
        };
        let mut session: *mut c_void = ptr::null_mut();
        // Android Music Store authentication needs its own provisioned Store
        // ADI/SAP state, independent of the account GrandSlam profile.
        check(
            unsafe { aauth_client_store_provision(self.handle) },
            "provision Apple Store device",
        )?;
        let status = unsafe {
            aauth_client_android_music_store_login(
                self.handle,
                email_c.as_ptr(),
                password_bytes.as_ptr() as *const c_char,
                Some(two_factor_callback),
                &mut ctx as *mut TwoFactorContext as *mut c_void,
                &mut session,
            )
        };
        // Best-effort scrub of password/code copies on every exit path.
        password_bytes.fill(0);
        let requested_code = ctx.requested;
        if status != 0 && requested_code {
            if !had_code {
                return Err("two_factor_required: Apple requested a verification code".to_string());
            }
            return Err("login_failed: Apple rejected the verification code".to_string());
        }
        if let Err(error) = check(status, "Apple Store login") {
            // A rejected password/code is a login failure, not a missing
            // stored session. Map authentication failures accordingly.
            if error.starts_with("login_required:") {
                return Err(error.replacen("login_required:", "login_failed:", 1));
            }
            return Err(error);
        }
        if session.is_null() {
            return Err("Apple Store login returned no session".to_string());
        }
        let result = (|| -> Result<Value, String> {
            let mut plist_buf = AauthClientBuffer {
                data: ptr::null_mut(),
                size: 0,
            };
            let session_plist = unsafe {
                let st = aauth_store_session_plist(session, &mut plist_buf);
                check(st, "serialize Store session")?;
                take_buffer(plist_buf)
            };
            if session_plist.is_empty() {
                return Err("Apple Store login produced an empty session".to_string());
            }
            self.set_session_data(&session_plist)?;
            let mut info_buf = AauthClientBuffer {
                data: ptr::null_mut(),
                size: 0,
            };
            let info = unsafe {
                let st = aauth_store_session_info(session, &mut info_buf);
                if st == 0 {
                    parse_json_buffer(take_buffer(info_buf), "Store session info").ok()
                } else {
                    None
                }
            };
            Ok(info.unwrap_or_else(|| json!({"ok": true})))
        })();
        unsafe { aauth_store_session_free(session) };
        result
    }

    /// Trigger official Apple 2FA verification delivery through GrandSlam (`gsa.apple.com`):
    /// - `TrustedDevice`: sends/resends the 6-digit push popup to trusted Apple devices.
    /// - `Sms`: queries `secondaryAuth` for masked trusted phone numbers and dispatches SMS.
    /// - `Automatic`: follows Apple's account state (`requires_two_factor` vs `requires_sms`).
    ///
    /// Cancels synchronously at the code-entry callback after delivery is confirmed, so no
    /// single-use verification code is consumed before `StoreClient::login` verifies it.
    pub fn trigger_two_factor(
        &self,
        email: &str,
        password: &str,
        channel: TwoFactorChannel,
        phone_id: Option<i64>,
    ) -> Result<TwoFactorDispatch, String> {
        let email_c = checked_cstring(email.trim(), "Apple Account email")?;
        if password.as_bytes().contains(&0) {
            return Err("Apple Account password contains a NUL character".to_string());
        }
        let mut password_bytes = Vec::with_capacity(password.len() + 1);
        password_bytes.extend_from_slice(password.as_bytes());
        password_bytes.push(0);

        check(
            unsafe { aauth_client_provision(self.handle) },
            "provision Apple Account device",
        )?;

        let mut ctx = GsaTriggerContext {
            requested_phone_id: phone_id.filter(|&id| id > 0),
            selected_phone_id: None,
            selected_phone_display: None,
            phones: Vec::new(),
            phone_callback_called: false,
            code_requested: false,
            delivery_http_status: None,
            allows_trusted_device: None,
        };
        let method = match channel {
            TwoFactorChannel::Automatic => VERIFY_AUTOMATIC,
            TwoFactorChannel::TrustedDevice => VERIFY_TRUSTED_DEVICE,
            TwoFactorChannel::Sms => VERIFY_SMS,
        };
        // Always pass phone_number_id = 0 and pick inside gsa_phone_selection_callback so
        // `GET secondaryAuth` always runs and returns the full masked phone list + display labels.
        let options = AauthVerificationOptions {
            method,
            phone_number_id: 0,
            code: Some(gsa_code_cancel_callback),
            select_phone: Some(gsa_phone_selection_callback),
            context: &mut ctx as *mut GsaTriggerContext as *mut c_void,
        };
        let mut account_session: *mut c_void = ptr::null_mut();
        let status = unsafe {
            aauth_client_login_ex(
                self.handle,
                email_c.as_ptr(),
                password_bytes.as_ptr() as *const c_char,
                &options,
                LOGIN_RECOVER_SMS_DELIVERY,
                &mut account_session,
            )
        };
        password_bytes.fill(0);
        if !account_session.is_null() {
            unsafe { aauth_account_session_free(account_session) };
        }
        if ctx.code_requested {
            let actual_channel = if ctx.phone_callback_called || channel == TwoFactorChannel::Sms {
                "sms"
            } else {
                "trusted_device"
            };
            let sms_only = (channel == TwoFactorChannel::Automatic && actual_channel == "sms")
                || ctx.allows_trusted_device == Some(false);
            return Ok(TwoFactorDispatch {
                channel: actual_channel,
                sent: true,
                sms_only,
                selected_phone_id: ctx.selected_phone_id,
                selected_phone_display: ctx.selected_phone_display,
                phones: ctx.phones,
                detail_code: "sent",
            });
        }
        if status == 0 {
            return Ok(TwoFactorDispatch {
                channel: "trusted_device",
                sent: false,
                sms_only: false,
                selected_phone_id: None,
                selected_phone_display: None,
                phones: Vec::new(),
                detail_code: "not_required",
            });
        }
        if let Some(http_status) = ctx.delivery_http_status {
            if http_status == 423 || http_status == 429 {
                return Err("rate_limited: Apple 暂时限制了短信发送频率，请稍后再试".to_string());
            }
            return Err("delivery_failed: Apple 短信服务暂时无法发送验证码，请稍后重试".to_string());
        }
        let detail = last_sdk_error();
        let detail_lower = detail.to_ascii_lowercase();
        if detail_lower.contains("http 423") || detail_lower.contains("http 429") {
            return Err("rate_limited: Apple 暂时限制了验证码发送频率，请稍后再试".to_string());
        }
        if detail_lower.contains("requires sms verification") {
            return Err("sms_required: 该 Apple 账号仅支持手机短信验证".to_string());
        }
        if detail_lower.contains("no trusted sms phone numbers") {
            return Err("sms_unavailable: 当前 Apple 账号未绑定可用的受信任手机号".to_string());
        }
        if status == 4 {
            return Err("network_error: 连接 Apple 验证服务失败，请检查网络后重试".to_string());
        }
        Err("delivery_failed: 暂时无法触发 Apple 验证码发送，请稍后重试".to_string())
    }

    /// Issue a signed Store/Play HTTPS request using the saved Store session.
    /// The response JSON contains `status`, base64 `body`, and `headers`.
    /// Returns `(response_json, persistable_state_snapshot)`.
    pub fn store_request(
        &self,
        url: &str,
        method: &str,
        headers: &[(String, String)],
        body: &[u8],
    ) -> Result<(Value, Vec<u8>), String> {
        self.store_request_with_snapshot(url, method, headers, body, true)
    }

    /// Issue a signed Store/Play HTTPS request, optionally skipping the costly
    /// full-state `snapshot()` serialization when the caller does not need it.
    pub fn store_request_with_snapshot(
        &self,
        url: &str,
        method: &str,
        headers: &[(String, String)],
        body: &[u8],
        capture_snapshot: bool,
    ) -> Result<(Value, Vec<u8>), String> {
        let session_plist = self.session_data()?;
        if session_plist.is_empty() {
            return Err("login_required: no saved Apple Store session".to_string());
        }
        let url_c = checked_cstring(url, "Store URL")?;
        let method_c = checked_cstring(&method.to_ascii_uppercase(), "Store method")?;
        let mut headers_map = serde_json::Map::new();
        for (name, value) in headers {
            headers_map.insert(name.clone(), Value::String(value.clone()));
        }
        let headers_json = serde_json::to_vec(&headers_map)
            .map_err(|e| format!("serialize request headers: {e}"))?;
        let headers_c = checked_cstring(
            std::str::from_utf8(&headers_json).map_err(|_| "request headers are not UTF-8")?,
            "Store request headers",
        )?;
        let mut session: *mut c_void = ptr::null_mut();
        let status = unsafe {
            aauth_store_session_from_plist(session_plist.as_ptr(), session_plist.len(), &mut session)
        };
        check(status, "restore Store session")?;
        if session.is_null() {
            return Err("restore Store session returned no handle".to_string());
        }
        let request = AauthHttpRequest {
            url: url_c.as_ptr(),
            method: method_c.as_ptr(),
            headers_json: headers_c.as_ptr(),
            body: body.as_ptr(),
            body_size: body.len(),
        };
        let mut out_buf = AauthClientBuffer {
            data: ptr::null_mut(),
            size: 0,
        };
        let result = (|| -> Result<(Value, Vec<u8>), String> {
            let st = unsafe {
                aauth_client_store_request(self.handle, session, &request, &mut out_buf)
            };
            check(st, "signed Store request")?;
            let text = unsafe { take_buffer(out_buf) };
            let value = parse_json_buffer(text, "Store response")?;
            // Persist cookies updated by the SDK into the client snapshot.
            let mut updated_buf = AauthClientBuffer {
                data: ptr::null_mut(),
                size: 0,
            };
            let st = unsafe { aauth_store_session_plist(session, &mut updated_buf) };
            if st == 0 {
                let updated = unsafe { take_buffer(updated_buf) };
                if !updated.is_empty() {
                    let _ = self.set_session_data(&updated);
                }
            }
            let snapshot = if capture_snapshot {
                self.snapshot()?
            } else {
                Vec::new()
            };
            Ok((value, snapshot))
        })();
        unsafe { aauth_store_session_free(session) };
        result
    }

    /// Derive the playback GUID, DSID and 60-byte AMD-M profile used by
    /// `subPlaybackDispatch` and Store FPS proofs from the authenticated SDK state.
    pub fn playback_identity(&self) -> Result<StorePlaybackIdentity, String> {
        use sha2::{Digest, Sha256};

        // Provision the Store profile lazily and fetch fresh AMD-M headers.
        let headers = self.store_headers()?;
        let info = self.store_session_info()?;
        let session_guid = info
            .get("guid")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| "saved Store session has no device GUID".to_string())?;
        let account_id = match info.get("account_id") {
            Some(Value::String(value)) => value.clone(),
            Some(Value::Number(value)) => value.to_string(),
            _ => return Err("saved Store session has no account ID".to_string()),
        };
        let dsid = account_id
            .trim()
            .parse::<u64>()
            .ok()
            .filter(|value| *value > 0)
            .ok_or_else(|| "saved Store account ID is not a positive integer".to_string())?;
        let snapshot = self.snapshot()?;
        let state: Value =
            serde_json::from_slice(&snapshot).map_err(|e| format!("Apple Account state is invalid: {e}"))?;
        let files = state
            .get("files")
            .and_then(Value::as_object)
            .ok_or_else(|| "Apple Account state has no files".to_string())?;
        if !files.contains_key("store/adi.pb") {
            return Err("Apple Store device profile is missing from the account state".to_string());
        }
        let identity_text = files
            .get("store/identity.json")
            .and_then(Value::as_str)
            .ok_or_else(|| "Apple Store identity is missing from the account state".to_string())?;
        let identity_bytes = base64::engine::general_purpose::STANDARD
            .decode(identity_text)
            .map_err(|_| "Apple Store identity is not valid base64".to_string())?;
        let identity: Value = serde_json::from_slice(&identity_bytes)
            .map_err(|_| "Apple Store identity is not valid JSON".to_string())?;
        if identity.get("version").and_then(Value::as_u64) != Some(1) {
            return Err("Apple Store identity has an unsupported version".to_string());
        }
        let store_guid = identity
            .get("guid")
            .and_then(Value::as_str)
            .ok_or_else(|| "Apple Store identity has no GUID".to_string())?;
        if store_guid != session_guid {
            return Err("Apple Store identity belongs to another device".to_string());
        }
        let hardware_hex = identity
            .get("hardware_hash")
            .and_then(Value::as_str)
            .ok_or_else(|| "Apple Store identity has no hardware binding".to_string())?;
        let hardware = hex::decode(hardware_hex)
            .map_err(|_| "Apple Store hardware binding is not valid hex".to_string())?;
        if hardware.len() != 20 {
            return Err("Apple Store hardware binding has an invalid length".to_string());
        }
        let mut hasher = Sha256::new();
        hasher.update(b"gamdl:store-playback:v1\0");
        hasher.update(&hardware);
        let digest = hasher.finalize();
        let mut machine_id = [0u8; 18];
        machine_id.copy_from_slice(&digest[..18]);
        let guid = format!(
            "{}.{}.{}.{}.{}.{}",
            hex::encode(machine_id),
            "00000000000000",
            "00000000000000",
            "00000000000000",
            "00000000000000",
            "00000000000000"
        );
        let amd_m = headers
            .get("X-Apple-AMD-M")
            .and_then(Value::as_str)
            .ok_or_else(|| "Store headers have no X-Apple-AMD-M profile".to_string())?;
        let profile = base64::engine::general_purpose::STANDARD
            .decode(amd_m.trim())
            .map_err(|_| "Store X-Apple-AMD-M is not valid base64".to_string())?;
        let profile_data: [u8; 60] = profile
            .try_into()
            .map_err(|_| "Store X-Apple-AMD-M has an invalid length".to_string())?;
        Ok(StorePlaybackIdentity {
            guid,
            dsid,
            machine_id,
            profile_data,
        })
    }

    /// Build a Store playback sync proof using an already-derived identity to
    /// avoid repeatedly serializing the full SDK state snapshot.
    pub fn playback_proof_with_identity(
        &self,
        identity: &StorePlaybackIdentity,
        sync_type: u32,
    ) -> Result<(String, String), String> {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|_| "system clock is before the Unix epoch".to_string())?
            .as_secs();
        let proof = crate::store_playback_proof(
            identity.dsid,
            &identity.machine_id,
            &identity.profile_data,
            sync_type,
            now,
        )
        .map_err(str::to_string)?;
        Ok((
            identity.guid.clone(),
            base64::engine::general_purpose::STANDARD.encode(proof),
        ))
    }

    /// Build a Store playback sync proof (sync type 302 dispatch / 308 lease).
    /// Returns `(playback_guid, base64_proof)`.
    pub fn playback_proof(&self, sync_type: u32) -> Result<(String, String), String> {
        let identity = self.playback_identity()?;
        self.playback_proof_with_identity(&identity, sync_type)
    }
}

/// Decode the base64 body of a signed Store response into raw bytes.
pub fn decode_store_body(reply: &Value) -> Result<Vec<u8>, String> {
    let encoded = reply
        .get("body")
        .and_then(Value::as_str)
        .ok_or_else(|| "Store response did not carry a body".to_string())?;
    base64::engine::general_purpose::STANDARD
        .decode(encoded)
        .map_err(|e| format!("Store response body is not valid base64: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn in_memory_client_creates_and_emits_state_snapshot() {
        let client = AppleAuthClient::open(None).expect("SDK client create");
        let snapshot = client.snapshot().expect("state snapshot");
        assert!(snapshot.starts_with(b"{\"files\"") || snapshot.starts_with(b"{\"kind\""));
        let features = client.features().expect("feature flags");
        assert_eq!(features.get("store_protocols"), Some(&Value::Bool(true)));
        // A snapshot round-trips into a second in-memory client.
        let restored = AppleAuthClient::open(Some(&snapshot)).expect("state restore");
        let second = restored.snapshot().expect("restored snapshot");
        assert!(second.starts_with(b"{\"kind\"") || second.starts_with(b"{\"files\""));
    }

    #[test]
    fn store_playback_proof_wire_shape_is_stable() {
        let packet = crate::store_playback_proof(12345, &[b'M'; 18], &[b'P'; 60], 302, 1700000000)
            .expect("proof");
        assert_eq!(packet.len(), 708);
        assert_eq!(&packet[..4], &[4, 2, 0, 1]);
    }

    #[test]
    fn store_login_appends_two_factor_code_directly_to_avoid_duplicate_prompt() {
        let (bare, had_code) =
            AppleAuthClient::build_store_login_password_bytes("secret-pw", None).unwrap();
        assert!(!had_code);
        assert_eq!(bare, b"secret-pw\0");

        let (blank, had_blank) =
            AppleAuthClient::build_store_login_password_bytes("secret-pw", Some("   ")).unwrap();
        assert!(!had_blank);
        assert_eq!(blank, b"secret-pw\0");

        let (combined, had_combined) =
            AppleAuthClient::build_store_login_password_bytes("secret-pw", Some(" 123456 "))
                .unwrap();
        assert!(had_combined);
        assert_eq!(combined, b"secret-pw123456\0");

        assert!(AppleAuthClient::build_store_login_password_bytes("bad\0pw", None).is_err());
        assert!(
            AppleAuthClient::build_store_login_password_bytes("secret-pw", Some("12\0345")).is_err()
        );

        // When callback receives no pre-supplied code, it cancels synchronously and marks requested=true.
        let mut ctx = TwoFactorContext {
            code: None,
            requested: false,
        };
        let mut buf = [0i8; 16];
        let mut written = 99usize;
        let rc = unsafe {
            two_factor_callback(
                &mut ctx as *mut TwoFactorContext as *mut c_void,
                buf.as_mut_ptr(),
                buf.len(),
                &mut written,
            )
        };
        assert_eq!(rc, -1);
        assert!(ctx.requested);
        assert_eq!(written, 99);
    }
}
