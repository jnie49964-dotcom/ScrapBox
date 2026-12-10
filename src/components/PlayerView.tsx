import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { LookupError, type LookupErrorCode, lookupPlayer } from '../api';
import {
  type RecentPlayer,
  accountAge,
  compact,
  countryName,
  loadRecentPlayers,
  parsePlayerQuery,
  pushRecentPlayer,
} from '../format';
import type { I18nKey } from '../i18n';
import {
  loadSteamNameCache,
  loadTrackEvents,
  loadTrackedPlayers,
  rememberSteamName,
  saveTrackEvents,
  saveTrackedPlayers,
} from '../store';
import type {
  ClanMember,
  PlayerStats,
  RustPlusLivePlayer,
  RustPlusState,
  TeamMember,
  TrackEvent,
  TrackedPlayer,
} from '../types';
import { Icon, type IconName } from './Icon';
import { CombatGaugesPanel, HuntingBarChart, PlayerRadarChart, StackedBar } from './PlayerCharts';
import { DossierIcon, type DossierIconName, type DossierIconTone } from './PlayerIcons';
import { PlayerDossierArt } from './RustArt';

type Notify = (msg: string, kind?: 'info' | 'success' | 'warn') => void;

interface PlayerViewProps {
  /** 从别处（如队友列表）跳转过来时要查询的内容；nonce 变化即触发一次查询 */
  request: { query: string; nonce: number } | null;
  rustplus: RustPlusState;
  inputRef?: { current: HTMLInputElement | null };
  t: (key: I18nKey, vars?: Record<string, string | number>) => string;
  onGoRustPlus?: () => void;
  onNotify: Notify;
}

interface LookupFailure {
  code: LookupErrorCode;
  message: string;
  detail?: string;
}

type StatCategoryId = 'combat' | 'gather' | 'build' | 'survival' | 'hunt' | 'explore' | 'social' | 'other';
type StatFormat = 'count' | 'duration' | 'meters' | 'km' | 'bool';

interface StatDef {
  label: string;
  category: Exclude<StatCategoryId, 'other'>;
  format?: StatFormat;
}

const STAT_META: Record<string, StatDef> = {
  // 战斗与射击 (combat)
  kill_player: { label: '击杀玩家', category: 'combat' },
  headshot: { label: '爆头命中总计', category: 'combat' },
  kill_scientist: { label: '击杀科学家', category: 'combat' },
  dweller_kills_while_moving: { label: '移动击杀隧道居民', category: 'combat' },
  bullet_fired: { label: '子弹发射总数', category: 'combat' },
  bullet_hit_player: { label: '子弹命中玩家', category: 'combat' },
  bullet_hit_entity: { label: '子弹命中实体', category: 'combat' },
  bullet_hit_building: { label: '子弹命中建筑', category: 'combat' },
  bullet_hit_playercorpse: { label: '子弹命中玩家尸体', category: 'combat' },
  bullet_hit_corpse: { label: '子弹命中动物尸体', category: 'combat' },
  bullet_hit_sign: { label: '子弹命中木牌', category: 'combat' },
  arrow_fired: { label: '射出箭矢（新版）', category: 'combat' },
  arrows_shot: { label: '射出箭矢（累计）', category: 'combat' },
  arrow_hit_player: { label: '箭矢命中玩家', category: 'combat' },
  arrow_hit_entity: { label: '箭矢命中实体', category: 'combat' },
  arrow_hit_building: { label: '箭矢命中建筑', category: 'combat' },
  shotgun_fired: { label: '霰弹枪开火', category: 'combat' },
  shotgun_hit_player: { label: '霰弹命中玩家', category: 'combat' },
  shotgun_hit_entity: { label: '霰弹命中实体', category: 'combat' },
  shotgun_hit_building: { label: '霰弹命中建筑', category: 'combat' },
  melee_strikes: { label: '近战挥击次数', category: 'combat' },
  melee_thrown: { label: '近战武器投掷', category: 'combat' },
  scope_zoom_changed: { label: '切换瞄准镜倍率', category: 'combat' },
  rocket_fired: { label: '发射火箭弹', category: 'combat' },
  grenades_thrown: { label: '投掷手雷次数', category: 'combat' },
  c4_thrown: { label: '投掷 C4 炸药', category: 'combat' },

  // 资源与采集 (gather)
  'acquired_metal.ore': { label: '获得金属矿石', category: 'gather' },
  acquired_scrap: { label: '获得废料', category: 'gather' },
  acquired_lowgradefuel: { label: '获得低级燃料', category: 'gather' },
  harvested_wood: { label: '累计采集木头', category: 'gather' },
  'harvest.wood': { label: '采集木头（新版）', category: 'gather' },
  harvested_stones: { label: '累计采集石头', category: 'gather' },
  'harvest.stones': { label: '采集石头（新版）', category: 'gather' },
  harvested_cloth: { label: '累计采集布', category: 'gather' },
  'harvest.cloth': { label: '采集布（新版）', category: 'gather' },
  harvested_leather: { label: '累计采集皮革', category: 'gather' },
  TREE_HIT: { label: '砍树挥斧次数', category: 'gather' },
  ORE_HIT: { label: '采矿敲击次数', category: 'gather' },
  destroyed_barrels: { label: '击碎油桶数量', category: 'gather' },
  recycled_cans: { label: '回收罐头数量', category: 'gather' },
  pickup_category_food: { label: '拾取食物次数', category: 'gather' },
  STAT_EAT_COCONUT: { label: '食用椰子次数', category: 'gather' },
  STAT_LOOT_MAINLAND: { label: '陆地搜刮次数', category: 'gather' },
  STAT_LOOT_DEEPSEA: { label: '深海搜刮次数', category: 'gather' },
  bags_unclaimed: { label: '未认领战利品袋', category: 'gather' },

  // 建造与工业电路 (build)
  placed_blocks: { label: '放置建筑模块', category: 'build' },
  upgraded_blocks: { label: '升级建筑次数', category: 'build' },
  u_and_l_stairs_placed_count: { label: '放置 U/L 型楼梯', category: 'build' },
  wires_connected: { label: '电路布线连接', category: 'build' },
  pipes_connected: { label: '工业管道连接', category: 'build' },
  hoses_connected: { label: '连接水管次数', category: 'build' },
  tincanalarms_wired: { label: '连接罐头警报器', category: 'build' },
  blueprint_studied: { label: '学习研究蓝图', category: 'build' },
  boat_steering_wheel_placed_count: { label: '安装船舵次数', category: 'build' },

  // 生存、医疗与死亡 (survival)
  deaths: { label: '总死亡次数', category: 'survival' },
  wounded: { label: '被击倒地次数', category: 'survival' },
  wounded_assisted: { label: '扶起队友次数', category: 'survival' },
  wounded_healed: { label: '医疗恢复次数', category: 'survival' },
  death_suicide: { label: '主动自杀次数', category: 'survival' },
  death_selfinflicted: { label: '自伤致死次数', category: 'survival' },
  death_fall: { label: '高处摔落死亡', category: 'survival' },
  death_entity: { label: '死于实体/NPC', category: 'survival' },
  death_bear: { label: '死于熊袭击', category: 'survival' },
  death_wolf: { label: '死于狼袭击', category: 'survival' },
  calories_consumed: { label: '消耗卡路里', category: 'survival' },
  water_consumed: { label: '饮用水分总量', category: 'survival' },
  cold_exposure_duration: { label: '寒冷暴露时长', category: 'survival', format: 'duration' },
  hot_exposure_duration: { label: '炎热暴露时长', category: 'survival', format: 'duration' },
  comfort_duration: { label: '舒适环境时长', category: 'survival', format: 'duration' },
  radiation_exposure_duration: { label: '辐射暴露时长', category: 'survival', format: 'duration' },
  bee_attacks_count: { label: '遭蜜蜂攻击次数', category: 'survival' },
  snake_hazard_failed_count: { label: '触发毒蛇陷阱', category: 'survival' },

  // 狩猎与野生动物 (hunt)
  kill_bear: { label: '击杀熊', category: 'hunt' },
  kill_boar: { label: '击杀野猪', category: 'hunt' },
  kill_wolf: { label: '击杀狼', category: 'hunt' },
  kill_stag: { label: '击杀鹿', category: 'hunt' },
  kill_chicken: { label: '击杀鸡', category: 'hunt' },
  bullet_hit_bear: { label: '子弹命中熊', category: 'hunt' },
  bullet_hit_boar: { label: '子弹命中野猪', category: 'hunt' },
  bullet_hit_wolf: { label: '子弹命中狼', category: 'hunt' },
  bullet_hit_stag: { label: '子弹命中鹿', category: 'hunt' },
  arrow_hit_bear: { label: '箭矢命中熊', category: 'hunt' },
  arrow_hit_boar: { label: '箭矢命中野猪', category: 'hunt' },
  arrow_hit_wolf: { label: '箭矢命中狼', category: 'hunt' },
  arrow_hit_stag: { label: '箭矢命中鹿', category: 'hunt' },
  arrow_hit_chicken: { label: '箭矢命中鸡', category: 'hunt' },

  // 载具、航海与探索 (explore)
  horse_distance_ridden_km: { label: '骑马里程（公里）', category: 'explore', format: 'km' },
  horse_distance_ridden: { label: '骑马累计距离', category: 'explore', format: 'meters' },
  horse_mounted_count: { label: '上马骑乘次数', category: 'explore' },
  cargoship_bridge_visits: { label: '登上货船舰桥', category: 'explore' },
  helipad_landings: { label: '停机坪降落次数', category: 'explore' },
  boat_steering_wheel_mounted_count: { label: '驾驶船舵次数', category: 'explore' },
  distance_in_water_deepsea: { label: '深海水中距离', category: 'explore', format: 'meters' },
  distance_in_water_mainland: { label: '浅海水中距离', category: 'explore', format: 'meters' },
  topology_road_duration: { label: '沿公路行进时长', category: 'explore', format: 'duration' },

  // 界面操作、语音与娱乐 (social)
  INVENTORY_OPENED: { label: '打开背包次数', category: 'social' },
  MAP_OPENED: { label: '打开地图次数', category: 'social' },
  CUPBOARD_OPENED: { label: '打开领地柜', category: 'social' },
  CRAFTING_OPENED: { label: '打开制作界面', category: 'social' },
  ITEM_EXAMINED: { label: '检视物品次数', category: 'social' },
  item_drop: { label: '丢弃物品次数', category: 'social' },
  seconds_speaking: { label: '游戏内语音时长', category: 'social', format: 'duration' },
  gesture_wave_count: { label: '挥手致意次数', category: 'social' },
  InstrumentNotesPlayed: { label: '乐器演奏音符', category: 'social' },
  InstrumentNotesPlayedBinds: { label: '快捷键演奏音符', category: 'social' },
  InstrumentFullKeyboardMode: { label: '全键盘演奏模式', category: 'social', format: 'bool' },
};

const CATEGORY_META: Array<{ id: StatCategoryId; title: string; icon: DossierIconName; tone: DossierIconTone }> = [
  { id: 'combat', title: '战斗与射击', icon: 'combat', tone: 'warm' },
  { id: 'gather', title: '资源与采集', icon: 'gather', tone: 'warm' },
  { id: 'build', title: '建造与工业电路', icon: 'build', tone: 'cool' },
  { id: 'survival', title: '生存、医疗与死亡', icon: 'survival', tone: 'ok' },
  { id: 'hunt', title: '狩猎与野生动物', icon: 'hunt', tone: 'neutral' },
  { id: 'explore', title: '载具、航海与探索', icon: 'explore', tone: 'cool' },
  { id: 'social', title: '界面操作、语音与娱乐', icon: 'social', tone: 'neutral' },
  { id: 'other', title: '其他回传字段', icon: 'other', tone: 'neutral' },
];

