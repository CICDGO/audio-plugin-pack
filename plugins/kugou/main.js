// 酷狗音乐全能力 .codaplugin 扩展：支持 TOP500 榜单、搜索、公开音频流、歌词、官方 Web 签名扫码与手机验证码登录。

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';
const WEB_SIGN_SALT = 'NVPh5oo715z5DIWAeQlhMDsWXXQV4hwt';
const ANDROID_SIGN_SALT = 'OIlwieks28dk2k092lksi2UIkp';
const KUGOU_APPID = '1014';
const KUGOU_SRC_APPID = '2919';
const KUGOU_CLIENT_VER = '20000';
const KUGOU_ANDROID_APPID = '1005';
const KUGOU_ANDROID_VER = '12569';

function normalizeUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s.startsWith('//')) return 'https:' + s;
  if (s.startsWith('http://')) return 'https://' + s.slice(7);
  return s;
}

function stripDataUrl(raw) {
  const s = String(raw || '').trim();
  const idx = s.indexOf('base64,');
  return idx >= 0 ? s.slice(idx + 7).trim() : s;
}

function collectSetCookies(res) {
  const arr = Array.isArray(res && res.setCookies) ? res.setCookies : [];
  const rawHdr = res && res.headers && typeof res.headers.get === 'function' ? res.headers.get('set-cookie') : '';
  const all = arr.length > 0 ? arr : (rawHdr ? [rawHdr] : []);
  return all.map((x) => String(x || '').split(';')[0].trim()).filter((x) => x.indexOf('=') > 0).join('; ');
}

function getCookieVal(cookie, key) {
  const target = key.toLowerCase();
  const parts = String(cookie || '').split(';');
  for (let i = 0; i < parts.length; i++) {
    const eq = parts[i].indexOf('=');
    if (eq > 0 && parts[i].slice(0, eq).trim().toLowerCase() === target) {
      return parts[i].slice(eq + 1).trim();
    }
  }
  return '';
}

function parseKugouRow(item) {
  if (!item || !item.hash) return null;
  const filename = String(item.filename || '');
  const splitIdx = filename.indexOf(' - ');
  const fbArtist = splitIdx > 0 ? filename.slice(0, splitIdx).trim() : '未知歌手';
  const fbTitle = splitIdx > 0 ? filename.slice(splitIdx + 3).trim() : filename.trim();
  const title = String(item.songname || '').trim() || fbTitle;
  if (!title) return null;
  const artist = String(item.singername || '').trim() || fbArtist;
  const album = String(item.album_name || '');
  const dur = Number(item.duration || 0) || 0;
  const rawCover = String(item.album_sizable_cover || (item.trans_param && item.trans_param.union_cover) || '').replace('{size}', '400');
  return {
    id: String(item.hash),
    sourceId: 'kugou',
    sourceName: '酷狗音乐',
    title,
    artists: [artist],
    album: { name: album },
    albumName: album,
    durationMs: dur * 1000,
    coverUrl: normalizeUrl(rawCover),
  };
}

