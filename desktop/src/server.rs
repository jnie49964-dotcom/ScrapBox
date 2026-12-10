use crate::app_settings::{AppSettingsManager, AppSettingsPatch};
use crate::game_watcher::GameWatcher;
use crate::local_engine::{LocalEngineManager, TranslateOptions};
use crate::midi_player::MidiPlayerManager;
use crate::minimap_overlay::{MinimapConfig, MinimapManager};
use crate::rustplus::{CredentialPatch, RustPlusManager};
use crate::rustplus_bot::{BotConfig, RustPlusBot};
use crate::rustplus_fcm::FcmPushManager;
use crate::steam;
use crate::translator::{
    CustomApiTestRequest, TranslateConfigPatch, TranslatorService, UnifiedTranslateRequest,
};
use bytes::Bytes;
use http::header::{
    HeaderMap, HeaderName, HeaderValue, ACCESS_CONTROL_ALLOW_HEADERS, ACCESS_CONTROL_ALLOW_METHODS,
    ACCESS_CONTROL_ALLOW_ORIGIN, CONTENT_LENGTH, CONTENT_TYPE, HOST, ORIGIN, VARY,
};
use http::{Method, Request, Response, StatusCode};
use http_body_util::{BodyExt, Full, LengthLimitError, Limited};
use hyper::body::Incoming;
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper_util::rt::TokioIo;
use serde::Serialize;
use std::convert::Infallible;
use std::net::SocketAddr;
use std::sync::Arc;
#[cfg(windows)]
use std::sync::OnceLock;
use tokio::net::TcpListener;

mod embedded_assets {
    include!(concat!(env!("OUT_DIR"), "/embedded_assets.rs"));
}

#[derive(Clone)]
pub struct AppState {
    pub http: reqwest::Client,
    pub engine: LocalEngineManager,
    pub translator: TranslatorService,
    pub rustplus: RustPlusManager,
    pub watcher: GameWatcher,
    pub fcm: FcmPushManager,
    pub bot: RustPlusBot,
    pub app_settings: AppSettingsManager,
    pub midi: MidiPlayerManager,
    pub minimap: MinimapManager,
}

fn json_response<T: Serialize>(status: StatusCode, payload: &T) -> Response<Full<Bytes>> {
    let body = serde_json::to_vec(payload).unwrap_or_else(|_| b"{}".to_vec());
    Response::builder()
        .status(status)
        .header("Content-Type", "application/json; charset=utf-8")
        .header("Cache-Control", "no-store")
        .body(Full::new(Bytes::from(body)))
        .unwrap()
}

fn error_json(status: StatusCode, err: &str) -> Response<Full<Bytes>> {
    json_response(status, &serde_json::json!({ "ok": false, "error": err }))
}

const MAX_JSON_BODY_BYTES: usize = 3 * 1024 * 1024;

async fn read_limited_body(body: Incoming) -> Result<Bytes, Response<Full<Bytes>>> {
    let limited = Limited::new(body, MAX_JSON_BODY_BYTES);
    match limited.collect().await {
        Ok(collected) => Ok(collected.to_bytes()),
        Err(err) => {
            if err.is::<LengthLimitError>() || err.downcast_ref::<LengthLimitError>().is_some() {
                Err(error_json(StatusCode::PAYLOAD_TOO_LARGE, "payload_too_large"))
            } else {
                Ok(Bytes::new())
            }
        }
    }
}

/// 校验 HTTP Host 头是否为本机回环（127.0.0.1 或 localhost，可带端口）
fn is_valid_local_host(host: &str) -> bool {
    let h = host.trim().to_ascii_lowercase();
    let name = match h.split_once(':') {
        Some((n, port_str)) => {
            if port_str.is_empty() || port_str.parse::<u16>().is_err() {
                return false;
            }
            n
        }
        None => h.as_str(),
    };
    name == "127.0.0.1" || name == "localhost"
}

fn has_json_content_type(headers: &HeaderMap) -> bool {
    headers
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|ct| ct.to_ascii_lowercase().contains("application/json"))
}

/// 校验 /api/* 请求的 Host、Origin、Sec-Fetch-Site 与 Content-Type 安全策略
fn validate_api_request_headers(
    method: &Method,
    headers: &HeaderMap,
) -> Result<Option<String>, Response<Full<Bytes>>> {
    let host_ok = headers
        .get(HOST)
        .and_then(|v| v.to_str().ok())
        .is_some_and(is_valid_local_host);
    if !host_ok {
        return Err(error_json(StatusCode::FORBIDDEN, "forbidden_host"));
    }

    let origin = allowed_cors_origin(headers);
    if headers.contains_key(ORIGIN) && origin.is_none() {
        return Err(error_json(StatusCode::FORBIDDEN, "forbidden_origin"));
    }

    let is_cross_site = headers
        .get("sec-fetch-site")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.trim().eq_ignore_ascii_case("cross-site"));
    if is_cross_site && origin.is_none() {
        return Err(error_json(StatusCode::FORBIDDEN, "forbidden_cross_site"));
    }

    if *method == Method::POST || *method == Method::DELETE {
        if let Some(ct_val) = headers.get(CONTENT_TYPE) {
            let ct_ok = ct_val
                .to_str()
                .ok()
                .is_some_and(|s| s.to_ascii_lowercase().contains("application/json"));
            if !ct_ok {
                return Err(error_json(
                    StatusCode::UNSUPPORTED_MEDIA_TYPE,
                    "unsupported_media_type",
                ));
            }
        } else if let Some(cl_val) = headers.get(CONTENT_LENGTH) {
            let len = cl_val
                .to_str()
                .ok()
                .and_then(|s| s.trim().parse::<u64>().ok())
                .unwrap_or(0);
            if len > 0 {
                return Err(error_json(
                    StatusCode::UNSUPPORTED_MEDIA_TYPE,
                    "unsupported_media_type",
                ));
            }
        }
    }

    Ok(origin)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemInfoResponse {
    pub ok: bool,
    pub os: &'static str,
    pub cpu_model: String,
    pub cpu_threads: usize,
    pub avx2_supported: bool,
    pub total_ram_mb: u64,
    pub available_ram_mb: u64,
    pub gpu_name: Option<String>,
    pub system_locale: String,
    pub resolved_ui_lang: String,
}

