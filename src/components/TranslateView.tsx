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
} from '../api';
import { CHANNEL_LABEL, LANG_LABEL, ROUTE_LABEL, SOURCE_LANG_LABEL, TIER_INFO, formatTime } from '../format';
import type { I18nKey } from '../i18n';
import { DEFAULT_TRANSLATE_PREFS } from '../store';
import type {
  DeployProgress,
  GatewayStatus,
  LocalEngineStatus,
  SendChannel,
  Settings,
  SourceLang,
  TargetLang,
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

const SRC_LABEL: Record<string, string> = {
  auto: '自动识别',
  zh: '中文',
  'zh-CN': '中文',
  en: 'English',
  ru: 'Русский',
  ja: '日本語',
  ko: '한국어',
};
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

const PHRASES = ['门口有人蹲', '我被抄家了，快回来', '需要支援', '别开门', '一起去大油井', '我先下线了'];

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
  inputRef?: { current: HTMLTextAreaElement | null };
  t: (key: I18nKey, vars?: Record<string, string | number>) => string;
  onTranslate: (text: string) => Promise<TranslationEntry | null>;
  onClearTranslateError: () => void;
  onSend: (entry: TranslationEntry, channelOverride?: SendChannel) => Promise<SendChannel | null>;
  onUpdateSettings: (patch: Partial<Settings>) => void;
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
    connected,
    clanName,
    busy,
    translateError,
    history,
    inputRef,
    t,
    onTranslate,
    onClearTranslateError,
    onSend,
    onUpdateSettings,
    onDeployLocal,
    onToggleLocalEngine,
    onNotify,
  } = props;
  const [text, setText] = useState('');
  const [current, setCurrent] = useState<TranslationEntry | null>(null);
  const [swapSpin, setSwapSpin] = useState(0);
  const [queueTick, setQueueTick] = useState(0);
  const lastDir = useRef(`${settings.bidirectionalZhEn}:${settings.sourceLang}->${settings.targetLang}`);
  const pendingTranslateRef = useRef<string | null>(null);

  const run = async (t = text): Promise<TranslationEntry | null> => {
    if (!t.trim() || busy) return null;
    onClearTranslateError();
    const res = await onTranslate(t);
    if (res) setCurrent(res);
    return res;
  };

  const queueTranslate = (nextText: string) => {
    if (!nextText.trim()) return;
    pendingTranslateRef.current = nextText;
    setQueueTick((n) => n + 1);
  };

  // 消费待翻译队列：避免 busy 期间切方向或点击「反向回译」被静默丢弃
  useEffect(() => {
    if (busy) return;
    const pending = pendingTranslateRef.current;
    if (!pending || !pending.trim()) return;
    pendingTranslateRef.current = null;
    void run(pending);
  }, [busy, queueTick, settings.sourceLang, settings.targetLang, settings.bidirectionalZhEn]);

  // 切换源/目标语种或双向开关时，如果原文未变动则排队按新方向重译
  useEffect(() => {
    const dir = `${settings.bidirectionalZhEn}:${settings.sourceLang}->${settings.targetLang}`;
    if (lastDir.current !== dir) {
      lastDir.current = dir;
      if (!pendingTranslateRef.current && current && text.trim() === current.sourceText) {
        queueTranslate(current.sourceText);
      }
    }
  }, [settings.bidirectionalZhEn, settings.sourceLang, settings.targetLang]);

  const copy = async () => {
    if (!current) return;
    try {
      await navigator.clipboard.writeText(current.translatedText);
      onNotify('已复制，回游戏按 Enter 粘贴即可', 'success');
    } catch {
      onNotify(current.translatedText, 'info');
    }
  };

  const send = async (ch = settings.sendChannel) => {
    if (!current) return;
    const used = await onSend(current, ch);
    if (used) {
      setCurrent({ ...current, sent: true, sentChannel: used });
    }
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
    const backText = current?.translatedText.trim() || '';

    if (settings.bidirectionalZhEn) {
      if (backText) {
        setText(backText);
        queueTranslate(backText);
      } else {
        onUpdateSettings({ bidirectionalZhEn: false, sourceLang: 'en', targetLang: 'zh-CN' });
      }
      return;
    }

    const curTarget = settings.targetLang;
    const detected =
      current?.sourceLang && current.sourceLang !== 'auto'
        ? ((current.sourceLang === 'zh' ? 'zh-CN' : current.sourceLang) as TargetLang)
        : null;
    const effectiveSource: TargetLang =
      settings.sourceLang !== 'auto'
        ? settings.sourceLang
        : detected && TARGET_LANGS.includes(detected)
          ? detected
          : curTarget === 'zh-CN'
            ? 'en'
            : 'zh-CN';
    const nextSource: SourceLang = curTarget;
    const nextTarget: TargetLang = effectiveSource === curTarget ? (curTarget === 'zh-CN' ? 'en' : 'zh-CN') : effectiveSource;

    if (backText) {
      setText(backText);
      queueTranslate(backText);
    } else if (text.trim()) {
      queueTranslate(text.trim());
    }
    onUpdateSettings({ sourceLang: nextSource, targetLang: nextTarget });
  };

  const sendBtnLabel =
    settings.sendChannel === 'team'
      ? t('tr.sendTeam')
      : settings.sendChannel === 'clan'
        ? t('tr.sendClan')
        : t('tr.sendAuto');

  const stale = current && text.trim() !== current.sourceText;
  const hasZhInput = /[\u4e00-\u9fff]/.test(text);
  const biPreviewDir = text.trim() ? (hasZhInput ? t('tr.biZhEn') : t('tr.biEnZh')) : t('tr.biBadge');
  const sentForCurrentChannel = Boolean(
    current?.sent && (settings.sendChannel === 'auto' || current.sentChannel === settings.sendChannel)
  );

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
            title="互换翻译方向（有译文时同时填入反向译文）"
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

      <section class={`translator ${busy ? 'is-busy' : ''}`}>
        <div class="tr-pane">
          <div class="tr-head">
            <span>
              {settings.bidirectionalZhEn
                ? text.trim()
                  ? biPreviewDir
                  : t('tr.biIdleHint')
                : settings.sourceLang === 'auto'
                  ? current && !stale
                    ? `自动识别：${SRC_LABEL[current.sourceLang] ?? current.sourceLang}`
                    : '自动识别源语言'
                  : `指定源语种：${SOURCE_LANG_LABEL[settings.sourceLang]}`}
            </span>
            {text && (
              <button
                type="button"
                class="icon-btn"
                aria-label="清空"
                onClick={() => {
                  setText('');
                  setCurrent(null);
                  onClearTranslateError();
                  inputRef?.current?.focus();
                }}
              >
                <Icon name="close" size={15} />
              </button>
            )}
          </div>
          <textarea
            ref={inputRef}
            class="tr-input"
            spellcheck={false}
            value={text}
            maxLength={256}
            placeholder={t('tr.placeholder')}
            aria-label="原文"
            onInput={(e) => {
              setText((e.target as HTMLTextAreaElement).value);
              if (translateError) onClearTranslateError();
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
                e.preventDefault();
                if (e.ctrlKey || e.metaKey) {
                  void run().then(async (entry) => {
                    if (entry && connected) {
                      const used = await onSend(entry, settings.sendChannel);
                      if (used) {
                        setCurrent({ ...entry, sent: true, sentChannel: used });
                      }
                    }
                  });
                } else {
                  void run();
                }
              }
            }}
          />
          <div class="tr-foot">
            <span class="muted">{t('tr.footHint')}</span>
            <span class="muted mono-num">{text.length}/256</span>
            <button type="button" class="btn btn-primary" disabled={busy || !text.trim()} onClick={() => run()}>
              {busy ? <span class="spinner" /> : <Icon name="translate" size={16} />}
              {t('tr.btnTranslate')}
            </button>
          </div>
        </div>

        <div class="tr-pane tr-out">
          <div class="tr-head">
            <span class="tr-dir-badge">
              {settings.bidirectionalZhEn ? (
                <b>{biPreviewDir}</b>
              ) : (
                <>
                  {SOURCE_LANG_LABEL[settings.sourceLang]} → <b>{LANG_LABEL[settings.targetLang]}</b>
                </>
              )}
            </span>
            {current && (
              <button
                type="button"
                class="link-btn"
                title="把这条译文填回左侧输入框并互换方向复核"
                onClick={swapDirection}
              >
                {t('tr.btnBackTranslate')}
              </button>
            )}
          </div>
          <div class={`tr-result ${stale ? 'is-stale' : ''}`} aria-live="polite">
            {translateError ? (
              <div class="tr-error-card" role="alert">
                <div class="tr-error-head">
                  <Icon name="alert" size={16} />
                  <b>翻译未完成</b>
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
                  {translateError.includes('服务器云端翻译已关闭') && (
                    <button
                      type="button"
                      class="btn btn-primary btn-sm"
                      onClick={() => {
                        onUpdateSettings({ translatePrefs: { ...settings.translatePrefs, cloudEnabled: true } });
                        onClearTranslateError();
                        onNotify('已重新开启服务器云端翻译', 'success');
                      }}
                    >
                      <Icon name="power" size={13} />
                      开启服务器翻译
                    </button>
                  )}
                  <button type="button" class="btn btn-ghost btn-sm" onClick={() => run()}>
                    <Icon name="refresh" size={13} />
                    重试
                  </button>
                </div>
              </div>
            ) : current ? (
              <p key={current.id} class="tr-text">
                {current.translatedText}
              </p>
            ) : (
              <p class="tr-placeholder">{t('tr.outPlaceholder')}</p>
            )}
          </div>
          <div class="tr-foot">
            {current ? (
              <span class="tr-route">
                {ROUTE_LABEL[current.route]} · {(current.latencyMs / 1000).toFixed(2)}s
                {current.protectedEntities.length > 0 && (
                  <span class="kept" title="这些内容按原样保留">
                    保留 {current.protectedEntities.slice(0, 3).map((e) => <code key={e}>{e}</code>)}
                  </span>
                )}
              </span>
            ) : (
              <span />
            )}
            <div class="row-actions">
              <button type="button" class="btn btn-ghost" disabled={!current} onClick={copy}>
                <Icon name="copy" size={15} />
                {t('tr.btnCopy')}
              </button>
              <button
                type="button"
                class={`btn ${sentForCurrentChannel ? 'btn-done' : 'btn-primary'}`}
                disabled={!current || !connected}
                title={
                  connected
                    ? `发送到游戏「${CHANNEL_LABEL[settings.sendChannel]}」频道${clanName ? ` (${clanName})` : ''}`
                    : '先在 Rust+ 页面连接游戏'
                }
                onClick={() => send(settings.sendChannel)}
              >
                <Icon name={sentForCurrentChannel ? 'check' : 'send'} size={15} />
                {sentForCurrentChannel && current?.sentChannel
                  ? `已发到${CHANNEL_LABEL[current.sentChannel]}`
                  : sendBtnLabel}
              </button>
            </div>
          </div>
        </div>
      </section>

      <div class="phrases">
        <span class="muted">{t('tr.phrases')}</span>
        {PHRASES.map((p) => (
          <button
            type="button"
            key={p}
            class="chip"
            disabled={busy}
            onClick={() => {
              setText(p);
              run(p);
            }}
          >
            {p}
          </button>
        ))}
      </div>

      <div class="tr-cards-stack">
        <div class="grid-2 tr-cards-row">
          <section class="card tr-card-equal">
            <header class="card-head">
              <h3>{t('tr.recentTitle')}</h3>
              <span class="muted">{t('tr.recentHint')}</span>
            </header>
            {history.length ? (
              <ul class="history">
                {history.slice(0, 6).map((h) => (
                  <li key={h.id}>
                    <button
                      type="button"
                      class="history-row"
                      onClick={() => {
                        setText(h.sourceText);
                        setCurrent(h);
                      }}
                    >
                      <span class="history-src">{h.sourceText}</span>
                      <span class="history-dst">{h.translatedText}</span>
                      <span class="history-meta">
                        {h.sent && <Icon name="send" size={12} />}
                        {h.sentChannel ? CHANNEL_LABEL[h.sentChannel] : ''}
                        {formatTime(h.at)}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <p class="muted empty-text">{t('tr.recentEmpty')}</p>
            )}
          </section>
          <EngineCard {...props} />
        </div>

        <div class="grid-2 tr-cards-row">
          <ServerTranslateCard settings={settings} t={t} onUpdateSettings={onUpdateSettings} onNotify={onNotify} />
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
    <section class="card server-ctrl-card tr-card-equal">
      <header class="card-head">
        <h3 class="head-with-icon">
          <Icon name="server" size={16} />
          {t('tr.serverCtrlTitle')}
        </h3>
        <span class={`tag ${badge.cls}`}>{badge.text}</span>
      </header>

      <p class="muted">
        当前节点 <code class="gw-host">{hostLabel}</code> · {prefs.cloudEnabled ? '难句与「仅云端」模式将通过中转服务器在线翻译' : '已关闭在线翻译请求'}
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
    <section class="card prefs-card tr-card-equal">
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
  const needed = settings.tier !== 'cloud';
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
    <section class={`card engine-card tr-card-equal ${needed ? '' : 'is-dimmed'}`}>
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
            : '当前为仅云端模式；如需离线可用，可随时点击下方一键部署本机模型。'}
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
