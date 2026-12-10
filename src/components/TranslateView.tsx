import { useEffect, useRef, useState } from 'preact/hooks';
import {
  adminControlGateway,
  benchLocalEngine,
  checkGatewayStatus,
  getVaultStatus,
  normalizeGatewayUrl,
  reconnectGatewaySession,
  removeLocalModel,
  restartLocalEngine,
  saveTranslateBackendConfig,
  testCustomApiConnection,
} from '../api';
import { LANG_LABEL, SOURCE_LANG_LABEL, TIER_INFO } from '../format';
import type { I18nKey } from '../i18n';
import { DEFAULT_TRANSLATE_PREFS } from '../store';
import type {
  CustomApiPolicy,
  CustomApiTestResult,
  DeployProgress,
  DsRoutePolicy,
  GatewayStatus,
  LocalEngineStatus,
  SendChannel,
  Settings,
  SourceLang,
  TargetLang,
  TranslateBackendConfig,
  TranslatePrefs,
  TranslateResult,
  TranslateStyle,
  TranslationTier,
  VaultStatus,
} from '../types';
import { Icon } from './Icon';
import { Segmented } from './Segmented';

export type TranslationEntry = TranslateResult & { id: string; at: number; sent?: boolean; sentChannel?: SendChannel };
type Notify = (msg: string, kind?: 'info' | 'success' | 'warn') => void;

const TARGET_LANGS = Object.keys(LANG_LABEL) as TargetLang[];
const SOURCE_LANGS = Object.keys(SOURCE_LANG_LABEL) as SourceLang[];
const CHANNEL_OPTIONS: Array<{ value: SendChannel; label: string }> = [
  { value: 'team', label: '队伍' },
  { value: 'clan', label: '战队' },
  { value: 'auto', label: '自动' },
];

const QUICK_PAIRS: Array<{ label: string; src: SourceLang; dst: TargetLang }> = [
  { label: '英 → 中', src: 'en', dst: 'zh-CN' },
  { label: '中 → 英', src: 'zh-CN', dst: 'en' },
  { label: '俄 → 中', src: 'ru', dst: 'zh-CN' },
  { label: '中 → 俄', src: 'zh-CN', dst: 'ru' },
  { label: '日 → 中', src: 'ja', dst: 'zh-CN' },
  { label: '韩 → 中', src: 'ko', dst: 'zh-CN' },
];

const STYLE_OPTIONS: Array<{ value: TranslateStyle; label: string }> = [
  { value: 'tactical', label: '简洁报点' },
  { value: 'casual', label: '自然口语' },
  { value: 'literal', label: '准确直译' },
  { value: 'polite', label: '礼貌交流' },
];

const DS_POLICY_OPTIONS: Array<{ value: DsRoutePolicy; label: string }> = [
  { value: 'smart', label: '智能路由（本机优先 + 难句 DS 精译）' },
  { value: 'always', label: '全程官方 DS API' },
];

const CUSTOM_POLICY_OPTIONS: Array<{ value: CustomApiPolicy; label: string }> = [
  { value: 'always', label: '全程自定义 API' },
  { value: 'smart', label: '本机优先 + 难句自填优化' },
];

