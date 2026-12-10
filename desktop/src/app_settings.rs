use crate::local_engine::resolve_default_data_dir;
use crate::rustplus::RustPlusState;
use crate::MutexExt;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, HashMap, VecDeque};
use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_RECENT_CACHE: usize = 120;
const ARCHIVE_FILENAME: &str = "rustplus-events.jsonl";

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

pub fn normalize_render_mode(raw: &str) -> String {
    match raw.trim().to_ascii_lowercase().as_str() {
        "cpu" => "cpu".to_string(),
        "gpu" => "gpu".to_string(),
        _ => "hybrid".to_string(),
    }
}

/// 根据渲染模式返回 Windows WebView2 启动参数
#[cfg(windows)]
pub fn webview_args_for_render_mode(mode: &str) -> Option<&'static str> {
    match mode {
        "cpu" => Some("--disable-gpu --disable-gpu-compositing --disable-gpu-rasterization"),
        "gpu" => Some("--ignore-gpu-blocklist --enable-gpu-rasterization --enable-zero-copy"),
        _ => None,
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSettingsData {
    #[serde(default = "default_render_mode")]
    pub render_mode: String,
    #[serde(default = "default_true")]
    pub archive_enabled: bool,
    #[serde(default)]
    pub archive_dir: String,
}

fn default_render_mode() -> String {
    "hybrid".to_string()
}

fn default_true() -> bool {
    true
}

impl Default for AppSettingsData {
    fn default() -> Self {
        Self {
            render_mode: default_render_mode(),
            archive_enabled: true,
            archive_dir: String::new(),
        }
    }
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct AppSettingsPatch {
    pub render_mode: Option<String>,
    pub archive_enabled: Option<bool>,
    pub archive_dir: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSettingsPublic {
    pub ok: bool,
    pub render_mode: String,
    pub active_render_mode: String,
    pub restart_required: bool,
    pub archive_enabled: bool,
    pub archive_dir: String,
    pub default_archive_dir: String,
    pub effective_archive_dir: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RustPlusArchiveRecord {
    pub id: String,
    pub kind: String, // death | respawn | online | offline | event | chat | snapshot
    pub timestamp_ms: u64,
    pub server_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub map: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub seed: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub steam_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub player_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub grid: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub x: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub y: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub channel: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveKindCounts {
    pub death: usize,
    pub respawn: usize,
    pub online: usize,
    pub offline: usize,
    pub event: usize,
    pub chat: usize,
    pub snapshot: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveSummary {
    pub ok: bool,
    pub enabled: bool,
    pub dir: String,
    pub file_path: String,
    pub file_size_bytes: u64,
    pub total_count: usize,
    pub counts: ArchiveKindCounts,
    pub recent: Vec<RustPlusArchiveRecord>,
}

#[derive(Debug, Clone)]
struct PrevMemberSnap {
    is_alive: bool,
    is_online: bool,
    spawn_time: Option<u32>,
    death_time: Option<u32>,
    x: i64,
    y: i64,
    grid: String,
}

#[derive(Default)]
struct ArchiveRuntime {
    counts: ArchiveKindCounts,
    total_count: usize,
    recent: VecDeque<RustPlusArchiveRecord>,
    prev_members: HashMap<String, PrevMemberSnap>,
    prev_events: BTreeSet<(String, String)>,
    last_snapshot_server: String,
    seq: u64,
}

#[derive(Clone)]
pub struct AppSettingsManager {
    data_dir: PathBuf,
    settings_file: PathBuf,
    active_render_mode: String,
    config: Arc<Mutex<AppSettingsData>>,
    archive: Arc<Mutex<ArchiveRuntime>>,
}

impl AppSettingsManager {
    pub fn new() -> Self {
        Self::with_data_dir(resolve_default_data_dir())
    }

    pub fn with_data_dir(data_dir: PathBuf) -> Self {
        let settings_file = data_dir.join("app-settings.json");
        let mut loaded = fs::read_to_string(&settings_file)
            .ok()
            .and_then(|raw| serde_json::from_str::<AppSettingsData>(&raw).ok())
            .unwrap_or_default();
        loaded.render_mode = normalize_render_mode(&loaded.render_mode);
        let active_render_mode = loaded.render_mode.clone();

        let mgr = Self {
            data_dir,
            settings_file,
            active_render_mode,
            config: Arc::new(Mutex::new(loaded)),
            archive: Arc::new(Mutex::new(ArchiveRuntime::default())),
        };
        mgr.reload_archive_index();
        mgr
    }

    #[cfg(windows)]
    pub fn active_render_mode(&self) -> &str {
        &self.active_render_mode
    }

    fn default_archive_dir(&self) -> PathBuf {
        self.data_dir.join("rustplus-archive")
    }

    fn effective_archive_dir_for(&self, cfg: &AppSettingsData) -> PathBuf {
        let custom = cfg.archive_dir.trim();
        if custom.is_empty() {
            self.default_archive_dir()
        } else {
            PathBuf::from(custom)
        }
    }

    fn effective_archive_file(&self) -> PathBuf {
        let cfg = self.config.lock_unpoison().clone();
        self.effective_archive_dir_for(&cfg).join(ARCHIVE_FILENAME)
    }

    fn persist_config(&self, cfg: &AppSettingsData) {
        let _ = fs::create_dir_all(&self.data_dir);
        if let Ok(json) = serde_json::to_string_pretty(cfg) {
            let _ = fs::write(&self.settings_file, json);
        }
    }

    pub fn get_public(&self) -> AppSettingsPublic {
        let cfg = self.config.lock_unpoison().clone();
        let default_dir = self.default_archive_dir();
        let effective_dir = self.effective_archive_dir_for(&cfg);
        AppSettingsPublic {
            ok: true,
            restart_required: cfg.render_mode != self.active_render_mode,
            render_mode: cfg.render_mode,
            active_render_mode: self.active_render_mode.clone(),
            archive_enabled: cfg.archive_enabled,
            archive_dir: cfg.archive_dir,
            default_archive_dir: default_dir.to_string_lossy().to_string(),
            effective_archive_dir: effective_dir.to_string_lossy().to_string(),
        }
    }

    pub fn update_config(&self, patch: AppSettingsPatch) -> Result<AppSettingsPublic, String> {
        let mut dir_changed = false;
        {
            let mut cfg = self.config.lock_unpoison();
            if let Some(rm) = patch.render_mode {
                cfg.render_mode = normalize_render_mode(&rm);
            }
            if let Some(en) = patch.archive_enabled {
                cfg.archive_enabled = en;
            }
            if let Some(dir) = patch.archive_dir {
                let clean = dir.trim().to_string();
                if !clean.is_empty() {
                    let pb = PathBuf::from(&clean);
                    if let Err(e) = fs::create_dir_all(&pb) {
                        return Err(format!("无法创建储存目录：{e}"));
                    }
                }
                if cfg.archive_dir != clean {
                    cfg.archive_dir = clean;
                    dir_changed = true;
                }
            }
            self.persist_config(&cfg);
        }
        if dir_changed {
            self.reload_archive_index();
        }
        Ok(self.get_public())
    }

    /// 启动或切换目录时扫描现有 JSONL 档案文件以恢复统计计数与最近记录
    fn reload_archive_index(&self) {
        let file_path = self.effective_archive_file();
        let mut counts = ArchiveKindCounts::default();
        let mut total_count = 0usize;
        let mut recent = VecDeque::with_capacity(MAX_RECENT_CACHE + 1);

        if let Ok(file) = fs::File::open(&file_path) {
            let reader = BufReader::new(file);
            for line in reader.lines().map_while(Result::ok) {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                if let Ok(rec) = serde_json::from_str::<RustPlusArchiveRecord>(trimmed) {
                    Self::bump_count(&mut counts, &rec.kind);
                    total_count += 1;
                    recent.push_front(rec);
                    if recent.len() > MAX_RECENT_CACHE {
                        recent.pop_back();
                    }
                }
            }
        }

        let mut rt = self.archive.lock_unpoison();
        rt.counts = counts;
        rt.total_count = total_count;
        rt.recent = recent;
    }

    fn bump_count(counts: &mut ArchiveKindCounts, kind: &str) {
        match kind {
            "death" => counts.death += 1,
            "respawn" => counts.respawn += 1,
            "online" => counts.online += 1,
            "offline" => counts.offline += 1,
            "event" => counts.event += 1,
            "chat" => counts.chat += 1,
            "snapshot" => counts.snapshot += 1,
            _ => {}
        }
    }

    fn append_records(&self, records: Vec<RustPlusArchiveRecord>) {
        if records.is_empty() {
            return;
        }
        let (enabled, dir) = {
            let cfg = self.config.lock_unpoison();
            (cfg.archive_enabled, self.effective_archive_dir_for(&cfg))
        };
        if !enabled {
            return;
        }
        if fs::create_dir_all(&dir).is_err() {
            return;
        }
        let file_path = dir.join(ARCHIVE_FILENAME);
        if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(&file_path) {
            for rec in &records {
                if let Ok(line) = serde_json::to_string(rec) {
                    let _ = writeln!(f, "{line}");
                }
            }
        }

        let mut rt = self.archive.lock_unpoison();
        for rec in records {
            Self::bump_count(&mut rt.counts, &rec.kind);
            rt.total_count += 1;
            rt.recent.push_front(rec);
            if rt.recent.len() > MAX_RECENT_CACHE {
                rt.recent.pop_back();
            }
        }
    }

    /// 监听 Rust+ 状态快照，自动捕获队友死亡/重生位置、上下线、地图事件与开档服况快照
    pub fn record_state_update(&self, state: &RustPlusState) {
        if !state.connected {
            return;
        }
        let enabled = self.config.lock_unpoison().archive_enabled;
        if !enabled {
            return;
        }

        let ts = now_ms();
        let server_name = if state.server_name.trim().is_empty() {
            "Rust+ Server".to_string()
        } else {
            state.server_name.clone()
        };
        let map_opt = if state.map.trim().is_empty() {
            None
        } else {
            Some(state.map.clone())
        };

        let mut to_write: Vec<RustPlusArchiveRecord> = Vec::new();
        {
            let mut rt = self.archive.lock_unpoison();
            let mut seq = rt.seq;
            let mut next_id = |suffix: &str| {
                seq += 1;
                format!("{ts}-{seq}-{suffix}")
            };

            // 1. 首次连入或切换服务器时记录一次完整服况快照
            let server_key = format!("{}|{}|{:?}", server_name, state.map_size, state.seed);
            if rt.last_snapshot_server != server_key {
                rt.last_snapshot_server = server_key;
                rt.prev_members.clear();
                rt.prev_events.clear();
                let clan_part = state
                    .clan_name
                    .as_ref()
                    .map(|c| format!(" · 战队 {} ({}人)", c, state.clan_member_count.unwrap_or(state.clan_members.len())))
                    .unwrap_or_default();
                to_write.push(RustPlusArchiveRecord {
                    id: next_id("snap"),
                    kind: "snapshot".to_string(),
                    timestamp_ms: ts,
                    server_name: server_name.clone(),
                    map: map_opt.clone(),
                    seed: state.seed,
                    steam_id: None,
                    player_name: None,
                    grid: None,
                    x: None,
                    y: None,
                    detail: Some(format!(
                        "人数 {}/{} · 队伍 {} 人{} · 地图 {}m",
                        state.players,
                        state.max_players,
                        state.members.len(),
                        clan_part,
                        state.map_size
                    )),
                    channel: None,
                });
            }

            // 2. 追踪每位队友的死亡、重生位置与上下线变化
            for m in &state.members {
                let prev = rt.prev_members.get(&m.steam_id).cloned();
                if let Some(p) = prev {
                    // 死亡事件：存活 -> 倒地/死亡，或 death_time 刷新（兼容轮询间隔内秒复活）
                    let cur_dt = m.death_time.unwrap_or(0);
                    let prev_dt = p.death_time.unwrap_or(0);
                    let death_ts_advanced = cur_dt > 0 && cur_dt > prev_dt;
                    let died_now = (p.is_alive && !m.is_alive && (m.is_online || !p.is_online))
                        || death_ts_advanced;
                    if died_now {
                        let (dx, dy, dgrid) = if m.is_alive && (p.x != 0 || p.y != 0) {
                            (p.x, p.y, p.grid.clone())
                        } else if m.x != 0 || m.y != 0 {
                            (m.x, m.y, m.grid.clone())
                        } else {
                            (p.x, p.y, p.grid.clone())
                        };
                        to_write.push(RustPlusArchiveRecord {
                            id: next_id("death"),
                            kind: "death".to_string(),
                            timestamp_ms: ts,
                            server_name: server_name.clone(),
                            map: map_opt.clone(),
                            seed: state.seed,
                            steam_id: Some(m.steam_id.clone()),
                            player_name: Some(m.name.clone()),
                            grid: Some(dgrid.clone()),
                            x: Some(dx),
                            y: Some(dy),
                            detail: Some(format!("死亡位置 {} ({}, {})", dgrid, dx, dy)),
                            channel: None,
                        });
                    }

                    // 重生事件：倒地/死亡 -> 存活，或 spawn_time 更新
                    let respawned_now = (!p.is_alive && m.is_alive)
                        || (m.is_alive
                            && m.spawn_time.is_some()
                            && p.spawn_time.is_some()
                            && m.spawn_time != p.spawn_time);
                    if respawned_now {
                        to_write.push(RustPlusArchiveRecord {
                            id: next_id("respawn"),
                            kind: "respawn".to_string(),
                            timestamp_ms: ts,
                            server_name: server_name.clone(),
                            map: map_opt.clone(),
                            seed: state.seed,
                            steam_id: Some(m.steam_id.clone()),
                            player_name: Some(m.name.clone()),
                            grid: Some(m.grid.clone()),
                            x: Some(m.x),
                            y: Some(m.y),
                            detail: Some(format!("重生位置 {} ({}, {})", m.grid, m.x, m.y)),
                            channel: None,
                        });
                    }

                    // 上下线事件
                    if p.is_online != m.is_online {
                        let kind = if m.is_online { "online" } else { "offline" };
                        to_write.push(RustPlusArchiveRecord {
                            id: next_id(kind),
                            kind: kind.to_string(),
                            timestamp_ms: ts,
                            server_name: server_name.clone(),
                            map: map_opt.clone(),
                            seed: state.seed,
                            steam_id: Some(m.steam_id.clone()),
                            player_name: Some(m.name.clone()),
                            grid: Some(m.grid.clone()),
                            x: Some(m.x),
                            y: Some(m.y),
                            detail: Some(format!(
                                "{} · 坐标 {} ({}, {})",
                                if m.is_online { "上线" } else { "离线" },
                                m.grid,
                                m.x,
                                m.y
                            )),
                            channel: None,
                        });
                    }
                } else {
                    // 首次见到该队友，若其当前为倒地/刚死亡，记录一次当前已知死亡位置
                    if !m.is_alive {
                        to_write.push(RustPlusArchiveRecord {
                            id: next_id("death"),
                            kind: "death".to_string(),
                            timestamp_ms: ts,
                            server_name: server_name.clone(),
                            map: map_opt.clone(),
                            seed: state.seed,
                            steam_id: Some(m.steam_id.clone()),
                            player_name: Some(m.name.clone()),
                            grid: Some(m.grid.clone()),
                            x: Some(m.x),
                            y: Some(m.y),
                            detail: Some(format!("当前死亡位置 {} ({}, {})", m.grid, m.x, m.y)),
                            channel: None,
                        });
                    }
                }

                rt.prev_members.insert(
                    m.steam_id.clone(),
                    PrevMemberSnap {
                        is_alive: m.is_alive,
                        is_online: m.is_online,
                        spawn_time: m.spawn_time,
                        death_time: m.death_time,
                        x: m.x,
                        y: m.y,
                        grid: m.grid.clone(),
                    },
                );
            }

            // 3. 记录新增地图事件（货船 / 武直 / 密码箱 / CH47）
            let cur_events: BTreeSet<(String, String)> = state
                .active_events
                .iter()
                .map(|e| (e.label.clone(), e.grid.clone()))
                .collect();
            for (label, grid) in &cur_events {
                if !rt.prev_events.contains(&(label.clone(), grid.clone())) {
                    to_write.push(RustPlusArchiveRecord {
                        id: next_id("evt"),
                        kind: "event".to_string(),
                        timestamp_ms: ts,
                        server_name: server_name.clone(),
                        map: map_opt.clone(),
                        seed: state.seed,
                        steam_id: None,
                        player_name: None,
                        grid: Some(grid.clone()),
                        x: None,
                        y: None,
                        detail: Some(format!("地图事件：{label} 出现在 {grid}")),
                        channel: None,
                    });
                }
            }
            rt.prev_events = cur_events;
            rt.seq = seq;
        }

        self.append_records(to_write);
    }

    /// 记录 Rust+ 队伍 / 战队聊天消息
    pub fn record_chat(&self, state: &RustPlusState, channel: &str, steam_id: u64, name: &str, message: &str) {
        let enabled = self.config.lock_unpoison().archive_enabled;
        if !enabled || message.trim().is_empty() {
            return;
        }
        let ts = now_ms();
        let id = {
            let mut rt = self.archive.lock_unpoison();
            rt.seq += 1;
            format!("{ts}-{}-chat", rt.seq)
        };
        let rec = RustPlusArchiveRecord {
            id,
            kind: "chat".to_string(),
            timestamp_ms: ts,
            server_name: state.server_name.clone(),
            map: if state.map.is_empty() { None } else { Some(state.map.clone()) },
            seed: state.seed,
            steam_id: Some(steam_id.to_string()),
            player_name: Some(name.to_string()),
            grid: state
                .members
                .iter()
                .find(|m| m.steam_id == steam_id.to_string())
                .map(|m| m.grid.clone()),
            x: None,
            y: None,
            detail: Some(message.trim().to_string()),
            channel: Some(channel.to_string()),
        };
        self.append_records(vec![rec]);
    }

    pub fn get_archive_summary(&self, limit: usize) -> ArchiveSummary {
        let cfg = self.config.lock_unpoison().clone();
        let dir = self.effective_archive_dir_for(&cfg);
        let file_path = dir.join(ARCHIVE_FILENAME);
        let file_size_bytes = fs::metadata(&file_path).map(|m| m.len()).unwrap_or(0);
        let rt = self.archive.lock_unpoison();
        ArchiveSummary {
            ok: true,
            enabled: cfg.archive_enabled,
            dir: dir.to_string_lossy().to_string(),
            file_path: file_path.to_string_lossy().to_string(),
            file_size_bytes,
            total_count: rt.total_count,
            counts: rt.counts.clone(),
            recent: rt.recent.iter().take(limit.min(MAX_RECENT_CACHE)).cloned().collect(),
        }
    }

    pub fn open_archive_dir(&self) -> Result<String, String> {
        let cfg = self.config.lock_unpoison().clone();
        let dir = self.effective_archive_dir_for(&cfg);
        fs::create_dir_all(&dir).map_err(|e| format!("无法创建目录：{e}"))?;
        let dir_str = dir.to_string_lossy().to_string();
        #[cfg(windows)]
        {
            std::process::Command::new("explorer.exe")
                .arg(&dir_str)
                .spawn()
                .map_err(|e| format!("打开文件夹失败：{e}"))?;
        }
        Ok(dir_str)
    }

    pub fn clear_archive(&self) -> ArchiveSummary {
        let file_path = self.effective_archive_file();
        let _ = fs::remove_file(&file_path);
        {
            let mut rt = self.archive.lock_unpoison();
            rt.counts = ArchiveKindCounts::default();
            rt.total_count = 0;
            rt.recent.clear();
        }
        self.get_archive_summary(50)
    }
}
