#!/usr/bin/env python3
"""Apple Music 纯本地 FairPlay 解密与 M4A 重封装。

本模块不连接 wrapper、在线解码服务或其他本机进程。许可获取使用打包在
``server/vendor/kotone`` 中的纯 Python Kotone（MIT）：本地生成 SPC v2，向
Apple 官方许可端点申请 CKC 并解包 AES-128 内容密钥与 IV。

支持两种 FairPlay 样本加密布局：

* legacy ``cbc2``：每个样本独立以 CKC IV 做 AES-CBC，用于 ``30:cbcp256`` /
  ``34:cbcp64`` AAC。
* ISO/IEC 23001-7 ``cbcs``：按 ``tenc`` 的 constant/per-sample IV 与
  ``senc`` 子样本表解密，用于 Enhanced HLS ALAC。无 ``crypt/skip`` 模式时，
  同一子样本的完整 16 字节块是一条连续 CBC 链，未加密区间与末尾不足一块的
  字节保持原样；有模式时每个受保护子样本从样本 IV 重新开始，仅加密块推进链。

输入是 init 加全部分片拼接成的 fMP4，按原始 ``trun`` 的时长/大小重写为普通
M4A。重建时去除 ``sinf``/``pssh``/加密分组，并按 ``sinf/frma`` 还原真实采样
描述（legacy AAC 为 ``mp4a``，ALAC 为 ``alac``）。本模块不负责申请许可；
Web 许可与 Store 许可的调用差异由上层适配器处理。
"""
from __future__ import annotations

import base64
from dataclasses import dataclass
import os
from pathlib import Path
import sys
from typing import Iterator

_SERVER_DIR = str(Path(__file__).resolve().parent)
if _SERVER_DIR not in sys.path:
    sys.path.insert(0, _SERVER_DIR)

from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes  # noqa: E402
from vendor.kotone import ckc as kotone_ckc  # noqa: E402
from vendor.kotone import generator as kotone_generator  # noqa: E402
from vendor.kotone import tllv as kotone_tllv  # noqa: E402

FAIRPLAY_CERT_URL = "https://s.mzstatic.com/skdtool_2021_certbundle.bin"
FAIRPLAY_LICENSE_URL = (
    "https://play.itunes.apple.com/WebObjects/MZPlay.woa/wa/acquireWebPlaybackLicense"
)
MAX_CERT_BYTES = 1024 * 1024


class FairPlayError(Exception):
    """FairPlay 解密链路中的可预期失败。"""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


@dataclass
class Sample:
    """一个加密音频样本。"""

    data: bytes
    duration: int
    desc_index: int
    iv: bytes = b""
    subsamples: tuple[tuple[int, int], ...] = ()


@dataclass
class SampleDescription:
    """stsd 中的一条采样描述及其 sinf 加密信息。"""

    raw: bytes
    fourcc: bytes          # enca / alac / mp4a ...
    original_format: bytes # sinf/frma，缺省为 fourcc 本身
    crypt_scheme: bytes    # sinf/schm，缺省为 b"cbcs"
    kid: bytes | None      # sinf/schi/tenc 的 16 字节 KID
    constant_iv: bytes | None  # tenc 的 default_constant_IV（FairPlay cbcs 常用 16 字节）
    crypt_blocks: int = 0  # cbcs 模式的加密块数（0 表示整段连续 CBC）
    skip_blocks: int = 0   # cbcs 模式的跳过块数
    tenc_iv_size: int = 16 # tenc default_Per_Sample_IV_Size
    is_protected: bool = True


@dataclass
class Track:
    """从 fMP4 提取出的样本列表与源文件信息。"""

    source: bytes
    samples: list[Sample]
    codec_entry: bytes  # stsd 中第一条 sample entry（enca 或 alac）
    descriptions: list[SampleDescription]
    timescale: int
    track_id: int = 1
    handler: bytes = b"soun"


@dataclass(frozen=True)
class FairPlayKey:
    """由 CKC 解包出的 AES-128 内容密钥和每样本重置的 IV。"""

    key: bytes
    iv: bytes


# ---------------------------------------------------------------------------
# MP4 盒工具
# ---------------------------------------------------------------------------

def iter_boxes(data: bytes, start: int = 0, end: int | None = None) -> Iterator[tuple[bytes, int, int, int]]:
    """遍历 [start, end) 内的顶层盒，返回 (type, box_start, payload_start, box_end)。"""
    if end is None:
        end = len(data)
    pos = start
    while pos + 8 <= end:
        size = int.from_bytes(data[pos : pos + 4], "big")
        box_type = data[pos + 4 : pos + 8]
        header = 8
        if size == 1:
            if pos + 16 > end:
                break
            size = int.from_bytes(data[pos + 8 : pos + 16], "big")
            header = 16
        elif size == 0:
            size = end - pos
        if size < header or pos + size > end:
            break
        yield box_type, pos, pos + header, pos + size
        pos += size


def _find_box(data: bytes, box_type: bytes, start: int = 0, end: int | None = None) -> tuple[int, int, int] | None:
    for t, b_start, payload, b_end in iter_boxes(data, start, end):
        if t == box_type:
            return b_start, payload, b_end
    return None


def _box(box_type: bytes, payload: bytes) -> bytes:
    return (8 + len(payload)).to_bytes(4, "big") + box_type + payload


def _full_box(box_type: bytes, version: int, flags: int, payload: bytes) -> bytes:
    return _box(box_type, bytes([version]) + flags.to_bytes(3, "big") + payload)


# ---------------------------------------------------------------------------
# 解析 fMP4
# ---------------------------------------------------------------------------

AUDIO_SAMPLE_ENTRY_FIXED = 36  # header(8)+reserved(6)+ref(2)+version2+rev2+vendor4+ch2+bits2+comp2+packet2+rate4


def _parse_sample_description(entry: bytes) -> SampleDescription:
    """解析单条加密采样描述，保留原始字节并提取 sinf 信息。"""
    fourcc = bytes(entry[4:8])
    original_format = fourcc
    crypt_scheme = b"cbcs"
    kid = None
    constant_iv = None
    crypt_blocks = 0
    skip_blocks = 0
    tenc_iv_size = 16
    is_protected = True
    sinf = _find_box(entry, b"sinf", AUDIO_SAMPLE_ENTRY_FIXED, len(entry))
    if sinf:
        frma = _find_box(entry, b"frma", sinf[1], sinf[2])
        if frma and frma[1] + 4 <= frma[2]:
            original_format = bytes(entry[frma[1] : frma[1] + 4])
        schm = _find_box(entry, b"schm", sinf[1], sinf[2])
        if schm and schm[1] + 8 <= schm[2]:
            crypt_scheme = bytes(entry[schm[1] + 4 : schm[1] + 8])
        schi = _find_box(entry, b"schi", sinf[1], sinf[2])
        if schi:
            tenc = _find_box(entry, b"tenc", schi[1], schi[2])
            if tenc:
                _, p, e = tenc
                version = entry[p] if p < e else 0
                # tenc payload: version(1) flags(3) reserved(1) [v1: crypt(1)+skip(1)]
                # isProtected(1) Per_Sample_IV_Size(1) KID(16)；
                # isProtected=1 且 IV_Size=0 时追加 constant_IV_size(1) + constant_IV。
                if p + 8 <= e:
                    is_protected = bool(entry[p + 6])
                    tenc_iv_size = int(entry[p + 7])
                    if version >= 1 and p + 5 < e:
                        pattern = int(entry[p + 5])
                        crypt_blocks = (pattern >> 4) & 0x0F
                        skip_blocks = pattern & 0x0F
                kid_offset = p + 8
                if kid_offset + 16 <= e:
                    kid = bytes(entry[kid_offset : kid_offset + 16])
                iv_offset = kid_offset + 16
                if iv_offset + 1 <= e and is_protected and tenc_iv_size == 0:
                    iv_size = entry[iv_offset]
                    if iv_offset + 1 + iv_size <= e:
                        constant_iv = bytes(entry[iv_offset + 1 : iv_offset + 1 + iv_size])
    return SampleDescription(
        raw=bytes(entry),
        fourcc=fourcc,
        original_format=original_format,
        crypt_scheme=crypt_scheme,
        kid=kid,
        constant_iv=constant_iv,
        crypt_blocks=crypt_blocks,
        skip_blocks=skip_blocks,
        tenc_iv_size=tenc_iv_size,
        is_protected=is_protected,
    )


