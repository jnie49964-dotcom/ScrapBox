// ScrapBox Rust+ 登录页全自动接管脚本（ISOLATED world，无需手动点击）
(() => {
  const SOURCE_TAG = 'scrapbox-rp-hook';
  const BANNER_HOST_ID = 'scrapbox-rp-banner-host';
  let handledPayload = '';

  function hasValidCredentials(obj) {
    if (!obj || typeof obj !== 'object') return false;
    const entries = Object.entries(obj);
    const hasToken = entries.some(
      ([k, v]) => /^(token|authtoken|rustplus_auth_token|auth_token)$/i.test(k) && String(v || '').length >= 16
    );
    const hasSteamId = entries.some(
      ([k, v]) => /^(steamid|playerid|steam_id)$/i.test(k) && /7656\d{13}/.test(String(v || ''))
    );
    if (hasToken && hasSteamId) return true;
    for (const nestedKey of ['rust', 'data', 'auth', 'credentials', 'pairing']) {
      if (obj[nestedKey] && typeof obj[nestedKey] === 'object' && hasValidCredentials(obj[nestedKey])) {
        return true;
      }
    }
    return false;
  }

  /** 在页面顶部挂载进度横幅（全用 textContent 防 XSS） */
  function renderBanner(state, detailText, onRetry) {
    const old = document.getElementById(BANNER_HOST_ID);
    if (old) old.remove();

    const host = document.createElement('div');
    host.id = BANNER_HOST_ID;
    host.style.cssText =
      'position:fixed;top:14px;left:50%;transform:translateX(-50%);z-index:2147483647;font-family:system-ui,-apple-system,Segoe UI,sans-serif;';

    const shadow = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = `
      .banner {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 14px;
        min-width: 360px;
        max-width: min(720px, calc(100vw - 28px));
        background: #151514;
        color: #f3f2ef;
        border: 1px solid #35332f;
        border-top: 2px solid #e8743b;
        border-radius: 10px;
        padding: 12px 15px;
        box-shadow: 0 14px 36px rgba(0, 0, 0, 0.6);
        font-size: 13px;
      }
      .left {
        display: flex;
        flex-direction: column;
        gap: 3px;
      }
      .title {
        display: flex;
        align-items: center;
        gap: 8px;
        font-weight: 700;
      }
      .dot {
        width: 8px;
        height: 8px;
        border-radius: 50%;
        flex-shrink: 0;
        background: #eab308;
      }
      .dot.ok {
        background: #4ade80;
        box-shadow: 0 0 8px rgba(74, 222, 128, 0.7);
      }
      .dot.err {
        background: #f87171;
      }
      .sub {
        font-size: 12px;
        color: #b3b0a8;
        line-height: 1.45;
      }
      .actions {
        display: flex;
        align-items: center;
        gap: 8px;
        flex-shrink: 0;
      }
      button {
        border-radius: 6px;
        border: 1px solid #3a3833;
        background: #232220;
        color: #f3f2ef;
        font-size: 12px;
        font-weight: 600;
        padding: 6px 11px;
        cursor: pointer;
      }
      button.primary {
        background: #e8743b;
        border-color: #e8743b;
        color: #151514;
      }
      button:hover { opacity: 0.92; }
    `;

    const banner = document.createElement('div');
    banner.className = 'banner';

    const left = document.createElement('div');
    left.className = 'left';

    const title = document.createElement('div');
    title.className = 'title';
    const dot = document.createElement('span');
    dot.className = `dot ${state === 'ok' ? 'ok' : state === 'err' ? 'err' : ''}`;
    const titleTxt = document.createElement('span');
    titleTxt.textContent =
      state === 'working'
        ? 'ScrapBox 正在自动完成 Rust+ 配置…'
        : state === 'ok'
          ? 'ScrapBox Rust+ 自动配置完成'
          : 'ScrapBox 自动配置部分受阻';
    title.append(dot, titleTxt);

    const sub = document.createElement('div');
    sub.className = 'sub';
    sub.textContent = detailText;
    left.append(title, sub);

    const actions = document.createElement('div');
    actions.className = 'actions';
    if (onRetry) {
      const retryBtn = document.createElement('button');
      retryBtn.className = 'primary';
      retryBtn.textContent = '重试';
      retryBtn.addEventListener('click', onRetry);
      actions.appendChild(retryBtn);
    }
    const closeBtn = document.createElement('button');
    closeBtn.textContent = '收起';
    closeBtn.addEventListener('click', () => host.remove());
    actions.appendChild(closeBtn);

    banner.append(left, actions);
    shadow.append(style, banner);
    document.documentElement.appendChild(host);
  }

  /** 自动提交捕获到的登录 JSON，免除用户任何复制或点击操作 */
  function autoRegisterAndSync(rawPayload) {
    if (!rawPayload || rawPayload === handledPayload) return;
    handledPayload = rawPayload;

    const run = () => {
      renderBanner('working', '正在自动同步 Steam 凭证并注册游戏内配对推送通道…');
      chrome.runtime.sendMessage({ type: 'AUTH_CAPTURED', raw: rawPayload }, (resp) => {
        if (chrome.runtime.lastError || !resp?.ok) {
          const err = chrome.runtime.lastError?.message || resp?.error || '自动同步失败';
          renderBanner('err', err, run);
          return;
        }
        const pushOk = resp.push?.ok;
        const syncOk = resp.sync?.ok;
        if (pushOk && syncOk) {
          renderBanner(
            'ok',
            '已自动同步到 ScrapBox.exe 并开启游戏内配对监听。现在回 Rust 按 ESC → Rust+ → 配对服务器即可全自动连接！'
          );
        } else if (pushOk && resp.sync?.desktopOffline) {
          renderBanner(
            'ok',
            '登录凭证与配对推送通道已就绪！请打开 ScrapBox.exe，之后在游戏内点「配对」即可自动同步连接。'
          );
        } else if (!pushOk) {
          renderBanner(
            'err',
            `登录凭证已保存，但游戏内配对推送注册失败：${resp.push?.error || '请检查网络后重试'}`,
            run
          );
        } else {
          renderBanner('ok', '自动配置完成，可回游戏内按 ESC → Rust+ 进行配对。');
        }
      });
    };

    run();
  }

  /** 使用括号平衡扫描提取独立 JSON 对象块，避免跨块贪婪匹配 */
  function extractBalancedJsonBlocks(text, minLen = 20, maxLen = 8192) {
    const blocks = [];
    let depth = 0;
    let start = -1;
    let inString = false;
    let escaped = false;

    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }

      if (ch === '"' && depth > 0) {
        inString = true;
        continue;
      }
      if (ch === '{') {
        if (depth === 0) start = i;
        depth += 1;
      } else if (ch === '}' && depth > 0) {
        depth -= 1;
        if (depth === 0 && start >= 0) {
          const len = i - start + 1;
          if (len >= minLen && len <= maxLen) {
            blocks.push(text.slice(start, i + 1));
          }
          start = -1;
        }
      }
    }
    return blocks;
  }

  /** 兜底扫描页面文本中的登录 JSON */
  function scanPageForCredentials() {
    if (handledPayload) return;
    const candidates = [];
    document.querySelectorAll('pre, code').forEach((el) => {
      if (el.textContent) candidates.push(el.textContent);
    });
    if (document.body?.innerText && document.body.innerText.length < 32768) {
      candidates.push(document.body.innerText);
    }

    for (const chunk of candidates) {
      const matches = extractBalancedJsonBlocks(chunk);
      for (const m of matches) {
        if (!/token/i.test(m) || !/7656\d{13}/.test(m)) continue;
        try {
          const parsed = JSON.parse(m);
          if (hasValidCredentials(parsed)) {
            autoRegisterAndSync(JSON.stringify(parsed));
            return;
          }
        } catch {
          // 忽略非完整 JSON
        }
      }
    }
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window || event.origin !== 'https://companion-rust.facepunch.com') return;
    if (event.data?.source !== SOURCE_TAG) return;
    const payload = String(event.data?.payload || '').trim();
    if (!payload) return;
    try {
      const parsed = JSON.parse(payload);
      if (hasValidCredentials(parsed)) {
        autoRegisterAndSync(payload);
      }
    } catch {
      // 忽略异常格式
    }
  });

  scanPageForCredentials();
  const observer = new MutationObserver(() => scanPageForCredentials());
  if (document.documentElement) {
    observer.observe(document.documentElement, { childList: true, subtree: true });
    setTimeout(() => observer.disconnect(), 120000);
  }
})();
