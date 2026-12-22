// 酷我音乐全能力 .codaplugin 扩展：支持飙升/热歌榜、精选歌单、单曲/歌手/专辑搜索、公开流、官方歌词与实时热搜词。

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

function parseSong(item) {
  if (!item || typeof item !== 'object') return null;
  const rawId = String(item.MUSICRID || item.DC_TARGETID || item.id || '');
  const id = rawId.replace(/^MUSIC_/, '').trim();
  const title = cleanEntities(item.SONGNAME || item.NAME || item.name || '');
  if (!id || !title) return null;
  const artistRaw = cleanEntities(item.ARTIST || item.artist || '未知歌手');
  const artists = artistRaw.split('&').map((x) => x.trim()).filter(Boolean);
  const artistId = String(item.ARTISTID || item.artistid || '');
  const album = cleanEntities(item.ALBUM || item.album || '');
  const albumId = String(item.ALBUMID || item.albumid || '');
  const dur = Number(item.DURATION || item.duration || 0) || 0;
  return {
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
}

function activate(coda) {
  let savedCookie = '';

  async function getJson(url, timeout) {
    const headers = { 'User-Agent': UA, Referer: 'https://www.kuwo.cn/' };
    if (savedCookie) headers.Cookie = savedCookie;
    const res = await coda.net.fetch(url, { cookies: false, headers, timeout: timeout || 8500 });
    return res.json();
  }

  coda.sources.register({
    id: 'kuwo',
    capabilities: {
      'recommendations@1': {
        async getRecommendations() {
          const songs = [];
          const bangs = [93, 16];
          for (let i = 0; i < bangs.length; i++) {
            try {
              const data = await getJson('http://kbangserver.kuwo.cn/ksong.s?from=pc&fmt=json&pn=0&rn=12&type=bang&data=content&id=' + bangs[i] + '&show_copyright_off=0&pcmp4=1&isbang=1');
              const arr = (data && data.musiclist) || [];
              for (let j = 0; j < arr.length; j++) {
                const s = parseSong(arr[j]);
                if (s) songs.push(s);
              }
            } catch (_e) {}
            if (songs.length >= 18) break;
          }
          let playlists = [];
          try {
            const pData = await getJson('http://wapi.kuwo.cn/api/pc/classify/playlist/getRcmPlayList?loginUid=0&loginSid=0&appUid=76039576&pn=1&rn=12&order=hot');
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
            const data = await getJson('http://hotword.kuwo.cn/hotword.s?prod=kwplayer_ar_9.3.0.1&corp=kuwo&newver=2&vipver=9.3.0.1&source=kwplayer_ar_9.3.0.1_40.apk&p2p=1&notrace=0&uid=0&ver=kwplayer_ar_9.3.0.1&plat=ar&rformat=json&encoding=utf8&tabid=1', 6000);
            return ((data && data.tagvalue) || []).map((x) => String(x.key || '')).filter(Boolean).slice(0, 24);
          } catch (_e) { return []; }
        },
      },
      'search@1': {
        async searchSongs(keyword, limit, offset) {
          const rn = Math.min(Math.max(Number(limit) || 20, 1), 30);
          const pn = Math.floor((Number(offset) || 0) / rn);
          const data = await getJson('http://search.kuwo.cn/r.s?all=' + encodeURIComponent(String(keyword || '')) + '&ft=music&rformat=json&encoding=utf8&pcjson=1&vipver=1&pn=' + pn + '&rn=' + rn, 9000);
          const items = ((data && data.abslist) || []).map(parseSong).filter(Boolean);
          return { items, total: items.length, hasMore: false };
        },
        async searchArtists(keyword, limit) {
          const rn = Math.min(Math.max(Number(limit) || 12, 1), 15);
          const data = await getJson('http://search.kuwo.cn/r.s?all=' + encodeURIComponent(String(keyword || '')) + '&ft=artist&rformat=json&encoding=utf8&pcjson=1&pn=0&rn=' + rn);
          const basePic = String((data && data.BASEPICPATH) || 'https://img1.kuwo.cn/star/starheads/');
          const items = ((data && data.abslist) || []).map((row) => {
            const id = String(row.ARTISTID || '');
            const name = cleanEntities(row.ARTIST || '');
            if (!id || !name) return null;
            const rel = String(row.hts_PICPATH || row.PICPATH || '');
            const av = rel.startsWith('http') ? normalizeUrl(rel) : (rel ? normalizeUrl(basePic + rel) : '');
            return { id, sourceId: 'kuwo', sourceName: '酷我音乐', name, avatarUrl: av };
          }).filter(Boolean);
          return { items, total: items.length, hasMore: false };
        },
        async searchAlbums(keyword, limit) {
          const rn = Math.min(Math.max(Number(limit) || 12, 1), 15);
          const data = await getJson('http://search.kuwo.cn/r.s?all=' + encodeURIComponent(String(keyword || '')) + '&ft=album&rformat=json&encoding=utf8&pcjson=1&pn=0&rn=' + rn);
          const items = ((data && data.albumlist) || []).map((row) => {
            const id = String(row.albumid || row.DC_TARGETID || '');
            const title = cleanEntities(row.name || '');
            if (!id || !title) return null;
            const artist = cleanEntities(row.artist || '酷我音乐');
            return {
              id, sourceId: 'kuwo', sourceName: '酷我音乐', title, name: title,
              artistName: artist, artists: [artist],
              coverUrl: upgradeKuwoCover(row.pic, ''),
              publishDate: String(row.pub || ''),
            };
          }).filter(Boolean);
          return { items, total: items.length, hasMore: false };
        },
      },
      'catalog@1': {
        async getPlaylistDetail(entity) {
          const pid = (typeof entity === 'string' ? entity : String((entity && entity.id) || '')).trim();
          if (!pid) return null;
          const data = await getJson('http://nplserver.kuwo.cn/pl.svc?op=getlistinfo&pid=' + encodeURIComponent(pid) + '&pn=0&rn=60&encode=utf8&keyset=pl2012&identity=kuwo&pcmp4=1&vipver=MUSIC_9.0.5.0_W1&newver=1', 9000);
          const title = cleanEntities(data.title || '酷我歌单');
          const tracks = ((data && data.musiclist) || []).map(parseSong).filter(Boolean);
          return {
            id: pid, sourceId: 'kuwo', sourceName: '酷我音乐', name: title, title,
            coverUrl: normalizeUrl(data.pic || ''),
            description: cleanEntities(data.info || ''),
            trackCount: tracks.length, tracks, songs: tracks,
          };
        },
      },
      'playback.audio@1': {
        async getAudioSource(song) {
          const id = String((song && song.id) || '').replace(/^MUSIC_/, '');
          if (!id) return null;
          const data = await getJson('https://antiserver.kuwo.cn/anti.s?type=convert_url3&rid=' + encodeURIComponent(id) + '&format=mp3');
          const url = String((data && data.url) || '');
          if (!url.startsWith('http')) return null;
          return { url, quality: 'standard', bitrate: 128000, isTrial: false, resolvedBy: '酷我音乐' };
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
      'auth@1': {
        webLoginUrl: 'https://www.kuwo.cn/',
        restoreSession(creds) { savedCookie = String((creds && creds.cookie) || '').trim(); },
        getProfile(creds) {
          const ck = String((creds && creds.cookie) || savedCookie || '').trim();
          return ck ? { nickname: '酷我听友' } : null;
        },
        getMembership() { return null; },
        logout() { savedCookie = ''; },
      },
    },
  });
}

module.exports = { activate };
