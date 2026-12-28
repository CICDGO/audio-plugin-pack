#pragma once
#include <cstddef>
#include <string_view>

namespace apple_auth::netdetail {
inline bool ascii_digit(char value) { return value >= '0' && value <= '9'; }
inline bool ascii_alpha(char value) {
    return (value >= 'A' && value <= 'Z') || (value >= 'a' && value <= 'z');
}
inline bool consume_digits(std::string_view value, std::size_t& offset,
                            std::size_t minimum, std::size_t maximum) {
    const auto start = offset;
    while (offset < value.size() && ascii_digit(value[offset])) ++offset;
    return offset - start >= minimum && offset - start <= maximum;
}
inline bool valid_apple_model(std::string_view value, std::string_view prefix, bool letters) {
    if (!value.starts_with(prefix)) return false;
    auto offset = prefix.size();
    if (letters) while (offset < value.size() && ascii_alpha(value[offset])) ++offset;
    if (!consume_digits(value, offset, 1, value.size()) || offset == value.size() ||
        value[offset++] != ',') return false;
    return consume_digits(value, offset, 1, value.size()) && offset == value.size();
}
inline bool valid_os_version(std::string_view value) {
    std::size_t offset = 0;
    for (unsigned part = 0; part < 3; ++part) {
        if (!consume_digits(value, offset, 1, 2)) return false;
        if (offset == value.size()) return part >= 1;
        if (value[offset++] != '.') return false;
    }
    return false;
}
inline bool valid_os_build(std::string_view value) {
    if (value.size() < 4 || !ascii_digit(value[0]) || !ascii_digit(value[1]) ||
        value[2] < 'A' || value[2] > 'Z') return false;
    std::size_t offset = 3;
    if (!consume_digits(value, offset, 1, 5)) return false;
    if (offset < value.size() && value[offset] >= 'a' && value[offset] <= 'z') ++offset;
    return offset == value.size();
}
} // namespace apple_auth::netdetail
