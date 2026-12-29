// 用本地响应核对红心歌单识别、长歌单缺失详情补齐、顺序与部分请求失败。

import assert from 'node:assert/strict';

export async function verifyNeteaseLibrary({ coda, registered }) {
  const caps = registered.get('netease').capabilities;
  const { getUserPlaylists, getUserLibrary, getLikedSongs, getLikedSongsPage } = caps['library@1'];
  const { getPlaylistDetail } = caps['catalog@1'];
  const ids = Array.from({ length: 506 }, (_, i) => 9000 - i);
  const atFor = (id) => 1740000000000 + id * 1000;
  const song = (id) => ({ id, name: '模拟曲目' + id, pop: id % 101 });
  const liked = { id: 7, name: '红心', specialType: 5, trackCount: ids.length };
  const ordinary = { id: 8, name: '普通自建歌单' };
  let playlists = [{ ...liked, id: 9, subscribed: true }, ordinary, liked];
  let v6Playlist = {
    trackCount: ids.length,
    tracks: ids.slice(0, 10).map(song),
    trackIds: ids.map((id) => ({ id, at: atFor(id) })),
  };
  let rejectV6 = false;
  let rejectBatch = false;
  const calls = [];
  const batches = [];
  let active = 0;
  let peak = 0;
  const respond = (data) => ({ ok: true, status: 200, json: async () => data });
  coda.net.fetch = async (input, options) => {
    const url = new URL(input);
    calls.push(url.pathname);
    switch (url.pathname) {
      case '/api/nuser/account/get':
        return respond({ profile: { userId: 1 } });
      case '/api/user/playlist':
        return respond({ playlist: playlists });
      case '/api/playlist/detail':
        assert.equal(url.searchParams.get('id'), '7');
        return respond({ result: { trackCount: ids.length, tracks: ids.slice(0, 10).map(song) } });
      case '/api/v6/playlist/detail':
        assert.equal(options.form.id, '7');
        if (rejectV6) throw new Error('模拟 v6 不可用');
        return respond({ playlist: v6Playlist });
      case '/api/v3/song/detail': {
        const batch = JSON.parse(options.form.c).map((entry) => entry.id);
        assert.deepEqual(batch, JSON.parse(options.form.ids));
        batches.push(batch);
        peak = Math.max(peak, ++active);
        await Promise.resolve();
        active--;
        if (rejectBatch && batch.includes(ids[10])) throw new Error('模拟批次超时');
        return respond({ songs: batch.reverse().map(song) });
      }
      default:
        throw new Error('意外请求 ' + url.pathname);
    }
  };
  await caps['auth@1'].restoreSession({ cookie: 'MUSIC_U=offline' });
  const summary = await getUserPlaylists();
  assert.equal(calls.length, 2);
  assert.equal(summary.find((pl) => pl.isLikedPlaylist).id, '7');
  const full = await getUserLibrary();
  assert.deepEqual(Array.from(full.likedSongs, (track) => Number(track.id)), ids);
  assert.equal(full.likedSongs[0].likedAt, atFor(ids[0]));
  assert.equal(full.likedSongs.at(-1).likedAt, atFor(ids.at(-1)));
  assert.equal(full.likedSongs[0].popularity, ids[0] % 101);
  assert.equal(peak, 2);
  assert.deepEqual(batches.map((page) => page.length), [200, 200, 96]);
  assert.deepEqual(batches.flat().sort((a, b) => b - a), ids.slice(10));

  const page0 = await getLikedSongsPage(0, 12, true);
  assert.equal(page0.items.length, 12);
  assert.equal(page0.items[0].likedAt, atFor(ids[0]));
  assert.equal(page0.items[11].likedAt, atFor(ids[11]));

  rejectBatch = true;
  const partial = await getPlaylistDetail('7');
  assert.equal(partial.trackCount, 506);
  assert.deepEqual(Array.from(partial.tracks, (track) => Number(track.id)), [...ids.slice(0, 10), ...ids.slice(210)]);
  rejectBatch = false;

  v6Playlist = { trackCount: ids.length, tracks: ids.map(song), trackIds: ids.map((id) => ({ id, at: atFor(id) })) };
  playlists = [{ id: 7, name: '测试听友喜欢的音乐' }];
  calls.length = 0;
  const likedAll = await getLikedSongs();
  assert.equal(likedAll.length, 506);
  assert.equal(likedAll[0].likedAt, atFor(ids[0]));
  assert.equal(calls.length, 3, '完整响应无需补查');
  const detail = await getPlaylistDetail({ id: '7' });
  assert.equal(detail.songs.length, 506);
  assert.equal(detail.tracks.at(-1).id, String(ids.at(-1)));
  assert.equal(detail.tracks.at(-1).likedAt, atFor(ids.at(-1)));

  rejectV6 = true;
  const fallbackDetail = await getPlaylistDetail({ id: '7' });
  assert.equal(fallbackDetail.tracks.length, 10, 'v6 失败时应回退旧版歌单详情');
  rejectV6 = false;

  playlists = [ordinary];
  calls.length = 0;
  assert.equal((await getLikedSongs()).length, 0, '普通歌单不应被导入红心');
  assert.equal(calls.length, 2);

  const playback = caps['playback.audio@1'];
  const track = { id: '7', durationMs: 257000 };
  let privilege = { id: 7, playMaxBrLevel: 'higher', plLevel: 'standard' };
  const formats = [];
  coda.net.fetch = async (input, options) => {
    const url = new URL(input);
    if (url.pathname === '/api/v3/song/detail') {
      assert.equal(options.form.ids, '[7]');
      return respond({ privileges: [{ id: 1, st: -1 }, privilege] });
    }
    if (url.pathname.startsWith('/eapi/')) {
      formats.push('retry');
      throw new Error('补查离线，须保留首轮整曲');
    }
    formats.push(options.form.encodeType);
    return respond({ data: [{ br: 192000, url: 'https://audio.invalid/demo', time: 257000 }] });
  };
  let tiers = await playback.getTrackQualities(track);
  assert.deepEqual(Array.from(tiers, (t) => t.id), ['higher', 'standard']);
  assert.equal(tiers[0].selectable, false);
  assert.equal(tiers[1].selectable, true);
  privilege = { id: 7, playMaxBrLevel: 'jymaster', plLevel: 'exhigh' };
  tiers = await playback.getTrackQualities(track);
  assert.equal(tiers.length, 6);
  assert.deepEqual(Array.from(tiers.filter((t) => t.available), (t) => t.id), ['exhigh', 'higher', 'standard']);
  privilege = { id: 7, st: -1, plLevel: 'none' };
  assert.ok((await playback.getTrackQualities(track)).every((t) => !t.selectable));
  const audio = await playback.getAudioSource(track, 'lossless');
  assert.equal(audio.quality, 'higher');
  await playback.getAudioSource(track, 'standard');
  assert.deepEqual(formats, ['flac', 'retry', 'mp3']);
}
