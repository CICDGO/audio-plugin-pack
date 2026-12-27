// Audius 开放目录离线校验。

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const code = readFileSync(new URL('../plugins/audius/main.js', import.meta.url), 'utf8');
const response = (status, body) => ({ ok: status >= 200 && status < 300, status, async json() { return body; } });
const coda = {
  log: { info() {}, warn() {}, error() {} },
  storage: { get(_k, d) { return d; }, set() {}, delete() {} },
  net: {
    async fetch(url) {
      if (url.includes('/tracks/search')) {
        return response(200, { data: [{ id: 'T1', title: 'Open Track', duration: 180, genre: 'Electronic', artwork: { '480x480': 'https://img.example/a.jpg' }, user: { id: 'U1', name: 'Open Artist', handle: 'open', track_count: 3 } }] });
      }
      if (url.includes('/tracks/trending')) {
        return response(200, { data: [{ id: 'T2', title: 'Trending', duration: 200, user: { id: 'U2', name: 'Trend Artist' } }] });
      }
      if (url.includes('/users/search')) {
        return response(200, { data: [{ id: 'U1', name: 'Open Artist', handle: 'open', track_count: 3, profile_picture: { '480x480': 'https://img.example/u.jpg' } }] });
      }
      if (url.includes('/users/U1/tracks')) {
        return response(200, { data: [{ id: 'T1', title: 'Open Track', duration: 180, user: { id: 'U1', name: 'Open Artist' } }] });
      }
      if (url.includes('/users/U1?')) return response(200, { data: { id: 'U1', name: 'Open Artist', handle: 'open', track_count: 3, profile_picture: { '480x480': 'https://img.example/u.jpg' } } });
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
const found = await caps['search@1'].searchSongs('open', 10, 0);
assert.equal(found.items.length, 1);
assert.equal(found.items[0].title, 'Open Track');
assert.equal(found.items[0].artists[0], 'Open Artist');
const rec = await caps['recommendations@1'].getRecommendations();
assert.equal(rec.songs.length, 1);
assert.equal(rec.songs[0].title, 'Trending');
const artist = await caps['catalog@1'].getArtistDetail({ id: 'U1' });
assert.equal(artist.name, 'Open Artist');
assert.equal(artist.hotSongs.length, 1);
assert.equal(await caps['playback.audio@1'].getTrackQualities().then((x) => x[0].id), 'standard');
const audio = await caps['playback.audio@1'].getAudioSource(found.items[0]);
assert.match(audio.url, /^https:\/\/api\.audius\.co\/v1\/tracks\/T1\/stream\?app_name=/);
assert.equal(audio.isTrial, false);
console.log('[OK] Audius 搜索、趋势推荐、艺术家详情与官方音频流离线验证通过');
