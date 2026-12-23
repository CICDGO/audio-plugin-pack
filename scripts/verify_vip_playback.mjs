// 离线验证酷狗（/v5/url + /v6/priv_url）与 QQ 音乐（UrlGetVkey + 兜底）的官方已登录 VIP 音频解析参数、签名与回退策略。

import assert from 'node:assert/strict';
import crypto from 'node:crypto';

const KG_ANDROID_SALT = 'OIlwieks28dk2k092lksi2UIkp';
const KG_KEY_SALT = '57ae12eb6890223e355ccfcb74edf70d';
const KG_PRIV_KEY_SALT = '185672dd44712f60bb1736df5a377e82';

function md5Hex(text) {
  return crypto.createHash('md5').update(text, 'utf8').digest('hex');
}

function verifyKugouAndroidSignature(urlObj, bodyStr = '') {
  const entries = [];
  let actualSig = '';
  for (const [k, v] of urlObj.searchParams.entries()) {
    if (k === 'signature') actualSig = v;
    else entries.push([k, v]);
  }
  entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const raw = KG_ANDROID_SALT + entries.map(([k, v]) => `${k}=${v}`).join('') + bodyStr + KG_ANDROID_SALT;
  assert.equal(actualSig, md5Hex(raw), `酷狗 Android 签名不匹配: ${urlObj.pathname}`);
}

