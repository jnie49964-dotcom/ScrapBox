#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod app_settings;
mod game_watcher;
mod local_engine;
mod midi_player;
mod minimap_overlay;
mod owner_handoff;
mod rustplus;
mod rustplus_bot;
mod rustplus_fcm;
mod rustplus_proto;
mod server;
mod steam;
mod translator;

#[cfg(windows)]
use app_settings::webview_args_for_render_mode;
use app_settings::AppSettingsManager;
use game_watcher::GameWatcher;
use local_engine::{resolve_default_data_dir, LocalEngineManager};
use midi_player::MidiPlayerManager;
use minimap_overlay::MinimapManager;
use rustplus::RustPlusManager;
use rustplus_bot::{BotSignal, RustPlusBot};
use rustplus_fcm::FcmPushManager;
use server::AppState;
use translator::TranslatorService;
use std::io::Cursor;
use std::sync::Arc;
use tao::dpi::LogicalSize;
use tao::event::{Event, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoopBuilder};
use tao::window::{Icon, ResizeDirection, Theme, Window, WindowBuilder};
use tray_icon::menu::{Menu, MenuEvent, MenuItem, PredefinedMenuItem};
use tray_icon::{Icon as TrayIcon, MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use wry::{NewWindowResponse, WebContext, WebView, WebViewBuilder};
#[cfg(windows)]
use wry::WebViewBuilderExtWindows;

/// Mutex 防中毒锁获取扩展：即使其它线程曾发生 panic 也能恢复内部状态继续运行
pub(crate) trait MutexExt<T> {
    fn lock_unpoison(&self) -> std::sync::MutexGuard<'_, T>;
}

impl<T> MutexExt<T> for std::sync::Mutex<T> {
    fn lock_unpoison(&self) -> std::sync::MutexGuard<'_, T> {
        self.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// 登录子窗包装：字段顺序确保先销毁 WebView2 再销毁宿主 Window
struct LoginWindow {
    #[allow(dead_code)]
    webview: WebView,
    window: Window,
}

/// 桌面壳内部自定义事件（托盘点击、托盘菜单、前端 IPC、Rust+ 登录捕获、模型状态变更）
enum UserEvent {
    TrayClick,
    MenuAction(String),
    Ipc(String),
    LoginCaptured(String),
    EngineChanged,
}

const RUSTPLUS_LOGIN_URL: &str = "https://companion-rust.facepunch.com/login";

const RUSTPLUS_LOGIN_INIT_SCRIPT: &str = r#"(function () {
  let lastSent = '';
  const hasTokenAndSteam = (txt) => /7656\d{13}/.test(txt) && /token/i.test(txt);
  const postToHost = (msg) => {
    try {
      const s = typeof msg === 'string' ? msg : JSON.stringify(msg);
      if (!s || s === lastSent) return;
      lastSent = s;
      if (window.ipc && typeof window.ipc.postMessage === 'function') {
        window.ipc.postMessage(s);
      }
    } catch (_) {}
  };
  const wrapBridge = (obj) => {
    if (!obj || typeof obj !== 'object') return obj;
    const orig = typeof obj.postMessage === 'function' ? obj.postMessage.bind(obj) : null;
    if (orig && orig.__scrapboxWrapped) return obj;
    const wrapped = function postMessage(msg) {
      postToHost(msg);
      return orig ? orig(msg) : undefined;
    };
    wrapped.__scrapboxWrapped = true;
    try { obj.postMessage = wrapped; } catch (_) {}
    return obj;
  };
  // 使用 defineProperty 保护 ReactNativeWebView 桥接，防止被页面脚本重赋值覆盖
  let internalBridge = { postMessage: postToHost };
  internalBridge.postMessage.__scrapboxWrapped = true;
  if (window.ReactNativeWebView && typeof window.ReactNativeWebView === 'object') {
    wrapBridge(window.ReactNativeWebView);
  } else {
    try {
      Object.defineProperty(window, 'ReactNativeWebView', {
        configurable: true,
        enumerable: true,
        get() { return internalBridge; },
        set(next) { internalBridge = wrapBridge(next); },
      });
    } catch (_) {
      window.ReactNativeWebView = internalBridge;
    }
  }
  const scanDom = () => {
    const candidates = [];
    document.querySelectorAll('pre, code').forEach((el) => {
      if (el.textContent) candidates.push(el.textContent);
    });
    const bodyText = document.body && document.body.innerText;
    if (bodyText && bodyText.length < 32768) {
      candidates.push(bodyText);
    }
    for (const raw of candidates) {
      const txt = String(raw || '').trim();
      if (!txt || !hasTokenAndSteam(txt)) continue;
      if (txt !== lastSent) {
        postToHost(txt);
      }
      return;
    }
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', scanDom);
  } else {
    scanDom();
  }
  setInterval(scanDom, 800);
})();"#;

