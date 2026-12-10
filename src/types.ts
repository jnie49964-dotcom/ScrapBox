/** 完整窗口内的七个页面 */
export type View = 'rustplus' | 'minimap' | 'player' | 'translate' | 'bot' | 'instrument' | 'models';
export type UiLang = 'zh-CN' | 'en' | 'ru';
export type UiLangPref = 'auto' | UiLang;
export type CloseAction = 'ask' | 'tray' | 'exit';
export type TranslationTier = 'local' | 'hybrid' | 'custom';
export type DsRoutePolicy = 'smart' | 'always';
export type CustomApiPolicy = 'always' | 'smart';
export type TranslateRoute = 'l0' | 'local_v3' | 'local_v4_tg4b' | 'cloud' | 'hybrid_cloud' | 'custom' | 'hybrid_custom';
export type ComputeMode = 'gpu' | 'balanced' | 'igpu' | 'cpu';
export type TargetLang = 'zh-CN' | 'en' | 'ru' | 'ja' | 'ko';
export type SourceLang = 'auto' | TargetLang;
export type SendChannel = 'team' | 'clan' | 'auto';
export type TranslateStyle = 'tactical' | 'casual' | 'literal' | 'polite';

export interface GlossaryEntry {
  src: string;
  dst: string;
}

export interface TranslatePrefs {
  cloudEnabled: boolean;
  style: TranslateStyle;
  rustSlang: boolean;
  preserveEntities: boolean;
  concise: boolean;
  autoSendPrefix: string;
  temperature: number;
  customGlossary: GlossaryEntry[];
}

export interface GatewayStatus {
  ok: boolean;
  service: string;
  version: string;
  cloudEnabled: boolean;
  cloudAvailable: boolean;
  cloudReason: string;
  model: string;
  uptimeSec: number;
  steamApiConfigured: boolean;
  adminConfigured: boolean;
  inviteRequired: boolean;
  budgetDay: string;
  pingMs: number;
}

export interface Settings {
  tier: TranslationTier;
  dsPolicy: DsRoutePolicy;
  customPolicy: CustomApiPolicy;
  neverFallback: boolean;
  bidirectionalZhEn: boolean;
  sourceLang: SourceLang;
  targetLang: TargetLang;
  sendChannel: SendChannel;
  gatewayUrl: string;
  routerThreshold: number;
  translatePrefs: TranslatePrefs;
  uiLang: UiLangPref;
  closeAction: CloseAction;
  uiScale: number;
}

/** 桌面端统一翻译引擎与自定义 API 配置 */
export interface TranslateBackendConfig {
  mode: TranslationTier;
  dsPolicy: DsRoutePolicy;
  customPolicy: CustomApiPolicy;
  gatewayUrl: string;
  cloudEnabled: boolean;
  routerThreshold: number;
  customBaseUrl: string;
  customModel: string;
  hasCustomApiKey: boolean;
  maskedCustomApiKey: string;
  dpapiProtected: boolean;
  prefs: {
    style: TranslateStyle;
    rustSlang: boolean;
    preserveEntities: boolean;
    concise: boolean;
    temperature: number;
    customGlossary: GlossaryEntry[];
  };
}

/** 自定义 OpenAI/DeepSeek 兼容接口连通性测试结果 */
export interface CustomApiTestResult {
  ok: boolean;
  endpoint: string;
  model: string;
  translatedText: string;
  latencyMs: number;
  error?: string;
}

export interface SavedRustServer {
  key: string;
  name: string;
  serverId?: string;
  host?: string;
  port?: number;
  lastConnectedAt: number;
}

export interface GameWatchStatus {
  rustRunning: boolean;
  inServer: boolean;
  serverIp?: string;
  gamePort?: number;
  serverName?: string;
  logFound: boolean;
  matchedServerKey?: string;
  matchedServerName?: string;
  autoConnectEnabled: boolean;
  lastAutoAction?: string;
  checkedAt: number;
}

export interface PushListenStatus {
  status: 'idle' | 'registering' | 'listening' | 'standby' | 'error';
  registered: boolean;
  mode?: 'auto' | 'cloud' | 'local';
  transport?: 'cloud' | 'local' | 'none';
  detail: string;
  error?: string;
  lastPairedServer?: string;
  lastPairedAt?: number;
}