async function verifyKugouVipPlayback(loadPlugin) {
  // 1. 已登录 VIP：/v5/url 命中无损直链，验证参数与签名
  {
    const { coda, registered } = loadPlugin();
    const caps = registered.get('kugou').capabilities;
    const calls = [];
    coda.net.fetch = async (rawUrl, opts = {}) => {
      const u = new URL(rawUrl);
      calls.push({ url: u, opts });
      if (u.pathname === '/v5/url') {
        verifyKugouAndroidSignature(u);
        assert.equal(opts.headers['x-router'], 'trackercdn.kugou.com');
        assert.equal(u.searchParams.get('appid'), '1005');
        assert.equal(u.searchParams.get('userid'), '880011');
        assert.equal(u.searchParams.get('token'), 'kg_token_demo');
        assert.equal(u.searchParams.get('hash'), 'sqhash001');
        assert.equal(u.searchParams.get('quality'), 'flac');
        assert.equal(u.searchParams.get('album_audio_id'), '998877');
        const expectedKey = md5Hex(`sqhash001${KG_KEY_SALT}1005${u.searchParams.get('mid')}880011`);
        assert.equal(u.searchParams.get('key'), expectedKey);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            status: 1,
            url: ['https://fs.open.kugou.com/full_lossless.flac'],
            bitRate: 960,
            timeLength: 245,
            extName: 'flac',
            is_free_part: 0,
          }),
        };
      }
      throw new Error('未预期的酷狗请求: ' + rawUrl);
    };

    caps['auth@1'].restoreSession({ cookie: 'userid=880011; token=kg_token_demo; dfid=dfid12345678901234567890' });
    const res = await caps['playback.audio@1'].getAudioSource({
      id: 'BASEHASH001',
      albumId: '12345',
      durationMs: 245000,
      data: { albumAudioId: '998877', hqHash: 'HQHASH001', sqHash: 'SQHASH001' },
    }, 'lossless');
    assert.equal(res.url, 'https://fs.open.kugou.com/full_lossless.flac');
    assert.equal(res.quality, 'lossless');
    assert.equal(res.isTrial, false);
    assert.equal(calls.length, 1);
  }

  // 2. 已登录 VIP：/v5/url 仅返回试听片段 -> 自动查询 VIP 信息并切到 /v6/priv_url 拿完整流
  {
    const { coda, registered } = loadPlugin();
    const caps = registered.get('kugou').capabilities;
    const seenPaths = [];
    coda.net.fetch = async (rawUrl, opts = {}) => {
      const u = new URL(rawUrl);
      seenPaths.push(u.pathname);
      if (u.pathname === '/v5/url') {
        verifyKugouAndroidSignature(u);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            status: 1,
            url: ['https://fs.open.kugou.com/trial_60s.mp3'],
            bitRate: 128,
            timeLength: 60,
            is_free_part: 1,
          }),
        };
      }
      if (u.pathname === '/v1/get_union_vip') {
        verifyKugouAndroidSignature(u);
        assert.equal(u.hostname, 'kugouvip.kugou.com');
        return {
          ok: true,
          status: 200,
          json: async () => ({
            status: 1,
            data: { is_vip: 1, vip_type: 6, vip_token: 'svip_tok_xyz' },
          }),
        };
      }
      if (u.pathname === '/v6/priv_url') {
        assert.equal(opts.method, 'POST');
        assert.equal(opts.headers['x-router'], 'tracker.kugou.com');
        verifyKugouAndroidSignature(u, opts.body);
        const body = JSON.parse(opts.body);
        assert.equal(body.userid, '880011');
        assert.equal(body.token, 'kg_token_demo');
        assert.equal(body.vip, 6);
        assert.equal(body.tracker_param.viptoken, 'svip_tok_xyz');
        assert.equal(body.resource.album_audio_id, 556677);
        const expectedPrivKey = md5Hex(`${body.resource.hash}${KG_PRIV_KEY_SALT}1005${u.searchParams.get('mid')}880011`);
        assert.equal(body.tracker_param.key, expectedPrivKey);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            status: 1,
            data: [
              {
                info: {
                  tracker_url: ['https://fs.open.kugou.com/full_320.mp3'],
                  bitrate: 320,
                  duration: 238000,
                  extname: 'mp3',
                },
              },
            ],
          }),
        };
      }
      throw new Error('未预期的酷狗回退请求: ' + rawUrl);
    };

    caps['auth@1'].restoreSession({ cookie: 'userid=880011; token=kg_token_demo' });
    const res = await caps['playback.audio@1'].getAudioSource({
      id: 'JAYCHOUHASH01',
      durationMs: 238000,
      data: { albumAudioId: '556677' },
    }, 'exhigh');
    assert.equal(res.url, 'https://fs.open.kugou.com/full_320.mp3');
    assert.equal(res.quality, 'exhigh');
    assert.equal(res.isTrial, false);
    assert.ok(seenPaths.includes('/v5/url'));
    assert.ok(seenPaths.includes('/v1/get_union_vip'));
    assert.ok(seenPaths.includes('/v6/priv_url'));

    // 复用 VIP 缓存检查 getMembership()
    const membership = await caps['auth@1'].getMembership();
    assert.equal(membership.isVip, true);
    assert.equal(membership.label, '酷狗 SVIP');
    assert.equal(seenPaths.filter((p) => p === '/v1/get_union_vip').length, 1);
  }

  // 3. 未登录游客：不请求 /v5/url 和 /v6/priv_url，直接走公开 H5 兜底
  {
    const { coda, registered } = loadPlugin();
    const caps = registered.get('kugou').capabilities;
    const paths = [];
    coda.net.fetch = async (rawUrl) => {
      const u = new URL(rawUrl);
      paths.push(u.pathname);
      if (u.pathname === '/app/i/getSongInfo.php') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            url: 'https://fs.open.kugou.com/free_song.mp3',
            bitRate: 128,
            timeLength: 210,
            is_free_part: 0,
          }),
        };
      }
      throw new Error('游客模式不应请求鉴权网关: ' + rawUrl);
    };
    const res = await caps['playback.audio@1'].getAudioSource({ id: 'FREEHASH', durationMs: 210000 });
    assert.equal(res.url, 'https://fs.open.kugou.com/free_song.mp3');
    assert.equal(res.isTrial, false);
    assert.deepEqual(paths, ['/app/i/getSongInfo.php']);
  }
}

