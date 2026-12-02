import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import protobuf from 'protobufjs';
import WebSocket from 'ws';
import { gridRef } from './grid.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROTO_PATH = path.join(__dirname, 'rustplus.proto');

let protoPromise = null;
async function loadProto() {
  if (!protoPromise) {
    protoPromise = protobuf.load(PROTO_PATH).then((root) => ({
      AppRequest: root.lookupType('rustplus.AppRequest'),
      AppMessage: root.lookupType('rustplus.AppMessage'),
    }));
  }
  return protoPromise;
}

export function resolveDataDir() {
  if (process.env.SCRAPBOX_DATA_DIR?.trim()) {
    return path.resolve(process.env.SCRAPBOX_DATA_DIR.trim());
  }
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    return path.join(process.env.LOCALAPPDATA, 'ScrapBox');
  }
  return path.join(os.homedir(), '.scrapbox');
}

function maskVal(val, head = 4, tail = 4) {
  const s = String(val || '').trim();
  if (!s) return '未配置';
  if (s.length <= head + tail) return `${s.slice(0, 2)}••••`;
  return `${s.slice(0, head)}••••••${s.slice(-tail)}`;
}

function b64urlDecode(part) {
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(part) || part.length % 4 === 1) {
    throw new Error('invalid base64 payload');
  }
  const normalized = part.replace(/-/g, '+').replace(/_/g, '/');
  const pad = '='.repeat((4 - (normalized.length % 4)) % 4);
  return Buffer.from(normalized + pad, 'base64').toString('utf8');
}

export function readTokenExpiryMs(token) {
  if (typeof token !== 'string' || token.trim().length < 8) return null;
  const parts = token.trim().split('.');
  const candidates = parts.length === 3 ? [parts[1]] : [parts[0]];
  for (const part of candidates) {
    try {
      const payload = JSON.parse(b64urlDecode(part));
      if (!payload || typeof payload !== 'object') continue;
      const raw = payload.exp ?? payload.expires ?? payload.expiresAt ?? payload.expiry;
      const num = Number(raw);
      if (!Number.isFinite(num) || num <= 0) continue;
      return num < 1e12 ? num * 1000 : num;
    } catch {
      // try next candidate
    }
  }
  return null;
}

function assignFromObject(obj, out, parsedFields) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return;
  const pick = (keys) => {
    for (const k of keys) {
      for (const actualKey of Object.keys(obj)) {
        if (actualKey.toLowerCase() === k.toLowerCase()) {
          const v = obj[actualKey];
          if (v !== undefined && v !== null && String(v).trim() !== '') {
            return String(v).trim();
          }
        }
      }
    }
    return '';
  };

  const steamId = pick(['steamId', 'playerId', 'steam_id']);
  if (steamId && /7656\d{13}/.test(steamId)) {
    out.steamId = steamId.match(/(7656\d{13})/)?.[1] || steamId;
    parsedFields.add('steamId');
  }

  const playerToken = pick(['playerToken', 'player_token']);
  if (playerToken && /^-?\d+$/.test(playerToken)) {
    out.playerToken = playerToken;
    parsedFields.add('playerToken');
  }

  const serverId = pick(['serverId', 'id', 'server_id']);
  if (serverId && /^[0-9a-f-]{12,}$/i.test(serverId)) {
    out.serverId = serverId;
    parsedFields.add('serverId');
  }

  const authToken = pick(['authToken', 'token', 'rustplus_auth_token', 'auth_token']);
  if (authToken && authToken.length >= 16) {
    out.authToken = authToken;
    parsedFields.add('authToken');
  }

  const host = pick(['host', 'ip', 'serverIp', 'address']);
  if (host && /^[\w.-]+$/.test(host)) {
    out.host = host;
    parsedFields.add('host');
  }

  const portStr = pick(['port', 'appPort']);
  if (portStr && /^\d{2,5}$/.test(portStr)) {
    const pNum = Number(portStr);
    if (pNum > 0 && pNum <= 65535) {
      out.port = pNum;
      parsedFields.add('port');
    }
  }

  for (const nestedKey of ['rust', 'pairing', 'data', 'server', 'auth', 'credentials']) {
    if (obj[nestedKey] && typeof obj[nestedKey] === 'object') {
      assignFromObject(obj[nestedKey], out, parsedFields);
    }
  }
}

