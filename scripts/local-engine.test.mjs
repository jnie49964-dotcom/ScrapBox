import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { LocalEngineManager } from './local-engine.mjs';

function createMockAssetServer(payloadBytes, overrideSha = null) {
  const actualSha = crypto.createHash('sha256').update(payloadBytes).digest('hex');
  const sha = overrideSha || actualSha;
  const rangeRequests = [];

  const server = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    if (u.pathname === '/v1/models/manifest') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          version: 'test-1',
          models: [
            {
              id: 'test-model',
              filename: 'test-model.gguf',
              url: '/v1/assets/test-model.gguf',
              bytes: payloadBytes.length,
              sha256: sha,
            },
          ],
        })
      );
      return;
    }

    if (u.pathname === '/v1/assets/test-model.gguf') {
      const range = req.headers.range;
      if (range) {
        rangeRequests.push(range);
        const m = /^bytes=(\d+)-(\d*)$/i.exec(String(range));
        const start = m ? Number(m[1]) : 0;
        const end = m && m[2] ? Math.min(payloadBytes.length - 1, Number(m[2])) : payloadBytes.length - 1;
        const slice = payloadBytes.subarray(start, end + 1);
        res.writeHead(206, {
          'Content-Type': 'application/octet-stream',
          'Content-Range': `bytes ${start}-${end}/${payloadBytes.length}`,
          'Content-Length': slice.length,
        });
        res.end(slice);
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': payloadBytes.length,
      });
      res.end(payloadBytes);
      return;
    }

    res.writeHead(404);
    res.end();
  });

  return { server, rangeRequests, actualSha };
}

test('full manifest deploy, SHA-256 verification, skip on redeploy, and removeModel', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-eng-test1-'));
  const payload = Buffer.concat([Buffer.from('GGUF'), crypto.randomBytes(64 * 1024)]);
  const { server } = createMockAssetServer(payload);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const mgr = new LocalEngineManager({
      dataDir: tmpDir,
      modelFilename: 'test-model.gguf',
      port: 18991,
      llamaServerBin: '',
    });

    const p1 = await mgr.startDeploy(base, { autoStart: false });
    assert.equal(p1.stage, 'ready');
    assert.equal(p1.percent, 100);

    const st1 = await mgr.getStatus();
    assert.equal(st1.installed, true);
    assert.equal(st1.modelSizeBytes, payload.length);

    // Second deploy verifies existing file and succeeds cleanly
    const p2 = await mgr.startDeploy(base, { autoStart: false });
    assert.equal(p2.stage, 'ready');
    assert.match(p2.detail, /校验/);

    // Remove deletes installed model
    const st2 = await mgr.removeModel();
    assert.equal(st2.installed, false);
    assert.equal(fs.existsSync(mgr.getModelPath()), false);
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('resumable Range download continues from partial .part file', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-eng-test2-'));
  const payload = crypto.randomBytes(80 * 1024);
  const { server, rangeRequests } = createMockAssetServer(payload);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const mgr = new LocalEngineManager({
      dataDir: tmpDir,
      modelFilename: 'test-model.gguf',
      port: 18992,
      llamaServerBin: '',
    });
    fs.mkdirSync(mgr.modelsDir, { recursive: true });
    const half = 32 * 1024;
    fs.writeFileSync(`${mgr.getModelPath()}.part`, payload.subarray(0, half));

    const res = await mgr.startDeploy(base, { autoStart: false });
    assert.equal(res.stage, 'ready');
    assert.equal(rangeRequests[0], `bytes=${half}-`);
    assert.deepEqual(fs.readFileSync(mgr.getModelPath()), payload);
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('corrupted SHA-256 fails cleanly and cleans .part file', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-eng-test3-'));
  const payload = crypto.randomBytes(16 * 1024);
  const { server } = createMockAssetServer(payload, '0'.repeat(64));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const mgr = new LocalEngineManager({
      dataDir: tmpDir,
      modelFilename: 'test-model.gguf',
      port: 18993,
      llamaServerBin: '',
    });
    const res = await mgr.startDeploy(base, { autoStart: false });
    assert.equal(res.stage, 'error');
    assert.match(res.error, /SHA-256/);
    assert.equal(fs.existsSync(mgr.getModelPath()), false);
    assert.equal(fs.existsSync(`${mgr.getModelPath()}.part`), false);
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('transient mid-stream drop automatically retries and resumes from .part', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-eng-test4-'));
  const payload = crypto.randomBytes(96 * 1024);
  const actualSha = crypto.createHash('sha256').update(payload).digest('hex');
  let assetCalls = 0;

  const server = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    if (u.pathname === '/v1/models/manifest') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          version: 'test-drop',
          models: [{ id: 'test-model', filename: 'test-model.gguf', url: '/v1/assets/test-model.gguf', bytes: payload.length, sha256: actualSha }],
        })
      );
      return;
    }
    if (u.pathname === '/v1/assets/test-model.gguf') {
      assetCalls += 1;
      if (assetCalls === 1) {
        // Send full Content-Length header, write only 30 KB, and drop TCP socket cleanly to trigger retry
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': payload.length });
        res.write(payload.subarray(0, 30 * 1024));
        setTimeout(() => req.socket.destroy(), 15);
        return;
      }
      const m = /^bytes=(\d+)-$/i.exec(String(req.headers.range || ''));
      const start = m ? Number(m[1]) : 0;
      const slice = payload.subarray(start);
      res.writeHead(206, {
        'Content-Type': 'application/octet-stream',
        'Content-Range': `bytes ${start}-${payload.length - 1}/${payload.length}`,
        'Content-Length': slice.length,
      });
      res.end(slice);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const mgr = new LocalEngineManager({
      dataDir: tmpDir,
      modelFilename: 'test-model.gguf',
      port: 18994,
      llamaServerBin: '',
    });
    const res = await mgr.startDeploy(base, { autoStart: false });
    assert.equal(res.stage, 'ready');
    assert.equal(assetCalls, 2);
    assert.deepEqual(fs.readFileSync(mgr.getModelPath()), payload);
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('cancelDeploy sets cancelled flag cleanly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-eng-test5-'));
  try {
    const mgr = new LocalEngineManager({ dataDir: tmpDir, llamaServerBin: '' });
    const p = mgr.cancelDeploy();
    assert.equal(p.stage, 'idle');
    assert.equal(p.cancelled, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
