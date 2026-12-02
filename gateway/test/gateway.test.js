'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const net = require('node:net');
const { createGatewayServer, getClientIp } = require('../src/server');
const { buildSystemPrompt, detectSourceLang, extractProtectedEntities, translateCloud } = require('../src/translate');
const { resolveBaseUrl } = require('../src/assets');
const { LruCache } = require('../src/lookup');
const {
  encodeVarint,
  encodeAndroidCheckinRequest,
  encodeMcsLoginFrame,
  decodeMcsDataMessageStanza,
  extractPairingFromAppData,
} = require('../src/rustplus-pair');
const { isPrivateOrDisallowedHost, buildUpstreamPath } = require('../src/rustplus-ws');

function makeTempConfig() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-gw-test-'));
  const assetsDir = path.join(dir, 'assets');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(assetsDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  const sampleBytes = Buffer.from('SCRAPBOX_GGUF_SAMPLE_HEADER_0123456789');
  fs.writeFileSync(path.join(assetsDir, 'sample.gguf'), sampleBytes);
  const sha = crypto.createHash('sha256').update(sampleBytes).digest('hex');

  const modelsManifestPath = path.join(dataDir, 'models-manifest.json');
  fs.writeFileSync(
    modelsManifestPath,
    JSON.stringify({
      version: 'test-1',
      models: [{ id: 'sample', filename: 'sample.gguf', url: '/v1/assets/sample.gguf', bytes: sampleBytes.length, sha256: sha }],
    })
  );

  const appUpdatePath = path.join(dataDir, 'app-update.json');
  fs.writeFileSync(appUpdatePath, JSON.stringify({ version: '0.2.0', notes: 'test' }));

  return {
    dir,
    sampleBytes,
    cfg: {
      baseDir: dir,
      host: '127.0.0.1',
      port: 0,
      publicBaseUrl: '',
      dsApiKey: '',
      dsBaseUrl: 'https://api.deepseek.com/v1',
      dsModel: 'deepseek-chat',
      steamWebApiKey: '',
      battlemetricsToken: '',
      inviteCode: '',
      adminToken: '',
      dailyBudgetUsd: 5.0,
      killSwitch: false,
      rateLimitPerMin: 30,
      registerPerIpDay: 5,
      modelsManifestPath,
      appUpdatePath,
      assetsDir,
      tokensFile: path.join(dataDir, 'tokens.json'),
    },
  };
}

