import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import {
  clearRustPlusBotLogs,
  getRustPlusBotStatus,
  saveRustPlusBotConfig,
  sendRustPlusBotTest,
} from '../api';
import { CHANNEL_LABEL, LANG_LABEL, SOURCE_LANG_LABEL, formatTime } from '../format';
import type { I18nKey } from '../i18n';
import type {
  BotConfig,
  BotStatusResponse,
  BroadcastLang,
  LocalEngineStatus,
  RustPlusState,
  SendChannel,
  Settings,
  SourceLang,
  TargetLang,
  TranslateBackendConfig,
} from '../types';
import { Icon } from './Icon';
import { Segmented } from './Segmented';

type Notify = (msg: string, kind?: 'info' | 'success' | 'warn') => void;

interface BotViewProps {
  active: boolean;
  rustplus: RustPlusState;
  engine: LocalEngineStatus | null;
  settings: Settings;
  backendTranslateCfg: TranslateBackendConfig | null;
  t: (key: I18nKey, vars?: Record<string, string | number>) => string;
  onNotify: Notify;
  onGoRustPlus: () => void;
}

const CHANNEL_OPTS: Array<{ value: SendChannel; label: string }> = [
  { value: 'team', label: '队伍频道' },
  { value: 'clan', label: '战队频道' },
  { value: 'auto', label: '自动跟随' },
];

const BROADCAST_LANG_OPTS: Array<{ value: BroadcastLang; label: string }> = [
  { value: 'zh+en', label: '中文 + 英文' },
  { value: 'zh', label: '仅中文' },
  { value: 'en', label: '仅英文' },
];

const CMD_PREFIXES = ['!', '/', '.', '#'];
const MSG_PREFIX_PRESETS = [
  { label: '[SBX]', value: '[SBX]' },
  { label: '[ScrapBox]', value: '[ScrapBox]' },
  { label: '[战报]', value: '[战报]' },
  { label: '无前缀', value: '' },
];

const DIR_LABEL: Record<string, string> = {
  in: '收到',
  out: '发出',
  event: '播报',
  error: '失败',
  info: '状态',
};

const SOURCE_LANGS = Object.keys(SOURCE_LANG_LABEL) as SourceLang[];
const TARGET_LANGS = Object.keys(LANG_LABEL) as TargetLang[];
const REPLY_CHANNEL_OPTS: Array<{ value: 'same' | SendChannel; label: string }> = [
  { value: 'same', label: '原频道回复' },
  { value: 'team', label: '队伍频道' },
  { value: 'clan', label: '战队频道' },
  { value: 'auto', label: '自动跟随' },
];

function normalizeBotConfig(raw: BotConfig): BotConfig {
  const broadcastLang: BroadcastLang =
    raw.broadcastLang === 'zh' || raw.broadcastLang === 'en' || raw.broadcastLang === 'zh+en'
      ? raw.broadcastLang
      : 'zh+en';
  return {
    ...raw,
    broadcastLang,
    commands: {
      ...raw.commands,
      afkEnabled: raw.commands?.afkEnabled ?? true,
      afkAlias: raw.commands?.afkAlias ?? 'gj',
    },
    chatTranslate: {
      ...raw.chatTranslate,
      bidirectional: raw.chatTranslate?.bidirectional ?? true,
      replyChannel: raw.chatTranslate?.replyChannel || 'same',
    },
  };
}

