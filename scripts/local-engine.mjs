import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_GATEWAY_URL =
  process.env.SCRAPBOX_DEFAULT_GATEWAY_URL?.trim() || 'https://api.scrapbox.example.com';
export const DEFAULT_MODEL_FILENAME = 'scrapbox-mt-v3-q5_k_m.gguf';
export const DEFAULT_PORT = 18080;

const LANG_LABEL = {
  'zh-CN': 'Simplified Chinese',
  zh: 'Simplified Chinese',
  en: 'concise, natural English gamer callouts',
  ru: 'natural Russian gamer callouts',
};

const STYLE_PROMPTS = {
  tactical: 'Use concise tactical Rust game callouts: punchy, direct, and easy to read mid-fight.',
  casual: 'Use natural conversational gamer chat tone among teammates.',
  literal: 'Provide a faithful, direct translation preserving the original structure and details.',
  polite: 'Use a friendly, polite tone suitable for trading, alliances, or asking for help.',
};

export function resolveDefaultDataDir() {
  if (process.env.SCRAPBOX_DATA_DIR?.trim()) {
    return path.resolve(process.env.SCRAPBOX_DATA_DIR.trim());
  }
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    return path.join(process.env.LOCALAPPDATA, 'ScrapBox');
  }
  return path.join(os.homedir(), '.scrapbox');
}

export function findLlamaServer(dataDir = resolveDefaultDataDir()) {
  const envBin = process.env.LLAMA_SERVER_BIN?.trim();
  if (envBin && fs.existsSync(envBin)) return envBin;

  const exe = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server';
  const candidates = [
    path.join(dataDir, 'engines', exe),
    '/opt/homebrew/bin/llama-server',
    '/usr/local/bin/llama-server',
    '/usr/bin/llama-server',
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }

  try {
    const cmd = process.platform === 'win32' ? 'where' : 'which';
    const out = execFileSync(cmd, [exe], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .split(/\r?\n/)[0]
      ?.trim();
    if (out && fs.existsSync(out)) return out;
  } catch {
    // not found in PATH
  }
  return null;
}

export async function sha256File(filePath, onProgress) {
  const stat = fs.statSync(filePath);
  const total = stat.size || 1;
  let processed = 0;
  let lastEmit = 0;

  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath, { highWaterMark: 1024 * 1024 });
    stream.on('data', (chunk) => {
      hash.update(chunk);
      processed += chunk.length;
      const now = Date.now();
      if (onProgress && now - lastEmit >= 120) {
        lastEmit = now;
        onProgress(processed, total);
      }
    });
    stream.on('error', reject);
    stream.on('end', () => {
      if (onProgress) onProgress(total, total);
      resolve(hash.digest('hex'));
    });
  });
}

function detectSourceLang(text) {
  const s = String(text || '');
  if (/[\u4e00-\u9fff]/.test(s)) return 'zh';
  if (/[\u0400-\u04ff]/.test(s)) return 'ru';
  if (/[a-zA-Z]/.test(s)) return 'en';
  return 'auto';
}

function extractProtectedEntities(text) {
  const matches = String(text || '').match(/\b[A-Z]\d{1,2}\b|\b\d+(?:k|m|x)?\b|https?:\/\/\S+/gi) || [];
  return Array.from(new Set(matches)).slice(0, 6);
}