def _parse_stsd(data: bytes, stbl_start: int, stbl_end: int) -> tuple[bytes, int, list[SampleDescription]]:
    """返回 (stsd 中第一条采样描述的原始字节, 采样率, 全部采样描述)。"""
    found = _find_box(data, b"stsd", stbl_start, stbl_end)
    if not found:
        raise FairPlayError("decrypt_failed", "FairPlay 输入缺少 stsd 采样描述")
    _, stsd_payload, stsd_end = found
    if stsd_payload + 8 > stsd_end:
        raise FairPlayError("decrypt_failed", "FairPlay stsd 采样描述损坏")
    entry_count = int.from_bytes(data[stsd_payload + 4 : stsd_payload + 8], "big")
    pos = stsd_payload + 8  # version/flags + entry_count
    if entry_count <= 0 or pos + 8 > stsd_end:
        raise FairPlayError("decrypt_failed", "FairPlay stsd 采样描述为空")
    descriptions: list[SampleDescription] = []
    for _ in range(min(entry_count, 64)):
        if pos + 8 > stsd_end:
            break
        entry_size = int.from_bytes(data[pos : pos + 4], "big")
        if entry_size < AUDIO_SAMPLE_ENTRY_FIXED or pos + entry_size > stsd_end:
            raise FairPlayError("decrypt_failed", "FairPlay 采样描述长度异常")
        entry = data[pos : pos + entry_size]
        if entry[4:8] not in (b"enca", b"alac", b"mp4a", b"ec-3", b"fLaC"):
            raise FairPlayError("decrypt_failed", "FairPlay 采样描述编码不受支持")
        descriptions.append(_parse_sample_description(entry))
        pos += entry_size
    if not descriptions:
        raise FairPlayError("decrypt_failed", "FairPlay stsd 采样描述为空")
    entry = descriptions[0].raw
    sample_rate = int.from_bytes(entry[32:36], "big") >> 16
    return entry, sample_rate, descriptions


def _parse_trex(data: bytes, moov_start: int, moov_end: int) -> tuple[int, int, int]:
    """返回 (default_desc_index, default_sample_duration, default_sample_size)。"""
    mvex = _find_box(data, b"mvex", moov_start, moov_end)
    if not mvex:
        return 1, 0, 0
    trex = _find_box(data, b"trex", mvex[1], mvex[2])
    if not trex:
        return 1, 0, 0
    _, p, e = trex
    if p + 24 > e:
        return 1, 0, 0
    # version/flags(4) track_ID(4) default_desc_index(4) def_duration(4) def_size(4)
    return (
        int.from_bytes(data[p + 8 : p + 12], "big") or 1,
        int.from_bytes(data[p + 12 : p + 16], "big"),
        int.from_bytes(data[p + 16 : p + 20], "big"),
    )


def _parse_tfhd(data: bytes, traf_payload: int, traf_end: int) -> dict:
    tfhd = _find_box(data, b"tfhd", traf_payload, traf_end)
    if not tfhd:
        raise FairPlayError("decrypt_failed", "FairPlay 分片缺少 tfhd")
    _, p, e = tfhd
    if p + 8 > e:
        raise FairPlayError("decrypt_failed", "FairPlay tfhd 长度不足")
    flags = int.from_bytes(data[p + 1 : p + 4], "big")
    out = {
        "flags": flags,
        "track_id": int.from_bytes(data[p + 4 : p + 8], "big"),
        "base_data_offset": None,
        "def_duration": None,
        "def_size": None,
        "desc_index": None,
    }
    idx = p + 8  # FullBox(4) + track_ID(4)
    if flags & 0x000001:  # base_data_offset
        if idx + 8 > e:
            raise FairPlayError("decrypt_failed", "FairPlay tfhd base_data_offset 越界")
        out["base_data_offset"] = int.from_bytes(data[idx : idx + 8], "big")
        idx += 8
    if flags & 0x000002:  # sample_description_index
        if idx + 4 > e:
            raise FairPlayError("decrypt_failed", "FairPlay tfhd 采样描述索引越界")
        out["desc_index"] = int.from_bytes(data[idx : idx + 4], "big")
        idx += 4
    if flags & 0x000008:  # default_sample_duration
        if idx + 4 > e:
            raise FairPlayError("decrypt_failed", "FairPlay tfhd 默认时长越界")
        out["def_duration"] = int.from_bytes(data[idx : idx + 4], "big")
        idx += 4
    if flags & 0x000010:  # default_sample_size
        if idx + 4 > e:
            raise FairPlayError("decrypt_failed", "FairPlay tfhd 默认样本大小越界")
        out["def_size"] = int.from_bytes(data[idx : idx + 4], "big")
        idx += 4
    return out


def _parse_truns(data: bytes, traf_payload: int, traf_end: int) -> list[dict]:
    out: list[dict] = []
    for t, _b, p, e in iter_boxes(data, traf_payload, traf_end):
        if t != b"trun":
            continue
        if p + 8 > e:
            raise FairPlayError("decrypt_failed", "FairPlay trun 长度不足")
        flags = int.from_bytes(data[p + 1 : p + 4], "big")
        count = int.from_bytes(data[p + 4 : p + 8], "big")
        if count > 2_000_000:
            raise FairPlayError("decrypt_failed", "FairPlay trun 样本数量异常")
        idx = p + 8
        data_offset = None
        if flags & 0x000001:  # data_offset
            if idx + 4 > e:
                raise FairPlayError("decrypt_failed", "FairPlay trun data_offset 越界")
            data_offset = int.from_bytes(data[idx : idx + 4], "big", signed=True)
            idx += 4
        if flags & 0x000004:  # first_sample_flags
            if idx + 4 > e:
                raise FairPlayError("decrypt_failed", "FairPlay trun first_sample_flags 越界")
            idx += 4
        entries: list[dict] = []
        for _ in range(count):
            entry = {"duration": None, "size": None}
            if flags & 0x000100:  # sample_duration
                if idx + 4 > e:
                    raise FairPlayError("decrypt_failed", "FairPlay trun 样本时长越界")
                entry["duration"] = int.from_bytes(data[idx : idx + 4], "big")
                idx += 4
            if flags & 0x000200:  # sample_size
                if idx + 4 > e:
                    raise FairPlayError("decrypt_failed", "FairPlay trun 样本大小越界")
                entry["size"] = int.from_bytes(data[idx : idx + 4], "big")
                idx += 4
            if flags & 0x000400:  # sample_flags
                if idx + 4 > e:
                    raise FairPlayError("decrypt_failed", "FairPlay trun 样本标志越界")
                idx += 4
            if flags & 0x000800:  # sample_composition_time_offset
                if idx + 4 > e:
                    raise FairPlayError("decrypt_failed", "FairPlay trun 组合偏移越界")
                idx += 4
            if idx > e:
                raise FairPlayError("decrypt_failed", "FairPlay trun 条目越界")
            entries.append(entry)
        out.append({"flags": flags, "data_offset": data_offset, "entries": entries})
    if not out:
        raise FairPlayError("decrypt_failed", "FairPlay 分片缺少 trun")
    return out


def _parse_senc(
    data: bytes,
    traf_payload: int,
    traf_end: int,
    *,
    iv_size: int,
    sample_sizes: list[int],
) -> list[tuple[bytes, tuple[tuple[int, int], ...]]]:
    """解析 traf/senc，返回每个样本的 (IV, [(clear, encrypted), ...])。

    这里的 IV 可以为空（tenc.default_Per_Sample_IV_Size=0 时由 constant IV 提供）。
    子样本表使用 16 位 clear + 32 位 protected 长度；未配 cbcs 的加密区间会跨子样本
    续接同一条 CBC 链，因此必须逐样本保留这些区间，而不能只看整样本长度。
    """
    senc = _find_box(data, b"senc", traf_payload, traf_end)
    if not senc:
        return []
    _, p, e = senc
    if p + 8 > e:
        raise FairPlayError("decrypt_failed", "FairPlay senc 长度不足")
    flags = int.from_bytes(data[p + 1 : p + 4], "big")
    if flags & ~0x000002:
        raise FairPlayError("decrypt_failed", "FairPlay senc 包含不支持的标志")
    if iv_size not in (0, 8, 16):
        raise FairPlayError("decrypt_failed", "FairPlay tenc 每样本 IV 长度不受支持")
    count = int.from_bytes(data[p + 4 : p + 8], "big")
    if count != len(sample_sizes):
        raise FairPlayError("decrypt_failed", "FairPlay senc 样本数与 trun 不一致")
    out: list[tuple[bytes, tuple[tuple[int, int], ...]]] = []
    # senc 的 payload 从 FullBox 头之后开始；p 已指向 version/flags。
    pos = p + 8
    has_subsamples = bool(flags & 0x000002)
    for size in sample_sizes:
        if iv_size:
            if pos + iv_size > e:
                raise FairPlayError("decrypt_failed", "FairPlay senc IV 越界")
            iv = data[pos : pos + iv_size]
            pos += iv_size
        else:
            iv = b""
        subsamples: list[tuple[int, int]] = []
        if has_subsamples:
            if pos + 2 > e:
                raise FairPlayError("decrypt_failed", "FairPlay senc 子样本数量越界")
            sub_count = int.from_bytes(data[pos : pos + 2], "big")
            pos += 2
            if sub_count > 65535:
                raise FairPlayError("decrypt_failed", "FairPlay senc 子样本数量异常")
            total = 0
            for _ in range(sub_count):
                if pos + 6 > e:
                    raise FairPlayError("decrypt_failed", "FairPlay senc 子样本表越界")
                clear = int.from_bytes(data[pos : pos + 2], "big")
                encrypted = int.from_bytes(data[pos + 2 : pos + 6], "big")
                pos += 6
                total += clear + encrypted
                if total > size:
                    raise FairPlayError("decrypt_failed", "FairPlay senc 子样本范围超过样本")
                subsamples.append((clear, encrypted))
        out.append((iv, tuple(subsamples)))
    if pos != e:
        raise FairPlayError("decrypt_failed", "FairPlay senc 存在多余尾部数据")
    return out


