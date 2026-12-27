// 酷狗搜索兜底与 trackercdn 官方取流回退离线校验。

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const code = readFileSync(new URL('../plugins/kugou/main.js', import.meta.url), 'utf8');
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
      throw new Error('unexpected ' + url);
    },
  },
};
let source = null;
coda.sources = { register: (registered) => { source = registered; } };
const context = { module: { exports: {} }, URLSearchParams, Headers, setTimeout, clearTimeout, Date };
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
console.log('[OK] 酷狗 song_search_v2 搜索兜底与 trackercdn 官方取流回退离线验证通过');
