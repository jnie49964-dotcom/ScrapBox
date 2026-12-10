//! 纯 Rust Win32 原生透明置顶小地图引擎（零额外 WebView 进程、全程鼠标穿透、不注入游戏零封号）
//!
//! 核心特性：
//! - 复用 Rust+ 官方 `getMap` 高清地形图 + 网格线 + 资源点地标，视觉贴近 Rust 原生大地图
//! - 队友（绿点/队长金环/战队青环）、阵亡红叉脉冲、自己方向箭头、货船/武直/CH47/密码箱/售卖机实时渲染
//! - 自动追踪 `RustClient.exe` 客户区矩形与分辨率/DPI，等比缩放贴合安全角，切出游戏或按 G 看大地图自动隐身
//! - 1.5s 高频位置通道 + 端侧 30FPS 平滑插值，静止自动休眠降频，CPU < 0.3%、内存 ~10MB

use crate::local_engine::resolve_default_data_dir;
#[cfg(windows)]
use crate::rustplus::{grid_ref, CachedRustMap};
use crate::rustplus::RustPlusManager;
use crate::MutexExt;
use serde::{Deserialize, Serialize};
#[cfg(windows)]
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
#[cfg(windows)]
use std::time::Instant;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

fn default_true() -> bool {
    true
}
fn default_anchor() -> String {
    "top-right".to_string()
}
fn default_shape() -> String {
    "circle".to_string()
}
fn default_map_style() -> String {
    "native".to_string()
}
fn default_size_pct() -> u8 {
    22
}
fn default_zoom() -> f32 {
    5.5
}
fn default_opacity() -> u8 {
    88
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MinimapConfig {
    #[serde(default)]
    pub enabled: bool,
    /// 仅在 RustClient.exe 处于前台时显示（关闭后可在桌面常驻预览）
    #[serde(default = "default_true")]
    pub only_in_game: bool,
    /// 屏幕停靠角: "top-right" | "top-left" | "bottom-right" | "bottom-left"
    #[serde(default = "default_anchor")]
    pub anchor: String,
    /// 外观形态: "circle" (无边框羽化圆) | "square-fade" (无边框羽化方) | "rounded" (原版清晰方框)
    #[serde(default = "default_shape")]
    pub shape: String,
    /// 底图色调: "native" (Rust 原版 G 地图原色) | "night" (夜间微暗)
    #[serde(default = "default_map_style")]
    pub map_style: String,
    /// true = 人物居中跟随放大雷达；false = 全图缩略总览
    #[serde(default = "default_true")]
    pub follow_player: bool,
    /// 小地图尺寸占游戏画面高度百分比 (14..=34)，自动适配 1080p/2K/4K/带鱼屏
    #[serde(default = "default_size_pct")]
    pub size_pct: u8,
    /// 放大倍率 (1.0..=12.0)
    #[serde(default = "default_zoom")]
    pub zoom: f32,
    /// 整体不透明度 (30..=100)
    #[serde(default = "default_opacity")]
    pub opacity: u8,
    #[serde(default = "default_true")]
    pub show_grid: bool,
    #[serde(default = "default_true")]
    pub show_monuments: bool,
    #[serde(default = "default_true")]
    pub show_names: bool,
    #[serde(default = "default_true")]
    pub show_events: bool,
    #[serde(default)]
    pub show_vending: bool,
    #[serde(default = "default_true")]
    pub show_footer: bool,
    /// 按住 G 看游戏大地图时自动瞬隐
    #[serde(default = "default_true")]
    pub hide_on_big_map: bool,
    /// 鼠标靠近小地图时自动淡化防遮挡
    #[serde(default = "default_true")]
    pub fade_on_cursor: bool,
    /// 右键开镜瞄准时自动淡化防遮挡
    #[serde(default)]
    pub fade_on_ads: bool,
}

impl Default for MinimapConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            only_in_game: true,
            anchor: default_anchor(),
            shape: default_shape(),
            map_style: default_map_style(),
            follow_player: true,
            size_pct: default_size_pct(),
            zoom: default_zoom(),
            opacity: default_opacity(),
            show_grid: true,
            show_monuments: true,
            show_names: true,
            show_events: true,
            show_vending: false,
            show_footer: true,
            hide_on_big_map: true,
            fade_on_cursor: true,
            fade_on_ads: false,
        }
    }
}

