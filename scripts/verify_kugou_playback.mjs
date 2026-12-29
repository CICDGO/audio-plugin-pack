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
    { status: 0, _errno: 0, hash: 'LOSSLESS', info: lossless },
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
  { free_part: 1, relate_goods: [{ hash: 'BASE', info: standard }] },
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
// 上游排序原样保留，实际播放的每个候选必须与所选条目一致。
routes.set('/api/v3/search/song', reply({ data: { info: [
  { hash: 'SHORT', filename: '甲 - 测试', duration: 120, hot: 1 },
  { hash: 'BASE', filename: '甲 - 测试 (with 乙)', timelength: 270000, hot: 9000, sqhash: 'SQ', hqhash: 'HQ' },
] } }));
const results = (await caps['search@1'].searchSongs('测试', 2)).items;
assert.deepEqual(Array.from(results, s => s.id), ['SHORT', 'BASE']);
const original = results[1];
assert.equal(original.durationMs, 270000);
const wrong = { url: 'https://media.invalid/wrong', timelength: 120000, bitrate: 960, extname: 'flac' };
const valid = { url: 'https://media.invalid/correct', duration: 268, hash: 'BASE', bitrate: 128, filename: '甲 - 测试.mp3' };
routes.set('/app/i/getSongInfo.php', reply(wrong));
routes.set('/i/v2/', reply({ ...wrong, timelength: 120 }));
routes.set('/v6/priv_url', reply({ data: [{ info: wrong }] }));
const blocked = await playback.getAudioSource(original, 'standard');
assert.equal(blocked.unavailable, true);
assert.equal(blocked.url, undefined);
routes.set('/i/v2/', reply(valid));
assert.equal((await playback.getAudioSource(original, 'standard')).url, valid.url);
auth.restoreSession(credentials);
routes.set('/v5/url', reply(wrong));
routes.set('/i/v2/', reply(wrong));
for (const quality of ['lossless', 'exhigh', 'standard']) {
  const result = await playback.getAudioSource(original, quality);
  assert.equal(result.unavailable, true);
  assert.equal(result.url, undefined);
}
routes.set('/v5/url', reply(valid));
const candidate = { hash: 'sq', url: 'https://media.invalid/full', timeLength: 270, bitrate: 980, extname: 'flac' };
for (const mismatch of [
  { timelength: 120000 }, { duration: 120 }, { durationMs: 420000 }, { hash: 'UNKNOWN' },
  { hash: undefined }, { songName: '另一首歌' }, { singername: '丙' }, { filename: '丙 - 测试.flac' },
  ...['伴奏', '钢琴', '纯音乐', 'Instrumental', '片段', '翻奏'].map(v => ({ filename: '测试 (' + v + ')' })),
]) {
  routes.set('/v6/priv_url', reply({ data: [{ relate_goods: [{ info: { ...candidate, ...mismatch } }] }] }));
  const hit = await playback.getAudioSource(original, 'lossless');
  assert.equal(hit.url, valid.url, JSON.stringify(mismatch));
  assert.equal(hit.quality, 'standard');
}
routes.set('/v6/priv_url', reply({ data: [{ relate_goods: [
  { duration: 120, info: { ...candidate, duration: 270, url: wrong.url } },
  { info: { ...candidate, url: undefined, backup_url: [candidate.url] } },
] }] }));
assert.equal((await playback.getAudioSource(original, 'lossless')).url, candidate.url);
routes.set('/v5/url', reply({ ...candidate, songname: '测试 (钢琴版)', singername: '甲' }));
assert.equal((await playback.getAudioSource({ ...original, title: '测试 (钢琴版)' }, 'lossless')).url, candidate.url);

// 一条响应内的录音 ID 必须相互一致，首个匹配字段不能掩盖后续冲突。
const identifiedSong = { ...original, artistId: '123', data: { ...original.data, albumAudioId } };
const direct = { ...candidate, hash: undefined, songname: '测试', singername: '甲', album_audio_id: albumAudioId };
const conflict = { MixSongID: '9007199254740997' };
routes.set('/v6/priv_url', reply({ data: [] }));
for (const mismatch of [conflict, { mixsongid: '655' }, { audio_id: 655 }, { singerid: 456 }, { artistId: '456' },
  { singerinfo: [{ id: 456, name: '甲' }] }, { version: 'Live' }, { version: '现场版' }]) {
  routes.set('/v5/url', reply({ ...direct, ...mismatch }));
  const result = await playback.getAudioSource(identifiedSong, 'lossless');
  assert.equal(result.unavailable, true, 'V5 必须拦截 ' + JSON.stringify(mismatch));
  assert.equal(result.url, undefined);
}
routes.set('/v5/url', reply({ ...direct, ...conflict }));
assert.equal((await playback.getAudioSource(original, 'lossless')).unavailable, true);
routes.set('/v5/url', reply({ ...direct, MixSongID: albumAudioId, singerid: '123', audio_id: '0' }));
assert.equal((await playback.getAudioSource(identifiedSong, 'lossless')).url, candidate.url);
routes.set('/v5/url', reply({ ...direct, version: 'Live' }));
assert.equal((await playback.getAudioSource({ ...identifiedSong, version: 'Live' }, 'lossless')).url, candidate.url);

routes.set('/v5/url', reply(valid));
for (const entry of [{ info: { ...direct, ...conflict } }, { ...conflict, info: direct },
  { relate_goods: [{ ...direct, ...conflict }] }, { info: { ...direct, singer_id: 456 } }, { info: { ...direct, version: 'LIVE' } }]) {
  routes.set('/v6/priv_url', reply({ data: [entry] }));
  const result = await playback.getAudioSource(identifiedSong, 'lossless');
  assert.equal(result.url, valid.url, 'V6 冲突不应覆盖标准整曲');
  assert.equal(result.quality, 'standard');
}