export function parseCredentialPayload(rawInput) {
  const out = {};
  const parsedFields = new Set();

  if (rawInput && typeof rawInput === 'object') {
    assignFromObject(rawInput, out, parsedFields);
    return { patch: out, parsedFields: [...parsedFields] };
  }

  const text = String(rawInput || '').trim();
  if (!text) return { patch: out, parsedFields: [] };

  // 1. Try direct JSON parse, or extract embedded JSON objects (e.g. concatenated login + pairing JSON)
  let jsonMatched = false;
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object') {
      assignFromObject(parsed, out, parsedFields);
      jsonMatched = true;
    }
  } catch {
    const objMatches = text.match(/\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\}/g) || [];
    for (const block of objMatches) {
      try {
        const parsed = JSON.parse(block);
        assignFromObject(parsed, out, parsedFields);
        jsonMatched = true;
      } catch {
        // ignore non-JSON braces
      }
    }
  }

  // 2. Also scan key=value / key:value / URL query lines for partial manual snippets
  if (!jsonMatched || parsedFields.size === 0) {
    const kvObj = {};
    for (const match of text.matchAll(/\b(steamId|playerId|playerToken|serverId|authToken|token|host|ip|port)\b\s*[:=]\s*["']?([^\s"',;&}]+)["']?/gi)) {
      kvObj[match[1]] = match[2];
    }
    assignFromObject(kvObj, out, parsedFields);
  }

  return { patch: out, parsedFields: [...parsedFields] };
}

function classifyConnectError(err) {
  const msg = String((err && err.message) || err || '');
  const m = /Unexpected server response:\s*(\d{3})/i.exec(msg);
  if (m) {
    const code = Number(m[1]);
    if (code === 401 || code === 403) return 'auth';
    if (code === 429) return 'rate_limited';
    if (code === 404) return 'not_found';
    return 'unknown';
  }
  if (/ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|socket hang up|handshake/i.test(msg)) {
    return 'network';
  }
  return 'unknown';
}

function friendlyWsError(err) {
  const kind = classifyConnectError(err);
  switch (kind) {
    case 'auth':
      return 'Facepunch Relay 认证被拒 (401/403)，请重新打开官方登录更新 AuthToken 或检查 ServerID';
    case 'rate_limited':
      return '连接过于频繁被 Facepunch 限流 (429)，请稍候 1 分钟再试';
    case 'not_found':
      return '未找到对应 Rust+ 服务器会话 (404)，可能服务器已换档或 ServerID 不正确';
    case 'network':
      return '无法连接 Rust+ 服务器端口或网络超时，请检查服务器 IP/端口或网络代理';
    default:
      return err instanceof Error ? `Rust+ 连接失败: ${err.message}` : 'Rust+ 连接失败';
  }
}

const EMPTY_STATE = {
  connected: false,
  connecting: false,
  serverName: '',
  map: '',
  mapSize: 0,
  seed: undefined,
  salt: undefined,
  wipeTime: undefined,
  camerasEnabled: undefined,
  players: 0,
  maxPlayers: 0,
  queued: 0,
  gameTime: 12,
  sunrise: 6,
  sunset: 20,
  dayLengthMinutes: 45,
  clanTag: undefined,
  clanName: undefined,
  clanMemberCount: undefined,
  activeEvents: [],
  members: [],
  error: undefined,
  mode: null,
  lastSyncAt: undefined,
};

export class RustPlusManager {
  constructor(opts = {}) {
    this.dataDir = opts.dataDir ? path.resolve(opts.dataDir) : resolveDataDir();
    this.vaultFile = path.join(this.dataDir, 'rustplus-vault.json');
    this.heartbeatMs = Number(opts.heartbeatMs || 45_000);
    this.syncIntervalMs = Number(opts.syncIntervalMs || 15_000);

    this.vault = this._loadVault();
    this.state = { ...EMPTY_STATE };
    this.ws = null;
    this.seq = 1;
    this.pending = new Map();
    this.heartbeatTimer = null;
    this.syncTimer = null;
    this.reconnectTimer = null;
    this.closedByUser = false;
  }