export interface VaultStatus {
  hasGatewayToken: boolean;
  hasRustCredentials: boolean;
  hasAuthToken?: boolean;
  connectionMode?: 'relay' | 'proxy' | 'direct' | null;
  relayMode?: 'auto' | 'direct' | 'gateway';
  maskedSteamId: string;
  maskedServerId: string;
  host?: string;
  port?: number;
  useProxy?: boolean;
  tokenExpiryMs?: number | null;
  tokenExpiryState?: 'ok' | 'warn' | 'expired' | 'unknown';
  missingFields?: string[];
  savedServers?: SavedRustServer[];
  dpapiProtected: boolean;
}

export interface SystemInfo {
  os: string;
  cpuModel: string;
  cpuThreads: number;
  avx2Supported: boolean;
  totalRamMb: number;
  availableRamMb: number;
  gpuName: string;
  systemLocale?: string;
  resolvedUiLang?: UiLang;
}

export interface LocalEngineStatus {
  installed: boolean;
  running: boolean;
  engineAvailable?: boolean;
  computeMode?: ComputeMode;
  activeDevice?: ComputeMode | 'idle';
  activeModelId?: string;
  modelFamily?: 'hymt' | 'translategemma';
  installedModels?: string[];
  idleUnloadMinutes?: number;
  modelName: string;
  quant: string;
  enginePath: string;
  modelPath: string;
  modelSizeBytes?: number;
  port: number;
  pid?: number | null;
  rssMb: number;
  p50Ms: number;
  p90Ms: number;
  belowNormalPriority: boolean;
  jobObjectBound: boolean;
}

export interface TranslateResult {
  ok: boolean;
  sourceText: string;
  translatedText: string;
  sourceLang: string;
  targetLang: string;
  route: TranslateRoute;
  latencyMs: number;
  pCloud: number;
  fallbackUsed: boolean;
  protectedEntities: string[];
  error?: string;
}

export interface MapEventMarker {
  kind: 'heli' | 'cargo' | 'crate' | 'bradley';
  grid: string;
  label: string;
}

export interface TeamMember {
  steamId: string;
  name: string;
  grid: string;
  isAlive: boolean;
  isOnline: boolean;
  isLeader: boolean;
  hp: number;
  avatarUrl?: string;
  x?: number;
  y?: number;
  spawnTime?: number; // unix seconds
  deathTime?: number; // unix seconds
  clanRole?: string;
}

export interface ClanMember {
  steamId: string;
  name: string;
  roleName: string;
  rank: number;
  isOnline: boolean;
  isInTeam: boolean;
  grid?: string;
  lastSeen?: number;
  notes?: string;
}

export interface ClanMessage {
  id: string;
  channel: 'team' | 'clan' | 'local_test';
  sender: string;
  grid?: string;
  original: string;
  translated: string;
  route: TranslateRoute;
  latencyMs: number;
  pCloud: number;
  timestamp: number;
  outgoing?: boolean;
  protectedEntities?: string[];
}

export interface RustPlusState {
  connected: boolean;
  connecting: boolean;
  serverName: string;
  mapSize: number;
  players: number;
  maxPlayers: number;
  queued: number;
  gameTime: number; // 0..24
  sunrise: number;
  sunset: number;
  dayLengthMinutes: number;
  members: TeamMember[];
  error?: string;
  /* ---- Rust+ AppInfo / AppClanInfo / AppMapMarkers ---- */
  map?: string;
  seed?: number;
  salt?: number;
  wipeTime?: number; // unix seconds
  camerasEnabled?: boolean;
  clanTag?: string;
  clanName?: string;
  clanMemberCount?: number;
  clanMembers?: ClanMember[];
  activeEvents?: MapEventMarker[];
  mode?: 'relay' | 'proxy' | 'direct' | null;
  viaGateway?: boolean;
  lastSyncAt?: number;
}

export interface ServerEntry {
  id: string;
  name: string;
  ip: string;
  port: number;
  players: number;
  maxPlayers: number;
  queued: number;
  map: string;
  wipeAgeHours: number;
  region: string;
}

