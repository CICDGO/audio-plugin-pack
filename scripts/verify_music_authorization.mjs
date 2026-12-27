// 离线贯通授权页、一次性回传与插件资料库请求，仅使用临时测试密钥、模拟 SDK 和虚构账号。

import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { bundleMusicPlugin, configureMusicPlugin, musicAuthOrigin } from './build_plugins.mjs';
import { createMusicAuthorization } from '../server/music_authorization.mjs';

const origin = 'https://auth.example.test';
const client = 'https://player.example.test';
const state = '1a'.repeat(16);
const userToken = 'test-authorization+only/123=';
const credential = 'musickit-v1:' + userToken;
const read = (path) => readFileSync(new URL('../' + path, import.meta.url));
const files = ['main.js', 'plugin.json'].map((name) => ({ name, data: read('plugins/itunes/' + name) }));

files[0].data = bundleMusicPlugin(files[0].data, read('plugins/itunes/catalog.js'));

function plugin(code, fetch) {
  let auth;
  const context = { module: { exports: {} } };
  vm.runInNewContext(code.toString(), context);
  context.module.exports.activate({
    sources: { register: (source) => { auth = source.capabilities; } },
    net: { fetch },
  });
  return auth;
}

function endpoint(handler, path, opts = {}) {
  const reply = { headers: {} };
  handler({ url: path, method: 'GET', headers: { host: 'auth.example.test' }, ...opts }, {
    setHeader(key, value) { reply.headers[key] = value; },
    writeHead(status, headers) {
      reply.status = status;
      Object.assign(reply.headers, headers);
      return { end: (body) => { reply.body = body?.toString(); } };
    },
  }, path);
  return reply;
}