async function verifyQqMusicVipPlayback(loadPlugin) {
  // 1. 已登录 QQ VIP：校验 comm.authst/qq/tmeLoginType，跳过加密格式与试听片段，选取未加密完整直链
  {
    const { coda, registered } = loadPlugin();
    const caps = registered.get('qqmusic').capabilities;
    let capturedPayload = null;
    coda.net.fetch = async (rawUrl, opts = {}) => {
      if (rawUrl.includes('musicu.fcg')) {
        capturedPayload = opts.json;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            // req_0 (FLAC) 返回带 ekey 的加密流 -> 必须跳过，严禁 DRM 解密
            req_0: { data: { sip: ['https://isure.stream.qqmusic.qq.com/'], midurlinfo: [{ purl: 'F000MID.mflac?vkey=enc', ekey: 'blocked_drm_key' }] } },
            // req_1 (MP3 320) 返回完整未加密直链 -> 应命中
            req_1: { data: { sip: ['http://isure.stream.qqmusic.qq.com/'], midurlinfo: [{ purl: 'M800REALMEDIA.mp3?vkey=ok320' }] } },
            req_2: { data: { sip: ['https://isure.stream.qqmusic.qq.com/'], midurlinfo: [{ purl: 'RS02_trial.mp3?vkey=trial' }] } },
          }),
        };
      }
      throw new Error('未预期的 QQ 请求: ' + rawUrl);
    };

    caps['auth@1'].restoreSession({ cookie: 'uin=10001; qqmusic_key=Q_H_L_vipkey123; tmeLoginType=2' });
    const res = await caps['playback.audio@1'].getAudioSource({
      id: '001SongMid',
      data: { mediaMid: '001MediaMid' },
    }, 'lossless');
    assert.equal(capturedPayload.comm.ct, 19);
    assert.equal(capturedPayload.comm.qq, '10001');
    assert.equal(capturedPayload.comm.authst, 'Q_H_L_vipkey123');
    assert.equal(capturedPayload.comm.tmeLoginType, '2');
    assert.equal(capturedPayload.req_0.module, 'music.vkey.GetVkey');
    assert.equal(capturedPayload.req_0.method, 'UrlGetVkey');
    assert.equal(capturedPayload.req_0.param.filename[0], 'F000001MediaMid.flac');
    assert.equal(capturedPayload.req_1.param.filename[0], 'M800001MediaMid.mp3');
    assert.equal(res.url, 'https://isure.stream.qqmusic.qq.com/M800REALMEDIA.mp3?vkey=ok320');
    assert.equal(res.quality, 'exhigh');
    assert.equal(res.isTrial, false);
  }

  // 2. 微信扫码登录 + mediaMid 与 songmid 不同：首轮空 -> 懒查 get_song_detail_yqq 补 media_mid -> 二次命中
  {
    const { coda, registered } = loadPlugin();
    const caps = registered.get('qqmusic').capabilities;
    const calls = [];
    coda.net.fetch = async (rawUrl, opts = {}) => {
      calls.push(opts.json);
      const body = opts.json || {};
      if (body.req && body.req.method === 'get_song_detail_yqq') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            req: { data: { track_info: { file: { media_mid: '009RealMediaMid' } } } },
          }),
        };
      }
      if (body.req_0 && body.req_0.method === 'UrlGetVkey') {
        assert.equal(body.comm.tmeLoginType, '1');
        assert.equal(body.comm.authst, 'W_X_vipkey999');
        const fname = body.req_0.param.filename[0];
        if (fname.includes('009RealMediaMid')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              req_0: { data: { sip: ['https://ws.stream.qqmusic.qq.com/'], midurlinfo: [{ purl: 'M800009RealMediaMid.mp3?vkey=wxok' }] } },
            }),
          };
        }
        return { ok: true, status: 200, json: async () => ({ req_0: { data: { midurlinfo: [{ purl: '' }] } } }) };
      }
      throw new Error('未预期的 QQ 二次请求');
    };

    caps['auth@1'].restoreSession({ cookie: 'wxuin=20002; qm_keyst=W_X_vipkey999' });
    const res = await caps['playback.audio@1'].getAudioSource({ id: '009SongMid' }, 'exhigh');
    assert.equal(calls.length, 3);
    assert.equal(res.url, 'https://ws.stream.qqmusic.qq.com/M800009RealMediaMid.mp3?vkey=wxok');
    assert.equal(res.isTrial, false);
  }

  // 3. UrlGetVkey 仅返回试听或空 -> 平滑回退到 CgiGetVkey（同样携带 authst），且游客不传 authst
  {
    const { coda, registered } = loadPlugin();
    const caps = registered.get('qqmusic').capabilities;
    const seenMethods = [];
    coda.net.fetch = async (_rawUrl, opts = {}) => {
      const body = opts.json || {};
      if (body.req_0) {
        seenMethods.push(body.req_0.method);
        assert.equal(body.comm.authst, undefined);
        assert.equal(body.req_0.param.filename[0], 'M500007Guest.mp3');
        return { ok: true, status: 200, json: async () => ({ req_0: { data: { midurlinfo: [{ purl: '' }] } } }) };
      }
      if (body.req && body.req.method === 'get_song_detail_yqq') {
        seenMethods.push('get_song_detail_yqq');
        return { ok: true, status: 200, json: async () => ({ req: { data: { track_info: { file: { media_mid: '007Guest' } } } } }) };
      }
      if (body.req && body.req.method === 'CgiGetVkey') {
        seenMethods.push('CgiGetVkey');
        return {
          ok: true,
          status: 200,
          json: async () => ({
            req: { data: { sip: ['https://ws.stream.qqmusic.qq.com/'], midurlinfo: [{ purl: 'C400007Guest.m4a?vkey=guest' }] } },
          }),
        };
      }
      throw new Error('未预期的 QQ 游客兜底请求');
    };

    const res = await caps['playback.audio@1'].getAudioSource({ id: '007Guest' }, 'lossless');
    assert.deepEqual(seenMethods, ['UrlGetVkey', 'get_song_detail_yqq', 'CgiGetVkey']);
    assert.equal(res.url, 'https://ws.stream.qqmusic.qq.com/C400007Guest.m4a?vkey=guest');
    assert.equal(res.isTrial, false);
  }
}

