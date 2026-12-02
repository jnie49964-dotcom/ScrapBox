'use strict';

const crypto = require('node:crypto');
const http = require('node:http');
const { loadConfig } = require('./config');
const { GatewayLimiter, shortId } = require('./limiter');
const { translateCloud } = require('./translate');
const { lookupPlayer, lookupServer } = require('./lookup');
const { readJsonManifest, serveAssetFile } = require('./assets');
const { RustPlusPairRelay } = require('./rustplus-pair');
const { RustPlusWsRelay } = require('./rustplus-ws');

const MAX_BODY_BYTES = 32 * 1024;

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, Range',
  'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges',
};

function sendJson(res, status, obj, { cors = true, closeConnection = false } = {}) {
  const payload = JSON.stringify(obj);
  const headers = {
    ...(cors ? CORS_HEADERS : {}),
    'Content-Type': 'application/json; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
  };
  if (closeConnection) {
    headers.Connection = 'close';
  }
  res.writeHead(status, headers);
  res.end(payload);
}

function isLoopbackAddress(addr) {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function getClientIp(req) {
  const remoteAddr = req?.socket?.remoteAddress || '';
  if (isLoopbackAddress(remoteAddr)) {
    const rawRealIp = Array.isArray(req.headers?.['x-real-ip'])
      ? req.headers['x-real-ip'][0]
      : req.headers?.['x-real-ip'];
    const realIp = String(rawRealIp || '').trim();
    if (realIp) return realIp;

    const rawXff = Array.isArray(req.headers?.['x-forwarded-for'])
      ? req.headers['x-forwarded-for'].join(',')
      : req.headers?.['x-forwarded-for'];
    const xff = String(rawXff || '').trim();
    if (xff) {
      const parts = xff
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      if (parts.length > 0) return parts[parts.length - 1];
    }
  }
  return remoteAddr || '127.0.0.1';
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const contentLength = Number(req.headers['content-length']);
    if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
      req.pause();
      reject(Object.assign(new Error('payload_too_large'), { status: 413, closeConnection: true }));
      return;
    }

    let settled = false;
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        settled = true;
        req.pause();
        reject(Object.assign(new Error('payload_too_large'), { status: 413, closeConnection: true }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      if (!chunks.length) return resolve({});
      let parsed;
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        reject(Object.assign(new Error('invalid_json'), { status: 400 }));
        return;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        reject(Object.assign(new Error('invalid_json_object'), { status: 400 }));
        return;
      }
      resolve(parsed);
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function verifyBearerSecret(authHeader, expectedSecret) {
  if (typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) return false;
  const provided = Buffer.from(authHeader.slice(7).trim(), 'utf8');
  const expected = Buffer.from(String(expectedSecret || ''), 'utf8');
  if (!expected.length || provided.length !== expected.length) return false;
  return crypto.timingSafeEqual(provided, expected);
}

function buildStatusPayload(cfg, limiter, startedAt, pairRelay, wsRelay) {
  const cloud = limiter.checkCloudAvailable();
  return {
    ok: true,
    service: 'scrapbox-gateway',
    version: '0.4.0',
    cloudEnabled: !limiter.runtimePaused && !cfg.killSwitch,
    cloudAvailable: cloud.available,
    cloudReason: cloud.reason,
    model: cfg.dsModel,
    uptimeSec: Math.max(0, Math.floor((Date.now() - startedAt) / 1000)),
    steamApiConfigured: Boolean(cfg.steamWebApiKey),
    adminConfigured: Boolean(cfg.adminToken),
    inviteRequired: Boolean(cfg.inviteCode),
    budgetDay: limiter.budgetDay,
    rustplusPairRelay: true,
    rustplusWsRelay: true,
    activePairSessions: pairRelay ? pairRelay.activeCount : 0,
    activeWsTunnels: wsRelay ? wsRelay.activeCount : 0,
  };
}

/** No-Log 访问日志：只记录时间、8位哈希ID、方法、裸路径、状态码、耗时与token计数，绝不落盘正文或查询串 */
function accessLog(logFn, { clientId, method, pathname, status, ms, tokens }) {
  if (!logFn) return;
  const tokPart = tokens ? ` tok=${tokens}` : '';
  logFn(`[${new Date().toISOString()}] cid=${clientId || 'anon'} ${method} ${pathname} ${status} ${ms}ms${tokPart}`);
}

function createGatewayServer(cfg = loadConfig(), opts = {}) {
  const limiter = new GatewayLimiter(cfg);
  const pairRelay = new RustPlusPairRelay(cfg, opts.pairDeps);
  const wsRelay = new RustPlusWsRelay(cfg, limiter, opts);
  const logFn = opts.log === undefined ? console.log : opts.log;
  const startedAt = Date.now();

  const server = http.createServer(async (req, res) => {
    const t0 = Date.now();
    const method = req.method || 'GET';
    const clientIp = getClientIp(req);
    let pathname = '/';
    let clientId = shortId(clientIp);
    let loggedStatus = 500;
    let tokCount = 0;
    let isAdminRoute = false;

    try {
      let parsedUrl;
      try {
        parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
        pathname = parsedUrl.pathname;
      } catch {
        loggedStatus = 400;
        sendJson(res, 400, { ok: false, error: 'invalid_url' });
        return;
      }

      isAdminRoute = pathname === '/v1/admin/cloud';
      if (!isAdminRoute) {
        for (const [k, v] of Object.entries(CORS_HEADERS)) {
          res.setHeader(k, v);
        }
      }

      if (method === 'OPTIONS') {
        loggedStatus = 204;
        res.writeHead(204, isAdminRoute ? {} : CORS_HEADERS);
        res.end();
        return;
      }

      if (method === 'GET' && pathname === '/v1/status') {
        loggedStatus = 200;
        sendJson(res, 200, buildStatusPayload(cfg, limiter, startedAt, pairRelay, wsRelay));
        return;
      }

      if (method === 'GET' && pathname === '/v1/models/manifest') {
        const manifest = readJsonManifest(cfg.modelsManifestPath, req, cfg);
        loggedStatus = manifest ? 200 : 404;
        sendJson(res, loggedStatus, manifest || { error: 'manifest_not_found' });
        return;
      }

      if (method === 'GET' && pathname === '/v1/app/update') {
        const update = readJsonManifest(cfg.appUpdatePath, req, cfg);
        loggedStatus = update ? 200 : 404;
        sendJson(res, loggedStatus, update || { error: 'update_manifest_not_found' });
        return;
      }

      if ((method === 'GET' || method === 'HEAD') && pathname.startsWith('/v1/assets/')) {
        let filename;
        try {
          filename = decodeURIComponent(pathname.slice('/v1/assets/'.length));
        } catch {
          loggedStatus = 400;
          sendJson(res, 400, { ok: false, error: 'invalid_asset_name' });
          return;
        }
        const r = serveAssetFile(req, res, filename, cfg);
        loggedStatus = r.status;
        return;
      }

      if (method === 'POST' && pathname === '/v1/register') {
        const body = await readJsonBody(req);
        const reg = limiter.registerToken(clientIp, String(body.inviteCode || ''));
        if (!reg.ok) {
          loggedStatus = reg.status;
          sendJson(res, reg.status, { ok: false, error: reg.error });
          return;
        }
        clientId = reg.clientId;
        loggedStatus = 200;
        sendJson(res, 200, { ok: true, token: reg.token });
        return;
      }

      if (method === 'POST' && pathname === '/v1/admin/cloud') {
        if (!cfg.adminToken) {
          loggedStatus = 503;
          sendJson(res, 503, { ok: false, error: 'admin_not_configured' }, { cors: false });
          return;
        }
        if (!verifyBearerSecret(req.headers.authorization, cfg.adminToken)) {
          loggedStatus = 403;
          sendJson(res, 403, { ok: false, error: 'forbidden' }, { cors: false });
          return;
        }
        const body = await readJsonBody(req);
        const action = String(body.action || '').trim();
        if (action === 'disable') {
          limiter.setCloudPaused(true);
          loggedStatus = 200;
          sendJson(res, 200, { ...buildStatusPayload(cfg, limiter, startedAt, pairRelay, wsRelay), action }, { cors: false });
          return;
        }
        if (action === 'enable') {
          limiter.setCloudPaused(false);
          loggedStatus = 200;
          sendJson(res, 200, { ...buildStatusPayload(cfg, limiter, startedAt, pairRelay, wsRelay), action }, { cors: false });
          return;
        }
        if (action === 'reload') {
          const nextCfg = loadConfig(cfg.baseDir, { preferFile: true });
          Object.assign(cfg, nextCfg);
          limiter.resetRuntime(cfg);
          loggedStatus = 200;
          sendJson(res, 200, { ...buildStatusPayload(cfg, limiter, startedAt, pairRelay, wsRelay), action }, { cors: false });
          return;
        }
        if (action === 'restart') {
          loggedStatus = 200;
          sendJson(res, 200, { ok: true, action: 'restart', restarting: true }, { cors: false });
          if (opts.allowProcessExit !== false) {
            setTimeout(() => {
              pairRelay.closeAll();
              wsRelay.closeAll();
              limiter.close?.();
              server.closeIdleConnections?.();
              server.close(() => process.exit(0));
              setTimeout(() => process.exit(0), 3000).unref();
            }, 150).unref();
          }
          return;
        }
        loggedStatus = 400;
        sendJson(res, 400, { ok: false, error: 'invalid_action' }, { cors: false });
        return;
      }

      // 其余业务路由需要 Bearer 实例令牌
      const needsAuth =
        (method === 'POST' && (pathname === '/v1/translate' || pathname === '/v1/rustplus/pair/stream')) ||
        (method === 'GET' && (pathname === '/v1/lookup/player' || pathname === '/v1/lookup/server'));

      if (needsAuth) {
        const auth = limiter.authenticate(req.headers.authorization);
        if (!auth.ok) {
          loggedStatus = auth.status;
          sendJson(res, auth.status, { ok: false, error: auth.error });
          return;
        }
        clientId = auth.clientId;
      }

      if (method === 'POST' && pathname === '/v1/translate') {
        const body = await readJsonBody(req);
        const result = await translateCloud(body, cfg, limiter);
        loggedStatus = result.status;
        if (!result.ok) {
          sendJson(res, result.status, { ok: false, error: result.error });
          return;
        }
        tokCount = Number(result.usage?.total_tokens || 0);
        sendJson(res, 200, result.data);
        return;
      }

      if (method === 'GET' && pathname === '/v1/lookup/player') {
        const q = parsedUrl.searchParams.get('q') || '';
        const result = await lookupPlayer(q, cfg);
        loggedStatus = result.status;
        if (!result.ok) {
          sendJson(res, result.status, { ok: false, error: result.error });
          return;
        }
        sendJson(res, 200, result.data);
        return;
      }

      if (method === 'POST' && pathname === '/v1/rustplus/pair/stream') {
        const body = await readJsonBody(req);
        const result = await pairRelay.handlePairStream(req, res, { clientId, body });
        loggedStatus = result.status || 200;
        if (!result.ok && !res.headersSent) {
          sendJson(res, result.status, { ok: false, error: result.error });
        }
        return;
      }

      if (method === 'GET' && pathname === '/v1/lookup/server') {
        const q = parsedUrl.searchParams.get('q') || '';
        const result = await lookupServer(q, cfg);
        loggedStatus = result.status;
        if (!result.ok) {
          sendJson(res, result.status, { ok: false, error: result.error });
          return;
        }
        sendJson(res, 200, result.data);
        return;
      }

      loggedStatus = 404;
      sendJson(res, 404, { ok: false, error: 'not_found' });
    } catch (err) {
      loggedStatus = err.status || 500;
      if (!res.headersSent) {
        sendJson(
          res,
          loggedStatus,
          { ok: false, error: err.status ? err.message : 'internal_error' },
          { cors: !isAdminRoute, closeConnection: Boolean(err.closeConnection || loggedStatus === 413) }
        );
      }
    } finally {
      accessLog(logFn, {
        clientId,
        method,
        pathname,
        status: loggedStatus,
        ms: Date.now() - t0,
        tokens: tokCount,
      });
    }
  });

  server.on('upgrade', (req, socket, head) => {
    try {
      wsRelay.handleUpgrade(req, socket, head);
    } catch {
      if (socket && !socket.destroyed) socket.destroy();
    }
  });

  server.on('close', () => {
    pairRelay.closeAll();
    wsRelay.closeAll();
    limiter.close?.();
  });

  return { server, limiter, cfg, pairRelay, wsRelay };
}

if (require.main === module) {
  const cfg = loadConfig();
  const { server, pairRelay, wsRelay, limiter } = createGatewayServer(cfg);
  server.listen(cfg.port, cfg.host, () => {
    console.log(`[scrapbox-gateway] listening on http://${cfg.host}:${cfg.port}`);
  });

  const shutdown = () => {
    pairRelay.closeAll();
    wsRelay.closeAll();
    limiter.close?.();
    server.closeIdleConnections?.();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

module.exports = { createGatewayServer, getClientIp };
