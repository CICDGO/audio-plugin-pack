#!/usr/bin/env python3
"""汽水音乐（Soda）会员原声取流与 Spade 解密工作进程。

官方会员链路参考 CharlesPikachu/musicdl 的 SodaMusicClient：
账号 Cookie/设备信息 -> /luna/pc/track_v2 -> url_player_info ->
PlayInfoList(MainPlayUrl + PlayAuth) -> Spade key 提取 -> CENC 样本解密。
"""

from __future__ import annotations

import base64
import ipaddress
import json
import os
import re
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
from pathlib import Path
from urllib.parse import urlencode, urlsplit


UA = "LunaPC/3.4.0(388267242)"
DEFAULT_IID = "850377327519292"
DEFAULT_DEVICE_ID = "3753066532709850"
DEFAULT_X_HELIOS = "SicAACJWDNiSHEX4DSBVXo3+TNXAHXt9Af6CkPaMTmSX1Jcg"
DEFAULT_X_MEDUSA = (
    "GBR+aez8IZPMw6JSzT62GUzbH3GODwMBg7ZESAAAAQk/GduVkAZWRUCTX0SGSLVDDQ/gYOFKM/adGsI29F3FyR/OAoj+AK7fOY1Pe1po0w3w850g3Y0xvZOEl35RaWIynTM+dvmKmsQLoBG2LPT9eoaLqF8pi6MjvRdIJK8PMnnwDYrreh4OQ85zqzZdCFytOf6cXPH4NImgdUgBceuFfUtCN8ZdI3bRTDD28J8OxDK8vsWjdzimSPNTIe6C2EKel/U+PcqXfkbs/ZWCvHyxmqgrLfu5tHAtnXuEbQf6J53G8I6wdY8JQ5wm8+7o37XUiWC8FCB6y+09/aB9q4LTwNEMOlv50fAQg/bT9RgB6+7jF+7RXZyIuNkXAuJb2uZeBSzfJVvw6VITls5AFSOdNu376GqKGm4T6M8V9HzT2L8cW8smYgNG6HJPjd3iVVcv8fjeJeAGolEPMBbBvbAjJCSQAOY6jo/RGbRvOUsDyZgJ6fEp8ncjXIcK6Nw1GSPOv7AXWILqyt5sBpFDvPlpJTqih5TWbmWSEBc52+OPX2DJKknmz4qBPrRdJ7QvtxA5nrLDBjc3doDJa2iv1FE/7nUQoGJ5njCFw2BYfT9LE3kxDVUtWzmYLtxzkFGpuhGdAuRYSSC2LiCgbGcaqIkDrUpa2yaVZNimFJi3s08+OCUllT5aQQIh/mv02EEXGXi1IV7UCWqTNEdzjZrat6P2rNQbG0DYXvj3sbTJX8+7mS/c6LD5sWZ4UjKiVo4PMRknYHv3syjwX4VuvF49u/+fHYWtv72Y+buTO0iuGDxIiOk6kNElV895F40J6WpZ59nPpg7Qum8ndQHko5xqtdAXIB/l//3/v+/3//8AAA=="
)


class SodaFailure(Exception):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


class SpadeDecryptor:
    @staticmethod
    def bitcount(n: int) -> int:
        n = (n & 0xFFFFFFFF) - (((n & 0xFFFFFFFF) >> 1) & 0x55555555)
        n = (n & 0x33333333) + ((n >> 2) & 0x33333333)
        return (((n + (n >> 4)) & 0x0F0F0F0F) * 0x01010101) >> 24

    @staticmethod
    def decodebase36(c: int) -> int:
        if 48 <= c <= 57:
            return c - 48
        if 97 <= c <= 122:
            return c - 97 + 10
        return 0xFF

    @staticmethod
    def decryptspadeinner(spade_key_bytes: bytes) -> bytearray:
        result = bytearray(len(spade_key_bytes))
        buff = bytearray([0xFA, 0x55]) + bytearray(spade_key_bytes)
        for i in range(len(result)):
            v = (spade_key_bytes[i] ^ buff[i]) - SpadeDecryptor.bitcount(i) - 21
            result[i] = v if v >= 0 else v % 255
        return result

    @classmethod
    def extractkey(cls, play_auth_str: str) -> str | None:
        try:
            bytes_data = bytearray(base64.b64decode(play_auth_str))
        except Exception:
            return None
        if len(bytes_data) < 3:
            return None
        padding_len = (bytes_data[0] ^ bytes_data[1] ^ bytes_data[2]) - 48
        if padding_len < 0 or len(bytes_data) < padding_len + 2:
            return None
        inner = cls.decryptspadeinner(bytes(bytes_data[1 : len(bytes_data) - padding_len]))
        if not inner:
            return None
        end_index = 1 + (len(bytes_data) - padding_len - 2) - cls.decodebase36(inner[0])
        if end_index <= 1 or end_index > len(inner):
            return None
        try:
            return inner[1:end_index].decode("utf-8")
        except UnicodeDecodeError:
            return None


