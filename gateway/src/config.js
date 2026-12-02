'use strict';

const fs = require('node:fs');
const path = require('node:path');

function parseEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return {};
  const raw = fs.readFileSync(filePath, 'utf8');
  const out = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

function loadConfig(baseDir = path.resolve(__dirname, '..'), opts = {}) {
  const preferFile = Boolean(opts.preferFile);
  const fileEnv = parseEnvFile(path.join(baseDir, '.env'));
  const get = (k, fallback = '') => {
    if (preferFile) {
      if (fileEnv[k] !== undefined) return String(fileEnv[k]);
      if (process.env[k] !== undefined) return String(process.env[k]);
      return fallback;
    }
    if (process.env[k] !== undefined) return String(process.env[k]);
    if (fileEnv[k] !== undefined) return String(fileEnv[k]);
    return fallback;
  };
  const num = (k, fallback) => {
    const v = Number(get(k, String(fallback)));
    return Number.isFinite(v) ? v : fallback;
  };
  const resolveRel = (p) => (path.isAbsolute(p) ? p : path.resolve(baseDir, p));

  return {
    baseDir,
    host: get('HOST', '127.0.0.1'),
    port: num('PORT', 8799),
    publicBaseUrl: get('PUBLIC_BASE_URL', '').replace(/\/+$/, ''),
    dsApiKey: get('DS_API_KEY', '').trim(),
    dsBaseUrl: get('DS_BASE_URL', 'https://api.deepseek.com/v1').replace(/\/+$/, ''),
    dsModel: get('DS_MODEL', 'deepseek-chat').trim(),
    steamWebApiKey: get('STEAM_WEB_API_KEY', '').trim(),
    battlemetricsToken: get('BATTLEMETRICS_TOKEN', '').trim(),
    inviteCode: get('INVITE_CODE', '').trim(),
    adminToken: get('ADMIN_TOKEN', '').trim(),
    dailyBudgetUsd: num('DAILY_BUDGET_USD', 5.0),
    killSwitch: get('KILL_SWITCH', 'false').toLowerCase() === 'true',
    rateLimitPerMin: Math.max(1, Math.round(num('RATE_LIMIT_PER_MIN', 30))),
    registerPerIpDay: Math.max(1, Math.round(num('REGISTER_PER_IP_DAY', 5))),
    maxPairSessions: Math.max(1, Math.round(num('MAX_PAIR_SESSIONS', 120))),
    pairTtlMs: Math.max(10_000, Math.round(num('PAIR_TTL_MS', 300_000))),
    maxWsTunnels: Math.max(1, Math.round(num('MAX_WS_TUNNELS', 100))),
    rustCompanionFirebaseKey: get('RUST_COMPANION_FIREBASE_KEY', '').trim(),
    modelsManifestPath: resolveRel(get('MODELS_MANIFEST_PATH', './data/models-manifest.json')),
    appUpdatePath: resolveRel(get('APP_UPDATE_PATH', './data/app-update.json')),
    assetsDir: resolveRel(get('ASSETS_DIR', './assets')),
    tokensFile: resolveRel(get('TOKENS_FILE', './data/tokens.json')),
  };
}

module.exports = { loadConfig, parseEnvFile };
