#!/usr/bin/env python3
"""Apple Music 解码工作进程离线集成测试。

不访问真实 Apple 服务，也不申请真实许可：用本地 HTTP 服务模拟账号、webPlayback、
FairPlay 许可端点与媒体分片下载。FairPlay 路径用真实 AAC 样本构造 cbc2 加密夹具，
经本地 Kotone 会话参数 → 模拟 CKC → 本地 AES 解密 → M4A 重封装后交给 ffprobe/ffmpeg
验证；另保留旧 Widevine 曲目的 ffmpeg 回退测试。

运行前安装：python -m pip install -r requirements-apple-drm.txt
运行：python scripts/verify_apple_drm_worker.py
"""

from __future__ import annotations

import base64
import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit


ROOT = Path(__file__).resolve().parent.parent
WORKER_FILE = ROOT / "server" / "apple_music_drm.py"
VALID_KEY = "00" * 16
PSSH_URI = (
    "data:text/plain;base64,AAAAOHBzc2gAAAAA7e+LqXnWSs6jyCfc1R0h7QAAABgSEAAAAAAAAAAA"
    "czEvZTEgICBI88aJmwY="
)
LEGACY_PSSH_URI = "data:;base64,AAAAAB/uu9cAHYQ+GCsuuw=="
FAIRPLAY_TRACK_ID = "535824738"
FAIRPLAY_KEY_URI = "skd://itunes.apple.com/afs_535824738_31_a_/v4/fixture"
FAIRPLAY_CONTENT_KEY = bytes.fromhex("00112233445566778899aabbccddeeff")
FAIRPLAY_CONTENT_IV = bytes.fromhex("102132435465768798a9bacbdcedfe0f")
FAIRPLAY_CKC_IV = bytes.fromhex("0f1e2d3c4b5a69788796a5b4c3d2e1f0")


def load_worker():
    spec = importlib.util.spec_from_file_location("apple_music_drm", WORKER_FILE)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def make_plain_m4a(path: Path) -> bytes:
    result = subprocess.run(
        [
            "ffmpeg",
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:duration=1",
            "-c:a",
            "aac",
            "-b:a",
            "128k",
            str(path),
        ],
        capture_output=True,
        text=True,
    )
    if result.returncode != 0:
        raise RuntimeError(result.stderr or "ffmpeg failed to generate fixture")
    return path.read_bytes()


def _cbc2_sinf(frma: bytes) -> bytes:
    """构造 legacy webPlayback cbcp 的 sinf（frma/schm=cbc2/空 schi，无 tenc）。"""
    import importlib

    fw = importlib.import_module("fairplay_local")
    return fw._box(
        b"sinf",
        fw._box(b"frma", frma)
        + fw._full_box(b"schm", 0, 0, b"cbc2" + (0x00010000).to_bytes(4, "big"))
        + fw._box(b"schi", b""),
    )


