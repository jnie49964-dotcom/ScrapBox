import type { ClanMessage, RustPlusState, SendChannel, SourceLang, TargetLang, TranslationTier } from './types';


export function formatClock(hours: number): string {
  const h = Math.floor(hours) % 24;
  const m = Math.floor((hours - Math.floor(hours)) * 60);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

export function formatTime(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function isDaytime(s: RustPlusState): boolean {
  return s.gameTime >= s.sunrise && s.gameTime < s.sunset;
}

/** 距离下一次昼夜切换的现实分钟数 */
export function minutesToSwitch(s: RustPlusState): number {
  const perHour = s.dayLengthMinutes / 24;
  const delta = isDaytime(s)
    ? s.sunset - s.gameTime
    : s.gameTime < s.sunrise
      ? s.sunrise - s.gameTime
      : 24 - s.gameTime + s.sunrise;
  return Math.max(1, Math.round(delta * perHour));
}

export const ROUTE_LABEL: Record<ClanMessage['route'], string> = {
  l0: '秒译',
  local_v3: '本机 1.8B',
  local_v4_tg4b: '本机 4B Pro',
  hybrid_cloud: '云端精译',
  cloud: '云端',
  custom: '自填 API',
  hybrid_custom: '自填精译',
};

export const LANG_LABEL: Record<TargetLang, string> = {
  'zh-CN': '中文',
  en: 'English',
  ru: 'Русский',
  ja: '日本語',
  ko: '한국어',
};

export const SOURCE_LANG_LABEL: Record<SourceLang, string> = {
  auto: '自动识别',
  ...LANG_LABEL,
};

export const CHANNEL_LABEL: Record<SendChannel, string> = {
  team: '队伍',
  clan: '战队',
  auto: '自动',
};

export const TIER_INFO: Record<TranslationTier, { title: string; desc: string }> = {
  local: { title: '独立本地', desc: '仅用本机微调模型，100% 离线，聊天内容不出电脑' },
  hybrid: { title: 'DS API 优化', desc: '本机模型毫秒响应，难句自动交由官方 DeepSeek API 精译' },
  custom: { title: '自定义 API', desc: '填写自己的 DeepSeek / OpenAI 兼容密钥，直连不经中转' },
};

/* ---------------- 玩家查询 ---------------- */

export type QueryKind = 'steamid' | 'profiles' | 'vanity' | 'name' | 'empty';

/** 识别用户输入的是 SteamID64、主页链接还是昵称，用于输入框下方的提示 */
export function parsePlayerQuery(raw: string): { kind: QueryKind; hint: string } {
  const q = raw.trim();
  if (!q) return { kind: 'empty', hint: '' };
  if (/^7656\d{13}$/.test(q)) return { kind: 'steamid', hint: '识别为 SteamID64，可精确查询' };
  if (/steamcommunity\.com\/profiles\/7656\d{13}/i.test(q)) return { kind: 'profiles', hint: '识别为 Steam 主页链接' };
  if (/steamcommunity\.com\/id\/[\w-]+/i.test(q)) return { kind: 'vanity', hint: '识别为 Steam 自定义链接' };
  if (/^\d+$/.test(q)) return { kind: 'name', hint: 'SteamID64 应为 17 位、以 7656 开头' };
  return { kind: 'name', hint: '按昵称查询，同名时返回最相关的一位' };
}

const COUNTRY: Record<string, string> = {
  CN: '中国', DE: '德国', PL: '波兰', RU: '俄罗斯', US: '美国', GB: '英国', FR: '法国', UA: '乌克兰', SE: '瑞典',
};
export function countryName(code?: string): string | undefined {
  if (!code) return undefined;
  return COUNTRY[code.toUpperCase()] ?? code.toUpperCase();
}

export function accountAge(iso?: string): { label: string; months: number } | undefined {
  if (!iso) return undefined;
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return undefined;
  const months = Math.max(0, Math.floor((Date.now() - t) / (30.44 * 86400000)));
  return { months, label: months >= 12 ? `${Math.floor(months / 12)} 年` : `${Math.max(1, months)} 个月` };
}

/** 大数字压缩显示：1 960 000 → 196万 */
export function compact(n: number): string {
  if (n >= 1e8) return `${(n / 1e8).toFixed(1)}亿`;
  if (n >= 1e4) return `${(n / 1e4).toFixed(n >= 1e6 ? 0 : 1)}万`;
  return n.toLocaleString();
}

const RECENT_KEY = 'scrapbox.recentPlayers.v1';
export interface RecentPlayer { steamId: string; name: string; avatarTag: string }
export function loadRecentPlayers(): RecentPlayer[] {
  try {
    const v = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
    return Array.isArray(v) ? v.slice(0, 6) : [];
  } catch {
    return [];
  }
}
export function pushRecentPlayer(p: RecentPlayer): RecentPlayer[] {
  const next = [p, ...loadRecentPlayers().filter((x) => x.steamId !== p.steamId)].slice(0, 6);
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(next));
  } catch {
    /* ignore */
  }
  return next;
}
