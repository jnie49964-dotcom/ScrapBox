import fs from 'node:fs';
import path from 'node:path';

/** 读取本地未入库的 .env.release，用于在本机构建官方发行版时注入默认网关地址 */
export function loadReleaseBuildEnv(rootDir) {
  const env = { ...process.env };
  const releaseEnvPath = path.join(rootDir, '.env.release');
  if (!fs.existsSync(releaseEnvPath)) {
    return env;
  }
  const lines = fs.readFileSync(releaseEnvPath, 'utf8').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
    if (key && !(key in env)) {
      env[key] = val;
    }
  }
  const gw = (env.SCRAPBOX_DEFAULT_GATEWAY_URL || '').trim();
  if (gw && !env.VITE_DEFAULT_GATEWAY_URL) {
    env.VITE_DEFAULT_GATEWAY_URL = gw;
  }
  return env;
}
