// ScrapBox Rust+ 自动连接后台 Service Worker（Manifest V3）

const FCM_SENDER_ID = '976529667804';
const EXPO_ENDPOINT = 'https://exp.host/--/api/v2/push/getExpoPushToken';
const EXPO_PROJECT_ID = '49451aca-a822-41e6-ad59-955718d0ff9c';
const EXPO_APP_ID = 'com.facepunch.rust.companion';
const FACEPUNCH_REGISTER_URL = 'https://companion-rust.facepunch.com/api/push/register';
const DESKTOP_CANDIDATES = [
  ...Array.from({ length: 12 }, (_, i) => `http://127.0.0.1:${14259 + i}`),
  'http://127.0.0.1:1425',
];

const STORAGE_KEY = 'scrapbox_rp_auto_v1';

// 串行化扩展本地存储修改，防止异步并行任务相互覆盖字段
let storeQueue = Promise.resolve();
let activePushRegistration = null;

function mutateStore(mutator) {
  const task = storeQueue.then(async () => {
    const current = await loadStore();
    const next = (await mutator(current)) || current;
    await saveStore(next);
    return next;
  });
  storeQueue = task.catch(() => {});
  return task;
}

/** 读取持久化状态并补全默认值 */
async function loadStore() {
  const res = await chrome.storage.local.get([STORAGE_KEY]);
  const raw = res?.[STORAGE_KEY] || {};
  let changed = false;
  if (!raw.deviceId) {
    raw.deviceId = crypto.randomUUID();
    changed = true;
  }
  const state = {
    deviceId: raw.deviceId,
    auth: raw.auth || null,
    push: raw.push || { status: 'idle' },
    lastPairing: raw.lastPairing || null,
    history: Array.isArray(raw.history) ? raw.history : [],
    pendingSync: Boolean(raw.pendingSync),
  };
  if (changed) {
    await chrome.storage.local.set({ [STORAGE_KEY]: state });
  }
  return state;
}

async function saveStore(next) {
  await chrome.storage.local.set({ [STORAGE_KEY]: next });
  return next;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 4500) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

/** 探测本地运行的 ScrapBox.exe（或本地 dev 桥接） */
async function detectDesktopBase() {
  for (const baseUrl of DESKTOP_CANDIDATES) {
    try {
      const res = await fetchWithTimeout(`${baseUrl}/api/rustplus/state`, { method: 'GET' }, 700);
      if (!res.ok) continue;
      const rustplus = await res.json().catch(() => null);
      if (!rustplus || typeof rustplus !== 'object') continue;
      const vaultRes = await fetchWithTimeout(`${baseUrl}/api/rustplus/vault`, { method: 'GET' }, 700).catch(() => null);
      const vault = vaultRes?.ok ? await vaultRes.json().catch(() => null) : null;
      return {
        online: true,
        baseUrl,
        rustplus,
        vault,
      };
    } catch {
      // 当前候选端口未监听，继续下一个
    }
  }
  return { online: false, baseUrl: null, rustplus: null, vault: null };
}

/** 递归提取对象中不区分大小写的字段 */
function pickDeepField(obj, names) {
  if (!obj || typeof obj !== 'object') return '';
  for (const target of names) {
    for (const key of Object.keys(obj)) {
      if (key.toLowerCase() === target.toLowerCase()) {
        const val = obj[key];
        if (val !== undefined && val !== null && String(val).trim() !== '') {
          return String(val).trim();
        }
      }
    }
  }
  for (const nestedKey of ['rust', 'data', 'auth', 'credentials', 'pairing', 'server']) {
    if (obj[nestedKey] && typeof obj[nestedKey] === 'object') {
      const found = pickDeepField(obj[nestedKey], names);
      if (found) return found;
    }
  }
  return '';
}

/** 从 Facepunch 登录页 JSON 中提取 SteamId 与 AuthToken */
function extractAuthFromPayload(rawInput) {
  let parsed = null;
  if (typeof rawInput === 'string') {
    try {
      parsed = JSON.parse(rawInput);
    } catch {
      return null;
    }
  } else if (rawInput && typeof rawInput === 'object') {
    parsed = rawInput;
  }
  if (!parsed) return null;

  const steamRaw = pickDeepField(parsed, ['steamId', 'playerId', 'steam_id']);
  const steamMatch = steamRaw.match(/(7656\d{13})/);
  const authToken = pickDeepField(parsed, ['token', 'authToken', 'rustplus_auth_token', 'auth_token']);
  if (!steamMatch || !authToken || authToken.length < 16) return null;

  return {
    steamId: steamMatch[1],
    authToken,
  };
}

