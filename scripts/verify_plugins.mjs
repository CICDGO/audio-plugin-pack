// 社区音乐扩展全自动校验与功能对标检测器（零外部依赖）：静态清单/白名单审计 + 沙盒能力契约 + 实网冒烟 + 可选登录态歌单校验。

import { bundleMusicPlugin } from './build_plugins.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import vm from 'node:vm';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { verifySearchFallback } from './verify_search_fallback.mjs';
import { verifyMiguSearch } from './verify_migu_search.mjs';
import { verifyLibrarySummary } from './verify_library_summary.mjs';
import { verifyNeteaseLibrary } from './verify_netease_library.mjs';
import { verifyPlaybackSessions } from './verify_playback_sessions.mjs';
import { verifyVipPlayback } from './verify_vip_playback.mjs';
import { verifyQualityEntitlements } from './verify_quality_entitlements.mjs';
import { verifyPostComments } from './verify_post_comments.mjs';
import { verifyPopularityAndLikes } from './verify_popularity_and_likes.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const PLUGINS_DIR = path.join(ROOT, 'plugins');
const DIST_DIR = path.join(ROOT, 'dist');

const REQUIRED_CAP_METHODS = {
  'recommendations@1': ['getRecommendations'],
  'explore@1': ['getHotKeywords'],
  'search@1': ['searchSongs'],
  'catalog@1': ['getPlaylistDetail'],
  'playback.audio@1': ['getAudioSource', 'getTrackQualities'],
  'lyrics@1': ['getLyrics'],
  'coda.comments@1': ['getComments'],
  'auth@1': ['restoreSession', 'getProfile', 'getMembership', 'logout'],
  'library@1': ['getUserLibrary', 'getUserPlaylists', 'getLikedSongs'],
};

const PARITY_COLUMNS = [
  { key: 'rec', label: '推荐', check: (c) => typeof c['recommendations@1']?.getRecommendations === 'function' },
  { key: 'hot', label: '热搜', check: (c) => typeof c['explore@1']?.getHotKeywords === 'function' },
  { key: 'sSong', label: '搜曲', check: (c) => typeof c['search@1']?.searchSongs === 'function' },
  { key: 'sArt', label: '搜歌手', check: (c) => typeof c['search@1']?.searchArtists === 'function' },
  { key: 'sAlb', label: '搜专辑', check: (c) => typeof c['search@1']?.searchAlbums === 'function' },
  { key: 'sPl', label: '搜歌单', check: (c) => typeof c['search@1']?.searchPlaylists === 'function' },
  { key: 'dPl', label: '歌单详情', check: (c) => typeof c['catalog@1']?.getPlaylistDetail === 'function' },
  { key: 'dArt', label: '歌手详情', check: (c) => typeof c['catalog@1']?.getArtistDetail === 'function' },
  { key: 'dAlb', label: '专辑详情', check: (c) => typeof c['catalog@1']?.getAlbumDetail === 'function' },
  { key: 'audio', label: '音源', check: (c) => typeof c['playback.audio@1']?.getAudioSource === 'function' },
  { key: 'lrc', label: '歌词', check: (c) => typeof c['lyrics@1']?.getLyrics === 'function' },
  { key: 'cmt', label: '评论', check: (c) => typeof c['coda.comments@1']?.getComments === 'function' },
  { key: 'post', label: '发评', check: (c) => [c['coda.comments@1'], c['comments@1']].some((api) => typeof api?.postComment === 'function') },
  { key: 'auth', label: '登录', check: (c) => typeof c['auth@1']?.getProfile === 'function' },
  { key: 'lib', label: '歌单同步', check: (c) => typeof c['library@1']?.getUserLibrary === 'function' },
];

const IGNORE_STATIC_URL_HOSTS = new Set([
  'ws.stream.qqmusic.qq.com',
  'h5.kugou.com',
  'img1.kuwo.cn',
  'y.gtimg.cn',
  'q1.qlogo.cn',
  'music.douyin.com',
  'www.bilibili.com',
  'www.kuwo.cn',
  'www.kugou.com',
  'y.qq.com',
  'music.163.com',
  'music.apple.com',
]);

