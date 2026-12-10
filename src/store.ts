import type {
  CloseAction,
  CustomApiPolicy,
  DsRoutePolicy,
  GlossaryEntry,
  SendChannel,
  Settings,
  SourceLang,
  TargetLang,
  TrackEvent,
  TrackedPlayer,
  TranslatePrefs,
  TranslateStyle,
  TranslationTier,
  UiLangPref,
} from './types';

const STORAGE_KEY = 'scrapbox.settings.v2';
const ONBOARDING_SEEN_KEY = 'scrapbox.onboarding.seen.v1';
const TRACKED_PLAYERS_KEY = 'scrapbox.tracked.players.v1';
const TRACK_EVENTS_KEY = 'scrapbox.tracked.events.v1';
const STEAM_NAMES_KEY = 'scrapbox.steam.names.v1';
const ENV_GATEWAY_URL = (import.meta as unknown as { env?: Record<string, string | undefined> }).env
  ?.VITE_DEFAULT_GATEWAY_URL?.trim();
export const DEFAULT_GATEWAY_URL = ENV_GATEWAY_URL || 'https://api.scrapbox.example.com';

export function isPlaceholderGatewayUrl(url?: string): boolean {
  const raw = (url || '').trim();
  if (!raw) return true;
  try {
    const host = new URL(raw).hostname.toLowerCase();
    return host === 'api.scrapbox.example.com' || host.endsWith('.example.com');
  } catch {
    const low = raw.toLowerCase();
    return low.includes('api.scrapbox.example.com') || low.includes('.example.com');
  }
}

export function clampUiScale(value: unknown): number {
  const num = typeof value === 'number' && Number.isFinite(value) ? value : 1;
  return Math.round(Math.min(1.25, Math.max(0.8, num)) * 100) / 100;
}

const VALID_TIERS: TranslationTier[] = ['local', 'hybrid', 'custom'];
const VALID_DS_POLICIES: DsRoutePolicy[] = ['smart', 'always'];
const VALID_CUSTOM_POLICIES: CustomApiPolicy[] = ['always', 'smart'];
const VALID_STYLES: TranslateStyle[] = ['tactical', 'casual', 'literal', 'polite'];
const VALID_TARGETS: TargetLang[] = ['zh-CN', 'en', 'ru', 'ja', 'ko'];
const VALID_SOURCES: SourceLang[] = ['auto', ...VALID_TARGETS];
const VALID_CHANNELS: SendChannel[] = ['team', 'clan', 'auto'];
const VALID_UI_LANGS: UiLangPref[] = ['auto', 'zh-CN', 'en', 'ru'];
const VALID_CLOSE_ACTIONS: CloseAction[] = ['ask', 'tray', 'exit'];

export const DEFAULT_TRANSLATE_PREFS: TranslatePrefs = {
  cloudEnabled: true,
  style: 'tactical',
  rustSlang: true,
  preserveEntities: true,
  concise: true,
  autoSendPrefix: '',
  temperature: 0.1,
  customGlossary: [],
};

export const DEFAULT_SETTINGS: Settings = {
  tier: 'hybrid',
  dsPolicy: 'smart',
  customPolicy: 'always',
  neverFallback: false,
  bidirectionalZhEn: true,
  sourceLang: 'auto',
  targetLang: 'zh-CN',
  sendChannel: 'team',
  gatewayUrl: DEFAULT_GATEWAY_URL,
  routerThreshold: 0.3,
  translatePrefs: { ...DEFAULT_TRANSLATE_PREFS },
  uiLang: 'auto',
  closeAction: 'ask',
  uiScale: 1,
};

function sanitizeGlossary(list: unknown): GlossaryEntry[] {
  if (!Array.isArray(list)) return [];
  const out: GlossaryEntry[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Partial<GlossaryEntry>;
    const src = typeof rec.src === 'string' ? rec.src.trim().slice(0, 24) : '';
    const dst = typeof rec.dst === 'string' ? rec.dst.trim().slice(0, 24) : '';
    if (!src || !dst) continue;
    out.push({ src, dst });
    if (out.length >= 12) break;
  }
  return out;
}

