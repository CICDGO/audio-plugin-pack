// 酷我无损/320K 取流、查询加密向量与账号歌单同步离线校验。

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const code = readFileSync(new URL('../plugins/kuwo/main.js', import.meta.url), 'utf8');
const context = {
  module: { exports: {} },
  Uint8Array,
  Buffer,
  URLSearchParams,
  Headers,
  setTimeout,
  clearTimeout,
};
vm.runInNewContext(code, context);
const { activate, _kuwoEncryptBytes } = context.module.exports;
const encryptQuery = (query) => Buffer.from(_kuwoEncryptBytes(Buffer.from(query, 'utf8'))).toString('base64');

const vectors = [
  ['abc', '5qlmiytFsQY='],
  ['format=flac', 'SMdEWPrEc8QDERZQUlakMg=='],
  [
    'user=0&corp=kuwo&source=kwplayer_ar_5.1.0.0_B_jiakong_vh.apk&p2p=1&type=convert_url2&sig=0&format=flac&rid=228908',
    '3HxQnWXTNdQ6RbicYxLOyHAu64fVpKoBz43BshH4RFaGBPBi+8dZdGuvz4Hu9TAfA75CH9prKR/wLP/IiYIvJoWxgCvU/gETNIqiGvqcuuscRcbgESVmpm7oNjCqzuWEy03cbXspfYn4JKO0PWhgLFwgljrDKMsk',
  ],
];
for (const [text, expected] of vectors) assert.equal(encryptQuery(text), expected);

let mobiMode = 'flac';
const calls = [];
const response = (status, body, textMode = false) => ({
  ok: status >= 200 && status < 300,
  status,
  async json() { return body; },
  async text() { return textMode ? body : JSON.stringify(body); },
});
const coda = {
  log: { info() {}, warn() {}, error() {} },
  storage: { get(_k, d) { return d; }, set() {}, delete() {} },
  codec: {
    utf8: { encode: (s) => new Uint8Array(Buffer.from(String(s), 'utf8')), decode: (b) => Buffer.from(b).toString('utf8') },
    base64: { encode: (b) => Buffer.from(b).toString('base64'), decode: (s) => new Uint8Array(Buffer.from(String(s), 'base64')) },
  },
  net: {
    async fetch(url, opts = {}) {
      calls.push({ url, opts });
      if (url.startsWith('https://mobi.kuwo.cn/mobi.s?')) {
        if (mobiMode === 'network_down' || mobiMode === 'html_error_page') throw new Error('ETIMEDOUT');
        if (mobiMode === 'rate_limited') return response(429, {});
        if (mobiMode === 'denied') return response(403, {});
        if (mobiMode === 'downgrade') {
          mobiMode = 'mp3';
          return response(200, 'format=mp3\nbitrate=128\nurl=https://media.invalid/basic', true);
        }
        if (mobiMode === 'empty') return response(200, '', true);
        if (mobiMode === 'flac') {
          return response(200, 'format=flac\nbitrate=2000\nurl=http://kw-er.kuwo.cn/a.flac\nsig=1\nrid=228908', true);
        }
        return response(200, 'format=mp3\nbitrate=320\nurl=http://kw-er.kuwo.cn/a.mp3\nsig=1\nrid=228908', true);
      }
      if (url.startsWith('https://antiserver.kuwo.cn/anti.s?')) {
        if (mobiMode === 'network_down') throw new Error('ETIMEDOUT');
        if (mobiMode === 'rate_limited') return response(429, {});
        if (mobiMode === 'html_error_page') return response(200, '<html><body>502 Bad Gateway</body></html>', true);
        return response(200, { url: url.includes('128kmp3') ? 'http://kw-bj.kuwo.cn/a128.mp3' : 'http://kw-bj.kuwo.cn/a320.mp3' });
      }
      if (url.startsWith('https://www.kuwo.cn/api/www/user/playlist?')) {
        assert.match(opts.headers.csrf, /^token/);
        return response(200, { data: { playlist: [{ id: 9001, name: '我喜欢', total: 1, pic: '120/a.jpg' }] } });
      }
      if (url.startsWith('https://www.kuwo.cn/api/www/playlist/playListInfo?')) {
        return response(200, {
          data: {
            name: '我喜欢',
            musicList: [{ MUSICRID: 'MUSIC_228908', SONGNAME: '晴天', ARTIST: '周杰伦', ALBUM: '叶惠美', DURATION: 269 }],
          },
        });
      }
      if (url.startsWith('https://nplserver.kuwo.cn/pl.svc?')) return response(200, null);
      if (url.startsWith('https://www.kuwo.cn/openapi/v1/www/lyric/getlyric?musicId=151317954')) {
        return response(200, {
          data: {
            lrclist: [
              { lineLyric: 'See You Again - Wiz Khalifa', time: '0.0' },
              { lineLyric: '以下歌词翻译由微信翻译提供', time: '13.33' },
              { lineLyric: "It's been a long day without you my friend", time: '13.33' },
              { lineLyric: '没有你的日子真的好漫长朋友', time: '19.79' },
              { lineLyric: "And I'll tell you all about it when I see you again", time: '19.79' },
              { lineLyric: '当我再次见到你时我会把一切都告诉你', time: '25.73' },
              { lineLyric: 'When I see you again', time: '25.73' },
              { lineLyric: '当我再次见到你', time: '30.00' },
            ],
          },
        });
      }
      if (url.startsWith('https://www.kuwo.cn/openapi/v1/www/lyric/getlyric?musicId=228908')) {
        return response(200, {
          data: {
            lrclist: [
              { lineLyric: '晴天 - 周杰伦', time: '0.0' },
              { lineLyric: '故事的小黄花', time: '15.0' },
              { lineLyric: '从出生那年就飘着', time: '19.5' },
            ],
          },
        });
      }
      return response(500, { error: 'unexpected ' + url });
    },
  },
};
let source = null;
coda.sources = { register: (registered) => { source = registered; } };
activate(coda);
const caps = source.capabilities;
const playback = caps['playback.audio@1'];
const song = { id: '228908', durationMs: 269000 };