class AudioDecryptor:
    @staticmethod
    def readuint32be(data: bytes | bytearray, offset: int) -> int:
        return struct.unpack(">I", data[offset : offset + 4])[0]

    @staticmethod
    def findbox(data: bytes | bytearray, box_type: str, start: int = 0, end: int | None = None):
        pos = start
        end = len(data) if end is None else end
        while pos + 8 <= end:
            size = AudioDecryptor.readuint32be(data, pos)
            if size < 8:
                break
            current = bytes(data[pos + 4 : pos + 8]).decode("ascii", errors="ignore")
            if current == box_type:
                return {"offset": pos, "size": size, "data": bytes(data[pos + 8 : pos + size])}
            pos += size
        return None

    @staticmethod
    def decrypt(file_data: bytes | bytearray, play_auth: str) -> tuple[bytes, bool]:
        from Crypto.Cipher import AES

        hex_key = SpadeDecryptor.extractkey(play_auth)
        if not hex_key or not re.fullmatch(r"[0-9a-fA-F]{32}", hex_key):
            return bytes(file_data), False
        data = bytearray(file_data)
        moov = AudioDecryptor.findbox(data, "moov")
        if not moov:
            return bytes(data), False
        senc = AudioDecryptor.findbox(data, "senc", moov["offset"] + 8, moov["offset"] + moov["size"])
        trak = AudioDecryptor.findbox(data, "trak", moov["offset"] + 8, moov["offset"] + moov["size"])
        if not trak:
            return bytes(data), False
        mdia = AudioDecryptor.findbox(data, "mdia", trak["offset"] + 8, trak["offset"] + trak["size"])
        if not mdia:
            return bytes(data), False
        minf = AudioDecryptor.findbox(data, "minf", mdia["offset"] + 8, mdia["offset"] + mdia["size"])
        if not minf:
            return bytes(data), False
        stbl = AudioDecryptor.findbox(data, "stbl", minf["offset"] + 8, minf["offset"] + minf["size"])
        if not stbl:
            return bytes(data), False
        stsz = AudioDecryptor.findbox(data, "stsz", stbl["offset"] + 8, stbl["offset"] + stbl["size"])
        if not stsz:
            return bytes(data), False
        stsz_data = stsz["data"]
        sample_size_fixed = struct.unpack(">I", stsz_data[4:8])[0]
        sample_count = struct.unpack(">I", stsz_data[8:12])[0]
        if sample_size_fixed:
            sample_sizes = [sample_size_fixed] * sample_count
        else:
            sample_sizes = [
                struct.unpack(">I", stsz_data[12 + i * 4 : 16 + i * 4])[0]
                for i in range(sample_count)
            ]
        if not senc:
            senc = AudioDecryptor.findbox(data, "senc", stbl["offset"] + 8, stbl["offset"] + stbl["size"])
        if not senc:
            return bytes(data), False
        senc_body = senc["data"]
        senc_flags = struct.unpack(">I", senc_body[0:4])[0] & 0x00FFFFFF
        senc_sample_count = struct.unpack(">I", senc_body[4:8])[0]
        ivs = []
        ptr = 8
        for _ in range(senc_sample_count):
            if ptr + 8 > len(senc_body):
                break
            ivs.append(senc_body[ptr : ptr + 8] + b"\x00" * 8)
            ptr += 8
            if senc_flags & 0x02:
                if ptr + 2 > len(senc_body):
                    break
                sub_count = struct.unpack(">H", senc_body[ptr : ptr + 2])[0]
                ptr += 2 + sub_count * 6
        mdat = AudioDecryptor.findbox(data, "mdat")
        if not mdat:
            return bytes(data), False
        key_bytes = bytes.fromhex(hex_key)
        decrypted = bytearray()
        read_ptr = mdat["offset"] + 8
        for i, sample_size in enumerate(sample_sizes):
            chunk = bytes(data[read_ptr : read_ptr + sample_size])
            if i < len(ivs):
                cipher = AES.new(key_bytes, AES.MODE_CTR, nonce=b"", initial_value=ivs[i])
                decrypted.extend(cipher.decrypt(chunk))
            else:
                decrypted.extend(chunk)
            read_ptr += sample_size
        stsd = AudioDecryptor.findbox(data, "stsd", stbl["offset"] + 8, stbl["offset"] + stbl["size"])
        if stsd:
            original = bytes(data[stsd["offset"] : stsd["offset"] + stsd["size"]])
            data[stsd["offset"] : stsd["offset"] + stsd["size"]] = original.replace(b"enca", b"mp4a", 1)
        if len(decrypted) == mdat["size"] - 8:
            data[mdat["offset"] + 8 : mdat["offset"] + mdat["size"]] = decrypted
        return bytes(data), True


