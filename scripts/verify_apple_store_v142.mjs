// v1.4.2 离线回归：插件侧跨平台 Store 会话封存/恢复、两步登录、ALAC 经 invokeToBlob。
// 不联网、不接触真实 Apple 账号；使用假的 coda.secrets / coda.native，验证真实插件 JS 的状态机。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const read = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
const mainSource = read('plugins/itunes/main.js');
const catalogSource = read('plugins/itunes/catalog.js');
const jsonSource = read('plugins/itunes/plugin.json');
const bundledCode = catalogSource + '\n' + mainSource;
const SONG = { id: '6771326787', data: { appleCatalogId: '6771326787', previewUrl: '' } };
const AES_PREFIX = 'coda-aes256gcm-v1:';
const KEY_PREFIX = 'coda-aes256gcm-v1-key:';
const DPAPI_PREFIX = 'coda-dpapi-v1:';
const SESSION_SLOT = 'apple_store_session_v1';
const KEY_SLOT = 'apple_store_session_key_v1';

function makeSecrets(initial, allowed) {
  const map = new Map(Object.entries(initial || {}));
  let denied = 0;
  return {
    map,
    get denied() { return denied; },
    api: {
      get: (slot) => (map.has(slot) ? map.get(slot) : null),
      set: (slot, value) => {
        if (!allowed.has(slot)) { denied += 1; throw new Error('permission-denied: undeclared secrets slot ' + slot); }
        assert.equal(typeof value, 'string');
        assert.ok(value.length < 64 * 1024, 'secret writes are ciphertext-sized, never multi-MB');
        map.set(slot, value);
        return true;
      },
      remove: (slot) => {
        if (!allowed.has(slot)) { denied += 1; throw new Error('permission-denied: undeclared secrets slot ' + slot); }
        map.delete(slot);
        return true;
      },
    },
  };
}

function fakeStream(data, url) {
  const crypto = require('node:crypto');
  const tag = crypto.createHash('sha256').update(data).digest('hex').slice(0, 8);
  return {
    url,
    chunks: () => data,
    tag,
  };
}
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

// Build a platform-faithful native fake. Each activation gets a fresh JS VM
// (simulated plugin/client restart) but shares the same secrets map and a
// persisted server-side Account state so restore after restart is meaningful.
function createPlatform(platform) {
  const isAes = platform === 'android';
  const scheme = isAes ? 'ring-aes256gcm-v1' : 'windows-dpapi-v1';
  const prefix = isAes ? AES_PREFIX : DPAPI_PREFIX;
  const log = { info: 0, begin: 0, sendCode: 0, verify: 0, status: 0, resolve: 0, interactive: 0, invoke: 0, call: 0, fetch: 0 };
  const state = {
    mode: 'normal', // normal | login_required | login_failed | twofa | wrong_then_ok | network_error | no_token
    supportsSendCode: true,
    sendCodeMode: 'ok', // ok | rate_limited
    pending: [],
    statusCalls: 0,
    sealSeq: 0,
    leaks: [],
    lastPayloads: {},
  };
  function seal(kind) {
    state.sealSeq += 1;
    return prefix + kind + ':' + 'Q'.repeat(60) + ':' + state.sealSeq;
  }
  function nativeInvoke(mode) {
    return async (op, req) => {
      log[mode] += 1;
      if (mode === 'invoke') log.invoke += 1;
      state.lastPayloads[op] = JSON.parse(JSON.stringify(req || {}));
      if (op === 'info') {
        // Both the coda.native.info()/invoke wrapper and raw plugin_call shapes.
        const ops = ['info', 'resolve_web_aac', 'store_session_status', 'store_login_begin', 'store_login_verify', 'store_resolve_alac', 'store_resolve_audio', 'store_logout'];
        if (state.supportsSendCode) ops.push('store_login_send_code');
        return { ok: true, name: 'itunes-core', abiVersion: 1,
          qualities: ['hires', 'lossless', 'alac', 'aac-256'], alacPaused: false,
          storePersistence: scheme, storeSealSchemes: [scheme],
          storeInteractiveLogin: !isAes, storeTwoStepLogin: true,
          storeTwoFactorChannels: state.supportsSendCode ? ['trusted_device', 'sms'] : [],
          ops };
      }
      if (op === 'store_session_status') {
        log.status += 1;
        state.statusCalls += 1;
        assert.equal(typeof req.sealedSession, 'string');
        assert.ok(req.sealedSession.startsWith(prefix), 'native only accepts its active platform scheme');
        if (isAes) assert.ok(typeof req.sessionKey === 'string' && req.sessionKey.startsWith(KEY_PREFIX), 'AES scheme passes separate session key');
        const m = state.mode;
        if (m === 'login_required') return { ok: false, loggedIn: false, code: 'login_required', message: 'expired', clearSaved: true };
        if (m === 'network_error') return { ok: true, loggedIn: true, onlineVerified: false, warning: 'network_error', storefront: '143465-2,31',
          sealedSession: seal('s'), ...(isAes ? { sessionKey: req.sessionKey } : {}) };
        const result = { ok: true, loggedIn: true, onlineVerified: true, storefront: '143465-2,31',
          sealedSession: seal('s'), storePersistence: scheme };
        if (isAes) result.sessionKey = req.sessionKey;
        return result;
      }
      if (op === 'store_login_begin') {
        log.begin += 1;
        if (state.mode === 'login_failed') return { error: { code: 'native-error', message: 'login_failed: bad credentials' } };
        if (state.mode === 'normal') return { ok: true, loggedIn: true, needsTwoFactor: false, storefront: '143465-2,31',
          sealedSession: seal('s'), ...(isAes ? { sessionKey: KEY_PREFIX + 'A'.repeat(64) } : {}) };
        // twofa / wrong_then_ok: issue pending challenge
        const p = { pendingSession: seal('pending'), ...(isAes ? { sessionKey: KEY_PREFIX + 'B'.repeat(64) } : {}) };
        state.lastPending = p;
        state.lastPendingSeal = p.pendingSession;
        state.pendingSeals = [p.pendingSession];
        if (state.mode === 'no_token') return { ok: false, loggedIn: false, code: 'two_factor_required', message: 'need code' };
        return { ok: true, loggedIn: false, needsTwoFactor: true, ...p, message: '2FA required' };
      }
      if (op === 'store_login_send_code') {
        log.sendCode += 1;
        if (!req.pendingSession || !state.pendingSeals.includes(req.pendingSession)) {
          return { ok: false, loggedIn: false, needsTwoFactor: false, code: 'login_required', message: 'stale pending' };
        }
        if (isAes) assert.equal(req.sessionKey, state.lastPending.sessionKey, 'send_code uses pending key');
        assert.equal(req.password, undefined, 'send_code never resends password');
        const refreshed = seal('pending');
        state.lastPending.pendingSession = refreshed;
        state.pendingSeals.push(refreshed);
        const ch = req.channel === 'sms' ? 'sms' : 'trusted_device';
        const selectedPhone = ch === 'sms' ? String(req.phoneId || 1) : '';
        const targets = [
          { id: '1', label: '+86 ••• •••• ••11', selected: selectedPhone === '1' },
          { id: '2', label: '+86 ••• •••• ••22', selected: selectedPhone === '2' },
        ];
        const channels = [
          { id: 'trusted_device', kind: 'device_push', label: '受信任设备推送', actionLabel: ch === 'trusted_device' ? '重新发送至设备' : '改用设备推送', active: ch === 'trusted_device', canSend: true },
          { id: 'sms', kind: 'sms', label: '手机短信验证码', actionLabel: ch === 'sms' ? '重新发送短信' : '发送短信验证码', active: ch === 'sms', canSend: true, targets },
        ];
        if (state.sendCodeMode === 'rate_limited') {
          return {
            ok: false, codeSent: false, loggedIn: false, needsTwoFactor: true,
            code: 'rate_limited', pendingSession: refreshed,
            ...(isAes ? { sessionKey: state.lastPending.sessionKey } : {}),
            activeChannel: ch, activeTargetId: selectedPhone, deliveryState: 'failed', resendCooldownSec: 0,
            verificationChannels: channels,
            message: '验证码发送过于频繁，请稍后再试',
          };
        }
        return {
          ok: true, codeSent: true, loggedIn: false, needsTwoFactor: true,
          code: 'two_factor_required', pendingSession: refreshed,
          ...(isAes ? { sessionKey: state.lastPending.sessionKey } : {}),
          activeChannel: ch, activeTargetId: selectedPhone, deliveryState: 'sent', resendCooldownSec: 60,
          verificationChannels: channels,
          message: ch === 'sms'
            ? ('已向 ' + (targets.find((t) => t.id === selectedPhone)?.label || '受信任手机号') + ' 发送 6 位短信验证码，请注意查收并输入验证码。')
            : '已重新向受信任的 Apple 设备发送 6 位验证码，请留意设备弹窗。',
        };
      }
      if (op === 'store_login_verify') {
        log.verify += 1;
        if (!req.pendingSession || !state.pendingSeals.includes(req.pendingSession)) {
          return { ok: false, loggedIn: false, needsTwoFactor: false, code: 'login_required', message: 'stale pending' };
        }
        if (isAes) assert.equal(req.sessionKey, state.lastPending.sessionKey, 'verify uses pending key');
        assert.equal(req.password, undefined, 'verify never resends password');
        if (state.mode === 'twofa' || state.mode === 'wrong_then_ok') {
          if (state.firstVerify !== true) { state.firstVerify = true; const refreshed = seal('pending'); state.lastPending.pendingSession = refreshed; state.pendingSeals.push(refreshed); return { ok: false, loggedIn: false, needsTwoFactor: true, pendingSession: refreshed, ...(isAes ? { sessionKey: state.lastPending.sessionKey } : {}), message: '验证码未通过或已过期，请检查后重试' }; }
          return { ok: true, loggedIn: true, needsTwoFactor: false, storefront: '143465-2,31',
            sealedSession: seal('s'), ...(isAes ? { sessionKey: state.lastPending.sessionKey } : {}) };
        }
        return { ok: false, loggedIn: false, code: 'login_failed', message: 'bad code' };
      }
      if (op === 'store_resolve_alac') throw new Error('store_resolve_alac must go through invokeToBlob, not invoke');
      if (op === 'store_logout') return { ok: true, loggedIn: false, cleared: true };
      return { error: { code: 'unsupported_op', message: 'unknown op ' + op } };
    };
  }
  function nativeHost() {
    return {
      info: () => nativeInvoke('call')('info', {}),
      call: (moduleId, op, req, opts) => { assert.equal(moduleId, 'core'); return nativeInvoke('call')(op, req, opts); },
      invoke: nativeInvoke('invoke'),
      async invokeToBlob(op, req, opts) {
        log.resolve += 1;
        assert.equal(op, 'store_resolve_alac');
        assert.equal(req.trackId, '6771326787');
        assert.ok(req.sealedSession.startsWith(prefix));
        if (isAes) assert.ok(req.sessionKey.startsWith(KEY_PREFIX));
        state.lastResolve = JSON.parse(JSON.stringify(req));
        assert.equal(opts.mimeType, 'audio/mp4');
        assert.equal(opts.ext, 'm4a');
        assert.ok(opts.timeoutMs >= 60000);
        const targetQ = String(req.quality || 'lossless');
        if (targetQ === 'hires' && state.trackHasHires === false) {
          return { result: { ok: false, code: 'quality_unsupported', message: '该曲目没有可用的高解析度无损变体' } };
        }
        const avail = state.trackHasHires === false ? ['lossless', 'aac-256'] : ['hires', 'lossless', 'aac-256'];
        const isAac = targetQ === 'aac-256';
        const isHires = targetQ === 'hires';
        const nextSealed = state.keepSealedStable ? req.sealedSession : seal('s');
        return {
          url: isAac ? 'coda-blob://aac256-fixture-handle' : (isHires ? 'coda-blob://hires-fixture-handle' : 'coda-blob://alac-fixture-handle'),
          mimeType: 'audio/mp4',
          size: isAac ? 8200000 : (isHires ? 98000000 : 32000000),
          result: {
            ok: true,
            quality: isAac ? 'aac-256' : (isHires ? 'hires' : 'lossless'),
            actualQuality: isAac ? 'aac-256' : (isHires ? 'alac-hires' : 'alac'),
            codec: isAac ? 'aac' : 'alac',
            sampleRate: isAac ? 44100 : (isHires ? 96000 : 48000),
            bitDepth: isAac ? 16 : 24,
            availableQualities: avail,
            hiresSampleRate: state.trackHasHires === false ? 0 : 96000,
            hiresBitDepth: state.trackHasHires === false ? 0 : 24,
            losslessSampleRate: 48000,
            losslessBitDepth: 24,
            mimeType: 'audio/mp4',
            bytes: isAac ? 8200000 : (isHires ? 98000000 : 32000000),
            title: '太阳之子',
            artist: '周杰伦',
            album: '最伟大的作品',
            decryption: 'fairplay-local-rust',
            sessionChanged: !state.keepSealedStable,
            relativePath: (isAac ? 'aac' : (isHires ? 'hires' : 'alac')) + '-6771326787-fixture.m4a',
            sealedSession: nextSealed,
            ...(isAes ? { sessionKey: req.sessionKey } : {}),
          },
        };
      },
    };
  }
  return { isAes, scheme, prefix, log, state, nativeHost };
}

