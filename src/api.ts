import { clampUiScale, DEFAULT_GATEWAY_URL, DEFAULT_TRANSLATE_PREFS, isPlaceholderGatewayUrl, loadSettings } from './store';
import type {
  AppUpdateInfo,
  BotConfig,
  BotStatusResponse,
  ClanMessage,
  ComputeMode,
  CustomApiPolicy,
  CustomApiTestResult,
  DeployProgress,
  DesktopAppSettings,
  DsRoutePolicy,
  EnvSetupProgress,
  GameWatchStatus,
  GatewayStatus,
  LocalEngineStatus,
  MidiLoopMode,
  MidiOverviewResponse,
  MidiPlaybackStatus,
  MidiSongInfo,
  MinimapConfig,
  MinimapStatusSnapshot,
  ModelManifestResponse,
  ModelReleaseItem,
  PlayerStats,
  PushListenStatus,
  RenderMode,
  RustItemCatalogEntry,
  RustPlusArchiveSummary,
  RustPlusState,
  SavedRustServer,
  SendChannel,
  ServerEntry,
  SourceLang,
  SystemInfo,
  TargetLang,
  TranslateBackendConfig,
  TranslatePrefs,
  TranslateResult,
  TranslateRoute,
  TranslationTier,
  UiLang,
  VaultStatus,
} from './types';

interface TauriInternals {
  invoke: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
}

declare global {
  interface Window {
    __TAURI_INTERNALS__?: TauriInternals;
    __SCRAPBOX_DESKTOP__?: boolean;
    __SCRAPBOX_FRAMELESS__?: boolean;
    ipc?: { postMessage: (msg: string) => void };
  }
}

export const APP_VERSION = '0.5.4';

export function isTauriRuntime(): boolean {
  return Boolean(typeof window !== 'undefined' && window.__TAURI_INTERNALS__?.invoke);
}

export function isDesktopApp(): boolean {
  return isTauriRuntime() || Boolean(typeof window !== 'undefined' && window.__SCRAPBOX_DESKTOP__);
}

/** 是否运行在无边框桌面壳中 */
export function isFramelessDesktop(): boolean {
  return Boolean(typeof window !== 'undefined' && window.__SCRAPBOX_FRAMELESS__);
}

/** 安全向桌面壳发送窗口控制 IPC 指令 */
export function desktopWindowAction(cmd: string): boolean {
  try {
    if (typeof window !== 'undefined' && typeof window.ipc?.postMessage === 'function') {
      window.ipc.postMessage(cmd);
      return true;
    }
  } catch {
    // 浏览器预览环境或 IPC 不可用时忽略
  }
  return false;
}

/** 设置界面缩放比例（桌面端调用原生 WebView zoom，预览模式回退 CSS zoom） */
export function setDesktopZoom(scale: number): void {
  const clamped = clampUiScale(scale);
  if (desktopWindowAction(`win:zoom:${clamped.toFixed(2)}`)) {
    if (typeof document !== 'undefined') {
      const style = document.documentElement.style as CSSStyleDeclaration & { zoom?: string };
      style.zoom = '';
    }
    return;
  }
  if (typeof document !== 'undefined') {
    const style = document.documentElement.style as CSSStyleDeclaration & { zoom?: string };
    style.zoom = clamped === 1 ? '' : String(clamped);
  }
}

/** 退出桌面端进程（向原生壳发送 win:quit）；非原生壳返回 false 供前端降级提示 */
export function quitDesktopApp(): boolean {
  if (isTauriRuntime()) {
    void invokeTauri('quit_app').catch(() => {
      desktopWindowAction('win:quit');
    });
    return true;
  }
  return desktopWindowAction('win:quit');
}

/** 统一窗口控制动作（close 表示最小化到托盘，quit 表示彻底退出） */
export function windowAction(action: 'minimize' | 'toggle-max' | 'close' | 'quit'): boolean {
  switch (action) {
    case 'minimize':
      return desktopWindowAction('win:minimize');
    case 'toggle-max':
      return desktopWindowAction('win:toggle-max');
    case 'close':
      return desktopWindowAction('win:hide-tray');
    case 'quit':
      return quitDesktopApp();
  }
}

async function invokeTauri<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (!window.__TAURI_INTERNALS__?.invoke) {
    throw new Error('Tauri runtime unavailable');
  }
  return window.__TAURI_INTERNALS__.invoke<T>(cmd, args);
}

/* ---------------- Interactive Mock Runtime (Browser Preview) ---------------- */

