use crate::MutexExt;
use futures_util::StreamExt;
use regex::Regex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::VecDeque;
use std::env;
use std::fs::{self, File, OpenOptions};
use std::io::{BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tokio::sync::Notify;

#[cfg(windows)]
use std::os::windows::io::AsRawHandle;
#[cfg(windows)]
use std::os::windows::process::CommandExt;

pub const DEFAULT_GATEWAY_URL: &str = match option_env!("SCRAPBOX_DEFAULT_GATEWAY_URL") {
    Some(v) if !v.is_empty() => v,
    _ => "https://api.scrapbox.example.com",
};
pub const DEFAULT_MODEL_FILENAME: &str = "scrapbox-mt-v3-q5_k_m.gguf";
pub const DEFAULT_PORT: u16 = 18080;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
#[cfg(windows)]
const BELOW_NORMAL_PRIORITY_CLASS: u32 = 0x0000_4000;

/// 解析 ScrapBox 本地数据目录（Windows 默认为 %LOCALAPPDATA%\ScrapBox）
pub fn resolve_default_data_dir() -> PathBuf {
    if let Ok(custom) = env::var("SCRAPBOX_DATA_DIR") {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    #[cfg(windows)]
    if let Ok(local_app_data) = env::var("LOCALAPPDATA") {
        if !local_app_data.trim().is_empty() {
            return PathBuf::from(local_app_data).join("ScrapBox");
        }
    }
    if let Ok(home) = env::var("USERPROFILE").or_else(|_| env::var("HOME")) {
        if !home.trim().is_empty() {
            return PathBuf::from(home).join(".scrapbox");
        }
    }
    PathBuf::from(".scrapbox")
}

/// 探测系统中的 llama-server 可执行文件
pub fn find_llama_server(data_dir: &Path) -> Option<String> {
    if let Ok(env_bin) = env::var("LLAMA_SERVER_BIN") {
        let trimmed = env_bin.trim();
        if !trimmed.is_empty() && Path::new(trimmed).exists() {
            return Some(trimmed.to_string());
        }
    }

    let exe = if cfg!(windows) {
        "llama-server.exe"
    } else {
        "llama-server"
    };

    let candidates = [
        data_dir.join("engines").join(exe),
        PathBuf::from("/opt/homebrew/bin/llama-server"),
        PathBuf::from("/usr/local/bin/llama-server"),
        PathBuf::from("/usr/bin/llama-server"),
    ];
    for c in candidates {
        if c.exists() {
            return Some(c.to_string_lossy().to_string());
        }
    }

    let mut cmd = if cfg!(windows) {
        Command::new("where")
    } else {
        Command::new("which")
    };
    cmd.arg(exe)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    if let Ok(out) = cmd.output() {
        if out.status.success() {
            let text = String::from_utf8_lossy(&out.stdout);
            if let Some(first) = text.lines().next().map(str::trim) {
                if !first.is_empty() && Path::new(first).exists() {
                    return Some(first.to_string());
                }
            }
        }
    }
    None
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalEngineStatus {
    pub installed: bool,
    pub running: bool,
    pub engine_available: bool,
    pub model_name: String,
    pub quant: String,
    pub engine_path: String,
    pub model_path: String,
    pub model_size_bytes: u64,
    pub port: u16,
    pub pid: Option<u32>,
    pub rss_mb: u64,
    pub p50_ms: u64,
    pub p90_ms: u64,
    pub below_normal_priority: bool,
    pub job_object_bound: bool,
    pub compute_mode: String,
    pub active_device: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeployProgress {
    pub stage: String,
    pub percent: u8,
    pub downloaded_bytes: u64,
    pub total_bytes: u64,
    pub speed_bps: u64,
    pub detail: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub cancelled: bool,
}

impl Default for DeployProgress {
    fn default() -> Self {
        Self {
            stage: "idle".to_string(),
            percent: 0,
            downloaded_bytes: 0,
            total_bytes: 0,
            speed_bps: 0,
            detail: String::new(),
            error: None,
            cancelled: false,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvSetupProgress {
    pub stage: String,
    pub percent: u8,
    pub downloaded_bytes: u64,
    pub total_bytes: u64,
    pub speed_bps: u64,
    pub detail: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub engine_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub release_tag: Option<String>,
}

impl Default for EnvSetupProgress {
    fn default() -> Self {
        Self {
            stage: "idle".to_string(),
            percent: 0,
            downloaded_bytes: 0,
            total_bytes: 0,
            speed_bps: 0,
            detail: String::new(),
            error: None,
            engine_path: None,
            release_tag: None,
        }
    }
}

/// 从 GitHub Releases 列表中挑选适配当前 Windows x64 环境的 llama.cpp 资产
pub fn select_llama_release_asset(
    releases: &serde_json::Value,
    prefer_vulkan: bool,
) -> Option<(String, String, String, u64)> {
    let list = releases.as_array()?;
    for rel in list {
        let tag = rel
            .get("tag_name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        let Some(assets) = rel.get("assets").and_then(|v| v.as_array()) else {
            continue;
        };

        let mut vulkan_hit: Option<(String, String, u64)> = None;
        let mut cpu_hit: Option<(String, String, u64)> = None;
        let mut fallback_hit: Option<(String, String, u64)> = None;

        for asset in assets {
            let name = asset
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            let lower = name.to_ascii_lowercase();
            if !lower.contains("bin-win-") || !lower.ends_with("-x64.zip") || lower.starts_with("cudart-") {
                continue;
            }
            let url = asset
                .get("browser_download_url")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            if url.is_empty() {
                continue;
            }
            let size = asset.get("size").and_then(|v| v.as_u64()).unwrap_or(0);
            let tuple = (name.to_string(), url.to_string(), size);

            if lower.contains("bin-win-vulkan-x64.zip") {
                vulkan_hit = Some(tuple);
            } else if lower.contains("bin-win-cpu-x64.zip") {
                cpu_hit = Some(tuple);
            } else if fallback_hit.is_none() {
                fallback_hit = Some(tuple);
            }
        }

        let chosen = if prefer_vulkan {
            vulkan_hit.or(cpu_hit).or(fallback_hit)
        } else {
            cpu_hit.or(vulkan_hit).or(fallback_hit)
        };
        if let Some((name, url, size)) = chosen {
            return Some((tag, name, url, size));
        }
    }
    None
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GlossaryEntry {
    pub src: Option<String>,
    pub dst: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct TranslateOptions {
    pub source_lang: Option<String>,
    pub style: Option<String>,
    pub rust_slang: Option<bool>,
    pub preserve_entities: Option<bool>,
    pub concise: Option<bool>,
    pub temperature: Option<f64>,
    pub custom_glossary: Option<Vec<GlossaryEntry>>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalTranslateData {
    pub ok: bool,
    pub source_text: String,
    pub translated_text: String,
    pub source_lang: String,
    pub target_lang: String,
    pub route: String,
    pub latency_ms: u64,
    pub p_cloud: f64,
    pub fallback_used: bool,
    pub protected_entities: Vec<String>,
}

#[derive(Debug, Deserialize)]
struct ManifestResponse {
    models: Option<Vec<ManifestModel>>,
}

#[derive(Debug, Deserialize)]
struct ManifestModel {
    filename: Option<String>,
    url: Option<String>,
    bytes: Option<u64>,
    sha256: Option<String>,
}

fn lang_label(code: &str) -> &str {
    match code {
        "zh-CN" | "zh" => "Simplified Chinese",
        "en" => "concise, natural English gamer callouts",
        "ru" => "natural Russian gamer callouts",
        "ja" => "natural Japanese gamer callouts",
        "ko" => "natural Korean gamer callouts",
        other => other,
    }
}

fn style_prompt(style: Option<&str>) -> &'static str {
    match style.unwrap_or("tactical") {
        "casual" => "Use natural conversational gamer chat tone among teammates.",
        "literal" => "Provide a faithful, direct translation preserving the original structure and details.",
        "polite" => "Use a friendly, polite tone suitable for trading, alliances, or asking for help.",
        _ => "Use concise tactical Rust game callouts: punchy, direct, and easy to read mid-fight.",
    }
}

pub fn detect_source_lang(text: &str) -> &'static str {
    if text
        .chars()
        .any(|c| ('\u{3040}'..='\u{30ff}').contains(&c))
    {
        "ja"
    } else if text
        .chars()
        .any(|c| ('\u{ac00}'..='\u{d7af}').contains(&c))
    {
        "ko"
    } else if text
        .chars()
        .any(|c| ('\u{4e00}'..='\u{9fff}').contains(&c))
    {
        "zh"
    } else if text
        .chars()
        .any(|c| ('\u{0400}'..='\u{04ff}').contains(&c))
    {
        "ru"
    } else if text.chars().any(|c| c.is_ascii_alphabetic()) {
        "en"
    } else {
        "auto"
    }
}

fn extract_protected_entities(text: &str) -> Vec<String> {
    static ENT_RE: OnceLock<Regex> = OnceLock::new();
    let re = ENT_RE.get_or_init(|| Regex::new(r"(?i)\b[A-Z]\d{1,2}\b|\b\d+(?:k|m|x)?\b|https?://\S+").unwrap());
    let mut out = Vec::new();
    for m in re.find_iter(text) {
        let s = m.as_str().to_string();
        if !out.contains(&s) {
            out.push(s);
            if out.len() >= 6 {
                break;
            }
        }
    }
    out
}

fn build_local_system_prompt(opts: &TranslateOptions) -> String {
    let sp = style_prompt(opts.style.as_deref());
    let rust_slang = opts.rust_slang.unwrap_or(true);
    let preserve_entities = opts.preserve_entities.unwrap_or(true);
    let concise = opts.concise.unwrap_or(true);

    let mut lines = vec![
        "You are a translator for Rust (survival game) chat.".to_string(),
        sp.to_string(),
        if concise {
            "Output a single short clean line only.".to_string()
        } else {
            "Translate accurately and naturally.".to_string()
        },
        "Rules: Output ONLY the translation. No quotes or extra explanation.".to_string(),
    ];
    if preserve_entities {
        lines.push("Keep coordinates (M14), numbers, URLs, and player names unchanged.".to_string());
    }
    if rust_slang {
        lines.push(
            "Use proper Rust terms (raid=抄家, TC=领地柜, bag=睡袋, HV=高速火箭, FOB=前线基地).".to_string(),
        );
    }
    if let Some(list) = &opts.custom_glossary {
        let mut count = 0usize;
        for entry in list {
            let src: String = entry
                .src
                .as_deref()
                .unwrap_or("")
                .replace(['\r', '\n', '"'], " ")
                .trim()
                .chars()
                .take(24)
                .collect();
            let dst: String = entry
                .dst
                .as_deref()
                .unwrap_or("")
                .replace(['\r', '\n', '"'], " ")
                .trim()
                .chars()
                .take(24)
                .collect();
            if src.is_empty() || dst.is_empty() {
                continue;
            }
            lines.push(format!("Translate \"{src}\" as \"{dst}\"."));
            count += 1;
            if count >= 12 {
                break;
            }
        }
    }
    lines.join("\n")
}

fn percentile(values: &VecDeque<u64>, p: f64) -> u64 {
    if values.is_empty() {
        return 0;
    }
    let mut sorted: Vec<u64> = values.iter().copied().collect();
    sorted.sort_unstable();
    let idx = ((p / 100.0) * sorted.len() as f64).ceil() as isize - 1;
    let clamped = idx.clamp(0, (sorted.len() - 1) as isize) as usize;
    sorted[clamped]
}

#[cfg(windows)]
fn is_pid_alive_os(pid: u32) -> bool {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{
        GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return false;
        }
        let mut code: u32 = 0;
        let ok = GetExitCodeProcess(handle, &mut code);
        CloseHandle(handle);
        ok != 0 && code == 259 // STILL_ACTIVE
    }
}

#[cfg(not(windows))]
fn is_pid_alive_os(pid: u32) -> bool {
    Path::new(&format!("/proc/{pid}")).exists()
}

#[cfg(windows)]
fn terminate_pid_os(pid: u32) {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{OpenProcess, TerminateProcess, PROCESS_TERMINATE};
    unsafe {
        let handle = OpenProcess(PROCESS_TERMINATE, 0, pid);
        if !handle.is_null() {
            let _ = TerminateProcess(handle, 1);
            CloseHandle(handle);
        }
    }
}

#[cfg(not(windows))]
fn terminate_pid_os(pid: u32) {
    let _ = Command::new("kill").args(["-TERM", &pid.to_string()]).status();
}

#[cfg(windows)]
const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS: i32 = 9;
#[cfg(windows)]
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x0000_2000;

#[cfg(windows)]
#[repr(C)]
struct JobObjectBasicLimitInformation {
    per_process_user_time_limit: i64,
    per_job_user_time_limit: i64,
    limit_flags: u32,
    minimum_working_set_size: usize,
    maximum_working_set_size: usize,
    active_process_limit: u32,
    affinity: usize,
    priority_class: u32,
    scheduling_class: u32,
}

#[cfg(windows)]
#[repr(C)]
struct IoCounters {
    read_operation_count: u64,
    write_operation_count: u64,
    other_operation_count: u64,
    read_transfer_count: u64,
    write_transfer_count: u64,
    other_transfer_count: u64,
}

#[cfg(windows)]
#[repr(C)]
struct JobObjectExtendedLimitInformation {
    basic_limit_information: JobObjectBasicLimitInformation,
    io_info: IoCounters,
    process_memory_limit: usize,
    job_memory_limit: usize,
    peak_process_memory_used: usize,
    peak_job_memory_used: usize,
}

#[cfg(windows)]
#[repr(C)]
struct ProcessMemoryCounters {
    cb: u32,
    page_fault_count: u32,
    peak_working_set_size: usize,
    working_set_size: usize,
    quota_peak_paged_pool_usage: usize,
    quota_paged_pool_usage: usize,
    quota_peak_non_paged_pool_usage: usize,
    quota_non_paged_pool_usage: usize,
    pagefile_usage: usize,
    peak_pagefile_usage: usize,
}

#[cfg(windows)]
#[link(name = "kernel32")]
extern "system" {
    fn CreateJobObjectW(
        lp_job_attributes: *mut core::ffi::c_void,
        lp_name: *const u16,
    ) -> *mut core::ffi::c_void;
    fn SetInformationJobObject(
        h_job: *mut core::ffi::c_void,
        job_object_information_class: i32,
        lp_job_object_information: *const core::ffi::c_void,
        cb_job_object_information_length: u32,
    ) -> i32;
    fn AssignProcessToJobObject(
        h_job: *mut core::ffi::c_void,
        h_process: *mut core::ffi::c_void,
    ) -> i32;
    fn CloseHandle(h_object: *mut core::ffi::c_void) -> i32;
    fn OpenProcess(
        dw_desired_access: u32,
        b_inherit_handle: i32,
        dw_process_id: u32,
    ) -> *mut core::ffi::c_void;
    fn K32GetProcessMemoryInfo(
        process: *mut core::ffi::c_void,
        ppsmem_counters: *mut ProcessMemoryCounters,
        cb: u32,
    ) -> i32;
}

/// 读取指定 PID 进程的实时工作集内存（MB）
#[cfg(windows)]
fn query_process_rss_mb(pid: u32) -> u64 {
    const PROCESS_QUERY_LIMITED_INFORMATION_ACCESS: u32 = 0x1000;
    if pid == 0 {
        return 0;
    }
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION_ACCESS, 0, pid);
        if handle.is_null() {
            return 0;
        }
        let mut pmc: ProcessMemoryCounters = core::mem::zeroed();
        pmc.cb = core::mem::size_of::<ProcessMemoryCounters>() as u32;
        let ok = K32GetProcessMemoryInfo(handle, &mut pmc, pmc.cb);
        CloseHandle(handle);
        if ok != 0 {
            (pmc.working_set_size as u64) / (1024 * 1024)
        } else {
            0
        }
    }
}

#[cfg(not(windows))]
fn query_process_rss_mb(_pid: u32) -> u64 {
    0
}

/// 持有 Windows Job Object 句柄：宿主退出或句柄释放时系统自动终止关联的 llama-server.exe
struct JobHandle(*mut core::ffi::c_void);

unsafe impl Send for JobHandle {}
unsafe impl Sync for JobHandle {}

impl Drop for JobHandle {
    fn drop(&mut self) {
        #[cfg(windows)]
        if !self.0.is_null() {
            unsafe {
                CloseHandle(self.0);
            }
            self.0 = core::ptr::null_mut();
        }
    }
}

#[cfg(windows)]
fn bind_child_to_kill_job(child: &Child) -> Option<JobHandle> {
    unsafe {
        let job = CreateJobObjectW(core::ptr::null_mut(), core::ptr::null());
        if job.is_null() {
            return None;
        }
        let mut info: JobObjectExtendedLimitInformation = core::mem::zeroed();
        info.basic_limit_information.limit_flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let ok_set = SetInformationJobObject(
            job,
            JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
            (&raw const info).cast::<core::ffi::c_void>(),
            core::mem::size_of::<JobObjectExtendedLimitInformation>() as u32,
        );
        if ok_set == 0 {
            CloseHandle(job);
            return None;
        }
        let proc_handle = child.as_raw_handle();
        if AssignProcessToJobObject(job, proc_handle) == 0 {
            CloseHandle(job);
            return None;
        }
        Some(JobHandle(job))
    }
}

#[cfg(not(windows))]
fn bind_child_to_kill_job(_child: &Child) -> Option<JobHandle> {
    None
}

fn read_valid_engine_pid(pid_file: &Path) -> Option<u32> {
    let raw = fs::read_to_string(pid_file).ok()?;
    let pid = raw.trim().parse::<u32>().ok()?;
    if pid == 0 || !is_pid_alive_os(pid) {
        let _ = fs::remove_file(pid_file);
        return None;
    }
    #[cfg(windows)]
    {
        let mut cmd = Command::new("tasklist");
        cmd.args(["/FI", &format!("PID eq {pid}"), "/FO", "CSV", "/NH"])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW);
        let is_llama = cmd
            .output()
            .ok()
            .filter(|o| o.status.success())
            .map(|o| {
                String::from_utf8_lossy(&o.stdout)
                    .to_ascii_lowercase()
                    .contains("llama-server")
            })
            .unwrap_or(false);
        if !is_llama {
            let _ = fs::remove_file(pid_file);
            return None;
        }
    }
    Some(pid)
}

/// 流式计算文件 SHA-256（每 120ms 回调一次进度）
fn sha256_file_blocking<F>(path: &Path, cancel_flag: &AtomicBool, mut on_progress: F) -> Result<String, String>
where
    F: FnMut(u64, u64),
{
    let meta = fs::metadata(path).map_err(|e| format!("读取模型文件信息失败: {e}"))?;
    let total = meta.len().max(1);
    let mut file = File::open(path).map_err(|e| format!("打开模型文件失败: {e}"))?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 1024 * 1024];
    let mut processed = 0u64;
    let mut last_emit = Instant::now();

    loop {
        if cancel_flag.load(Ordering::SeqCst) {
            return Err("cancelled".to_string());
        }
        let n = file.read(&mut buf).map_err(|e| format!("读取模型校验流失败: {e}"))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
        processed += n as u64;
        if last_emit.elapsed() >= Duration::from_millis(120) {
            last_emit = Instant::now();
            on_progress(processed, total);
        }
    }
    on_progress(total, total);
    Ok(hex::encode(hasher.finalize()))
}

fn default_compute_mode() -> String {
    "gpu".to_string()
}

fn normalize_compute_mode(raw: &str) -> String {
    if raw.trim().eq_ignore_ascii_case("cpu") {
        "cpu".to_string()
    } else {
        "gpu".to_string()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct EnginePrefs {
    #[serde(default = "default_compute_mode")]
    compute_mode: String,
}

impl Default for EnginePrefs {
    fn default() -> Self {
        Self {
            compute_mode: default_compute_mode(),
        }
    }
}

struct EngineRuntime {
    model_filename: String,
    child: Option<Child>,
    job: Option<JobHandle>,
    compute_mode: String,
    active_device: Option<String>,
    latencies: VecDeque<u64>,
    deploy: DeployProgress,
    deploy_running: bool,
    env_setup: EnvSetupProgress,
    env_setup_running: bool,
}

#[derive(Clone)]
pub struct LocalEngineManager {
    pub data_dir: PathBuf,
    pub models_dir: PathBuf,
    pub pid_file: PathBuf,
    prefs_file: PathBuf,
    pub port: u16,
    http: reqwest::Client,
    inner: Arc<Mutex<EngineRuntime>>,
    start_lock: Arc<tokio::sync::Mutex<()>>,
    cancel_flag: Arc<AtomicBool>,
    cancel_notify: Arc<Notify>,
}

impl LocalEngineManager {
    pub fn new(http: reqwest::Client) -> Self {
        Self::with_data_dir(http, resolve_default_data_dir())
    }

    pub fn with_data_dir(http: reqwest::Client, data_dir: PathBuf) -> Self {
        let port = env::var("SCRAPBOX_ENGINE_PORT")
            .ok()
            .and_then(|v| v.trim().parse::<u16>().ok())
            .filter(|&p| p > 0)
            .unwrap_or(DEFAULT_PORT);
        Self::with_data_dir_and_port(http, data_dir, port)
    }

    pub fn with_data_dir_and_port(http: reqwest::Client, data_dir: PathBuf, port: u16) -> Self {
        let models_dir = data_dir.join("models");
        let pid_file = data_dir.join("engine.pid");
        let prefs_file = data_dir.join("engine-prefs.json");
        let compute_mode = fs::read_to_string(&prefs_file)
            .ok()
            .and_then(|raw| serde_json::from_str::<EnginePrefs>(&raw).ok())
            .map(|p| normalize_compute_mode(&p.compute_mode))
            .unwrap_or_else(default_compute_mode);

        Self {
            data_dir,
            models_dir,
            pid_file,
            prefs_file,
            port,
            http,
            inner: Arc::new(Mutex::new(EngineRuntime {
                model_filename: DEFAULT_MODEL_FILENAME.to_string(),
                child: None,
                job: None,
                compute_mode,
                active_device: None,
                latencies: VecDeque::with_capacity(50),
                deploy: DeployProgress::default(),
                deploy_running: false,
                env_setup: EnvSetupProgress::default(),
                env_setup_running: false,
            })),
            start_lock: Arc::new(tokio::sync::Mutex::new(())),
            cancel_flag: Arc::new(AtomicBool::new(false)),
            cancel_notify: Arc::new(Notify::new()),
        }
    }

    fn persist_prefs(&self, compute_mode: &str) {
        let _ = fs::create_dir_all(&self.data_dir);
        let prefs = EnginePrefs {
            compute_mode: normalize_compute_mode(compute_mode),
        };
        if let Ok(json) = serde_json::to_string_pretty(&prefs) {
            let _ = fs::write(&self.prefs_file, json);
        }
    }

    pub fn get_model_path(&self, filename: Option<&str>) -> PathBuf {
        let name = filename.map(|s| s.to_string()).unwrap_or_else(|| {
            self.inner
                .lock_unpoison()
                .model_filename
                .clone()
        });
        self.models_dir.join(name)
    }

    pub fn get_deploy_progress(&self) -> DeployProgress {
        self.inner.lock_unpoison().deploy.clone()
    }

    pub fn get_env_setup_progress(&self) -> EnvSetupProgress {
        self.inner.lock_unpoison().env_setup.clone()
    }

    fn update_env_setup<F>(&self, f: F)
    where
        F: FnOnce(&mut EnvSetupProgress),
    {
        let mut guard = self.inner.lock_unpoison();
        f(&mut guard.env_setup);
    }

    fn update_deploy<F>(&self, f: F)
    where
        F: FnOnce(&mut DeployProgress),
    {
        let mut guard = self.inner.lock_unpoison();
        f(&mut guard.deploy);
    }

    async fn is_server_healthy(&self, timeout_ms: u64) -> bool {
        let url = format!("http://127.0.0.1:{}/health", self.port);
        match self
            .http
            .get(&url)
            .timeout(Duration::from_millis(timeout_ms))
            .send()
            .await
        {
            Ok(res) => res.status().is_success(),
            Err(_) => false,
        }
    }

    pub async fn get_status(&self) -> LocalEngineStatus {
        let model_path = self.get_model_path(None);
        let (installed, model_size_bytes) = match fs::metadata(&model_path) {
            Ok(st) if st.is_file() && st.len() > 0 => (true, st.len()),
            _ => (false, 0),
        };
        let engine_bin = find_llama_server(&self.data_dir);
        let running = self.is_server_healthy(750).await;

        let (mut pid, p50_ms, p90_ms, job_bound, compute_mode, active_device_opt) = {
            let mut guard = self.inner.lock_unpoison();
            let child_pid = match guard.child.as_mut() {
                Some(ch) => match ch.try_wait() {
                    Ok(None) => Some(ch.id()),
                    _ => {
                        guard.child = None;
                        guard.job = None;
                        guard.active_device = None;
                        None
                    }
                },
                None => None,
            };
            (
                child_pid,
                percentile(&guard.latencies, 50.0),
                percentile(&guard.latencies, 90.0),
                guard.job.is_some(),
                guard.compute_mode.clone(),
                guard.active_device.clone(),
            )
        };

        if pid.is_none() && running {
            pid = read_valid_engine_pid(&self.pid_file);
        }

        let rss_mb = if running {
            pid.map(query_process_rss_mb).unwrap_or(0)
        } else {
            0
        };
        let active_device = if running {
            active_device_opt.unwrap_or_else(|| compute_mode.clone())
        } else {
            "idle".to_string()
        };

        LocalEngineStatus {
            installed,
            running,
            engine_available: engine_bin.is_some(),
            model_name: "ScrapBox-MT-1.8B-v3".to_string(),
            quant: "Q5_K_M".to_string(),
            engine_path: engine_bin.unwrap_or_else(|| "未检测到 llama-server（请安装 llama.cpp）".to_string()),
            model_path: model_path.to_string_lossy().to_string(),
            model_size_bytes,
            port: self.port,
            pid,
            rss_mb,
            p50_ms,
            p90_ms,
            below_normal_priority: cfg!(windows),
            job_object_bound: job_bound,
            compute_mode,
            active_device,
        }
    }

    async fn spawn_and_wait(&self, engine_bin: &str, model_path: &Path, ngl: u32) -> Result<(), String> {
        let cpus = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(4);
        let threads = cpus.saturating_sub(1).clamp(2, 8);

        let mut cmd = Command::new(engine_bin);
        cmd.args([
            "-m",
            &model_path.to_string_lossy(),
            "--host",
            "127.0.0.1",
            "--port",
            &self.port.to_string(),
            "-c",
            "2048",
            "-ngl",
            &ngl.to_string(),
            "-t",
            &threads.to_string(),
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
        #[cfg(windows)]
        cmd.creation_flags(BELOW_NORMAL_PRIORITY_CLASS | CREATE_NO_WINDOW);

        let child = cmd
            .spawn()
            .map_err(|e| format!("启动 llama-server 失败: {e}"))?;
        let pid = child.id();
        let job = bind_child_to_kill_job(&child);

        let _ = fs::create_dir_all(&self.data_dir);
        let _ = fs::write(&self.pid_file, pid.to_string());

        {
            let mut guard = self.inner.lock_unpoison();
            guard.child = Some(child);
            guard.job = job;
            guard.active_device = Some(if ngl > 0 { "gpu" } else { "cpu" }.to_string());
        }

        let deadline = Instant::now() + Duration::from_secs(30);
        while Instant::now() < deadline {
            {
                let mut guard = self.inner.lock_unpoison();
                if let Some(ch) = guard.child.as_mut() {
                    if let Ok(Some(status)) = ch.try_wait() {
                        guard.child = None;
                        guard.job = None;
                        guard.active_device = None;
                        return Err(format!("llama-server 启动退出 (code {:?})", status.code()));
                    }
                }
            }
            if self.is_server_healthy(700).await {
                return Ok(());
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
        Err("等待本地模型引擎就绪超时".to_string())
    }

    async fn start_inner(&self) -> Result<LocalEngineStatus, String> {
        if self.is_server_healthy(700).await {
            return Ok(self.get_status().await);
        }
        let model_path = self.get_model_path(None);
        if !model_path.is_file() {
            return Err("本机模型文件尚未部署，请先点击「一键部署本机模型」".to_string());
        }
        let engine_bin = find_llama_server(&self.data_dir)
            .ok_or_else(|| "未检测到 llama-server，请先安装 llama.cpp 或放入引擎目录".to_string())?;

        let compute_mode = self.inner.lock_unpoison().compute_mode.clone();
        if compute_mode == "cpu" {
            if let Err(cpu_err) = self.spawn_and_wait(&engine_bin, &model_path, 0).await {
                let _ = self.stop_inner().await;
                return Err(cpu_err);
            }
        } else if let Err(first_err) = self.spawn_and_wait(&engine_bin, &model_path, 99).await {
            let _ = self.stop_inner().await;
            if let Err(cpu_err) = self.spawn_and_wait(&engine_bin, &model_path, 0).await {
                let _ = self.stop_inner().await;
                return Err(if cpu_err.is_empty() { first_err } else { cpu_err });
            }
        }
        Ok(self.get_status().await)
    }

    async fn stop_inner(&self) -> LocalEngineStatus {
        let (child_opt, job_opt) = {
            let mut guard = self.inner.lock_unpoison();
            guard.active_device = None;
            (guard.child.take(), guard.job.take())
        };
        if let Some(mut ch) = child_opt {
            let _ = ch.kill();
            let _ = ch.wait();
        } else if let Some(pid) = read_valid_engine_pid(&self.pid_file) {
            terminate_pid_os(pid);
        }
        drop(job_opt);
        let _ = fs::remove_file(&self.pid_file);
        self.get_status().await
    }

    pub async fn start(&self) -> Result<LocalEngineStatus, String> {
        let _guard = self.start_lock.lock().await;
        self.start_inner().await
    }

    pub async fn stop(&self) -> LocalEngineStatus {
        let _guard = self.start_lock.lock().await;
        self.stop_inner().await
    }

    /// 退出桌面程序时同步清理子进程
    pub fn stop_sync(&self) {
        let (child_opt, job_opt) = {
            let mut guard = self.inner.lock_unpoison();
            guard.active_device = None;
            (guard.child.take(), guard.job.take())
        };
        if let Some(mut ch) = child_opt {
            let _ = ch.kill();
            let _ = ch.wait();
        } else if let Some(pid) = read_valid_engine_pid(&self.pid_file) {
            terminate_pid_os(pid);
        }
        drop(job_opt);
        let _ = fs::remove_file(&self.pid_file);
    }

    pub async fn restart(&self) -> Result<LocalEngineStatus, String> {
        let _guard = self.start_lock.lock().await;
        let _ = self.stop_inner().await;
        self.start_inner().await
    }

    /// 切换推理模式（"gpu" | "cpu"），持久化到 engine-prefs.json；若引擎正在运行则平滑重启生效
    pub async fn set_compute_mode(&self, mode: &str) -> Result<LocalEngineStatus, String> {
        let normalized = normalize_compute_mode(mode);
        let _guard = self.start_lock.lock().await;
        let (prev_mode, has_child) = {
            let mut guard = self.inner.lock_unpoison();
            let prev = guard.compute_mode.clone();
            guard.compute_mode = normalized.clone();
            (prev, guard.child.is_some())
        };
        self.persist_prefs(&normalized);

        let running = has_child || self.is_server_healthy(500).await;
        if running && prev_mode != normalized {
            let _ = self.stop_inner().await;
            return self.start_inner().await;
        }
        Ok(self.get_status().await)
    }

    pub fn cancel_deploy(&self) -> DeployProgress {
        self.cancel_flag.store(true, Ordering::SeqCst);
        self.cancel_notify.notify_waiters();
        let mut guard = self.inner.lock_unpoison();
        guard.deploy = DeployProgress {
            stage: "idle".to_string(),
            percent: 0,
            downloaded_bytes: 0,
            total_bytes: 0,
            speed_bps: 0,
            detail: "已取消下载（已保留断点进度）".to_string(),
            error: None,
            cancelled: true,
        };
        guard.deploy.clone()
    }

    pub fn start_deploy(&self, gateway_url: Option<String>) -> DeployProgress {
        {
            let mut guard = self.inner.lock_unpoison();
            if guard.deploy_running {
                return guard.deploy.clone();
            }
            guard.deploy_running = true;
            self.cancel_flag.store(false, Ordering::SeqCst);
            let base = gateway_url
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(DEFAULT_GATEWAY_URL)
                .trim_end_matches('/');
            guard.deploy = DeployProgress {
                stage: "checking".to_string(),
                percent: 2,
                downloaded_bytes: 0,
                total_bytes: 0,
                speed_bps: 0,
                detail: format!("正在从 {} 获取模型清单…", base.trim_start_matches("https://").trim_start_matches("http://")),
                error: None,
                cancelled: false,
            };
        }

        let mgr = self.clone();
        let gw = gateway_url.unwrap_or_else(|| DEFAULT_GATEWAY_URL.to_string());
        tokio::spawn(async move {
            mgr.run_deploy(gw).await;
            let mut guard = mgr.inner.lock_unpoison();
            guard.deploy_running = false;
        });

        self.get_deploy_progress()
    }

    async fn download_with_retry(
        &self,
        asset_url: &str,
        part_path: &Path,
        expected_bytes: u64,
    ) -> Result<(), String> {
        let max_attempts = 3usize;
        for attempt in 1..=max_attempts {
            if self.cancel_flag.load(Ordering::SeqCst) {
                return Err("cancelled".to_string());
            }

            let mut existing_bytes = 0u64;
            if part_path.exists() {
                if let Ok(st) = fs::metadata(part_path) {
                    if st.is_file() {
                        if expected_bytes > 0 && st.len() > expected_bytes {
                            let _ = fs::remove_file(part_path);
                        } else if expected_bytes > 0 && st.len() == expected_bytes {
                            return Ok(());
                        } else {
                            existing_bytes = st.len();
                        }
                    }
                }
            }

            let attempt_res = self
                .download_single_attempt(asset_url, part_path, expected_bytes, existing_bytes, attempt)
                .await;

            match attempt_res {
                Ok(()) => return Ok(()),
                Err(err) => {
                    if self.cancel_flag.load(Ordering::SeqCst) || err == "cancelled" || attempt == max_attempts {
                        return Err(err);
                    }
                    self.update_deploy(|d| {
                        d.stage = "downloading".to_string();
                        d.speed_bps = 0;
                        d.detail = format!("下载中断，正在准备第 {}/{} 次断点续传…", attempt + 1, max_attempts);
                    });
                    tokio::select! {
                        _ = tokio::time::sleep(Duration::from_millis((800 * attempt) as u64)) => {}
                        _ = self.cancel_notify.notified() => return Err("cancelled".to_string()),
                    }
                }
            }
        }
        Err("下载失败".to_string())
    }

    async fn download_single_attempt(
        &self,
        asset_url: &str,
        part_path: &Path,
        expected_bytes: u64,
        existing_bytes: u64,
        attempt: usize,
    ) -> Result<(), String> {
        let mut use_existing = existing_bytes;
        let dl_res = {
            let mut chosen_res = None;
            for range_try in 0..2 {
                let mut req = self.http.get(asset_url);
                if use_existing > 0 {
                    req = req.header("Range", format!("bytes={use_existing}-"));
                }

                let res = tokio::select! {
                    res = req.send() => res.map_err(|e| format!("模型下载请求失败: {e}"))?,
                    _ = self.cancel_notify.notified() => return Err("cancelled".to_string()),
                };

                let status = res.status();
                if status.as_u16() == 416 && range_try == 0 {
                    let _ = fs::remove_file(part_path);
                    use_existing = 0;
                    continue;
                }
                if !status.is_success() && status.as_u16() != 206 {
                    return Err(format!("模型下载失败 (HTTP {})", status.as_u16()));
                }
                chosen_res = Some(res);
                break;
            }
            chosen_res.ok_or_else(|| "模型下载失败 (HTTP 416)".to_string())?
        };

        let status = dl_res.status();
        let is_append = status.as_u16() == 206 && use_existing > 0;
        let start_offset = if is_append { use_existing } else { 0 };
        let content_len = dl_res.content_length().unwrap_or(0);
        let total_bytes = if expected_bytes > 0 {
            expected_bytes
        } else {
            start_offset.saturating_add(content_len)
        };

        let mut file = OpenOptions::new()
            .create(true)
            .write(true)
            .append(is_append)
            .truncate(!is_append)
            .open(part_path)
            .map_err(|e| format!("打开临时模型文件失败: {e}"))?;

        let mut downloaded = start_offset;
        let mut window_bytes = 0u64;
        let mut last_tick = Instant::now();

        self.update_deploy(|d| {
            d.stage = "downloading".to_string();
            d.downloaded_bytes = downloaded;
            d.total_bytes = total_bytes;
            d.percent = if total_bytes > 0 {
                ((downloaded as f64 / total_bytes as f64) * 89.0).round().min(89.0) as u8
            } else {
                5
            };
            d.speed_bps = 0;
            d.cancelled = false;
            d.detail = if attempt > 1 {
                format!("网络波动，正在第 {attempt} 次断点续传 ({} MB)…", downloaded / 1_048_576)
            } else if is_append {
                format!("从断点继续下载 ({} MB)…", downloaded / 1_048_576)
            } else {
                "正在下载本地三语模型包…".to_string()
            };
        });

        let mut stream = dl_res.bytes_stream();
        loop {
            let chunk_opt = tokio::select! {
                res = tokio::time::timeout(Duration::from_secs(30), stream.next()) => {
                    match res {
                        Ok(item) => item,
                        Err(_) => return Err("下载数据流读取超时 (30s)".to_string()),
                    }
                }
                _ = self.cancel_notify.notified() => return Err("cancelled".to_string()),
            };
            let Some(chunk_res) = chunk_opt else {
                break;
            };
            if self.cancel_flag.load(Ordering::SeqCst) {
                return Err("cancelled".to_string());
            }
            let chunk = chunk_res.map_err(|e| format!("下载数据流读取失败: {e}"))?;
            file.write_all(&chunk)
                .map_err(|e| format!("写入本地模型文件失败: {e}"))?;
            downloaded += chunk.len() as u64;
            window_bytes += chunk.len() as u64;

            let elapsed = last_tick.elapsed();
            if elapsed >= Duration::from_millis(200) {
                let speed_bps = ((window_bytes as f64 * 1000.0) / elapsed.as_millis().max(1) as f64).round() as u64;
                window_bytes = 0;
                last_tick = Instant::now();
                let pct = if total_bytes > 0 {
                    ((downloaded as f64 / total_bytes as f64) * 89.0).round().min(89.0) as u8
                } else {
                    20
                };
                self.update_deploy(|d| {
                    d.stage = "downloading".to_string();
                    d.downloaded_bytes = downloaded;
                    d.total_bytes = total_bytes;
                    d.percent = pct;
                    d.speed_bps = speed_bps;
                    d.detail = format!(
                        "正在下载模型 {:.1} / {:.1} MB",
                        downloaded as f64 / 1_048_576.0,
                        total_bytes as f64 / 1_048_576.0
                    );
                });
            }
        }
        let _ = file.flush();

        if expected_bytes > 0 {
            let actual_size = fs::metadata(part_path).map(|m| m.len()).unwrap_or(0);
            if actual_size < expected_bytes {
                return Err("下载连接提前结束".to_string());
            }
        }
        Ok(())
    }

    async fn run_deploy(&self, gateway_url: String) {
        let base = gateway_url.trim().trim_end_matches('/').to_string();
        let base = if base.is_empty() {
            DEFAULT_GATEWAY_URL.to_string()
        } else {
            base
        };

        let result: Result<(), String> = async {
            let mf_res = tokio::select! {
                r = self.http.get(format!("{base}/v1/models/manifest")).send() => r.map_err(|e| format!("获取模型清单失败: {e}"))?,
                _ = self.cancel_notify.notified() => return Err("cancelled".to_string()),
            };
            if !mf_res.status().is_success() {
                return Err(format!("获取模型清单失败 (HTTP {})", mf_res.status().as_u16()));
            }
            let mf: ManifestResponse = mf_res
                .json()
                .await
                .map_err(|_| "服务器模型清单格式无效".to_string())?;
            let entry = mf
                .models
                .and_then(|mut v| if v.is_empty() { None } else { Some(v.remove(0)) })
                .ok_or_else(|| "服务器模型清单格式无效".to_string())?;
            let raw_url = entry.url.filter(|s| !s.trim().is_empty()).ok_or_else(|| "服务器模型清单格式无效".to_string())?;
            let raw_name = entry.filename.filter(|s| !s.trim().is_empty()).ok_or_else(|| "服务器模型清单格式无效".to_string())?;

            let filename = Path::new(&raw_name)
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_else(|| DEFAULT_MODEL_FILENAME.to_string());
            {
                self.inner.lock_unpoison().model_filename = filename.clone();
            }

            fs::create_dir_all(&self.models_dir).map_err(|e| format!("创建模型目录失败: {e}"))?;
            let target_path = self.get_model_path(Some(&filename));
            let part_path = PathBuf::from(format!("{}.part", target_path.to_string_lossy()));
            let expected_bytes = entry.bytes.unwrap_or(0);
            let expected_sha = entry.sha256.unwrap_or_default().trim().to_ascii_lowercase();
            let asset_url = if raw_url.starts_with("http") {
                raw_url
            } else if raw_url.starts_with('/') {
                format!("{base}{raw_url}")
            } else {
                format!("{base}/{raw_url}")
            };

            // 检查是否已安装且哈希一致
            if let Ok(st) = fs::metadata(&target_path) {
                if st.is_file() && (expected_bytes == 0 || st.len() == expected_bytes) {
                    self.update_deploy(|d| {
                        d.stage = "verifying".to_string();
                        d.percent = 90;
                        d.downloaded_bytes = st.len();
                        d.total_bytes = st.len();
                        d.speed_bps = 0;
                        d.detail = "本地已存在模型文件，正在校验 SHA-256…".to_string();
                    });
                    let tp = target_path.clone();
                    let cf = self.cancel_flag.clone();
                    let mgr = self.clone();
                    let actual_sha = tokio::task::spawn_blocking(move || {
                        sha256_file_blocking(&tp, &cf, |done, tot| {
                            let pct = 90 + ((done as f64 / tot.max(1) as f64) * 7.0).round().min(7.0) as u8;
                            mgr.update_deploy(|d| {
                                d.stage = "verifying".to_string();
                                d.percent = pct;
                            });
                        })
                    })
                    .await
                    .map_err(|e| format!("校验任务异常: {e}"))??;

                    if expected_sha.is_empty() || actual_sha == expected_sha {
                        self.finish_after_verified(st.len(), st.len()).await;
                        return Ok(());
                    }
                    let _ = self.stop().await;
                    let _ = fs::remove_file(&target_path);
                }
            }

            // HTTP Range 断点续传下载
            self.download_with_retry(&asset_url, &part_path, expected_bytes).await?;

            if self.cancel_flag.load(Ordering::SeqCst) {
                return Err("cancelled".to_string());
            }

            let part_size = fs::metadata(&part_path)
                .map(|m| m.len())
                .map_err(|e| format!("读取已下载模型文件失败: {e}"))?;
            self.update_deploy(|d| {
                d.stage = "verifying".to_string();
                d.downloaded_bytes = part_size;
                d.total_bytes = if expected_bytes > 0 { expected_bytes } else { part_size };
                d.percent = 90;
                d.speed_bps = 0;
                d.detail = "下载完成，正在校验 SHA-256 完整性…".to_string();
            });

            let pp = part_path.clone();
            let cf = self.cancel_flag.clone();
            let mgr = self.clone();
            let actual_sha = tokio::task::spawn_blocking(move || {
                sha256_file_blocking(&pp, &cf, |done, tot| {
                    let pct = 90 + ((done as f64 / tot.max(1) as f64) * 7.0).round().min(7.0) as u8;
                    mgr.update_deploy(|d| {
                        d.stage = "verifying".to_string();
                        d.percent = pct;
                    });
                })
            })
            .await
            .map_err(|e| format!("校验任务异常: {e}"))??;

            if !expected_sha.is_empty() && actual_sha != expected_sha {
                let _ = fs::remove_file(&part_path);
                return Err(format!(
                    "SHA-256 校验不匹配（期望 {}…，实际 {}…），已清理损坏文件",
                    expected_sha.chars().take(12).collect::<String>(),
                    actual_sha.chars().take(12).collect::<String>()
                ));
            }

            let _ = self.stop().await;
            if target_path.exists() {
                let _ = fs::remove_file(&target_path);
            }
            fs::rename(&part_path, &target_path).map_err(|e| format!("重命名模型文件失败: {e}"))?;

            self.finish_after_verified(part_size, if expected_bytes > 0 { expected_bytes } else { part_size }).await;
            Ok(())
        }
        .await;

        if let Err(err) = result {
            if self.cancel_flag.load(Ordering::SeqCst) || err == "cancelled" {
                self.update_deploy(|d| {
                    d.stage = "idle".to_string();
                    d.percent = 0;
                    d.speed_bps = 0;
                    d.detail = "已取消下载（已保留断点进度）".to_string();
                    d.error = None;
                    d.cancelled = true;
                });
            } else {
                self.update_deploy(|d| {
                    d.stage = "error".to_string();
                    d.speed_bps = 0;
                    d.detail = err.clone();
                    d.error = Some(err);
                    d.cancelled = false;
                });
            }
        }
    }

    async fn finish_after_verified(&self, downloaded_bytes: u64, total_bytes: u64) {
        if find_llama_server(&self.data_dir).is_some() {
            self.update_deploy(|d| {
                d.stage = "starting".to_string();
                d.percent = 98;
                d.detail = "SHA-256 校验通过，正在启动 llama-server 引擎…".to_string();
            });
            match self.start().await {
                Ok(_) => {
                    self.update_deploy(|d| {
                        d.stage = "ready".to_string();
                        d.percent = 100;
                        d.downloaded_bytes = downloaded_bytes;
                        d.total_bytes = total_bytes;
                        d.speed_bps = 0;
                        d.detail = "本地模型部署完成并已启动就绪".to_string();
                        d.error = None;
                        d.cancelled = false;
                    });
                }
                Err(err) => {
                    self.update_deploy(|d| {
                        d.stage = "error".to_string();
                        d.speed_bps = 0;
                        d.detail = err.clone();
                        d.error = Some(err);
                        d.cancelled = false;
                    });
                }
            }
        } else {
            self.update_deploy(|d| {
                d.stage = "ready".to_string();
                d.percent = 100;
                d.downloaded_bytes = downloaded_bytes;
                d.total_bytes = total_bytes;
                d.speed_bps = 0;
                d.detail = "模型已校验就绪；请先安装 llama.cpp 后点击开启".to_string();
                d.error = None;
                d.cancelled = false;
            });
        }
    }

    pub async fn remove_model(&self) -> LocalEngineStatus {
        let _ = self.cancel_deploy();
        let _ = self.stop().await;
        let target_path = self.get_model_path(None);
        let part_path = PathBuf::from(format!("{}.part", target_path.to_string_lossy()));
        let _ = fs::remove_file(&target_path);
        let _ = fs::remove_file(&part_path);
        {
            let mut guard = self.inner.lock_unpoison();
            guard.latencies.clear();
            guard.deploy = DeployProgress::default();
        }
        self.get_status().await
    }

    pub async fn translate_local(
        &self,
        text: &str,
        target_lang: &str,
        options: &TranslateOptions,
    ) -> Result<LocalTranslateData, (u16, &'static str)> {
        let clean = text.trim();
        if clean.is_empty() {
            return Err((400, "empty_text"));
        }
        if !self.is_server_healthy(750).await {
            return Err((503, "local_engine_not_running"));
        }

        let preserve_entities = options.preserve_entities.unwrap_or(true);
        let temp = options
            .temperature
            .filter(|t| t.is_finite())
            .unwrap_or(0.1)
            .clamp(0.0, 0.7);
        let target_name = lang_label(target_lang);
        let explicit_source = options
            .source_lang
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty() && *s != "auto");
        let user_prompt = if let Some(src) = explicit_source {
            format!(
                "Source: {}\nTarget: {target_name}\nText: {clean}",
                lang_label(src)
            )
        } else {
            format!("Target: {target_name}\nText: {clean}")
        };

        let payload = serde_json::json!({
            "temperature": temp,
            "max_tokens": 180,
            "messages": [
                { "role": "system", "content": build_local_system_prompt(options) },
                { "role": "user", "content": user_prompt }
            ]
        });

        let t0 = Instant::now();
        let res = self
            .http
            .post(format!("http://127.0.0.1:{}/v1/chat/completions", self.port))
            .timeout(Duration::from_secs(12))
            .json(&payload)
            .send()
            .await
            .map_err(|e| {
                if e.is_timeout() {
                    (504, "local_engine_timeout")
                } else {
                    (504, "local_engine_error")
                }
            })?;

        let latency_ms = t0.elapsed().as_millis().max(1) as u64;
        if !res.status().is_success() {
            return Err((502, "local_engine_http_error"));
        }

        let parsed: serde_json::Value = res.json().await.map_err(|_| (502, "local_engine_error"))?;
        let raw_content = parsed["choices"][0]["message"]["content"]
            .as_str()
            .unwrap_or("")
            .trim();
        let translated = raw_content
            .trim_matches(|c| matches!(c, '"' | '\'' | '「' | '『' | '」' | '』'))
            .trim()
            .to_string();

        if translated.is_empty() {
            return Err((502, "local_engine_empty_output"));
        }

        {
            let mut guard = self.inner.lock_unpoison();
            guard.latencies.push_back(latency_ms);
            if guard.latencies.len() > 50 {
                guard.latencies.pop_front();
            }
        }

        Ok(LocalTranslateData {
            ok: true,
            source_text: clean.to_string(),
            translated_text: translated,
            source_lang: explicit_source
                .unwrap_or_else(|| detect_source_lang(clean))
                .to_string(),
            target_lang: target_lang.to_string(),
            route: "local_v3".to_string(),
            latency_ms,
            p_cloud: 0.0,
            fallback_used: false,
            protected_entities: if preserve_entities {
                extract_protected_entities(clean)
            } else {
                Vec::new()
            },
        })
    }

    pub async fn bench(&self) -> Result<LocalEngineStatus, String> {
        if !self.is_server_healthy(750).await {
            self.start().await?;
        }
        let samples = [
            ("need 4 hv rockets at M14", "zh-CN"),
            ("doorcampers outside with db", "zh-CN"),
            ("领地柜维护费只剩2小时", "en"),
        ];
        let opts = TranslateOptions::default();
        for (text, lang) in samples {
            self.translate_local(text, lang, &opts)
                .await
                .map_err(|(_, code)| format!("本地引擎测速失败 ({code})"))?;
        }
        Ok(self.get_status().await)
    }

    /// 一键自动配置本地运行环境（目录初始化 + 自动下载解压 llama-server.exe 及依赖 DLL）
    pub fn start_env_setup(&self, gateway_url: Option<String>) -> EnvSetupProgress {
        {
            let mut guard = self.inner.lock_unpoison();
            if guard.env_setup_running {
                return guard.env_setup.clone();
            }
            guard.env_setup_running = true;
            guard.env_setup = EnvSetupProgress {
                stage: "checking".to_string(),
                percent: 5,
                downloaded_bytes: 0,
                total_bytes: 0,
                speed_bps: 0,
                detail: "正在检查运行目录与推理引擎环境…".to_string(),
                error: None,
                engine_path: None,
                release_tag: None,
            };
        }

        let mgr = self.clone();
        tokio::spawn(async move {
            mgr.run_env_setup(gateway_url).await;
            let mut guard = mgr.inner.lock_unpoison();
            guard.env_setup_running = false;
        });

        self.get_env_setup_progress()
    }

    async fn run_env_setup(&self, gateway_url: Option<String>) {
        if self.is_server_healthy(500).await || self.inner.lock_unpoison().child.is_some() {
            let _ = self.stop().await;
        }

        let engines_dir = self.data_dir.join("engines");
        let _ = fs::create_dir_all(&engines_dir);
        let _ = fs::create_dir_all(&self.models_dir);

        if let Some(existing) = find_llama_server(&self.data_dir) {
            self.update_env_setup(|p| {
                p.stage = "ready".to_string();
                p.percent = 100;
                p.speed_bps = 0;
                p.detail = format!("已检测到本地推理引擎：{existing}");
                p.error = None;
                p.engine_path = Some(existing);
            });
            return;
        }

        let gw_base = gateway_url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(DEFAULT_GATEWAY_URL)
            .trim_end_matches('/')
            .to_string();

        let res: Result<(String, String), String> = async {
            self.update_env_setup(|p| {
                p.stage = "checking".to_string();
                p.percent = 10;
                p.detail = "正在检索台湾网关加速镜像与最新 llama.cpp 发行版…".to_string();
            });

            let prefer_vulkan = Path::new(r"C:\Windows\System32\vulkan-1.dll").is_file();

            // 优先探测网关 manifest 中的自托管 engines 资产，命中即可完全免 GitHub 下载
            let mut chosen_asset: Option<(String, String, String, u64)> = None;
            let manifest_url = format!("{gw_base}/v1/models/manifest");
            if let Ok(m_res) = self.http.get(&manifest_url).timeout(Duration::from_secs(5)).send().await {
                if m_res.status().is_success() {
                    if let Ok(m_json) = m_res.json::<serde_json::Value>().await {
                        if let Some(arr) = m_json.get("engines").and_then(|v| v.as_array()) {
                            let mut vk = None;
                            let mut cpu = None;
                            let mut fb = None;
                            for item in arr {
                                let url = item["url"].as_str().unwrap_or("").trim();
                                let filename = item["filename"].as_str().unwrap_or("llama-win-x64.zip").trim();
                                if url.is_empty() {
                                    continue;
                                }
                                let resolved_url = if url.starts_with('/') {
                                    format!("{gw_base}{url}")
                                } else {
                                    url.to_string()
                                };
                                let tag = item["tag"].as_str().unwrap_or("gateway").to_string();
                                let bytes = item["bytes"].as_u64().unwrap_or(0);
                                let variant = item["variant"].as_str().unwrap_or("").to_ascii_lowercase();
                                let tuple = (tag, filename.to_string(), resolved_url, bytes);
                                if variant == "vulkan" || filename.to_ascii_lowercase().contains("vulkan") {
                                    vk = Some(tuple);
                                } else if variant == "cpu" || filename.to_ascii_lowercase().contains("cpu") {
                                    cpu = Some(tuple);
                                } else if fb.is_none() {
                                    fb = Some(tuple);
                                }
                            }
                            chosen_asset = if prefer_vulkan { vk.or(cpu).or(fb) } else { cpu.or(vk).or(fb) };
                        }
                    }
                }
            }

            let (tag, asset_name, asset_url, expected_bytes) = if let Some(hit) = chosen_asset {
                hit
            } else {
                let rel_res = self
                    .http
                    .get("https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=8")
                    .timeout(Duration::from_secs(12))
                    .header("Accept", "application/vnd.github+json")
                    .send()
                    .await
                    .map_err(|e| format!("查询 llama.cpp 发行版本失败: {e}"))?;

                if !rel_res.status().is_success() {
                    return Err(format!(
                        "获取 llama.cpp 发行列表失败 (HTTP {})",
                        rel_res.status().as_u16()
                    ));
                }
                let releases: serde_json::Value = rel_res
                    .json()
                    .await
                    .map_err(|e| format!("解析 llama.cpp 发行信息失败: {e}"))?;

                select_llama_release_asset(&releases, prefer_vulkan)
                    .ok_or_else(|| "未在近期发行版本中找到匹配的 Windows x64 推理引擎包".to_string())?
            };

            self.update_env_setup(|p| {
                p.stage = "downloading".to_string();
                p.percent = 15;
                p.total_bytes = expected_bytes;
                p.release_tag = Some(tag.clone());
                p.detail = format!("正在下载 {asset_name} ({tag})…");
            });

            let zip_part = engines_dir.join("llama-setup.zip.part");
            let zip_path = engines_dir.join("llama-setup.zip");
            let dl_res = tokio::time::timeout(
                Duration::from_secs(30),
                self.http.get(&asset_url).send(),
            )
            .await
            .map_err(|_| "连接推理引擎下载地址超时".to_string())?
            .map_err(|e| format!("下载推理引擎包失败: {e}"))?;
            if !dl_res.status().is_success() {
                return Err(format!(
                    "下载推理引擎包失败 (HTTP {})",
                    dl_res.status().as_u16()
                ));
            }
            let total_bytes = dl_res.content_length().unwrap_or(expected_bytes);

            {
                let file = File::create(&zip_part)
                    .map_err(|e| format!("创建临时引擎压缩包失败: {e}"))?;
                let mut writer = BufWriter::with_capacity(256 * 1024, file);
                let mut stream = dl_res.bytes_stream();
                let mut downloaded = 0u64;
                let mut window_bytes = 0u64;
                let mut last_tick = Instant::now();

                while let Some(chunk_res) = tokio::time::timeout(Duration::from_secs(30), stream.next())
                    .await
                    .map_err(|_| "下载引擎数据流超时 (30s)".to_string())?
                {
                    let chunk = chunk_res.map_err(|e| format!("下载引擎数据流失败: {e}"))?;
                    writer
                        .write_all(&chunk)
                        .map_err(|e| format!("写入临时引擎压缩包失败: {e}"))?;
                    downloaded += chunk.len() as u64;
                    window_bytes += chunk.len() as u64;

                    let elapsed = last_tick.elapsed();
                    if elapsed >= Duration::from_millis(180) {
                        let speed_bps = ((window_bytes as f64 * 1000.0)
                            / elapsed.as_millis().max(1) as f64)
                            .round() as u64;
                        window_bytes = 0;
                        last_tick = Instant::now();
                        let pct = if total_bytes > 0 {
                            (15.0 + (downloaded as f64 / total_bytes as f64) * 70.0)
                                .round()
                                .min(85.0) as u8
                        } else {
                            45
                        };
                        self.update_env_setup(|p| {
                            p.stage = "downloading".to_string();
                            p.percent = pct;
                            p.downloaded_bytes = downloaded;
                            p.total_bytes = total_bytes;
                            p.speed_bps = speed_bps;
                            p.detail = format!(
                                "正在下载 {asset_name} ({:.1} / {:.1} MB)…",
                                downloaded as f64 / 1_048_576.0,
                                total_bytes.max(1) as f64 / 1_048_576.0
                            );
                        });
                    }
                }
                writer
                    .flush()
                    .map_err(|e| format!("刷新引擎压缩包缓冲区失败: {e}"))?;
            }

            if zip_path.exists() {
                let _ = fs::remove_file(&zip_path);
            }
            fs::rename(&zip_part, &zip_path)
                .map_err(|e| format!("整理引擎压缩包失败: {e}"))?;

            self.update_env_setup(|p| {
                p.stage = "extracting".to_string();
                p.percent = 90;
                p.speed_bps = 0;
                p.detail = format!("正在解压 {asset_name} 到 engines 目录…");
            });

            let zp = zip_path.clone();
            let ed = engines_dir.clone();
            let dd = self.data_dir.clone();
            let final_path = tokio::task::spawn_blocking(move || extract_llama_archive(&zp, &ed, &dd))
                .await
                .map_err(|e| format!("解压任务异常: {e}"))??;

            Ok((final_path, tag))
        }
        .await;

        match res {
            Ok((engine_path, tag)) => {
                self.update_env_setup(|p| {
                    p.stage = "ready".to_string();
                    p.percent = 100;
                    p.speed_bps = 0;
                    p.detail = format!("环境配置完成！已就绪 {tag} 推理引擎");
                    p.error = None;
                    p.engine_path = Some(engine_path);
                    p.release_tag = Some(tag);
                });
            }
            Err(err) => {
                self.update_env_setup(|p| {
                    p.stage = "error".to_string();
                    p.speed_bps = 0;
                    p.detail = err.clone();
                    p.error = Some(err);
                });
            }
        }
    }
}

fn collect_engine_paths(dir: &Path, exe_name: &str, libs: &mut Vec<(PathBuf, String)>, exes: &mut Vec<(PathBuf, String)>) -> Result<(), String> {
    let entries = fs::read_dir(dir).map_err(|e| format!("扫描解压目录失败: {e}"))?;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            collect_engine_paths(&path, exe_name, libs, exes)?;
            continue;
        }
        let Some(fname) = path.file_name().and_then(|s| s.to_str()).map(|s| s.to_string()) else {
            continue;
        };
        let lower = fname.to_ascii_lowercase();
        if lower == exe_name {
            exes.push((path, fname));
        } else if lower.ends_with(".dll") || lower.ends_with(".so") || lower.ends_with(".dylib") {
            libs.push((path, fname));
        }
    }
    Ok(())
}

fn collect_engine_binaries(dir: &Path, dest_dir: &Path) -> Result<bool, String> {
    let exe_name = if cfg!(windows) {
        "llama-server.exe"
    } else {
        "llama-server"
    };
    let mut libs = Vec::new();
    let mut exes = Vec::new();
    collect_engine_paths(dir, exe_name, &mut libs, &mut exes)?;

    // 先复制动态库依赖（.dll/.so/.dylib），最后复制主程序，避免半完整状态被探测为可用
    for (src, fname) in libs {
        let dst = dest_dir.join(&fname);
        fs::copy(&src, &dst).map_err(|e| format!("复制引擎文件 {fname} 失败: {e}"))?;
    }
    let mut found_exe = false;
    for (src, fname) in exes {
        let dst = dest_dir.join(&fname);
        fs::copy(&src, &dst).map_err(|e| format!("复制引擎文件 {fname} 失败: {e}"))?;
        found_exe = true;
    }
    Ok(found_exe)
}

fn extract_llama_archive(zip_path: &Path, engines_dir: &Path, data_dir: &Path) -> Result<String, String> {
    let tmp_dir = engines_dir.join("_extract_tmp");
    if tmp_dir.exists() {
        let _ = fs::remove_dir_all(&tmp_dir);
    }
    fs::create_dir_all(&tmp_dir).map_err(|e| format!("创建临时解压目录失败: {e}"))?;

    let mut tar_cmd = Command::new("tar");
    tar_cmd
        .arg("-xf")
        .arg(zip_path)
        .arg("-C")
        .arg(&tmp_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    tar_cmd.creation_flags(CREATE_NO_WINDOW);

    let tar_ok = tar_cmd.status().is_ok_and(|st| st.success());
    if !tar_ok {
        #[cfg(windows)]
        {
            let zp = zip_path.to_string_lossy().replace('\'', "''");
            let td = tmp_dir.to_string_lossy().replace('\'', "''");
            let script = format!(
                "Expand-Archive -LiteralPath '{zp}' -DestinationPath '{td}' -Force"
            );
            let mut ps = Command::new("powershell");
            ps.args(["-NoProfile", "-NonInteractive", "-Command", &script])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .creation_flags(CREATE_NO_WINDOW);
            if !ps.status().is_ok_and(|st| st.success()) {
                let _ = fs::remove_dir_all(&tmp_dir);
                return Err("解压 llama.cpp 压缩包失败".to_string());
            }
        }
        #[cfg(not(windows))]
        {
            let _ = fs::remove_dir_all(&tmp_dir);
            return Err("解压 llama.cpp 压缩包失败".to_string());
        }
    }

    let found_exe = collect_engine_binaries(&tmp_dir, engines_dir)?;
    let _ = fs::remove_dir_all(&tmp_dir);
    let _ = fs::remove_file(zip_path);

    if !found_exe {
        return Err("压缩包中未找到 llama-server.exe".to_string());
    }
    find_llama_server(data_dir).ok_or_else(|| "引擎已复制但探测不到可执行文件".to_string())
}

#[cfg(test)]
mod tests {
    use super::select_llama_release_asset;

    #[test]
    fn select_llama_release_asset_skips_empty_and_prefers_target_variant() {
        let releases = serde_json::json!([
            { "tag_name": "b99999", "assets": [] },
            {
                "tag_name": "b12918",
                "assets": [
                    {
                        "name": "cudart-llama-bin-win-cuda-12.4-x64.zip",
                        "browser_download_url": "https://example.com/cudart.zip",
                        "size": 300
                    },
                    {
                        "name": "llama-b12918-bin-win-cpu-x64.zip",
                        "browser_download_url": "https://example.com/cpu.zip",
                        "size": 24
                    },
                    {
                        "name": "llama-b12918-bin-win-vulkan-x64.zip",
                        "browser_download_url": "https://example.com/vulkan.zip",
                        "size": 45
                    }
                ]
            }
        ]);

        let (tag_vk, name_vk, url_vk, _) = select_llama_release_asset(&releases, true).unwrap();
        assert_eq!(tag_vk, "b12918");
        assert_eq!(name_vk, "llama-b12918-bin-win-vulkan-x64.zip");
        assert_eq!(url_vk, "https://example.com/vulkan.zip");

        let (tag_cpu, name_cpu, url_cpu, _) = select_llama_release_asset(&releases, false).unwrap();
        assert_eq!(tag_cpu, "b12918");
        assert_eq!(name_cpu, "llama-b12918-bin-win-cpu-x64.zip");
        assert_eq!(url_cpu, "https://example.com/cpu.zip");
    }

    #[tokio::test]
    async fn compute_mode_persists_and_reports_idle_when_stopped() {
        let tmp = std::env::temp_dir().join(format!(
            "sbx-engine-prefs-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis()
        ));
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let closed_port = listener.local_addr().unwrap().port();
        drop(listener);
        let client = reqwest::Client::new();
        let mgr = super::LocalEngineManager::with_data_dir_and_port(client.clone(), tmp.clone(), closed_port);

        let init = mgr.get_status().await;
        assert_eq!(init.compute_mode, "gpu");
        assert_eq!(init.active_device, "idle");

        let cpu_st = mgr.set_compute_mode("cpu").await.unwrap();
        assert_eq!(cpu_st.compute_mode, "cpu");
        assert_eq!(cpu_st.active_device, "idle");
        assert!(tmp.join("engine-prefs.json").is_file());

        // 重建实例应从 engine-prefs.json 恢复 cpu 模式
        let mgr2 = super::LocalEngineManager::with_data_dir_and_port(client, tmp.clone(), closed_port);
        let reloaded = mgr2.get_status().await;
        assert_eq!(reloaded.compute_mode, "cpu");
        assert_eq!(reloaded.active_device, "idle");

        let _ = std::fs::remove_dir_all(&tmp);
    }
}
