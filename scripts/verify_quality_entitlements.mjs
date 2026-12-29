// 只用合成响应核对账号权益、播放凭据与档位补查，不读取真实 Cookie 或音频。
import assert from 'node:assert/strict';

const reply = (data, status = 200) => ({
  ok: status === 200, status, json: async () => data, text: async () => JSON.stringify(data),
});
const audio = (bitrate) => ({ url: 'https://media.invalid/' + bitrate, duration: 215, bitrate });
const song = { id: 'BASE', durationMs: 215000, data: { sqHash: 'SQ', hqHash: 'HQ' } };
const vkey = (purl, extra = {}) => ({ data: { midurlinfo: [{ purl, ...extra }] } });

async function kugou({ auth, playback, coda }) {
  const creds = { cookie: 'KugooID=123; t=fixture' };
  assert.equal(await auth.validate({ cookie: 'userid=123; vip_type=6' }), false);
  assert.equal(await auth.validate(creds), true);
  assert.equal(auth.restoreSession(creds), true);
  let member = { busiVip: [{ isVip: true, vipType: 6, vipToken: 'current' }] };
  let target = 960;
  const calls = [];
  const bodies = [];
  coda.net.fetch = async (url, opts) => {
    const u = new URL(url);
    if (u.pathname === '/v1/get_union_vip') return reply({ data: member });
    if (u.pathname === '/v5/url') {
      calls.push('v5:' + u.searchParams.get('quality'));
      return reply(audio(128));
    }
    if (u.pathname === '/v6/priv_url') {
      const body = JSON.parse(opts.body);
      bodies.push(body);
      calls.push('v6:' + body.resource.hash);
      if (body.resource.hash !== 'base') return reply({ data: [{ info: audio(128) }] });
      if (target === 401) return reply({}, 401);
      return reply({ data: [{ info: { ...audio(target), extName: target === 610 ? 'flac' : 'mp3' } }] });
    }
    calls.push(u.pathname);
    return reply({ status: 0 });
  };
  assert.equal((await auth.getProfile()).isVip, true);
  assert.equal((await auth.getMembership()).isVip, true);
  for (const [quality, bitrate, hash, type] of [['lossless', 960, 'sq', 'flac'], ['exhigh', 320, 'hq', '320']]) {
    target = bitrate;
    calls.length = 0;
    const result = await playback.getAudioSource(song, quality);
    assert.equal(result.quality, quality);
    assert.equal(result.isTrial, false);
    assert.deepEqual(calls, ['v5:' + type, 'v6:' + hash, 'v6:base']);
    assert.equal(bodies.at(-1).tracker_param.viptoken, 'current');
    assert.equal(bodies.at(-1).token, 'fixture');
    assert.equal(bodies.at(-1).userid, '123');
  }
  target = 610;
  assert.equal((await playback.getAudioSource(song, 'lossless')).quality, 'lossless');
  target = 401;
  assert.equal((await playback.getAudioSource(song, 'lossless')).reason, 'login_required');
  auth.restoreSession({ cookie: 'userid=321; token=basic; vip_type=6; vip_token=stale' });
  member = { is_vip: 0, vip_type: 6, busi_vip: [{ is_vip: 1 }] };
  assert.equal((await auth.getProfile()).isVip, false);
  assert.equal(await auth.getMembership(), null);
  calls.length = 0;
  assert.equal((await playback.getAudioSource(song, 'lossless')).quality, 'standard');
  assert.deepEqual(calls, ['v5:128']);
}

