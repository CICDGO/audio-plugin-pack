// 酷狗搜索兜底、trackercdn 官方取流回退与 KRC 歌词解密/翻译轨解析离线校验。

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import zlib from 'node:zlib';

const code = readFileSync(new URL('../plugins/kugou/main.js', import.meta.url), 'utf8');
const KRC_KEY = [64, 71, 97, 119, 94, 50, 116, 71, 81, 54, 49, 45, 206, 210, 110, 105];

function encodeKrc(plainText) {
  const deflated = zlib.deflateSync(Buffer.from(plainText, 'utf8'));
  const out = Buffer.alloc(4 + deflated.length);
  out.write('krc1', 0, 'ascii');
  for (let i = 0; i < deflated.length; i++) out[4 + i] = deflated[i] ^ KRC_KEY[i % KRC_KEY.length];
  return out.toString('base64');
}

let lyricMode = 'krc_bilingual';
const calls = [];
const response = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  async json() { return body; },
  async text() { return JSON.stringify(body); },
});
const coda = {
  log: { info() {}, warn() {}, error() {} },
  storage: { get(_k, d) { return d; }, set() {}, delete() {} },
  crypto: {
    md5: (input, fmt = 'hex') => crypto.createHash('md5').update(String(input), 'utf8').digest(fmt),
    randomBytes: (n) => new Uint8Array(crypto.randomBytes(Number(n) || 16)),
  },
  codec: {
    utf8: { encode: (s) => new Uint8Array(Buffer.from(String(s), 'utf8')), decode: (b) => Buffer.from(b).toString('utf8') },
    hex: { encode: (b) => Buffer.from(b).toString('hex'), decode: (s) => new Uint8Array(Buffer.from(String(s), 'hex')) },
    base64: { encode: (b) => Buffer.from(b).toString('base64'), decode: (s) => new Uint8Array(Buffer.from(String(s), 'base64')) },
    zlib: {
      inflate: (b, fmt = 'zlib') => {
        const buf = Buffer.from(b);
        return new Uint8Array(fmt === 'raw' ? zlib.inflateRawSync(buf) : zlib.inflateSync(buf));
      },
    },
  },
  net: {
    async fetch(url, opts = {}) {
      calls.push({ url, opts });
      if (url.startsWith('http://mobilecdn.kugou.com/api/v3/search/song')) {
        return response(200, { data: { info: [] } });
      }
      if (url.startsWith('https://songsearch.kugou.com/song_search_v2')) {
        return response(200, {
          data: {
            lists: [{
              FileHash: 'HASH1', FileName: '离线歌手 - 离线歌曲', SongName: '离线歌曲', SingerName: '离线歌手',
              AlbumName: '离线专辑', Duration: 200, HQFileHash: 'HQHASH', SQFileHash: 'SQHASH', Audioid: 123456,
              Image: 'https://img.example/cover.jpg',
            }],
          },
        });
      }
      if (url.includes('/app/i/getSongInfo.php')) {
        return response(200, { status: 0, errcode: 0, privilege: 0 });
      }
      if (url.startsWith('https://trackercdn.kugou.com/i/v2/')) {
        const u = new URL(url);
        assert.equal(u.searchParams.get('hash'), 'hash1');
        assert.equal(u.searchParams.get('key'), crypto.createHash('md5').update('hash1kgcloudv2', 'utf8').digest('hex'));
        return response(200, {
          status: 1, url: ['https://fs.open.kugou.com/trackcd.mp3'], bitRate: 128, timeLength: 200, extName: 'mp3',
        });
      }
      if (url.startsWith('http://krcs.kugou.com/search?')) {
        return response(200, { candidates: [{ id: '9001', accesskey: 'ACC1' }] });
      }
      if (url.startsWith('http://lyrics.kugou.com/download?')) {
        const u = new URL(url);
        const fmt = u.searchParams.get('fmt');
        if (fmt === 'krc') {
          if (lyricMode === 'krc_bilingual') {
            const langObj = {
              content: [
                { type: 1, lyricContent: [[' '], ['我明白你已不在我身边'], ['已经离我远去']] },
                { type: 0, lyricContent: [[''], ['ai', 'nou'], ['sam', 'wea']] },
              ],
            };
            const langB64 = Buffer.from(JSON.stringify(langObj), 'utf8').toString('base64');
            const krc = [
              '[ar:Bruno Mars]',
              `[language:${langB64}]`,
              '[0,1000]<0,500,0>Talking<500,500,0> to the Moon',
              '[1990,2470]<0,600,0>I know<600,800,0> you&apos;re out there',
              '[4460,3070]<0,1500,0>Somewhere<1500,1570,0> far away',
            ].join('\n');
            return response(200, { content: encodeKrc(krc) });
          }
          if (lyricMode === 'krc_no_trans') {
            const krc = '[1000,1200]<0,600,0>Hello<600,600,0> World';
            return response(200, { content: encodeKrc(krc) });
          }
          if (lyricMode === 'krc_bad_lang') {
            const krc = '[language:!!!not-valid-json!!!]\n[1000,1200]<0,1200,0>Still valid KRC';
            return response(200, { content: encodeKrc(krc) });
          }
          if (lyricMode === 'krc_corrupt') {
            return response(200, { content: Buffer.from('not-krc-magic').toString('base64') });
          }
        }
        if (fmt === 'lrc') {
          const lrc = '[00:01.00]Fallback plain LRC';
          return response(200, { content: Buffer.from(lrc, 'utf8').toString('base64') });
        }
      }
      throw new Error('unexpected ' + url);
    },
  },
};
let source = null;
coda.sources = { register: (registered) => { source = registered; } };
const context = { module: { exports: {} }, URLSearchParams, Headers, Uint8Array, setTimeout, clearTimeout, Date };
vm.runInNewContext(code, context);
context.module.exports.activate(coda);
const caps = source.capabilities;
const found = await caps['search@1'].searchSongs('离线', 10);
assert.equal(found.items.length, 1);
assert.equal(found.items[0].id, 'HASH1');
assert.equal(found.items[0].title, '离线歌曲');
assert.equal(found.items[0].artists[0], '离线歌手');
assert.equal(found.items[0].data.albumAudioId, '123456');
assert.equal(found.items[0].data.hqHash, 'HQHASH');
assert.equal(found.items[0].data.sqHash, 'SQHASH');

