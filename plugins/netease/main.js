// 网易云音乐全能力 .codaplugin 扩展：支持每日推荐、新碟、搜索、音频流、AMLL/双语歌词、评论、EAPI 扫码/短信/密码登录与歌单分组同步。

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';
const DESKTOP_UA = 'Mozilla/5.0 (Windows NT 10.0; WOW64) AppleWebKit/537.36 (KHTML, like Gecko) Safari/537.36 Chrome/91.0.4472.164 NeteaseMusicDesktop/3.0.18.203152';
const DESKTOP_APPVER = '3.0.18.203152';
const DESKTOP_OSVER = 'Microsoft-Windows-10-Professional-build-19045-64bit';
const EAPI_KEY = 'e82ckenh8dichen8';

// 档位从低到高排列，曲目上限和当前账号允许的播放上限分别判断。
const AUDIO_LEVELS = [
  { id: 'standard', label: '标准音质', badge: '128k', bitrateKbps: 128 },
  { id: 'higher', label: '较高音质', badge: '192k', bitrateKbps: 192 },
  { id: 'exhigh', label: '极高音质', badge: '320k', bitrateKbps: 320 },
  { id: 'lossless', label: '无损音质', badge: 'FLAC', bitrateKbps: 999, requiresVip: true },
  { id: 'hires', label: 'Hi-Res 臻音', badge: 'Hi-Res', requiresVip: true },
  { id: 'jymaster', label: '超清母带', badge: 'Master', requiresVip: true },
];

// 覆盖声明档位与上游被动返回的扩展档位显示名，保留真实 level 而不伪装成其它档位。
const QUALITY_LABELS = {
  standard: '标准音质',
  higher: '较高音质',
  exhigh: '极高音质',
  lossless: '无损音质',
  hires: 'Hi-Res 臻音',
  jymaster: '超清母带',
  jyeffect: '高清臻音',
  sky: '沉浸环绕声',
  dolby: '杜比全景声',
};

const LEVEL_RANKS = {
  standard: 0,
  higher: 1,
  exhigh: 2,
  lossless: 3,
  jyeffect: 4,
  sky: 4,
  dolby: 4,
  hires: 5,
  jymaster: 6,
};

function audioOptions(privilege, loggedIn) {
  const max = privilege.playMaxBrLevel || privilege.maxBrLevel;
  const limit = AUDIO_LEVELS.findIndex((tier) => tier.id === max);
  const allowed = AUDIO_LEVELS.findIndex((tier) => tier.id === privilege.plLevel);
  const blocked = Number(privilege.st) < 0 || privilege.plLevel === 'none' || privilege.pl === 0;
  return AUDIO_LEVELS.filter((_, i) => limit < 0 || i <= limit).map((tier, i) => {
    const restricted = blocked || (allowed >= 0 && i > allowed);
    const available = !restricted;
    const reason = blocked ? '暂无播放权限' : loggedIn ? '当前账号无此权限' : '需登录授权';
    return { ...tier, available, selectable: available, reason: restricted ? reason : undefined };
  }).reverse();
}

function audioLevel(item) {
  const raw = String((item && item.level) || '').trim().toLowerCase();
  if (raw) return raw;
  const br = Number((item && item.br) || 0) || 0;
  return String((item && item.type) || '').toLowerCase() === 'flac' || br >= 700000
    ? 'lossless' : br >= 300000 ? 'exhigh' : br >= 192000 ? 'higher' : 'standard';
}

function isTrialAudio(item, song) {
  const ms = Number(item.time) || 0;
  return Boolean(item.freeTrialInfo) || (ms > 0 && ms <= 65000 && song.durationMs > 90000);
}

function normalizeUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s.startsWith('//')) return 'https:' + s;
  if (s.startsWith('http://')) return 'https://' + s.slice(7);
  return s;
}

function neteaseCover(raw) {
  const u = normalizeUrl(raw);
  if (!u) return '';
  if (u.indexOf('music.126.net') >= 0 && u.indexOf('param=') < 0) return u + '?param=500y500';
  return u;
}

function formatCnDate(ms) {
  const n = Number(ms) || 0;
  if (n <= 0) return '';
  const d = new Date(n + 8 * 3600 * 1000);
  return d.getUTCFullYear() + '年' + (d.getUTCMonth() + 1) + '月' + d.getUTCDate() + '日';
}

function formatIsoDate(ms) {
  const n = Number(ms) || 0;
  if (n <= 0) return '';
  const d = new Date(n + 8 * 3600 * 1000);
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return d.getUTCFullYear() + '-' + m + '-' + day;
}

function mergeCookies(base, incoming) {
  const map = {};
  const list = [String(base || ''), String(incoming || '')];
  for (let i = 0; i < list.length; i++) {
    const parts = list[i].split(';');
    for (let j = 0; j < parts.length; j++) {
      const seg = parts[j].trim();
      const eq = seg.indexOf('=');
      if (eq > 0) {
        const k = seg.slice(0, eq).trim();
        const v = seg.slice(eq + 1).trim();
        if (k && v) map[k] = v;
      }
    }
  }
  return Object.keys(map).map((k) => k + '=' + map[k]).join('; ');
}

function collectSetCookies(res) {
  const arr = Array.isArray(res && res.setCookies) ? res.setCookies : [];
  const rawHdr = res && res.headers && typeof res.headers.get === 'function' ? res.headers.get('set-cookie') : '';
  const all = arr.length > 0 ? arr : (rawHdr ? [rawHdr] : []);
  const pairs = [];
  for (let i = 0; i < all.length; i++) {
    const first = String(all[i] || '').split(';')[0].trim();
    if (first && first.indexOf('=') > 0) pairs.push(first);
  }
  return pairs.join('; ');
}

function normalizePopularity(raw) {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n)) return undefined;
  return Math.min(100, Math.max(0, n));
}