def wrap_cbc2_fmp4(plain_aac: bytes):
    """把普通 AAC M4A 包装成 legacy FairPlay cbc2 加密 fMP4。

    返回 (init, segments) 两段，测试中会按 BYTERANGE 切成两片。每个样本用测试内容密钥独立做 AES-128-CBC（尾块保留），
    只有真正用 CKC 解出的密钥做本地 cbc2 解密才能还原出可解码的 AAC 音频。
    """
    import importlib
    from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes

    fw = importlib.import_module("fairplay_local")
    ftyp = fw._find_box(plain_aac, b"ftyp")
    moov = fw._find_box(plain_aac, b"moov")
    mdat = fw._find_box(plain_aac, b"mdat")
    trak = fw._find_box(plain_aac, b"trak", moov[1], moov[2])
    mdia = fw._find_box(plain_aac, b"mdia", trak[1], trak[2])
    minf = fw._find_box(plain_aac, b"minf", mdia[1], mdia[2])
    stbl = fw._find_box(plain_aac, b"stbl", minf[1], minf[2])
    stsd = fw._find_box(plain_aac, b"stsd", stbl[1], stbl[2])
    mdhd = fw._find_box(plain_aac, b"mdhd", mdia[1], mdia[2])
    mvhd = fw._find_box(plain_aac, b"mvhd", moov[1], moov[2])
    tkhd = fw._find_box(plain_aac, b"tkhd", trak[1], trak[2])
    hdlr = fw._find_box(plain_aac, b"hdlr", mdia[1], mdia[2])
    smhd = fw._find_box(plain_aac, b"smhd", minf[1], minf[2])
    dinf = fw._find_box(plain_aac, b"dinf", minf[1], minf[2])
    stts = fw._find_box(plain_aac, b"stts", stbl[1], stbl[2])

    entry_size = int.from_bytes(plain_aac[stsd[1] + 8 : stsd[1] + 12], "big")
    plain_entry = plain_aac[stsd[1] + 8 : stsd[1] + 8 + entry_size]
    assert plain_entry[4:8] == b"mp4a", plain_entry[:8]
    enca = fw._box(b"enca", plain_entry[8:] + _cbc2_sinf(b"mp4a"))
    stsd_box = fw._full_box(b"stsd", 0, 0, (1).to_bytes(4, "big") + enca)
    stbl_box = fw._box(
        b"stbl",
        stsd_box
        + b"".join(
            plain_aac[bs:en]
            for t, bs, _p, en in fw.iter_boxes(plain_aac, stbl[1], stbl[2])
            if t != b"stsd"
        ),
    )
    minf_box = fw._box(
        b"minf",
        plain_aac[smhd[0] : smhd[2]] + plain_aac[dinf[0] : dinf[2]] + stbl_box,
    )
    mdia_box = fw._box(
        b"mdia",
        plain_aac[mdhd[0] : mdhd[2]] + plain_aac[hdlr[0] : hdlr[2]] + minf_box,
    )
    trak_box = fw._box(b"trak", plain_aac[tkhd[0] : tkhd[2]] + mdia_box)
    trex = fw._full_box(
        b"trex",
        0,
        0,
        (1).to_bytes(4, "big") + (1).to_bytes(4, "big") + (0).to_bytes(4, "big")
        + (0).to_bytes(4, "big") + (0).to_bytes(4, "big"),
    )
    moov_box = fw._box(
        b"moov",
        plain_aac[mvhd[0] : mvhd[2]] + trak_box + fw._box(b"mvex", trex),
    )
    init = plain_aac[ftyp[0] : ftyp[2]] + moov_box

    durations = []
    for i in range(int.from_bytes(plain_aac[stts[1] + 4 : stts[1] + 8], "big")):
        off = stts[1] + 8 + i * 8
        count = int.from_bytes(plain_aac[off : off + 4], "big")
        delta = int.from_bytes(plain_aac[off + 4 : off + 8], "big")
        durations.extend([delta] * count)
    stsz = fw._find_box(plain_aac, b"stsz", stbl[1], stbl[2])
    sample_count = int.from_bytes(plain_aac[stsz[1] + 8 : stsz[1] + 12], "big")
    sizes = [
        int.from_bytes(plain_aac[stsz[1] + 12 + i * 4 : stsz[1] + 16 + i * 4], "big")
        for i in range(sample_count)
    ]
    assert sample_count == len(durations)
    mdat_payload = plain_aac[mdat[1] : mdat[2]]
    assert sum(sizes) == len(mdat_payload)

    segments = []
    # 两个 moof/mdat 分片，验证 init + 多片拼接解析；每片样本各自独立用 CKC IV。
    groups = 2 if sample_count >= 2 else 1
    first = sample_count // 2 if groups == 2 else sample_count
    bounds = [(0, first)] if groups == 1 else [(0, first), (first, sample_count)]
    cursor = 0
    for group, (start, stop) in enumerate(bounds):
        items = []
        for idx in range(start, stop):
            size = sizes[idx]
            plain = mdat_payload[cursor : cursor + size]
            cursor += size
            full = len(plain) // 16 * 16
            encryptor = Cipher(algorithms.AES(FAIRPLAY_CONTENT_KEY), modes.CBC(FAIRPLAY_CONTENT_IV)).encryptor()
            ciphertext = encryptor.update(plain[:full]) + encryptor.finalize() + plain[full:]
            items.append((durations[idx], ciphertext))
        take = len(items)
        trun = fw._full_box(
            b"trun",
            0,
            0x100 | 0x200,
            take.to_bytes(4, "big")
            + b"".join(
                dur.to_bytes(4, "big") + len(data).to_bytes(4, "big")
                for dur, data in items
            ),
        )
        flags = 0x020000 | 0x000008
        tfhd_payload = (1).to_bytes(4, "big")
        tfhd_payload += items[0][0].to_bytes(4, "big")
        tfhd = fw._full_box(b"tfhd", 0, flags, tfhd_payload)
        moof = fw._box(
            b"moof",
            fw._full_box(b"mfhd", 0, 0, (group + 1).to_bytes(4, "big"))
            + fw._box(b"traf", tfhd + trun),
        )
        segments.append(moof + fw._box(b"mdat", b"".join(data for _dur, data in items)))
    return init, segments


