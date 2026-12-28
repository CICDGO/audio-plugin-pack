//! Legacy FairPlay `cbc2` AAC fMP4 decryption and standalone seekable M4A remux.
//!
//! Used by Apple Music webPlayback `30:cbcp256` / `34:cbcp64` AAC streams:
//! - Single `enca` sample description with `sinf/frma = mp4a`, `sinf/schm = cbc2`,
//!   empty `schi` (no `tenc` or `senc`).
//! - Each sample is decrypted independently with AES-128-CBC using `(key, iv)` from
//!   the unwrapped FairPlay CKC; any trailing partial block (< 16 bytes) is left
//!   untouched per Apple's FairPlay stream specification.
//! - Rebuilt into a standard faststart M4A (`ftyp + moov + mdat`) with `sinf`
//!   stripped and `enca` restored to `mp4a`.

use aes::Aes128;
use aes::cipher::{BlockDecrypt, KeyInit, generic_array::GenericArray};

use crate::media::{ErrorKind, MediaError};

const AUDIO_SAMPLE_ENTRY_FIXED: usize = 36;
const MAX_SAMPLES: usize = 2_000_000;

#[derive(Clone, Copy)]
struct BoxSpan {
    kind: [u8; 4],
    start: usize,
    payload: usize,
    end: usize,
}

fn read_be_u16(buf: &[u8], off: usize) -> Result<u16, MediaError> {
    let bytes: [u8; 2] = buf
        .get(off..off + 2)
        .ok_or_else(|| err(ErrorKind::MalformedMedia, "unexpected EOF reading u16"))?
        .try_into()
        .unwrap();
    Ok(u16::from_be_bytes(bytes))
}

fn read_be_u32(buf: &[u8], off: usize) -> Result<u32, MediaError> {
    let bytes: [u8; 4] = buf
        .get(off..off + 4)
        .ok_or_else(|| err(ErrorKind::MalformedMedia, "unexpected EOF reading u32"))?
        .try_into()
        .unwrap();
    Ok(u32::from_be_bytes(bytes))
}

fn read_be_i32(buf: &[u8], off: usize) -> Result<i32, MediaError> {
    let bytes: [u8; 4] = buf
        .get(off..off + 4)
        .ok_or_else(|| err(ErrorKind::MalformedMedia, "unexpected EOF reading i32"))?
        .try_into()
        .unwrap();
    Ok(i32::from_be_bytes(bytes))
}

fn read_be_u64(buf: &[u8], off: usize) -> Result<u64, MediaError> {
    let bytes: [u8; 8] = buf
        .get(off..off + 8)
        .ok_or_else(|| err(ErrorKind::MalformedMedia, "unexpected EOF reading u64"))?
        .try_into()
        .unwrap();
    Ok(u64::from_be_bytes(bytes))
}

fn err(kind: ErrorKind, message: impl Into<String>) -> MediaError {
    MediaError {
        kind,
        message: message.into(),
    }
}

fn iter_boxes(buf: &[u8], start: usize, end: usize) -> Vec<BoxSpan> {
    let mut out = Vec::new();
    let end = end.min(buf.len());
    let mut pos = start;
    while pos + 8 <= end {
        let small = u32::from_be_bytes(buf[pos..pos + 4].try_into().unwrap()) as usize;
        let kind: [u8; 4] = buf[pos + 4..pos + 8].try_into().unwrap();
        let (header, size) = if small == 1 {
            if pos + 16 > end {
                break;
            }
            let Ok(big) = usize::try_from(u64::from_be_bytes(
                buf[pos + 8..pos + 16].try_into().unwrap(),
            )) else {
                break;
            };
            (16usize, big)
        } else if small == 0 {
            (8usize, end - pos)
        } else {
            (8usize, small)
        };
        if size < header || pos.checked_add(size).is_none_or(|next| next > end) {
            break;
        }
        out.push(BoxSpan {
            kind,
            start: pos,
            payload: pos + header,
            end: pos + size,
        });
        pos += size;
    }
    out
}

fn find_box(buf: &[u8], kind: &[u8; 4], start: usize, end: usize) -> Option<BoxSpan> {
    iter_boxes(buf, start, end)
        .into_iter()
        .find(|b| &b.kind == kind)
}

fn make_box(kind: &[u8; 4], payload: &[u8]) -> Result<Vec<u8>, MediaError> {
    let len = u32::try_from(payload.len().checked_add(8).ok_or_else(|| {
        err(ErrorKind::MalformedMedia, "MP4 box size overflow")
    })?)
    .map_err(|_| err(ErrorKind::UnsupportedMedia, "MP4 box exceeds 4 GiB"))?;
    let mut out = Vec::with_capacity(len as usize);
    out.extend_from_slice(&len.to_be_bytes());
    out.extend_from_slice(kind);
    out.extend_from_slice(payload);
    Ok(out)
}