function activate(coda) {
  let savedCookie = '';
  const qrSessions = {};

  function buildSignedQuery(params, isAndroid, bodyStr) {
    const keys = Object.keys(params).sort();
    const salt = isAndroid ? ANDROID_SIGN_SALT : WEB_SIGN_SALT;
    let raw = salt;
    for (let i = 0; i < keys.length; i++) raw += keys[i] + '=' + params[keys[i]];
    if (isAndroid && bodyStr) raw += bodyStr;
    raw += salt;
    const sig = String(coda.crypto.md5(raw, 'hex'));
    const finalSig = isAndroid ? sig.toLowerCase() : sig.toUpperCase();
    return keys.map((k) => k + '=' + encodeURIComponent(params[k])).concat(['signature=' + finalSig]).join('&');
  }

  coda.sources.register({
    id: 'kugou',
    capabilities: {
      'recommendations@1': {
        async getRecommendations() {
          const res = await coda.net.fetch('http://mobilecdn.kugou.com/api/v3/rank/song?rankid=8888&page=1&pagesize=16&json=true', {
            cookies: false, headers: { 'User-Agent': UA }, timeout: 8000,
          });
          const data = await res.json();
          const songs = (((data && data.data && data.data.info) || [])).map(parseKugouRow).filter(Boolean);
          return { songs, playlists: [], albums: [] };
        },
      },
      'explore@1': {
        async getHotKeywords() {
          try {
            const res = await coda.net.fetch('http://mobilecdn.kugou.com/api/v3/search/hot?format=json&plat=0&count=24', {
              cookies: false, headers: { 'User-Agent': UA }, timeout: 6000,
            });
            const data = await res.json();
            return (((data && data.data && data.data.info) || [])).map((x) => String(x.keyword || '')).filter(Boolean).slice(0, 24);
          } catch (_e) { return []; }
        },
      },
      'search@1': {
        async searchSongs(keyword, limit) {
          const lim = Math.min(Math.max(Number(limit) || 20, 1), 25);
          const res = await coda.net.fetch('http://mobilecdn.kugou.com/api/v3/search/song?format=json&keyword=' + encodeURIComponent(String(keyword || '')) + '&page=1&pagesize=' + lim, {
            cookies: false, headers: { 'User-Agent': UA }, timeout: 9000,
          });
          const data = await res.json();
          const items = (((data && data.data && data.data.info) || [])).map(parseKugouRow).filter(Boolean);
          return { items, total: items.length, hasMore: false };
        },
      },
      'playback.audio@1': {
        async getAudioSource(song) {
          const hash = song && song.id ? String(song.id) : '';
          if (!hash) return null;
          const res = await coda.net.fetch('https://m.kugou.com/app/i/getSongInfo.php?cmd=playInfo&hash=' + encodeURIComponent(hash), {
            cookies: false, headers: { 'User-Agent': UA }, timeout: 8000,
          });
          const data = await res.json();
          const url = String(data.url || (Array.isArray(data.backup_url) ? data.backup_url[0] : '') || '');
          if (!url.startsWith('http')) return null;
          const br = (Number(data.bitRate || 128) || 128) * 1000;
          const timeLenS = Number(data.timeLength || 0) || 0;
          const songDur = Number(song.durationMs || 0) || 0;
          const isTrial = Number(data.is_free_part || 0) === 1 || (timeLenS > 0 && timeLenS <= 65 && songDur > 90000);
          return { url, quality: 'standard', bitrate: br, isTrial, resolvedBy: '酷狗音乐' };
        },
      },
      'lyrics@1': {
        async getLyrics(song) {
          const hash = song && song.id ? String(song.id) : '';
          if (!hash) return null;
          const title = String(song.title || '');
          const dur = Number(song.durationMs || 0) || 0;
          const sRes = await coda.net.fetch('http://krcs.kugou.com/search?ver=1&man=yes&client=mobi&keyword=' + encodeURIComponent(title) + '&duration=' + dur + '&hash=' + encodeURIComponent(hash), {
            cookies: false, headers: { 'User-Agent': UA }, timeout: 7000,
          });
          const sData = await sRes.json();
          const cand = sData && Array.isArray(sData.candidates) ? sData.candidates[0] : null;
          if (!cand || !cand.id || !cand.accesskey) return null;
          const dRes = await coda.net.fetch('http://lyrics.kugou.com/download?ver=1&client=pc&id=' + encodeURIComponent(cand.id) + '&accesskey=' + encodeURIComponent(cand.accesskey) + '&fmt=lrc&charset=utf8', {
            cookies: false, headers: { 'User-Agent': UA }, timeout: 7000,
          });
          const dData = await dRes.json();
          if (!dData || !dData.content) return null;
          const lrc = coda.codec.utf8.decode(coda.codec.base64.decode(String(dData.content).trim()));
          return lrc.trim() ? { lrc, provider: '酷狗音乐' } : null;
        },
      },
      'auth@1': {
        qrChannels: [],
        async createQr() {
          const devToken = String(coda.crypto.uuid()).replace(/-/g, '');
          const qrcodeTxt = 'https://h5.kugou.com/apps/loginQRCode/html/index.html?appid=' + KUGOU_APPID + '&';
          const q = buildSignedQuery({
            appid: KUGOU_APPID, clienttime: String(Date.now()), clientver: KUGOU_CLIENT_VER,
            mid: devToken, plat: '4', qrcode_txt: qrcodeTxt, srcappid: KUGOU_SRC_APPID, type: '1', uuid: devToken,
          }, false);
          const res = await coda.net.fetch('https://login-user.kugou.com/v2/qrcode?' + q, {
            cookies: false, headers: { 'User-Agent': UA, Referer: 'https://www.kugou.com/' }, timeout: 10000,
          });
          const data = await res.json();
          const qrKey = String((data && data.data && data.data.qrcode) || '').trim();
          if (!qrKey) throw new Error('酷狗二维码生成失败（错误码 ' + String(data.error_code || -1) + '）');
          const img = data.data && data.data.qrcode_img ? stripDataUrl(data.data.qrcode_img) : null;
          qrSessions[qrKey] = { mid: devToken, uuid: devToken, nickname: null, avatarUrl: null };
          return { key: qrKey, url: qrcodeTxt + 'qrcode=' + qrKey, imageBase64: img, prompt: '请打开手机酷狗音乐 App 扫描二维码并确认登录' };
        },
        async checkLogin(key) {
          const sess = qrSessions[key] || { mid: 'codaomni_kugou_web', uuid: 'codaomni_kugou_web', nickname: null, avatarUrl: null };
          const q = buildSignedQuery({
            appid: KUGOU_APPID, clienttime: String(Date.now()), clientver: KUGOU_CLIENT_VER,
            mid: sess.mid, plat: '4', qrcode: key, srcappid: KUGOU_SRC_APPID, uuid: sess.uuid,
          }, false);
          const res = await coda.net.fetch('https://login-user.kugou.com/v2/get_userinfo_qrcode?' + q, {
            cookies: false, headers: { 'User-Agent': UA, Referer: 'https://www.kugou.com/' }, timeout: 10000,
          });
          const setCookies = collectSetCookies(res);
          const inner = ((await res.json()).data) || {};
          const st = Number(inner.status || 0);
          const nick = String(inner.nickname || '').trim() || sess.nickname;
          const pic = normalizeUrl(inner.pic || '') || sess.avatarUrl;
          if (st === 1) return { status: 'waiting', message: '请打开手机酷狗音乐 App 扫描二维码' };
          if (st === 2) {
            if (qrSessions[key]) { qrSessions[key].nickname = nick; qrSessions[key].avatarUrl = pic; }
            return { status: 'scanned', nickname: nick, message: '已扫码，请在手机酷狗 App 中点击确认登录' };
          }
          if (st === 4) {
            delete qrSessions[key];
            const token = String(inner.token || '').trim();
            const uid = inner.userid !== undefined && inner.userid !== null ? String(inner.userid).trim() : '';
            const parts = [];
            if (token) { parts.push('token=' + token); parts.push('t=' + token); }
            if (uid) { parts.push('userid=' + uid); parts.push('KugooID=' + uid); }
            if (nick) parts.push('coda_kg_nick=' + encodeURIComponent(nick));
            if (pic) parts.push('coda_kg_avatar=' + encodeURIComponent(pic));
            if (setCookies) parts.push(setCookies);
            const cookie = parts.join('; ');
            savedCookie = cookie;
            return { status: 'confirmed', nickname: nick || (uid ? '酷狗用户 ' + uid : '酷狗听友'), avatarUrl: pic, credentials: { cookie }, message: '酷狗账号登录成功' };
          }
          delete qrSessions[key];
          return { status: 'expired', message: '二维码已过期，请点击刷新重新生成' };
        },
        cancelQr(key) { delete qrSessions[key]; },
        async sendSmsCode(params) {
          const clean = String((params && params.phone) || '').replace(/\D/g, '');
          if (clean.length < 7) throw new Error('请输入有效的手机号码');
          const mid = String(coda.crypto.uuid()).replace(/-/g, '');
          const bodyStr = JSON.stringify({ mobile: clean, businessid: 5 });
          const q = buildSignedQuery({
            appid: KUGOU_ANDROID_APPID, clienttime: String(Math.floor(Date.now() / 1000)),
            clientver: KUGOU_ANDROID_VER, dfid: '-', mid, plat: '4', srcappid: KUGOU_SRC_APPID, uuid: mid,
          }, true, bodyStr);
          const res = await coda.net.fetch('https://login-user.kugou.com/v2/send_mobile_code?' + q, {
            method: 'POST', cookies: false, headers: { 'User-Agent': UA, 'Content-Type': 'application/json' }, body: bodyStr, timeout: 10000,
          });
          const data = await res.json();
          if (Number(data.status) === 1) return { ok: true, message: '酷狗短信验证码已发送，请注意查收' };
          const code = Number(data.error_code || -1);
          if (code === 20017 || code === 20028 || code === 20035) {
            throw new Error('酷狗安全风控要求在手机端验证（' + code + '），请直接使用「扫码登录」');
          }
          throw new Error(String(data.data || '发送酷狗验证码失败') + '（错误码 ' + code + '）');
        },
        async smsLogin(params) {
          const clean = String((params && params.phone) || '').replace(/\D/g, '');
          const code = String((params && params.code) || '').trim();
          if (clean.length < 7 || code.length < 4) throw new Error('请输入完整的手机号与短信验证码');
          const mid = String(coda.crypto.uuid()).replace(/-/g, '');
          const bodyStr = JSON.stringify({ mobile: clean, code, plat: 4, support_multi: 1 });
          const q = buildSignedQuery({
            appid: KUGOU_ANDROID_APPID, clienttime: String(Math.floor(Date.now() / 1000)),
            clientver: KUGOU_ANDROID_VER, dfid: '-', mid, plat: '4', srcappid: KUGOU_SRC_APPID, uuid: mid,
          }, true, bodyStr);
          const res = await coda.net.fetch('https://login-user.kugou.com/v7/login_by_verifycode?' + q, {
            method: 'POST', cookies: false, headers: { 'User-Agent': UA, 'Content-Type': 'application/json' }, body: bodyStr, timeout: 10000,
          });
          const setCookies = collectSetCookies(res);
          const data = await res.json();
          if (Number(data.status) !== 1) {
            throw new Error(String(data.data || '酷狗验证码登录未通过') + '（错误码 ' + String(data.error_code || -1) + '，可切换扫码登录）');
          }
          const inner = data.data || {};
          const token = String(inner.token || '').trim();
          const uid = inner.userid !== undefined && inner.userid !== null ? String(inner.userid).trim() : '';
          const nick = String(inner.nickname || '').trim();
          const pic = normalizeUrl(inner.pic || '');
          const parts = [];
          if (token) { parts.push('token=' + token); parts.push('t=' + token); }
          if (uid) { parts.push('userid=' + uid); parts.push('KugooID=' + uid); }
          if (nick) parts.push('coda_kg_nick=' + encodeURIComponent(nick));
          if (pic) parts.push('coda_kg_avatar=' + encodeURIComponent(pic));
          if (setCookies) parts.push(setCookies);
          const cookie = parts.join('; ');
          savedCookie = cookie;
          return { ok: true, nickname: nick || '酷狗听友', avatarUrl: pic || null, credentials: { cookie } };
        },
        restoreSession(creds) { savedCookie = String((creds && creds.cookie) || '').trim(); },
        getProfile(creds) {
          const ck = String((creds && creds.cookie) || savedCookie || '').trim();
          if (!ck) return null;
          const uid = getCookieVal(ck, 'userid') || getCookieVal(ck, 'KugooID');
          let nick = '';
          try { nick = decodeURIComponent(getCookieVal(ck, 'coda_kg_nick')); } catch (_e) {}
          let av = '';
          try { av = decodeURIComponent(getCookieVal(ck, 'coda_kg_avatar')); } catch (_e) {}
          return { id: uid, userId: uid, nickname: nick || (uid ? '酷狗用户 ' + uid : '酷狗听友'), avatarUrl: av.startsWith('http') ? av : '' };
        },
        getMembership() { return null; },
        logout() { savedCookie = ''; },
      },
    },
  });
}

module.exports = { activate };
