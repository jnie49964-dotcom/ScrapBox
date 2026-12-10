use crate::rustplus::RustPlusManager;
use crate::rustplus_fcm::FcmPushManager;
use crate::MutexExt;
use regex::Regex;
use serde::Serialize;
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

const LOG_TAIL_MAX_BYTES: u64 = 131_072;

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

/// 实时游戏进程与日志侦测状态（返回给前端展示）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GameWatchStatus {
    pub rust_running: bool,
    pub in_server: bool,
    pub server_ip: Option<String>,
    pub game_port: Option<u16>,
    pub server_name: Option<String>,
    pub log_found: bool,
    pub matched_server_key: Option<String>,
    pub matched_server_name: Option<String>,
    pub auto_connect_enabled: bool,
    pub last_auto_action: Option<String>,
    pub checked_at: u64,
}

impl Default for GameWatchStatus {
    fn default() -> Self {
        Self {
            rust_running: false,
            in_server: false,
            server_ip: None,
            game_port: None,
            server_name: None,
            log_found: false,
            matched_server_key: None,
            matched_server_name: None,
            auto_connect_enabled: true,
            last_auto_action: None,
            checked_at: 0,
        }
    }
}

/// 从 Rust 游戏日志尾部解析出的服务器状态
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ParsedLogState {
    pub in_server: bool,
    pub server_ip: Option<String>,
    pub game_port: Option<u16>,
    pub server_name: Option<String>,
}

/// 进程外检测 RustClient.exe 是否正在运行（仅枚举进程快照，绝不打开目标进程句柄）
#[cfg(windows)]
pub fn is_rust_running() -> bool {
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };

    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snapshot == INVALID_HANDLE_VALUE || snapshot.is_null() {
            return false;
        }

        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;

        let mut found = false;
        if Process32FirstW(snapshot, &mut entry) != 0 {
            loop {
                let end = entry
                    .szExeFile
                    .iter()
                    .position(|&c| c == 0)
                    .unwrap_or(entry.szExeFile.len());
                let exe_name = String::from_utf16_lossy(&entry.szExeFile[..end]);
                if exe_name.eq_ignore_ascii_case("RustClient.exe") {
                    found = true;
                    break;
                }
                if Process32NextW(snapshot, &mut entry) == 0 {
                    break;
                }
            }
        }

        CloseHandle(snapshot);
        found
    }
}

#[cfg(not(windows))]
pub fn is_rust_running() -> bool {
    false
}