function boot(secrets, native, extra = {}) {
  let registered = null;
  const storage = new Map();
  const logs = [];
  const fakeCrypto = { randomUUID: () => '00000000-0000-4000-8000-000000000000' };
  const ctx = {
    module: { exports: {} }, exports: {},
    URL, URLSearchParams, Headers, TextEncoder, TextDecoder, console: { log: (...a) => logs.push(a.join(' ')), warn: (...a) => logs.push(a.join(' ')), error: (...a) => logs.push(a.join(' ')) },
    crypto: fakeCrypto, setTimeout, clearTimeout, setInterval: () => 0, clearInterval,
    Promise, Date, Math, JSON, RegExp, Error, Number, String, Array, Object, Map, Set, Boolean, Symbol, Uint8Array,
    encodeURIComponent, decodeURIComponent,
  };
  vm.createContext(ctx);
  ctx.coda = {
    sources: { register: (src) => { registered = src; } },
    net: { fetch: async (url, opts) => { await Promise.resolve(); return { ok: false, status: 503, json: async () => ({}), text: async () => '' }; } },
    storage: { get: (k, d) => (storage.has(k) ? storage.get(k) : d), set: (k, v) => storage.set(k, v), remove: (k) => storage.delete(k) },
    secrets: secrets.api,
    native: native ? native() : undefined,
    media: {
      publishLocalFile: (rel, opts) => ({ url: 'file://fake/' + rel, mimeType: opts.mimeType }),
    },
    ui: {},
    ...extra,
  };
  vm.runInNewContext(bundledCode, ctx, { filename: 'itunes-bundled.js' });
  ctx.module.exports.activate(ctx.coda);
  assert.ok(registered, 'plugin should register a source');
  return { caps: registered.capabilities, storage, logs };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function testManifest() {
  const m = JSON.parse(jsonSource);
  assert.equal(m.version, '1.4.6');
  assert.equal(Array.isArray(m.secrets), true);
  assert.deepEqual(Array.from(m.secrets), [SESSION_SLOT, KEY_SLOT]);
  assert.ok(m.permissions.includes('native') && m.permissions.includes('native-addon') && m.permissions.includes('secrets'));
  assert.equal(m.sources[0].profile.defaultQuality, 'lossless');
  assert.equal(m.sources[0].profile.supportsQualitySwitch, true);
  assert.deepEqual(Array.from(m.sources[0].profile.qualities, (q) => q.id), ['hires', 'lossless', 'aac-256', 'higher']);
  assert.equal(m.sources[0].profile.qualities[0].label, '高解析度无损');
  assert.equal(m.sources[0].profile.qualities[1].label, '无损');
  assert.equal(m.sources[0].profile.qualities[1].available, true);
  assert.equal(m.sources[0].profile.qualities[1].selectable, true);
  assert.equal(m.sources[0].profile.qualities[2].label, '高质量');
  assert.equal(m.sources[0].profile.qualities[2].badge, 'AAC 256');
  assert.equal(m.sources[0].profile.qualities[3].label, '试听');
  assert.doesNotMatch(JSON.stringify(m), /Apple 端当前阻断|暂不可用|Store/);
}

async function testWindowsAndAes(platform) {
  const p = createPlatform(platform);
  const secrets = makeSecrets({}, new Set([SESSION_SLOT, KEY_SLOT]));
  // 1. Fresh activation: no saved Store session -> hires/lossless locked, aac-256 (高质量) & higher (试听) available; explicit alac is login_required.
  let rt = boot(secrets, p.nativeHost);
  let q = await rt.caps['playback.audio@1'].getTrackQualities(SONG);
  assert.equal(q.defaultQuality, 'aac-256');
  assert.deepEqual(Array.from(q.qualities, (x) => x.id), ['hires', 'lossless', 'aac-256', 'higher']);
  assert.equal(q.qualities[0].label, '高解析度无损');
  assert.equal(q.qualities[0].available, false);
  assert.equal(q.qualities[1].label, '无损');
  assert.equal(q.qualities[1].available, false);
  assert.equal(q.qualities[2].label, '高质量');
  assert.equal(q.qualities[2].available, true);
  assert.equal(q.qualities[3].label, '试听');
  let alac = await rt.caps['playback.audio@1'].getAudioSource(SONG, 'alac');
  assert.equal(alac.unavailable, true);
  assert.equal(alac.reason, 'login_required');
  assert.equal(rt.storage.size, 0, 'nothing persisted before login');

  // 2. Direct (non-2FA) begin → success saves sealed ciphertext + separate key slot (AES only).
  p.state.mode = 'normal';
  const auth = rt.caps['auth@1'];
  assert.equal(auth.passwordAccountKind, 'email');
  assert.equal(auth.requiresCountryCode, false);
  assert.equal(auth.passwordRequiresNativeAddon, true);
  assert.equal(typeof auth.passwordLogin, 'function');
  assert.equal(typeof auth.storeLoginBegin, 'function');
  assert.equal(typeof auth.storeLoginVerify, 'function');
  const SECRET_PW = 'pw-never-persist-' + platform;
  const begin = await auth.storeLoginBegin({ email: 'fixture@example.test', password: SECRET_PW });
  assert.equal(begin.ok, true, JSON.stringify(begin));
  assert.equal(begin.loggedIn, true);
  assert.equal((begin.credential || begin.credentials?.cookie), 'apple-store-session:v1');
  assert.equal(JSON.stringify(begin).includes(SECRET_PW), false, 'password never returned');
  const storedSession = secrets.map.get(SESSION_SLOT);
  assert.ok(storedSession && storedSession.startsWith(p.prefix), 'sealed session stored under declared slot');
  assert.equal(storedSession.includes(SECRET_PW), false);
  if (p.isAes) {
    const storedKey = secrets.map.get(KEY_SLOT);
    assert.ok(storedKey && storedKey.startsWith(KEY_PREFIX));
    assert.notEqual(storedSession, storedKey);
    assert.equal(storedSession.includes(storedKey), false, 'key and ciphertext in separate slots');
    assert.equal(storedKey.includes('fixture@example.test'), false);
  } else {
    assert.equal(secrets.map.has(KEY_SLOT), false, 'DPAPI uses current-user implicit key, no extra secret');
  }
  assert.equal(rt.storage.size, 0, 'no Store secret/password leaked into ordinary storage');

  // 3. Same activation: all 4 official tiers available; hires / lossless / aac-256 resolve truthfully via invokeToBlob with zero redundant status probes.
  const beforeStatus = p.log.status;
  q = await rt.caps['playback.audio@1'].getTrackQualities(SONG);
  assert.equal(q.defaultQuality, 'lossless');
  assert.deepEqual(Array.from(q.qualities, (x) => x.id), ['hires', 'lossless', 'aac-256', 'higher']);
  assert.equal(q.qualities[0].label, '高解析度无损');
  assert.equal(q.qualities[0].available, true);
  assert.equal(q.qualities[1].label, '无损');
  assert.equal(q.qualities[1].badge, 'ALAC');
  assert.equal(q.qualities[1].available, true);
  assert.equal(q.qualities[2].label, '高质量');
  assert.equal(q.qualities[2].badge, 'AAC 256');
  assert.equal(q.qualities[2].available, true);
  assert.equal(q.qualities[3].label, '试听');
  assert.equal(p.log.status, beforeStatus, 'fresh login skips redundant store_session_status probe');

  const hiresAudio = await rt.caps['playback.audio@1'].getAudioSource(SONG, 'hires');
  assert.equal(hiresAudio.unavailable, undefined, JSON.stringify(hiresAudio));
  assert.equal(hiresAudio.quality, 'hires');
  assert.equal(hiresAudio.actualQuality, 'alac-hires');
  assert.equal(hiresAudio.codec, 'alac');
  assert.equal(hiresAudio.sampleRate, 96000);
  assert.equal(hiresAudio.isTrial, false);
  assert.equal(hiresAudio.url, 'coda-blob://hires-fixture-handle');
  assert.equal(p.state.lastResolve.quality, 'hires');

  const unifiedAudio = await rt.caps['playback.audio@1'].getAudioSource(SONG, 'lossless');
  assert.equal(unifiedAudio.unavailable, undefined, JSON.stringify(unifiedAudio));
  assert.equal(unifiedAudio.quality, 'lossless');
  assert.equal(unifiedAudio.actualQuality, 'alac');
  assert.equal(unifiedAudio.codec, 'alac');
  assert.equal(unifiedAudio.isTrial, false);
  assert.equal(unifiedAudio.url, 'coda-blob://alac-fixture-handle');
  assert.equal(p.state.lastResolve.quality, 'lossless');

  // Selecting 高质量 (aac-256) with Store session resolves genuine AAC 256 directly without browser media-user-token!
  const storeAacAudio = await rt.caps['playback.audio@1'].getAudioSource(SONG, 'aac-256');
  assert.equal(storeAacAudio.unavailable, undefined, JSON.stringify(storeAacAudio));
  assert.equal(storeAacAudio.quality, 'aac-256');
  assert.equal(storeAacAudio.actualQuality, 'aac-256');
  assert.equal(storeAacAudio.codec, 'aac');
  assert.equal(storeAacAudio.isTrial, false);
  assert.equal(storeAacAudio.url, 'coda-blob://aac256-fixture-handle');
  assert.equal(p.state.lastResolve.quality, 'aac-256');

  const audio = await rt.caps['playback.audio@1'].getAudioSource(SONG, 'alac');
  assert.equal(audio.unavailable, undefined, JSON.stringify(audio));
  assert.equal(audio.quality, 'alac');
  assert.equal(audio.isTrial, false);
  assert.equal(audio.mimeType, 'audio/mp4');
  assert.equal(audio.url, 'coda-blob://alac-fixture-handle');

  // Legacy client quality IDs (hq / standard) map to 高质量 (aac-256) instead of falling into preview or mislabeling lossless.
  for (const legacyQ of ['hq', 'standard']) {
    const legacyRes = await rt.caps['playback.audio@1'].getAudioSource(SONG, legacyQ);
    assert.equal(legacyRes.unavailable, undefined, JSON.stringify(legacyRes));
    assert.equal(legacyRes.quality, 'aac-256');
    assert.equal(legacyRes.actualQuality, 'aac-256');
    assert.equal(legacyRes.codec, 'aac');
    assert.equal(legacyRes.isTrial, false);
  }
  assert.equal(p.log.status, beforeStatus, 'direct playback resolves never run pre-playback status probe');

  // Track without Hi-Res variant: hires returns quality_unsupported (never mislabels 48kHz as hires), and cached track metadata marks hires unavailable in quality picker.
  p.state.trackHasHires = false;
  const noHiresRes = await rt.caps['playback.audio@1'].getAudioSource(SONG, 'hires');
  assert.equal(noHiresRes.unavailable, true);
  assert.equal(noHiresRes.reason, 'quality_unsupported');
  // Unchanged sealedSession skips redundant coda.secrets.set disk writes.
  p.state.keepSealedStable = true;
  let secretWrites = 0;
  const origSet = secrets.api.set;
  secrets.api.set = (k, v) => { secretWrites += 1; return origSet(k, v); };
  await rt.caps['playback.audio@1'].getAudioSource(SONG, 'lossless');
  await rt.caps['playback.audio@1'].getAudioSource(SONG, 'aac-256');
  assert.equal(secretWrites, 0, 'unchanged sealedSession skips redundant secret disk writes');
  secrets.api.set = origSet;
  p.state.keepSealedStable = false;
  const qNoHires = await rt.caps['playback.audio@1'].getTrackQualities(SONG);
  assert.equal(qNoHires.qualities[0].id, 'hires');
  assert.equal(qNoHires.qualities[0].available, false);
  assert.match(qNoHires.qualities[0].reason, /高解析度/);
  assert.equal(qNoHires.qualities[1].id, 'lossless');
  assert.equal(qNoHires.qualities[1].available, true);
  assert.match(qNoHires.qualities[1].detail, /24-bit \/ 48 kHz/);
  p.state.trackHasHires = true;

  const previewSong = { id: '6771326787', data: { appleCatalogId: '6771326787', previewUrl: 'https://audio-ssl.itunes.apple.com/preview-test.m4a' } };
  const previewRes = await rt.caps['playback.audio@1'].getAudioSource(previewSong, 'preview');
  assert.equal(previewRes.unavailable, undefined, JSON.stringify(previewRes));
  assert.equal(previewRes.quality, 'higher');
  assert.equal(previewRes.isTrial, true);
  assert.equal(previewRes.url, 'https://audio-ssl.itunes.apple.com/preview-test.m4a');
  const unknownRes = await rt.caps['playback.audio@1'].getAudioSource(previewSong, 'dolby-unknown');
  assert.equal(unknownRes.unavailable, true);
  assert.equal(unknownRes.reason, 'quality_unsupported');
  assert.equal(p.log.info < 100, true);
  assert.equal(p.state.lastResolve.password, undefined, 'resolve never sends password');
  assert.ok(p.state.lastResolve.sealedSession.startsWith(p.prefix));

  // 4. Simulated plugin/client restart: fresh VM, fresh native module (no shared JS memory), same coda.secrets.
  const statusBeforeRestart = p.log.status;
  rt = boot(secrets, p.nativeHost);
  // Direct playback after restart goes straight to invokeToBlob without pre-playback probe!
  const fastRestartAudio = await rt.caps['playback.audio@1'].getAudioSource(SONG, 'lossless');
  assert.equal(fastRestartAudio.quality, 'lossless');
  assert.equal(fastRestartAudio.actualQuality, 'alac');
  assert.equal(fastRestartAudio.isTrial, false);
  assert.equal(p.log.begin, 1, 'no second login required after restart');
  // Separate restart checking getTrackQualities still probes online before advertising 无损.
  rt = boot(secrets, p.nativeHost);
  q = await rt.caps['playback.audio@1'].getTrackQualities(SONG);
  assert.equal(q.qualities[1].label, '无损', 'auto-restored after restart without login');
  assert.equal(q.qualities[1].available, true);
  assert.ok(p.log.status > statusBeforeRestart, 'restart restore runs an authenticated probe before advertising 无损');
  assert.equal(p.log.begin, 1, 'restart never calls login_begin again');
  const restoredAudio = await rt.caps['playback.audio@1'].getAudioSource(SONG, 'lossless');
  assert.equal(restoredAudio.quality, 'lossless');
  assert.equal(restoredAudio.actualQuality, 'alac');
  assert.equal(restoredAudio.isTrial, false);
  assert.equal(p.log.begin, 1, 'no second login required after restart');

  // 5. Explicit restoreSession({cookie: marker}) + validate get true on logged-in saved session.
  rt = boot(secrets, p.nativeHost);
  const restored = await rt.caps['auth@1'].restoreSession({ cookie: 'apple-store-session:v1' });
  assert.equal(restored.ok, true);
  assert.equal(restored.loggedIn, true);

  // 6. Token expiry: native returns login_required → plugin clears BOTH secret slots and locks hires/lossless.
  p.state.mode = 'login_required';
  rt = boot(secrets, p.nativeHost); // restart state check cache
  const profBefore = await rt.caps['auth@1'].getProfile({ cookie: 'apple-store-session:v1' });
  void profBefore;
  q = await rt.caps['playback.audio@1'].getTrackQualities(SONG);
  assert.equal(q.qualities[0].available, false, 'expired session locks hires');
  assert.equal(q.qualities[1].available, false, 'expired session locks lossless');
  assert.equal(q.qualities[2].label, '高质量');
  assert.equal(q.defaultQuality, 'aac-256');
  assert.equal(secrets.map.has(SESSION_SLOT), false, 'expired sealed session cleared');
  assert.equal(secrets.map.has(KEY_SLOT), false, 'expired AES key cleared together');
  assert.equal(await rt.caps['auth@1'].validate({ cookie: 'apple-store-session:v1' }), false);

  // 7. Network outage during probe: keep ciphertext+key for later retry, do NOT claim 无损 available.
  p.state.mode = 'normal';
  await rt.caps['auth@1'].storeLoginBegin({ email: 'fixture@example.test', password: SECRET_PW });
  const savedS = secrets.map.get(SESSION_SLOT);
  const savedK = secrets.map.get(KEY_SLOT);
  p.state.mode = 'network_error';
  rt = boot(secrets, p.nativeHost);
  q = await rt.caps['playback.audio@1'].getTrackQualities(SONG);
  assert.equal(q.qualities[1].available, false, 'offline probe must not advertise 无损 available');
  assert.equal(q.defaultQuality, 'aac-256');
  const afterSealed = secrets.map.get(SESSION_SLOT);
  assert.ok(typeof afterSealed === 'string' && afterSealed.startsWith(p.prefix), 'sealed session survives inconclusive network error');
  assert.equal(afterSealed.includes(SECRET_PW), false);
  if (p.isAes) assert.equal(secrets.map.get(KEY_SLOT), savedK, 'AES key survives inconclusive network error');
  assert.ok(savedS.startsWith(p.prefix));

  // 8. Logout clears both slots and cached track metadata.
  p.state.mode = 'normal';
  rt = boot(secrets, p.nativeHost);
  await rt.caps['playback.audio@1'].getTrackQualities(SONG);
  await rt.caps['auth@1'].logout();
  assert.equal(secrets.map.has(SESSION_SLOT), false);
  assert.equal(secrets.map.has(KEY_SLOT), false);
  assert.equal(secrets.denied, 0, 'plugin only wrote declared slots');
  assert.equal(secrets.map.size, 0);
}

async function testLoginErrorAndTwoFactor() {
  // Android-style headless Windows host (no interactive window) → two-step 2FA.
  const p = createPlatform('android');
  const secrets = makeSecrets({}, new Set([SESSION_SLOT, KEY_SLOT]));
  const rt = boot(secrets, p.nativeHost);
  const auth = rt.caps['auth@1'];

  p.state.mode = 'login_failed';
  const bad = await auth.storeLoginBegin({ email: 'fixture@example.test', password: 'wrong' });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'login_failed');
  assert.equal(secrets.map.size, 0, 'failed login persists nothing');
  assert.equal(JSON.stringify(bad).includes('wrong'), false, 'failed login never echoes password');

  // Wrong 6-digit code first keeps the challenge usable; second attempt succeeds.
  p.state.mode = 'wrong_then_ok';
  p.state.firstVerify = false;
  const SECRET_PW = 'pw-2fa-never-persist';
  const begin = await auth.storeLoginBegin({ email: 'fixture@example.test', password: SECRET_PW });
  assert.equal(begin.ok, false);
  assert.equal(begin.needsTwoFactor, true);
  assert.equal(begin.code, 'two_factor_required');
  assert.ok(begin.pendingToken && begin.challengeId === begin.pendingToken && begin.flowId === begin.pendingToken);
  assert.equal(begin.verifyMethod, 'storeLoginVerify');
  assert.equal(JSON.stringify(begin).includes(SECRET_PW), false, 'challenge never returns password');
  assert.equal(secrets.map.size, 0, 'pending 2FA challenge never stored in secrets');
  assert.equal(rt.storage.size, 0, 'pending 2FA challenge never stored in ordinary storage');
  const badCode = await auth.storeLoginVerify({ pendingToken: begin.pendingToken, code: '12345' });
  assert.equal(badCode.ok, false);
  assert.equal(badCode.needsTwoFactor, true);
  assert.equal(badCode.pendingToken, begin.pendingToken, 'live flag input keeps the same live challenge');
  assert.equal(p.log.verify, 0, 'malformed code rejected before native call');
  const wrong = await auth.storeLoginVerify({ pendingToken: begin.pendingToken, code: '000000' });
  assert.equal(wrong.ok, false);
  assert.equal(wrong.needsTwoFactor, true);
  assert.equal(p.log.verify, 1);
  assert.equal(wrong.code, 'two_factor_required');
  assert.equal(secrets.map.size, 0, 'wrong code does not persist');
  assert.equal(JSON.stringify(wrong).includes(SECRET_PW), false);
  assert.equal(wrong.pendingToken, begin.pendingToken, 'flow token survives challenge refresh');
  assert.equal(p.state.firstVerify, true, 'fake rotated state after first wrong code');
  const ok = await auth.storeLoginVerify({ pendingToken: begin.pendingToken, code: '654321' });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(ok.loggedIn, true);
  assert.equal(ok.credential, 'apple-store-session:v1');
  assert.equal(JSON.stringify(ok).includes(SECRET_PW), false);
  assert.ok(secrets.map.get(SESSION_SLOT).startsWith(AES_PREFIX));
  assert.ok(secrets.map.get(KEY_SLOT).startsWith(KEY_PREFIX));
  assert.equal(p.log.interactive, 0);
  // Reusing the completed token must fail closed, not replay a login.
  const replay = await auth.storeLoginVerify({ pendingToken: begin.pendingToken, code: '654321' });
  assert.equal(replay.ok, false);
  assert.equal(replay.code, 'login_required');

  // Standard auth@1.passwordLogin two-step on a headless/Android-like host: returns challenge, then verify works.
  const rt2 = boot(secrets, p.nativeHost);
  const auth2 = rt2.caps['auth@1'];
  p.state.mode = 'twofa';
  p.state.firstVerify = false;
  const viaPassword = await auth2.passwordLogin({ email: 'fixture@example.test', password: SECRET_PW });
  assert.equal(viaPassword.needsTwoFactor, true);
  assert.ok(viaPassword.pendingToken);
  assert.equal(p.log.interactive, 0, 'non-Windows host never invokes a GUI window');
  p.state.firstVerify = true;
  const verified = await auth2.passwordLogin({ email: 'fixture@example.test', password: SECRET_PW, twoFactor: '654321', pendingToken: viaPassword.pendingToken });
  assert.equal(verified.ok, true, JSON.stringify(verified));

  // Combined generic-host call: email + password + 6-digit code in ONE call without pendingToken.
  const rt3 = boot(secrets, p.nativeHost);
  p.state.mode = 'twofa';
  p.state.firstVerify = true;
  const combined = await rt3.caps['auth@1'].passwordLogin({ email: 'fixture@example.test', password: SECRET_PW, code: '654321' });
  assert.equal(combined.ok, true, JSON.stringify(combined));
  assert.equal(p.log.interactive, 0);
  // Combined with unknown code: challenge remains available for a follow-up verify.
  const rt4 = boot(secrets, p.nativeHost);
  p.state.firstVerify = false;
  const combinedWrong = await rt4.caps['auth@1'].passwordLogin({ email: 'fixture@example.test', password: SECRET_PW, twoFactor: '000000' });
  assert.equal(combinedWrong.needsTwoFactor, true);
  assert.ok(combinedWrong.pendingToken);
  p.state.firstVerify = true;
  const followup = await rt4.caps['auth@1'].storeLoginVerify({ pendingToken: combinedWrong.pendingToken, code: '654321' });
  assert.equal(followup.ok, true, JSON.stringify(followup));

  // Credential validation with marker uses the natively probed saved state.
  assert.equal(await rt4.caps['auth@1'].validate({ cookie: 'apple-store-session:v1' }), true);
  const profile = await rt4.caps['auth@1'].getProfile({ cookie: 'apple-store-session:v1' });
  assert.ok(profile && profile.storefront === '143465-2,31');
  const membership = await rt4.caps['auth@1'].getMembership({ cookie: 'apple-store-session:v1' });
  assert.equal(membership.isVip, true);
}