/** 根据当前三档翻译引擎状态生成游戏内自动翻译的状态标签与说明 */
function describeBotTranslateEngine(
  settings: Settings,
  engine: LocalEngineStatus | null,
  backendCfg: TranslateBackendConfig | null
): { tagCls: string; tagText: string; hint: string } {
  const localOn = Boolean(engine?.running);
  if (settings.tier === 'local') {
    return {
      tagCls: localOn ? 'tag-ok' : 'tag-warn',
      tagText: '本机 · 离线',
      hint: localOn
        ? '自动翻译外语消息并发回游戏'
        : '请先开启本机模型',
    };
  }
  if (settings.tier === 'custom') {
    const modelName = backendCfg?.customModel?.trim() || '未指定模型';
    const hasKey = Boolean(backendCfg?.hasCustomApiKey);
    const smart = settings.customPolicy === 'smart';
    if (!hasKey && (!smart || !localOn)) {
      return {
        tagCls: 'tag-warn',
        tagText: `自定义 API · ${modelName}`,
        hint: '请先在「翻译」页填写 API Key',
      };
    }
    return {
      tagCls: 'tag-ok',
      tagText: `自定义 API · ${modelName}`,
      hint: smart
        ? '本机优先，难句交由自定义 API'
        : '始终使用自定义 API',
    };
  }
  const cloudOn = settings.translatePrefs.cloudEnabled;
  const isAlwaysDs = settings.dsPolicy === 'always';
  const policyText = isAlwaysDs ? '始终' : '智能';
  const ready = isAlwaysDs ? cloudOn : localOn || cloudOn;
  return {
    tagCls: ready ? 'tag-ok' : 'tag-warn',
    tagText: `DeepSeek · ${policyText}`,
    hint: isAlwaysDs
      ? cloudOn
        ? '使用 DeepSeek 翻译并发回游戏'
        : 'DeepSeek 已关闭，请在「翻译」页开启'
      : localOn
        ? '本机优先，难句交由 DeepSeek'
        : cloudOn
          ? '本机模型未开启，使用 DeepSeek'
          : '请开启本机模型或 DeepSeek',
  };
}

