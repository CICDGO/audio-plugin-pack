// 网易云官方 EAPI 取流重试离线校验。

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const code = readFileSync(new URL('../plugins/netease/main.js', import.meta.url), 'utf8');
const calls = [];
let mode = 'eapi_fallback';
const response = (status, body, textMode = false) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: new Headers(),
  setCookies: [],
  async text() { return textMode ? body : JSON.stringify(body); },
  async bytes() { return new Uint8Array(Buffer.from(textMode ? body : JSON.stringify(body), 'utf8')); },
  async json() { return textMode ? JSON.parse(body) : body; },
});
const coda = {
  log: { info() {}, warn() {}, error() {} },
  storage: { get(_k, d) { return d; }, set() {}, delete() {} },
  codec: {
    utf8: { encode: (s) => new Uint8Array(Buffer.from(String(s), 'utf8')), decode: (b) => Buffer.from(b).toString('utf8') },
    base64: { encode: (b) => Buffer.from(b).toString('base64'), decode: (s) => new Uint8Array(Buffer.from(String(s), 'base64')) },
    hex: { encode: (b) => Buffer.from(b).toString('hex'), decode: (s) => new Uint8Array(Buffer.from(String(s), 'hex')) },
  },
  crypto: {
    randomBytes: (n) => new Uint8Array(crypto.randomBytes(Number(n) || 16)),
    md5: (input, fmt = 'hex') => crypto.createHash('md5').update(typeof input === 'string' ? Buffer.from(input, 'utf8') : Buffer.from(input)).digest(fmt),
    aes: {
      encrypt: (msg, key, opts = {}) => {
        const cipher = crypto.createCipheriv('aes-128-ecb', Buffer.from(key, 'utf8'), null);
        cipher.setAutoPadding(opts.padding !== false);
        const enc = Buffer.concat([cipher.update(Buffer.from(msg, 'utf8')), cipher.final()]);
        return opts.output === 'bytes' ? new Uint8Array(enc) : enc.toString(opts.output || 'hex');
      },
      decrypt: (buf, key, opts = {}) => {
        const decipher = crypto.createDecipheriv('aes-128-ecb', Buffer.from(key, 'utf8'), null);
        decipher.setAutoPadding(opts.padding !== false);
        const raw = typeof buf === 'string' ? Buffer.from(buf, 'hex') : Buffer.from(buf);
        const dec = Buffer.concat([decipher.update(raw), decipher.final()]);
        return opts.output === 'bytes' ? new Uint8Array(dec) : dec.toString(opts.output || 'utf8');
      },
    },
  },
  net: {
    async fetch(url, opts = {}) {
      calls.push({ url, opts });
      if (mode === 'network_down') {
        throw new Error('ECONNRESET');
      }
      if (mode === 'rate_limited') {
        return response(200, { code: -460, message: 'cheating' });
      }
      if (mode === 'jyeffect') {
        if (url === 'https://music.163.com/api/song/enhance/player/url/v1') {
          return response(200, { code: 200, data: [{ id: 123456, url: 'https://m701.music.126.net/effect.flac', br: 2612680, level: 'JYEFFECT', time: 250000, fee: 1 }] });
        }
        return response(200, JSON.stringify({
          code: 200,
          data: [{ id: 123456, url: 'https://m701.music.126.net/lossless.flac', br: 999000, level: 'lossless', time: 250000, fee: 1 }],
        }), true);
      }
      if (mode === 'sky') {
        return response(200, { code: 200, data: [{ id: 123456, url: 'https://m701.music.126.net/sky.flac', br: 2200000, level: 'sky', time: 250000, fee: 1 }] });
      }
      if (mode === 'eapi_500') {
        if (url === 'https://music.163.com/api/song/enhance/player/url/v1') {
          return response(200, { code: 503, message: 'upstream busy' });
        }
        return response(200, JSON.stringify({ code: 500, message: 'eapi error' }), true);
      }
      if (mode === 'proto_level') {
        return response(200, { code: 200, data: [{ id: 123456, url: 'https://m701.music.126.net/proto.flac', br: 1800000, type: 'flac', level: 'toString', time: 250000, fee: 0 }] });
      }
      if (mode === 'unknown_ext_level') {
        if (url === 'https://music.163.com/api/song/enhance/player/url/v1') {
          return response(200, { code: 200, data: [{ id: 123456, url: 'https://m701.music.126.net/vivid.flac', br: 1800000, type: 'flac', level: 'vivid', time: 250000, fee: 1 }] });
        }
        return response(200, JSON.stringify({
          code: 200,
          data: [{ id: 123456, url: 'https://m701.music.126.net/std128.mp3', br: 128000, level: 'standard', time: 250000, fee: 1 }],
        }), true);
      }
      if (url === 'https://music.163.com/api/song/enhance/player/url/v1') {
        return response(200, { data: [{ url: '', fee: 1, freeTrialInfo: { start: 0, end: 30 }, br: 128000 }] });
      }
      if (url === 'https://interface3.music.163.com/eapi/song/enhance/player/url/v1') {
        assert.equal(opts.method, 'POST');
        assert.equal(opts.cookies, false);
        assert.match(opts.headers.Cookie, /MUSIC_U=test/);
        assert.match(opts.form.params, /^[0-9A-F]+$/);
        return response(200, JSON.stringify({
          code: 200,
          data: [{ url: 'https://m701.music.126.net/full.flac', br: 999000, level: 'lossless', time: 250000, fee: 0 }],
        }), true);
      }
      return response(500, { error: 'unexpected ' + url });
    },
  },
};
let source = null;
coda.sources = { register: (registered) => { source = registered; } };
const context = { module: { exports: {} }, URLSearchParams, Headers, setTimeout, clearTimeout, Date };
vm.runInNewContext(code, context);
context.module.exports.activate(coda);
const caps = source.capabilities;
caps['auth@1'].restoreSession({ cookie: 'MUSIC_U=test; __csrf=csrf' });
const res = await caps['playback.audio@1'].getAudioSource({ id: '123456', durationMs: 250000 }, 'lossless');
assert.equal(res.url, 'https://m701.music.126.net/full.flac');
assert.equal(res.quality, 'lossless');
assert.equal(res.qualityLabel, '无损音质');
assert.equal(res.isTrial, false);
assert.equal(calls.length, 2);
assert.equal(calls[0].url, 'https://music.163.com/api/song/enhance/player/url/v1');
assert.equal(calls[1].url, 'https://interface3.music.163.com/eapi/song/enhance/player/url/v1');

