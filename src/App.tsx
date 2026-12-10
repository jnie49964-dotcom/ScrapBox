import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import {
  cancelLocalDeploy,
  deployLocalFromManifest,
  getEnvSetupProgress,
  getLocalDeployProgress,
  getLocalEngineStatus,
  getMinimapStatus,
  getRustPlusState,
  getSystemInfo,
  getTranslateBackendConfig,
  isDesktopApp,
  isFramelessDesktop,
  quitDesktopApp,
  saveTranslateBackendConfig,
  sendClanMessage,
  startEnvSetup,
  startLocalEngine,
  stopLocalEngine,
  translateText,
  windowAction,
} from './api';
import { BotView } from './components/BotView';
import { CloseConfirmModal } from './components/CloseConfirmModal';
import { EnvSetupModal } from './components/EnvSetupModal';
import { Icon, type IconName } from './components/Icon';
import { InstrumentView } from './components/InstrumentView';
import { MinimapView } from './components/MinimapView';
import { ModelsUpgradeView } from './components/ModelsUpgradeView';
import { OnboardingModal } from './components/OnboardingModal';
import { PlayerView } from './components/PlayerView';
import { RustPlusView } from './components/RustPlusView';
import { TitleBar } from './components/TitleBar';
import { ToastStack } from './components/Toast';
import { TranslateView, type TranslationEntry } from './components/TranslateView';
import { CHANNEL_LABEL } from './format';
import { type I18nKey, useUiLang } from './i18n';
import {
  hasSavedSettings,
  hasSeenOnboarding,
  loadSettings,
  markOnboardingSeen,
  saveSettings,
} from './store';
import type {
  DeployProgress,
  EnvSetupProgress,
  LocalEngineStatus,
  RustPlusState,
  SendChannel,
  Settings,
  SystemInfo,
  ToastItem,
  TranslateBackendConfig,
  UiLangPref,
  View,
} from './types';

const NAV: Array<{ id: View; icon: IconName; labelKey: I18nKey }> = [
  { id: 'rustplus', icon: 'link', labelKey: 'nav.rustplus' },
  { id: 'minimap', icon: 'map', labelKey: 'nav.minimap' },
  { id: 'player', icon: 'user', labelKey: 'nav.player' },
  { id: 'translate', icon: 'translate', labelKey: 'nav.translate' },
  { id: 'bot', icon: 'radio', labelKey: 'nav.bot' },
  { id: 'instrument', icon: 'music', labelKey: 'nav.instrument' },
  { id: 'models', icon: 'layers', labelKey: 'nav.models' },
];

const VALID_VIEWS: View[] = ['rustplus', 'minimap', 'player', 'translate', 'bot', 'instrument', 'models'];

const EMPTY_STATE: RustPlusState = {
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
};

const IDLE_DEPLOY: DeployProgress = { stage: 'idle', percent: 0, detail: '' };
const IDLE_ENV: EnvSetupProgress = { stage: 'idle', percent: 0, detail: '' };

