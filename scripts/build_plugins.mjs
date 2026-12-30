// 零外部依赖构建器：将 plugins/* 打包为标准 .codaplugin ZIP 归档、计算 SHA-256 并生成 dist/catalog.json。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const PLUGINS_DIR = path.join(ROOT, 'plugins');
const DIST_DIR = path.join(ROOT, 'dist');
const PACKAGES_DIR = path.join(DIST_DIR, 'packages');
const ICONS_DIR = path.join(DIST_DIR, 'icons');
export const LOCAL_APPLE_DRM_ORIGIN = 'http://127.0.0.1:47900';

// 通用平台目标表：同时提供 <os>-<arch> 目标键（docs/plugin-native-host-spec.md）与
// Rust 目标三元组（Coda-Omni/docs/PLUGIN_PROTOCOL.md §5 nativeAddons）。
export const NATIVE_TARGET_SPECS = {
  'windows-x86_64': {
    triple: 'x86_64-pc-windows-msvc',
    libName: 'itunes_core.dll',
    sourceNames: ['itunes_core.dll', 'coda_apple_core.dll'],
    altSubdirs: ['windows-x86_64', 'win-x64', 'x86_64-pc-windows-msvc', ''],
  },
  'android-arm64-v8a': {
    triple: 'aarch64-linux-android',
    libName: 'libitunes_core.so',
    sourceNames: ['libitunes_core.so', 'libcoda_apple_core.so'],
    altSubdirs: ['android-arm64-v8a', 'arm64-v8a', 'jniLibs/arm64-v8a', 'aarch64-linux-android'],
  },
  'android-armeabi-v7a': {
    triple: 'armv7-linux-androideabi',
    libName: 'libitunes_core.so',
    sourceNames: ['libitunes_core.so', 'libcoda_apple_core.so'],
    altSubdirs: ['android-armeabi-v7a', 'armeabi-v7a', 'jniLibs/armeabi-v7a', 'armv7-linux-androideabi'],
  },
  'android-x86_64': {
    triple: 'x86_64-linux-android',
    libName: 'libitunes_core.so',
    sourceNames: ['libitunes_core.so', 'libcoda_apple_core.so'],
    altSubdirs: ['android-x86_64', 'x86_64', 'jniLibs/x86_64', 'x86_64-linux-android'],
  },
};

/** 扫描指定原生构建目录，收集已存在的目标平台动态库文件路径与字节内容。 */
export function collectNativeTargets(nativeDir) {
  if (!nativeDir || !fs.existsSync(nativeDir)) return {};
  const found = {};
  for (const [targetKey, spec] of Object.entries(NATIVE_TARGET_SPECS)) {
    for (const sub of spec.altSubdirs) {
      let matchedPath = '';
      for (const name of spec.sourceNames) {
        const candidate = sub ? path.join(nativeDir, sub, name) : path.join(nativeDir, name);
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          matchedPath = candidate;
          break;
        }
      }
      if (matchedPath) {
        found[targetKey] = {
          targetKey,
          triple: spec.triple,
          libName: spec.libName,
          relPath: `native/${targetKey}/${spec.libName}`,
          sourcePath: matchedPath,
          data: fs.readFileSync(matchedPath),
        };
        break;
      }
    }
  }
  return found;
}

/** 为指定插件文件集注入单平台或多平台原生动态库，并写入 SHA-256 清单字段。 */
export function attachNativeBinaries(baseFiles, targets, moduleId = 'core') {
  const files = baseFiles.map((f) => ({ name: f.name, data: Buffer.from(f.data) }));
  const meta = files.find((f) => f.name === 'plugin.json');
  if (!meta) throw new Error('缺少 plugin.json');
  const manifest = JSON.parse(meta.data.toString('utf8'));
  const perms = Array.isArray(manifest.permissions) ? [...manifest.permissions] : [];
  for (const perm of ['native', 'native-addon']) {
    if (!perms.includes(perm)) perms.push(perm);
  }
  manifest.permissions = perms;

  const nativeTargets = {};
  const nativeAddons = {};
  for (const target of Object.values(targets)) {
    const sha256 = crypto.createHash('sha256').update(target.data).digest('hex');
    nativeTargets[target.targetKey] = { path: target.relPath, sha256 };
    nativeAddons[target.triple] = { path: target.relPath, sha256 };
    files.push({ name: target.relPath, data: Buffer.from(target.data) });
  }
  manifest.native = {
    abi: 1,
    modules: {
      [moduleId]: {
        targets: nativeTargets,
      },
    },
  };
  manifest.nativeAddons = nativeAddons;
  meta.data = Buffer.from(JSON.stringify(manifest, null, 2) + '\n');
  files.sort((a, b) => a.name.localeCompare(b.name));
  return { files, manifest };
}

