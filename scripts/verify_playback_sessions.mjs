// 用离线响应验证扫码授权、失效会话、试听识别和云端喜欢分页，禁止测试访问音频内容。

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function isHostAllowed(rawUrl, allowedHosts) {
  const host = new URL(rawUrl).hostname.toLowerCase();
  for (const pat of allowedHosts || []) {
    const p = String(pat || '').trim().toLowerCase();
    if (!p) continue;
    if (p === '*') return true;
    if (p.startsWith('*.')) {
      if (host.endsWith(p.slice(1)) || host === p.slice(2)) return true;
    } else if (host === p) {
      return true;
    }
  }
  return false;
}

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
  const qqManifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugins', 'qqmusic', 'plugin.json'), 'utf8'));
  assert.equal(isHostAllowed('https://ssl.ptlogin2.graph.qq.com/check_sig?pttype=1', qqManifest.hosts), true, 'ssl.ptlogin2.graph.qq.com 必须在 hosts 白名单内');
  assert.equal(isHostAllowed('https://ssl.ptlogin2.y.qq.com/check_sig?pttype=1', qqManifest.hosts), true, 'ssl.ptlogin2.y.qq.com 必须在 hosts 白名单内');

  let wxMusicuPayload = null;
  let wxReply = { req: { code: 0, data: { musicid: 123 } } };
  coda.net.fetch = async (url, options = {}) => {
    assert.equal(isHostAllowed(url, qqManifest.hosts), true, '请求超出白名单: ' + url);
    const u = new URL(url);
    if (u.pathname.endsWith('/qrconnect') && u.pathname.includes('/l/')) {
      return { text: async () => "wx_errcode=405;wx_code='demo';" };
    }
    if (u.pathname.endsWith('/qrconnect')) return { text: async () => '/connect/qrcode/demo"' };
    if (u.pathname.endsWith('/qrcode/demo')) return { bytes: async () => new Uint8Array([1]) };
    if (u.pathname === '/cgi-bin/musicu.fcg') {
      wxMusicuPayload = options.json;
      return response(wxReply);
    }
    throw new Error('微信扫码发生意外请求 ' + url);
  };
  await assert.rejects(() => auth.createQr('wx').then(({ key }) => auth.checkLogin(key)), /播放授权/);
  assert.equal(wxMusicuPayload.comm.tmeAppID, 'qqmusic');
  assert.equal(wxMusicuPayload.comm.tmeLoginType, '1');
  assert.equal(wxMusicuPayload.req.module, 'music.login.LoginServer');
  assert.equal(wxMusicuPayload.req.method, 'Login');
  assert.equal(wxMusicuPayload.req.param.code, 'demo');
  assert.equal(Object.hasOwn(wxMusicuPayload.req.param, 'tmeLoginType'), false);

  wxReply = {
    req: {
      code: 0,
      data: {
        musicid: 0,
        str_musicid: '987654321',
        musickey: 'W_X_demo_key',
        nick: '微信测试听友',
        logo: 'http://thirdwx.qlogo.cn/avatar.jpg',
      },
    },
  };
  const wxConfirmed = await auth.createQr('wx').then(({ key }) => auth.checkLogin(key));
  assert.equal(wxConfirmed.status, 'confirmed');
  assert.equal(wxConfirmed.nickname, '微信测试听友');
  assert.equal(wxConfirmed.avatarUrl, 'https://thirdwx.qlogo.cn/avatar.jpg');
  assert.match(wxConfirmed.credentials.cookie, /qqmusic_key=W_X_demo_key/);
  assert.match(wxConfirmed.credentials.cookie, /uin=987654321/);
  assert.match(wxConfirmed.credentials.cookie, /wxuin=987654321/);

  // QQ 扫码登录完整链路：验证 check_sig 跳转 ssl.ptlogin2.graph.qq.com 通过白名单并换取 qqmusic_key（含 str_musicid 回退），
  // 同时验证每跳、OAuth、musicu 与持久化凭据均严格按目标主机筛选 Cookie，禁止无关 host-only 或跨站 Cookie 泄漏。
  const qqCalls = [];
  const qqObservedCookies = {};
  coda.net.fetch = async (url, options = {}) => {
    assert.equal(isHostAllowed(url, qqManifest.hosts), true, 'QQ 扫码请求超出白名单: ' + url);
    const u = new URL(url);
    const key = u.hostname + u.pathname;
    qqCalls.push(key);
    qqObservedCookies[key] = options.headers && options.headers.Cookie ? options.headers.Cookie : '';
    if (u.hostname === 'xui.ptlogin2.qq.com' && u.pathname === '/cgi-bin/xlogin') {
      return { headers: new Headers(), setCookies: ['pt_login_sig=sig_demo; Domain=.ptlogin2.qq.com; Path=/', 'xui_host_secret=xui_only; Path=/'] };
    }
    if (u.hostname === 'ssl.ptlogin2.qq.com' && u.pathname === '/ptqrshow') {
      return { headers: new Headers(), setCookies: ['qrsig=qrsig_demo; Path=/', 'ptqr_host_secret=ptqr_only; Path=/'], bytes: async () => new Uint8Array([2]) };
    }
    if (u.hostname === 'ssl.ptlogin2.qq.com' && u.pathname === '/ptqrlogin') {
      return {
        headers: new Headers(),
        setCookies: ['ptlogin_host_secret=ptlogin_only; Path=/'],
        text: async () => "ptuiCB('0','0','https://ssl.ptlogin2.graph.qq.com/check_sig?pttype=1','0','登录成功！','QQ测试听友')",
      };
    }
    if (u.hostname === 'ssl.ptlogin2.graph.qq.com' && u.pathname === '/check_sig') {
      return {
        headers: new Headers({ location: 'https://graph.qq.com/oauth2.0/login_jump' }),
        setCookies: ['p_skey=pskey_demo; Domain=graph.qq.com; Path=/', 'host_only_tok=secret_host_only; Path=/', 'p_uin=o00123456; Domain=.qq.com; Path=/'],
      };
    }
    if (u.hostname === 'graph.qq.com' && u.pathname === '/oauth2.0/login_jump') {
      return { headers: new Headers(), setCookies: ['graph_host_secret=graph_only; Path=/'] };
    }
    if (u.hostname === 'graph.qq.com' && u.pathname === '/oauth2.0/authorize') {
      assert.match(options.headers.Cookie, /p_skey=pskey_demo/);
      assert.doesNotMatch(options.headers.Cookie, /qrsig=|pt_login_sig=|xui_host_secret=|ptqr_host_secret=|ptlogin_host_secret=|host_only_tok=/);
      return {
        headers: new Headers({ location: 'https://y.qq.com/portal/wx_redirect.html?code=qq_auth_code_123' }),
        setCookies: ['auth_host_secret=auth_only; Path=/'],
      };
    }
    if (u.hostname === 'u.y.qq.com' && u.pathname === '/cgi-bin/musicu.fcg') {
      assert.equal(options.json.req.module, 'QQConnectLogin.LoginServer');
      assert.equal(options.json.req.method, 'QQLogin');
      assert.equal(options.json.req.param.code, 'qq_auth_code_123');
      assert.doesNotMatch(options.headers.Cookie || '', /qrsig=|pt_login_sig=|p_skey=|xui_host_secret=|ptqr_host_secret=|ptlogin_host_secret=|host_only_tok=|graph_host_secret=|auth_host_secret=/);
      return response({ req: { code: 0, data: { musicid: 0, str_musicid: '123456', musickey: 'Q_H_L_demo_key' } } });
    }
    throw new Error('QQ 扫码发生意外请求 ' + url);
  };
  const qqConfirmed = await auth.createQr('qq').then(({ key }) => auth.checkLogin(key));
  assert.equal(qqConfirmed.status, 'confirmed');
  assert.equal(qqConfirmed.nickname, 'QQ测试听友');
  assert.match(qqConfirmed.credentials.cookie, /qqmusic_key=Q_H_L_demo_key/);
  assert.match(qqConfirmed.credentials.cookie, /uin=123456/);
  assert.doesNotMatch(qqConfirmed.credentials.cookie, /qrsig=|pt_login_sig=|p_skey=|xui_host_secret=|ptqr_host_secret=|ptlogin_host_secret=|host_only_tok=|graph_host_secret=|auth_host_secret=/);
  assert.ok(qqCalls.includes('ssl.ptlogin2.graph.qq.com/check_sig'));
  // ptlogin2.qq.com 与 xui.ptlogin2.qq.com 的 host-only 凭据不得跨主机转发
  assert.doesNotMatch(qqObservedCookies['ssl.ptlogin2.qq.com/ptqrshow'], /xui_host_secret=/);
  assert.equal(qqObservedCookies['ssl.ptlogin2.graph.qq.com/check_sig'], '');
  assert.match(qqObservedCookies['graph.qq.com/oauth2.0/login_jump'], /p_skey=pskey_demo/);
  assert.doesNotMatch(qqObservedCookies['graph.qq.com/oauth2.0/login_jump'], /host_only_tok=|qrsig=|pt_login_sig=|xui_host_secret=|ptqr_host_secret=|ptlogin_host_secret=/);

  // 本机 QQ 快捷登录隔离回归：验证 clientkey/pt_local_tk 仅发送给 ssl.ptlogin2.qq.com/jump，不泄漏至后续跳转、OAuth、musicu 与持久化凭据。
  const quickObserved = {};
  coda.net.fetch = async (url, options = {}) => {
    const u = new URL(url);
    const key = u.hostname + u.pathname;
    quickObserved[key] = options.headers && options.headers.Cookie ? options.headers.Cookie : '';
    if (u.hostname === 'xui.ptlogin2.qq.com' && u.pathname === '/cgi-bin/xlogin') {
      return { headers: new Headers(), setCookies: ['pt_local_tk=local_tk_demo; Domain=.ptlogin2.qq.com; Path=/', 'xui_quick_only=secret_xui; Path=/'] };
    }
    if (u.hostname === 'localhost.ptlogin2.qq.com' && u.pathname === '/pt_get_uins') {
      return { headers: new Headers(), setCookies: [], text: async () => 'ptui_getuins_CB([{"uin":"654321","nickname":"本机听友"}])' };
    }
    if (u.hostname === 'localhost.ptlogin2.qq.com' && u.pathname === '/pt_get_st') {
      return { headers: new Headers(), setCookies: ['clientkey=clientkey_secret_demo; Path=/'] };
    }
    if (u.hostname === 'ssl.ptlogin2.qq.com' && u.pathname === '/jump') {
      assert.match(options.headers.Cookie, /clientkey=clientkey_secret_demo/);
      assert.match(options.headers.Cookie, /pt_local_tk=local_tk_demo/);
      assert.doesNotMatch(options.headers.Cookie, /xui_quick_only=/);
      return {
        headers: new Headers({ location: 'https://ssl.ptlogin2.graph.qq.com/check_sig?pttype=1' }),
        setCookies: ['jump_host_secret=jump_only; Path=/'],
      };
    }
    if (u.hostname === 'ssl.ptlogin2.graph.qq.com' && u.pathname === '/check_sig') {
      return {
        headers: new Headers({ location: 'https://graph.qq.com/oauth2.0/login_jump' }),
        setCookies: ['p_skey=quick_pskey; Domain=graph.qq.com; Path=/', 'checksig_host_secret=checksig_only; Path=/', 'p_uin=o00654321; Domain=.qq.com; Path=/'],
      };
    }
    if (u.hostname === 'graph.qq.com' && u.pathname === '/oauth2.0/login_jump') {
      return { headers: new Headers(), setCookies: ['jump_graph_only=g_only; Path=/'] };
    }
    if (u.hostname === 'graph.qq.com' && u.pathname === '/oauth2.0/authorize') {
      return {
        headers: new Headers({ location: 'https://y.qq.com/portal/wx_redirect.html?code=quick_code_789' }),
        setCookies: [],
      };
    }
    if (u.hostname === 'u.y.qq.com' && u.pathname === '/cgi-bin/musicu.fcg') {
      return response({ req: { code: 0, data: { musicid: 654321, musickey: 'Q_H_L_quick_key' } } });
    }
    throw new Error('本机快捷登录发生意外请求 ' + url);
  };
  const detected = await auth.detectLocalAccounts();
  assert.equal(detected.accounts.length, 1);
  const quickConfirmed = await auth.localQuickLogin({ uin: '654321', sessionToken: detected.sessionToken });
  assert.equal(quickConfirmed.ok, true);
  assert.equal(quickConfirmed.nickname, '本机听友');
  assert.match(quickConfirmed.credentials.cookie, /qqmusic_key=Q_H_L_quick_key/);
  assert.match(quickConfirmed.credentials.cookie, /uin=654321/);
  assert.equal(quickObserved['ssl.ptlogin2.graph.qq.com/check_sig'], '');
  assert.doesNotMatch(quickObserved['graph.qq.com/oauth2.0/authorize'], /clientkey=|pt_local_tk=|xui_quick_only=|jump_host_secret=|checksig_host_secret=/);
  assert.doesNotMatch(quickObserved['u.y.qq.com/cgi-bin/musicu.fcg'], /clientkey=|pt_local_tk=|quick_pskey|p_skey=|xui_quick_only=|jump_host_secret=|checksig_host_secret=|jump_graph_only=/);
  assert.doesNotMatch(quickConfirmed.credentials.cookie, /clientkey=|pt_local_tk=|quick_pskey|p_skey=|xui_quick_only=|jump_host_secret=|checksig_host_secret=|jump_graph_only=/);

  // 安全回归 1：ptqrlogin 返回明文 http:// 回调地址时必须直接拒绝，禁止发起请求或发送 Cookie。
  const runUnsafeQqRedirectCase = async ({ checkSigUrl, redirectLoc, authorizeLoc, expectedErr }) => {
    const visited = [];
    coda.net.fetch = async (url) => {
      visited.push(url);
      const u = new URL(url);
      if (u.protocol !== 'https:') throw new Error('不应请求明文 HTTP 地址: ' + url);
      if (u.hostname === 'xui.ptlogin2.qq.com' && u.pathname === '/cgi-bin/xlogin') {
        return { headers: new Headers(), setCookies: ['pt_login_sig=sig_sec; Path=/'] };
      }
      if (u.hostname === 'ssl.ptlogin2.qq.com' && u.pathname === '/ptqrshow') {
        return { headers: new Headers(), setCookies: ['qrsig=qrsig_sec; Path=/'], bytes: async () => new Uint8Array([3]) };
      }
      if (u.hostname === 'ssl.ptlogin2.qq.com' && u.pathname === '/ptqrlogin') {
        return {
          headers: new Headers(),
          setCookies: [],
          text: async () => "ptuiCB('0','0','" + checkSigUrl + "','0','登录成功！','安全测试')",
        };
      }
      if (u.hostname === 'ssl.ptlogin2.graph.qq.com' && u.pathname === '/check_sig') {
        return {
          headers: new Headers({ location: redirectLoc }),
          setCookies: ['p_skey=secret_pskey; Domain=graph.qq.com; Path=/'],
        };
      }
      if (u.hostname === 'graph.qq.com' && u.pathname === '/oauth2.0/login_jump') {
        return { headers: new Headers(), setCookies: [] };
      }
      if (u.hostname === 'graph.qq.com' && u.pathname === '/oauth2.0/authorize') {
        return {
          headers: new Headers({ location: authorizeLoc }),
          setCookies: [],
        };
      }
      throw new Error('不应向不可信目标发起请求: ' + url);
    };
    await assert.rejects(() => auth.createQr('qq').then(({ key }) => auth.checkLogin(key)), expectedErr);
    return visited;
  };

  let visited = await runUnsafeQqRedirectCase({
    checkSigUrl: 'http://ssl.ptlogin2.graph.qq.com/check_sig?pttype=1',
    redirectLoc: '',
    authorizeLoc: '',
    expectedErr: /HTTPS/,
  });
  assert.ok(visited.every((u) => u.startsWith('https://')));

  // 安全回归 2：check_sig 重定向降级为明文 http:// 时必须拒绝，不向 http:// 转发 Cookie。
  visited = await runUnsafeQqRedirectCase({
    checkSigUrl: 'https://ssl.ptlogin2.graph.qq.com/check_sig?pttype=1',
    redirectLoc: 'http://graph.qq.com/oauth2.0/login_jump',
    authorizeLoc: '',
    expectedErr: /HTTPS/,
  });
  assert.ok(visited.every((u) => u.startsWith('https://')));

  // 安全回归 3：重定向到非白名单外部域或未授权子域（即使匹配通配符）时必须拒绝，不转发任何 Cookie。
  visited = await runUnsafeQqRedirectCase({
    checkSigUrl: 'https://ssl.ptlogin2.graph.qq.com/check_sig?pttype=1',
    redirectLoc: 'https://evil.example.com/steal',
    authorizeLoc: '',
    expectedErr: /受信任域名/,
  });
  assert.ok(!visited.some((u) => u.includes('evil.example.com')));

  visited = await runUnsafeQqRedirectCase({
    checkSigUrl: 'https://ssl.ptlogin2.graph.qq.com/check_sig?pttype=1',
    redirectLoc: 'https://evil.ptlogin2.graph.qq.com/steal',
    authorizeLoc: '',
    expectedErr: /受信任域名/,
  });
  assert.ok(!visited.some((u) => u.includes('evil.ptlogin2.graph.qq.com')));

  // 安全回归 4：OAuth authorize 返回明文 http:// 或不可信回调域时必须拒绝。
  await runUnsafeQqRedirectCase({
    checkSigUrl: 'https://ssl.ptlogin2.graph.qq.com/check_sig?pttype=1',
    redirectLoc: 'https://graph.qq.com/oauth2.0/login_jump',
    authorizeLoc: 'http://y.qq.com/portal/wx_redirect.html?code=downgraded',
    expectedErr: /HTTPS/,
  });
  await runUnsafeQqRedirectCase({
    checkSigUrl: 'https://ssl.ptlogin2.graph.qq.com/check_sig?pttype=1',
    redirectLoc: 'https://graph.qq.com/oauth2.0/login_jump',
    authorizeLoc: 'https://evil.example.com/wx_redirect.html?code=stolen',
    expectedErr: /受信任域名/,
  });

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