function makeAvatarDataUri(tag: string, hue: number): string {
  const safeTag = tag.replace(/[<>&"']/g, '').slice(0, 2).toUpperCase();
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128">
    <defs>
      <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="hsl(${hue},38%,24%)"/>
        <stop offset="100%" stop-color="hsl(${(hue + 24) % 360},30%,13%)"/>
      </linearGradient>
    </defs>
    <rect width="128" height="128" rx="22" fill="url(#bg)"/>
    <circle cx="64" cy="48" r="22" fill="hsl(${hue},45%,36%)"/>
    <path d="M24 114c4-24 22-36 40-36s36 12 40 36" fill="hsl(${hue},42%,30%)"/>
    <text x="64" y="55" text-anchor="middle" font-family="system-ui,sans-serif" font-weight="700" font-size="22" fill="hsl(${hue},80%,86%)">${safeTag}</text>
  </svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

const NOW_SEC = Math.floor(Date.now() / 1000);

const mockState = {
  vault: {
    hasGatewayToken: true,
    hasRustCredentials: true,
    maskedSteamId: '7656••••••••4921',
    maskedServerId: 'b482••••••9e1a',
    dpapiProtected: true,
  } as VaultStatus,
  engine: {
    installed: true,
    running: true,
    computeMode: 'balanced',
    activeDevice: 'balanced',
    activeModelId: 'scrapbox-mt-v3-q5_k_m',
    modelFamily: 'hymt',
    installedModels: ['scrapbox-mt-v3-q5_k_m.gguf'],
    idleUnloadMinutes: 0,
    modelName: 'ScrapBox v1.0 Lite (1.8B)',
    quant: 'Q5_K_M',
    enginePath: '%LOCALAPPDATA%\\ScrapBox\\engines\\llama-server.exe',
    modelPath: '%LOCALAPPDATA%\\ScrapBox\\models\\scrapbox-mt-v3-q5_k_m.gguf',
    port: 18080,
    rssMb: 1393,
    p50Ms: 294,
    p90Ms: 444,
    belowNormalPriority: true,
    jobObjectBound: true,
  } as LocalEngineStatus,
  rustplus: {
    connected: true,
    connecting: false,
    serverName: 'Rustoria.co - EU Main | Vanilla',
    map: 'Procedural Map',
    mapSize: 4250,
    seed: 1847291042,
    salt: 912044,
    wipeTime: NOW_SEC - 19 * 3600,
    camerasEnabled: true,
    clanTag: 'SBX',
    clanName: 'ScrapBox Squad',
    clanMemberCount: 7,
    clanMembers: [
      { steamId: '76561198011223344', name: 'Kestrel', roleName: 'Leader', rank: 1, isOnline: true, isInTeam: true, grid: 'M14' },
      { steamId: '76561198055667788', name: 'Mirek', roleName: 'Officer', rank: 2, isOnline: true, isInTeam: true, grid: 'M14' },
      { steamId: '76561198099887766', name: 'Nadia', roleName: 'Member', rank: 3, isOnline: true, isInTeam: true, grid: 'K12' },
      { steamId: '76561198044332211', name: 'Vortex', roleName: 'Member', rank: 3, isOnline: true, isInTeam: true, grid: 'L15' },
      { steamId: '76561198077119900', name: 'Riven', roleName: 'Member', rank: 3, isOnline: false, isInTeam: true, grid: 'H19' },
      { steamId: '76561198066445522', name: 'Boreal', roleName: 'Officer', rank: 2, isOnline: true, isInTeam: false },
      { steamId: '76561198033118899', name: 'Asher', roleName: 'Member', rank: 3, isOnline: false, isInTeam: false },
    ],
    activeEvents: [
      { kind: 'cargo', grid: 'M22', label: '货船' },
      { kind: 'crate', grid: '大油井', label: '密码箱' },
    ],
    players: 382,
    maxPlayers: 450,
    queued: 14,
    gameTime: 16.4,
    sunrise: 6.2,
    sunset: 19.8,
    dayLengthMinutes: 45,
    members: [
      {
        steamId: '76561198011223344',
        name: 'Kestrel',
        grid: 'M14',
        x: 2140,
        y: -820,
        isAlive: true,
        isOnline: true,
        isLeader: true,
        hp: 100,
        spawnTime: NOW_SEC - 42 * 60,
        clanRole: '队长',
        avatarUrl: makeAvatarDataUri('KT', 22),
      },
      {
        steamId: '76561198055667788',
        name: 'Mirek',
        grid: 'M14',
        x: 2195,
        y: -790,
        isAlive: true,
        isOnline: true,
        isLeader: false,
        hp: 82,
        spawnTime: NOW_SEC - 27 * 60,
        clanRole: '官员',
        avatarUrl: makeAvatarDataUri('MK', 142),
      },
      {
        steamId: '76561198099887766',
        name: 'Nadia',
        grid: 'K12',
        x: 1520,
        y: -210,
        isAlive: true,
        isOnline: true,
        isLeader: false,
        hp: 94,
        spawnTime: NOW_SEC - 65 * 60,
        clanRole: '成员',
        avatarUrl: makeAvatarDataUri('ND', 198),
      },
      {
        steamId: '76561198044332211',
        name: 'Vortex',
        grid: 'L15',
        x: 1840,
        y: -1120,
        isAlive: false,
        isOnline: true,
        isLeader: false,
        hp: 0,
        deathTime: NOW_SEC - 4 * 60,
        clanRole: '成员',
        avatarUrl: makeAvatarDataUri('VX', 344),
      },
      {
        steamId: '76561198077119900',
        name: 'Riven',
        grid: 'H19',
        x: 840,
        y: -2060,
        isAlive: true,
        isOnline: false,
        isLeader: false,
        hp: 100,
        spawnTime: NOW_SEC - 190 * 60,
        clanRole: '成员',
        avatarUrl: makeAvatarDataUri('RI', 222),
      },
    ],
  } as RustPlusState,
};

const L0_MAP: Record<string, Record<TargetLang, string>> = {
  gg: { 'zh-CN': 'gg', en: 'gg', ru: 'gg', ja: 'gg', ko: 'gg' },
  ty: { 'zh-CN': '谢谢', en: 'ty', ru: 'спс', ja: 'ありがとう', ko: '감사' },
  thx: { 'zh-CN': '谢谢', en: 'thx', ru: 'спс', ja: 'ありがとう', ko: '고마워' },
  np: { 'zh-CN': '没事', en: 'np', ru: 'нз', ja: 'どういたしまして', ko: '괜찮아' },
  omw: { 'zh-CN': '在路上了', en: 'on my way', ru: 'уже иду', ja: '向かってる', ko: '가는 중' },
  afk: { 'zh-CN': '暂离', en: 'afk', ru: 'афк', ja: '離席中', ko: '자리비움' },
  c4: { 'zh-CN': 'C4 炸药', en: 'C4', ru: 'C4', ja: 'C4', ko: 'C4' },
  tc: { 'zh-CN': '领地柜 (TC)', en: 'TC', ru: 'шкаф (TC)', ja: 'TC (領地棚)', ko: '도구함 (TC)' },
  fob: { 'zh-CN': '前线基地 (FOB)', en: 'FOB', ru: 'ФОБ', ja: '前線拠点 (FOB)', ko: '전진기지 (FOB)' },
};

const SAMPLE_TRANSLATIONS: Array<{
  match: RegExp;
  zh: string;
  en: string;
  ru: string;
  pCloud: number;
  entities: string[];
}> = [
  {
    match: /bag|睡袋|спаль/i,
    zh: 'Kestrel 快来 M14 给我放个睡袋，外面有一队满配在蹲门',
    en: 'Kestrel come bag me at M14, full-kit squad doorcamping outside',
    ru: 'Kestrel, поставь спальник на M14, снаружи фулл-гиры кемпят дверь',
    pCloud: 0.14,
    entities: ['Kestrel', 'M14'],
  },
  {
    match: /oil|油|нефт|hv|火箭|ракет/i,
    zh: '大油井上面打了，带 4 发高速火箭反抄，别让小飞机起飞',
    en: 'Large Oil is active, bring 4 HV rockets to counter before mini takes off',
    ru: 'Большая нефтянка горит, несите 4 скоростные ракеты на контррейд',
    pCloud: 0.21,
    entities: ['4'],
  },
  {
    match: /tc|upkeep|维护|硫|sulfur|сера/i,
    zh: '领地柜只剩 2 小时维护费了，需要高金和硫磺，别再把矿拿去搓弹了',
    en: 'TC upkeep only has 2h left, need HQM and sulfur—stop crafting ammo',
    ru: 'В шкафу обслуживания на 2 часа, нужен МВК и сера, хватит крафтить патроны',
    pCloud: 0.41,
    entities: ['TC', '2'],
  },
  {
    match: /raid|抄|炸|рейд/i,
    zh: '东边 N16 听到火箭筒炸墙声，至少 6 个人在抄，全员先回主家架枪',
    en: 'Hearing rockets at N16 east, at least 6 deep raiding—everyone hold roof at main',
    ru: 'На N16 слышны ракеты, их минимум шестеро, все на крышу мейна',
    pCloud: 0.18,
    entities: ['N16', '6'],
  },
];

const MOCK_SERVERS: ServerEntry[] = [
  {
    id: 'bm-2891041',
    name: 'Rustoria.co - EU Main | Vanilla | Weekly',
    ip: '148.251.88.24',
    port: 28015,
    players: 382,
    maxPlayers: 450,
    queued: 14,
    map: 'Procedural Map 4250',
    wipeAgeHours: 19,
    region: 'EU',
  },
  {
    id: 'bm-3041192',
    name: 'Rustafied.com - EU Medium III | Biweekly',
    ip: '51.89.174.112',
    port: 28015,
    players: 296,
    maxPlayers: 350,
    queued: 4,
    map: 'Procedural Map 4000',
    wipeAgeHours: 64,
    region: 'EU',
  },
  {
    id: 'bm-1934401',
    name: 'Atlas - EU 2x Trio | No BPs | Fast Smelt',
    ip: '195.201.14.90',
    port: 28020,
    players: 214,
    maxPlayers: 250,
    queued: 0,
    map: 'Barren 3750',
    wipeAgeHours: 31,
    region: 'EU',
  },
  {
    id: 'bm-4100238',
    name: 'Rusticated - US Main | Thursday Wipe',
    ip: '104.192.227.45',
    port: 28015,
    players: 412,
    maxPlayers: 450,
    queued: 29,
    map: 'Procedural Map 4500',
    wipeAgeHours: 12,
    region: 'US',
  },
];

const MOCK_PLAYERS: PlayerStats[] = [
  {
    steamId: '76561198011223344',
    name: 'Kestrel',
    avatarTag: 'KT',
    avatarUrl: makeAvatarDataUri('KT', 22),
    hoursPlayed: 4120,
    kdRatio: 2.84,
    kills: 18420,
    deaths: 6485,
    headshotPct: 38.4,
    wipeKills: 142,
    privacyProxied: true,
    lastSeen: '正在游戏',
    profileUrl: 'https://steamcommunity.com/profiles/76561198011223344',
    countryCode: 'DE',
    accountCreated: '2014-03-18',
    status: 'in_game',
    currentServer: 'Rustoria.co - EU Main | Vanilla',
    profilePrivate: false,
    hoursLast2Weeks: 46,
    vacBans: 0,
    gameBans: 0,
    daysSinceLastBan: null,
    accuracyPct: 27.6,
    rocketsFired: 3184,
    c4Thrown: 912,
    revives: 412,
    gather: { wood: 2_840_000, stone: 1_960_000, metal: 1_120_000, sulfur: 684_000, hqm: 42_500 },
    recentServers: [
      { name: 'Rustoria.co - EU Main | Vanilla', hours: 38, lastPlayed: '正在游戏' },
      { name: 'Rustafied.com - EU Medium III', hours: 6, lastPlayed: '9 天前' },
      { name: 'Atlas - EU 2x Trio', hours: 2, lastPlayed: '13 天前' },
    ],
    nameHistory: ['Kestrel', 'kest', 'KSTRL | rustoria'],
  },
  {
    steamId: '76561198055667788',
    name: 'Mirek',
    avatarTag: 'MK',
    avatarUrl: makeAvatarDataUri('MK', 142),
    hoursPlayed: 2680,
    kdRatio: 2.15,
    kills: 11240,
    deaths: 5228,
    headshotPct: 33.1,
    wipeKills: 98,
    privacyProxied: true,
    lastSeen: '正在游戏',
    profileUrl: 'https://steamcommunity.com/profiles/76561198055667788',
    countryCode: 'PL',
    accountCreated: '2016-11-02',
    status: 'in_game',
    currentServer: 'Rustoria.co - EU Main | Vanilla',
    profilePrivate: false,
    hoursLast2Weeks: 31,
    vacBans: 0,
    gameBans: 0,
    daysSinceLastBan: null,
    accuracyPct: 24.9,
    rocketsFired: 1460,
    c4Thrown: 388,
    revives: 264,
    gather: { wood: 1_640_000, stone: 1_210_000, metal: 702_000, sulfur: 391_000, hqm: 24_800 },
    recentServers: [{ name: 'Rustoria.co - EU Main | Vanilla', hours: 29, lastPlayed: '正在游戏' }],
    nameHistory: ['Mirek', 'mirek_pl'],
  },
  {
    steamId: '76561198044332211',
    name: 'Vortex',
    avatarTag: 'VX',
    avatarUrl: makeAvatarDataUri('VX', 344),
    hoursPlayed: 312,
    kdRatio: 7.92,
    kills: 4120,
    deaths: 520,
    headshotPct: 71.3,
    wipeKills: 211,
    privacyProxied: true,
    lastSeen: '3 小时前',
    profileUrl: 'https://steamcommunity.com/profiles/76561198044332211',
    countryCode: 'US',
    accountCreated: '2026-08-21',
    status: 'offline',
    profilePrivate: false,
    hoursLast2Weeks: 118,
    vacBans: 0,
    gameBans: 1,
    daysSinceLastBan: 142,
    accuracyPct: 58.2,
    rocketsFired: 96,
    c4Thrown: 22,
    revives: 18,
    gather: { wood: 84_000, stone: 51_000, metal: 22_000, sulfur: 9_000, hqm: 640 },
    recentServers: [
      { name: 'Rusticated - US Main | Thursday Wipe', hours: 71, lastPlayed: '3 小时前' },
      { name: 'Rustoria.co - EU Main | Vanilla', hours: 12, lastPlayed: '2 天前' },
    ],
    nameHistory: ['Vortex', 'xX_v0rt3x', 'ttv/vortexrust', 'Player'],
  },
  {
    steamId: '76561198099887766',
    name: 'Nadia',
    avatarTag: 'ND',
    avatarUrl: makeAvatarDataUri('ND', 198),
    hoursPlayed: 1890,
    kdRatio: 1.92,
    kills: 7650,
    deaths: 3984,
    headshotPct: 31.8,
    wipeKills: 76,
    privacyProxied: true,
    lastSeen: '12 分钟前',
    profileUrl: 'https://steamcommunity.com/profiles/76561198099887766',
    countryCode: 'RU',
    accountCreated: '2018-06-09',
    status: 'online',
    profilePrivate: true,
    vacBans: 0,
    gameBans: 0,
    daysSinceLastBan: null,
    nameHistory: ['Nadia'],
  },
];

export const INITIAL_MESSAGES: ClanMessage[] = [
  {
    id: 'm-1',
    channel: 'clan',
    sender: 'Mirek',
    grid: 'M14',
    original: 'need 4 hv rockets at large oil, mini inbound from N16',
    translated: '大油需要 4 发高速火箭，N16 方向有小飞机飞过来了',
    route: 'local_v3',
    latencyMs: 268,
    pCloud: 0.16,
    timestamp: Date.now() - 1000 * 140,
    protectedEntities: ['4', 'N16'],
  },
  {
    id: 'm-2',
    channel: 'team',
    sender: 'Nadia',
    grid: 'K12',
    original: 'они 6 человек рейдять наш фоб на K12, не выходите в одиночку',
    translated: '他们 6 个人正在抄我们 K12 的前线基地，别单独出门',
    route: 'hybrid_cloud',
    latencyMs: 395,
    pCloud: 0.44,
    timestamp: Date.now() - 1000 * 84,
    protectedEntities: ['6', 'K12'],
  },
  {
    id: 'm-3',
    channel: 'clan',
    sender: 'Kestrel',
    grid: 'M14',
    original: 'omw',
    translated: '在路上了',
    route: 'l0',
    latencyMs: 2,
    pCloud: 0.0,
    timestamp: Date.now() - 1000 * 42,
    outgoing: true,
  },
  {
    id: 'm-4',
    channel: 'team',
    sender: 'Mirek',
    grid: 'M14',
    original: 'dont craft rockets yet, tc upkeep only has 2h left',
    translated: '先别搓火箭，领地柜维护费只剩 2 小时了',
    route: 'local_v3',
    latencyMs: 294,
    pCloud: 0.21,
    timestamp: Date.now() - 1000 * 15,
    protectedEntities: ['TC', '2'],
  },
];

const SIMULATED_INCOMING: Array<{ sender: string; grid: string; original: string; translated: string; route: 'l0' | 'local_v3' | 'hybrid_cloud'; pCloud: number; entities?: string[] }> = [
  {
    sender: 'Nadia',
    grid: 'K12',
    original: 'bag me at K12 tower pls, two nakeds grubbing with db',
    translated: '请在 K12 哨塔给我放个睡袋，两个裸男拿双管喷当老六',
    route: 'local_v3',
    pCloud: 0.19,
    entities: ['K12'],
  },
  {
    sender: 'Mirek',
    grid: 'N15',
    original: 'брат не открывай бункер, сверху 3 с калашами сидят',
    translated: '兄弟别开掩体门，上面蹲着 3 个拿 AK 的',
    route: 'hybrid_cloud',
    pCloud: 0.48,
    entities: ['3'],
  },
  {
    sender: 'Vortex',
    grid: 'L15',
    original: 'ty',
    translated: '谢谢',
    route: 'l0',
    pCloud: 0,
  },
  {
    sender: 'Mirek',
    grid: 'M14',
    original: 'they are juiced at M14 road, beam the last guy on roof',
    translated: 'M14 马路上那队超肥，把房顶最后一个秒了',
    route: 'local_v3',
    pCloud: 0.22,
    entities: ['M14'],
  },
];

let simIdx = 0;
export function nextSimulatedMessage(): ClanMessage {
  const pick = SIMULATED_INCOMING[simIdx % SIMULATED_INCOMING.length];
  simIdx += 1;
  return {
    id: `sim-${Date.now()}-${simIdx}`,
    channel: 'clan',
    sender: pick.sender,
    grid: pick.grid,
    original: pick.original,
    translated: pick.translated,
    route: pick.route,
    latencyMs: pick.route === 'l0' ? 2 : pick.route === 'local_v3' ? 276 : 412,
    pCloud: pick.pCloud,
    timestamp: Date.now(),
    protectedEntities: pick.entities,
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function extractEntities(text: string): string[] {
  const matches = text.match(/\b[A-Z]\d{1,2}\b|\b\d+(?:k|m|x)?\b|https?:\/\/\S+/gi) || [];
  return Array.from(new Set(matches)).slice(0, 6);
}

/* ---------------- Public Unified API ---------------- */

const GATEWAY_TOKEN_STORE = 'scrapbox.gateway.tokens.v1';

export function normalizeGatewayUrl(url?: string): string {
  const clean = (url || '').trim().replace(/\/+$/, '');
  return clean || DEFAULT_GATEWAY_URL;
}

function readTokenMap(): Record<string, string> {
  try {
    const raw = localStorage.getItem(GATEWAY_TOKEN_STORE);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

export function getGatewayToken(gatewayUrl?: string): string | null {
  const key = normalizeGatewayUrl(gatewayUrl || loadSettings().gatewayUrl);
  const tok = readTokenMap()[key];
  return typeof tok === 'string' && tok.trim() ? tok.trim() : null;
}

function setGatewayToken(gatewayUrl: string, token: string): void {
  try {
    const map = readTokenMap();
    map[normalizeGatewayUrl(gatewayUrl)] = token;
    localStorage.setItem(GATEWAY_TOKEN_STORE, JSON.stringify(map));
  } catch {
    // ignore storage errors
  }
}

export function clearGatewayToken(gatewayUrl?: string): void {
  try {
    const map = readTokenMap();
    delete map[normalizeGatewayUrl(gatewayUrl || loadSettings().gatewayUrl)];
    localStorage.setItem(GATEWAY_TOKEN_STORE, JSON.stringify(map));
  } catch {
    // ignore
  }
}

async function fetchWithTimeout(url: string, init: RequestInit = {}, timeoutMs = 8000): Promise<Response> {
  const ctrl = new AbortController();
  const timer = window.setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } catch (err) {
    if (err instanceof Error && (err.name === 'AbortError' || /abort/i.test(err.message))) {
      throw new Error('连接超时，请检查网关地址或网络');
    }
    throw err;
  } finally {
    window.clearTimeout(timer);
  }
}

function gatewayErrorMessage(code?: string, status?: number): string {
  switch (code) {
    case 'paused_by_admin':
      return '云端翻译已被管理员暂停';
    case 'kill_switch':
      return '云端翻译已关闭';
    case 'daily_budget_exhausted':
      return '今日云端额度已用完';
    case 'upstream_not_configured':
      return '服务端未配置密钥';
    case 'rate_limit_exceeded':
      return '请求过于频繁，请稍后再试';
    case 'invalid_invite_code':
      return '邀请码不正确';
    case 'upstream_timeout':
      return '云端翻译超时';
    case 'admin_not_configured':
      return '服务端未设置 ADMIN_TOKEN';
    case 'forbidden':
      return '管理员口令不正确';
    default:
      return status ? `中转服务返回错误 (${status})` : '无法连接中转服务器';
  }
}

/** 合并前端本地网关令牌激活状态，避免被后端硬编码字段掩盖 */
function mergeVaultStatus(gwUrl: string, data: VaultStatus): VaultStatus {
  return {
    ...data,
    hasGatewayToken: Boolean(getGatewayToken(gwUrl)),
  };
}

export async function getVaultStatus(): Promise<VaultStatus> {
  if (isTauriRuntime()) return invokeTauri<VaultStatus>('vault_status');
  const gwUrl = loadSettings().gatewayUrl;
  const res = await fetchWithTimeout('/api/rustplus/vault', { method: 'GET' }, 4000);
  if (!res.ok) throw new Error('无法读取 Rust+ 凭据状态');
  const data = (await res.json()) as VaultStatus;
  return mergeVaultStatus(gwUrl, data);
}

export async function saveRustCredentials(payload: {
  steamId: string;
  serverId: string;
  playerToken: string;
  authToken: string;
  host?: string;
  port?: number;
  useProxy?: boolean;
}): Promise<VaultStatus> {
  if (isTauriRuntime()) return invokeTauri<VaultStatus>('save_rust_credentials', payload);
  const res = await fetchWithTimeout(
    '/api/rustplus/credentials',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    },
    5000
  );
  const body = (await res.json().catch(() => ({}))) as VaultStatus & { error?: string };
  if (!res.ok) throw new Error(body.error || '保存 Rust+ 凭据失败');
  return mergeVaultStatus(loadSettings().gatewayUrl, body);
}

export async function parseAndSaveRustCredentials(raw: string): Promise<{
  vault: VaultStatus;
  parsedFields: string[];
  missingFields: string[];
}> {
  if (isTauriRuntime()) return invokeTauri('parse_rust_credentials', { raw });
  const res = await fetchWithTimeout(
    '/api/rustplus/parse',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ raw }),
    },
    5000
  );
  const body = (await res.json().catch(() => ({}))) as {
    vault?: VaultStatus;
    parsedFields?: string[];
    missingFields?: string[];
    error?: string;
  };
  if (!res.ok || !body.vault) {
    throw new Error(body.error || '未能识别粘贴内容中的 Rust+ 参数');
  }
  return {
    vault: mergeVaultStatus(loadSettings().gatewayUrl, body.vault),
    parsedFields: body.parsedFields || [],
    missingFields: body.missingFields || [],
  };
}

export async function clearVault(): Promise<VaultStatus> {
  if (isTauriRuntime()) return invokeTauri<VaultStatus>('clear_vault');
  clearGatewayToken(loadSettings().gatewayUrl);
  const res = await fetchWithTimeout('/api/rustplus/vault', { method: 'DELETE' }, 5000);
  const body = (await res.json().catch(() => ({}))) as VaultStatus & { error?: string };
  if (!res.ok) throw new Error(body.error || '清除 Rust+ 凭据失败');
  mockState.vault = { ...body, hasGatewayToken: false };
  return { ...body, hasGatewayToken: false };
}

export async function checkGatewayStatus(gatewayUrl?: string): Promise<GatewayStatus> {
  const base = normalizeGatewayUrl(gatewayUrl || loadSettings().gatewayUrl);
  if (isPlaceholderGatewayUrl(base)) {
    throw new Error('尚未配置云端节点地址');
  }
  const t0 = performance.now();
  const res = await fetchWithTimeout(`${base}/v1/status`, { method: 'GET' }, 5000);
  const pingMs = Math.max(1, Math.round(performance.now() - t0));
  if (!res.ok) {
    throw new Error(`服务器状态检查失败 (${res.status})`);
  }
  const data = (await res.json()) as Partial<GatewayStatus>;
  return {
    ok: Boolean(data.ok),
    service: String(data.service || 'scrapbox-gateway'),
    version: String(data.version || '0.3.0'),
    cloudEnabled: data.cloudEnabled !== undefined ? Boolean(data.cloudEnabled) : Boolean(data.cloudAvailable),
    cloudAvailable: Boolean(data.cloudAvailable),
    cloudReason: String(data.cloudReason || 'unknown'),
    model: String(data.model || 'deepseek-chat'),
    uptimeSec: Number(data.uptimeSec || 0),
    steamApiConfigured: Boolean(data.steamApiConfigured),
    adminConfigured: Boolean(data.adminConfigured),
    inviteRequired: Boolean(data.inviteRequired),
    budgetDay: String(data.budgetDay || ''),
    pingMs,
  };
}

export async function registerGateway(gatewayUrl: string, inviteCode?: string): Promise<VaultStatus> {
  const base = normalizeGatewayUrl(gatewayUrl);
  if (isTauriRuntime()) return invokeTauri<VaultStatus>('register_gateway', { gatewayUrl: base, inviteCode });
  const res = await fetchWithTimeout(
    `${base}/v1/register`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(inviteCode ? { inviteCode } : {}),
    },
    6000
  );
  const body = (await res.json().catch(() => ({}))) as { ok?: boolean; token?: string; error?: string };
  if (!res.ok || !body.token) {
    throw new Error(gatewayErrorMessage(body.error, res.status));
  }
  setGatewayToken(base, body.token);
  mockState.vault = { ...mockState.vault, hasGatewayToken: true };
  return getVaultStatus();
}

async function ensureGatewayToken(gatewayUrl: string, forceRefresh = false): Promise<string> {
  const base = normalizeGatewayUrl(gatewayUrl);
  if (!forceRefresh) {
    const cached = getGatewayToken(base);
    if (cached) return cached;
  }
  await registerGateway(base);
  const fresh = getGatewayToken(base);
  if (!fresh) throw new Error('未能获取中转会话令牌');
  return fresh;
}

export async function reconnectGatewaySession(
  gatewayUrl?: string,
  inviteCode?: string
): Promise<{ status: GatewayStatus; vault: VaultStatus }> {
  const base = normalizeGatewayUrl(gatewayUrl || loadSettings().gatewayUrl);
  clearGatewayToken(base);
  const vault = await registerGateway(base, inviteCode);
  const status = await checkGatewayStatus(base);
  return { status, vault };
}

export async function adminControlGateway(
  gatewayUrl: string,
  adminToken: string,
  action: 'enable' | 'disable' | 'reload' | 'restart'
): Promise<GatewayStatus> {
  const base = normalizeGatewayUrl(gatewayUrl);
  const secret = adminToken.trim();
  if (!secret) throw new Error('请先输入管理员口令 (ADMIN_TOKEN)');

  const t0 = performance.now();
  const res = await fetchWithTimeout(
    `${base}/v1/admin/cloud`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${secret}`,
      },
      body: JSON.stringify({ action }),
    },
    6000
  );
  const pingMs = Math.max(1, Math.round(performance.now() - t0));
  const body = (await res.json().catch(() => ({}))) as Partial<GatewayStatus> & { error?: string };
  if (!res.ok) {
    throw new Error(gatewayErrorMessage(body.error, res.status));
  }
  if (action === 'restart') {
    await delay(3500);
    return checkGatewayStatus(base);
  }
  return {
    ok: Boolean(body.ok ?? true),
    service: String(body.service || 'scrapbox-gateway'),
    version: String(body.version || '0.3.0'),
    cloudEnabled: body.cloudEnabled !== undefined ? Boolean(body.cloudEnabled) : action !== 'disable',
    cloudAvailable: Boolean(body.cloudAvailable),
    cloudReason: String(body.cloudReason || 'ok'),
    model: String(body.model || 'deepseek-chat'),
    uptimeSec: Number(body.uptimeSec || 0),
    steamApiConfigured: Boolean(body.steamApiConfigured),
    adminConfigured: Boolean(body.adminConfigured ?? true),
    inviteRequired: Boolean(body.inviteRequired),
    budgetDay: String(body.budgetDay || ''),
    pingMs,
  };
}

/** 规范化模型发布条目：兼容 ScrapBox v1.0 Lite (1.8B) 与 v2.0 Pro (4B) 多模型清单 */
function normalizeModelItem(raw: Partial<ModelReleaseItem>, index: number): ModelReleaseItem {
  const id = String(raw.id || raw.filename || `model-${index}`);
  const filename = String(raw.filename || '');
  const isDefaultV1 = /scrapbox-mt-v3-q5_k_m/i.test(id) || /scrapbox-mt-v3-q5_k_m/i.test(filename);
  const isTg4bV2 = /tg4b|translategemma|v4/i.test(id) || /tg4b|translategemma|v4/i.test(filename);
  const rawName = typeof raw.name === 'string' ? raw.name.trim() : '';
  const rawVersion = typeof raw.version === 'string' ? raw.version.trim() : '';

  const name = rawName || (isTg4bV2 ? 'ScrapBox v2.0 Pro (4B)' : isDefaultV1 ? 'ScrapBox v1.0 Lite (1.8B)' : `ScrapBox Model #${index + 1}`);
  const version = rawVersion || (isTg4bV2 ? 'v2.0' : 'v1.0');
  const langs = Array.isArray(raw.languages) && raw.languages.length > 0
    ? raw.languages.map((item) => String(item))
    : isTg4bV2
      ? ['中文', 'English', 'Русский', '日本語', '한국어']
      : ['中文', 'English', 'Русский'];

  return {
    id,
    name,
    version,
    filename,
    url: String(raw.url || ''),
    bytes: Number.isFinite(Number(raw.bytes)) ? Number(raw.bytes) : 0,
    sha256: String(raw.sha256 || ''),
    quant: typeof raw.quant === 'string' && raw.quant.trim() ? raw.quant.trim() : isTg4bV2 ? 'Q4_K_M' : 'Q5_K_M',
    params: typeof raw.params === 'string' && raw.params.trim() ? raw.params.trim() : isTg4bV2 ? '4B' : '1.8B',
    languages: langs,
    recommended: raw.recommended !== undefined ? Boolean(raw.recommended) : isDefaultV1,
    notes: typeof raw.notes === 'string' && raw.notes.trim() ? raw.notes.trim() : undefined,
  };
}

/** 从网关拉取可下载模型清单 */
export async function fetchModelManifest(gatewayUrl?: string): Promise<ModelManifestResponse> {
  const base = normalizeGatewayUrl(gatewayUrl || loadSettings().gatewayUrl);
  if (isPlaceholderGatewayUrl(base)) {
    throw new Error('尚未配置云端节点地址');
  }
  const res = await fetchWithTimeout(`${base}/v1/models/manifest`, { method: 'GET' }, 7000);
  if (!res.ok) {
    throw new Error(`获取模型清单失败 (${res.status})`);
  }
  const data = (await res.json()) as {
    version?: string;
    models?: Array<Partial<ModelReleaseItem>>;
  };
  const rawModels = Array.isArray(data.models) ? data.models : [];
  return {
    version: String(data.version || '1.0'),
    models: rawModels.map((item, idx) => normalizeModelItem(item, idx)),
  };
}

/** 语义化版本号对比：a > b 返回 1，a < b 返回 -1，相等返回 0 */
function compareSemver(a: string, b: string): number {
  const parse = (ver: string) => {
    const clean = ver.trim().replace(/^v/i, '');
    const [core, pre = ''] = clean.split('-', 2);
    const nums = core.split('.').map((part) => {
      const n = Number.parseInt(part.replace(/[^\d].*$/, ''), 10);
      return Number.isFinite(n) ? n : 0;
    });
    return {
      major: nums[0] ?? 0,
      minor: nums[1] ?? 0,
      patch: nums[2] ?? 0,
      pre,
    };
  };

  const va = parse(a);
  const vb = parse(b);
  if (va.major !== vb.major) return va.major > vb.major ? 1 : -1;
  if (va.minor !== vb.minor) return va.minor > vb.minor ? 1 : -1;
  if (va.patch !== vb.patch) return va.patch > vb.patch ? 1 : -1;
  if (va.pre === vb.pre) return 0;
  if (!va.pre && vb.pre) return 1;
  if (va.pre && !vb.pre) return -1;
  return va.pre.localeCompare(vb.pre);
}

/** 检查客户端云端更新信息 */
export async function fetchAppUpdate(gatewayUrl?: string): Promise<AppUpdateInfo> {
  const base = normalizeGatewayUrl(gatewayUrl || loadSettings().gatewayUrl);
  if (isPlaceholderGatewayUrl(base)) {
    throw new Error('尚未配置云端节点地址');
  }
  const res = await fetchWithTimeout(`${base}/v1/app/update`, { method: 'GET' }, 7000);
  if (!res.ok) {
    throw new Error(`检查客户端更新失败 (${res.status})`);
  }
  const data = (await res.json()) as {
    version?: string;
    latestVersion?: string;
    releasedAt?: string;
    notes?: string;
    url?: string;
  };
  const latestVersion = String(data.latestVersion || data.version || APP_VERSION).replace(/^v/i, '');
  const hasUpdate = compareSemver(latestVersion, APP_VERSION) > 0;
  return {
    currentVersion: APP_VERSION,
    latestVersion,
    releasedAt: String(data.releasedAt || ''),
    notes: String(data.notes || ''),
    url: String(data.url || ''),
    hasUpdate,
  };
}

const UNKNOWN_SYSTEM_INFO: SystemInfo = {
  os: 'Windows',
  cpuModel: '未识别处理器',
  cpuThreads: 0,
  avx2Supported: false,
  totalRamMb: 0,
  availableRamMb: 0,
  gpuName: '未识别显卡',
};

export async function getSystemInfo(): Promise<SystemInfo> {
  if (isTauriRuntime()) return invokeTauri<SystemInfo>('system_info');
  if (isDesktopApp()) {
    try {
      const res = await fetchWithTimeout('/api/system-info', { method: 'GET' }, 4000);
      if (!res.ok) return { ...UNKNOWN_SYSTEM_INFO };
      const data = (await res.json().catch(() => null)) as Partial<SystemInfo> | null;
      if (!data || typeof data !== 'object') return { ...UNKNOWN_SYSTEM_INFO };
      return {
        os: typeof data.os === 'string' && data.os.trim() ? data.os : UNKNOWN_SYSTEM_INFO.os,
        cpuModel: typeof data.cpuModel === 'string' && data.cpuModel.trim() ? data.cpuModel : UNKNOWN_SYSTEM_INFO.cpuModel,
        cpuThreads: typeof data.cpuThreads === 'number' && Number.isFinite(data.cpuThreads) ? data.cpuThreads : 0,
        avx2Supported: Boolean(data.avx2Supported),
        totalRamMb: typeof data.totalRamMb === 'number' && Number.isFinite(data.totalRamMb) ? data.totalRamMb : 0,
        availableRamMb: typeof data.availableRamMb === 'number' && Number.isFinite(data.availableRamMb) ? data.availableRamMb : 0,
        gpuName: typeof data.gpuName === 'string' && data.gpuName.trim() ? data.gpuName : UNKNOWN_SYSTEM_INFO.gpuName,
        systemLocale: typeof data.systemLocale === 'string' ? data.systemLocale : undefined,
        resolvedUiLang:
          data.resolvedUiLang === 'zh-CN' || data.resolvedUiLang === 'en' || data.resolvedUiLang === 'ru'
            ? (data.resolvedUiLang as UiLang)
            : undefined,
      };
    } catch {
      return { ...UNKNOWN_SYSTEM_INFO };
    }
  }
  return {
    os: 'Windows 11 Pro 24H2',
    cpuModel: 'AMD Ryzen 7 7800X3D (8C/16T)',
    cpuThreads: 16,
    avx2Supported: true,
    totalRamMb: 32768,
    availableRamMb: 19420,
    gpuName: 'NVIDIA GeForce RTX 4070',
  };
}

export async function getLocalEngineStatus(): Promise<LocalEngineStatus> {
  if (isTauriRuntime()) return invokeTauri<LocalEngineStatus>('local_engine_status');
  const res = await fetchWithTimeout('/api/local-engine/status', { method: 'GET' }, 4000);
  if (!res.ok) throw new Error('无法读取本地模型引擎状态');
  const data = (await res.json()) as LocalEngineStatus;
  mockState.engine = data;
  return data;
}

export async function startLocalEngine(): Promise<LocalEngineStatus> {
  if (isTauriRuntime()) return invokeTauri<LocalEngineStatus>('start_local_engine');
  const res = await fetchWithTimeout('/api/local-engine/start', { method: 'POST' }, 32_000);
  const body = (await res.json().catch(() => ({}))) as LocalEngineStatus & { error?: string };
  if (!res.ok) throw new Error(body.error || '启动本地模型引擎失败');
  mockState.engine = body;
  return body;
}

export async function stopLocalEngine(): Promise<LocalEngineStatus> {
  if (isTauriRuntime()) return invokeTauri<LocalEngineStatus>('stop_local_engine');
  const res = await fetchWithTimeout('/api/local-engine/stop', { method: 'POST' }, 6000);
  const body = (await res.json().catch(() => ({}))) as LocalEngineStatus & { error?: string };
  if (!res.ok) throw new Error(body.error || '停止本地模型引擎失败');
  mockState.engine = body;
  return body;
}

export async function restartLocalEngine(): Promise<LocalEngineStatus> {
  if (isTauriRuntime()) return invokeTauri<LocalEngineStatus>('restart_local_engine');
  const res = await fetchWithTimeout('/api/local-engine/restart', { method: 'POST' }, 35_000);
  const body = (await res.json().catch(() => ({}))) as LocalEngineStatus & { error?: string };
  if (!res.ok) throw new Error(body.error || '重启本地模型引擎失败');
  mockState.engine = body;
  return body;
}

export async function benchLocalEngine(): Promise<LocalEngineStatus> {
  if (isTauriRuntime()) return invokeTauri<LocalEngineStatus>('bench_local_engine');
  const res = await fetchWithTimeout('/api/local-engine/bench', { method: 'POST' }, 40_000);
  const body = (await res.json().catch(() => ({}))) as LocalEngineStatus & { error?: string };
  if (!res.ok) throw new Error(body.error || '本地模型测速失败');
  mockState.engine = body;
  return body;
}

/** 切换本地推理运行方案（gpu 全速 / balanced 均衡保帧 / igpu 核显零独显 / cpu 纯 CPU）与空闲释放分钟数 */
export async function setLocalEngineComputeMode(
  computeMode: ComputeMode,
  idleUnloadMinutes?: number
): Promise<LocalEngineStatus> {
  if (isTauriRuntime()) {
    return invokeTauri<LocalEngineStatus>('set_local_engine_compute_mode', { computeMode, idleUnloadMinutes });
  }
  if (!isDesktopApp()) {
    mockState.engine = {
      ...mockState.engine,
      computeMode,
      idleUnloadMinutes: idleUnloadMinutes ?? mockState.engine.idleUnloadMinutes ?? 0,
      activeDevice: mockState.engine.running ? computeMode : 'idle',
    };
    return mockState.engine;
  }
  const payload: Record<string, unknown> = { computeMode };
  if (typeof idleUnloadMinutes === 'number' && Number.isFinite(idleUnloadMinutes)) {
    payload.idleUnloadMinutes = Math.max(0, Math.min(60, Math.round(idleUnloadMinutes)));
  }
  const res = await fetchWithTimeout(
    '/api/local-engine/compute-mode',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    },
    45_000
  );
  const body = (await res.json().catch(() => ({}))) as LocalEngineStatus & { error?: string };
  if (!res.ok) throw new Error(body.error || '切换推理运行方案失败');
  mockState.engine = body;
  return body;
}

/** 切换已安装的本地模型（按 modelId 或 .gguf 文件名）并平滑重启引擎生效 */
export async function selectLocalModel(modelIdOrFilename: string): Promise<LocalEngineStatus> {
  if (isTauriRuntime()) {
    return invokeTauri<LocalEngineStatus>('select_local_model', { modelId: modelIdOrFilename });
  }
  if (!isDesktopApp()) {
    const clean = modelIdOrFilename.replace(/\.gguf$/i, '');
    const is4b = /tg4b|v4/i.test(clean);
    mockState.engine = {
      ...mockState.engine,
      activeModelId: clean,
      modelFamily: is4b ? 'translategemma' : 'hymt',
      modelName: is4b ? 'ScrapBox v2.0 Pro (4B)' : 'ScrapBox v1.0 Lite (1.8B)',
      quant: is4b ? 'Q4_K_M' : 'Q5_K_M',
      modelPath: `%LOCALAPPDATA%\\ScrapBox\\models\\${clean}.gguf`,
    };
    return mockState.engine;
  }
  const res = await fetchWithTimeout(
    '/api/local-engine/select-model',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ modelId: modelIdOrFilename }),
    },
    45_000
  );
  const body = (await res.json().catch(() => ({}))) as LocalEngineStatus & { error?: string };
  if (!res.ok) throw new Error(body.error || '切换本地模型失败');
  mockState.engine = body;
  return body;
}

