// Apple Music 会员整曲链路离线校验：构建注入、插件调用、Hub 异步解码、Range 与错误映射。

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import {
  appleDrmOrigin,
  bundleMusicPlugin,
  configureMusicPlugin,
} from './build_plugins.mjs';
import { AppleDrmError, createAppleDrmService } from '../server/apple_music_drm.mjs';
import { createHubServer } from '../server/hub_server.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const read = (relative) => readFileSync(new URL('../' + relative, import.meta.url));
const drmOrigin = 'https://hub.example.test';
const vipToken = 'media-user-token=vip-' + 'a'.repeat(28);
const noVipToken = 'media-user-token=novip-' + 'b'.repeat(24);
const loginFailToken = 'media-user-token=login-' + 'c'.repeat(22);
const workerFailToken = 'media-user-token=fail-worker-' + 'd'.repeat(20);
const rawToken = (value) => value.slice('media-user-token='.length);

function endpoint(handler, path, opts = {}) {
  const reply = { headers: {} };
  handler(
    { url: path, method: 'GET', headers: { host: 'auth.example.test' }, ...opts },
    {
      setHeader(key, value) {
        reply.headers[key] = value;
      },
      writeHead(status, headers) {
        reply.status = status;
        Object.assign(reply.headers, headers || {});
        return { end: (body) => { reply.body = body?.toString?.() ?? body ?? ''; } };
      },
    },
    path,
  );
  return reply;
}

function plugin(code, fetchImpl) {
  let sources = null;
  let fetchCalls = 0;
  const storage = new Map();
  const context = {
    module: { exports: {} },
    URLSearchParams,
    Headers,
    setTimeout,
    clearTimeout,
  };
  vm.runInNewContext(code.toString(), context);
  context.module.exports.activate({
    sources: { register: (source) => { sources = source.capabilities; } },
    net: {
      fetch: async (url, opts) => {
        fetchCalls += 1;
        return fetchImpl(url, opts, fetchCalls);
      },
    },
    storage: {
      get: (key, fallback) => (storage.has(key) ? storage.get(key) : fallback),
      set: (key, value) => storage.set(key, value),
    },
  });
  return {
    caps: sources,
    get fetchCalls() { return fetchCalls; },
  };
}

function response(status, body, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(headers),
    async json() { return body; },
    async text() { return typeof body === 'string' ? body : JSON.stringify(body); },
  };
}

function testOrigins() {
  assert.equal(appleDrmOrigin(''), '');
  assert.equal(appleDrmOrigin('https://hub.example.test'), 'https://hub.example.test');
  assert.equal(appleDrmOrigin('http://127.0.0.1:47900/'), 'http://127.0.0.1:47900');
  assert.equal(appleDrmOrigin('http://localhost:47900'), 'http://localhost:47900');
  for (const bad of [
    'http://hub.example.test',
    'https://user:pass@hub.example.test',
    'https://hub.example.test/path',
    'https://hub.example.test/?x=1',
    'https://hub.example.test/#frag',
    'ftp://hub.example.test',
  ]) {
    assert.throws(() => appleDrmOrigin(bad), /APPLE_DRM_ORIGIN/);
  }
}