  _loadVault() {
    const empty = {
      steamId: '',
      playerToken: '',
      serverId: '',
      authToken: '',
      host: '',
      port: 0,
      useProxy: true,
    };
    try {
      if (!fs.existsSync(this.vaultFile)) return empty;
      const parsed = JSON.parse(fs.readFileSync(this.vaultFile, 'utf8'));
      return {
        steamId: String(parsed.steamId || '').trim(),
        playerToken: String(parsed.playerToken || '').trim(),
        serverId: String(parsed.serverId || '').trim(),
        authToken: String(parsed.authToken || '').trim(),
        host: String(parsed.host || '').trim(),
        port: Number(parsed.port || 0) || 0,
        useProxy: parsed.useProxy !== false,
      };
    } catch {
      return empty;
    }
  }

  _persistVault() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const tmp = `${this.vaultFile}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.vault, null, 2), { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, this.vaultFile);
  }

  resolveConnection() {
    const v = this.vault;
    const hasRelay = Boolean(v.serverId && v.authToken);
    const hasDirect = Boolean(v.host && Number(v.port) > 0);
    const missingFields = [];
    if (!hasRelay && !hasDirect) missingFields.push('ServerID+AuthToken 或 服务器 IP+端口');
    if (!v.steamId) missingFields.push('SteamID64');
    if (!v.playerToken) missingFields.push('PlayerToken');
    const mode = hasRelay ? 'relay' : hasDirect ? (v.useProxy !== false ? 'proxy' : 'direct') : null;
    return {
      mode,
      complete: missingFields.length === 0,
      missingFields,
      url:
        mode === 'relay'
          ? `wss://companion-rust.facepunch.com/socket/${v.serverId}?v=${Date.now()}`
          : mode === 'proxy'
            ? `wss://companion-rust.facepunch.com/game/${v.host}/${Number(v.port)}`
            : mode === 'direct'
              ? `ws://${v.host}:${Number(v.port)}`
              : null,
      subprotocols:
        mode === 'relay'
          ? [
              'rustplus.auth.v1',
              Buffer.from(v.authToken, 'utf8')
                .toString('base64')
                .replace(/\+/g, '-')
                .replace(/\//g, '_')
                .replace(/=+$/, ''),
            ]
          : undefined,
    };
  }

  getVaultStatus() {
    const conn = this.resolveConnection();
    const expMs = this.vault.authToken ? readTokenExpiryMs(this.vault.authToken) : null;
    let tokenExpiryState = 'unknown';
    if (expMs !== null) {
      const rem = expMs - Date.now();
      tokenExpiryState = rem <= 0 ? 'expired' : rem <= 48 * 3600_000 ? 'warn' : 'ok';
    }
    return {
      hasGatewayToken: true,
      hasRustCredentials: conn.complete,
      hasAuthToken: Boolean(this.vault.authToken),
      connectionMode: conn.mode,
      maskedSteamId: maskVal(this.vault.steamId),
      maskedServerId: this.vault.serverId ? maskVal(this.vault.serverId) : this.vault.host ? `${this.vault.host}:${this.vault.port}` : '未配置',
      host: this.vault.host || undefined,
      port: this.vault.port || undefined,
      useProxy: this.vault.useProxy,
      tokenExpiryMs: expMs,
      tokenExpiryState,
      missingFields: conn.missingFields,
      dpapiProtected: false,
    };
  }

  saveCredentials(patch = {}) {
    const next = { ...this.vault };
    if (patch.steamId !== undefined && String(patch.steamId).trim()) next.steamId = String(patch.steamId).trim();
    if (patch.playerToken !== undefined && String(patch.playerToken).trim()) next.playerToken = String(patch.playerToken).trim();
    if (patch.serverId !== undefined) next.serverId = String(patch.serverId).trim();
    if (patch.authToken !== undefined && String(patch.authToken).trim()) next.authToken = String(patch.authToken).trim();
    if (patch.host !== undefined) next.host = String(patch.host).trim();
    if (patch.port !== undefined) next.port = Number(patch.port || 0) || 0;
    if (patch.useProxy !== undefined) next.useProxy = Boolean(patch.useProxy);

    this.vault = next;
    this._persistVault();
    return this.getVaultStatus();
  }

  importRawText(raw) {
    const { patch, parsedFields } = parseCredentialPayload(raw);
    if (parsedFields.length === 0) {
      throw new Error('未能从粘贴内容中识别出 Rust+ 参数（请确认包含 JSON 字段如 SteamId / Token / serverId / ip / port / playerToken）');
    }
    const vault = this.saveCredentials(patch);
    return {
      vault,
      parsedFields,
      missingFields: vault.missingFields,
    };
  }

  async clearVault() {
    await this.disconnect();
    this.vault = {
      steamId: '',
      playerToken: '',
      serverId: '',
      authToken: '',
      host: '',
      port: 0,
      useProxy: true,
    };
    fs.rmSync(this.vaultFile, { force: true });
    this.state = { ...EMPTY_STATE };
    return this.getVaultStatus();
  }

  getState() {
    return {
      ...this.state,
      members: this.state.members.map((m) => ({ ...m })),
      activeEvents: this.state.activeEvents.map((e) => ({ ...e })),
    };
  }

  _clearTimers() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.syncTimer) {
      clearInterval(this.syncTimer);
      this.syncTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  _rejectPending(reason) {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error(reason));
    }
    this.pending.clear();
  }

  async _sendRpc(payload, timeoutMs = 8000) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('Rust+ 未连接');
    }
    const { AppRequest } = await loadProto();
    const seq = this.seq++;
    const reqObj = {
      seq,
      playerId: String(this.vault.steamId),
      playerToken: Number(this.vault.playerToken),
      ...payload,
    };
    const encoded = AppRequest.encode(AppRequest.create(reqObj)).finish();

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(seq);
        reject(new Error('Rust+ 请求超时'));
      }, timeoutMs);
      this.pending.set(seq, { resolve, reject, timer });
      try {
        this.ws.send(encoded);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(seq);
        reject(err);
      }
    });
  }

  _applyTeamInfo(teamInfo) {
    if (!teamInfo) return;
    const leaderId = String(teamInfo.leaderSteamId || '');
    const worldSize = this.state.mapSize || 4000;
    const members = Array.isArray(teamInfo.members)
      ? teamInfo.members.map((m) => {
          const x = Math.round(Number(m.x || 0));
          const y = Math.round(Number(m.y || 0));
          const isOnline = Boolean(m.isOnline);
          const isAlive = m.isAlive !== undefined ? Boolean(m.isAlive) : true;
          return {
            steamId: String(m.steamId || ''),
            name: String(m.name || '未知队友'),
            grid: gridRef(Number(m.x || 0), Number(m.y || 0), worldSize),
            x,
            y,
            isAlive,
            isOnline,
            isLeader: String(m.steamId || '') === leaderId,
            hp: isAlive ? 100 : 0,
            spawnTime: m.spawnTime ? Number(m.spawnTime) : undefined,
            deathTime: m.deathTime ? Number(m.deathTime) : undefined,
          };
        })
      : [];
    this.state.members = members;
  }

  _applyMarkers(mapMarkers) {
    const markers = Array.isArray(mapMarkers?.markers) ? mapMarkers.markers : [];
    const worldSize = this.state.mapSize || 4000;
    const events = [];
    for (const mk of markers) {
      const t = Number(mk.type || 0);
      let kind = null;
      let label = '';
      if (t === 5) {
        kind = 'cargo';
        label = '货船';
      } else if (t === 8) {
        kind = 'heli';
        label = '武装直升机';
      } else if (t === 6) {
        kind = 'crate';
        label = '密码箱';
      } else if (t === 4) {
        kind = 'heli';
        label = '运输直升机 CH47';
      }
      if (!kind) continue;
      events.push({
        kind,
        grid: gridRef(Number(mk.x || 0), Number(mk.y || 0), worldSize) || '海面',
        label,
      });
    }
    this.state.activeEvents = events.slice(0, 8);
  }

  async _handleMessage(data) {
    try {
      const { AppMessage } = await loadProto();
      const decoded = AppMessage.decode(Buffer.isBuffer(data) ? data : Buffer.from(data));
      const msg = AppMessage.toObject(decoded, { longs: String, enums: Number, defaults: false });

      if (msg.response) {
        const resp = msg.response;
        const p = this.pending.get(resp.seq);
        if (p) {
          this.pending.delete(resp.seq);
          clearTimeout(p.timer);
          if (resp.error) {
            p.reject(new Error(resp.error.error || 'rustplus_rpc_error'));
          } else {
            p.resolve(resp);
          }
        }
      }

      if (msg.broadcast) {
        const b = msg.broadcast;
        if (b.teamChanged?.teamInfo) {
          this._applyTeamInfo(b.teamChanged.teamInfo);
          this.state.lastSyncAt = Date.now();
        }
        if (b.clanChanged?.clanInfo) {
          const ci = b.clanChanged.clanInfo;
          this.state.clanName = ci.name || this.state.clanName;
          this.state.clanMemberCount = Array.isArray(ci.members) ? ci.members.length : this.state.clanMemberCount;
          this.state.lastSyncAt = Date.now();
        }
      }
    } catch {
      // ignore malformed frame
    }
  }

  async refresh() {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return this.getState();
    }
    const [infoRes, timeRes, teamRes, markerRes, clanRes] = await Promise.allSettled([
      this._sendRpc({ getInfo: {} }),
      this._sendRpc({ getTime: {} }),
      this._sendRpc({ getTeamInfo: {} }),
      this._sendRpc({ getMapMarkers: {} }),
      this._sendRpc({ getClanInfo: {} }),
    ]);

    if (infoRes.status === 'fulfilled' && infoRes.value.info) {
      const info = infoRes.value.info;
      this.state.serverName = info.name || this.state.serverName;
      this.state.map = info.map || 'Procedural Map';
      this.state.mapSize = Number(info.mapSize || 0);
      this.state.seed = info.seed !== undefined ? Number(info.seed) : undefined;
      this.state.salt = info.salt !== undefined ? Number(info.salt) : undefined;
      this.state.wipeTime = info.wipeTime !== undefined ? Number(info.wipeTime) : undefined;
      this.state.players = Number(info.players || 0);
      this.state.maxPlayers = Number(info.maxPlayers || 0);
      this.state.queued = Number(info.queuedPlayers || 0);
    }

    if (timeRes.status === 'fulfilled' && timeRes.value.time) {
      const t = timeRes.value.time;
      this.state.gameTime = Number(t.time ?? this.state.gameTime);
      this.state.sunrise = Number(t.sunrise ?? 6);
      this.state.sunset = Number(t.sunset ?? 20);
      this.state.dayLengthMinutes = Number(t.dayLengthMinutes ?? 45);
    }

    if (teamRes.status === 'fulfilled' && teamRes.value.teamInfo) {
      this._applyTeamInfo(teamRes.value.teamInfo);
    }

    if (markerRes.status === 'fulfilled' && markerRes.value.mapMarkers) {
      this._applyMarkers(markerRes.value.mapMarkers);
    }

    if (clanRes.status === 'fulfilled' && clanRes.value.clanInfo?.clanInfo) {
      const ci = clanRes.value.clanInfo.clanInfo;
      this.state.clanName = ci.name || undefined;
      this.state.clanMemberCount = Array.isArray(ci.members) ? ci.members.length : undefined;
    }

    this.state.lastSyncAt = Date.now();
    this.state.error = undefined;
    return this.getState();
  }

  async connect(overrideUrl) {
    const conn = this.resolveConnection();
    if (!conn.complete) {
      const msg = `缺少连接参数：${conn.missingFields.join('、')}`;
      this.state.error = msg;
      throw new Error(msg);
    }

    await loadProto();

    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      return this.refresh();
    }
    if (this.ws) {
      this.ws.removeAllListeners();
      this.ws.on('error', () => {});
      try {
        this.ws.terminate();
      } catch {
        // ignore
      }
      this.ws = null;
    }

    this._clearTimers();
    this.closedByUser = false;
    this.state.connecting = true;
    this.state.error = undefined;
    this.state.mode = conn.mode;

    const targetUrl = overrideUrl || conn.url;
    const ws = new WebSocket(targetUrl, conn.subprotocols, { handshakeTimeout: 10_000 });
    this.ws = ws;

    await new Promise((resolve, reject) => {
      let settled = false;
      const done = (fn, arg) => {
        if (settled) return;
        settled = true;
        fn(arg);
      };

      ws.once('open', () => done(resolve));
      ws.once('error', (err) => {
        const msg = friendlyWsError(err);
        this.state.connecting = false;
        this.state.connected = false;
        this.state.error = msg;
        done(reject, new Error(msg));
      });
      ws.once('close', (code) => {
        if (!settled) {
          const msg = `连接意外关闭 (code ${code})`;
          this.state.connecting = false;
          this.state.connected = false;
          this.state.error = msg;
          done(reject, new Error(msg));
        }
      });
    });

    this.state.connected = true;
    this.state.connecting = false;

    ws.on('message', (data) => {
      void this._handleMessage(data);
    });
    ws.on('close', () => {
      this.state.connected = false;
      this.state.connecting = false;
      this._clearTimers();
      this._rejectPending('Rust+ 连接已断开');
      if (!this.closedByUser && !this.state.error) {
        this.state.error = '与游戏服务器的 Rust+ 连接已断开';
      }
    });
    ws.on('error', (err) => {
      this.state.error = friendlyWsError(err);
    });

    await this.refresh();

    this.heartbeatTimer = setInterval(() => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this._sendRpc({ getTime: {} }, 6000).catch(() => {});
      }
    }, this.heartbeatMs);
    this.heartbeatTimer.unref?.();

    this.syncTimer = setInterval(() => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.refresh().catch(() => {});
      }
    }, this.syncIntervalMs);
    this.syncTimer.unref?.();

    return this.getState();
  }

  async disconnect() {
    this.closedByUser = true;
    this._clearTimers();
    this._rejectPending('已主动断开连接');
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.removeAllListeners();
      ws.on('error', () => {});
      try {
        if (ws.readyState === WebSocket.OPEN) ws.close();
        else ws.terminate();
      } catch {
        // ignore
      }
    }
    this.state.connected = false;
    this.state.connecting = false;
    this.state.error = undefined;
    return this.getState();
  }

  disconnectSync() {
    this.closedByUser = true;
    this._clearTimers();
    if (this.ws) {
      try {
        this.ws.terminate();
      } catch {
        // ignore
      }
      this.ws = null;
    }
  }

  async sendMessage(text) {
    const clean = String(text || '').trim();
    if (!clean) throw new Error('发送消息不能为空');
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('尚未连接 Rust+，请先连接游戏服务器');
    }
    try {
      await this._sendRpc({ sendTeamMessage: { message: clean } });
      return { ok: true, channel: 'team' };
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      if (msg === 'no_team') {
        try {
          await this._sendRpc({ sendClanMessage: { message: clean } });
          return { ok: true, channel: 'clan' };
        } catch {
          throw new Error('当前账号在游戏内未加入队伍或战队，无法发送消息');
        }
      }
      throw new Error(msg ? `发送失败: ${msg}` : '发送消息到队伍失败');
    }
  }
}

let singleton = null;
let exitHookRegistered = false;
export function getRustPlusManager() {
  if (!singleton) {
    singleton = new RustPlusManager();
    if (!exitHookRegistered) {
      exitHookRegistered = true;
      process.once('exit', () => {
        singleton?.disconnectSync();
      });
    }
  }
  return singleton;
}