#[cfg(windows)]
#[repr(C)]
struct MemoryStatusEx {
    dw_length: u32,
    dw_memory_load: u32,
    ull_total_phys: u64,
    ull_avail_phys: u64,
    ull_total_page_file: u64,
    ull_avail_page_file: u64,
    ull_total_virtual: u64,
    ull_avail_virtual: u64,
    ull_avail_extended_virtual: u64,
}

#[cfg(windows)]
#[link(name = "kernel32")]
extern "system" {
    fn GlobalMemoryStatusEx(lp_buffer: *mut MemoryStatusEx) -> i32;
    fn GetUserDefaultUILanguage() -> u16;
    fn GetUserDefaultLocaleName(lp_locale_name: *mut u16, cch_locale_name: i32) -> i32;
}

/// 将 Windows LANGID 映射到前端严格支持的三种界面语言（zh-CN / ru / en）
#[cfg(any(windows, test))]
pub fn resolve_ui_lang_from_langid(langid: u16) -> &'static str {
    match langid & 0x03ff {
        0x04 => "zh-CN",
        0x19 => "ru",
        _ => "en",
    }
}

#[cfg(windows)]
fn query_ram_mb() -> (u64, u64) {
    unsafe {
        let mut status: MemoryStatusEx = core::mem::zeroed();
        status.dw_length = core::mem::size_of::<MemoryStatusEx>() as u32;
        if GlobalMemoryStatusEx(&mut status) != 0 {
            (
                status.ull_total_phys / (1024 * 1024),
                status.ull_avail_phys / (1024 * 1024),
            )
        } else {
            (0, 0)
        }
    }
}

#[cfg(not(windows))]
fn query_ram_mb() -> (u64, u64) {
    (0, 0)
}

#[cfg(windows)]
fn cached_cpu_model() -> String {
    static CPU_MODEL: OnceLock<String> = OnceLock::new();
    CPU_MODEL
        .get_or_init(|| {
            winreg::RegKey::predef(winreg::enums::HKEY_LOCAL_MACHINE)
                .open_subkey(r"HARDWARE\DESCRIPTION\System\CentralProcessor\0")
                .and_then(|k| k.get_value::<String, _>("ProcessorNameString"))
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .or_else(|| {
                    std::env::var("PROCESSOR_IDENTIFIER")
                        .ok()
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty())
                })
                .unwrap_or_else(|| std::env::consts::ARCH.to_string())
        })
        .clone()
}

#[cfg(not(windows))]
fn cached_cpu_model() -> String {
    std::env::consts::ARCH.to_string()
}

#[cfg(windows)]
fn cached_gpu_name() -> Option<String> {
    static GPU_NAME: OnceLock<Option<String>> = OnceLock::new();
    GPU_NAME
        .get_or_init(|| {
            let mut gpu_candidates: Vec<String> = Vec::new();
            if let Ok(base) = winreg::RegKey::predef(winreg::enums::HKEY_LOCAL_MACHINE).open_subkey(
                r"SYSTEM\CurrentControlSet\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}",
            ) {
                for idx in ["0000", "0001", "0002", "0003", "0004"] {
                    if let Ok(sub) = base.open_subkey(idx) {
                        if let Ok(desc) = sub.get_value::<String, _>("DriverDesc") {
                            let clean = desc.trim().to_string();
                            if !clean.is_empty()
                                && !clean.to_ascii_lowercase().contains("microsoft basic display adapter")
                            {
                                gpu_candidates.push(clean);
                            }
                        }
                    }
                }
            }

            gpu_candidates
                .iter()
                .find(|n| {
                    let l = n.to_ascii_lowercase();
                    l.contains("nvidia")
                        || l.contains("geforce")
                        || l.contains("radeon")
                        || l.contains("amd")
                        || l.contains("arc")
                })
                .cloned()
                .or_else(|| gpu_candidates.into_iter().next())
        })
        .clone()
}

#[cfg(not(windows))]
fn cached_gpu_name() -> Option<String> {
    None
}

#[cfg(windows)]
pub fn detect_system_locale_and_ui_lang() -> (String, &'static str) {
    let langid = unsafe { GetUserDefaultUILanguage() };
    let resolved_ui_lang = resolve_ui_lang_from_langid(langid);

    let mut buf = [0u16; 85];
    let len = unsafe { GetUserDefaultLocaleName(buf.as_mut_ptr(), buf.len() as i32) };
    let system_locale = if len > 1 {
        let slice_len = (len as usize).saturating_sub(1).min(buf.len());
        let raw = String::from_utf16_lossy(&buf[..slice_len]).trim().to_string();
        if raw.is_empty() {
            None
        } else {
            Some(raw)
        }
    } else {
        None
    }
    .unwrap_or_else(|| match resolved_ui_lang {
        "zh-CN" => "zh-CN".to_string(),
        "ru" => "ru-RU".to_string(),
        _ => "en-US".to_string(),
    });

    (system_locale, resolved_ui_lang)
}

#[cfg(not(windows))]
pub fn detect_system_locale_and_ui_lang() -> (String, &'static str) {
    ("en-US".to_string(), "en")
}

pub fn collect_system_info() -> SystemInfoResponse {
    let cpu_threads = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(1);
    #[cfg(any(target_arch = "x86", target_arch = "x86_64"))]
    let avx2_supported = std::arch::is_x86_feature_detected!("avx2");
    #[cfg(not(any(target_arch = "x86", target_arch = "x86_64")))]
    let avx2_supported = false;

    let (total_ram_mb, available_ram_mb) = query_ram_mb();
    let cpu_model = cached_cpu_model();
    let gpu_name = cached_gpu_name();
    let (system_locale, resolved_ui_lang) = detect_system_locale_and_ui_lang();

    SystemInfoResponse {
        ok: true,
        os: std::env::consts::OS,
        cpu_model,
        cpu_threads,
        avx2_supported,
        total_ram_mb,
        available_ram_mb,
        gpu_name,
        system_locale,
        resolved_ui_lang: resolved_ui_lang.to_string(),
    }
}

