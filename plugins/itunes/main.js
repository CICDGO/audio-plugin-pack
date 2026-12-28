// Apple Music 全能力 .codaplugin 扩展：接入官方 AMP API、iTunes Search、iCloud 资料库歌单分组、AMLL 与官方 TTML 歌词。

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';
// 可选外部 Hub 来源；默认留空，双端优先通过通用宿主原语（coda.native + coda.media）加载插件自带原生核心，零 Node.js 运行。
const DRM_SERVICE_ORIGIN = '';
const APPLE_OFFICIAL_LOGIN_URL = 'https://music.apple.com/cn/login';

function extractMediaUserToken(raw) {
  const trimmed = String(raw || '').trim().replace(/^["']|["']$/g, '');
  if (!trimmed) return '';
  // MusicKit 授权流程已停用，只接受 music.apple.com 网页会话的 media-user-token。
  if (trimmed.startsWith('musickit-v1:')) return '';
  const parts = trimmed.split(';');
  for (let i = 0; i < parts.length; i++) {
    const eq = parts[i].indexOf('=');
    if (eq > 0) {
      const k = parts[i].slice(0, eq).trim().toLowerCase();
      if (k === 'media-user-token' || k === 'music-user-token') {
        const val = parts[i].slice(eq + 1).trim().replace(/^["']|["']$/g, '');
        if (val.length >= 20) return val;
      }
    }
  }
  if (trimmed.indexOf(';') < 0 && trimmed.length >= 20) return trimmed;
  return '';
}

function catalogTrackId(song) {
  const raw = song && song.data && song.data.appleCatalogId
    ? song.data.appleCatalogId
    : (song && song.id);
  const id = String(raw || '').trim();
  return /^[1-9]\d{0,18}$/.test(id) ? id : '';
}

function activate(coda) {
  let savedCookie = '';
  let accountRegion = '';
  let pendingRegion = null;

  async function storefront() {
    if (!savedCookie) return 'cn';
    if (accountRegion) return accountRegion;
    const session = savedCookie;
    if (!pendingRegion) {
      pendingRegion = verifyProfile(session).then(({ profile }) => {
        if (session === savedCookie) accountRegion = profile.storefront;
      }).catch(() => {}).finally(() => {
        if (session === savedCookie) pendingRegion = null;
      });
    }
    await pendingRegion;
    return accountRegion || 'cn';
  }

  function setSession(value) {
    if (savedCookie === value) return;
    savedCookie = value;
    accountRegion = '';
    pendingRegion = null;
  }

  let cachedDevToken = '';
  let cachedAt = 0;
  let pendingDevToken = null;

  async function getDevToken(forceRefresh) {
    const now = Date.now();
    if (!forceRefresh && cachedDevToken && now - cachedAt < 12 * 3600 * 1000) return cachedDevToken;
    if (!forceRefresh && !cachedDevToken && coda.storage) {
      try {
        const storedTok = String(coda.storage.get('amp_dev_token', '') || '');
        const storedAt = Number(coda.storage.get('amp_dev_token_at', 0) || 0);
        if (storedTok.length > 80 && now - storedAt < 12 * 3600 * 1000) {
          cachedDevToken = storedTok;
          cachedAt = storedAt;
          return storedTok;
        }
      } catch (_e) {}
    }
    if (!forceRefresh && pendingDevToken) return pendingDevToken;
    const task = (async () => {
      try {
        let scriptPath = '';
        const entryPages = ['https://music.apple.com/cn/search', 'https://music.apple.com/cn/new'];
        for (let i = 0; i < entryPages.length && !scriptPath; i++) {
          try {
            const html = await (await coda.net.fetch(entryPages[i], {
              cookies: false, headers: { 'User-Agent': UA }, timeout: 9000,
            })).text();
            const m = html.match(/assets\/index[~-][^"'\s]+\.js/);
            if (m && m[0]) scriptPath = m[0];
          } catch (_e) {}
        }
        if (!scriptPath) return '';
        const jsText = await (await coda.net.fetch('https://music.apple.com/' + scriptPath, {
          cookies: false, headers: { 'User-Agent': UA, Referer: 'https://music.apple.com/' }, timeout: 12000,
        })).text();
        const marker = 'eyJ0eXAiOiJKV1QiLCJhbGciOiJFUzI1NiIs';
        const s = jsText.indexOf(marker);
        if (s < 0) return '';
        const tail = jsText.slice(s);
        const q1 = tail.indexOf('"'), q2 = tail.indexOf("'");
        const e = q1 >= 0 && q2 >= 0 ? Math.min(q1, q2) : (q1 >= 0 ? q1 : q2);
        const tok = e > 0 ? tail.slice(0, e) : '';
        if (tok.length > 80 && tok.split('.').length === 3) {
          cachedDevToken = tok;
          cachedAt = Date.now();
          try {
            if (coda.storage) {
              coda.storage.set('amp_dev_token', tok);
              coda.storage.set('amp_dev_token_at', cachedAt);
            }
          } catch (_e) {}
          return tok;
        }
      } catch (_e) {}
      return '';
    })();
    pendingDevToken = task;
    try {
      return await task;
    } finally {
      if (pendingDevToken === task) pendingDevToken = null;
    }
  }

  async function ampRequest(method, pathAndQuery, mutToken, bodyObj, allowRetry) {
    // 统一使用 music.apple.com 公开网页身份与 media-user-token 凭据。
    const devToken = await getDevToken(false);
    if (!devToken) throw new Error('无法连接 Apple Music 官方服务');
    const headers = {
      'User-Agent': UA,
      Authorization: 'Bearer ' + devToken,
      Origin: 'https://music.apple.com',
      Referer: 'https://music.apple.com/',
    };
    if (mutToken) headers['Media-User-Token'] = mutToken;
    const opts = { method, cookies: false, headers, timeout: 10000 };
    if (bodyObj !== undefined) opts.json = bodyObj;
    const res = await coda.net.fetch('https://amp-api.music.apple.com' + pathAndQuery, opts);
    if ((res.status === 401 || res.status === 403) && allowRetry !== false) {
      cachedDevToken = '';
      cachedAt = 0;
      const fresh = await getDevToken(true);
      if (fresh) return ampRequest(method, pathAndQuery, mutToken, bodyObj, false);
    }
    if (res.status === 401 || res.status === 403) {
      throw new Error('Apple Music 会话已失效，请重新授权');
    }
    if (!res.ok) throw new Error('Apple Music 返回状态码 ' + res.status);
    if (method === 'GET') return res.json();
    if (res.status === 204) return null;
    return typeof res.json === 'function' ? res.json().catch(() => null) : null;
  }

  async function ampGet(pathAndQuery, mutToken, allowRetry) {
    return ampRequest('GET', pathAndQuery, mutToken, undefined, allowRetry);
  }

  async function verifyProfile(rawCookie) {
    const mt = extractMediaUserToken(rawCookie);
    if (!mt) throw new Error('缺少有效的 Apple Music 授权');
    const data = await ampGet('/v1/me/storefront?l=zh-Hans-CN', mt, true);
    const sf = data && Array.isArray(data.data) ? data.data[0] : null;
    if (!sf || typeof sf.id !== 'string' || !/^[a-z]{2}$/i.test(sf.id)) throw new Error('无法确认 Apple Music 账号区域，请重新授权');
    const sfId = sf.id.toUpperCase();
    const sfName = String((sf.attributes && sf.attributes.name) || 'Apple Music');
    let isVip = false;
    try {
      const account = await ampGet('/v1/me/account?meta=subscription&l=zh-Hans-CN', mt, false);
      const sub = account && account.meta && account.meta.subscription;
      if (sub && sub.active === true && sub.can_play_catalog_content !== false && sub.canPlayCatalogContent !== false) {
        isVip = true;
      }
    } catch (_e) {}
    return {
      profile: { nickname: 'Apple Music (' + sfName + ')', storefront: sfId.toLowerCase() },
      membership: { isVip, label: 'Apple Music · ' + sfId },
    };
  }

  // iTunes 公开搜索在大陆目录可能返回空列表，目录查询和播放器地区分开处理。
  function publicCountry(region) {
    return region === 'cn' ? 'HK' : region.toUpperCase();
  }

  const NATIVE_MODULE_ID = 'core';
  const B64_CHUNK_CHARS = 699048; // 4 的倍数，约 512 KiB 解码字节

  function hasMediaBlobChannel() {
    return Boolean(
      coda.media &&
      ((typeof coda.media.createAudioBlob === 'function' &&
        typeof coda.media.appendAudioChunk === 'function' &&
        typeof coda.media.finishAudioBlob === 'function') ||
        typeof coda.media.publishAudio === 'function'),
    );
  }

  function hasLocalFileMediaChannel() {
    return Boolean(coda.media && typeof coda.media.publishLocalFile === 'function');
  }

  function hasMediaChannel() {
    return hasLocalFileMediaChannel() || hasMediaBlobChannel();
  }

  async function detectNativeCoreMode() {
    if (!coda.native || !hasMediaChannel()) return '';
    if (typeof coda.native.call === 'function') {
      if (typeof coda.native.isAvailable !== 'function') return 'call';
      try {
        const ok = await Promise.resolve(coda.native.isAvailable(NATIVE_MODULE_ID));
        if (ok !== false) return 'call';
      } catch (_e) {}
    }
    if (typeof coda.native.invoke === 'function') {
      if (typeof coda.native.info !== 'function') return 'invoke';
      try {
        const info = await Promise.resolve(coda.native.info());
        if (info && typeof info === 'object') return 'invoke';
      } catch (_e) {}
    }
    return '';
  }

  function publishNativeAudio(nativeRes) {
    const mimeType = String((nativeRes && nativeRes.mimeType) || 'audio/mp4');
    const ext = String((nativeRes && nativeRes.ext) || 'm4a');
    if (nativeRes && typeof nativeRes.relativePath === 'string' && nativeRes.relativePath.trim() && hasLocalFileMediaChannel()) {
      const published = coda.media.publishLocalFile(nativeRes.relativePath.trim(), {
        mimeType,
        ttlMs: 30 * 60 * 1000,
      });
      if (published && typeof published.url === 'string' && published.url.trim()) {
        return {
          url: published.url.trim(),
          mimeType: published.mimeType || mimeType,
          expiresAt: Number(published.expiresAt) || 0,
        };
      }
    }
    const audioB64 = nativeRes && typeof nativeRes.audioBase64 === 'string' ? nativeRes.audioBase64.trim() : '';
    if (audioB64 && coda.media) {
      if (
        typeof coda.media.createAudioBlob === 'function' &&
        typeof coda.media.appendAudioChunk === 'function' &&
        typeof coda.media.finishAudioBlob === 'function'
      ) {
        const handle = coda.media.createAudioBlob({ mimeType, ext });
        try {
          for (let off = 0; off < audioB64.length; off += B64_CHUNK_CHARS) {
            coda.media.appendAudioChunk(handle, { base64: audioB64.slice(off, off + B64_CHUNK_CHARS) });
          }
          const blob = coda.media.finishAudioBlob(handle);
          if (blob && typeof blob.url === 'string' && blob.url.trim()) {
            return {
              url: blob.url.trim(),
              mimeType: blob.mimeType || mimeType,
              expiresAt: Number(blob.expiresAt) || 0,
            };
          }
        } catch (err) {
          if (typeof coda.media.discardAudioBlob === 'function') {
            try { coda.media.discardAudioBlob(handle); } catch (_e) {}
          }
          throw err;
        }
      } else if (typeof coda.media.publishAudio === 'function') {
        const blob = coda.media.publishAudio({ base64: audioB64 }, { mimeType, ext });
        if (blob && typeof blob.url === 'string' && blob.url.trim()) {
          return {
            url: blob.url.trim(),
            mimeType: blob.mimeType || mimeType,
            expiresAt: Number(blob.expiresAt) || 0,
          };
        }
      }
    }
    return null;
  }

  function mapNativeError(raw) {
    const errObj = raw && raw.error && typeof raw.error === 'object' ? raw.error : raw;
    const code = String((errObj && (errObj.reason || errObj.code)) || 'unavailable');
    const reason = code === 'decrypt_failed'
      ? 'drm_protected'
      : (['login_required', 'vip_required', 'track_unavailable', 'drm_protected', 'network_error', 'quality_unsupported'].includes(code)
        ? code
        : 'unavailable');
    return {
      unavailable: true,
      reason,
      message: (errObj && errObj.message) || 'Apple Music 会员整曲暂不可用',
    };
  }

  const source = {
    id: 'itunes',
    capabilities: {
      'recommendations@1': {
        async getRecommendations() {
          const region = await storefront();
          const mt = extractMediaUserToken(savedCookie);
          const [recentRes, recsRes, chartsRes] = await Promise.all([
            mt ? ampGet('/v1/me/recent/played/tracks?limit=16&l=zh-Hans-CN', mt).catch(() => null) : Promise.resolve(null),
            mt ? ampGet('/v1/me/recommendations?limit=8&l=zh-Hans-CN', mt).catch(() => null) : Promise.resolve(null),
            ampGet('/v1/catalog/' + region + '/charts?types=songs,playlists,albums&limit=18&l=zh-Hans-CN', mt || undefined).catch(() => null),
          ]);
          let songs = ((recentRes && recentRes.data) || []).map((item) => parseAmpSong(item, region)).filter(Boolean);
          if (songs.length === 0) {
            const chartSongs = chartsRes && chartsRes.results && chartsRes.results.songs && chartsRes.results.songs[0] && chartsRes.results.songs[0].data;
            songs = (chartSongs || []).map((item) => parseAmpSong(item, region)).filter(Boolean);
          }
          if (songs.length === 0) {
            try {
              const r = await coda.net.fetch('https://itunes.apple.com/search?term=%E5%91%A8%E6%9D%B0%E4%BC%A6+%E6%9E%97%E4%BF%8A%E6%9D%B0+%E9%82%93%E7%B4%AB%E6%A3%8B&country=' + publicCountry(region) + '&lang=zh_cn&media=music&entity=song&limit=16', { cookies: false, timeout: 9000 });
              songs = (((await r.json()).results) || []).map((item) => parseItunesItem(item, region)).filter(Boolean);
            } catch (_e) {}
          }
          const playlists = [];
          ((recsRes && recsRes.data) || []).forEach((g) => {
            const items = (g && g.relationships && g.relationships.contents && g.relationships.contents.data) || [];
            items.forEach((it) => {
              if (it.type === 'playlists') {
                const pl = parseAmpPlaylist(it, true);
                if (pl) playlists.push(pl);
              }
            });
          });
          const chartPls = chartsRes && chartsRes.results && chartsRes.results.playlists && chartsRes.results.playlists[0] && chartsRes.results.playlists[0].data;
          (chartPls || []).forEach((it) => { const pl = parseAmpPlaylist(it, false); if (pl) playlists.push(pl); });
          const chartAlbs = chartsRes && chartsRes.results && chartsRes.results.albums && chartsRes.results.albums[0] && chartsRes.results.albums[0].data;
          const albums = (chartAlbs || []).map(parseAmpAlbum).filter(Boolean);
          return { songs, playlists: playlists.slice(0, 14), albums };
        },
      },
      'explore@1': {
        async getHotKeywords() {
          try {
            const res = await coda.net.fetch('https://rss.applemarketingtools.com/api/v2/cn/music/most-played/25/songs.json', { cookies: false, headers: { 'User-Agent': UA }, timeout: 6000 });
            const arr = (((await res.json()).feed || {}).results) || [];
            const words = [];
            arr.forEach((it) => { if (it.artistName) words.push(it.artistName); if (it.name) words.push(it.name); });
            return words;
          } catch (_e) { return []; }
        },
      },
      'search@1': {
        async searchSongs(keyword, limit) {
          const region = await storefront();
          const lim = Math.min(Math.max(Number(limit) || 20, 1), 25);
          const query = encodeURIComponent(String(keyword || '').trim());
          if (accountRegion) {
            const path = '/v1/catalog/' + region + '/search?types=songs&term=' + query + '&limit=' + lim;
            const result = await ampGet(path, extractMediaUserToken(savedCookie)).catch(() => null);
            const songs = result && result.results && result.results.songs;
            if (songs && Array.isArray(songs.data)) {
              const items = songs.data.map((item) => parseAmpSong(item, region)).filter(Boolean);
              if (items.length) return { items, total: items.length, hasMore: Boolean(songs.next) };
            }
          }
          const url = 'https://itunes.apple.com/search?term=' + query + '&country=' + publicCountry(region);
          const res = await coda.net.fetch(url + '&lang=zh_cn&media=music&entity=song&limit=' + lim, {
            cookies: false, timeout: 9000,
          });
          const items = (((await res.json()).results) || []).map((item) => parseItunesItem(item, region)).filter(Boolean);
          return { items, total: items.length, hasMore: false };
        },
        async searchArtists(keyword, limit) {
          const region = await storefront();
          const lim = Math.min(Math.max(Number(limit) || 12, 1), 20);
          const q = String(keyword || '').trim();
          if (!q) return { items: [], total: 0, hasMore: false };
          try {
            const amp = await ampGet('/v1/catalog/' + region + '/search?term=' + encodeURIComponent(q) + '&types=artists&limit=' + lim + '&l=zh-Hans-CN');
            const arr = (amp && amp.results && amp.results.artists && amp.results.artists.data) || [];
            const mapped = arr.map((row) => {
              const attr = row && row.attributes;
              const name = String((attr && attr.name) || '').trim();
              if (!row || !row.id || !name) return null;
              const cover = formatAmpArtwork(attr);
              return {
                id: String(row.id), sourceId: 'itunes', sourceName: 'Apple Music',
                name, avatarUrl: cover, coverUrl: cover,
              };
            }).filter(Boolean);
            if (mapped.length > 0) {
              const withArt = mapped.filter((a) => a.avatarUrl);
              const withoutArt = mapped.filter((a) => !a.avatarUrl);
              const ordered = withArt.concat(withoutArt);
              return { items: ordered, total: ordered.length, hasMore: false };
            }
          } catch (_e) {}
          const res = await coda.net.fetch('https://itunes.apple.com/search?term=' + encodeURIComponent(q) + '&country=' + publicCountry(region) + '&lang=zh_cn&media=music&entity=musicArtist&limit=' + lim, { cookies: false, timeout: 9000 });
          const items = (((await res.json()).results) || []).map((row) => {
            if (!row.artistId || !row.artistName) return null;
            return {
              id: String(row.artistId), sourceId: 'itunes', sourceName: 'Apple Music',
              name: String(row.artistName).trim(), avatarUrl: '', coverUrl: '',
            };
          }).filter(Boolean);
          return { items, total: items.length, hasMore: false };
        },
        async searchAlbums(keyword, limit) {
          const region = await storefront();
          const lim = Math.min(Math.max(Number(limit) || 15, 1), 20);
          const res = await coda.net.fetch('https://itunes.apple.com/search?term=' + encodeURIComponent(String(keyword || '')) + '&country=' + publicCountry(region) + '&lang=zh_cn&media=music&entity=album&limit=' + lim, { cookies: false, timeout: 9000 });
          const items = (((await res.json()).results) || []).map((row) => {
            if (!row.collectionId || !row.collectionName) return null;
            const artist = String(row.artistName || 'Apple Music');
            return {
              id: String(row.collectionId), sourceId: 'itunes', sourceName: 'Apple Music',
              title: String(row.collectionName).trim(), name: String(row.collectionName).trim(),
              artistId: row.artistId ? String(row.artistId) : '', artistName: artist, artists: [artist],
              coverUrl: upgradeArtwork(row.artworkUrl100 || ''),
              publishDate: String(row.releaseDate || '').slice(0, 10),
              trackCount: Number(row.trackCount || 0) || 0,
            };
          }).filter(Boolean);
          return { items, total: items.length, hasMore: false };
        },
      },
      'catalog@1': {
        async getPlaylistDetail(entity) {
          const region = await storefront();
          const pid = (typeof entity === 'string' ? entity : String((entity && entity.id) || '')).trim();
          if (!pid) return null;
          const mt = extractMediaUserToken(savedCookie);
          const path = pid.startsWith('p.')
            ? '/v1/me/library/playlists/' + encodeURIComponent(pid) + '?include=tracks&l=zh-Hans-CN'
            : '/v1/catalog/' + region + '/playlists/' + encodeURIComponent(pid) + '?include=tracks&l=zh-Hans-CN';
          const data = await ampGet(path, mt || undefined).catch(() => null);
          const pl = data && Array.isArray(data.data) ? data.data[0] : null;
          if (!pl) return null;
          const attr = pl.attributes || {};
          const tracks = (((pl.relationships && pl.relationships.tracks && pl.relationships.tracks.data) || [])).map((item) => parseAmpSong(item, region)).filter(Boolean);
          const name = String(attr.name || 'Apple Music 歌单');
          return {
            id: pid, sourceId: 'itunes', sourceName: 'Apple Music', name, title: name,
            coverUrl: formatAmpArtwork(attr),
            description: String((attr.description && (attr.description.standard || attr.description.short)) || ''),
            trackCount: tracks.length, tracks, songs: tracks,
          };
        },
        async getArtistDetail(entity) {
          const region = await storefront();
          let artistId = String((entity && entity.id) || '').trim();
          const fallbackName = String((entity && entity.name) || '').trim();
          if (!/^\d+$/.test(artistId)) {
            const q = fallbackName || artistId;
            if (!q) return null;
            const res = await coda.net.fetch('https://itunes.apple.com/search?term=' + encodeURIComponent(q) + '&country=' + publicCountry(region) + '&lang=zh_cn&media=music&entity=musicArtist&limit=5', { cookies: false, timeout: 9000 });
            const first = (((await res.json()).results) || [])[0];
            if (!first || !first.artistId) return null;
            artistId = String(first.artistId);
          }
          const [ampAr, alRes, songRes] = await Promise.all([
            ampGet('/v1/catalog/' + region + '/artists/' + artistId + '?l=zh-Hans-CN').catch(() => null),
            coda.net.fetch('https://itunes.apple.com/lookup?id=' + artistId + '&entity=album&country=' + publicCountry(region) + '&lang=zh_cn&limit=20', { cookies: false, timeout: 9000 }).then((r) => r.json()).catch(() => null),
            coda.net.fetch('https://itunes.apple.com/lookup?id=' + artistId + '&entity=song&country=' + publicCountry(region) + '&lang=zh_cn&limit=30', { cookies: false, timeout: 9000 }).then((r) => r.json()).catch(() => null),
          ]);
          const ampAttr = ampAr && Array.isArray(ampAr.data) && ampAr.data[0] ? ampAr.data[0].attributes : null;
          const arRow = ((alRes && alRes.results) || []).find((r) => r.wrapperType === 'artist') || {};
          const name = String((ampAttr && ampAttr.name) || arRow.artistName || fallbackName || '').trim();
          if (!name) return null;
          const albums = ((alRes && alRes.results) || []).filter((r) => r.wrapperType === 'collection' && r.collectionId).map((row) => ({
            id: String(row.collectionId), sourceId: 'itunes', sourceName: 'Apple Music',
            title: String(row.collectionName || '').trim(), name: String(row.collectionName || '').trim(),
            artistId, artistName: name, artists: [name],
            coverUrl: upgradeArtwork(row.artworkUrl100 || ''),
            publishDate: String(row.releaseDate || '').slice(0, 10),
            trackCount: Number(row.trackCount || 0) || 0,
          }));
          const hotSongs = ((songRes && songRes.results) || []).filter((r) => r.wrapperType === 'track').map((item) => parseItunesItem(item, region)).filter(Boolean);
          const portrait = formatAmpArtwork(ampAttr);
          const cover = portrait || (albums[0] && albums[0].coverUrl) || (hotSongs[0] && hotSongs[0].coverUrl) || '';
          return {
            id: artistId, sourceId: 'itunes', sourceName: 'Apple Music', name, aliases: [],
            avatarUrl: cover, coverUrl: cover, musicSize: hotSongs.length, albumSize: albums.length,
            briefDesc: String(arRow.primaryGenreName || ''),
            artist: { id: artistId, name, coverUrl: cover, description: String(arRow.primaryGenreName || '') },
            hotSongs, songs: hotSongs, albums,
          };
        },
        async getAlbumDetail(entity) {
          const region = await storefront();
          const id = (typeof entity === 'string' ? entity : String((entity && entity.id) || '')).trim();
          if (!id || !/^\d+$/.test(id)) return null;
          function buildItunesAlbum(results) {
            const col = Array.isArray(results) ? results[0] : null;
            if (!col || !col.collectionName) return null;
            const title = String(col.collectionName).trim();
            const artist = String(col.artistName || 'Apple Music');
            const cover = upgradeArtwork(col.artworkUrl100 || '');
            const songs = results.slice(1).filter((r) => r.wrapperType === 'track').map((item) => parseItunesItem(item, region)).filter(Boolean);
            return {
              id, sourceId: 'itunes', sourceName: 'Apple Music', title, name: title, coverUrl: cover,
              artistId: col.artistId ? String(col.artistId) : '', artistName: artist, artists: [artist],
              publishDate: String(col.releaseDate || '').slice(0, 10), company: String(col.copyright || ''),
              description: '', trackCount: songs.length || Number(col.trackCount || 0) || 0,
              album: { id, title, coverUrl: cover, description: '' }, songs, tracks: songs,
            };
          }
          function buildAmpAlbum(data) {
            const alb = data && Array.isArray(data.data) ? data.data[0] : null;
            if (!alb || !alb.attributes || !alb.attributes.name) return null;
            const attr = alb.attributes;
            const title = String(attr.name || '').trim();
            const artist = String(attr.artistName || 'Apple Music');
            const cover = formatAmpArtwork(attr);
            const artistId = String((alb.relationships && alb.relationships.artists && Array.isArray(alb.relationships.artists.data) && alb.relationships.artists.data[0] && alb.relationships.artists.data[0].id) || '');
            const description = String((attr.editorialNotes && (attr.editorialNotes.standard || attr.editorialNotes.short)) || '').trim();
            const rawTracks = (alb.relationships && alb.relationships.tracks && Array.isArray(alb.relationships.tracks.data)) ? alb.relationships.tracks.data : [];
            const songs = rawTracks.map((row) => {
              const s = parseAmpSong(row, region, id);
              if (!s) return null;
              if (!s.coverUrl && cover) s.coverUrl = cover;
              if (!s.albumId) { s.albumId = id; s.album = { id, name: s.albumName || title }; }
              if (!s.artistId && artistId) s.artistId = artistId;
              return s;
            }).filter(Boolean);
            return {
              id, sourceId: 'itunes', sourceName: 'Apple Music', title, name: title, coverUrl: cover,
              artistId, artistName: artist, artists: [artist],
              publishDate: String(attr.releaseDate || '').slice(0, 10),
              company: String(attr.copyright || attr.recordLabel || ''),
              description, trackCount: songs.length || Number(attr.trackCount || 0) || 0,
              album: { id, title, coverUrl: cover, description }, songs, tracks: songs,
            };
          }
          const mt = extractMediaUserToken(savedCookie);
          async function lookup(country) {
            const url = 'https://itunes.apple.com/lookup?id=' + id + '&entity=song&country=' + country.toUpperCase();
            const res = await coda.net.fetch(url + '&lang=zh_cn', { cookies: false, timeout: 9000 });
            return buildItunesAlbum(((await res.json()).results) || []);
          }
          let fallback = await lookup(publicCountry(region)).catch(() => null);
          if (fallback && fallback.songs.length) return fallback;
          // 登录用户优先匹配账号所在区，游客保留原有的港区与中国大陆目录回退。
          for (const country of accountRegion ? [region] : ['cn', 'hk']) {
            const path = '/v1/catalog/' + country + '/albums/' + id + '?l=zh-Hans-CN';
            const album = buildAmpAlbum(await ampGet(path, mt || undefined).catch(() => null));
            if (album && album.songs.length) return album;
            if (!fallback) fallback = album;
          }
          if (accountRegion && region !== 'cn') return fallback;
          const cn = await lookup('cn').catch(() => null);
          return cn && (cn.songs.length || !fallback) ? cn : fallback;
        },
      },
      'playback.audio@1': {
        async getTrackQualities(song) {
          const trackId = catalogTrackId(song);
          const nativeMode = await detectNativeCoreMode();
          const hasNativeCore = Boolean(nativeMode);
          const qualities = [];
          let vipReady = false;
          if ((hasNativeCore || DRM_SERVICE_ORIGIN) && trackId) {
            // ALAC 无损因 Apple 端阻断新设备 Store 注册暂不可用，默认不展示；
            // 未提供宿主通用原生加载器时，先确认显式配置的外部 Hub 可达再暴露会员档，避免无 Node.js 环境误报可用。
            let alacVerified = false;
            if (hasNativeCore) {
              vipReady = true;
            } else if (DRM_SERVICE_ORIGIN) {
              let nativeAccount = null;
              let hubOk = false;
              try {
                const statusRes = await coda.net.fetch(DRM_SERVICE_ORIGIN + '/api/itunes/drm/status', {
                  method: 'GET', cookies: false, timeout: 2000,
                });
                if (statusRes && statusRes.ok) {
                  hubOk = true;
                  nativeAccount = await statusRes.json().catch(() => null);
                }
              } catch (_e) {}
              vipReady = Boolean(hubOk && (!nativeAccount || nativeAccount.enabled !== false));
              const notPaused = Boolean(nativeAccount && nativeAccount.alacPaused === false);
              const nativeReady = Boolean(nativeAccount && nativeAccount.native && nativeAccount.native.available);
              const loggedIn = Boolean(nativeAccount && nativeAccount.account && nativeAccount.account.loggedIn);
              alacVerified = Boolean(vipReady && notPaused && nativeReady && loggedIn && nativeAccount.native.liveVerified);
            }
            if (alacVerified) {
              qualities.push({
                id: 'alac',
                label: '无损 ALAC 整曲',
                detail: '本机已验证原生 Store 许可与 ALAC 解密：由 Rust FairPlay 核心获取许可并解密 ALAC M4A',
                badge: 'VIP',
                requiresVip: true,
                available: true,
                selectable: true,
              });
            }
            if (vipReady) {
              qualities.push({
                id: 'aac-256',
                label: '会员整曲 AAC 256K',
                detail: hasNativeCore
                  ? '使用当前 Apple Music 订阅账号，通过插件内置纯 Rust FairPlay 核心（coda.native + coda.media）解码为完整 AAC 256K M4A（ALAC 暂不可用）'
                  : '使用当前 Apple Music 订阅账号，通过本地纯本地 FairPlay 核心解码为完整 AAC 256K M4A（ALAC 暂不可用）',
                badge: 'VIP',
                requiresVip: true,
                available: true,
                selectable: true,
              });
            }
          }
          qualities.push({ id: 'higher', label: '官方试听预览', detail: 'AAC 试听 · 会员整曲请选择会员整曲或使用官方播放器', badge: '预览', requiresVip: false, available: true, selectable: true });
          return {
            qualities,
            defaultQuality: vipReady ? 'aac-256' : 'higher',
            supportsQualitySwitch: qualities.length > 1,
          };
        },
        async getAudioSource(song, quality) {
          const id = catalogTrackId(song);
          const nativeMode = await detectNativeCoreMode();
          const hasNativeCore = Boolean(nativeMode);
          const defaultQuality = (hasNativeCore || DRM_SERVICE_ORIGIN) && id ? 'aac-256' : 'higher';
          const requested = String(quality || defaultQuality).trim().toLowerCase();
          const isAlac = requested === 'alac';
          const isAacVip = requested === 'aac-256' || requested === 'vip';
          if (['aac-he', 'atmos'].includes(requested)) {
            return {
              unavailable: true,
              reason: 'quality_unsupported',
              message: '当前纯本地整曲解码支持会员 AAC 256K；该扩展音质暂不可用',
            };
          }
          if (isAlac) {
            if (hasNativeCore || !DRM_SERVICE_ORIGIN || !id) {
              return { unavailable: true, reason: 'quality_unsupported', message: 'ALAC 无损暂不可用（Apple 端当前阻断全新本地设备 Store 注册），请改用会员整曲 AAC 256K' };
            }
            try {
              let hubStatus = null;
              try {
                const statusRes = await coda.net.fetch(DRM_SERVICE_ORIGIN + '/api/itunes/drm/status', {
                  method: 'GET', cookies: false, timeout: 5000,
                });
                if (statusRes && statusRes.ok) hubStatus = await statusRes.json();
              } catch (_e) {}
              if (!hubStatus || hubStatus.alacPaused !== false) {
                return {
                  unavailable: true,
                  reason: 'quality_unsupported',
                  message: (hubStatus && hubStatus.alacPausedReason) || 'ALAC 无损暂不可用（Apple 端当前阻断全新本地设备 Store 注册），请改用会员整曲 AAC 256K',
                };
              }
              if (!hubStatus.native || !hubStatus.native.available) {
                return { unavailable: true, reason: 'quality_unsupported', message: '本机 Hub 未启用原生 Apple Music 核心，ALAC 暂不可用' };
              }
              if (!hubStatus.account || !hubStatus.account.loggedIn) {
                return { unavailable: true, reason: 'login_required', message: '请先在本机 Hub 登录 Apple Account/Apple Music 订阅账号后再播放 ALAC 整曲' };
              }
              const res = await coda.net.fetch(DRM_SERVICE_ORIGIN + '/api/itunes/drm/resolve', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                json: { trackId: id, language: 'zh-Hans-CN', quality: 'alac' },
                cookies: false,
                timeout: 20000,
              });
              let data = null;
              try { data = await res.json(); } catch (_e) {}
              if (!res.ok) {
                const code = String((data && (data.code || data.error)) || 'network_error');
                const reason = ['login_required', 'vip_required', 'track_unavailable', 'drm_protected', 'network_error', 'quality_unsupported'].includes(code) ? code : 'unavailable';
                return { unavailable: true, reason, message: (data && data.message) || 'Apple Music 无损整曲暂不可用' };
              }
              if (!data || typeof data.url !== 'string' || !/^https?:\/\//i.test(data.url)) {
                return { unavailable: true, reason: 'network_error', message: 'Apple Music 解码服务没有返回可播放的整曲地址' };
              }
              return {
                url: data.url,
                quality: 'alac',
                isTrial: false,
                resolvedBy: 'Apple Music · 本地 Rust FairPlay 核心',
                expiresAt: Number(data.expiresAt) || 0,
              };
            } catch (_e) {
              return { unavailable: true, reason: 'network_error', message: '连接 Apple Music 整曲解码服务失败，请检查网络或 Hub 配置' };
            }
          }
          const requestedVipQuality = 'aac-256';
          if (isAacVip) {
            if ((!hasNativeCore && !DRM_SERVICE_ORIGIN) || !id) {
              return {
                unavailable: true,
                reason: 'quality_unsupported',
                message: !id
                  ? 'Apple Music 缺少公开曲目 ID，无法解码会员整曲'
                  : '当前客户端尚未启用插件原生模块加载（coda.native）或未安装当前平台原生插件包，请改用官方试听预览',
              };
            }
            const mt = extractMediaUserToken(savedCookie);
            if (!mt) {
              return {
                unavailable: true,
                reason: 'login_required',
                message: '请先登录有有效订阅的 Apple Music 账号，再播放会员整曲',
              };
            }
            // 优先通过宿主通用原语（coda.native + coda.media）调用插件包自带的纯 Rust 动态库，
            // 完全零 Node.js、零宿主平台专有内置代码。
            if (hasNativeCore) {
              try {
                const payload = {
                  trackId: id,
                  mediaUserToken: mt,
                  language: 'zh-Hans-CN',
                  maxBytes: 80 * 1024 * 1024,
                  returnBase64: !hasLocalFileMediaChannel(),
                };
                const rawReply = nativeMode === 'call'
                  ? await coda.native.call(NATIVE_MODULE_ID, 'resolve_web_aac', payload, { timeoutMs: 45000 })
                  : await coda.native.invoke('resolve_web_aac', payload);
                if (rawReply && rawReply.error) {
                  return mapNativeError(rawReply);
                }
                const nativeRes = rawReply && rawReply.ok && typeof rawReply.ok === 'object' ? rawReply.ok : rawReply;
                if (nativeRes && (nativeRes.unavailable || nativeRes.ok === false)) {
                  return mapNativeError(nativeRes);
                }
                const published = publishNativeAudio(nativeRes);
                if (published && published.url) {
                  return {
                    url: published.url,
                    mimeType: published.mimeType,
                    quality: (nativeRes && nativeRes.quality) || requestedVipQuality,
                    isTrial: false,
                    resolvedBy: 'Apple Music · 插件内置原生核心',
                    expiresAt: published.expiresAt || Number(nativeRes && nativeRes.expiresAt) || 0,
                  };
                }
                return { unavailable: true, reason: 'drm_protected', message: '插件内置原生核心未返回可发布的音频数据' };
              } catch (_e) {
                return { unavailable: true, reason: 'drm_protected', message: '插件内置原生核心解码失败' };
              }
            }
            if (!DRM_SERVICE_ORIGIN) {
              return { unavailable: true, reason: 'quality_unsupported', message: '当前宿主未启用本地 Apple Music 整曲核心' };
            }
            try {
              const res = await coda.net.fetch(DRM_SERVICE_ORIGIN + '/api/itunes/drm/resolve', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                json: { trackId: id, mediaUserToken: mt, language: 'zh-Hans-CN', quality: requestedVipQuality },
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
                  message: (data && data.message) || 'Apple Music 会员整曲暂不可用',
                };
              }
              if (!data || typeof data.url !== 'string' || !/^https?:\/\//i.test(data.url)) {
                return {
                  unavailable: true,
                  reason: 'network_error',
                  message: 'Apple Music 解码服务没有返回可播放的整曲地址',
                };
              }
              return {
                url: data.url,
                quality: data.quality || requestedVipQuality,
                isTrial: false,
                resolvedBy: data.decodedBy || 'Apple Music · 本地 FairPlay 解码',
                expiresAt: Number(data.expiresAt) || 0,
              };
            } catch (_e) {
              return {
                unavailable: true,
                reason: 'network_error',
                message: '连接 Apple Music 整曲解码服务失败，请检查网络或 Hub 配置',
              };
            }
          }
          const direct = song && song.data && song.data.previewUrl;
          if (direct && String(direct).startsWith('http')) {
            return { url: direct, quality: 'higher', isTrial: true, resolvedBy: 'Apple Music' };
          }
          if (!/^[1-9]\d{0,18}$/.test(id)) {
            return { unavailable: true, reason: 'unavailable', message: 'Apple Music 缺少公开曲目 ID' };
          }
          const region = await storefront();
          for (const country of region === 'cn' ? ['HK', 'CN'] : [region.toUpperCase()]) {
            try {
              const res = await coda.net.fetch('https://itunes.apple.com/lookup?id=' + encodeURIComponent(id) + '&country=' + country, { cookies: false, timeout: 8000 });
              const first = (((await res.json()).results) || [])[0];
              if (first && first.previewUrl) {
                return { url: first.previewUrl, quality: 'higher', isTrial: true, resolvedBy: 'Apple Music' };
              }
            } catch (_e) {}
          }
          return { unavailable: true, reason: 'copyright_restricted', message: 'Apple Music 当前区域未提供该曲目的试听预览流' };
        },
      },
      'lyrics@1': {
        async getLyrics(song) {
          const id = song && song.id ? String(song.id).trim() : '';
          if (!id) return null;
          try {
            if (/^[a-zA-Z0-9_-]+$/.test(id)) {
              const amll = await coda.net.fetch('https://cdn.jsdelivr.net/gh/amll-dev/amll-ttml-db@main/am-lyrics/' + id + '.ttml', { cookies: false, timeout: 2600 });
              if (amll.ok) {
                const txt = await amll.text();
                if (txt.indexOf('<tt') >= 0 && txt.indexOf('<p') >= 0) {
                  return { main: { format: 'ttml', text: txt }, lrc: txt, provider: 'AMLL TTML DB' };
                }
              }
            }
          } catch (_e) {}
          const mt = extractMediaUserToken(savedCookie);
          if (!mt) return null;
          try {
            const region = await storefront();
            const data = await ampGet('/v1/catalog/' + region + '/songs/' + encodeURIComponent(id) + '/lyrics?l=zh-Hans-CN', mt);
            const ttml = data && data.data && data.data[0] && data.data[0].attributes && data.data[0].attributes.ttml;
            if (ttml && String(ttml).trim()) return { main: { format: 'ttml', text: ttml }, ttml, lrc: ttml, provider: 'Apple Music' };
          } catch (_e) {}
          return null;
        },
      },
      'auth@1': {
        webLoginUrl: APPLE_OFFICIAL_LOGIN_URL,
        webLoginAuthorizeUrl: null,
        webLoginCookie: {
          loginUrl: APPLE_OFFICIAL_LOGIN_URL,
          cookieUrl: 'https://music.apple.com/',
          cookieNames: ['media-user-token'],
          allowedOrigins: [
            'https://music.apple.com',
            'https://beta.music.apple.com',
            'https://itunes.apple.com',
            'https://idmsa.apple.com',
            'https://authorize.music.apple.com',
            'https://appleid.apple.com',
          ],
        },
        loginButtonLabel: '登录 Apple Music',
        webLoginTitle: 'Apple Music',
        webLoginHint: '在隔离窗口中登录 Apple Music 官方账号，登录成功后自动读取 media-user-token 并绑定。会员整曲需要有效订阅。',
        webLoginTokenLabel: 'Apple Music 网页凭据（media-user-token）',
        async validate(creds) {
          await verifyProfile((creds && creds.cookie) || savedCookie);
          return true;
        },
        restoreSession(creds) {
          const mt = extractMediaUserToken((creds && creds.cookie) || '');
          if (!mt) throw new Error('缺少有效授权');
          setSession('media-user-token=' + mt);
        },
        async getProfile(creds) {
          try { return (await verifyProfile((creds && creds.cookie) || savedCookie)).profile; } catch (_e) { return null; }
        },
        async getMembership(creds) {
          try { return (await verifyProfile((creds && creds.cookie) || savedCookie)).membership; } catch (_e) { return null; }
        },
        logout() { setSession(''); },
      },
      'library@1': {
        async getUserPlaylists() {
          const mt = extractMediaUserToken(savedCookie);
          if (!mt) return [];
          const page = await ampGet('/v1/me/library/playlists?limit=50&l=zh-Hans-CN', mt);
          if (!page || !Array.isArray(page.data)) throw new Error('歌单列表加载失败');
          return page.data.map((it) => parseAmpPlaylist(it, true)).filter(Boolean);
        },
        async getLikedSongs() {
          const region = await storefront();
          const mt = extractMediaUserToken(savedCookie);
          if (!mt) return [];
          const page = await ampGet('/v1/me/library/songs?limit=50&l=zh-Hans-CN', mt);
          return ((page && page.data) || []).map((item) => parseAmpSong(item, region)).filter(Boolean);
        },
        async getUserLibrary() {
          const [playlists, likedSongs] = await Promise.all([
            library.getUserPlaylists().catch(() => []),
            library.getLikedSongs().catch(() => []),
          ]);
          return { sourceId: 'itunes', playlists, playlistGroups: summarizeGroups(playlists), likedSongs, albums: [], artists: [], recentSongs: [] };
        },
        async setLiked(song, liked) {
          const mt = extractMediaUserToken(savedCookie);
          if (!mt) throw new Error('请先授权 Apple Music 账号后再同步喜欢状态');
          const rawId = typeof song === 'string'
            ? song.trim()
            : String((song && ((song.data && song.data.appleCatalogId) || song.id)) || '').trim();
          if (!/^(\d+|i\.[A-Za-z0-9_-]+)$/.test(rawId)) {
            throw new Error('缺少有效的 Apple Music 曲目 ID');
          }
          const endpoint = (rawId.startsWith('i.') ? '/v1/me/ratings/library-songs/' : '/v1/me/ratings/songs/')
            + encodeURIComponent(rawId);
          const wantLiked = Boolean(liked);
          if (wantLiked) {
            await ampRequest('PUT', endpoint, mt, { type: 'ratings', attributes: { value: 1 } });
          } else {
            await ampRequest('DELETE', endpoint, mt);
          }
          return { ok: true, liked: wantLiked };
        },
      },
    },
  };
  // 一些宿主会脱离原对象调用能力方法，使用闭包保留资料库引用。
  const library = source.capabilities['library@1'];
  coda.sources.register(source);
}

module.exports = { activate };