/// 精确校验目标 URL 与本地服务 origin 是否同源（避免端口或前缀欺骗）
fn is_same_origin(raw_url: &str, expected_origin: &str) -> bool {
    let (Ok(u), Ok(exp)) = (url::Url::parse(raw_url), url::Url::parse(expected_origin)) else {
        return false;
    };
    u.scheme() == exp.scheme()
        && u.host_str() == exp.host_str()
        && u.port_or_known_default() == exp.port_or_known_default()
}

/// 校验域名是否与根域名精确匹配或其子域名（大小写不敏感）
fn host_matches_domain(host: &str, domain: &str) -> bool {
    host == domain
        || host
            .strip_suffix(domain)
            .is_some_and(|prefix| prefix.ends_with('.'))
}

/// 校验 Rust+ 登录子窗允许跳转的域名白名单，保障 Steam OpenID 登录闭环安全
fn is_allowed_login_url(raw: &str) -> bool {
    if raw == "about:blank" {
        return true;
    }
    let Ok(parsed) = url::Url::parse(raw) else {
        return false;
    };
    if parsed.scheme() != "https" {
        return false;
    }
    let host = parsed.host_str().unwrap_or("").to_ascii_lowercase();
    host_matches_domain(&host, "facepunch.com")
        || host_matches_domain(&host, "steamcommunity.com")
        || host_matches_domain(&host, "steampowered.com")
}

/// 从内嵌 PNG 图标解码 RGBA 像素数据及宽高
fn load_icon_rgba() -> Option<(Vec<u8>, u32, u32)> {
    let bytes = include_bytes!("../../tauri-icons/128x128.png");
    let mut decoder = png::Decoder::new(Cursor::new(bytes.as_slice()));
    decoder.set_transformations(png::Transformations::ALPHA);
    let mut reader = decoder.read_info().ok()?;
    let buf_size = reader.output_buffer_size()?;
    let mut buf = vec![0; buf_size];
    let info = reader.next_frame(&mut buf).ok()?;
    let rgba = match info.color_type {
        png::ColorType::Rgba => buf[..info.buffer_size()].to_vec(),
        png::ColorType::Rgb => {
            let rgb = &buf[..info.buffer_size()];
            let mut out = Vec::with_capacity((rgb.len() / 3) * 4);
            for chunk in rgb.as_chunks::<3>().0 {
                out.extend_from_slice(&[chunk[0], chunk[1], chunk[2], 255]);
            }
            out
        }
        _ => return None,
    };
    Some((rgba, info.width, info.height))
}

/// 恢复并聚焦主窗口
fn show_and_focus_window(window: &Window) {
    window.set_visible(true);
    window.set_minimized(false);
    window.set_focus();
}

/// 向前端派发窗口最大化状态变更事件
fn emit_window_state(webview: &WebView, maximized: bool) {
    let script = format!(
        "window.dispatchEvent(new CustomEvent('scrapbox:window-state', {{ detail: {{ maximized: {maximized} }} }}));"
    );
    let _ = webview.evaluate_script(&script);
}

/// 映射前端 resize 指令到 tao ResizeDirection
fn parse_resize_direction(cmd: &str) -> Option<ResizeDirection> {
    match cmd {
        "win:resize:n" => Some(ResizeDirection::North),
        "win:resize:s" => Some(ResizeDirection::South),
        "win:resize:e" => Some(ResizeDirection::East),
        "win:resize:w" => Some(ResizeDirection::West),
        "win:resize:ne" => Some(ResizeDirection::NorthEast),
        "win:resize:nw" => Some(ResizeDirection::NorthWest),
        "win:resize:se" => Some(ResizeDirection::SouthEast),
        "win:resize:sw" => Some(ResizeDirection::SouthWest),
        _ => None,
    }
}

