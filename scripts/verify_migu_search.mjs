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
  simulate('timeout', 'timeout', 'http');
  await assert.rejects(search.searchSongs('超时', 5, 0), /搜索暂不可用/);
  checkRequests(3);
  assert.equal(calls[2].options.timeout, 1050);

  const artists = [{ id: 's1', name: '晨光' }, { id: 's2', name: '北岸' }];
  const singerImg = { s2: { miguImgItems: [{ img: 'https://example.invalid/north.jpg' }] } };
  const track = { songName: '夜航', copyrightId: 'c1', artists, singerImg };
  const chart = { code: '000000', columnInfo: { contents: [
    { objectInfo: track }, { objectInfo: track },
    { objectInfo: { songName: '阳光', copyrightId: 'c2', artists: [artists[0]] } },
    { objectInfo: { songName: '北岸', copyrightId: 'c3', artists: [{ id: 's3', name: '无关' }] } },
  ] } };
  simulate(...Array(9).fill('http'), chart);
  const [songs, singers, noSinger] = await Promise.all([
    search.searchSongs(' 北岸  夜航 ', 5, 0), search.searchArtists('北岸', 5, 0), search.searchArtists('夜航', 5, 0),
  ]);
  checkRequests(10);
  assert.equal(calls.filter(({ url }) => url.pathname.endsWith('/querycontentbyId.do')).length, 1);
  assert.equal(songs.items.length, 1);
  assert.equal(songs.items[0].id, 'c1');
  assert.equal(singers.items.length, 1);
  assert.equal(singers.items[0].id, 's2');
  assert.equal(singers.items[0].avatarUrl, 'https://example.invalid/north.jpg');
  assert.equal(noSinger.items.length, 0);
  for (const page of [songs, singers, noSinger]) {
    assert.equal(page.partial, true);
    assert.equal(page.partialSource, '咪咕尖叫热歌榜');
    assert.equal(page.hasMore, false);
    assert.ok(page.items.every((item) => item.sourceId === 'migu'));
  }

  for (const keyword of ['不存在', '   ']) {
    simulate('http', {}, 'invalid', chart);
    assert.equal((await search.searchSongs(keyword, 5, 0)).items.length, 0);
    checkRequests(4);
  }
  for (const method of ['searchSongs', 'searchArtists', 'searchAlbums', 'searchPlaylists']) {
    simulate('http', 'http', 'http', chart);
    const offset = method === 'searchSongs' || method === 'searchArtists' ? 5 : 0;
    await assert.rejects(search[method]('北岸', 5, offset), /搜索暂不可用/);
    checkRequests(3);
  }
  simulate({ code: '000000', songResultData: { result: [] } }, chart);
  const validEmpty = await search.searchSongs('夜航', 5, 0);
  assert.equal(validEmpty.items.length, 0);
  assert.equal(validEmpty.partial, undefined);
  checkRequests(1);
}