interface DossierField {
  key: string;
  label: string;
  displayValue: string;
  exactTitle?: string;
}

function formatDurationMinutes(unixSec?: number): string | undefined {
  if (!unixSec) return undefined;
  const mins = Math.max(1, Math.floor((Date.now() / 1000 - unixSec) / 60));
  if (mins >= 60) {
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return m ? `${h} 小时 ${m} 分钟` : `${h} 小时`;
  }
  return `${mins} 分钟`;
}

function formatSecondsCompact(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '0 秒';
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (h >= 1) return `${h.toLocaleString()} 小时`;
  if (m >= 1) return `${m} 分钟`;
  return `${Math.round(sec)} 秒`;
}

function formatClassifiedValue(val: number, fmt: StatFormat = 'count'): { text: string; title?: string } {
  if (!Number.isFinite(val)) return { text: '0' };
  const exact = Number.isInteger(val) ? val.toLocaleString() : val.toFixed(2);
  switch (fmt) {
    case 'duration':
      return { text: formatSecondsCompact(val), title: `${Math.round(val).toLocaleString()} 秒` };
    case 'meters':
      return {
        text: val >= 1000 ? `${(val / 1000).toFixed(1)} km` : `${Math.round(val).toLocaleString()} m`,
        title: `${Math.round(val).toLocaleString()} 米`,
      };
    case 'km':
      return { text: `${Math.round(val).toLocaleString()} km` };
    case 'bool':
      return { text: val > 0 ? '已开启' : '未开启' };
    case 'count':
    default: {
      const rounded = Math.round(val);
      return {
        text: rounded >= 10000 ? compact(rounded) : rounded.toLocaleString(),
        title: rounded >= 10000 ? exact : undefined,
      };
    }
  }
}

function formatMapDisplay(raw?: string, mapSize?: number): { text: string; title?: string } {
  const clean = (raw || 'Procedural Map').trim();
  const full = `${clean}${mapSize ? ` · ${mapSize} m` : ''}`;
  let shortName = clean;
  if (/^procedural[_\s-]+/i.test(clean) && clean.length > 20) {
    shortName = 'Procedural Map';
  } else if (/^barren[_\s-]+/i.test(clean) && clean.length > 20) {
    shortName = 'Barren';
  } else if (/^hapis[_\s-]+/i.test(clean) && clean.length > 20) {
    shortName = 'Hapis Island';
  } else if (clean.length > 26) {
    shortName = `${clean.slice(0, 22)}…`;
  }
  const text = `${shortName}${mapSize ? ` · ${mapSize} m` : ''}`;
  return { text, title: text !== full ? full : undefined };
}

function formatRelativeTimeMs(ts?: number): string {
  if (!ts) return '未刷新';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 45) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  return `${Math.floor(diffSec / 86400)} 天前`;
}