/// 统一释放所有后台服务与异步会话句柄
fn shutdown_services(
    runtime: &tokio::runtime::Runtime,
    handoff: &owner_handoff::OwnerHandoffManager,
    midi: &MidiPlayerManager,
    engine: &LocalEngineManager,
    fcm: &FcmPushManager,
    rustplus: &RustPlusManager,
) {
    handoff.release_sync(runtime);
    midi.stop_sync();
    engine.stop_sync();
    fcm.stop_sync();
    rustplus.disconnect_sync();
}

struct TrayLabels {
    tooltip: &'static str,
    show: &'static str,
    hide: &'static str,
    engine_start: &'static str,
    engine_stop: &'static str,
    nav_rustplus: &'static str,
    nav_player: &'static str,
    nav_translate: &'static str,
    nav_bot: &'static str,
    nav_instrument: &'static str,
    nav_models: &'static str,
    quit: &'static str,
}

fn tray_labels(ui_lang: &str) -> TrayLabels {
    match ui_lang {
        "zh-CN" => TrayLabels {
            tooltip: "ScrapBox — Rust 游戏伴侣",
            show: "显示主界面",
            hide: "隐藏到托盘",
            engine_start: "启动本机模型",
            engine_stop: "关闭本机模型",
            nav_rustplus: "打开 Rust+",
            nav_player: "打开 查询",
            nav_translate: "打开 翻译",
            nav_bot: "打开 战局播报",
            nav_instrument: "打开 乐器演奏",
            nav_models: "打开 模型",
            quit: "彻底退出 ScrapBox",
        },
        "ru" => TrayLabels {
            tooltip: "ScrapBox — Компаньон Rust",
            show: "Показать окно",
            hide: "Свернуть в трей",
            engine_start: "Запустить локальную модель",
            engine_stop: "Остановить локальную модель",
            nav_rustplus: "Открыть Rust+",
            nav_player: "Открыть поиск игрока",
            nav_translate: "Открыть перевод",
            nav_bot: "Открыть бот-оповещения",
            nav_instrument: "Открыть инструменты",
            nav_models: "Открыть модели и облако",
            quit: "Выйти из ScrapBox",
        },
        _ => TrayLabels {
            tooltip: "ScrapBox — Rust Companion",
            show: "Show Window",
            hide: "Hide to Tray",
            engine_start: "Start Local Model",
            engine_stop: "Stop Local Model",
            nav_rustplus: "Open Rust+",
            nav_player: "Open Player Lookup",
            nav_translate: "Open Translate",
            nav_bot: "Open Battle Bot",
            nav_instrument: "Open Instruments",
            nav_models: "Open Models & Cloud",
            quit: "Quit ScrapBox",
        },
    }
}

/// 创建系统托盘右键菜单（按系统探测语言本地化）
fn build_tray_menu(labels: &TrayLabels) -> Menu {
    let menu = Menu::new();
    let item_show = MenuItem::with_id("show", labels.show, true, None);
    let item_hide = MenuItem::with_id("hide", labels.hide, true, None);
    let sep1 = PredefinedMenuItem::separator();
    let item_engine_start = MenuItem::with_id("engine:start", labels.engine_start, true, None);
    let item_engine_stop = MenuItem::with_id("engine:stop", labels.engine_stop, true, None);
    let sep2 = PredefinedMenuItem::separator();
    let item_rustplus = MenuItem::with_id("nav:rustplus", labels.nav_rustplus, true, None);
    let item_player = MenuItem::with_id("nav:player", labels.nav_player, true, None);
    let item_translate = MenuItem::with_id("nav:translate", labels.nav_translate, true, None);
    let item_bot = MenuItem::with_id("nav:bot", labels.nav_bot, true, None);
    let item_instrument = MenuItem::with_id("nav:instrument", labels.nav_instrument, true, None);
    let item_models = MenuItem::with_id("nav:models", labels.nav_models, true, None);
    let sep3 = PredefinedMenuItem::separator();
    let item_quit = MenuItem::with_id("quit", labels.quit, true, None);

    let _ = menu.append_items(&[
        &item_show,
        &item_hide,
        &sep1,
        &item_engine_start,
        &item_engine_stop,
        &sep2,
        &item_rustplus,
        &item_player,
        &item_translate,
        &item_bot,
        &item_instrument,
        &item_models,
        &sep3,
        &item_quit,
    ]);
    menu
}

