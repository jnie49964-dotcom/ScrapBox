'use strict';

const crypto = require('node:crypto');
const tls = require('node:tls');

const FCM_SENDER_ID = '976529667804';
const GMS_APP_ID = '1:976529667804:android:d6f1ddeb4403b338fea619';
const ANDROID_PACKAGE = 'com.facepunch.rust.companion';
const ANDROID_CERT = 'E28D05345FB78A7A1A63D70F4A302DBF426CA5AD';
const EXPO_PROJECT_ID = '49451aca-a822-41e6-ad59-955718d0ff9c';

const FIS_ENDPOINT =
  'https://firebaseinstallations.googleapis.com/v1/projects/rust-companion-app/installations';
const CHECKIN_ENDPOINT = 'https://android.clients.google.com/checkin';
const C2DM_REGISTER_ENDPOINT = 'https://android.clients.google.com/c2dm/register3';
const EXPO_ENDPOINT = 'https://exp.host/--/api/v2/push/getExpoPushToken';
const FACEPUNCH_PUSH_REGISTER_ENDPOINT = 'https://companion-rust.facepunch.com/api/push/register';
const MTALK_HOST = 'mtalk.google.com';
const MTALK_PORT = 5228;

const MCS_VERSION = 41;
const MCS_TAG_HEARTBEAT_PING = 0;
const MCS_TAG_HEARTBEAT_ACK = 1;
const MCS_TAG_LOGIN_REQUEST = 2;
const MCS_TAG_LOGIN_RESPONSE = 3;
const MCS_TAG_CLOSE = 4;
const MCS_TAG_IQ_STANZA = 7;
const MCS_TAG_DATA_MESSAGE_STANZA = 8;

function defaultFirebaseApiKey() {
  return ['AIzaSyB5', 'y2y-Tzqb4', '-I4Qnlsh_', '9naYv_TD8pCvY'].join('');
}

function sha256Hex(input) {
  return crypto.createHash('sha256').update(String(input || ''), 'utf8').digest('hex');
}

function generateFirebaseFid() {
  const buf = crypto.randomBytes(17);
  buf[0] = 0b0111_0000 | (buf[0] & 0b0000_1111);
  return buf.toString('base64url');
}

// ---------------- 轻量 Protobuf 编解码（与 desktop/src/rustplus_fcm.rs 字段逐位一致） ----------------

function encodeVarint(val) {
  let n = typeof val === 'bigint' ? val : BigInt(val);
  if (n < 0n) n = BigInt.asUintN(64, n);
  const bytes = [];
  while (n >= 0x80n) {
    bytes.push(Number(n & 0x7fn) | 0x80);
    n >>= 7n;
  }
  bytes.push(Number(n));
  return Buffer.from(bytes);
}

function decodeVarint(buf, offset = 0) {
  let res = 0n;
  let shift = 0n;
  let pos = offset;
  while (pos < buf.length) {
    const b = buf[pos++];
    res |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) {
      return { value: res, nextOffset: pos };
    }
    shift += 7n;
    if (shift >= 70n) throw new Error('varint_overflow');
  }
  return null;
}

function encodeTag(field, wireType) {
  return encodeVarint((BigInt(field) << 3n) | BigInt(wireType));
}

function encodeFieldVarint(field, value) {
  return Buffer.concat([encodeTag(field, 0), encodeVarint(value)]);
}

function encodeFieldFixed64(field, value) {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt.asUintN(64, BigInt(value)), 0);
  return Buffer.concat([encodeTag(field, 1), b]);
}

function encodeFieldBytes(field, payload) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload || '', 'utf8');
  return Buffer.concat([encodeTag(field, 2), encodeVarint(buf.length), buf]);
}

function encodeFieldString(field, str) {
  return encodeFieldBytes(field, Buffer.from(String(str || ''), 'utf8'));
}