def parse_fmp4(source: bytes) -> Track:
    """从单文件 fMP4（init + 若干 moof/mdat）提取样本与编码描述。"""
    moov = _find_box(source, b"moov")
    if not moov:
        raise FairPlayError("decrypt_failed", "FairPlay 输入缺少 moov")
    _, moov_payload, moov_end = moov
    sound: tuple[int, int, int, bytes] | None = None
    for t, _b, p, e in iter_boxes(source, moov_payload, moov_end):
        if t != b"trak":
            continue
        mdia = _find_box(source, b"mdia", p, e)
        hdlr = _find_box(source, b"hdlr", mdia[1], mdia[2]) if mdia else None
        if not hdlr or hdlr[1] + 12 > hdlr[2]:
            continue
        handler = bytes(source[hdlr[1] + 8 : hdlr[1] + 12])
        if handler != b"soun":
            continue
        tkhd = _find_box(source, b"tkhd", p, e)
        track_id = 1
        if tkhd:
            _, tp, te = tkhd
            if tp < te:
                version = source[tp]
                id_off = tp + (20 if version == 1 else 12)
                if id_off + 4 <= te:
                    track_id = int.from_bytes(source[id_off : id_off + 4], "big") or 1
        # iter_boxes 返回 (type, box_start, payload_start, box_end)。
        sound = (p, e, track_id, handler)
        break
    if sound is None:
        raise FairPlayError("decrypt_failed", "FairPlay 输入缺少音频 trak")
    trak_payload, trak_end, track_id, handler = sound
    mdia = _find_box(source, b"mdia", trak_payload, trak_end)
    if not mdia:
        raise FairPlayError("decrypt_failed", "FairPlay 输入缺少 mdia")
    timescale = 44100
    mdhd = _find_box(source, b"mdhd", mdia[1], mdia[2])
    if mdhd:
        _, p, e = mdhd
        if p + 16 > e:
            raise FairPlayError("decrypt_failed", "FairPlay mdhd 长度不足")
        version = source[p]
        timescale = int.from_bytes(
            source[(p + 20 if version == 1 else p + 12) : (p + 24 if version == 1 else p + 16)], "big"
        ) or 44100
    minf = _find_box(source, b"minf", mdia[1], mdia[2])
    stbl = _find_box(source, b"stbl", minf[1], minf[2]) if minf else None
    if not stbl:
        raise FairPlayError("decrypt_failed", "FairPlay 输入缺少 stbl")
    codec_entry, _sample_rate, descriptions = _parse_stsd(source, stbl[1], stbl[2])
    # _parse_trex 返回 (default_desc_index, default_duration, default_size)。
    default_desc_index, default_duration, default_size = _parse_trex(source, moov_payload, moov_end)

    # 对当前被选中的音频 track 使用其 trex 默认值（多轨 moov 时取匹配 track_id 的那条）。
    mvex = _find_box(source, b"mvex", moov_payload, moov_end)
    if mvex:
        for tt, _bs, tp, te in iter_boxes(source, mvex[1], mvex[2]):
            if tt == b"trex" and tp + 24 <= te and int.from_bytes(source[tp + 4 : tp + 8], "big") == track_id:
                default_desc_index = int.from_bytes(source[tp + 8 : tp + 12], "big") or 1
                default_duration = int.from_bytes(source[tp + 12 : tp + 16], "big")
                default_size = int.from_bytes(source[tp + 16 : tp + 20], "big")
                break

    fragments: list[tuple[int, int, int, int, int]] = []
    pending_moof: tuple[int, int, int] | None = None
    for t, b_start, payload, b_end in iter_boxes(source, 0, len(source)):
        if t == b"moof":
            pending_moof = (b_start, payload, b_end)
        elif t == b"mdat" and pending_moof is not None:
            fragments.append((pending_moof[0], pending_moof[1], pending_moof[2], payload, b_end))
            pending_moof = None
    if not fragments:
        raise FairPlayError("decrypt_failed", "FairPlay fMP4 分片结构不匹配")

    samples: list[Sample] = []
    for moof_start, moof_payload, moof_end, mdat_payload, mdat_end in fragments:
        for t, _b, traf_payload, traf_end in iter_boxes(source, moof_payload, moof_end):
            if t != b"traf":
                continue
            tfhd = _parse_tfhd(source, traf_payload, traf_end)
            if tfhd["track_id"] != track_id:
                continue
            raw_desc_index = tfhd["desc_index"]
            if raw_desc_index in (None, 0):
                raw_desc_index = default_desc_index or 1
            normalized_index = int(raw_desc_index) - 1
            if normalized_index < 0 or normalized_index >= len(descriptions):
                raise FairPlayError("decrypt_failed", "FairPlay 样本描述索引越界")
            desc = descriptions[normalized_index]
            def_duration = tfhd["def_duration"]
            def_size = tfhd["def_size"]
            # 没有显式 base_data_offset 时按 ISO BMFF 默认从 moof 起点计算；
            # Apple HLS fMP4 的 trun.data_offset 正是相对 moof。
            base_offset = tfhd["base_data_offset"]
            if base_offset is None:
                base_offset = moof_start
            run_end: int | None = None
            traf_samples: list[Sample] = []
            for trun in _parse_truns(source, traf_payload, traf_end):
                data_offset = trun["data_offset"]
                if data_offset is not None:
                    sample_offset = base_offset + data_offset
                else:
                    sample_offset = run_end if run_end is not None else mdat_payload
                for entry in trun["entries"]:
                    size = entry["size"]
                    if size is None:
                        size = def_size if def_size is not None else default_size
                    if size is None or size <= 0:
                        raise FairPlayError("decrypt_failed", "FairPlay 样本大小未知")
                    duration = entry["duration"]
                    if duration is None:
                        duration = def_duration if def_duration is not None else default_duration
                    if sample_offset < mdat_payload or sample_offset + size > mdat_end:
                        raise FairPlayError("decrypt_failed", "FairPlay mdat 样本越界")
                    traf_samples.append(
                        Sample(
                            bytes(source[sample_offset : sample_offset + size]),
                            int(duration or 0),
                            normalized_index,
                        )
                    )
                    sample_offset += size
                run_end = sample_offset
            if desc.fourcc == b"enca" and desc.crypt_scheme == b"cbcs":
                sencs = _parse_senc(
                    source,
                    traf_payload,
                    traf_end,
                    iv_size=desc.tenc_iv_size if desc.is_protected else 0,
                    sample_sizes=[len(sample.data) for sample in traf_samples],
                )
                if sencs:
                    for sample, (iv, subsamples) in zip(traf_samples, sencs):
                        sample.iv = iv
                        sample.subsamples = subsamples
            elif _find_box(source, b"senc", traf_payload, traf_end):
                # legacy cbc2 不使用 senc；若流同时带 senc，说明结构超出当前支持。
                raise FairPlayError("decrypt_failed", "FairPlay legacy cbc2 流包含未支持的 senc")
            samples.extend(traf_samples)
    if not samples:
        raise FairPlayError("decrypt_failed", "FairPlay fMP4 没有音频样本")
    return Track(
        source=source,
        samples=samples,
        codec_entry=codec_entry,
        descriptions=descriptions,
        timescale=timescale,
        track_id=track_id,
        handler=handler,
    )


# ---------------------------------------------------------------------------
# 纯本地 FairPlay 许可申请（Kotone SPC -> Apple CKC）
# ---------------------------------------------------------------------------

