import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadReleaseBuildEnv } from './release-env.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const desktopDir = path.join(rootDir, 'desktop');
const manifestPath = path.join(desktopDir, 'Cargo.toml');
const targetExe = path.join(desktopDir, 'target', 'release', 'ScrapBox.exe');
const outExe = path.join(rootDir, 'ScrapBox.exe');
const buildEnv = loadReleaseBuildEnv(rootDir);

if (buildEnv.SCRAPBOX_DEFAULT_GATEWAY_URL) {
  console.log('[0/3] 已加载本地 .env.release，构建将注入发行版默认网关地址');
}

console.log('[1/3] 正在构建 ScrapBox v3 前端静态资源 (npm run build)...');
if (process.platform === 'win32') {
  execFileSync('cmd.exe', ['/d', '/s', '/c', 'npm run build'], {
    cwd: rootDir,
    env: buildEnv,
    stdio: 'inherit',
  });
} else {
  execFileSync('npm', ['run', 'build'], {
    cwd: rootDir,
    env: buildEnv,
    stdio: 'inherit',
  });
}

console.log('[2/3] 正在编译单文件桌面壳 (cargo build --release)...');
execFileSync('cargo', ['build', '--release', '--manifest-path', manifestPath], {
  cwd: rootDir,
  env: buildEnv,
  stdio: 'inherit',
});

if (!fs.existsSync(targetExe)) {
  throw new Error(`未找到编译产物: ${targetExe}`);
}

console.log('[3/3] 正在输出 ScrapBox.exe 到项目根目录...');
try {
  fs.copyFileSync(targetExe, outExe);
  const sizeMb = (fs.statSync(outExe).size / 1048576).toFixed(2);
  console.log(`完成: ${outExe} (${sizeMb} MB)`);
} catch (err) {
  if (err && (err.code === 'EBUSY' || err.code === 'EPERM')) {
    const fallbackExe = path.join(rootDir, 'ScrapBox-new.exe');
    fs.copyFileSync(targetExe, fallbackExe);
    const sizeMb = (fs.statSync(fallbackExe).size / 1048576).toFixed(2);
    console.log(`提示: ${outExe} 正被运行中的进程占用，未强制中断当前任务，已自动输出到 ${fallbackExe} (${sizeMb} MB)`);
  } else {
    throw err;
  }
}
