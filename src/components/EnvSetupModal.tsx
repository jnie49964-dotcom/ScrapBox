import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
  checkGatewayStatus,
  clearRustPlusArchive,
  clearVault,
  connectRustPlus,
  getDesktopAppSettings,
  getLocalEngineStatus,
  getRustGameStatus,
  getRustPlusArchive,
  getRustPushStatus,
  getVaultStatus,
  normalizeGatewayUrl,
  openRustPlusArchiveDir,
  parseAndSaveRustCredentials,
  registerGateway,
  restartDesktopApp,
  retryRustPushListen,
  saveDesktopAppSettings,
  saveRustCredentials,
  setRustPushMode,
  setRustRelayMode,
} from '../api';
import { UI_LANG_OPTIONS, type I18nKey } from '../i18n';
import type {
  ArchiveRecordKind,
  CloseAction,
  DeployProgress,
  DesktopAppSettings,
  EnvSetupProgress,
  GameWatchStatus,
  GatewayStatus,
  LocalEngineStatus,
  PushListenStatus,
  RenderMode,
  RustPlusArchiveSummary,
  RustPlusState,
  Settings,
  UiLang,
  UiLangPref,
  VaultStatus,
} from '../types';
import { Icon } from './Icon';
import { Segmented } from './Segmented';

export type SettingsTab = 'general' | 'rustplus' | 'archive' | 'env';
type ArchiveFilter = 'all' | 'death' | 'respawn' | 'presence' | 'event' | 'chat';

interface EnvSetupModalProps {
  open: boolean;
  initialTab?: SettingsTab;
  gatewayUrl: string;
  settings: Settings;
  uiLang: UiLang;
  engine: LocalEngineStatus | null;
  deploy: DeployProgress;
  envSetup: EnvSetupProgress;
  envBusy: boolean;
  t: (key: I18nKey, vars?: Record<string, string | number>) => string;
  onClose: () => void;
  onChangeUiLang: (pref: UiLangPref) => void;
  onUpdateSettings: (patch: Partial<Settings>) => void;
  onRustPlusChange?: (next: RustPlusState) => void;
  onRunEnvSetup: () => Promise<void>;
  onEngineChange: (next: LocalEngineStatus) => void;
  onNotify: (msg: string, kind?: 'info' | 'success' | 'warn') => void;
}

const RENDER_MODES: Array<{
  value: RenderMode;
  title: string;
  badge?: string;
  desc: string;
}> = [
  {
    value: 'hybrid',
    title: '混合渲染',
    badge: '推荐',
    desc: '兼顾流畅与显存占用',
  },
  {
    value: 'cpu',
    title: '纯 CPU 渲染',
    badge: '0 显存',
    desc: '不占用显卡，游戏更稳定',
  },
  {
    value: 'gpu',
    title: '纯 GPU 加速',
    desc: '界面更流畅，适合高刷新率屏幕',
  },
];

const RENDER_MODE_LABEL: Record<RenderMode, string> = {
  hybrid: '混合渲染',
  cpu: '纯 CPU 渲染',
  gpu: '纯 GPU 加速',
};

const ARCHIVE_KIND_META: Record<ArchiveRecordKind, { label: string; tone: 'bad' | 'ok' | 'info' | 'warn' }> = {
  death: { label: '死亡', tone: 'bad' },
  respawn: { label: '重生', tone: 'ok' },
  online: { label: '上线', tone: 'ok' },
  offline: { label: '离线', tone: 'info' },
  event: { label: '事件', tone: 'warn' },
  chat: { label: '聊天', tone: 'info' },
  snapshot: { label: '服况', tone: 'info' },
};

function formatFileSize(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 KB';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1048576).toFixed(2)} MB`;
}

function formatRecordTime(ts: number): string {
  try {
    const d = new Date(ts);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  } catch {
    return '';
  }
}