async function testPlugin() {
  const baseFiles = ['main.js', 'plugin.json'].map((name) => ({
    name,
    data: read('plugins/itunes/' + name),
  }));
  const files = baseFiles.map((file) => ({ ...file, data: Buffer.from(file.data) }));
  files[0].data = bundleMusicPlugin(files[0].data, read('plugins/itunes/catalog.js'));
  configureMusicPlugin(files, drmOrigin);
  const manifest = JSON.parse(files[1].data);
  assert.ok(manifest.hosts.includes('hub.example.test'));
  assert.ok(!manifest.hosts.includes('api.music.apple.com'));
  assert.ok(files[0].data.toString('utf8').includes("const DRM_SERVICE_ORIGIN = 'https://hub.example.test';"));
  assert.ok(!files[0].data.toString('utf8').includes('MUSIC_AUTH_ORIGIN'));
  const profile = manifest.sources[0].profile;
  assert.equal(profile.defaultQuality, 'aac-256');
  assert.equal(profile.supportsQualitySwitch, true);
  const vipTier = profile.qualities.find((item) => item.id === 'aac-256');
  assert.equal(vipTier.available, true);
  assert.equal(vipTier.selectable, true);

  let hubMode = 'ok';
  let hubCalls = 0;
  let lastHubBody = null;
  const runtime = plugin(files[0].data, async (url, opts) => {
    if (url !== drmOrigin + '/api/itunes/drm/resolve') {
      return response(500, { error: 'unexpected' });
    }
    hubCalls += 1;
    assert.equal(opts.method, 'POST');
    assert.equal(opts.cookies, false);
    assert.equal(opts.headers['Content-Type'], 'application/json');
    lastHubBody = opts.json;
    if (hubMode === 'vip') return response(403, { code: 'vip_required', message: '当前账号没有有效订阅' });
    if (hubMode === 'login') return response(401, { code: 'login_required', message: '授权失效' });
    if (hubMode === 'bad') return response(200, { url: 'file:///tmp/no.m4a' });
    return response(200, {
      url: drmOrigin + '/api/itunes/drm/stream/abcdefghijklmnopqrstuvwxyz012345',
      quality: 'aac-256',
      isTrial: false,
      expiresAt: Date.now() + 60000,
    });
  });
  const caps = runtime.caps;
  const playback = caps['playback.audio@1'];
  const auth = caps['auth@1'];
  assert.equal(auth.webLoginAuthorizeUrl, null);
  assert.equal(auth.webLoginCookie.loginUrl, 'https://music.apple.com/cn/login');
  assert.equal(auth.webLoginCookie.cookieUrl, 'https://music.apple.com/');
  assert.deepEqual(Array.from(auth.webLoginCookie.cookieNames), ['media-user-token']);
  assert.ok(auth.webLoginCookie.allowedOrigins.includes('https://idmsa.apple.com'));
  assert.ok(auth.webLoginCookie.allowedOrigins.includes('https://appleid.apple.com'));
  assert.match(auth.webLoginTokenLabel, /media-user-token/);
  assert.match(auth.webLoginHint, /隔离窗口|自动读取/);
  assert.doesNotMatch(auth.webLoginHint, /F12|控制台|开发者工具|脚本/i);
  assert.match(auth.webLoginUrl, /^https:\/\/music\.apple\.com\//);
  assert.throws(() => auth.restoreSession({ cookie: 'musickit-v1:' + rawToken(vipToken) }), /缺少有效授权/);
  const song = {
    id: '1440857781',
    data: {
      appleCatalogId: '1440857781',
      previewUrl: 'https://audio-ssl.itunes.apple.com/test-preview.m4a',
    },
  };
  const qualities = await playback.getTrackQualities(song);
  assert.equal(qualities.defaultQuality, 'aac-256');
  assert.equal(qualities.supportsQualitySwitch, true);
  assert.equal(qualities.qualities[0].id, 'aac-256');
  assert.equal(qualities.qualities[0].requiresVip, true);
  assert.ok(qualities.qualities.some((item) => item.id === 'alac'));
  assert.ok(qualities.qualities.some((item) => item.id === 'higher'));

  const noLogin = await playback.getAudioSource(song, 'aac-256');
  assert.equal(noLogin.reason, 'login_required');
  assert.equal(runtime.fetchCalls, 0);

  auth.restoreSession({ cookie: vipToken });
  const vip = await playback.getAudioSource(song, 'aac-256');
  assert.equal(vip.isTrial, false);
  assert.equal(vip.quality, 'aac-256');
  assert.match(vip.url, /^https:\/\/hub\.example\.test\/api\/itunes\/drm\/stream\//);
  assert.deepEqual(JSON.parse(JSON.stringify(lastHubBody)), { trackId: '1440857781', mediaUserToken: vipToken.slice('media-user-token='.length), language: 'zh-Hans-CN', quality: 'aac-256' });
  assert.ok(!JSON.stringify(vip).includes(lastHubBody.mediaUserToken));
  const byDefault = await playback.getAudioSource(song);
  assert.equal(byDefault.isTrial, false);

  const trial = await playback.getAudioSource(song, 'higher');
  assert.equal(trial.isTrial, true);
  assert.equal(hubCalls, 2);

  hubMode = 'vip';
  const noVip = await playback.getAudioSource(song, 'aac-256');
  assert.equal(noVip.unavailable, true);
  assert.equal(noVip.reason, 'vip_required');
  hubMode = 'login';
  assert.equal((await playback.getAudioSource(song, 'aac-256')).reason, 'login_required');
  hubMode = 'bad';
  assert.equal((await playback.getAudioSource(song, 'aac-256')).reason, 'network_error');

  const privateSong = { id: 'i.private', data: { previewUrl: '' } };
  const privateQualities = await playback.getTrackQualities(privateSong);
  assert.deepEqual(Array.from(privateQualities.qualities, (item) => item.id), ['higher']);
  assert.equal((await playback.getAudioSource(privateSong, 'aac-256')).reason, 'quality_unsupported');
  assert.equal(runtime.fetchCalls > 0, true);

  const disabledFiles = baseFiles.map((file) => ({ ...file, data: Buffer.from(file.data) }));
  disabledFiles[0].data = bundleMusicPlugin(disabledFiles[0].data, read('plugins/itunes/catalog.js'));
  configureMusicPlugin(disabledFiles, '');
  const disabledManifest = JSON.parse(disabledFiles[1].data);
  assert.equal(disabledManifest.sources[0].profile.defaultQuality, 'higher');
  assert.equal(disabledManifest.sources[0].profile.qualities.find((item) => item.id === 'aac-256'), undefined);
  assert.equal(disabledManifest.sources[0].profile.qualities.find((item) => item.id === 'alac'), undefined);
  assert.match(disabledManifest.description, /部署 Hub 后可启用会员整曲/);
  assert.doesNotMatch(disabledManifest.description, /^使用有效订阅账号/);
  const disabled = plugin(disabledFiles[0].data, async () => assert.fail('未启用整曲时不得调用 Hub'));
  const disabledPlayback = disabled.caps['playback.audio@1'];
  const disabledQualities = await disabledPlayback.getTrackQualities(song);
  assert.deepEqual(Array.from(disabledQualities.qualities, (item) => item.id), ['higher']);
  assert.equal((await disabledPlayback.getAudioSource(song, 'aac-256')).reason, 'quality_unsupported');
  assert.equal((await disabledPlayback.getAudioSource(song, 'higher')).isTrial, true);

  // 新流程只接受 media-user-token，并使用 music.apple.com 的公开网页身份。
  const fakeDeveloperToken = [
    'eyJ0eXAiOiJKV1QiLCJhbGciOiJFUzI1NiIs',
    'eyJ' + 'x'.repeat(36),
    'y'.repeat(40),
  ].join('.');
  const webToken = vipToken.slice('media-user-token='.length);
  let sawWebAccount = false;
  const webRuntime = plugin(files[0].data, async (url, opts) => {
    if (url === drmOrigin + '/api/itunes/drm/resolve') {
      return response(200, { url: drmOrigin + '/api/itunes/drm/stream/abcdefghijklmnopqrstuvwxyz012345', expiresAt: Date.now() + 60000 });
    }
    if (url.startsWith('https://music.apple.com/cn/')) {
      assert.equal(opts.cookies, false);
      return response(200, '<script src="assets/index~test.js"></script>');
    }
    if (url === 'https://music.apple.com/assets/index~test.js') {
      assert.equal(opts.cookies, false);
      return response(200, 'const token="' + fakeDeveloperToken + '";');
    }
    if (url.startsWith('https://amp-api.music.apple.com/v1/me/storefront')) {
      sawWebAccount = true;
      assert.equal(opts.cookies, false);
      assert.equal(opts.headers.Authorization, 'Bearer ' + fakeDeveloperToken);
      assert.equal(opts.headers['Media-User-Token'], webToken);
      assert.equal(opts.headers['Music-User-Token'], undefined);
      return response(200, { data: [{ id: 'us', attributes: { name: 'United States' } }] });
    }
    return response(500, { error: 'unexpected-url:' + url });
  });
  assert.equal(await webRuntime.caps['auth@1'].validate({ cookie: vipToken }), true);
  assert.equal(sawWebAccount, true);
  webRuntime.caps['auth@1'].restoreSession({ cookie: vipToken });
  assert.equal((await webRuntime.caps['playback.audio@1'].getAudioSource(song, 'aac-256')).isTrial, false);
}

async function testHub() {
  const cacheDir = mkdtempSync(join(tmpdir(), 'apple-drm-test-'));
  const sample = Buffer.alloc(4096, 0x5a);
  let workerCalls = 0;
  let accountCalls = 0;
  let lastWorkerInput = null;
  const worker = async (input) => {
    workerCalls += 1;
    lastWorkerInput = { ...input };
    if (input.mediaUserToken === rawToken(loginFailToken)) {
      throw new AppleDrmError('login_required', 'Apple Music 登录已失效');
    }
    if (input.mediaUserToken === rawToken(workerFailToken)) {
      throw new Error('synthetic decoder failure');
    }
    await new Promise((resolve) => setTimeout(resolve, 30));
    writeFileSync(input.outputPath, sample);
    return {
      ok: true,
      outputPath: input.outputPath,
      bytes: sample.length,
      codec: 'aac',
      durationMs: 180000,
      title: 'Demo Song',
      artist: 'Demo Artist',
    };
  };
  const verifyAccount = async (token) => {
    accountCalls += 1;
    if (token === rawToken(vipToken)) return { verified: true, storefront: 'US' };
    if (token === rawToken(noVipToken)) {
      throw new AppleDrmError('vip_required', '当前 Apple Music 账号没有有效的订阅');
    }
    if (token === rawToken(loginFailToken)) {
      throw new AppleDrmError('login_required', 'Apple Music 登录已失效');
    }
    return { verified: true };
  };
  const service = createAppleDrmService({
    env: { ...process.env, PUBLIC_BASE_URL: '' },
    cacheDir,
    runWorker: worker,
    verifyAccount,
    maxActive: 2,
    jobTimeoutMs: 5000,
    streamWaitMs: 5000,
    ttlMs: 60000,
  });
  const server = createHubServer({
    env: { ...process.env, PUBLIC_BASE_URL: '', APPLE_DRM_ORIGIN: '' },
    drmService: service,
    skipBuild: true,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const health = await (await fetch(base + '/health')).json();
    assert.equal(health.appleDrm.enabled, true);
    assert.equal(health.appleDrm.codec, 'aac-256');

    const resolve = async (token, trackId = '1440857781') =>
      fetch(base + '/api/itunes/drm/resolve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ trackId, mediaUserToken: token, language: 'zh-Hans-CN' }),
      });

    const success = await resolve(rawToken(vipToken));
    assert.equal(success.status, 200);
    const result = await success.json();
    assert.equal(result.quality, 'aac-256');
    assert.equal(result.isTrial, false);
    assert.match(result.url, /^http:\/\/127\.0\.0\.1:\d+\/api\/itunes\/drm\/stream\/[A-Za-z0-9_-]+$/);
    assert.equal(workerCalls, 1);
    assert.equal(lastWorkerInput.mediaUserToken, rawToken(vipToken));
    assert.equal(lastWorkerInput.trackId, '1440857781');
    assert.ok(lastWorkerInput.outputPath.startsWith(cacheDir));
    assert.equal(accountCalls, 1);

    const partial = await fetch(result.url, { headers: { Range: 'bytes=100-199' } });
    assert.equal(partial.status, 206);
    assert.equal(partial.headers.get('accept-ranges'), 'bytes');
    assert.equal(partial.headers.get('content-range'), 'bytes 100-199/4096');
    assert.equal(partial.headers.get('content-length'), '100');
    assert.equal(partial.headers.get('access-control-allow-origin'), '*');
    assert.deepEqual(Buffer.from(await partial.arrayBuffer()), sample.subarray(100, 200));

    const suffix = await fetch(result.url, { headers: { Range: 'bytes=-16' } });
    assert.equal(suffix.status, 206);
    assert.equal(suffix.headers.get('content-range'), 'bytes 4080-4095/4096');
    assert.deepEqual(Buffer.from(await suffix.arrayBuffer()), sample.subarray(4080));

    const head = await fetch(result.url, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('content-length'), '4096');
    assert.equal((await head.arrayBuffer()).byteLength, 0);

    const full = await fetch(result.url);
    assert.equal(full.status, 200);
    assert.equal(full.headers.get('content-type'), 'audio/mp4');
    assert.deepEqual(Buffer.from(await full.arrayBuffer()), sample);

    const badRange = await fetch(result.url, { headers: { Range: 'bytes=9000-' } });
    assert.equal(badRange.status, 416);
    assert.equal(badRange.headers.get('content-range'), 'bytes */4096');

    const missing = await fetch(result.url.replace(/stream\/.*$/, 'stream/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'));
    assert.equal(missing.status, 404);
    assert.equal((await missing.json()).error, 'stream_not_found');

    const noVip = await resolve(rawToken(noVipToken));
    assert.equal(noVip.status, 403);
    assert.equal((await noVip.json()).code, 'vip_required');
    const noLogin = await resolve(rawToken(loginFailToken));
    assert.equal(noLogin.status, 401);
    assert.equal((await noLogin.json()).code, 'login_required');

    const badTrack = await resolve(rawToken(vipToken), 'i.private');
    assert.equal(badTrack.status, 404);
    assert.equal((await badTrack.json()).code, 'track_unavailable');

    const failedResolve = await resolve(rawToken(workerFailToken));
    assert.equal(failedResolve.status, 200);
    const failed = await failedResolve.json();
    const failedStream = await fetch(failed.url);
    assert.equal(failedStream.status, 502);
    const failedBody = await failedStream.json();
    assert.equal(failedBody.code, 'decrypt_failed');

    const tooLarge = await fetch(base + '/api/itunes/drm/resolve', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ trackId: '1', mediaUserToken: 'x'.repeat(20 * 1024) }),
    });
    assert.equal(tooLarge.status, 413);
    const wrongMethod = await fetch(base + '/api/itunes/drm/resolve');
    assert.equal(wrongMethod.status, 405);
    assert.equal(wrongMethod.headers.get('allow'), 'POST');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(cacheDir, { recursive: true, force: true });
  }
}

function testPythonSelfTest() {
  const python = process.env.APPLE_DRM_PYTHON || process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
  const result = spawnSync(python, ['server/apple_music_drm.py', '--selftest'], {
    cwd: root,
    encoding: 'utf8',
  });
  assert.equal(
    result.status,
    0,
    `Apple DRM Python 自检失败：${result.error?.message || result.stderr || result.stdout}`,
  );
  assert.match(result.stdout, /Apple DRM worker self-test passed/);
}

testOrigins();
await testPlugin();
await testHub();
testPythonSelfTest();
console.log('[OK] Apple Music 会员整曲插件、Hub 异步解码、Range 流与错误映射离线验证通过');
