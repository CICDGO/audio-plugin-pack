// ccMixter XSPF 解析与官方音频流离线校验。

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const code = readFileSync(new URL('../plugins/ccmixter/main.js', import.meta.url), 'utf8');
const xml = `<?xml version="1.0"?><playlist version="1"><trackList><track>
<location>https://ccmixter.org/content/demo_-_relax.mp3</location>
<identifier>71589</identifier><title>Relax &amp; Flow</title><creator>Demo Artist</creator>
<duration>185000</duration><image>https://ccmixter.org/cover.jpg</image>
<meta rel="https://creativecommons.org/licenses/by/4.0/">https://creativecommons.org/licenses/by/4.0/</meta>
</track></trackList></playlist>`;
let failNext = false;
let customXml = null;
const coda = {
  log: { info() {}, warn() {}, error() {} },
  storage: { get(_k, d) { return d; }, set() {}, delete() {} },
  net: {
    async fetch(url) {
      if (failNext) throw new Error('ETIMEDOUT');
      assert.match(url, /^https:\/\/ccmixter\.org\/api\/query\?/);
      return { ok: true, status: 200, async text() { return customXml !== null ? customXml : xml; } };
    },
  },
};
let source = null;
coda.sources = { register: (registered) => { source = registered; } };
const context = { module: { exports: {} }, URLSearchParams, setTimeout, clearTimeout, Date };
vm.runInNewContext(code, context);
context.module.exports.activate(coda);
const caps = source.capabilities;
const found = await caps['search@1'].searchSongs('relax', 10, 0);
assert.equal(found.items.length, 1);
assert.equal(found.items[0].id, '71589');
assert.equal(found.items[0].title, 'Relax & Flow');
assert.equal(found.items[0].artists[0], 'Demo Artist');
assert.equal(found.items[0].durationMs, 185000);
assert.equal(found.items[0].data.license, 'https://creativecommons.org/licenses/by/4.0/');
const audio = await caps['playback.audio@1'].getAudioSource(found.items[0]);
assert.equal(audio.url, 'https://ccmixter.org/content/demo_-_relax.mp3');
assert.equal(audio.isTrial, false);
// 队列快照缺失 song.data 时可按 upload ID 回查官方 XSPF 获取直链。
const queueAudio = await caps['playback.audio@1'].getAudioSource({ id: '71589', title: 'Relax & Flow', data: null });
assert.equal(queueAudio.url, 'https://ccmixter.org/content/demo_-_relax.mp3');
assert.equal(queueAudio.quality, 'standard');
assert.equal(queueAudio.isTrial, false);
// 回查网络失败返回结构化 network_error。
failNext = true;
const netErr = await caps['playback.audio@1'].getAudioSource({ id: '71589', title: 'Relax & Flow', data: null });
assert.equal(netErr.unavailable, true);
assert.equal(netErr.reason, 'network_error');
failNext = false;
// 回查返回不同数字 identifier 的单条错曲必须拒绝。
customXml = `<?xml version="1.0"?><playlist version="1"><trackList><track>
<location>https://ccmixter.org/content/wrong.mp3</location>
<identifier>99999</identifier><title>Wrong Track</title><creator>Other</creator>
</track></trackList></playlist>`;
const wrongIdRes = await caps['playback.audio@1'].getAudioSource({ id: '71589', title: 'Relax & Flow', data: null });
assert.equal(wrongIdRes.unavailable, true);
assert.equal(wrongIdRes.reason, 'unavailable');
// 仅当单条结果缺少数字 identifier（回退为 URL）时才允许兜底。
customXml = `<?xml version="1.0"?><playlist version="1"><trackList><track>
<location>https://ccmixter.org/content/no_id.mp3</location>
<title>Relax &amp; Flow</title><creator>Demo Artist</creator>
</track></trackList></playlist>`;
const noIdRes = await caps['playback.audio@1'].getAudioSource({ id: '71589', title: 'Relax & Flow', data: null });
assert.equal(noIdRes.url, 'https://ccmixter.org/content/no_id.mp3');
customXml = null;
const rec = await caps['recommendations@1'].getRecommendations();
assert.equal(rec.songs.length, 1);
console.log('[OK] ccMixter XSPF 搜索、推荐、队列回查与官方音频流离线验证通过');
