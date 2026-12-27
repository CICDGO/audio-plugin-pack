// 网易云官方 EAPI 取流重试离线校验。

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const code = readFileSync(new URL('../plugins/netease/main.js', import.meta.url), 'utf8');
const calls = [];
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
assert.equal(res.isTrial, false);
assert.equal(calls.length, 2);
assert.equal(calls[0].url, 'https://music.163.com/api/song/enhance/player/url/v1');
assert.equal(calls[1].url, 'https://interface3.music.163.com/eapi/song/enhance/player/url/v1');
console.log('[OK] 网易云官方 EAPI 取流重试离线验证通过');
