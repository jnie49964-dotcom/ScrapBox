import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
  connectRustPlus,
  disconnectRustPlus,
  getRustGameStatus,
  getRustPlusArchive,
  getRustPushStatus,
  getVaultStatus,
  isDesktopApp,
  openCompanionLogin,
  refreshRustPlusState,
  removeSavedRustServer,
  retryRustPushListen,
  setRustAutoConnect,
  setRustPushMode,
  switchRustPlusServer,
  wakeRustPushListen,
} from '../api';
import { formatClock, isDaytime, minutesToSwitch } from '../format';
import type { I18nKey } from '../i18n';
import { loadSteamNameCache } from '../store';
import type {
  GameWatchStatus,
  PushListenStatus,
  RustPlusArchiveRecord,
  RustPlusState,
  SavedRustServer,
  Settings,
  VaultStatus,
} from '../types';
import { Icon } from './Icon';
import { PairCardArt, PairingBannerArt } from './RustArt';
import { Segmented } from './Segmented';

type Notify = (msg: string, kind?: 'info' | 'success' | 'warn') => void;

interface RustPlusViewProps {
  active?: boolean;
  settings: Settings;
  rustplus: RustPlusState;
  minimapEnabled?: boolean;
  t: (key: I18nKey, vars?: Record<string, string | number>) => string;
  onUpdateSettings: (patch: Partial<Settings>) => void;
  onRustPlusChange: (next: RustPlusState) => void;
  onLookupMember: (steamId: string) => void;
  onOpenMinimap?: () => void;
  onOpenRustPlusSettings?: () => void;
  onNotify: Notify;
}

const MODE_LABEL: Record<string, string> = {
  relay: 'Relay v2 中继',
  proxy: 'Facepunch 代理',
  direct: 'IP 直连',
};

function memberHue(name: string): number {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) % 360;
  return h;
}

function maskServerId(id?: string): string {
  if (!id) return 'Relay 配对';
  if (id.length <= 8) return `••••${id.slice(-4)}`;
  return `${id.slice(0, 4)}••••${id.slice(-4)}`;
}

function formatSavedAddress(srv: SavedRustServer): string {
  if (srv.host) return `${srv.host}${srv.port != null ? `:${srv.port}` : ''}`;
  return `ServerID ${maskServerId(srv.serverId)}`;
}

