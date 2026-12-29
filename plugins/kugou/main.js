// 酷狗音乐全能力 .codaplugin 扩展：支持 TOP500 榜单、精选歌单、四类全搜索、歌手/专辑/歌单详情、官方登录态 VIP 音频流、歌词、官方扫码/短信登录与云端歌单同步。

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';
const ANDROID_UA = 'Android15-1070-11083-46-0-DiscoveryDRADProtocol-wifi';
const WEB_SIGN_SALT = 'NVPh5oo715z5DIWAeQlhMDsWXXQV4hwt';
const ANDROID_SIGN_SALT = 'OIlwieks28dk2k092lksi2UIkp';
const ANDROID_KEY_SALT = '57ae12eb6890223e355ccfcb74edf70d';
const PRIV_KEY_SALT = '185672dd44712f60bb1736df5a377e82';
const KUGOU_APPID = '1014';
const KUGOU_QR_APPID = '1001';
const KUGOU_SRC_APPID = '2919';
const KUGOU_CLIENT_VER = '20000';
const KUGOU_ANDROID_APPID = '1005';
const KUGOU_ANDROID_VER = '12569';
const KUGOU_TRACKER_VER = '11430';
const KUGOU_PRIV_VER = '20489';
const KUGOU_KRC_KEY = [64, 71, 97, 119, 94, 50, 116, 71, 81, 54, 49, 45, 206, 210, 110, 105];

function decodeLyricEntities(raw) {
  const s = String(raw || '');
  if (s.indexOf('&') < 0) return s;
  return s
    .replace(/&nbsp;/gi, ' ')
    .replace(/&apos;/gi, "'")
    .replace(/&#39;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&');
}

function formatLrcTimestamp(ms) {
  const safe = Math.max(0, Math.round(Number(ms) || 0));
  const mins = Math.floor(safe / 60000);
  const secs = Math.floor((safe % 60000) / 1000);
  const centis = Math.floor((safe % 1000) / 10);
  return '[' + String(mins).padStart(2, '0') + ':' + String(secs).padStart(2, '0') + '.' + String(centis).padStart(2, '0') + ']';
}

function decodeKrcBase64(coda, rawB64) {
  const clean = String(rawB64 || '').trim();
  if (!clean) return '';
  if (!coda.codec || !coda.codec.base64 || !coda.codec.utf8 || !coda.codec.zlib || typeof coda.codec.zlib.inflate !== 'function') {
    return '';
  }
  const raw = coda.codec.base64.decode(clean);
  if (!raw || raw.length <= 4) return '';
  if (raw[0] !== 107 || raw[1] !== 114 || raw[2] !== 99 || raw[3] !== 49) return '';
  const body = new Uint8Array(raw.length - 4);
  for (let i = 0; i < body.length; i++) {
    body[i] = raw[i + 4] ^ KUGOU_KRC_KEY[i % KUGOU_KRC_KEY.length];
  }
  const inflated = coda.codec.zlib.inflate(body, 'zlib');
  if (!inflated || inflated.length === 0) return '';
  return String(coda.codec.utf8.decode(inflated) || '').replace(/^\uFEFF/, '');
}

function parseKrcPayload(coda, krcText) {
  const text = String(krcText || '').replace(/^\uFEFF/, '');
  const lines = text.split(/\r?\n/);
  const timedLines = [];
  const plainLines = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^\[(\d+),(\d+)\](.*)$/.exec(lines[i]);
    if (!m) continue;
    const startMs = Number(m[1]) || 0;
    const plain = decodeLyricEntities(String(m[3] || '').replace(/<\d+,\d+,-?\d+>/g, '')).trim();
    timedLines.push(startMs);
    plainLines.push(formatLrcTimestamp(startMs) + plain);
  }
  if (timedLines.length === 0) return null;

  let translation = null;
  let romanization = null;
  const langMatch = /^\s*\[language:([^\]]+)\]\s*$/im.exec(text);
  if (langMatch && coda.codec && coda.codec.base64 && coda.codec.utf8) {
    try {
      const langRaw = coda.codec.utf8.decode(coda.codec.base64.decode(String(langMatch[1] || '').trim()));
      const parsed = JSON.parse(langRaw);
      const entries = parsed && Array.isArray(parsed.content) ? parsed.content : [];
      const transLines = [];
      const romaLines = [];
      for (let e = 0; e < entries.length; e++) {
        const entry = entries[e];
        if (!entry || !Array.isArray(entry.lyricContent)) continue;
        if (entry.type === 1 && transLines.length === 0) {
          for (let idx = 0; idx < entry.lyricContent.length && idx < timedLines.length; idx++) {
            const row = entry.lyricContent[idx];
            const joined = Array.isArray(row) ? row.map((s) => String(s == null ? '' : s)).join('').trim() : '';
            const cleaned = joined === '//' ? '' : decodeLyricEntities(joined).trim();
            if (cleaned) transLines.push(formatLrcTimestamp(timedLines[idx]) + cleaned);
          }
        } else if (entry.type === 0 && romaLines.length === 0) {
          for (let idx = 0; idx < entry.lyricContent.length && idx < timedLines.length; idx++) {
            const row = entry.lyricContent[idx];
            const parts = Array.isArray(row)
              ? row.map((s) => decodeLyricEntities(String(s == null ? '' : s)).trim()).filter(Boolean)
              : [];
            const joined = parts.join(' ').replace(/\s+/g, ' ').trim();
            if (joined && joined !== '//') romaLines.push(formatLrcTimestamp(timedLines[idx]) + joined);
          }
        }
      }
      if (transLines.length > 0) translation = transLines.join('\n');
      if (romaLines.length > 0) romanization = romaLines.join('\n');
    } catch (_e) {}
  }

  return {
    main: { format: 'krc', text },
    lrc: plainLines.join('\n') || text,
    translation,
    romanization,
    provider: '酷狗音乐',
  };
}

function normalizeUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s.startsWith('//')) return 'https:' + s;
  if (s.startsWith('http://')) return 'https://' + s.slice(7);
  return s;
}

// 酷狗部分音频 CDN（如 fs.youthandroid2.kugou.com）仅开放 HTTP，不可强制改写为 HTTPS。
function normalizeStreamUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s.startsWith('//')) return 'https:' + s;
  return s;
}

function hexToDecimalString(hexStr) {
  const clean = String(hexStr || '').replace(/[^0-9a-fA-F]/g, '').toLowerCase();
  if (!clean) return '0';
  const digits = [0];
  for (let i = 0; i < clean.length; i++) {
    let carry = parseInt(clean.charAt(i), 16);
    for (let j = 0; j < digits.length; j++) {
      const val = digits[j] * 16 + carry;
      digits[j] = val % 10;
      carry = Math.floor(val / 10);
    }
    while (carry > 0) {
      digits.push(carry % 10);
      carry = Math.floor(carry / 10);
    }
  }
  return digits.reverse().join('');
}

function isKugouTrialUrl(url) {
  return /\/yp\/p_\d+_\d+\//i.test(String(url || ''));
}

function formatKugouImg(raw, size) {
  return normalizeUrl(String(raw || '').replace(/\{size\}/g, String(size || 400)));
}

function stripDataUrl(raw) {
  const s = String(raw || '').trim();
  const idx = s.indexOf('base64,');
  return idx >= 0 ? s.slice(idx + 7).trim() : s;
}

function collectSetCookies(res) {
  const arr = Array.isArray(res && res.setCookies) ? res.setCookies : [];
  const rawHdr = res && res.headers && typeof res.headers.get === 'function' ? res.headers.get('set-cookie') : '';
  const all = arr.length > 0 ? arr : (rawHdr ? [rawHdr] : []);
  return all.map((x) => String(x || '').split(';')[0].trim()).filter((x) => x.indexOf('=') > 0).join('; ');
}

function getCookieVal(cookie, key) {
  const target = key.toLowerCase();
  const parts = String(cookie || '').split(';');
  for (let i = 0; i < parts.length; i++) {
    const eq = parts[i].indexOf('=');
    if (eq > 0 && parts[i].slice(0, eq).trim().toLowerCase() === target) {
      return parts[i].slice(eq + 1).trim();
    }
  }
  return '';
}

// 曲库标识可能超过安全整数范围，空值和占位的 0 不应遮住下一项。
function numericId(...values) {
  for (const value of values) {
    const id = String(value || '').trim();
    if (/^\d+$/.test(id) && !/^0+$/.test(id)) return id;
  }
  return '';
}

// 同一行可能同时返回多个录音标识，保留全部有效值以便发现矛盾，避免大整数精度损失。
function recordingIds(row) {
  return [row.album_audio_id, row.albumAudioId, row.albumAudioID, row.audio_id, row.MixSongID,
    row.mixsongid, row.mixSongId, row.mixSongID, row.mix_song_id, row.audioId, row.audioid, row.Audioid, row.AudioID]
    .map((value) => numericId(value)).filter(Boolean);
}

function singerIds(row) {
  const primary = row.singerinfo?.[0] || row.singerInfo?.[0] || row.artists?.[0];
  return [primary?.id, primary?.singerid, primary?.singerId, primary?.singer_id, primary?.artistId,
    row.singerid, row.singerId, row.SingerId, row.SingerID, row.singer_id, row.artistId,
    row.artist_id, row.artistid, row.author_id].map((value) => String(value || '').trim().split(/[,，、/]/)[0])
    .filter((id) => id && !/^0+$/.test(id));
}

function normalizeTimestampMs(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return n > 1e12 ? Math.trunc(n) : Math.trunc(n * 1000);
}

// 酷狗各接口混用秒和毫秒，且同一响应可能同时有原时长和实际文件时长。
function kugouDurations(row) {
  const values = [row.durationMs, row.duration_ms, row.timelen, row.timeLen, row.timelength,
    row.timeLength, row.TimeLength, row.time_length, row.duration, row.Duration, row.file_duration];
  return values.map((v, i) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return Math.round(i < 2 || n >= 10000 ? n : n * 1000);
  }).filter(Boolean);
}

function kugouVersions(row) {
  return [row.version, row.Version, row.versionName, row.version_name]
    .map((value) => typeof value === 'string' ? value.trim() : '').filter(Boolean);
}

function parseKugouRow(item) {
  if (!item) return null;
  const hash = String(item.hash || item.filehash || item.FileHash || '').trim();
  if (!hash) return null;
  const filename = String(item.filename || item.FileName || item.name || item.Name || '');
  const splitIdx = filename.indexOf(' - ');
  const fbArtist = splitIdx > 0 ? filename.slice(0, splitIdx).trim() : '未知歌手';
  const fbTitle = splitIdx > 0 ? filename.slice(splitIdx + 3).trim() : filename.trim();
  const title = String(item.songname || item.SongName || item.songname_original || item.OriSongName || fbTitle).trim();
  if (!title) return null;
  const singerInfo = Array.isArray(item.singerinfo) ? item.singerinfo : [];
  const artist = String(item.singername || item.SingerName || '').trim() || singerInfo.map((x) => x && x.name).filter(Boolean).join(' / ') || fbArtist;
  const artistId = singerIds(item)[0] || '';
  const album = String(item.album_name || item.AlbumName || (item.albuminfo && item.albuminfo.name) || '');
  const albumId = numericId(item.album_id, item.albumid, item.AlbumID, item.albuminfo && item.albuminfo.id);
  const durMs = kugouDurations(item)[0] || 0;
  const rawCover = String(item.cover || item.Image || item.album_sizable_cover || (item.trans_param && item.trans_param.union_cover) || '');
  const albumAudioId = recordingIds(item)[0] || '';
  const fileId = numericId(item.fileid, item.file_id, item.FileID);
  const hqHash = String(item['320hash'] || item.hqhash || item.HQFileHash || '').trim();
  const sqHash = String(item.sqhash || item.flac_hash || item.SQFileHash || '').trim();
  const extraData = {};
  // 两种搜索接口均可能只在独立字段标记现场版，保留给播放校验，不拼接到标题。
  const version = kugouVersions(item)[0];
  if (version) extraData.version = version;
  if (albumAudioId) extraData.albumAudioId = albumAudioId;
  if (fileId) extraData.fileId = fileId;
  if (hqHash && hqHash.toLowerCase() !== hash.toLowerCase()) extraData.hqHash = hqHash;
  if (sqHash && sqHash.toLowerCase() !== hash.toLowerCase()) extraData.sqHash = sqHash;
  const likedAt = normalizeTimestampMs(item.addtime != null ? item.addtime : item.add_time);
  const track = {
    id: hash,
    sourceId: 'kugou',
    sourceName: '酷狗音乐',
    title,
    artistId,
    artists: [artist],
    album: { id: albumId, name: album },
    albumId,
    albumName: album,
    fee: item.fee == null ? undefined : Number(item.fee) || 0,
    durationMs: durMs,
    coverUrl: formatKugouImg(rawCover, 400),
    data: Object.keys(extraData).length > 0 ? extraData : undefined,
  };
  if (likedAt !== undefined) track.likedAt = likedAt;
  return track;
}

function summarizeGroups(playlists) {
  const map = {};
  for (let i = 0; i < playlists.length; i++) {
    const pl = playlists[i];
    const gid = pl.groupId || 'kugou:created';
    if (!map[gid]) {
      map[gid] = { id: gid, name: pl.groupName || '个人歌单', sourceId: 'kugou', sourceName: '酷狗音乐', order: Number(pl.groupOrder || 10), count: 0 };
    }
    map[gid].count += 1;
  }
  return Object.values(map).sort((a, b) => a.order - b.order);
}

