#pragma once
#include "client/client_internal.hpp"
#include <algorithm>
#include <string_view>

namespace apple_auth::netdetail {
struct SmsChallenge {
    std::vector<TrustedPhoneNumber> phones;
    std::int64_t already_sent_to = 0;
};

inline bool contains_phone(const std::vector<TrustedPhoneNumber>& phones, std::int64_t id) {
    return id > 0 && std::any_of(phones.begin(), phones.end(),
                                [id](const auto& phone) { return phone.id == id; });
}

inline SmsChallenge parse_sms_challenge(long status, View body) {
    require(status == 200 || status == 201 || status == 202,
            "Cannot read SMS verification configuration (HTTP " + std::to_string(status) + ")");
    const auto data = Json::parse(body.begin(), body.end(), nullptr, false);
    require(data.is_object(), "Invalid SMS phone configuration");
    const auto nested = data.find("phoneNumberVerification");
    const auto& config = nested != data.end() && nested->is_object() ? *nested : data;
    const auto field = [&](const char* key) -> const Json* {
        const auto item = config.find(key);
        if (item != config.end()) return &*item;
        const auto outer = data.find(key);
        return outer == data.end() ? nullptr : &*outer;
    };
    const auto identifier = [](const Json& phone) -> std::int64_t {
        if (!phone.is_object()) return 0;
        const auto id = phone.find("id");
        if (id == phone.end() || !id->is_number_integer() ||
            (id->is_number_unsigned() && id->get<std::uint64_t>() > INT64_MAX)) return 0;
        return id->get<std::int64_t>();
    };
    SmsChallenge result;
    const auto append = [&](const Json& phone) {
        const auto id = identifier(phone);
        if (id <= 0 || contains_phone(result.phones, id)) return;
        std::string display;
        for (const auto* key : {"numberWithDialCode", "obfuscatedNumber", "lastTwoDigits"}) {
            const auto value = phone.find(key);
            if (value != phone.end() && value->is_string() && !value->get_ref<const std::string&>().empty()) {
                display = value->get<std::string>();
                if (std::string_view(key) == "lastTwoDigits") display = "**" + display;
                break;
            }
        }
        result.phones.push_back({id, std::move(display)});
    };
    if (const auto* phones = field("trustedPhoneNumbers"); phones && phones->is_array()) {
        require(phones->size() <= 32, "Too many trusted SMS numbers");
        for (const auto& phone : *phones) append(phone);
    }
    const auto* selected = field("phoneNumber");
    if (result.phones.empty() && selected) append(*selected);
    require(!result.phones.empty(), "No trusted SMS phone numbers are available");
    if (status == 201) {
        const auto id = selected ? identifier(*selected) : 0;
        if (contains_phone(result.phones, id)) result.already_sent_to = id;
        else if (result.phones.size() == 1) result.already_sent_to = result.phones.front().id;
    }
    return result;
}

template<class Send>
std::int64_t deliver_sms(std::vector<TrustedPhoneNumber> phones, std::int64_t selected,
    std::int64_t already_sent, bool trusted_allowed,
    const std::function<std::int64_t(const std::vector<TrustedPhoneNumber>&)>& choose, Send&& send) {
    if (selected == already_sent) return selected;
    for (unsigned attempt = 0; attempt < 3; ++attempt) {
        const auto status = send(selected);
        if (status >= 200 && status < 300) return selected;
        const auto failure = "Cannot request SMS verification (HTTP " + std::to_string(status) + ")";
        require(choose && !phones.empty() &&
                    (status == 423 || status == 429 || (status >= 500 && status < 600)), failure);
        for (auto& phone : phones) {
            phone.sms_delivery_status = static_cast<int>(status);
            phone.allows_trusted_device = trusted_allowed;
        }
        selected = choose(phones);
        if (selected == 0 && trusted_allowed) return 0;
        require(contains_phone(phones, selected), "SMS phone selection was canceled or is invalid");
        require(attempt < 2, failure + "; SMS delivery attempt limit reached");
    }
    throw Error("SMS delivery attempt limit reached");
}
} // namespace apple_auth::netdetail