const res = await caps['playback.audio@1'].getAudioSource(found.items[0], 'standard');
assert.equal(res.url, 'https://fs.open.kugou.com/trackcd.mp3');
assert.equal(res.quality, 'standard');
assert.equal(res.isTrial, false);
assert.ok(calls.some((call) => call.url.startsWith('https://songsearch.kugou.com/song_search_v2')));
assert.ok(calls.some((call) => call.url.startsWith('https://trackercdn.kugou.com/i/v2/')));

// 1. KRC 解密 + 逐字 + 中文翻译 + 音译
lyricMode = 'krc_bilingual';
const krcBilingual = await caps['lyrics@1'].getLyrics({ id: 'HASH1', title: 'Talking to the Moon', durationMs: 207000 });
assert.equal(krcBilingual.main.format, 'krc');
assert.match(krcBilingual.main.text, /\[language:/);
assert.match(krcBilingual.main.text, /<0,600,0>I know/);
assert.match(krcBilingual.lrc, /\[00:01\.99\]I know you're out there/);
assert.equal(krcBilingual.translation, '[00:01.99]我明白你已不在我身边\n[00:04.46]已经离我远去');
assert.equal(krcBilingual.romanization, '[00:01.99]ai nou\n[00:04.46]sam wea');

// 2. KRC 无翻译轨
lyricMode = 'krc_no_trans';
const krcNoTrans = await caps['lyrics@1'].getLyrics({ id: 'HASH1', title: 'Plain', durationMs: 100000 });
assert.equal(krcNoTrans.main.format, 'krc');
assert.equal(krcNoTrans.translation, null);
assert.equal(krcNoTrans.romanization, null);

// 3. KRC [language:] 畸形内容安全降级（保留 KRC 原文，不抛错）
lyricMode = 'krc_bad_lang';
const krcBadLang = await caps['lyrics@1'].getLyrics({ id: 'HASH1', title: 'BadLang', durationMs: 100000 });
assert.equal(krcBadLang.main.format, 'krc');
assert.equal(krcBadLang.translation, null);
assert.match(krcBadLang.lrc, /Still valid KRC/);

// 4. KRC 损坏/非 krc1 魔数时平滑回退到 fmt=lrc
lyricMode = 'krc_corrupt';
const lrcFallback = await caps['lyrics@1'].getLyrics({ id: 'HASH1', title: 'Corrupt', durationMs: 100000 });
assert.equal(lrcFallback.main, undefined);
assert.equal(lrcFallback.lrc, '[00:01.00]Fallback plain LRC');
assert.equal(lrcFallback.translation, null);

console.log('[OK] 酷狗 song_search_v2 搜索兜底、trackercdn 官方取流与 KRC 翻译轨解析离线验证通过');
