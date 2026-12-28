#pragma once
#include "client/client_internal.hpp"

namespace apple_auth::netdetail {
inline Json mac_store_account(const Json& response, const std::string& dsid) {
    require(response.is_object(), "Mac Store response format invalid");
    const auto status = response.find("status"), failure = response.find("failureType");
    require((status == response.end() || *status == 0 || *status == "0") &&
                (failure == response.end() || failure->is_null() || *failure == ""),
            "Mac Store response rejected");
    const auto account = response.find("dsPersonId");
    require(account != response.end(), "Mac Store response missing account ID");
    const auto id = account->is_string() ? account->get<std::string>()
                                       : account->is_number_integer() ? account->dump() : std::string();
    require(id == dsid, "Mac Store response account mismatch");
    const auto token = response.find("passwordToken");
    require(token != response.end() && token->is_string() && !token->get_ref<const std::string&>().empty(),
            "Mac Store response missing session token");
    // Unused JSON fields may contain nulls, which cannot be represented in a plist.
    return {{"dsPersonId", dsid}, {"passwordToken", *token}};
}
} // namespace apple_auth::netdetail
