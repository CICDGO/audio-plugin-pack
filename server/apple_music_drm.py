#!/usr/bin/env python3
"""Apple Music 订阅账号整曲解码工作进程（纯本地解码，不连接 wrapper/在线解码服务）。

1. 使用当前账号的 media-user-token 获取 webPlayback 的会员 AAC HLS 地址；
2. 默认走 legacy FairPlay ``30:cbcp256``（备选 ``34:cbcp64``）：本地用打包的
   Kotone 生成 SPC v2，向 Apple 官方许可端点申请 CKC，解出 AES 内容密钥，
   在本地逐样本实现 ``cbc2`` 解密并重封装为普通 M4A；
3. 若该曲目只提供 legacy Widevine ``28:ctrp256``/``32:ctrp64``，保留原有
   Widevine L3 CDM + ffmpeg 本地解密回退；
4. 使用 ffprobe 验证最终输出为可识别的音频。

Enhanced HLS 的 ALAC（c23）当前未获 Web FairPlay 许可，本进程不会把 AAC 伪装成
ALAC，而是明确返回 ``quality_unsupported``。

该进程只从 stdin 读取一次任务、把最终结果写入 outputPath，并把结构化结果
输出到 stdout。令牌不会写入日志或命令行参数。
"""

from __future__ import annotations

import base64
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.parse import urljoin, urlsplit


AMP_API_URL = "https://amp-api.music.apple.com"
APPLE_MUSIC_HOMEPAGE = "https://music.apple.com"
ITUNES_PLAYLIST_FALLBACK = "https://music.apple.com/cn/search"
WEBPLAYBACK_API_URL = (
    "https://play.itunes.apple.com/WebObjects/MZPlay.woa/wa/webPlayback"
)
LICENSE_API_URL = (
    "https://play.itunes.apple.com/WebObjects/MZPlay.woa/wa/acquireWebPlaybackLicense"
)
WIDEVINE_KEYFORMAT = "urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"
WIDEVINE_DEFAULT_URI = (
    "data:text/plain;base64,AAAAOHBzc2gAAAAA7e+LqXnWSs6jyCfc1R0h7QAAABgSEAAAAAAAAAAA"
    "czEvZTEgICBI88aJmwY="
)
UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36"
)
DEFAULT_ALLOWED_SUFFIXES = (
    "apple.com",
    "itunes.com",
    "mzstatic.com",
    "aaplimg.com",
    "akamaized.net",
    "akamaiedge.net",
)


class DrmFailure(Exception):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


def parse_attributes(value: str) -> dict[str, str]:
    """解析 HLS 属性列表，保留引号内逗号。"""
    result: dict[str, str] = {}
    for match in re.finditer(r'([A-Z0-9-]+)=("[^"]*"|[^,]*)', value):
        key = match.group(1)
        raw = match.group(2).strip()
        if len(raw) >= 2 and raw[0] == raw[-1] == '"':
            raw = raw[1:-1]
        result[key] = raw
    return result


def allowed_suffixes() -> tuple[str, ...]:
    override = os.environ.get("APPLE_DRM_ALLOWED_HOSTS", "").strip()
    if not override:
        return DEFAULT_ALLOWED_SUFFIXES
    return tuple(
        item.strip().lower().lstrip(".")
        for item in override.split(",")
        if item.strip()
    )


def validate_remote_url(url: str) -> str:
    try:
        parsed = urlsplit(str(url or ""))
        host = (parsed.hostname or "").lower()
    except ValueError as exc:
        raise DrmFailure("track_unavailable", "Apple Music 返回了无效的媒体地址") from exc
    if parsed.scheme != "https" or not host or parsed.username or parsed.password:
        raise DrmFailure("track_unavailable", "Apple Music 返回了不受支持的媒体地址")
    if not any(host == item or host.endswith("." + item) for item in allowed_suffixes()):
        raise DrmFailure("track_unavailable", "Apple Music 返回了不在允许列表内的媒体主机")
    return url


def parse_media_playlist(text: str, base_url: str) -> dict:
    """解析主播放列表或媒体播放列表。"""
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    variant_uri = None
    for index, line in enumerate(lines):
        if line.startswith("#EXT-X-STREAM-INF:"):
            for candidate in lines[index + 1 :]:
                if not candidate.startswith("#"):
                    variant_uri = urljoin(base_url, candidate)
                    break
            if variant_uri:
                break
        if line.startswith("#EXT-X-MEDIA:") and 'TYPE=AUDIO' in line:
            attrs = parse_attributes(line.split(":", 1)[1])
            if attrs.get("URI"):
                variant_uri = urljoin(base_url, attrs["URI"])
                break
    if variant_uri:
        return {"master": True, "variant": validate_remote_url(variant_uri)}

    init_uri = None
    init_byterange = None
    keys: list[dict[str, str]] = []
    segments: list[dict] = []
    next_byterange = None
    byterange_ends: dict[str, int] = {}
    for line in lines:
        if line.startswith("#EXT-X-MAP:"):
            attrs = parse_attributes(line.split(":", 1)[1])
            if attrs.get("URI"):
                init_uri = validate_remote_url(urljoin(base_url, attrs["URI"]))
                raw_range = attrs.get("BYTERANGE", "")
                match = re.fullmatch(r"(\d+)(?:@(\d+))?", raw_range.strip())
                if match:
                    init_byterange = (int(match.group(2) or 0), int(match.group(1)))
        elif line.startswith("#EXT-X-KEY:"):
            attrs = parse_attributes(line.split(":", 1)[1])
            if attrs.get("METHOD") != "NONE" and attrs.get("URI"):
                key_uri = attrs.get("URI", "")
                if key_uri and not key_uri.startswith("data:"):
                    key_uri = urljoin(base_url, key_uri)
                keys.append(
                    {
                        "method": attrs.get("METHOD", ""),
                        "uri": key_uri,
                        "keyformat": attrs.get("KEYFORMAT", ""),
                    }
                )
        elif line.startswith("#EXT-X-BYTERANGE:"):
            raw = line.split(":", 1)[1].strip()
            match = re.fullmatch(r"(\d+)(?:@(\d+))?", raw)
            if match:
                length = int(match.group(1))
                offset = int(match.group(2)) if match.group(2) is not None else None
                next_byterange = (offset, length)
        elif not line.startswith("#"):
            segment_url = validate_remote_url(urljoin(base_url, line))
            segment_byterange = None
            if next_byterange:
                offset, length = next_byterange
                if offset is None:
                    offset = byterange_ends.get(segment_url, 0)
                byterange_ends[segment_url] = offset + length
                segment_byterange = (offset, length)
            segments.append(
                {
                    "url": segment_url,
                    "byterange": segment_byterange,
                }
            )
            next_byterange = None
    if not segments:
        raise DrmFailure("track_unavailable", "Apple Music 媒体播放列表中没有可用分片")
    if len(segments) > 600:
        raise DrmFailure("track_unavailable", "Apple Music 媒体分片数量异常")
    return {
        "master": False,
        "init": init_uri,
        "init_byterange": init_byterange,
        "keys": keys,
        "segments": segments,
    }


