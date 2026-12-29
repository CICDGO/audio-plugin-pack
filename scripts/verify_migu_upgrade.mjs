// 咪咕加密响应解码与 listenSong.do 兜底离线校验。

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const code = readFileSync(new URL('../plugins/migu/main.js', import.meta.url), 'utf8');
const KEY = Buffer.from('Jk8qzuePiJ1qE3mDYhLQ3T73DtDoAhLP', 'ascii');

function encodeEncrypted(json) {
  const plain = Buffer.from(JSON.stringify(json), 'utf8');
  const seed = 0x37;
  const out = Buffer.alloc(4 + plain.length);
  out[0] = 0xAB; out[1] = 0xCD; out[2] = 0x01; out[3] = seed;
  for (let i = 0; i < plain.length; i++) out[4 + i] = (plain[i] + KEY[i % KEY.length] - seed) & 0xFF;
  return out;
}

function makeRuntime(fetchImpl) {
  const coda = {
    log: { info() {}, warn() {}, error() {} },
    storage: { get(_k, d) { return d; }, set() {}, delete() {} },
    codec: {
      utf8: {
        encode: (s) => new Uint8Array(Buffer.from(String(s), 'utf8')),
        decode: (b) => Buffer.from(b).toString('utf8'),
      },
    },
    net: { fetch: fetchImpl },
  };
  let source = null;
  coda.sources = { register: (registered) => { source = registered; } };
  const context = { module: { exports: {} }, URLSearchParams, Headers, setTimeout, clearTimeout, Date };
  vm.runInNewContext(code, context);
  context.module.exports.activate(coda);
  return source.capabilities;
}

{
  const encrypted = encodeEncrypted({
    code: '000000',
    data: {
      url: 'https://freetyst.nf.migu.cn/full_sq.flac',
      audioFormatType: 'SQ',
      auditionsLength: 0,
      song: { duration: 270 },
    },
  });
  const caps = makeRuntime(async (rawUrl) => {
    if (rawUrl.includes('listen-url/v2.4')) {
      return {
        ok: true,
        status: 200,
        headers: new Headers({ signature: '1' }),
        bytes: async () => new Uint8Array(encrypted),
      };
    }
    throw new Error('unexpected ' + rawUrl);
  });
  caps['auth@1'].restoreSession({ cookie: 'migu_music_uid=1; migu_music_token=t; aversionid=a' });
  const res = await caps['playback.audio@1'].getAudioSource({
    id: 'c1', durationMs: 270000, data: { copyrightId: 'c1', contentId: 'cid1' },
  }, 'lossless');
  assert.equal(res.url, 'https://freetyst.nf.migu.cn/full_sq.flac');
  assert.equal(res.quality, 'lossless');
  assert.equal(res.isTrial, false);
}

{
  let fallbackProbed = false;
  const caps = makeRuntime(async (rawUrl, opts = {}) => {
    if (rawUrl.includes('listen-url/v2.4')) {
      return { ok: true, status: 200, json: async () => ({ code: '000000', data: {} }) };
    }
    if (rawUrl.startsWith('https://app.pd.nf.migu.cn/')) {
      fallbackProbed = true;
      assert.equal(new URL(rawUrl).searchParams.has('userId'), false);
      assert.equal(opts.headers.Cookie, undefined);
      assert.equal(opts.method, 'HEAD');
      assert.equal(opts.redirect, 'manual');
      return { ok: false, status: 302, headers: new Headers() };
    }
    throw new Error('unexpected ' + rawUrl);
  });
  const res = await caps['playback.audio@1'].getAudioSource({
    id: 'c1', durationMs: 270000, data: { copyrightId: 'c1', contentId: 'cid1' },
  }, 'standard');
  assert.equal(fallbackProbed, true);
  assert.match(res.url, /^https:\/\/app\.pd\.nf\.migu\.cn\/MIGUM3\.0\/v1\.0\/content\/sub\/listenSong\.do\?/);
  assert.equal(res.quality, 'standard');
}

