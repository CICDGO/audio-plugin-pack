// Apple Music 全能力 .codaplugin 扩展：接入官方 AMP API、iTunes Search、iCloud 资料库歌单分组、AMLL 与官方 TTML 歌词。

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';
// 可选外部 Hub 来源；默认留空，双端优先通过通用宿主原语（coda.native + coda.media）加载插件自带原生核心，零 Node.js 运行。
const DRM_SERVICE_ORIGIN = '';
const APPLE_OFFICIAL_LOGIN_URL = 'https://music.apple.com/cn/login';

function extractMediaUserToken(raw) {
  const trimmed = String(raw || '').trim().replace(/^["']|["']$/g, '');
  if (!trimmed) return '';
  // MusicKit 授权流程已停用，只接受 music.apple.com 网页会话的 media-user-token。
  if (trimmed.startsWith('musickit-v1:')) return '';
  const parts = trimmed.split(';');
  for (let i = 0; i < parts.length; i++) {
    const eq = parts[i].indexOf('=');
    if (eq > 0) {
      const k = parts[i].slice(0, eq).trim().toLowerCase();
      if (k === 'media-user-token' || k === 'music-user-token') {
        const val = parts[i].slice(eq + 1).trim().replace(/^["']|["']$/g, '');
        if (val.length >= 20) return val;
      }
    }
  }
  if (trimmed.indexOf(';') < 0 && trimmed.length >= 20) return trimmed;
  return '';
}

function catalogTrackId(song) {
  const raw = song && song.data && song.data.appleCatalogId
    ? song.data.appleCatalogId
    : (song && song.id);
  const id = String(raw || '').trim();
  return /^[1-9]\d{0,18}$/.test(id) ? id : '';
}

function activate(coda) {
  let savedCookie = '';
  let accountRegion = '';
  let pendingRegion = null;
  const STORE_SECRET_SLOT = 'apple_store_session_v1';
  const STORE_KEY_SLOT = 'apple_store_session_key_v1';
  const STORE_SESSION_MARKER = 'apple-store-session:v1';
  const STORE_RESOLVE_TIMEOUT_MS = 60000;
  const STORE_INTERACTIVE_TIMEOUT_MS = 300000;
  const STORE_LOGIN_FLOW_TTL_MS = 10 * 60 * 1000;
  const STORE_PROBE_TTL_MS = 5 * 60 * 1000;
  const TRACK_META_TTL_MS = 2 * 60 * 1000;
  const NATIVE_INFO_TTL_MS = 60 * 1000;
  const STORE_KEY_PREFIX = 'coda-aes256gcm-v1-key:';
  const STORE_SEAL_SCHEMES = {
    'windows-dpapi-v1': { id: 'windows-dpapi-v1', prefix: 'coda-dpapi-v1:', needsKey: false },
    'ring-aes256gcm-v1': { id: 'ring-aes256gcm-v1', prefix: 'coda-aes256gcm-v1:', needsKey: true },
  };
  const storeSession = {
    sealed: '',
    key: '',
    scheme: '',
    loggedIn: false,
    storefront: '',
    onlineVerified: false,
    checkedAt: 0,
    pending: '',
  };
  const storeLoginFlows = new Map();
  const trackMetaCache = new Map();
  let storeFlowSequence = 0;
  let storeEpoch = 0;
  let storeRestorePromise = null;
  let nativeInfoCache = null;
  let nativeInfoCachedAt = 0;

  async function storefront() {
    if (!savedCookie) return 'cn';
    if (accountRegion) return accountRegion;
    const session = savedCookie;
    if (!pendingRegion) {
      pendingRegion = verifyProfile(session).then(({ profile }) => {
        if (session === savedCookie) accountRegion = profile.storefront;
      }).catch(() => {}).finally(() => {
        if (session === savedCookie) pendingRegion = null;
      });
    }
    await pendingRegion;
    return accountRegion || 'cn';
  }

  function setSession(value) {
    if (savedCookie === value) return;
    savedCookie = value;
    accountRegion = '';
    pendingRegion = null;
  }

  let cachedDevToken = '';
  let cachedAt = 0;
  let pendingDevToken = null;

  async function getDevToken(forceRefresh) {
    const now = Date.now();
    if (!forceRefresh && cachedDevToken && now - cachedAt < 12 * 3600 * 1000) return cachedDevToken;
    if (!forceRefresh && !cachedDevToken && coda.storage) {
      try {
        const storedTok = String(coda.storage.get('amp_dev_token', '') || '');
        const storedAt = Number(coda.storage.get('amp_dev_token_at', 0) || 0);
        if (storedTok.length > 80 && now - storedAt < 12 * 3600 * 1000) {
          cachedDevToken = storedTok;
          cachedAt = storedAt;
          return storedTok;
        }
      } catch (_e) {}
    }
    if (!forceRefresh && pendingDevToken) return pendingDevToken;
    const task = (async () => {
      try {
        let scriptPath = '';
        const entryPages = ['https://music.apple.com/cn/search', 'https://music.apple.com/cn/new'];
        for (let i = 0; i < entryPages.length && !scriptPath; i++) {
          try {
            const html = await (await coda.net.fetch(entryPages[i], {
              cookies: false, headers: { 'User-Agent': UA }, timeout: 9000,
            })).text();
            const m = html.match(/assets\/index[~-][^"'\s]+\.js/);
            if (m && m[0]) scriptPath = m[0];
          } catch (_e) {}
        }
        if (!scriptPath) return '';
        const jsText = await (await coda.net.fetch('https://music.apple.com/' + scriptPath, {
          cookies: false, headers: { 'User-Agent': UA, Referer: 'https://music.apple.com/' }, timeout: 12000,
        })).text();
        const marker = 'eyJ0eXAiOiJKV1QiLCJhbGciOiJFUzI1NiIs';
        const s = jsText.indexOf(marker);
        if (s < 0) return '';
        const tail = jsText.slice(s);
        const q1 = tail.indexOf('"'), q2 = tail.indexOf("'");
        const e = q1 >= 0 && q2 >= 0 ? Math.min(q1, q2) : (q1 >= 0 ? q1 : q2);
        const tok = e > 0 ? tail.slice(0, e) : '';
        if (tok.length > 80 && tok.split('.').length === 3) {
          cachedDevToken = tok;
          cachedAt = Date.now();
          try {
            if (coda.storage) {
              coda.storage.set('amp_dev_token', tok);
              coda.storage.set('amp_dev_token_at', cachedAt);
            }
          } catch (_e) {}
          return tok;
        }
      } catch (_e) {}
      return '';
    })();
    pendingDevToken = task;
    try {
      return await task;
    } finally {
      if (pendingDevToken === task) pendingDevToken = null;
    }
  }

  async function ampRequest(method, pathAndQuery, mutToken, bodyObj, allowRetry, timeoutMs) {
    // 统一使用 music.apple.com 公开网页身份与 media-user-token 凭据。
    const devToken = await getDevToken(false);
    if (!devToken) throw new Error('无法连接 Apple Music 官方服务');
    const headers = {
      'User-Agent': UA,
      Authorization: 'Bearer ' + devToken,
      Origin: 'https://music.apple.com',
      Referer: 'https://music.apple.com/',
    };
    if (mutToken) headers['Media-User-Token'] = mutToken;
    const opts = { method, cookies: false, headers, timeout: Number(timeoutMs) || 10000 };
    if (bodyObj !== undefined) opts.json = bodyObj;
    const res = await coda.net.fetch('https://amp-api.music.apple.com' + pathAndQuery, opts);
    if ((res.status === 401 || res.status === 403) && allowRetry !== false) {
      cachedDevToken = '';
      cachedAt = 0;
      const fresh = await getDevToken(true);
      if (fresh) return ampRequest(method, pathAndQuery, mutToken, bodyObj, false, timeoutMs);
    }
    if (res.status === 401 || res.status === 403) {
      throw new Error('Apple Music 会话已失效，请重新授权');
    }
    if (!res.ok) throw new Error('Apple Music 返回状态码 ' + res.status);
    if (method === 'GET') return res.json();
    if (res.status === 204) return null;
    return typeof res.json === 'function' ? res.json().catch(() => null) : null;
  }

  async function ampGet(pathAndQuery, mutToken, allowRetry, timeoutMs) {
    return ampRequest('GET', pathAndQuery, mutToken, undefined, allowRetry, timeoutMs);
  }

  async function verifyProfile(rawCookie) {
    const mt = extractMediaUserToken(rawCookie);
    if (!mt) throw new Error('缺少有效的 Apple Music 授权');
    const data = await ampGet('/v1/me/storefront?l=zh-Hans-CN', mt, true);
    const sf = data && Array.isArray(data.data) ? data.data[0] : null;
    if (!sf || typeof sf.id !== 'string' || !/^[a-z]{2}$/i.test(sf.id)) throw new Error('无法确认 Apple Music 账号区域，请重新授权');
    const sfId = sf.id.toUpperCase();
    const sfName = String((sf.attributes && sf.attributes.name) || 'Apple Music');
    let isVip = false;
    try {
      const account = await ampGet('/v1/me/account?meta=subscription&l=zh-Hans-CN', mt, false);
      const sub = account && account.meta && account.meta.subscription;
      if (sub && sub.active === true && sub.can_play_catalog_content !== false && sub.canPlayCatalogContent !== false) {
        isVip = true;
      }
    } catch (_e) {}
    const hasUnifiedSession = Boolean(storeSession.loggedIn || storeSession.sealed || storeSecretGet(STORE_SECRET_SLOT));
    const needsRelogin = !hasUnifiedSession;
    const reloginMessage = needsRelogin ? '请重新登录以解锁无损音质' : '';
    return {
      profile: {
        nickname: 'Apple Music (' + sfName + ')',
        storefront: sfId.toLowerCase(),
        ...(needsRelogin ? { needsRelogin: true, reloginMessage } : {}),
      },
      membership: {
        isVip,
        label: isVip
          ? ('Apple Music · ' + sfId + (needsRelogin ? '（重新登录解锁无损）' : ''))
          : ('Apple Music · ' + sfId),
        ...(needsRelogin ? { needsRelogin: true, reloginMessage } : {}),
      },
    };
  }

  // iTunes 公开搜索在大陆目录可能返回空列表，目录查询和播放器地区分开处理。
  function publicCountry(region) {
    return region === 'cn' ? 'HK' : region.toUpperCase();
  }

  const NATIVE_MODULE_ID = 'core';
  const B64_CHUNK_CHARS = 699048; // 4 的倍数，约 512 KiB 解码字节

  function hasMediaBlobChannel() {
    return Boolean(
      coda.media &&
      ((typeof coda.media.createAudioBlob === 'function' &&
        typeof coda.media.appendAudioChunk === 'function' &&
        typeof coda.media.finishAudioBlob === 'function') ||
        typeof coda.media.publishAudio === 'function'),
    );
  }

  function hasLocalFileMediaChannel() {
    return Boolean(coda.media && typeof coda.media.publishLocalFile === 'function');
  }

  function hasMediaChannel() {
    return hasLocalFileMediaChannel() || hasMediaBlobChannel();
  }

  async function detectNativeCoreMode() {
    if (!coda.native || !hasMediaChannel()) return '';
    if (typeof coda.native.call === 'function') {
      if (typeof coda.native.isAvailable !== 'function') return 'call';
      try {
        const ok = await Promise.resolve(coda.native.isAvailable(NATIVE_MODULE_ID));
        if (ok !== false) return 'call';
      } catch (_e) {}
    }
    if (typeof coda.native.invoke === 'function') {
      if (typeof coda.native.info !== 'function') return 'invoke';
      try {
        const info = unwrapNativeReply(await Promise.resolve(coda.native.info()));
        if (info && typeof info === 'object') {
          nativeInfoCache = info;
          nativeInfoCachedAt = Date.now();
          return 'invoke';
        }
      } catch (_e) {}
    }
    return '';
  }

  function unwrapNativeReply(raw) {
    if (
      raw && typeof raw === 'object' && raw.ok &&
      typeof raw.ok === 'object' && !Array.isArray(raw.ok)
    ) return raw.ok;
    return raw;
  }

  async function nativeInvokeCore(mode, op, payload, options) {
    if (mode === 'call' && coda.native && typeof coda.native.call === 'function') {
      return await coda.native.call(NATIVE_MODULE_ID, op, payload || {}, options || {});
    }
    if (mode === 'invoke' && coda.native && typeof coda.native.invoke === 'function') {
      return await coda.native.invoke(op, payload || {}, options || {});
    }
    throw new Error('native-unavailable');
  }

  async function getNativeCoreInfo(force) {
    if (!coda.native) return null;
    const now = Date.now();
    if (!force && nativeInfoCache && now - nativeInfoCachedAt < NATIVE_INFO_TTL_MS) return nativeInfoCache;
    try {
      if (typeof coda.native.info === 'function') {
        const info = unwrapNativeReply(await Promise.resolve(coda.native.info()));
        if (info && typeof info === 'object') {
          nativeInfoCache = info;
          nativeInfoCachedAt = now;
          return info;
        }
        return null;
      }
      const mode = await detectNativeCoreMode();
      if (mode === 'call' && typeof coda.native.call === 'function') {
        const info = unwrapNativeReply(await coda.native.call(NATIVE_MODULE_ID, 'info', {}, {}));
        if (info && typeof info === 'object') {
          nativeInfoCache = info;
          nativeInfoCachedAt = now;
          return info;
        }
      }
    } catch (_e) {}
    return null;
  }

  function isStoreKey(value) {
    return typeof value === 'string' &&
      value.startsWith(STORE_KEY_PREFIX) &&
      value.length >= STORE_KEY_PREFIX.length + 32 &&
      value.length <= 256;
  }

  function nativeErrorCode(raw) {
    let code = '';
    let message = '';
    if (raw && typeof raw === 'object') {
      const nested = raw.error && typeof raw.error === 'object' ? raw.error : raw;
      if (nested && typeof nested.code === 'string' && nested.code !== 'native-error') code = nested.code;
      if (!code && nested && typeof nested.reason === 'string') code = nested.reason;
      message = String((raw && raw.message) || (nested && nested.message) || '');
    } else {
      message = String(raw || '');
    }
    const known = ['login_required', 'login_failed', 'two_factor_required', 'login_cancelled',
      'vip_required', 'track_unavailable', 'drm_protected', 'network_error',
      'quality_unsupported', 'rate_limited', 'decrypt_failed', 'native_transport_required',
      'store_unavailable', 'secret_store_failed', 'unsupported_op', 'invalid_argument'];
    if (code && known.includes(code)) return code;
    for (const item of known) {
      if (message.startsWith(item + ':') || message.includes(' ' + item + ':') || message === item) return item;
    }
    return code || 'unavailable';
  }

  function nativeStoreScheme(info) {
    if (!info || typeof info !== 'object') return null;
    if (info.alacPaused !== false) return null;
    if (!Array.isArray(info.qualities) || !info.qualities.includes('alac')) return null;
    if (!(coda.native && typeof coda.native.invokeToBlob === 'function')) return null;
    const ops = Array.isArray(info.ops) ? info.ops : (Array.isArray(info.methods) ? info.methods : []);
    for (const required of ['store_session_status', 'store_resolve_alac', 'store_login_begin', 'store_login_verify']) {
      if (!ops.includes(required)) return null;
    }
    const advertised = Array.isArray(info.storeSealSchemes) && info.storeSealSchemes.length
      ? info.storeSealSchemes
      : [info.storePersistence];
    const ids = advertised.filter((id) => typeof id === 'string' && Object.prototype.hasOwnProperty.call(STORE_SEAL_SCHEMES, id));
    if (!ids.length) return null;
    const selected = ids.includes(info.storePersistence) ? info.storePersistence : ids[0];
    const base = STORE_SEAL_SCHEMES[selected];
    return {
      id: base.id,
      prefix: base.prefix,
      needsKey: base.needsKey,
      interactive: Boolean(info.storeInteractiveLogin),
      twoStep: info.storeTwoStepLogin !== false,
      supportsSendCode: ops.includes('store_login_send_code'),
    };
  }

  function nativeStoreCapable(info) {
    return Boolean(nativeStoreScheme(info));
  }

  function isSealedForScheme(value, scheme) {
    return typeof value === 'string' && Boolean(scheme) &&
      value.startsWith(scheme.prefix) &&
      value.length > scheme.prefix.length + 16 &&
      value.length <= 24 * 1024 * 1024;
  }

  function storeSecretGet(slot) {
    try {
      if (coda.secrets && typeof coda.secrets.get === 'function') {
        const value = coda.secrets.get(slot);
        return typeof value === 'string' ? value.trim() : '';
      }
    } catch (_e) {}
    return '';
  }

  function storeSecretSet(slot, value) {
    try {
      if (!coda.secrets || typeof coda.secrets.set !== 'function') return false;
      const result = coda.secrets.set(slot, value);
      return result !== false;
    } catch (_e) {
      return false;
    }
  }

  function storeSecretRemove(slot) {
    try {
      if (coda.secrets && typeof coda.secrets.remove === 'function') {
        coda.secrets.remove(slot);
        return true;
      }
      if (coda.secrets && typeof coda.secrets.set === 'function') {
        coda.secrets.set(slot, '');
        return true;
      }
    } catch (_e) {}
    return false;
  }

  // Persist only sealed envelopes and (on AES platforms) the separate session
  // key into host-declared coda.secrets slots. Never persists plaintext state,
  // passwords, pending-login credentials, or the browser media-user-token.
  function persistStoreSession(res, scheme, fallback) {
    if (!res || typeof res !== 'object' || !scheme) return false;
    const sealed = typeof res.sealedSession === 'string' ? res.sealedSession.trim() : '';
    if (!isSealedForScheme(sealed, scheme)) return false;
    let key = '';
    if (scheme.needsKey) {
      if (isStoreKey(res.sessionKey)) key = res.sessionKey.trim();
      else if (fallback && isStoreKey(fallback.key)) key = fallback.key;
      else return false;
    }
    const prevKey = storeSession.key;
    const prevSealed = storeSession.sealed;
    if (sealed === prevSealed && (!scheme.needsKey || key === prevKey) && storeSession.scheme === scheme.id) {
      return true;
    }
    const prevStoredKey = storeSecretGet(STORE_KEY_SLOT);
    if (scheme.needsKey) {
      if (!storeSecretSet(STORE_KEY_SLOT, key)) return false;
    }
    if (!storeSecretSet(STORE_SECRET_SLOT, sealed)) {
      if (scheme.needsKey) {
        if (isStoreKey(prevStoredKey)) storeSecretSet(STORE_KEY_SLOT, prevStoredKey);
        else storeSecretRemove(STORE_KEY_SLOT);
      }
      return false;
    }
    if (!scheme.needsKey) {
      // Switching platforms/leaving an old AES key behind would be stale secret material.
      if (prevStoredKey) storeSecretRemove(STORE_KEY_SLOT);
      if (storeSession.key) storeSecretRemove(STORE_KEY_SLOT);
    }
    storeSession.sealed = sealed;
    storeSession.key = key;
    storeSession.scheme = scheme.id;
    void prevSealed;
    return true;
  }

  function cleanupStoreLoginFlows() {
    const now = Date.now();
    for (const [id, flow] of storeLoginFlows) {
      if (!flow || flow.expiresAt <= now || flow.epoch !== storeEpoch) storeLoginFlows.delete(id);
    }
  }

  function clearStoreLoginFlows() {
    // Pending challenge ciphertext and its ephemeral AES key exist in memory only.
    storeLoginFlows.clear();
  }

  function clearStoredSession() {
    storeEpoch += 1;
    storeSession.sealed = '';
    storeSession.key = '';
    storeSession.scheme = '';
    storeSession.loggedIn = false;
    storeSession.storefront = '';
    storeSession.onlineVerified = false;
    storeSession.warning = '';
    storeSession.checkedAt = Date.now();
    storeSession.pending = '';
    trackMetaCache.clear();
    clearStoreLoginFlows();
    storeSecretRemove(STORE_SECRET_SLOT);
    storeSecretRemove(STORE_KEY_SLOT);
  }

  function loadStoredSession(scheme) {
    let sealed = isSealedForScheme(storeSession.sealed, scheme) ? storeSession.sealed : '';
    let reason = '';
    if (!sealed && storeSession.sealed) reason = 'scheme_mismatch';
    if (!sealed) {
      const storedSealed = storeSecretGet(STORE_SECRET_SLOT);
      if (storedSealed) {
        if (isSealedForScheme(storedSealed, scheme)) sealed = storedSealed;
        else reason = 'scheme_mismatch';
      }
    }
    if (!sealed) return reason ? { invalid: true, reason } : null;
    let key = '';
    if (scheme.needsKey) {
      if (isStoreKey(storeSession.key)) key = storeSession.key;
      else {
        const storedKey = storeSecretGet(STORE_KEY_SLOT);
        if (isStoreKey(storedKey)) key = storedKey;
        else return { invalid: true, reason: 'key_missing' };
      }
    }
    storeSession.sealed = sealed;
    storeSession.key = key;
    storeSession.scheme = scheme.id;
    return { sealed, key, scheme: scheme.id };
  }

  // Restore the sealed Store session after plugin/host restart. The native core
  // is the only component that can unseal it (Windows DPAPI or AES-256-GCM with
  // the separately stored key). probe=true performs a harmless authenticated
  // Store dispatch to prove the saved session is still usable online.
  async function restoreStoreSession(probe) {
    cleanupStoreLoginFlows();
    const wantProbe = probe !== false;
    const now = Date.now();
    if (storeSession.checkedAt) {
      const age = now - storeSession.checkedAt;
      if (!wantProbe && age < STORE_PROBE_TTL_MS) return storeSession;
      if (wantProbe && storeSession.onlineVerified && age < STORE_PROBE_TTL_MS) return storeSession;
    }
    if (storeRestorePromise) {
      const first = await storeRestorePromise;
      if (first && first.loggedIn && first.checkedAt) {
        const after = Date.now() - first.checkedAt;
        if (first.onlineVerified && after < STORE_PROBE_TTL_MS) return first;
        if (!wantProbe && first.onlineVerified) return first;
      }
    }
    const task = (async () => {
      const epoch = storeEpoch;
      const hasCandidate = Boolean(storeSession.sealed || storeSecretGet(STORE_SECRET_SLOT));
      if (!hasCandidate) {
        storeSession.loggedIn = false;
        storeSession.onlineVerified = false;
        storeSession.warning = '';
        storeSession.checkedAt = Date.now();
        return storeSession;
      }
      const mode = await detectNativeCoreMode();
      if (!mode) {
        storeSession.loggedIn = false;
        storeSession.onlineVerified = false;
        storeSession.warning = 'native_unavailable';
        storeSession.checkedAt = Date.now();
        return storeSession;
      }
      const info = await getNativeCoreInfo(false);
      const scheme = nativeStoreScheme(info);
      if (!scheme) {
        storeSession.loggedIn = false;
        storeSession.onlineVerified = false;
        storeSession.warning = 'store_unavailable';
        storeSession.checkedAt = Date.now();
        return storeSession;
      }
      const loaded = loadStoredSession(scheme);
      if (!loaded || loaded.invalid) {
        // Missing AES key or an envelope from another platform scheme cannot be
        // used here; clear both declared secret slots to request a fresh login.
        clearStoredSession();
        storeSession.warning = loaded && loaded.reason ? loaded.reason : 'login_required';
        return storeSession;
      }
      try {
        const payload = { sealedSession: loaded.sealed, probe: wantProbe };
        if (scheme.needsKey) payload.sessionKey = loaded.key;
        const raw = await nativeInvokeCore(mode, 'store_session_status', payload, { timeoutMs: 20000 });
        if (epoch !== storeEpoch) return storeSession;
        const res = unwrapNativeReply(raw);
        if (res && res.ok === true && res.loggedIn === true) {
          let refreshed = true;
          if (typeof res.sealedSession === 'string' && res.sealedSession) {
            if (epoch !== storeEpoch) return storeSession;
            refreshed = persistStoreSession(res, scheme, loaded);
            if (!refreshed) {
              // Keep the usable in-memory session for this activation even if a
              // host refresh write failed; report the storage warning truthfully.
              storeSession.sealed = loaded.sealed;
              storeSession.key = loaded.key;
              storeSession.scheme = scheme.id;
            }
          }
          storeSession.loggedIn = true;
          storeSession.storefront = String(res.storefront || storeSession.storefront || '').slice(0, 48);
          storeSession.onlineVerified = Boolean(res.onlineVerified);
          storeSession.checkedAt = Date.now();
          storeSession.warning = String(res.warning || (refreshed ? '' : 'secret_store_failed'));
          return storeSession;
        }
        const code = nativeErrorCode(res || {});
        if (code === 'login_required' || code === 'login_failed') {
          clearStoredSession();
          storeSession.warning = 'login_required';
          return storeSession;
        }
        storeSession.loggedIn = Boolean(loaded.sealed);
        storeSession.onlineVerified = false;
        storeSession.checkedAt = Date.now();
        storeSession.warning = code || 'restore_unverified';
        return storeSession;
      } catch (err) {
        if (epoch !== storeEpoch) return storeSession;
        const code = nativeErrorCode(err);
        if (code === 'login_required' || code === 'login_failed') {
          clearStoredSession();
          storeSession.warning = 'login_required';
          return storeSession;
        }
        // Network glitches are inconclusive: keep the sealed session and key
        // for a later retry instead of forcing a disruptive re-login offline.
        storeSession.loggedIn = Boolean(loaded.sealed);
        storeSession.onlineVerified = false;
        storeSession.checkedAt = Date.now();
        storeSession.warning = code || 'network_error';
        return storeSession;
      }
    })();
    storeRestorePromise = task;
    try {
      return await task;
    } finally {
      if (storeRestorePromise === task) storeRestorePromise = null;
    }
  }

  function storeLoginSuccessResult() {
    const credential = STORE_SESSION_MARKER;
    return {
      ok: true,
      loggedIn: true,
      needsTwoFactor: false,
      credential,
      cookie: credential,
      credentials: { cookie: credential },
      nickname: 'Apple Music 会员',
      profile: { nickname: 'Apple Music 会员', storefront: storeSession.storefront },
      membership: { isVip: true, label: 'Apple Music · 无损' + (storeSession.storefront ? ' · ' + storeSession.storefront : '') },
      storefront: storeSession.storefront,
      storePersistence: storeSession.scheme,
    };
  }

  // A completed fresh login supersedes any in-flight background restore or
  // pending 2FA challenge. Bumping the epoch makes those stale tasks drop
  // their results instead of overwriting this newly persisted session.
  function commitStoreLoginSuccess(res, scheme, flowKey) {
    storeEpoch += 1;
    trackMetaCache.clear();
    clearStoreLoginFlows();
    storeSession.pending = '';
    storeSession.loggedIn = true;
    storeSession.onlineVerified = true;
    storeSession.storefront = String(res.storefront || '').slice(0, 48);
    storeSession.checkedAt = Date.now();
    storeSession.warning = '';
    storeSession.scheme = scheme.id;
    if (scheme.needsKey && isStoreKey(flowKey)) storeSession.key = flowKey;
    return storeLoginSuccessResult();
  }

  function defaultVerificationChannels(activeChannel, canSend) {
    const active = activeChannel === 'sms' ? 'sms' : 'trusted_device';
    const sendable = Boolean(canSend);
    return [
      {
        id: 'trusted_device',
        kind: 'device_push',
        label: '受信任设备推送',
        actionLabel: active === 'trusted_device' ? '重新发送至设备' : '改用设备推送',
        active: active === 'trusted_device',
        canSend: sendable,
      },
      {
        id: 'sms',
        kind: 'sms',
        label: '手机短信验证码',
        actionLabel: active === 'sms' ? '重新发送短信' : '发送短信验证码',
        active: active === 'sms',
        canSend: sendable,
      },
    ];
  }

  function normalizeVerificationChannels(raw, activeChannel, canSend) {
    if (!Array.isArray(raw) || raw.length === 0) {
      return defaultVerificationChannels(activeChannel, canSend);
    }
    const out = [];
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const id = String(item.id || '').trim();
      if (!id) continue;
      const entry = {
        id,
        kind: String(item.kind || (id === 'sms' ? 'sms' : 'device_push')),
        label: String(item.label || (id === 'sms' ? '手机短信验证码' : '受信任设备推送')),
        actionLabel: String(item.actionLabel || (id === 'sms' ? '发送短信验证码' : '重新发送至设备')),
        active: Boolean(item.active),
        canSend: item.canSend === undefined ? Boolean(canSend) : Boolean(item.canSend),
      };
      if (Array.isArray(item.targets) && item.targets.length > 0) {
        const targets = [];
        for (const t of item.targets) {
          if (!t || typeof t !== 'object') continue;
          const tid = String(t.id || '').trim();
          const tlabel = String(t.label || '').trim();
          if (!tid || !tlabel) continue;
          targets.push({ id: tid, label: tlabel, selected: Boolean(t.selected) });
        }
        if (targets.length > 0) entry.targets = targets;
      }
      out.push(entry);
    }
    return out.length > 0 ? out : defaultVerificationChannels(activeChannel, canSend);
  }

  function syncFlowChallengeMeta(flow, res) {
    if (!flow || !res || typeof res !== 'object') return;
    if (typeof res.activeChannel === 'string' && res.activeChannel.trim()) {
      flow.activeChannel = res.activeChannel.trim();
    }
    if (typeof res.activeTargetId === 'string') {
      flow.activeTargetId = res.activeTargetId.trim();
    }
    if (typeof res.deliveryState === 'string' && res.deliveryState.trim()) {
      flow.deliveryState = res.deliveryState.trim();
    }
    if (typeof res.resendCooldownSec === 'number' && Number.isFinite(res.resendCooldownSec)) {
      flow.resendCooldownSec = Math.max(0, Math.min(300, Math.floor(res.resendCooldownSec)));
    }
    if (Array.isArray(res.verificationChannels) && res.verificationChannels.length > 0) {
      flow.verificationChannels = normalizeVerificationChannels(
        res.verificationChannels,
        flow.activeChannel,
        flow.scheme && flow.scheme.supportsSendCode,
      );
    }
  }

  function defaultChallengeMessage(flow) {
    const channel = flow && flow.activeChannel === 'sms' ? 'sms' : 'trusted_device';
    const sent = flow && flow.deliveryState === 'sent';
    if (channel === 'sms') {
      const smsChan = Array.isArray(flow && flow.verificationChannels)
        ? flow.verificationChannels.find((c) => c && c.id === 'sms')
        : null;
      const selected = smsChan && Array.isArray(smsChan.targets)
        ? smsChan.targets.find((t) => t && (t.selected || (flow.activeTargetId && t.id === flow.activeTargetId)))
        : null;
      if (selected && selected.label) {
        return '已向 ' + selected.label + ' 发送 6 位短信验证码，请输入验证码完成登录。';
      }
      return '已发送 6 位手机短信验证码，请输入验证码完成登录。';
    }
    if (sent) {
      return '已向受信任的 Apple 设备发送 6 位验证码；如未收到可重新发送或切换手机短信验证。';
    }
    return '请输入 6 位 Apple 双重认证验证码；如未收到设备推送，可重新发送或切换手机短信验证。';
  }

  function storeChallengeResult(flow, message, extra) {
    const activeChannel = (flow && flow.activeChannel) || 'trusted_device';
    const channels = normalizeVerificationChannels(
      flow && flow.verificationChannels,
      activeChannel,
      flow && flow.scheme && flow.scheme.supportsSendCode,
    );
    const cleanMsg = String(message || '').trim();
    const out = {
      ok: false,
      loggedIn: false,
      needsTwoFactor: true,
      requiresTwoFactor: true,
      twoFactorRequired: true,
      code: 'two_factor_required',
      status: 'two_factor_required',
      pendingToken: flow.id,
      challengeId: flow.id,
      flowId: flow.id,
      verifyMethod: 'storeLoginVerify',
      sendMethod: 'sendTwoFactorCode',
      expiresAt: flow.expiresAt,
      activeChannel,
      activeTargetId: String((flow && flow.activeTargetId) || ''),
      deliveryState: String((flow && flow.deliveryState) || 'pending'),
      resendCooldownSec: Number((flow && flow.resendCooldownSec) || 0),
      verificationChannels: channels,
      message: cleanMsg || defaultChallengeMessage(flow),
    };
    if (extra && typeof extra === 'object') {
      Object.assign(out, extra);
    }
    return out;
  }

  function registerStoreLoginFlow(res, scheme, email) {
    if (!res || !isSealedForScheme(res.pendingSession, scheme)) return null;
    let key = '';
    if (scheme.needsKey) {
      if (!isStoreKey(res.sessionKey)) return null;
      key = res.sessionKey.trim();
    }
    cleanupStoreLoginFlows();
    storeFlowSequence += 1;
    const id = 'store-2fa-' + Date.now().toString(36) + '-' + storeFlowSequence.toString(36) + '-' +
      Math.random().toString(36).slice(2, 10);
    const activeChannel = typeof res.activeChannel === 'string' && res.activeChannel.trim()
      ? res.activeChannel.trim()
      : 'trusted_device';
    const flow = {
      id,
      epoch: storeEpoch,
      scheme,
      emailHint: String(email || '').trim().toLowerCase(),
      expiresAt: Date.now() + STORE_LOGIN_FLOW_TTL_MS,
      pendingSession: res.pendingSession.trim(),
      key,
      activeChannel,
      activeTargetId: typeof res.activeTargetId === 'string' ? res.activeTargetId.trim() : '',
      deliveryState: typeof res.deliveryState === 'string' && res.deliveryState.trim() ? res.deliveryState.trim() : 'pending',
      resendCooldownSec: typeof res.resendCooldownSec === 'number' && Number.isFinite(res.resendCooldownSec)
        ? Math.max(0, Math.min(300, Math.floor(res.resendCooldownSec)))
        : 0,
      verificationChannels: normalizeVerificationChannels(res.verificationChannels, activeChannel, scheme.supportsSendCode),
    };
    storeLoginFlows.set(id, flow);
    return flow;
  }

  async function beginStoreLoginInternal(email, password, mode, scheme) {
    const epoch = storeEpoch;
    let raw;
    try {
      raw = await nativeInvokeCore(mode, 'store_login_begin', { email, password }, { timeoutMs: 30000 });
    } catch (err) {
      const code = nativeErrorCode(err);
      return {
        ok: false,
        loggedIn: false,
        code,
        message: code === 'login_failed' ? 'Apple Account 邮箱或密码未通过' : 'Apple Store 登录失败，请稍后重试',
      };
    }
    if (epoch !== storeEpoch) {
      return { ok: false, loggedIn: false, code: 'login_cancelled', message: '登录状态已变更，请重新登录' };
    }
    const res = unwrapNativeReply(raw);
    if (res && res.ok === true && res.loggedIn === true) {
      const persisted = persistStoreSession(res, scheme, null);
      if (!persisted) {
        return {
          ok: false,
          loggedIn: false,
          code: 'secret_store_failed',
          message: '无法保存加密的 Apple Store 登录态，请检查系统凭据存储权限',
        };
      }
      return commitStoreLoginSuccess(res, scheme, '');
    }
    if (res && res.ok === true && res.needsTwoFactor === true && res.pendingSession) {
      const flow = registerStoreLoginFlow(res, scheme, email);
      if (!flow) {
        return { ok: false, loggedIn: false, code: 'decrypt_failed', message: '无法创建加密的 Apple 双重认证挑战' };
      }
      storeSession.pending = flow.id;
      const nativeMsg = typeof res.message === 'string' && res.message.trim() && res.message.trim() !== '2FA required'
        ? res.message.trim()
        : '';
      return storeChallengeResult(flow, nativeMsg);
    }
    const code = nativeErrorCode(res || {});
    return {
      ok: false,
      loggedIn: false,
      code,
      message: String((res && res.message) || (code === 'login_failed' ? 'Apple Account 邮箱或密码未通过' : 'Apple Store 登录失败，请稍后重试')),
    };
  }

  async function sendStoreLoginCodeFlow(flowId, params, mode) {
    cleanupStoreLoginFlows();
    const flow = storeLoginFlows.get(String(flowId || '').trim());
    if (!flow || flow.epoch !== storeEpoch) {
      return { ok: false, loggedIn: false, needsTwoFactor: false, code: 'login_required', message: '双重认证挑战已失效，请重新输入账号密码', expiresAt: 0 };
    }
    if (!flow.scheme || !flow.scheme.supportsSendCode) {
      return storeChallengeResult(
        flow,
        '当前原生核心版本暂不支持重新发送或切换手机短信验证，请更新插件原生包，或在受信任 Apple 设备的「设置 → 登录与安全性 → 获取验证码」中查看 6 位验证码。',
        { code: 'unsupported_op', codeSent: false, deliveryState: 'unsupported', resendCooldownSec: 0 },
      );
    }
    const p = params && typeof params === 'object' ? params : {};
    const rawChannel = String(p.channel || p.channelId || p.mode || p.method || '').trim().toLowerCase();
    const channel = rawChannel === 'sms' || rawChannel === 'phone' || rawChannel === 'text'
      ? 'sms'
      : (rawChannel === 'trusted_device' || rawChannel === 'device_push' || rawChannel === 'device' || rawChannel === 'push'
        ? 'trusted_device'
        : (rawChannel === 'auto' || rawChannel === 'automatic' || !rawChannel ? (flow.activeChannel || 'trusted_device') : rawChannel));
    const rawTarget = p.targetId !== undefined ? p.targetId : p.phoneId;
    const parsedTarget = rawTarget !== undefined && rawTarget !== null && String(rawTarget).trim() !== ''
      ? Number.parseInt(String(rawTarget).trim(), 10)
      : 0;
    const epoch = storeEpoch;
    let raw;
    try {
      const payload = { pendingSession: flow.pendingSession, channel };
      if (Number.isInteger(parsedTarget) && parsedTarget > 0) payload.phoneId = parsedTarget;
      if (flow.scheme.needsKey) payload.sessionKey = flow.key;
      raw = await nativeInvokeCore(mode, 'store_login_send_code', payload, { timeoutMs: 30000 });
    } catch (err) {
      const errCode = nativeErrorCode(err);
      if (errCode === 'login_required') {
        storeLoginFlows.delete(flow.id);
        return { ok: false, loggedIn: false, needsTwoFactor: false, code: 'login_required', message: '双重认证挑战已失效，请重新输入账号密码', clearSaved: true, expiresAt: 0 };
      }
      return storeChallengeResult(
        flow,
        '暂时无法重新发送验证码，请稍后重试。',
        { code: errCode || 'network_error', codeSent: false, deliveryState: 'failed', resendCooldownSec: 0 },
      );
    }
    if (epoch !== storeEpoch) {
      storeLoginFlows.delete(flow.id);
      return { ok: false, loggedIn: false, needsTwoFactor: false, code: 'login_cancelled', message: '登录状态已变更，请重新登录', expiresAt: 0 };
    }
    const res = unwrapNativeReply(raw);
    const errCode = nativeErrorCode(res || {});
    if (res && res.needsTwoFactor === false && errCode === 'login_required') {
      storeLoginFlows.delete(flow.id);
      return { ok: false, loggedIn: false, needsTwoFactor: false, code: 'login_required', message: String(res.message || '双重认证挑战已失效，请重新输入账号密码'), clearSaved: Boolean(res.clearSaved), expiresAt: 0 };
    }
    if (res && isSealedForScheme(res.pendingSession, flow.scheme)) {
      flow.pendingSession = res.pendingSession.trim();
      if (flow.scheme.needsKey && isStoreKey(res.sessionKey)) flow.key = res.sessionKey.trim();
      flow.expiresAt = Date.now() + STORE_LOGIN_FLOW_TTL_MS;
    }
    syncFlowChallengeMeta(flow, res);
    storeLoginFlows.set(flow.id, flow);
    const sent = Boolean(res && (res.codeSent === true || (res.ok === true && res.deliveryState === 'sent')));
    const replyCode = sent
      ? 'two_factor_required'
      : String((res && res.code) || errCode || 'delivery_failed');
    return storeChallengeResult(
      flow,
      String((res && res.message) || (sent ? defaultChallengeMessage(flow) : '验证码发送失败，请稍后重试')),
      { code: replyCode, codeSent: sent },
    );
  }

  // Pick the newest live challenge, optionally restricted to an account hint.
  // Only opaque ids and encrypted challenge material are held in this map.
  function findStoreLoginFlow(token, email) {
    cleanupStoreLoginFlows();
    if (token && storeLoginFlows.has(token)) return token;
    const hint = String(email || '').trim().toLowerCase();
    let newest = '';
    let newestAt = 0;
    for (const [id, flow] of storeLoginFlows) {
      if (hint && flow.emailHint && flow.emailHint !== hint) continue;
      if (flow.expiresAt > newestAt) {
        newestAt = flow.expiresAt;
        newest = id;
      }
    }
    return newest;
  }

  async function verifyStoreLoginFlow(flowId, code, mode) {
    cleanupStoreLoginFlows();
    const flow = storeLoginFlows.get(String(flowId || '').trim());
    if (!flow || flow.epoch !== storeEpoch) {
      return { ok: false, loggedIn: false, needsTwoFactor: false, code: 'login_required', message: '双重认证挑战已失效，请重新输入账号密码', expiresAt: 0 };
    }
    const cleanCode = String(code || '').trim();
    if (!/^\d{6}$/.test(cleanCode)) {
      return storeChallengeResult(flow, '请输入 6 位 Apple 双重认证验证码');
    }
    const epoch = storeEpoch;
    let raw;
    try {
      const payload = { pendingSession: flow.pendingSession, twoFactor: cleanCode };
      if (flow.scheme.needsKey) payload.sessionKey = flow.key;
      raw = await nativeInvokeCore(mode, 'store_login_verify', payload, { timeoutMs: 30000 });
    } catch (err) {
      const errCode = nativeErrorCode(err);
      if (errCode === 'login_required' || errCode === 'login_failed') {
        storeLoginFlows.delete(flow.id);
        return { ok: false, loggedIn: false, needsTwoFactor: false, code: errCode, message: '双重认证挑战已失效，请重新输入账号密码', clearSaved: errCode === 'login_required', expiresAt: 0 };
      }
      return storeChallengeResult(flow, '验证码校验暂时失败，请稍后重试');
    }
    if (epoch !== storeEpoch) {
      storeLoginFlows.delete(flow.id);
      return { ok: false, loggedIn: false, needsTwoFactor: false, code: 'login_cancelled', message: '登录状态已变更，请重新登录', expiresAt: 0 };
    }
    const res = unwrapNativeReply(raw);
    if (res && res.ok === true && res.loggedIn === true) {
      if (!persistStoreSession(res, flow.scheme, { key: flow.key })) {
        return {
          ok: false,
          loggedIn: false,
          needsTwoFactor: false,
          code: 'secret_store_failed',
          message: '无法保存加密的 Apple Store 登录态，请检查系统凭据存储权限',
        };
      }
      return commitStoreLoginSuccess(res, flow.scheme, flow.key);
    }
    const errCode = nativeErrorCode(res || {});
    if (errCode === 'login_required') {
      storeLoginFlows.delete(flow.id);
      return { ok: false, loggedIn: false, needsTwoFactor: false, code: 'login_required', message: '双重认证挑战已失效，请重新输入账号密码', clearSaved: true, expiresAt: 0 };
    }
    if (res && res.needsTwoFactor === true) {
      // Wrong code / transient network: keep the challenge usable without the
      // user retyping a password. Native returns a refreshed sealed challenge.
      if (isSealedForScheme(res.pendingSession, flow.scheme)) {
        flow.pendingSession = res.pendingSession.trim();
        if (flow.scheme.needsKey && isStoreKey(res.sessionKey)) flow.key = res.sessionKey.trim();
        flow.expiresAt = Date.now() + STORE_LOGIN_FLOW_TTL_MS;
      }
      syncFlowChallengeMeta(flow, res);
      storeLoginFlows.set(flow.id, flow);
      return storeChallengeResult(flow, String(res.message || '验证码未通过或已过期，请检查后重试'));
    }
    return { ok: false, loggedIn: false, needsTwoFactor: false, code: errCode, message: String((res && res.message) || 'Apple 双重认证校验失败') };
  }

  function formatAlacSpec(sampleRate, bitDepth, fallback) {
    const rate = Number(sampleRate || 0);
    const depth = Number(bitDepth || 0);
    if (rate > 0 && depth > 0) {
      const khz = rate % 1000 === 0 ? String(rate / 1000) : (rate / 1000).toFixed(1).replace(/\.0$/, '');
      return 'ALAC ' + depth + '-bit / ' + khz + ' kHz';
    }
    return fallback;
  }

  function getCachedTrackMeta(trackId) {
    if (!trackId) return null;
    const key = storeEpoch + ':' + trackId;
    const entry = trackMetaCache.get(key);
    if (!entry) return null;
    if (Date.now() - entry.cachedAt >= TRACK_META_TTL_MS) {
      trackMetaCache.delete(key);
      return null;
    }
    return entry;
  }

  function rememberTrackMeta(trackId, result) {
    if (!trackId || !result || typeof result !== 'object') return;
    const avail = Array.isArray(result.availableQualities)
      ? result.availableQualities.map((v) => String(v || '').trim().toLowerCase()).filter(Boolean)
      : null;
    if (!avail || avail.length === 0) return;
    if (trackMetaCache.size >= 64) {
      const firstKey = trackMetaCache.keys().next().value;
      if (firstKey !== undefined) trackMetaCache.delete(firstKey);
    }
    trackMetaCache.set(storeEpoch + ':' + trackId, {
      hasHires: avail.includes('hires'),
      hasLossless: avail.includes('lossless'),
      hasAac256: avail.includes('aac-256'),
      hiresSampleRate: Number(result.hiresSampleRate || 0) || 0,
      hiresBitDepth: Number(result.hiresBitDepth || 0) || 0,
      losslessSampleRate: Number(result.losslessSampleRate || 0) || 0,
      losslessBitDepth: Number(result.losslessBitDepth || 0) || 0,
      cachedAt: Date.now(),
    });
  }

  async function resolveStoreTrack(trackId, requestedStoreQuality, returnQualityId, mode, scheme) {
    const loaded = loadStoredSession(scheme);
    if (!loaded || loaded.invalid) {
      if (loaded && loaded.invalid) clearStoredSession();
      return { unavailable: true, reason: 'login_required', message: '请先登录 Apple Account 账号后再播放会员整曲' };
    }
    if (!coda.native || typeof coda.native.invokeToBlob !== 'function') {
      return { unavailable: true, reason: 'quality_unsupported', message: '当前宿主缺少 coda.native.invokeToBlob 音频直写通道，无法发布原生整曲 M4A' };
    }
    const targetQuality = requestedStoreQuality === 'hires'
      ? 'hires'
      : (requestedStoreQuality === 'aac-256' ? 'aac-256' : 'lossless');
    const expectedCodec = targetQuality === 'aac-256' ? 'aac' : 'alac';
    const epoch = storeEpoch;
    let raw;
    try {
      const payload = { sealedSession: loaded.sealed, trackId, quality: targetQuality };
      if (scheme.needsKey) payload.sessionKey = loaded.key;
      raw = await coda.native.invokeToBlob('store_resolve_alac', payload, {
        mimeType: 'audio/mp4', ext: 'm4a', timeoutMs: STORE_RESOLVE_TIMEOUT_MS,
      });
    } catch (err) {
      const code = nativeErrorCode(err);
      if (epoch === storeEpoch && (code === 'login_required' || code === 'login_failed')) clearStoredSession();
      const reason = ['login_required', 'vip_required', 'track_unavailable', 'drm_protected', 'network_error', 'quality_unsupported', 'rate_limited'].includes(code)
        ? code : 'drm_protected';
      const defaultMsg = code === 'login_required'
        ? 'Apple 登录态已失效，请重新登录'
        : (code === 'quality_unsupported'
          ? (targetQuality === 'hires' ? '该曲目暂不提供高解析度无损版本' : '当前曲目不支持所选音质')
          : 'Apple Music 原生解码失败');
      return { unavailable: true, reason, message: defaultMsg };
    }
    const outer = raw && typeof raw === 'object' ? raw : {};
    const result = outer.result && typeof outer.result === 'object' ? outer.result : unwrapNativeReply(outer);
    if (result && result.ok === false) {
      const code = nativeErrorCode(result);
      if (epoch === storeEpoch && (code === 'login_required' || code === 'login_failed')) clearStoredSession();
      const reason = ['login_required', 'vip_required', 'track_unavailable', 'drm_protected', 'network_error', 'quality_unsupported', 'rate_limited'].includes(code)
        ? code : 'drm_protected';
      return {
        unavailable: true,
        reason,
        message: code === 'login_required'
          ? 'Apple 登录态已失效，请重新登录'
          : (code === 'quality_unsupported' && targetQuality === 'hires'
            ? '该曲目暂不提供高解析度无损版本'
            : String(result.message || 'Apple Music 原生解码失败')),
      };
    }
    const actualCodec = String((result && result.codec) || '').trim().toLowerCase();
    const returnedQuality = String((result && result.quality) || '').trim().toLowerCase();
    const validCodec = expectedCodec === 'aac'
      ? (actualCodec === 'aac' && (returnedQuality === 'aac-256' || returnedQuality === 'aac'))
      : (actualCodec === 'alac' && (returnedQuality === 'alac' || returnedQuality === 'lossless' || returnedQuality === 'hires'));
    if (!result || result.ok !== true || !validCodec) {
      return { unavailable: true, reason: 'quality_unsupported', message: 'Apple Music 原生核心未返回与所选档位匹配的音频输出' };
    }
    if (targetQuality === 'hires' && returnedQuality !== 'hires') {
      return { unavailable: true, reason: 'quality_unsupported', message: '该曲目暂不提供高解析度无损版本' };
    }
    const url = typeof outer.url === 'string' ? outer.url : (typeof result.url === 'string' ? result.url : '');
    if (!url.trim()) {
      return { unavailable: true, reason: 'drm_protected', message: 'Apple Music 原生核心没有返回可播放地址' };
    }
    if (epoch === storeEpoch) {
      if (typeof result.sealedSession === 'string' && result.sealedSession) {
        if (!persistStoreSession(result, scheme, loaded)) {
          if (isSealedForScheme(result.sealedSession, scheme)) {
            storeSession.sealed = result.sealedSession.trim();
            if (scheme.needsKey) storeSession.key = isStoreKey(result.sessionKey) ? result.sessionKey.trim() : loaded.key;
            storeSession.scheme = scheme.id;
            storeSession.warning = 'secret_store_failed';
          } else {
            return { unavailable: true, reason: 'drm_protected', message: '原生核心返回了无效的刷新会话密文' };
          }
        } else {
          storeSession.warning = '';
        }
      }
      storeSession.loggedIn = true;
      storeSession.onlineVerified = true;
      storeSession.checkedAt = Date.now();
      if (typeof result.storefront === 'string' && result.storefront.trim()) {
        storeSession.storefront = result.storefront.trim().slice(0, 48);
      }
      rememberTrackMeta(trackId, result);
    }
    const resolvedBy = targetQuality === 'hires'
      ? 'Apple Music · 插件内置原生核心（高解析度无损 ALAC）'
      : (targetQuality === 'aac-256'
        ? 'Apple Music · 插件内置原生核心（高质量 AAC 256）'
        : 'Apple Music · 插件内置原生核心（无损 ALAC）');
    return {
      url: url.trim(),
      mimeType: outer.mimeType || result.mimeType || 'audio/mp4',
      quality: returnQualityId || targetQuality,
      actualQuality: String(result.actualQuality || (targetQuality === 'hires' ? 'alac-hires' : (targetQuality === 'aac-256' ? 'aac-256' : 'alac'))),
      codec: actualCodec,
      ...(Number(result.sampleRate || 0) > 0 ? { sampleRate: Number(result.sampleRate) } : {}),
      ...(Number(result.bitDepth || 0) > 0 ? { bitDepth: Number(result.bitDepth) } : {}),
      isTrial: false,
      resolvedBy,
      expiresAt: 0,
    };
  }

  function publishNativeAudio(nativeRes) {
    const mimeType = String((nativeRes && nativeRes.mimeType) || 'audio/mp4');
    const ext = String((nativeRes && nativeRes.ext) || 'm4a');
    if (nativeRes && typeof nativeRes.relativePath === 'string' && nativeRes.relativePath.trim() && hasLocalFileMediaChannel()) {
      const published = coda.media.publishLocalFile(nativeRes.relativePath.trim(), {
        mimeType,
        ttlMs: 30 * 60 * 1000,
      });
      if (published && typeof published.url === 'string' && published.url.trim()) {
        return {
          url: published.url.trim(),
          mimeType: published.mimeType || mimeType,
          expiresAt: Number(published.expiresAt) || 0,
        };
      }
    }
    const audioB64 = nativeRes && typeof nativeRes.audioBase64 === 'string' ? nativeRes.audioBase64.trim() : '';
    if (audioB64 && coda.media) {
      if (
        typeof coda.media.createAudioBlob === 'function' &&
        typeof coda.media.appendAudioChunk === 'function' &&
        typeof coda.media.finishAudioBlob === 'function'
      ) {
        const handle = coda.media.createAudioBlob({ mimeType, ext });
        try {
          for (let off = 0; off < audioB64.length; off += B64_CHUNK_CHARS) {
            coda.media.appendAudioChunk(handle, { base64: audioB64.slice(off, off + B64_CHUNK_CHARS) });
          }
          const blob = coda.media.finishAudioBlob(handle);
          if (blob && typeof blob.url === 'string' && blob.url.trim()) {
            return {
              url: blob.url.trim(),
              mimeType: blob.mimeType || mimeType,
              expiresAt: Number(blob.expiresAt) || 0,
            };
          }
        } catch (err) {
          if (typeof coda.media.discardAudioBlob === 'function') {
            try { coda.media.discardAudioBlob(handle); } catch (_e) {}
          }
          throw err;
        }
      } else if (typeof coda.media.publishAudio === 'function') {
        const blob = coda.media.publishAudio({ base64: audioB64 }, { mimeType, ext });
        if (blob && typeof blob.url === 'string' && blob.url.trim()) {
          return {
            url: blob.url.trim(),
            mimeType: blob.mimeType || mimeType,
            expiresAt: Number(blob.expiresAt) || 0,
          };
        }
      }
    }
    return null;
  }

  function mapNativeError(raw) {
    const errObj = raw && raw.error && typeof raw.error === 'object' ? raw.error : raw;
    const code = String((errObj && (errObj.reason || errObj.code)) || 'unavailable');
    const reason = code === 'decrypt_failed'
      ? 'drm_protected'
      : (['login_required', 'vip_required', 'track_unavailable', 'drm_protected', 'network_error', 'quality_unsupported'].includes(code)
        ? code
        : 'unavailable');
    return {
      unavailable: true,
      reason,
      message: (errObj && errObj.message) || 'Apple Music 会员整曲暂不可用',
    };
  }

  const source = {
    id: 'itunes',
    capabilities: {
      'recommendations@1': {
        async getRecommendations() {
          const region = await storefront();
          const mt = extractMediaUserToken(savedCookie);
          const [recentRes, recsRes, chartsRes] = await Promise.all([
            mt ? ampGet('/v1/me/recent/played/tracks?limit=16&l=zh-Hans-CN', mt).catch(() => null) : Promise.resolve(null),
            mt ? ampGet('/v1/me/recommendations?limit=8&l=zh-Hans-CN', mt).catch(() => null) : Promise.resolve(null),
            ampGet('/v1/catalog/' + region + '/charts?types=songs,playlists,albums&limit=18&l=zh-Hans-CN', mt || undefined).catch(() => null),
          ]);
          let songs = ((recentRes && recentRes.data) || []).map((item) => parseAmpSong(item, region)).filter(Boolean);
          if (songs.length === 0) {
            const chartSongs = chartsRes && chartsRes.results && chartsRes.results.songs && chartsRes.results.songs[0] && chartsRes.results.songs[0].data;
            songs = (chartSongs || []).map((item) => parseAmpSong(item, region)).filter(Boolean);
          }
          if (songs.length === 0) {
            try {
              const r = await coda.net.fetch('https://itunes.apple.com/search?term=%E5%91%A8%E6%9D%B0%E4%BC%A6+%E6%9E%97%E4%BF%8A%E6%9D%B0+%E9%82%93%E7%B4%AB%E6%A3%8B&country=' + publicCountry(region) + '&lang=zh_cn&media=music&entity=song&limit=16', { cookies: false, timeout: 9000 });
              songs = (((await r.json()).results) || []).map((item) => parseItunesItem(item, region)).filter(Boolean);
            } catch (_e) {}
          }
          const playlists = [];
          ((recsRes && recsRes.data) || []).forEach((g) => {
            const items = (g && g.relationships && g.relationships.contents && g.relationships.contents.data) || [];
            items.forEach((it) => {
              if (it.type === 'playlists') {
                const pl = parseAmpPlaylist(it, true);
                if (pl) playlists.push(pl);
              }
            });
          });
          const chartPls = chartsRes && chartsRes.results && chartsRes.results.playlists && chartsRes.results.playlists[0] && chartsRes.results.playlists[0].data;
          (chartPls || []).forEach((it) => { const pl = parseAmpPlaylist(it, false); if (pl) playlists.push(pl); });
          const chartAlbs = chartsRes && chartsRes.results && chartsRes.results.albums && chartsRes.results.albums[0] && chartsRes.results.albums[0].data;
          const albums = (chartAlbs || []).map(parseAmpAlbum).filter(Boolean);
          return { songs, playlists: playlists.slice(0, 14), albums };
        },
      },
      'explore@1': {
        async getHotKeywords() {
          try {
            const res = await coda.net.fetch('https://rss.applemarketingtools.com/api/v2/cn/music/most-played/25/songs.json', { cookies: false, headers: { 'User-Agent': UA }, timeout: 6000 });
            const arr = (((await res.json()).feed || {}).results) || [];
            const words = [];
            arr.forEach((it) => { if (it.artistName) words.push(it.artistName); if (it.name) words.push(it.name); });
            return words;
          } catch (_e) { return []; }
        },
      },
      'search@1': {
        async searchSongs(keyword, limit) {
          const region = await storefront();
          const lim = Math.min(Math.max(Number(limit) || 20, 1), 25);
          const query = encodeURIComponent(String(keyword || '').trim());
          if (accountRegion) {
            const path = '/v1/catalog/' + region + '/search?types=songs&term=' + query + '&limit=' + lim;
            const result = await ampGet(path, extractMediaUserToken(savedCookie)).catch(() => null);
            const songs = result && result.results && result.results.songs;
            if (songs && Array.isArray(songs.data)) {
              const items = songs.data.map((item) => parseAmpSong(item, region)).filter(Boolean);
              if (items.length) return { items, total: items.length, hasMore: Boolean(songs.next) };
            }
          }
          const url = 'https://itunes.apple.com/search?term=' + query + '&country=' + publicCountry(region);
          const res = await coda.net.fetch(url + '&lang=zh_cn&media=music&entity=song&limit=' + lim, {
            cookies: false, timeout: 9000,
          });
          const items = (((await res.json()).results) || []).map((item) => parseItunesItem(item, region)).filter(Boolean);
          return { items, total: items.length, hasMore: false };
        },
        async searchArtists(keyword, limit) {
          const region = await storefront();
          const lim = Math.min(Math.max(Number(limit) || 12, 1), 20);
          const q = String(keyword || '').trim();
          if (!q) return { items: [], total: 0, hasMore: false };
          try {
            const amp = await ampGet('/v1/catalog/' + region + '/search?term=' + encodeURIComponent(q) + '&types=artists&limit=' + lim + '&l=zh-Hans-CN');
            const arr = (amp && amp.results && amp.results.artists && amp.results.artists.data) || [];
            const mapped = arr.map((row) => {
              const attr = row && row.attributes;
              const name = String((attr && attr.name) || '').trim();
              if (!row || !row.id || !name) return null;
              const cover = formatAmpArtwork(attr);
              return {
                id: String(row.id), sourceId: 'itunes', sourceName: 'Apple Music',
                name, avatarUrl: cover, coverUrl: cover,
              };
            }).filter(Boolean);
            if (mapped.length > 0) {
              const withArt = mapped.filter((a) => a.avatarUrl);
              const withoutArt = mapped.filter((a) => !a.avatarUrl);
              const ordered = withArt.concat(withoutArt);
              return { items: ordered, total: ordered.length, hasMore: false };
            }
          } catch (_e) {}
          const res = await coda.net.fetch('https://itunes.apple.com/search?term=' + encodeURIComponent(q) + '&country=' + publicCountry(region) + '&lang=zh_cn&media=music&entity=musicArtist&limit=' + lim, { cookies: false, timeout: 9000 });
          const items = (((await res.json()).results) || []).map((row) => {
            if (!row.artistId || !row.artistName) return null;
            return {
              id: String(row.artistId), sourceId: 'itunes', sourceName: 'Apple Music',
              name: String(row.artistName).trim(), avatarUrl: '', coverUrl: '',
            };
          }).filter(Boolean);
          return { items, total: items.length, hasMore: false };
        },
        async searchAlbums(keyword, limit) {
          const region = await storefront();
          const lim = Math.min(Math.max(Number(limit) || 15, 1), 20);
          const res = await coda.net.fetch('https://itunes.apple.com/search?term=' + encodeURIComponent(String(keyword || '')) + '&country=' + publicCountry(region) + '&lang=zh_cn&media=music&entity=album&limit=' + lim, { cookies: false, timeout: 9000 });
          const items = (((await res.json()).results) || []).map((row) => {
            if (!row.collectionId || !row.collectionName) return null;
            const artist = String(row.artistName || 'Apple Music');
            return {
              id: String(row.collectionId), sourceId: 'itunes', sourceName: 'Apple Music',
              title: String(row.collectionName).trim(), name: String(row.collectionName).trim(),
              artistId: row.artistId ? String(row.artistId) : '', artistName: artist, artists: [artist],
              coverUrl: upgradeArtwork(row.artworkUrl100 || ''),
              publishDate: String(row.releaseDate || '').slice(0, 10),
              trackCount: Number(row.trackCount || 0) || 0,
            };
          }).filter(Boolean);
          return { items, total: items.length, hasMore: false };
        },
      },
      'catalog@1': {
        async getPlaylistDetail(entity) {
          const region = await storefront();
          const pid = (typeof entity === 'string' ? entity : String((entity && entity.id) || '')).trim();
          if (!pid) return null;
          const mt = extractMediaUserToken(savedCookie);
          const path = pid.startsWith('p.')
            ? '/v1/me/library/playlists/' + encodeURIComponent(pid) + '?include=tracks&l=zh-Hans-CN'
            : '/v1/catalog/' + region + '/playlists/' + encodeURIComponent(pid) + '?include=tracks&l=zh-Hans-CN';
          const data = await ampGet(path, mt || undefined).catch(() => null);
          const pl = data && Array.isArray(data.data) ? data.data[0] : null;
          if (!pl) return null;
          const attr = pl.attributes || {};
          const tracks = (((pl.relationships && pl.relationships.tracks && pl.relationships.tracks.data) || [])).map((item) => parseAmpSong(item, region)).filter(Boolean);
          const name = String(attr.name || 'Apple Music 歌单');
          return {
            id: pid, sourceId: 'itunes', sourceName: 'Apple Music', name, title: name,
            coverUrl: formatAmpArtwork(attr),
            description: String((attr.description && (attr.description.standard || attr.description.short)) || ''),
            trackCount: tracks.length, tracks, songs: tracks,
          };
        },
        async getArtistDetail(entity) {
          const region = await storefront();
          let artistId = String((entity && entity.id) || '').trim();
          const fallbackName = String((entity && entity.name) || '').trim();
          if (!/^\d+$/.test(artistId)) {
            const q = fallbackName || artistId;
            if (!q) return null;
            const res = await coda.net.fetch('https://itunes.apple.com/search?term=' + encodeURIComponent(q) + '&country=' + publicCountry(region) + '&lang=zh_cn&media=music&entity=musicArtist&limit=5', { cookies: false, timeout: 9000 });
            const first = (((await res.json()).results) || [])[0];
            if (!first || !first.artistId) return null;
            artistId = String(first.artistId);
          }
          const [ampAr, alRes, songRes] = await Promise.all([
            ampGet('/v1/catalog/' + region + '/artists/' + artistId + '?l=zh-Hans-CN').catch(() => null),
            coda.net.fetch('https://itunes.apple.com/lookup?id=' + artistId + '&entity=album&country=' + publicCountry(region) + '&lang=zh_cn&limit=20', { cookies: false, timeout: 9000 }).then((r) => r.json()).catch(() => null),
            coda.net.fetch('https://itunes.apple.com/lookup?id=' + artistId + '&entity=song&country=' + publicCountry(region) + '&lang=zh_cn&limit=30', { cookies: false, timeout: 9000 }).then((r) => r.json()).catch(() => null),
          ]);
          const ampAttr = ampAr && Array.isArray(ampAr.data) && ampAr.data[0] ? ampAr.data[0].attributes : null;
          const arRow = ((alRes && alRes.results) || []).find((r) => r.wrapperType === 'artist') || {};
          const name = String((ampAttr && ampAttr.name) || arRow.artistName || fallbackName || '').trim();
          if (!name) return null;
          const albums = ((alRes && alRes.results) || []).filter((r) => r.wrapperType === 'collection' && r.collectionId).map((row) => ({
            id: String(row.collectionId), sourceId: 'itunes', sourceName: 'Apple Music',
            title: String(row.collectionName || '').trim(), name: String(row.collectionName || '').trim(),
            artistId, artistName: name, artists: [name],
            coverUrl: upgradeArtwork(row.artworkUrl100 || ''),
            publishDate: String(row.releaseDate || '').slice(0, 10),
            trackCount: Number(row.trackCount || 0) || 0,
          }));
          const hotSongs = ((songRes && songRes.results) || []).filter((r) => r.wrapperType === 'track').map((item) => parseItunesItem(item, region)).filter(Boolean);
          const portrait = formatAmpArtwork(ampAttr);
          const cover = portrait || (albums[0] && albums[0].coverUrl) || (hotSongs[0] && hotSongs[0].coverUrl) || '';
          return {
            id: artistId, sourceId: 'itunes', sourceName: 'Apple Music', name, aliases: [],
            avatarUrl: cover, coverUrl: cover, musicSize: hotSongs.length, albumSize: albums.length,
            briefDesc: String(arRow.primaryGenreName || ''),
            artist: { id: artistId, name, coverUrl: cover, description: String(arRow.primaryGenreName || '') },
            hotSongs, songs: hotSongs, albums,
          };
        },
        async getAlbumDetail(entity) {
          const region = await storefront();
          const id = (typeof entity === 'string' ? entity : String((entity && entity.id) || '')).trim();
          if (!id || !/^\d+$/.test(id)) return null;
          function buildItunesAlbum(results) {
            const col = Array.isArray(results) ? results[0] : null;
            if (!col || !col.collectionName) return null;
            const title = String(col.collectionName).trim();
            const artist = String(col.artistName || 'Apple Music');
            const cover = upgradeArtwork(col.artworkUrl100 || '');
            const songs = results.slice(1).filter((r) => r.wrapperType === 'track').map((item) => parseItunesItem(item, region)).filter(Boolean);
            return {
              id, sourceId: 'itunes', sourceName: 'Apple Music', title, name: title, coverUrl: cover,
              artistId: col.artistId ? String(col.artistId) : '', artistName: artist, artists: [artist],
              publishDate: String(col.releaseDate || '').slice(0, 10), company: String(col.copyright || ''),
              description: '', trackCount: songs.length || Number(col.trackCount || 0) || 0,
              album: { id, title, coverUrl: cover, description: '' }, songs, tracks: songs,
            };
          }
          function buildAmpAlbum(data) {
            const alb = data && Array.isArray(data.data) ? data.data[0] : null;
            if (!alb || !alb.attributes || !alb.attributes.name) return null;
            const attr = alb.attributes;
            const title = String(attr.name || '').trim();
            const artist = String(attr.artistName || 'Apple Music');
            const cover = formatAmpArtwork(attr);
            const artistId = String((alb.relationships && alb.relationships.artists && Array.isArray(alb.relationships.artists.data) && alb.relationships.artists.data[0] && alb.relationships.artists.data[0].id) || '');
            const description = String((attr.editorialNotes && (attr.editorialNotes.standard || attr.editorialNotes.short)) || '').trim();
            const rawTracks = (alb.relationships && alb.relationships.tracks && Array.isArray(alb.relationships.tracks.data)) ? alb.relationships.tracks.data : [];
            const songs = rawTracks.map((row) => {
              const s = parseAmpSong(row, region, id);
              if (!s) return null;
              if (!s.coverUrl && cover) s.coverUrl = cover;
              if (!s.albumId) { s.albumId = id; s.album = { id, name: s.albumName || title }; }
              if (!s.artistId && artistId) s.artistId = artistId;
              return s;
            }).filter(Boolean);
            return {
              id, sourceId: 'itunes', sourceName: 'Apple Music', title, name: title, coverUrl: cover,
              artistId, artistName: artist, artists: [artist],
              publishDate: String(attr.releaseDate || '').slice(0, 10),
              company: String(attr.copyright || attr.recordLabel || ''),
              description, trackCount: songs.length || Number(attr.trackCount || 0) || 0,
              album: { id, title, coverUrl: cover, description }, songs, tracks: songs,
            };
          }
          const mt = extractMediaUserToken(savedCookie);
          async function lookup(country) {
            const url = 'https://itunes.apple.com/lookup?id=' + id + '&entity=song&country=' + country.toUpperCase();
            const res = await coda.net.fetch(url + '&lang=zh_cn', { cookies: false, timeout: 9000 });
            return buildItunesAlbum(((await res.json()).results) || []);
          }
          let fallback = await lookup(publicCountry(region)).catch(() => null);
          if (fallback && fallback.songs.length) return fallback;
          // 登录用户优先匹配账号所在区，游客保留原有的港区与中国大陆目录回退。
          for (const country of accountRegion ? [region] : ['cn', 'hk']) {
            const path = '/v1/catalog/' + country + '/albums/' + id + '?l=zh-Hans-CN';
            const album = buildAmpAlbum(await ampGet(path, mt || undefined).catch(() => null));
            if (album && album.songs.length) return album;
            if (!fallback) fallback = album;
          }
          if (accountRegion && region !== 'cn') return fallback;
          const cn = await lookup('cn').catch(() => null);
          return cn && (cn.songs.length || !fallback) ? cn : fallback;
        },
      },
      'playback.audio@1': {
        async getTrackQualities(song) {
          const trackId = catalogTrackId(song);
          const nativeMode = await detectNativeCoreMode();
          const hasNativeCore = Boolean(nativeMode);
          const qualities = [];
          let vipReady = false;
          let alacVerified = false;
          let hiresSupported = false;
          if ((hasNativeCore || DRM_SERVICE_ORIGIN) && trackId) {
            if (hasNativeCore) {
              vipReady = true;
              const hasStoredCandidate = Boolean(storeSession.sealed || storeSecretGet(STORE_SECRET_SLOT));
              const info = hasStoredCandidate ? await getNativeCoreInfo(false) : null;
              const scheme = nativeStoreScheme(info);
              if (scheme) {
                const state = await restoreStoreSession(true);
                alacVerified = Boolean(state && state.loggedIn && state.onlineVerified);
                hiresSupported = Boolean(
                  alacVerified &&
                  info &&
                  Array.isArray(info.qualities) &&
                  info.qualities.includes('hires'),
                );
              }
            } else if (DRM_SERVICE_ORIGIN) {
              let nativeAccount = null;
              let hubOk = false;
              try {
                const statusRes = await coda.net.fetch(DRM_SERVICE_ORIGIN + '/api/itunes/drm/status', {
                  method: 'GET', cookies: false, timeout: 2000,
                });
                if (statusRes && statusRes.ok) {
                  hubOk = true;
                  nativeAccount = await statusRes.json().catch(() => null);
                }
              } catch (_e) {}
              vipReady = Boolean(hubOk && (!nativeAccount || nativeAccount.enabled !== false));
              const notPaused = Boolean(nativeAccount && nativeAccount.alacPaused === false);
              const nativeReady = Boolean(nativeAccount && nativeAccount.native && nativeAccount.native.available);
              const loggedIn = Boolean(nativeAccount && nativeAccount.account && nativeAccount.account.loggedIn);
              alacVerified = Boolean(vipReady && notPaused && nativeReady && loggedIn && nativeAccount.native.liveVerified);
              hiresSupported = Boolean(
                alacVerified &&
                Array.isArray(nativeAccount && nativeAccount.native && nativeAccount.native.qualities) &&
                nativeAccount.native.qualities.includes('hires'),
              );
            }
            if (vipReady) {
              const hasLegacyWebOnly = !alacVerified && Boolean(extractMediaUserToken(savedCookie));
              const lockReason = hasLegacyWebOnly ? '请重新登录以解锁无损' : '请登录 Apple 账号解锁';
              const meta = alacVerified ? getCachedTrackMeta(trackId) : null;
              const trackHasHires = !meta || meta.hasHires;
              const hiresAvailable = Boolean(alacVerified && hiresSupported && trackHasHires);
              const hiresReason = !alacVerified
                ? lockReason
                : (!hiresSupported ? '当前原生核心暂不支持高解析度无损' : (!trackHasHires ? '该曲目无高解析度版本' : ''));
              qualities.push({
                id: 'hires',
                label: '高解析度无损',
                detail: meta && meta.hasHires
                  ? formatAlacSpec(meta.hiresSampleRate, meta.hiresBitDepth, 'ALAC 24-bit / 96–192 kHz')
                  : 'ALAC 24-bit / 96–192 kHz',
                badge: 'Hi-Res',
                bitrateKbps: 4608,
                requiresVip: true,
                available: hiresAvailable,
                selectable: hiresAvailable,
                ...(hiresAvailable ? {} : { reason: hiresReason }),
              });
              qualities.push({
                id: 'lossless',
                label: '无损',
                detail: meta && meta.hasLossless
                  ? formatAlacSpec(meta.losslessSampleRate, meta.losslessBitDepth, 'ALAC 无损')
                  : 'ALAC 无损',
                badge: 'ALAC',
                bitrateKbps: 1411,
                requiresVip: true,
                available: alacVerified,
                selectable: alacVerified,
                ...(alacVerified ? {} : { reason: lockReason, ...(hasLegacyWebOnly ? { needsRelogin: true } : {}) }),
              });
              qualities.push({
                id: 'aac-256',
                label: '高质量',
                detail: hasLegacyWebOnly ? 'AAC 256 kbps · 请重新登录以解锁无损音质' : 'AAC 256 kbps',
                badge: 'AAC 256',
                bitrateKbps: 256,
                requiresVip: true,
                available: true,
                selectable: true,
                ...(hasLegacyWebOnly ? { needsRelogin: true, reloginReason: '请重新登录以解锁无损音质' } : {}),
              });
            }
          }
          qualities.push({
            id: 'higher',
            label: '试听',
            detail: 'AAC 试听片段',
            badge: '试听',
            bitrateKbps: 128,
            requiresVip: false,
            available: true,
            selectable: true,
          });
          return {
            qualities,
            defaultQuality: vipReady ? (alacVerified ? 'lossless' : 'aac-256') : 'higher',
            supportsQualitySwitch: qualities.length > 1,
          };
        },
        async getAudioSource(song, quality) {
          const id = catalogTrackId(song);
          const nativeMode = await detectNativeCoreMode();
          const hasNativeCore = Boolean(nativeMode);
          const hasStoreCandidate = Boolean(storeSession.sealed || storeSecretGet(STORE_SECRET_SLOT));
          const defaultQuality = (hasNativeCore || DRM_SERVICE_ORIGIN) && id
            ? (hasStoreCandidate ? 'lossless' : 'aac-256')
            : 'higher';
          const QUALITY_MAP = {
            hires: 'hires',
            'hi-res': 'hires',
            'alac-hires': 'hires',
            hi_res: 'hires',
            lossless: 'lossless',
            sq: 'lossless',
            flac: 'lossless',
            alac: 'alac',
            'aac-256': 'aac-256',
            aac256: 'aac-256',
            aac: 'aac-256',
            vip: 'aac-256',
            hq: 'aac-256',
            exhigh: 'aac-256',
            high: 'aac-256',
            '320k': 'aac-256',
            standard: 'aac-256',
            '128k': 'aac-256',
            higher: 'higher',
            preview: 'higher',
            trial: 'higher',
          };
          const rawRequested = String(quality || defaultQuality).trim().toLowerCase();
          const requested = Object.prototype.hasOwnProperty.call(QUALITY_MAP, rawRequested)
            ? QUALITY_MAP[rawRequested]
            : rawRequested;
          const isHires = requested === 'hires';
          const isLossless = requested === 'lossless';
          const isAlacExplicit = requested === 'alac';
          const isAac = requested === 'aac-256';
          const isPreview = requested === 'higher';
          if (!isHires && !isLossless && !isAlacExplicit && !isAac && !isPreview) {
            return {
              unavailable: true,
              reason: 'quality_unsupported',
              message: '当前本地整曲解码支持高解析度无损、无损（ALAC）、高质量（AAC 256）与官方试听；该扩展音质暂不可用',
            };
          }

          async function tryResolveStore(storeTier, returnQualityId, strict) {
            if (!id) {
              return { unavailable: true, reason: 'quality_unsupported', message: 'Apple Music 缺少公开曲目 ID，无法解码会员整曲' };
            }
            const hasLegacyWeb = Boolean(extractMediaUserToken(savedCookie));
            if (hasNativeCore) {
              if (!coda.native || typeof coda.native.invokeToBlob !== 'function') {
                return strict
                  ? {
                      unavailable: true,
                      reason: 'quality_unsupported',
                      message: '当前宿主缺少 coda.native.invokeToBlob 音频直写通道，无法发布无损 ALAC M4A。请升级宿主或改用高质量（AAC 256）',
                    }
                  : null;
              }
              const candidate = Boolean(storeSession.sealed || storeSecretGet(STORE_SECRET_SLOT));
              if (!candidate) {
                if (!strict) return null;
                if (hasLegacyWeb && storeTier !== 'aac-256') {
                  return {
                    unavailable: true,
                    reason: 'quality_unsupported',
                    needsRelogin: true,
                    reloginMessage: '请重新登录以解锁无损音质',
                    message: '请重新登录以解锁无损音质',
                  };
                }
                return { unavailable: true, reason: 'login_required', message: '请先使用 Apple Account 登录后再播放无损整曲' };
              }
              const info = await getNativeCoreInfo(false);
              const scheme = nativeStoreScheme(info);
              if (!scheme) {
                return strict
                  ? {
                      unavailable: true,
                      reason: 'quality_unsupported',
                      message: '当前原生插件包不包含无损 ALAC / 会话封存模块（需要支持 apple-auth 的原生变体，且宿主提供 coda.native.invokeToBlob）。请安装对应的 Windows x64 / Android arm64 原生变体包，或改用高质量（AAC 256）',
                    }
                  : null;
              }
              if (storeTier === 'hires' && !(info && Array.isArray(info.qualities) && info.qualities.includes('hires'))) {
                return {
                  unavailable: true,
                  reason: 'quality_unsupported',
                  message: '当前原生插件包暂不支持高解析度无损，请更新插件或改用无损（ALAC）',
                };
              }
              // Fast path: skip the redundant pre-playback `store_session_status(probe=true)`
              // round-trip; `store_resolve_alac` itself authenticates with the sealed session
              // and clears it immediately if Apple reports `login_required`.
              return await resolveStoreTrack(id, storeTier, returnQualityId, nativeMode, scheme);
            }
            if (!DRM_SERVICE_ORIGIN || storeTier === 'aac-256') {
              return strict
                ? { unavailable: true, reason: 'quality_unsupported', message: '当前宿主未启用原生 Apple Music 核心，无损 ALAC 暂不可用' }
                : null;
            }
            try {
              let hubStatus = null;
              try {
                const statusRes = await coda.net.fetch(DRM_SERVICE_ORIGIN + '/api/itunes/drm/status', {
                  method: 'GET', cookies: false, timeout: 5000,
                });
                if (statusRes && statusRes.ok) hubStatus = await statusRes.json();
              } catch (_e) {}
              if (!hubStatus || hubStatus.alacPaused !== false) {
                return strict
                  ? {
                      unavailable: true,
                      reason: 'quality_unsupported',
                      message: (hubStatus && hubStatus.alacPausedReason) || '当前解码服务暂未启用无损 ALAC，请改用高质量（AAC 256）',
                    }
                  : null;
              }
              if (!hubStatus.native || !hubStatus.native.available) {
                return strict
                  ? { unavailable: true, reason: 'quality_unsupported', message: '本机 Hub 未启用原生 Apple Music 核心，无损 ALAC 暂不可用' }
                  : null;
              }
              if (!hubStatus.account || !hubStatus.account.loggedIn) {
                return strict
                  ? { unavailable: true, reason: 'login_required', message: '请先在本机 Hub 登录 Apple Account 订阅账号后再播放无损 ALAC 整曲' }
                  : null;
              }
              const hubQuality = storeTier === 'hires' ? 'hires' : 'alac';
              const res = await coda.net.fetch(DRM_SERVICE_ORIGIN + '/api/itunes/drm/resolve', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                json: { trackId: id, language: 'zh-Hans-CN', quality: hubQuality },
                cookies: false,
                timeout: 20000,
              });
              let data = null;
              try { data = await res.json(); } catch (_e) {}
              if (!res.ok) {
                const code = String((data && (data.code || data.error)) || 'network_error');
                const reason = ['login_required', 'vip_required', 'track_unavailable', 'drm_protected', 'network_error', 'quality_unsupported'].includes(code) ? code : 'unavailable';
                return { unavailable: true, reason, message: (data && data.message) || 'Apple Music 无损整曲暂不可用' };
              }
              if (!data || typeof data.url !== 'string' || !/^https?:\/\//i.test(data.url)) {
                return { unavailable: true, reason: 'network_error', message: 'Apple Music 解码服务没有返回可播放的整曲地址' };
              }
              return {
                url: data.url,
                quality: returnQualityId || storeTier,
                actualQuality: storeTier === 'hires' ? 'alac-hires' : 'alac',
                codec: 'alac',
                isTrial: false,
                resolvedBy: 'Apple Music · 本地 Rust FairPlay 核心（无损 ALAC）',
                expiresAt: Number(data.expiresAt) || 0,
              };
            } catch (_e) {
              return { unavailable: true, reason: 'network_error', message: '连接 Apple Music 整曲解码服务失败，请检查网络或 Hub 配置' };
            }
          }

          async function tryResolveWebAac(targetQuality) {
            if ((!hasNativeCore && !DRM_SERVICE_ORIGIN) || !id) {
              return {
                unavailable: true,
                reason: 'quality_unsupported',
                message: !id
                  ? 'Apple Music 缺少公开曲目 ID，无法解码会员整曲'
                  : '当前客户端尚未启用插件原生模块加载（coda.native）或未安装当前平台原生插件包，请改用官方试听预览',
              };
            }
            const mt = extractMediaUserToken(savedCookie);
            if (!mt) {
              return {
                unavailable: true,
                reason: 'login_required',
                message: '请先登录有有效订阅的 Apple Music 账号，再播放会员整曲',
              };
            }
            if (hasNativeCore) {
              try {
                const payload = {
                  trackId: id,
                  mediaUserToken: mt,
                  language: 'zh-Hans-CN',
                  maxBytes: 80 * 1024 * 1024,
                  returnBase64: !hasLocalFileMediaChannel(),
                };
                if (cachedDevToken && Date.now() - cachedAt < 12 * 3600 * 1000) {
                  payload.developerToken = cachedDevToken;
                }
                const rawReply = nativeMode === 'call'
                  ? await coda.native.call(NATIVE_MODULE_ID, 'resolve_web_aac', payload, { timeoutMs: 45000 })
                  : await coda.native.invoke('resolve_web_aac', payload);
                if (rawReply && rawReply.error) {
                  return mapNativeError(rawReply);
                }
                const nativeRes = rawReply && rawReply.ok && typeof rawReply.ok === 'object' ? rawReply.ok : rawReply;
                if (nativeRes && (nativeRes.unavailable || nativeRes.ok === false)) {
                  return mapNativeError(nativeRes);
                }
                const published = publishNativeAudio(nativeRes);
                if (published && published.url) {
                  return {
                    url: published.url,
                    mimeType: published.mimeType,
                    quality: targetQuality || (nativeRes && nativeRes.quality) || 'aac-256',
                    actualQuality: 'aac-256',
                    codec: 'aac',
                    isTrial: false,
                    resolvedBy: 'Apple Music · 插件内置原生核心（高质量 AAC 256）',
                    expiresAt: published.expiresAt || Number(nativeRes && nativeRes.expiresAt) || 0,
                  };
                }
                return { unavailable: true, reason: 'drm_protected', message: '插件内置原生核心未返回可发布的音频数据' };
              } catch (_e) {
                return { unavailable: true, reason: 'drm_protected', message: '插件内置原生核心解码失败' };
              }
            }
            if (!DRM_SERVICE_ORIGIN) {
              return { unavailable: true, reason: 'quality_unsupported', message: '当前宿主未启用本地 Apple Music 整曲核心' };
            }
            try {
              const res = await coda.net.fetch(DRM_SERVICE_ORIGIN + '/api/itunes/drm/resolve', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                json: { trackId: id, mediaUserToken: mt, language: 'zh-Hans-CN', quality: 'aac-256' },
                cookies: false,
                timeout: 12000,
              });
              let data = null;
              try { data = await res.json(); } catch (_e) {}
              if (!res.ok) {
                const code = String((data && (data.code || data.error)) || 'network_error');
                const reason = code === 'decrypt_failed' ? 'drm_protected'
                  : (['login_required', 'vip_required', 'track_unavailable', 'drm_protected', 'network_error'].includes(code) ? code : 'unavailable');
                return {
                  unavailable: true,
                  reason,
                  message: (data && data.message) || 'Apple Music 会员整曲暂不可用',
                };
              }
              if (!data || typeof data.url !== 'string' || !/^https?:\/\//i.test(data.url)) {
                return {
                  unavailable: true,
                  reason: 'network_error',
                  message: 'Apple Music 解码服务没有返回可播放的整曲地址',
                };
              }
              return {
                url: data.url,
                quality: targetQuality || data.quality || 'aac-256',
                actualQuality: 'aac-256',
                codec: 'aac',
                isTrial: false,
                resolvedBy: data.decodedBy || 'Apple Music · 本地 FairPlay 解码',
                expiresAt: Number(data.expiresAt) || 0,
              };
            } catch (_e) {
              return {
                unavailable: true,
                reason: 'network_error',
                message: '连接 Apple Music 整曲解码服务失败，请检查网络或 Hub 配置',
              };
            }
          }

          if (isHires) {
            return await tryResolveStore('hires', 'hires', true);
          }
          if (isAlacExplicit) {
            return await tryResolveStore('lossless', 'alac', true);
          }
          if (isLossless) {
            return await tryResolveStore('lossless', 'lossless', true);
          }
          if (isAac) {
            if ((!hasNativeCore && !DRM_SERVICE_ORIGIN) || !id) {
              return {
                unavailable: true,
                reason: 'quality_unsupported',
                message: !id
                  ? 'Apple Music 缺少公开曲目 ID，无法解码会员整曲'
                  : '当前客户端尚未启用插件原生模块加载（coda.native）或未安装当前平台原生插件包，请改用官方试听预览',
              };
            }
            // Prefer Store Enhanced HLS AAC 256 when a Store session is active
            // (reuses in-process hot session & master playlist cache with 0 extra login).
            const storeAac = await tryResolveStore('aac-256', 'aac-256', false);
            if (storeAac && !storeAac.unavailable && storeAac.url) {
              return storeAac;
            }
            const mt = extractMediaUserToken(savedCookie);
            if (mt) {
              const webAac = await tryResolveWebAac('aac-256');
              if (webAac && !webAac.unavailable && webAac.url && !hasStoreCandidate) {
                return Object.assign({}, webAac, { needsRelogin: true, reloginMessage: '请重新登录以解锁无损音质' });
              }
              return webAac;
            }
            if (storeAac && storeAac.unavailable) {
              return storeAac;
            }
            return {
              unavailable: true,
              reason: 'login_required',
              message: '请先登录有有效订阅的 Apple Music 账号，再播放高质量整曲',
            };
          }
          const direct = song && song.data && song.data.previewUrl;
          if (direct && String(direct).startsWith('http')) {
            return { url: direct, quality: 'higher', isTrial: true, resolvedBy: 'Apple Music' };
          }
          if (!/^[1-9]\d{0,18}$/.test(id)) {
            return { unavailable: true, reason: 'unavailable', message: 'Apple Music 缺少公开曲目 ID' };
          }
          const region = await storefront();
          for (const country of region === 'cn' ? ['HK', 'CN'] : [region.toUpperCase()]) {
            try {
              const res = await coda.net.fetch('https://itunes.apple.com/lookup?id=' + encodeURIComponent(id) + '&country=' + country, { cookies: false, timeout: 8000 });
              const first = (((await res.json()).results) || [])[0];
              if (first && first.previewUrl) {
                return { url: first.previewUrl, quality: 'higher', isTrial: true, resolvedBy: 'Apple Music' };
              }
            } catch (_e) {}
          }
          return { unavailable: true, reason: 'copyright_restricted', message: 'Apple Music 当前区域未提供该曲目的试听预览流' };
        },
      },
      'lyrics@1': {
        async getLyrics(song) {
          const id = song && song.id ? String(song.id).trim() : '';
          if (!id) return null;
          const MAX_TTML_CREDIT_SCAN_CHARS = 65536;
          const MAX_TTML_SONGWRITERS = 16;
          const MAX_WRITER_RAW_CHARS = 512;
          const CREDIT_PREFIX_RE = /^\s*(作词|作曲|词曲|编曲|填词|制作人|监制|作詞|詞曲|編曲|填詞|監製|Lyrics|Composed|Composer)\s*[:：]/i;
          const decodeXml = (raw) => String(raw || '')
            .replace(/&#x([0-9a-fA-F]{1,6});/gi, (_full, hex) => {
              const cp = Number.parseInt(hex, 16);
              if (!Number.isFinite(cp) || cp < 0x20 || cp > 0x10FFFF || (cp >= 0xD800 && cp <= 0xDFFF)) return '';
              try { return String.fromCodePoint(cp); } catch (_e) { return ''; }
            })
            .replace(/&#(\d{1,7});/g, (_full, dec) => {
              const cp = Number.parseInt(dec, 10);
              if (!Number.isFinite(cp) || cp < 0x20 || cp > 0x10FFFF || (cp >= 0xD800 && cp <= 0xDFFF)) return '';
              try { return String.fromCodePoint(cp); } catch (_e) { return ''; }
            })
            .replace(/&nbsp;/gi, ' ')
            .replace(/&apos;/gi, "'")
            .replace(/&quot;/gi, '"')
            .replace(/&lt;/gi, '<')
            .replace(/&gt;/gi, '>')
            .replace(/&amp;/gi, '&')
            .replace(/\s+/g, ' ')
            .trim();
          const escapeXmlText = (raw) => String(raw || '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;');
          const pushCreditName = (list, raw) => {
            if (!Array.isArray(list) || list.length >= MAX_TTML_SONGWRITERS) return;
            const clean = String(raw || '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
            if (clean && !list.includes(clean)) list.push(clean);
          };
          const emptyBuckets = () => ({
            lyricists: [],
            composers: [],
            songwriters: [],
            arrangers: [],
            producers: [],
            execProducers: [],
            composerName: '',
          });
          const classifyCreditRole = (roleRaw) => {
            const role = String(roleRaw || '').trim();
            if (!role) return '';
            const lower = role.toLowerCase();
            if (
              role === '作词' || role === '作詞' || role === '填词' || role === '填詞' ||
              role === '作词人' || role === '作词家' || role === '作詞人' || role === '作詞家' ||
              lower === 'lyricist' || lower === 'lyrics' || lower === 'lyrics by'
            ) return 'lyricists';
            if (
              role === '作曲' || role === '作曲家' || role === '作曲人' ||
              lower === 'composer' || lower === 'composed by' || lower === 'music'
            ) return 'composers';
            if (
              role === '词曲' || role === '詞曲' || role === '词曲作者' || role === '詞曲作者' ||
              lower === 'songwriter' || lower === 'songwriters' || lower === 'writer' || lower === 'writers'
            ) return 'songwriters';
            if (
              role === '编曲' || role === '編曲' || role === '编曲人' || role === '編曲人' ||
              lower === 'arranger' || lower === 'arranged by' || lower === 'arrangement'
            ) return 'arrangers';
            if (
              role === '制作人' || role === '製作人' ||
              lower === 'producer' || lower === 'produced by'
            ) return 'producers';
            if (
              role === '监制' || role === '監製' || role === '执行监制' || role === '執行監製' ||
              lower === 'executive producer'
            ) return 'execProducers';
            return '';
          };
          const extractTtmlHeadCredits = (ttmlText) => {
            const buckets = emptyBuckets();
            const raw = String(ttmlText || '');
            const boundedPrefix = raw.slice(0, MAX_TTML_CREDIT_SCAN_CHARS + 16);
            const headCloseMatch = /<\/(?:[a-zA-Z0-9_-]+:)?head>/i.exec(boundedPrefix);
            const scanText = headCloseMatch && headCloseMatch.index < MAX_TTML_CREDIT_SCAN_CHARS
              ? boundedPrefix.slice(0, headCloseMatch.index + headCloseMatch[0].length)
              : raw.slice(0, MAX_TTML_CREDIT_SCAN_CHARS);
            const lowerScan = scanText.toLowerCase();
            const openRe = /<(?:([a-zA-Z0-9_-]+):)?songwriter\b[^>]{0,256}>/gi;
            let m;
            while (buckets.songwriters.length < MAX_TTML_SONGWRITERS && (m = openRe.exec(scanText)) !== null) {
              const prefix = m[1] ? (m[1].toLowerCase() + ':') : '';
              const closeTag = '</' + prefix + 'songwriter>';
              const contentStart = openRe.lastIndex;
              const closeIdx = lowerScan.indexOf(closeTag, contentStart);
              if (closeIdx < 0) break;
              if (closeIdx - contentStart <= MAX_WRITER_RAW_CHARS) {
                const inner = scanText.slice(contentStart, closeIdx).replace(/<[^>]{0,256}>/g, '');
                pushCreditName(buckets.songwriters, decodeXml(inner));
              }
              openRe.lastIndex = closeIdx + closeTag.length;
            }
            const metaRe = /<(?:[a-zA-Z0-9_-]+:)?meta\b([^>]{1,512})\/?>/gi;
            let metaCount = 0;
            while (metaCount < 128 && (m = metaRe.exec(scanText)) !== null) {
              metaCount += 1;
              const attrs = m[1] || '';
              const keyMatch = /\bkey\s*=\s*(?:"([^"]{1,64})"|'([^']{1,64})')/i.exec(attrs);
              const valMatch = /\bvalue\s*=\s*(?:"([^"]{1,512})"|'([^']{1,512})')/i.exec(attrs);
              if (!keyMatch || !valMatch) continue;
              const bucket = classifyCreditRole(decodeXml(keyMatch[1] || keyMatch[2] || ''));
              if (bucket) pushCreditName(buckets[bucket], decodeXml(valMatch[1] || valMatch[2] || ''));
            }
            return buckets;
          };
          const parseAmpCreditsPayload = (payload) => {
            const buckets = emptyBuckets();
            const categories = payload && Array.isArray(payload.data) ? payload.data : [];
            let count = 0;
            for (let i = 0; i < categories.length; i++) {
              const cat = categories[i];
              const kind = String((cat && cat.attributes && cat.attributes.kind) || '').toLowerCase();
              if (kind && kind !== 'composer-and-lyrics' && kind !== 'production-and-engineering') continue;
              const artists = (cat && cat.relationships && cat.relationships['credit-artists'] && Array.isArray(cat.relationships['credit-artists'].data))
                ? cat.relationships['credit-artists'].data
                : [];
              for (let j = 0; j < artists.length; j++) {
                const attr = artists[j] && artists[j].attributes;
                const name = String((attr && attr.name) || '').slice(0, MAX_WRITER_RAW_CHARS).trim();
                const roles = attr && Array.isArray(attr.roleNames) ? attr.roleNames : [];
                if (!name || roles.length === 0) continue;
                for (let k = 0; k < roles.length; k++) {
                  const bucket = classifyCreditRole(roles[k]);
                  if (bucket) {
                    pushCreditName(buckets[bucket], name);
                    count += 1;
                  }
                }
              }
            }
            return count > 0 ? buckets : null;
          };
          const fetchAmpSongCredits = async (trackId, mt) => {
            if (!/^[1-9]\d{0,18}$/.test(trackId)) return null;
            const region = await storefront();
            const candidates = [];
            const addRegion = (code) => {
              const c = String(code || '').trim().toLowerCase();
              if (/^[a-z]{2}$/.test(c) && !candidates.includes(c)) candidates.push(c);
            };
            const pathMatch = /^\/([a-z]{2})\//i.exec(String((song && song.data && song.data.webPlayerPath) || ''));
            if (pathMatch) addRegion(pathMatch[1]);
            addRegion(region);
            addRegion(publicCountry(region));
            for (let i = 0; i < candidates.length; i++) {
              try {
                const data = await ampGet(
                  '/v1/catalog/' + candidates[i] + '/songs/' + encodeURIComponent(trackId) + '/credits?l=zh-Hans-CN',
                  mt || undefined,
                  false,
                  2600,
                );
                const parsed = parseAmpCreditsPayload(data);
                if (parsed) return parsed;
              } catch (_e) {}
            }
            // 部分早期单曲未开放 /credits 子资源但目录详情保留 composerName，仅在本地缺省时轻量兜底一次。
            if (!String((song && song.data && song.data.composerName) || '').trim()) {
              for (let i = 0; i < candidates.length; i++) {
                try {
                  const detail = await ampGet(
                    '/v1/catalog/' + candidates[i] + '/songs/' + encodeURIComponent(trackId) + '?l=zh-Hans-CN',
                    mt || undefined,
                    false,
                    2200,
                  );
                  const composer = String((detail && detail.data && detail.data[0] && detail.data[0].attributes && detail.data[0].attributes.composerName) || '').trim();
                  if (composer) {
                    const fallback = emptyBuckets();
                    fallback.composerName = composer;
                    return fallback;
                  }
                } catch (_e) {}
              }
            }
            return null;
          };
          const buildCreditLines = (ampCredits, ttmlCredits) => {
            const amp = ampCredits || emptyBuckets();
            const head = ttmlCredits || emptyBuckets();
            const lyricists = amp.lyricists.length > 0 ? amp.lyricists : head.lyricists;
            const composers = amp.composers.length > 0 ? amp.composers : head.composers;
            const arrangers = amp.arrangers.length > 0 ? amp.arrangers : head.arrangers;
            const producers = amp.producers.length > 0 ? amp.producers : head.producers;
            const execProducers = producers.length === 0 ? amp.execProducers : [];
            const lines = [];
            if (lyricists.length > 0) lines.push('作词：' + lyricists.join(' / '));
            if (composers.length > 0) lines.push('作曲：' + composers.join(' / '));
            if (lyricists.length === 0 && composers.length === 0) {
              const writers = [];
              const sourceWriters = amp.songwriters.length > 0 ? amp.songwriters : head.songwriters;
              for (let i = 0; i < sourceWriters.length; i++) pushCreditName(writers, sourceWriters[i]);
              if (writers.length === 0) {
                const rawComposer = String(
                  (song && song.data && song.data.composerName) || amp.composerName || '',
                ).slice(0, MAX_WRITER_RAW_CHARS).trim();
                if (rawComposer) {
                  rawComposer.split(/[\/、,&]+/).forEach((part) => pushCreditName(writers, part));
                }
              }
              if (writers.length > 0) lines.push('词曲：' + writers.join(' / '));
            }
            if (arrangers.length > 0) lines.push('编曲：' + arrangers.join(' / '));
            if (producers.length > 0) lines.push('制作人：' + producers.join(' / '));
            if (execProducers.length > 0) lines.push('监制：' + execProducers.join(' / '));
            return lines;
          };
          const injectTtmlCredits = (ttmlText, creditLines) => {
            const raw = String(ttmlText || '');
            if (!Array.isArray(creditLines) || creditLines.length === 0) return raw;
            const bodyMatch = /<(?:[a-zA-Z0-9_-]+:)?body\b[^>]*>/i.exec(raw);
            if (!bodyMatch) return raw;
            const bodyAfter = bodyMatch.index + bodyMatch[0].length;
            const probeSlice = raw.slice(bodyAfter, bodyAfter + 8192);
            const pScanRe = /<((?:[a-zA-Z0-9_-]+:)?)p\b[^>]*>([\s\S]*?)<\/\1p>/gi;
            let checked = 0;
            let pm;
            while (checked < 8 && (pm = pScanRe.exec(probeSlice)) !== null) {
              checked += 1;
              const plain = decodeXml(String(pm[2] || '').replace(/<[^>]{0,256}>/g, ''));
              if (CREDIT_PREFIX_RE.test(plain)) return raw;
            }
            const firstPMatch = /<((?:[a-zA-Z0-9_-]+:)?)p\b/i.exec(raw.slice(bodyAfter));
            if (!firstPMatch) return raw;
            const insertAt = bodyAfter + firstPMatch.index;
            const pTag = (firstPMatch[1] || '') + 'p';
            const injected = creditLines
              .map((line) => '<' + pTag + ' begin="00:00.000" end="00:00.001">' + escapeXmlText(line) + '</' + pTag + '>')
              .join('');
            return raw.slice(0, insertAt) + injected + raw.slice(insertAt);
          };
          const buildTtmlReply = (rawTtml, provider, ampCredits) => {
            const txt = String(rawTtml || '');
            const headCredits = extractTtmlHeadCredits(txt);
            const creditLines = buildCreditLines(ampCredits, headCredits);
            const enrichedTtml = injectTtmlCredits(txt, creditLines);
            const creditLrc = creditLines.map((line) => '[00:00.00]' + line).join('\n');
            return {
              main: { format: 'ttml', text: enrichedTtml },
              ttml: enrichedTtml,
              lrc: creditLrc || enrichedTtml,
              provider,
            };
          };
          const mt = extractMediaUserToken(savedCookie);
          const creditsPromise = fetchAmpSongCredits(id, mt).catch(() => null);
          try {
            if (/^[a-zA-Z0-9_-]+$/.test(id)) {
              const amll = await coda.net.fetch('https://cdn.jsdelivr.net/gh/amll-dev/amll-ttml-db@main/am-lyrics/' + id + '.ttml', { cookies: false, timeout: 2600 });
              if (amll.ok) {
                const txt = await amll.text();
                if (txt.indexOf('<tt') >= 0 && txt.indexOf('<p') >= 0) {
                  return buildTtmlReply(txt, 'AMLL TTML DB', await creditsPromise);
                }
              }
            }
          } catch (_e) {}
          if (!mt) return null;
          try {
            const region = await storefront();
            const data = await ampGet('/v1/catalog/' + region + '/songs/' + encodeURIComponent(id) + '/lyrics?l=zh-Hans-CN', mt);
            const ttml = data && data.data && data.data[0] && data.data[0].attributes && data.data[0].attributes.ttml;
            if (ttml && String(ttml).trim()) {
              return buildTtmlReply(ttml, 'Apple Music', await creditsPromise);
            }
          } catch (_e) {}
          return null;
        },
      },
      'auth@1': {
        webLoginUrl: APPLE_OFFICIAL_LOGIN_URL,
        webLoginAuthorizeUrl: null,
        // Informational hints for generic shells. Hosts do not need any Apple-
        // specific UI: they simply invoke the standard auth@1 passwordLogin /
        // validate / restoreSession methods and (when offered) generic text/OTP
        // prompts built from these plain fields.
        passwordAccountKind: 'email',
        requiresCountryCode: false,
        passwordRequiresNativeAddon: true,
        loginUi: 'plugin-store-native-or-two-step',
        loginUiLabel: 'Apple Account 登录',
        loginUiHint: '使用 Apple Account 邮箱与密码登录（支持 6 位受信任设备或短信双重认证），一次登录自动支持无损与高质量播放；登录态在本地加密保存，重启后自动恢复。',
        storeLogin: {
          supportsBegin: true,
          supportsVerify: true,
          supportsSendCode: true,
          platformInteractiveWindow: 'detected-from-native-info-storeInteractiveLogin',
          fields: [
            { name: 'email', label: 'Apple Account 邮箱', type: 'email', required: true },
            { name: 'password', label: '密码', type: 'password', required: true, persists: false },
            { name: 'twoFactor', label: '双重认证验证码（6 位）', type: 'otp', length: 6, requiredOn: 'two_factor_required' },
          ],
          beginMethod: 'storeLoginBegin',
          verifyMethod: 'storeLoginVerify',
          sendCodeMethod: 'sendTwoFactorCode',
          channels: ['trusted_device', 'sms'],
          challengeFields: ['pendingToken', 'challengeId', 'flowId'],
          codeFields: ['twoFactor', 'code', 'verificationCode'],
        },
        twoFactorChallenge: {
          supportsResend: true,
          supportsChannelSwitch: true,
          sendMethod: 'sendTwoFactorCode',
          verifyMethod: 'storeLoginVerify',
        },
        webLoginCookie: {
          loginUrl: APPLE_OFFICIAL_LOGIN_URL,
          cookieUrl: 'https://music.apple.com/',
          cookieNames: ['media-user-token'],
          allowedOrigins: [
            'https://music.apple.com',
            'https://beta.music.apple.com',
            'https://itunes.apple.com',
            'https://idmsa.apple.com',
            'https://authorize.music.apple.com',
            'https://appleid.apple.com',
          ],
        },
        loginButtonLabel: '登录 Apple Music',
        webLoginTitle: 'Apple Music',
        webLoginHint: '使用 Apple Account 邮箱登录后即可解锁无损与高质量播放；若当前为旧网页凭据会话，请重新登录以解锁无损音质。',
        webLoginTokenLabel: 'Apple Music 网页凭据（media-user-token）',
        async validate(creds) {
          const raw = String((creds && creds.cookie) || savedCookie || '').trim();
          if (raw === STORE_SESSION_MARKER) {
            const state = await restoreStoreSession(true);
            return Boolean(state.loggedIn && state.onlineVerified) || Boolean(state.loggedIn && state.warning === 'network_error');
          }
          await verifyProfile(raw || savedCookie);
          return true;
        },
        restoreSession(creds) {
          const raw = String((creds && creds.cookie) || '').trim();
          if (raw === STORE_SESSION_MARKER || (!raw && savedCookie === STORE_SESSION_MARKER)) {
            setSession(STORE_SESSION_MARKER);
            return (async () => {
              const state = await restoreStoreSession(true);
              if (!state.loggedIn) return { ok: false, loggedIn: false, reason: 'login_required' };
              return {
                ok: true,
                loggedIn: true,
                storefront: state.storefront || '',
                onlineVerified: Boolean(state.onlineVerified),
                ...(state.onlineVerified ? {} : { warning: state.warning || 'network_error' }),
              };
            })();
          }
          // Legacy Apple Music web media-user-token path stays synchronous and
          // side-effect free on network: savedCookie is set immediately; the
          // existing AAC/search/library routes keep their lazy profile checks.
          const mt = extractMediaUserToken(raw);
          if (!mt) throw new Error('缺少有效授权');
          setSession('media-user-token=' + mt);
        },
        async credentialLogin(credential) {
          if (String(credential || '').trim() === STORE_SESSION_MARKER) {
            return { ok: true, credentials: { cookie: STORE_SESSION_MARKER } };
          }
          return null;
        },
        // Standard auth@1 email/password entry. Works on any host platform:
        // Windows launches the plugin's own Win32 dialog to finish 2FA when
        // available and useful; headless platforms receive a pendingToken and
        // continue through auth@1.storeLoginVerify or a repeated passwordLogin.
        async passwordLogin(params) {
          const p = params && typeof params === 'object' ? params : {};
          const mode = await detectNativeCoreMode();
          const info = await getNativeCoreInfo(true);
          const scheme = nativeStoreScheme(info);
          if (!mode || !scheme) {
            return {
              ok: false,
              loggedIn: false,
              code: 'store_unavailable',
              message: '当前原生插件包不包含 Store ALAC / 会话封存能力，或宿主缺少 coda.native.invokeToBlob。请安装对应平台的原生插件包，或使用 Apple Music 网页会员 AAC 256K 登录。',
            };
          }
          const email = String(p.email || p.account || p.phone || '').trim();
          const password = String(p.password || '');
          const code = String(p.twoFactor || p.code || p.verificationCode || '').trim();
          let pendingToken = String(p.pendingToken || p.challengeId || p.flowId || p.token || '').trim();
          const challengeAction = String(p.challengeAction || p.action || '').trim().toLowerCase();
          const wantsSendCode = Boolean(
            challengeAction === 'resend' ||
            challengeAction === 'switch_channel' ||
            challengeAction === 'send_code' ||
            p.resend === true ||
            (typeof p.switchChannel === 'string' && p.switchChannel.trim()),
          );
          if (!pendingToken && (code || p.twoFactorRequired || wantsSendCode)) {
            // Generic-host fallback: some hosts re-call passwordLogin(email,
            // password, code) without echoing our pendingToken. Match the
            // newest live challenge for the same account instead.
            pendingToken = findStoreLoginFlow('', email);
          }
          if (pendingToken) {
            if (!code && wantsSendCode) {
              return await sendStoreLoginCodeFlow(pendingToken, {
                channel: p.channel || p.channelId || p.switchChannel || p.mode,
                targetId: p.targetId !== undefined ? p.targetId : p.phoneId,
              }, mode);
            }
            if (!code) {
              const existing = storeLoginFlows.get(pendingToken);
              if (!existing) {
                return { ok: false, loggedIn: false, needsTwoFactor: false, code: 'login_required', message: '双重认证挑战已失效，请重新输入账号密码' };
              }
              return storeChallengeResult(existing);
            }
            return await verifyStoreLoginFlow(pendingToken, code, mode);
          }
          if (!email || !email.includes('@') || !password) {
            return { ok: false, loggedIn: false, code: 'login_failed', message: '请输入 Apple Account 邮箱和密码' };
          }
          const epoch = storeEpoch;
          let res = await beginStoreLoginInternal(email, password, mode, scheme);
          if (res && res.needsTwoFactor === true && res.pendingToken) {
            // A generic host may submit email + password + 6-digit code in one
            // call even if it never surfaced pendingToken. Complete the freshly
            // created challenge with that code directly instead of discarding it.
            if (code) {
              return await verifyStoreLoginFlow(res.pendingToken, code, mode);
            }
            const preferTwoStep = p.interactive === false || p.preferTwoStep === true || p.twoStepOnly === true;
            if (scheme.interactive && !preferTwoStep) {
              const flow = storeLoginFlows.get(res.pendingToken);
              if (flow && flow.epoch === epoch) {
                // Plugin-owned Win32 dialog handles 2FA; no platform form needed.
                let uiRaw;
                try {
                  // Continue from the sealed challenge only; the password is
                  // not handed back to the dialog or to JavaScript after begin.
                  uiRaw = await nativeInvokeCore(mode, 'store_login_interactive', {
                    pendingSession: flow.pendingSession,
                  }, { timeoutMs: STORE_INTERACTIVE_TIMEOUT_MS });
                } catch (_uiErr) {
                  return res;
                }
                const ui = unwrapNativeReply(uiRaw);
                if (ui && ui.ok === true && ui.loggedIn === true) {
                  if (epoch !== storeEpoch) {
                    return { ok: false, loggedIn: false, code: 'login_cancelled', message: '登录状态已变更，请重新登录' };
                  }
                  if (!persistStoreSession(ui, scheme, { key: flow.key })) {
                    return { ok: false, loggedIn: false, code: 'secret_store_failed', message: '无法保存加密的 Apple Store 登录态，请检查系统凭据存储权限' };
                  }
                  return commitStoreLoginSuccess(ui, scheme, flow.key);
                }
                if (ui && ui.needsTwoFactor === true) {
                  // The DLL closed/cancelled or returned to a pending state. The
                  // flow remains usable for an explicit 6-digit code retry.
                  if (typeof ui.pendingSession === 'string' && isSealedForScheme(ui.pendingSession, scheme)) {
                    flow.pendingSession = ui.pendingSession.trim();
                    flow.expiresAt = Date.now() + STORE_LOGIN_FLOW_TTL_MS;
                    storeLoginFlows.set(flow.id, flow);
                  }
                  return storeChallengeResult(flow, String(ui.message || '请继续提交 6 位验证码，或重新打开登录窗口'));
                }
                if (ui && ui.code === 'login_cancelled') {
                  // Keep the challenge valid for an explicit retry via code.
                  return { ...storeChallengeResult(flow), code: 'login_cancelled', message: '已关闭登录窗口，请输入 6 位双重认证验证码完成登录，或重新发起登录' };
                }
                if (ui && ui.ok === true && ui.loggedIn !== true && ui.needsTwoFactor === true) return storeChallengeResult(flow);
                return res;
              }
            }
            return res;
          }
          if (res && res.ok === false) {
            return res;
          }
          if (res && res.code) {
            // Native transport errors are surfaced as a structured login failure.
            res.message = res.message || 'Apple Store 登录失败，请稍后重试';
          }
          return res;
        },
        // Cross-platform two-step Step 1: email + password -> either logged in
        // or a pending 2FA challenge token. Never launches a GUI window.
        async storeLoginBegin(params) {
          const p = params && typeof params === 'object' ? params : {};
          const mode = await detectNativeCoreMode();
          const info = await getNativeCoreInfo(true);
          const scheme = nativeStoreScheme(info);
          if (!mode || !scheme) {
            return { ok: false, loggedIn: false, code: 'store_unavailable', message: '当前原生插件包不包含 Store ALAC / 会话封存能力' };
          }
          if (!scheme.twoStep) {
            return { ok: false, loggedIn: false, code: 'unsupported_op', message: '当前原生插件包不提供两步 Store 登录，请使用 Windows 自带登录窗口' };
          }
          const email = String(p.email || p.account || p.username || '').trim();
          const password = String(p.password || '');
          if (!email || !email.includes('@') || !password) {
            return { ok: false, loggedIn: false, code: 'login_failed', message: '请输入 Apple Account 邮箱和密码' };
          }
          return await beginStoreLoginInternal(email, password, mode, scheme);
        },
        // Cross-platform two-step Step 2a: resend trusted-device push or switch
        // to SMS delivery on an active 2FA challenge without retyping password.
        async sendTwoFactorCode(params) {
          const p = params && typeof params === 'object' ? params : {};
          const mode = await detectNativeCoreMode();
          const info = await getNativeCoreInfo(true);
          const scheme = nativeStoreScheme(info);
          if (!mode || !scheme) {
            return { ok: false, loggedIn: false, code: 'store_unavailable', message: '当前原生插件包不包含 Store ALAC / 会话封存能力' };
          }
          let token = String(p.pendingToken || p.challengeId || p.flowId || p.token || '').trim();
          if (!token) {
            token = findStoreLoginFlow('', String(p.email || p.account || ''));
          }
          if (!token) {
            return { ok: false, loggedIn: false, needsTwoFactor: false, code: 'login_required', message: '双重认证挑战已失效，请重新输入账号密码' };
          }
          return await sendStoreLoginCodeFlow(token, p, mode);
        },
        async storeLoginSendCode(params) {
          return await this.sendTwoFactorCode(params);
        },
        // Cross-platform two-step Step 2: pendingToken + 6-digit code -> logged
        // in. The encrypted challenge (and AES key on non-Windows) stays in
        // per-flow JS memory only; the password never returns to JS or storage.
        async storeLoginVerify(params) {
          const p = params && typeof params === 'object' ? params : {};
          const mode = await detectNativeCoreMode();
          const info = await getNativeCoreInfo(true);
          const scheme = nativeStoreScheme(info);
          if (!mode || !scheme) {
            return { ok: false, loggedIn: false, code: 'store_unavailable', message: '当前原生插件包不包含 Store ALAC / 会话封存能力' };
          }
          let token = String(p.pendingToken || p.challengeId || p.flowId || p.token || '').trim();
          const code = String(p.code || p.twoFactor || p.verificationCode || '').trim();
          if (!token) {
            token = findStoreLoginFlow('', String(p.email || p.account || ''));
          }
          if (!token) {
            return { ok: false, loggedIn: false, needsTwoFactor: false, code: 'login_required', message: '缺少双重认证挑战标识，请重新发起登录' };
          }
          return await verifyStoreLoginFlow(token, code, mode);
        },
        // Legacy/custom helper: explicitly request the plugin's own native GUI
        // login (Windows only). On headless platforms use storeLoginBegin/Verify.
        async interactiveStoreLogin(params) {
          const mode = await detectNativeCoreMode();
          const info = await getNativeCoreInfo(true);
          const scheme = nativeStoreScheme(info);
          if (!mode || !scheme) {
            return { ok: false, loggedIn: false, code: 'store_unavailable', message: '当前原生插件包不包含 Store 登录能力' };
          }
          if (!scheme.interactive) {
            return {
              ok: false,
              loggedIn: false,
              code: 'unsupported_op',
              message: '当前平台不提供内置独立登录窗口，请直接在应用内登录表单完成邮箱密码与双重认证。',
            };
          }
          const p = params && typeof params === 'object' ? params : {};
          const epoch = storeEpoch;
          const pendingInput = String(p.pendingSession || '').trim();
          const payload = {};
          if (p.email) payload.email = String(p.email);
          if (p.password) payload.password = String(p.password);
          if (pendingInput) payload.pendingSession = pendingInput;
          let raw;
          try {
            raw = await nativeInvokeCore(mode, 'store_login_interactive', payload, { timeoutMs: STORE_INTERACTIVE_TIMEOUT_MS });
          } catch (_err) {
            return { ok: false, loggedIn: false, code: 'login_cancelled', message: '插件内置 Store 登录窗口未完成或超时' };
          }
          const res = unwrapNativeReply(raw);
          if (!res || typeof res !== 'object') {
            return { ok: false, loggedIn: false, code: 'login_failed', message: '插件内置 Store 登录窗口返回无效结果' };
          }
          if (res.ok === true && res.loggedIn === true) {
            if (epoch !== storeEpoch) {
              return { ok: false, loggedIn: false, code: 'login_cancelled', message: '登录状态已变更，请重新登录' };
            }
            if (!persistStoreSession(res, scheme, null)) {
              return { ok: false, loggedIn: false, code: 'secret_store_failed', message: '无法把加密的 Apple Store 登录态写入 coda.secrets 声明的凭据槽位（' + scheme.id + '）' };
            }
            return commitStoreLoginSuccess(res, scheme, '');
          }
          if (res.needsTwoFactor === true && typeof res.pendingSession === 'string') {
            const flow = registerStoreLoginFlow(res, scheme, p.email || '');
            if (!flow) {
              return { ok: false, loggedIn: false, code: 'decrypt_failed', message: '无法创建加密的 Apple 双重认证挑战' };
            }
            storeSession.pending = flow.id;
            return storeChallengeResult(flow, String(res.message || 'Apple 要求双重认证，请输入 6 位验证码'));
          }
          if (res.code === 'login_required') clearStoreLoginFlows();
          return res;
        },
        async getProfile(creds) {
          const raw = String((creds && creds.cookie) || '').trim();
          if (raw === STORE_SESSION_MARKER || savedCookie === STORE_SESSION_MARKER) {
            const state = await restoreStoreSession(false);
            if (!state.loggedIn) return null;
            return { nickname: 'Apple Music 会员', storefront: state.storefront || '' };
          }
          try { return (await verifyProfile((creds && creds.cookie) || savedCookie)).profile; } catch (_e) { return null; }
        },
        async getMembership(creds) {
          const raw = String((creds && creds.cookie) || '').trim();
          if (raw === STORE_SESSION_MARKER || savedCookie === STORE_SESSION_MARKER) {
            const state = await restoreStoreSession(false);
            if (!state.loggedIn) return null;
            return { isVip: true, label: 'Apple Music · 无损' };
          }
          try { return (await verifyProfile((creds && creds.cookie) || savedCookie)).membership; } catch (_e) { return null; }
        },
        async logout() {
          setSession('');
          clearStoredSession();
          const mode = await detectNativeCoreMode();
          if (mode) {
            try { await nativeInvokeCore(mode, 'store_logout', {}, { timeoutMs: 5000 }); } catch (_e) {}
          }
          return { ok: true, loggedIn: false };
        },
      },
      'library@1': {
        async getUserPlaylists() {
          const mt = extractMediaUserToken(savedCookie);
          if (!mt) return [];
          const page = await ampGet('/v1/me/library/playlists?limit=50&l=zh-Hans-CN', mt);
          if (!page || !Array.isArray(page.data)) throw new Error('歌单列表加载失败');
          return page.data.map((it) => parseAmpPlaylist(it, true)).filter(Boolean);
        },
        async getLikedSongs() {
          const region = await storefront();
          const mt = extractMediaUserToken(savedCookie);
          if (!mt) return [];
          const page = await ampGet('/v1/me/library/songs?limit=50&l=zh-Hans-CN', mt);
          return ((page && page.data) || []).map((item) => parseAmpSong(item, region)).filter(Boolean);
        },
        async getUserLibrary() {
          const [playlists, likedSongs] = await Promise.all([
            library.getUserPlaylists().catch(() => []),
            library.getLikedSongs().catch(() => []),
          ]);
          return { sourceId: 'itunes', playlists, playlistGroups: summarizeGroups(playlists), likedSongs, albums: [], artists: [], recentSongs: [] };
        },
        async setLiked(song, liked) {
          const mt = extractMediaUserToken(savedCookie);
          if (!mt) throw new Error('请先授权 Apple Music 账号后再同步喜欢状态');
          const rawId = typeof song === 'string'
            ? song.trim()
            : String((song && ((song.data && song.data.appleCatalogId) || song.id)) || '').trim();
          if (!/^(\d+|i\.[A-Za-z0-9_-]+)$/.test(rawId)) {
            throw new Error('缺少有效的 Apple Music 曲目 ID');
          }
          const endpoint = (rawId.startsWith('i.') ? '/v1/me/ratings/library-songs/' : '/v1/me/ratings/songs/')
            + encodeURIComponent(rawId);
          const wantLiked = Boolean(liked);
          if (wantLiked) {
            await ampRequest('PUT', endpoint, mt, { type: 'ratings', attributes: { value: 1 } });
          } else {
            await ampRequest('DELETE', endpoint, mt);
          }
          return { ok: true, liked: wantLiked };
        },
      },
    },
  };
  // 一些宿主会脱离原对象调用能力方法，使用闭包保留资料库引用。
  const library = source.capabilities['library@1'];
  coda.sources.register(source);
  // Automatic restore after plugin/client restart: the host only needs to
  // supply coda.secrets plus the generic native addon API. Restore is lazy and
  // background (no blocking UI); errors never eject the signed-in web account.
  if (coda.native && coda.secrets && typeof coda.secrets.get === 'function') {
    Promise.resolve().then(() => restoreStoreSession(false)).catch(() => {});
  }
}

module.exports = { activate };