def is_public_https(url: str) -> bool:
    try:
        parsed = urlsplit(str(url or ""))
        host = (parsed.hostname or "").strip().lower()
        if parsed.scheme != "https" or not host or parsed.username or parsed.password:
            return False
        try:
            ip = ipaddress.ip_address(host)
            if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved or ip.is_multicast:
                return False
            return True
        except ValueError:
            infos = socket.getaddrinfo(host, 443, type=socket.SOCK_STREAM)
            for info in infos:
                ip = ipaddress.ip_address(info[4][0])
                if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved or ip.is_multicast:
                    return False
            return bool(infos)
    except Exception:
        return False


def parse_auth(raw: object) -> dict:
    if isinstance(raw, dict):
        info = raw
    else:
        text = str(raw or "").strip()
        if text.startswith("{"):
            try:
                info = json.loads(text)
            except ValueError:
                info = {"cookies": text}
        else:
            info = {"cookies": text}
    if not isinstance(info, dict):
        info = {}
    cookie_value = (
        info.get("cookies")
        or info.get("cookie")
        or info.get("Cookies")
        or info.get("Cookie")
        or ""
    )
    if isinstance(cookie_value, dict):
        cookie_header = "; ".join(f"{k}={v}" for k, v in cookie_value.items())
    else:
        cookie_header = str(cookie_value or "").strip()
    return {
        "cookie": cookie_header,
        "iid": str(info.get("iid") or DEFAULT_IID),
        "device_id": str(info.get("device_id") or info.get("device-id") or DEFAULT_DEVICE_ID),
        "x_helios": str(info.get("x_helios") or info.get("x-helios") or info.get("X-Helios") or DEFAULT_X_HELIOS),
        "x_medusa": str(info.get("x_medusa") or info.get("x-medusa") or info.get("X-Medusa") or DEFAULT_X_MEDUSA),
    }


def build_headers(auth: dict) -> dict[str, str]:
    headers = {
        "User-Agent": UA,
        "Content-Type": "application/json; charset=utf-8",
        "X-Luna-Background-Type": "foreground",
        "X-Luna-Is-Background-Req": "0",
        "X-Luna-Is-Local-User": "1",
        "Accept": "application/json",
        "Referer": "https://music.douyin.com/",
    }
    if auth["cookie"]:
        headers["Cookie"] = auth["cookie"]
        headers["X-Helios"] = auth["x_helios"]
        headers["X-Medusa"] = auth["x_medusa"]
    return headers