/** 与 Rust bridge-rs `is_host_allowed` 严格对齐的主机白名单校验。 */
function isHostAllowed(rawUrl, allowedHosts) {
  let host;
  try {
    host = new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (!Array.isArray(allowedHosts) || allowedHosts.length === 0) return false;
  for (const pat of allowedHosts) {
    const p = String(pat || '').trim().toLowerCase();
    if (!p) continue;
    if (p === '*') return true;
    if (p.startsWith('*.')) {
      const suffix = p.slice(1);
      if (host.endsWith(suffix) || host === p.slice(2)) return true;
    } else if (host === p) {
      return true;
    }
  }
  return false;
}

function createSandboxRuntime(manifest) {
  const registered = new Map();
  const storage = new Map();
  const logs = [];
  const hostDeniedEvents = [];

  const coda = {
    log: {
      info: (...a) => logs.push({ level: 'info', msg: a.join(' ') }),
      warn: (...a) => logs.push({ level: 'warn', msg: a.join(' ') }),
      error: (...a) => logs.push({ level: 'error', msg: a.join(' ') }),
    },
    storage: {
      get: (k, defVal) => (storage.has(k) ? storage.get(k) : defVal),
      set: (k, v) => storage.set(k, v),
      delete: (k) => storage.delete(k),
    },
    crypto: {
      uuid: () => crypto.randomUUID(),
      randomBytes: (n) => new Uint8Array(crypto.randomBytes(Number(n) || 16)),
      md5: (input, outFmt = 'hex') => {
        const h = crypto.createHash('md5').update(typeof input === 'string' ? Buffer.from(input, 'utf8') : Buffer.from(input));
        return outFmt === 'bytes' ? new Uint8Array(h.digest()) : h.digest(outFmt);
      },
      aes: {
        encrypt: (msg, key, opts = {}) => {
          const cipher = crypto.createCipheriv('aes-128-ecb', Buffer.from(key, 'utf8'), null);
          cipher.setAutoPadding(opts.padding !== false);
          const enc = Buffer.concat([cipher.update(Buffer.from(msg, 'utf8')), cipher.final()]);
          return opts.output === 'bytes' ? new Uint8Array(enc) : enc.toString(opts.output || 'hex');
        },
        decrypt: (buf, key, opts = {}) => {
          const decipher = crypto.createDecipheriv('aes-128-ecb', Buffer.from(key, 'utf8'), null);
          decipher.setAutoPadding(opts.padding !== false);
          const raw = typeof buf === 'string' ? Buffer.from(buf, 'hex') : Buffer.from(buf);
          const dec = Buffer.concat([decipher.update(raw), decipher.final()]);
          return opts.output === 'bytes' ? new Uint8Array(dec) : dec.toString(opts.output || 'utf8');
        },
      },
    },
    codec: {
      utf8: {
        encode: (s) => new Uint8Array(Buffer.from(String(s || ''), 'utf8')),
        decode: (b) => Buffer.from(b).toString('utf8'),
      },
      base64: {
        encode: (b) => Buffer.from(b).toString('base64'),
        decode: (s) => new Uint8Array(Buffer.from(String(s || ''), 'base64')),
      },
      hex: {
        encode: (b) => Buffer.from(b).toString('hex'),
        decode: (s) => new Uint8Array(Buffer.from(String(s || ''), 'hex')),
      },
      zlib: {
        inflate: (b, fmt = 'zlib') => {
          const buf = Buffer.from(b);
          const mode = String(fmt || 'zlib').toLowerCase();
          if (mode === 'gzip') return new Uint8Array(zlib.gunzipSync(buf));
          if (mode === 'raw') return new Uint8Array(zlib.inflateRawSync(buf));
          if (mode === 'auto') {
            try { return new Uint8Array(zlib.unzipSync(buf)); } catch { return new Uint8Array(zlib.inflateRawSync(buf)); }
          }
          return new Uint8Array(zlib.inflateSync(buf));
        },
        deflate: (b, fmt = 'zlib') => {
          const buf = Buffer.from(b);
          const mode = String(fmt || 'zlib').toLowerCase();
          if (mode === 'gzip') return new Uint8Array(zlib.gzipSync(buf));
          if (mode === 'raw') return new Uint8Array(zlib.deflateRawSync(buf));
          return new Uint8Array(zlib.deflateSync(buf));
        },
      },
    },
    net: {
      async fetch(rawUrl, opts = {}) {
        if (!isHostAllowed(rawUrl, manifest.hosts)) {
          const host = (() => { try { return new URL(rawUrl).hostname; } catch { return rawUrl; } })();
          hostDeniedEvents.push({ url: rawUrl, host });
          throw new Error(`host-denied: ${host} 不在 plugin.json hosts 白名单中`);
        }
        const method = String(opts.method || 'GET').toUpperCase();
        const headers = Object.assign({}, opts.headers || {});
        let body;
        if (opts.json !== undefined) {
          if (!headers['Content-Type'] && !headers['content-type']) headers['Content-Type'] = 'application/json';
          body = JSON.stringify(opts.json);
        } else if (opts.form !== undefined) {
          if (!headers['Content-Type'] && !headers['content-type']) headers['Content-Type'] = 'application/x-www-form-urlencoded';
          body = typeof opts.form === 'string' ? opts.form : new URLSearchParams(opts.form).toString();
        } else if (opts.body !== undefined) {
          body = opts.body;
        }
        const started = Date.now();
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), Number(opts.timeout) || 12000);
        try {
          const res = await fetch(rawUrl, {
            method,
            headers,
            body,
            redirect: opts.redirect === 'manual' ? 'manual' : 'follow',
            signal: ac.signal,
          });
          const buf = Buffer.from(await res.arrayBuffer());
          const text = buf.toString('utf8');
          const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
          return {
            ok: res.ok,
            status: res.status,
            statusText: res.statusText,
            url: res.url,
            headers: res.headers,
            setCookies,
            async text() { return text; },
            async json() { return JSON.parse(text); },
            async bytes() { return new Uint8Array(buf); },
          };
        } catch (err) {
          // 仅记录域名、耗时和网络错误码，避免在日志中写入请求参数或登录信息。
          const causes = [err.cause, ...(err.cause?.errors || [])];
          const codes = causes.map((e) => e?.code).filter((code) => /^[A-Z0-9_]+$/.test(code));
          const reason = [...new Set(codes)].join(',') || (ac.signal.aborted ? 'TIMEOUT' : 'NETWORK');
          console.warn('[NET]', new URL(rawUrl).hostname, Date.now() - started, 'ms', reason);
          throw err;
        } finally {
          clearTimeout(timer);
        }
      },
    },
    sources: {
      register(def) {
        registered.set(String(def.id), def);
      },
    },
  };

  return { coda, registered, logs, hostDeniedEvents };
}