def choose_widevine_key(keys: list[dict[str, str]]) -> str:
    def is_widevine_key(item: dict[str, str]) -> bool:
        keyformat = item.get("keyformat", "").lower()
        uri = item.get("uri", "").lower()
        if keyformat == WIDEVINE_KEYFORMAT or keyformat.startswith("urn:uuid:edef8ba9"):
            return True
        if uri.startswith("data:text/plain;base64,"):
            return True
        # Apple legacy webPlayback HLS 可能省略 KEYFORMAT，并使用
        # METHOD=ISO-23001-7 + data:;base64,<key id> 的内联许可 URI。
        return item.get("method", "").upper() == "ISO-23001-7" and uri.startswith("data:;base64,")

    widevine = [
        item
        for item in keys
        if is_widevine_key(item)
    ]
    if not widevine:
        if any(item.get("keyformat", "").startswith("com.apple.streamingkeydelivery") for item in keys):
            raise DrmFailure("drm_protected", "该曲目仅提供当前未验证的 FairPlay 音源")
        raise DrmFailure("track_unavailable", "Apple Music 未提供 Widevine 许可地址")
    non_default = [
        item["uri"]
        for item in widevine
        if item.get("uri") and item.get("uri") != WIDEVINE_DEFAULT_URI
    ]
    return (non_default or [widevine[0]["uri"]])[0]


def parse_enhanced_master(text: str, master_url: str) -> tuple[dict[str, str], list[dict]]:
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    session_data: dict[str, str] = {}
    variants: list[dict] = []
    index = 0
    while index < len(lines):
        line = lines[index]
        if line.startswith("#EXT-X-SESSION-DATA:"):
            attrs = parse_attributes(line.split(":", 1)[1])
            if attrs.get("DATA-ID") and attrs.get("VALUE"):
                session_data[attrs["DATA-ID"]] = attrs["VALUE"]
        elif line.startswith("#EXT-X-STREAM-INF:"):
            attrs = parse_attributes(line.split(":", 1)[1])
            cursor = index + 1
            while cursor < len(lines) and lines[cursor].startswith("#"):
                cursor += 1
            if cursor < len(lines):
                variants.append(
                    {
                        "uri": validate_remote_url(urljoin(master_url, lines[cursor])),
                        "audio": attrs.get("AUDIO", ""),
                        "codecs": attrs.get("CODECS", ""),
                        "bandwidth": float(
                            attrs.get("AVERAGE-BANDWIDTH")
                            or attrs.get("BANDWIDTH")
                            or 0
                        ),
                        "stable_variant_id": attrs.get("STABLE-VARIANT-ID", ""),
                    }
                )
                index = cursor
        index += 1
    return session_data, variants


def decode_session_json(session_data: dict[str, str], data_id: str) -> dict:
    raw = session_data.get(data_id)
    if not raw:
        return {}
    try:
        value = json.loads(base64.b64decode(raw).decode("utf-8"))
        return value if isinstance(value, dict) else {}
    except Exception:
        return {}


def pick_enhanced_variant(variants: list[dict], codec: str) -> dict | None:
    codec = (codec or "aac").lower()
    groups = []
    for item in variants:
        audio = item.get("audio", "")
        codecs = item.get("codecs", "").lower()
        if codec == "alac":
            matched = "alac" in audio.lower() or "alac" in codecs
        elif codec in ("aac-he", "aac-he-legacy"):
            matched = bool(re.fullmatch(r"audio-HE-stereo-\d+", audio, re.I))
        elif codec == "atmos":
            matched = "atmos" in audio.lower() or "ec-3" in codecs
        else:
            matched = bool(re.fullmatch(r"audio-stereo-\d+", audio, re.I))
        if matched:
            groups.append(item)
    pool = groups or variants
    if not pool:
        return None
    return max(pool, key=lambda item: item.get("bandwidth", 0))


