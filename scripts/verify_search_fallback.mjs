// 模拟公开搜索的慢连接、同步阻塞和跨分类复用，确保完整结果优先且不会把首屏建议带入翻页。

import assert from 'node:assert/strict';

export async function verifySearchFallback(load) {
  let now = 0;
  const { coda, registered } = load(class extends Date {
    static now() { return now; }
  });
  const { searchSongs, searchArtists, searchAlbums } = registered.get('qqmusic').capabilities['search@1'];
  const calls = [];
  const hints = () => calls.filter((c) => c.url.includes('smartbox'));
  let primaryOk = true;
  let backupOk = true;
  let hintCost = 1500;
  let blocking = false;
  const data = {
    song: { itemlist: [{ mid: 'hint', id: 42, name: '建议' }] },
    singer: { itemlist: [{ mid: 's', name: '歌手' }] },
    album: { itemlist: [{ mid: 'a', name: '专辑', singer: '歌手' }] },
  };
  coda.net.fetch = async (url, options) => {
    calls.push({ url, options, start: now });
    if (url.includes('smartbox')) {
      if (blocking) now += Math.min(hintCost, options.timeout);
      if (hintCost > options.timeout) throw new Error('建议超时');
      return { json: async () => ({ data }) };
    }
    const first = url.includes('shc.y.qq.com');
    if (!(first ? primaryOk : backupOk)) {
      if (first || blocking) now += options.timeout;
      throw new Error('目录超时');
    }
    return { json: async () => ({ data: { song: { list: [{ mid: first ? 'first' : 'backup', title: '曲目' }] } } }) };
  };

  assert.equal((await searchSongs('测试', 5, 0)).items[0].id, 'first');
  assert.equal(calls.length, 1);
  primaryOk = false;
  assert.equal((await searchSongs('测试', 5, 0)).items[0].id, 'backup');
  assert.equal(calls.length, 4);
  backupOk = false;
  const start = now;
  const result = await searchSongs('慢连接', 5, 0);
  assert.equal(result.items[0].id, 'hint');
  assert.equal(result.items[0].data.songId, '42');
  const slowCalls = calls.slice(4);
  assert.equal(slowCalls.length, 3);
  assert.ok(slowCalls[1].options.timeout >= hintCost);
  for (const call of slowCalls) {
    assert.ok(call.options.timeout > 0 && call.start + call.options.timeout <= start + 2750);
  }
  assert.equal(hints().at(-1).options.cookies, false);
  assert.equal(hints().at(-1).options.headers.Cookie, undefined);
  assert.equal((await searchArtists('慢连接', 5)).items[0].id, 's');
  assert.equal((await searchAlbums('慢连接', 5, 0)).items[0].id, 'a');
  assert.equal((await searchSongs('慢连接', 5, 5)).items.length, 0);
  assert.equal((await searchAlbums('慢连接', 5, 5)).items.length, 0);
  assert.equal(hints().length, 2);

  now += 16000;
  await searchArtists('慢连接', 5);
  assert.equal(hints().length, 3);
  blocking = true;
  const before = calls.length;
  const blockingStart = now;
  assert.equal((await searchSongs('同步宿主', 5, 0)).items[0].id, 'hint');
  assert.equal(calls.length, before + 2);
  assert.ok(now - blockingStart <= 2750);
  hintCost = 5000;
  assert.equal((await searchSongs('全超时', 5, 0)).items.length, 0);
  hintCost = 500;
  assert.equal((await searchSongs('全超时', 5, 0)).items[0].id, 'hint');
}