impl MinimapConfig {
    pub fn sanitize(mut self) -> Self {
        self.anchor = match self.anchor.trim().to_ascii_lowercase().as_str() {
            "top-left" | "top-right" | "bottom-left" | "bottom-right" => {
                self.anchor.trim().to_ascii_lowercase()
            }
            _ => default_anchor(),
        };
        self.shape = match self.shape.trim().to_ascii_lowercase().as_str() {
            "circle" => "circle".to_string(),
            "square-fade" => "square-fade".to_string(),
            "rounded" => "rounded".to_string(),
            _ => default_shape(),
        };
        self.map_style = match self.map_style.trim().to_ascii_lowercase().as_str() {
            "night" => "night".to_string(),
            _ => "native".to_string(),
        };
        self.size_pct = self.size_pct.clamp(14, 34);
        self.zoom = if self.zoom.is_finite() {
            (self.zoom.clamp(1.0, 12.0) * 10.0).round() / 10.0
        } else {
            default_zoom()
        };
        self.opacity = self.opacity.clamp(30, 100);
        self
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MinimapStatusSnapshot {
    pub config: MinimapConfig,
    pub overlay_visible: bool,
    pub game_foreground: bool,
    pub map_loaded: bool,
    pub map_width: u32,
    pub map_height: u32,
    pub monument_count: usize,
    pub target_resolution: String,
    pub overlay_size_px: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
}

struct MinimapShared {
    config: MinimapConfig,
    overlay_visible: bool,
    game_foreground: bool,
    map_loaded: bool,
    map_width: u32,
    map_height: u32,
    monument_count: usize,
    target_resolution: String,
    overlay_size_px: u32,
    last_error: Option<String>,
    config_rev: u64,
}

#[derive(Clone)]
pub struct MinimapManager {
    data_dir: PathBuf,
    config_file: PathBuf,
    rustplus: RustPlusManager,
    shared: Arc<Mutex<MinimapShared>>,
    stop_flag: Arc<AtomicBool>,
    fetch_in_flight: Arc<AtomicBool>,
}

impl MinimapManager {
    pub fn new(rustplus: RustPlusManager) -> Self {
        Self::with_data_dir(resolve_default_data_dir(), rustplus)
    }

    pub fn with_data_dir(data_dir: PathBuf, rustplus: RustPlusManager) -> Self {
        let config_file = data_dir.join("minimap.json");
        let loaded = fs::read_to_string(&config_file)
            .ok()
            .and_then(|raw| serde_json::from_str::<MinimapConfig>(&raw).ok())
            .map(MinimapConfig::sanitize)
            .unwrap_or_default();

        Self {
            data_dir,
            config_file,
            rustplus,
            shared: Arc::new(Mutex::new(MinimapShared {
                config: loaded,
                overlay_visible: false,
                game_foreground: false,
                map_loaded: false,
                map_width: 0,
                map_height: 0,
                monument_count: 0,
                target_resolution: String::new(),
                overlay_size_px: 0,
                last_error: None,
                config_rev: 1,
            })),
            stop_flag: Arc::new(AtomicBool::new(false)),
            fetch_in_flight: Arc::new(AtomicBool::new(false)),
        }
    }

    fn persist_config(&self, cfg: &MinimapConfig) {
        static TMP_SEQ: AtomicU64 = AtomicU64::new(1);
        let _ = fs::create_dir_all(&self.data_dir);
        let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis();
        let tmp = self.data_dir.join(format!("minimap.{ms}.{seq}.tmp"));
        if let Ok(json) = serde_json::to_string_pretty(cfg) {
            if fs::write(&tmp, json).is_ok() {
                if self.config_file.exists() {
                    let _ = fs::remove_file(&self.config_file);
                }
                if fs::rename(&tmp, &self.config_file).is_err() {
                    let _ = fs::remove_file(&tmp);
                }
            } else {
                let _ = fs::remove_file(&tmp);
            }
        }
    }

    pub fn get_config(&self) -> MinimapConfig {
        self.shared.lock_unpoison().config.clone()
    }

    pub fn update_config(&self, raw: MinimapConfig) -> MinimapStatusSnapshot {
        let clean = raw.sanitize();
        self.persist_config(&clean);
        {
            let mut st = self.shared.lock_unpoison();
            st.config = clean;
            st.config_rev = st.config_rev.wrapping_add(1);
        }
        self.get_status()
    }

    pub fn get_status(&self) -> MinimapStatusSnapshot {
        let st = self.shared.lock_unpoison();
        MinimapStatusSnapshot {
            config: st.config.clone(),
            overlay_visible: st.overlay_visible,
            game_foreground: st.game_foreground,
            map_loaded: st.map_loaded,
            map_width: st.map_width,
            map_height: st.map_height,
            monument_count: st.monument_count,
            target_resolution: st.target_resolution.clone(),
            overlay_size_px: st.overlay_size_px,
            last_error: st.last_error.clone(),
        }
    }

    pub async fn refresh_map(&self, force: bool) -> Result<MinimapStatusSnapshot, String> {
        let res = self.rustplus.fetch_map(force).await;
        match res {
            Ok(map) => {
                {
                    let mut st = self.shared.lock_unpoison();
                    st.map_loaded = true;
                    st.map_width = map.width;
                    st.map_height = map.height;
                    st.monument_count = map.monuments.len();
                    st.last_error = None;
                }
                Ok(self.get_status())
            }
            Err(err) => {
                self.shared.lock_unpoison().last_error = Some(err.clone());
                Err(err)
            }
        }
    }

    /// 启动后台地图预拉取任务与 Win32 原生透明小地图线程
    pub fn spawn_background(&self, rt: &tokio::runtime::Runtime) {
        // 1. 后台地图自动按需拉取器：已连接 Rust+ 且启用小地图但无地图缓存时自动拉一次
        let mgr_fetch = self.clone();
        rt.spawn(async move {
            let mut tick = tokio::time::interval(Duration::from_secs(3));
            let mut last_key = String::new();
            loop {
                tick.tick().await;
                if mgr_fetch.stop_flag.load(Ordering::Relaxed) {
                    break;
                }
                let enabled = mgr_fetch.shared.lock_unpoison().config.enabled;
                if !enabled {
                    mgr_fetch.rustplus.set_fast_team_poll(false);
                    continue;
                }
                let rp = mgr_fetch.rustplus.get_state();
                if !rp.connected {
                    mgr_fetch.rustplus.set_fast_team_poll(false);
                    continue;
                }
                let cur_key = format!("{}_{}_{}", rp.server_name, rp.map_size, rp.seed.unwrap_or(0));
                let has_cached = mgr_fetch.rustplus.get_cached_map().is_some();
                if (!has_cached || cur_key != last_key)
                    && !mgr_fetch.fetch_in_flight.swap(true, Ordering::SeqCst)
                {
                    let res = mgr_fetch.rustplus.fetch_map(false).await;
                    mgr_fetch.fetch_in_flight.store(false, Ordering::SeqCst);
                    match res {
                        Ok(map) => {
                            last_key = cur_key;
                            let mut st = mgr_fetch.shared.lock_unpoison();
                            st.map_loaded = true;
                            st.map_width = map.width;
                            st.map_height = map.height;
                            st.monument_count = map.monuments.len();
                            st.last_error = None;
                        }
                        Err(err) => {
                            mgr_fetch.shared.lock_unpoison().last_error = Some(err);
                        }
                    }
                }
            }
        });

        // 2. Windows 原生分层透明置顶小地图渲染线程
        #[cfg(windows)]
        {
            let mgr_ui = self.clone();
            let _ = std::thread::Builder::new()
                .name("scrapbox-minimap".to_string())
                .spawn(move || {
                    win_overlay::run_overlay_loop(mgr_ui);
                });
        }
    }

    pub fn shutdown(&self) {
        self.stop_flag.store(true, Ordering::SeqCst);
        self.rustplus.set_fast_team_poll(false);
    }
}

/// 将 Rust+ 地图资源点内部 token 严格对齐 Rust 官方简体中文地标名
#[cfg(any(windows, test))]
pub fn translate_monument_token(token: &str) -> Option<&'static str> {
    let low = token.trim().to_ascii_lowercase();
    if low.is_empty() || low.contains("train_tunnel") || low.contains("dungeon") {
        return None;
    }
    if low.contains("oil_rig_small") || low.contains("small_oil") {
        return Some("小油井");
    }
    if low.contains("large_oil") || low.contains("oil_rig") {
        return Some("大油井");
    }
    if low.contains("launchsite") || low.contains("launch_site") {
        return Some("火箭发射场");
    }
    if low.contains("mining_outpost") || low.contains("warehouse") {
        return Some("仓库");
    }
    if low.contains("outpost") || low.contains("compound") {
        return Some("前哨站");
    }
    if low.contains("bandit") {
        return Some("强盗营地");
    }
    if low.contains("airfield") {
        return Some("机场");
    }
    if low.contains("military_tunnel") || low.contains("mil_tunnel") {
        return Some("军事隧道");
    }
    if low.contains("missile_silo") || low.contains("nuclear_missile") {
        return Some("导弹发射井");
    }
    if low.contains("trainyard") || low.contains("train_yard") {
        return Some("列车站");
    }
    if low.contains("water_treatment") {
        return Some("污水处理厂");
    }
    if low.contains("powerplant") || low.contains("power_plant") {
        return Some("发电厂");
    }
    if low.contains("sphere_tank") || low.contains("dome") {
        return Some("大铁球");
    }
    if low.contains("excavator") {
        return Some("巨型挖掘机");
    }
    if low.contains("harbor") {
        return Some("港口");
    }
    if low.contains("ferry") {
        return Some("渡轮码头");
    }
    if low.contains("arctic") {
        return Some("极地科研中心");
    }
    if low.contains("desert_military") || low.contains("abandoned_military") || low.contains("abandonedmilitary") {
        return Some("废弃军事基地");
    }
    if low.contains("underwater_lab") {
        return Some("水下实验室");
    }
    if low.contains("jungle_ziggurat") || low.contains("ziggurat") {
        return Some("丛林金字塔");
    }
    if low.contains("apartment") {
        return Some("公寓社区");
    }
    if low.contains("junkyard") {
        return Some("垃圾场");
    }
    if low.contains("sewer") {
        return Some("污水管支流");
    }
    if low.contains("satellite") {
        return Some("卫星天线");
    }
    if low.contains("lighthouse") {
        return Some("灯塔");
    }
    if low.contains("fishing") {
        return Some("渔村");
    }
    if low.contains("stables_b") || low.contains("barn") {
        return Some("谷仓");
    }
    if low.contains("ranch") || low.contains("stables") {
        return Some("马场");
    }
    if low.contains("supermarket") {
        return Some("废弃超市");
    }
    if low.contains("gas_station") || low.contains("oxum") {
        return Some("加油站");
    }
    if low.contains("mining_outpost") || low.contains("warehouse") {
        return Some("仓库");
    }
    if low.contains("radtown") {
        return Some("辐射镇");
    }
    if low.contains("hqm_quarry") || low.contains("quarry_hqm") {
        return Some("高级金属矿场");
    }
    if low.contains("sulfur_quarry") || low.contains("quarry_sulfur") {
        return Some("硫磺矿场");
    }
    if low.contains("stone_quarry") || low.contains("quarry_stone") {
        return Some("采石场");
    }
    None
}

/// 将世界坐标 `(wx, wy)` 换算到 Rust+ `AppMap` 位图像素坐标 `(px, py)`
#[cfg(any(windows, test))]
pub fn world_to_map_px(
    wx: f32,
    wy: f32,
    map_size: f32,
    width: u32,
    height: u32,
    ocean_margin: i32,
) -> (f32, f32) {
    let ms = map_size.max(1.0);
    let om = ocean_margin.max(0) as f32;
    let inner_w = (width as f32 - om * 2.0).max(1.0);
    let inner_h = (height as f32 - om * 2.0).max(1.0);
    let px = om + (wx / ms) * inner_w;
    let py = (height as f32 - om) - (wy / ms) * inner_h;
    (px, py)
}

#[cfg(windows)]
mod win_overlay {
    use super::*;
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::{GetLastError, BOOL, HWND, LPARAM, LRESULT, POINT, RECT, SIZE, WPARAM};
    use windows_sys::Win32::Graphics::Gdi::{
        CreateCompatibleDC, CreateDIBSection, CreateFontW, DeleteDC, DeleteObject, GetDC,
        ReleaseDC, SelectObject, SetBkMode, SetTextColor, AC_SRC_ALPHA, AC_SRC_OVER,
        ANTIALIASED_QUALITY, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, BLENDFUNCTION,
        CLEARTYPE_QUALITY, CLIP_DEFAULT_PRECIS, DEFAULT_CHARSET, DEFAULT_PITCH, DIB_RGB_COLORS,
        DT_CALCRECT, DT_CENTER, DT_LEFT, DT_NOCLIP, DT_NOPREFIX, DT_SINGLELINE, DT_VCENTER,
        DrawTextW, FF_DONTCARE, FW_BOLD, FW_SEMIBOLD, HBITMAP, HDC, HFONT, OUT_DEFAULT_PRECIS,
        TRANSPARENT,
    };
    use windows_sys::Win32::UI::HiDpi::{
        SetThreadDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
    };
    use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows_sys::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        GetAsyncKeyState, VK_ADD, VK_F7, VK_MENU, VK_OEM_MINUS, VK_OEM_PLUS, VK_RBUTTON,
        VK_SUBTRACT,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetClientRect,
        GetCursorPos, GetForegroundWindow, GetWindowThreadProcessId, PeekMessageW,
        RegisterClassW, ShowWindow, SystemParametersInfoW, TranslateMessage, UpdateLayeredWindow,
        CS_HREDRAW, CS_VREDRAW, HWND_TOPMOST, MSG, PM_REMOVE, SPI_GETWORKAREA, SW_HIDE,
        SW_SHOWNOACTIVATE, ULW_ALPHA, WNDCLASSW, WS_EX_LAYERED, WS_EX_NOACTIVATE,
        WS_EX_TOOLWINDOW, WS_EX_TOPMOST, WS_EX_TRANSPARENT, WS_POPUP,
    };
    use windows_sys::Win32::Graphics::Gdi::ClientToScreen;

    fn to_wide_null(s: &str) -> Vec<u16> {
        OsStr::new(s).encode_wide().chain(std::iter::once(0)).collect()
    }

