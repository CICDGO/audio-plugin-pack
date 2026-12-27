// 汽水音乐会员原声解码服务：异步执行 Spade 解密，并输出支持 Range 的短期音频流。

import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppleDrmError, statusForCode } from './apple_music_drm.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const WORKER_PATH = path.join(__dirname, 'soda_music_drm.py');
const UA = 'LunaPC/3.4.0(388267242)';
const REASONS = new Set([
  'login_required',
  'vip_required',
  'track_unavailable',
  'network_error',
  'decrypt_failed',
]);

function normalizeError(error) {
  if (error instanceof AppleDrmError) return error;
  const code = REASONS.has(error && error.code) ? error.code : 'decrypt_failed';
  const message =
    error && typeof error.message === 'string' && error.message.trim()
      ? error.message.trim().slice(0, 240)
      : '汽水音乐音频解码失败';
  return new AppleDrmError(code, message, statusForCode(code));
}

function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Expose-Headers', 'Accept-Ranges, Content-Length, Content-Range');
}

function sendJson(res, status, payload, extraHeaders = {}) {
  setCors(res);
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function readJsonBody(req, limit = 32 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let rejected = false;
    const chunks = [];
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
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
        resolve(parsed);
      } catch {
        reject(new AppleDrmError('track_unavailable', '请求体不是有效的 JSON', 400));
      }
    });
    req.on('error', () => reject(new AppleDrmError('network_error', '读取请求失败')));
  });
}

function parseRange(header, size) {
  if (!header) return { start: 0, end: size - 1, partial: false };
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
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
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= size || end < start) {
    return null;
  }
  return { start, end: Math.min(end, size - 1), partial: true };
}

function defaultRunWorker({ python, env, jobTimeoutMs, input }) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(python, [WORKER_PATH], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: { ...process.env, ...env },
      });
    } catch {
      reject(new AppleDrmError('decrypt_failed', '无法启动汽水音乐本地解码进程'));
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
      try { child.kill(); } catch {}
      finish(reject, new AppleDrmError('decrypt_failed', '汽水音乐音频解码超时', 504));
    }, jobTimeoutMs);
    timer.unref();
    child.stdout.on('data', (chunk) => {
      if (stdout.length < 256 * 1024) stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 32 * 1024) stderr += chunk.toString('utf8');
    });
    child.on('error', () => {
      finish(reject, new AppleDrmError('decrypt_failed', '无法启动汽水音乐本地解码进程'));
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
        const code = REASONS.has(result.code) ? result.code : 'decrypt_failed';
        finish(reject, new AppleDrmError(code, typeof result.message === 'string' ? result.message : '汽水音乐音频解码失败'));
        return;
      }
      if (stderr.trim()) console.warn('[soda-drm] 解码进程异常输出:', stderr.trim().split(/\r?\n/).slice(-2).join(' | ').slice(0, 300));
      finish(reject, new AppleDrmError('decrypt_failed', '汽水音乐音频解码进程异常退出'));
    });
    try {
      child.stdin.end(JSON.stringify(input));
    } catch {}
  });
}