function activate(coda) {
  let savedCookie = '';
  let incompleteSession = false;
  let likedCollectionMeta = null;
  const collectionListIdMap = new Map();
  let vipCache = null;
  const qrSessions = Object.create(null);
  let smsSession = null;
  function clearLibraryCache() {
    likedCollectionMeta = null;
    collectionListIdMap.clear();
  }

  function domesticMobile(params) {
    const region = String((params && params.countryCode) || '86').trim().replace(/^\+/, '');
    const phone = String((params && params.phone) || '').replace(/[\s()-]/g, '')
      .replace(/^(?:\+86|0086|86)(?=1\d{10}$)/, '');
    if (region !== '86' || !/^1[3-9]\d{9}$/.test(phone)) throw new Error('请输入正确的 11 位手机号');
    return phone;
  }

  function checkSmsResponse(res, data, action) {
    const code = Number(data && (data.error_code || data.errcode || data.err_code) || 0);
    if (res.ok !== false && data && Number(data.status) === 1 && !code) return;
    if ([20017, 20028, 20035].includes(code)) {
      throw new Error('酷狗要求在手机端完成安全验证（' + code + '），请切换到「扫码登录」');
    }
    if (code === 20010) throw new Error('酷狗未接受本次' + action + '请求（20010），请核对手机号或切换到「扫码登录」');
    const reason = code || Number(res.status) >= 400 && Number(res.status);
    throw new Error('酷狗' + action + '失败' + (reason ? '（错误码 ' + reason + '）' : '') + '，请稍后重试');
  }

  function buildSignedQuery(params, isAndroid, bodyStr) {
    const keys = Object.keys(params).sort();
    const salt = isAndroid ? ANDROID_SIGN_SALT : WEB_SIGN_SALT;
    let raw = salt;
    for (let i = 0; i < keys.length; i++) raw += keys[i] + '=' + params[keys[i]];
    if (bodyStr) raw += bodyStr;
    raw += salt;
    const sig = String(coda.crypto.md5(raw, 'hex'));
    const finalSig = isAndroid ? sig.toLowerCase() : sig.toUpperCase();
    return keys.map((k) => k + '=' + encodeURIComponent(params[k])).concat(['signature=' + finalSig]).join('&');
  }

  function makeTrackerKey(hash, mid, uid, appid, usePrivSalt) {
    const salt = usePrivSalt ? PRIV_KEY_SALT : ANDROID_KEY_SALT;
    return String(coda.crypto.md5(String(hash || '').toLowerCase() + salt + String(appid || KUGOU_ANDROID_APPID) + String(mid || '') + String(uid || '0'), 'hex')).toLowerCase();
  }

  function makeDeviceMid(seed) {
    const hex = String(coda.crypto.md5('coda_kg_' + (seed || 'guest'), 'hex')).toLowerCase();
    return hexToDecimalString(hex);
  }

  // 只在用户主动发起登录时注册设备，凭据与设备信息随同一次授权保存。
  async function registerDeviceDfid(mid, uid, uuidSeed) {
    const cleanMid = String(mid || makeDeviceMid(uid || 'guest')).trim();
    const cleanUid = String(uid || '0').trim() || '0';
    const uuidHex = String(uuidSeed || coda.crypto.md5('coda_kg_uuid_' + cleanMid, 'hex')).toLowerCase();
    const params = {
      appid: KUGOU_APPID,
      platid: '4',
      clientver: '0',
      clienttime: String(Math.floor(Date.now() / 1000)),
      userid: cleanUid,
      mid: cleanMid,
      dfid: '-',
    };
    const sortedVals = Object.keys(params).map((k) => params[k]).sort().join('');
    const sig = String(coda.crypto.md5(KUGOU_APPID + sortedVals + KUGOU_APPID, 'hex')).toLowerCase();
    const qs = Object.keys(params).map((k) => k + '=' + encodeURIComponent(params[k])).concat(['signature=' + sig]).join('&');
    const bodyJson = JSON.stringify({ mid: cleanMid, uuid: uuidHex, appid: KUGOU_APPID, userid: cleanUid });
    const bodyB64 = coda.codec.base64.encode(coda.codec.utf8.encode(bodyJson));
    const res = await coda.net.fetch('https://userservice.kugou.com/risk/v1/r_register_dev?' + qs, {
      method: 'POST',
      cookies: false,
      headers: { 'User-Agent': UA },
      body: bodyB64,
      timeout: 7000,
    });
    const data = await res.json();
    const dfid = String((data && data.data && data.data.dfid) || '').trim();
    if (!dfid || dfid === '-') return '';
    return dfid;
  }

  function getAuthPair(ck) {
    const raw = ck !== undefined ? String(ck || '') : savedCookie;
    const userid = getCookieVal(raw, 'userid');
    const kugooId = getCookieVal(raw, 'KugooID');
    const uid = numericId(userid, kugooId);
    const token = getCookieVal(raw, 'token') || getCookieVal(raw, 't');
    const mid = getCookieVal(raw, 'KUGOU_API_MID') || getCookieVal(raw, 'kg_mid') || getCookieVal(raw, 'mid') || makeDeviceMid(uid);
    const cookieDfid = getCookieVal(raw, 'dfid') || getCookieVal(raw, 'kg_dfid');
    const dfid = cookieDfid || '-';
    const vipToken = getCookieVal(raw, 'vip_token');
    const appScope = getCookieVal(raw, 'coda_kg_appid');
    return { uid, token, mid, dfid, vipToken, appScope };
  }

  function responseError(payload) {
    return Number(payload && (payload.error_code || payload.errcode || payload.err_code)) || 0;
  }

  // 保留明确的授权拒绝与限流信号，网关故障不能当成一次有效的会员或版权查询。
  async function readPlaybackReply(res) {
    if (Number(res.status) === 401) return null;
    if (Number(res.status) === 429) {
      throw Object.assign(new Error('酷狗播放接口触发限流'), { rateLimited: true });
    }
    const payload = await res.json();
    const code = responseError(payload);
    if (code === 20017 || code === 20018) return null;
    if (code === 429 || code === 20035) {
      throw Object.assign(new Error('酷狗播放接口触发限流'), { rateLimited: true });
    }
    if (res.ok === false || Number(res.status) >= 400 || !payload || typeof payload !== 'object'
      || Array.isArray(payload) || !Object.keys(payload).length) {
      throw new Error('酷狗播放服务响应异常');
    }
    return payload;
  }

  function unsuccessful(payload) {
    return responseError(payload) !== 0 || Number(payload.status) === 0;
  }

  // /v6/priv_url 单曲条目及 relate_goods 在正常响应中也会携带 status: 0，不能与顶层接口失败混淆。
  function rowUnsuccessful(entry) {
    return responseError(entry) !== 0
      || Number(entry._errno || 0) !== 0
      || (entry.status != null && Number(entry.status) < 0);
  }

  function requireSession(cookie) {
    const auth = getAuthPair(cookie);
    if (!auth.uid || !auth.token) {
      throw new Error('酷狗未返回完整的账号授权，请重新登录');
    }
    return cookie;
  }

  function buildAndroidHeaders(auth, clienttime, extra) {
    return Object.assign({
      'User-Agent': ANDROID_UA,
      dfid: auth.dfid,
      mid: auth.mid,
      clienttime: String(clienttime),
      'kg-rc': '1',
      'kg-thash': '5d816a0',
      'kg-rec': '1',
      'kg-rf': 'B9EDA08A64250DEFFBCADDEE00F8F25F',
    }, extra || {});
  }

  // 仅使用本次官方响应判断权益，明确的停用标记优先于等级和历史 Cookie。
  function vipStatus(row) {
    const flag = row.is_vip ?? row.isVip;
    if (flag != null) return [true, false, 1, 0, '1', '0'].includes(flag) ? Number(flag) === 1 : null;
    const tier = row.vip_type ?? row.vipType;
    return /^\d+$/.test(tier) ? Number(tier) > 0 : null;
  }

  function cachedVip(auth) {
    if (vipCache && vipCache.key === auth.uid + ':' + auth.token && Date.now() < vipCache.expires) {
      return vipCache.info;
    }
    return null;
  }

  // 查询已登录用户的官方会员状态与 vip_token（供 /v6/priv_url 与会员徽章使用，按会话缓存 10 分钟）。
  async function fetchVipInfo(ck, resolvedAuth, timeoutMs) {
    const auth = resolvedAuth || getAuthPair(ck);
    if (!auth.uid || !auth.token) return { isVip: false, vipType: 0, vipToken: '' };
    const cacheKey = auth.uid + ':' + auth.token;
    const cached = cachedVip(auth);
    if (cached) return cached;
    const unknown = { isVip: null, vipType: 0, vipToken: '' };
    try {
      const clienttime = String(Math.floor(Date.now() / 1000));
      const q = buildSignedQuery({
        appid: KUGOU_ANDROID_APPID,
        busi_type: 'concept',
        clienttime,
        clientver: KUGOU_PRIV_VER,
        dfid: auth.dfid,
        mid: auth.mid,
        token: auth.token,
        userid: auth.uid,
        uuid: '-',
      }, true);
      const res = await coda.net.fetch('https://kugouvip.kugou.com/v1/get_union_vip?' + q, {
        cookies: false,
        headers: buildAndroidHeaders(auth, clienttime),
        timeout: timeoutMs || 2500,
      });
      const payload = await readPlaybackReply(res);
      if (!payload) {
        return { isVip: false, vipType: 0, vipToken: '', authRejected: true };
      }
      if (unsuccessful(payload)) return unknown;
      const d = payload.data || {};
      const account = numericId(d.userid, d.userId);
      if (account && account !== auth.uid) return unknown;
      const rows = d.busi_vip ?? d.busiVip;
      const list = Array.isArray(rows) ? rows.filter(Boolean) : [];
      const active = list.find((row) => Number(row.is_vip ?? row.isVip) === 1)
        || list.find((row) => vipStatus(row) === true);
      const business = active || list.find((row) => vipStatus(row) === false);
      const isVip = (d.is_vip ?? d.isVip) != null ? vipStatus(d)
        : business ? vipStatus(business) : vipStatus(d);
      if (isVip == null) return unknown;
      const level = active || {};
      const vipType = isVip ? Number(d.vip_type || d.vipType || level.vip_type || level.vipType) || 0 : 0;
      const vipToken = isVip ? String(d.vip_token || d.vipToken || level.vip_token || level.vipToken
        || level.token || auth.vipToken).trim() : '';
      const info = { isVip, vipType, vipToken };
      if (ck === savedCookie) vipCache = { key: cacheKey, info, expires: Date.now() + 600000 };
      return info;
    } catch (_e) {
      return unknown;
    }
  }

  const KUGOU_QUALITY_LABELS = {
    lossless: '无损音质',
    exhigh: '极高音质',
    higher: '较高音质',
    standard: '标准音质',
  };

  // V5、V6 及其 info 混用 bps 和 kbps。零只表示未报告，不能遮住其他字段的反证。
  function audioProfile(...rows) {
    let rate = 0;
    let reported = false;
    let ext = '';
    for (const row of rows) {
      for (const raw of [row.bitRate, row.bitrate, row.br, row.bit_rate, row.BitRate]) {
        if (raw == null || String(raw).trim() === '') continue;
        const n = Number(raw);
        if (!Number.isFinite(n) || n < 0) return null;
        reported = true;
        if (n === 0) continue;
        const bps = n < 5000 ? n * 1000 : n;
        if (rate && rate !== bps) return null;
        rate = bps;
      }
      for (const raw of [row.extName, row.extname]) {
        const value = String(raw || '').trim().toLowerCase();
        if (!value) continue;
        if (ext && ext !== value) return null;
        ext = value;
      }
    }
    const bitrate = rate || (ext === 'flac' ? 0 : 128000);
    const lossless = rate >= 700000 || (ext === 'flac' && (!rate || rate > 320000));
    const quality = lossless ? 'lossless' : rate >= 300000 ? 'exhigh' : rate >= 192000 ? 'higher' : 'standard';
    const qualityLabel = KUGOU_QUALITY_LABELS[quality] || undefined;
    return { bitrate, quality, qualityLabel, ext, reported };
  }

  function pickFirstHttpUrl(listOrStr) {
    if (typeof listOrStr === 'string') listOrStr = [listOrStr];
    if (Array.isArray(listOrStr)) {
      for (let i = 0; i < listOrStr.length; i++) {
        const s = String(listOrStr[i] || '').trim();
        if (/^(?:https?:)?\/\/[^\s/]+/i.test(s)) return normalizeStreamUrl(s);
      }
    }
    return '';
  }

  function buildAudioCandidatePlan(song, requestedQuality) {
    const baseHash = song && song.id ? String(song.id).trim() : '';
    if (!baseHash) return [];
    const extra = (song && song.data) || {};
    const sqHash = String(extra.sqHash || '').trim();
    const hqHash = String(extra.hqHash || '').trim();
    const req = String(requestedQuality || '').toLowerCase();
    const wantLossless = req === 'jymaster' || req === 'hires' || req === 'lossless';
    const wantHigh = wantLossless || req === 'exhigh' || req === 'higher' || !req;
    const raw = [];
    if (wantLossless) {
      raw.push({ hash: sqHash || baseHash, quality: 'flac' });
    }
    if (wantHigh) {
      raw.push({ hash: hqHash || baseHash, quality: '320' });
    }
    raw.push({ hash: baseHash, quality: '128' });
    const seen = {};
    const out = [];
    for (let i = 0; i < raw.length; i++) {
      const h = raw[i].hash.toLowerCase();
      const k = h + ':' + raw[i].quality;
      if (!h || seen[k]) continue;
      seen[k] = true;
      out.push({ hash: h, quality: raw[i].quality });
    }
    return out;
  }

  function markedTrial(data) {
    return Number(data.is_free_part) === 1
      || Number(data.free_part) === 1
      || String(data.tracker_type || '').toLowerCase() === 'part';
  }

  function rowTrial(row, song) {
    return markedTrial(row)
      || (song.durationMs > 90000 && kugouDurations(row).some((ms) => ms <= 65000))
      || [row.tracker_url, row.url, row.backup_url, row.backupUrl].some((urls) => isKugouTrialUrl(pickFirstHttpUrl(urls)));
  }

  function songText(value) {
    return String(value || '').toLowerCase().replace(/<[^>]*>/g, '')
      .replace(/[(（]\s*(?:with|feat\.?|ft\.?)\s+[^)）]*[)）]/gi, '')
      .replace(/[\s'".,，。·、:：!！?？_()（）【】\[\]《》-]/g, '');
  }

  function artistNames(value) {
    return (Array.isArray(value) ? value : [value]).map((v) => typeof v === 'string' ? v : v?.name || v?.singername || '')
      .join('/').split(/(?:[、,，/&;；]| feat\.? | with )/i).map(songText)
      .filter((name) => name && name !== '未知歌手' && name !== 'unknown');
  }

  function fileNames(row) {
    const titles = [], artists = [];
    for (const raw of [row.name, row.filename, row.fileName, row.FileName, row.audio_name]) {
      if (typeof raw !== 'string') continue;
      const file = raw.trim().replace(/\.(mp3|flac|m4a|aac|wav)$/i, '');
      if (!file) continue;
      const split = file.indexOf(' - ');
      if (split > 0) {
        artists.push(file.slice(0, split));
        titles.push(file.slice(split + 3));
      } else {
        // 文件名也可能只是内容摘要、UUID 或编码标识。可读的外文裸名仍是曲名证据。
        if (/^(?:[a-f0-9]{16,}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(file)) continue;
        if (/^[a-zA-Z0-9+/_-]{16,}={0,2}$/.test(file) && /[0-9+=/_]/.test(file)) continue;
        titles.push(file);
      }
    }
    return { titles, artists };
  }

  function recordingNames(row, file = fileNames(row)) {
    return [row.songname, row.songName, row.SongName, row.song_name, row.title, ...file.titles].filter(Boolean);
  }

  function fileHashes(row) {
    return [row.hash, row.filehash, row.fileHash, row.FileHash, row.file_hash].filter(Boolean);
  }

  const PROTECTED_VERSION_NOTE_RE = /(?:(?:^|[^a-z])(?:\d+)?live(?:(?:\d+)|house(?![a-z])|(?![a-z]))|现场|(?:^|[^a-z])(?:\d+)?remix(?:ed|\d+|(?![a-z]))|混音|(?:^|[^a-z])(?:\d+)?dj(?:\d+|(?![a-z]))|(?:^|[^a-z0-9])8d(?![a-z])|\bsped\s*up\b|\bslowed\b|\bnightcore\b|\breverb\b|伴奏|伴唱|纯音乐|纯乐|钢琴|吉他|弦乐|翻奏|翻弹|翻唱|片段|节选|消音|加速|降速|变速|降调|升调|铃声|彩铃|串烧|原版|录音室|清唱|合唱|独唱|对唱|女声|男声|粤语|国语|日语|韩语|韩文|英文|中文|演唱会|音乐会|巡演|版|\bacoustic\b|\bunplugged\b|\binstrumental\b|\bkaraoke\b|\bpiano\b|\bguitar\b|\bcover\b|\binst\.?\b|\boriginal\b(?!\s+(?:motion\s+picture\s+)?soundtrack\b)|\bstudio\b|\bdemo\b|\bedit\b|\bmix\b|\bver\.?\b|\bversion\b|\bmedley\b|\bmashup\b|\bringtone\b|\btv\s*size\b|\bshort\b|\bextended\b|\bremaster(?:ed)?\b|\bacapella\b|\ba\s*cappella\b)/i;

  const HARMLESS_MEDIA_TYPE_SRC = '(?:电视剧|电影|网剧|网络剧|电视连续剧|连续剧|动画电影|动画剧集|动画片|动画|动漫|番剧|游戏|手游|端游|网游|综艺|广播剧|微电影|舞台剧|音乐剧|话剧|纪录片|短剧|影视剧?|剧集|大电影|贺岁片)';
  const HARMLESS_MEDIA_ROLE_SRC = '(?:(?:情感|爱情|青春|热血|治愈|燃情|虐心|唯美|励志|毕业|贺岁|新年|官方)?(?:主题曲|插曲|片尾曲|片头曲|推广曲|宣传曲|概念曲|人物曲|角色曲|印象曲|主打曲|主打歌|定情曲|片中曲|影视原声(?:带|大碟)?|电视原声(?:带|大碟)?|电影原声(?:带|大碟)?|动画原声(?:带|大碟)?|游戏原声(?:带|大碟)?|网剧原声(?:带|大碟)?|原声带|原声大碟|原声音乐|ost))';
  const HARMLESS_WORK_QUOTED_SRC = '(?:《[^《》]{1,40}》|["“][^"“”]{1,50}["”])';
  const HARMLESS_WORK_PLAIN_SRC = '[^\\s/|+,，;；:：()（）【】\\[\\]《》"“”\\-—]{1,24}';
  const HARMLESS_EN_TITLE_SRC = '[a-z0-9]+(?:(?:[\'&.:-]|\\s+)[a-z0-9]+){0,8}';
  const HARMLESS_MEDIA_NOTE_RE = new RegExp(
    '^(?:'
      + '(?:' + HARMLESS_MEDIA_TYPE_SRC + '\\s*)?' + HARMLESS_WORK_QUOTED_SRC + '\\s*(?:' + HARMLESS_MEDIA_TYPE_SRC + '\\s*)?' + HARMLESS_MEDIA_ROLE_SRC + '(?:[、/·]' + HARMLESS_MEDIA_ROLE_SRC + ')?'
      + '|(?:' + HARMLESS_WORK_PLAIN_SRC + ')?' + HARMLESS_MEDIA_TYPE_SRC + '(?:' + HARMLESS_WORK_PLAIN_SRC + ')?' + HARMLESS_MEDIA_ROLE_SRC + '(?:[、/·]' + HARMLESS_MEDIA_ROLE_SRC + ')?'
      + '|' + HARMLESS_MEDIA_ROLE_SRC + '(?:[、/·]' + HARMLESS_MEDIA_ROLE_SRC + ')?'
      + '|(?:original\\s+(?:motion\\s+picture\\s+)?soundtrack|motion\\s+picture\\s+soundtrack|soundtrack|theme\\s+song)'
      + '|(?:theme\\s+(?:song\\s+)?from|from)(?:\\s+the)?(?:\\s+(?:original\\s+(?:motion\\s+picture\\s+)?soundtrack|motion\\s+picture|netflix\\s+film|tv\\s+series|film|movie|series|drama|anime|game|musical))?\\s+' + HARMLESS_WORK_QUOTED_SRC
      + '|theme\\s+(?:song\\s+)?from(?:\\s+the)?\\s+' + HARMLESS_EN_TITLE_SRC
      + '|(?:' + HARMLESS_WORK_QUOTED_SRC + '|' + HARMLESS_EN_TITLE_SRC + ')\\s+(?:original\\s+(?:motion\\s+picture\\s+)?soundtrack|motion\\s+picture\\s+soundtrack|soundtrack|ost|theme\\s+song)'
    + ')$',
    'i'
  );

  // 仅当整段括号纯粹为常见影视/游戏/综艺等无害配乐说明且不含任何异版标记时才允许剥离。
  function stripHarmlessNotes(raw) {
    const text = String(raw || '').trim();
    if (!text) return '';
    const stripped = text.replace(/\s*(?:\(([^()]+)\)|（([^（）]+)）|【([^【】]+)】|\[([^\[\]]+)\])/g, (full, a, b, c, d) => {
      const inner = String(a ?? b ?? c ?? d ?? '').trim();
      if (!inner || PROTECTED_VERSION_NOTE_RE.test(inner)) return full;
      if (HARMLESS_MEDIA_NOTE_RE.test(inner)) return '';
      return full;
    }).trim();
    return stripped || text;
  }

  function extractVariantTokens(text) {
    const tokens = [];
    const re = /伴奏|伴唱|纯音乐|纯乐|钢琴|翻奏|翻弹|翻唱|片段|节选|消音|吉他版|弦乐版|加速版|降速版|变速版|韩语版|日语版|粤语版|英文版|铃声|彩铃|串烧|dj版|\bsped\s*up\b|\bslowed\b|\bnightcore\b|\binstrumental\b|\bkaraoke\b|\bpiano\b|\bcover\b|\binst\b|(?:^|[^a-z])((?:\d+)?dj(?:\d+|(?![a-z])))|(?:^|[^a-z0-9])(8d(?![a-z]))/gi;
    let m;
    while ((m = re.exec(text)) !== null) {
      tokens.push((m[1] || m[2] || m[0]).toLowerCase());
    }
    return tokens;
  }

  function isDirtyFileName(raw) {
    const text = String(raw || '').trim();
    return /^(?:true|false|null|undefined|none|nan|n\/a|unknown|untitled|\d{1,12})$/i.test(text);
  }

  // 同一录音的版本可能位于标题末尾或独立字段。只识别明确的版本标记，受控剥离无害影视插曲说明，保留其它括号内容。
  function recordingTitles(names, versions) {
    function kind(value) {
      const label = String(value).trim();
      if (/^(?:live(?:\s+version|版)?|现场版?)$/i.test(label)) return 'live';
      if (/^(?:remix(?:\s+version|版)?|混音版?)$/i.test(label)) return 'remix';
      if (/^(?:original|studio)(?:\s+version)?$|^(?:原版|录音室版?)$/i.test(label)) return 'original';
      return '';
    }
    const kinds = new Set(versions.map(kind).filter(Boolean));
    const titles = names.filter(Boolean).map((name) => {
      const raw = String(name).trim();
      const cleaned = stripHarmlessNotes(raw);
      const suffix = cleaned.match(/[(（]([^()（）]+)[)）]$/);
      const version = suffix && kind(suffix[1]);
      if (version) kinds.add(version);
      return {
        raw,
        dirty: isDirtyFileName(raw),
        full: songText(cleaned),
        base: songText(version ? cleaned.slice(0, suffix.index) : cleaned),
      };
    });
    return { titles, version: [...kinds][0], conflict: kinds.size > 1 };
  }

  function isValidKugouHash(hash) {
    return typeof hash === 'string' && /^[a-f0-9]{32}$/i.test(hash) && !/^0+$/.test(hash);
  }

  // 队列或收藏快照可能只有标准 hash。仅在平台已证明同一录音时补认缺失的档位，
  // 不覆盖曲库已给出的专用 hash，也不把其他音效档当作普通无损。
  function missingVariantHash(song, hash, tier, profile) {
    if (!isValidKugouHash(song.id) || !isValidKugouHash(hash)) return '';
    if (!profile?.reported) return '';
    if (tier === '320' && !song.data?.hqHash && profile.ext === 'mp3' && profile.bitrate === 320000) return hash;
    if (tier === 'flac' && !song.data?.sqHash && profile.ext === 'flac' && profile.quality === 'lossless') return hash;
    return '';
  }

  function corroboratableVariantHash(song, hash, tier, profile) {
    const missing = missingVariantHash(song, hash, tier, profile);
    if (missing) return missing;
    if (!isValidKugouHash(song.id) || !isValidKugouHash(hash) || !profile?.reported) return '';
    const lower = hash.toLowerCase();
    if (tier === '128' && profile.ext === 'mp3' && profile.bitrate === 128000 && profile.quality === 'standard') return hash;
    if (tier === '320' && String(song.data?.hqHash || '').toLowerCase() === lower && profile.ext === 'mp3' && profile.bitrate === 320000) return hash;
    if (tier === 'flac' && String(song.data?.sqHash || '').toLowerCase() === lower && profile.ext === 'flac' && profile.quality === 'lossless') return hash;
    return '';
  }

  // 必须先核对曲目再比较音质。关联商品不一定是同一录音，不能仅因其码率高就选中。
  function checkRecording(song, rows, related, variantHash, tier, profile) {
    const hashes = [song.id, song.data?.hqHash, song.data?.sqHash].filter(Boolean)
      .map((h) => String(h).trim().toLowerCase());
    const mixId = recordingIds(song.data || {})[0] || recordingIds(song)[0];
    const artistId = singerIds(song)[0] || singerIds(song.data || {})[0];
    let seenMixId = mixId;
    const target = Number(song.durationMs) || 0;
    const selectedVersions = [...kugouVersions(song), ...kugouVersions(song.data || {})];
    const selected = recordingTitles([song.title], selectedVersions);
    if (selected.conflict) return null;
    const title = selected.titles[0];
    const candidateNames = [], candidateVersions = [];
    const artists = artistNames(song.artists || song.artist || song.artistName);
    const expected = [song.title, ...selectedVersions, ...artists].join(' ').toLowerCase();
    const live = /(?:^|[^a-z])(?:\d+)?live(?:(?:\d+)|house(?![a-z])|(?![a-z]))|现场/i;
    const remix = /(?:^|[^a-z])(?:\d+)?remix(?:ed|\d+|(?![a-z]))|混音/i;
    let identified = false;
    let stdHashMatched = false;
    let fileHashMatched = false;
    let knownHashMatched = false;
    let recordingIdMatched = false;
    let artistIdMatched = false;
    let durationMatched = false;
    let durationMs = 0;
    let short = false;
    for (const row of rows) {
      const standard = String(row.std_hash || '').trim().toLowerCase();
      if (standard && !/^0+$/.test(standard)) {
        if (standard !== hashes[0]) return null;
        stdHashMatched = true;
        // 直返的标准整曲可能只给 std_hash。关联商品仍需独立的档位 hash 或录音 ID。
        if (!related) identified = true;
      }
      for (const raw of fileHashes(row)) {
        const hash = String(raw).trim().toLowerCase();
        if (variantHash ? hash !== variantHash.toLowerCase() : !hashes.includes(hash)) return null;
        fileHashMatched = true;
        if (hashes.includes(hash)) knownHashMatched = true;
        identified = true;
      }
      for (const id of recordingIds(row)) {
        if (seenMixId && id !== seenMixId) return null;
        seenMixId = id;
        if (mixId) {
          identified = true;
          recordingIdMatched = true;
        }
      }
      const rowSingers = singerIds(row);
      if (artistId && rowSingers.some((id) => id !== artistId)) return null;
      if (artistId && rowSingers.includes(artistId)) artistIdMatched = true;
      for (const ms of kugouDurations(row)) {
        if (ms <= 65000 && target > 90000) short = true;
        else if (target > 0 && Math.abs(ms - target) > Math.max(8000, Math.min(15000, target * 0.05))) return null;
        else if (target > 0) durationMatched = true;
        if (!durationMs || ms < durationMs) durationMs = ms;
      }
      const file = fileNames(row);
      const names = recordingNames(row, file);
      const singers = [row.singername, row.singerName, row.SingerName, row.singer_name, row.author_name,
        row.artist, row.artistName, row.artist_name, row.artists, row.singer, row.singerinfo, ...file.artists];
      const versions = kugouVersions(row);
      candidateNames.push(...names);
      candidateVersions.push(...versions);
      const metadata = [...names, ...singers, ...versions, row.remark].filter(Boolean).join(' ');
      if (live.test(metadata) && !live.test(expected)) return null;
      if (remix.test(metadata) && !remix.test(expected)) return null;
      if ((live.test(expected) || remix.test(expected)) && versions.some((v) =>
        !live.test(v) && !remix.test(v) && /原版|录音室|\b(?:original|studio)\b/i.test(v))) return null;
      if (extractVariantTokens(metadata).some((v) => !expected.includes(v))) return null;
      for (const singer of singers) {
        if (!singer || !artists.length) continue;
        const actual = artistNames(singer);
        if (actual.length && !actual.includes(artists[0])) return null;
      }
    }
    // V6 名称和版本可以分别出现在条目与 info。双方都确认同一版本才允许比较基础标题。
    const candidate = recordingTitles(candidateNames, candidateVersions);
    if (candidate.conflict || (candidate.version && candidate.version !== (selected.version || 'original'))) return null;
    const corroboratedIdentity = durationMatched || recordingIdMatched || artistIdMatched;
    // 128/320 档位上游文件名常省略目标标题中已有的 Live/Remix 标记：仅对实际非无损的 128/320 音频，
    // 且在标准哈希+档位哈希+时长/同录音身份联合确认且无冲突版本时放行。
    const isLossyTier = (tier === '128' || tier === '320')
      && (!profile || (profile.quality !== 'lossless' && profile.ext !== 'flac'));
    const allowOmittedVersion = isLossyTier
      && Boolean(selected.version) && !candidate.version
      && stdHashMatched && fileHashMatched && corroboratedIdentity;
    // 明显脏文件名（如 True）必须有标准哈希+已知目标档哈希+时长/歌手/录音 ID 强证据才允许放行。
    const allowDirtyTitle = stdHashMatched && knownHashMatched && corroboratedIdentity;
    for (const name of candidate.titles) {
      if (!title || name.full === title.full) continue;
      if (selected.version && candidate.version === selected.version && name.base === title.base) continue;
      if (allowOmittedVersion && name.base === title.base) continue;
      if (name.dirty && allowDirtyTitle) continue;
      return null;
    }
    return related && !identified ? null : { durationMs, short, recordingId: identified ? seenMixId : '' };
  }

  // 检测 V5 仅因上游脏文件名缺目标档哈希、或因同录音别名 std_hash 重定向（曲名/时长一致）而暂缓放行的候选，
  // 留待 V6 同录音 recordingId + 哈希强核验后再决定是否采信。
  function buildPendingV5Candidate(song, data, url, requestedHash, variant, tier, profile) {
    if (!profile || markedTrial(data) || isKugouTrialUrl(url)) return null;
    const base = String(song.id || '').trim().toLowerCase();
    const file = fileNames(data);
    const names = recordingNames(data, file);
    if (variant && (tier === '320' || tier === 'flac') && names.length && names.every((n) => isDirtyFileName(n))) {
      const tempSong = {
        ...song,
        data: {
          ...song.data,
          ...(tier === '320' ? { hqHash: variant } : { sqHash: variant }),
        },
      };
      const dirtyMatch = checkRecording(tempSong, [data], false, '', tier, profile);
      if (dirtyMatch && !dirtyMatch.short) {
        return { data, hash: variant.toLowerCase(), stdHash: base, tier, kind: 'dirty' };
      }
      return null;
    }
    if (requestedHash !== base || (tier !== '128' && tier !== '320' && tier !== 'flac')) return null;
    const stdHash = String(data.std_hash || '').trim().toLowerCase();
    const candHash = String(data.hash || '').trim().toLowerCase();
    if (!isValidKugouHash(stdHash) || !isValidKugouHash(candHash) || stdHash === base) return null;
    if (tier === '128' && candHash !== stdHash) return null;
    if (!corroboratableVariantHash(song, candHash, tier, profile)) return null;
    if (!names.length || names.some((n) => isDirtyFileName(n))) return null;
    if (Number(song.durationMs) > 0 && !kugouDurations(data).length) return null;
    const tempSong = {
      ...song,
      id: stdHash,
      data: {
        ...song.data,
        ...(tier === '320' ? { hqHash: candHash } : tier === 'flac' ? { sqHash: candHash } : {}),
      },
    };
    const aliasMatch = checkRecording(tempSong, [data], false, '', tier, profile);
    if (!aliasMatch || aliasMatch.short) return null;
    return { data, hash: candHash, stdHash, tier, kind: 'alias_std_hash' };
  }

  function rememberRecording(song, match) {
    if (match.recordingId) song.data.albumAudioId = match.recordingId;
  }

  function parseV5AudioResponse(data, song, requestedHash, tier, diagnostics) {
    if (unsuccessful(data)) return null;
    const url = pickFirstHttpUrl(data.url) || pickFirstHttpUrl(data.backupUrl) || pickFirstHttpUrl(data.backup_url);
    if (!url) return null;
    const profile = audioProfile(data);
    if (!profile) {
      if (diagnostics) diagnostics.rejected = true;
      return null;
    }
    // V5 请求基础 hash 时返回所授档位的 hash，std_hash 才是原曲标准文件。
    const base = String(song.id).toLowerCase();
    const variant = requestedHash === base && String(data.std_hash || '').toLowerCase() === base
      ? missingVariantHash(song, data.hash, tier, profile) : '';
    const match = checkRecording(song, [data], false, variant, tier, profile);
    if (!match) {
      if (diagnostics) {
        diagnostics.rejected = true;
        if (!diagnostics.pendingDirty) {
          diagnostics.pendingDirty = buildPendingV5Candidate(song, data, url, requestedHash, variant, tier, profile);
        }
      }
      return null;
    }
    const { durationMs, short } = match;
    const isTrial = markedTrial(data) || isKugouTrialUrl(url) || short;
    if (!isTrial) rememberRecording(song, match);
    return {
      url,
      quality: profile.quality,
      ...(profile.qualityLabel ? { qualityLabel: profile.qualityLabel } : {}),
      bitrate: profile.bitrate,
      durationMs: durationMs || undefined,
      isTrial,
      resolvedBy: '酷狗音乐',
    };
  }

  function parsePrivV6AudioResponse(payload, song, quality, diagnostics) {
    if (unsuccessful(payload) || rowUnsuccessful(payload) || !Array.isArray(payload.data)) return null;
    let trialCandidate = null;
    const nodes = [];
    // 地址与权限可能分布在同一条记录及其 info，不能先把裸地址当成完整曲目。
    function addNode(entry, parentTrial, includeRelated, parentAudioId, parentRows) {
      if (!entry || typeof entry !== 'object' || rowUnsuccessful(entry)) return;
      const details = entry.info && typeof entry.info === 'object' ? entry.info : {};
      if (rowUnsuccessful(details)) return;
      const trial = parentTrial || rowTrial(entry, song) || rowTrial(details, song);
      const profile = audioProfile(entry, details);
      const hasUrl = Boolean(pickFirstHttpUrl(details.tracker_url) || pickFirstHttpUrl(entry.url)
        || pickFirstHttpUrl(details.url) || pickFirstHttpUrl(entry.backup_url) || pickFirstHttpUrl(details.backup_url));
      // V6 关联文件通常不带 std_hash。仅可信父项与子项的非零录音 ID 一致时补认。
      const audioId = numericId(entry.album_audio_id);
      const rawQuality = String(entry.quality || '').trim().toLowerCase();
      const rowTier = rawQuality === '128' || rawQuality === '320' || rawQuality === 'flac' ? rawQuality : '';
      const trackerStatus = details.tracker_status ?? entry.tracker_status;
      const trackerUnauthorized = trackerStatus != null && String(trackerStatus).trim() !== '' && Number(trackerStatus) === 0;
      const requestedTier = quality === 'exhigh' ? '320' : quality === 'lossless' ? 'flac' : '';
      const variant = parentAudioId && parentAudioId === audioId && rowTier && rowTier === requestedTier
        && Number(details.tracker_status) === 1 && pickFirstHttpUrl(details.tracker_url)
        ? missingVariantHash(song, entry.hash, rowTier, profile) : '';
      const rows = [entry, details];
      if (parentRows) {
        // 独立子项可以来自无标识容器，但不能借父级冲突的录音 ID 或标准 hash 提质。
        const confirmed = recordingIds(song.data)[0] || recordingIds(song)[0] || audioId;
        if (confirmed && parentRows.some((r) => recordingIds(r).some((id) => id !== confirmed))) return;
        const names = rows.flatMap((r) => recordingNames(r));
        const versions = rows.flatMap(kugouVersions);
        // 子项只有录音 ID 和裸名时，父标题仍能指明版本。只继承版本，不把父项 hash 当成子项身份。
        if (!rows.some((r) => fileHashes(r).length) && !recordingTitles(names, versions).version) {
          const inherited = recordingTitles(parentRows.flatMap((r) => recordingNames(r)), parentRows.flatMap(kugouVersions));
          if (inherited.conflict) return;
          if (inherited.version) rows.push({ version: inherited.version });
        }
        for (const r of parentRows) {
          rows.push({ name: names.length ? undefined : r.name, std_hash: r.std_hash });
          if (!versions.length) {
            for (const version of kugouVersions(r)) rows.push({ version });
          }
        }
      }
      const knownHashes = [song.id, song.data?.hqHash, song.data?.sqHash].filter(Boolean)
        .map((h) => String(h).trim().toLowerCase());
      const entryHashLower = String(entry.hash || '').trim().toLowerCase();
      const inCandidateScope = (!rawQuality || Boolean(rowTier))
        && (includeRelated || !rawQuality || !entryHashLower || knownHashes.includes(entryHashLower)
          || (Boolean(requestedTier) && rowTier === requestedTier));
      const match = checkRecording(song, rows, !includeRelated || payload.data.length > 1, variant, rowTier, profile);
      if (match && profile && !trackerUnauthorized) {
        nodes.push({ data: Object.assign({}, entry, details), trial, match, profile });
        if (!hasUrl && !trial && Number(details.tracker_status) === 1 && diagnostics) {
          diagnostics.authorizedNoUrl = true;
          const recId = match.recordingId || audioId;
          if (rowTier && isValidKugouHash(entry.hash) && recId) {
            const corEntry = { hash: entry.hash.toLowerCase(), recordingId: recId };
            if (!diagnostics.corroboratedHashes[rowTier]) diagnostics.corroboratedHashes[rowTier] = corEntry;
            diagnostics.corroboratedIndex[rowTier + ':' + corEntry.hash] = corEntry;
          }
        }
      } else if (hasUrl && diagnostics && !trackerUnauthorized && inCandidateScope) {
        diagnostics.rejected = true;
      }
      // 无 URL 或同录音关联子项可在队列缺 hash / 别名 std_hash 时独立核验并佐证该录音的 128/320/FLAC 哈希与录音 ID。
      if (!match && !trial && parentAudioId && parentAudioId === audioId && Number(details.tracker_status) === 1
        && rowTier && profile && diagnostics) {
        const corroborated = corroboratableVariantHash(song, entry.hash, rowTier, profile);
        let corMatch = corroborated && checkRecording(song, rows, true, corroborated, rowTier, profile);
        if (!corMatch && corroborated) {
          const corLower = corroborated.toLowerCase();
          const childStd = String(entry.std_hash || details.std_hash || '').trim().toLowerCase();
          const aliasStdAllowed = childStd && childStd !== String(song.id || '').trim().toLowerCase()
            && ((rowTier === '128' && childStd === corLower)
              || ((rowTier === '320' || rowTier === 'flac') && diagnostics.corroboratedIndex['128:' + childStd]?.recordingId === audioId));
          if (aliasStdAllowed) {
            const aliasRows = rows.map((r, idx) => (idx >= 2 && r && r.std_hash ? { ...r, std_hash: undefined } : r));
            corMatch = checkRecording({ ...song, id: childStd }, aliasRows, true, corroborated, rowTier, profile);
          }
        }
        if (corMatch) {
          const recId = corMatch.recordingId || audioId;
          if (!hasUrl) diagnostics.authorizedNoUrl = true;
          if (recId) {
            const corEntry = { hash: corroborated.toLowerCase(), recordingId: recId };
            if (!diagnostics.corroboratedHashes[rowTier]) diagnostics.corroboratedHashes[rowTier] = corEntry;
            diagnostics.corroboratedIndex[rowTier + ':' + corEntry.hash] = corEntry;
          }
        }
      }
      // 父容器可能没有自己的录音标识。拒绝和试听向下生效，子项的身份独立核对。
      if (includeRelated && Array.isArray(entry.relate_goods)) {
        const base = String(entry.hash || '').toLowerCase() === String(song.id).toLowerCase();
        for (const row of entry.relate_goods) {
          // 父项可能只有裸名，子项才标明版本。仅对该关联重验父项，不改变父项或其他子项的可播性。
          let linked = base && match;
          if (base && !match && audioId && row && numericId(row.album_audio_id) === audioId) {
            const versions = [...kugouVersions(row), ...kugouVersions(row.info || {})];
            if (versions.length) linked = checkRecording(song, [...rows, ...versions.map(version => ({ version }))], true);
          }
          addNode(row, trial, false, linked ? audioId : '', rows);
        }
      }
    }
    const payloadTrial = rowTrial(payload, song);
    for (const entry of payload.data) addNode(entry, payloadTrial, true);
    let bestFull = null;
    let bestMatch = null;
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i].data;
      const url = pickFirstHttpUrl(n.tracker_url) || pickFirstHttpUrl(n.url) || pickFirstHttpUrl(n.backup_url) || pickFirstHttpUrl(n.backupUrl);
      if (!url) continue;
      const profile = nodes[i].profile;
      const { durationMs } = nodes[i].match;
      const isTrial = nodes[i].trial;
      const item = {
        url,
        quality: profile.quality,
        ...(profile.qualityLabel ? { qualityLabel: profile.qualityLabel } : {}),
        bitrate: profile.bitrate,
        durationMs: durationMs || undefined,
        isTrial,
        resolvedBy: '酷狗音乐',
      };
      if (!isTrial) {
        if (item.quality === quality) {
          rememberRecording(song, nodes[i].match);
          return item;
        }
        if (!bestFull || item.bitrate > bestFull.bitrate) {
          bestFull = item;
          bestMatch = nodes[i].match;
        }
      } else if (!trialCandidate) {
        trialCandidate = item;
      }
    }
    if (bestMatch) rememberRecording(song, bestMatch);
    return bestFull || trialCandidate;
  }

  async function fetchV5Url(song, hash, kgQuality, auth, timeoutMs) {
    const clienttime = String(Math.floor(Date.now() / 1000));
    const albumId = numericId(song.albumId, song.album && song.album.id) || '0';
    const albumAudioId = numericId(song.data && song.data.albumAudioId) || '0';
    const params = {
      album_audio_id: albumAudioId,
      album_id: albumId,
      appid: KUGOU_ANDROID_APPID,
      area_code: '1',
      behavior: 'play',
      cdnBackup: '1',
      clienttime,
      clientver: KUGOU_TRACKER_VER,
      cmd: '26',
      dfid: auth.dfid,
      hash: hash.toLowerCase(),
      IsFreePart: '0',
      key: makeTrackerKey(hash, auth.mid, auth.uid, KUGOU_ANDROID_APPID, false),
      mid: auth.mid,
      module: '',
      page_id: '151369488',
      pid: '2',
      pidversion: '3001',
      ppage_id: '463467626,350369493,788954147',
      quality: kgQuality,
      ssa_flag: 'is_fromtrack',
      token: auth.token,
      userid: auth.uid,
      uuid: '-',
      version: KUGOU_TRACKER_VER,
    };
    const q = buildSignedQuery(params, true);
    const res = await coda.net.fetch('https://gateway.kugou.com/v5/url?' + q, {
      cookies: false,
      headers: buildAndroidHeaders(auth, clienttime, { 'x-router': 'trackercdn.kugou.com' }),
      timeout: timeoutMs || 3000,
    });
    const data = await readPlaybackReply(res);
    const diagnostics = { rejected: false, pendingDirty: null };
    const hit = data && parseV5AudioResponse(data, song, hash.toLowerCase(), kgQuality, diagnostics);
    return {
      hit,
      authRejected: !data,
      ok: Boolean(data && !unsuccessful(data)),
      rejected: diagnostics.rejected,
      pendingDirty: diagnostics.pendingDirty,
    };
  }

  async function fetchPrivUrlV6(song, hash, auth, vipInfo, quality, timeoutMs) {
    const nowMs = Date.now();
    const clienttime = String(Math.floor(nowMs / 1000));
    // /v6/priv_url 要求 resource.album_audio_id 必须是字符串类型，传数字会触发 20010 参数错误。
    const albumAudioId = numericId(song.data && song.data.albumAudioId);
    const lowerHash = hash.toLowerCase();
    const uidStr = String(auth.uid || '0').trim() || '0';
    const tokenStr = String(auth.token || '').trim();
    const vipType = tokenStr && vipInfo ? vipInfo.vipType : 0;
    const vipToken = tokenStr && vipInfo ? vipInfo.vipToken : '';
    const bodyObj = {
      area_code: '1',
      behavior: 'play',
      qualities: tokenStr && vipInfo?.isVip !== false ? ['128', '320', 'flac', 'high', 'super'] : ['128'],
      resource: {
        album_audio_id: albumAudioId,
        collect_list_id: '3',
        collect_time: nowMs,
        hash: lowerHash,
        id: 0,
        page_id: 1,
        type: 'audio',
      },
      token: tokenStr,
      tracker_param: {
        all_m: 1,
        auth: '',
        is_free_part: 0,
        key: makeTrackerKey(lowerHash, auth.mid, uidStr, KUGOU_ANDROID_APPID, true),
        module_id: 0,
        need_climax: 1,
        need_xcdn: 1,
        open_time: '',
        pid: '411',
        pidversion: '3001',
        priv_vip_type: String(vipType || 0),
        viptoken: vipToken,
      },
      userid: uidStr,
      vip: vipType,
    };
    const bodyStr = JSON.stringify(bodyObj);
    const queryParams = {
      appid: KUGOU_ANDROID_APPID,
      clienttime,
      clientver: KUGOU_PRIV_VER,
      dfid: auth.dfid,
      mid: auth.mid,
      uuid: '-',
    };
    if (tokenStr) queryParams.token = tokenStr;
    if (uidStr !== '0') queryParams.userid = uidStr;
    const q = buildSignedQuery(queryParams, true, bodyStr);
    const res = await coda.net.fetch('https://gateway.kugou.com/v6/priv_url?' + q, {
      method: 'POST',
      cookies: false,
      body: bodyStr,
      headers: buildAndroidHeaders(auth, clienttime, {
        'Content-Type': 'application/json',
        'x-router': 'tracker.kugou.com',
      }),
      timeout: timeoutMs || 3500,
    });
    const payload = await readPlaybackReply(res);
    const diagnostics = { rejected: false, authorizedNoUrl: false, corroboratedHashes: {}, corroboratedIndex: {} };
    const hit = payload && parsePrivV6AudioResponse(payload, song, quality, diagnostics);
    return {
      hit,
      authRejected: !payload,
      ok: Boolean(payload && !unsuccessful(payload) && !rowUnsuccessful(payload)),
      rejected: diagnostics.rejected,
      authorizedNoUrl: diagnostics.authorizedNoUrl,
      corroboratedHashes: diagnostics.corroboratedHashes,
      corroboratedIndex: diagnostics.corroboratedIndex,
    };
  }

  async function searchSongs(keyword, limit, offset) {
    const lim = Math.min(Math.max(Number(limit) || 20, 1), 25);
    const page = Math.floor((Number(offset) || 0) / lim) + 1;
    let rows = [];
    try {
      const res = await coda.net.fetch('http://mobilecdn.kugou.com/api/v3/search/song?format=json&keyword=' + encodeURIComponent(String(keyword || '')) + '&page=' + page + '&pagesize=' + lim, {
        cookies: false, headers: { 'User-Agent': UA }, timeout: 7500,
      });
      const data = await res.json();
      rows = (data && data.data && data.data.info) || [];
    } catch (_e) {}
    if (!Array.isArray(rows) || rows.length === 0) {
      try {
        const res = await coda.net.fetch('https://songsearch.kugou.com/song_search_v2?format=json&platform=WebFilter&keyword='
          + encodeURIComponent(String(keyword || '')) + '&page=' + page + '&pagesize=' + lim, {
          cookies: false, headers: { 'User-Agent': UA }, timeout: 9000,
        });
        const data = await res.json();
        rows = ((data && data.data && data.data.lists) || []).map((item) => Object.assign({}, item, {
          hash: item.FileHash,
          filename: item.FileName,
        }));
      } catch (_e) {}
    }
    const items = (Array.isArray(rows) ? rows : []).map(parseKugouRow).filter(Boolean);
    return { items, total: items.length, hasMore: false };
  }

  async function searchAlbums(keyword, limit, offset) {
    const lim = Math.min(Math.max(Number(limit) || 15, 1), 25);
    const page = Math.floor((Number(offset) || 0) / lim) + 1;
    const res = await coda.net.fetch('http://mobilecdn.kugou.com/api/v3/search/album?format=json&keyword=' + encodeURIComponent(String(keyword || '')) + '&page=' + page + '&pagesize=' + lim, {
      cookies: false, headers: { 'User-Agent': UA }, timeout: 9000,
    });
    const data = await res.json();
    const items = (((data && data.data && data.data.info) || [])).map((al) => {
      const id = String(al.albumid || '').trim();
      const name = String(al.albumname || '').trim();
      if (!id || !name) return null;
      const artist = String(al.singername || '未知歌手').trim();
      return {
        id, sourceId: 'kugou', sourceName: '酷狗音乐', title: name, name,
        artistId: String(al.singerid || ''), artistName: artist, artists: [artist],
        coverUrl: formatKugouImg(al.imgurl || '', 400),
        publishDate: String(al.publishtime || '').slice(0, 10),
        trackCount: Number(al.songcount || 0) || 0,
      };
    }).filter(Boolean);
    return { items, total: items.length, hasMore: false };
  }

  async function searchPlaylists(keyword, limit, offset) {
    const lim = Math.min(Math.max(Number(limit) || 15, 1), 25);
    const page = Math.floor((Number(offset) || 0) / lim) + 1;
    const res = await coda.net.fetch('http://mobilecdn.kugou.com/api/v3/search/special?format=json&keyword=' + encodeURIComponent(String(keyword || '')) + '&page=' + page + '&pagesize=' + lim, {
      cookies: false, headers: { 'User-Agent': UA }, timeout: 9000,
    });
    const data = await res.json();
    const items = (((data && data.data && data.data.info) || [])).map((pl) => {
      const id = String(pl.specialid || '').trim();
      const name = String(pl.specialname || '').trim();
      if (!id || !name) return null;
      return {
        id, sourceId: 'kugou', sourceName: '酷狗音乐', name, title: name,
        coverUrl: formatKugouImg(pl.imgurl || '', 400),
        creatorName: String(pl.nickname || ''),
        trackCount: Number(pl.songcount || 0) || 0,
        playCount: Number(pl.playcount || 0) || 0,
      };
    }).filter(Boolean);
    return { items, total: items.length, hasMore: false };
  }

  async function searchArtists(keyword, limit) {
    const lim = Math.min(Math.max(Number(limit) || 12, 1), 15);
    const items = [];
    const seen = {};
    try {
      // 优先使用酷狗官方歌手检索接口 + 并发拉取真实歌手高清头像（避免旧版从单曲里拿空 album_sizable_cover 导致头像空白）
      const res = await coda.net.fetch('http://mobilecdn.kugou.com/api/v3/search/singer?format=json&keyword=' + encodeURIComponent(String(keyword || '')) + '&page=1&pagesize=' + lim, {
        cookies: false, headers: { 'User-Agent': UA }, timeout: 4500,
      });
      const data = await res.json();
      const rawList = Array.isArray(data && data.data) ? data.data : ((data && data.data && data.data.info) || []);
      const candidates = rawList.filter((x) => x && x.singerid && x.singername).slice(0, Math.min(lim, 8));
      const enriched = await Promise.all(candidates.map(async (row) => {
        const sid = String(row.singerid);
        const name = String(row.singername || '').trim();
        let img = formatKugouImg(row.imgurl || '', 400);
        let songCount = Number(row.songcount || 0) || 0;
        let albumCount = Number(row.albumcount || 0) || 0;
        if (!img) {
          try {
            const infoRes = await coda.net.fetch('http://mobilecdn.kugou.com/api/v3/singer/info?singerid=' + sid, {
              cookies: false, headers: { 'User-Agent': UA }, timeout: 2500,
            });
            const info = ((await infoRes.json()).data) || {};
            img = formatKugouImg(info.imgurl || '', 400);
            if (!songCount) songCount = Number(info.songcount || 0) || 0;
            if (!albumCount) albumCount = Number(info.albumcount || 0) || 0;
          } catch (_e) {}
        }
        return { id: sid, sourceId: 'kugou', sourceName: '酷狗音乐', name, avatarUrl: img, coverUrl: img, musicSize: songCount, albumSize: albumCount };
      }));
      for (let i = 0; i < enriched.length; i++) {
        const a = enriched[i];
        if (!a || !a.name || seen[a.id]) continue;
        seen[a.id] = true;
        items.push(a);
      }
    } catch (_e) {}
    if (items.length === 0) {
      try {
        const res = await coda.net.fetch('http://mobilecdn.kugou.com/api/v3/search/song?format=json&keyword=' + encodeURIComponent(String(keyword || '')) + '&page=1&pagesize=16', {
          cookies: false, headers: { 'User-Agent': UA }, timeout: 4500,
        });
        const data = await res.json();
        const arr = (data && data.data && data.data.info) || [];
        for (let i = 0; i < arr.length && items.length < lim; i++) {
          const sName = String(arr[i].singername || '').split('、')[0].trim();
          if (!sName || seen[sName]) continue;
          seen[sName] = true;
          const img = formatKugouImg(arr[i].album_sizable_cover || (arr[i].trans_param && arr[i].trans_param.union_cover) || '', 400);
          items.push({ id: sName, sourceId: 'kugou', sourceName: '酷狗音乐', name: sName, avatarUrl: img, coverUrl: img });
        }
      } catch (_e) {}
    }
    return { items, total: items.length, hasMore: false };
  }

  async function getCloudPlaylistTracks(globalCollectionId, expected) {
    const auth = getAuthPair();
    if (!auth.uid || !auth.token) return [];
    const pageSize = 100;
    const tracks = new Map();
    let useAndroid = auth.appScope === KUGOU_ANDROID_APPID;
    async function fetchPage(offset, android) {
      const clienttime = String(android ? Math.floor(Date.now() / 1000) : Date.now());
      const params = {
        appid: android ? KUGOU_ANDROID_APPID : KUGOU_APPID,
        clienttime, clientver: android ? KUGOU_PRIV_VER : KUGOU_CLIENT_VER,
        dfid: auth.dfid, mid: auth.mid, uuid: android ? '-' : auth.mid,
        token: auth.token, userid: auth.uid, global_collection_id: globalCollectionId,
        pagesize: String(pageSize), area_code: '1', begin_idx: String(offset),
      };
      Object.assign(params, android
        ? { mode: '1', personal_switch: '1', plat: '1', type: '1' }
        : { platid: '4', srcappid: KUGOU_SRC_APPID, page: String(1 + Math.floor(offset / pageSize)),
            type: '0', need_sort: '1', module: 'CloudMusic' });
      const q = buildSignedQuery(params, android);
      const res = await coda.net.fetch('https://gateway.kugou.com/pubsongs/v2/get_other_list_file_nofilt?' + q, {
        cookies: false, headers: android ? buildAndroidHeaders(auth, clienttime) : { 'User-Agent': UA }, timeout: 10000,
      });
      const result = await res.json();
      if (!Array.isArray(result && result.data && result.data.songs)) throw new Error('酷狗云端歌单未返回曲目');
      return result.data;
    }

    // 旧会话未记录授权类型，仅首屏兼容旧格式。按原始行数翻页，防止无效行造成偏移偏差。
    let offset = 0;
    let total = Number(expected) || 0;
    while (!total || offset < total) {
      let page = await fetchPage(offset, useAndroid).catch(() => null);
      if (!page && !offset && !auth.appScope) {
        useAndroid = !useAndroid;
        page = await fetchPage(offset, useAndroid).catch(() => null);
      }
      if (!page) {
        if (tracks.size) break;
        throw new Error('酷狗云端歌单加载失败，请检查账号授权');
      }
      const rows = page.songs;
      if (!rows.length) break;
      const before = tracks.size;
      for (const row of rows) {
        const song = parseKugouRow(row);
        if (song) tracks.set(song.id.toLowerCase(), song);
      }
      total = Number(page.total || page.total_count) || total;
      offset += rows.length;
      if (before === tracks.size || (!total && rows.length < pageSize)) break;
    }
    return Array.from(tracks.values());
  }

  async function getPlaylistDetail(entity) {
    const pid = (typeof entity === 'string' ? entity : String((entity && entity.id) || '')).trim();
    if (!pid) return null;
    if (pid.startsWith('collection_') || String(entity.groupId || '').startsWith('kugou:')) {
      const tracks = await getCloudPlaylistTracks(pid, entity.trackCount);
      const name = (entity && entity.name) || '酷狗云端歌单';
      return {
        id: pid, sourceId: 'kugou', sourceName: '酷狗音乐', name, title: name,
        coverUrl: (tracks[0] && tracks[0].coverUrl) || '',
        description: '', trackCount: Number(entity.trackCount) || tracks.length, tracks, songs: tracks,
      };
    }
    try {
      const [infoRes, songRes] = await Promise.all([
        coda.net.fetch('http://mobilecdn.kugou.com/api/v3/special/info?specialid=' + encodeURIComponent(pid), { cookies: false, headers: { 'User-Agent': UA }, timeout: 8000 }).then((r) => r.json()).catch(() => null),
        coda.net.fetch('http://mobilecdn.kugou.com/api/v3/special/song?specialid=' + encodeURIComponent(pid) + '&page=1&pagesize=80', { cookies: false, headers: { 'User-Agent': UA }, timeout: 9000 }).then((r) => r.json()).catch(() => null),
      ]);
      const info = (infoRes && infoRes.data) || {};
      const tracks = (((songRes && songRes.data && songRes.data.info) || [])).map(parseKugouRow).filter(Boolean);
      const name = String(info.specialname || (entity && entity.name) || '酷狗精选歌单').trim();
      return {
        id: pid, sourceId: 'kugou', sourceName: '酷狗音乐', name, title: name,
        coverUrl: formatKugouImg(info.imgurl || '', 400),
        description: String(info.intro || ''),
        trackCount: tracks.length, tracks, songs: tracks,
      };
    } catch (_e) { return null; }
  }

  async function fetchCloudPlaylistPage(globalCollectionId, offset, limit, expected) {
    const auth = getAuthPair();
    if (!auth.uid || !auth.token) throw new Error('请先登录酷狗音乐账号');
    const off = Math.max(0, Number(offset) || 0);
    const lim = Math.min(Math.max(Number(limit) || 50, 1), 200);
    let useAndroid = auth.appScope === KUGOU_ANDROID_APPID || !auth.appScope;

    async function fetchPage(beginIdx, android) {
      const clienttime = String(android ? Math.floor(Date.now() / 1000) : Date.now());
      const params = {
        appid: android ? KUGOU_ANDROID_APPID : KUGOU_APPID,
        clienttime, clientver: android ? KUGOU_PRIV_VER : KUGOU_CLIENT_VER,
        dfid: auth.dfid, mid: auth.mid, uuid: android ? '-' : auth.mid,
        token: auth.token, userid: auth.uid, global_collection_id: globalCollectionId,
        pagesize: String(lim), area_code: '1', begin_idx: String(beginIdx),
      };
      Object.assign(params, android
        ? { mode: '1', personal_switch: '1', plat: '1', type: '1' }
        : { platid: '4', srcappid: KUGOU_SRC_APPID, page: String(1 + Math.floor(beginIdx / lim)),
            type: '0', need_sort: '1', module: 'CloudMusic' });
      const q = buildSignedQuery(params, android);
      const res = await coda.net.fetch('https://gateway.kugou.com/pubsongs/v2/get_other_list_file_nofilt?' + q, {
        cookies: false, headers: android ? buildAndroidHeaders(auth, clienttime) : { 'User-Agent': UA }, timeout: 10000,
      });
      const result = await res.json();
      if (!Array.isArray(result && result.data && result.data.songs)) throw new Error('酷狗云端歌单未返回曲目');
      return result.data;
    }

    let page = await fetchPage(off, useAndroid).catch(() => null);
    if (!page && !off && !auth.appScope) {
      useAndroid = !useAndroid;
      page = await fetchPage(off, useAndroid).catch(() => null);
    }
    if (!page) throw new Error('酷狗云端歌单加载失败，请检查账号授权');
    const rows = page.songs;
    const items = rows.map(parseKugouRow).filter(Boolean);
    const total = Number(page.total || page.total_count) || Number(expected) || 0;
    const nextOffset = off + rows.length;
    return {
      items,
      rawCount: rows.length,
      total: Math.max(total, nextOffset),
      offset: off,
      limit: lim,
      nextOffset,
      hasMore: rows.length > 0 && (total > 0 ? nextOffset < total : rows.length >= lim),
    };
  }

  async function getPlaylistTracksPage(entity, offset, limit, refresh) {
    const pid = (typeof entity === 'string' ? entity : String((entity && entity.id) || '')).trim();
    if (!pid) return null;
    const off = Math.max(0, Number(offset) || 0);
    const lim = Math.min(Math.max(Number(limit) || 50, 1), 200);
    if (pid.startsWith('collection_') || String((entity && entity.groupId) || '').startsWith('kugou:')) {
      const page = await fetchCloudPlaylistPage(pid, off, lim, entity && entity.trackCount);
      const name = (entity && entity.name) || '酷狗云端歌单';
      return {
        id: pid, sourceId: 'kugou', sourceName: '酷狗音乐', name, title: name,
        coverUrl: (page.items[0] && page.items[0].coverUrl) || '',
        description: '', trackCount: page.total, total: page.total,
        offset: page.offset, limit: page.limit, nextOffset: page.nextOffset, hasMore: page.hasMore,
        items: page.items, tracks: page.items,
      };
    }
    const pageNum = Math.floor(off / lim) + 1;
    const skipInPage = off - (pageNum - 1) * lim;
    const [infoRes, songRes] = await Promise.all([
      off === 0
        ? coda.net.fetch('http://mobilecdn.kugou.com/api/v3/special/info?specialid=' + encodeURIComponent(pid), { cookies: false, headers: { 'User-Agent': UA }, timeout: 8000 }).then((r) => r.json()).catch(() => null)
        : Promise.resolve(null),
      coda.net.fetch('http://mobilecdn.kugou.com/api/v3/special/song?specialid=' + encodeURIComponent(pid) + '&page=' + pageNum + '&pagesize=' + lim, { cookies: false, headers: { 'User-Agent': UA }, timeout: 9000 }).then((r) => r.json()).catch(() => null),
    ]);
    const info = (infoRes && infoRes.data) || {};
    const rows = (songRes && songRes.data && songRes.data.info) || [];
    const slicedRows = rows.slice(skipInPage);
    const items = slicedRows.map(parseKugouRow).filter(Boolean);
    const total = Number((songRes && songRes.data && songRes.data.total) || info.songcount || (entity && entity.trackCount) || 0) || 0;
    const nextOffset = Math.max(off, (pageNum - 1) * lim + rows.length);
    const name = String(info.specialname || (entity && entity.name) || '酷狗精选歌单').trim();
    return {
      id: pid, sourceId: 'kugou', sourceName: '酷狗音乐', name, title: name,
      coverUrl: formatKugouImg(info.imgurl || '', 400),
      description: String(info.intro || ''),
      trackCount: Math.max(total, nextOffset), total: Math.max(total, nextOffset),
      offset: off, limit: lim, nextOffset,
      hasMore: slicedRows.length > 0 && (total > 0 ? nextOffset < total : rows.length >= lim),
      items, tracks: items,
    };
  }

  async function resolveKugouSingerId(entity) {
    const rawId = String((entity && entity.id) || '').trim();
    if (/^\d+$/.test(rawId) && rawId !== '0') return rawId;
    const query = String((entity && entity.name) || rawId || '').trim();
    if (!query) return '';
    try {
      const hits = (await searchArtists(query, 5)).items || [];
      const best = hits.find((h) => h.name && h.name.toLowerCase() === query.toLowerCase()) || hits[0];
      const sid = String((best && best.id) || '').trim();
      return /^\d+$/.test(sid) && sid !== '0' ? sid : '';
    } catch (_e) {
      return '';
    }
  }

  async function getArtistDetail(entity) {
    const sid = await resolveKugouSingerId(entity);
    const rawId = String((entity && entity.id) || '').trim();
    const fallbackName = String((entity && entity.name) || '').trim();
    if (sid) {
      const [infoRes, songsRes, alRes] = await Promise.all([
        coda.net.fetch('http://mobilecdn.kugou.com/api/v3/singer/info?singerid=' + sid, { cookies: false, headers: { 'User-Agent': UA }, timeout: 8000 }).then((r) => r.json()).catch(() => null),
        coda.net.fetch('http://mobilecdn.kugou.com/api/v3/singer/song?singerid=' + sid + '&page=1&pagesize=36&sorttype=2', { cookies: false, headers: { 'User-Agent': UA }, timeout: 8000 }).then((r) => r.json()).catch(() => null),
        coda.net.fetch('http://mobilecdn.kugou.com/api/v3/singer/album?singerid=' + sid + '&page=1&pagesize=24', { cookies: false, headers: { 'User-Agent': UA }, timeout: 8000 }).then((r) => r.json()).catch(() => null),
      ]);
      const info = (infoRes && infoRes.data) || {};
      const name = String(info.singername || fallbackName || '').trim();
      if (name) {
        const avatarUrl = formatKugouImg(info.imgurl || '', 400);
        const hotSongs = (((songsRes && songsRes.data && songsRes.data.info) || [])).map(parseKugouRow).filter(Boolean);
        const albums = (((alRes && alRes.data && alRes.data.info) || [])).map((al) => {
          const aid = String(al.albumid || '').trim();
          const aname = String(al.albumname || '').trim();
          if (!aid || !aname) return null;
          return {
            id: aid, sourceId: 'kugou', sourceName: '酷狗音乐', title: aname, name: aname,
            artistId: sid, artistName: name, artists: [name],
            coverUrl: formatKugouImg(al.imgurl || '', 400),
            publishDate: String(al.publishtime || '').slice(0, 10),
          };
        }).filter(Boolean);
        const briefDesc = String(info.intro || '').trim();
        return {
          id: sid, sourceId: 'kugou', sourceName: '酷狗音乐', name, aliases: [],
          avatarUrl, coverUrl: avatarUrl,
          musicSize: Number(info.songcount || (songsRes && songsRes.data && songsRes.data.total) || hotSongs.length) || hotSongs.length,
          albumSize: Number(info.albumcount || (alRes && alRes.data && alRes.data.total) || albums.length) || albums.length,
          briefDesc, artist: { id: sid, name, coverUrl: avatarUrl, description: briefDesc },
          hotSongs, songs: hotSongs, albums,
        };
      }
    }
    const query = fallbackName || rawId;
    if (!query) return null;
    const [songRes, alRes] = await Promise.all([
      searchSongs(query, 24, 0).catch(() => ({ items: [] })),
      searchAlbums(query, 16, 0).catch(() => ({ items: [] })),
    ]);
    const hotSongs = songRes.items || [];
    const albums = alRes.items || [];
    const cover = (hotSongs[0] && hotSongs[0].coverUrl) || (albums[0] && albums[0].coverUrl) || '';
    return {
      id: rawId || query, sourceId: 'kugou', sourceName: '酷狗音乐', name: query, aliases: [],
      avatarUrl: cover, coverUrl: cover, musicSize: hotSongs.length, albumSize: albums.length,
      briefDesc: '', artist: { id: rawId || query, name: query, coverUrl: cover, description: '' },
      hotSongs, songs: hotSongs, albums,
    };
  }

  async function getArtistSongs(entity, offset, limit) {
    const sid = await resolveKugouSingerId(entity);
    const off = Math.max(0, Number(offset) || 0);
    const lim = Math.min(Math.max(Number(limit) || 50, 1), 100);
    if (!sid) {
      if (off > 0) return { id: '', sourceId: 'kugou', sourceName: '酷狗音乐', items: [], total: off, offset: off, limit: lim, nextOffset: off, hasMore: false };
      const query = String((entity && entity.name) || (entity && entity.id) || '').trim();
      if (!query) return null;
      const res = await searchSongs(query, lim, 0).catch(() => ({ items: [] }));
      const items = res.items || [];
      return { id: query, sourceId: 'kugou', sourceName: '酷狗音乐', items, total: items.length, offset: 0, limit: lim, nextOffset: items.length, hasMore: false };
    }
    const pageNum = Math.floor(off / lim) + 1;
    const skipInPage = off - (pageNum - 1) * lim;
    const songsRes = await coda.net.fetch(
      'http://mobilecdn.kugou.com/api/v3/singer/song?singerid=' + sid + '&page=' + pageNum + '&pagesize=' + lim + '&sorttype=2',
      { cookies: false, headers: { 'User-Agent': UA }, timeout: 9000 },
    ).then((r) => r.json()).catch(() => null);
    const rows = (songsRes && songsRes.data && songsRes.data.info) || [];
    const slicedRows = rows.slice(skipInPage);
    const items = slicedRows.map(parseKugouRow).filter(Boolean);
    const total = Number((songsRes && songsRes.data && songsRes.data.total) || 0) || 0;
    const nextOffset = Math.max(off, (pageNum - 1) * lim + rows.length);
    return {
      id: sid, sourceId: 'kugou', sourceName: '酷狗音乐',
      items, total: Math.max(total, nextOffset), offset: off, limit: lim, nextOffset,
      hasMore: slicedRows.length > 0 && (total > 0 ? nextOffset < total : rows.length >= lim),
    };
  }

  async function getArtistAlbums(entity, offset, limit) {
    const sid = await resolveKugouSingerId(entity);
    const fallbackName = String((entity && entity.name) || '').trim();
    const off = Math.max(0, Number(offset) || 0);
    const lim = Math.min(Math.max(Number(limit) || 30, 1), 60);
    if (!sid) {
      if (off > 0) return { id: '', sourceId: 'kugou', sourceName: '酷狗音乐', items: [], total: off, offset: off, limit: lim, nextOffset: off, hasMore: false };
      if (!fallbackName) return null;
      const res = await searchAlbums(fallbackName, lim, 0).catch(() => ({ items: [] }));
      const items = res.items || [];
      return { id: fallbackName, sourceId: 'kugou', sourceName: '酷狗音乐', items, total: items.length, offset: 0, limit: lim, nextOffset: items.length, hasMore: false };
    }
    const pageNum = Math.floor(off / lim) + 1;
    const skipInPage = off - (pageNum - 1) * lim;
    const alRes = await coda.net.fetch(
      'http://mobilecdn.kugou.com/api/v3/singer/album?singerid=' + sid + '&page=' + pageNum + '&pagesize=' + lim,
      { cookies: false, headers: { 'User-Agent': UA }, timeout: 9000 },
    ).then((r) => r.json()).catch(() => null);
    const rows = (alRes && alRes.data && alRes.data.info) || [];
    const slicedRows = rows.slice(skipInPage);
    const items = slicedRows.map((al) => {
      const aid = String(al.albumid || '').trim();
      const aname = String(al.albumname || '').trim();
      if (!aid || !aname) return null;
      return {
        id: aid, sourceId: 'kugou', sourceName: '酷狗音乐', title: aname, name: aname,
        artistId: sid, artistName: String(al.singername || fallbackName || '').trim(),
        artists: [String(al.singername || fallbackName || '').trim()].filter(Boolean),
        coverUrl: formatKugouImg(al.imgurl || '', 400),
        publishDate: String(al.publishtime || '').slice(0, 10),
      };
    }).filter(Boolean);
    const total = Number((alRes && alRes.data && alRes.data.total) || 0) || 0;
    const nextOffset = Math.max(off, (pageNum - 1) * lim + rows.length);
    return {
      id: sid, sourceId: 'kugou', sourceName: '酷狗音乐',
      items, total: Math.max(total, nextOffset), offset: off, limit: lim, nextOffset,
      hasMore: slicedRows.length > 0 && (total > 0 ? nextOffset < total : rows.length >= lim),
    };
  }

  async function getAlbumDetail(entity) {
    let albumId = String((entity && entity.id) || '').trim();
    const fallbackName = String((entity && entity.name) || '').trim();
    if (!/^\d+$/.test(albumId) || albumId === '0') {
      const q = fallbackName || albumId;
      if (!q) return null;
      const hits = (await searchAlbums(q, 5, 0)).items || [];
      if (!hits[0]) return null;
      albumId = hits[0].id;
    }
    const [infoRes, songRes] = await Promise.all([
      coda.net.fetch('http://mobilecdn.kugou.com/api/v3/album/info?albumid=' + albumId, { cookies: false, headers: { 'User-Agent': UA }, timeout: 8000 }).then((r) => r.json()).catch(() => null),
      coda.net.fetch('http://mobilecdn.kugou.com/api/v3/album/song?albumid=' + albumId + '&page=1&pagesize=60', { cookies: false, headers: { 'User-Agent': UA }, timeout: 9000 }).then((r) => r.json()).catch(() => null),
    ]);
    const info = (infoRes && infoRes.data) || {};
    const title = String(info.albumname || fallbackName || '').trim();
    if (!title) return null;
    const coverUrl = formatKugouImg(info.imgurl || '', 400);
    const artistName = String(info.singername || '未知歌手').trim();
    const songs = (((songRes && songRes.data && songRes.data.info) || [])).map((row) => {
      const s = parseKugouRow(row);
      if (s && !s.coverUrl) s.coverUrl = coverUrl;
      if (s && !s.albumId) {
        s.albumId = albumId;
        s.album.id = albumId;
      }
      return s;
    }).filter(Boolean);
    const description = String(info.intro || '').trim();
    return {
      id: albumId, sourceId: 'kugou', sourceName: '酷狗音乐', title, name: title, coverUrl,
      artistId: String(info.singerid || ''), artistName, artists: [artistName],
      publishDate: String(info.publishtime || '').slice(0, 10), company: String(info.publishcompany || ''),
      description, trackCount: songs.length,
      album: { id: albumId, title, coverUrl, description }, songs, tracks: songs,
    };
  }

  const source = {
    id: 'kugou',
    capabilities: {
      'recommendations@1': {
        async getRecommendations() {
          const [rankRes, plRes] = await Promise.all([
            coda.net.fetch('http://mobilecdn.kugou.com/api/v3/rank/song?rankid=8888&page=1&pagesize=18&json=true', {
              cookies: false, headers: { 'User-Agent': UA }, timeout: 8000,
            }).then((r) => r.json()).catch(() => null),
            coda.net.fetch('http://m.kugou.com/plist/index&json=true', {
              cookies: false, headers: { 'User-Agent': UA }, timeout: 8000,
            }).then((r) => r.json()).catch(() => null),
          ]);
          const songs = (((rankRes && rankRes.data && rankRes.data.info) || [])).map(parseKugouRow).filter(Boolean);
          const playlists = (((plRes && plRes.plist && plRes.plist.list && plRes.plist.list.info) || [])).slice(0, 14).map((it) => {
            const id = String(it.specialid || '').trim();
            const name = String(it.specialname || '').trim();
            if (!id || !name) return null;
            return {
              id, sourceId: 'kugou', sourceName: '酷狗音乐', name, title: name,
              coverUrl: formatKugouImg(it.imgurl || '', 400),
              copywriter: String(it.username || '酷狗精选'),
              playCount: Number(it.playcount || 0) || 0,
              trackCount: Number(it.songcount || 0) || 0,
              isPersonalized: false,
            };
          }).filter(Boolean);
          return { songs, playlists, albums: [] };
        },
      },
      'explore@1': {
        async getHotKeywords() {
          try {
            const res = await coda.net.fetch('http://mobilecdn.kugou.com/api/v3/search/hot?format=json&plat=0&count=24', {
              cookies: false, headers: { 'User-Agent': UA }, timeout: 6000,
            });
            const data = await res.json();
            return (((data && data.data && data.data.info) || [])).map((x) => String(x.keyword || '')).filter(Boolean).slice(0, 24);
          } catch (_e) { return []; }
        },
      },
      'search@1': { searchSongs, searchArtists, searchAlbums, searchPlaylists },
      'catalog@1': { getPlaylistDetail, getPlaylistTracksPage, getArtistDetail, getArtistSongs, getArtistAlbums, getAlbumDetail },
      'playback.audio@1': {
        async getTrackQualities() {
          const auth = getAuthPair();
          const loggedIn = Boolean(auth.uid && auth.token);
          const selectable = loggedIn && cachedVip(auth)?.isVip !== false;
          const reason = selectable ? undefined : loggedIn ? '当前账号未开通会员' : '需登录酷狗账号';
          return [
            { id: 'lossless', label: '无损音质', detail: 'FLAC 16bit（登录 VIP）', badge: 'FLAC', bitrateKbps: 999, requiresVip: true, available: true, selectable, reason },
            { id: 'exhigh', label: '极高音质', detail: '320 kbps（以平台授权为准）', badge: '320k', bitrateKbps: 320, requiresVip: true, available: true, selectable, reason },
            { id: 'standard', label: '标准音质', detail: '128 kbps', badge: '128k', bitrateKbps: 128, requiresVip: false, available: true, selectable: true },
          ];
        },
        async getAudioSource(track, quality) {
          // 仅在本次解析中沿用已核实整曲的录音 ID，不改写调用方的曲目或其它会话。
          const song = { ...track, data: { ...track?.data } };
          const hash = song.id ? String(song.id).trim() : '';
          if (!hash) return { unavailable: true, reason: 'unavailable', message: '酷狗音乐缺少有效的音频 Hash' };
          const cookie = savedCookie;
          const auth = getAuthPair(cookie);
          const hasAuth = Boolean(auth.uid && auth.token);
          const requested = hasAuth && cachedVip(auth)?.isVip !== false ? String(quality || '').toLowerCase() : 'standard';
          const deadlineMs = Date.now() + 4000;
          const remainingMs = () => deadlineMs - Date.now();
          const callTimeout = (cap) => Math.max(400, Math.min(cap, remainingMs()));
          let fullFallback = null;
          let trialFallback = null;
          let authRejected = incompleteSession && !hasAuth;
          let received = false;
          let rateLimited = false;
          let verificationRejected = false;
          let authGatewayOk = false;
          let authGatewayFailed = false;
          let v6AuthorizedNoUrl = false;
          let verifiedVip = Boolean(hasAuth && cachedVip(auth)?.isVip === true);
          const pendingDirtyByTier = {};
          // 在已有授权结果中优先找用户选择的档位，保留更高码率回退且避免无损已命中仍继续超预算请求。
          function match(hit) {
            if (!hit) return null;
            if (hit.isTrial) {
              if (!trialFallback || (hit.bitrate || 0) > (trialFallback.bitrate || 0)) trialFallback = hit;
            } else if (!requested || hit.quality === requested
              || ((requested === 'hires' || requested === 'jymaster') && hit.quality === 'lossless')) {
              return hit;
            } else if (!fullFallback || (hit.bitrate || 0) > (fullFallback.bitrate || 0)) {
              fullFallback = hit;
            }
            return null;
          }
          if (hasAuth) {
            const plan = buildAudioCandidatePlan(song, requested);
            for (let i = 0; i < plan.length; i++) {
              if (remainingMs() < 600) break;
              try {
                const resV5 = await fetchV5Url(song, plan[i].hash, plan[i].quality, auth, callTimeout(2600));
                received = true;
                if (resV5.authRejected) { authRejected = true; break; }
                if (resV5.ok) authGatewayOk = true;
                else authGatewayFailed = true;
                if (resV5.rejected) verificationRejected = true;
                if (resV5.pendingDirty && !pendingDirtyByTier[resV5.pendingDirty.tier]) {
                  pendingDirtyByTier[resV5.pendingDirty.tier] = resV5.pendingDirty;
                }
                const hit = match(resV5.hit);
                if (hit) return hit;
                if (fullFallback) break;
              } catch (err) {
                if (err && err.rateLimited) rateLimited = true;
                authGatewayFailed = true;
              }
            }
            if (!authRejected && remainingMs() >= 600) {
              const vipInfo = await fetchVipInfo(cookie, auth, callTimeout(1800));
              if (vipInfo.authRejected) {
                authRejected = true;
              } else {
                if (vipInfo.isVip === true) verifiedVip = true;
                else if (vipInfo.isVip === false) verifiedVip = false;
                // 专用 hash 可能仅返回低档，保留整曲候选并给基础 hash 留出查询时间。
                const base = hash.toLowerCase();
                const privHashes = plan[0].hash !== base && vipInfo.isVip !== false ? [plan[0].hash, base] : [base];
                for (const candidate of privHashes) {
                  if (remainingMs() < 600) break;
                  const budget = candidate === base ? 2800 : Math.floor(remainingMs() / 2);
                  try {
                    const resV6 = await fetchPrivUrlV6(song, candidate, auth, vipInfo, requested, callTimeout(budget));
                    received = true;
                    if (resV6.authRejected) { authRejected = true; break; }
                    if (resV6.ok) authGatewayOk = true;
                    else authGatewayFailed = true;
                    if (resV6.rejected) verificationRejected = true;
                    if (resV6.authorizedNoUrl) v6AuthorizedNoUrl = true;
                    const hit = match(resV6.hit);
                    if (hit) return hit;
                    for (const tier of ['flac', '320', '128']) {
                      const pending = pendingDirtyByTier[tier];
                      if (!pending) continue;
                      const cor = resV6.corroboratedIndex?.[tier + ':' + pending.hash]
                        || (resV6.corroboratedHashes?.[tier]?.hash === pending.hash ? resV6.corroboratedHashes[tier] : null);
                      const existingRecId = recordingIds(song.data)[0] || recordingIds(song)[0];
                      if (!cor || !cor.recordingId || (existingRecId && existingRecId !== cor.recordingId)) continue;
                      const verifySong = {
                        ...song,
                        ...(pending.kind === 'alias_std_hash' ? { id: pending.stdHash } : {}),
                        data: {
                          ...song.data,
                          albumAudioId: cor.recordingId,
                          ...(tier === '320' ? { hqHash: pending.hash } : tier === 'flac' ? { sqHash: pending.hash } : {}),
                        },
                      };
                      const promoted = parseV5AudioResponse(pending.data, verifySong, pending.hash, tier);
                      if (!promoted) continue;
                      delete pendingDirtyByTier[tier];
                      if (!promoted.isTrial) {
                        rememberRecording(song, { recordingId: cor.recordingId });
                        if (tier === '320' && !song.data.hqHash) song.data.hqHash = pending.hash;
                        if (tier === 'flac' && !song.data.sqHash) song.data.sqHash = pending.hash;
                      }
                      const matchedPromoted = match(promoted);
                      if (matchedPromoted) return matchedPromoted;
                    }
                  } catch (err) {
                    if (err && err.rateLimited) rateLimited = true;
                    authGatewayFailed = true;
                  }
                }
              }
            }
          }
          if (fullFallback && !authRejected) return fullFallback;
          // 公开曲目保留兼容入口。被拒的凭据不再转发，试听也不能掩盖重新授权提示。
          let h5Privilege = 0;
          if (remainingMs() >= 500) {
            try {
              const headers = { 'User-Agent': UA };
              if (cookie && !authRejected) headers.Cookie = cookie;
              const res = await coda.net.fetch('https://m.kugou.com/app/i/getSongInfo.php?cmd=playInfo&hash=' + encodeURIComponent(hash), {
                cookies: false, headers, timeout: callTimeout(1500),
              });
              const data = await readPlaybackReply(res);
              received = true;
              if (!data && hasAuth) authRejected = true;
              if (!authRejected && data) {
                h5Privilege = Number(data.privilege) || 0;
                const diag = { rejected: false };
                const hit = parseV5AudioResponse(data, song, hash.toLowerCase(), '128', diag);
                if (diag.rejected) verificationRejected = true;
                if (hit && !hit.isTrial) return hit;
                if (hit && (!trialFallback || (hit.bitrate || 0) > (trialFallback.bitrate || 0))) trialFallback = hit;
              }
            } catch (err) {
              if (err && err.rateLimited) rateLimited = true;
            }
          }
          // 官方 trackercdn v2 兜底：不依赖登录态，适合公开曲目或 V5/V6 网关临时失败。
          if (!authRejected && remainingMs() >= 500) {
            const plan = buildAudioCandidatePlan(song, 'standard');
            for (let i = 0; i < plan.length; i++) {
              if (remainingMs() < 500) break;
              const candidate = plan[i];
              try {
                const key = coda.crypto.md5(String(candidate.hash) + 'kgcloudv2', 'hex');
                const res = await coda.net.fetch('https://trackercdn.kugou.com/i/v2/?cdnBackup=1&behavior=download&pid=1&cmd=21&appid=1001&hash='
                  + encodeURIComponent(candidate.hash) + '&key=' + encodeURIComponent(key), {
                  cookies: false, headers: { 'User-Agent': UA }, timeout: callTimeout(2000),
                });
                const payload = await readPlaybackReply(res);
                if (!payload) continue;
                received = true;
                const diag = { rejected: false };
                const hit = parseV5AudioResponse(payload, song, candidate.hash, candidate.quality, diag);
                if (diag.rejected) verificationRejected = true;
                if (!hit) continue;
                if (hit.isTrial) {
                  if (!trialFallback || (hit.bitrate || 0) > (trialFallback.bitrate || 0)) trialFallback = hit;
                  continue;
                }
                const matched = match(hit);
                if (matched) return matched;
                if (fullFallback) return fullFallback;
              } catch (err) {
                if (err && err.rateLimited) rateLimited = true;
              }
            }
          }
          if (!authRejected && !hasAuth && remainingMs() >= 500) {
            try {
              const guest = { uid: '0', token: '', mid: auth.mid, dfid: auth.dfid };
              const result = await fetchPrivUrlV6(song, hash.toLowerCase(), guest, null, requested, callTimeout(2200));
              received = true;
              if (result.rejected) verificationRejected = true;
              if (result.authorizedNoUrl) v6AuthorizedNoUrl = true;
              if (result.hit && !result.hit.isTrial) return result.hit;
              if (result.hit && (!trialFallback || (result.hit.bitrate || 0) > (trialFallback.bitrate || 0))) trialFallback = result.hit;
            } catch (err) {
              if (err && err.rateLimited) rateLimited = true;
            }
          }
          if (authRejected) {
            if (cookie === savedCookie) vipCache = null;
            return { unavailable: true, reason: 'login_required', message: '酷狗未接受当前播放授权，请在插件中心重新扫码登录' };
          }
          if (trialFallback) return trialFallback;
          if (rateLimited) {
            return { unavailable: true, reason: 'rate_limited', message: '酷狗播放接口请求过于频繁，请稍后重试' };
          }
          if (!received) {
            return { unavailable: true, reason: 'network_error', message: '酷狗播放服务暂时无法连接，请稍后重试' };
          }
          if (verificationRejected) {
            return { unavailable: true, reason: 'unavailable', message: '酷狗音乐返回的音频与当前曲目校验未匹配，请稍后重试' };
          }
          if (hasAuth && authGatewayFailed && !authGatewayOk) {
            return { unavailable: true, reason: 'network_error', message: '酷狗播放接口暂时异常，请稍后重试' };
          }
          if (v6AuthorizedNoUrl) {
            return { unavailable: true, reason: 'unavailable', message: '酷狗播放接口暂时未返回可用音频地址，请稍后重试' };
          }
          if (verifiedVip && Number(song && song.fee) !== 1) {
            return { unavailable: true, reason: 'unavailable', message: '酷狗音乐暂时未返回当前账号的可播放地址，请稍后重试' };
          }
          return h5Privilege >= 8 || Number(song && song.fee) === 1
            ? { unavailable: true, reason: 'vip_required', message: '酷狗音乐该曲目需要平台会员或受版权限制，请登录对应账号后重试' }
            : { unavailable: true, reason: 'copyright_restricted', message: '酷狗音乐该曲目暂不可播放或受版权保护' };
        },
      },
      'lyrics@1': {
        async getLyrics(song) {
          const hash = song && song.id ? String(song.id) : '';
          if (!hash) return null;
          const title = String(song.title || '');
          const dur = Number(song.durationMs || 0) || 0;
          const sRes = await coda.net.fetch('http://krcs.kugou.com/search?ver=1&man=yes&client=mobi&keyword=' + encodeURIComponent(title) + '&duration=' + dur + '&hash=' + encodeURIComponent(hash), {
            cookies: false, headers: { 'User-Agent': UA }, timeout: 7000,
          });
          const sData = await sRes.json();
          const cand = sData && Array.isArray(sData.candidates) ? sData.candidates[0] : null;
          if (!cand || !cand.id || !cand.accesskey) return null;
          const baseDl = 'http://lyrics.kugou.com/download?ver=1&client=pc&id=' + encodeURIComponent(cand.id) + '&accesskey=' + encodeURIComponent(cand.accesskey);
          if (coda.codec && coda.codec.zlib && typeof coda.codec.zlib.inflate === 'function') {
            try {
              const kRes = await coda.net.fetch(baseDl + '&fmt=krc&charset=utf8', {
                cookies: false, headers: { 'User-Agent': UA }, timeout: 7000,
              });
              const kData = await kRes.json();
              if (kData && kData.content) {
                const krcText = decodeKrcBase64(coda, kData.content);
                const parsed = krcText ? parseKrcPayload(coda, krcText) : null;
                if (parsed) return parsed;
              }
            } catch (_e) {}
          }
          const dRes = await coda.net.fetch(baseDl + '&fmt=lrc&charset=utf8', {
            cookies: false, headers: { 'User-Agent': UA }, timeout: 7000,
          });
          const dData = await dRes.json();
          if (!dData || !dData.content) return null;
          const lrc = coda.codec.utf8.decode(coda.codec.base64.decode(String(dData.content).trim())).replace(/^\uFEFF/, '');
          return lrc.trim() ? { lrc, translation: null, provider: '酷狗音乐' } : null;
        },
      },
      'auth@1': {
        qrChannels: [],
        async createQr() {
          const devToken = String(coda.crypto.uuid()).replace(/-/g, '');
          const mid = makeDeviceMid(devToken);
          let dfid = '-';
          try {
            const reg = await registerDeviceDfid(mid, '0', devToken);
            if (reg) dfid = reg;
          } catch (_e) {}
          // 采用 appid=1001 申请二维码 + 授权目标 appid=1005，换取可直接访问官方 VIP 音频与会员接口的客户端 Token。
          const qrcodeTxt = 'https://h5.kugou.com/apps/loginQRCode/html/index.html?appid=' + KUGOU_ANDROID_APPID + '&';
          const q = buildSignedQuery({
            appid: KUGOU_QR_APPID, clienttime: String(Math.floor(Date.now() / 1000)), clientver: KUGOU_CLIENT_VER,
            dfid, mid, plat: '4', qrcode_txt: qrcodeTxt, srcappid: KUGOU_SRC_APPID, type: '1', uuid: devToken,
          }, false);
          const res = await coda.net.fetch('https://login-user.kugou.com/v2/qrcode?' + q, {
            cookies: false, headers: { 'User-Agent': UA, Referer: 'https://www.kugou.com/' }, timeout: 10000,
          });
          const data = await res.json();
          const qrKey = String((data && data.data && data.data.qrcode) || '').trim();
          if (!qrKey) throw new Error('酷狗二维码生成失败（错误码 ' + String(data.error_code || -1) + '）');
          const img = data.data && data.data.qrcode_img ? stripDataUrl(data.data.qrcode_img) : null;
          qrSessions[qrKey] = { mid, dfid, uuid: devToken, nickname: null, avatarUrl: null };
          return { key: qrKey, url: qrcodeTxt + 'qrcode=' + qrKey, imageBase64: img, prompt: '请打开手机酷狗音乐 App 扫描二维码并确认登录' };
        },
        async checkLogin(key) {
          const sess = qrSessions[key];
          if (!sess) return { status: 'expired', message: '二维码已过期，请重新扫码' };
          const q = buildSignedQuery({
            appid: KUGOU_ANDROID_APPID, clienttime: String(Math.floor(Date.now() / 1000)), clientver: KUGOU_CLIENT_VER,
            dfid: sess.dfid || '-', mid: sess.mid, plat: '4', qrcode: key, srcappid: KUGOU_SRC_APPID, uuid: sess.uuid,
          }, false);
          const res = await coda.net.fetch('https://login-user.kugou.com/v2/get_userinfo_qrcode?' + q, {
            cookies: false, headers: { 'User-Agent': UA, Referer: 'https://www.kugou.com/' }, timeout: 10000,
          });
          const setCookies = collectSetCookies(res);
          const inner = ((await res.json()).data) || {};
          const st = Number(inner.status || 0);
          const nick = String(inner.nickname || '').trim() || sess.nickname;
          const pic = normalizeUrl(inner.pic || '') || sess.avatarUrl;
          if (st === 1) return { status: 'waiting', message: '请打开手机酷狗音乐 App 扫描二维码' };
          if (st === 2) {
            if (qrSessions[key]) { qrSessions[key].nickname = nick; qrSessions[key].avatarUrl = pic; }
            return { status: 'scanned', nickname: nick, message: '已扫码，请在手机酷狗 App 中点击确认登录' };
          }
          if (st === 4) {
            delete qrSessions[key];
            const token = String(inner.token || '').trim();
            const uid = inner.userid !== undefined && inner.userid !== null ? String(inner.userid).trim() : '';
            const parts = [];
            if (token) { parts.push('token=' + token); parts.push('t=' + token); }
            if (uid) { parts.push('userid=' + uid); parts.push('KugooID=' + uid); }
            if (inner.vip_token) parts.push('vip_token=' + String(inner.vip_token).trim());
            if (Number(inner.vip_type || 0) > 0) parts.push('vip_type=' + String(inner.vip_type));
            if (sess.mid) parts.push('KUGOU_API_MID=' + sess.mid);
            if (sess.dfid && sess.dfid !== '-') parts.push('dfid=' + sess.dfid);
            parts.push('coda_kg_appid=' + KUGOU_ANDROID_APPID);
            if (nick) parts.push('coda_kg_nick=' + encodeURIComponent(nick));
            if (pic) parts.push('coda_kg_avatar=' + encodeURIComponent(pic));
            if (setCookies) parts.push(setCookies);
            const cookie = requireSession(parts.join('; '));
            smsSession = null;
            savedCookie = cookie;
            vipCache = null;
            clearLibraryCache();
            return { status: 'confirmed', nickname: nick || (uid ? '酷狗用户 ' + uid : '酷狗听友'), avatarUrl: pic, credentials: { cookie }, message: '酷狗账号登录成功' };
          }
          delete qrSessions[key];
          return { status: 'expired', message: '二维码已过期，请点击刷新重新生成' };
        },
        cancelQr(key) { delete qrSessions[key]; },
        async sendSmsCode(params) {
          const clean = domesticMobile(params);
          // 与扫码授权共用设备注册流程。发送、提交验证码和后续授权使用同一个设备。
          const previous = smsSession;
          const reuse = previous && previous.phone === clean && Date.now() < previous.expires;
          const uuid = reuse ? previous.uuid : String(coda.crypto.uuid()).replace(/-/g, '');
          const mid = reuse ? previous.mid : makeDeviceMid(uuid);
          const dfid = reuse ? previous.dfid : await registerDeviceDfid(mid, '0', uuid);
          if (!dfid) throw new Error('酷狗未确认登录设备，请稍后重试或切换到「扫码登录」');
          if (smsSession !== previous) throw new Error('登录状态已变更，请重新获取验证码');
          const bodyStr = JSON.stringify({ mobile: clean, businessid: 5 });
          const q = buildSignedQuery({
            appid: KUGOU_ANDROID_APPID, clienttime: String(Math.floor(Date.now() / 1000)),
            clientver: KUGOU_ANDROID_VER, dfid, mid, plat: '4', srcappid: KUGOU_SRC_APPID, uuid,
          }, true, bodyStr);
          const res = await coda.net.fetch('https://login-user.kugou.com/v2/send_mobile_code?' + q, {
            method: 'POST', cookies: false, headers: { 'User-Agent': UA, 'Content-Type': 'application/json' }, body: bodyStr, timeout: 10000,
          });
          const data = await res.json();
          checkSmsResponse(res, data, '发送验证码');
          if (smsSession !== previous) throw new Error('登录状态已变更，请重新获取验证码');
          smsSession = { phone: clean, uuid, mid, dfid, expires: Date.now() + 10 * 60 * 1000 };
          return { ok: true, message: '酷狗短信验证码已发送，请注意查收' };
        },
        async smsLogin(params) {
          const clean = domesticMobile(params);
          const code = String((params && params.code) || '').trim();
          if (!/^\d{4,6}$/.test(code)) throw new Error('请输入 4–6 位数字验证码');
          const session = smsSession;
          if (!session || session.phone !== clean || Date.now() >= session.expires) {
            throw new Error('请先为当前手机号重新获取验证码');
          }
          const { mid, dfid, uuid } = session;
          const bodyStr = JSON.stringify({ mobile: clean, code, plat: 4, support_multi: 1 });
          const q = buildSignedQuery({
            appid: KUGOU_ANDROID_APPID, clienttime: String(Math.floor(Date.now() / 1000)),
            clientver: KUGOU_ANDROID_VER, dfid, mid, plat: '4', srcappid: KUGOU_SRC_APPID, uuid,
          }, true, bodyStr);
          const res = await coda.net.fetch('https://login-user.kugou.com/v7/login_by_verifycode?' + q, {
            method: 'POST', cookies: false, headers: { 'User-Agent': UA, 'Content-Type': 'application/json' }, body: bodyStr, timeout: 10000,
          });
          const setCookies = collectSetCookies(res);
          const data = await res.json();
          checkSmsResponse(res, data, '验证码登录');
          if (smsSession !== session) throw new Error('登录状态已变更，请重新获取验证码');
          const inner = data.data || {};
          const token = String(inner.token || '').trim();
          const uid = inner.userid !== undefined && inner.userid !== null ? String(inner.userid).trim() : '';
          const nick = String(inner.nickname || '').trim();
          const pic = normalizeUrl(inner.pic || '');
          const parts = [];
          if (token) { parts.push('token=' + token); parts.push('t=' + token); }
          if (uid) { parts.push('userid=' + uid); parts.push('KugooID=' + uid); }
          if (inner.vip_token) parts.push('vip_token=' + String(inner.vip_token).trim());
          if (Number(inner.vip_type || 0) > 0) parts.push('vip_type=' + String(inner.vip_type));
          parts.push('KUGOU_API_MID=' + mid, 'dfid=' + dfid);
          if (nick) parts.push('coda_kg_nick=' + encodeURIComponent(nick));
          if (pic) parts.push('coda_kg_avatar=' + encodeURIComponent(pic));
          if (setCookies) parts.push(setCookies);
          parts.push('coda_kg_appid=' + KUGOU_ANDROID_APPID);
          const cookie = requireSession(parts.join('; '));
          smsSession = null;
          savedCookie = cookie;
          vipCache = null;
          clearLibraryCache();
          return { ok: true, nickname: nick || '酷狗听友', avatarUrl: pic || null, credentials: { cookie } };
        },
        validate(creds) {
          const auth = getAuthPair(String(creds?.cookie || ''));
          return Boolean(auth.uid && auth.token);
        },
        restoreSession(creds) {
          smsSession = null;
          const cookie = String(creds?.cookie || '').trim();
          const auth = getAuthPair(cookie);
          savedCookie = auth.uid && auth.token ? cookie : '';
          incompleteSession = Boolean(cookie && !savedCookie);
          vipCache = null;
          clearLibraryCache();
          return Boolean(savedCookie);
        },
        async getProfile(creds) {
          const ck = String(creds?.cookie ?? savedCookie).trim();
          const auth = getAuthPair(ck);
          const { uid, token } = auth;
          if (!uid || !token) return null;
          const info = await fetchVipInfo(ck, auth);
          if (info.authRejected) return null;
          let nick = '';
          try { nick = decodeURIComponent(getCookieVal(ck, 'coda_kg_nick')); } catch (_e) {}
          let av = '';
          try { av = decodeURIComponent(getCookieVal(ck, 'coda_kg_avatar')); } catch (_e) {}
          return { id: uid, userId: uid, isVip: info.isVip ?? undefined, nickname: nick || '酷狗用户 ' + uid, avatarUrl: av.startsWith('http') ? av : '' };
        },
        async getMembership(creds) {
          const ck = String(creds?.cookie ?? savedCookie).trim();
          if (!ck) return null;
          const info = await fetchVipInfo(ck);
          // Bridge 会将成功返回的 null 记为已查询。临时错误允许同会话重试。
          if (info.isVip == null) throw new Error('酷狗会员状态暂时无法确认');
          if (!info.isVip) return null;
          return { isVip: true, label: info.vipType >= 6 ? '酷狗 SVIP' : '酷狗 VIP' };
        },
        logout() {
          smsSession = null;
          incompleteSession = false;
          savedCookie = '';
          vipCache = null;
          clearLibraryCache();
        },
      },
      'library@1': {
        async getUserPlaylists() {
          const auth = getAuthPair();
          if (!auth.uid || !auth.token) return [];
          const playlists = [];
          const bodyStr = JSON.stringify({ userid: auth.uid, token: auth.token, total_ver: 979, type: 2, page: 1, pagesize: 80 });
          const fetchAndroidList = async () => {
            const clienttime = String(Math.floor(Date.now() / 1000));
            const q = buildSignedQuery({
              appid: KUGOU_ANDROID_APPID, clienttime, clientver: KUGOU_PRIV_VER,
              dfid: auth.dfid, mid: auth.mid, plat: '1', token: auth.token, userid: auth.uid, uuid: '-',
            }, true, bodyStr);
            const res = await coda.net.fetch('https://gateway.kugou.com/v7/get_all_list?' + q, {
              method: 'POST', cookies: false, body: bodyStr, timeout: 10000,
              headers: buildAndroidHeaders(auth, clienttime, { 'Content-Type': 'application/json', 'x-router': 'cloudlist.service.kugou.com', 'kg-tid': '36' }),
            });
            return await res.json();
          };
          const fetchWebList = async () => {
            const q = buildSignedQuery({
              appid: KUGOU_APPID, clienttime: String(Date.now()), clientver: KUGOU_CLIENT_VER,
              dfid: auth.dfid || '-', mid: auth.mid, uuid: auth.mid, platid: '4', srcappid: KUGOU_SRC_APPID, token: auth.token, userid: auth.uid,
            }, false, bodyStr);
            const res = await coda.net.fetch('https://gateway.kugou.com/v7/get_all_list?' + q, {
              method: 'POST', cookies: false, body: bodyStr, timeout: 10000,
              headers: { 'User-Agent': UA, 'Content-Type': 'application/json', 'x-router': 'cloudlist.service.kugou.com', 'kg-tid': '36' },
            });
            return await res.json();
          };
          const request = auth.appScope === KUGOU_ANDROID_APPID ? fetchAndroidList : fetchWebList;
          let data = await request().catch(() => null);
          if (!auth.appScope && !Array.isArray(data && data.data && data.data.info)) {
            data = await fetchAndroidList().catch(() => null);
          }
          const list = data && data.data && data.data.info;
          if (!Array.isArray(list)) throw new Error('歌单列表加载失败');
          list.forEach((it) => {
            const gid = String(it.global_collection_id || '').trim();
            const name = String(it.name || '').trim();
            const count = Number(it.count || 0) || 0;
            if (!gid || !name) return;
            if (count === 0 && name === '默认收藏') return;
            const listId = Number(it.listid || 0) || 0;
            if (listId > 0) collectionListIdMap.set(gid, listId);
            const isSubscribed = Number(it.source || 1) === 2;
            playlists.push({
              id: gid, sourceId: 'kugou', sourceName: '酷狗音乐', name,
              coverUrl: formatKugouImg(it.pic || '', 400),
              trackCount: count,
              creatorName: String(it.list_create_username || ''),
              groupId: isSubscribed ? 'kugou:subscribed' : 'kugou:created',
              groupName: isSubscribed ? '收藏的歌单' : '创建的歌单',
              groupOrder: isSubscribed ? 20 : 10,
              isSubscribed,
            });
          });
          return playlists;
        },
        async getUserLibrary() {
          const playlists = await library.getUserPlaylists();
          const liked = playlists.find((pl) => !pl.isSubscribed && /^我喜欢(的音乐|的歌曲)?$/.test(pl.name))
            || playlists.find((pl) => !pl.isSubscribed && pl.name.includes('喜欢'));
          const likedSongs = liked ? await getCloudPlaylistTracks(liked.id, liked.trackCount) : [];
          return { sourceId: 'kugou', playlists, playlistGroups: summarizeGroups(playlists), likedSongs, albums: [], artists: [], recentSongs: [] };
        },
        async getLikedSongsPage(offset, limit, refresh) {
          const off = Math.max(0, Number(offset) || 0);
          const lim = Math.min(Math.max(Number(limit) || 50, 1), 200);
          if (refresh === true || !likedCollectionMeta || likedCollectionMeta.expiresAt <= Date.now()) {
            const playlists = await library.getUserPlaylists();
            const liked = playlists.find((pl) => !pl.isSubscribed && /^我喜欢(的音乐|的歌曲)?$/.test(pl.name))
              || playlists.find((pl) => !pl.isSubscribed && pl.name.includes('喜欢'));
            if (!liked || !liked.id) return { items: [], total: 0, offset: off, limit: lim, nextOffset: off, hasMore: false };
            likedCollectionMeta = {
              id: liked.id,
              listId: collectionListIdMap.get(liked.id) || 0,
              trackCount: liked.trackCount,
              expiresAt: Date.now() + 180000,
            };
          }
          const page = await fetchCloudPlaylistPage(likedCollectionMeta.id, off, lim, likedCollectionMeta.trackCount);
          return {
            items: page.items,
            total: page.total,
            offset: page.offset,
            limit: page.limit,
            nextOffset: page.nextOffset,
            hasMore: page.hasMore,
          };
        },
        async getLikedSongs() { return (await library.getUserLibrary()).likedSongs; },
        async setLiked(song, liked) {
          const auth = getAuthPair();
          if (!auth.uid || !auth.token) {
            throw new Error('请先登录酷狗音乐账号后再同步喜欢状态');
          }
          const hash = (typeof song === 'string' ? song : String((song && song.id) || '')).trim().toLowerCase();
          if (!hash) throw new Error('缺少有效的酷狗音频 Hash');
          if (!likedCollectionMeta || likedCollectionMeta.expiresAt <= Date.now() || !likedCollectionMeta.listId) {
            const playlists = await library.getUserPlaylists();
            const likedPl = playlists.find((pl) => !pl.isSubscribed && /^我喜欢(的音乐|的歌曲)?$/.test(pl.name))
              || playlists.find((pl) => !pl.isSubscribed && pl.name.includes('喜欢'));
            if (!likedPl || !likedPl.id) {
              throw new Error('未找到酷狗「我喜欢」云端歌单');
            }
            likedCollectionMeta = {
              id: likedPl.id,
              listId: collectionListIdMap.get(likedPl.id) || 0,
              trackCount: likedPl.trackCount,
              expiresAt: Date.now() + 180000,
            };
          }
          const listId = likedCollectionMeta.listId;
          if (!listId) {
            throw new Error('酷狗「我喜欢」歌单缺少 listid，暂无法写入云端收藏');
          }
          const wantLiked = Boolean(liked);
          const clienttime = String(Math.floor(Date.now() / 1000));
          if (wantLiked) {
            const artist = song && typeof song === 'object' && Array.isArray(song.artists) && song.artists[0]
              ? String(song.artists[0]).trim() : '';
            const title = song && typeof song === 'object' && song.title ? String(song.title).trim() : '';
            const name = artist && title ? artist + ' - ' + title : (title || hash);
            const albumId = Number(numericId(song && song.albumId, song && song.album && song.album.id) || 0) || 0;
            const mixsongid = Number(numericId(song && song.data && song.data.albumAudioId) || 0) || 0;
            const timelen = Math.max(0, Math.round((Number(song && song.durationMs) || 0) / 1000));
            const bodyStr = JSON.stringify({
              userid: auth.uid,
              token: auth.token,
              listid: listId,
              list_ver: 0,
              type: 0,
              slow_upload: 1,
              scene: 'false;null',
              data: [{
                number: 1,
                name,
                hash,
                size: 0,
                sort: 0,
                timelen,
                bitrate: 0,
                album_id: albumId,
                mixsongid,
              }],
            });
            const q = buildSignedQuery({
              appid: KUGOU_ANDROID_APPID,
              clienttime,
              clientver: KUGOU_PRIV_VER,
              dfid: auth.dfid,
              last_area: 'gztx',
              last_time: clienttime,
              mid: auth.mid,
              token: auth.token,
              userid: auth.uid,
              uuid: '-',
            }, true, bodyStr);
            const res = await coda.net.fetch('https://gateway.kugou.com/cloudlist.service/v6/add_song?' + q, {
              method: 'POST',
              cookies: false,
              body: bodyStr,
              headers: buildAndroidHeaders(auth, clienttime, { 'Content-Type': 'application/json' }),
              timeout: 10000,
            });
            const payload = await readPlaybackReply(res);
            if (!payload) throw new Error('酷狗音乐登录状态已失效，请重新登录');
            if (unsuccessful(payload)) {
              const code = responseError(payload);
              throw new Error('酷狗音乐添加喜欢失败' + (code ? '（错误码 ' + code + '）' : ''));
            }
          } else {
            let fileId = numericId(song && song.data && song.data.fileId, song && song.fileid);
            if (!fileId) {
              const tracks = await getCloudPlaylistTracks(likedCollectionMeta.id, likedCollectionMeta.trackCount);
              const matched = tracks.find((t) => t && String(t.id || '').toLowerCase() === hash);
              fileId = numericId(matched && matched.data && matched.data.fileId);
            }
            if (!fileId) {
              likedCollectionMeta = null;
              return { ok: true, liked: false };
            }
            const bodyStr = JSON.stringify({
              listid: listId,
              userid: auth.uid,
              data: [{ fileid: Number(fileId) }],
              type: 0,
              token: auth.token,
              list_ver: 0,
            });
            const q = buildSignedQuery({
              appid: KUGOU_ANDROID_APPID,
              clienttime,
              clientver: KUGOU_PRIV_VER,
              dfid: auth.dfid,
              mid: auth.mid,
              token: auth.token,
              userid: auth.uid,
              uuid: '-',
            }, true, bodyStr);
            const res = await coda.net.fetch('https://gateway.kugou.com/v4/delete_songs?' + q, {
              method: 'POST',
              cookies: false,
              body: bodyStr,
              headers: buildAndroidHeaders(auth, clienttime, {
                'Content-Type': 'application/json',
                'x-router': 'cloudlist.service.kugou.com',
              }),
              timeout: 10000,
            });
            const payload = await readPlaybackReply(res);
            if (!payload) throw new Error('酷狗音乐登录状态已失效，请重新登录');
            if (unsuccessful(payload)) {
              const code = responseError(payload);
              throw new Error('酷狗音乐取消喜欢失败' + (code ? '（错误码 ' + code + '）' : ''));
            }
          }
          likedCollectionMeta = null;
          return { ok: true, liked: wantLiked };
        },
      },
    },
  };
  // 一些宿主会脱离原对象调用能力方法，使用闭包保留资料库引用。
  const library = source.capabilities['library@1'];
  coda.sources.register(source);
}

module.exports = { activate };