def main() -> int:
    import requests  # noqa: F401

    worker = load_worker()
    sys.path.insert(0, str(ROOT / "server"))
    import fairplay_local as fw
    from vendor.kotone import session_key as kotone_session_key
    from vendor.kotone import tllv as kotone_tllv
    from vendor.kotone import container as kotone_container
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import rsa
    from cryptography.x509.oid import NameOID
    from datetime import datetime, timedelta, timezone

    work = Path(tempfile.mkdtemp(prefix="apple-drm-worker-test-"))
    media_bytes = make_plain_m4a(work / "fixture.m4a")
    split = max(256, len(media_bytes) // 2)
    init_bytes = media_bytes[:split]
    segment_bytes = media_bytes[split:]
    fairplay_init, fairplay_segments = wrap_cbc2_fmp4(media_bytes)
    fairplay_media = fairplay_init + b"".join(fairplay_segments)
    fairplay_media_segments = fairplay_segments
    # 临时 RSA-2048 自签证书仅用于离线 SPC 夹具；只在内存和临时目录使用。
    cert_private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    cert_name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "Coda Apple DRM Local Test")])
    cert_now = datetime.now(timezone.utc)
    cert_obj = (
        x509.CertificateBuilder()
        .subject_name(cert_name)
        .issuer_name(cert_name)
        .public_key(cert_private_key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(cert_now - timedelta(minutes=5))
        .not_valid_after(cert_now + timedelta(days=1))
        .sign(cert_private_key, hashes.SHA256())
    )
    cert_bundle = cert_obj.public_bytes(serialization.Encoding.DER)

    port_holder = {"port": 0}
    seen = {"license_uri": "", "webplayback_body": None, "license_body": None, "license_requests": 0}

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def send_json(self, payload, status=200):
            body = json.dumps(payload).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def send_bytes(self, payload, content_type="application/octet-stream"):
            self.send_response(200)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def do_GET(self):
            base = f"http://127.0.0.1:{port_holder['port']}"
            path = urlsplit(self.path).path
            if path == "/v1/me/account":
                return self.send_json(
                    {"data": [{"id": "u1", "type": "user"}], "meta": {"subscription": {"active": True, "storefront": "us"}}}
                )
            if path.endswith("/songs/535824738"):
                return self.send_json({"data": [{"attributes": {}}]})
            if path == "/hls/master.m3u8":
                playlist = (
                    "#EXTM3U\n"
                    "#EXT-X-VERSION:7\n"
                    f'#EXT-X-KEY:METHOD=SAMPLE-AES-CTR,URI="{PSSH_URI}",'
                    f'KEYFORMAT="{worker.WIDEVINE_KEYFORMAT}"\n'
                    '#EXT-X-MAP:URI="init.mp4"\n'
                    "#EXTINF:1.0,\n"
                    "segment.m4s\n"
                    "#EXT-X-ENDLIST\n"
                ).encode("utf-8")
                return self.send_bytes(playlist, "application/vnd.apple.mpegurl")
            if path == "/hls/legacy.m3u8":
                playlist = (
                    "#EXTM3U\n"
                    "#EXT-X-VERSION:7\n"
                    '#EXT-X-MAP:URI="init.mp4"\n'
                    f'#EXT-X-KEY:METHOD=ISO-23001-7,URI="{LEGACY_PSSH_URI}"\n'
                    "#EXTINF:1.0,\n"
                    "segment.m4s\n"
                    "#EXT-X-ENDLIST\n"
                ).encode("utf-8")
                return self.send_bytes(playlist, "application/vnd.apple.mpegurl")
            if path == "/hls/init.mp4":
                return self.send_bytes(init_bytes, "video/mp4")
            if path == "/hls/segment.m4s":
                return self.send_bytes(segment_bytes, "video/mp4")
            if path == "/fairplay/master.m3u8":
                playlist = (
                    "#EXTM3U\n"
                    "#EXT-X-VERSION:7\n"
                    f'#EXT-X-KEY:METHOD=SAMPLE-AES,URI="{FAIRPLAY_KEY_URI}",'
                    'KEYFORMAT="com.apple.streamingkeydelivery",KEYFORMATVERSIONS="1"\n'
                    '#EXT-X-MAP:URI="fairplay-media.mp4",BYTERANGE="%d@0"\n' % len(fairplay_init)
                    + "#EXTINF:10.0,\n#EXT-X-BYTERANGE:%d@%d\nfairplay-media.mp4\n" % (len(fairplay_media_segments[0]), len(fairplay_init))
                    + "#EXTINF:10.0,\n#EXT-X-BYTERANGE:%d@%d\nfairplay-media.mp4\n" % (len(fairplay_media_segments[1]), len(fairplay_init) + len(fairplay_media_segments[0]))
                    + "#EXT-X-ENDLIST\n"
                ).encode("utf-8")
                return self.send_bytes(playlist, "application/vnd.apple.mpegurl")
            if path == "/fairplay/fairplay-media.mp4":
                # 使用 Range 读取；返回对应切片。
                rng = self.headers.get("Range") or ""
                raw = fairplay_init + b"".join(fairplay_media_segments)
                import re as _re
                m = _re.match(r"bytes=(\d+)-(\d+)", rng)
                if m:
                    start, end = int(m.group(1)), int(m.group(2))
                    body = raw[start : end + 1]
                    self.send_response(206)
                    self.send_header("Content-Type", "video/mp4")
                    self.send_header("Content-Length", str(len(body)))
                    self.send_header("Content-Range", f"bytes {start}-{end}/{len(raw)}")
                    self.end_headers()
                    self.wfile.write(body)
                else:
                    self.send_bytes(raw, "video/mp4")
                return
            self.send_response(404)
            self.end_headers()
            return None

        def do_POST(self):
            length = int(self.headers.get("Content-Length") or 0)
            body = json.loads(self.rfile.read(length) or b"{}")
            base = f"http://127.0.0.1:{port_holder['port']}"
            if self.path == "/WebObjects/MZPlay.woa/wa/webPlayback":
                seen["webplayback_body"] = body
                if body.get("salableAdamId") == "535739351":
                    assets = [{"flavor": "28:ctrp256", "URL": base + "/hls/legacy.m3u8"}]
                    metadata = {"itemName": "离线测试曲目", "artistName": "离线测试歌手", "playlistName": "离线测试专辑"}
                elif body.get("salableAdamId") == "535824738":
                    assets = [{"flavor": "30:cbcp256", "URL": base + "/fairplay/master.m3u8"}]
                    metadata = {"itemName": "本地 FairPlay 测试曲目", "artistName": "本地 FairPlay 测试歌手", "playlistName": "本地 FairPlay 测试专辑"}
                else:
                    assets = [{"flavor": "28:ctrp256", "URL": base + "/hls/master.m3u8"}]
                    metadata = {"itemName": "离线测试曲目", "artistName": "离线测试歌手", "playlistName": "离线测试专辑"}
                return self.send_json({"songList": [{"songId": str(body.get("salableAdamId")), "assets": [{**a, "metadata": metadata} for a in assets]}]})
            if self.path == "/license":
                seen["license_requests"] += 1
                seen["license_body"] = body
                challenge = base64.b64decode(body["challenge"])
                # 用测试 RSA 私钥解开 SPC 的 SPCK，并解密 TLLV，读取本次实际生成的 R1、SK、AntiReplaySeed。
                parsed = kotone_container.parse_spc(challenge, expected_cert_der=cert_bundle, private_key=cert_private_key)
                blocks = kotone_tllv.parse_tllv_stream(parsed["plaintext_tllv"])
                by_name = {block.get("name"): block.get("value") for block in blocks if block.get("is_semantic")}
                seed_bytes = by_name["AntiReplaySeed"]
                # SessionKeyR1 是 112 字节密文（IV + 加密的 SK/HU/R1/Integrity），
                # 必须用 Kotone 的 DASk 校验函数解出明文 SK 和 R1，不能把密文当作 SK。
                verified = kotone_session_key.verify_session_key_r1(by_name["R2"], by_name["SessionKeyR1"], by_name["SessionKeyR1Integrity"])
                sk_bytes = bytes.fromhex(verified["sk_hex"])
                r1_bytes = bytes.fromhex(verified["r1_hex"])
                assert verified["valid"]
                ckc_raw = fw._build_synthetic_ckc(
                    FAIRPLAY_CONTENT_KEY, FAIRPLAY_CONTENT_IV,
                    r1=r1_bytes, seed=seed_bytes, sk=sk_bytes, ckc_iv=FAIRPLAY_CKC_IV,
                )
                return self.send_json({"license": base64.b64encode(ckc_raw).decode()})
            self.send_response(404)
            self.end_headers()
            return None

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    port_holder["port"] = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    base = f"http://127.0.0.1:{port_holder['port']}"
    worker.AMP_API_URL = base
    worker.WEBPLAYBACK_API_URL = base + "/WebObjects/MZPlay.woa/wa/webPlayback"
    worker.APPLE_MUSIC_HOMEPAGE = base
    worker.validate_remote_url = lambda url: url
    fw.FAIRPLAY_LICENSE_URL = base + "/license"
    # 测试证书与许可 URL 都是本地夹具：worker 运行时只请求本地 HTTP server，不外发 Apple。
    cert_path = work / "test-cert.bin"
    cert_path.write_bytes(cert_bundle)
    os.environ["APPLE_FAIRPLAY_CERT_FILE"] = str(cert_path)

    # 认证/账号接口仍走 worker.build_session，requests 命中本地 HTTP server；要拦截 AMP API。
    def fake_content_key(_session, track_id, key_uri, _wvd_path, legacy=True):
        assert track_id in ("1440857781", "535739351")
        assert key_uri == (LEGACY_PSSH_URI if track_id == "535739351" else PSSH_URI)
        assert legacy is True
        seen["license_uri"] = key_uri
        return VALID_KEY

    worker.get_content_key = fake_content_key
    os.environ["APPLE_DEVELOPER_TOKEN"] = "test-developer-token"
    try:
        os.environ["APPLE_DRM_FFPROBE"] = os.environ.get("APPLE_DRM_FFPROBE", "ffprobe")
        os.environ["APPLE_DRM_FFMPEG"] = os.environ.get("APPLE_DRM_FFMPEG", "ffmpeg")
        output_fp = work / "decoded-fairplay.m4a"
        result_fp = worker.decrypt_track(
            {
                "trackId": "535824738",
                "mediaUserToken": "media-user-token-test-1234567890",
                "language": "zh-Hans-CN",
                "outputPath": str(output_fp),
                "wvdPath": str(ROOT / "server" / "apple_music_device.wvd"),
            }
        )
        assert result_fp["ok"] is True, result_fp
        assert result_fp["codec"] == "aac", result_fp
        assert result_fp["decryption"] == "fairplay-local", result_fp
        assert result_fp["flavor"] == "30:cbcp256", result_fp
        assert result_fp["bytes"] == output_fp.stat().st_size and result_fp["bytes"] > 1024
        assert result_fp["durationMs"] >= 900, result_fp
        assert result_fp["title"] == "本地 FairPlay 测试曲目"
        # 输出必须是普通 AAC M4A：明文采样描述、无加密元数据、无 sinf、ffmpeg 可解码。
        produced = output_fp.read_bytes()
        assert b"sinf" not in produced.split(b"mdat")[0]
        assert b"enca" not in produced.split(b"mdat")[0]
        assert b"mp4a" in produced.split(b"mdat")[0]
        assert seen["license_body"]["key-system"] == "com.apple.fps"
        assert seen["license_body"]["uri"] == FAIRPLAY_KEY_URI
        assert seen["license_body"]["adamId"] == "535824738"
        assert seen["license_requests"] == 1
        # 明文 AAC 样本要原样保留，解码出的 PCM 也须与原始夹具一致。
        # 明文样本应和原始 AAC mdat 逐字节相同（由 fMP4 的样本大小与原始 stsz 恢复）。
        plain_mdat = fw._find_box(media_bytes, b"mdat")
        produced_mdat = fw._find_box(produced, b"mdat")
        assert plain_mdat and produced_mdat
        prod_plain = produced[produced_mdat[1] : produced_mdat[2]]
        orig_plain = media_bytes[plain_mdat[1] : plain_mdat[2]]
        if prod_plain != orig_plain:
            first = next((i for i, (a, b) in enumerate(zip(prod_plain, orig_plain)) if a != b), min(len(prod_plain), len(orig_plain)))
            raise AssertionError((len(prod_plain), len(orig_plain), first, prod_plain[first:first+16].hex(), orig_plain[first:first+16].hex()))
        # ffmpeg 解码验证
        r = subprocess.run(["ffmpeg", "-v", "error", "-i", str(output_fp), "-f", "s16le", "-"], capture_output=True)
        assert r.returncode == 0 and len(r.stdout) > 10000, (r.returncode, r.stderr[:200])
        # 旧 Widevine 曲目回退测试
        output_w = work / "decoded-widevine.m4a"
        result_w = worker.decrypt_track({
            "trackId": "1440857781",
            "mediaUserToken": "media-user-token-test-1234567890",
            "language": "zh-Hans-CN",
            "outputPath": str(output_w),
            "wvdPath": str(ROOT / "server" / "apple_music_device.wvd"),
        })
        assert result_w["ok"] is True and result_w["decryption"] == "widevine"
        assert result_w["codec"] == "aac"
        assert seen["license_uri"] == PSSH_URI
        # ALAC 未支持必须明确失败，不返回 AAC 伪装
        bad_output = work / "must-not-exist.m4a"
        try:
            worker.decrypt_track({"trackId": "535824738", "mediaUserToken": "media-user-token-test-1234567890", "codec": "alac", "outputPath": str(bad_output)})
            raise AssertionError("alac unexpectedly accepted")
        except worker.DrmFailure as exc:
            assert exc.code == "quality_unsupported"
            assert not bad_output.exists()
        print("[OK] Apple DRM worker FairPlay cbc2 纯本地 + 旧 Widevine AAC 回退离线集成验证通过")
        return 0
    finally:
        server.shutdown()
        server.server_close()
        shutil.rmtree(work, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
