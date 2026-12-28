#pragma once

#include <nlohmann/json.hpp>
#include <string>
#include <string_view>

namespace apple_auth::netdetail {
inline bool valid_store_account_id(std::string_view id) {
    return !id.empty() && id.size() <= 32 && id.find_first_not_of("0123456789") == id.npos;
}

// Some native Store endpoints omit the legacy action on a successful login.
inline bool actionless_store_login(const nlohmann::json& reply,
                                   std::string_view host, std::string_view path) {
    if (path.ends_with('/')) path.remove_suffix(1);
    if (host != "auth.itunes.apple.com" ||
        (path != "/auth/v1/native" && path != "/auth/v1/native/fast") ||
        !reply.is_object() || reply.contains("action")) {
        return false;
    }

    const auto status = reply.find("status"), allowed = reply.find("m-allowed");
    const auto token = reply.find("passwordToken"), id = reply.find("dsPersonId");
    if (status == reply.end() || !status->is_number_integer() || *status != 0 ||
        allowed == reply.end() || *allowed != true ||
        token == reply.end() || !token->is_string() || token->get_ref<const std::string&>().empty() ||
        id == reply.end() || !(id->is_string() || id->is_number_integer())) {
        return false;
    }
    const auto account = id->is_string() ? id->get<std::string>() : id->dump();
    if (!valid_store_account_id(account)) return false;
    for (const auto* key : {"failureType", "errorCode"}) {
        const auto code = reply.find(key);
        if (code != reply.end() && !code->is_null() && *code != "" && *code != "0" &&
            !(code->is_number_integer() && *code == 0)) {
            return false;
        }
    }
    const auto message = reply.find("customerMessage");
    return message == reply.end() || *message != "MZFinance.BadLogin.Configurator_message";
}
} // namespace apple_auth::netdetail