// 多顶层项中无标识父容器不能直接播放，SQ 子项仍须独立核验，且不能越过父级权限。
const container = { info: direct, relate_goods: [{ info: candidate }] };
const multi = (parent) => reply({ data: [{ hash: 'OTHER', info: wrong }, parent] });
routes.set('/v6/priv_url', multi({ ...container, info: { ...candidate, hash: undefined, url: wrong.url } }));
const sqHit = await playback.getAudioSource(identifiedSong, 'lossless');
assert.equal(sqHit.url, candidate.url);
assert.equal(sqHit.quality, 'lossless');
assert.equal(sqHit.isTrial, false);
for (const parent of [{ _errno: 8 }, { status: -1 }, { info: { error_code: 8 } }, { free_part: 1 },
  { info: { tracker_type: 'part' } }, { info: { duration: 60 } }, { url: 'https://example.test/yp/p_0_60/demo.mp3' },
  { relate_goods: [{ info: direct, ...conflict }] }]) {
  routes.set('/v6/priv_url', multi({ relate_goods: container.relate_goods, ...parent }));
  assert.equal((await playback.getAudioSource(identifiedSong, 'lossless')).url, valid.url, JSON.stringify(parent));
}
routes.set('/v5/url', reply({ status: 1 }));
routes.set('/v6/priv_url', multi({ is_free_part: 1, relate_goods: container.relate_goods }));
const restricted = await playback.getAudioSource(identifiedSong, 'lossless');
assert.equal(restricted.url, candidate.url);
assert.equal(restricted.isTrial, true);

// 搜索返回项原样传给播放接口。标题、歌手、录音 ID 和时长相同时，仍须保留独立版本。
const sea = { filename: '甲 - 星海', hash: 'BASE', sqhash: 'SQ', album_audio_id: 7, singerid: 10, duration: 270 };
routes.set('/api/v3/search/song', reply({ data: { info: [{ ...sea, version: 'Live' }, sea] } }));
const [liveTrack, studioTrack] = (await caps['search@1'].searchSongs('星海', 2)).items;
routes.set('/api/v3/search/song', reply({ data: { info: [] } }));
routes.set('/song_search_v2', reply({ data: { lists: [{
  FileName: sea.filename, FileHash: sea.hash, SQFileHash: sea.sqhash, MixSongID: 7, SingerId: 10, duration: 270, Version: '现场版',
}] } }));
const [webLive] = (await caps['search@1'].searchSongs('星海', 1)).items;
for (const [selected, returnedVersion, matches] of [
  [liveTrack, 'Live', true], [webLive, 'Live', true], [studioTrack, 'Live', false],
  [liveTrack, '原版', false], [studioTrack, '原版', true],
]) {
  assert.equal(selected.title, '星海');
  const sq = { ...candidate, album_audio_id: 7, singerid: 10, filename: sea.filename, version: returnedVersion };
  routes.set('/v5/url', reply(sq));
  routes.set('/v6/priv_url', reply({ data: [] }));
  calls.length = 0;
  const directHit = await playback.getAudioSource(selected, 'lossless');
  assert.equal(calls[0].pathname, '/v5/url');
  routes.set('/v5/url', reply({ ...valid, filename: sea.filename, duration: 270 }));
  routes.set('/v6/priv_url', reply({ data: [{ relate_goods: [{ info: sq }] }] }));
  calls.length = 0;
  const relatedHit = await playback.getAudioSource(selected, 'lossless');
  assert.ok(calls.some(c => c.pathname === '/v6/priv_url'));
  assert.deepEqual([directHit.url, relatedHit.url], matches ? [sq.url, sq.url] : [undefined, valid.url]);
  assert.deepEqual([directHit.quality, relatedHit.quality], matches ? ['lossless', 'lossless'] : [undefined, 'standard']);
}
assert.equal(liveTrack.data.version, 'Live');
assert.equal(webLive.data.version, '现场版');

// 桌面队列可只剩标准 hash。以下按实测响应的字段和单位构造，不使用真实标识或播放地址。
const queued = { id: 'A'.repeat(32), sourceId: 'kugou', title: '星海', artists: '甲', durationMs: 230000, data: null };
const base = { ...standard, hash: queued.id, duration: 230 };
const hq = 'b'.repeat(32), sq = 'c'.repeat(32);
const v5 = { status: 1, std_hash: queued.id.toLowerCase(), hash: sq, fileName: '星海', timeLength: 230,
  bitRate: 0, extName: 'flac', url: [lossless.url] };
routes.set('/v6/priv_url', reply({ data: [] }));
for (const [quality, response] of [['exhigh', { ...v5, hash: hq, bitRate: 320000, extName: 'mp3' }], ['lossless', v5]]) {
  routes.set('/v5/url', reply(response));
  calls.length = 0;
  const hit = await playback.getAudioSource(queued, quality);
  assert.equal(hit.quality, quality);
  assert.equal(hit.isTrial, false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].searchParams.get('hash'), queued.id.toLowerCase());
}
for (const mismatch of [{ std_hash: undefined }, { std_hash: hq }, { timeLength: 120 },
  { fileName: '星海 (伴奏)' }, { version: 'Live' }, { fileHash: hq }, { bitRate: 128000 }]) {
  routes.set('/v5/url', reply({ ...v5, ...mismatch }));
  assert.equal((await playback.getAudioSource(queued, 'lossless')).url, undefined);
}
routes.set('/v5/url', reply(v5));
assert.equal((await playback.getAudioSource({ ...queued, data: { sqHash: 'd'.repeat(32) } }, 'lossless')).url, undefined);

const parent = { hash: queued.id, status: 1, _errno: 0, album_audio_id: '7', privilege: 10, quality: '128' };
const child = { ...parent, name: '甲 - 星海', hash: sq, quality: 'flac',
  info: { bitrate: 848, extname: 'flac', duration: 230955, tracker_status: 1, tracker_url: [lossless.url] } };
