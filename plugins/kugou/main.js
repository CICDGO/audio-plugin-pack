// 酷狗音乐全能力 .codaplugin 扩展：支持 TOP500 榜单、精选歌单、四类全搜索、歌手/专辑/歌单详情、官方登录态 VIP 音频流、歌词、官方扫码/短信登录与云端歌单同步。

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';
const ANDROID_UA = 'Android15-1070-11083-46-0-DiscoveryDRADProtocol-wifi';
const WEB_SIGN_SALT = 'NVPh5oo715z5DIWAeQlhMDsWXXQV4hwt';
const ANDROID_SIGN_SALT = 'OIlwieks28dk2k092lksi2UIkp';
const ANDROID_KEY_SALT = '57ae12eb6890223e355ccfcb74edf70d';
const PRIV_KEY_SALT = '185672dd44712f60bb1736df5a377e82';
const KUGOU_APPID = '1014';
const KUGOU_QR_APPID = '1001';
const KUGOU_SRC_APPID = '2919';
const KUGOU_CLIENT_VER = '20000';
const KUGOU_ANDROID_APPID = '1005';
const KUGOU_ANDROID_VER = '12569';
const KUGOU_TRACKER_VER = '11430';
const KUGOU_PRIV_VER = '20489';

function normalizeUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s.startsWith('//')) return 'https:' + s;
  if (s.startsWith('http://')) return 'https://' + s.slice(7);
  return s;
}

// 酷狗部分音频 CDN（如 fs.youthandroid2.kugou.com）仅开放 HTTP，不可强制改写为 HTTPS。
function normalizeStreamUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s.startsWith('//')) return 'https:' + s;
  return s;
}

function hexToDecimalString(hexStr) {
  const clean = String(hexStr || '').replace(/[^0-9a-fA-F]/g, '').toLowerCase();
  if (!clean) return '0';
  const digits = [0];
  for (let i = 0; i < clean.length; i++) {
    let carry = parseInt(clean.charAt(i), 16);
    for (let j = 0; j < digits.length; j++) {
      const val = digits[j] * 16 + carry;
      digits[j] = val % 10;
      carry = Math.floor(val / 10);
    }
    while (carry > 0) {
      digits.push(carry % 10);
      carry = Math.floor(carry / 10);
    }
  }
  return digits.reverse().join('');
}

function isKugouTrialUrl(url) {
  return /\/yp\/p_\d+_\d+\//i.test(String(url || ''));
}

function formatKugouImg(raw, size) {
  return normalizeUrl(String(raw || '').replace(/\{size\}/g, String(size || 400)));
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
  if (!item) return null;
  const hash = String(item.hash || item.filehash || '').trim();
  if (!hash) return null;
  const filename = String(item.filename || item.name || '');
  const splitIdx = filename.indexOf(' - ');
  const fbArtist = splitIdx > 0 ? filename.slice(0, splitIdx).trim() : '未知歌手';
  const fbTitle = splitIdx > 0 ? filename.slice(splitIdx + 3).trim() : filename.trim();
  const title = String(item.songname || '').trim() || fbTitle;
  if (!title) return null;
  const singerInfo = Array.isArray(item.singerinfo) ? item.singerinfo : [];
  const artist = String(item.singername || '').trim() || singerInfo.map((x) => x && x.name).filter(Boolean).join(' / ') || fbArtist;
  const artistId = String((singerInfo[0] && singerInfo[0].id) || item.singerid || '');
  const album = String(item.album_name || (item.albuminfo && item.albuminfo.name) || '');
  const albumId = String(item.album_id || (item.albuminfo && item.albuminfo.id) || '');
  const durMs = Number(item.timelen || 0) > 0 ? Number(item.timelen) : (Number(item.duration || 0) || 0) * 1000;
  const rawCover = String(item.cover || item.album_sizable_cover || (item.trans_param && item.trans_param.union_cover) || '');
  const albumAudioId = String(item.album_audio_id || item.audio_id || item.MixSongID || '').trim();
  const hqHash = String(item['320hash'] || item.hqhash || '').trim();
  const sqHash = String(item.sqhash || item.flac_hash || '').trim();
  const extraData = {};
  if (albumAudioId && /^\d+$/.test(albumAudioId) && albumAudioId !== '0') extraData.albumAudioId = albumAudioId;
  if (hqHash && hqHash.toLowerCase() !== hash.toLowerCase()) extraData.hqHash = hqHash;
  if (sqHash && sqHash.toLowerCase() !== hash.toLowerCase()) extraData.sqHash = sqHash;
  return {
    id: hash,
    sourceId: 'kugou',
    sourceName: '酷狗音乐',
    title,
    artistId,
    artists: [artist],
    album: { id: albumId, name: album },
    albumId,
    albumName: album,
    durationMs: durMs,
    coverUrl: formatKugouImg(rawCover, 400),
    data: Object.keys(extraData).length > 0 ? extraData : undefined,
  };
}

function summarizeGroups(playlists) {
  const map = {};
  for (let i = 0; i < playlists.length; i++) {
    const pl = playlists[i];
    const gid = pl.groupId || 'kugou:created';
    if (!map[gid]) {
      map[gid] = { id: gid, name: pl.groupName || '个人歌单', sourceId: 'kugou', sourceName: '酷狗音乐', order: Number(pl.groupOrder || 10), count: 0 };
    }
    map[gid].count += 1;
  }
  return Object.values(map).sort((a, b) => a.order - b.order);
}