export function EnvSetupModal({
  open,
  initialTab,
  gatewayUrl,
  settings,
  uiLang,
  engine,
  deploy,
  envSetup,
  envBusy,
  t,
  onClose,
  onChangeUiLang,
  onUpdateSettings,
  onRustPlusChange,
  onRunEnvSetup,
  onEngineChange,
  onNotify,
}: EnvSetupModalProps) {
  const [tab, setTab] = useState<SettingsTab>('general');
  const [gw, setGw] = useState<GatewayStatus | null>(null);
  const [gwErr, setGwErr] = useState('');
  const [push, setPush] = useState<PushListenStatus | null>(null);
  const [game, setGame] = useState<GameWatchStatus | null>(null);
  const [vault, setVault] = useState<VaultStatus | null>(null);
  const [checking, setChecking] = useState(false);

  const [rpBusy, setRpBusy] = useState(false);
  const [rawPaste, setRawPaste] = useState('');
  const [parseNote, setParseNote] = useState('');
  const [connMode, setConnMode] = useState<'relay' | 'direct'>('relay');
  const [creds, setCreds] = useState({
    steamId: '',
    playerToken: '',
    serverId: '',
    authToken: '',
    host: '',
    port: '28082',
    useProxy: true,
  });
  const dirtyCredsRef = useRef(false);
  const [gwDraft, setGwDraft] = useState(settings.gatewayUrl);
  const [inviteCode, setInviteCode] = useState('');

  const [appCfg, setAppCfg] = useState<DesktopAppSettings | null>(null);
  const [archive, setArchive] = useState<RustPlusArchiveSummary | null>(null);
  const [archiveDirDraft, setArchiveDirDraft] = useState('');
  const [archiveFilter, setArchiveFilter] = useState<ArchiveFilter>('all');
  const [savingAppCfg, setSavingAppCfg] = useState(false);
  const [confirmClearArchive, setConfirmClearArchive] = useState(false);

  useEffect(() => {
    setGwDraft(settings.gatewayUrl);
  }, [settings.gatewayUrl]);

  useEffect(() => {
    if (!vault || dirtyCredsRef.current) return;
    setConnMode(vault.host ? 'direct' : 'relay');
    setCreds((prev) => ({
      ...prev,
      host: vault.host || '',
      port: vault.port ? String(vault.port) : '28082',
      useProxy: vault.useProxy ?? true,
    }));
  }, [vault]);

  const inspectAll = useCallback(
    async (isCancelled?: () => boolean) => {
      setChecking(true);
      const [engRes, gwRes, pushRes, gameRes, cfgRes, arcRes, vaultRes] = await Promise.allSettled([
        getLocalEngineStatus(),
        checkGatewayStatus(gatewayUrl),
        getRustPushStatus(),
        getRustGameStatus(),
        getDesktopAppSettings(),
        getRustPlusArchive(),
        getVaultStatus(),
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
      if (cfgRes.status === 'fulfilled') {
        setAppCfg(cfgRes.value);
        setArchiveDirDraft(cfgRes.value.archiveDir || '');
      }
      if (arcRes.status === 'fulfilled') setArchive(arcRes.value);
      if (vaultRes.status === 'fulfilled') setVault(vaultRes.value);
      setChecking(false);
    },
    [gatewayUrl, onEngineChange]
  );

  // 打开弹窗时定位到请求分页，或自动落到运行环境体检
  useEffect(() => {
    if (!open) return;
    setConfirmClearArchive(false);
    dirtyCredsRef.current = false;
    if (initialTab && initialTab !== 'general') {
      setTab(initialTab);
    } else if (envBusy || engine?.engineAvailable === false) {
      setTab('env');
    } else {
      setTab(initialTab || 'general');
    }
    let cancelled = false;
    void inspectAll(() => cancelled);
    return () => {
      cancelled = true;
    };
  }, [open, initialTab, inspectAll]);

  // 独立监听 ESC 关闭弹窗
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  useEffect(() => {
    if (!confirmClearArchive) return;
    const timer = window.setTimeout(() => setConfirmClearArchive(false), 4500);
    return () => window.clearTimeout(timer);
  }, [confirmClearArchive]);

  const filteredRecords = useMemo(() => {
    const list = archive?.recent ?? [];
    if (archiveFilter === 'all') return list;
    if (archiveFilter === 'presence') return list.filter((r) => r.kind === 'online' || r.kind === 'offline');
    return list.filter((r) => r.kind === archiveFilter);
  }, [archive?.recent, archiveFilter]);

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

  const handleSaveRenderMode = async (mode: RenderMode) => {
    if (savingAppCfg) return;
    setSavingAppCfg(true);
    try {
      const next = await saveDesktopAppSettings({ renderMode: mode });
      setAppCfg(next);
      onNotify(
        next.restartRequired
          ? `已切换渲染模式为「${RENDER_MODE_LABEL[mode]}」，重启软件后生效`
          : `已设为「${RENDER_MODE_LABEL[mode]}」`,
        'success'
      );
    } catch (e) {
      onNotify(e instanceof Error ? e.message : '保存渲染模式失败', 'warn');
    } finally {
      setSavingAppCfg(false);
    }
  };

  const handleToggleArchive = async (enabled: boolean) => {
    if (savingAppCfg) return;
    setSavingAppCfg(true);
    try {
      const next = await saveDesktopAppSettings({ archiveEnabled: enabled });
      setAppCfg(next);
      const arc = await getRustPlusArchive().catch(() => null);
      if (arc) setArchive(arc);
      onNotify(enabled ? '已开启 Rust+ 战局数据自动储存' : '已暂停 Rust+ 数据自动储存', 'success');
    } catch (e) {
      onNotify(e instanceof Error ? e.message : '保存储存开关失败', 'warn');
    } finally {
      setSavingAppCfg(false);
    }
  };

  const handleSaveArchiveDir = async (dirValue: string) => {
    if (savingAppCfg) return;
    setSavingAppCfg(true);
    try {
      const next = await saveDesktopAppSettings({ archiveDir: dirValue.trim() });
      setAppCfg(next);
      setArchiveDirDraft(next.archiveDir || '');
      const arc = await getRustPlusArchive().catch(() => null);
      if (arc) setArchive(arc);
      onNotify(`已更新储存目录：${next.effectiveArchiveDir}`, 'success');
    } catch (e) {
      onNotify(e instanceof Error ? e.message : '更新目录失败', 'warn');
    } finally {
      setSavingAppCfg(false);
    }
  };

  const handleOpenArchiveDir = async () => {
    try {
      const opened = await openRustPlusArchiveDir();
      if (opened) onNotify(`已打开储存目录`, 'info');
    } catch (e) {
      onNotify(e instanceof Error ? e.message : '无法打开目录', 'warn');
    }
  };

  const handleClearArchive = async () => {
    if (!confirmClearArchive) {
      setConfirmClearArchive(true);
      return;
    }
    setConfirmClearArchive(false);
    try {
      const next = await clearRustPlusArchive();
      setArchive(next);
      onNotify('已清空本地 Rust+ 储存记录', 'info');
    } catch (e) {
      onNotify(e instanceof Error ? e.message : '清空失败', 'warn');
    }
  };

  const updateCreds = (patch: Partial<typeof creds>) => {
    dirtyCredsRef.current = true;
    setCreds((prev) => ({ ...prev, ...patch }));
  };

  const guardRp = async (fn: () => Promise<void>) => {
    if (rpBusy) return;
    setRpBusy(true);
    try {
      await fn();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '操作失败', 'warn');
    } finally {
      setRpBusy(false);
    }
  };

  const handleImportJson = async () => {
    if (!rawPaste.trim() || rpBusy) return;
    setRpBusy(true);
    try {
      const res = await parseAndSaveRustCredentials(rawPaste);
      setVault(res.vault);
      setRawPaste('');
      const missingText = res.missingFields.length > 0 ? `；还缺少：${res.missingFields.join('、')}` : '，参数已齐全可直接连接';
      const msg = `已识别并保存 ${res.parsedFields.join(', ')}${missingText}`;
      setParseNote(msg);
      onNotify(msg, res.missingFields.length === 0 ? 'success' : 'info');
    } catch (err) {
      const msg = err instanceof Error ? err.message : '识别失败';
      setParseNote(msg);
      onNotify(msg, 'warn');
    } finally {
      setRpBusy(false);
    }
  };

  const handleConnectFromSettings = () =>
    guardRp(async () => {
      const next = await connectRustPlus();
      onRustPlusChange?.(next);
      onNotify(`已连接 ${next.serverName || 'Rust+'}`, 'success');
      onClose();
    });

  const handleManualSubmit = async (e: Event) => {
    e.preventDefault();
    if (rpBusy) return;
    setRpBusy(true);
    try {
      const nextVault = await saveRustCredentials(
        connMode === 'relay'
          ? {
              steamId: creds.steamId,
              serverId: creds.serverId,
              playerToken: creds.playerToken,
              authToken: creds.authToken,
            }
          : {
              steamId: creds.steamId,
              serverId: '',
              playerToken: creds.playerToken,
              authToken: creds.authToken,
              host: creds.host,
              port: Number(creds.port || 0),
              useProxy: creds.useProxy,
            }
      );
      setVault(nextVault);
      if (!nextVault.hasRustCredentials) {
        onNotify(`凭据已保存，但仍缺少：${(nextVault.missingFields || []).join('、')}`, 'warn');
        return;
      }
      const next = await connectRustPlus();
      onRustPlusChange?.(next);
      onNotify(`已连接 ${next.serverName || 'Rust+'}`, 'success');
      onClose();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '保存或连接失败', 'warn');
    } finally {
      setRpBusy(false);
    }
  };

  const applyGatewayDraft = () =>
    guardRp(async () => {
      const clean = normalizeGatewayUrl(gwDraft);
      onUpdateSettings({ gatewayUrl: clean });
      setGwDraft(clean);
      const nextVault = await setRustRelayMode(vault?.relayMode || 'auto', clean);
      setVault(nextVault);
      await setRustPushMode(push?.mode || 'auto', clean).catch(() => null);
      onNotify(`已应用服务地址：${clean}`, 'success');
    });

  const gwDirty = normalizeGatewayUrl(gwDraft) !== normalizeGatewayUrl(settings.gatewayUrl);

  const handleOneClick = async () => {
    if (isRunningSetup) return;
    await onRunEnvSetup();
    if (push?.status === 'error') {
      await retryRustPushListen().catch(() => null);
    }
    await inspectAll();
  };

  const envItems = [
    {
      key: 'engine',
      title: '本地推理引擎 (llama-server.exe)',
      tone: engineReady ? 'is-ok' : isRunningSetup ? 'is-warn' : 'is-bad',
      badge: engineReady ? '已就绪' : isRunningSetup ? `配置中 ${envSetup.percent}%` : '待安装',
      desc: engineReady
        ? engine?.enginePath || '%LOCALAPPDATA%\\ScrapBox\\engines\\llama-server.exe'
        : '未检测到推理引擎，点击下方按钮自动安装',
    },
    {
      key: 'model',
      title: '本地翻译权重 (ScrapBox v6.0)',
      tone: engine?.installed ? 'is-ok' : modelDeploying ? 'is-warn' : 'is-idle',
      badge: engine?.installed ? '已安装' : modelDeploying ? `下载中 ${deploy.percent}%` : '可选',
      desc: engine?.installed
        ? engine.running
          ? `正在运行 (127.0.0.1:${engine.port})`
          : '已安装'
        : modelDeploying
          ? `${deploy.detail || '正在下载'}`
          : '未安装，可在「模型」页部署',
    },
    {
      key: 'gateway',
      title: '云端网关与查询节点',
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
        : push?.detail || '登录后可在游戏内配对',
    },
  ];

  const closeOptions: Array<{ value: CloseAction; label: string }> = [
    { value: 'ask', label: t('rp.closeAsk') },
    { value: 'tray', label: t('rp.closeTray') },
    { value: 'exit', label: t('rp.closeExit') },
  ];

  const uiScaleOptions = [
    { value: '0.85', label: '85%' },
    { value: '0.9', label: '90%' },
    { value: '1', label: '100%' },
    { value: '1.1', label: '110%' },
    { value: '1.2', label: '120%' },
  ];
  const currentUiScaleOpt = uiScaleOptions.reduce((best, opt) =>
    Math.abs(Number(opt.value) - (settings.uiScale || 1)) < Math.abs(Number(best.value) - (settings.uiScale || 1))
      ? opt
      : best
  ).value;

  return (
    <div class="env-backdrop" role="dialog" aria-modal="true" aria-label={t('env.title')} onClick={onClose}>
      <div class="env-modal settings-modal" onClick={(e) => e.stopPropagation()}>
        <header class="env-head">
          <div class="env-title-wrap">
            <span class="env-hero-icon">
              <Icon name="gear" size={20} />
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

        <div class="settings-layout">
          <nav class="settings-nav" role="tablist" aria-orientation="vertical" aria-label={t('env.title')}>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'general'}
              class={`settings-nav-item ${tab === 'general' ? 'is-active' : ''}`}
              onClick={() => setTab('general')}
            >
              <Icon name="gear" size={15} />
              <span>常规与渲染</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'rustplus'}
              class={`settings-nav-item ${tab === 'rustplus' ? 'is-active' : ''}`}
              onClick={() => setTab('rustplus')}
            >
              <Icon name="link" size={15} />
              <span>Rust+ 连接</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'archive'}
              class={`settings-nav-item ${tab === 'archive' ? 'is-active' : ''}`}
              onClick={() => setTab('archive')}
            >
              <Icon name="database" size={15} />
              <span>Rust+ 数据储存</span>
              {archive && archive.totalCount > 0 && (
                <span class="settings-tab-badge mono-num">{archive.totalCount}</span>
              )}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'env'}
              class={`settings-nav-item ${tab === 'env' ? 'is-active' : ''}`}
              onClick={() => setTab('env')}
            >
              <Icon name="cpu" size={15} />
              <span>运行环境</span>
              {!engineReady && <span class="settings-tab-dot" aria-hidden="true" />}
            </button>
          </nav>

          <div class="settings-pane">
            {/* Tab 1：常规设置（语言切换 + 软件渲染模式 + 窗口关闭行为） */}
        {tab === 'general' && (
          <div class="settings-body" key="tab-general">
            <div class="settings-section">
              <div class="settings-row">
                <div>
                  <b>{t('tb.langLabel')}</b>
                  <p class="muted">切换界面语言</p>
                </div>
                <div class="settings-lang-pills" role="radiogroup" aria-label={t('tb.langLabel')}>
                  {UI_LANG_OPTIONS.map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      role="radio"
                      aria-checked={settings.uiLang === opt.value}
                      class={`chip ${settings.uiLang === opt.value ? 'is-selected' : ''}`}
                      onClick={() => onChangeUiLang(opt.value)}
                    >
                      {opt.label[uiLang]}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            <div class="settings-section">
              <div class="settings-sec-head">
                <div>
                  <b>渲染模式</b>
                  <p class="muted">重启后生效</p>
                </div>
                {appCfg && (
                  <span class="tag tag-ok">
                    当前运行：{RENDER_MODE_LABEL[appCfg.activeRenderMode]}
                  </span>
                )}
              </div>

              <div class="render-mode-grid" role="radiogroup" aria-label="软件渲染模式">
                {RENDER_MODES.map((m) => {
                  const selected = (appCfg?.renderMode ?? 'hybrid') === m.value;
                  return (
                    <button
                      key={m.value}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      disabled={savingAppCfg}
                      class={`render-mode-card ${selected ? 'is-selected' : ''}`}
                      onClick={() => void handleSaveRenderMode(m.value)}
                    >
                      <div class="mu-profile-head">
                        <b>{m.title}</b>
                        {m.badge && <span class="tag tag-ok">{m.badge}</span>}
                      </div>
                      <small>{m.desc}</small>
                    </button>
                  );
                })}
              </div>

              {appCfg?.restartRequired && (
                <div class="mu-alert-box">
                  <Icon name="refresh" size={15} />
                  <div class="mu-alert-copy">
                    <b>已保存新渲染模式：{RENDER_MODE_LABEL[appCfg.renderMode]}</b>
                    <p>重启后生效</p>
                  </div>
                  <button
                    type="button"
                    class="btn btn-primary btn-sm"
                    onClick={() => {
                      if (!restartDesktopApp()) {
                        onNotify('浏览器预览模式无法自动重启进程', 'info');
                      }
                    }}
                  >
                    <Icon name="refresh" size={13} />
                    立即重启生效
                  </button>
                </div>
              )}
            </div>

            <div class="settings-section">
              <div class="settings-row">
                <div>
                  <b>界面缩放</b>
                  <p class="muted">快捷键 ⌘/Ctrl +/-/0</p>
                </div>
                <Segmented
                  size="sm"
                  label="界面缩放"
                  value={currentUiScaleOpt}
                  onChange={(val: string) => onUpdateSettings({ uiScale: Number(val) })}
                  options={uiScaleOptions}
                />
              </div>
            </div>

            <div class="settings-section">
              <div class="settings-row">
                <div>
                  <b>{t('rp.closeActionTitle')}</b>
                  <p class="muted">点击关闭按钮时</p>
                </div>
                <Segmented
                  size="sm"
                  label={t('rp.closeActionTitle')}
                  value={settings.closeAction}
                  onChange={(closeAction: CloseAction) => onUpdateSettings({ closeAction })}
                  options={closeOptions}
                />
              </div>
            </div>
          </div>
        )}

        {/* Tab 2：Rust+ 手动连接、JSON 导入、凭据保险箱与中继线路 */}
        {tab === 'rustplus' && (
          <div class="settings-body" key="tab-rustplus">
            <form class="settings-section" onSubmit={handleManualSubmit}>
              <div class="settings-rp-head">
                <div>
                  <b>手动填写</b>
                  <p class="muted">填写服务器与令牌参数连接</p>
                </div>
                <Segmented
                  size="sm"
                  label="连接模式"
                  value={connMode}
                  onChange={(m: 'relay' | 'direct') => {
                    dirtyCredsRef.current = true;
                    setConnMode(m);
                  }}
                  options={[
                    { value: 'relay', label: 'Relay v2' },
                    { value: 'direct', label: 'IP 端口' },
                  ]}
                />
              </div>

              <div class="fields-2">
                <input
                  class="input input-sm"
                  placeholder={`SteamID64${vault?.maskedSteamId && vault.maskedSteamId !== '未配置' ? `（${vault.maskedSteamId}）` : ''}`}
                  value={creds.steamId}
                  onInput={(e) => updateCreds({ steamId: (e.target as HTMLInputElement).value })}
                />
                <input
                  class="input input-sm"
                  placeholder="PlayerToken（数字）"
                  value={creds.playerToken}
                  onInput={(e) => updateCreds({ playerToken: (e.target as HTMLInputElement).value })}
                />
                {connMode === 'relay' ? (
                  <>
                    <input
                      class="input input-sm"
                      placeholder={`ServerID${vault?.maskedServerId && vault.maskedServerId !== '未配置' ? `（${vault.maskedServerId}）` : ''}`}
                      value={creds.serverId}
                      onInput={(e) => updateCreds({ serverId: (e.target as HTMLInputElement).value })}
                    />
                    <input
                      class="input input-sm"
                      type="password"
                      placeholder={vault?.hasAuthToken ? 'AuthToken（已保存，留空保留）' : 'AuthToken（Facepunch 令牌）'}
                      value={creds.authToken}
                      onInput={(e) => updateCreds({ authToken: (e.target as HTMLInputElement).value })}
                    />
                  </>
                ) : (
                  <>
                    <input
                      class="input input-sm"
                      placeholder="服务器 IP"
                      value={creds.host}
                      onInput={(e) => updateCreds({ host: (e.target as HTMLInputElement).value })}
                    />
                    <input
                      class="input input-sm"
                      placeholder="Rust+ 端口（默认 28082）"
                      value={creds.port}
                      onInput={(e) => updateCreds({ port: (e.target as HTMLInputElement).value })}
                    />
                  </>
                )}
              </div>

              {connMode === 'direct' && (
                <label class="toggle-row settings-toggle-row">
                  <div>
                    <span>Facepunch 代理</span>
                    <small>无需开放防火墙</small>
                  </div>
                  <input
                    type="checkbox"
                    class="switch"
                    checked={creds.useProxy}
                    onChange={(e) => updateCreds({ useProxy: (e.target as HTMLInputElement).checked })}
                  />
                </label>
              )}

              <div class="row-actions">
                <button type="submit" class="btn btn-primary btn-sm" disabled={rpBusy}>
                  {rpBusy ? <span class="spinner" /> : <Icon name="wifi" size={14} />}
                  保存并连接
                </button>
              </div>
            </form>

            <div class="settings-section">
              <div class="settings-rp-head">
                <div>
                  <b>粘贴 JSON 导入</b>
                  <p class="muted">支持分段粘贴登录或配对参数</p>
                </div>
              </div>
              <textarea
                class="input rp-paste"
                placeholder="粘贴登录或配对 JSON"
                value={rawPaste}
                onInput={(e) => setRawPaste((e.target as HTMLTextAreaElement).value)}
              />
              {parseNote && <p class="muted">{parseNote}</p>}
              <div class="row-actions">
                <button
                  type="button"
                  class="btn btn-ghost btn-sm"
                  disabled={rpBusy || !rawPaste.trim()}
                  onClick={() => void handleImportJson()}
                >
                  识别并保存
                </button>
                {vault?.hasRustCredentials && (
                  <button
                    type="button"
                    class="btn btn-primary btn-sm"
                    disabled={rpBusy}
                    onClick={() => void handleConnectFromSettings()}
                  >
                    {rpBusy ? <span class="spinner" /> : <Icon name="wifi" size={14} />}
                    立即连接
                  </button>
                )}
              </div>
            </div>

            <div class="settings-section">
              <div class="settings-rp-head">
                <div>
                  <b>本机凭据与连接线路</b>
                  <p class="muted">
                    账号：{vault?.maskedSteamId || '未配置'} · 服务器：{vault?.maskedServerId || '未配置'}
                  </p>
                </div>
                <span class={`tag ${vault?.hasGatewayToken ? 'tag-ok' : 'tag-warn'}`}>
                  {vault?.hasGatewayToken ? '网关已激活' : '未激活'}
                </span>
              </div>

              <div class="pref-block">
                <span class="pref-label">Rust+ 连接线路</span>
                <Segmented
                  size="sm"
                  label="Rust+ 连接线路"
                  value={vault?.relayMode || 'auto'}
                  onChange={(m: 'auto' | 'direct' | 'gateway') =>
                    void guardRp(async () => {
                      const v = await setRustRelayMode(m, settings.gatewayUrl);
                      setVault(v);
                      onNotify(
                        m === 'gateway' ? '线路：云端中继' : m === 'direct' ? '线路：直连' : '线路：智能',
                        'success'
                      );
                    })
                  }
                  options={[
                    { value: 'auto', label: '智能兜底' },
                    { value: 'direct', label: '仅直连' },
                    { value: 'gateway', label: '强制云端中继' },
                  ]}
                />
              </div>

              <div class="fields-2">
                <input
                  class="input input-sm"
                  placeholder="服务地址"
                  value={gwDraft}
                  onInput={(e) => setGwDraft((e.target as HTMLInputElement).value)}
                />
                <input
                  class="input input-sm"
                  placeholder="邀请码（选填）"
                  value={inviteCode}
                  onInput={(e) => setInviteCode((e.target as HTMLInputElement).value)}
                />
              </div>

              <div class="row-actions">
                <button
                  type="button"
                  class={`btn btn-sm ${gwDirty ? 'btn-primary' : 'btn-ghost'}`}
                  disabled={rpBusy || !gwDirty}
                  onClick={() => void applyGatewayDraft()}
                >
                  应用
                </button>
                <button
                  type="button"
                  class="btn btn-ghost btn-sm"
                  disabled={rpBusy}
                  onClick={() =>
                    void guardRp(async () => {
                      const clean = normalizeGatewayUrl(gwDraft);
                      if (clean !== normalizeGatewayUrl(settings.gatewayUrl)) {
                        onUpdateSettings({ gatewayUrl: clean });
                        setGwDraft(clean);
                      }
                      setVault(await registerGateway(clean, inviteCode.trim() || undefined));
                      onNotify('中转服务已激活', 'success');
                    })
                  }
                >
                  激活
                </button>
                <button
                  type="button"
                  class="btn btn-text-danger btn-sm"
                  style="margin-left:auto"
                  disabled={rpBusy}
                  onClick={() =>
                    void guardRp(async () => {
                      const v = await clearVault();
                      setVault(v);
                      onRustPlusChange?.({
                        connected: false,
                        connecting: false,
                        serverName: '',
                        mapSize: 0,
                        players: 0,
                        maxPlayers: 0,
                        queued: 0,
                        gameTime: 12,
                        sunrise: 6,
                        sunset: 20,
                        dayLengthMinutes: 45,
                        members: [],
                      });
                      onNotify('已清除本机 Rust+ 凭据', 'warn');
                    })
                  }
                >
                  清除凭据
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Tab 2：Rust+ 回传数据本地储存（队友重生/死亡坐标、上下线、地图事件、聊天） */}
        {tab === 'archive' && (
          <div class="settings-body" key="tab-archive">
            <div class="settings-section">
              <label class="toggle-row settings-toggle-row">
                <div>
                  <span>记录 Rust+ 数据</span>
                  <small>以 JSONL 保存战局动态与聊天</small>
                </div>
                <input
                  type="checkbox"
                  class="switch"
                  disabled={savingAppCfg}
                  checked={appCfg?.archiveEnabled ?? true}
                  onChange={(e) => void handleToggleArchive((e.target as HTMLInputElement).checked)}
                />
              </label>

              <div class="archive-path-block">
                <span class="pref-label">储存目录（留空使用默认）</span>
                <div class="archive-path-row">
                  <input
                    type="text"
                    class="track-input mono-num"
                    value={archiveDirDraft}
                    placeholder={appCfg?.defaultArchiveDir || '%LOCALAPPDATA%\\ScrapBox\\rustplus-archive'}
                    onInput={(e) => setArchiveDirDraft((e.target as HTMLInputElement).value)}
                  />
                  <button
                    type="button"
                    class="btn btn-primary btn-sm"
                    disabled={savingAppCfg}
                    onClick={() => void handleSaveArchiveDir(archiveDirDraft)}
                  >
                    保存路径
                  </button>
                  {archiveDirDraft && (
                    <button
                      type="button"
                      class="btn btn-ghost btn-sm"
                      disabled={savingAppCfg}
                      onClick={() => void handleSaveArchiveDir('')}
                    >
                      默认
                    </button>
                  )}
                </div>
                <div class="archive-path-meta">
                  <code class="mono-num" title={archive?.filePath || appCfg?.effectiveArchiveDir}>
                    实际文件：{archive?.filePath || `${appCfg?.effectiveArchiveDir || ''}\\rustplus-events.jsonl`}
                  </code>
                  <div class="row-actions">
                    <button type="button" class="btn btn-ghost btn-xs" onClick={() => void handleOpenArchiveDir()}>
                      <Icon name="folder" size={12} />
                      打开文件夹
                    </button>
                    <button
                      type="button"
                      class={`btn btn-xs ${confirmClearArchive ? 'btn-danger-solid' : 'btn-ghost'}`}
                      onClick={() => void handleClearArchive()}
                    >
                      <Icon name="trash" size={12} />
                      {confirmClearArchive ? '再次点击清空' : '清空记录'}
                    </button>
                  </div>
                </div>
              </div>
            </div>

            <div class="archive-stats-grid">
              <div class="archive-stat-box">
                <span>死亡位置</span>
                <b class="mono-num is-bad">{archive?.counts.death ?? 0}</b>
              </div>
              <div class="archive-stat-box">
                <span>重生位置</span>
                <b class="mono-num is-ok">{archive?.counts.respawn ?? 0}</b>
              </div>
              <div class="archive-stat-box">
                <span>上下线</span>
                <b class="mono-num">{(archive?.counts.online ?? 0) + (archive?.counts.offline ?? 0)}</b>
              </div>
              <div class="archive-stat-box">
                <span>地图事件 / 聊天</span>
                <b class="mono-num">{(archive?.counts.event ?? 0) + (archive?.counts.chat ?? 0)}</b>
              </div>
              <div class="archive-stat-box">
                <span>档案体积</span>
                <b class="mono-num">{formatFileSize(archive?.fileSizeBytes ?? 0)}</b>
              </div>
            </div>

            <div class="settings-section archive-log-section">
              <div class="archive-filter-bar">
                <div class="archive-filter-chips">
                  {(
                    [
                      ['all', '全部'],
                      ['death', '死亡'],
                      ['respawn', '重生'],
                      ['presence', '上下线'],
                      ['event', '地图事件'],
                      ['chat', '聊天'],
                    ] as Array<[ArchiveFilter, string]>
                  ).map(([val, label]) => (
                    <button
                      key={val}
                      type="button"
                      class={`chip ${archiveFilter === val ? 'is-selected' : ''}`}
                      onClick={() => setArchiveFilter(val)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <button type="button" class="icon-btn" title="刷新记录" onClick={() => void inspectAll()}>
                  <Icon name="refresh" size={13} class={checking ? 'is-spin-icon' : ''} />
                </button>
              </div>

              {filteredRecords.length > 0 ? (
                <ul class="archive-record-list">
                  {filteredRecords.slice(0, 40).map((rec) => {
                    const meta = ARCHIVE_KIND_META[rec.kind] ?? { label: rec.kind, tone: 'info' as const };
                    return (
                      <li key={rec.id} class="archive-record-row">
                        <span class={`archive-kind-badge is-${meta.tone}`}>{meta.label}</span>
                        <div class="archive-record-main">
                          <div class="archive-record-top">
                            {rec.playerName && <b>{rec.playerName}</b>}
                            {rec.grid && (
                              <span class="grid-tag">
                                <Icon name="mapPin" size={10} />
                                {rec.grid}
                                {rec.x != null && rec.y != null ? ` (${rec.x}, ${rec.y})` : ''}
                              </span>
                            )}
                            <span class="archive-record-time mono-num">{formatRecordTime(rec.timestampMs)}</span>
                          </div>
                          {rec.detail && <p class="archive-record-detail">{rec.detail}</p>}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <p class="muted empty-text" style="padding:8px 2px">
                  暂无记录
                </p>
              )}
            </div>
          </div>
        )}

        {/* Tab 3：运行环境体检与一键配置 */}
        {tab === 'env' && (
          <div class="settings-body" key="tab-env">
            <div class="env-list">
              {envItems.map((it, idx) => (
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
          </div>
        )}
          </div>
        </div>

        <footer class="env-foot">
          <button type="button" class="btn btn-ghost" disabled={checking} onClick={() => void inspectAll()}>
            <Icon name="refresh" size={14} class={checking ? 'is-spin-icon' : ''} />
            {t('env.recheck')}
          </button>
          <div class="env-foot-right">
            <button type="button" class="btn btn-ghost" onClick={onClose}>
              {t('env.collapse')}
            </button>
            {tab === 'env' && (
              <button type="button" class="btn btn-primary" disabled={isRunningSetup} onClick={() => void handleOneClick()}>
                {isRunningSetup ? <span class="spinner" /> : <Icon name="wand" size={15} />}
                {isRunningSetup
                  ? t('env.configuring', { percent: envSetup.percent })
                  : engineReady
                    ? t('env.recheckFix')
                    : t('env.fixNow')}
              </button>
            )}
          </div>
        </footer>
      </div>
    </div>
  );
}