const v6 = (row, container = parent) => reply({ status: 1, error_code: 0, data: [{ ...container, relate_goods: [row] }] });
routes.set('/v5/url', reply(base));
routes.set('/v6/priv_url', v6(child));
assert.equal((await playback.getAudioSource(queued, 'lossless')).quality, 'lossless');
routes.set('/v6/priv_url', v6({ ...child, hash: hq, quality: '320', info: { ...child.info, bitrate: 320, extname: 'mp3' } }));
assert.equal((await playback.getAudioSource(queued, 'exhigh')).quality, 'exhigh');
for (const response of [
  v6(child, { ...parent, hash: hq }), v6(child, { ...parent, album_audio_id: '0' }), v6(child, { ...parent, free_part: 1 }),
  v6({ ...child, album_audio_id: 8 }), v6({ ...child, name: '乙 - 星海' }), v6({ ...child, quality: 'high' }),
  v6({ ...child, info: { ...child.info, tracker_url: [], en_tracker_url: [lossless.url] } }),
  v6({ ...child, info: { ...child.info, tracker_status: 0 } }), v6({ ...child, info: { ...child.info, duration: 120000 } }),
]) {
  routes.set('/v6/priv_url', response);
  assert.equal((await playback.getAudioSource(queued, 'lossless')).url, base.url);
}
routes.set('/v6/priv_url', v6(child));
assert.equal((await playback.getAudioSource(queued, 'exhigh')).url, base.url);
assert.equal((await playback.getAudioSource({ ...queued, data: { sqHash: 'd'.repeat(32) } }, 'lossless')).url, base.url);

// V5 已确认标准整曲的录音 ID。V6 即便父子内部一致也必须匹配，顺序不得影响选曲。
const group = (id, url) => ({ ...parent, album_audio_id: id, name: '甲 - 星海',
  relate_goods: [{ ...child, album_audio_id: id, info: { ...child.info, tracker_url: [url] } }] });
const seven = group('7', wrong.url);
const eight = group(8, lossless.url);
routes.set('/v5/url', reply({ ...base, std_hash: queued.id, album_audio_id: '8' }));
for (const [data, expected] of [[[seven], base.url], [[seven, eight], lossless.url], [[eight, seven], lossless.url]]) {
  routes.set('/v6/priv_url', reply({ status: 1, data }));
  calls.length = 0;
  const hit = await playback.getAudioSource(queued, 'lossless');
  assert.equal(hit.url, expected);
  assert.equal(hit.quality, expected === base.url ? 'standard' : 'lossless');
  const request = calls.find(c => c.pathname === '/v6/priv_url');
  assert.equal(JSON.parse(request.options.body).resource.album_audio_id, '8');
}
assert.equal(queued.data, null);
// V5 仅给 std_hash 时也能确认录音。即使子项 hash 已知，也不可忽略父容器与该录音冲突。
routes.set('/v5/url', reply({ ...base, hash: undefined, std_hash: queued.id, album_audio_id: '8' }));
routes.set('/v6/priv_url', reply({ data: [seven] }));
assert.equal((await playback.getAudioSource(queued, 'lossless')).url, base.url);
routes.set('/v6/priv_url', v6({ ...child, album_audio_id: undefined }));
assert.equal((await playback.getAudioSource({ ...queued, data: { sqHash: sq } }, 'lossless')).url, base.url);
routes.set('/v6/priv_url', v6({ info: child.info }, { ...parent, album_audio_id: '8' }));
assert.equal((await playback.getAudioSource(queued, 'lossless')).url, base.url, '父级 ID 不能单独证明子项身份');
routes.set('/v5/url', reply(base));
routes.set('/v6/priv_url', reply({ data: [seven] }));
assert.equal((await playback.getAudioSource(queued, 'lossless')).url, wrong.url, '录音 ID 不跨调用缓存');

// 字符串或数值零都只是占位。归一化后各字段必须指向同一码率。
routes.set('/v6/priv_url', reply({ data: [] }));
for (const rates of [{ bitRate: '0', bitrate: 128000 }, { bitRate: 0, bitrate: 128000 }, { bitRate: '0', br: 128 },
  { bitRate: 848000, bitrate: 848, br: '128' }, { bitRate: 848, bitrate: 900000 }]) {
  routes.set('/v5/url', reply({ ...v5, ...rates }));
  assert.equal((await playback.getAudioSource(queued, 'lossless')).url, undefined, JSON.stringify(rates));
}
for (const [rates, expected] of [[{ bitRate: '0', bitrate: 0 }, 0], [{ bitRate: '0', bitrate: 848, br: '848000' }, 848000]]) {
  routes.set('/v5/url', reply({ ...v5, ...rates }));
  const hit = await playback.getAudioSource(queued, 'lossless');
  assert.equal(hit.quality, 'lossless');
  assert.equal(hit.bitrate, expected);
}
routes.set('/v5/url', reply({ ...v5, bitRate: '0', br: 128000 }));
assert.equal((await playback.getAudioSource({ ...queued, data: { sqHash: sq } }, 'lossless')).quality, 'standard');
routes.set('/v5/url', reply(base));
for (const bad of [{ br: 128 }, { bitrate: 128000 }, { info: { ...child.info, bitRate: '0', br: '128' } }]) {
  routes.set('/v6/priv_url', v6({ ...child, ...bad }));
  assert.equal((await playback.getAudioSource(queued, 'lossless')).url, base.url);
}

const english = { ...queued, title: 'Starlight' };
routes.set('/v6/priv_url', reply({ data: [] }));
for (const fileName of ['Moonlight Sonata', 'Starlight (Remix)', 'Moonlight.mp3', 'Starlight (Live)']) {
  routes.set('/v5/url', reply({ ...v5, fileName }));
  assert.equal((await playback.getAudioSource(english, 'lossless')).url, undefined, fileName);
}
for (const fileName of ['Starlight', sq + '.flac', 'Q1dCNEZmZ0Z3cVl0T3k5UQ==.flac']) {
  routes.set('/v5/url', reply({ ...v5, fileName }));
  assert.equal((await playback.getAudioSource(english, 'lossless')).url, lossless.url, fileName);
}
routes.set('/v5/url', reply(base));
const unnamed = { ...child, name: undefined };
const liveQueue = { ...queued, data: { version: 'Live', sqHash: sq } };
for (const [track, containerName] of [[queued, '甲 - 异曲'], [queued, '甲 - 星海 (Live)'],
  [{ ...queued, data: { sqHash: sq } }, '甲 - 星海 (Live)'], [liveQueue, '甲 - 星海 (原版)']]) {
  routes.set('/v6/priv_url', v6(unnamed, { ...parent, name: containerName }));
  assert.equal((await playback.getAudioSource(track, 'lossless')).url, base.url, containerName);
}
routes.set('/v6/priv_url', v6(unnamed, { ...parent, name: '甲 - 星海 (Live)' }));
assert.equal((await playback.getAudioSource(liveQueue, 'lossless')).url, lossless.url);

