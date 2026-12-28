// Apple Music 会员整曲解码服务：校验订阅、异步解码并输出带 Range 的短期音频流。
// 解码完全在本机完成：AAC 256K 优先走共享纯 Rust `coda-apple-core`（内置 Kotone FairPlay
// SPC/CKC 与 cbc2 解密重封装，无需 Python/FFmpeg），必要时兼容回退至 Python worker（含
// Widevine 回退）。ALAC 无损链路因 Apple 端阻断新设备 Store 注册暂不可用（默认暂停，仅
// 实验性环境变量可解锁）。不连接 wrapper 或任何第三方在线解码服务。

import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const WORKER_PATH = path.join(__dirname, 'apple_music_drm.py');
const FAIRPLAY_LOCAL_PATH = path.join(__dirname, 'fairplay_local.py');
const WVD_PATH = path.join(__dirname, 'apple_music_device.wvd');
const NATIVE_WORKER_PATH = path.resolve(
  __dirname,
  '..',
  'native',
  'apple-core',
  'target',
  'release',
  process.platform === 'win32' ? 'coda-apple-core.exe' : 'coda-apple-core',
);
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36';
const MAX_BODY_BYTES = 16 * 1024;
const TERMINAL_REASONS = new Set([
  'login_required',
  'vip_required',
  'track_unavailable',
  'drm_protected',
  'quality_unsupported',
  'two_factor_required',
  'login_failed',
  'network_error',
  'decrypt_failed',
]);

export class AppleDrmError extends Error {
  constructor(code, message, status, options = {}) {
    super(message || code);
    this.name = 'AppleDrmError';
    this.code = code || 'decrypt_failed';
    this.status = status || statusForCode(this.code);
    this.expose = options.expose !== false;
    this.transport = options.transport || null;
    this.widevineOnly = Boolean(options.widevineOnly);
  }
}

export function statusForCode(code) {
  if (code === 'quality_unsupported') return 400;
  if (code === 'login_failed' || code === 'two_factor_required') return 401;
  if (code === 'login_required') return 401;
  if (code === 'vip_required') return 403;
  if (code === 'track_unavailable') return 404;
  if (code === 'rate_limited') return 429;
  if (code === 'timeout') return 504;
  return 502;
}

function normalizeError(error) {
  if (error instanceof AppleDrmError) return error;
  const code = TERMINAL_REASONS.has(error && error.code) ? error.code : 'decrypt_failed';
  const message =
    error && typeof error.message === 'string' && error.message.trim()
      ? error.message.trim().slice(0, 240)
      : 'Apple Music 音频解码失败';
  return new AppleDrmError(code, message, statusForCode(code), {
    transport: error && error.transport && typeof error.transport === 'object' ? error.transport : null,
    widevineOnly: Boolean(error && error.widevineOnly),
  });
}

function validateToken(value) {
  const token = typeof value === 'string' ? value.trim() : '';
  if (token.length < 20 || token.length > 8192 || /[\s\x00-\x1f\x7f]/.test(token)) {
    throw new AppleDrmError('login_required', '缺少有效的 Apple Music 授权令牌');
  }
  return token;
}

function validateTrackId(value) {
  const trackId = String(value ?? '').trim();
  if (!/^[1-9]\d{0,18}$/.test(trackId)) {
    throw new AppleDrmError('track_unavailable', '缺少有效的 Apple Music 目录曲目 ID');
  }
  return trackId;
}

function validateLanguage(value) {
  const language = typeof value === 'string' ? value.trim() : '';
  return /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,3}$/.test(language)
    ? language
    : 'zh-Hans-CN';
}

function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Expose-Headers', 'Accept-Ranges, Content-Length, Content-Range');
}

function sendJson(res, status, payload, extraHeaders = {}, cors = true) {
  if (cors) setCors(res);
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function readJsonBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    let rejected = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        if (!rejected) {
          rejected = true;
          reject(new AppleDrmError('track_unavailable', '请求体超过大小限制', 413));
        }
        return;
      }
      if (!rejected) chunks.push(chunk);
    });
    req.on('end', () => {
      if (rejected) return;
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('body must be object');
        }
        resolve(parsed);
      } catch {
        reject(new AppleDrmError('track_unavailable', '请求体不是有效的 JSON', 400));
      }
    });
    req.on('error', () => {
      reject(new AppleDrmError('network_error', '读取请求失败'));
    });
  });
}

function parseRange(header, size) {
  if (!header) return { start: 0, end: size - 1, partial: false };
  const raw = String(header).trim();
  const match = /^bytes=(\d*)-(\d*)$/.exec(raw);
  if (!match) return null;
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) return null;
  let start;
  let end;
  if (!rawStart) {
    const suffix = Number(rawEnd);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return null;
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd ? Number(rawEnd) : size - 1;
  }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= size) {
    return null;
  }
  if (end < start) return null;
  end = Math.min(end, size - 1);
  return { start, end, partial: true };
}