/// 判断本地回环 Origin 是否严格匹配目标前缀（避免 `http://localhost.evil.com` 等前缀绕过）
fn is_loopback_origin(origin: &str, prefix: &str) -> bool {
    origin
        .strip_prefix(prefix)
        .is_some_and(|rest| rest.is_empty() || rest.starts_with(':') || rest.starts_with('/'))
}

/// 检查请求头中的 `Origin`，仅放行 Chrome 扩展及本地回环来源
fn allowed_cors_origin(headers: &HeaderMap) -> Option<String> {
    let origin = headers.get(ORIGIN).and_then(|v| v.to_str().ok())?;
    let allowed = origin.starts_with("chrome-extension://")
        || is_loopback_origin(origin, "http://127.0.0.1")
        || is_loopback_origin(origin, "http://localhost");
    if allowed {
        Some(origin.to_string())
    } else {
        None
    }
}

/// 按白名单来源向 HTTP 响应注入 CORS 及私有网络访问（PNA）响应头
fn apply_cors(mut resp: Response<Full<Bytes>>, origin: Option<&str>) -> Response<Full<Bytes>> {
    if let Some(o) = origin {
        if let Ok(origin_val) = HeaderValue::from_str(o) {
            let headers = resp.headers_mut();
            headers.insert(ACCESS_CONTROL_ALLOW_ORIGIN, origin_val);
            headers.insert(
                ACCESS_CONTROL_ALLOW_METHODS,
                HeaderValue::from_static("GET, POST, DELETE, OPTIONS"),
            );
            headers.insert(
                ACCESS_CONTROL_ALLOW_HEADERS,
                HeaderValue::from_static("Content-Type"),
            );
            headers.insert(
                HeaderName::from_static("access-control-allow-private-network"),
                HeaderValue::from_static("true"),
            );
            headers.insert(VARY, HeaderValue::from_static("Origin"));
        }
    }
    resp
}

async fn handle_request(
    req: Request<Incoming>,
    state: Arc<AppState>,
) -> Result<Response<Full<Bytes>>, Infallible> {
    let method = req.method().clone();
    let path = req.uri().path().to_string();
    let query_str = req.uri().query().unwrap_or("").to_string();

    if path.starts_with("/api/") {
        let origin = match validate_api_request_headers(&method, req.headers()) {
            Ok(o) => o,
            Err(resp) => return Ok(resp),
        };

        if method == Method::OPTIONS {
            return Ok(apply_cors(
                Response::builder()
                    .status(StatusCode::NO_CONTENT)
                    .body(Full::new(Bytes::new()))
                    .unwrap(),
                origin.as_deref(),
            ));
        }

        let body_json = if method == Method::POST || method == Method::DELETE {
            let has_json_ct = has_json_content_type(req.headers());
            let body_bytes = match read_limited_body(req.into_body()).await {
                Ok(b) => b,
                Err(resp) => return Ok(apply_cors(resp, origin.as_deref())),
            };
            if !has_json_ct && !body_bytes.is_empty() {
                return Ok(apply_cors(
                    error_json(StatusCode::UNSUPPORTED_MEDIA_TYPE, "unsupported_media_type"),
                    origin.as_deref(),
                ));
            }
            if body_bytes.is_empty() {
                serde_json::json!({})
            } else {
                serde_json::from_slice(&body_bytes).unwrap_or_else(|_| serde_json::json!({}))
            }
        } else {
            serde_json::json!({})
        };

        if let Some(sub) = path.strip_prefix("/api/midi") {
            let resp = handle_midi(method, sub, body_json, &state.midi);
            return Ok(apply_cors(resp, origin.as_deref()));
        }

        if let Some(sub) = path.strip_prefix("/api/minimap") {
            let resp = handle_minimap(method, sub, body_json, &state.minimap).await;
            return Ok(apply_cors(resp, origin.as_deref()));
        }

        if path == "/api/app-settings" {
            let resp = match method {
                Method::GET => json_response(StatusCode::OK, &state.app_settings.get_public()),
                Method::POST => {
                    let patch: AppSettingsPatch =
                        serde_json::from_value(body_json).unwrap_or_default();
                    match state.app_settings.update_config(patch) {
                        Ok(pub_cfg) => json_response(StatusCode::OK, &pub_cfg),
                        Err(err) => error_json(StatusCode::BAD_REQUEST, &err),
                    }
                }
                _ => error_json(StatusCode::METHOD_NOT_ALLOWED, "method_not_allowed"),
            };
            return Ok(apply_cors(resp, origin.as_deref()));
        }

        if path == "/api/rustplus/archive" && method == Method::GET {
            let summary = state.app_settings.get_archive_summary(60);
            return Ok(apply_cors(
                json_response(StatusCode::OK, &summary),
                origin.as_deref(),
            ));
        }

        if path == "/api/rustplus/archive/open" && method == Method::POST {
            let resp = match state.app_settings.open_archive_dir() {
                Ok(dir) => json_response(StatusCode::OK, &serde_json::json!({ "ok": true, "dir": dir })),
                Err(err) => error_json(StatusCode::INTERNAL_SERVER_ERROR, &err),
            };
            return Ok(apply_cors(resp, origin.as_deref()));
        }

        if path == "/api/rustplus/archive/clear" && method == Method::POST {
            let summary = state.app_settings.clear_archive();
            return Ok(apply_cors(
                json_response(StatusCode::OK, &summary),
                origin.as_deref(),
            ));
        }

        if path == "/api/system-info" && method == Method::GET {
            let info = collect_system_info();
            return Ok(apply_cors(
                json_response(StatusCode::OK, &info),
                origin.as_deref(),
            ));
        }

        if path == "/api/steam-profile" {
            let mut q = String::new();
            for (k, v) in url::form_urlencoded::parse(query_str.as_bytes()) {
                if k == "q" {
                    q = v.into_owned();
                    break;
                }
            }
            let resp = steam::fetch_steam_profile(&state.http, &q).await;
            return Ok(apply_cors(
                json_response(StatusCode::OK, &resp),
                origin.as_deref(),
            ));
        }

        if let Some(sub) = path.strip_prefix("/api/local-engine") {
            let resp = handle_local_engine(method, sub, body_json, &state.engine).await;
            return Ok(apply_cors(resp, origin.as_deref()));
        }

        if let Some(sub) = path.strip_prefix("/api/translate") {
            let resp = handle_translate(method, sub, body_json, &state.translator).await;
            return Ok(apply_cors(resp, origin.as_deref()));
        }

        if let Some(sub) = path.strip_prefix("/api/rustplus") {
            let resp = handle_rustplus(
                method,
                sub,
                body_json,
                &state.rustplus,
                &state.watcher,
                &state.fcm,
                &state.bot,
            )
            .await;
            return Ok(apply_cors(resp, origin.as_deref()));
        }

        return Ok(apply_cors(
            error_json(StatusCode::NOT_FOUND, "not_found"),
            origin.as_deref(),
        ));
    }

    // 静态资源与 SPA 回退
    if method != Method::GET && method != Method::HEAD {
        return Ok(Response::builder()
            .status(StatusCode::METHOD_NOT_ALLOWED)
            .body(Full::new(Bytes::new()))
            .unwrap());
    }

    let lookup_path = if path == "/" || path.is_empty() {
        "/index.html"
    } else {
        path.as_str()
    };

    let exact_hit = embedded_assets::get_asset(lookup_path);
    if exact_hit.is_none() && lookup_path.starts_with("/assets/") {
        return Ok(Response::builder()
            .status(StatusCode::NOT_FOUND)
            .header("Content-Type", "text/plain; charset=utf-8")
            .body(Full::new(Bytes::from_static(b"Not Found")))
            .unwrap());
    }

    let is_immutable_asset = exact_hit.is_some() && lookup_path.starts_with("/assets/");
    let (mime, bytes) = exact_hit
        .or_else(|| embedded_assets::get_asset("/index.html"))
        .unwrap_or(("text/plain; charset=utf-8", b"index.html not found"));

    let body = if method == Method::HEAD {
        Bytes::new()
    } else {
        Bytes::from_static(bytes)
    };

    Ok(Response::builder()
        .status(StatusCode::OK)
        .header("Content-Type", mime)
        .header(
            "Cache-Control",
            if is_immutable_asset {
                "public, max-age=31536000, immutable"
            } else {
                "no-cache"
            },
        )
        .body(Full::new(body))
        .unwrap())
}

