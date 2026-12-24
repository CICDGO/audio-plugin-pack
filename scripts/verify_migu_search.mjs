// 验证咪咕公开搜索备用接口、空页语义和歌手头像共享的时限。

import assert from 'node:assert/strict';

export async function verifyMiguSearch(load) {
  let now = 0;
  const { coda, registered } = load(class extends Date {
    static now() { return now; }
  });
  const search = registered.get('migu').capabilities['search@1'];
  const calls = [];
  const simulate = (...steps) => {
    now = 0;
    calls.length = 0;
    coda.net.fetch = async (url, options) => {
      calls.push({ url: new URL(url), options, start: now });
      const step = steps.shift();
      if (step === 'timeout') {
        now += options.timeout;
        throw new Error('连接超时');
      }
      if (step === 'http') return { ok: false, status: 503 };
      if (step === 'invalid') return { ok: true, json: async () => { throw new Error('JSON 无效'); } };
      return { ok: true, json: async () => step };
    };
  };
  const checkRequests = (count) => {
    assert.equal(calls.length, count);
    for (const { options, start } of calls) {
      assert.equal(options.cookies, false);
      assert.equal(options.headers.Cookie, undefined);
      assert.ok(options.timeout > 0 && start + options.timeout <= 2750);
    }
  };
  const song = { code: '000000', songResultData: { result: [{ copyrightId: 'track', name: '测试曲目' }] } };
  simulate(song);
  assert.equal((await search.searchSongs('正常', 5, 0)).items[0].id, 'track');
  checkRequests(1);

  for (const failure of ['timeout', 'http', 'invalid', {}, { ...song, code: '500001' }]) {
    simulate(failure, song);
    assert.equal((await search.searchSongs('测试 & 翻页', 5, 10)).items[0].id, 'track');
    checkRequests(2);
    assert.notEqual(calls[0].url.origin, calls[1].url.origin);
    assert.equal(calls[0].url.search, calls[1].url.search);
    assert.equal(calls[1].url.searchParams.get('text'), '测试 & 翻页');
    assert.equal(calls[1].url.searchParams.get('pageNo'), '3');
  }

  simulate({ code: '000000', songResultData: { result: [] } }, song);
  assert.equal((await search.searchSongs('不存在', 5, 0)).items.length, 0);
  checkRequests(1);
  simulate({ code: '000000', singerResultData: { totalCount: 0 } });
  assert.equal((await search.searchArtists('无匹配', 5)).items.length, 0);
  checkRequests(1);

  const singer = { singerResultData: { result: [{ id: 'a', name: '测试歌手' }] } };
  simulate('http', {}, singer, { resource: [{ imgs: [{ img: 'https://example.invalid/avatar.jpg' }] }] });
  assert.equal((await search.searchArtists('头像', 5)).items[0].avatarUrl, 'https://example.invalid/avatar.jpg');
  checkRequests(4);
  simulate('timeout', singer, 'timeout');
  assert.equal((await search.searchArtists('慢头像', 5)).items[0].id, 'a');
  checkRequests(3);
  simulate('timeout', 'timeout');
  await assert.rejects(search.searchSongs('超时', 5, 0), /搜索暂不可用/);
  checkRequests(2);
}