function iterateFields(buf, onField) {
  let offset = 0;
  while (offset < buf.length) {
    let tagDec;
    try {
      tagDec = decodeVarint(buf, offset);
    } catch {
      break;
    }
    if (!tagDec) break;
    offset = tagDec.nextOffset;
    const field = Number(tagDec.value >> 3n);
    const wireType = Number(tagDec.value & 7n);
    if (wireType === 0) {
      let val;
      try {
        val = decodeVarint(buf, offset);
      } catch {
        break;
      }
      if (!val) break;
      offset = val.nextOffset;
      onField(field, wireType, val.value);
    } else if (wireType === 1) {
      if (offset + 8 > buf.length) break;
      const val = buf.readBigUInt64LE(offset);
      offset += 8;
      onField(field, wireType, val);
    } else if (wireType === 2) {
      let len;
      try {
        len = decodeVarint(buf, offset);
      } catch {
        break;
      }
      if (!len) break;
      const remaining = BigInt(buf.length - len.nextOffset);
      if (len.value < 0n || len.value > remaining) break;
      const end = len.nextOffset + Number(len.value);
      const slice = buf.subarray(len.nextOffset, end);
      offset = end;
      onField(field, wireType, slice);
    } else if (wireType === 5) {
      if (offset + 4 > buf.length) break;
      offset += 4;
    } else {
      // 遇到未知或不支持的 wireType（如 3/4/6/7）时安全终止，避免抛错打崩进程
      break;
    }
  }
}

function encodeAndroidCheckinRequest({ id = null, securityToken = null } = {}) {
  const chromeBuild = Buffer.concat([
    encodeFieldVarint(1, 3),
    encodeFieldString(2, '63.0.3234.0'),
    encodeFieldVarint(3, 1),
  ]);
  const checkin = Buffer.concat([
    encodeFieldVarint(12, 3),
    encodeFieldBytes(13, chromeBuild),
  ]);
  const parts = [];
  if (id !== null && id !== undefined && String(id).trim() !== '') {
    parts.push(encodeFieldVarint(2, BigInt(id)));
  }
  parts.push(encodeFieldBytes(4, checkin));
  if (securityToken !== null && securityToken !== undefined && String(securityToken).trim() !== '') {
    parts.push(encodeFieldFixed64(13, BigInt(securityToken)));
  }
  parts.push(encodeFieldVarint(14, 3));
  return Buffer.concat(parts);
}

function decodeAndroidCheckinResponse(buf) {
  let androidId = '';
  let securityToken = '';
  iterateFields(buf, (field, wireType, value) => {
    if (field === 7 && wireType === 1) androidId = value.toString();
    if (field === 8 && wireType === 1) securityToken = value.toString();
  });
  return { androidId, securityToken };
}

function encodeMcsLoginRequest({ androidId, securityToken, persistentIds = [] }) {
  const aidNum = BigInt(androidId);
  const setting = Buffer.concat([
    encodeFieldString(1, 'new_vc'),
    encodeFieldString(2, '1'),
  ]);
  const parts = [
    encodeFieldString(1, 'chrome-63.0.3234.0'),
    encodeFieldString(2, 'mcs.android.com'),
    encodeFieldString(3, String(androidId)),
    encodeFieldString(4, String(androidId)),
    encodeFieldString(5, String(securityToken)),
    encodeFieldString(6, `android-${aidNum.toString(16)}`),
    encodeFieldBytes(8, setting),
  ];
  for (const pid of persistentIds) {
    if (pid) parts.push(encodeFieldString(10, String(pid)));
  }
  parts.push(
    encodeFieldVarint(12, 0),
    encodeFieldVarint(14, 1),
    encodeFieldVarint(16, 2),
    encodeFieldVarint(17, 1)
  );
  return Buffer.concat(parts);
}

function encodeMcsLoginFrame(creds) {
  const payload = encodeMcsLoginRequest(creds);
  return Buffer.concat([
    Buffer.from([MCS_VERSION, MCS_TAG_LOGIN_REQUEST]),
    encodeVarint(payload.length),
    payload,
  ]);
}