export async function getLocalDeployProgress(): Promise<DeployProgress | null> {
  if (isTauriRuntime()) return { stage: 'idle', percent: 0, detail: '' };
  try {
    const res = await fetchWithTimeout('/api/local-engine/deploy-progress', { method: 'GET' }, 4000);
    if (!res.ok) return null;
    return (await res.json()) as DeployProgress;
  } catch {
    return null;
  }
}

/** 读取一键配置运行环境的实时进度（单次网络失败返回 null，由调用方区分瞬时故障） */
export async function getEnvSetupProgress(): Promise<EnvSetupProgress | null> {
  if (isTauriRuntime()) return { stage: 'idle', percent: 0, detail: '' };
  try {
    const res = await fetchWithTimeout('/api/local-engine/env-progress', { method: 'GET' }, 4000);
    if (!res.ok) return null;
    return (await res.json()) as EnvSetupProgress;
  } catch {
    return null;
  }
}

/** 启动并轮询「一键配置环境」（自动下载并部署 llama-server.exe） */
export async function startEnvSetup(
  onProgress?: (p: EnvSetupProgress) => void,
  gatewayUrl?: string
): Promise<EnvSetupProgress> {
  if (isTauriRuntime()) {
    return { stage: 'ready', percent: 100, detail: '运行环境已就绪' };
  }
  const hasGw = Boolean(gatewayUrl && gatewayUrl.trim());
  const init: RequestInit = hasGw
    ? {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ gatewayUrl: normalizeGatewayUrl(gatewayUrl) }),
      }
    : { method: 'POST' };
  const res = await fetchWithTimeout('/api/local-engine/setup-env', init, 6000);
  if (!res.ok) {
    throw new Error('无法启动一键配置环境任务');
  }
  let current = (await res.json()) as EnvSetupProgress;
  onProgress?.(current);

  let failCount = 0;
  while (current.stage === 'checking' || current.stage === 'downloading' || current.stage === 'extracting') {
    await delay(350);
    const next = await getEnvSetupProgress();
    if (!next) {
      failCount += 1;
      if (failCount >= 5) {
        throw new Error('环境配置进度查询连续失败，请检查桌面端状态');
      }
      continue;
    }
    failCount = 0;
    current = next;
    onProgress?.(current);
  }
  if (current.stage === 'error') {
    throw new Error(current.error || current.detail || '一键配置环境失败');
  }
  if (current.stage !== 'ready') {
    throw new Error(current.detail || '一键配置环境未完成');
  }
  return current;
}