function normalizePrefs(raw?: Partial<TranslatePrefs>): TranslatePrefs {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_TRANSLATE_PREFS };
  const style = VALID_STYLES.includes(raw.style as TranslateStyle) ? (raw.style as TranslateStyle) : DEFAULT_TRANSLATE_PREFS.style;
  const temp =
    typeof raw.temperature === 'number' && Number.isFinite(raw.temperature)
      ? Math.round(Math.min(0.7, Math.max(0.0, raw.temperature)) * 10) / 10
      : DEFAULT_TRANSLATE_PREFS.temperature;
  return {
    cloudEnabled: raw.cloudEnabled !== undefined ? Boolean(raw.cloudEnabled) : DEFAULT_TRANSLATE_PREFS.cloudEnabled,
    style,
    rustSlang: raw.rustSlang !== undefined ? Boolean(raw.rustSlang) : DEFAULT_TRANSLATE_PREFS.rustSlang,
    preserveEntities: raw.preserveEntities !== undefined ? Boolean(raw.preserveEntities) : DEFAULT_TRANSLATE_PREFS.preserveEntities,
    concise: raw.concise !== undefined ? Boolean(raw.concise) : DEFAULT_TRANSLATE_PREFS.concise,
    autoSendPrefix: typeof raw.autoSendPrefix === 'string' ? raw.autoSendPrefix.slice(0, 16) : '',
    temperature: temp,
    customGlossary: sanitizeGlossary(raw.customGlossary),
  };
}

export function hasSavedSettings(): boolean {
  try {
    return Boolean(localStorage.getItem(STORAGE_KEY));
  } catch {
    return false;
  }
}

export function loadSettings(): Settings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS, translatePrefs: { ...DEFAULT_TRANSLATE_PREFS } };
    const parsed = JSON.parse(raw) as Omit<Partial<Settings>, 'tier'> & { tier?: string };
    const rawUrl = typeof parsed.gatewayUrl === 'string' ? parsed.gatewayUrl.trim().replace(/\/+$/, '') : '';
    const gatewayUrl =
      !rawUrl || rawUrl === 'http://127.0.0.1:8799' || rawUrl === 'https://api.scrapbox.example.com'
        ? DEFAULT_GATEWAY_URL
        : rawUrl;
    // 兼容旧版 'cloud' 档位：自动迁移为 DS API 优化 + 全程官方 DS API 策略
    const migratedFromCloud = parsed.tier === 'cloud';
    const tier: TranslationTier = migratedFromCloud
      ? 'hybrid'
      : VALID_TIERS.includes(parsed.tier as TranslationTier)
        ? (parsed.tier as TranslationTier)
        : DEFAULT_SETTINGS.tier;
    const dsPolicy: DsRoutePolicy = migratedFromCloud
      ? 'always'
      : VALID_DS_POLICIES.includes(parsed.dsPolicy as DsRoutePolicy)
        ? (parsed.dsPolicy as DsRoutePolicy)
        : DEFAULT_SETTINGS.dsPolicy;
    const customPolicy: CustomApiPolicy = VALID_CUSTOM_POLICIES.includes(parsed.customPolicy as CustomApiPolicy)
      ? (parsed.customPolicy as CustomApiPolicy)
      : DEFAULT_SETTINGS.customPolicy;
    return {
      tier,
      dsPolicy,
      customPolicy,
      neverFallback: Boolean(parsed.neverFallback),
      bidirectionalZhEn:
        parsed.bidirectionalZhEn !== undefined
          ? Boolean(parsed.bidirectionalZhEn)
          : DEFAULT_SETTINGS.bidirectionalZhEn,
      sourceLang: VALID_SOURCES.includes(parsed.sourceLang as SourceLang)
        ? (parsed.sourceLang as SourceLang)
        : DEFAULT_SETTINGS.sourceLang,
      targetLang: VALID_TARGETS.includes(parsed.targetLang as TargetLang)
        ? (parsed.targetLang as TargetLang)
        : DEFAULT_SETTINGS.targetLang,
      sendChannel: VALID_CHANNELS.includes(parsed.sendChannel as SendChannel)
        ? (parsed.sendChannel as SendChannel)
        : DEFAULT_SETTINGS.sendChannel,
      gatewayUrl,
      routerThreshold: typeof parsed.routerThreshold === 'number'
        ? Math.min(0.8, Math.max(0.1, parsed.routerThreshold))
        : DEFAULT_SETTINGS.routerThreshold,
      translatePrefs: normalizePrefs(parsed.translatePrefs),
      uiLang: VALID_UI_LANGS.includes(parsed.uiLang as UiLangPref)
        ? (parsed.uiLang as UiLangPref)
        : DEFAULT_SETTINGS.uiLang,
      closeAction: VALID_CLOSE_ACTIONS.includes(parsed.closeAction as CloseAction)
        ? (parsed.closeAction as CloseAction)
        : DEFAULT_SETTINGS.closeAction,
      uiScale: clampUiScale((parsed as Partial<Settings>).uiScale),
    };
  } catch {
    return { ...DEFAULT_SETTINGS, translatePrefs: { ...DEFAULT_TRANSLATE_PREFS } };
  }
}