function testServer() {
  assert.equal(createMusicAuthorization({}), null);
  for (const url of ['http://auth.example.test', origin + '?query', origin + '/foo', 'https://admin@auth.example.test']) {
    assert.throws(() => musicAuthOrigin(url));
  }
  assert.throws(() => createMusicAuthorization({ MUSICKIT_AUTH_ORIGIN: origin }));
  const dir = mkdtempSync(join(tmpdir(), 'plugin-auth-'));
  const keyFile = join(dir, 'test-key.p8');
  try {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    writeFileSync(keyFile, privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 });
    const handler = createMusicAuthorization({
      MUSICKIT_AUTH_ORIGIN: origin, MUSICKIT_WEB_ORIGINS: client, MUSICKIT_KEY_ID: '0000000000',
      MUSICKIT_TEAM_ID: 'AAAAAAAAAA', MUSICKIT_KEY_FILE: keyFile,
    });
    const path = '/auth/itunes/config';
    for (const opts of [{ method: 'POST' }, { headers: { host: 'other.example.test' } }, { url: path + '?state=bad' }]) {
      assert.equal(endpoint(handler, path, opts).status, 400);
    }
    const response = endpoint(handler, path);
    assert.equal(response.status, 200);
    assert.equal(response.headers['Cache-Control'], 'no-store');
    assert.equal(response.headers['Access-Control-Allow-Origin'], undefined);
    const config = JSON.parse(response.body);
    const [a, b, signature] = config.developerToken.split('.');
    const payload = JSON.parse(Buffer.from(b, 'base64url'));
    assert.deepEqual(payload.origin, [origin]);
    assert.equal(payload.exp - payload.iat, 1800);
    assert.equal(payload.exp * 1000, config.expiresAt);
    assert.ok(verify('sha256', Buffer.from(a + '.' + b), { key: publicKey, dsaEncoding: 'ieee-p1363' },
      Buffer.from(signature, 'base64url')));
    const page = endpoint(handler, '/auth/itunes/');
    assert.match(page.headers['Content-Security-Policy'], /frame-ancestors 'none'/);
    assert.doesNotMatch(page.body, /<input|<form|password|PRIVATE KEY/i);
    assert.match(page.body, /src="authorize.js"/);
    return { config, script: endpoint(handler, '/auth/itunes/authorize.js').body };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function open({ config, script }, fragment, authorize = async () => userToken) {
  const result = { messages: [], redirects: [], grant: { disabled: true }, cancel: { disabled: true }, notice: {} };
  const web = fragment.includes('client=web');
  const window = { opener: web ? { postMessage: (...args) => result.messages.push(args) } : null };
  window.top = window;
  let ready;
  const context = {
    window, URLSearchParams,
    location: { hash: '#' + fragment, origin, pathname: '/auth/itunes/', replace: (url) => result.redirects.push(url) },
    history: { replaceState: (_data, _title, url) => { assert.equal(url, '/auth/itunes/'); result.cleared = true; } },
    document: {
      getElementById: (id) => result[id], createElement: () => ({}),
      addEventListener: (event, callback) => { if (event === 'musickitloaded') ready = callback; },
      head: { appendChild: (node) => {
        assert.ok(result.cleared);
        assert.equal(node.src, 'https://js-cdn.music.apple.com/musickit/v3/musickit.js');
        ready();
      } },
    },
    setTimeout: (fn) => { result.expire = fn; },
    fetch: async (url, init) => {
      assert.equal(url, './config');
      assert.equal(init.credentials, 'omit');
      return { ok: true, json: async () => config };
    },
    MusicKit: {
      configure: async (options) => assert.equal(options.developerToken, config.developerToken),
      getInstance: () => ({ authorize }),
    },
  };
  vm.runInNewContext(script, context);
  await new Promise((resolve) => setImmediate(resolve));
  return result;
}

const page = testServer();
const native = 'state=' + state + '&client=native';
const web = 'state=' + state + '&client=web&origin=' + encodeURIComponent(client);
const session = await open(page, native);
assert.equal(session.grant.disabled, false);
await session.grant.onclick();
await session.grant.onclick();
assert.equal(session.redirects.length, 1);
const redirect = new URL(session.redirects[0]);
assert.equal(redirect.protocol + '//' + redirect.host + redirect.pathname + redirect.search, 'codaomni-auth://complete');
const fields = new URLSearchParams(redirect.hash.slice(1));
assert.equal(fields.get('state'), state);
assert.equal(fields.get('credential'), credential);
const browser = await open(page, web);
await browser.grant.onclick();
assert.deepEqual(JSON.parse(JSON.stringify(browser.messages)), [[{ type: 'codaomni-auth', state, credential }, client]]);
for (const invalid of [web + 'x', native + '&state=' + state, native + '&redirect_uri=bad', 'client=native']) {
  const invalidGrant = await open(page, invalid);
  assert.equal(invalidGrant.grant.disabled, true);
  assert.equal(invalidGrant.grant.onclick, undefined);
}
const cancelled = await open(page, native);
cancelled.cancel.onclick();
assert.ok(cancelled.redirects[0].endsWith('&error=cancelled'));
const denied = await open(page, native, async () => { throw new Error('denied'); });
await denied.grant.onclick();
assert.equal(denied.redirects.length, 0);
assert.equal(denied.grant.disabled, false);
const late = await open(page, native);
const pending = late.grant.onclick();
late.expire();
await pending;
assert.equal(late.redirects.length, 0);

const disabled = plugin(files[0].data, () => assert.fail('未配置时不得发送新版授权结果'));
assert.equal(disabled['auth@1'].webLoginAuthorizeUrl, null);
assert.doesNotMatch(disabled['auth@1'].webLoginHint, /F12|控制台/);
await assert.rejects(disabled['auth@1'].validate({ cookie: credential }));
configureMusicPlugin(files, origin);
assert.ok(JSON.parse(files[1].data).hosts.includes('auth.example.test'));
assert.ok(!files[0].data.includes(page.config.developerToken));
let requests = 0;
let refresh = true;
let unauthorized = false;
const caps = plugin(files[0].data, async (url, opts) => {
  assert.equal(opts.cookies, false);
  if (url === origin + '/auth/itunes/config') {
    requests++;
    assert.equal(opts.headers, undefined);
    return { ok: true, json: async () => page.config };
  }
  assert.equal(new URL(url).origin, 'https://api.music.apple.com');
  assert.equal(opts.headers['Music-User-Token'], userToken);
  assert.equal(opts.headers.Authorization, 'Bearer ' + page.config.developerToken);
  if (refresh) { refresh = false; return { ok: false, status: 401 }; }
  if (unauthorized) return { ok: false, status: 403 };
  const rows = url.includes('/storefront') ? [{ id: 'cn', attributes: { name: '中国' } }]
    : [{ id: 'p.demo', attributes: { name: '离线歌单' } }];
  return { ok: true, json: async () => ({ data: rows }) };
});
const auth = caps['auth@1'];
assert.equal(auth.webLoginAuthorizeUrl, origin + '/auth/itunes/');
assert.equal(await auth.validate({ cookie: fields.get('credential') }), true);
auth.restoreSession({ cookie: credential });
assert.equal((await auth.getProfile()).storefront, 'cn');
assert.equal((await caps['library@1'].getUserPlaylists())[0].name, '离线歌单');
assert.equal(requests, 2);
unauthorized = true;
await assert.rejects(auth.validate({ cookie: credential }));
auth.logout();
assert.equal((await caps['library@1'].getUserPlaylists()).length, 0);
console.log('[OK] MusicKit 授权页、临时开发者签名、客户端回调、插件校验与歌单同步离线验证通过');

// 搜索、资料库和试听均在实际插件沙盒中调用，账号区域变化后不能沿用旧目录。
async function verifySubscriptionPlayer() {
  const manifest = JSON.parse(files[1].data);
  const player = manifest.sources[0].profile.playback.webPlayer;
  assert.ok(manifest.permissions.includes('ui.web'));
  for (const address of [player.embedOrigin, player.openOrigin]) {
    assert.ok(manifest.hosts.includes(new URL(address).hostname));
  }
  const previewUrl = 'https://audio-ssl.itunes.apple.com/test.m4a';
  let region = 'jp';
  let profiles = 0;
  const response = (body) => ({ ok: true, json: async () => body });
  const runtime = plugin(files[0].data, async (url, opts) => {
    assert.equal(opts.cookies, false);
    const target = new URL(url);
    if (target.origin === origin) return response(page.config);
    if (target.hostname === 'itunes.apple.com') {
      assert.equal(opts.headers, undefined);
      assert.equal(target.searchParams.get('country'), 'HK');
      return response({ results: [{ trackId: 12, collectionId: 34, trackName: '公开曲目', previewUrl }] });
    }
    assert.equal(target.hostname, 'api.music.apple.com');
    if (target.pathname === '/v1/me/storefront') {
      profiles++;
      return response({ data: [{ id: region }] });
    }
    if (target.pathname === '/v1/me/library/songs') {
      return response({ data: [
        { id: 'i.private', attributes: { name: '资料库曲目', playParams: { catalogId: '12' } } },
        { id: 'i.local', attributes: { name: '私人上传' } },
      ] });
    }
    assert.equal(target.pathname, '/v1/catalog/' + region + '/search');
    return response({ results: { songs: { data: [{
      id: '12', type: 'songs', attributes: {
        name: '无试听曲目', url: 'https://music.apple.com/' + region + '/album/test/34?i=12&tracking=discard',
      },
    }] } } });
  });
  const search = async () => (await runtime['search@1'].searchSongs('曲目', 5)).items[0];
  const login = runtime['auth@1'];
  const guest = await search();
  assert.equal(guest.data.webPlayerPath, '/cn/album/34?i=12');
  const trial = await runtime['playback.audio@1'].getAudioSource(guest);
  assert.equal(trial.url, previewUrl);
  assert.equal(trial.isTrial, true);
  login.restoreSession({ cookie: credential });
  const [song, library] = await Promise.all([search(), runtime['library@1'].getLikedSongs()]);
  assert.equal(profiles, 1);
  assert.equal(song.data.webPlayerPath, '/jp/album/34?i=12');
  assert.equal(song.data.previewUrl, '');
  assert.equal(library[0].data.webPlayerPath, '/jp/song/12');
  assert.equal(library[1].data.webPlayerPath, undefined);
  assert.equal((await runtime['playback.audio@1'].getAudioSource(library[1])).reason, 'unavailable');
  assert.ok(!JSON.stringify([song, library]).includes(userToken));
  assert.equal((await runtime['playback.audio@1'].getAudioSource(guest)).isTrial, true);
  region = 'us';
  login.restoreSession({ cookie: credential + '2' });
  assert.equal((await search()).data.webPlayerPath, '/us/album/34?i=12');
  assert.equal(profiles, 2);
  login.logout();
  assert.equal((await search()).data.webPlayerPath, '/cn/album/34?i=12');
}

await verifySubscriptionPlayer();
console.log('[OK] 订阅播放入口、目录区域、账号切换、无试听曲目和私人上传隔离验证通过');