export async function cancelLocalDeploy(): Promise<DeployProgress> {
  if (isTauriRuntime()) return { stage: 'idle', percent: 0, detail: '已取消' };
  const res = await fetchWithTimeout('/api/local-engine/cancel', { method: 'POST' }, 4000);
  if (!res.ok) throw new Error('取消下载失败');
  return (await res.json()) as DeployProgress;
}

export async function removeLocalModel(filename?: string): Promise<LocalEngineStatus> {
  if (isTauriRuntime()) return invokeTauri<LocalEngineStatus>('remove_local_model', { filename });
  const init: RequestInit = filename
    ? {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename }),
      }
    : { method: 'DELETE' };
  const res = await fetchWithTimeout('/api/local-engine/model', init, 8000);
  const body = (await res.json().catch(() => ({}))) as LocalEngineStatus & { error?: string };
  if (!res.ok) throw new Error(body.error || '删除本地模型失败');
  mockState.engine = body;
  return body;
}

export async function deployLocalFromManifest(
  onProgress: (p: DeployProgress) => void,
  gatewayUrl?: string,
  modelId?: string
): Promise<{ status: LocalEngineStatus; cancelled: boolean }> {
  if (isTauriRuntime()) {
    onProgress({ stage: 'downloading', percent: 35, detail: '正在从托管清单拉取资产...' });
    const res = await invokeTauri<LocalEngineStatus>('deploy_local_from_manifest', { modelId });
    onProgress({ stage: 'ready', percent: 100, detail: 'SHA-256 校验通过，引擎就绪' });
    return { status: res, cancelled: false };
  }

  const base = normalizeGatewayUrl(gatewayUrl || loadSettings().gatewayUrl);
  const trigger = await fetchWithTimeout(
    '/api/local-engine/deploy',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(modelId ? { gatewayUrl: base, modelId } : { gatewayUrl: base }),
    },
    5000
  );
  if (!trigger.ok) {
    throw new Error('无法启动本地模型部署任务');
  }
  const initial = (await trigger.json()) as DeployProgress;
  onProgress(initial);

  let current = initial;
  let failCount = 0;
  while (
    current.stage !== 'ready' &&
    current.stage !== 'error' &&
    current.stage !== 'idle'
  ) {
    await delay(350);
    const next = await getLocalDeployProgress();
    if (!next) {
      failCount += 1;
      if (failCount >= 5) {
        throw new Error('本地模型部署进度查询连续失败，请检查桌面端状态');
      }
      continue;
    }
    failCount = 0;
    current = next;
    onProgress(current);
  }

  if (current.stage === 'error') {
    throw new Error(current.error || current.detail || '本地模型部署失败');
  }
  const cancelled = Boolean(current.cancelled || current.stage === 'idle');
  return { status: await getLocalEngineStatus(), cancelled };
}

// 缓存最近一次从桌面端/网关同步到的真实 Rust+ 状态，供查玩家模块叠加真实队友实时信息
let liveRustPlusState: RustPlusState | null = null;

export async function getRustPlusState(): Promise<RustPlusState> {
  if (isTauriRuntime()) return invokeTauri<RustPlusState>('rustplus_state');
  const res = await fetchWithTimeout('/api/rustplus/state', { method: 'GET' }, 4000);
  if (!res.ok) throw new Error('无法读取 Rust+ 状态');
  const data = (await res.json()) as RustPlusState;
  liveRustPlusState = data;
  return data;
}

export async function connectRustPlus(): Promise<RustPlusState> {
  if (isTauriRuntime()) return invokeTauri<RustPlusState>('rustplus_connect');
  const res = await fetchWithTimeout('/api/rustplus/connect', { method: 'POST' }, 15_000);
  const body = (await res.json().catch(() => ({}))) as RustPlusState & { error?: string };
  if (!res.ok) throw new Error(body.error || '连接 Rust+ 服务器失败');
  liveRustPlusState = body;
  return body;
}

