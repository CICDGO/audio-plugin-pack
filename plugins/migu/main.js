// 咪咕音乐全能力 .codaplugin 扩展：支持尖叫热榜、精选歌单、四类全搜索、歌手/专辑/歌单详情、官方公开与登录态音频直链、同步歌词及官方网页/Cookie 登录。

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';
const MIGU_CHANNEL = '014000D';
const MIGU_ASSET_ORIGIN = 'https://d.musicapp.migu.cn';
const MIGU_KEY = [74, 107, 56, 113, 122, 117, 101, 80, 105, 74, 49, 113, 69, 51, 109, 68, 89, 104, 76, 81, 51, 84, 55, 51, 68, 116, 68, 111, 65, 104, 76, 80];

function decodeMiguJson(coda, rawBytes, signatureHeader) {
  let bytes = rawBytes instanceof Uint8Array ? rawBytes : new Uint8Array(rawBytes || []);
  const magic = bytes.length >= 4 && bytes[0] === 0xAB && bytes[1] === 0xCD && bytes[2] === 0x01;
  if (String(signatureHeader || '') === '1' || magic) {
    if (bytes.length < 4) throw new Error('咪咕加密响应长度无效');
    const seed = bytes[3];
    const plain = new Uint8Array(bytes.length - 4);
    for (let i = 0; i < plain.length; i++) {
      plain[i] = (bytes[i + 4] + seed - MIGU_KEY[i % MIGU_KEY.length]) & 0xFF;
    }
    bytes = plain;
  }
  return JSON.parse(coda.codec.utf8.decode(bytes));
}

function normalizeUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s.startsWith('//')) return 'https:' + s;
  if (s.startsWith('/')) return MIGU_ASSET_ORIGIN + s;
  if (s.startsWith('http://')) return 'https://' + s.slice(7);
  return s;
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