def get_audio_list(track_id: str, auth: dict, timeout: tuple[int, int]) -> list[dict]:
    import requests

    session = requests.Session()
    session.headers.update(build_headers(auth))
    params = {
        "aid": "386088",
        "app_name": "luna_pc",
        "region": "cn",
        "geo_region": "cn",
        "os_region": "cn",
        "sim_region": "",
        "device_id": auth["device_id"],
        "cdid": "",
        "iid": auth["iid"],
        "version_name": "3.4.0",
        "version_code": "30040000",
        "channel": "official",
        "build_mode": "master",
        "network_carrier": "",
        "ac": "wifi",
        "tz_name": "Asia/Shanghai",
        "resolution": "",
        "device_platform": "windows",
        "device_type": "Windows",
        "os_version": "Windows 10 Education",
        "fp": auth["device_id"],
    }
    body = {
        "track_id": track_id,
        "media_type": "track",
        "queue_type": "search_one_track",
        "scene_name": "search",
    }
    try:
        resp = session.post(
            "https://api.qishui.com/luna/pc/track_v2?" + urlencode(params),
            data=json.dumps(body, ensure_ascii=False, separators=(",", ":")),
            timeout=timeout,
        )
    except Exception as exc:
        raise SodaFailure("network_error", "连接汽水音乐播放服务超时") from exc
    if resp.status_code in (401, 403):
        raise SodaFailure("login_required", "汽水音乐登录已失效或缺少会员授权")
    if resp.status_code == 429:
        raise SodaFailure("network_error", "汽水音乐请求过于频繁，请稍后重试")
    if not resp.ok:
        raise SodaFailure("network_error", f"汽水音乐播放服务暂不可用（{resp.status_code}）")
    try:
        track = resp.json()
    except ValueError as exc:
        raise SodaFailure("network_error", "汽水音乐返回了无法解析的响应") from exc
    player_url = (((track or {}).get("track_player") or {}).get("url_player_info") or "").strip()
    if not player_url:
        meta = ((track or {}).get("track") or {})
        if meta.get("id") or (track or {}).get("id"):
            raise SodaFailure("vip_required", "当前汽水音乐账号没有该曲目的完整播放权限")
        raise SodaFailure("track_unavailable", "汽水音乐未返回该曲目的播放信息")
    if not is_public_https(player_url):
        raise SodaFailure("track_unavailable", "汽水音乐返回了不受支持的播放信息地址")
    try:
        info_resp = session.get(player_url, timeout=timeout)
    except Exception as exc:
        raise SodaFailure("network_error", "获取汽水音乐播放流列表超时") from exc
    if info_resp.status_code in (401, 403):
        raise SodaFailure("login_required", "汽水音乐拒绝了当前播放会话")
    if not info_resp.ok:
        raise SodaFailure("network_error", "汽水音乐播放流列表获取失败")
    try:
        info = info_resp.json()
    except ValueError as exc:
        raise SodaFailure("network_error", "汽水音乐播放流列表格式无效") from exc
    play_list = (((info or {}).get("Result") or {}).get("Data") or {}).get("PlayInfoList") or []
    return [row for row in play_list if isinstance(row, dict)]