async fn handle_minimap(
    method: Method,
    sub: &str,
    body: serde_json::Value,
    minimap: &MinimapManager,
) -> Response<Full<Bytes>> {
    match (method, sub) {
        (Method::GET, "/status") => json_response(StatusCode::OK, &minimap.get_status()),
        (Method::GET, "/config") => json_response(StatusCode::OK, &minimap.get_config()),
        (Method::POST, "/config") => {
            let cfg: MinimapConfig = match serde_json::from_value(body) {
                Ok(c) => c,
                Err(_) => return error_json(StatusCode::BAD_REQUEST, "无效的小地图配置格式"),
            };
            let snap = minimap.update_config(cfg);
            json_response(StatusCode::OK, &snap)
        }
        (Method::POST, "/refresh-map") => {
            let force = body["force"].as_bool().unwrap_or(true);
            match minimap.refresh_map(force).await {
                Ok(snap) => json_response(StatusCode::OK, &snap),
                Err(err) => error_json(StatusCode::BAD_REQUEST, &err),
            }
        }
        _ => error_json(StatusCode::NOT_FOUND, "not_found"),
    }
}

fn handle_midi(
    method: Method,
    sub: &str,
    body: serde_json::Value,
    midi: &MidiPlayerManager,
) -> Response<Full<Bytes>> {
    match (method, sub) {
        (Method::GET, "/overview") => json_response(StatusCode::OK, &midi.get_overview(false)),
        (Method::POST, "/rescan") => json_response(StatusCode::OK, &midi.get_overview(true)),
        (Method::GET, "/status") => json_response(StatusCode::OK, &midi.get_playback_status()),
        (Method::POST, "/play") => {
            let song_id = body["songId"].as_str().unwrap_or("");
            let start_ms = body["startMs"].as_u64();
            let device_id = body["deviceId"].as_u64().map(|v| v as u32);
            let enabled_tracks = body["enabledTracks"].as_array().map(|arr| {
                arr.iter()
                    .filter_map(|v| v.as_u64().map(|n| n as usize))
                    .collect::<Vec<_>>()
            });
            match midi.play_song(song_id, start_ms, enabled_tracks, device_id) {
                Ok(st) => json_response(StatusCode::OK, &st),
                Err(err) => error_json(StatusCode::BAD_REQUEST, &err),
            }
        }
        (Method::POST, "/pause") => json_response(StatusCode::OK, &midi.toggle_pause()),
        (Method::POST, "/stop") => {
            midi.stop_sync();
            json_response(StatusCode::OK, &midi.get_playback_status())
        }
        (Method::POST, "/seek") => {
            let pos_ms = body["positionMs"].as_u64().unwrap_or(0);
            match midi.seek_ms(pos_ms) {
                Ok(st) => json_response(StatusCode::OK, &st),
                Err(err) => error_json(StatusCode::BAD_REQUEST, &err),
            }
        }
        (Method::POST, "/settings") => {
            let device_id = body["deviceId"].as_u64().map(|v| v as u32);
            let speed = body["speed"].as_f64().map(|v| v as f32);
            let transpose = body["transpose"].as_i64().map(|v| v as i8);
            let loop_mode = body["loopMode"].as_str().map(|s| s.to_string());
            let clamp_rust_range = body["clampRustRange"].as_bool();
            let enabled_tracks = body["enabledTracks"].as_array().map(|arr| {
                arr.iter()
                    .filter_map(|v| v.as_u64().map(|n| n as usize))
                    .collect::<Vec<_>>()
            });
            let custom_rust_dir = body["customRustDir"].as_str().map(|s| s.to_string());
            let ov = midi.update_settings(
                device_id,
                speed,
                transpose,
                loop_mode,
                clamp_rust_range,
                enabled_tracks,
                custom_rust_dir,
            );
            json_response(StatusCode::OK, &ov)
        }
        (Method::POST, "/import") => {
            let filename = body["filename"].as_str().unwrap_or("imported.mid");
            let data_b64 = body["dataBase64"].as_str().unwrap_or("");
            match midi.import_midi_base64(filename, data_b64) {
                Ok(song) => json_response(
                    StatusCode::OK,
                    &serde_json::json!({ "ok": true, "song": song, "overview": midi.get_overview(false) }),
                ),
                Err(err) => error_json(StatusCode::BAD_REQUEST, &err),
            }
        }
        (Method::POST, "/delete") => {
            let song_id = body["songId"].as_str().unwrap_or("");
            match midi.delete_song(song_id) {
                Ok(()) => json_response(StatusCode::OK, &midi.get_overview(false)),
                Err(err) => error_json(StatusCode::BAD_REQUEST, &err),
            }
        }
        (Method::POST, "/export") => {
            let song_id = body["songId"].as_str().unwrap_or("");
            let custom_name = body["customName"].as_str().map(|s| s.to_string());
            let enabled_tracks = body["enabledTracks"].as_array().map(|arr| {
                arr.iter()
                    .filter_map(|v| v.as_u64().map(|n| n as usize))
                    .collect::<Vec<_>>()
            });
            match midi.export_to_rust_dir(song_id, enabled_tracks, custom_name) {
                Ok((export_name, file_path)) => json_response(
                    StatusCode::OK,
                    &serde_json::json!({
                        "ok": true,
                        "exportName": export_name,
                        "filePath": file_path,
                        "overview": midi.get_overview(false)
                    }),
                ),
                Err(err) => error_json(StatusCode::BAD_REQUEST, &err),
            }
        }
        (Method::POST, "/open-rust-dir") => match midi.open_rust_instruments_dir() {
            Ok(dir) => json_response(StatusCode::OK, &serde_json::json!({ "ok": true, "dir": dir })),
            Err(err) => error_json(StatusCode::BAD_REQUEST, &err),
        },
        (Method::POST, "/setup-loopmidi") => match midi.setup_or_launch_loopmidi() {
            Ok((action, message)) => json_response(
                StatusCode::OK,
                &serde_json::json!({
                    "ok": true,
                    "action": action,
                    "message": message,
                    "overview": midi.get_overview(false),
                }),
            ),
            Err(err) => error_json(StatusCode::INTERNAL_SERVER_ERROR, &err),
        },
        _ => error_json(StatusCode::NOT_FOUND, "not_found"),
    }
}

