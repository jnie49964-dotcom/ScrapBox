import { useCallback, useEffect, useState } from 'preact/hooks';
import {
  checkGatewayStatus,
  getLocalEngineStatus,
  getRustGameStatus,
  getRustPushStatus,
  normalizeGatewayUrl,
  retryRustPushListen,
} from '../api';
import type { I18nKey } from '../i18n';
import type {
  DeployProgress,
  EnvSetupProgress,
  GameWatchStatus,
  GatewayStatus,
  LocalEngineStatus,
  PushListenStatus,
} from '../types';
import { Icon } from './Icon';

interface EnvSetupModalProps {
  open: boolean;
  gatewayUrl: string;
  engine: LocalEngineStatus | null;
  deploy: DeployProgress;
  envSetup: EnvSetupProgress;
  envBusy: boolean;
  t: (key: I18nKey, vars?: Record<string, string | number>) => string;
  onClose: () => void;
  onRunEnvSetup: () => Promise<void>;
  onEngineChange: (next: LocalEngineStatus) => void;
}

export function EnvSetupModal({
  open,
  gatewayUrl,
  engine,
  deploy,
  envSetup,
  envBusy,
  t,
  onClose,
  onRunEnvSetup,
  onEngineChange,
}: EnvSetupModalProps) {
  const [gw, setGw] = useState<GatewayStatus | null>(null);
  const [gwErr, setGwErr] = useState('');
  const [push, setPush] = useState<PushListenStatus | null>(null);
  const [game, setGame] = useState<GameWatchStatus | null>(null);
  const [checking, setChecking] = useState(false);

  const inspectAll = useCallback(
    async (isCancelled?: () => boolean) => {
      setChecking(true);
      const [engRes, gwRes, pushRes, gameRes] = await Promise.allSettled([
        getLocalEngineStatus(),
        checkGatewayStatus(gatewayUrl),
        getRustPushStatus(),
        getRustGameStatus(),
      ]);
      if (isCancelled?.()) return;
      if (engRes.status === 'fulfilled') onEngineChange(engRes.value);
      if (gwRes.status === 'fulfilled') {
        setGw(gwRes.value);
        setGwErr('');
      } else {
        setGwErr('网关连接超时，请检查代理或网络');
      }
      if (pushRes.status === 'fulfilled') setPush(pushRes.value);
      if (gameRes.status === 'fulfilled') setGame(gameRes.value);
      setChecking(false);
    },
    [gatewayUrl, onEngineChange]
  );

  // 打开弹窗时执行一次全量体检，并在关闭/卸载时取消过期结果写回
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void inspectAll(() => cancelled);
    return () => {
      cancelled = true;
    };
  }, [open, inspectAll]);

  // 独立监听 ESC 关闭弹窗，避免与体检请求副作用耦合
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  const isRunningSetup =
    envBusy ||
    envSetup.stage === 'checking' ||
    envSetup.stage === 'downloading' ||
    envSetup.stage === 'extracting';
  const engineReady = engine?.engineAvailable !== false;
  const gwHost = normalizeGatewayUrl(gatewayUrl).replace(/^https?:\/\//, '');
  const speedMb = envSetup.speedBps ? (envSetup.speedBps / 1048576).toFixed(1) : '';
  const modelDeploying =
    deploy.stage === 'checking' ||
    deploy.stage === 'downloading' ||
    deploy.stage === 'verifying' ||
    deploy.stage === 'starting';

  const handleOneClick = async () => {
    if (isRunningSetup) return;
    await onRunEnvSetup();
    if (push?.status === 'error') {
      await retryRustPushListen().catch(() => null);
    }
    await inspectAll();
  };

  const items = [
    {
      key: 'engine',
      title: '本地推理引擎 (llama-server.exe)',
      tone: engineReady ? 'is-ok' : isRunningSetup ? 'is-warn' : 'is-bad',
      badge: engineReady ? '已就绪' : isRunningSetup ? `配置中 ${envSetup.percent}%` : '待安装',
      desc: engineReady
        ? engine?.enginePath || '%LOCALAPPDATA%\\ScrapBox\\engines\\llama-server.exe'
        : '未检测到推理可执行文件；点击下方按钮将自动从官方发行版拉取并解压到 engines 目录（支持 Vulkan/CPU）',
    },
    {
      key: 'model',
      title: '本地翻译权重 (ScrapBox v1.0 · 1.21 GB)',
      tone: engine?.installed ? 'is-ok' : modelDeploying ? 'is-warn' : 'is-idle',
      badge: engine?.installed ? '已安装' : modelDeploying ? `下载中 ${deploy.percent}%` : '可选',
      desc: engine?.installed
        ? engine.running
          ? `正在运行 (127.0.0.1:${engine.port})`
          : '已部署在本地，可随时开启离线翻译'
        : modelDeploying
          ? `${deploy.detail || '正在下载…'}（后台独立运行，配环境绝不中断下载）`
          : '未部署权重；可直接用云端 DeepSeek 翻译，或在「模型升级」按需部署',
    },
    {
      key: 'gateway',
      title: '云端网关与查玩家节点',
      tone: gw?.ok ? 'is-ok' : gwErr ? 'is-bad' : 'is-idle',
      badge: gw?.ok ? `${gw.pingMs}ms · 在线` : gwErr ? '连接异常' : '检测中',
      desc: gw?.ok
        ? `${gwHost} · DeepSeek ${gw.cloudAvailable ? '可用' : '待启用'} · Steam API ${gw.steamApiConfigured ? '已就绪' : '回退'}`
        : gwErr || '正在检测云端服务连通性…',
    },
    {
      key: 'rustplus',
      title: 'Rust+ 原生配对监听与游戏侦测',
      tone:
        push?.status === 'listening'
          ? 'is-ok'
          : push?.status === 'error'
            ? 'is-bad'
            : push?.status === 'standby'
              ? 'is-idle'
              : 'is-warn',
      badge:
        push?.status === 'listening'
          ? '监听中'
          : push?.status === 'error'
            ? '需重连'
            : push?.status === 'registering'
              ? '注册中'
              : push?.status === 'standby'
                ? '省流待机'
                : '待登录',
      desc: game?.rustRunning
        ? `${push?.detail || '监听准备中'} · 游戏侦测：${game.inServer ? game.serverName || game.serverIp : '大厅中'}`
        : push?.detail || '登录后即可在游戏内直接配对 Rust+（无需浏览器扩展）',
    },
  ];

  return (
    <div class="env-backdrop" role="dialog" aria-modal="true" aria-label={t('env.title')} onClick={onClose}>
      <div class="env-modal" onClick={(e) => e.stopPropagation()}>
        <header class="env-head">
          <div class="env-title-wrap">
            <span class="env-hero-icon">
              <Icon name="wrench" size={20} />
            </span>
            <div>
              <h2>{t('env.title')}</h2>
              <p class="muted">{t('env.subtitle')}</p>
            </div>
          </div>
          <button type="button" class="icon-btn" aria-label={t('env.collapse')} onClick={onClose}>
            <Icon name="close" size={16} />
          </button>
        </header>

        <div class="env-list">
          {items.map((it, idx) => (
            <div key={it.key} class="env-item" style={`--stagger-i:${idx}`}>
              <div class={`env-dot ${it.tone}`} aria-hidden="true" />
              <div class="env-item-body">
                <div class="env-item-top">
                  <b>{it.title}</b>
                  <span
                    class={`tag ${
                      it.tone === 'is-ok' ? 'tag-ok' : it.tone === 'is-warn' || it.tone === 'is-bad' ? 'tag-warn' : ''
                    }`}
                  >
                    {it.badge}
                  </span>
                </div>
                <p>{it.desc}</p>
              </div>
            </div>
          ))}
        </div>

        {(isRunningSetup || envSetup.stage === 'error' || envSetup.stage === 'ready') && (
          <div class="env-progress-card">
            <div class="progress">
              <div class="progress-track mu-progress-track">
                <span
                  class={`mu-progress-fill ${isRunningSetup ? 'is-shimmer' : envSetup.stage === 'error' ? 'is-error' : ''}`}
                  style={`width:${envSetup.percent}%`}
                />
              </div>
              <span class="progress-text mono-num">{envSetup.percent}%</span>
            </div>
            <div class="env-progress-detail">
              <span class={envSetup.stage === 'error' ? 'engine-off' : 'muted'}>
                {envSetup.detail}
                {envSetup.stage === 'downloading' && speedMb ? ` · ${speedMb} MB/s` : ''}
              </span>
            </div>
          </div>
        )}

        <footer class="env-foot">
          <button type="button" class="btn btn-ghost" disabled={checking} onClick={() => void inspectAll()}>
            <Icon name="refresh" size={14} class={checking ? 'is-spin-icon' : ''} />
            {t('env.recheck')}
          </button>
          <div class="env-foot-right">
            <button type="button" class="btn btn-ghost" onClick={onClose}>
              {t('env.collapse')}
            </button>
            <button type="button" class="btn btn-primary" disabled={isRunningSetup} onClick={() => void handleOneClick()}>
              {isRunningSetup ? <span class="spinner" /> : <Icon name="wand" size={15} />}
              {isRunningSetup
                ? t('env.configuring', { percent: envSetup.percent })
                : engineReady
                  ? t('env.recheckFix')
                  : t('env.fixNow')}
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
}
