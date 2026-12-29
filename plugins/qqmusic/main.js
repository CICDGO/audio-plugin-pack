// QQ 音乐全能力 .codaplugin 扩展：支持热榜/歌单/新碟、四类全搜索、歌手/专辑/歌单详情、官方登录态 VIP 音频解析、AMLL 与原生歌词、热评、QQ/微信双通道与本机快捷登录及个人歌单同步。

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';
const QQ_OAUTH_JUMP = 'https://graph.qq.com/oauth2.0/login_jump';
const QQ_OAUTH_REDIRECT = 'https://y.qq.com/portal/wx_redirect.html?login_type=1&surl=https://y.qq.com/';
const QQ_APPID = '716027609';
const QQ_3RD_AID = '100497308';
const WX_APPID = 'wx48db31d50e334801';
const LOCAL_PORTS = [4301, 4300, 4302];
const QQ_CLIENT_VERSION_CODE = 13020508;
const TRUSTED_QQ_LOGIN_HOSTS = new Set([
  'xui.ptlogin2.qq.com',
  'ssl.ptlogin2.qq.com',
  'ptlogin2.qq.com',
  'ssl.ptlogin2.graph.qq.com',
  'ptlogin2.graph.qq.com',
  'ssl.ptlogin2.y.qq.com',
  'ptlogin2.y.qq.com',
  'graph.qq.com',
  'y.qq.com',
]);
const TRUSTED_QQ_CALLBACK_HOSTS = new Set(['y.qq.com', 'graph.qq.com']);
const TRUSTED_QQ_MUSIC_HOSTS = new Set(['y.qq.com', 'u.y.qq.com', 'c.y.qq.com']);
const PTLOGIN_ONLY_COOKIES = new Set(['qrsig', 'pt_login_sig', 'clientkey', 'pt_local_tk', 'clientuin']);
// 仅声明官方未加密播放档位（严禁请求或解密加密 DRM 音频格式）。
const QQ_AUDIO_PROFILES = {
  flac: { prefix: 'F000', ext: '.flac', quality: 'lossless', bitrate: 999000 },
  mp3_320: { prefix: 'M800', ext: '.mp3', quality: 'exhigh', bitrate: 320000 },
  mp3_128: { prefix: 'M500', ext: '.mp3', quality: 'standard', bitrate: 128000 },
  m4a_96: { prefix: 'C400', ext: '.m4a', quality: 'standard', bitrate: 96000 },
};

function normalizeUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s.startsWith('//')) return 'https:' + s;
  if (s.startsWith('http://')) return 'https://' + s.slice(7);
  return s;
}

function qqCover(albumMid) {
  const m = String(albumMid || '').trim();
  return m ? 'https://y.gtimg.cn/music/photo_new/T002R500x500M000' + m + '.jpg' : '';
}

function qqSingerAvatar(singerMid) {
  const m = String(singerMid || '').trim();
  return m ? 'https://y.gtimg.cn/music/photo_new/T001R300x300M000' + m + '.jpg' : '';
}

function qqUserAvatar(uin) {
  return uin && uin !== '0' ? 'https://q1.qlogo.cn/g?b=qq&nk=' + uin + '&s=100' : '';
}

function hash33(seed, text) {
  let h = seed | 0;
  for (let i = 0; i < text.length; i++) {
    h = (h + (h << 5) + text.charCodeAt(i)) | 0;
  }
  return h & 2147483647;
}

function mergeCookies(base, extra) {
  const order = [];
  const map = {};
  const parts = String(base || '').split(';').concat(String(extra || '').split(';'));
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i].trim();
    const eq = seg.indexOf('=');
    if (eq <= 0) continue;
    const k = seg.slice(0, eq).trim();
    const v = seg.slice(eq + 1).trim();
    if (!k || !v) continue;
    if (!(k in map)) order.push(k);
    map[k] = v;
  }
  return order.map((k) => k + '=' + map[k]).join('; ');
}

function getCookieValue(cookie, name) {
  const target = name.toLowerCase();
  const parts = String(cookie || '').split(';');
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i].trim();
    const eq = seg.indexOf('=');
    if (eq > 0 && seg.slice(0, eq).trim().toLowerCase() === target) {
      const val = seg.slice(eq + 1).trim();
      if (val) return val;
    }
  }
  return '';
}

function extractUin(cookie) {
  const keys = ['uin', 'p_uin', 'musicid', 'wxuin', 'pt2gguin', 'superuin'];
  for (let i = 0; i < keys.length; i++) {
    const digits = getCookieValue(cookie, keys[i]).replace(/\D/g, '').replace(/^0+/, '');
    if (digits) return digits;
  }
  return '0';
}

function extractPtNick(cookie, uin, coda) {
  if (!uin || uin === '0') return '';
  const raw = getCookieValue(cookie, 'ptnick_' + uin);
  if (!raw) return '';
  // QQ ptlogin2 的 ptnick_<uin> 为 UTF-8 十六进制编码（如 e585ab... -> 中文昵称）
  if (coda && raw.length >= 4 && raw.length % 2 === 0 && /^[0-9a-fA-F]+$/.test(raw)) {
    try {
      const decoded = coda.codec.utf8.decode(coda.codec.hex.decode(raw)).trim();
      if (decoded) return decoded;
    } catch (_e) {}
  }
  try { return decodeURIComponent(raw).trim(); } catch (_e) { return raw.trim(); }
}

function collectSetCookies(res) {
  const arr = Array.isArray(res && res.setCookies) ? res.setCookies : [];
  const rawHdr = res && res.headers && typeof res.headers.get === 'function' ? res.headers.get('set-cookie') : '';
  const all = arr.length > 0 ? arr : (rawHdr ? [rawHdr] : []);
  const out = [];
  for (let i = 0; i < all.length; i++) {
    const first = String(all[i] || '').split(';')[0].trim();
    if (first && first.indexOf('=') > 0) out.push(first);
  }
  return out.join('; ');
}

function parseHttpsUrlParts(raw) {
  const s = String(raw || '').trim();
  if (!s || /[\x00-\x1f\x7f\s\\]/.test(s)) return null;
  const m = s.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/([^/?#]*)([^#]*)/);
  if (!m) return null;
  if (m[1].toLowerCase() !== 'https') return null;
  const authority = m[2];
  if (!authority || authority.indexOf('@') >= 0) return null;
  const colonIdx = authority.indexOf(':');
  const host = (colonIdx >= 0 ? authority.slice(0, colonIdx) : authority).toLowerCase();
  const port = colonIdx >= 0 ? authority.slice(colonIdx + 1) : '';
  if (!host || !/^[a-z0-9.-]+$/.test(host) || host.startsWith('.') || host.endsWith('.') || host.indexOf('..') >= 0) {
    return null;
  }
  if (port && port !== '443') return null;
  const pathAndQuery = m[3] || '/';
  return {
    origin: 'https://' + host,
    host,
    href: 'https://' + authority + (pathAndQuery.startsWith('/') || pathAndQuery.startsWith('?') ? pathAndQuery : '/' + pathAndQuery),
  };
}

function resolveRedirectUrl(baseUrl, loc) {
  const s = String(loc || '').trim();
  if (!s) return { ok: false, reason: 'empty', url: '', host: '' };
  if (/[\x00-\x1f\x7f\s\\]/.test(s)) return { ok: false, reason: 'invalid', url: '', host: '' };
  let candidate = '';
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s)) {
    if (!/^https:\/\//i.test(s)) {
      return { ok: false, reason: 'non_https', url: '', host: '' };
    }
    candidate = s;
  } else if (s.startsWith('//')) {
    const base = parseHttpsUrlParts(baseUrl);
    if (!base) return { ok: false, reason: 'non_https', url: '', host: '' };
    candidate = 'https:' + s;
  } else {
    const base = parseHttpsUrlParts(baseUrl);
    if (!base) return { ok: false, reason: 'non_https', url: '', host: '' };
    candidate = s.startsWith('/') ? base.origin + s : base.origin + '/' + s;
  }
  const parsed = parseHttpsUrlParts(candidate);
  if (!parsed) return { ok: false, reason: 'invalid', url: '', host: '' };
  return { ok: true, reason: '', url: parsed.href, host: parsed.host };
}

function createUnsafeRedirectError(message) {
  const err = new Error(message);
  err.code = 'UNSAFE_LOGIN_REDIRECT';
  return err;
}

function hostMatchesDomain(host, domain, hostOnly) {
  const h = String(host || '').toLowerCase();
  const d = String(domain || '').toLowerCase().replace(/^\.+/, '');
  if (!h || !d) return false;
  if (hostOnly) return h === d;
  return h === d || h.endsWith('.' + d);
}

function storeScopedCookie(jar, name, value, domain, hostOnly) {
  const key = name + '@' + (hostOnly ? '=' : '.') + domain;
  jar[key] = { name, value, domain, hostOnly };
}

function ingestSetCookiesIntoJar(jar, res, sourceHost) {
  const arr = Array.isArray(res && res.setCookies) ? res.setCookies : [];
  const rawHdr = res && res.headers && typeof res.headers.get === 'function' ? res.headers.get('set-cookie') : '';
  const all = arr.length > 0 ? arr : (rawHdr ? [rawHdr] : []);
  const src = String(sourceHost || '').toLowerCase();
  for (let i = 0; i < all.length; i++) {
    const attrs = String(all[i] || '').split(';');
    const first = (attrs[0] || '').trim();
    const eq = first.indexOf('=');
    if (eq <= 0) continue;
    const name = first.slice(0, eq).trim();
    const value = first.slice(eq + 1).trim();
    if (!name || !value) continue;
    let domainAttr = '';
    for (let j = 1; j < attrs.length; j++) {
      const seg = attrs[j].trim();
      const dEq = seg.indexOf('=');
      if (dEq > 0 && seg.slice(0, dEq).trim().toLowerCase() === 'domain') {
        domainAttr = seg.slice(dEq + 1).trim().toLowerCase().replace(/^\.+/, '');
      }
    }
    if (domainAttr && domainAttr.indexOf('.') > 0 && hostMatchesDomain(src, domainAttr, false)) {
      storeScopedCookie(jar, name, value, domainAttr, false);
    } else if (src) {
      storeScopedCookie(jar, name, value, src, true);
    }
  }
}

function cloneJar(jar) {
  const copy = Object.create(null);
  if (!jar || typeof jar !== 'object') return copy;
  const keys = Object.keys(jar);
  for (let i = 0; i < keys.length; i++) {
    const entry = jar[keys[i]];
    if (entry) copy[keys[i]] = Object.assign({}, entry);
  }
  return copy;
}

function buildCookieHeaderForHost(jar, targetHost, opts) {
  const target = String(targetHost || '').toLowerCase();
  if (!TRUSTED_QQ_LOGIN_HOSTS.has(target) && !TRUSTED_QQ_MUSIC_HOSTS.has(target)) return '';
  const excludePtlogin = Boolean(opts && opts.excludePtloginOnly);
  const matched = [];
  const keys = Object.keys(jar || {});
  for (let i = 0; i < keys.length; i++) {
    const entry = jar[keys[i]];
    if (!entry || !hostMatchesDomain(target, entry.domain, entry.hostOnly)) continue;
    if (excludePtlogin && PTLOGIN_ONLY_COOKIES.has(entry.name.toLowerCase())) continue;
    matched.push(entry);
  }
  matched.sort((a, b) => {
    if (a.hostOnly !== b.hostOnly) return a.hostOnly ? 1 : -1;
    return a.domain.length - b.domain.length;
  });
  const map = {};
  const order = [];
  for (let i = 0; i < matched.length; i++) {
    const e = matched[i];
    if (!(e.name in map)) order.push(e.name);
    map[e.name] = e.value;
  }
  return order.map((k) => k + '=' + map[k]).join('; ');
}

function extractBetween(text, startMarker, endMarker) {
  const i = text.indexOf(startMarker);
  if (i < 0) return '';
  const rest = text.slice(i + startMarker.length);
  const j = rest.indexOf(endMarker);
  return j >= 0 ? rest.slice(0, j) : '';
}

function extractQueryParam(urlStr, key) {
  const q = String(urlStr || '').split('?')[1] || '';
  const pairs = q.split('#')[0].split('&');
  for (let i = 0; i < pairs.length; i++) {
    const eq = pairs[i].indexOf('=');
    if (eq > 0 && pairs[i].slice(0, eq) === key) return pairs[i].slice(eq + 1);
  }
  return '';
}