// 同一版本可能标在所选曲名、候选曲名或独立字段中。三条路径都不提供标准音质后备。
async function versionPaths(track, title, version, recordingId = '7') {
  const identity = { album_audio_id: recordingId, singerid: 10, std_hash: queued.id };
  routes.set('/v5/url', reply({ ...v5, ...identity, fileName: title, version }));
  routes.set('/v6/priv_url', reply({ data: [] }));
  const direct = await playback.getAudioSource(track, 'lossless');
  routes.set('/v5/url', reply({ status: 1 }));
  // 版本字段与名称分处 entry / info 时也应合并核验。
  routes.set('/v6/priv_url', v6({ ...child, ...identity, name: title, info: { ...child.info, version } }));
  const named = await playback.getAudioSource(track, 'lossless');
  routes.set('/v6/priv_url', v6({ ...unnamed, ...identity, version, info: { ...child.info, fileName: title } }));
  const detailed = await playback.getAudioSource(track, 'lossless');
  return [direct, named, detailed].map(hit => hit.url ? hit.quality : 'blocked');
}
const accepted = ['lossless', 'lossless', 'lossless'];
const rejected = ['blocked', 'blocked', 'blocked'];
for (const version of ['Live', 'Remix']) {
  const suffix = 'Starlight (' + version + ')';
  const other = version === 'Live' ? 'Remix' : 'Live';
  const searchRow = { hash: queued.id, sqhash: sq, album_audio_id: '7', singerid: 10, duration: 230 };
  routes.set('/api/v3/search/song', reply({ data: { info: [
    { ...searchRow, filename: '甲 - ' + suffix }, { ...searchRow, filename: '甲 - Starlight', version },
  ] } }));
  const [fromSuffix, fromField] = (await caps['search@1'].searchSongs('Starlight', 2)).items;
  for (const track of [{ ...english, title: suffix }, fromSuffix]) {
    assert.deepEqual(await versionPaths(track, 'Starlight', version), accepted, suffix);
    assert.deepEqual(await versionPaths(track, 'Moonlight', version), rejected);
    assert.deepEqual(await versionPaths(track, 'Starlight', other), rejected);
    assert.deepEqual(await versionPaths(track, 'Starlight', 'Original'), rejected);
    assert.deepEqual(await versionPaths(track, 'Starlight', undefined), rejected);
    assert.deepEqual(await versionPaths(track, suffix, other), rejected);
  }
  for (const track of [{ ...english, version }, fromField]) {
    assert.deepEqual(await versionPaths(track, suffix, undefined), accepted);
    assert.deepEqual(await versionPaths(track, 'Moonlight (' + version + ')', undefined), rejected);
    assert.deepEqual(await versionPaths(track, 'Starlight (' + other + ')', undefined), rejected);
    assert.deepEqual(await versionPaths(track, 'Starlight', '原版'), rejected);
  }
  assert.deepEqual(await versionPaths(fromSuffix, 'Starlight', version, '8'), rejected);
  assert.deepEqual(await versionPaths(english, 'Starlight', version), rejected);
  // 父容器也可能仅给基础标题。子项的明确版本只用于核对该子项，不得让父项自身变成可播整曲。
  const bareParent = { ...parent, name: '甲 - Starlight' };
  const suffixQueue = { ...english, title: suffix };
  routes.set('/v6/priv_url', v6({ ...child, name: 'Starlight', version }, bareParent));
  assert.equal((await playback.getAudioSource(suffixQueue, 'lossless')).url, lossless.url);
  routes.set('/v6/priv_url', v6({ ...child, name: 'Starlight', version }, { ...bareParent, version: other }));
  assert.equal((await playback.getAudioSource(suffixQueue, 'lossless')).url, undefined);
  // 子项没有独立 hash 与版本，只有与搜索记录相同的录音 ID，不能忽略父项的冲突。
  const byId = { ...child, hash: undefined, name: 'Starlight' };
  for (const meta of [{ version: other }, { info: { version: 'Original' } }]) {
    routes.set('/v6/priv_url', v6(byId, { ...parent, ...meta }));
    assert.equal((await playback.getAudioSource(fromField, 'lossless')).url, undefined);
  }
  routes.set('/v6/priv_url', v6(byId, { ...parent, version }));
  assert.equal((await playback.getAudioSource(fromSuffix, 'lossless')).url, lossless.url);

  // 子项的裸名不能遮住父项标题后缀。ID 相同并不表示 Live 和 Remix 可以互换。
  for (const location of ['name', 'info.name']) {
    const container = (label, row) => {
      const name = '甲 - Starlight (' + label + ')';
      return { ...parent, ...(location === 'name' ? { name } : { info: { name } }), relate_goods: [row] };
    };
    const invalid = container(other, { ...byId, info: { ...byId.info, tracker_url: [wrong.url] } });
    const correct = container(version, byId);
    for (const fallback of [false, true]) {
      routes.set('/v5/url', reply(fallback ? base : { status: 1 }));
      routes.set('/v6/priv_url', reply({ data: [invalid] }));
      const hit = await playback.getAudioSource(fromField, 'lossless');
      assert.equal(hit.url, fallback ? base.url : undefined, version + ' / ' + location + ' / fallback=' + fallback);
      if (fallback) {
        assert.equal(hit.quality, 'standard');
        assert.equal(hit.isTrial, false);
      } else assert.equal(hit.unavailable, true);
    }
    routes.set('/v5/url', reply({ status: 1 }));
    for (const data of [[correct], [container(version, { ...byId, name: undefined })], [invalid, correct]]) {
      routes.set('/v6/priv_url', reply({ data }));
      const hit = await playback.getAudioSource(fromField, 'lossless');
      assert.equal(hit.url, lossless.url);
      assert.equal(hit.quality, 'lossless');
      assert.equal(hit.isTrial, false);
    }
    // 父项独立版本与标题后缀不可相互遮蔽。
    routes.set('/v6/priv_url', reply({ data: [{ ...invalid, version }] }));
    assert.equal((await playback.getAudioSource(fromField, 'lossless')).url, undefined);
    routes.set('/v6/priv_url', reply({ data: [{ ...correct, version: other }] }));
    assert.equal((await playback.getAudioSource(fromField, 'lossless')).url, undefined);
  }
}