fn make_full_box(kind: &[u8; 4], version: u8, flags: u32, payload: &[u8]) -> Result<Vec<u8>, MediaError> {
    let mut body = Vec::with_capacity(4 + payload.len());
    body.push(version);
    body.extend_from_slice(&flags.to_be_bytes()[1..4]);
    body.extend_from_slice(payload);
    make_box(kind, &body)
}

struct SampleInfo {
    offset: usize,
    size: usize,
    duration: u32,
}

struct ParsedCbc2Track {
    decrypted_sample_entry: Vec<u8>,
    timescale: u32,
    samples: Vec<SampleInfo>,
}

fn parse_and_clean_cbc2_stsd(
    buf: &[u8],
    stbl_payload: usize,
    stbl_end: usize,
) -> Result<Vec<u8>, MediaError> {
    let stsd = find_box(buf, b"stsd", stbl_payload, stbl_end)
        .ok_or_else(|| err(ErrorKind::MalformedMedia, "FairPlay input missing stsd"))?;
    if stsd.payload + 8 > stsd.end {
        return Err(err(ErrorKind::MalformedMedia, "FairPlay stsd truncated"));
    }
    let entry_count = read_be_u32(buf, stsd.payload + 4)?;
    if entry_count != 1 {
        return Err(err(
            ErrorKind::UnsupportedMedia,
            "legacy cbc2 AAC requires exactly one sample description",
        ));
    }
    let pos = stsd.payload + 8;
    if pos + 8 > stsd.end {
        return Err(err(ErrorKind::MalformedMedia, "FairPlay stsd entry missing"));
    }
    let entry_size = read_be_u32(buf, pos)? as usize;
    if entry_size < AUDIO_SAMPLE_ENTRY_FIXED || pos + entry_size > stsd.end {
        return Err(err(ErrorKind::MalformedMedia, "FairPlay stsd entry length invalid"));
    }
    let entry = &buf[pos..pos + entry_size];
    if &entry[4..8] != b"enca" {
        return Err(err(
            ErrorKind::UnsupportedMedia,
            "legacy cbc2 AAC requires protected enca sample entry",
        ));
    }
    let sinf = find_box(entry, b"sinf", AUDIO_SAMPLE_ENTRY_FIXED, entry.len())
        .ok_or_else(|| err(ErrorKind::MalformedMedia, "FairPlay enca missing sinf"))?;
    let frma = find_box(entry, b"frma", sinf.payload, sinf.end)
        .ok_or_else(|| err(ErrorKind::MalformedMedia, "FairPlay sinf missing frma"))?;
    if frma.payload + 4 > frma.end || &entry[frma.payload..frma.payload + 4] != b"mp4a" {
        return Err(err(
            ErrorKind::UnsupportedMedia,
            "legacy cbc2 only supports mp4a AAC sample entries",
        ));
    }
    let schm = find_box(entry, b"schm", sinf.payload, sinf.end)
        .ok_or_else(|| err(ErrorKind::MalformedMedia, "FairPlay sinf missing schm"))?;
    if schm.payload + 8 > schm.end || &entry[schm.payload + 4..schm.payload + 8] != b"cbc2" {
        return Err(err(
            ErrorKind::UnsupportedMedia,
            "expected FairPlay cbc2 encryption scheme",
        ));
    }

    // Rebuild clear mp4a sample entry: preserve fixed 36-byte header (changing fourcc to mp4a)
    // and all child boxes except sinf/schi/schm/frma.
    let mut cleaned = Vec::with_capacity(entry.len());
    cleaned.extend_from_slice(&entry[..AUDIO_SAMPLE_ENTRY_FIXED]);
    cleaned[4..8].copy_from_slice(b"mp4a");
    for child in iter_boxes(entry, AUDIO_SAMPLE_ENTRY_FIXED, entry.len()) {
        if matches!(&child.kind, b"sinf" | b"schi" | b"schm" | b"frma") {
            continue;
        }
        cleaned.extend_from_slice(&entry[child.start..child.end]);
    }
    let cleaned_len = u32::try_from(cleaned.len())
        .map_err(|_| err(ErrorKind::MalformedMedia, "sample entry length overflow"))?;
    cleaned[0..4].copy_from_slice(&cleaned_len.to_be_bytes());
    Ok(cleaned)
}

