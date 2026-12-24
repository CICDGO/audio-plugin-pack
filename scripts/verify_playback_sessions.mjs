// 用离线响应验证扫码授权、失效会话、试听识别和云端喜欢分页，禁止测试访问音频内容。

import assert from 'node:assert/strict';

const response = (data) => ({ ok: true, status: 200, json: async () => data });
const song = { id: 'mock', durationMs: 223000, data: { albumAudioId: '9007199254740993' } };

async function verifyKugouSession({ coda, registered }) {
  const caps = registered.get('kugou').capabilities;
  const auth = caps['auth@1'];
  const playback = caps['playback.audio@1'];
  let qr;
  let complete = false;
  const requests = [];
  coda.net.fetch = async (url) => {
    const { pathname, searchParams } = new URL(url);
    requests.push(pathname);
    switch (pathname) {
      case '/risk/v1/r_register_dev':
        return response({ data: { dfid: 'registered-device' } });
      case '/v2/qrcode':
        qr = searchParams;
        return response({ data: { qrcode: 'sample' } });
      case '/v2/get_userinfo_qrcode':
        assert.equal(searchParams.get('mid'), qr.get('mid'));
        assert.equal(searchParams.get('uuid'), qr.get('uuid'));
        assert.equal(searchParams.get('dfid'), 'registered-device');
        assert.equal(searchParams.get('appid'), new URL(qr.get('qrcode_txt')).searchParams.get('appid'));
        return response({ data: { status: 4, userid: 123, token: complete ? 'authorized' : '' } });
      default:
        throw new Error('扫码发生意外请求');
    }
  };
  await assert.rejects(() => auth.createQr().then(({ key }) => auth.checkLogin(key)), /授权/);
  complete = true;
  const result = await auth.checkLogin((await auth.createQr()).key);
  assert.equal(result.status, 'confirmed');
  assert.match(result.credentials.cookie, /dfid=registered-device/);
  assert.match(result.credentials.cookie, /KUGOU_API_MID=[0-9]+;/);
  auth.logout();
  auth.restoreSession(result.credentials);

  for (const error of [{ error_code: 20018 }, { errcode: 20017 }]) {
    requests.length = 0;
    let publicHeaders;
    let query;
    coda.net.fetch = async (url, options) => {
      const { pathname, searchParams } = new URL(url);
      requests.push(pathname);
      if (pathname === '/v5/url') {
        query = searchParams;
        return response(error);
      }
      publicHeaders = options.headers;
      return response({ url: 'https://media.invalid/yp/p_0_60/demo.mp3', timeLength: 223 });
    };
    const denied = await playback.getAudioSource(song, 'lossless');
    assert.equal(denied.reason, 'login_required');
    assert.ok(!denied.url);
    assert.equal(query.get('mid'), qr.get('mid'));
    assert.equal(query.get('dfid'), 'registered-device');
    assert.equal(query.get('album_audio_id'), song.data.albumAudioId);
    assert.equal(publicHeaders.Cookie, undefined);
    assert.deepEqual(requests, ['/v5/url', '/app/i/getSongInfo.php']);
  }

  auth.restoreSession({ cookie: 'userid=1; token=test; vip_type=6; vip_token=stale' });
  let body;
  coda.net.fetch = async (url, options) => {
    const { pathname } = new URL(url);
    if (pathname === '/v1/get_union_vip') return response({ data: { is_vip: 0, vip_type: 6 } });
    if (pathname === '/v6/priv_url') {
      body = JSON.parse(options.body);
      return response({ data: [{ info: { tracker_url: ['http://media.invalid/yp/p_0_60/demo.mp3'] } }] });
    }
    return response({});
  };
  const clip = await playback.getAudioSource(song, 'standard');
  assert.equal(clip.isTrial, true);
  assert.equal(clip.url, 'http://media.invalid/yp/p_0_60/demo.mp3');
  assert.equal(body.resource.album_audio_id, song.data.albumAudioId);
  assert.equal(body.vip, 0);
  assert.equal(body.tracker_param.priv_vip_type, '0');
  assert.equal(body.tracker_param.viptoken, '');
  assert.equal(await auth.getMembership(), null);

  auth.logout();
  coda.net.fetch = async () => { throw new Error('离线'); };
  assert.equal((await playback.getAudioSource(song)).reason, 'network_error');
}

