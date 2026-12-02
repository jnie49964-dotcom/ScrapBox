import { defineConfig, type Plugin } from 'vite';
import preact from '@preact/preset-vite';
import { getLocalEngineManager } from './scripts/local-engine.mjs';
import { getRustPlusManager } from './scripts/rustplus/client.mjs';

function extractXmlTag(xml: string, tag: string): string {
  const re = new RegExp(`<${tag}>(?:<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>|([^<]*))</${tag}>`, 'i');
  const m = re.exec(xml);
  return (m?.[1] ?? m?.[2] ?? '').trim();
}

function steamProfileProxyPlugin(): Plugin {
  return {
    name: 'scrapbox-steam-profile-proxy',
    configureServer(server) {
      server.middlewares.use('/api/steam-profile', async (req, res) => {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        try {
          const url = new URL(req.url || '/', 'http://127.0.0.1');
          const raw = (url.searchParams.get('q') || '').trim();
          if (!raw) {
            res.end(JSON.stringify({ found: false }));
            return;
          }

          let profileBase = '';
          const idMatch = raw.match(/(?:steamcommunity\.com\/profiles\/|^)(7656\d{13})(?:[/?#]|$)/i);
          const vanityMatch = raw.match(/steamcommunity\.com\/id\/([\w-]+)/i);
          if (idMatch) {
            profileBase = `https://steamcommunity.com/profiles/${idMatch[1]}`;
          } else if (vanityMatch) {
            profileBase = `https://steamcommunity.com/id/${vanityMatch[1]}`;
          } else {
            res.end(JSON.stringify({ found: false }));
            return;
          }

          const ctrl = new AbortController();
          const timer = setTimeout(() => ctrl.abort(), 5500);
          const xmlRes = await fetch(`${profileBase}/?xml=1`, {
            signal: ctrl.signal,
            headers: { 'User-Agent': 'ScrapBox/0.2' },
          }).finally(() => clearTimeout(timer));

          if (!xmlRes.ok) {
            res.end(JSON.stringify({ found: false }));
            return;
          }
          const xml = await xmlRes.text();
          const steamId = extractXmlTag(xml, 'steamID64');
          const name = extractXmlTag(xml, 'steamID');
          if (!steamId || !name) {
            res.end(JSON.stringify({ found: false }));
            return;
          }

          const onlineRaw = extractXmlTag(xml, 'onlineState').toLowerCase();
          const stateMsg = extractXmlTag(xml, 'stateMessage');
          const status =
            onlineRaw === 'in-game' ? 'in_game' : onlineRaw === 'online' ? 'online' : 'offline';
          const privacyState = extractXmlTag(xml, 'privacyState').toLowerCase();
          const profilePrivate = privacyState !== 'public';
          const avatarUrl =
            extractXmlTag(xml, 'avatarFull') ||
            extractXmlTag(xml, 'avatarMedium') ||
            extractXmlTag(xml, 'avatarIcon');
          const vacBans = Number(extractXmlTag(xml, 'vacBanned') || '0') || 0;
          const tradeBanState = extractXmlTag(xml, 'tradeBanState');
          const isLimitedAccount = extractXmlTag(xml, 'isLimitedAccount') === '1';
          const location = extractXmlTag(xml, 'location');
          const memberSince = extractXmlTag(xml, 'memberSince');
          let accountCreated: string | undefined;
          if (memberSince) {
            const d = new Date(memberSince);
            if (!Number.isNaN(d.getTime())) accountCreated = d.toISOString().slice(0, 10);
          }
          const h2wNum = Number.parseFloat(extractXmlTag(xml, 'hoursPlayed2Wk') || '');
          const hoursLast2Weeks = Number.isFinite(h2wNum) ? h2wNum : undefined;

          let hoursPlayed: number | undefined;
          if (!profilePrivate) {
            try {
              const gCtrl = new AbortController();
              const gTimer = setTimeout(() => gCtrl.abort(), 4000);
              const gRes = await fetch(`https://steamcommunity.com/profiles/${steamId}/games/?tab=all&xml=1`, {
                signal: gCtrl.signal,
                headers: { 'User-Agent': 'ScrapBox/0.2' },
              }).finally(() => clearTimeout(gTimer));
              if (gRes.ok) {
                const gXml = await gRes.text();
                const rustBlock = /<appID>\s*252490\s*<\/appID>[\s\S]*?<\/game>/i.exec(gXml);
                if (rustBlock) {
                  const hrs = extractXmlTag(rustBlock[0], 'hoursOnRecord').replace(/,/g, '');
                  const parsedHrs = Number.parseFloat(hrs);
                  if (Number.isFinite(parsedHrs)) hoursPlayed = Math.round(parsedHrs);
                }
              }
            } catch {
              /* ignore optional games XML failure */
            }
          }

          res.end(
            JSON.stringify({
              found: true,
              steamId,
              name,
              avatarUrl,
              profileUrl: `https://steamcommunity.com/profiles/${steamId}`,
              status,
              lastSeen: stateMsg || (status === 'offline' ? '离线' : '在线'),
              profilePrivate,
              vacBans,
              tradeBanState: tradeBanState && tradeBanState !== 'None' ? tradeBanState : undefined,
              isLimitedAccount,
              location: location || undefined,
              accountCreated,
              hoursLast2Weeks,
              hoursPlayed,
            })
          );
        } catch {
          res.end(JSON.stringify({ found: false }));
        }
      });
    },
  };
}

function readJsonReqBody(req: import('node:http').IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        resolve({});
      }
    });
    req.on('error', () => resolve({}));
  });
}

