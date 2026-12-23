// Coda-Omni-Hub 轻量独立插件分发 HTTP 后端（零外部依赖）：提供扩展目录、图标与 .codaplugin 包下载及校验和。

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMusicAuthorization } from './music_authorization.mjs';
import { buildAllPlugins } from '../scripts/build_plugins.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const DIST_DIR = path.join(ROOT, 'dist');
const PACKAGES_DIR = path.join(DIST_DIR, 'packages');
const ICONS_DIR = path.join(DIST_DIR, 'icons');

const HOST = process.env.HOST || '0.0.0.0';
const PORT = Number(process.env.PORT || 47900);
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');

function ensureBuilt() {
  if (!fs.existsSync(path.join(DIST_DIR, 'catalog.json'))) {
    buildAllPlugins();
  }
}

function readCatalogForBase(baseUrl) {
  ensureBuilt();
  const raw = JSON.parse(fs.readFileSync(path.join(DIST_DIR, 'catalog.json'), 'utf8'));
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const plugins = (raw.plugins || []).map((item) => {
    const pkgPath = String(item.url || `packages/${item.id}.codaplugin`);
    const iconPath = String(item.iconUrl || '');
    return {
      ...item,
      url: /^https?:\/\//i.test(pkgPath) ? pkgPath : `${cleanBase}/${pkgPath.replace(/^\/+/, '')}`,
      iconUrl: iconPath
        ? /^https?:\/\//i.test(iconPath)
          ? iconPath
          : `${cleanBase}/${iconPath.replace(/^\/+/, '')}`
        : '',
    };
  });
  return { ...raw, plugins };
}

function resolveRequestBaseUrl(req) {
  if (PUBLIC_BASE_URL) return PUBLIC_BASE_URL;
  const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim() || 'http';
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || `127.0.0.1:${PORT}`).split(',')[0].trim();
  return `${proto}://${host}`;
}

function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', '*');
}

function sendJson(res, status, payload) {
  setCors(res);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-cache',
  });
  res.end(JSON.stringify(payload, null, 2));
}

function sendStaticFile(res, filePath, contentType, cacheControl) {
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    sendJson(res, 404, { error: '请求的资源不存在' });
    return;
  }
  const data = fs.readFileSync(filePath);
  setCors(res);
  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': data.length,
    'Cache-Control': cacheControl,
  });
  res.end(data);
}

export function createHubServer() {
  const authorization = createMusicAuthorization();
  // 重新生成部署目录，撤销配置后也不能留下旧的授权域名。
  buildAllPlugins();
  return http.createServer((req, res) => {
    if (req.method === 'OPTIONS') {
      setCors(res);
      res.writeHead(204);
      res.end();
      return;
    }

    const urlObj = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    const pathname = urlObj.pathname;
    if (authorization && pathname.startsWith('/auth/itunes/')) {
      authorization(req, res, pathname);
      return;
    }

    if (pathname === '/health' || pathname === '/api/health') {
      const cat = readCatalogForBase(resolveRequestBaseUrl(req));
      sendJson(res, 200, {
        ok: true,
        name: 'Coda-Omni-Hub',
        version: cat.version || '1.0.0',
        pluginCount: cat.plugins.length,
        catalogUrl: `${resolveRequestBaseUrl(req)}/catalog.json`,
      });
      return;
    }

    if (pathname === '/' || pathname === '/catalog.json' || pathname === '/api/v1/catalog') {
      const cat = readCatalogForBase(resolveRequestBaseUrl(req));
      sendJson(res, 200, cat);
      return;
    }

    const pkgMatch = /^\/packages\/([a-z0-9._-]+\.codaplugin)$/i.exec(pathname);
    if (pkgMatch) {
      const safeName = path.basename(pkgMatch[1]);
      sendStaticFile(res, path.join(PACKAGES_DIR, safeName), 'application/zip', 'public, max-age=300');
      return;
    }

    const iconMatch = /^\/icons\/([a-z0-9._-]+\.png)$/i.exec(pathname);
    if (iconMatch) {
      const safeName = path.basename(iconMatch[1]);
      sendStaticFile(res, path.join(ICONS_DIR, safeName), 'image/png', 'public, max-age=86400');
      return;
    }

    sendJson(res, 404, { error: `接口不存在: ${pathname}` });
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const server = createHubServer();
  server.listen(PORT, HOST, () => {
    console.log(`[Coda-Omni-Hub] 插件分发后端已启动: http://${HOST === '0.0.0.0' ? '127.0.0.1' : HOST}:${PORT}/catalog.json`);
  });
}