export function BotView({
  active,
  rustplus,
  engine,
  settings,
  backendTranslateCfg,
  t,
  onNotify,
  onGoRustPlus,
}: BotViewProps) {
  const [status, setStatus] = useState<BotStatusResponse | null>(null);
  const [config, setConfig] = useState<BotConfig | null>(null);
  const [saving, setSaving] = useState(false);
  const [testBusy, setTestBusy] = useState(false);
  const [customSend, setCustomSend] = useState('');
  const [editingAliases, setEditingAliases] = useState(false);
  const saveTimer = useRef<number | null>(null);
  const saveSeqRef = useRef(0);
  const focusedFieldRef = useRef<string | null>(null);
  const configRef = useRef<BotConfig | null>(null);
  configRef.current = config;

  useEffect(() => {
    return () => {
      if (saveTimer.current !== null) {
        window.clearTimeout(saveTimer.current);
      }
    };
  }, []);

  const fetchStatus = useCallback(async (syncConfig = false) => {
    try {
      const next = await getRustPlusBotStatus();
      const normalized = normalizeBotConfig(next.config);
      setStatus({ ...next, config: normalized });
      setConfig((prev) => (prev && !syncConfig ? prev : normalized));
    } catch {
      // 轮询静默忽略瞬时异常
    }
  }, []);

  useEffect(() => {
    void fetchStatus(true);
  }, [fetchStatus]);

  useEffect(() => {
    if (!active) return;
    void fetchStatus(false);
    const timer = window.setInterval(() => {
      if (!document.hidden) void fetchStatus(false);
    }, 3000);
    return () => window.clearInterval(timer);
  }, [active, fetchStatus]);

  const persistConfig = useCallback(
    (next: BotConfig, immediate = false) => {
      const normalizedNext = normalizeBotConfig(next);
      configRef.current = normalizedNext;
      setConfig(normalizedNext);
      const seq = ++saveSeqRef.current;
      if (saveTimer.current !== null) {
        window.clearTimeout(saveTimer.current);
        saveTimer.current = null;
      }
      const commit = async () => {
        setSaving(true);
        try {
          const saved = normalizeBotConfig(await saveRustPlusBotConfig(normalizedNext));
          if (seq !== saveSeqRef.current) return;
          setStatus((prev) => (prev ? { ...prev, config: saved } : prev));
          // 文本输入框聚焦编辑期间不强行覆盖回默认回退值，待失焦后再同步后端规范化结果
          if (!focusedFieldRef.current) {
            setConfig(saved);
          }
        } catch (err) {
          if (seq === saveSeqRef.current) {
            onNotify(err instanceof Error ? err.message : '保存播报设置失败', 'warn');
          }
        } finally {
          if (seq === saveSeqRef.current) {
            setSaving(false);
          }
        }
      };
      if (immediate) {
        void commit();
      } else {
        saveTimer.current = window.setTimeout(() => void commit(), 280);
      }
    },
    [onNotify]
  );

  const handleFieldFocus = (fieldKey: string) => {
    focusedFieldRef.current = fieldKey;
  };

  const handleFieldBlur = () => {
    focusedFieldRef.current = null;
    if (configRef.current) {
      persistConfig(configRef.current, true);
    }
  };

  const patchRoot = (patch: Partial<BotConfig>, immediate = false) => {
    if (!config) return;
    persistConfig({ ...config, ...patch }, immediate);
  };

  const patchCommands = (patch: Partial<BotConfig['commands']>, immediate = false) => {
    if (!config) return;
    persistConfig({ ...config, commands: { ...config.commands, ...patch } }, immediate);
  };

  const patchAlerts = (patch: Partial<BotConfig['alerts']>, immediate = true) => {
    if (!config) return;
    persistConfig({ ...config, alerts: { ...config.alerts, ...patch } }, immediate);
  };

  const patchChatTr = (patch: Partial<BotConfig['chatTranslate']>, immediate = true) => {
    if (!config) return;
    persistConfig({ ...config, chatTranslate: { ...config.chatTranslate, ...patch } }, immediate);
  };

  const runTestSend = async (kind: 'server' | 'time' | 'team' | 'afk' | 'custom', msg?: string) => {
    if (testBusy) return;
    if (!rustplus.connected) {
      onNotify('请先在 Rust+ 页面连接游戏服务器', 'warn');
      return;
    }
    setTestBusy(true);
    try {
      const res = await sendRustPlusBotTest({
        kind,
        message: msg,
        channel: config?.channel || 'team',
      });
      if (kind === 'custom') setCustomSend('');
      onNotify(`已发到${CHANNEL_LABEL[(res.channel as SendChannel) || 'team'] ?? res.channel}频道`, 'success');
      await fetchStatus(false);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '发送失败', 'warn');
    } finally {
      setTestBusy(false);
    }
  };

  const handleClearLogs = async () => {
    try {
      await clearRustPlusBotLogs();
      setStatus((prev) => (prev ? { ...prev, logs: [] } : prev));
      onNotify('已清空运行日志', 'info');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '清空日志失败', 'warn');
    }
  };

  if (!config) {
    return (
      <div class="page page-scroll">
        <div class="empty">
          <span class="spinner" />
          <span>正在加载…</span>
        </div>
      </div>
    );
  }

  const p = config.commandPrefix || '!';
  const mpPrefix = config.messagePrefix ? `${config.messagePrefix} ` : '';
  const previewLine =
    config.broadcastLang === 'en'
      ? `${mpPrefix}Kestrel died at [M14 NW](2012,1894)`
      : config.broadcastLang === 'zh'
        ? `${mpPrefix}队友 Kestrel 在 [M14 左上](2012,1894) 阵亡`
        : `${mpPrefix}队友 Kestrel 阵亡 [M14 左上/NW](2012,1894) | Kestrel died at [M14 NW]`;
  const trEngineInfo = describeBotTranslateEngine(settings, engine, backendTranslateCfg);

  return (
    <div class="page page-scroll bot-page">
      <header class="bot-compact-head">
        <p class="bot-compact-desc">
          {t('bot.compactDesc', { cmd: `${p}${config.commands.serverAlias}` })}
        </p>
        <div class="bot-head-actions">
          <label class={`rp-switch-pill ${config.enabled ? 'is-on' : ''}`}>
            <input
              type="checkbox"
              hidden
              checked={config.enabled}
              onChange={(e) => patchRoot({ enabled: (e.target as HTMLInputElement).checked }, true)}
            />
            <span class="rp-switch-track" aria-hidden="true" />
            <span>{config.enabled ? t('bot.running') : t('bot.paused')}</span>
          </label>
          <button
            type="button"
            class="btn btn-primary"
            disabled={testBusy || !rustplus.connected}
            title={rustplus.connected ? t('bot.sendServerNow') : t('bot.notConnectedTitle')}
            onClick={() => runTestSend('server')}
          >
            {testBusy ? <span class="spinner" /> : <Icon name="send" size={15} />}
            {t('bot.sendServerNow')}
          </button>
        </div>
      </header>

      {!rustplus.connected && (
        <section class="card bot-connect-banner">
          <div class="bot-banner-copy">
            <Icon name="alert" size={18} />
            <div>
              <b>{t('bot.notConnectedTitle')}</b>
              <p>{t('bot.notConnectedDesc')}</p>
            </div>
          </div>
          <button type="button" class="btn btn-primary btn-sm" onClick={onGoRustPlus}>
            <Icon name="link" size={14} />
            {t('bot.goRustPlus')}
          </button>
        </section>
      )}

      {/* 频道、前缀与快捷发送面板 */}
      <section class="card bot-card bot-stagger" style="--stagger-i:0">
        <header class="card-head">
          <h3 class="head-with-icon">
            <Icon name="radio" size={16} />
            {t('bot.channelCardTitle')}
          </h3>
          <span class="tag">{saving ? '正在保存…' : '自动保存'}</span>
        </header>

        <div class="bot-top-grid">
          <div class="pref-block">
            <span class="pref-label">默认频道</span>
            <Segmented
              size="sm"
              label="机器人默认频道"
              value={config.channel}
              onChange={(channel: SendChannel) => patchRoot({ channel }, true)}
              options={CHANNEL_OPTS}
            />
          </div>

          <div class="pref-block">
            <span class="pref-label">播报语言</span>
            <Segmented
              size="sm"
              label="播报输出语言"
              value={config.broadcastLang}
              onChange={(broadcastLang: BroadcastLang) => patchRoot({ broadcastLang }, true)}
              options={BROADCAST_LANG_OPTS}
            />
          </div>
        </div>

        <details class="apple-disclosure">
          <summary>
            <Icon name="chevron" size={14} />
            <span>前缀与测试</span>
            <span class="apple-disclosure-meta">
              前缀 {p} · {previewLine}
            </span>
          </summary>
          <div class="apple-disclosure-body">
            <div class="bot-top-grid">
              <div class="pref-block">
                <span class="pref-label">
                  指令触发前缀
                  <small>例如 {p}{config.commands.serverAlias}</small>
                </span>
                <div class="bot-chip-input">
                  <div class="bot-mini-chips">
                    {CMD_PREFIXES.map((cp) => (
                      <button
                        key={cp}
                        type="button"
                        class={`chip ${config.commandPrefix === cp ? 'is-selected' : ''}`}
                        onClick={() => patchRoot({ commandPrefix: cp }, true)}
                      >
                        <code>{cp}</code>
                      </button>
                    ))}
                  </div>
                  <input
                    type="text"
                    class="input input-sm bot-prefix-input"
                    maxLength={4}
                    value={config.commandPrefix}
                    placeholder="自定义"
                    onFocus={() => handleFieldFocus('commandPrefix')}
                    onBlur={handleFieldBlur}
                    onInput={(e) => patchRoot({ commandPrefix: (e.target as HTMLInputElement).value })}
                  />
                </div>
              </div>

              <div class="pref-block">
                <span class="pref-label">
                  播报消息前缀
                  <small>预览：{previewLine}</small>
                </span>
                <div class="bot-chip-input">
                  <div class="bot-mini-chips">
                    {MSG_PREFIX_PRESETS.map((mp) => (
                      <button
                        key={mp.label}
                        type="button"
                        class={`chip ${config.messagePrefix === mp.value ? 'is-selected' : ''}`}
                        onClick={() => patchRoot({ messagePrefix: mp.value }, true)}
                      >
                        {mp.label}
                      </button>
                    ))}
                  </div>
                  <input
                    type="text"
                    class="input input-sm bot-prefix-input"
                    maxLength={16}
                    value={config.messagePrefix}
                    placeholder="自定义前缀"
                    onFocus={() => handleFieldFocus('messagePrefix')}
                    onBlur={handleFieldBlur}
                    onInput={(e) => patchRoot({ messagePrefix: (e.target as HTMLInputElement).value })}
                  />
                </div>
              </div>
            </div>

            <div class="bot-quick-send">
              <div class="bot-quick-btns">
                <span class="muted">一键发到{CHANNEL_LABEL[config.channel]}：</span>
                <button type="button" class="btn btn-ghost btn-sm" disabled={!rustplus.connected || testBusy} onClick={() => runTestSend('server')}>
                  发服况/时间
                </button>
                <button type="button" class="btn btn-ghost btn-sm" disabled={!rustplus.connected || testBusy} onClick={() => runTestSend('time')}>
                  发昼夜倒计时
                </button>
                <button type="button" class="btn btn-ghost btn-sm" disabled={!rustplus.connected || testBusy} onClick={() => runTestSend('team')}>
                  发队友动态
                </button>
                <button type="button" class="btn btn-ghost btn-sm" disabled={!rustplus.connected || testBusy} onClick={() => runTestSend('afk')}>
                  发在线/挂机统计
                </button>
              </div>
              <form
                class="bot-custom-send"
                onSubmit={(e) => {
                  e.preventDefault();
                  void runTestSend('custom', customSend);
                }}
              >
                <input
                  type="text"
                  class="input input-sm"
                  maxLength={120}
                  value={customSend}
                  placeholder={`发送到${CHANNEL_LABEL[config.channel]}频道`}
                  onInput={(e) => setCustomSend((e.target as HTMLInputElement).value)}
                />
                <button
                  type="submit"
                  class="btn btn-primary btn-sm"
                  disabled={!rustplus.connected || testBusy || !customSend.trim()}
                >
                  发送
                </button>
              </form>
            </div>
          </div>
        </details>
      </section>

      <div class="grid-2 bot-grid">
        {/* 左栏：游戏内自动翻译（置顶醒目） + 精简指令列表 */}
        <section class="card bot-card bot-stagger" style="--stagger-i:1">
          <div class="bot-subbox" style="margin-top:0;margin-bottom:14px">
            <label class="toggle-row">
              <div>
                <span class="bot-tr-title-row">
                  <span>{t('bot.chatTrTitle')}</span>
                  <span class={`tag ${trEngineInfo.tagCls}`}>{trEngineInfo.tagText}</span>
                </span>
                <small>{trEngineInfo.hint}</small>
              </div>
              <input
                type="checkbox"
                class="switch"
                checked={config.chatTranslate.enabled}
                onChange={(e) => patchChatTr({ enabled: (e.target as HTMLInputElement).checked })}
              />
            </label>
            {config.chatTranslate.enabled && (
              <div class="bot-autotr-opts">
                <label class="toggle-row bot-autotr-bi">
                  <div>
                    <span>{t('bot.chatTrBiTitle')}</span>
                    <small>{t('bot.chatTrBiDesc')}</small>
                  </div>
                  <input
                    type="checkbox"
                    class="switch"
                    checked={config.chatTranslate.bidirectional ?? true}
                    onChange={(e) => patchChatTr({ bidirectional: (e.target as HTMLInputElement).checked })}
                  />
                </label>
                {!(config.chatTranslate.bidirectional ?? true) && (
                  <>
                    <label class="pref-block">
                      <span class="pref-label">监听源语种</span>
                      <select
                        class="input input-sm"
                        value={config.chatTranslate.sourceLang}
                        onChange={(e) => patchChatTr({ sourceLang: (e.target as HTMLSelectElement).value as SourceLang })}
                      >
                        {SOURCE_LANGS.map((l) => (
                          <option key={l} value={l}>
                            {SOURCE_LANG_LABEL[l]}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label class="pref-block">
                      <span class="pref-label">自动翻译为</span>
                      <select
                        class="input input-sm"
                        value={config.chatTranslate.targetLang}
                        onChange={(e) => patchChatTr({ targetLang: (e.target as HTMLSelectElement).value as TargetLang })}
                      >
                        {TARGET_LANGS.map((l) => (
                          <option key={l} value={l}>
                            {LANG_LABEL[l]}
                          </option>
                        ))}
                      </select>
                    </label>
                  </>
                )}
                <label class="pref-block">
                  <span class="pref-label">{t('bot.replyChannelLabel')}</span>
                  <select
                    class="input input-sm"
                    value={config.chatTranslate.replyChannel || 'same'}
                    onChange={(e) =>
                      patchChatTr({ replyChannel: (e.target as HTMLSelectElement).value as 'same' | SendChannel })
                    }
                  >
                    {REPLY_CHANNEL_OPTS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </label>
                <label class="toggle-row bot-autotr-bi">
                  <div>
                    <span>忽略自己发言</span>
                    <small>自测时请关闭</small>
                  </div>
                  <input
                    type="checkbox"
                    class="switch"
                    checked={config.chatTranslate.ignoreSelf}
                    onChange={(e) => patchChatTr({ ignoreSelf: (e.target as HTMLInputElement).checked })}
                  />
                </label>
              </div>
            )}
          </div>

          <header class="card-head">
            <h3 class="head-with-icon">
              <Icon name="terminal" size={16} />
              {t('bot.cmdCardTitle')}
            </h3>
            <button type="button" class="link-btn" onClick={() => setEditingAliases((v) => !v)}>
              {editingAliases ? '完成' : '自定义指令名'}
            </button>
          </header>

          <div class="bot-cmd-list">
            <div class="bot-cmd-row">
              <div class="bot-cmd-meta">
                <b>服况与时间</b>
              </div>
              <div class="bot-cmd-ctrl">
                {editingAliases ? (
                  <>
                    <span class="bot-prefix-tag">{p}</span>
                    <input
                      type="text"
                      class="input input-sm bot-alias-input"
                      value={config.commands.serverAlias}
                      onFocus={() => handleFieldFocus('serverAlias')}
                      onBlur={handleFieldBlur}
                      onInput={(e) => patchCommands({ serverAlias: (e.target as HTMLInputElement).value })}
                    />
                  </>
                ) : (
                  <code class="bot-cmd-alias-badge">{p}{config.commands.serverAlias}</code>
                )}
                <input
                  type="checkbox"
                  class="switch"
                  checked={config.commands.serverEnabled}
                  onChange={(e) => patchCommands({ serverEnabled: (e.target as HTMLInputElement).checked }, true)}
                />
              </div>
            </div>

            <div class="bot-cmd-row">
              <div class="bot-cmd-meta">
                <b>昼夜倒计时</b>
              </div>
              <div class="bot-cmd-ctrl">
                {editingAliases ? (
                  <>
                    <span class="bot-prefix-tag">{p}</span>
                    <input
                      type="text"
                      class="input input-sm bot-alias-input"
                      value={config.commands.timeAlias}
                      onFocus={() => handleFieldFocus('timeAlias')}
                      onBlur={handleFieldBlur}
                      onInput={(e) => patchCommands({ timeAlias: (e.target as HTMLInputElement).value })}
                    />
                  </>
                ) : (
                  <code class="bot-cmd-alias-badge">{p}{config.commands.timeAlias}</code>
                )}
                <input
                  type="checkbox"
                  class="switch"
                  checked={config.commands.timeEnabled}
                  onChange={(e) => patchCommands({ timeEnabled: (e.target as HTMLInputElement).checked }, true)}
                />
              </div>
            </div>

            <div class="bot-cmd-row">
              <div class="bot-cmd-meta">
                <b>队友状态</b>
              </div>
              <div class="bot-cmd-ctrl">
                {editingAliases ? (
                  <>
                    <span class="bot-prefix-tag">{p}</span>
                    <input
                      type="text"
                      class="input input-sm bot-alias-input"
                      value={config.commands.teamAlias}
                      onFocus={() => handleFieldFocus('teamAlias')}
                      onBlur={handleFieldBlur}
                      onInput={(e) => patchCommands({ teamAlias: (e.target as HTMLInputElement).value })}
                    />
                  </>
                ) : (
                  <code class="bot-cmd-alias-badge">{p}{config.commands.teamAlias}</code>
                )}
                <input
                  type="checkbox"
                  class="switch"
                  checked={config.commands.teamEnabled}
                  onChange={(e) => patchCommands({ teamEnabled: (e.target as HTMLInputElement).checked }, true)}
                />
              </div>
            </div>

            <div class="bot-cmd-row">
              <div class="bot-cmd-meta">
                <b>挂机统计</b>
              </div>
              <div class="bot-cmd-ctrl">
                {editingAliases ? (
                  <>
                    <span class="bot-prefix-tag">{p}</span>
                    <input
                      type="text"
                      class="input input-sm bot-alias-input"
                      value={config.commands.afkAlias}
                      onFocus={() => handleFieldFocus('afkAlias')}
                      onBlur={handleFieldBlur}
                      onInput={(e) => patchCommands({ afkAlias: (e.target as HTMLInputElement).value })}
                    />
                  </>
                ) : (
                  <code class="bot-cmd-alias-badge">{p}{config.commands.afkAlias}</code>
                )}
                <input
                  type="checkbox"
                  class="switch"
                  checked={config.commands.afkEnabled}
                  onChange={(e) => patchCommands({ afkEnabled: (e.target as HTMLInputElement).checked }, true)}
                />
              </div>
            </div>

            <div class="bot-cmd-row">
              <div class="bot-cmd-meta">
                <b>快速翻译</b>
              </div>
              <div class="bot-cmd-ctrl">
                {editingAliases ? (
                  <>
                    <span class="bot-prefix-tag">{p}</span>
                    <input
                      type="text"
                      class="input input-sm bot-alias-input"
                      value={config.commands.translateAlias}
                      onFocus={() => handleFieldFocus('translateAlias')}
                      onBlur={handleFieldBlur}
                      onInput={(e) => patchCommands({ translateAlias: (e.target as HTMLInputElement).value })}
                    />
                  </>
                ) : (
                  <code class="bot-cmd-alias-badge">{p}{config.commands.translateAlias}</code>
                )}
                <input
                  type="checkbox"
                  class="switch"
                  checked={config.commands.translateEnabled}
                  onChange={(e) => patchCommands({ translateEnabled: (e.target as HTMLInputElement).checked }, true)}
                />
              </div>
            </div>

            <div class="bot-cmd-row">
              <div class="bot-cmd-meta">
                <b>指令帮助</b>
              </div>
              <div class="bot-cmd-ctrl">
                {editingAliases ? (
                  <>
                    <span class="bot-prefix-tag">{p}</span>
                    <input
                      type="text"
                      class="input input-sm bot-alias-input"
                      value={config.commands.helpAlias}
                      onFocus={() => handleFieldFocus('helpAlias')}
                      onBlur={handleFieldBlur}
                      onInput={(e) => patchCommands({ helpAlias: (e.target as HTMLInputElement).value })}
                    />
                  </>
                ) : (
                  <code class="bot-cmd-alias-badge">{p}{config.commands.helpAlias}</code>
                )}
                <input
                  type="checkbox"
                  class="switch"
                  checked={config.commands.helpEnabled}
                  onChange={(e) => patchCommands({ helpEnabled: (e.target as HTMLInputElement).checked }, true)}
                />
              </div>
            </div>
          </div>
        </section>

        {/* 右栏：队友动态自动播报 */}
        <section class="card bot-card bot-stagger" style="--stagger-i:2">
          <header class="card-head">
            <h3 class="head-with-icon">
              <Icon name="bell" size={16} />
              {t('bot.alertsTitle')}
            </h3>
            <span class="tag">每 8 秒同步</span>
          </header>

          <div class="bot-alert-group">
            <div class="toggle-list">
              <label class="toggle-row">
                <div>
                  <span>上线提醒</span>
                </div>
                <input
                  type="checkbox"
                  class="switch"
                  checked={config.alerts.teamOnline}
                  onChange={(e) => patchAlerts({ teamOnline: (e.target as HTMLInputElement).checked })}
                />
              </label>
              <label class="toggle-row">
                <div>
                  <span>下线提醒</span>
                </div>
                <input
                  type="checkbox"
                  class="switch"
                  checked={config.alerts.teamOffline}
                  onChange={(e) => patchAlerts({ teamOffline: (e.target as HTMLInputElement).checked })}
                />
              </label>
              <label class="toggle-row">
                <div>
                  <span>阵亡报点</span>
                </div>
                <input
                  type="checkbox"
                  class="switch"
                  checked={config.alerts.teamDeath}
                  onChange={(e) => patchAlerts({ teamDeath: (e.target as HTMLInputElement).checked })}
                />
              </label>
              <label class="toggle-row">
                <div>
                  <span>挂机检测</span>
                </div>
                <div class="bot-afk-ctrl">
                  <input
                    type="number"
                    class="input input-sm bot-afk-num"
                    min={1}
                    max={60}
                    value={config.alerts.teamAfkMinutes}
                    onInput={(e) =>
                      patchAlerts(
                        { teamAfkMinutes: Math.max(1, Math.min(60, Number((e.target as HTMLInputElement).value) || 5)) },
                        false
                      )
                    }
                  />
                  <span class="muted">分</span>
                  <input
                    type="checkbox"
                    class="switch"
                    checked={config.alerts.teamAfk}
                    onChange={(e) => patchAlerts({ teamAfk: (e.target as HTMLInputElement).checked })}
                  />
                </div>
              </label>
              <label class="toggle-row">
                <div>
                  <span>挂机恢复</span>
                </div>
                <input
                  type="checkbox"
                  class="switch"
                  checked={config.alerts.teamAfkReturn}
                  onChange={(e) => patchAlerts({ teamAfkReturn: (e.target as HTMLInputElement).checked })}
                />
              </label>
            </div>
          </div>
        </section>
      </div>

      {/* 通栏：实时运行动态与日志流 */}
      <section class="card bot-card bot-stagger" style="--stagger-i:3">
        <header class="card-head">
          <h3 class="head-with-icon">
            <Icon name="activity" size={16} />
            {t('bot.logsTitle')}
          </h3>
          <div class="row-actions">
            <span class="tag">{status?.logs.length ?? 0} 条记录</span>
            <button type="button" class="link-btn" onClick={handleClearLogs}>
              {t('bot.clearLogs')}
            </button>
          </div>
        </header>

        {status?.logs && status.logs.length > 0 ? (
          <ul class="bot-log-list">
            {status.logs.map((entry) => (
              <li key={entry.id} class={`bot-log-row is-${entry.direction}`}>
                <span class="bot-log-time mono-num">{formatTime(entry.timestamp)}</span>
                <span class={`bot-log-dir is-${entry.direction}`}>{DIR_LABEL[entry.direction] ?? entry.direction}</span>
                <span class="bot-log-ch">{CHANNEL_LABEL[entry.channel as SendChannel] ?? entry.channel}</span>
                <span class="bot-log-sender">{entry.sender}</span>
                <span class="bot-log-text">{entry.text}</span>
              </li>
            ))}
          </ul>
        ) : (
          <div class="bot-log-empty">
            <p class="muted" style="text-align:center;margin:0">
              暂无记录
            </p>
          </div>
        )}
      </section>
    </div>
  );
}