_cert_cache: dict[str, bytes] = {}


def fetch_fairplay_certificate(session, timeout: tuple[int, int] = (5, 20)) -> bytes:
    """下载并缓存 Apple 公开 FairPlay 证书包（无需账号令牌）。

    APPLE_FAIRPLAY_CERT_FILE 可指向本地 DER/PEM 证书包以适配离线测试或证书轮换。
    """
    configured = os.environ.get("APPLE_FAIRPLAY_CERT_FILE", "").strip()
    if configured:
        path = Path(configured)
        if not path.is_file():
            raise FairPlayError("decrypt_failed", "Apple FairPlay 证书文件不存在")
        data = path.read_bytes()
    else:
        data = _cert_cache.get(FAIRPLAY_CERT_URL, b"")
        if not data:
            try:
                resp = session.get(FAIRPLAY_CERT_URL, timeout=timeout)
            except Exception as exc:
                raise FairPlayError("network_error", "下载 Apple FairPlay 证书超时") from exc
            if not resp.ok:
                raise FairPlayError("network_error", f"下载 Apple FairPlay 证书失败（{resp.status_code}）")
            data = resp.content
            if len(data) > MAX_CERT_BYTES:
                raise FairPlayError("decrypt_failed", "Apple FairPlay 证书体积异常")
            _cert_cache[FAIRPLAY_CERT_URL] = data
    if not data:
        raise FairPlayError("decrypt_failed", "Apple FairPlay 证书为空")
    return data


def parse_fairplay_reply(data: bytes | str, status_code: int = 200) -> bytes:
    """把 Apple 许可回复解析为内容密钥；失败时抛出带 code 的 FairPlayError。"""
    import json

    if status_code in (401, 403):
        raise FairPlayError("login_required", "Apple Music 拒绝了当前会话的 FairPlay 许可")
    if status_code == 429:
        raise FairPlayError("network_error", "Apple FairPlay 许可服务请求过于频繁")
    if status_code < 200 or status_code >= 300:
        raise FairPlayError("network_error", f"Apple FairPlay 许可服务不可用（{status_code}）")
    if isinstance(data, (bytes, bytearray)):
        raw_text = bytes(data).decode("utf-8", "replace")
    else:
        raw_text = str(data)
    try:
        reply = json.loads(raw_text)
    except ValueError as exc:
        raise FairPlayError("network_error", "Apple FairPlay 许可服务返回了无法解析的响应") from exc
    if not isinstance(reply, dict):
        raise FairPlayError("network_error", "Apple FairPlay 许可服务返回了无效响应")
    license_b64 = reply.get("license")
    if not isinstance(license_b64, str) or not license_b64:
        status = reply.get("status")
        error_code = reply.get("errorCode")
        # status 0 的许可响应可能提供的是其他字段；这里保持明确失败，不把空许可是作成功。
        detail = "未授予该音质的播放许可"
        if status == -1002:
            detail = "Apple 未授予该音轨的 FairPlay 许可（不支持或账号权限不足）"
        elif status == -1001:
            detail = "Apple 拒绝了 FairPlay 许可请求（请求参数或音轨无效）"
        elif status is not None:
            detail = f"Apple 拒绝了 FairPlay 许可请求（status={status}）"
        raise FairPlayError("drm_protected", detail)
    try:
        raw = base64.b64decode(license_b64, validate=True)
    except Exception as exc:
        raise FairPlayError("decrypt_failed", "Apple FairPlay 许可不是有效的 Base64") from exc
    if len(raw) < 44 or len(raw) > 8 * 1024 * 1024:
        raise FairPlayError("decrypt_failed", "Apple FairPlay 许可体积异常")
    return raw


def unwrap_fairplay_ckc(raw_ckc: bytes, *, r1: bytes, anti_replay_seed: bytes, sk: bytes) -> FairPlayKey:
    """用 SPC 会话材料验证并解包 CKC，返回 AES-128 内容密钥和 IV。"""
    try:
        message = kotone_ckc.parse_ckc(raw_ckc)
        unwrapped = kotone_ckc.unwrap_ckc(
            message,
            r1=r1,
            anti_replay_seed=anti_replay_seed,
            sk=sk,
        )
    except Exception as exc:
        raise FairPlayError("decrypt_failed", "Apple FairPlay 许可解包失败") from exc
    key = bytes(unwrapped.key)
    iv = bytes(unwrapped.iv)
    if len(key) != 16 or len(iv) != 16:
        raise FairPlayError("decrypt_failed", "Apple FairPlay 许可未返回 AES-128 密钥和 IV")
    return FairPlayKey(key=key, iv=iv)


def fetch_fairplay_key(
    session,
    adam_id: str,
    key_uri: str,
    cert_der: bytes | None = None,
    *,
    license_url: str | None = None,
    is_library: bool = False,
) -> FairPlayKey:
    """通过当前订阅会话，用纯 Python Kotone SPC v2 向 Apple 申请并解包 FairPlay 密钥。

    该函数仅使用传入的本地 HTTP 会话（其中带用户自己的 media-user-token）访问
    Apple 官方端点；不调用 wrapper、CLI 子进程或在线解码服务。
    """
    validated_id = int(str(adam_id).strip())
    uri = str(key_uri or "").strip()
    if not uri.startswith("skd://") or len(uri) > 2048:
        raise FairPlayError("track_unavailable", "Apple Music 返回了无效的 FairPlay 密钥地址")
    cert = cert_der or fetch_fairplay_certificate(session)
    sk = os.urandom(16)
    r1 = os.urandom(44)
    try:
        spc = kotone_generator.generate(
            kotone_generator.SpcRequest(
                cert_der=cert,
                key_uri=uri,
                adam_id=validated_id,
                sk=sk,
                r1=r1,
            )
        )
    except Exception as exc:
        raise FairPlayError("decrypt_failed", "本地 FairPlay SPC 生成失败") from exc
    seeds = [
        block.get("value")
        for block in kotone_tllv.parse_tllv_stream(spc.tllv)
        if block.get("tag") == kotone_tllv.TAG_ANTI_REPLAY_SEED
    ]
    if not seeds or not seeds[0] or len(seeds[0]) != 16:
        raise FairPlayError("decrypt_failed", "FairPlay SPC 缺少反重放种子")
    payload = {
        "challenge": base64.b64encode(spc.data).decode("ascii"),
        "key-system": "com.apple.fps",
        "uri": uri,
        "adamId": str(validated_id),
        "isLibrary": bool(is_library),
        "user-initiated": True,
    }
    try:
        resp = session.post(
            license_url or FAIRPLAY_LICENSE_URL,
            json=payload,
            timeout=(8, 40),
        )
    except Exception as exc:
        raise FairPlayError("network_error", "连接 Apple FairPlay 许可服务超时") from exc
    raw_ckc = parse_fairplay_reply(resp.content, resp.status_code)  # type: ignore[arg-type]
    return unwrap_fairplay_ckc(
        raw_ckc,
        r1=r1,
        anti_replay_seed=bytes(seeds[0]),
        sk=sk,
    )


# ---------------------------------------------------------------------------
# 写普通 M4A
# ---------------------------------------------------------------------------

def _decrypted_sample_entry(codec_entry: bytes, original_format: bytes | None = None) -> bytes:
    """把 stsd 的 enca sample entry 还原为普通明文编码描述（去掉 sinf 等加密盒）。

    支持 legacy ``cbc2`` 的 AAC（``mp4a``）和 Enhanced HLS ``cbcs`` 的 ALAC
    （``alac``）。后者保留 ``alac`` 配置盒，只删除 sinf 系列加密元数据。
    """
    if len(codec_entry) < AUDIO_SAMPLE_ENTRY_FIXED:
        raise FairPlayError("decrypt_failed", "FairPlay 采样描述长度不足")
    entry_type = codec_entry[4:8]
    target = bytes(original_format) if original_format is not None else b""
    if entry_type == b"mp4a" and not target:
        return codec_entry
    if entry_type != b"enca":
        raise FairPlayError("decrypt_failed", "FairPlay 输入不是 enca/enal 加密采样描述")
    if target not in (b"mp4a", b"alac"):
        raise FairPlayError("decrypt_failed", "纯本地 FairPlay 仅支持 AAC（mp4a）或 ALAC（alac）采样描述")
    if target == b"alac" and not _find_box(codec_entry, b"alac", AUDIO_SAMPLE_ENTRY_FIXED, len(codec_entry)):
        raise FairPlayError("decrypt_failed", "ALAC 加密采样描述缺少 alac 配置盒")
    fixed = bytearray(codec_entry[:AUDIO_SAMPLE_ENTRY_FIXED])
    fixed[4:8] = target
    children = bytearray()
    for t, b_start, _payload, b_end in iter_boxes(codec_entry, AUDIO_SAMPLE_ENTRY_FIXED, len(codec_entry)):
        if t in (b"sinf", b"schi", b"schm", b"frma"):
            continue
        children += codec_entry[b_start:b_end]
    result = bytes(fixed + children)
    # 采样描述盒头部的 size 必须同步更新，否则 stsd 里的条目长度与实际不符。
    return len(result).to_bytes(4, "big") + result[4:]