export async function disconnectRustPlus(): Promise<RustPlusState> {
  if (isTauriRuntime()) return invokeTauri<RustPlusState>('rustplus_disconnect');
  const res = await fetchWithTimeout('/api/rustplus/disconnect', { method: 'POST' }, 5000);
  const body = (await res.json().catch(() => ({}))) as RustPlusState & { error?: string };
  if (!res.ok) throw new Error(body.error || '断开 Rust+ 失败');
  liveRustPlusState = body;
  return body;
}

export async function refreshRustPlusState(): Promise<RustPlusState> {
  if (isTauriRuntime()) return invokeTauri<RustPlusState>('rustplus_refresh');
  const res = await fetchWithTimeout('/api/rustplus/refresh', { method: 'POST' }, 10_000);
  const body = (await res.json().catch(() => ({}))) as RustPlusState & { error?: string };
  if (!res.ok) throw new Error(body.error || '刷新 Rust+ 状态失败');
  liveRustPlusState = body;
  return body;
}

export async function sendClanMessage(
  text: string,
  channel: SendChannel = 'auto'
): Promise<{ ok: boolean; channel: string }> {
  if (isTauriRuntime()) {
    await invokeTauri('rustplus_send_clan', { message: text, channel });
    return { ok: true, channel };
  }
  const res = await fetchWithTimeout(
    '/api/rustplus/send',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: text, channel }),
    },
    8000
  );
  const body = (await res.json().catch(() => ({}))) as { ok?: boolean; channel?: string; error?: string };
  if (!res.ok) throw new Error(body.error || '发送消息到游戏频道失败');
  return { ok: true, channel: body.channel || channel };
}

export async function openCompanionLogin(): Promise<void> {
  if (isTauriRuntime()) {
    await invokeTauri('open_companion_login');
    return;
  }
  if (
    typeof window !== 'undefined' &&
    isDesktopApp() &&
    (isFramelessDesktop() || typeof window.ipc?.postMessage === 'function')
  ) {
    // 桌面壳内弹出内置登录窗，自动捕获 SteamId / AuthToken
    desktopWindowAction('rustplus:open-login');
    return;
  }
  if (typeof window !== 'undefined') {
    window.open('https://companion-rust.facepunch.com/login', '_blank', 'noopener,noreferrer');
  }
}

/** 获取实时游戏服务器侦测状态；非桌面或预览环境下静默返回 null */
export async function getRustGameStatus(): Promise<GameWatchStatus | null> {
  if (isTauriRuntime()) return null;
  try {
    const res = await fetchWithTimeout('/api/rustplus/game-status', { method: 'GET' }, 3500);
    if (!res.ok) return null;
    const ct = res.headers.get('content-type') || '';
    if (ct && !ct.includes('application/json')) return null;
    const data = (await res.json()) as Partial<GameWatchStatus> | null;
    if (!data || typeof data.rustRunning !== 'boolean') return null;
    return data as GameWatchStatus;
  } catch {
    return null;
  }
}

/** 开关进老服自动重连 */
export async function setRustAutoConnect(enabled: boolean): Promise<GameWatchStatus> {
  const res = await fetchWithTimeout(
    '/api/rustplus/auto-connect',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled }),
    },
    5000
  );
  const body = (await res.json().catch(() => ({}))) as GameWatchStatus & { error?: string };
  if (!res.ok) throw new Error(body.error || '设置自动重连失败');
  return body;
}

/** 一键切换到已记忆的历史服务器 */
export async function switchRustPlusServer(key: string): Promise<RustPlusState> {
  const res = await fetchWithTimeout(
    '/api/rustplus/switch',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key }),
    },
    15_000
  );
  const body = (await res.json().catch(() => ({}))) as RustPlusState & { error?: string };
  if (!res.ok) throw new Error(body.error || '切换服务器连接失败');
  liveRustPlusState = body;
  return body;
}

/** 移除一条已记忆的服务器记录 */
export async function removeSavedRustServer(key: string): Promise<SavedRustServer[]> {
  const res = await fetchWithTimeout(
    '/api/rustplus/servers',
    {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key }),
    },
    5000
  );
  const body = (await res.json().catch(() => ({}))) as { servers?: SavedRustServer[]; error?: string };
  if (!res.ok) throw new Error(body.error || '删除已记忆服务器失败');
  return Array.isArray(body.servers) ? body.servers : [];
}

/** 获取桌面端内置 Rust+ 配对推送监听状态；预览模式下返回 null */
export async function getRustPushStatus(): Promise<PushListenStatus | null> {
  if (isTauriRuntime()) return null;
  try {
    const res = await fetchWithTimeout('/api/rustplus/push-status', { method: 'GET' }, 3500);
    if (!res.ok) return null;
    const ct = res.headers.get('content-type') || '';
    if (ct && !ct.includes('application/json')) return null;
    const data = (await res.json()) as Partial<PushListenStatus> | null;
    if (!data || typeof data.status !== 'string') return null;
    return data as PushListenStatus;
  } catch {
    return null;
  }
}

/** 立即重试桌面端原生 Rust+ 配对推送注册与监听 */
export async function retryRustPushListen(): Promise<PushListenStatus> {
  const res = await fetchWithTimeout('/api/rustplus/push-retry', { method: 'POST' }, 6000);
  const body = (await res.json().catch(() => ({}))) as PushListenStatus & { error?: string };
  if (!res.ok) throw new Error(body.error || '重试配对监听失败');
  return body;
}

/** 唤醒待机中的云端/本地 Rust+ 配对监听 */
export async function wakeRustPushListen(): Promise<PushListenStatus> {
  const res = await fetchWithTimeout('/api/rustplus/push-wake', { method: 'POST' }, 6000);
  const body = (await res.json().catch(() => ({}))) as PushListenStatus & { error?: string };
  if (!res.ok) throw new Error(body.error || '唤醒配对监听失败');
  return body;
}

/** 切换配对推送通道策略（auto 智能 / cloud 台湾云端加速 / local 本机直连 Google） */
export async function setRustPushMode(
  mode: 'auto' | 'cloud' | 'local',
  gatewayUrl?: string
): Promise<PushListenStatus> {
  const res = await fetchWithTimeout(
    '/api/rustplus/push-mode',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode, gatewayUrl }),
    },
    6000
  );
  const body = (await res.json().catch(() => ({}))) as PushListenStatus & { error?: string };
  if (!res.ok) throw new Error(body.error || '切换配对加速模式失败');
  return body;
}

/** 切换 Rust+ WebSocket 连接线路（auto 直连优先断连切云端 / direct 仅直连 / gateway 强制云端中继） */
export async function setRustRelayMode(
  relayMode: 'auto' | 'direct' | 'gateway',
  gatewayUrl?: string
): Promise<VaultStatus> {
  const res = await fetchWithTimeout(
    '/api/rustplus/relay-mode',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ relayMode, gatewayUrl }),
    },
    6000
  );
  const body = (await res.json().catch(() => ({}))) as VaultStatus & { error?: string };
  if (!res.ok) throw new Error(body.error || '切换连接线路策略失败');
  return mergeVaultStatus(gatewayUrl || loadSettings().gatewayUrl, body);
}

const PREVIEW_CATALOG: RustItemCatalogEntry[] = [
  { itemId: -1581843485, shortname: 'sulfur', nameZh: '硫磺', nameEn: 'Sulfur', category: 'resource', aliases: ['硫磺'] },
  { itemId: -592016202, shortname: 'explosives', nameZh: '炸药', nameEn: 'Explosives', category: 'boom', aliases: ['炸药'] },
  { itemId: 1248356124, shortname: 'explosive.timed', nameZh: 'C4 定时炸药', nameEn: 'Timed Explosive Charge', category: 'boom', aliases: ['c4'] },
  { itemId: -742865266, shortname: 'ammo.rocket.basic', nameZh: '普通火箭弹', nameEn: 'Rocket', category: 'boom', aliases: ['火箭'] },
  { itemId: 1545779598, shortname: 'rifle.ak', nameZh: 'AK-47 突击步枪', nameEn: 'Assault Rifle', category: 'weapon', aliases: ['ak'] },
  { itemId: -2139580305, shortname: 'autoturret', nameZh: '自动炮台', nameEn: 'Auto Turret', category: 'base', aliases: ['炮台'] },
  { itemId: -148794216, shortname: 'wall.frame.garagedoor', nameZh: '车库门', nameEn: 'Garage Door', category: 'base', aliases: ['车库门'] },
];

let previewBotConfig: BotConfig = {
  enabled: true,
  channel: 'team',
  broadcastLang: 'zh+en',
  commandPrefix: '!',
  messagePrefix: '[SBX]',
  commands: {
    serverEnabled: true,
    serverAlias: 'fwq',
    timeEnabled: true,
    timeAlias: 'time',
    eventsEnabled: true,
    eventsAlias: 'events',
    teamEnabled: true,
    teamAlias: 'team',
    afkEnabled: true,
    afkAlias: 'gj',
    shopEnabled: true,
    shopAlias: 'shop',
    translateEnabled: true,
    translateAlias: 'fy',
    helpEnabled: true,
    helpAlias: 'help',
  },
  alerts: {
    cargo: true,
    heli: true,
    ch47: true,
    crateDrop: true,
    explosion: true,
    vendingNew: true,
    vendingWatchedItems: true,
    teamOnline: true,
    teamOffline: false,
    teamDeath: true,
    teamAfk: true,
    teamAfkMinutes: 5,
    teamAfkReturn: false,
  },
  watchedItemIds: [-1581843485, -592016202, 1248356124, -742865266, 1545779598, -2139580305, -148794216],
  customWatchedItems: [],
  chatTranslate: {
    enabled: false,
    bidirectional: true,
    sourceLang: 'auto',
    targetLang: 'zh-CN',
    replyChannel: 'same',
    ignoreSelf: true,
  },
};

export async function getRustPlusBotStatus(): Promise<BotStatusResponse> {
  try {
    const res = await fetchWithTimeout('/api/rustplus/bot/status', { method: 'GET' }, 4000);
    if (!res.ok) throw new Error('无法读取战局播报状态');
    return (await res.json()) as BotStatusResponse;
  } catch (err) {
    if (isDesktopApp()) throw err;
    return {
      config: previewBotConfig,
      logs: [],
      liveVending: [],
      itemCatalog: PREVIEW_CATALOG,
      connected: mockState.rustplus.connected,
      serverName: mockState.rustplus.serverName,
      clanName: mockState.rustplus.clanName,
      selfSteamId: '',
    };
  }
}

export async function saveRustPlusBotConfig(config: BotConfig): Promise<BotConfig> {
  if (!isDesktopApp()) {
    previewBotConfig = config;
    return config;
  }
  const res = await fetchWithTimeout(
    '/api/rustplus/bot/config',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(config),
    },
    5000
  );
  const body = (await res.json().catch(() => ({}))) as BotConfig & { error?: string };
  if (!res.ok) throw new Error(body.error || '保存战局播报设置失败');
  return body;
}

export async function sendRustPlusBotTest(payload: {
  kind: 'server' | 'time' | 'events' | 'team' | 'afk' | 'custom';
  message?: string;
  channel?: SendChannel;
}): Promise<{ ok: boolean; sentText: string; channel: string }> {
  if (!isDesktopApp()) {
    await delay(140);
    return {
      ok: true,
      sentText: payload.message || `[预览播报:${payload.kind}]`,
      channel: payload.channel || 'team',
    };
  }
  const res = await fetchWithTimeout(
    '/api/rustplus/bot/test',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    },
    8000
  );
  const body = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    sentText?: string;
    channel?: string;
    error?: string;
  };
  if (!res.ok) throw new Error(body.error || '发送播报测试失败');
  return {
    ok: true,
    sentText: body.sentText || payload.message || '',
    channel: body.channel || payload.channel || 'team',
  };
}

export async function clearRustPlusBotLogs(): Promise<void> {
  if (!isDesktopApp()) return;
  const res = await fetchWithTimeout('/api/rustplus/bot/clear-logs', { method: 'POST' }, 4000);
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error || `清空日志失败 (${res.status})`);
  }
}

export type TranslateBackendConfigPatch = Partial<
  Omit<TranslateBackendConfig, 'hasCustomApiKey' | 'maskedCustomApiKey' | 'dpapiProtected' | 'prefs'>
> & {
  prefs?: Partial<TranslateBackendConfig['prefs']>;
  customApiKey?: string;
  clearCustomApiKey?: boolean;
};

let previewCustomApiKey = '';
let previewTranslateCfg: TranslateBackendConfig = {
  mode: 'hybrid',
  dsPolicy: 'smart',
  customPolicy: 'always',
  gatewayUrl: DEFAULT_GATEWAY_URL,
  cloudEnabled: true,
  routerThreshold: 0.3,
  customBaseUrl: '',
  customModel: 'deepseek-chat',
  hasCustomApiKey: false,
  maskedCustomApiKey: '',
  dpapiProtected: true,
  prefs: {
    style: DEFAULT_TRANSLATE_PREFS.style,
    rustSlang: DEFAULT_TRANSLATE_PREFS.rustSlang,
    preserveEntities: DEFAULT_TRANSLATE_PREFS.preserveEntities,
    concise: DEFAULT_TRANSLATE_PREFS.concise,
    temperature: DEFAULT_TRANSLATE_PREFS.temperature,
    customGlossary: [...DEFAULT_TRANSLATE_PREFS.customGlossary],
  },
};