fn parse_cbc2_fmp4(source: &[u8]) -> Result<ParsedCbc2Track, MediaError> {
    let moov = find_box(source, b"moov", 0, source.len())
        .ok_or_else(|| err(ErrorKind::MalformedMedia, "FairPlay fMP4 missing moov"))?;

    let mut audio_trak: Option<(BoxSpan, u32)> = None;
    for trak in iter_boxes(source, moov.payload, moov.end) {
        if &trak.kind != b"trak" {
            continue;
        }
        let Some(mdia) = find_box(source, b"mdia", trak.payload, trak.end) else {
            continue;
        };
        let Some(hdlr) = find_box(source, b"hdlr", mdia.payload, mdia.end) else {
            continue;
        };
        if hdlr.payload + 12 > hdlr.end || &source[hdlr.payload + 8..hdlr.payload + 12] != b"soun" {
            continue;
        }
        let mut track_id = 1u32;
        if let Some(tkhd) = find_box(source, b"tkhd", trak.payload, trak.end) {
            if tkhd.payload < tkhd.end {
                let version = source[tkhd.payload];
                let id_off = tkhd.payload + if version == 1 { 20 } else { 12 };
                if id_off + 4 <= tkhd.end {
                    let parsed = read_be_u32(source, id_off)?;
                    if parsed != 0 {
                        track_id = parsed;
                    }
                }
            }
        }
        audio_trak = Some((trak, track_id));
        break;
    }

    let (trak, track_id) = audio_trak
        .ok_or_else(|| err(ErrorKind::MalformedMedia, "FairPlay fMP4 missing audio trak"))?;
    let mdia = find_box(source, b"mdia", trak.payload, trak.end)
        .ok_or_else(|| err(ErrorKind::MalformedMedia, "FairPlay fMP4 missing mdia"))?;

    let mut timescale = 44100u32;
    if let Some(mdhd) = find_box(source, b"mdhd", mdia.payload, mdia.end) {
        if mdhd.payload + 16 > mdhd.end {
            return Err(err(ErrorKind::MalformedMedia, "FairPlay mdhd truncated"));
        }
        let version = source[mdhd.payload];
        let ts_off = mdhd.payload + if version == 1 { 20 } else { 12 };
        let parsed = read_be_u32(source, ts_off)?;
        if parsed != 0 {
            timescale = parsed;
        }
    }

    let minf = find_box(source, b"minf", mdia.payload, mdia.end)
        .ok_or_else(|| err(ErrorKind::MalformedMedia, "FairPlay fMP4 missing minf"))?;
    let stbl = find_box(source, b"stbl", minf.payload, minf.end)
        .ok_or_else(|| err(ErrorKind::MalformedMedia, "FairPlay fMP4 missing stbl"))?;
    let decrypted_sample_entry = parse_and_clean_cbc2_stsd(source, stbl.payload, stbl.end)?;

    let mut default_duration = 0u32;
    let mut default_size = 0u32;
    if let Some(mvex) = find_box(source, b"mvex", moov.payload, moov.end) {
        for trex in iter_boxes(source, mvex.payload, mvex.end) {
            if &trex.kind == b"trex" && trex.payload + 24 <= trex.end {
                let trex_track_id = read_be_u32(source, trex.payload + 4)?;
                if trex_track_id == track_id || default_duration == 0 {
                    default_duration = read_be_u32(source, trex.payload + 12)?;
                    default_size = read_be_u32(source, trex.payload + 16)?;
                    if trex_track_id == track_id {
                        break;
                    }
                }
            }
        }
    }

    let mut fragments: Vec<(BoxSpan, BoxSpan)> = Vec::new();
    let mut pending_moof: Option<BoxSpan> = None;
    for top in iter_boxes(source, 0, source.len()) {
        if &top.kind == b"moof" {
            pending_moof = Some(top);
        } else if &top.kind == b"mdat" {
            if let Some(moof) = pending_moof.take() {
                fragments.push((moof, top));
            }
        }
    }
    if fragments.is_empty() {
        return Err(err(ErrorKind::MalformedMedia, "FairPlay fMP4 contains no moof/mdat pairs"));
    }

    let mut samples = Vec::new();
    for (moof, mdat) in fragments {
        for traf in iter_boxes(source, moof.payload, moof.end) {
            if &traf.kind != b"traf" {
                continue;
            }
            let tfhd = find_box(source, b"tfhd", traf.payload, traf.end)
                .ok_or_else(|| err(ErrorKind::MalformedMedia, "FairPlay traf missing tfhd"))?;
            if tfhd.payload + 8 > tfhd.end {
                return Err(err(ErrorKind::MalformedMedia, "FairPlay tfhd truncated"));
            }
            let tfhd_flags = read_be_u32(source, tfhd.payload)? & 0x00FF_FFFF;
            let tfhd_track_id = read_be_u32(source, tfhd.payload + 4)?;
            if tfhd_track_id != track_id {
                continue;
            }
            if find_box(source, b"senc", traf.payload, traf.end).is_some() {
                return Err(err(
                    ErrorKind::UnsupportedMedia,
                    "legacy cbc2 stream unexpectedly contains senc",
                ));
            }
            let mut idx = tfhd.payload + 8;
            let mut base_data_offset: Option<usize> = None;
            let mut tfhd_def_duration: Option<u32> = None;
            let mut tfhd_def_size: Option<u32> = None;

            if tfhd_flags & 0x000001 != 0 {
                let off = read_be_u64(source, idx)?;
                base_data_offset = Some(usize::try_from(off).map_err(|_| {
                    err(ErrorKind::MalformedMedia, "tfhd base_data_offset overflow")
                })?);
                idx += 8;
            }
            if tfhd_flags & 0x000002 != 0 {
                let desc_index = read_be_u32(source, idx)?;
                if desc_index > 1 {
                    return Err(err(
                        ErrorKind::UnsupportedMedia,
                        "legacy cbc2 sample_description_index out of range",
                    ));
                }
                idx += 4;
            }
            if tfhd_flags & 0x000008 != 0 {
                tfhd_def_duration = Some(read_be_u32(source, idx)?);
                idx += 4;
            }
            if tfhd_flags & 0x000010 != 0 {
                tfhd_def_size = Some(read_be_u32(source, idx)?);
                idx += 4;
            }
            let _ = idx;

            let base_offset = base_data_offset.unwrap_or(moof.start);
            let mut run_end: Option<usize> = None;
            let mut saw_trun = false;

            for trun in iter_boxes(source, traf.payload, traf.end) {
                if &trun.kind != b"trun" {
                    continue;
                }
                saw_trun = true;
                if trun.payload + 8 > trun.end {
                    return Err(err(ErrorKind::MalformedMedia, "FairPlay trun truncated"));
                }
                let trun_flags = read_be_u32(source, trun.payload)? & 0x00FF_FFFF;
                let count = read_be_u32(source, trun.payload + 4)? as usize;
                if count > MAX_SAMPLES || samples.len().saturating_add(count) > MAX_SAMPLES {
                    return Err(err(ErrorKind::MalformedMedia, "FairPlay trun sample count too large"));
                }
                let mut pos = trun.payload + 8;
                let data_offset = if trun_flags & 0x000001 != 0 {
                    let v = read_be_i32(source, pos)?;
                    pos += 4;
                    Some(v)
                } else {
                    None
                };
                if trun_flags & 0x000004 != 0 {
                    if pos + 4 > trun.end {
                        return Err(err(ErrorKind::MalformedMedia, "trun first_sample_flags truncated"));
                    }
                    pos += 4;
                }

                let mut sample_offset = if let Some(rel) = data_offset {
                    let computed = (base_offset as i128) + (rel as i128);
                    usize::try_from(computed).map_err(|_| {
                        err(ErrorKind::MalformedMedia, "trun data_offset underflow")
                    })?
                } else {
                    run_end.unwrap_or(mdat.payload)
                };

                for _ in 0..count {
                    let duration = if trun_flags & 0x000100 != 0 {
                        let d = read_be_u32(source, pos)?;
                        pos += 4;
                        d
                    } else {
                        tfhd_def_duration.unwrap_or(default_duration)
                    };
                    let size = if trun_flags & 0x000200 != 0 {
                        let s = read_be_u32(source, pos)? as usize;
                        pos += 4;
                        s
                    } else {
                        tfhd_def_size.unwrap_or(default_size) as usize
                    };
                    if trun_flags & 0x000400 != 0 {
                        if pos + 4 > trun.end {
                            return Err(err(ErrorKind::MalformedMedia, "trun sample_flags truncated"));
                        }
                        pos += 4;
                    }
                    if trun_flags & 0x000800 != 0 {
                        if pos + 4 > trun.end {
                            return Err(err(ErrorKind::MalformedMedia, "trun cto truncated"));
                        }
                        pos += 4;
                    }
                    if size == 0 {
                        return Err(err(ErrorKind::MalformedMedia, "FairPlay sample size is zero"));
                    }
                    let sample_end = sample_offset.checked_add(size).ok_or_else(|| {
                        err(ErrorKind::MalformedMedia, "FairPlay sample offset overflow")
                    })?;
                    if sample_offset < mdat.payload || sample_end > mdat.end {
                        return Err(err(ErrorKind::MalformedMedia, "FairPlay sample outside mdat"));
                    }
                    samples.push(SampleInfo {
                        offset: sample_offset,
                        size,
                        duration,
                    });
                    sample_offset = sample_end;
                }
                run_end = Some(sample_offset);
            }
            if !saw_trun {
                return Err(err(ErrorKind::MalformedMedia, "FairPlay traf missing trun"));
            }
        }
    }

    if samples.is_empty() {
        return Err(err(ErrorKind::MalformedMedia, "FairPlay fMP4 has no audio samples"));
    }

    let _ = read_be_u16; // keep helper warning-free if unused
    Ok(ParsedCbc2Track {
        decrypted_sample_entry,
        timescale,
        samples,
    })
}