function normalizeGlossary(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const src = String(item.src || '').replace(/[\r\n"]+/g, ' ').trim().slice(0, 24);
    const dst = String(item.dst || '').replace(/[\r\n"]+/g, ' ').trim().slice(0, 24);
    if (!src || !dst) continue;
    out.push({ src, dst });
    if (out.length >= 12) break;
  }
  return out;
}

function buildLocalSystemPrompt(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const style = STYLE_PROMPTS[opts.style] ? opts.style : 'tactical';
  const rustSlang = opts.rustSlang !== false;
  const preserveEntities = opts.preserveEntities !== false;
  const concise = opts.concise !== false;
  const glossary = normalizeGlossary(opts.customGlossary);

  const lines = [
    'You are a translator for Rust (survival game) chat.',
    STYLE_PROMPTS[style],
    concise ? 'Output a single short clean line only.' : 'Translate accurately and naturally.',
    'Rules: Output ONLY the translation. No quotes or extra explanation.',
  ];
  if (preserveEntities) {
    lines.push('Keep coordinates (M14), numbers, URLs, and player names unchanged.');
  }
  if (rustSlang) {
    lines.push('Use proper Rust terms (raid=抄家, TC=领地柜, bag=睡袋, HV=高速火箭, FOB=前线基地).');
  }
  for (const { src, dst } of glossary) {
    lines.push(`Translate "${src}" as "${dst}".`);
  }
  return lines.join('\n');
}

function readRssMb(pid) {
  if (!pid || process.platform === 'win32') return 0;
  try {
    const out = execFileSync('ps', ['-o', 'rss=', '-p', String(pid)], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const kb = Number.parseInt(out, 10);
    return Number.isFinite(kb) && kb > 0 ? Math.round(kb / 1024) : 0;
  } catch {
    return 0;
  }
}

function readValidEnginePid(pidFile) {
  try {
    if (!fs.existsSync(pidFile)) return null;
    const raw = fs.readFileSync(pidFile, 'utf8').trim();
    const pid = Number.parseInt(raw, 10);
    if (!Number.isFinite(pid) || pid <= 0) {
      fs.rmSync(pidFile, { force: true });
      return null;
    }
    process.kill(pid, 0);
    if (process.platform !== 'win32') {
      const comm = execFileSync('ps', ['-o', 'comm=', '-p', String(pid)], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      if (!comm.includes('llama-server')) {
        fs.rmSync(pidFile, { force: true });
        return null;
      }
    }
    return pid;
  } catch {
    fs.rmSync(pidFile, { force: true });
    return null;
  }
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx]);
}

function writeChunk(stream, chunk) {
  return new Promise((resolve, reject) => {
    const ok = stream.write(chunk, (err) => {
      if (err) reject(err);
    });
    if (ok) return resolve();
    stream.once('drain', resolve);
    stream.once('error', reject);
  });
}

function closeStream(stream) {
  return new Promise((resolve) => {
    if (!stream || stream.closed || stream.destroyed) return resolve();
    stream.end(() => resolve());
  });
}

export class LocalEngineManager {
  constructor(opts = {}) {
    this.dataDir = opts.dataDir ? path.resolve(opts.dataDir) : resolveDefaultDataDir();
    this.modelsDir = opts.modelsDir ? path.resolve(opts.modelsDir) : path.join(this.dataDir, 'models');
    this.pidFile = path.join(this.dataDir, 'engine.pid');
    this.modelFilename = opts.modelFilename || DEFAULT_MODEL_FILENAME;
    this.port = Number(opts.port || process.env.SCRAPBOX_ENGINE_PORT || DEFAULT_PORT);
    this.explicitEngineBin = opts.llamaServerBin !== undefined ? opts.llamaServerBin : undefined;

    this.child = null;
    this.latencies = [];
    this._deployAbort = null;
    this._deployPromise = null;
    this._deployCancelled = false;
    this._deploy = {
      stage: 'idle',
      percent: 0,
      downloadedBytes: 0,
      totalBytes: 0,
      speedBps: 0,
      detail: '',
      error: undefined,
      cancelled: false,
    };
  }

  getEngineBin() {
    if (this.explicitEngineBin !== undefined) {
      return this.explicitEngineBin || null;
    }
    return findLlamaServer(this.dataDir);
  }

  getModelPath(filename = this.modelFilename) {
    return path.join(this.modelsDir, filename);
  }

  getDeployProgress() {
    return { ...this._deploy };
  }

  _setDeploy(patch) {
    this._deploy = { ...this._deploy, ...patch };
  }

  async _isServerHealthy(timeoutMs = 800) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(`http://127.0.0.1:${this.port}/health`, { signal: ctrl.signal });
      return res.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  async getStatus() {
    const modelPath = this.getModelPath();
    let installed = false;
    let modelSizeBytes = 0;
    try {
      const st = fs.statSync(modelPath);
      if (st.isFile() && st.size > 0) {
        installed = true;
        modelSizeBytes = st.size;
      }
    } catch {
      // not installed
    }

    const engineBin = this.getEngineBin();
    const running = await this._isServerHealthy(750);
    let pid = this.child && this.child.exitCode === null ? this.child.pid ?? null : null;
    if (!pid && running) {
      pid = readValidEnginePid(this.pidFile);
    }
    const rssMb = running && pid ? readRssMb(pid) : 0;

    return {
      installed,
      running,
      engineAvailable: Boolean(engineBin),
      modelName: 'ScrapBox-MT-1.8B-v3',
      quant: 'Q5_K_M',
      enginePath: engineBin || '未检测到 llama-server（请安装 llama.cpp）',
      modelPath,
      modelSizeBytes,
      port: this.port,
      pid,
      rssMb,
      p50Ms: percentile(this.latencies, 50) || 0,
      p90Ms: percentile(this.latencies, 90) || 0,
      belowNormalPriority: true,
      jobObjectBound: false,
    };
  }

  async _spawnAndWait(engineBin, modelPath, ngl) {
    const threads = Math.min(8, Math.max(2, os.cpus().length - 1));
    const args = [
      '-m',
      modelPath,
      '--host',
      '127.0.0.1',
      '--port',
      String(this.port),
      '-c',
      '2048',
      '-ngl',
      String(ngl),
      '-t',
      String(threads),
    ];

    const child = spawn(engineBin, args, {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    });
    this.child = child;
    if (child.pid) {
      fs.mkdirSync(this.dataDir, { recursive: true });
      fs.writeFileSync(this.pidFile, String(child.pid), { mode: 0o600 });
    }

    let stderrTail = '';
    child.stderr?.on('data', (d) => {
      stderrTail = (stderrTail + d.toString('utf8')).slice(-800);
    });

    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        throw new Error(`llama-server 启动退出 (code ${child.exitCode}): ${stderrTail.trim() || 'unknown error'}`);
      }
      if (await this._isServerHealthy(700)) {
        return;
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error('等待本地模型引擎就绪超时');
  }

  async start() {
    if (await this._isServerHealthy(700)) {
      return this.getStatus();
    }
    const modelPath = this.getModelPath();
    if (!fs.existsSync(modelPath)) {
      throw new Error('本机模型文件尚未部署，请先点击「一键部署本机模型」');
    }
    const engineBin = this.getEngineBin();
    if (!engineBin) {
      throw new Error('未检测到 llama-server，请先安装 llama.cpp 或放入引擎目录');
    }

    try {
      await this._spawnAndWait(engineBin, modelPath, 99);
    } catch (firstErr) {
      await this.stop();
      try {
        await this._spawnAndWait(engineBin, modelPath, 0);
      } catch (cpuErr) {
        await this.stop();
        throw cpuErr instanceof Error ? cpuErr : firstErr;
      }
    }

    return this.getStatus();
  }

  async stop() {
    const child = this.child;
    this.child = null;

    if (child && child.exitCode === null) {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      const deadline = Date.now() + 3000;
      while (child.exitCode === null && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 100));
      }
      if (child.exitCode === null) {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
    } else {
      const pid = readValidEnginePid(this.pidFile);
      if (pid) {
        try {
          process.kill(pid, 'SIGTERM');
          const deadline = Date.now() + 3000;
          while (isPidAlive(pid) && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 100));
          }
          if (isPidAlive(pid)) {
            process.kill(pid, 'SIGKILL');
          }
        } catch {
          // already exited
        }
      }
    }
    fs.rmSync(this.pidFile, { force: true });
    return this.getStatus();
  }

  stopSync() {
    const pid = this.child?.exitCode === null ? this.child.pid : readValidEnginePid(this.pidFile);
    this.child = null;
    if (pid) {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        // ignore
      }
    }
    fs.rmSync(this.pidFile, { force: true });
  }

  async restart() {
    await this.stop();
    return this.start();
  }

  cancelDeploy() {
    this._deployCancelled = true;
    if (this._deployAbort) {
      this._deployAbort.abort();
      this._deployAbort = null;
    }
    this._setDeploy({
      stage: 'idle',
      percent: 0,
      downloadedBytes: 0,
      totalBytes: 0,
      speedBps: 0,
      detail: '已取消下载（已保留断点进度）',
      error: undefined,
      cancelled: true,
    });
    return this.getDeployProgress();
  }

  startDeploy(gatewayUrl = DEFAULT_GATEWAY_URL, opts = {}) {
    if (this._deployPromise) {
      return this._deployPromise;
    }
    this._deployCancelled = false;
    this._deployPromise = this._runDeploy(gatewayUrl, opts).finally(() => {
      this._deployPromise = null;
      this._deployAbort = null;
    });
    return this._deployPromise;
  }

  async _downloadWithRetry({ assetUrl, partPath, expectedBytes }) {
    const maxAttempts = 3;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (this._deployCancelled) {
        throw Object.assign(new Error('cancelled'), { name: 'AbortError' });
      }

      let existingBytes = 0;
      if (fs.existsSync(partPath)) {
        const pst = fs.statSync(partPath);
        if (pst.isFile() && (!expectedBytes || pst.size < expectedBytes)) {
          existingBytes = pst.size;
        } else if (expectedBytes && pst.size > expectedBytes) {
          fs.rmSync(partPath, { force: true });
        } else if (expectedBytes && pst.size === expectedBytes) {
          return;
        }
      }

      const headers = {};
      if (existingBytes > 0) {
        headers.Range = `bytes=${existingBytes}-`;
      }

      try {
        const dlRes = await fetch(assetUrl, { headers, signal: this._deployAbort.signal });
        if (!dlRes.ok && dlRes.status !== 206) {
          throw new Error(`模型下载失败 (HTTP ${dlRes.status})`);
        }

        const isAppend = dlRes.status === 206 && existingBytes > 0;
        const startOffset = isAppend ? existingBytes : 0;
        const contentLen = Number(dlRes.headers.get('content-length') || 0);
        const totalBytes = expectedBytes || (startOffset + contentLen) || 0;

        const ws = fs.createWriteStream(partPath, { flags: isAppend ? 'a' : 'w' });
        let downloaded = startOffset;
        let windowBytes = 0;
        let lastTick = Date.now();

        this._setDeploy({
          stage: 'downloading',
          downloadedBytes: downloaded,
          totalBytes,
          percent: totalBytes ? Math.min(89, Math.round((downloaded / totalBytes) * 89)) : 5,
          speedBps: 0,
          cancelled: false,
          detail:
            attempt > 1
              ? `网络波动，正在第 ${attempt} 次断点续传 (${Math.round(downloaded / 1048576)} MB)…`
              : isAppend
                ? `从断点继续下载 (${Math.round(downloaded / 1048576)} MB)…`
                : '正在下载本地三语模型包…',
        });

        try {
          if (!dlRes.body) throw new Error('下载响应流为空');
          for await (const chunk of dlRes.body) {
            if (this._deployCancelled) {
              throw Object.assign(new Error('cancelled'), { name: 'AbortError' });
            }
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            await writeChunk(ws, buf);
            downloaded += buf.length;
            windowBytes += buf.length;
            const now = Date.now();
            const dt = now - lastTick;
            if (dt >= 200) {
              const speedBps = Math.round((windowBytes * 1000) / dt);
              windowBytes = 0;
              lastTick = now;
              const pct = totalBytes ? Math.min(89, Math.round((downloaded / totalBytes) * 89)) : 20;
              this._setDeploy({
                stage: 'downloading',
                downloadedBytes: downloaded,
                totalBytes,
                percent: pct,
                speedBps,
                detail: `正在下载模型 ${(downloaded / 1048576).toFixed(1)} / ${(totalBytes / 1048576).toFixed(1)} MB`,
              });
            }
          }
          await closeStream(ws);
        } catch (streamErr) {
          await closeStream(ws);
          throw streamErr;
        }

        if (expectedBytes && fs.existsSync(partPath) && fs.statSync(partPath).size < expectedBytes) {
          throw new Error('下载连接提前结束');
        }
        return;
      } catch (err) {
        if (this._deployCancelled || err?.name === 'AbortError' || attempt === maxAttempts) {
          throw err;
        }
        this._setDeploy({
          stage: 'downloading',
          speedBps: 0,
          detail: `下载中断，正在准备第 ${attempt + 1}/${maxAttempts} 次断点续传…`,
        });
        await new Promise((r) => setTimeout(r, 800 * attempt));
      }
    }
  }

  async _runDeploy(gatewayUrl, opts = {}) {
    const base = String(gatewayUrl || DEFAULT_GATEWAY_URL).trim().replace(/\/+$/, '') || DEFAULT_GATEWAY_URL;
    const autoStart = opts.autoStart !== false;
    this._deployAbort = new AbortController();

    try {
      this._setDeploy({
        stage: 'checking',
        percent: 2,
        downloadedBytes: 0,
        totalBytes: 0,
        speedBps: 0,
        detail: `正在从 ${base.replace(/^https?:\/\//, '')} 获取模型清单…`,
        error: undefined,
        cancelled: false,
      });

      const mfRes = await fetch(`${base}/v1/models/manifest`, { signal: this._deployAbort.signal });
      if (!mfRes.ok) {
        throw new Error(`获取模型清单失败 (HTTP ${mfRes.status})`);
      }
      const mf = await mfRes.json();
      const entry = Array.isArray(mf?.models) ? mf.models[0] : null;
      if (!entry?.url || !entry?.filename) {
        throw new Error('服务器模型清单格式无效');
      }

      const filename = path.basename(String(entry.filename));
      this.modelFilename = filename;
      fs.mkdirSync(this.modelsDir, { recursive: true });
      const targetPath = this.getModelPath(filename);
      const partPath = `${targetPath}.part`;
      const expectedBytes = Number(entry.bytes || 0);
      const expectedSha = String(entry.sha256 || '').trim().toLowerCase();
      const assetUrl = String(entry.url).startsWith('http')
        ? String(entry.url)
        : `${base}${String(entry.url).startsWith('/') ? '' : '/'}${entry.url}`;

      // Check if already installed and hash-valid
      if (fs.existsSync(targetPath)) {
        const st = fs.statSync(targetPath);
        if (st.isFile() && (!expectedBytes || st.size === expectedBytes)) {
          this._setDeploy({
            stage: 'verifying',
            percent: 90,
            downloadedBytes: st.size,
            totalBytes: st.size,
            speedBps: 0,
            detail: '本地已存在模型文件，正在校验 SHA-256…',
          });
          const actual = await sha256File(targetPath, (done, tot) => {
            if (this._deployCancelled) return;
            this._setDeploy({
              stage: 'verifying',
              percent: Math.min(97, 90 + Math.round((done / Math.max(1, tot)) * 7)),
            });
          });
          if (!expectedSha || actual === expectedSha) {
            if (autoStart && this.getEngineBin()) {
              this._setDeploy({ stage: 'starting', percent: 98, detail: 'SHA-256 校验通过，正在启动本地推理引擎…' });
              await this.start();
              this._setDeploy({
                stage: 'ready',
                percent: 100,
                speedBps: 0,
                detail: '本地模型已校验并启动就绪',
                error: undefined,
                cancelled: false,
              });
            } else {
              this._setDeploy({
                stage: 'ready',
                percent: 100,
                speedBps: 0,
                detail: '模型已校验就绪；请先安装 llama.cpp 后点击开启',
                error: undefined,
                cancelled: false,
              });
            }
            return this.getDeployProgress();
          }
          // Existing file corrupted; stop engine first so handle isn't held, then remove and re-download
          await this.stop();
          fs.rmSync(targetPath, { force: true });
        }
      }

      // Resumable HTTP Range download with automatic retry
      await this._downloadWithRetry({ assetUrl, partPath, expectedBytes });

      if (this._deployCancelled) {
        return this.getDeployProgress();
      }

      // Verify SHA-256 on completed .part
      const partStat = fs.statSync(partPath);
      this._setDeploy({
        stage: 'verifying',
        downloadedBytes: partStat.size,
        totalBytes: expectedBytes || partStat.size,
        percent: 90,
        speedBps: 0,
        detail: '下载完成，正在校验 SHA-256 完整性…',
      });

      const actualSha = await sha256File(partPath, (done, tot) => {
        if (this._deployCancelled) return;
        this._setDeploy({
          stage: 'verifying',
          percent: Math.min(97, 90 + Math.round((done / Math.max(1, tot)) * 7)),
        });
      });

      if (expectedSha && actualSha !== expectedSha) {
        fs.rmSync(partPath, { force: true });
        throw new Error(`SHA-256 校验不匹配（期望 ${expectedSha.slice(0, 12)}…，实际 ${actualSha.slice(0, 12)}…），已清理损坏文件`);
      }

      // Stop engine before replacing targetPath, then atomic move
      await this.stop();
      fs.renameSync(partPath, targetPath);

      if (autoStart && this.getEngineBin()) {
        this._setDeploy({
          stage: 'starting',
          percent: 98,
          detail: 'SHA-256 校验通过，正在启动 llama-server 引擎…',
        });
        await this.start();
        this._setDeploy({
          stage: 'ready',
          percent: 100,
          downloadedBytes: partStat.size,
          totalBytes: expectedBytes || partStat.size,
          speedBps: 0,
          detail: '本地模型部署完成并已启动就绪',
          error: undefined,
          cancelled: false,
        });
      } else {
        this._setDeploy({
          stage: 'ready',
          percent: 100,
          downloadedBytes: partStat.size,
          totalBytes: expectedBytes || partStat.size,
          speedBps: 0,
          detail: '模型已校验就绪；请先安装 llama.cpp 后点击开启',
          error: undefined,
          cancelled: false,
        });
      }
      return this.getDeployProgress();
    } catch (err) {
      if (this._deployCancelled || err?.name === 'AbortError') {
        this._setDeploy({
          stage: 'idle',
          percent: 0,
          speedBps: 0,
          detail: '已取消下载（已保留断点进度）',
          error: undefined,
          cancelled: true,
        });
        return this.getDeployProgress();
      }
      const message = err instanceof Error ? err.message : String(err);
      this._setDeploy({
        stage: 'error',
        speedBps: 0,
        detail: message,
        error: message,
        cancelled: false,
      });
      return this.getDeployProgress();
    }
  }

  async removeModel() {
    await this.stop();
    const targetPath = this.getModelPath();
    const partPath = `${targetPath}.part`;
    fs.rmSync(targetPath, { force: true });
    fs.rmSync(partPath, { force: true });
    this.latencies = [];
    this._setDeploy({
      stage: 'idle',
      percent: 0,
      downloadedBytes: 0,
      totalBytes: 0,
      speedBps: 0,
      detail: '',
      error: undefined,
      cancelled: false,
    });
    return this.getStatus();
  }

  async translateLocal({ text, targetLang = 'zh-CN', options = {} }) {
    const clean = String(text || '').trim();
    if (!clean) {
      return { ok: false, status: 400, error: 'empty_text' };
    }
    if (!(await this._isServerHealthy(750))) {
      return {
        ok: false,
        status: 503,
        error: 'local_engine_not_running',
      };
    }

    const opts = options && typeof options === 'object' ? options : {};
    const preserveEntities = opts.preserveEntities !== false;
    const rawTemp = Number(opts.temperature);
    const temperature = Number.isFinite(rawTemp) ? Math.min(0.7, Math.max(0.0, rawTemp)) : 0.1;
    const targetName = LANG_LABEL[targetLang] || targetLang;

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 12_000);
    const t0 = Date.now();
    try {
      const res = await fetch(`http://127.0.0.1:${this.port}/v1/chat/completions`, {
        method: 'POST',
        signal: ctrl.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          temperature,
          max_tokens: 180,
          messages: [
            { role: 'system', content: buildLocalSystemPrompt(opts) },
            { role: 'user', content: `Target: ${targetName}\nText: ${clean}` },
          ],
        }),
      });
      const latencyMs = Math.max(1, Date.now() - t0);
      if (!res.ok) {
        return { ok: false, status: 502, error: `local_engine_http_${res.status}` };
      }
      const parsed = await res.json();
      let translated = parsed?.choices?.[0]?.message?.content?.trim() || '';
      translated = translated.replace(/^["'「『]|["'」』]$/g, '').trim();
      if (!translated) {
        return { ok: false, status: 502, error: 'local_engine_empty_output' };
      }

      this.latencies.push(latencyMs);
      if (this.latencies.length > 50) this.latencies.shift();

      return {
        ok: true,
        status: 200,
        data: {
          ok: true,
          sourceText: clean,
          translatedText: translated,
          sourceLang: detectSourceLang(clean),
          targetLang,
          route: 'local_v3',
          latencyMs,
          pCloud: 0,
          fallbackUsed: false,
          protectedEntities: preserveEntities ? extractProtectedEntities(clean) : [],
        },
      };
    } catch (err) {
      return {
        ok: false,
        status: 504,
        error: err?.name === 'AbortError' ? 'local_engine_timeout' : 'local_engine_error',
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async bench() {
    if (!(await this._isServerHealthy(750))) {
      await this.start();
    }
    const samples = [
      { text: 'need 4 hv rockets at M14', targetLang: 'zh-CN' },
      { text: 'doorcampers outside with db', targetLang: 'zh-CN' },
      { text: '领地柜维护费只剩2小时', targetLang: 'en' },
    ];
    for (const s of samples) {
      const r = await this.translateLocal(s);
      if (!r.ok) {
        throw new Error(`本地引擎测速失败 (${r.error})`);
      }
    }
    return this.getStatus();
  }
}

let singleton = null;
let exitHookRegistered = false;
export function getLocalEngineManager() {
  if (!singleton) {
    singleton = new LocalEngineManager();
    if (!exitHookRegistered) {
      exitHookRegistered = true;
      process.once('exit', () => {
        singleton?.stopSync();
      });
    }
  }
  return singleton;
}