export interface RustPlusLivePlayer {
  isLeader: boolean;
  isOnline: boolean;
  isAlive: boolean;
  hp?: number;
  grid: string;
  coords?: { x: number; y: number };
  spawnTime?: number;
  deathTime?: number;
  clanTag?: string;
  clanName?: string;
  clanRole?: string;
  serverName: string;
  map?: string;
  mapSize?: number;
  seed?: number;
  wipeTime?: number;
  camerasEnabled?: boolean;
  teamCount?: number;
  activeEvents?: MapEventMarker[];
}

export interface RustDetailedStats {
  achievementsCount: number;
  combat: {
    headshots: number;
    bulletsFired: number;
    bulletsHitPlayer: number;
    bulletsHitEntity: number;
    bulletsHitBuilding: number;
    overallAccuracyPct?: number;
    arrowsFired: number;
    arrowsHitPlayer: number;
    shotgunFired: number;
    shotgunHitPlayer: number;
    meleeStrikes: number;
    meleeThrown: number;
    grenadesThrown: number;
    rocketsFired: number;
    scientistsKilled: number;
    wounded: number;
    woundedAssisted: number;
    woundedHealed: number;
  };
  deaths: {
    total: number;
    suicide: number;
    fall: number;
    selfInflicted: number;
    entity: number;
    bear: number;
    wolf: number;
  };
  building: {
    placedBlocks: number;
    upgradedBlocks: number;
    wiresConnected: number;
    pipesConnected: number;
    hosesConnected: number;
    alarmsWired: number;
    blueprintsStudied: number;
    cupboardOpened: number;
    inventoryOpened: number;
    craftingOpened: number;
    mapOpened: number;
    itemDropped: number;
  };
  farming: {
    treeHits: number;
    oreHits: number;
    barrelsDestroyed: number;
    recycledCans: number;
    foodPickedUp: number;
  };
  hunting: {
    bear: number;
    boar: number;
    wolf: number;
    stag: number;
    chicken: number;
  };
  exploration: {
    horseDistanceKm: number;
    horseMounted: number;
    cargoshipVisits: number;
    helipadLandings: number;
    lootMainland: number;
    lootDeepsea: number;
    deepseaWaterKm: number;
    mainlandWaterKm: number;
    roadDurationSec: number;
    coldSec: number;
    hotSec: number;
    comfortSec: number;
    radiationSec: number;
    speakingSec: number;
    instrumentNotes: number;
    caloriesConsumed: number;
    waterConsumed: number;
  };
  rawStats: Array<{ key: string; value: number }>;
}

export interface PlayerStats {
  steamId: string;
  name: string;
  avatarTag: string;
  hoursPlayed: number;
  kdRatio: number;
  kills: number;
  deaths: number;
  headshotPct: number;
  wipeKills: number;
  privacyProxied: boolean;
  lastSeen: string;
  /* ---- 可选增强字段：后端/Steam 返回则展示 ---- */
  avatarUrl?: string;
  profileUrl?: string;
  countryCode?: string; // ISO 3166-1，如 'DE'
  location?: string;
  accountCreated?: string; // ISO 日期
  status?: 'in_game' | 'online' | 'offline';
  currentServer?: string;
  profilePrivate?: boolean;
  statsUnavailable?: boolean;
  hoursLast2Weeks?: number;
  vacBans?: number;
  gameBans?: number;
  daysSinceLastBan?: number | null;
  tradeBanState?: string;
  isLimitedAccount?: boolean;
  accuracyPct?: number;
  rocketsFired?: number;
  c4Thrown?: number;
  revives?: number;
  suicides?: number;
  gather?: {
    wood: number;
    stone: number;
    metal: number;
    sulfur: number;
    hqm?: number;
    scrap?: number;
    lowGradeFuel?: number;
    cloth?: number;
    leather?: number;
  };
  rustStats?: RustDetailedStats;
  recentServers?: Array<{ name: string; hours: number; lastPlayed: string }>;
  nameHistory?: string[];
  rustplusLive?: RustPlusLivePlayer;
}

export interface DeployProgress {
  stage: 'idle' | 'checking' | 'downloading' | 'verifying' | 'starting' | 'ready' | 'error';
  percent: number;
  downloadedBytes?: number;
  totalBytes?: number;
  speedBps?: number;
  detail: string;
  error?: string;
  cancelled?: boolean;
}