def get_enhanced_stream(
    session,
    track_id: str,
    storefront: str,
    language: str,
    codec: str,
    max_bytes: int,
) -> dict:
    try:
        resp = session.get(
            f"{AMP_API_URL}/v1/catalog/{storefront.lower()}/songs/{track_id}",
            params={
                "extend": "extendedAssetUrls",
                "include": "lyrics,albums",
                "l": language,
            },
            timeout=(5, 20),
        )
    except Exception as exc:
        raise DrmFailure("network_error", "获取 Apple Music 扩展音频信息超时") from exc
    if resp.status_code in (401, 403):
        raise DrmFailure("login_required", "Apple Music 拒绝了扩展音质请求")
    if resp.status_code == 404:
        raise DrmFailure("track_unavailable", "该曲目在账号所在地区不可用")
    data = response_json(resp, code="network_error", message="Apple Music 扩展音频信息不可用")
    rows = data.get("data") or []
    if not rows or not isinstance(rows[0], dict):
        raise DrmFailure("track_unavailable", "Apple Music 未返回该曲目信息")
    enhanced = (
        ((rows[0].get("attributes") or {}).get("extendedAssetUrls") or {})
        .get("enhancedHls")
    )
    if not enhanced:
        raise DrmFailure("quality_unsupported", "该曲目没有 Enhanced HLS 扩展音源")
    master_url = validate_remote_url(str(enhanced))
    try:
        master_text = download_bytes(session, master_url, min(max_bytes, 2 * 1024 * 1024)).decode("utf-8")
    except UnicodeDecodeError as exc:
        raise DrmFailure("track_unavailable", "Apple Music 扩展播放列表编码无效") from exc
    session_data, variants = parse_enhanced_master(master_text, master_url)
    variant = pick_enhanced_variant(variants, codec)
    if not variant:
        raise DrmFailure("quality_unsupported", "Apple Music 没有请求的扩展音质档位")
    key_info = decode_session_json(session_data, "com.apple.hls.AudioSessionKeyInfo")
    asset_info = decode_session_json(session_data, "com.apple.hls.audioAssetMetadata")
    stable_id = variant.get("stable_variant_id") or ""
    asset = asset_info.get(stable_id) if stable_id else None
    if not isinstance(asset, dict):
        asset = next(
            (
                item
                for item in asset_info.values()
                if isinstance(item, dict)
                and str(item.get("GROUP-ID") or "").lower() == variant.get("audio", "").lower()
            ),
            {},
        )
    key_ids = asset.get("AUDIO-SESSION-KEY-IDS") if isinstance(asset, dict) else None
    if not isinstance(key_ids, list):
        key_ids = []
    candidates = [str(item) for item in key_ids] + ["2", "1"]
    widevine_uri = ""
    widevine_default = ""
    fairplay_uri = ""
    has_fairplay = False
    for key_id in candidates:
        entry = key_info.get(key_id)
        if not isinstance(entry, dict):
            continue
        for key_format, info in entry.items():
            if not isinstance(info, dict):
                continue
            uri = str(info.get("URI") or "")
            key_format_lower = str(key_format).lower()
            if "streamingkeydelivery" in key_format_lower:
                has_fairplay = True
                if uri and "P000000000" not in uri and not fairplay_uri:
                    fairplay_uri = uri
            if "edef8ba9" in key_format_lower or uri.lower().startswith(
                ("data:text/plain;base64,", "data:;base64,")
            ):
                if not uri:
                    continue
                if uri == WIDEVINE_DEFAULT_URI or "P000000000" in uri:
                    widevine_default = widevine_default or uri
                elif not widevine_uri:
                    widevine_uri = uri
        if widevine_uri and fairplay_uri:
            break
    if not widevine_uri:
        widevine_uri = widevine_default
    if not widevine_uri and not fairplay_uri:
        if has_fairplay:
            raise DrmFailure(
                "drm_protected",
                "该扩展音质仅提供当前未验证的 FairPlay 许可（ALAC c23 额度未获授权）；当前账号可改用会员 AAC 256K",
            )
        raise DrmFailure("track_unavailable", "Apple Music 扩展音质未提供可用许可地址")
    return {
        "variant_url": variant["uri"],
        "widevine_uri": widevine_uri,
        "fairplay_uri": fairplay_uri,
        "has_fairplay": has_fairplay,
    }


def validate_track_id(value: object) -> str:
    track_id = str(value or "").strip()
    if not re.fullmatch(r"[1-9]\d{0,18}", track_id):
        raise DrmFailure("track_unavailable", "缺少有效的 Apple Music 目录曲目 ID")
    return track_id


def safe_error_text(exc: BaseException) -> str:
    text = re.sub(r"(?i)(media-user-token|music-user-token|authorization|cookie)=?[^;\s]+", r"\1=<redacted>", str(exc))
    text = re.sub(r"[A-Za-z0-9_-]{40,}", "<redacted>", text)
    return text[:280]


def response_json(resp, *, code: str, message: str) -> dict:
    if not 200 <= resp.status_code < 300:
        raise DrmFailure(code, message)
    try:
        data = resp.json()
    except ValueError as exc:
        raise DrmFailure("network_error", "Apple Music 返回了无法解析的响应") from exc
    if not isinstance(data, dict):
        raise DrmFailure("network_error", "Apple Music 返回了无效的响应结构")
    return data


def get_developer_token(session) -> str:
    configured = os.environ.get("APPLE_DEVELOPER_TOKEN", "").strip()
    if configured:
        return configured
    candidates = [APPLE_MUSIC_HOMEPAGE, ITUNES_PLAYLIST_FALLBACK]
    script_path = ""
    for url in candidates:
        try:
            resp = session.get(url, timeout=(5, 20))
            if not resp.ok:
                continue
            match = re.search(r"/(assets/index[~-][^/\"']+\.js)", resp.text)
            if match:
                script_path = match.group(1)
                break
        except Exception:
            continue
    if not script_path:
        raise DrmFailure("network_error", "无法获取 Apple Music 网页播放配置")
    try:
        resp = session.get(
            f"{APPLE_MUSIC_HOMEPAGE}/{script_path.lstrip('/')}", timeout=(5, 30)
        )
    except Exception as exc:
        raise DrmFailure("network_error", "无法获取 Apple Music 网页播放配置") from exc
    if not resp.ok:
        raise DrmFailure("network_error", "无法获取 Apple Music 网页播放配置")
    matches = re.findall(
        r'["\'](eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)["\']',
        resp.text,
    )
    if not matches:
        raise DrmFailure("network_error", "Apple Music 网页播放配置中缺少开发者令牌")
    return matches[0]


def build_session(token: str, developer_token: str):
    import requests

    session = requests.Session()
    session.headers.update(
        {
            "accept": "*/*",
            "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
            "origin": APPLE_MUSIC_HOMEPAGE,
            "referer": APPLE_MUSIC_HOMEPAGE + "/",
            "user-agent": UA,
            "authorization": f"Bearer {developer_token}",
        }
    )
    session.cookies.set("media-user-token", token, domain=".apple.com", path="/")
    session.headers["Media-User-Token"] = token
    return session


def check_subscription(session, language: str) -> dict:
    try:
        resp = session.get(
            f"{AMP_API_URL}/v1/me/account",
            params={"meta": "subscription", "l": language},
            timeout=(5, 15),
        )
    except Exception as exc:
        raise DrmFailure("network_error", "连接 Apple Music 账号服务超时") from exc
    if resp.status_code in (401, 403):
        raise DrmFailure("login_required", "Apple Music 登录已失效或该授权不能用于网页播放")
    if resp.status_code == 429:
        raise DrmFailure("network_error", "Apple Music 账号服务请求过于频繁，请稍后重试")
    data = response_json(resp, code="network_error", message="Apple Music 账号服务暂不可用")
    subscription = ((data.get("meta") or {}).get("subscription") or {})
    if subscription.get("active") is False:
        raise DrmFailure("vip_required", "当前 Apple Music 账号没有有效的订阅")
    storefront = str(subscription.get("storefront") or "us").upper()
    return {"storefront": storefront, "active": subscription.get("active")}