/** 按目标平台逐一构建自包含 .codaplugin 变体包，返回 catalog.json variants 索引。 */
export function buildNativePluginVariants(pluginId, baseFiles, targets, options = {}) {
  const entries = Object.values(targets || {});
  if (entries.length === 0) return {};
  const outDir = options.variantsOutDir || path.join(DIST_DIR, 'variants');
  const variantsBaseUrl = String(options.variantsBaseUrl || '').trim().replace(/\/+$/, '');
  const baseUrl = String(options.baseUrl || '').trim().replace(/\/+$/, '');
  fs.mkdirSync(outDir, { recursive: true });

  const variants = {};
  for (const target of entries) {
    const { files } = attachNativeBinaries(baseFiles, { [target.targetKey]: target }, options.moduleId || 'core');
    const zipBuf = buildZipBuffer(files);
    const sha256 = crypto.createHash('sha256').update(zipBuf).digest('hex');
    const pkgName = `${pluginId}-${target.targetKey}.codaplugin`;
    const outPath = path.join(outDir, pkgName);
    fs.writeFileSync(outPath, zipBuf);

    let url;
    if (variantsBaseUrl) {
      url = `${variantsBaseUrl}/${pkgName}`;
    } else if (baseUrl) {
      url = `${baseUrl}/variants/${pkgName}`;
    } else {
      url = `variants/${pkgName}`;
    }
    variants[target.targetKey] = {
      targetTriple: target.triple,
      url,
      sha256,
      sizeBytes: zipBuf.length,
    };
  }
  return variants;
}

export function appleDrmOrigin(raw = process.env.APPLE_DRM_ORIGIN) {
  if (!raw) return '';
  const url = new URL(raw);
  const loopback = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(url.hostname.toLowerCase());
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    ![url.origin, url.origin + '/'].includes(raw) ||
    !(url.protocol === 'https:' || (url.protocol === 'http:' && loopback))
  ) {
    throw new Error('APPLE_DRM_ORIGIN 必须是 HTTPS 来源（本机联调允许回环 HTTP），不含路径、查询、片段或账号');
  }
  return url.origin;
}

// 宿主只执行单个入口，构建和沙盒验证共用同一份目录转换逻辑。
export function bundleMusicPlugin(main, catalog) {
  return Buffer.concat([catalog, Buffer.from('\n'), main]);
}