export function createSodaDrmService(options = {}) {
  const env = options.env || process.env;
  const now = options.now || Date.now;
  const cacheDir = path.resolve(options.cacheDir || env.QISHUI_DRM_CACHE_DIR || path.join(os.tmpdir(), 'coda-soda-drm'));
  const python =
    options.python ||
    env.QISHUI_DRM_PYTHON ||
    env.APPLE_DRM_PYTHON ||
    env.PYTHON ||
    (process.platform === 'win32' ? 'python' : 'python3');
  const jobTimeoutMs = Math.max(5000, Number(options.jobTimeoutMs || env.QISHUI_DRM_JOB_TIMEOUT_MS) || 90000);
  const streamWaitMs = Math.max(1000, Number(options.streamWaitMs || env.QISHUI_DRM_STREAM_WAIT_MS) || 120000);
  const ttlMs = Math.max(60000, Number(options.ttlMs || env.QISHUI_DRM_TTL_MS) || 30 * 60 * 1000);
  const maxActive = Math.max(1, Number(options.maxActive || env.QISHUI_DRM_MAX_ACTIVE) || 16);
  const maxBytes = Math.max(1024 * 1024, Number(options.maxBytes || env.QISHUI_DRM_MAX_BYTES) || 120 * 1024 * 1024);
  const enabled = options.enabled !== undefined ? Boolean(options.enabled) : env.QISHUI_DRM_DISABLED !== '1';
  const runWorker = options.runWorker || ((input) => defaultRunWorker({ python, env, jobTimeoutMs, input }));
  const jobs = new Map();
  let pendingCount = 0;
  try { fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 }); } catch {}

  function removeJob(token, job) {
    if (jobs.get(token) === job) jobs.delete(token);
    if (job.status === 'done') {
      try { fs.rmSync(job.outputPath, { force: true }); } catch {}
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
    if (job.onSettle) {
      const settle = job.onSettle;
      job.onSettle = null;
      settle(job);
    }
  }

  function waitForJob(job) {
    if (job.status !== 'pending') return Promise.resolve(job);
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        const idx = job.waiters.indexOf(waiter);
        if (idx >= 0) job.waiters.splice(idx, 1);
        reject(new AppleDrmError('timeout', '汽水音乐音频解码耗时过长', 504));
      }, streamWaitMs);
      if (typeof waiter.timer.unref === 'function') waiter.timer.unref();
      job.waiters.push(waiter);
    });
  }

  function failJob(job, error) {
    job.status = 'error';
    job.error = normalizeError(error);
    try { fs.rmSync(job.outputPath, { force: true }); } catch {}
    notifyWaiters(job);
  }

  function validateWorkerResult(job, result) {
    if (!result || typeof result !== 'object') {
      throw new AppleDrmError('decrypt_failed', '汽水音乐解码进程没有返回结果');
    }
    const expected = path.resolve(job.outputPath);
    const actual = path.resolve(String(result.outputPath || ''));
    if (actual !== expected || !fs.existsSync(expected) || !fs.statSync(expected).isFile()) {
      throw new AppleDrmError('decrypt_failed', '汽水音乐解码输出文件无效');
    }
    const size = fs.statSync(expected).size;
    if (size < 1024) throw new AppleDrmError('decrypt_failed', '汽水音乐解码输出文件为空');
    return { ...result, bytes: size, outputPath: expected };
  }

  async function resolve(input, baseUrl) {
    if (!enabled) throw new AppleDrmError('decrypt_failed', '汽水音乐解码服务未启用', 503);
    cleanupExpired();
    const trackId = String((input && input.trackId) || '').trim();
    if (!/^[1-9]\d{0,19}$/.test(trackId)) {
      throw new AppleDrmError('track_unavailable', '缺少有效的汽水音乐曲目 ID');
    }
    const auth = input && input.auth;
    const authText = typeof auth === 'string' ? auth.trim() : JSON.stringify(auth || '');
    if (!authText || authText.length > 32 * 1024 || authText === '""' || authText === '{}') {
      throw new AppleDrmError('login_required', '缺少汽水音乐网页登录 Cookie');
    }
    if (pendingCount >= maxActive) {
      throw new AppleDrmError('rate_limited', '汽水音乐解码任务较多，请稍后再试', 429);
    }
    const jobId = crypto.randomUUID();
    const streamToken = crypto.randomBytes(24).toString('base64url');
    const outputPath = path.join(cacheDir, `${jobId}.audio`);
    const job = {
      id: jobId,
      token: streamToken,
      status: 'pending',
      createdAt: now(),
      expiresAt: now() + ttlMs,
      outputPath,
      result: null,
      error: null,
      waiters: [],
      onSettle: null,
    };
    jobs.set(streamToken, job);
    pendingCount += 1;
    const workerInput = {
      trackId,
      auth,
      outputPath,
      maxBytes,
      expectedDurationMs: Math.max(0, Number(input && input.expectedDurationMs) || 0),
    };
    void (async () => {
      try {
        const rawResult = await runWorker(workerInput);
        const result = validateWorkerResult(job, rawResult);
        if (jobs.get(streamToken) !== job) {
          try { fs.rmSync(job.outputPath, { force: true }); } catch {}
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
    // 登录/会员失败通常发生在下载之前，短暂等待可让 resolve 直接返回准确原因。
    if (job.status === 'pending') {
      await new Promise((resolveWait) => {
        let timer = null;
        const done = () => {
          if (timer) clearTimeout(timer);
          resolveWait();
        };
        job.onSettle = done;
        timer = setTimeout(done, 1800);
        if (typeof timer.unref === 'function') timer.unref();
      });
    }
    if (job.status === 'error') throw job.error;
    const cleanBase = String(baseUrl || '').replace(/\/+$/, '');
    if (!/^https?:\/\//i.test(cleanBase)) {
      failJob(job, new AppleDrmError('network_error', '解码服务未配置可访问的公开地址', 503));
      throw job.error;
    }
    return {
      url: `${cleanBase}/api/qishui/drm/stream/${streamToken}`,
      quality: 'original',
      isTrial: Boolean(job.result && job.result.isTrial),
      decodedBy: '汽水音乐 · Spade',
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
    if (headOnly) {
      setCors(res);
      res.writeHead(normalized.status || statusForCode(normalized.code), {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end();
      return;
    }
    sendJson(res, normalized.status || statusForCode(normalized.code), {
      error: normalized.code,
      code: normalized.code,
      message: normalized.message,
    });
  }

  async function serveStream(req, res, token, headOnly) {
    const job = findJob(token);
    if (!job) {
      sendJson(res, 404, { error: 'stream_not_found', message: '播放链接不存在或已过期' });
      return;
    }
    if (job.status === 'pending') {
      if (headOnly) {
        setCors(res);
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, no-store' });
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
    try { size = fs.statSync(job.outputPath).size; } catch {
      sendJson(res, 404, { error: 'stream_not_found', message: '音频缓存不存在或已过期' });
      return;
    }
    const range = parseRange(req.headers.range, size);
    if (!range) {
      setCors(res);
      res.writeHead(416, { 'Content-Range': `bytes */${size}`, 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, no-store' });
      res.end();
      return;
    }
    const length = range.end - range.start + 1;
    const mime = String((job.result && job.result.mime) || 'audio/mp4');
    setCors(res);
    res.writeHead(range.partial ? 206 : 200, {
      'Content-Type': mime,
      'Content-Length': length,
      'Accept-Ranges': 'bytes',
      'Content-Range': `bytes ${range.start}-${range.end}/${size}`,
      'Cache-Control': 'private, no-store',
      'Content-Disposition': 'inline',
    });
    if (headOnly) {
      res.end();
      return;
    }
    const stream = fs.createReadStream(job.outputPath, { start: range.start, end: range.end });
    stream.on('error', () => res.destroy());
    res.on('close', () => stream.destroy());
    stream.pipe(res);
  }

  async function handle(req, res, pathname, urlObj, resolveBaseUrl) {
    if (!pathname.startsWith('/api/qishui/drm/')) return false;
    const method = String(req.method || 'GET').toUpperCase();
    if (pathname === '/api/qishui/drm/status') {
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, { error: 'method_not_allowed' }, { Allow: 'GET, HEAD' });
      } else if (method === 'HEAD') {
        setCors(res);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end();
      } else {
        sendJson(res, 200, { enabled, ready: fs.existsSync(WORKER_PATH), codec: 'original', range: true, activeJobs: pendingCount, ttlSeconds: Math.round(ttlMs / 1000) });
      }
      return true;
    }
    if (pathname === '/api/qishui/drm/resolve') {
      if (method !== 'POST') {
        sendJson(res, 405, { error: 'method_not_allowed' }, { Allow: 'POST' });
        return true;
      }
      try {
        const body = await readJsonBody(req);
        const result = await resolve(body, resolveBaseUrl(req));
        sendJson(res, 200, result);
      } catch (error) {
        const normalized = normalizeError(error);
        sendJson(res, normalized.status || statusForCode(normalized.code), {
          error: normalized.code,
          code: normalized.code,
          message: normalized.message,
        });
      }
      return true;
    }
    const match = /^\/api\/qishui\/drm\/stream\/([A-Za-z0-9_-]{24,64})$/.exec(pathname);
    if (match) {
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, { error: 'method_not_allowed' }, { Allow: 'GET, HEAD' });
        return true;
      }
      await serveStream(req, res, match[1], method === 'HEAD');
      return true;
    }
    sendJson(res, 404, { error: 'not_found' });
    return true;
  }

  return {
    enabled,
    handle,
    resolve,
    status: () => ({ enabled, ready: fs.existsSync(WORKER_PATH), codec: 'original', activeJobs: pendingCount, cachedJobs: jobs.size }),
  };
}

export const sodaDrmWorkerPath = WORKER_PATH;