function maskApiKeyPreview(key: string): string {
  const clean = key.trim();
  if (!clean) return '';
  if (clean.length <= 8) return `${clean.slice(0, 2)}••••`;
  return `${clean.slice(0, 4)}••••${clean.slice(-4)}`;
}

function clonePreviewTranslateCfg(): TranslateBackendConfig {
  return {
    ...previewTranslateCfg,
    prefs: {
      ...previewTranslateCfg.prefs,
      customGlossary: [...previewTranslateCfg.prefs.customGlossary],
    },
  };
}

export async function getTranslateBackendConfig(): Promise<TranslateBackendConfig> {
  if (!isDesktopApp() || isTauriRuntime()) {
    return clonePreviewTranslateCfg();
  }
  const res = await fetchWithTimeout('/api/translate/config', { method: 'GET' }, 4000);
  const body = (await res.json().catch(() => ({}))) as TranslateBackendConfig & { error?: string };
  if (!res.ok) {
    throw new Error(body.error || `读取翻译引擎配置失败 (${res.status})`);
  }
  return body;
}

export async function saveTranslateBackendConfig(
  patch: TranslateBackendConfigPatch
): Promise<TranslateBackendConfig> {
  if (!isDesktopApp() || isTauriRuntime()) {
    if (patch.clearCustomApiKey) {
      previewCustomApiKey = '';
    } else if (typeof patch.customApiKey === 'string' && patch.customApiKey.trim()) {
      previewCustomApiKey = patch.customApiKey.trim();
    }
    previewTranslateCfg = {
      ...previewTranslateCfg,
      mode: patch.mode ?? previewTranslateCfg.mode,
      dsPolicy: patch.dsPolicy ?? previewTranslateCfg.dsPolicy,
      customPolicy: patch.customPolicy ?? previewTranslateCfg.customPolicy,
      gatewayUrl: patch.gatewayUrl !== undefined ? normalizeGatewayUrl(patch.gatewayUrl) : previewTranslateCfg.gatewayUrl,
      cloudEnabled: patch.cloudEnabled ?? previewTranslateCfg.cloudEnabled,
      routerThreshold: patch.routerThreshold ?? previewTranslateCfg.routerThreshold,
      customBaseUrl: patch.customBaseUrl !== undefined ? patch.customBaseUrl.trim() : previewTranslateCfg.customBaseUrl,
      customModel: patch.customModel !== undefined ? patch.customModel.trim() : previewTranslateCfg.customModel,
      hasCustomApiKey: Boolean(previewCustomApiKey),
      maskedCustomApiKey: maskApiKeyPreview(previewCustomApiKey),
      prefs: patch.prefs
        ? {
            ...previewTranslateCfg.prefs,
            ...patch.prefs,
            customGlossary: patch.prefs.customGlossary ?? previewTranslateCfg.prefs.customGlossary,
          }
        : previewTranslateCfg.prefs,
    };
    return clonePreviewTranslateCfg();
  }
  const res = await fetchWithTimeout(
    '/api/translate/config',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    },
    6000
  );
  const body = (await res.json().catch(() => ({}))) as TranslateBackendConfig & { error?: string };
  if (!res.ok) {
    throw new Error(body.error || `保存翻译引擎配置失败 (${res.status})`);
  }
  return body;
}

export async function testCustomApiConnection(payload: {
  baseUrl?: string;
  apiKey?: string;
  model?: string;
}): Promise<CustomApiTestResult> {
  if (!isDesktopApp() || isTauriRuntime()) {
    await delay(220);
    const endpoint = (payload.baseUrl ?? previewTranslateCfg.customBaseUrl).trim();
    const model = (payload.model ?? previewTranslateCfg.customModel).trim() || 'deepseek-chat';
    const key = (payload.apiKey ?? previewCustomApiKey).trim();
    if (!endpoint) {
      return { ok: false, endpoint, model, translatedText: '', latencyMs: 8, error: '请先填写 Base URL' };
    }
    if (!key) {
      return { ok: false, endpoint, model, translatedText: '', latencyMs: 10, error: '请先填写 API Key' };
    }
    return {
      ok: true,
      endpoint,
      model,
      translatedText: 'Kestrel, drop a bag at M14—full squad doorcamping outside.',
      latencyMs: 242,
    };
  }
  const res = await fetchWithTimeout(
    '/api/translate/test-custom',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    },
    15_000
  );
  const body = (await res.json().catch(() => ({}))) as Partial<CustomApiTestResult> & { error?: string };
  return {
    ok: Boolean(res.ok && body.ok),
    endpoint: body.endpoint || payload.baseUrl || '',
    model: body.model || payload.model || '',
    translatedText: body.translatedText || '',
    latencyMs: typeof body.latencyMs === 'number' ? body.latencyMs : 0,
    error: body.error || (!res.ok ? `测试请求失败 (${res.status})` : undefined),
  };
}

async function callCloudTranslate(
  clean: string,
  sourceLang: SourceLang,
  targetLang: TargetLang,
  alwaysCloud: boolean,
  gatewayUrl: string,
  prefs: TranslatePrefs,
  forceFallback = false
): Promise<TranslateResult> {
  const t0 = performance.now();
  const route: TranslateRoute = alwaysCloud ? 'cloud' : 'hybrid_cloud';
  const requestPayload = {
    text: clean,
    sourceLang,
    targetLang,
    options: {
      sourceLang,
      style: prefs.style,
      rustSlang: prefs.rustSlang,
      preserveEntities: prefs.preserveEntities,
      concise: prefs.concise,
      temperature: prefs.temperature,
      customGlossary: prefs.customGlossary,
    },
  };
  try {
    let token = await ensureGatewayToken(gatewayUrl);
    let res = await fetchWithTimeout(
      `${gatewayUrl}/v1/translate`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(requestPayload),
      },
      9500
    );

    if (res.status === 401) {
      clearGatewayToken(gatewayUrl);
      token = await ensureGatewayToken(gatewayUrl, true);
      res = await fetchWithTimeout(
        `${gatewayUrl}/v1/translate`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify(requestPayload),
        },
        9500
      );
    }

    const latencyMs = Math.max(1, Math.round(performance.now() - t0));
    const body = (await res.json().catch(() => ({}))) as Partial<TranslateResult> & { error?: string };
    if (!res.ok || !body.ok || !body.translatedText) {
      return {
        ok: false,
        sourceText: clean,
        translatedText: '',
        sourceLang,
        targetLang,
        route,
        latencyMs,
        pCloud: 1,
        fallbackUsed: false,
        protectedEntities: [],
        error: gatewayErrorMessage(body.error, res.status),
      };
    }

    return {
      ok: true,
      sourceText: body.sourceText || clean,
      translatedText: body.translatedText,
      sourceLang: body.sourceLang || sourceLang,
      targetLang: body.targetLang || targetLang,
      route,
      latencyMs: typeof body.latencyMs === 'number' ? body.latencyMs : latencyMs,
      pCloud: 1,
      fallbackUsed: forceFallback || !alwaysCloud,
      protectedEntities: Array.isArray(body.protectedEntities) ? body.protectedEntities : [],
    };
  } catch (err) {
    return {
      ok: false,
      sourceText: clean,
      translatedText: '',
      sourceLang,
      targetLang,
      route,
      latencyMs: Math.max(1, Math.round(performance.now() - t0)),
      pCloud: 1,
      fallbackUsed: false,
      protectedEntities: [],
      error:
        err instanceof Error && err.name === 'AbortError'
          ? '连接超时'
          : '无法连接翻译服务器，可切换为本机模式',
    };
  }
}

