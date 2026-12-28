#include "client/client_internal.hpp"
#include <apple_auth/detail/apple_root_certificates.hpp>

#include <array>
#include <curl/curl.h>
#include <fstream>
#include <memory>
#include <mutex>
#ifdef _WIN32
#ifndef NOMINMAX
#define NOMINMAX
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <wincrypt.h>
#include <windows.h>
#endif
namespace apple_auth::netdetail {
std::int64_t http_date(const std::string& value) {
    return static_cast<std::int64_t>(curl_getdate(value.c_str(), nullptr));
}

namespace {
struct CertificateFile {
    Path path;
    CertificateFile() = default;
    CertificateFile(const CertificateFile&) = delete;
    CertificateFile& operator=(const CertificateFile&) = delete;

    ~CertificateFile() {
        std::error_code ignored;
        if (!path.empty()) {
            std::filesystem::remove(path, ignored);
        }
    }
};

#ifdef _WIN32
void append_certificate(std::string& bundle, ByteView der) {
    const auto encoded = base64(der);
    bundle += "-----BEGIN CERTIFICATE-----\n";
    for (std::size_t offset = 0; offset < encoded.size(); offset += 64) {
        bundle += encoded.substr(offset, 64) + "\n";
    }
    bundle += "-----END CERTIFICATE-----\n";
}
#endif

std::string build_trust_bundle(CURL* handle) {
    std::string bundle(apple_root_certificates);
    // Preserve curl's configured system roots alongside Apple's private CA.
    char* path = nullptr;
    if (curl_easy_getinfo(handle, CURLINFO_CAINFO, &path) == CURLE_OK && path) {
        std::ifstream input(path, std::ios::binary);
        bundle.append(std::istreambuf_iterator<char>(input), std::istreambuf_iterator<char>());
    }
#ifdef _WIN32
    // An explicit CA bundle replaces Schannel's default store. Include the OS
    // roots as well so Store endpoints using public CAs keep their normal trust.
    const auto store = CertOpenSystemStoreW(0, L"ROOT");
    require(store != nullptr, "Cannot open Windows root certificate store");

    struct StoreOwner {
        HCERTSTORE value;
        PCCERT_CONTEXT current = nullptr;

        ~StoreOwner() {
            if (current) {
                CertFreeCertificateContext(current);
            }
            CertCloseStore(value, 0);
        }
    } owner{store};

    while ((owner.current = CertEnumCertificatesInStore(store, owner.current)) != nullptr) {
        append_certificate(bundle,
                           ByteView(owner.current->pbCertEncoded, owner.current->cbCertEncoded));
    }
#endif
    return bundle;
}

const std::string& trust_bundle(CURL* handle) {
    // OS roots and the default CA file are snapshotted once per process.
    // Function-local static initialization also serializes concurrent first use.
    static const std::string bundle = build_trust_bundle(handle);
    return bundle;
}

struct CurlTransport {
    std::mutex mutex;
    std::optional<CertificateFile> certificate_file;
    std::unique_ptr<CURL, decltype(&curl_easy_cleanup)> handle{nullptr, curl_easy_cleanup};

