import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const EXT_DIR = path.join(ROOT_DIR, 'chrome-extension');

test('manifest.json 专注 Rust+ 自动配对且权限最小化', () => {
  const manifestPath = path.join(EXT_DIR, 'manifest.json');
  assert.ok(fs.existsSync(manifestPath), '缺少 chrome-extension/manifest.json');

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.name, 'ScrapBox Rust+ 自动连接');
  assert.equal(manifest.version, '1.0.0');

  // 只申请 Rust+ 自动配对所需最小权限，绝不申请 <all_urls> 或无关权限
  assert.deepEqual(manifest.permissions, ['gcm', 'storage', 'notifications']);
  assert.ok(Array.isArray(manifest.host_permissions));
  assert.ok(!manifest.host_permissions.includes('<all_urls>'), '禁止申请 <all_urls>');
  assert.ok(manifest.host_permissions.includes('https://companion-rust.facepunch.com/*'));
  assert.ok(manifest.host_permissions.includes('https://exp.host/*'));
  assert.ok(manifest.host_permissions.includes('http://127.0.0.1/*'));

  // 图标检查
  for (const rel of Object.values(manifest.icons || {})) {
    assert.ok(fs.existsSync(path.join(EXT_DIR, rel)), `缺少图标文件: ${rel}`);
  }
  for (const rel of Object.values(manifest.action?.default_icon || {})) {
    assert.ok(fs.existsSync(path.join(EXT_DIR, rel)), `缺少 action 图标文件: ${rel}`);
  }

  // popup 与 background 检查
  assert.ok(fs.existsSync(path.join(EXT_DIR, manifest.action.default_popup)), '缺少 popup.html');
  assert.ok(fs.existsSync(path.join(EXT_DIR, manifest.background.service_worker)), '缺少 background.js');
  assert.equal(manifest.background.type, 'module');

  // 仅保留 Facepunch 登录页的 content_scripts（已清理无关站点注入）
  assert.ok(!fs.existsSync(path.join(EXT_DIR, 'content-steam.js')), '应移除无关的 content-steam.js');
  assert.ok(Array.isArray(manifest.content_scripts) && manifest.content_scripts.length === 2);
  for (const cs of manifest.content_scripts) {
    assert.deepEqual(cs.matches, ['https://companion-rust.facepunch.com/*']);
    for (const jsFile of cs.js || []) {
      assert.ok(fs.existsSync(path.join(EXT_DIR, jsFile)), `缺少 content script: ${jsFile}`);
    }
  }
  const hookScript = manifest.content_scripts.find((c) => c.js?.includes('rustplus-hook.js'));
  assert.equal(hookScript?.world, 'MAIN');
  assert.equal(hookScript?.run_at, 'document_start');
});

test('background.js 顶层注册 GCM 推送监听与全自动注册链路', () => {
  const bg = fs.readFileSync(path.join(EXT_DIR, 'background.js'), 'utf8');
  assert.ok(bg.includes('chrome.gcm.onMessage.addListener'), '缺少顶层 GCM 消息监听');
  assert.ok(bg.includes('976529667804'), '缺少 Rust+ Sender ID');
  assert.ok(bg.includes('getExpoPushToken'), '缺少 Expo Token 换取逻辑');
  assert.ok(bg.includes('api/push/register'), '缺少 Facepunch 推送注册逻辑');
  assert.ok(bg.includes('mutateStore'), '缺少并发存储串行化保护');
});

test('所有 chrome-extension/*.js 文件均通过 node --check 语法检查', () => {
  const entries = fs.readdirSync(EXT_DIR).filter((name) => name.endsWith('.js'));
  assert.equal(entries.length, 4, '扩展 JS 文件数量应为 4 个');

  for (const file of entries) {
    const fullPath = path.join(EXT_DIR, file);
    execFileSync(process.execPath, ['--check', fullPath], { stdio: 'pipe' });
  }
});

test('chrome-extension 目录无硬编码密钥、无敏感 IP 或跨项目泄露', () => {
  const walk = (dir) => {
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...walk(p));
      else if (/\.(js|json|html|css|md)$/i.test(entry.name)) out.push(p);
    }
    return out;
  };

  const files = walk(EXT_DIR);
  const ipRegex = /\b(\d{1,3}\.){3}\d{1,3}\b/g;
  const secretRegex = /\bsk-[A-Za-z0-9]{16,}\b|\bAIza[0-9A-Za-z\-_]{20,}\b|\bghp_[A-Za-z0-9]{20,}\b/;

  for (const file of files) {
    const content = fs.readFileSync(file, 'utf8');
    assert.ok(!secretRegex.test(content), `检测到疑似硬编码密钥: ${path.relative(ROOT_DIR, file)}`);

    const ips = content.match(ipRegex) || [];
    for (const ip of ips) {
      assert.equal(ip, '127.0.0.1', `禁止出现非回环 IP (${ip}): ${path.relative(ROOT_DIR, file)}`);
    }
  }
});