{
  const caps = makeRuntime(async (rawUrl) => {
    if (rawUrl.includes('resourceinfo.do?copyrightId=c-bilingual')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          resource: [{
            lrcUrl: 'https://d.musicapp.migu.cn/orig.lrc',
            trcUrl: 'https://d.musicapp.migu.cn/trans.trc',
          }],
        }),
      };
    }
    if (rawUrl === 'https://d.musicapp.migu.cn/orig.lrc') {
      return { ok: true, status: 200, text: async () => '[00:10.14]The club is not the best place' };
    }
    if (rawUrl === 'https://d.musicapp.migu.cn/trans.trc') {
      return { ok: true, status: 200, text: async () => '[00:10.14]俱乐部不是找另一半的绝佳场所' };
    }
    if (rawUrl.includes('resourceinfo.do?copyrightId=c-mono')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          resource: [{ lrcUrl: 'https://d.musicapp.migu.cn/mono.lrc', trcUrl: '' }],
        }),
      };
    }
    if (rawUrl === 'https://d.musicapp.migu.cn/mono.lrc') {
      return { ok: true, status: 200, text: async () => '[00:01.00]Only original lyric' };
    }
    throw new Error('unexpected ' + rawUrl);
  });
  const bi = await caps['lyrics@1'].getLyrics({ id: 'c-bilingual', data: { copyrightId: 'c-bilingual' } });
  assert.equal(bi.lrc, '[00:10.14]The club is not the best place');
  assert.equal(bi.translation, '[00:10.14]俱乐部不是找另一半的绝佳场所');
  const mono = await caps['lyrics@1'].getLyrics({ id: 'c-mono', data: { copyrightId: 'c-mono' } });
  assert.equal(mono.lrc, '[00:01.00]Only original lyric');
  assert.equal(mono.translation, null);
}

// 网络故障、429 限流与 503+404 组合不得误报为版权受限或会员受限。
{
  const caps = makeRuntime(async () => {
    throw new Error('ECONNRESET');
  });
  assert.equal((await caps['playback.audio@1'].getAudioSource({ id: 'c-net', data: null }, 'standard')).reason, 'network_error');
  assert.equal((await caps['playback.audio@1'].getAudioSource({ id: 'c-net', data: { copyrightId: 'c-net', contentId: 'cid-net' } }, 'standard')).reason, 'network_error');
}
{
  const caps429 = makeRuntime(async (rawUrl) => {
    if (rawUrl.includes('resourceinfo.do')) return { ok: false, status: 429, headers: new Headers(), json: async () => ({}) };
    if (rawUrl.includes('listen-url/v2.4')) return { ok: false, status: 429, headers: new Headers(), json: async () => ({}) };
    return { ok: false, status: 404, headers: new Headers() };
  });
  assert.equal((await caps429['playback.audio@1'].getAudioSource({ id: 'c-429', data: null }, 'standard')).reason, 'rate_limited');
  assert.equal((await caps429['playback.audio@1'].getAudioSource({ id: 'c-429', data: { copyrightId: 'c-429', contentId: 'cid-429' } }, 'standard')).reason, 'rate_limited');
}
{
  const caps503404 = makeRuntime(async (rawUrl) => {
    if (rawUrl.includes('listen-url/v2.4')) return { ok: false, status: 503, headers: new Headers(), json: async () => ({}) };
    if (rawUrl.includes('listenSong.do')) return { ok: false, status: 404, headers: new Headers() };
    throw new Error('unexpected ' + rawUrl);
  });
  assert.equal((await caps503404['playback.audio@1'].getAudioSource({ id: 'c-503', data: { copyrightId: 'c-503', contentId: 'cid-503' } }, 'standard')).reason, 'network_error');
}

console.log('[OK] 咪咕加密响应解码、listenSong 兜底、错误分层与 trcUrl 双语歌词离线验证通过');
