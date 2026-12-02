import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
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
  LocalEngineStatus,
  RustPlusState,
  SendChannel,
  SourceLang,
  TargetLang,
} from '../types';
import { Icon } from './Icon';
import { Segmented } from './Segmented';

type Notify = (msg: string, kind?: 'info' | 'success' | 'warn') => void;

interface BotViewProps {
  active: boolean;
  rustplus: RustPlusState;
  engine: LocalEngineStatus | null;
  t: (key: I18nKey, vars?: Record<string, string | number>) => string;
  onNotify: Notify;
  onGoRustPlus: () => void;
}

const CHANNEL_OPTS: Array<{ value: SendChannel; label: string }> = [
  { value: 'team', label: '队伍频道' },
  { value: 'clan', label: '战队频道' },
  { value: 'auto', label: '自动跟随' },
];

const CMD_PREFIXES = ['!', '/', '.', '#'];
const MSG_PREFIX_PRESETS = [
  { label: '[SBX]', value: '[SBX]' },
  { label: '[ScrapBox]', value: '[ScrapBox]' },
  { label: '[战报]', value: '[战报]' },
  { label: '无前缀', value: '' },
];

const CAT_TABS = [
  { id: 'all', label: '全部' },
  { id: 'boom', label: '爆破抄家' },
  { id: 'weapon', label: '武器装备' },
  { id: 'resource', label: '资源燃料' },
  { id: 'base', label: '建筑科技' },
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
  return {
    ...raw,
    chatTranslate: {
      ...raw.chatTranslate,
      bidirectional: raw.chatTranslate?.bidirectional ?? true,
      replyChannel: raw.chatTranslate?.replyChannel || 'same',
    },
  };
}