async function verifyMiguVipPlayback(loadPlugin) {
  // 1. 已登录 VIP：无损档位被拒绝时自动降级 HQ，且透传 Cookie、channel、aversionid 与 token
  {
    const { coda, registered } = loadPlugin();
    const caps = registered.get('migu').capabilities;
    const seenTones = [];
    coda.net.fetch = async (rawUrl, opts = {}) => {
      const u = new URL(rawUrl);
      if (u.pathname.includes('resourceinfo.do')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ resource: [{ contentId: '600902000006889366', copyrightId: '60054701923' }] }),
        };
      }
      if (u.pathname.includes('listen-url/v2.4')) {
        assert.equal(opts.headers.channel, '014000D');
        assert.equal(opts.headers.aversionid, 'migu_av_01');
        assert.equal(opts.headers.token, 'migu_tok_01');
        assert.ok(opts.headers.Cookie.includes('migu_music_uid=9001'));
        const tone = u.searchParams.get('toneFlag');
        seenTones.push(tone);
        if (tone === 'SQ') {
          assert.equal(u.searchParams.get('resourceType'), 'E');
          return { ok: true, status: 200, json: async () => ({ code: '000000', data: { cannotCode: '440022' } }) };
        }
        if (tone === 'HQ') {
          assert.equal(u.searchParams.get('resourceType'), '2');
          return {
            ok: true,
            status: 200,
            json: async () => ({
              code: '000000',
              data: {
                url: 'https://freetyst.nf.migu.cn/full_hq.mp3',
                audioFormatType: 'HQ',
                auditionsLength: 0,
                song: { duration: 270 },
              },
            }),
          };
        }
      }
      throw new Error('未预期的咪咕请求: ' + rawUrl);
    };

    caps['auth@1'].restoreSession({ cookie: 'migu_music_uid=9001; migu_music_token=migu_tok_01; aversionid=migu_av_01; migu_music_vip=1' });
    const res = await caps['playback.audio@1'].getAudioSource({ id: '60054701923', durationMs: 270000 }, 'lossless');
    assert.deepEqual(seenTones, ['SQ', 'HQ']);
    assert.equal(res.url, 'https://freetyst.nf.migu.cn/full_hq.mp3');
    assert.equal(res.quality, 'exhigh');
    assert.equal(res.isTrial, false);
    const membership = caps['auth@1'].getMembership();
    assert.equal(membership.isVip, true);
  }

  // 2. 游客模式：直接请求 PQ 并准确识别试听片段
  {
    const { coda, registered } = loadPlugin();
    const caps = registered.get('migu').capabilities;
    const seenTones = [];
    coda.net.fetch = async (rawUrl) => {
      const u = new URL(rawUrl);
      if (u.pathname.includes('listen-url/v2.4')) {
        seenTones.push(u.searchParams.get('toneFlag'));
        return {
          ok: true,
          status: 200,
          json: async () => ({
            code: '000000',
            data: {
              url: 'https://freetyst.nf.migu.cn/trial_pq.mp3',
              audioFormatType: 'PQ',
              auditionsLength: 60,
              auditionsTooltips: '会员歌曲试听中，开会员畅享完整版',
              song: { duration: 270 },
            },
          }),
        };
      }
      throw new Error('未预期的咪咕游客请求: ' + rawUrl);
    };

    const res = await caps['playback.audio@1'].getAudioSource({
      id: '60054701923',
      durationMs: 270000,
      data: { contentId: '600902000006889366', copyrightId: '60054701923' },
    }, 'lossless');
    assert.deepEqual(seenTones, ['PQ']);
    assert.equal(res.url, 'https://freetyst.nf.migu.cn/trial_pq.mp3');
    assert.equal(res.isTrial, true);
  }
}

export async function verifyVipPlayback(id, loadPlugin) {
  if (id === 'kugou') await verifyKugouVipPlayback(loadPlugin);
  if (id === 'qqmusic') await verifyQqMusicVipPlayback(loadPlugin);
  if (id === 'migu') await verifyMiguVipPlayback(loadPlugin);
}