const qualities = await playback.getTrackQualities();
assert.deepEqual(Array.from(qualities, (q) => q.id), ['lossless', 'exhigh', 'standard']);

mobiMode = 'flac';
const flac = await playback.getAudioSource(song, 'lossless');
assert.equal(flac.url, 'https://kw-er.kuwo.cn/a.flac');
assert.equal(flac.quality, 'lossless');
assert.equal(flac.isTrial, false);
const firstMobi = calls.find((call) => call.url.startsWith('https://mobi.kuwo.cn/mobi.s?'));
const queryParam = new URL(firstMobi.url).searchParams.get('q');
assert.equal(queryParam, encryptQuery('user=0&corp=kuwo&source=kwplayer_ar_5.1.0.0_B_jiakong_vh.apk&p2p=1&type=convert_url2&sig=0&format=flac&br=2000kflac&rid=228908'));

mobiMode = 'mp3';
const high = await playback.getAudioSource(song, 'exhigh');
assert.equal(high.quality, 'exhigh');
assert.equal(high.url, 'https://kw-er.kuwo.cn/a.mp3');

mobiMode = 'empty';
const fallback = await playback.getAudioSource(song, 'standard');
assert.equal(fallback.quality, 'standard');
assert.equal(fallback.url, 'https://kw-bj.kuwo.cn/a128.mp3');

caps['auth@1'].restoreSession({ cookie: 'userid=12345; kw_token=token-abc' });
assert.equal(await caps['auth@1'].validate({ cookie: 'userid=12345' }), false);
assert.equal(caps['auth@1'].getMembership(), null);
mobiMode = 'downgrade';
const start = calls.length;
assert.equal((await playback.getAudioSource(song, 'lossless')).quality, 'exhigh');
assert.equal(calls.length - start, 2);
assert.equal(calls[start].opts.headers.Cookie, 'userid=12345; kw_token=token-abc');
assert.equal(new URL(calls[start].url).searchParams.get('q'),
  encryptQuery('user=12345&corp=kuwo&source=kwplayer_ar_5.1.0.0_B_jiakong_vh.apk&p2p=1&type=convert_url2&sig=0&format=flac&br=2000kflac&rid=228908'));
assert.equal(await caps['auth@1'].validate({ cookie: 'userid=12345; kw_token=token-abc' }), true);
mobiMode = 'denied';
assert.equal((await playback.getAudioSource(song, 'lossless')).reason, 'vip_required');
assert.equal(calls.length - start, 3);
mobiMode = 'network_down';
assert.equal((await playback.getAudioSource(song, 'standard')).reason, 'network_error');
mobiMode = 'html_error_page';
assert.equal((await playback.getAudioSource(song, 'standard')).reason, 'network_error');
mobiMode = 'rate_limited';
assert.equal((await playback.getAudioSource(song, 'standard')).reason, 'rate_limited');
const playlists = await caps['library@1'].getUserPlaylists();
assert.equal(playlists.length, 1);
assert.equal(playlists[0].name, '我喜欢');
const liked = await caps['library@1'].getLikedSongs();
assert.equal(liked.length, 1);
assert.equal(liked[0].title, '晴天');
const library = await caps['library@1'].getUserLibrary();
assert.equal(library.likedSongs.length, 1);
assert.equal(library.playlistGroups[0].count, 1);

const bilingual = await caps['lyrics@1'].getLyrics({ id: '151317954' });
assert.match(bilingual.lrc, /\[00:13\.33\]It's been a long day without you my friend/);
assert.doesNotMatch(bilingual.lrc, /没有你的日子/);
assert.equal(
  bilingual.translation,
  '[00:13.33]没有你的日子真的好漫长朋友\n[00:19.79]当我再次见到你时我会把一切都告诉你\n[00:25.73]当我再次见到你'
);
const mono = await caps['lyrics@1'].getLyrics({ id: '228908' });
assert.match(mono.lrc, /\[00:15\.00\]故事的小黄花/);
assert.equal(mono.translation, null);

console.log('[OK] 酷我查询加密向量、无损 FLAC/320K 取流、双语歌词拆分与账号歌单同步离线验证通过');
