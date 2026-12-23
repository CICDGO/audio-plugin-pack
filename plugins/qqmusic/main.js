// QQ 音乐全能力 .codaplugin 扩展：支持热榜/歌单/新碟、四类全搜索、歌手/专辑/歌单详情、官方登录态 VIP 音频解析、AMLL 与原生歌词、热评、QQ/微信双通道与本机快捷登录及个人歌单同步。

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';
const QQ_OAUTH_JUMP = 'https://graph.qq.com/oauth2.0/login_jump';
const QQ_OAUTH_REDIRECT = 'https://y.qq.com/portal/wx_redirect.html?login_type=1&surl=https://y.qq.com/';
const QQ_APPID = '716027609';
const QQ_3RD_AID = '100497308';
const WX_APPID = 'wx48db31d50e334801';
const LOCAL_PORTS = [4301, 4300, 4302];
const QQ_CLIENT_VERSION_CODE = 13020508;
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

function resolveRedirectUrl(baseUrl, loc) {
  const s = String(loc || '').trim();
  if (!s) return '';
  if (s.startsWith('http://') || s.startsWith('https://')) return s;
  if (s.startsWith('//')) return 'https:' + s;
  const m = String(baseUrl || '').match(/^(https?:\/\/[^/]+)/i);
  if (!m) return '';
  return s.startsWith('/') ? m[1] + s : m[1] + '/' + s;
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
  return {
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

  async function resolveSongMediaMid(song) {
    const mid = song && song.id ? String(song.id).trim() : '';
    const cached = song && song.data && song.data.mediaMid ? String(song.data.mediaMid).trim() : '';
    if (cached) return cached;
    if (!mid) return '';
    try {
      const { data } = await postMusicu({
        comm: { ct: 24, cv: 0 },
        req: { module: 'music.pf_song_detail_svr', method: 'get_song_detail_yqq', param: { song_mid: mid } },
      }, '');
      const mediaMid = data && data.req && data.req.data && data.req.data.track_info && data.req.data.track_info.file && data.req.data.track_info.file.media_mid;
      return String(mediaMid || mid).trim();
    } catch (_e) {
      return mid;
    }
  }

  async function requestUrlGetVkeyBatch(mid, mediaMid, profiles, auth, guid) {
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
          loginflag: auth.uin !== '0' ? 1 : 0,
          platform: '20',
        },
      };
    }
    const { data } = await postMusicu(payload);
    let trialFallback = null;
    for (let i = 0; i < profiles.length; i++) {
      const p = profiles[i];
      const rd = data && data['req_' + i] && data['req_' + i].data;
      const info = rd && Array.isArray(rd.midurlinfo) ? rd.midurlinfo[0] : null;
      const purl = String((info && (info.purl || info.wifiurl)) || '').trim();
      if (!purl || isEncryptedPurl(purl, info)) continue;
      const isTrial = /^RS02/i.test(purl.split('/').pop() || purl);
      const item = {
        url: buildStreamUrl(rd, purl),
        quality: p.quality,
        bitrate: p.bitrate,
        isTrial,
        resolvedBy: 'QQ 音乐',
      };
      if (!isTrial) return { full: item, trial: trialFallback };
      if (!trialFallback) trialFallback = item;
    }
    return { full: null, trial: trialFallback };
  }

  async function postMusicu(payload, ck) {
    const headers = { 'User-Agent': UA, Referer: 'https://y.qq.com/' };
    const effective = ck !== undefined ? ck : savedCookie;
    if (effective) headers.Cookie = effective;
    const res = await coda.net.fetch('https://u.y.qq.com/cgi-bin/musicu.fcg', {
      method: 'POST',
      cookies: false,
      headers,
      json: payload,
      timeout: 10000,
    });
    return { data: await res.json(), setCookies: collectSetCookies(res) };
  }

  async function followCheckSig(startUrl, initCookie) {
    let url = startUrl;
    let collected = initCookie;
    for (let i = 0; i < 8; i++) {
      const headers = { 'User-Agent': UA, Referer: 'https://xui.ptlogin2.qq.com/' };
      if (collected) headers.Cookie = collected;
      let res;
      try {
        res = await coda.net.fetch(url, { method: 'GET', cookies: false, redirect: 'manual', headers, timeout: 10000 });
      } catch (err) {
        logWarn('QQ check_sig 重定向中断: ' + String(err && err.message || err));
        break;
      }
      const extra = collectSetCookies(res);
      if (extra) collected = mergeCookies(collected, extra);
      const nextUrl = resolveRedirectUrl(url, res.headers.get('location') || '');
      if (nextUrl) url = nextUrl;
      else break;
    }
    return collected;
  }

  async function exchangeQqOauth(cookies) {
    const pSkey = getCookieValue(cookies, 'p_skey') || getCookieValue(cookies, 'skey');
    if (!pSkey) return '';
    const gtk = hash33(5381, pSkey);
    const res = await coda.net.fetch('https://graph.qq.com/oauth2.0/authorize', {
      method: 'POST',
      cookies: false,
      redirect: 'manual',
      headers: { 'User-Agent': UA, Referer: 'https://graph.qq.com/oauth2.0/show', Cookie: cookies },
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
    const code = extractQueryParam(res.headers.get('location') || '', 'code');
    if (!code) return '';
    const { data, setCookies } = await postMusicu({
      comm: { g_tk: gtk, platform: 'yqq', ct: 24, cv: 0 },
      req: { module: 'QQConnectLogin.LoginServer', method: 'QQLogin', param: { code } },
    }, cookies);
    let out = setCookies;
    const d = data && data.req && data.req.data;
    if (d) {
      const parts = [];
      if (d.musickey) { parts.push('qqmusic_key=' + d.musickey); parts.push('qm_keyst=' + d.musickey); }
      if (d.musicid > 0) parts.push('uin=' + d.musicid);
      parts.push('tmeLoginType=2');
      if (parts.length > 0) out = mergeCookies(out, parts.join('; '));
    }
    return out;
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

  async function getPlaylistDetail(entity, summaryOnly) {
    const id = typeof entity === 'string' ? entity : String((entity && entity.id) || '').trim();
    if (!id) return null;
    const uin = extractUin(savedCookie);
    let param;
    if (id === 'qqmusic:fav:201') {
      if (uin === '0') return null;
      param = { disstid: 0, dirid: 201, uin: Number(uin), userinfo: 1, tag: 1, song_begin: 0, song_num: summaryOnly === true ? 1 : 120 };
    } else {
      const disstid = Number(id);
      if (!Number.isFinite(disstid) || disstid <= 0) return null;
      param = { disstid, userinfo: 1, tag: 1, song_begin: 0, song_num: 120 };
    }
    const { data } = await postMusicu({
      comm: { ct: 24, cv: 0, uin },
      req: { module: 'music.srfDissInfo.aiDissInfo', method: 'uniform_get_Dissinfo', param },
    });
    const node = data && data.req && data.req.data;
    if (!node) return null;
    const dir = node.dirinfo || {};
    const tracks = (node.songlist || []).map(parseMusicuSong).filter(Boolean);
    return {
      id, sourceId: 'qqmusic', sourceName: 'QQ 音乐',
      name: String(dir.title || (id === 'qqmusic:fav:201' ? '我喜欢' : 'QQ 音乐歌单')),
      coverUrl: normalizeUrl(dir.picurl || (tracks[0] && tracks[0].coverUrl) || ''),
      description: String(dir.desc || ''),
      trackCount: Number(dir.songnum || tracks.length) || tracks.length, tracks, songs: tracks,
    };
  }

  async function getArtistDetail(entity) {
    let mid = String((entity && entity.id) || '').trim();
    const fallbackName = String((entity && entity.name) || '').trim();
    if (!mid || !/^00[0-9A-Za-z]+$/.test(mid)) {
      const q = fallbackName || mid;
      if (!q) return null;
      const hits = (await searchArtists(q, 5)).items || [];
      const best = hits.find((h) => h.name && h.name.toLowerCase() === q.toLowerCase()) || hits[0];
      if (!best) return null;
      mid = best.id;
    }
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

  async function resolveSongNumericId(song) {
    const cached = song && song.data && song.data.songId ? String(song.data.songId).trim() : '';
    if (cached && /^\d+$/.test(cached)) return cached;
    const mid = song && song.id ? String(song.id).trim() : '';
    if (!mid) return '';
    if (/^\d+$/.test(mid)) return mid;
    try {
      const { data } = await postMusicu({
        comm: { ct: 24, cv: 0 },
        req: { module: 'music.pf_song_detail_svr', method: 'get_song_detail_yqq', param: { song_mid: mid } },
      }, '');
      const sid = data && data.req && data.req.data && data.req.data.track_info && data.req.data.track_info.id;
      return sid ? String(sid) : '';
    } catch (_e) { return ''; }
  }

  async function fetchHomepageData(uin, ck) {
    const res = await coda.net.fetch('https://c.y.qq.com/rsc/fcgi-bin/fcg_get_profile_homepage.fcg?format=json&inCharset=utf-8&outCharset=utf-8&cid=205360838&userid=' + uin + '&reqfrom=1&reqtype=0', {
      cookies: false, headers: { 'User-Agent': UA, Referer: 'https://y.qq.com/', Cookie: ck }, timeout: 9000,
    });
    return (await res.json()).data || {};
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
        async getAudioSource(song, quality) {
          const mid = song && song.id ? String(song.id).trim() : '';
          if (!mid) return null;
          const auth = extractAuthContext(savedCookie);
          const guid = makeSessionGuid(auth.uin);
          const profiles = selectQqAudioProfiles(quality, auth.isLoggedIn);
          const cachedMediaMid = song && song.data && song.data.mediaMid ? String(song.data.mediaMid).trim() : '';
          let trialFallback = null;
          try {
            const first = await requestUrlGetVkeyBatch(mid, cachedMediaMid || mid, profiles, auth, guid);
            if (first.full) return first.full;
            if (first.trial) trialFallback = first.trial;
          } catch (_e) {}
          if (!cachedMediaMid) {
            const resolvedMediaMid = await resolveSongMediaMid(song);
            if (resolvedMediaMid && resolvedMediaMid !== mid) {
              try {
                const second = await requestUrlGetVkeyBatch(mid, resolvedMediaMid, profiles, auth, guid);
                if (second.full) return second.full;
                if (second.trial && !trialFallback) trialFallback = second.trial;
              } catch (_e) {}
            }
          }
          try {
            const { data } = await postMusicu({
              comm: buildVkeyComm(auth, 24),
              req: {
                module: 'vkey.GetVkeyServer',
                method: 'CgiGetVkey',
                param: { guid, songmid: [mid], songtype: [0], uin: auth.uin, loginflag: auth.uin !== '0' ? 1 : 0, platform: '20' },
              },
            });
            const rd = data && data.req && data.req.data;
            const info = rd && Array.isArray(rd.midurlinfo) ? rd.midurlinfo[0] : null;
            const purl = String((info && (info.purl || info.wifiurl)) || '').trim();
            if (purl && !isEncryptedPurl(purl, info)) {
              const isTrial = /^RS02/i.test(purl.split('/').pop() || purl);
              const legacy = {
                url: buildStreamUrl(rd, purl),
                quality: 'higher',
                isTrial,
                resolvedBy: 'QQ 音乐',
              };
              if (!isTrial) return legacy;
              if (!trialFallback) trialFallback = legacy;
            }
          } catch (_e) {}
          return trialFallback;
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
          const res = await coda.net.fetch('https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg?songmid=' + encodeURIComponent(mid) + '&format=json&nobase64=0', {
            cookies: false, headers: { 'User-Agent': UA, Referer: 'https://y.qq.com/' }, timeout: 8000,
          });
          const data = await res.json();
          const decodeB64 = (raw) => {
            const s = String(raw || '').trim();
            if (!s) return '';
            try { return coda.codec.utf8.decode(coda.codec.base64.decode(s)); } catch (_e) { return ''; }
          };
          const lrc = decodeB64(data && data.lyric);
          if (!lrc.trim()) return null;
          const trans = decodeB64(data && data.trans);
          return { lrc, translation: trans.trim() ? trans : null, provider: 'QQ 音乐' };
        },
      },
      'catalog@1': { getPlaylistDetail, getArtistDetail, getAlbumDetail },
      'coda.comments@1': {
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
          const xRes = await coda.net.fetch('https://xui.ptlogin2.qq.com/cgi-bin/xlogin?appid=' + QQ_APPID + '&daid=383&style=33&login_text=%E7%99%BB%E5%BD%95&hide_title_bar=1&hide_border=1&target=self&s_url=' + u1Enc + '&pt_3rd_aid=' + QQ_3RD_AID, {
            cookies: false, headers: { 'User-Agent': UA, Referer: 'https://y.qq.com/' }, timeout: 10000,
          });
          const initCookies = collectSetCookies(xRes);
          const loginSig = getCookieValue(initCookies, 'pt_login_sig');
          const qrRes = await coda.net.fetch('https://ssl.ptlogin2.qq.com/ptqrshow?appid=' + QQ_APPID + '&e=2&l=M&s=3&d=72&v=4&t=' + randT() + '&daid=383&pt_3rd_aid=' + QQ_3RD_AID, {
            cookies: false, headers: Object.assign({ 'User-Agent': UA, Referer: 'https://xui.ptlogin2.qq.com/' }, initCookies ? { Cookie: initCookies } : {}), timeout: 10000,
          });
          const qrCookies = collectSetCookies(qrRes);
          const qrsig = getCookieValue(qrCookies, 'qrsig');
          if (!qrsig) throw new Error('QQ 登录接口未返回 qrsig');
          const b64 = coda.codec.base64.encode(await qrRes.bytes());
          const key = String(coda.crypto.uuid()).replace(/-/g, '');
          qrSessions[key] = { kind: 'qq', qrsig, loginSig, initCookies: mergeCookies(initCookies, qrCookies), createdMs: Date.now() };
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
                comm: { g_tk: 5381, platform: 'yqq', ct: 24, cv: 0 },
                req: { module: 'music.login.LoginServer', method: 'Login', param: { strAppid: WX_APPID, code: wxCode, tmeLoginType: 1 } },
              }, '');
              let cookies = setCookies;
              const d = data && data.req && data.req.data;
              const extra = [];
              if (d && d.musickey) { extra.push('qqmusic_key=' + d.musickey); extra.push('qm_keyst=' + d.musickey); }
              if (d && d.musicid > 0) { extra.push('uin=' + d.musicid); extra.push('wxuin=' + d.musicid); }
              extra.push('tmeLoginType=1');
              if (extra.length > 0) cookies = mergeCookies(cookies, extra.join('; '));
              savedCookie = cookies;
              return { status: 'confirmed', nickname: (d && d.nick) || 'QQ 音乐听友', avatarUrl: normalizeUrl((d && d.headimgurl) || ''), message: '登录成功', credentials: { cookie: cookies } };
            }
            return { status: 'waiting', message: '等待扫码确认' };
          }
          const token = hash33(0, sess.qrsig);
          const elapsed = Math.max(1, Date.now() - sess.createdMs);
          const cookieHdr = mergeCookies(sess.initCookies, 'qrsig=' + sess.qrsig);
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
            const checkUrl = fields[2] || '';
            let collected = mergeCookies(cookieHdr, collectSetCookies(res));
            if (checkUrl.startsWith('http')) collected = await followCheckSig(checkUrl, collected);
            const oauthCookies = await exchangeQqOauth(collected).catch((err) => {
              logWarn('QQ OAuth 换取 music_key 失败: ' + String(err && err.message || err));
              return '';
            });
            if (oauthCookies) collected = mergeCookies(collected, oauthCookies);
            const uin = extractUin(collected);
            if (uin !== '0' && !getCookieValue(collected, 'uin')) {
              collected = mergeCookies(collected, 'uin=' + uin);
            }
            const nickname = (fields[5] || '').trim() || extractPtNick(collected, uin, coda) || (uin !== '0' ? 'QQ 听友 (' + uin + ')' : 'QQ 音乐听友');
            savedCookie = collected;
            return { status: 'confirmed', nickname, avatarUrl: qqUserAvatar(uin), message: '登录成功', credentials: { cookie: collected } };
          }
          return { status: 'waiting', message: '等待扫码确认' };
        },
        cancelQr(key) { delete qrSessions[key]; },
        async detectLocalAccounts() {
          try {
            const xRes = await coda.net.fetch('https://xui.ptlogin2.qq.com/cgi-bin/xlogin?appid=' + QQ_APPID + '&daid=383&style=33&login_text=%E7%99%BB%E5%BD%95&hide_title_bar=1&hide_border=1&target=self&s_url=' + encodeURIComponent(QQ_OAUTH_JUMP) + '&pt_3rd_aid=' + QQ_3RD_AID, {
              cookies: false, headers: { 'User-Agent': UA, Referer: 'https://y.qq.com/' }, timeout: 6000,
            });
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
                localSessions[sessionToken] = { port, ptLocalTk, initCookies, accounts };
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
          const baseCk = mergeCookies(sess.initCookies, 'clientuin=' + cleanUin + '; clientkey=' + clientkey + '; pt_local_tk=' + sess.ptLocalTk);
          let collected = await followCheckSig(jumpUrl, baseCk);
          const oauthCk = await exchangeQqOauth(collected).catch(() => '');
          if (oauthCk) collected = mergeCookies(collected, oauthCk);
          if (collected.indexOf('p_skey=') < 0 && collected.indexOf('qqmusic_key=') < 0) {
            throw new Error('QQ 快捷票据换取登录态未完成，请使用下方扫码登录');
          }
          if (!getCookieValue(collected, 'uin')) collected = mergeCookies(collected, 'uin=' + cleanUin);
          const matched = (sess.accounts || []).find((a) => a.uin === cleanUin);
          savedCookie = collected;
          return {
            ok: true,
            nickname: (matched && matched.nickname) || extractPtNick(collected, cleanUin, coda) || ('QQ 听友 (' + cleanUin + ')'),
            avatarUrl: qqUserAvatar(cleanUin),
            credentials: { cookie: collected },
          };
        },
        restoreSession(creds) { savedCookie = String((creds && creds.cookie) || '').trim(); },
        async getProfile(creds) {
          const ck = String((creds && creds.cookie) || savedCookie || '').trim();
          const uin = extractUin(ck);
          if (uin === '0' && !ck) return null;
          let nickname = extractPtNick(ck, uin, coda);
          let avatarUrl = qqUserAvatar(uin);
          if (uin !== '0' && ck) {
            try {
              const d = await fetchHomepageData(uin, ck);
              const creator = d && d.creator;
              if (creator && creator.nick) nickname = String(creator.nick).trim();
              if (creator && creator.headpic) avatarUrl = normalizeUrl(creator.headpic);
            } catch (_e) {}
          }
          return {
            id: uin,
            nickname: nickname || (uin !== '0' ? 'QQ 听友 (' + uin + ')' : 'QQ 音乐听友'),
            avatarUrl,
          };
        },
        async getMembership(creds) {
          const ck = String((creds && creds.cookie) || savedCookie || '').trim();
          const uin = extractUin(ck);
          if (uin === '0' || !ck) return null;
          try {
            const d = await fetchHomepageData(uin, ck);
            const creator = d && d.creator;
            const lvList = (creator && Array.isArray(creator.lvinfo) ? creator.lvinfo : []);
            const hasVipIcon = lvList.some((it) => {
              const icon = String((it && (it.iconurl || it.icon)) || '').toLowerCase();
              return icon.indexOf('vip') >= 0 || icon.indexOf('svip') >= 0 || icon.indexOf('green') >= 0;
            });
            if (hasVipIcon || Number((creator && (creator.is_vip || creator.vip)) || 0) > 0) {
              return { isVip: true, label: 'QQ 音乐绿钻' };
            }
          } catch (_e) {}
          return null;
        },
        logout() { savedCookie = ''; },
      },
      'library@1': {
        async getUserPlaylists() { return (await loadUserLibrary(true)).playlists; },
        async getUserLibrary() {
          const { playlists, likedSongs } = await loadUserLibrary(false);
          return { sourceId: 'qqmusic', playlists, playlistGroups: summarizeGroups(playlists), likedSongs, albums: [], artists: [], recentSongs: [] };
        },
        async getLikedSongs() {
          const fav = await getPlaylistDetail('qqmusic:fav:201').catch(() => null);
          return fav ? fav.tracks.slice(0, 100) : [];
        },
      },
    },
  });
}

module.exports = { activate };
