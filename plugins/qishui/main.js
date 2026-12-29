// 汽水音乐全能力 .codaplugin 扩展：支持潮流热歌榜、精选歌单、全曲库搜索、字节 VOD 音频流、逐字歌词与听友热评。

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';
const PC_QUERY_TAIL = 'aid=386088&app_name=luna_pc&device_platform=web';
// 打包时写入 Hub 来源；会员原声由 Hub 使用网页凭据取流并执行 Spade 解密。
const DRM_SERVICE_ORIGIN = '';

function normalizeUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s.startsWith('//')) return 'https:' + s;
  if (s.startsWith('http://')) return 'https://' + s.slice(7);
  return s;
}

function buildImg(obj) {
  if (!obj || typeof obj !== 'object') return '';
  const uri = String(obj.uri || '').trim();
  const base = Array.isArray(obj.urls) && obj.urls[0] ? String(obj.urls[0]).trim() : '';
  return uri && base ? normalizeUrl(base + uri + '~c5_500x500.jpeg') : '';
}

function parseTrack(track) {
  if (!track || !track.id) return null;
  const title = String(track.name || '').trim();
  if (!title) return null;
  const arList = Array.isArray(track.artists) ? track.artists : [];
  const artistId = arList[0] && arList[0].id ? String(arList[0].id) : '';
  const artists = arList.map((a) => String((a && a.name) || '').trim()).filter(Boolean);
  const al = track.album || {};
  return {
    id: String(track.id),
    sourceId: 'qishui',
    sourceName: '汽水音乐',
    title,
    artistId,
    artists: artists.length > 0 ? artists : ['汽水音乐人'],
    album: { id: String(al.id || ''), name: String(al.name || '').trim() },
    albumId: String(al.id || ''),
    albumName: String(al.name || '').trim(),
    durationMs: Number(track.duration || 0) || 0,
    coverUrl: buildImg(al.url_cover),
  };
}

function parsePlaylist(pl) {
  if (!pl || !pl.id) return null;
  const title = String(pl.title || '').trim();
  if (!title) return null;
  return {
    id: String(pl.id),
    sourceId: 'qishui',
    sourceName: '汽水音乐',
    name: title,
    title,
    coverUrl: buildImg(pl.url_cover),
    creator: String((pl.owner && pl.owner.nickname) || '汽水音乐'),
    trackCount: Number(pl.count_tracks || 0) || 0,
    playCount: Number((pl.stats && pl.stats.count_played) || 0) || 0,
    description: String(pl.desc || ''),
  };
}