    unsafe extern "system" fn wnd_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        DefWindowProcW(hwnd, msg, wparam, lparam)
    }

    struct DecodedMap {
        cache_key: String,
        width: u32,
        height: u32,
        ocean_margin: i32,
        map_size: f32,
        /// 已过哑光战术滤镜的 RGB 像素 (3 bytes/px)
        rgb: Vec<u8>,
        monuments: Vec<(String, f32, f32)>,
    }

    impl DecodedMap {
        fn decode_from_cached(c: &CachedRustMap) -> Option<Self> {
            let mut dec = zune_jpeg::JpegDecoder::new(c.jpg_image.as_slice());
            let rgb = dec.decode().ok()?;
            let (w, h) = dec.dimensions()?;
            if w == 0 || h == 0 || rgb.len() < w * h * 3 {
                return None;
            }
            // 完整保留 Rust+ 官方原版地图色彩（100% 对齐游戏内按 G 画面），夜间微暗仅在渲染阶段按配置实时调节

            let mut monuments = Vec::new();
            for m in &c.monuments {
                if let Some(cn) = translate_monument_token(&m.token) {
                    monuments.push((cn.to_string(), m.x, m.y));
                }
            }

            Some(Self {
                cache_key: c.cache_key.clone(),
                width: w as u32,
                height: h as u32,
                ocean_margin: c.ocean_margin,
                map_size: (c.map_size.max(1000)) as f32,
                rgb,
                monuments,
            })
        }
    }

    struct TextRasterizer {
        hdc: HDC,
        bmp: HBITMAP,
        bits: *mut u32,
        w: i32,
        h: i32,
        font_sm: HFONT,
        font_md: HFONT,
    }

    impl TextRasterizer {
        unsafe fn new() -> Option<Self> {
            let w = 220;
            let h = 28;
            let hdc = CreateCompatibleDC(std::ptr::null_mut());
            if hdc.is_null() {
                return None;
            }
            let bmi = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: w,
                    biHeight: -h, // top-down
                    biPlanes: 1,
                    biBitCount: 32,
                    biCompression: BI_RGB,
                    biSizeImage: 0,
                    biXPelsPerMeter: 0,
                    biYPelsPerMeter: 0,
                    biClrUsed: 0,
                    biClrImportant: 0,
                },
                bmiColors: [std::mem::zeroed(); 1],
            };
            let mut ptr: *mut core::ffi::c_void = std::ptr::null_mut();
            let bmp = CreateDIBSection(hdc, &bmi, DIB_RGB_COLORS, &mut ptr, std::ptr::null_mut(), 0);
            if bmp.is_null() || ptr.is_null() {
                DeleteDC(hdc);
                return None;
            }
            SelectObject(hdc, bmp as _);
            SetBkMode(hdc, TRANSPARENT as i32);
            SetTextColor(hdc, 0x00FF_FFFF);

            let face = to_wide_null("Microsoft YaHei UI");
            let font_sm = CreateFontW(
                -11,
                0,
                0,
                0,
                FW_SEMIBOLD as i32,
                0,
                0,
                0,
                DEFAULT_CHARSET as u32,
                OUT_DEFAULT_PRECIS as u32,
                CLIP_DEFAULT_PRECIS as u32,
                ANTIALIASED_QUALITY as u32,
                (DEFAULT_PITCH | FF_DONTCARE) as u32,
                face.as_ptr(),
            );
            let font_md = CreateFontW(
                -12,
                0,
                0,
                0,
                FW_BOLD as i32,
                0,
                0,
                0,
                DEFAULT_CHARSET as u32,
                OUT_DEFAULT_PRECIS as u32,
                CLIP_DEFAULT_PRECIS as u32,
                CLEARTYPE_QUALITY as u32,
                (DEFAULT_PITCH | FF_DONTCARE) as u32,
                face.as_ptr(),
            );
            Some(Self {
                hdc,
                bmp,
                bits: ptr as *mut u32,
                w,
                h,
                font_sm,
                font_md,
            })
        }

        /// Rust 原版 G 地图深炭灰文字样式（如 Y29 网格码与原生中文地标，无生硬粗黑边，仅附极淡柔和提亮）
        #[allow(clippy::too_many_arguments)]
        unsafe fn draw_label_native_dark(
            &mut self,
            dst: &mut [u32],
            dst_w: i32,
            dst_h: i32,
            text: &str,
            cx: i32,
            cy: i32,
            center: bool,
            bold: bool,
            alpha_scale: f32,
        ) {
            if text.is_empty() || alpha_scale <= 0.02 {
                return;
            }
            SelectObject(self.hdc, (if bold { self.font_md } else { self.font_sm }) as _);
            let wide: Vec<u16> = OsStr::new(text).encode_wide().collect();
            let mut rc = RECT {
                left: 0,
                top: 0,
                right: self.w,
                bottom: self.h,
            };
            DrawTextW(
                self.hdc,
                wide.as_ptr(),
                wide.len() as i32,
                &mut rc,
                DT_CALCRECT | DT_SINGLELINE | DT_NOPREFIX,
            );
            let tw = (rc.right - rc.left).clamp(1, self.w);
            let th = (rc.bottom - rc.top).clamp(1, self.h);

            let slice = std::slice::from_raw_parts_mut(self.bits, (self.w * self.h) as usize);
            for y in 0..th {
                let row = (y * self.w) as usize;
                slice[row..row + tw as usize].fill(0);
            }

            let mut draw_rc = RECT {
                left: 0,
                top: 0,
                right: tw,
                bottom: th,
            };
            DrawTextW(
                self.hdc,
                wide.as_ptr(),
                wide.len() as i32,
                &mut draw_rc,
                DT_SINGLELINE | DT_NOPREFIX | DT_NOCLIP | DT_VCENTER | if center { DT_CENTER } else { DT_LEFT },
            );

            let ox = if center { cx - tw / 2 } else { cx };
            let oy = cy - th / 2;

            // 极淡暖灰微光护边，保证在深绿森林和白雪上都像 Rust 原版地图文字一样自然清晰
            if bold {
                for sy in 0..th {
                    let row = (sy * self.w) as usize;
                    for sx in 0..tw {
                        let px = slice[row + sx as usize];
                        let cov = ((px & 0xFF).max((px >> 8) & 0xFF).max((px >> 16) & 0xFF)) as u8;
                        if cov < 28 {
                            continue;
                        }
                        let ha = ((cov as f32 / 255.0) * 0.22 * alpha_scale).clamp(0.0, 1.0);
                        for (dx, dy) in [(-1, 0), (1, 0), (0, -1), (0, 1)] {
                            blend_px(dst, dst_w, dst_h, ox + sx + dx, oy + sy + dy, 214, 212, 198, ha);
                        }
                    }
                }
            }
            for sy in 0..th {
                let row = (sy * self.w) as usize;
                for sx in 0..tw {
                    let px = slice[row + sx as usize];
                    let cov = ((px & 0xFF).max((px >> 8) & 0xFF).max((px >> 16) & 0xFF)) as u8;
                    if cov < 14 {
                        continue;
                    }
                    let fa = ((cov as f32 / 255.0) * alpha_scale).clamp(0.0, 1.0);
                    blend_px(dst, dst_w, dst_h, ox + sx, oy + sy, 22, 24, 22, fa);
                }
            }
        }

        /// 将任意中文/英文/俄文标签以抗锯齿黑边投影合成到目标预乘 BGRA 画布
        #[allow(clippy::too_many_arguments)]
        unsafe fn draw_label(
            &mut self,
            dst: &mut [u32],
            dst_w: i32,
            dst_h: i32,
            text: &str,
            cx: i32,
            cy: i32,
            center: bool,
            bold: bool,
            rgb: (u8, u8, u8),
            alpha_scale: f32,
        ) {
            if text.is_empty() || alpha_scale <= 0.02 {
                return;
            }
            SelectObject(self.hdc, (if bold { self.font_md } else { self.font_sm }) as _);
            let wide: Vec<u16> = OsStr::new(text).encode_wide().collect();
            let mut rc = RECT {
                left: 0,
                top: 0,
                right: self.w,
                bottom: self.h,
            };
            DrawTextW(
                self.hdc,
                wide.as_ptr(),
                wide.len() as i32,
                &mut rc,
                DT_CALCRECT | DT_SINGLELINE | DT_NOPREFIX,
            );
            let tw = (rc.right - rc.left).clamp(1, self.w);
            let th = (rc.bottom - rc.top).clamp(1, self.h);

            // 清空局部区域
            let slice = std::slice::from_raw_parts_mut(self.bits, (self.w * self.h) as usize);
            for y in 0..th {
                let row = (y * self.w) as usize;
                slice[row..row + tw as usize].fill(0);
            }

            let mut draw_rc = RECT {
                left: 0,
                top: 0,
                right: tw,
                bottom: th,
            };
            DrawTextW(
                self.hdc,
                wide.as_ptr(),
                wide.len() as i32,
                &mut draw_rc,
                DT_SINGLELINE | DT_NOPREFIX | DT_NOCLIP | DT_VCENTER | if center { DT_CENTER } else { DT_LEFT },
            );

            let ox = if center { cx - tw / 2 } else { cx };
            let oy = cy - th / 2;

            // 先画柔和 1px 深色描边投影，确保亮暗地形上都极其清晰
            for sy in 0..th {
                let row = (sy * self.w) as usize;
                for sx in 0..tw {
                    let px = slice[row + sx as usize];
                    // 用 RGB 最大通道估算抗锯齿覆盖率
                    let cov = ((px & 0xFF).max((px >> 8) & 0xFF).max((px >> 16) & 0xFF)) as u8;
                    if cov < 24 {
                        continue;
                    }
                    let sa = ((cov as f32 / 255.0) * 0.85 * alpha_scale).clamp(0.0, 1.0);
                    for (dx, dy) in [(-1, 0), (1, 0), (0, -1), (0, 1), (1, 1)] {
                        blend_px(dst, dst_w, dst_h, ox + sx + dx, oy + sy + dy, 8, 9, 10, sa);
                    }
                }
            }
            // 再画清晰前景字色
            for sy in 0..th {
                let row = (sy * self.w) as usize;
                for sx in 0..tw {
                    let px = slice[row + sx as usize];
                    let cov = ((px & 0xFF).max((px >> 8) & 0xFF).max((px >> 16) & 0xFF)) as u8;
                    if cov < 14 {
                        continue;
                    }
                    let fa = ((cov as f32 / 255.0) * alpha_scale).clamp(0.0, 1.0);
                    blend_px(dst, dst_w, dst_h, ox + sx, oy + sy, rgb.0, rgb.1, rgb.2, fa);
                }
            }
        }
    }

    impl Drop for TextRasterizer {
        fn drop(&mut self) {
            unsafe {
                DeleteObject(self.font_sm as _);
                DeleteObject(self.font_md as _);
                DeleteObject(self.bmp as _);
                DeleteDC(self.hdc);
            }
        }
    }

    struct SurfaceBuffer {
        hdc: HDC,
        bmp: HBITMAP,
        bits: *mut u32,
        size: i32,
    }

    impl SurfaceBuffer {
        unsafe fn new(size: i32) -> Option<Self> {
            let hdc = CreateCompatibleDC(std::ptr::null_mut());
            if hdc.is_null() {
                return None;
            }
            let bmi = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: size,
                    biHeight: -size, // top-down BGRA
                    biPlanes: 1,
                    biBitCount: 32,
                    biCompression: BI_RGB,
                    biSizeImage: 0,
                    biXPelsPerMeter: 0,
                    biYPelsPerMeter: 0,
                    biClrUsed: 0,
                    biClrImportant: 0,
                },
                bmiColors: [std::mem::zeroed(); 1],
            };
            let mut ptr: *mut core::ffi::c_void = std::ptr::null_mut();
            let bmp = CreateDIBSection(hdc, &bmi, DIB_RGB_COLORS, &mut ptr, std::ptr::null_mut(), 0);
            if bmp.is_null() || ptr.is_null() {
                DeleteDC(hdc);
                return None;
            }
            SelectObject(hdc, bmp as _);
            Some(Self {
                hdc,
                bmp,
                bits: ptr as *mut u32,
                size,
            })
        }

        unsafe fn pixels_mut(&mut self) -> &mut [u32] {
            std::slice::from_raw_parts_mut(self.bits, (self.size * self.size) as usize)
        }
    }

    impl Drop for SurfaceBuffer {
        fn drop(&mut self) {
            unsafe {
                DeleteObject(self.bmp as _);
                DeleteDC(self.hdc);
            }
        }
    }

    #[inline]
    fn pack_premul(r: u8, g: u8, b: u8, a: u8) -> u32 {
        let af = a as u32;
        let pr = ((r as u32 * af + 127) / 255) & 0xFF;
        let pg = ((g as u32 * af + 127) / 255) & 0xFF;
        let pb = ((b as u32 * af + 127) / 255) & 0xFF;
        (af << 24) | (pr << 16) | (pg << 8) | pb
    }

    #[inline]
    fn blend_px(buf: &mut [u32], w: i32, h: i32, x: i32, y: i32, r: u8, g: u8, b: u8, alpha: f32) {
        if x < 0 || y < 0 || x >= w || y >= h || alpha <= 0.004 {
            return;
        }
        let idx = (y * w + x) as usize;
        let dst = buf[idx];
        let da = ((dst >> 24) & 0xFF) as f32 / 255.0;
        let dr = ((dst >> 16) & 0xFF) as f32 / 255.0;
        let dg = ((dst >> 8) & 0xFF) as f32 / 255.0;
        let db = (dst & 0xFF) as f32 / 255.0;

        let sa = alpha.clamp(0.0, 1.0);
        let sr = (r as f32 / 255.0) * sa;
        let sg = (g as f32 / 255.0) * sa;
        let sb = (b as f32 / 255.0) * sa;

        let inv = 1.0 - sa;
        let out_a = (sa + da * inv).clamp(0.0, 1.0);
        let out_r = (sr + dr * inv).clamp(0.0, 1.0);
        let out_g = (sg + dg * inv).clamp(0.0, 1.0);
        let out_b = (sb + db * inv).clamp(0.0, 1.0);

        buf[idx] = (((out_a * 255.0).round() as u32) << 24)
            | (((out_r * 255.0).round() as u32) << 16)
            | (((out_g * 255.0).round() as u32) << 8)
            | ((out_b * 255.0).round() as u32);
    }

    fn draw_circle_aa(
        buf: &mut [u32],
        w: i32,
        h: i32,
        cx: f32,
        cy: f32,
        radius: f32,
        rgb: (u8, u8, u8),
        alpha: f32,
    ) {
        let x0 = (cx - radius - 1.5).floor().max(0.0) as i32;
        let x1 = (cx + radius + 1.5).ceil().min((w - 1) as f32) as i32;
        let y0 = (cy - radius - 1.5).floor().max(0.0) as i32;
        let y1 = (cy + radius + 1.5).ceil().min((h - 1) as f32) as i32;
        for y in y0..=y1 {
            for x in x0..=x1 {
                let d = ((x as f32 + 0.5 - cx).hypot(y as f32 + 0.5 - cy)) - radius;
                if d < 1.0 {
                    let cov = (1.0 - d.max(0.0)).clamp(0.0, 1.0);
                    blend_px(buf, w, h, x, y, rgb.0, rgb.1, rgb.2, cov * alpha);
                }
            }
        }
    }

    fn draw_ring_aa(
        buf: &mut [u32],
        w: i32,
        h: i32,
        cx: f32,
        cy: f32,
        radius: f32,
        thickness: f32,
        rgb: (u8, u8, u8),
        alpha: f32,
    ) {
        let half = thickness * 0.5;
        let x0 = (cx - radius - half - 1.5).floor().max(0.0) as i32;
        let x1 = (cx + radius + half + 1.5).ceil().min((w - 1) as f32) as i32;
        let y0 = (cy - radius - half - 1.5).floor().max(0.0) as i32;
        let y1 = (cy + radius + half + 1.5).ceil().min((h - 1) as f32) as i32;
        for y in y0..=y1 {
            for x in x0..=x1 {
                let d = ((x as f32 + 0.5 - cx).hypot(y as f32 + 0.5 - cy) - radius).abs() - half;
                if d < 1.0 {
                    let cov = (1.0 - d.max(0.0)).clamp(0.0, 1.0);
                    blend_px(buf, w, h, x, y, rgb.0, rgb.1, rgb.2, cov * alpha);
                }
            }
        }
    }

    fn draw_line_aa(
        buf: &mut [u32],
        w: i32,
        h: i32,
        x0: f32,
        y0: f32,
        x1: f32,
        y1: f32,
        thickness: f32,
        rgb: (u8, u8, u8),
        alpha: f32,
    ) {
        let dx = x1 - x0;
        let dy = y1 - y0;
        let len_sq = dx * dx + dy * dy;
        if len_sq < 0.001 {
            return;
        }
        let half = thickness * 0.5;
        let min_x = x0.min(x1).floor() as i32 - half.ceil() as i32 - 2;
        let max_x = x0.max(x1).ceil() as i32 + half.ceil() as i32 + 2;
        let min_y = y0.min(y1).floor() as i32 - half.ceil() as i32 - 2;
        let max_y = y0.max(y1).ceil() as i32 + half.ceil() as i32 + 2;
        for y in min_y.max(0)..=max_y.min(h - 1) {
            for x in min_x.max(0)..=max_x.min(w - 1) {
                let px = x as f32 + 0.5 - x0;
                let py = y as f32 + 0.5 - y0;
                let t = ((px * dx + py * dy) / len_sq).clamp(0.0, 1.0);
                let dist = (px - dx * t).hypot(py - dy * t) - half;
                if dist < 1.0 {
                    let cov = (1.0 - dist.max(0.0)).clamp(0.0, 1.0);
                    blend_px(buf, w, h, x, y, rgb.0, rgb.1, rgb.2, cov * alpha);
                }
            }
        }
    }

    /// 1:1 复刻 Rust 原版 G 地图玩家小圆点：干净深黑外环 (6.6px) + 暖黄圆心 (#f0c65c, 4.9px) + 内部 90° 锐利深色折角箭头
    fn draw_self_dot(
        buf: &mut [u32],
        w: i32,
        h: i32,
        cx: f32,
        cy: f32,
        heading_rad: f32,
        _moving: bool,
        alpha: f32,
    ) {
        // 原版干净深炭黑外环（不加多余灰雾阴影）
        draw_circle_aa(buf, w, h, cx, cy, 6.8, (30, 30, 26), 0.99 * alpha);
        // 原版暖黄圆心 (#f0c65c)
        draw_circle_aa(buf, w, h, cx, cy, 5.0, (240, 198, 92), 0.99 * alpha);
        // 内部锐利 90° 深色折角方向箭头（严格贴合截图比例）
        let dir_x = heading_rad.cos();
        let dir_y = heading_rad.sin();
        let perp_x = -dir_y;
        let perp_y = dir_x;
        let tip = (cx + dir_x * 2.1, cy + dir_y * 2.1);
        let wing_l = (cx - dir_x * 1.3 + perp_x * 2.4, cy - dir_y * 1.3 + perp_y * 2.4);
        let wing_r = (cx - dir_x * 1.3 - perp_x * 2.4, cy - dir_y * 1.3 - perp_y * 2.4);
        draw_line_aa(buf, w, h, wing_l.0, wing_l.1, tip.0, tip.1, 1.35, (32, 30, 26), 0.96 * alpha);
        draw_line_aa(buf, w, h, wing_r.0, wing_r.1, tip.0, tip.1, 1.35, (32, 30, 26), 0.96 * alpha);
    }

    /// 绘制与 Rust 原版一致的暗红阵亡圆标（深色轮廓 + 白色交叉/骷髅心 + 呼吸预警波纹）
    fn draw_death_cross(buf: &mut [u32], w: i32, h: i32, cx: f32, cy: f32, pulse: f32, alpha: f32) {
        let pr = 7.2 + pulse * 8.5;
        let pa = (1.0 - pulse) * 0.58 * alpha;
        draw_ring_aa(buf, w, h, cx, cy, pr, 1.6, (220, 62, 56), pa);
        // 原版暗红圆标 (#c93832) + 深黑描边
        draw_circle_aa(buf, w, h, cx, cy, 6.4, (20, 10, 10), 0.94 * alpha);
        draw_circle_aa(buf, w, h, cx, cy, 5.0, (204, 56, 50), 0.98 * alpha);
        // 内部白色精简叉标
        let r = 2.6;
        draw_line_aa(buf, w, h, cx - r, cy - r, cx + r, cy + r, 1.6, (248, 244, 240), 0.96 * alpha);
        draw_line_aa(buf, w, h, cx + r, cy - r, cx - r, cy + r, 1.6, (248, 244, 240), 0.96 * alpha);
    }

    /// 检测前台窗口是否为 RustClient.exe，并返回其屏幕客户区矩形
    unsafe fn detect_rust_foreground_rect() -> Option<(i32, i32, i32, i32)> {
        let fg = GetForegroundWindow();
        if fg.is_null() {
            return None;
        }
        let mut pid: u32 = 0;
        GetWindowThreadProcessId(fg, &mut pid);
        if pid == 0 {
            return None;
        }
        let proc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if proc.is_null() {
            return None;
        }
        let mut buf = [0u16; 512];
        let mut len = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(proc, 0, buf.as_mut_ptr(), &mut len);
        windows_sys::Win32::Foundation::CloseHandle(proc);
        if ok == 0 || len == 0 {
            return None;
        }
        let path = String::from_utf16_lossy(&buf[..len as usize]).to_ascii_lowercase();
        if !path.ends_with("\\rustclient.exe") && !path.ends_with("/rustclient.exe") {
            return None;
        }
        let mut rc: RECT = std::mem::zeroed();
        if GetClientRect(fg, &mut rc) == 0 {
            return None;
        }
        let cw = rc.right - rc.left;
        let ch = rc.bottom - rc.top;
        if cw < 320 || ch < 240 {
            return None;
        }
        let mut pt = POINT { x: 0, y: 0 };
        if ClientToScreen(fg, &mut pt) == 0 {
            return None;
        }
        Some((pt.x, pt.y, cw, ch))
    }

    unsafe fn primary_work_area() -> (i32, i32, i32, i32) {
        let mut rc: RECT = std::mem::zeroed();
        if SystemParametersInfoW(SPI_GETWORKAREA, 0, &mut rc as *mut _ as *mut _, 0) != 0 {
            let w = (rc.right - rc.left).max(640);
            let h = (rc.bottom - rc.top).max(480);
            return (rc.left, rc.top, w, h);
        }
        (0, 0, 1920, 1080)
    }

    #[inline]
    unsafe fn key_down(vk: i32) -> bool {
        (GetAsyncKeyState(vk) as u16 & 0x8000) != 0
    }

    fn grid_col_label(col: i32) -> String {
        let mut n = col;
        let mut s = String::new();
        loop {
            let ch = ((65 + n.rem_euclid(26)) as u8) as char;
            s.insert(0, ch);
            n = n.div_euclid(26) - 1;
            if n < 0 {
                break;
            }
        }
        s
    }

    #[derive(Clone, Default)]
    struct SmoothPos {
        x: f32,
        y: f32,
        heading: f32,
        inited: bool,
    }

    pub fn run_overlay_loop(mgr: MinimapManager) {
        unsafe {
            // 强制将小地图渲染线程设为 Per-Monitor-V2 DPI 感知，确保 125%/150%/200% 缩放下窗口坐标与游戏物理分辨率 1:1 对齐
            let _ = SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);

            let hinst = GetModuleHandleW(std::ptr::null());
            let class_name = to_wide_null("ScrapBoxTacticalMinimapWnd");
            let wc = WNDCLASSW {
                style: CS_HREDRAW | CS_VREDRAW,
                lpfnWndProc: Some(wnd_proc),
                cbClsExtra: 0,
                cbWndExtra: 0,
                hInstance: hinst,
                hIcon: std::ptr::null_mut(),
                hCursor: std::ptr::null_mut(),
                hbrBackground: std::ptr::null_mut(),
                lpszMenuName: std::ptr::null(),
                lpszClassName: class_name.as_ptr(),
            };
            RegisterClassW(&wc);

            let ex_style = WS_EX_LAYERED
                | WS_EX_TRANSPARENT
                | WS_EX_TOPMOST
                | WS_EX_NOACTIVATE
                | WS_EX_TOOLWINDOW;
            let title = to_wide_null("ScrapBox Minimap");
            let hwnd = CreateWindowExW(
                ex_style,
                class_name.as_ptr(),
                title.as_ptr(),
                WS_POPUP,
                0,
                0,
                240,
                240,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                hinst,
                std::ptr::null(),
            );
            if hwnd.is_null() {
                return;
            }

            let mut text_ras = TextRasterizer::new();
            let mut surface: Option<SurfaceBuffer> = None;
            let mut decoded_map: Option<DecodedMap> = None;
            let mut smooth_members: HashMap<String, SmoothPos> = HashMap::new();
            let mut cam_x: f32 = 2000.0;
            let mut cam_y: f32 = 2000.0;
            let mut cam_inited = false;
            let mut cur_alpha: f32 = 0.84;

            let mut visible_now = false;
            let mut prev_f7 = false;
            let mut prev_alt_m = false;
            let mut prev_zoom_in = false;
            let mut prev_zoom_out = false;
            let mut last_tick = Instant::now();
            let start_time = Instant::now();
            let mut last_fg_check = Instant::now() - Duration::from_secs(1);
            let mut cached_fg_rect: Option<(i32, i32, i32, i32)> = None;

            while !mgr.stop_flag.load(Ordering::Relaxed) {
                // 排空 Win32 消息队列，防止窗口无响应
                let mut msg: MSG = std::mem::zeroed();
                while PeekMessageW(&mut msg, hwnd, 0, 0, PM_REMOVE) != 0 {
                    TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }

                // 全局快捷键轮询（边沿触发，零钩子零封号风险）
                let f7_now = key_down(VK_F7 as i32);
                if f7_now && !prev_f7 {
                    let mut cfg = mgr.get_config();
                    cfg.enabled = !cfg.enabled;
                    let _ = mgr.update_config(cfg);
                }
                prev_f7 = f7_now;

                let alt_now = key_down(VK_MENU as i32);
                let alt_m_now = alt_now && key_down(0x4D); // Alt + M
                if alt_m_now && !prev_alt_m {
                    let mut cfg = mgr.get_config();
                    cfg.follow_player = !cfg.follow_player;
                    let _ = mgr.update_config(cfg);
                }
                prev_alt_m = alt_m_now;

                let zoom_in_now = alt_now && (key_down(VK_OEM_PLUS as i32) || key_down(VK_ADD as i32));
                if zoom_in_now && !prev_zoom_in {
                    let mut cfg = mgr.get_config();
                    cfg.zoom = (cfg.zoom + 0.5).min(12.0);
                    let _ = mgr.update_config(cfg);
                }
                prev_zoom_in = zoom_in_now;

                let zoom_out_now = alt_now && (key_down(VK_OEM_MINUS as i32) || key_down(VK_SUBTRACT as i32));
                if zoom_out_now && !prev_zoom_out {
                    let mut cfg = mgr.get_config();
                    cfg.zoom = (cfg.zoom - 0.5).max(1.0);
                    let _ = mgr.update_config(cfg);
                }
                prev_zoom_out = zoom_out_now;

                // 每 140ms 检测一次 Rust 前台窗口与分辨率，降低系统调用频率
                if last_fg_check.elapsed() >= Duration::from_millis(140) {
                    cached_fg_rect = detect_rust_foreground_rect();
                    last_fg_check = Instant::now();
                }

                let cfg = mgr.get_config();
                let in_game = cached_fg_rect.is_some();
                let holding_big_map = cfg.hide_on_big_map && in_game && key_down(0x47); // 'G' 键
                let should_show = cfg.enabled && (!cfg.only_in_game || in_game) && !holding_big_map;

                // 仅在小地图显示且已连接 Rust+ 时开启 1.5s 高频队友坐标通道
                mgr.rustplus.set_fast_team_poll(should_show);

                if !should_show {
                    if visible_now {
                        ShowWindow(hwnd, SW_HIDE);
                        visible_now = false;
                    }
                    {
                        let mut st = mgr.shared.lock_unpoison();
                        st.overlay_visible = false;
                        st.game_foreground = in_game;
                    }
                    std::thread::sleep(Duration::from_millis(90));
                    last_tick = Instant::now();
                    continue;
                }

                // 检查是否有新的已缓存高清地形图需要解码
                if let Some(cached) = mgr.rustplus.get_cached_map() {
                    let need_decode = decoded_map
                        .as_ref()
                        .map(|d| d.cache_key != cached.cache_key)
                        .unwrap_or(true);
                    if need_decode {
                        if let Some(dm) = DecodedMap::decode_from_cached(&cached) {
                            decoded_map = Some(dm);
                        }
                    }
                }

                let (base_x, base_y, target_w, target_h) = cached_fg_rect.unwrap_or_else(|| primary_work_area());
                // 根据当前游戏窗口高度按百分比等比计算边长（自适应 1080p / 2K / 4K / 带鱼屏）
                let size_px = ((target_h as f32 * (cfg.size_pct as f32 / 100.0)).round() as i32)
                    .clamp(168, 520);
                let margin_x = ((target_h as f32 * 0.016).round() as i32).clamp(12, 36);
                let margin_y = ((target_h as f32 * 0.018).round() as i32).clamp(14, 42);

                let (win_x, win_y) = match cfg.anchor.as_str() {
                    "top-left" => (base_x + margin_x, base_y + margin_y),
                    "bottom-left" => (base_x + margin_x, base_y + target_h - size_px - margin_y),
                    "bottom-right" => (
                        base_x + target_w - size_px - margin_x,
                        base_y + target_h - size_px - margin_y,
                    ),
                    _ => (base_x + target_w - size_px - margin_x, base_y + margin_y),
                };

                {
                    let mut st = mgr.shared.lock_unpoison();
                    st.overlay_visible = true;
                    st.game_foreground = in_game;
                    st.target_resolution = format!("{target_w}x{target_h}");
                    st.overlay_size_px = size_px as u32;
                }

                if surface.as_ref().map(|s| s.size) != Some(size_px) {
                    surface = SurfaceBuffer::new(size_px);
                }
                let Some(surf) = surface.as_mut() else {
                    std::thread::sleep(Duration::from_millis(120));
                    continue;
                };

                // 计算光标靠近 / 右键开镜防遮挡淡化透明度
                let mut target_opacity = (cfg.opacity as f32 / 100.0).clamp(0.25, 1.0);
                if cfg.fade_on_cursor {
                    let mut cur_pt: POINT = std::mem::zeroed();
                    if GetCursorPos(&mut cur_pt) != 0 {
                        let pad = 18;
                        if cur_pt.x >= win_x - pad
                            && cur_pt.x <= win_x + size_px + pad
                            && cur_pt.y >= win_y - pad
                            && cur_pt.y <= win_y + size_px + pad
                        {
                            target_opacity = target_opacity.min(0.22);
                        }
                    }
                }
                if cfg.fade_on_ads && in_game && key_down(VK_RBUTTON as i32) {
                    target_opacity = target_opacity.min(0.22);
                }

                let now = Instant::now();
                let dt = (now - last_tick).as_secs_f32().clamp(0.005, 0.2);
                last_tick = now;
                let lerp_k = 1.0 - (-dt * 6.0).exp();
                let alpha_k = 1.0 - (-dt * 10.0).exp();
                cur_alpha += (target_opacity - cur_alpha) * alpha_k;

                let rp = mgr.rustplus.get_state();
                let self_sid = mgr.rustplus.get_self_steam_id();
                let markers = mgr.rustplus.get_live_markers();
                let map_size = if rp.map_size > 0 {
                    rp.map_size as f32
                } else {
                    decoded_map.as_ref().map(|d| d.map_size).unwrap_or(4000.0)
                };

                // 收集战队 SteamID 集合，用于为战队成员渲染专属青色光环
                let clan_sids: HashSet<&str> =
                    rp.clan_members.iter().map(|c| c.steam_id.as_str()).collect();

                // 更新所有成员平滑插值坐标与朝向
                let mut self_pos: Option<(f32, f32, f32, String)> = None;
                let mut any_moving = false;
                let mut has_dead_pulse = false;
                for m in &rp.members {
                    let entry = smooth_members.entry(m.steam_id.clone()).or_default();
                    let tx = m.x as f32;
                    let ty = m.y as f32;
                    if !entry.inited {
                        entry.x = tx;
                        entry.y = ty;
                        entry.heading = -std::f32::consts::FRAC_PI_2;
                        entry.inited = true;
                    } else if m.x != 0 || m.y != 0 {
                        let dx = tx - entry.x;
                        let dy = ty - entry.y;
                        if dx.hypot(dy) > 1.2 {
                            any_moving = true;
                            // 屏幕 Y 向下，而 Rust 世界 Y 向上，故屏幕方向向量为 (dx, -dy)
                            let target_ang = (-dy).atan2(dx);
                            let mut diff = target_ang - entry.heading;
                            while diff > std::f32::consts::PI {
                                diff -= std::f32::consts::TAU;
                            }
                            while diff < -std::f32::consts::PI {
                                diff += std::f32::consts::TAU;
                            }
                            entry.heading += diff * (1.0 - (-dt * 9.0).exp());
                        }
                        entry.x += dx * lerp_k;
                        entry.y += dy * lerp_k;
                    }
                    if m.is_online && !m.is_alive {
                        has_dead_pulse = true;
                    }
                    if !self_sid.is_empty() && m.steam_id == self_sid {
                        self_pos = Some((entry.x, entry.y, entry.heading, m.grid.clone()));
                    }
                }
                if self_pos.is_none() {
                    if let Some(first_online) = rp.members.iter().find(|m| m.is_online) {
                        if let Some(sp) = smooth_members.get(&first_online.steam_id) {
                            self_pos = Some((sp.x, sp.y, sp.heading, first_online.grid.clone()));
                        }
                    }
                }

                // 计算当前视野中心 (世界坐标)
                let (target_cx, target_cy) = if cfg.follow_player {
                    if let Some((sx, sy, _, _)) = &self_pos {
                        (*sx, *sy)
                    } else {
                        (map_size * 0.5, map_size * 0.5)
                    }
                } else {
                    (map_size * 0.5, map_size * 0.5)
                };
                if !cam_inited {
                    cam_x = target_cx;
                    cam_y = target_cy;
                    cam_inited = true;
                } else {
                    if (target_cx - cam_x).hypot(target_cy - cam_y) > 0.8 {
                        any_moving = true;
                    }
                    cam_x += (target_cx - cam_x) * lerp_k;
                    cam_y += (target_cy - cam_y) * lerp_k;
                }

                let eff_zoom = if cfg.follow_player { cfg.zoom.max(1.0) } else { 1.0 };
                let world_span = map_size / eff_zoom;
                let half_span = world_span * 0.5;
                // 人物跟随模式下始终让玩家稳居视野正中（海边与油井也不偏移）
                let view_cx = if cfg.follow_player && eff_zoom > 1.02 {
                    cam_x.clamp(-half_span * 0.25, map_size + half_span * 0.25)
                } else {
                    map_size * 0.5
                };
                let view_cy = if cfg.follow_player && eff_zoom > 1.02 {
                    cam_y.clamp(-half_span * 0.25, map_size + half_span * 0.25)
                } else {
                    map_size * 0.5
                };

                let world_to_screen = |wx: f32, wy: f32| -> (f32, f32) {
                    let sx = ((wx - (view_cx - half_span)) / world_span) * (size_px as f32);
                    let sy = (((view_cy + half_span) - wy) / world_span) * (size_px as f32);
                    (sx, sy)
                };

                let is_circle = cfg.shape == "circle";
                let is_square_fade = cfg.shape == "square-fade";
                let is_night_style = cfg.map_style == "night";
                let footer_h = if cfg.show_footer && cfg.shape == "rounded" { 20 } else { 0 };
                let map_draw_h = size_px - footer_h;
                let buf = surf.pixels_mut();
                let corner_r = if is_circle { size_px as f32 * 0.5 } else if is_square_fade { 12.0 } else { 6.0 };
                let half_f = size_px as f32 * 0.5;

                // === 1. 渲染底图：支持「无边框羽化圆 / 无边框羽化方 / Rust 原版清晰方」+「原版原色 / 夜间微暗」===
                for y in 0..size_px {
                    let row_off = (y * size_px) as usize;
                    let wy = (view_cy + half_span) - ((y as f32 + 0.5) / size_px as f32) * world_span;
                    for x in 0..size_px {
                        let nx = (x as f32 + 0.5 - half_f) / half_f;
                        let ny = (y as f32 + 0.5 - half_f) / half_f;

                        let feather_cov = if is_circle {
                            let rad = nx.hypot(ny);
                            if rad >= 0.99 {
                                0.0
                            } else if rad <= 0.78 {
                                1.0
                            } else {
                                let t = ((rad - 0.78) / 0.21).clamp(0.0, 1.0);
                                1.0 - (t * t * (3.0 - 2.0 * t))
                            }
                        } else if is_square_fade {
                            let qx = (x as f32 + 0.5 - half_f).abs() - (half_f - corner_r - 1.0);
                            let qy = (y as f32 + 0.5 - half_f).abs() - (half_f - corner_r - 1.0);
                            let sdf = qx.max(0.0).hypot(qy.max(0.0)) + qx.max(qy).min(0.0) - corner_r;
                            if sdf >= 0.0 {
                                0.0
                            } else {
                                let inset = (-sdf / (size_px as f32 * 0.13)).clamp(0.0, 1.0);
                                inset * inset * (3.0 - 2.0 * inset)
                            }
                        } else {
                            // Rust 原版清晰微圆角方框（无边框、无模糊裁角，和按 G 切出来的画面 100% 一致）
                            let qx = (x as f32 + 0.5 - half_f).abs() - (half_f - corner_r - 0.5);
                            let qy = (y as f32 + 0.5 - half_f).abs() - (half_f - corner_r - 0.5);
                            let sdf = qx.max(0.0).hypot(qy.max(0.0)) + qx.max(qy).min(0.0) - corner_r;
                            (1.0 - sdf.max(0.0)).clamp(0.0, 1.0)
                        };
                        if feather_cov <= 0.004 {
                            buf[row_off + x as usize] = 0;
                            continue;
                        }

                        let mut is_ocean = false;
                        let (mut r, mut g, mut b) = if y >= map_draw_h {
                            (18u8, 20u8, 19u8)
                        } else if let Some(dm) = decoded_map.as_ref() {
                            let wx = (view_cx - half_span) + ((x as f32 + 0.5) / size_px as f32) * world_span;
                            let (mx, my) = world_to_map_px(wx, wy, dm.map_size, dm.width, dm.height, dm.ocean_margin);
                            if mx >= 0.0 && my >= 0.0 && mx < (dm.width - 1) as f32 && my < (dm.height - 1) as f32 {
                                let x0 = mx.floor() as usize;
                                let y0 = my.floor() as usize;
                                let fx = mx - x0 as f32;
                                let fy = my - y0 as f32;
                                let mw = dm.width as usize;
                                let i00 = (y0 * mw + x0) * 3;
                                let i10 = i00 + 3;
                                let i01 = i00 + mw * 3;
                                let i11 = i01 + 3;
                                let w00 = (1.0 - fx) * (1.0 - fy);
                                let w10 = fx * (1.0 - fy);
                                let w01 = (1.0 - fx) * fy;
                                let w11 = fx * fy;
                                let rr = (dm.rgb[i00] as f32 * w00 + dm.rgb[i10] as f32 * w10 + dm.rgb[i01] as f32 * w01 + dm.rgb[i11] as f32 * w11) as u8;
                                let gg = (dm.rgb[i00 + 1] as f32 * w00 + dm.rgb[i10 + 1] as f32 * w10 + dm.rgb[i01 + 1] as f32 * w01 + dm.rgb[i11 + 1] as f32 * w11) as u8;
                                let bb = (dm.rgb[i00 + 2] as f32 * w00 + dm.rgb[i10 + 2] as f32 * w10 + dm.rgb[i01 + 2] as f32 * w01 + dm.rgb[i11 + 2] as f32 * w11) as u8;
                                if bb as i32 > rr as i32 + 12 && bb as i32 >= gg as i32 - 4 && rr < 78 {
                                    is_ocean = true;
                                }
                                (rr, gg, bb)
                            } else {
                                is_ocean = true;
                                (16u8, 46u8, 58u8)
                            }
                        } else {
                            let grid_hit = (x % 28 == 0) || (y % 28 == 0);
                            if grid_hit { (32u8, 36u8, 39u8) } else { (14u8, 16u8, 18u8) }
                        };

                        if is_night_style && y < map_draw_h {
                            r = (r as f32 * 0.80) as u8;
                            g = (g as f32 * 0.80) as u8;
                            b = (b as f32 * 0.82) as u8;
                        }

                        let terrain_alpha = if y >= map_draw_h {
                            0.74
                        } else if is_ocean && (is_circle || is_square_fade) {
                            0.58
                        } else {
                            1.0
                        };
                        let a = (feather_cov * terrain_alpha * cur_alpha * 255.0)
                            .round()
                            .clamp(0.0, 255.0) as u8;
                        buf[row_off + x as usize] = pack_premul(r, g, b, a);
                    }
                }

                // === 2. 绘制 Rust 原生网格线与格子编号 (A0..Z26，按边缘羽化自动淡出) ===
                if cfg.show_grid && map_size >= 500.0 {
                    let cells = ((map_size / 150.0).ceil() as i32).max(1);
                    let cell_world = map_size / cells as f32;
                    let cell_px = (cell_world / world_span) * size_px as f32;
                    let edge_fade = |px: i32, py: i32| -> f32 {
                        if !is_circle && !is_square_fade {
                            return 1.0;
                        }
                        let nx = (px as f32 + 0.5 - half_f) / half_f;
                        let ny = (py as f32 + 0.5 - half_f) / half_f;
                        let d = if is_circle { nx.hypot(ny) } else { nx.abs().max(ny.abs()) };
                        if d >= 0.96 {
                            0.0
                        } else if d <= 0.76 {
                            1.0
                        } else {
                            let t = ((d - 0.76) / 0.20).clamp(0.0, 1.0);
                            1.0 - t * t * (3.0 - 2.0 * t)
                        }
                    };

                    for c in 0..=cells {
                        let wx = c as f32 * cell_world;
                        let (sx, _) = world_to_screen(wx, view_cy);
                        let ix = sx.round() as i32;
                        if ix > 4 && ix < size_px - 4 {
                            for py in 4..(map_draw_h - 4) {
                                let ef = edge_fade(ix, py);
                                if ef <= 0.02 {
                                    continue;
                                }
                                blend_px(buf, size_px, size_px, ix, py, 14, 16, 18, 0.32 * ef * cur_alpha);
                            }
                        }
                        let wy = map_size - c as f32 * cell_world;
                        let (_, sy) = world_to_screen(view_cx, wy);
                        let iy = sy.round() as i32;
                        if iy > 4 && iy < map_draw_h - 4 {
                            for px in 4..(size_px - 4) {
                                let ef = edge_fade(px, iy);
                                if ef <= 0.02 {
                                    continue;
                                }
                                blend_px(buf, size_px, size_px, px, iy, 14, 16, 18, 0.32 * ef * cur_alpha);
                            }
                        }
                    }

                    // 格子足够宽时标注原生左上角网格码（如 M14）
                    if cell_px >= 28.0 {
                        if let Some(tr) = text_ras.as_mut() {
                            let step = if cell_px >= 42.0 { 1 } else { 2 };
                            for r_idx in (0..cells).step_by(step) {
                                let wy_top = map_size - r_idx as f32 * cell_world;
                                for c_idx in (0..cells).step_by(step) {
                                    let wx_left = c_idx as f32 * cell_world;
                                    let (sx, sy) = world_to_screen(wx_left, wy_top);
                                    if sx >= 6.0 && sx <= (size_px - 24) as f32 && sy >= 4.0 && sy <= (map_draw_h - 14) as f32 {
                                        if is_circle && (sx + 10.0 - half_f).hypot(sy + 6.0 - half_f) > half_f - 14.0 {
                                            continue;
                                        }
                                        let ef = edge_fade(sx as i32 + 8, sy as i32 + 6);
                                        if ef <= 0.12 {
                                            continue;
                                        }
                                        let label = format!("{}{}", grid_col_label(c_idx), r_idx);
                                        if is_night_style {
                                            tr.draw_label(
                                                buf,
                                                size_px,
                                                map_draw_h,
                                                &label,
                                                sx as i32 + 4,
                                                sy as i32 + 7,
                                                false,
                                                false,
                                                (228, 226, 218),
                                                0.58 * ef * cur_alpha,
                                            );
                                        } else {
                                            tr.draw_label_native_dark(
                                                buf,
                                                size_px,
                                                map_draw_h,
                                                &label,
                                                sx as i32 + 4,
                                                sy as i32 + 7,
                                                false,
                                                false,
                                                0.72 * ef * cur_alpha,
                                            );
                                        }
                                    }
                                }
                            }
                        }
                    }
                }

                // === 3. 绘制官方地图资源点中文地标（按羽化边界平滑淡出）===
                if cfg.show_monuments {
                    if let (Some(dm), Some(tr)) = (decoded_map.as_ref(), text_ras.as_mut()) {
                        for (name, mx, my) in &dm.monuments {
                            let (sx, sy) = world_to_screen(*mx, *my);
                            if sx < 14.0 || sx > (size_px - 14) as f32 || sy < 12.0 || sy > (map_draw_h - 10) as f32 {
                                continue;
                            }
                            let nx = (sx - half_f) / half_f;
                            let ny = (sy - half_f) / half_f;
                            let dist = if is_circle { nx.hypot(ny) } else { nx.abs().max(ny.abs()) };
                            if dist >= 0.88 {
                                continue;
                            }
                            let m_fade = if !is_circle && !is_square_fade {
                                1.0
                            } else if dist <= 0.74 {
                                1.0
                            } else {
                                let t = ((dist - 0.74) / 0.18).clamp(0.0, 1.0);
                                1.0 - t * t * (3.0 - 2.0 * t)
                            };
                            if is_night_style {
                                tr.draw_label(
                                    buf,
                                    size_px,
                                    map_draw_h,
                                    name,
                                    sx as i32,
                                    sy as i32,
                                    true,
                                    true,
                                    (244, 240, 228),
                                    0.90 * m_fade * cur_alpha,
                                );
                            } else {
                                tr.draw_label_native_dark(
                                    buf,
                                    size_px,
                                    map_draw_h,
                                    name,
                                    sx as i32,
                                    sy as i32,
                                    true,
                                    true,
                                    0.92 * m_fade * cur_alpha,
                                );
                            }
                        }
                    }
                }

                // === 4. 绘制地图事件与售卖机 ===
                let pulse = (start_time.elapsed().as_secs_f32() * 1.15).fract();
                if cfg.show_events || cfg.show_vending {
                    for mk in &markers {
                        let (sx, sy) = world_to_screen(mk.x, mk.y);
                        if sx < 4.0 || sx > (size_px - 4) as f32 || sy < 4.0 || sy > (map_draw_h - 4) as f32 {
                            continue;
                        }
                        if is_circle && (sx - half_f).hypot(sy - half_f) > half_f - 8.0 {
                            continue;
                        }
                        match mk.r#type {
                            3 if cfg.show_vending => {
                                // 原版 Rust 亮绿圆形售卖机标（含深黑描边与微白中心点）
                                let in_stock = !mk.out_of_stock.unwrap_or(false);
                                let col = if in_stock { (118, 196, 54) } else { (130, 134, 128) };
                                draw_circle_aa(buf, size_px, map_draw_h, sx, sy, 4.6, (14, 18, 12), 0.92 * cur_alpha);
                                draw_circle_aa(buf, size_px, map_draw_h, sx, sy, 3.4, col, 0.96 * cur_alpha);
                                if in_stock {
                                    draw_circle_aa(buf, size_px, map_draw_h, sx, sy, 1.1, (242, 250, 232), 0.88 * cur_alpha);
                                }
                            }
                            5 if cfg.show_events => {
                                // 货船 Cargo Ship
                                draw_circle_aa(buf, size_px, map_draw_h, sx, sy, 7.2, (12, 18, 28), 0.88 * cur_alpha);
                                draw_circle_aa(buf, size_px, map_draw_h, sx, sy, 5.2, (56, 189, 248), 0.96 * cur_alpha);
                                if let Some(tr) = text_ras.as_mut() {
                                    tr.draw_label(buf, size_px, map_draw_h, "货船", sx as i32, sy as i32 - 11, true, true, (125, 211, 252), cur_alpha);
                                }
                            }
                            8 if cfg.show_events => {
                                // 武装直升机 Patrol Heli
                                draw_circle_aa(buf, size_px, map_draw_h, sx, sy, 6.8, (20, 10, 10), 0.88 * cur_alpha);
                                draw_line_aa(buf, size_px, map_draw_h, sx - 6.0, sy, sx + 6.0, sy, 2.0, (248, 113, 113), 0.96 * cur_alpha);
                                draw_line_aa(buf, size_px, map_draw_h, sx, sy - 6.0, sx, sy + 6.0, 2.0, (248, 113, 113), 0.96 * cur_alpha);
                                if let Some(tr) = text_ras.as_mut() {
                                    tr.draw_label(buf, size_px, map_draw_h, "武直", sx as i32, sy as i32 - 11, true, true, (252, 165, 165), cur_alpha);
                                }
                            }
                            4 if cfg.show_events => {
                                // CH47
                                draw_circle_aa(buf, size_px, map_draw_h, sx, sy, 5.8, (22, 16, 8), 0.88 * cur_alpha);
                                draw_circle_aa(buf, size_px, map_draw_h, sx, sy, 3.8, (250, 204, 21), 0.95 * cur_alpha);
                                if let Some(tr) = text_ras.as_mut() {
                                    tr.draw_label(buf, size_px, map_draw_h, "CH47", sx as i32, sy as i32 - 10, true, false, (253, 224, 71), cur_alpha);
                                }
                            }
                            6 if cfg.show_events => {
                                // 密码箱 Locked Crate
                                draw_circle_aa(buf, size_px, map_draw_h, sx, sy, 5.6, (22, 16, 8), 0.88 * cur_alpha);
                                draw_circle_aa(buf, size_px, map_draw_h, sx, sy, 3.6, (245, 158, 11), 0.96 * cur_alpha);
                                if let Some(tr) = text_ras.as_mut() {
                                    tr.draw_label(buf, size_px, map_draw_h, "箱", sx as i32, sy as i32 - 10, true, true, (253, 186, 116), cur_alpha);
                                }
                            }
                            2 if cfg.show_events => {
                                // 爆炸/击落点
                                draw_ring_aa(buf, size_px, map_draw_h, sx, sy, 5.0 + pulse * 6.0, 1.8, (249, 115, 22), (1.0 - pulse) * 0.8 * cur_alpha);
                            }
                            _ => {}
                        }
                    }
                }

                // === 5. 绘制队友、战队成员光环、阵亡红叉脉冲与自己箭头 ===
                for m in &rp.members {
                    if !m.is_online {
                        continue;
                    }
                    let is_self = !self_sid.is_empty() && m.steam_id == self_sid;
                    if is_self {
                        continue; // 自己最后画，保证永远置顶
                    }
                    let Some(sp) = smooth_members.get(&m.steam_id) else {
                        continue;
                    };
                    let (mut sx, mut sy) = world_to_screen(sp.x, sp.y);
                    // 超出局部视野的队友贴边提示，方便判断方向
                    let edge_pad = 10.0;
                    let clamped_x = sx.clamp(edge_pad, size_px as f32 - edge_pad);
                    let clamped_y = sy.clamp(edge_pad, map_draw_h as f32 - edge_pad);
                    let out_of_view = (sx - clamped_x).abs() > 1.0 || (sy - clamped_y).abs() > 1.0;
                    if is_circle {
                        let dx = sx - half_f;
                        let dy = sy - half_f;
                        let dist = dx.hypot(dy);
                        if dist > half_f - 10.0 && dist > 0.1 {
                            sx = half_f + dx / dist * (half_f - 10.0);
                            sy = half_f + dy / dist * (half_f - 10.0);
                        }
                    } else {
                        sx = clamped_x;
                        sy = clamped_y;
                    }

                    let in_clan = clan_sids.contains(m.steam_id.as_str());
                    if !m.is_alive {
                        draw_death_cross(buf, size_px, map_draw_h, sx, sy, pulse, cur_alpha);
                    } else {
                        // 原版 Rust 橄榄亮绿队友小圆点（加粗深黑轮廓，雪地草地都清晰醒目）
                        let dot_r = if out_of_view { 4.2 } else { 5.4 };
                        draw_circle_aa(buf, size_px, map_draw_h, sx, sy, dot_r + 2.0, (16, 20, 12), 0.98 * cur_alpha);
                        if m.is_leader {
                            draw_ring_aa(buf, size_px, map_draw_h, sx, sy, dot_r + 2.8, 1.5, (245, 196, 68), 0.95 * cur_alpha);
                        } else if in_clan {
                            draw_ring_aa(buf, size_px, map_draw_h, sx, sy, dot_r + 2.6, 1.4, (56, 189, 248), 0.90 * cur_alpha);
                        }
                        let fill_col = (114, 198, 50);
                        draw_circle_aa(buf, size_px, map_draw_h, sx, sy, dot_r, fill_col, if out_of_view { 0.78 } else { 0.99 } * cur_alpha);
                        draw_circle_aa(buf, size_px, map_draw_h, sx - 1.1, sy - 1.1, 1.3, (206, 246, 146), if out_of_view { 0.5 } else { 0.72 } * cur_alpha);
                    }

                    if cfg.show_names && !out_of_view {
                        if let Some(tr) = text_ras.as_mut() {
                            let short_name: String = m.name.trim().chars().take(10).collect();
                            let name_col = if !m.is_alive {
                                (252, 165, 165)
                            } else if in_clan {
                                (165, 243, 252)
                            } else {
                                (187, 247, 208)
                            };
                            tr.draw_label(
                                buf,
                                size_px,
                                map_draw_h,
                                &short_name,
                                sx as i32,
                                sy as i32 - 10,
                                true,
                                false,
                                name_col,
                                0.94 * cur_alpha,
                            );
                        }
                    }
                }

                // 绘制自己（最高层级，与 Rust 原版地图一致的暖黄小圆点）
                if let Some((sx_w, sy_w, heading, _)) = &self_pos {
                    let (sx, sy) = world_to_screen(*sx_w, *sy_w);
                    if sx >= 4.0 && sx <= (size_px - 4) as f32 && sy >= 4.0 && sy <= (map_draw_h - 4) as f32 {
                        draw_self_dot(buf, size_px, map_draw_h, sx, sy, *heading, any_moving, cur_alpha);
                    }
                }

                // === 6. 底部无边框微条（仅方形模式且开启底栏时显示）===
                if footer_h > 0 {
                    if let Some(tr) = text_ras.as_mut() {
                        let status_line = if !rp.connected {
                            "未连接 Rust+ · F7 隐藏".to_string()
                        } else {
                            let g = self_pos
                                .as_ref()
                                .map(|(x, y, _, _)| grid_ref(*x as f64, *y as f64, map_size as u32))
                                .filter(|s| !s.is_empty() && s != "—")
                                .unwrap_or_else(|| "—".to_string());
                            let hrs = if rp.game_time.is_finite() { rp.game_time.rem_euclid(24.0) } else { 12.0 };
                            let hh = (hrs.floor() as u32) % 24;
                            let mm = (((hrs - hrs.floor()) * 60.0).floor() as u32).min(59);
                            let online_cnt = rp.members.iter().filter(|m| m.is_online).count();
                            let zoom_txt = if cfg.follow_player {
                                format!("{:.1}x", cfg.zoom)
                            } else {
                                "全图".to_string()
                            };
                            format!("{g} · {hh:02}:{mm:02} · 队{online_cnt} · {zoom_txt}")
                        };
                        tr.draw_label(
                            buf,
                            size_px,
                            size_px,
                            &status_line,
                            size_px / 2,
                            map_draw_h + footer_h / 2,
                            true,
                            false,
                            (235, 232, 224),
                            0.92 * cur_alpha,
                        );
                    }
                } else if !rp.connected {
                    if let Some(tr) = text_ras.as_mut() {
                        tr.draw_label(
                            buf,
                            size_px,
                            size_px,
                            "等待连接 Rust+",
                            size_px / 2,
                            size_px / 2,
                            true,
                            true,
                            (232, 164, 112),
                            0.9 * cur_alpha,
                        );
                    }
                }

                // === 7. 纯净无边框融合：不再绘制任何硬边描框，让边缘完全羽化溶入游戏画面 ===

                // === 8. UpdateLayeredWindow 原子上传（零闪烁、真逐像素 Alpha）===
                let dst_pt = POINT { x: win_x, y: win_y };
                let src_pt = POINT { x: 0, y: 0 };
                let sz = SIZE {
                    cx: size_px,
                    cy: size_px,
                };
                let blend = BLENDFUNCTION {
                    BlendOp: AC_SRC_OVER as u8,
                    BlendFlags: 0,
                    SourceConstantAlpha: 255,
                    AlphaFormat: AC_SRC_ALPHA as u8,
                };

                if !visible_now {
                    ShowWindow(hwnd, SW_SHOWNOACTIVATE);
                    visible_now = true;
                }
                let screen_dc = GetDC(std::ptr::null_mut());
                let ok: BOOL = UpdateLayeredWindow(
                    hwnd,
                    screen_dc,
                    &dst_pt,
                    &sz,
                    surf.hdc,
                    &src_pt,
                    0,
                    &blend,
                    ULW_ALPHA,
                );
                if !screen_dc.is_null() {
                    ReleaseDC(std::ptr::null_mut(), screen_dc);
                }
                if ok == 0 {
                    let err_code = GetLastError();
                    mgr.shared.lock_unpoison().last_error =
                        Some(format!("小地图分层绘制失败 (Win32错误 {err_code})"));
                }
                // 确保始终保持在游戏无边框窗口之上但不抢焦点
                windows_sys::Win32::UI::WindowsAndMessaging::SetWindowPos(
                    hwnd,
                    HWND_TOPMOST,
                    win_x,
                    win_y,
                    size_px,
                    size_px,
                    windows_sys::Win32::UI::WindowsAndMessaging::SWP_NOACTIVATE
                        | windows_sys::Win32::UI::WindowsAndMessaging::SWP_SHOWWINDOW,
                );

                // 动静自适应帧率：有移动/脉冲/淡入淡出时 ~30 FPS，完全静止时自动降频省 CPU
                let animating = any_moving || has_dead_pulse || (cur_alpha - target_opacity).abs() > 0.015;
                let sleep_ms = if animating { 33 } else { 110 };
                std::thread::sleep(Duration::from_millis(sleep_ms));
            }

            ShowWindow(hwnd, SW_HIDE);
            DestroyWindow(hwnd);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_world_to_map_px_corners_and_center() {
        // 4000x4000 world, 2000x2000 jpg, ocean_margin=500 -> inner is 1000x1000
        let (x_nw, y_nw) = world_to_map_px(0.0, 4000.0, 4000.0, 2000, 2000, 500);
        assert!((x_nw - 500.0).abs() < 0.1);
        assert!((y_nw - 500.0).abs() < 0.1);

        let (x_se, y_se) = world_to_map_px(4000.0, 0.0, 4000.0, 2000, 2000, 500);
        assert!((x_se - 1500.0).abs() < 0.1);
        assert!((y_se - 1500.0).abs() < 0.1);

        let (x_c, y_c) = world_to_map_px(2000.0, 2000.0, 4000.0, 2000, 2000, 500);
        assert!((x_c - 1000.0).abs() < 0.1);
        assert!((y_c - 1000.0).abs() < 0.1);
    }

    #[test]
    fn test_monument_token_translation_and_config_sanitize() {
        assert_eq!(translate_monument_token("large_oil_rig"), Some("大油井"));
        assert_eq!(translate_monument_token("oil_rig_small"), Some("小油井"));
        assert_eq!(translate_monument_token("launchsite"), Some("火箭发射场"));
        assert_eq!(translate_monument_token("outpost"), Some("前哨站"));
        assert_eq!(translate_monument_token("junkyard_display_name"), Some("垃圾场"));
        assert_eq!(translate_monument_token("mining_outpost_display_name"), Some("仓库"));
        assert_eq!(translate_monument_token("dome_monument_name"), Some("大铁球"));
        assert_eq!(translate_monument_token("arctic_base_a"), Some("极地科研中心"));
        assert_eq!(translate_monument_token("jungle_ziggurat"), Some("丛林金字塔"));
        assert_eq!(translate_monument_token("train_tunnel_display_name"), None);

        let mut cfg = MinimapConfig::default();
        cfg.size_pct = 99;
        cfg.zoom = 20.0;
        cfg.opacity = 5;
        cfg.anchor = "invalid".to_string();
        let clean = cfg.sanitize();
        assert_eq!(clean.size_pct, 34);
        assert_eq!(clean.zoom, 12.0);
        assert_eq!(clean.opacity, 30);
        assert_eq!(clean.anchor, "top-right");
    }

    #[cfg(windows)]
    #[test]
    fn test_win32_layered_window_update_succeeds() {
        use windows_sys::Win32::Foundation::{GetLastError, POINT, SIZE};
        use windows_sys::Win32::Graphics::Gdi::{
            CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, GetDC, ReleaseDC,
            SelectObject, AC_SRC_ALPHA, AC_SRC_OVER, BITMAPINFO, BITMAPINFOHEADER, BI_RGB,
            BLENDFUNCTION, DIB_RGB_COLORS,
        };
        use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            CreateWindowExW, DefWindowProcW, DestroyWindow, RegisterClassW, UpdateLayeredWindow,
            CS_HREDRAW, CS_VREDRAW, ULW_ALPHA, WNDCLASSW, WS_EX_LAYERED, WS_EX_NOACTIVATE,
            WS_EX_TOOLWINDOW, WS_EX_TOPMOST, WS_EX_TRANSPARENT, WS_POPUP,
        };

        unsafe {
            let hinst = GetModuleHandleW(std::ptr::null());
            let cls: Vec<u16> = "ScrapBoxMinimapDiagTest\0".encode_utf16().collect();
            let wc = WNDCLASSW {
                style: CS_HREDRAW | CS_VREDRAW,
                lpfnWndProc: Some(DefWindowProcW),
                cbClsExtra: 0,
                cbWndExtra: 0,
                hInstance: hinst,
                hIcon: std::ptr::null_mut(),
                hCursor: std::ptr::null_mut(),
                hbrBackground: std::ptr::null_mut(),
                lpszMenuName: std::ptr::null(),
                lpszClassName: cls.as_ptr(),
            };
            RegisterClassW(&wc);
            let hwnd = CreateWindowExW(
                WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOPMOST | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW,
                cls.as_ptr(),
                cls.as_ptr(),
                WS_POPUP,
                0,
                0,
                200,
                200,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                hinst,
                std::ptr::null(),
            );
            assert!(!hwnd.is_null(), "CreateWindowExW failed: {}", GetLastError());
            let hdc = CreateCompatibleDC(std::ptr::null_mut());
            let bmi = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: 200,
                    biHeight: -200,
                    biPlanes: 1,
                    biBitCount: 32,
                    biCompression: BI_RGB,
                    biSizeImage: 0,
                    biXPelsPerMeter: 0,
                    biYPelsPerMeter: 0,
                    biClrUsed: 0,
                    biClrImportant: 0,
                },
                bmiColors: [std::mem::zeroed(); 1],
            };
            let mut ptr: *mut core::ffi::c_void = std::ptr::null_mut();
            let bmp = CreateDIBSection(hdc, &bmi, DIB_RGB_COLORS, &mut ptr, std::ptr::null_mut(), 0);
            assert!(!bmp.is_null() && !ptr.is_null());
            SelectObject(hdc, bmp as _);
            let pixels = std::slice::from_raw_parts_mut(ptr as *mut u32, 200 * 200);
            pixels.fill(0xCC30_80D0);

            let dst_pt = POINT { x: 100, y: 100 };
            let src_pt = POINT { x: 0, y: 0 };
            let sz = SIZE { cx: 200, cy: 200 };
            let blend = BLENDFUNCTION {
                BlendOp: AC_SRC_OVER as u8,
                BlendFlags: 0,
                SourceConstantAlpha: 255,
                AlphaFormat: AC_SRC_ALPHA as u8,
            };
            let screen_dc = GetDC(std::ptr::null_mut());
            let ok_null = UpdateLayeredWindow(hwnd, std::ptr::null_mut(), &dst_pt, &sz, hdc, &src_pt, 0, &blend, ULW_ALPHA);
            let err_null = GetLastError();
            let ok_dc = UpdateLayeredWindow(hwnd, screen_dc, &dst_pt, &sz, hdc, &src_pt, 0, &blend, ULW_ALPHA);
            let err_dc = GetLastError();
            ReleaseDC(std::ptr::null_mut(), screen_dc);
            DeleteObject(bmp as _);
            DeleteDC(hdc);
            DestroyWindow(hwnd);
            eprintln!("ULW null={ok_null}(err={err_null}) screen_dc={ok_dc}(err={err_dc})");
            assert!(ok_dc != 0, "UpdateLayeredWindow failed: err_null={err_null} err_dc={err_dc}");
        }
    }
}