function parsePtuiCb(raw) {
  const s = raw.indexOf('(');
  const e = raw.lastIndexOf(')');
  if (s < 0 || e <= s) return [];
  return raw.slice(s + 1, e).split(',').map((p) => p.trim().replace(/^['"]|['"]$/g, ''));
}

function maskUin(uin) {
  if (uin.length <= 5) return uin;
  return uin.slice(0, 3) + '****' + uin.slice(-2);
}

function formatCnDate(secOrMs) {
  const n = Number(secOrMs || 0) || 0;
  if (n <= 0) return '';
  const ms = n < 1e12 ? n * 1000 : n;
  const d = new Date(ms + 8 * 3600 * 1000);
  return d.getUTCFullYear() + '年' + (d.getUTCMonth() + 1) + '月' + d.getUTCDate() + '日';
}

function isHttpOk(res) {
  if (!res || typeof res !== 'object') return false;
  if (res.ok === false) return false;
  if (typeof res.status === 'number' && (res.status < 200 || res.status >= 300)) return false;
  return true;
}

async function parseJsonObject(res) {
  if (!res || typeof res !== 'object') return null;
  if (typeof res.text === 'function') {
    const raw = String((await res.text()) || '').trim();
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch (_e) {
      return null;
    }
  }
  if (typeof res.json === 'function') {
    try {
      const parsed = await res.json();
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch (_e) {
      return null;
    }
  }
  return null;
}

function normalizeTimestampMs(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return n > 1e12 ? Math.trunc(n) : Math.trunc(n * 1000);
}

function parseMusicuSong(rawItem) {
  const item = rawItem && rawItem.songInfo ? rawItem.songInfo : rawItem;
  if (!item || typeof item !== 'object') return null;
  const mid = String(item.mid || item.songmid || '').trim();
  const title = String(item.title || item.name || item.songname || '').trim();
  if (!mid || !title) return null;
  const singerList = Array.isArray(item.singer) ? item.singer : [];
  const artists = singerList.map((s) => String((s && s.name) || '').trim()).filter(Boolean);
  const firstArtistId = String((singerList[0] && (singerList[0].mid || singerList[0].id)) || '').trim();
  const albumName = String((item.album && item.album.name) || item.albumname || '');
  const albumMid = String((item.album && item.album.mid) || item.albummid || '');
  const interval = Number(item.interval || 0) || 0;
  const songId = item.id !== undefined && item.id !== null ? String(item.id) : String(item.songid || '');
  const mediaMid = String((item.file && item.file.media_mid) || item.strMediaMid || item.media_mid || '').trim();
  const extraData = {};
  if (songId) extraData.songId = songId;
  if (mediaMid && mediaMid !== mid) extraData.mediaMid = mediaMid;
  const rawLikedAt = (rawItem && (rawItem.addtime || rawItem.add_time || rawItem.fav_time || rawItem.time_add))
    || item.addtime || item.add_time || item.fav_time || item.time_add;
  const likedAt = normalizeTimestampMs(rawLikedAt);
  const track = {
    id: mid,
    sourceId: 'qqmusic',
    sourceName: 'QQ 音乐',
    title,
    artistId: firstArtistId,
    artists: artists.length > 0 ? artists : ['未知歌手'],
    album: { id: albumMid, name: albumName },
    albumId: albumMid,
    albumName,
    durationMs: interval * 1000,
    coverUrl: qqCover(albumMid),
    data: Object.keys(extraData).length > 0 ? extraData : undefined,
  };
  if (likedAt !== undefined) track.likedAt = likedAt;
  return track;
}

function summarizeGroups(playlists) {
  const map = {};
  for (let i = 0; i < playlists.length; i++) {
    const pl = playlists[i];
    const gid = pl.groupId || 'qqmusic:created';
    if (!map[gid]) {
      map[gid] = { id: gid, name: pl.groupName || '个人歌单', sourceId: 'qqmusic', sourceName: 'QQ 音乐', order: Number(pl.groupOrder || 10), count: 0 };
    }
    map[gid].count += 1;
  }
  return Object.values(map).sort((a, b) => a.order - b.order);
}

function activate(coda) {
  let savedCookie = '';
  let incompleteSession = false;
  let membershipCache = null;
  let sessionVersion = 0;

  function setSession(cookie, incomplete = false) {
    sessionVersion++;
    savedCookie = cookie;
    incompleteSession = incomplete;
    membershipCache = null;
  }

  function revokeSession(cookie, version) {
    const active = extractAuthContext(savedCookie);
    const rejected = extractAuthContext(cookie);
    if (version === sessionVersion && active.isLoggedIn && rejected.uin === active.uin
      && rejected.musicKey === active.musicKey) setSession('', true);
    throw Object.assign(new Error('QQ 音乐账号授权失效'), { code: 'login_required' });
  }
  const qrSessions = {};
  const localSessions = {};

  function randT() {
    return '0.' + String(Math.floor(Math.random() * 1e16)).padStart(16, '0');
  }

  function logWarn(msg) {
    try { if (coda.log && typeof coda.log.warn === 'function') coda.log.warn(msg); } catch (_e) {}
  }

  function extractAuthContext(ck) {
    const raw = ck !== undefined ? String(ck || '') : savedCookie;
    const uin = extractUin(raw);
    const musicKey = getCookieValue(raw, 'qqmusic_key') || getCookieValue(raw, 'qm_keyst') || getCookieValue(raw, 'musickey');
    const explicitType = getCookieValue(raw, 'tmeLoginType') || getCookieValue(raw, 'login_type') || getCookieValue(raw, 'loginType');
    let loginType = explicitType;
    if (!loginType) {
      if (getCookieValue(raw, 'wxuin') || getCookieValue(raw, 'wxopenid') || musicKey.startsWith('W_X_')) {
        loginType = '1';
      } else if (uin !== '0' || musicKey.startsWith('Q_H_L_')) {
        loginType = '2';
      } else {
        loginType = '0';
      }
    }
    return { uin, musicKey, loginType, isLoggedIn: uin !== '0' && Boolean(musicKey) };
  }

  function requireMusicAuthorization(cookie) {
    if (!extractAuthContext(cookie).isLoggedIn) {
      throw new Error('QQ 音乐未完成播放授权，请在插件中心重新扫码登录');
    }
    return cookie;
  }

  function makeSessionGuid(uin) {
    const seed = 'coda_qq_guid_' + (uin && uin !== '0' ? uin : 'guest');
    return String(coda.crypto.md5(seed, 'hex')).slice(0, 16);
  }

  function buildVkeyComm(auth, ct) {
    const comm = {
      ct: ct || 19,
      cv: QQ_CLIENT_VERSION_CODE,
      v: QQ_CLIENT_VERSION_CODE,
      format: 'json',
      platform: 'yqq.json',
      uin: auth.uin,
    };
    if (auth.uin !== '0' && auth.musicKey) {
      comm.qq = auth.uin;
      comm.authst = auth.musicKey;
      if (auth.loginType && auth.loginType !== '0') comm.tmeLoginType = auth.loginType;
    }
    return comm;
  }

  function selectQqAudioProfiles(requestedQuality, isLoggedIn) {
    const req = String(requestedQuality || '').toLowerCase();
    if (!isLoggedIn) {
      return [QQ_AUDIO_PROFILES.mp3_128, QQ_AUDIO_PROFILES.m4a_96];
    }
    if (req === 'jymaster' || req === 'hires' || req === 'lossless') {
      return [QQ_AUDIO_PROFILES.flac, QQ_AUDIO_PROFILES.mp3_320, QQ_AUDIO_PROFILES.mp3_128, QQ_AUDIO_PROFILES.m4a_96];
    }
    if (req === 'standard') {
      return [QQ_AUDIO_PROFILES.mp3_128, QQ_AUDIO_PROFILES.m4a_96];
    }
    return [QQ_AUDIO_PROFILES.mp3_320, QQ_AUDIO_PROFILES.mp3_128, QQ_AUDIO_PROFILES.m4a_96];
  }

  function isEncryptedPurl(purl, info) {
    if (info && info.ekey) return true;
    const lower = String(purl || '').toLowerCase().split('?')[0];
    return lower.endsWith('.mflac') || lower.endsWith('.mgg') || lower.endsWith('.qmcflac') || lower.endsWith('.qmc0') || lower.endsWith('.qmc3');
  }

  function buildStreamUrl(rd, purl) {
    if (String(purl).startsWith('http')) return normalizeUrl(purl);
    const rawSip = rd && Array.isArray(rd.sip) ? rd.sip.find((s) => String(s || '').startsWith('http')) : '';
    const sip = rawSip ? normalizeUrl(rawSip) : 'https://ws.stream.qqmusic.qq.com/';
    return (sip.endsWith('/') ? sip : sip + '/') + String(purl).replace(/^\/+/, '');
  }

  function matchingIds(expected, values, required = false) {
    const ids = values.filter((id) => id != null);
    return (!required || ids.length > 0) && ids.every((id) => String(id).trim() === expected);
  }

  async function resolveSongMedia(mid, knownId, cookie, timeout, replacing) {
    try {
      const { data, res } = await postMusicu({
        comm: { ct: 24, cv: 0 },
        req: { module: 'music.pf_song_detail_svr', method: 'get_song_detail_yqq', param: { song_mid: mid } },
      }, cookie, timeout);
      if (!isHttpOk(res) || Number(data?.code || 0) !== 0 || Number(data?.req?.code || 0) !== 0) return null;
      const track = data?.req?.data?.track_info;
      if (!track || !matchingIds(mid, [track.mid, track.songmid, track.song_mid], replacing)) return null;
      const songId = String(knownId || track.id || track.songid || track.songId || '').trim();
      if (songId && !matchingIds(songId, [track.id, track.songid, track.songId, track.song_id], replacing)) return null;
      const ids = [track.file?.media_mid, track.file?.mediaMid, track.strMediaMid, track.media_mid, track.mediaMid];
      const mediaMid = ids.find(Boolean);
      if (typeof mediaMid !== 'string' || !/^[a-zA-Z0-9]+$/.test(mediaMid) || !matchingIds(mediaMid, ids)) return null;
      return { mediaMid, songId };
    } catch (_e) {
      return null;
    }
  }

  function qqFileProfile(file, info) {
    // 各别名可能混用 kbps 和 bps。跳过占位值，任意两项有效码率冲突时不认定档位。
    let bitrate;
    for (const value of [info.bitrate, info.bitRate, info.br]) {
      const raw = Number(value);
      if (!Number.isFinite(raw) || raw <= 0) continue;
      const bps = raw > 5000 ? raw : raw * 1000;
      if (bitrate !== undefined && bitrate !== bps) return undefined;
      bitrate = bps;
    }
    const profiles = Object.values(QQ_AUDIO_PROFILES);
    const named = profiles.find((p) => file.startsWith(p.prefix) && file.endsWith(p.ext));
    if (named) {
      if (bitrate !== undefined && (named.quality === 'lossless' ? bitrate <= 320000 : bitrate < named.bitrate)) return undefined;
      return named;
    }
    // 普通文件名不表示低档。仅使用返回格式及实际码率，不按请求所在的批次位置推断。
    const ext = file.match(/\.[a-z0-9]+$/i)?.[0].toLowerCase();
    const format = String(info.format || '').trim().toLowerCase();
    if (format && ext && '.' + format !== ext) return undefined;
    return profiles.find((p) => p.quality !== 'lossless' && p.ext === (ext || '.' + format) && p.bitrate === bitrate);
  }

  async function requestUrlGetVkeyBatch(mid, mediaMid, profiles, auth, guid, cookie, timeout, replacement) {
    const payload = { comm: buildVkeyComm(auth, 19) };
    for (let i = 0; i < profiles.length; i++) {
      const p = profiles[i];
      payload['req_' + i] = {
        module: 'music.vkey.GetVkey',
        method: 'UrlGetVkey',
        param: {
          filename: [p.prefix + mediaMid + p.ext],
          guid,
          songmid: [mid],
          songtype: [0],
          uin: auth.uin,
          loginflag: auth.isLoggedIn ? 1 : 0,
          platform: '20',
        },
      };
    }
    const { data, res } = await postMusicu(payload, cookie, timeout);
    if (!isHttpOk(res) || Number(data?.code || 0) !== 0) throw new Error('QQ 音乐播放请求失败');
    let trialFallback = null;
    let full = null;
    let encrypted = false;
    for (let i = 0; i < profiles.length; i++) {
      const row = data && data['req_' + i];
      if (Number(row?.code || 0) !== 0) continue;
      const rd = row && row.data;
      const info = rd && Array.isArray(rd.midurlinfo) ? rd.midurlinfo[0] : null;
      const purl = String((info && (info.purl || info.wifiurl)) || '').trim();
      if (isEncryptedPurl(purl, info)) {
        encrypted = true;
        continue;
      }
      if (!purl || Number(info.result || 0) !== 0) continue;
      const isTrial = /^RS02/i.test(purl.split('/').pop() || purl);
      // 批次中的高档请求也可能返回标准文件，不能把低码率结果标成所请求的高档。
      const file = purl.split(/[?#]/)[0].split('/').pop();
      const actual = qqFileProfile(file, info);
      if (!matchingIds(mid, [info.songmid, info.song_mid, info.songMid], Boolean(replacement))) continue;
      if (replacement && !matchingIds(replacement.songId, [info.songid, info.songId, info.song_id])) continue;
      if (!matchingIds(mediaMid, [info.media_mid, info.mediaMid, info.strMediaMid])) continue;
      // 只有返回文件本身能同时证明媒体标识和档位，才能替换首轮整曲。
      if (replacement) {
        if (!actual || file !== actual.prefix + mediaMid + actual.ext
          || !matchingIds(file, [info.filename, info.fileName])) continue;
        const format = String(info.format || '').toLowerCase();
        if (format && '.' + format !== actual.ext) continue;
      }
      const item = {
        url: buildStreamUrl(rd, purl),
        quality: actual?.quality || 'standard',
        bitrate: actual?.bitrate,
        isTrial,
        resolvedBy: 'QQ 音乐',
      };
      if (!isTrial) {
        if (!full || (item.bitrate || 0) > (full.bitrate || 0)) full = item;
        if (full.bitrate === profiles[0].bitrate) break;
      } else if (!trialFallback) trialFallback = item;
    }
    return { full, trial: trialFallback, encrypted };
  }

  async function postMusicu(payload, ck, timeout) {
    const version = sessionVersion;
    const headers = { 'User-Agent': UA, Referer: 'https://y.qq.com/' };
    const effective = ck !== undefined ? ck : savedCookie;
    if (effective) headers.Cookie = effective;
    const res = await coda.net.fetch('https://u.y.qq.com/cgi-bin/musicu.fcg', {
      method: 'POST',
      cookies: false,
      headers,
      json: payload,
      timeout: timeout || 10000,
    });
    if (res.status === 401) revokeSession(effective, version);
    const data = await res.json();
    if (Number(data?.code) === 401 || Object.keys(payload).some((k) => /^req(_\d+)?$/.test(k)
      && (Number(data?.[k]?.code) === 401 || Number(data?.[k]?.data?.midurlinfo?.[0]?.result) === 401))) {
      revokeSession(effective, version);
    }
    return { data, setCookies: collectSetCookies(res), res };
  }

  async function followCheckSig(startUrl, jar) {
    const first = resolveRedirectUrl('', startUrl);
    if (!first.ok) {
      logWarn('QQ 登录回调地址被拒绝 (' + first.reason + ')');
      throw createUnsafeRedirectError(first.reason === 'non_https'
        ? 'QQ 登录回调地址仅支持 HTTPS，已拒绝不安全跳转'
        : 'QQ 登录回调地址无效，已拒绝跳转');
    }
    if (!TRUSTED_QQ_LOGIN_HOSTS.has(first.host)) {
      logWarn('QQ 登录回调目标不在受信任域名白名单内');
      throw createUnsafeRedirectError('QQ 登录回调地址不在受信任域名白名单内，已拒绝跳转');
    }

    const activeJar = jar || Object.create(null);
    let url = first.url;
    let currentHost = first.host;
    for (let i = 0; i < 8; i++) {
      const headers = { 'User-Agent': UA, Referer: 'https://xui.ptlogin2.qq.com/' };
      const hopCookie = buildCookieHeaderForHost(activeJar, currentHost);
      if (hopCookie) headers.Cookie = hopCookie;
      let res;
      try {
        res = await coda.net.fetch(url, { method: 'GET', cookies: false, redirect: 'manual', headers, timeout: 10000 });
      } catch (err) {
        const errMsg = String((err && err.message) || '');
        const reason = errMsg.indexOf('host-denied') >= 0 ? 'host-denied' : String((err && err.code) || '');
        logWarn('QQ 授权重定向中断' + (reason ? ' (' + reason + ')' : ''));
        break;
      }
      ingestSetCookiesIntoJar(activeJar, res, currentHost);
      const rawLoc = String((res && res.headers && typeof res.headers.get === 'function' ? res.headers.get('location') : '') || '').trim();
      if (!rawLoc) break;
      const next = resolveRedirectUrl(url, rawLoc);
      if (!next.ok) {
        logWarn('QQ 授权重定向地址被拒绝 (' + next.reason + ')');
        throw createUnsafeRedirectError(next.reason === 'non_https'
          ? 'QQ 登录重定向地址仅支持 HTTPS，已拒绝不安全跳转'
          : 'QQ 登录重定向地址无效，已拒绝跳转');
      }
      if (!TRUSTED_QQ_LOGIN_HOSTS.has(next.host)) {
        logWarn('QQ 授权重定向目标不在受信任域名白名单内');
        throw createUnsafeRedirectError('QQ 登录重定向目标不在受信任域名白名单内，已拒绝跳转');
      }
      url = next.url;
      currentHost = next.host;
    }
    return activeJar;
  }

  function extractMusicId(d) {
    if (!d || typeof d !== 'object') return '';
    if (d.musicid !== undefined && d.musicid !== null && Number(d.musicid) > 0) {
      return String(d.musicid).trim();
    }
    const strId = String(d.str_musicid || '').replace(/\D/g, '').replace(/^0+/, '');
    return strId || '';
  }

  async function exchangeQqOauth(jar) {
    const graphCookies = buildCookieHeaderForHost(jar, 'graph.qq.com', { excludePtloginOnly: true });
    const pSkey = getCookieValue(graphCookies, 'p_skey') || getCookieValue(graphCookies, 'skey');
    if (!pSkey) return false;
    const gtk = hash33(5381, pSkey);
    const res = await coda.net.fetch('https://graph.qq.com/oauth2.0/authorize', {
      method: 'POST',
      cookies: false,
      redirect: 'manual',
      headers: { 'User-Agent': UA, Referer: 'https://graph.qq.com/oauth2.0/show', Cookie: graphCookies },
      form: {
        response_type: 'code',
        client_id: QQ_3RD_AID,
        redirect_uri: QQ_OAUTH_REDIRECT,
        scope: 'get_user_info',
        state: 'state',
        switch: '',
        from_ptlogin: '1',
        src: '1',
        update_auth: '1',
        openapi: '80901010_1030',
        g_tk: String(gtk),
        auth_time: String(Date.now()),
        ui: String(coda.crypto.uuid()).toUpperCase(),
      },
      timeout: 10000,
    });
    ingestSetCookiesIntoJar(jar, res, 'graph.qq.com');
    const rawLoc = String((res && res.headers && typeof res.headers.get === 'function' ? res.headers.get('location') : '') || '').trim();
    if (!rawLoc) return false;
    const redir = resolveRedirectUrl('https://graph.qq.com/oauth2.0/authorize', rawLoc);
    if (!redir.ok || !TRUSTED_QQ_CALLBACK_HOSTS.has(redir.host)) {
      logWarn('QQ OAuth 回调地址不安全或不受信任');
      throw createUnsafeRedirectError(redir.reason === 'non_https'
        ? 'QQ 授权回调地址仅支持 HTTPS，已拒绝不安全跳转'
        : 'QQ 授权回调地址不在受信任域名白名单内，已拒绝跳转');
    }
    const code = extractQueryParam(redir.url, 'code');
    if (!code) return false;
    const musicuCookies = buildCookieHeaderForHost(jar, 'u.y.qq.com', { excludePtloginOnly: true });
    const { data, res: musicuRes } = await postMusicu({
      comm: { g_tk: gtk, platform: 'yqq', ct: 24, cv: 0 },
      req: { module: 'QQConnectLogin.LoginServer', method: 'QQLogin', param: { code } },
    }, musicuCookies);
    if (data && data.req && Number(data.req.code) !== 0) {
      logWarn('QQ OAuth 登录交换失败 (code=' + data.req.code + ')');
    }
    ingestSetCookiesIntoJar(jar, musicuRes, 'u.y.qq.com');
    const d = data && data.req && data.req.data;
    if (d) {
      const musicId = extractMusicId(d);
      if (d.musickey) {
        storeScopedCookie(jar, 'qqmusic_key', String(d.musickey), 'y.qq.com', false);
        storeScopedCookie(jar, 'qm_keyst', String(d.musickey), 'y.qq.com', false);
      }
      if (musicId) storeScopedCookie(jar, 'uin', musicId, 'y.qq.com', false);
      storeScopedCookie(jar, 'tmeLoginType', '2', 'y.qq.com', false);
    }
    return true;
  }

  // 同一关键词的单曲、歌手和专辑共用一份公开建议，只在插件实例内短时复用最近一次成功结果。
  let lastSuggestions = null;
  async function searchSuggestions(keyword, timeout) {
    const key = String(keyword || '');
    if (lastSuggestions && lastSuggestions.key === key && Date.now() < lastSuggestions.expires) {
      return lastSuggestions.data;
    }
    if (timeout <= 0) return {};
    try {
      const res = await coda.net.fetch('https://c.y.qq.com/splcloud/fcgi-bin/smartbox_new.fcg?key=' + encodeURIComponent(key) + '&format=json', {
        cookies: false, headers: { 'User-Agent': UA, Referer: 'https://y.qq.com/' }, timeout,
      });
      const result = await res.json();
      const data = result && result.data;
      if (!data) return {};
      if (['song', 'singer', 'album'].some((k) => Array.isArray(data[k]?.itemlist) && data[k].itemlist.length)) {
        lastSuggestions = { key, data, expires: Date.now() + 15000 };
      }
      return data;
    } catch (_e) { return {}; }
  }

  async function searchSongs(keyword, limit, offset) {
    const ps = Math.min(Math.max(Number(limit) || 20, 1), 30);
    const pn = Math.floor((Number(offset) || 0) / ps) + 1;
    const headers = { 'User-Agent': UA, Referer: 'https://y.qq.com/' };
    if (savedCookie) headers.Cookie = savedCookie;
    const qs = '?p=' + pn + '&n=' + ps + '&w=' + encodeURIComponent(String(keyword || '')) + '&format=json&cr=1&g_tk=5381&new_json=1';
    const deadline = Date.now() + 2750;
    async function catalog(url, timeout) {
      if (timeout <= 0) return [];
      try {
        const res = await coda.net.fetch(url + qs, { cookies: false, headers, timeout });
        const data = await res.json();
        return (data?.data?.song?.list || []).map(parseMusicuSong).filter(Boolean);
      } catch (_e) { return []; }
    }
    // 只在首选未命中时请求备用数据。先发首屏建议，避免同步宿主在备用目录上耗尽剩余时间。
    let items = await catalog('https://shc.y.qq.com/soso/fcgi-bin/client_search_cp', pn === 1 ? 800 : 1150);
    if (!items.length) {
      const hints = pn === 1 ? searchSuggestions(keyword, deadline - Date.now()) : null;
      const remaining = deadline - Date.now();
      const backup = remaining >= 1000
        ? catalog('https://c.y.qq.com/soso/fcgi-bin/client_search_cp', Math.min(1150, remaining)) : [];
      const [full, data] = await Promise.all([backup, hints]);
      items = full;
      if (!items.length && Array.isArray(data?.song?.itemlist)) {
        items = data.song.itemlist.filter(Boolean).map((row) => ({
          id: String(row.mid || ''), sourceId: 'qqmusic', sourceName: 'QQ 音乐',
          title: String(row.name || '').trim(), artists: [String(row.singer || '未知歌手')],
          album: { name: 'QQ 音乐' }, albumName: 'QQ 音乐', durationMs: 0, coverUrl: '',
          data: row.id ? { songId: String(row.id) } : undefined,
        })).filter((x) => x.id && x.title).slice(0, ps);
      }
    }
    return { items, total: items.length, hasMore: false };
  }

  async function searchArtists(keyword, limit) {
    const lim = Math.min(Math.max(Number(limit) || 12, 1), 20);
    const seen = {};
    const items = [];
    try {
      const data = await searchSuggestions(keyword, 4500);
      const arr = data?.singer?.itemlist || [];
      arr.forEach((row) => {
        const mid = String(row.mid || '').trim();
        const name = String(row.name || row.singer || '').trim();
        if (!mid || !name || seen[mid]) return;
        seen[mid] = true;
        const rawPic = normalizeUrl(row.pic || '').replace('T001R150x150', 'T001R300x300');
        const pic = rawPic || qqSingerAvatar(mid);
        items.push({ id: mid, sourceId: 'qqmusic', sourceName: 'QQ 音乐', name, avatarUrl: pic, coverUrl: pic });
      });
    } catch (_e) {}
    // 仅当 smartbox 无歌手命中时才回退搜歌提取，避免无谓的二次串行网络请求
    if (items.length === 0) {
      try {
        const songsRes = await searchSongs(keyword, 15, 0);
        (songsRes.items || []).forEach((s) => {
          const mid = String(s.artistId || '').trim();
          const name = String((s.artists && s.artists[0]) || '').trim();
          if (!mid || !name || seen[mid] || items.length >= lim) return;
          seen[mid] = true;
          const pic = qqSingerAvatar(mid);
          items.push({ id: mid, sourceId: 'qqmusic', sourceName: 'QQ 音乐', name, avatarUrl: pic, coverUrl: pic });
        });
      } catch (_e) {}
    }
    return { items: items.slice(0, lim), total: items.length, hasMore: false };
  }

  async function searchAlbums(keyword, limit, offset) {
    const ps = Math.min(Math.max(Number(limit) || 15, 1), 25);
    const pn = Math.floor((Number(offset) || 0) / ps) + 1;
    const deadline = Date.now() + 2750;
    let list = [];
    try {
      const res = await coda.net.fetch('https://shc.y.qq.com/soso/fcgi-bin/client_search_cp?t=8&p=' + pn + '&n=' + ps + '&w=' + encodeURIComponent(String(keyword || '')) + '&format=json&cr=1&g_tk=5381', {
        cookies: false, headers: { 'User-Agent': UA, Referer: 'https://y.qq.com/' }, timeout: pn === 1 ? 1000 : 4500,
      });
      const data = await res.json();
      if (Array.isArray(data?.data?.album?.list)) list = data.data.album.list;
    } catch (_e) {}
    if (pn === 1 && !list.length) {
      const data = await searchSuggestions(keyword, deadline - Date.now());
      if (Array.isArray(data?.album?.itemlist)) list = data.album.itemlist;
    }
    const items = list.filter(Boolean).map((al) => {
      const mid = String(al.albumMID || al.mid || '').trim();
      const name = String(al.albumName || al.name || '').trim();
      if (!mid || !name) return null;
      const artistName = String(al.singerName || al.singer || '未知歌手').trim();
      const cover = normalizeUrl(al.albumPic || al.pic || '') || qqCover(mid);
      return {
        id: mid, sourceId: 'qqmusic', sourceName: 'QQ 音乐', title: name, name,
        artistId: String(al.singerMID || ''), artistName, artists: [artistName],
        coverUrl: cover, publishDate: String(al.publicTime || ''), trackCount: Number(al.song_count || 0) || 0,
      };
    }).filter(Boolean).slice(0, ps);
    return { items, total: items.length, hasMore: false };
  }

  async function searchPlaylists(keyword, limit, offset) {
    const ps = Math.min(Math.max(Number(limit) || 15, 1), 25);
    const pn = Math.floor((Number(offset) || 0) / ps);
    try {
      const res = await coda.net.fetch('https://c.y.qq.com/soso/fcgi-bin/client_music_search_songlist?page_no=' + pn + '&num_per_page=' + ps + '&query=' + encodeURIComponent(String(keyword || '')) + '&format=json&remoteplace=txt.yqq.playlist', {
        cookies: false, headers: { 'User-Agent': UA, Referer: 'https://y.qq.com/' }, timeout: 9000,
      });
      const data = await res.json();
      const list = (data && data.data && data.data.list) || [];
      const items = list.map((pl) => {
        const id = String(pl.dissid || '').trim();
        const name = String(pl.dissname || '').trim();
        if (!id || !name) return null;
        return {
          id, sourceId: 'qqmusic', sourceName: 'QQ 音乐', name, title: name,
          coverUrl: normalizeUrl(pl.imgurl || ''),
          creatorName: String((pl.creator && pl.creator.name) || ''),
          trackCount: Number(pl.song_count || 0) || 0,
          playCount: Number(pl.listennum || 0) || 0,
        };
      }).filter(Boolean);
      return { items, total: items.length, hasMore: false };
    } catch (_e) { return { items: [], total: 0, hasMore: false }; }
  }

  async function fetchDissPage(id, offset, limit) {
    const uin = extractUin(savedCookie);
    const off = Math.max(0, Number(offset) || 0);
    const lim = Math.min(Math.max(Number(limit) || 50, 1), 200);
    let param;
    if (id === 'qqmusic:fav:201') {
      if (uin === '0') return null;
      param = { disstid: 0, dirid: 201, uin: Number(uin), userinfo: 1, tag: 1, song_begin: off, song_num: lim };
    } else {
      const disstid = Number(id);
      if (!Number.isFinite(disstid) || disstid <= 0) return null;
      param = { disstid, userinfo: 1, tag: 1, song_begin: off, song_num: lim };
    }
    const { data } = await postMusicu({
      comm: { ct: 24, cv: 0, uin },
      req: { module: 'music.srfDissInfo.aiDissInfo', method: 'uniform_get_Dissinfo', param },
    });
    const node = data && data.req && data.req.data;
    if (!node) return null;
    const dir = node.dirinfo || {};
    const tracks = (node.songlist || []).map(parseMusicuSong).filter(Boolean);
    const total = Math.max(Number(dir.songnum || 0) || 0, off + tracks.length);
    const nextOffset = off + tracks.length;
    return {
      id, sourceId: 'qqmusic', sourceName: 'QQ 音乐',
      name: String(dir.title || (id === 'qqmusic:fav:201' ? '我喜欢' : 'QQ 音乐歌单')),
      coverUrl: normalizeUrl(dir.picurl || (tracks[0] && tracks[0].coverUrl) || ''),
      description: String(dir.desc || ''),
      trackCount: total, total, offset: off, limit: lim, nextOffset,
      hasMore: tracks.length > 0 && nextOffset < total,
      items: tracks, tracks, songs: tracks,
    };
  }

  async function getPlaylistDetail(entity, summaryOnly) {
    const id = typeof entity === 'string' ? entity : String((entity && entity.id) || '').trim();
    if (!id) return null;
    return fetchDissPage(id, 0, summaryOnly === true ? 1 : 120);
  }

  async function getPlaylistTracksPage(entity, offset, limit) {
    const id = typeof entity === 'string' ? entity : String((entity && entity.id) || '').trim();
    if (!id) return null;
    return fetchDissPage(id, offset, limit);
  }

  async function resolveArtistMid(entity) {
    let mid = String((entity && entity.id) || '').trim();
    const fallbackName = String((entity && entity.name) || '').trim();
    if (!mid || !/^00[0-9A-Za-z]+$/.test(mid)) {
      const q = fallbackName || mid;
      if (!q) return '';
      const hits = (await searchArtists(q, 5)).items || [];
      const best = hits.find((h) => h.name && h.name.toLowerCase() === q.toLowerCase()) || hits[0];
      if (!best) return '';
      mid = String(best.id || '').trim();
    }
    return mid;
  }

  async function getArtistDetail(entity) {
    const mid = await resolveArtistMid(entity);
    const fallbackName = String((entity && entity.name) || '').trim();
    if (!mid) return null;
    const { data } = await postMusicu({
      comm: { ct: 24, cv: 0 },
      info: { module: 'music.web_singer_info_svr', method: 'get_singer_detail_info', param: { singermid: mid, sort: 5, sin: 0, size: 1 } },
      songs: { module: 'musichall.song_list_server', method: 'GetSingerSongList', param: { singerMid: mid, order: 1, begin: 0, num: 36 } },
      albums: { module: 'music.web_singer_info_svr', method: 'get_singer_album', param: { singermid: mid, order: 'time', begin: 0, num: 24 } },
    });
    const sInfo = (data && data.info && data.info.data && data.info.data.singer_info) || {};
    const name = String(sInfo.name || fallbackName || '').trim();
    if (!name) return null;
    const hotSongs = (((data && data.songs && data.songs.data && data.songs.data.songList) || [])).map(parseMusicuSong).filter(Boolean);
    const albums = (((data && data.albums && data.albums.data && data.albums.data.list) || [])).map((al) => {
      const aMid = String(al.album_mid || al.albumMID || '').trim();
      const aName = String(al.album_name || al.albumName || '').trim();
      if (!aMid || !aName) return null;
      return {
        id: aMid, sourceId: 'qqmusic', sourceName: 'QQ 音乐', title: aName, name: aName,
        artistId: mid, artistName: name, artists: [name],
        coverUrl: qqCover(aMid), publishDate: String(al.pub_time || ''), trackCount: Number(al.song_count || 0) || 0,
      };
    }).filter(Boolean);
    const avatarUrl = qqSingerAvatar(mid);
    const briefDesc = String((data && data.info && data.info.data && data.info.data.singer_brief) || '').trim();
    return {
      id: mid, sourceId: 'qqmusic', sourceName: 'QQ 音乐', name, aliases: [],
      avatarUrl, coverUrl: avatarUrl,
      musicSize: Number((data && data.songs && data.songs.data && data.songs.data.totalNum) || hotSongs.length) || hotSongs.length,
      albumSize: Number((data && data.albums && data.albums.data && data.albums.data.total) || albums.length) || albums.length,
      briefDesc,
      artist: { id: mid, name, coverUrl: avatarUrl, description: briefDesc },
      hotSongs, songs: hotSongs, albums,
    };
  }

  async function getArtistSongs(entity, offset, limit) {
    const mid = await resolveArtistMid(entity);
    if (!mid) return null;
    const off = Math.max(0, Number(offset) || 0);
    const lim = Math.min(Math.max(Number(limit) || 50, 1), 100);
    const { data } = await postMusicu({
      comm: { ct: 24, cv: 0 },
      songs: { module: 'musichall.song_list_server', method: 'GetSingerSongList', param: { singerMid: mid, order: 1, begin: off, num: lim } },
    });
    const node = (data && data.songs && data.songs.data) || {};
    const items = (node.songList || []).map(parseMusicuSong).filter(Boolean);
    const total = Math.max(Number(node.totalNum || 0) || 0, off + items.length);
    const nextOffset = off + items.length;
    return {
      id: mid, sourceId: 'qqmusic', sourceName: 'QQ 音乐',
      items, total, offset: off, limit: lim, nextOffset,
      hasMore: items.length > 0 && nextOffset < total,
    };
  }

  async function getArtistAlbums(entity, offset, limit) {
    const mid = await resolveArtistMid(entity);
    const fallbackName = String((entity && entity.name) || '').trim();
    if (!mid) return null;
    const off = Math.max(0, Number(offset) || 0);
    const lim = Math.min(Math.max(Number(limit) || 30, 1), 60);
    const { data } = await postMusicu({
      comm: { ct: 24, cv: 0 },
      albums: { module: 'music.web_singer_info_svr', method: 'get_singer_album', param: { singermid: mid, order: 'time', begin: off, num: lim } },
    });
    const node = (data && data.albums && data.albums.data) || {};
    const items = (node.list || []).map((al) => {
      const aMid = String(al.album_mid || al.albumMID || '').trim();
      const aName = String(al.album_name || al.albumName || '').trim();
      if (!aMid || !aName) return null;
      const singerName = String(al.singer_name || fallbackName || '').trim();
      return {
        id: aMid, sourceId: 'qqmusic', sourceName: 'QQ 音乐', title: aName, name: aName,
        artistId: mid, artistName: singerName, artists: singerName ? [singerName] : [],
        coverUrl: qqCover(aMid), publishDate: String(al.pub_time || ''), trackCount: Number(al.song_count || 0) || 0,
      };
    }).filter(Boolean);
    const total = Math.max(Number(node.total || 0) || 0, off + items.length);
    const nextOffset = off + items.length;
    return {
      id: mid, sourceId: 'qqmusic', sourceName: 'QQ 音乐',
      items, total, offset: off, limit: lim, nextOffset,
      hasMore: items.length > 0 && nextOffset < total,
    };
  }

  async function getAlbumDetail(entity) {
    let mid = String((entity && entity.id) || '').trim();
    const fallbackName = String((entity && entity.name) || '').trim();
    const fallbackArtist = String((entity && entity.artist) || '').trim();
    if (!mid || !/^00[0-9A-Za-z]+$/.test(mid)) {
      const kw = fallbackName && fallbackArtist ? fallbackName + ' ' + fallbackArtist : (fallbackName || mid);
      if (!kw) return null;
      const hits = (await searchAlbums(kw, 5, 0)).items || [];
      const best = hits.find((h) => h.name && h.name.toLowerCase() === fallbackName.toLowerCase()) || hits[0];
      if (!best) return null;
      mid = best.id;
    }
    const { data } = await postMusicu({
      comm: { ct: 24, cv: 0 },
      detail: { module: 'music.musichallAlbum.AlbumInfoServer', method: 'GetAlbumDetail', param: { albumMid: mid } },
      songs: { module: 'music.musichallAlbum.AlbumSongList', method: 'GetAlbumSongList', param: { albumMid: mid, begin: 0, num: 80, order: 2 } },
    });
    const d = (data && data.detail && data.detail.data) || {};
    const basic = d.basicInfo || {};
    const title = String(basic.albumName || fallbackName || '').trim();
    if (!title) return null;
    const singer = (d.singer && Array.isArray(d.singer.singerList) && d.singer.singerList[0]) || {};
    const artistName = String(singer.name || fallbackArtist || '未知歌手').trim();
    const artistId = String(singer.mid || '');
    const coverUrl = qqCover(mid);
    const songs = (((data && data.songs && data.songs.data && data.songs.data.songList) || [])).map((row) => {
      const s = parseMusicuSong(row);
      if (s && !s.coverUrl) s.coverUrl = coverUrl;
      return s;
    }).filter(Boolean);
    const company = String((d.company && d.company.name) || '').trim();
    const description = String(basic.desc || '').trim();
    return {
      id: mid, sourceId: 'qqmusic', sourceName: 'QQ 音乐', title, name: title, coverUrl,
      artistId, artistName, artists: [artistName],
      publishDate: String(basic.publishDate || ''), company, description,
      trackCount: songs.length,
      album: { id: mid, title, coverUrl, description },
      songs, tracks: songs,
    };
  }

  function decodeQqEntities(raw) {
    const s = String(raw || '');
    if (s.indexOf('&') < 0) return s;
    return s
      .replace(/&nbsp;/gi, ' ')
      .replace(/&apos;/gi, "'")
      .replace(/&#39;/g, "'")
      .replace(/&quot;/gi, '"')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
        const cp = parseInt(hex, 16);
        return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : _;
      })
      .replace(/&#(\d+);/g, (_, dec) => {
        const cp = parseInt(dec, 10);
        return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : _;
      })
      .replace(/&amp;/gi, '&');
  }

  function isQqPureMusic(raw) {
    const lines = String(raw || '')
      .split(/\r?\n/)
      .map((l) => l.replace(/^\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\]/g, '').replace(/^\[\d+,\d+\]/, '').trim())
      .filter((l) => l && !/^\[[a-zA-Z]+:/.test(l));
    return lines.length > 0 && lines.every((l) => /^(纯音乐\s*[，,。!！\s]*请欣赏[。!！]*|此歌曲为没有填词的纯音乐.*|没有填词的纯音乐.*)$/.test(l));
  }

  // QQ 音乐 QRC 歌词专用改良 3DES 解密器（纯 JS 干净室实现，配合宿主 coda.codec.zlib.inflate 解压）
  const QRC_SBOX = [
    [14,4,13,1,2,15,11,8,3,10,6,12,5,9,0,7,0,15,7,4,14,2,13,1,10,6,12,11,9,5,3,8,4,1,14,8,13,6,2,11,15,12,9,7,3,10,5,0,15,12,8,2,4,9,1,7,5,11,3,14,10,0,6,13],
    [15,1,8,14,6,11,3,4,9,7,2,13,12,0,5,10,3,13,4,7,15,2,8,15,12,0,1,10,6,9,11,5,0,14,7,11,10,4,13,1,5,8,12,6,9,3,2,15,13,8,10,1,3,15,4,2,11,6,7,12,0,5,14,9],
    [10,0,9,14,6,3,15,5,1,13,12,7,11,4,2,8,13,7,0,9,3,4,6,10,2,8,5,14,12,11,15,1,13,6,4,9,8,15,3,0,11,1,2,12,5,10,14,7,1,10,13,0,6,9,8,7,4,15,14,3,11,5,2,12],
    [7,13,14,3,0,6,9,10,1,2,8,5,11,12,4,15,13,8,11,5,6,15,0,3,4,7,2,12,1,10,14,9,10,6,9,0,12,11,7,13,15,1,3,14,5,2,8,4,3,15,0,6,10,10,13,8,9,4,5,11,12,7,2,14],
    [2,12,4,1,7,10,11,6,8,5,3,15,13,0,14,9,14,11,2,12,4,7,13,1,5,0,15,10,3,9,8,6,4,2,1,11,10,13,7,8,15,9,12,5,6,3,0,14,11,8,12,7,1,14,2,13,6,15,0,9,10,4,5,3],
    [12,1,10,15,9,2,6,8,0,13,3,4,14,7,5,11,10,15,4,2,7,12,9,5,6,1,13,14,0,11,3,8,9,14,15,5,2,8,12,3,7,0,4,10,1,13,11,6,4,3,2,12,9,5,15,10,11,14,1,7,6,0,8,13],
    [4,11,2,14,15,0,8,13,3,12,9,7,5,10,6,1,13,0,11,7,4,9,1,10,14,3,5,12,2,15,8,6,1,4,11,13,12,3,7,14,10,15,6,8,0,5,9,2,6,11,13,8,1,4,10,7,9,5,0,15,14,2,3,12],
    [13,2,8,4,6,15,11,1,10,9,3,14,5,0,12,7,1,15,13,8,10,3,7,4,12,5,6,11,0,14,9,2,7,11,4,1,9,12,14,2,0,6,10,13,15,3,5,8,2,1,14,7,4,10,8,13,15,12,9,0,3,5,6,11],
  ];
  const QRC_SHIFT = [1,1,2,2,2,2,2,2,1,2,2,2,2,2,2,1];
  const QRC_PERM_C = [56,48,40,32,24,16,8,0,57,49,41,33,25,17,9,1,58,50,42,34,26,18,10,2,59,51,43,35];
  const QRC_PERM_D = [62,54,46,38,30,22,14,6,61,53,45,37,29,21,13,5,60,52,44,36,28,20,12,4,27,19,11,3];
  const QRC_KEY_COMP = [13,16,10,23,0,4,2,27,14,5,20,9,22,18,11,3,25,7,15,6,26,19,12,1,40,51,30,36,46,54,29,39,50,44,32,47,43,48,38,55,33,52,45,41,49,35,28,31];
  let cachedQrcSchedule = null;

  function qrcBitnum(a, b, c) {
    return (((a[((b >> 5) << 2) + 3 - ((b & 31) >> 3)] >>> (7 - (b & 7))) & 1) << c) >>> 0;
  }
  function qrcBitIntr(a, b, c) {
    return (((a >>> (31 - b)) & 1) << c) & 0xff;
  }
  function qrcBitIntl(a, b, c) {
    return (((a << b) & 0x80000000) >>> c) >>> 0;
  }
  function qrcSboxBit(a) {
    return (a & 0x20) | ((a & 0x1f) >>> 1) | ((a & 0x01) << 4);
  }
  function qrcKeySchedule(key, outSched, isDecrypt) {
    let C = 0;
    let D = 0;
    for (let i = 0, j = 31; i < 28; i++, j--) C = (C | qrcBitnum(key, QRC_PERM_C[i], j)) >>> 0;
    for (let i = 0, j = 31; i < 28; i++, j--) D = (D | qrcBitnum(key, QRC_PERM_D[i], j)) >>> 0;
    for (let i = 0; i < 16; i++) {
      const sh = QRC_SHIFT[i];
      C = (((C << sh) | (C >>> (28 - sh))) & 0xfffffff0) >>> 0;
      D = (((D << sh) | (D >>> (28 - sh))) & 0xfffffff0) >>> 0;
      const toGen = isDecrypt ? (15 - i) : i;
      const row = outSched[toGen];
      for (let j = 0; j < 6; j++) row[j] = 0;
      for (let j = 0; j < 24; j++) row[j >> 3] |= qrcBitIntr(C, QRC_KEY_COMP[j], 7 - (j & 7));
      for (let j = 24; j < 48; j++) row[j >> 3] |= qrcBitIntr(D, QRC_KEY_COMP[j] - 27, 7 - (j & 7));
    }
  }
  function getQrcDecryptSchedule() {
    if (cachedQrcSchedule) return cachedQrcSchedule;
    const keyBytes = coda.codec.utf8.encode('!@#)(*$%123ZXC!@!@#)(NHL');
    const sched = [0, 1, 2].map(() => Array.from({ length: 16 }, () => new Uint8Array(6)));
    qrcKeySchedule(keyBytes.subarray(0, 8), sched[2], true);
    qrcKeySchedule(keyBytes.subarray(8, 16), sched[1], false);
    qrcKeySchedule(keyBytes.subarray(16, 24), sched[0], true);
    cachedQrcSchedule = sched;
    return sched;
  }
  function qrcDesF(state, key) {
    const t1 = (
      qrcBitIntl(state, 31, 0) | ((state & 0xf0000000) >>> 1) | qrcBitIntl(state, 4, 5) |
      qrcBitIntl(state, 3, 6) | ((state & 0x0f000000) >>> 3) | qrcBitIntl(state, 8, 11) |
      qrcBitIntl(state, 7, 12) | ((state & 0x00f00000) >>> 5) | qrcBitIntl(state, 12, 17) |
      qrcBitIntl(state, 11, 18) | ((state & 0x000f0000) >>> 7) | qrcBitIntl(state, 16, 23)
    ) >>> 0;
    const t2 = (
      qrcBitIntl(state, 15, 0) | ((state & 0x0000f000) << 15) | qrcBitIntl(state, 20, 5) |
      qrcBitIntl(state, 19, 6) | ((state & 0x00000f00) << 13) | qrcBitIntl(state, 24, 11) |
      qrcBitIntl(state, 23, 12) | ((state & 0x000000f0) << 11) | qrcBitIntl(state, 28, 17) |
      qrcBitIntl(state, 27, 18) | ((state & 0x0000000f) << 9) | qrcBitIntl(state, 0, 23)
    ) >>> 0;
    const b0 = ((t1 >>> 24) & 0xff) ^ key[0];
    const b1 = ((t1 >>> 16) & 0xff) ^ key[1];
    const b2 = ((t1 >>> 8) & 0xff) ^ key[2];
    const b3 = ((t2 >>> 24) & 0xff) ^ key[3];
    const b4 = ((t2 >>> 16) & 0xff) ^ key[4];
    const b5 = ((t2 >>> 8) & 0xff) ^ key[5];
    const s = (
      (QRC_SBOX[0][qrcSboxBit(b0 >>> 2)] << 28) |
      (QRC_SBOX[1][qrcSboxBit(((b0 & 0x03) << 4) | (b1 >>> 4))] << 24) |
      (QRC_SBOX[2][qrcSboxBit(((b1 & 0x0f) << 2) | (b2 >>> 6))] << 20) |
      (QRC_SBOX[3][qrcSboxBit(b2 & 0x3f)] << 16) |
      (QRC_SBOX[4][qrcSboxBit(b3 >>> 2)] << 12) |
      (QRC_SBOX[5][qrcSboxBit(((b3 & 0x03) << 4) | (b4 >>> 4))] << 8) |
      (QRC_SBOX[6][qrcSboxBit(((b4 & 0x0f) << 2) | (b5 >>> 6))] << 4) |
      QRC_SBOX[7][qrcSboxBit(b5 & 0x3f)]
    ) >>> 0;
    return (
      qrcBitIntl(s, 15, 0) | qrcBitIntl(s, 6, 1) | qrcBitIntl(s, 19, 2) | qrcBitIntl(s, 20, 3) |
      qrcBitIntl(s, 28, 4) | qrcBitIntl(s, 11, 5) | qrcBitIntl(s, 27, 6) | qrcBitIntl(s, 16, 7) |
      qrcBitIntl(s, 0, 8) | qrcBitIntl(s, 14, 9) | qrcBitIntl(s, 22, 10) | qrcBitIntl(s, 25, 11) |
      qrcBitIntl(s, 4, 12) | qrcBitIntl(s, 17, 13) | qrcBitIntl(s, 30, 14) | qrcBitIntl(s, 9, 15) |
      qrcBitIntl(s, 1, 16) | qrcBitIntl(s, 7, 17) | qrcBitIntl(s, 23, 18) | qrcBitIntl(s, 13, 19) |
      qrcBitIntl(s, 31, 20) | qrcBitIntl(s, 26, 21) | qrcBitIntl(s, 2, 22) | qrcBitIntl(s, 8, 23) |
      qrcBitIntl(s, 18, 24) | qrcBitIntl(s, 12, 25) | qrcBitIntl(s, 29, 26) | qrcBitIntl(s, 5, 27) |
      qrcBitIntl(s, 21, 28) | qrcBitIntl(s, 10, 29) | qrcBitIntl(s, 3, 30) | qrcBitIntl(s, 24, 31)
    ) >>> 0;
  }
  function qrcDesCrypt(input, output, subkeys) {
    let s0 = (
      qrcBitnum(input,57,31)|qrcBitnum(input,49,30)|qrcBitnum(input,41,29)|qrcBitnum(input,33,28)|
      qrcBitnum(input,25,27)|qrcBitnum(input,17,26)|qrcBitnum(input,9,25)|qrcBitnum(input,1,24)|
      qrcBitnum(input,59,23)|qrcBitnum(input,51,22)|qrcBitnum(input,43,21)|qrcBitnum(input,35,20)|
      qrcBitnum(input,27,19)|qrcBitnum(input,19,18)|qrcBitnum(input,11,17)|qrcBitnum(input,3,16)|
      qrcBitnum(input,61,15)|qrcBitnum(input,53,14)|qrcBitnum(input,45,13)|qrcBitnum(input,37,12)|
      qrcBitnum(input,29,11)|qrcBitnum(input,21,10)|qrcBitnum(input,13,9)|qrcBitnum(input,5,8)|
      qrcBitnum(input,63,7)|qrcBitnum(input,55,6)|qrcBitnum(input,47,5)|qrcBitnum(input,39,4)|
      qrcBitnum(input,31,3)|qrcBitnum(input,23,2)|qrcBitnum(input,15,1)|qrcBitnum(input,7,0)
    ) >>> 0;
    let s1 = (
      qrcBitnum(input,56,31)|qrcBitnum(input,48,30)|qrcBitnum(input,40,29)|qrcBitnum(input,32,28)|
      qrcBitnum(input,24,27)|qrcBitnum(input,16,26)|qrcBitnum(input,8,25)|qrcBitnum(input,0,24)|
      qrcBitnum(input,58,23)|qrcBitnum(input,50,22)|qrcBitnum(input,42,21)|qrcBitnum(input,34,20)|
      qrcBitnum(input,26,19)|qrcBitnum(input,18,18)|qrcBitnum(input,10,17)|qrcBitnum(input,2,16)|
      qrcBitnum(input,60,15)|qrcBitnum(input,52,14)|qrcBitnum(input,44,13)|qrcBitnum(input,36,12)|
      qrcBitnum(input,28,11)|qrcBitnum(input,20,10)|qrcBitnum(input,12,9)|qrcBitnum(input,4,8)|
      qrcBitnum(input,62,7)|qrcBitnum(input,54,6)|qrcBitnum(input,46,5)|qrcBitnum(input,38,4)|
      qrcBitnum(input,30,3)|qrcBitnum(input,22,2)|qrcBitnum(input,14,1)|qrcBitnum(input,6,0)
    ) >>> 0;
    for (let r = 0; r < 15; r++) {
      const t = s1;
      s1 = (qrcDesF(s1, subkeys[r]) ^ s0) >>> 0;
      s0 = t;
    }
    s0 = (qrcDesF(s1, subkeys[15]) ^ s0) >>> 0;
    output[3] = qrcBitIntr(s1,7,7)|qrcBitIntr(s0,7,6)|qrcBitIntr(s1,15,5)|qrcBitIntr(s0,15,4)|qrcBitIntr(s1,23,3)|qrcBitIntr(s0,23,2)|qrcBitIntr(s1,31,1)|qrcBitIntr(s0,31,0);
    output[2] = qrcBitIntr(s1,6,7)|qrcBitIntr(s0,6,6)|qrcBitIntr(s1,14,5)|qrcBitIntr(s0,14,4)|qrcBitIntr(s1,22,3)|qrcBitIntr(s0,22,2)|qrcBitIntr(s1,30,1)|qrcBitIntr(s0,30,0);
    output[1] = qrcBitIntr(s1,5,7)|qrcBitIntr(s0,5,6)|qrcBitIntr(s1,13,5)|qrcBitIntr(s0,13,4)|qrcBitIntr(s1,21,3)|qrcBitIntr(s0,21,2)|qrcBitIntr(s1,29,1)|qrcBitIntr(s0,29,0);
    output[0] = qrcBitIntr(s1,4,7)|qrcBitIntr(s0,4,6)|qrcBitIntr(s1,12,5)|qrcBitIntr(s0,12,4)|qrcBitIntr(s1,20,3)|qrcBitIntr(s0,20,2)|qrcBitIntr(s1,28,1)|qrcBitIntr(s0,28,0);
    output[7] = qrcBitIntr(s1,3,7)|qrcBitIntr(s0,3,6)|qrcBitIntr(s1,11,5)|qrcBitIntr(s0,11,4)|qrcBitIntr(s1,19,3)|qrcBitIntr(s0,19,2)|qrcBitIntr(s1,27,1)|qrcBitIntr(s0,27,0);
    output[6] = qrcBitIntr(s1,2,7)|qrcBitIntr(s0,2,6)|qrcBitIntr(s1,10,5)|qrcBitIntr(s0,10,4)|qrcBitIntr(s1,18,3)|qrcBitIntr(s0,18,2)|qrcBitIntr(s1,26,1)|qrcBitIntr(s0,26,0);
    output[5] = qrcBitIntr(s1,1,7)|qrcBitIntr(s0,1,6)|qrcBitIntr(s1,9,5)|qrcBitIntr(s0,9,4)|qrcBitIntr(s1,17,3)|qrcBitIntr(s0,17,2)|qrcBitIntr(s1,25,1)|qrcBitIntr(s0,25,0);
    output[4] = qrcBitIntr(s1,0,7)|qrcBitIntr(s0,0,6)|qrcBitIntr(s1,8,5)|qrcBitIntr(s0,8,4)|qrcBitIntr(s1,16,3)|qrcBitIntr(s0,16,2)|qrcBitIntr(s1,24,1)|qrcBitIntr(s0,24,0);
  }
  function decryptQrcHex(hexStr) {
    const clean = String(hexStr || '').trim();
    if (!clean || (clean.length & 1) !== 0 || !/^[0-9a-fA-F]+$/.test(clean)) return '';
    if (!coda.codec || !coda.codec.zlib || typeof coda.codec.zlib.inflate !== 'function') return '';
    const enc = coda.codec.hex.decode(clean);
    if (!enc || enc.length < 8) return '';
    const out = new Uint8Array(enc.length);
    const sched = getQrcDecryptSchedule();
    const blk = new Uint8Array(8);
    for (let i = 0; i + 8 <= enc.length; i += 8) {
      qrcDesCrypt(enc.subarray(i, i + 8), blk, sched[0]);
      qrcDesCrypt(blk, blk, sched[1]);
      qrcDesCrypt(blk, blk, sched[2]);
      out.set(blk, i);
    }
    const inflated = coda.codec.zlib.inflate(out, 'zlib');
    return coda.codec.utf8.decode(inflated);
  }
  function extractXmlTagInner(xml, tag) {
    const re = new RegExp('<' + tag + '\\b[^>]*>([\\s\\S]*?)</' + tag + '>', 'i');
    const m = re.exec(xml);
    if (!m) return '';
    return String(m[1] || '').replace(/^<!\[CDATA\[/, '').replace(/\]\]>$/, '').trim();
  }
  function extractQrcLyricContent(decoded) {
    const clean = String(decoded || '').replace(/^[\u0000\uFEFF]+/, '').trim();
    if (!clean) return '';
    const attrRe = /LyricContent\s*=\s*"/i;
    const m = attrRe.exec(clean);
    if (m) {
      const start = m.index + m[0].length;
      const tail = clean.slice(start);
      let endIdx = tail.search(/"\s*\/>/);
      if (endIdx < 0) endIdx = tail.lastIndexOf('"');
      if (endIdx > 0) return decodeQqEntities(tail.slice(0, endIdx)).trim();
    }
    return decodeQqEntities(clean).trim();
  }
  async function fetchQrcLyrics(song) {
    const songId = await resolveSongNumericId(song);
    if (!songId) return null;
    const res = await coda.net.fetch('https://c.y.qq.com/qqmusic/fcgi-bin/lyric_download.fcg', {
      method: 'POST',
      cookies: false,
      headers: { 'User-Agent': UA, Referer: 'https://c.y.qq.com/' },
      form: { version: '15', miniversion: '82', lrctype: '4', musicid: songId },
      timeout: 8000,
    });
    const xmlText = await res.text();
    if (!xmlText || xmlText.indexOf('<content') < 0) return null;
    const decodeField = (tag) => {
      const raw = extractXmlTagInner(xmlText, tag);
      if (!raw) return '';
      if ((raw.length & 1) === 0 && /^[0-9a-fA-F]+$/.test(raw)) {
        try { return extractQrcLyricContent(decryptQrcHex(raw)); } catch (_e) { return ''; }
      }
      return extractQrcLyricContent(raw);
    };
    const orig = decodeField('content');
    if (!orig) return null;
    const trans = decodeField('contentts');
    const roma = decodeField('contentroma');
    if (!trans && isQqPureMusic(orig)) {
      return { instrumental: true, provider: 'QQ 音乐' };
    }
    if (/\[\d+,\d+\][^\r\n]+\(\d+,\d+\)/.test(orig)) {
      return {
        main: { format: 'qrc', text: orig },
        lrc: orig,
        translation: trans || null,
        romanization: roma || null,
        provider: 'QQ 音乐',
      };
    }
    return {
      lrc: orig,
      translation: trans || null,
      romanization: roma || null,
      provider: 'QQ 音乐',
    };
  }

  async function resolveSongNumericId(song, forWrite = false) {
    const cached = song && song.data && song.data.songId ? String(song.data.songId).trim() : '';
    if (cached && /^\d+$/.test(cached)) return cached;
    const mid = song && song.id ? String(song.id).trim() : '';
    if (!mid) return '';
    if (/^\d+$/.test(mid)) return mid;
    try {
      const { data, res } = await postMusicu({
        comm: { ct: 24, cv: 0 },
        req: { module: 'music.pf_song_detail_svr', method: 'get_song_detail_yqq', param: { song_mid: mid } },
      }, '', forWrite ? 3000 : undefined);
      const track = data?.req?.data?.track_info;
      if (forWrite && (!isHttpOk(res) || Number(data?.code || 0) !== 0 || Number(data?.req?.code || 0) !== 0
        || !track || !matchingIds(mid, [track.mid, track.songmid, track.song_mid], true))) return '';
      const sid = track?.id;
      if (forWrite && typeof sid === 'number' && !Number.isSafeInteger(sid)) return '';
      return sid ? String(sid) : '';
    } catch (_e) { return ''; }
  }

  async function fetchHomepageData(uin, ck) {
    const version = sessionVersion;
    const res = await coda.net.fetch('https://c.y.qq.com/rsc/fcgi-bin/fcg_get_profile_homepage.fcg?format=json&inCharset=utf-8&outCharset=utf-8&cid=205360838&userid=' + uin + '&reqfrom=1&reqtype=0', {
      cookies: false, headers: { 'User-Agent': UA, Referer: 'https://y.qq.com/', Cookie: ck }, timeout: 9000,
    });
    if (res.status === 401) revokeSession(ck, version);
    const payload = await res.json();
    if (Number(payload?.code) === 401) revokeSession(ck, version);
    if (!isHttpOk(res) || Number(payload?.code || 0) !== 0 || !payload?.data) {
      throw new Error('QQ 音乐账号资料暂时无法获取');
    }
    const creator = payload.data.creator || {};
    for (const raw of [creator.musicid, creator.str_musicid, creator.uin, creator.musicId]) {
      if (raw == null || raw === '') continue;
      const account = String(raw).trim().replace(/^o?0*/i, '');
      if (account && account !== uin) revokeSession(ck, version);
    }
    if (version !== sessionVersion) throw new Error('QQ 音乐账号已变化');
    return payload.data;
  }

  // 只读取当前音乐账号的明确会员字段。主页图标、昵称和 Cookie 中的等级均不是授权依据。
  function readMembership(data, auth, cookie) {
    const creator = data.creator || {};
    const account = extractMusicId(creator);
    if (!auth.isLoggedIn || (account && account !== auth.uin)) return null;
    const detail = creator.vip_info || creator.vipInfo || data.vip_info || data.vipInfo || {};
    const flag = creator.is_vip ?? creator.isVip ?? detail.is_vip ?? detail.isVip
      ?? data.is_vip ?? data.isVip;
    // 旧版主页用 vip 返回数字等级，明确的有效状态优先于等级。
    const value = flag ?? creator.vip;
    if (![true, false, 1, 0, '1', '0'].includes(value)
      && (flag != null || !/^\d+$/.test(value))) return null;
    const isVip = Number(value) > 0;
    if (cookie === savedCookie) membershipCache = { cookie, isVip, expires: Date.now() + 60000 };
    return isVip;
  }

  function cachedMembership(cookie) {
    return membershipCache && membershipCache.cookie === cookie && membershipCache.expires > Date.now()
      ? membershipCache.isVip : null;
  }

  async function loadUserLibrary(summaryOnly) {
    const uin = extractUin(savedCookie);
    const playlists = [];
    let likedSongs = [];
    if (uin === '0' || !savedCookie) return { playlists, likedSongs };
    const fetchList = async (url, field) => {
      const res = await coda.net.fetch(url, {
        cookies: false, headers: { 'User-Agent': UA, Referer: 'https://y.qq.com/', Cookie: savedCookie }, timeout: 9000,
      });
      const data = (await res.json()).data || {};
      return Array.isArray(data[field]) ? data[field] : null;
    };
    const pSkey = getCookieValue(savedCookie, 'p_skey') || getCookieValue(savedCookie, 'skey');
    const gtk = pSkey ? hash33(5381, pSkey) : 5381;
    // 「我喜欢」在不同账号的歌单列表中不一定出现，摘要只取首曲以保留封面与入口。
    const [fav, created, homepage, collected] = await Promise.all([
      getPlaylistDetail('qqmusic:fav:201', summaryOnly).catch(() => null),
      fetchList('https://c.y.qq.com/rsc/fcgi-bin/fcg_user_created_diss?format=json&inCharset=utf-8&outCharset=utf-8&hostuin=' + uin + '&sin=0&size=50', 'disslist').catch(() => null),
      fetchHomepageData(uin, savedCookie).catch(() => null),
      fetchList('https://c.y.qq.com/fav/fcgi-bin/fcg_get_profile_order_asset.fcg?g_tk=' + gtk + '&loginUin=' + uin + '&hostUin=0&format=json&inCharset=utf8&outCharset=utf-8&notice=0&platform=yqq.json&needNewCode=0&cid=205360956&ct=20&userid=' + uin + '&reqtype=3&sin=0&ein=50', 'cdlist').catch(() => null),
    ]);
    const supplemental = homepage && homepage.mydiss && homepage.mydiss.list;
    if (summaryOnly && !fav && !created && !supplemental && !collected) throw new Error('歌单列表加载失败');
    if (fav && fav.tracks.length > 0) {
      if (!summaryOnly) likedSongs = fav.tracks.slice(0, 100);
      playlists.push({
        id: 'qqmusic:fav:201', sourceId: 'qqmusic', sourceName: 'QQ 音乐',
        name: fav.name || '我喜欢', coverUrl: fav.coverUrl || '', trackCount: fav.trackCount || fav.tracks.length,
        groupId: 'qqmusic:created', groupName: '创建的歌单', groupOrder: 10, isSubscribed: false,
      });
    }
    const seenIds = new Set(playlists.map((pl) => pl.id));
    function append(id, name, cover, count, subscribed, creatorName) {
      id = String(id || '').trim();
      name = String(name || '').trim();
      if (!id || !name || id === '0' || seenIds.has(id)) return;
      seenIds.add(id);
      playlists.push({
        id, sourceId: 'qqmusic', sourceName: 'QQ 音乐', name, coverUrl: normalizeUrl(cover || ''),
        trackCount: Number(count || 0) || 0, creatorName: String(creatorName || ''),
        groupId: subscribed ? 'qqmusic:subscribed' : 'qqmusic:created',
        groupName: subscribed ? '收藏的歌单' : '创建的歌单',
        groupOrder: subscribed ? 20 : 10, isSubscribed: subscribed,
      });
    }
    (created || []).forEach((it) => append(it.tid, it.diss_name, it.diss_cover, it.song_cnt, false));
    if (Array.isArray(supplemental)) supplemental.forEach((it) => {
      const count = String(it.subtitle || '').match(/\d+/);
      append(it.dissid, it.title || 'QQ 音乐歌单', it.picurl, count && count[0], false);
    });
    (collected || []).forEach((it) => append(it.dissid, it.dissname || '收藏歌单', it.logo, it.songnum, true, it.nickname));
    return { playlists, likedSongs };
  }

  coda.sources.register({
    id: 'qqmusic',
    capabilities: {
      'recommendations@1': {
        async getRecommendations() {
          const [topRes, plRes, alRes] = await Promise.all([
            postMusicu({
              comm: { ct: 24, cv: 0 },
              toplist: { module: 'musicToplist.ToplistInfoServer', method: 'GetDetail', param: { topId: 26, offset: 0, num: 18, period: '' } },
            }).catch(() => null),
            coda.net.fetch('https://c.y.qq.com/splcloud/fcgi-bin/fcg_get_diss_by_tag.fcg?picmid=1&rnd=0.5&g_tk=5381&loginUin=0&hostUin=0&format=json&inCharset=utf8&outCharset=utf-8&notice=0&platform=yqq.json&needNewCode=0&categoryId=10000000&sortId=5&sin=0&ein=15', {
              cookies: false, headers: { 'User-Agent': UA, Referer: 'https://y.qq.com/' }, timeout: 9000,
            }).then((r) => r.json()).catch(() => null),
            postMusicu({
              comm: { ct: 24, cv: 0 },
              new_album: { module: 'newalbum.NewAlbumServer', method: 'get_new_album_info', param: { area: 1, sin: 0, num: 14 } },
            }).catch(() => null),
          ]);
          const songs = (((topRes && topRes.data && topRes.data.toplist && topRes.data.toplist.data && topRes.data.toplist.data.songInfoList) || [])).map(parseMusicuSong).filter(Boolean);
          const playlists = (((plRes && plRes.data && plRes.data.list) || [])).map((row) => {
            const id = String(row.dissid || '');
            const name = String(row.dissname || '').trim();
            if (!id || !name) return null;
            return {
              id, sourceId: 'qqmusic', sourceName: 'QQ 音乐', name, title: name,
              coverUrl: normalizeUrl(row.imgurl || ''),
              copywriter: String((row.creator && row.creator.name) || 'QQ 音乐精选'),
              playCount: Number(row.listennum || 0) || 0, trackCount: 0, isPersonalized: false,
            };
          }).filter(Boolean);
          const albums = (((alRes && alRes.data && alRes.data.new_album && alRes.data.new_album.data && alRes.data.new_album.data.albums) || [])).map((al) => {
            const mid = String(al.mid || '').trim();
            const name = String(al.name || '').trim();
            if (!mid || !name) return null;
            const singers = Array.isArray(al.singers) ? al.singers : [];
            const artistName = singers.map((s) => s && s.name).filter(Boolean).join(' / ') || '未知歌手';
            return {
              id: mid, sourceId: 'qqmusic', sourceName: 'QQ 音乐', name, title: name,
              artistId: String((singers[0] && singers[0].mid) || ''),
              artistName, coverUrl: qqCover(mid), trackCount: 0, publishDate: String(al.release_time || ''),
            };
          }).filter(Boolean);
          return { songs, playlists, albums };
        },
      },
      'explore@1': {
        async getHotKeywords() {
          try {
            const { data } = await postMusicu({
              comm: { ct: 24, cv: 0 },
              req: { module: 'music.musicsearch.HotkeyService', method: 'GetHotkeyForQQMusicMobile', param: { remoteplace: 'txt.mqq.all', searchid: '1' } },
            }, '');
            const vec = (data && data.req && data.req.data && data.req.data.vec_hotkey) || [];
            const items = vec.map((x) => String(x.query || x.title || '')).filter(Boolean).slice(0, 24);
            if (items.length > 0) return items;
          } catch (_e) {}
          try {
            const res = await coda.net.fetch('https://c.y.qq.com/splcloud/fcgi-bin/gethotkey.fcg?format=json', {
              cookies: false, headers: { 'User-Agent': UA, Referer: 'https://y.qq.com/' }, timeout: 6000,
            });
            const data = await res.json();
            return ((data && data.data && data.data.hotkey) || []).map((x) => String(x.k || '')).filter(Boolean).slice(0, 24);
          } catch (_e) { return []; }
        },
      },
      'search@1': { searchSongs, searchArtists, searchAlbums, searchPlaylists },
      'playback.audio@1': {
        async getTrackQualities() {
          const auth = extractAuthContext(savedCookie);
          const loggedIn = auth.isLoggedIn;
          const selectable = loggedIn && cachedMembership(savedCookie) !== false;
          const reason = selectable ? undefined : loggedIn ? '当前账号未开通会员' : '需登录QQ 音乐账号';
          return [
            { id: 'lossless', label: '无损音质', detail: 'FLAC 16bit（登录 VIP）', badge: 'FLAC', bitrateKbps: 999, requiresVip: true, available: true, selectable, reason },
            { id: 'exhigh', label: '极高音质', detail: '320 kbps（以平台授权为准）', badge: '320k', bitrateKbps: 320, requiresVip: true, available: true, selectable, reason },
            { id: 'standard', label: '标准音质', detail: '128 kbps / M4A', badge: '128k', bitrateKbps: 128, requiresVip: false, available: true, selectable: true },
          ];
        },
        async getAudioSource(song, quality) {
          const version = sessionVersion;
          const changed = { unavailable: true, reason: 'login_required', message: 'QQ 音乐账号已变化或授权失效' };
          const mid = song && song.id ? String(song.id).trim() : '';
          if (!mid) return { unavailable: true, reason: 'unavailable', message: 'QQ 音乐缺少有效的曲目 MID' };
          const cookie = savedCookie;
          const auth = extractAuthContext(cookie);
          const guid = makeSessionGuid(auth.uin);
          const profiles = selectQqAudioProfiles(quality, auth.isLoggedIn && cachedMembership(cookie) !== false);
          const fileMid = String(song.data?.mediaMid || '').trim();
          const cachedMediaMid = fileMid !== mid ? fileMid : '';
          const deadline = Date.now() + 4000;
          let fullFallback = null;
          let trialFallback = null;
          let encrypted = false;
          let received = false;
          try {
            const first = await requestUrlGetVkeyBatch(mid, cachedMediaMid || mid, profiles, auth, guid, cookie);
            if (version !== sessionVersion) return changed;
            received = true;
            encrypted = first.encrypted;
            if (first.full && (cachedMediaMid || first.full.quality === profiles[0].quality)) return first.full;
            fullFallback = first.full;
            if (first.trial) trialFallback = first.trial;
          } catch (_e) {}
          if (version !== sessionVersion) return changed;
          // 首轮用歌曲 MID 只拿到低档时，留住可播整曲，限时补查一次真实文件 MID。
          if (!cachedMediaMid && (!fullFallback || deadline - Date.now() >= 600)) {
            const timeout = fullFallback ? Math.floor((deadline - Date.now()) / 2) : undefined;
            const resolved = await resolveSongMedia(mid, song.data?.songId, cookie, timeout, Boolean(fullFallback));
            if (version !== sessionVersion) return changed;
            const remaining = deadline - Date.now();
            if (resolved && resolved.mediaMid !== mid && (!fullFallback || remaining >= 300)) {
              try {
                const second = await requestUrlGetVkeyBatch(mid, resolved.mediaMid, profiles, auth, guid,
                  cookie, fullFallback ? remaining : undefined, fullFallback ? resolved : null);
                if (version !== sessionVersion) return changed;
                received = true;
                encrypted = encrypted || second.encrypted;
                if (second.full && (!fullFallback || (fullFallback.bitrate > 0 && second.full.bitrate > fullFallback.bitrate))) return second.full;
                if (second.trial && !trialFallback) trialFallback = second.trial;
              } catch (_e) {}
            }
          }
          if (version !== sessionVersion) return changed;
          if (fullFallback) return fullFallback;
          try {
            const { data, res } = await postMusicu({
              comm: buildVkeyComm(auth, 24),
              req: {
                module: 'vkey.GetVkeyServer',
                method: 'CgiGetVkey',
                param: { guid, songmid: [mid], songtype: [0], uin: auth.uin, loginflag: auth.isLoggedIn ? 1 : 0, platform: '20' },
              },
            }, cookie);
            if (version !== sessionVersion) return changed;
            if (!isHttpOk(res) || Number(data?.code || 0) !== 0 || Number(data?.req?.code || 0) !== 0) throw new Error('播放请求失败');
            const rd = data && data.req && data.req.data;
            const info = rd && Array.isArray(rd.midurlinfo) ? rd.midurlinfo[0] : null;
            const purl = String((info && (info.purl || info.wifiurl)) || '').trim();
            received = true;
            if (isEncryptedPurl(purl, info)) {
              encrypted = true;
            } else if (purl && Number(info.result || 0) === 0) {
              const isTrial = /^RS02/i.test(purl.split('/').pop() || purl);
              const file = purl.split('?')[0].split('/').pop();
              const actual = qqFileProfile(file, info);
              const legacy = {
                url: buildStreamUrl(rd, purl),
                quality: actual?.quality || 'standard',
                bitrate: actual?.bitrate,
                isTrial,
                resolvedBy: 'QQ 音乐',
              };
              if (!isTrial) return legacy;
              if (!trialFallback) trialFallback = legacy;
            }
          } catch (_e) {}
          if (version !== sessionVersion) return changed;
          if (incompleteSession && !auth.isLoggedIn) {
            return { unavailable: true, reason: 'login_required', message: 'QQ 音乐缺少播放授权，请在插件中心重新扫码登录' };
          }
          if (trialFallback) return trialFallback;
          if (encrypted) {
            return { unavailable: true, reason: 'drm_protected', message: 'QQ 音乐仅提供加密音频，请使用官方客户端播放' };
          }
          if (!received) {
            return { unavailable: true, reason: 'network_error', message: 'QQ 音乐播放服务暂时无法连接，请稍后重试' };
          }
          return !auth.isLoggedIn && Number(song && song.fee) === 1
            ? { unavailable: true, reason: 'vip_required', message: '该曲目需要会员或单独购买，请登录有权限的 QQ 音乐账号' }
            : { unavailable: true, reason: 'unavailable', message: 'QQ 音乐未为当前账号返回可播放的音频，请检查授权与曲目权限' };
        },
      },
      'lyrics@1': {
        async getLyrics(song) {
          const mid = song && song.id ? String(song.id).trim() : '';
          if (!mid) return null;
          try {
            if (/^[a-zA-Z0-9_-]+$/.test(mid)) {
              const amll = await coda.net.fetch('https://cdn.jsdelivr.net/gh/amll-dev/amll-ttml-db@main/qq-lyrics/' + mid + '.ttml', { cookies: false, timeout: 2600 });
              if (amll.ok) {
                const txt = await amll.text();
                if (txt.indexOf('<tt') >= 0 && txt.indexOf('<p') >= 0) {
                  return { main: { format: 'ttml', text: txt }, lrc: txt, provider: 'AMLL TTML DB' };
                }
              }
            }
          } catch (_e) {}

          try {
            const qrcResult = await fetchQrcLyrics(song);
            if (qrcResult) return qrcResult;
          } catch (_e) {}

          const res = await coda.net.fetch('https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg?songmid=' + encodeURIComponent(mid) + '&format=json&nobase64=0', {
            cookies: false, headers: { 'User-Agent': UA, Referer: 'https://y.qq.com/' }, timeout: 8000,
          });
          const data = await res.json();
          const decodeB64 = (raw) => {
            const s = String(raw || '').trim();
            if (!s) return '';
            try { return decodeQqEntities(coda.codec.utf8.decode(coda.codec.base64.decode(s))); } catch (_e) { return ''; }
          };
          const lrc = decodeB64(data && data.lyric);
          if (!lrc.trim()) return null;
          const trans = decodeB64(data && data.trans);
          if (!trans.trim() && isQqPureMusic(lrc)) {
            return { instrumental: true, provider: 'QQ 音乐' };
          }
          return { lrc, translation: trans.trim() ? trans : null, provider: 'QQ 音乐' };
        },
      },
      'catalog@1': { getPlaylistDetail, getPlaylistTracksPage, getArtistDetail, getArtistSongs, getArtistAlbums, getAlbumDetail },
      'coda.comments@1': {
        async postComment(input) {
          const trackId = typeof input?.trackId === 'string' ? input.trackId.trim() : '';
          const content = typeof input?.content === 'string' ? input.content.trim() : '';
          const reply = typeof input?.replyToCommentId === 'string' ? input.replyToCommentId.trim() : '';
          const validId = (id) => (typeof id === 'string' || Number.isSafeInteger(id)) && /^[1-9]\d*$/.test(id);
          if (!/^[A-Za-z0-9]+$/.test(trackId) || !content || [...content].length > 300
            || (input.replyToCommentId !== undefined && (!reply || [...reply].length > 256))) {
            return { ok: false, code: 'invalid_comment', error: '评论参数无效' };
          }
          const login = { ok: false, code: 'login_required', error: '请先登录后再发表评论' };
          const changed = { ok: false, code: 'account_changed', error: '账号已变化，请刷新评论' };
          const failed = { ok: false, code: 'comment_failed', error: '未确认发表结果，请刷新评论' };
          const cookie = savedCookie;
          const version = sessionVersion;
          const auth = extractAuthContext(cookie);
          if (!auth.isLoggedIn) return login;
          if (reply) return { ok: false, code: 'comment_unsupported', error: 'QQ 音乐暂不支持回复指定评论' };
          try {
            const songId = await resolveSongNumericId({ id: trackId }, true);
            if (version !== sessionVersion) return changed;
            if (!validId(songId)) return failed;
            const key = getCookieValue(cookie, 'p_skey') || getCookieValue(cookie, 'skey') || auth.musicKey;
            const res = await coda.net.fetch('https://c.y.qq.com/base/fcgi-bin/fcg_global_comment_h5.fcg', {
              method: 'POST', cookies: false, redirect: 'manual', timeout: 6000,
              headers: { 'User-Agent': UA, Referer: 'https://y.qq.com/', Origin: 'https://y.qq.com', Cookie: cookie },
              form: {
                cmd: '1', reqtype: '2', biztype: '1', topid: songId, content, format: 'json',
                inCharset: 'utf8', outCharset: 'utf-8', loginUin: auth.uin, hostUin: '0', g_tk: String(hash33(5381, key)),
              },
            });
            if (version !== sessionVersion) return changed;
            if (res.status === 401) revokeSession(cookie, version);
            if (!isHttpOk(res)) return failed;
            const body = await res.json();
            if (version !== sessionVersion) return changed;
            if ([401, 1000].includes(Number(body?.code))) revokeSession(cookie, version);
            // 此接口以 newcommentid 确认发表，只有取得真实新 ID 才能采用已提交的正文。
            const commentId = body?.newcommentid;
            const opaqueId = typeof commentId === 'string' && /^[a-zA-Z0-9]+(?:[_-][a-zA-Z0-9]+)+$/.test(commentId);
            if (String(body?.code) !== '0' || !(validId(commentId) || opaqueId)
              || (body.topid != null && String(body.topid) !== songId)) return failed;
            return {
              id: String(commentId), content, time: Date.now(), likedCount: 0,
              user: { nickname: extractPtNick(cookie, auth.uin, coda) || 'QQ 音乐听友', avatarUrl: qqUserAvatar(auth.uin) },
            };
          } catch (error) {
            if (error?.code === 'login_required') return login;
            return version === sessionVersion ? failed : changed;
          }
        },
        async getComments(song, sort, offset, limit) {
          const songId = await resolveSongNumericId(song);
          if (!songId) return { items: [], total: 0, hasMore: false };
          const lim = Math.min(Math.max(Number(limit) || 20, 1), 30);
          const page = Math.floor(Math.max(Number(offset) || 0, 0) / lim);
          const res = await coda.net.fetch('https://c.y.qq.com/base/fcgi-bin/fcg_global_comment_h5.fcg?biztype=1&topid=' + encodeURIComponent(songId) + '&cmd=8&pagenum=' + page + '&pagesize=' + lim + '&format=json', {
            cookies: false, headers: { 'User-Agent': UA, Referer: 'https://y.qq.com/' }, timeout: 8000,
          });
          const data = await res.json();
          const preferLatest = String(sort || '').toLowerCase() === 'latest' || String(sort || '').toLowerCase() === 'new';
          const hot = (data && data.hot_comment && data.hot_comment.commentlist) || [];
          const latest = (data && data.comment && data.comment.commentlist) || [];
          const list = preferLatest ? (latest.length > 0 ? latest : hot) : (hot.length > 0 ? hot : latest);
          const total = Number((data && data.comment && data.comment.commenttotal) || list.length) || list.length;
          const items = list.slice(0, lim).map((c) => {
            const content = String(c.rootcommentcontent || c.middlecommentcontent || '').replace(/\\n/g, '\n').trim();
            if (!content) return null;
            const tSec = Number(c.time || 0) || 0;
            return {
              id: String(c.commentid || c.rootcommentid || ''),
              content,
              likedCount: Number(c.praisenum || 0) || 0,
              time: tSec * 1000,
              timeStr: formatCnDate(tSec),
              user: { nickname: String(c.nick || 'QQ 音乐听友'), avatarUrl: normalizeUrl(c.avatarurl || '') },
            };
          }).filter(Boolean);
          return { items, total: Math.max(total, items.length), hasMore: total > offset + items.length };
        },
      },
      'auth@1': {
        qrChannels: [
          { id: 'qq', label: 'QQ 扫码登录' },
          { id: 'wx', label: '微信扫码登录' },
        ],
        webLoginUrl: 'https://y.qq.com/',
        async createQr(channel) {
          if (channel === 'wx' || channel === 'wechat') {
            const redir = encodeURIComponent('https://y.qq.com/portal/wx_redirect.html?login_type=2&surl=https://y.qq.com/');
            const pageUrl = 'https://open.weixin.qq.com/connect/qrconnect?appid=' + WX_APPID + '&redirect_uri=' + redir + '&response_type=code&scope=snsapi_login&state=STATE&href=https%3A%2F%2Fy.qq.com%2Fmediastyle%2Fmusic_v17%2Fsrc%2Fcss%2Fpopup_wechat.css#wechat_redirect';
            const html = await (await coda.net.fetch(pageUrl, { cookies: false, headers: { 'User-Agent': UA, Referer: 'https://y.qq.com/' }, timeout: 10000 })).text();
            const rawUuid = extractBetween(html, '/connect/qrcode/', '"') || extractBetween(html, 'uuid=', '"');
            const uuid = rawUuid.split(/[&'" ]/)[0];
            if (!uuid) throw new Error('未能解析微信扫码凭证 uuid');
            const imgRes = await coda.net.fetch('https://open.weixin.qq.com/connect/qrcode/' + uuid, { cookies: false, headers: { 'User-Agent': UA, Referer: 'https://open.weixin.qq.com/' }, timeout: 10000 });
            const b64 = coda.codec.base64.encode(await imgRes.bytes());
            const key = String(coda.crypto.uuid()).replace(/-/g, '');
            qrSessions[key] = { kind: 'wx', uuid, lastCode: 408 };
            return { key, imageBase64: b64, prompt: '请使用手机微信扫描二维码并确认授权 QQ 音乐登录' };
          }
          const u1Enc = encodeURIComponent(QQ_OAUTH_JUMP);
          const jar = Object.create(null);
          const xRes = await coda.net.fetch('https://xui.ptlogin2.qq.com/cgi-bin/xlogin?appid=' + QQ_APPID + '&daid=383&style=33&login_text=%E7%99%BB%E5%BD%95&hide_title_bar=1&hide_border=1&target=self&s_url=' + u1Enc + '&pt_3rd_aid=' + QQ_3RD_AID, {
            cookies: false, headers: { 'User-Agent': UA, Referer: 'https://y.qq.com/' }, timeout: 10000,
          });
          ingestSetCookiesIntoJar(jar, xRes, 'xui.ptlogin2.qq.com');
          const initCookies = collectSetCookies(xRes);
          const loginSig = getCookieValue(initCookies, 'pt_login_sig');
          const qrShowCookie = buildCookieHeaderForHost(jar, 'ssl.ptlogin2.qq.com');
          const qrRes = await coda.net.fetch('https://ssl.ptlogin2.qq.com/ptqrshow?appid=' + QQ_APPID + '&e=2&l=M&s=3&d=72&v=4&t=' + randT() + '&daid=383&pt_3rd_aid=' + QQ_3RD_AID, {
            cookies: false, headers: Object.assign({ 'User-Agent': UA, Referer: 'https://xui.ptlogin2.qq.com/' }, qrShowCookie ? { Cookie: qrShowCookie } : {}), timeout: 10000,
          });
          ingestSetCookiesIntoJar(jar, qrRes, 'ssl.ptlogin2.qq.com');
          const qrCookies = collectSetCookies(qrRes);
          const qrsig = getCookieValue(qrCookies, 'qrsig');
          if (!qrsig) throw new Error('QQ 登录接口未返回 qrsig');
          const b64 = coda.codec.base64.encode(await qrRes.bytes());
          const key = String(coda.crypto.uuid()).replace(/-/g, '');
          qrSessions[key] = { kind: 'qq', qrsig, loginSig, jar, createdMs: Date.now() };
          return { key, imageBase64: b64, prompt: '请使用手机 QQ 扫描二维码并确认授权 QQ 音乐登录' };
        },
        async checkLogin(key) {
          const sess = qrSessions[key];
          if (!sess) throw new Error('二维码会话已失效，请重新刷新');
          if (sess.kind === 'wx') {
            let txt = '';
            try {
              const res = await coda.net.fetch('https://lp.open.weixin.qq.com/connect/l/qrconnect?uuid=' + sess.uuid + '&last=' + sess.lastCode + '&_=' + Date.now(), {
                cookies: false, headers: { 'User-Agent': UA, Referer: 'https://open.weixin.qq.com/' }, timeout: 2500,
              });
              txt = await res.text();
            } catch (_e) {
              return { status: 'waiting', message: '等待手机微信扫码' };
            }
            const errcode = Number(extractBetween(txt, 'wx_errcode=', ';').trim()) || 408;
            if (errcode === 408) return { status: 'waiting', message: '等待手机微信扫码' };
            if (errcode === 404) { sess.lastCode = 404; return { status: 'scanned', message: '已扫码，请在微信点击确认登录' }; }
            if (errcode === 402 || errcode === 403) { delete qrSessions[key]; return { status: 'expired', message: '微信二维码已失效，请点击刷新' }; }
            if (errcode === 405) {
              delete qrSessions[key];
              const wxCode = extractBetween(txt, "wx_code='", "'") || extractBetween(txt, 'wx_code="', '"');
              if (!wxCode) return { status: 'expired', message: '未获取到微信授权码，请刷新重试' };
              const { data, setCookies } = await postMusicu({
                comm: { tmeAppID: 'qqmusic', tmeLoginType: '1', g_tk: 5381, platform: 'yqq', ct: 24, cv: 0 },
                req: { module: 'music.login.LoginServer', method: 'Login', param: { strAppid: WX_APPID, code: wxCode } },
              }, '');
              if (data && data.req && Number(data.req.code) !== 0) {
                logWarn('微信登录交换失败 (code=' + data.req.code + ')');
              }
              let cookies = setCookies;
              const d = data && data.req && data.req.data;
              const extra = [];
              const musicId = extractMusicId(d);
              if (d && d.musickey) { extra.push('qqmusic_key=' + d.musickey); extra.push('qm_keyst=' + d.musickey); }
              if (musicId) { extra.push('uin=' + musicId); extra.push('wxuin=' + musicId); }
              extra.push('tmeLoginType=1');
              if (extra.length > 0) cookies = mergeCookies(cookies, extra.join('; '));
              setSession(requireMusicAuthorization(cookies));
              return { status: 'confirmed', nickname: (d && d.nick) || 'QQ 音乐听友', avatarUrl: normalizeUrl((d && (d.logo || d.headimgurl)) || ''), message: '登录成功', credentials: { cookie: cookies } };
            }
            return { status: 'waiting', message: '等待扫码确认' };
          }
          const token = hash33(0, sess.qrsig);
          const elapsed = Math.max(1, Date.now() - sess.createdMs);
          const jar = sess.jar || Object.create(null);
          const cookieHdr = buildCookieHeaderForHost(jar, 'ssl.ptlogin2.qq.com') || ('qrsig=' + sess.qrsig);
          const res = await coda.net.fetch('https://ssl.ptlogin2.qq.com/ptqrlogin?u1=' + encodeURIComponent(QQ_OAUTH_JUMP) + '&ptqrtoken=' + token + '&ptredirect=0&h=1&t=1&g=1&from_ui=1&ptlang=2052&action=0-0-' + elapsed + '&js_ver=23091516&js_type=1&login_sig=' + encodeURIComponent(sess.loginSig) + '&pt_uistyle=40&aid=' + QQ_APPID + '&daid=383&pt_3rd_aid=' + QQ_3RD_AID + '&', {
            cookies: false, headers: { 'User-Agent': UA, Referer: 'https://xui.ptlogin2.qq.com/', Cookie: cookieHdr }, timeout: 10000,
          });
          const fields = parsePtuiCb(await res.text());
          const code = fields[0] || '';
          if (code === '66') return { status: 'waiting', message: '等待手机 QQ 扫码' };
          if (code === '67') return { status: 'scanned', message: '已扫码，请在手机 QQ 点击确认' };
          if (code === '65' || code === '68') {
            delete qrSessions[key];
            return { status: 'expired', message: code === '68' ? '已取消本次授权，请刷新二维码重试' : '二维码已失效，请点击刷新' };
          }
          if (code === '0') {
            delete qrSessions[key];
            const checkUrl = String(fields[2] || '').trim();
            ingestSetCookiesIntoJar(jar, res, 'ssl.ptlogin2.qq.com');
            if (checkUrl) await followCheckSig(checkUrl, jar);
            await exchangeQqOauth(jar).catch((err) => {
              if (err && err.code === 'UNSAFE_LOGIN_REDIRECT') throw err;
              logWarn('QQ 音乐授权未完成');
              return false;
            });
            let storedCookie = buildCookieHeaderForHost(jar, 'u.y.qq.com', { excludePtloginOnly: true });
            const uin = extractUin(storedCookie);
            if (uin !== '0' && !getCookieValue(storedCookie, 'uin')) {
              storeScopedCookie(jar, 'uin', uin, 'y.qq.com', false);
              storedCookie = buildCookieHeaderForHost(jar, 'u.y.qq.com', { excludePtloginOnly: true });
            }
            const nickname = (fields[5] || '').trim() || extractPtNick(storedCookie, uin, coda) || (uin !== '0' ? 'QQ 听友 (' + uin + ')' : 'QQ 音乐听友');
            setSession(requireMusicAuthorization(storedCookie));
            return { status: 'confirmed', nickname, avatarUrl: qqUserAvatar(uin), message: '登录成功', credentials: { cookie: storedCookie } };
          }
          return { status: 'waiting', message: '等待扫码确认' };
        },
        cancelQr(key) { delete qrSessions[key]; },
        async detectLocalAccounts() {
          try {
            const xRes = await coda.net.fetch('https://xui.ptlogin2.qq.com/cgi-bin/xlogin?appid=' + QQ_APPID + '&daid=383&style=33&login_text=%E7%99%BB%E5%BD%95&hide_title_bar=1&hide_border=1&target=self&s_url=' + encodeURIComponent(QQ_OAUTH_JUMP) + '&pt_3rd_aid=' + QQ_3RD_AID, {
              cookies: false, headers: { 'User-Agent': UA, Referer: 'https://y.qq.com/' }, timeout: 6000,
            });
            const initJar = Object.create(null);
            ingestSetCookiesIntoJar(initJar, xRes, 'xui.ptlogin2.qq.com');
            const initCookies = collectSetCookies(xRes);
            const ptLocalTk = getCookieValue(initCookies, 'pt_local_tk') || randT();
            for (let i = 0; i < LOCAL_PORTS.length; i++) {
              const port = LOCAL_PORTS[i];
              try {
                const lRes = await coda.net.fetch('https://localhost.ptlogin2.qq.com:' + port + '/pt_get_uins?callback=ptui_getuins_CB&r=' + randT() + '&pt_local_tk=' + encodeURIComponent(ptLocalTk), {
                  cookies: false, insecureLocalTls: true, timeout: 1400,
                  headers: { 'User-Agent': UA, Referer: 'https://xui.ptlogin2.qq.com/', Cookie: 'pt_local_tk=' + ptLocalTk },
                });
                const txt = await lRes.text();
                const s = txt.indexOf('['), e = txt.lastIndexOf(']');
                if (s < 0 || e <= s) continue;
                const parsed = JSON.parse(txt.slice(s, e + 1));
                const accounts = (Array.isArray(parsed) ? parsed : []).map((it) => {
                  const uin = String(it.uin || '').trim();
                  if (!uin || uin === '0') return null;
                  return { uin, maskedUin: maskUin(uin), nickname: String(it.nickname || '').trim() || ('QQ 用户 ' + uin), avatarUrl: qqUserAvatar(uin) };
                }).filter(Boolean);
                if (accounts.length === 0) continue;
                const sessionToken = String(coda.crypto.uuid()).replace(/-/g, '');
                localSessions[sessionToken] = { port, ptLocalTk, initJar, accounts };
                return {
                  supported: true, protocolAvailable: true, sessionToken,
                  accounts: accounts.map((a) => Object.assign({}, a, { sessionToken })),
                };
              } catch (_e) {}
            }
          } catch (_e) {}
          return { supported: true, protocolAvailable: false, accounts: [] };
        },
        async localQuickLogin(params) {
          const cleanUin = String((params && params.uin) || '').replace(/\D/g, '');
          const token = String((params && params.sessionToken) || '').trim();
          const sess = localSessions[token];
          if (!cleanUin) throw new Error('无效的 QQ 账号');
          if (!sess) throw new Error('本机快捷会话已过期，请刷新重新识别');
          const stRes = await coda.net.fetch('https://localhost.ptlogin2.qq.com:' + sess.port + '/pt_get_st?clientuin=' + cleanUin + '&callback=ptui_getst_CB&r=' + randT() + '&pt_local_tk=' + encodeURIComponent(sess.ptLocalTk), {
            cookies: false, insecureLocalTls: true, timeout: 2000,
            headers: { 'User-Agent': UA, Referer: 'https://xui.ptlogin2.qq.com/', Cookie: 'pt_local_tk=' + sess.ptLocalTk },
          });
          const clientkey = getCookieValue(collectSetCookies(stRes), 'clientkey');
          if (!clientkey) throw new Error('本机 QQ 客户端未授予快捷票据，请改用手机 QQ 扫码登录');
          const jumpUrl = 'https://ssl.ptlogin2.qq.com/jump?clientuin=' + cleanUin + '&keyindex=9&pt_aid=' + QQ_APPID + '&daid=383&u1=' + encodeURIComponent(QQ_OAUTH_JUMP) + '&pt_local_tk=' + encodeURIComponent(sess.ptLocalTk) + '&pt_3rd_aid=' + QQ_3RD_AID + '&ptopt=1&style=40';
          const jar = cloneJar(sess.initJar);
          storeScopedCookie(jar, 'clientuin', cleanUin, 'ssl.ptlogin2.qq.com', true);
          storeScopedCookie(jar, 'clientkey', clientkey, 'ssl.ptlogin2.qq.com', true);
          storeScopedCookie(jar, 'pt_local_tk', sess.ptLocalTk, 'ssl.ptlogin2.qq.com', true);
          await followCheckSig(jumpUrl, jar);
          await exchangeQqOauth(jar).catch((err) => {
            if (err && err.code === 'UNSAFE_LOGIN_REDIRECT') throw err;
            return false;
          });
          let storedCookie = buildCookieHeaderForHost(jar, 'u.y.qq.com', { excludePtloginOnly: true });
          if (!getCookieValue(storedCookie, 'uin')) {
            storeScopedCookie(jar, 'uin', cleanUin, 'y.qq.com', false);
            storedCookie = buildCookieHeaderForHost(jar, 'u.y.qq.com', { excludePtloginOnly: true });
          }
          const matched = (sess.accounts || []).find((a) => a.uin === cleanUin);
          setSession(requireMusicAuthorization(storedCookie));
          return {
            ok: true,
            nickname: (matched && matched.nickname) || extractPtNick(storedCookie, cleanUin, coda) || ('QQ 听友 (' + cleanUin + ')'),
            avatarUrl: qqUserAvatar(cleanUin),
            credentials: { cookie: storedCookie },
          };
        },
        validate(creds) { return extractAuthContext(String(creds?.cookie || '')).isLoggedIn; },
        restoreSession(creds) {
          const cookie = String(creds?.cookie || '').trim();
          const valid = extractAuthContext(cookie).isLoggedIn;
          setSession(valid ? cookie : '', Boolean(cookie && !valid));
          return Boolean(savedCookie);
        },
        async getProfile(creds) {
          const version = sessionVersion;
          const ck = String(creds?.cookie ?? savedCookie).trim();
          const auth = extractAuthContext(ck);
          if (!auth.isLoggedIn) return null;
          const uin = auth.uin;
          let isVip;
          let nickname = extractPtNick(ck, uin, coda);
          let avatarUrl = qqUserAvatar(uin);
          if (uin !== '0' && ck) {
            try {
              const d = await fetchHomepageData(uin, ck);
              isVip = readMembership(d, auth, ck) ?? undefined;
              const creator = d && d.creator;
              if (creator && creator.nick) nickname = String(creator.nick).trim();
              if (creator && creator.headpic) avatarUrl = normalizeUrl(creator.headpic);
            } catch (error) {
              if (error?.code === 'login_required' || version !== sessionVersion) return null;
            }
          }
          return {
            id: uin,
            isVip,
            nickname: nickname || (uin !== '0' ? 'QQ 听友 (' + uin + ')' : 'QQ 音乐听友'),
            avatarUrl,
          };
        },
        async getMembership(creds) {
          const ck = String(creds?.cookie ?? savedCookie).trim();
          const auth = extractAuthContext(ck);
          if (!auth.isLoggedIn) return null;
          let isVip;
          try { isVip = readMembership(await fetchHomepageData(auth.uin, ck), auth, ck); }
          catch (error) { if (error?.code === 'login_required') return null; }
          if (isVip == null) throw new Error('QQ 音乐会员状态暂时无法确认');
          return isVip ? { isVip: true, label: 'QQ 音乐绿钻' } : null;
        },
        logout() { setSession(''); },
      },
      'library@1': {
        async getUserPlaylists() { return (await loadUserLibrary(true)).playlists; },
        async getUserLibrary() {
          const { playlists, likedSongs } = await loadUserLibrary(false);
          return { sourceId: 'qqmusic', playlists, playlistGroups: summarizeGroups(playlists), likedSongs, albums: [], artists: [], recentSongs: [] };
        },
        async getLikedSongsPage(offset, limit) {
          const page = await getPlaylistTracksPage('qqmusic:fav:201', offset, limit);
          if (!page) throw new Error('QQ 音乐喜欢的歌曲加载失败');
          return {
            items: page.items,
            total: page.total,
            offset: page.offset,
            limit: page.limit,
            nextOffset: page.nextOffset,
            hasMore: page.hasMore,
          };
        },
        async getLikedSongs() {
          const fav = await getPlaylistDetail('qqmusic:fav:201').catch(() => null);
          return fav ? fav.tracks.slice(0, 100) : [];
        },
        async setLiked(song, liked) {
          const auth = extractAuthContext(savedCookie);
          if (!auth.isLoggedIn) {
            throw new Error('请先登录 QQ 音乐账号后再同步喜欢状态');
          }
          const songObj = typeof song === 'string' ? { id: song.trim() } : song;
          const numericSongId = await resolveSongNumericId(songObj);
          if (!/^[1-9]\d*$/.test(numericSongId)) {
            throw new Error('缺少有效的 QQ 音乐曲目 ID');
          }
          const wantLiked = Boolean(liked);
          const pSkey = getCookieValue(savedCookie, 'p_skey') || getCookieValue(savedCookie, 'skey');
          const comm = buildVkeyComm(auth, 24);
          comm.g_tk = pSkey ? hash33(5381, pSkey) : 5381;
          const headers = { 'User-Agent': UA, Referer: 'https://y.qq.com/' };
          if (savedCookie) headers.Cookie = savedCookie;
          const res = await coda.net.fetch('https://u.y.qq.com/cgi-bin/musicu.fcg', {
            method: 'POST',
            cookies: false,
            headers,
            json: {
              comm,
              req: {
                module: 'music.musicasset.PlaylistDetailWrite',
                method: wantLiked ? 'AddSonglist' : 'DelSonglist',
                param: {
                  dirId: 201,
                  v_songInfo: [{ songType: 0, songId: Number(numericSongId) }],
                },
              },
            },
            timeout: 10000,
          });
          if (!isHttpOk(res)) {
            const status = res && typeof res.status === 'number' ? res.status : '';
            throw new Error('QQ 音乐更新喜欢状态失败' + (status ? '（HTTP ' + status + '）' : ''));
          }
          const data = await parseJsonObject(res);
          if (!data) {
            throw new Error('QQ 音乐更新喜欢状态失败（响应为空或格式无效）');
          }
          const topCode = typeof data.code === 'number' && Number.isFinite(data.code) ? data.code : null;
          const reqNode = data.req && typeof data.req === 'object' && !Array.isArray(data.req) ? data.req : null;
          const reqCode = reqNode && typeof reqNode.code === 'number' && Number.isFinite(reqNode.code) ? reqNode.code : null;
          if (topCode === 0 && reqCode === 0) {
            return { ok: true, liked: wantLiked };
          }
          if (topCode === 1000 || reqCode === 1000) {
            throw new Error('QQ 音乐登录状态已失效，请重新登录');
          }
          if (topCode === null || reqCode === null) {
            throw new Error('QQ 音乐更新喜欢状态失败（响应缺少有效状态码）');
          }
          const errCode = reqCode !== 0 ? reqCode : topCode;
          throw new Error('QQ 音乐更新喜欢状态失败（错误码 ' + errCode + '）');
        },
      },
    },
  });
}

module.exports = { activate };