routes.set('/v5/url', reply(base));
for (const bad of [{ std_hash: hq }, { info: { ...child.info, std_hash: hq } }, { name: 'Moonlight Sonata' }]) {
  const invalid = { ...child, ...bad, info: { ...child.info, ...bad.info, tracker_url: [wrong.url] } };
  routes.set('/v6/priv_url', v6(invalid));
  assert.equal((await playback.getAudioSource(queued, 'lossless')).url, base.url);
  const good = { ...child, info: { ...child.info, std_hash: queued.id.toLowerCase() } };
  routes.set('/v6/priv_url', reply({ data: [{ ...parent, relate_goods: [invalid, good] }] }));
  assert.equal((await playback.getAudioSource(queued, 'lossless')).url, lossless.url);
}
auth.logout();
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

// === v1.2.7 系统性回归：128/320 Live 省略、影视插曲括号、脏文件名二次核验、错误分层、passive higher ===
auth.restoreSession(credentials);
routes.set('/v1/get_union_vip', reply({ data: { is_vip: 1, vip_type: 6, vip_token: 'svip-token' } }));
await auth.getMembership();
routes.set('/app/i/getSongInfo.php', reply({ status: 0, privilege: 10 }));
routes.set('/i/v2/', reply({ status: 0 }));

// 1. Live 曲目在 128/320 档位上游文件名省略 (Live) 时，双哈希 + 时长一致应放行，绝不误报 VIP；但冲突版本/异时长/缺 std_hash 仍拦截。
{
  const baseH = '1'.repeat(32), hqH = '2'.repeat(32), sqH = '3'.repeat(32);
  const liveFull = {
    id: baseH, sourceId: 'kugou', title: 'Melody (Live)', artists: ['陶喆'], durationMs: 304000,
    data: { hqHash: hqH, sqHash: sqH, albumAudioId: '63802410' },
  };
  const liveQueue = { id: baseH, sourceId: 'kugou', title: 'Melody (Live)', artists: ['陶喆'], durationMs: 304000, data: null };
  routes.set('/v6/priv_url', reply({ status: 1, error_code: 0, data: [{
    hash: baseH, name: '陶喆 - Melody (Live)', album_audio_id: 63802410, quality: '128',
    info: { bitrate: 128, extname: 'mp3', duration: 304613, tracker_status: 1, tracker_url: [] },
    relate_goods: [{ hash: hqH, name: '陶喆 - Melody (Live)', album_audio_id: 63802410, quality: '320',
      info: { bitrate: 320, extname: 'mp3', duration: 304613, tracker_status: 1, tracker_url: [] } }],
  }] }));
  for (const track of [liveFull, liveQueue]) {
    routes.set('/v5/url', (sp) => {
      const q = sp.get('quality');
      return reply({
        status: 1, std_hash: baseH, hash: q === '320' ? hqH : baseH, fileName: 'Melody',
        extName: 'mp3', bitRate: q === '320' ? 320000 : 128000, timeLength: 304,
        url: ['https://media.invalid/melody-' + q + '.mp3'],
      });
    });
    const r320 = await playback.getAudioSource(track, 'exhigh');
    assert.equal(r320.quality, 'exhigh');
    assert.equal(r320.qualityLabel, '极高音质');
    assert.equal(r320.isTrial, false);
    const r128 = await playback.getAudioSource(track, 'standard');
    assert.equal(r128.quality, 'standard');
    assert.equal(r128.qualityLabel, '标准音质');
    assert.equal(r128.isTrial, false);
  }
  // 反向/冲突守卫：显式原版、异时长、缺 std_hash、或目标非 Live 却返回 Live 仍必须拒绝，且不误报 vip_required。
  for (const bad of [
    { version: 'Original' }, { version: 'Remix' }, { timeLength: 180 }, { std_hash: '' },
  ]) {
    routes.set('/v5/url', reply({
      status: 1, std_hash: baseH, hash: hqH, fileName: 'Melody', extName: 'mp3', bitRate: 320000,
      timeLength: 304, url: ['https://media.invalid/bad.mp3'], ...bad,
    }));
    const blockedLive = await playback.getAudioSource(liveFull, 'exhigh');
    assert.equal(blockedLive.unavailable, true, JSON.stringify(bad));
    assert.notEqual(blockedLive.reason, 'vip_required');
  }
  const studioTrack = { ...liveFull, title: 'Melody' };
  routes.set('/v5/url', reply({
    status: 1, std_hash: baseH, hash: hqH, fileName: 'Melody (Live)', extName: 'mp3', bitRate: 320000,
    timeLength: 304, url: ['https://media.invalid/studio-got-live.mp3'],
  }));
  assert.equal((await playback.getAudioSource(studioTrack, 'exhigh')).unavailable, true);
}