fn main() {
    let _ = rustls::crypto::ring::default_provider().install_default();

    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("初始化 Tokio 运行时失败");

    let http = rustplus_fcm::build_http_client();

    let app_settings = AppSettingsManager::new();
    let midi = MidiPlayerManager::new();
    let engine = LocalEngineManager::new(http.clone());
    let translator = TranslatorService::new(http.clone(), engine.clone());
    let rustplus = RustPlusManager::new();
    rustplus.set_archive_manager(app_settings.clone());
    let watcher = GameWatcher::new();
    let fcm = FcmPushManager::new(http.clone(), rustplus.clone());
    fcm.spawn_background(&runtime);

    let (bot_tx, bot_rx) = tokio::sync::mpsc::unbounded_channel::<BotSignal>();
    rustplus.set_bot_sender(bot_tx);
    let bot = RustPlusBot::new(rustplus.clone(), translator.clone());
    let handoff = owner_handoff::OwnerHandoffManager::new(
        http.clone(),
        engine.clone(),
        rustplus.clone(),
    );
    bot.set_owner_handoff(handoff.clone());
    {
        let b = bot.clone();
        handoff.set_log_hook(Arc::new(move |msg| b.push_system_log(msg)));
    }
    {
        let h = handoff.clone();
        engine.set_state_change_hook(Arc::new(move || h.notify_state_changed()));
    }
    handoff.spawn_background(&runtime);
    bot.spawn_background(&runtime, bot_rx);

    let minimap = MinimapManager::new(rustplus.clone());

    let app_state = Arc::new(AppState {
        http,
        engine: engine.clone(),
        translator,
        rustplus: rustplus.clone(),
        watcher: watcher.clone(),
        fcm: fcm.clone(),
        bot,
        app_settings: app_settings.clone(),
        midi: midi.clone(),
        minimap: minimap.clone(),
    });

    // 启动后台定时任务：延迟 400ms 尝试启动自动连接，之后每 3 秒侦测游戏进程与日志，命中已记忆服务器时按需自动重连
    let watcher_bg = watcher.clone();
    let rustplus_bg = rustplus.clone();
    let fcm_bg = fcm.clone();
    runtime.spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(400)).await;
        rustplus_bg.auto_connect_on_startup().await;
        let mut tick = tokio::time::interval(std::time::Duration::from_secs(3));
        loop {
            tick.tick().await;
            watcher_bg
                .poll_and_maybe_autoconnect(&rustplus_bg, Some(&fcm_bg))
                .await;
        }
    });

    let (port, listener) = runtime.block_on(server::bind_local_server());
    let server_state = app_state.clone();
    runtime.spawn(async move {
        server::serve(listener, server_state).await;
    });

    let local_origin = format!("http://127.0.0.1:{port}");
    let start_url = format!("{local_origin}/");

    let event_loop = EventLoopBuilder::<UserEvent>::with_user_event().build();
    // 在 EventLoop 完成 Per-Monitor-V2 DPI 感知初始化后再启动原生小地图线程，避免坐标缩放错位
    minimap.spawn_background(&runtime);
    let tray_proxy = event_loop.create_proxy();
    let menu_proxy = event_loop.create_proxy();
    let ipc_proxy = event_loop.create_proxy();
    let login_ipc_proxy = event_loop.create_proxy();
    let engine_proxy = event_loop.create_proxy();

    let icon_rgba = load_icon_rgba();
    let window_icon = icon_rgba
        .as_ref()
        .and_then(|(rgba, w, h)| Icon::from_rgba(rgba.clone(), *w, *h).ok());
    let login_window_icon = window_icon.clone();
    let tray_icon_img = icon_rgba
        .as_ref()
        .and_then(|(rgba, w, h)| TrayIcon::from_rgba(rgba.clone(), *w, *h).ok());

    let mut window_builder = WindowBuilder::new()
        .with_decorations(false)
        .with_resizable(true)
        .with_title("ScrapBox")
        .with_inner_size(LogicalSize::new(1180.0, 760.0))
        .with_min_inner_size(LogicalSize::new(880.0, 600.0))
        .with_theme(Some(Theme::Dark));

    if let Some(icon) = window_icon {
        window_builder = window_builder.with_window_icon(Some(icon));
    }

    let window = window_builder
        .build(&event_loop)
        .expect("创建 ScrapBox 桌面窗口失败");

    // 初始化系统托盘与全局事件转发（按启动时系统语言本地化菜单文字）
    let (_, resolved_ui_lang) = server::detect_system_locale_and_ui_lang();
    let labels = tray_labels(resolved_ui_lang);
    let tray_menu = build_tray_menu(&labels);
    let mut tray_builder = TrayIconBuilder::new()
        .with_menu(Box::new(tray_menu))
        .with_tooltip(labels.tooltip)
        .with_menu_on_left_click(false);
    if let Some(img) = tray_icon_img {
        tray_builder = tray_builder.with_icon(img);
    }
    let _tray_icon = tray_builder.build().ok();

    TrayIconEvent::set_event_handler(Some(move |ev: TrayIconEvent| {
        if let TrayIconEvent::Click {
            button: MouseButton::Left,
            button_state: MouseButtonState::Up,
            ..
        } = ev
        {
            let _ = tray_proxy.send_event(UserEvent::TrayClick);
        }
    }));

    MenuEvent::set_event_handler(Some(move |ev: MenuEvent| {
        let _ = menu_proxy.send_event(UserEvent::MenuAction(ev.id.0));
    }));

    let webview_data_dir = resolve_default_data_dir().join("webview2");
    let _ = std::fs::create_dir_all(&webview_data_dir);
    let mut web_context = WebContext::new(Some(webview_data_dir));

    let nav_origin = local_origin.clone();
    #[cfg_attr(not(windows), allow(unused_mut))]
    let mut wb = WebViewBuilder::new_with_web_context(&mut web_context)
        .with_url(&start_url)
        .with_background_color((21, 21, 20, 255))
        .with_initialization_script(
            "window.__SCRAPBOX_DESKTOP__ = true; window.__SCRAPBOX_FRAMELESS__ = true;",
        )
        .with_ipc_handler(move |req| {
            let _ = ipc_proxy.send_event(UserEvent::Ipc(req.into_body()));
        })
        .with_new_window_req_handler(|url, _features| {
            if url.starts_with("http://") || url.starts_with("https://") {
                let _ = webbrowser::open(&url);
            }
            NewWindowResponse::Deny
        })
        .with_navigation_handler(move |url| {
            if is_same_origin(&url, &nav_origin) {
                true
            } else {
                if url.starts_with("http://") || url.starts_with("https://") {
                    let _ = webbrowser::open(&url);
                }
                false
            }
        });

    #[cfg(windows)]
    if let Some(browser_args) = webview_args_for_render_mode(app_settings.active_render_mode()) {
        wb = wb.with_additional_browser_args(browser_args);
    }

    let webview = wb
        .build(&window)
        .expect("初始化 WebView2 内核失败（请确认系统已安装 Microsoft Edge WebView2 Runtime）");

    let mut last_maximized = window.is_maximized();
    let login_data_dir = resolve_default_data_dir().join("webview2-login");
    let _ = std::fs::create_dir_all(&login_data_dir);
    let mut login_web_context = WebContext::new(Some(login_data_dir));
    let mut login_win: Option<LoginWindow> = None;

    event_loop.run(move |event, target, control_flow| {
        // 保持托盘实例在事件循环生命周期内不被销毁
        let _ = &_tray_icon;
        *control_flow = ControlFlow::Wait;

        match event {
            Event::UserEvent(UserEvent::TrayClick) => {
                if !window.is_visible() || window.is_minimized() {
                    show_and_focus_window(&window);
                } else {
                    window.set_visible(false);
                }
            }
            Event::UserEvent(UserEvent::MenuAction(id)) => match id.as_str() {
                "show" => show_and_focus_window(&window),
                "hide" => window.set_visible(false),
                "engine:start" => {
                    let eng = engine.clone();
                    let proxy = engine_proxy.clone();
                    runtime.spawn(async move {
                        let _ = eng.start().await;
                        let _ = proxy.send_event(UserEvent::EngineChanged);
                    });
                }
                "engine:stop" => {
                    let eng = engine.clone();
                    let proxy = engine_proxy.clone();
                    runtime.spawn(async move {
                        let _ = eng.stop().await;
                        let _ = proxy.send_event(UserEvent::EngineChanged);
                    });
                }
                s if s.starts_with("nav:") => {
                    let view = &s[4..];
                    show_and_focus_window(&window);
                    if matches!(view, "rustplus" | "player" | "translate" | "bot" | "instrument" | "models") {
                        let script = format!(
                            "window.dispatchEvent(new CustomEvent('scrapbox:navigate', {{ detail: {{ view: '{view}' }} }}));"
                        );
                        let _ = webview.evaluate_script(&script);
                    }
                }
                "quit" => {
                    login_win = None;
                    shutdown_services(&runtime, &handoff, &midi, &engine, &fcm, &rustplus);
                    *control_flow = ControlFlow::Exit;
                }
                _ => {}
            },
            Event::UserEvent(UserEvent::EngineChanged) => {
                let _ = webview.evaluate_script(
                    "window.dispatchEvent(new CustomEvent('scrapbox:engine-changed'));",
                );
            }
            Event::UserEvent(UserEvent::Ipc(cmd)) => match cmd.as_str() {
                "win:drag" => {
                    let _ = window.drag_window();
                }
                "win:minimize" => window.set_minimized(true),
                "win:toggle-max" => {
                    let next = !window.is_maximized();
                    window.set_maximized(next);
                    last_maximized = next;
                    emit_window_state(&webview, next);
                }
                "win:hide" | "win:hide-tray" => window.set_visible(false),
                "win:quit" => {
                    login_win = None;
                    shutdown_services(&runtime, &handoff, &midi, &engine, &fcm, &rustplus);
                    *control_flow = ControlFlow::Exit;
                }
                "app:restart" => {
                    login_win = None;
                    shutdown_services(&runtime, &handoff, &midi, &engine, &fcm, &rustplus);
                    if let Ok(exe) = std::env::current_exe() {
                        let _ = std::process::Command::new(exe).spawn();
                    }
                    *control_flow = ControlFlow::Exit;
                }
                "rustplus:open-login" => {
                    if let Some(ref lw) = login_win {
                        show_and_focus_window(&lw.window);
                    } else {
                        let mut lb = WindowBuilder::new()
                            .with_title("ScrapBox — Steam / Rust+ 登录")
                            .with_inner_size(LogicalSize::new(540.0, 720.0))
                            .with_theme(Some(Theme::Dark));
                        if let Some(icon) = login_window_icon.clone() {
                            lb = lb.with_window_icon(Some(icon));
                        }
                        if let Ok(w) = lb.build(target) {
                            let proxy = login_ipc_proxy.clone();
                            let built = WebViewBuilder::new_with_web_context(&mut login_web_context)
                                .with_url(RUSTPLUS_LOGIN_URL)
                                .with_background_color((21, 21, 20, 255))
                                .with_initialization_script(RUSTPLUS_LOGIN_INIT_SCRIPT)
                                .with_ipc_handler(move |req| {
                                    let _ =
                                        proxy.send_event(UserEvent::LoginCaptured(req.into_body()));
                                })
                                .with_new_window_req_handler(|url, _features| {
                                    if is_allowed_login_url(&url) {
                                        NewWindowResponse::Allow
                                    } else {
                                        NewWindowResponse::Deny
                                    }
                                })
                                .with_navigation_handler(|url| is_allowed_login_url(&url))
                                .build(&w);
                            if let Ok(wv) = built {
                                login_win = Some(LoginWindow {
                                    webview: wv,
                                    window: w,
                                });
                            }
                        }
                    }
                }
                s if s.starts_with("win:zoom:") => {
                    if let Ok(factor) = s["win:zoom:".len()..].trim().parse::<f64>() {
                        if factor.is_finite() {
                            let _ = webview.zoom(factor.clamp(0.75, 1.5));
                        }
                    }
                }
                other => {
                    if let Some(dir) = parse_resize_direction(other) {
                        let _ = window.drag_resize_window(dir);
                    }
                }
            },
            Event::UserEvent(UserEvent::LoginCaptured(raw)) => {
                if rustplus.import_raw_text(&raw).is_ok() {
                    fcm.notify_credentials_updated();
                    login_win = None;
                    show_and_focus_window(&window);
                    let _ = webview.evaluate_script(
                        "window.dispatchEvent(new CustomEvent('scrapbox:rustplus-auth-captured', { detail: { ok: true } }));",
                    );
                }
            }
            Event::WindowEvent {
                event: WindowEvent::Resized(_),
                window_id,
                ..
            } if window_id == window.id() => {
                let maximized = window.is_maximized();
                if maximized != last_maximized {
                    last_maximized = maximized;
                    emit_window_state(&webview, maximized);
                }
            }
            Event::WindowEvent {
                event: WindowEvent::CloseRequested,
                window_id,
                ..
            } => {
                if login_win.as_ref().is_some_and(|lw| lw.window.id() == window_id) {
                    login_win = None;
                } else if _tray_icon.is_none() {
                    login_win = None;
                    shutdown_services(&runtime, &handoff, &midi, &engine, &fcm, &rustplus);
                    *control_flow = ControlFlow::Exit;
                } else {
                    show_and_focus_window(&window);
                    let _ = webview.evaluate_script(
                        "window.dispatchEvent(new CustomEvent('scrapbox:close-request'));",
                    );
                }
            }
            Event::LoopDestroyed => {
                minimap.shutdown();
                shutdown_services(&runtime, &handoff, &midi, &engine, &fcm, &rustplus);
            }
            _ => {}
        }
    });
}