async function testWindowsInteractive() {
  // Windows-class host with interactive capability: a 2FA challenge returned by
  // store_login_begin is continued in the plugin DLL's own Win32 window, which
  // only receives the sealed pendingSession (not email/password).
  const p = createPlatform('windows');
  const secrets = makeSecrets({}, new Set([SESSION_SLOT, KEY_SLOT]));
  const realNative = p.nativeHost();
  const wrapped = { ...realNative, call: undefined, invoke: async (op, req, opts) => {
    if (op === 'store_login_interactive') {
      p.log.interactive += 1;
      assert.equal(req.password, undefined, 'password not resent to native interactive dialog');
      assert.ok(typeof req.pendingSession === 'string' && req.pendingSession.startsWith(DPAPI_PREFIX));
      assert.equal(req.email, undefined);
      return { ok: true, loggedIn: true, needsTwoFactor: false, storefront: '143465-2,31', sealedSession: DPAPI_PREFIX + 's:' + 'W'.repeat(64) + ':' + p.state.sealSeq };
    }
    if (op === 'info') {
      const info = await realNative.invoke(op, req, opts);
      info.storeInteractiveLogin = true;
      return info;
    }
    return realNative.invoke(op, req, opts);
  } };
  p.state.mode = 'twofa';
  p.state.firstVerify = true;
  const rtW = boot(secrets, () => wrapped);
  const r = await rtW.caps['auth@1'].passwordLogin({ email: 'fixture@example.test', password: 'pw-native-window' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(p.log.interactive, 1);
  assert.equal(p.log.verify, 0, 'interactive window handles the code, not JS verify');
  assert.ok(secrets.map.get(SESSION_SLOT).startsWith(DPAPI_PREFIX));
  assert.equal(secrets.map.has(KEY_SLOT), false);
  // Completed login is persisted; a later restart restores it without the dialog.
  p.state.mode = 'normal';
  const rtAfter = boot(secrets, p.nativeHost);
  const qAfter = await rtAfter.caps['playback.audio@1'].getTrackQualities(SONG);
  assert.equal(qAfter.qualities[1].label, '无损');
  assert.equal(qAfter.qualities[1].available, true);

  // Headless mode on same Windows package: interactive:false never opens dialog and returns a challenge token.
  p.state.mode = 'twofa';
  p.state.firstVerify = false;
  const rt2 = boot(secrets, p.nativeHost);
  const r2 = await rt2.caps['auth@1'].passwordLogin({ email: 'fixture@example.test', password: 'pw-native-window', interactive: false });
  assert.equal(r2.needsTwoFactor, true);
  assert.ok(r2.pendingToken);
  assert.equal(p.log.interactive, 1, 'interactive:false did not open the window');

  // A platform without interactive capability reports unsupported_op without touching native dialog.
  const pA = createPlatform('android');
  const rtA = boot(makeSecrets({}, new Set([SESSION_SLOT, KEY_SLOT])), pA.nativeHost);
  const unsupported = await rtA.caps['auth@1'].interactiveStoreLogin({});
  assert.equal(unsupported.ok, false);
  assert.equal(unsupported.code, 'unsupported_op');
  assert.equal(pA.log.interactive, 0);
  // storeLoginBegin still exposes the two-step challenge on a non-interactive package.
  pA.state.mode = 'twofa';
  pA.state.firstVerify = false;
  const directPending = await rtA.caps['auth@1'].storeLoginBegin({ email: 'fixture@example.test', password: 'pw-native-window' });
  assert.equal(directPending.needsTwoFactor, true);
  assert.ok(directPending.pendingToken);
}

async function testCrossSchemeSafety() {
  // AES envelope + missing key → cleared both slots and requests login, never pretends logged in.
  const p = createPlatform('android');
  const secrets = makeSecrets({ [SESSION_SLOT]: AES_PREFIX + 'c2VhbGVk', [KEY_SLOT]: KEY_PREFIX + 'C'.repeat(64) }, new Set([SESSION_SLOT, KEY_SLOT]));
  const rt = boot(secrets, p.nativeHost);
  const q = await rt.caps['playback.audio@1'].getTrackQualities(SONG);
  assert.equal(q.qualities.some((x) => x.id === 'alac'), false);
  // Current JS check is isStoreKey length, so native would reject invalid ciphertext; screen with no candidate before native? Verify native is called but never claims logged in.
  assert.equal(secrets.map.has(SESSION_SLOT), false, 'invalid/unreadable saved envelope cleared');
  assert.equal(secrets.map.has(KEY_SLOT), false, 'key cleared with unreadable session');

  // A DPAPI envelope seen by an AES native package is not accepted and is cleared.
  const p2 = createPlatform('android');
  const secrets2 = makeSecrets({ [SESSION_SLOT]: DPAPI_PREFIX + 'Q0lQSEVS', [KEY_SLOT]: KEY_PREFIX + 'D'.repeat(64) }, new Set([SESSION_SLOT, KEY_SLOT]));
  const rt2 = boot(secrets2, p2.nativeHost);
  const q2 = await rt2.caps['playback.audio@1'].getTrackQualities(SONG);
  assert.equal(q2.qualities.some((x) => x.id === 'alac'), false);
  assert.equal(p2.log.status, 0, 'scheme mismatch rejected by native scheme check without wrong-seal attempt');
  assert.equal(secrets2.map.size, 0);

  // No native host: saved ciphertext untouched, ALAC unavailable, no crash.
  const secrets3 = makeSecrets({ [SESSION_SLOT]: DPAPI_PREFIX + 'c2VhbGVk', [KEY_SLOT]: KEY_PREFIX + 'C'.repeat(64) }, new Set([SESSION_SLOT, KEY_SLOT]));
  const rt3 = boot(secrets3, null);
  const q3 = await rt3.caps['playback.audio@1'].getTrackQualities(SONG);
  assert.equal(q3.qualities.some((x) => x.id === 'alac'), false);
  assert.equal(secrets3.map.size, 2, 'no native host keeps saved session for next time');

  // Native with old v1.4.1-like info (no Store ops) and invokeToBlob: clear message, no ALAC.
  const pOld = createPlatform('windows');
  const oldNative = { info: async () => ({ ok: true, name: 'itunes-core', abiVersion: 1, qualities: ['aac-256'], alacPaused: true, ops: ['info', 'resolve_web_aac'] }), invoke: async () => ({ error: { code: 'unsupported_op', message: 'old' } }), invokeToBlob: async () => ({ error: { code: 'unsupported_op' } }) };
  const secrets4 = makeSecrets({ [SESSION_SLOT]: DPAPI_PREFIX + 'c2VhbGVk' }, new Set([SESSION_SLOT, KEY_SLOT]));
  const rt4 = boot(secrets4, () => oldNative);
  const oldAlac = await rt4.caps['playback.audio@1'].getAudioSource(SONG, 'alac');
  assert.equal(oldAlac.reason, 'quality_unsupported');
  assert.match(oldAlac.message, /无损 ALAC|invokeToBlob|原生变体/);
  assert.equal(secrets4.map.size, 1, 'old native host does not destroy saved secrets it cannot decrypt');
}

async function testAacLegacyAndTtmlCredits() {
  // Without saved unified session, legacy media-user-token plays AAC smoothly with needsRelogin hint, and legacy aac-256 works.
  const calls = [];
  const native = {
    isAvailable: () => true,
    async call(moduleId, op, req) {
      calls.push([moduleId, op, req]);
      if (op === 'resolve_web_aac') return { ok: true, relativePath: 'aac-6771326787-test.m4a', mimeType: 'audio/mp4', ext: 'm4a', quality: 'aac-256' };
      throw new Error('unexpected call ' + op);
    },
  };
  const rt = boot(makeSecrets({}, new Set([SESSION_SLOT, KEY_SLOT])), () => native, {
    net: {
      fetch: async (url) => {
        if (url.includes('/am-lyrics/1721454756.ttml')) {
          const ttml = '<tt><head><metadata><iTunesMetadata><songwriters><songwriter>&#21608;&#26480;&#20262;</songwriter><songwriter>&#x65B9;&#x6587;&#x5C71;</songwriter><songwriter>O&#39;Brien &#x2019; &amp;#39;&#0;&#xD800;&#x999999;</songwriter></songwriters></iTunesMetadata></metadata></head><body><div><p begin="00:05.00" end="00:09.00">你住的巷子里</p></div></body></tt>';
          return { ok: true, status: 200, text: async () => ttml, json: async () => ({}) };
        }
        if (url.includes('/am-lyrics/1721454799.ttml')) {
          const bigPad = 'x'.repeat(80000);
          const unclosedSpam = '<songwriter>unclosed'.repeat(200);
          const ttml = '<tt><head><metadata><songwriter>FrontWriter</songwriter>' + unclosedSpam + '</head><body>' + bigPad + '<songwriter>BeyondCapWriter</songwriter><p begin="00:01.00" end="00:02.00">ok</p></body></tt>';
          return { ok: true, status: 200, text: async () => ttml, json: async () => ({}) };
        }
        return { ok: false, status: 404, text: async () => '', json: async () => ({}) };
      },
    },
  });
  const restoredLegacy = rt.caps['auth@1'].restoreSession({ cookie: 'media-user-token=' + 't'.repeat(40) });
  assert.equal(restoredLegacy, undefined, 'legacy restore saves synchronously and returns undefined, no extra request');
  const q = await rt.caps['playback.audio@1'].getTrackQualities(SONG);
  assert.equal(q.defaultQuality, 'aac-256');
  assert.deepEqual(Array.from(q.qualities, (x) => x.id), ['hires', 'lossless', 'aac-256', 'higher']);
  assert.equal(q.qualities[0].available, false);
  assert.equal(q.qualities[1].available, false);
  assert.equal(q.qualities[1].needsRelogin, true);
  assert.equal(q.qualities[2].label, '高质量');
  assert.equal(q.qualities[2].available, true);
  assert.equal(q.qualities[2].needsRelogin, true);
  assert.match(q.qualities[2].detail, /请重新登录以解锁无损音质/);
  // Explicit lossless without Store session must never mislabel AAC as lossless; returns quality_unsupported so host auto-downgrades cleanly to aac-256.
  const losslessWithoutStore = await rt.caps['playback.audio@1'].getAudioSource(SONG, 'lossless');
  assert.equal(losslessWithoutStore.unavailable, true);
  assert.equal(losslessWithoutStore.reason, 'quality_unsupported');
  // On a modern host with invokeToBlob + legacy media-user-token only, lossless surfaces needsRelogin=true.
  const pModernLegacy = createPlatform('windows');
  const rtModernLegacy = boot(makeSecrets({}, new Set([SESSION_SLOT, KEY_SLOT])), pModernLegacy.nativeHost);
  rtModernLegacy.caps['auth@1'].restoreSession({ cookie: 'media-user-token=' + 't'.repeat(40) });
  const modernLossless = await rtModernLegacy.caps['playback.audio@1'].getAudioSource(SONG, 'lossless');
  assert.equal(modernLossless.unavailable, true);
  assert.equal(modernLossless.reason, 'quality_unsupported');
  assert.equal(modernLossless.needsRelogin, true);
  for (const legacyQ of ['hq', 'standard']) {
    const legacyAac = await rt.caps['playback.audio@1'].getAudioSource(SONG, legacyQ);
    assert.equal(legacyAac.quality, 'aac-256');
    assert.equal(legacyAac.actualQuality, 'aac-256');
    assert.equal(legacyAac.needsRelogin, true);
    assert.equal(legacyAac.isTrial, false);
  }
  const audio = await rt.caps['playback.audio@1'].getAudioSource(SONG, 'aac-256');
  assert.equal(audio.quality, 'aac-256');
  assert.equal(audio.isTrial, false);
  assert.ok(audio.url.startsWith('file://fake/aac-6771326787-test.m4a'));
  assert.ok(calls.length > 0 && calls[0][1] === 'resolve_web_aac');

  // TTML <songwriter> credit extraction supports numeric XML entities (decimal + hex) and bounds scan size.
  const lyr = await rt.caps['lyrics@1'].getLyrics({ id: '1721454756' });
  assert.equal(lyr.main.format, 'ttml');
  assert.match(lyr.main.text, /你住的巷子里/);
  assert.equal(lyr.lrc, "[00:00.00]词曲：周杰伦 / 方文山 / O'Brien ’ &#39;");
  assert.match(
    lyr.main.text,
    /<p begin="00:00\.000" end="00:00\.001">词曲：周杰伦 \/ 方文山 \/ O'Brien ’ &amp;#39;<\/p><p begin="00:05\.00"/,
    'TTML body also gets XML-escaped credit intro line for cross-platform clients',
  );

  const t0 = Date.now();
  const bigLyr = await rt.caps['lyrics@1'].getLyrics({ id: '1721454799' });
  assert.ok(Date.now() - t0 < 500, 'bounded TTML credit scan completes quickly');
  assert.equal(bigLyr.lrc, '[00:00.00]词曲：FrontWriter');

  // Namespaced <itunes:songwriter>, Apple Music /credits (CN & HK fallback & US), composerName fallback,
  // existing-credit dedup, and graceful no-credits passthrough — preserving verbatim <span> and x-bg backing vocals.
  const fakeDevTok = 'eyJ0eXAiOiJKV1QiLCJhbGciOiJFUzI1NiIs.' + 'x'.repeat(40) + '.' + 'y'.repeat(40);
  const rtCredits = boot(makeSecrets({}, new Set([SESSION_SLOT, KEY_SLOT])), null, {
    net: {
      fetch: async (url) => {
        if (url.startsWith('https://music.apple.com/cn/')) {
          return { ok: true, status: 200, text: async () => '<script src="assets/index~credits.js"></script>', json: async () => ({}) };
        }
        if (url === 'https://music.apple.com/assets/index~credits.js') {
          return { ok: true, status: 200, text: async () => 'const k="' + fakeDevTok + '";', json: async () => ({}) };
        }
        // 1) AMLL TTML without <songwriter> + CN 404 -> HK /credits 200 (like 《周杰伦 - 爱在西元前》 1721454235)
        if (url.includes('/am-lyrics/1721454235.ttml')) {
          const ttml = '<tt xmlns="http://www.w3.org/ns/ttml" xmlns:itunes="http://music.apple.com/lyric-ttml-internal" xmlns:ttm="http://www.w3.org/ns/ttml#metadata"><head><metadata><amll:meta key="musicName" value="爱在西元前"/></metadata></head><body><div begin="31.360"><p begin="31.360" end="34.866" ttm:agent="v1"><span begin="31.360" end="31.698">古</span><span begin="31.698" end="31.931">巴</span><span ttm:role="x-bg"><span begin="33.000" end="34.000">(和声)</span></span></p></div></body></tt>';
          return { ok: true, status: 200, text: async () => ttml, json: async () => ({}) };
        }
        if (url.includes('/v1/catalog/cn/songs/1721454235/credits')) {
          return { ok: false, status: 404, text: async () => '{}', json: async () => ({}) };
        }
        if (url.includes('/v1/catalog/hk/songs/1721454235/credits')) {
          return {
            ok: true,
            status: 200,
            text: async () => '{}',
            json: async () => ({
              data: [
                {
                  attributes: { kind: 'performer', title: '演出藝人' },
                  relationships: { 'credit-artists': { data: [{ attributes: { name: '周杰倫', roleNames: ['主唱', '鋼琴'] } }] } },
                },
                {
                  attributes: { kind: 'composer-and-lyrics', title: '作曲與填詞' },
                  relationships: {
                    'credit-artists': {
                      data: [
                        { attributes: { name: '周杰倫', roleNames: ['作曲'] } },
                        { attributes: { name: '方文山', roleNames: ['填詞'] } },
                        { attributes: { name: '林邁可', roleNames: ['編曲'] } },
                      ],
                    },
                  },
                },
                {
                  attributes: { kind: 'production-and-engineering', title: '製作與工程' },
                  relationships: {
                    'credit-artists': {
                      data: [{ attributes: { name: '周杰倫', roleNames: ['監製'] } }],
                    },
                  },
                },
              ],
            }),
          };
        }
        // 2) Official/namespaced <itunes:songwriters><itunes:songwriter> when /credits is 404
        if (url.includes('/am-lyrics/2000001.ttml')) {
          const ttml = '<tt xmlns:itunes="http://music.apple.com/lyric-ttml-internal"><head><metadata><itunes:songwriters><itunes:songwriter>周杰伦</itunes:songwriter><itunes:songwriter>方文山</itunes:songwriter></itunes:songwriters></metadata></head><body><div><p begin="10.0s" end="14.0s"><span begin="10.0s" end="11.0s">青</span><span begin="11.0s" end="14.0s">花</span></p></div></body></tt>';
          return { ok: true, status: 200, text: async () => ttml, json: async () => ({}) };
        }
        // 3) TTML already has intro credit <p> -> must not inject duplicate credit <p>
        if (url.includes('/am-lyrics/2000002.ttml')) {
          const ttml = '<tt><head><metadata><itunes:songwriter>方文山</itunes:songwriter></metadata></head><body><div><p begin="0.0s" end="2.0s">作词：方文山</p><p begin="10.0s" end="14.0s"><span begin="10.0s" end="11.0s">词</span></p></div></body></tt>';
          return { ok: true, status: 200, text: async () => ttml, json: async () => ({}) };
        }
        // 4) Track with no credits anywhere -> graceful passthrough
        if (url.includes('/am-lyrics/2000003.ttml')) {
          const ttml = '<tt><body><div><p begin="5.0s" end="8.0s"><span begin="5.0s" end="6.0s">纯</span></p></div></body></tt>';
          return { ok: true, status: 200, text: async () => ttml, json: async () => ({}) };
        }
        // 5) Track with Songwriter + Producer (English/CN roles)
        if (url.includes('/am-lyrics/1122782283.ttml')) {
          const ttml = '<tt><body><div><p begin="20.0s" end="24.0s"><span begin="20.0s" end="21.0s">Look</span></p></div></body></tt>';
          return { ok: true, status: 200, text: async () => ttml, json: async () => ({}) };
        }
        if (url.includes('/v1/catalog/cn/songs/1122782283/credits')) {
          return {
            ok: true,
            status: 200,
            text: async () => '{}',
            json: async () => ({
              data: [
                {
                  attributes: { kind: 'composer-and-lyrics' },
                  relationships: {
                    'credit-artists': {
                      data: [
                        { attributes: { name: 'Chris Martin', roleNames: ['词曲作者'] } },
                        { attributes: { name: 'Guy Berryman', roleNames: ['Songwriter'] } },
                      ],
                    },
                  },
                },
                {
                  attributes: { kind: 'production-and-engineering' },
                  relationships: {
                    'credit-artists': {
                      data: [{ attributes: { name: 'Ken Nelson', roleNames: ['Producer'] } }],
                    },
                  },
                },
              ],
            }),
          };
        }
        return { ok: false, status: 404, text: async () => '', json: async () => ({}) };
      },
    },
  });

  const aiZai = await rtCredits.caps['lyrics@1'].getLyrics({ id: '1721454235' });
  assert.equal(aiZai.main.format, 'ttml');
  assert.equal(
    aiZai.lrc,
    '[00:00.00]作词：方文山\n[00:00.00]作曲：周杰倫\n[00:00.00]编曲：林邁可\n[00:00.00]监制：周杰倫',
  );
  assert.match(aiZai.main.text, /<p begin="00:00\.000" end="00:00\.001">作词：方文山<\/p>/);
  assert.match(aiZai.main.text, /<p begin="00:00\.000" end="00:00\.001">作曲：周杰倫<\/p>/);
  assert.match(aiZai.main.text, /<span begin="31\.360" end="31\.698">古<\/span>/, 'verbatim span preserved');
  assert.match(aiZai.main.text, /<span ttm:role="x-bg"><span begin="33\.000" end="34\.000">\(和声\)<\/span><\/span>/, 'backing vocal preserved');
  assert.equal(aiZai.lrc.includes('主唱'), false, 'performer instruments excluded');

  const nsWriter = await rtCredits.caps['lyrics@1'].getLyrics({ id: '2000001' });
  assert.equal(nsWriter.lrc, '[00:00.00]词曲：周杰伦 / 方文山');
  assert.match(nsWriter.main.text, /<p begin="00:00\.000" end="00:00\.001">词曲：周杰伦 \/ 方文山<\/p><p begin="10\.0s"/);

  const alreadyHasCredit = await rtCredits.caps['lyrics@1'].getLyrics({ id: '2000002' });
  assert.equal(alreadyHasCredit.main.text.match(/begin="00:00\.000"/g), null, 'existing intro credit in TTML is not duplicated');

  const noCredits = await rtCredits.caps['lyrics@1'].getLyrics({ id: '2000003' });
  assert.equal(noCredits.lrc, noCredits.main.text, 'no fabricated credits when absent');
  assert.equal(noCredits.main.text.includes('词曲：'), false);

  const composerFallback = await rtCredits.caps['lyrics@1'].getLyrics({
    id: '2000003',
    data: { composerName: '陈奕迅 & 林夕' },
  });
  assert.equal(composerFallback.lrc, '[00:00.00]词曲：陈奕迅 / 林夕');

  const yellow = await rtCredits.caps['lyrics@1'].getLyrics({ id: '1122782283' });
  assert.equal(yellow.lrc, '[00:00.00]词曲：Chris Martin / Guy Berryman\n[00:00.00]制作人：Ken Nelson');

  // Selecting 'aac-256' falls back smoothly to resolve_web_aac if Store Enhanced HLS AAC returns unavailable while media-user-token is present,
  // while 'lossless' never mislabels AAC as lossless.
  const pFallback = createPlatform('windows');
  const fbSecrets = makeSecrets({}, new Set([SESSION_SLOT, KEY_SLOT]));
  const baseNative = pFallback.nativeHost();
  const failingStoreNative = {
    ...baseNative,
    async call(moduleId, op, req, opts) {
      if (op === 'resolve_web_aac') {
        return { ok: true, relativePath: 'aac-6771326787-fb.m4a', mimeType: 'audio/mp4', ext: 'm4a', quality: 'aac-256' };
      }
      return baseNative.call(moduleId, op, req, opts);
    },
    async invokeToBlob() {
      return { result: { ok: false, code: 'track_unavailable', message: 'store unavailable for test track' } };
    },
  };
  const rtFb = boot(fbSecrets, () => failingStoreNative);
  await rtFb.caps['auth@1'].storeLoginBegin({ email: 'fixture@example.test', password: 'pw-fb-test' });
  rtFb.caps['auth@1'].restoreSession({ cookie: 'media-user-token=' + 't'.repeat(40) });
  const fbLossless = await rtFb.caps['playback.audio@1'].getAudioSource(SONG, 'lossless');
  assert.equal(fbLossless.unavailable, true, 'lossless must not mislabel AAC when Store ALAC fails');
  assert.equal(fbLossless.reason, 'track_unavailable');
  const fbAac = await rtFb.caps['playback.audio@1'].getAudioSource(SONG, 'aac-256');
  assert.equal(fbAac.unavailable, undefined, JSON.stringify(fbAac));
  assert.equal(fbAac.quality, 'aac-256');
  assert.equal(fbAac.actualQuality, 'aac-256');
  assert.equal(fbAac.codec, 'aac');
  assert.equal(fbAac.isTrial, false);
  assert.ok(fbAac.url.startsWith('file://fake/aac-6771326787-fb.m4a'));
}

async function testTwoFactorChannelsAndSanitizedPrompts() {
  const p = createPlatform('android');
  const secrets = makeSecrets({}, new Set([SESSION_SLOT, KEY_SLOT]));
  const rt = boot(secrets, p.nativeHost);
  const auth = rt.caps['auth@1'];
  assert.equal(auth.twoFactorChallenge.supportsResend, true);
  assert.equal(auth.twoFactorChallenge.supportsChannelSwitch, true);
  assert.equal(auth.twoFactorChallenge.sendMethod, 'sendTwoFactorCode');
  assert.equal(typeof auth.sendTwoFactorCode, 'function');
  assert.equal(typeof auth.storeLoginSendCode, 'function');

  p.state.mode = 'twofa';
  p.state.firstVerify = true;
  const SECRET_PW = 'pw-channel-switch-secret';
  const begin = await auth.storeLoginBegin({ email: 'fixture@example.test', password: SECRET_PW });
  assert.equal(begin.needsTwoFactor, true);
  assert.equal(begin.sendMethod, 'sendTwoFactorCode');
  assert.equal(begin.activeChannel, 'trusted_device');
  assert.equal(p.log.begin, 1, 'storeLoginBegin calls native store_login_begin exactly once');
  assert.equal(p.log.sendCode, 0, 'storeLoginBegin never invokes store_login_send_code automatically');
  assert.ok(Array.isArray(begin.verificationChannels) && begin.verificationChannels.length === 2);
  // 严禁把内部开发调试方法名暴露给最终用户
  assert.doesNotMatch(begin.message, /auth@1\.|storeLoginVerify|passwordLogin|pendingToken|twoFactor/);

  // 切换到手机短信验证：自动拉取脱敏手机号并发送至默认号码
  const sms1 = await auth.sendTwoFactorCode({ pendingToken: begin.pendingToken, channel: 'sms' });
  assert.equal(sms1.needsTwoFactor, true);
  assert.equal(sms1.codeSent, true);
  assert.equal(sms1.activeChannel, 'sms');
  assert.equal(sms1.activeTargetId, '1');
  assert.equal(sms1.resendCooldownSec, 60);
  assert.match(sms1.message, /\+86 ••• •••• ••11/);
  assert.doesNotMatch(sms1.message, /auth@1\.|storeLoginVerify|passwordLogin|pendingToken/);
  assert.equal(JSON.stringify(sms1).includes(SECRET_PW), false);
  const smsChannel = sms1.verificationChannels.find((c) => c.id === 'sms');
  assert.equal(smsChannel.targets.length, 2);
  assert.equal(smsChannel.targets[0].selected, true);

  // 通过通用 passwordLogin challengeAction 切换到第二个受信任手机号
  const sms2 = await auth.passwordLogin({
    pendingToken: begin.pendingToken,
    challengeAction: 'switch_channel',
    channel: 'sms',
    targetId: '2',
  });
  assert.equal(sms2.needsTwoFactor, true);
  assert.equal(sms2.codeSent, true);
  assert.equal(sms2.activeTargetId, '2');
  assert.match(sms2.message, /\+86 ••• •••• ••22/);

  // 切换回受信任设备重发
  const pushResend = await auth.storeLoginSendCode({ pendingToken: begin.pendingToken, channel: 'trusted_device' });
  assert.equal(pushResend.needsTwoFactor, true);
  assert.equal(pushResend.codeSent, true);
  assert.equal(pushResend.activeChannel, 'trusted_device');

  // 频控失败保留挑战且不丢失 pendingToken
  p.state.sendCodeMode = 'rate_limited';
  const limited = await auth.sendTwoFactorCode({ pendingToken: begin.pendingToken, channel: 'sms' });
  assert.equal(limited.needsTwoFactor, true);
  assert.equal(limited.codeSent, false);
  assert.equal(limited.code, 'rate_limited');
  assert.equal(limited.pendingToken, begin.pendingToken);
  p.state.sendCodeMode = 'ok';

  // 最终输入 6 位验证码成功完成登录
  const verified = await auth.storeLoginVerify({ pendingToken: begin.pendingToken, code: '654321' });
  assert.equal(verified.ok, true);
  assert.equal(verified.loggedIn, true);

  // 向后兼容：旧原生二进制不支持 store_login_send_code 时，给出友好引导且保留挑战
  const pOld = createPlatform('windows');
  pOld.state.supportsSendCode = false;
  pOld.state.mode = 'twofa';
  const rtOld = boot(makeSecrets({}, new Set([SESSION_SLOT, KEY_SLOT])), pOld.nativeHost);
  const oldBegin = await rtOld.caps['auth@1'].storeLoginBegin({ email: 'fixture@example.test', password: SECRET_PW });
  assert.equal(oldBegin.needsTwoFactor, true);
  assert.equal(oldBegin.verificationChannels[0].canSend, false);
  const oldResend = await rtOld.caps['auth@1'].sendTwoFactorCode({ pendingToken: oldBegin.pendingToken, channel: 'sms' });
  assert.equal(oldResend.needsTwoFactor, true);
  assert.equal(oldResend.codeSent, false);
  assert.equal(oldResend.code, 'unsupported_op');
  assert.equal(oldResend.pendingToken, oldBegin.pendingToken);
  assert.doesNotMatch(oldResend.message, /auth@1\.|storeLoginVerify|passwordLogin/);
}

for (const platform of ['windows', 'android']) {
  await testWindowsAndAes(platform);
  console.log('[OK] store session/seal/restore/ALAC fixture:', platform);
}
await testLoginErrorAndTwoFactor();
console.log('[OK] two-step login_begin/login_verify + host-headless flows');
await testTwoFactorChannelsAndSanitizedPrompts();
console.log('[OK] two-factor push resend, SMS channel switch, sanitized prompts & old-native fallback');
await testWindowsInteractive();
console.log('[OK] Windows self-contained interactive dialog continuation');
await testCrossSchemeSafety();
console.log('[OK] cross-scheme / missing-key / old-native fail-closed behavior');
await testAacLegacyAndTtmlCredits();
console.log('[OK] legacy AAC fallback, needsRelogin hint, and TTML songwriter credits');
await testManifest();
console.log('[OK] v1.4.6 manifest / secrets / permissions');
console.log('[OK] v1.4.6 plugin unified quality & cross-platform verification passed');