function decodeMcsLoginResponse(buf) {
  let error = null;
  iterateFields(buf, (field, wireType, value) => {
    if (field === 3 && wireType === 2) {
      let code = 0;
      let message = '';
      iterateFields(value, (ef, ew, ev) => {
        if (ef === 1 && ew === 0) code = Number(ev);
        if (ef === 2 && ew === 2) message = ev.toString('utf8');
      });
      error = { code, message };
    }
  });
  return { error };
}

function decodeMcsDataMessageStanza(buf) {
  const appData = [];
  let persistentId = '';
  let rawData = null;
  iterateFields(buf, (field, wireType, value) => {
    if (field === 7 && wireType === 2) {
      let key = '';
      let val = '';
      iterateFields(value, (af, aw, av) => {
        if (af === 1 && aw === 2) key = av.toString('utf8');
        if (af === 2 && aw === 2) val = av.toString('utf8');
      });
      appData.push({ key, value: val });
    } else if (field === 9 && wireType === 2) {
      persistentId = value.toString('utf8');
    } else if (field === 21 && wireType === 2) {
      rawData = Buffer.from(value);
    }
  });
  return { appData, persistentId, rawData };
}

function pickCi(kv, keys) {
  for (const target of keys) {
    for (const [k, v] of Object.entries(kv)) {
      if (k.toLowerCase() === target.toLowerCase()) {
        const s = String(v ?? '').trim();
        if (s) return s;
      }
    }
  }
  return '';
}

function extractPairingFromAppData(appData = [], rawData = null) {
  const kv = {};
  for (const item of appData) {
    if (item && item.key) kv[item.key] = String(item.value ?? '');
  }

  const jsonMap = {};
  const candidates = [];
  const bodyVal = pickCi(kv, ['body', 'data', 'payload']);
  if (bodyVal) candidates.push(bodyVal);
  if (rawData) {
    const rawStr = Buffer.isBuffer(rawData) ? rawData.toString('utf8') : String(rawData);
    if (rawStr) candidates.push(rawStr);
  }
  for (const cand of candidates) {
    const t = cand.trim();
    if (!t.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(t);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        Object.assign(jsonMap, parsed);
      }
    } catch {
      // ignore invalid JSON fragments
    }
  }
  for (const [k, v] of Object.entries(kv)) {
    if (jsonMap[k] === undefined) jsonMap[k] = v;
  }

  const pushType = pickCi(jsonMap, ['type']).toLowerCase();
  if (pushType && pushType !== 'server') return null;

  const playerToken = pickCi(jsonMap, ['playerToken', 'player_token']);
  const id = pickCi(jsonMap, ['id', 'serverId', 'server_id']);
  const ip = pickCi(jsonMap, ['ip', 'host', 'serverIp', 'address']);
  if (!playerToken || (!id && !ip)) return null;

  const portNum = Number.parseInt(pickCi(jsonMap, ['port', 'appPort']), 10);
  const port = Number.isFinite(portNum) && portNum > 0 && portNum <= 65535 ? portNum : 28082;
  const playerId = pickCi(jsonMap, ['playerId', 'steamId', 'steam_id']);
  let name = pickCi(jsonMap, ['name', 'serverName', 'title']);
  if (!name) name = ip ? `${ip}:${port}` : 'Rust 服务器';

  return { id, ip, port, playerId, playerToken, name };
}

// ---------------- 默认上游实现（均支持测试时注入 mock） ----------------

function makeUpstreamSignal(sessionSignal, timeoutMs = 12_000) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return sessionSignal ? AbortSignal.any([sessionSignal, timeoutSignal]) : timeoutSignal;
}