function activate(coda) {
  let savedCookie = '';
  let vipCache = null;
  const qrSessions = Object.create(null);

  function buildSignedQuery(params, isAndroid, bodyStr) {
    const keys = Object.keys(params).sort();
    const salt = isAndroid ? ANDROID_SIGN_SALT : WEB_SIGN_SALT;
    let raw = salt;
    for (let i = 0; i < keys.length; i++) raw += keys[i] + '=' + params[keys[i]];
    if (bodyStr) raw += bodyStr;
    raw += salt;
    const sig = String(coda.crypto.md5(raw, 'hex'));
    const finalSig = isAndroid ? sig.toLowerCase() : sig.toUpperCase();
    return keys.map((k) => k + '=' + encodeURIComponent(params[k])).concat(['signature=' + finalSig]).join('&');
  }

  function makeTrackerKey(hash, mid, uid, appid, usePrivSalt) {
    const salt = usePrivSalt ? PRIV_KEY_SALT : ANDROID_KEY_SALT;
    return String(coda.crypto.md5(String(hash || '').toLowerCase() + salt + String(appid || KUGOU_ANDROID_APPID) + String(mid || '') + String(uid || '0'), 'hex')).toLowerCase();
  }

  function makeDeviceMid(seed) {
    const hex = String(coda.crypto.md5('coda_kg_' + (seed || 'guest'), 'hex')).toLowerCase();
    return hexToDecimalString(hex);
  }

  // 只在用户发起扫码时注册设备，凭据与设备信息随同一次授权保存。
  async function registerDeviceDfid(mid, uid, uuidSeed) {
    const cleanMid = String(mid || makeDeviceMid(uid || 'guest')).trim();
    const cleanUid = String(uid || '0').trim() || '0';
    const uuidHex = String(uuidSeed || coda.crypto.md5('coda_kg_uuid_' + cleanMid, 'hex')).toLowerCase();
    const params = {
      appid: KUGOU_APPID,
      platid: '4',
      clientver: '0',
      clienttime: String(Math.floor(Date.now() / 1000)),
      userid: cleanUid,
      mid: cleanMid,
      dfid: '-',
    };
    const sortedVals = Object.keys(params).map((k) => params[k]).sort().join('');
    const sig = String(coda.crypto.md5(KUGOU_APPID + sortedVals + KUGOU_APPID, 'hex')).toLowerCase();
    const qs = Object.keys(params).map((k) => k + '=' + encodeURIComponent(params[k])).concat(['signature=' + sig]).join('&');
    const bodyJson = JSON.stringify({ mid: cleanMid, uuid: uuidHex, appid: KUGOU_APPID, userid: cleanUid });
    const bodyB64 = coda.codec.base64.encode(coda.codec.utf8.encode(bodyJson));
    const res = await coda.net.fetch('https://userservice.kugou.com/risk/v1/r_register_dev?' + qs, {
      method: 'POST',
      cookies: false,
      headers: { 'User-Agent': UA },
      body: bodyB64,
      timeout: 7000,
    });
    const data = await res.json();
    const dfid = String((data && data.data && data.data.dfid) || '').trim();
    if (!dfid || dfid === '-') return '';
    return dfid;
  }

  function getAuthPair(ck) {
    const raw = ck !== undefined ? String(ck || '') : savedCookie;
    const uid = getCookieVal(raw, 'userid') || getCookieVal(raw, 'KugooID');
    const token = getCookieVal(raw, 'token') || getCookieVal(raw, 't');
    const mid = getCookieVal(raw, 'KUGOU_API_MID') || getCookieVal(raw, 'kg_mid') || getCookieVal(raw, 'mid') || makeDeviceMid(uid);
    const cookieDfid = getCookieVal(raw, 'dfid') || getCookieVal(raw, 'kg_dfid');
    const dfid = cookieDfid || '-';
    const vipToken = getCookieVal(raw, 'vip_token');
    const vipType = Number(getCookieVal(raw, 'vip_type') || 0) || 0;
    const appScope = getCookieVal(raw, 'coda_kg_appid');
    return { uid, token, mid, dfid, vipToken, vipType, appScope };
  }

  function rejectedSession(payload) {
    const code = Number(payload && (payload.error_code || payload.errcode || payload.err_code));
    return code === 20017 || code === 20018;
  }

  function requireSession(cookie) {
    const auth = getAuthPair(cookie);
    if (!auth.uid || auth.uid === '0' || !auth.token) {
      throw new Error('酷狗未返回完整的账号授权，请重新登录');
    }
    return cookie;
  }

  function buildAndroidHeaders(auth, clienttime, extra) {
    return Object.assign({
      'User-Agent': ANDROID_UA,
      dfid: auth.dfid,
      mid: auth.mid,
      clienttime: String(clienttime),
      'kg-rc': '1',
      'kg-thash': '5d816a0',
      'kg-rec': '1',
      'kg-rf': 'B9EDA08A64250DEFFBCADDEE00F8F25F',
    }, extra || {});
  }

  // 查询已登录用户的官方会员状态与 vip_token（供 /v6/priv_url 与会员徽章使用，按会话缓存 10 分钟）。
  async function fetchVipInfo(ck, resolvedAuth) {
    const auth = resolvedAuth || getAuthPair(ck);
    if (!auth.uid || !auth.token) return { isVip: false, vipType: 0, vipToken: '' };
    const cacheKey = auth.uid + ':' + auth.token;
    if (vipCache && vipCache.key === cacheKey && Date.now() < vipCache.expires) {
      return vipCache.info;
    }
    const fallback = { isVip: auth.vipType > 0, vipType: auth.vipType, vipToken: auth.vipToken };
    try {
      const clienttime = String(Math.floor(Date.now() / 1000));
      const q = buildSignedQuery({
        appid: KUGOU_ANDROID_APPID,
        busi_type: 'concept',
        clienttime,
        clientver: KUGOU_PRIV_VER,
        dfid: auth.dfid,
        mid: auth.mid,
        token: auth.token,
        userid: auth.uid,
        uuid: '-',
      }, true);
      const res = await coda.net.fetch('https://kugouvip.kugou.com/v1/get_union_vip?' + q, {
        cookies: false,
        headers: buildAndroidHeaders(auth, clienttime),
        timeout: 6000,
      });
      const payload = await res.json();
      if (rejectedSession(payload)) {
        return { isVip: false, vipType: 0, vipToken: '', authRejected: true };
      }
      const d = (payload && payload.data) || {};
      const busiList = Array.isArray(d.busi_vip) ? d.busi_vip : [];
      const activeBusi = busiList.find((x) => x && (Number(x.is_vip || 0) === 1 || Number(x.vip_type || 0) > 0)) || busiList[0] || {};
      const reported = d.is_vip != null ? d.is_vip : activeBusi.is_vip;
      const tier = Number(d.vip_type || activeBusi.vip_type || 0) || 0;
      const isVip = reported != null ? Number(reported) === 1 : tier > 0;
      const vipType = isVip ? tier : 0;
      const vipToken = isVip ? String(d.vip_token || activeBusi.vip_token || activeBusi.token || auth.vipToken).trim() : '';
      const info = { isVip, vipType, vipToken };
      vipCache = { key: cacheKey, info, expires: Date.now() + 600000 };
      return info;
    } catch (_e) {
      return fallback;
    }
  }

  function normalizeBitrate(raw) {
    const n = Number(raw || 0) || 0;
    if (n <= 0) return 128000;
    return n < 5000 ? n * 1000 : n;
  }

  function qualityLabelFrom(br, extName) {
    const ext = String(extName || '').toLowerCase();
    if (ext === 'flac' || br >= 700000) return 'lossless';
    if (br >= 300000) return 'exhigh';
    if (br >= 192000) return 'higher';
    return 'standard';
  }

  function pickFirstHttpUrl(listOrStr) {
    if (typeof listOrStr === 'string') listOrStr = [listOrStr];
    if (Array.isArray(listOrStr)) {
      for (let i = 0; i < listOrStr.length; i++) {
        const s = String(listOrStr[i] || '').trim();
        if (/^(?:https?:)?\/\/[^\s/]+/i.test(s)) return normalizeStreamUrl(s);
      }
    }
    return '';
  }

  function buildAudioCandidatePlan(song, requestedQuality) {
    const baseHash = song && song.id ? String(song.id).trim() : '';
    if (!baseHash) return [];
    const extra = (song && song.data) || {};
    const sqHash = String(extra.sqHash || '').trim();
    const hqHash = String(extra.hqHash || '').trim();
    const req = String(requestedQuality || '').toLowerCase();
    const wantLossless = req === 'jymaster' || req === 'hires' || req === 'lossless';
    const wantHigh = wantLossless || req === 'exhigh' || req === 'higher' || !req;
    const raw = [];
    if (wantLossless) {
      raw.push({ hash: sqHash || baseHash, quality: 'flac' });
    }
    if (wantHigh) {
      raw.push({ hash: hqHash || baseHash, quality: '320' });
    }
    raw.push({ hash: baseHash, quality: '128' });
    const seen = {};
    const out = [];
    for (let i = 0; i < raw.length; i++) {
      const h = raw[i].hash.toLowerCase();
      const k = h + ':' + raw[i].quality;
      if (!h || seen[k]) continue;
      seen[k] = true;
      out.push({ hash: h, quality: raw[i].quality });
    }
    return out;
  }

  function parseV5AudioResponse(data, song) {
    if (!data || typeof data !== 'object') return null;
    const url = pickFirstHttpUrl(data.url) || pickFirstHttpUrl(data.backupUrl) || pickFirstHttpUrl(data.backup_url);
    if (!url) return null;
    const br = normalizeBitrate(data.bitRate || data.bitrate || 128);
    const timeLenSec = Number(data.timeLength || data.duration || 0) || 0;
    const durationMs = timeLenSec > 10000 ? timeLenSec : timeLenSec * 1000;
    const songDur = Number((song && song.durationMs) || 0) || 0;
    const isTrial = Number(data.is_free_part || data.free_part || 0) === 1
      || isKugouTrialUrl(url)
      || (durationMs > 0 && durationMs <= 65000 && songDur > 90000);
    return {
      url,
      quality: qualityLabelFrom(br, data.extName || data.extname),
      bitrate: br,
      durationMs: durationMs || undefined,
      isTrial,
      resolvedBy: '酷狗音乐',
    };
  }

  function parsePrivV6AudioResponse(payload, song) {
    const list = payload && Array.isArray(payload.data) ? payload.data : [];
    const songDur = Number((song && song.durationMs) || 0) || 0;
    let trialCandidate = null;
    const nodes = [];
    for (let i = 0; i < list.length; i++) {
      const entry = list[i];
      if (!entry || typeof entry !== 'object') continue;
      nodes.push(entry);
      if (entry.info && typeof entry.info === 'object') nodes.push(Object.assign({}, entry, entry.info));
      if (Array.isArray(entry.relate_goods)) {
        for (let j = 0; j < entry.relate_goods.length; j++) {
          const rg = entry.relate_goods[j];
          if (rg && typeof rg === 'object') {
            nodes.push(rg);
            if (rg.info && typeof rg.info === 'object') nodes.push(Object.assign({}, rg, rg.info));
          }
        }
      }
    }
    let bestFull = null;
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      const url = pickFirstHttpUrl(n.tracker_url) || pickFirstHttpUrl(n.url) || pickFirstHttpUrl(n.backup_url) || pickFirstHttpUrl(n.backupUrl);
      if (!url) continue;
      const br = normalizeBitrate(n.bitrate || n.bitRate || 128);
      const rawDur = Number(n.duration || n.timeLength || 0) || 0;
      const durationMs = rawDur > 10000 ? rawDur : rawDur * 1000;
      const isTrial = Number(n.is_free_part || n.free_part || 0) === 1
        || isKugouTrialUrl(url)
        || (durationMs > 0 && durationMs <= 65000 && songDur > 90000);
      const item = {
        url,
        quality: qualityLabelFrom(br, n.extname || n.extName),
        bitrate: br,
        durationMs: durationMs || undefined,
        isTrial,
        resolvedBy: '酷狗音乐',
      };
      if (!isTrial) {
        if (!bestFull || item.bitrate > bestFull.bitrate) bestFull = item;
      } else if (!trialCandidate) {
        trialCandidate = item;
      }
    }
    return bestFull || trialCandidate;
  }

  async function fetchV5Url(song, hash, kgQuality, auth) {
    const clienttime = String(Math.floor(Date.now() / 1000));
    const albumId = Number((song && (song.albumId || (song.album && song.album.id))) || 0) || 0;
    const albumAudioId = String((song && song.data && song.data.albumAudioId) || '0').trim();
    const params = {
      album_audio_id: /^\d+$/.test(albumAudioId) ? albumAudioId : '0',
      album_id: String(albumId),
      appid: KUGOU_ANDROID_APPID,
      area_code: '1',
      behavior: 'play',
      cdnBackup: '1',
      clienttime,
      clientver: KUGOU_TRACKER_VER,
      cmd: '26',
      dfid: auth.dfid,
      hash: hash.toLowerCase(),
      IsFreePart: '0',
      key: makeTrackerKey(hash, auth.mid, auth.uid, KUGOU_ANDROID_APPID, false),
      mid: auth.mid,
      module: '',
      page_id: '151369488',
      pid: '2',
      pidversion: '3001',
      ppage_id: '463467626,350369493,788954147',
      quality: kgQuality,
      ssa_flag: 'is_fromtrack',
      token: auth.token,
      userid: auth.uid,
      uuid: '-',
      version: KUGOU_TRACKER_VER,
    };
    const q = buildSignedQuery(params, true);
    const res = await coda.net.fetch('https://gateway.kugou.com/v5/url?' + q, {
      cookies: false,
      headers: buildAndroidHeaders(auth, clienttime, { 'x-router': 'trackercdn.kugou.com' }),
      timeout: 8000,
    });
    const data = await res.json();
    return { hit: parseV5AudioResponse(data, song), authRejected: rejectedSession(data) };
  }

  async function fetchPrivUrlV6(song, hash, auth, vipInfo) {
    const nowMs = Date.now();
    const clienttime = String(Math.floor(nowMs / 1000));
    // /v6/priv_url 要求 resource.album_audio_id 必须是字符串类型，传数字会触发 20010 参数错误。
    const albumAudioIdRaw = String((song && song.data && song.data.albumAudioId) || '').trim();
    const albumAudioId = /^\d+$/.test(albumAudioIdRaw) && albumAudioIdRaw !== '0' ? albumAudioIdRaw : '';
    const lowerHash = hash.toLowerCase();
    const uidStr = String(auth.uid || '0').trim() || '0';
    const tokenStr = String(auth.token || '').trim();
    const vipType = tokenStr && vipInfo ? vipInfo.vipType : 0;
    const vipToken = tokenStr && vipInfo ? vipInfo.vipToken : '';
    const bodyObj = {
      area_code: '1',
      behavior: 'play',
      qualities: ['128', '320', 'flac', 'high', 'super'],
      resource: {
        album_audio_id: albumAudioId,
        collect_list_id: '3',
        collect_time: nowMs,
        hash: lowerHash,
        id: 0,
        page_id: 1,
        type: 'audio',
      },
      token: tokenStr,
      tracker_param: {
        all_m: 1,
        auth: '',
        is_free_part: 0,
        key: makeTrackerKey(lowerHash, auth.mid, uidStr, KUGOU_ANDROID_APPID, true),
        module_id: 0,
        need_climax: 1,
        need_xcdn: 1,
        open_time: '',
        pid: '411',
        pidversion: '3001',
        priv_vip_type: String(vipType || 0),
        viptoken: vipToken,
      },
      userid: uidStr,
      vip: vipType,
    };
    const bodyStr = JSON.stringify(bodyObj);
    const queryParams = {
      appid: KUGOU_ANDROID_APPID,
      clienttime,
      clientver: KUGOU_PRIV_VER,
      dfid: auth.dfid,
      mid: auth.mid,
      uuid: '-',
    };
    if (tokenStr) queryParams.token = tokenStr;
    if (uidStr !== '0') queryParams.userid = uidStr;
    const q = buildSignedQuery(queryParams, true, bodyStr);
    const res = await coda.net.fetch('https://gateway.kugou.com/v6/priv_url?' + q, {
      method: 'POST',
      cookies: false,
      body: bodyStr,
      headers: buildAndroidHeaders(auth, clienttime, {
        'Content-Type': 'application/json',
        'x-router': 'tracker.kugou.com',
      }),
      timeout: 8000,
    });
    const payload = await res.json();
    return { hit: parsePrivV6AudioResponse(payload, song), authRejected: rejectedSession(payload) };
  }

  async function searchSongs(keyword, limit, offset) {
    const lim = Math.min(Math.max(Number(limit) || 20, 1), 25);
    const page = Math.floor((Number(offset) || 0) / lim) + 1;
    const res = await coda.net.fetch('http://mobilecdn.kugou.com/api/v3/search/song?format=json&keyword=' + encodeURIComponent(String(keyword || '')) + '&page=' + page + '&pagesize=' + lim, {
      cookies: false, headers: { 'User-Agent': UA }, timeout: 9000,
    });
    const data = await res.json();
    const items = (((data && data.data && data.data.info) || [])).map(parseKugouRow).filter(Boolean);
    return { items, total: items.length, hasMore: false };
  }

  async function searchAlbums(keyword, limit, offset) {
    const lim = Math.min(Math.max(Number(limit) || 15, 1), 25);
    const page = Math.floor((Number(offset) || 0) / lim) + 1;
    const res = await coda.net.fetch('http://mobilecdn.kugou.com/api/v3/search/album?format=json&keyword=' + encodeURIComponent(String(keyword || '')) + '&page=' + page + '&pagesize=' + lim, {
      cookies: false, headers: { 'User-Agent': UA }, timeout: 9000,
    });
    const data = await res.json();
    const items = (((data && data.data && data.data.info) || [])).map((al) => {
      const id = String(al.albumid || '').trim();
      const name = String(al.albumname || '').trim();
      if (!id || !name) return null;
      const artist = String(al.singername || '未知歌手').trim();
      return {
        id, sourceId: 'kugou', sourceName: '酷狗音乐', title: name, name,
        artistId: String(al.singerid || ''), artistName: artist, artists: [artist],
        coverUrl: formatKugouImg(al.imgurl || '', 400),
        publishDate: String(al.publishtime || '').slice(0, 10),
        trackCount: Number(al.songcount || 0) || 0,
      };
    }).filter(Boolean);
    return { items, total: items.length, hasMore: false };
  }

  async function searchPlaylists(keyword, limit, offset) {
    const lim = Math.min(Math.max(Number(limit) || 15, 1), 25);
    const page = Math.floor((Number(offset) || 0) / lim) + 1;
    const res = await coda.net.fetch('http://mobilecdn.kugou.com/api/v3/search/special?format=json&keyword=' + encodeURIComponent(String(keyword || '')) + '&page=' + page + '&pagesize=' + lim, {
      cookies: false, headers: { 'User-Agent': UA }, timeout: 9000,
    });
    const data = await res.json();
    const items = (((data && data.data && data.data.info) || [])).map((pl) => {
      const id = String(pl.specialid || '').trim();
      const name = String(pl.specialname || '').trim();
      if (!id || !name) return null;
      return {
        id, sourceId: 'kugou', sourceName: '酷狗音乐', name, title: name,
        coverUrl: formatKugouImg(pl.imgurl || '', 400),
        creatorName: String(pl.nickname || ''),
        trackCount: Number(pl.songcount || 0) || 0,
        playCount: Number(pl.playcount || 0) || 0,
      };
    }).filter(Boolean);
    return { items, total: items.length, hasMore: false };
  }

  async function searchArtists(keyword, limit) {
    const lim = Math.min(Math.max(Number(limit) || 12, 1), 15);
    const items = [];
    const seen = {};
    try {
      // 优先使用酷狗官方歌手检索接口 + 并发拉取真实歌手高清头像（避免旧版从单曲里拿空 album_sizable_cover 导致头像空白）
      const res = await coda.net.fetch('http://mobilecdn.kugou.com/api/v3/search/singer?format=json&keyword=' + encodeURIComponent(String(keyword || '')) + '&page=1&pagesize=' + lim, {
        cookies: false, headers: { 'User-Agent': UA }, timeout: 4500,
      });
      const data = await res.json();
      const rawList = Array.isArray(data && data.data) ? data.data : ((data && data.data && data.data.info) || []);
      const candidates = rawList.filter((x) => x && x.singerid && x.singername).slice(0, Math.min(lim, 8));
      const enriched = await Promise.all(candidates.map(async (row) => {
        const sid = String(row.singerid);
        const name = String(row.singername || '').trim();
        let img = formatKugouImg(row.imgurl || '', 400);
        let songCount = Number(row.songcount || 0) || 0;
        let albumCount = Number(row.albumcount || 0) || 0;
        if (!img) {
          try {
            const infoRes = await coda.net.fetch('http://mobilecdn.kugou.com/api/v3/singer/info?singerid=' + sid, {
              cookies: false, headers: { 'User-Agent': UA }, timeout: 2500,
            });
            const info = ((await infoRes.json()).data) || {};
            img = formatKugouImg(info.imgurl || '', 400);
            if (!songCount) songCount = Number(info.songcount || 0) || 0;
            if (!albumCount) albumCount = Number(info.albumcount || 0) || 0;
          } catch (_e) {}
        }
        return { id: sid, sourceId: 'kugou', sourceName: '酷狗音乐', name, avatarUrl: img, coverUrl: img, musicSize: songCount, albumSize: albumCount };
      }));
      for (let i = 0; i < enriched.length; i++) {
        const a = enriched[i];
        if (!a || !a.name || seen[a.id]) continue;
        seen[a.id] = true;
        items.push(a);
      }
    } catch (_e) {}
    if (items.length === 0) {
      try {
        const res = await coda.net.fetch('http://mobilecdn.kugou.com/api/v3/search/song?format=json&keyword=' + encodeURIComponent(String(keyword || '')) + '&page=1&pagesize=16', {
          cookies: false, headers: { 'User-Agent': UA }, timeout: 4500,
        });
        const data = await res.json();
        const arr = (data && data.data && data.data.info) || [];
        for (let i = 0; i < arr.length && items.length < lim; i++) {
          const sName = String(arr[i].singername || '').split('、')[0].trim();
          if (!sName || seen[sName]) continue;
          seen[sName] = true;
          const img = formatKugouImg(arr[i].album_sizable_cover || (arr[i].trans_param && arr[i].trans_param.union_cover) || '', 400);
          items.push({ id: sName, sourceId: 'kugou', sourceName: '酷狗音乐', name: sName, avatarUrl: img, coverUrl: img });
        }
      } catch (_e) {}
    }
    return { items, total: items.length, hasMore: false };
  }

  async function getCloudPlaylistTracks(globalCollectionId, expected) {
    const auth = getAuthPair();
    if (!auth.uid || !auth.token) return [];
    const pageSize = 100;
    const tracks = new Map();
    let useAndroid = auth.appScope === KUGOU_ANDROID_APPID;
    async function fetchPage(offset, android) {
      const clienttime = String(android ? Math.floor(Date.now() / 1000) : Date.now());
      const params = {
        appid: android ? KUGOU_ANDROID_APPID : KUGOU_APPID,
        clienttime, clientver: android ? KUGOU_PRIV_VER : KUGOU_CLIENT_VER,
        dfid: auth.dfid, mid: auth.mid, uuid: android ? '-' : auth.mid,
        token: auth.token, userid: auth.uid, global_collection_id: globalCollectionId,
        pagesize: String(pageSize), area_code: '1', begin_idx: String(offset),
      };
      Object.assign(params, android
        ? { mode: '1', personal_switch: '1', plat: '1', type: '1' }
        : { platid: '4', srcappid: KUGOU_SRC_APPID, page: String(1 + Math.floor(offset / pageSize)),
            type: '0', need_sort: '1', module: 'CloudMusic' });
      const q = buildSignedQuery(params, android);
      const res = await coda.net.fetch('https://gateway.kugou.com/pubsongs/v2/get_other_list_file_nofilt?' + q, {
        cookies: false, headers: android ? buildAndroidHeaders(auth, clienttime) : { 'User-Agent': UA }, timeout: 10000,
      });
      const result = await res.json();
      if (!Array.isArray(result && result.data && result.data.songs)) throw new Error('酷狗云端歌单未返回曲目');
      return result.data;
    }

    // 旧会话未记录授权类型，仅首屏兼容旧格式。按原始行数翻页，防止无效行造成偏移偏差。
    let offset = 0;
    let total = Number(expected) || 0;
    while (!total || offset < total) {
      let page = await fetchPage(offset, useAndroid).catch(() => null);
      if (!page && !offset && !auth.appScope) {
        useAndroid = !useAndroid;
        page = await fetchPage(offset, useAndroid).catch(() => null);
      }
      if (!page) {
        if (tracks.size) break;
        throw new Error('酷狗云端歌单加载失败，请检查账号授权');
      }
      const rows = page.songs;
      if (!rows.length) break;
      const before = tracks.size;
      for (const row of rows) {
        const song = parseKugouRow(row);
        if (song) tracks.set(song.id.toLowerCase(), song);
      }
      total = Number(page.total || page.total_count) || total;
      offset += rows.length;
      if (before === tracks.size || (!total && rows.length < pageSize)) break;
    }
    return Array.from(tracks.values());
  }

  async function getPlaylistDetail(entity) {
    const pid = (typeof entity === 'string' ? entity : String((entity && entity.id) || '')).trim();
    if (!pid) return null;
    if (pid.startsWith('collection_') || String(entity.groupId || '').startsWith('kugou:')) {
      const tracks = await getCloudPlaylistTracks(pid, entity.trackCount);
      const name = (entity && entity.name) || '酷狗云端歌单';
      return {
        id: pid, sourceId: 'kugou', sourceName: '酷狗音乐', name, title: name,
        coverUrl: (tracks[0] && tracks[0].coverUrl) || '',
        description: '', trackCount: Number(entity.trackCount) || tracks.length, tracks, songs: tracks,
      };
    }
    try {
      const [infoRes, songRes] = await Promise.all([
        coda.net.fetch('http://mobilecdn.kugou.com/api/v3/special/info?specialid=' + encodeURIComponent(pid), { cookies: false, headers: { 'User-Agent': UA }, timeout: 8000 }).then((r) => r.json()).catch(() => null),
        coda.net.fetch('http://mobilecdn.kugou.com/api/v3/special/song?specialid=' + encodeURIComponent(pid) + '&page=1&pagesize=80', { cookies: false, headers: { 'User-Agent': UA }, timeout: 9000 }).then((r) => r.json()).catch(() => null),
      ]);
      const info = (infoRes && infoRes.data) || {};
      const tracks = (((songRes && songRes.data && songRes.data.info) || [])).map(parseKugouRow).filter(Boolean);
      const name = String(info.specialname || (entity && entity.name) || '酷狗精选歌单').trim();
      return {
        id: pid, sourceId: 'kugou', sourceName: '酷狗音乐', name, title: name,
        coverUrl: formatKugouImg(info.imgurl || '', 400),
        description: String(info.intro || ''),
        trackCount: tracks.length, tracks, songs: tracks,
      };
    } catch (_e) { return null; }
  }

  async function getArtistDetail(entity) {
    const rawId = String((entity && entity.id) || '').trim();
    const fallbackName = String((entity && entity.name) || '').trim();
    if (/^\d+$/.test(rawId) && rawId !== '0') {
      const [infoRes, songsRes, alRes] = await Promise.all([
        coda.net.fetch('http://mobilecdn.kugou.com/api/v3/singer/info?singerid=' + rawId, { cookies: false, headers: { 'User-Agent': UA }, timeout: 8000 }).then((r) => r.json()).catch(() => null),
        coda.net.fetch('http://mobilecdn.kugou.com/api/v3/singer/song?singerid=' + rawId + '&page=1&pagesize=30&sorttype=2', { cookies: false, headers: { 'User-Agent': UA }, timeout: 8000 }).then((r) => r.json()).catch(() => null),
        coda.net.fetch('http://mobilecdn.kugou.com/api/v3/singer/album?singerid=' + rawId + '&page=1&pagesize=20', { cookies: false, headers: { 'User-Agent': UA }, timeout: 8000 }).then((r) => r.json()).catch(() => null),
      ]);
      const info = (infoRes && infoRes.data) || {};
      const name = String(info.singername || fallbackName || '').trim();
      if (name) {
        const avatarUrl = formatKugouImg(info.imgurl || '', 400);
        const hotSongs = (((songsRes && songsRes.data && songsRes.data.info) || [])).map(parseKugouRow).filter(Boolean);
        const albums = (((alRes && alRes.data && alRes.data.info) || [])).map((al) => {
          const aid = String(al.albumid || '').trim();
          const aname = String(al.albumname || '').trim();
          if (!aid || !aname) return null;
          return {
            id: aid, sourceId: 'kugou', sourceName: '酷狗音乐', title: aname, name: aname,
            artistId: rawId, artistName: name, artists: [name],
            coverUrl: formatKugouImg(al.imgurl || '', 400),
            publishDate: String(al.publishtime || '').slice(0, 10),
          };
        }).filter(Boolean);
        const briefDesc = String(info.intro || '').trim();
        return {
          id: rawId, sourceId: 'kugou', sourceName: '酷狗音乐', name, aliases: [],
          avatarUrl, coverUrl: avatarUrl,
          musicSize: Number(info.songcount || hotSongs.length) || hotSongs.length,
          albumSize: Number(info.albumcount || albums.length) || albums.length,
          briefDesc, artist: { id: rawId, name, coverUrl: avatarUrl, description: briefDesc },
          hotSongs, songs: hotSongs, albums,
        };
      }
    }
    const query = fallbackName || rawId;
    if (!query) return null;
    const [songRes, alRes] = await Promise.all([
      searchSongs(query, 24, 0).catch(() => ({ items: [] })),
      searchAlbums(query, 16, 0).catch(() => ({ items: [] })),
    ]);
    const hotSongs = songRes.items || [];
    const albums = alRes.items || [];
    const cover = (hotSongs[0] && hotSongs[0].coverUrl) || (albums[0] && albums[0].coverUrl) || '';
    return {
      id: rawId || query, sourceId: 'kugou', sourceName: '酷狗音乐', name: query, aliases: [],
      avatarUrl: cover, coverUrl: cover, musicSize: hotSongs.length, albumSize: albums.length,
      briefDesc: '', artist: { id: rawId || query, name: query, coverUrl: cover, description: '' },
      hotSongs, songs: hotSongs, albums,
    };
  }

  async function getAlbumDetail(entity) {
    let albumId = String((entity && entity.id) || '').trim();
    const fallbackName = String((entity && entity.name) || '').trim();
    if (!/^\d+$/.test(albumId) || albumId === '0') {
      const q = fallbackName || albumId;
      if (!q) return null;
      const hits = (await searchAlbums(q, 5, 0)).items || [];
      if (!hits[0]) return null;
      albumId = hits[0].id;
    }
    const [infoRes, songRes] = await Promise.all([
      coda.net.fetch('http://mobilecdn.kugou.com/api/v3/album/info?albumid=' + albumId, { cookies: false, headers: { 'User-Agent': UA }, timeout: 8000 }).then((r) => r.json()).catch(() => null),
      coda.net.fetch('http://mobilecdn.kugou.com/api/v3/album/song?albumid=' + albumId + '&page=1&pagesize=60', { cookies: false, headers: { 'User-Agent': UA }, timeout: 9000 }).then((r) => r.json()).catch(() => null),
    ]);
    const info = (infoRes && infoRes.data) || {};
    const title = String(info.albumname || fallbackName || '').trim();
    if (!title) return null;
    const coverUrl = formatKugouImg(info.imgurl || '', 400);
    const artistName = String(info.singername || '未知歌手').trim();
    const songs = (((songRes && songRes.data && songRes.data.info) || [])).map((row) => {
      const s = parseKugouRow(row);
      if (s && !s.coverUrl) s.coverUrl = coverUrl;
      return s;
    }).filter(Boolean);
    const description = String(info.intro || '').trim();
    return {
      id: albumId, sourceId: 'kugou', sourceName: '酷狗音乐', title, name: title, coverUrl,
      artistId: String(info.singerid || ''), artistName, artists: [artistName],
      publishDate: String(info.publishtime || '').slice(0, 10), company: String(info.publishcompany || ''),
      description, trackCount: songs.length,
      album: { id: albumId, title, coverUrl, description }, songs, tracks: songs,
    };
  }

  const source = {
    id: 'kugou',
    capabilities: {
      'recommendations@1': {
        async getRecommendations() {
          const [rankRes, plRes] = await Promise.all([
            coda.net.fetch('http://mobilecdn.kugou.com/api/v3/rank/song?rankid=8888&page=1&pagesize=18&json=true', {
              cookies: false, headers: { 'User-Agent': UA }, timeout: 8000,
            }).then((r) => r.json()).catch(() => null),
            coda.net.fetch('http://m.kugou.com/plist/index&json=true', {
              cookies: false, headers: { 'User-Agent': UA }, timeout: 8000,
            }).then((r) => r.json()).catch(() => null),
          ]);
          const songs = (((rankRes && rankRes.data && rankRes.data.info) || [])).map(parseKugouRow).filter(Boolean);
          const playlists = (((plRes && plRes.plist && plRes.plist.list && plRes.plist.list.info) || [])).slice(0, 14).map((it) => {
            const id = String(it.specialid || '').trim();
            const name = String(it.specialname || '').trim();
            if (!id || !name) return null;
            return {
              id, sourceId: 'kugou', sourceName: '酷狗音乐', name, title: name,
              coverUrl: formatKugouImg(it.imgurl || '', 400),
              copywriter: String(it.username || '酷狗精选'),
              playCount: Number(it.playcount || 0) || 0,
              trackCount: Number(it.songcount || 0) || 0,
              isPersonalized: false,
            };
          }).filter(Boolean);
          return { songs, playlists, albums: [] };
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
      'search@1': { searchSongs, searchArtists, searchAlbums, searchPlaylists },
      'catalog@1': { getPlaylistDetail, getArtistDetail, getAlbumDetail },
      'playback.audio@1': {
        async getTrackQualities() {
          const auth = getAuthPair();
          const loggedIn = Boolean(auth.uid && auth.token);
          return [
            { id: 'lossless', label: '无损音质', detail: 'FLAC 16bit（登录 VIP）', badge: 'FLAC', bitrateKbps: 999, requiresVip: true, available: true, selectable: true, reason: loggedIn ? undefined : '需登录酷狗会员' },
            { id: 'exhigh', label: '极高音质', detail: '320 kbps（登录可用）', badge: '320k', bitrateKbps: 320, requiresVip: true, available: true, selectable: true, reason: loggedIn ? undefined : '需登录酷狗账号' },
            { id: 'standard', label: '标准音质', detail: '128 kbps', badge: '128k', bitrateKbps: 128, requiresVip: false, available: true, selectable: true },
          ];
        },
        async getAudioSource(song, quality) {
          const hash = song && song.id ? String(song.id).trim() : '';
          if (!hash) return { unavailable: true, reason: 'unavailable', message: '酷狗音乐缺少有效的音频 Hash' };
          const auth = getAuthPair();
          let trialFallback = null;
          let authRejected = Boolean(savedCookie && (!auth.uid || !auth.token));
          let received = false;
          if (auth.uid && auth.token) {
            const plan = buildAudioCandidatePlan(song, quality);
            for (let i = 0; i < plan.length; i++) {
              try {
                const resV5 = await fetchV5Url(song, plan[i].hash, plan[i].quality, auth);
                received = true;
                if (resV5.authRejected) { authRejected = true; break; }
                if (resV5.hit && !resV5.hit.isTrial) return resV5.hit;
                if (resV5.hit && !trialFallback) trialFallback = resV5.hit;
              } catch (_e) {}
            }
            if (!authRejected) {
              try {
                const vipInfo = await fetchVipInfo(savedCookie, auth);
                if (vipInfo && vipInfo.authRejected) {
                  authRejected = true;
                } else {
                  const privHashes = [plan[0].hash];
                  if (hash.toLowerCase() !== plan[0].hash) privHashes.push(hash.toLowerCase());
                  for (let j = 0; j < privHashes.length; j++) {
                    const resV6 = await fetchPrivUrlV6(song, privHashes[j], auth, vipInfo);
                    received = true;
                    if (resV6.authRejected) { authRejected = true; break; }
                    if (resV6.hit && !resV6.hit.isTrial) return resV6.hit;
                    if (resV6.hit && !trialFallback) trialFallback = resV6.hit;
                  }
                }
              } catch (_e) {}
            }
          }
          // 公开曲目保留兼容入口。被拒的凭据不再转发，试听也不能掩盖重新授权提示。
          let h5Privilege = 0;
          try {
            const headers = { 'User-Agent': UA };
            if (savedCookie && !authRejected) headers.Cookie = savedCookie;
            const res = await coda.net.fetch('https://m.kugou.com/app/i/getSongInfo.php?cmd=playInfo&hash=' + encodeURIComponent(hash), {
              cookies: false, headers, timeout: 1800,
            });
            const data = await res.json();
            received = true;
            h5Privilege = Number(data && data.privilege) || 0;
            const hit = parseV5AudioResponse(data, song);
            if (hit && !hit.isTrial) return hit;
            if (hit && !trialFallback) trialFallback = hit;
          } catch (_e) {}
          if (authRejected) {
            return { unavailable: true, reason: 'login_required', message: '酷狗未接受当前播放授权，请在插件中心重新扫码登录' };
          }
          if (!auth.uid || !auth.token) {
            try {
              const guest = { uid: '0', token: '', mid: auth.mid, dfid: auth.dfid };
              const result = await fetchPrivUrlV6(song, hash.toLowerCase(), guest, null);
              received = true;
              if (result.hit && !result.hit.isTrial) return result.hit;
              if (result.hit && !trialFallback) trialFallback = result.hit;
            } catch (_e) {}
          }
          if (trialFallback) return trialFallback;
          if (!received) {
            return { unavailable: true, reason: 'network_error', message: '酷狗播放服务暂时无法连接，请稍后重试' };
          }
          return h5Privilege >= 8 || Number(song && song.fee) === 1
            ? { unavailable: true, reason: 'vip_required', message: '酷狗音乐该曲目需要平台会员或受版权限制，请登录对应账号后重试' }
            : { unavailable: true, reason: 'copyright_restricted', message: '酷狗音乐该曲目暂不可播放或受版权保护' };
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
          const mid = makeDeviceMid(devToken);
          let dfid = '-';
          try {
            const reg = await registerDeviceDfid(mid, '0', devToken);
            if (reg) dfid = reg;
          } catch (_e) {}
          // 采用 appid=1001 申请二维码 + 授权目标 appid=1005，换取可直接访问官方 VIP 音频与会员接口的客户端 Token。
          const qrcodeTxt = 'https://h5.kugou.com/apps/loginQRCode/html/index.html?appid=' + KUGOU_ANDROID_APPID + '&';
          const q = buildSignedQuery({
            appid: KUGOU_QR_APPID, clienttime: String(Math.floor(Date.now() / 1000)), clientver: KUGOU_CLIENT_VER,
            dfid, mid, plat: '4', qrcode_txt: qrcodeTxt, srcappid: KUGOU_SRC_APPID, type: '1', uuid: devToken,
          }, false);
          const res = await coda.net.fetch('https://login-user.kugou.com/v2/qrcode?' + q, {
            cookies: false, headers: { 'User-Agent': UA, Referer: 'https://www.kugou.com/' }, timeout: 10000,
          });
          const data = await res.json();
          const qrKey = String((data && data.data && data.data.qrcode) || '').trim();
          if (!qrKey) throw new Error('酷狗二维码生成失败（错误码 ' + String(data.error_code || -1) + '）');
          const img = data.data && data.data.qrcode_img ? stripDataUrl(data.data.qrcode_img) : null;
          qrSessions[qrKey] = { mid, dfid, uuid: devToken, nickname: null, avatarUrl: null };
          return { key: qrKey, url: qrcodeTxt + 'qrcode=' + qrKey, imageBase64: img, prompt: '请打开手机酷狗音乐 App 扫描二维码并确认登录' };
        },
        async checkLogin(key) {
          const sess = qrSessions[key];
          if (!sess) return { status: 'expired', message: '二维码已过期，请重新扫码' };
          const q = buildSignedQuery({
            appid: KUGOU_ANDROID_APPID, clienttime: String(Math.floor(Date.now() / 1000)), clientver: KUGOU_CLIENT_VER,
            dfid: sess.dfid || '-', mid: sess.mid, plat: '4', qrcode: key, srcappid: KUGOU_SRC_APPID, uuid: sess.uuid,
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
            if (inner.vip_token) parts.push('vip_token=' + String(inner.vip_token).trim());
            if (Number(inner.vip_type || 0) > 0) parts.push('vip_type=' + String(inner.vip_type));
            if (sess.mid) parts.push('KUGOU_API_MID=' + sess.mid);
            if (sess.dfid && sess.dfid !== '-') parts.push('dfid=' + sess.dfid);
            parts.push('coda_kg_appid=' + KUGOU_ANDROID_APPID);
            if (nick) parts.push('coda_kg_nick=' + encodeURIComponent(nick));
            if (pic) parts.push('coda_kg_avatar=' + encodeURIComponent(pic));
            if (setCookies) parts.push(setCookies);
            const cookie = requireSession(parts.join('; '));
            savedCookie = cookie;
            vipCache = null;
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
          if (inner.vip_token) parts.push('vip_token=' + String(inner.vip_token).trim());
          if (Number(inner.vip_type || 0) > 0) parts.push('vip_type=' + String(inner.vip_type));
          if (mid) parts.push('KUGOU_API_MID=' + mid);
          if (nick) parts.push('coda_kg_nick=' + encodeURIComponent(nick));
          if (pic) parts.push('coda_kg_avatar=' + encodeURIComponent(pic));
          if (setCookies) parts.push(setCookies);
          parts.push('coda_kg_appid=' + KUGOU_ANDROID_APPID);
          const cookie = requireSession(parts.join('; '));
          savedCookie = cookie;
          vipCache = null;
          return { ok: true, nickname: nick || '酷狗听友', avatarUrl: pic || null, credentials: { cookie } };
        },
        restoreSession(creds) {
          savedCookie = String((creds && creds.cookie) || '').trim();
          vipCache = null;
        },
        getProfile(creds) {
          const ck = String((creds && creds.cookie) || savedCookie || '').trim();
          const { uid, token } = getAuthPair(ck);
          if (!uid || uid === '0' || !token) return null;
          let nick = '';
          try { nick = decodeURIComponent(getCookieVal(ck, 'coda_kg_nick')); } catch (_e) {}
          let av = '';
          try { av = decodeURIComponent(getCookieVal(ck, 'coda_kg_avatar')); } catch (_e) {}
          return { id: uid, userId: uid, nickname: nick || (uid ? '酷狗用户 ' + uid : '酷狗听友'), avatarUrl: av.startsWith('http') ? av : '' };
        },
        async getMembership(creds) {
          const ck = String((creds && creds.cookie) || savedCookie || '').trim();
          if (!ck) return null;
          const info = await fetchVipInfo(ck);
          if (!info.isVip) return null;
          return { isVip: true, label: info.vipType >= 6 ? '酷狗 SVIP' : '酷狗 VIP' };
        },
        logout() {
          savedCookie = '';
          vipCache = null;
        },
      },
      'library@1': {
        async getUserPlaylists() {
          const auth = getAuthPair();
          if (!auth.uid || !auth.token) return [];
          const playlists = [];
          const bodyStr = JSON.stringify({ userid: auth.uid, token: auth.token, total_ver: 979, type: 2, page: 1, pagesize: 80 });
          const fetchAndroidList = async () => {
            const clienttime = String(Math.floor(Date.now() / 1000));
            const q = buildSignedQuery({
              appid: KUGOU_ANDROID_APPID, clienttime, clientver: KUGOU_PRIV_VER,
              dfid: auth.dfid, mid: auth.mid, plat: '1', token: auth.token, userid: auth.uid, uuid: '-',
            }, true, bodyStr);
            const res = await coda.net.fetch('https://gateway.kugou.com/v7/get_all_list?' + q, {
              method: 'POST', cookies: false, body: bodyStr, timeout: 10000,
              headers: buildAndroidHeaders(auth, clienttime, { 'Content-Type': 'application/json', 'x-router': 'cloudlist.service.kugou.com', 'kg-tid': '36' }),
            });
            return await res.json();
          };
          const fetchWebList = async () => {
            const q = buildSignedQuery({
              appid: KUGOU_APPID, clienttime: String(Date.now()), clientver: KUGOU_CLIENT_VER,
              dfid: auth.dfid || '-', mid: auth.mid, uuid: auth.mid, platid: '4', srcappid: KUGOU_SRC_APPID, token: auth.token, userid: auth.uid,
            }, false, bodyStr);
            const res = await coda.net.fetch('https://gateway.kugou.com/v7/get_all_list?' + q, {
              method: 'POST', cookies: false, body: bodyStr, timeout: 10000,
              headers: { 'User-Agent': UA, 'Content-Type': 'application/json', 'x-router': 'cloudlist.service.kugou.com', 'kg-tid': '36' },
            });
            return await res.json();
          };
          const request = auth.appScope === KUGOU_ANDROID_APPID ? fetchAndroidList : fetchWebList;
          let data = await request().catch(() => null);
          if (!auth.appScope && !Array.isArray(data && data.data && data.data.info)) {
            data = await fetchAndroidList().catch(() => null);
          }
          const list = data && data.data && data.data.info;
          if (!Array.isArray(list)) throw new Error('歌单列表加载失败');
          list.forEach((it) => {
            const gid = String(it.global_collection_id || '').trim();
            const name = String(it.name || '').trim();
            const count = Number(it.count || 0) || 0;
            if (!gid || !name) return;
            if (count === 0 && name === '默认收藏') return;
            const isSubscribed = Number(it.source || 1) === 2;
            playlists.push({
              id: gid, sourceId: 'kugou', sourceName: '酷狗音乐', name,
              coverUrl: formatKugouImg(it.pic || '', 400),
              trackCount: count,
              creatorName: String(it.list_create_username || ''),
              groupId: isSubscribed ? 'kugou:subscribed' : 'kugou:created',
              groupName: isSubscribed ? '收藏的歌单' : '创建的歌单',
              groupOrder: isSubscribed ? 20 : 10,
              isSubscribed,
            });
          });
          return playlists;
        },
        async getUserLibrary() {
          const playlists = await library.getUserPlaylists();
          const liked = playlists.find((pl) => !pl.isSubscribed && /^我喜欢(的音乐|的歌曲)?$/.test(pl.name))
            || playlists.find((pl) => !pl.isSubscribed && pl.name.includes('喜欢'));
          const likedSongs = liked ? await getCloudPlaylistTracks(liked.id, liked.trackCount) : [];
          return { sourceId: 'kugou', playlists, playlistGroups: summarizeGroups(playlists), likedSongs, albums: [], artists: [], recentSongs: [] };
        },
        async getLikedSongs() { return (await library.getUserLibrary()).likedSongs; },
      },
    },
  };
  // 一些宿主会脱离原对象调用能力方法，使用闭包保留资料库引用。
  const library = source.capabilities['library@1'];
  coda.sources.register(source);
}

module.exports = { activate };