/** 从 GCM 推送消息中提取服务器配对参数 */
function extractPairingFromGcmMessage(message) {
  const data = message?.data;
  if (!data || typeof data !== 'object') return null;

  let bodyObj = null;
  if (typeof data.body === 'string' && data.body.trim().startsWith('{')) {
    try {
      bodyObj = JSON.parse(data.body);
    } catch {
      bodyObj = null;
    }
  }

  const merged = {
    ...data,
    ...(bodyObj && typeof bodyObj === 'object' ? bodyObj : {}),
  };

  const playerToken = pickDeepField(merged, ['playerToken', 'player_token']);
  const id = pickDeepField(merged, ['id', 'serverId', 'server_id']);
  const ip = pickDeepField(merged, ['ip', 'host', 'serverIp', 'address']);
  const port = pickDeepField(merged, ['port', 'appPort']);
  const playerId = pickDeepField(merged, ['playerId', 'steamId', 'steam_id']);
  const name = pickDeepField(merged, ['name', 'serverName', 'title']) || (ip ? `${ip}:${port || 28082}` : 'Rust 服务器');
  const pushType = pickDeepField(merged, ['type']);

  // 必须是包含 playerToken 与服务器标识（id 或 ip）的配对推送
  if (!playerToken || (!id && !ip)) {
    return null;
  }
  if (pushType && pushType.toLowerCase() !== 'server') {
    return null;
  }

  return {
    id,
    ip,
    port: port ? Number(port) || 28082 : undefined,
    playerId,
    playerToken,
    name,
    receivedAt: Date.now(),
  };
}

/** 兼容 MV3 Promise 与 Callback 的 chrome.gcm.register */
function registerGcm(senderId) {
  return new Promise((resolve, reject) => {
    if (!chrome.gcm?.register) {
      reject(new Error('当前浏览器不支持 chrome.gcm 推送接口'));
      return;
    }
    let settled = false;
    const done = (err, regId) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(regId);
    };
    try {
      const maybePromise = chrome.gcm.register([senderId], (regId) => {
        if (chrome.runtime.lastError) {
          done(new Error(chrome.runtime.lastError.message));
          return;
        }
        done(null, regId);
      });
      if (maybePromise && typeof maybePromise.then === 'function') {
        maybePromise.then(
          (regId) => done(null, regId),
          (err) => done(err instanceof Error ? err : new Error(String(err)))
        );
      }
    } catch (err) {
      done(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

/** 自动完成 GCM + Expo + Facepunch 推送通道注册（带并发合流与串行存储保护） */
async function registerPushPipeline(auth, deviceId) {
  if (activePushRegistration) {
    return activePushRegistration;
  }

  activePushRegistration = (async () => {
    await mutateStore((s) => {
      s.push = {
        ...(s.push || {}),
        status: 'registering',
        error: undefined,
      };
    });

    try {
      // 1. 注册 Chrome GCM 获取设备推送令牌
      const gcmToken = await registerGcm(FCM_SENDER_ID);
      if (!gcmToken) {
        throw new Error('未能获取 Chrome GCM 设备令牌');
      }

      // 2. 向 Expo 换取 Rust+ 专用 ExponentPushToken
      const expoRes = await fetchWithTimeout(
        EXPO_ENDPOINT,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            deviceId,
            projectId: EXPO_PROJECT_ID,
            appId: EXPO_APP_ID,
            deviceToken: gcmToken,
            development: false,
            type: 'fcm',
          }),
        },
        10000
      );
      const expoBody = await expoRes.json().catch(() => ({}));
      const expoPushToken = expoBody?.data?.expoPushToken || expoBody?.expoPushToken || '';
      if (!expoRes.ok || !expoPushToken) {
        throw new Error(expoBody?.errors?.[0]?.message || `换取 Expo 推送令牌失败 (HTTP ${expoRes.status})`);
      }

      // 3. 向 Facepunch 注册当前设备的 Rust+ 推送接收端
      const fpRes = await fetchWithTimeout(
        FACEPUNCH_REGISTER_URL,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            AuthToken: auth.authToken,
            DeviceId: `scrapbox-${deviceId.slice(0, 12)}`,
            PushKind: 3,
            PushToken: expoPushToken,
          }),
        },
        10000
      );
      if (!fpRes.ok) {
        const errText = await fpRes.text().catch(() => '');
        throw new Error(`Facepunch 推送注册失败 (HTTP ${fpRes.status})${errText ? `: ${errText.slice(0, 80)}` : ''}`);
      }

      const updated = await mutateStore((latest) => {
        latest.push = {
          status: 'ready',
          gcmToken,
          expoPushToken,
          registeredAt: Date.now(),
          error: undefined,
        };
      });
      return { ok: true, push: updated.push };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const updated = await mutateStore((latest) => {
        latest.push = {
          ...(latest.push || {}),
          status: 'error',
          error: msg,
        };
      });
      return { ok: false, error: msg, push: updated.push };
    }
  })();

  try {
    return await activePushRegistration;
  } finally {
    activePushRegistration = null;
  }
}