async fn handle_local_engine(
    method: Method,
    sub: &str,
    body: serde_json::Value,
    mgr: &LocalEngineManager,
) -> Response<Full<Bytes>> {
    match (method, sub) {
        (Method::GET, "/status") => json_response(StatusCode::OK, &mgr.get_status().await),
        (Method::GET, "/deploy-progress") => {
            json_response(StatusCode::OK, &mgr.get_deploy_progress())
        }
        (Method::GET, "/env-progress") => {
            json_response(StatusCode::OK, &mgr.get_env_setup_progress())
        }
        (Method::POST, "/setup-env") => {
            let gw = body["gatewayUrl"].as_str().map(|s| s.to_string());
            json_response(StatusCode::OK, &mgr.start_env_setup(gw))
        }
        (Method::POST, "/deploy") => {
            let gw = body["gatewayUrl"].as_str().map(|s| s.to_string());
            let model_id = body["modelId"]
                .as_str()
                .or_else(|| body["filename"].as_str())
                .map(|s| s.to_string());
            let progress = mgr.start_deploy(gw, model_id);
            tokio::time::sleep(std::time::Duration::from_millis(30)).await;
            json_response(StatusCode::OK, &mgr.get_deploy_progress().max_or(progress))
        }
        (Method::POST, "/select-model") => {
            let model = body["modelId"]
                .as_str()
                .or_else(|| body["filename"].as_str())
                .unwrap_or("");
            match mgr.select_model(model).await {
                Ok(st) => json_response(StatusCode::OK, &st),
                Err(err) => error_json(StatusCode::BAD_REQUEST, &err),
            }
        }
        (Method::POST, "/cancel") => json_response(StatusCode::OK, &mgr.cancel_deploy()),
        (Method::POST, "/start") => match mgr.start().await {
            Ok(st) => json_response(StatusCode::OK, &st),
            Err(err) => error_json(StatusCode::INTERNAL_SERVER_ERROR, &err),
        },
        (Method::POST, "/stop") => json_response(StatusCode::OK, &mgr.stop().await),
        (Method::POST, "/restart") => match mgr.restart().await {
            Ok(st) => json_response(StatusCode::OK, &st),
            Err(err) => error_json(StatusCode::INTERNAL_SERVER_ERROR, &err),
        },
        (Method::POST, "/bench") => match mgr.bench().await {
            Ok(st) => json_response(StatusCode::OK, &st),
            Err(err) => error_json(StatusCode::INTERNAL_SERVER_ERROR, &err),
        },
        (Method::POST, "/compute-mode") => {
            let mode = body["computeMode"].as_str().unwrap_or("gpu");
            let idle_mins = body["idleUnloadMinutes"].as_u64().map(|v| v as u32);
            match mgr.set_compute_mode(mode, idle_mins).await {
                Ok(st) => json_response(StatusCode::OK, &st),
                Err(err) => error_json(StatusCode::INTERNAL_SERVER_ERROR, &err),
            }
        }
        (Method::POST, "/translate") => {
            let text = body["text"].as_str().unwrap_or("");
            let target_lang = body["targetLang"].as_str().unwrap_or("zh-CN");
            let mut opts: TranslateOptions =
                serde_json::from_value(body["options"].clone()).unwrap_or_default();
            if opts.source_lang.is_none() {
                opts.source_lang = body["sourceLang"].as_str().map(|s| s.to_string());
            }
            match mgr.translate_local(text, target_lang, &opts).await {
                Ok(data) => json_response(StatusCode::OK, &data),
                Err((code, msg)) => error_json(
                    StatusCode::from_u16(code).unwrap_or(StatusCode::BAD_GATEWAY),
                    msg,
                ),
            }
        }
        (Method::DELETE, "/model") => {
            let target = body["filename"]
                .as_str()
                .or_else(|| body["modelId"].as_str());
            json_response(StatusCode::OK, &mgr.remove_model(target).await)
        }
        _ => error_json(StatusCode::NOT_FOUND, "not_found"),
    }
}