export function BotView({ active, rustplus, engine, t, onNotify, onGoRustPlus }: BotViewProps) {
  const [status, setStatus] = useState<BotStatusResponse | null>(null);
  const [config, setConfig] = useState<BotConfig | null>(null);
  const [saving, setSaving] = useState(false);
  const [testBusy, setTestBusy] = useState(false);
  const [customSend, setCustomSend] = useState('');
  const [itemCat, setItemCat] = useState('all');
  const [itemSearch, setItemSearch] = useState('');
  const [customItemInput, setCustomItemInput] = useState('');
  const [customLabelInput, setCustomLabelInput] = useState('');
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

  const toggleWatchedItem = (itemId: number) => {
    if (!config) return;
    const exists = config.watchedItemIds.includes(itemId);
    const nextIds = exists
      ? config.watchedItemIds.filter((id) => id !== itemId)
      : [...config.watchedItemIds, itemId];
    persistConfig({ ...config, watchedItemIds: nextIds }, true);
  };

  const addCustomWatched = (e: Event) => {
    e.preventDefault();
    if (!config) return;
    const raw = customItemInput.trim();
    if (!raw) return;
    const numericId = /^-?\d+$/.test(raw) ? Number.parseInt(raw, 10) : undefined;
    const label = customLabelInput.trim() || raw;
    const entry = {
      itemId: Number.isFinite(numericId) ? numericId : undefined,
      keyword: Number.isFinite(numericId) ? '' : raw,
      label,
    };
    const nextList = [
      ...config.customWatchedItems.filter(
        (x) => !(entry.itemId !== undefined ? x.itemId === entry.itemId : x.keyword === entry.keyword)
      ),
      entry,
    ].slice(0, 30);
    persistConfig({ ...config, customWatchedItems: nextList }, true);
    setCustomItemInput('');
    setCustomLabelInput('');
    onNotify(`已添加监控物品：${label}`, 'success');
  };

  const removeCustomWatched = (idx: number) => {
    if (!config) return;
    persistConfig(
      { ...config, customWatchedItems: config.customWatchedItems.filter((_, i) => i !== idx) },
      true
    );
  };

  const runTestSend = async (kind: 'server' | 'time' | 'events' | 'team' | 'custom', msg?: string) => {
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

  const filteredCatalog = useMemo(() => {
    const list = status?.itemCatalog || [];
    const q = itemSearch.trim().toLowerCase();
    return list.filter((it) => {
      if (itemCat !== 'all' && it.category !== itemCat) return false;
      if (!q) return true;
      return (
        it.nameZh.toLowerCase().includes(q) ||
        it.nameEn.toLowerCase().includes(q) ||
        it.shortname.toLowerCase().includes(q) ||
        String(it.itemId).includes(q) ||
        it.aliases.some((a) => a.toLowerCase().includes(q))
      );
    });
  }, [itemCat, itemSearch, status?.itemCatalog]);

  const matchedLiveOffers = useMemo(() => {
    const shops = status?.liveVending || [];
    const out: Array<{ shopName: string; grid: string; offer: BotStatusResponse['liveVending'][0]['offers'][0] }> = [];
    for (const s of shops) {
      for (const o of s.offers) {
        if (o.amountInStock <= 0) continue;
        if (o.watched || (itemSearch.trim() && o.itemName.toLowerCase().includes(itemSearch.trim().toLowerCase()))) {
          out.push({ shopName: s.name, grid: s.grid, offer: o });
        }
      }
    }
    return out.slice(0, 12);
  }, [itemSearch, status?.liveVending]);

  if (!config) {
    return (
      <div class="page page-scroll">
        <div class="empty">
          <span class="spinner" />
          <span>正在加载战局播报引擎…</span>
        </div>
      </div>
    );
  }

  const p = config.commandPrefix || '!';
  const previewLine = `${config.messagePrefix ? `${config.messagePrefix} ` : ''}货船已刷新 · 位置 [M22]`;
  const totalWatched = config.watchedItemIds.length + config.customWatchedItems.length;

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
          <span class="tag">{saving ? '正在保存…' : '修改自动保存'}</span>
        </header>

        <div class="bot-top-grid">
          <div class="pref-block">
            <span class="pref-label">默认播报与回复频道</span>
            <Segmented
              size="sm"
              label="机器人默认频道"
              value={config.channel}
              onChange={(channel: SendChannel) => patchRoot({ channel }, true)}
              options={CHANNEL_OPTS}
            />
            <small class="muted">
              {config.channel === 'team'
                ? '所有提示与指令回复发往【队伍频道】'
                : config.channel === 'clan'
                  ? `所有提示与指令回复发往【战队频道】${rustplus.clanName ? ` (${rustplus.clanName})` : ''}`
                  : '指令从哪个频道发来就回复哪个频道；自动播报默认发往队伍'}
            </small>
          </div>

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
            <button type="button" class="btn btn-ghost btn-sm" disabled={!rustplus.connected || testBusy} onClick={() => runTestSend('events')}>
              发刷新事件
            </button>
            <button type="button" class="btn btn-ghost btn-sm" disabled={!rustplus.connected || testBusy} onClick={() => runTestSend('team')}>
              发队友动态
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
              placeholder={`手动发一句提示到${CHANNEL_LABEL[config.channel]}频道…`}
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
      </section>

      <div class="grid-2 bot-grid">
        {/* 左栏：游戏内指令 & 聊天自动翻译 */}
        <section class="card bot-card bot-stagger" style="--stagger-i:1">
          <header class="card-head">
            <h3 class="head-with-icon">
              <Icon name="terminal" size={16} />
              {t('bot.cmdCardTitle')}
            </h3>
            <span class="tag tag-ok">全角「！」也支持</span>
          </header>
          <p class="muted">在游戏内队伍/战队频道发送对应指令，ScrapBox 会立即自动回复。</p>

          <div class="bot-cmd-list">
            <div class="bot-cmd-row">
              <div class="bot-cmd-meta">
                <b>服务器与时间</b>
                <small>回复服名、在线人数/排队、时间与天黑/天亮剩余分钟</small>
              </div>
              <div class="bot-cmd-ctrl">
                <span class="bot-prefix-tag">{p}</span>
                <input
                  type="text"
                  class="input input-sm bot-alias-input"
                  value={config.commands.serverAlias}
                  onFocus={() => handleFieldFocus('serverAlias')}
                  onBlur={handleFieldBlur}
                  onInput={(e) => patchCommands({ serverAlias: (e.target as HTMLInputElement).value })}
                />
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
                <b>昼夜时间</b>
                <small>查询当前时刻、日出日落时间点与换天剩余分钟</small>
              </div>
              <div class="bot-cmd-ctrl">
                <span class="bot-prefix-tag">{p}</span>
                <input
                  type="text"
                  class="input input-sm bot-alias-input"
                  value={config.commands.timeAlias}
                  onFocus={() => handleFieldFocus('timeAlias')}
                  onBlur={handleFieldBlur}
                  onInput={(e) => patchCommands({ timeAlias: (e.target as HTMLInputElement).value })}
                />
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
                <b>活跃刷新事件</b>
                <small>回复当前地图上的货船、武装直升机、CH47 与密码箱坐标</small>
              </div>
              <div class="bot-cmd-ctrl">
                <span class="bot-prefix-tag">{p}</span>
                <input
                  type="text"
                  class="input input-sm bot-alias-input"
                  value={config.commands.eventsAlias}
                  onFocus={() => handleFieldFocus('eventsAlias')}
                  onBlur={handleFieldBlur}
                  onInput={(e) => patchCommands({ eventsAlias: (e.target as HTMLInputElement).value })}
                />
                <input
                  type="checkbox"
                  class="switch"
                  checked={config.commands.eventsEnabled}
                  onChange={(e) => patchCommands({ eventsEnabled: (e.target as HTMLInputElement).checked }, true)}
                />
              </div>
            </div>

            <div class="bot-cmd-row">
              <div class="bot-cmd-meta">
                <b>队友在线 / 死亡 / 挂机</b>
                <small>一键总览在线人数、阵亡、挂机及队友位置网格</small>
              </div>
              <div class="bot-cmd-ctrl">
                <span class="bot-prefix-tag">{p}</span>
                <input
                  type="text"
                  class="input input-sm bot-alias-input"
                  value={config.commands.teamAlias}
                  onFocus={() => handleFieldFocus('teamAlias')}
                  onBlur={handleFieldBlur}
                  onInput={(e) => patchCommands({ teamAlias: (e.target as HTMLInputElement).value })}
                />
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
                <b>全图售卖机搜货</b>
                <small>发送 <code>{p}{config.commands.shopAlias} 硫磺</code> 搜索现货价格与坐标</small>
              </div>
              <div class="bot-cmd-ctrl">
                <span class="bot-prefix-tag">{p}</span>
                <input
                  type="text"
                  class="input input-sm bot-alias-input"
                  value={config.commands.shopAlias}
                  onFocus={() => handleFieldFocus('shopAlias')}
                  onBlur={handleFieldBlur}
                  onInput={(e) => patchCommands({ shopAlias: (e.target as HTMLInputElement).value })}
                />
                <input
                  type="checkbox"
                  class="switch"
                  checked={config.commands.shopEnabled}
                  onChange={(e) => patchCommands({ shopEnabled: (e.target as HTMLInputElement).checked }, true)}
                />
              </div>
            </div>

            <div class="bot-cmd-row">
              <div class="bot-cmd-meta">
                <b>游戏内快速翻译</b>
                <small>发送 <code>{p}{config.commands.translateAlias} en 需要火箭</code> 直接译并回复</small>
              </div>
              <div class="bot-cmd-ctrl">
                <span class="bot-prefix-tag">{p}</span>
                <input
                  type="text"
                  class="input input-sm bot-alias-input"
                  value={config.commands.translateAlias}
                  onFocus={() => handleFieldFocus('translateAlias')}
                  onBlur={handleFieldBlur}
                  onInput={(e) => patchCommands({ translateAlias: (e.target as HTMLInputElement).value })}
                />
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
                <b>指令帮助列表</b>
                <small>回复当前已开启的全部指令格式</small>
              </div>
              <div class="bot-cmd-ctrl">
                <span class="bot-prefix-tag">{p}</span>
                <input
                  type="text"
                  class="input input-sm bot-alias-input"
                  value={config.commands.helpAlias}
                  onFocus={() => handleFieldFocus('helpAlias')}
                  onBlur={handleFieldBlur}
                  onInput={(e) => patchCommands({ helpAlias: (e.target as HTMLInputElement).value })}
                />
                <input
                  type="checkbox"
                  class="switch"
                  checked={config.commands.helpEnabled}
                  onChange={(e) => patchCommands({ helpEnabled: (e.target as HTMLInputElement).checked }, true)}
                />
              </div>
            </div>
          </div>

          <div class="bot-subbox">
            <label class="toggle-row">
              <div>
                <span>{t('bot.chatTrTitle')}</span>
                <small>
                  {engine?.running
                    ? '本机模型运行中，收到非目标语言消息自动将译文发回游戏'
                    : '需要底部「本机翻译模型」处于已开启状态'}
                </small>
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
                <label class="pref-block">
                  <span class="pref-label">监听源语种</span>
                  <select
                    class="input input-sm"
                    disabled={config.chatTranslate.bidirectional ?? true}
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
                    disabled={config.chatTranslate.bidirectional ?? true}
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
                <label class="pref-block">
                  <span class="pref-label">忽略自己发言</span>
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
        </section>

        {/* 右栏：世界刷新与队友动态播报 */}
        <section class="card bot-card bot-stagger" style="--stagger-i:2">
          <header class="card-head">
            <h3 class="head-with-icon">
              <Icon name="bell" size={16} />
              {t('bot.alertsTitle')}
            </h3>
            <span class="tag">8秒同步 · 60秒防刷屏</span>
          </header>
          <p class="muted">首次连接自动记录当前地图基线避免刷屏，只对新刷新与状态变化进行播报。</p>

          <div class="bot-alert-group">
            <span class="pref-label">地图与世界刷新</span>
            <div class="toggle-list">
              <label class="toggle-row">
                <div>
                  <span>货船 (Cargo Ship)</span>
                  <small>货船出现时播报初始坐标</small>
                </div>
                <input
                  type="checkbox"
                  class="switch"
                  checked={config.alerts.cargo}
                  onChange={(e) => patchAlerts({ cargo: (e.target as HTMLInputElement).checked })}
                />
              </label>
              <label class="toggle-row">
                <div>
                  <span>武装直升机 (Patrol Heli)</span>
                  <small>武直刷新进入地图时播报坐标</small>
                </div>
                <input
                  type="checkbox"
                  class="switch"
                  checked={config.alerts.heli}
                  onChange={(e) => patchAlerts({ heli: (e.target as HTMLInputElement).checked })}
                />
              </label>
              <label class="toggle-row">
                <div>
                  <span>运输直升机 (CH47)</span>
                  <small>CH47 巡航投箱载具出现提醒</small>
                </div>
                <input
                  type="checkbox"
                  class="switch"
                  checked={config.alerts.ch47}
                  onChange={(e) => patchAlerts({ ch47: (e.target as HTMLInputElement).checked })}
                />
              </label>
              <label class="toggle-row">
                <div>
                  <span>密码箱 (Locked Crate)</span>
                  <small>新密码箱出现或空投落点播报</small>
                </div>
                <input
                  type="checkbox"
                  class="switch"
                  checked={config.alerts.crateDrop}
                  onChange={(e) => patchAlerts({ crateDrop: (e.target as HTMLInputElement).checked })}
                />
              </label>
              <label class="toggle-row">
                <div>
                  <span>爆炸 / 击落事件</span>
                  <small>武直/坦克被击落或地图爆炸标记</small>
                </div>
                <input
                  type="checkbox"
                  class="switch"
                  checked={config.alerts.explosion}
                  onChange={(e) => patchAlerts({ explosion: (e.target as HTMLInputElement).checked })}
                />
              </label>
              <label class="toggle-row">
                <div>
                  <span>新售卖机上线</span>
                  <small>地图新开售卖机时播报坐标与在售物品概览</small>
                </div>
                <input
                  type="checkbox"
                  class="switch"
                  checked={config.alerts.vendingNew}
                  onChange={(e) => patchAlerts({ vendingNew: (e.target as HTMLInputElement).checked })}
                />
              </label>
            </div>
          </div>

          <div class="bot-alert-group">
            <span class="pref-label">队友状态提醒</span>
            <div class="toggle-list">
              <label class="toggle-row">
                <div>
                  <span>队友上线提醒</span>
                  <small>队友登录进服时播报坐标</small>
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
                  <span>队友下线提醒</span>
                  <small>队友离线退出时发送通知</small>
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
                  <span>队友阵亡提醒</span>
                  <small>检测到队友死亡立即播报阵亡格子</small>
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
                  <span>队友挂机 AFK 检测</span>
                  <small>在线且存活但连续 {config.alerts.teamAfkMinutes} 分钟未移动</small>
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
                  <span>挂机结束恢复活动</span>
                  <small>队友恢复移动时补发一条提醒</small>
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

      {/* 通栏：售卖机具体物品监控 */}
      <section class="card bot-card bot-stagger" style="--stagger-i:3">
        <header class="card-head">
          <h3 class="head-with-icon">
            <Icon name="shoppingBag" size={16} />
            {t('bot.vendingTitle')}
          </h3>
          <div class="bot-vending-head-right">
            <span class="tag tag-ok">已关注 {totalWatched} 项</span>
            <input
              type="checkbox"
              class="switch"
              checked={config.alerts.vendingWatchedItems}
              onChange={(e) => patchAlerts({ vendingWatchedItems: (e.target as HTMLInputElement).checked })}
            />
          </div>
        </header>
        <p class="muted">
          勾选你想盯防的具体物品（使用游戏真实 ItemID 精准匹配）；当任意售卖机新上架或从零补货时自动播报价格与位置。
        </p>

        <div class="bot-catalog-bar">
          <div class="bot-cat-tabs">
            {CAT_TABS.map((tab) => (
              <button
                key={tab.id}
                type="button"
                class={`chip ${itemCat === tab.id ? 'is-selected' : ''}`}
                onClick={() => setItemCat(tab.id)}
              >
                {tab.label}
              </button>
            ))}
          </div>
          <div class="dossier-search bot-item-search">
            <Icon name="search" size={14} />
            <input
              type="text"
              value={itemSearch}
              placeholder="搜索中文/英文/别名（如 硫磺、c4、炮台、ak）…"
              onInput={(e) => setItemSearch((e.target as HTMLInputElement).value)}
            />
            {itemSearch && (
              <button type="button" class="icon-btn" onClick={() => setItemSearch('')}>
                <Icon name="close" size={13} />
              </button>
            )}
          </div>
        </div>

        <div class="bot-item-wall">
          {filteredCatalog.map((item) => {
            const selected = config.watchedItemIds.includes(item.itemId);
            return (
              <button
                key={item.itemId}
                type="button"
                class={`bot-item-chip ${selected ? 'is-on' : ''}`}
                title={`${item.nameEn} (${item.shortname}) · ID: ${item.itemId}`}
                onClick={() => toggleWatchedItem(item.itemId)}
              >
                {selected && <Icon name="check" size={12} />}
                <span>{item.nameZh}</span>
                <small>{item.shortname}</small>
              </button>
            );
          })}
        </div>

        <form class="bot-custom-item-form" onSubmit={addCustomWatched}>
          <input
            type="text"
            class="input input-sm"
            value={customItemInput}
            placeholder="自定义 Rust ItemID（如 -1581843485）或关键词/店名"
            onInput={(e) => setCustomItemInput((e.target as HTMLInputElement).value)}
          />
          <input
            type="text"
            class="input input-sm"
            value={customLabelInput}
            placeholder="显示别名（选填）"
            onInput={(e) => setCustomLabelInput((e.target as HTMLInputElement).value)}
          />
          <button type="submit" class="btn btn-ghost btn-sm" disabled={!customItemInput.trim()}>
            <Icon name="plus" size={14} />
            添加监控
          </button>
        </form>

        {config.customWatchedItems.length > 0 && (
          <div class="glossary-chips">
            {config.customWatchedItems.map((c, idx) => (
              <span key={`${c.itemId ?? c.keyword}-${idx}`} class="glossary-chip">
                <span>
                  <b>{c.label}</b> ({c.itemId !== undefined ? `ID:${c.itemId}` : `词:${c.keyword}`})
                </span>
                <button type="button" onClick={() => removeCustomWatched(idx)}>
                  <Icon name="close" size={12} />
                </button>
              </span>
            ))}
          </div>
        )}

        {rustplus.connected && (
          <div class="bot-live-vending">
            <div class="bot-live-head">
              <span>当前服务器匹配货架（全图共 {status?.liveVending.length ?? 0} 家售卖机）</span>
              <span class="muted">输入 {p}{config.commands.shopAlias} 物品名 也可随时在游戏内查价</span>
            </div>
            {matchedLiveOffers.length > 0 ? (
              <div class="bot-offer-list">
                {matchedLiveOffers.map((row, idx) => (
                  <div key={`${row.grid}-${row.offer.itemId}-${idx}`} class="bot-offer-row">
                    <span class="grid-tag">{row.grid}</span>
                    <b class="bot-offer-shop">{row.shopName}</b>
                    <span class="bot-offer-detail">
                      {row.offer.itemName} ×{row.offer.quantity} = <b>{row.offer.costPerItem}</b> {row.offer.currencyName}
                    </span>
                    <span class="tag">库存 {row.offer.amountInStock}</span>
                    <button
                      type="button"
                      class="btn btn-ghost btn-sm"
                      disabled={testBusy}
                      onClick={() =>
                        runTestSend(
                          'custom',
                          `[${row.grid}] ${row.shopName}: ${row.offer.itemName}x${row.offer.quantity}=${row.offer.costPerItem}${row.offer.currencyName}(余${row.offer.amountInStock})`
                        )
                      }
                    >
                      发到游戏
                    </button>
                  </div>
                ))}
              </div>
            ) : (
              <p class="muted">当前在售售卖机中暂无命中关注列表的库存，或等待下一轮 8 秒同步。</p>
            )}
          </div>
        )}
      </section>

      {/* 通栏：实时运行动态与日志流 */}
      <section class="card bot-card bot-stagger" style="--stagger-i:4">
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
            <p>
              <b>为什么之前开启后没有往游戏发消息？</b> 「开启」仅代表启动本机 AI 翻译推理引擎待命；只有当您在<strong>已连接 Rust+ 的游戏内聊天栏</strong>发送如{' '}
              <code>{p}{config.commands.serverAlias}</code>、<code>{p}{config.commands.shopAlias} 硫磺</code>，或在地图发生新事件 / 点击上方「立即发服况」时，ScrapBox 才会往游戏发送并在这里记录每一步动态。
            </p>
          </div>
        )}
      </section>
    </div>
  );
}
