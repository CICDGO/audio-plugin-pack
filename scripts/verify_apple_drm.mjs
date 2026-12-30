// Apple Music 会员整曲链路离线校验：构建注入、插件调用、Hub 异步解码、Range 与错误映射。

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import zlib from 'node:zlib';
import {
  LOCAL_APPLE_DRM_ORIGIN,
  appleDrmOrigin,
  buildAllPlugins,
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

function plugin(code, fetchImpl, extraHost = {}) {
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
    ...extraHost,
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
  assert.equal(LOCAL_APPLE_DRM_ORIGIN, 'http://127.0.0.1:47900');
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
  assert.equal(profile.defaultQuality, 'lossless');
  assert.equal(profile.supportsQualitySwitch, true);
  assert.deepEqual(Array.from(profile.qualities, (item) => item.id), ['hires', 'lossless', 'aac-256', 'higher']);
  const hiresTier = profile.qualities.find((item) => item.id === 'hires');
  assert.equal(hiresTier.label, '高解析度无损');
  assert.equal(hiresTier.badge, 'Hi-Res');
  const vipTier = profile.qualities.find((item) => item.id === 'lossless');
  assert.equal(vipTier.available, true);
  assert.equal(vipTier.selectable, true);
  assert.equal(vipTier.label, '无损');
  assert.equal(vipTier.badge, 'ALAC');
  assert.match(vipTier.detail, /ALAC 无损/);
  const hqTier = profile.qualities.find((item) => item.id === 'aac-256');
  assert.equal(hqTier.available, true);
  assert.equal(hqTier.selectable, true);
  assert.equal(hqTier.label, '高质量');
  assert.equal(hqTier.badge, 'AAC 256');
  assert.doesNotMatch(JSON.stringify(profile.qualities), /Store|暂不可用|wrapper/i);
  const previewTier = profile.qualities.find((item) => item.id === 'higher');
  assert.equal(previewTier.label, '试听');

  let hubMode = 'ok';
  let nativeGateway = 'paused';
  let hubCalls = 0;
  let lastHubBody = null;
  const runtime = plugin(files[0].data, async (url, opts) => {
    if (url === drmOrigin + '/api/itunes/drm/status') {
      if (nativeGateway === 'offline') {
        throw new Error('ECONNREFUSED');
      }
      return response(200, {
        alacPaused: nativeGateway === 'paused',
        alacPausedReason: nativeGateway === 'paused' ? 'ALAC 无损暂不可用，请使用会员 AAC 256K' : '',
        native: {
          available: nativeGateway !== 'unavailable',
          liveVerified: nativeGateway === 'loggedIn',
        },
        account: { loggedIn: nativeGateway === 'loggedIn' || nativeGateway === 'loggedInUnverified' },
      });
    }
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
    if (lastHubBody && lastHubBody.quality === 'alac') {
      return response(200, {
        url: drmOrigin + '/api/itunes/drm/stream/alacdefghijklmnopqrstuvwxyz012345',
        quality: 'alac',
        isTrial: false,
        expiresAt: Date.now() + 60000,
      });
    }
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
  // v1.4.4：统一登录方式声明（隐藏多余 +86 区号，原生扩展守卫）、两步登录元数据与独立封存槽位。
  assert.equal(auth.passwordAccountKind, 'email');
  assert.equal(auth.requiresCountryCode, false);
  assert.equal(auth.passwordRequiresNativeAddon, true);
  assert.equal(auth.loginUi, 'plugin-store-native-or-two-step');
  assert.equal(auth.storeLogin.beginMethod, 'storeLoginBegin');
  assert.equal(auth.storeLogin.verifyMethod, 'storeLoginVerify');
  assert.equal(typeof auth.storeLoginBegin, 'function');
  assert.equal(typeof auth.storeLoginVerify, 'function');
  assert.match(auth.webLoginHint, /重新登录|Apple Account/);
  assert.doesNotMatch(auth.webLoginHint, /F12|控制台|开发者工具|脚本|Store/i);
  assert.doesNotMatch(String(auth.loginUiHint), /F12|控制台|开发者工具|脚本|Store/i);
  assert.match(auth.webLoginUrl, /^https:\/\/music\.apple\.com\//);
  assert.deepEqual(Array.from(manifest.secrets), ['apple_store_session_v1', 'apple_store_session_key_v1']);
  assert.ok(manifest.permissions.includes('native') && manifest.permissions.includes('native-addon'));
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
  assert.deepEqual(Array.from(qualities.qualities, (item) => item.id), ['hires', 'lossless', 'aac-256', 'higher']);
  assert.equal(qualities.qualities[0].available, false);
  assert.equal(qualities.qualities[1].available, false);
  assert.equal(qualities.qualities[2].label, '高质量');
  assert.equal(qualities.qualities[2].requiresVip, true);
  assert.equal(qualities.qualities[2].available, true);
  assert.equal(qualities.qualities[3].label, '试听');

  const noLogin = await playback.getAudioSource(song, 'aac-256');
  assert.equal(noLogin.reason, 'login_required');
  // getTrackQualities 先查询本地 Hub 原生能力；没有 native 核心时只保留 AAC/预览。
  assert.equal(runtime.fetchCalls, 1);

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
  const trialByPreview = await playback.getAudioSource(song, 'preview');
  assert.equal(trialByPreview.isTrial, true);
  assert.equal(trialByPreview.quality, 'higher');
  assert.equal(hubCalls, 2);
  const legacyHq = await playback.getAudioSource(song, 'hq');
  assert.equal(legacyHq.isTrial, false);
  assert.equal(legacyHq.quality, 'aac-256');
  assert.equal(legacyHq.needsRelogin, true);
  const legacyStandard = await playback.getAudioSource(song, 'standard');
  assert.equal(legacyStandard.isTrial, false);
  assert.equal(legacyStandard.quality, 'aac-256');
  assert.equal(legacyStandard.needsRelogin, true);
  assert.equal(hubCalls, 4);
  // 外部 Hub 处于暂停态：动态列表不含 ALAC，显式请求被 Hub 真实状态拒绝。
  const alacAttempt = await playback.getAudioSource(song, 'alac');
  assert.equal(alacAttempt.unavailable, true);
  assert.equal(alacAttempt.reason, 'quality_unsupported');
  assert.match(alacAttempt.message, /暂不可用/); // 外部旧 Hub 自己的暂停说明由插件透传
  assert.equal(hubCalls, 4);

  // 通用宿主原语模式 1（coda.native.call + coda.media.publishLocalFile）：不走任何 HTTP Hub，也不依赖平台专有 coda.apple。
  let nativeHostCalls = 0;
  let nativeHostMode = 'ok';
  const genericCallRuntime = plugin(
    files[0].data,
    async () => assert.fail('通用 coda.native 宿主解析 AAC/ALAC 时不得访问 HTTP Hub'),
    {
      native: {
        isAvailable(moduleId) {
          assert.equal(moduleId, 'core');
          return true;
        },
        async call(moduleId, op, req, opts) {
          nativeHostCalls += 1;
          assert.equal(moduleId, 'core');
          assert.equal(op, 'resolve_web_aac');
          assert.equal(req.trackId, '1440857781');
          assert.equal(req.mediaUserToken, rawToken(vipToken));
          assert.equal(req.returnBase64, false);
          assert.equal(opts.timeoutMs, 45000);
          if (nativeHostMode === 'vip_err') {
            return { ok: false, code: 'vip_required', message: '当前账号无有效订阅' };
          }
          return {
            ok: true,
            relativePath: 'aac-1440857781-deadbeef.m4a',
            mimeType: 'audio/mp4',
            ext: 'm4a',
            quality: 'aac-256',
          };
        },
      },
      media: {
        publishLocalFile(relPath, opts) {
          assert.equal(relPath, 'aac-1440857781-deadbeef.m4a');
          assert.equal(opts.mimeType, 'audio/mp4');
          return {
            url: 'file:///data/user/0/dev.codaomni/cache/plugin-media/itunes/aac-1440857781-deadbeef.m4a',
            mimeType: 'audio/mp4',
            expiresAt: Date.now() + 60000,
          };
        },
      },
    },
  );
  genericCallRuntime.caps['auth@1'].restoreSession({ cookie: vipToken });
  const genericQualities = await genericCallRuntime.caps['playback.audio@1'].getTrackQualities(song);
  assert.equal(genericQualities.defaultQuality, 'aac-256');
  assert.deepEqual(Array.from(genericQualities.qualities, (q) => q.id), ['hires', 'lossless', 'aac-256', 'higher']);
  assert.equal(genericQualities.qualities[1].available, false);
  assert.equal(genericQualities.qualities[2].label, '高质量');
  assert.equal(genericQualities.qualities[2].needsRelogin, true);
  const genericAudio = await genericCallRuntime.caps['playback.audio@1'].getAudioSource(song, 'aac-256');
  assert.equal(genericAudio.isTrial, false);
  assert.equal(genericAudio.quality, 'aac-256');
  assert.equal(genericAudio.mimeType, 'audio/mp4');
  assert.match(genericAudio.url, /^file:\/\//);
  assert.equal(nativeHostCalls, 1);
  // 通用原生宿主（旧 v1.4.1 info 无 ALAC 能力、无 invokeToBlob）下显式请求 ALAC 返回 quality_unsupported，不访问 127.0.0.1 Hub。
  const genericAlac = await genericCallRuntime.caps['playback.audio@1'].getAudioSource(song, 'alac');
  assert.equal(genericAlac.unavailable, true);
  assert.equal(genericAlac.reason, 'quality_unsupported');
  assert.match(genericAlac.message, /无损 ALAC|invokeToBlob/);
  assert.equal(genericAlac.message.includes('Apple 端当前阻断'), false);
  // 通用原生宿主直接透传 `{ ok: false, code, message }` 错误结构。
  nativeHostMode = 'vip_err';
  const genericVipErr = await genericCallRuntime.caps['playback.audio@1'].getAudioSource(song, 'aac-256');
  assert.equal(genericVipErr.unavailable, true);
  assert.equal(genericVipErr.reason, 'vip_required');
  assert.equal(nativeHostCalls, 2);

  // 通用宿主原语模式 2（Coda-Omni 9ce66134 实装的 coda.media Blob 分块通道 + PLUGIN_PROTOCOL §5 coda.native.invoke）：
  const blobChunks = [];
  let blobFinished = false;
  const blobRuntime = plugin(
    files[0].data,
    async () => assert.fail('coda.native.invoke + coda.media Blob 通道不得访问 HTTP Hub'),
    {
      native: {
        async info() {
          return { name: 'itunes-core', abiVersion: 1, methods: ['resolve_web_aac'] };
        },
        async invoke(method, req) {
          assert.equal(method, 'resolve_web_aac');
          assert.equal(req.trackId, '1440857781');
          assert.equal(req.returnBase64, true);
          return {
            ok: {
              ok: true,
              audioBase64: Buffer.from('FAKE_M4A_AAC_STREAM_BYTES').toString('base64'),
              mimeType: 'audio/mp4',
              ext: 'm4a',
              quality: 'aac-256',
            },
          };
        },
      },
      media: {
        createAudioBlob(opts) {
          assert.equal(opts.mimeType, 'audio/mp4');
          assert.equal(opts.ext, 'm4a');
          return 'blob-handle-1';
        },
        appendAudioChunk(handle, chunk) {
          assert.equal(handle, 'blob-handle-1');
          assert.equal(typeof chunk.base64, 'string');
          blobChunks.push(Buffer.from(chunk.base64, 'base64'));
        },
        finishAudioBlob(handle) {
          assert.equal(handle, 'blob-handle-1');
          blobFinished = true;
          return { url: 'coda-blob://abc123def456', mimeType: 'audio/mp4', size: 25 };
        },
        discardAudioBlob() {
          assert.fail('正常写入流程不得调用 discardAudioBlob');
        },
      },
    },
  );
  blobRuntime.caps['auth@1'].restoreSession({ cookie: vipToken });
  const blobQualities = await blobRuntime.caps['playback.audio@1'].getTrackQualities(song);
  assert.equal(blobQualities.defaultQuality, 'aac-256');
  const blobAudio = await blobRuntime.caps['playback.audio@1'].getAudioSource(song, 'aac-256');
  assert.equal(blobFinished, true);
  assert.equal(Buffer.concat(blobChunks).toString('utf8'), 'FAKE_M4A_AAC_STREAM_BYTES');
  assert.equal(blobAudio.url, 'coda-blob://abc123def456');
  assert.equal(blobAudio.isTrial, false);
  assert.equal(blobAudio.quality, 'aac-256');

  // Hub 实验性开启 ALAC 但尚未登录统一账号：hires/lossless 不可用，aac-256 可用且为默认，显式请求 alac 如实返回 login_required。
  nativeGateway = 'nativeLoggedOut';
  const nativeLoggedOutQualities = await playback.getTrackQualities(song);
  assert.equal(nativeLoggedOutQualities.defaultQuality, 'aac-256');
  assert.equal(nativeLoggedOutQualities.qualities[1].available, false);
  assert.equal(nativeLoggedOutQualities.qualities[2].label, '高质量');
  const alacNeedLogin = await playback.getAudioSource(song, 'alac');
  assert.equal(alacNeedLogin.reason, 'login_required');
  assert.equal(hubCalls, 4);

  // 已登录但尚无本次实网验证：lossless 仍不标为可用，绝不虚报「无损」。
  nativeGateway = 'loggedInUnverified';
  const loggedInUnverifiedQualities = await playback.getTrackQualities(song);
  assert.equal(loggedInUnverifiedQualities.qualities[1].available, false);
  assert.equal(loggedInUnverifiedQualities.qualities[2].label, '高质量');
  nativeGateway = 'loggedIn';
  // Hub 报告实测验证成功后，无损（ALAC）开放为默认档，高质量（AAC 256）同时保留；调用 lossless 真实返回 ALAC，显式 alac 仍兼容。
  const verifiedQualities = await playback.getTrackQualities(song);
  assert.equal(verifiedQualities.defaultQuality, 'lossless');
  assert.equal(verifiedQualities.qualities[1].id, 'lossless');
  assert.equal(verifiedQualities.qualities[1].label, '无损');
  assert.equal(verifiedQualities.qualities[1].available, true);
  assert.equal(verifiedQualities.qualities[2].id, 'aac-256');
  assert.equal(verifiedQualities.qualities[2].label, '高质量');
  assert.equal(verifiedQualities.qualities[2].available, true);
  const unifiedAlac = await playback.getAudioSource(song, 'lossless');
  assert.equal(unifiedAlac.isTrial, false);
  assert.equal(unifiedAlac.quality, 'lossless');
  assert.equal(unifiedAlac.actualQuality, 'alac');
  assert.match(unifiedAlac.url, /\/api\/itunes\/drm\/stream\/alac/);
  const alacVip = await playback.getAudioSource(song, 'alac');
  assert.equal(alacVip.isTrial, false);
  assert.equal(alacVip.quality, 'alac');
  assert.match(alacVip.url, /\/api\/itunes\/drm\/stream\/alac/);
  assert.deepEqual(JSON.parse(JSON.stringify(lastHubBody)), { trackId: '1440857781', language: 'zh-Hans-CN', quality: 'alac' });

  hubMode = 'vip';
  const noVip = await playback.getAudioSource(song, 'aac-256');
  assert.equal(noVip.unavailable, true);
  assert.equal(noVip.reason, 'vip_required');
  hubMode = 'login';
  assert.equal((await playback.getAudioSource(song, 'aac-256')).reason, 'login_required');
  hubMode = 'bad';
  assert.equal((await playback.getAudioSource(song, 'aac-256')).reason, 'network_error');

  // 配置了外部 Hub 但服务未运行/不可达时，getTrackQualities 不得误报 aac-256 可用。
  nativeGateway = 'offline';
  const offlineHubQualities = await playback.getTrackQualities(song);
  assert.equal(offlineHubQualities.defaultQuality, 'higher');
  assert.deepEqual(Array.from(offlineHubQualities.qualities, (item) => item.id), ['higher']);
  nativeGateway = 'paused';

  const privateSong = { id: 'i.private', data: { previewUrl: '' } };
  const privateQualities = await playback.getTrackQualities(privateSong);
  assert.deepEqual(Array.from(privateQualities.qualities, (item) => item.id), ['higher']);
  assert.equal((await playback.getAudioSource(privateSong, 'aac-256')).reason, 'quality_unsupported');
  assert.equal(runtime.fetchCalls > 0, true);

  // 默认静态 CDN 构建（无外部 Node.js Hub）：不写入 127.0.0.1:47900，不添加 127.0.0.1 白名单，
  // 静态清单保留 aac-256 供 Windows bridge-rs / Android 进程内 coda.apple 使用；
  // 若宿主暂未挂载 coda.apple，则零网络探测并安全回退试听预览（quality_unsupported）。
  const zeroNodeFiles = baseFiles.map((file) => ({ ...file, data: Buffer.from(file.data) }));
  zeroNodeFiles[0].data = bundleMusicPlugin(zeroNodeFiles[0].data, read('plugins/itunes/catalog.js'));
  configureMusicPlugin(zeroNodeFiles, '');
  const zeroNodeManifest = JSON.parse(zeroNodeFiles[1].data);
  assert.equal(zeroNodeManifest.hosts.includes('127.0.0.1'), false);
  assert.ok(zeroNodeFiles[0].data.toString('utf8').includes("const DRM_SERVICE_ORIGIN = '';"));
  assert.equal(zeroNodeManifest.sources[0].profile.defaultQuality, 'lossless');
  assert.equal(zeroNodeManifest.sources[0].profile.supportsQualitySwitch, true);
  assert.deepEqual(Array.from(zeroNodeManifest.sources[0].profile.qualities, (item) => item.id), ['hires', 'lossless', 'aac-256', 'higher']);
  assert.equal(zeroNodeManifest.sources[0].profile.qualities.find((item) => item.id === 'lossless').available, true);
  assert.equal(zeroNodeManifest.sources[0].profile.qualities.find((item) => item.id === 'aac-256').available, true);
  const zeroNodeNoHost = plugin(zeroNodeFiles[0].data, async () => assert.fail('默认无 Hub 包不得请求任何外部 Hub'));
  const zeroNodeNoHostQualities = await zeroNodeNoHost.caps['playback.audio@1'].getTrackQualities(song);
  assert.equal(zeroNodeNoHostQualities.defaultQuality, 'higher');
  assert.deepEqual(Array.from(zeroNodeNoHostQualities.qualities, (item) => item.id), ['higher']);
  assert.equal((await zeroNodeNoHost.caps['playback.audio@1'].getAudioSource(song, 'aac-256')).reason, 'quality_unsupported');
  assert.equal((await zeroNodeNoHost.caps['playback.audio@1'].getAudioSource(song)).isTrial, true);
  const zeroNodeWithHost = plugin(
    zeroNodeFiles[0].data,
    async () => assert.fail('通用 coda.native 宿主解析时不得请求任何 HTTP Hub'),
    {
      native: {
        isAvailable: (m) => m === 'core',
        async call(moduleId, op, req) {
          assert.equal(moduleId, 'core');
          assert.equal(op, 'resolve_web_aac');
          assert.equal(req.trackId, '1440857781');
          return { ok: true, relativePath: 'aac-1440857781.m4a', mimeType: 'audio/mp4', quality: 'aac-256' };
        },
      },
      media: {
        publishLocalFile: (rel) => ({ url: 'file:///cache/apple/' + rel, mimeType: 'audio/mp4' }),
      },
    },
  );
  zeroNodeWithHost.caps['auth@1'].restoreSession({ cookie: vipToken });
  const zeroNodeNativeQualities = await zeroNodeWithHost.caps['playback.audio@1'].getTrackQualities(song);
  assert.equal(zeroNodeNativeQualities.defaultQuality, 'aac-256');
  assert.deepEqual(Array.from(zeroNodeNativeQualities.qualities, (item) => item.id), ['hires', 'lossless', 'aac-256', 'higher']);
  assert.equal(zeroNodeNativeQualities.qualities[1].available, false);
  assert.equal(zeroNodeNativeQualities.qualities[2].label, '高质量');
  assert.equal(zeroNodeNativeQualities.qualities[2].needsRelogin, true);
  const zeroNodeNativeLossless = await zeroNodeWithHost.caps['playback.audio@1'].getAudioSource(song, 'lossless');
  assert.equal(zeroNodeNativeLossless.unavailable, true);
  assert.equal(zeroNodeNativeLossless.reason, 'quality_unsupported');
  const zeroNodeNativeAudio = await zeroNodeWithHost.caps['playback.audio@1'].getAudioSource(song, 'aac-256');
  assert.equal(zeroNodeNativeAudio.isTrial, false);
  assert.equal(zeroNodeNativeAudio.quality, 'aac-256');
  assert.equal(zeroNodeNativeAudio.actualQuality, 'aac-256');
  assert.equal(zeroNodeNativeAudio.needsRelogin, true);
  assert.match(zeroNodeNativeAudio.url, /^file:\/\//);

  // 分平台原生动态库 .codaplugin 打包与 catalog.json variants 契约校验。
  const variantTmp = mkdtempSync(join(tmpdir(), 'coda-native-variants-'));
  try {
    const fakeNativeDir = join(variantTmp, 'native-bin');
    const fakeDistDir = join(variantTmp, 'dist');
    const fakeWinBin = Buffer.from('MZ-FAKE-WINDOWS-DLL-BINARY');
    const fakeArm64Bin = Buffer.from('\x7fELF-FAKE-ANDROID-ARM64-SO');
    mkdirSync(join(fakeNativeDir, 'windows-x86_64'), { recursive: true });
    mkdirSync(join(fakeNativeDir, 'jniLibs', 'arm64-v8a'), { recursive: true });
    writeFileSync(join(fakeNativeDir, 'windows-x86_64', 'coda_apple_core.dll'), fakeWinBin);
    writeFileSync(join(fakeNativeDir, 'jniLibs', 'arm64-v8a', 'libcoda_apple_core.so'), fakeArm64Bin);

    const builtCatalog = buildAllPlugins('', {
      distDir: fakeDistDir,
      nativeDir: fakeNativeDir,
      variantsBaseUrl: 'https://github.com/CICDGO/audio-plugin-pack/releases/download/itunes-v1.4.0',
      env: {},
    });
    const itunesEntry = builtCatalog.plugins.find((p) => p.id === 'itunes');
    assert.ok(itunesEntry && itunesEntry.variants);
    assert.equal(itunesEntry.variants['windows-x86_64'].targetTriple, 'x86_64-pc-windows-msvc');
    assert.equal(
      itunesEntry.variants['windows-x86_64'].url,
      'https://github.com/CICDGO/audio-plugin-pack/releases/download/itunes-v1.4.0/itunes-windows-x86_64.codaplugin',
    );
    assert.equal(itunesEntry.variants['android-arm64-v8a'].targetTriple, 'aarch64-linux-android');

    const readZipEntryFromBuf = (zip, wanted) => {
      let off = 0;
      while (off + 30 <= zip.length && zip.readUInt32LE(off) === 0x04034b50) {
        const method = zip.readUInt16LE(off + 8);
        const compSize = zip.readUInt32LE(off + 18);
        const nameLen = zip.readUInt16LE(off + 26);
        const extraLen = zip.readUInt16LE(off + 28);
        const name = zip.subarray(off + 30, off + 30 + nameLen).toString('utf8');
        const start = off + 30 + nameLen + extraLen;
        if (name === wanted) {
          const slice = zip.subarray(start, start + compSize);
          return method === 0 ? slice : zlib.inflateRawSync(slice);
        }
        off = start + compSize;
      }
      return null;
    };

    const winZip = readFileSync(join(fakeDistDir, 'variants', 'itunes-windows-x86_64.codaplugin'));
    assert.equal(crypto.createHash('sha256').update(winZip).digest('hex'), itunesEntry.variants['windows-x86_64'].sha256);
    const winMeta = JSON.parse(readZipEntryFromBuf(winZip, 'plugin.json').toString('utf8'));
    assert.ok(winMeta.permissions.includes('native'));
    assert.ok(winMeta.permissions.includes('native-addon'));
    assert.equal(winMeta.hosts.includes('127.0.0.1'), false);
    assert.equal(winMeta.native.abi, 1);
    assert.equal(winMeta.native.modules.core.targets['windows-x86_64'].path, 'native/windows-x86_64/itunes_core.dll');
    assert.equal(winMeta.nativeAddons['x86_64-pc-windows-msvc'].path, 'native/windows-x86_64/itunes_core.dll');
    const winExtracted = readZipEntryFromBuf(winZip, 'native/windows-x86_64/itunes_core.dll');
    assert.deepEqual(winExtracted, fakeWinBin);
    assert.equal(
      crypto.createHash('sha256').update(winExtracted).digest('hex'),
      winMeta.native.modules.core.targets['windows-x86_64'].sha256,
    );

    const armZip = readFileSync(join(fakeDistDir, 'variants', 'itunes-android-arm64-v8a.codaplugin'));
    const armMeta = JSON.parse(readZipEntryFromBuf(armZip, 'plugin.json').toString('utf8'));
    assert.equal(armMeta.native.modules.core.targets['android-arm64-v8a'].path, 'native/android-arm64-v8a/libitunes_core.so');
    assert.equal(armMeta.nativeAddons['aarch64-linux-android'].path, 'native/android-arm64-v8a/libitunes_core.so');
    assert.deepEqual(readZipEntryFromBuf(armZip, 'native/android-arm64-v8a/libitunes_core.so'), fakeArm64Bin);

    // 未传 nativeDir 再次构建时，应自动保留同版本 dist/catalog.json 中的 itunes.variants。
    const rebuiltCatalog = buildAllPlugins('', { distDir: fakeDistDir, nativeDir: '', env: {} });
    const rebuiltItunes = rebuiltCatalog.plugins.find((p) => p.id === 'itunes');
    assert.deepEqual(rebuiltItunes.variants, itunesEntry.variants);
  } finally {
    rmSync(variantTmp, { recursive: true, force: true });
  }

  const disabledFiles = baseFiles.map((file) => ({ ...file, data: Buffer.from(file.data) }));
  disabledFiles[0].data = bundleMusicPlugin(disabledFiles[0].data, read('plugins/itunes/catalog.js'));
  configureMusicPlugin(disabledFiles, '', { nativeHost: false });
  const disabledManifest = JSON.parse(disabledFiles[1].data);
  assert.equal(disabledManifest.sources[0].profile.defaultQuality, 'higher');
  assert.equal(disabledManifest.sources[0].profile.qualities.find((item) => item.id === 'aac-256'), undefined);
  assert.equal(disabledManifest.sources[0].profile.qualities.find((item) => item.id === 'alac'), undefined);
  assert.match(disabledManifest.description, /未启用本机会员整曲解码/);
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
  let sawSubscriptionCheck = false;
  let subscriptionMode = 'active';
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
    if (url.startsWith('https://amp-api.music.apple.com/v1/me/account?meta=subscription')) {
      sawSubscriptionCheck = true;
      assert.equal(opts.cookies, false);
      assert.equal(opts.headers.Authorization, 'Bearer ' + fakeDeveloperToken);
      assert.equal(opts.headers['Media-User-Token'], webToken);
      assert.equal(opts.headers['Music-User-Token'], undefined);
      if (subscriptionMode === 'active') {
        return response(200, { meta: { subscription: { active: true, storefront: 'us' } } });
      }
      if (subscriptionMode === 'inactive') {
        return response(200, { meta: { subscription: { active: false, storefront: 'us' } } });
      }
      if (subscriptionMode === 'restricted') {
        return response(200, { meta: { subscription: { active: true, can_play_catalog_content: false, storefront: 'us' } } });
      }
      return response(503, { error: 'subscription-unavailable' });
    }
    return response(500, { error: 'unexpected-url:' + url });
  });
  assert.equal(await webRuntime.caps['auth@1'].validate({ cookie: vipToken }), true);
  assert.equal(sawWebAccount, true);
  assert.equal(sawSubscriptionCheck, true);
  assert.deepEqual(
    JSON.parse(JSON.stringify(await webRuntime.caps['auth@1'].getProfile({ cookie: vipToken }))),
    { nickname: 'Apple Music (United States)', storefront: 'us', needsRelogin: true, reloginMessage: '请重新登录以解锁无损音质' },
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(await webRuntime.caps['auth@1'].getMembership({ cookie: vipToken }))),
    { isVip: true, label: 'Apple Music · US（重新登录解锁无损）', needsRelogin: true, reloginMessage: '请重新登录以解锁无损音质' },
  );
  subscriptionMode = 'inactive';
  assert.equal(await webRuntime.caps['auth@1'].validate({ cookie: vipToken }), true);
  assert.deepEqual(
    JSON.parse(JSON.stringify(await webRuntime.caps['auth@1'].getMembership({ cookie: vipToken }))),
    { isVip: false, label: 'Apple Music · US', needsRelogin: true, reloginMessage: '请重新登录以解锁无损音质' },
  );
  subscriptionMode = 'restricted';
  assert.deepEqual(
    JSON.parse(JSON.stringify(await webRuntime.caps['auth@1'].getMembership({ cookie: vipToken }))),
    { isVip: false, label: 'Apple Music · US', needsRelogin: true, reloginMessage: '请重新登录以解锁无损音质' },
  );
  subscriptionMode = 'error';
  assert.equal(await webRuntime.caps['auth@1'].validate({ cookie: vipToken }), true);
  assert.deepEqual(
    JSON.parse(JSON.stringify(await webRuntime.caps['auth@1'].getMembership({ cookie: vipToken }))),
    { isVip: false, label: 'Apple Music · US', needsRelogin: true, reloginMessage: '请重新登录以解锁无损音质' },
  );
  subscriptionMode = 'active';
  webRuntime.caps['auth@1'].restoreSession({ cookie: vipToken });
  assert.equal((await webRuntime.caps['playback.audio@1'].getAudioSource(song, 'aac-256')).isTrial, false);
}

async function testHub() {
  const cacheDir = mkdtempSync(join(tmpdir(), 'apple-drm-test-'));
  const sample = Buffer.alloc(4096, 0x5a);
  let workerCalls = 0;
  let accountCalls = 0;
  let lastWorkerInput = null;
  let nativeCalls = 0;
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
  const nativeWorker = async (input) => {
    nativeCalls += 1;
    if (input.op === 'web-aac') {
      assert.ok(input.outputPath.startsWith(cacheDir));
      if (input.mediaUserToken === rawToken(loginFailToken)) {
        throw new AppleDrmError('login_required', 'Apple Music 登录已失效');
      }
      if (input.mediaUserToken === rawToken(workerFailToken)) {
        // 模拟仅 Widevine 曲目触发 Python 回退（再由 Python mock 抛出失败）。
        throw new AppleDrmError('drm_protected', '无 FairPlay 资产', 502, { widevineOnly: true });
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
      writeFileSync(input.outputPath, sample);
      return {
        ok: true,
        outputPath: input.outputPath,
        bytes: sample.length,
        codec: 'aac',
        flavor: '30:cbcp256',
        decryption: 'fairplay-local-rust',
        title: 'Demo Song',
        artist: 'Demo Artist',
      };
    }
    if (input.op === 'auth-login') {
      assert.ok(input.outputStatePath);
      assert.equal(input.password, 'pw');
      assert.equal(input.email, 'user@example.com');
      if (!input.twoFactor) {
        writeFileSync(input.outputStatePath, 'ZmFrZS1wZW5kaW5n');
        throw new AppleDrmError('two_factor_required', 'Apple 要求双重认证');
      }
      if (input.code === '000000' || input.twoFactor !== '123456') {
        throw new AppleDrmError('login_failed', '验证码错误');
      }
      assert.ok(input.statePath && existsSync(input.statePath));
      writeFileSync(input.outputStatePath, 'ZmFrZS1zdG9yZS1zZWFzb24=');
      return { ok: true, session: { storefront: 'CN', guid: 'redacted' } };
    }
    if (input.op === 'store-alac') {
      assert.equal(input.trackId, '1440857781');
      assert.equal(input.quality, undefined);
      assert.equal(input.mediaUserToken, undefined);
      assert.ok(input.statePath && existsSync(input.statePath));
      const alac = Buffer.alloc(4097, 0x6b);
      writeFileSync(input.outputPath, alac);
      return {
        ok: true,
        outputPath: input.outputPath,
        bytes: alac.length,
        quality: 'alac',
        title: 'Supreme',
        artist: 'Jay Chou',
      };
    }
    throw new Error('unexpected native op: ' + input.op);
  };
  // 默认模式校验：ALAC 默认暂停（返回 400 quality_unsupported），AAC 256K 优先走纯本地 Rust 核心。
  const pausedService = createAppleDrmService({
    env: { ...process.env, PUBLIC_BASE_URL: '', APPLE_DRM_ENABLE_EXPERIMENTAL_ALAC: '' },
    cacheDir,
    runWorker: worker,
    runNativeWorker: nativeWorker,
    verifyAccount,
    maxActive: 2,
    jobTimeoutMs: 5000,
    streamWaitMs: 5000,
    ttlMs: 60000,
  });
  assert.equal(pausedService.status().alacPaused, true);
  assert.equal(pausedService.status().alacAvailable, false);
  assert.match(pausedService.status().alacPausedReason, /暂不可用/);
  assert.deepEqual(Array.from(pausedService.status().native.qualities), ['aac-256']);
  await assert.rejects(
    () => pausedService.resolve({ trackId: '1440857781', quality: 'alac' }, 'http://127.0.0.1:47900'),
    (err) => err && err.code === 'quality_unsupported' && err.status === 400 && /暂不可用/.test(err.message),
  );
  await assert.rejects(
    () => pausedService.accountLogin({ email: 'user@example.com', password: 'pw' }),
    (err) => err && err.code === 'quality_unsupported' && err.status === 400 && /暂不可用/.test(err.message),
  );

  const service = createAppleDrmService({
    env: { ...process.env, PUBLIC_BASE_URL: '' },
    cacheDir,
    runWorker: worker,
    runNativeWorker: nativeWorker,
    enableExperimentalAlac: true,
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
    assert.deepEqual(Array.from(health.appleDrm.qualities), ['aac-256']);
    assert.ok(health.appleDrm.decryption.includes('fairplay-local-rust'));
    assert.equal(health.appleDrm.localOnly, true);
    assert.equal(health.appleDrm.ready, true);
    assert.equal(health.appleDrm.nativeReady, true);
    assert.deepEqual(Array.from(health.appleDrm.native.qualities), ['aac-256']);
    assert.equal(health.appleDrm.account.loggedIn, false);
    assert.equal(health.appleDrm.native.liveVerified, false);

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
    // AAC 256K 优先使用纯 Rust 原生 worker（无需调用 Python worker）。
    assert.equal(nativeCalls, 1);
    assert.equal(workerCalls, 0);
    assert.equal(result.decodedBy, 'Apple Music · 本地 Rust FairPlay 核心');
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
    const alacResolve = await fetch(base + '/api/itunes/drm/resolve', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ trackId: '1440857781', mediaUserToken: rawToken(vipToken), quality: 'alac' }),
    });
    assert.equal(alacResolve.status, 401);
    assert.equal((await alacResolve.json()).code, 'login_required');
    assert.equal(nativeCalls, 1);

    // 原生 Store 登录：密码阶段返回 2FA challenge，不提前写 canonical 会话。
    const wrongOrigin = await fetch(base + '/api/itunes/drm/account/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
      body: JSON.stringify({ email: 'user@example.com', password: 'pw' }),
    });
    assert.equal(wrongOrigin.status, 403);
    assert.equal(wrongOrigin.headers.get('access-control-allow-origin'), null);
    const login1 = await fetch(base + '/api/itunes/drm/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'user@example.com', password: 'pw' }),
    });
    assert.equal(login1.status, 200);
    const login1Body = await login1.json();
    assert.equal(login1Body.needsTwoFactor, true);
    assert.ok(typeof login1Body.challengeId === 'string');
    assert.ok(!JSON.stringify(login1Body).includes('pw'));
    assert.ok(!JSON.stringify(login1Body).includes('user@example.com'));
    assert.equal(service.status().account.loggedIn, false);
    const badCode = await fetch(base + '/api/itunes/drm/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ challengeId: login1Body.challengeId, code: '000000' }),
    });
    assert.equal(badCode.status, 401);
    assert.equal((await badCode.json()).code, 'login_failed');
    const login2 = await fetch(base + '/api/itunes/drm/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ challengeId: login1Body.challengeId, code: '123456' }),
    });
    assert.equal(login2.status, 200);
    const login2Body = await login2.json();
    assert.equal(login2Body.loggedIn, true);
    assert.equal(login2Body.storefront, 'CN');
    assert.equal(service.status().account.loggedIn, true);
    assert.equal(service.status().native.liveVerified, false);
    assert.equal((await fetch(base + '/health').then((r) => r.json())).appleDrm.native.liveVerified, false);

    const alacOk = await fetch(base + '/api/itunes/drm/resolve', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ trackId: '1440857781', quality: 'alac' }),
    });
    assert.equal(alacOk.status, 200);
    const alacJob = await alacOk.json();
    assert.equal(alacJob.quality, 'alac');
    assert.match(alacJob.url, /\/api\/itunes\/drm\/stream\//);
    assert.ok(!JSON.stringify(alacJob).includes('mediaUserToken'));
    const alacStream = await fetch(alacJob.url, { headers: { Range: 'bytes=100-199' } });
    assert.equal(alacStream.status, 206);
    assert.equal(alacStream.headers.get('content-range'), 'bytes 100-199/4097');
    assert.deepEqual(Buffer.from(await alacStream.arrayBuffer()), Buffer.alloc(100, 0x6b));
    assert.equal(service.status().native.liveVerified, true);
    assert.deepEqual(Array.from(service.status().native.qualities), ['aac-256', 'alac']);
    const logout = await fetch(base + '/api/itunes/drm/account/logout', { method: 'POST' });
    assert.equal(logout.status, 200);
    assert.equal((await logout.json()).loggedIn, false);
    assert.equal(service.status().account.loggedIn, false);
    assert.deepEqual(Array.from(service.status().native.qualities), ['aac-256']);
    const afterLogout = await fetch(base + '/api/itunes/drm/resolve', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ trackId: '1440857781', quality: 'alac' }),
    });
    assert.equal(afterLogout.status, 401);
    assert.equal((await afterLogout.json()).code, 'login_required');

    const failedResolve = await resolve(rawToken(workerFailToken));
    assert.equal(failedResolve.status, 200);
    const failed = await failedResolve.json();
    const failedStream = await fetch(failed.url);
    assert.equal(failedStream.status, 502);
    const failedBody = await failedStream.json();
    assert.equal(failedBody.code, 'decrypt_failed');
    // 确认 native 返回 widevineOnly 后确实触发了 Python worker 回退。
    assert.equal(workerCalls, 1);
    assert.equal(lastWorkerInput.mediaUserToken, rawToken(workerFailToken));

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
