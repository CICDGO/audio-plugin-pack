#include "client/client_internal.hpp"
#include "client/file_io.hpp"
#ifdef APPLE_AUTH_WITH_CURL
#include <curl/curl.h>
#endif
#include <fstream>
#include <memory>

namespace apple_auth::netdetail {
namespace {
#ifdef APPLE_AUTH_WITH_CURL
void initialize_download_http() {
    static const int initialized = [] {
        require(curl_global_init(CURL_GLOBAL_DEFAULT) == CURLE_OK,
                "Cannot initialize download HTTP");
        return 1;
    }();
    (void)initialized;
}
DownloadResponse curl_download(const std::string& url, const Path& temporary) {
    initialize_download_http();
    std::unique_ptr<CURL, decltype(&curl_easy_cleanup)> handle(curl_easy_init(), curl_easy_cleanup);
    require(bool(handle), "Cannot create download request");
    std::uint64_t bytes_written = 0;
    {
        std::ofstream output(temporary, std::ios::binary);
        require(bool(output), "Cannot create download output");
        std::filesystem::permissions(
            temporary, std::filesystem::perms::owner_read | std::filesystem::perms::owner_write);

        struct Writer {
            std::ofstream* stream;
            std::uint64_t* count;
        } writer{&output, &bytes_written};

        curl_easy_setopt(handle.get(), CURLOPT_URL, url.c_str());
        curl_easy_setopt(handle.get(), CURLOPT_CONNECTTIMEOUT, 15L);
        curl_easy_setopt(handle.get(), CURLOPT_TIMEOUT, 600L);
        curl_easy_setopt(handle.get(), CURLOPT_PROTOCOLS_STR, "https");
        curl_easy_setopt(handle.get(), CURLOPT_REDIR_PROTOCOLS_STR, "https");
        curl_easy_setopt(handle.get(), CURLOPT_FOLLOWLOCATION, 1L);
        curl_easy_setopt(handle.get(), CURLOPT_MAXREDIRS, 5L);
        curl_easy_setopt(handle.get(), CURLOPT_SSL_VERIFYPEER, 1L);
        curl_easy_setopt(handle.get(), CURLOPT_SSL_VERIFYHOST, 2L);
#ifdef _WIN32
        curl_easy_setopt(
            handle.get(), CURLOPT_SSL_OPTIONS, static_cast<long>(CURLSSLOPT_NATIVE_CA));
#endif
        // The signed CDN URL is fetched without TF session headers or cookies.
        curl_easy_setopt(
            handle.get(),
            CURLOPT_WRITEFUNCTION,
            +[](char* data, std::size_t n, std::size_t m, void* context) -> std::size_t {
                if (n && m > SIZE_MAX / n) {
                    return 0;
                }
                const auto count = n * m;
                auto& writer = *static_cast<Writer*>(context);
                if (count > (1ull << 34) - *writer.count) {
                    return 0;
                }
                writer.stream->write(data, static_cast<std::streamsize>(count));
                if (!*writer.stream) {
                    return 0;
                }
                *writer.count += count;
                return count;
            });
        curl_easy_setopt(handle.get(), CURLOPT_WRITEDATA, &writer);
        const auto result = curl_easy_perform(handle.get());
        require(result == CURLE_OK,
                "IPA download failed: " + std::string(curl_easy_strerror(result)));
        long status = 0;
        curl_easy_getinfo(handle.get(), CURLINFO_RESPONSE_CODE, &status);
        curl_off_t length = -1;
        curl_easy_getinfo(handle.get(), CURLINFO_CONTENT_LENGTH_DOWNLOAD_T, &length);
        output.close();
        require(bool(output), "Cannot finalize IPA download");
        return {status, static_cast<std::int64_t>(length)};
    }
}
#endif
} // namespace

std::uint64_t download_file(const std::string& url, const Path& destination,
                            const DownloadTransport& transport) {
    require(url.starts_with("https://"), "Only HTTPS downloads are supported");
    require(!std::filesystem::exists(destination), "Download output already exists");
#ifndef APPLE_AUTH_WITH_CURL
    if (!transport) {
        throw apple_auth::Error(ErrorCode::unsupported, "This build requires a download transport");
    }
#endif
    if (!destination.parent_path().empty()) {
        std::filesystem::create_directories(destination.parent_path());
    }
    auto temporary = destination;
    temporary += "." + hex(random_bytes(8)) + ".partial";
    try {
        DownloadResponse response;
        if (transport) {
            response = transport(url, temporary);
        }
#ifdef APPLE_AUTH_WITH_CURL
        else {
            response = curl_download(url, temporary);
        }
#endif
        require(response.status == 200,
                "IPA download rejected (HTTP " + std::to_string(response.status) + ")");
        require(std::filesystem::is_regular_file(std::filesystem::symlink_status(temporary)),
                "Download transport did not produce a regular file");
        std::filesystem::permissions(
            temporary, std::filesystem::perms::owner_read | std::filesystem::perms::owner_write);
        const auto size = std::filesystem::file_size(temporary);
        require(size > 0 && size <= (1ull << 34) && response.content_length >= -1 &&
                    (response.content_length < 0 ||
                     size == static_cast<std::uint64_t>(response.content_length)),
                "IPA download size differs from the response");
        move_file_no_replace(temporary, destination);
        return size;
    } catch (...) {
        std::error_code error;
        std::filesystem::remove(temporary, error);
        throw;
    }
}
} // namespace apple_auth::netdetail
