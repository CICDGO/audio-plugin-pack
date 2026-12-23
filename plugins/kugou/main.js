// 酷狗音乐全能力 .codaplugin 扩展：支持 TOP500 榜单、精选歌单、四类全搜索、歌手/专辑/歌单详情、公开音频流、歌词、官方扫码/短信登录与云端歌单同步。

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';
const WEB_SIGN_SALT = 'NVPh5oo715z5DIWAeQlhMDsWXXQV4hwt';
const ANDROID_SIGN_SALT = 'OIlwieks28dk2k092lksi2UIkp';
const KUGOU_APPID = '1014';
const KUGOU_SRC_APPID = '2919';
const KUGOU_CLIENT_VER = '20000';
const KUGOU_ANDROID_APPID = '1005';
const KUGOU_ANDROID_VER = '12569';

function normalizeUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s.startsWith('//')) return 'https:' + s;
  if (s.startsWith('http://')) return 'https://' + s.slice(7);
  return s;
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

function parseKugouRow(item) {
  if (!item || !item.hash) return null;
  const filename = String(item.filename || item.name || '');
  const splitIdx = filename.indexOf(' - ');
  const fbArtist = splitIdx > 0 ? filename.slice(0, splitIdx).trim() : '未知歌手';
  const fbTitle = splitIdx > 0 ? filename.slice(splitIdx + 3).trim() : filename.trim();
  const title = String(item.songname || '').trim() || fbTitle;
  if (!title) return null;
  const singerInfo = Array.isArray(item.singerinfo) ? item.singerinfo : [];
  const artist = String(item.singername || '').trim() || singerInfo.map((x) => x && x.name).filter(Boolean).join(' / ') || fbArtist;
  const artistId = String((singerInfo[0] && singerInfo[0].id) || item.singerid || '');
  const album = String(item.album_name || (item.albuminfo && item.albuminfo.name) || '');
  const albumId = String(item.album_id || (item.albuminfo && item.albuminfo.id) || '');
  const durMs = Number(item.timelen || 0) > 0 ? Number(item.timelen) : (Number(item.duration || 0) || 0) * 1000;
  const rawCover = String(item.cover || item.album_sizable_cover || (item.trans_param && item.trans_param.union_cover) || '');
  return {
    id: String(item.hash),
    sourceId: 'kugou',
    sourceName: '酷狗音乐',
    title,
    artistId,
    artists: [artist],
    album: { id: albumId, name: album },
    albumId,
    albumName: album,
    durationMs: durMs,
    coverUrl: formatKugouImg(rawCover, 400),
  };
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
  const qrSessions = {};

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

  function getAuthPair() {
    const uid = getCookieVal(savedCookie, 'userid') || getCookieVal(savedCookie, 'KugooID');
    const token = getCookieVal(savedCookie, 'token') || getCookieVal(savedCookie, 't');
    return { uid, token };
  }

  function makeDeviceMid(seed) {
    return String(coda.crypto.md5('coda_kg_' + (seed || 'guest'), 'hex')).toLowerCase();
  }

  async function searchSongs(keyword, limit, offset) {
    const lim = Math.min(Math.max(Number(limit) || 20, 1), 25);
    const page = Math.floor((Number(offset) || 0) / lim) + 1;
    const res = await coda.net.fetch('http://mobilecdn.kugou.com/api/v3/search/song?format=json&keyword=' + encodeURIComponent(String(keyword || '')) + '&page=' + page + '&pagesize=' + lim, {
      cookies: false, headers: { 'User-Agent': UA }, timeout: 9000,
    });
    const data = await res.json();
    const items = (((data && data.data && data.data.info) || [])).map(parseKugouRow).filter(Boolean);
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

  async function getCloudPlaylistTracks(globalCollectionId) {
    const { uid, token } = getAuthPair();
    if (!uid || !token) return [];
    const mid = makeDeviceMid(uid);
    const q = buildSignedQuery({
      appid: KUGOU_APPID, clienttime: String(Date.now()), clientver: KUGOU_CLIENT_VER,
      dfid: '-', mid, uuid: mid, platid: '4', srcappid: KUGOU_SRC_APPID,
      token, userid: uid, global_collection_id: globalCollectionId,
      page: '1', pagesize: '100', type: '0', area_code: '1', begin_idx: '0', need_sort: '1', module: 'CloudMusic',
    }, false);
    const res = await coda.net.fetch('https://gateway.kugou.com/pubsongs/v2/get_other_list_file_nofilt?' + q, {
      cookies: false, headers: { 'User-Agent': UA }, timeout: 10000,
    });
    const data = await res.json();
    const rows = (data && data.data && data.data.songs) || [];
    return rows.map(parseKugouRow).filter(Boolean);
  }

  async function getPlaylistDetail(entity) {
    const pid = (typeof entity === 'string' ? entity : String((entity && entity.id) || '')).trim();
    if (!pid) return null;
    if (pid.startsWith('collection_')) {
      const tracks = await getCloudPlaylistTracks(pid).catch(() => []);
      const name = (entity && entity.name) || '酷狗云端歌单';
      return {
        id: pid, sourceId: 'kugou', sourceName: '酷狗音乐', name, title: name,
        coverUrl: (tracks[0] && tracks[0].coverUrl) || '',
        description: '', trackCount: tracks.length, tracks, songs: tracks,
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

  async function getArtistDetail(entity) {
    const rawId = String((entity && entity.id) || '').trim();
    const fallbackName = String((entity && entity.name) || '').trim();
    if (/^\d+$/.test(rawId) && rawId !== '0') {
      const [infoRes, songsRes, alRes] = await Promise.all([
        coda.net.fetch('http://mobilecdn.kugou.com/api/v3/singer/info?singerid=' + rawId, { cookies: false, headers: { 'User-Agent': UA }, timeout: 8000 }).then((r) => r.json()).catch(() => null),
        coda.net.fetch('http://mobilecdn.kugou.com/api/v3/singer/song?singerid=' + rawId + '&page=1&pagesize=30&sorttype=2', { cookies: false, headers: { 'User-Agent': UA }, timeout: 8000 }).then((r) => r.json()).catch(() => null),
        coda.net.fetch('http://mobilecdn.kugou.com/api/v3/singer/album?singerid=' + rawId + '&page=1&pagesize=20', { cookies: false, headers: { 'User-Agent': UA }, timeout: 8000 }).then((r) => r.json()).catch(() => null),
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
            artistId: rawId, artistName: name, artists: [name],
            coverUrl: formatKugouImg(al.imgurl || '', 400),
            publishDate: String(al.publishtime || '').slice(0, 10),
          };
        }).filter(Boolean);
        const briefDesc = String(info.intro || '').trim();
        return {
          id: rawId, sourceId: 'kugou', sourceName: '酷狗音乐', name, aliases: [],
          avatarUrl, coverUrl: avatarUrl,
          musicSize: Number(info.songcount || hotSongs.length) || hotSongs.length,
          albumSize: Number(info.albumcount || albums.length) || albums.length,
          briefDesc, artist: { id: rawId, name, coverUrl: avatarUrl, description: briefDesc },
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
      'catalog@1': { getPlaylistDetail, getArtistDetail, getAlbumDetail },
      'playback.audio@1': {
        async getTrackQualities() {
          return [
            { id: 'standard', label: '平台默认流', detail: '公开播放接口（自动码率）', badge: '标准流', bitrateKbps: 128, requiresVip: false, available: true, selectable: true },
          ];
        },
        async getAudioSource(song, _quality) {
          const hash = song && song.id ? String(song.id) : '';
          if (!hash) return { unavailable: true, reason: 'unavailable', message: '酷狗音乐缺少有效的音频 Hash' };
          const headers = { 'User-Agent': UA };
          if (savedCookie) headers.Cookie = savedCookie;
          const res = await coda.net.fetch('https://m.kugou.com/app/i/getSongInfo.php?cmd=playInfo&hash=' + encodeURIComponent(hash), {
            cookies: false, headers, timeout: 8000,
          });
          const data = await res.json();
          const url = String(data.url || (Array.isArray(data.backup_url) ? data.backup_url[0] : '') || '');
          if (!url.startsWith('http')) {
            return Number(data.privilege || 0) >= 8 || Number(song && song.fee) === 1
              ? { unavailable: true, reason: 'vip_required', message: '酷狗音乐该曲目需要平台会员或受版权/加密限制，当前公开接口暂无法播放' }
              : { unavailable: true, reason: 'copyright_restricted', message: '酷狗音乐该曲目暂不可播放或受版权保护' };
          }
          const br = (Number(data.bitRate || 128) || 128) * 1000;
          const timeLenS = Number(data.timeLength || 0) || 0;
          const songDur = Number(song.durationMs || 0) || 0;
          const isTrial = Number(data.is_free_part || 0) === 1 || (timeLenS > 0 && timeLenS <= 65 && songDur > 90000);
          return { url, quality: br >= 300000 ? 'exhigh' : 'standard', bitrate: br, isTrial, resolvedBy: '酷狗音乐' };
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
          const dRes = await coda.net.fetch('http://lyrics.kugou.com/download?ver=1&client=pc&id=' + encodeURIComponent(cand.id) + '&accesskey=' + encodeURIComponent(cand.accesskey) + '&fmt=lrc&charset=utf8', {
            cookies: false, headers: { 'User-Agent': UA }, timeout: 7000,
          });
          const dData = await dRes.json();
          if (!dData || !dData.content) return null;
          const lrc = coda.codec.utf8.decode(coda.codec.base64.decode(String(dData.content).trim()));
          return lrc.trim() ? { lrc, provider: '酷狗音乐' } : null;
        },
      },
      'auth@1': {
        qrChannels: [],
        async createQr() {
          const devToken = String(coda.crypto.uuid()).replace(/-/g, '');
          const qrcodeTxt = 'https://h5.kugou.com/apps/loginQRCode/html/index.html?appid=' + KUGOU_APPID + '&';
          const q = buildSignedQuery({
            appid: KUGOU_APPID, clienttime: String(Date.now()), clientver: KUGOU_CLIENT_VER,
            mid: devToken, plat: '4', qrcode_txt: qrcodeTxt, srcappid: KUGOU_SRC_APPID, type: '1', uuid: devToken,
          }, false);
          const res = await coda.net.fetch('https://login-user.kugou.com/v2/qrcode?' + q, {
            cookies: false, headers: { 'User-Agent': UA, Referer: 'https://www.kugou.com/' }, timeout: 10000,
          });
          const data = await res.json();
          const qrKey = String((data && data.data && data.data.qrcode) || '').trim();
          if (!qrKey) throw new Error('酷狗二维码生成失败（错误码 ' + String(data.error_code || -1) + '）');
          const img = data.data && data.data.qrcode_img ? stripDataUrl(data.data.qrcode_img) : null;
          qrSessions[qrKey] = { mid: devToken, uuid: devToken, nickname: null, avatarUrl: null };
          return { key: qrKey, url: qrcodeTxt + 'qrcode=' + qrKey, imageBase64: img, prompt: '请打开手机酷狗音乐 App 扫描二维码并确认登录' };
        },
        async checkLogin(key) {
          const sess = qrSessions[key] || { mid: 'codaomni_kugou_web', uuid: 'codaomni_kugou_web', nickname: null, avatarUrl: null };
          const q = buildSignedQuery({
            appid: KUGOU_APPID, clienttime: String(Date.now()), clientver: KUGOU_CLIENT_VER,
            mid: sess.mid, plat: '4', qrcode: key, srcappid: KUGOU_SRC_APPID, uuid: sess.uuid,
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
            if (nick) parts.push('coda_kg_nick=' + encodeURIComponent(nick));
            if (pic) parts.push('coda_kg_avatar=' + encodeURIComponent(pic));
            if (setCookies) parts.push(setCookies);
            const cookie = parts.join('; ');
            savedCookie = cookie;
            return { status: 'confirmed', nickname: nick || (uid ? '酷狗用户 ' + uid : '酷狗听友'), avatarUrl: pic, credentials: { cookie }, message: '酷狗账号登录成功' };
          }
          delete qrSessions[key];
          return { status: 'expired', message: '二维码已过期，请点击刷新重新生成' };
        },
        cancelQr(key) { delete qrSessions[key]; },
        async sendSmsCode(params) {
          const clean = String((params && params.phone) || '').replace(/\D/g, '');
          if (clean.length < 7) throw new Error('请输入有效的手机号码');
          const mid = String(coda.crypto.uuid()).replace(/-/g, '');
          const bodyStr = JSON.stringify({ mobile: clean, businessid: 5 });
          const q = buildSignedQuery({
            appid: KUGOU_ANDROID_APPID, clienttime: String(Math.floor(Date.now() / 1000)),
            clientver: KUGOU_ANDROID_VER, dfid: '-', mid, plat: '4', srcappid: KUGOU_SRC_APPID, uuid: mid,
          }, true, bodyStr);
          const res = await coda.net.fetch('https://login-user.kugou.com/v2/send_mobile_code?' + q, {
            method: 'POST', cookies: false, headers: { 'User-Agent': UA, 'Content-Type': 'application/json' }, body: bodyStr, timeout: 10000,
          });
          const data = await res.json();
          if (Number(data.status) === 1) return { ok: true, message: '酷狗短信验证码已发送，请注意查收' };
          const code = Number(data.error_code || -1);
          if (code === 20017 || code === 20028 || code === 20035) {
            throw new Error('酷狗安全风控要求在手机端验证（' + code + '），请直接使用「扫码登录」');
          }
          throw new Error(String(data.data || '发送酷狗验证码失败') + '（错误码 ' + code + '）');
        },
        async smsLogin(params) {
          const clean = String((params && params.phone) || '').replace(/\D/g, '');
          const code = String((params && params.code) || '').trim();
          if (clean.length < 7 || code.length < 4) throw new Error('请输入完整的手机号与短信验证码');
          const mid = String(coda.crypto.uuid()).replace(/-/g, '');
          const bodyStr = JSON.stringify({ mobile: clean, code, plat: 4, support_multi: 1 });
          const q = buildSignedQuery({
            appid: KUGOU_ANDROID_APPID, clienttime: String(Math.floor(Date.now() / 1000)),
            clientver: KUGOU_ANDROID_VER, dfid: '-', mid, plat: '4', srcappid: KUGOU_SRC_APPID, uuid: mid,
          }, true, bodyStr);
          const res = await coda.net.fetch('https://login-user.kugou.com/v7/login_by_verifycode?' + q, {
            method: 'POST', cookies: false, headers: { 'User-Agent': UA, 'Content-Type': 'application/json' }, body: bodyStr, timeout: 10000,
          });
          const setCookies = collectSetCookies(res);
          const data = await res.json();
          if (Number(data.status) !== 1) {
            throw new Error(String(data.data || '酷狗验证码登录未通过') + '（错误码 ' + String(data.error_code || -1) + '，可切换扫码登录）');
          }
          const inner = data.data || {};
          const token = String(inner.token || '').trim();
          const uid = inner.userid !== undefined && inner.userid !== null ? String(inner.userid).trim() : '';
          const nick = String(inner.nickname || '').trim();
          const pic = normalizeUrl(inner.pic || '');
          const parts = [];
          if (token) { parts.push('token=' + token); parts.push('t=' + token); }
          if (uid) { parts.push('userid=' + uid); parts.push('KugooID=' + uid); }
          if (nick) parts.push('coda_kg_nick=' + encodeURIComponent(nick));
          if (pic) parts.push('coda_kg_avatar=' + encodeURIComponent(pic));
          if (setCookies) parts.push(setCookies);
          const cookie = parts.join('; ');
          savedCookie = cookie;
          return { ok: true, nickname: nick || '酷狗听友', avatarUrl: pic || null, credentials: { cookie } };
        },
        restoreSession(creds) { savedCookie = String((creds && creds.cookie) || '').trim(); },
        getProfile(creds) {
          const ck = String((creds && creds.cookie) || savedCookie || '').trim();
          if (!ck) return null;
          const uid = getCookieVal(ck, 'userid') || getCookieVal(ck, 'KugooID');
          let nick = '';
          try { nick = decodeURIComponent(getCookieVal(ck, 'coda_kg_nick')); } catch (_e) {}
          let av = '';
          try { av = decodeURIComponent(getCookieVal(ck, 'coda_kg_avatar')); } catch (_e) {}
          return { id: uid, userId: uid, nickname: nick || (uid ? '酷狗用户 ' + uid : '酷狗听友'), avatarUrl: av.startsWith('http') ? av : '' };
        },
        getMembership() { return null; },
        logout() { savedCookie = ''; },
      },
      'library@1': {
        async getUserPlaylists() {
          const { uid, token } = getAuthPair();
          if (!uid || !token) return [];
          const playlists = [];
          const mid = makeDeviceMid(uid);
          const bodyStr = JSON.stringify({ userid: uid, token, total_ver: 979, type: 2, page: 1, pagesize: 80 });
          const q = buildSignedQuery({
            appid: KUGOU_APPID, clienttime: String(Date.now()), clientver: KUGOU_CLIENT_VER,
            dfid: '-', mid, uuid: mid, platid: '4', srcappid: KUGOU_SRC_APPID, token, userid: uid,
          }, false, bodyStr);
          const res = await coda.net.fetch('https://gateway.kugou.com/v7/get_all_list?' + q, {
            method: 'POST', cookies: false, body: bodyStr, timeout: 10000,
            headers: { 'User-Agent': UA, 'Content-Type': 'application/json', 'x-router': 'cloudlist.service.kugou.com', 'kg-tid': '36' },
          });
          const data = await res.json();
          const list = data && data.data && data.data.info;
          if (!Array.isArray(list)) throw new Error('歌单列表加载失败');
          list.forEach((it) => {
            const gid = String(it.global_collection_id || '').trim();
            const name = String(it.name || '').trim();
            const count = Number(it.count || 0) || 0;
            if (!gid || !name) return;
            if (count === 0 && name === '默认收藏') return;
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
          const playlists = await library.getUserPlaylists().catch(() => []);
          const liked = playlists.find((pl) => pl.name.indexOf('喜欢') >= 0);
          let likedSongs = [];
          if (liked) {
            likedSongs = (await getCloudPlaylistTracks(liked.id).catch(() => [])).slice(0, 100);
          }
          return { sourceId: 'kugou', playlists, playlistGroups: summarizeGroups(playlists), likedSongs, albums: [], artists: [], recentSongs: [] };
        },
        async getLikedSongs() { return (await library.getUserLibrary()).likedSongs; },
      },
    },
  };
  // 一些宿主会脱离原对象调用能力方法，使用闭包保留资料库引用。
  const library = source.capabilities['library@1'];
  coda.sources.register(source);
}

module.exports = { activate };