test('status, auth, register, and translate unconfigured 503', async () => {
  const { cfg, dir } = makeTempConfig();
  const { server } = createGatewayServer(cfg, { log: null });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    const st = await fetch(`${base}/v1/status`);
    assert.equal(st.status, 200);
    const stBody = await st.json();
    assert.equal(stBody.ok, true);
    assert.equal(stBody.cloudAvailable, false);

    // Reject unauthenticated translate
    const unauth = await fetch(`${base}/v1/translate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'hello' }),
    });
    assert.equal(unauth.status, 401);

    // Register token
    const reg = await fetch(`${base}/v1/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(reg.status, 200);
    const regBody = await reg.json();
    assert.ok(regBody.token.startsWith('sbx_'));

    // Authenticated translate returns 503 when DS_API_KEY is empty
    const tr = await fetch(`${base}/v1/translate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${regBody.token}`,
      },
      body: JSON.stringify({ text: 'need backup at M14', targetLang: 'zh-CN' }),
    });
    assert.equal(tr.status, 503);
    const trBody = await tr.json();
    assert.equal(trBody.error, 'upstream_not_configured');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('models manifest and HTTP Range asset download', async () => {
  const { cfg, dir, sampleBytes } = makeTempConfig();
  const { server } = createGatewayServer(cfg, { log: null });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const mRes = await fetch(`${base}/v1/models/manifest`);
    assert.equal(mRes.status, 200);
    const manifest = await mRes.json();
    assert.equal(manifest.models[0].bytes, sampleBytes.length);
    assert.ok(manifest.models[0].url.startsWith(base));

    const rRes = await fetch(`${base}/v1/assets/sample.gguf`, {
      headers: { Range: 'bytes=0-15' },
    });
    assert.equal(rRes.status, 206);
    assert.equal(rRes.headers.get('content-range'), `bytes 0-15/${sampleBytes.length}`);
    const slice = Buffer.from(await rRes.arrayBuffer());
    assert.equal(slice.toString('utf8'), 'SCRAPBOX_GGUF_SA');

    // Path traversal rejected
    const badRes = await fetch(`${base}/v1/assets/..%2Fpackage.json`);
    assert.equal(badRes.status, 400);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CORS preflight, buildSystemPrompt options, and admin cloud lifecycle', async () => {
  const prompt = buildSystemPrompt({
    style: 'polite',
    rustSlang: false,
    preserveEntities: false,
    concise: false,
    customGlossary: [
      { src: 'fob', dst: '前哨堡垒' },
      { src: 'tc\n', dst: '"领地柜"' },
      { src: '', dst: 'ignored' },
    ],
  });
  assert.match(prompt, /friendly, diplomatic, and polite/i);
  assert.ok(!prompt.includes('raid=抄家/炸家'));
  assert.ok(!prompt.includes('Preserve grid coordinates'));
  assert.ok(prompt.includes('Always translate "fob" as "前哨堡垒".'));
  assert.ok(prompt.includes('Always translate "tc" as "领地柜".'));
  assert.equal(detectSourceLang('需要支援'), 'zh');
  assert.equal(detectSourceLang('они идут'), 'ru');
  assert.equal(detectSourceLang('help at M14'), 'en');
  assert.deepEqual(extractProtectedEntities('need 4 hv rockets at M14'), ['4', 'M14']);

  // Without adminToken configured -> 503
  const { cfg: noAdminCfg, dir: dir1 } = makeTempConfig();
  const srv1 = createGatewayServer(noAdminCfg, { log: null, allowProcessExit: false }).server;
  await new Promise((resolve) => srv1.listen(0, '127.0.0.1', resolve));
  const base1 = `http://127.0.0.1:${srv1.address().port}`;
  try {
    const optRes = await fetch(`${base1}/v1/translate`, { method: 'OPTIONS' });
    assert.equal(optRes.status, 204);
    assert.equal(optRes.headers.get('access-control-allow-origin'), '*');

    const unconf = await fetch(`${base1}/v1/admin/cloud`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'disable' }),
    });
    assert.equal(unconf.status, 503);
  } finally {
    await new Promise((resolve) => srv1.close(resolve));
    fs.rmSync(dir1, { recursive: true, force: true });
  }

  // With adminToken configured -> 403 on wrong token, enable/disable/reload succeed
  const { cfg, dir } = makeTempConfig();
  cfg.dsApiKey = 'test-key-placeholder';
  cfg.adminToken = 'admin-secret-xyz';
  fs.writeFileSync(path.join(dir, '.env'), 'DS_API_KEY=reloaded-key\nDS_MODEL=deepseek-chat\nADMIN_TOKEN=admin-secret-xyz\n');
  const { server } = createGatewayServer(cfg, { log: null, allowProcessExit: false });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const badAuth = await fetch(`${base}/v1/admin/cloud`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer wrong' },
      body: JSON.stringify({ action: 'disable' }),
    });
    assert.equal(badAuth.status, 403);

    const dis = await fetch(`${base}/v1/admin/cloud`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer admin-secret-xyz' },
      body: JSON.stringify({ action: 'disable' }),
    });
    assert.equal(dis.status, 200);
    const disBody = await dis.json();
    assert.equal(disBody.cloudEnabled, false);
    assert.equal(disBody.cloudAvailable, false);
    assert.equal(disBody.cloudReason, 'paused_by_admin');

    const en = await fetch(`${base}/v1/admin/cloud`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer admin-secret-xyz' },
      body: JSON.stringify({ action: 'enable' }),
    });
    assert.equal(en.status, 200);
    const enBody = await en.json();
    assert.equal(enBody.cloudEnabled, true);
    assert.equal(enBody.cloudAvailable, true);

    const rel = await fetch(`${base}/v1/admin/cloud`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer admin-secret-xyz' },
      body: JSON.stringify({ action: 'reload' }),
    });
    assert.equal(rel.status, 200);
    assert.equal(cfg.dsApiKey, 'reloaded-key');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function sendRawHttpRequest(port, rawRequest) {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: '127.0.0.1', port }, () => {
      sock.write(rawRequest);
    });
    const chunks = [];
    sock.on('data', (d) => chunks.push(d));
    sock.on('close', () => resolve(Buffer.concat(chunks).toString('utf8')));
    sock.on('error', reject);
  });
}

