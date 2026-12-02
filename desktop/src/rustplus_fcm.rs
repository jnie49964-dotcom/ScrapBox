use crate::local_engine::{resolve_default_data_dir, DEFAULT_GATEWAY_URL};
use crate::rustplus::RustPlusManager;
use crate::MutexExt;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use futures_util::StreamExt;
use prost::Message as ProstMessage;
use rustls_pki_types::ServerName;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::env;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::Notify;
use tokio_rustls::rustls::{ClientConfig, RootCertStore};
use tokio_rustls::TlsConnector;

const FCM_SENDER_ID: &str = "976529667804";
const GMS_APP_ID: &str = "1:976529667804:android:d6f1ddeb4403b338fea619";
const ANDROID_PACKAGE: &str = "com.facepunch.rust.companion";
const ANDROID_CERT: &str = "E28D05345FB78A7A1A63D70F4A302DBF426CA5AD";
const EXPO_PROJECT_ID: &str = "49451aca-a822-41e6-ad59-955718d0ff9c";

const FIS_ENDPOINT: &str =
    "https://firebaseinstallations.googleapis.com/v1/projects/rust-companion-app/installations";
const CHECKIN_ENDPOINT: &str = "https://android.clients.google.com/checkin";
const C2DM_REGISTER_ENDPOINT: &str = "https://android.clients.google.com/c2dm/register3";
const EXPO_ENDPOINT: &str = "https://exp.host/--/api/v2/push/getExpoPushToken";
const FACEPUNCH_PUSH_REGISTER_ENDPOINT: &str =
    "https://companion-rust.facepunch.com/api/push/register";
const MTALK_HOST: &str = "mtalk.google.com";
const MTALK_PORT: u16 = 5228;

const MCS_VERSION: u8 = 41;
const MCS_TAG_HEARTBEAT_PING: u8 = 0;
const MCS_TAG_HEARTBEAT_ACK: u8 = 1;
const MCS_TAG_LOGIN_REQUEST: u8 = 2;
const MCS_TAG_LOGIN_RESPONSE: u8 = 3;
const MCS_TAG_CLOSE: u8 = 4;
const MCS_TAG_IQ_STANZA: u8 = 7;
const MCS_TAG_DATA_MESSAGE_STANZA: u8 = 8;