function normalizeTimestampMs(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return n > 1e12 ? Math.trunc(n) : Math.trunc(n * 1000);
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

function parseTrack(item) {
  if (!item || typeof item !== 'object') return null;
  const id = item.id !== undefined && item.id !== null ? String(item.id) : '';
  const title = String(item.name || '').trim();
  if (!id || !title) return null;
  const arList = Array.isArray(item.ar) ? item.ar : (Array.isArray(item.artists) ? item.artists : []);
  const firstArtistId = arList.length > 0 && arList[0] && arList[0].id > 0 ? String(arList[0].id) : '';
  const artists = arList.map((a) => String((a && a.name) || '').trim()).filter(Boolean);
  const al = item.al || item.album || {};
  const albumId = al && al.id > 0 ? String(al.id) : '';
  const albumName = String((al && al.name) || '').trim();
  const pic = (al && al.picUrl) || item.picUrl || '';
  const dur = Number(item.dt || item.duration || 0) || 0;
  const rawPop = item.pop !== undefined && item.pop !== null ? item.pop : item.popularity;
  const popularity = normalizePopularity(rawPop);
  const track = {
    id,
    sourceId: 'netease',
    sourceName: '网易云音乐',
    title,
    artistId: firstArtistId,
    artists: artists.length > 0 ? artists : ['未知歌手'],
    album: { id: albumId, name: albumName },
    albumId,
    albumName,
    durationMs: dur,
    fee: Number(item.fee || 0),
    coverUrl: neteaseCover(pic),
  };
  if (popularity !== undefined) track.popularity = popularity;
  return track;
}

function parseArtistSummary(item) {
  if (!item || !item.id || !item.name) return null;
  const id = String(item.id);
  const name = String(item.name).trim();
  const cover = neteaseCover(item.picUrl || item.img1v1Url || '');
  return {
    id,
    sourceId: 'netease',
    sourceName: '网易云音乐',
    name,
    aliases: Array.isArray(item.alias) ? item.alias.map((x) => String(x || '').trim()).filter(Boolean) : [],
    avatarUrl: cover,
    coverUrl: cover,
    musicSize: Number(item.musicSize || 0) || 0,
    albumSize: Number(item.albumSize || 0) || 0,
  };
}

function parseAlbumSummary(item) {
  if (!item || !item.id || !item.name) return null;
  const id = String(item.id);
  const name = String(item.name).trim();
  const ar = item.artist || (Array.isArray(item.artists) ? item.artists[0] : null) || {};
  const artistName = String(ar.name || '未知歌手');
  const artistId = ar.id > 0 ? String(ar.id) : '';
  const pubMs = Number(item.publishTime || 0) || 0;
  const cover = neteaseCover(item.picUrl || '');
  return {
    id,
    sourceId: 'netease',
    sourceName: '网易云音乐',
    title: name,
    name,
    artistId,
    artistName,
    artists: [artistName],
    coverUrl: cover,
    publishTime: pubMs,
    publishDate: formatCnDate(pubMs),
    company: String(item.company || ''),
    trackCount: Number(item.size || 0) || 0,
  };
}

function summarizeGroups(playlists) {
  const map = {};
  for (let i = 0; i < playlists.length; i++) {
    const pl = playlists[i];
    const gid = pl.groupId || 'netease:created';
    if (!map[gid]) {
      map[gid] = {
        id: gid,
        name: pl.groupName || '个人歌单',
        sourceId: 'netease',
        sourceName: '网易云音乐',
        order: Number(pl.groupOrder || 10),
        count: 0,
      };
    }
    map[gid].count += 1;
  }
  return Object.values(map).sort((a, b) => a.order - b.order);
}

function activate(coda) {
  let savedCookie = '';
  let sessionVersion = 0;
  const playlistIndexCache = new Map();
  let likedPlaylistMeta = null;
  function clearLibraryCache() {
    playlistIndexCache.clear();
    likedPlaylistMeta = null;
  }
  const qrSessions = {};

  function getDeviceId() {
    let id = String(coda.storage.get('netease_device_id', '') || '').trim();
    if (id.length === 52 && /^[0-9a-fA-F]+$/.test(id)) return id;
    const raw = coda.crypto.randomBytes(26);
    id = String(coda.codec.hex.encode(raw) || '').toUpperCase();
    if (id.length === 52) {
      coda.storage.set('netease_device_id', id);
      return id;
    }
    return '0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123';
  }

  function buildCookie(extra) {
    const ck = extra !== undefined ? extra : savedCookie;
    const trimmed = String(ck || '').trim();
    return trimmed ? 'os=pc; appver=' + DESKTOP_APPVER + '; ' + trimmed : 'os=pc; appver=' + DESKTOP_APPVER;
  }

  function hasLogin(ck) {
    return Boolean(getCookieVal(ck !== undefined ? ck : savedCookie, 'MUSIC_U'));
  }

  function encryptEapiParams(apiPath, payloadJson) {
    const digestInput = 'nobody' + apiPath + 'use' + payloadJson + 'md5forencrypt';
    const digest = String(coda.crypto.md5(digestInput, 'hex')).toLowerCase();
    const message = apiPath + '-36cd479b6b5-' + payloadJson + '-36cd479b6b5-' + digest;
    const encHex = coda.crypto.aes.encrypt(message, EAPI_KEY, { mode: 'ecb', padding: true, output: 'hex' });
    return String(encHex).toUpperCase();
  }

  async function postEapi(apiPath, bodyObj, sessionCookie, apiHost, timeout) {
    const deviceId = getDeviceId();
    const ts = Date.now();
    const suffix = Math.floor(1000 + Math.random() * 8999);
    const headerStr = JSON.stringify({
      osver: DESKTOP_OSVER,
      deviceId,
      os: 'pc',
      appver: DESKTOP_APPVER,
      versioncode: '140',
      mobilename: '',
      buildver: String(Math.floor(ts / 1000)),
      resolution: '1920x1080',
      __csrf: getCookieVal(sessionCookie || '', '__csrf'),
      channel: 'netease',
      requestId: ts + '_' + suffix,
    });
    const fullBody = Object.assign({}, bodyObj, { header: headerStr, e_r: false });
    const params = encryptEapiParams(apiPath, JSON.stringify(fullBody));
    const eapiSub = apiPath.startsWith('/api/') ? apiPath.slice(5) : apiPath;
    const url = (apiHost || 'https://interface.music.163.com') + '/eapi/' + eapiSub;
    const baseCk = 'os=pc; appver=' + DESKTOP_APPVER + '; osver=' + DESKTOP_OSVER + '; channel=netease; deviceId=' + deviceId;
    const res = await coda.net.fetch(url, {
      method: 'POST',
      cookies: false,
      headers: {
        'User-Agent': DESKTOP_UA,
        Referer: 'https://music.163.com/',
        Origin: 'https://music.163.com',
        Cookie: mergeCookies(baseCk, sessionCookie || ''),
      },
      form: { params },
      ...(apiPath.startsWith('/api/resource/comments/') ? { redirect: 'manual' } : {}),
      timeout: timeout || 10000,
    });
    if (res.ok === false || res.status >= 300) {
      throw Object.assign(new Error('网易云音乐 EAPI 请求失败'), { status: res.status });
    }
    const setCookies = collectSetCookies(res);
    const txt = await res.text();
    let data = null;
    try {
      data = JSON.parse(txt);
    } catch (_e) {
      const rawBytes = await res.bytes();
      const plainBytes = coda.crypto.aes.decrypt(rawBytes, EAPI_KEY, { mode: 'ecb', padding: true, output: 'bytes' });
      data = JSON.parse(coda.codec.utf8.decode(plainBytes));
    }
    return { data, setCookies };
  }

  async function apiGetJson(url, ck, timeout) {
    const res = await coda.net.fetch(url, {
      method: 'GET',
      cookies: false,
      headers: {
        'User-Agent': UA,
        Referer: 'https://music.163.com/',
        Cookie: buildCookie(ck),
      },
      timeout: timeout || 9000,
    });
    return res.json();
  }

  async function apiPostFormJson(url, form, ck, timeout) {
    const res = await coda.net.fetch(url, {
      method: 'POST',
      cookies: false,
      headers: {
        'User-Agent': UA,
        Referer: 'https://music.163.com/',
        Cookie: buildCookie(ck),
      },
      form: form || {},
      timeout: timeout || 10000,
    });
    if (res.ok === false) throw Object.assign(new Error('网易云音乐请求失败'), { status: res.status });
    return res.json();
  }

  async function getDailyRecommendSongs() {
    if (!hasLogin()) return [];
    try {
      const data = await apiPostFormJson('https://music.163.com/api/v3/discovery/recommend/songs', {}, undefined, 9000);
      const arr = (data && data.data && data.data.dailySongs) || (data && data.recommend) || [];
      const out = [];
      for (let i = 0; i < Math.min(arr.length, 30); i++) {
        const row = arr[i];
        const t = parseTrack(row);
        if (t) {
          const reason = String((row && row.reason) || '').trim() || '每日歌曲推荐';
          t.eyebrowLabel = '每日推荐 · ' + reason;
          out.push(t);
        }
      }
      return out;
    } catch (_e) {
      return [];
    }
  }

  async function getRecommendTracks() {
    const daily = await getDailyRecommendSongs();
    if (daily.length > 0) return daily;
    const out = [];
    try {
      const data = await apiGetJson('https://music.163.com/api/personalized/newsong?limit=18');
      const arr = (data && data.result) || [];
      for (let i = 0; i < arr.length; i++) {
        const row = arr[i];
        const t = parseTrack(row.song || row);
        if (t) {
          if (!t.coverUrl && row.picUrl) t.coverUrl = neteaseCover(row.picUrl);
          out.push(t);
        }
      }
    } catch (_e) {}
    if (out.length > 0) return out;
    try {
      const data = await apiGetJson('https://music.163.com/api/playlist/detail?id=3778678');
      const arr = (data && data.result && data.result.tracks) || [];
      for (let i = 0; i < Math.min(arr.length, 18); i++) {
        const t = parseTrack(arr[i]);
        if (t) out.push(t);
      }
    } catch (_e) {}
    return out;
  }

  function parsePlaylistCard(row, isPersonalized) {
    if (!row || !row.id || !row.name) return null;
    const id = String(row.id);
    const name = String(row.name).trim();
    if (!id || !name) return null;
    return {
      id,
      sourceId: 'netease',
      sourceName: '网易云音乐',
      name,
      title: name,
      coverUrl: neteaseCover(row.picUrl || row.coverImgUrl || ''),
      copywriter: String(row.copywriter || '').trim(),
      playCount: Number(row.playCount || row.playcount || 0) || 0,
      trackCount: Number(row.trackCount || 0) || 0,
      isPersonalized: Boolean(isPersonalized),
    };
  }

  async function getRecommendPlaylists() {
    const out = [];
    const seen = {};
    if (hasLogin()) {
      const daily = await getDailyRecommendSongs();
      if (daily.length > 0) {
        seen['netease-daily-recommend'] = true;
        out.push({
          id: 'netease-daily-recommend',
          sourceId: 'netease',
          sourceName: '网易云音乐',
          name: '每日歌曲推荐',
          title: '每日歌曲推荐',
          coverUrl: daily[0].coverUrl || '',
          copywriter: '根据你的音乐口味每日专属生成',
          playCount: 0,
          trackCount: daily.length,
          isPersonalized: true,
        });
      }
      try {
        const data = await apiPostFormJson('https://music.163.com/api/v1/discovery/recommend/resource', {}, undefined, 9000);
        const arr = (data && data.recommend) || [];
        for (let i = 0; i < arr.length; i++) {
          const pl = parsePlaylistCard(arr[i], true);
          if (pl && !seen[pl.id]) {
            seen[pl.id] = true;
            out.push(pl);
          }
        }
      } catch (_e) {}
    }
    try {
      const data = await apiGetJson('https://music.163.com/api/personalized/playlist?limit=16');
      const arr = (data && data.result) || [];
      for (let i = 0; i < arr.length; i++) {
        const pl = parsePlaylistCard(arr[i], false);
        if (pl && !seen[pl.id]) {
          seen[pl.id] = true;
          out.push(pl);
        }
      }
    } catch (_e) {}
    return out;
  }

  async function getRecommendAlbums() {
    const out = [];
    try {
      const data = await apiGetJson('https://music.163.com/api/album/new?area=ALL&limit=14&offset=0');
      const arr = (data && data.albums) || [];
      for (let i = 0; i < arr.length; i++) {
        const al = arr[i];
        const id = al && al.id ? String(al.id) : '';
        const name = String((al && al.name) || '').trim();
        if (!id || !name) continue;
        const ar = al.artist || {};
        out.push({
          id,
          sourceId: 'netease',
          sourceName: '网易云音乐',
          name,
          title: name,
          artistId: ar.id > 0 ? String(ar.id) : '',
          artistName: String(ar.name || '未知歌手'),
          coverUrl: neteaseCover(al.picUrl || ''),
          trackCount: Number(al.size || 0) || 0,
          publishDate: formatIsoDate(al.publishTime),
        });
      }
    } catch (_e) {}
    return out;
  }

  async function searchCatalog(keyword, searchType, limit, offset) {
    const typeMap = { songs: '1', artists: '100', albums: '10', playlists: '1000' };
    const data = await apiPostFormJson('https://music.163.com/api/cloudsearch/pc', {
      s: String(keyword || ''),
      type: typeMap[searchType] || '1',
      limit: String(Math.min(Math.max(Number(limit) || 20, 1), 30)),
      offset: String(Math.max(Number(offset) || 0, 0)),
    });
    const res = (data && data.result) || {};
    const items = [];
    if (searchType === 'artists') {
      const arr = res.artists || [];
      for (let i = 0; i < arr.length; i++) {
        const x = parseArtistSummary(arr[i]);
        if (x) items.push(x);
      }
    } else if (searchType === 'albums') {
      const arr = res.albums || [];
      for (let i = 0; i < arr.length; i++) {
        const x = parseAlbumSummary(arr[i]);
        if (x) items.push(x);
      }
    } else if (searchType === 'playlists') {
      const arr = res.playlists || [];
      for (let i = 0; i < arr.length; i++) {
        const row = arr[i];
        if (!row || !row.id || !row.name) continue;
        items.push({
          id: String(row.id),
          sourceId: 'netease',
          sourceName: '网易云音乐',
          title: String(row.name).trim(),
          name: String(row.name).trim(),
          coverUrl: neteaseCover(row.coverImgUrl || ''),
          creatorName: String((row.creator && row.creator.nickname) || ''),
          trackCount: Number(row.trackCount || 0) || 0,
        });
      }
    } else {
      const arr = res.songs || [];
      for (let i = 0; i < arr.length; i++) {
        const t = parseTrack(arr[i]);
        if (t) items.push(t);
      }
    }
    return { items, total: items.length, hasMore: false };
  }

  async function loadPlaylistIndex(id, expected, useCache = true) {
    const cached = useCache ? playlistIndexCache.get(id) : null;
    if (cached && cached.expiresAt > Date.now()) return cached;
    const tracks = new Map();
    const order = new Set();
    const likedAtMap = new Map();
    function addTracks(rows) {
      for (const row of Array.isArray(rows) ? rows : []) {
        const song = parseTrack(row);
        if (song) tracks.set(song.id, song);
      }
    }
    function addIds(rows) {
      for (const row of Array.isArray(rows) ? rows : []) {
        const key = String((row && row.id) || row || '');
        if (/^[1-9]\d*$/.test(key)) {
          order.add(key);
          const at = normalizeTimestampMs(row && row.at);
          if (at !== undefined) likedAtMap.set(key, at);
        }
      }
    }
    // 优先使用 v6 歌单详情以同时获取完整 trackIds 与收藏时间 at，失败或不完整时回退旧版接口。
    const page = await apiPostFormJson('https://music.163.com/api/v6/playlist/detail', {
      id, n: '1000', s: '0',
    }).catch(() => null);
    let node = page && (page.playlist || page.result);
    if (node) {
      addTracks(node.tracks);
      addIds(node.trackIds);
    }
    const totalFromV6 = Number(node && node.trackCount) || Number(expected) || 0;
    if (!node || (tracks.size === 0 && order.size === 0) || (tracks.size < totalFromV6 && order.size === 0)) {
      const data = await apiGetJson('https://music.163.com/api/playlist/detail?id=' + encodeURIComponent(id)).catch(() => null);
      const fallback = data && (data.result || data.playlist);
      if (fallback) {
        if (!node) node = fallback;
        addTracks(fallback.tracks);
        if (Array.isArray(fallback.trackIds) && fallback.trackIds.length > order.size) {
          order.clear();
          addIds(fallback.trackIds);
        }
      }
    }
    if (!node) return null;
    for (const key of tracks.keys()) order.add(key);
    const ids = Array.from(order);
    const total = Number(node && node.trackCount) || Number(expected) || 0;
    const entry = {
      expiresAt: Date.now() + 180000,
      node,
      ids,
      tracks,
      likedAtMap,
      trackCount: total || ids.length,
    };
    if (useCache && ids.length >= entry.trackCount) {
      if (playlistIndexCache.size >= 24) {
        const firstKey = playlistIndexCache.keys().next().value;
        if (firstKey !== undefined) playlistIndexCache.delete(firstKey);
      }
      playlistIndexCache.set(id, entry);
    }
    return entry;
  }

  function formatPlaylistTrack(entry, key) {
    const song = entry.tracks.get(key);
    if (!song) return null;
    const likedAt = entry.likedAtMap.get(key);
    return likedAt !== undefined ? Object.assign({}, song, { likedAt }) : song;
  }

  async function fetchMissingTracks(entry, targetIds) {
    const missing = targetIds.filter((key) => !entry.tracks.has(key));
    async function loadBatch(batch) {
      const result = await apiPostFormJson('https://music.163.com/api/v3/song/detail', {
        c: JSON.stringify(batch.map((key) => ({ id: Number(key) }))),
        ids: JSON.stringify(batch.map(Number)),
      }).catch(() => null);
      for (const row of Array.isArray(result && result.songs) ? result.songs : []) {
        const song = parseTrack(row);
        if (song) entry.tracks.set(song.id, song);
      }
    }
    const batchSize = 200;
    for (let i = 0; i < missing.length; i += batchSize * 2) {
      const page = missing.slice(i, i + batchSize * 2);
      const jobs = [loadBatch(page.slice(0, batchSize))];
      if (page.length > batchSize) jobs.push(loadBatch(page.slice(batchSize)));
      await Promise.all(jobs);
    }
  }

  async function loadPlaylistTracks(id, expected) {
    const entry = await loadPlaylistIndex(id, expected, false);
    if (!entry) return null;
    await fetchMissingTracks(entry, entry.ids);
    return {
      node: entry.node,
      tracks: entry.ids.map((key) => formatPlaylistTrack(entry, key)).filter(Boolean),
      trackCount: entry.trackCount,
    };
  }

  async function getPlaylistTracksPage(entity, offset, limit, refresh) {
    const id = typeof entity === 'string' ? entity : String((entity && entity.id) || '').trim();
    if (!id) return null;
    const off = Math.max(0, Number(offset) || 0);
    const lim = Math.min(Math.max(Number(limit) || 50, 1), 200);
    if (id === 'netease-daily-recommend') {
      const all = await getDailyRecommendSongs();
      const items = all.slice(off, off + lim);
      const nextOffset = off + items.length;
      return {
        id,
        sourceId: 'netease',
        sourceName: '网易云音乐',
        name: '每日歌曲推荐',
        coverUrl: (all[0] && all[0].coverUrl) || '',
        description: '根据你的音乐口味每日专属生成',
        trackCount: all.length,
        total: all.length,
        offset: off,
        limit: lim,
        nextOffset,
        hasMore: nextOffset < all.length,
        items,
        tracks: items,
      };
    }
    const entry = await loadPlaylistIndex(id, entity && entity.trackCount, refresh !== true);
    if (!entry) return null;
    const sliceIds = entry.ids.slice(off, off + lim);
    await fetchMissingTracks(entry, sliceIds);
    const items = sliceIds.map((key) => formatPlaylistTrack(entry, key)).filter(Boolean);
    const total = Math.max(entry.trackCount, entry.ids.length);
    const nextOffset = off + sliceIds.length;
    return {
      id,
      sourceId: 'netease',
      sourceName: '网易云音乐',
      name: String(entry.node.name || '歌单'),
      coverUrl: neteaseCover(entry.node.coverImgUrl || ''),
      description: String(entry.node.description || ''),
      trackCount: total,
      total,
      offset: off,
      limit: lim,
      nextOffset,
      hasMore: sliceIds.length > 0 && nextOffset < entry.ids.length,
      items,
      tracks: items,
    };
  }

  async function getPlaylistDetail(entity) {
    const id = typeof entity === 'string' ? entity : String((entity && entity.id) || '').trim();
    if (!id) return null;
    if (id === 'netease-daily-recommend') {
      const tracks = await getDailyRecommendSongs();
      if (tracks.length === 0) return null;
      return {
        id,
        sourceId: 'netease',
        sourceName: '网易云音乐',
        name: '每日歌曲推荐',
        coverUrl: tracks[0].coverUrl || '',
        description: '根据你的音乐口味每日专属生成',
        trackCount: tracks.length,
        tracks,
        songs: tracks,
      };
    }
    const result = await loadPlaylistTracks(id, entity && entity.trackCount);
    if (!result) return null;
    const { node, tracks, trackCount } = result;
    return {
      id,
      sourceId: 'netease',
      sourceName: '网易云音乐',
      name: String(node.name || '歌单'),
      coverUrl: neteaseCover(node.coverImgUrl || ''),
      description: String(node.description || ''),
      trackCount,
      tracks,
      songs: tracks,
    };
  }

  async function resolveArtistId(entity) {
    let resolvedId = String((entity && entity.id) || '').trim();
    const fallbackName = String((entity && entity.name) || '').trim();
    if (!resolvedId || !/^\d+$/.test(resolvedId)) {
      const query = fallbackName || resolvedId;
      if (!query) return '';
      const hits = (await searchCatalog(query, 'artists', 5, 0)).items || [];
      const best = hits.find((h) => h.name && h.name.toLowerCase() === query.toLowerCase()) || hits[0];
      if (!best) return '';
      resolvedId = String(best.id || '').trim();
    }
    return resolvedId;
  }

  async function getArtistDetail(entity) {
    const resolvedId = await resolveArtistId(entity);
    if (!resolvedId) return null;
    const [detailData, albumsData] = await Promise.all([
      apiGetJson('https://music.163.com/api/v1/artist/' + resolvedId).catch(() => null),
      apiGetJson('https://music.163.com/api/artist/albums/' + resolvedId + '?limit=24&offset=0').catch(() => null),
    ]);
    const ar = detailData && detailData.artist;
    if (!ar || !ar.name) return null;
    const avatarUrl = neteaseCover(ar.picUrl || ar.img1v1Url || '');
    const hotSongs = ((detailData && detailData.hotSongs) || []).slice(0, 50).map(parseTrack).filter(Boolean);
    const albums = ((albumsData && albumsData.hotAlbums) || []).slice(0, 24).map(parseAlbumSummary).filter(Boolean);
    const briefDesc = String(ar.briefDesc || '').trim();
    return {
      id: resolvedId,
      sourceId: 'netease',
      sourceName: '网易云音乐',
      name: String(ar.name).trim(),
      aliases: Array.isArray(ar.alias) ? ar.alias.map((x) => String(x || '').trim()).filter(Boolean) : [],
      avatarUrl,
      coverUrl: avatarUrl,
      musicSize: Number(ar.musicSize || 0) || hotSongs.length,
      albumSize: Number(ar.albumSize || 0) || albums.length,
      briefDesc,
      artist: { id: resolvedId, name: String(ar.name).trim(), coverUrl: avatarUrl, description: briefDesc },
      hotSongs,
      songs: hotSongs,
      albums,
    };
  }

  async function getArtistSongs(entity, offset, limit) {
    const resolvedId = await resolveArtistId(entity);
    if (!resolvedId) return null;
    const off = Math.max(0, Number(offset) || 0);
    const lim = Math.min(Math.max(Number(limit) || 50, 1), 100);
    const page = await apiGetJson(
      'https://music.163.com/api/v1/artist/songs?id=' + encodeURIComponent(resolvedId) + '&order=hot&limit=' + lim + '&offset=' + off,
    ).catch(() => null);
    let items = ((page && page.songs) || []).map(parseTrack).filter(Boolean);
    let total = Number((page && page.total) || 0) || 0;
    let hasMore = Boolean(page && page.more);
    if (!items.length && off === 0) {
      const detailData = await apiGetJson('https://music.163.com/api/v1/artist/' + resolvedId).catch(() => null);
      items = ((detailData && detailData.hotSongs) || []).slice(0, lim).map(parseTrack).filter(Boolean);
      total = Number((detailData && detailData.artist && detailData.artist.musicSize) || 0) || items.length;
      hasMore = items.length > 0 && items.length < total;
    }
    const nextOffset = off + items.length;
    return {
      id: resolvedId,
      sourceId: 'netease',
      sourceName: '网易云音乐',
      items,
      total: Math.max(total, nextOffset),
      offset: off,
      limit: lim,
      nextOffset,
      hasMore: items.length > 0 && (hasMore || (total > 0 && nextOffset < total)),
    };
  }

  async function getArtistAlbums(entity, offset, limit) {
    const resolvedId = await resolveArtistId(entity);
    if (!resolvedId) return null;
    const off = Math.max(0, Number(offset) || 0);
    const lim = Math.min(Math.max(Number(limit) || 30, 1), 60);
    const page = await apiGetJson(
      'https://music.163.com/api/artist/albums/' + encodeURIComponent(resolvedId) + '?limit=' + lim + '&offset=' + off,
    ).catch(() => null);
    const items = ((page && page.hotAlbums) || []).map(parseAlbumSummary).filter(Boolean);
    const total = Number((page && page.artist && page.artist.albumSize) || 0) || 0;
    const nextOffset = off + items.length;
    return {
      id: resolvedId,
      sourceId: 'netease',
      sourceName: '网易云音乐',
      items,
      total: Math.max(total, nextOffset),
      offset: off,
      limit: lim,
      nextOffset,
      hasMore: items.length > 0 && (Boolean(page && page.more) || (total > 0 && nextOffset < total)),
    };
  }

  async function getAlbumDetail(entity) {
    let resolvedId = String((entity && entity.id) || '').trim();
    const fallbackName = String((entity && entity.name) || '').trim();
    const fallbackArtist = String((entity && entity.artist) || '').trim();
    if (!resolvedId || !/^\d+$/.test(resolvedId)) {
      const kw = fallbackName && fallbackArtist ? fallbackName + ' ' + fallbackArtist : (fallbackName || resolvedId);
      if (!kw) return null;
      const hits = (await searchCatalog(kw, 'albums', 5, 0)).items || [];
      const best = hits.find((h) => h.name && h.name.toLowerCase() === fallbackName.toLowerCase()) || hits[0];
      if (!best) return null;
      resolvedId = best.id;
    }
    const data = await apiGetJson('https://music.163.com/api/v1/album/' + resolvedId).catch(() => null);
    const al = data && data.album;
    if (!al || !al.name) return null;
    const coverUrl = neteaseCover(al.picUrl || '');
    const ar = al.artist || (Array.isArray(al.artists) ? al.artists[0] : null) || {};
    const artistName = String(ar.name || '未知歌手');
    const artistId = ar.id > 0 ? String(ar.id) : '';
    const songs = ((data && data.songs) || []).map((row) => {
      const t = parseTrack(row);
      if (t && !t.coverUrl) t.coverUrl = coverUrl;
      return t;
    }).filter(Boolean);
    const name = String(al.name).trim();
    const description = String(al.description || '').trim();
    return {
      id: resolvedId,
      sourceId: 'netease',
      sourceName: '网易云音乐',
      title: name,
      name,
      coverUrl,
      artistId,
      artistName,
      artists: [artistName],
      publishDate: formatCnDate(al.publishTime),
      company: String(al.company || '').trim(),
      description,
      trackCount: songs.length,
      album: { id: resolvedId, title: name, coverUrl, description },
      songs,
      tracks: songs,
    };
  }

  async function fetchProfileAndMembership(creds, strict = false) {
    const ck = creds?.cookie ?? savedCookie;
    if (!hasLogin(ck)) return { profile: null, membership: null };
    try {
      const data = await apiPostFormJson('https://music.163.com/api/nuser/account/get', {}, ck, 8000);
      const prof = data && data.profile;
      if (!prof?.userId || (data.code != null && Number(data.code) !== 200)) throw new Error('账号资料不可用');
      const account = data.account || {};
      const flag = account.isVip ?? account.is_vip ?? prof.isVip ?? prof.is_vip;
      const tier = account.vipType ?? account.vip_type ?? prof.vipType ?? prof.vip_type;
      const isVip = flag != null ? Number(flag) === 1 : tier == null ? undefined : Number(tier) > 0;
      if (strict && isVip == null) throw new Error('缺少会员状态');
      return {
        profile: {
          id: String(prof.userId),
          isVip,
          nickname: String(prof.nickname || '网易云听友'),
          avatarUrl: normalizeUrl(prof.avatarUrl || ''),
        },
        membership: isVip ? { isVip: true, label: '黑胶 VIP' } : null,
      };
    } catch (_e) {
      if (strict) throw new Error('网易云音乐会员状态暂时无法确认');
      return { profile: null, membership: null };
    }
  }

  async function executeCellphoneLogin(bodyObj) {
    const { data, setCookies } = await postEapi('/api/login/cellphone', bodyObj, '');
    const code = Number((data && data.code) || -1);
    if (code !== 200) {
      const msg = String((data && (data.message || data.msg)) || '网易云账号登录失败');
      if (code === -462 || code === 462 || code === 8821) {
        throw new Error('网易云安全风控要求在手机端验证，请切换「扫码登录」完成授权');
      }
      throw new Error(msg + '（错误码 ' + code + '）');
    }
    const finalCookie = mergeCookies(setCookies, (data && data.cookie) || '');
    if (!finalCookie.trim()) throw new Error('网易云未返回有效登录凭据，请改用扫码登录');
    sessionVersion++;
    savedCookie = finalCookie;
    clearLibraryCache();
    return {
      ok: true,
      nickname: (data.profile && data.profile.nickname) || null,
      credentials: { cookie: finalCookie },
    };
  }

  const source = {
    id: 'netease',
    capabilities: {
      'recommendations@1': {
        async getRecommendations() {
          const [songs, playlists, albums] = await Promise.all([
            getRecommendTracks(),
            getRecommendPlaylists(),
            getRecommendAlbums(),
          ]);
          return { songs, playlists, albums };
        },
      },
      'explore@1': {
        async getHotKeywords() {
          try {
            const data = await apiGetJson('https://music.163.com/api/search/hot?type=1111', undefined, 6000);
            return ((data && data.result && data.result.hots) || []).map((x) => String(x.first || '')).filter(Boolean);
          } catch (_e) {
            return [];
          }
        },
      },
      'search@1': {
        searchSongs: (kw, limit, offset) => searchCatalog(kw, 'songs', limit, offset),
        searchArtists: (kw, limit, offset) => searchCatalog(kw, 'artists', limit, offset),
        searchAlbums: (kw, limit, offset) => searchCatalog(kw, 'albums', limit, offset),
        searchPlaylists: (kw, limit, offset) => searchCatalog(kw, 'playlists', limit, offset),
      },
      'playback.audio@1': {
        async getTrackQualities(song) {
          const id = String((song && song.id) || '').trim();
          if (!/^[1-9]\d*$/.test(id)) return [];
          const data = await apiPostFormJson('https://music.163.com/api/v3/song/detail', {
            c: JSON.stringify([{ id: Number(id) }]), ids: JSON.stringify([Number(id)]),
          }, undefined, 1800).catch(() => null);
          const rows = data && Array.isArray(data.privileges) ? data.privileges : [];
          const privilege = rows.find((row) => row && String(row.id) === id);
          return audioOptions(privilege || {}, hasLogin());
        },
        async getAudioSource(song, quality) {
          const id = song && song.id ? String(song.id) : '';
          if (!id) return { unavailable: true, reason: 'unavailable', message: '网易云音乐缺少有效的曲目 ID' };
          const level = AUDIO_LEVELS.some((tier) => tier.id === quality) ? quality : 'standard';
          const encodeType = ['jymaster', 'hires', 'lossless'].includes(level) ? 'flac' : 'mp3';
          const cookie = savedCookie;
          const deadline = Date.now() + 4000;
          let data = null;
          let received = false;
          let rateLimited = false;
          try {
            data = await apiPostFormJson('https://music.163.com/api/song/enhance/player/url/v1', {
              ids: '[' + id + ']',
              level,
              encodeType,
            }, cookie);
            received = true;
          } catch (err) {
            if (err && Number(err.status) === 429) rateLimited = true;
          }
          let item = data && Array.isArray(data.data) ? data.data[0] : null;
          const allowed = (payload, entry) => (payload?.code == null || Number(payload.code) === 200)
            && (entry?.code == null || Number(entry.code) === 200)
            && (entry?.id == null || String(entry.id) === id);
          if (received) {
            const pCode = Number(data?.code);
            const eCode = Number(item?.code);
            if (pCode === -460 || pCode === 429 || eCode === -460 || eCode === 429) {
              return { unavailable: true, reason: 'rate_limited', message: '网易云音乐请求过于频繁，请稍后重试' };
            }
            if (pCode >= 500 || eCode >= 500) {
              received = false;
              item = null;
            } else if (!allowed(data, item)) {
              return { unavailable: true, reason: 'copyright_restricted', message: '网易云音乐未授权当前曲目播放' };
            }
          }
          let rawUrl = item && item.url ? String(item.url) : '';
          // 同账号请求返回低档整曲时仍保留原流，只在剩余预算内核对一次目标档。
          const rank = (entry) => {
            const lvl = audioLevel(entry);
            if (Object.prototype.hasOwnProperty.call(LEVEL_RANKS, lvl)) return LEVEL_RANKS[lvl];
            const brVal = Number((entry && entry.br) || 0) || 0;
            const isFlac = String((entry && entry.type) || '').toLowerCase() === 'flac';
            if (brVal >= 1400000) return LEVEL_RANKS.hires;
            if (isFlac || brVal >= 700000) return LEVEL_RANKS.lossless;
            if (brVal >= 300000) return LEVEL_RANKS.exhigh;
            if (brVal >= 192000) return LEVEL_RANKS.higher;
            return LEVEL_RANKS.standard;
          };
          const trial = item && isTrialAudio(item, song);
          const remaining = deadline - Date.now();
          const lower = rawUrl && !trial && hasLogin(cookie) && rank(item) < rank({ level });
          if (!rawUrl || trial || (lower && remaining >= 400)) {
            try {
              const eapi = await postEapi('/api/song/enhance/player/url/v1', {
                ids: '[' + id + ']',
                level,
                encodeType,
                header: JSON.stringify({ os: 'pc', appver: '', osver: '', deviceId: 'pyncm!' }),
              }, cookie, 'https://interface3.music.163.com', lower ? remaining : undefined);
              const eCode = Number(eapi?.data?.code);
              const eItem = eapi && eapi.data && Array.isArray(eapi.data.data) ? eapi.data.data[0] : null;
              const eiCode = Number(eItem?.code);
              if (eCode === -460 || eCode === 429 || eiCode === -460 || eiCode === 429) {
                rateLimited = true;
              } else if (eCode >= 500 || eiCode >= 500) {
                // 服务端 5xx 异常不视为有效业务拒绝，保留 network_error 判断。
              } else {
                received = true;
              }
              if (eItem?.url && allowed(eapi.data, eItem) && (!rawUrl || (!isTrialAudio(eItem, song) && (trial || rank(eItem) > rank(item))))) {
                item = eItem;
                rawUrl = String(eItem.url);
              }
            } catch (err) {
              if (err && Number(err.status) === 429) rateLimited = true;
            }
          }
          if (!rawUrl) {
            if (rateLimited) {
              return { unavailable: true, reason: 'rate_limited', message: '网易云音乐请求过于频繁，请稍后重试' };
            }
            if (!received) {
              return { unavailable: true, reason: 'network_error', message: '网易云音乐播放服务暂时无法连接，请稍后重试' };
            }
            const fee = Number((item && item.fee) ?? (song && song.fee) ?? 0);
            return fee === 1
              ? { unavailable: true, reason: 'vip_required', message: '网易云音乐该曲目需要黑胶 VIP 或购买专辑，暂无法播放' }
              : { unavailable: true, reason: 'copyright_restricted', message: '网易云音乐该曲目暂无版权或不可播放' };
          }
          const br = Number(item.br || 128000) || 128000;
          const actualLevel = audioLevel(item);
          const qualityLabel = Object.prototype.hasOwnProperty.call(QUALITY_LABELS, actualLevel)
            ? QUALITY_LABELS[actualLevel]
            : undefined;
          const returnedMs = Number(item.time || 0) || 0;
          const isTrial = isTrialAudio(item, song);
          return {
            url: normalizeUrl(rawUrl),
            quality: actualLevel,
            ...(qualityLabel ? { qualityLabel } : {}),
            bitrate: br,
            durationMs: returnedMs,
            isTrial,
            resolvedBy: '网易云音乐',
          };
        },
      },
      'lyrics@1': {
        async getLyrics(song) {
          const id = song && song.id ? String(song.id).trim() : '';
          if (!id) return null;
          try {
            if (/^[a-zA-Z0-9_-]+$/.test(id)) {
              const amll = await coda.net.fetch('https://cdn.jsdelivr.net/gh/amll-dev/amll-ttml-db@main/ncm-lyrics/' + id + '.ttml', {
                cookies: false,
                timeout: 2600,
              });
              if (amll.ok) {
                const txt = await amll.text();
                if (txt.indexOf('<tt') >= 0 && txt.indexOf('<p') >= 0) {
                  return { main: { format: 'ttml', text: txt }, lrc: txt, provider: 'AMLL TTML DB' };
                }
              }
            }
          } catch (_e) {}
          const decodeEntities = (raw) => {
            const s = String(raw || '');
            if (s.indexOf('&') < 0) return s;
            return s
              .replace(/&nbsp;/gi, ' ')
              .replace(/&apos;/gi, "'")
              .replace(/&#39;/g, "'")
              .replace(/&quot;/gi, '"')
              .replace(/&lt;/gi, '<')
              .replace(/&gt;/gi, '>')
              .replace(/&amp;/gi, '&');
          };
          const isPureMusicText = (raw) => {
            const lines = String(raw || '')
              .split(/\r?\n/)
              .map((l) => l.replace(/^\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\]/g, '').replace(/^\[\d+,\d+\]/, '').trim())
              .filter(Boolean);
            return lines.length > 0 && lines.every((l) => /^(纯音乐\s*[，,。!！\s]*请欣赏[。!！]*|此歌曲为没有填词的纯音乐.*|没有填词的纯音乐.*)$/.test(l));
          };
          const data = await apiGetJson(
            'https://music.163.com/api/song/lyric?id=' + encodeURIComponent(id) + '&lv=-1&kv=-1&tv=-1&rv=-1&yv=-1&ytv=-1&yrv=-1',
            undefined,
            8000
          );
          if (data && data.nolyric === true) {
            return { instrumental: true, provider: '网易云音乐' };
          }
          const yrc = decodeEntities((data && data.yrc && data.yrc.lyric) || '');
          const lrc = decodeEntities((data && data.lrc && data.lrc.lyric) || '');
          if (!yrc.trim() && !lrc.trim()) return null;
          const rawTrans = (data && data.ytlrc && data.ytlrc.lyric) || (data && data.tlyric && data.tlyric.lyric) || '';
          const rawRoma = (data && data.yromalrc && data.yromalrc.lyric) || (data && data.romalrc && data.romalrc.lyric) || '';
          const translation = rawTrans.trim() ? decodeEntities(rawTrans) : null;
          const romanization = rawRoma.trim() ? decodeEntities(rawRoma) : null;
          if (!translation && isPureMusicText(yrc.trim() || lrc)) {
            return { instrumental: true, provider: '网易云音乐' };
          }
          if (yrc.trim()) {
            return {
              main: { format: 'yrc', text: yrc },
              lrc: lrc.trim() || yrc,
              translation,
              romanization,
              provider: '网易云音乐',
            };
          }
          return {
            lrc,
            translation,
            romanization,
            provider: '网易云音乐',
          };
        },
      },
      'catalog@1': {
        getPlaylistDetail,
        getPlaylistTracksPage,
        getArtistDetail,
        getArtistSongs,
        getArtistAlbums,
        getAlbumDetail,
      },
      'coda.comments@1': {
        async postComment(input) {
          const trackId = typeof input?.trackId === 'string' ? input.trackId.trim() : '';
          const content = typeof input?.content === 'string' ? input.content.trim() : '';
          const reply = typeof input?.replyToCommentId === 'string' ? input.replyToCommentId.trim() : '';
          const validId = (id) => (typeof id === 'string' || Number.isSafeInteger(id)) && /^[1-9]\d*$/.test(id);
          if (!validId(trackId) || !content || [...content].length > 2000
            || (input.replyToCommentId !== undefined && (!validId(reply) || reply.length > 256))) {
            return { ok: false, code: 'invalid_comment', error: '评论参数无效' };
          }
          const login = { ok: false, code: 'login_required', error: '请先登录后再发表评论' };
          const changed = { ok: false, code: 'account_changed', error: '账号已变化，请刷新评论' };
          const failed = { ok: false, code: 'comment_failed', error: '未确认发表结果，请刷新评论' };
          const cookie = savedCookie;
          const version = sessionVersion;
          if (!hasLogin(cookie)) return login;
          const fields = { threadId: 'R_SO_4_' + trackId, content };
          if (reply) fields.commentId = reply;
          try {
            const path = reply ? '/api/resource/comments/reply' : '/api/resource/comments/add';
            const { data } = await postEapi(path, fields, cookie, undefined, 8000);
            if (version !== sessionVersion) return changed;
            if ([301, 401].includes(Number(data?.code))) return login;
            const item = data?.comment;
            if (String(data?.code) !== '200' || !validId(item?.commentId)
              || typeof item.content !== 'string' || !item.content.trim()
              || (item.threadId && item.threadId !== fields.threadId)) return failed;
            return {
              id: String(item.commentId), content: item.content.trim(),
              time: Number(item.time) || Date.now(), likedCount: Number(item.likedCount) || 0,
              user: { nickname: String(item.user?.nickname || '听友'), avatarUrl: normalizeUrl(item.user?.avatarUrl) },
            };
          } catch (error) {
            if (version !== sessionVersion) return changed;
            return error?.status === 401 ? login : failed;
          }
        },
        async getComments(song, sort, offset, limit) {
          const id = song && song.id ? String(song.id) : '';
          if (!id) return { items: [], total: 0, hasMore: false };
          const lim = Math.min(Math.max(Number(limit) || 20, 1), 30);
          const off = Math.max(Number(offset) || 0, 0);
          const data = await apiGetJson('https://music.163.com/api/v1/resource/comments/R_SO_4_' + encodeURIComponent(id) + '?limit=' + lim + '&offset=' + off, undefined, 8000);
          const total = Number((data && data.total) || 0) || 0;
          const preferLatest = String(sort || '').toLowerCase() === 'latest' || String(sort || '').toLowerCase() === 'new';
          const list = preferLatest
            ? ((data.comments && data.comments.length > 0) ? data.comments : (data.hotComments || []))
            : ((data.hotComments && data.hotComments.length > 0) ? data.hotComments : (data.comments || []));
          const items = list.slice(0, lim).map((c) => {
            const tms = Number(c.time || 0) || 0;
            let av = normalizeUrl((c.user && c.user.avatarUrl) || '');
            if (av && av.indexOf('?') < 0) av += '?param=96y96';
            return {
              id: String(c.commentId || ''),
              content: String(c.content || ''),
              likedCount: Number(c.likedCount || 0) || 0,
              time: tms,
              timeStr: tms > 0 ? formatCnDate(tms) : String(c.timeStr || '').trim(),
              user: { nickname: String((c.user && c.user.nickname) || '听友'), avatarUrl: av },
            };
          });
          const effTotal = Math.max(total, items.length);
          return { items, total: effTotal, hasMore: effTotal > items.length };
        },
      },
      'auth@1': {
        qrChannels: [],
        async createQr() {
          const { data, setCookies } = await postEapi('/api/login/qrcode/unikey', { type: 3 }, '');
          const key = String((data && data.unikey) || '').trim();
          if (!key) throw new Error(String((data && data.message) || '网易云未返回有效二维码 key'));
          qrSessions[key] = { cookie: setCookies, qrType: 3 };
          return {
            key,
            url: 'https://music.163.com/login?codekey=' + key,
            prompt: '请打开手机「网易云音乐」扫描二维码并确认登录',
          };
        },
        async checkLogin(key) {
          const sess = qrSessions[key] || { cookie: '', qrType: 3 };
          const { data, setCookies } = await postEapi('/api/login/qrcode/client/login', { key, type: sess.qrType }, sess.cookie);
          const merged = mergeCookies(sess.cookie, setCookies);
          if (qrSessions[key]) qrSessions[key].cookie = merged;
          const code = Number((data && data.code) || 801);
          const nickname = data && data.nickname ? String(data.nickname) : null;
          if (code === 800) { delete qrSessions[key]; return { status: 'expired', message: '二维码已过期，请刷新重试' }; }
          if (code === 801) return { status: 'waiting', message: '等待手机扫码' };
          if (code === 802) return { status: 'scanned', nickname, message: '已扫码，请在手机上点击确认' };
          if (code === 803) {
            delete qrSessions[key];
            sessionVersion++;
            savedCookie = merged;
            clearLibraryCache();
            return { status: 'confirmed', nickname, message: '登录成功', credentials: { cookie: merged } };
          }
          if (code === 8821) {
            return { status: 'error', message: '网易云触发账号安全核验（8821），请刷新二维码或改用短信验证码 / Cookie 登录' };
          }
          return { status: 'error', message: String((data && data.message) || '扫码状态异常') };
        },
        cancelQr(key) { delete qrSessions[key]; },
        async sendSmsCode(params) {
          const clean = String((params && params.phone) || '').replace(/\D/g, '');
          if (clean.length < 7) throw new Error('请输入有效的手机号码');
          const ct = String((params && params.countryCode) || '86').replace(/^\+/, '') || '86';
          const { data } = await postEapi('/api/sms/captcha/sent', {
            cellphone: clean,
            ctcode: ct,
            secrete: 'music_middleuser_pclogin',
          }, '');
          const code = Number((data && data.code) || -1);
          if (code === 200) return { ok: true, message: '网易云短信验证码已发送，请注意查收' };
          const msg = String((data && (data.message || data.msg)) || '发送短信验证码失败');
          if (code === -462 || code === 462 || msg.indexOf('验证') >= 0 || msg.indexOf('风险') >= 0) {
            throw new Error(msg + '（网易云安全风控，建议直接使用「扫码登录」）');
          }
          throw new Error(msg + '（错误码 ' + code + '）');
        },
        async smsLogin(params) {
          const clean = String((params && params.phone) || '').replace(/\D/g, '');
          const captcha = String((params && params.code) || '').trim();
          if (clean.length < 7 || captcha.length < 4) throw new Error('请输入完整的手机号与短信验证码');
          const ct = String((params && params.countryCode) || '86').replace(/^\+/, '') || '86';
          return executeCellphoneLogin({ phone: clean, countrycode: ct, captcha, rememberLogin: true, type: '1' });
        },
        async passwordLogin(params) {
          const clean = String((params && params.phone) || '').replace(/\D/g, '');
          const pwd = String((params && params.password) || '');
          if (clean.length < 7 || !pwd) throw new Error('请输入完整的手机号与登录密码');
          const ct = String((params && params.countryCode) || '86').replace(/^\+/, '') || '86';
          const pwdMd5 = String(coda.crypto.md5(pwd, 'hex')).toLowerCase();
          return executeCellphoneLogin({ phone: clean, countrycode: ct, password: pwdMd5, rememberLogin: true });
        },
        validate(creds) { return hasLogin(creds?.cookie || ''); },
        restoreSession(creds) {
          sessionVersion++;
          const cookie = String(creds?.cookie || '').trim();
          savedCookie = hasLogin(cookie) ? cookie : '';
          clearLibraryCache();
          return hasLogin();
        },
        async getProfile(creds) {
          return (await fetchProfileAndMembership(creds)).profile;
        },
        async getMembership(creds) {
          return (await fetchProfileAndMembership(creds, true)).membership;
        },
        logout() { sessionVersion++; savedCookie = ''; clearLibraryCache(); },
      },
      'library@1': {
        async getUserPlaylists() {
          const { profile } = await fetchProfileAndMembership();
          const uid = profile && profile.id ? String(profile.id) : '';
          if (!uid || uid === '0') {
            if (savedCookie) throw new Error('暂时无法读取歌单所属账号');
            return [];
          }
          const data = await apiGetJson('https://music.163.com/api/user/playlist?uid=' + encodeURIComponent(uid) + '&limit=100');
          if (!data || !Array.isArray(data.playlist)) throw new Error('歌单列表加载失败');
          return data.playlist.map((pl) => {
            const creatorUid = pl.creator && pl.creator.userId ? String(pl.creator.userId) : '';
            const isSubscribed = Boolean(pl.subscribed) || (Boolean(creatorUid) && creatorUid !== uid);
            return {
              id: String(pl.id || ''),
              sourceId: 'netease',
              sourceName: '网易云音乐',
              name: String(pl.name || '歌单'),
              coverUrl: neteaseCover(pl.coverImgUrl || ''),
              trackCount: Number(pl.trackCount || 0) || 0,
              creatorName: String((pl.creator && pl.creator.nickname) || ''),
              groupId: isSubscribed ? 'netease:subscribed' : 'netease:created',
              groupName: isSubscribed ? '收藏的歌单' : '创建的歌单',
              groupOrder: isSubscribed ? 20 : 10,
              isSubscribed,
              isLikedPlaylist: !isSubscribed && Number(pl.specialType) === 5,
            };
          });
        },
        async getUserLibrary() {
          const playlists = await library.getUserPlaylists();
          const liked = playlists.find((pl) => pl.isLikedPlaylist)
            || playlists.find((pl) => !pl.isSubscribed && /(^我喜欢$|喜欢的音乐$)/.test(pl.name));
          const detail = liked && liked.id ? await getPlaylistDetail(liked) : null;
          const likedSongs = detail ? detail.tracks : [];
          return {
            sourceId: 'netease',
            playlists,
            playlistGroups: summarizeGroups(playlists),
            likedSongs,
            albums: [],
            artists: [],
            recentSongs: [],
          };
        },
        async getLikedSongsPage(offset, limit, refresh) {
          const off = Math.max(0, Number(offset) || 0);
          const lim = Math.min(Math.max(Number(limit) || 50, 1), 200);
          if (refresh === true || !likedPlaylistMeta || likedPlaylistMeta.expiresAt <= Date.now()) {
            const playlists = await library.getUserPlaylists();
            const liked = playlists.find((pl) => pl.isLikedPlaylist)
              || playlists.find((pl) => !pl.isSubscribed && /(^我喜欢$|喜欢的音乐$)/.test(pl.name));
            if (!liked || !liked.id) return { items: [], total: 0, offset: off, limit: lim, nextOffset: off, hasMore: false };
            likedPlaylistMeta = { id: liked.id, trackCount: liked.trackCount, expiresAt: Date.now() + 180000 };
          }
          const page = await getPlaylistTracksPage({ id: likedPlaylistMeta.id, trackCount: likedPlaylistMeta.trackCount }, off, lim, refresh === true);
          if (!page) throw new Error('喜欢的音乐加载失败');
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
          if (!hasLogin()) throw new Error('请先登录网易云音乐账号后再同步喜欢状态');
          const trackId = typeof song === 'string' ? song.trim() : String((song && song.id) || '').trim();
          if (!/^[1-9]\d*$/.test(trackId)) throw new Error('缺少有效的网易云曲目 ID');
          const wantLiked = Boolean(liked);
          const { data } = await postEapi('/api/radio/like', {
            alg: 'itembased',
            trackId,
            like: wantLiked,
            time: '3',
          }, savedCookie);
          const code = Number(data && data.code);
          if (code === 200) {
            clearLibraryCache();
            return { ok: true, liked: wantLiked };
          }
          if (code === 301) throw new Error('网易云音乐登录状态已失效，请重新登录');
          const msg = String((data && (data.message || data.msg)) || '网易云音乐更新喜欢状态失败');
          throw new Error(msg + (Number.isFinite(code) ? '（错误码 ' + code + '）' : ''));
        },
      },
    },
  };
  // 一些宿主会脱离原对象调用能力方法，使用闭包保留资料库引用。
  const library = source.capabilities['library@1'];
  coda.sources.register(source);
}

module.exports = { activate };
