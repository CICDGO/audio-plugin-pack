// Audius 全能力 .codaplugin 扩展：开放音乐目录搜索、趋势推荐、艺术家详情与官方音频直链。

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';
const APP_NAME = 'CodaOmniHub';
const API_BASE = 'https://api.audius.co/v1';

function pickArtwork(obj) {
  if (!obj || typeof obj !== 'object') return '';
  return String(obj['1000x1000'] || obj['480x480'] || obj['640x'] || obj['150x150'] || '').trim();
}

function parseTrack(track) {
  if (!track || !track.id || !track.title) return null;
  const user = track.user || {};
  const artist = String(user.name || user.handle || 'Audius Artist').trim();
  return {
    id: String(track.id),
    sourceId: 'audius',
    sourceName: 'Audius',
    title: String(track.title).trim(),
    artistId: user.id ? String(user.id) : '',
    artists: [artist],
    album: { name: String(track.album_name || track.genre || 'Audius') },
    albumName: String(track.album_name || track.genre || 'Audius'),
    durationMs: (Number(track.duration) || 0) * 1000,
    coverUrl: pickArtwork(track.artwork) || pickArtwork(user.profile_picture),
    data: {
      streamUrl: API_BASE + '/tracks/' + encodeURIComponent(track.id) + '/stream?app_name=' + APP_NAME,
      permalink: String(track.permalink || ''),
    },
  };
}

function parseUser(user) {
  if (!user || !user.id) return null;
  const name = String(user.name || user.handle || '').trim();
  if (!name) return null;
  const avatar = pickArtwork(user.profile_picture);
  return {
    id: String(user.id),
    sourceId: 'audius',
    sourceName: 'Audius',
    name,
    avatarUrl: avatar,
    coverUrl: avatar,
    musicSize: Number(user.track_count || 0) || 0,
    albumSize: Number(user.album_count || 0) || 0,
    briefDesc: String(user.bio || ''),
  };
}

function activate(coda) {
  async function getJson(url, timeout) {
    const res = await coda.net.fetch(url, {
      cookies: false,
      headers: { 'User-Agent': UA, Accept: 'application/json' },
      timeout: timeout || 9000,
    });
    if (res.ok === false) throw new Error('Audius 请求失败 HTTP ' + res.status);
    return res.json();
  }

  function withApp(path, params) {
    const qs = new URLSearchParams(Object.assign({}, params || {}, { app_name: APP_NAME }));
    return API_BASE + path + '?' + qs.toString();
  }

  async function searchSongs(keyword, limit, offset) {
    const lim = Math.min(Math.max(Number(limit) || 20, 1), 25);
    const off = Math.max(Number(offset) || 0, 0);
    const data = await getJson(withApp('/tracks/search', { query: String(keyword || ''), limit: lim, offset: off }));
    const items = ((data && data.data) || []).map(parseTrack).filter(Boolean);
    return { items, total: items.length, hasMore: items.length >= lim };
  }

  async function searchArtists(keyword, limit) {
    const lim = Math.min(Math.max(Number(limit) || 12, 1), 20);
    const data = await getJson(withApp('/users/search', { query: String(keyword || ''), limit: lim }));
    const items = ((data && data.data) || []).map(parseUser).filter(Boolean);
    return { items, total: items.length, hasMore: false };
  }

  async function trendingTracks(limit) {
    const data = await getJson(withApp('/tracks/trending', { limit: Math.min(Math.max(limit || 20, 1), 30) }));
    return ((data && data.data) || []).map(parseTrack).filter(Boolean);
  }

  coda.sources.register({
    id: 'audius',
    capabilities: {
      'recommendations@1': {
        async getRecommendations() {
          const songs = await trendingTracks(20).catch(() => []);
          return { songs, playlists: [], albums: [] };
        },
      },
      'explore@1': {
        async getHotKeywords() {
          const songs = await trendingTracks(12).catch(() => []);
          const out = [];
          for (let i = 0; i < songs.length; i++) {
            if (songs[i].artists && songs[i].artists[0]) out.push(songs[i].artists[0]);
            if (songs[i].title) out.push(songs[i].title);
            if (out.length >= 20) break;
          }
          return out.slice(0, 20);
        },
      },
      'search@1': { searchSongs, searchArtists },
      'catalog@1': {
        async getPlaylistDetail(entity) {
          const id = String((entity && entity.id) || entity || '').trim();
          if (!id) return null;
          const [plRes, tracksRes] = await Promise.all([
            getJson(withApp('/playlists/' + encodeURIComponent(id)), 9000).catch(() => null),
            getJson(withApp('/playlists/' + encodeURIComponent(id) + '/tracks', { limit: 200 }), 10000).catch(() => null),
          ]);
          const pl = (plRes && plRes.data) || {};
          const tracks = ((tracksRes && tracksRes.data) || []).map(parseTrack).filter(Boolean);
          const title = String(pl.playlist_name || pl.name || 'Audius 歌单').trim();
          return {
            id: String(id), sourceId: 'audius', sourceName: 'Audius', name: title, title,
            coverUrl: pickArtwork(pl.artwork),
            creatorName: String((pl.user && pl.user.name) || 'Audius'),
            description: String(pl.description || ''),
            trackCount: tracks.length, tracks, songs: tracks,
          };
        },
        async getArtistDetail(entity) {
          let userId = String((entity && entity.id) || '').trim();
          const fallbackName = String((entity && entity.name) || '').trim();
          if (!userId && fallbackName) {
            const found = (await searchArtists(fallbackName, 1).catch(() => ({ items: [] }))).items[0];
            if (found) userId = found.id;
          }
          if (!userId) return null;
          const [userRes, tracksRes] = await Promise.all([
            getJson(withApp('/users/' + encodeURIComponent(userId)), 8000).catch(() => null),
            getJson(withApp('/users/' + encodeURIComponent(userId) + '/tracks', { limit: 30, sort: 'plays' }), 9000).catch(() => null),
          ]);
          const user = parseUser(userRes && userRes.data);
          const hotSongs = ((tracksRes && tracksRes.data) || []).map(parseTrack).filter(Boolean);
          const name = (user && user.name) || fallbackName;
          if (!name) return null;
          const cover = (user && user.avatarUrl) || (hotSongs[0] && hotSongs[0].coverUrl) || '';
          return {
            id: String(userId), sourceId: 'audius', sourceName: 'Audius', name,
            aliases: [], avatarUrl: cover, coverUrl: cover,
            musicSize: hotSongs.length, albumSize: (user && user.albumSize) || 0,
            briefDesc: (user && user.briefDesc) || '',
            artist: { id: String(userId), name, coverUrl: cover, description: (user && user.briefDesc) || '' },
            hotSongs, songs: hotSongs, albums: [],
          };
        },
      },
      'playback.audio@1': {
        async getTrackQualities() {
          return [{ id: 'standard', label: '官方音频流', detail: 'Audius 官方原始流', badge: 'AAC', requiresVip: false, available: true, selectable: true }];
        },
        async getAudioSource(song) {
          const id = String((song && song.id) || '').trim();
          if (!id) return { unavailable: true, reason: 'unavailable', message: 'Audius 缺少有效的曲目 ID' };
          const url = (song && song.data && song.data.streamUrl)
            || API_BASE + '/tracks/' + encodeURIComponent(id) + '/stream?app_name=' + APP_NAME;
          return { url, quality: 'standard', isTrial: false, resolvedBy: 'Audius' };
        },
      },
    },
  });
}

module.exports = { activate };
