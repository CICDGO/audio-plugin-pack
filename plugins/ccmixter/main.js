// ccMixter 开放音乐社区 .codaplugin 扩展：XSPF 搜索、推荐与官方 CC 音频流。

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';
const API = 'https://ccmixter.org/api/query';

function decodeXml(text) {
  return String(text || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#39;/g, "'").trim();
}

function tagText(block, tag) {
  const match = new RegExp('<' + tag + '(?:\\s[^>]*)?>([\\s\\S]*?)</' + tag + '>', 'i').exec(block);
  return match ? decodeXml(match[1]) : '';
}

function parseXspfTracks(xml) {
  const out = [];
  const blocks = String(xml || '').match(/<track\b[\s\S]*?<\/track>/gi) || [];
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    const url = /<location>\s*(https?:\/\/[^<]+?)\s*<\/location>/i.exec(block);
    const title = tagText(block, 'title');
    const id = tagText(block, 'identifier') || (url && url[1]) || '';
    if (!url || !title || !id) continue;
    const creator = tagText(block, 'creator') || 'ccMixter';
    const duration = Number(tagText(block, 'duration') || 0) || 0;
    const cover = tagText(block, 'image');
    const license = /<meta\s+rel="([^"]+)"[^>]*>([^<]*)<\/meta>/i.exec(block);
    out.push({
      id: String(id),
      sourceId: 'ccmixter',
      sourceName: 'ccMixter',
      title,
      artists: [creator],
      album: { name: 'ccMixter' },
      albumName: 'ccMixter',
      durationMs: duration > 0 && duration < 3600000 ? duration : 0,
      coverUrl: cover,
      data: {
        url: url[1],
        license: license ? decodeXml(license[1]) : '',
        licenseUrl: license ? decodeXml(license[2]) : '',
      },
    });
  }
  return out;
}

function activate(coda) {
  async function query(params, timeout) {
    const qs = new URLSearchParams(Object.assign({ f: 'xspf' }, params || {}));
    const res = await coda.net.fetch(API + '?' + qs.toString(), {
      cookies: false,
      headers: { 'User-Agent': UA, Accept: 'application/xml,text/xml,*/*' },
      timeout: timeout || 10000,
    });
    if (res.ok === false) throw new Error('ccMixter HTTP ' + res.status);
    return await res.text();
  }

  async function searchSongs(keyword, limit, offset) {
    const lim = Math.min(Math.max(Number(limit) || 20, 1), 25);
    const off = Math.max(Number(offset) || 0, 0);
    const xml = await query({
      t: 'search_uploads', search_type: 'any', search: String(keyword || ''),
      limit: lim, offset: off,
    });
    const items = parseXspfTracks(xml);
    return { items, total: items.length, hasMore: items.length >= lim };
  }

  async function recentTracks(limit) {
    const xml = await query({ t: 'search_uploads', search_type: 'any', search: 'instrumental', limit: limit, offset: 0, sort: 'rank' });
    return parseXspfTracks(xml);
  }

  coda.sources.register({
    id: 'ccmixter',
    capabilities: {
      'recommendations@1': {
        async getRecommendations() {
          const songs = await recentTracks(20).catch(() => []);
          return { songs, playlists: [], albums: [] };
        },
      },
      'explore@1': {
        async getHotKeywords() {
          const songs = await recentTracks(12).catch(() => []);
          return songs.flatMap((song) => [song.artists[0], song.title]).filter(Boolean).slice(0, 20);
        },
      },
      'search@1': { searchSongs },
      'playback.audio@1': {
        async getTrackQualities() {
          return [{ id: 'standard', label: 'CC 原始音频', detail: 'ccMixter 原始 MP3/OGG 流', badge: 'MP3', requiresVip: false, available: true, selectable: true }];
        },
        async getAudioSource(song) {
          let url = String((song && song.data && song.data.url) || '').trim();
          if (!/^https:\/\/ccmixter\.org\//i.test(url)) {
            const id = String((song && song.id) || '').trim();
            if (/^\d+$/.test(id)) {
              try {
                const xml = await query({ ids: id }, 8000);
                const tracks = parseXspfTracks(xml);
                const matched = tracks.find((t) => String(t.id).trim() === id)
                  || (tracks.length === 1 && !/^\d+$/.test(String(tracks[0].id || '').trim()) ? tracks[0] : null);
                url = String((matched && matched.data && matched.data.url) || '').trim();
              } catch (_e) {
                return { unavailable: true, reason: 'network_error', message: 'ccMixter 播放服务暂时无法连接，请稍后重试' };
              }
            }
          }
          if (!/^https:\/\/ccmixter\.org\//i.test(url)) {
            return { unavailable: true, reason: 'unavailable', message: 'ccMixter 缺少可用的官方音频地址' };
          }
          return { url, quality: 'standard', isTrial: false, resolvedBy: 'ccMixter' };
        },
      },
    },
  });
}

module.exports = { activate, _parseXspfTracks: parseXspfTracks };