async function verifyKugouLibrary({ coda, registered }) {
  const caps = registered.get('kugou').capabilities;
  const { getUserLibrary } = caps['library@1'];
  const pages = [];
  let repeat = false;
  coda.net.fetch = async (url) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname === '/v7/get_all_list') {
      return response({ data: { info: [
        { global_collection_id: 'collection_a', name: '喜欢的歌单', source: 2, count: 1 },
        { global_collection_id: 'collection_b', name: '我喜欢', count: 207 },
      ] } });
    }
    const offset = Number(searchParams.get('begin_idx'));
    pages.push([searchParams.get('global_collection_id'), offset]);
    const songs = Array.from({ length: Math.min(207 - offset, 100) }, (_, i) => ({
      hash: 'song' + ((repeat ? 0 : offset) + i), filename: '测试曲目',
    }));
    return response({ data: { total: 207, songs } });
  };
  caps['auth@1'].restoreSession({ cookie: 'userid=1; token=offline' });
  const library = await getUserLibrary();
  assert.equal(library.likedSongs.length, 207);
  assert.equal(library.likedSongs.at(-1).id, 'song206');
  assert.deepEqual(pages, [0, 100, 200].map((i) => ['collection_b', i]));
  repeat = true;
  pages.length = 0;
  const detail = await caps['catalog@1'].getPlaylistDetail(library.playlists[1]);
  assert.equal(detail.tracks.length, 100);
  assert.equal(detail.trackCount, 207);
  assert.equal(pages.length, 2);
}

async function verifyQqSession({ coda, registered }) {
  const caps = registered.get('qqmusic').capabilities;
  const auth = caps['auth@1'];
  const { getAudioSource } = caps['playback.audio@1'];
  coda.net.fetch = async (url) => {
    const path = new URL(url).pathname;
    if (path.endsWith('/qrconnect') && path.includes('/l/')) {
      return { text: async () => "wx_errcode=405;wx_code='demo';" };
    }
    if (path.endsWith('/qrconnect')) return { text: async () => '/connect/qrcode/demo"' };
    if (path.endsWith('/qrcode/demo')) return { bytes: async () => new Uint8Array([1]) };
    return response({ req: { data: { musicid: 123 } } });
  };
  await assert.rejects(() => auth.createQr('wx').then(({ key }) => auth.checkLogin(key)), /播放授权/);
  auth.restoreSession({ cookie: 'uin=123; p_skey=profile-only' });
  const flags = [];
  coda.net.fetch = async (_url, options) => {
    const request = options.json.req_0 || options.json.req;
    if (request.param.loginflag != null) flags.push(request.param.loginflag);
    return response({});
  };
  assert.equal((await getAudioSource(song)).reason, 'login_required');
  assert.deepEqual(flags, [0, 0]);

  auth.restoreSession({ cookie: 'uin=123; qqmusic_key=authorized' });
  assert.equal((await getAudioSource(song)).reason, 'unavailable');
  coda.net.fetch = async () => response({ req_0: { data: { midurlinfo: [{ purl: 'test.mflac', ekey: 'drm' }] } } });
  const protectedResult = await getAudioSource(song);
  assert.equal(protectedResult.reason, 'drm_protected');
  assert.ok(!protectedResult.url);
  coda.net.fetch = async () => { throw new Error('离线'); };
  assert.equal((await getAudioSource(song)).reason, 'network_error');
}

export async function verifyPlaybackSessions(id, load) {
  if (id === 'kugou') {
    await verifyKugouSession(load());
    await verifyKugouLibrary(load());
  }
  if (id === 'qqmusic') await verifyQqSession(load());
}
