// 酷我音乐全能力 .codaplugin 扩展：支持飙升/热歌榜、精选歌单、四类搜索、歌手/专辑/歌单详情、公开流、官方歌词、热评与实时热搜词。

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';

// 酷我官方 mobi 接口查询参数加密：参考 musicdl/kuwoutils 的 64 位变体 DES。
// 使用 32 位高低半区实现，避免部分插件宿主缺少 BigInt。
const KUWO_ARRAYLS = [1, 1, 2, 2, 2, 2, 2, 2, 1, 2, 2, 2, 2, 2, 2, 1];
const KUWO_ARRAYLSMASK = [0, 0x100001, 0x300003];
const KUWO_ARRAYE = [31, 0, 1, 2, 3, 4, -1, -1, 3, 4, 5, 6, 7, 8, -1, -1, 7, 8, 9, 10, 11, 12, -1, -1, 11, 12, 13, 14, 15, 16, -1, -1, 15, 16, 17, 18, 19, 20, -1, -1, 19, 20, 21, 22, 23, 24, -1, -1, 23, 24, 25, 26, 27, 28, -1, -1, 27, 28, 29, 30, 31, 30, -1, -1];
const KUWO_ARRAYIP1 = [39, 7, 47, 15, 55, 23, 63, 31, 38, 6, 46, 14, 54, 22, 62, 30, 37, 5, 45, 13, 53, 21, 61, 29, 36, 4, 44, 12, 52, 20, 60, 28, 35, 3, 43, 11, 51, 19, 59, 27, 34, 2, 42, 10, 50, 18, 58, 26, 33, 1, 41, 9, 49, 17, 57, 25, 32, 0, 40, 8, 48, 16, 56, 24];
const KUWO_ARRAYIP2 = [57, 49, 41, 33, 25, 17, 9, 1, 59, 51, 43, 35, 27, 19, 11, 3, 61, 53, 45, 37, 29, 21, 13, 5, 63, 55, 47, 39, 31, 23, 15, 7, 56, 48, 40, 32, 24, 16, 8, 0, 58, 50, 42, 34, 26, 18, 10, 2, 60, 52, 44, 36, 28, 20, 12, 4, 62, 54, 46, 38, 30, 22, 14, 6];
const KUWO_ARRAYP = [15, 6, 19, 20, 28, 11, 27, 16, 0, 14, 22, 25, 4, 17, 30, 9, 1, 7, 23, 13, 31, 26, 2, 8, 18, 12, 29, 5, 21, 10, 3, 24];
const KUWO_ARRAYPC1 = [56, 48, 40, 32, 24, 16, 8, 0, 57, 49, 41, 33, 25, 17, 9, 1, 58, 50, 42, 34, 26, 18, 10, 2, 59, 51, 43, 35, 62, 54, 46, 38, 30, 22, 14, 6, 61, 53, 45, 37, 29, 21, 13, 5, 60, 52, 44, 36, 28, 20, 12, 4, 27, 19, 11, 3];
const KUWO_ARRAYPC2 = [13, 16, 10, 23, 0, 4, -1, -1, 2, 27, 14, 5, 20, 9, -1, -1, 22, 18, 11, 3, 25, 7, -1, -1, 15, 6, 26, 19, 12, 1, -1, -1, 40, 51, 30, 36, 46, 54, -1, -1, 29, 39, 50, 44, 32, 47, -1, -1, 43, 48, 38, 55, 33, 52, -1, -1, 45, 41, 49, 35, 28, 31, -1, -1];
const KUWO_SBOX = [
  [14,4,3,15,2,13,5,3,13,14,6,9,11,2,0,5,4,1,10,12,15,6,9,10,1,8,12,7,8,11,7,0,0,15,10,5,14,4,9,10,7,8,12,3,13,1,3,6,15,12,6,11,2,9,5,0,4,2,11,14,1,7,8,13],
  [15,0,9,5,6,10,12,9,8,7,2,12,3,13,5,2,1,14,7,8,11,4,0,3,14,11,13,6,4,1,10,15,3,13,12,11,15,3,6,0,4,10,1,7,8,4,11,14,13,8,0,6,2,15,9,5,7,1,10,12,14,2,5,9],
  [10,13,1,11,6,8,11,5,9,4,12,2,15,3,2,14,0,6,13,1,3,15,4,10,14,9,7,12,5,0,8,7,13,1,2,4,3,6,12,11,0,13,5,14,6,8,15,2,7,10,8,15,4,9,11,5,9,0,14,3,10,7,1,12],
  [7,10,1,15,0,12,11,5,14,9,8,3,9,7,4,8,13,6,2,1,6,11,12,2,3,0,5,14,10,13,15,4,13,3,4,9,6,10,1,12,11,0,2,5,0,13,14,2,8,15,7,4,15,1,10,7,5,6,12,11,3,8,9,14],
  [2,4,8,15,7,10,13,6,4,1,3,12,11,7,14,0,12,2,5,9,10,13,0,3,1,11,15,5,6,8,9,14,14,11,5,6,4,1,3,10,2,12,15,0,13,2,8,5,11,8,0,15,7,14,9,4,12,7,10,9,1,13,6,3],
  [12,9,0,7,9,2,14,1,10,15,3,4,6,12,5,11,1,14,13,0,2,8,7,13,15,5,4,10,8,3,11,6,10,4,6,11,7,9,0,6,4,2,13,1,9,15,3,8,15,3,1,14,12,5,11,0,2,12,14,7,5,10,8,13],
  [4,1,3,10,15,12,5,0,2,11,9,6,8,7,6,9,11,4,12,15,0,3,10,5,14,13,7,8,13,14,1,2,13,6,14,9,4,1,2,14,11,13,5,0,1,10,8,3,0,11,3,5,9,4,15,2,7,8,12,15,10,7,6,12],
  [13,7,10,0,6,9,5,15,8,4,3,10,11,14,12,5,2,11,9,6,15,12,0,3,4,1,14,13,1,2,7,8,1,2,12,15,10,4,0,3,13,14,6,9,7,8,9,6,15,1,5,12,3,10,14,5,8,7,11,0,4,13,2,11],
];

