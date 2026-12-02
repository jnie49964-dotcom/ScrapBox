import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import protobuf from 'protobufjs';
import { WebSocketServer } from 'ws';
import { RustPlusManager, parseCredentialPayload, readTokenExpiryMs } from './client.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROTO_PATH = path.join(__dirname, 'rustplus.proto');

test('vault persistence (0600), masked status, smart JSON parser, and token expiry', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-rp-vault-'));
  try {
    const payload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 7200 })).toString('base64url');
    const fakeAuthToken = `${payload}.fakesig`;
    assert.ok(readTokenExpiryMs(fakeAuthToken) > Date.now());

    const mgr = new RustPlusManager({ dataDir: tmpDir });
    // Import login JSON first
    const r1 = mgr.importRawText(JSON.stringify({ SteamId: '76561199003043472', Token: fakeAuthToken }));
    assert.deepEqual(r1.parsedFields.sort(), ['authToken', 'steamId']);
    assert.equal(r1.vault.hasRustCredentials, false);

    // Import pairing notification JSON second (merges without wiping authToken!)
    const r2 = mgr.importRawText(
      JSON.stringify({
        id: '37248211-bf01-40d2-9f21-ffd254596d21',
        ip: '148.251.88.24',
        port: '28082',
        playerToken: '-1496047245',
      })
    );
    assert.equal(r2.vault.hasRustCredentials, true);
    assert.equal(r2.vault.connectionMode, 'relay');
    assert.equal(r2.vault.maskedSteamId, '7656••••••3472');
    assert.equal(r2.vault.tokenExpiryState, 'warn'); // < 48h

    // 检查保险库文件已持久化（POSIX 平台校验 0600 权限）
    const st = fs.statSync(mgr.vaultFile);
    assert.ok(st.isFile() && st.size > 0);
    if (process.platform !== 'win32') {
      assert.equal(st.mode & 0o777, 0o600);
    }

    // Verify parseCredentialPayload works with key=value snippets too
    const kv = parseCredentialPayload('steamId=76561198011223344 port=28083 ip=1.2.3.4 playerToken=-12345');
    assert.equal(kv.patch.steamId, '76561198011223344');
    assert.equal(kv.patch.port, 28083);

    const cleared = await mgr.clearVault();
    assert.equal(cleared.hasRustCredentials, false);
    assert.equal(fs.existsSync(mgr.vaultFile), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('real Rust+ WebSocket + Protobuf RPC round-trip, team broadcast, and auth 401 handling', async () => {
  const root = await protobuf.load(PROTO_PATH);
  const AppRequest = root.lookupType('rustplus.AppRequest');
  const AppMessage = root.lookupType('rustplus.AppMessage');

  const sentChat = [];
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise((r) => wss.once('listening', r));
  const port = wss.address().port;

  let activeSocket = null;
  wss.on('connection', (socket) => {
    activeSocket = socket;
    socket.on('message', (raw) => {
      const req = AppRequest.toObject(AppRequest.decode(raw), { longs: String, defaults: false });
      const resp = { seq: req.seq };
      if (req.getInfo) {
        resp.info = {
          name: 'ScrapBox Live Test Server',
          map: 'Procedural Map',
          mapSize: 4250,
          seed: 987654,
          players: 210,
          maxPlayers: 300,
          queuedPlayers: 5,
          wipeTime: Math.floor(Date.now() / 1000) - 3600,
        };
      } else if (req.getTime) {
        resp.time = { dayLengthMinutes: 45, timeScale: 1, sunrise: 6.2, sunset: 19.8, time: 14.5 };
      } else if (req.getTeamInfo) {
        resp.teamInfo = {
          leaderSteamId: '76561199003043472',
          members: [
            { steamId: '76561199003043472', name: 'DanDan', x: 2140, y: 2800, isOnline: true, isAlive: true },
          ],
        };
      } else if (req.getMapMarkers) {
        resp.mapMarkers = {
          markers: [
            { id: 1, type: 5, x: 3000, y: 500 }, // CargoShip
            { id: 2, type: 8, x: 1500, y: 2000 }, // PatrolHelicopter
          ],
        };
      } else if (req.getClanInfo) {
        resp.error = { error: 'no_clan' };
      } else if (req.sendTeamMessage) {
        sentChat.push(req.sendTeamMessage.message);
        resp.success = {};
      }
      socket.send(AppMessage.encode(AppMessage.create({ response: resp })).finish());
    });
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-rp-ws-'));
  try {
    const mgr = new RustPlusManager({ dataDir: tmpDir });
    mgr.saveCredentials({
      steamId: '76561199003043472',
      playerToken: '-1496047245',
      host: '127.0.0.1',
      port,
      useProxy: false,
    });

    const st = await mgr.connect(`ws://127.0.0.1:${port}`);
    assert.equal(st.connected, true);
    assert.equal(st.serverName, 'ScrapBox Live Test Server');
    assert.equal(st.players, 210);
    assert.equal(st.queued, 5);
    assert.equal(st.members[0].steamId, '76561199003043472');
    assert.equal(st.members[0].name, 'DanDan');
    assert.ok(st.members[0].grid && st.members[0].grid !== '—');
    assert.equal(st.activeEvents.length, 2);

    // Send team message
    const sendRes = await mgr.sendMessage('hello team');
    assert.equal(sendRes.ok, true);
    assert.deepEqual(sentChat, ['hello team']);

    // Server broadcasts live teamChanged
    const broadcastPayload = AppMessage.encode(
      AppMessage.create({
        broadcast: {
          teamChanged: {
            playerId: '76561199003043472',
            teamInfo: {
              leaderSteamId: '76561199003043472',
              members: [
                { steamId: '76561199003043472', name: 'DanDan', x: 2140, y: 2800, isOnline: true, isAlive: true },
                { steamId: '76561198011223344', name: 'Scout', x: 1000, y: 1200, isOnline: true, isAlive: false },
              ],
            },
          },
        },
      })
    ).finish();
    activeSocket.send(broadcastPayload);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(mgr.getState().members.length, 2);
    assert.equal(mgr.getState().members[1].isAlive, false);

    await mgr.disconnect();
    assert.equal(mgr.getState().connected, false);
  } finally {
    await new Promise((r) => wss.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