/// 从 Steam libraryfolders.vdf 提取所有库目录路径
#[cfg(any(windows, test))]
pub fn parse_steam_library_paths(vdf: &str) -> Vec<PathBuf> {
    static PATH_RE: OnceLock<Regex> = OnceLock::new();
    let re = PATH_RE.get_or_init(|| Regex::new(r#"(?i)"path"\s+"([^"]+)""#).unwrap());

    let mut paths = Vec::new();
    for caps in re.captures_iter(vdf) {
        let raw = caps[1].trim().replace("\\\\", "\\");
        if raw.is_empty() {
            continue;
        }
        let p = PathBuf::from(raw);
        if !paths.contains(&p) {
            paths.push(p);
        }
    }
    paths
}

/// 定位本机最新的 Rust 客户端日志文件（output_log.txt 或 Player.log）
pub fn locate_rust_log_file() -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();

    #[cfg(windows)]
    {
        if let Ok(hkcu) = winreg::RegKey::predef(winreg::enums::HKEY_CURRENT_USER)
            .open_subkey("Software\\Valve\\Steam")
        {
            if let Ok(steam_path) = hkcu.get_value::<String, _>("SteamPath") {
                let steam_root = PathBuf::from(steam_path.trim());
                let mut lib_roots = vec![steam_root.clone()];

                let vdf_path = steam_root.join("steamapps").join("libraryfolders.vdf");
                if let Ok(vdf_content) = fs::read_to_string(&vdf_path) {
                    for p in parse_steam_library_paths(&vdf_content) {
                        if !lib_roots.contains(&p) {
                            lib_roots.push(p);
                        }
                    }
                }

                for lib in lib_roots {
                    candidates.push(
                        lib.join("steamapps")
                            .join("common")
                            .join("Rust")
                            .join("output_log.txt"),
                    );
                }
            }
        }
    }

    if let Some(profile) = std::env::var_os("USERPROFILE") {
        candidates.push(
            PathBuf::from(profile)
                .join("AppData")
                .join("LocalLow")
                .join("Facepunch Studios LTD")
                .join("Rust")
                .join("Player.log"),
        );
    }

    let mut best: Option<(SystemTime, PathBuf)> = None;
    for path in candidates {
        if !path.is_file() {
            continue;
        }
        let modified = fs::metadata(&path)
            .and_then(|m| m.modified())
            .unwrap_or(UNIX_EPOCH);
        match &best {
            None => best = Some((modified, path)),
            Some((best_time, _)) if modified > *best_time => best = Some((modified, path)),
            _ => {}
        }
    }

    best.map(|(_, path)| path)
}

/// 只读读取文件尾部最多 max_bytes 字节（不锁文件，兼容游戏持续写入）
fn read_file_tail(path: &Path, max_bytes: u64) -> Option<String> {
    let mut file = File::open(path).ok()?;
    let len = file.metadata().ok()?.len();
    let start = len.saturating_sub(max_bytes);
    if start > 0 {
        file.seek(SeekFrom::Start(start)).ok()?;
    }
    let mut buf = Vec::new();
    file.read_to_end(&mut buf).ok()?;
    let mut text = String::from_utf8_lossy(&buf).into_owned();
    // 从中间截断时丢弃首行残片，避免误解析半行日志
    if start > 0 {
        if let Some(pos) = text.find('\n') {
            text = text[pos + 1..].to_string();
        }
    }
    Some(text)
}

/// 从 menu_data.json 文本中按 IP 与连接端口反查服务器完整名称
pub fn parse_menu_data_server_name(json: &str, ip: &str, game_port: Option<u16>) -> Option<String> {
    let val: serde_json::Value = serde_json::from_str(json).ok()?;
    let servers = val.get("SavedServers")?.as_array()?;

    let mut fallback: Option<String> = None;
    for entry in servers {
        let addr = entry.get("Address").and_then(|v| v.as_str()).unwrap_or("").trim();
        if addr != ip {
            continue;
        }
        let name = entry
            .get("Name")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string());
        let Some(srv_name) = name else {
            continue;
        };
        let port_num = entry
            .get("ConnectionPort")
            .and_then(|v| v.as_u64())
            .and_then(|n| u16::try_from(n).ok());
        if let Some(target_port) = game_port {
            if port_num == Some(target_port) {
                return Some(srv_name);
            }
        }
        if fallback.is_none() {
            fallback = Some(srv_name);
        }
    }
    fallback
}

/// 读取 %USERPROFILE%\AppData\LocalLow\Facepunch Studios LTD\Rust\menu_data.json 路径
fn menu_data_path() -> Option<PathBuf> {
    let profile = std::env::var_os("USERPROFILE")?;
    Some(
        PathBuf::from(profile)
            .join("AppData")
            .join("LocalLow")
            .join("Facepunch Studios LTD")
            .join("Rust")
            .join("menu_data.json"),
    )
}

/// 读取 %USERPROFILE%\AppData\LocalLow\Facepunch Studios LTD\Rust\menu_data.json 反查服务器名
pub fn lookup_server_name_from_menu_data(ip: &str, game_port: Option<u16>) -> Option<String> {
    let path = menu_data_path()?;
    let content = fs::read_to_string(path).ok()?;
    parse_menu_data_server_name(&content, ip, game_port)
}

/// 从 "ip:port" 字符串提取 IPv4 与端口
fn parse_ip_port(raw: &str) -> Option<(String, Option<u16>)> {
    let trimmed = raw.trim();
    let (ip, port_str) = trimmed.rsplit_once(':')?;
    let octets: Vec<&str> = ip.split('.').collect();
    if octets.len() != 4 || !octets.iter().all(|o| !o.is_empty() && o.parse::<u8>().is_ok()) {
        return None;
    }
    let port = port_str.parse::<u16>().ok();
    Some((ip.to_string(), port))
}