def _stsd_entries(track: Track) -> bytes:
    """返回解密重封装用的全部明文采样描述（按 stsd 原始顺序）。"""
    descriptions = (
        track.descriptions
        if getattr(track, "descriptions", None)
        else [_parse_sample_description(track.codec_entry)]
        if len(track.codec_entry) >= AUDIO_SAMPLE_ENTRY_FIXED
        else []
    )
    if not descriptions:
        raise FairPlayError("decrypt_failed", "FairPlay 采样描述缺失")
    entries = []
    for desc in descriptions:
        if desc.fourcc != b"enca" or not desc.is_protected:
            raise FairPlayError("decrypt_failed", "纯本地 FairPlay 仅支持受保护的 enca 采样描述")
        if desc.original_format == b"mp4a" and desc.crypt_scheme == b"cbc2":
            pass
        elif desc.original_format == b"alac" and desc.crypt_scheme == b"cbcs":
            pass
        else:
            raise FairPlayError("decrypt_failed", "纯本地 FairPlay 不支持该编码或加密方案")
        entries.append(_decrypted_sample_entry(desc.raw, desc.original_format))
    return len(entries).to_bytes(4, "big") + b"".join(entries)


def _build_mvhd(duration: int, timescale: int) -> bytes:
    matrix = b"".join(v.to_bytes(4, "big") for v in (0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000))
    payload = (
        (0).to_bytes(4, "big") * 2  # creation / modification
        + timescale.to_bytes(4, "big")
        + duration.to_bytes(4, "big")
        + (0x10000).to_bytes(4, "big")  # rate
        + (0x0100).to_bytes(2, "big")  # volume
        + b"\x00\x00"
        + b"\x00" * 8
        + matrix
        + b"\x00" * 24
        + (2).to_bytes(4, "big")  # next_track_ID
    )
    return _full_box(b"mvhd", 0, 0, payload)


def _build_tkhd(duration: int, timescale: int) -> bytes:
    matrix = b"".join(v.to_bytes(4, "big") for v in (0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000))
    payload = (
        (0).to_bytes(4, "big") * 2
        + (1).to_bytes(4, "big")  # track_ID
        + b"\x00" * 4
        + duration.to_bytes(4, "big")
        + b"\x00" * 8
        + (0).to_bytes(2, "big")  # layer
        + (0).to_bytes(2, "big")  # alternate_group
        + (0x0100).to_bytes(2, "big")  # volume
        + b"\x00\x00"
        + matrix
        + b"\x00" * 4  # width
        + b"\x00" * 4  # height
    )
    return _full_box(b"tkhd", 0, 0x7, payload)


def _build_mdhd(duration: int, timescale: int) -> bytes:
    payload = (
        (0).to_bytes(4, "big") * 2
        + timescale.to_bytes(4, "big")
        + duration.to_bytes(4, "big")
        + (0x55C4).to_bytes(2, "big")  # language und
        + b"\x00\x00"
    )
    return _full_box(b"mdhd", 0, 0, payload)


def _build_stts(samples: list[Sample]) -> bytes:
    entries: list[tuple[int, int]] = []
    for sample in samples:
        dur = sample.duration
        if entries and entries[-1][1] == dur:
            entries[-1] = (entries[-1][0] + 1, dur)
        else:
            entries.append((1, dur))
    payload = len(entries).to_bytes(4, "big") + b"".join(
        c.to_bytes(4, "big") + d.to_bytes(4, "big") for c, d in entries
    )
    return _full_box(b"stts", 0, 0, payload)


def _build_stsc(sample_count: int, chunk_size: int) -> bytes:
    if sample_count == 0:
        return _full_box(b"stsc", 0, 0, (0).to_bytes(4, "big"))
    full_chunks = sample_count // chunk_size
    remainder = sample_count % chunk_size
    entries: list[tuple[int, int, int]] = []
    if full_chunks > 0:
        entries.append((1, chunk_size, 1))
    if remainder > 0:
        entries.append((full_chunks + 1, remainder, 1))
    payload = len(entries).to_bytes(4, "big") + b"".join(
        a.to_bytes(4, "big") + b.to_bytes(4, "big") + c.to_bytes(4, "big") for a, b, c in entries
    )
    return _full_box(b"stsc", 0, 0, payload)


def _build_stsz(data: list[bytes]) -> bytes:
    payload = (
        (0).to_bytes(4, "big")  # sample_size = 0（逐条给大小）
        + len(data).to_bytes(4, "big")
        + b"".join(len(d).to_bytes(4, "big") for d in data)
    )
    return _full_box(b"stsz", 0, 0, payload)


def _build_stco(offsets: list[int]) -> bytes:
    payload = len(offsets).to_bytes(4, "big") + b"".join(o.to_bytes(4, "big") for o in offsets)
    return _full_box(b"stco", 0, 0, payload)


def build_m4a(track: Track, decrypted: list[bytes]) -> bytes:
    """把解密的样本重封装成普通 M4A（ftyp + moov + mdat，stco 指向 mdat）。"""
    if len(decrypted) != len(track.samples):
        raise FairPlayError("decrypt_failed", "FairPlay 解密样本数量不匹配")
    duration = sum(s.duration for s in track.samples)
    sample_count = len(track.samples)
    timescale = track.timescale or 44100
    chunk_size = 5
    chunk_count = (sample_count + chunk_size - 1) // chunk_size

    ftyp = _box(b"ftyp", b"M4A " + (0).to_bytes(4, "big") + b"M4A mp42isom")
    stsd = _full_box(b"stsd", 0, 0, _stsd_entries(track))
    stts = _build_stts(track.samples)
    stsc = _build_stsc(sample_count, chunk_size)
    stsz = _build_stsz(decrypted)
    mvhd = _build_mvhd(duration, timescale)
    tkhd = _build_tkhd(duration, timescale)
    mdhd = _build_mdhd(duration, timescale)
    hdlr = _box(
        b"hdlr",
        b"\x00\x00\x00\x00" + b"\x00\x00\x00\x00" + b"soun" + b"\x00" * 12 + b"SoundHandler\x00",
    )
    smhd = _full_box(b"smhd", 0, 0, b"\x00\x00\x00\x00")  # balance + reserved
    dinf = _box(b"dinf", _full_box(b"dref", 0, 0, (1).to_bytes(4, "big") + _full_box(b"url ", 0, 1, b"")))

    # stco 偏移依赖于 ftyp + moov 的总长度；stco 的字节数固定（chunk_count 已定），
    # 因此先用占位偏移构造 moov 求长度，再回填真实偏移，长度保持不变。
    placeholder_offsets = [0] * chunk_count

    def assemble(offsets: list[int]) -> tuple[bytes, bytes, bytes, bytes]:
        stco = _build_stco(offsets)
        stbl = _box(b"stbl", stsd + stts + stsc + stsz + stco)
        minf = _box(b"minf", smhd + dinf + stbl)
        mdia = _box(b"mdia", mdhd + hdlr + minf)
        trak = _box(b"trak", tkhd + mdia)
        moov = _box(b"moov", mvhd + trak)
        return ftyp, moov, stbl, stco

    ftyp_box, moov_box, _, _ = assemble(placeholder_offsets)
    offsets: list[int] = []
    offset = len(ftyp_box) + len(moov_box) + 8  # mdat header
    for i in range(sample_count):
        if i % chunk_size == 0:
            offsets.append(offset)
        offset += len(decrypted[i])
    ftyp_box, moov_box, _, _ = assemble(offsets)
    # 校验回填前后长度一致
    offset = len(ftyp_box) + len(moov_box) + 8
    verify = []
    for i in range(sample_count):
        if i % chunk_size == 0:
            verify.append(offset)
        offset += len(decrypted[i])
    if verify != offsets:
        raise FairPlayError("decrypt_failed", "FairPlay stco 偏移计算不一致")

    mdat_payload = b"".join(decrypted)
    return ftyp_box + moov_box + _box(b"mdat", mdat_payload)


# ---------------------------------------------------------------------------
# 样本解密
# ---------------------------------------------------------------------------

