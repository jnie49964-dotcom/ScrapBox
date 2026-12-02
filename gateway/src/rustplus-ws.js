'use strict';

const http = require('node:http');
const net = require('node:net');
const tls = require('node:tls');

const FACEPUNCH_WS_HOST = 'companion-rust.facepunch.com';
const FACEPUNCH_WS_PORT = 443;

function isPrivateOrDisallowedHost(rawHost) {
  const host = String(rawHost || '').trim().toLowerCase();
  if (!host || host.length > 253) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true;
  }
  if (host.includes(':') || host.includes('/') || host.includes('\\') || host.includes('@')) return true;
  if (host.startsWith('.') || host.endsWith('.') || host.includes('..')) return true;

  // 拒绝纯数字整数 IP（如 2130706433）或十六进制（0x7f000001）
  if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) return true;

  const labels = host.split('.');
  // 若所有分段看起来像数字/十六进制（含简写 IPv4、八进制、前导零），必须严格匹配标准 4 段无前导零十进制 IPv4
  const looksLikeNumericAddr = labels.every((lbl) => /^(?:0x[0-9a-f]+|\d+)$/i.test(lbl));
  if (looksLikeNumericAddr) {
    if (labels.length !== 4) return true;
    for (const lbl of labels) {
      if (!/^(?:0|[1-9]\d{0,2})$/.test(lbl)) return true;
      const n = Number(lbl);
      if (n < 0 || n > 255) return true;
    }
    const [a, b, c] = labels.map(Number);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    // RFC 保留网段：192.0.0.0/24, 192.0.2.0/24, 198.18.0.0/15, 198.51.100.0/24, 203.0.113.0/24
    if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a === 198 && b === 51 && c === 100) return true;
    if (a === 203 && b === 0 && c === 113) return true;
    if (a >= 224) return true;
    return false;
  }

  // 合法域名必须至少两段，每段符合 hostname 规范，且 TLD 必须包含合法字母（或 punycode）
  if (labels.length < 2) return true;
  for (const lbl of labels) {
    if (!lbl || lbl.length > 63) return true;
    if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(lbl)) return true;
  }
  const tld = labels[labels.length - 1];
  if (!/^(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/.test(tld)) return true;
  return false;
}

function buildUpstreamPath(searchParams) {
  const mode = String(searchParams.get('mode') || '').trim().toLowerCase();
  if (mode === 'relay') {
    const serverId = String(searchParams.get('serverId') || '').trim();
    if (!/^[0-9a-f-]{8,64}$/i.test(serverId)) {
      return { ok: false, status: 400, error: 'invalid_server_id' };
    }
    return { ok: true, mode, path: `/socket/${serverId}?v=${Date.now()}` };
  }
  if (mode === 'proxy') {
    const host = String(searchParams.get('host') || '').trim();
    const port = Number.parseInt(String(searchParams.get('port') || '0'), 10);
    if (isPrivateOrDisallowedHost(host)) {
      return { ok: false, status: 403, error: 'forbidden_target_host' };
    }
    if (!Number.isFinite(port) || port < 1 || port > 65535) {
      return { ok: false, status: 400, error: 'invalid_target_port' };
    }
    return { ok: true, mode, path: `/game/${host}/${port}` };
  }
  return { ok: false, status: 400, error: 'invalid_ws_mode' };
}

function rejectSocket(socket, status, reason, code) {
  if (!socket || socket.destroyed) return;
  const body = JSON.stringify({ ok: false, error: code });
  const payload = `HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(
    body
  )}\r\n\r\n${body}`;
  if (socket.writableEnded) {
    socket.destroy();
    return;
  }
  socket.end(payload, () => {
    if (!socket.destroyed) socket.destroy();
  });
  setTimeout(() => {
    if (!socket.destroyed) socket.destroy();
  }, 1000).unref?.();
}

class RustPlusWsRelay {
  constructor(cfg = {}, limiter, opts = {}) {
    this.cfg = cfg;
    this.limiter = limiter;
    this.upstream = opts.wsUpstream || {
      host: FACEPUNCH_WS_HOST,
      port: FACEPUNCH_WS_PORT,
      tls: true,
    };
    this.activeTunnels = new Set();
    this.clientTunnels = new Map(); // clientId -> count
    this.clientHandshakes = new Map(); // clientId -> timestamp[]
    this._handshakePruneTimer = setInterval(() => this._pruneHandshakes(), 60_000);
    this._handshakePruneTimer.unref?.();
  }