function createDeveloperTokenProvider(fetchImpl, env, now) {
  let cached = '';
  let cachedUntil = 0;
  let pending = null;
  async function getDeveloperToken() {
    if (env.APPLE_DEVELOPER_TOKEN) return String(env.APPLE_DEVELOPER_TOKEN).trim();
    if (cached && now() < cachedUntil) return cached;
    if (pending) return pending;
    pending = (async () => {
      let scriptPath = '';
      for (const entry of ['https://music.apple.com/cn/search', 'https://music.apple.com/cn/new']) {
        try {
          const res = await fetchImpl(entry, {
            headers: { 'User-Agent': UA },
            signal: AbortSignal.timeout(3500),
          });
          if (!res.ok) continue;
          const html = await res.text();
          const match = html.match(/(?:assets\/)?(index[~-][^"'\s]+\.js)/);
          if (match) {
            scriptPath = match[0].includes('assets/') ? match[0] : 'assets/' + match[0];
            break;
          }
        } catch {
          // 继续尝试下一个入口。
        }
      }
      if (!scriptPath) throw new Error('Apple Music 网页入口中未找到脚本');
      const res = await fetchImpl('https://music.apple.com/' + scriptPath, {
        headers: { 'User-Agent': UA, Referer: 'https://music.apple.com/' },
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) throw new Error('无法读取 Apple Music 网页脚本');
      const text = await res.text();
      const match = /["'](eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)["']/.exec(text);
      if (!match) throw new Error('Apple Music 网页脚本中没有开发者令牌');
      cached = match[1];
      cachedUntil = now() + 10 * 60 * 60 * 1000;
      return cached;
    })();
    try {
      return await pending;
    } finally {
      pending = null;
    }
  }
  getDeveloperToken.invalidate = () => {
    cached = '';
    cachedUntil = 0;
  };
  return getDeveloperToken;
}

function createAccountVerifier({ fetchImpl, env, now }) {
  const getDeveloperToken = createDeveloperTokenProvider(fetchImpl, env, now);
  async function verifyAccount(mediaUserToken, language) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let developerToken;
      try {
        developerToken = await getDeveloperToken();
      } catch {
        // 令牌抓取失败不阻断解码：播放许可仍由 Apple 在子进程中最终校验。
        return { verified: false };
      }
      try {
        const res = await fetchImpl(
          'https://amp-api.music.apple.com/v1/me/account?meta=subscription&l=' + encodeURIComponent(language),
          {
            method: 'GET',
            headers: {
              Accept: 'application/json',
              Authorization: 'Bearer ' + developerToken,
              'Media-User-Token': mediaUserToken,
              Origin: 'https://music.apple.com',
              Referer: 'https://music.apple.com/',
              'User-Agent': UA,
            },
            signal: AbortSignal.timeout(3500),
          },
        );
        if ((res.status === 401 || res.status === 403) && attempt === 0) {
          // 公开网页开发者令牌可能先于用户凭据过期，先刷新一次再判定登录失败。
          getDeveloperToken.invalidate();
          continue;
        }
        if (res.status === 401 || res.status === 403) {
          throw new AppleDrmError(
            'login_required',
            'Apple Music 登录已失效，或该授权不能用于网页整曲播放，请使用 music.apple.com 登录凭据重新授权',
          );
        }
        if (!res.ok) return { verified: false };
        const data = await res.json();
        const subscription = data && data.meta && data.meta.subscription;
        if (subscription && subscription.active === false) {
          throw new AppleDrmError('vip_required', '当前 Apple Music 账号没有有效的订阅');
        }
        return {
          verified: true,
          storefront: subscription && subscription.storefront ? String(subscription.storefront) : '',
        };
      } catch (error) {
        if (error instanceof AppleDrmError) throw error;
        // 账号校验超时时仍允许进入解码队列，由流接口返回最终结果。
        return { verified: false };
      }
    }
    return { verified: false };
  }
  verifyAccount.prewarm = () => {
    if (!enabledSafe(env) || env.APPLE_DEVELOPER_TOKEN) return Promise.resolve();
    return getDeveloperToken().catch(() => {});
  };
  return verifyAccount;
}

function enabledSafe(env) {
  return env.APPLE_DRM_DISABLED !== '1';
}

function defaultRunWorker({ python, workerPath, env, jobTimeoutMs, input }) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(python, [workerPath], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: { ...process.env, ...env },
      });
    } catch (error) {
      reject(new AppleDrmError('decrypt_failed', '无法启动 Apple Music 本地解码进程'));
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // 子进程已退出。
      }
      finish(reject, new AppleDrmError('decrypt_failed', 'Apple Music 音频解码超时', 504));
    }, jobTimeoutMs);
    timer.unref();
    child.stdout.on('data', (chunk) => {
      if (stdout.length < 256 * 1024) stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 32 * 1024) stderr += chunk.toString('utf8');
    });
    child.on('error', (error) => {
      const missing = error && error.code === 'ENOENT';
      finish(
        reject,
        new AppleDrmError(
          'decrypt_failed',
          missing
            ? '服务端未找到 Python，请先安装 Python 3 及 requirements-apple-drm.txt'
            : '无法启动 Apple Music 本地解码进程',
        ),
      );
    });
    child.on('close', () => {
      const lines = stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      let result = null;
      try {
        result = JSON.parse(lines.length ? lines[lines.length - 1] : stdout);
      } catch {
        result = null;
      }
      if (result && result.ok === true) {
        finish(resolve, result);
        return;
      }
      if (result && result.ok === false) {
        const code = TERMINAL_REASONS.has(result.code) ? result.code : 'decrypt_failed';
        finish(
          reject,
          new AppleDrmError(
            code,
            typeof result.message === 'string' && result.message
              ? result.message
              : 'Apple Music 音频解码失败',
          ),
        );
        return;
      }
      if (stderr.trim()) console.warn('[apple-drm] 解码进程异常输出:', stderr.trim().split(/\r?\n/).slice(-2).join(' | ').slice(0, 300));
      finish(reject, new AppleDrmError('decrypt_failed', 'Apple Music 音频解码进程异常退出'));
    });
    try {
      child.stdin.end(JSON.stringify(input));
    } catch {
      // 子进程可能已经退出，由 close/error 事件收尾。
    }
  });
}