// 2. 受控标题归一化：允许剥离无害影视插曲/片尾曲括注，但严禁放行 伴奏 / Live / DJ / 日本版 等真异版词。
{
  const baseH = '4'.repeat(32), hqH = '5'.repeat(32), sqH = '6'.repeat(32);
  const ostTrack = {
    id: baseH, sourceId: 'kugou', title: 'Kiss Goodbye', artists: ['王力宏'], durationMs: 262000,
    data: { hqHash: hqH, sqHash: sqH, albumAudioId: '67154477' },
  };
  routes.set('/v6/priv_url', reply({ status: 1, data: [] }));
  for (const okName of [
    '王力宏 - Kiss Goodbye (《我叫金三顺》电视剧插曲)',
    '王力宏 - Kiss Goodbye【《我叫金三顺》电视剧片尾曲】',
    '王力宏 - Kiss Goodbye (电影《测试》主题曲)',
    '王力宏 - Kiss Goodbye (Original Soundtrack)',
    '王力宏 - Kiss Goodbye (Original Motion Picture Soundtrack)',
    '王力宏 - Kiss Goodbye (From "The Greatest Showman")',
  ]) {
    routes.set('/v5/url', reply({
      status: 1, std_hash: baseH, hash: sqH, fileName: okName, extName: 'flac',
      bitRate: 853000, timeLength: 261, url: ['https://media.invalid/kiss.flac'],
    }));
    const flacHit = await playback.getAudioSource(ostTrack, 'lossless');
    assert.equal(flacHit.quality, 'lossless', okName);
    assert.equal(flacHit.qualityLabel, '无损音质');
  }
  for (const badName of [
    '王力宏 - Kiss Goodbye (《我叫金三顺》电视剧插曲 伴奏)',
    '王力宏 - Kiss Goodbye (《我叫金三顺》插曲 Live)',
    '王力宏 - Kiss Goodbye (《我叫金三顺》插曲 Live2024)',
    '王力宏 - Kiss Goodbye (《我叫金三顺》插曲 2024Live)',
    '王力宏 - Kiss Goodbye (《我叫金三顺》插曲 Livehouse)',
    '王力宏 - Kiss Goodbye (《我叫金三顺》插曲 Remix2024)',
    '王力宏 - Kiss Goodbye (《我叫金三顺》插曲 DJ2024)',
    '王力宏 - Kiss Goodbye (《我叫金三顺》插曲 Sped Up)',
    '王力宏 - Kiss Goodbye (《我叫金三顺》插曲 Slowed)',
    '王力宏 - Kiss Goodbye (《我叫金三顺》插曲 8D)',
    '王力宏 - Kiss Goodbye (《我叫金三顺》插曲 吉他版)',
    '王力宏 - Kiss Goodbye (《我叫金三顺》插曲 弦乐版)',
    '王力宏 - Kiss Goodbye (《我叫金三顺》插曲 加速版)',
    '王力宏 - Kiss Goodbye (《我叫金三顺》插曲 铃声)',
    '王力宏 - Kiss Goodbye (《我叫金三顺》插曲 串烧)',
    '王力宏 - Kiss Goodbye (《我叫金三顺》插曲 韩语版)',
    '王力宏 - Kiss Goodbye (《我叫金三顺》电视剧插曲 影视版)',
    '王力宏 - Kiss Goodbye (《我叫金三顺》电视剧插曲 特别演绎)',
    '王力宏 - Kiss Goodbye (Original Version)',
    '王力宏 - Kiss Goodbye (DJ版)',
    '王力宏 - Kiss Goodbye (日本版)',
    '王力宏 - Kiss Goodbye (Live2024)',
    '王力宏 - Kiss Goodbye (2024Live)',
    '王力宏 - Kiss Goodbye (Livehouse)',
    '王力宏 - Kiss Goodbye (Remix2024)',
    '王力宏 - Kiss Goodbye (DJ2024)',
    '王力宏 - Kiss Goodbye (Sped Up)',
    '王力宏 - Kiss Goodbye (Slowed)',
    '王力宏 - Kiss Goodbye (8D)',
  ]) {
    routes.set('/v5/url', reply({
      status: 1, std_hash: baseH, hash: sqH, fileName: badName, extName: 'flac',
      bitRate: 853000, timeLength: 261, url: ['https://media.invalid/kiss-bad.flac'],
    }));
    const badHit = await playback.getAudioSource(ostTrack, 'lossless');
    assert.equal(badHit.unavailable, true, badName);
    assert.notEqual(badHit.reason, 'vip_required');
  }
  // 正常英文词（如 Alive / Deliver）不得被误判为 live 异版。
  const aliveTrack = {
    id: baseH, sourceId: 'kugou', title: 'Stay Alive', artists: ['甲'], durationMs: 220000,
    data: { sqHash: sqH },
  };
  routes.set('/v5/url', reply({
    status: 1, std_hash: baseH, hash: sqH, fileName: '甲 - Stay Alive (Original Soundtrack)',
    extName: 'flac', bitRate: 900000, timeLength: 220, url: ['https://media.invalid/alive.flac'],
  }));
  assert.equal((await playback.getAudioSource(aliveTrack, 'lossless')).quality, 'lossless');
}