    HttpResponse perform(const HttpRequest& request);
};

HttpResponse CurlTransport::perform(const HttpRequest& request) {
    const auto& url = request.url;
    const auto& body = request.body;
    const auto& headers = request.headers;
    const auto& method = request.method;
    require(url.starts_with("https://"), "Only HTTPS is supported");
    static const int initialized = []() {
        require(curl_global_init(CURL_GLOBAL_DEFAULT) == CURLE_OK, "Cannot initialize HTTP");
        return 1;
    }();
    (void)initialized;
    // Copies of the Transport share a handle, but never perform on it concurrently.
    const std::lock_guard lock(mutex);
    if (!handle) {
        handle.reset(curl_easy_init());
        require(bool(handle), "Cannot create HTTP transport");
    }
    struct ResetOptions {
        CURL* handle;
        ~ResetOptions() {
            // Drop request pointers, headers and bodies on success and exceptions.
            // curl retains live connections, DNS and TLS session caches.
            curl_easy_reset(handle);
        }
    } reset{handle.get()};
    std::array<char, CURL_ERROR_SIZE> error_buffer{};
    std::unique_ptr<curl_slist, decltype(&curl_slist_free_all)> list(nullptr, curl_slist_free_all);
    for (const auto& [k, v] : headers) {
        require(k.find_first_of("\r\n:") == std::string::npos &&
                    v.find_first_of("\r\n") == std::string::npos,
                "Invalid HTTP header");
        auto* updated = curl_slist_append(list.get(), (k + ": " + v).c_str());
        require(updated != nullptr, "Cannot allocate HTTP headers");
        (void)list.release();
        list.reset(updated);
    }
    HttpResponse response;
    curl_easy_setopt(handle.get(), CURLOPT_ERRORBUFFER, error_buffer.data());
    curl_easy_setopt(handle.get(), CURLOPT_URL, url.c_str());
    curl_easy_setopt(handle.get(), CURLOPT_HTTPHEADER, list.get());
    if (method == "HEAD") {
        curl_easy_setopt(handle.get(), CURLOPT_NOBODY, 1L);
    } else {
        curl_easy_setopt(handle.get(), CURLOPT_CUSTOMREQUEST, method.c_str());
    }
    curl_easy_setopt(handle.get(), CURLOPT_CONNECTTIMEOUT, 15L);
    curl_easy_setopt(handle.get(), CURLOPT_TIMEOUT, 90L);
    curl_easy_setopt(handle.get(), CURLOPT_NOSIGNAL, 1L);
    curl_easy_setopt(handle.get(), CURLOPT_PROTOCOLS_STR, "https");
    curl_easy_setopt(handle.get(), CURLOPT_FOLLOWLOCATION, 0L);
    curl_easy_setopt(handle.get(), CURLOPT_ACCEPT_ENCODING, "");
    curl_easy_setopt(handle.get(), CURLOPT_SSL_VERIFYPEER, 1L);
    curl_easy_setopt(handle.get(), CURLOPT_SSL_VERIFYHOST, 2L);
    const auto& certificates = trust_bundle(handle.get());
    curl_blob bundle{const_cast<char*>(certificates.data()), certificates.size(), CURL_BLOB_NOCOPY};
    const auto certificate_status = curl_easy_setopt(handle.get(), CURLOPT_CAINFO_BLOB, &bundle);
    if (certificate_status == CURLE_NOT_BUILT_IN || certificate_status == CURLE_UNKNOWN_OPTION) {
        // Older GnuTLS-backed curl releases support CAINFO but not CAINFO_BLOB.
        // Reuse a private file for this transport's lifetime, including error paths.
        if (!certificate_file) {
            certificate_file.emplace();
            certificate_file->path = std::filesystem::temp_directory_path() /
                                     ("apple-auth-ca-" + hex(random_bytes(16)) + ".pem");
            try {
                write_private(certificate_file->path, bytes(certificates));
            } catch (...) {
                certificate_file.reset();
                throw;
            }
        }
        const auto path = certificate_file->path.u8string();
        require(curl_easy_setopt(handle.get(),
                                 CURLOPT_CAINFO,
                                 reinterpret_cast<const char*>(path.c_str())) == CURLE_OK,
                "Cannot configure HTTPS trust roots");
    } else {
        require(certificate_status == CURLE_OK, "Cannot configure HTTPS trust roots");
    }
    // Schannel uses the Windows root store by default. Other backends may opt
    // into the host store in addition to the supplied Apple CA bundle.
    curl_easy_setopt(handle.get(), CURLOPT_SSL_OPTIONS, static_cast<long>(CURLSSLOPT_NATIVE_CA));
    if (method != "HEAD" &&
        (!body.empty() || method == "POST" || method == "PUT" || method == "PATCH")) {
        curl_easy_setopt(handle.get(),
                         CURLOPT_POSTFIELDS,
                         body.empty() ? "" : reinterpret_cast<const char*>(body.data()));
        curl_easy_setopt(handle.get(), CURLOPT_POSTFIELDSIZE_LARGE, curl_off_t(body.size()));
    }
    curl_easy_setopt(
        handle.get(),
        CURLOPT_WRITEFUNCTION,
        +[](char* p, std::size_t n, std::size_t m, void* context) -> std::size_t {
            auto& out = *static_cast<Bytes*>(context);
            if (n && m > SIZE_MAX / n) {
                return 0;
            }
            auto size = n * m;
            if (size > 16 * 1024 * 1024 - out.size()) {
                return 0;
            }
            try {
                out.insert(out.end(), p, p + size);
            } catch (...) {
                return 0;
            }
            return size;
        });
    curl_easy_setopt(handle.get(), CURLOPT_WRITEDATA, &response.body);
    std::size_t header_bytes = 0;
    const auto header_context = std::pair{&response.headers, &header_bytes};
    curl_easy_setopt(
        handle.get(),
        CURLOPT_HEADERFUNCTION,
        +[](char* data, std::size_t size, std::size_t count, void* opaque) -> std::size_t {
            auto& state = *static_cast<const decltype(header_context)*>(opaque);
            if (size && count > SIZE_MAX / size) {
                return 0;
            }
            const auto length = size * count;
            if (length > 64 * 1024 - *state.second) {
                return 0;
            }
            *state.second += length;
            try {
                std::string line(data, length);
                if (line.starts_with("HTTP/")) {
                    state.first->clear();
                }
                const auto colon = line.find(':');
                if (colon != std::string::npos) {
                    auto value = line.substr(colon + 1);
                    const auto begin = value.find_first_not_of(" \t");
                    value = begin == std::string::npos ? "" : value.substr(begin);
                    const auto end = value.find_last_not_of(" \t\r\n");
                    value = end == std::string::npos ? "" : value.substr(0, end + 1);
                    state.first->emplace_back(line.substr(0, colon), std::move(value));
                }
                return length;
            } catch (...) {
                return 0;
            }
        });
    curl_easy_setopt(handle.get(), CURLOPT_HEADERDATA, &header_context);
    const auto status = curl_easy_perform(handle.get());
    if (status != CURLE_OK) {
        const std::string detail =
            error_buffer[0] ? error_buffer.data() : curl_easy_strerror(status);
        throw apple_auth::Error(ErrorCode::network,
                                "HTTPS request failed (curl " + std::to_string(status) +
                                    "): " + detail);
    }
    curl_easy_getinfo(handle.get(), CURLINFO_RESPONSE_CODE, &response.status);
    return response;
}

} // namespace

Transport make_curl_transport() {
    auto state = std::make_shared<CurlTransport>();
    return [state = std::move(state)](const HttpRequest& request) {
        return state->perform(request);
    };
}
} // namespace apple_auth::netdetail
