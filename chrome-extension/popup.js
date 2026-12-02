// ScrapBox Rust+ 自动连接弹窗控制逻辑

const FACEPUNCH_LOGIN_URL = 'https://companion-rust.facepunch.com/login';

const el = {
  desktopBadge: document.getElementById('desktopBadge'),
  desktopBadgeText: document.getElementById('desktopBadgeText'),
  step1Dot: document.getElementById('step1Dot'),
  step2Dot: document.getElementById('step2Dot'),
  step3Dot: document.getElementById('step3Dot'),
  authState: document.getElementById('authState'),
  authDetail: document.getElementById('authDetail'),
  loginBtn: document.getElementById('loginBtn'),
  pushState: document.getElementById('pushState'),
  pushDetail: document.getElementById('pushDetail'),
  pushActions: document.getElementById('pushActions'),
  retryPushBtn: document.getElementById('retryPushBtn'),
  syncState: document.getElementById('syncState'),
  syncDetail: document.getElementById('syncDetail'),
  syncNowBtn: document.getElementById('syncNowBtn'),
  historyList: document.getElementById('historyList'),
  refreshBtn: document.getElementById('refreshBtn'),
  clearBtn: document.getElementById('clearBtn'),
  footHint: document.getElementById('footHint'),
};

function sendBg(msg) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(msg, (resp) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message });
        return;
      }
      resolve(resp || { ok: false, error: '无响应' });
    });
  });
}

function maskSteamId(id) {
  const s = String(id || '');
  if (s.length < 10) return s || '未知';
  return `${s.slice(0, 4)}••••••${s.slice(-4)}`;
}

function formatAgo(ts) {
  if (!ts) return '';
  const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (sec < 60) return '刚刚';
  if (sec < 3600) return `${Math.floor(sec / 60)} 分钟前`;
  if (sec < 86400) return `${Math.floor(sec / 3600)} 小时前`;
  return `${Math.floor(sec / 86400)} 天前`;
}

function setTag(node, text, cls) {
  node.textContent = text;
  node.className = `tag ${cls || ''}`.trim();
}

function setStepDot(node, state) {
  node.className = `step-num ${state || ''}`.trim();
}

