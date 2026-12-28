#pragma once

#include <filesystem>

namespace apple_auth::netdetail {
// Publish without replacing an existing path. Native exclusive rename is atomic;
// filesystems without it use exclusive creation/copy and remove partial outputs on error.
void move_file_no_replace(const std::filesystem::path& source,
                          const std::filesystem::path& destination);
// Keep the source as an independent file, including after in-place edits to destination.
void copy_file_no_replace(const std::filesystem::path& source,
                          const std::filesystem::path& destination);
} // namespace apple_auth::netdetail