async function qqmusic({ auth, playback, coda }) {
  const creds = { cookie: 'uin=123; qm_keyst=fixture' };
  assert.equal(await auth.validate({ cookie: 'uin=123; p_skey=profile' }), false);
  assert.equal(await auth.validate(creds), true);
  assert.equal(auth.restoreSession(creds), true);
  let creator = { musicid: '123', isVip: true };
  let trackInfo = { id: 7, mid: 'BASE', file: { media_mid: 'REAL' } };
  let status = 200;
  let second;
  let first = { req_0: vkey('M500BASE.mp3') };
  const calls = [];
  coda.net.fetch = async (url, opts) => {
    if (url.includes('fcg_get_profile_homepage')) return reply({ code: 0, data: { creator } }, status);
    if (opts.json.req?.method === 'get_song_detail_yqq') {
      calls.push(['detail', opts.headers.Cookie]);
      return reply({ req: { data: { track_info: trackInfo } } });
    }
    const file = opts.json.req_0?.param.filename[0] || 'legacy';
    calls.push([file, opts.json.comm.authst, opts.headers.Cookie]);
    return reply(file.includes('REAL') ? second : first, status);
  };
  assert.equal((await auth.getProfile()).isVip, true);
  assert.equal((await auth.getMembership()).isVip, true);
  for (const [quality, prefix, ext] of [['lossless', 'F000', '.flac'], ['exhigh', 'M800', '.mp3']]) {
    calls.length = 0;
    second = { req_0: vkey(prefix + 'REAL' + ext, { songmid: 'BASE' }) };
    const result = await playback.getAudioSource(song, quality);
    assert.equal(result.quality, quality);
    assert.equal(result.isTrial, false);
    assert.deepEqual(calls, [
      [prefix + 'BASE' + ext, 'fixture', creds.cookie], ['detail', creds.cookie], [prefix + 'REAL' + ext, 'fixture', creds.cookie],
    ]);
  }
  first = { req_1: vkey('M800BASE.mp3') };
  const original = { ...song, data: { songId: '7' } };
  const expectFirst = async () => {
    const hit = await playback.getAudioSource(original, 'lossless');
    assert.match(hit.url, /M800BASE\.mp3$/);
    assert.equal(hit.quality, 'exhigh');
    assert.equal(hit.bitrate, 320000);
  };
  const good = { songmid: 'BASE', mediaMid: 'REAL', songid: '7' };
  second = { req_0: vkey('F000REAL.flac', good) };
  assert.equal((await playback.getAudioSource(original, 'lossless')).quality, 'lossless');
  const correctDetail = trackInfo;
  for (const mismatch of [{ id: 8 }, { id: undefined }, { mid: 'OTHER' }, { mid: undefined },
    { songmid: 'OTHER' }, { media_mid: 'OTHER' }]) {
    trackInfo = { ...correctDetail, ...mismatch };
    await expectFirst();
  }
  trackInfo = correctDetail;
  // 各码率字段独立核验。占位值不能掩盖低码率，两个高码率互相矛盾时也不能升级。
  for (const rates of [
    { bitrate: '0', bitRate: 128000 }, { bitrate: 0, bitRate: 128000 }, { bitrate: '0', bitRate: '0', br: '320' },
    { bitrate: 960000, bitRate: 128000, br: '960' }, { bitrate: 960000, bitRate: '960', br: 880000 },
  ]) {
    second = { req_0: vkey('F000REAL.flac', { ...good, ...rates }) };
    await expectFirst();
  }
  for (const rates of [{ bitrate: '0', bitRate: '960', br: 960000 }, { bitrate: -1, bitRate: '', br: 960000 }]) {
    second = { req_0: vkey('F000REAL.flac', { ...good, ...rates }) };
    assert.equal((await playback.getAudioSource(original, 'lossless')).quality, 'lossless');
  }
  for (const mismatch of [{ songmid: 'OTHER' }, { songmid: undefined }, { songid: 8 },
    { mediaMid: 'OTHER' }, { filename: 'F000OTHER.flac' }, { format: 'mp3' }, { bitrate: 128000 }, { bitRate: 128000 }]) {
    second = { req_0: vkey('F000REAL.flac', { ...good, ...mismatch }) };
    await expectFirst();
  }
  for (const file of ['generic.mp3', 'F000REAL.mp3', 'F000OTHER.flac', 'M800REAL.mp3', 'M500REAL.mp3']) {
    second = { req_0: vkey(file, good) };
    await expectFirst();
  }
  first = { req_0: vkey('generic.mp3') };
  const unknown = await playback.getAudioSource({ id: 'BASE', data: { mediaMid: 'MID' } }, 'lossless');
  assert.equal(unknown.quality, 'standard');
  assert.equal(unknown.bitrate, undefined);
  second = { req_3: vkey('C400REAL.m4a', { ...good, format: 'm4a', bitrate: 96000 }) };
  for (const metadata of [{}, { format: 'm4a', bitrate: 320000 }, { bitrate: 320000, br: '128' }]) {
    first = { req_0: vkey('generic.mp3', metadata) };
    const unverified = await playback.getAudioSource(original, 'lossless');
    assert.match(unverified.url, /generic\.mp3$/);
    assert.equal(unverified.bitrate, undefined);
  }
  // 普通文件名也可携带准确的格式与码率。次轮能验证身份的 96k 文件仍是降档。
  for (const metadata of [{ format: 'mp3', bitrate: 320000 }, { format: 'MP3', br: '320' },
    { format: 'mp3', bitrate: '0', bitRate: 320000, br: '320' }]) {
    first = { req_0: vkey('ordinary.mp3', metadata) };
    second = { req_3: vkey('C400REAL.m4a', { ...good, format: 'm4a', bitrate: 96000 }) };
    calls.length = 0;
    const preserved = await playback.getAudioSource(original, 'lossless');
    assert.equal(calls.length, 3);
    assert.match(preserved.url, /ordinary\.mp3$/);
    assert.equal(preserved.quality, 'exhigh');
    assert.equal(preserved.bitrate, 320000);
    calls.length = 0;
    assert.equal((await playback.getAudioSource(original, 'exhigh')).quality, 'exhigh');
    assert.equal(calls.length, 1);
    second = { req_0: vkey('F000REAL.flac', good) };
    assert.equal((await playback.getAudioSource(original, 'lossless')).quality, 'lossless');
  }
  first = { req_1: vkey('M800BASE.mp3') };
  second = { req_0: vkey('F000REAL.mflac', { ekey: 'protected' }), req_2: vkey('M500REAL.mp3') };
  assert.equal((await playback.getAudioSource(song, 'lossless')).quality, 'exhigh');
  second = { req_0: vkey('RS02_trial.mp3') };
  assert.equal((await playback.getAudioSource(song, 'lossless')).quality, 'exhigh');
  auth.restoreSession({ cookie: 'uin=321; qqmusic_key=basic' });
  creator = { is_vip: 0, vip: 1, lvinfo: [{ icon: 'green_vip.png' }] };
  assert.equal((await auth.getProfile()).isVip, false);
  assert.equal(await auth.getMembership(), null);
  first = { req_0: vkey('M500BASE.mp3') };
  calls.length = 0;
  assert.equal((await playback.getAudioSource(song, 'lossless')).quality, 'standard');
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'M500BASE.mp3');
  auth.logout();
  assert.deepEqual(Array.from(await playback.getTrackQualities(), (q) => q.selectable), [false, false, true]);
  auth.restoreSession(creds);
  creator = { lvinfo: [{ icon: 'vip.png' }] };
  await assert.rejects(auth.getMembership(), /暂时无法确认/);
  creator = { vipInfo: { isVip: 1 } };
  assert.equal((await auth.getMembership()).isVip, true);
  creator = { vip: 2 };
  assert.equal((await auth.getProfile()).isVip, true);
  creator = { musicid: '456', vip: 2, nick: '异号昵称', headpic: 'https://media.invalid/other' };
  assert.equal(await auth.getProfile(), null);
  assert.equal(await auth.getMembership(), null);
  for (const where of ['profile', 'playback', 'membership']) {
    auth.restoreSession(creds);
    creator = { musicid: '123', isVip: true };
    status = 200;
    assert.equal((await auth.getMembership()).isVip, true);
    status = 401;
    if (where === 'profile') assert.equal(await auth.getProfile(), null);
    if (where === 'playback') assert.equal((await playback.getAudioSource(song, 'exhigh')).reason, 'login_required');
    assert.equal(await auth.getMembership(), null);
    assert.equal(await auth.getProfile(), null);
  }
  // 旧客户端可能保留扫码登录的中间态，没有 QQ 音乐播放授权，不能据此判断是否为免费账号。
  assert.equal(auth.restoreSession({ cookie: 'superuin=123; pt_login_sig=fixture; qrsig=fixture' }), false);
  assert.equal(await auth.getMembership(), null);
  assert.equal(await auth.getProfile(), null);
  status = 200;
  first = { req_0: vkey('', { result: 104003 }), req_1: vkey('', { result: 104003 }) };
  for (const quality of ['exhigh', 'lossless']) {
    assert.equal((await playback.getAudioSource({ ...song, data: { mediaMid: 'MID' } }, quality)).reason, 'login_required');
  }
}

