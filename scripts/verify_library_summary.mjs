// 离线模拟五类歌单响应，验证侧栏摘要的请求量和完整资料库的兼容性。

import assert from 'node:assert/strict';

const EXPECTED_CALLS = { bilibili: 3, itunes: 1, kugou: 1, netease: 2, qqmusic: 4 };

function fixture(path) {
  switch (path) {
    case '/x/web-interface/nav':
      return { data: { mid: 1, isLogin: true } };
    case '/x/v3/fav/folder/created/list-all':
    case '/x/v3/fav/folder/collected/list':
      return { code: 0, data: { list: [{ id: path.includes('created') ? 1 : 2, title: '收藏夹' }] } };
    case '/v1/me/library/playlists':
    case '/v1/me/library/songs':
      return { data: [{ id: '1', attributes: { name: '测试' } }] };
    case '/v7/get_all_list':
      return { data: { info: [{ global_collection_id: 'collection_1', name: '我喜欢', count: 1 }] } };
    case '/pubsongs/v2/get_other_list_file_nofilt':
      return { data: { songs: [{ hash: 'mock', filename: '歌曲' }] } };
    case '/api/nuser/account/get':
      return { profile: { userId: 1 } };
    case '/api/user/playlist':
      return { playlist: [{ id: 1, name: '我喜欢' }] };
    case '/api/playlist/detail':
      return { result: { tracks: [{ id: 1, name: '歌曲' }] } };
    case '/cgi-bin/musicu.fcg':
      return { req: { data: { dirinfo: { songnum: 80 }, songlist: [{ mid: '1', title: '歌曲' }] } } };
    case '/rsc/fcgi-bin/fcg_user_created_diss':
      return { data: { disslist: [{ tid: 1, diss_name: '自建歌单' }] } };
    case '/rsc/fcgi-bin/fcg_get_profile_homepage.fcg':
      return { data: { mydiss: { list: [{ dissid: 1, title: '重复歌单' }] } } };
    case '/fav/fcgi-bin/fcg_get_profile_order_asset.fcg':
      return { data: { cdlist: [{ dissid: 2, dissname: '收藏歌单' }] } };
    default:
      throw new Error('缺少本地测试响应 ' + path);
  }
}

export async function verifyLibrarySummary(id, runtime) {
  if (!Object.hasOwn(EXPECTED_CALLS, id)) return;
  const { coda, registered } = runtime;
  const caps = registered.get(id).capabilities;
  // 旧 Node 宿主将函数取出后直接调用，不会自动传入 this。
  const { getUserPlaylists, getUserLibrary, getLikedSongs } = caps['library@1'];
  const requests = [];
  coda.net.fetch = async (url, options = {}) => {
    const path = new URL(url).pathname;
    requests.push({ path, songCount: options.json?.req?.param?.song_num });
    const data = fixture(path);
    return { ok: true, status: 200, json: async () => data };
  };
  coda.storage.set('amp_dev_token', 'offline-fixture'.repeat(8));
  coda.storage.set('amp_dev_token_at', Date.now());
  const cookie = 'uin=1; userid=1; token=offline; MUSIC_U=offline; SESSDATA=offline; qqmusic_key=offline; media-user-token=offline-fixture-for-tests';
  await caps['auth@1'].restoreSession({ cookie });
  const rows = await getUserPlaylists();
  assert.equal(requests.length, EXPECTED_CALLS[id], '歌单摘要触发额外请求');
  assert.ok(rows.length > 0 && rows.every((row) => row.id && row.groupId && !row.tracks && !row.songs));
  if (id === 'qqmusic') {
    assert.equal(rows.length, 3);
    assert.equal(rows[0].trackCount, 80);
    assert.equal(requests.find((r) => r.songCount)?.songCount, 1);
  }
  requests.length = 0;
  const full = await getUserLibrary();
  assert.deepEqual(full.playlists.map((row) => row.id), rows.map((row) => row.id));
  assert.equal(full.likedSongs.length, id === 'bilibili' ? 0 : 1);
  if (id === 'qqmusic') assert.equal(requests.find((r) => r.songCount)?.songCount, 120);
  assert.equal((await getLikedSongs()).length, full.likedSongs.length);
  coda.net.fetch = async () => { throw new Error('模拟离线'); };
  await assert.rejects(() => getUserPlaylists(), '服务不可用时应报告错误，避免清空已加载歌单');
}