function defaultRunNativeWorker({ workerPath, env, timeoutMs, input }) {
  return new Promise((resolve, reject) => {
    if (!workerPath || !fs.existsSync(workerPath)) {
      reject(new AppleDrmError('decrypt_failed', '未找到 Apple Music 原生核心，请先构建 native/apple-core', 503));
      return;
    }
    let child;
    try {
      child = spawn(workerPath, [], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: { ...process.env, ...env },
      });
    } catch {
      reject(new AppleDrmError('decrypt_failed', '无法启动 Apple Music 原生核心', 503));
      return;
    }
    let stdout = '';
    let stderrBytes = 0;
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* 子进程已退出 */ }
      finish(reject, new AppleDrmError('decrypt_failed', 'Apple Music 原生解码超时', 504));
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    child.stdout.on('data', (chunk) => {
      // The native worker emits one JSON result only. Never echo diagnostics
      // or account material to logs; cap buffered output defensively.
      if (stdout.length < 256 * 1024) stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      // Count but never retain stderr: SDK error traces can contain account
      // details and server-controlled text.
      stderrBytes += chunk.length;
    });
    child.on('error', (error) => {
      const missing = error && error.code === 'ENOENT';
      finish(reject, new AppleDrmError(
        'decrypt_failed',
        missing ? '未找到 Apple Music 原生核心，请检查 APPLE_DRM_NATIVE_WORKER' : '无法启动 Apple Music 原生核心',
        503,
      ));
    });
    child.on('close', () => {
      const lines = stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      let result = null;
      try {
        result = JSON.parse(lines.length ? lines[lines.length - 1] : stdout);
      } catch {
        result = null;
      }
      if (result && result.ok === true) {
        finish(resolve, result);
        return;
      }
      if (result && result.ok === false) {
        const code = TERMINAL_REASONS.has(result.code) ? result.code : 'decrypt_failed';
        finish(reject, new AppleDrmError(
          code,
          typeof result.message === 'string' && result.message ? result.message.slice(0, 200) : 'Apple Music 音频解码失败',
          undefined,
          {
            transport: result.transport && typeof result.transport === 'object' ? result.transport : null,
            widevineOnly: Boolean(result.widevineOnly),
          },
        ));
        return;
      }
      // Do not include stderr text in logs or responses.
      void stderrBytes;
      finish(reject, new AppleDrmError('decrypt_failed', 'Apple Music 原生核心异常退出'));
    });
    try {
      child.stdin.end(JSON.stringify(input));
    } catch {
      // 子进程可能已退出，由 close/error 事件收尾。
    }
  });
}