export function configureMusicPlugin(files, drmOrigin, options = {}) {
  if (drmOrigin === undefined) {
    const configured = process.env.APPLE_DRM_ORIGIN || process.env.PUBLIC_BASE_URL || '';
    if (configured) {
      try {
        drmOrigin = appleDrmOrigin(configured);
      } catch {
        drmOrigin = '';
      }
    } else {
      drmOrigin = '';
    }
  }
  const main = files.find((file) => file.name === 'main.js');
  const meta = files.find((file) => file.name === 'plugin.json');
  const manifest = JSON.parse(meta.data);
  let source = main.data.toString('utf8');
  if (drmOrigin) {
    const cleanDrmOrigin = appleDrmOrigin(drmOrigin);
    const host = new URL(cleanDrmOrigin).hostname;
    if (!manifest.hosts.includes(host)) manifest.hosts.push(host);
    const marker = "const DRM_SERVICE_ORIGIN = '';";
    if (!source.includes(marker)) throw new Error('缺少 Apple Music 整曲解码入口');
    source = source.replace(marker, "const DRM_SERVICE_ORIGIN = '" + cleanDrmOrigin + "';");
  }
  main.data = Buffer.from(source);
  const drmEnabled = Boolean(drmOrigin);
  // 默认静态包面向 Windows bridge-rs / Android 通用 coda.native + coda.media 契约，不要求本机运行 Node.js Hub；
  // 仅在显式传 { nativeHost: false } 且未配置外部 Hub 时才移除静态 VIP 音质声明。
  const nativeHostEnabled = options.nativeHost !== false;
  const vipEnabled = Boolean(drmEnabled || nativeHostEnabled);
  const profile = manifest.sources && manifest.sources[0] && manifest.sources[0].profile;
  if (profile && Array.isArray(profile.qualities)) {
    const vipIds = ['hires', 'lossless', 'aac-256', 'alac'];
    if (vipEnabled) {
      for (const item of profile.qualities) {
        if (item && vipIds.includes(item.id)) {
          item.available = true;
          item.selectable = true;
          delete item.reason;
          if (item.id === 'hires') {
            item.label = '高解析度无损';
            item.badge = 'Hi-Res';
            item.detail = 'ALAC 24-bit / 96–192 kHz';
          } else if (item.id === 'lossless') {
            item.label = '无损';
            item.badge = 'ALAC';
            item.detail = 'ALAC 无损';
          } else if (item.id === 'aac-256') {
            item.label = '高质量';
            item.badge = 'AAC 256';
            item.detail = 'AAC 256 kbps';
          }
        }
      }
    } else {
      profile.qualities = profile.qualities.filter((item) => !item || !vipIds.includes(item.id));
    }
    const available = profile.qualities.filter((item) => item && item.available !== false);
    profile.defaultQuality = vipEnabled ? 'lossless' : 'higher';
    profile.supportsQualitySwitch = Boolean(vipEnabled && available.length > 1);
  }
  if (!vipEnabled) {
    manifest.description = 'Apple Music 官方试听预览、资料库、歌词与评论；未启用本机会员整曲解码。';
    if (Array.isArray(manifest.authBadges)) {
      manifest.authBadges = manifest.authBadges.filter((badge) => !/会员|整曲/.test(String(badge)));
    }
  }
  meta.data = Buffer.from(JSON.stringify(manifest, null, 2) + '\n');
}

export function configureQishuiPlugin(files, drmOrigin = '') {
  const main = files.find((file) => file.name === 'main.js');
  const meta = files.find((file) => file.name === 'plugin.json');
  const manifest = JSON.parse(meta.data);
  let source = main.data.toString('utf8');
  if (drmOrigin) {
    const cleanDrmOrigin = appleDrmOrigin(drmOrigin);
    const host = new URL(cleanDrmOrigin).hostname;
    if (!manifest.hosts.includes(host)) manifest.hosts.push(host);
    const marker = "const DRM_SERVICE_ORIGIN = '';";
    if (!source.includes(marker)) throw new Error('缺少汽水音乐会员解码入口');
    source = source.replace(marker, "const DRM_SERVICE_ORIGIN = '" + cleanDrmOrigin + "';");
  }
  main.data = Buffer.from(source);
  const drmEnabled = Boolean(drmOrigin);
  const profile = manifest.sources && manifest.sources[0] && manifest.sources[0].profile;
  if (profile && Array.isArray(profile.qualities)) {
    if (drmEnabled) {
      for (const item of profile.qualities) {
        if (item && item.id === 'original') {
          item.available = true;
          item.selectable = true;
        }
      }
    } else {
      profile.qualities = profile.qualities.filter((item) => !item || item.id !== 'original');
    }
    profile.defaultQuality = drmEnabled ? 'original' : 'higher';
    profile.supportsQualitySwitch = true;
  }
  if (!drmEnabled) {
    manifest.description = '汽水潮流热歌榜、精选歌单、逐字歌词与听友热评；部署 Hub 后可启用会员原声解码。';
    if (Array.isArray(manifest.authBadges)) {
      manifest.authBadges = manifest.authBadges.filter((badge) => !/会员|原声/.test(String(badge)));
    }
  }
  meta.data = Buffer.from(JSON.stringify(manifest, null, 2) + '\n');
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) >>> 0 : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/** 构造标准无压缩/Deflate ZIP 二进制（完全兼容 Rust zip crate、Java ZipInputStream 与 Swift Compression）。 */
function buildZipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name.replace(/\\/g, '/'), 'utf8');
    const rawBuf = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
    const deflated = zlib.deflateRawSync(rawBuf, { level: 9 });
    const useDeflate = deflated.length < rawBuf.length;
    const compBuf = useDeflate ? deflated : rawBuf;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(rawBuf);

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x5421, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compBuf.length, 18);
    local.writeUInt32LE(rawBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);

    localParts.push(local, compBuf);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x5421, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compBuf.length, 20);
    central.writeUInt32LE(rawBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);

    centralParts.push(central);
    offset += local.length + compBuf.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