  _pruneHandshakes() {
    const cutoff = Date.now() - 60_000;
    for (const [cid, list] of this.clientHandshakes.entries()) {
      const fresh = list.filter((ts) => ts > cutoff);
      if (fresh.length === 0) {
        this.clientHandshakes.delete(cid);
      } else if (fresh.length !== list.length) {
        this.clientHandshakes.set(cid, fresh);
      }
    }
  }

  get activeCount() {
    return this.activeTunnels.size;
  }

  closeAll() {
    if (this._handshakePruneTimer) {
      clearInterval(this._handshakePruneTimer);
      this._handshakePruneTimer = null;
    }
    for (const closeFn of [...this.activeTunnels]) {
      try {
        closeFn({ forceDestroyClient: true });
      } catch {
        // ignore
      }
    }
    this.activeTunnels.clear();
    this.clientTunnels.clear();
    this.clientHandshakes.clear();
  }

  handleUpgrade(req, clientSocket, head = Buffer.alloc(0)) {
    try {
      const parsed = new URL(req.url || '/', 'http://127.0.0.1');
      if (parsed.pathname !== '/v1/rustplus/ws') {
        rejectSocket(clientSocket, 404, 'Not Found', 'not_found');
        return;
      }

      const auth = this.limiter.authenticate(req.headers.authorization);
      if (!auth.ok) {
        const reason = auth.status === 429 ? 'Too Many Requests' : 'Unauthorized';
        rejectSocket(clientSocket, auth.status, reason, auth.error);
        return;
      }
      const clientId = auth.clientId;

      // 防止单用户刷爆 Facepunch 上游 429
      const now = Date.now();
      const recent = (this.clientHandshakes.get(clientId) || []).filter((t) => now - t < 60_000);
      if (recent.length >= 12) {
        this.clientHandshakes.set(clientId, recent);
        rejectSocket(clientSocket, 429, 'Too Many Requests', 'ws_handshake_rate_limited');
        return;
      }
      recent.push(now);
      this.clientHandshakes.set(clientId, recent);

      const maxTunnels = Math.max(1, Number(this.cfg.maxWsTunnels || 100));
      if (this.activeTunnels.size >= maxTunnels) {
        rejectSocket(clientSocket, 503, 'Service Unavailable', 'ws_relay_busy');
        return;
      }
      const curClientCount = this.clientTunnels.get(clientId) || 0;
      if (curClientCount >= 2) {
        rejectSocket(clientSocket, 429, 'Too Many Requests', 'too_many_client_tunnels');
        return;
      }

      const target = buildUpstreamPath(parsed.searchParams);
      if (!target.ok) {
        rejectSocket(clientSocket, target.status, target.status === 403 ? 'Forbidden' : 'Bad Request', target.error);
        return;
      }

      const wsKey = String(req.headers['sec-websocket-key'] || '').trim();
      if (!/^[A-Za-z0-9+/]{22}==$/.test(wsKey)) {
        rejectSocket(clientSocket, 400, 'Bad Request', 'invalid_websocket_key');
        return;
      }
      const rawProto = req.headers['sec-websocket-protocol'];
      const wsProto = Array.isArray(rawProto) ? rawProto.join(', ').trim() : String(rawProto || '').trim();
      if (wsProto && (/[\r\n\0]/.test(wsProto) || wsProto.length > 4096)) {
        rejectSocket(clientSocket, 400, 'Bad Request', 'invalid_websocket_protocol');
        return;
      }

      const connectOpts = {
        host: this.upstream.host,
        port: this.upstream.port,
        ...(this.upstream.tls ? { servername: this.upstream.host } : {}),
      };
      const upstreamSock = this.upstream.tls ? tls.connect(connectOpts) : net.connect(connectOpts);

      let finished = false;
      let upgraded = false;
      let headerBuf = Buffer.alloc(0);
      let connectTimer = null;

      this.clientTunnels.set(clientId, curClientCount + 1);

      const cleanup = (opts = {}) => {
        if (finished) return;
        finished = true;
        if (connectTimer) {
          clearTimeout(connectTimer);
          connectTimer = null;
        }
        headerBuf = null;
        this.activeTunnels.delete(cleanup);
        const count = this.clientTunnels.get(clientId) || 0;
        if (count <= 1) this.clientTunnels.delete(clientId);
        else this.clientTunnels.set(clientId, count - 1);
        if (!upstreamSock.destroyed) upstreamSock.destroy();
        if (!clientSocket.destroyed && (opts?.forceDestroyClient || !clientSocket.writableEnded)) {
          clientSocket.destroy();
        }
      };

      this.activeTunnels.add(cleanup);

      clientSocket.setKeepAlive?.(true, 30_000);
      clientSocket.setTimeout?.(180_000, () => cleanup('idle_timeout'));
      upstreamSock.setKeepAlive?.(true, 30_000);
      upstreamSock.setTimeout?.(180_000, () => cleanup('idle_timeout'));

      connectTimer = setTimeout(() => {
        if (!upgraded) {
          rejectSocket(clientSocket, 504, 'Gateway Timeout', 'upstream_ws_timeout');
          cleanup();
        }
      }, 10_000);
      connectTimer.unref?.();

      const onConnect = () => {
        const lines = [
          `GET ${target.path} HTTP/1.1`,
          `Host: ${this.upstream.host}`,
          'Connection: Upgrade',
          'Upgrade: websocket',
          'Sec-WebSocket-Version: 13',
          `Sec-WebSocket-Key: ${wsKey}`,
        ];
        if (wsProto) lines.push(`Sec-WebSocket-Protocol: ${wsProto}`);
        lines.push('', '');
        upstreamSock.setNoDelay(true);
        upstreamSock.write(lines.join('\r\n'));
      };

      upstreamSock.once(this.upstream.tls ? 'secureConnect' : 'connect', onConnect);

      const onUpstreamData = (chunk) => {
        if (finished || upgraded) return;
        headerBuf = headerBuf && headerBuf.length ? Buffer.concat([headerBuf, chunk]) : chunk;
        if (headerBuf.length > 16 * 1024) {
          clearTimeout(connectTimer);
          connectTimer = null;
          rejectSocket(clientSocket, 502, 'Bad Gateway', 'upstream_header_too_large');
          cleanup();
          return;
        }
        const sepIdx = headerBuf.indexOf('\r\n\r\n');
        if (sepIdx === -1) return;

        clearTimeout(connectTimer);
        connectTimer = null;
        upgraded = true;
        upstreamSock.removeListener('data', onUpstreamData);

        const headerBytes = headerBuf.subarray(0, sepIdx + 4);
        const remainder = headerBuf.subarray(sepIdx + 4);
        headerBuf = null;
        const firstLineEnd = headerBytes.indexOf('\r\n');
        const statusLine = headerBytes.subarray(0, firstLineEnd === -1 ? headerBytes.length : firstLineEnd).toString('latin1');

        if (!/^HTTP\/1\.[01]\s+101\b/i.test(statusLine)) {
          const statusMatch = /^HTTP\/1\.[01]\s+(\d{3})(?:\s+(.*))?$/i.exec(statusLine);
          const parsedCode = statusMatch ? Number(statusMatch[1]) : 502;
          const safeStatus = parsedCode >= 400 && parsedCode <= 599 ? parsedCode : 502;
          const reasonText = (statusMatch?.[2] || http.STATUS_CODES[safeStatus] || 'Bad Gateway')
            .replace(/[\r\n]+/g, ' ')
            .trim();
          rejectSocket(clientSocket, safeStatus, reasonText, `upstream_ws_${safeStatus}`);
          cleanup();
          return;
        }

        if (!clientSocket.destroyed) {
          clientSocket.write(headerBytes);
        }

        clientSocket.setNoDelay(true);
        if (head && head.length) upstreamSock.write(head);
        if (remainder.length && !clientSocket.destroyed) clientSocket.write(remainder);

        clientSocket.pipe(upstreamSock);
        upstreamSock.pipe(clientSocket);
      };

      upstreamSock.on('data', onUpstreamData);
      upstreamSock.on('error', () => {
        if (connectTimer) {
          clearTimeout(connectTimer);
          connectTimer = null;
        }
        if (!upgraded) rejectSocket(clientSocket, 502, 'Bad Gateway', 'upstream_ws_failed');
        cleanup();
      });
      upstreamSock.on('close', () => cleanup('upstream_closed'));
      clientSocket.on('error', () => cleanup('client_error'));
      clientSocket.on('close', () => cleanup('client_closed'));
    } catch {
      rejectSocket(clientSocket, 400, 'Bad Request', 'invalid_url');
    }
  }
}

module.exports = {
  RustPlusWsRelay,
  isPrivateOrDisallowedHost,
  buildUpstreamPath,
};
