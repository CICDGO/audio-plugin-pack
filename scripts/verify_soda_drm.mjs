// 汽水音乐会员原声链路离线校验：构建注入、插件调用、Hub 异步解密与 Range 流。

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { configureQishuiPlugin } from './build_plugins.mjs';
import { AppleDrmError } from '../server/apple_music_drm.mjs';
import { createSodaDrmService } from '../server/soda_music_drm.mjs';
import { createHubServer } from '../server/hub_server.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const read = (relative) => readFileSync(new URL('../' + relative, import.meta.url));
const drmOrigin = 'https://hub.example.test';

function response(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(),
    async json() { return body; },
    async text() { return typeof body === 'string' ? body : JSON.stringify(body); },
  };
}

function loadQishui(code, fetchImpl) {
  let caps = null;
  let fetchCalls = 0;
  const context = { module: { exports: {} }, URLSearchParams, Headers, setTimeout, clearTimeout };
  vm.runInNewContext(code.toString(), context);
  context.module.exports.activate({
    sources: { register: (source) => { caps = source.capabilities; } },
    net: { fetch: async (url, opts) => { fetchCalls += 1; return fetchImpl(url, opts, fetchCalls); } },
    storage: { get: (_k, d) => d, set: () => {} },
  });
  return { caps, get fetchCalls() { return fetchCalls; } };
}