def get_webplayback(session, track_id: str, language: str) -> dict:
    try:
        resp = session.post(
            WEBPLAYBACK_API_URL,
            json={"salableAdamId": track_id, "language": language},
            timeout=(5, 20),
        )
    except Exception as exc:
        raise DrmFailure("network_error", "连接 Apple Music 播放服务超时") from exc
    if resp.status_code in (401, 403):
        raise DrmFailure("login_required", "Apple Music 要求重新登录后才能获取会员整曲")
    if resp.status_code == 404:
        raise DrmFailure("track_unavailable", "该曲目在账号所在地区不可用")
    data = response_json(resp, code="network_error", message="Apple Music 播放服务暂不可用")
    songs = data.get("songList")
    if not isinstance(songs, list) or not songs:
        raise DrmFailure("vip_required", "当前账号无权获取该曲目的完整音频")
    return songs[0] if isinstance(songs[0], dict) else {}


def pick_legacy_asset(song: dict) -> tuple[str, str]:
    """按纯本地已验证明细挑选 legacy AAC 资产。

    优先选择可由 Kotone CKC 直接解密 cbc2 的 FairPlay ``30:cbcp256``（AAC 256K），
    其次 ``34:cbcp64``；没有 FairPlay 资产时再回退到 legacy Widevine。
    """
    assets = song.get("assets") if isinstance(song.get("assets"), list) else []
    for flavor in ("30:cbcp256", "34:cbcp64", "28:ctrp256", "32:ctrp64"):
        for asset in assets:
            if isinstance(asset, dict) and asset.get("flavor") == flavor and asset.get("URL"):
                return validate_remote_url(str(asset["URL"])), flavor
    raise DrmFailure("track_unavailable", "该曲目没有可用的会员 AAC 音频流")


def pick_fairplay_key(keys: list[dict[str, str]]) -> str:
    """从 HLS 密钥标签中取出 iTunes FairPlay ``skd://`` URI。"""
    for item in keys:
        if not isinstance(item, dict):
            continue
        uri = str(item.get("uri") or "")
        keyformat = str(item.get("keyformat") or "").lower()
        if uri.startswith("skd://") or "streamingkeydelivery" in keyformat:
            if not uri.startswith("skd://"):
                raise DrmFailure("drm_protected", "该曲目的 FairPlay 许可地址格式不受支持")
            return uri
    raise DrmFailure("drm_protected", "该曲目没有可用的 FairPlay 许可地址")


def download_bytes(session, url: str, max_bytes: int) -> bytes:
    validate_remote_url(url)
    with session.get(url, stream=True, timeout=(5, 30), allow_redirects=True) as resp:
        if resp.status_code in (401, 403):
            raise DrmFailure("login_required", "Apple Music 拒绝了当前登录会话")
        if resp.status_code == 404:
            raise DrmFailure("track_unavailable", "Apple Music 媒体资源不存在")
        if not resp.ok:
            raise DrmFailure("network_error", f"Apple Music 媒体下载失败（{resp.status_code}）")
        validate_remote_url(resp.url)
        total = 0
        chunks = []
        for chunk in resp.iter_content(64 * 1024):
            if not chunk:
                continue
            total += len(chunk)
            if total > max_bytes:
                raise DrmFailure("track_unavailable", "Apple Music 媒体分片超过大小限制")
            chunks.append(chunk)
        return b"".join(chunks)


def load_playlist(session, url: str, max_bytes: int, depth: int = 0) -> tuple[str, dict]:
    if depth > 2:
        raise DrmFailure("track_unavailable", "Apple Music 播放列表嵌套层级异常")
    raw = download_bytes(session, url, min(max_bytes, 2 * 1024 * 1024))
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise DrmFailure("track_unavailable", "Apple Music 播放列表编码无效") from exc
    parsed = parse_media_playlist(text, url)
    if parsed.get("master"):
        return load_playlist(session, parsed["variant"], max_bytes, depth + 1)
    return url, parsed