export function saveSettings(next: Settings): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage quota errors in restricted webviews.
  }
}

/** 查询用户是否已完成或跳过首次操作引导 */
export function hasSeenOnboarding(): boolean {
  try {
    return localStorage.getItem(ONBOARDING_SEEN_KEY) === '1';
  } catch {
    return true;
  }
}

/** 记录用户已看过或跳过首次操作引导（仍可随时从右上角手动打开） */
export function markOnboardingSeen(): void {
  try {
    localStorage.setItem(ONBOARDING_SEEN_KEY, '1');
  } catch {
    // Ignore storage quota errors in restricted webviews.
  }
}

/** 读取本地已追踪玩家列表 */
export function loadTrackedPlayers(): TrackedPlayer[] {
  try {
    const raw = localStorage.getItem(TRACKED_PLAYERS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((x): x is TrackedPlayer => Boolean(x && typeof x.steamId === 'string' && x.steamId.trim()))
      .map((x) => ({
        ...x,
        steamId: String(x.steamId).trim(),
        name: typeof x.name === 'string' && x.name.trim() ? x.name.trim() : String(x.steamId).trim(),
        note: typeof x.note === 'string' ? x.note.slice(0, 60) : '',
        addedAt: typeof x.addedAt === 'number' ? x.addedAt : Date.now(),
        nameHistory: Array.isArray(x.nameHistory)
          ? x.nameHistory.filter((n): n is string => typeof n === 'string' && Boolean(n.trim())).slice(0, 12)
          : [typeof x.name === 'string' ? x.name : String(x.steamId)],
      }))
      .slice(0, 50);
  } catch {
    return [];
  }
}

/** 持久化保存追踪玩家列表 */
export function saveTrackedPlayers(list: TrackedPlayer[]): void {
  try {
    localStorage.setItem(TRACKED_PLAYERS_KEY, JSON.stringify(list.slice(0, 50)));
  } catch {
    // 忽略受限环境存储异常
  }
}

/** 读取追踪异动提醒日志 */
export function loadTrackEvents(): TrackEvent[] {
  try {
    const raw = localStorage.getItem(TRACK_EVENTS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as TrackEvent[]).slice(0, 40) : [];
  } catch {
    return [];
  }
}

/** 持久化追踪异动提醒日志 */
export function saveTrackEvents(list: TrackEvent[]): void {
  try {
    localStorage.setItem(TRACK_EVENTS_KEY, JSON.stringify(list.slice(0, 40)));
  } catch {
    // 忽略受限环境存储异常
  }
}

/** 读取本地 SteamID -> 昵称缓存（用于补齐战队成员展示名） */
export function loadSteamNameCache(): Record<string, string> {
  try {
    const raw = localStorage.getItem(STEAM_NAMES_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

/** 记录 SteamID -> 昵称映射 */
export function rememberSteamName(steamId: string, name: string): Record<string, string> {
  const sid = steamId.trim();
  const clean = name.trim();
  const cache = loadSteamNameCache();
  if (!sid || !clean || clean === '未知队友' || /^Steam #\d+$/i.test(clean)) return cache;
  if (cache[sid] === clean) return cache;
  const next: Record<string, string> = { ...cache, [sid]: clean };
  const keys = Object.keys(next);
  if (keys.length > 500) {
    for (const k of keys.slice(0, keys.length - 500)) delete next[k];
  }
  try {
    localStorage.setItem(STEAM_NAMES_KEY, JSON.stringify(next));
  } catch {
    // 忽略受限环境存储异常
  }
  return next;
}