function resolveClanDisplayName(cm: ClanMember, cache: Record<string, string>): string {
  if (cm.name && !/^Steam #\d+$/i.test(cm.name)) return cm.name;
  return cache[cm.steamId] || cm.name || `Steam #${cm.steamId.slice(-4)}`;
}

/** 比对新旧快照，更新追踪玩家记录并生成异动事件（改名 / 上线 / 新增封禁 / 时长增长） */
function reconcileTrackedSnapshot(
  prev: TrackedPlayer,
  fresh: PlayerStats,
  now: number
): { next: TrackedPlayer; events: TrackEvent[] } {
  const events: TrackEvent[] = [];
  const nextStatus = fresh.status ?? (fresh.rustplusLive?.isOnline ? 'in_game' : 'offline');
  const nextVac = fresh.vacBans ?? prev.vacBans ?? 0;
  const nextGame = fresh.gameBans ?? prev.gameBans ?? 0;
  const nextHours = fresh.hoursPlayed > 0 ? fresh.hoursPlayed : prev.hoursPlayed;
  const nextName = fresh.name?.trim() || prev.name;

  const history = [...(prev.nameHistory || [])];
  if (nextName && !history.includes(nextName)) {
    history.unshift(nextName);
  } else if (nextName && history[0] !== nextName) {
    history.splice(history.indexOf(nextName), 1);
    history.unshift(nextName);
  }

  // 仅在已有历史基线时触发异动告警，避免首次添加产生噪音
  if (prev.lastCheckedAt) {
    if (prev.name && nextName && prev.name !== nextName && !/^Steam #\d+$/i.test(prev.name)) {
      events.push({
        id: `${now}-${fresh.steamId}-rename`,
        steamId: fresh.steamId,
        playerName: nextName,
        kind: 'name_changed',
        summary: `改名：${prev.name} → ${nextName}`,
        at: now,
      });
    }
    const prevOnline = prev.status === 'in_game' || prev.status === 'online';
    const curOnline = nextStatus === 'in_game' || nextStatus === 'online';
    if (!prevOnline && curOnline) {
      const srv = fresh.currentServer ? ` · ${fresh.currentServer}` : '';
      events.push({
        id: `${now}-${fresh.steamId}-online`,
        steamId: fresh.steamId,
        playerName: nextName,
        kind: 'came_online',
        summary: `${nextStatus === 'in_game' ? '进入游戏' : '上线'}${srv}`,
        at: now,
      });
    } else if (prevOnline && !curOnline) {
      events.push({
        id: `${now}-${fresh.steamId}-offline`,
        steamId: fresh.steamId,
        playerName: nextName,
        kind: 'went_offline',
        summary: '已离线',
        at: now,
      });
    }

    const prevBans = (prev.vacBans ?? 0) + (prev.gameBans ?? 0);
    const curBans = nextVac + nextGame;
    if (curBans > prevBans) {
      events.push({
        id: `${now}-${fresh.steamId}-ban`,
        steamId: fresh.steamId,
        playerName: nextName,
        kind: 'new_ban',
        summary: `检测到新增封禁记录（总计 ${curBans} 次）`,
        at: now,
      });
    }

    if (
      typeof prev.hoursPlayed === 'number' &&
      typeof nextHours === 'number' &&
      nextHours - prev.hoursPlayed >= 1
    ) {
      const delta = Math.round((nextHours - prev.hoursPlayed) * 10) / 10;
      events.push({
        id: `${now}-${fresh.steamId}-hours`,
        steamId: fresh.steamId,
        playerName: nextName,
        kind: 'hours_up',
        summary: `Rust 时长 +${delta}h（累计 ${nextHours.toLocaleString()}h）`,
        at: now,
      });
    }
  }

  const next: TrackedPlayer = {
    ...prev,
    steamId: fresh.steamId,
    name: nextName,
    lastCheckedAt: now,
    status: nextStatus,
    currentServer: fresh.currentServer || fresh.rustplusLive?.serverName,
    hoursPlayed: nextHours,
    hoursRecent2w: fresh.hoursLast2Weeks ?? prev.hoursRecent2w,
    vacBans: nextVac,
    gameBans: nextGame,
    nameHistory: history.slice(0, 12),
    lastError: undefined,
  };
  return { next, events };
}

function enrichFromRustPlus(p: PlayerStats, rustplus: RustPlusState): PlayerStats {
  if (!rustplus.connected || p.rustplusLive) return p;
  const member = rustplus.members.find((m) => m.steamId === p.steamId);
  const clanMember = rustplus.clanMembers?.find((c) => c.steamId === p.steamId);
  if (!member && !clanMember) return p;

  if (member) {
    const live: RustPlusLivePlayer = {
      isLeader: member.isLeader,
      isOnline: member.isOnline,
      isAlive: member.isAlive,
      hp: member.hp,
      grid: member.grid,
      coords: member.x != null && member.y != null ? { x: member.x, y: member.y } : undefined,
      spawnTime: member.spawnTime,
      deathTime: member.deathTime,
      clanTag: rustplus.clanTag,
      clanName: rustplus.clanName,
      clanRole: clanMember?.roleName || member.clanRole,
      serverName: rustplus.serverName,
      map: rustplus.map,
      mapSize: rustplus.mapSize,
      seed: rustplus.seed,
      wipeTime: rustplus.wipeTime,
      camerasEnabled: rustplus.camerasEnabled,
      teamCount: rustplus.members.length,
      activeEvents: rustplus.activeEvents,
    };
    return {
      ...p,
      avatarUrl: p.avatarUrl || member.avatarUrl,
      rustplusLive: live,
    };
  }

  // 仅在战队内但不在当前队伍中的成员，同样展示战队与服况信息
  const live: RustPlusLivePlayer = {
    isLeader: clanMember!.rank === 1,
    isOnline: clanMember!.isOnline,
    isAlive: true,
    grid: clanMember!.grid || '—',
    clanTag: rustplus.clanTag,
    clanName: rustplus.clanName,
    clanRole: clanMember!.roleName || '成员',
    serverName: rustplus.serverName,
    map: rustplus.map,
    mapSize: rustplus.mapSize,
    seed: rustplus.seed,
    wipeTime: rustplus.wipeTime,
    camerasEnabled: rustplus.camerasEnabled,
    activeEvents: rustplus.activeEvents,
  };
  return { ...p, rustplusLive: live };
}

export function PlayerView({ request, rustplus, inputRef, t, onGoRustPlus, onNotify }: PlayerViewProps) {
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<LookupFailure | null>(null);
  const [player, setPlayer] = useState<PlayerStats | null>(null);
  const [recent, setRecent] = useState<RecentPlayer[]>(() => loadRecentPlayers());
  const [tracked, setTracked] = useState<TrackedPlayer[]>(() => loadTrackedPlayers());
  const [trackEvents, setTrackEvents] = useState<TrackEvent[]>(() => loadTrackEvents());
  const [refreshingAll, setRefreshingAll] = useState(false);
  const [refreshingIds, setRefreshingIds] = useState<Record<string, boolean>>({});
  const [nameCache, setNameCache] = useState<Record<string, string>>(() => loadSteamNameCache());
  const trackedRef = useRef(tracked);
  trackedRef.current = tracked;
  const reqId = useRef(0);
  const parsed = parsePlayerQuery(query);

  const persistTracked = useCallback((updater: (prev: TrackedPlayer[]) => TrackedPlayer[]) => {
    setTracked((prev) => {
      const next = updater(prev);
      saveTrackedPlayers(next);
      return next;
    });
  }, []);

  const appendTrackEvents = useCallback(
    (incoming: TrackEvent[], notifyUser = true) => {
      if (!incoming.length) return;
      setTrackEvents((prev) => {
        const next = [...incoming, ...prev].slice(0, 40);
        saveTrackEvents(next);
        return next;
      });
      if (notifyUser) {
        const high = incoming.find((e) => e.kind === 'new_ban' || e.kind === 'name_changed' || e.kind === 'came_online');
        if (high) {
          onNotify(
            `追踪提醒 · ${high.playerName}：${high.summary}`,
            high.kind === 'new_ban' || high.kind === 'name_changed' ? 'warn' : 'info'
          );
        }
      }
    },
    [onNotify]
  );

  const syncTrackedWithPlayer = useCallback(
    (fresh: PlayerStats, notifyUser = true) => {
      const exists = trackedRef.current.some((x) => x.steamId === fresh.steamId);
      if (!exists) return;
      const now = Date.now();
      let generated: TrackEvent[] = [];
      persistTracked((prev) =>
        prev.map((item) => {
          if (item.steamId !== fresh.steamId) return item;
          const { next, events } = reconcileTrackedSnapshot(item, fresh, now);
          generated = events;
          return next;
        })
      );
      if (generated.length) appendTrackEvents(generated, notifyUser);
    },
    [appendTrackEvents, persistTracked]
  );

  const run = async (q: string) => {
    const text = q.trim();
    if (!text) return;
    setQuery(text);
    setLoading(true);
    setError(null);
    const id = ++reqId.current;
    try {
      const rawPlayer = await lookupPlayer(text);
      if (id !== reqId.current) return;
      const p = enrichFromRustPlus(rawPlayer, rustplus);
      setPlayer(p);
      setRecent(pushRecentPlayer({ steamId: p.steamId, name: p.name, avatarTag: p.avatarTag }));
      setNameCache(rememberSteamName(p.steamId, p.name));
      syncTrackedWithPlayer(p, true);
    } catch (e) {
      if (id !== reqId.current) return;
      setPlayer(null);
      if (e instanceof LookupError) {
        setError({ code: e.code, message: e.message, detail: e.detail });
      } else {
        setError({
          code: 'upstream',
          message: e instanceof Error ? e.message : '查询失败，请稍后再试',
        });
      }
    } finally {
      if (id === reqId.current) setLoading(false);
    }
  };

  /** 添加或切换追踪目标（资料页一键追踪） */
  const toggleTrackFromProfile = useCallback(
    (p: PlayerStats) => {
      const existing = trackedRef.current.find((x) => x.steamId === p.steamId);
      if (existing) {
        persistTracked((prev) => prev.filter((x) => x.steamId !== p.steamId));
        onNotify(`已取消追踪 ${p.name}`, 'info');
        return;
      }
      const now = Date.now();
      const base: TrackedPlayer = {
        steamId: p.steamId,
        name: p.name,
        note: '',
        addedAt: now,
        nameHistory: [p.name],
      };
      const { next } = reconcileTrackedSnapshot(base, p, now);
      persistTracked((prev) => [next, ...prev.filter((x) => x.steamId !== p.steamId)]);
      setNameCache(rememberSteamName(p.steamId, p.name));
      onNotify(`已加入追踪列表：${p.name}`, 'success');
    },
    [onNotify, persistTracked]
  );

  /** 通过输入框快速添加追踪目标（自动经网关校验并写入初始快照） */
  const addTrackedByQuery = useCallback(
    async (rawInput: string, rawNote: string): Promise<boolean> => {
      const text = rawInput.trim();
      if (!text) return false;
      try {
        const rawPlayer = await lookupPlayer(text);
        const p = enrichFromRustPlus(rawPlayer, rustplus);
        const now = Date.now();
        const note = rawNote.trim().slice(0, 60);
        const already = trackedRef.current.find((x) => x.steamId === p.steamId);
        if (already) {
          const { next, events } = reconcileTrackedSnapshot(
            { ...already, note: note || already.note },
            p,
            now
          );
          persistTracked((prev) => prev.map((x) => (x.steamId === p.steamId ? next : x)));
          if (events.length) appendTrackEvents(events, true);
          onNotify(`已在追踪列表中，已刷新 ${p.name} 最新状态`, 'info');
        } else {
          const base: TrackedPlayer = {
            steamId: p.steamId,
            name: p.name,
            note,
            addedAt: now,
            nameHistory: [p.name],
          };
          const { next } = reconcileTrackedSnapshot(base, p, now);
          persistTracked((prev) => [next, ...prev]);
          onNotify(`已开始追踪 ${p.name}`, 'success');
        }
        setNameCache(rememberSteamName(p.steamId, p.name));
        return true;
      } catch (e) {
        onNotify(e instanceof Error ? e.message : '添加追踪失败，请检查 SteamID 或主页链接', 'warn');
        return false;
      }
    },
    [appendTrackEvents, onNotify, persistTracked, rustplus]
  );

  const removeTracked = useCallback(
    (steamId: string) => {
      const target = trackedRef.current.find((x) => x.steamId === steamId);
      persistTracked((prev) => prev.filter((x) => x.steamId !== steamId));
      if (target) onNotify(`已移除追踪：${target.name}`, 'info');
    },
    [onNotify, persistTracked]
  );

  const updateTrackedNote = useCallback(
    (steamId: string, note: string) => {
      const clean = note.trim().slice(0, 60);
      persistTracked((prev) => prev.map((x) => (x.steamId === steamId ? { ...x, note: clean } : x)));
      onNotify('已更新追踪备注', 'success');
    },
    [onNotify, persistTracked]
  );

  const refreshSingleTracked = useCallback(
    async (steamId: string, silent = false) => {
      setRefreshingIds((prev) => ({ ...prev, [steamId]: true }));
      try {
        const rawPlayer = await lookupPlayer(steamId);
        const p = enrichFromRustPlus(rawPlayer, rustplus);
        setNameCache(rememberSteamName(p.steamId, p.name));
        syncTrackedWithPlayer(p, !silent);
      } catch (e) {
        const msg = e instanceof Error ? e.message : '刷新失败';
        persistTracked((prev) => prev.map((x) => (x.steamId === steamId ? { ...x, lastError: msg } : x)));
        if (!silent) onNotify(`刷新失败：${msg}`, 'warn');
      } finally {
        setRefreshingIds((prev) => {
          const next = { ...prev };
          delete next[steamId];
          return next;
        });
      }
    },
    [onNotify, persistTracked, rustplus, syncTrackedWithPlayer]
  );

  const refreshAllTracked = useCallback(
    async (silent = false) => {
      const list = trackedRef.current;
      if (!list.length || refreshingAll) return;
      setRefreshingAll(true);
      let checked = 0;
      try {
        // 限流温和轮询：单轮最多 12 人，间隔 700ms 避免触发网关防刷限制
        for (const item of list.slice(0, 12)) {
          await refreshSingleTracked(item.steamId, silent);
          checked += 1;
          if (checked < Math.min(list.length, 12)) {
            await new Promise((r) => window.setTimeout(r, 700));
          }
        }
        if (!silent) onNotify(`已完成 ${checked} 名追踪玩家状态刷新`, 'success');
      } finally {
        setRefreshingAll(false);
      }
    },
    [onNotify, refreshSingleTracked, refreshingAll]
  );

  const clearTrackEvents = useCallback(() => {
    setTrackEvents([]);
    saveTrackEvents([]);
  }, []);

  // 每 3 分钟自动温和轮询一次追踪列表（页面可见且存在追踪目标时）
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.hidden || trackedRef.current.length === 0) return;
      void refreshAllTracked(true);
    }, 180_000);
    return () => window.clearInterval(timer);
  }, [refreshAllTracked]);

  useEffect(() => {
    if (request) run(request.query);
  }, [request?.nonce]);

  const reset = () => {
    reqId.current++;
    setQuery('');
    setPlayer(null);
    setError(null);
    setLoading(false);
    window.setTimeout(() => inputRef?.current?.focus(), 30);
  };

  const copy = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      onNotify(`已复制${label}`, 'success');
    } catch {
      onNotify(text, 'info');
    }
  };

  const pasteAndSearch = async () => {
    try {
      const clip = (await navigator.clipboard.readText()).trim();
      if (!clip) {
        onNotify('剪贴板为空，请先复制 ID 或链接', 'info');
        inputRef?.current?.focus();
        return;
      }
      void run(clip);
    } catch {
      onNotify('剪贴板为空，请先复制 ID 或链接', 'info');
      inputRef?.current?.focus();
    }
  };

  const isLanding = !loading && !error && !player;
  const shortcutLabel =
    typeof navigator !== 'undefined' && /mac|darwin/i.test(navigator.platform || navigator.userAgent)
      ? '⌘P'
      : 'Ctrl+P';

  const searchForm = (centered: boolean) => (
    <div class={`search-wrap ${centered ? 'pl-search-wrap' : ''}`}>
      <form
        class="search"
        onSubmit={(e) => {
          e.preventDefault();
          run(query);
        }}
      >
        <Icon name="search" size={17} />
        <input
          ref={inputRef}
          value={query}
          aria-label={t('pl.title')}
          placeholder={t('pl.placeholder')}
          onInput={(e) => setQuery((e.target as HTMLInputElement).value)}
        />
        {query && !loading && (
          <button type="button" class="icon-btn" aria-label={t('pl.resetBtn')} onClick={reset}>
            <Icon name="close" size={15} />
          </button>
        )}
        {centered && !query && <kbd class="pl-kbd">{shortcutLabel}</kbd>}
        <button type="submit" class="btn btn-primary" disabled={loading || !query.trim()}>
          {loading ? <span class="spinner" /> : t('pl.searchBtn')}
        </button>
      </form>
      <p class={`search-hint ${parsed.kind === 'empty' ? 'is-hidden' : ''}`}>{parsed.hint || ' '}</p>
    </div>
  );

  return (
    <div class={`page page-scroll pl-page ${isLanding ? 'is-landing' : ''}`}>
      {isLanding ? (
        <div class="pl-landing view-in">
          <header class="pl-landing-head">
            <h1>{t('pl.title')}</h1>
            <p class="pl-landing-sub">
              <Icon name="shield" size={13} />
              {t('pl.subtitle')}
            </p>
          </header>

          {searchForm(true)}

          <div class="pl-quick-bar">
            <button type="button" class="chip pl-paste-chip" onClick={() => void pasteAndSearch()}>
              <Icon name="copy" size={12} />
              粘贴查询
            </button>
            <span class="pl-quick-sep" aria-hidden="true" />
            {recent.length > 0 ? (
              <>
                <span class="muted">最近</span>
                {recent.slice(0, 4).map((r) => (
                  <button key={r.steamId} type="button" class="chip" onClick={() => void run(r.steamId)}>
                    {r.name}
                  </button>
                ))}
              </>
            ) : (
              <span class="pl-format-hints">
                支持 <code>SteamID64</code> · <code>/profiles/</code> · <code>/id/</code>
              </span>
            )}
          </div>

          <EmptyState
            rustplus={rustplus}
            nameCache={nameCache}
            tracked={tracked}
            trackEvents={trackEvents}
            refreshingAll={refreshingAll}
            refreshingIds={refreshingIds}
            t={t}
            onPick={run}
            onAddTracked={addTrackedByQuery}
            onRemoveTracked={removeTracked}
            onUpdateNote={updateTrackedNote}
            onRefreshOne={(sid) => void refreshSingleTracked(sid, false)}
            onRefreshAll={() => void refreshAllTracked(false)}
            onClearEvents={clearTrackEvents}
            onGoRustPlus={onGoRustPlus}
          />
        </div>
      ) : (
        <>
          <header class="page-head">
            <div>
              <h1 class="head-with-icon">
                <Icon name="user" size={20} />
                {t('pl.title')}
              </h1>
              <p class="head-status">
                <Icon name="shield" size={13} />
                {t('pl.subtitle')}
              </p>
            </div>
          </header>

          {searchForm(false)}

          {loading && <ProfileSkeleton />}

          {!loading && error && (
            <PlayerErrorCard
              error={error}
              members={rustplus.members}
              t={t}
              onRetry={() => run(query)}
              onReset={reset}
              onPickSample={run}
            />
          )}

          {!loading && player && (
            <Profile
              p={enrichFromRustPlus(player, rustplus)}
              trackedItem={tracked.find((x) => x.steamId === player.steamId)}
              t={t}
              onCopy={copy}
              onToggleTrack={toggleTrackFromProfile}
              onUpdateNote={updateTrackedNote}
            />
          )}
        </>
      )}
    </div>
  );
}