const CUSTOM_API_PRESETS: Array<{ label: string; baseUrl: string; model: string }> = [
  { label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  { label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  { label: '硅基流动', baseUrl: 'https://api.siliconflow.cn/v1', model: 'Qwen/Qwen2.5-7B-Instruct' },
  { label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', model: 'deepseek/deepseek-chat' },
  { label: '本机 Ollama', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:7b' },
];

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
      return '可用';
    case 'paused_by_admin':
      return '服务端已暂停';
    case 'kill_switch':
      return '已停用';
    case 'daily_budget_exhausted':
      return '今日额度用尽';
    case 'upstream_not_configured':
      return '未配置密钥';
    default:
      return reason || '未知';
  }
}

interface TranslateViewProps {
  settings: Settings;
  engine: LocalEngineStatus | null;
  deploy: DeployProgress;
  engineBusy: boolean;
  connected: boolean;
  clanName?: string;
  busy: boolean;
  translateError: string | null;
  history: TranslationEntry[];
  backendTranslateCfg: TranslateBackendConfig | null;
  inputRef?: { current: HTMLTextAreaElement | null };
  t: (key: I18nKey, vars?: Record<string, string | number>) => string;
  onTranslate: (text: string) => Promise<TranslationEntry | null>;
  onClearTranslateError: () => void;
  onSend: (entry: TranslationEntry, channelOverride?: SendChannel) => Promise<SendChannel | null>;
  onUpdateSettings: (patch: Partial<Settings>) => void;
  onBackendTranslateCfgChange: (next: TranslateBackendConfig) => void;
  onEngineChange: (next: LocalEngineStatus) => void;
  onDeployLocal: () => Promise<void>;
  onCancelLocalDeploy: () => Promise<void>;
  onToggleLocalEngine: () => Promise<void>;
  onNotify: Notify;
}

export function TranslateView(props: TranslateViewProps) {
  const {
    settings,
    engine,
    translateError,
    backendTranslateCfg,
    t,
    onClearTranslateError,
    onUpdateSettings,
    onBackendTranslateCfgChange,
    onDeployLocal,
    onToggleLocalEngine,
    onNotify,
  } = props;
  const [swapSpin, setSwapSpin] = useState(0);
  const customApiCardRef = useRef<HTMLElement | null>(null);
  const customApiKeyInputRef = useRef<HTMLInputElement | null>(null);

  const focusCustomApi = () => {
    customApiCardRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    window.setTimeout(() => customApiKeyInputRef.current?.focus(), 220);
  };

  const selectSourceLang = (l: SourceLang) => {
    if (l !== 'auto' && l === settings.targetLang) {
      const fallbackTarget: TargetLang =
        settings.sourceLang !== 'auto' && settings.sourceLang !== l
          ? settings.sourceLang
          : l === 'zh-CN'
            ? 'en'
            : 'zh-CN';
      onUpdateSettings({ bidirectionalZhEn: false, sourceLang: l, targetLang: fallbackTarget });
      return;
    }
    onUpdateSettings({ bidirectionalZhEn: false, sourceLang: l });
  };

  const selectTargetLang = (l: TargetLang) => {
    if (l === settings.sourceLang) {
      const fallbackSource: SourceLang =
        settings.targetLang !== l ? settings.targetLang : l === 'zh-CN' ? 'en' : 'zh-CN';
      onUpdateSettings({ bidirectionalZhEn: false, sourceLang: fallbackSource, targetLang: l });
      return;
    }
    onUpdateSettings({ bidirectionalZhEn: false, targetLang: l });
  };

  const swapDirection = () => {
    setSwapSpin((s) => s + 1);
    if (settings.bidirectionalZhEn) {
      onUpdateSettings({ bidirectionalZhEn: false, sourceLang: 'en', targetLang: 'zh-CN' });
      return;
    }
    const curTarget = settings.targetLang;
    const effectiveSource: TargetLang =
      settings.sourceLang !== 'auto'
        ? settings.sourceLang
        : curTarget === 'zh-CN'
          ? 'en'
          : 'zh-CN';
    const nextSource: SourceLang = curTarget;
    const nextTarget: TargetLang = effectiveSource === curTarget ? (curTarget === 'zh-CN' ? 'en' : 'zh-CN') : effectiveSource;
    onUpdateSettings({ sourceLang: nextSource, targetLang: nextTarget });
  };

  return (
    <div class="page page-scroll">
      <header class="page-head">
        <div>
          <h1>{t('tr.title')}</h1>
          <p>{t('tr.subtitle')}</p>
        </div>
        <Segmented
          label={t('tr.tierLabel')}
          value={settings.tier}
          onChange={(v: TranslationTier) => onUpdateSettings({ tier: v })}
          options={(Object.keys(TIER_INFO) as TranslationTier[]).map((tier) => ({
            value: tier,
            label: t(`tr.tier.${tier}` as I18nKey),
          }))}
        />
      </header>

      <section class="card lang-pair-card">
        <div class="lang-pair-bar">
          <div class="lang-select-group">
            <span class="lang-select-label">{t('tr.srcLang')}</span>
            <div class="lang-pills" role="radiogroup" aria-label={t('tr.srcLang')}>
              {SOURCE_LANGS.map((l) => (
                <button
                  key={l}
                  type="button"
                  role="radio"
                  aria-checked={!settings.bidirectionalZhEn && settings.sourceLang === l}
                  class={`lang-pill ${!settings.bidirectionalZhEn && settings.sourceLang === l ? 'is-active' : ''}`}
                  onClick={() => selectSourceLang(l)}
                >
                  {SOURCE_LANG_LABEL[l]}
                </button>
              ))}
            </div>
          </div>

          <button
            type="button"
            class="lang-swap-btn"
            title="互换翻译方向"
            aria-label="互换源语言与目标语言"
            onClick={swapDirection}
          >
            <span key={swapSpin} class="lang-swap-glyph">
              <Icon name="swap" size={16} />
            </span>
          </button>

          <div class="lang-select-group">
            <span class="lang-select-label">{t('tr.dstLang')}</span>
            <div class="lang-pills" role="radiogroup" aria-label={t('tr.dstLang')}>
              {TARGET_LANGS.map((l) => (
                <button
                  key={l}
                  type="button"
                  role="radio"
                  aria-checked={!settings.bidirectionalZhEn && settings.targetLang === l}
                  class={`lang-pill ${!settings.bidirectionalZhEn && settings.targetLang === l ? 'is-active' : ''}`}
                  onClick={() => selectTargetLang(l)}
                >
                  {LANG_LABEL[l]}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div class="lang-presets">
          <button
            type="button"
            aria-pressed={settings.bidirectionalZhEn}
            class={`chip lang-bi-btn ${settings.bidirectionalZhEn ? 'is-active' : ''}`}
            title={t('tr.biIdleHint')}
            onClick={() => onUpdateSettings({ bidirectionalZhEn: !settings.bidirectionalZhEn })}
          >
            <Icon name="swap" size={13} />
            <span>{t('tr.biBtn')}</span>
          </button>
          <span class="muted">{t('tr.presets')}</span>
          {QUICK_PAIRS.map((p) => {
            const active = !settings.bidirectionalZhEn && settings.sourceLang === p.src && settings.targetLang === p.dst;
            return (
              <button
                key={p.label}
                type="button"
                class={`chip ${active ? 'is-selected' : ''}`}
                onClick={() => onUpdateSettings({ bidirectionalZhEn: false, sourceLang: p.src, targetLang: p.dst })}
              >
                {p.label}
              </button>
            );
          })}
          <div class="lang-channel-pick">
            <span class="muted">{t('tr.sendTarget')}</span>
            <Segmented
              size="sm"
              label={t('tr.sendTarget')}
              value={settings.sendChannel}
              onChange={(sendChannel: SendChannel) => onUpdateSettings({ sendChannel })}
              options={CHANNEL_OPTIONS}
            />
          </div>
        </div>
      </section>

      {translateError && (
        <div class="tr-error-card" role="alert">
          <div class="tr-error-head">
            <Icon name="alert" size={16} />
            <b>翻译服务提醒</b>
          </div>
          <p>{translateError}</p>
          <div class="row-actions">
            {(translateError.includes('本机翻译模型') || translateError.includes('本地引擎')) &&
              (!engine?.installed ? (
                <button type="button" class="btn btn-primary btn-sm" onClick={onDeployLocal}>
                  <Icon name="zap" size={13} />
                  一键部署本机模型
                </button>
              ) : !engine.running ? (
                <button type="button" class="btn btn-primary btn-sm" onClick={onToggleLocalEngine}>
                  <Icon name="power" size={13} />
                  开启本机模型
                </button>
              ) : null)}
            {(translateError.includes('API Key') || translateError.includes('自定义 API')) && (
              <button type="button" class="btn btn-primary btn-sm" onClick={focusCustomApi}>
                <Icon name="wand" size={13} />
                前往填写 API
              </button>
            )}
            <button type="button" class="btn btn-ghost btn-sm" onClick={onClearTranslateError}>
              关闭提示
            </button>
          </div>
        </div>
      )}

      <div class="tr-cards-stack">
        <div class="grid-2 tr-cards-row">
          <EngineCard {...props} />
          <ServerTranslateCard settings={settings} t={t} onUpdateSettings={onUpdateSettings} onNotify={onNotify} />
        </div>

        <div class="grid-2 tr-cards-row">
          <CustomApiCard
            settings={settings}
            backendCfg={backendTranslateCfg}
            cardRef={customApiCardRef}
            keyInputRef={customApiKeyInputRef}
            t={t}
            onUpdateSettings={onUpdateSettings}
            onBackendCfgChange={onBackendTranslateCfgChange}
            onNotify={onNotify}
          />
          <TranslatePrefsCard settings={settings} t={t} onUpdateSettings={onUpdateSettings} onNotify={onNotify} />
        </div>
      </div>
    </div>
  );
}

function ServerTranslateCard({
  settings,
  t,
  onUpdateSettings,
  onNotify,
}: Pick<TranslateViewProps, 'settings' | 't' | 'onUpdateSettings' | 'onNotify'>) {
  const [gw, setGw] = useState<GatewayStatus | null>(null);
  const [vault, setVault] = useState<VaultStatus | null>(null);
  const [gwError, setGwError] = useState('');
  const [busy, setBusy] = useState(false);
  const [adminToken, setAdminToken] = useState('');

  const prefs = settings.translatePrefs;
  const hostLabel = normalizeGatewayUrl(settings.gatewayUrl).replace(/^https?:\/\//, '');

  const refresh = async (silent = false) => {
    setBusy(true);
    setGwError('');
    try {
      const [status, v] = await Promise.all([checkGatewayStatus(settings.gatewayUrl), getVaultStatus()]);
      setGw(status);
      setVault(v);
      if (!silent) onNotify(`服务器连接正常 (${status.pingMs}ms)`, 'success');
    } catch (err) {
      setGw(null);
      const msg = err instanceof Error ? err.message : '无法连接中转服务器';
      setGwError(msg);
      if (!silent) onNotify(msg, 'warn');
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    void refresh(true);
  }, [settings.gatewayUrl]);

  const toggleCloud = () => {
    const next = !prefs.cloudEnabled;
    onUpdateSettings({ translatePrefs: { ...prefs, cloudEnabled: next } });
    onNotify(next ? '已开启服务器云端翻译' : '已关闭服务器云端翻译，仅用本机', next ? 'success' : 'info');
  };

  const reconnect = async () => {
    if (busy) return;
    setBusy(true);
    setGwError('');
    try {
      const res = await reconnectGatewaySession(settings.gatewayUrl);
      setGw(res.status);
      setVault(res.vault);
      onNotify(`已刷新会话并重连 (${res.status.pingMs}ms)`, 'success');
    } catch (err) {
      const msg = err instanceof Error ? err.message : '重连失败';
      setGwError(msg);
      onNotify(msg, 'warn');
    } finally {
      setBusy(false);
    }
  };

  const runAdmin = async (action: 'enable' | 'disable' | 'reload' | 'restart') => {
    if (busy) return;
    setBusy(true);
    try {
      const next = await adminControlGateway(settings.gatewayUrl, adminToken, action);
      setGw(next);
      setGwError('');
      const label =
        action === 'enable'
          ? '服务端云端翻译已开启'
          : action === 'disable'
            ? '服务端云端翻译已全局暂停'
            : action === 'reload'
              ? '服务端配置已热重载'
              : '服务端网关已完成重启';
      onNotify(label, 'success');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '服务端控制失败', 'warn');
    } finally {
      setBusy(false);
    }
  };

  const badge = !prefs.cloudEnabled
    ? { cls: '', text: '已关闭' }
    : gwError
      ? { cls: 'tag-warn', text: '离线' }
      : gw?.cloudAvailable
        ? { cls: 'tag-ok', text: `在线 · ${gw.pingMs}ms` }
        : gw
          ? { cls: 'tag-warn', text: gatewayReasonText(gw.cloudReason) }
          : { cls: '', text: '检测中…' };

  return (
    <section class={`card server-ctrl-card tr-card-equal ${settings.tier === 'hybrid' ? 'is-mode-active' : ''}`}>
      <header class="card-head">
        <h3 class="head-with-icon">
          <Icon name="server" size={16} />
          {t('tr.serverCtrlTitle')}
        </h3>
        <span class={`tag ${badge.cls}`}>{badge.text}</span>
      </header>

      <div class="pref-block">
        <span class="pref-label">DS API 路由策略</span>
        <Segmented
          size="sm"
          label="DS API 路由策略"
          value={settings.dsPolicy}
          onChange={(dsPolicy: DsRoutePolicy) => onUpdateSettings({ dsPolicy })}
          options={DS_POLICY_OPTIONS}
        />
      </div>

      <p class="muted">
        当前节点 <code class="gw-host">{hostLabel}</code> ·{' '}
        {prefs.cloudEnabled
          ? settings.dsPolicy === 'always'
            ? '所有句子直连官方 DeepSeek API 网关翻译'
            : '本机模型毫秒响应，难句自动交由官方 DeepSeek API 精译'
          : '已关闭在线翻译请求'}
      </p>

      <div class="mini-stats">
        <div>
          <span>云端模型</span>
          <b>{gw?.model || 'deepseek-chat'}</b>
        </div>
        <div>
          <span>服务端状态</span>
          <b>{gw ? gatewayReasonText(gw.cloudReason) : gwError ? '不可达' : '…'}</b>
        </div>
        <div>
          <span>会话令牌</span>
          <b>{vault?.hasGatewayToken ? '已激活' : '未激活'}</b>
        </div>
        <div>
          <span>运行时长</span>
          <b>{gw ? formatUptime(gw.uptimeSec) : '—'}</b>
        </div>
      </div>

      {gwError && <p class="engine-off">{gwError}</p>}

      <div class="tr-card-footer">
        <div class="row-actions">
          <button type="button" class={`btn ${prefs.cloudEnabled ? 'btn-ghost' : 'btn-primary'}`} onClick={toggleCloud}>
            <Icon name="power" size={15} />
            {prefs.cloudEnabled ? '关闭服务器翻译' : '开启服务器翻译'}
          </button>
          <button type="button" class="btn btn-ghost" disabled={busy} onClick={reconnect}>
            <Icon name="refresh" size={15} />
            重启连接
          </button>
          <button type="button" class="btn btn-ghost" disabled={busy} onClick={() => refresh(false)}>
            刷新状态
          </button>
        </div>

        <details class="gw-admin">
          <summary>
            <Icon name="chevron" size={14} />
            服务端全局控制（服主管理员）
            {gw && <span class="muted">{gw.adminConfigured ? '已启用口令' : '未设置口令'}</span>}
          </summary>
          <div class="gw-admin-body">
            <input
              type="password"
              class="input"
              placeholder="输入服务器 ADMIN_TOKEN（仅本次页面会话有效）"
              value={adminToken}
              onInput={(e) => setAdminToken((e.target as HTMLInputElement).value)}
            />
            <div class="row-actions">
              <button type="button" class="btn btn-ghost" disabled={busy} onClick={() => runAdmin('enable')}>
                服务端开启
              </button>
              <button type="button" class="btn btn-ghost" disabled={busy} onClick={() => runAdmin('disable')}>
                服务端暂停
              </button>
              <button type="button" class="btn btn-ghost" disabled={busy} onClick={() => runAdmin('reload')}>
                热重载配置
              </button>
              <button type="button" class="btn btn-text-danger" disabled={busy} onClick={() => runAdmin('restart')}>
                重启网关进程
              </button>
            </div>
          </div>
        </details>
      </div>
    </section>
  );
}

function CustomApiCard({
  settings,
  backendCfg,
  cardRef,
  keyInputRef,
  t,
  onUpdateSettings,
  onBackendCfgChange,
  onNotify,
}: {
  settings: Settings;
  backendCfg: TranslateBackendConfig | null;
  cardRef: { current: HTMLElement | null };
  keyInputRef: { current: HTMLInputElement | null };
  t: TranslateViewProps['t'];
  onUpdateSettings: TranslateViewProps['onUpdateSettings'];
  onBackendCfgChange: TranslateViewProps['onBackendTranslateCfgChange'];
  onNotify: Notify;
}) {
  const [baseUrl, setBaseUrl] = useState(backendCfg?.customBaseUrl || '');
  const [apiKey, setApiKey] = useState('');
  const [model, setModel] = useState(backendCfg?.customModel || '');
  const [showKey, setShowKey] = useState(false);
  const [busy, setBusy] = useState(false);
  const [testResult, setTestResult] = useState<CustomApiTestResult | null>(null);
  const lastSyncedRef = useRef<{ baseUrl: string; model: string } | null>(null);

  useEffect(() => {
    if (!backendCfg) return;
    const nextBase = backendCfg.customBaseUrl || '';
    const nextModel = backendCfg.customModel || '';
    if (!lastSyncedRef.current) {
      setBaseUrl(nextBase);
      setModel(nextModel);
      lastSyncedRef.current = { baseUrl: nextBase, model: nextModel };
      return;
    }
    setBaseUrl((prev) => (prev === lastSyncedRef.current?.baseUrl ? nextBase : prev));
    setModel((prev) => (prev === lastSyncedRef.current?.model ? nextModel : prev));
    lastSyncedRef.current = { baseUrl: nextBase, model: nextModel };
  }, [backendCfg?.customBaseUrl, backendCfg?.customModel]);

  const applyPreset = (preset: { label: string; baseUrl: string; model: string }) => {
    setBaseUrl(preset.baseUrl);
    setModel(preset.model);
    setTestResult(null);
  };

  const handleSave = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const saved = await saveTranslateBackendConfig({
        customBaseUrl: baseUrl.trim(),
        customModel: model.trim(),
        ...(apiKey.trim() ? { customApiKey: apiKey.trim() } : {}),
      });
      lastSyncedRef.current = { baseUrl: saved.customBaseUrl || '', model: saved.customModel || '' };
      setBaseUrl(saved.customBaseUrl || '');
      setModel(saved.customModel || '');
      setApiKey('');
      onBackendCfgChange(saved);
      onNotify('自定义 API 配置已加密保存', 'success');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '保存自定义 API 配置失败', 'warn');
    } finally {
      setBusy(false);
    }
  };

  const handleTest = async () => {
    if (busy) return;
    setBusy(true);
    setTestResult(null);
    try {
      const res = await testCustomApiConnection({
        baseUrl: baseUrl.trim() || undefined,
        apiKey: apiKey.trim() || undefined,
        model: model.trim() || undefined,
      });
      setTestResult(res);
      if (res.ok) {
        onNotify(`自定义 API 连通正常 (${res.latencyMs}ms)`, 'success');
      } else {
        onNotify(res.error || '自定义 API 测试失败', 'warn');
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : '自定义 API 测试失败';
      setTestResult({
        ok: false,
        endpoint: baseUrl.trim(),
        model: model.trim(),
        translatedText: '',
        latencyMs: 0,
        error: msg,
      });
      onNotify(msg, 'warn');
    } finally {
      setBusy(false);
    }
  };

  const handleClearKey = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const saved = await saveTranslateBackendConfig({ clearCustomApiKey: true });
      setApiKey('');
      setTestResult(null);
      onBackendCfgChange(saved);
      onNotify('已清除本地保存的自定义 API 密钥', 'info');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '清除密钥失败', 'warn');
    } finally {
      setBusy(false);
    }
  };

  const hasSavedKey = Boolean(backendCfg?.hasCustomApiKey);
  const keyPlaceholder = hasSavedKey
    ? `已加密保存 ${backendCfg?.maskedCustomApiKey || '••••'}，留空保持不变`
    : '输入 sk-... 或 OpenAI 兼容接口密钥';

  return (
    <section
      ref={cardRef}
      class={`card custom-api-card tr-card-equal ${settings.tier === 'custom' ? 'is-mode-active' : ''}`}
    >
      <header class="card-head">
        <h3 class="head-with-icon">
          <Icon name="wand" size={16} />
          {t('tr.customApiTitle')}
        </h3>
        <span class={`tag ${hasSavedKey ? 'tag-ok' : 'tag-warn'}`}>{hasSavedKey ? '已加密保存' : '未配置密钥'}</span>
      </header>

      <div class="custom-api-presets">
        {CUSTOM_API_PRESETS.map((preset) => {
          const isSelected =
            baseUrl.trim().replace(/\/+$/, '') === preset.baseUrl && model.trim() === preset.model;
          return (
            <button
              key={preset.label}
              type="button"
              class={`chip ${isSelected ? 'is-selected' : ''}`}
              onClick={() => applyPreset(preset)}
            >
              {preset.label}
            </button>
          );
        })}
      </div>

      <div class="custom-api-fields">
        <label class="pref-block">
          <span class="pref-label">Base URL</span>
          <input
            type="url"
            class="input input-sm"
            placeholder="https://api.deepseek.com/v1"
            value={baseUrl}
            onInput={(e) => setBaseUrl((e.target as HTMLInputElement).value)}
          />
        </label>

        <div class="pref-split">
          <label class="pref-block">
            <span class="pref-label">API Key</span>
            <div class="api-key-wrap">
              <input
                ref={keyInputRef}
                type={showKey ? 'text' : 'password'}
                class="input input-sm"
                placeholder={keyPlaceholder}
                value={apiKey}
                onInput={(e) => setApiKey((e.target as HTMLInputElement).value)}
              />
              <button
                type="button"
                class="link-btn api-key-toggle"
                onClick={() => setShowKey((v) => !v)}
              >
                {showKey ? '隐藏' : '显示'}
              </button>
            </div>
          </label>

          <label class="pref-block">
            <span class="pref-label">Model 名称</span>
            <input
              type="text"
              class="input input-sm"
              placeholder="deepseek-chat"
              value={model}
              onInput={(e) => setModel((e.target as HTMLInputElement).value)}
            />
          </label>
        </div>

        <div class="pref-block">
          <span class="pref-label">自定义路由策略</span>
          <Segmented
            size="sm"
            label="自定义路由策略"
            value={settings.customPolicy}
            onChange={(customPolicy: CustomApiPolicy) => onUpdateSettings({ customPolicy })}
            options={CUSTOM_POLICY_OPTIONS}
          />
        </div>
      </div>

      {testResult && (
        <div class={`custom-api-test ${testResult.ok ? 'is-ok' : 'is-err'}`}>
          {testResult.ok ? (
            <>
              <div class="custom-api-test-head">
                <Icon name="check" size={14} />
                <b>连通成功 · {testResult.latencyMs}ms</b>
                <span class="muted mono-num">{testResult.model}</span>
              </div>
              <p class="custom-api-test-out">{testResult.translatedText}</p>
            </>
          ) : (
            <div class="custom-api-test-head">
              <Icon name="alert" size={14} />
              <span>{testResult.error || '连接测试失败'}</span>
            </div>
          )}
        </div>
      )}

      <div class="tr-card-footer">
        <div class="row-actions">
          <button type="button" class="btn btn-primary" disabled={busy} onClick={handleSave}>
            {busy ? <span class="spinner" /> : <Icon name="lock" size={15} />}
            保存配置
          </button>
          <button type="button" class="btn btn-ghost" disabled={busy} onClick={handleTest}>
            <Icon name="zap" size={15} />
            测试连通性
          </button>
          {hasSavedKey && (
            <button type="button" class="btn btn-text-danger" disabled={busy} onClick={handleClearKey}>
              清除密钥
            </button>
          )}
        </div>
        <p class="muted custom-api-note">
          密钥经 Windows DPAPI 绑定本机加密保存，直连你填写的接口，不经任何官方中转服务器。
        </p>
      </div>
    </section>
  );
}

