// 将目录、资料库和搜索结果转换为宿主曲目与官方播放器路径。

function upgradeArtwork(raw) {
  return String(raw || '').replace('100x100bb', '600x600bb').replace('100x100-', '600x600-');
}

function formatAmpArtwork(attr) {
  const raw = String((attr && attr.artwork && attr.artwork.url) || '');
  return raw ? raw.replace('{w}', '600').replace('{h}', '600').replace('{f}', 'jpg').replace('{c}', 'bb') : '';
}

function parseDateMs(raw) {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return undefined;
    return raw > 1e12 ? Math.trunc(raw) : Math.trunc(raw * 1000);
  }
  const parsed = Date.parse(String(raw));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function playbackData(id, previewUrl, region, albumId, link) {
  const data = { previewUrl, appleCatalogId: id };
  if (!/^[1-9]\d{0,18}$/.test(id)) return data;
  // 不转发原始分享链接、跟踪参数或资料库私有标识，只从匹配的官方目录链接提取地区和专辑编号。
  const match = /^https:\/\/music\.apple\.com\/([a-z]{2})\/album\/(?:[^/?#]+\/)?(\d+)\?i=(\d+)(?:&|$)/i.exec(link || '');
  const album = match && match[3] === id ? match[2] : albumId;
  const country = region || 'cn';
  data.webPlayerPath = '/' + country + (/^[1-9]\d{0,18}$/.test(album)
    ? '/album/' + album + '?i=' + id : '/song/' + id);
  return data;
}

function parseAmpSong(item, region, albumId) {
  if (!item || !item.id || !item.attributes) return null;
  const attr = item.attributes;
  const title = String(attr.name || '').trim();
  if (!title) return null;
  const params = attr.playParams || {};
  const catalogId = String(params.catalogId || params.id || item.id);
  const preview = Array.isArray(attr.previews) && attr.previews[0] ? String(attr.previews[0].url || '') : '';
  const likedAt = parseDateMs(attr.dateAdded);
  const track = {
    id: catalogId,
    sourceId: 'itunes',
    sourceName: 'Apple Music',
    title,
    artists: [String(attr.artistName || 'Apple Music')],
    album: { name: String(attr.albumName || '') },
    albumName: String(attr.albumName || ''),
    durationMs: Number(attr.durationInMillis || 0) || 0,
    coverUrl: formatAmpArtwork(attr),
    data: playbackData(catalogId, preview, region, albumId, attr.url),
  };
  if (item.type && !['songs', 'library-songs'].includes(item.type)) delete track.data.webPlayerPath;
  const composer = String(attr.composerName || '').trim();
  if (composer) track.data.composerName = composer;
  if (likedAt !== undefined) track.likedAt = likedAt;
  return track;
}

function parseAmpPlaylist(item, isLibrary) {
  if (!item || !item.id || !item.attributes) return null;
  const attr = item.attributes;
  const name = String(attr.name || '').trim();
  if (!name) return null;
  const canEdit = attr.canEdit !== false;
  const isSubscribed = Boolean(isLibrary) && !canEdit;
  return {
    id: String(item.id),
    sourceId: 'itunes',
    sourceName: 'Apple Music',
    name,
    title: name,
    coverUrl: formatAmpArtwork(attr),
    creator: String(attr.curatorName || (isLibrary ? '我的资料库' : 'Apple Music')),
    description: String((attr.description && (attr.description.standard || attr.description.short)) || ''),
    isPersonalized: Boolean(isLibrary),
    groupId: isSubscribed ? 'itunes:subscribed' : 'itunes:created',
    groupName: isSubscribed ? '收藏的歌单' : '创建的歌单',
    groupOrder: isSubscribed ? 20 : 10,
    isSubscribed,
  };
}

function parseAmpAlbum(item) {
  if (!item || !item.id || !item.attributes) return null;
  const attr = item.attributes;
  const name = String(attr.name || '').trim();
  if (!name) return null;
  const artist = String(attr.artistName || 'Apple Music');
  return {
    id: String(item.id),
    sourceId: 'itunes',
    sourceName: 'Apple Music',
    title: name,
    name,
    artistName: artist,
    artists: [artist],
    coverUrl: formatAmpArtwork(attr),
    publishDate: String(attr.releaseDate || ''),
    trackCount: Number(attr.trackCount || 0) || 0,
  };
}

function parseItunesItem(item, region) {
  if (!item || !item.trackId || !item.trackName) return null;
  return {
    id: String(item.trackId),
    sourceId: 'itunes',
    sourceName: 'Apple Music',
    title: String(item.trackName).trim(),
    artistId: item.artistId ? String(item.artistId) : '',
    artists: [String(item.artistName || 'Apple Music')],
    album: { id: item.collectionId ? String(item.collectionId) : '', name: String(item.collectionName || '') },
    albumId: item.collectionId ? String(item.collectionId) : '',
    albumName: String(item.collectionName || ''),
    durationMs: Number(item.trackTimeMillis || 0) || 0,
    coverUrl: upgradeArtwork(item.artworkUrl100 || ''),
    data: playbackData(String(item.trackId), String(item.previewUrl || ''), region, item.collectionId, item.trackViewUrl),
  };
}

function summarizeGroups(playlists) {
  const map = {};
  for (let i = 0; i < playlists.length; i++) {
    const pl = playlists[i];
    const gid = pl.groupId || 'itunes:created';
    if (!map[gid]) {
      map[gid] = { id: gid, name: pl.groupName || '个人歌单', sourceId: 'itunes', sourceName: 'Apple Music', order: Number(pl.groupOrder || 10), count: 0 };
    }
    map[gid].count += 1;
  }
  return Object.values(map).sort((a, b) => a.order - b.order);
}
