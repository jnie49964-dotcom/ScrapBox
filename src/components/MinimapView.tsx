import { useCallback, useEffect, useState } from 'preact/hooks';
import { getMinimapStatus, refreshMinimapTerrain, saveMinimapConfig } from '../api';
import type {
  MinimapAnchor,
  MinimapConfig,
  MinimapShape,
  MinimapStatusSnapshot,
  MinimapStyle,
  RustPlusState,
  ToastItem,
} from '../types';
import { Icon } from './Icon';
import { Segmented } from './Segmented';

interface Props {
  active: boolean;
  rustplus: RustPlusState;
  onNotify: (msg: string, kind?: ToastItem['kind']) => void;
  onGoRustPlus: () => void;
  onMinimapEnabledChange?: (enabled: boolean) => void;
}

const ANCHOR_OPTS: Array<{ value: MinimapAnchor; label: string }> = [
  { value: 'top-right', label: '右上角' },
  { value: 'top-left', label: '左上角' },
  { value: 'bottom-right', label: '右下角' },
  { value: 'bottom-left', label: '左下角' },
];

const SHAPE_OPTS: Array<{ value: MinimapShape; label: string }> = [
  { value: 'circle', label: '无边框圆' },
  { value: 'square-fade', label: '羽化方形' },
  { value: 'rounded', label: '原版清晰方' },
];

const STYLE_OPTS: Array<{ value: MinimapStyle; label: string }> = [
  { value: 'native', label: 'Rust 原版原色' },
  { value: 'night', label: '夜间微暗' },
];

const ZOOM_PRESETS = [3.5, 5.5, 8.0, 10.0, 12.0] as const;

