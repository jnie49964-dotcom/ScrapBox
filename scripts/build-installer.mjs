import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadReleaseBuildEnv } from './release-env.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const islPath = path.join(rootDir, 'installer', 'ChineseSimplified.isl');
const issPath = path.join(rootDir, 'installer', 'ScrapBox.iss');
const baseExe = path.join(rootDir, 'ScrapBox.exe');
const newerExe = path.join(rootDir, 'ScrapBox-new.exe');
const sourceExe =
  fs.existsSync(newerExe) &&
  (!fs.existsSync(baseExe) || fs.statSync(newerExe).mtimeMs > fs.statSync(baseExe).mtimeMs)
    ? newerExe
    : baseExe;
const releaseDir = path.join(rootDir, 'release');
const version = '0.5.4';
const setupExe = path.join(releaseDir, `ScrapBox-Setup-v${version}.exe`);
const shaFile = path.join(releaseDir, 'SHA256SUMS.txt');
const buildEnv = loadReleaseBuildEnv(rootDir);

/** 查找本机安装的 Inno Setup 编译器 (ISCC.exe) */
function findIscc() {
  const localAppData = process.env.LOCALAPPDATA || '';
  const candidates = [
    path.join(localAppData, 'Programs', 'Inno Setup 6', 'ISCC.exe'),
    'C:\\Program Files (x86)\\Inno Setup 6\\ISCC.exe',
    'C:\\Program Files\\Inno Setup 6\\ISCC.exe',
  ];
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

if (!fs.existsSync(sourceExe)) {
  throw new Error(`未找到 ${sourceExe}，请先运行 npm run build:exe`);
}

const iscc = findIscc();
if (!iscc) {
  throw new Error('未检测到 Inno Setup 6 (ISCC.exe)，请先运行 winget install JRSoftware.InnoSetup');
}

fs.mkdirSync(releaseDir, { recursive: true });

// Inno Setup 读取含中文的 .isl 需要 UTF-8 BOM，否则按 LanguageCodePage(936) 解析会乱码
if (fs.existsSync(islPath)) {
  const raw = fs.readFileSync(islPath);
  if (raw.length < 3 || raw[0] !== 0xef || raw[1] !== 0xbb || raw[2] !== 0xbf) {
    fs.writeFileSync(islPath, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), raw]));
  }
}

const isccArgs = [`/DMySourceExe=${sourceExe}`];
const customUrl = (buildEnv.SCRAPBOX_DEFAULT_GATEWAY_URL || '').trim();
if (customUrl) {
  isccArgs.push(`/DMyAppURL=${customUrl}`);
}
isccArgs.push(issPath);

console.log(`[1/2] 使用 ISCC 编译安装向导包: ${issPath}`);
execFileSync(iscc, isccArgs, { cwd: rootDir, stdio: 'inherit' });

if (!fs.existsSync(setupExe)) {
  throw new Error(`编译完成但未找到输出文件: ${setupExe}`);
}

const setupHash = sha256File(setupExe);
const exeHash = sha256File(sourceExe);
const sizeMb = (fs.statSync(setupExe).size / 1048576).toFixed(2);

const sums = [
  `${setupHash}  ${path.basename(setupExe)}`,
  `${exeHash}  ${path.basename(sourceExe)}`,
  '',
].join('\n');
fs.writeFileSync(shaFile, sums, 'utf8');

console.log(`[2/2] 打包完成: ${setupExe} (${sizeMb} MB)`);
console.log(`SHA-256: ${setupHash}`);
console.log(`校验文件: ${shaFile}`);