export function createAppleDrmService(options = {}) {
  const env = options.env || process.env;
  const now = options.now || Date.now;
  const fetchImpl = options.fetch || globalThis.fetch;
  const cacheDir = path.resolve(
    options.cacheDir || env.APPLE_DRM_CACHE_DIR || path.join(os.tmpdir(), 'coda-apple-drm'),
  );
  const python =
    options.python ||
    env.APPLE_DRM_PYTHON ||
    env.PYTHON ||
    (process.platform === 'win32' ? 'python' : 'python3');
  const workerPath = options.workerPath || WORKER_PATH;
  const wvdPath = options.wvdPath || env.APPLE_DRM_WVD_FILE || WVD_PATH;
  const ffmpeg = options.ffmpeg || env.APPLE_DRM_FFMPEG || 'ffmpeg';
  const jobTimeoutMs = Math.max(5000, Number(options.jobTimeoutMs || env.APPLE_DRM_JOB_TIMEOUT_MS) || 90000);
  const alacTimeoutMs = Math.max(5000, Number(options.alacTimeoutMs || env.APPLE_DRM_ALAC_TIMEOUT_MS) || 240000);
  const streamWaitMs = Math.max(1000, Number(options.streamWaitMs || env.APPLE_DRM_STREAM_WAIT_MS) || 120000);
  const ttlMs = Math.max(60000, Number(options.ttlMs || env.APPLE_DRM_TTL_MS) || 30 * 60 * 1000);
  const maxActive = Math.max(1, Number(options.maxActive || env.APPLE_DRM_MAX_ACTIVE) || 16);
  const maxBytes = Math.max(1024 * 1024, Number(options.maxBytes || env.APPLE_DRM_MAX_BYTES) || 80 * 1024 * 1024);
  const runWorker =
    options.runWorker ||
    ((input) => defaultRunWorker({ python, workerPath, env, jobTimeoutMs, input }));
  const nativeWorkerPath =
    options.nativeWorkerPath ||
    env.APPLE_DRM_NATIVE_WORKER ||
    NATIVE_WORKER_PATH;
  const runNativeWorker =
    options.runNativeWorker ||
    ((input) => defaultRunNativeWorker({ workerPath: nativeWorkerPath, env, timeoutMs: alacTimeoutMs, input }));
  const nativeAvailable =
    options.nativeAvailable !== undefined
      ? Boolean(options.nativeAvailable)
      : Boolean(options.runNativeWorker) || fs.existsSync(nativeWorkerPath);
  const preferNativeAac =
    options.preferNativeAac !== undefined
      ? Boolean(options.preferNativeAac)
      : nativeAvailable && env.APPLE_DRM_PREFER_PYTHON !== '1';
  const alacPaused =
    options.enableExperimentalAlac !== undefined
      ? !Boolean(options.enableExperimentalAlac)
      : env.APPLE_DRM_ENABLE_EXPERIMENTAL_ALAC !== '1';
  const pythonWorkerAvailable =
    Boolean(options.runWorker) || (fs.existsSync(workerPath) && fs.existsSync(FAIRPLAY_LOCAL_PATH));
  const accountDir = path.resolve(
    options.accountDir || env.APPLE_DRM_ACCOUNT_DIR || path.join(cacheDir, 'account'),
  );
  const stateFile = path.join(accountDir, 'store-state.b64');
  const pendingStateFile = path.join(accountDir, 'pending-login.b64');
  const accountMetaFile = path.join(accountDir, 'account-meta.json');
  const adminToken = String(options.adminToken || env.APPLE_DRM_ADMIN_TOKEN || '');
  const maxStoreActive = Math.max(1, Number(options.maxStoreActive || env.APPLE_DRM_STORE_ACTIVE) || 1);

  function ensurePrivateAccountDir() {
    fs.mkdirSync(accountDir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(accountDir, 0o700); } catch { /* Windows 不支持 POSIX mode，由 NTFS ACL 保护 */ }
  }
  ensurePrivateAccountDir();

  let pendingChallenge = null;
  let storeLock = Promise.resolve();
  let storePending = 0;
  let storeNativeLiveVerified = false;
  let lastNativeTransport = null;
  let stateGeneration = 0;

  function withStoreLock(task) {
    const run = storeLock.then(task, task);
    storeLock = run.then(() => undefined, () => undefined);
    return run;
  }

  function clearPendingChallenge(removeFile = true) {
    if (pendingChallenge) {
      pendingChallenge.email = '';
      pendingChallenge.password = '';
      pendingChallenge = null;
    }
    if (removeFile) {
      try { fs.rmSync(pendingStateFile, { force: true }); } catch { /* 忽略清理失败 */ }
    }
  }

  function readAccountMeta() {
    try {
      const parsed = JSON.parse(fs.readFileSync(accountMetaFile, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  function writePrivateFileAtomic(filePath, text) {
    const dir = path.dirname(filePath);
    ensurePrivateAccountDir();
    const tmp = path.join(dir, `.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
    fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
    try { fs.chmodSync(tmp, 0o600); } catch { /* Windows ACL 由父目录继承 */ }
    try {
      fs.renameSync(tmp, filePath);
    } catch (error) {
      try { fs.rmSync(tmp, { force: true }); } catch { /* 忽略 */ }
      throw error;
    }
  }

  function accountStatus() {
    const meta = readAccountMeta();
    const loggedIn = Boolean(meta && meta.loggedIn && fs.existsSync(stateFile));
    return {
      loggedIn,
      storefront: loggedIn && typeof meta.storefront === 'string' ? meta.storefront : '',
      nativeReady: enabled && nativeAvailable,
    };
  }

  function storeAdminAuthorized(req) {
    const remote = String((req && req.socket && req.socket.remoteAddress) || '');
    const loopback = /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(remote) || remote === '::1' || remote === '::ffff:127.0.0.1';
    const headers = (req && req.headers) || {};
    const origin = String(headers.origin || '').trim();
    const host = String(headers.host || '').trim();
    let sameLoopbackOrigin = false;
    if (!origin || origin === 'null') {
      // Direct local launcher (CLI/native shell bridge): no browser Origin.
      sameLoopbackOrigin = !origin;
    } else {
      try {
        const parsed = new URL(origin);
        const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
        const originHost = parsed.host;
        sameLoopbackOrigin = ['127.0.0.1', 'localhost', '::1'].includes(hostname) && originHost === host;
      } catch {
        sameLoopbackOrigin = false;
      }
    }
    if (adminToken && adminToken.length >= 16) {
      let presented = String(headers['x-coda-apple-token'] || '').trim();
      if (!presented) {
        const authorization = String(headers.authorization || '');
        if (authorization.toLowerCase().startsWith('bearer ')) presented = authorization.slice(7).trim();
      }
      if (!presented) return false;
      const a = Buffer.from(presented, 'utf8');
      const b = Buffer.from(adminToken, 'utf8');
      return a.length === b.length && crypto.timingSafeEqual(a, b);
    }
    // Without an explicit admin token, only a genuine local launcher or
    // same-origin loopback page can change the stored Apple session. Reject
    // "Origin: null" (file:// / sandboxed pages) and any external Origin.
    return loopback && sameLoopbackOrigin;
  }

  async function accountLogin(input) {
    if (!enabled) throw new AppleDrmError('decrypt_failed', 'Apple Music 解码服务未启用', 503);
    if (alacPaused) {
      throw new AppleDrmError(
        'quality_unsupported',
        'ALAC 无损暂不可用（Apple 端当前阻断全新本地设备 Store 注册），当前无需登录 Store 账号，请使用 Apple Music 网页授权播放会员 AAC 256K',
        400,
      );
    }
    if (!nativeAvailable) throw new AppleDrmError('decrypt_failed', '原生 Apple Account 核心未构建', 503);
    const body = input && typeof input === 'object' ? input : {};
    return withStoreLock(async () => {
      ensurePrivateAccountDir();
      const nowValue = now();
      let challenge = null;
      let email;
      let password;
      let code = '';
      if (body.challengeId !== undefined && body.challengeId !== null && body.challengeId !== '') {
        if (!pendingChallenge || typeof body.challengeId !== 'string' || body.challengeId !== pendingChallenge.id) {
          throw new AppleDrmError('login_failed', '双重认证会话已失效，请重新输入账号密码', 401);
        }
        if (nowValue - pendingChallenge.createdAt > 10 * 60 * 1000) {
          clearPendingChallenge();
          throw new AppleDrmError('login_failed', '双重认证超时，请重新登录', 401);
        }
        challenge = pendingChallenge;
        email = challenge.email;
        password = challenge.password;
        code = String(body.code ?? body.twoFactor ?? '').trim();
        if (!/^\d{6}$/.test(code)) {
          throw new AppleDrmError('two_factor_required', '请输入 6 位 Apple 双重认证验证码', 401);
        }
      } else {
        email = typeof body.email === 'string' ? body.email.trim() : '';
        password = typeof body.password === 'string' ? body.password : '';
        if (!email || email.length > 320 || !email.includes('@') || /[\s\x00-\x1f\x7f]/.test(email)) {
          throw new AppleDrmError('login_failed', '请输入有效的 Apple Account 邮箱', 401);
        }
        if (!password || password.length > 1024) {
          throw new AppleDrmError('login_failed', '请输入 Apple Account 密码', 401);
        }
        // Starting a new password attempt invalidates any older challenge.
        clearPendingChallenge();
      }
      try {
        const workerInput = {
          op: 'auth-login',
          email,
          password,
          statePath: challenge ? pendingStateFile : undefined,
          outputStatePath: pendingStateFile,
        };
        if (code) workerInput.twoFactor = code;
        const result = await runNativeWorker(workerInput);
        if (result && result.transport && typeof result.transport === 'object') {
          lastNativeTransport = result.transport;
        }
        if (!fs.existsSync(pendingStateFile)) {
          throw new AppleDrmError('decrypt_failed', 'Apple Account 原生核心未保存登录状态', 502);
        }
        const session = result.session && typeof result.session === 'object' ? result.session : {};
        const storefront = typeof session.storefront === 'string' ? session.storefront.slice(0, 32) : '';
        // Successful login: replace the canonical private Store session only
        // now, so failed/2FA-pending attempts never destroy a previous login.
        try {
          fs.renameSync(pendingStateFile, stateFile);
        } catch {
          fs.copyFileSync(pendingStateFile, stateFile);
          try { fs.rmSync(pendingStateFile, { force: true }); } catch { /* 忽略 */ }
        }
        try { fs.chmodSync(stateFile, 0o600); } catch { /* Windows ACL */ }
        writePrivateFileAtomic(accountMetaFile, JSON.stringify({
          loggedIn: true, storefront, updatedAt: nowValue,
        }));
        clearPendingChallenge();
        // A fresh session is not considered live-verified until a native
        // licensing/decryption job succeeds with this session.
        storeNativeLiveVerified = false;
        stateGeneration += 1;
        return { ok: true, loggedIn: true, storefront, nativeReady: true };
      } catch (error) {
        const normalized = normalizeError(error);
        if (normalized.transport && typeof normalized.transport === 'object') {
          lastNativeTransport = normalized.transport;
        }
        if (normalized.code === 'two_factor_required' && !challenge) {
          if (!fs.existsSync(pendingStateFile)) {
            clearPendingChallenge();
            throw new AppleDrmError('decrypt_failed', 'Apple 请求双重认证，但原生核心未产生待验证会话', 502);
          }
          pendingChallenge = {
            id: crypto.randomUUID(),
            email,
            password,
            createdAt: nowValue,
            attempts: 0,
          };
          return {
            ok: true,
            loggedIn: false,
            needsTwoFactor: true,
            challengeId: pendingChallenge.id,
            message: 'Apple 要求双重认证，请输入发送到受信任设备的 6 位验证码',
          };
        }
        if (challenge) {
          pendingChallenge.attempts += 1;
          if (pendingChallenge.attempts >= 5 || normalized.code !== 'login_failed') {
            clearPendingChallenge(normalized.code !== 'network_error');
          }
        } else if (normalized.code !== 'network_error') {
          clearPendingChallenge();
        }
        throw normalized;
      }
    });
  }

  async function accountLogout() {
    return withStoreLock(async () => {
      clearPendingChallenge();
      try { fs.rmSync(stateFile, { force: true }); } catch { /* 忽略 */ }
      try { fs.rmSync(accountMetaFile, { force: true }); } catch { /* 忽略 */ }
      storeNativeLiveVerified = false;
      stateGeneration += 1;
      return { ok: true, loggedIn: false };
    });
  }

  function nativeBaseStatus() {
    const nativeReady = enabled && nativeAvailable;
    const account = accountStatus();
    const alacActive = !alacPaused && nativeReady && account.loggedIn && storeNativeLiveVerified;
    return {
      nativeReady,
      alacPaused,
      alacAvailable: alacActive,
      alacPausedReason: alacPaused
        ? 'ALAC 无损暂不可用：Apple 端当前阻断全新本地设备 Store 注册（startMachineProvisioning），请使用纯本地 AAC 256K'
        : '',
      native: {
        available: nativeReady,
        engine: 'rust-apple-core',
        aacReady: nativeReady,
        alacAvailable: alacActive,
        // AAC 256K 由纯 Rust FairPlay 核心直接可用；ALAC 默认暂停且须实测通过才开放。
        qualities: nativeReady ? (alacActive ? ['aac-256', 'alac'] : ['aac-256']) : [],
        decryption: nativeReady ? ['fairplay-local-rust'] : [],
        liveVerified: storeNativeLiveVerified,
      },
      account,
      transport: lastNativeTransport,
    };
  }

  const verifyAccount =
    options.verifyAccount || createAccountVerifier({ fetchImpl, env, now });
  const enabled = options.enabled !== undefined ? Boolean(options.enabled) : env.APPLE_DRM_DISABLED !== '1';
  if (typeof verifyAccount.prewarm === 'function') {
    // 服务启动即缓存公开网页开发者令牌，避免首个整曲请求被公开首页抓取拖慢。
    void verifyAccount.prewarm();
  }
  const jobs = new Map();
  let pendingCount = 0;

  try {
    fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  } catch {
    // 目录不可写时由实际解码任务返回结构化错误，不阻断静态插件分发。
  }

  function removeJob(token, job) {
    if (jobs.get(token) === job) jobs.delete(token);
    if (job.status === 'done') {
      try {
        fs.rmSync(job.outputPath, { force: true });
      } catch {
        // 忽略清理失败。
      }
    }
  }

  function cleanupExpired() {
    const current = now();
    for (const [token, job] of jobs) {
      if (current >= job.expiresAt) removeJob(token, job);
    }
  }

  const sweeper = setInterval(cleanupExpired, 60 * 1000);
  if (typeof sweeper.unref === 'function') sweeper.unref();

  function notifyWaiters(job) {
    const waiters = job.waiters.splice(0);
    for (const waiter of waiters) {
      clearTimeout(waiter.timer);
      waiter.resolve(job);
    }
  }

  function waitForJob(job) {
    if (job.status !== 'pending') return Promise.resolve(job);
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve,
        reject,
        timer: null,
      };
      waiter.timer = setTimeout(() => {
        const idx = job.waiters.indexOf(waiter);
        if (idx >= 0) job.waiters.splice(idx, 1);
        reject(new AppleDrmError('timeout', 'Apple Music 音频解码耗时过长', 504));
      }, streamWaitMs);
      if (typeof waiter.timer.unref === 'function') waiter.timer.unref();
      job.waiters.push(waiter);
    });
  }

  function failJob(job, error) {
    job.status = 'error';
    job.error = normalizeError(error);
    try {
      fs.rmSync(job.outputPath, { force: true });
    } catch {
      // 忽略清理失败。
    }
    notifyWaiters(job);
  }

  function validateWorkerResult(job, result) {
    if (!result || typeof result !== 'object') {
      throw new AppleDrmError('decrypt_failed', 'Apple Music 解码进程没有返回结果');
    }
    const expected = path.resolve(job.outputPath);
    const actual = path.resolve(String(result.outputPath || ''));
    if (actual !== expected || !fs.existsSync(expected) || !fs.statSync(expected).isFile()) {
      throw new AppleDrmError('decrypt_failed', 'Apple Music 解码输出文件无效');
    }
    const size = fs.statSync(expected).size;
    if (size < 1024) throw new AppleDrmError('decrypt_failed', 'Apple Music 解码输出文件为空');
    return { ...result, bytes: size, outputPath: expected };
  }

  async function resolve(input, baseUrl) {
    if (!enabled) {
      throw new AppleDrmError('decrypt_failed', 'Apple Music 解码服务未启用', 503);
    }
    cleanupExpired();
    const trackId = validateTrackId(input && input.trackId);
    const language = validateLanguage(input && input.language);
    const quality = String((input && input.quality) || 'aac-256').trim().toLowerCase();
    if (quality === 'alac' || quality === 'aac-256') {
      // handled below
    } else {
      throw new AppleDrmError('quality_unsupported', '当前纯本地整曲解码仅支持会员 AAC 256K 与 ALAC（原生 Store 会话）', 400);
    }
    if (pendingCount >= maxActive) {
      throw new AppleDrmError('rate_limited', 'Apple Music 解码任务较多，请稍后再试', 429);
    }
    if (quality === 'alac') {
      if (alacPaused) {
        throw new AppleDrmError(
          'quality_unsupported',
          'ALAC 无损暂不可用（Apple 端当前阻断全新本地设备 Store 注册），请改用会员整曲 AAC 256K',
          400,
        );
      }
      const account = accountStatus();
      if (!nativeAvailable) {
        throw new AppleDrmError('quality_unsupported', '当前构建未包含 Apple Music 原生核心，ALAC 暂不可用', 400);
      }
      if (!account.loggedIn) {
        throw new AppleDrmError('login_required', '请先在本机 Hub 登录 Apple Account/Apple Music 订阅账号后再尝试 ALAC 整曲', 401);
      }
      if (storePending >= maxStoreActive) {
        throw new AppleDrmError('rate_limited', 'Apple Music ALAC 解码任务正在进行，请稍后再试', 429);
      }
      ensurePrivateAccountDir();
      const jobId = crypto.randomUUID();
      const streamToken = crypto.randomBytes(24).toString('base64url');
      const outputPath = path.join(cacheDir, `${jobId}.m4a`);
      const job = {
        id: jobId,
        token: streamToken,
        trackId,
        quality: 'alac',
        status: 'pending',
        createdAt: now(),
        expiresAt: now() + ttlMs,
        outputPath,
        result: null,
        error: null,
        waiters: [],
      };
      jobs.set(streamToken, job);
      pendingCount += 1;
      storePending += 1;
      const workerInput = {
        op: 'store-alac',
        trackId,
        outputPath,
        statePath: stateFile,
        outputStatePath: stateFile,
      };
      void (async () => {
        try {
          const rawResult = await runNativeWorker(workerInput);
          const result = validateWorkerResult(job, rawResult);
          if (jobs.get(streamToken) !== job) {
            try { fs.rmSync(job.outputPath, { force: true }); } catch { /* 忽略清理失败 */ }
            return;
          }
          job.result = { ...result, codec: 'alac' };
          job.status = 'done';
        // A completed native worker returned a validated M4A output file.
        storeNativeLiveVerified = true;
          notifyWaiters(job);
        } catch (error) {
          failJob(job, error);
        } finally {
          pendingCount = Math.max(0, pendingCount - 1);
          storePending = Math.max(0, storePending - 1);
        }
      })();
      const cleanBaseAlac = String(baseUrl || '').replace(/\/+$/, '');
      if (!/^https?:\/\//i.test(cleanBaseAlac)) {
        failJob(job, new AppleDrmError('network_error', '解码服务未配置可访问的公开地址', 503));
        throw job.error;
      }
      return {
        url: `${cleanBaseAlac}/api/itunes/drm/stream/${streamToken}`,
        quality: 'alac',
        isTrial: false,
        decodedBy: 'Apple Music · 本地 Rust FairPlay 核心',
        expiresAt: job.expiresAt,
      };
    }
    const token = validateToken(input && input.mediaUserToken);
    let accountTimer = null;
    try {
      await Promise.race([
        verifyAccount(token, language),
        new Promise((_resolve, reject) => {
          accountTimer = setTimeout(
            () => reject(new Error('account-check-timeout')),
            2500,
          );
        }),
      ]);
    } catch (error) {
      if (error instanceof AppleDrmError) throw normalizeError(error);
      // 账号接口超时或网络波动时继续进入解码队列，由工作进程做最终订阅校验。
    } finally {
      if (accountTimer) clearTimeout(accountTimer);
    }

    if (typeof fs.mkdirSync === 'function') {
      fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    }
    const jobId = crypto.randomUUID();
    const streamToken = crypto.randomBytes(24).toString('base64url');
    const outputPath = path.join(cacheDir, `${jobId}.m4a`);
    const job = {
      id: jobId,
      token: streamToken,
      trackId,
      status: 'pending',
      createdAt: now(),
      expiresAt: now() + ttlMs,
      outputPath,
      result: null,
      error: null,
      waiters: [],
    };
    jobs.set(streamToken, job);
    pendingCount += 1;

    const workerInput = {
      trackId,
      mediaUserToken: token,
      language,
      codec: 'aac-legacy',
      quality,
      outputPath,
      maxBytes,
      wvdPath,
      ffmpeg,
    };
    const useNativeAac = preferNativeAac && nativeAvailable;
    const nativeAacInput = {
      op: 'web-aac',
      trackId,
      mediaUserToken: token,
      language,
      outputPath,
      maxBytes,
    };
    void (async () => {
      try {
        let rawResult;
        if (useNativeAac) {
          try {
            rawResult = await runNativeWorker(nativeAacInput);
          } catch (nativeErr) {
            const normalizedNative = normalizeError(nativeErr);
            // 若曲目仅提供 legacy Widevine 流且 Python worker 可用，自动回退至 Python Widevine 解码。
            if (normalizedNative.widevineOnly && pythonWorkerAvailable) {
              rawResult = await runWorker(workerInput);
            } else {
              throw normalizedNative;
            }
          }
        } else {
          rawResult = await runWorker(workerInput);
        }
        const result = validateWorkerResult(job, rawResult);
        if (jobs.get(streamToken) !== job) {
          // 任务在解码期间已过期并被清理，不再保留输出文件。
          try {
            fs.rmSync(job.outputPath, { force: true });
          } catch {
            // 忽略清理失败。
          }
          return;
        }
        job.result = result;
        job.status = 'done';
        notifyWaiters(job);
      } catch (error) {
        failJob(job, error);
      } finally {
        pendingCount = Math.max(0, pendingCount - 1);
      }
    })();

    const cleanBase = String(baseUrl || '').replace(/\/+$/, '');
    if (!/^https?:\/\//i.test(cleanBase)) {
      failJob(job, new AppleDrmError('network_error', '解码服务未配置可访问的公开地址', 503));
      throw job.error;
    }
    return {
      url: `${cleanBase}/api/itunes/drm/stream/${streamToken}`,
      quality,
      isTrial: false,
      decodedBy: useNativeAac ? 'Apple Music · 本地 Rust FairPlay 核心' : 'Apple Music · 本地 FairPlay 解码',
      expiresAt: job.expiresAt,
    };
  }

  function findJob(token) {
    cleanupExpired();
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{24,64}$/.test(token)) return null;
    return jobs.get(token) || null;
  }

  function errorResponse(res, error, headOnly = false) {
    const normalized = normalizeError(error);
    const status = normalized.status || statusForCode(normalized.code);
    if (headOnly) {
      setCors(res);
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end();
      return;
    }
    sendJson(res, status, {
      error: normalized.code,
      code: normalized.code,
      message: normalized.expose ? normalized.message : 'Apple Music 音频解码失败',
    });
  }

  async function serveStream(req, res, token, headOnly) {
    const job = findJob(token);
    if (!job) {
      sendJson(res, 404, { error: 'stream_not_found', message: '播放链接不存在或已过期' });
      return;
    }
    if (job.status === 'error') {
      errorResponse(res, job.error, headOnly);
      return;
    }
    if (job.status === 'pending') {
      if (headOnly) {
        setCors(res);
        res.writeHead(200, {
          'Content-Type': 'audio/mp4',
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'private, no-store',
        });
        res.end();
        return;
      }
      try {
        await waitForJob(job);
      } catch (error) {
        errorResponse(res, error, false);
        return;
      }
    }
    if (job.status === 'error') {
      errorResponse(res, job.error, headOnly);
      return;
    }
    if (!job.result || !fs.existsSync(job.outputPath)) {
      sendJson(res, 404, { error: 'stream_not_found', message: '音频缓存不存在或已过期' });
      return;
    }
    let size;
    try {
      size = fs.statSync(job.outputPath).size;
    } catch {
      sendJson(res, 404, { error: 'stream_not_found', message: '音频缓存不存在或已过期' });
      return;
    }
    const range = parseRange(req.headers.range, size);
    if (!range) {
      setCors(res);
      res.writeHead(416, {
        'Content-Range': `bytes */${size}`,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'private, no-store',
      });
      res.end();
      return;
    }
    const length = range.end - range.start + 1;
    setCors(res);
    const headers = {
      'Content-Type': 'audio/mp4',
      'Content-Length': length,
      'Accept-Ranges': 'bytes',
      'Content-Range': `bytes ${range.start}-${range.end}/${size}`,
      'Cache-Control': 'private, no-store',
      'Content-Disposition': 'inline; filename="apple-music.m4a"',
    };
    res.writeHead(range.partial ? 206 : 200, headers);
    if (headOnly) {
      res.end();
      return;
    }
    const stream = fs.createReadStream(job.outputPath, { start: range.start, end: range.end });
    stream.on('error', () => {
      res.destroy();
    });
    res.on('close', () => {
      stream.destroy();
    });
    stream.pipe(res);
  }

  async function handle(req, res, pathname, urlObj, resolveBaseUrl) {
    if (!pathname.startsWith('/api/itunes/drm/')) return false;
    const method = String(req.method || 'GET').toUpperCase();

    if (pathname === '/api/itunes/drm/status') {
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, { error: 'method_not_allowed' }, { Allow: 'GET, HEAD' });
        return true;
      }
      const decryption = [
        ...(nativeAvailable ? ['fairplay-local-rust'] : []),
        ...(pythonWorkerAvailable ? ['fairplay-local', 'widevine'] : []),
      ];
      const payload = {
        enabled,
        ready: enabled && (nativeAvailable || pythonWorkerAvailable),
        codec: 'aac-256',
        qualities: ['aac-256'],
        decryption,
        localOnly: true,
        range: true,
        activeJobs: pendingCount,
        ttlSeconds: Math.round(ttlMs / 1000),
        ...nativeBaseStatus(),
      };
      if (method === 'HEAD') {
        setCors(res);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end();
      } else {
        sendJson(res, 200, payload);
      }
      return true;
    }

    const accountLoginRoute = pathname === '/api/itunes/drm/login' || pathname === '/api/itunes/drm/account/login';
    const accountLogoutRoute = pathname === '/api/itunes/drm/logout' || pathname === '/api/itunes/drm/account/logout';
    if (accountLoginRoute || accountLogoutRoute) {
      // CORS global preflight must not open the account mutation endpoints
      // to arbitrary websites. Require local/admin authorization and return
      // no wildcard CORS header from these routes.
      if (!storeAdminAuthorized(req)) {
        sendJson(res, 403, { error: 'forbidden', code: 'forbidden', message: '仅允许本机 Hub 管理登录 Apple Account' }, {}, false);
        return true;
      }
      if (method !== 'POST') {
        sendJson(res, 405, { error: 'method_not_allowed' }, { Allow: 'POST' }, false);
        return true;
      }
      try {
        if (accountLogoutRoute) {
          const result = await accountLogout();
          sendJson(res, 200, result, {}, false);
          return true;
        }
        const body = await readJsonBody(req, 4096);
        const result = await accountLogin(body);
        sendJson(res, 200, result, {}, false);
      } catch (error) {
        const normalized = normalizeError(error);
        sendJson(res, normalized.status || statusForCode(normalized.code), {
          error: normalized.code,
          code: normalized.code,
          message: normalized.expose ? normalized.message : 'Apple Account 登录失败',
          ...(normalized.transport ? { transport: normalized.transport } : {}),
        }, {}, false);
      }
      return true;
    }

    if (pathname === '/api/itunes/drm/resolve') {
      if (method !== 'POST') {
        sendJson(res, 405, { error: 'method_not_allowed' }, { Allow: 'POST' });
        return true;
      }
      try {
        const body = await readJsonBody(req);
        const base = resolveBaseUrl(req);
        const result = await resolve(body, base);
        sendJson(res, 200, result);
      } catch (error) {
        const normalized = normalizeError(error);
        sendJson(res, normalized.status || statusForCode(normalized.code), {
          error: normalized.code,
          code: normalized.code,
          message: normalized.expose ? normalized.message : 'Apple Music 音频解码失败',
        });
      }
      return true;
    }

    const streamMatch = /^\/api\/itunes\/drm\/stream\/([A-Za-z0-9_-]{24,64})$/.exec(pathname);
    if (streamMatch) {
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, { error: 'method_not_allowed' }, { Allow: 'GET, HEAD' });
        return true;
      }
      await serveStream(req, res, streamMatch[1], method === 'HEAD');
      return true;
    }
    sendJson(res, 404, { error: 'not_found' });
    return true;
  }

  function status() {
    cleanupExpired();
    const decryption = [
      ...(nativeAvailable ? ['fairplay-local-rust'] : []),
      ...(pythonWorkerAvailable ? ['fairplay-local', 'widevine'] : []),
    ];
    return {
      enabled,
      ready: enabled && (nativeAvailable || pythonWorkerAvailable),
      codec: 'aac-256',
      qualities: ['aac-256'],
      decryption,
      localOnly: true,
      activeJobs: pendingCount,
      cachedJobs: jobs.size,
      ...nativeBaseStatus(),
    };
  }

  return {
    enabled,
    handle,
    resolve,
    status,
    accountLogin,
    accountLogout,
    _internals: { parseRange, validateToken, validateTrackId, validateLanguage, cacheDir, accountDir, stateFile, pendingStateFile },
  };
}

export const appleDrmWorkerPath = WORKER_PATH;
export const appleDrmWvdPath = WVD_PATH;