function kuwoShl64(x, s) {
  if (s === 0) return { hi: x.hi >>> 0, lo: x.lo >>> 0 };
  if (s >= 32) return { hi: (x.lo << (s - 32)) >>> 0, lo: 0 };
  return { hi: ((x.hi << s) | (x.lo >>> (32 - s))) >>> 0, lo: (x.lo << s) >>> 0 };
}
function kuwoShr64(x, s) {
  if (s === 0) return { hi: x.hi >>> 0, lo: x.lo >>> 0 };
  if (s >= 32) return { hi: 0, lo: x.hi >>> (s - 32) };
  return { hi: x.hi >>> s, lo: ((x.lo >>> s) | (x.hi << (32 - s))) >>> 0 };
}
function kuwoOr64(a, b) { return { hi: (a.hi | b.hi) >>> 0, lo: (a.lo | b.lo) >>> 0 }; }
function kuwoXor64(a, b) { return { hi: (a.hi ^ b.hi) >>> 0, lo: (a.lo ^ b.lo) >>> 0 }; }
function kuwoBit64(x, idx) {
  return idx < 32 ? (x.lo >>> idx) & 1 : (x.hi >>> (idx - 32)) & 1;
}
function kuwoBitTransform64(map, input) {
  let hi = 0;
  let lo = 0;
  for (let i = 0; i < map.length; i++) {
    const idx = map[i];
    if (idx >= 0 && kuwoBit64(input, idx)) {
      if (i < 32) lo = (lo | (1 << i)) >>> 0;
      else hi = (hi | (1 << (i - 32))) >>> 0;
    }
  }
  return { hi, lo };
}
function kuwoBitTransform32(map, value) {
  let out = 0;
  for (let i = 0; i < map.length; i++) {
    const idx = map[i];
    if (idx >= 0 && ((value >>> idx) & 1)) out = (out | (1 << i)) >>> 0;
  }
  return out >>> 0;
}
function kuwoRotStep(x, r) {
  const mask = KUWO_ARRAYLSMASK[r];
  const lowMasked = { hi: 0, lo: (x.lo & mask) >>> 0 };
  const lowRest = { hi: x.hi >>> 0, lo: (x.lo & (~mask >>> 0)) >>> 0 };
  return kuwoOr64(kuwoShl64(lowMasked, 28 - r), kuwoShr64(lowRest, r));
}
function kuwoSubkeys(keyBytes) {
  let long = { hi: 0, lo: 0 };
  for (let i = 0; i < 8; i++) {
    if (i < 4) long.lo = (long.lo | ((keyBytes[i] & 0xFF) << (i * 8))) >>> 0;
    else long.hi = (long.hi | ((keyBytes[i] & 0xFF) << ((i - 4) * 8))) >>> 0;
  }
  let state = kuwoBitTransform64(KUWO_ARRAYPC1, long);
  const states = [state];
  for (let i = 0; i < 16; i++) {
    state = kuwoRotStep(state, KUWO_ARRAYLS[i]);
    states.push(state);
  }
  return states.slice(1).map((item) => kuwoBitTransform64(KUWO_ARRAYPC2, item));
}
const KUWO_QUERY_ROUND_KEYS = kuwoSubkeys([121, 108, 122, 115, 120, 107, 119, 109]); // "ylzsxkwm"
function kuwoDes64(roundKeys, input) {
  const ip = kuwoBitTransform64(KUWO_ARRAYIP2, input);
  let left = ip.lo;
  let right = ip.hi;
  for (let i = 0; i < 16; i++) {
    const expanded = kuwoBitTransform64(KUWO_ARRAYE, { hi: 0, lo: right });
    const mixed = kuwoXor64(expanded, roundKeys[i]);
    const bytes = [
      mixed.lo & 0xFF, (mixed.lo >>> 8) & 0xFF, (mixed.lo >>> 16) & 0xFF, (mixed.lo >>> 24) & 0xFF,
      mixed.hi & 0xFF, (mixed.hi >>> 8) & 0xFF, (mixed.hi >>> 16) & 0xFF, (mixed.hi >>> 24) & 0xFF,
    ];
    let sOut = 0;
    for (let j = 7; j >= 0; j--) sOut = ((sOut << 4) | (KUWO_SBOX[j][bytes[j]] & 0xF)) >>> 0;
    const permuted = kuwoBitTransform32(KUWO_ARRAYP, sOut);
    const nextRight = (left ^ permuted) >>> 0;
    left = right;
    right = nextRight;
  }
  return kuwoBitTransform64(KUWO_ARRAYIP1, { hi: left >>> 0, lo: right >>> 0 });
}
function kuwoEncryptBytes(bytes) {
  const input = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
  const blockCount = Math.floor(input.length / 8);
  const out = [];
  for (let block = 0; block <= blockCount; block++) {
    let lo = 0;
    let hi = 0;
    const offset = block * 8;
    for (let i = 0; i < 8; i++) {
      const byte = offset + i < input.length ? input[offset + i] & 0xFF : 0;
      if (i < 4) lo = (lo | (byte << (i * 8))) >>> 0;
      else hi = (hi | (byte << ((i - 4) * 8))) >>> 0;
    }
    const result = kuwoDes64(KUWO_QUERY_ROUND_KEYS, { hi, lo });
    for (let i = 0; i < 4; i++) out.push((result.lo >>> (i * 8)) & 0xFF);
    for (let i = 0; i < 4; i++) out.push((result.hi >>> (i * 8)) & 0xFF);
  }
  return out;
}

function normalizeUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s.startsWith('//')) return 'https:' + s;
  if (s.startsWith('http://')) return 'https://' + s.slice(7);
  return s;
}

function upgradeKuwoCover(shortPic, fallback) {
  const s = String(shortPic || '').trim();
  if (s) {
    if (s.startsWith('http')) return normalizeUrl(s);
    const up = s.startsWith('120/') ? '500/' + s.slice(4) : s;
    return 'https://img1.kuwo.cn/star/albumcover/' + up;
  }
  const fb = String(fallback || '').trim();
  return fb.startsWith('http') ? normalizeUrl(fb) : '';
}

function cleanEntities(raw) {
  return String(raw || '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .trim();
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

function parseLooseJson(rawText) {
  const txt = String(rawText || '').trim();
  if (!txt) return null;
  try { return JSON.parse(txt); } catch (_e) {}
  try {
    const normalized = txt.replace(/'([^'\\]*(?:\\.[^'\\]*)*)'/g, (_m, inner) => '"' + inner.replace(/"/g, '\\"') + '"');
    return JSON.parse(normalized);
  } catch (_e) { return null; }
}

function normalizePopularity(raw) {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return Math.min(100, Math.max(0, n));
}

function parseSong(item) {
  if (!item || typeof item !== 'object') return null;
  const rawId = String(item.MUSICRID || item.DC_TARGETID || item.musicrid || item.id || '');
  const id = rawId.replace(/^MUSIC_/, '').trim();
  const title = cleanEntities(item.SONGNAME || item.NAME || item.name || '');
  if (!id || !title) return null;
  const artistRaw = cleanEntities(item.ARTIST || item.artist || '未知歌手');
  const artists = artistRaw.split('&').map((x) => x.trim()).filter(Boolean);
  const artistId = String(item.ARTISTID || item.artistid || '');
  const album = cleanEntities(item.ALBUM || item.album || '');
  const albumId = String(item.ALBUMID || item.albumid || '');
  const dur = Number(item.DURATION || item.duration || 0) || 0;
  const popularity = normalizePopularity(item.score100 !== undefined ? item.score100 : item.SCORE100);
  const track = {
    id,
    sourceId: 'kuwo',
    sourceName: '酷我音乐',
    title,
    artistId,
    artists: artists.length > 0 ? artists : ['未知歌手'],
    album: { id: albumId, name: album },
    albumId,
    albumName: album,
    durationMs: dur * 1000,
    coverUrl: upgradeKuwoCover(item.web_albumpic_short || item.albumpic, item.hts_MVPIC || item.pic),
  };
  if (popularity !== undefined) track.popularity = popularity;
  return track;
}

function activate(coda) {
  let savedCookie = '';
  let sessionVersion = 0;
  const libraryCache = { key: '', value: null, at: 0 };

  function sessionUser(cookie) {
    const uid = getCookieVal(cookie, 'userid') || getCookieVal(cookie, 'uid');
    return /^[1-9]\d*$/.test(uid) && getCookieVal(cookie, 'kw_token') ? uid : '';
  }

  async function getJson(url, timeout, extraHeaders, cookie = savedCookie) {
    const headers = Object.assign({ 'User-Agent': UA, Referer: 'https://www.kuwo.cn/' }, extraHeaders || {});
    if (cookie) headers.Cookie = cookie;
    const budget = timeout || 8500;
    const start = Date.now();
    let res;
    try {
      res = await coda.net.fetch(url, { cookies: false, headers, timeout: budget });
    } catch (error) {
      // 公开元数据只在连接很快中断时重试一次，沿用原有总时间预算。
      const elapsed = Date.now() - start;
      if (elapsed >= 1200 || cookie || !url.startsWith('https://search.kuwo.cn/')) throw error;
      res = await coda.net.fetch(url, { cookies: false, headers, timeout: budget - elapsed });
    }
    if (res.status >= 400) throw Object.assign(new Error('上游请求失败 HTTP ' + res.status), { status: res.status });
    return parseLooseJson(await res.text());
  }

  function encryptKuwoQuery(query) {
    const bytes = coda.codec.utf8.encode(String(query || ''));
    return coda.codec.base64.encode(new Uint8Array(kuwoEncryptBytes(bytes)));
  }

  function parseMobiReply(text) {
    const raw = String(text || '');
    const formatMatch = /(?:^|[\r\n])format=([^\r\n]+)/i.exec(raw);
    const bitrateMatch = /(?:^|[\r\n])bitrate=([^\r\n]+)/i.exec(raw);
    const urlMatch = /(?:^|[\r\n])url=([^\r\n]+)/i.exec(raw);
    const url = urlMatch ? normalizeUrl(urlMatch[1].trim()) : '';
    if (!/^https?:\/\//i.test(url)) return null;
    const format = String(formatMatch ? formatMatch[1] : '').trim().toLowerCase();
    const bitrate = Number(bitrateMatch ? bitrateMatch[1] : 0) || 0;
    let quality = 'standard';
    let bitrateValue = 128000;
    if (format === 'flac') {
      quality = 'lossless';
      bitrateValue = Math.max(999000, bitrate * 1000);
    } else if (format === 'mp3' && bitrate >= 320) {
      quality = 'exhigh';
      bitrateValue = 320000;
    } else if (bitrate >= 320) {
      quality = 'exhigh';
      bitrateValue = 320000;
    }
    return {
      url,
      quality,
      bitrate: bitrateValue,
      format: format || 'mp3',
      isTrial: false,
      resolvedBy: '酷我音乐',
    };
  }

  async function fetchMobiAudio(id, quality, timeout, cookie) {
    const req = quality === 'lossless'
      ? { format: 'flac', br: '2000kflac' }
      : (quality === 'exhigh' ? { format: 'mp3', br: '320kmp3' } : { format: 'mp3', br: '128kmp3' });
    const query = 'user=' + (sessionUser(cookie) || '0')
      + '&corp=kuwo&source=kwplayer_ar_5.1.0.0_B_jiakong_vh.apk&p2p=1&type=convert_url2&sig=0&format='
      + req.format + '&br=' + req.br + '&rid=' + encodeURIComponent(id);
    const headers = { 'User-Agent': 'okhttp/3.10.0', Referer: 'https://www.kuwo.cn/' };
    if (cookie) headers.Cookie = cookie;
    const res = await coda.net.fetch('https://mobi.kuwo.cn/mobi.s?f=kuwo&q=' + encodeURIComponent(encryptKuwoQuery(query)), {
      cookies: false,
      headers,
      timeout: timeout || 9000,
    });
    if (!res.ok) {
      const error = new Error('酷我移动取流接口 HTTP ' + res.status);
      error.status = res.status;
      throw error;
    }
    return parseMobiReply(await res.text());
  }

  function kuwoLibraryHeaders() {
    const token = getCookieVal(savedCookie, 'kw_token');
    return token ? { csrf: token, Referer: 'https://www.kuwo.cn/' } : { Referer: 'https://www.kuwo.cn/' };
  }

  async function getKuwoUserPlaylists() {
    const uid = getCookieVal(savedCookie, 'userid') || getCookieVal(savedCookie, 'uid');
    const token = getCookieVal(savedCookie, 'kw_token');
    if (!uid || !token) return [];
    const data = await getJson('https://www.kuwo.cn/api/www/user/playlist?uid=' + encodeURIComponent(uid)
      + '&pn=1&rn=100&httpsStatus=1', 9000, kuwoLibraryHeaders());
    const list = (data && data.data && Array.isArray(data.data.playlist) && data.data.playlist) || [];
    return list.map((pl) => {
      const id = String((pl && (pl.id || pl.playlistId || pl.pid)) || '').trim();
      const name = cleanEntities((pl && (pl.name || pl.title)) || '');
      if (!id || !name) return null;
      const trackCount = Number((pl && (pl.total || pl.songnum || pl.musicNum)) || 0) || 0;
      return {
        id: String(id), sourceId: 'kuwo', sourceName: '酷我音乐', name, title: name,
        coverUrl: upgradeKuwoCover(pl.pic || pl.img || '', pl.hts_MVPIC || ''),
        creatorName: cleanEntities((pl && (pl.uname || pl.nickname)) || ''),
        trackCount,
        isPersonalized: true,
        groupId: 'kuwo:library',
        groupName: '我的歌单',
      };
    }).filter(Boolean);
  }

  async function getKuwoLibraryPlaylistDetail(pid) {
    const data = await getJson('https://www.kuwo.cn/api/www/playlist/playListInfo?pid=' + encodeURIComponent(pid)
      + '&pn=1&rn=1000&httpsStatus=1', 10000, kuwoLibraryHeaders());
    const info = (data && data.data) || {};
    const list = (info.musicList || info.musiclist || info.songs || []);
    if (!Array.isArray(list) || list.length === 0) return null;
    const tracks = list.map(parseSong).filter(Boolean);
    return {
      id: String(pid), sourceId: 'kuwo', sourceName: '酷我音乐',
      name: cleanEntities(info.name || info.title || '酷我歌单'),
      title: cleanEntities(info.name || info.title || '酷我歌单'),
      coverUrl: normalizeUrl(info.pic || info.img || ''),
      description: cleanEntities(info.info || info.description || ''),
      trackCount: tracks.length, tracks, songs: tracks,
    };
  }

  async function searchArtists(keyword, limit) {
    const rn = Math.min(Math.max(Number(limit) || 12, 1), 15);
    const data = await getJson('https://search.kuwo.cn/r.s?client=kt&all=' + encodeURIComponent(String(keyword || '')) + '&ft=artist&cluster=0&strategy=2012&rformat=json&encoding=utf8&mobi=1&pn=0&rn=' + rn, 4500);
    const basePic = String((data && data.BASEPICPATH) || 'https://img1.kuwo.cn/star/starheads/');
    const items = ((data && data.abslist) || []).map((row) => {
      const id = String(row.ARTISTID || '');
      const name = cleanEntities(row.ARTIST || '');
      if (!id || !name) return null;
      const rel = String(row.hts_PICPATH || row.PICPATH || '');
      const av = rel.startsWith('http') ? normalizeUrl(rel) : (rel ? normalizeUrl(basePic + rel) : '');
      return { id, sourceId: 'kuwo', sourceName: '酷我音乐', name, avatarUrl: av, coverUrl: av };
    }).filter(Boolean);
    return { items, total: items.length, hasMore: false };
  }

  async function searchAlbums(keyword, limit) {
    const rn = Math.min(Math.max(Number(limit) || 12, 1), 15);
    const data = await getJson('https://search.kuwo.cn/r.s?all=' + encodeURIComponent(String(keyword || '')) + '&ft=album&rformat=json&encoding=utf8&pcjson=1&pn=0&rn=' + rn);
    const items = ((data && data.albumlist) || []).map((row) => {
      const id = String(row.albumid || row.DC_TARGETID || '');
      const title = cleanEntities(row.name || '');
      if (!id || !title) return null;
      const artist = cleanEntities(row.artist || '酷我音乐');
      return {
        id, sourceId: 'kuwo', sourceName: '酷我音乐', title, name: title,
        artistId: String(row.artistid || ''), artistName: artist, artists: [artist],
        coverUrl: upgradeKuwoCover(row.pic, ''),
        publishDate: String(row.pub || ''),
      };
    }).filter(Boolean);
    return { items, total: items.length, hasMore: false };
  }

  async function searchPlaylists(keyword, limit) {
    const rn = Math.min(Math.max(Number(limit) || 15, 1), 20);
    const data = await getJson('https://search.kuwo.cn/r.s?all=' + encodeURIComponent(String(keyword || '')) + '&ft=playlist&rformat=json&encoding=utf8&pcjson=1&pn=0&rn=' + rn);
    const items = ((data && data.abslist) || []).map((row) => {
      const id = String(row.playlistid || row.id || '');
      const name = cleanEntities(row.name || '');
      if (!id || !name) return null;
      return {
        id, sourceId: 'kuwo', sourceName: '酷我音乐', name, title: name,
        coverUrl: normalizeUrl(row.pic || ''),
        creatorName: cleanEntities(row.nickname || ''),
        trackCount: Number(row.songnum || 0) || 0,
        playCount: Number(row.playcnt || 0) || 0,
      };
    }).filter(Boolean);
    return { items, total: items.length, hasMore: false };
  }

  coda.sources.register({
    id: 'kuwo',
    capabilities: {
      'recommendations@1': {
        async getRecommendations() {
          // 榜单与精选歌单相互独立，同时获取，单个接口失败仍可展示其他结果。
          const lists = await Promise.all([93, 16].map((id) =>
            getJson('https://kbangserver.kuwo.cn/ksong.s?from=pc&fmt=json&pn=0&rn=12&type=bang&data=content&id=' +
              id + '&show_copyright_off=0&pcmp4=1&isbang=1').catch(() => null)
          ).concat([
            getJson('https://wapi.kuwo.cn/api/pc/classify/playlist/getRcmPlayList?loginUid=0&loginSid=0&appUid=76039576&pn=1&rn=12&order=hot')
              .catch(() => null),
          ]));
          if (!lists.some(Boolean)) throw new Error('暂时无法获取推荐');
          const songs = [];
          for (const data of lists.slice(0, 2)) {
            for (const row of (data && data.musiclist) || []) {
              const song = parseSong(row);
              if (song) songs.push(song);
            }
          }
          const pData = lists[2];
          let playlists = [];
          try {
            playlists = (((pData && pData.data && pData.data.data) || [])).map((it) => {
              const id = String(it.id || '');
              const name = cleanEntities(it.name || '');
              if (!id || !name) return null;
              return {
                id, sourceId: 'kuwo', sourceName: '酷我音乐', name, title: name,
                coverUrl: normalizeUrl(it.img || ''),
                creator: cleanEntities(it.uname || '酷我官方'),
                trackCount: Number(it.total || 0) || 0,
                playCount: Number(it.listencnt || 0) || 0,
                description: String(it.desc || ''),
              };
            }).filter(Boolean);
          } catch (_e) {}
          return { songs, playlists, albums: [] };
        },
      },
      'explore@1': {
        async getHotKeywords() {
          try {
            const data = await getJson('https://hotword.kuwo.cn/hotword.s?prod=kwplayer_ar_9.3.0.1&corp=kuwo&newver=2&vipver=9.3.0.1&source=kwplayer_ar_9.3.0.1_40.apk&p2p=1&notrace=0&uid=0&ver=kwplayer_ar_9.3.0.1&plat=ar&rformat=json&encoding=utf8&tabid=1', 6000);
            return ((data && data.tagvalue) || []).map((x) => String(x.key || '')).filter(Boolean).slice(0, 24);
          } catch (_e) { return []; }
        },
      },
      'search@1': {
        async searchSongs(keyword, limit, offset) {
          const rn = Math.min(Math.max(Number(limit) || 20, 1), 30);
          const pn = Math.floor((Number(offset) || 0) / rn);
          // 采用 client=kt + strategy=2012 + mobi=1 快速协议（实测 ~140ms，规避旧 pcjson 接口 5.5s 限速超时）
          const data = await getJson('https://search.kuwo.cn/r.s?client=kt&all=' + encodeURIComponent(String(keyword || '')) + '&pn=' + pn + '&rn=' + rn + '&uid=794762570&ver=kwplayer_ar_9.2.2.1&vipver=1&show_copyright_off=1&newver=1&ft=music&cluster=0&strategy=2012&encoding=utf8&rformat=json&vermerge=1&mobi=1&issubtitle=1', 4500);
          const items = ((data && data.abslist) || []).map(parseSong).filter(Boolean);
          return { items, total: items.length, hasMore: false };
        },
        searchArtists,
        searchAlbums,
        searchPlaylists,
      },
      'catalog@1': {
        async getPlaylistDetail(entity) {
          const pid = (typeof entity === 'string' ? entity : String((entity && entity.id) || '')).trim();
          if (!pid) return null;
          const data = await getJson('https://nplserver.kuwo.cn/pl.svc?op=getlistinfo&pid=' + encodeURIComponent(pid) + '&pn=0&rn=60&encode=utf8&keyset=pl2012&identity=kuwo&pcmp4=1&vipver=MUSIC_9.0.5.0_W1&newver=1', 9000);
          if (!data || !Array.isArray(data.musiclist) || data.musiclist.length === 0) {
            const privateDetail = await getKuwoLibraryPlaylistDetail(pid).catch(() => null);
            if (privateDetail) return privateDetail;
          }
          if (!data) return null;
          const title = cleanEntities(data.title || '酷我歌单');
          const tracks = ((data && data.musiclist) || []).map(parseSong).filter(Boolean);
          return {
            id: pid, sourceId: 'kuwo', sourceName: '酷我音乐', name: title, title,
            coverUrl: normalizeUrl(data.pic || ''),
            description: cleanEntities(data.info || ''),
            trackCount: tracks.length, tracks, songs: tracks,
          };
        },
        async getArtistDetail(entity) {
          let artistId = String((entity && entity.id) || '').trim();
          const fallbackName = String((entity && entity.name) || '').trim();
          if (!/^\d+$/.test(artistId)) {
            const q = fallbackName || artistId;
            if (!q) return null;
            const hits = (await searchArtists(q, 5)).items || [];
            if (!hits[0]) return null;
            artistId = hits[0].id;
          }
          const [info, songsData, alData] = await Promise.all([
            getJson('https://search.kuwo.cn/r.s?stype=artistinfo&artistid=' + artistId + '&encoding=utf8').catch(() => null),
            getJson('https://search.kuwo.cn/r.s?stype=artist2music&artistid=' + artistId + '&pn=0&rn=30&encoding=utf8').catch(() => null),
            getJson('https://search.kuwo.cn/r.s?stype=albumlist&artistid=' + artistId + '&pn=0&rn=20&encoding=utf8').catch(() => null),
          ]);
          const name = cleanEntities((info && info.name) || fallbackName || '');
          if (!name) return null;
          const rawPic = String((info && (info.hts_pic || info.pic)) || '');
          const avatarUrl = rawPic.startsWith('http') ? normalizeUrl(rawPic) : (rawPic ? 'https://img1.kuwo.cn/star/starheads/' + rawPic : '');
          const hotSongs = ((songsData && songsData.musiclist) || []).map(parseSong).filter(Boolean);
          const albums = ((alData && alData.albumlist) || []).map((al) => {
            const aid = String(al.albumid || '');
            const aname = cleanEntities(al.name || '');
            if (!aid || !aname) return null;
            return {
              id: aid, sourceId: 'kuwo', sourceName: '酷我音乐', title: aname, name: aname,
              artistId, artistName: name, artists: [name],
              coverUrl: upgradeKuwoCover(al.pic, ''), publishDate: String(al.pub || ''),
            };
          }).filter(Boolean);
          const briefDesc = cleanEntities((info && info.info) || '');
          return {
            id: artistId, sourceId: 'kuwo', sourceName: '酷我音乐', name,
            aliases: info && info.aartist ? [cleanEntities(info.aartist)] : [],
            avatarUrl, coverUrl: avatarUrl,
            musicSize: Number((info && info.musicnum) || hotSongs.length) || hotSongs.length,
            albumSize: Number((info && info.albumnum) || albums.length) || albums.length,
            briefDesc, artist: { id: artistId, name, coverUrl: avatarUrl, description: briefDesc },
            hotSongs, songs: hotSongs, albums,
          };
        },
        async getAlbumDetail(entity) {
          let albumId = String((entity && entity.id) || '').trim();
          const fallbackName = String((entity && entity.name) || '').trim();
          if (!/^\d+$/.test(albumId)) {
            const q = fallbackName || albumId;
            if (!q) return null;
            const hits = (await searchAlbums(q, 5)).items || [];
            if (!hits[0]) return null;
            albumId = hits[0].id;
          }
          const data = await getJson('https://search.kuwo.cn/r.s?stype=albuminfo&albumid=' + albumId + '&encoding=utf8', 9000);
          if (!data) return null;
          const title = cleanEntities(data.name || fallbackName || '');
          if (!title) return null;
          const coverUrl = upgradeKuwoCover(data.pic || data.img, '');
          const artistName = cleanEntities(data.artist || '未知歌手');
          const songs = ((data.musiclist) || []).map((row) => {
            const s = parseSong(row);
            if (s && !s.coverUrl) s.coverUrl = coverUrl;
            return s;
          }).filter(Boolean);
          const description = cleanEntities(data.info || '');
          return {
            id: albumId, sourceId: 'kuwo', sourceName: '酷我音乐', title, name: title, coverUrl,
            artistId: String(data.artistid || ''), artistName, artists: [artistName],
            publishDate: String(data.pub || ''), company: cleanEntities(data.company || ''),
            description, trackCount: songs.length,
            album: { id: albumId, title, coverUrl, description }, songs, tracks: songs,
          };
        },
      },
      'playback.audio@1': {
        async getTrackQualities() {
          return [
            { id: 'lossless', label: '无损 FLAC', detail: 'FLAC 16bit（按曲目授权）', badge: 'FLAC', bitrateKbps: 999, requiresVip: true, available: true, selectable: true },
            { id: 'exhigh', label: '高品 MP3', detail: '320 kbps', badge: '320k', bitrateKbps: 320, requiresVip: false, available: true, selectable: true },
            { id: 'standard', label: '标准 MP3', detail: '128 kbps', badge: '128k', bitrateKbps: 128, requiresVip: false, available: true, selectable: true },
          ];
        },
        async getAudioSource(song, quality) {
          const cookie = savedCookie;
          const version = sessionVersion;
          const changed = { unavailable: true, reason: 'login_required', message: '酷我账号已变化，请重新播放' };
          const id = String((song && song.id) || '').replace(/^MUSIC_/, '');
          if (!id) return { unavailable: true, reason: 'unavailable', message: '酷我音乐缺少有效的曲目 RID' };
          const requested = String(quality || 'exhigh').toLowerCase();
          const order = requested === 'lossless' || requested === 'jymaster' || requested === 'hires'
            ? ['lossless', 'exhigh', 'standard']
            : (requested === 'standard' ? ['standard'] : ['exhigh', 'standard']);
          let lastError = null;
          let fullFallback = null;
          let received = false;
          let rateLimited = false;
          const deadline = Date.now() + 4000;
          for (let i = 0; i < order.length; i++) {
            const tier = order[i];
            const remaining = deadline - Date.now();
            if (fullFallback && (remaining < 400 || tier === 'standard')) break;
            try {
              const hit = await fetchMobiAudio(id, tier, fullFallback ? remaining : 9000, cookie);
              if (version !== sessionVersion) return changed;
              received = true;
              if (!hit?.url) continue;
              // 无损请求直接回落 128k 时，继续核对同一会话的 320k 档。
              if (!fullFallback || hit.bitrate > fullFallback.bitrate) fullFallback = hit;
              if (hit.quality === tier || fullFallback.quality !== 'standard') break;
            } catch (error) {
              if (version !== sessionVersion) return changed;
              if (error.status === 401 || error.status === 403) {
                return { unavailable: true, reason: error.status === 401 ? 'login_required' : 'vip_required', message: '酷我音乐拒绝了当前播放授权' };
              }
              if (error.status === 429) rateLimited = true;
              lastError = error;
            }
          }
          if (fullFallback) return fullFallback;
          // 旧版公开接口作为兜底；被曲目授权拒绝时仍由上方 mobi 接口给出更准确结果。
          const wantHigh = requested === 'exhigh' || requested === 'lossless' || requested === 'hires' || requested === 'jymaster';
          const brParam = wantHigh ? '&br=320kmp3' : '&br=128kmp3';
          try {
            const base = 'https://antiserver.kuwo.cn/anti.s?type=convert_url3&rid=' + encodeURIComponent(id) + '&format=mp3';
            let data = await getJson(base + brParam, 8000, undefined, cookie);
            if (version !== sessionVersion) return changed;
            if (data && typeof data === 'object') received = true;
            else if (!lastError) lastError = new Error('酷我备用接口返回非 JSON 响应');
            let url = String((data && data.url) || '');
            if (!url.startsWith('http') && wantHigh) {
              data = await getJson(base, 8000, undefined, cookie);
              if (version !== sessionVersion) return changed;
              if (data && typeof data === 'object') received = true;
              else if (!lastError) lastError = new Error('酷我备用接口返回非 JSON 响应');
              url = String((data && data.url) || '');
            }
            if (url.startsWith('http')) {
              const resolvedHigh = wantHigh && String(url).includes('320');
              return {
                url: normalizeUrl(url),
                quality: resolvedHigh ? 'exhigh' : 'standard',
                bitrate: resolvedHigh ? 320000 : 128000,
                isTrial: false,
                resolvedBy: '酷我音乐',
              };
            }
          } catch (error) {
            if (error && error.status === 429) rateLimited = true;
            lastError = error;
          }
          if (version !== sessionVersion) return changed;
          if (cookie && /refuse|denied|权限|会员/i.test(String(lastError && lastError.message || ''))) {
            return { unavailable: true, reason: 'login_required', message: '酷我音乐未接受当前播放授权，请重新登录' };
          }
          if (rateLimited) {
            return { unavailable: true, reason: 'rate_limited', message: '酷我音乐播放接口请求过于频繁，请稍后重试' };
          }
          if (!received && lastError) {
            return { unavailable: true, reason: 'network_error', message: '酷我音乐播放服务暂时无法连接，请稍后重试' };
          }
          return { unavailable: true, reason: 'copyright_restricted', message: '酷我音乐该曲目受版权或会员限制，暂无法播放' };
        },
      },
      'lyrics@1': {
        async getLyrics(song) {
          const id = String((song && song.id) || '').replace(/^MUSIC_/, '');
          if (!id) return null;
          const data = await getJson('https://www.kuwo.cn/openapi/v1/www/lyric/getlyric?musicId=' + encodeURIComponent(id), 7000);
          const list = data && data.data && data.data.lrclist;
          if (!Array.isArray(list) || list.length === 0) return null;
          const fmtTime = (rawSec) => {
            const sec = Math.max(0, Number(rawSec || 0) || 0);
            const m = String(Math.floor(sec / 60)).padStart(2, '0');
            const s = (sec - Math.floor(sec / 60) * 60).toFixed(2).padStart(5, '0');
            return '[' + m + ':' + s + ']';
          };
          const hasCjk = (s) => /[\u3400-\u9fff]/.test(s);
          const isTransNotice = (s) => /以下歌词翻译由|翻译提供|歌词翻译/i.test(s);
          const items = list.map((it) => ({
            time: Math.max(0, Number(it && it.time) || 0),
            text: cleanEntities((it && it.lineLyric) || ''),
          }));

          // 酷我双语歌词经典格式（错位交错）：偶数行 2k 为原文（时间 t_k），奇数行 2k+1 为其译文（时间 t_{k+1}，与下一原文行时间一致）。
          if (items.length >= 6 && items.length % 2 === 0) {
            const pairCount = items.length / 2;
            let shiftedMatches = 0;
            let distinctWithinPair = 0;
            let oddCjk = 0;
            let evenNonCjk = 0;
            for (let k = 0; k < pairCount; k++) {
              const orig = items[2 * k];
              const trans = items[2 * k + 1];
              if (k + 1 < pairCount) {
                if (Math.abs(trans.time - items[2 * k + 2].time) <= 0.025) shiftedMatches++;
                if (Math.abs(orig.time - trans.time) > 0.025) distinctWithinPair++;
              }
              if (trans.text && hasCjk(trans.text)) oddCjk++;
              if (orig.text && !hasCjk(orig.text)) evenNonCjk++;
            }
            const hasNotice = isTransNotice(items[1].text);
            if (
              shiftedMatches >= Math.max(2, Math.floor((pairCount - 1) * 0.7))
              && distinctWithinPair >= Math.max(2, Math.floor((pairCount - 1) * 0.6))
              && oddCjk >= 2
              && (evenNonCjk >= 2 || hasNotice)
            ) {
              const origLines = [];
              const transLines = [];
              for (let k = 0; k < pairCount; k++) {
                const orig = items[2 * k];
                const trans = items[2 * k + 1];
                const ts = fmtTime(orig.time);
                origLines.push(ts + orig.text);
                if (trans.text && !(k === 0 && isTransNotice(trans.text))) {
                  transLines.push(ts + trans.text);
                }
              }
              return {
                lrc: origLines.join('\n'),
                translation: transLines.length > 0 ? transLines.join('\n') : null,
                provider: '酷我音乐',
              };
            }
          }

          // 兜底识别同时间戳双语对（[t] 原文 + [t] 中文译文），严格要求非中文/中文成对出现，避免误伤纯中文词曲制作行。
          if (items.length >= 6) {
            const origLines = [];
            const transLines = [];
            let bilingualPairs = 0;
            let totalGroups = 0;
            for (let i = 0; i < items.length; ) {
              const cur = items[i];
              const next = i + 1 < items.length ? items[i + 1] : null;
              totalGroups++;
              if (next && Math.abs(cur.time - next.time) <= 0.025) {
                const curCjk = hasCjk(cur.text);
                const nextCjk = hasCjk(next.text);
                if (cur.text && next.text && !curCjk && nextCjk) {
                  const ts = fmtTime(cur.time);
                  origLines.push(ts + cur.text);
                  transLines.push(ts + next.text);
                  bilingualPairs++;
                  i += 2;
                  continue;
                }
              }
              origLines.push(fmtTime(cur.time) + cur.text);
              i += 1;
            }
            if (bilingualPairs >= 3 && bilingualPairs >= Math.floor(totalGroups * 0.45)) {
              return {
                lrc: origLines.join('\n'),
                translation: transLines.join('\n'),
                provider: '酷我音乐',
              };
            }
          }

          const lines = items.map((it) => fmtTime(it.time) + it.text);
          return { lrc: lines.join('\n'), translation: null, provider: '酷我音乐' };
        },
      },
      'coda.comments@1': {
        async getComments(song, sort, offset, limit) {
          const id = String((song && song.id) || '').replace(/^MUSIC_/, '').trim();
          if (!id) return { items: [], total: 0, hasMore: false };
          const lim = Math.min(Math.max(Number(limit) || 20, 1), 30);
          const page = Math.floor(Math.max(Number(offset) || 0, 0) / lim) + 1;
          const type = String(sort || '').toLowerCase() === 'latest' ? 'get_comment' : 'get_rec_comment';
          const data = await getJson('https://comment.kuwo.cn/com.s?type=' + type + '&f=web&page=' + page + '&rows=' + lim + '&digest=15&sid=' + encodeURIComponent(id) + '&uid=0&prod=newWeb', 8000);
          const rows = (data && data.rows) || [];
          const total = Number((data && data.total) || rows.length) || rows.length;
          const items = rows.slice(0, lim).map((c) => {
            const content = cleanEntities(c.msg || '');
            if (!content) return null;
            let nick = cleanEntities(c.u_name || '酷我听友');
            try { nick = decodeURIComponent(nick); } catch (_e) {}
            return {
              id: String(c.id || ''),
              content,
              likedCount: Number(c.like_num || 0) || 0,
              timeStr: String(c.time || ''),
              user: { nickname: nick || '酷我听友', avatarUrl: normalizeUrl(c.u_pic || '') },
            };
          }).filter(Boolean);
          return { items, total: Math.max(total, items.length), hasMore: total > offset + items.length };
        },
      },
      'auth@1': {
        webLoginUrl: 'https://www.kuwo.cn/',
        webLoginAuthorizeUrl: null,
        loginButtonLabel: '登录酷我音乐',
        webLoginTitle: '酷我音乐',
        webLoginHint: '请登录酷我音乐后导入网页会话 Cookie（包含 userid 与 kw_token），请勿输入账号密码。',
        webLoginTokenLabel: '酷我音乐 Cookie',
        validate(creds) { return Boolean(sessionUser(creds?.cookie)); },
        restoreSession(creds) {
          sessionVersion++;
          const cookie = String(creds?.cookie || '').trim();
          savedCookie = sessionUser(cookie) ? cookie : '';
          return Boolean(savedCookie);
        },
        getProfile(creds) {
          const ck = String(creds?.cookie ?? savedCookie).trim();
          const uid = sessionUser(ck);
          if (!uid) return null;
          let nick = getCookieVal(ck, 'uname') || getCookieVal(ck, 'nickname') || '';
          try { nick = decodeURIComponent(nick); } catch (_e) {}
          return { id: uid, nickname: nick || (uid ? '酷我用户 ' + uid : '酷我听友') };
        },
        getMembership() { return null; },
        logout() { sessionVersion++; savedCookie = ''; },
      },
      'library@1': {
        async getUserPlaylists() {
          return getKuwoUserPlaylists();
        },
        async getLikedSongs() {
          const playlists = await getKuwoUserPlaylists().catch(() => []);
          const liked = playlists.find((pl) => /我喜欢|喜欢/.test(pl.name || '')) || playlists[0];
          if (!liked) return [];
          const detail = await getKuwoLibraryPlaylistDetail(liked.id).catch(() => null);
          return (detail && detail.tracks) || [];
        },
        async getUserLibrary() {
          const key = savedCookie;
          if (libraryCache.key === key && libraryCache.value && Date.now() - libraryCache.at < 60000) {
            return libraryCache.value;
          }
          const playlists = await getKuwoUserPlaylists().catch(() => []);
          const liked = playlists.find((pl) => /我喜欢|喜欢/.test(pl.name || '')) || playlists[0];
          const likedDetail = liked ? await getKuwoLibraryPlaylistDetail(liked.id).catch(() => null) : null;
          const value = {
            sourceId: 'kuwo',
            playlists,
            playlistGroups: playlists.length ? [{ id: 'kuwo:library', name: '我的歌单', sourceId: 'kuwo', sourceName: '酷我音乐', order: 10, count: playlists.length }] : [],
            likedSongs: (likedDetail && likedDetail.tracks) || [],
            albums: [],
            artists: [],
            recentSongs: [],
          };
          libraryCache.key = key;
          libraryCache.value = value;
          libraryCache.at = Date.now();
          return value;
        },
      },
    },
  });
}

module.exports = { activate, _kuwoEncryptBytes: kuwoEncryptBytes };
