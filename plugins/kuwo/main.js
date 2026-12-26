// 酷我音乐全能力 .codaplugin 扩展：支持飙升/热歌榜、精选歌单、四类搜索、歌手/专辑/歌单详情、公开流、官方歌词、热评与实时热搜词。

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';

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

  async function getJson(url, timeout) {
    const headers = { 'User-Agent': UA, Referer: 'https://www.kuwo.cn/' };
    if (savedCookie) headers.Cookie = savedCookie;
    const budget = timeout || 8500;
    const start = Date.now();
    let res;
    try {
      res = await coda.net.fetch(url, { cookies: false, headers, timeout: budget });
    } catch (error) {
      // 公开元数据只在连接很快中断时重试一次，沿用原有总时间预算。
      const elapsed = Date.now() - start;
      if (elapsed >= 1200 || savedCookie || !url.startsWith('https://search.kuwo.cn/')) throw error;
      res = await coda.net.fetch(url, { cookies: false, headers, timeout: budget - elapsed });
    }
    if (res.status >= 400) throw new Error('上游请求失败 HTTP ' + res.status);
    return parseLooseJson(await res.text());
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
            { id: 'exhigh', label: '高品 MP3', detail: '320 kbps', badge: '320k', bitrateKbps: 320, requiresVip: false, available: true, selectable: true },
            { id: 'standard', label: '标准 MP3', detail: '128 kbps', badge: '128k', bitrateKbps: 128, requiresVip: false, available: true, selectable: true },
          ];
        },
        async getAudioSource(song, quality) {
          const id = String((song && song.id) || '').replace(/^MUSIC_/, '');
          if (!id) return { unavailable: true, reason: 'unavailable', message: '酷我音乐缺少有效的曲目 RID' };
          const wantHigh = String(quality || '').toLowerCase() === 'exhigh';
          const brParam = wantHigh ? '&br=320kmp3' : '&br=128kmp3';
          let data = await getJson('https://antiserver.kuwo.cn/anti.s?type=convert_url3&rid=' + encodeURIComponent(id) + '&format=mp3' + brParam);
          let url = String((data && data.url) || '');
          if (!url.startsWith('http') && wantHigh) {
            data = await getJson('https://antiserver.kuwo.cn/anti.s?type=convert_url3&rid=' + encodeURIComponent(id) + '&format=mp3');
            url = String((data && data.url) || '');
          }
          if (!url.startsWith('http')) {
            return { unavailable: true, reason: 'copyright_restricted', message: '酷我音乐该曲目受版权或会员限制，暂无法播放' };
          }
          const resolvedHigh = wantHigh && brParam.includes('320') && String(url).includes('320');
          return {
            url,
            quality: resolvedHigh ? 'exhigh' : 'standard',
            bitrate: resolvedHigh ? 320000 : 128000,
            isTrial: false,
            resolvedBy: '酷我音乐',
          };
        },
      },
      'lyrics@1': {
        async getLyrics(song) {
          const id = String((song && song.id) || '').replace(/^MUSIC_/, '');
          if (!id) return null;
          const data = await getJson('https://www.kuwo.cn/openapi/v1/www/lyric/getlyric?musicId=' + encodeURIComponent(id), 7000);
          const list = data && data.data && data.data.lrclist;
          if (!Array.isArray(list) || list.length === 0) return null;
          const lines = list.map((it) => {
            const sec = Number(it.time || 0) || 0;
            const m = String(Math.floor(sec / 60)).padStart(2, '0');
            const s = (sec - Math.floor(sec / 60) * 60).toFixed(2).padStart(5, '0');
            return '[' + m + ':' + s + ']' + String(it.lineLyric || '').trim();
          });
          return { lrc: lines.join('\n'), provider: '酷我音乐' };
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
        restoreSession(creds) { savedCookie = String((creds && creds.cookie) || '').trim(); },
        getProfile(creds) {
          const ck = String((creds && creds.cookie) || savedCookie || '').trim();
          if (!ck) return null;
          const uid = getCookieVal(ck, 'userid') || getCookieVal(ck, 'uid') || '';
          let nick = getCookieVal(ck, 'uname') || getCookieVal(ck, 'nickname') || '';
          try { nick = decodeURIComponent(nick); } catch (_e) {}
          return { id: uid, nickname: nick || (uid ? '酷我用户 ' + uid : '酷我听友') };
        },
        getMembership() { return null; },
        logout() { savedCookie = ''; },
      },
    },
  });
}

module.exports = { activate };