function normalizeImgUrl(raw) {
  return normalizeUrl(raw).replace(/\.webp(?=[?#]|$)/i, '.jpg');
}
function pickImgUrl(list) {
  if (!Array.isArray(list) || list.length === 0) return '';
  const preferred = list.find((x) => x && (x.imgSizeType === '02' || x.imgSizeType === '03') && (x.img || x.webpImg))
    || list.find((x) => x && (x.img || x.webpImg));
  return preferred ? normalizeImgUrl(preferred.img || preferred.webpImg) : '';
}

function parseDurationMs(item) {
  if (!item || typeof item !== 'object') return 0;
  const durNum = Number(item.duration || 0);
  if (Number.isFinite(durNum) && durNum > 0) {
    return durNum > 10000 ? durNum : durNum * 1000;
  }
  const lenStr = String(item.length || '').trim();
  if (/^\d+:\d+(:\d+)?$/.test(lenStr)) {
    const parts = lenStr.split(':').map((n) => Number(n) || 0);
    if (parts.length === 3) return (parts[0] * 3600 + parts[1] * 60 + parts[2]) * 1000;
    if (parts.length === 2) return (parts[0] * 60 + parts[1]) * 1000;
  }
  return 0;
}

function parsePlayCount(raw) {
  const s = String(raw || '').trim();
  if (!s) return 0;
  const num = parseFloat(s);
  if (!Number.isFinite(num)) return 0;
  if (s.indexOf('亿') >= 0) return Math.round(num * 100000000);
  if (s.indexOf('万') >= 0) return Math.round(num * 10000);
  return Math.round(num);
}

function parseMiguSong(raw) {
  const item = raw && raw.objectInfo ? raw.objectInfo : raw;
  if (!item || typeof item !== 'object') return null;
  const copyrightId = String(item.copyrightId || item.ringCopyrightId || '').trim();
  const contentId = String(item.contentId || '').trim();
  const id = copyrightId || String(item.songId || item.id || '').trim();
  const title = String(item.songName || item.name || '').trim();
  if (!id || !title) return null;

  const singersArr = [item.singers, item.singerList, item.artists].find(Array.isArray) || [];
  const artists = singersArr.map((s) => String((s && s.name) || '').trim()).filter(Boolean);
  if (artists.length === 0 && item.singer) {
    String(item.singer).split(/[|/、]/).map((x) => x.trim()).filter(Boolean).forEach((n) => artists.push(n));
  }
  const artistId = String(singersArr[0]?.id || item.singerId || '').trim();
  const albumId = String(item.albums?.[0]?.id || item.albumId || '').trim();
  const albumName = String(item.albums?.[0]?.name || item.album || '').trim();
  const coverUrl = pickImgUrl(item.imgItems) || pickImgUrl(item.albumImgs)
    || normalizeImgUrl(item.img2 || item.img1 || item.img3 || item.cover || '');
  const lrcUrl = normalizeUrl(item.lyricUrl || item.lrcUrl || '');
  const trcUrl = normalizeUrl(item.trcUrl || '');

  const extraData = {};
  if (contentId) extraData.contentId = contentId;
  if (copyrightId) extraData.copyrightId = copyrightId;
  if (lrcUrl) extraData.lrcUrl = lrcUrl;
  if (trcUrl) extraData.trcUrl = trcUrl;

  return {
    id, sourceId: 'migu', sourceName: '咪咕音乐', title,
    artistId, artists: artists.length > 0 ? artists : ['未知歌手'],
    album: { id: albumId, name: albumName }, albumId, albumName,
    durationMs: parseDurationMs(item), coverUrl,
    data: Object.keys(extraData).length > 0 ? extraData : undefined,
  };
}

function activate(coda) {
  let savedCookie = '';
  let sessionVersion = 0;
  let sessionExpired = false;

  function baseHeaders(extra, cookie = savedCookie) {
    const headers = Object.assign({
      'User-Agent': UA,
      Referer: 'https://music.migu.cn/',
    }, extra || {});
    if (cookie && !headers.Cookie) headers.Cookie = cookie;
    return headers;
  }

  async function fetchJson(url, opts) {
    const o = opts || {};
    const res = await coda.net.fetch(url, {
      method: o.method || 'GET',
      cookies: false,
      headers: baseHeaders(o.headers, o.cookie),
      timeout: o.timeout || 8000,
    });
    if (res.ok === false || res.status >= 400) {
      const error = new Error('咪咕请求失败');
      error.status = res.status;
      throw error;
    }
    if (typeof res.bytes === 'function') {
      const rawBytes = await res.bytes();
      const signature = res.headers && typeof res.headers.get === 'function'
        ? res.headers.get('signature')
        : '';
      return decodeMiguJson(coda, rawBytes, signature);
    }
    return await res.json();
  }

  function hasAuthSession(ck) {
    const raw = String(ck !== undefined ? ck : savedCookie || '').trim();
    if (getCookieVal(raw, 'migu_music_status') === '0') return false;
    return Boolean(getCookieVal(raw, 'migu_music_token') || getCookieVal(raw, 'token'));
  }

  function accountId(ck) {
    return getCookieVal(ck, 'migu_music_uid') || getCookieVal(ck, 'uid') || getCookieVal(ck, 'userId');
  }

  // 登录会话内的等级仅供选档，播放结果仍须由官方接口明确返回。
  function membershipHint(ck) {
    if (!hasAuthSession(ck) || !accountId(ck)) return undefined;
    const flag = getCookieVal(ck, 'migu_music_vip') || getCookieVal(ck, 'vipType');
    return /^\d+$/.test(flag) ? Number(flag) > 0 : undefined;
  }

  function selectToneCandidates(requestedQuality, isLoggedIn) {
    const req = String(requestedQuality || '').toLowerCase();
    const SQ = { toneFlag: 'SQ', resourceType: 'E', quality: 'lossless', bitrate: 999000 };
    const HQ = { toneFlag: 'HQ', resourceType: '2', quality: 'exhigh', bitrate: 320000 };
    const PQ = { toneFlag: 'PQ', resourceType: '2', quality: 'standard', bitrate: 128000 };
    if (!isLoggedIn) return [PQ];
    if (req === 'jymaster' || req === 'hires' || req === 'lossless') return [SQ, HQ, PQ];
    if (req === 'standard') return [PQ];
    return [HQ, PQ];
  }

  function isExpired(payload) {
    return [payload?.code, payload?.data?.code, payload?.data?.cannotCode].some(
      (code) => ['401', 'LOGIN_REQUIRED', 'TOKEN_EXPIRED', 'SESSION_EXPIRED'].includes(String(code).toUpperCase())
    );
  }

  async function fetchSongResource(copyrightId, cookie) {
    const data = await fetchJson(
      'https://c.musicapp.migu.cn/MIGUM2.0/v1.0/content/resourceinfo.do?copyrightId='
        + encodeURIComponent(copyrightId) + '&resourceType=2',
      { timeout: 6000, cookie }
    );
    if (isExpired(data)) throw Object.assign(new Error('咪咕会话已失效'), { status: 401 });
    return (data && Array.isArray(data.resource) && data.resource[0]) || null;
  }

  const searchOrigins = ['https://pd.musicapp.migu.cn', 'https://app.c.nf.migu.cn', 'https://c.musicapp.migu.cn'];
  const chartUrl = 'https://app.c.nf.migu.cn/MIGUM2.0/v1.0/content/querycontentbyId.do?columnId=27186466&needAll=0';
  let pendingChart;

  async function publicMetadata(url, timeout) {
    const headers = { 'User-Agent': UA, Referer: 'https://music.migu.cn/' };
    const response = await coda.net.fetch(url, { cookies: false, headers, timeout });
    if (response.ok === false) throw new Error('HTTP ' + response.status);
    return response.json();
  }

  // 只共享正在获取的公开榜单，各请求独立按用户输入筛选，避免串词或跨分类误匹配。
  async function searchChart(keyword, type, limit, deadline) {
    const remaining = deadline - Date.now();
    if (remaining < 100) throw new Error('咪咕搜索超时');
    if (!pendingChart) {
      pendingChart = publicMetadata(chartUrl, remaining).finally(() => { pendingChart = null; });
    }
    const data = await pendingChart.catch(() => null);
    const chart = data && data.columnInfo;
    if (!Array.isArray(chart?.contents) || Number(data.code || 0) !== 0) throw new Error('咪咕搜索暂不可用，请稍后重试');
    const terms = String(keyword || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
    const matches = (...fields) => terms.length && terms.every((term) =>
      fields.some((text) => String(text || '').toLowerCase().includes(term)));
    const hits = new Map();
    for (const entry of chart.contents) {
      const row = entry?.objectInfo;
      if (!row) continue;
      const artists = Array.isArray(row.artists) ? row.artists.filter((a) => a?.id && a.name) : [];
      if (type === 'song') {
        if (!matches(row.songName, row.singer, ...artists.map((a) => a.name))) continue;
        const song = parseMiguSong(row);
        if (song) hits.set(song.id, song);
      } else {
        for (const { id, name } of artists) {
          if (!matches(name) || hits.get(String(id))?.avatarUrl) continue;
          const avatarUrl = pickImgUrl(row.singerImg?.[id]?.miguImgItems);
          hits.set(String(id), { id: String(id), sourceId: 'migu', sourceName: '咪咕音乐', name, avatarUrl, coverUrl: avatarUrl });
        }
      }
    }
    const items = Array.from(hits.values()).slice(0, limit);
    return { items, total: items.length, hasMore: false, partial: true, partialSource: '咪咕尖叫热歌榜' };
  }

  async function searchAll(keyword, type, limit, offset = 0, deadline = Date.now() + 2750) {
    const page = Math.floor(Math.max(Number(offset) || 0, 0) / limit) + 1;
    const path = '/MIGUM3.0/v1.0/content/search_all.do?text=' + encodeURIComponent(String(keyword || ''))
      + '&pageNo=' + page + '&pageSize=' + limit
      + '&searchSwitch=' + encodeURIComponent(JSON.stringify({ [type]: 1 }));
    const key = (type === 'songlist' ? 'songList' : type) + 'ResultData';
    const allowChart = Number(offset) === 0 && (type === 'song' || type === 'singer');
    const searchDeadline = deadline - (allowChart ? 1050 : type === 'singer' ? 550 : 0);
    for (const origin of searchOrigins) {
      const remaining = searchDeadline - Date.now();
      if (remaining < 100) break;
      try {
        const data = await publicMetadata(origin + path, Math.min(remaining, allowChart ? 1100 : 1450));
        const section = data && data[key];
        if (!section || (data.code != null && Number(data.code) !== 0)) continue;
        // 上游命中数为零时可能省略 result；合法空页应直接返回，不能再用其他内容补齐。
        if (Array.isArray(section.result)) return section;
        if (section.totalCount === 0 || section.totalCount === '0') return { result: [], totalCount: 0 };
      } catch (_e) { /* 仅在剩余预算内重试同一查询。 */ }
    }
    if (allowChart) return searchChart(keyword, type, limit, deadline);
    throw new Error('咪咕搜索暂不可用，请稍后重试');
  }

  function namedRows(rows, count) {
    return rows.filter((row) => row && String(row.id || '').trim() && String(row.name || '').trim()).slice(0, count);
  }

  async function searchSongs(keyword, limit, offset) {
    const ps = Math.min(Math.max(Number(limit) || 20, 1), 30);
    const data = await searchAll(keyword, 'song', ps, offset);
    if (data.partial) return data;
    const items = data.result.map(parseMiguSong).filter(Boolean).slice(0, ps);
    return { items, total: Number(data.totalCount) || items.length, hasMore: false };
  }

  async function searchArtists(keyword, limit, offset) {
    const ps = Math.min(Math.max(Number(limit) || 12, 1), 15);
    const deadline = Date.now() + 2750;
    const data = await searchAll(keyword, 'singer', ps, offset, deadline);
    if (data.partial) return data;
    const candidates = namedRows(data.result, ps)
      .filter((row, i, rows) => rows.findIndex((item) => String(item.id) === String(row.id)) === i)
      .slice(0, 6);
    const items = await Promise.all(candidates.map(async (row) => {
      const id = String(row.id).trim();
      const name = String(row.name).trim();
      let avatar = pickImgUrl(row.imgItems) || normalizeImgUrl(row.artistPicM || row.artistPicL || '');
      const remaining = deadline - Date.now();
      if (!avatar && remaining >= 100) {
        const url = 'https://c.musicapp.migu.cn/MIGUM2.0/v1.0/content/resourceinfo.do?resourceId='
          + encodeURIComponent(id) + '&resourceType=2002';
        const info = await publicMetadata(url, Math.min(remaining, 2400)).catch(() => null);
        const singer = (info && Array.isArray(info.resource) && info.resource[0]) || {};
        avatar = pickImgUrl(singer.imgs) || pickImgUrl(singer.miguSingerPicItems);
      }
      return { id, sourceId: 'migu', sourceName: '咪咕音乐', name, avatarUrl: avatar, coverUrl: avatar };
    }));
    return { items, total: items.length, hasMore: false };
  }

  async function searchAlbums(keyword, limit, offset) {
    const ps = Math.min(Math.max(Number(limit) || 15, 1), 25);
    const { result } = await searchAll(keyword, 'album', ps, offset);
    const items = namedRows(result, ps).map((al) => {
      const name = String(al.name).trim();
      const singers = Array.isArray(al.singers) ? al.singers : [];
      const artistName = String(al.singer || singers.map((s) => s && s.name).filter(Boolean).join(' / ') || '未知歌手').trim();
      return {
        id: String(al.id).trim(), sourceId: 'migu', sourceName: '咪咕音乐', title: name, name,
        artistId: String((singers[0] && singers[0].id) || '').trim(), artistName, artists: [artistName],
        coverUrl: pickImgUrl(al.imgItems) || normalizeImgUrl(al.img || ''),
        publishDate: String(al.publishDate || '').slice(0, 10),
        trackCount: Number(al.totalCount || 0) || 0,
      };
    });
    return { items, total: items.length, hasMore: false };
  }

  async function searchPlaylists(keyword, limit, offset) {
    const ps = Math.min(Math.max(Number(limit) || 15, 1), 25);
    const { result } = await searchAll(keyword, 'songlist', ps, offset);
    const items = namedRows(result, ps).map((pl) => {
      const name = String(pl.name).trim();
      return {
        id: String(pl.id).trim(), sourceId: 'migu', sourceName: '咪咕音乐', name, title: name,
        coverUrl: normalizeImgUrl(pl.musicListPicUrl || ''), creatorName: String(pl.userName || '咪咕精选'),
        trackCount: Number(pl.musicNum || 0) || 0, playCount: parsePlayCount(pl.playNum),
      };
    });
    return { items, total: items.length, hasMore: false };
  }

  async function getPlaylistDetail(entity) {
    const pid = (typeof entity === 'string' ? entity : String((entity && entity.id) || '')).trim();
    if (!pid) return null;
    const [infoRes, songRes] = await Promise.all([
      fetchJson('https://c.musicapp.migu.cn/MIGUM2.0/v1.0/content/resourceinfo.do?resourceId=' + encodeURIComponent(pid) + '&resourceType=2021', { timeout: 7000 }).catch(() => null),
      fetchJson('https://app.c.nf.migu.cn/MIGUM3.0/v1.0/user/queryMusicListSongs.do?musicListId=' + encodeURIComponent(pid) + '&pageNo=1&pageSize=80', { timeout: 8000 }).catch(() => null),
    ]);
    const meta = (infoRes && Array.isArray(infoRes.resource) && infoRes.resource[0]) || {};
    let rawSongs = (songRes && Array.isArray(songRes.list) ? songRes.list : []);
    if (rawSongs.length === 0) {
      const alt = await fetchJson('https://app.c.nf.migu.cn/MIGUM3.0/resource/playlist/song/v2.0?playlistId=' + encodeURIComponent(pid) + '&pageNo=1&pageSize=80', { timeout: 8000 }).catch(() => null);
      rawSongs = (alt && alt.data && Array.isArray(alt.data.songList) ? alt.data.songList : []);
    }
    const tracks = rawSongs.map(parseMiguSong).filter(Boolean);
    const name = String(meta.title || (entity && entity.name) || '咪咕精选歌单').trim();
    const coverUrl = normalizeImgUrl((meta.imgItem && meta.imgItem.img) || (entity && entity.coverUrl) || (tracks[0] && tracks[0].coverUrl) || '');
    return {
      id: pid, sourceId: 'migu', sourceName: '咪咕音乐',
      name, title: name, coverUrl,
      description: String(meta.summary || '').trim(),
      trackCount: Number(meta.musicNum || (songRes && songRes.totalCount) || tracks.length) || tracks.length,
      tracks, songs: tracks,
    };
  }

  async function getArtistDetail(entity) {
    let sid = String((entity && entity.id) || '').trim();
    let name = String((entity && entity.name) || '').trim();
    if (!sid || !/^\d+$/.test(sid)) {
      const q = name || sid;
      if (!q) return null;
      const hits = (await searchArtists(q, 5)).items || [];
      const best = hits.find((h) => h.name && h.name.toLowerCase() === q.toLowerCase()) || hits[0];
      if (best) {
        sid = best.id;
        if (!name) name = best.name;
      }
    }
    let meta = {};
    if (sid && /^\d+$/.test(sid)) {
      const infoRes = await fetchJson(
        'https://c.musicapp.migu.cn/MIGUM2.0/v1.0/content/resourceinfo.do?resourceId=' + encodeURIComponent(sid) + '&resourceType=2002',
        { timeout: 7000 }
      ).catch(() => null);
      meta = (infoRes && Array.isArray(infoRes.resource) && infoRes.resource[0]) || {};
    }
    const resolvedName = String(meta.singer || name || '').trim();
    if (!resolvedName) return null;
    const [songsRes, albumsRes] = await Promise.all([
      searchSongs(resolvedName, 30, 0).catch(() => ({ items: [] })),
      searchAlbums(resolvedName, 20, 0).catch(() => ({ items: [] })),
    ]);
    const allSongs = songsRes.items || [];
    const matchedSongs = allSongs.filter((s) => s.artistId === sid || (s.artists || []).some((a) => a.indexOf(resolvedName) >= 0));
    const hotSongs = matchedSongs.length > 0 || songsRes.partial ? matchedSongs : allSongs;
    const albums = albumsRes.items || [];
    const avatarUrl = pickImgUrl(meta.imgs) || pickImgUrl(meta.miguSingerPicItems) || (entity && entity.avatarUrl) || (hotSongs[0] && hotSongs[0].coverUrl) || '';
    const briefDesc = String(meta.summary || '').trim();
    return {
      id: sid || resolvedName, sourceId: 'migu', sourceName: '咪咕音乐',
      name: resolvedName, aliases: [], avatarUrl, coverUrl: avatarUrl,
      musicSize: hotSongs.length, albumSize: albums.length, briefDesc,
      artist: { id: sid || resolvedName, name: resolvedName, coverUrl: avatarUrl, description: briefDesc },
      hotSongs, songs: hotSongs, albums,
    };
  }

  async function getAlbumDetail(entity) {
    let albumId = String((entity && entity.id) || '').trim();
    const fallbackName = String((entity && entity.name) || '').trim();
    if (!albumId || !/^\d+$/.test(albumId)) {
      const q = fallbackName || albumId;
      if (!q) return null;
      const hits = (await searchAlbums(q, 5, 0)).items || [];
      if (!hits[0]) return null;
      albumId = hits[0].id;
    }
    const [infoRes, songRes] = await Promise.all([
      fetchJson('https://app.c.nf.migu.cn/MIGUM3.0/resource/album/v2.0?albumId=' + encodeURIComponent(albumId), { timeout: 7000 }).catch(() => null),
      fetchJson('https://app.c.nf.migu.cn/MIGUM3.0/resource/album/song/v2.0?albumId=' + encodeURIComponent(albumId) + '&pageNo=1&pageSize=80', { timeout: 8000 }).catch(() => null),
    ]);
    let meta = (infoRes && infoRes.data) || {};
    if (!meta.title) {
      const fb = await fetchJson('https://c.musicapp.migu.cn/MIGUM2.0/v1.0/content/resourceinfo.do?resourceId=' + encodeURIComponent(albumId) + '&resourceType=2003', { timeout: 6000 }).catch(() => null);
      meta = (fb && Array.isArray(fb.resource) && fb.resource[0]) || meta;
    }
    const title = String(meta.title || fallbackName || '').trim();
    if (!title) return null;
    const coverUrl = pickImgUrl(meta.imgItems) || (entity && entity.coverUrl) || '';
    const artistName = String(meta.singer || (entity && entity.artistName) || '未知歌手').trim();
    const rawSongs = (songRes && songRes.data && Array.isArray(songRes.data.songList) ? songRes.data.songList : []);
    let songs = rawSongs.map((row) => {
      const s = parseMiguSong(row);
      if (s && !s.coverUrl) s.coverUrl = coverUrl;
      return s;
    }).filter(Boolean);
    // 部分数字专辑返回长 contentId，album/song/v2.0 为空时按专辑名回退检索曲目。
    if (songs.length === 0 && title) {
      const fbQuery = artistName && artistName !== '未知歌手' ? title + ' ' + artistName : title;
      const fbRes = await searchSongs(fbQuery, 20, 0).catch(() => ({ items: [] }));
      const cleanTitle = title.replace(/\(.*?\)|（.*?）/g, '').trim().toLowerCase();
      const matched = (fbRes.items || []).filter((s) => {
        const an = String(s.albumName || '').toLowerCase();
        return cleanTitle && an && (an.indexOf(cleanTitle) >= 0 || cleanTitle.indexOf(an) >= 0);
      });
      songs = (matched.length > 0 || fbRes.partial ? matched : (fbRes.items || []).slice(0, 10)).map((s) => {
        if (!s.coverUrl) s.coverUrl = coverUrl;
        return s;
      });
    }
    const description = String(meta.summary || '').trim();
    return {
      id: albumId, sourceId: 'migu', sourceName: '咪咕音乐',
      title, name: title, coverUrl,
      artistId: String(meta.singerId || ''), artistName, artists: [artistName],
      publishDate: String(meta.publishDate || meta.publishTime || '').slice(0, 10),
      company: String(meta.publishCompany || meta.publishCorp || '').trim(),
      description,
      trackCount: Number(meta.totalCount || songs.length) || songs.length,
      album: { id: albumId, title, coverUrl, description },
      songs, tracks: songs,
    };
  }

  coda.sources.register({
    id: 'migu',
    capabilities: {
      'recommendations@1': {
        async getRecommendations() {
          const [rankRes, plazaRes] = await Promise.all([
            fetchJson('https://app.c.nf.migu.cn/MIGUM2.0/v1.0/content/querycontentbyId.do?columnId=27553319&needAll=0', { timeout: 8000 }).catch(() => null),
            fetchJson('https://app.c.nf.migu.cn/MIGUM3.0/v1.0/template/musiclistplaza-listbytag/release?pageNumber=1&templateVersion=1&tagId=1001076096', { timeout: 8000 }).catch(() => null),
          ]);
          const contents = (rankRes && rankRes.columnInfo && Array.isArray(rankRes.columnInfo.contents) ? rankRes.columnInfo.contents : []);
          const songs = contents.slice(0, 18).map(parseMiguSong).filter(Boolean);
          const rawPlaylists = (plazaRes && plazaRes.data && plazaRes.data.contentItemList && Array.isArray(plazaRes.data.contentItemList.itemList)
            ? plazaRes.data.contentItemList.itemList
            : []);
          const playlists = rawPlaylists.slice(0, 14).map((it) => {
            const logId = it && it.logEvent && it.logEvent.contentId ? String(it.logEvent.contentId) : '';
            const urlMatch = String((it && it.actionUrl) || '').match(/[?&]id=(\d+)/);
            const id = (logId || (urlMatch && urlMatch[1]) || '').trim();
            const name = String((it && it.title) || '').trim();
            if (!id || !name) return null;
            return {
              id, sourceId: 'migu', sourceName: '咪咕音乐', name, title: name,
              coverUrl: normalizeImgUrl((it && it.imageUrl) || ''),
              copywriter: String((it && it.subTitle) || '咪咕精选'),
              playCount: parsePlayCount(it && it.playNum),
              trackCount: 0,
              isPersonalized: false,
            };
          }).filter(Boolean);
          return { songs, playlists, albums: [] };
        },
      },
      'explore@1': {
        async getHotKeywords() {
          const [tagRes, rankRes] = await Promise.all([
            fetchJson('https://app.c.nf.migu.cn/MIGUM3.0/v1.0/template/musiclistplaza-hottaglist/release', { timeout: 6000 }).catch(() => null),
            fetchJson('https://app.c.nf.migu.cn/MIGUM2.0/v1.0/content/querycontentbyId.do?columnId=27553319&needAll=0', { timeout: 6000 }).catch(() => null),
          ]);
          const seen = {};
          const out = [];
          const pushWord = (w) => {
            const s = String(w || '').trim();
            if (!s || seen[s] || out.length >= 24) return;
            seen[s] = true;
            out.push(s);
          };
          const tags = (tagRes && tagRes.data && Array.isArray(tagRes.data.contentItemList) ? tagRes.data.contentItemList : []);
          for (let i = 0; i < tags.length; i++) pushWord(tags[i] && tags[i].tagName);
          const contents = (rankRes && rankRes.columnInfo && Array.isArray(rankRes.columnInfo.contents) ? rankRes.columnInfo.contents : []);
          for (let i = 0; i < contents.length && out.length < 24; i++) {
            const info = contents[i] && contents[i].objectInfo;
            if (info && info.songName) pushWord(info.songName);
          }
          return out;
        },
      },
      'search@1': { searchSongs, searchArtists, searchAlbums, searchPlaylists },
      'catalog@1': { getPlaylistDetail, getArtistDetail, getAlbumDetail },
      'playback.audio@1': {
        async getTrackQualities() {
          const loggedIn = hasAuthSession();
          const selectable = loggedIn && membershipHint(savedCookie) !== false;
          const reason = selectable ? undefined : loggedIn ? '当前账号未开通会员' : '需登录咪咕账号';
          return [
            { id: 'lossless', label: '无损音质', detail: 'SQ FLAC（登录 VIP）', badge: 'FLAC', bitrateKbps: 999, requiresVip: true, available: true, selectable, reason },
            { id: 'exhigh', label: '极高音质', detail: 'HQ 320 kbps（以平台授权为准）', badge: '320k', bitrateKbps: 320, requiresVip: true, available: true, selectable, reason },
            { id: 'standard', label: '标准音质', detail: 'PQ 128 kbps', badge: '128k', bitrateKbps: 128, requiresVip: false, available: true, selectable: true },
          ];
        },
        async getAudioSource(song, quality) {
          const cookie = savedCookie;
          const version = sessionVersion;
          const changed = { unavailable: true, reason: 'login_required', message: '咪咕账号已变化，请重新播放' };
          const expire = () => {
            if (version !== sessionVersion) return changed;
            if (cookie) {
              savedCookie = '';
              sessionVersion++;
              sessionExpired = true;
            }
            return { unavailable: true, reason: 'login_required', message: '咪咕登录已失效，请重新登录' };
          };
          const copyrightId = String((song && ((song.data && song.data.copyrightId) || song.id)) || '').trim();
          if (!copyrightId) return { unavailable: true, reason: 'unavailable', message: '咪咕音乐缺少有效的曲目版权 ID' };
          let contentId = String((song && song.data && song.data.contentId) || '').trim();
          let resourceFetchError = false;
          if (!contentId) {
            try {
              const info = await fetchSongResource(copyrightId, cookie);
              if (info && info.contentId) contentId = String(info.contentId).trim();
            } catch (error) {
              if (error?.status === 401) return expire();
              if (error?.status === 429) {
                return { unavailable: true, reason: 'rate_limited', message: '咪咕音乐播放接口请求过于频繁，请稍后重试' };
              }
              resourceFetchError = true;
            }
            if (version !== sessionVersion) return changed;
          }
          if (!contentId) {
            return resourceFetchError
              ? { unavailable: true, reason: 'network_error', message: '咪咕音乐播放服务暂时无法连接，请稍后重试' }
              : { unavailable: true, reason: 'copyright_restricted', message: '咪咕音乐未能获取该曲目的可播放资源 ID' };
          }

          const isLoggedIn = hasAuthSession(cookie);
          const candidates = selectToneCandidates(quality, isLoggedIn && membershipHint(cookie) !== false);
          const extraHeaders = { channel: MIGU_CHANNEL };
          if (isLoggedIn) {
            const aversionid = getCookieVal(cookie, 'aversionid');
            const token = getCookieVal(cookie, 'migu_music_token') || getCookieVal(cookie, 'token');
            if (aversionid) extraHeaders.aversionid = aversionid;
            if (token) extraHeaders.token = token;
          }

          let trialFallback = null;
          let fullFallback = null;
          let received = false;
          let rateLimited = false;
          const deadline = Date.now() + 4000;
          let lastCannotCode = '';
          for (let i = 0; i < candidates.length; i++) {
            const c = candidates[i];
            const remaining = deadline - Date.now();
            if (fullFallback && (remaining < 400 || c.bitrate <= fullFallback.bitrate)) break;
            try {
              const url = 'https://app.c.nf.migu.cn/MIGUM2.0/strategy/listen-url/v2.4?copyrightId='
                + encodeURIComponent(copyrightId)
                + '&contentId=' + encodeURIComponent(contentId)
                + '&resourceType=' + encodeURIComponent(c.resourceType)
                + '&toneFlag=' + encodeURIComponent(c.toneFlag)
                + '&netType=00&scene=';
              const payload = await fetchJson(url, { cookie, headers: extraHeaders, timeout: fullFallback ? remaining : 8000 });
              if (version !== sessionVersion) return changed;
              if (String(payload?.code || '') === '429') {
                rateLimited = true;
                continue;
              }
              received = true;
              if (isExpired(payload)) return expire();
              const d = payload && payload.data;
              const denied = d?.cannotCode && Number(d.cannotCode) !== 0;
              if (denied) lastCannotCode = String(d.cannotCode);
              const streamUrl = d && d.url ? normalizeUrl(d.url) : '';
              if (!streamUrl.startsWith('http')) continue;
              const auditionLen = Number(d.auditionsLength || 0) || 0;
              const songDurSec = Number((d.song && d.song.duration) || 0) || Math.round((Number(song.durationMs || 0) || 0) / 1000);
              const tip = String(d.auditionsTooltips || '');
              const isTrial = tip.indexOf('试听') >= 0
                || (auditionLen > 0 && (songDurSec <= 0 || auditionLen < songDurSec));
              if (denied && !isTrial) continue;
              const fmt = String(d.audioFormatType || c.toneFlag).toUpperCase();
              const resolvedQuality = fmt === 'SQ' || fmt === 'ZQ' ? 'lossless' : (fmt === 'HQ' ? 'exhigh' : 'standard');
              const resolvedBitrate = resolvedQuality === 'lossless' ? 999000 : (resolvedQuality === 'exhigh' ? 320000 : 128000);
              const hit = {
                url: streamUrl,
                quality: resolvedQuality,
                bitrate: resolvedBitrate,
                durationMs: songDurSec > 0 ? songDurSec * 1000 : undefined,
                isTrial,
                resolvedBy: '咪咕音乐',
              };
              if (hit.isTrial) {
                if (!trialFallback) trialFallback = hit;
              } else if (!fullFallback || hit.bitrate > fullFallback.bitrate) {
                fullFallback = hit;
              }
            } catch (error) {
              if (version !== sessionVersion) return changed;
              if (error?.status === 401) return expire();
              if (error?.status === 403) {
                return { unavailable: true, reason: 'vip_required', message: '咪咕音乐拒绝了当前播放授权' };
              }
              if (error?.status === 429) rateLimited = true;
            }
          }
          if (fullFallback) return fullFallback;
          if (trialFallback) return trialFallback;
          if (lastCannotCode) {
            return { unavailable: true, reason: 'vip_required', message: '咪咕音乐该曲目需要会员或受版权限制' };
          }
          // 无明确拒绝才尝试公开标准档，不能用重定向推断会员音质或覆盖试听。
          {
            const c = candidates[candidates.length - 1];
            const fallbackUrl = 'https://app.pd.nf.migu.cn/MIGUM3.0/v1.0/content/sub/listenSong.do?channel=mx'
              + '&copyrightId=' + encodeURIComponent(copyrightId)
              + '&contentId=' + encodeURIComponent(contentId)
              + '&toneFlag=' + encodeURIComponent(c.toneFlag)
              + '&resourceType=' + encodeURIComponent(c.resourceType)
              + '&netType=00';
            try {
              const probe = await coda.net.fetch(fallbackUrl, {
                method: 'HEAD',
                redirect: 'manual',
                cookies: false,
                headers: { 'User-Agent': UA, Referer: 'https://music.migu.cn/' },
                timeout: 4500,
              });
              if (version !== sessionVersion) return changed;
              if (probe && probe.status === 429) {
                rateLimited = true;
              }
              if (probe && probe.status >= 200 && probe.status < 400) {
                return {
                  url: fallbackUrl,
                  quality: c.quality,
                  bitrate: c.bitrate,
                  isTrial: false,
                  resolvedBy: '咪咕音乐',
                };
              }
            } catch (_e) {}
          }
          if (version !== sessionVersion) return changed;
          if (rateLimited) {
            return { unavailable: true, reason: 'rate_limited', message: '咪咕音乐播放接口请求过于频繁，请稍后重试' };
          }
          if (!received) {
            return { unavailable: true, reason: 'network_error', message: '咪咕音乐播放服务暂时无法连接，请稍后重试' };
          }
          return { unavailable: true, reason: 'copyright_restricted', message: '咪咕音乐该曲目暂不可播放或受版权保护' };
        },
      },
      'lyrics@1': {
        async getLyrics(song) {
          const copyrightId = String((song && ((song.data && song.data.copyrightId) || song.id)) || '').trim();
          let lrcUrl = normalizeUrl((song && song.data && song.data.lrcUrl) || '');
          let trcUrl = normalizeUrl((song && song.data && song.data.trcUrl) || '');
          if ((!lrcUrl || !trcUrl) && copyrightId) {
            try {
              const info = await fetchSongResource(copyrightId);
              if (!lrcUrl) lrcUrl = normalizeUrl((info && info.lrcUrl) || '');
              if (!trcUrl) trcUrl = normalizeUrl((info && info.trcUrl) || '');
            } catch (_e) {}
          }
          const fetchLyricText = async (url) => {
            if (!url || !url.startsWith('http')) return '';
            try {
              const res = await coda.net.fetch(url, {
                cookies: false,
                headers: baseHeaders(),
                timeout: 7000,
              });
              if (!res || !res.ok) return '';
              return String(await res.text() || '').replace(/^\uFEFF/, '').trim();
            } catch (_e) {
              return '';
            }
          };
          const sameUrl = Boolean(lrcUrl && trcUrl && lrcUrl === trcUrl);
          const [lrcText, trcText] = await Promise.all([
            fetchLyricText(lrcUrl),
            sameUrl ? Promise.resolve('') : fetchLyricText(trcUrl),
          ]);
          if (lrcText) {
            return {
              lrc: lrcText,
              translation: trcText && trcText !== lrcText ? trcText : null,
              provider: '咪咕音乐',
            };
          }
          if (trcText) {
            return { lrc: trcText, translation: null, provider: '咪咕音乐' };
          }
          return null;
        },
      },
      'auth@1': {
        qrChannels: [],
        webLoginUrl: 'https://music.migu.cn/',
        validate(creds) { return hasAuthSession(creds?.cookie || ''); },
        restoreSession(creds) {
          sessionVersion++;
          sessionExpired = false;
          const cookie = String(creds?.cookie || '').trim();
          savedCookie = hasAuthSession(cookie) ? cookie : '';
          return Boolean(savedCookie);
        },
        getProfile(creds) {
          const ck = String(creds?.cookie ?? savedCookie).trim();
          if (sessionExpired || !hasAuthSession(ck)) return null;
          const uid = accountId(ck);
          let nick = '';
          try { nick = decodeURIComponent(getCookieVal(ck, 'migu_music_nickname') || ''); } catch (_e) {}
          let avatar = '';
          try { avatar = decodeURIComponent(getCookieVal(ck, 'migu_music_avatar') || ''); } catch (_e) {}
          return {
            id: uid || 'migu-user',
            nickname: nick || (uid ? '咪咕听友 ' + uid : '咪咕听友'),
            avatarUrl: avatar.startsWith('http') ? avatar : '',
          };
        },
        // 本地等级和单曲播放成功均不能证明账号拥有全局会员权益。
        getMembership() { return null; },
        logout() {
          sessionVersion++;
          sessionExpired = false;
          savedCookie = '';
        },
      },
    },
  });
}

module.exports = { activate };