/// Facepunch Rust+ 官方公开客户端 Firebase API Key（支持环境变量覆盖）
fn companion_firebase_api_key() -> String {
    if let Ok(v) = env::var("RUST_COMPANION_FIREBASE_KEY") {
        let trimmed = v.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    ["AIzaSyB5", "y2y-Tzqb4", "-I4Qnlsh_", "9naYv_TD8pCvY"].concat()
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn sha256_hex(input: &str) -> String {
    let mut h = Sha256::new();
    h.update(input.as_bytes());
    hex::encode(h.finalize())
}

fn fill_random_bytes(buf: &mut [u8]) {
    let _ = tokio_rustls::rustls::crypto::ring::default_provider()
        .secure_random
        .fill(buf);
}

fn generate_firebase_fid() -> String {
    let mut buf = [0u8; 17];
    fill_random_bytes(&mut buf);
    buf[0] = 0b0111_0000 | (buf[0] & 0b0000_1111);
    URL_SAFE_NO_PAD.encode(buf)
}

fn generate_uuid_v4() -> String {
    let mut b = [0u8; 16];
    fill_random_bytes(&mut b);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    format!(
        "{:08x}-{:04x}-{:04x}-{:04x}-{:012x}",
        u32::from_be_bytes([b[0], b[1], b[2], b[3]]),
        u16::from_be_bytes([b[4], b[5]]),
        u16::from_be_bytes([b[6], b[7]]),
        u16::from_be_bytes([b[8], b[9]]),
        ((b[10] as u64) << 40)
            | ((b[11] as u64) << 32)
            | ((b[12] as u64) << 24)
            | ((b[13] as u64) << 16)
            | ((b[14] as u64) << 8)
            | (b[15] as u64)
    )
}

/// 解析 Windows 注册表 `ProxyServer` 字符串为规范 `http://host:port`（兼容 `http=...;https=...`）
pub fn parse_windows_proxy_server(raw: &str) -> Option<String> {
    let s = raw.trim();
    if s.is_empty() {
        return None;
    }

    let picked = if s.contains('=') {
        let mut https_val = None;
        let mut http_val = None;
        let mut socks_val = None;
        for part in s.split(';') {
            let Some((k, v)) = part.split_once('=') else {
                continue;
            };
            let key = k.trim().to_ascii_lowercase();
            let val = v.trim();
            if val.is_empty() {
                continue;
            }
            match key.as_str() {
                "https" => https_val = Some(val.to_string()),
                "http" => http_val = Some(val.to_string()),
                "socks" | "socks5" => socks_val = Some(format!("socks5://{val}")),
                _ => {}
            }
        }
        https_val.or(http_val).or(socks_val)?
    } else {
        s.to_string()
    };

    if picked.contains("://") {
        Some(picked)
    } else {
        Some(format!("http://{picked}"))
    }
}

/// 探测本机代理配置（环境变量优先，Windows 回退读取 Internet Settings 注册表）
pub fn detect_system_proxy() -> Option<String> {
    for key in ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"] {
        if let Ok(val) = env::var(key) {
            if let Some(norm) = parse_windows_proxy_server(&val) {
                return Some(norm);
            }
        }
    }

    #[cfg(windows)]
    {
        if let Ok(hkcu) = winreg::RegKey::predef(winreg::enums::HKEY_CURRENT_USER)
            .open_subkey("Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings")
        {
            let enabled: u32 = hkcu.get_value("ProxyEnable").unwrap_or(0);
            if enabled == 1 {
                if let Ok(server) = hkcu.get_value::<String, _>("ProxyServer") {
                    if let Some(norm) = parse_windows_proxy_server(&server) {
                        return Some(norm);
                    }
                }
            }
        }
    }

    None
}

/// 创建带本机系统代理支持与回环直连排除的 HTTP 客户端
pub fn build_http_client() -> reqwest::Client {
    let mut builder = reqwest::Client::builder().user_agent("ScrapBox/0.3");
    if let Some(proxy_url) = detect_system_proxy() {
        if let Ok(proxy) = reqwest::Proxy::all(&proxy_url) {
            let proxy = proxy.no_proxy(reqwest::NoProxy::from_string("127.0.0.1,localhost,::1"));
            builder = builder.proxy(proxy);
        }
    }
    builder.build().expect("初始化 HTTP 客户端失败")
}

// ---------------- Android Checkin & MCS Protobuf 结构 ----------------

#[derive(Clone, PartialEq, ProstMessage)]
struct ChromeBuildProto {
    #[prost(int32, tag = "1")]
    platform: i32,
    #[prost(string, tag = "2")]
    chrome_version: String,
    #[prost(int32, tag = "3")]
    channel: i32,
}

#[derive(Clone, PartialEq, ProstMessage)]
struct AndroidCheckinProto {
    #[prost(int32, tag = "12")]
    r#type: i32,
    #[prost(message, optional, tag = "13")]
    chrome_build: Option<ChromeBuildProto>,
}

#[derive(Clone, PartialEq, ProstMessage)]
struct AndroidCheckinRequest {
    #[prost(int64, optional, tag = "2")]
    id: Option<i64>,
    #[prost(message, optional, tag = "4")]
    checkin: Option<AndroidCheckinProto>,
    #[prost(fixed64, optional, tag = "13")]
    security_token: Option<u64>,
    #[prost(int32, optional, tag = "14")]
    fragment: Option<i32>,
}

#[derive(Clone, PartialEq, ProstMessage)]
struct AndroidCheckinResponse {
    #[prost(bool, optional, tag = "1")]
    stats_ok: Option<bool>,
    #[prost(fixed64, optional, tag = "7")]
    android_id: Option<u64>,
    #[prost(fixed64, optional, tag = "8")]
    security_token: Option<u64>,
}

#[derive(Clone, PartialEq, ProstMessage)]
struct McsSetting {
    #[prost(string, tag = "1")]
    name: String,
    #[prost(string, tag = "2")]
    value: String,
}

#[derive(Clone, PartialEq, ProstMessage)]
struct McsErrorInfo {
    #[prost(int32, tag = "1")]
    code: i32,
    #[prost(string, optional, tag = "2")]
    message: Option<String>,
}

#[derive(Clone, PartialEq, ProstMessage)]
struct McsLoginRequest {
    #[prost(string, tag = "1")]
    id: String,
    #[prost(string, tag = "2")]
    domain: String,
    #[prost(string, tag = "3")]
    user: String,
    #[prost(string, tag = "4")]
    resource: String,
    #[prost(string, tag = "5")]
    auth_token: String,
    #[prost(string, optional, tag = "6")]
    device_id: Option<String>,
    #[prost(message, repeated, tag = "8")]
    setting: Vec<McsSetting>,
    #[prost(string, repeated, tag = "10")]
    received_persistent_id: Vec<String>,
    #[prost(bool, optional, tag = "12")]
    adaptive_heartbeat: Option<bool>,
    #[prost(bool, optional, tag = "14")]
    use_rmq2: Option<bool>,
    #[prost(int32, optional, tag = "16")]
    auth_service: Option<i32>,
    #[prost(int32, optional, tag = "17")]
    network_type: Option<i32>,
}

#[derive(Clone, PartialEq, ProstMessage)]
struct McsLoginResponse {
    #[prost(string, tag = "1")]
    id: String,
    #[prost(message, optional, tag = "3")]
    error: Option<McsErrorInfo>,
}

#[derive(Clone, PartialEq, ProstMessage)]
struct McsAppData {
    #[prost(string, tag = "1")]
    key: String,
    #[prost(string, tag = "2")]
    value: String,
}

#[derive(Clone, PartialEq, ProstMessage)]
struct McsDataMessageStanza {
    #[prost(string, optional, tag = "2")]
    id: Option<String>,
    #[prost(string, tag = "3")]
    from: String,
    #[prost(string, tag = "5")]
    category: String,
    #[prost(message, repeated, tag = "7")]
    app_data: Vec<McsAppData>,
    #[prost(string, optional, tag = "9")]
    persistent_id: Option<String>,
    #[prost(bytes = "vec", optional, tag = "21")]
    raw_data: Option<Vec<u8>>,
}

fn encode_varint(mut v: usize, out: &mut Vec<u8>) {
    while v >= 0x80 {
        out.push(((v & 0x7f) as u8) | 0x80);
        v >>= 7;
    }
    out.push(v as u8);
}

async fn read_varint<R: AsyncRead + Unpin>(reader: &mut R) -> Result<usize, String> {
    let mut res = 0usize;
    let mut shift = 0u32;
    loop {
        let mut b = [0u8; 1];
        reader
            .read_exact(&mut b)
            .await
            .map_err(|e| format!("读取 MCS 帧长度失败: {e}"))?;
        res |= ((b[0] & 0x7f) as usize) << shift;
        if (b[0] & 0x80) == 0 {
            return Ok(res);
        }
        shift += 7;
        if shift >= 35 {
            return Err("MCS varint 长度溢出".to_string());
        }
    }
}

fn pick_ci(map: &HashMap<String, String>, keys: &[&str]) -> String {
    for target in keys {
        for (k, v) in map {
            if k.eq_ignore_ascii_case(target) {
                let s = v.trim();
                if !s.is_empty() {
                    return s.to_string();
                }
            }
        }
    }
    String::new()
}

fn pick_json_ci(map: &serde_json::Map<String, serde_json::Value>, keys: &[&str]) -> String {
    for target in keys {
        for (k, v) in map {
            if k.eq_ignore_ascii_case(target) {
                let s = match v {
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

#[derive(Debug, Clone, PartialEq, Eq)]
struct ParsedPairingPush {
    id: String,
    ip: String,
    port: u16,
    player_id: String,
    player_token: String,
    name: String,
}

/// 从 MCS DataMessageStanza 的 `app_data` 中提取游戏服务器配对数据
fn extract_pairing_from_app_data(
    app_data: &[McsAppData],
    raw_data: Option<&[u8]>,
) -> Option<ParsedPairingPush> {
    let mut kv: HashMap<String, String> = HashMap::new();
    for item in app_data {
        kv.insert(item.key.clone(), item.value.clone());
    }

    let mut json_map = serde_json::Map::new();
    let mut body_candidates = Vec::new();
    let body_val = pick_ci(&kv, &["body", "data", "payload"]);
    if !body_val.is_empty() {
        body_candidates.push(body_val);
    }
    if let Some(raw) = raw_data {
        if let Ok(s) = std::str::from_utf8(raw) {
            body_candidates.push(s.to_string());
        }
    }

    for candidate in body_candidates {
        let trimmed = candidate.trim();
        if !trimmed.starts_with('{') {
            continue;
        }
        if let Ok(serde_json::Value::Object(map)) = serde_json::from_str::<serde_json::Value>(trimmed)
        {
            for (k, v) in map {
                json_map.insert(k, v);
            }
        }
    }

    // 把顶层 kv 一并补充进统一映射
    for (k, v) in &kv {
        json_map
            .entry(k.clone())
            .or_insert_with(|| serde_json::Value::String(v.clone()));
    }

    let push_type = pick_json_ci(&json_map, &["type"]).to_ascii_lowercase();
    if !push_type.is_empty() && push_type != "server" {
        return None;
    }

    let player_token = pick_json_ci(&json_map, &["playerToken", "player_token"]);
    let id = pick_json_ci(&json_map, &["id", "serverId", "server_id"]);
    let ip = pick_json_ci(&json_map, &["ip", "host", "serverIp", "address"]);
    if player_token.is_empty() || (id.is_empty() && ip.is_empty()) {
        return None;
    }

    let port = pick_json_ci(&json_map, &["port", "appPort"])
        .parse::<u16>()
        .ok()
        .filter(|&p| p > 0)
        .unwrap_or(0);
    let player_id = pick_json_ci(&json_map, &["playerId", "steamId", "steam_id"]);
    let name = {
        let n = pick_json_ci(&json_map, &["name", "serverName", "title"]);
        if n.is_empty() {
            if !ip.is_empty() {
                if port > 0 {
                    format!("{ip}:{port}")
                } else {
                    ip.clone()
                }
            } else {
                "Rust 服务器".to_string()
            }
        } else {
            n
        }
    };

    Some(ParsedPairingPush {
        id,
        ip,
        port,
        player_id,
        player_token,
        name,
    })
}

fn default_pair_mode() -> String {
    "auto".to_string()
}

fn default_gw_url() -> String {
    DEFAULT_GATEWAY_URL.to_string()
}

fn normalize_pair_mode(raw: &str) -> String {
    match raw.trim().to_ascii_lowercase().as_str() {
        "cloud" | "local" | "auto" => raw.trim().to_ascii_lowercase(),
        _ => "auto".to_string(),
    }
}

/// 持久化在本地的 FCM / Expo / MCS 设备凭据（不含 SteamAuth 原文，仅存哈希对比变更）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FcmPersistedData {
    #[serde(default)]
    android_id: String,
    #[serde(default)]
    security_token: String,
    #[serde(default)]
    fcm_token: String,
    #[serde(default)]
    expo_push_token: String,
    #[serde(default)]
    device_id: String,
    #[serde(default)]
    registered_auth_hash: String,
    #[serde(default)]
    persistent_ids: Vec<String>,
    #[serde(default = "default_pair_mode")]
    mode: String,
    #[serde(default = "default_gw_url")]
    gateway_url: String,
    #[serde(default)]
    gateway_token: String,
}

impl Default for FcmPersistedData {
    fn default() -> Self {
        Self {
            android_id: String::new(),
            security_token: String::new(),
            fcm_token: String::new(),
            expo_push_token: String::new(),
            device_id: String::new(),
            registered_auth_hash: String::new(),
            persistent_ids: Vec::new(),
            mode: default_pair_mode(),
            gateway_url: default_gw_url(),
            gateway_token: String::new(),
        }
    }
}

/// 返回给前端的原生配对推送通道状态
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FcmPushStatus {
    pub status: String, // "idle" | "registering" | "listening" | "standby" | "error"
    pub registered: bool,
    pub mode: String,      // "auto" | "cloud" | "local"
    pub transport: String, // "none" | "local" | "cloud"
    pub detail: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_paired_server: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_paired_at: Option<u64>,
}

impl Default for FcmPushStatus {
    fn default() -> Self {
        Self {
            status: "idle".to_string(),
            registered: false,
            mode: "auto".to_string(),
            transport: "none".to_string(),
            detail: "尚未登录 Steam，请点击「软件内登录 Steam（免复制）」后自动开启配对监听".to_string(),
            error: None,
            last_paired_server: None,
            last_paired_at: None,
        }
    }
}

#[derive(Clone)]
pub struct FcmPushManager {
    http: reqwest::Client,
    rustplus: RustPlusManager,
    data_file: PathBuf,
    creds: Arc<Mutex<FcmPersistedData>>,
    status: Arc<Mutex<FcmPushStatus>>,
    wake_notify: Arc<Notify>,
    stop_notify: Arc<Notify>,
    stop_flag: Arc<AtomicBool>,
    prefer_cloud: Arc<AtomicBool>,
    wake_requested: Arc<AtomicBool>,
}

enum CloudSessionExit {
    WokenOrStopped,
    TimedOut,
}

impl FcmPushManager {
    pub fn new(http: reqwest::Client, rustplus: RustPlusManager) -> Self {
        Self::with_data_dir(http, rustplus, resolve_default_data_dir())
    }

    pub fn with_data_dir(
        http: reqwest::Client,
        rustplus: RustPlusManager,
        data_dir: PathBuf,
    ) -> Self {
        let data_file = data_dir.join("rustplus-fcm.json");
        let mut loaded = fs::read_to_string(&data_file)
            .ok()
            .and_then(|raw| serde_json::from_str::<FcmPersistedData>(&raw).ok())
            .unwrap_or_default();
        if loaded.device_id.trim().is_empty() {
            loaded.device_id = generate_uuid_v4();
        }
        loaded.mode = normalize_pair_mode(&loaded.mode);
        if loaded.gateway_url.trim().is_empty() {
            loaded.gateway_url = default_gw_url();
        }
        let init_mode = loaded.mode.clone();
        let initial_prefer_cloud = init_mode == "cloud" || (init_mode == "auto" && detect_system_proxy().is_none());
        Self {
            http,
            rustplus,
            data_file,
            creds: Arc::new(Mutex::new(loaded)),
            status: Arc::new(Mutex::new(FcmPushStatus {
                mode: init_mode,
                ..Default::default()
            })),
            wake_notify: Arc::new(Notify::new()),
            stop_notify: Arc::new(Notify::new()),
            stop_flag: Arc::new(AtomicBool::new(false)),
            prefer_cloud: Arc::new(AtomicBool::new(initial_prefer_cloud)),
            wake_requested: Arc::new(AtomicBool::new(false)),
        }
    }

    pub fn get_status(&self) -> FcmPushStatus {
        self.status.lock_unpoison().clone()
    }

    pub fn notify_credentials_updated(&self) {
        self.wake_requested.store(true, Ordering::SeqCst);
        self.wake_notify.notify_one();
    }

    /// 显式唤醒处于省资源待机态的云端/本地配对监听
    pub fn wake_for_pairing(&self) -> FcmPushStatus {
        self.wake_requested.store(true, Ordering::SeqCst);
        self.wake_notify.notify_one();
        self.get_status()
    }

    /// 切换配对监听线路模式（auto 智能 / cloud 台湾云端加速 / local 仅本机直连 Google）
    pub fn set_mode(&self, mode: &str, gateway_url: Option<String>) -> FcmPushStatus {
        let normalized = normalize_pair_mode(mode);
        {
            let mut creds = self.creds.lock_unpoison();
            creds.mode = normalized.clone();
            if let Some(url) = gateway_url {
                let clean = url.trim().trim_end_matches('/').to_string();
                if !clean.is_empty() && clean != creds.gateway_url {
                    creds.gateway_url = clean;
                    creds.gateway_token.clear();
                }
            }
            self.persist_creds(&creds);
        }
        {
            let mut st = self.status.lock_unpoison();
            st.mode = normalized.clone();
        }
        self.prefer_cloud.store(
            normalized == "cloud" || (normalized == "auto" && detect_system_proxy().is_none()),
            Ordering::SeqCst,
        );
        self.wake_requested.store(true, Ordering::SeqCst);
        self.wake_notify.notify_one();
        self.get_status()
    }

    pub fn retry_now(&self) -> FcmPushStatus {
        {
            let mut creds = self.creds.lock_unpoison();
            creds.registered_auth_hash.clear();
            self.persist_creds(&creds);
        }
        self.wake_requested.store(true, Ordering::SeqCst);
        self.wake_notify.notify_one();
        self.get_status()
    }

    pub async fn reset(&self) -> FcmPushStatus {
        let (mode, gw_url, gw_tok) = {
            let mut creds = self.creds.lock_unpoison();
            let device_id = creds.device_id.clone();
            let mode = creds.mode.clone();
            let gw_url = creds.gateway_url.clone();
            let gw_tok = creds.gateway_token.clone();
            *creds = FcmPersistedData {
                device_id,
                mode: mode.clone(),
                gateway_url: gw_url.clone(),
                gateway_token: gw_tok.clone(),
                ..Default::default()
            };
            let _ = fs::remove_file(&self.data_file);
            (mode, gw_url, gw_tok)
        };
        let _ = (gw_url, gw_tok);
        {
            let mut st = self.status.lock_unpoison();
            *st = FcmPushStatus {
                mode,
                ..Default::default()
            };
        }
        self.wake_requested.store(true, Ordering::SeqCst);
        self.wake_notify.notify_one();
        self.get_status()
    }

    pub fn stop_sync(&self) {
        self.stop_flag.store(true, Ordering::SeqCst);
        self.stop_notify.notify_waiters();
        self.wake_notify.notify_one();
    }

    fn persist_creds(&self, creds: &FcmPersistedData) {
        if let Some(dir) = self.data_file.parent() {
            let _ = fs::create_dir_all(dir);
        }
        if let Ok(json) = serde_json::to_string_pretty(creds) {
            let _ = fs::write(&self.data_file, json);
        }
    }

    fn set_status(
        &self,
        status: &str,
        registered: bool,
        transport: &str,
        detail: String,
        error: Option<String>,
    ) {
        let mode = self.creds.lock_unpoison().mode.clone();
        let mut st = self.status.lock_unpoison();
        st.status = status.to_string();
        st.registered = registered;
        st.mode = mode;
        st.transport = transport.to_string();
        st.detail = detail;
        st.error = error;
    }

    /// 在 Tokio 运行时启动后台配对推送守护任务
    pub fn spawn_background(&self, rt: &tokio::runtime::Runtime) {
        let mgr = self.clone();
        rt.spawn(async move {
            mgr.background_loop().await;
        });
    }

    async fn background_loop(&self) {
        let mut backoff_secs = 2u64;
        // 避免网关返回 404 且本机无法连 Google 时在云端/本地之间无退避来回切换
        let mut cloud_404_backoff = false;
        loop {
            if self.stop_flag.load(Ordering::SeqCst) {
                break;
            }
            self.wake_requested.store(false, Ordering::SeqCst);

            let Some(auth_token) = self.rustplus.get_auth_token() else {
                cloud_404_backoff = false;
                self.set_status(
                    "idle",
                    false,
                    "none",
                    "尚未登录 Steam，请点击「软件内登录 Steam（免复制）」后自动开启配对监听".to_string(),
                    None,
                );
                tokio::select! {
                    _ = self.wake_notify.notified() => {}
                    _ = self.stop_notify.notified() => break,
                }
                continue;
            };

            let mode = self.creds.lock_unpoison().mode.clone();
            let use_cloud = mode == "cloud" || (mode == "auto" && self.prefer_cloud.load(Ordering::SeqCst));

            if use_cloud {
                match self.run_cloud_pair_session(&auth_token).await {
                    Ok(CloudSessionExit::WokenOrStopped) => {
                        backoff_secs = 2;
                        cloud_404_backoff = false;
                    }
                    Ok(CloudSessionExit::TimedOut) => {
                        backoff_secs = 2;
                        cloud_404_backoff = false;
                        if self.rustplus.get_state().connected && !self.wake_requested.swap(false, Ordering::SeqCst) {
                            self.set_status(
                                "standby",
                                true,
                                "cloud",
                                "已连接服务器，云端配对监听处于省流待机（进新服或点「开启配对监听」自动唤醒）".to_string(),
                                None,
                            );
                            tokio::select! {
                                _ = self.wake_notify.notified() => {}
                                _ = self.stop_notify.notified() => break,
                            }
                        }
                    }
                    Err(err) => {
                        let is_auth_err = err.contains("401") || err.contains("403");
                        if mode == "auto"
                            && (err.contains("404")
                                || (!cloud_404_backoff
                                    && !is_auth_err
                                    && detect_system_proxy().is_some()))
                        {
                            // 远端网关不可用或遭遇 429/5xx/超时且检测到本地存在系统代理时，允许先尝试一次本地通道
                            cloud_404_backoff = true;
                            self.prefer_cloud.store(false, Ordering::SeqCst);
                            continue;
                        }
                        self.set_status("error", false, "cloud", format!("云端配对通道异常：{err}"), Some(err));
                        tokio::select! {
                            _ = tokio::time::sleep(Duration::from_secs(backoff_secs)) => {}
                            _ = self.wake_notify.notified() => { backoff_secs = 2; }
                            _ = self.stop_notify.notified() => break,
                        }
                        cloud_404_backoff = false;
                        backoff_secs = (backoff_secs * 2).min(30);
                    }
                }
                continue;
            }

            if let Err(err) = self.ensure_registered(&auth_token).await {
                if mode == "auto" && !cloud_404_backoff {
                    // 本机无法连上 Google/Expo 时，自动无缝切换台湾云端配对加速
                    self.prefer_cloud.store(true, Ordering::SeqCst);
                    backoff_secs = 2;
                    continue;
                }
                self.set_status("error", false, "local", err.clone(), Some(err));
                tokio::select! {
                    _ = tokio::time::sleep(Duration::from_secs(backoff_secs)) => {}
                    _ = self.wake_notify.notified() => { backoff_secs = 2; }
                    _ = self.stop_notify.notified() => break,
                }
                cloud_404_backoff = false;
                backoff_secs = (backoff_secs * 2).min(30);
                continue;
            }

            backoff_secs = 2;
            cloud_404_backoff = false;
            match self.run_mcs_session(&auth_token).await {
                Ok(()) => {
                    backoff_secs = 2;
                    cloud_404_backoff = false;
                }
                Err(err) => {
                    if mode == "auto" && !cloud_404_backoff && !self.stop_flag.load(Ordering::SeqCst) {
                        self.prefer_cloud.store(true, Ordering::SeqCst);
                        backoff_secs = 2;
                        continue;
                    }
                    self.set_status("error", true, "local", format!("推送监听重连中：{err}"), Some(err));
                    tokio::select! {
                        _ = tokio::time::sleep(Duration::from_secs(backoff_secs)) => {}
                        _ = self.wake_notify.notified() => { backoff_secs = 2; }
                        _ = self.stop_notify.notified() => break,
                    }
                    cloud_404_backoff = false;
                    backoff_secs = (backoff_secs * 2).min(30);
                }
            }
        }
    }

    async fn ensure_gateway_token(&self, force_refresh: bool) -> Result<(String, String), String> {
        let (gw_url, cached_tok) = {
            let c = self.creds.lock_unpoison();
            let u = if c.gateway_url.trim().is_empty() {
                default_gw_url()
            } else {
                c.gateway_url.clone()
            };
            (u, c.gateway_token.clone())
        };
        if !force_refresh && !cached_tok.trim().is_empty() {
            return Ok((gw_url, cached_tok));
        }
        let res = self
            .http
            .post(format!("{gw_url}/v1/register"))
            .timeout(Duration::from_secs(8))
            .header("Content-Type", "application/json")
            .body("{}")
            .send()
            .await
            .map_err(|e| format!("连接中转网关失败: {e}"))?;
        if !res.status().is_success() {
            return Err(format!("中转网关会话注册失败 (HTTP {})", res.status().as_u16()));
        }
        let body: serde_json::Value = res.json().await.unwrap_or_default();
        let tok = body["token"].as_str().unwrap_or("").trim().to_string();
        if tok.is_empty() {
            return Err("中转网关未返回有效会话令牌".to_string());
        }
        {
            let mut c = self.creds.lock_unpoison();
            c.gateway_url = gw_url.clone();
            c.gateway_token = tok.clone();
            self.persist_creds(&c);
        }
        Ok((gw_url, tok))
    }

    async fn run_cloud_pair_session(&self, auth_token: &str) -> Result<CloudSessionExit, String> {
        self.set_status(
            "registering",
            false,
            "cloud",
            "正在连接台湾云端配对加速通道…".to_string(),
            None,
        );

        let mut force_refresh = false;
        let res = loop {
            let (gw_url, gw_token) = self.ensure_gateway_token(force_refresh).await?;
            let snapshot = self.creds.lock_unpoison().clone();
            let payload = serde_json::json!({
                "authToken": auth_token,
                "deviceId": snapshot.device_id,
                "androidId": snapshot.android_id,
                "securityToken": snapshot.security_token,
                "fcmToken": snapshot.fcm_token,
                "expoPushToken": snapshot.expo_push_token,
                "registeredAuthHash": snapshot.registered_auth_hash,
                "persistentIds": snapshot.persistent_ids,
            });

            let resp = self
                .http
                .post(format!("{gw_url}/v1/rustplus/pair/stream"))
                .header("Authorization", format!("Bearer {gw_token}"))
                .json(&payload)
                .send()
                .await
                .map_err(|e| format!("无法连接云端配对加速: {e}"))?;

            if resp.status().as_u16() == 401 && !force_refresh {
                force_refresh = true;
                continue;
            }
            if !resp.status().is_success() {
                let code = resp.status().as_u16();
                return Err(format!("云端配对通道返回 HTTP {code}"));
            }
            break resp;
        };

        let mut stream = res.bytes_stream();
        let mut buf = String::new();

        loop {
            let next_chunk = tokio::select! {
                _ = self.stop_notify.notified() => return Ok(CloudSessionExit::WokenOrStopped),
                _ = self.wake_notify.notified() => return Ok(CloudSessionExit::WokenOrStopped),
                chunk = stream.next() => chunk,
            };

            let Some(chunk_res) = next_chunk else {
                return Ok(CloudSessionExit::TimedOut);
            };
            let bytes = chunk_res.map_err(|e| format!("读取云端配对流失败: {e}"))?;
            buf.push_str(&String::from_utf8_lossy(&bytes));
            if buf.contains('\r') {
                buf = buf.replace("\r\n", "\n");
            }

            while let Some(pos) = buf.find("\n\n") {
                let frame = buf[..pos].to_string();
                buf.drain(..pos + 2);
                let Some((event_name, raw_data)) = parse_sse_frame(&frame) else {
                    continue;
                };
                let data: serde_json::Value = serde_json::from_str(&raw_data).unwrap_or_default();
                match event_name.as_str() {
                    "credentials" => {
                        let mut creds = self.creds.lock_unpoison();
                        let c = &mut *creds;
                        for (field, dst) in [
                            ("deviceId", &mut c.device_id),
                            ("androidId", &mut c.android_id),
                            ("securityToken", &mut c.security_token),
                            ("fcmToken", &mut c.fcm_token),
                            ("expoPushToken", &mut c.expo_push_token),
                            ("registeredAuthHash", &mut c.registered_auth_hash),
                        ] {
                            if let Some(s) = data[field].as_str().filter(|v| !v.is_empty()) {
                                *dst = s.to_string();
                            }
                        }
                        self.persist_creds(c);
                    }
                    "listening" => {
                        let msg = data["message"]
                            .as_str()
                            .unwrap_or("台湾云端配对加速已就绪 — 回游戏按 ESC → Rust+ → 点「配对」即可全自动连接（免梯子）")
                            .to_string();
                        self.set_status("listening", true, "cloud", msg, None);
                    }
                    "pairing" => {
                        let pid = data["persistentId"]
                            .as_str()
                            .map(str::trim)
                            .filter(|s| !s.is_empty());
                        let pairing = ParsedPairingPush {
                            id: data["id"].as_str().unwrap_or("").to_string(),
                            ip: data["ip"].as_str().unwrap_or("").to_string(),
                            port: data["port"]
                                .as_u64()
                                .or_else(|| data["port"].as_str().and_then(|s| s.parse::<u64>().ok()))
                                .and_then(|p| u16::try_from(p).ok())
                                .unwrap_or(0),
                            player_id: data["playerId"].as_str().unwrap_or("").to_string(),
                            player_token: data["playerToken"].as_str().unwrap_or("").to_string(),
                            name: data["name"].as_str().unwrap_or("Rust 服务器").to_string(),
                        };
                        if !pairing.player_token.is_empty() && (!pairing.id.is_empty() || !pairing.ip.is_empty()) {
                            self.apply_pairing_push(pairing, pid).await;
                        }
                    }
                    "timeout" => return Ok(CloudSessionExit::TimedOut),
                    "error" => {
                        let err = data["error"].as_str().unwrap_or("云端配对通道异常").to_string();
                        return Err(if err == "facepunch_auth_rejected" {
                            "Steam 登录令牌已失效 (401/403)，请重新点击「软件内登录 Steam」".to_string()
                        } else {
                            err
                        });
                    }
                    _ => {}
                }
            }
        }
    }

    async fn ensure_registered(&self, auth_token: &str) -> Result<(), String> {
        let auth_hash = sha256_hex(auth_token);
        let snapshot = self.creds.lock_unpoison().clone();
        if !snapshot.android_id.is_empty()
            && !snapshot.security_token.is_empty()
            && !snapshot.expo_push_token.is_empty()
            && snapshot.registered_auth_hash == auth_hash
        {
            // 仅刷新一下 Android Checkin（与 push-receiver 保持一致），失败也不阻断复用已有凭据
            let _ = self
                .gcm_checkin(
                    snapshot.android_id.parse::<i64>().ok(),
                    snapshot.security_token.parse::<u64>().ok(),
                )
                .await;
            return Ok(());
        }

        self.set_status(
            "registering",
            false,
            "local",
            "正在自动向 Facepunch 与 Google 推送通道注册配对监听…".to_string(),
            None,
        );

        let mut creds = snapshot;
        if creds.device_id.trim().is_empty() {
            creds.device_id = generate_uuid_v4();
        }

        if creds.android_id.is_empty()
            || creds.security_token.is_empty()
            || creds.fcm_token.is_empty()
        {
            let install_auth = self.fis_install().await?;
            let (aid, sec) = self.gcm_checkin(None, None).await?;
            let fcm_token = self.c2dm_register(aid, sec, &install_auth).await?;
            creds.android_id = aid.to_string();
            creds.security_token = sec.to_string();
            creds.fcm_token = fcm_token;
            self.creds.lock_unpoison().clone_from(&creds);
            self.persist_creds(&creds);
        }

        if creds.expo_push_token.is_empty() {
            let expo_token = self
                .fetch_expo_push_token(&creds.device_id, &creds.fcm_token)
                .await?;
            creds.expo_push_token = expo_token;
            self.creds.lock_unpoison().clone_from(&creds);
            self.persist_creds(&creds);
        }

        // 若旧 token 导致 Facepunch 返回 400/401/403，直接透出清晰错误
        self.register_with_facepunch(auth_token, &creds.device_id, &creds.expo_push_token)
            .await?;

        creds.registered_auth_hash = auth_hash;
        {
            let mut guard = self.creds.lock_unpoison();
            *guard = creds.clone();
            self.persist_creds(&guard);
        }
        Ok(())
    }

    async fn fis_install(&self) -> Result<String, String> {
        let fid = generate_firebase_fid();
        let api_key = companion_firebase_api_key();
        let body = serde_json::json!({
            "fid": fid,
            "appId": GMS_APP_ID,
            "authVersion": "FIS_v2",
            "sdkVersion": "a:17.0.0",
        });
        let res = self
            .http
            .post(FIS_ENDPOINT)
            .timeout(Duration::from_secs(12))
            .header("Accept", "application/json")
            .header("X-Android-Package", ANDROID_PACKAGE)
            .header("X-Android-Cert", ANDROID_CERT)
            .header("x-firebase-client", "android-min-sdk/23 fire-core/20.0.0 device-name/a21snnxx device-brand/samsung device-model/a21s android-installer/com.android.vending fire-android/30 fire-installations/17.0.0 fire-fcm/22.0.0 android-platform/ kotlin/1.9.23 android-target-sdk/34")
            .header("x-firebase-client-log-type", "3")
            .header("x-goog-api-key", api_key)
            .header("User-Agent", "Dalvik/2.1.0 (Linux; U; Android 11; SM-A217F Build/RP1A.200720.012)")
            .json(&body)
            .send()
            .await
            .map_err(|e| format!("连接 Firebase 安装服务失败: {e}"))?;

        if !res.status().is_success() {
            return Err(format!("Firebase 安装注册失败 (HTTP {})", res.status().as_u16()));
        }
        let json: serde_json::Value = res
            .json()
            .await
            .map_err(|e| format!("解析 Firebase 安装响应失败: {e}"))?;
        let token = json["authToken"]["token"].as_str().unwrap_or("").trim();
        if token.is_empty() {
            return Err("Firebase 未返回安装授权令牌".to_string());
        }
        Ok(token.to_string())
    }

    async fn gcm_checkin(
        &self,
        existing_id: Option<i64>,
        existing_token: Option<u64>,
    ) -> Result<(u64, u64), String> {
        let req = AndroidCheckinRequest {
            id: existing_id,
            checkin: Some(AndroidCheckinProto {
                r#type: 3,
                chrome_build: Some(ChromeBuildProto {
                    platform: 3,
                    chrome_version: "63.0.3234.0".to_string(),
                    channel: 1,
                }),
            }),
            security_token: existing_token,
            fragment: Some(3),
        };
        let bytes = req.encode_to_vec();
        let res = self
            .http
            .post(CHECKIN_ENDPOINT)
            .timeout(Duration::from_secs(12))
            .header("Content-Type", "application/x-protobuf")
            .body(bytes)
            .send()
            .await
            .map_err(|e| format!("连接 Google Checkin 失败: {e}"))?;

        if !res.status().is_success() {
            return Err(format!("Google Checkin 返回 HTTP {}", res.status().as_u16()));
        }
        let resp_bytes = res
            .bytes()
            .await
            .map_err(|e| format!("读取 Google Checkin 响应失败: {e}"))?;
        let decoded = AndroidCheckinResponse::decode(resp_bytes.as_ref())
            .map_err(|e| format!("解码 Google Checkin 响应失败: {e}"))?;
        let aid = decoded.android_id.unwrap_or(0);
        let sec = decoded.security_token.unwrap_or(0);
        if aid == 0 || sec == 0 {
            return Err("Google Checkin 未返回有效设备凭据".to_string());
        }
        Ok((aid, sec))
    }

    async fn c2dm_register(
        &self,
        android_id: u64,
        security_token: u64,
        install_auth: &str,
    ) -> Result<String, String> {
        let device_str = android_id.to_string();
        let form = [
            ("device", device_str.as_str()),
            ("app", ANDROID_PACKAGE),
            ("cert", ANDROID_CERT),
            ("app_ver", "1"),
            ("X-subtype", FCM_SENDER_ID),
            ("X-app_ver", "1"),
            ("X-osv", "29"),
            ("X-cliv", "fiid-21.1.1"),
            ("X-gmsv", "220217001"),
            ("X-scope", "*"),
            ("X-Goog-Firebase-Installations-Auth", install_auth),
            ("X-gms_app_id", GMS_APP_ID),
            ("X-Firebase-Client", "android-min-sdk/23 fire-core/20.0.0 device-name/a21snnxx device-brand/samsung device-model/a21s android-installer/com.android.vending fire-android/30 fire-installations/17.0.0 fire-fcm/22.0.0 android-platform/ kotlin/1.9.23 android-target-sdk/34"),
            ("X-Firebase-Client-Log-Type", "1"),
            ("X-app_ver_name", "1"),
            ("target_ver", "31"),
            ("sender", FCM_SENDER_ID),
        ];

        for attempt in 1..=3 {
            let res = self
                .http
                .post(C2DM_REGISTER_ENDPOINT)
                .timeout(Duration::from_secs(12))
                .header("Authorization", format!("AidLogin {android_id}:{security_token}"))
                .form(&form)
                .send()
                .await
                .map_err(|e| format!("注册 FCM 推送设备失败: {e}"))?;

            let text = res.text().await.unwrap_or_default();
            if let Some(tok) = text.trim().strip_prefix("token=") {
                if !tok.is_empty() {
                    return Ok(tok.to_string());
                }
            }
            if attempt == 3 {
                return Err(format!("FCM 设备注册失败: {}", text.trim()));
            }
            tokio::time::sleep(Duration::from_millis(800 * attempt as u64)).await;
        }
        Err("FCM 设备注册失败".to_string())
    }

    async fn fetch_expo_push_token(&self, device_id: &str, fcm_token: &str) -> Result<String, String> {
        let payload = serde_json::json!({
            "type": "fcm",
            "deviceId": device_id,
            "development": false,
            "appId": ANDROID_PACKAGE,
            "deviceToken": fcm_token,
            "projectId": EXPO_PROJECT_ID,
        });
        let res = self
            .http
            .post(EXPO_ENDPOINT)
            .timeout(Duration::from_secs(12))
            .json(&payload)
            .send()
            .await
            .map_err(|e| format!("连接 Expo 推送服务失败: {e}"))?;

        let status = res.status();
        let json: serde_json::Value = res.json().await.unwrap_or_default();
        let token = json["data"]["expoPushToken"]
            .as_str()
            .or_else(|| json["expoPushToken"].as_str())
            .unwrap_or("")
            .trim();
        if !status.is_success() || token.is_empty() {
            let err_msg = json["errors"][0]["message"]
                .as_str()
                .map(str::to_string)
                .unwrap_or_else(|| format!("换取 Expo 推送令牌失败 (HTTP {})", status.as_u16()));
            return Err(err_msg);
        }
        Ok(token.to_string())
    }

    async fn register_with_facepunch(
        &self,
        auth_token: &str,
        device_id: &str,
        expo_push_token: &str,
    ) -> Result<(), String> {
        let short_id: String = device_id.chars().take(12).collect();
        let payload = serde_json::json!({
            "AuthToken": auth_token,
            "DeviceId": format!("scrapbox-{short_id}"),
            "PushKind": 3,
            "PushToken": expo_push_token,
        });
        let res = self
            .http
            .post(FACEPUNCH_PUSH_REGISTER_ENDPOINT)
            .timeout(Duration::from_secs(12))
            .json(&payload)
            .send()
            .await
            .map_err(|e| format!("连接 Facepunch 推送注册接口失败: {e}"))?;

        if !res.status().is_success() {
            let code = res.status().as_u16();
            if code == 401 || code == 403 {
                return Err("Steam 登录令牌已失效 (401/403)，请重新点击「软件内登录 Steam」".to_string());
            }
            return Err(format!("Facepunch 推送注册失败 (HTTP {code})"));
        }
        Ok(())
    }

    async fn connect_mtalk_tls(&self) -> Result<tokio_rustls::client::TlsStream<TcpStream>, String> {
        let tcp = if let Some(proxy_url) = detect_system_proxy() {
            match connect_tcp_via_http_proxy(&proxy_url, MTALK_HOST, MTALK_PORT).await {
                Ok(stream) => stream,
                Err(_) => tokio::time::timeout(
                    Duration::from_secs(8),
                    TcpStream::connect((MTALK_HOST, MTALK_PORT)),
                )
                .await
                .map_err(|_| "连接 Google 推送通道超时".to_string())?
                .map_err(|e| format!("连接 Google 推送通道失败: {e}"))?,
            }
        } else {
            tokio::time::timeout(
                Duration::from_secs(8),
                TcpStream::connect((MTALK_HOST, MTALK_PORT)),
            )
            .await
            .map_err(|_| "连接 Google 推送通道超时".to_string())?
            .map_err(|e| format!("连接 Google 推送通道失败: {e}"))?
        };

        let _ = tcp.set_nodelay(true);
        let mut root_store = RootCertStore::empty();
        root_store.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
        let config = Arc::new(
            ClientConfig::builder()
                .with_root_certificates(root_store)
                .with_no_client_auth(),
        );
        let connector = TlsConnector::from(config);
        let server_name =
            ServerName::try_from(MTALK_HOST).map_err(|_| "无效 mtalk 域名".to_string())?;
        tokio::time::timeout(Duration::from_secs(10), connector.connect(server_name, tcp))
            .await
            .map_err(|_| "Google 推送 TLS 握手超时".to_string())?
            .map_err(|e| format!("Google 推送 TLS 握手失败: {e}"))
    }

    async fn run_mcs_session(&self, auth_token: &str) -> Result<(), String> {
        let (android_id, security_token, persistent_ids) = {
            let c = self.creds.lock_unpoison();
            (
                c.android_id.clone(),
                c.security_token.clone(),
                c.persistent_ids.clone(),
            )
        };
        let aid_num = android_id
            .parse::<u64>()
            .map_err(|_| "无效 Android ID".to_string())?;

        let mut tls = self.connect_mtalk_tls().await?;

        let login_req = McsLoginRequest {
            id: "chrome-63.0.3234.0".to_string(),
            domain: "mcs.android.com".to_string(),
            user: android_id.clone(),
            resource: android_id,
            auth_token: security_token,
            device_id: Some(format!("android-{aid_num:x}")),
            setting: vec![McsSetting {
                name: "new_vc".to_string(),
                value: "1".to_string(),
            }],
            received_persistent_id: persistent_ids,
            adaptive_heartbeat: Some(false),
            use_rmq2: Some(true),
            auth_service: Some(2),
            network_type: Some(1),
        };
        let encoded_login = login_req.encode_to_vec();
        let mut handshake = Vec::with_capacity(encoded_login.len() + 8);
        handshake.push(MCS_VERSION);
        handshake.push(MCS_TAG_LOGIN_REQUEST);
        encode_varint(encoded_login.len(), &mut handshake);
        handshake.extend_from_slice(&encoded_login);

        tls.write_all(&handshake)
            .await
            .map_err(|e| format!("发送 MCS 登录请求失败: {e}"))?;

        let mut ver_buf = [0u8; 1];
        tokio::time::timeout(Duration::from_secs(12), tls.read_exact(&mut ver_buf))
            .await
            .map_err(|_| "等待 MCS 协议版本响应超时".to_string())?
            .map_err(|e| format!("读取 MCS 协议版本失败: {e}"))?;

        if ver_buf[0] != MCS_VERSION {
            return Err(format!("不支持的 MCS 协议版本: {}", ver_buf[0]));
        }

        let mut ping_interval = tokio::time::interval(Duration::from_secs(60));
        ping_interval.tick().await;

        loop {
            tokio::select! {
                _ = self.stop_notify.notified() => return Ok(()),
                _ = self.wake_notify.notified() => {
                    // 凭证被清空或更换时主动退出当前会话以便重新注册
                    if self.rustplus.get_auth_token().as_deref() != Some(auth_token)
                        || self.creds.lock_unpoison().registered_auth_hash.is_empty()
                    {
                        return Ok(());
                    }
                }
                _ = ping_interval.tick() => {
                    if let Err(e) = tls.write_all(&[MCS_TAG_HEARTBEAT_PING, 0u8]).await {
                        return Err(format!("MCS 心跳发送失败: {e}"));
                    }
                }
                tag_res = read_mcs_frame(&mut tls) => {
                    let (tag, payload) = tag_res?;
                    match tag {
                        MCS_TAG_LOGIN_RESPONSE => {
                            let resp = McsLoginResponse::decode(payload.as_slice())
                                .map_err(|e| format!("解码 MCS 登录响应失败: {e}"))?;
                            if let Some(err) = resp.error {
                                let msg = err.message.unwrap_or_else(|| format!("code {}", err.code));
                                return Err(format!("Google 推送登录被拒: {msg}"));
                            }
                            self.set_status(
                                "listening",
                                true,
                                "local",
                                "原生直连配对监听已就绪 — 回 Rust 按 ESC → Rust+ → 点「配对」即可全自动连接（无需浏览器插件）".to_string(),
                                None,
                            );
                        }
                        MCS_TAG_HEARTBEAT_PING => {
                            if let Err(e) = tls.write_all(&[MCS_TAG_HEARTBEAT_ACK, 0u8]).await {
                                return Err(format!("回复 MCS 心跳失败: {e}"));
                            }
                        }
                        MCS_TAG_HEARTBEAT_ACK | MCS_TAG_IQ_STANZA => {}
                        MCS_TAG_CLOSE => {
                            return Err("Google 推送通道被服务端关闭，即将自动重连".to_string());
                        }
                        MCS_TAG_DATA_MESSAGE_STANZA => {
                            if let Ok(stanza) = McsDataMessageStanza::decode(payload.as_slice()) {
                                self.handle_data_stanza(stanza).await;
                            }
                        }
                        _ => {}
                    }
                }
            }
        }
    }

    async fn handle_data_stanza(&self, stanza: McsDataMessageStanza) {
        if let Some(ref pid) = stanza.persistent_id {
            if !pid.is_empty() && self.creds.lock_unpoison().persistent_ids.iter().any(|x| x == pid) {
                return;
            }
        }

        let Some(pairing) = extract_pairing_from_app_data(&stanza.app_data, stanza.raw_data.as_deref()) else {
            return;
        };
        self.apply_pairing_push(pairing, stanza.persistent_id.as_deref())
            .await;
    }

    async fn apply_pairing_push(&self, pairing: ParsedPairingPush, persistent_id: Option<&str>) {
        if let Some(pid) = persistent_id {
            if !pid.is_empty() {
                let mut creds = self.creds.lock_unpoison();
                if creds.persistent_ids.iter().any(|x| x == pid) {
                    return;
                }
                creds.persistent_ids.push(pid.to_string());
                if creds.persistent_ids.len() > 32 {
                    let excess = creds.persistent_ids.len() - 32;
                    creds.persistent_ids.drain(0..excess);
                }
                self.persist_creds(&creds);
            }
        }

        let sid_opt = (!pairing.id.trim().is_empty()).then_some(pairing.id.as_str());
        let host_opt = (!pairing.ip.trim().is_empty()).then_some(pairing.ip.as_str());
        let port_opt = (pairing.port > 0).then_some(pairing.port);
        let pid_opt = (!pairing.player_id.trim().is_empty()).then_some(pairing.player_id.as_str());
        let name_opt = (!pairing.name.trim().is_empty()).then_some(pairing.name.as_str());

        if self
            .rustplus
            .apply_pairing_server(
                sid_opt,
                host_opt,
                port_opt,
                pid_opt,
                &pairing.player_token,
                name_opt,
            )
            .is_ok()
        {
            {
                let mut st = self.status.lock_unpoison();
                st.last_paired_server = Some(pairing.name.clone());
                st.last_paired_at = Some(now_ms());
                st.detail = format!("已捕获服务器「{}」配对推送，正在自动连接…", pairing.name);
            }
            let rp = self.rustplus.clone();
            let status_arc = self.status.clone();
            let srv_name = pairing.name;
            tokio::spawn(async move {
                match rp.reconnect().await {
                    Ok(_) => {
                        let mut st = status_arc.lock_unpoison();
                        st.detail = format!("已自动接收「{srv_name}」配对并连接 Rust+");
                        st.error = None;
                    }
                    Err(err) => {
                        let mut st = status_arc.lock_unpoison();
                        st.detail = format!("已接收「{srv_name}」配对参数，但连接失败：{err}");
                    }
                }
            });
        }
    }
}

/// 解析单条 SSE 事件块中的 `event:` 与 `data:`
pub fn parse_sse_frame(frame: &str) -> Option<(String, String)> {
    let mut event_name = "message".to_string();
    let mut data_lines: Vec<&str> = Vec::new();
    for line in frame.lines() {
        let trimmed = line.trim_end_matches('\r');
        if trimmed.is_empty() || trimmed.starts_with(':') {
            continue;
        }
        if let Some(rest) = trimmed.strip_prefix("event:") {
            let clean = rest.trim();
            if !clean.is_empty() {
                event_name = clean.to_string();
            }
        } else if let Some(rest) = trimmed.strip_prefix("data:") {
            data_lines.push(rest.trim_start());
        }
    }
    if data_lines.is_empty() {
        None
    } else {
        Some((event_name, data_lines.join("\n")))
    }
}

async fn read_mcs_frame<R: AsyncRead + Unpin>(reader: &mut R) -> Result<(u8, Vec<u8>), String> {
    let mut tag_buf = [0u8; 1];
    reader
        .read_exact(&mut tag_buf)
        .await
        .map_err(|e| format!("读取 MCS 消息类型失败: {e}"))?;
    let len = read_varint(reader).await?;
    if len > 4 * 1024 * 1024 {
        return Err(format!("MCS 帧体积过大: {len}"));
    }
    let mut payload = vec![0u8; len];
    if len > 0 {
        reader
            .read_exact(&mut payload)
            .await
            .map_err(|e| format!("读取 MCS 载荷失败: {e}"))?;
    }
    Ok((tag_buf[0], payload))
}

async fn connect_tcp_via_http_proxy(
    proxy_url: &str,
    target_host: &str,
    target_port: u16,
) -> Result<TcpStream, String> {
    let parsed = url::Url::parse(proxy_url).map_err(|e| format!("代理地址无效: {e}"))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("MCS 隧道仅优先支持 HTTP CONNECT 代理".to_string());
    }
    let proxy_host = parsed.host_str().ok_or_else(|| "代理主机为空".to_string())?;
    let proxy_port = parsed.port_or_known_default().unwrap_or(8080);

    let mut stream = tokio::time::timeout(
        Duration::from_secs(5),
        TcpStream::connect((proxy_host, proxy_port)),
    )
    .await
    .map_err(|_| "连接本地代理超时".to_string())?
    .map_err(|e| format!("连接本地代理失败: {e}"))?;

    let req = format!(
        "CONNECT {target_host}:{target_port} HTTP/1.1\r\nHost: {target_host}:{target_port}\r\nProxy-Connection: keep-alive\r\n\r\n"
    );
    stream
        .write_all(req.as_bytes())
        .await
        .map_err(|e| format!("发送代理 CONNECT 失败: {e}"))?;

    let mut head_buf = Vec::with_capacity(256);
    let mut byte = [0u8; 1];
    while head_buf.len() < 4096 {
        tokio::time::timeout(Duration::from_secs(5), stream.read_exact(&mut byte))
            .await
            .map_err(|_| "等待代理 CONNECT 响应超时".to_string())?
            .map_err(|e| format!("读取代理响应失败: {e}"))?;
        head_buf.push(byte[0]);
        if head_buf.ends_with(b"\r\n\r\n") {
            break;
        }
    }
    let head_str = String::from_utf8_lossy(&head_buf);
    let status_line = head_str.lines().next().unwrap_or("");
    if !status_line.contains(" 200 ") {
        return Err(format!("代理 CONNECT 被拒: {status_line}"));
    }
    Ok(stream)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_windows_proxy_server_formats() {
        assert_eq!(
            parse_windows_proxy_server("127.0.0.1:7890").as_deref(),
            Some("http://127.0.0.1:7890")
        );
        assert_eq!(
            parse_windows_proxy_server("http=127.0.0.1:7890;https=127.0.0.1:7891").as_deref(),
            Some("http://127.0.0.1:7891")
        );
        assert_eq!(
            parse_windows_proxy_server("http=127.0.0.1:10809").as_deref(),
            Some("http://127.0.0.1:10809")
        );
        assert_eq!(parse_windows_proxy_server("   "), None);
    }

    #[test]
    fn test_extract_pairing_from_app_data() {
        let valid = vec![
            McsAppData {
                key: "body".to_string(),
                value: r#"{"id":"37248211-bf01-40d2-9f21-ffd254596d21","ip":"168.100.161.198","port":"28082","playerId":"76561199003043472","playerToken":"-1496047245","name":"VitalRust EU","type":"server"}"#.to_string(),
            },
        ];
        let parsed = extract_pairing_from_app_data(&valid, None).unwrap();
        assert_eq!(parsed.ip, "168.100.161.198");
        assert_eq!(parsed.port, 28082);
        assert_eq!(parsed.player_token, "-1496047245");
        assert_eq!(parsed.name, "VitalRust EU");

        // 智能警报 / 开关配对不应触发服务器切换
        let entity_push = vec![McsAppData {
            key: "body".to_string(),
            value: r#"{"entityId":"12345","playerToken":"-1496047245","ip":"168.100.161.198","type":"entity"}"#.to_string(),
        }];
        assert!(extract_pairing_from_app_data(&entity_push, None).is_none());

        // 缺少 playerToken 应忽略
        let missing_tok = vec![McsAppData {
            key: "body".to_string(),
            value: r#"{"ip":"168.100.161.198","type":"server"}"#.to_string(),
        }];
        assert!(extract_pairing_from_app_data(&missing_tok, None).is_none());
    }

    #[tokio::test]
    async fn test_mcs_varint_and_protobuf_roundtrip() {
        let stanza = McsDataMessageStanza {
            id: Some("msg-1".to_string()),
            from: "976529667804".to_string(),
            category: ANDROID_PACKAGE.to_string(),
            app_data: vec![McsAppData {
                key: "title".to_string(),
                value: "Rust+".to_string(),
            }],
            persistent_id: Some("p-123".to_string()),
            raw_data: None,
        };
        let encoded = stanza.encode_to_vec();
        let mut framed = vec![MCS_TAG_DATA_MESSAGE_STANZA];
        encode_varint(encoded.len(), &mut framed);
        framed.extend_from_slice(&encoded);

        let mut cursor = std::io::Cursor::new(framed);
        let (tag, payload) = read_mcs_frame(&mut cursor).await.unwrap();
        assert_eq!(tag, MCS_TAG_DATA_MESSAGE_STANZA);
        let decoded = McsDataMessageStanza::decode(payload.as_slice()).unwrap();
        assert_eq!(decoded.persistent_id.as_deref(), Some("p-123"));
        assert_eq!(decoded.app_data[0].value, "Rust+");

        let checkin = AndroidCheckinResponse {
            stats_ok: Some(true),
            android_id: Some(4928173645123456),
            security_token: Some(9876543210987654),
        };
        let c_bytes = checkin.encode_to_vec();
        let c_dec = AndroidCheckinResponse::decode(c_bytes.as_slice()).unwrap();
        assert_eq!(c_dec.android_id, Some(4928173645123456));
        assert_eq!(c_dec.security_token, Some(9876543210987654));
    }

    #[test]
    fn test_parse_sse_frame() {
        let raw = "event: pairing\ndata: {\"id\":\"abc\",\"name\":\"Vital\"}";
        let (ev, data) = parse_sse_frame(raw).unwrap();
        assert_eq!(ev, "pairing");
        assert!(data.contains("Vital"));
        assert!(parse_sse_frame(": keepalive").is_none());
    }
}