fn decrypt_sample_cbc2(cipher: &Aes128, iv: &[u8; 16], src: &[u8], out: &mut Vec<u8>) {
    let full = (src.len() / 16) * 16;
    let mut prev = *iv;
    for chunk in src[..full].chunks_exact(16) {
        let mut block = GenericArray::clone_from_slice(chunk);
        cipher.decrypt_block(&mut block);
        for i in 0..16 {
            block[i] ^= prev[i];
        }
        out.extend_from_slice(&block);
        prev.copy_from_slice(chunk);
    }
    if full < src.len() {
        out.extend_from_slice(&src[full..]);
    }
}

fn build_mvhd(duration: u32, timescale: u32) -> Result<Vec<u8>, MediaError> {
    let mut payload = Vec::with_capacity(96);
    payload.extend_from_slice(&0u32.to_be_bytes()); // creation
    payload.extend_from_slice(&0u32.to_be_bytes()); // modification
    payload.extend_from_slice(&timescale.to_be_bytes());
    payload.extend_from_slice(&duration.to_be_bytes());
    payload.extend_from_slice(&0x0001_0000u32.to_be_bytes()); // rate 1.0
    payload.extend_from_slice(&0x0100u16.to_be_bytes()); // volume 1.0
    payload.extend_from_slice(&[0u8; 10]);
    for v in [0x10000u32, 0, 0, 0, 0x10000, 0, 0, 0, 0x4000_0000] {
        payload.extend_from_slice(&v.to_be_bytes());
    }
    payload.extend_from_slice(&[0u8; 24]);
    payload.extend_from_slice(&2u32.to_be_bytes()); // next_track_ID
    make_full_box(b"mvhd", 0, 0, &payload)
}