function renderState(resp) {
  const store = resp?.store || {};
  const desktop = resp?.desktop || { online: false };

  // 顶部桌面端状态
  if (desktop.online) {
    el.desktopBadge.className = 'badge is-ok';
    el.desktopBadgeText.textContent = desktop.rustplus?.connected ? '桌面端已连接 Rust+' : 'ScrapBox.exe 在线';
  } else {
    el.desktopBadge.className = 'badge is-warn';
    el.desktopBadgeText.textContent = '未检测到桌面端';
  }

  // 第 1 步：Steam 登录凭证
  if (store.auth?.steamId && store.auth?.authToken) {
    setStepDot(el.step1Dot, 'is-ok');
    setTag(el.authState, '已自动获取', 'is-ok');
    el.authDetail.textContent = `SteamID：${maskSteamId(store.auth.steamId)}（${formatAgo(store.auth.capturedAt)}捕获）`;
    el.loginBtn.textContent = '重新登录 / 刷新令牌';
    el.loginBtn.className = 'btn btn-ghost';
  } else {
    setStepDot(el.step1Dot, 'is-active');
    setTag(el.authState, '未登录', '');
    el.authDetail.textContent = '点下方按钮完成 Steam 登录后，插件会自动接管令牌，无需复制任何内容。';
    el.loginBtn.textContent = '打开官方登录（自动获取）';
    el.loginBtn.className = 'btn btn-primary';
  }

  // 第 2 步：GCM + Expo + Facepunch 推送监听
  const pushStatus = store.push?.status || 'idle';
  if (pushStatus === 'ready') {
    setStepDot(el.step2Dot, 'is-ok');
    setTag(el.pushState, '监听中', 'is-ok');
    el.pushDetail.textContent = '已注册推送通道。回 Rust 游戏按 ESC → Rust+ → 配对服务器，插件将自动捕获。';
    el.pushActions.style.display = 'none';
  } else if (pushStatus === 'registering') {
    setStepDot(el.step2Dot, 'is-active');
    setTag(el.pushState, '注册中…', 'is-warn');
    el.pushDetail.textContent = '正在向 Chrome 推送与 Facepunch 注册监听通道…';
    el.pushActions.style.display = 'none';
  } else if (pushStatus === 'error') {
    setStepDot(el.step2Dot, 'is-err');
    setTag(el.pushState, '注册受阻', 'is-err');
    el.pushDetail.textContent = store.push?.error || '推送通道注册失败，请检查网络代理后重试。';
    el.pushActions.style.display = 'flex';
  } else {
    setStepDot(el.step2Dot, '');
    setTag(el.pushState, '待登录', '');
    el.pushDetail.textContent = '完成第 1 步 Steam 登录后会自动开启游戏内配对监听。';
    el.pushActions.style.display = 'none';
  }

  // 第 3 步：桌面端自动直连
  const lp = store.lastPairing;
  if (desktop.online && desktop.rustplus?.connected) {
    setStepDot(el.step3Dot, 'is-ok');
    setTag(el.syncState, '已连接', 'is-ok');
    const srv = desktop.rustplus.serverName || lp?.name || 'Rust 服务器';
    el.syncDetail.textContent = `桌面端已直连：${srv}（${desktop.rustplus.players || 0}/${desktop.rustplus.maxPlayers || 0} 人）`;
  } else if (lp) {
    setStepDot(el.step3Dot, desktop.online ? 'is-active' : 'is-err');
    if (desktop.online) {
      setTag(el.syncState, lp.synced ? '待连接' : '待同步', 'is-warn');
      el.syncDetail.textContent = lp.error
        ? `最近捕获 ${lp.name}：${lp.error}`
        : `已捕获 ${lp.name}，可点击下方按钮立即同步并连接。`;
    } else {
      setTag(el.syncState, '桌面端未启动', 'is-warn');
      el.syncDetail.textContent = `已捕获 ${lp.name}，打开 ScrapBox.exe 后会自动同步连接。`;
    }
  } else {
    setStepDot(el.step3Dot, '');
    setTag(el.syncState, '等待配对', '');
    el.syncDetail.textContent = desktop.online
      ? 'ScrapBox.exe 已在线，等待你在游戏内点击「配对」。'
      : '请先启动 ScrapBox.exe，再回游戏内点击「配对」。';
  }

  el.syncNowBtn.disabled = !(store.auth || lp);

  // 最近捕获历史（全部使用 textContent 防 XSS）
  const history = Array.isArray(store.history) ? store.history : [];
  el.historyList.replaceChildren();
  if (history.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-tip';
    empty.textContent = '暂无服务器配对记录，完成第 1 步后回游戏点「配对」即可自动出现。';
    el.historyList.appendChild(empty);
  } else {
    for (const item of history) {
      const row = document.createElement('div');
      row.className = 'history-item';

      const meta = document.createElement('div');
      meta.className = 'history-meta';

      const nameEl = document.createElement('div');
      nameEl.className = 'history-name';
      nameEl.textContent = item.name || 'Rust 服务器';

      const subEl = document.createElement('div');
      subEl.className = 'history-sub';
      const addr = item.ip ? `${item.ip}:${item.port || 28082}` : item.id?.slice(0, 8) || '';
      subEl.textContent = `${addr} · ${formatAgo(item.receivedAt)}`;

      meta.append(nameEl, subEl);

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn btn-ghost';
      btn.textContent = '连接';
      const serverKey = `${item.id || ''}|${item.ip || ''}|${item.port || ''}`;
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        btn.textContent = '连接中…';
        const syncRes = await sendBg({ type: 'SYNC_NOW', serverKey, autoConnect: true });
        el.footHint.textContent = syncRes?.autoConnected
          ? `已连接 ${item.name || '服务器'}`
          : syncRes?.connectError || syncRes?.error || '连接失败';
        await refresh();
      });

      row.append(meta, btn);
      el.historyList.appendChild(row);
    }
  }
}

async function refresh() {
  const resp = await sendBg({ type: 'GET_STATE' });
  if (resp?.ok) {
    renderState(resp);
  }
}

el.loginBtn.addEventListener('click', () => {
  chrome.tabs.create({ url: FACEPUNCH_LOGIN_URL });
});

el.retryPushBtn.addEventListener('click', async () => {
  el.retryPushBtn.disabled = true;
  el.retryPushBtn.textContent = '注册中…';
  const res = await sendBg({ type: 'RETRY_PUSH_REGISTER' });
  el.retryPushBtn.disabled = false;
  el.retryPushBtn.textContent = '重试注册推送';
  el.footHint.textContent = res?.ok ? '推送通道已就绪' : res?.error || '注册失败';
  await refresh();
});

el.syncNowBtn.addEventListener('click', async () => {
  el.syncNowBtn.disabled = true;
  el.syncNowBtn.textContent = '同步中…';
  const res = await sendBg({ type: 'SYNC_NOW', autoConnect: true });
  el.syncNowBtn.textContent = '立即同步并连接';
  el.footHint.textContent = res?.autoConnected
    ? '桌面端已自动连接 Rust+'
    : res?.connectError
      ? `已同步但连接失败：${res.connectError}`
      : res?.ok
        ? '已同步到桌面端保险库'
        : res?.error || '同步失败';
  await refresh();
});

el.refreshBtn.addEventListener('click', () => {
  el.footHint.textContent = '已刷新';
  void refresh();
});

el.clearBtn.addEventListener('click', async () => {
  await sendBg({ type: 'CLEAR_ALL' });
  el.footHint.textContent = '已清空本地缓存凭证';
  await refresh();
});

void refresh();
