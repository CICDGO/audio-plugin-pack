// 写入始终使用无网络的独立实例。只有平台回执才允许构成 CommentItem。
import assert from 'node:assert/strict';

const profiles = {
  netease: {
    cookie: 'MUSIC_U=fixture; __csrf=test-csrf', trackId: '42', limit: 2000,
    url: 'https://interface.music.163.com/eapi/resource/comments/add',
    success: { code: 200, comment: { commentId: 89, threadId: 'R_SO_4_42', content: '平台正文', time: 1700000000000, user: { nickname: '测试' } } },
    invalid: { code: 200, comment: { commentId: 89 } }, expired: { code: 301 },
  },
  qqmusic: {
    cookie: 'uin=123; qm_keyst=fixture', trackId: 'abc123', limit: 300,
    url: 'https://c.y.qq.com/base/fcgi-bin/fcg_global_comment_h5.fcg',
    success: { code: 0, newcommentid: '89', topid: 42 },
    invalid: { code: 0, newcommentid: '0' }, expired: { code: 1000 },
  },
  bilibili: {
    cookie: 'SESSDATA=fixture; bili_jct=test-csrf; DedeUserID=123', trackId: 'BV1TEST#777', limit: 1000,
    url: 'https://api.bilibili.com/x/v2/reply/add',
    success: { code: 0, data: { rpid_str: '89', reply: {
      rpid_str: '89', oid: 42, mid: 123, ctime: 1700000000, content: { message: '平台正文' }, member: { uname: '测试' },
    } } },
    invalid: { code: 0, data: { need_captcha: true, rpid: 89 } }, expired: { code: -101 },
  },
};
function response(body, status = 200) {
  return { ok: status === 200, status, text: async () => JSON.stringify(body), json: async () => body };
}

export async function verifyPostComments(id, { coda, registered }) {
  const caps = registered.get(id).capabilities;
  const post = caps['coda.comments@1']?.postComment ?? caps['comments@1']?.postComment;
  const config = profiles[id];
  if (!config) return assert.equal(post, undefined, id + ' 不应声明在线发评');
  assert.equal(typeof post, 'function', id);
  const auth = caps['auth@1'];
  const { trackId, cookie, limit } = config;
  const input = { trackId, content: '  你好 🎧 & + %  ' };
  const writes = [];
  const lookups = [];
  let mode = 'success';
  let fields;
  if (id === 'netease') {
    const encrypt = coda.crypto.aes.encrypt;
    coda.crypto.aes.encrypt = (message, ...params) => {
      fields = JSON.parse(message.split('-36cd479b6b5-')[1]);
      return encrypt(message, ...params);
    };
  }
  coda.net.fetch = async (url, opts) => {
    if (url.includes('/x/web-interface/view?') || opts.json?.req?.method === 'get_song_detail_yqq') {
      lookups.push({ url, opts });
      if (mode === 'switch-before') auth.logout();
      const mismatch = mode === 'wrong-song';
      return id === 'qqmusic'
        ? response({ req: { data: { track_info: { mid: mismatch ? 'other' : trackId, id: 42 } } } })
        : response({ code: 0, data: { aid: 42, bvid: mismatch ? 'BVOTHER' : 'BV1TEST' } });
    }
    writes.push({ url, opts });
    if (mode === 'switch') { auth.logout(); auth.restoreSession({ cookie }); }
    if (mode === 'timeout') throw new Error('fixture timeout');
    if (mode === 'denied') return response({ ...config.success, code: 403, message: cookie });
    if (mode === '401') return response(config.success, 401);
    if (mode === 'empty') return response({ code: id === 'netease' ? 200 : 0 });
    return response(config[mode] || config.success);
  };
  assert.equal((await post(input)).code, 'login_required');
  if (id === 'bilibili') {
    auth.restoreSession({ cookie: 'SESSDATA=test' });
    assert.equal((await post(input)).code, 'login_required');
  }
  auth.restoreSession({ cookie });
  for (const bad of [{ content: ' \n ' }, { content: 1 }, { content: '🎧'.repeat(limit + 1) },
    { trackId: '' }, { replyToCommentId: '' }, { replyToCommentId: '1'.repeat(257) }]) {
    assert.equal((await post({ ...input, ...bad })).code, 'invalid_comment');
  }
  assert.equal(writes.length + lookups.length, 0);
  const item = await post(input);
  assert.equal(item.id, '89', id + ' 应直接返回平台 CommentItem');
  assert.equal(item.content, id === 'qqmusic' ? input.content.trim() : '平台正文');
  assert.ok(item.time >= 1700000000000 && item.user.nickname);
  assert.equal(writes.length, 1);
  const { url, opts } = writes[0];
  assert.equal(url, config.url);
  assert.equal(opts.cookies, false);
  assert.equal(opts.method, 'POST');
  assert.equal(opts.redirect, 'manual');
  assert.ok(opts.headers.Cookie.includes(cookie));
  if (id === 'netease') {
    assert.equal(fields.threadId, 'R_SO_4_42');
    assert.equal(fields.content, input.content.trim());
    assert.equal(JSON.parse(fields.header).__csrf, 'test-csrf');
    assert.equal(fields.commentId, undefined);
  } else if (id === 'bilibili') {
    assert.equal(new URL(lookups[0].url).searchParams.get('bvid'), 'BV1TEST');
    assert.equal(opts.form.oid, '42');
    assert.equal(opts.form.message, input.content.trim());
    assert.equal(opts.form.csrf, 'test-csrf');
  } else {
    assert.equal(lookups[0].opts.json.req.param.song_mid, trackId);
    assert.equal(opts.form.topid, '42');
    assert.equal(opts.form.content, input.content.trim());
    assert.equal(opts.form.loginUin, '123');
    assert.ok(Number(opts.form.g_tk) > 0);
  }
  const reply = await post({ ...input, replyToCommentId: ' 77 ' });
  if (id === 'qqmusic') {
    assert.equal(reply.code, 'comment_unsupported');
    assert.equal(writes.length, 1);
  } else {
    assert.equal(reply.id, '89');
    if (id === 'netease') {
      assert.match(writes[1].url, /\/comments\/reply$/);
      assert.equal(fields.commentId, '77');
    } else {
      assert.equal(writes[1].opts.form.root, '77');
      assert.equal(writes[1].opts.form.parent, '77');
    }
  }
  for (mode of ['empty', 'invalid', 'denied', 'timeout', '401', 'expired', 'switch']) {
    auth.restoreSession({ cookie });
    const before = writes.length;
    const error = await post(input);
    assert.equal(error.ok, false);
    assert.equal(error.code, ['401', 'expired'].includes(mode) ? 'login_required'
      : mode === 'switch' ? 'account_changed' : 'comment_failed', id + ' ' + mode);
    assert.equal(writes.length, before + 1, '发评不能重试');
    assert.ok(!JSON.stringify(error).includes(cookie));
  }
  if (id !== 'netease') {
    const before = writes.length;
    mode = 'wrong-song';
    assert.equal((await post(input)).code, 'comment_failed');
    mode = 'switch-before';
    assert.equal((await post(input)).code, 'account_changed');
    assert.equal(writes.length, before, '曲目或会话不匹配时不能发出写请求');
  }
}