test('regression: invalid URL, invalid JSON object, 413 pause/close, admin CORS removal, and getClientIp anti-spoofing', async () => {
  // getClientIp 伪造头防护测试
  assert.equal(
    getClientIp({
      socket: { remoteAddress: '198.51.100.77' },
      headers: { 'x-real-ip': '10.0.0.1', 'x-forwarded-for': '1.2.3.4, 5.6.7.8' },
    }),
    '198.51.100.77'
  );
  assert.equal(
    getClientIp({
      socket: { remoteAddress: '127.0.0.1' },
      headers: { 'x-real-ip': '198.51.100.10', 'x-forwarded-for': '10.0.0.1, 198.51.100.20' },
    }),
    '198.51.100.10'
  );
  assert.equal(
    getClientIp({
      socket: { remoteAddress: '::ffff:127.0.0.1' },
      headers: { 'x-forwarded-for': '10.0.0.1, 198.51.100.20' },
    }),
    '198.51.100.20'
  );
  assert.equal(
    getClientIp({
      socket: { remoteAddress: '::1' },
      headers: { 'x-forwarded-for': '203.0.113.9' },
    }),
    '203.0.113.9'
  );

  const { cfg, dir } = makeTempConfig();
  cfg.adminToken = 'admin-secret-regression';
  const { server } = createGatewayServer(cfg, { log: null, allowProcessExit: false });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const gwPort = server.address().port;
  const base = `http://127.0.0.1:${gwPort}`;

  try {
    const st = await fetch(`${base}/v1/status`);
    const stJson = await st.json();
    assert.equal(stJson.version, '0.3.0');

    // 非法 URL 不崩进程（返回 400 invalid_url）
    const badUrlRaw = await sendRawHttpRequest(gwPort, 'GET http://[::1/bad HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n');
    assert.match(badUrlRaw, /^HTTP\/1\.1 400\b/);
    assert.match(badUrlRaw, /"error":"invalid_url"/);

    // /v1/assets/* 非法 percent-encoding 返回 400 invalid_asset_name
    const badAssetEnc = await fetch(`${base}/v1/assets/%E0%A4%A`);
    assert.equal(badAssetEnc.status, 400);
    assert.equal((await badAssetEnc.json()).error, 'invalid_asset_name');

    // 非法 WebSocket Upgrade URL 不崩进程
    const badUpgradeRaw = await sendRawHttpRequest(
      gwPort,
      'GET http://[::1/bad HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n'
    );
    assert.match(badUpgradeRaw, /^HTTP\/1\.1 400\b/);
    assert.match(badUpgradeRaw, /"error":"invalid_url"/);

    // POST null / 数组 / 原始值返回 400 invalid_json_object
    for (const payload of ['null', '[1,2,3]', '"hello"', '123']) {
      const r = await fetch(`${base}/v1/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: payload,
      });
      assert.equal(r.status, 400);
      assert.equal((await r.json()).error, 'invalid_json_object');
    }

    // 超限 JSON 体返回 413 且响应头含 Connection: close
    const hugeBody = JSON.stringify({ inviteCode: 'x'.repeat(40 * 1024) });
    const hugeRes = await fetch(`${base}/v1/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: hugeBody,
    });
    assert.equal(hugeRes.status, 413);
    assert.equal(hugeRes.headers.get('connection'), 'close');

    // /v1/admin/cloud 不输出通配 Access-Control-Allow-Origin: *
    const adminOpt = await fetch(`${base}/v1/admin/cloud`, { method: 'OPTIONS' });
    assert.equal(adminOpt.status, 204);
    assert.equal(adminOpt.headers.get('access-control-allow-origin'), null);

    const adminForbidden = await fetch(`${base}/v1/admin/cloud`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer wrong' },
      body: JSON.stringify({ action: 'disable' }),
    });
    assert.equal(adminForbidden.status, 403);
    assert.equal(adminForbidden.headers.get('access-control-allow-origin'), null);

    const adminOk = await fetch(`${base}/v1/admin/cloud`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer admin-secret-regression' },
      body: JSON.stringify({ action: 'disable' }),
    });
    assert.equal(adminOk.status, 200);
    assert.equal(adminOk.headers.get('access-control-allow-origin'), null);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('regression: suffix Range bytes=-200, resolveBaseUrl validation, translate length/lang, and LruCache LRU order', async () => {
  const { cfg, dir } = makeTempConfig();
  const largePayload = Buffer.alloc(500);
  for (let i = 0; i < 500; i += 1) largePayload[i] = 65 + (i % 26);
  fs.writeFileSync(path.join(cfg.assetsDir, 'large.bin'), largePayload);

  // resolveBaseUrl 校验协议与 host
  assert.equal(
    resolveBaseUrl({ headers: { 'x-forwarded-proto': 'javascript', host: 'evil.com/path' } }, { host: '127.0.0.1', port: 8799, publicBaseUrl: '' }),
    'http://127.0.0.1:8799'
  );
  assert.equal(
    resolveBaseUrl({ headers: { 'x-forwarded-proto': 'https, http', host: 'api.example.com' } }, { host: '127.0.0.1', port: 8799, publicBaseUrl: '' }),
    'https://api.example.com'
  );

  // LruCache.set 更新已有键移到最新
  const cache = new LruCache(2, 60_000);
  cache.set('a', 1);
  cache.set('b', 2);
  cache.set('a', 10); // 'a' 应刷新为最新，淘汰 'b'
  cache.set('c', 3);
  assert.equal(cache.get('b'), null);
  assert.equal(cache.get('a'), 10);
  assert.equal(cache.get('c'), 3);

  cfg.dsApiKey = 'dummy-key';
  const { server } = createGatewayServer(cfg, { log: null });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    // bytes=-200 后缀 Range 返回最后 200 字节
    const suffixRes = await fetch(`${base}/v1/assets/large.bin`, {
      headers: { Range: 'bytes=-200' },
    });
    assert.equal(suffixRes.status, 206);
    assert.equal(suffixRes.headers.get('content-range'), 'bytes 300-499/500');
    const suffixBuf = Buffer.from(await suffixRes.arrayBuffer());
    assert.equal(suffixBuf.length, 200);
    assert.deepEqual(suffixBuf, largePayload.subarray(300, 500));

    // bytes=-0 和 bytes=- 返回 416
    assert.equal((await fetch(`${base}/v1/assets/large.bin`, { headers: { Range: 'bytes=-0' } })).status, 416);
    assert.equal((await fetch(`${base}/v1/assets/large.bin`, { headers: { Range: 'bytes=-' } })).status, 416);

    const reg = await (await fetch(`${base}/v1/register`, { method: 'POST', body: '{}' })).json();

    // translate 超长文本 (> 1000) 返回 400 text_too_long
    const longRes = await fetch(`${base}/v1/translate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${reg.token}` },
      body: JSON.stringify({ text: 'a'.repeat(1001), targetLang: 'zh-CN' }),
    });
    assert.equal(longRes.status, 400);
    assert.equal((await longRes.json()).error, 'text_too_long');

    // translate 非白名单 targetLang 返回 400 unsupported_target_lang
    const badLangRes = await fetch(`${base}/v1/translate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${reg.token}` },
      body: JSON.stringify({ text: 'hello', targetLang: 'fr' }),
    });
    assert.equal(badLangRes.status, 400);
    assert.equal((await badLangRes.json()).error, 'unsupported_target_lang');

    // translate 网络异常映射为 502（非 AbortError）
    const origFetch = global.fetch;
    global.fetch = async () => {
      throw new Error('network_down');
    };
    try {
      const errRes = await translateCloud(
        { text: 'hello', targetLang: 'ja' },
        { ...cfg, dsBaseUrl: 'https://invalid.example.test/v1' },
        { checkCloudAvailable: () => ({ available: true }) }
      );
      assert.equal(errRes.ok, false);
      assert.equal(errRes.status, 502);
    } finally {
      global.fetch = origFetch;
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('regression: wsKey/wsProto validation, deformed private IP blocking, and non-101 upstream response', async () => {
  // 变形私网 IP 与保留网段拦截
  for (const badHost of [
    '2130706433',
    '0x7f000001',
    '0177.0.0.1',
    '127.01.0.1',
    '127.1',
    '127.0.1',
    '0x7f.0.0.1',
    '192.0.0.1',
    '192.0.2.5',
    '198.18.0.1',
    '198.19.255.1',
    '198.51.100.2',
    '203.0.113.8',
    'localhost.localhost',
    'singleword',
    'foo.123',
  ]) {
    assert.equal(isPrivateOrDisallowedHost(badHost), true, `expected disallowed: ${badHost}`);
  }
  assert.equal(isPrivateOrDisallowedHost('play.rust-server.example.com'), false);

  // Mock 上游返回 429 非 101 响应
  const upstream429 = net.createServer((sock) => {
    sock.once('data', () => {
      sock.write('HTTP/1.1 429 Too Many Requests\r\nTransfer-Encoding: chunked\r\n\r\n');
    });
  });
  await new Promise((r) => upstream429.listen(0, '127.0.0.1', r));
  const upPort = upstream429.address().port;

  const { cfg, dir } = makeTempConfig();
  const { server } = createGatewayServer(cfg, {
    log: null,
    wsUpstream: { host: '127.0.0.1', port: upPort, tls: false },
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const gwPort = server.address().port;

  try {
    const reg = await (await fetch(`http://127.0.0.1:${gwPort}/v1/register`, { method: 'POST', body: '{}' })).json();

    // 畸形 wsKey 返回 400 invalid_websocket_key
    const badKeyResp = await sendRawHttpRequest(
      gwPort,
      `GET /v1/rustplus/ws?mode=relay&serverId=12345678-1234-1234-1234-1234567890ab HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${reg.token}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: bad-key\r\n\r\n`
    );
    assert.match(badKeyResp, /^HTTP\/1\.1 400\b/);
    assert.match(badKeyResp, /"error":"invalid_websocket_key"/);

    // 上游非 101 时返回完整自包含 JSON HTTP 响应，无残缺 chunked 头
    const non101Resp = await sendRawHttpRequest(
      gwPort,
      `GET /v1/rustplus/ws?mode=relay&serverId=12345678-1234-1234-1234-1234567890ab HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${reg.token}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`
    );
    assert.match(non101Resp, /^HTTP\/1\.1 429\b/);
    assert.match(non101Resp, /Content-Length:/i);
    assert.match(non101Resp, /"error":"upstream_ws_429"/);
  } finally {
    await new Promise((r) => server.close(r));
    await new Promise((r) => upstream429.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('regression: mcsSocket decode error SSE without crash, iterateFields safety, androidId validation, and pair rate limit', async () => {
  // iterateFields 遇到未知 wireType(3) 与截断数据安全终止不抛错
  const malformedProto = Buffer.from([
    (1 << 3) | 2, 3, 0x61, 0x62, // 截断的 length-delimited 字段
    (2 << 3) | 3, 0x01, 0x02,    // 未知 wireType 3
  ]);
  const decoded = decodeMcsDataMessageStanza(malformedProto);
  assert.deepEqual(decoded.appData, []);

  // Mock MCS: 连接后发送版本 41 + 畸形超长 varint（11 字节 0x80）触发 mcs_decode_error
  const mcsServer = net.createServer((sock) => {
    sock.on('error', () => {});
    sock.once('data', () => {
      const badVarintFrame = Buffer.concat([
        Buffer.from([41, 8]),
        Buffer.alloc(12, 0x80),
      ]);
      sock.write(badVarintFrame);
    });
  });
  await new Promise((r) => mcsServer.listen(0, '127.0.0.1', r));
  const mcsPort = mcsServer.address().port;

  const { cfg, dir } = makeTempConfig();
  let freshCheckinCount = 0;
  const pairDeps = {
    fisInstall: async () => 'fis-tok',
    gcmCheckin: async (existing) => {
      if (!existing?.id) freshCheckinCount += 1;
      return { androidId: '4590000000000001', securityToken: '8880001' };
    },
    c2dmRegister: async () => 'fcm-tok',
    fetchExpoPushToken: async () => 'ExponentPushToken[fcm-tok]',
    registerFacepunch: async () => {},
    connectMtalk: () =>
      new Promise((resolve, reject) => {
        const s = net.connect({ host: '127.0.0.1', port: mcsPort }, () => resolve(s));
        s.once('error', reject);
      }),
  };

  const { server, pairRelay } = createGatewayServer(cfg, { log: null, pairDeps });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const reg = await (await fetch(`${base}/v1/register`, { method: 'POST', body: '{}' })).json();

    // 传入非法 androidId（超出 uint64 / 非数字），应忽略旧凭证并触发全新注册，同时收到 mcs_decode_error SSE 且不崩进程
    const sseRes = await fetch(`${base}/v1/rustplus/pair/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${reg.token}` },
      body: JSON.stringify({
        authToken: 'steam-auth-token-user-decode-error-test',
        androidId: '999999999999999999999', // > uint64 max
        securityToken: 'abc',
        fcmToken: 'stale-fcm',
        expoPushToken: 'stale-expo',
      }),
    });
    assert.equal(sseRes.status, 200);
    const events = [];
    await readSseEvents(sseRes, async (ev, data) => {
      events.push({ ev, data });
    });
    assert.equal(freshCheckinCount, 1);
    assert.ok(events.some((e) => e.ev === 'error' && e.data.error === 'mcs_decode_error'));
    assert.equal(pairRelay.activeCount, 0);

    // 频控：每 clientId 每分钟最多 6 次，第 7 次返回 429
    const reg2 = await (await fetch(`${base}/v1/register`, { method: 'POST', body: '{}' })).json();
    for (let i = 0; i < 6; i += 1) {
      const r = await fetch(`${base}/v1/rustplus/pair/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${reg2.token}` },
        body: JSON.stringify({ authToken: `steam-auth-token-rate-test-${i}` }),
      });
      assert.equal(r.status, 200);
      await r.body.cancel();
    }
    const limited = await fetch(`${base}/v1/rustplus/pair/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${reg2.token}` },
      body: JSON.stringify({ authToken: 'steam-auth-token-rate-test-overflow' }),
    });
    assert.equal(limited.status, 429);
    assert.equal((await limited.json()).error, 'pair_rate_limited');

    // mcsSocket 断连（mcs_eof）发送 mcs_disconnected SSE 与超时登录发送 mcs_login_timeout SSE
    const mcsCloseSrv = net.createServer((sock) => {
      sock.on('error', () => {});
      sock.once('data', () => {
        sock.end(); // 立即断开，触发 mcs_eof -> mcs_disconnected
      });
    });
    await new Promise((r) => mcsCloseSrv.listen(0, '127.0.0.1', r));
    const closePort = mcsCloseSrv.address().port;
    try {
      const { server: srvPair2, pairRelay: pr2 } = createGatewayServer(
        { ...cfg, mcsLoginTimeoutMs: 120 },
        {
          log: null,
          pairDeps: {
            ...pairDeps,
            connectMtalk: (signal) =>
              new Promise((resolve, reject) => {
                const s = net.connect({ host: '127.0.0.1', port: closePort }, () => resolve(s));
                signal?.addEventListener('abort', () => s.destroy(), { once: true });
                s.once('error', reject);
              }),
          },
        }
      );
      await new Promise((r) => srvPair2.listen(0, '127.0.0.1', r));
      const base2 = `http://127.0.0.1:${srvPair2.address().port}`;
      try {
        const reg2b = await (await fetch(`${base2}/v1/register`, { method: 'POST', body: '{}' })).json();
        const rEof = await fetch(`${base2}/v1/rustplus/pair/stream`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${reg2b.token}` },
          body: JSON.stringify({ authToken: 'steam-auth-token-eof-test-123456' }),
        });
        assert.equal(rEof.status, 200);
        const eofEvents = [];
        await readSseEvents(rEof, async (ev, data) => {
          eofEvents.push({ ev, data });
        });
        assert.ok(eofEvents.some((e) => e.ev === 'error' && e.data.error === 'mcs_disconnected'));
      } finally {
        pr2.closeAll();
        srvPair2.closeAllConnections?.();
        await new Promise((r) => srvPair2.close(r));
      }
    } finally {
      await new Promise((r) => mcsCloseSrv.close(r));
    }

    const hangSockets = new Set();
    const mcsHangSrv = net.createServer((sock) => {
      hangSockets.add(sock);
      sock.on('close', () => hangSockets.delete(sock));
      sock.on('error', () => {});
      // 不回传 LOGIN_RESPONSE，触发 mcs_login_timeout
    });
    await new Promise((r) => mcsHangSrv.listen(0, '127.0.0.1', r));
    const hangPort = mcsHangSrv.address().port;
    try {
      const { server: srvPair3, pairRelay: pr3 } = createGatewayServer(
        { ...cfg, mcsLoginTimeoutMs: 120 },
        {
          log: null,
          pairDeps: {
            ...pairDeps,
            connectMtalk: (signal) =>
              new Promise((resolve, reject) => {
                const s = net.connect({ host: '127.0.0.1', port: hangPort }, () => resolve(s));
                signal?.addEventListener('abort', () => s.destroy(), { once: true });
                s.once('error', reject);
              }),
          },
        }
      );
      await new Promise((r) => srvPair3.listen(0, '127.0.0.1', r));
      const base3 = `http://127.0.0.1:${srvPair3.address().port}`;
      try {
        const reg3 = await (await fetch(`${base3}/v1/register`, { method: 'POST', body: '{}' })).json();
        const rTimeout = await fetch(`${base3}/v1/rustplus/pair/stream`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${reg3.token}` },
          body: JSON.stringify({ authToken: 'steam-auth-token-timeout-test-1234' }),
        });
        assert.equal(rTimeout.status, 200);
        const timeoutEvents = [];
        await readSseEvents(rTimeout, async (ev, data) => {
          timeoutEvents.push({ ev, data });
        });
        assert.ok(timeoutEvents.some((e) => e.ev === 'error' && e.data.error === 'mcs_login_timeout'));
      } finally {
        pr3.closeAll();
        srvPair3.closeAllConnections?.();
        await new Promise((r) => srvPair3.close(r));
      }
    } finally {
      for (const s of hangSockets) s.destroy();
      await new Promise((r) => mcsHangSrv.close(r));
    }
  } finally {
    pairRelay.closeAll();
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    await new Promise((r) => mcsServer.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function buildTestVarint(n) {
  return encodeVarint(n);
}

function buildTestFieldStr(field, str) {
  const b = Buffer.from(str, 'utf8');
  return Buffer.concat([buildTestVarint((field << 3) | 2), buildTestVarint(b.length), b]);
}

function buildTestDataStanza(persistentId, kvPairs) {
  const parts = [buildTestFieldStr(9, persistentId)];
  for (const [k, v] of kvPairs) {
    const entry = Buffer.concat([buildTestFieldStr(1, k), buildTestFieldStr(2, v)]);
    parts.push(Buffer.concat([buildTestVarint((7 << 3) | 2), buildTestVarint(entry.length), entry]));
  }
  const payload = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([8]), buildTestVarint(payload.length), payload]);
}

async function readSseEvents(res, onEvent) {
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n\n')) !== -1) {
      const frame = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      let ev = 'message';
      let data = '';
      for (const line of frame.split(/\r?\n/)) {
        if (line.startsWith('event:')) ev = line.slice(6).trim();
        else if (line.startsWith('data:')) data += line.slice(5).trim();
      }
      if (data) {
        const stop = await onEvent(ev, JSON.parse(data), reader);
        if (stop) return;
      }
    }
  }
}

test('rustplus pair protobuf helpers & multi-user concurrent isolation', async () => {
  const checkinBuf = encodeAndroidCheckinRequest({ id: '4590123456789012345', securityToken: '9876543210987654' });
  assert.ok(checkinBuf.length > 10);
  const loginFrame = encodeMcsLoginFrame({ androidId: '4590123456789012345', securityToken: '9876543210987654' });
  assert.equal(loginFrame[0], 41);
  assert.equal(loginFrame[1], 2);

  const parsed = extractPairingFromAppData([
    {
      key: 'body',
      value: JSON.stringify({ id: 'srv-uuid-1', ip: '1.2.3.4', port: '28082', playerToken: '999', name: 'TestSrv' }),
    },
  ]);
  assert.deepEqual(parsed, { id: 'srv-uuid-1', ip: '1.2.3.4', port: 28082, playerId: '', playerToken: '999', name: 'TestSrv' });

  // Mock MCS server tracking connected users by androidId
  const mockMcsSockets = new Map();
  const mcsServer = net.createServer((sock) => {
    let rx = Buffer.alloc(0);
    sock.on('data', (chunk) => {
      rx = Buffer.concat([rx, chunk]);
      // Expect version 41, tag 2, varint len + loginReq containing androidId strings
      if (rx.length >= 6 && rx[0] === 41 && rx[1] === 2) {
        const text = rx.toString('utf8');
        const aidMatch = text.match(/459000000000000\d/);
        if (aidMatch && !mockMcsSockets.has(aidMatch[0])) {
          mockMcsSockets.set(aidMatch[0], sock);
          sock.write(Buffer.from([41, 3, 2, 0x0a, 0x00])); // version + LoginResponse(id="")
        }
      }
    });
  });
  await new Promise((r) => mcsServer.listen(0, '127.0.0.1', r));
  const mcsPort = mcsServer.address().port;

  const { cfg, dir } = makeTempConfig();
  cfg.maxPairSessions = 10;
  let seq = 0;
  const pairDeps = {
    fisInstall: async () => `fis-${++seq}`,
    gcmCheckin: async () => {
      const n = ++seq;
      return { androidId: `459000000000000${n}`, securityToken: `888000${n}` };
    },
    c2dmRegister: async ({ androidId }) => `fcm-${androidId}`,
    fetchExpoPushToken: async ({ fcmToken }) => `ExponentPushToken[${fcmToken}]`,
    registerFacepunch: async () => {},
    connectMtalk: () =>
      new Promise((resolve, reject) => {
        const s = net.connect({ host: '127.0.0.1', port: mcsPort }, () => resolve(s));
        s.once('error', reject);
      }),
  };

  const { server, pairRelay } = createGatewayServer(cfg, { log: null, pairDeps });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const regA = await (await fetch(`${base}/v1/register`, { method: 'POST', body: '{}' })).json();
    const regB = await (await fetch(`${base}/v1/register`, { method: 'POST', body: '{}' })).json();
    assert.notEqual(regA.token, regB.token);

    const streamClient = async (token, authToken, expectedServerName) => {
      const res = await fetch(`${base}/v1/rustplus/pair/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ authToken }),
      });
      assert.equal(res.status, 200);
      let creds = null;
      let pairing = null;
      await readSseEvents(res, async (ev, data, reader) => {
        if (ev === 'credentials') creds = data;
        if (ev === 'listening') {
          const sock = mockMcsSockets.get(creds.androidId);
          assert.ok(sock);
          const stanza = buildTestDataStanza(`pid-${creds.androidId}`, [
            ['body', JSON.stringify({ id: `id-${expectedServerName}`, playerToken: `pt-${expectedServerName}`, name: expectedServerName })],
          ]);
          sock.write(stanza);
        }
        if (ev === 'pairing') {
          pairing = data;
          await reader.cancel();
          return true;
        }
      });
      return { creds, pairing };
    };

    const [resA, resB] = await Promise.all([
      streamClient(regA.token, 'steam-auth-token-user-AAAA-1234', 'Server-Alpha'),
      streamClient(regB.token, 'steam-auth-token-user-BBBB-5678', 'Server-Bravo'),
    ]);

    assert.notEqual(resA.creds.androidId, resB.creds.androidId);
    assert.notEqual(resA.creds.expoPushToken, resB.creds.expoPushToken);
    assert.equal(resA.pairing.name, 'Server-Alpha');
    assert.equal(resB.pairing.name, 'Server-Bravo');

    await new Promise((r) => setTimeout(r, 80));
    assert.equal(pairRelay.activeCount, 0);
  } finally {
    await new Promise((r) => server.close(r));
    await new Promise((r) => mcsServer.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('rustplus ws relay security whitelist and bidirectional tunnel', async () => {
  assert.equal(isPrivateOrDisallowedHost('127.0.0.1'), true);
  assert.equal(isPrivateOrDisallowedHost('192.168.1.10'), true);
  assert.equal(isPrivateOrDisallowedHost('10.0.0.1'), true);
  assert.equal(isPrivateOrDisallowedHost('localhost'), true);
  assert.equal(isPrivateOrDisallowedHost('45.12.34.56'), false);
  assert.equal(buildUpstreamPath(new URLSearchParams('mode=proxy&host=127.0.0.1&port=28082')).status, 403);
  assert.equal(buildUpstreamPath(new URLSearchParams('mode=relay&serverId=bad!')).status, 400);

  // Mock upstream WS echo endpoint
  const upstreamSrv = net.createServer((sock) => {
    let hdr = Buffer.alloc(0);
    let ready = false;
    sock.on('data', (chunk) => {
      if (!ready) {
        hdr = Buffer.concat([hdr, chunk]);
        const idx = hdr.indexOf('\r\n\r\n');
        if (idx !== -1) {
          ready = true;
          sock.write(
            'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: test\r\n\r\n'
          );
          const rest = hdr.subarray(idx + 4);
          if (rest.length) sock.write(Buffer.concat([Buffer.from('echo:'), rest]));
        }
      } else {
        sock.write(Buffer.concat([Buffer.from('echo:'), chunk]));
      }
    });
  });
  await new Promise((r) => upstreamSrv.listen(0, '127.0.0.1', r));
  const upPort = upstreamSrv.address().port;

  const { cfg, dir } = makeTempConfig();
  const { server, wsRelay } = createGatewayServer(cfg, {
    log: null,
    wsUpstream: { host: '127.0.0.1', port: upPort, tls: false },
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const gwPort = server.address().port;

  try {
    const reg = await (await fetch(`http://127.0.0.1:${gwPort}/v1/register`, { method: 'POST', body: '{}' })).json();

    // Unauthenticated upgrade rejected with 401
    const unauthResp = await new Promise((resolve) => {
      const c = net.connect({ host: '127.0.0.1', port: gwPort }, () => {
        c.write(
          'GET /v1/rustplus/ws?mode=relay&serverId=12345678-1234-1234-1234-1234567890ab HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n'
        );
      });
      let out = '';
      c.on('data', (d) => {
        out += d.toString('utf8');
      });
      c.on('close', () => resolve(out));
    });
    assert.match(unauthResp, /^HTTP\/1\.1 401\b/);

    // Authenticated relay upgrade succeeds and pipes frames
    const echoed = await new Promise((resolve, reject) => {
      const c = net.connect({ host: '127.0.0.1', port: gwPort }, () => {
        c.write(
          `GET /v1/rustplus/ws?mode=relay&serverId=12345678-1234-1234-1234-1234567890ab HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${reg.token}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`
        );
      });
      let buf = '';
      let switched = false;
      c.on('data', (d) => {
        buf += d.toString('utf8');
        if (!switched && buf.includes('\r\n\r\n')) {
          switched = true;
          assert.match(buf, /^HTTP\/1\.1 101\b/);
          c.write('PING_FRAME');
        } else if (buf.includes('echo:PING_FRAME')) {
          c.destroy();
          resolve(buf);
        }
      });
      c.on('error', reject);
    });
    assert.match(echoed, /echo:PING_FRAME/);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(wsRelay.activeCount, 0);
  } finally {
    await new Promise((r) => server.close(r));
    await new Promise((r) => upstreamSrv.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
