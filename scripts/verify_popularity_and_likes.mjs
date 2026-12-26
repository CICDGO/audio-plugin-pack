// 离线验证单曲 popularity 透传、likedAt 时间戳、library@1.setLiked 云端写回与 Apple Music CN 专辑回退。

import assert from 'node:assert/strict';

const plain = (value) => JSON.parse(JSON.stringify(value));

function rawRes(bodyText, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(),
    setCookies: [],
    async json() { return JSON.parse(bodyText); },
    async text() { return bodyText; },
    async bytes() { return new Uint8Array(Buffer.from(bodyText, 'utf8')); },
  };
}

function jsonRes(data, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(),
    setCookies: [],
    async json() { return data; },
    async text() { return JSON.stringify(data); },
    async bytes() { return new Uint8Array(Buffer.from(JSON.stringify(data), 'utf8')); },
  };
}

export async function verifyPopularityAndLikes(id, createRuntime) {
  if (id === 'netease') {
    const { coda, registered } = createRuntime();
    const caps = registered.get('netease').capabilities;
    const calls = [];
    coda.net.fetch = async (input, options = {}) => {
      const url = new URL(input);
      calls.push({ path: url.pathname, method: options.method || 'GET', form: options.form });
      if (url.pathname === '/api/v1/artist/songs') {
        return jsonRes({
          songs: [
            { id: 101, name: '高热曲', popularity: 120, ar: [{ id: 1, name: '甲' }], al: { id: 2, name: '专' } },
            { id: 102, name: '低热曲', pop: -5, ar: [{ id: 1, name: '甲' }], al: { id: 2, name: '专' } },
            { id: 103, name: '无热度曲', ar: [{ id: 1, name: '甲' }], al: { id: 2, name: '专' } },
          ],
          total: 3,
          more: false,
        });
      }
      if (url.pathname === '/eapi/radio/like') {
        const plain = coda.crypto.aes.decrypt(options.form.params, 'e82ckenh8dichen8', { mode: 'ecb', padding: true });
        const payload = JSON.parse(plain.split('-36cd479b6b5-')[1]);
        calls[calls.length - 1].eapiPayload = payload;
        return jsonRes({ code: 200 });
      }
      throw new Error('未预期的网易云请求 ' + url.pathname);
    };

    const page = await caps['catalog@1'].getArtistSongs({ id: '6452' }, 0, 10);
    assert.equal(page.items[0].popularity, 100);
    assert.equal(page.items[1].popularity, 0);
    assert.equal(page.items[2].popularity, undefined);
    assert.equal(Object.hasOwn(page.items[2], 'popularity'), false);

    // 未登录必须拒绝写回
    await assert.rejects(() => caps['library@1'].setLiked({ id: '101' }, true), /登录/);

    caps['auth@1'].restoreSession({ cookie: 'MUSIC_U=offline_token; __csrf=testcsrf' });
    const likeRes = await caps['library@1'].setLiked({ id: '101' }, true);
    assert.deepEqual(plain(likeRes), { ok: true, liked: true });
    assert.equal(calls.at(-1).eapiPayload.trackId, '101');
    assert.equal(calls.at(-1).eapiPayload.like, true);
    assert.equal(JSON.parse(calls.at(-1).eapiPayload.header).__csrf, 'testcsrf');

    const unlikeRes = await caps['library@1'].setLiked({ id: '101' }, false);
    assert.deepEqual(plain(unlikeRes), { ok: true, liked: false });
    assert.equal(calls.at(-1).eapiPayload.like, false);
    return;
  }

  if (id === 'qqmusic') {
    const { coda, registered } = createRuntime();
    const caps = registered.get('qqmusic').capabilities;
    const reqs = [];
    let writeReply = () => jsonRes({ code: 0, req: { code: 0 } });
    coda.net.fetch = async (input, options = {}) => {
      const url = new URL(input);
      assert.equal(url.pathname, '/cgi-bin/musicu.fcg');
      reqs.push(options.json);
      const req = options.json && options.json.req;
      if (req && req.method === 'get_song_detail_yqq') {
        return jsonRes({ code: 0, req: { code: 0, data: { track_info: { id: 97773 } } } });
      }
      if (req && req.module === 'music.musicasset.PlaylistDetailWrite') {
        return writeReply();
      }
      if (req && req.method === 'uniform_get_Dissinfo') {
        return jsonRes({
          code: 0,
          req: {
            code: 0,
            data: {
              dirinfo: { title: '我喜欢', songnum: 1 },
              songlist: [{ mid: '001abc', id: 97773, title: '晴天', add_time: 1740000123, time_public: '2003-07-31' }],
            },
          },
        });
      }
      throw new Error('未预期的 QQ 音乐请求 ' + JSON.stringify(options.json));
    };

    await assert.rejects(() => caps['library@1'].setLiked({ id: '001abc' }, true), /登录/);
    caps['auth@1'].restoreSession({ cookie: 'uin=12345; qqmusic_key=Q_H_L_mock; p_skey=mock_pskey' });

    const page = await caps['library@1'].getLikedSongsPage(0, 20);
    assert.equal(page.items[0].likedAt, 1740000123000);
    assert.equal(page.items[0].popularity, undefined);

    const liked = await caps['library@1'].setLiked({ id: '001abc' }, true);
    assert.deepEqual(plain(liked), { ok: true, liked: true });
    assert.equal(reqs.at(-1).req.method, 'AddSonglist');
    assert.equal(reqs.at(-1).req.param.dirId, 201);
    assert.deepEqual(plain(reqs.at(-1).req.param.v_songInfo), [{ songType: 0, songId: 97773 }]);

    const unliked = await caps['library@1'].setLiked({ id: '001abc', data: { songId: '97773' } }, false);
    assert.deepEqual(plain(unliked), { ok: true, liked: false });
    assert.equal(reqs.at(-1).req.method, 'DelSonglist');

    writeReply = () => jsonRes({ code: 0, req: { code: 1000 } });
    await assert.rejects(() => caps['library@1'].setLiked({ id: '001abc', data: { songId: '97773' } }, true), /失效/);

    writeReply = () => jsonRes({ code: 0, req: { code: 104400 } });
    await assert.rejects(() => caps['library@1'].setLiked({ id: '001abc', data: { songId: '97773' } }, true), /104400/);

    writeReply = () => jsonRes({ code: -1, req: { code: 0 } });
    await assert.rejects(() => caps['library@1'].setLiked({ id: '001abc', data: { songId: '97773' } }, true), /-1/);

    writeReply = () => rawRes('', 200);
    await assert.rejects(() => caps['library@1'].setLiked({ id: '001abc', data: { songId: '97773' } }, true), /响应为空或格式无效/);

    writeReply = () => jsonRes(null, 200);
    await assert.rejects(() => caps['library@1'].setLiked({ id: '001abc', data: { songId: '97773' } }, true), /响应为空或格式无效/);

    writeReply = () => jsonRes([], 200);
    await assert.rejects(() => caps['library@1'].setLiked({ id: '001abc', data: { songId: '97773' } }, true), /响应为空或格式无效/);

    writeReply = () => jsonRes({ code: null, req: { code: 0 } });
    await assert.rejects(() => caps['library@1'].setLiked({ id: '001abc', data: { songId: '97773' } }, true), /缺少有效状态码/);

    writeReply = () => jsonRes({ code: 0, req: { code: null } });
    await assert.rejects(() => caps['library@1'].setLiked({ id: '001abc', data: { songId: '97773' } }, true), /缺少有效状态码/);

    writeReply = () => jsonRes({ code: 0 });
    await assert.rejects(() => caps['library@1'].setLiked({ id: '001abc', data: { songId: '97773' } }, true), /缺少有效状态码/);

    writeReply = () => jsonRes({ code: '0', req: { code: '0' } });
    await assert.rejects(() => caps['library@1'].setLiked({ id: '001abc', data: { songId: '97773' } }, true), /缺少有效状态码/);

    writeReply = () => jsonRes({ code: 0, req: { code: 0 } }, 502);
    await assert.rejects(() => caps['library@1'].setLiked({ id: '001abc', data: { songId: '97773' } }, true), /HTTP 502/);
    return;
  }

  if (id === 'kugou') {
    const { coda, registered } = createRuntime();
    const caps = registered.get('kugou').capabilities;
    const calls = [];
    coda.net.fetch = async (input, options = {}) => {
      const url = new URL(input);
      calls.push({ path: url.pathname, body: options.body ? JSON.parse(options.body) : null, headers: options.headers });
      if (url.pathname === '/v7/get_all_list') {
        return jsonRes({
          status: 1,
          data: { info: [{ global_collection_id: 'collection_fav', listid: 2, name: '我喜欢', count: 1, source: 1 }] },
        });
      }
      if (url.pathname === '/pubsongs/v2/get_other_list_file_nofilt') {
        return jsonRes({
          status: 1,
          data: {
            total: 1,
            songs: [{ hash: 'AABBCC', filename: '周杰伦 - 晴天', addtime: 1740000456, fileid: 888999, timelen: 269000 }],
          },
        });
      }
      if (url.pathname === '/cloudlist.service/v6/add_song') {
        return jsonRes({ status: 1, error_code: 0 });
      }
      if (url.pathname === '/v4/delete_songs') {
        return jsonRes({ status: 1, error_code: 0 });
      }
      throw new Error('未预期的酷狗请求 ' + url.pathname);
    };

    await assert.rejects(() => caps['library@1'].setLiked({ id: 'aabbcc' }, true), /登录/);
    caps['auth@1'].restoreSession({ cookie: 'userid=10086; token=kg_tok; coda_kg_appid=1005' });

    const page = await caps['library@1'].getLikedSongsPage(0, 50, true);
    assert.equal(page.items.length, 1);
    assert.equal(page.items[0].likedAt, 1740000456000);
    assert.equal(page.items[0].data.fileId, '888999');

    const addRes = await caps['library@1'].setLiked({ id: 'DDEEFF', title: '夜曲', artists: ['周杰伦'], durationMs: 226000 }, true);
    assert.deepEqual(plain(addRes), { ok: true, liked: true });
    assert.equal(calls.at(-1).path, '/cloudlist.service/v6/add_song');
    assert.equal(calls.at(-1).body.listid, 2);
    assert.equal(calls.at(-1).body.data[0].hash, 'ddeeff');

    // 取消喜欢时即使入参不带 fileId，也能自动查歌单解析 fileid 并调用 delete_songs
    const delRes = await caps['library@1'].setLiked({ id: 'aabbcc' }, false);
    assert.deepEqual(plain(delRes), { ok: true, liked: false });
    assert.equal(calls.at(-1).path, '/v4/delete_songs');
    assert.equal(calls.at(-1).body.listid, 2);
    assert.deepEqual(plain(calls.at(-1).body.data), [{ fileid: 888999 }]);
    assert.equal(calls.at(-1).headers['x-router'], 'cloudlist.service.kugou.com');
    return;
  }

  if (id === 'itunes') {
    const { coda, registered } = createRuntime();
    const caps = registered.get('itunes').capabilities;
    coda.storage.set('amp_dev_token', 'header.payload.' + 's'.repeat(80));
    coda.storage.set('amp_dev_token_at', Date.now());
    const calls = [];
    coda.net.fetch = async (input, options = {}) => {
      const url = new URL(input);
      calls.push({ host: url.hostname, path: url.pathname, search: url.search, method: options.method || 'GET', json: options.json });
      if (url.hostname === 'itunes.apple.com' && url.search.includes('country=HK')) {
        return jsonRes({ resultCount: 0, results: [] });
      }
      if (url.hostname === 'amp-api.music.apple.com' && url.pathname === '/v1/catalog/cn/albums/536161722') {
        return jsonRes({
          data: [{
            id: '536161722',
            attributes: {
              name: '八度空间',
              artistName: '周杰伦',
              releaseDate: '2002-07-18',
              copyright: '℗ 2002 JVR',
              artwork: { url: 'https://is1-ssl.mzstatic.com/demo/{w}x{h}bb.{f}' },
            },
            relationships: {
              artists: { data: [{ id: '300117743' }] },
              tracks: {
                data: [{
                  id: '536162077',
                  attributes: {
                    name: '半兽人',
                    artistName: '周杰伦',
                    albumName: '八度空间',
                    durationInMillis: 245400,
                    previews: [{ url: 'https://audio-ssl.itunes.apple.com/preview.m4a' }],
                  },
                }],
              },
            },
          }],
        });
      }
      if (url.pathname === '/v1/me/library/songs') {
        return jsonRes({
          data: [{
            id: 'i.abc123',
            attributes: {
              name: '半兽人',
              artistName: '周杰伦',
              albumName: '八度空间',
              durationInMillis: 245400,
              dateAdded: '2025-03-01T12:00:00Z',
              playParams: { catalogId: '536162077' },
            },
          }],
        });
      }
      if (url.pathname === '/v1/me/ratings/songs/536162077') {
        if (options.method === 'PUT') return jsonRes({ data: [{ attributes: { value: 1 } }] }, 200);
        if (options.method === 'DELETE') return { ok: true, status: 204, headers: new Headers(), setCookies: [] };
      }
      throw new Error('未预期的 Apple Music 请求 ' + url.href);
    };

    // 游客模式下 CN 榜单专辑 536161722 应从 HK 空结果自动回退到 AMP CN 并拿到完整曲目
    const album = await caps['catalog@1'].getAlbumDetail({ id: '536161722' });
    assert.ok(album);
    assert.equal(album.title, '八度空间');
    assert.equal(album.artistId, '300117743');
    assert.equal(album.songs.length, 1);
    assert.equal(album.songs[0].id, '536162077');

    // 未登录拒绝写回
    await assert.rejects(() => caps['library@1'].setLiked({ id: '536162077' }, true), /授权/);

    caps['auth@1'].restoreSession({ cookie: 'media-user-token=offline_mut_token_1234567890' });
    const likedSongs = await caps['library@1'].getLikedSongs();
    assert.equal(likedSongs[0].likedAt, Date.parse('2025-03-01T12:00:00Z'));

    const putRes = await caps['library@1'].setLiked({ id: '536162077' }, true);
    assert.deepEqual(plain(putRes), { ok: true, liked: true });
    assert.equal(calls.at(-1).method, 'PUT');
    assert.deepEqual(plain(calls.at(-1).json), { type: 'ratings', attributes: { value: 1 } });

    const delRes = await caps['library@1'].setLiked({ id: '536162077' }, false);
    assert.deepEqual(plain(delRes), { ok: true, liked: false });
    assert.equal(calls.at(-1).method, 'DELETE');
    return;
  }

  if (id === 'kuwo') {
    const { coda, registered } = createRuntime();
    const caps = registered.get('kuwo').capabilities;
    coda.net.fetch = async (input) => {
      const url = new URL(input);
      if (url.hostname === 'kbangserver.kuwo.cn') {
        return jsonRes({
          musiclist: [
            { id: '228908', name: '晴天', artist: '周杰伦', score100: '82', duration: '269' },
            { id: '228909', name: '无分曲', artist: '周杰伦', score100: '0', duration: '200' },
          ],
        });
      }
      return jsonRes({ data: { data: [] } });
    };
    const rec = await caps['recommendations@1'].getRecommendations();
    assert.equal(rec.songs[0].popularity, 82);
    assert.equal(rec.songs[1].popularity, undefined);
    return;
  }

  if (id === 'bilibili') {
    const { coda, registered } = createRuntime();
    const caps = registered.get('bilibili').capabilities;
    const calls = [];
    let dealReply = () => jsonRes({ code: 0 });
    coda.net.fetch = async (input, options = {}) => {
      const url = new URL(input);
      calls.push({ path: url.pathname, form: options.form });
      if (url.pathname === '/x/v3/fav/resource/list') {
        return jsonRes({
          code: 0,
          data: {
            info: { title: '默认收藏夹' },
            medias: [{ bvid: 'BV1xx', id: 123456, title: '测试歌曲', fav_time: 1740000789, duration: 180, upper: { mid: 9, name: 'UP' } }],
          },
        });
      }
      if (url.pathname === '/x/web-interface/nav') return jsonRes({ code: 0, data: { mid: 9, isLogin: true, uname: 'UP' } });
      if (url.pathname === '/x/v3/fav/folder/created/list-all') return jsonRes({ code: 0, data: { list: [{ id: 555, title: '默认收藏夹' }] } });
      if (url.pathname === '/x/v3/fav/folder/collected/list') return jsonRes({ code: 0, data: { list: [] } });
      if (url.pathname === '/x/v3/fav/resource/deal') return dealReply();
      throw new Error('未预期的 B 站请求 ' + url.pathname);
    };
    const det = await caps['catalog@1'].getPlaylistDetail('555');
    assert.equal(det.tracks[0].likedAt, 1740000789000);
    await assert.rejects(() => caps['library@1'].setLiked({ id: 'BV1xx', data: { aid: 123456 } }, true), /登录/);
    caps['auth@1'].restoreSession({ cookie: 'SESSDATA=abc; bili_jct=csrf_token' });
    assert.deepEqual(plain(await caps['library@1'].setLiked({ id: 'BV1xx', data: { aid: 123456 } }, true)), { ok: true, liked: true });
    assert.equal(calls.at(-1).form.add_media_ids, '555');
    assert.equal(calls.at(-1).form.csrf, 'csrf_token');
    assert.deepEqual(plain(await caps['library@1'].setLiked({ id: 'BV1xx', data: { aid: 123456 } }, false)), { ok: true, liked: false });
    assert.equal(calls.at(-1).form.del_media_ids, '555');

    dealReply = () => rawRes('', 200);
    await assert.rejects(() => caps['library@1'].setLiked({ id: 'BV1xx', data: { aid: 123456 } }, true), /响应为空或格式无效/);

    dealReply = () => jsonRes(null, 200);
    await assert.rejects(() => caps['library@1'].setLiked({ id: 'BV1xx', data: { aid: 123456 } }, true), /响应为空或格式无效/);

    dealReply = () => jsonRes([], 200);
    await assert.rejects(() => caps['library@1'].setLiked({ id: 'BV1xx', data: { aid: 123456 } }, true), /响应为空或格式无效/);

    dealReply = () => jsonRes({ code: null });
    await assert.rejects(() => caps['library@1'].setLiked({ id: 'BV1xx', data: { aid: 123456 } }, true), /缺少有效状态码/);

    dealReply = () => jsonRes({});
    await assert.rejects(() => caps['library@1'].setLiked({ id: 'BV1xx', data: { aid: 123456 } }, true), /缺少有效状态码/);

    dealReply = () => jsonRes({ code: '0' });
    await assert.rejects(() => caps['library@1'].setLiked({ id: 'BV1xx', data: { aid: 123456 } }, true), /缺少有效状态码/);

    dealReply = () => jsonRes({ code: 0 }, 500);
    await assert.rejects(() => caps['library@1'].setLiked({ id: 'BV1xx', data: { aid: 123456 } }, true), /HTTP 500/);

    dealReply = () => jsonRes({ code: -111, message: 'csrf 校验失败' });
    await assert.rejects(() => caps['library@1'].setLiked({ id: 'BV1xx', data: { aid: 123456 } }, true), /CSRF/);

    dealReply = () => jsonRes({ code: 11007, message: '已收藏' });
    await assert.rejects(() => caps['library@1'].setLiked({ id: 'BV1xx', data: { aid: 123456 } }, true), /11007/);
  }
}
