#!/usr/bin/env python3
"""Apple Music 解码工作进程离线集成测试。

不访问真实 Apple 服务，也不申请真实许可：用本地 HTTP 服务模拟账号、webPlayback
与 CENC 分片下载，用普通 M4A 代替已解密音频，验证工作进程从账号校验到
ffmpeg 转封装、ffprobe 探测与元数据返回的完整衔接。

运行前安装：python -m pip install -r requirements-apple-drm.txt
运行：python scripts/verify_apple_drm_worker.py
"""

from __future__ import annotations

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


def main() -> int:
    import requests  # noqa: F401

    worker = load_worker()
    work = Path(tempfile.mkdtemp(prefix="apple-drm-worker-test-"))
    media_bytes = make_plain_m4a(work / "fixture.m4a")
    split = max(256, len(media_bytes) // 2)
    init_bytes = media_bytes[:split]
    segment_bytes = media_bytes[split:]
    port_holder = {"port": 0}
    seen = {"license_uri": "", "webplayback_body": None}

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def send_json(self, payload):
            body = json.dumps(payload).encode("utf-8")
            self.send_response(200)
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
                    {
                        "data": [{"id": "u1", "type": "user"}],
                        "meta": {"subscription": {"active": True, "storefront": "us"}},
                    }
                )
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
            if path == "/hls/init.mp4":
                return self.send_bytes(init_bytes, "video/mp4")
            if path == "/hls/segment.m4s":
                return self.send_bytes(segment_bytes, "video/mp4")
            self.send_response(404)
            self.end_headers()
            return None

        def do_POST(self):
            length = int(self.headers.get("Content-Length") or 0)
            body = json.loads(self.rfile.read(length) or b"{}")
            base = f"http://127.0.0.1:{port_holder['port']}"
            if self.path == "/WebObjects/MZPlay.woa/wa/webPlayback":
                seen["webplayback_body"] = body
                return self.send_json(
                    {
                        "songList": [
                            {
                                "songId": "1440857781",
                                "assets": [
                                    {
                                        "flavor": "28:ctrp256",
                                        "URL": base + "/hls/master.m3u8",
                                        "metadata": {
                                            "itemName": "离线测试曲目",
                                            "artistName": "离线测试歌手",
                                            "playlistName": "离线测试专辑",
                                        },
                                    }
                                ],
                            }
                        ]
                    }
                )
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

    def fake_content_key(_session, track_id, key_uri, _wvd_path, legacy=True):
        assert track_id == "1440857781"
        assert key_uri == PSSH_URI
        assert legacy is True
        seen["license_uri"] = key_uri
        return VALID_KEY

    worker.get_content_key = fake_content_key
    os.environ["APPLE_DEVELOPER_TOKEN"] = "test-developer-token"
    output = work / "decoded.m4a"
    try:
        result = worker.decrypt_track(
            {
                "trackId": "1440857781",
                "mediaUserToken": "media-user-token-test-1234567890",
                "language": "zh-Hans-CN",
                "outputPath": str(output),
                "wvdPath": str(ROOT / "server" / "apple_music_device.wvd"),
            }
        )
        assert result["ok"] is True
        assert result["bytes"] == output.stat().st_size and result["bytes"] > 1024
        assert result["durationMs"] >= 900
        assert result["codec"] == "aac"
        assert result["title"] == "离线测试曲目"
        assert result["artist"] == "离线测试歌手"
        assert seen["license_uri"] == PSSH_URI
        assert seen["webplayback_body"] == {
            "salableAdamId": "1440857781",
            "language": "zh-Hans-CN",
        }
    finally:
        server.shutdown()
        server.server_close()
        shutil.rmtree(work, ignore_errors=True)
    print("[OK] Apple DRM worker 账号、webPlayback、HLS 下载与 ffmpeg 转封装离线集成验证通过")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