// 3. 明显脏文件名（True）按档位缓存 + recordingId 强核验：
//    flac 与 320 同时返回脏文件名时，V6 仅佐证 320 仍可晋升 320；两者均佐证优先晋升 flac；录音 ID 冲突必须拦截。
{
  const baseH = '7'.repeat(32), hqH = '8'.repeat(32), sqH = '9'.repeat(32);
  const fullSong = {
    id: baseH, sourceId: 'kugou', title: '苦瓜', artists: ['陈奕迅'], durationMs: 277000,
    data: { hqHash: hqH, sqHash: sqH, albumAudioId: '32057437' },
  };
  const queueSong = { id: baseH, sourceId: 'kugou', title: '苦瓜', artists: ['陈奕迅'], durationMs: 277000, data: null };
  routes.set('/v5/url', (sp) => {
    const q = sp.get('quality');
    if (q === 'flac') {
      return reply({
        status: 1, std_hash: baseH, hash: sqH, fileName: 'True', extName: 'flac',
        bitRate: 900000, timeLength: 277, url: ['https://media.invalid/kugua-flac.flac'],
      });
    }
    if (q === '320') {
      return reply({
        status: 1, std_hash: baseH, hash: hqH, fileName: 'True', extName: 'mp3',
        bitRate: 320000, timeLength: 277, url: ['https://media.invalid/kugua-320.mp3'],
      });
    }
    return reply({
      status: 1, std_hash: baseH, hash: baseH, fileName: '苦瓜', extName: 'mp3',
      bitRate: 128000, timeLength: 277, url: ['https://media.invalid/kugua-128.mp3'],
    });
  });
  routes.set('/v6/priv_url', reply({ status: 1, data: [] }));
  // FULL 模式已知 hqHash：直接通过双哈希 + 时长放行 320。
  const full320 = await playback.getAudioSource(fullSong, 'exhigh');
  assert.equal(full320.quality, 'exhigh');
  assert.equal(full320.url, 'https://media.invalid/kugua-320.mp3');
  // QUEUE 模式 V6 未佐证：绝不盲目放行脏文件名，安全回退到已确认的 128k。
  const queueFallback = await playback.getAudioSource(queueSong, 'exhigh');
  assert.equal(queueFallback.quality, 'standard');
  assert.equal(queueFallback.url, 'https://media.invalid/kugua-128.mp3');
  // QUEUE 模式请求 lossless：flac 与 320 均返回脏文件名，V6 仅佐证 320 时按档位晋升 320（不因 flac 先占槽而丢失）。
  routes.set('/v6/priv_url', reply({ status: 1, error_code: 0, data: [{
    hash: baseH, name: '陈奕迅 - 苦瓜', album_audio_id: 32057437, quality: '128',
    info: { bitrate: 128, extname: 'mp3', duration: 277864, tracker_status: 1, tracker_url: [] },
    relate_goods: [{
      hash: hqH, name: '陈奕迅 - 苦瓜', album_audio_id: 32057437, quality: '320',
      info: { bitrate: 320, extname: 'mp3', duration: 277864, tracker_status: 1, tracker_url: [] },
    }],
  }] }));
  const queueCorroborated320 = await playback.getAudioSource(queueSong, 'lossless');
  assert.equal(queueCorroborated320.quality, 'exhigh');
  assert.equal(queueCorroborated320.url, 'https://media.invalid/kugua-320.mp3');
  // V6 同时佐证 flac 与 320 时，由高到低优先晋升 flac。
  routes.set('/v6/priv_url', reply({ status: 1, error_code: 0, data: [{
    hash: baseH, name: '陈奕迅 - 苦瓜', album_audio_id: 32057437, quality: '128',
    info: { bitrate: 128, extname: 'mp3', duration: 277864, tracker_status: 1, tracker_url: [] },
    relate_goods: [
      { hash: hqH, name: '陈奕迅 - 苦瓜', album_audio_id: 32057437, quality: '320',
        info: { bitrate: 320, extname: 'mp3', duration: 277864, tracker_status: 1, tracker_url: [] } },
      { hash: sqH, name: '陈奕迅 - 苦瓜', album_audio_id: 32057437, quality: 'flac',
        info: { bitrate: 900, extname: 'flac', duration: 277864, tracker_status: 1, tracker_url: [] } },
    ],
  }] }));
  const queueCorroboratedFlac = await playback.getAudioSource(queueSong, 'lossless');
  assert.equal(queueCorroboratedFlac.quality, 'lossless');
  assert.equal(queueCorroboratedFlac.url, 'https://media.invalid/kugua-flac.flac');
  assert.equal(queueSong.data, null);
  // 录音 ID 冲突拦截：V5 脏候选带 album_audio_id=999 与 V6 佐证 recordingId=32057437 冲突，禁止晋升。
  routes.set('/v5/url', (sp) => {
    const q = sp.get('quality');
    if (q === '320') {
      return reply({
        status: 1, std_hash: baseH, hash: hqH, album_audio_id: 999, fileName: 'True', extName: 'mp3',
        bitRate: 320000, timeLength: 277, url: ['https://media.invalid/conflict-320.mp3'],
      });
    }
    return reply({
      status: 1, std_hash: baseH, hash: baseH, fileName: '苦瓜', extName: 'mp3',
      bitRate: 128000, timeLength: 277, url: ['https://media.invalid/kugua-128.mp3'],
    });
  });
  const conflictRes = await playback.getAudioSource(queueSong, 'exhigh');
  assert.equal(conflictRes.quality, 'standard');
  assert.equal(conflictRes.url, 'https://media.invalid/kugua-128.mp3');
}

// 3b. 队列别名 std_hash（如王力宏《花田错》data:null 请求 320k/128k/FLAC 时 V5 重定向至同录音别名 std_hash）：
//     曲名/时长一致且经 V6 relate_goods 同录音 recordingId + 哈希强核验后放行；异曲/异时长/异录音/未授权严拒。
{
  const origH = 'c'.repeat(32), alias128 = 'd'.repeat(32), alias320 = 'e'.repeat(32), aliasFlac = 'f'.repeat(32);
  const htQueue = { id: origH, sourceId: 'kugou', title: '花田错', artists: ['王力宏'], durationMs: 238000, data: null };
  routes.set('/v5/url', (sp) => {
    const q = sp.get('quality');
    if (q === 'flac') {
      return reply({
        status: 1, std_hash: alias128, hash: aliasFlac, fileName: '王力宏 - 花田错', extName: 'flac',
        bitRate: 920000, timeLength: 238, url: ['https://media.invalid/htc-flac.flac'],
      });
    }
    if (q === '320') {
      return reply({
        status: 1, std_hash: alias128, hash: alias320, fileName: '王力宏 - 花田错', extName: 'mp3',
        bitRate: 320000, timeLength: 238, url: ['https://media.invalid/htc-320.mp3'],
      });
    }
    return reply({
      status: 1, std_hash: alias128, hash: alias128, fileName: '王力宏 - 花田错', extName: 'mp3',
      bitRate: 128000, timeLength: 238, url: ['https://media.invalid/htc-128.mp3'],
    });
  });
  // V6 未佐证时，绝不放行任意别名 std_hash。
  routes.set('/v6/priv_url', reply({ status: 1, data: [] }));
  assert.equal((await playback.getAudioSource(htQueue, 'exhigh')).unavailable, true);
  assert.equal((await playback.getAudioSource(htQueue, 'standard')).unavailable, true);
  // V6 relate_goods 列出同录音 128/320/flac 哈希且 tracker_status=1 -> 全部档位精准通过二次核验。
  routes.set('/v6/priv_url', reply({ status: 1, error_code: 0, data: [{
    hash: origH, name: '王力宏 - 花田错', album_audio_id: 551122, quality: '128',
    info: { bitrate: 128, extname: 'mp3', duration: 238400, tracker_status: 1, tracker_url: [] },
    relate_goods: [
      { hash: alias128, name: '王力宏 - 花田错', album_audio_id: 551122, quality: '128',
        info: { bitrate: 128, extname: 'mp3', duration: 238400, tracker_status: 1, tracker_url: [], std_hash: alias128 } },
      { hash: alias320, name: '王力宏 - 花田错', album_audio_id: 551122, quality: '320',
        info: { bitrate: 320, extname: 'mp3', duration: 238400, tracker_status: 1, tracker_url: [] } },
      { hash: aliasFlac, name: '王力宏 - 花田错', album_audio_id: 551122, quality: 'flac',
        info: { bitrate: 920, extname: 'flac', duration: 238400, tracker_status: 1, tracker_url: [] } },
    ],
  }] }));
  const htcFlac = await playback.getAudioSource(htQueue, 'lossless');
  assert.equal(htcFlac.quality, 'lossless');
  assert.equal(htcFlac.url, 'https://media.invalid/htc-flac.flac');
  const htc320 = await playback.getAudioSource(htQueue, 'exhigh');
  assert.equal(htc320.quality, 'exhigh');
  assert.equal(htc320.url, 'https://media.invalid/htc-320.mp3');
  const htc128 = await playback.getAudioSource(htQueue, 'standard');
  assert.equal(htc128.quality, 'standard');
  assert.equal(htc128.url, 'https://media.invalid/htc-128.mp3');
  assert.equal(htQueue.data, null);
  // 别名通道严格负例：错曲名、异时长、异录音 ID、脏文件名均必须拒绝。
  for (const bad of [
    { fileName: '王力宏 - 唯一' },
    { timeLength: 140 },
    { album_audio_id: 999999 },
    { fileName: 'True' },
    { fileName: '王力宏 - 花田错 (Live)' },
  ]) {
    routes.set('/v5/url', reply({
      status: 1, std_hash: alias128, hash: alias320, fileName: '王力宏 - 花田错', extName: 'mp3',
      bitRate: 320000, timeLength: 238, url: ['https://media.invalid/htc-bad.mp3'], ...bad,
    }));
    assert.equal((await playback.getAudioSource(htQueue, 'exhigh')).unavailable, true, JSON.stringify(bad));
  }
}

