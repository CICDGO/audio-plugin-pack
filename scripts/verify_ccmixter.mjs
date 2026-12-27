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
const coda = {
  log: { info() {}, warn() {}, error() {} },
  storage: { get(_k, d) { return d; }, set() {}, delete() {} },
  net: {
    async fetch(url) {
      assert.match(url, /^https:\/\/ccmixter\.org\/api\/query\?/);
      return { ok: true, status: 200, async text() { return xml; } };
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
const rec = await caps['recommendations@1'].getRecommendations();
assert.equal(rec.songs.length, 1);
console.log('[OK] ccMixter XSPF 搜索、推荐与官方音频流离线验证通过');