function formatLastConnected(ts?: number): string {
  if (!ts || !Number.isFinite(ts)) return '最近连接';
  const ms = ts > 1e12 ? ts : ts * 1000;
  const diffMin = Math.max(0, Math.floor((Date.now() - ms) / 60_000));
  if (diffMin < 1) return '刚刚';
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} 小时前`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 30) return `${diffDay} 天前`;
  const d = new Date(ms);
  return `${d.getMonth() + 1}-${String(d.getDate()).padStart(2, '0')}`;
}

function formatRelativeShort(tsMs: number): string {
  const sec = Math.max(0, Math.floor((Date.now() - tsMs) / 1000));
  if (sec < 45) return '刚刚';
  if (sec < 3600) return `${Math.floor(sec / 60)}m 前`;
  if (sec < 86400) return `${Math.floor(sec / 3600)}h 前`;
  return `${Math.floor(sec / 86400)}d 前`;
}

function formatWipeAge(wipeSec?: number): string | null {
  if (!wipeSec || !Number.isFinite(wipeSec) || wipeSec <= 0) return null;
  const hrs = Math.max(1, Math.floor((Date.now() / 1000 - wipeSec) / 3600));
  if (hrs >= 48) {
    const days = Math.floor(hrs / 24);
    const rem = hrs % 24;
    return rem > 0 ? `开档 ${days}天${rem}h` : `开档 ${days}天`;
  }
  return `开档 ${hrs}h`;
}

function getSkyPhase(rp: RustPlusState): 'day' | 'dusk' | 'night' {
  const t = rp.gameTime;
  const sr = rp.sunrise;
  const ss = rp.sunset;
  if (Math.abs(t - sr) <= 0.85 || Math.abs(t - ss) <= 0.95) return 'dusk';
  return isDaytime(rp) ? 'day' : 'night';
}

export function RustPlusView(props: RustPlusViewProps) {
  const { active = true, rustplus, minimapEnabled = false, t, onRustPlusChange, onOpenMinimap, onOpenRustPlusSettings, onNotify } = props;
  const [vault, setVault] = useState<VaultStatus | null>(null);
  const [gameStatus, setGameStatus] = useState<GameWatchStatus | null>(null);
  const [pushStatus, setPushStatus] = useState<PushListenStatus | null>(null);
  const [archiveFeed, setArchiveFeed] = useState<RustPlusArchiveRecord[]>([]);
  const [busy, setBusy] = useState(false);
  const [watchBusy, setWatchBusy] = useState(false);
  const [pushBusy, setPushBusy] = useState(false);
  const [switchKey, setSwitchKey] = useState<string | null>(null);
  const [removingKey, setRemovingKey] = useState<string | null>(null);
  const [showServersDrawer, setShowServersDrawer] = useState(false);
  const [showPair, setShowPair] = useState(false);
  const prevConnectedRef = useRef(rustplus.connected);
  const pushMutationSeqRef = useRef(0);

  // 从未连接变为已连接（如插件后台配对或进服自动重连）时自动收起配对卡片与切服抽屉
  useEffect(() => {
    if (!prevConnectedRef.current && rustplus.connected) {
      setShowPair(false);
      setShowServersDrawer(false);
    }
    prevConnectedRef.current = rustplus.connected;
  }, [rustplus.connected]);

  // 连接状态变化时同步刷新保险箱，以便及时展示刚归档进 savedServers 的服务器
  useEffect(() => {
    getVaultStatus().then(setVault).catch(() => {});
  }, [rustplus.connected]);

  // 仅在 Rust+ 页面处于当前标签页且窗口可见时轮询游戏侦测、原生配对监听与近期战局动态
  useEffect(() => {
    if (!active) return;
    let disposed = false;
    let tickCount = 0;
    const poll = (force = false) => {
      if (!force && document.hidden) return;
      tickCount += 1;
      getRustGameStatus()
        .then((next) => {
          if (!disposed) setGameStatus(next);
        })
        .catch(() => {});
      const pushSeq = pushMutationSeqRef.current;
      getRustPushStatus()
        .then((next) => {
          if (!disposed && pushSeq === pushMutationSeqRef.current) {
            setPushStatus(next);
          }
        })
        .catch(() => {});
      if (force || tickCount % 3 === 0) {
        getRustPlusArchive()
          .then((arc) => {
            if (!disposed) setArchiveFeed(arc.recent || []);
          })
          .catch(() => {});
      }
    };
    poll(true);
    const timer = window.setInterval(() => poll(false), 3000);
    const onVisibility = () => {
      if (!document.hidden) poll(true);
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      disposed = true;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [active]);

  // 监听桌面端内置登录窗口自动回传 Steam 凭证事件
  useEffect(() => {
    const onAuthCaptured = () => {
      const seq = ++pushMutationSeqRef.current;
      getVaultStatus().then(setVault).catch(() => {});
      getRustPushStatus()
        .then((next) => {
          if (seq === pushMutationSeqRef.current) setPushStatus(next);
        })
        .catch(() => {});
      onNotify('已获取 Steam 凭证，在游戏内点「配对」即可连接', 'success');
    };
    window.addEventListener('scrapbox:rustplus-auth-captured', onAuthCaptured);
    return () => window.removeEventListener('scrapbox:rustplus-auth-captured', onAuthCaptured);
  }, [onNotify]);

  const toggle = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const next = rustplus.connected ? await disconnectRustPlus() : await connectRustPlus();
      onRustPlusChange(next);
      onNotify(next.connected ? `已连接 ${next.serverName || 'Rust+'}` : '已断开 Rust+', next.connected ? 'success' : 'info');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '连接失败', 'warn');
    } finally {
      setBusy(false);
    }
  };

  const refreshNow = async () => {
    if (busy || !rustplus.connected) return;
    setBusy(true);
    try {
      const next = await refreshRustPlusState();
      onRustPlusChange(next);
      onNotify('已同步服务器最新状态', 'success');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '刷新失败', 'warn');
    } finally {
      setBusy(false);
    }
  };

  const handleToggleAutoConnect = async () => {
    if (!gameStatus || watchBusy) return;
    setWatchBusy(true);
    try {
      const next = await setRustAutoConnect(!gameStatus.autoConnectEnabled);
      setGameStatus(next);
      onNotify(next.autoConnectEnabled ? '已开启进老服自动重连' : '已关闭进老服自动重连', 'info');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '设置自动重连失败', 'warn');
    } finally {
      setWatchBusy(false);
    }
  };

  const handleRetryPushListen = async () => {
    if (pushBusy) return;
    const seq = ++pushMutationSeqRef.current;
    setPushBusy(true);
    try {
      const next = await retryRustPushListen();
      if (seq === pushMutationSeqRef.current) setPushStatus(next);
      onNotify('正在重新注册配对监听', 'info');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '重试监听失败', 'warn');
    } finally {
      setPushBusy(false);
    }
  };

  const handleWakePushListen = async () => {
    if (pushBusy) return;
    const seq = ++pushMutationSeqRef.current;
    setPushBusy(true);
    try {
      const next = await wakeRustPushListen();
      if (seq === pushMutationSeqRef.current) setPushStatus(next);
      onNotify('配对监听已开启，5 分钟内有效', 'success');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '唤醒配对监听失败', 'warn');
    } finally {
      setPushBusy(false);
    }
  };

  const handleSetPushMode = async (mode: 'auto' | 'cloud' | 'local') => {
    if (pushBusy) return;
    const seq = ++pushMutationSeqRef.current;
    setPushBusy(true);
    try {
      const next = await setRustPushMode(mode, props.settings.gatewayUrl);
      if (seq === pushMutationSeqRef.current) setPushStatus(next);
      onNotify(
        mode === 'cloud'
          ? '配对通道：云端'
          : mode === 'local'
            ? '配对通道：本机'
            : '配对通道：智能',
        'success'
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '切换配对模式失败', 'warn');
    } finally {
      setPushBusy(false);
    }
  };

  const handleSwitchServer = async (key: string, label?: string) => {
    if (busy || switchKey) return;
    setSwitchKey(key);
    try {
      const next = await switchRustPlusServer(key);
      onRustPlusChange(next);
      setShowPair(false);
      getVaultStatus().then(setVault).catch(() => {});
      onNotify(
        next.connected ? `已连接 ${next.serverName || label || 'Rust+'}` : '已发送切换连接请求',
        next.connected ? 'success' : 'info'
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '切换连接失败', 'warn');
    } finally {
      setSwitchKey(null);
    }
  };

  const handleRemoveSavedServer = async (srv: SavedRustServer) => {
    if (removingKey) return;
    setRemovingKey(srv.key);
    try {
      const servers = await removeSavedRustServer(srv.key);
      setVault((prev) => (prev ? { ...prev, savedServers: servers } : prev));
      getVaultStatus().then(setVault).catch(() => {});
      onNotify(`已移除记忆服务器 ${srv.name || '未命名'}`, 'info');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '移除记忆服务器失败', 'warn');
    } finally {
      setRemovingKey(null);
    }
  };

  const connected = rustplus.connected;
  const modeTag = rustplus.mode || vault?.connectionMode;
  const savedServers = vault?.savedServers ?? [];
  const lastPairedMs =
    typeof pushStatus?.lastPairedAt === 'number'
      ? pushStatus.lastPairedAt > 1e12
        ? pushStatus.lastPairedAt
        : pushStatus.lastPairedAt * 1000
      : 0;
  const recentPaired = lastPairedMs > 0 && Date.now() - lastPairedMs <= 5 * 60 * 1000;
  const showPushBar = Boolean(pushStatus && (!connected || showPair || pushStatus.status === 'error' || recentPaired));
  const skyPhase = getSkyPhase(rustplus);
  const wipeLabel = formatWipeAge(rustplus.wipeTime);

  // 判断当前侦测到的游戏服务器是否需要一键切换
  const inServer = Boolean(gameStatus?.rustRunning && gameStatus?.inServer);
  const matchedSaved = vault?.savedServers?.find((s) => s.key === gameStatus?.matchedServerKey);
  const alreadyConnectedToMatched =
    connected &&
    Boolean(gameStatus?.matchedServerKey) &&
    ((Boolean(gameStatus?.matchedServerName) && rustplus.serverName === gameStatus?.matchedServerName) ||
      (Boolean(matchedSaved?.name) && rustplus.serverName === matchedSaved?.name) ||
      (Boolean(vault?.host) && Boolean(gameStatus?.serverIp) && vault?.host === gameStatus?.serverIp));
  const needsMatchedSwitch = inServer && Boolean(gameStatus?.matchedServerKey) && !alreadyConnectedToMatched;

  const watchShortText = inServer
    ? needsMatchedSwitch
      ? `侦测到老服：${gameStatus?.matchedServerName || gameStatus?.serverName || gameStatus?.serverIp}`
      : `已接入游戏服：${gameStatus?.serverName || rustplus.serverName || gameStatus?.serverIp}`
    : gameStatus?.rustRunning
      ? 'Rust 已启动 · 大厅待命'
      : '游戏侦测待命';

  return (
    <div class="page page-scroll rp-page">
      {connected ? (
        /* ============ 已连接：主视觉指挥台横幅（融合服务器信息、控制与侦测状态） ============ */
        <section class={`rp-cmd-hero is-${skyPhase} view-in`}>
          <div class="rp-cmd-top">
            <div class="rp-cmd-title-col">
              <div class="rp-cmd-eyebrow">
                <span class="rp-live-dot" aria-hidden="true" />
                <span>RUST+ LIVE</span>
                {modeTag && <span class="rp-pill-subtle">{MODE_LABEL[modeTag] || modeTag}</span>}
                {rustplus.viaGateway && <span class="rp-pill-ok">云端加速</span>}
                {vault?.tokenExpiryState === 'warn' && <span class="tag tag-warn">AuthToken 即将过期</span>}
                {vault?.tokenExpiryState === 'expired' && <span class="tag tag-warn">AuthToken 已过期</span>}
              </div>
              <h1 class="rp-cmd-server" title={rustplus.serverName || t('rp.connected')}>
                {rustplus.serverName || t('rp.connected')}
              </h1>
            </div>

            <div class="rp-cmd-actions">
              {onOpenMinimap && (
                <button
                  type="button"
                  class={`btn btn-sm ${minimapEnabled ? 'btn-track-active' : 'btn-ghost'}`}
                  onClick={onOpenMinimap}
                  title="小地图设置 · F7"
                >
                  <Icon name="map" size={14} />
                  <span>小地图</span>
                  {minimapEnabled && <span class="rp-action-badge">ON</span>}
                </button>
              )}
              <button type="button" class="btn btn-ghost btn-sm" disabled={busy} onClick={refreshNow} title={t('rp.refresh')}>
                <Icon name="refresh" size={14} class={busy ? 'is-spin-icon' : ''} />
                <span>{t('rp.refresh')}</span>
              </button>
              <button
                type="button"
                class={`btn btn-sm ${showServersDrawer || showPair ? 'btn-track-active' : 'btn-ghost'}`}
                onClick={() => {
                  if (savedServers.length > 0) {
                    setShowServersDrawer((v) => !v);
                    if (showServersDrawer) setShowPair(false);
                  } else {
                    setShowPair((v) => !v);
                  }
                }}
              >
                <Icon name="swap" size={14} />
                <span>{t('rp.switchServer')}</span>
                {savedServers.length > 1 && <span class="rp-action-badge mono-num">{savedServers.length}</span>}
              </button>
              <button
                type="button"
                class="btn btn-ghost btn-sm rp-btn-disconnect"
                disabled={busy}
                onClick={toggle}
                title={t('rp.disconnect')}
              >
                {busy ? <span class="spinner" /> : <Icon name="close" size={14} />}
                <span>{t('rp.disconnect')}</span>
              </button>
            </div>
          </div>

          <div class="rp-cmd-meta">
            <div class="rp-cmd-facts">
              {rustplus.mapSize > 0 && (
                <span class="rp-fact-chip">
                  <Icon name="map" size={12} />
                  {rustplus.mapSize} m
                </span>
              )}
              {wipeLabel && (
                <span class="rp-fact-chip">
                  <Icon name="clock" size={12} />
                  {wipeLabel}
                </span>
              )}
              {rustplus.clanName && (
                <span class="rp-fact-chip is-accent">
                  <Icon name="shield" size={12} />
                  {rustplus.clanName}
                  {rustplus.clanMemberCount ? ` · ${rustplus.clanMemberCount}人` : ''}
                </span>
              )}
              {rustplus.seed != null && (
                <span class="rp-fact-chip mono-num">
                  <Icon name="hash" size={12} />
                  {rustplus.seed}
                </span>
              )}
            </div>

            {gameStatus && (
              <div class="rp-cmd-watch">
                <span class={`rp-watch-mini ${inServer ? 'is-live' : gameStatus.rustRunning ? 'is-lobby' : 'is-idle'}`}>
                  <span class="rp-watch-mini-dot" aria-hidden="true" />
                  <span>{watchShortText}</span>
                </span>
                {needsMatchedSwitch && (
                  <button
                    type="button"
                    class="btn btn-primary btn-xs"
                    disabled={Boolean(switchKey)}
                    onClick={() => {
                      if (gameStatus.matchedServerKey) {
                        void handleSwitchServer(gameStatus.matchedServerKey, gameStatus.matchedServerName);
                      }
                    }}
                  >
                    {switchKey ? <span class="spinner" /> : <Icon name="wifi" size={12} />}
                    一键切服
                  </button>
                )}
                <button
                  type="button"
                  role="switch"
                  aria-checked={gameStatus.autoConnectEnabled}
                  class={`rp-switch-pill rp-switch-compact ${gameStatus.autoConnectEnabled ? 'is-on' : ''}`}
                  disabled={watchBusy}
                  onClick={handleToggleAutoConnect}
                >
                  <span>进老服自动重连</span>
                  <span class="rp-switch-track" aria-hidden="true" />
                </button>
              </div>
            )}
          </div>
        </section>
      ) : (
        /* ============ 未连接：保留清晰页头与独立游戏侦测条 ============ */
        <>
          <header class="page-head">
            <div>
              <h1 class="head-with-icon">
                {t('rp.title')}
                {modeTag && <span class="tag">{MODE_LABEL[modeTag] || modeTag}</span>}
                {vault?.tokenExpiryState === 'warn' && <span class="tag tag-warn">AuthToken 即将过期</span>}
                {vault?.tokenExpiryState === 'expired' && <span class="tag tag-warn">AuthToken 已过期</span>}
              </h1>
              <p class="head-status">
                <span class="dot" aria-hidden="true" />
                {vault?.hasRustCredentials
                  ? t('rp.disconnectedSaved', { id: vault.maskedSteamId })
                  : t('rp.disconnectedEmpty')}
              </p>
            </div>
            <div class="row-actions">
              {onOpenMinimap && (
                <button
                  type="button"
                  class={`btn btn-sm ${minimapEnabled ? 'btn-track-active' : 'btn-ghost'}`}
                  onClick={onOpenMinimap}
                >
                  <Icon name="map" size={14} />
                  <span>小地图</span>
                </button>
              )}
              {vault?.hasRustCredentials && (
                <button type="button" class="btn btn-primary" disabled={busy} onClick={toggle}>
                  {busy ? (
                    <span class="spinner" />
                  ) : (
                    <>
                      <Icon name="wifi" size={15} />
                      {t('rp.connectServer')}
                    </>
                  )}
                </button>
              )}
            </div>
          </header>

          {gameStatus && (
            <GameWatchBar
              gameStatus={gameStatus}
              connected={connected}
              rustplus={rustplus}
              vault={vault}
              watchBusy={watchBusy}
              switching={Boolean(switchKey)}
              onToggleAutoConnect={handleToggleAutoConnect}
              onSwitchMatched={() => {
                if (gameStatus.matchedServerKey) {
                  void handleSwitchServer(gameStatus.matchedServerKey, gameStatus.matchedServerName);
                }
              }}
            />
          )}
        </>
      )}

      {showPushBar && pushStatus && (
        <PushListenBar
          pushStatus={pushStatus}
          busy={pushBusy}
          onRetry={handleRetryPushListen}
          onWake={handleWakePushListen}
          onModeChange={handleSetPushMode}
        />
      )}

      {rustplus.error && (
        <div class="notice notice-bad view-in" role="alert">
          <Icon name="alert" size={18} />
          <div>
            <b>Rust+ 连接异常</b>
            <p>{rustplus.error}</p>
          </div>
          {vault?.hasRustCredentials && (
            <button type="button" class="btn btn-ghost" disabled={busy} onClick={toggle}>
              重试连接
            </button>
          )}
        </div>
      )}

      {/* 已连接时：点击顶栏「换服务器」平滑展开多服记忆抽屉，不占首页视觉面积 */}
      {connected && showServersDrawer && (
        <SavedServersCard
          servers={savedServers}
          connected={connected}
          rustplus={rustplus}
          vault={vault}
          gameStatus={gameStatus}
          busy={busy}
          switchKey={switchKey}
          removingKey={removingKey}
          t={t}
          onSwitch={handleSwitchServer}
          onRemove={handleRemoveSavedServer}
          onOpenPairNew={() => setShowPair((v) => !v)}
          onCloseDrawer={() => {
            setShowServersDrawer(false);
            setShowPair(false);
          }}
        />
      )}

      {!connected && savedServers.length > 0 && (
        <SavedServersCard
          servers={savedServers}
          connected={connected}
          rustplus={rustplus}
          vault={vault}
          gameStatus={gameStatus}
          busy={busy}
          switchKey={switchKey}
          removingKey={removingKey}
          t={t}
          onSwitch={handleSwitchServer}
          onRemove={handleRemoveSavedServer}
        />
      )}

      {(!connected || showPair) && (
        <AutoConnectCard
          connected={connected}
          busy={busy}
          pushBusy={pushBusy}
          vault={vault}
          pushStatus={pushStatus}
          onConnect={() => void toggle()}
          onWakePush={() => void handleWakePushListen()}
          onOpenSettings={onOpenRustPlusSettings}
          onCancel={connected ? () => setShowPair(false) : undefined}
        />
      )}

      {connected && <Dashboard {...props} archiveFeed={archiveFeed} />}
    </div>
  );
}

/* ---------------- 实时游戏侦测条 ---------------- */

function GameWatchBar({
  gameStatus,
  connected,
  rustplus,
  vault,
  watchBusy,
  switching,
  onToggleAutoConnect,
  onSwitchMatched,
}: {
  gameStatus: GameWatchStatus;
  connected: boolean;
  rustplus: RustPlusState;
  vault: VaultStatus | null;
  watchBusy: boolean;
  switching: boolean;
  onToggleAutoConnect: () => void;
  onSwitchMatched: () => void;
}) {
  const inServer = gameStatus.rustRunning && gameStatus.inServer;
  const inLobby = gameStatus.rustRunning && !gameStatus.inServer;
  const stateCls = inServer ? 'is-live' : inLobby ? 'is-lobby' : 'is-idle';

  const matchedSaved = vault?.savedServers?.find((s) => s.key === gameStatus.matchedServerKey);
  const alreadyConnectedToMatched =
    connected &&
    Boolean(gameStatus.matchedServerKey) &&
    ((Boolean(gameStatus.matchedServerName) && rustplus.serverName === gameStatus.matchedServerName) ||
      (Boolean(matchedSaved?.name) && rustplus.serverName === matchedSaved?.name) ||
      (Boolean(vault?.host) && Boolean(gameStatus.serverIp) && vault?.host === gameStatus.serverIp));
  const needsMatchedSwitch = inServer && Boolean(gameStatus.matchedServerKey) && !alreadyConnectedToMatched;

  const addr = gameStatus.serverIp
    ? `${gameStatus.serverIp}${gameStatus.gamePort != null ? `:${gameStatus.gamePort}` : ''}`
    : gameStatus.serverName || '未知地址';

  const titleText = inServer
    ? gameStatus.serverName && gameStatus.serverIp
      ? `Rust 运行中 · ${gameStatus.serverName} (${addr})`
      : `Rust 运行中 · 当前服务器 ${addr}`
    : inLobby
      ? 'Rust 已启动 · 大厅'
      : '等待 Rust 启动';

  return (
    <section class={`rp-watch-bar ${stateCls} view-in`} aria-label="实时游戏服务器侦测">
      <div class="rp-watch-left">
        <span class={`rp-watch-dot ${stateCls}`} aria-hidden="true" />
        <div class="rp-watch-copy">
          <div class="rp-watch-title">{titleText}</div>
          {inServer && (
            <div class="rp-watch-sub">
              {gameStatus.matchedServerKey ? (
                needsMatchedSwitch ? (
                  <span>已匹配历史配对：{gameStatus.matchedServerName || matchedSaved?.name || '已记忆服务器'}</span>
                ) : (
                  <span>已匹配并接入：{gameStatus.matchedServerName || rustplus.serverName || '当前服务器'}</span>
                )
              ) : (
                <span>新服务器 · 在游戏内 Esc → Rust+ → 配对</span>
              )}
            </div>
          )}
        </div>
      </div>
      <div class="rp-watch-actions">
        {needsMatchedSwitch && (
          <button type="button" class="btn btn-primary btn-sm" disabled={switching} onClick={onSwitchMatched}>
            {switching ? <span class="spinner" /> : <Icon name="wifi" size={13} />}
            一键连接此服
          </button>
        )}
        <button
          type="button"
          role="switch"
          aria-checked={gameStatus.autoConnectEnabled}
          class={`rp-switch-pill ${gameStatus.autoConnectEnabled ? 'is-on' : ''}`}
          disabled={watchBusy}
          onClick={onToggleAutoConnect}
        >
          <span>进老服自动重连</span>
          <span class="rp-switch-track" aria-hidden="true" />
        </button>
      </div>
    </section>
  );
}

/* ---------------- 桌面端内置配对推送监听条 ---------------- */

function PushListenBar({
  pushStatus,
  busy,
  onRetry,
  onWake,
  onModeChange,
}: {
  pushStatus: PushListenStatus;
  busy: boolean;
  onRetry: () => void;
  onWake: () => void;
  onModeChange: (mode: 'auto' | 'cloud' | 'local') => void;
}) {
  const isListening = pushStatus.status === 'listening';
  const isRegistering = pushStatus.status === 'registering';
  const isStandby = pushStatus.status === 'standby';
  const isError = pushStatus.status === 'error';
  const stateCls = isListening ? 'is-live' : isRegistering ? 'is-lobby' : isError ? 'is-err' : 'is-idle';

  const transportTag =
    pushStatus.transport === 'cloud'
      ? '云端'
      : pushStatus.transport === 'local'
        ? '本机'
        : '';

  const titleText = isListening
    ? `配对监听中${transportTag ? ` · ${transportTag}` : ''}`
    : isRegistering
      ? '正在建立配对通道'
      : isStandby
        ? '配对监听已休眠'
        : isError
          ? '配对监听异常'
          : '登录 Steam 后开启配对监听';

  return (
    <section class={`rp-watch-bar ${stateCls} view-in`} aria-label="Rust+ 原生配对监听状态">
      <div class="rp-watch-left">
        <span class={`rp-watch-dot ${stateCls}`} aria-hidden="true" />
        <div class="rp-watch-copy">
          <div class="rp-watch-title">{titleText}</div>
          <div class="rp-watch-sub">
            <span>{pushStatus.detail}</span>
          </div>
        </div>
      </div>
      <div class="rp-watch-actions">
        <Segmented
          size="sm"
          label="配对通道"
          disabled={busy}
          value={pushStatus.mode || 'auto'}
          onChange={onModeChange}
          options={[
            { value: 'auto', label: '智能' },
            { value: 'cloud', label: '云端加速' },
            { value: 'local', label: '本机' },
          ]}
        />
        {isStandby && (
          <button type="button" class="btn btn-primary btn-sm" disabled={busy} onClick={onWake}>
            {busy ? <span class="spinner" /> : <Icon name="radio" size={13} />}
            开启配对监听
          </button>
        )}
        {(isError || isListening) && (
          <button type="button" class="btn btn-ghost btn-sm" disabled={busy} onClick={onRetry}>
            {busy ? <span class="spinner" /> : <Icon name="refresh" size={13} />}
            {isError ? '重试监听' : '刷新通道'}
          </button>
        )}
      </div>
    </section>
  );
}

/* ---------------- 已记忆服务器（多服一键切换） ---------------- */

function SavedServersCard({
  servers,
  connected,
  rustplus,
  vault,
  gameStatus,
  busy,
  switchKey,
  removingKey,
  t,
  onSwitch,
  onRemove,
  onOpenPairNew,
  onCloseDrawer,
}: {
  servers: SavedRustServer[];
  connected: boolean;
  rustplus: RustPlusState;
  vault: VaultStatus | null;
  gameStatus: GameWatchStatus | null;
  busy: boolean;
  switchKey: string | null;
  removingKey: string | null;
  t: (key: I18nKey, vars?: Record<string, string | number>) => string;
  onSwitch: (key: string, label?: string) => Promise<void>;
  onRemove: (srv: SavedRustServer) => Promise<void>;
  onOpenPairNew?: () => void;
  onCloseDrawer?: () => void;
}) {
  const isCurrentServer = (srv: SavedRustServer): boolean => {
    if (!connected) return false;
    if (srv.host && vault?.host) {
      return srv.host === vault.host && (!srv.port || !vault.port || srv.port === vault.port);
    }
    if (gameStatus?.inServer && gameStatus.matchedServerKey) {
      return gameStatus.matchedServerKey === srv.key;
    }
    return Boolean(rustplus.serverName && srv.name && rustplus.serverName === srv.name);
  };

  return (
    <section class="card rp-saved-card view-in">
      <header class="card-head">
        <div>
          <h3 class="head-with-icon">
            <Icon name="server" size={15} />
            {t('rp.savedTitle')}
          </h3>
          <span class="muted">{t('rp.savedSubtitle', { count: servers.length })}</span>
        </div>
        {(onOpenPairNew || onCloseDrawer) && (
          <div class="row-actions">
            {onOpenPairNew && (
              <button type="button" class="btn btn-primary btn-xs" onClick={onOpenPairNew}>
                <Icon name="plus" size={12} />
                配对新服务器
              </button>
            )}
            {onCloseDrawer && (
              <button type="button" class="icon-btn" aria-label="收起" onClick={onCloseDrawer}>
                <Icon name="close" size={14} />
              </button>
            )}
          </div>
        )}
      </header>
      <div class="rp-saved-grid">
        {servers.map((srv) => {
          const current = isCurrentServer(srv);
          const isSwitching = switchKey === srv.key;
          const isRemoving = removingKey === srv.key;
          return (
            <div key={srv.key} class={`rp-saved-item ${current ? 'is-active' : ''}`}>
              <div class="rp-saved-info">
                <span class="rp-saved-name" title={srv.name}>
                  {srv.name || '未命名服务器'}
                </span>
                <span class="rp-saved-meta">
                  <code>{formatSavedAddress(srv)}</code>
                  <span>·</span>
                  <span>{formatLastConnected(srv.lastConnectedAt)}</span>
                </span>
              </div>
              <div class="rp-saved-actions">
                {current ? (
                  <span class="tag tag-ok">{t('rp.current')}</span>
                ) : (
                  <button
                    type="button"
                    class="btn btn-ghost btn-sm"
                    disabled={busy || Boolean(switchKey)}
                    onClick={() => void onSwitch(srv.key, srv.name)}
                  >
                    {isSwitching ? <span class="spinner" /> : <Icon name="swap" size={13} />}
                    {t('rp.switchBtn')}
                  </button>
                )}
                <button
                  type="button"
                  class="icon-btn rp-saved-del"
                  title="移除记忆"
                  aria-label={`移除 ${srv.name || '服务器'}`}
                  disabled={Boolean(removingKey) || isSwitching}
                  onClick={() => void onRemove(srv)}
                >
                  {isRemoving ? <span class="spinner" /> : <Icon name="trash" size={14} />}
                </button>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}

/* ---------------- 已连接：Bento 战术指挥看板 ---------------- */

const FEED_BADGE: Record<string, { label: string; tone: 'bad' | 'ok' | 'warn' | 'info' }> = {
  death: { label: '死亡', tone: 'bad' },
  respawn: { label: '重生', tone: 'ok' },
  online: { label: '上线', tone: 'ok' },
  offline: { label: '离线', tone: 'info' },
  event: { label: '刷点', tone: 'warn' },
};

function Dashboard({
  rustplus,
  t,
  onLookupMember,
  archiveFeed,
}: RustPlusViewProps & { archiveFeed: RustPlusArchiveRecord[] }) {
  const day = isDaytime(rustplus);
  const phase = getSkyPhase(rustplus);
  const pct = (h: number) => `${Math.max(0, Math.min(100, (h / 24) * 100))}%`;
  const fill = Math.min(100, Math.round((rustplus.players / Math.max(1, rustplus.maxPlayers)) * 100));
  const onlineTeam = rustplus.members.filter((m) => m.isOnline).length;
  const clanMembers = rustplus.clanMembers ?? [];
  const hasClan = clanMembers.length > 0;
  const onlineClan = clanMembers.filter((m) => m.isOnline).length;
  const [rosterTab, setRosterTab] = useState<'team' | 'clan'>('team');
  const [nameCache] = useState<Record<string, string>>(() => loadSteamNameCache());

  useEffect(() => {
    if (!hasClan && rosterTab === 'clan') setRosterTab('team');
  }, [hasClan, rosterTab]);

  // 按在线优先、队长优先、存活优先排序
  const sortedMembers = useMemo(() => {
    return [...rustplus.members].sort((a, b) => {
      if (a.isOnline !== b.isOnline) return a.isOnline ? -1 : 1;
      if (a.isLeader !== b.isLeader) return a.isLeader ? -1 : 1;
      if (a.isAlive !== b.isAlive) return a.isAlive ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
  }, [rustplus.members]);

  // 提炼近期高价值战局动态（队友死亡、重生、上下线、地图事件）
  const tacticalFeed = useMemo(() => {
    return archiveFeed
      .filter((r) => r.kind === 'death' || r.kind === 'respawn' || r.kind === 'event' || r.kind === 'online' || r.kind === 'offline')
      .slice(0, 7);
  }, [archiveFeed]);

  const phaseLabel = phase === 'dusk' ? (day ? '黄昏 / 黎明' : '拂晓 / 入夜') : day ? '白天' : '黑夜';

  return (
    <div class="dash rp-bento view-in">
      {/* Row 1：60 / 40 非对称核心态势区 */}
      <div class="rp-bento-top">
        {/* 左主区：昼夜天穹时间轴（动态氛围微光 + 极简数字排版） */}
        <section class={`card rp-sky-card is-${phase}`}>
          <div class="rp-sky-head">
            <span class="rp-kicker">
              <Icon name="clock" size={13} />
              昼夜节律
            </span>
            <div class="rp-sky-badges">
              <span class="rp-sky-meta mono-num">一天 {Math.round(rustplus.dayLengthMinutes)} 分钟</span>
              <span class={`rp-phase-pill is-${phase}`}>
                <Icon name={day ? 'sun' : 'moon'} size={13} />
                {phaseLabel}
              </span>
            </div>
          </div>

          <div class="rp-sky-main">
            <div class="rp-sky-clock mono-num">{formatClock(rustplus.gameTime)}</div>
            <div class="rp-sky-sub">
              <p class="rp-sky-countdown">
                还有 <b>{minutesToSwitch(rustplus)}</b> 分钟{day ? '入夜' : '天亮'}
              </p>
              <div class="rp-sky-sun-row mono-num">
                <span>
                  <Icon name="sunrise" size={12} />
                  日出 {formatClock(rustplus.sunrise)}
                </span>
                <span class="rp-sep">·</span>
                <span>
                  <Icon name="moon" size={12} />
                  日落 {formatClock(rustplus.sunset)}
                </span>
              </div>
            </div>
          </div>

          <div class="rp-sky-bar-wrap">
            <div class="rp-sky-bar" aria-hidden="true">
              <span
                class="rp-sky-day-span"
                style={`left:${pct(rustplus.sunrise)};width:${pct(Math.max(1, rustplus.sunset - rustplus.sunrise))}`}
              />
              <span class={`rp-sky-orb is-${phase}`} style={`left:${pct(rustplus.gameTime)}`} />
            </div>
            <div class="rp-sky-ticks mono-num" aria-hidden="true">
              <span>00:00</span>
              <span>06:00</span>
              <span>12:00</span>
              <span>18:00</span>
              <span>24:00</span>
            </div>
          </div>
        </section>

        {/* 右副区：在线态势 + 实时地图事件（零杂乱背景纹理） */}
        <section class="card rp-status-card">
          <div class="rp-pop-block">
            <div class="rp-sky-head">
              <span class="rp-kicker">
                <Icon name="users" size={13} />
                服务器在线
              </span>
              <div class="rp-sky-badges">
                {rustplus.queued > 0 && <span class="tag tag-warn">{rustplus.queued} 人排队</span>}
                <span class="rp-sky-meta mono-num">{fill}%</span>
              </div>
            </div>

            <div class="rp-pop-num-row">
              <span class="rp-pop-big mono-num">{rustplus.players}</span>
              <span class="rp-pop-max mono-num">/ {rustplus.maxPlayers}</span>
            </div>

            <div class="rp-pop-meter" aria-hidden="true">
              <span style={`width:${fill}%`} />
            </div>
          </div>

          <div class="rp-events-block">
            <div class="rp-events-head">
              <span class="rp-kicker">
                <Icon name="activity" size={13} />
                地图实时动态
              </span>
              {rustplus.activeEvents && rustplus.activeEvents.length > 0 && (
                <span class="rp-event-count mono-num">{rustplus.activeEvents.length} 个刷点</span>
              )}
            </div>

            {rustplus.activeEvents && rustplus.activeEvents.length > 0 ? (
              <div class="rp-event-pills">
                {rustplus.activeEvents.map((ev, idx) => (
                  <span key={`${ev.kind}-${ev.grid}-${idx}`} class="rp-live-event">
                    <span class="rp-live-event-dot" aria-hidden="true" />
                    <span class="rp-live-event-label">{ev.label}</span>
                    <b class="mono-num">{ev.grid}</b>
                  </span>
                ))}
              </div>
            ) : (
              <p class="rp-events-calm">暂无地图事件</p>
            )}
          </div>
        </section>
      </div>

      {/* Row 2：无套娃队伍/战队名册 + 近期战局动态 */}
      <div class="rp-bento-main">
        <section class="card rp-roster-panel">
          <header class="card-head rp-roster-head">
            <div class="roster-title-wrap">
              <h3 class="head-with-icon">
                <Icon name={rosterTab === 'clan' ? 'shield' : 'users'} size={15} />
                {rosterTab === 'clan' ? rustplus.clanName || '战队' : t('rp.teamTitle')}
              </h3>
              <span class="roster-count mono-num">
                {rosterTab === 'clan'
                  ? `${onlineClan}/${clanMembers.length} 在线`
                  : `${onlineTeam}/${rustplus.members.length} 在线`}
              </span>
            </div>
            <div class="rp-roster-right">
              {hasClan && (
                <div class="seg roster-seg" role="tablist">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={rosterTab === 'team'}
                    class={`seg-item ${rosterTab === 'team' ? 'is-active' : ''}`}
                    onClick={() => setRosterTab('team')}
                  >
                    队伍 {rustplus.members.length}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={rosterTab === 'clan'}
                    class={`seg-item ${rosterTab === 'clan' ? 'is-active' : ''}`}
                    onClick={() => setRosterTab('clan')}
                  >
                    战队 {clanMembers.length}
                  </button>
                </div>
              )}
              <span class="muted rp-roster-hint">点击查资料</span>
            </div>
          </header>

          {rosterTab === 'team' ? (
            sortedMembers.length > 0 ? (
              <ul class="rp-clean-roster">
                {sortedMembers.map((m) => {
                  const state = !m.isOnline ? 'offline' : m.isAlive ? 'alive' : 'down';
                  return (
                    <li key={m.steamId}>
                      <button
                        type="button"
                        class={`rp-member-row is-${state}`}
                        onClick={() => onLookupMember(m.steamId)}
                      >
                        <span class={`rp-m-dot is-${state}`} aria-hidden="true" />
                        <span class="rp-m-name" title={m.name}>
                          {m.name}
                        </span>
                        {m.isLeader && (
                          <span class="rp-m-role">
                            <Icon name="crown" size={10} />
                            {t('rp.leader')}
                          </span>
                        )}
                        <span class="rp-m-right">
                          {state === 'alive' ? (
                            <span class="rp-m-hp" title={`HP ${m.hp}`}>
                              <span class="rp-m-hp-bar">
                                <span style={`width:${m.hp}%`} />
                              </span>
                              <span class="mono-num">{m.hp}</span>
                            </span>
                          ) : (
                            <span class={`rp-m-state is-${state}`}>
                              {state === 'down' ? t('rp.down') : t('rp.offline')}
                            </span>
                          )}
                          <span class="rp-m-grid mono-num">{m.grid}</span>
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p class="muted empty-text">{t('rp.teamEmptyDetail')}</p>
            )
          ) : (
            <ul class="rp-clean-roster rp-clean-roster-scroll">
              {clanMembers.map((cm) => {
                const displayName =
                  cm.name && !/^Steam #\d+$/i.test(cm.name) ? cm.name : nameCache[cm.steamId] || cm.name;
                return (
                  <li key={cm.steamId}>
                    <button
                      type="button"
                      class={`rp-member-row ${cm.isOnline ? 'is-alive' : 'is-offline'}`}
                      onClick={() => onLookupMember(cm.steamId)}
                    >
                      <span class={`rp-m-dot ${cm.isOnline ? 'is-alive' : 'is-offline'}`} aria-hidden="true" />
                      <span class="rp-m-name" title={displayName}>
                        {displayName}
                      </span>
                      {cm.roleName && (
                        <span class={`rp-m-role ${cm.rank <= 2 ? '' : 'is-muted'}`}>{cm.roleName}</span>
                      )}
                      <span class="rp-m-right">
                        <span class={`rp-m-state ${cm.isOnline ? 'is-alive' : 'is-offline'}`}>
                          {cm.isOnline ? '在线' : '离线'}
                        </span>
                        {cm.grid && <span class="rp-m-grid mono-num">{cm.grid}</span>}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        {/* 右侧：近期战局动态（联动 Rust+ 本地档案） */}
        <section class="card rp-feed-panel">
          <header class="card-head">
            <h3 class="head-with-icon">
              <Icon name="radio" size={15} />
              近期战局动态
            </h3>
            <span class="muted">自动归档</span>
          </header>

          {tacticalFeed.length > 0 ? (
            <ul class="rp-feed-list">
              {tacticalFeed.map((ev) => {
                const meta = FEED_BADGE[ev.kind] ?? { label: ev.kind, tone: 'info' as const };
                return (
                  <li key={ev.id} class="rp-feed-item">
                    <span class={`archive-kind-badge is-${meta.tone}`}>{meta.label}</span>
                    <div class="rp-feed-body">
                      <div class="rp-feed-top">
                        {ev.steamId && ev.playerName ? (
                          <button
                            type="button"
                            class="rp-feed-player"
                            onClick={() => onLookupMember(ev.steamId!)}
                          >
                            {ev.playerName}
                          </button>
                        ) : (
                          <span class="rp-feed-player">{ev.playerName || '服务器动态'}</span>
                        )}
                        {ev.grid && <span class="rp-m-grid mono-num">{ev.grid}</span>}
                        <span class="rp-feed-time mono-num">{formatRelativeShort(ev.timestampMs)}</span>
                      </div>
                      {ev.detail && <p class="rp-feed-detail">{ev.detail}</p>}
                    </div>
                  </li>
                );
              })}
            </ul>
          ) : (
            <div class="rp-feed-empty">
              <Icon name="activity" size={18} />
              <p>监听中</p>
              <small class="muted">队友动态与地图事件将显示在这里</small>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

/* ---------------- 自动连接引导（保留动画双步卡片，手动参数收纳进设置） ---------------- */

function AutoConnectCard({
  connected,
  busy,
  pushBusy,
  vault,
  pushStatus,
  onConnect,
  onWakePush,
  onOpenSettings,
  onCancel,
}: {
  connected: boolean;
  busy: boolean;
  pushBusy: boolean;
  vault: VaultStatus | null;
  pushStatus: PushListenStatus | null;
  onConnect: () => void;
  onWakePush: () => void;
  onOpenSettings?: () => void;
  onCancel?: () => void;
}) {
  const desktop = isDesktopApp();

  if (connected && onCancel) {
    return (
      <section class="card rp-pair-tip view-in">
        <div class="rp-pair-tip-copy">
          <Icon name="radio" size={16} />
          <span>在游戏内按 Esc → Rust+ → 点击「配对」即可接入新服务器</span>
        </div>
        <div class="row-actions">
          {onOpenSettings && (
            <button type="button" class="btn btn-ghost btn-sm" onClick={onOpenSettings}>
              手动填写
            </button>
          )}
          <button type="button" class="link-btn" onClick={onCancel}>
            收起
          </button>
        </div>
      </section>
    );
  }

  const pushTag =
    pushStatus?.status === 'listening'
      ? { cls: 'tag-ok', text: '监听中' }
      : pushStatus?.status === 'standby'
        ? { cls: '', text: '已休眠' }
        : { cls: '', text: '第 2 步' };

  return (
    <section class="pairing view-in">
      <div class="pair-intro">
        <span class="pair-icon">
          <img src="/rust-logo.png" alt="Rust" class="pair-rust-logo" draggable={false} />
        </span>
        <div class="pair-intro-copy">
          <h2>连接 Rust+</h2>
          <p>同步昼夜、队友与地图事件。凭据仅加密保存在本机。</p>
          <div class="pair-perks">
            <span>
              <Icon name="clock" size={12} /> 昼夜与人数
            </span>
            <span>
              <Icon name="mapPin" size={12} /> 队友位置
            </span>
            <span>
              <Icon name="translate" size={12} /> 发送译文
            </span>
          </div>
        </div>
        <PairingBannerArt />
      </div>

      <div class="pair-grid rp-step-grid">
        <div class="pair-card rp-step-card">
          <PairCardArt variant="browser" />
          <div class="pair-head">
            <span class="pair-badge-icon is-warm">
              <Icon name="globe" size={14} />
            </span>
            <h3>登录 Steam</h3>
            <span class={vault?.hasRustCredentials ? 'tag tag-ok' : 'badge'}>
              {vault?.hasRustCredentials ? '已保存' : '第 1 步'}
            </span>
          </div>
          <p>一次登录即可自动保存凭据，约 14 天有效。</p>
          <div class="row-actions">
            {vault?.hasRustCredentials ? (
              <>
                <button type="button" class="btn btn-primary" disabled={busy} onClick={onConnect}>
                  {busy ? <span class="spinner" /> : <Icon name="wifi" size={14} />}
                  立即连接
                </button>
                <button type="button" class="btn btn-ghost" disabled={busy} onClick={() => void openCompanionLogin()}>
                  <Icon name={desktop ? 'globe' : 'external'} size={14} />
                  重新登录
                </button>
              </>
            ) : (
              <button type="button" class="btn btn-primary" disabled={busy} onClick={() => void openCompanionLogin()}>
                <Icon name={desktop ? 'globe' : 'external'} size={14} />
                {desktop ? '登录 Steam' : '打开官方登录'}
              </button>
            )}
          </div>
        </div>

        <div class="pair-card rp-step-card">
          <PairCardArt variant="ingame" />
          <div class="pair-head">
            <span class="pair-badge-icon is-cool">
              <Icon name="radio" size={14} />
            </span>
            <h3>游戏内配对</h3>
            <span class={`tag ${pushTag.cls}`}>{pushTag.text}</span>
          </div>
          <p>
            进入服务器后按 <kbd>Esc</kbd> → <b>Rust+</b> → 点击「配对」，自动接入。
          </p>
          <div class="row-actions">
            {pushStatus?.status === 'standby' && (
              <button type="button" class="btn btn-primary btn-sm" disabled={pushBusy} onClick={onWakePush}>
                {pushBusy ? <span class="spinner" /> : <Icon name="radio" size={13} />}
                开启配对监听
              </button>
            )}
            {onOpenSettings && (
              <button type="button" class="btn btn-ghost" onClick={onOpenSettings}>
                手动填写 / 线路设置 ›
              </button>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