export async function translateText(
  text: string,
  targetLang: TargetLang,
  tier: TranslationTier,
  neverFallback: boolean,
  threshold = 0.3,
  opts?: {
    gatewayUrl?: string;
    prefs?: TranslatePrefs;
    sourceLang?: SourceLang;
    bidirectionalZhEn?: boolean;
    dsPolicy?: DsRoutePolicy;
    customPolicy?: CustomApiPolicy;
  }
): Promise<TranslateResult> {
  const stored = loadSettings();
  const clean = text.trim();
  const bidirectional = opts?.bidirectionalZhEn ?? stored.bidirectionalZhEn;
  const dsPolicy: DsRoutePolicy = opts?.dsPolicy ?? stored.dsPolicy ?? 'smart';
  const customPolicy: CustomApiPolicy = opts?.customPolicy ?? stored.customPolicy ?? 'always';
  const hasZh = /[\u4e00-\u9fff]/.test(clean);
  const hasJaKo = /[\u3040-\u30ff\uac00-\ud7af]/.test(clean);

  // 开启中↔英双向模式时，含中文汉字自动译为英文，其余自动译为中文
  let resolvedSource: SourceLang = opts?.sourceLang || 'auto';
  let resolvedTarget: TargetLang = targetLang;
  if (bidirectional) {
    if (hasZh) {
      resolvedSource = 'zh-CN';
      resolvedTarget = 'en';
    } else {
      resolvedSource = resolvedSource === 'zh-CN' ? 'auto' : resolvedSource;
      resolvedTarget = 'zh-CN';
    }
  }

  if (!clean) {
    return {
      ok: false,
      sourceText: text,
      translatedText: '',
      sourceLang: resolvedSource,
      targetLang: resolvedTarget,
      route: 'l0',
      latencyMs: 0,
      pCloud: 0,
      fallbackUsed: false,
      protectedEntities: [],
      error: '输入不能为空',
    };
  }

  const gatewayUrl = normalizeGatewayUrl(opts?.gatewayUrl || stored.gatewayUrl);
  const prefs: TranslatePrefs = opts?.prefs || stored.translatePrefs || DEFAULT_TRANSLATE_PREFS;
  const translateOptions = {
    sourceLang: resolvedSource,
    style: prefs.style,
    rustSlang: prefs.rustSlang,
    preserveEntities: prefs.preserveEntities,
    concise: prefs.concise,
    temperature: prefs.temperature,
    customGlossary: prefs.customGlossary,
  };

  if (isTauriRuntime()) {
    return invokeTauri<TranslateResult>('translate_text', {
      text: clean,
      targetLang: resolvedTarget,
      tier,
      neverFallback,
      options: translateOptions,
    });
  }

  // 桌面端统一交由 Rust /api/translate 路由执行三档引擎调度
  if (isDesktopApp() && !isTauriRuntime()) {
    const t0 = performance.now();
    const defaultRoute: TranslateRoute =
      tier === 'local'
        ? 'local_v3'
        : tier === 'custom'
          ? customPolicy === 'smart'
            ? 'hybrid_custom'
            : 'custom'
          : dsPolicy === 'always'
            ? 'cloud'
            : 'hybrid_cloud';
    try {
      const res = await fetchWithTimeout(
        '/api/translate',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            text: clean,
            sourceLang: resolvedSource,
            targetLang: resolvedTarget,
            mode: tier,
            dsPolicy,
            customPolicy,
            bidirectionalZhEn: bidirectional,
            options: translateOptions,
          }),
        },
        20_000
      );
      const latencyMs = Math.max(1, Math.round(performance.now() - t0));
      const body = (await res.json().catch(() => ({}))) as Partial<TranslateResult> & { error?: string };
      if (!res.ok || !body.ok || !body.translatedText) {
        return {
          ok: false,
          sourceText: body.sourceText || clean,
          translatedText: '',
          sourceLang: body.sourceLang || resolvedSource,
          targetLang: body.targetLang || resolvedTarget,
          route: body.route || defaultRoute,
          latencyMs: typeof body.latencyMs === 'number' ? body.latencyMs : latencyMs,
          pCloud: typeof body.pCloud === 'number' ? body.pCloud : 0,
          fallbackUsed: Boolean(body.fallbackUsed),
          protectedEntities: Array.isArray(body.protectedEntities) ? body.protectedEntities : [],
          error: body.error || `翻译请求失败 (${res.status})`,
        };
      }
      return {
        ok: true,
        sourceText: body.sourceText || clean,
        translatedText: body.translatedText,
        sourceLang: body.sourceLang || resolvedSource,
        targetLang: body.targetLang || resolvedTarget,
        route: body.route || defaultRoute,
        latencyMs: typeof body.latencyMs === 'number' ? body.latencyMs : latencyMs,
        pCloud: typeof body.pCloud === 'number' ? body.pCloud : 0,
        fallbackUsed: Boolean(body.fallbackUsed),
        protectedEntities: Array.isArray(body.protectedEntities) ? body.protectedEntities : [],
      };
    } catch (err) {
      return {
        ok: false,
        sourceText: clean,
        translatedText: '',
        sourceLang: resolvedSource,
        targetLang: resolvedTarget,
        route: defaultRoute,
        latencyMs: Math.max(1, Math.round(performance.now() - t0)),
        pCloud: 0,
        fallbackUsed: false,
        protectedEntities: [],
        error:
          err instanceof Error && err.name === 'AbortError'
            ? '翻译请求超时，请重试'
            : '桌面端翻译服务未响应，请重试',
      };
    }
  }

  /* ---- 以下仅用于纯浏览器预览模式兜底模拟 ---- */
  const key = clean.toLowerCase();
  if (L0_MAP[key] || /^[A-Z]\d{1,2}$/i.test(clean) || /^\d{4}$/.test(clean)) {
    await delay(16);
    const l0Text = L0_MAP[key]?.[resolvedTarget] ?? clean.toUpperCase();
    return {
      ok: true,
      sourceText: clean,
      translatedText: l0Text,
      sourceLang: resolvedSource,
      targetLang: resolvedTarget,
      route: 'l0',
      latencyMs: 2,
      pCloud: 0,
      fallbackUsed: false,
      protectedEntities: /^[A-Z]\d{1,2}$/i.test(clean) && prefs.preserveEntities ? [clean.toUpperCase()] : [],
    };
  }

  const matched = SAMPLE_TRANSLATIONS.find((s) => s.match.test(clean));
  const hasCyrillic = /[\u0400-\u04FF]/.test(clean);
  const pCloud = matched ? matched.pCloud : hasCyrillic ? 0.46 : clean.length > 48 ? 0.36 : 0.17;
  const isJaKo = resolvedTarget === 'ja' || resolvedTarget === 'ko' || resolvedSource === 'ja' || resolvedSource === 'ko' || hasJaKo;

  if (tier === 'custom') {
    if (!previewTranslateCfg.hasCustomApiKey && (customPolicy === 'always' || isJaKo || pCloud >= threshold)) {
      return {
        ok: false,
        sourceText: clean,
        translatedText: '',
        sourceLang: resolvedSource,
        targetLang: resolvedTarget,
        route: customPolicy === 'smart' ? 'hybrid_custom' : 'custom',
        latencyMs: 4,
        pCloud: 1,
        fallbackUsed: false,
        protectedEntities: [],
        error: '未配置自定义 API Key',
      };
    }
    await delay(180);
    const previewText = matched
      ? resolvedTarget === 'en'
        ? matched.en
        : resolvedTarget === 'ru'
          ? matched.ru
          : matched.zh
      : `[${previewTranslateCfg.customModel || 'custom'}] ${clean}`;
    return {
      ok: true,
      sourceText: clean,
      translatedText: previewText,
      sourceLang: resolvedSource,
      targetLang: resolvedTarget,
      route: customPolicy === 'smart' && pCloud < threshold ? 'local_v3' : customPolicy === 'smart' ? 'hybrid_custom' : 'custom',
      latencyMs: 240,
      pCloud,
      fallbackUsed: customPolicy === 'smart' && pCloud >= threshold,
      protectedEntities: prefs.preserveEntities ? extractEntities(clean) : [],
    };
  }

  const alwaysCloud = tier === 'hybrid' && dsPolicy === 'always';
  if (alwaysCloud && !prefs.cloudEnabled) {
    return {
      ok: false,
      sourceText: clean,
      translatedText: '',
      sourceLang: resolvedSource,
      targetLang: resolvedTarget,
      route: 'cloud',
      latencyMs: 0,
      pCloud: 1,
      fallbackUsed: false,
      protectedEntities: [],
      error: 'DeepSeek 翻译已关闭',
    };
  }

  const canCloud = !neverFallback && prefs.cloudEnabled;
  const shouldCloud = alwaysCloud || (tier === 'hybrid' && canCloud && (isJaKo || pCloud >= threshold));

  if (shouldCloud) {
    return callCloudTranslate(clean, resolvedSource, resolvedTarget, alwaysCloud, gatewayUrl, prefs);
  }

  const t0 = performance.now();
  try {
    const res = await fetchWithTimeout(
      '/api/local-engine/translate',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: clean,
          sourceLang: resolvedSource,
          targetLang: resolvedTarget,
          options: translateOptions,
        }),
      },
      12_500
    );
    const body = (await res.json().catch(() => ({}))) as Partial<TranslateResult> & { error?: string };
    const latencyMs = Math.max(1, Math.round(performance.now() - t0));
    if (!res.ok || !body.ok || !body.translatedText) {
      const notRunning = res.status === 503 || body.error === 'local_engine_not_running';
      if (tier === 'hybrid' && canCloud && notRunning) {
        return callCloudTranslate(clean, resolvedSource, resolvedTarget, false, gatewayUrl, prefs, true);
      }
      const msg = notRunning
        ? '本机翻译模型未部署或未启动'
        : body.error === 'local_engine_timeout'
          ? '本机模型推理超时'
          : '本机模型翻译失败，请检查本地引擎状态';
      return {
        ok: false,
        sourceText: clean,
        translatedText: '',
        sourceLang: resolvedSource,
        targetLang: resolvedTarget,
        route: (body.route as TranslateRoute) || 'local_v3',
        latencyMs,
        pCloud: 0,
        fallbackUsed: false,
        protectedEntities: [],
        error: msg,
      };
    }

    return {
      ok: true,
      sourceText: body.sourceText || clean,
      translatedText: body.translatedText,
      sourceLang: body.sourceLang || (hasCyrillic ? 'ru' : hasZh ? 'zh' : 'en'),
      targetLang: body.targetLang || resolvedTarget,
      route: (body.route as TranslateRoute) || 'local_v3',
      latencyMs: typeof body.latencyMs === 'number' ? body.latencyMs : latencyMs,
      pCloud: 0,
      fallbackUsed: false,
      protectedEntities: prefs.preserveEntities
        ? Array.isArray(body.protectedEntities)
          ? body.protectedEntities
          : extractEntities(clean)
        : [],
    };
  } catch {
    if (tier === 'hybrid' && canCloud) {
      return callCloudTranslate(clean, resolvedSource, resolvedTarget, false, gatewayUrl, prefs, true);
    }
    return {
      ok: false,
      sourceText: clean,
      translatedText: '',
      sourceLang: resolvedSource,
      targetLang: resolvedTarget,
      route: 'local_v3',
      latencyMs: Math.max(1, Math.round(performance.now() - t0)),
      pCloud: 0,
      fallbackUsed: false,
      protectedEntities: [],
      error: '本机翻译模型未响应',
    };
  }
}

export async function lookupServers(query: string): Promise<ServerEntry[]> {
  if (isTauriRuntime()) return invokeTauri<ServerEntry[]>('lookup_server', { query });
  await delay(220);
  const q = query.trim().toLowerCase();
  if (!q) return MOCK_SERVERS;
  return MOCK_SERVERS.filter(
    (s) => s.name.toLowerCase().includes(q) || s.region.toLowerCase().includes(q) || s.ip.includes(q)
  );
}

function attachRustPlusLive(stats: PlayerStats, allowMockFallback = false): PlayerStats {
  const rp = liveRustPlusState?.connected
    ? liveRustPlusState
    : allowMockFallback && !liveRustPlusState
      ? mockState.rustplus
      : null;
  if (!rp) return stats;
  const member = rp.members.find((m) => m.steamId === stats.steamId);
  if (!member) return stats;
  return {
    ...stats,
    avatarUrl: stats.avatarUrl || member.avatarUrl,
    rustplusLive: {
      isLeader: member.isLeader,
      isOnline: member.isOnline,
      isAlive: member.isAlive,
      hp: member.hp,
      grid: member.grid,
      coords: member.x != null && member.y != null ? { x: member.x, y: member.y } : undefined,
      spawnTime: member.spawnTime,
      deathTime: member.deathTime,
      clanTag: rp.clanTag,
      clanName: rp.clanName,
      clanRole: member.clanRole,
      serverName: rp.serverName,
      map: rp.map,
      mapSize: rp.mapSize,
      seed: rp.seed,
      wipeTime: rp.wipeTime,
      camerasEnabled: rp.camerasEnabled,
      teamCount: rp.members.length,
      activeEvents: rp.activeEvents,
    },
  };
}

export type LookupErrorCode = 'invalid_input' | 'not_found' | 'rate_limited' | 'network' | 'upstream';

export class LookupError extends Error {
  code: LookupErrorCode;
  detail?: string;

  constructor(code: LookupErrorCode, message: string, detail?: string) {
    super(message);
    this.name = 'LookupError';
    this.code = code;
    this.detail = detail;
  }
}

export async function lookupPlayer(query: string): Promise<PlayerStats> {
  if (isTauriRuntime()) return invokeTauri<PlayerStats>('lookup_player', { query });
  const raw = query.trim();
  const q = raw.toLowerCase();
  if (!q || q.length < 2) {
    throw new LookupError('invalid_input', '请输入 SteamID64、主页链接或昵称');
  }
  if (/^\d+$/.test(raw) && !/^7656\d{13}$/.test(raw)) {
    throw new LookupError(
      'invalid_input',
      'SteamID64 格式不正确',
      `当前 ${raw.length} 位，SteamID64 应为 17 位且以 7656 开头`
    );
  }

  const idMatch = q.match(/(7656\d{13})/);
  if (!isDesktopApp()) {
    const hit = MOCK_PLAYERS.find(
      (p) => (idMatch && p.steamId === idMatch[1]) || p.name.toLowerCase() === q || q.endsWith(`/id/${p.name.toLowerCase()}`)
    );
    if (hit) {
      await delay(220);
      return attachRustPlusLive({ ...hit }, true);
    }
  }

  // 查询真实中转网关（支持 SteamID64、Steam 个人主页链接、/id/xxx 与裸昵称 ResolveVanityURL）
  let gatewayErr: LookupError | null = null;
  try {
    const gatewayUrl = normalizeGatewayUrl(loadSettings().gatewayUrl);
    let token = await ensureGatewayToken(gatewayUrl);
    let gwRes = await fetchWithTimeout(
      `${gatewayUrl}/v1/lookup/player?q=${encodeURIComponent(raw)}`,
      { headers: { Authorization: `Bearer ${token}` } },
      8500
    );
    if (gwRes.status === 401) {
      clearGatewayToken(gatewayUrl);
      token = await ensureGatewayToken(gatewayUrl, true);
      gwRes = await fetchWithTimeout(
        `${gatewayUrl}/v1/lookup/player?q=${encodeURIComponent(raw)}`,
        { headers: { Authorization: `Bearer ${token}` } },
        8500
      );
    }
    if (gwRes.ok) {
      const livePlayer = (await gwRes.json()) as PlayerStats;
      if (livePlayer && livePlayer.steamId && livePlayer.name) {
        return attachRustPlusLive(livePlayer);
      }
      gatewayErr = new LookupError('upstream', '网关返回数据不完整');
    } else {
      const errBody = (await gwRes.json().catch(() => ({}))) as { error?: string };
      if (gwRes.status === 404) {
        throw new LookupError(
          'not_found',
          '未在 Steam 找到该玩家',
          '不支持中文昵称，请使用 SteamID64 或主页链接'
        );
      }
      if (gwRes.status === 429) {
        throw new LookupError('rate_limited', '查询过于频繁', '请等待 10–30 秒后再试');
      }
      if (gwRes.status === 400) {
        throw new LookupError('invalid_input', '查询参数格式无法识别', errBody.error);
      }
      gatewayErr = new LookupError('upstream', `中转查询服务异常 (HTTP ${gwRes.status})`, errBody.error);
    }
  } catch (err) {
    if (err instanceof LookupError && (err.code === 'not_found' || err.code === 'rate_limited' || err.code === 'invalid_input')) {
      throw err;
    }
    const detail = err instanceof Error && err.name === 'AbortError' ? '连接中转网关超时 (8.5s)' : err instanceof Error ? err.message : undefined;
    gatewayErr = new LookupError('network', '无法连接查询服务器', detail);
  }

  // 若中转站暂不可达且输入是标准 SteamID64 或社区链接，回退尝试本地 Vite Steam XML 代理
  if (idMatch || /steamcommunity\.com\/(profiles|id)\//i.test(raw)) {
    try {
      const res = await fetchWithTimeout(`/api/steam-profile?q=${encodeURIComponent(raw)}`, {}, 6500);
      if (res.ok) {
        const live = (await res.json()) as {
          found?: boolean;
          steamId?: string;
          name?: string;
          avatarUrl?: string;
          profileUrl?: string;
          status?: 'in_game' | 'online' | 'offline';
          lastSeen?: string;
          profilePrivate?: boolean;
          vacBans?: number;
          tradeBanState?: string;
          isLimitedAccount?: boolean;
          location?: string;
          accountCreated?: string;
          hoursLast2Weeks?: number;
          hoursPlayed?: number;
        };
        if (live.found && live.steamId && live.name) {
          const hasHours = typeof live.hoursPlayed === 'number';
          return attachRustPlusLive({
            steamId: live.steamId,
            name: live.name,
            avatarTag: live.name.slice(0, 2).toUpperCase(),
            avatarUrl: live.avatarUrl,
            profileUrl: live.profileUrl,
            hoursPlayed: hasHours ? live.hoursPlayed! : 0,
            kdRatio: 0,
            kills: 0,
            deaths: 0,
            headshotPct: 0,
            wipeKills: 0,
            privacyProxied: true,
            lastSeen: live.lastSeen || '离线',
            location: live.location,
            accountCreated: live.accountCreated,
            status: live.status || 'offline',
            profilePrivate: Boolean(live.profilePrivate),
            statsUnavailable: !hasHours,
            hoursLast2Weeks: live.hoursLast2Weeks,
            vacBans: live.vacBans ?? 0,
            gameBans: 0,
            daysSinceLastBan: null,
            tradeBanState: live.tradeBanState,
            isLimitedAccount: live.isLimitedAccount,
          });
        }
      }
    } catch {
      /* throw gatewayErr below */
    }
  }

  throw gatewayErr || new LookupError('network', '查询失败，请检查网络');
}