function waitAbortable(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || new Error('aborted'));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason || new Error('aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function defaultFisInstall(cfg, signal) {
  const fid = generateFirebaseFid();
  const apiKey = cfg.rustCompanionFirebaseKey || defaultFirebaseApiKey();
  const res = await fetch(FIS_ENDPOINT, {
    method: 'POST',
    signal: makeUpstreamSignal(signal, 12_000),
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'X-Android-Package': ANDROID_PACKAGE,
      'X-Android-Cert': ANDROID_CERT,
      'x-firebase-client':
        'android-min-sdk/23 fire-core/20.0.0 device-name/a21snnxx device-brand/samsung device-model/a21s android-installer/com.android.vending fire-android/30 fire-installations/17.0.0 fire-fcm/22.0.0 android-platform/ kotlin/1.9.23 android-target-sdk/34',
      'x-firebase-client-log-type': '3',
      'x-goog-api-key': apiKey,
      'User-Agent': 'Dalvik/2.1.0 (Linux; U; Android 11; SM-A217F Build/RP1A.200720.012)',
    },
    body: JSON.stringify({
      fid,
      appId: GMS_APP_ID,
      authVersion: 'FIS_v2',
      sdkVersion: 'a:17.0.0',
    }),
  });
  if (!res.ok) throw new Error(`firebase_install_http_${res.status}`);
  const data = await res.json();
  const token = String(data?.authToken?.token || '').trim();
  if (!token) throw new Error('firebase_missing_auth_token');
  return token;
}

async function defaultGcmCheckin(existing = {}, signal) {
  const body = encodeAndroidCheckinRequest(existing);
  const res = await fetch(CHECKIN_ENDPOINT, {
    method: 'POST',
    signal: makeUpstreamSignal(signal, 12_000),
    headers: { 'Content-Type': 'application/x-protobuf' },
    body,
  });
  if (!res.ok) throw new Error(`gcm_checkin_http_${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const decoded = decodeAndroidCheckinResponse(buf);
  if (!decoded.androidId || !decoded.securityToken) {
    throw new Error('gcm_checkin_empty_credentials');
  }
  return decoded;
}

async function defaultC2dmRegister({ androidId, securityToken, installAuth }, signal) {
  const form = new URLSearchParams({
    device: String(androidId),
    app: ANDROID_PACKAGE,
    cert: ANDROID_CERT,
    app_ver: '1',
    'X-subtype': FCM_SENDER_ID,
    'X-app_ver': '1',
    'X-osv': '29',
    'X-cliv': 'fiid-21.1.1',
    'X-gmsv': '220217001',
    'X-scope': '*',
    'X-Goog-Firebase-Installations-Auth': installAuth,
    'X-gms_app_id': GMS_APP_ID,
    'X-Firebase-Client':
      'android-min-sdk/23 fire-core/20.0.0 device-name/a21snnxx device-brand/samsung device-model/a21s android-installer/com.android.vending fire-android/30 fire-installations/17.0.0 fire-fcm/22.0.0 android-platform/ kotlin/1.9.23 android-target-sdk/34',
    'X-Firebase-Client-Log-Type': '1',
    'X-app_ver_name': '1',
    target_ver: '31',
    sender: FCM_SENDER_ID,
  });

  let lastText = '';
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const res = await fetch(C2DM_REGISTER_ENDPOINT, {
      method: 'POST',
      signal: makeUpstreamSignal(signal, 12_000),
      headers: {
        Authorization: `AidLogin ${androidId}:${securityToken}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: form.toString(),
    });
    lastText = (await res.text()).trim();
    if (lastText.startsWith('token=')) {
      const tok = lastText.slice(6).trim();
      if (tok) return tok;
    }
    if (attempt < 3) await waitAbortable(600 * attempt, signal);
  }
  throw new Error(`c2dm_register_failed:${lastText.slice(0, 80)}`);
}

async function defaultFetchExpoPushToken({ deviceId, fcmToken }, signal) {
  const res = await fetch(EXPO_ENDPOINT, {
    method: 'POST',
    signal: makeUpstreamSignal(signal, 12_000),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      type: 'fcm',
      deviceId,
      development: false,
      appId: ANDROID_PACKAGE,
      deviceToken: fcmToken,
      projectId: EXPO_PROJECT_ID,
    }),
  });
  const json = await res.json().catch(() => ({}));
  const tok = String(json?.data?.expoPushToken || json?.expoPushToken || '').trim();
  if (!res.ok || !tok) {
    throw new Error(json?.errors?.[0]?.message || `expo_push_http_${res.status}`);
  }
  return tok;
}

