use crate::app_settings::AppSettingsManager;
use crate::local_engine::{resolve_default_data_dir, DEFAULT_GATEWAY_URL};
use crate::rustplus_bot::BotSignal;
use crate::rustplus_proto::{
    AppEmpty, AppMarker, AppMessage, AppRequest, AppResponse, AppSendMessage, AppTeamInfo, ClanInfo,
};
use crate::MutexExt;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use base64::Engine;
use futures_util::{SinkExt, StreamExt};
use prost::Message as ProstMessage;
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, HashMap};
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::{mpsc, oneshot, Notify};
use tokio_tungstenite::tungstenite::handshake::client::generate_key;
use tokio_tungstenite::tungstenite::http::Request;
use tokio_tungstenite::tungstenite::Message as WsMessage;

/// Rust 地图坐标 → 网格坐标（例如 M14）
pub fn grid_ref(x: f64, y: f64, world_size: u32) -> String {
    grid_detail(x, y, world_size).0
}

/// Rust 地图坐标 → (网格编号如 M14, 格内九宫方位中文如 左上, 格内九宫方位英文如 NW)
pub fn grid_detail(x: f64, y: f64, world_size: u32) -> (String, &'static str, &'static str) {
    if world_size == 0 || !x.is_finite() || !y.is_finite() {
        return ("—".to_string(), "", "");
    }
    let ws = world_size as f64;
    let cells = ((ws / 150.0).ceil() as i64).max(1);
    let cell_size = ws / cells as f64;
    let gx = x / cell_size;
    let gy = (ws - y) / cell_size;
    let col = (gx.floor() as i64).clamp(0, cells - 1);
    let row = (gy.floor() as i64).clamp(0, cells - 1);

    let mut n = col;
    let mut col_label = String::new();
    loop {
        let ch = ((65 + (n.rem_euclid(26))) as u8) as char;
        col_label.insert(0, ch);
        n = n.div_euclid(26) - 1;
        if n < 0 {
            break;
        }
    }
    let grid = format!("{col_label}{row}");

    let fx = (gx - col as f64).clamp(0.0, 0.9999);
    let fy = (gy - row as f64).clamp(0.0, 0.9999);
    let sx = if fx < 1.0 / 3.0 {
        0
    } else if fx < 2.0 / 3.0 {
        1
    } else {
        2
    };
    let sy = if fy < 1.0 / 3.0 {
        0
    } else if fy < 2.0 / 3.0 {
        1
    } else {
        2
    };
    let (zh, en) = match (sx, sy) {
        (0, 0) => ("左上", "NW"),
        (1, 0) => ("正北", "N"),
        (2, 0) => ("右上", "NE"),
        (0, 1) => ("正西", "W"),
        (1, 1) => ("中心", "C"),
        (2, 1) => ("正东", "E"),
        (0, 2) => ("左下", "SW"),
        (1, 2) => ("正南", "S"),
        _ => ("右下", "SE"),
    };
    (grid, zh, en)
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn mask_val(val: &str) -> String {
    let s = val.trim();
    if s.is_empty() {
        return "未配置".to_string();
    }
    let chars: Vec<char> = s.chars().collect();
    if chars.len() <= 8 {
        let head: String = chars.iter().take(2).collect();
        return format!("{head}••••");
    }
    let head: String = chars.iter().take(4).collect();
    let tail: String = chars.iter().skip(chars.len() - 4).collect();
    format!("{head}••••••{tail}")
}

fn b64url_decode(part: &str) -> Option<String> {
    if part.len() % 4 == 1 {
        return None;
    }
    let normalized = part.replace('-', "+").replace('_', "/");
    let pad = "=".repeat((4 - (normalized.len() % 4)) % 4);
    let bytes = STANDARD.decode(format!("{normalized}{pad}")).ok()?;
    String::from_utf8(bytes).ok()
}

pub fn read_token_expiry_ms(token: &str) -> Option<u64> {
    let clean = token.trim();
    if clean.len() < 8 {
        return None;
    }
    let parts: Vec<&str> = clean.split('.').collect();
    let candidate = if parts.len() == 3 { parts[1] } else { parts[0] };
    let decoded = b64url_decode(candidate)?;
    let obj: serde_json::Value = serde_json::from_str(&decoded).ok()?;
    let map = obj.as_object()?;
    for key in ["exp", "expires", "expiresAt", "expiry"] {
        if let Some(v) = map.get(key) {
            let num = v
                .as_f64()
                .or_else(|| v.as_str().and_then(|s| s.parse::<f64>().ok()));
            if let Some(n) = num {
                if n.is_finite() && n > 0.0 {
                    return Some(if n < 1e12 { (n * 1000.0) as u64 } else { n as u64 });
                }
            }
        }
    }
    None
}

/// 多服记忆保险库单条服务器完整记录（仅本地持久化，含 playerToken）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedRustServer {
    pub key: String,
    pub name: String,
    #[serde(default)]
    pub server_id: String,
    #[serde(default)]
    pub host: String,
    #[serde(default)]
    pub port: u16,
    #[serde(default)]
    pub player_token: String,
    #[serde(default)]
    pub last_connected_at: u64,
}

/// 返回给前端的已记忆服务器脱敏信息（绝不包含 playerToken）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedRustServerPublic {
    pub key: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
    pub last_connected_at: u64,
}