async fn handle_translate(
    method: Method,
    sub: &str,
    body: serde_json::Value,
    translator: &TranslatorService,
) -> Response<Full<Bytes>> {
    match (method, sub) {
        (Method::GET, "/config") => json_response(StatusCode::OK, &translator.get_public_config()),
        (Method::POST, "/config") => {
            let patch: TranslateConfigPatch = serde_json::from_value(body).unwrap_or_default();
            match translator.update_config(patch) {
                Ok(cfg) => json_response(StatusCode::OK, &cfg),
                Err(err) => error_json(StatusCode::BAD_REQUEST, &err),
            }
        }
        (Method::POST, "/test-custom") => {
            let req: CustomApiTestRequest = serde_json::from_value(body).unwrap_or_default();
            let res = translator.test_custom_api(req).await;
            let status = if res.ok {
                StatusCode::OK
            } else {
                StatusCode::BAD_GATEWAY
            };
            json_response(status, &res)
        }
        (Method::POST, "" | "/") => {
            let req: UnifiedTranslateRequest = match serde_json::from_value(body) {
                Ok(v) => v,
                Err(_) => return error_json(StatusCode::BAD_REQUEST, "无效的翻译请求格式"),
            };
            let res = translator.translate(req).await;
            let status = if res.ok {
                StatusCode::OK
            } else {
                StatusCode::BAD_GATEWAY
            };
            json_response(status, &res)
        }
        _ => error_json(StatusCode::NOT_FOUND, "not_found"),
    }
}

async fn handle_rustplus(
    method: Method,
    sub: &str,
    body: serde_json::Value,
    mgr: &RustPlusManager,
    watcher: &GameWatcher,
    fcm: &FcmPushManager,
    bot: &RustPlusBot,
) -> Response<Full<Bytes>> {
    match (method, sub) {
        (Method::GET, "/state") => json_response(StatusCode::OK, &mgr.get_state()),
        (Method::GET, "/vault") => json_response(StatusCode::OK, &mgr.get_vault_status()),
        (Method::GET, "/game-status") => json_response(StatusCode::OK, &watcher.get_status()),
        (Method::GET, "/push-status") => json_response(StatusCode::OK, &fcm.get_status()),
        (Method::POST, "/push-retry") => json_response(StatusCode::OK, &fcm.retry_now()),
        (Method::POST, "/push-wake") => json_response(StatusCode::OK, &fcm.wake_for_pairing()),
        (Method::POST, "/push-mode") => {
            let mode = body["mode"].as_str().unwrap_or("auto");
            let gw = body["gatewayUrl"].as_str().map(|s| s.to_string());
            json_response(StatusCode::OK, &fcm.set_mode(mode, gw))
        }
        (Method::POST, "/relay-mode") => {
            let relay_mode = body["relayMode"].as_str().unwrap_or("auto");
            let gw = body["gatewayUrl"].as_str().map(|s| s.to_string());
            json_response(StatusCode::OK, &mgr.set_relay_mode(relay_mode, gw))
        }
        (Method::POST, "/auto-connect") => {
            let enabled = body["enabled"].as_bool().unwrap_or(true);
            json_response(StatusCode::OK, &watcher.set_auto_connect(enabled))
        }
        (Method::POST, "/switch") => {
            let key = body["key"].as_str().unwrap_or("").trim();
            match mgr.switch_server(key).await {
                Ok(st) => json_response(StatusCode::OK, &st),
                Err(err) => error_json(StatusCode::BAD_REQUEST, &err),
            }
        }
        (Method::DELETE, "/servers") => {
            let key = body["key"].as_str().unwrap_or("").trim();
            let servers = mgr.remove_saved_server(key);
            json_response(StatusCode::OK, &serde_json::json!({ "servers": servers }))
        }
        (Method::POST, "/credentials") => {
            let patch: CredentialPatch = serde_json::from_value(body).unwrap_or_default();
            let vault = mgr.save_credentials(patch);
            fcm.notify_credentials_updated();
            json_response(StatusCode::OK, &vault)
        }
        (Method::POST, "/parse") => {
            let raw = body["raw"].as_str().unwrap_or("");
            match mgr.import_raw_text(raw) {
                Ok((vault, parsed_fields, missing_fields)) => {
                    fcm.notify_credentials_updated();
                    json_response(
                        StatusCode::OK,
                        &serde_json::json!({
                            "vault": vault,
                            "parsedFields": parsed_fields,
                            "missingFields": missing_fields,
                        }),
                    )
                }
                Err(err) => error_json(StatusCode::BAD_REQUEST, &err),
            }
        }
        (Method::DELETE, "/vault") => {
            let cleared = mgr.clear_vault().await;
            let _ = fcm.reset().await;
            json_response(StatusCode::OK, &cleared)
        }
        (Method::POST, "/connect") => match mgr.connect().await {
            Ok(st) => json_response(StatusCode::OK, &st),
            Err(err) => error_json(StatusCode::BAD_REQUEST, &err),
        },
        (Method::POST, "/disconnect") => json_response(StatusCode::OK, &mgr.disconnect().await),
        (Method::POST, "/refresh") => json_response(StatusCode::OK, &mgr.refresh().await),
        (Method::POST, "/send") => {
            let message = body["message"].as_str().unwrap_or("");
            let channel = body["channel"].as_str().unwrap_or("auto");
            match mgr.send_message(message, channel).await {
                Ok(res) => json_response(StatusCode::OK, &res),
                Err(err) => error_json(StatusCode::BAD_REQUEST, &err),
            }
        }
        (Method::GET, "/bot/status") => json_response(StatusCode::OK, &bot.get_status_snapshot()),
        (Method::GET, "/bot/config") => json_response(StatusCode::OK, &bot.get_config()),
        (Method::POST, "/bot/config") => {
            let cfg: BotConfig = match serde_json::from_value(body) {
                Ok(c) => c,
                Err(_) => return error_json(StatusCode::BAD_REQUEST, "无效的播报配置格式"),
            };
            let saved = bot.update_config(cfg);
            json_response(StatusCode::OK, &saved)
        }
        (Method::POST, "/bot/test") => {
            let kind = body["kind"].as_str().unwrap_or("server");
            let custom_msg = body["message"].as_str();
            let channel_override = body["channel"].as_str();
            match bot
                .send_test_broadcast(kind, custom_msg, channel_override)
                .await
            {
                Ok(res) => json_response(StatusCode::OK, &res),
                Err(err) => error_json(StatusCode::BAD_REQUEST, &err),
            }
        }
        (Method::POST, "/bot/clear-logs") => {
            bot.clear_logs();
            json_response(StatusCode::OK, &serde_json::json!({ "ok": true }))
        }
        _ => error_json(StatusCode::NOT_FOUND, "not_found"),
    }
}