async function netease({ auth, playback, coda }) {
  const cookie = 'MUSIC_U=fixture';
  assert.equal(await auth.validate({ cookie: 'MUSIC_U=' }), false);
  assert.equal(auth.restoreSession({ cookie }), true);
  const requests = [];
  let profile = { userId: 7, vipType: 11 };
  coda.net.fetch = async (url, opts) => {
    requests.push(opts.headers.Cookie);
    if (url.endsWith('/account/get')) return reply({ code: 200, profile });
    const retry = url.includes('/eapi/');
    return reply({ data: [{ url: 'https://media.invalid/demo', level: retry ? 'lossless' : 'standard',
      time: 215000, br: retry ? 960000 : 128000 }] });
  };
  assert.equal((await auth.getProfile()).isVip, true);
  assert.equal((await auth.getMembership()).isVip, true);
  assert.equal((await playback.getAudioSource({ ...song, id: '7' }, 'lossless')).quality, 'lossless');
  assert.equal(requests.length, 4);
  assert.ok(requests.every((ck) => ck.includes(cookie)));
  profile = { ...profile, isVip: false };
  assert.equal(await auth.getMembership(), null);
  let deniedCalls = 0;
  coda.net.fetch = async () => {
    deniedCalls++;
    return reply({ data: [{ id: 7, code: 403, url: 'https://media.invalid/refused' }] });
  };
  assert.equal((await playback.getAudioSource({ id: '7' }, 'lossless')).unavailable, true);
  assert.equal(deniedCalls, 1);
}