// 4. 错误原因分层：限流 / 上游 5xx / 校验未命中 / V6 授权但暂无地址 绝不误报 vip_required；
//    非会员且 V6 返回 tracker_status:0（即便含 url）或非候选音效档不得压制真实 vip_required。
{
  const baseH = 'a'.repeat(32);
  const track = { id: baseH, sourceId: 'kugou', title: '分层测试', artists: ['甲'], durationMs: 200000 };
  routes.set('/app/i/getSongInfo.php', reply({ status: 0, privilege: 10 }));
  routes.set('/i/v2/', reply({ status: 0 }));
  // 限流 -> rate_limited
  routes.set('/v5/url', reply({ error_code: 20035 }, 200));
  routes.set('/v6/priv_url', reply({ status: 1, data: [] }));
  assert.equal((await playback.getAudioSource(track, 'standard')).reason, 'rate_limited');
  // V5/V6 均 503 但 H5 返回 privilege:10 -> network_error（不可误报 vip_required）
  routes.set('/v5/url', reply({}, 503));
  routes.set('/v6/priv_url', reply({}, 503));
  assert.equal((await playback.getAudioSource(track, 'standard')).reason, 'network_error');
  // V6 已授权（tracker_status=1）但暂无地址 -> unavailable（不可误报 vip_required）
  routes.set('/v5/url', reply({ status: 1 }));
  routes.set('/v6/priv_url', reply({ status: 1, error_code: 0, data: [{
    hash: baseH, name: '甲 - 分层测试', album_audio_id: 99, quality: '128',
    info: { bitrate: 128, extname: 'mp3', duration: 200000, tracker_status: 1, tracker_url: [] },
  }] }));
  assert.equal((await playback.getAudioSource(track, 'standard')).reason, 'unavailable');
  // 游客模式 + V6 返回 tracker_status:0 且含 URL / 非候选 quality:'high' -> 不得置 verificationRejected，准确报 vip_required。
  auth.logout();
  routes.set('/v6/priv_url', reply({ status: 1, error_code: 0, data: [{
    hash: baseH, name: '甲 - 分层测试', album_audio_id: 99, quality: '128',
    info: { bitrate: 128, extname: 'mp3', duration: 200000, tracker_status: 0, tracker_url: ['https://media.invalid/unauth.mp3'] },
    relate_goods: [
      { hash: '1'.repeat(32), name: '甲 - 分层测试', album_audio_id: 99, quality: '320',
        info: { bitrate: 320, extname: 'mp3', duration: 200000, tracker_status: 0, tracker_url: ['https://media.invalid/vip320.mp3'] } },
      { hash: '2'.repeat(32), name: '甲 - 分层测试', album_audio_id: 99, quality: 'high',
        info: { bitrate: 1500, extname: 'flac', duration: 200000, tracker_status: 1, tracker_url: ['https://media.invalid/viper.flac'] } },
    ],
  }] }));
  assert.equal((await playback.getAudioSource({ ...track, fee: 1 }, 'standard')).reason, 'vip_required');
  routes.set('/v6/priv_url', reply({ status: 1, data: [] }));
  assert.equal((await playback.getAudioSource(track, 'standard')).reason, 'vip_required');
}

// 5. 被动返回的 higher（192-299 kbps）补齐 qualityLabel「较高音质」，且不向可切换目录虚构 higher。
{
  auth.restoreSession(credentials);
  const baseH = 'b'.repeat(32);
  const track = { id: baseH, sourceId: 'kugou', title: '较高测试', artists: ['甲'], durationMs: 200000 };
  assert.deepEqual(Array.from(await playback.getTrackQualities(), (q) => q.id), ['lossless', 'exhigh', 'standard']);
  routes.set('/v5/url', reply({
    status: 1, std_hash: baseH, hash: baseH, fileName: '较高测试', extName: 'mp3',
    bitRate: 256000, timeLength: 200, url: ['https://media.invalid/higher-256.mp3'],
  }));
  routes.set('/v6/priv_url', reply({ status: 1, data: [] }));
  const higherHit = await playback.getAudioSource(track, 'standard');
  assert.equal(higherHit.quality, 'higher');
  assert.equal(higherHit.qualityLabel, '较高音质');
  assert.equal(higherHit.bitrate, 256000);
}

auth.logout();
assert.deepEqual(unexpected, []);
console.log('酷狗曲目标识、会员状态、授权播放、系统性校验与错误分层及非对齐分页离线验证通过');