def get_content_key(session, track_id: str, key_uri: str, wvd_path: str, legacy: bool = True) -> str:
    try:
        from pywidevine import Cdm, Device, PSSH
        from pywidevine.license_protocol_pb2 import WidevinePsshData
    except Exception as exc:
        raise DrmFailure(
            "decrypt_failed",
            "服务端尚未安装 pywidevine，请执行 pip install -r requirements-apple-drm.txt",
        ) from exc

    wvd_file = Path(wvd_path)
    if not wvd_file.is_file():
        raise DrmFailure("decrypt_failed", "服务端缺少 Apple Music Widevine 设备文件")
    if key_uri.startswith("data:"):
        try:
            pssh_bytes = base64.b64decode(key_uri.split(",", 1)[1])
        except Exception as exc:
            raise DrmFailure("track_unavailable", "Apple Music 返回了无效的 Widevine 许可数据") from exc
    else:
        validate_remote_url(key_uri)
        try:
            resp = session.get(key_uri, timeout=(5, 20))
        except Exception as exc:
            raise DrmFailure("network_error", "获取 Apple Music Widevine 许可描述超时") from exc
        if not resp.ok:
            raise DrmFailure("track_unavailable", "获取 Apple Music Widevine 许可描述失败")
        pssh_bytes = resp.content

    try:
        cdm = Cdm.from_device(Device.loads(wvd_file.read_bytes()))
        session_id = cdm.open()
    except Exception as exc:
        raise DrmFailure("decrypt_failed", "初始化 Widevine 设备失败") from exc
    try:
        if legacy:
            # 与 musicdl 的 getdecryptionkeylegacy 一致：用 WidevinePsshData 包装
            # Apple 返回的 PSSH，再生成 STREAMING 请求。
            pssh_data = WidevinePsshData()
            pssh_data.algorithm = 1
            pssh_data.key_ids.append(pssh_bytes)
            pssh_obj = PSSH(pssh_data.SerializeToString())
        else:
            # Enhanced HLS 的会话密钥信息直接携带完整 PSSH，使用标准方式解析。
            try:
                pssh_obj = PSSH(pssh_bytes)
            except Exception:
                pssh_obj = PSSH(base64.b64encode(pssh_bytes).decode("ascii"))
        challenge = cdm.get_license_challenge(session_id, pssh_obj)
        payload = {
            "challenge": base64.b64encode(challenge).decode("ascii"),
            "key-system": "com.widevine.alpha",
            "uri": key_uri,
            "adamId": track_id,
            "isLibrary": False,
            "user-initiated": True,
        }
        try:
            resp = session.post(LICENSE_API_URL, json=payload, timeout=(5, 25))
        except Exception as exc:
            raise DrmFailure("network_error", "向 Apple Music 申请 Widevine 许可超时") from exc
        if resp.status_code in (401, 403):
            raise DrmFailure(
                "login_required",
                "Apple Music 拒绝了整曲许可；请确认使用 music.apple.com 的 media-user-token 且订阅有效",
            )
        if resp.status_code == 429:
            raise DrmFailure("network_error", "Apple Music 许可服务请求过于频繁，请稍后重试")
        data = response_json(resp, code="network_error", message="Apple Music 许可服务暂不可用")
        license_value = data.get("license")
        if not isinstance(license_value, str) or not license_value:
            raise DrmFailure("vip_required", "Apple Music 未授予该曲目的完整播放许可")
        try:
            cdm.parse_license(session_id, license_value)
            key = next(item for item in cdm.get_keys(session_id) if item.type == "CONTENT")
            key_hex = key.key.hex()
        except Exception as exc:
            raise DrmFailure("decrypt_failed", "Apple Music 许可解析失败") from exc
        if not re.fullmatch(r"[0-9a-fA-F]{32}", key_hex):
            raise DrmFailure("decrypt_failed", "Apple Music 返回了无效的内容密钥")
        return key_hex.lower()
    finally:
        try:
            cdm.close(session_id)
        except Exception:
            pass


def download_encrypted_media(
    session,
    playlist_url: str,
    playlist: dict,
    work_dir: Path,
    max_bytes: int,
) -> Path:
    encrypted_path = work_dir / "encrypted.m4a"
    total = 0

    def fetch_segment(segment: dict) -> bytes:
        url = segment["url"]
        byterange = segment.get("byterange")
        headers = None
        if byterange:
            offset, length = byterange
            if length <= 0 or offset < 0 or offset + length > max_bytes:
                raise DrmFailure("track_unavailable", "Apple Music 分片范围异常")
            headers = {"Range": f"bytes={offset}-{offset + length - 1}"}
        last_error: Exception | None = None
        for attempt in range(2):
            try:
                with session.get(
                    url,
                    headers=headers,
                    stream=True,
                    timeout=(5, 25),
                    allow_redirects=True,
                ) as resp:
                    if resp.status_code in (401, 403):
                        raise DrmFailure("login_required", "Apple Music 拒绝了当前媒体会话")
                    if resp.status_code not in (200, 206):
                        raise DrmFailure(
                            "network_error",
                            f"Apple Music 分片下载失败（{resp.status_code}）",
                        )
                    validate_remote_url(resp.url)
                    size = 0
                    chunks = []
                    for chunk in resp.iter_content(128 * 1024):
                        if not chunk:
                            continue
                        size += len(chunk)
                        if size > 16 * 1024 * 1024:
                            raise DrmFailure("track_unavailable", "Apple Music 单个媒体分片过大")
                        chunks.append(chunk)
                    return b"".join(chunks)
            except DrmFailure:
                raise
            except Exception as exc:
                last_error = exc
                if attempt == 0:
                    time.sleep(0.25)
        raise DrmFailure("network_error", "下载 Apple Music 音频分片超时") from last_error

    with encrypted_path.open("wb") as target:
        if playlist.get("init"):
            init_range = playlist.get("init_byterange")
            if init_range:
                chunk = fetch_segment({"url": playlist["init"], "byterange": init_range})
            else:
                chunk = download_bytes(session, playlist["init"], max_bytes - total)
            total += len(chunk)
            target.write(chunk)
        segments = playlist["segments"]
        with ThreadPoolExecutor(max_workers=min(6, max(1, len(segments)))) as pool:
            for chunk in pool.map(fetch_segment, segments):
                total += len(chunk)
                if total > max_bytes:
                    raise DrmFailure("track_unavailable", "该曲目音频超过服务端大小限制")
                target.write(chunk)
    if total < 128:
        raise DrmFailure("track_unavailable", "Apple Music 返回的音频内容为空")
    return encrypted_path


def run_command(args: list[str], timeout: int = 90) -> subprocess.CompletedProcess:
    return subprocess.run(
        args,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
        check=False,
    )


def decrypt_and_remux(
    encrypted_path: Path,
    output_path: Path,
    work_dir: Path,
    key_hex: str,
    ffmpeg: str,
) -> None:
    remuxed = work_dir / "decrypted.m4a"
    command = [
        ffmpeg,
        "-loglevel",
        "error",
        "-y",
        "-decryption_key",
        key_hex,
        "-i",
        str(encrypted_path),
        "-vn",
        "-c",
        "copy",
        "-movflags",
        "+faststart",
        "-f",
        "ipod",
        str(remuxed),
    ]
    try:
        result = run_command(command)
    except FileNotFoundError as exc:
        raise DrmFailure(
            "decrypt_failed",
            "服务端未安装 ffmpeg，无法解密 Apple Music 音频",
        ) from exc
    except subprocess.TimeoutExpired as exc:
        raise DrmFailure("decrypt_failed", "Apple Music 音频解密超时") from exc
    if result.returncode != 0 or not remuxed.is_file() or remuxed.stat().st_size < 1024:
        detail = (result.stderr or "").strip().splitlines()
        tail = detail[-1][:120] if detail else ""
        print(f"[apple-drm] ffmpeg failed: {tail}", file=sys.stderr)
        # Bento4 可用时作为兼容回退，随后仍需重新封装为普通 M4A。
        mp4decrypt = os.environ.get("APPLE_DRM_MP4DECRYPT", "mp4decrypt")
        plain = work_dir / "plain.m4a"
        try:
            fallback = run_command(
                [mp4decrypt, "--key", f"1:{key_hex}", str(encrypted_path), str(plain)]
            )
        except (FileNotFoundError, subprocess.TimeoutExpired):
            fallback = None
        if fallback is None or fallback.returncode != 0 or not plain.is_file():
            raise DrmFailure("decrypt_failed", "Apple Music 音频解密失败")
        try:
            remux = run_command(
                [
                    ffmpeg,
                    "-loglevel",
                    "error",
                    "-y",
                    "-i",
                    str(plain),
                    "-vn",
                    "-c",
                    "copy",
                    "-movflags",
                    "+faststart",
                    "-f",
                    "ipod",
                    str(remuxed),
                ]
            )
        except subprocess.TimeoutExpired as exc:
            raise DrmFailure("decrypt_failed", "Apple Music 音频封装超时") from exc
        if remux.returncode != 0 or not remuxed.is_file() or remuxed.stat().st_size < 1024:
            raise DrmFailure("decrypt_failed", "Apple Music 音频封装失败")
    output_path.parent.mkdir(parents=True, exist_ok=True)
    os.replace(remuxed, output_path)