def choose_and_download(
    play_list: list[dict],
    auth: dict,
    max_bytes: int,
    timeout: tuple[int, int],
) -> tuple[bytes, dict]:
    import requests

    ranked = sorted(
        (row for row in play_list if row.get("MainPlayUrl") or row.get("BackupPlayUrl")),
        key=lambda row: (float(row.get("Size") or 0), float(row.get("Bitrate") or 0)),
        reverse=True,
    )
    if not ranked:
        raise SodaFailure("vip_required", "汽水音乐未授予该曲目的完整播放流")
    session = requests.Session()
    session.headers.update({"User-Agent": UA, "Referer": "https://music.douyin.com/"})
    last_error = None
    for candidate in ranked:
        url = str(candidate.get("MainPlayUrl") or candidate.get("BackupPlayUrl") or "").strip()
        if not is_public_https(url):
            last_error = SodaFailure("track_unavailable", "汽水音乐返回了不受支持的音频地址")
            continue
        try:
            with session.get(url, stream=True, timeout=timeout, allow_redirects=True) as resp:
                if resp.status_code in (401, 403):
                    raise SodaFailure("login_required", "汽水音乐拒绝了当前音频流请求")
                if not resp.ok:
                    raise SodaFailure("network_error", f"汽水音乐音频下载失败（{resp.status_code}）")
                if not is_public_https(resp.url):
                    raise SodaFailure("track_unavailable", "汽水音乐音频重定向地址不受支持")
                total = 0
                chunks = []
                for chunk in resp.iter_content(128 * 1024):
                    if not chunk:
                        continue
                    total += len(chunk)
                    if total > max_bytes:
                        raise SodaFailure("track_unavailable", "该曲目音频超过服务端大小限制")
                    chunks.append(chunk)
                data = b"".join(chunks)
        except SodaFailure as exc:
            last_error = exc
            if exc.code == "login_required":
                raise
            continue
        except Exception:
            last_error = SodaFailure("network_error", "下载汽水音乐音频超时")
            continue
        if len(data) < 128:
            continue
        return data, candidate
    raise last_error or SodaFailure("vip_required", "汽水音乐未返回可用音频流")


def detect_audio_format(data: bytes, candidate: dict) -> tuple[str, str]:
    if data[4:8] == b"ftyp":
        return "m4a", "audio/mp4"
    if data[:3] == b"ID3" or (len(data) > 1 and data[0] == 0xFF and (data[1] & 0xE0) == 0xE0):
        return "mp3", "audio/mpeg"
    if data[:4] == b"fLaC":
        return "flac", "audio/flac"
    url = str(candidate.get("MainPlayUrl") or candidate.get("BackupPlayUrl") or "").lower()
    if ".flac" in url:
        return "flac", "audio/flac"
    if ".mp3" in url:
        return "mp3", "audio/mpeg"
    return "m4a", "audio/mp4"


def probe_audio(output_path: Path) -> dict:
    ffprobe = os.environ.get("APPLE_DRM_FFPROBE", "ffprobe")
    try:
        result = subprocess.run(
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
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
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
        (row for row in data.get("streams", []) if row.get("codec_type") == "audio"),
        {},
    )
    try:
        duration_ms = int(float((data.get("format") or {}).get("duration") or 0) * 1000)
    except (TypeError, ValueError):
        duration_ms = 0
    return {"durationMs": duration_ms, "codec": str(audio.get("codec_name") or "")}


def decrypt_track(request: dict) -> dict:
    track_id = str(request.get("trackId") or "").strip()
    if not re.fullmatch(r"[1-9]\d{0,19}", track_id):
        raise SodaFailure("track_unavailable", "缺少有效的汽水音乐曲目 ID")
    auth = parse_auth(request.get("auth"))
    if not auth["cookie"]:
        raise SodaFailure("login_required", "缺少汽水音乐网页登录 Cookie")
    output_raw = str(request.get("outputPath") or "").strip()
    if not output_raw:
        raise SodaFailure("decrypt_failed", "解码服务未配置输出路径")
    output_path = Path(output_raw).resolve()
    max_bytes = int(request.get("maxBytes") or os.environ.get("QISHUI_DRM_MAX_BYTES") or 120 * 1024 * 1024)
    max_bytes = max(1024 * 1024, min(max_bytes, 200 * 1024 * 1024))
    expected_duration_ms = int(request.get("expectedDurationMs") or 0)

    try:
        import requests  # noqa: F401
        from Crypto.Cipher import AES  # noqa: F401
    except Exception as exc:
        raise SodaFailure(
            "decrypt_failed",
            "服务端缺少 requests 或 pycryptodome，请执行 pip install -r requirements-apple-drm.txt",
        ) from exc

    output_path.parent.mkdir(parents=True, exist_ok=True)
    work_dir = Path(tempfile.mkdtemp(prefix=".soda-drm-", dir=str(output_path.parent)))
    try:
        play_list = get_audio_list(track_id, auth, (6, 25))
        raw, candidate = choose_and_download(play_list, auth, max_bytes, (8, 30))
        play_auth = str(candidate.get("PlayAuth") or "").strip()
        decrypted = False
        if play_auth:
            raw, decrypted = AudioDecryptor.decrypt(bytearray(raw), play_auth)
            if not decrypted:
                raise SodaFailure("decrypt_failed", "汽水音乐音频解密失败")
        ext, mime = detect_audio_format(raw, candidate)
        temp_path = work_dir / ("output." + ext)
        temp_path.write_bytes(raw)
        os.replace(temp_path, output_path)
        probe = probe_audio(output_path)
        duration_seconds = probe.get("durationMs", 0) / 1000 or float(candidate.get("Duration") or 0)
        is_trial = bool(
            not decrypted
            and duration_seconds > 0
            and duration_seconds <= 45
            and expected_duration_ms > 90000
        )
        return {
            "ok": True,
            "outputPath": str(output_path),
            "bytes": len(raw),
            "ext": ext,
            "mime": mime,
            "codec": probe.get("codec") or ext,
            "durationMs": probe.get("durationMs") or int(duration_seconds * 1000),
            "bitrate": int(candidate.get("Bitrate") or 0) or 0,
            "isTrial": is_trial,
            "decrypted": decrypted,
        }
    finally:
        shutil.rmtree(work_dir, ignore_errors=True)