#[cfg(test)]
mod tests {
    use super::{is_allowed_login_url, is_same_origin, parse_resize_direction};
    use tao::window::ResizeDirection;

    #[test]
    fn login_url_whitelist_allows_official_subdomains_and_blocks_spoofs() {
        assert!(is_allowed_login_url("about:blank"));
        assert!(is_allowed_login_url("https://companion-rust.facepunch.com/login"));
        assert!(is_allowed_login_url("https://AUTH.FACEPUNCH.COM/callback"));
        assert!(is_allowed_login_url("https://steamcommunity.com/openid/login"));
        assert!(is_allowed_login_url("https://www.steamcommunity.com/openid/login"));
        assert!(is_allowed_login_url("https://store.steampowered.com/login/"));
        assert!(is_allowed_login_url("https://login.steampowered.com/jwt"));

        assert!(!is_allowed_login_url("http://companion-rust.facepunch.com/login"));
        assert!(!is_allowed_login_url("https://evil-steamcommunity.com/phish"));
        assert!(!is_allowed_login_url("https://facepunch.com.evil.example/login"));
        assert!(!is_allowed_login_url("javascript:alert(1)"));
    }

    #[test]
    fn same_origin_check_prevents_port_or_host_prefix_spoofing() {
        assert!(is_same_origin("http://127.0.0.1:14259/", "http://127.0.0.1:14259"));
        assert!(is_same_origin("http://127.0.0.1:14259/assets/app.js", "http://127.0.0.1:14259"));
        assert!(!is_same_origin("http://127.0.0.1:142590/", "http://127.0.0.1:14259"));
        assert!(!is_same_origin("http://127.0.0.1:14259.evil.com/", "http://127.0.0.1:14259"));
        assert!(!is_same_origin("https://127.0.0.1:14259/", "http://127.0.0.1:14259"));
    }

    #[test]
    fn resize_direction_mapping_is_exact() {
        assert!(matches!(parse_resize_direction("win:resize:nw"), Some(ResizeDirection::NorthWest)));
        assert!(matches!(parse_resize_direction("win:resize:se"), Some(ResizeDirection::SouthEast)));
        assert!(parse_resize_direction("win:resize:unknown").is_none());
    }

    #[test]
    fn tray_labels_localized_for_zh_en_ru() {
        let zh = super::tray_labels("zh-CN");
        assert_eq!(zh.engine_start, "启动本机模型");
        assert_eq!(zh.engine_stop, "关闭本机模型");

        let en = super::tray_labels("en");
        assert_eq!(en.engine_start, "Start Local Model");
        assert_eq!(en.engine_stop, "Stop Local Model");

        let ru = super::tray_labels("ru");
        assert_eq!(ru.engine_start, "Запустить локальную модель");
        assert_eq!(ru.engine_stop, "Остановить локальную модель");
    }
}
