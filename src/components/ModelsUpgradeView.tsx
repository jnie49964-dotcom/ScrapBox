import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import {
  APP_VERSION,
  adminControlGateway,
  benchLocalEngine,
  checkGatewayStatus,
  fetchAppUpdate,
  fetchModelManifest,
  getLocalEngineStatus,
  getSystemInfo,
  getVaultStatus,
  normalizeGatewayUrl,
  reconnectGatewaySession,
  removeLocalModel,
  restartLocalEngine,
  selectLocalModel,
  setLocalEngineComputeMode,
} from '../api';
import type { I18nKey } from '../i18n';
import { DEFAULT_GATEWAY_URL, isPlaceholderGatewayUrl } from '../store';
import type {
  AppUpdateInfo,
  ComputeMode,
  DeployProgress,
  EnvSetupProgress,
  GatewayStatus,
  LocalEngineStatus,
  ModelManifestResponse,
  ModelReleaseItem,
  Settings,
  SystemInfo,
  VaultStatus,
} from '../types';
import { Icon } from './Icon';
import { ModelCoreStage, ModelVendorGlyph, resolveModelVendor } from './ModelCoreStage';
import { Segmented } from './Segmented';

type SubTab = 'models' | 'cloud';
type Notify = (msg: string, kind?: 'info' | 'success' | 'warn') => void;

interface ModelsUpgradeViewProps {
  active?: boolean;
  settings: Settings;
  engine: LocalEngineStatus | null;
  systemInfo: SystemInfo | null;
  deploy: DeployProgress;
  engineBusy: boolean;
  envSetup?: EnvSetupProgress;
  envBusy?: boolean;
  t: (key: I18nKey, vars?: Record<string, string | number>) => string;
  onUpdateSettings: (patch: Partial<Settings>) => void;
  onEngineChange: (next: LocalEngineStatus) => void;
  onSystemInfoChange: (next: SystemInfo) => void;
  onDeployLocal: (modelId?: string) => Promise<void>;
  onCancelLocalDeploy: () => Promise<void>;
  onToggleLocalEngine: () => Promise<void>;
  onOpenEnvSetup?: () => void;
  onNotify: Notify;
}

const DEPLOY_STEPS: Array<{ key: DeployProgress['stage']; label: string }> = [
  { key: 'checking', label: '获取清单' },
  { key: 'downloading', label: '断点续传下载' },
  { key: 'verifying', label: 'SHA-256 校验' },
  { key: 'starting', label: '启动引擎' },
];

const FALLBACK_MODELS: ModelReleaseItem[] = [
  {
    id: 'scrapbox-mt-v6-half-28l-1_59g-iq4_xs',
    name: 'ScrapBox v6.0 Lite+ (28L)',
    version: 'v6.0',
    filename: 'scrapbox-mt-v6-half-28l-1_59g-iq4_xs.gguf',
    url: '',
    bytes: 1_708_179_200,
    sha256: '0a3a8998c08089dfd46b94e0aade940e3b8fd2b62f009e7b19061b792d994b88',
    quant: 'IQ4_XS',
    params: '28L',
    languages: ['中文', 'English', 'Русский', '日本語', '한국어'],
    recommended: true,
    notes: '推荐。体积 1.59 GB，CPU 运行约占 1.9 GB 内存。',
  },
  {
    id: 'scrapbox-mt-v6-pro-tg4b-q4_k_m',
    name: 'ScrapBox v6.0 Pro (4B)',
    version: 'v6.0',
    filename: 'scrapbox-mt-v6-pro-tg4b-q4_k_m.gguf',
    url: '',
    bytes: 2_498_112_288,
    sha256: '602b2aa437a611c7ef95289980593de940e3a33423de33060cda26d6e8425ea9',
    quant: 'Q4_K_M',
    params: '4B',
    languages: ['中文', 'English', 'Русский', '日本語', '한국어'],
    recommended: false,
    notes: '译文质量最高，建议独显 ≥ 6 GB。',
  },
  {
    id: 'scrapbox-mt-v3-q5_k_m',
    name: 'ScrapBox v1.0 Lite (1.8B)',
    version: 'v1.0',
    filename: 'scrapbox-mt-v3-q5_k_m.gguf',
    url: '',
    bytes: 1_298_755_744,
    sha256: '6e117c5b1cae6bdb8752484c94a91e859f27b6cee0eac7f3c55364890f682bbb',
    quant: 'Q5_K_M',
    params: '1.8B',
    languages: ['中文', 'English', 'Русский'],
    recommended: false,
    notes: '体积 1.21 GB，适合低配置设备。',
  },
];

const COMPUTE_PROFILES: Array<{
  value: ComputeMode;
  titleKey: I18nKey;
  badge?: string;
  vramHint4b: string;
  vramHint18b: string;
  desc: string;
}> = [
  {
    value: 'gpu',
    titleKey: 'mu.deviceGpu',
    vramHint4b: '4B ~2.6 GB 显存 · ~75ms',
    vramHint18b: '1.8B ~1.6 GB 显存 · ~60ms',
    desc: '全部层在 GPU',
  },
  {
    value: 'balanced',
    titleKey: 'mu.deviceBalanced',
    badge: '3080 推荐',
    vramHint4b: '4B ~1.6 GB 显存 · ~350ms',
    vramHint18b: '1.8B ~1.6 GB 显存 · ~60ms',
    desc: '半数层在 GPU，减少掉帧',
  },
  {
    value: 'igpu',
    titleKey: 'mu.deviceIgpu',
    badge: '0 独显',
    vramHint4b: '独显 0 MB · 走 CPU 核显',
    vramHint18b: '独显 0 MB · 走 CPU 核显',
    desc: '仅用核显，无核显时用 CPU',
  },
  {
    value: 'cpu',
    titleKey: 'mu.deviceCpu',
    vramHint4b: '显存 0 MB · ~800ms',
    vramHint18b: '显存 0 MB · ~290ms',
    desc: '不占用显存',
  },
];

