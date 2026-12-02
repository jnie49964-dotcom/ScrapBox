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
  setLocalEngineComputeMode,
} from '../api';
import type { I18nKey } from '../i18n';
import { DEFAULT_GATEWAY_URL } from '../store';
import type {
  AppUpdateInfo,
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
  onDeployLocal: () => Promise<void>;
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

const ROADMAP_ITEMS = [
  {
    version: 'ScrapBox v1.1',
    badge: '后续训练规划',
    title: '俄语实战缩略语与长句对齐增强',
    desc: '针对东欧服高频俄语缩写、骂战俚语及多句连发场景扩充双语对齐语料，降低长句切分漏译率。',
  },
  {
    version: 'ScrapBox v2.0',
    badge: '后续训练规划',
    title: '更低端内存占用与语境记忆',
    desc: '探索更高压缩比量化与轻量对话上下文缓存，进一步压缩常驻内存并提升多轮团队报点连贯性。',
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
    void loadModelsTab(true);
    void loadCloudTab(true);
  }, [loadModelsTab, loadCloudTab]);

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

  const handleComputeModeChange = (mode: 'gpu' | 'cpu') =>
    guardEngineOp(async () => {
      const next = await setLocalEngineComputeMode(mode);
      onEngineChange(next);
      onNotify(
        mode === 'cpu'
          ? next.running
            ? '已切换为「仅 CPU」模式并重启引擎（0 显存占用）'
            : '已切换为「仅 CPU」推理模式（0 显存占用）'
          : next.running
            ? '已切换为「GPU 加速」模式并重启引擎'
            : '已切换为「GPU 加速」推理模式',
        'success'
      );
    });

  const handleRemove = () => {
    if (!confirmRemove) {
      setConfirmRemove(true);
      return;
    }
    setConfirmRemove(false);
    void guardEngineOp(async () => {
      const next = await removeLocalModel();
      onEngineChange(next);
      onNotify('已卸载本机模型权重文件', 'info');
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
    onNotify(`已切换网关节点：${clean}`, 'info');
  };

  const busy = engineBusy || opBusy;
  const isDeploying =
    deploy.stage === 'checking' ||
    deploy.stage === 'downloading' ||
    deploy.stage === 'verifying' ||
    deploy.stage === 'starting';

  const flagship: ModelReleaseItem = manifest?.models?.[0] ?? {
    id: 'scrapbox-mt-v3-q5_k_m',
    name: 'ScrapBox v1.0',
    version: 'v1.0',
    filename: 'scrapbox-mt-v3-q5_k_m.gguf',
    url: '',
    bytes: engine?.modelSizeBytes || 0,
    sha256: '',
    quant: 'Q5_K_M',
    params: '1.8B',
    languages: ['中文', 'English', 'Русский'],
    recommended: true,
    notes: '专为 Rust 游戏队伍与公屏聊天微调的三语离线翻译模型',
  };

  const shaPrefix = flagship.sha256 ? flagship.sha256.slice(0, 16) : '';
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
  const hostLabel = normalizeGatewayUrl(settings.gatewayUrl).replace(/^https?:\/\//, '');
  const subTabs: Array<{ value: SubTab; label: string }> = [
    { value: 'models', label: t('mu.tabModels') },
    { value: 'cloud', label: t('mu.tabCloud') },
  ];
  const computeMode: 'gpu' | 'cpu' = engine?.computeMode === 'cpu' ? 'cpu' : 'gpu';
  const activeDeviceLabel = engine?.running
    ? (engine.activeDevice || computeMode) === 'cpu'
      ? t('mu.deviceActiveCpu')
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
          {/* 旗舰模型卡：ScrapBox v1.0 */}
          <section class="card mu-hero mu-stagger" style="--stagger-i:0">
            <div class="mu-hero-top">
              <div class="mu-hero-title">
                <div class="mu-hero-icon">
                  <Icon name="package" size={22} />
                </div>
                <div>
                  <div class="mu-title-row">
                    <h2>{flagship.name}</h2>
                    <span class="badge">{flagship.version}</span>
                    {flagship.recommended && <span class="tag tag-ok">官方主推</span>}
                  </div>
                  <p class="muted">
                    {flagship.notes || '面向 Rust 战局通信微调的中英俄三语离线翻译核心，低占用高保真保留人名与坐标'}
                  </p>
                </div>
              </div>

              <span class={`tag mu-status-pill ${engineStatusBadge.cls}`}>
                <span class={`status-ring ${engineStatusBadge.ring}`} aria-hidden="true" />
                {engineStatusBadge.text}
              </span>
            </div>

            <div class="mu-spec-grid">
              <div class="mu-spec-cell">
                <span>量化规格</span>
                <b>{flagship.quant}</b>
              </div>
              <div class="mu-spec-cell">
                <span>参数量</span>
                <b>{flagship.params}</b>
              </div>
              <div class="mu-spec-cell">
                <span>支持语种</span>
                <b>中 / 英 / 俄</b>
              </div>
              <div class="mu-spec-cell">
                <span>权重体积</span>
                <b>{formatBytesGb(flagship.bytes || engine?.modelSizeBytes)}</b>
              </div>
              <div class="mu-spec-cell">
                <span>SHA-256 摘要</span>
                <b class="mono-num" title={flagship.sha256 || '待从网关拉取'}>
                  {shaPrefix ? `${shaPrefix}…` : manifestErr ? '清单未拉取' : '获取中…'}
                </b>
              </div>
              <div class="mu-spec-cell">
                <span>运行延迟 / 内存</span>
                <b>
                  {engine?.running
                    ? `${engine.p50Ms > 0 ? `P50 ${engine.p50Ms}ms` : '待测速'} · ${engine.rssMb ? `${engine.rssMb} MB` : '运行中'}`
                    : engine?.installed
                      ? '引擎已暂停'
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
                </div>
              </div>
            )}

            {/* 全套本机引擎控制按钮 */}
            <div class="mu-controls">
              <button
                type="button"
                class={`btn ${!engine?.installed ? 'btn-primary' : 'btn-ghost'}`}
                disabled={busy}
                onClick={onDeployLocal}
              >
                <Icon name={engine?.installed ? 'refresh' : 'download'} size={15} />
                {isDeploying ? t('mu.deployingBtn') : engine?.installed ? t('mu.reverifyBtn') : t('mu.deployBtn')}
              </button>

              {engine?.installed && (
                <>
                  <button
                    type="button"
                    class={`btn ${engine.running ? 'btn-ghost' : 'btn-primary'}`}
                    disabled={busy || engine.engineAvailable === false}
                    onClick={onToggleLocalEngine}
                  >
                    <Icon name="power" size={15} />
                    {engine.running ? t('mu.stopEngine') : t('mu.startEngine')}
                  </button>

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

                  <div class="mu-remove-group">
                    <button
                      type="button"
                      class={`btn ${confirmRemove ? 'btn-danger-solid' : 'btn-text-danger'}`}
                      disabled={busy}
                      onClick={handleRemove}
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

          <div class="grid-2 mu-grid-2">
            {/* 运行时与硬件环境卡 */}
            <section class="card mu-card mu-stagger" style="--stagger-i:1">
              <header class="card-head">
                <h3 class="head-with-icon">
                  <Icon name="cpu" size={16} />
                  {t('mu.runtimeTitle')}
                </h3>
                <span class={`tag ${engine?.engineAvailable === false ? 'tag-warn' : 'tag-ok'}`}>
                  {engine?.engineAvailable === false ? '引擎缺失' : 'llama-server 就绪'}
                </span>
              </header>

              <div class="pref-block">
                <span class="pref-label">{t('mu.computeModeLabel')}</span>
                <Segmented
                  size="sm"
                  label={t('mu.computeModeLabel')}
                  disabled={busy}
                  value={computeMode}
                  onChange={handleComputeModeChange}
                  options={[
                    { value: 'gpu', label: t('mu.deviceGpu') },
                    { value: 'cpu', label: t('mu.deviceCpu') },
                  ]}
                />
              </div>

              {engine?.engineAvailable === false && (
                <div class="mu-alert-box">
                  <Icon name="alert" size={16} />
                  <div class="mu-alert-copy">
                    <b>未检测到 llama-server.exe</b>
                    <p>
                      可点击右侧「一键配置环境」自动下载部署到 <code>%LOCALAPPDATA%\ScrapBox\engines\</code>
                    </p>
                  </div>
                  {onOpenEnvSetup && (
                    <button type="button" class="btn btn-primary btn-sm" onClick={onOpenEnvSetup}>
                      {envBusy ? <span class="spinner" /> : <Icon name="wrench" size={13} />}
                      {envBusy ? `配置中 ${envSetup?.percent ?? 0}%` : '一键配置环境'}
                    </button>
                  )}
                </div>
              )}

              <div class="mu-kv-list">
                <div class="mu-kv-row">
                  <span>{t('mu.activeDeviceLabel')}</span>
                  <b>{activeDeviceLabel}</b>
                </div>
                <div class="mu-kv-row">
                  <span>{t('mu.processRamLabel')}</span>
                  <b class="mono-num">
                    {engine?.running
                      ? engine.rssMb > 0
                        ? `${engine.rssMb} MB (${(engine.rssMb / 1024).toFixed(2)} GB)`
                        : '运行中'
                      : '0 MB (未启动)'}
                  </b>
                </div>
                <div class="mu-kv-row">
                  <span>推理服务监听</span>
                  <code class="mono-num">127.0.0.1:{engine?.port ?? 18080}</code>
                </div>
                <div class="mu-kv-row">
                  <span>模型文件路径</span>
                  <code title={engine?.modelPath}>{engine?.modelPath || '%LOCALAPPDATA%\\ScrapBox\\models\\scrapbox-mt-v3-q5_k_m.gguf'}</code>
                </div>
                <div class="mu-kv-row">
                  <span>延迟指标</span>
                  <b class="mono-num">
                    {engine && engine.p50Ms > 0 ? `P50 ${engine.p50Ms}ms · P90 ${engine.p90Ms}ms` : '尚未测速'}
                  </b>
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
            </section>

            {/* 模型版本线与后续训练路线 */}
            <section class="card mu-card mu-stagger" style="--stagger-i:2">
              <header class="card-head">
                <h3 class="head-with-icon">
                  <Icon name="layers" size={16} />
                  {t('mu.roadmapTitle')}
                </h3>
                <span class="muted">节点 {hostLabel}</span>
              </header>

              {manifestErr && (
                <div class="mu-inline-warn">
                  <span>无法读取远程清单（{manifestErr}）</span>
                  <button type="button" class="link-btn" onClick={() => loadModelsTab(false)}>
                    重试
                  </button>
                </div>
              )}

              <div class="mu-release-list">
                {(manifest?.models?.length ? manifest.models : [flagship]).map((item) => {
                  const isCurrent =
                    engine?.installed &&
                    (engine.modelPath.toLowerCase().includes(item.filename.toLowerCase()) ||
                      item.id === flagship.id);
                  return (
                    <div key={item.id} class="mu-release-item is-available">
                      <div class="mu-release-main">
                        <div class="mu-title-row">
                          <b>{item.name}</b>
                          <span class="badge">{item.version}</span>
                          <span class="tag">{item.quant}</span>
                          <span class="tag">{item.params}</span>
                        </div>
                        <p class="muted">
                          {item.languages.join(' / ')} · {formatBytesGb(item.bytes)}
                          {item.sha256 ? ` · SHA-256 ${item.sha256.slice(0, 12)}…` : ''}
                        </p>
                      </div>
                      <button
                        type="button"
                        class={`btn btn-sm ${isCurrent ? 'btn-ghost' : 'btn-primary'}`}
                        disabled={busy}
                        onClick={onDeployLocal}
                      >
                        <Icon name={isCurrent ? 'check' : 'download'} size={13} />
                        {isCurrent ? '已部署' : '部署此版本'}
                      </button>
                    </div>
                  );
                })}
              </div>

              <div class="mu-roadmap-head">
                <Icon name="sparkles" size={14} />
                <span>后续训练路线</span>
              </div>

              <div class="mu-roadmap-list">
                {ROADMAP_ITEMS.map((rm) => (
                  <div key={rm.version} class="mu-roadmap-item">
                    <div class="mu-title-row">
                      <b>{rm.version}</b>
                      <span class="tag">{rm.badge}</span>
                    </div>
                    <p class="mu-roadmap-title">{rm.title}</p>
                    <small class="muted">{rm.desc}</small>
                  </div>
                ))}
              </div>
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
                  <p>{appUpdate.notes || '当前版本包含无边框桌面体验与模型下载管理中心。'}</p>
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
                  <span>启用云端精译与高难句协同</span>
                  <small>关闭后将仅使用本地模型 ScrapBox v1.0，不向网关发送聊天内容</small>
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
          <details class="advanced mu-stagger" style="--stagger-i:2">
            <summary>
              <Icon name="chevron" size={15} />
              高级：网关地址配置与管理员云端热控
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
                <p class="muted">切换模型清单、客户端更新检查及云端精译请求的网关端点。</p>
                <div class="mu-gw-edit">
                  <input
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
                <p class="muted">仅服务端管理员使用，输入 ADMIN_TOKEN 可远程开关或重载云端网关。</p>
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
