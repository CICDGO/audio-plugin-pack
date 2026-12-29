// 哔哩哔哩音乐区全能力 .codaplugin 扩展：支持音乐区排行、视频与 UP 主搜索、DASH 高清音频流、视频热评、官方扫码登录与自建/订阅收藏夹分组。

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';
const BILI_REFERER = 'https://www.bilibili.com/';

function normalizeUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s.startsWith('//')) return 'https:' + s;
  if (s.startsWith('http://')) return 'https://' + s.slice(7);
  return s;
}

function stripTags(raw) {
  return String(raw || '')
    .replace(/<[^>]*>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .trim();
}

function parseDurText(text) {
  const parts = String(text || '').split(':').map((p) => Number(p.trim())).filter((n) => Number.isFinite(n));
  if (parts.length === 2) return (parts[0] * 60 + parts[1]) * 1000;
  if (parts.length === 3) return (parts[0] * 3600 + parts[1] * 60 + parts[2]) * 1000;
  if (parts.length === 1) return parts[0] * 1000;
  return 0;
}

function formatCnDate(sec) {
  const n = Number(sec || 0) || 0;
  if (n <= 0) return '';
  const d = new Date(n * 1000 + 8 * 3600 * 1000);
  return d.getUTCFullYear() + '年' + (d.getUTCMonth() + 1) + '月' + d.getUTCDate() + '日';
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

function isHttpOk(res) {
  if (!res || typeof res !== 'object') return false;
  if (res.ok === false) return false;
  if (typeof res.status === 'number' && (res.status < 200 || res.status >= 300)) return false;
  return true;
}

async function parseJsonObject(res) {
  if (!res || typeof res !== 'object') return null;
  if (typeof res.text === 'function') {
    const raw = String((await res.text()) || '').trim();
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch (_e) {
      return null;
    }
  }
  if (typeof res.json === 'function') {
    try {
      const parsed = await res.json();
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch (_e) {
      return null;
    }
  }
  return null;
}

function normalizeTimestampMs(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return n > 1e12 ? Math.trunc(n) : Math.trunc(n * 1000);
}

function collectSetCookies(res) {
  const arr = Array.isArray(res && res.setCookies) ? res.setCookies : [];
  const rawHdr = res && res.headers && typeof res.headers.get === 'function' ? res.headers.get('set-cookie') : '';
  const all = arr.length > 0 ? arr : (rawHdr ? [rawHdr] : []);
  return all.map((x) => String(x || '').split(';')[0].trim()).filter((x) => x.indexOf('=') > 0).join('; ');
}

function summarizeGroups(playlists) {
  const map = {};
  for (let i = 0; i < playlists.length; i++) {
    const pl = playlists[i];
    const gid = pl.groupId || 'bilibili:created';
    if (!map[gid]) {
      map[gid] = { id: gid, name: pl.groupName || '个人收藏夹', sourceId: 'bilibili', sourceName: '哔哩哔哩音乐', order: Number(pl.groupOrder || 10), count: 0 };
    }
    map[gid].count += 1;
  }
  return Object.values(map).sort((a, b) => a.order - b.order);
}

function activate(coda) {
  let savedCookie = '';
  let sessionVersion = 0;

  async function ensureGuestCookie() {
    if (savedCookie) return savedCookie;
    try {
      const res = await coda.net.fetch('https://api.bilibili.com/x/frontend/finger/spi', {
        cookies: false, headers: { 'User-Agent': UA, Referer: BILI_REFERER }, timeout: 6000,
      });
      const data = await res.json();
      if (data && data.data && data.data.b_3) return 'buvid3=' + data.data.b_3;
    } catch (_e) {}
    return '';
  }

  async function apiGet(url, cookieOverride, timeout) {
    const headers = { 'User-Agent': UA, Referer: BILI_REFERER };
    const ck = cookieOverride !== undefined ? cookieOverride : savedCookie;
    if (ck) headers.Cookie = ck;
    const res = await coda.net.fetch(url, { cookies: false, headers, timeout: timeout || 9000 });
    if (res.ok === false) throw new Error('哔哩哔哩请求失败');
    return { data: await res.json(), setCookies: collectSetCookies(res) };
  }

  async function fetchProfileAndMembership(creds, strict = false) {
    const ck = String(creds?.cookie ?? savedCookie).trim();
    if (!getCookieVal(ck, 'SESSDATA')) return { profile: null, membership: null };
    try {
      const { data } = await apiGet('https://api.bilibili.com/x/web-interface/nav', ck, 8000);
      const nav = data && data.data;
      if (!nav || Number(data.code || 0) !== 0) throw new Error('账号资料不可用');
      if (nav.isLogin !== true) return { profile: null, membership: null };
      // 已过期账号可能仍有标签，会员有效性只看官方状态字段。
      const status = nav.vip?.status ?? nav.vipStatus ?? nav.vip_status ?? nav.vip?.isVip;
      const isVip = status == null ? undefined : Number(status) === 1;
      if (strict && isVip == null) throw new Error('缺少会员状态');
      const vipLabel = nav.vip && nav.vip.label && nav.vip.label.text ? String(nav.vip.label.text).trim() : '';
      return {
        profile: { id: String(nav.mid || 0), isVip, nickname: String(nav.uname || 'B站听友'), avatarUrl: normalizeUrl(nav.face || '') },
        membership: isVip ? { isVip: true, label: vipLabel || '大会员' } : null,
      };
    } catch (_e) {
      if (strict) throw new Error('哔哩哔哩会员状态暂时无法确认');
      return { profile: null, membership: null };
    }
  }

  async function searchSongs(keyword, limit) {
    const ck = await ensureGuestCookie();
    const lim = Math.min(Math.max(Number(limit) || 20, 1), 25);
    const { data } = await apiGet('https://api.bilibili.com/x/web-interface/search/type?search_type=video&tids=3&keyword=' + encodeURIComponent(String(keyword || '')) + '&page_size=' + lim, ck, 10000);
    const arr = (data && data.data && data.data.result) || [];
    let items = arr.map((it) => {
      const bvid = String(it.bvid || '').trim();
      const title = stripTags(it.title || '');
      if (!bvid || !title) return null;
      return {
        id: bvid, sourceId: 'bilibili', sourceName: '哔哩哔哩音乐', title,
        artistId: it.mid ? String(it.mid) : '',
        artists: [String(it.author || 'UP 主')],
        album: { name: String(it.typename || 'B站音乐') },
        albumName: String(it.typename || 'B站音乐'),
        durationMs: parseDurText(it.duration),
        coverUrl: normalizeUrl(it.pic || ''),
        coverReferer: BILI_REFERER,
        data: { bvid, aid: Number(it.aid || 0) || 0 },
      };
    }).filter(Boolean);
    // 音乐区常见合集/多 P 投稿：展开前几个视频的全部分 P，并写入 cid 供播放直达。
    if (lim >= 12 && items.length > 0) {
      const head = items.slice(0, Math.min(items.length, 4));
      const expanded = await Promise.all(head.map(async (item) => {
        try {
          const { data: viewData } = await apiGet('https://api.bilibili.com/x/web-interface/view?bvid=' + encodeURIComponent(item.id), ck, 2400);
          const root = viewData && viewData.data;
          const pages = root && Array.isArray(root.pages) ? root.pages : [];
          if (!root || pages.length === 0 || !pages[0].cid) return [item];
          if (pages.length === 1) {
            return [Object.assign({}, item, { data: Object.assign({}, item.data, { cid: Number(pages[0].cid) || 0 }) })];
          }
          const rootTitle = String(root.title || item.title).trim();
          return pages.slice(0, Math.min(pages.length, lim)).map((page) => {
            const cid = Number(page.cid) || 0;
            const part = String(page.part || '').trim();
            return Object.assign({}, item, {
              id: item.id + '#' + cid,
              title: part && part !== rootTitle ? item.title + ' - ' + part : item.title,
              album: { name: item.title },
              albumName: item.title,
              durationMs: (Number(page.duration) || 0) * 1000 || item.durationMs,
              data: Object.assign({}, item.data, { bvid: item.id, cid, part }),
            });
          }).filter((track) => track.id && track.title);
        } catch (_e) {
          return [item];
        }
      }));
      const merged = [];
      const seen = {};
      for (let i = 0; i < expanded.length; i++) {
        for (let j = 0; j < expanded[i].length; j++) {
          const track = expanded[i][j];
          if (!seen[track.id]) {
            seen[track.id] = true;
            merged.push(track);
          }
          if (merged.length >= lim) break;
        }
        if (merged.length >= lim) break;
      }
      for (let i = head.length; i < items.length && merged.length < lim; i++) {
        if (!seen[items[i].id]) merged.push(items[i]);
      }
      items = merged;
    }
    return { items, total: items.length, hasMore: false };
  }

  async function searchArtists(keyword, limit) {
    const ck = await ensureGuestCookie();
    const lim = Math.min(Math.max(Number(limit) || 12, 1), 20);
    try {
      const { data } = await apiGet('https://api.bilibili.com/x/web-interface/search/type?search_type=bili_user&keyword=' + encodeURIComponent(String(keyword || '')) + '&page_size=' + lim, ck, 9000);
      const arr = (data && data.data && data.data.result) || [];
      const items = arr.map((u) => {
        const mid = String(u.mid || '').trim();
        const name = stripTags(u.uname || '');
        if (!mid || !name) return null;
        const pic = normalizeUrl(u.upic || '');
        return { id: mid, sourceId: 'bilibili', sourceName: '哔哩哔哩音乐', name, avatarUrl: pic, coverUrl: pic, musicSize: Number(u.videos || 0) || 0 };
      }).filter(Boolean);
      return { items, total: items.length, hasMore: false };
    } catch (_e) { return { items: [], total: 0, hasMore: false }; }
  }

  const source = {
    id: 'bilibili',
    capabilities: {
      'recommendations@1': {
        async getRecommendations() {
          const ck = await ensureGuestCookie();
          let songs = [];
          try {
            const { data } = await apiGet('https://api.bilibili.com/x/web-interface/ranking/v2?rid=3&type=all', ck, 9000);
            const arr = (data && data.data && data.data.list) || [];
            songs = arr.slice(0, 16).map((it) => {
              const bvid = String(it.bvid || '').trim();
              const title = String(it.title || '').trim();
              if (!bvid || !title) return null;
              return {
                id: bvid, sourceId: 'bilibili', sourceName: '哔哩哔哩音乐', title,
                artistId: String((it.owner && it.owner.mid) || ''),
                artists: [String((it.owner && it.owner.name) || 'UP 主')],
                album: { name: String(it.tname || 'B站音乐区') },
                albumName: String(it.tname || 'B站音乐区'),
                durationMs: (Number(it.duration || 0) || 0) * 1000,
                coverUrl: normalizeUrl(it.pic || ''),
                coverReferer: BILI_REFERER,
                data: { bvid, aid: Number(it.aid || 0) || 0, cid: Number(it.cid || 0) || 0 },
              };
            }).filter(Boolean);
          } catch (_e) {}
          if (songs.length === 0) {
            songs = (await searchSongs('热门歌曲 现场', 12).catch(() => ({ items: [] }))).items;
          }
          return { songs, playlists: [], albums: [] };
        },
      },
      'explore@1': {
        async getHotKeywords() {
          try {
            const ck = await ensureGuestCookie();
            const { data } = await apiGet('https://api.bilibili.com/x/web-interface/ranking/v2?rid=3&type=all', ck, 6000);
            const arr = (data && data.data && data.data.list) || [];
            const words = [];
            arr.slice(0, 24).forEach((it) => {
              if (it.owner && it.owner.name) words.push(String(it.owner.name));
              const t = String(it.title || '');
              const s = t.indexOf('《'), e = t.indexOf('》');
              if (s >= 0 && e > s + 1) words.push(t.slice(s + 1, e));
            });
            if (words.length > 0) return words;
          } catch (_e) {}
          const fallback = await searchSongs('热门歌曲', 12).catch(() => ({ items: [] }));
          return (fallback.items || []).map((x) => String(x.artists && x.artists[0] || '')).filter(Boolean).slice(0, 12);
        },
      },
      'search@1': { searchSongs, searchArtists },
      'catalog@1': {
        async getPlaylistDetail(entity) {
          const mid = (typeof entity === 'string' ? entity : String((entity && entity.id) || '')).trim();
          if (!mid) return null;
          const { data } = await apiGet('https://api.bilibili.com/x/v3/fav/resource/list?media_id=' + encodeURIComponent(mid) + '&pn=1&ps=40&platform=web');
          const node = data && data.data;
          if (!node) return null;
          const info = node.info || {};
          const title = String(info.title || 'B 站收藏夹');
          const tracks = ((node.medias) || []).map((m) => {
            const bvid = String(m.bvid || '');
            const name = String(m.title || '');
            if (!bvid || !name || name === '已失效视频') return null;
            const likedAt = normalizeTimestampMs(m.fav_time);
            const track = {
              id: bvid, sourceId: 'bilibili', sourceName: '哔哩哔哩音乐', title: name,
              artistId: String((m.upper && m.upper.mid) || ''),
              artists: [String((m.upper && m.upper.name) || 'UP主')],
              album: { name: title }, albumName: title,
              durationMs: (Number(m.duration || 0) || 0) * 1000,
              coverUrl: normalizeUrl(m.cover || ''), coverReferer: BILI_REFERER,
              data: { bvid, aid: Number(m.id || 0) || 0 },
            };
            if (likedAt !== undefined) track.likedAt = likedAt;
            return track;
          }).filter(Boolean);
          return {
            id: mid, sourceId: 'bilibili', sourceName: '哔哩哔哩音乐', name: title, title,
            coverUrl: normalizeUrl(info.cover || ''), coverReferer: BILI_REFERER,
            trackCount: tracks.length, tracks, songs: tracks,
          };
        },
        async getArtistDetail(entity) {
          const name = String((entity && entity.name) || (entity && entity.id) || '').trim();
          if (!name) return null;
          const res = await searchSongs(name, 20).catch(() => ({ items: [] }));
          const hotSongs = res.items || [];
          const cover = (hotSongs[0] && hotSongs[0].coverUrl) || '';
          return {
            id: String((entity && entity.id) || name), sourceId: 'bilibili', sourceName: '哔哩哔哩音乐',
            name, aliases: [], avatarUrl: cover, coverUrl: cover,
            musicSize: hotSongs.length, albumSize: 0, briefDesc: '',
            artist: { id: String((entity && entity.id) || name), name, coverUrl: cover, description: '' },
            hotSongs, songs: hotSongs, albums: [],
          };
        },
      },
      'coda.comments@1': {
        async postComment(input) {
          const trackId = typeof input?.trackId === 'string' ? input.trackId.trim() : '';
          const content = typeof input?.content === 'string' ? input.content.trim() : '';
          const reply = typeof input?.replyToCommentId === 'string' ? input.replyToCommentId.trim() : '';
          const validId = (id) => (typeof id === 'string' || Number.isSafeInteger(id)) && /^[1-9]\d*$/.test(id);
          if (!/^BV[A-Za-z0-9]+(?:#[1-9]\d*)?$/.test(trackId) || !content || [...content].length > 1000
            || (input.replyToCommentId !== undefined && (!validId(reply) || reply.length > 256))) {
            return { ok: false, code: 'invalid_comment', error: '评论参数无效' };
          }
          const login = { ok: false, code: 'login_required', error: '请先登录后再发表评论' };
          const changed = { ok: false, code: 'account_changed', error: '账号已变化，请刷新评论' };
          const failed = { ok: false, code: 'comment_failed', error: '未确认发表结果，请刷新评论' };
          const cookie = savedCookie;
          const version = sessionVersion;
          const csrf = getCookieVal(cookie, 'bili_jct');
          if (!getCookieVal(cookie, 'SESSDATA') || !csrf) return login;
          try {
            const bvid = trackId.split('#')[0];
            const headers = { 'User-Agent': UA, Referer: BILI_REFERER, Origin: 'https://www.bilibili.com', Cookie: cookie };
            const view = await coda.net.fetch('https://api.bilibili.com/x/web-interface/view?bvid=' + encodeURIComponent(bvid),
              { cookies: false, headers, redirect: 'manual', timeout: 3000 });
            if (view.status === 401) return login;
            if (!isHttpOk(view)) return failed;
            const metadata = await view.json();
            if (version !== sessionVersion) return changed;
            if (Number(metadata?.code) === -101) return login;
            const aid = metadata?.data?.aid;
            if (String(metadata?.code) !== '0' || !validId(aid) || metadata.data.bvid !== bvid) return failed;
            const form = { type: '1', oid: String(aid), message: content, plat: '1', csrf };
            // 评论列表只暴露根评论，直接回复时 root 与 parent 指向同一条。
            if (reply) { form.root = reply; form.parent = reply; }
            const res = await coda.net.fetch('https://api.bilibili.com/x/v2/reply/add', {
              method: 'POST', cookies: false, headers, form, redirect: 'manual', timeout: 6000,
            });
            if (version !== sessionVersion) return changed;
            if (res.status === 401) return login;
            if (!isHttpOk(res)) return failed;
            const body = await res.json();
            if (version !== sessionVersion) return changed;
            if ([-101, -111, 401].includes(Number(body?.code))) return login;
            const item = body?.data?.reply;
            const id = item?.rpid_str || item?.rpid;
            const text = item?.content?.message;
            if (String(body?.code) !== '0' || body.data?.need_captcha || !validId(id)
              || typeof text !== 'string' || !text.trim() || (item.oid && String(item.oid) !== form.oid)
              || (body.data.rpid_str && body.data.rpid_str !== String(id))) return failed;
            const uid = getCookieVal(cookie, 'DedeUserID');
            if (uid && item.mid && uid !== String(item.mid)) return failed;
            return {
              id: String(id), content: text.trim(), time: Number(item.ctime) * 1000 || Date.now(),
              likedCount: Number(item.like) || 0,
              user: { nickname: String(item.member?.uname || 'B站听友'), avatarUrl: normalizeUrl(item.member?.avatar) },
            };
          } catch (_e) { return version === sessionVersion ? failed : changed; }
        },
        async getComments(song, sort, offset, limit) {
          const bvid = song && song.id ? String(song.id).trim().split('#')[0] : '';
          if (!bvid) return { items: [], total: 0, hasMore: false };
          let aid = Number((song.data && song.data.aid) || 0) || 0;
          if (aid <= 0) {
            const { data } = await apiGet('https://api.bilibili.com/x/web-interface/view?bvid=' + encodeURIComponent(bvid), undefined, 8000).catch(() => ({ data: null }));
            aid = Number((data && data.data && data.data.aid) || 0) || 0;
          }
          if (aid <= 0) return { items: [], total: 0, hasMore: false };
          const lim = Math.min(Math.max(Number(limit) || 20, 1), 30);
          const pn = Math.floor(Math.max(Number(offset) || 0, 0) / lim) + 1;
          const sortMode = String(sort || '').toLowerCase() === 'latest' ? 0 : 2;
          const { data } = await apiGet('https://api.bilibili.com/x/v2/reply?type=1&oid=' + aid + '&sort=' + sortMode + '&ps=' + lim + '&pn=' + pn, undefined, 8000);
          const replies = (data && data.data && data.data.replies) || [];
          const total = Number((data && data.data && data.data.page && data.data.page.count) || replies.length) || replies.length;
          const items = replies.slice(0, lim).map((r) => {
            const content = String((r.content && r.content.message) || '').trim();
            if (!content) return null;
            const m = r.member || {};
            const ctime = Number(r.ctime || 0) || 0;
            return {
              id: String(r.rpid_str || r.rpid || ''),
              content,
              likedCount: Number(r.like || 0) || 0,
              time: ctime * 1000,
              timeStr: formatCnDate(ctime),
              user: { nickname: String(m.uname || 'B站听友'), avatarUrl: normalizeUrl(m.avatar || '') },
            };
          }).filter(Boolean);
          return { items, total: Math.max(total, items.length), hasMore: total > offset + items.length };
        },
      },
      'playback.audio@1': {
        async getTrackQualities() {
          return [
            { id: 'lossless', label: '无损 FLAC', detail: 'DASH FLAC 音轨（按账号权限）', badge: 'FLAC', bitrateKbps: 999, requiresVip: true, available: true, selectable: true },
            { id: 'dolby', label: '杜比全景声', detail: 'DASH Dolby 音轨（按账号权限）', badge: 'Dolby', bitrateKbps: 512, requiresVip: true, available: true, selectable: true },
            { id: 'exhigh', label: '高码音频流', detail: 'DASH 最高带宽音轨', badge: 'HQ', bitrateKbps: 320, requiresVip: false, available: true, selectable: true },
            { id: 'higher', label: '均衡音频流', detail: 'DASH 中等带宽音轨', badge: '192k', bitrateKbps: 192, requiresVip: false, available: true, selectable: true },
            { id: 'standard', label: '流畅音频流', detail: 'DASH 基础带宽音轨', badge: '128k', bitrateKbps: 128, requiresVip: false, available: true, selectable: true },
          ];
        },
        async getAudioSource(song, quality) {
          const rawId = song && song.id ? String(song.id) : '';
          const idParts = rawId.split('#');
          const bvid = idParts[0];
          if (!bvid) return { unavailable: true, reason: 'unavailable', message: '哔哩哔哩音乐缺少有效的 BVID' };
          let cid = Number((song.data && song.data.cid) || idParts[1] || 0) || 0;
          if (cid <= 0) {
            const { data } = await apiGet('https://api.bilibili.com/x/web-interface/view?bvid=' + encodeURIComponent(bvid), undefined, 8000);
            const node = data && data.data;
            cid = Number((node && node.cid) || (node && Array.isArray(node.pages) && node.pages[0] && node.pages[0].cid) || 0) || 0;
          }
          if (cid <= 0) return { unavailable: true, reason: 'unavailable', message: '未能获取该投稿的分 P 音频信息' };
          const { data } = await apiGet('https://api.bilibili.com/x/player/playurl?bvid=' + encodeURIComponent(bvid) + '&cid=' + cid + '&fnval=16&fourk=1', undefined, 10000);
          const dash = Number(data?.code || 0) === 0 ? data?.data?.dash || {} : {};
          const toArray = (value) => (Array.isArray(value) ? value : (value && typeof value === 'object' ? [value] : []))
            .filter((item) => item && (item.baseUrl || item.base_url || item.backupUrl || item.backup_url));
          const withUrls = (item) => {
            const urls = [];
            const primary = item.baseUrl || item.base_url;
            if (primary) urls.push(normalizeUrl(primary));
            const backups = item.backupUrl || item.backup_url;
            if (Array.isArray(backups)) backups.forEach((u) => { if (u) urls.push(normalizeUrl(u)); });
            else if (backups) urls.push(normalizeUrl(backups));
            return urls.filter((u, idx) => /^https?:\/\//i.test(u) && urls.indexOf(u) === idx);
          };
          const flacArr = toArray(dash.flac && dash.flac.audio);
          const dolbyArr = toArray(dash.dolby && dash.dolby.audio);
          const audioArr = toArray(dash.audio).sort((a, b) => (Number(b.bandwidth) || 0) - (Number(a.bandwidth) || 0));
          const pickFrom = (arr) => {
            for (let i = 0; i < arr.length; i++) {
              const urls = withUrls(arr[i]);
              if (urls.length) return { item: arr[i], url: urls[0], urls };
            }
            return null;
          };
          const q = String(quality || 'exhigh').toLowerCase();
          let selected = null;
          let resolvedQuality = 'exhigh';
          if ((q === 'lossless' || q === 'hires' || q === 'jymaster') && flacArr.length) {
            selected = pickFrom(flacArr);
            resolvedQuality = 'lossless';
          }
          if (!selected && (q === 'dolby' || q === 'lossless') && dolbyArr.length) {
            selected = pickFrom(dolbyArr);
            resolvedQuality = 'dolby';
          }
          if (!selected) {
            let audioItem = null;
            if (audioArr.length) {
              if (q === 'standard') audioItem = audioArr[audioArr.length - 1];
              else if (q === 'higher' && audioArr.length >= 2) audioItem = audioArr[Math.floor(audioArr.length / 2)];
              else audioItem = audioArr[0];
            }
            if (audioItem) {
              const urls = withUrls(audioItem);
              if (urls.length) {
                selected = { item: audioItem, url: urls[0], urls };
                resolvedQuality = q === 'standard' ? 'standard' : (q === 'higher' ? 'higher' : 'exhigh');
              }
            }
          }
          if (!selected || !selected.url) return { unavailable: true, reason: 'unavailable', message: '哔哩哔哩未返回可用 DASH 音频流' };
          const bw = Number(selected.item.bandwidth || (resolvedQuality === 'lossless' ? 999000 : 192000)) || 192000;
          return {
            url: selected.url,
            quality: resolvedQuality,
            bitrate: bw,
            backupUrls: selected.urls.slice(1),
            headers: { Referer: BILI_REFERER, 'User-Agent': UA },
            isTrial: Number(data.data.is_preview ?? data.data.isPreview) === 1,
            resolvedBy: '哔哩哔哩音乐',
          };
        },
      },
      'auth@1': {
        qrChannels: [],
        webLoginUrl: 'https://passport.bilibili.com/login',
        async createQr() {
          const { data } = await apiGet('https://passport.bilibili.com/x/passport-login/web/qrcode/generate', '', 10000);
          const d = data && data.data;
          if (!d || !d.qrcode_key || !d.url) throw new Error('B 站二维码接口返回为空');
          return { key: String(d.qrcode_key), url: String(d.url), prompt: '请打开手机「哔哩哔哩」扫描二维码并确认登录' };
        },
        async checkLogin(key) {
          const { data, setCookies } = await apiGet('https://passport.bilibili.com/x/passport-login/web/qrcode/poll?qrcode_key=' + encodeURIComponent(key), '', 10000);
          const d = (data && data.data) || {};
          const code = Number(d.code !== undefined ? d.code : 86101);
          if (code === 0) {
            let finalCookie = setCookies;
            if (finalCookie.indexOf('SESSDATA=') < 0 && d.url) {
              const q = String(d.url).split('?')[1] || '';
              const allow = { DedeUserID: 1, DedeUserID__ckMd5: 1, SESSDATA: 1, bili_jct: 1 };
              const pairs = q.split('&').filter((seg) => allow[seg.split('=')[0]]);
              if (pairs.length > 0) finalCookie = pairs.join('; ');
            }
            sessionVersion++;
            savedCookie = finalCookie;
            return { status: 'confirmed', message: 'B 站登录成功', credentials: { cookie: finalCookie } };
          }
          if (code === 86090) return { status: 'scanned', message: '已扫码，请在手机 B 站点击确认' };
          if (code === 86038) return { status: 'expired', message: '二维码已过期，请刷新' };
          return { status: 'waiting', message: '等待手机 B 站扫码' };
        },
        cancelQr() {},
        validate(creds) { return Boolean(getCookieVal(creds?.cookie, 'SESSDATA')); },
        restoreSession(creds) {
          sessionVersion++;
          const cookie = String(creds?.cookie || '').trim();
          savedCookie = getCookieVal(cookie, 'SESSDATA') ? cookie : '';
          return Boolean(savedCookie);
        },
        async getProfile(creds) { return (await fetchProfileAndMembership(creds)).profile; },
        async getMembership(creds) { return (await fetchProfileAndMembership(creds, true)).membership; },
        logout() { sessionVersion++; savedCookie = ''; },
      },
      'library@1': {
        async getUserPlaylists() {
          const { profile } = await fetchProfileAndMembership();
          const mid = profile && profile.id ? String(profile.id) : '';
          if (!mid || mid === '0') {
            if (savedCookie) throw new Error('暂时无法读取收藏夹所属账号');
            return [];
          }
          const folderPath = 'https://api.bilibili.com/x/v3/fav/folder/';
          const folders = async (subscribed) => {
            const query = subscribed
              ? 'collected/list?up_mid=' + encodeURIComponent(mid) + '&pn=1&ps=30'
              : 'created/list-all?up_mid=' + encodeURIComponent(mid);
            const { data } = await apiGet(folderPath + query);
            if (!data || data.code !== 0 || !data.data) throw new Error('收藏夹列表加载失败');
            return (data.data.list || []).filter((it) => Number(it.id) > 0).map((it) => ({
              id: String(it.id), sourceId: 'bilibili', sourceName: '哔哩哔哩音乐',
              name: String(it.title || (subscribed ? '订阅收藏夹' : '默认收藏夹')),
              coverUrl: subscribed ? normalizeUrl(it.cover || '') : '',
              coverReferer: subscribed ? BILI_REFERER : undefined,
              trackCount: Number(it.media_count || 0) || 0,
              groupId: subscribed ? 'bilibili:subscribed' : 'bilibili:created',
              groupName: subscribed ? '订阅的收藏夹' : '创建的收藏夹',
              groupOrder: subscribed ? 20 : 10, isSubscribed: subscribed,
            }));
          };
          const [created, collected] = await Promise.all([
            folders(false).catch(() => null), folders(true).catch(() => null),
          ]);
          if (!created && !collected) throw new Error('收藏夹列表加载失败');
          return (created || []).concat(collected || []);
        },
        async getUserLibrary() {
          const playlists = await library.getUserPlaylists().catch(() => []);
          return { sourceId: 'bilibili', playlists, playlistGroups: summarizeGroups(playlists), likedSongs: [], albums: [], artists: [], recentSongs: [] };
        },
        async getLikedSongs() { return []; },
        async setLiked(song, liked) {
          if (!savedCookie) throw new Error('请先登录哔哩哔哩账号后再同步收藏状态');
          const csrf = getCookieVal(savedCookie, 'bili_jct');
          if (!csrf) throw new Error('哔哩哔哩登录凭据缺少 bili_jct，请重新扫码登录');
          const bvid = typeof song === 'string' ? song.trim() : String((song && song.id) || '').trim();
          let aid = Number((song && typeof song === 'object' && song.data && song.data.aid) || 0) || 0;
          if (aid <= 0 && /^\d+$/.test(bvid)) aid = Number(bvid);
          if (aid <= 0 && bvid) {
            const { data } = await apiGet('https://api.bilibili.com/x/web-interface/view?bvid=' + encodeURIComponent(bvid), undefined, 8000);
            aid = Number((data && data.data && data.data.aid) || 0) || 0;
          }
          if (aid <= 0) throw new Error('缺少有效的哔哩哔哩稿件 ID');
          const playlists = await library.getUserPlaylists();
          const defaultFolder = playlists.find((pl) => !pl.isSubscribed);
          if (!defaultFolder || !defaultFolder.id) {
            throw new Error('未找到哔哩哔哩默认收藏夹');
          }
          const wantLiked = Boolean(liked);
          const res = await coda.net.fetch('https://api.bilibili.com/x/v3/fav/resource/deal', {
            method: 'POST',
            cookies: false,
            headers: {
              'User-Agent': UA,
              Referer: BILI_REFERER,
              Origin: 'https://www.bilibili.com',
              Cookie: savedCookie,
            },
            form: {
              rid: String(aid),
              type: '2',
              add_media_ids: wantLiked ? String(defaultFolder.id) : '',
              del_media_ids: wantLiked ? '' : String(defaultFolder.id),
              csrf,
            },
            timeout: 9000,
          });
          if (!isHttpOk(res)) {
            const status = res && typeof res.status === 'number' ? res.status : '';
            throw new Error('哔哩哔哩更新收藏状态失败' + (status ? '（HTTP ' + status + '）' : ''));
          }
          const data = await parseJsonObject(res);
          if (!data) {
            throw new Error('哔哩哔哩更新收藏状态失败（响应为空或格式无效）');
          }
          const code = typeof data.code === 'number' && Number.isFinite(data.code) ? data.code : null;
          if (code === 0) return { ok: true, liked: wantLiked };
          if (code === -101 || code === -111) {
            throw new Error('哔哩哔哩登录状态或 CSRF 凭据已失效，请重新登录');
          }
          if (code === null) {
            throw new Error('哔哩哔哩更新收藏状态失败（响应缺少有效状态码）');
          }
          const msg = String(data.message || '哔哩哔哩更新收藏状态失败');
          throw new Error(msg + '（错误码 ' + code + '）');
        },
      },
    },
  };
  // 一些宿主会脱离原对象调用能力方法，使用闭包保留资料库引用。
  const library = source.capabilities['library@1'];
  coda.sources.register(source);
}

module.exports = { activate };