def probe_audio(output_path: Path) -> dict:
    ffprobe = os.environ.get("APPLE_DRM_FFPROBE", "ffprobe")
    try:
        result = run_command(
            [
                ffprobe,
                "-v",
                "error",
                "-show_entries",
                "format=duration:stream=codec_name,codec_type",
                "-of",
                "json",
                str(output_path),
            ],
            timeout=20,
        )
    except (FileNotFoundError, subprocess.TimeoutExpired):
        return {}
    if result.returncode != 0:
        return {}
    try:
        data = json.loads(result.stdout)
    except ValueError:
        return {}
    audio = next(
        (
            stream
            for stream in data.get("streams", [])
            if isinstance(stream, dict) and stream.get("codec_type") == "audio"
        ),
        {},
    )
    try:
        duration_ms = int(float((data.get("format") or {}).get("duration") or 0) * 1000)
    except (TypeError, ValueError):
        duration_ms = 0
    return {"durationMs": duration_ms, "codec": str(audio.get("codec_name") or "")}


def _load_fairplay_local():
    """加载本地 FairPlay 模块（支持 `python server/apple_music_drm.py` 与包内导入）。"""
    try:
        from . import fairplay_local
    except ImportError:
        import fairplay_local  # type: ignore
    return fairplay_local


def decrypt_track(request: dict) -> dict:
    track_id = validate_track_id(request.get("trackId"))
    token = str(request.get("mediaUserToken") or "").strip()
    if len(token) < 20 or len(token) > 8192 or re.search(r"[\s\x00-\x1f\x7f]", token):
        raise DrmFailure("login_required", "缺少有效的 Apple Music 授权令牌")
    language = str(request.get("language") or "zh-Hans-CN")[:32]
    output_raw = str(request.get("outputPath") or "").strip()
    if not output_raw:
        raise DrmFailure("decrypt_failed", "解码服务未配置输出路径")
    output_path = Path(output_raw).resolve()
    if output_path.suffix.lower() != ".m4a":
        raise DrmFailure("decrypt_failed", "解码服务输出格式无效")
    max_bytes = int(request.get("maxBytes") or os.environ.get("APPLE_DRM_MAX_BYTES") or 80 * 1024 * 1024)
    max_bytes = max(1024 * 1024, min(max_bytes, 160 * 1024 * 1024))
    wvd_path = str(
        request.get("wvdPath")
        or os.environ.get("APPLE_DRM_WVD_FILE")
        or Path(__file__).with_name("apple_music_device.wvd")
    )
    ffmpeg = str(request.get("ffmpeg") or os.environ.get("APPLE_DRM_FFMPEG") or "ffmpeg")
    codec = str(request.get("codec") or "aac-legacy").strip().lower()
    if codec in ("aac-256", "legacy", "vip"):
        codec = "aac-legacy"
    if codec in ("alac", "aac", "aac-he", "atmos"):
        raise DrmFailure(
            "quality_unsupported",
            "当前纯本地整曲解码仅支持会员 AAC 256K；该账号的 ALAC/FairPlay cbcs 音质暂不可用",
        )
    if codec not in ("aac-legacy", "aac-he-legacy"):
        raise DrmFailure("quality_unsupported", "Apple Music 整曲解码不支持所选音质")

    try:
        import requests  # noqa: F401
    except Exception as exc:
        raise DrmFailure(
            "decrypt_failed",
            "服务端尚未安装 requests，请执行 pip install -r requirements-apple-drm.txt",
        ) from exc

    output_path.parent.mkdir(parents=True, exist_ok=True)
    work_dir = Path(tempfile.mkdtemp(prefix=".apple-drm-", dir=str(output_path.parent)))
    session = None
    try:
        session_probe = __import__("requests").Session()
        session_probe.headers.update({"user-agent": UA, "accept-language": "zh-CN,zh;q=0.9"})
        developer_token = get_developer_token(session_probe)
        session = build_session(token, developer_token)
        account = check_subscription(session, language)
        song = {}
        used_fairplay = False
        if codec in ("aac-legacy", "aac-he-legacy"):
            song = get_webplayback(session, track_id, language)
            stream_url, flavor = pick_legacy_asset(song)
            playlist_url, playlist = load_playlist(session, stream_url, max_bytes)
            keys = playlist.get("keys") or []
            encrypted_path = download_encrypted_media(session, playlist_url, playlist, work_dir, max_bytes)
            if flavor in ("30:cbcp256", "34:cbcp64"):
                fairplay_local = _load_fairplay_local()
                key_uri = pick_fairplay_key(keys)
                try:
                    fairplay_key = fairplay_local.fetch_fairplay_key(session, track_id, key_uri)
                    source_bytes = encrypted_path.read_bytes()
                    m4a_bytes = fairplay_local.decrypt_cbc2_fmp4(source_bytes, fairplay_key)
                except fairplay_local.FairPlayError as exc:
                    raise DrmFailure(exc.code, exc.message) from exc
                output_path.write_bytes(m4a_bytes)
                used_fairplay = True
            else:
                key_uri = choose_widevine_key(keys)
                key_hex = get_content_key(session, track_id, key_uri, wvd_path, legacy=True)
                decrypt_and_remux(encrypted_path, output_path, work_dir, key_hex, ffmpeg)
        else:
            raise DrmFailure("quality_unsupported", "该音质当前不可用，请选择会员 AAC 256K")
        if not output_path.is_file() or output_path.stat().st_size < 1024:
            raise DrmFailure("decrypt_failed", "Apple Music 解码输出为空")
        probe = probe_audio(output_path)
        metadata = ((song.get("assets") or [{}])[0].get("metadata") or {}) if song else {}
        return {
            "ok": True,
            "outputPath": str(output_path),
            "bytes": output_path.stat().st_size,
            "codec": probe.get("codec") or "aac",
            "durationMs": probe.get("durationMs") or 0,
            "title": str(metadata.get("itemName") or ""),
            "artist": str(metadata.get("artistName") or ""),
            "album": str(metadata.get("playlistName") or ""),
            "flavor": flavor,
            "requestedCodec": codec,
            "storefront": account.get("storefront") or "",
            "decryption": "fairplay-local" if used_fairplay else "widevine",
        }
    finally:
        if session is not None:
            try:
                session.close()
            except Exception:
                pass
        shutil.rmtree(work_dir, ignore_errors=True)