function activate(coda) {
  let savedCookie = '';

  async function getJson(url, timeout) {
    const headers = { 'User-Agent': UA, Referer: 'https://music.douyin.com/' };
    if (savedCookie) headers.Cookie = savedCookie;
    const res = await coda.net.fetch(url, { cookies: false, headers, timeout: timeout || 9000 });
    if (res.ok === false || Number(res.status) >= 400) {
      const err = new Error('汽水音乐请求失败 HTTP ' + (res.status || 'unknown'));
      err.status = Number(res.status) || 0;
      throw err;
    }
    return res.json();
  }

  async function fetchSeoTrack(trackId) {
    return getJson('https://beta-luna.douyin.com/luna/h5/seo_track?track_id=' + encodeURIComponent(trackId) + '&device_platform=web', 9000);
  }

  async function getRecommendPlaylists() {
    const data = await getJson('https://api.qishui.com/luna/pc/search/playlist?q=' + encodeURIComponent('汽水热歌榜') + '&cursor=0&' + PC_QUERY_TAIL);
    const out = [];
    const groups = (data && data.result_groups) || [];
    for (let i = 0; i < groups.length; i++) {
      const items = (groups[i] && groups[i].data) || [];
      for (let j = 0; j < items.length; j++) {
        const pl = parsePlaylist(items[j] && items[j].entity && items[j].entity.playlist);
        if (pl) out.push(pl);
        if (out.length >= 12) return out;
      }
    }
    return out;
  }

  async function getPlaylistDetail(entity) {
    const pid = (typeof entity === 'string' ? entity : String((entity && entity.id) || '')).trim();
    if (!pid) return null;
    const data = await getJson('https://api.qishui.com/luna/pc/playlist/detail?playlist_id=' + encodeURIComponent(pid) + '&' + PC_QUERY_TAIL, 10000);
    const pl = (data && data.playlist) || {};
    const title = String(pl.title || '汽水歌单').trim();
    const tracks = [];
    const arr = (data && data.media_resources) || [];
    for (let i = 0; i < Math.min(arr.length, 60); i++) {
      const ent = (arr[i] && arr[i].entity) || {};
      const t = (ent.track_wrapper && ent.track_wrapper.track) || ent.track;
      const parsed = parseTrack(t);
      if (parsed) tracks.push(parsed);
    }
    return {
      id: pid, sourceId: 'qishui', sourceName: '汽水音乐', name: title, title,
      coverUrl: buildImg(pl.url_cover), description: String(pl.desc || '').trim(),
      trackCount: tracks.length, tracks, songs: tracks,
    };
  }

  async function searchSongs(keyword, limit) {
    const lim = Math.min(Math.max(Number(limit) || 20, 1), 25);
    const data = await getJson('https://api.qishui.com/luna/pc/search/all?q=' + encodeURIComponent(String(keyword || '')) + '&cursor=0&count=' + lim + '&' + PC_QUERY_TAIL);
    const out = [];
    let firstPid = '';
    const groups = (data && data.result_groups) || [];
    for (let i = 0; i < groups.length; i++) {
      const items = (groups[i] && groups[i].data) || [];
      for (let j = 0; j < items.length; j++) {
        const ent = (items[j] && items[j].entity) || {};
        if (ent.track) {
          const s = parseTrack(ent.track);
          if (s) out.push(s);
        } else if (!firstPid && ent.playlist && ent.playlist.id) {
          firstPid = String(ent.playlist.id);
        }
      }
    }
    if (out.length < 8 && firstPid) {
      const detail = await getPlaylistDetail(firstPid).catch(() => null);
      const extras = (detail && detail.tracks) || [];
      for (let i = 0; i < Math.min(extras.length, 12); i++) {
        if (!out.some((x) => x.id === extras[i].id)) out.push(extras[i]);
        if (out.length >= lim) break;
      }
    }
    return { items: out.slice(0, lim), total: Math.min(out.length, lim), hasMore: false };
  }

  async function searchTyped(keyword, kind, limit) {
    const lim = Math.min(Math.max(Number(limit) || 15, 1), 20);
    const ep = { artists: 'artist', albums: 'album', playlists: 'playlist' }[kind];
    const data = await getJson('https://api.qishui.com/luna/pc/search/' + ep + '?q=' + encodeURIComponent(String(keyword || '')) + '&cursor=0&' + PC_QUERY_TAIL);
    const out = [];
    const groups = (data && data.result_groups) || [];
    for (let i = 0; i < groups.length; i++) {
      const items = (groups[i] && groups[i].data) || [];
      for (let j = 0; j < items.length; j++) {
        const ent = (items[j] && items[j].entity) || {};
        if (kind === 'artists' && ent.artist && ent.artist.id && ent.artist.name) {
          const av = buildImg(ent.artist.url_avatar);
          out.push({ id: String(ent.artist.id), sourceId: 'qishui', sourceName: '汽水音乐', name: String(ent.artist.name).trim(), avatarUrl: av, coverUrl: av });
        } else if (kind === 'albums' && ent.album && ent.album.id && ent.album.name) {
          const ar = (Array.isArray(ent.album.artists) && ent.album.artists[0] && ent.album.artists[0].name) || '汽水音乐';
          out.push({ id: String(ent.album.id), sourceId: 'qishui', sourceName: '汽水音乐', title: String(ent.album.name).trim(), name: String(ent.album.name).trim(), artistName: ar, artists: [ar], coverUrl: buildImg(ent.album.url_cover) });
        } else if (kind === 'playlists' && ent.playlist) {
          const pl = parsePlaylist(ent.playlist);
          if (pl) out.push(pl);
        }
        if (out.length >= lim) return { items: out, total: out.length, hasMore: false };
      }
    }
    return { items: out, total: out.length, hasMore: false };
  }

  async function getRecommendTracks(playlists) {
    for (let i = 0; i < Math.min(playlists.length, 2); i++) {
      const detail = await getPlaylistDetail(playlists[i].id).catch(() => null);
      if (detail && detail.tracks && detail.tracks.length > 0) return detail.tracks.slice(0, 20);
    }
    return (await searchSongs('热歌', 16).catch(() => ({ items: [] }))).items;
  }

  coda.sources.register({
    id: 'qishui',
    capabilities: {
      'recommendations@1': {
        async getRecommendations() {
          const playlists = await getRecommendPlaylists().catch(() => []);
          const songs = await getRecommendTracks(playlists);
          return { songs, playlists, albums: [] };
        },
      },
      'explore@1': {
        async getHotKeywords() {
          try {
            const playlists = await getRecommendPlaylists().catch(() => []);
            const tracks = await getRecommendTracks(playlists);
            const words = [];
            for (let i = 0; i < Math.min(tracks.length, 16); i++) {
              if (tracks[i].title) words.push(tracks[i].title);
              const ar = tracks[i].artists && tracks[i].artists[0];
              if (ar && ar !== '汽水音乐人') words.push(ar);
            }
            return words;
          } catch (_e) { return []; }
        },
      },
      'search@1': {
        searchSongs,
        searchArtists: (kw, limit) => searchTyped(kw, 'artists', limit),
        searchAlbums: (kw, limit) => searchTyped(kw, 'albums', limit),
        searchPlaylists: (kw, limit) => searchTyped(kw, 'playlists', limit),
      },
      'catalog@1': {
        getPlaylistDetail,
        async getArtistDetail(entity) {
          const name = String((entity && entity.name) || (entity && entity.id) || '').trim();
          if (!name) return null;
          const [artistsRes, songsRes, albumsRes] = await Promise.all([
            searchTyped(name, 'artists', 3).catch(() => ({ items: [] })),
            searchSongs(name, 20).catch(() => ({ items: [] })),
            searchTyped(name, 'albums', 15).catch(() => ({ items: [] })),
          ]);
          const matchedArtist = (artistsRes.items || []).find((a) => a.avatarUrl) || null;
          const hotSongs = songsRes.items || [];
          const albums = albumsRes.items || [];
          const cover = (matchedArtist && matchedArtist.avatarUrl) || (albums[0] && albums[0].coverUrl) || (hotSongs[0] && hotSongs[0].coverUrl) || '';
          return {
            id: String((entity && entity.id) || name), sourceId: 'qishui', sourceName: '汽水音乐',
            name, aliases: [], avatarUrl: cover, coverUrl: cover,
            musicSize: hotSongs.length, albumSize: albums.length, briefDesc: '',
            artist: { id: String((entity && entity.id) || name), name, coverUrl: cover, description: '' },
            hotSongs, songs: hotSongs, albums,
          };
        },
        async getAlbumDetail(entity) {
          const title = String((entity && entity.name) || (entity && entity.id) || '').trim();
          if (!title) return null;
          const artist = String((entity && entity.artist) || '').trim();
          const songsRes = await searchSongs(artist ? title + ' ' + artist : title, 18).catch(() => ({ items: [] }));
          const songs = songsRes.items || [];
          const cover = (songs[0] && songs[0].coverUrl) || '';
          return {
            id: String((entity && entity.id) || title), sourceId: 'qishui', sourceName: '汽水音乐',
            title, name: title, coverUrl: cover, artistName: artist || ((songs[0] && songs[0].artists && songs[0].artists[0]) || '汽水音乐'),
            artists: [artist || '汽水音乐'], publishDate: '', company: '', description: '',
            trackCount: songs.length, album: { id: String((entity && entity.id) || title), title, coverUrl: cover, description: '' },
            songs, tracks: songs,
          };
        },
      },
      'playback.audio@1': {
        async getTrackQualities(song) {
          const id = song && song.id ? String(song.id) : '';
          const qualities = [];
          if (DRM_SERVICE_ORIGIN && /^[1-9]\d{0,19}$/.test(id)) {
            qualities.push({
              id: 'original',
              label: '会员原声',
              detail: '使用当前汽水音乐账号获取会员音频流，并由 Hub 执行 Spade 解密',
              badge: 'VIP',
              requiresVip: true,
              available: true,
              selectable: Boolean(savedCookie),
              reason: savedCookie ? undefined : '需登录汽水音乐会员账号',
            });
          }
          qualities.push(
            { id: 'higher', label: '高清音频流', detail: '优先最高可用码率', badge: 'HQ', bitrateKbps: 256, requiresVip: false, available: true, selectable: true },
            { id: 'standard', label: '标准音频流', detail: '基础码率省流播放', badge: '标准', bitrateKbps: 128, requiresVip: false, available: true, selectable: true },
          );
          return {
            qualities,
            defaultQuality: qualities[0].selectable ? qualities[0].id : 'higher',
            supportsQualitySwitch: qualities.length > 1,
          };
        },
        async getAudioSource(song, quality) {
          const id = song && song.id ? String(song.id) : '';
          if (!id) return { unavailable: true, reason: 'unavailable', message: '汽水音乐缺少有效的曲目 ID' };
          const wantsVip = Boolean(DRM_SERVICE_ORIGIN && (quality === 'original' || quality === 'vip' || !quality));
          if (wantsVip) {
            if (!savedCookie) {
              return {
                unavailable: true,
                reason: 'login_required',
                message: '请先登录有有效会员的汽水音乐账号，再播放会员原声',
              };
            }
            try {
              const res = await coda.net.fetch(DRM_SERVICE_ORIGIN + '/api/qishui/drm/resolve', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                json: {
                  trackId: id,
                  auth: savedCookie,
                  expectedDurationMs: Number(song.durationMs) || 0,
                },
                cookies: false,
                timeout: 12000,
              });
              let data = null;
              try { data = await res.json(); } catch (_e) {}
              if (!res.ok) {
                const code = String((data && (data.code || data.error)) || 'network_error');
                const reason = code === 'decrypt_failed' ? 'drm_protected'
                  : (['login_required', 'vip_required', 'track_unavailable', 'drm_protected', 'network_error'].includes(code) ? code : 'unavailable');
                return {
                  unavailable: true,
                  reason,
                  message: (data && data.message) || '汽水音乐会员原声暂不可用',
                };
              }
              if (!data || typeof data.url !== 'string' || !/^https?:\/\//i.test(data.url)) {
                return {
                  unavailable: true,
                  reason: 'network_error',
                  message: '汽水音乐解码服务没有返回可播放地址',
                };
              }
              return {
                url: data.url,
                quality: 'original',
                isTrial: Boolean(data.isTrial),
                resolvedBy: '汽水音乐 · Spade',
                expiresAt: Number(data.expiresAt) || 0,
              };
            } catch (_e) {
              return {
                unavailable: true,
                reason: 'network_error',
                message: '连接汽水音乐解码服务失败，请检查网络或 Hub 配置',
              };
            }
          }
          if (quality === 'original' || quality === 'vip') {
            return {
              unavailable: true,
              reason: 'quality_unsupported',
              message: '当前插件构建未启用汽水音乐会员原声解码',
            };
          }
          let seo = null;
          try {
            seo = await fetchSeoTrack(id);
          } catch (_e) {
            return { unavailable: true, reason: 'network_error', message: '汽水音乐播放服务暂时无法连接，请稍后重试' };
          }
          const vodUrl = seo && seo.track_player && seo.track_player.url_player_info;
          if (!vodUrl || !String(vodUrl).startsWith('http')) {
            return { unavailable: true, reason: 'copyright_restricted', message: '汽水音乐该曲目暂未开放公开播放流' };
          }
          let vod = null;
          try {
            const vodRes = await coda.net.fetch(vodUrl, { cookies: false, headers: { 'User-Agent': UA }, timeout: 9000 });
            if (vodRes.ok === false || Number(vodRes.status) >= 400) throw new Error('HTTP ' + vodRes.status);
            vod = await vodRes.json();
          } catch (_e) {
            return { unavailable: true, reason: 'network_error', message: '汽水音乐播放流服务暂时无法连接，请稍后重试' };
          }
          const plist = ((vod && vod.Result && vod.Result.Data && vod.Result.Data.PlayInfoList) || []).filter(
            (p) => p && String(p.MainPlayUrl || '').startsWith('http')
          );
          if (plist.length === 0) {
            return { unavailable: true, reason: 'unavailable', message: '汽水音乐未返回可用音频流' };
          }
          plist.sort((a, b) => (Number(a.Bitrate) || 0) - (Number(b.Bitrate) || 0));
          const wantStandard = String(quality || '').toLowerCase() === 'standard';
          const picked = wantStandard ? plist[0] : plist[plist.length - 1];
          const br = Number(picked.Bitrate || 128000) || 128000;
          const vodDurS = Number(picked.Duration || 0) || 0;
          const songDur = Number(song.durationMs || 0) || 0;
          const isTrial = vodDurS > 0 && vodDurS <= 45 && songDur > 90000;
          return {
            url: picked.MainPlayUrl,
            quality: br >= 200000 ? 'higher' : 'standard',
            bitrate: br,
            isTrial,
            resolvedBy: '汽水音乐',
          };
        },
      },
      'lyrics@1': {
        async getLyrics(song) {
          const id = song && song.id ? String(song.id).trim() : '';
          if (!id) return null;
          const seo = await fetchSeoTrack(id);
          const lyricObj = (seo && seo.lyric) || {};
          const content = String(lyricObj.content || '');
          if (!content.trim()) return null;
          const transMap = lyricObj.translations && typeof lyricObj.translations === 'object' ? lyricObj.translations : null;
          let translation = '';
          if (transMap) {
            if (typeof transMap.cn === 'string' && transMap.cn.trim()) {
              translation = transMap.cn;
            } else {
              const vals = Object.values(transMap);
              for (let i = 0; i < vals.length; i++) {
                if (typeof vals[i] === 'string' && vals[i].trim()) {
                  translation = vals[i];
                  break;
                }
              }
            }
          }
          if (/\[\d+,\d+\][^[\r\n]*<\d+,\d+,\d+>/.test(content)) {
            return {
              main: { format: 'krc', text: content },
              lrc: content,
              translation: translation.trim() ? translation : null,
              provider: '汽水音乐',
            };
          }
          return {
            lrc: content,
            translation: translation.trim() ? translation : null,
            provider: '汽水音乐',
          };
        },
      },
      'coda.comments@1': {
        async getComments(song, _sort, _offset, limit) {
          const id = song && song.id ? String(song.id) : '';
          if (!id) return { items: [], total: 0, hasMore: false };
          const seo = await fetchSeoTrack(id).catch(() => null);
          const arr = (seo && seo.comments && seo.comments.comments) || [];
          const total = Number((seo && seo.seo_track && seo.seo_track.track && seo.seo_track.track.stats && seo.seo_track.track.stats.count_comment) || arr.length) || 0;
          const lim = Math.min(Math.max(Number(limit) || 20, 1), 30);
          const items = arr.slice(0, lim).map((c) => {
            const content = String((c && c.content) || '').trim();
            if (!content) return null;
            const u = c.user || {};
            return {
              id: String(c.id || ''),
              content,
              likedCount: Number(c.count_digged || 0) || 0,
              time: (Number(c.time_created || 0) || 0) * 1000,
              user: { nickname: String(u.nickname || '汽水听友'), avatarUrl: buildImg(u.medium_avatar_url) },
            };
          }).filter(Boolean);
          const effTotal = Math.max(total, items.length);
          return { items, total: effTotal, hasMore: effTotal > items.length };
        },
      },
      'auth@1': {
        webLoginUrl: 'https://music.douyin.com/',
        webLoginAuthorizeUrl: null,
        loginButtonLabel: '登录汽水音乐',
        webLoginTitle: '汽水音乐',
        webLoginHint: DRM_SERVICE_ORIGIN
          ? '请先登录有有效会员的汽水音乐账号，再导入网页会话 Cookie；如有包含 cookies、iid、device_id、x_helios、x_medusa 的完整 JSON 凭据，可直接粘贴 JSON。请勿输入账号密码。'
          : '请登录汽水音乐后导入网页会话 Cookie；请勿输入账号密码。',
        webLoginTokenLabel: '汽水音乐网页凭据',
        async validate(creds) {
          return Boolean(String((creds && creds.cookie) || '').trim());
        },
        restoreSession(creds) { savedCookie = String((creds && creds.cookie) || '').trim(); },
        getProfile(creds) {
          const ck = String((creds && creds.cookie) || savedCookie || '').trim();
          return ck ? { nickname: '汽水听友' } : null;
        },
        getMembership() { return null; },
        logout() { savedCookie = ''; },
      },
    },
  });
}

module.exports = { activate };