async function defaultRegisterFacepunch({ authToken, deviceId, expoPushToken }, signal) {
  const shortDev = String(deviceId || '').slice(0, 12);
  const res = await fetch(FACEPUNCH_PUSH_REGISTER_ENDPOINT, {
    method: 'POST',
    signal: makeUpstreamSignal(signal, 12_000),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      AuthToken: authToken,
      DeviceId: `scrapbox-${shortDev}`,
      PushKind: 3,
      PushToken: expoPushToken,
    }),
  });
  if (!res.ok) {
    const err = new Error(`facepunch_register_http_${res.status}`);
    err.status = res.status;
    throw err;
  }
}

function defaultConnectMtalk(signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || new Error('mtalk_aborted'));
      return;
    }
    const sock = tls.connect({
      host: MTALK_HOST,
      port: MTALK_PORT,
      servername: MTALK_HOST,
    });
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve(val);
    };
    const onAbort = () => {
      sock.destroy(new Error('mtalk_aborted'));
      finish(new Error('mtalk_aborted'));
    };
    const timer = setTimeout(() => {
      sock.destroy(new Error('mtalk_connect_timeout'));
      finish(new Error('mtalk_connect_timeout'));
    }, 10_000);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
    sock.once('secureConnect', () => {
      sock.setNoDelay(true);
      finish(null, sock);
    });
    sock.once('error', (err) => {
      finish(err);
    });
  });
}

// ---------------- 多用户隔离配对代收管理 ----------------

function isValidUint64Decimal(val) {
  if (typeof val !== 'string' || !/^\d{1,20}$/.test(val)) return false;
  try {
    return BigInt(val) <= 0xffffffffffffffffn;
  } catch {
    return false;
  }
}