/// 正序扫描日志尾部文本，提取当前进服状态与 IP/端口/服务器名称
pub fn parse_rust_log_tail(tail: &str) -> ParsedLogState {
    static CONNECTING_RE: OnceLock<Regex> = OnceLock::new();
    static CONNECTED_RE: OnceLock<Regex> = OnceLock::new();

    let connecting_re = CONNECTING_RE.get_or_init(|| {
        Regex::new(r"(?i)Connecting(?::|\s+to)\s+(\d{1,3}(?:\.\d{1,3}){3}):(\d+)").unwrap()
    });
    let connected_re = CONNECTED_RE.get_or_init(|| Regex::new(r"Connected to (.+)").unwrap());

    let mut state = ParsedLogState::default();
    for raw_line in tail.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }

        // 处理结构化 CrashSessionMarker JSON（注意：先于断线关键字判断，避免字段名 LastServerDisconnectUtc 误触发）
        if let Some(marker_pos) = line.find("[CrashSessionMarker]") {
            let json_part = line[marker_pos + "[CrashSessionMarker]".len()..].trim();
            if let Ok(val) = serde_json::from_str::<serde_json::Value>(json_part) {
                let tags = val.get("Tags");
                let server_addr = tags
                    .and_then(|t| t.get("serverAddress"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim();
                let scene = tags
                    .and_then(|t| t.get("scene"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim();

                if let Some((ip, port)) = parse_ip_port(server_addr) {
                    let changed = state.server_ip.as_deref() != Some(ip.as_str()) || state.game_port != port;
                    state.in_server = true;
                    state.server_ip = Some(ip);
                    state.game_port = port;
                    if changed {
                        state.server_name = None;
                    }
                } else if scene == "MenuBackground" && server_addr.is_empty() {
                    state.in_server = false;
                    state.server_ip = None;
                    state.game_port = None;
                    state.server_name = None;
                }
            }
            continue;
        }

        if let Some(caps) = connecting_re.captures(line) {
            state.in_server = true;
            state.server_ip = Some(caps[1].to_string());
            state.game_port = caps[2].parse::<u16>().ok();
            state.server_name = None;
        } else if let Some(caps) = connected_re.captures(line) {
            if state.in_server {
                let name = caps[1].trim();
                if !name.is_empty() {
                    state.server_name = Some(name.to_string());
                }
            }
        } else {
            let lower = line.to_ascii_lowercase();
            let is_noise = lower.contains("voice") || lower.contains("companion");
            if !is_noise
                && (line.contains("Disconnected (")
                    || line.contains("Client disconnected")
                    || line.contains("Shutting down"))
            {
                state.in_server = false;
                state.server_ip = None;
                state.game_port = None;
                state.server_name = None;
            }
        }
    }
    state
}

struct MenuCacheEntry {
    mtime: Option<SystemTime>,
    ip: String,
    port: Option<u16>,
    name: Option<String>,
}

#[derive(Default)]
struct WatcherCache {
    cached_log_path: Option<PathBuf>,
    last_locate_at: u64,
    last_log_sig: Option<(PathBuf, u64, SystemTime)>,
    last_parsed: ParsedLogState,
    menu_cache: Option<MenuCacheEntry>,
}

/// 游戏客户端实时侦测与自动切换管理器
#[derive(Clone)]
pub struct GameWatcher {
    status: Arc<Mutex<GameWatchStatus>>,
    last_auto_target: Arc<Mutex<Option<String>>>,
    last_unmatched_wake: Arc<Mutex<Option<String>>>,
    cache: Arc<Mutex<WatcherCache>>,
}

impl GameWatcher {
    pub fn new() -> Self {
        Self {
            status: Arc::new(Mutex::new(GameWatchStatus::default())),
            last_auto_target: Arc::new(Mutex::new(None)),
            last_unmatched_wake: Arc::new(Mutex::new(None)),
            cache: Arc::new(Mutex::new(WatcherCache::default())),
        }
    }

    pub fn get_status(&self) -> GameWatchStatus {
        self.status.lock_unpoison().clone()
    }

    pub fn set_auto_connect(&self, enabled: bool) -> GameWatchStatus {
        let mut st = self.status.lock_unpoison();
        st.auto_connect_enabled = enabled;
        if !enabled {
            *self.last_auto_target.lock_unpoison() = None;
        }
        st.clone()
    }

    /// 周期执行进程侦测与日志解析，命中已记忆服务器时按需自动重连 Rust+；进入未配对新服时自动唤醒配对监听
    pub async fn poll_and_maybe_autoconnect(
        &self,
        rustplus: &RustPlusManager,
        fcm: Option<&FcmPushManager>,
    ) {
        let cache_arc = self.cache.clone();
        let probe = tokio::task::spawn_blocking(move || {
            let rust_running = is_rust_running();
            let now = now_ms();

            // 缓存日志文件路径定位，避免每 3 秒反复扫描注册表与 Steam 库目录
            let (cached_path, last_locate) = {
                let c = cache_arc.lock_unpoison();
                (c.cached_log_path.clone(), c.last_locate_at)
            };
            let locate_interval = if rust_running { 15_000 } else { 60_000 };
            let need_relocate = cached_path.as_ref().is_none_or(|p| !p.is_file())
                || now.saturating_sub(last_locate) >= locate_interval;
            let log_path = if need_relocate {
                let found = locate_rust_log_file();
                let mut c = cache_arc.lock_unpoison();
                c.cached_log_path = found.clone();
                c.last_locate_at = now;
                found
            } else {
                cached_path
            };

            let log_found = log_path.is_some();
            let mut parsed = if rust_running {
                if let Some(p) = log_path.as_deref() {
                    let cur_sig = fs::metadata(p).ok().map(|m| {
                        let mtime = m.modified().unwrap_or(UNIX_EPOCH);
                        (p.to_path_buf(), m.len(), mtime)
                    });
                    let cached_hit = {
                        let c = cache_arc.lock_unpoison();
                        match (&cur_sig, &c.last_log_sig) {
                            (Some(cur), Some(prev)) if cur == prev => Some(c.last_parsed.clone()),
                            _ => None,
                        }
                    };
                    if let Some(hit) = cached_hit {
                        hit
                    } else {
                        let fresh = read_file_tail(p, LOG_TAIL_MAX_BYTES)
                            .map(|tail| parse_rust_log_tail(&tail))
                            .unwrap_or_default();
                        let mut c = cache_arc.lock_unpoison();
                        c.last_log_sig = cur_sig;
                        c.last_parsed = fresh.clone();
                        fresh
                    }
                } else {
                    ParsedLogState::default()
                }
            } else {
                ParsedLogState::default()
            };

            if parsed.in_server && parsed.server_name.is_none() {
                if let Some(ip) = parsed.server_ip.as_deref() {
                    let menu_mtime = menu_data_path()
                        .and_then(|mp| fs::metadata(mp).ok())
                        .and_then(|m| m.modified().ok());
                    let cached_name = {
                        let c = cache_arc.lock_unpoison();
                        c.menu_cache.as_ref().and_then(|entry| {
                            if entry.mtime == menu_mtime && entry.ip == ip && entry.port == parsed.game_port {
                                Some(entry.name.clone())
                            } else {
                                None
                            }
                        })
                    };
                    parsed.server_name = if let Some(hit) = cached_name {
                        hit
                    } else {
                        let name = lookup_server_name_from_menu_data(ip, parsed.game_port);
                        let mut c = cache_arc.lock_unpoison();
                        c.menu_cache = Some(MenuCacheEntry {
                            mtime: menu_mtime,
                            ip: ip.to_string(),
                            port: parsed.game_port,
                            name: name.clone(),
                        });
                        name
                    };
                }
            }
            (rust_running, log_found, parsed)
        })
        .await;

        let (rust_running, log_found, parsed) = match probe {
            Ok(res) => res,
            Err(_) => return,
        };

        let in_server = rust_running && parsed.in_server;
        let matched = if in_server {
            rustplus.find_matching_saved_server(
                parsed.server_ip.as_deref(),
                parsed.server_name.as_deref(),
            )
        } else {
            None
        };

        let auto_connect_enabled = {
            let mut st = self.status.lock_unpoison();
            st.rust_running = rust_running;
            st.in_server = in_server;
            st.server_ip = if in_server {
                parsed.server_ip.clone()
            } else {
                None
            };
            st.game_port = if in_server { parsed.game_port } else { None };
            st.server_name = if in_server {
                parsed.server_name.clone()
            } else {
                None
            };
            st.log_found = log_found;
            st.matched_server_key = matched.as_ref().map(|m| m.key.clone());
            st.matched_server_name = matched.as_ref().map(|m| m.name.clone());
            st.checked_at = now_ms();
            st.auto_connect_enabled
        };

        if !in_server {
            *self.last_auto_target.lock_unpoison() = None;
            *self.last_unmatched_wake.lock_unpoison() = None;
            return;
        }

        if matched.is_none() {
            if let (Some(fcm_mgr), Some(ip)) = (fcm, parsed.server_ip.as_ref()) {
                let sig = format!("{}|{}", ip, parsed.game_port.unwrap_or(0));
                let mut prev_wake = self.last_unmatched_wake.lock_unpoison();
                if prev_wake.as_deref() != Some(sig.as_str()) {
                    *prev_wake = Some(sig);
                    drop(prev_wake);
                    let _ = fcm_mgr.wake_for_pairing();
                }
            }
        }

        if let (Some(ip), Some(matched_srv)) = (parsed.server_ip.as_ref(), matched.as_ref()) {
            let rp_state = rustplus.get_state();
            let current_key = rustplus.current_server_key();
            let already_connected =
                rp_state.connected && current_key.as_deref() == Some(matched_srv.key.as_str());
            let target_sig = format!("{}|{}|{}", ip, parsed.game_port.unwrap_or(0), matched_srv.key);
            let already_tried =
                self.last_auto_target.lock_unpoison().as_deref() == Some(target_sig.as_str());

            if auto_connect_enabled && !already_connected && !rp_state.connecting && !already_tried {
                *self.last_auto_target.lock_unpoison() = Some(target_sig);
                let action_msg = match rustplus.switch_server(&matched_srv.key).await {
                    Ok(_) => Some(format!("已自动重连 {}", matched_srv.name)),
                    Err(err) => Some(format!("自动连接 {} 失败: {}", matched_srv.name, err)),
                };
                self.status.lock_unpoison().last_auto_action = action_msg;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_steam_library_paths() {
        let sample_vdf = r#"
"libraryfolders"
{
	"0"
	{
		"path"		"C:\\Program Files (x86)\\Steam"
		"label"		""
	}
	"1"
	{
		"path"		"D:\\SteamLibrary"
		"label"		"Games"
	}
}
"#;
        let paths = parse_steam_library_paths(sample_vdf);
        assert_eq!(
            paths,
            vec![
                PathBuf::from(r"C:\Program Files (x86)\Steam"),
                PathBuf::from(r"D:\SteamLibrary"),
            ]
        );
    }

    #[test]
    fn test_parse_rust_log_tail_lifecycle() {
        let log_connecting = "\
[info] Starting client\n\
Connecting to 198.51.100.25:28015\n\
Connected to Rust Official EU Small\n";
        let s1 = parse_rust_log_tail(log_connecting);
        assert!(s1.in_server);
        assert_eq!(s1.server_ip.as_deref(), Some("198.51.100.25"));
        assert_eq!(s1.game_port, Some(28015));
        assert_eq!(s1.server_name.as_deref(), Some("Rust Official EU Small"));

        // 切换服务器后应覆盖旧服务器名称与 IP
        let log_switch = format!(
            "{log_connecting}\nDisconnected (By user)\nConnecting to 203.0.113.42:28016\nConnected to Modded 2x Trio\n"
        );
        let s2 = parse_rust_log_tail(&log_switch);
        assert!(s2.in_server);
        assert_eq!(s2.server_ip.as_deref(), Some("203.0.113.42"));
        assert_eq!(s2.game_port, Some(28016));
        assert_eq!(s2.server_name.as_deref(), Some("Modded 2x Trio"));

        // 断线或关闭客户端后应重置为空
        let log_disconnected = format!("{log_switch}\nClient disconnected: Timeout\n");
        let s3 = parse_rust_log_tail(&log_disconnected);
        assert!(!s3.in_server);
        assert_eq!(s3.server_ip, None);
        assert_eq!(s3.game_port, None);
        assert_eq!(s3.server_name, None);

        let log_shutdown = format!("{log_switch}\nShutting down\n");
        let s4 = parse_rust_log_tail(&log_shutdown);
        assert!(!s4.in_server);

        // 语音或 Companion 插件的 Disconnected 日志不应误判为退服
        let log_voice_noise = format!(
            "{log_switch}\nVoiceChat: Disconnected from voice server\nCompanion.App: Disconnected from relay\n"
        );
        let s5 = parse_rust_log_tail(&log_voice_noise);
        assert!(s5.in_server);
        assert_eq!(s5.server_ip.as_deref(), Some("203.0.113.42"));
    }

    #[test]
    fn test_parse_rust_2026_colon_and_crash_session_marker() {
        let log_2026 = "\
2026-12-02T03:49:17.556Z|0x6884|Connecting: 168.100.161.198:28014 (Raknet)\n\
2026-12-02T03:49:22.343Z|0x6884|[CrashSessionMarker]{\"Tags\":{\"scene\":\"MenuBackground\",\"serverAddress\":\"168.100.161.198:28014\"},\"LastServerDisconnectUtc\":null}\n\
2026-12-02T03:49:23.652Z|0x6884|[CrashSessionMarker]{\"Tags\":{\"scene\":\"Procedural Map\",\"serverAddress\":\"168.100.161.198:28014\"},\"LastServerDisconnectUtc\":null}\n\
2026-12-02T03:50:49.342Z|0x6884|Regenerated Rust+ token\n";
        let s1 = parse_rust_log_tail(log_2026);
        assert!(s1.in_server);
        assert_eq!(s1.server_ip.as_deref(), Some("168.100.161.198"));
        assert_eq!(s1.game_port, Some(28014));

        // 退回大厅（MenuBackground 且无 serverAddress）应判定为已离开服务器
        let log_back_menu = format!(
            "{log_2026}\n2026-12-02T03:55:00.000Z|0x6884|[CrashSessionMarker]{{\"Tags\":{{\"scene\":\"MenuBackground\"}},\"LastServerDisconnectUtc\":\"2026-12-02T03:55:00Z\"}}\n"
        );
        let s2 = parse_rust_log_tail(&log_back_menu);
        assert!(!s2.in_server);
        assert_eq!(s2.server_ip, None);
    }

    #[test]
    fn test_parse_menu_data_server_name() {
        let json = r#"{
  "SavedServers": [
    {
      "Address": "198.51.100.10",
      "LastConnected": 1796183362,
      "Name": "Demo Rust Monthly | 2x",
      "ConnectionPort": 28014
    },
    {
      "Address": "198.51.100.10",
      "LastConnected": 1796100000,
      "Name": "Demo Rust Aimtrain",
      "ConnectionPort": 28015
    }
  ]
}"#;
        assert_eq!(
            parse_menu_data_server_name(json, "198.51.100.10", Some(28014)).as_deref(),
            Some("Demo Rust Monthly | 2x")
        );
        assert_eq!(
            parse_menu_data_server_name(json, "198.51.100.10", Some(28015)).as_deref(),
            Some("Demo Rust Aimtrain")
        );
        assert_eq!(
            parse_menu_data_server_name(json, "203.0.113.99", Some(28015)),
            None
        );
    }
}
