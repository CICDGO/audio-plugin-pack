// 离线核对酷狗曲目标识、会员状态与播放结果，沙盒中的请求只能读取合成响应。

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const code = readFileSync(new URL('../plugins/kugou/main.js', import.meta.url), 'utf8');
const context = { module: { exports: {} } };
vm.runInNewContext(code, context);
let caps;
const calls = [];
const routes = new Map();
const unexpected = [];
const reply = (data, status = 200) => ({ ok: status === 200, status, json: async () => data });
context.module.exports.activate({
  sources: { register: (source) => { caps = source.capabilities; } },
  crypto: { md5: () => '0'.repeat(32) },
  net: {
    async fetch(raw, options) {
      const { pathname, searchParams } = new URL(raw);
      calls.push({ pathname, searchParams, options });
      if (!routes.has(pathname)) {
        unexpected.push(pathname);
        throw new Error('未配置模拟响应');
      }
      const route = routes.get(pathname);
      return typeof route === 'function' ? route(searchParams) : route;
    },
  },
});

const auth = caps['auth@1'];
const playback = caps['playback.audio@1'];
const credentials = { cookie: 'KugooID=123; t=offline; KUGOU_API_MID=12345' };
const standard = { url: 'https://media.invalid/standard', bitrate: 128, duration: 215 };
const lossless = { url: 'https://media.invalid/lossless', bitrate: 960, duration: 215, extname: 'flac' };
const albumId = '9007199254740993';
const albumAudioId = '9007199254740995';
auth.restoreSession(credentials);
routes.set('/api/v3/search/song', reply({ data: { info: [{
  filename: '模拟曲目', hash: 'BASE', albumid: albumId, album_audio_id: '0', MixSongID: albumAudioId,
  '320hash': 'HIGH', sqhash: 'LOSSLESS', fee: 1,
}] } }));
const [song] = (await caps['search@1'].searchSongs('模拟曲目', 1, 0)).items;
assert.equal(song.album.id, albumId);
assert.equal(song.data.albumAudioId, albumAudioId);
assert.equal(song.data.hqHash, 'HIGH');
assert.equal(song.fee, 1);
routes.set('/api/v3/album/info', reply({ data: { albumname: '模拟专辑' } }));
routes.set('/api/v3/album/song', reply({ data: { info: [{ filename: '模拟曲目', hash: 'BASE' }] } }));
const album = await caps['catalog@1'].getAlbumDetail({ id: albumId });
assert.equal(album.tracks[0].albumId, albumId);
assert.equal(album.tracks[0].album.id, albumId);

// 临时错误和缺失数据不能把下一次会员查询短路为非会员。
for (const failure of [reply({}, 503), reply({ status: 0 }), reply({ data: {} })]) {
  routes.set('/v1/get_union_vip', failure);
  await assert.rejects(auth.getMembership(), /会员状态暂时无法确认/);
}
routes.set('/v1/get_union_vip', reply({ data: { busi_vip: [
  { is_vip: 0, vip_type: 6, vip_token: 'expired' },
  { is_vip: 1, vip_type: 1, vip_token: 'current' },
] } }));
assert.equal((await auth.getMembership()).label, '酷狗 VIP');
assert.equal(calls.filter((c) => c.pathname === '/v1/get_union_vip').length, 4);

// 第一处只返回降档结果时，应继续检查同一账号获准的音质，并兼容 /v6/priv_url 行级 status: 0。
routes.set('/v5/url', reply(standard));
routes.set('/v6/priv_url', reply({ status: 1, error_code: 0, data: [{
  status: 0, _errno: 0, info: standard,
  relate_goods: [
    { status: 0, _errno: 0, info: { url: 'https://media.invalid/fake-flac', bitrate: 128, duration: 215, extname: 'flac' } },
    { status: 0, _errno: 0, info: lossless },
  ],
}] }));
calls.length = 0;
const full = await playback.getAudioSource(song, 'lossless');
assert.equal(full.url, lossless.url);
assert.equal(full.quality, 'lossless');
assert.equal(full.isTrial, false);
assert.deepEqual(calls.map((c) => c.pathname), ['/v5/url', '/v6/priv_url']);
const request = calls[0].searchParams;
assert.equal(request.get('album_id'), albumId);
assert.equal(request.get('album_audio_id'), albumAudioId);
assert.equal(request.get('hash'), 'lossless');
assert.equal(request.get('userid'), '123');
assert.equal(request.get('token'), 'offline');
const body = JSON.parse(calls[1].options.body);
assert.equal(body.resource.album_audio_id, albumAudioId);
assert.equal(body.tracker_param.viptoken, 'current');
routes.set('/v5/url', reply({ status: 1, url: 'https://media.invalid/fake-flac', bitrate: 128, duration: 215, extname: 'flac' }));
assert.equal((await playback.getAudioSource(song, 'standard')).quality, 'standard');
routes.set('/v5/url', reply({ status: 1 }));
assert.equal((await playback.getAudioSource(song, 'standard')).url, standard.url);