const IDLE_UNLOAD_OPTIONS: Array<{ value: string; label: string }> = [
  { value: '0', label: '关闭' },
  { value: '5', label: '5 分钟' },
  { value: '10', label: '10 分钟' },
  { value: '15', label: '15 分钟' },
];

const ROADMAP_ITEMS = [
  {
    version: 'ScrapBox v2.1',
    badge: '规划中',
    title: 'IQ4_XS 压缩与语音字幕',
    desc: '4B 模型压缩至约 2.1 GB，并支持语音字幕翻译。',
  },
];

function formatBytesGb(bytes?: number): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return '约 1.21 GB';
  return `${(bytes / 1073741824).toFixed(2)} GB`;
}

function formatUptime(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '刚启动';
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m} 分钟`;
  return `${sec} 秒`;
}

function gatewayReasonText(reason?: string): string {
  switch (reason) {
    case 'ok':
      return '运行正常';
    case 'paused_by_admin':
      return '服务端已暂停';
    case 'kill_switch':
      return '已停用';
    case 'daily_budget_exhausted':
      return '今日额度用尽';
    case 'upstream_not_configured':
      return '未配置云端密钥';
    default:
      return reason || '未知';
  }
}

function stepIndexForStage(stage: DeployProgress['stage']): number {
  switch (stage) {
    case 'checking':
      return 0;
    case 'downloading':
      return 1;
    case 'verifying':
      return 2;
    case 'starting':
      return 3;
    case 'ready':
      return 4;
    default:
      return -1;
  }
}

export function ModelsUpgradeView({
  active = true,
  settings,
  engine,
  systemInfo,
  deploy,
  engineBusy,
  envSetup,
  envBusy,
  t,
  onUpdateSettings,
  onEngineChange,
  onSystemInfoChange,
  onDeployLocal,
  onCancelLocalDeploy,
  onToggleLocalEngine,
  onOpenEnvSetup,
  onNotify,
}: ModelsUpgradeViewProps) {
  const [tab, setTab] = useState<SubTab>('models');
  const [refreshing, setRefreshing] = useState(false);

  const [manifest, setManifest] = useState<ModelManifestResponse | null>(null);
  const [manifestErr, setManifestErr] = useState('');
  const [localSysInfo, setLocalSysInfo] = useState<SystemInfo | null>(systemInfo);
  const [opBusy, setOpBusy] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const livePollLockRef = useRef(false);

  useEffect(() => {
    if (systemInfo) setLocalSysInfo(systemInfo);
  }, [systemInfo]);

  const sysInfo = localSysInfo || systemInfo;

  const [appUpdate, setAppUpdate] = useState<AppUpdateInfo | null>(null);
  const [updateErr, setUpdateErr] = useState('');
  const [checkingUpdate, setCheckingUpdate] = useState(false);

  const [gw, setGw] = useState<GatewayStatus | null>(null);
  const [vault, setVault] = useState<VaultStatus | null>(null);
  const [gwErr, setGwErr] = useState('');
  const [cloudBusy, setCloudBusy] = useState(false);
  const [gwDraft, setGwDraft] = useState(settings.gatewayUrl);
  const [adminToken, setAdminToken] = useState('');
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const gwInputRef = useRef<HTMLInputElement | null>(null);
  const loadedGatewayRef = useRef<string | null>(null);

  const jumpToGatewayConfig = useCallback(() => {
    setTab('cloud');
    setAdvancedOpen(true);
    window.requestAnimationFrame(() => {
      window.setTimeout(() => {
        gwInputRef.current?.focus();
        gwInputRef.current?.select();
      }, 40);
    });
  }, []);

  useEffect(() => {
    setGwDraft(settings.gatewayUrl);
  }, [settings.gatewayUrl]);

  // 二次确认防误删超时自动复原
  useEffect(() => {
    if (!confirmRemove) return;
    const t = window.setTimeout(() => setConfirmRemove(false), 4500);
    return () => window.clearTimeout(t);
  }, [confirmRemove]);

  const loadModelsTab = useCallback(
    async (silent = true) => {
      setManifestErr('');
      const [manRes, sysRes, engRes] = await Promise.allSettled([
        fetchModelManifest(settings.gatewayUrl),
        getSystemInfo(),
        getLocalEngineStatus(),
      ]);
      if (manRes.status === 'fulfilled') {
        setManifest(manRes.value);
      } else {
        setManifestErr(manRes.reason instanceof Error ? manRes.reason.message : '获取模型清单失败');
      }
      if (sysRes.status === 'fulfilled') {
        setLocalSysInfo(sysRes.value);
        onSystemInfoChange(sysRes.value);
      }
      if (engRes.status === 'fulfilled') onEngineChange(engRes.value);
      if (!silent && manRes.status === 'fulfilled') {
        onNotify('模型清单与运行环境已刷新', 'success');
      }
    },
    [onEngineChange, onNotify, onSystemInfoChange, settings.gatewayUrl]
  );

  const loadCloudTab = useCallback(
    async (silent = true) => {
      setCheckingUpdate(true);
      setUpdateErr('');
      setGwErr('');
      const [updRes, gwRes, vaultRes] = await Promise.allSettled([
        fetchAppUpdate(settings.gatewayUrl),
        checkGatewayStatus(settings.gatewayUrl),
        getVaultStatus(),
      ]);
      if (updRes.status === 'fulfilled') {
        setAppUpdate(updRes.value);
      } else {
        setUpdateErr(updRes.reason instanceof Error ? updRes.reason.message : '检查客户端更新失败');
      }
      if (gwRes.status === 'fulfilled') {
        setGw(gwRes.value);
      } else {
        setGw(null);
        setGwErr(gwRes.reason instanceof Error ? gwRes.reason.message : '无法连接中转服务器');
      }
      if (vaultRes.status === 'fulfilled') {
        setVault(vaultRes.value);
      }
      setCheckingUpdate(false);
      if (!silent && gwRes.status === 'fulfilled') {
        onNotify(`云端状态已同步 (${gwRes.value.pingMs}ms)`, 'success');
      }
    },
    [onNotify, settings.gatewayUrl]
  );

  useEffect(() => {
    if (!active) return;
    if (loadedGatewayRef.current === settings.gatewayUrl && manifest) return;
    loadedGatewayRef.current = settings.gatewayUrl;
    void loadModelsTab(true);
    void loadCloudTab(true);
  }, [active, settings.gatewayUrl, manifest, loadModelsTab, loadCloudTab]);

  // 位于模型页且窗口可见时，每 3 秒并发刷新实时硬件信息与 llama-server 内存/推理设备占用
  useEffect(() => {
    if (!active || tab !== 'models') return;
    let disposed = false;
    const pollLive = async (force = false) => {
      if ((!force && document.hidden) || livePollLockRef.current) return;
      livePollLockRef.current = true;
      try {
        const [sysRes, engRes] = await Promise.allSettled([getSystemInfo(), getLocalEngineStatus()]);
        if (disposed) return;
        if (sysRes.status === 'fulfilled') {
          setLocalSysInfo(sysRes.value);
          onSystemInfoChange(sysRes.value);
        }
        if (engRes.status === 'fulfilled') {
          onEngineChange(engRes.value);
        }
      } finally {
        livePollLockRef.current = false;
      }
    };
    void pollLive(true);
    const timer = window.setInterval(() => void pollLive(false), 3000);
    const onVisibility = () => {
      if (!document.hidden) void pollLive(true);
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      disposed = true;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [active, tab, onEngineChange, onSystemInfoChange]);

  const handleRefreshAll = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      if (tab === 'models') {
        await loadModelsTab(false);
      } else {
        await loadCloudTab(false);
      }
    } finally {
      window.setTimeout(() => setRefreshing(false), 320);
    }
  };

  const guardEngineOp = async (fn: () => Promise<void>) => {
    if (engineBusy || opBusy) return;
    setOpBusy(true);
    try {
      await fn();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '操作失败', 'warn');
    } finally {
      setOpBusy(false);
    }
  };

  const handleBench = () =>
    guardEngineOp(async () => {
      const next = await benchLocalEngine();
      onEngineChange(next);
      onNotify(`测速完成：P50 ${next.p50Ms}ms / P90 ${next.p90Ms}ms`, 'success');
    });

  const handleRestart = () =>
    guardEngineOp(async () => {
      const next = await restartLocalEngine();
      onEngineChange(next);
      onNotify('本机推理引擎已重启', 'success');
    });

  const handleComputeModeChange = (mode: ComputeMode) =>
    guardEngineOp(async () => {
      const next = await setLocalEngineComputeMode(mode, engine?.idleUnloadMinutes ?? 0);
      onEngineChange(next);
      const labelMap: Record<ComputeMode, string> = {
        gpu: '全速独显 (-ngl 99)',
        balanced: '均衡保帧 (4B 半层卸载 ~1.6GB 显存)',
        igpu: '核显零独显 (Vulkan 核显 / 无核显自动回退 CPU)',
        cpu: '纯 CPU 零显存 (-ngl 0)',
      };
      onNotify(
        next.running
          ? `已切换为「${labelMap[mode]}」并重启引擎`
          : `已保存运行方案：「${labelMap[mode]}」`,
        'success'
      );
    });

  const handleIdleUnloadChange = (minsStr: string) => {
    const mins = Number.parseInt(minsStr, 10) || 0;
    const currentMode: ComputeMode =
      engine?.computeMode === 'balanced' ||
      engine?.computeMode === 'igpu' ||
      engine?.computeMode === 'cpu'
        ? engine.computeMode
        : 'gpu';
    void guardEngineOp(async () => {
      const next = await setLocalEngineComputeMode(currentMode, mins);
      onEngineChange(next);
      onNotify(
        mins > 0
          ? `已开启空闲 ${mins} 分钟自动释放显存（收到新翻译自动热唤醒）`
          : '已关闭空闲自动释放，模型将保持常驻',
        'success'
      );
    });
  };

  const handleSelectModel = (item: ModelReleaseItem) =>
    guardEngineOp(async () => {
      const next = await selectLocalModel(item.filename || item.id);
      onEngineChange(next);
      onNotify(
        next.running
          ? `已切换至 ${item.name} 并重启本地引擎`
          : `已切换默认本地模型为 ${item.name}`,
        'success'
      );
    });

  const handleRemove = (targetFilename?: string) => {
    if (!targetFilename && !confirmRemove) {
      setConfirmRemove(true);
      return;
    }
    setConfirmRemove(false);
    void guardEngineOp(async () => {
      const next = await removeLocalModel(targetFilename);
      onEngineChange(next);
      onNotify(targetFilename ? `已卸载模型文件 ${targetFilename}` : '已卸载当前本机模型权重文件', 'info');
    });
  };

  const handleReconnect = async () => {
    if (cloudBusy) return;
    setCloudBusy(true);
    setGwErr('');
    try {
      const res = await reconnectGatewaySession(settings.gatewayUrl);
      setGw(res.status);
      setVault(res.vault);
      onNotify(`已刷新网关会话令牌 (${res.status.pingMs}ms)`, 'success');
    } catch (err) {
      const msg = err instanceof Error ? err.message : '重连失败';
      setGwErr(msg);
      onNotify(msg, 'warn');
    } finally {
      setCloudBusy(false);
    }
  };

  const handleAdmin = async (action: 'enable' | 'disable' | 'reload' | 'restart') => {
    if (cloudBusy) return;
    setCloudBusy(true);
    try {
      const next = await adminControlGateway(settings.gatewayUrl, adminToken, action);
      setGw(next);
      setGwErr('');
      const msg =
        action === 'enable'
          ? '云端翻译总开关已开启'
          : action === 'disable'
            ? '云端翻译已全局暂停'
            : action === 'reload'
              ? '网关配置已热重载'
              : '网关服务已完成重启';
      onNotify(msg, 'success');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '管理员操作失败', 'warn');
    } finally {
      setCloudBusy(false);
    }
  };

  const applyGatewayUrl = (url: string) => {
    const clean = normalizeGatewayUrl(url);
    onUpdateSettings({ gatewayUrl: clean });
    setGwDraft(clean);
    loadedGatewayRef.current = null;
    onNotify(`已切换网关节点：${clean}`, 'info');
    if (active) {
      void loadModelsTab(true);
      void loadCloudTab(true);
    }
  };

  const busy = engineBusy || opBusy;
  const isDeploying =
    deploy.stage === 'checking' ||
    deploy.stage === 'downloading' ||
    deploy.stage === 'verifying' ||
    deploy.stage === 'starting';

  const catalogModels: ModelReleaseItem[] =
    manifest?.models && manifest.models.length > 0 ? manifest.models : FALLBACK_MODELS;

  const installedSet = new Set(
    (engine?.installedModels || []).map((f) => f.toLowerCase())
  );
  if (engine?.installed && engine.modelPath) {
    const base = engine.modelPath.split(/[\\/]/).pop();
    if (base) installedSet.add(base.toLowerCase());
  }

  const activeFilename = (engine?.modelPath || '').split(/[\\/]/).pop()?.toLowerCase() || '';
  const activeModelItem: ModelReleaseItem =
    catalogModels.find(
      (m) =>
        (activeFilename && m.filename.toLowerCase() === activeFilename) ||
        (engine?.activeModelId && m.id.toLowerCase() === engine.activeModelId.toLowerCase())
    ) ?? catalogModels[0];

  const is4bActive =
    engine?.modelFamily === 'translategemma' ||
    /tg4b|4b|v6|28l/i.test(activeModelItem.id) ||
    /4b|28l/i.test(activeModelItem.params);
  const activeVendorMeta = resolveModelVendor(activeModelItem);

  const shaPrefix = activeModelItem.sha256 ? activeModelItem.sha256.slice(0, 16) : '';
  const stepIdx = stepIndexForStage(deploy.stage);
  const dlMb = deploy.downloadedBytes ? (deploy.downloadedBytes / 1048576).toFixed(1) : '0.0';
  const totMb = deploy.totalBytes ? (deploy.totalBytes / 1048576).toFixed(1) : '0.0';
  const speedMb = deploy.speedBps ? (deploy.speedBps / 1048576).toFixed(1) : '0.0';

  const engineStatusBadge = isDeploying
    ? { cls: 'tag-warn', ring: 'is-warn', text: `部署中 ${deploy.percent}%` }
    : engine?.running
      ? { cls: 'tag-ok', ring: 'is-ok', text: '引擎运行中' }
      : engine?.installed
        ? { cls: '', ring: 'is-idle', text: '已安装 · 待命' }
        : engine && engine.engineAvailable === false
          ? { cls: 'tag-warn', ring: 'is-warn', text: '缺少推理引擎' }
          : { cls: '', ring: 'is-idle', text: '未安装' };

  const prefs = settings.translatePrefs;
  const isPlaceholderGw = isPlaceholderGatewayUrl(settings.gatewayUrl);
  const hostLabel = isPlaceholderGw
    ? '未配置云端节点'
    : `节点 ${normalizeGatewayUrl(settings.gatewayUrl).replace(/^https?:\/\//, '')}`;
  const subTabs: Array<{ value: SubTab; label: string }> = [
    { value: 'models', label: t('mu.tabModels') },
    { value: 'cloud', label: t('mu.tabCloud') },
  ];
  const computeMode: ComputeMode =
    engine?.computeMode === 'balanced' ||
    engine?.computeMode === 'igpu' ||
    engine?.computeMode === 'cpu'
      ? engine.computeMode
      : 'gpu';
  const idleUnloadValue = String(engine?.idleUnloadMinutes ?? 0);
  const activeDev = engine?.activeDevice || computeMode;
  const activeDeviceLabel = engine?.running
    ? activeDev === 'cpu'
      ? t('mu.deviceActiveCpu')
      : activeDev === 'igpu'
        ? t('mu.deviceActiveIgpu')
        : activeDev === 'balanced'
          ? t('mu.deviceActiveBalanced')
          : t('mu.deviceActiveGpu')
    : t('mu.deviceIdle');

  return (
    <div class="page page-scroll mu-page">
      <header class="page-head mu-head">
        <div>
          <h1>{t('mu.title')}</h1>
          <p>{t('mu.subtitle')}</p>
        </div>
        <div class="mu-head-actions">
          <Segmented label={t('mu.title')} value={tab} onChange={setTab} options={subTabs} />
          <button
            type="button"
            class={`btn btn-ghost mu-refresh-btn ${refreshing ? 'is-spinning' : ''}`}
            disabled={refreshing}
            title={t('mu.refresh')}
            onClick={handleRefreshAll}
          >
            <Icon name="refresh" size={15} />
            {t('mu.refresh')}
          </button>
        </div>
      </header>

      {tab === 'models' ? (
        <div class="mu-panel" key="tab-models">
          {/* 顶部：当前激活模型总览 + 核心控制栏 */}
          <section class="card mu-hero mu-stagger" style="--stagger-i:0">
            <div class="mu-hero-top">
              <div class="mu-hero-title">
                <div class={`mu-hero-icon is-vendor-${activeVendorMeta.vendor}`}>
                  <ModelVendorGlyph vendor={activeVendorMeta.vendor} size={24} />
                </div>
                <div>
                  <div class="mu-title-row">
                    <h2>{activeModelItem.name}</h2>
                    <span class="badge">{activeModelItem.version}</span>
                    <span class={`mu-vendor-pill is-${activeVendorMeta.vendor}`}>
                      {activeVendorMeta.brandCn} 基座
                    </span>
                    {is4bActive ? (
                      <span class="tag tag-ok">上下文增强</span>
                    ) : (
                      <span class="tag tag-ok">轻量全兼容</span>
                    )}
                    {(engine?.idleUnloadMinutes ?? 0) > 0 && (
                      <span class="tag">空闲 {engine?.idleUnloadMinutes}m 释放显存</span>
                    )}
                  </div>
                  <p class="muted">
                    {activeModelItem.notes || '针对 Rust 通讯微调的离线翻译模型'}
                  </p>
                </div>
              </div>

              <span class={`tag mu-status-pill ${engineStatusBadge.cls}`}>
                <span class={`status-ring ${engineStatusBadge.ring}`} aria-hidden="true" />
                {engineStatusBadge.text}
              </span>
            </div>

            <div class="mu-metrics-strip">
              <div class="mu-spec-cell">
                <span>量化 / 参数</span>
                <b>
                  {activeModelItem.quant} · {activeModelItem.params}
                </b>
              </div>
              <div class="mu-spec-cell">
                <span>权重体积</span>
                <b>{formatBytesGb(activeModelItem.bytes || engine?.modelSizeBytes)}</b>
              </div>
              <div class="mu-spec-cell">
                <span>实时推理状态</span>
                <b>{activeDeviceLabel}</b>
              </div>
              <div class="mu-spec-cell">
                <span>延迟 / 内存</span>
                <b class="mono-num">
                  {engine?.running
                    ? `${engine.p50Ms > 0 ? `${engine.p50Ms}ms` : '待测速'} · ${engine.rssMb ? `${engine.rssMb} MB` : '运行中'}`
                    : engine?.installed
                      ? '已暂停 (0 MB)'
                      : '待部署'}
                </b>
              </div>
            </div>

            {/* 实时部署与校验进度区 */}
            {deploy.stage !== 'idle' && (
              <div class="mu-deploy-box">
                <div class="mu-steps" aria-label="部署阶段">
                  {DEPLOY_STEPS.map((st, idx) => {
                    const done = stepIdx > idx || deploy.stage === 'ready';
                    const active = stepIdx === idx && deploy.stage !== 'error';
                    return (
                      <div key={st.key} class={`mu-step ${done ? 'is-done' : active ? 'is-active' : ''}`}>
                        <span class="mu-step-dot">{done ? <Icon name="check" size={11} /> : idx + 1}</span>
                        <span>{st.label}</span>
                      </div>
                    );
                  })}
                </div>

                <div class="progress">
                  <div class="progress-track mu-progress-track">
                    <span
                      class={`mu-progress-fill ${isDeploying ? 'is-shimmer' : deploy.stage === 'error' ? 'is-error' : ''}`}
                      style={`width:${deploy.percent}%`}
                    />
                  </div>
                  <span class="progress-text mono-num">{deploy.percent}%</span>
                </div>

                <div class="deploy-meta">
                  <span class={deploy.stage === 'error' ? 'engine-off' : 'muted'}>
                    {deploy.detail || '准备中…'}
                    {deploy.stage === 'downloading' && deploy.totalBytes
                      ? deploy.detail?.includes('MB')
                        ? ` · ${speedMb} MB/s`
                        : ` · ${dlMb} / ${totMb} MB · ${speedMb} MB/s`
                      : ''}
                  </span>
                  {isDeploying && (
                    <button type="button" class="btn btn-ghost btn-sm" onClick={onCancelLocalDeploy}>
                      取消下载（保留断点）
                    </button>
                  )}
                  {deploy.stage === 'error' && (
                    <button type="button" class="btn btn-ghost btn-sm" onClick={jumpToGatewayConfig}>
                      去配置节点
                    </button>
                  )}
                </div>
              </div>
            )}

            {/* 全套本机引擎控制按钮 */}
            <div class="mu-controls">
              {engine?.installed ? (
                <button
                  type="button"
                  class={`btn ${engine.running ? 'btn-ghost' : 'btn-primary'}`}
                  disabled={busy || engine.engineAvailable === false}
                  onClick={onToggleLocalEngine}
                >
                  <Icon name="power" size={15} />
                  {engine.running ? t('mu.stopEngine') : t('mu.startEngine')}
                </button>
              ) : (
                <button
                  type="button"
                  class="btn btn-primary"
                  disabled={busy}
                  onClick={() => void onDeployLocal(activeModelItem.id)}
                >
                  <Icon name="download" size={15} />
                  {isDeploying ? t('mu.deployingBtn') : t('mu.deployBtn')}
                </button>
              )}

              {engine?.installed && (
                <>
                  <button
                    type="button"
                    class="btn btn-ghost"
                    disabled={busy || engine.engineAvailable === false}
                    onClick={handleBench}
                  >
                    <Icon name="gauge" size={15} />
                    {t('mu.benchBtn')}
                  </button>

                  <button
                    type="button"
                    class="btn btn-ghost"
                    disabled={busy || engine.engineAvailable === false}
                    onClick={handleRestart}
                  >
                    <Icon name="refresh" size={15} />
                    {t('mu.restartBtn')}
                  </button>

                  <button
                    type="button"
                    class="btn btn-ghost"
                    disabled={busy}
                    onClick={() => void onDeployLocal(activeModelItem.id)}
                  >
                    <Icon name="check" size={15} />
                    {isDeploying ? t('mu.deployingBtn') : t('mu.reverifyBtn')}
                  </button>

                  <div class="mu-remove-group">
                    <button
                      type="button"
                      class={`btn ${confirmRemove ? 'btn-danger-solid' : 'btn-text-danger'}`}
                      disabled={busy}
                      onClick={() => handleRemove()}
                    >
                      <Icon name="trash" size={15} />
                      {confirmRemove ? t('mu.removeConfirm') : t('mu.removeBtn')}
                    </button>
                    {confirmRemove && (
                      <button type="button" class="link-btn" onClick={() => setConfirmRemove(false)}>
                        {t('close.cancel')}
                      </button>
                    )}
                  </div>
                </>
              )}
            </div>
          </section>

          {/* 中部：模型库横向双列展示（清晰对比 + 一键下载/切换） */}
          <section class="card mu-card mu-stagger" style="--stagger-i:1">
            <header class="card-head">
              <h3 class="head-with-icon">
                <Icon name="layers" size={16} />
                {t('mu.roadmapTitle')}
              </h3>
              <span class="muted">{hostLabel}</span>
            </header>

            {manifestErr && (
              <div class="mu-inline-warn">
                <span>
                  {isPlaceholderGw
                    ? '当前未配置云端节点，暂显示内置模型列表'
                    : `无法读取远程清单（${manifestErr}）`}
                </span>
                <div class="row-actions">
                  {isPlaceholderGw ? (
                    <button type="button" class="link-btn" onClick={jumpToGatewayConfig}>
                      去配置节点
                    </button>
                  ) : (
                    <>
                      <button type="button" class="link-btn" onClick={() => loadModelsTab(false)}>
                        重试
                      </button>
                      <button type="button" class="link-btn" onClick={jumpToGatewayConfig}>
                        修改节点
                      </button>
                    </>
                  )}
                </div>
              </div>
            )}

            <div class="mu-model-grid">
              {catalogModels.map((item) => {
                const isInstalled = installedSet.has(item.filename.toLowerCase());
                const isCurrent =
                  isInstalled &&
                  ((activeFilename && activeFilename === item.filename.toLowerCase()) ||
                    (engine?.activeModelId && engine.activeModelId.toLowerCase() === item.id.toLowerCase()));
                const vendorMeta = resolveModelVendor(item);
                return (
                  <article
                    key={item.id}
                    class={`mu-model-tile is-vendor-${vendorMeta.vendor} ${isCurrent ? 'is-current' : isInstalled ? 'is-installed' : ''}`}
                  >
                    <div class="mu-model-tile-head">
                      <div class="mu-title-row">
                        <b>{item.name}</b>
                        <span class="badge">{item.version}</span>
                      </div>
                      <div class="mu-model-badges">
                        {item.recommended && <span class="tag tag-ok">推荐</span>}
                        {!item.recommended && /v6-pro|tg4b|v4/i.test(item.id) && (
                          <span class="tag tag-ok">高质量</span>
                        )}
                        {isCurrent && (
                          <span class="tag tag-ok">
                            <Icon name="check" size={11} />
                            当前使用
                          </span>
                        )}
                      </div>
                    </div>

                    {/* 居中 3D 动态全息模型展示舞台（支持悬停倾斜与拖拽旋转） */}
                    <ModelCoreStage
                      vendorMeta={vendorMeta}
                      paramsLabel={`${item.params} · ${item.quant}`}
                      isCurrent={Boolean(isCurrent)}
                      isRunning={Boolean(engine?.running)}
                      pageActive={active && tab === 'models'}
                    />

                    {item.notes && <p class="mu-model-desc">{item.notes}</p>}

                    <div class="mu-model-meta mono-num">
                      <span>{item.params}</span>
                      <span>{item.quant}</span>
                      <span>{formatBytesGb(item.bytes)}</span>
                      <span>{item.languages.join(' / ')}</span>
                    </div>

                    <div class="mu-model-foot">
                      <span class="muted mono-num" title={item.sha256 || ''}>
                        {item.sha256 ? `SHA ${item.sha256.slice(0, 10)}…` : '待校验'}
                      </span>
                      <div class="mu-release-actions">
                        {isCurrent ? (
                          <span class="muted" style="font-size:12px">已激活运行配置</span>
                        ) : isInstalled ? (
                          <>
                            <button
                              type="button"
                              class="btn btn-sm btn-primary"
                              disabled={busy}
                              onClick={() => void handleSelectModel(item)}
                            >
                              <Icon name="zap" size={13} />
                              一键切换
                            </button>
                            <button
                              type="button"
                              class="btn btn-sm btn-ghost"
                              title={`卸载 ${item.filename}`}
                              disabled={busy}
                              onClick={() => handleRemove(item.filename)}
                            >
                              <Icon name="trash" size={13} />
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            class="btn btn-sm btn-primary"
                            disabled={busy}
                            onClick={() => void onDeployLocal(item.id)}
                          >
                            <Icon name="download" size={13} />
                            下载并部署
                          </button>
                        )}
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
          </section>

          {/* 下部：均衡双栏 — 左侧显存运行方案 + 右侧本机硬件实时监测 */}
          <div class="grid-2 mu-grid-2">
            <section class="card mu-card mu-stagger" style="--stagger-i:2">
              <header class="card-head">
                <h3 class="head-with-icon">
                  <Icon name="cpu" size={16} />
                  {t('mu.runtimeTitle')}
                </h3>
                <span class="muted">上下文 512</span>
              </header>

              <div class="mu-profile-grid" role="radiogroup" aria-label={t('mu.computeModeLabel')}>
                {COMPUTE_PROFILES.map((prof) => {
                  const selected = computeMode === prof.value;
                  return (
                    <button
                      key={prof.value}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      disabled={busy}
                      class={`mu-profile-card ${selected ? 'is-selected' : ''}`}
                      onClick={() => void handleComputeModeChange(prof.value)}
                    >
                      <div class="mu-profile-head">
                        <b>{t(prof.titleKey)}</b>
                        {prof.badge && <span class="tag tag-ok">{prof.badge}</span>}
                      </div>
                      <span class="mu-profile-vram mono-num">
                        {is4bActive ? prof.vramHint4b : prof.vramHint18b}
                      </span>
                      <small>{prof.desc}</small>
                    </button>
                  );
                })}
              </div>

              <div class="mu-idle-box">
                <div class="mu-idle-row">
                  <div>
                    <span class="pref-label">{t('mu.idleUnloadLabel')}</span>
                  </div>
                  <Segmented
                    size="sm"
                    label={t('mu.idleUnloadLabel')}
                    disabled={busy}
                    value={idleUnloadValue}
                    onChange={handleIdleUnloadChange}
                    options={IDLE_UNLOAD_OPTIONS}
                  />
                </div>
              </div>
            </section>

            <section class="card mu-card mu-stagger" style="--stagger-i:3">
              <header class="card-head">
                <h3 class="head-with-icon">
                  <Icon name="activity" size={16} />
                  硬件状态
                </h3>
                <span class={`tag ${engine?.engineAvailable === false ? 'tag-warn' : 'tag-ok'}`}>
                  {engine?.engineAvailable === false ? '引擎缺失' : 'llama-server 就绪'}
                </span>
              </header>

              {engine?.engineAvailable === false && (
                <div class="mu-alert-box">
                  <Icon name="alert" size={16} />
                  <div class="mu-alert-copy">
                    <b>未检测到 llama-server.exe</b>
                    <p>
                      在「设置」中配置推理引擎
                    </p>
                  </div>
                  {onOpenEnvSetup && (
                    <button type="button" class="btn btn-primary btn-sm" onClick={onOpenEnvSetup}>
                      {envBusy ? <span class="spinner" /> : <Icon name="gear" size={13} />}
                      {envBusy ? `配置中 ${envSetup?.percent ?? 0}%` : '打开设置配置'}
                    </button>
                  )}
                </div>
              )}

              <div class="mu-summary-bar">
                <div>
                  <span>运行设备</span>
                  <b>{activeDeviceLabel}</b>
                </div>
                <div>
                  <span>内存占用</span>
                  <b class="mono-num">
                    {engine?.running
                      ? engine.rssMb > 0
                        ? `${(engine.rssMb / 1024).toFixed(2)} GB`
                        : '运行中'
                      : '0 MB'}
                  </b>
                </div>
                <div>
                  <span>推理延迟</span>
                  <b class="mono-num">
                    {engine && engine.p50Ms > 0 ? `P50 ${engine.p50Ms}ms` : '未测速'}
                  </b>
                </div>
              </div>

              <details class="apple-disclosure">
                <summary>
                  <Icon name="chevron" size={14} />
                  <span>详细信息</span>
                  <span class="apple-disclosure-meta mono-num">127.0.0.1:{engine?.port ?? 18080}</span>
                </summary>
                <div class="apple-disclosure-body">
                  <div class="mu-kv-list">
                    <div class="mu-kv-row">
                      <span>推理服务监听</span>
                      <code class="mono-num">127.0.0.1:{engine?.port ?? 18080}</code>
                    </div>
                    <div class="mu-kv-row">
                      <span>SHA-256 摘要</span>
                      <code class="mono-num" title={activeModelItem.sha256 || '待从网关拉取'}>
                        {shaPrefix ? `${shaPrefix}…` : manifestErr ? '清单未拉取' : '获取中…'}
                      </code>
                    </div>
                    <div class="mu-kv-row">
                      <span>模型文件路径</span>
                      <code title={engine?.modelPath}>{engine?.modelPath || '%LOCALAPPDATA%\\ScrapBox\\models\\scrapbox-mt-v3-q5_k_m.gguf'}</code>
                    </div>
                    {sysInfo && (
                      <>
                        <div class="mu-kv-row">
                          <span>{t('mu.cpuLabel')}</span>
                          <b>
                            {sysInfo.cpuThreads > 0
                              ? `${sysInfo.cpuModel} (${sysInfo.cpuThreads}T · ${sysInfo.avx2Supported ? 'AVX2' : '标准'})`
                              : sysInfo.cpuModel || '未获取'}
                          </b>
                        </div>
                        <div class="mu-kv-row">
                          <span>{t('mu.gpuRamLabel')}</span>
                          <b>
                            {sysInfo.totalRamMb > 0
                              ? `${sysInfo.gpuName || '未识别'} · ${(sysInfo.availableRamMb / 1024).toFixed(1)} / ${(sysInfo.totalRamMb / 1024).toFixed(0)} GB`
                              : sysInfo.gpuName || '未获取'}
                          </b>
                        </div>
                      </>
                    )}
                  </div>

                  {ROADMAP_ITEMS.length > 0 && (
                    <div class="mu-roadmap-inline">
                      <span class="mu-roadmap-pill">
                        <Icon name="sparkles" size={12} />
                        {ROADMAP_ITEMS[0].version} · {ROADMAP_ITEMS[0].badge}
                      </span>
                      <span class="muted">{ROADMAP_ITEMS[0].title}</span>
                    </div>
                  )}
                </div>
              </details>
            </section>
          </div>
        </div>
      ) : (
        <div class="mu-panel" key="tab-cloud">
          <div class="grid-2 mu-grid-2">
            {/* 客户端云端升级检查卡 */}
            <section class="card mu-card mu-stagger" style="--stagger-i:0">
              <header class="card-head">
                <h3 class="head-with-icon">
                  <Icon name="cloud" size={16} />
                  {t('mu.appUpdateTitle')}
                </h3>
                {checkingUpdate ? (
                  <span class="tag">检查中…</span>
                ) : updateErr ? (
                  <span class="tag tag-warn">检查失败</span>
                ) : appUpdate?.hasUpdate ? (
                  <span class="badge">发现新版本 v{appUpdate.latestVersion}</span>
                ) : appUpdate ? (
                  <span class="tag tag-ok">当前已是最新版本</span>
                ) : null}
              </header>

              <div class="mu-version-compare">
                <div class="mu-ver-box">
                  <span>当前安装版本</span>
                  <b class="mono-num">v{APP_VERSION}</b>
                </div>
                <Icon name="send" size={16} class="mu-ver-arrow" />
                <div class="mu-ver-box">
                  <span>云端最新版本</span>
                  <b class="mono-num">
                    {appUpdate ? `v${appUpdate.latestVersion}` : checkingUpdate ? '获取中…' : '—'}
                  </b>
                </div>
                <div class="mu-ver-box">
                  <span>发布日期</span>
                  <b class="mono-num">{appUpdate?.releasedAt || '—'}</b>
                </div>
              </div>

              {updateErr ? (
                <p class="engine-off">{updateErr}</p>
              ) : appUpdate ? (
                <div class="mu-notes-box">
                  <span class="muted">更新说明</span>
                  <p>{appUpdate.notes || '暂无更新说明'}</p>
                </div>
              ) : null}

              <div class="tr-card-footer">
                <div class="row-actions">
                  <button
                    type="button"
                    class="btn btn-ghost"
                    disabled={checkingUpdate}
                    onClick={() => loadCloudTab(false)}
                  >
                    <Icon name="refresh" size={15} />
                    {checkingUpdate ? '正在检查…' : '一键检查更新'}
                  </button>
                  {appUpdate?.hasUpdate && appUpdate.url && (
                    <a
                      href={appUpdate.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      class="btn btn-primary mu-ext-link"
                    >
                      <Icon name="external" size={15} />
                      前往下载更新
                    </a>
                  )}
                </div>
              </div>
            </section>

            {/* 云端网关健康与能力看板 */}
            <section class="card mu-card mu-stagger" style="--stagger-i:1">
              <header class="card-head">
                <h3 class="head-with-icon">
                  <Icon name="server" size={16} />
                  {t('mu.gatewayTitle')}
                </h3>
                <span class={`tag ${gwErr ? 'tag-warn' : gw?.cloudAvailable ? 'tag-ok' : gw ? 'tag-warn' : ''}`}>
                  {gwErr ? '离线' : gw?.cloudAvailable ? `在线 · ${gw.pingMs}ms` : gw ? gatewayReasonText(gw.cloudReason) : '检测中…'}
                </span>
              </header>

              <div class="mu-spec-grid mu-spec-2">
                <div class="mu-spec-cell">
                  <span>网关地址</span>
                  <b class="mono-num" title={normalizeGatewayUrl(settings.gatewayUrl)}>{hostLabel}</b>
                </div>
                <div class="mu-spec-cell">
                  <span>Ping 延迟 / 版本</span>
                  <b class="mono-num">{gw ? `${gw.pingMs} ms · v${gw.version}` : '—'}</b>
                </div>
                <div class="mu-spec-cell">
                  <span>云端模型</span>
                  <b>{gw?.model || 'deepseek-chat'}</b>
                </div>
                <div class="mu-spec-cell">
                  <span>网关运行时长</span>
                  <b>{gw ? formatUptime(gw.uptimeSec) : '—'}</b>
                </div>
                <div class="mu-spec-cell">
                  <span>Steam API 状态</span>
                  <b>{gw ? (gw.steamApiConfigured ? '已配置' : '未配置') : '—'}</b>
                </div>
                <div class="mu-spec-cell">
                  <span>今日额度日期 / 会话</span>
                  <b class="mono-num">
                    {gw?.budgetDay || '—'} · {vault?.hasGatewayToken ? '令牌有效' : '待激活'}
                  </b>
                </div>
              </div>

              <label class="toggle-row mu-cloud-toggle">
                <div>
                  <span>云端翻译</span>
                  <small>关闭后仅使用本机模型，聊天内容不会发送到网关</small>
                </div>
                <input
                  type="checkbox"
                  class="switch"
                  checked={prefs.cloudEnabled}
                  onChange={(e) => {
                    const next = (e.target as HTMLInputElement).checked;
                    onUpdateSettings({ translatePrefs: { ...prefs, cloudEnabled: next } });
                    onNotify(next ? '已开启云端翻译协同' : '已关闭云端翻译，仅用本机', next ? 'success' : 'info');
                  }}
                />
              </label>

              {gwErr && <p class="engine-off">{gwErr}</p>}

              <div class="tr-card-footer">
                <div class="row-actions">
                  <button type="button" class="btn btn-primary" disabled={cloudBusy} onClick={handleReconnect}>
                    <Icon name="refresh" size={15} />
                    重连并刷新网关会话令牌
                  </button>
                </div>
              </div>
            </section>
          </div>

          {/* 高级：网关地址配置与管理员云端热控 */}
          <details
            class="advanced mu-stagger"
            style="--stagger-i:2"
            open={advancedOpen}
            onToggle={(e) => setAdvancedOpen((e.currentTarget as HTMLDetailsElement).open)}
          >
            <summary>
              <Icon name="chevron" size={15} />
              高级
              <span class="muted" style="margin-left:auto">
                {gw?.adminConfigured ? '服务端已启用 ADMIN_TOKEN' : '自定义节点与服主控制'}
              </span>
            </summary>
            <div class="advanced-body">
              <div class="field-group">
                <h4>
                  <Icon name="globe" size={15} />
                  云端中转网关地址
                </h4>
                <p class="muted">用于模型清单、更新检查与云端翻译。</p>
                <div class="mu-gw-edit">
                  <input
                    ref={gwInputRef}
                    type="url"
                    class="input"
                    placeholder={DEFAULT_GATEWAY_URL}
                    value={gwDraft}
                    onInput={(e) => setGwDraft((e.target as HTMLInputElement).value)}
                  />
                  <button
                    type="button"
                    class="btn btn-primary"
                    onClick={() => applyGatewayUrl(gwDraft)}
                  >
                    应用节点
                  </button>
                  <button
                    type="button"
                    class="btn btn-ghost"
                    onClick={() => applyGatewayUrl(DEFAULT_GATEWAY_URL)}
                  >
                    恢复默认
                  </button>
                </div>
              </div>

              <div class="field-group">
                <h4>
                  <Icon name="lock" size={15} />
                  管理员云端热控
                </h4>
                <p class="muted">仅供服务端管理员使用。</p>
                <input
                  type="password"
                  class="input"
                  placeholder="输入服务器 ADMIN_TOKEN（仅当前页面会话使用）"
                  value={adminToken}
                  onInput={(e) => setAdminToken((e.target as HTMLInputElement).value)}
                />
                <div class="row-actions">
                  <button type="button" class="btn btn-ghost" disabled={cloudBusy} onClick={() => handleAdmin('enable')}>
                    开启云端
                  </button>
                  <button type="button" class="btn btn-ghost" disabled={cloudBusy} onClick={() => handleAdmin('disable')}>
                    暂停云端
                  </button>
                  <button type="button" class="btn btn-ghost" disabled={cloudBusy} onClick={() => handleAdmin('reload')}>
                    热重载配置
                  </button>
                  <button type="button" class="btn btn-text-danger" disabled={cloudBusy} onClick={() => handleAdmin('restart')}>
                    重启网关
                  </button>
                </div>
              </div>
            </div>
          </details>
        </div>
      )}
    </div>
  );
}