def emit(payload: dict) -> None:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def run_selftest() -> None:
    key = (
        'data:text/plain;base64,AAAAOHBzc2gAAAAA7e+LqXnWSs6jyCfc1R0h7QAAABgSEAAAAAAAAAAA'
        'czEvZTEgICBI88aJmwY='
    )
    master = (
        "#EXTM3U\n"
        "#EXT-X-STREAM-INF:BANDWIDTH=256000,CODECS=\"mp4a.40.2\"\n"
        "audio/media.m3u8\n"
    )
    parsed_master = parse_media_playlist(master, "https://hls.itunes.apple.com/a/master.m3u8")
    assert parsed_master["master"] is True
    assert parsed_master["variant"] == "https://hls.itunes.apple.com/a/audio/media.m3u8"
    media = (
        "#EXTM3U\n"
        "#EXT-X-MAP:URI=\"init.mp4\"\n"
        f'#EXT-X-KEY:METHOD=SAMPLE-AES-CTR,URI="{key}",'
        f'KEYFORMAT="{WIDEVINE_KEYFORMAT}"\n'
        "#EXTINF:4.0,\nseg-1.m4s\n"
        "#EXTINF:4.0,\nseg-2.m4s\n"
        "#EXT-X-ENDLIST\n"
    )
    parsed = parse_media_playlist(media, "https://hls.itunes.apple.com/a/audio/media.m3u8")
    assert parsed["master"] is False
    assert parsed["init"] == "https://hls.itunes.apple.com/a/audio/init.mp4"
    assert len(parsed["segments"]) == 2
    assert choose_widevine_key(parsed["keys"]) == key
    legacy_key = "data:;base64,AAAAAB/uu9cAHYQ+GCsuuw=="
    legacy_media = (
        "#EXTM3U\n"
        "#EXT-X-VERSION:7\n"
        '#EXT-X-MAP:URI="init.mp4",BYTERANGE="1006@0"\n'
        f'#EXT-X-KEY:METHOD=ISO-23001-7,URI="{legacy_key}"\n'
        "#EXTINF:9.98,\n#EXT-X-BYTERANGE:100@1006\nseg.m4s\n"
        "#EXT-X-ENDLIST\n"
    )
    parsed_legacy = parse_media_playlist(
        legacy_media, "https://hls.itunes.apple.com/a/audio/legacy.m3u8"
    )
    assert parsed_legacy["keys"] == [
        {"method": "ISO-23001-7", "uri": legacy_key, "keyformat": ""}
    ]
    assert choose_widevine_key(parsed_legacy["keys"]) == legacy_key
    fairplay_uri = "skd://itunes.apple.com/afs_1_31_a_/v4/test"
    assert pick_fairplay_key(
        [{"method": "SAMPLE-AES", "uri": fairplay_uri, "keyformat": "com.apple.streamingkeydelivery"}]
    ) == fairplay_uri
    for bad_keys, expected_code in (
        ([{"method": "SAMPLE-AES", "uri": "https://example.test/key", "keyformat": "com.apple.streamingkeydelivery"}], "drm_protected"),
        ([{"method": "ISO-23001-7", "uri": legacy_key, "keyformat": ""}], "drm_protected"),
    ):
        try:
            pick_fairplay_key(bad_keys)
            raise AssertionError("unexpectedly accepted non-FairPlay key")
        except DrmFailure as exc:
            assert exc.code == expected_code
    song_with_both = {
        "assets": [
            {"flavor": "28:ctrp256", "URL": "https://audio-ssl.itunes.apple.com/widevine.m3u8"},
            {"flavor": "30:cbcp256", "URL": "https://audio-ssl.itunes.apple.com/fairplay.m3u8"},
            {"flavor": "34:cbcp64", "URL": "https://audio-ssl.itunes.apple.com/low.m3u8"},
        ]
    }
    assert pick_legacy_asset(song_with_both) == (
        "https://audio-ssl.itunes.apple.com/fairplay.m3u8",
        "30:cbcp256",
    )
    assert pick_legacy_asset({"assets": [{"flavor": "28:ctrp256", "URL": "https://audio-ssl.itunes.apple.com/widevine.m3u8"}]})[1] == "28:ctrp256"
    # ALAC/未支持的扩展音质必须在发起网络请求前明确拒绝，不得回退成 AAC 冒充。
    for unsupported in ("alac", "aac", "aac-he", "atmos"):
        try:
            decrypt_track(
                {
                    "trackId": "1440857781",
                    "mediaUserToken": "x" * 24,
                    "codec": unsupported,
                    "outputPath": str(Path(tempfile.gettempdir()) / "unused-apple-drm-test.m4a"),
                }
            )
            raise AssertionError(f"unexpectedly accepted codec {unsupported}")
        except DrmFailure as exc:
            assert exc.code == "quality_unsupported", (unsupported, exc.code)
    try:
        choose_widevine_key(
            [
                {
                    "method": "SAMPLE-AES",
                    "uri": "skd://itunes.apple.com/p1/c6",
                    "keyformat": "com.apple.streamingkeydelivery",
                }
            ]
        )
        raise AssertionError("unexpectedly accepted FairPlay-only key")
    except DrmFailure as exc:
        assert exc.code == "drm_protected"
    try:
        choose_widevine_key(
            [{"method": "SAMPLE-AES", "uri": legacy_key, "keyformat": ""}]
        )
        raise AssertionError("unexpectedly accepted non-ISO-23001-7 inline key")
    except DrmFailure as exc:
        assert exc.code == "track_unavailable"
    ranged = (
        "#EXTM3U\n"
        '#EXT-X-MAP:URI="r.mp4",BYTERANGE="1020@0"\n'
        "#EXTINF:1.0,\n#EXT-X-BYTERANGE:100@0\nr.mp4\n"
        "#EXTINF:1.0,\n#EXT-X-BYTERANGE:200\nr.mp4\n"
        "#EXT-X-ENDLIST\n"
    )
    parsed_range = parse_media_playlist(ranged, "https://hls.itunes.apple.com/a/r.m3u8")
    assert parsed_range["init_byterange"] == (0, 1020)
    assert parsed_range["segments"][0]["byterange"] == (0, 100)
    assert parsed_range["segments"][1]["byterange"] == (100, 200)
    key_info = {
        "2": {WIDEVINE_KEYFORMAT: {"URI": key}},
        "1": {"com.apple.streamingkeydelivery": {"URI": "skd://itunes.apple.com/p1/c6"}},
    }
    asset_info = {
        "stable-alac": {
            "GROUP-ID": "audio-alac-stereo-44100-24",
            "AUDIO-SESSION-KEY-IDS": ["1", "2"],
        }
    }
    enhanced_master = (
        "#EXTM3U\n"
        "#EXT-X-SESSION-DATA:DATA-ID=\"com.apple.hls.AudioSessionKeyInfo\",VALUE=\""
        + base64.b64encode(json.dumps(key_info).encode()).decode()
        + "\"\n"
        "#EXT-X-SESSION-DATA:DATA-ID=\"com.apple.hls.audioAssetMetadata\",VALUE=\""
        + base64.b64encode(json.dumps(asset_info).encode()).decode()
        + "\"\n"
        '#EXT-X-STREAM-INF:AVERAGE-BANDWIDTH=259000,CODECS="mp4a.40.2",STABLE-VARIANT-ID="stable-aac",AUDIO="audio-stereo-256"\n'
        "aac.m3u8\n"
        '#EXT-X-STREAM-INF:AVERAGE-BANDWIDTH=1600000,CODECS="alac",STABLE-VARIANT-ID="stable-alac",AUDIO="audio-alac-stereo-44100-24"\n'
        "alac.m3u8\n"
    )
    session_data, variants = parse_enhanced_master(enhanced_master, "https://hls.itunes.apple.com/a/master.m3u8")
    assert pick_enhanced_variant(variants, "alac")["stable_variant_id"] == "stable-alac"
    assert pick_enhanced_variant(variants, "aac")["stable_variant_id"] == "stable-aac"
    decoded_info = decode_session_json(session_data, "com.apple.hls.AudioSessionKeyInfo")
    assert decoded_info["2"][WIDEVINE_KEYFORMAT]["URI"] == key
    assert parse_attributes('A=1,B="x,y",C=z') == {"A": "1", "B": "x,y", "C": "z"}
    assert validate_remote_url("https://audio-ssl.itunes.apple.com/test.m4a")
    for bad in (
        "http://audio-ssl.itunes.apple.com/test.m4a",
        "https://127.0.0.1/test.m4a",
        "https://evil.example/test.m4a",
        "file:///etc/passwd",
    ):
        try:
            validate_remote_url(bad)
            raise AssertionError(f"unexpectedly allowed {bad}")
        except DrmFailure:
            pass
    assert validate_track_id("1440857781") == "1440857781"
    for bad_id in ("", "i.private", "0", "../1"):
        try:
            validate_track_id(bad_id)
            raise AssertionError(f"unexpectedly allowed {bad_id}")
        except DrmFailure:
            pass
    device = Path(__file__).with_name("apple_music_device.wvd")
    assert device.is_file() and device.stat().st_size > 1024
    print("[OK] Apple DRM worker self-test passed")


