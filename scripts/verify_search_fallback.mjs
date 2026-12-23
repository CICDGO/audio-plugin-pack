// 验证首选搜索只发一次请求，备用完整数据优先于建议，翻页不重复返回首屏建议。

import assert from 'node:assert/strict';

export async function verifySearchFallback({ coda, registered }) {
  const { searchSongs } = registered.get('qqmusic').capabilities['search@1'];
  const calls = [];
  let primaryOk = true;
  let backupOk = true;
  coda.net.fetch = async (url, options) => {
    calls.push(url);
    assert.ok(options.timeout <= 1300);
    if (url.includes('smartbox')) {
      return { json: async () => ({ data: { song: { itemlist: [{ mid: 'hint', name: '建议' }] } } }) };
    }
    const first = url.includes('shc.y.qq.com');
    if (!(first ? primaryOk : backupOk)) throw new Error('模拟超时');
    return { json: async () => ({ data: { song: { list: [{ mid: first ? 'first' : 'backup', title: '曲目' }] } } }) };
  };
  assert.equal((await searchSongs('测试', 5, 0)).items[0].id, 'first');
  assert.equal(calls.length, 1);
  primaryOk = false;
  assert.equal((await searchSongs('测试', 5, 0)).items[0].id, 'backup');
  backupOk = false;
  assert.equal((await searchSongs('测试', 5, 0)).items[0].id, 'hint');
  assert.equal((await searchSongs('测试', 5, 5)).items.length, 0);
  assert.equal(calls.length, 9);
}