async function bilibili({ auth, playback, coda }) {
  const cookie = 'SESSDATA=fixture';
  assert.equal(await auth.validate({ cookie: 'bili_jct=csrf' }), false);
  assert.equal(auth.restoreSession({ cookie }), true);
  const headers = [];
  let vip = { status: 1 };
  coda.net.fetch = async (url, opts) => {
    headers.push(opts.headers.Cookie);
    if (url.includes('/nav')) return reply({ data: { mid: 7, isLogin: true, vip } });
    if (url.includes('/view?')) return reply({ data: { cid: 12 } });
    return reply({ data: { is_preview: 1, dash: { flac: { audio: { baseUrl: 'https://media.invalid/full' } } } } });
  };
  assert.equal((await auth.getProfile()).isVip, true);
  assert.equal((await auth.getMembership()).isVip, true);
  const result = await playback.getAudioSource(song, 'lossless');
  assert.equal(result.quality, 'lossless');
  assert.equal(result.isTrial, true);
  assert.deepEqual(headers, [cookie, cookie, cookie, cookie]);
  vip = { status: 0, label: { text: '过期大会员' } };
  assert.equal(await auth.getMembership(), null);
}

async function migu({ auth, playback, coda }) {
  assert.equal(await auth.validate({ cookie: 'migu_music_vip=1; aversionid=fixture' }), false);
  const creds = { cookie: 'uid=123; token=fixture; vipType=1' };
  auth.restoreSession(creds);
  assert.equal(auth.getProfile().isVip, undefined);
  assert.equal(auth.getMembership(), null);
  const tones = [];
  let denied = false;
  coda.net.fetch = async (url) => {
    const flag = new URL(url).searchParams.get('toneFlag');
    tones.push(flag);
    if (denied) return reply({ data: { cannotCode: '440022', url: 'https://media.invalid/refused' } });
    return reply({ data: { ...audio(128), audioFormatType: flag === 'HQ' ? 'HQ' : 'PQ' } });
  };
  const track = { ...song, data: { contentId: '321' } };
  assert.equal((await playback.getAudioSource(track, 'lossless')).quality, 'exhigh');
  assert.deepEqual(tones, ['SQ', 'HQ']);
  assert.equal(auth.getProfile().id, '123');
  assert.equal(auth.getMembership(), null);
  const fetchAudio = coda.net.fetch;
  coda.net.fetch = async () => reply({}, 401);
  assert.equal((await playback.getAudioSource(track, 'lossless')).reason, 'login_required');
  assert.equal(auth.getProfile(), null);
  assert.equal(auth.getProfile(creds), null);
  assert.equal(auth.getMembership(), null);
  assert.equal((await playback.getTrackQualities())[0].selectable, false);
  auth.restoreSession(creds);
  coda.net.fetch = async () => reply({ code: 'TOKEN_EXPIRED' });
  assert.equal((await playback.getAudioSource(song, 'exhigh')).reason, 'login_required');
  assert.equal(auth.getProfile(), null);
  coda.net.fetch = fetchAudio;
  auth.restoreSession({ cookie: 'uid=124; token=basic; migu_music_vip=0; vipType=1' });
  assert.equal(auth.getMembership(), null);
  denied = true;
  tones.length = 0;
  assert.equal((await playback.getAudioSource(track, 'lossless')).reason, 'vip_required');
  assert.deepEqual(tones, ['PQ']);
  let deniedCalls = 0;
  coda.net.fetch = async () => { deniedCalls++; return reply({}, 401); };
  assert.equal((await playback.getAudioSource(track, 'lossless')).reason, 'login_required');
  assert.equal(deniedCalls, 1);
}

