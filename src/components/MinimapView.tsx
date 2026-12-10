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
                      ? '待命中（进 Rust 前台自动浮现）'
                      : '已启用'
                  : '未开启'}
              </span>
            )}
            {minimap?.targetResolution && <span class="tag mono-num">{minimap.targetResolution}</span>}
          </h1>
          <p class="head-status">
            <span class={`dot ${cfg?.enabled ? 'is-on' : ''}`} aria-hidden="true" />
            原生分层透明置顶 · 零浏览器内核 · 全程鼠标穿透零封号 · 随游戏分辨率自适应缩放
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
                        ? '小地图已开启：切回 Rust 游戏画面即自动浮现（也可点「桌面预览」立即查看）'
                        : '小地图已开启（桌面预览中，按 F7 一键隐显）'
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
                    ? '已切为「桌面常驻预览」，现在即可在屏幕角落直接看到小地图效果'
                    : '已恢复「仅在 Rust 游戏前台显示」'
                )
              }
              title="开启后无需切回游戏即可直接在桌面角落实时预览小地图"
            >
              <Icon name="compass" size={14} />
              {cfg.onlyInGame ? '桌面预览' : '预览中'}
            </button>
            <button
              type="button"
              class="btn btn-ghost btn-sm"
              disabled={!connected || busy}
              onClick={() => void handleRefreshMap()}
              title="重新拉取当前服务器官方高清地形图"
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
            <b>尚未连接 Rust+ 服务器</b>
            <p>
              小地图的实时地形图、队友坐标与事件点位来自 Rust+ 官方数据通道。你可以先调好外观，再前往 Rust+ 页一键连接服务器。
            </p>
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
                <code>F7</code> 一键显示 / 隐藏
              </span>
              <span class="rp-mm-hk">
                <code>Alt + M</code> 切换人物跟随 / 全图总览
              </span>
              <span class="rp-mm-hk">
                <code>Alt + + / -</code> 游戏内缩放视野（最高 12.0x）
              </span>
              <span class="rp-mm-hk">
                <code>按住 G</code> 自动避让原版大地图
              </span>
            </div>
            <p class="muted" style="margin:0;font-size:12px">
              提示：Rust 请在显示设置中使用「无边框窗口」模式；如需在桌面直接调试效果，点右上角「桌面预览」即可实时查看。
            </p>
          </section>

          {/* 外观与缩放核心控制 */}
          <section class="card view-in">
            <header class="card-head">
              <div>
                <h3 class="head-with-icon">
                  <Icon name="compass" size={16} />
                  外观与视野调节
                </h3>
                <span class="muted">所有修改实时生效，无需重启游戏</span>
              </div>
              {connected && rustplus.serverName && (
                <span class="tag">{rustplus.serverName}</span>
              )}
            </header>

            <div class="rp-mm-grid">
              <div class="pref-block">
                <span class="pref-label">停靠位置（自动贴合游戏安全区）</span>
                <Segmented
                  size="sm"
                  label="小地图停靠角"
                  value={cfg.anchor}
                  onChange={(anchor: MinimapAnchor) => void patchMinimap({ anchor })}
                  options={ANCHOR_OPTS}
                />
              </div>

              <div class="pref-block">
                <span class="pref-label">外观形态 · 底图色调 & 视野</span>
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
                  自适应尺寸比例 <b class="mono-num">{cfg.sizePct}% 画面高度</b>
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
                  局部放大倍率 <b class="mono-num">{cfg.zoom.toFixed(1)}x</b> · 不透明度{' '}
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
                    title="跟随视野放大倍率（1.0x ~ 12.0x）"
                    onInput={(e) => void patchMinimap({ zoom: Number((e.target as HTMLInputElement).value) })}
                  />
                  <input
                    type="range"
                    class="mm-slider"
                    min={30}
                    max={100}
                    step={2}
                    value={cfg.opacity}
                    title="整体不透明度"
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
          </section>

          {/* 图层与智能避让 */}
          <section class="card view-in">
            <header class="card-head">
              <div>
                <h3 class="head-with-icon">
                  <Icon name="layers" size={16} />
                  显示图层与智能避让
                </h3>
                <span class="muted">按习惯自由开关网格、地标、事件和瞄准防遮挡</span>
              </div>
            </header>

            <div class="rp-mm-toggles">
              <label class="rp-mm-chip">
                <input
                  type="checkbox"
                  checked={cfg.onlyInGame}
                  onChange={(e) => void patchMinimap({ onlyInGame: (e.target as HTMLInputElement).checked })}
                />
                <span>仅在 Rust 游戏前台显示</span>
              </label>
              <label class="rp-mm-chip">
                <input
                  type="checkbox"
                  checked={cfg.showGrid}
                  onChange={(e) => void patchMinimap({ showGrid: (e.target as HTMLInputElement).checked })}
                />
                <span>原生网格线 & 坐标</span>
              </label>
              <label class="rp-mm-chip">
                <input
                  type="checkbox"
                  checked={cfg.showMonuments}
                  onChange={(e) => void patchMinimap({ showMonuments: (e.target as HTMLInputElement).checked })}
                />
                <span>中文资源点地标</span>
              </label>
              <label class="rp-mm-chip">
                <input
                  type="checkbox"
                  checked={cfg.showNames}
                  onChange={(e) => void patchMinimap({ showNames: (e.target as HTMLInputElement).checked })}
                />
                <span>队友 / 战队昵称</span>
              </label>
              <label class="rp-mm-chip">
                <input
                  type="checkbox"
                  checked={cfg.showEvents}
                  onChange={(e) => void patchMinimap({ showEvents: (e.target as HTMLInputElement).checked })}
                />
                <span>货船 / 武直 / 密码箱</span>
              </label>
              <label class="rp-mm-chip">
                <input
                  type="checkbox"
                  checked={cfg.showVending}
                  onChange={(e) => void patchMinimap({ showVending: (e.target as HTMLInputElement).checked })}
                />
                <span>售卖机绿点</span>
              </label>
              <label class="rp-mm-chip">
                <input
                  type="checkbox"
                  checked={cfg.showFooter}
                  onChange={(e) => void patchMinimap({ showFooter: (e.target as HTMLInputElement).checked })}
                />
                <span>底栏网格与时间</span>
              </label>
              <label class="rp-mm-chip">
                <input
                  type="checkbox"
                  checked={cfg.hideOnBigMap}
                  onChange={(e) => void patchMinimap({ hideOnBigMap: (e.target as HTMLInputElement).checked })}
                />
                <span>按 G 看大地图时自动隐藏</span>
              </label>
              <label class="rp-mm-chip">
                <input
                  type="checkbox"
                  checked={cfg.fadeOnCursor}
                  onChange={(e) => void patchMinimap({ fadeOnCursor: (e.target as HTMLInputElement).checked })}
                />
                <span>鼠标靠近自动淡化</span>
              </label>
              <label class="rp-mm-chip">
                <input
                  type="checkbox"
                  checked={cfg.fadeOnAds}
                  onChange={(e) => void patchMinimap({ fadeOnAds: (e.target as HTMLInputElement).checked })}
                />
                <span>右键开镜自动淡化</span>
              </label>
            </div>

            {minimap?.lastError && <p class="engine-off" style="margin:0;font-size:12px">{minimap.lastError}</p>}
          </section>
        </>
      )}
    </div>
  );
}
