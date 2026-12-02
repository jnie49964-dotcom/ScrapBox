'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { pipeline } = require('node:stream');

const SAFE_NAME_RE = /^[a-zA-Z0-9._-]+$/;

function resolveBaseUrl(req, cfg) {
  if (cfg.publicBaseUrl) return cfg.publicBaseUrl;
  const rawProto = Array.isArray(req.headers['x-forwarded-proto'])
    ? req.headers['x-forwarded-proto'][0]
    : req.headers['x-forwarded-proto'];
  const protoCandidate = String(rawProto || '').split(',')[0].trim().toLowerCase();
  const proto = protoCandidate === 'https' || protoCandidate === 'http' ? protoCandidate : 'http';

  const rawHost = Array.isArray(req.headers.host) ? req.headers.host[0] : req.headers.host;
  const hostCandidate = String(rawHost || '').split(',')[0].trim();
  const fallbackHost = `${cfg.host}:${cfg.port}`;
  const host =
    hostCandidate &&
    hostCandidate.length <= 255 &&
    /^[a-zA-Z0-9.\-:\[\]]+$/.test(hostCandidate) &&
    !/[\r\n\0\/\\@]/.test(hostCandidate)
      ? hostCandidate
      : fallbackHost;
  return `${proto}://${host}`;
}

function readJsonManifest(filePath, req, cfg) {
  if (!fs.existsSync(filePath)) return null;
  const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  const baseUrl = resolveBaseUrl(req, cfg);
  if (raw && Array.isArray(raw.models)) {
    raw.models = raw.models.map((m) => ({
      ...m,
      url: typeof m.url === 'string' && m.url.startsWith('/') ? `${baseUrl}${m.url}` : m.url,
    }));
  }
  if (raw && typeof raw.url === 'string' && raw.url.startsWith('/')) {
    raw.url = `${baseUrl}${raw.url}`;
  }
  return raw;
}

function serveAssetFile(req, res, filename, cfg) {
  if (!filename || !SAFE_NAME_RE.test(filename) || filename.includes('..')) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'invalid_asset_name' }));
    return { status: 400 };
  }

  const resolvedDir = path.resolve(cfg.assetsDir);
  const fullPath = path.resolve(resolvedDir, filename);
  if (!fullPath.startsWith(resolvedDir + path.sep)) {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'forbidden_path' }));
    return { status: 403 };
  }

  if (!fs.existsSync(fullPath)) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'asset_not_found' }));
    return { status: 404 };
  }

  const stat = fs.statSync(fullPath);
  if (!stat.isFile()) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'asset_not_found' }));
    return { status: 404 };
  }

  const total = stat.size;
  const baseHeaders = {
    'Content-Type': 'application/octet-stream',
    'Accept-Ranges': 'bytes',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'public, max-age=86400',
  };

  const rangeHeader = req.headers.range;
  if (rangeHeader) {
    const m = /^bytes=(\d*)-(\d*)$/i.exec(String(rangeHeader).trim());
    if (!m || (m[1] === '' && m[2] === '') || total <= 0) {
      res.writeHead(416, { ...baseHeaders, 'Content-Range': `bytes */${total}` });
      res.end();
      return { status: 416 };
    }
    let start;
    let end;
    if (m[1] === '' && m[2] !== '') {
      const suffixLen = Number(m[2]);
      if (!Number.isFinite(suffixLen) || suffixLen <= 0) {
        res.writeHead(416, { ...baseHeaders, 'Content-Range': `bytes */${total}` });
        res.end();
        return { status: 416 };
      }
      start = Math.max(0, total - suffixLen);
      end = total - 1;
    } else {
      start = Number(m[1]);
      end = m[2] !== '' ? Math.min(total - 1, Number(m[2])) : total - 1;
    }
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || start >= total) {
      res.writeHead(416, { ...baseHeaders, 'Content-Range': `bytes */${total}` });
      res.end();
      return { status: 416 };
    }
    const chunkLen = end - start + 1;
    res.writeHead(206, {
      ...baseHeaders,
      'Content-Range': `bytes ${start}-${end}/${total}`,
      'Content-Length': chunkLen,
    });
    if (req.method === 'HEAD') {
      res.end();
      return { status: 206 };
    }
    pipeline(fs.createReadStream(fullPath, { start, end }), res, () => {});
    return { status: 206 };
  }

  res.writeHead(200, { ...baseHeaders, 'Content-Length': total });
  if (req.method === 'HEAD') {
    res.end();
    return { status: 200 };
  }
  pipeline(fs.createReadStream(fullPath), res, () => {});
  return { status: 200 };
}

module.exports = { readJsonManifest, serveAssetFile, resolveBaseUrl };