async function verifySessionSwitch(id, { auth, playback, coda }) {
  const cookie = id === 'kuwo' ? 'userid=123; kw_token=old' : 'uid=123; token=old';
  const other = id === 'kuwo' ? 'userid=456; kw_token=new' : 'uid=456; token=new';
  for (const stage of ['initial', 'fallback', 'logout', 'relogin', 'late401']) {
    auth.restoreSession({ cookie });
    const headers = [];
    coda.net.fetch = async (_url, opts) => {
      headers.push(opts.headers.Cookie);
      if (stage === 'fallback' && headers.length === 1) {
        return id === 'kuwo' ? { ok: true, text: async () => '' } : reply({ resource: [{ contentId: 3 }] });
      }
      auth.logout();
      if (stage !== 'logout') auth.restoreSession({ cookie: stage === 'relogin' ? cookie : other });
      if (stage === 'late401') return reply({}, 401);
      if (id === 'kuwo' && stage !== 'fallback') return { ok: true, text: async () => 'format=flac\nurl=https://media.invalid/old' };
      return reply({ url: 'https://media.invalid/old', resource: [{ contentId: 3 }], data: audio(320) });
    };
    const stale = await playback.getAudioSource(song, 'lossless');
    assert.equal(stale.unavailable, true);
    assert.equal(stale.url, undefined);
    assert.deepEqual(headers, stage === 'fallback' ? [cookie, cookie] : [cookie]);
    assert.equal(auth.getProfile()?.id, stage === 'logout' ? undefined : stage === 'relogin' ? '123' : '456');
  }
}

export async function verifyQualityEntitlements(id, { coda, registered }) {
  const caps = registered.get(id).capabilities;
  const auth = caps['auth@1'];
  const playback = caps['playback.audio@1'];
  if (id === 'migu' || id === 'kuwo') await verifySessionSwitch(id, { auth, playback, coda });
  const check = { kugou, qqmusic, netease, bilibili, migu }[id];
  if (check) {
    await check({ auth, playback, coda });
    assert.equal(auth.restoreSession({ cookie: 'invalid=fixture' }), false);
    assert.equal(await auth.getProfile(), null);
  }
  if (id === 'audius' || id === 'ccmixter') {
    assert.equal(auth, undefined);
    assert.deepEqual(Array.from(await playback.getTrackQualities(), (q) => q.id), ['standard']);
  }
}