// 被动返回的 jyeffect（含大小写归一化）：保留真实 level，不伪装成 hires，不被 EAPI 降档覆盖，并补齐 qualityLabel。
mode = 'jyeffect';
const eff = await caps['playback.audio@1'].getAudioSource({ id: '123456', durationMs: 250000, fee: 1 }, 'jymaster');
assert.equal(eff.url, 'https://m701.music.126.net/effect.flac');
assert.equal(eff.quality, 'jyeffect');
assert.equal(eff.qualityLabel, '高清臻音');
assert.equal(eff.isTrial, false);

mode = 'sky';
const sky = await caps['playback.audio@1'].getAudioSource({ id: '123456', durationMs: 250000, fee: 1 }, 'lossless');
assert.equal(sky.quality, 'sky');
assert.equal(sky.qualityLabel, '沉浸环绕声');

// 网络异常与限流不得误报为 vip_required 或未捕获抛错。
mode = 'network_down';
const netErr = await caps['playback.audio@1'].getAudioSource({ id: '123456', durationMs: 250000, fee: 1 }, 'lossless');
assert.equal(netErr.unavailable, true);
assert.equal(netErr.reason, 'network_error');

mode = 'rate_limited';
const rateErr = await caps['playback.audio@1'].getAudioSource({ id: '123456', durationMs: 250000, fee: 1 }, 'lossless');
assert.equal(rateErr.unavailable, true);
assert.equal(rateErr.reason, 'rate_limited');

// EAPI 回退返回 JSON code >= 500 判 network_error，不误报版权或 VIP。
mode = 'eapi_500';
const eapi500 = await caps['playback.audio@1'].getAudioSource({ id: '123456', durationMs: 250000, fee: 1 }, 'lossless');
assert.equal(eapi500.unavailable, true);
assert.equal(eapi500.reason, 'network_error');

// QUALITY_LABELS 原型键防护（toString 等不得泄露函数）。
mode = 'proto_level';
const protoRes = await caps['playback.audio@1'].getAudioSource({ id: '123456', durationMs: 250000 }, 'lossless');
assert.equal(protoRes.url, 'https://m701.music.126.net/proto.flac');
assert.equal(protoRes.qualityLabel, undefined);

// 未知扩展高码率 level 不得被 EAPI 返回的 standard 反向降级。
mode = 'unknown_ext_level';
const extRes = await caps['playback.audio@1'].getAudioSource({ id: '123456', durationMs: 250000, fee: 1 }, 'jymaster');
assert.equal(extRes.url, 'https://m701.music.126.net/vivid.flac');
assert.equal(extRes.quality, 'vivid');
assert.equal(extRes.qualityLabel, undefined);

console.log('[OK] 网易云官方 EAPI 取流重试、jyeffect/sky 音质对齐与错误分层离线验证通过');