routes.set('/app/i/getSongInfo.php', reply({ status: 1 }));
routes.set('/i/v2/', reply({ status: 1 }));
for (const entry of [
  { ...standard, info: { is_free_part: 1 } },
  { is_free_part: 1, info: { ...standard, is_free_part: 0 } },
  { free_part: 1, relate_goods: [{ info: standard }] },
  { status: 0, _errno: 0, info: { ...standard, tracker_type: 'part' } },
]) {
  routes.set('/v6/priv_url', reply({ data: [entry] }));
  assert.equal((await playback.getAudioSource(song, 'standard')).isTrial, true);
}
routes.set('/v6/priv_url', reply({ data: [] }));
assert.equal((await playback.getAudioSource(song, 'standard')).reason, 'vip_required');
for (const path of ['/v5/url', '/v6/priv_url', '/app/i/getSongInfo.php', '/i/v2/']) routes.set(path, reply(standard, 503));
assert.equal((await playback.getAudioSource(song, 'standard')).reason, 'network_error');

// 公开响应不能覆盖明确的会话拒绝，也不能收到已被拒绝的凭据。
routes.set('/app/i/getSongInfo.php', reply(standard));
for (const denial of [reply({ error_code: 20018, ...standard }), reply(standard, 401)]) {
  routes.set('/v5/url', denial);
  calls.length = 0;
  const result = await playback.getAudioSource(song, 'standard');
  assert.equal(result.reason, 'login_required');
  assert.equal(result.url, undefined);
  assert.deepEqual(calls.map((c) => c.pathname), ['/v5/url', '/app/i/getSongInfo.php']);
  assert.equal(calls[1].options.headers.Cookie, undefined);
}
auth.restoreSession({ cookie: 'userid=0; token=offline' });
assert.equal(await auth.getProfile(), null);
assert.equal((await playback.getAudioSource(song, 'standard')).reason, 'login_required');
assert.equal(calls.at(-1).options.headers.Cookie, undefined);
assert.deepEqual(Array.from(await playback.getTrackQualities(), (item) => item.selectable), [false, false, true]);
auth.logout();
assert.equal((await playback.getAudioSource(song, 'standard')).url, standard.url);
// 验证非整页对齐 offset（如首屏 24/36 后接 limit 30/50）不漏专辑/漏歌曲也不提前终止。
const catalog = caps['catalog@1'];
const allAlbums = Array.from({ length: 45 }, (_, i) => ({ albumid: String(i + 1), albumname: 'A' + (i + 1), singername: 'S' }));
routes.set('/api/v3/singer/album', (sp) => {
  const page = Number(sp.get('page'));
  const size = Number(sp.get('pagesize'));
  return reply({ data: { total: 45, info: allAlbums.slice((page - 1) * size, page * size) } });
});
const ap1 = await catalog.getArtistAlbums({ id: '99', name: 'S' }, 24, 30);
assert.equal(ap1.items.length, 6);
assert.equal(ap1.nextOffset, 30);
assert.equal(ap1.hasMore, true);
const ap2 = await catalog.getArtistAlbums({ id: '99', name: 'S' }, ap1.nextOffset, 30);
assert.equal(ap2.items.length, 15);
assert.equal(ap2.nextOffset, 45);
assert.equal(ap2.hasMore, false);
assert.equal(ap1.items[0].id, '25');
assert.equal(ap2.items.at(-1).id, '45');
const allSongs = Array.from({ length: 70 }, (_, i) => ({ hash: 'H' + (i + 1), songname: 'T' + (i + 1), singername: 'S', duration: 200 }));
routes.set('/api/v3/singer/song', (sp) => {
  const page = Number(sp.get('page'));
  const size = Number(sp.get('pagesize'));
  return reply({ data: { total: 70, info: allSongs.slice((page - 1) * size, page * size) } });
});
const sp1 = await catalog.getArtistSongs({ id: '99', name: 'S' }, 36, 50);
assert.equal(sp1.items.length, 14);
assert.equal(sp1.nextOffset, 50);
assert.equal(sp1.hasMore, true);
const sp2 = await catalog.getArtistSongs({ id: '99', name: 'S' }, sp1.nextOffset, 50);
assert.equal(sp2.items.length, 20);
assert.equal(sp2.nextOffset, 70);
assert.equal(sp2.hasMore, false);
assert.deepEqual(unexpected, []);
console.log('酷狗曲目标识、会员状态、授权播放及非对齐分页离线验证通过');