function walkFiles(baseDir, relPrefix = '') {
  const results = [];
  for (const item of fs.readdirSync(baseDir, { withFileTypes: true })) {
    if (item.name.startsWith('.')) continue;
    const abs = path.join(baseDir, item.name);
    const rel = relPrefix ? `${relPrefix}/${item.name}` : item.name;
    if (item.isDirectory()) {
      results.push(...walkFiles(abs, rel));
    } else if (item.isFile()) {
      // 避免开发机 Git 换行方式改变未修改插件的归档与摘要。
      const data = /\.(js|json)$/i.test(rel) ? Buffer.from(fs.readFileSync(abs, 'utf8').replace(/\r\n/g, '\n')) : fs.readFileSync(abs);
      results.push({ name: rel, data });
    }
  }
  return results.sort((a, b) => a.name.localeCompare(b.name));
}

function resolveText(raw, fallback = '') {
  if (typeof raw === 'string') return raw;
  if (raw && typeof raw === 'object') {
    return raw['zh-Hans'] || raw.zh || raw.en || Object.values(raw)[0] || fallback;
  }
  return fallback;
}

function parseCliArg(flag) {
  const idx = process.argv.indexOf(flag);
  if (idx >= 0 && process.argv[idx + 1]) {
    return process.argv[idx + 1].trim();
  }
  return '';
}