/* ---------------- 结构化错误诊断卡 ---------------- */

const ERR_META: Record<
  LookupErrorCode,
  { badge: string; tips: string[] }
> = {
  invalid_input: {
    badge: '格式错误',
    tips: [
      'SteamID64 为 17 位数字，以 7656 开头',
      '也可粘贴 Steam 主页链接',
    ],
  },
  not_found: {
    badge: '未找到',
    tips: [
      '检查 SteamID64 是否有误',
      '不支持中文昵称搜索',
      '可在游戏内 Shift+Tab 复制主页链接',
    ],
  },
  rate_limited: {
    badge: '频率限制',
    tips: [
      '请求过于频繁，请稍后重试',
    ],
  },
  network: {
    badge: '网络异常',
    tips: [
      '无法连接中转服务器',
      '可在「翻译」页刷新服务器状态',
    ],
  },
  upstream: {
    badge: 'Steam 异常',
    tips: [
      'Steam 暂时无响应，请稍后重试',
    ],
  },
};

function PlayerErrorCard({
  error,
  members,
  t,
  onRetry,
  onReset,
  onPickSample,
}: {
  error: LookupFailure;
  members: TeamMember[];
  t: (key: I18nKey, vars?: Record<string, string | number>) => string;
  onRetry: () => void;
  onReset: () => void;
  onPickSample: (q: string) => void;
}) {
  const meta = ERR_META[error.code];
  const showSamples = error.code === 'not_found' || error.code === 'invalid_input';
  return (
    <section class="card err-card view-in" role="alert">
      <div class="err-head">
        <span class="err-badge">{meta.badge}</span>
        <b>{error.message}</b>
      </div>
      {error.detail && <p class="err-detail">{error.detail}</p>}
      <ul class="err-tips">
        {meta.tips.map((tip) => (
          <li key={tip}>{tip}</li>
        ))}
      </ul>
      <div class="row-actions">
        <button type="button" class="btn btn-primary btn-sm" onClick={onRetry}>
          <Icon name="refresh" size={13} />
          {t('pl.retryBtn')}
        </button>
        <button type="button" class="btn btn-ghost btn-sm" onClick={onReset}>
          {t('pl.resetBtn')}
        </button>
        {showSamples && (
          <>
            <button type="button" class="chip" onClick={() => onPickSample('76561199003043472')}>
              示例：76561199003043472
            </button>
            <button type="button" class="chip" onClick={() => onPickSample('gaben')}>
              示例：gaben
            </button>
            {members[0] && (
              <button type="button" class="chip" onClick={() => onPickSample(members[0].steamId)}>
                队友：{members[0].name}
              </button>
            )}
          </>
        )}
      </div>
    </section>
  );
}

/* ---------------- 空状态：战队/队伍玩家列表 + 追踪玩家 ---------------- */

const TRACK_EVENT_TONE: Record<TrackEvent['kind'], 'bad' | 'warn' | 'ok' | 'info'> = {
  new_ban: 'bad',
  name_changed: 'warn',
  came_online: 'ok',
  went_offline: 'info',
  hours_up: 'info',
};

