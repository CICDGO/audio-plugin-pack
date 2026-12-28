#include "client/file_io.hpp"
#include "client/client_internal.hpp"

#include <array>
#include <cerrno>
#include <fcntl.h>
#include <fstream>
#include <utility>
#ifdef _WIN32
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <io.h>
#include <share.h>
#include <sys/stat.h>
#include <windows.h>
#else
#include <unistd.h>
#ifdef __APPLE__
#include <stdio.h>
#elif defined(__linux__)
#include <linux/fs.h>
#include <sys/syscall.h>
#endif
#endif

namespace apple_auth::netdetail {
namespace {
namespace fs = std::filesystem;

class ExclusiveOutput {
    fs::path path_;
    int descriptor_ = -1;
    bool complete_ = false;

  public:
    explicit ExclusiveOutput(const fs::path& path) : path_(path) {
#ifdef _WIN32
        const auto error = _wsopen_s(&descriptor_, path.c_str(),
            _O_WRONLY | _O_CREAT | _O_EXCL | _O_BINARY, _SH_DENYNO, _S_IREAD | _S_IWRITE);
        if (error != 0) errno = error;
#else
        descriptor_ = ::open(path.c_str(), O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0600);
#endif
        if (descriptor_ < 0) {
            throw fs::filesystem_error("Cannot create output exclusively", path_,
                                       std::error_code(errno, std::generic_category()));
        }
    }
    ExclusiveOutput(const ExclusiveOutput&) = delete;
    ExclusiveOutput& operator=(const ExclusiveOutput&) = delete;
    ~ExclusiveOutput() {
        if (descriptor_ >= 0) {
#ifdef _WIN32
            _close(descriptor_);
#else
            ::close(descriptor_);
#endif
        }
        if (!complete_) {
            std::error_code ignored;
            fs::remove(path_, ignored);
        }
    }
    void write(const char* data, std::size_t size) {
        while (size) {
#ifdef _WIN32
            const auto count = _write(descriptor_, data, static_cast<unsigned>(size));
#else
            const auto count = ::write(descriptor_, data, size);
#endif
            if (count < 0 && errno == EINTR) continue;
            if (count <= 0) {
                throw fs::filesystem_error("Cannot write output", path_,
                    std::error_code(count == 0 ? EIO : errno, std::generic_category()));
            }
            data += count;
            size -= static_cast<std::size_t>(count);
        }
    }
    void finish() {
        const auto descriptor = std::exchange(descriptor_, -1);
#ifdef _WIN32
        const auto result = _close(descriptor);
#else
        const auto result = ::close(descriptor);
#endif
        if (result != 0) {
            throw fs::filesystem_error("Cannot finalize output", path_,
                                       std::error_code(errno, std::generic_category()));
        }
        complete_ = true;
    }
};

void copy_exclusive(const fs::path& source, const fs::path& destination) {
    std::ifstream input(source, std::ios::binary);
    require(bool(input), "Cannot read source file");
    ExclusiveOutput output(destination);
    std::array<char, 65536> buffer{};
    while (input) {
        input.read(buffer.data(), buffer.size());
        if (const auto count = input.gcount()) {
            output.write(buffer.data(), static_cast<std::size_t>(count));
        }
    }
    require(input.eof(), "Cannot read complete source file");
    output.finish();
}
} // namespace

void move_file_no_replace(const fs::path& source, const fs::path& destination) {
#ifdef _WIN32
    if (MoveFileExW(source.c_str(), destination.c_str(), 0)) return;
    const auto error = GetLastError();
    if (error != ERROR_NOT_SAME_DEVICE && error != ERROR_NOT_SUPPORTED &&
        error != ERROR_INVALID_FUNCTION) {
        throw fs::filesystem_error("Cannot publish output", source, destination,
                                   std::error_code(error, std::system_category()));
    }
#elif defined(__APPLE__)
    if (renamex_np(source.c_str(), destination.c_str(), RENAME_EXCL) == 0) return;
    const auto error = errno;
    if (error != ENOTSUP && error != EINVAL && error != ENOSYS && error != EXDEV) {
        throw fs::filesystem_error("Cannot publish output", source, destination,
                                   std::error_code(error, std::generic_category()));
    }
#elif defined(__linux__) && defined(SYS_renameat2)
    if (::syscall(SYS_renameat2, AT_FDCWD, source.c_str(), AT_FDCWD, destination.c_str(),
                  RENAME_NOREPLACE) == 0) return;
    const auto error = errno;
    if (error != ENOTSUP && error != EINVAL && error != ENOSYS && error != EXDEV) {
        throw fs::filesystem_error("Cannot publish output", source, destination,
                                   std::error_code(error, std::generic_category()));
    }
#endif
    // O_EXCL/CREATE_NEW semantics preserve no-clobber even without exclusive rename.
    // The destination may be visible while copying on these fallback filesystems.
    copy_exclusive(source, destination);
    std::error_code ignored;
    fs::remove(source, ignored);
}

void copy_file_no_replace(const fs::path& source, const fs::path& destination) {
    auto temporary = destination;
    temporary += "." + hex(random_bytes(8)) + ".partial";
    bool copied = false;
    try {
        copy_exclusive(source, temporary);
        copied = true;
        move_file_no_replace(temporary, destination);
    } catch (...) {
        if (copied) {
            std::error_code ignored;
            fs::remove(temporary, ignored);
        }
        throw;
    }
}
} // namespace apple_auth::netdetail