function localEnginePlugin(): Plugin {
  return {
    name: 'scrapbox-local-engine',
    configureServer(server) {
      server.middlewares.use('/api/local-engine', async (req, res) => {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        const mgr = getLocalEngineManager();
        const url = new URL(req.url || '/', 'http://127.0.0.1');
        const subPath = url.pathname;
        const method = req.method || 'GET';

        try {
          if (method === 'GET' && subPath === '/status') {
            res.end(JSON.stringify(await mgr.getStatus()));
            return;
          }
          if (method === 'GET' && subPath === '/deploy-progress') {
            res.end(JSON.stringify(mgr.getDeployProgress()));
            return;
          }
          if (method === 'POST' && subPath === '/deploy') {
            const body = await readJsonReqBody(req);
            const gatewayUrl = typeof body.gatewayUrl === 'string' ? body.gatewayUrl : undefined;
            void mgr.startDeploy(gatewayUrl);
            await new Promise((r) => setTimeout(r, 30));
            res.end(JSON.stringify(mgr.getDeployProgress()));
            return;
          }
          if (method === 'POST' && subPath === '/cancel') {
            res.end(JSON.stringify(mgr.cancelDeploy()));
            return;
          }
          if (method === 'POST' && subPath === '/start') {
            res.end(JSON.stringify(await mgr.start()));
            return;
          }
          if (method === 'POST' && subPath === '/stop') {
            res.end(JSON.stringify(await mgr.stop()));
            return;
          }
          if (method === 'POST' && subPath === '/restart') {
            res.end(JSON.stringify(await mgr.restart()));
            return;
          }
          if (method === 'POST' && subPath === '/bench') {
            res.end(JSON.stringify(await mgr.bench()));
            return;
          }
          if (method === 'POST' && subPath === '/translate') {
            const body = await readJsonReqBody(req);
            const result = await mgr.translateLocal({
              text: typeof body.text === 'string' ? body.text : '',
              targetLang: typeof body.targetLang === 'string' ? body.targetLang : 'zh-CN',
              options: (body.options as Record<string, unknown>) || {},
            });
            res.statusCode = result.status;
            res.end(JSON.stringify(result.ok ? result.data : { ok: false, error: result.error }));
            return;
          }
          if (method === 'DELETE' && subPath === '/model') {
            res.end(JSON.stringify(await mgr.removeModel()));
            return;
          }
          res.statusCode = 404;
          res.end(JSON.stringify({ ok: false, error: 'not_found' }));
        } catch (err) {
          res.statusCode = 500;
          res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : 'local_engine_error' }));
        }
      });
    },
  };
}

function rustPlusPlugin(): Plugin {
  return {
    name: 'scrapbox-rustplus-bridge',
    configureServer(server) {
      server.middlewares.use('/api/rustplus', async (req, res) => {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        const mgr = getRustPlusManager();
        const url = new URL(req.url || '/', 'http://127.0.0.1');
        const subPath = url.pathname;
        const method = req.method || 'GET';

        try {
          if (method === 'GET' && subPath === '/state') {
            res.end(JSON.stringify(mgr.getState()));
            return;
          }
          if (method === 'GET' && subPath === '/vault') {
            res.end(JSON.stringify(mgr.getVaultStatus()));
            return;
          }
          if (method === 'POST' && subPath === '/credentials') {
            const body = await readJsonReqBody(req);
            res.end(JSON.stringify(mgr.saveCredentials(body)));
            return;
          }
          if (method === 'POST' && subPath === '/parse') {
            const body = await readJsonReqBody(req);
            res.end(JSON.stringify(mgr.importRawText(typeof body.raw === 'string' ? body.raw : '')));
            return;
          }
          if (method === 'DELETE' && subPath === '/vault') {
            res.end(JSON.stringify(await mgr.clearVault()));
            return;
          }
          if (method === 'POST' && subPath === '/connect') {
            res.end(JSON.stringify(await mgr.connect()));
            return;
          }
          if (method === 'POST' && subPath === '/disconnect') {
            res.end(JSON.stringify(await mgr.disconnect()));
            return;
          }
          if (method === 'POST' && subPath === '/refresh') {
            res.end(JSON.stringify(await mgr.refresh()));
            return;
          }
          if (method === 'POST' && subPath === '/send') {
            const body = await readJsonReqBody(req);
            res.end(JSON.stringify(await mgr.sendMessage(typeof body.message === 'string' ? body.message : '')));
            return;
          }
          res.statusCode = 404;
          res.end(JSON.stringify({ ok: false, error: 'not_found' }));
        } catch (err) {
          res.statusCode = 400;
          res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : 'rustplus_error' }));
        }
      });
    },
  };
}

export default defineConfig({
  plugins: [preact(), steamProfileProxyPlugin(), localEnginePlugin(), rustPlusPlugin()],
  server: {
    host: '127.0.0.1',
    port: 1425,
    strictPort: true,
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
});