async function testPlugin() {
  const baseFiles = ['main.js', 'plugin.json'].map((name) => ({
    name,
    data: read('plugins/qishui/' + name),
  }));
  const files = baseFiles.map((file) => ({ ...file, data: Buffer.from(file.data) }));
  configureQishuiPlugin(files, drmOrigin);
  const manifest = JSON.parse(files[1].data);
  assert.ok(manifest.hosts.includes('hub.example.test'));
  assert.ok(files[0].data.toString('utf8').includes("const DRM_SERVICE_ORIGIN = 'https://hub.example.test';"));
  const profile = manifest.sources[0].profile;
  assert.equal(profile.defaultQuality, 'original');
  assert.equal(profile.qualities.find((item) => item.id === 'original').available, true);

  let hubMode = 'ok';
  let lastBody = null;
  const runtime = loadQishui(files[0].data, async (url, opts) => {
    if (url === drmOrigin + '/api/qishui/drm/resolve') {
      assert.equal(opts.method, 'POST');
      assert.equal(opts.cookies, false);
      assert.equal(opts.headers['Content-Type'], 'application/json');
      lastBody = opts.json;
      if (hubMode === 'vip') return response(403, { code: 'vip_required', message: '当前账号没有会员' });
      if (hubMode === 'login') return response(401, { code: 'login_required', message: '登录失效' });
      return response(200, {
        url: drmOrigin + '/api/qishui/drm/stream/abcdefghijklmnopqrstuvwxyz012345',
        quality: 'original',
        isTrial: false,
        expiresAt: Date.now() + 60000,
      });
    }
    if (url.startsWith('https://beta-luna.douyin.com/luna/h5/seo_track')) {
      return response(200, { track_player: { url_player_info: 'https://vod.example/player.json' } });
    }
    if (url === 'https://vod.example/player.json') {
      return response(200, {
        Result: { Data: { PlayInfoList: [{ MainPlayUrl: 'https://cdn.example/preview.m4a', Bitrate: 128000, Duration: 30 }] } },
      });
    }
    return response(500, { error: 'unexpected-url:' + url });
  });
  const playback = runtime.caps['playback.audio@1'];
  const auth = runtime.caps['auth@1'];
  const song = { id: '123456789', durationMs: 180000 };
  const qualities = await playback.getTrackQualities(song);
  assert.equal(qualities.defaultQuality, 'higher');
  assert.equal(qualities.qualities[0].selectable, false);
  assert.equal(qualities.qualities[0].id, 'original');
  assert.equal(qualities.qualities[0].requiresVip, true);
  assert.equal(qualities.qualities[1].id, 'higher');

  const noLogin = await playback.getAudioSource(song, 'original');
  assert.equal(noLogin.reason, 'login_required');
  assert.equal(runtime.fetchCalls, 0);

  auth.restoreSession({ cookie: 'sid=test-cookie; iid=123' });
  assert.equal((await playback.getTrackQualities(song)).defaultQuality, 'original');
  const vip = await playback.getAudioSource(song, 'original');
  assert.equal(vip.isTrial, false);
  assert.equal(vip.quality, 'original');
  assert.match(vip.url, /\/api\/qishui\/drm\/stream\//);
  assert.equal(lastBody.trackId, '123456789');
  assert.equal(lastBody.auth, 'sid=test-cookie; iid=123');
  assert.equal(lastBody.expectedDurationMs, 180000);
  assert.ok(!JSON.stringify(vip).includes('sid=test-cookie'));

  const preview = await playback.getAudioSource(song, 'higher');
  assert.equal(preview.isTrial, true);
  assert.equal(preview.url, 'https://cdn.example/preview.m4a');

  hubMode = 'vip';
  assert.equal((await playback.getAudioSource(song, 'original')).reason, 'vip_required');
  hubMode = 'login';
  assert.equal((await playback.getAudioSource(song, 'original')).reason, 'login_required');

  const disabled = baseFiles.map((file) => ({ ...file, data: Buffer.from(file.data) }));
  configureQishuiPlugin(disabled, '');
  const disabledManifest = JSON.parse(disabled[1].data);
  assert.equal(disabledManifest.sources[0].profile.defaultQuality, 'higher');
  assert.equal(disabledManifest.sources[0].profile.qualities.find((item) => item.id === 'original'), undefined);
  assert.match(disabledManifest.description, /部署 Hub 后可启用会员原声/);
  const disabledRuntime = loadQishui(disabled[0].data, async () => assert.fail('未启用时不得请求 Hub'));
  disabledRuntime.caps['auth@1'].restoreSession({ cookie: 'sid=test' });
  assert.equal((await disabledRuntime.caps['playback.audio@1'].getAudioSource(song, 'original')).reason, 'quality_unsupported');
  assert.deepEqual(
    Array.from((await disabledRuntime.caps['playback.audio@1'].getTrackQualities(song)).qualities, (item) => item.id),
    ['higher', 'standard'],
  );
  // 公开直链拉取遇网络异常或 HTTP 4xx/5xx 返回结构化 network_error，不抛未捕获异常也不误报 copyright_restricted。
  const netErrRuntime = loadQishui(disabled[0].data, async () => { throw new Error('ECONNRESET'); });
  const netErrRes = await netErrRuntime.caps['playback.audio@1'].getAudioSource(song, 'higher');
  assert.equal(netErrRes.unavailable, true);
  assert.equal(netErrRes.reason, 'network_error');
  const http503Runtime = loadQishui(disabled[0].data, async () => response(503, { error: 'service_unavailable' }));
  const http503Res = await http503Runtime.caps['playback.audio@1'].getAudioSource(song, 'higher');
  assert.equal(http503Res.unavailable, true);
  assert.equal(http503Res.reason, 'network_error');
  const vod502Runtime = loadQishui(disabled[0].data, async (url) => {
    if (url.includes('seo_track')) return response(200, { track_player: { url_player_info: 'https://vod.example/p.json' } });
    return response(502, { error: 'bad_gateway' });
  });
  const vod502Res = await vod502Runtime.caps['playback.audio@1'].getAudioSource(song, 'higher');
  assert.equal(vod502Res.unavailable, true);
  assert.equal(vod502Res.reason, 'network_error');
}

async function testHub() {
  const cacheDir = mkdtempSync(join(tmpdir(), 'soda-drm-test-'));
  const sample = Buffer.alloc(4096, 0x42);
  let workerCalls = 0;
  const worker = async (input) => {
    workerCalls += 1;
    if (input.auth.includes('novip')) throw new AppleDrmError('vip_required', '当前汽水音乐账号没有会员');
    if (input.auth.includes('badlogin')) throw new AppleDrmError('login_required', '登录失效');
    writeFileSync(input.outputPath, sample);
    return {
      ok: true,
      outputPath: input.outputPath,
      bytes: sample.length,
      mime: 'audio/mpeg',
      ext: 'mp3',
      isTrial: false,
      durationMs: 180000,
    };
  };
  const service = createSodaDrmService({
    env: { ...process.env, QISHUI_DRM_CACHE_DIR: cacheDir },
    cacheDir,
    runWorker: worker,
    maxActive: 4,
    jobTimeoutMs: 5000,
    streamWaitMs: 5000,
    ttlMs: 60000,
  });
  const server = createHubServer({
    env: { ...process.env, PUBLIC_BASE_URL: '', APPLE_DRM_ORIGIN: '', QISHUI_DRM_CACHE_DIR: cacheDir },
    drmService: null,
    sodaDrmService: service,
    skipBuild: true,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const resolve = (trackId, auth) => fetch(base + '/api/qishui/drm/resolve', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ trackId, auth, expectedDurationMs: 180000 }),
  });
  try {
    const health = await (await fetch(base + '/health')).json();
    assert.equal(health.qishuiDrm.enabled, true);
    const ok = await resolve('123456789', 'sid=member-cookie');
    assert.equal(ok.status, 200);
    const result = await ok.json();
    assert.equal(result.quality, 'original');
    assert.match(result.url, /\/api\/qishui\/drm\/stream\/[A-Za-z0-9_-]+$/);
    assert.equal(workerCalls, 1);

    const partial = await fetch(result.url, { headers: { Range: 'bytes=10-19' } });
    assert.equal(partial.status, 206);
    assert.equal(partial.headers.get('content-type'), 'audio/mpeg');
    assert.equal(partial.headers.get('content-range'), 'bytes 10-19/4096');
    assert.deepEqual(Buffer.from(await partial.arrayBuffer()), sample.subarray(10, 20));
    const full = await fetch(result.url);
    assert.equal(full.status, 200);
    assert.deepEqual(Buffer.from(await full.arrayBuffer()), sample);
    const head = await fetch(result.url, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('content-length'), '4096');

    const noVip = await resolve('123456789', 'sid=novip-cookie');
    assert.equal(noVip.status, 403);
    assert.equal((await noVip.json()).code, 'vip_required');
    const badLogin = await resolve('123456789', 'sid=badlogin-cookie');
    assert.equal(badLogin.status, 401);
    assert.equal((await badLogin.json()).code, 'login_required');
    const noAuth = await resolve('123456789', '');
    assert.equal(noAuth.status, 401);
    const badTrack = await resolve('i.private', 'sid=member-cookie');
    assert.equal(badTrack.status, 404);
    const wrongMethod = await fetch(base + '/api/qishui/drm/resolve');
    assert.equal(wrongMethod.status, 405);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(cacheDir, { recursive: true, force: true });
  }
}

function testPythonSelfTest() {
  const python = process.env.QISHUI_DRM_PYTHON || process.env.APPLE_DRM_PYTHON || process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
  const result = spawnSync(python, ['server/soda_music_drm.py', '--selftest'], { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 0, `Soda Python 自检失败：${result.error?.message || result.stderr || result.stdout}`);
  assert.match(result.stdout, /Soda worker self-test passed/);
}

await testPlugin();
await testHub();
testPythonSelfTest();
console.log('[OK] 汽水音乐会员原声插件、Hub Spade 解码与 Range 流离线验证通过');
