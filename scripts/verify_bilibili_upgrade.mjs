// B站 FLAC/杜比/备用 URL 与多 P 展开离线校验。

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const code = readFileSync(new URL('../plugins/bilibili/main.js', import.meta.url), 'utf8');
const calls = [];
const response = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: new Headers(),
  setCookies: [],
  async json() { return body; },
  async text() { return JSON.stringify(body); },
});
const coda = {
  log: { info() {}, warn() {}, error() {} },
  storage: { get(_k, d) { return d; }, set() {}, delete() {} },
  net: {
    async fetch(url) {
      calls.push(url);
      if (url.includes('/x/frontend/finger/spi')) return response(200, { data: { b_3: 'guest-buvid' } });
      if (url.includes('/search/type?')) {
        return response(200, {
          data: {
            result: [{ bvid: 'BV1TEST', aid: 1001, title: '<em>晴天</em> 合集', author: 'UP主', duration: '4:29', pic: '//i0.hdslb.com/a.jpg' }],
          },
        });
      }
      if (url.includes('/x/web-interface/view?')) {
        return response(200, {
          data: {
            bvid: 'BV1TEST', aid: 1001, cid: 101, title: '晴天 合集',
            pages: [
              { cid: 101, part: '晴天', duration: 269 },
              { cid: 102, part: '七里香', duration: 299 },
            ],
          },
        });
      }
      if (url.includes('/x/player/playurl?')) {
        return response(200, {
          data: {
            dash: {
              flac: { audio: { baseUrl: 'https://cdn.example/flac.m4s', bandwidth: 999000 } },
              dolby: { audio: [{ base_url: 'https://cdn.example/dolby.m4s', bandwidth: 512000 }] },
              audio: [
                { baseUrl: 'https://cdn.example/high.m4s', bandwidth: 320000 },
                { backupUrl: ['https://cdn.example/mid-backup.m4s'], bandwidth: 192000 },
                { baseUrl: 'https://cdn.example/low.m4s', bandwidth: 128000 },
              ],
            },
          },
        });
      }
      return response(500, {});
    },
  },
};
let source = null;
coda.sources = { register: (registered) => { source = registered; } };
const context = { module: { exports: {} }, URLSearchParams, Headers, setTimeout, clearTimeout, Date };
vm.runInNewContext(code, context);
context.module.exports.activate(coda);
const caps = source.capabilities;
const songs = await caps['search@1'].searchSongs('晴天', 12);
assert.equal(songs.items.length, 2);
assert.equal(songs.items[0].id, 'BV1TEST#101');
assert.equal(songs.items[1].id, 'BV1TEST#102');
assert.equal(songs.items[0].data.cid, 101);
assert.match(songs.items[1].title, /七里香/);

const playback = caps['playback.audio@1'];
assert.deepEqual(Array.from(await playback.getTrackQualities(), (q) => q.id), ['lossless', 'dolby', 'exhigh', 'higher', 'standard']);
const song = songs.items[0];
const flac = await playback.getAudioSource(song, 'lossless');
assert.equal(flac.url, 'https://cdn.example/flac.m4s');
assert.equal(flac.quality, 'lossless');
const dolby = await playback.getAudioSource(song, 'dolby');
assert.equal(dolby.url, 'https://cdn.example/dolby.m4s');
assert.equal(dolby.quality, 'dolby');
const standard = await playback.getAudioSource(song, 'standard');
assert.equal(standard.url, 'https://cdn.example/low.m4s');
assert.equal(standard.quality, 'standard');
const higher = await playback.getAudioSource(song, 'higher');
assert.equal(higher.url, 'https://cdn.example/mid-backup.m4s');
assert.equal(higher.quality, 'higher');
console.log('[OK] B站多 P 展开、FLAC/杜比音轨与备用 URL 离线验证通过');