function EmptyState({
  rustplus,
  nameCache,
  tracked,
  trackEvents,
  refreshingAll,
  refreshingIds,
  t,
  onPick,
  onAddTracked,
  onRemoveTracked,
  onUpdateNote,
  onRefreshOne,
  onRefreshAll,
  onClearEvents,
  onGoRustPlus,
}: {
  rustplus: RustPlusState;
  nameCache: Record<string, string>;
  tracked: TrackedPlayer[];
  trackEvents: TrackEvent[];
  refreshingAll: boolean;
  refreshingIds: Record<string, boolean>;
  t: (key: I18nKey, vars?: Record<string, string | number>) => string;
  onPick: (q: string) => void;
  onAddTracked: (query: string, note: string) => Promise<boolean>;
  onRemoveTracked: (steamId: string) => void;
  onUpdateNote: (steamId: string, note: string) => void;
  onRefreshOne: (steamId: string) => void;
  onRefreshAll: () => void;
  onClearEvents: () => void;
  onGoRustPlus?: () => void;
}) {
  const clanMembers = rustplus.clanMembers ?? [];
  const teamMembers = rustplus.members ?? [];
  const hasClan = clanMembers.length > 0;
  const hasTeam = teamMembers.length > 0;

  // 默认规则：有战队优先列出战队玩家，否则直接列出队伍玩家
  const [rosterTab, setRosterTab] = useState<'clan' | 'team'>(() => (hasClan ? 'clan' : 'team'));
  const [rosterFilter, setRosterFilter] = useState('');
  const [addInput, setAddInput] = useState('');
  const [addNote, setAddNote] = useState('');
  const [adding, setAdding] = useState(false);
  const [editingNoteId, setEditingNoteId] = useState<string | null>(null);
  const [editingNoteVal, setEditingNoteVal] = useState('');

  useEffect(() => {
    if (hasClan && rosterTab === 'team' && !hasTeam) setRosterTab('clan');
    else if (!hasClan && rosterTab === 'clan') setRosterTab('team');
  }, [hasClan, hasTeam, rosterTab]);

  // 首次检测到战队成员上线时，自动切换到战队视图
  const prevHasClan = useRef(hasClan);
  useEffect(() => {
    if (!prevHasClan.current && hasClan) {
      setRosterTab('clan');
    }
    prevHasClan.current = hasClan;
  }, [hasClan]);

  const activeMode: 'clan' | 'team' = hasClan && rosterTab === 'clan' ? 'clan' : 'team';
  const filterQ = rosterFilter.trim().toLowerCase();

  const sortedTeam = useMemo(() => {
    return [...teamMembers].sort((a, b) => {
      if (a.isOnline !== b.isOnline) return a.isOnline ? -1 : 1;
      if (a.isLeader !== b.isLeader) return a.isLeader ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
  }, [teamMembers]);

  const filteredClan = useMemo(() => {
    if (!filterQ) return clanMembers;
    return clanMembers.filter((m) => {
      const displayName = resolveClanDisplayName(m, nameCache).toLowerCase();
      return (
        displayName.includes(filterQ) ||
        (m.roleName || '').toLowerCase().includes(filterQ) ||
        (m.grid || '').toLowerCase().includes(filterQ) ||
        m.steamId.includes(filterQ)
      );
    });
  }, [clanMembers, filterQ, nameCache]);

  const filteredTeam = useMemo(() => {
    if (!filterQ) return sortedTeam;
    return sortedTeam.filter(
      (m) =>
        m.name.toLowerCase().includes(filterQ) ||
        (m.grid || '').toLowerCase().includes(filterQ) ||
        m.steamId.includes(filterQ)
    );
  }, [sortedTeam, filterQ]);

  const sortedTracked = useMemo(() => {
    const rank = (s?: PlayerStats['status']) => (s === 'in_game' ? 0 : s === 'online' ? 1 : 2);
    return [...tracked].sort((a, b) => {
      const r = rank(a.status) - rank(b.status);
      if (r !== 0) return r;
      return b.addedAt - a.addedAt;
    });
  }, [tracked]);

  const clanOnlineCount = useMemo(() => clanMembers.filter((m) => m.isOnline).length, [clanMembers]);
  const teamOnlineCount = useMemo(() => teamMembers.filter((m) => m.isOnline).length, [teamMembers]);
  const showFilter = (activeMode === 'clan' ? clanMembers.length : teamMembers.length) > 8;

  const submitAddTrack = async (e: Event) => {
    e.preventDefault();
    if (!addInput.trim() || adding) return;
    setAdding(true);
    try {
      const ok = await onAddTracked(addInput, addNote);
      if (ok) {
        setAddInput('');
        setAddNote('');
      }
    } finally {
      setAdding(false);
    }
  };

  return (
    <div class="empty-grid view-in">
      {/* 左栏：战队 / 队伍成员直出（无小头像，纯文字清爽行） */}
      <section class="card roster-card">
        <header class="card-head roster-head">
          <div class="roster-title-wrap">
            <h3 class="head-with-icon">
              <Icon name={activeMode === 'clan' ? 'shield' : 'users'} size={15} />
              {activeMode === 'clan'
                ? rustplus.clanName || t('pl.clanTitle')
                : t('pl.teammatesTitle')}
            </h3>
            <span class="roster-count mono-num">
              {activeMode === 'clan'
                ? `${clanOnlineCount}/${clanMembers.length}`
                : `${teamOnlineCount}/${teamMembers.length}`}
            </span>
          </div>
          {hasClan && hasTeam ? (
            <div class="seg roster-seg" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={activeMode === 'clan'}
                class={`seg-item ${activeMode === 'clan' ? 'is-active' : ''}`}
                onClick={() => setRosterTab('clan')}
              >
                {t('pl.rosterTabClan')} {clanMembers.length}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeMode === 'team'}
                class={`seg-item ${activeMode === 'team' ? 'is-active' : ''}`}
                onClick={() => setRosterTab('team')}
              >
                {t('pl.rosterTabTeam')} {teamMembers.length}
              </button>
            </div>
          ) : (
            <span class="muted">Rust+</span>
          )}
        </header>

        {showFilter && (
          <div class="roster-filter">
            <Icon name="search" size={13} />
            <input
              type="text"
              value={rosterFilter}
              placeholder={t('pl.rosterFilter')}
              onInput={(e) => setRosterFilter((e.target as HTMLInputElement).value)}
            />
            {rosterFilter && (
              <button type="button" class="icon-btn" aria-label="清空" onClick={() => setRosterFilter('')}>
                <Icon name="close" size={12} />
              </button>
            )}
          </div>
        )}

        {activeMode === 'clan' && hasClan ? (
          <div class="pick-list roster-list">
            {filteredClan.map((m) => {
              const displayName = resolveClanDisplayName(m, nameCache);
              return (
                <button
                  type="button"
                  key={m.steamId}
                  class={`pick ${m.isOnline ? '' : 'is-offline'}`}
                  onClick={() => onPick(m.steamId)}
                >
                  <span class={`pick-dot ${m.isOnline ? 'is-online' : 'is-offline'}`} aria-hidden="true" />
                  <span class="pick-name" title={displayName}>
                    {displayName}
                  </span>
                  {m.roleName && <span class={`pick-role ${m.rank <= 2 ? 'is-lead' : ''}`}>{m.roleName}</span>}
                  {m.grid && (
                    <span class="grid-tag">
                      <Icon name="mapPin" size={11} />
                      {m.grid}
                    </span>
                  )}
                  <Icon name="chevron" size={14} />
                </button>
              );
            })}
            {filteredClan.length === 0 && <p class="muted empty-text">没有匹配的战队成员</p>}
          </div>
        ) : hasTeam ? (
          <div class="pick-list roster-list">
            {filteredTeam.map((m) => (
              <button
                type="button"
                key={m.steamId}
                class={`pick ${m.isOnline ? '' : 'is-offline'}`}
                onClick={() => onPick(m.steamId)}
              >
                <span
                  class={`pick-dot ${!m.isOnline ? 'is-offline' : m.isAlive ? 'is-online' : 'is-down'}`}
                  aria-hidden="true"
                />
                <span class="pick-name" title={m.name}>
                  {m.name}
                </span>
                {m.isLeader && <span class="pick-role is-lead">队长</span>}
                <span class="grid-tag">
                  <Icon name="mapPin" size={11} />
                  {m.grid}
                </span>
                <Icon name="chevron" size={14} />
              </button>
            ))}
            {filteredTeam.length === 0 && <p class="muted empty-text">没有匹配的队伍成员</p>}
          </div>
        ) : (
          <div class="pl-roster-empty">
            <Icon name="users" size={20} />
            <p>{t('pl.rosterEmpty')}</p>
            {!rustplus.connected && onGoRustPlus && (
              <button type="button" class="btn btn-ghost btn-sm" onClick={onGoRustPlus}>
                <Icon name="link" size={13} />
                前往 Rust+
              </button>
            )}
          </div>
        )}
      </section>

      {/* 右栏：追踪玩家与状态异动监控 */}
      <section class="card tracker-card">
        <header class="card-head">
          <div class="roster-title-wrap">
            <h3 class="head-with-icon">
              <Icon name="crosshair" size={15} />
              {t('pl.trackTitle')}
            </h3>
            {tracked.length > 0 && <span class="roster-count mono-num">{tracked.length}</span>}
          </div>
          {tracked.length > 0 && (
            <button
              type="button"
              class="btn btn-ghost btn-xs"
              disabled={refreshingAll}
              onClick={onRefreshAll}
            >
              {refreshingAll ? <span class="spinner" /> : <Icon name="refresh" size={12} />}
              {t('pl.trackRefreshAll')}
            </button>
          )}
        </header>

        <form class="track-add-form" onSubmit={submitAddTrack}>
          <input
            type="text"
            class="track-input"
            value={addInput}
            placeholder={t('pl.trackAddPlaceholder')}
            onInput={(e) => setAddInput((e.target as HTMLInputElement).value)}
          />
          <div class="track-add-row">
            <input
              type="text"
              class="track-input track-note-input"
              value={addNote}
              maxLength={60}
              placeholder={t('pl.trackNotePlaceholder')}
              onInput={(e) => setAddNote((e.target as HTMLInputElement).value)}
            />
            <button type="submit" class="btn btn-primary btn-sm" disabled={adding || !addInput.trim()}>
              {adding ? <span class="spinner" /> : <Icon name="plus" size={13} />}
              {t('pl.trackAddBtn')}
            </button>
          </div>
        </form>

        {trackEvents.length > 0 && (
          <div class="track-alerts">
            <div class="track-alerts-head">
              <span class="head-with-icon">
                <Icon name="bell" size={12} />
                最近异动（{trackEvents.length}）
              </span>
              <button type="button" class="track-link-btn" onClick={onClearEvents}>
                清空
              </button>
            </div>
            <ul class="track-alert-list">
              {trackEvents.slice(0, 4).map((ev) => (
                <li key={ev.id} class={`track-alert-item is-${TRACK_EVENT_TONE[ev.kind]}`}>
                  <button type="button" class="track-alert-btn" onClick={() => onPick(ev.steamId)}>
                    <span class="track-alert-name">{ev.playerName}</span>
                    <span class="track-alert-msg">{ev.summary}</span>
                    <span class="track-alert-time">{formatRelativeTimeMs(ev.at)}</span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}

        {sortedTracked.length > 0 ? (
          <div class="pick-list tracker-list">
            {sortedTracked.map((item) => {
              const st = item.status ?? 'offline';
              const bans = (item.vacBans ?? 0) + (item.gameBans ?? 0);
              const renamed = (item.nameHistory?.length ?? 0) > 1;
              const isBusy = Boolean(refreshingIds[item.steamId]);
              const isEditing = editingNoteId === item.steamId;
              return (
                <div key={item.steamId} class={`track-item ${st === 'offline' ? 'is-offline' : ''}`}>
                  <div class="track-row">
                    <button
                      type="button"
                      class="track-main"
                      onClick={() => onPick(item.steamId)}
                      title={
                        renamed
                          ? `曾用名：${item.nameHistory.join(' / ')}`
                          : item.currentServer
                            ? `正在 ${item.currentServer}`
                            : item.steamId
                      }
                    >
                      <span class={`pick-dot is-${st}`} aria-hidden="true" />
                      <span class="track-info">
                        <span class="track-name-line">
                          <span class="pick-name">{item.name}</span>
                          {item.note && <span class="track-note-pill">{item.note}</span>}
                          {renamed && <span class="track-tag is-warn">改名</span>}
                          {bans > 0 && <span class="track-tag is-bad">封禁 {bans}</span>}
                        </span>
                        <span class="track-sub mono-num">
                          {STATUS_TEXT[st]}
                          {item.hoursPlayed ? ` · ${item.hoursPlayed.toLocaleString()}h` : ''}
                          {item.lastCheckedAt ? ` · ${formatRelativeTimeMs(item.lastCheckedAt)}` : ''}
                        </span>
                      </span>
                    </button>
                    <div class="track-actions">
                      <button
                        type="button"
                        class="icon-btn"
                        title="编辑备注"
                        onClick={() => {
                          if (isEditing) {
                            setEditingNoteId(null);
                          } else {
                            setEditingNoteId(item.steamId);
                            setEditingNoteVal(item.note);
                          }
                        }}
                      >
                        <Icon name="settings" size={13} />
                      </button>
                      <button
                        type="button"
                        class="icon-btn"
                        title="刷新该玩家状态"
                        disabled={isBusy}
                        onClick={() => onRefreshOne(item.steamId)}
                      >
                        {isBusy ? <span class="spinner" /> : <Icon name="refresh" size={13} />}
                      </button>
                      <button
                        type="button"
                        class="icon-btn is-danger"
                        title="取消追踪"
                        onClick={() => onRemoveTracked(item.steamId)}
                      >
                        <Icon name="trash" size={13} />
                      </button>
                    </div>
                  </div>
                  {isEditing && (
                    <form
                      class="track-note-editor"
                      onSubmit={(e) => {
                        e.preventDefault();
                        onUpdateNote(item.steamId, editingNoteVal);
                        setEditingNoteId(null);
                      }}
                    >
                      <input
                        type="text"
                        class="track-input"
                        value={editingNoteVal}
                        maxLength={60}
                        placeholder="输入备注，如 敌对队长 / 007"
                        onInput={(e) => setEditingNoteVal((e.target as HTMLInputElement).value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Escape') setEditingNoteId(null);
                        }}
                      />
                      <button type="submit" class="btn btn-primary btn-xs">
                        保存
                      </button>
                    </form>
                  )}
                </div>
              );
            })}
          </div>
        ) : (
          <p class="muted empty-text">{t('pl.trackEmpty')}</p>
        )}
      </section>
    </div>
  );
}

/* ---------------- 头像与资料卡 ---------------- */

function Avatar({
  seed,
  tag,
  url,
  size = 64,
  presence,
}: {
  seed: string;
  tag: string;
  url?: string;
  size?: number;
  presence?: 'in_game' | 'online' | 'offline';
}) {
  const [imgFailed, setImgFailed] = useState(false);
  const hue = [...seed].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 7);

  useEffect(() => {
    setImgFailed(false);
  }, [url]);

  const showImg = Boolean(url && !imgFailed);

  return (
    <span class="avatar-wrap" style={`width:${size}px;height:${size}px`}>
      {showImg ? (
        <img
          class="avatar avatar-img"
          src={url}
          alt=""
          width={size}
          height={size}
          style={`width:${size}px;height:${size}px`}
          onError={() => setImgFailed(true)}
        />
      ) : (
        <span
          class="avatar"
          aria-hidden="true"
          style={`width:${size}px;height:${size}px;font-size:${Math.round(size * 0.34)}px;--h:${hue}`}
        >
          {tag}
        </span>
      )}
      {presence && <span class={`avatar-dot is-${presence}`} aria-hidden="true" />}
    </span>
  );
}

type Flag = { tone: 'ok' | 'warn' | 'bad' | 'info'; text: string; icon?: IconName };

function buildFlags(p: PlayerStats): Flag[] {
  const flags: Flag[] = [];
  if (p.vacBans !== undefined || p.gameBans !== undefined) {
    const vac = p.vacBans ?? 0;
    const game = p.gameBans ?? 0;
    if (vac + game > 0) {
      const parts = [vac ? `VAC ${vac} 次` : '', game ? `游戏封禁 ${game} 次` : ''].filter(Boolean).join(' · ');
      flags.push({ tone: 'bad', text: `有封禁记录：${parts}${p.daysSinceLastBan != null ? ` · ${p.daysSinceLastBan} 天前` : ''}` });
    } else flags.push({ tone: 'ok', text: '无封禁记录', icon: 'shield' });
  }
  if (p.tradeBanState) flags.push({ tone: 'warn', text: `交易封禁：${p.tradeBanState}` });
  if (p.isLimitedAccount) flags.push({ tone: 'warn', text: '受限账号' });
  const age = accountAge(p.accountCreated);
  if (age) flags.push(age.months < 12 ? { tone: 'warn', text: `新账号 · ${age.label}`, icon: 'calendar' } : { tone: 'ok', text: `${age.label}老号`, icon: 'calendar' });
  if (p.profilePrivate) flags.push({ tone: 'warn', text: '资料私密', icon: 'lock' });
  else if (!p.statsUnavailable && ((p.headshotPct >= 55 && p.kills >= 200) || (p.kdRatio >= 6 && p.hoursPlayed < 1000)))
    flags.push({ tone: 'bad', text: '数据异常偏高' });
  if (p.hoursLast2Weeks !== undefined) flags.push({ tone: 'info', text: `近两周玩了 ${p.hoursLast2Weeks} 小时`, icon: 'clock' });
  return flags;
}

const FLAG_ICON = { ok: 'check', warn: 'alert', bad: 'alert', info: 'clock' } as const;
const STATUS_TEXT = { in_game: '游戏中', online: '在线', offline: '离线' } as const;
const EVENT_ICON: Record<string, IconName> = {
  cargo: 'compass',
  heli: 'radio',
  crate: 'lock',
  bradley: 'crosshair',
};

const DEFAULT_OPEN: Record<string, boolean> = {
  rustplus: true,
  account: false,
  combat: true,
  gather: true,
  build: false,
  survival: false,
  hunt: false,
  explore: false,
  social: false,
  other: false,
  servers: false,
};

function matchesField(f: DossierField, q: string): boolean {
  if (!q) return true;
  return (
    f.label.toLowerCase().includes(q) ||
    f.key.toLowerCase().includes(q) ||
    f.displayValue.toLowerCase().includes(q)
  );
}

function Profile({
  p,
  trackedItem,
  t,
  onCopy,
  onToggleTrack,
  onUpdateNote,
}: {
  p: PlayerStats;
  trackedItem?: TrackedPlayer;
  t: (key: I18nKey, vars?: Record<string, string | number>) => string;
  onCopy: (t: string, label: string) => void;
  onToggleTrack: (p: PlayerStats) => void;
  onUpdateNote: (steamId: string, note: string) => void;
}) {
  const [filterText, setFilterText] = useState('');
  const [editingProfileNote, setEditingProfileNote] = useState(false);
  const [profileNoteDraft, setProfileNoteDraft] = useState('');
  const [openMap, setOpenMap] = useState<Record<string, boolean>>(() => ({
    ...DEFAULT_OPEN,
    account: !p.rustStats && !p.gather,
  }));

  useEffect(() => {
    setFilterText('');
    setEditingProfileNote(false);
    setOpenMap({
      ...DEFAULT_OPEN,
      account: !p.rustStats && !p.gather,
    });
  }, [p.steamId]);

  const flags = buildFlags(p);
  const age = accountAge(p.accountCreated);
  const status = p.status ?? (p.rustplusLive?.isOnline ? 'in_game' : 'offline');
  const profileUrl = p.profileUrl ?? `https://steamcommunity.com/profiles/${p.steamId}`;
  const place = countryName(p.countryCode) || p.location;
  const rp = p.rustplusLive;
  const rs = p.rustStats;
  const q = filterText.trim().toLowerCase();

  const lifeText = rp
    ? rp.isAlive
      ? rp.spawnTime
        ? `存活 ${formatDurationMinutes(rp.spawnTime)}`
        : '存活中'
      : `${formatDurationMinutes(rp.deathTime) ?? '刚刚'}前倒地`
    : '';
  const wipeAgeHours = rp?.wipeTime ? Math.max(1, Math.floor((Date.now() / 1000 - rp.wipeTime) / 3600)) : undefined;

  const accountFields = useMemo<DossierField[]>(() => {
    const vac = p.vacBans ?? 0;
    const game = p.gameBans ?? 0;
    const items: DossierField[] = [
      { key: 'steamid', label: 'SteamID64', displayValue: p.steamId },
      { key: 'status', label: '当前状态', displayValue: STATUS_TEXT[status] },
      { key: 'location', label: '国家 / 地区', displayValue: place || '未公开' },
      { key: 'timecreated', label: '注册日期', displayValue: p.accountCreated || '未公开' },
      { key: 'account_age', label: '账号年限', displayValue: age ? age.label : '未知' },
      { key: 'last_seen', label: '最后上线', displayValue: p.lastSeen || '—' },
      { key: 'privacy', label: '资料可见性', displayValue: p.profilePrivate ? '私密' : '公开' },
      { key: 'vac_bans', label: 'VAC 封禁次数', displayValue: `${vac} 次` },
      { key: 'game_bans', label: '游戏封禁次数', displayValue: `${game} 次` },
      {
        key: 'last_ban',
        label: '最近封禁距今',
        displayValue: p.daysSinceLastBan != null ? `${p.daysSinceLastBan} 天前` : vac + game > 0 ? '有记录' : '无封禁',
      },
      { key: 'trade_ban', label: '交易封禁状态', displayValue: p.tradeBanState || '正常' },
      { key: 'limited_account', label: '受限账号状态', displayValue: p.isLimitedAccount ? '受限账号' : '正常账号' },
      {
        key: 'playtime_forever',
        label: 'Rust 总时长',
        displayValue: p.hoursPlayed > 0 ? `${p.hoursPlayed.toLocaleString()} 小时` : '未公开',
      },
      {
        key: 'playtime_2weeks',
        label: '近两周时长',
        displayValue: p.hoursLast2Weeks !== undefined ? `${p.hoursLast2Weeks} 小时` : '未公开',
      },
    ];
    if (rs) {
      items.push({ key: 'achievements', label: 'Steam 成就数量', displayValue: `${rs.achievementsCount} 项` });
    }
    if (p.currentServer) {
      items.push({ key: 'gameserverip', label: '当前游戏服务器', displayValue: p.currentServer });
    }
    if (p.wipeKills > 0 || !rs) {
      items.push({ key: 'wipe_kills', label: '本次开档击杀', displayValue: String(p.wipeKills) });
    }
    return items;
  }, [p, rs, status, place, age]);

  const rpFields = useMemo<DossierField[]>(() => {
    if (!rp) return [];
    const mapDisp = formatMapDisplay(rp.map, rp.mapSize);
    const clanText = rp.clanName
      ? `${rp.clanTag ? `[${rp.clanTag}] ` : ''}${rp.clanName}${rp.clanRole ? ` · ${rp.clanRole}` : ''}`
      : '未加入战队';
    return [
      { key: 'grid / coords', label: '位置与坐标', displayValue: rp.coords ? `${rp.grid} · (${rp.coords.x}, ${rp.coords.y})` : rp.grid },
      { key: 'alive / hp', label: '生存与血量', displayValue: rp.isAlive ? `${lifeText}${rp.hp != null ? ` · ${rp.hp} HP` : ''}` : lifeText },
      {
        key: 'teamRole',
        label: '队伍身份',
        displayValue: rp.teamCount
          ? `${rp.isLeader ? '队长' : '队员'} · 队内 ${rp.teamCount} 人`
          : rp.clanRole || '战队成员',
      },
      { key: 'clan', label: '战队信息', displayValue: clanText, exactTitle: clanText },
      { key: 'map / mapSize', label: '地图类型与尺寸', displayValue: mapDisp.text, exactTitle: mapDisp.title },
      { key: 'seed', label: '地图种子', displayValue: rp.seed != null ? String(rp.seed) : '—' },
      { key: 'wipeTime', label: '开档时间', displayValue: wipeAgeHours != null ? `已开档 ${wipeAgeHours} 小时` : '—' },
      { key: 'camerasEnabled', label: '监控 CCTV', displayValue: rp.camerasEnabled === undefined ? '未知' : rp.camerasEnabled ? '已开启' : '未开启' },
    ];
  }, [rp, lifeText, wipeAgeHours]);

  const classifiedBuckets = useMemo(() => {
    const map: Record<StatCategoryId, DossierField[]> = {
      combat: [],
      gather: [],
      build: [],
      survival: [],
      hunt: [],
      explore: [],
      social: [],
      other: [],
    };

    if (rs?.rawStats?.length) {
      for (const item of rs.rawStats) {
        const meta = STAT_META[item.key];
        const category: StatCategoryId = meta ? meta.category : 'other';
        const formatted = formatClassifiedValue(item.value, meta?.format || 'count');
        map[category].push({
          key: item.key,
          label: meta ? meta.label : item.key,
          displayValue: formatted.text,
          exactTitle: formatted.title,
        });
      }
      if (p.gather?.hqm !== undefined) {
        const hqmFmt = formatClassifiedValue(p.gather.hqm, 'count');
        map.gather.push({ key: 'gather_hqm', label: '高金矿石', displayValue: hqmFmt.text, exactTitle: hqmFmt.title });
      }
    } else if (!p.statsUnavailable) {
      const addMock = (category: StatCategoryId, key: string, label: string, val?: number) => {
        if (val === undefined) return;
        const formatted = formatClassifiedValue(val, 'count');
        map[category].push({ key, label, displayValue: formatted.text, exactTitle: formatted.title });
      };
      addMock('combat', 'kill_player', '击杀玩家', p.kills);
      addMock('combat', 'rocket_fired', '发射火箭弹', p.rocketsFired);
      addMock('combat', 'c4_thrown', '投掷 C4 炸药', p.c4Thrown);
      addMock('combat', 'wounded_assisted', '救起队友', p.revives);
      addMock('survival', 'deaths', '总死亡次数', p.deaths);
      addMock('survival', 'death_suicide', '主动自杀次数', p.suicides);
      if (p.gather) {
        addMock('gather', 'harvested_wood', '累计采集木头', p.gather.wood);
        addMock('gather', 'harvested_stones', '累计采集石头', p.gather.stone);
        addMock('gather', 'acquired_metal.ore', '获得金属矿石', p.gather.metal);
        addMock('gather', 'harvested_sulfur_ore', '采集硫磺矿', p.gather.sulfur);
        addMock('gather', 'harvested_hqm', '高金矿石', p.gather.hqm);
      }
    }
    return map;
  }, [rs, p]);

  const gatherSegments = useMemo(() => {
    if (!p.gather) return [];
    const segs = [
      { label: '金属矿', value: p.gather.metal, color: '#e8743b' },
      { label: '木头', value: p.gather.wood, color: '#6cc08b' },
      { label: '石头', value: p.gather.stone, color: '#7ea9e0' },
    ];
    if (p.gather.scrap) segs.push({ label: '废料', value: p.gather.scrap, color: '#e5b15a' });
    if (p.gather.lowGradeFuel) segs.push({ label: '低级燃料', value: p.gather.lowGradeFuel, color: '#e97366' });
    const clothLeather = (p.gather.cloth || 0) + (p.gather.leather || 0);
    if (clothLeather) segs.push({ label: '布与皮革', value: clothLeather, color: '#b3b0a8' });
    if (p.gather.sulfur) segs.push({ label: '硫磺矿', value: p.gather.sulfur, color: '#f29462' });
    return segs;
  }, [p.gather]);

  const gatherBars = useMemo(() => {
    if (!p.gather) return [];
    const items: Array<{ icon: IconName; label: string; value: number }> = [
      { icon: 'gem', label: '金属矿', value: p.gather.metal },
      { icon: 'tree', label: '木头', value: p.gather.wood },
      { icon: 'cube', label: '石头', value: p.gather.stone },
    ];
    if (p.gather.scrap !== undefined) items.push({ icon: 'spark', label: '废料', value: p.gather.scrap });
    if (p.gather.lowGradeFuel !== undefined) items.push({ icon: 'flame', label: '低级燃料', value: p.gather.lowGradeFuel });
    if (p.gather.cloth !== undefined) items.push({ icon: 'flag', label: '布', value: p.gather.cloth });
    if (p.gather.leather !== undefined) items.push({ icon: 'shield', label: '皮革', value: p.gather.leather });
    if (p.gather.sulfur > 0 || !rs) items.push({ icon: 'spark', label: '硫磺矿', value: p.gather.sulfur });
    if (p.gather.hqm !== undefined) items.push({ icon: 'trophy', label: '高金矿', value: p.gather.hqm });
    return items;
  }, [p.gather, rs]);

  const gatherLogMax = Math.max(1, ...gatherBars.map((g) => Math.log10(g.value + 1)));
  const arrowHitPct =
    rs && rs.combat.arrowsFired > 0
      ? Math.min(100, Math.round((rs.combat.arrowsHitPlayer / rs.combat.arrowsFired) * 1000) / 10)
      : undefined;
  const shotgunHitPct =
    rs && rs.combat.shotgunFired > 0
      ? Math.min(100, Math.round((rs.combat.shotgunHitPlayer / rs.combat.shotgunFired) * 1000) / 10)
      : undefined;

  const filteredAccount = useMemo(() => accountFields.filter((f) => matchesField(f, q)), [accountFields, q]);
  const filteredRp = useMemo(() => rpFields.filter((f) => matchesField(f, q)), [rpFields, q]);
  const filteredBuckets = useMemo(() => {
    const out = {} as Record<StatCategoryId, DossierField[]>;
    for (const c of CATEGORY_META) {
      out[c.id] = classifiedBuckets[c.id].filter((f) => matchesField(f, q));
    }
    return out;
  }, [classifiedBuckets, q]);

  const serverMatchCount = useMemo(() => {
    const srvs = (p.recentServers || []).filter((s) => !q || s.name.toLowerCase().includes(q));
    const names = (p.nameHistory || []).filter((n) => !q || n.toLowerCase().includes(q));
    return { srvs, names, total: srvs.length + names.length };
  }, [p.recentServers, p.nameHistory, q]);

  const totalReturnedCount =
    accountFields.length +
    rpFields.length +
    CATEGORY_META.reduce((acc, c) => acc + classifiedBuckets[c.id].length, 0) +
    (p.recentServers?.length || 0) +
    (p.nameHistory?.length || 0);

  const totalFilteredCount =
    filteredAccount.length +
    filteredRp.length +
    CATEGORY_META.reduce((acc, c) => acc + filteredBuckets[c.id].length, 0) +
    serverMatchCount.total;

  const isSectionOpen = (id: string) => (q ? true : Boolean(openMap[id]));
  const toggleSection = (id: string) => setOpenMap((prev) => ({ ...prev, [id]: !prev[id] }));
  const expandAll = () => {
    const next: Record<string, boolean> = {};
    for (const k of Object.keys(DEFAULT_OPEN)) next[k] = true;
    setOpenMap(next);
  };
  const collapseAll = () => {
    const next: Record<string, boolean> = {};
    for (const k of Object.keys(DEFAULT_OPEN)) next[k] = false;
    setOpenMap(next);
  };

  const categorySummary = (id: StatCategoryId): string => {
    switch (id) {
      case 'combat':
        return rs
          ? `击杀 ${compact(p.kills)} · 爆头占比 ${p.headshotPct.toFixed(1)}% · 火箭 ${rs.combat.rocketsFired}`
          : `击杀 ${compact(p.kills)} · 命中率 ${(p.accuracyPct ?? 0).toFixed(1)}%`;
      case 'gather':
        return p.gather
          ? `金属 ${compact(p.gather.metal)} · 木头 ${compact(p.gather.wood)} · 石头 ${compact(p.gather.stone)}${p.gather.scrap !== undefined ? ` · 废料 ${compact(p.gather.scrap)}` : ''}`
          : '';
      case 'build':
        return rs ? `建造 ${compact(rs.building.placedBlocks)} · 升级 ${compact(rs.building.upgradedBlocks)} · 布线 ${compact(rs.building.wiresConnected)}` : '';
      case 'survival':
        return rs ? `死亡 ${compact(rs.deaths.total)} · 倒地 ${compact(rs.combat.wounded)} · 治疗 ${compact(rs.combat.woundedHealed)}` : `死亡 ${compact(p.deaths)}`;
      case 'hunt':
        return rs ? `熊 ${rs.hunting.bear} · 野猪 ${rs.hunting.boar} · 狼 ${rs.hunting.wolf} · 鹿 ${rs.hunting.stag}` : '';
      case 'explore':
        return rs ? `骑马 ${rs.exploration.horseDistanceKm} km · 货船 ${rs.exploration.cargoshipVisits} 次 · 深海 ${rs.exploration.deepseaWaterKm} km` : '';
      case 'social':
        return rs ? `开领地柜 ${compact(rs.building.cupboardOpened)} · 语音 ${formatSecondsCompact(rs.exploration.speakingSec)} · 音符 ${compact(rs.exploration.instrumentNotes)}` : '';
      case 'other':
        return '其他指标';
    }
  };

  const showCharts = !p.profilePrivate && !p.statsUnavailable && !q;

  return (
    <div class="profile" key={p.steamId}>
      <section class="card hero art-card">
        <PlayerDossierArt />
        <div class="art-fg hero-fg">
          <Avatar seed={p.steamId} tag={p.avatarTag} url={p.avatarUrl} size={68} presence={status} />
          <div class="hero-main">
            <div class="hero-name">
              <h2>{p.name}</h2>
              {rp?.clanTag && (
                <span class="clan-pill">
                  <Icon name="badge" size={12} />
                  [{rp.clanTag}]
                </span>
              )}
              <span class={`presence is-${status}`}>
                <span class="dot" aria-hidden="true" />
                {STATUS_TEXT[status]}
              </span>
            </div>
            <div class="hero-meta">
              <button type="button" class="steamid" onClick={() => onCopy(p.steamId, ' SteamID')} title="点击复制">
                {p.steamId}
                <Icon name="copy" size={13} />
              </button>
              {place && (
                <span class="meta-item">
                  <Icon name="flag" size={12} />
                  {place}
                </span>
              )}
              {age && (
                <span class="meta-item">
                  <Icon name="calendar" size={12} />
                  注册 {age.label}
                </span>
              )}
              {status === 'offline' && (
                <span class="meta-item">
                  <Icon name="clock" size={12} />
                  最后上线 {p.lastSeen}
                </span>
              )}
            </div>
            {(rp?.serverName || (status === 'in_game' && p.currentServer)) && (
              <div class="hero-server">
                <Icon name="server" size={14} />
                正在 <b>{rp?.serverName || p.currentServer}</b>
              </div>
            )}
            {trackedItem && (
              <div class="hero-track-bar">
                {editingProfileNote ? (
                  <form
                    class="hero-note-form"
                    onSubmit={(e) => {
                      e.preventDefault();
                      onUpdateNote(p.steamId, profileNoteDraft);
                      setEditingProfileNote(false);
                    }}
                  >
                    <input
                      type="text"
                      class="track-input"
                      value={profileNoteDraft}
                      maxLength={60}
                      placeholder="填写追踪备注（如 敌对 / 007）"
                      onInput={(e) => setProfileNoteDraft((e.target as HTMLInputElement).value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Escape') setEditingProfileNote(false);
                      }}
                    />
                    <button type="submit" class="btn btn-primary btn-xs">
                      保存
                    </button>
                  </form>
                ) : (
                  <button
                    type="button"
                    class="hero-note-chip"
                    onClick={() => {
                      setProfileNoteDraft(trackedItem.note || '');
                      setEditingProfileNote(true);
                    }}
                  >
                    <Icon name="crosshair" size={12} />
                    {trackedItem.note ? `追踪备注：${trackedItem.note}` : '点击添加追踪备注'}
                  </button>
                )}
              </div>
            )}
          </div>
          <div class="hero-actions">
            <button
              type="button"
              class={`btn ${trackedItem ? 'btn-track-active' : 'btn-ghost'}`}
              onClick={() => onToggleTrack(p)}
            >
              <Icon name="crosshair" size={14} />
              {trackedItem ? t('pl.trackedBtn') : t('pl.trackBtn')}
            </button>
            <a class="btn btn-ghost" href={profileUrl} target="_blank" rel="noreferrer">
              Steam 主页
              <Icon name="external" size={14} />
            </a>
          </div>
        </div>
      </section>

      {flags.length > 0 && (
        <ul class="flags" aria-label="快速判断">
          {flags.map((f, i) => (
            <li key={f.text} class={`flag is-${f.tone}`} style={`--i:${i}`}>
              <Icon name={f.icon ?? FLAG_ICON[f.tone]} size={14} />
              {f.text}
            </li>
          ))}
        </ul>
      )}

      <div class="kpis">
        <Kpi
          icon="clock"
          label="Rust 时长"
          value={p.hoursPlayed > 0 ? p.hoursPlayed.toLocaleString() : '未公开'}
          unit={p.hoursPlayed > 0 ? '小时' : undefined}
          sub={p.hoursLast2Weeks !== undefined ? `近两周 ${p.hoursLast2Weeks} 小时` : undefined}
        />
        <Kpi
          icon="trophy"
          label="K/D"
          value={!p.statsUnavailable ? p.kdRatio.toFixed(2) : '—'}
          accent={!p.statsUnavailable}
          sub={!p.statsUnavailable ? `${compact(p.kills)} 杀 / ${compact(p.deaths)} 死` : '战绩未公开'}
        />
        <Kpi
          icon="target"
          label="爆头占比"
          value={!p.statsUnavailable ? p.headshotPct.toFixed(1) : '—'}
          unit={!p.statsUnavailable ? '%' : undefined}
          sub={p.accuracyPct !== undefined ? `玩家命中率 ${p.accuracyPct.toFixed(1)}%` : undefined}
        />
        {rs ? (
          <Kpi
            icon="trophy"
            label="Steam 成就"
            value={String(rs.achievementsCount)}
            unit="项"
            sub={`击杀科学家 ${compact(rs.combat.scientistsKilled)}`}
          />
        ) : (
          <Kpi
            icon="shield"
            label="封禁状态"
            value={(p.vacBans ?? 0) + (p.gameBans ?? 0) === 0 ? '无封禁' : '有封禁'}
            sub={age ? `注册 ${age.label}` : undefined}
          />
        )}
      </div>

      {/* 顶部双图可视化概览：六维雷达 + 射击精度环形仪表/弹道分布 */}
      {showCharts && (
        <div class="grid-2 viz-hero-grid">
          <PlayerRadarChart p={p} />
          <CombatGaugesPanel p={p} />
        </div>
      )}

      {/* 对方隐藏游戏详情 / 私密资料的双栏结构化说明 */}
      {(p.profilePrivate || p.statsUnavailable) && (
        <section class="card privacy-compare view-in">
          <header class="card-head">
            <h3 class="head-with-icon">
              <Icon name={p.profilePrivate ? 'lock' : 'info'} size={15} />
              {p.profilePrivate ? 'Steam 资料为私密' : '游戏详情未公开'}
            </h3>
            <span class="tag tag-warn">隐私限制</span>
          </header>
          <div class="grid-2">
            <div class="privacy-col">
              <span class="privacy-title is-ok">
                <Icon name="check" size={13} /> 可获取
              </span>
              <p>头像、昵称、SteamID64、在线状态、封禁记录、注册年限{rp ? '、Rust+ 位置与队伍' : ''}</p>
            </div>
            <div class="privacy-col">
              <span class="privacy-title is-warn">
                <Icon name="lock" size={13} /> 不可获取
              </span>
              <p>游戏时长、K/D、命中率、爆头率与生涯统计</p>
            </div>
          </div>
        </section>
      )}

      {/* 分类筛选与全部展开/折叠工具栏 */}
      <div class="dossier-toolbar">
        <div class="dossier-search">
          <Icon name="search" size={14} />
          <input
            type="text"
            placeholder="筛选字段，如 metal、rocket"
            value={filterText}
            onInput={(e) => setFilterText((e.target as HTMLInputElement).value)}
          />
          {filterText && (
            <button type="button" class="icon-btn" aria-label="清空筛选" onClick={() => setFilterText('')}>
              <Icon name="close" size={13} />
            </button>
          )}
        </div>
        <span class="dossier-total mono-num">
          {q ? `匹配 ${totalFilteredCount} 项` : `共 ${totalReturnedCount} 项数据`}
        </span>
        <div class="row-actions">
          <button type="button" class="btn btn-ghost btn-sm" onClick={expandAll}>
            全部展开
          </button>
          <button type="button" class="btn btn-ghost btn-sm" onClick={collapseAll}>
            全部折叠
          </button>
        </div>
      </div>

      {q && totalFilteredCount === 0 && (
        <div class="notice view-in">
          <Icon name="search" size={16} />
          <div>
            <b>没有找到包含「{filterText}」的字段</b>
            <p>可以清空筛选词恢复查看全部分类。</p>
          </div>
          <button type="button" class="btn btn-ghost" onClick={() => setFilterText('')}>
            清空筛选
          </button>
        </div>
      )}

      {/* 1. Rust+ 实时回传资料 */}
      {rp && (!q || filteredRp.length > 0) && (
        <CollapsibleSection
          id="rustplus"
          icon="rustplus"
          tone="ok"
          title="Rust+ 实时回传资料"
          summary={`${rp.grid} · ${lifeText} · ${rp.serverName}`}
          countLabel={`${filteredRp.length} 项`}
          open={isSectionOpen('rustplus')}
          onToggle={() => toggleSection('rustplus')}
        >
          <div class="dossier-grid">
            {filteredRp.map((item) => (
              <DossierCell key={item.key} field={item} />
            ))}
          </div>
          {!q && rp.activeEvents && rp.activeEvents.length > 0 && (
            <div class="rp-events">
              <span class="rp-events-label">
                <Icon name="activity" size={13} />
                地图动态
              </span>
              {rp.activeEvents.map((ev) => (
                <span key={`${ev.kind}-${ev.grid}`} class="rp-event-chip">
                  <Icon name={EVENT_ICON[ev.kind] ?? 'radio'} size={12} />
                  {ev.label} · <b>{ev.grid}</b>
                </span>
              ))}
            </div>
          )}
        </CollapsibleSection>
      )}

      {/* 2. 账号与封禁档案 */}
      {(!q || filteredAccount.length > 0) && (
        <CollapsibleSection
          id="account"
          icon="account"
          tone="cool"
          title="账号与封禁档案"
          summary={`${STATUS_TEXT[status]} · ${(p.vacBans ?? 0) + (p.gameBans ?? 0) === 0 ? '无封禁' : '有封禁'} · ${age ? `注册 ${age.label}` : '年份未知'}`}
          countLabel={`${filteredAccount.length} 项`}
          open={isSectionOpen('account')}
          onToggle={() => toggleSection('account')}
        >
          <div class="dossier-grid">
            {filteredAccount.map((item) => (
              <DossierCell key={item.key} field={item} />
            ))}
          </div>
        </CollapsibleSection>
      )}

      {/* 3~10. 所有 Rust 游戏统计分类 + 分区专属可视化图表 */}
      {CATEGORY_META.map((cat) => {
        const items = filteredBuckets[cat.id];
        if (items.length === 0) return null;
        return (
          <CollapsibleSection
            key={cat.id}
            id={cat.id}
            icon={cat.icon}
            tone={cat.tone}
            title={cat.title}
            summary={categorySummary(cat.id)}
            countLabel={`${items.length} 项`}
            open={isSectionOpen(cat.id)}
            onToggle={() => toggleSection(cat.id)}
          >
            {cat.id === 'combat' && !q && (p.accuracyPct !== undefined || rs) && (
              <div class="dossier-bars">
                {p.accuracyPct !== undefined && <Bar icon="target" label="玩家命中率" value={p.accuracyPct} text={`${p.accuracyPct.toFixed(1)}%`} />}
                {rs?.combat.overallAccuracyPct !== undefined && (
                  <Bar icon="activity" label="综合命中率" value={rs.combat.overallAccuracyPct} text={`${rs.combat.overallAccuracyPct.toFixed(1)}%`} />
                )}
                <Bar icon="flame" label="爆头占比" value={p.headshotPct} text={`${p.headshotPct.toFixed(1)}%`} tone={p.headshotPct >= 55 ? 'bad' : undefined} />
                {arrowHitPct !== undefined && <Bar icon="compass" label="弓箭命中率" value={arrowHitPct} text={`${arrowHitPct.toFixed(1)}%`} tone="muted" />}
                {shotgunHitPct !== undefined && <Bar icon="zap" label="霰弹命中率" value={shotgunHitPct} text={`${shotgunHitPct.toFixed(1)}%`} tone="muted" />}
              </div>
            )}

            {cat.id === 'gather' && !q && gatherSegments.length > 0 && (
              <div class="dossier-viz-stack">
                <StackedBar title="采集产出构成占比" segments={gatherSegments} />
                <div class="dossier-bars">
                  {gatherBars.map((g) => (
                    <Bar
                      key={g.label}
                      icon={g.icon}
                      label={g.label}
                      value={(Math.log10(g.value + 1) / gatherLogMax) * 100}
                      text={compact(g.value)}
                      tone="muted"
                    />
                  ))}
                </div>
              </div>
            )}

            {cat.id === 'build' && !q && rs && (
              <div class="dossier-viz-stack">
                <div class="dossier-bars">
                  <Bar
                    icon="zap"
                    label="建筑升级率"
                    value={rs.building.placedBlocks > 0 ? (rs.building.upgradedBlocks / rs.building.placedBlocks) * 100 : 0}
                    text={
                      rs.building.placedBlocks > 0
                        ? `${Math.min(100, (rs.building.upgradedBlocks / rs.building.placedBlocks) * 100).toFixed(1)}%`
                        : '0%'
                    }
                  />
                </div>
                <StackedBar
                  title="工业与电路连接分布"
                  segments={[
                    { label: '电路布线', value: rs.building.wiresConnected, color: '#e8743b' },
                    { label: '工业管道', value: rs.building.pipesConnected, color: '#7ea9e0' },
                    { label: '供水水管', value: rs.building.hosesConnected, color: '#6cc08b' },
                    { label: '罐头警报', value: rs.building.alarmsWired, color: '#e5b15a' },
                  ]}
                />
              </div>
            )}

            {cat.id === 'survival' && !q && rs && (
              <div class="grid-2 dossier-viz-2">
                <StackedBar
                  title="死亡原因分布"
                  segments={[
                    {
                      label: '玩家/NPC/未知',
                      value: Math.max(0, rs.deaths.total - rs.deaths.suicide - rs.deaths.fall - rs.deaths.selfInflicted - rs.deaths.entity),
                      color: '#e8743b',
                    },
                    { label: '主动自杀', value: rs.deaths.suicide, color: '#b3b0a8' },
                    { label: '实体/NPC', value: rs.deaths.entity, color: '#7ea9e0' },
                    { label: '摔落与自伤', value: rs.deaths.fall + rs.deaths.selfInflicted, color: '#e5b15a' },
                  ]}
                />
                <StackedBar
                  title="环境暴露时长分布"
                  segments={[
                    { label: '寒冷', value: rs.exploration.coldSec, color: '#7ea9e0', display: formatSecondsCompact(rs.exploration.coldSec) },
                    { label: '舒适', value: rs.exploration.comfortSec, color: '#6cc08b', display: formatSecondsCompact(rs.exploration.comfortSec) },
                    { label: '炎热', value: rs.exploration.hotSec, color: '#e5b15a', display: formatSecondsCompact(rs.exploration.hotSec) },
                    { label: '辐射', value: rs.exploration.radiationSec, color: '#e97366', display: formatSecondsCompact(rs.exploration.radiationSec) },
                  ]}
                />
              </div>
            )}

            {cat.id === 'hunt' && !q && rs && (
              <div class="dossier-viz-stack">
                <HuntingBarChart hunting={rs.hunting} />
              </div>
            )}

            {cat.id === 'social' && !q && rs && (
              <div class="dossier-viz-stack">
                <StackedBar
                  title="高频界面交互分布"
                  segments={[
                    { label: '打开背包', value: rs.building.inventoryOpened, color: '#e8743b' },
                    { label: '打开地图', value: rs.building.mapOpened, color: '#7ea9e0' },
                    { label: '打开领地柜', value: rs.building.cupboardOpened, color: '#6cc08b' },
                    { label: '打开制作', value: rs.building.craftingOpened, color: '#e5b15a' },
                  ]}
                />
              </div>
            )}

            <div class="dossier-grid">
              {items.map((item) => (
                <DossierCell key={item.key} field={item} />
              ))}
            </div>
          </CollapsibleSection>
        );
      })}

      {/* 11. 常玩服务器与曾用名 */}
      {(p.recentServers?.length || p.nameHistory?.length) && (!q || serverMatchCount.total > 0) && (
        <CollapsibleSection
          id="servers"
          icon="servers"
          tone="neutral"
          title="常玩服务器与曾用名"
          summary={`${p.recentServers?.length || 0} 个常玩服务器 · ${p.nameHistory?.length || 0} 个曾用名`}
          countLabel={`${serverMatchCount.total} 项`}
          open={isSectionOpen('servers')}
          onToggle={() => toggleSection('servers')}
        >
          <div class="grid-2">
            {serverMatchCount.srvs.length > 0 && (
              <div>
                <h4 class="dossier-subhead">最近常玩服务器</h4>
                <ul class="srv-list">
                  {serverMatchCount.srvs.map((s) => (
                    <li key={s.name}>
                      <span class="srv-name" title={s.name}>
                        <Icon name="globe" size={13} />
                        {s.name}
                      </span>
                      <span class="srv-meta">
                        {s.hours} 小时 · {s.lastPlayed}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {serverMatchCount.names.length > 0 && (
              <div>
                <h4 class="dossier-subhead">历史曾用名</h4>
                <div class="names">
                  {serverMatchCount.names.map((n, i) => (
                    <span key={n} class={`name-chip ${i === 0 ? 'is-current' : ''}`}>
                      {n}
                    </span>
                  ))}
                </div>
              </div>
            )}
          </div>
        </CollapsibleSection>
      )}
    </div>
  );
}

function CollapsibleSection({
  icon,
  tone = 'warm',
  title,
  summary,
  countLabel,
  open,
  onToggle,
  children,
}: {
  id: string;
  icon: DossierIconName;
  tone?: DossierIconTone;
  title: string;
  summary?: string;
  countLabel: string;
  open: boolean;
  onToggle: () => void;
  children: preact.ComponentChildren;
}) {
  return (
    <section class={`card dossier-section ${open ? 'is-open' : ''}`}>
      <button type="button" class="dossier-head" aria-expanded={open} onClick={onToggle}>
        <DossierIcon name={icon} tone={tone} />
        <span class="dossier-head-text">
          <b>{title}</b>
          {summary && <small class="dossier-summary">{summary}</small>}
        </span>
        <span class="dossier-count mono-num">{countLabel}</span>
        <Icon name="chevron" size={15} class="dossier-chevron" />
      </button>
      {open && <div class="dossier-body">{children}</div>}
    </section>
  );
}

function DossierCell({ field }: { field: DossierField }) {
  return (
    <div class="dossier-cell" title={field.exactTitle ? `${field.label} (${field.key}): ${field.exactTitle}` : `${field.label} (${field.key})`}>
      <div class="dossier-cell-left">
        <span class="dossier-cell-cn">{field.label}</span>
        <code class="dossier-cell-key">{field.key}</code>
      </div>
      <b class="mono-val">{field.displayValue}</b>
    </div>
  );
}

function Kpi({ icon, label, value, unit, sub, accent }: { icon: IconName; label: string; value: string; unit?: string; sub?: string; accent?: boolean }) {
  return (
    <div class={`kpi ${accent ? 'is-accent' : ''}`}>
      <span class="kpi-label kpi-head">
        <Icon name={icon} size={13} />
        {label}
      </span>
      <span class="kpi-value">
        {value}
        {unit && <small>{unit}</small>}
      </span>
      {sub && <span class="kpi-sub">{sub}</span>}
    </div>
  );
}

function Bar({ icon, label, value, text, tone }: { icon: IconName; label: string; value: number; text: string; tone?: 'bad' | 'muted' }) {
  return (
    <div class={`bar-row ${tone ? `is-${tone}` : ''}`}>
      <span class="bar-label bar-label-icon">
        <Icon name={icon} size={13} />
        {label}
      </span>
      <span class="bar-track">
        <span style={`--w:${Math.min(100, Math.max(2, value))}%`} />
      </span>
      <span class="bar-val">{text}</span>
    </div>
  );
}

function ProfileSkeleton() {
  return (
    <div class="profile" aria-busy="true" aria-label="正在查询">
      <div class="card hero">
        <span class="sk sk-avatar" />
        <div class="hero-main">
          <span class="sk" style="width:180px;height:22px" />
          <span class="sk" style="width:320px;height:14px;margin-top:10px" />
        </div>
      </div>
      <div class="kpis">
        {[0, 1, 2, 3].map((i) => (
          <div class="kpi" key={i}>
            <span class="sk" style="width:60px;height:12px" />
            <span class="sk" style="width:90px;height:26px;margin-top:10px" />
          </div>
        ))}
      </div>
    </div>
  );
}
