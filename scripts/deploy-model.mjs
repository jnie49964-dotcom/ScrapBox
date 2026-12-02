import { DEFAULT_GATEWAY_URL, getLocalEngineManager } from './local-engine.mjs';

function parseGatewayArg(argv) {
  const idx = argv.indexOf('--gateway');
  if (idx >= 0 && argv[idx + 1]) return argv[idx + 1];
  return process.env.SCRAPBOX_GATEWAY_URL || DEFAULT_GATEWAY_URL;
}

async function main() {
  const gatewayUrl = parseGatewayArg(process.argv.slice(2));
  const mgr = getLocalEngineManager();
  console.log(`[ScrapBox] 一键部署本地模型 -> ${gatewayUrl}`);
  console.log(`[ScrapBox] 目标路径: ${mgr.getModelPath()}`);

  const timer = setInterval(() => {
    const p = mgr.getDeployProgress();
    const mbDone = (p.downloadedBytes / 1048576).toFixed(1);
    const mbTotal = (p.totalBytes / 1048576).toFixed(1);
    const mbps = (p.speedBps / 1048576).toFixed(1);
    const sizePart = p.totalBytes > 0 ? ` · ${mbDone}/${mbTotal} MB (${mbps} MB/s)` : '';
    process.stdout.write(`\r[${p.stage}] ${p.percent}%${sizePart} · ${p.detail}          `);
  }, 250);

  const finalProgress = await mgr.startDeploy(gatewayUrl);
  clearInterval(timer);
  process.stdout.write('\n');

  if (finalProgress.stage === 'error') {
    console.error(`[ScrapBox] 部署失败: ${finalProgress.error || finalProgress.detail}`);
    process.exit(1);
  }

  const status = await mgr.getStatus();
  console.log('[ScrapBox] 状态:', JSON.stringify(status));

  if (status.running) {
    const testRes = await mgr.translateLocal({ text: 'need 4 hv rockets at M14', targetLang: 'zh-CN' });
    console.log('[ScrapBox] 本地推理自测:', JSON.stringify(testRes));
  }
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