/** 构造完整凭证包并同步/自动连接本地 ScrapBox.exe */
async function syncToDesktop(storeSnapshot, pairingOverride = null, autoConnect = true) {
  const pairing = pairingOverride || storeSnapshot?.lastPairing;
  const payload = {};

  if (storeSnapshot?.auth?.steamId) payload.SteamId = storeSnapshot.auth.steamId;
  if (storeSnapshot?.auth?.authToken) payload.Token = storeSnapshot.auth.authToken;
  if (pairing) {
    if (pairing.id) payload.id = pairing.id;
    if (pairing.ip) payload.ip = pairing.ip;
    if (pairing.port) payload.port = String(pairing.port);
    if (pairing.playerId && !payload.SteamId) payload.playerId = pairing.playerId;
    if (pairing.playerToken) payload.playerToken = String(pairing.playerToken);
  }

  if (Object.keys(payload).length === 0) {
    return { ok: false, error: '尚无可用 Rust+ 凭证' };
  }

  const desktop = await detectDesktopBase();
  if (!desktop.online || !desktop.baseUrl) {
    await mutateStore((latest) => {
      latest.pendingSync = true;
    });
    return { ok: false, desktopOffline: true, error: '未检测到本地 ScrapBox.exe' };
  }

  try {
    const parseRes = await fetchWithTimeout(
      `${desktop.baseUrl}/api/rustplus/parse`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ raw: JSON.stringify(payload) }),
      },
      5000
    );
    const parseBody = await parseRes.json().catch(() => ({}));
    if (!parseRes.ok || !parseBody.vault) {
      throw new Error(parseBody.error || `写入桌面端保险库失败 (HTTP ${parseRes.status})`);
    }

    let autoConnected = false;
    let connectError = '';
    const canConnect = autoConnect && Array.isArray(parseBody.missingFields) && parseBody.missingFields.length === 0;
    if (canConnect) {
      const connRes = await fetchWithTimeout(
        `${desktop.baseUrl}/api/rustplus/connect`,
        { method: 'POST' },
        15000
      );
      if (connRes.ok) {
        autoConnected = true;
      } else {
        const connErrBody = await connRes.json().catch(() => ({}));
        connectError = connErrBody.error || `连接失败 (HTTP ${connRes.status})`;
      }
    }

    const targetKey = pairing ? `${pairing.id || ''}|${pairing.ip || ''}|${pairing.port || ''}` : '';
    await mutateStore((latest) => {
      latest.pendingSync = false;
      if (latest.lastPairing && targetKey) {
        const latestKey = `${latest.lastPairing.id || ''}|${latest.lastPairing.ip || ''}|${latest.lastPairing.port || ''}`;
        if (latestKey === targetKey) {
          latest.lastPairing.synced = true;
          latest.lastPairing.connected = autoConnected;
          latest.lastPairing.error = connectError || undefined;
        }
      }
    });

    return {
      ok: true,
      baseUrl: desktop.baseUrl,
      vault: parseBody.vault,
      missingFields: parseBody.missingFields || [],
      autoConnected,
      connectError: connectError || undefined,
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : '同步到桌面端失败',
    };
  }
}

/** 发出桌面通知提醒配对状态 */
function notifyUser(title, message) {
  if (!chrome.notifications?.create) return;
  try {
    chrome.notifications.create({
      type: 'basic',
      iconUrl: 'icons/icon-128.png',
      title,
      message,
      priority: 2,
    });
  } catch {
    // 忽略通知权限异常
  }
}