function loadPluginInSandbox(pluginDir, manifest, clock = Date) {
  const mainPath = path.join(pluginDir, manifest.main || 'main.js');
  const main = fs.readFileSync(mainPath);
  const code = (manifest.id === 'itunes'
    ? bundleMusicPlugin(main, fs.readFileSync(path.join(pluginDir, 'catalog.js')))
    : main).toString('utf8');
  const mod = { exports: {} };
  const ctx = vm.createContext({
    module: mod,
    exports: mod.exports,
    URL,
    URLSearchParams,
    console,
    Date: clock,
    Math,
    JSON,
    RegExp,
    Error,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Promise,
    Uint8Array,
    encodeURIComponent,
    decodeURIComponent,
    parseInt,
    parseFloat,
    isNaN,
    isFinite,
  });
  vm.runInContext(code, ctx, { filename: mainPath });
  if (typeof mod.exports.activate !== 'function') {
    throw new Error('main.js 未导出 activate(coda) 函数');
  }
  const rt = createSandboxRuntime(manifest);
  mod.exports.activate(rt.coda);
  return { code, ...rt };
}

function auditStaticUrls(code, manifest) {
  const missingHosts = [];
  const re = /https?:\/\/[a-zA-Z0-9.-]+(?::\d+)?(?:\/[^'"`\s)]*)?/g;
  const seen = new Set();
  for (const m of code.matchAll(re)) {
    const raw = m[0];
    let host = '';
    try { host = new URL(raw).hostname.toLowerCase(); } catch { continue; }
    if (!host || seen.has(host) || IGNORE_STATIC_URL_HOSTS.has(host)) continue;
    seen.add(host);
    // 跳过明显的静态前端/跳转展示地址，仅校验真实会被 fetch 的接口域名
    if (!isHostAllowed(raw, manifest.hosts)) {
      missingHosts.push(host);
    }
  }
  return missingHosts;
}

function readZipEntry(zip, wantedName) {
  let offset = 0;
  while (offset + 30 <= zip.length && zip.readUInt32LE(offset) === 0x04034b50) {
    const method = zip.readUInt16LE(offset + 8);
    const compSize = zip.readUInt32LE(offset + 18);
    const nameLen = zip.readUInt16LE(offset + 26);
    const extraLen = zip.readUInt16LE(offset + 28);
    const name = zip.subarray(offset + 30, offset + 30 + nameLen).toString('utf8');
    const dataStart = offset + 30 + nameLen + extraLen;
    if (name === wantedName) {
      const data = zip.subarray(dataStart, dataStart + compSize);
      return method === 0 ? data : zlib.inflateRawSync(data);
    }
    offset = dataStart + compSize;
  }
  return null;
}

function verifyDistSync(pluginDirs) {
  const errors = [];
  const catalogPath = path.join(DIST_DIR, 'catalog.json');
  if (!fs.existsSync(catalogPath)) {
    errors.push('缺少 dist/catalog.json，请运行 npm run build');
    return errors;
  }
  const catalog = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
  const byId = new Map((catalog.plugins || []).map((p) => [p.id, p]));
  for (const folder of pluginDirs) {
    const manifest = JSON.parse(fs.readFileSync(path.join(PLUGINS_DIR, folder, 'plugin.json'), 'utf8'));
    const entry = byId.get(manifest.id);
    if (!entry) {
      errors.push(`dist/catalog.json 缺少插件条目: ${manifest.id}`);
      continue;
    }
    if (entry.version !== manifest.version) {
      errors.push(`${manifest.id} 版本不同步：plugin.json=${manifest.version} vs dist/catalog.json=${entry.version}（请运行 npm run build）`);
    }
    const firstSrc = Array.isArray(manifest.sources) ? manifest.sources[0] : null;
    if (!firstSrc?.profile || !Array.isArray(firstSrc.profile.qualities) || firstSrc.profile.qualities.length === 0) {
      errors.push(`${manifest.id} 缺少 sources[0].profile.qualities 平台音质声明`);
    }
    if (!entry.profile || !Array.isArray(entry.profile.qualities) || entry.profile.qualities.length === 0) {
      errors.push(`dist/catalog.json 中的 ${manifest.id} 缺少 profile.qualities 声明（请运行 npm run build）`);
    }
    const pkgPath = path.join(DIST_DIR, 'packages', `${manifest.id}.codaplugin`);
    if (!fs.existsSync(pkgPath)) {
      errors.push(`缺少构建包: dist/packages/${manifest.id}.codaplugin`);
      continue;
    }
    const actualSha = crypto.createHash('sha256').update(fs.readFileSync(pkgPath)).digest('hex');
    if (actualSha !== entry.sha256) {
      errors.push(`${manifest.id} SHA-256 校验不匹配（请重新运行 npm run build）`);
    }
    const packagedMeta = readZipEntry(fs.readFileSync(pkgPath), 'plugin.json');
    if (!packagedMeta) {
      errors.push(`${manifest.id} 发布包缺少 plugin.json`);
      continue;
    }
    const packagedManifest = JSON.parse(packagedMeta.toString('utf8'));
    if (JSON.stringify(entry.profile) !== JSON.stringify(packagedManifest.sources?.[0]?.profile)) {
      errors.push(`${manifest.id} 的 catalog.profile 与发布包内清单不同步（请重新运行 npm run build）`);
    }
    if (JSON.stringify(entry.authBadges || []) !== JSON.stringify(packagedManifest.authBadges || [])) {
      errors.push(`${manifest.id} 的 catalog.authBadges 与发布包内清单不同步（请重新运行 npm run build）`);
    }
    if (
      typeof packagedManifest.description === 'string' &&
      typeof entry.description === 'string' &&
      entry.description !== packagedManifest.description
    ) {
      errors.push(`${manifest.id} 的 catalog.description 与发布包内清单不同步（请重新运行 npm run build）`);
    }
    if (manifest.id === 'itunes') {
      const requiredVariants = ['windows-x86_64', 'android-arm64-v8a'];
      if (!entry.variants || typeof entry.variants !== 'object') {
        errors.push('dist/catalog.json 中的 itunes 缺少 variants 原生变体声明');
      } else {
        for (const targetKey of requiredVariants) {
          if (!entry.variants[targetKey]) {
            errors.push(`dist/catalog.json 中的 itunes 缺少必需的原生变体: ${targetKey}`);
          }
        }
      }
    }
    if (entry.variants && typeof entry.variants === 'object') {
      for (const [targetKey, variant] of Object.entries(entry.variants)) {
        const vUrl = String(variant?.url || '').trim();
        const vSha = String(variant?.sha256 || '').trim();
        const vSize = Number(variant?.sizeBytes || 0);
        const vTriple = String(variant?.targetTriple || '').trim();
        if (!/^https:\/\/\S+\.codaplugin$/i.test(vUrl)) {
          errors.push(`${manifest.id} 变体 ${targetKey} 的 url 必须是可公网访问的 HTTPS Release 绝对地址，禁止写入 gitignore 相对路径: ${vUrl}`);
        }
        if (!/^[a-f0-9]{64}$/i.test(vSha)) {
          errors.push(`${manifest.id} 变体 ${targetKey} 缺少有效 64 位 SHA-256: ${vSha}`);
        }
        if (!Number.isInteger(vSize) || vSize <= 0) {
          errors.push(`${manifest.id} 变体 ${targetKey} 缺少有效 sizeBytes`);
        }
        if (!vTriple) {
          errors.push(`${manifest.id} 变体 ${targetKey} 缺少 targetTriple`);
        }
        const assetName = vUrl.split('/').pop();
        if (assetName) {
          const localVariantPath = path.join(DIST_DIR, 'variants', assetName);
          if (fs.existsSync(localVariantPath)) {
            const localBuf = fs.readFileSync(localVariantPath);
            const localSha = crypto.createHash('sha256').update(localBuf).digest('hex');
            if (localSha !== vSha.toLowerCase() || localBuf.length !== vSize) {
              errors.push(`${manifest.id} 变体 ${targetKey} 与本地 dist/variants/${assetName} 摘要或体积不一致`);
            }
          }
        }
      }
    }
  }
  return errors;
}

async function runLiveSmoke(id, manifest, caps, hostDeniedEvents, opts) {
  const results = [];
  const failures = [];
  const runStep = async (name, fn, required = true) => {
    try {
      const detail = await fn();
      results.push(`${name}:${detail}`);
    } catch (err) {
      const msg = `${name} 失败: ${err && err.message ? err.message : String(err)}`;
      if (required && !((manifest.overseas || manifest.liveSmokeSoftFail === true) && opts.allowOverseasSoftFail)) {
        failures.push(msg);
      } else {
        results.push(`${name}:WARN(${err && err.message ? err.message : err})`);
      }
    }
  };

  let sampleSong = null;
  let samplePlaylist = null;
  let sampleArtist = null;
  let sampleAlbum = null;

  await runStep('推荐', async () => {
    const rec = await caps['recommendations@1'].getRecommendations();
    const s = (rec?.songs || []).length;
    const p = (rec?.playlists || []).length;
    const a = (rec?.albums || []).length;
    if (s === 0 && p === 0) throw new Error('返回空推荐');
    if (rec?.playlists?.[0]) samplePlaylist = rec.playlists[0];
    if (rec?.songs?.[0]) sampleSong = rec.songs[0];
    return `${s}曲/${p}单/${a}专`;
  });

  await runStep('热搜', async () => {
    const words = await caps['explore@1'].getHotKeywords();
    if (!Array.isArray(words) || words.length === 0) throw new Error('返回空热搜词');
    return `${words.length}词`;
  });

  await runStep('搜曲', async () => {
    const t0 = Date.now();
    const res = await caps['search@1'].searchSongs('周杰伦', 5, 0);
    const ms = Date.now() - t0;
    const items = res?.items || [];
    if (items.length === 0) throw new Error('搜索「周杰伦」返回 0 首歌曲');
    const first = items[0];
    if (!first.id || !first.title) throw new Error('首曲缺少 id/title');
    if (!manifest.overseas && ms > 3000) {
      throw new Error(`搜曲响应过慢（${ms}ms > 3000ms SLA 阈值），请检查上游接口是否降级或限速`);
    }
    sampleSong = first;
    const hasCover = Boolean(first.coverUrl);
    return `${items.length}首/${ms}ms(封面:${hasCover ? '有' : '无'})`;
  });

  if (typeof caps['search@1']?.searchArtists === 'function') {
    await runStep('搜歌手', async () => {
      const t0 = Date.now();
      const res = await caps['search@1'].searchArtists('周杰伦', 5, 0);
      const ms = Date.now() - t0;
      const items = res?.items || [];
      if (items.length === 0) throw new Error('返回 0 位歌手');
      sampleArtist = items[0];
      const hasAvatar = Boolean(items[0].avatarUrl || items[0].coverUrl);
      if (id !== 'itunes' && !hasAvatar) {
        throw new Error(`首位歌手「${items[0].name}」缺少头像 URL`);
      }
      return `${items.length}位/${ms}ms(头像:${hasAvatar ? '有' : '无'})`;
    }, id !== 'itunes');
  }

  if (typeof caps['search@1']?.searchAlbums === 'function') {
    await runStep('搜专辑', async () => {
      const res = await caps['search@1'].searchAlbums('周杰伦', 5, 0);
      const items = res?.items || [];
      if (items.length === 0) throw new Error('返回 0 张专辑');
      sampleAlbum = items[0];
      return `${items.length}张`;
    }, false);
  }

  if (typeof caps['search@1']?.searchPlaylists === 'function') {
    await runStep('搜歌单', async () => {
      const res = await caps['search@1'].searchPlaylists('周杰伦', 5, 0);
      const items = res?.items || [];
      if (!samplePlaylist && items[0]) samplePlaylist = items[0];
      return `${items.length}单`;
    }, false);
  }

  if (typeof caps['catalog@1']?.getPlaylistDetail === 'function' && samplePlaylist) {
    await runStep('歌单详情', async () => {
      const d = await caps['catalog@1'].getPlaylistDetail(samplePlaylist);
      const n = (d?.tracks || d?.songs || []).length;
      if (n === 0) throw new Error('歌单详情返回 0 首曲目');
      return `${n}曲`;
    }, false);
  }

  if (typeof caps['catalog@1']?.getArtistDetail === 'function') {
    await runStep('歌手详情', async () => {
      const d = await caps['catalog@1'].getArtistDetail(sampleArtist || { id: '', name: '周杰伦' });
      const n = (d?.hotSongs || d?.songs || []).length;
      if (!d || n === 0) throw new Error('歌手详情返回 0 首热门歌曲');
      return `${d.name}(${n}曲/${(d.albums || []).length}专)`;
    }, false);
  }

  if (typeof caps['catalog@1']?.getAlbumDetail === 'function' && sampleAlbum) {
    await runStep('专辑详情', async () => {
      const d = await caps['catalog@1'].getAlbumDetail(sampleAlbum);
      const n = (d?.songs || d?.tracks || []).length;
      if (!d || n === 0) throw new Error('专辑详情返回 0 首曲目');
      return `${n}曲`;
    }, false);
  }

  if (typeof caps['lyrics@1']?.getLyrics === 'function' && sampleSong) {
    await runStep('歌词', async () => {
      const l = await caps['lyrics@1'].getLyrics(sampleSong);
      return l && (l.lrc || l.main?.text) ? `OK(${l.provider || 'ok'})` : '空';
    }, false);
  }

  if (typeof caps['coda.comments@1']?.getComments === 'function' && sampleSong) {
    await runStep('评论', async () => {
      const c = await caps['coda.comments@1'].getComments(sampleSong, 'hot', 0, 5);
      return `${(c?.items || []).length}条/共${c?.total || 0}`;
    }, false);
  }

  if (hostDeniedEvents.length > 0) {
    for (const ev of hostDeniedEvents) {
      failures.push(`触发 hosts 白名单拦截: ${ev.host} (${ev.url})`);
    }
  }
  return { results, failures };
}

async function runAuthSmoke(id, caps, cookie) {
  const auth = caps['auth@1'];
  if (!auth || !cookie) return null;
  auth.restoreSession({ cookie });
  const prof = await auth.getProfile({ cookie });
  const summary = {
    hasNickname: Boolean(prof?.nickname),
    hasRealId: Boolean(prof?.id && String(prof.id) !== '0'),
    hasAvatar: Boolean(prof?.avatarUrl),
    playlists: null,
    firstPlTracks: null,
  };
  if (caps['library@1']?.getUserLibrary) {
    const lib = await caps['library@1'].getUserLibrary();
    const pls = lib?.playlists || [];
    summary.playlists = pls.length;
    if (pls[0] && caps['catalog@1']?.getPlaylistDetail) {
      const det = await caps['catalog@1'].getPlaylistDetail(pls[0]).catch(() => null);
      summary.firstPlTracks = (det?.tracks || det?.songs || []).length;
    }
  }
  return summary;
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const isLive = args.has('--live');
  // 跨区连接时，给每个候选地址留出一次握手时间。插件的请求总超时和搜索耗时门槛仍然生效。
  if (isLive && net.getDefaultAutoSelectFamilyAttemptTimeout?.() < 1000) {
    net.setDefaultAutoSelectFamilyAttemptTimeout(1000);
  }
  const skipDist = args.has('--skip-dist');
  const allowOverseasSoftFail = args.has('--allow-overseas-soft-fail');
  const authFileIdx = process.argv.indexOf('--auth-file');
  const authFile = authFileIdx >= 0 ? process.argv[authFileIdx + 1] : '';

  let authSessions = {};
  if (authFile && fs.existsSync(authFile)) {
    authSessions = JSON.parse(fs.readFileSync(authFile, 'utf8'));
  }

  const dirs = fs.readdirSync(PLUGINS_DIR, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
  const errors = [];
  const matrixRows = [];

  if (!skipDist) {
    errors.push(...verifyDistSync(dirs));
  }

  for (const folder of dirs) {
    const pluginDir = path.join(PLUGINS_DIR, folder);
    const manifestPath = path.join(pluginDir, 'plugin.json');
    if (!fs.existsSync(manifestPath)) {
      errors.push(`${folder}: 缺少 plugin.json`);
      continue;
    }
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const id = String(manifest.id || folder);

    if (manifest.coda !== 1) errors.push(`${id}: plugin.json coda 版本必须为 1`);
    if (!fs.existsSync(path.join(pluginDir, 'assets', 'icon.png'))) errors.push(`${id}: 缺少 assets/icon.png`);
    if (!Array.isArray(manifest.hosts) || manifest.hosts.length === 0) errors.push(`${id}: hosts 白名单不能为空`);

    let loaded;
    try {
      loaded = loadPluginInSandbox(pluginDir, manifest);
    } catch (err) {
      errors.push(`${id}: 沙盒加载失败 -> ${err.message}`);
      continue;
    }

    const staticMissing = auditStaticUrls(loaded.code, manifest);
    if (staticMissing.length > 0) {
      errors.push(`${id}: main.js 中引用了未写入 plugin.json hosts 的域名 -> ${staticMissing.join(', ')}`);
    }

    const srcDef = loaded.registered.get(id);
    if (!srcDef || !srcDef.capabilities) {
      errors.push(`${id}: activate(coda) 未调用 coda.sources.register({ id: '${id}', capabilities })`);
      continue;
    }

    const caps = srcDef.capabilities;
    await verifyPostComments(id, loadPluginInSandbox(pluginDir, manifest));
    if (id !== 'itunes') {
      await verifyQualityEntitlements(id, loadPluginInSandbox(pluginDir, manifest));
    }
    if (id === 'qqmusic') await verifySearchFallback((clock) => loadPluginInSandbox(pluginDir, manifest, clock));
    if (id === 'migu') await verifyMiguSearch((clock) => loadPluginInSandbox(pluginDir, manifest, clock));
    if (id === 'kugou' || id === 'qqmusic' || id === 'migu') {
      try {
        await verifyVipPlayback(id, () => loadPluginInSandbox(pluginDir, manifest));
        await verifyPlaybackSessions(id, () => loadPluginInSandbox(pluginDir, manifest));
      } catch (err) {
        errors.push(`${id}: VIP 鉴权播放离线测试失败 ${err.message}`);
      }
    }
    if (caps['library@1']) {
      try {
        await verifyLibrarySummary(id, loadPluginInSandbox(pluginDir, manifest));
        if (id === 'netease') await verifyNeteaseLibrary(loadPluginInSandbox(pluginDir, manifest));
      } catch (err) {
        errors.push(`${id}: 歌单摘要离线测试失败 ${err.message}`);
      }
    }
    try {
      await verifyPopularityAndLikes(id, () => loadPluginInSandbox(pluginDir, manifest));
    } catch (err) {
      errors.push(`${id}: 热度/收藏时间/云端喜欢写回离线测试失败 ${err.message}`);
    }
    const declared = (manifest.sources?.[0]?.requires) || [];
    for (const reqCap of declared) {
      if (!caps[reqCap]) {
        errors.push(`${id}: plugin.json 声明了 ${reqCap}，但 main.js 未注册该能力`);
        continue;
      }
      const methods = REQUIRED_CAP_METHODS[reqCap] || [];
      for (const m of methods) {
        if (typeof caps[reqCap][m] !== 'function') {
          errors.push(`${id}: 能力 ${reqCap} 缺少必须实现的方法 ${m}()`);
        }
      }
    }
    for (const regCap of Object.keys(caps)) {
      if (!declared.includes(regCap)) {
        errors.push(`${id}: main.js 注册了 ${regCap}，但未在 plugin.json sources[0].requires 声明`);
      }
    }

    const row = { id, version: manifest.version };
    for (const col of PARITY_COLUMNS) row[col.key] = col.check(caps) ? '✅' : '—';
    matrixRows.push(row);

    if (isLive) {
      const { results, failures } = await runLiveSmoke(id, manifest, caps, loaded.hostDeniedEvents, { allowOverseasSoftFail });
      console.log(`[LIVE:${id} v${manifest.version}] ${results.join(' | ')}`);
      for (const f of failures) errors.push(`[LIVE:${id}] ${f}`);
    }

    const envCookie = process.env[`CODA_TEST_COOKIE_${id.toUpperCase()}`] || authSessions[id]?.credentials?.cookie || '';
    if (isLive && envCookie) {
      const authRes = await runAuthSmoke(id, caps, envCookie).catch((e) => ({ error: e.message }));
      console.log(`[AUTH:${id}]`, JSON.stringify(authRes));
      if (authRes?.error) errors.push(`[AUTH:${id}] ${authRes.error}`);
    }
  }

  console.log('\n=== 全平台功能对标矩阵（基准: netease） ===');
  const header = ['平台', '版本', ...PARITY_COLUMNS.map((c) => c.label)].join(' | ');
  console.log(header);
  console.log(matrixRows.map((r) => [r.id.padEnd(8), ('v' + r.version).padEnd(6), ...PARITY_COLUMNS.map((c) => r[c.key])].join(' | ')).join('\n'));

  if (errors.length > 0) {
    console.error(`\n[FAIL] 扩展校验发现 ${errors.length} 项问题：`);
    for (const e of errors) console.error('  -', e);
    process.exit(1);
  }
  console.log(`\n[OK] 全部 ${dirs.length} 个社区音乐平台扩展静态契约、白名单${isLive ? '与实网接口冒烟' : ''}校验通过！`);
}

main().catch((err) => {
  console.error('[FATAL]', err);
  process.exit(1);
});