def run_cdm_selftest() -> None:
    import requests  # noqa: F401
    from pywidevine import Cdm, Device, PSSH
    from pywidevine.license_protocol_pb2 import WidevinePsshData

    device = Device.loads(Path(__file__).with_name("apple_music_device.wvd").read_bytes())
    cdm = Cdm.from_device(device)
    session_id = cdm.open()
    try:
        key = (
            'data:text/plain;base64,AAAAOHBzc2gAAAAA7e+LqXnWSs6jyCfc1R0h7QAAABgSEAAAAAAAAAAA'
            'czEvZTEgICBI88aJmwY='
        )
        pssh_data = WidevinePsshData()
        pssh_data.algorithm = 1
        pssh_data.key_ids.append(base64.b64decode(key.split(",", 1)[1]))
        challenge = cdm.get_license_challenge(
            session_id, PSSH(pssh_data.SerializeToString())
        )
        assert challenge and len(challenge) > 500
    finally:
        cdm.close(session_id)
    print("[OK] Apple DRM Widevine CDM device challenge self-test passed")


def main() -> int:
    for stream in (sys.stdin, sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8")
        except Exception:
            pass
    if "--selftest" in sys.argv:
        run_selftest()
        return 0
    if "--selftest-cdm" in sys.argv:
        run_cdm_selftest()
        return 0
    raw = sys.stdin.read(131072)
    try:
        request = json.loads(raw)
        if not isinstance(request, dict):
            raise ValueError("request must be object")
    except Exception:
        emit({"ok": False, "code": "track_unavailable", "message": "解码请求格式无效"})
        return 0
    try:
        result = decrypt_track(request)
        emit(result)
    except DrmFailure as exc:
        emit({"ok": False, "code": exc.code, "message": exc.message})
    except Exception as exc:
        print(f"[apple-drm] unexpected error: {safe_error_text(exc)}", file=sys.stderr)
        emit({"ok": False, "code": "decrypt_failed", "message": "Apple Music 音频解码失败"})
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