/** 处理游戏内发来的 Rust+ 配对推送（顶层 GCM 唤醒入口） */
async function handleIncomingGcmMessage(message) {
  const pairing = extractPairingFromGcmMessage(message);
  if (!pairing) return;

  let savedRecord = null;
  const store = await mutateStore((s) => {
    if (!pairing.playerId && s.auth?.steamId) {
      pairing.playerId = s.auth.steamId;
    }
    const record = {
      ...pairing,
      synced: false,
      connected: false,
    };
    savedRecord = record;
    s.lastPairing = record;
    // 去重保留最近 5 条服务器配对历史
    const key = `${record.id || ''}|${record.ip || ''}|${record.port || ''}`;
    s.history = [
      record,
      ...s.history.filter((item) => `${item.id || ''}|${item.ip || ''}|${item.port || ''}` !== key),
    ].slice(0, 5);
  });

  const syncRes = await syncToDesktop(store, savedRecord, true);
  if (syncRes.ok && syncRes.autoConnected) {
    notifyUser('ScrapBox Rust+ 已自动连接', `已捕获配对推送并连接：${savedRecord.name}`);
  } else if (syncRes.desktopOffline) {
    notifyUser('已捕获 Rust+ 服务器配对', `服务器：${savedRecord.name}。打开 ScrapBox.exe 后将自动同步连接。`);
  } else if (syncRes.connectError) {
    notifyUser('Rust+ 配对已同步（待重试连接）', `${savedRecord.name}：${syncRes.connectError}`);
  }
}

// 必须同步注册在 Service Worker 顶层，确保休眠后收到游戏配对推送也能立刻唤醒
if (chrome.gcm?.onMessage) {
  chrome.gcm.onMessage.addListener((message) => {
    void handleIncomingGcmMessage(message);
  });
}

/** 处理 Steam 官方登录页捕获到的凭证 */
async function handleAuthCaptured(rawPayload) {
  const auth = extractAuthFromPayload(rawPayload);
  if (!auth) {
    return { ok: false, error: '未能从登录回调中提取 SteamId 与 AuthToken' };
  }

  const store = await mutateStore((s) => {
    s.auth = {
      ...auth,
      capturedAt: Date.now(),
    };
  });

  // 并行启动：注册游戏内配对推送通道 + 同步当前登录凭证到桌面端（已通过 mutateStore 隔离写冲突）
  const [pushRes, syncRes] = await Promise.all([
    registerPushPipeline(store.auth, store.deviceId),
    syncToDesktop(store, store.lastPairing, Boolean(store.lastPairing)),
  ]);

  const latest = await loadStore();
  return {
    ok: true,
    auth: latest.auth,
    push: pushRes,
    sync: syncRes,
  };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    switch (msg?.type) {
      case 'AUTH_CAPTURED': {
        if (!sender?.url?.startsWith('https://companion-rust.facepunch.com/')) {
          sendResponse({ ok: false, error: '拒绝来自非 Facepunch 官方域名的凭证消息' });
          break;
        }
        const res = await handleAuthCaptured(msg.raw);
        sendResponse(res);
        break;
      }
      case 'GET_STATE': {
        let store = await loadStore();
        let desktop = await detectDesktopBase();
        // 如果之前后台捕获过凭证且桌面端刚上线，自动静默补发同步连接
        if (desktop.online && store.pendingSync && (store.auth || store.lastPairing)) {
          await syncToDesktop(store, store.lastPairing, Boolean(store.lastPairing));
          store = await loadStore();
          desktop = await detectDesktopBase();
        }
        sendResponse({ ok: true, store, desktop });
        break;
      }
      case 'RETRY_PUSH_REGISTER': {
        const store = await loadStore();
        if (!store.auth?.authToken) {
          sendResponse({ ok: false, error: '请先打开 Facepunch 官方页面登录 Steam' });
          break;
        }
        const pushRes = await registerPushPipeline(store.auth, store.deviceId);
        sendResponse(pushRes);
        break;
      }
      case 'SYNC_NOW': {
        let target = null;
        const store = await mutateStore((s) => {
          target = s.lastPairing;
          if (msg.serverKey && Array.isArray(s.history)) {
            const hit = s.history.find(
              (item) => `${item.id || ''}|${item.ip || ''}|${item.port || ''}` === msg.serverKey
            );
            if (hit) {
              target = hit;
              s.lastPairing = hit;
            }
          }
        });
        const res = await syncToDesktop(store, target, msg.autoConnect !== false);
        sendResponse(res);
        break;
      }
      case 'CLEAR_ALL': {
        const cleared = await mutateStore((old) => ({
          deviceId: old.deviceId,
          auth: null,
          push: { status: 'idle' },
          lastPairing: null,
          history: [],
          pendingSync: false,
        }));
        sendResponse({ ok: true, store: cleared });
        break;
      }
      default:
        sendResponse({ ok: false, error: '未知指令' });
    }
  })().catch((err) => {
    sendResponse({ ok: false, error: err instanceof Error ? err.message : '后台处理失败' });
  });
  return true;
});
