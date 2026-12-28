#pragma once
#include "client/client_internal.hpp"
#include "crypto/sensitive.hpp"

namespace apple_auth::netdetail {
inline void normalize_verification_code(std::string& code) {
    auto output = code.begin();
    for (const auto byte : code) {
        if (byte != ' ' && byte != '\t' && byte != '\r' && byte != '\n' &&
            byte != '\f' && byte != '\v') *output++ = byte;
    }
    const auto size = static_cast<std::size_t>(output - code.begin());
    crypto::wipe(code.data() + size, code.size() - size);
    code.resize(size);
}

struct WipeRequest {
    HttpRequest& request;
    ~WipeRequest() {
        crypto::wipe(request.body.data(), request.body.size());
        for (auto& [name, value] : request.headers) {
            (void)name;
            crypto::wipe(value.data(), value.size());
        }
    }
};
} // namespace apple_auth::netdetail