# Enhanced HLS 歌曲线性音频的固定 prefetch 密钥：采样描述 1（0-based 0）使用它，
# 采样描述 2 使用 FairPlay 许可返回的内容密钥。该常量与上游实现一致，仅允许用于
# 同一 enhanced-HLS 歌曲的 cbcs 双描述结构，不能用于任意 AAC。
ENHANCED_HLS_PREFETCH_KEY = bytes.fromhex("32b8ade1769e26b1ffb8986352793fc6")

def decrypt_cbc2_samples(track: Track, key: FairPlayKey) -> list[bytes]:
    """解密 cbc2 fMP4 的全部样本；只接受本模块支持的 AAC/cbc2 结构。

    cbc2 每个样本都从 CKC IV 重新开始 CBC 链，样本各自独立。最后一个不足 16
    字节的块没有对应密文块可链，按 Apple 流约定保留原始字节。
    """
    if len(key.key) != 16 or len(key.iv) != 16:
        raise FairPlayError("decrypt_failed", "FairPlay 内容密钥或 IV 长度无效")
    if len(track.descriptions) != 1:
        raise FairPlayError("decrypt_failed", "当前纯本地 FairPlay 仅支持单一采样描述的 cbc2 AAC 流")
    desc = track.descriptions[0]
    if desc.fourcc != b"enca" or desc.original_format != b"mp4a" or desc.crypt_scheme != b"cbc2":
        raise FairPlayError("decrypt_failed", "纯本地 FairPlay 当前仅支持 cbc2 加密的 AAC 采样描述")
    out: list[bytes] = []
    # 对每个样本的完整 16 字节块整体做 CBC 解密：D(C_i) XOR C_(i-1)、首块 XOR IV，
    # 等效于每样本重置链；末尾不足 16 字节的尾块不参与解密、原样保留。
    for sample in track.samples:
        data = sample.data
        full = len(data) // 16 * 16
        if full:
            decryptor = Cipher(algorithms.AES(key.key), modes.CBC(key.iv)).decryptor()
            plain = decryptor.update(data[:full]) + decryptor.finalize()
        else:
            plain = b""
        out.append(plain + data[full:])
    return out


def decrypt_cbc2_fmp4(source: bytes, key: FairPlayKey) -> bytes:
    """解析 legacy cbc2 fMP4，解密所有样本并重封装为普通 M4A 字节。"""
    track = parse_fmp4(source)
    decrypted = decrypt_cbc2_samples(track, key)
    return build_m4a(track, decrypted)


def _aes128_cbc_decrypt(key: bytes, iv: bytes, data: bytes) -> bytes:
    if len(data) % 16:
        raise FairPlayError("decrypt_failed", "FairPlay AES-CBC 输入不是完整块")
    decryptor = Cipher(algorithms.AES(key), modes.CBC(iv)).decryptor()
    return decryptor.update(data) + decryptor.finalize()


def _aes128_ecb_decrypt(key: bytes, block: bytes) -> bytes:
    decryptor = Cipher(algorithms.AES(key), modes.ECB()).decryptor()
    return decryptor.update(block) + decryptor.finalize()


def _decrypt_cbcs_region(
    region: bytes, key: bytes, iv: bytes, crypt_blocks: int, skip_blocks: int
) -> bytes:
    """解密一个受保护区间（某子样本的 encrypted 部分），返回等长明文。"""
    if not region:
        return region
    period = crypt_blocks + skip_blocks
    if crypt_blocks == 0 and skip_blocks != 0:
        raise FairPlayError("decrypt_failed", "FairPlay cbcs 仅 skip 而没有加密块的模式不受支持")
    if period == 0 or crypt_blocks == 0:
        aligned = len(region) // 16 * 16
        if aligned == 0:
            return region
        return _aes128_cbc_decrypt(key, iv, region[:aligned]) + region[aligned:]
    # 模式化 cbcs：受保护子样本内按块计数，只有加密块参与链接；
    # 每个子样本独立以样本 IV 作为链起点（与 gamdl 原生解密器一致）。
    out = bytearray(region)
    chain = iv
    for block_index, offset in enumerate(range(0, len(region) - len(region) % 16, 16)):
        if block_index % period >= crypt_blocks:
            continue
        ciphertext = bytes(region[offset : offset + 16])
        plain = _aes128_ecb_decrypt(key, ciphertext)
        out[offset : offset + 16] = bytes(a ^ b for a, b in zip(plain, chain))
        chain = ciphertext
    return bytes(out)


def _decrypt_cbcs_sample(
    sample: Sample,
    key: bytes,
    iv: bytes,
    crypt_blocks: int,
    skip_blocks: int,
) -> bytes:
    """按 senc 的子样本表解密一个 cbcs 样本，返回等长明文。"""
    subsamples = sample.subsamples or ((0, len(sample.data)),)
    cursor = 0
    encrypted_total = 0
    for clear, encrypted in subsamples:
        if clear < 0 or encrypted < 0:
            raise FairPlayError("decrypt_failed", "FairPlay senc 子样本长度为负")
        cursor += clear
        if cursor + encrypted > len(sample.data):
            raise FairPlayError("decrypt_failed", "FairPlay senc 子样本范围超过样本")
        cursor += encrypted
        encrypted_total += encrypted
    # 未模式化且多子样本时，cbcs 的加密区间是一条按顺序连续的 CBC 链；
    # 子样本边界可能落在 16 字节块中间，必须先拼接、解密，再按等长原位回填，
    # 不能逐个区间独立解密。清空区（clear）和尾部不足一块的字节保持原样。
    if crypt_blocks == 0 and skip_blocks == 0 and len(subsamples) > 1:
        encrypted_stream = bytearray()
        positions: list[tuple[int, int]] = []
        pos = 0
        for clear, encrypted in subsamples:
            pos += clear
            start = pos
            pos += encrypted
            encrypted_stream += sample.data[start:pos]
            positions.append((start, encrypted))
        aligned = len(encrypted_stream) // 16 * 16
        if aligned:
            encrypted_stream[:aligned] = _aes128_cbc_decrypt(
                key, iv, bytes(encrypted_stream[:aligned])
            )
        out = bytearray(sample.data)
        stream_pos = 0
        for start, size in positions:
            out[start : start + size] = encrypted_stream[stream_pos : stream_pos + size]
            stream_pos += size
        return bytes(out)
    out = bytearray(sample.data)
    pos = 0
    for clear, encrypted in subsamples:
        pos += clear
        start = pos
        pos += encrypted
        out[start:pos] = _decrypt_cbcs_region(
            bytes(sample.data[start:pos]), key, iv, crypt_blocks, skip_blocks
        )
    return bytes(out)


def decrypt_alac_cbcs_samples(track: Track, key: FairPlayKey) -> list[bytes]:
    """解密 Enhanced HLS ALAC（enca/frma=alac/cbcs）样本。

    ``key`` 的 ``key`` 字段必须是 FairPlay CKC 解出的 16 字节内容密钥。
    当 stsd 恰有两个 cbcs ALAC 采样描述时（Apple Enhanced HLS 歌曲布局），
    描述 1 的样本使用固定 prefetch 密钥，描述 2 的样本使用 ``key.key``；
    单描述流全部使用 ``key.key``。每个样本的 IV 来自 ``tenc`` 的
    constant_iv（Per_Sample_IV_Size=0）或 ``senc`` 的 per-sample IV。
    """
    if len(key.key) != 16:
        raise FairPlayError("decrypt_failed", "FairPlay ALAC 内容密钥长度无效")
    descriptions = track.descriptions or []
    if not descriptions:
        raise FairPlayError("decrypt_failed", "FairPlay ALAC 输入缺少采样描述")
    for desc in descriptions:
        if (
            desc.fourcc != b"enca"
            or desc.original_format != b"alac"
            or desc.crypt_scheme != b"cbcs"
            or not desc.is_protected
        ):
            raise FairPlayError("decrypt_failed", "ALAC 样本不是受保护的 enca/alac/cbcs")
        if not _find_box(desc.raw, b"alac", AUDIO_SAMPLE_ENTRY_FIXED, len(desc.raw)):
            raise FairPlayError("decrypt_failed", "ALAC 加密采样描述缺少 alac 配置盒")
    prefetch_layout = len(descriptions) == 2
    out: list[bytes] = []
    for sample in track.samples:
        if sample.desc_index < 0 or sample.desc_index >= len(descriptions):
            raise FairPlayError("decrypt_failed", "FairPlay ALAC 样本描述索引越界")
        desc = descriptions[sample.desc_index]
        if desc.tenc_iv_size == 0:
            if not desc.constant_iv or len(desc.constant_iv) != 16:
                raise FairPlayError("decrypt_failed", "FairPlay ALAC tenc 缺少 16 字节 constant IV")
            full_iv = desc.constant_iv
        elif sample.iv:
            if len(sample.iv) == 8:
                full_iv = sample.iv + b"\x00" * 8
            elif len(sample.iv) == 16:
                full_iv = sample.iv
            else:
                raise FairPlayError("decrypt_failed", "FairPlay ALAC 每样本 IV 长度无效")
        elif desc.constant_iv and len(desc.constant_iv) == 16:
            full_iv = desc.constant_iv
        else:
            raise FairPlayError("decrypt_failed", "FairPlay ALAC 样本缺少 IV")
        use_prefetch = prefetch_layout and sample.desc_index == 0
        sample_key = ENHANCED_HLS_PREFETCH_KEY if use_prefetch else key.key
        out.append(
            _decrypt_cbcs_sample(
                sample,
                sample_key,
                full_iv,
                desc.crypt_blocks,
                desc.skip_blocks,
            )
        )
    if len(out) != len(track.samples):
        raise FairPlayError("decrypt_failed", "FairPlay ALAC 解密样本数量不匹配")
    return out


