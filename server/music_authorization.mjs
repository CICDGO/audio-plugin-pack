// 仅在运营方配置后提供授权页和短时开发者令牌，用户令牌通过前端直接回到发起授权的宿主。

import { createPrivateKey, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { musicAuthOrigin } from '../scripts/build_plugins.mjs';

const base64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');

export function createMusicAuthorization(env = process.env) {
  if (!env.MUSICKIT_AUTH_ORIGIN) return null;
  const origin = musicAuthOrigin(env.MUSICKIT_AUTH_ORIGIN);
  const clients = (env.MUSICKIT_WEB_ORIGINS || '').split(',').map((value) => value.trim())
    .filter(Boolean).map(musicAuthOrigin);
  const { MUSICKIT_TEAM_ID: team, MUSICKIT_KEY_ID: kid, MUSICKIT_KEY_FILE: keyFile } = env;
  if (!keyFile || !/^[A-Z0-9]{10}$/.test(team || '') || !/^[A-Z0-9]{10}$/.test(kid || '')) {
    throw new Error('启用授权需要配置 MUSICKIT_TEAM_ID、MUSICKIT_KEY_ID 和 MUSICKIT_KEY_FILE');
  }
  const key = createPrivateKey(readFileSync(keyFile));
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
    throw new Error('MusicKit 密钥格式不正确');
  }
  const page = readFileSync(new URL('./itunes_authorize.html', import.meta.url));
  const script = readFileSync(new URL('./itunes_authorize.js', import.meta.url));
  let grant;

  function configuration() {
    if (grant && grant.expiresAt > Date.now() + 300000) return grant;
    const now = Math.floor(Date.now() / 1000);
    const exp = now + 1800;
    const header = base64({ alg: 'ES256', kid });
    const body = base64({ iss: team, iat: now, exp, origin: [origin] });
    const data = header + '.' + body;
    const signature = sign('sha256', Buffer.from(data), { key, dsaEncoding: 'ieee-p1363' });
    grant = { origin, clients, developerToken: data + '.' + signature.toString('base64url'), expiresAt: exp * 1000 };
    return grant;
  }

  return (req, res, path) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader('Content-Security-Policy', [
      "default-src 'none'", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'",
      "script-src 'self' https://js-cdn.music.apple.com", "style-src 'unsafe-inline'",
      "connect-src 'self' https://*.apple.com https://*.mzstatic.com",
      'frame-src https://*.apple.com', 'img-src data: https://*.apple.com https://*.mzstatic.com',
      "worker-src 'self' blob:",
    ].join('; '));
    if (req.method !== 'GET' || req.url !== path || req.headers.host !== new URL(origin).host) {
      res.writeHead(400).end();
      return;
    }
    if (path === '/auth/itunes/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(page);
    } else if (path === '/auth/itunes/authorize.js') {
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' }).end(script);
    } else if (path === '/auth/itunes/config') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(configuration()));
    } else {
      res.writeHead(404).end();
    }
  };
}