fn build_tkhd(duration: u32) -> Result<Vec<u8>, MediaError> {
    let mut payload = Vec::with_capacity(80);
    payload.extend_from_slice(&0u32.to_be_bytes()); // creation
    payload.extend_from_slice(&0u32.to_be_bytes()); // modification
    payload.extend_from_slice(&1u32.to_be_bytes()); // track_ID
    payload.extend_from_slice(&0u32.to_be_bytes()); // reserved
    payload.extend_from_slice(&duration.to_be_bytes());
    payload.extend_from_slice(&[0u8; 8]);
    payload.extend_from_slice(&0u16.to_be_bytes()); // layer
    payload.extend_from_slice(&0u16.to_be_bytes()); // alternate_group
    payload.extend_from_slice(&0x0100u16.to_be_bytes()); // volume
    payload.extend_from_slice(&0u16.to_be_bytes());
    for v in [0x10000u32, 0, 0, 0, 0x10000, 0, 0, 0, 0x4000_0000] {
        payload.extend_from_slice(&v.to_be_bytes());
    }
    payload.extend_from_slice(&0u32.to_be_bytes()); // width
    payload.extend_from_slice(&0u32.to_be_bytes()); // height
    make_full_box(b"tkhd", 0, 0x7, &payload)
}

fn build_mdhd(duration: u32, timescale: u32) -> Result<Vec<u8>, MediaError> {
    let mut payload = Vec::with_capacity(20);
    payload.extend_from_slice(&0u32.to_be_bytes());
    payload.extend_from_slice(&0u32.to_be_bytes());
    payload.extend_from_slice(&timescale.to_be_bytes());
    payload.extend_from_slice(&duration.to_be_bytes());
    payload.extend_from_slice(&0x55C4u16.to_be_bytes()); // language 'und'
    payload.extend_from_slice(&0u16.to_be_bytes());
    make_full_box(b"mdhd", 0, 0, &payload)
}

fn build_stts(samples: &[SampleInfo]) -> Result<Vec<u8>, MediaError> {
    let mut entries: Vec<(u32, u32)> = Vec::new();
    for s in samples {
        if let Some(last) = entries.last_mut() {
            if last.1 == s.duration {
                last.0 += 1;
                continue;
            }
        }
        entries.push((1, s.duration));
    }
    let mut payload = Vec::with_capacity(4 + entries.len() * 8);
    payload.extend_from_slice(&(entries.len() as u32).to_be_bytes());
    for (count, dur) in entries {
        payload.extend_from_slice(&count.to_be_bytes());
        payload.extend_from_slice(&dur.to_be_bytes());
    }
    make_full_box(b"stts", 0, 0, &payload)
}

fn build_stsc(sample_count: u32, chunk_size: u32) -> Result<Vec<u8>, MediaError> {
    let mut entries: Vec<(u32, u32, u32)> = Vec::new();
    let full_chunks = sample_count / chunk_size;
    let remainder = sample_count % chunk_size;
    if full_chunks > 0 {
        entries.push((1, chunk_size, 1));
    }
    if remainder > 0 {
        entries.push((full_chunks + 1, remainder, 1));
    }
    let mut payload = Vec::with_capacity(4 + entries.len() * 12);
    payload.extend_from_slice(&(entries.len() as u32).to_be_bytes());
    for (first, count, desc) in entries {
        payload.extend_from_slice(&first.to_be_bytes());
        payload.extend_from_slice(&count.to_be_bytes());
        payload.extend_from_slice(&desc.to_be_bytes());
    }
    make_full_box(b"stsc", 0, 0, &payload)
}