def decrypt_alac_cbcs_fmp4(source: bytes, key: FairPlayKey) -> bytes:
    """解析 Enhanced HLS ALAC fMP4，解密全部样本并重封装为普通 M4A。"""
    track = parse_fmp4(source)
    decrypted = decrypt_alac_cbcs_samples(track, key)
    return build_m4a(track, decrypted)


# ---------------------------------------------------------------------------
# 自检
# ---------------------------------------------------------------------------

def _build_synthetic_ckc(
    key: bytes, iv: bytes, *, r1: bytes, seed: bytes, sk: bytes, ckc_iv: bytes
) -> bytes:
    """测试用：按 Kotone 的 CKC v1 布局构造只含 R1/EncryptedCK 的许可容器。"""
    from vendor.kotone import container as kc

    def slab(tag: int, value: bytes) -> bytes:
        total = ((len(value) + 15) // 16) * 16
        return tag.to_bytes(8, "big") + total.to_bytes(4, "big") + len(value).to_bytes(4, "big") + value + bytes(total - len(value))

    wrapped_key = kc.aes128_ecb_encrypt(sk, key)
    plaintext = slab(kotone_ckc.TAG_R1, bytes(r1)) + slab(
        kotone_ckc.TAG_ENCRYPTED_CK, bytes(iv) + wrapped_key
    )
    wrap_key = kotone_ckc.ckc_wrap_key(r1, seed)
    encrypted = Cipher(algorithms.AES(wrap_key), modes.CBC(ckc_iv)).encryptor()
    payload = encrypted.update(plaintext) + encrypted.finalize()
    return (1).to_bytes(4, "big") + (0).to_bytes(4, "big") + ckc_iv + len(payload).to_bytes(4, "big") + payload


def _selftest() -> None:
    """本地自检：CKC 解包、FairPlay 错误映射、cbc2 样本解密与 M4A 重封装（不访问网络）。"""
    import json

    r1, seed, sk = os.urandom(44), os.urandom(16), os.urandom(16)
    content_key, content_iv, ckc_iv = os.urandom(16), os.urandom(16), os.urandom(16)
    raw_ckc = _build_synthetic_ckc(content_key, content_iv, r1=r1, seed=seed, sk=sk, ckc_iv=ckc_iv)
    reply_ckc = parse_fairplay_reply(json.dumps({"license": base64.b64encode(raw_ckc).decode()}))
    assert reply_ckc == raw_ckc
    unwrapped = unwrap_fairplay_ckc(raw_ckc, r1=r1, anti_replay_seed=seed, sk=sk)
    assert unwrapped.key == content_key and unwrapped.iv == content_iv
    try:
        unwrap_fairplay_ckc(raw_ckc, r1=os.urandom(44), anti_replay_seed=seed, sk=sk)
        raise AssertionError("invalid R1 CKC unexpectedly unwrapped")
    except FairPlayError as exc:
        assert exc.code == "decrypt_failed"
    for reply, expected in (
        ({"status": -1002}, "drm_protected"),
        ({"status": -1001}, "drm_protected"),
        ({"license": "not-base64!!"}, "decrypt_failed"),
    ):
        try:
            parse_fairplay_reply(json.dumps(reply))
            raise AssertionError("rejected FairPlay reply unexpectedly accepted")
        except FairPlayError as exc:
            assert exc.code == expected, (exc.code, expected)
    try:
        parse_fairplay_reply("{}", status_code=401)
        raise AssertionError("401 unexpectedly accepted")
    except FairPlayError as exc:
        assert exc.code == "login_required"
    def make(box_type: bytes, payload: bytes) -> bytes:
        return (8 + len(payload)).to_bytes(4, "big") + box_type + payload

    # legacy webPlayback 30/34:cbcp 的 stsd：单条 enca，frma=mp4a，schm=cbc2，
    # schi 为空（无 tenc）；audio sample entry 固定部分 28 字节 + esds 子盒。
    sinf = make(
        b"sinf",
        make(b"frma", b"mp4a")
        + _full_box(b"schm", 0, 0, b"cbc2" + (0x00010000).to_bytes(4, "big"))
        + make(b"schi", b""),
    )
    audio_fixed = (
        b"\x00" * 6
        + (1).to_bytes(2, "big")
        + (1).to_bytes(2, "big")
        + b"\x00" * 2
        + b"\x00" * 4
        + (2).to_bytes(2, "big")
        + (16).to_bytes(2, "big")
        + b"\x00" * 4
        + ((44100 << 16)).to_bytes(4, "big")
    )
    assert len(audio_fixed) == AUDIO_SAMPLE_ENTRY_FIXED - 8, len(audio_fixed)
    esds = make(b"esds", bytes.fromhex("00000000038080802200000004808080144014001800000526700003e80005808080021210068080800102"))
    enca = make(b"enca", audio_fixed + esds + sinf)
    stsd = _full_box(b"stsd", 0, 0, (1).to_bytes(4, "big") + enca)
    stbl = make(
        b"stbl",
        stsd
        + _full_box(b"stts", 0, 0, b"\x00" * 4)
        + _full_box(b"stsc", 0, 0, b"\x00" * 4)
        + _full_box(b"stsz", 0, 0, b"\x00" * 8)
        + _full_box(b"stco", 0, 0, b"\x00" * 4),
    )
    minf = make(b"minf", _full_box(b"smhd", 0, 0, b"\x00" * 4) + make(b"dinf", b"") + stbl)
    mdia = make(
        b"mdia",
        _full_box(b"mdhd", 0, 0, b"\x00" * 8 + (44100).to_bytes(4, "big") + (2048).to_bytes(4, "big") + b"\x00" * 4)
        + make(b"hdlr", b"\x00" * 8 + b"soun" + b"\x00" * 12)
        + minf,
    )
    trak = make(b"trak", _full_box(b"tkhd", 0, 7, b"\x00" * 84) + mdia)
    moov = make(
        b"moov",
        _full_box(b"mvhd", 0, 0, b"\x00" * 96)
        + trak
        + make(b"mvex", _full_box(b"trex", 0, 0, (1).to_bytes(4, "big") + (1).to_bytes(4, "big") + (0).to_bytes(4, "big") + (0).to_bytes(4, "big") + (0).to_bytes(4, "big"))),
    )
    ftyp = make(b"ftyp", b"M4A " + b"\x00" * 4 + b"M4A mp42isom")
    tfhd = _full_box(b"tfhd", 0, 0x20018, (1).to_bytes(4, "big") + (1024).to_bytes(4, "big") + (111).to_bytes(4, "big"))
    # 51 字节（3 完整块 + 3 字节尾块）与 12 字节（不足一块）两个样本，验证逐样本重置 IV 和不改尾块。
    plains = [bytes(range(1, 52)), bytes(range(201, 213))]
    sizes = [len(p) for p in plains]
    trun = _full_box(b"trun", 0, 0x200, (2).to_bytes(4, "big") + b"".join(sz.to_bytes(4, "big") for sz in sizes))
    ciphertexts = []
    for plain in plains:
        full = len(plain) // 16 * 16
        enc = Cipher(algorithms.AES(content_key), modes.CBC(content_iv)).encryptor()
        ciphertexts.append(enc.update(plain[:full]) + enc.finalize() + plain[full:])
    assert ciphertexts[0][:16] != ciphertexts[1][:16]
    moof = make(b"moof", _full_box(b"mfhd", 0, 0, (1).to_bytes(4, "big")) + make(b"traf", tfhd + trun))
    mdat = make(b"mdat", b"".join(ciphertexts))
    source = ftyp + moov + moof + mdat
    track = parse_fmp4(source)
    assert len(track.samples) == 2 and [len(s.data) for s in track.samples] == sizes
    assert [s.duration for s in track.samples] == [1024, 1024]
    assert len(track.descriptions) == 1
    desc = track.descriptions[0]
    assert desc.fourcc == b"enca" and desc.original_format == b"mp4a" and desc.crypt_scheme == b"cbc2"
    key = FairPlayKey(content_key, content_iv)
    decrypted = decrypt_cbc2_samples(track, key)
    assert decrypted == plains, [len(x) for x in decrypted]
    out = decrypt_cbc2_fmp4(source, key)
    types = [t for t, *_ in iter_boxes(out, 0, len(out))]
    assert types == [b"ftyp", b"moov", b"mdat"], types
    header_part = out.split(b"mdat")[0]
    assert b"sinf" not in header_part and b"enca" not in header_part and b"mp4a" in header_part
    mdat_box = _find_box(out, b"mdat")
    assert mdat_box and out[mdat_box[1] : mdat_box[2]] == b"".join(plains)
    # 损坏/不支持的加密描述必须显式失败，不能误标或输出错误音频。
    bad_desc = SampleDescription(b"", b"enca", b"mp4a", b"cbcs", None, None)
    bad_track = Track(source, track.samples, track.codec_entry, [bad_desc], track.timescale)
    try:
        decrypt_cbc2_samples(bad_track, key)
        raise AssertionError("cbcs track unexpectedly accepted as cbc2")
    except FairPlayError as exc:
        assert exc.code == "decrypt_failed"
    bad_alac_desc = SampleDescription(b"", b"enca", b"alac", b"cbcs", None, None)
    bad_alac_track = Track(source, track.samples, track.codec_entry, [bad_alac_desc], track.timescale)
    try:
        decrypt_cbc2_samples(bad_alac_track, key)
        raise AssertionError("ALAC track unexpectedly accepted as AAC")
    except FairPlayError as exc:
        assert exc.code == "decrypt_failed"
    # ---- cbcs ALAC 自检 ----
    # 两个 enca/alac/cbcs 采样描述，iv_size=0 + 16 字节 constant_iv；
    # desc 1 (0-based 0) 是 prefetch，用固定 prefetch key；desc 2 用许可 key。
    algo = make(
        b"alac",
        (0).to_bytes(4, "big")
        + (4096).to_bytes(4, "big")  # frameLength
        + bytes([0, 16, 40, 10, 14, 2, 255, 0])  # compatibleVersion..channels
        + (0).to_bytes(2, "big")
        + (640).to_bytes(4, "big")  # maxFrameBytes
        + (256000).to_bytes(4, "big")  # avgBitRate
        + (44100).to_bytes(4, "big"),
    )
    def alac_enca(const_iv: bytes) -> bytes:
        tenc = _full_box(
            b"tenc",
            1,
            0,
            b"\x00"  # reserved
            + b"\x00"  # crypt/skip pattern = 0/0 (不配模式)
            + bytes([1, 0])  # isProtected, Per_Sample_IV_Size = 0
            + b"\x00" * 16  # KID（占位零）
            + bytes([len(const_iv)]) + const_iv,
        )
        return make(
            b"enca",
            audio_fixed
            + algo
            + make(
                b"sinf",
                make(b"frma", b"alac")
                + _full_box(b"schm", 0, 0, b"cbcs" + (0x00010000).to_bytes(4, "big"))
                + make(b"schi", tenc),
            ),
        )
    prefetch_key = bytes.fromhex("32b8ade1769e26b1ffb8986352793fc6")
    iv0 = bytes.fromhex("01fd9a7b55fb7021ec2a7421e38a21f7")
    iv1 = bytes.fromhex("8d9132617dc10dabf6f1e2d1f6333c1b")
    entry0, entry1 = alac_enca(iv0), alac_enca(iv1)
    stsd_alac = _full_box(b"stsd", 0, 0, (2).to_bytes(4, "big") + entry0 + entry1)
    stbl_alac = make(b"stbl", stsd_alac)
    minf_alac = make(b"minf", _full_box(b"smhd", 0, 0, b"\x00" * 4) + make(b"dinf", b"") + stbl_alac)
    mdia_alac = make(
        b"mdia",
        _full_box(b"mdhd", 0, 0, b"\x00" * 8 + (44100).to_bytes(4, "big") + (4096).to_bytes(4, "big") + b"\x00" * 4)
        + make(b"hdlr", b"\x00" * 8 + b"soun" + b"\x00" * 12)
        + minf_alac,
    )
    trak_alac = make(
        b"trak",
        _full_box(b"tkhd", 0, 7, b"\x00" * 12 + (1).to_bytes(4, "big") + b"\x00" * 68) + mdia_alac,
    )
    moov_alac = make(
        b"moov",
        _full_box(b"mvhd", 0, 0, b"\x00" * 96)
        + trak_alac
        + make(
            b"mvex",
            _full_box(
                b"trex",
                0,
                0,
                (1).to_bytes(4, "big") + (1).to_bytes(4, "big") + (4096).to_bytes(4, "big")
                + (0).to_bytes(4, "big") + (0).to_bytes(4, "big"),
            ),
        ),
    )
    # 样本大小跨越多个 16 字节块，且加密区尾部有不完整块，验证尾块不被改写。
    p0 = bytes((i * 7 + 3) & 0xFF for i in range(67))
    p1 = bytes((i * 11 + 5) & 0xFF for i in range(104))
    def enc_cbc(plain: bytes, key16: bytes, iv: bytes) -> bytes:
        full = len(plain) // 16 * 16
        enc = Cipher(algorithms.AES(key16), modes.CBC(iv)).encryptor()
        return enc.update(plain[:full]) + enc.finalize() + plain[full:]
    c0 = enc_cbc(p0, prefetch_key, iv0)
    c1 = enc_cbc(p1, content_key, iv1)
    # 两个 sample description：desc1 -> prefetch，desc2 -> licensed key。
    for desc_i, (dur, ct, iv, prefix) in enumerate(
        [(4096, c0, iv0, prefetch_key), (4096, c1, iv1, content_key)], start=1
    ):
        senc = _full_box(
            b"senc",
            0,
            0x000002,
            (1).to_bytes(4, "big")
            + (1).to_bytes(2, "big")
            + b"\x00\x00"
            + len(ct).to_bytes(4, "big"),
        )
        tfhd = _full_box(
            b"tfhd",
            0,
            0x020000 | 0x000002 | 0x000008 | 0x000010,
            (1).to_bytes(4, "big")
            + desc_i.to_bytes(4, "big")
            + dur.to_bytes(4, "big")
            + len(ct).to_bytes(4, "big"),
        )
        trun = _full_box(
            b"trun",
            0,
            0x000200,
            (1).to_bytes(4, "big") + len(ct).to_bytes(4, "big"),
        )
        moof = make(b"moof", _full_box(b"mfhd", 0, 0, desc_i.to_bytes(4, "big")) + make(b"traf", tfhd + senc + trun))
        # trun 未带 data_offset，按 mdat payload 起点读取
        frag = moof + make(b"mdat", ct)
        if desc_i == 1:
            source_alac = ftyp + moov_alac + frag
        else:
            source_alac += frag
    track_alac = parse_fmp4(source_alac)
    assert len(track_alac.descriptions) == 2
    assert len(track_alac.samples) == 2
    assert [s.desc_index for s in track_alac.samples] == [0, 1]
    assert [len(s.data) for s in track_alac.samples] == [len(c0), len(c1)]
    assert track_alac.samples[0].subsamples == ((0, len(c0)),)
    assert track_alac.samples[0].iv == b""
    assert track_alac.descriptions[0].constant_iv == iv0
    alac_key = FairPlayKey(content_key, b"")  # ALAC cbcs 用 tenc constant_iv，不靠 CKC IV
    dec_alac = decrypt_alac_cbcs_samples(track_alac, alac_key)
    assert dec_alac == [p0, p1], [len(x) for x in dec_alac]
    out_alac = decrypt_alac_cbcs_fmp4(source_alac, alac_key)
    mdat_box = _find_box(out_alac, b"mdat")
    assert mdat_box and out_alac[mdat_box[1] : mdat_box[2]] == p0 + p1
    header_alac = out_alac.split(b"mdat")[0]
    assert b"sinf" not in header_alac and b"enca" not in header_alac and b"alac" in header_alac
    print("[OK] Apple FairPlay 纯本地 CKC、cbc2 与 cbcs ALAC 解密/重封装自检通过")


if __name__ == "__main__":
    import sys

    if "--selftest" in sys.argv:
        _selftest()
    else:
        print("usage: fairplay_local.py --selftest")