impl From<&SavedRustServer> for SavedRustServerPublic {
    fn from(s: &SavedRustServer) -> Self {
        Self {
            key: s.key.clone(),
            name: s.name.clone(),
            server_id: if s.server_id.is_empty() {
                None
            } else {
                Some(s.server_id.clone())
            },
            host: if s.host.is_empty() {
                None
            } else {
                Some(s.host.clone())
            },
            port: if s.port == 0 { None } else { Some(s.port) },
            last_connected_at: s.last_connected_at,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RustVaultData {
    #[serde(default)]
    pub steam_id: String,
    #[serde(default)]
    pub player_token: String,
    #[serde(default)]
    pub server_id: String,
    #[serde(default)]
    pub auth_token: String,
    #[serde(default)]
    pub host: String,
    #[serde(default)]
    pub port: u16,
    #[serde(default = "default_true")]
    pub use_proxy: bool,
    #[serde(default = "default_relay_mode")]
    pub relay_mode: String,
    #[serde(default = "default_gateway_url_str")]
    pub gateway_url: String,
    #[serde(default)]
    pub gateway_token: String,
    #[serde(default)]
    pub servers: Vec<SavedRustServer>,
}

fn default_true() -> bool {
    true
}

fn default_relay_mode() -> String {
    "auto".to_string()
}

fn default_gateway_url_str() -> String {
    DEFAULT_GATEWAY_URL.to_string()
}

fn normalize_relay_mode(raw: &str) -> String {
    match raw.trim().to_ascii_lowercase().as_str() {
        "direct" | "gateway" | "auto" => raw.trim().to_ascii_lowercase(),
        _ => "auto".to_string(),
    }
}

impl Default for RustVaultData {
    fn default() -> Self {
        Self {
            steam_id: String::new(),
            player_token: String::new(),
            server_id: String::new(),
            auth_token: String::new(),
            host: String::new(),
            port: 0,
            use_proxy: true,
            relay_mode: default_relay_mode(),
            gateway_url: default_gateway_url_str(),
            gateway_token: String::new(),
            servers: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CredentialPatch {
    pub steam_id: Option<String>,
    pub player_token: Option<String>,
    pub server_id: Option<String>,
    pub auth_token: Option<String>,
    pub host: Option<String>,
    pub port: Option<serde_json::Value>,
    pub use_proxy: Option<bool>,
}

fn pick_case_insensitive(map: &serde_json::Map<String, serde_json::Value>, keys: &[&str]) -> String {
    for target in keys {
        for (actual, val) in map {
            if actual.eq_ignore_ascii_case(target) {
                let s = match val {
                    serde_json::Value::String(st) => st.trim().to_string(),
                    serde_json::Value::Number(n) => n.to_string(),
                    serde_json::Value::Bool(b) => b.to_string(),
                    _ => String::new(),
                };
                if !s.is_empty() {
                    return s;
                }
            }
        }
    }
    String::new()
}

fn assign_from_value(
    val: &serde_json::Value,
    patch: &mut CredentialPatch,
    parsed_fields: &mut BTreeSet<String>,
) {
    static STEAM_RE: OnceLock<Regex> = OnceLock::new();
    static PT_RE: OnceLock<Regex> = OnceLock::new();
    static SID_RE: OnceLock<Regex> = OnceLock::new();
    static HOST_RE: OnceLock<Regex> = OnceLock::new();

    let Some(map) = val.as_object() else {
        return;
    };

    let steam_re = STEAM_RE.get_or_init(|| Regex::new(r"(7656\d{13})").unwrap());
    let pt_re = PT_RE.get_or_init(|| Regex::new(r"^-?\d+$").unwrap());
    let sid_re = SID_RE.get_or_init(|| Regex::new(r"(?i)^[0-9a-f-]{12,}$").unwrap());
    let host_re = HOST_RE.get_or_init(|| Regex::new(r"^[\w.-]+$").unwrap());

    let steam_raw = pick_case_insensitive(map, &["steamId", "playerId", "steam_id"]);
    if let Some(m) = steam_re.find(&steam_raw) {
        patch.steam_id = Some(m.as_str().to_string());
        parsed_fields.insert("steamId".to_string());
    }

    let pt_raw = pick_case_insensitive(map, &["playerToken", "player_token"]);
    if !pt_raw.is_empty() && pt_re.is_match(&pt_raw) {
        patch.player_token = Some(pt_raw);
        parsed_fields.insert("playerToken".to_string());
    }

    let sid_raw = pick_case_insensitive(map, &["serverId", "id", "server_id"]);
    if !sid_raw.is_empty() && sid_re.is_match(&sid_raw) {
        patch.server_id = Some(sid_raw);
        parsed_fields.insert("serverId".to_string());
    }

    let at_raw = pick_case_insensitive(map, &["authToken", "token", "rustplus_auth_token", "auth_token"]);
    if at_raw.len() >= 16 {
        patch.auth_token = Some(at_raw);
        parsed_fields.insert("authToken".to_string());
    }

    let host_raw = pick_case_insensitive(map, &["host", "ip", "serverIp", "address"]);
    if !host_raw.is_empty() && host_re.is_match(&host_raw) {
        patch.host = Some(host_raw);
        parsed_fields.insert("host".to_string());
    }

    let port_raw = pick_case_insensitive(map, &["port", "appPort"]);
    if let Ok(p) = port_raw.parse::<u16>() {
        if p > 0 {
            patch.port = Some(serde_json::Value::Number(p.into()));
            parsed_fields.insert("port".to_string());
        }
    }

    for nested in ["rust", "pairing", "data", "server", "auth", "credentials"] {
        if let Some(child) = map.get(nested) {
            if child.is_object() {
                assign_from_value(child, patch, parsed_fields);
            }
        }
    }
}

pub fn parse_credential_payload(raw_input: &str) -> (CredentialPatch, Vec<String>) {
    static BLOCK_RE: OnceLock<Regex> = OnceLock::new();
    static KV_RE: OnceLock<Regex> = OnceLock::new();

    let mut patch = CredentialPatch::default();
    let mut parsed_fields = BTreeSet::new();
    let text = raw_input.trim();
    if text.is_empty() {
        return (patch, Vec::new());
    }

    let mut json_matched = false;
    if let Ok(val) = serde_json::from_str::<serde_json::Value>(text) {
        if val.is_object() {
            assign_from_value(&val, &mut patch, &mut parsed_fields);
            json_matched = true;
        }
    } else {
        let block_re = BLOCK_RE.get_or_init(|| Regex::new(r"\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\}").unwrap());
        for m in block_re.find_iter(text) {
            if let Ok(val) = serde_json::from_str::<serde_json::Value>(m.as_str()) {
                if val.is_object() {
                    assign_from_value(&val, &mut patch, &mut parsed_fields);
                    json_matched = true;
                }
            }
        }
    }

    if !json_matched || parsed_fields.is_empty() {
        let kv_re = KV_RE.get_or_init(|| {
            Regex::new(
                r#"(?i)\b(steamId|playerId|playerToken|serverId|authToken|token|host|ip|port)\b\s*[:=]\s*["']?([^\s"',;&}]+)["']?"#,
            )
            .unwrap()
        });
        let mut map = serde_json::Map::new();
        for caps in kv_re.captures_iter(text) {
            map.insert(
                caps[1].to_string(),
                serde_json::Value::String(caps[2].to_string()),
            );
        }
        if !map.is_empty() {
            assign_from_value(&serde_json::Value::Object(map), &mut patch, &mut parsed_fields);
        }
    }

    (patch, parsed_fields.into_iter().collect())
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultStatus {
    pub has_gateway_token: bool,
    pub has_rust_credentials: bool,
    pub has_auth_token: bool,
    pub connection_mode: Option<String>,
    pub masked_steam_id: String,
    pub masked_server_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
    pub use_proxy: bool,
    pub token_expiry_ms: Option<u64>,
    pub token_expiry_state: String,
    pub missing_fields: Vec<String>,
    pub dpapi_protected: bool,
    pub relay_mode: String,
    pub saved_servers: Vec<SavedRustServerPublic>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RustEventItem {
    pub kind: String,
    pub grid: String,
    pub label: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RustMemberItem {
    pub steam_id: String,
    pub name: String,
    pub grid: String,
    pub x: i64,
    pub y: i64,
    pub is_alive: bool,
    pub is_online: bool,
    pub is_leader: bool,
    pub hp: u8,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub spawn_time: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub death_time: Option<u32>,
}

/// 战队成员条目（结合 Rust+ ClanInfo、队伍实时位置与 Steam 昵称缓存）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RustClanMemberItem {
    pub steam_id: String,
    pub name: String,
    pub role_name: String,
    pub rank: i32,
    pub is_online: bool,
    pub is_in_team: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub grid: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_seen: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notes: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RustPlusState {
    pub connected: bool,
    pub connecting: bool,
    pub server_name: String,
    pub map: String,
    pub map_size: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub seed: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub salt: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wipe_time: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cameras_enabled: Option<bool>,
    pub players: u32,
    pub max_players: u32,
    pub queued: u32,
    pub game_time: f32,
    pub sunrise: f32,
    pub sunset: f32,
    pub day_length_minutes: f32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub clan_tag: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub clan_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub clan_member_count: Option<usize>,
    pub clan_members: Vec<RustClanMemberItem>,
    pub active_events: Vec<RustEventItem>,
    pub members: Vec<RustMemberItem>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub mode: Option<String>,
    pub via_gateway: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_sync_at: Option<u64>,
}

impl Default for RustPlusState {
    fn default() -> Self {
        Self {
            connected: false,
            connecting: false,
            server_name: String::new(),
            map: String::new(),
            map_size: 0,
            seed: None,
            salt: None,
            wipe_time: None,
            cameras_enabled: None,
            players: 0,
            max_players: 0,
            queued: 0,
            game_time: 12.0,
            sunrise: 6.0,
            sunset: 20.0,
            day_length_minutes: 45.0,
            clan_tag: None,
            clan_name: None,
            clan_member_count: None,
            clan_members: Vec::new(),
            active_events: Vec::new(),
            members: Vec::new(),
            error: None,
            mode: None,
            via_gateway: false,
            last_sync_at: None,
        }
    }
}

struct ConnectionResolved {
    mode: Option<String>,
    complete: bool,
    missing_fields: Vec<String>,
    url: Option<String>,
    subprotocol_header: Option<String>,
    server_id: String,
    host: String,
    port: u16,
    relay_mode: String,
    gateway_url: String,
}

type PendingRpcMap = Arc<Mutex<HashMap<u32, oneshot::Sender<Result<AppResponse, String>>>>>;

struct WsSession {
    id: u64,
    tx: mpsc::UnboundedSender<WsMessage>,
    stop_notify: Arc<Notify>,
    closed_by_user: Arc<AtomicBool>,
    pending: PendingRpcMap,
}

const STICKY_GATEWAY_TTL_MS: u64 = 15 * 60 * 1000;
const SHORT_SESSION_THRESHOLD_MS: u64 = 90 * 1000;
const SHORT_DISCONNECT_WINDOW_MS: u64 = 5 * 60 * 1000;
const MULTI_CLIENT_KICK_HINT: &str =
    "与游戏服务器的 Rust+ 连接反复断开（可能与手机官方 Rust+ App 或其他客户端同时在线互踢有关，请关闭其他端后重试）";

/// 判断 auto 模式下是否处于直连抖动后的粘滞网关冷却期
pub fn should_prefer_gateway_sticky(
    relay_mode: &str,
    supports_gateway: bool,
    prefer_until_ms: u64,
    now_ms: u64,
) -> bool {
    supports_gateway && relay_mode == "auto" && prefer_until_ms > now_ms
}

/// 根据短时断线连击情况识别「多端互踢」并返回面向用户的清晰提示
pub fn classify_disconnect_hint(
    short_streak: u32,
    via_gateway: bool,
    got_close_frame: bool,
) -> Option<&'static str> {
    if short_streak >= 3 || (via_gateway && got_close_frame && short_streak >= 2) {
        Some(MULTI_CLIENT_KICK_HINT)
    } else {
        None
    }
}

/// 缓存的 Rust+ 官方高清地形图与地标信息（按服务器与种子落盘缓存，进服仅拉一次）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RustMapMonument {
    pub token: String,
    pub x: f32,
    pub y: f32,
}

#[derive(Debug, Clone)]
pub struct CachedRustMap {
    pub cache_key: String,
    pub width: u32,
    pub height: u32,
    pub ocean_margin: i32,
    pub map_size: u32,
    pub jpg_image: Vec<u8>,
    pub monuments: Vec<RustMapMonument>,
    pub background: Option<String>,
    #[allow(dead_code)]
    pub fetched_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DiskMapMeta {
    width: u32,
    height: u32,
    ocean_margin: i32,
    map_size: u32,
    monuments: Vec<RustMapMonument>,
    background: Option<String>,
}

#[derive(Clone)]
pub struct RustPlusManager {
    data_dir: PathBuf,
    vault_file: PathBuf,
    steam_names_file: PathBuf,
    http: reqwest::Client,
    vault: Arc<Mutex<RustVaultData>>,
    state: Arc<Mutex<RustPlusState>>,
    steam_names: Arc<Mutex<HashMap<String, String>>>,
    resolving_names: Arc<Mutex<BTreeSet<String>>>,
    session: Arc<Mutex<Option<WsSession>>>,
    connect_lock: Arc<tokio::sync::Mutex<()>>,
    next_session_id: Arc<AtomicU64>,
    seq: Arc<AtomicU32>,
    bot_tx: Arc<Mutex<Option<mpsc::UnboundedSender<BotSignal>>>>,
    archive: Arc<Mutex<Option<AppSettingsManager>>>,
    map_cache: Arc<Mutex<Option<CachedRustMap>>>,
    live_markers: Arc<Mutex<Vec<AppMarker>>>,
    fast_team_poll: Arc<AtomicBool>,
    user_disconnected: Arc<AtomicBool>,
    reconnect_gen: Arc<AtomicU64>,
    consecutive_refresh_failures: Arc<AtomicU32>,
    direct_short_drops: Arc<AtomicU32>,
    prefer_gateway_until_ms: Arc<AtomicU64>,
    short_disconnect_streak: Arc<AtomicU32>,
    last_disconnect_at_ms: Arc<AtomicU64>,
    refresh_cycle: Arc<AtomicU32>,
}

impl RustPlusManager {
    pub fn new() -> Self {
        Self::with_data_dir(resolve_default_data_dir())
    }

    pub fn with_data_dir(data_dir: PathBuf) -> Self {
        let vault_file = data_dir.join("rustplus-vault.json");
        let steam_names_file = data_dir.join("steam-names.json");
        let mut loaded = fs::read_to_string(&vault_file)
            .ok()
            .and_then(|raw| serde_json::from_str::<RustVaultData>(&raw).ok())
            .unwrap_or_default();
        loaded.relay_mode = normalize_relay_mode(&loaded.relay_mode);
        if loaded.gateway_url.trim().is_empty() {
            loaded.gateway_url = default_gateway_url_str();
        }
        let cached_names = fs::read_to_string(&steam_names_file)
            .ok()
            .and_then(|raw| serde_json::from_str::<HashMap<String, String>>(&raw).ok())
            .unwrap_or_default();

        Self {
            data_dir,
            vault_file,
            steam_names_file,
            http: crate::rustplus_fcm::build_http_client(),
            vault: Arc::new(Mutex::new(loaded)),
            state: Arc::new(Mutex::new(RustPlusState::default())),
            steam_names: Arc::new(Mutex::new(cached_names)),
            resolving_names: Arc::new(Mutex::new(BTreeSet::new())),
            session: Arc::new(Mutex::new(None)),
            connect_lock: Arc::new(tokio::sync::Mutex::new(())),
            next_session_id: Arc::new(AtomicU64::new(1)),
            seq: Arc::new(AtomicU32::new(1)),
            bot_tx: Arc::new(Mutex::new(None)),
            archive: Arc::new(Mutex::new(None)),
            map_cache: Arc::new(Mutex::new(None)),
            live_markers: Arc::new(Mutex::new(Vec::new())),
            fast_team_poll: Arc::new(AtomicBool::new(false)),
            user_disconnected: Arc::new(AtomicBool::new(false)),
            reconnect_gen: Arc::new(AtomicU64::new(0)),
            consecutive_refresh_failures: Arc::new(AtomicU32::new(0)),
            direct_short_drops: Arc::new(AtomicU32::new(0)),
            prefer_gateway_until_ms: Arc::new(AtomicU64::new(0)),
            short_disconnect_streak: Arc::new(AtomicU32::new(0)),
            last_disconnect_at_ms: Arc::new(AtomicU64::new(0)),
            refresh_cycle: Arc::new(AtomicU32::new(0)),
        }
    }

    /// 绑定战局机器人信号发送端（无阻塞异步推送聊天广播、刷新与队友变更）
    pub fn set_bot_sender(&self, tx: mpsc::UnboundedSender<BotSignal>) {
        *self.bot_tx.lock_unpoison() = Some(tx);
    }

    /// 绑定 Rust+ 战局数据本地储存器（自动记录队友重生/死亡坐标、上下线、地图事件与聊天）
    pub fn set_archive_manager(&self, mgr: AppSettingsManager) {
        *self.archive.lock_unpoison() = Some(mgr);
    }

    /// 获取当前已配对用户的 SteamID64
    #[cfg_attr(not(windows), allow(dead_code))]
    pub fn get_self_steam_id(&self) -> String {
        self.vault.lock_unpoison().steam_id.clone()
    }

    /// 获取内存中的当前服务器地图缓存
    pub fn get_cached_map(&self) -> Option<CachedRustMap> {
        self.map_cache.lock_unpoison().clone()
    }

    /// 获取最新地图标记列表（含精确浮点坐标，供悬浮小地图实时渲染）
    #[cfg_attr(not(windows), allow(dead_code))]
    pub fn get_live_markers(&self) -> Vec<AppMarker> {
        self.live_markers.lock_unpoison().clone()
    }

    /// 控制是否启用 1.5s 高频队友坐标通道（仅在小地图显示且游戏前台时开启）
    pub fn set_fast_team_poll(&self, enabled: bool) {
        self.fast_team_poll.store(enabled, Ordering::Relaxed);
    }

    fn current_map_cache_key(&self) -> String {
        let st = self.state.lock_unpoison();
        let v = self.vault.lock_unpoison();
        let srv = if !v.server_id.trim().is_empty() {
            v.server_id.trim().to_string()
        } else if !v.host.trim().is_empty() {
            format!("{}_{}", v.host.trim(), v.port)
        } else {
            st.server_name.trim().to_string()
        };
        let clean_srv: String = srv
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
            .take(40)
            .collect();
        let seed = st.seed.unwrap_or(0);
        let size = st.map_size;
        format!("{clean_srv}_{size}_{seed}")
    }

    /// 拉取当前服务器官方 Rust+ 地图（优先命中内存与本地磁盘缓存，避免重复拉取大文件）
    pub async fn fetch_map(&self, force: bool) -> Result<CachedRustMap, String> {
        let (connected, map_size) = {
            let st = self.state.lock_unpoison();
            (st.connected, st.map_size)
        };
        if !connected {
            return Err("尚未连接 Rust+ 服务器".to_string());
        }
        let cache_key = self.current_map_cache_key();
        if !force {
            if let Some(hit) = self.map_cache.lock_unpoison().clone() {
                if hit.cache_key == cache_key && !hit.jpg_image.is_empty() {
                    return Ok(hit);
                }
            }
            // 尝试读取本地磁盘缓存
            let map_dir = self.data_dir.join("maps");
            let meta_path = map_dir.join(format!("{cache_key}.json"));
            let jpg_path = map_dir.join(format!("{cache_key}.jpg"));
            if let (Ok(meta_raw), Ok(jpg_bytes)) = (fs::read_to_string(&meta_path), fs::read(&jpg_path)) {
                if !jpg_bytes.is_empty() {
                    if let Ok(meta) = serde_json::from_str::<DiskMapMeta>(&meta_raw) {
                        let cached = CachedRustMap {
                            cache_key: cache_key.clone(),
                            width: meta.width,
                            height: meta.height,
                            ocean_margin: meta.ocean_margin,
                            map_size: if meta.map_size > 0 { meta.map_size } else { map_size.max(4000) },
                            jpg_image: jpg_bytes,
                            monuments: meta.monuments,
                            background: meta.background,
                            fetched_at_ms: now_ms(),
                        };
                        *self.map_cache.lock_unpoison() = Some(cached.clone());
                        return Ok(cached);
                    }
                }
            }
        }

        let resp = self
            .send_rpc(
                AppRequest {
                    get_map: Some(AppEmpty {}),
                    ..Default::default()
                },
                18_000,
            )
            .await?;
        let app_map = resp.map.ok_or_else(|| "服务器未返回地图数据".to_string())?;
        if app_map.jpg_image.is_empty() || app_map.width == 0 || app_map.height == 0 {
            return Err("返回的地图图像为空".to_string());
        }
        let monuments: Vec<RustMapMonument> = app_map
            .monuments
            .into_iter()
            .map(|m| RustMapMonument {
                token: m.token,
                x: m.x,
                y: m.y,
            })
            .collect();
        let effective_size = if map_size > 0 { map_size } else { 4000 };
        let cached = CachedRustMap {
            cache_key: cache_key.clone(),
            width: app_map.width,
            height: app_map.height,
            ocean_margin: app_map.ocean_margin,
            map_size: effective_size,
            jpg_image: app_map.jpg_image,
            monuments: monuments.clone(),
            background: app_map.background.clone(),
            fetched_at_ms: now_ms(),
        };
        *self.map_cache.lock_unpoison() = Some(cached.clone());

        // 异步/顺手落盘缓存，下次重连秒开
        let map_dir = self.data_dir.join("maps");
        let _ = fs::create_dir_all(&map_dir);
        let meta = DiskMapMeta {
            width: cached.width,
            height: cached.height,
            ocean_margin: cached.ocean_margin,
            map_size: cached.map_size,
            monuments,
            background: cached.background.clone(),
        };
        if let Ok(meta_json) = serde_json::to_string(&meta) {
            let _ = fs::write(map_dir.join(format!("{cache_key}.json")), meta_json);
            let _ = fs::write(map_dir.join(format!("{cache_key}.jpg")), &cached.jpg_image);
        }

        Ok(cached)
    }

    /// 极轻量高频队友位置同步（仅 1 次 get_team_info，供置顶小地图 1.5s 实时跟随）
    pub async fn refresh_team_fast(&self) {
        if !self.state.lock_unpoison().connected {
            return;
        }
        if let Ok(resp) = self
            .send_rpc(
                AppRequest {
                    get_team_info: Some(AppEmpty {}),
                    ..Default::default()
                },
                3500,
            )
            .await
        {
            if let Some(ti) = resp.team_info {
                let next_state = {
                    let mut st = self.state.lock_unpoison();
                    Self::apply_team_info(&mut st, &ti);
                    st.clone()
                };
                self.record_archive_state(&next_state);
                self.emit_bot(BotSignal::TeamChanged { state: next_state });
            }
        }
    }

    fn record_archive_state(&self, state: &RustPlusState) {
        let arc = self.archive.lock_unpoison().clone();
        if let Some(mgr) = arc {
            mgr.record_state_update(state);
        }
    }

    fn record_archive_chat(&self, channel: &str, steam_id: u64, name: &str, message: &str) {
        let arc = self.archive.lock_unpoison().clone();
        if let Some(mgr) = arc {
            let st = self.state.lock_unpoison().clone();
            mgr.record_chat(&st, channel, steam_id, name, message);
        }
    }

    fn emit_bot(&self, sig: BotSignal) {
        let tx = self.bot_tx.lock_unpoison().clone();
        if let Some(sender) = tx {
            let _ = sender.send(sig);
        }
    }

    fn persist_vault(&self, v: &RustVaultData) {
        static TMP_SEQ: AtomicU64 = AtomicU64::new(1);
        let _ = fs::create_dir_all(&self.data_dir);
        let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let tmp = self.data_dir.join(format!("rustplus-vault.{}.{seq}.tmp", now_ms()));
        if let Ok(json) = serde_json::to_string_pretty(v) {
            if fs::write(&tmp, json).is_ok() {
                if self.vault_file.exists() {
                    let _ = fs::remove_file(&self.vault_file);
                }
                if fs::rename(&tmp, &self.vault_file).is_err() {
                    let _ = fs::remove_file(&tmp);
                }
            } else {
                let _ = fs::remove_file(&tmp);
            }
        }
    }

    fn resolve_connection(v: &RustVaultData) -> ConnectionResolved {
        let has_relay = !v.server_id.is_empty() && !v.auth_token.is_empty();
        let has_direct = !v.host.is_empty() && v.port > 0;
        let mut missing = Vec::new();
        if !has_relay && !has_direct {
            missing.push("ServerID+AuthToken 或 服务器 IP+端口".to_string());
        }
        if v.steam_id.is_empty() {
            missing.push("SteamID64".to_string());
        }
        if v.player_token.is_empty() {
            missing.push("PlayerToken".to_string());
        }

        let mode = if has_relay {
            Some("relay".to_string())
        } else if has_direct {
            Some(if v.use_proxy { "proxy" } else { "direct" }.to_string())
        } else {
            None
        };

        let url = match mode.as_deref() {
            Some("relay") => Some(format!(
                "wss://companion-rust.facepunch.com/socket/{}?v={}",
                v.server_id,
                now_ms()
            )),
            Some("proxy") => Some(format!(
                "wss://companion-rust.facepunch.com/game/{}/{}",
                v.host, v.port
            )),
            Some("direct") => Some(format!("ws://{}:{}", v.host, v.port)),
            _ => None,
        };

        let subprotocol_header = if mode.as_deref() == Some("relay") {
            let encoded = URL_SAFE_NO_PAD.encode(v.auth_token.as_bytes());
            Some(format!("rustplus.auth.v1, {encoded}"))
        } else {
            None
        };

        ConnectionResolved {
            mode,
            complete: missing.is_empty(),
            missing_fields: missing,
            url,
            subprotocol_header,
            server_id: v.server_id.clone(),
            host: v.host.clone(),
            port: v.port,
            relay_mode: normalize_relay_mode(&v.relay_mode),
            gateway_url: if v.gateway_url.trim().is_empty() {
                default_gateway_url_str()
            } else {
                v.gateway_url.trim().trim_end_matches('/').to_string()
            },
        }
    }

    /// 设置 Rust+ WebSocket 连接线路策略（auto 直连优先断连切云端 / direct 仅直连 / gateway 强制云端中继）
    pub fn set_relay_mode(&self, relay_mode: &str, gateway_url: Option<String>) -> VaultStatus {
        {
            let mut v = self.vault.lock_unpoison();
            v.relay_mode = normalize_relay_mode(relay_mode);
            if let Some(url) = gateway_url {
                let clean = url.trim().trim_end_matches('/').to_string();
                if !clean.is_empty() && clean != v.gateway_url {
                    v.gateway_url = clean;
                    v.gateway_token.clear();
                }
            }
            self.persist_vault(&v);
        }
        self.get_vault_status()
    }

    pub fn get_vault_status(&self) -> VaultStatus {
        let v = self.vault.lock_unpoison().clone();
        let conn = Self::resolve_connection(&v);
        let exp_ms = if v.auth_token.is_empty() {
            None
        } else {
            read_token_expiry_ms(&v.auth_token)
        };
        let token_expiry_state = match exp_ms {
            None => "unknown",
            Some(exp) => {
                let now = now_ms();
                if exp <= now {
                    "expired"
                } else if exp - now <= 48 * 3_600_000 {
                    "warn"
                } else {
                    "ok"
                }
            }
        }
        .to_string();

        let masked_server_id = if !v.server_id.is_empty() {
            mask_val(&v.server_id)
        } else if !v.host.is_empty() {
            format!("{}:{}", v.host, v.port)
        } else {
            "未配置".to_string()
        };

        VaultStatus {
            has_gateway_token: !v.gateway_token.trim().is_empty(),
            has_rust_credentials: conn.complete,
            has_auth_token: !v.auth_token.is_empty(),
            connection_mode: conn.mode,
            masked_steam_id: mask_val(&v.steam_id),
            masked_server_id,
            host: if v.host.is_empty() { None } else { Some(v.host) },
            port: if v.port == 0 { None } else { Some(v.port) },
            use_proxy: v.use_proxy,
            token_expiry_ms: exp_ms,
            token_expiry_state,
            missing_fields: conn.missing_fields,
            dpapi_protected: false,
            relay_mode: normalize_relay_mode(&v.relay_mode),
            saved_servers: v.servers.iter().map(SavedRustServerPublic::from).collect(),
        }
    }

    /// 在已持有 vault 锁的情况下归档当前服务器（列表头部插入，按 key 去重，最多保留 12 条）
    fn upsert_saved_server_locked(v: &mut RustVaultData, server_name: Option<&str>) -> bool {
        if v.player_token.is_empty() || (v.server_id.is_empty() && v.host.is_empty()) {
            return false;
        }
        let key = if !v.server_id.is_empty() {
            v.server_id.clone()
        } else {
            format!("{}:{}", v.host, v.port)
        };

        let incoming_name = server_name.map(str::trim).filter(|s| !s.is_empty());
        let existing_name = v
            .servers
            .iter()
            .find(|s| s.key == key)
            .map(|s| s.name.trim().to_string())
            .filter(|s| !s.is_empty());

        let name = if let Some(n) = incoming_name {
            n.to_string()
        } else if let Some(prev) = existing_name {
            prev
        } else if !v.host.is_empty() {
            format!("{}:{}", v.host, v.port)
        } else {
            let short: String = key.chars().take(8).collect();
            format!("服务器 {short}")
        };

        v.servers.retain(|s| s.key != key);
        v.servers.insert(
            0,
            SavedRustServer {
                key,
                name,
                server_id: v.server_id.clone(),
                host: v.host.clone(),
                port: v.port,
                player_token: v.player_token.clone(),
                last_connected_at: now_ms(),
            },
        );
        v.servers.truncate(12);
        true
    }

    /// 将当前已配置的服务器归档至多服记忆保险库（列表头部插入，按 key 去重，最多保留 12 条）
    pub fn upsert_saved_server(&self, server_name: Option<&str>) {
        let mut v = self.vault.lock_unpoison();
        if Self::upsert_saved_server_locked(&mut v, server_name) {
            self.persist_vault(&v);
        }
    }

    /// 原子替换当前激活服务器凭据（收到新配对推送时调用，彻底清除上一服务器的残余字段）
    pub fn apply_pairing_server(
        &self,
        server_id: Option<&str>,
        host: Option<&str>,
        port: Option<u16>,
        player_id: Option<&str>,
        player_token: &str,
        server_name: Option<&str>,
    ) -> Result<VaultStatus, String> {
        let pt = player_token.trim();
        let sid = server_id.map(str::trim).filter(|s| !s.is_empty()).unwrap_or("");
        let h = host.map(str::trim).filter(|s| !s.is_empty()).unwrap_or("");
        let p = if h.is_empty() { 0 } else { port.unwrap_or(0) };
        if pt.is_empty() || (sid.is_empty() && h.is_empty()) {
            return Err("配对推送缺少必要服务器凭据".to_string());
        }
        {
            let mut v = self.vault.lock_unpoison();
            v.server_id = sid.to_string();
            v.host = h.to_string();
            v.port = p;
            v.player_token = pt.to_string();
            if let Some(pid) = player_id.map(str::trim).filter(|s| !s.is_empty()) {
                v.steam_id = pid.to_string();
            }
            Self::upsert_saved_server_locked(&mut v, server_name);
            self.persist_vault(&v);
        }
        self.user_disconnected.store(false, Ordering::SeqCst);
        self.reconnect_gen.fetch_add(1, Ordering::SeqCst);
        Ok(self.get_vault_status())
    }

    /// 根据游戏服务器 IP 查找最近连接过的已记忆服务器
    #[allow(dead_code)]
    pub fn find_saved_server_by_ip(&self, ip: &str) -> Option<SavedRustServer> {
        self.find_matching_saved_server(Some(ip), None)
    }

    /// 优先按 IP 匹配（同 IP 多服时优先用 server_name 精确匹配消歧），次之按 Relay 服务器名称匹配已记忆服务器
    pub fn find_matching_saved_server(
        &self,
        ip: Option<&str>,
        server_name: Option<&str>,
    ) -> Option<SavedRustServer> {
        let v = self.vault.lock_unpoison();
        let target_ip = ip.map(str::trim).unwrap_or("");
        let target_name = server_name
            .map(|n| n.trim().to_ascii_lowercase())
            .unwrap_or_default();

        if !target_ip.is_empty() {
            let ip_matches: Vec<&SavedRustServer> =
                v.servers.iter().filter(|s| s.host == target_ip).collect();
            if !ip_matches.is_empty() {
                if !target_name.is_empty() {
                    let mut exact_best: Option<&SavedRustServer> = None;
                    for s in &ip_matches {
                        if s.name.trim().to_ascii_lowercase() == target_name
                            && exact_best
                                .is_none_or(|cur| s.last_connected_at > cur.last_connected_at)
                        {
                            exact_best = Some(s);
                        }
                    }
                    if let Some(hit) = exact_best {
                        return Some(hit.clone());
                    }
                    if target_name.len() >= 4 {
                        let mut partial_best: Option<&SavedRustServer> = None;
                        for s in &ip_matches {
                            let saved_low = s.name.trim().to_ascii_lowercase();
                            if saved_low.len() >= 4
                                && (saved_low.contains(&target_name)
                                    || target_name.contains(&saved_low))
                                && partial_best
                                    .is_none_or(|cur| s.last_connected_at > cur.last_connected_at)
                            {
                                partial_best = Some(s);
                            }
                        }
                        if let Some(hit) = partial_best {
                            return Some(hit.clone());
                        }
                    }
                }
                if let Some(hit) = ip_matches.into_iter().max_by_key(|s| s.last_connected_at) {
                    return Some(hit.clone());
                }
            }
        }

        if target_name.len() >= 4 {
            let mut best: Option<&SavedRustServer> = None;
            for s in &v.servers {
                let saved_low = s.name.trim().to_ascii_lowercase();
                if saved_low.len() >= 4
                    && (saved_low == target_name
                        || saved_low.contains(&target_name)
                        || target_name.contains(&saved_low))
                {
                    match best {
                        None => best = Some(s),
                        Some(cur) if s.last_connected_at > cur.last_connected_at => best = Some(s),
                        _ => {}
                    }
                }
            }
            if let Some(hit) = best {
                return Some(hit.clone());
            }
        }
        None
    }

    /// 获取当前激活服务器对应的记忆 key
    pub fn current_server_key(&self) -> Option<String> {
        let v = self.vault.lock_unpoison();
        if !v.server_id.is_empty() {
            Some(v.server_id.clone())
        } else if !v.host.is_empty() {
            Some(format!("{}:{}", v.host, v.port))
        } else {
            None
        }
    }

    /// 仅供本机私有 OwnerHandoff 同步当前连接服务器凭证到用户自有 VPS（绝不暴露给普通接口）
    pub(crate) fn export_vault_for_owner_handoff(&self) -> serde_json::Value {
        let v = self.vault.lock_unpoison();
        serde_json::json!({
            "steamId": v.steam_id,
            "playerToken": v.player_token,
            "serverId": v.server_id,
            "authToken": v.auth_token,
            "host": v.host,
            "port": v.port,
            "useProxy": v.use_proxy,
        })
    }

    /// 读取当前保险箱中保存的 AuthToken（仅限后端推送通道使用，不透出给前端）
    pub fn get_auth_token(&self) -> Option<String> {
        let v = self.vault.lock_unpoison();
        let clean = v.auth_token.trim();
        if clean.is_empty() {
            None
        } else {
            Some(clean.to_string())
        }
    }

    /// 读取当前保险箱中保存的 SteamID64
    #[allow(dead_code)]
    pub fn get_steam_id(&self) -> Option<String> {
        let v = self.vault.lock_unpoison();
        let clean = v.steam_id.trim();
        if clean.is_empty() {
            None
        } else {
            Some(clean.to_string())
        }
    }

    /// App 启动时自动恢复连接：当前参数完整或存在最近已保存服务器时静默触发连接
    pub async fn auto_connect_on_startup(&self) {
        if self.user_disconnected.load(Ordering::SeqCst) {
            return;
        }
        let st = self.get_state();
        if st.connected || st.connecting || self.session.lock_unpoison().is_some() {
            return;
        }

        let ready = {
            let mut v = self.vault.lock_unpoison();
            if !Self::resolve_connection(&v).complete && !v.servers.is_empty() {
                if let Some(target) = v
                    .servers
                    .iter()
                    .max_by_key(|s| s.last_connected_at)
                    .cloned()
                {
                    v.server_id = target.server_id;
                    v.host = target.host;
                    v.port = target.port;
                    v.player_token = target.player_token;
                    self.persist_vault(&v);
                }
            }
            Self::resolve_connection(&v).complete
        };

        if ready {
            let _ = self.connect().await;
        }
    }

    /// 强制重新建立 Rust+ 连接（用于刚收到新配对推送后的自动重连）
    pub async fn reconnect(&self) -> Result<RustPlusState, String> {
        let _guard = self.connect_lock.lock().await;
        self.user_disconnected.store(false, Ordering::SeqCst);
        self.reconnect_gen.fetch_add(1, Ordering::SeqCst);
        let _ = self.disconnect_inner();
        self.connect_inner().await
    }

    /// 从多服记忆保险库切换到指定服务器并重连（受 connect_lock 串行化保护）
    pub async fn switch_server(&self, key: &str) -> Result<RustPlusState, String> {
        let _guard = self.connect_lock.lock().await;
        {
            let mut v = self.vault.lock_unpoison();
            let target = v
                .servers
                .iter()
                .find(|s| s.key == key)
                .cloned()
                .ok_or_else(|| "未找到已保存的服务器记录".to_string())?;
            v.server_id = target.server_id;
            v.host = target.host;
            v.port = target.port;
            v.player_token = target.player_token;
            self.persist_vault(&v);
        }
        self.user_disconnected.store(false, Ordering::SeqCst);
        self.reconnect_gen.fetch_add(1, Ordering::SeqCst);
        let _ = self.disconnect_inner();
        self.connect_inner().await
    }

    /// 从多服记忆保险库移除指定服务器并返回剩余的脱敏列表
    pub fn remove_saved_server(&self, key: &str) -> Vec<SavedRustServerPublic> {
        let mut v = self.vault.lock_unpoison();
        v.servers.retain(|s| s.key != key);
        self.persist_vault(&v);
        v.servers.iter().map(SavedRustServerPublic::from).collect()
    }

    pub fn save_credentials(&self, patch: CredentialPatch) -> VaultStatus {
        {
            let mut next = self.vault.lock_unpoison();
            if let Some(s) = patch.steam_id {
                if !s.trim().is_empty() {
                    next.steam_id = s.trim().to_string();
                }
            }
            if let Some(s) = patch.player_token {
                if !s.trim().is_empty() {
                    next.player_token = s.trim().to_string();
                }
            }
            if let Some(s) = patch.server_id {
                next.server_id = s.trim().to_string();
            }
            if let Some(s) = patch.auth_token {
                if !s.trim().is_empty() {
                    next.auth_token = s.trim().to_string();
                }
            }
            if let Some(s) = patch.host {
                next.host = s.trim().to_string();
            }
            if let Some(p_val) = patch.port {
                let p = p_val
                    .as_u64()
                    .or_else(|| p_val.as_str().and_then(|s| s.parse::<u64>().ok()))
                    .unwrap_or(0);
                next.port = u16::try_from(p).unwrap_or(0);
            }
            if let Some(up) = patch.use_proxy {
                next.use_proxy = up;
            }

            if Self::resolve_connection(&next).complete {
                Self::upsert_saved_server_locked(&mut next, None);
            }
            self.persist_vault(&next);
        }
        self.get_vault_status()
    }

    pub fn import_raw_text(&self, raw: &str) -> Result<(VaultStatus, Vec<String>, Vec<String>), String> {
        let (patch, parsed_fields) = parse_credential_payload(raw);
        if parsed_fields.is_empty() {
            return Err("未能从粘贴内容中识别出 Rust+ 参数（请确认包含 JSON 字段如 SteamId / Token / serverId / ip / port / playerToken）".to_string());
        }
        let vault = self.save_credentials(patch);
        let missing = vault.missing_fields.clone();
        Ok((vault, parsed_fields, missing))
    }

    pub async fn clear_vault(&self) -> VaultStatus {
        let _guard = self.connect_lock.lock().await;
        self.user_disconnected.store(false, Ordering::SeqCst);
        self.reconnect_gen.fetch_add(1, Ordering::SeqCst);
        let _ = self.disconnect_inner();
        {
            let mut v = self.vault.lock_unpoison();
            *v = RustVaultData::default();
            let _ = fs::remove_file(&self.vault_file);
        }
        *self.state.lock_unpoison() = RustPlusState::default();
        self.get_vault_status()
    }

    pub fn get_state(&self) -> RustPlusState {
        self.state.lock_unpoison().clone()
    }

    fn apply_team_info(state: &mut RustPlusState, team_info: &AppTeamInfo) {
        let leader_id = team_info.leader_steam_id.to_string();
        let world_size = if state.map_size > 0 { state.map_size } else { 4000 };
        state.members = team_info
            .members
            .iter()
            .map(|m| {
                // Facepunch Rust+ 协议中 isOnline / isAlive 为 optional bool（默认 false），
                // 玩家死亡时服务端会省略 tag 7，因此缺省必须按 false（已死亡）解析，与 is_online 保持一致
                let is_alive = m.is_alive.unwrap_or(false);
                let sid = m.steam_id.to_string();
                RustMemberItem {
                    is_leader: sid == leader_id,
                    steam_id: sid,
                    name: if m.name.is_empty() {
                        "未知队友".to_string()
                    } else {
                        m.name.clone()
                    },
                    grid: grid_ref(m.x as f64, m.y as f64, world_size),
                    x: m.x.round() as i64,
                    y: m.y.round() as i64,
                    is_alive,
                    is_online: m.is_online.unwrap_or(false),
                    hp: if is_alive { 100 } else { 0 },
                    spawn_time: m.spawn_time,
                    death_time: m.death_time,
                }
            })
            .collect();

        // 同步刷新已有战队成员列表中的队伍状态与网格坐标
        if !state.clan_members.is_empty() {
            let team_map: HashMap<&str, &RustMemberItem> = state
                .members
                .iter()
                .map(|m| (m.steam_id.as_str(), m))
                .collect();
            for cm in &mut state.clan_members {
                if let Some(tm) = team_map.get(cm.steam_id.as_str()) {
                    cm.is_in_team = true;
                    cm.is_online = tm.is_online;
                    cm.grid = Some(tm.grid.clone());
                    if !tm.name.is_empty() && tm.name != "未知队友" {
                        cm.name = tm.name.clone();
                    }
                } else {
                    cm.is_in_team = false;
                    cm.grid = None;
                }
            }
        }
    }

    fn persist_steam_names(&self, names: &HashMap<String, String>) {
        let _ = fs::create_dir_all(&self.data_dir);
        if let Ok(json) = serde_json::to_string(names) {
            let _ = fs::write(&self.steam_names_file, json);
        }
    }

    fn remember_steam_names(&self, pairs: &[(String, String)]) {
        let mut changed = false;
        let snapshot = {
            let mut cache = self.steam_names.lock_unpoison();
            for (sid, name) in pairs {
                let clean = name.trim();
                if sid.len() < 15 || clean.is_empty() || clean == "未知队友" {
                    continue;
                }
                if cache.get(sid).map(|v| v.as_str()) != Some(clean) {
                    cache.insert(sid.clone(), clean.to_string());
                    changed = true;
                }
            }
            if changed { Some(cache.clone()) } else { None }
        };
        if let Some(map) = snapshot {
            self.persist_steam_names(&map);
        }
    }

    /// 合并 Rust+ ClanInfo、当前队伍成员与本地 Steam 昵称缓存，返回尚未解析昵称的 SteamID 列表
    fn apply_clan_info(&self, state: &mut RustPlusState, ci: &ClanInfo) -> Vec<String> {
        state.clan_name = if ci.name.is_empty() {
            None
        } else {
            Some(ci.name.clone())
        };
        state.clan_member_count = Some(ci.members.len());

        let role_map: HashMap<i32, (String, i32)> = ci
            .roles
            .iter()
            .map(|r| (r.role_id, (r.name.clone(), r.rank)))
            .collect();

        let team_map: HashMap<&str, &RustMemberItem> = state
            .members
            .iter()
            .map(|m| (m.steam_id.as_str(), m))
            .collect();

        let name_cache = self.steam_names.lock_unpoison().clone();
        let mut missing_ids = Vec::new();
        let mut items: Vec<RustClanMemberItem> = ci
            .members
            .iter()
            .map(|m| {
                let sid = m.steam_id.to_string();
                let (role_name, rank) = role_map
                    .get(&m.role_id)
                    .cloned()
                    .unwrap_or_else(|| {
                        if m.steam_id == ci.creator {
                            ("Leader".to_string(), 1)
                        } else {
                            (String::new(), 99)
                        }
                    });
                let tm = team_map.get(sid.as_str()).copied();
                let is_in_team = tm.is_some();
                let is_online = tm.map(|t| t.is_online).unwrap_or(false) || m.online.unwrap_or(false);
                let grid = tm.map(|t| t.grid.clone());
                let resolved_name = tm
                    .and_then(|t| {
                        let n = t.name.trim();
                        if !n.is_empty() && n != "未知队友" {
                            Some(n.to_string())
                        } else {
                            None
                        }
                    })
                    .or_else(|| name_cache.get(&sid).cloned());

                let name = match resolved_name {
                    Some(n) => n,
                    None => {
                        missing_ids.push(sid.clone());
                        let tail = if sid.len() > 4 { &sid[sid.len() - 4..] } else { &sid };
                        format!("Steam #{tail}")
                    }
                };
                let notes = m
                    .notes
                    .as_ref()
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty());

                RustClanMemberItem {
                    steam_id: sid,
                    name,
                    role_name,
                    rank,
                    is_online,
                    is_in_team,
                    grid,
                    last_seen: if m.last_seen > 0 { Some(m.last_seen) } else { None },
                    notes,
                }
            })
            .collect();

        items.sort_by(|a, b| {
            b.is_online
                .cmp(&a.is_online)
                .then_with(|| b.is_in_team.cmp(&a.is_in_team))
                .then_with(|| a.rank.cmp(&b.rank))
                .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
        });
        state.clan_members = items;
        missing_ids
    }

    /// 后台按需从 Steam XML 接口补齐战队成员的实时昵称（低速限流 + 本地持久化缓存）
    fn spawn_resolve_steam_names(&self, missing_ids: Vec<String>) {
        if missing_ids.is_empty() {
            return;
        }
        let to_fetch: Vec<String> = {
            let mut inflight = self.resolving_names.lock_unpoison();
            let mut list = Vec::new();
            for sid in missing_ids {
                if inflight.insert(sid.clone()) {
                    list.push(sid);
                }
                if list.len() >= 30 {
                    break;
                }
            }
            list
        };
        if to_fetch.is_empty() {
            return;
        }

        let mgr = self.clone();
        tokio::spawn(async move {
            static XML_NAME_RE: OnceLock<Regex> = OnceLock::new();
            let re = XML_NAME_RE.get_or_init(|| {
                Regex::new(r"<steamID><!\[CDATA\[([^\]]+)\]\]></steamID>|<steamID>([^<]+)</steamID>")
                    .expect("valid xml steamID regex")
            });

            let mut resolved_pairs: Vec<(String, String)> = Vec::new();
            for sid in &to_fetch {
                let url = format!("https://steamcommunity.com/profiles/{sid}/?xml=1");
                if let Ok(resp) = mgr
                    .http
                    .get(&url)
                    .timeout(Duration::from_secs(6))
                    .header("User-Agent", "ScrapBox/0.5.3")
                    .send()
                    .await
                {
                    if resp.status().is_success() {
                        if let Ok(body) = resp.text().await {
                            if let Some(cap) = re.captures(&body) {
                                let raw = cap
                                    .get(1)
                                    .or_else(|| cap.get(2))
                                    .map(|m| m.as_str().trim())
                                    .unwrap_or("");
                                if !raw.is_empty() {
                                    resolved_pairs.push((sid.clone(), raw.to_string()));
                                }
                            }
                        }
                    }
                }
                tokio::time::sleep(Duration::from_millis(120)).await;
            }

            if !resolved_pairs.is_empty() {
                mgr.remember_steam_names(&resolved_pairs);
                let map: HashMap<&str, &str> = resolved_pairs
                    .iter()
                    .map(|(k, v)| (k.as_str(), v.as_str()))
                    .collect();
                let mut st = mgr.state.lock_unpoison();
                for cm in &mut st.clan_members {
                    if let Some(real_name) = map.get(cm.steam_id.as_str()) {
                        cm.name = (*real_name).to_string();
                    }
                }
                st.clan_members.sort_by(|a, b| {
                    b.is_online
                        .cmp(&a.is_online)
                        .then_with(|| b.is_in_team.cmp(&a.is_in_team))
                        .then_with(|| a.rank.cmp(&b.rank))
                        .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
                });
            }

            let mut inflight = mgr.resolving_names.lock_unpoison();
            for sid in to_fetch {
                inflight.remove(&sid);
            }
        });
    }

    async fn send_rpc(&self, mut req: AppRequest, timeout_ms: u64) -> Result<AppResponse, String> {
        let (tx, pending, steam_id, player_token) = {
            let v = self.vault.lock_unpoison().clone();
            let sid = v.steam_id.parse::<u64>().map_err(|_| "SteamID64 无效".to_string())?;
            let pt = v.player_token.parse::<i32>().map_err(|_| "PlayerToken 无效".to_string())?;
            let guard = self.session.lock_unpoison();
            let sess = guard.as_ref().ok_or_else(|| "Rust+ 未连接".to_string())?;
            (sess.tx.clone(), sess.pending.clone(), sid, pt)
        };

        let seq = self.seq.fetch_add(1, Ordering::Relaxed);
        req.seq = seq;
        req.player_id = steam_id;
        req.player_token = player_token;

        let encoded = req.encode_to_vec();
        let (resp_tx, resp_rx) = oneshot::channel();
        pending.lock_unpoison().insert(seq, resp_tx);

        if tx.send(WsMessage::Binary(encoded.into())).is_err() {
            pending.lock_unpoison().remove(&seq);
            return Err("Rust+ 未连接".to_string());
        }

        match tokio::time::timeout(Duration::from_millis(timeout_ms), resp_rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err("Rust+ 连接已断开".to_string()),
            Err(_) => {
                pending.lock_unpoison().remove(&seq);
                Err("Rust+ 请求超时".to_string())
            }
        }
    }

    fn drop_dead_session(&self, reason: &str) {
        let stop_opt = self
            .session
            .lock_unpoison()
            .as_ref()
            .map(|s| s.stop_notify.clone());
        if let Some(stop) = stop_opt {
            self.state.lock_unpoison().error = Some(reason.to_string());
            stop.notify_waiters();
        }
    }

    pub async fn refresh(&self) -> RustPlusState {
        let is_open = self.session.lock_unpoison().is_some();
        if !is_open {
            return self.get_state();
        }

        let cycle = self.refresh_cycle.fetch_add(1, Ordering::Relaxed);
        let should_poll_clan = cycle == 0 || cycle % 2 == 0;

        let r_info = self.send_rpc(
            AppRequest {
                get_info: Some(AppEmpty {}),
                ..Default::default()
            },
            10_000,
        );
        let r_time = self.send_rpc(
            AppRequest {
                get_time: Some(AppEmpty {}),
                ..Default::default()
            },
            10_000,
        );
        let r_team = self.send_rpc(
            AppRequest {
                get_team_info: Some(AppEmpty {}),
                ..Default::default()
            },
            10_000,
        );
        let r_markers = self.send_rpc(
            AppRequest {
                get_map_markers: Some(AppEmpty {}),
                ..Default::default()
            },
            10_000,
        );
        let r_clan = async {
            if should_poll_clan {
                Some(
                    self.send_rpc(
                        AppRequest {
                            get_clan_info: Some(AppEmpty {}),
                            ..Default::default()
                        },
                        10_000,
                    )
                    .await,
                )
            } else {
                None
            }
        };

        let (info_res, time_res, team_res, marker_res, clan_res_opt) =
            tokio::join!(r_info, r_time, r_team, r_markers, r_clan);

        let any_core_ok =
            info_res.is_ok() || time_res.is_ok() || team_res.is_ok() || marker_res.is_ok();

        let mut fetched_server_name: Option<String> = None;
        let mut raw_markers: Option<Vec<AppMarker>> = None;
        let mut team_name_pairs: Vec<(String, String)> = Vec::new();
        let mut missing_clan_ids: Vec<String> = Vec::new();
        let out = {
            let mut st = self.state.lock_unpoison();
            if let Ok(resp) = info_res {
                if let Some(info) = resp.info {
                    if let Some(name) = info.name {
                        let trimmed = name.trim().to_string();
                        if !trimmed.is_empty() {
                            fetched_server_name = Some(trimmed);
                        }
                        st.server_name = name;
                    }
                    st.map = info.map.unwrap_or_else(|| "Procedural Map".to_string());
                    st.map_size = info.map_size.unwrap_or(0);
                    st.seed = info.seed;
                    st.salt = info.salt;
                    st.wipe_time = info.wipe_time;
                    st.players = info.players.unwrap_or(0);
                    st.max_players = info.max_players.unwrap_or(0);
                    st.queued = info.queued_players.unwrap_or(0);
                }
            }
            if let Ok(resp) = time_res {
                if let Some(t) = resp.time {
                    st.game_time = t.time;
                    st.sunrise = t.sunrise;
                    st.sunset = t.sunset;
                    st.day_length_minutes = t.day_length_minutes;
                }
            }
            if let Ok(resp) = team_res {
                if let Some(ti) = resp.team_info {
                    Self::apply_team_info(&mut st, &ti);
                    for m in &st.members {
                        team_name_pairs.push((m.steam_id.clone(), m.name.clone()));
                    }
                }
            }
            if let Ok(resp) = marker_res {
                if let Some(mm) = resp.map_markers {
                    raw_markers = Some(mm.markers.clone());
                    *self.live_markers.lock_unpoison() = mm.markers.clone();
                    let ws = if st.map_size > 0 { st.map_size } else { 4000 };
                    let mut events = Vec::new();
                    for mk in mm.markers {
                        let (kind, label) = match mk.r#type {
                            5 => ("cargo", "货船"),
                            8 => ("heli", "武装直升机"),
                            6 => ("crate", "密码箱"),
                            4 => ("heli", "运输直升机 CH47"),
                            _ => continue,
                        };
                        let g = grid_ref(mk.x as f64, mk.y as f64, ws);
                        events.push(RustEventItem {
                            kind: kind.to_string(),
                            grid: if g.is_empty() { "海面".to_string() } else { g },
                            label: label.to_string(),
                        });
                        if events.len() >= 8 {
                            break;
                        }
                    }
                    st.active_events = events;
                }
            }
            if let Some(Ok(resp)) = clan_res_opt {
                if let Some(ci) = resp.clan_info.and_then(|c| c.clan_info) {
                    missing_clan_ids = self.apply_clan_info(&mut st, &ci);
                } else {
                    st.clan_name = None;
                    st.clan_member_count = None;
                    st.clan_members.clear();
                }
            }

            if any_core_ok {
                self.consecutive_refresh_failures.store(0, Ordering::SeqCst);
                st.last_sync_at = Some(now_ms());
                st.error = None;
            }
            st.clone()
        };

        if !team_name_pairs.is_empty() {
            self.remember_steam_names(&team_name_pairs);
        }
        if !missing_clan_ids.is_empty() {
            self.spawn_resolve_steam_names(missing_clan_ids);
        }

        if !any_core_ok {
            let fails = self
                .consecutive_refresh_failures
                .fetch_add(1, Ordering::SeqCst)
                + 1;
            if fails >= 4 {
                self.consecutive_refresh_failures.store(0, Ordering::SeqCst);
                self.drop_dead_session("Rust+ 心跳同步连续失败，正在自动重连…");
            }
            return out;
        }

        if let Some(ref name) = fetched_server_name {
            self.upsert_saved_server(Some(name));
        }
        self.record_archive_state(&out);
        self.emit_bot(BotSignal::SnapshotUpdated {
            state: out.clone(),
            markers: raw_markers,
        });

        out
    }

    pub async fn connect(&self) -> Result<RustPlusState, String> {
        let _guard = self.connect_lock.lock().await;
        self.user_disconnected.store(false, Ordering::SeqCst);
        self.connect_inner().await
    }

    /// 内部连接实现（调用方须已持有 connect_lock，防止并发连接/切换竞态）
    fn connect_inner(
        &self,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<RustPlusState, String>> + Send + '_>> {
        Box::pin(async move {
        let conn = {
            let v = self.vault.lock_unpoison().clone();
            Self::resolve_connection(&v)
        };
        if !conn.complete {
            let msg = format!("缺少连接参数：{}", conn.missing_fields.join("、"));
            self.state.lock_unpoison().error = Some(msg.clone());
            return Err(msg);
        }

        if self.session.lock_unpoison().is_some() {
            return Ok(self.refresh().await);
        }

        let target_url = conn.url.clone().ok_or_else(|| "无效连接地址".to_string())?;
        {
            let mut st = self.state.lock_unpoison();
            st.connecting = true;
            st.error = None;
            st.mode = conn.mode.clone();
            st.via_gateway = false;
        }

        let supports_gateway = matches!(conn.mode.as_deref(), Some("relay") | Some("proxy"))
            || (conn.mode.as_deref() == Some("direct")
                && !conn.host.trim().is_empty()
                && conn.port > 0);
        let prefer_sticky_gw = should_prefer_gateway_sticky(
            &conn.relay_mode,
            supports_gateway,
            self.prefer_gateway_until_ms.load(Ordering::Relaxed),
            now_ms(),
        );
        let mut via_gateway = false;
        let ws_res = if supports_gateway && conn.relay_mode == "gateway" {
            via_gateway = true;
            self.connect_gateway_ws(&conn).await
        } else if prefer_sticky_gw {
            // 直连近期抖动断线：冷却期内优先走中转网关，网关不可用时再回退直连
            match self.connect_gateway_ws(&conn).await {
                Ok(gw_pair) => {
                    via_gateway = true;
                    Ok(gw_pair)
                }
                Err(gw_err) => match connect_direct_ws(
                    &target_url,
                    conn.subprotocol_header.as_deref(),
                    Duration::from_secs(8),
                )
                .await
                {
                    Ok(pair) => Ok(pair),
                    Err(direct_err) => {
                        Err(format!("中转网关失败: {gw_err}；直连也失败: {direct_err}"))
                    }
                },
            }
        } else {
            let direct_timeout = if supports_gateway && conn.relay_mode == "auto" {
                Duration::from_secs(6)
            } else {
                Duration::from_secs(10)
            };
            match connect_direct_ws(&target_url, conn.subprotocol_header.as_deref(), direct_timeout).await {
                Ok(pair) => Ok(pair),
                Err(direct_err) => {
                    if supports_gateway
                        && conn.relay_mode == "auto"
                        && is_ws_network_fallback_eligible(&direct_err)
                    {
                        match self.connect_gateway_ws(&conn).await {
                            Ok(gw_pair) => {
                                via_gateway = true;
                                self.prefer_gateway_until_ms
                                    .store(now_ms() + STICKY_GATEWAY_TTL_MS, Ordering::Relaxed);
                                self.direct_short_drops.store(0, Ordering::Relaxed);
                                Ok(gw_pair)
                            }
                            Err(gw_err) => Err(format!("直连失败: {direct_err}；中转网关也失败: {gw_err}")),
                        }
                    } else {
                        Err(direct_err)
                    }
                }
            }
        };

        let (ws_stream, _) = match ws_res {
            Ok(pair) => pair,
            Err(msg) => {
                let mut st = self.state.lock_unpoison();
                st.connecting = false;
                st.connected = false;
                st.via_gateway = false;
                st.error = Some(msg.clone());
                return Err(msg);
            }
        };

        let (mut sink, mut stream) = ws_stream.split();
        let (tx, mut rx) = mpsc::unbounded_channel::<WsMessage>();
        let stop_notify = Arc::new(Notify::new());
        let closed_by_user = Arc::new(AtomicBool::new(false));
        let pending: PendingRpcMap = Arc::new(Mutex::new(HashMap::new()));
        let my_session_id = self.next_session_id.fetch_add(1, Ordering::Relaxed);
        let session_gen = self.reconnect_gen.fetch_add(1, Ordering::SeqCst) + 1;
        let connected_at_ms = now_ms();
        let session_relay_mode = conn.relay_mode.clone();
        self.consecutive_refresh_failures.store(0, Ordering::SeqCst);
        self.refresh_cycle.store(0, Ordering::Relaxed);

        {
            *self.session.lock_unpoison() = Some(WsSession {
                id: my_session_id,
                tx: tx.clone(),
                stop_notify: stop_notify.clone(),
                closed_by_user: closed_by_user.clone(),
                pending: pending.clone(),
            });
            let mut st = self.state.lock_unpoison();
            st.connected = true;
            st.connecting = false;
            st.via_gateway = via_gateway;
        }

        // 写入与 25s WebSocket Ping 保活协程（防止运营商 NAT/代理静默掐断半开连接）
        let stop_w = stop_notify.clone();
        tokio::spawn(async move {
            let mut ping_tick = tokio::time::interval(Duration::from_secs(25));
            ping_tick.tick().await;
            loop {
                tokio::select! {
                    Some(msg) = rx.recv() => {
                        if sink.send(msg).await.is_err() {
                            break;
                        }
                    }
                    _ = ping_tick.tick() => {
                        if sink.send(WsMessage::Ping(Vec::new().into())).await.is_err() {
                            break;
                        }
                    }
                    _ = stop_w.notified() => {
                        let _ = sink.close().await;
                        break;
                    }
                }
            }
        });

        // 读取与心跳协程
        let mgr_r = self.clone();
        let stop_r = stop_notify.clone();
        let pending_r = pending.clone();
        let cbu_r = closed_by_user.clone();
        let tx_pong = tx.clone();
        tokio::spawn(async move {
            let mut reader_err: Option<String> = None;
            let mut got_close_frame = false;
            loop {
                tokio::select! {
                    msg_opt = stream.next() => {
                        match msg_opt {
                            Some(Ok(WsMessage::Binary(data))) => {
                                mgr_r.consecutive_refresh_failures.store(0, Ordering::Relaxed);
                                if let Ok(app_msg) = AppMessage::decode(data.as_ref()) {
                                    if let Some(resp) = app_msg.response {
                                        let sender = pending_r.lock_unpoison().remove(&resp.seq);
                                        if let Some(tx) = sender {
                                            if let Some(err) = resp.error {
                                                let _ = tx.send(Err(err.error));
                                            } else {
                                                let _ = tx.send(Ok(resp));
                                            }
                                        }
                                    }
                                    if let Some(bc) = app_msg.broadcast {
                                        let mut team_changed_state: Option<RustPlusState> = None;
                                        let mut bc_name_pairs: Vec<(String, String)> = Vec::new();
                                        let mut bc_missing_clan_ids: Vec<String> = Vec::new();
                                        let team_msg = bc.team_message.and_then(|tm| tm.message);
                                        let clan_msg = bc.clan_message.and_then(|cm| cm.message);
                                        {
                                            let mut st = mgr_r.state.lock_unpoison();
                                            if let Some(tc) = bc.team_changed {
                                                Self::apply_team_info(&mut st, &tc.team_info);
                                                for m in &st.members {
                                                    bc_name_pairs.push((m.steam_id.clone(), m.name.clone()));
                                                }
                                                st.last_sync_at = Some(now_ms());
                                                team_changed_state = Some(st.clone());
                                            }
                                            if let Some(ci) = bc.clan_changed.and_then(|c| c.clan_info) {
                                                bc_missing_clan_ids = mgr_r.apply_clan_info(&mut st, &ci);
                                                st.last_sync_at = Some(now_ms());
                                            }
                                        }
                                        if let Some(ref tm) = team_msg {
                                            bc_name_pairs.push((tm.steam_id.to_string(), tm.name.clone()));
                                        }
                                        if let Some(ref cm) = clan_msg {
                                            bc_name_pairs.push((cm.steam_id.to_string(), cm.name.clone()));
                                        }
                                        if !bc_name_pairs.is_empty() {
                                            mgr_r.remember_steam_names(&bc_name_pairs);
                                        }
                                        if !bc_missing_clan_ids.is_empty() {
                                            mgr_r.spawn_resolve_steam_names(bc_missing_clan_ids);
                                        }
                                        if let Some(st_snapshot) = team_changed_state {
                                            mgr_r.record_archive_state(&st_snapshot);
                                            mgr_r.emit_bot(BotSignal::TeamChanged { state: st_snapshot });
                                        }
                                        if let Some(tm) = team_msg {
                                            mgr_r.record_archive_chat("team", tm.steam_id, &tm.name, &tm.message);
                                            mgr_r.emit_bot(BotSignal::ChatReceived {
                                                channel: "team",
                                                steam_id: tm.steam_id,
                                                name: tm.name,
                                                message: tm.message,
                                                time: u64::from(tm.time),
                                            });
                                        }
                                        if let Some(cm) = clan_msg {
                                            mgr_r.record_archive_chat("clan", cm.steam_id, &cm.name, &cm.message);
                                            mgr_r.emit_bot(BotSignal::ChatReceived {
                                                channel: "clan",
                                                steam_id: cm.steam_id,
                                                name: cm.name,
                                                message: cm.message,
                                                time: cm.time.max(0) as u64,
                                            });
                                        }
                                    }
                                }
                            }
                            Some(Ok(WsMessage::Ping(payload))) => {
                                mgr_r.consecutive_refresh_failures.store(0, Ordering::Relaxed);
                                let _ = tx_pong.send(WsMessage::Pong(payload));
                            }
                            Some(Ok(WsMessage::Pong(_))) => {
                                mgr_r.consecutive_refresh_failures.store(0, Ordering::Relaxed);
                            }
                            Some(Ok(WsMessage::Close(_))) => {
                                got_close_frame = true;
                                break;
                            }
                            None => break,
                            Some(Err(err)) => {
                                if !cbu_r.load(Ordering::SeqCst) {
                                    reader_err = Some(friendly_ws_error(err));
                                }
                                break;
                            }
                            _ => {}
                        }
                    }
                    _ = stop_r.notified() => break,
                }
            }

            {
                let mut map = pending_r.lock_unpoison();
                for (_, tx) in map.drain() {
                    let _ = tx.send(Err("Rust+ 连接已断开".to_string()));
                }
            }
            stop_r.notify_waiters();

            // 统计会话存活时长：直连短时连续断线自动粘滞切网关，反复短断提示多端互踢
            let now_close = now_ms();
            let alive_ms = now_close.saturating_sub(connected_at_ms);
            let mut sticky_hint: Option<&'static str> = None;
            let mut kick_hint: Option<&'static str> = None;
            if !cbu_r.load(Ordering::SeqCst) && !mgr_r.user_disconnected.load(Ordering::SeqCst) {
                let raw_err = reader_err.as_deref().unwrap_or("");
                let is_auth_err = raw_err.contains("401") || raw_err.contains("403");
                if alive_ms >= SHORT_SESSION_THRESHOLD_MS {
                    mgr_r.direct_short_drops.store(0, Ordering::Relaxed);
                    mgr_r.short_disconnect_streak.store(0, Ordering::Relaxed);
                } else if !is_auth_err {
                    if !via_gateway && supports_gateway && session_relay_mode == "auto" {
                        let drops = mgr_r.direct_short_drops.fetch_add(1, Ordering::SeqCst) + 1;
                        if drops >= 2 {
                            mgr_r
                                .prefer_gateway_until_ms
                                .store(now_close + STICKY_GATEWAY_TTL_MS, Ordering::Relaxed);
                            mgr_r.direct_short_drops.store(0, Ordering::SeqCst);
                            sticky_hint = Some("直连线路短时连续断线，后续重连将自动切换中转线路");
                        }
                    }
                    let prev_drop = mgr_r.last_disconnect_at_ms.swap(now_close, Ordering::SeqCst);
                    let streak = if prev_drop > 0
                        && now_close.saturating_sub(prev_drop) <= SHORT_DISCONNECT_WINDOW_MS
                    {
                        mgr_r.short_disconnect_streak.fetch_add(1, Ordering::SeqCst) + 1
                    } else {
                        mgr_r.short_disconnect_streak.store(1, Ordering::SeqCst);
                        1
                    };
                    kick_hint = classify_disconnect_hint(streak, via_gateway, got_close_frame);
                }
            }

            // 仅当当前活动会话仍是自己时才清理状态，防止旧连接退出误伤新连接
            let mut disconnected_now = false;
            let mut err_for_check = String::new();
            {
                let mut sess_guard = mgr_r.session.lock_unpoison();
                if sess_guard.as_ref().is_some_and(|s| s.id == my_session_id) {
                    *sess_guard = None;
                    disconnected_now = true;
                    let mut st = mgr_r.state.lock_unpoison();
                    st.connected = false;
                    st.connecting = false;
                    if let Some(hint) = kick_hint {
                        st.error = Some(hint.to_string());
                    } else if let Some(hint) = sticky_hint {
                        st.error = Some(hint.to_string());
                    } else if let Some(err_msg) = reader_err {
                        st.error = Some(err_msg);
                    } else if !cbu_r.load(Ordering::SeqCst) && st.error.is_none() {
                        st.error = Some("与游戏服务器的 Rust+ 连接已断开".to_string());
                    }
                    err_for_check = st.error.clone().unwrap_or_default();
                }
            }
            if disconnected_now {
                mgr_r.emit_bot(BotSignal::Disconnected);
                let is_fatal_err = err_for_check.contains("401")
                    || err_for_check.contains("403")
                    || err_for_check.contains("被新连接替代")
                    || err_for_check.contains("用户主动断开")
                    || err_for_check.contains("已主动断开连接");
                if !cbu_r.load(Ordering::SeqCst)
                    && !mgr_r.user_disconnected.load(Ordering::SeqCst)
                    && !is_fatal_err
                    && mgr_r.reconnect_gen.load(Ordering::SeqCst) == session_gen
                {
                    let mgr_reconn = mgr_r.clone();
                    tokio::spawn(async move {
                        for delay_secs in [3u64, 6, 12, 30, 30, 30] {
                            tokio::time::sleep(Duration::from_secs(delay_secs)).await;
                            if mgr_reconn.user_disconnected.load(Ordering::SeqCst)
                                || mgr_reconn.reconnect_gen.load(Ordering::SeqCst) != session_gen
                            {
                                break;
                            }
                            let st = mgr_reconn.get_state();
                            if st.connected || st.connecting {
                                break;
                            }
                            match Box::pin(mgr_reconn.connect()).await {
                                Ok(_) => break,
                                Err(err) => {
                                    if err.contains("401") || err.contains("403") {
                                        break;
                                    }
                                }
                            }
                        }
                    });
                }
            }
        });

        let (self_steam_id, known_server_name) = {
            let v = self.vault.lock_unpoison();
            let sid = v.steam_id.parse::<u64>().unwrap_or(0);
            let cur_key = if !v.server_id.is_empty() {
                v.server_id.clone()
            } else if !v.host.is_empty() {
                format!("{}:{}", v.host, v.port)
            } else {
                String::new()
            };
            let srv_name = v
                .servers
                .iter()
                .find(|s| !cur_key.is_empty() && s.key == cur_key)
                .map(|s| s.name.trim().to_string())
                .filter(|s| !s.is_empty())
                .unwrap_or_default();
            (sid, srv_name)
        };
        self.emit_bot(BotSignal::Connected {
            server_name: known_server_name,
            self_steam_id,
        });
        let state_after = self.refresh().await;

        // 异步预热队伍/战队聊天通道（确保部分服务器建立连接后立即激活聊天推送广播）
        {
            let mgr_chat_init = self.clone();
            tokio::spawn(async move {
                let _ = mgr_chat_init
                    .send_rpc(
                        AppRequest {
                            get_team_chat: Some(AppEmpty {}),
                            ..Default::default()
                        },
                        5000,
                    )
                    .await;
                let _ = mgr_chat_init
                    .send_rpc(
                        AppRequest {
                            get_clan_chat: Some(AppEmpty {}),
                            ..Default::default()
                        },
                        5000,
                    )
                    .await;
            });
        }

        // 45s 业务心跳 + 12s 周期全量状态同步 + 3s 常规队友状态同步 + 1.5s 小地图高频位置通道
        let mgr_hb = self.clone();
        let stop_hb = stop_notify.clone();
        tokio::spawn(async move {
            let mut hb_tick = tokio::time::interval(Duration::from_secs(45));
            let mut sync_tick = tokio::time::interval(Duration::from_secs(12));
            let mut team_tick = tokio::time::interval(Duration::from_secs(3));
            let mut fast_tick = tokio::time::interval(Duration::from_millis(1500));
            hb_tick.tick().await;
            sync_tick.tick().await;
            team_tick.tick().await;
            fast_tick.tick().await;
            loop {
                tokio::select! {
                    _ = hb_tick.tick() => {
                        let _ = mgr_hb.send_rpc(AppRequest { get_time: Some(AppEmpty {}), ..Default::default() }, 6000).await;
                    }
                    _ = sync_tick.tick() => {
                        let _ = mgr_hb.refresh().await;
                    }
                    _ = team_tick.tick() => {
                        if !mgr_hb.fast_team_poll.load(Ordering::Relaxed) {
                            mgr_hb.refresh_team_fast().await;
                        }
                    }
                    _ = fast_tick.tick() => {
                        if mgr_hb.fast_team_poll.load(Ordering::Relaxed) {
                            mgr_hb.refresh_team_fast().await;
                        }
                    }
                    _ = stop_hb.notified() => break,
                }
            }
        });

        Ok(state_after)
        })
    }

    fn disconnect_inner(&self) -> RustPlusState {
        let sess_opt = self.session.lock_unpoison().take();
        let had_session = sess_opt.is_some();
        if let Some(sess) = sess_opt {
            sess.closed_by_user.store(true, Ordering::SeqCst);
            let mut map = sess.pending.lock_unpoison();
            for (_, tx) in map.drain() {
                let _ = tx.send(Err("已主动断开连接".to_string()));
            }
            sess.stop_notify.notify_waiters();
        }
        let next = {
            let mut st = self.state.lock_unpoison();
            st.connected = false;
            st.connecting = false;
            st.error = None;
            st.clone()
        };
        if had_session {
            self.live_markers.lock_unpoison().clear();
            self.emit_bot(BotSignal::Disconnected);
        }
        next
    }

    pub async fn disconnect(&self) -> RustPlusState {
        let _guard = self.connect_lock.lock().await;
        self.user_disconnected.store(true, Ordering::SeqCst);
        self.reconnect_gen.fetch_add(1, Ordering::SeqCst);
        self.short_disconnect_streak.store(0, Ordering::Relaxed);
        self.direct_short_drops.store(0, Ordering::Relaxed);
        self.disconnect_inner()
    }

    pub fn disconnect_sync(&self) {
        self.user_disconnected.store(true, Ordering::SeqCst);
        self.reconnect_gen.fetch_add(1, Ordering::SeqCst);
        if let Some(sess) = self.session.lock_unpoison().take() {
            sess.closed_by_user.store(true, Ordering::SeqCst);
            sess.stop_notify.notify_waiters();
        }
    }

    pub async fn send_message(&self, text: &str, channel: &str) -> Result<serde_json::Value, String> {
        let used = self.send_message_internal(text, channel, true).await?;
        Ok(serde_json::json!({ "ok": true, "channel": used }))
    }

    pub(crate) async fn send_message_internal(
        &self,
        text: &str,
        channel: &str,
        emit_bot_log: bool,
    ) -> Result<String, String> {
        let clean = text.trim();
        if clean.is_empty() {
            return Err("发送消息不能为空".to_string());
        }
        if self.session.lock_unpoison().is_none() {
            return Err("尚未连接 Rust+，请先连接游戏服务器".to_string());
        }

        let target = match channel.trim().to_ascii_lowercase().as_str() {
            "team" => "team",
            "clan" => "clan",
            _ => "auto",
        };

        let used_channel = match target {
            "team" => {
                self.send_rpc(
                    AppRequest {
                        send_team_message: Some(AppSendMessage {
                            message: clean.to_string(),
                        }),
                        ..Default::default()
                    },
                    8000,
                )
                .await
                .map(|_| "team".to_string())
                .map_err(|msg| {
                    if msg == "no_team" {
                        "当前账号未加入游戏内队伍，无法发送到队伍频道".to_string()
                    } else if msg.is_empty() {
                        "发送消息到队伍失败".to_string()
                    } else {
                        format!("发送到队伍失败: {msg}")
                    }
                })?
            }
            "clan" => {
                self.send_rpc(
                    AppRequest {
                        send_clan_message: Some(AppSendMessage {
                            message: clean.to_string(),
                        }),
                        ..Default::default()
                    },
                    8000,
                )
                .await
                .map(|_| "clan".to_string())
                .map_err(|msg| {
                    if msg.is_empty() || msg == "no_clan" {
                        "当前账号未加入战队或该服务器未开启战队聊天，无法发送到战队频道".to_string()
                    } else {
                        format!("发送到战队失败: {msg}")
                    }
                })?
            }
            _ => match self
                .send_rpc(
                    AppRequest {
                        send_team_message: Some(AppSendMessage {
                            message: clean.to_string(),
                        }),
                        ..Default::default()
                    },
                    8000,
                )
                .await
            {
                Ok(_) => "team".to_string(),
                Err(msg) if msg == "no_team" => self
                    .send_rpc(
                        AppRequest {
                            send_clan_message: Some(AppSendMessage {
                                message: clean.to_string(),
                            }),
                            ..Default::default()
                        },
                        8000,
                    )
                    .await
                    .map(|_| "clan".to_string())
                    .map_err(|_| "当前账号在游戏内未加入队伍或战队，无法发送消息".to_string())?,
                Err(msg) => {
                    return Err(if msg.is_empty() {
                        "发送消息到队伍失败".to_string()
                    } else {
                        format!("发送失败: {msg}")
                    });
                }
            },
        };

        if emit_bot_log {
            self.emit_bot(BotSignal::OutboundSent {
                channel: used_channel.clone(),
                text: clean.to_string(),
            });
        }
        Ok(used_channel)
    }

    async fn ensure_gateway_token(&self, gw_url: &str, force_refresh: bool) -> Result<String, String> {
        if !force_refresh {
            let v = self.vault.lock_unpoison();
            if !v.gateway_token.trim().is_empty() && v.gateway_url == gw_url {
                return Ok(v.gateway_token.clone());
            }
        }
        let res = self
            .http
            .post(format!("{gw_url}/v1/register"))
            .timeout(Duration::from_secs(8))
            .header("Content-Type", "application/json")
            .body("{}")
            .send()
            .await
            .map_err(|e| format!("连接中转加速网关失败: {e}"))?;
        if !res.status().is_success() {
            return Err(format!("中转网关注册失败 (HTTP {})", res.status().as_u16()));
        }
        let json: serde_json::Value = res.json().await.unwrap_or_default();
        let tok = json["token"].as_str().unwrap_or("").trim().to_string();
        if tok.is_empty() {
            return Err("中转网关未返回有效令牌".to_string());
        }
        {
            let mut v = self.vault.lock_unpoison();
            v.gateway_url = gw_url.to_string();
            v.gateway_token = tok.clone();
            self.persist_vault(&v);
        }
        Ok(tok)
    }

    async fn connect_gateway_ws(
        &self,
        conn: &ConnectionResolved,
    ) -> Result<
        (
            tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>,
            tokio_tungstenite::tungstenite::handshake::client::Response,
        ),
        String,
    > {
        let mode = match conn.mode.as_deref() {
            Some("direct") | Some("proxy") => "proxy",
            _ => "relay",
        };
        let ws_url = build_gateway_ws_url(&conn.gateway_url, mode, &conn.server_id, &conn.host, conn.port)
            .ok_or_else(|| "当前连接参数不支持中转网关隧道".to_string())?;

        for attempt in 0..2 {
            let gw_tok = self.ensure_gateway_token(&conn.gateway_url, attempt > 0).await?;
            let req = build_gateway_ws_request(&ws_url, &gw_tok, conn.subprotocol_header.as_deref())?;
            match tokio::time::timeout(Duration::from_secs(10), tokio_tungstenite::connect_async(req)).await {
                Ok(Ok(pair)) => return Ok(pair),
                Ok(Err(tokio_tungstenite::tungstenite::Error::Http(resp)))
                    if resp.status().as_u16() == 401 =>
                {
                    let body_text = resp
                        .body()
                        .as_deref()
                        .map(|b| String::from_utf8_lossy(b).to_ascii_lowercase())
                        .unwrap_or_default();
                    let is_gateway_auth_err = body_text.contains("missing_bearer_token")
                        || body_text.contains("invalid_token");
                    if is_gateway_auth_err && attempt == 0 {
                        continue;
                    }
                    if is_gateway_auth_err {
                        return Err("中转网关认证失败，请重试".to_string());
                    }
                    return Err(friendly_ws_error(
                        tokio_tungstenite::tungstenite::Error::Http(resp),
                    ));
                }
                Ok(Err(err)) => return Err(friendly_ws_error(err)),
                Err(_) => return Err("连接台湾加速中继超时".to_string()),
            }
        }
        Err("中转网关认证失败，请重试".to_string())
    }
}

type DirectWsPair = (
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>,
    tokio_tungstenite::tungstenite::handshake::client::Response,
);

async fn connect_direct_ws(
    target_url: &str,
    subprotocol: Option<&str>,
    timeout: Duration,
) -> Result<DirectWsPair, String> {
    let fut = async {
        if let Some(proto_header) = subprotocol {
            let parsed = url::Url::parse(target_url).map_err(|e| format!("Rust+ 地址解析失败: {e}"))?;
            let host = parsed.host_str().unwrap_or("companion-rust.facepunch.com");
            let req = Request::builder()
                .uri(target_url)
                .header("Host", host)
                .header("Connection", "Upgrade")
                .header("Upgrade", "websocket")
                .header("Sec-WebSocket-Version", "13")
                .header("Sec-WebSocket-Key", generate_key())
                .header("Sec-WebSocket-Protocol", proto_header)
                .body(())
                .map_err(|e| format!("构造握手请求失败: {e}"))?;
            tokio_tungstenite::connect_async(req)
                .await
                .map_err(friendly_ws_error)
        } else {
            tokio_tungstenite::connect_async(target_url)
                .await
                .map_err(friendly_ws_error)
        }
    };
    match tokio::time::timeout(timeout, fut).await {
        Ok(res) => res,
        Err(_) => Err("无法连接 Rust+ 服务器端口或网络超时，请检查服务器 IP/端口或网络代理".to_string()),
    }
}

pub fn is_ws_network_fallback_eligible(err_msg: &str) -> bool {
    !(err_msg.contains("401")
        || err_msg.contains("403")
        || err_msg.contains("404")
        || err_msg.contains("429"))
}

pub fn build_gateway_ws_url(
    gateway_url: &str,
    mode: &str,
    server_id: &str,
    host: &str,
    port: u16,
) -> Option<String> {
    let clean_gw = gateway_url.trim().trim_end_matches('/');
    let ws_base = if let Some(rest) = clean_gw.strip_prefix("https://") {
        format!("wss://{rest}")
    } else {
        let rest = clean_gw.strip_prefix("http://")?;
        format!("ws://{rest}")
    };
    match mode {
        "relay" if !server_id.trim().is_empty() => {
            let query = url::form_urlencoded::Serializer::new(String::new())
                .append_pair("mode", "relay")
                .append_pair("serverId", server_id.trim())
                .finish();
            Some(format!("{ws_base}/v1/rustplus/ws?{query}"))
        }
        "proxy" if !host.trim().is_empty() && port > 0 => {
            let port_str = port.to_string();
            let query = url::form_urlencoded::Serializer::new(String::new())
                .append_pair("mode", "proxy")
                .append_pair("host", host.trim())
                .append_pair("port", &port_str)
                .finish();
            Some(format!("{ws_base}/v1/rustplus/ws?{query}"))
        }
        _ => None,
    }
}

pub fn build_gateway_ws_request(
    ws_url: &str,
    bearer_token: &str,
    subprotocol: Option<&str>,
) -> Result<Request<()>, String> {
    let parsed = url::Url::parse(ws_url).map_err(|e| format!("中转 WS 地址无效: {e}"))?;
    let host_only = parsed.host_str().ok_or_else(|| "中转 WS 主机为空".to_string())?;
    let host_header = if let Some(p) = parsed.port() {
        format!("{host_only}:{p}")
    } else {
        host_only.to_string()
    };
    let mut builder = Request::builder()
        .uri(ws_url)
        .header("Host", host_header)
        .header("Authorization", format!("Bearer {}", bearer_token.trim()))
        .header("Connection", "Upgrade")
        .header("Upgrade", "websocket")
        .header("Sec-WebSocket-Version", "13")
        .header("Sec-WebSocket-Key", generate_key());
    if let Some(proto) = subprotocol {
        builder = builder.header("Sec-WebSocket-Protocol", proto);
    }
    builder
        .body(())
        .map_err(|e| format!("构造中转 WS 握手失败: {e}"))
}

fn friendly_ws_error(err: tokio_tungstenite::tungstenite::Error) -> String {
    let msg = err.to_string();
    if let tokio_tungstenite::tungstenite::Error::Http(resp) = &err {
        return match resp.status().as_u16() {
            401 | 403 => "Facepunch Relay 认证被拒 (401/403)，请重新打开官方登录更新 AuthToken 或检查 ServerID".to_string(),
            429 => "连接过于频繁被 Facepunch 限流 (429)，请稍候 1 分钟再试".to_string(),
            404 => "未找到对应 Rust+ 服务器会话 (404)，可能服务器已换档或 ServerID 不正确".to_string(),
            _ => format!("Rust+ 连接失败: {msg}"),
        };
    }
    if msg.contains("401") || msg.contains("403") {
        "Facepunch Relay 认证被拒 (401/403)，请重新打开官方登录更新 AuthToken 或检查 ServerID".to_string()
    } else if msg.contains("429") {
        "连接过于频繁被 Facepunch 限流 (429)，请稍候 1 分钟再试".to_string()
    } else if msg.contains("404") {
        "未找到对应 Rust+ 服务器会话 (404)，可能服务器已换档或 ServerID 不正确".to_string()
    } else {
        format!("无法连接 Rust+ 服务器或网络超时: {msg}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rustplus_proto::{AppBroadcast, AppTeamMember};

    #[test]
    fn test_grid_ref_conversion() {
        assert_eq!(grid_ref(0.0, 4000.0, 4000), "A0");
        assert_eq!(grid_ref(2140.0, 1860.0, 4000), "O14");
        assert_eq!(grid_ref(10.0, 10.0, 0), "—");
    }

    #[test]
    fn test_parse_credentials_json_and_kv() {
        let exp = (now_ms() / 1000) + 7200;
        let payload = URL_SAFE_NO_PAD.encode(format!(r#"{{"exp":{exp}}}"#).as_bytes());
        let fake_token = format!("{payload}.fakesig");
        assert!(read_token_expiry_ms(&fake_token).unwrap() > now_ms());

        let (p1, f1) = parse_credential_payload(&format!(
            r#"{{"SteamId":"76561199003043472","Token":"{fake_token}"}}"#
        ));
        assert!(f1.contains(&"steamId".to_string()));
        assert!(f1.contains(&"authToken".to_string()));
        assert_eq!(p1.steam_id.as_deref(), Some("76561199003043472"));

        let (p2, f2) = parse_credential_payload(
            "steamId=76561198011223344 port=28083 ip=1.2.3.4 playerToken=-12345",
        );
        assert_eq!(p2.steam_id.as_deref(), Some("76561198011223344"));
        assert_eq!(p2.host.as_deref(), Some("1.2.3.4"));
        assert_eq!(p2.player_token.as_deref(), Some("-12345"));
        assert!(f2.contains(&"port".to_string()));
    }

    #[tokio::test]
    async fn test_vault_persistence_and_clear() {
        let tmp = std::env::temp_dir().join(format!("sbx-rp-test-{}", now_ms()));
        let mgr = RustPlusManager::with_data_dir(tmp.clone());

        let exp = (now_ms() / 1000) + 7200;
        let payload = URL_SAFE_NO_PAD.encode(format!(r#"{{"exp":{exp}}}"#).as_bytes());
        let fake_token = format!("{payload}.fakesig");

        let (v1, f1, _) = mgr
            .import_raw_text(&format!(r#"{{"SteamId":"76561199003043472","Token":"{fake_token}"}}"#))
            .unwrap();
        assert_eq!(f1.len(), 2);
        assert!(!v1.has_rust_credentials);

        let (v2, _, _) = mgr
            .import_raw_text(
                r#"{"id":"37248211-bf01-40d2-9f21-ffd254596d21","ip":"148.251.88.24","port":"28082","playerToken":"-1496047245"}"#,
            )
            .unwrap();
        assert!(v2.has_rust_credentials);
        assert_eq!(v2.connection_mode.as_deref(), Some("relay"));
        assert_eq!(v2.masked_steam_id, "7656••••••3472");
        assert_eq!(v2.token_expiry_state, "warn");
        assert!(mgr.vault_file.is_file());

        let cleared = mgr.clear_vault().await;
        assert!(!cleared.has_rust_credentials);
        assert!(!mgr.vault_file.exists());
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_protobuf_roundtrip() {
        let req = AppRequest {
            seq: 42,
            player_id: 76561199003043472,
            player_token: -1496047245,
            get_team_info: Some(AppEmpty {}),
            ..Default::default()
        };
        let bytes = req.encode_to_vec();
        let decoded_req = AppRequest::decode(bytes.as_slice()).unwrap();
        assert_eq!(decoded_req.seq, 42);
        assert_eq!(decoded_req.player_id, 76561199003043472);
        assert_eq!(decoded_req.player_token, -1496047245);
        assert!(decoded_req.get_team_info.is_some());

        let msg = AppMessage {
            response: None,
            broadcast: Some(AppBroadcast {
                team_changed: Some(crate::rustplus_proto::AppTeamChanged {
                    player_id: 76561199003043472,
                    team_info: AppTeamInfo {
                        leader_steam_id: 76561199003043472,
                        members: vec![AppTeamMember {
                            steam_id: 76561199003043472,
                            name: "Kestrel".to_string(),
                            x: 2140.0,
                            y: 1860.0,
                            is_online: Some(true),
                            spawn_time: Some(100),
                            is_alive: Some(true),
                            death_time: None,
                        }],
                    },
                }),
                clan_changed: None,
                ..Default::default()
            }),
        };
        let m_bytes = msg.encode_to_vec();
        let decoded_msg = AppMessage::decode(m_bytes.as_slice()).unwrap();
        let tc = decoded_msg.broadcast.unwrap().team_changed.unwrap();
        assert_eq!(tc.team_info.members[0].name, "Kestrel");
    }

    #[test]
    fn test_apply_team_info_omitted_is_alive_defaults_to_dead() {
        let mut st = RustPlusState {
            map_size: 4000,
            ..Default::default()
        };
        let ti = AppTeamInfo {
            leader_steam_id: 76561199003043472,
            members: vec![
                AppTeamMember {
                    steam_id: 76561199003043472,
                    name: "AlivePlayer".to_string(),
                    x: 2000.0,
                    y: 2000.0,
                    is_online: Some(true),
                    spawn_time: Some(100),
                    is_alive: Some(true),
                    death_time: None,
                },
                AppTeamMember {
                    steam_id: 76561199003043473,
                    name: "DeadOmitted".to_string(),
                    x: 1500.0,
                    y: 2500.0,
                    is_online: Some(true),
                    spawn_time: Some(100),
                    // 服务端序列化 false 时省略 optional bool tag 7
                    is_alive: None,
                    death_time: Some(180),
                },
            ],
        };
        RustPlusManager::apply_team_info(&mut st, &ti);
        assert_eq!(st.members.len(), 2);
        assert!(st.members[0].is_alive);
        assert_eq!(st.members[0].hp, 100);
        assert!(!st.members[1].is_alive);
        assert_eq!(st.members[1].hp, 0);
        assert_eq!(st.members[1].death_time, Some(180));
    }

    #[test]
    fn test_multi_server_vault_and_sanitization() {
        let tmp = std::env::temp_dir().join(format!("sbx-rp-multi-{}", now_ms()));
        let mgr = RustPlusManager::with_data_dir(tmp.clone());

        // 归档第 1 个服务器（仅 host + port）
        let st1 = mgr.save_credentials(CredentialPatch {
            steam_id: Some("76561199003043472".to_string()),
            player_token: Some("-11111111".to_string()),
            host: Some("198.51.100.10".to_string()),
            port: Some(serde_json::json!(28082)),
            ..Default::default()
        });
        assert_eq!(st1.saved_servers.len(), 1);
        assert_eq!(st1.saved_servers[0].key, "198.51.100.10:28082");
        assert_eq!(st1.saved_servers[0].name, "198.51.100.10:28082");

        // 传入服务器真实名称后更新同一条记录，再以空名称触发归档应保留已有名称
        mgr.upsert_saved_server(Some("Rust Test Vanilla"));
        mgr.upsert_saved_server(None);
        assert_eq!(
            mgr.get_vault_status().saved_servers[0].name,
            "Rust Test Vanilla"
        );

        // 归档第 2 个服务器（带 server_id，与第 1 个同 IP 不同端口以验证 find_saved_server_by_ip 取最新）
        std::thread::sleep(Duration::from_millis(2));
        let st2 = mgr.save_credentials(CredentialPatch {
            server_id: Some("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee".to_string()),
            auth_token: Some("dummy-auth-token-1234567890".to_string()),
            player_token: Some("-22222222".to_string()),
            host: Some("198.51.100.10".to_string()),
            port: Some(serde_json::json!(28083)),
            ..Default::default()
        });
        assert_eq!(st2.saved_servers.len(), 2);
        assert_eq!(
            mgr.current_server_key().as_deref(),
            Some("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee")
        );

        let matched = mgr.find_saved_server_by_ip("198.51.100.10").unwrap();
        assert_eq!(matched.key, "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");
        assert_eq!(matched.player_token, "-22222222");

        // 再归档 11 个不同 server_id，验证总数上限 12 条
        for i in 0..11 {
            mgr.save_credentials(CredentialPatch {
                server_id: Some(format!("11111111-2222-3333-4444-{i:012}")),
                player_token: Some(format!("-99000{i}")),
                host: Some(format!("203.0.113.{}", 10 + i)),
                port: Some(serde_json::json!(28082)),
                ..Default::default()
            });
        }
        let status = mgr.get_vault_status();
        assert_eq!(status.saved_servers.len(), 12);

        // 序列化前端状态，确认绝不泄露 playerToken 字段或 token 值
        let serialized = serde_json::to_string(&status.saved_servers).unwrap();
        assert!(!serialized.contains("playerToken"));
        assert!(!serialized.contains("-22222222"));
        assert!(!serialized.contains("-99000"));

        // 移除指定服务器并验证返回列表
        let after_remove = mgr.remove_saved_server("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");
        assert_eq!(after_remove.len(), 11);
        assert!(after_remove
            .iter()
            .all(|s| s.key != "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_gateway_ws_url_and_fallback_eligibility() {
        assert_eq!(
            build_gateway_ws_url("https://api.scrapbox.example.com/", "relay", "srv-1234", "", 0).as_deref(),
            Some("wss://api.scrapbox.example.com/v1/rustplus/ws?mode=relay&serverId=srv-1234")
        );
        assert_eq!(
            build_gateway_ws_url("http://127.0.0.1:8799", "proxy", "", "45.1.2.3", 28082).as_deref(),
            Some("ws://127.0.0.1:8799/v1/rustplus/ws?mode=proxy&host=45.1.2.3&port=28082")
        );
        assert!(!is_ws_network_fallback_eligible("Facepunch Relay 认证被拒 (401/403)"));
        assert!(!is_ws_network_fallback_eligible("被限流 (429)"));
        assert!(is_ws_network_fallback_eligible("无法连接 Rust+ 服务器端口或网络超时"));

        // 特殊字符 URL 编码 & Host 头含非默认端口校验
        let encoded_url = build_gateway_ws_url("http://127.0.0.1:8799", "relay", "srv+1/2=3", "", 0).unwrap();
        assert!(encoded_url.contains("serverId=srv%2B1%2F2%3D3"));

        let req_with_port = build_gateway_ws_request(&encoded_url, "tok123", None).unwrap();
        assert_eq!(
            req_with_port.headers().get("Host").and_then(|v| v.to_str().ok()),
            Some("127.0.0.1:8799")
        );

        let req_default_port = build_gateway_ws_request(
            "wss://api.scrapbox.example.com/v1/rustplus/ws?mode=relay&serverId=srv-1",
            "tok123",
            None,
        )
        .unwrap();
        assert_eq!(
            req_default_port.headers().get("Host").and_then(|v| v.to_str().ok()),
            Some("api.scrapbox.example.com")
        );
    }

    #[test]
    fn test_apply_pairing_server_clears_old_server_fields_and_disambiguates_same_ip() {
        let tmp = std::env::temp_dir().join(format!("sbx-rp-pair-{}", now_ms()));
        let mgr = RustPlusManager::with_data_dir(tmp.clone());

        // 初始无 gateway_token 时 has_gateway_token 应为 false
        assert!(!mgr.get_vault_status().has_gateway_token);

        // 先模拟 Steam 登录写入 auth_token
        mgr.save_credentials(CredentialPatch {
            steam_id: Some("76561199003043472".to_string()),
            auth_token: Some("dummy-auth-token-1234567890".to_string()),
            ..Default::default()
        });

        // 1. 配对第一台服务器（带 server_id 与 host/port）
        let st1 = mgr
            .apply_pairing_server(
                Some("11111111-1111-1111-1111-111111111111"),
                Some("198.51.100.10"),
                Some(28082),
                Some("76561199003043472"),
                "-1001",
                Some("Server Alpha"),
            )
            .unwrap();
        assert_eq!(st1.host.as_deref(), Some("198.51.100.10"));
        assert_eq!(st1.port, Some(28082));
        assert_eq!(st1.connection_mode.as_deref(), Some("relay"));
        assert_eq!(st1.masked_server_id, "1111••••••1111");

        // 2. 配对第二台同 IP 服务器（无 server_id），必须彻底清除旧 server_id，不能残留
        std::thread::sleep(Duration::from_millis(2));
        let st2 = mgr
            .apply_pairing_server(
                None,
                Some("198.51.100.10"),
                Some(28083),
                None,
                "-2002",
                Some("Server Beta"),
            )
            .unwrap();
        assert_ne!(st2.connection_mode.as_deref(), Some("relay"));
        assert_eq!(mgr.current_server_key().as_deref(), Some("198.51.100.10:28083"));
        assert_eq!(st2.host.as_deref(), Some("198.51.100.10"));
        assert_eq!(st2.port, Some(28083));

        // 3. 配对第三台仅 server_id 服务器（无 host/port），必须彻底清除旧 host/port
        let st3 = mgr
            .apply_pairing_server(
                Some("33333333-3333-3333-3333-333333333333"),
                None,
                None,
                None,
                "-3003",
                Some("Server Gamma"),
            )
            .unwrap();
        assert_eq!(st3.host, None);
        assert_eq!(st3.port, None);
        assert_eq!(
            mgr.current_server_key().as_deref(),
            Some("33333333-3333-3333-3333-333333333333")
        );

        // 4. 同 IP 下多服按 server_name 精确匹配消歧
        let hit_alpha = mgr
            .find_matching_saved_server(Some("198.51.100.10"), Some("Server Alpha"))
            .unwrap();
        assert_eq!(hit_alpha.name, "Server Alpha");
        assert_eq!(hit_alpha.port, 28082);

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_sticky_gateway_and_multi_client_kick_hints() {
        // 1. auto 模式下处于冷却窗口内应粘滞切网关，窗口过期或显式 direct 模式不切
        assert!(should_prefer_gateway_sticky("auto", true, 2000, 1500));
        assert!(!should_prefer_gateway_sticky("auto", true, 1500, 1500));
        assert!(!should_prefer_gateway_sticky("direct", true, 2000, 1500));
        assert!(!should_prefer_gateway_sticky("auto", false, 2000, 1500));

        // 2. 连续 3 次短时断连或网关侧连续 2 次收到远端 Close 应触发多端互踢提示
        assert!(classify_disconnect_hint(1, false, true).is_none());
        assert!(classify_disconnect_hint(2, false, true).is_none());
        assert!(classify_disconnect_hint(2, true, true)
            .unwrap()
            .contains("同时在线互踢"));
        assert!(classify_disconnect_hint(3, false, false)
            .unwrap()
            .contains("手机官方 Rust+ App"));

        // 3. get_team_chat / get_clan_chat Protobuf 编解码验证
        let req = AppRequest {
            seq: 9,
            player_id: 76561198000000001,
            player_token: -123,
            get_team_chat: Some(AppEmpty {}),
            get_clan_chat: Some(AppEmpty {}),
            ..Default::default()
        };
        let bytes = req.encode_to_vec();
        let decoded = AppRequest::decode(bytes.as_slice()).unwrap();
        assert!(decoded.get_team_chat.is_some());
        assert!(decoded.get_clan_chat.is_some());
    }
}