export function MinimapView({ active, rustplus, onNotify, onGoRustPlus, onMinimapEnabledChange }: Props) {
  const [minimap, setMinimap] = useState<MinimapStatusSnapshot | null>(null);
  const [busy, setBusy] = useState(false);

  const syncStatus = useCallback(() => {
    getMinimapStatus()
      .then((snap) => {
        setMinimap(snap);
        onMinimapEnabledChange?.(Boolean(snap.config.enabled));
      })
      .catch(() => {});
  }, [onMinimapEnabledChange]);

  useEffect(() => {
    syncStatus();
    if (!active) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) syncStatus();
    }, 1500);
    return () => window.clearInterval(timer);
  }, [active, syncStatus]);

  const patchMinimap = useCallback(
    async (patch: Partial<MinimapConfig>, toastText?: string) => {
      const base = minimap?.config;
      if (!base) return;
      const nextCfg: MinimapConfig = { ...base, ...patch };
      setMinimap((prev) => (prev ? { ...prev, config: nextCfg } : prev));
      if (typeof patch.enabled === 'boolean') {
        onMinimapEnabledChange?.(patch.enabled);
      }
      try {
        const snap = await saveMinimapConfig(nextCfg);
        setMinimap(snap);
        onMinimapEnabledChange?.(Boolean(snap.config.enabled));
        if (toastText) onNotify(toastText, 'success');
      } catch (err) {
        onNotify(err instanceof Error ? err.message : '更新小地图配置失败', 'warn');
        syncStatus();
      }
    },
    [minimap, onMinimapEnabledChange, onNotify, syncStatus]
  );

  const handleRefreshMap = useCallback(async () => {
    if (busy) return;
    setBusy(true);
    try {
      const snap = await refreshMinimapTerrain(true);
      setMinimap(snap);
      onNotify(
        snap.mapLoaded ? `已刷新高清地形图（${snap.monumentCount} 个资源点）` : '已请求刷新地图',
        'success'
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '刷新地图失败，请确认 Rust+ 已连接', 'warn');
    } finally {
      setBusy(false);
    }
  }, [busy, onNotify]);

  const cfg = minimap?.config;
  const connected = rustplus.connected;

  return (
    <div class="page page-scroll mm-page">
      <header class="page-head">
        <div>
          <h1 class="head-with-icon">
            <Icon name="map" size={20} />
            小地图
            {cfg && (
              <span class={`tag ${cfg.enabled ? 'tag-ok' : ''}`}>
                {cfg.enabled
                  ? minimap.overlayVisible
                    ? `运行中 · ${minimap.overlaySizePx}px`
                    : cfg.onlyInGame
                      ? '待命 · 进入游戏后显示'
                      : '已启用'
                  : '未开启'}
              </span>
            )}
            {minimap?.targetResolution && <span class="tag mono-num">{minimap.targetResolution}</span>}
          </h1>
          <p class="head-status">
            <span class={`dot ${cfg?.enabled ? 'is-on' : ''}`} aria-hidden="true" />
            置顶透明叠加 · 鼠标穿透 · 随分辨率缩放
          </p>
        </div>

        {cfg && (
          <div class="row-actions">
            <label class={`rp-switch-pill ${cfg.enabled ? 'is-on' : ''}`}>
              <input
                type="checkbox"
                hidden
                checked={cfg.enabled}
                onChange={(e) => {
                  const next = (e.target as HTMLInputElement).checked;
                  void patchMinimap(
                    { enabled: next },
                    next
                      ? cfg.onlyInGame
                        ? '小地图已开启，进入游戏后显示'
                        : '小地图已开启 · F7 显隐'
                      : '小地图已关闭'
                  );
                }}
              />
              <span class="rp-switch-track" aria-hidden="true" />
              <span>{cfg.enabled ? '已开启' : '开启小地图'}</span>
            </label>
            <button
              type="button"
              class={`btn btn-sm ${!cfg.onlyInGame && cfg.enabled ? 'btn-track-active' : 'btn-ghost'}`}
              onClick={() =>
                void patchMinimap(
                  { enabled: true, onlyInGame: !cfg.onlyInGame },
                  cfg.onlyInGame
                    ? '已开启桌面预览'
                    : '仅在游戏内显示'
                )
              }
              title="在桌面上预览小地图"
            >
              <Icon name="compass" size={14} />
              {cfg.onlyInGame ? '桌面预览' : '预览中'}
            </button>
            <button
              type="button"
              class="btn btn-ghost btn-sm"
              disabled={!connected || busy}
              onClick={() => void handleRefreshMap()}
              title="重新获取地形图"
            >
              <Icon name="refresh" size={14} class={busy ? 'is-spin-icon' : ''} />
              {minimap?.mapLoaded ? `更新地形 (${minimap.monumentCount}地标)` : '拉取地形图'}
            </button>
          </div>
        )}
      </header>

      {!connected && (
        <div class="notice notice-warn view-in" role="status">
          <Icon name="alert" size={18} />
          <div>
            <b>未连接 Rust+</b>
            <p>地形与队友位置来自 Rust+。可先调整外观。</p>
          </div>
          <button type="button" class="btn btn-primary btn-sm" onClick={onGoRustPlus}>
            前往 Rust+
          </button>
        </div>
      )}

      {cfg && (
        <>
          {/* 快捷热键条 */}
          <section class="card view-in">
            <div class="rp-mm-hotkeys">
              <span class="rp-mm-hk">
                <code>F7</code> 显隐
              </span>
              <span class="rp-mm-hk">
                <code>Alt+M</code> 跟随/全图
              </span>
              <span class="rp-mm-hk">
                <code>Alt+±</code> 缩放
              </span>
              <span class="rp-mm-hk">
                <code>按住 G</code> 避让
              </span>
              <span class="tag" style="margin-left:auto">需无边框窗口</span>
            </div>
          </section>

          {/* 外观、视野与图层折叠控制 */}
          <section class="card view-in">
            <header class="card-head">
              <h3 class="head-with-icon">
                <Icon name="compass" size={16} />
                外观与视野
              </h3>
              {connected && rustplus.serverName && (
                <span class="tag">{rustplus.serverName}</span>
              )}
            </header>

            <div class="rp-mm-grid">
              <div class="pref-block">
                <span class="pref-label">停靠位置</span>
                <Segmented
                  size="sm"
                  label="小地图停靠角"
                  value={cfg.anchor}
                  onChange={(anchor: MinimapAnchor) => void patchMinimap({ anchor })}
                  options={ANCHOR_OPTS}
                />
              </div>

              <div class="pref-block">
                <span class="pref-label">外观与视野</span>
                <div class="rp-mm-dual">
                  <Segmented
                    size="sm"
                    label="小地图形态"
                    value={cfg.shape}
                    onChange={(shape: MinimapShape) => void patchMinimap({ shape })}
                    options={SHAPE_OPTS}
                  />
                  <Segmented
                    size="sm"
                    label="底图色调"
                    value={cfg.mapStyle || 'native'}
                    onChange={(mapStyle: MinimapStyle) => void patchMinimap({ mapStyle })}
                    options={STYLE_OPTS}
                  />
                  <Segmented
                    size="sm"
                    label="视野模式"
                    value={cfg.followPlayer ? 'follow' : 'full'}
                    onChange={(v: 'follow' | 'full') => void patchMinimap({ followPlayer: v === 'follow' })}
                    options={[
                      { value: 'follow', label: '人物跟随' },
                      { value: 'full', label: '全图总览' },
                    ]}
                  />
                </div>
              </div>

              <div class="pref-block">
                <span class="pref-label">
                  尺寸比例 <b class="mono-num">{cfg.sizePct}% 画面高度</b>
                </span>
                <input
                  type="range"
                  class="mm-slider"
                  min={14}
                  max={34}
                  step={1}
                  value={cfg.sizePct}
                  onInput={(e) => void patchMinimap({ sizePct: Number((e.target as HTMLInputElement).value) })}
                />
              </div>

              <div class="pref-block">
                <span class="pref-label">
                  缩放与不透明度 <b class="mono-num">{cfg.zoom.toFixed(1)}x</b> ·{' '}
                  <b class="mono-num">{cfg.opacity}%</b>
                </span>
                <div class="rp-mm-sliders">
                  <input
                    type="range"
                    class="mm-slider"
                    min={1.0}
                    max={12.0}
                    step={0.1}
                    value={cfg.zoom}
                    title="缩放 1.0x–12.0x"
                    onInput={(e) => void patchMinimap({ zoom: Number((e.target as HTMLInputElement).value) })}
                  />
                  <input
                    type="range"
                    class="mm-slider"
                    min={30}
                    max={100}
                    step={2}
                    value={cfg.opacity}
                    title="不透明度"
                    onInput={(e) => void patchMinimap({ opacity: Number((e.target as HTMLInputElement).value) })}
                  />
                </div>
                <div class="mm-zoom-presets" aria-label="常用缩放倍率">
                  {ZOOM_PRESETS.map((z) => (
                    <button
                      key={z}
                      type="button"
                      class={`mm-preset-chip mono-num ${Math.abs(cfg.zoom - z) < 0.06 ? 'is-active' : ''}`}
                      onClick={() => void patchMinimap({ zoom: z })}
                    >
                      {z.toFixed(1)}x
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {(() => {
              const enabledLayerCount = [
                cfg.onlyInGame,
                cfg.showGrid,
                cfg.showMonuments,
                cfg.showNames,
                cfg.showEvents,
                cfg.showVending,
                cfg.showFooter,
                cfg.hideOnBigMap,
                cfg.fadeOnCursor,
                cfg.fadeOnAds,
              ].filter(Boolean).length;
              return (
                <details class="apple-disclosure">
                  <summary>
                    <Icon name="chevron" size={14} />
                    <span>图层</span>
                    <span class="apple-disclosure-meta">已开 {enabledLayerCount}/10</span>
                  </summary>
                  <div class="apple-disclosure-body">
                    <div class="rp-mm-toggles">
                      <label class="rp-mm-chip">
                        <input
                          type="checkbox"
                          checked={cfg.onlyInGame}
                          onChange={(e) => void patchMinimap({ onlyInGame: (e.target as HTMLInputElement).checked })}
                        />
                        <span>仅游戏内显示</span>
                      </label>
                      <label class="rp-mm-chip">
                        <input
                          type="checkbox"
                          checked={cfg.showGrid}
                          onChange={(e) => void patchMinimap({ showGrid: (e.target as HTMLInputElement).checked })}
                        />
                        <span>网格与坐标</span>
                      </label>
                      <label class="rp-mm-chip">
                        <input
                          type="checkbox"
                          checked={cfg.showMonuments}
                          onChange={(e) => void patchMinimap({ showMonuments: (e.target as HTMLInputElement).checked })}
                        />
                        <span>资源点</span>
                      </label>
                      <label class="rp-mm-chip">
                        <input
                          type="checkbox"
                          checked={cfg.showNames}
                          onChange={(e) => void patchMinimap({ showNames: (e.target as HTMLInputElement).checked })}
                        />
                        <span>昵称</span>
                      </label>
                      <label class="rp-mm-chip">
                        <input
                          type="checkbox"
                          checked={cfg.showEvents}
                          onChange={(e) => void patchMinimap({ showEvents: (e.target as HTMLInputElement).checked })}
                        />
                        <span>地图事件</span>
                      </label>
                      <label class="rp-mm-chip">
                        <input
                          type="checkbox"
                          checked={cfg.showVending}
                          onChange={(e) => void patchMinimap({ showVending: (e.target as HTMLInputElement).checked })}
                        />
                        <span>售卖机</span>
                      </label>
                      <label class="rp-mm-chip">
                        <input
                          type="checkbox"
                          checked={cfg.showFooter}
                          onChange={(e) => void patchMinimap({ showFooter: (e.target as HTMLInputElement).checked })}
                        />
                        <span>底栏</span>
                      </label>
                      <label class="rp-mm-chip">
                        <input
                          type="checkbox"
                          checked={cfg.hideOnBigMap}
                          onChange={(e) => void patchMinimap({ hideOnBigMap: (e.target as HTMLInputElement).checked })}
                        />
                        <span>按 G 隐藏</span>
                      </label>
                      <label class="rp-mm-chip">
                        <input
                          type="checkbox"
                          checked={cfg.fadeOnCursor}
                          onChange={(e) => void patchMinimap({ fadeOnCursor: (e.target as HTMLInputElement).checked })}
                        />
                        <span>靠近时淡化</span>
                      </label>
                      <label class="rp-mm-chip">
                        <input
                          type="checkbox"
                          checked={cfg.fadeOnAds}
                          onChange={(e) => void patchMinimap({ fadeOnAds: (e.target as HTMLInputElement).checked })}
                        />
                        <span>开镜时淡化</span>
                      </label>
                    </div>
                  </div>
                </details>
              );
            })()}

            {minimap?.lastError && <p class="engine-off" style="margin:8px 0 0;font-size:12px">{minimap.lastError}</p>}
          </section>
        </>
      )}
    </div>
  );
}
