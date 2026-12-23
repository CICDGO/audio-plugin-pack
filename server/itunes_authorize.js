// 插件专属授权页面只调用官方 SDK，拒绝任意回调地址、跨来源投递及过期请求。

(() => {
  const params = new URLSearchParams(location.hash.slice(1));
  history.replaceState(null, '', location.pathname);
  const state = params.get('state');
  const client = params.get('client');
  const origin = params.get('origin');
  const grant = document.getElementById('grant');
  const cancel = document.getElementById('cancel');
  const notice = document.getElementById('notice');
  const deadline = Date.now() + 300000;
  const opener = window.opener;
  let finished = false;

  function expire() {
    finished = true;
    grant.disabled = cancel.disabled = true;
    notice.textContent = '本次授权已超时，请关闭窗口后重试。';
  }

  function finish(result) {
    if (finished) return;
    if (Date.now() >= deadline) return expire();
    finished = true;
    grant.disabled = cancel.disabled = true;
    notice.textContent = result.error ? '已取消授权。' : '正在返回播放器验证账号…';
    if (client === 'web') {
      if (opener.closed) {
        notice.textContent = '播放器已关闭，请返回播放器重新发起授权。';
        return;
      }
      opener.postMessage({ type: 'codaomni-auth', state, ...result }, origin);
    } else {
      location.replace('codaomni-auth://complete#' + new URLSearchParams({ state, ...result }));
    }
  }

  async function prepare() {
    const web = client === 'web' && origin && opener;
    const native = client === 'native' && !params.has('origin') && !opener;
    if (window.top !== window || (!web && !native) || !/^[a-f0-9]{32}$/.test(state || '') ||
        [...params].length !== (web ? 3 : 2)) throw new Error();
    const res = await fetch('./config', { cache: 'no-store', credentials: 'omit', redirect: 'error' });
    if (!res.ok) throw new Error();
    const cfg = await res.json();
    if (cfg.origin !== location.origin || (web && !cfg.clients.includes(origin)) ||
        cfg.expiresAt <= deadline || !cfg.developerToken) throw new Error();
    if (finished) return;
    cancel.disabled = false;
    cancel.onclick = () => finish({ error: 'cancelled' });
    await new Promise((resolve, reject) => {
      const sdk = document.createElement('script');
      sdk.src = 'https://js-cdn.music.apple.com/musickit/v3/musickit.js';
      sdk.onerror = reject;
      document.addEventListener('musickitloaded', resolve, { once: true });
      document.head.appendChild(sdk);
    });
    if (finished) return;
    await MusicKit.configure({ developerToken: cfg.developerToken, app: { name: 'Community Music', build: '1.2.0' } });
    const music = MusicKit.getInstance();
    if (finished) return;
    notice.textContent = web ? '授权结果将返回 ' + origin : '授权完成后将返回发起请求的播放器插件。';
    grant.disabled = false;
    grant.onclick = async () => {
      if (grant.disabled || finished) return;
      if (Date.now() >= deadline) return expire();
      grant.disabled = true;
      notice.textContent = '请在 Apple 页面完成授权。';
      try {
        // 直接在用户点击事件中启动 SDK，避免弹窗被浏览器阻止。
        const token = await music.authorize();
        if (typeof token !== 'string' || !/^[^\s;\x00-\x1f\x7f]{20,8180}$/.test(token)) throw new Error();
        finish({ credential: 'musickit-v1:' + token });
      } catch {
        if (finished) return;
        notice.textContent = '尚未完成授权，请检查账号、弹窗权限或网络后重试。';
        grant.disabled = false;
      }
    };
  }

  setTimeout(expire, 300000);
  prepare().catch(() => {
    if (!finished) notice.textContent = '授权配置或请求无效，或官方组件暂时不可用。请关闭此窗口后重试。';
  });
})();