export interface EnvSetupProgress {
  stage: 'idle' | 'checking' | 'downloading' | 'extracting' | 'ready' | 'error';
  percent: number;
  downloadedBytes?: number;
  totalBytes?: number;
  speedBps?: number;
  detail: string;
  error?: string;
  enginePath?: string;
  releaseTag?: string;
}

export interface ModelReleaseItem {
  id: string;
  name: string;
  version: string;
  filename: string;
  url: string;
  bytes: number;
  sha256: string;
  quant: string;
  params: string;
  languages: string[];
  recommended?: boolean;
  notes?: string;
}

export interface ModelManifestResponse {
  version: string;
  models: ModelReleaseItem[];
}

export interface AppUpdateInfo {
  currentVersion: string;
  latestVersion: string;
  releasedAt: string;
  notes: string;
  url: string;
  hasUpdate: boolean;
}

export interface ToastItem {
  id: string;
  kind: 'info' | 'success' | 'warn';
  message: string;
}

export type BroadcastLang = 'zh' | 'en' | 'zh+en';

export interface BotCommandSettings {
  serverEnabled: boolean;
  serverAlias: string;
  timeEnabled: boolean;
  timeAlias: string;
  eventsEnabled: boolean;
  eventsAlias: string;
  teamEnabled: boolean;
  teamAlias: string;
  afkEnabled: boolean;
  afkAlias: string;
  shopEnabled: boolean;
  shopAlias: string;
  translateEnabled: boolean;
  translateAlias: string;
  helpEnabled: boolean;
  helpAlias: string;
}

export interface BotAlertSettings {
  cargo: boolean;
  heli: boolean;
  ch47: boolean;
  crateDrop: boolean;
  explosion: boolean;
  vendingNew: boolean;
  vendingWatchedItems: boolean;
  teamOnline: boolean;
  teamOffline: boolean;
  teamDeath: boolean;
  teamAfk: boolean;
  teamAfkMinutes: number;
  teamAfkReturn: boolean;
}

export interface CustomWatchedItem {
  itemId?: number;
  keyword: string;
  label: string;
}

export interface BotChatTranslateSettings {
  enabled: boolean;
  bidirectional: boolean;
  sourceLang: SourceLang;
  targetLang: TargetLang;
  replyChannel: 'same' | SendChannel;
  ignoreSelf: boolean;
}

export interface BotConfig {
  enabled: boolean;
  channel: SendChannel;
  broadcastLang: BroadcastLang;
  commandPrefix: string;
  messagePrefix: string;
  commands: BotCommandSettings;
  alerts: BotAlertSettings;
  watchedItemIds: number[];
  customWatchedItems: CustomWatchedItem[];
  chatTranslate: BotChatTranslateSettings;
}

export interface BotLogEntry {
  id: string;
  timestamp: number;
  direction: 'in' | 'out' | 'event' | 'error' | 'info';
  channel: string;
  sender: string;
  text: string;
}

export interface RustItemCatalogEntry {
  itemId: number;
  shortname: string;
  nameZh: string;
  nameEn: string;
  category: 'boom' | 'weapon' | 'resource' | 'base' | string;
  aliases: string[];
}

export interface VendingOfferInfo {
  itemId: number;
  itemName: string;
  quantity: number;
  currencyId: number;
  currencyName: string;
  costPerItem: number;
  amountInStock: number;
  itemIsBlueprint: boolean;
  watched: boolean;
}

export interface VendingShopInfo {
  markerId: number;
  name: string;
  grid: string;
  outOfStock: boolean;
  offers: VendingOfferInfo[];
}

export interface BotStatusResponse {
  config: BotConfig;
  logs: BotLogEntry[];
  liveVending: VendingShopInfo[];
  itemCatalog: RustItemCatalogEntry[];
  connected: boolean;
  serverName: string;
  clanName?: string;
  selfSteamId: string;
}

/* ---- 追踪玩家与状态异动监控 ---- */

export type TrackEventKind = 'name_changed' | 'came_online' | 'went_offline' | 'new_ban' | 'hours_up';

export interface TrackEvent {
  id: string;
  steamId: string;
  playerName: string;
  kind: TrackEventKind;
  summary: string;
  at: number; // unix ms
  read?: boolean;
}