export function App() {
  const isNative = isDesktopApp();
  const frameless = isFramelessDesktop();
  const [view, setView] = useState<View>('rustplus');
  const [settings, setSettings] = useState<Settings>(() => loadSettings());
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [engine, setEngine] = useState<LocalEngineStatus | null>(null);
  const [deploy, setDeploy] = useState<DeployProgress>(IDLE_DEPLOY);
  const [engineBusy, setEngineBusy] = useState(false);
  const [envModalOpen, setEnvModalOpen] = useState(false);
  const [closeModalOpen, setCloseModalOpen] = useState(false);
  const [onboardingOpen, setOnboardingOpen] = useState<boolean>(() => !hasSeenOnboarding());
  const [systemInfo, setSystemInfo] = useState<SystemInfo | null>(null);
  const [envSetup, setEnvSetup] = useState<EnvSetupProgress>(IDLE_ENV);
  const [envBusy, setEnvBusy] = useState(false);
  const [rustplus, setRustplus] = useState<RustPlusState>(EMPTY_STATE);
  const [minimapEnabled, setMinimapEnabled] = useState(false);
  const [busy, setBusy] = useState(false);
  const [history, setHistory] = useState<TranslationEntry[]>([]);
  const [translateError, setTranslateError] = useState<string | null>(null);
  const [backendTranslateCfg, setBackendTranslateCfg] = useState<TranslateBackendConfig | null>(null);
  const [playerReq, setPlayerReq] = useState<{ query: string; nonce: number } | null>(null);
  const translateInput = useRef<HTMLTextAreaElement | null>(null);
  const playerInput = useRef<HTMLInputElement | null>(null);
  const deployRunIdRef = useRef(0);
  const deployResetTimerRef = useRef<number | null>(null);
  const rpSeqRef = useRef(0);
  const rpSyncingRef = useRef(false);
  const backendCfgReadyRef = useRef(false);
  const backendSyncTimerRef = useRef<number | null>(null);

  const { lang: uiLang, t } = useUiLang(settings.uiLang, systemInfo?.resolvedUiLang);

  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.documentElement.lang = uiLang;
    }
  }, [uiLang]);

  const applyRustPlusState = useCallback((next: RustPlusState) => {
    rpSeqRef.current += 1;
    setRustplus(next);
  }, []);

  const closeEnvModal = useCallback(() => setEnvModalOpen(false), []);
  const cancelCloseModal = useCallback(() => setCloseModalOpen(false), []);
  const openOnboarding = useCallback(() => setOnboardingOpen(true), []);
  const closeOnboarding = useCallback(() => {
    markOnboardingSeen();
    setOnboardingOpen(false);
  }, []);

  const notify = useCallback((message: string, kind: ToastItem['kind'] = 'info') => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    setToasts((prev) => [...prev.slice(-2), { id, kind, message }]);
    window.setTimeout(() => setToasts((prev) => prev.filter((t) => t.id !== id)), 2800);
  }, []);

  const updateSettings = useCallback((patch: Partial<Settings>) => {
    setSettings((prev) => {
      const next = { ...prev, ...patch };
      saveSettings(next);
      return next;
    });
  }, []);

  useEffect(() => {
    let alive = true;
    const initRpSeq = rpSeqRef.current;
    const hadLocalSettings = hasSavedSettings();
    Promise.allSettled([
      getRustPlusState(),
      getLocalEngineStatus(),
      getLocalDeployProgress(),
      getEnvSetupProgress(),
      getSystemInfo(),
      getTranslateBackendConfig(),
      getMinimapStatus(),
    ]).then(([rpRes, engRes, dpRes, envRes, sysRes, trCfgRes, mmRes]) => {
      if (!alive) return;
      if (rpRes.status === 'fulfilled' && rpSeqRef.current === initRpSeq) {
        setRustplus(rpRes.value);
      }
      if (mmRes.status === 'fulfilled' && mmRes.value) {
        setMinimapEnabled(Boolean(mmRes.value.config.enabled));
      }
      if (engRes.status === 'fulfilled') setEngine(engRes.value);
      if (sysRes.status === 'fulfilled') setSystemInfo(sysRes.value);
      if (trCfgRes.status === 'fulfilled') {
        const cfg = trCfgRes.value;
        setBackendTranslateCfg(cfg);
        if (!hadLocalSettings) {
          setSettings((prev) => {
            const next: Settings = {
              ...prev,
              tier: cfg.mode || prev.tier,
              dsPolicy: cfg.dsPolicy || prev.dsPolicy,
              customPolicy: cfg.customPolicy || prev.customPolicy,
              gatewayUrl: cfg.gatewayUrl || prev.gatewayUrl,
              routerThreshold: typeof cfg.routerThreshold === 'number' ? cfg.routerThreshold : prev.routerThreshold,
              translatePrefs: {
                ...prev.translatePrefs,
                cloudEnabled: cfg.cloudEnabled,
                style: cfg.prefs?.style || prev.translatePrefs.style,
                rustSlang: cfg.prefs?.rustSlang ?? prev.translatePrefs.rustSlang,
                preserveEntities: cfg.prefs?.preserveEntities ?? prev.translatePrefs.preserveEntities,
                concise: cfg.prefs?.concise ?? prev.translatePrefs.concise,
                temperature:
                  typeof cfg.prefs?.temperature === 'number' ? cfg.prefs.temperature : prev.translatePrefs.temperature,
                customGlossary: Array.isArray(cfg.prefs?.customGlossary)
                  ? cfg.prefs.customGlossary
                  : prev.translatePrefs.customGlossary,
              },
            };
            saveSettings(next);
            return next;
          });
        }
      }
      backendCfgReadyRef.current = true;
      if (envRes.status === 'fulfilled' && envRes.value) {
        let curEnv = envRes.value;
        const activeEnv =
          curEnv.stage === 'checking' || curEnv.stage === 'downloading' || curEnv.stage === 'extracting';
        if (activeEnv) {
          setEnvSetup(curEnv);
          setEnvBusy(true);
          void (async () => {
            try {
              let failCount = 0;
              while (
                alive &&
                (curEnv.stage === 'checking' || curEnv.stage === 'downloading' || curEnv.stage === 'extracting')
              ) {
                await new Promise((r) => setTimeout(r, 350));
                const next = await getEnvSetupProgress();
                if (!next) {
                  failCount += 1;
                  if (failCount >= 5) break;
                  continue;
                }
                failCount = 0;
                curEnv = next;
                if (alive) setEnvSetup(curEnv);
              }
              if (alive) setEngine(await getLocalEngineStatus());
            } finally {
              if (alive) setEnvBusy(false);
            }
          })();
        }
      }
      if (dpRes.status === 'fulfilled' && dpRes.value) {
        let cur = dpRes.value;
        const active =
          cur.stage === 'checking' ||
          cur.stage === 'downloading' ||
          cur.stage === 'verifying' ||
          cur.stage === 'starting';
        if (active) {
          const resumeRunId = deployRunIdRef.current;
          setDeploy(cur);
          setEngineBusy(true);
          void (async () => {
            try {
              let failCount = 0;
              while (
                alive &&
                deployRunIdRef.current === resumeRunId &&
                (cur.stage === 'checking' ||
                  cur.stage === 'downloading' ||
                  cur.stage === 'verifying' ||
                  cur.stage === 'starting')
              ) {
                await new Promise((r) => setTimeout(r, 350));
                const next = await getLocalDeployProgress();
                if (!next) {
                  failCount += 1;
                  if (failCount >= 5) break;
                  continue;
                }
                failCount = 0;
                cur = next;
                if (alive && deployRunIdRef.current === resumeRunId) {
                  setDeploy(cur);
                }
              }
              if (alive && deployRunIdRef.current === resumeRunId) {
                setEngine(await getLocalEngineStatus());
              }
            } finally {
              if (alive && deployRunIdRef.current === resumeRunId) {
                setEngineBusy(false);
              }
            }
          })();
        }
      }
    });
    return () => {
      alive = false;
      if (deployResetTimerRef.current !== null) {
        window.clearTimeout(deployResetTimerRef.current);
      }
      if (backendSyncTimerRef.current !== null) {
        window.clearTimeout(backendSyncTimerRef.current);
      }
    };
  }, []);

  // 监听翻译档位、路由策略、网关与偏好变化，防抖同步至后端（不触碰自定义 API URL/Model/Key）
  useEffect(() => {
    if (!backendCfgReadyRef.current) return;
    if (backendSyncTimerRef.current !== null) {
      window.clearTimeout(backendSyncTimerRef.current);
    }
    backendSyncTimerRef.current = window.setTimeout(() => {
      backendSyncTimerRef.current = null;
      void saveTranslateBackendConfig({
        mode: settings.tier,
        dsPolicy: settings.dsPolicy,
        customPolicy: settings.customPolicy,
        gatewayUrl: settings.gatewayUrl,
        cloudEnabled: settings.translatePrefs.cloudEnabled,
        routerThreshold: settings.routerThreshold,
        prefs: {
          style: settings.translatePrefs.style,
          rustSlang: settings.translatePrefs.rustSlang,
          preserveEntities: settings.translatePrefs.preserveEntities,
          concise: settings.translatePrefs.concise,
          temperature: settings.translatePrefs.temperature,
          customGlossary: settings.translatePrefs.customGlossary,
        },
      })
        .then((next) => setBackendTranslateCfg(next))
        .catch(() => {});
    }, 280);
  }, [
    settings.tier,
    settings.dsPolicy,
    settings.customPolicy,
    settings.gatewayUrl,
    settings.routerThreshold,
    settings.translatePrefs,
  ]);

  // 游戏时间本地推进（仅在已连接且可见时按昼夜总时长步进，未连接不触发重渲染）
  useEffect(() => {
    const t = window.setInterval(() => {
      if (document.hidden) return;
      setRustplus((p) => {
        if (!p.connected) return p;
        const daySec = Math.max(1, p.dayLengthMinutes || 45) * 60;
        const step = (2 / daySec) * 24;
        return { ...p, gameTime: (p.gameTime + step) % 24 };
      });
    }, 2000);
    return () => window.clearInterval(t);
  }, []);

  // 已连接后每 6 秒同步；在 Rust+ 页未连接时每 3 秒检查一次本地状态；加入防重入锁与版本号防过期覆盖
  useEffect(() => {
    if (!rustplus.connected && view !== 'rustplus') return;
    let disposed = false;
    const syncOnce = () => {
      if (document.hidden || rpSyncingRef.current) return;
      rpSyncingRef.current = true;
      const reqSeq = rpSeqRef.current;
      getRustPlusState()
        .then((next) => {
          if (!disposed && reqSeq === rpSeqRef.current) {
            setRustplus(next);
          }
        })
        .catch(() => {})
        .finally(() => {
          rpSyncingRef.current = false;
        });
    };
    const intervalMs = rustplus.connected ? 6000 : 3000;
    const syncTimer = window.setInterval(syncOnce, intervalMs);
    const onVisibility = () => {
      if (!document.hidden) syncOnce();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      disposed = true;
      window.clearInterval(syncTimer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [rustplus.connected, view]);

  const go = useCallback((v: View, focus = false) => {
    setView(v);
    if (focus) window.setTimeout(() => (v === 'player' ? playerInput : translateInput).current?.focus(), 60);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if ((mod && e.key.toLowerCase() === 'k') || (e.altKey && e.code === 'Space')) {
        e.preventDefault();
        go('translate', true);
      } else if (mod && e.key.toLowerCase() === 'p') {
        e.preventDefault();
        go('player', true);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [go]);

  // 监听桌面壳派发的视图跳转、托盘引擎启停和窗口关闭事件
  useEffect(() => {
    const onNavigate = (ev: Event) => {
      const target = (ev as CustomEvent<{ view?: string }>).detail?.view;
      if (target && VALID_VIEWS.includes(target as View)) {
        setView(target as View);
      }
    };
    const onEngineChanged = () => {
      getLocalEngineStatus().then(setEngine).catch(() => {});
    };
    window.addEventListener('scrapbox:navigate', onNavigate);
    window.addEventListener('scrapbox:engine-changed', onEngineChanged);
    return () => {
      window.removeEventListener('scrapbox:navigate', onNavigate);
      window.removeEventListener('scrapbox:engine-changed', onEngineChanged);
    };
  }, []);

  const handleRequestClose = useCallback(() => {
    if (settings.closeAction === 'tray') {
      windowAction('close');
      return;
    }
    if (settings.closeAction === 'exit') {
      if (!quitDesktopApp()) {
        notify(t('close.previewHint'), 'info');
      }
      return;
    }
    setCloseModalOpen(true);
  }, [notify, settings.closeAction, t]);

  useEffect(() => {
    const onCloseReq = () => handleRequestClose();
    window.addEventListener('scrapbox:close-request', onCloseReq);
    return () => window.removeEventListener('scrapbox:close-request', onCloseReq);
  }, [handleRequestClose]);

  const handleConfirmClose = useCallback(
    (action: 'tray' | 'exit', remember: boolean) => {
      setCloseModalOpen(false);
      if (remember) {
        updateSettings({ closeAction: action });
      }
      if (action === 'tray') {
        windowAction('close');
      } else if (!quitDesktopApp()) {
        notify(t('close.previewHint'), 'info');
      }
    },
    [notify, t, updateSettings]
  );

  const handleChangeUiLang = useCallback(
    (uiLangPref: UiLangPref) => {
      updateSettings({ uiLang: uiLangPref });
    },
    [updateSettings]
  );

  const deployLocalModel = useCallback(async (modelId?: string) => {
    if (engineBusy) return;
    if (deployResetTimerRef.current !== null) {
      window.clearTimeout(deployResetTimerRef.current);
      deployResetTimerRef.current = null;
    }
    const runId = ++deployRunIdRef.current;
    setEngineBusy(true);
    try {
      const targetId = typeof modelId === 'string' && modelId.trim() ? modelId.trim() : undefined;
      const { status, cancelled } = await deployLocalFromManifest(
        (p) => {
          if (runId === deployRunIdRef.current) setDeploy(p);
        },
        settings.gatewayUrl,
        targetId
      );
      if (runId !== deployRunIdRef.current) return;
      setEngine(status);
      if (cancelled) return;
      if (status.installed) {
        notify(
          status.running
            ? `${status.modelName || '本地模型'} 部署完成并已启动`
            : `${status.modelName || '本地模型'} 校验就绪`,
          'success'
        );
      }
      deployResetTimerRef.current = window.setTimeout(() => {
        if (runId === deployRunIdRef.current) setDeploy(IDLE_DEPLOY);
      }, 2200);
    } catch (err) {
      if (runId === deployRunIdRef.current) {
        notify(err instanceof Error ? err.message : '本地模型部署失败', 'warn');
      }
    } finally {
      if (runId === deployRunIdRef.current) {
        setEngineBusy(false);
      }
    }
  }, [engineBusy, notify, settings.gatewayUrl]);

  const runOneClickEnvSetup = useCallback(async () => {
    if (envBusy) return;
    setEnvBusy(true);
    try {
      const res = await startEnvSetup(setEnvSetup, settings.gatewayUrl);
      const nextEngine = await getLocalEngineStatus().catch(() => null);
      if (nextEngine) setEngine(nextEngine);
      notify(res.detail || '运行环境配置完成', 'success');
    } catch (err) {
      notify(err instanceof Error ? err.message : '一键配置环境失败', 'warn');
    } finally {
      setEnvBusy(false);
    }
  }, [envBusy, notify, settings.gatewayUrl]);

  const cancelLocalModelDeploy = useCallback(async () => {
    deployRunIdRef.current += 1;
    if (deployResetTimerRef.current !== null) {
      window.clearTimeout(deployResetTimerRef.current);
      deployResetTimerRef.current = null;
    }
    try {
      const p = await cancelLocalDeploy();
      setDeploy(p);
      setEngineBusy(false);
      notify('已取消下载并保留断点进度', 'info');
    } catch (err) {
      notify(err instanceof Error ? err.message : '取消下载失败', 'warn');
    }
  }, [notify]);

  const toggleLocalModel = useCallback(async () => {
    if (engineBusy) return;
    if (!engine?.installed) {
      notify('尚未部署本机模型，请先点击下方「部署」一键安装', 'warn');
      return;
    }
    if (engine.engineAvailable === false) {
      notify('未检测到 llama-server，请先安装 llama.cpp', 'warn');
      return;
    }
    setEngineBusy(true);
    try {
      const next = engine.running ? await stopLocalEngine() : await startLocalEngine();
      setEngine(next);
      notify(next.running ? '本机翻译模型已开启' : '本机翻译模型已关闭', next.running ? 'success' : 'info');
    } catch (err) {
      notify(err instanceof Error ? err.message : '切换本机模型状态失败', 'warn');
    } finally {
      setEngineBusy(false);
    }
  }, [engine, engineBusy, notify]);

  const translate = useCallback(
    async (raw: string): Promise<TranslationEntry | null> => {
      const text = raw.trim();
      if (!text) return null;
      setBusy(true);
      setTranslateError(null);
      try {
        const res = await translateText(
          text,
          settings.targetLang,
          settings.tier,
          settings.tier === 'local',
          settings.routerThreshold,
          {
            gatewayUrl: settings.gatewayUrl,
            prefs: settings.translatePrefs,
            sourceLang: settings.sourceLang,
            bidirectionalZhEn: settings.bidirectionalZhEn,
            dsPolicy: settings.dsPolicy,
            customPolicy: settings.customPolicy,
          }
        );
        if (!res.ok) {
          const errMsg = res.error || '翻译失败，请重试';
          setTranslateError(errMsg);
          notify(errMsg, 'warn');
          return null;
        }
        const entry: TranslationEntry = { ...res, id: `t-${Date.now()}`, at: Date.now() };
        setHistory((prev) =>
          [entry, ...prev.filter((h) => !(h.sourceText === entry.sourceText && h.targetLang === entry.targetLang))].slice(0, 20)
        );
        return entry;
      } finally {
        setBusy(false);
      }
    },
    [notify, settings]
  );

  const sendToChannel = useCallback(
    async (entry: TranslationEntry, channelOverride?: SendChannel): Promise<SendChannel | null> => {
      const targetChannel = channelOverride || settings.sendChannel || 'team';
      if (!rustplus.connected) {
        notify(`先连接 Rust+ 才能发到${CHANNEL_LABEL[targetChannel]}频道`, 'warn');
        return null;
      }
      const prefix = settings.translatePrefs.autoSendPrefix.trim();
      const outgoingText = prefix ? `${prefix} ${entry.translatedText}` : entry.translatedText;
      try {
        const res = await sendClanMessage(outgoingText, targetChannel);
        const used = (res.channel as SendChannel) || targetChannel;
        setHistory((prev) =>
          prev.map((h) => (h.id === entry.id ? { ...h, sent: true, sentChannel: used } : h))
        );
        notify(`已发到${CHANNEL_LABEL[used] ?? used}频道`, 'success');
        return used;
      } catch (err) {
        notify(err instanceof Error ? err.message : '发送到游戏频道失败', 'warn');
        return null;
      }
    },
    [notify, rustplus.connected, settings.sendChannel, settings.translatePrefs.autoSendPrefix]
  );

  const lookupMember = useCallback((steamId: string) => {
    setPlayerReq({ query: steamId, nonce: Date.now() });
    setView('player');
  }, []);

  const navIndex = NAV.findIndex((n) => n.id === view);
  const isDeploying =
    deploy.stage === 'checking' ||
    deploy.stage === 'downloading' ||
    deploy.stage === 'verifying' ||
    deploy.stage === 'starting';
  const envMissing = engine?.engineAvailable === false;
  const isSettingEnv =
    envBusy ||
    envSetup.stage === 'checking' ||
    envSetup.stage === 'downloading' ||
    envSetup.stage === 'extracting';

  return (
    <div class={`app ${isNative ? 'is-native' : 'is-preview'}`}>
      <div class={`frame frame-full ${frameless ? 'has-titlebar' : ''}`} key="full">
        {frameless && (
          <TitleBar
            engine={engine}
            rustplus={rustplus}
            t={t}
            envMissing={envMissing}
            envBusy={isSettingEnv}
            envPercent={envSetup.percent}
            onOpenEnvSetup={() => setEnvModalOpen(true)}
            onOpenGuide={openOnboarding}
            onRequestClose={handleRequestClose}
          />
        )}
        {!frameless && (
          <button
            type="button"
            data-guide="guide-trigger"
            class="guide-fab"
            aria-label={t('tb.guideTip')}
            title={t('tb.guideTip')}
            onClick={openOnboarding}
          >
            <Icon name="help" size={14} />
            <span>{t('tb.guideBtn')}</span>
          </button>
        )}
        <div class="frame-body">
          <nav class="rail" aria-label="主导航" data-tauri-drag-region>
            <div class="logo" aria-label="ScrapBox">
              <img src="/logo.png" alt="ScrapBox" class="logo-img" />
            </div>
            <div class="rail-items" style={`--rail-i:${navIndex}`}>
              <span class="rail-indicator" aria-hidden="true" />
              {NAV.map((n) => (
                <button
                  key={n.id}
                  type="button"
                  data-guide={`nav-${n.id}`}
                  class={`rail-btn ${view === n.id ? 'is-active' : ''}`}
                  aria-current={view === n.id ? 'page' : undefined}
                  onClick={() => setView(n.id)}
                >
                  <Icon name={n.icon} size={20} />
                  <span>{t(n.labelKey)}</span>
                  {n.id === 'rustplus' && <span class={`rail-dot ${rustplus.connected ? 'is-on' : ''}`} aria-hidden="true" />}
                  {n.id === 'minimap' && minimapEnabled && <span class="rail-dot is-on" aria-hidden="true" />}
                </button>
              ))}
            </div>

            <div class="rail-bottom-dock" aria-label="本机环境与模型快捷控制">
              <span class="rail-divider" aria-hidden="true" />
              <button
                type="button"
                data-guide="env"
                class={`rail-btn rail-action ${isSettingEnv ? 'is-deploying' : envMissing ? 'is-accent' : ''}`}
                title={
                  isSettingEnv
                    ? `${envSetup.detail || '正在配置环境…'} (${envSetup.percent}%)`
                    : envMissing
                      ? t('tb.envMissingTip')
                      : t('tb.envTip')
                }
                onClick={() => setEnvModalOpen(true)}
              >
                {isSettingEnv ? (
                  <>
                    <span class="spinner" />
                    <span class="mono-num">{envSetup.percent}%</span>
                    <span class="rail-progress" style={`--p:${envSetup.percent}%`} aria-hidden="true" />
                  </>
                ) : (
                  <>
                    <Icon name="gear" size={18} />
                    {envMissing && <span class="rail-dot is-busy" aria-hidden="true" />}
                    <span>{t('nav.env')}</span>
                  </>
                )}
              </button>

              <button
                type="button"
                data-guide="deploy"
                class={`rail-btn rail-action ${isDeploying ? 'is-deploying' : !engine?.installed ? 'is-accent' : ''}`}
                disabled={engineBusy && !isDeploying}
                title={
                  isDeploying
                    ? `${deploy.detail || '正在部署…'}（点击查看下载详情或取消）`
                    : engine?.installed
                      ? '校验并更新本机翻译模型'
                      : '一键部署本机翻译模型 (1.21 GB)'
                }
                onClick={isDeploying ? () => setView('models') : () => void deployLocalModel()}
              >
                {isDeploying ? (
                  <>
                    <span class="spinner" />
                    <span class="mono-num">{deploy.percent}%</span>
                    <span class="rail-progress" style={`--p:${deploy.percent}%`} aria-hidden="true" />
                  </>
                ) : (
                  <>
                    <Icon name="zap" size={18} />
                    <span>{engine?.installed ? t('nav.update') : t('nav.deploy')}</span>
                  </>
                )}
              </button>

              <button
                type="button"
                class={`rail-btn rail-action ${engine?.running ? 'is-running' : ''}`}
                disabled={engineBusy}
                title={
                  engine?.running
                    ? '点击关闭本机翻译模型 (127.0.0.1:18080)'
                    : engine?.installed
                      ? '点击开启本机翻译模型 (127.0.0.1:18080)'
                      : '尚未部署本机模型，请先点击上方「部署」'
                }
                onClick={toggleLocalModel}
              >
                <Icon name="power" size={18} />
                <span
                  class={`rail-dot ${engine?.running ? 'is-on' : isDeploying ? 'is-busy' : ''}`}
                  aria-hidden="true"
                />
                <span>{engine?.running ? t('nav.running') : engine?.installed ? t('nav.stopped') : t('nav.undeployed')}</span>
              </button>
            </div>
          </nav>

          <main class="main">
            <div class={`view ${view === 'rustplus' ? 'is-active' : 'is-hidden'}`} key="rustplus">
              <RustPlusView
                active={view === 'rustplus'}
                settings={settings}
                rustplus={rustplus}
                minimapEnabled={minimapEnabled}
                t={t}
                onUpdateSettings={updateSettings}
                onRustPlusChange={applyRustPlusState}
                onLookupMember={lookupMember}
                onOpenMinimap={() => setView('minimap')}
                onNotify={notify}
              />
            </div>
            <div class={`view ${view === 'minimap' ? 'is-active' : 'is-hidden'}`} key="minimap">
              <MinimapView
                active={view === 'minimap'}
                rustplus={rustplus}
                onNotify={notify}
                onGoRustPlus={() => setView('rustplus')}
                onMinimapEnabledChange={setMinimapEnabled}
              />
            </div>
            <div class={`view ${view === 'player' ? 'is-active' : 'is-hidden'}`} key="player">
              <PlayerView request={playerReq} rustplus={rustplus} inputRef={playerInput} t={t} onNotify={notify} />
            </div>
            <div class={`view ${view === 'translate' ? 'is-active' : 'is-hidden'}`} key="translate">
              <TranslateView
                settings={settings}
                engine={engine}
                deploy={deploy}
                engineBusy={engineBusy}
                connected={rustplus.connected}
                clanName={rustplus.clanName}
                busy={busy}
                translateError={translateError}
                history={history}
                backendTranslateCfg={backendTranslateCfg}
                inputRef={translateInput}
                t={t}
                onTranslate={translate}
                onClearTranslateError={() => setTranslateError(null)}
                onSend={sendToChannel}
                onUpdateSettings={updateSettings}
                onBackendTranslateCfgChange={setBackendTranslateCfg}
                onEngineChange={setEngine}
                onDeployLocal={() => deployLocalModel()}
                onCancelLocalDeploy={cancelLocalModelDeploy}
                onToggleLocalEngine={toggleLocalModel}
                onNotify={notify}
              />
            </div>
            <div class={`view ${view === 'bot' ? 'is-active' : 'is-hidden'}`} key="bot">
              <BotView
                active={view === 'bot'}
                rustplus={rustplus}
                engine={engine}
                settings={settings}
                backendTranslateCfg={backendTranslateCfg}
                t={t}
                onNotify={notify}
                onGoRustPlus={() => setView('rustplus')}
              />
            </div>
            <div class={`view ${view === 'instrument' ? 'is-active' : 'is-hidden'}`} key="instrument">
              <InstrumentView active={view === 'instrument'} onNotify={notify} />
            </div>
            <div class={`view ${view === 'models' ? 'is-active' : 'is-hidden'}`} key="models">
              <ModelsUpgradeView
                active={view === 'models'}
                settings={settings}
                engine={engine}
                systemInfo={systemInfo}
                deploy={deploy}
                engineBusy={engineBusy}
                envSetup={envSetup}
                envBusy={isSettingEnv}
                t={t}
                onUpdateSettings={updateSettings}
                onEngineChange={setEngine}
                onSystemInfoChange={setSystemInfo}
                onDeployLocal={deployLocalModel}
                onCancelLocalDeploy={cancelLocalModelDeploy}
                onToggleLocalEngine={toggleLocalModel}
                onOpenEnvSetup={() => setEnvModalOpen(true)}
                onNotify={notify}
              />
            </div>
          </main>
        </div>
      </div>

      <EnvSetupModal
        open={envModalOpen}
        gatewayUrl={settings.gatewayUrl}
        settings={settings}
        uiLang={uiLang}
        engine={engine}
        deploy={deploy}
        envSetup={envSetup}
        envBusy={isSettingEnv}
        t={t}
        onClose={closeEnvModal}
        onChangeUiLang={handleChangeUiLang}
        onUpdateSettings={updateSettings}
        onRunEnvSetup={runOneClickEnvSetup}
        onEngineChange={setEngine}
        onNotify={notify}
      />

      <CloseConfirmModal
        open={closeModalOpen}
        t={t}
        onCancel={cancelCloseModal}
        onConfirm={handleConfirmClose}
      />

      <OnboardingModal
        open={onboardingOpen}
        t={t}
        onClose={closeOnboarding}
        onNavigate={setView}
      />

      <ToastStack items={toasts} />
    </div>
  );
}