def emit(payload: dict) -> None:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def encode_test_play_auth(key_hex: str) -> str:
    """把明文 key 逆向包装成测试用 PlayAuth，仅用于自检 extractkey。"""
    key_bytes = key_hex.encode("ascii")
    digit = 2  # inner[1 : len-inner-digit] 正好留下 key 字节
    inner_len = len(key_bytes) + 3
    s = bytearray()
    for i in range(inner_len):
        want = ord(str(digit)) if i == 0 else (key_bytes[i - 1] if i - 1 < len(key_bytes) else 0x41)
        buff = 0xFA if i == 0 else (0x55 if i == 1 else s[i - 2])
        for candidate in range(256):
            v = (candidate ^ buff) - SpadeDecryptor.bitcount(i) - 21
            if (v if v >= 0 else v % 255) == want:
                s.append(candidate)
                break
        else:
            raise AssertionError("failed to encode test PlayAuth")
    b0 = s[0] ^ s[1] ^ 48
    return base64.b64encode(bytes([b0]) + bytes(s)).decode("ascii")


def run_selftest() -> None:
    key = "00112233445566778899aabbccddeeff"
    play_auth = encode_test_play_auth(key)
    assert SpadeDecryptor.extractkey(play_auth) == key
    box = struct.pack(">I", 16) + b"ftyp" + b"isom" + b"\x00" * 4
    found = AudioDecryptor.findbox(box, "ftyp")
    assert found and found["offset"] == 0 and found["size"] == 16
    auth = parse_auth({"cookies": "a=b; c=d", "iid": "1", "device_id": "2"})
    assert auth["cookie"] == "a=b; c=d" and auth["iid"] == "1"
    assert "X-Helios" in build_headers(auth)
    for bad in ("http://api.qishui.com/x", "https://127.0.0.1/x", "file:///etc/passwd"):
        assert not is_public_https(bad)
    assert is_public_https("https://api.qishui.com/luna/pc/track_v2")
    print("[OK] Soda worker self-test passed")


def main() -> int:
    for stream in (sys.stdin, sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8")
        except Exception:
            pass
    if "--selftest" in sys.argv:
        run_selftest()
        return 0
    raw = sys.stdin.read(262144)
    try:
        request = json.loads(raw)
        if not isinstance(request, dict):
            raise ValueError("request must be object")
    except Exception:
        emit({"ok": False, "code": "track_unavailable", "message": "解码请求格式无效"})
        return 0
    try:
        emit(decrypt_track(request))
    except SodaFailure as exc:
        emit({"ok": False, "code": exc.code, "message": exc.message})
    except Exception as exc:
        print(f"[soda-drm] unexpected error: {type(exc).__name__}: {str(exc)[:180]}", file=sys.stderr)
        emit({"ok": False, "code": "decrypt_failed", "message": "汽水音乐音频解码失败"})
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