/** 重启桌面端进程（用于切换软件渲染模式后立即生效） */
export function restartDesktopApp(): boolean {
  return desktopWindowAction('app:restart');
}

/** 读取桌面端全局设置（软件渲染模式与 Rust+ 数据储存目录） */
export async function getDesktopAppSettings(): Promise<DesktopAppSettings> {
  if (!isDesktopApp()) {
    return {
      renderMode: 'hybrid',
      activeRenderMode: 'hybrid',
      restartRequired: false,
      archiveEnabled: true,
      archiveDir: '',
      defaultArchiveDir: '%LOCALAPPDATA%\\ScrapBox\\rustplus-archive',
      effectiveArchiveDir: '%LOCALAPPDATA%\\ScrapBox\\rustplus-archive',
    };
  }
  const res = await fetch('/api/app-settings', { cache: 'no-store' });
  if (!res.ok) throw new Error('读取桌面端设置失败');
  return (await res.json()) as DesktopAppSettings;
}

/** 更新桌面端全局设置（软件渲染模式与 Rust+ 数据储存目录） */
export async function saveDesktopAppSettings(patch: {
  renderMode?: RenderMode;
  archiveEnabled?: boolean;
  archiveDir?: string;
}): Promise<DesktopAppSettings> {
  if (!isDesktopApp()) {
    return {
      renderMode: patch.renderMode ?? 'hybrid',
      activeRenderMode: 'hybrid',
      restartRequired: Boolean(patch.renderMode && patch.renderMode !== 'hybrid'),
      archiveEnabled: patch.archiveEnabled ?? true,
      archiveDir: patch.archiveDir ?? '',
      defaultArchiveDir: '%LOCALAPPDATA%\\ScrapBox\\rustplus-archive',
      effectiveArchiveDir: patch.archiveDir || '%LOCALAPPDATA%\\ScrapBox\\rustplus-archive',
    };
  }
  const res = await fetch('/api/app-settings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  const data = (await res.json().catch(() => ({}))) as DesktopAppSettings & { error?: string };
  if (!res.ok) throw new Error(data.error || '保存设置失败');
  return data;
}

/** 获取 Rust+ 本地储存档案摘要与最近记录 */
export async function getRustPlusArchive(): Promise<RustPlusArchiveSummary> {
  if (!isDesktopApp()) {
    return {
      enabled: true,
      dir: '%LOCALAPPDATA%\\ScrapBox\\rustplus-archive',
      filePath: '%LOCALAPPDATA%\\ScrapBox\\rustplus-archive\\rustplus-events.jsonl',
      fileSizeBytes: 0,
      totalCount: 0,
      counts: { death: 0, respawn: 0, online: 0, offline: 0, event: 0, chat: 0, snapshot: 0 },
      recent: [],
    };
  }
  const res = await fetch('/api/rustplus/archive', { cache: 'no-store' });
  if (!res.ok) throw new Error('读取 Rust+ 储存记录失败');
  return (await res.json()) as RustPlusArchiveSummary;
}

/** 在 Windows 资源管理器中打开 Rust+ 数据储存目录 */
export async function openRustPlusArchiveDir(): Promise<string> {
  if (!isDesktopApp()) return '';
  const res = await fetch('/api/rustplus/archive/open', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  const data = (await res.json().catch(() => ({}))) as { dir?: string; error?: string };
  if (!res.ok) throw new Error(data.error || '打开目录失败');
  return data.dir || '';
}

/** 清空 Rust+ 本地储存记录 */
export async function clearRustPlusArchive(): Promise<RustPlusArchiveSummary> {
  if (!isDesktopApp()) return getRustPlusArchive();
  const res = await fetch('/api/rustplus/archive/clear', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  if (!res.ok) throw new Error('清空储存记录失败');
  return (await res.json()) as RustPlusArchiveSummary;
}

/* ---------------- Rust 乐器自动演奏（实时 MIDI + 原生曲库） ---------------- */

const MOCK_MIDI_OVERVIEW: MidiOverviewResponse = {
  ok: true,
  devices: [
    { id: 0, name: 'Microsoft GS Wavetable Synth', isVirtual: false, isSynth: true },
  ],
  hasVirtualPort: false,
  rustInstrumentsDir: 'C:\\Program Files (x86)\\Steam\\steamapps\\common\\Rust\\instruments',
  customRustDir: '',
  songs: [],
  playback: {
    playing: false,
    paused: false,
    songId: null,
    songTitle: null,
    positionMs: 0,
    durationMs: 0,
    deviceId: 0,
    deviceName: 'Microsoft GS Wavetable Synth',
    speed: 1,
    transpose: 0,
    loopMode: 'none',
    clampRustRange: true,
    enabledTracks: [],
    error: null,
  },
};

export async function getMidiOverview(rescan = false): Promise<MidiOverviewResponse> {
  if (!isDesktopApp()) return MOCK_MIDI_OVERVIEW;
  const res = await fetch(rescan ? '/api/midi/rescan' : '/api/midi/overview', {
    method: rescan ? 'POST' : 'GET',
    headers: rescan ? { 'Content-Type': 'application/json' } : undefined,
    body: rescan ? '{}' : undefined,
    cache: 'no-store',
  });
  if (!res.ok) throw new Error('读取乐器演奏台状态失败');
  return (await res.json()) as MidiOverviewResponse;
}

export async function getMidiPlaybackStatus(): Promise<MidiPlaybackStatus> {
  if (!isDesktopApp()) return MOCK_MIDI_OVERVIEW.playback;
  const res = await fetch('/api/midi/status', { cache: 'no-store' });
  if (!res.ok) throw new Error('读取演奏进度失败');
  return (await res.json()) as MidiPlaybackStatus;
}

export async function playMidiSong(opts: {
  songId: string;
  startMs?: number;
  enabledTracks?: number[];
  deviceId?: number;
}): Promise<MidiPlaybackStatus> {
  if (!isDesktopApp()) return MOCK_MIDI_OVERVIEW.playback;
  const res = await fetch('/api/midi/play', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(opts),
  });
  const data = (await res.json().catch(() => ({}))) as MidiPlaybackStatus & { error?: string };
  if (!res.ok) throw new Error(data.error || '启动演奏失败');
  return data;
}

export async function togglePauseMidi(): Promise<MidiPlaybackStatus> {
  if (!isDesktopApp()) return MOCK_MIDI_OVERVIEW.playback;
  const res = await fetch('/api/midi/pause', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  if (!res.ok) throw new Error('暂停/继续失败');
  return (await res.json()) as MidiPlaybackStatus;
}

export async function stopMidiPlayback(): Promise<MidiPlaybackStatus> {
  if (!isDesktopApp()) return MOCK_MIDI_OVERVIEW.playback;
  const res = await fetch('/api/midi/stop', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  if (!res.ok) throw new Error('停止演奏失败');
  return (await res.json()) as MidiPlaybackStatus;
}

export async function seekMidiPlayback(positionMs: number): Promise<MidiPlaybackStatus> {
  if (!isDesktopApp()) return MOCK_MIDI_OVERVIEW.playback;
  const res = await fetch('/api/midi/seek', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ positionMs: Math.max(0, Math.round(positionMs)) }),
  });
  const data = (await res.json().catch(() => ({}))) as MidiPlaybackStatus & { error?: string };
  if (!res.ok) throw new Error(data.error || '跳转进度失败');
  return data;
}

export async function updateMidiSettings(patch: {
  deviceId?: number;
  speed?: number;
  transpose?: number;
  loopMode?: MidiLoopMode;
  clampRustRange?: boolean;
  enabledTracks?: number[];
  customRustDir?: string;
}): Promise<MidiOverviewResponse> {
  if (!isDesktopApp()) return MOCK_MIDI_OVERVIEW;
  const res = await fetch('/api/midi/settings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  if (!res.ok) throw new Error('更新演奏设置失败');
  return (await res.json()) as MidiOverviewResponse;
}

export async function importMidiFile(
  filename: string,
  dataBase64: string
): Promise<{ song: MidiSongInfo; overview: MidiOverviewResponse }> {
  const res = await fetch('/api/midi/import', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ filename, dataBase64 }),
  });
  const data = (await res.json().catch(() => ({}))) as {
    song?: MidiSongInfo;
    overview?: MidiOverviewResponse;
    error?: string;
  };
  if (!res.ok || !data.song || !data.overview) {
    throw new Error(data.error || '导入 MIDI 文件失败');
  }
  return { song: data.song, overview: data.overview };
}

export async function deleteMidiSong(songId: string): Promise<MidiOverviewResponse> {
  const res = await fetch('/api/midi/delete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ songId }),
  });
  const data = (await res.json().catch(() => ({}))) as MidiOverviewResponse & { error?: string };
  if (!res.ok) throw new Error(data.error || '删除曲目失败');
  return data;
}

export async function exportMidiToRust(opts: {
  songId: string;
  enabledTracks?: number[];
  customName?: string;
}): Promise<{ exportName: string; filePath: string; overview: MidiOverviewResponse }> {
  const res = await fetch('/api/midi/export', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(opts),
  });
  const data = (await res.json().catch(() => ({}))) as {
    exportName?: string;
    filePath?: string;
    overview?: MidiOverviewResponse;
    error?: string;
  };
  if (!res.ok || !data.exportName || !data.overview) {
    throw new Error(data.error || '导出到 Rust 乐器目录失败');
  }
  return { exportName: data.exportName, filePath: data.filePath || '', overview: data.overview };
}

export async function openRustInstrumentsDir(): Promise<string> {
  const res = await fetch('/api/midi/open-rust-dir', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  const data = (await res.json().catch(() => ({}))) as { dir?: string; error?: string };
  if (!res.ok) throw new Error(data.error || '打开目录失败');
  return data.dir || '';
}

/** 一键调起内置 loopMIDI 安装器，或直接启动已安装的 loopMIDI */
export async function setupLoopMidi(): Promise<{
  action: 'launched' | 'installer_started';
  message: string;
  overview: MidiOverviewResponse;
}> {
  if (!isDesktopApp()) {
    return {
      action: 'installer_started',
      message: '浏览器预览模式无法调用本地安装器',
      overview: MOCK_MIDI_OVERVIEW,
    };
  }
  const res = await fetch('/api/midi/setup-loopmidi', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  const data = (await res.json().catch(() => ({}))) as {
    action?: 'launched' | 'installer_started';
    message?: string;
    overview?: MidiOverviewResponse;
    error?: string;
  };
  if (!res.ok || !data.overview) {
    throw new Error(data.error || '启动内置 loopMIDI 失败');
  }
  return {
    action: data.action ?? 'installer_started',
    message: data.message || '已启动 loopMIDI',
    overview: data.overview,
  };
}

/* ---------------- Rust+ 置顶透明战术小地图 API ---------------- */

const DEFAULT_MINIMAP_CONFIG: MinimapConfig = {
  enabled: false,
  onlyInGame: true,
  anchor: 'top-right',
  shape: 'circle',
  mapStyle: 'native',
  followPlayer: true,
  sizePct: 22,
  zoom: 5.5,
  opacity: 88,
  showGrid: true,
  showMonuments: true,
  showNames: true,
  showEvents: true,
  showVending: false,
  showFooter: true,
  hideOnBigMap: true,
  fadeOnCursor: true,
  fadeOnAds: false,
};

let previewMinimapCfg: MinimapConfig = { ...DEFAULT_MINIMAP_CONFIG };

export async function getMinimapStatus(): Promise<MinimapStatusSnapshot> {
  if (!isDesktopApp()) {
    return {
      config: previewMinimapCfg,
      overlayVisible: previewMinimapCfg.enabled,
      gameForeground: false,
      mapLoaded: false,
      mapWidth: 0,
      mapHeight: 0,
      monumentCount: 0,
      targetResolution: '1920x1080',
      overlaySizePx: Math.round(1080 * (previewMinimapCfg.sizePct / 100)),
      lastError: null,
    };
  }
  const res = await fetchWithTimeout('/api/minimap/status', { method: 'GET' }, 4000);
  if (!res.ok) throw new Error('无法读取小地图状态');
  return (await res.json()) as MinimapStatusSnapshot;
}

export async function saveMinimapConfig(config: MinimapConfig): Promise<MinimapStatusSnapshot> {
  if (!isDesktopApp()) {
    previewMinimapCfg = { ...config };
    return getMinimapStatus();
  }
  const res = await fetchWithTimeout(
    '/api/minimap/config',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(config),
    },
    5000
  );
  const data = (await res.json().catch(() => ({}))) as MinimapStatusSnapshot & { error?: string };
  if (!res.ok) throw new Error(data.error || '保存小地图配置失败');
  return data;
}

export async function refreshMinimapTerrain(force = true): Promise<MinimapStatusSnapshot> {
  if (!isDesktopApp()) {
    return getMinimapStatus();
  }
  const res = await fetchWithTimeout(
    '/api/minimap/refresh-map',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ force }),
    },
    18000
  );
  const data = (await res.json().catch(() => ({}))) as MinimapStatusSnapshot & { error?: string };
  if (!res.ok) throw new Error(data.error || '拉取 Rust+ 地图失败');
  return data;
}