function TranslatePrefsCard({
  settings,
  t,
  onUpdateSettings,
  onNotify,
}: Pick<TranslateViewProps, 'settings' | 't' | 'onUpdateSettings' | 'onNotify'>) {
  const [srcInput, setSrcInput] = useState('');
  const [dstInput, setDstInput] = useState('');
  const prefs = settings.translatePrefs;

  const patchPrefs = (patch: Partial<TranslatePrefs>) => {
    onUpdateSettings({ translatePrefs: { ...prefs, ...patch } });
  };

  const addGlossary = (e: Event) => {
    e.preventDefault();
    const src = srcInput.trim().slice(0, 24);
    const dst = dstInput.trim().slice(0, 24);
    if (!src || !dst) return;
    if (prefs.customGlossary.length >= 12) {
      onNotify('自定义词表最多添加 12 条', 'warn');
      return;
    }
    const next = [...prefs.customGlossary.filter((g) => g.src.toLowerCase() !== src.toLowerCase()), { src, dst }];
    patchPrefs({ customGlossary: next });
    setSrcInput('');
    setDstInput('');
  };

  const removeGlossary = (src: string) => {
    patchPrefs({ customGlossary: prefs.customGlossary.filter((g) => g.src !== src) });
  };

  const tempLabel = prefs.temperature <= 0.15 ? '严谨' : prefs.temperature <= 0.35 ? '均衡' : '灵活';

  return (
    <section class="card prefs-card prefs-card-wide">
      <header class="card-head">
        <h3 class="head-with-icon">
          <Icon name="settings" size={16} />
          {t('tr.prefsTitle')}
        </h3>
        <button
          type="button"
          class="link-btn"
          onClick={() => {
            onUpdateSettings({
              translatePrefs: { ...DEFAULT_TRANSLATE_PREFS, cloudEnabled: prefs.cloudEnabled },
            });
            onNotify('已恢复默认翻译偏好', 'info');
          }}
        >
          恢复默认
        </button>
      </header>

      <div class="pref-block">
        <span class="pref-label">语气风格</span>
        <Segmented
          size="sm"
          label="服务器翻译风格"
          value={prefs.style}
          onChange={(style: TranslateStyle) => patchPrefs({ style })}
          options={STYLE_OPTIONS}
        />
      </div>

      <div class="toggle-list">
        <label class="toggle-row">
          <div>
            <span>Rust 游戏术语优化</span>
            <small>自动识别并准确翻译游戏内物品、建筑与战斗专有名词</small>
          </div>
          <input
            type="checkbox"
            class="switch"
            checked={prefs.rustSlang}
            onChange={(e) => patchPrefs({ rustSlang: (e.target as HTMLInputElement).checked })}
          />
        </label>

        <label class="toggle-row">
          <div>
            <span>保留坐标与人名</span>
            <small>自动保留地图坐标、数字、网址与玩家名称不被改写</small>
          </div>
          <input
            type="checkbox"
            class="switch"
            checked={prefs.preserveEntities}
            onChange={(e) => patchPrefs({ preserveEntities: (e.target as HTMLInputElement).checked })}
          />
        </label>

        <label class="toggle-row">
          <div>
            <span>极简短句模式</span>
            <small>精简输出为单行短句，适合游戏内快速阅读与发送</small>
          </div>
          <input
            type="checkbox"
            class="switch"
            checked={prefs.concise}
            onChange={(e) => patchPrefs({ concise: (e.target as HTMLInputElement).checked })}
          />
        </label>
      </div>

      <div class="pref-split">
        <label class="pref-block">
          <span class="pref-label">
            表达严谨度
            <b class="mono-num">
              {tempLabel} ({prefs.temperature.toFixed(1)})
            </b>
          </span>
          <div class="range-wrap">
            <input
              type="range"
              class="range-input"
              min={0}
              max={0.6}
              step={0.1}
              value={prefs.temperature}
              onInput={(e) => patchPrefs({ temperature: Number((e.target as HTMLInputElement).value) })}
            />
          </div>
        </label>

        <label class="pref-block">
          <span class="pref-label">发到队伍前缀（选填）</span>
          <input
            type="text"
            class="input input-sm"
            maxLength={16}
            placeholder="例如 [译] 或 留空"
            value={prefs.autoSendPrefix}
            onInput={(e) => patchPrefs({ autoSendPrefix: (e.target as HTMLInputElement).value })}
          />
        </label>
      </div>

      <div class="pref-block">
        <span class="pref-label">
          自定义术语词表
          <small>{prefs.customGlossary.length}/12</small>
        </span>
        <form class="glossary-form" onSubmit={addGlossary}>
          <input
            type="text"
            class="input input-sm"
            maxLength={24}
            placeholder="原词，如 TC"
            value={srcInput}
            onInput={(e) => setSrcInput((e.target as HTMLInputElement).value)}
          />
          <input
            type="text"
            class="input input-sm"
            maxLength={24}
            placeholder="指定译文，如 领地柜"
            value={dstInput}
            onInput={(e) => setDstInput((e.target as HTMLInputElement).value)}
          />
          <button type="submit" class="btn btn-ghost btn-sm" disabled={!srcInput.trim() || !dstInput.trim()}>
            <Icon name="plus" size={14} />
            添加
          </button>
        </form>
        {prefs.customGlossary.length > 0 && (
          <div class="glossary-chips">
            {prefs.customGlossary.map((g) => (
              <span key={g.src} class="glossary-chip">
                <span>
                  {g.src} → <b>{g.dst}</b>
                </span>
                <button type="button" aria-label={`删除 ${g.src}`} onClick={() => removeGlossary(g.src)}>
                  <Icon name="close" size={12} />
                </button>
              </span>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}

function EngineCard({
  settings,
  engine,
  deploy,
  engineBusy,
  t,
  onEngineChange,
  onDeployLocal,
  onCancelLocalDeploy,
  onToggleLocalEngine,
  onNotify,
}: TranslateViewProps) {
  const [opBusy, setOpBusy] = useState(false);
  const busy = engineBusy || opBusy;
  const needed =
    settings.tier === 'local' ||
    (settings.tier === 'hybrid' && settings.dsPolicy === 'smart') ||
    (settings.tier === 'custom' && settings.customPolicy === 'smart');
  const hostLabel = normalizeGatewayUrl(settings.gatewayUrl).replace(/^https?:\/\//, '');
  const isDeploying =
    deploy.stage === 'checking' ||
    deploy.stage === 'downloading' ||
    deploy.stage === 'verifying' ||
    deploy.stage === 'starting';

  const guard = async (fn: () => Promise<void>) => {
    if (busy) return;
    setOpBusy(true);
    try {
      await fn();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '操作失败', 'warn');
    } finally {
      setOpBusy(false);
    }
  };

  const restart = () =>
    guard(async () => {
      const next = await restartLocalEngine();
      onEngineChange(next);
      onNotify('本机翻译引擎已重启', 'success');
    });

  const bench = () =>
    guard(async () => {
      const next = await benchLocalEngine();
      onEngineChange(next);
      onNotify(`测速完成：P50 ${next.p50Ms}ms`, 'success');
    });

  const remove = () =>
    guard(async () => {
      const next = await removeLocalModel();
      onEngineChange(next);
      onNotify('已删除本机模型文件', 'info');
    });

  const badge = isDeploying
    ? { cls: 'tag-warn', text: `部署中 ${deploy.percent}%` }
    : engine?.running
      ? { cls: 'tag-ok', text: '运行中' }
      : engine?.installed
        ? { cls: '', text: '已安装 · 已暂停' }
        : engine && engine.engineAvailable === false
          ? { cls: 'tag-warn', text: '缺少推理引擎' }
          : { cls: '', text: '未安装' };

  const dlMb = deploy.downloadedBytes ? (deploy.downloadedBytes / 1048576).toFixed(1) : '0.0';
  const totMb = deploy.totalBytes ? (deploy.totalBytes / 1048576).toFixed(1) : '0.0';
  const speedMb = deploy.speedBps ? (deploy.speedBps / 1048576).toFixed(1) : '0.0';

  return (
    <section
      class={`card engine-card tr-card-equal ${needed ? '' : 'is-dimmed'} ${settings.tier === 'local' ? 'is-mode-active' : ''}`}
    >
      <header class="card-head">
        <h3 class="head-with-icon">
          <Icon name="cpu" size={16} />
          {t('tr.engineTitle')}
        </h3>
        <span class={`tag ${badge.cls}`}>{badge.text}</span>
      </header>
      <p class="muted">{TIER_INFO[settings.tier].desc}</p>

      {engine?.installed ? (
        <div class="mini-stats">
          <div>
            <span>模型版本</span>
            <b>{engine.quant} ({engine.modelSizeBytes ? `${(engine.modelSizeBytes / 1073741824).toFixed(2)} GB` : '1.21 GB'})</b>
          </div>
          <div>
            <span>内存占用</span>
            <b>{engine.running ? (engine.rssMb ? `${(engine.rssMb / 1024).toFixed(2)} GB` : '运行中') : '未启动'}</b>
          </div>
          <div>
            <span>推理延迟</span>
            <b>{engine.p50Ms > 0 ? `${engine.p50Ms} ms` : engine.running ? '待测速' : '—'}</b>
          </div>
          <div>
            <span>本地端口</span>
            <b>127.0.0.1:{engine.port}</b>
          </div>
        </div>
      ) : (
        <p class="engine-off">
          {needed
            ? `尚未下载离线模型。点击下方一键从 ${hostLabel} 拉取约 1.21 GB 三语包并自动校验启动。`
            : '当前策略全程使用在线 API；如需离线或本机加速，可随时点击下方一键部署本机模型。'}
        </p>
      )}

      {engine && (
        <p class="engine-path" title={engine.modelPath}>
          引擎：<code>{engine.enginePath}</code>
        </p>
      )}

      {deploy.stage !== 'idle' && (
        <div class="deploy-box">
          <div class="progress">
            <div class="progress-track">
              <span style={`width:${deploy.percent}%`} />
            </div>
            <span class="progress-text mono-num">{deploy.percent}%</span>
          </div>
          <div class="deploy-meta">
            <span class={deploy.stage === 'error' ? 'engine-off' : 'muted'}>
              {deploy.detail}
              {deploy.stage === 'downloading' && deploy.totalBytes ? ` (${dlMb}/${totMb} MB · ${speedMb} MB/s)` : ''}
            </span>
            {isDeploying && (
              <button type="button" class="link-btn" onClick={onCancelLocalDeploy}>
                取消
              </button>
            )}
          </div>
        </div>
      )}

      <div class="tr-card-footer">
        <div class="row-actions">
          {!engine?.installed ? (
            <button type="button" class="btn btn-primary" disabled={busy} onClick={onDeployLocal}>
              <Icon name="zap" size={15} />
              {isDeploying ? '正在部署…' : '一键部署本机模型'}
            </button>
          ) : (
            <>
              <button
                type="button"
                class={`btn ${engine.running ? 'btn-ghost' : 'btn-primary'}`}
                disabled={busy || engine.engineAvailable === false}
                onClick={onToggleLocalEngine}
              >
                <Icon name="power" size={15} />
                {engine.running ? '暂停' : '开启'}
              </button>
              <button
                type="button"
                class="btn btn-ghost"
                disabled={busy || engine.engineAvailable === false}
                onClick={restart}
              >
                <Icon name="refresh" size={15} />
                重启
              </button>
              <button
                type="button"
                class="btn btn-ghost"
                disabled={busy || engine.engineAvailable === false}
                onClick={bench}
              >
                测速
              </button>
              <button type="button" class="btn btn-ghost" disabled={busy} onClick={onDeployLocal}>
                校验/更新
              </button>
              <button type="button" class="btn btn-text-danger" disabled={busy} onClick={remove}>
                删除模型
              </button>
            </>
          )}
        </div>
      </div>
    </section>
  );
}