fn build_stsz(samples: &[SampleInfo]) -> Result<Vec<u8>, MediaError> {
    let mut payload = Vec::with_capacity(8 + samples.len() * 4);
    payload.extend_from_slice(&0u32.to_be_bytes());
    payload.extend_from_slice(&(samples.len() as u32).to_be_bytes());
    for s in samples {
        payload.extend_from_slice(&(s.size as u32).to_be_bytes());
    }
    make_full_box(b"stsz", 0, 0, &payload)
}

fn build_stco(offsets: &[u32]) -> Result<Vec<u8>, MediaError> {
    let mut payload = Vec::with_capacity(4 + offsets.len() * 4);
    payload.extend_from_slice(&(offsets.len() as u32).to_be_bytes());
    for off in offsets {
        payload.extend_from_slice(&off.to_be_bytes());
    }
    make_full_box(b"stco", 0, 0, &payload)
}

/// Decrypt a legacy FairPlay `cbc2` AAC fMP4 buffer and remux into a standalone
/// faststart M4A (`ftyp + moov + mdat`).
pub fn decrypt_cbc2_to_m4a(
    source: &[u8],
    key: &[u8],
    iv: &[u8],
) -> Result<Vec<u8>, MediaError> {
    let key16: &[u8; 16] = key
        .try_into()
        .map_err(|_| err(ErrorKind::InvalidArgument, "FairPlay key must be 16 bytes"))?;
    let iv16: &[u8; 16] = iv
        .try_into()
        .map_err(|_| err(ErrorKind::InvalidArgument, "FairPlay IV must be 16 bytes"))?;
    if source.is_empty() {
        return Err(err(ErrorKind::InvalidArgument, "encrypted input is empty"));
    }

    let track = parse_cbc2_fmp4(source)?;
    let cipher = Aes128::new(key16.into());
    let total_payload: usize = track.samples.iter().map(|s| s.size).sum();
    let mut mdat_payload = Vec::with_capacity(total_payload);
    for sample in &track.samples {
        let encrypted = &source[sample.offset..sample.offset + sample.size];
        decrypt_sample_cbc2(&cipher, iv16, encrypted, &mut mdat_payload);
    }

    let duration_u64: u64 = track.samples.iter().map(|s| u64::from(s.duration)).sum();
    let duration = u32::try_from(duration_u64).unwrap_or(u32::MAX);
    let timescale = if track.timescale == 0 { 44100 } else { track.timescale };
    let sample_count = u32::try_from(track.samples.len())
        .map_err(|_| err(ErrorKind::UnsupportedMedia, "too many samples"))?;
    let chunk_size = 5u32;
    let chunk_count = sample_count.div_ceil(chunk_size) as usize;

    let ftyp = make_box(b"ftyp", b"M4A \x00\x00\x00\x00M4A mp42isom")?;
    let mut stsd_payload = Vec::with_capacity(4 + track.decrypted_sample_entry.len());
    stsd_payload.extend_from_slice(&1u32.to_be_bytes());
    stsd_payload.extend_from_slice(&track.decrypted_sample_entry);
    let stsd = make_full_box(b"stsd", 0, 0, &stsd_payload)?;
    let stts = build_stts(&track.samples)?;
    let stsc = build_stsc(sample_count, chunk_size)?;
    let stsz = build_stsz(&track.samples)?;
    let mvhd = build_mvhd(duration, timescale)?;
    let tkhd = build_tkhd(duration)?;
    let mdhd = build_mdhd(duration, timescale)?;

    let mut hdlr_payload = Vec::with_capacity(33);
    hdlr_payload.extend_from_slice(&[0u8; 8]);
    hdlr_payload.extend_from_slice(b"soun");
    hdlr_payload.extend_from_slice(&[0u8; 12]);
    hdlr_payload.extend_from_slice(b"SoundHandler\0");
    let hdlr = make_box(b"hdlr", &hdlr_payload)?;
    let smhd = make_full_box(b"smhd", 0, 0, &[0u8; 4])?;
    let url_box = make_full_box(b"url ", 0, 1, &[])?;
    let mut dref_payload = Vec::with_capacity(4 + url_box.len());
    dref_payload.extend_from_slice(&1u32.to_be_bytes());
    dref_payload.extend_from_slice(&url_box);
    let dref = make_full_box(b"dref", 0, 0, &dref_payload)?;
    let dinf = make_box(b"dinf", &dref)?;

    let assemble_moov = |offsets: &[u32]| -> Result<Vec<u8>, MediaError> {
        let stco = build_stco(offsets)?;
        let mut stbl_body = Vec::with_capacity(stsd.len() + stts.len() + stsc.len() + stsz.len() + stco.len());
        stbl_body.extend_from_slice(&stsd);
        stbl_body.extend_from_slice(&stts);
        stbl_body.extend_from_slice(&stsc);
        stbl_body.extend_from_slice(&stsz);
        stbl_body.extend_from_slice(&stco);
        let stbl = make_box(b"stbl", &stbl_body)?;

        let mut minf_body = Vec::with_capacity(smhd.len() + dinf.len() + stbl.len());
        minf_body.extend_from_slice(&smhd);
        minf_body.extend_from_slice(&dinf);
        minf_body.extend_from_slice(&stbl);
        let minf = make_box(b"minf", &minf_body)?;

        let mut mdia_body = Vec::with_capacity(mdhd.len() + hdlr.len() + minf.len());
        mdia_body.extend_from_slice(&mdhd);
        mdia_body.extend_from_slice(&hdlr);
        mdia_body.extend_from_slice(&minf);
        let mdia = make_box(b"mdia", &mdia_body)?;

        let mut trak_body = Vec::with_capacity(tkhd.len() + mdia.len());
        trak_body.extend_from_slice(&tkhd);
        trak_body.extend_from_slice(&mdia);
        let trak = make_box(b"trak", &trak_body)?;

        let mut moov_body = Vec::with_capacity(mvhd.len() + trak.len());
        moov_body.extend_from_slice(&mvhd);
        moov_body.extend_from_slice(&trak);
        make_box(b"moov", &moov_body)
    };

    let placeholder = vec![0u32; chunk_count];
    let probe_moov = assemble_moov(&placeholder)?;
    let mut offsets = Vec::with_capacity(chunk_count);
    let mut cursor = ftyp.len() + probe_moov.len() + 8; // mdat header
    for (i, sample) in track.samples.iter().enumerate() {
        if i % (chunk_size as usize) == 0 {
            offsets.push(u32::try_from(cursor).map_err(|_| {
                err(ErrorKind::UnsupportedMedia, "M4A exceeds 32-bit stco offset limit")
            })?);
        }
        cursor += sample.size;
    }
    let moov = assemble_moov(&offsets)?;
    if moov.len() != probe_moov.len() {
        return Err(err(ErrorKind::MalformedMedia, "stco offset length mismatch"));
    }
    let mdat = make_box(b"mdat", &mdat_payload)?;

    let mut out = Vec::with_capacity(ftyp.len() + moov.len() + mdat.len());
    out.extend_from_slice(&ftyp);
    out.extend_from_slice(&moov);
    out.extend_from_slice(&mdat);
    Ok(out)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use aes::cipher::BlockEncrypt;

    fn aes_cbc_encrypt_sample(key: &[u8; 16], iv: &[u8; 16], plain: &[u8]) -> Vec<u8> {
        let cipher = Aes128::new(key.into());
        let full = (plain.len() / 16) * 16;
        let mut out = Vec::with_capacity(plain.len());
        let mut prev = *iv;
        for chunk in plain[..full].chunks_exact(16) {
            let mut block = GenericArray::clone_from_slice(chunk);
            for i in 0..16 {
                block[i] ^= prev[i];
            }
            cipher.encrypt_block(&mut block);
            out.extend_from_slice(&block);
            prev.copy_from_slice(&block);
        }
        out.extend_from_slice(&plain[full..]);
        out
    }

    pub(crate) fn build_synthetic_cbc2_fmp4(
        scheme: &[u8; 4],
        frma_fmt: &[u8; 4],
        key: &[u8; 16],
        iv: &[u8; 16],
        samples: &[&[u8]],
    ) -> Vec<u8> {
        let sinf = make_box(
            b"sinf",
            &[
                make_box(b"frma", frma_fmt).unwrap(),
                make_full_box(b"schm", 0, 0, &[scheme.as_slice(), &0x0001_0000u32.to_be_bytes()].concat()).unwrap(),
                make_box(b"schi", &[]).unwrap(),
            ]
            .concat(),
        )
        .unwrap();
        let mut audio_fixed = Vec::new();
        audio_fixed.extend_from_slice(&[0u8; 6]);
        audio_fixed.extend_from_slice(&1u16.to_be_bytes());
        audio_fixed.extend_from_slice(&1u16.to_be_bytes()); // version 1
        audio_fixed.extend_from_slice(&[0u8; 6]);
        audio_fixed.extend_from_slice(&2u16.to_be_bytes());
        audio_fixed.extend_from_slice(&16u16.to_be_bytes());
        audio_fixed.extend_from_slice(&[0u8; 4]);
        audio_fixed.extend_from_slice(&(44100u32 << 16).to_be_bytes());
        assert_eq!(audio_fixed.len(), AUDIO_SAMPLE_ENTRY_FIXED - 8);
        let esds = make_box(b"esds", &[0u8; 16]).unwrap();
        let enca = make_box(b"enca", &[audio_fixed, esds, sinf].concat()).unwrap();
        let stsd = make_full_box(b"stsd", 0, 0, &[1u32.to_be_bytes().as_slice(), &enca].concat()).unwrap();
        let stbl = make_box(b"stbl", &stsd).unwrap();
        let minf = make_box(b"minf", &[make_full_box(b"smhd", 0, 0, &[0u8; 4]).unwrap(), make_box(b"dinf", &[]).unwrap(), stbl].concat()).unwrap();
        let mdia = make_box(
            b"mdia",
            &[
                make_full_box(b"mdhd", 0, 0, &[&[0u8; 8][..], &44100u32.to_be_bytes(), &2048u32.to_be_bytes(), &[0u8; 4]].concat()).unwrap(),
                make_box(b"hdlr", &[&[0u8; 8][..], b"soun", &[0u8; 12]].concat()).unwrap(),
                minf,
            ]
            .concat(),
        )
        .unwrap();
        let trak = make_box(b"trak", &[make_full_box(b"tkhd", 0, 7, &[0u8; 80]).unwrap(), mdia].concat()).unwrap();
        let trex = make_full_box(b"trex", 0, 0, &[1u32.to_be_bytes(), 1u32.to_be_bytes(), 0u32.to_be_bytes(), 0u32.to_be_bytes(), 0u32.to_be_bytes()].concat()).unwrap();
        let moov = make_box(b"moov", &[make_full_box(b"mvhd", 0, 0, &[0u8; 96]).unwrap(), trak, make_box(b"mvex", &trex).unwrap()].concat()).unwrap();
        let ftyp = make_box(b"ftyp", b"M4A \x00\x00\x00\x00M4A mp42isom").unwrap();

        let ciphertexts: Vec<Vec<u8>> = samples
            .iter()
            .map(|p| aes_cbc_encrypt_sample(key, iv, p))
            .collect();
        let tfhd = make_full_box(
            b"tfhd",
            0,
            0x20018,
            &[1u32.to_be_bytes(), 1024u32.to_be_bytes(), 111u32.to_be_bytes()].concat(),
        )
        .unwrap();
        let mut trun_body = (samples.len() as u32).to_be_bytes().to_vec();
        for c in &ciphertexts {
            trun_body.extend_from_slice(&(c.len() as u32).to_be_bytes());
        }
        let trun = make_full_box(b"trun", 0, 0x200, &trun_body).unwrap();
        let moof = make_box(
            b"moof",
            &[
                make_full_box(b"mfhd", 0, 0, &1u32.to_be_bytes()).unwrap(),
                make_box(b"traf", &[tfhd, trun].concat()).unwrap(),
            ]
            .concat(),
        )
        .unwrap();
        let mdat = make_box(b"mdat", &ciphertexts.concat()).unwrap();
        [ftyp, moov, moof, mdat].concat()
    }

    #[test]
    fn cbc2_roundtrip_matches_python_fairplay_local_semantics() {
        let key = [0x11u8; 16];
        let iv = [0x22u8; 16];
        // 51 bytes (3 full blocks + 3-byte clear tail) and 12 bytes (< 1 block, all clear).
        let p0: Vec<u8> = (1u8..=51).collect();
        let p1: Vec<u8> = (201u8..=212).collect();
        let source = build_synthetic_cbc2_fmp4(b"cbc2", b"mp4a", &key, &iv, &[&p0, &p1]);

        let out = decrypt_cbc2_to_m4a(&source, &key, &iv).expect("cbc2 decrypt should succeed");
        let top: Vec<[u8; 4]> = iter_boxes(&out, 0, out.len()).into_iter().map(|b| b.kind).collect();
        assert_eq!(top, vec![*b"ftyp", *b"moov", *b"mdat"]);

        let mdat = find_box(&out, b"mdat", 0, out.len()).unwrap();
        assert_eq!(&out[mdat.payload..mdat.end], [p0, p1].concat().as_slice());

        let header = &out[..mdat.start];
        assert!(header.windows(4).all(|w| w != b"sinf"));
        assert!(header.windows(4).all(|w| w != b"enca"));
        assert!(header.windows(4).any(|w| w == b"mp4a"));
    }

    #[test]
    fn cbc2_rejects_non_cbc2_and_non_mp4a() {
        let key = [0x11u8; 16];
        let iv = [0x22u8; 16];
        let p0 = [0x5Au8; 32];
        let bad_scheme = build_synthetic_cbc2_fmp4(b"cbcs", b"mp4a", &key, &iv, &[&p0]);
        assert!(decrypt_cbc2_to_m4a(&bad_scheme, &key, &iv).is_err());

        let bad_codec = build_synthetic_cbc2_fmp4(b"cbc2", b"alac", &key, &iv, &[&p0]);
        assert!(decrypt_cbc2_to_m4a(&bad_codec, &key, &iv).is_err());
    }
}