export interface TrackedPlayer {
  steamId: string;
  name: string;
  note: string;
  addedAt: number;
  lastCheckedAt?: number;
  status?: PlayerStats['status'];
  currentServer?: string;
  hoursPlayed?: number;
  hoursRecent2w?: number;
  vacBans?: number;
  gameBans?: number;
  nameHistory: string[];
  lastError?: string;
}

/* ---- 桌面端全局设置（软件渲染模式 + Rust+ 战局数据本地储存） ---- */

export type RenderMode = 'hybrid' | 'cpu' | 'gpu';

export interface DesktopAppSettings {
  renderMode: RenderMode;
  activeRenderMode: RenderMode;
  restartRequired: boolean;
  archiveEnabled: boolean;
  archiveDir: string;
  defaultArchiveDir: string;
  effectiveArchiveDir: string;
}

export type ArchiveRecordKind = 'death' | 'respawn' | 'online' | 'offline' | 'event' | 'chat' | 'snapshot';

export interface RustPlusArchiveRecord {
  id: string;
  kind: ArchiveRecordKind;
  timestampMs: number;
  serverName: string;
  map?: string;
  seed?: number;
  steamId?: string;
  playerName?: string;
  grid?: string;
  x?: number;
  y?: number;
  detail?: string;
  channel?: string;
}

export interface RustPlusArchiveSummary {
  enabled: boolean;
  dir: string;
  filePath: string;
  fileSizeBytes: number;
  totalCount: number;
  counts: {
    death: number;
    respawn: number;
    online: number;
    offline: number;
    event: number;
    chat: number;
    snapshot: number;
  };
  recent: RustPlusArchiveRecord[];
}

/* ---- Rust 乐器自动演奏（实时 MIDI + 原生 instruments 目录） ---- */

export type MidiLoopMode = 'none' | 'single' | 'playlist';

export interface MidiDeviceItem {
  id: number;
  name: string;
  isVirtual: boolean;
  isSynth: boolean;
}

export interface MidiTrackInfo {
  index: number;
  name: string;
  instrument: string;
  channel: number;
  isPercussion: boolean;
  noteCount: number;
  minNote: number;
  maxNote: number;
}

export interface MidiSongInfo {
  id: string;
  title: string;
  filename: string;
  source: 'builtin' | 'custom' | 'rust';
  durationMs: number;
  bpm: number;
  noteCount: number;
  tracks: MidiTrackInfo[];
  exportedName?: string | null;
}

export interface MidiPlaybackStatus {
  playing: boolean;
  paused: boolean;
  songId?: string | null;
  songTitle?: string | null;
  positionMs: number;
  durationMs: number;
  deviceId?: number | null;
  deviceName?: string | null;
  speed: number;
  transpose: number;
  loopMode: MidiLoopMode;
  clampRustRange: boolean;
  enabledTracks: number[];
  error?: string | null;
}

export interface MidiOverviewResponse {
  ok: boolean;
  devices: MidiDeviceItem[];
  hasVirtualPort: boolean;
  loopmidiInstalled?: boolean;
  loopmidiBundled?: boolean;
  rustInstrumentsDir?: string | null;
  customRustDir: string;
  songs: MidiSongInfo[];
  playback: MidiPlaybackStatus;
}

/* ---- Rust+ 无感置顶透明战术小地图 ---- */

export type MinimapAnchor = 'top-right' | 'top-left' | 'bottom-right' | 'bottom-left';
export type MinimapShape = 'circle' | 'square-fade' | 'rounded';
export type MinimapStyle = 'native' | 'night';

export interface MinimapConfig {
  enabled: boolean;
  onlyInGame: boolean;
  anchor: MinimapAnchor;
  shape: MinimapShape;
  mapStyle: MinimapStyle;
  followPlayer: boolean;
  sizePct: number;
  zoom: number;
  opacity: number;
  showGrid: boolean;
  showMonuments: boolean;
  showNames: boolean;
  showEvents: boolean;
  showVending: boolean;
  showFooter: boolean;
  hideOnBigMap: boolean;
  fadeOnCursor: boolean;
  fadeOnAds: boolean;
}

export interface MinimapStatusSnapshot {
  config: MinimapConfig;
  overlayVisible: boolean;
  gameForeground: boolean;
  mapLoaded: boolean;
  mapWidth: number;
  mapHeight: number;
  monumentCount: number;
  targetResolution: string;
  overlaySizePx: number;
  lastError?: string | null;
}