function writeSse(res, event, data) {
  if (res.writableEnded || res.destroyed) return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

class RustPlusPairRelay {
  constructor(cfg = {}, deps = {}) {
    this.cfg = cfg;
    this.deps = {
      fisInstall: deps.fisInstall || ((signal) => defaultFisInstall(this.cfg, signal)),
      gcmCheckin: deps.gcmCheckin || defaultGcmCheckin,
      c2dmRegister: deps.c2dmRegister || defaultC2dmRegister,
      fetchExpoPushToken: deps.fetchExpoPushToken || defaultFetchExpoPushToken,
      registerFacepunch: deps.registerFacepunch || defaultRegisterFacepunch,
      connectMtalk: deps.connectMtalk || defaultConnectMtalk,
    };
    this.activeSessions = new Map(); // sessionId -> cleanupFn
    this.clientSessions = new Map(); // clientId -> sessionId
    this.clientRateWindows = new Map(); // clientId -> timestamp[]
    this._ratePruneTimer = setInterval(() => this._pruneRateWindows(), 60_000);
    this._ratePruneTimer.unref?.();
  }

  _pruneRateWindows() {
    const cutoff = Date.now() - 60_000;
    for (const [cid, list] of this.clientRateWindows.entries()) {
      const fresh = list.filter((ts) => ts > cutoff);
      if (fresh.length === 0) {
        this.clientRateWindows.delete(cid);
      } else if (fresh.length !== list.length) {
        this.clientRateWindows.set(cid, fresh);
      }
    }
  }

  get activeCount() {
    return this.activeSessions.size;
  }

  closeAll() {
    if (this._ratePruneTimer) {
      clearInterval(this._ratePruneTimer);
      this._ratePruneTimer = null;
    }
    for (const cleanup of [...this.activeSessions.values()]) {
      try {
        cleanup('server_shutdown');
      } catch {
        // ignore cleanup error
      }
    }
    this.activeSessions.clear();
    this.clientSessions.clear();
    this.clientRateWindows.clear();
  }

  async handlePairStream(req, res, { clientId, body }) {
    const maxSessions = Math.max(1, Number(this.cfg.maxPairSessions || 120));
    const ttlMs = Math.max(10_000, Number(this.cfg.pairTtlMs || 300_000));
    const loginTimeoutMs = Math.max(100, Number(this.cfg.mcsLoginTimeoutMs || 15_000));

    const authToken = String(body?.authToken || '').trim();
    if (authToken.length < 16 || authToken.length > 4096) {
      return { ok: false, status: 400, error: 'invalid_auth_token' };
    }

    // 每 clientId 频控（默认每分钟最多 6 次配对流）
    const now = Date.now();
    const cutoff = now - 60_000;
    const recent = (this.clientRateWindows.get(clientId) || []).filter((ts) => ts > cutoff);
    const maxPerMin = Math.max(1, Number(this.cfg.pairRateLimitPerMin || 6));
    if (recent.length >= maxPerMin) {
      this.clientRateWindows.set(clientId, recent);
      return { ok: false, status: 429, error: 'pair_rate_limited' };
    }
    recent.push(now);
    this.clientRateWindows.set(clientId, recent);

    if (res.destroyed || res.writableEnded) {
      return { ok: true, status: 200 };
    }

    // 同一客户端重新开流时，只替换该客户端自己的旧流，绝不影响其它用户
    const prevSid = this.clientSessions.get(clientId);
    if (prevSid && this.activeSessions.has(prevSid)) {
      this.activeSessions.get(prevSid)('replaced_by_new_session');
    }

    if (this.activeSessions.size >= maxSessions) {
      return { ok: false, status: 503, error: 'pair_relay_busy' };
    }

    const sessionId = crypto.randomUUID();
    const persistentSeen = new Set(
      Array.isArray(body?.persistentIds)
        ? body.persistentIds.filter((x) => typeof x === 'string' && x).slice(-32)
        : []
    );

    const authHash = sha256Hex(authToken);
    let deviceId = String(body?.deviceId || '').trim() || crypto.randomUUID();
    let androidId = String(body?.androidId || '').trim();
    let securityToken = String(body?.securityToken || '').trim();
    let fcmToken = String(body?.fcmToken || '').trim();
    let expoPushToken = String(body?.expoPushToken || '').trim();
    if (!isValidUint64Decimal(androidId) || !isValidUint64Decimal(securityToken)) {
      androidId = '';
      securityToken = '';
      fcmToken = '';
      expoPushToken = '';
    }
    const prevRegisteredHash = String(body?.registeredAuthHash || '').trim();

    const sessionCtrl = new AbortController();
    let closed = false;
    let mcsSocket = null;
    let ttlTimer = null;
    let loginTimer = null;
    let heartbeatTimer = null;
    let sseKeepAlive = null;
    let resolveDone = null;
    const donePromise = new Promise((resolve) => {
      resolveDone = resolve;
    });

    const onResClose = () => cleanup('client_closed');
    const onResError = () => cleanup('res_error');

    const cleanup = (reason = 'closed') => {
      if (closed) return;
      closed = true;
      if (!sessionCtrl.signal.aborted) {
        sessionCtrl.abort(new Error(reason));
      }
      if (ttlTimer) {
        clearTimeout(ttlTimer);
        ttlTimer = null;
      }
      if (loginTimer) {
        clearTimeout(loginTimer);
        loginTimer = null;
      }
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      if (sseKeepAlive) {
        clearInterval(sseKeepAlive);
        sseKeepAlive = null;
      }
      res.removeListener('close', onResClose);
      res.removeListener('error', onResError);
      this.activeSessions.delete(sessionId);
      if (this.clientSessions.get(clientId) === sessionId) {
        this.clientSessions.delete(clientId);
      }
      if (mcsSocket && !mcsSocket.destroyed) {
        mcsSocket.destroy();
      }
      if (!res.writableEnded && !res.destroyed) {
        if (reason === 'timeout') {
          writeSse(res, 'timeout', { reason: 'ttl_expired', ttlMs });
        }
        res.end();
      }
      if (resolveDone) {
        resolveDone();
        resolveDone = null;
      }
    };

    this.activeSessions.set(sessionId, cleanup);
    this.clientSessions.set(clientId, sessionId);

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'Access-Control-Allow-Origin': '*',
    });
    res.once('close', onResClose);
    res.on('error', onResError);
    res.flushHeaders?.();

    sseKeepAlive = setInterval(() => {
      if (!closed && !res.writableEnded && !res.destroyed) {
        res.write(': ping\n\n');
      }
    }, 20_000);
    sseKeepAlive.unref?.();

    writeSse(res, 'status', { stage: 'registering', message: '台湾云端配对通道正在准备凭证…' });

    if (res.destroyed || res.writableEnded || closed) {
      cleanup('client_closed');
      return { ok: true, status: 200 };
    }

    try {
      if (!androidId || !securityToken || !fcmToken) {
        const installAuth = await this.deps.fisInstall(sessionCtrl.signal);
        if (closed) return { ok: true, status: 200 };
        const checkin = await this.deps.gcmCheckin({}, sessionCtrl.signal);
        if (closed) return { ok: true, status: 200 };
        androidId = String(checkin.androidId);
        securityToken = String(checkin.securityToken);
        fcmToken = await this.deps.c2dmRegister({ androidId, securityToken, installAuth }, sessionCtrl.signal);
        if (closed) return { ok: true, status: 200 };
      } else {
        // 已缓存的独立凭证只需顺便刷新 Checkin（失败不阻断复用）
        await this.deps.gcmCheckin({ id: androidId, securityToken }, sessionCtrl.signal).catch(() => {});
        if (closed) return { ok: true, status: 200 };
      }

      if (!expoPushToken) {
        expoPushToken = await this.deps.fetchExpoPushToken({ deviceId, fcmToken }, sessionCtrl.signal);
        if (closed) return { ok: true, status: 200 };
      }

      if (prevRegisteredHash !== authHash) {
        await this.deps.registerFacepunch({ authToken, deviceId, expoPushToken }, sessionCtrl.signal);
        if (closed) return { ok: true, status: 200 };
      }

      writeSse(res, 'credentials', {
        deviceId,
        androidId,
        securityToken,
        fcmToken,
        expoPushToken,
        registeredAuthHash: authHash,
      });

      mcsSocket = await this.deps.connectMtalk(sessionCtrl.signal);
      if (closed) {
        mcsSocket.destroy();
        return { ok: true, status: 200 };
      }

      const loginFrame = encodeMcsLoginFrame({
        androidId,
        securityToken,
        persistentIds: [...persistentSeen],
      });
      mcsSocket.write(loginFrame);

      loginTimer = setTimeout(() => {
        if (closed) return;
        writeSse(res, 'error', { error: 'mcs_login_timeout' });
        cleanup('mcs_login_timeout');
      }, loginTimeoutMs);
      loginTimer.unref?.();

      ttlTimer = setTimeout(() => cleanup('timeout'), ttlMs);
      ttlTimer.unref?.();

      heartbeatTimer = setInterval(() => {
        if (!closed && mcsSocket && !mcsSocket.destroyed) {
          mcsSocket.write(Buffer.from([MCS_TAG_HEARTBEAT_PING, 0]));
        }
      }, 45_000);
      heartbeatTimer.unref?.();

      let rxBuf = Buffer.alloc(0);
      let gotVersion = false;

      mcsSocket.on('data', (chunk) => {
        if (closed) return;
        try {
          rxBuf = rxBuf.length ? Buffer.concat([rxBuf, chunk]) : chunk;

          if (!gotVersion) {
            if (rxBuf.length < 1) return;
            if (rxBuf[0] !== MCS_VERSION) {
              writeSse(res, 'error', { error: `unsupported_mcs_version_${rxBuf[0]}` });
              cleanup('mcs_bad_version');
              return;
            }
            gotVersion = true;
            rxBuf = rxBuf.subarray(1);
          }

          while (rxBuf.length >= 2) {
            const tag = rxBuf[0];
            const lenDec = decodeVarint(rxBuf, 1);
            if (!lenDec) break;
            if (lenDec.value > BigInt(4 * 1024 * 1024)) {
              writeSse(res, 'error', { error: 'mcs_frame_too_large' });
              cleanup('mcs_frame_too_large');
              return;
            }
            const totalLen = lenDec.nextOffset + Number(lenDec.value);
            if (totalLen > 4 * 1024 * 1024) {
              writeSse(res, 'error', { error: 'mcs_frame_too_large' });
              cleanup('mcs_frame_too_large');
              return;
            }
            if (rxBuf.length < totalLen) break;

            const payload = rxBuf.subarray(lenDec.nextOffset, totalLen);
            rxBuf = rxBuf.subarray(totalLen);

            if (tag === MCS_TAG_LOGIN_RESPONSE) {
              if (loginTimer) {
                clearTimeout(loginTimer);
                loginTimer = null;
              }
              const resp = decodeMcsLoginResponse(payload);
              if (resp.error) {
                writeSse(res, 'error', {
                  error: `mcs_login_rejected:${resp.error.message || resp.error.code}`,
                });
                cleanup('mcs_login_rejected');
                return;
              }
              writeSse(res, 'listening', {
                transport: 'cloud',
                ttlMs,
                message: '台湾云端配对加速已就绪 — 回游戏按 ESC → Rust+ → 点「配对」即可自动连接',
              });
            } else if (tag === MCS_TAG_HEARTBEAT_PING) {
              mcsSocket.write(Buffer.from([MCS_TAG_HEARTBEAT_ACK, 0]));
            } else if (tag === MCS_TAG_HEARTBEAT_ACK || tag === MCS_TAG_IQ_STANZA) {
              // ignore keepalive ack / iq
            } else if (tag === MCS_TAG_CLOSE) {
              writeSse(res, 'error', { error: 'mcs_closed_by_upstream' });
              cleanup('mcs_close');
              return;
            } else if (tag === MCS_TAG_DATA_MESSAGE_STANZA) {
              const stanza = decodeMcsDataMessageStanza(payload);
              if (stanza.persistentId) {
                if (persistentSeen.has(stanza.persistentId)) continue;
                persistentSeen.add(stanza.persistentId);
              }
              const pairing = extractPairingFromAppData(stanza.appData, stanza.rawData);
              if (pairing) {
                writeSse(res, 'pairing', {
                  ...pairing,
                  persistentId: stanza.persistentId || '',
                });
              }
            }
          }
        } catch {
          if (!closed) {
            writeSse(res, 'error', { error: 'mcs_decode_error' });
            cleanup('mcs_decode_error');
          }
        }
      });

      mcsSocket.on('error', (err) => {
        if (closed) return;
        writeSse(res, 'error', { error: err?.message || 'mcs_socket_error' });
        cleanup('mcs_error');
      });

      mcsSocket.on('close', () => {
        if (closed) return;
        writeSse(res, 'error', { error: 'mcs_disconnected' });
        cleanup('mcs_eof');
      });

      await donePromise;

      return { ok: true, status: 200 };
    } catch (err) {
      const msg = err?.status === 401 || err?.status === 403 ? 'facepunch_auth_rejected' : err?.message || 'pair_relay_failed';
      if (!closed && !res.writableEnded && !res.destroyed) {
        writeSse(res, 'error', { error: msg, status: err?.status || 502 });
      }
      cleanup('setup_error');
      return { ok: true, status: 200 };
    }
  }
}

module.exports = {
  RustPlusPairRelay,
  encodeVarint,
  decodeVarint,
  encodeAndroidCheckinRequest,
  decodeAndroidCheckinResponse,
  encodeMcsLoginRequest,
  encodeMcsLoginFrame,
  decodeMcsLoginResponse,
  decodeMcsDataMessageStanza,
  extractPairingFromAppData,
};