function parseBaseUrlArg() {
  const cli = parseCliArg('--base-url');
  if (cli) return cli.replace(/\/+$/, '');
  return (process.env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
}

export function buildAllPlugins(baseUrlOverride = '', options = {}) {
  const baseUrl = (baseUrlOverride || parseBaseUrlArg()).replace(/\/+$/, '');
  const env = options.env || process.env;
  const distDir = options.distDir || DIST_DIR;
  const packagesDir = path.join(distDir, 'packages');
  const iconsDir = path.join(distDir, 'icons');
  const nativeDir = options.nativeDir !== undefined
    ? options.nativeDir
    : (parseCliArg('--native-dir') || env.CODA_NATIVE_DIR || '');
  const variantsOutDir = options.variantsOutDir !== undefined
    ? options.variantsOutDir
    : (parseCliArg('--variants-out-dir') || env.CODA_VARIANTS_OUT_DIR || path.join(distDir, 'variants'));
  const variantsBaseUrl = (
    options.variantsBaseUrl !== undefined
      ? options.variantsBaseUrl
      : (parseCliArg('--variants-base-url') || env.CODA_VARIANTS_BASE_URL || '')
  ).trim().replace(/\/+$/, '');
  const nativeTargets = nativeDir ? collectNativeTargets(nativeDir) : {};
  let drmOrigin = '';
  let explicitDrmOrigin = false;
  if (options.appleDrmOrigin !== undefined) {
    drmOrigin = appleDrmOrigin(options.appleDrmOrigin);
    explicitDrmOrigin = true;
  } else if (env.APPLE_DRM_ORIGIN) {
    drmOrigin = appleDrmOrigin(env.APPLE_DRM_ORIGIN);
  } else if (env.PUBLIC_BASE_URL) {
    try {
      drmOrigin = appleDrmOrigin(env.PUBLIC_BASE_URL);
    } catch {
      // 兼容已有 HTTP 静态分发部署，未显式配置 APPLE_DRM_ORIGIN 时不启用整曲解码入口。
      drmOrigin = '';
    }
  }
  fs.mkdirSync(packagesDir, { recursive: true });
  fs.mkdirSync(iconsDir, { recursive: true });

  const dirs = fs
    .readdirSync(PLUGINS_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();

  const existingVariantsById = new Map();
  const existingCatalogPath = path.join(distDir, 'catalog.json');
  if (!nativeDir && fs.existsSync(existingCatalogPath)) {
    try {
      const existingCatalog = JSON.parse(fs.readFileSync(existingCatalogPath, 'utf8'));
      for (const entry of existingCatalog?.plugins || []) {
        if (entry?.id && entry?.variants && typeof entry.variants === 'object') {
          existingVariantsById.set(String(entry.id), {
            version: String(entry.version || ''),
            variants: entry.variants,
          });
        }
      }
    } catch {}
  }

  const catalogItems = [];

  for (const folder of dirs) {
    const pluginDir = path.join(PLUGINS_DIR, folder);
    const manifestPath = path.join(pluginDir, 'plugin.json');
    if (!fs.existsSync(manifestPath)) continue;

    let manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const id = String(manifest.id || folder);
    const files = walkFiles(pluginDir);
    let variants = null;
    if (id === 'itunes') {
      const main = files.find((file) => file.name === 'main.js');
      const catalogIndex = files.findIndex((file) => file.name === 'catalog.js');
      if (catalogIndex < 0) throw new Error('缺少曲目目录模块');
      main.data = bundleMusicPlugin(main.data, files.splice(catalogIndex, 1)[0].data);
      // 默认不写入本机 Node.js Hub 地址（127.0.0.1:47900），双端优先走通用 coda.native + coda.media
      // 加载插件自带原生核心；仅当显式配置 APPLE_DRM_ORIGIN / PUBLIC_BASE_URL 时才启用外部 Hub 回退。
      configureMusicPlugin(files, drmOrigin, { nativeHost: !explicitDrmOrigin || Boolean(drmOrigin) });
      if (Object.keys(nativeTargets).length > 0) {
        variants = buildNativePluginVariants(id, files, nativeTargets, {
          variantsOutDir,
          variantsBaseUrl,
          baseUrl,
          moduleId: 'core',
        });
      }
    }
    if (id === 'qishui') {
      configureQishuiPlugin(files, drmOrigin);
    }
    if (id === 'itunes' || id === 'qishui') {
      const configuredMeta = files.find((file) => file.name === 'plugin.json');
      manifest = JSON.parse(configuredMeta.data.toString('utf8'));
    }
    const zipBuf = buildZipBuffer(files);
    const sha256 = crypto.createHash('sha256').update(zipBuf).digest('hex');

    const pkgName = `${id}.codaplugin`;
    fs.writeFileSync(path.join(packagesDir, pkgName), zipBuf);

    const iconSrc = path.join(pluginDir, 'assets', 'icon.png');
    const hasIcon = fs.existsSync(iconSrc);
    if (hasIcon) {
      fs.copyFileSync(iconSrc, path.join(iconsDir, `${id}.png`));
    }

    const firstSource = Array.isArray(manifest.sources) ? manifest.sources[0] : {};
    const palette = Array.isArray(firstSource?.mark?.palette) ? firstSource.mark.palette : ['#5E9EFF', '#7AB4FF', '#122238', '#0A1320'];
    const relPkgUrl = `packages/${pkgName}`;
    const relIconUrl = hasIcon ? `icons/${id}.png` : '';

    const item = {
      id,
      sourceId: String(firstSource?.id || id),
      name: resolveText(manifest.name, id),
      shortName: resolveText(firstSource?.shortName, resolveText(manifest.name, id)),
      version: String(manifest.version || '1.0.0'),
      author: String(manifest.author || 'Community Contributors'),
      description: resolveText(manifest.description, ''),
      brandColor: String(manifest.brandColor || palette[0] || '#5E9EFF'),
      palette,
      glyph: String(firstSource?.mark?.glyph || id.slice(0, 1).toUpperCase()),
      order: Number.isFinite(Number(manifest.order)) ? Number(manifest.order) : 100,
      overseas: Boolean(manifest.overseas),
      authBadges: Array.isArray(manifest.authBadges) ? manifest.authBadges : [],
      capabilities: Array.isArray(firstSource?.requires) ? firstSource.requires : [],
      profile: firstSource?.profile && typeof firstSource.profile === 'object' ? firstSource.profile : undefined,
      iconUrl: relIconUrl ? (baseUrl ? `${baseUrl}/${relIconUrl}` : relIconUrl) : '',
      url: baseUrl ? `${baseUrl}/${relPkgUrl}` : relPkgUrl,
      sha256,
      sizeBytes: zipBuf.length,
    };
    if (variants && Object.keys(variants).length > 0) {
      item.variants = variants;
    } else if (!nativeDir) {
      const preserved = existingVariantsById.get(id);
      if (preserved && preserved.version === item.version) {
        item.variants = preserved.variants;
      }
    }
    catalogItems.push(item);
  }

  catalogItems.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));

  const catalog = {
    name: '社区音乐平台扩展集',
    version: '1.0.0',
    updatedAt: Date.now(),
    plugins: catalogItems,
  };

  fs.writeFileSync(path.join(distDir, 'catalog.json'), JSON.stringify(catalog, null, 2) + '\n', 'utf8');
  fs.writeFileSync(path.join(distDir, 'index.html'), renderLandingHtml(catalog), 'utf8');
  return catalog;
}

function escapeHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderLandingHtml(catalog) {
  const cards = catalog.plugins
    .map(
      (p) => `
      <article class="card">
        <div class="head">
          <img class="icon" src="${escapeHtml(p.iconUrl)}" alt="${escapeHtml(p.name)}" />
          <div>
            <h3>${escapeHtml(p.name)}</h3>
            <span class="ver">v${escapeHtml(p.version)} · ${(p.sizeBytes / 1024).toFixed(1)} KB</span>
          </div>
        </div>
        <p class="desc">${escapeHtml(p.description)}</p>
        <div class="actions">
          <a class="btn primary" href="${escapeHtml(p.url)}" download>下载 .codaplugin</a>
        </div>
      </article>`
    )
    .join('\n');

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${escapeHtml(catalog.name)}</title>
  <style>
    :root { color-scheme: light dark; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
    body { margin: 0; padding: 32px 20px 64px; background: #0f1115; color: #f3f5f8; }
    .wrap { max-width: 960px; margin: 0 auto; }
    h1 { font-size: 28px; margin: 0 0 8px; }
    .sub { color: #9aa3b2; margin: 0 0 24px; line-height: 1.6; }
    .hero { display: flex; flex-wrap: wrap; gap: 12px; margin-bottom: 28px; }
    .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); gap: 16px; }
    .card { background: #171a21; border: 1px solid rgba(255,255,255,0.08); border-radius: 16px; padding: 18px; display: flex; flex-direction: column; gap: 12px; }
    .head { display: flex; align-items: center; gap: 12px; }
    .icon { width: 42px; height: 42px; border-radius: 11px; object-fit: cover; background: #232732; }
    .card h3 { margin: 0; font-size: 16px; }
    .ver { font-size: 12px; color: #8d96a6; }
    .desc { margin: 0; font-size: 13px; color: #b7c0ce; line-height: 1.5; flex: 1; }
    .btn { display: inline-flex; align-items: center; justify-content: center; padding: 9px 16px; border-radius: 999px; font-size: 13px; font-weight: 600; text-decoration: none; cursor: pointer; border: 1px solid rgba(255,255,255,0.12); color: #f3f5f8; background: #222733; }
    .btn.primary { background: #fa233b; border-color: #fa233b; color: #fff; }
    .note { margin-top: 28px; font-size: 12px; color: #8d96a6; line-height: 1.6; }
  </style>
</head>
<body>
  <div class="wrap">
    <h1>${escapeHtml(catalog.name)}</h1>
    <p class="sub">第三方社区维护的开放 <code>.codaplugin</code> 格式音频扩展集合。所有扩展均在客户端沙盒中运行；启用 Apple Music 会员整曲时，客户端会把授权令牌提交给已配置的 Hub 解码，Hub 不会持久化保存令牌。</p>
    <div class="hero">
      <a id="openApp" class="btn primary" href="#">一键导入到客户端</a>
      <button id="copyUrl" class="btn" type="button">复制目录链接 (catalog.json)</button>
    </div>
    <section class="grid">${cards}</section>
    <p class="note">免责声明：本仓库扩展仅用于学习与技术研究，请遵守各平台用户协议与版权规范。</p>
  </div>
  <script>
    const catalogUrl = new URL('catalog.json', window.location.href).href;
    document.getElementById('openApp').href = 'codaomni://hub?url=' + encodeURIComponent(catalogUrl);
    document.getElementById('copyUrl').addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(catalogUrl); alert('已复制：' + catalogUrl); }
      catch { prompt('请复制以下链接：', catalogUrl); }
    });
  </script>
</body>
</html>
`;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const catalog = buildAllPlugins();
  console.log(`[OK] 已构建 ${catalog.plugins.length} 个 .codaplugin 扩展包至 ${DIST_DIR}`);
  for (const p of catalog.plugins) {
    console.log(`  - ${p.id} (${p.name}) v${p.version} | ${(p.sizeBytes / 1024).toFixed(1)} KB | sha256=${p.sha256.slice(0, 12)}...`);
  }
}