trait ProgressFallback {
    fn max_or(self, fallback: Self) -> Self;
}

impl ProgressFallback for crate::local_engine::DeployProgress {
    fn max_or(self, fallback: Self) -> Self {
        if self.stage == "idle" && !self.cancelled && fallback.stage != "idle" {
            fallback
        } else {
            self
        }
    }
}

/// 优先绑定固定端口 14259（保证 localStorage 持久化跨重启一致），被占用时回退其它本地端口
pub async fn bind_local_server() -> (u16, TcpListener) {
    for port in 14259u16..=14270u16 {
        let addr: SocketAddr = ([127, 0, 0, 1], port).into();
        if let Ok(listener) = TcpListener::bind(addr).await {
            return (port, listener);
        }
    }
    let fallback: SocketAddr = ([127, 0, 0, 1], 0).into();
    let listener = TcpListener::bind(fallback)
        .await
        .expect("无法绑定本地 HTTP 监听端口");
    let port = listener.local_addr().unwrap().port();
    (port, listener)
}

/// 启动本地 HTTP 服务接收循环
pub async fn serve(listener: TcpListener, state: Arc<AppState>) {
    loop {
        let Ok((stream, _)) = listener.accept().await else {
            continue;
        };
        let state = state.clone();
        tokio::spawn(async move {
            let io = TokioIo::new(stream);
            let service = service_fn(move |req| handle_request(req, state.clone()));
            let _ = http1::Builder::new().serve_connection(io, service).await;
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn headers_with_origin(origin: Option<&str>) -> HeaderMap {
        let mut map = HeaderMap::new();
        if let Some(val) = origin {
            map.insert(ORIGIN, HeaderValue::from_str(val).unwrap());
        }
        map
    }

    #[test]
    fn allowed_cors_origin_accepts_extension_and_loopback() {
        assert_eq!(
            allowed_cors_origin(&headers_with_origin(Some("chrome-extension://abcdefg"))),
            Some("chrome-extension://abcdefg".to_string())
        );
        assert_eq!(
            allowed_cors_origin(&headers_with_origin(Some("http://127.0.0.1:1425"))),
            Some("http://127.0.0.1:1425".to_string())
        );
        assert_eq!(
            allowed_cors_origin(&headers_with_origin(Some("http://localhost:3000"))),
            Some("http://localhost:3000".to_string())
        );
    }

    #[test]
    fn allowed_cors_origin_rejects_untrusted_or_missing() {
        assert_eq!(
            allowed_cors_origin(&headers_with_origin(Some("https://evil.example"))),
            None
        );
        assert_eq!(
            allowed_cors_origin(&headers_with_origin(Some("http://192.168.1.1"))),
            None
        );
        assert_eq!(
            allowed_cors_origin(&headers_with_origin(Some("http://localhost.evil.example"))),
            None
        );
        assert_eq!(allowed_cors_origin(&headers_with_origin(None)), None);
    }

    #[test]
    fn apply_cors_sets_and_omits_headers_correctly() {
        let base_resp = || {
            Response::builder()
                .status(StatusCode::NO_CONTENT)
                .body(Full::new(Bytes::new()))
                .unwrap()
        };

        let allowed_resp = apply_cors(base_resp(), Some("chrome-extension://abcdefg"));
        assert_eq!(
            allowed_resp
                .headers()
                .get(ACCESS_CONTROL_ALLOW_ORIGIN)
                .and_then(|v| v.to_str().ok()),
            Some("chrome-extension://abcdefg")
        );
        assert_eq!(
            allowed_resp
                .headers()
                .get("Access-Control-Allow-Private-Network")
                .and_then(|v| v.to_str().ok()),
            Some("true")
        );
        assert_eq!(
            allowed_resp
                .headers()
                .get(ACCESS_CONTROL_ALLOW_METHODS)
                .and_then(|v| v.to_str().ok()),
            Some("GET, POST, DELETE, OPTIONS")
        );
        assert_eq!(
            allowed_resp
                .headers()
                .get(ACCESS_CONTROL_ALLOW_HEADERS)
                .and_then(|v| v.to_str().ok()),
            Some("Content-Type")
        );
        assert_eq!(
            allowed_resp
                .headers()
                .get(VARY)
                .and_then(|v| v.to_str().ok()),
            Some("Origin")
        );

        let blocked_resp = apply_cors(base_resp(), None);
        assert!(blocked_resp.headers().get(ACCESS_CONTROL_ALLOW_ORIGIN).is_none());
        assert!(blocked_resp
            .headers()
            .get("Access-Control-Allow-Private-Network")
            .is_none());
    }

    #[test]
    fn max_json_body_limit_is_3mb() {
        assert_eq!(MAX_JSON_BODY_BYTES, 3 * 1024 * 1024);
    }

    #[test]
    fn api_security_blocks_csrf_origin_bad_host_and_non_json_posts() {
        // 非白名单 Origin 应直接返回 403
        let mut bad_origin_headers = HeaderMap::new();
        bad_origin_headers.insert(HOST, HeaderValue::from_static("127.0.0.1:14259"));
        bad_origin_headers.insert(ORIGIN, HeaderValue::from_static("https://evil.example"));
        let err_origin = validate_api_request_headers(&Method::GET, &bad_origin_headers).unwrap_err();
        assert_eq!(err_origin.status(), StatusCode::FORBIDDEN);

        // Sec-Fetch-Site: cross-site 且无白名单 Origin 应返回 403
        let mut cross_site_headers = HeaderMap::new();
        cross_site_headers.insert(HOST, HeaderValue::from_static("localhost:14259"));
        cross_site_headers.insert(
            HeaderName::from_static("sec-fetch-site"),
            HeaderValue::from_static("cross-site"),
        );
        let err_cross = validate_api_request_headers(&Method::POST, &cross_site_headers).unwrap_err();
        assert_eq!(err_cross.status(), StatusCode::FORBIDDEN);

        // 非本地 Host 应返回 403（防 DNS Rebinding）
        let mut bad_host_headers = HeaderMap::new();
        bad_host_headers.insert(HOST, HeaderValue::from_static("evil.local:14259"));
        let err_host = validate_api_request_headers(&Method::GET, &bad_host_headers).unwrap_err();
        assert_eq!(err_host.status(), StatusCode::FORBIDDEN);

        // POST 带 text/plain 应返回 415
        let mut plain_headers = HeaderMap::new();
        plain_headers.insert(HOST, HeaderValue::from_static("127.0.0.1:14259"));
        plain_headers.insert(CONTENT_TYPE, HeaderValue::from_static("text/plain"));
        let err_ct = validate_api_request_headers(&Method::POST, &plain_headers).unwrap_err();
        assert_eq!(err_ct.status(), StatusCode::UNSUPPORTED_MEDIA_TYPE);

        // 无请求体 POST（如 /push-wake /setup-env /start）无 Content-Type 应放行
        let mut empty_post_headers = HeaderMap::new();
        empty_post_headers.insert(HOST, HeaderValue::from_static("127.0.0.1:14259"));
        empty_post_headers.insert(ORIGIN, HeaderValue::from_static("http://127.0.0.1:14259"));
        assert_eq!(
            validate_api_request_headers(&Method::POST, &empty_post_headers).unwrap(),
            Some("http://127.0.0.1:14259".to_string())
        );

        // 带 application/json 的合法请求放行
        empty_post_headers.insert(
            CONTENT_TYPE,
            HeaderValue::from_static("application/json; charset=utf-8"),
        );
        assert!(validate_api_request_headers(&Method::POST, &empty_post_headers).is_ok());
    }

    #[test]
    fn system_info_response_contains_expected_fields() {
        let info = collect_system_info();
        assert!(info.ok);
        assert!(!info.os.is_empty());
        assert!(info.cpu_threads >= 1);
        assert!(!info.system_locale.is_empty());
        assert!(matches!(
            info.resolved_ui_lang.as_str(),
            "zh-CN" | "en" | "ru"
        ));
        let val = serde_json::to_value(&info).unwrap();
        for key in [
            "ok",
            "os",
            "cpuModel",
            "cpuThreads",
            "avx2Supported",
            "totalRamMb",
            "availableRamMb",
            "gpuName",
            "systemLocale",
            "resolvedUiLang",
        ] {
            assert!(val.get(key).is_some(), "missing key {key}");
        }

        // Windows LANGID 主语言映射校验
        assert_eq!(resolve_ui_lang_from_langid(0x0804), "zh-CN");
        assert_eq!(resolve_ui_lang_from_langid(0x0404), "zh-CN");
        assert_eq!(resolve_ui_lang_from_langid(0x0419), "ru");
        assert_eq!(resolve_ui_lang_from_langid(0x0409), "en");
        assert_eq!(resolve_ui_lang_from_langid(0x0411), "en");
    }

    #[tokio::test]
    async fn handle_local_engine_compute_mode_updates_and_persists() {
        let tmp = std::env::temp_dir().join(format!(
            "sbx-srv-cm-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis()
        ));
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let closed_port = listener.local_addr().unwrap().port();
        drop(listener);
        let mgr = LocalEngineManager::with_data_dir_and_port(
            reqwest::Client::new(),
            tmp.clone(),
            closed_port,
        );

        let resp = handle_local_engine(
            Method::POST,
            "/compute-mode",
            serde_json::json!({ "computeMode": "cpu" }),
            &mgr,
        )
        .await;
        assert_eq!(resp.status(), StatusCode::OK);
        let bytes = resp.into_body().collect().await.unwrap().to_bytes();
        let parsed: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(parsed["computeMode"].as_str(), Some("cpu"));
        assert_eq!(parsed["activeDevice"].as_str(), Some("idle"));

        let _ = std::fs::remove_dir_all(&tmp);
    }
}
