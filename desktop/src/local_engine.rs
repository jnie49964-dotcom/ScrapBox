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

fn is_placeholder_gateway_url(raw: &str) -> bool {
    let trimmed = raw.trim().to_ascii_lowercase();
    if trimmed.is_empty() {
        return true;
    }
    if let Ok(parsed) = url::Url::parse(&trimmed) {
        if let Some(host) = parsed.host_str() {
            return host == "api.scrapbox.example.com" || host.ends_with(".example.com");
        }
    }
    trimmed.contains("api.scrapbox.example.com") || trimmed.contains(".example.com")
}
pub const DEFAULT_MODEL_FILENAME: &str = "scrapbox-mt-v6-half-28l-1_59g-iq4_xs.gguf";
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
    pub active_model_id: String,
    pub model_family: String,
    pub installed_models: Vec<String>,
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
    pub idle_unload_minutes: u32,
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

#[derive(Debug, Clone, Deserialize, Serialize)]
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
    #[serde(default)]
    pub protected_players: Option<Vec<String>>,
    #[serde(default)]
    pub context: Option<Vec<String>>,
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

#[derive(Debug, Clone, Deserialize)]
struct ManifestModel {
    id: Option<String>,
    filename: Option<String>,
    url: Option<String>,
    mirrors: Option<Vec<String>>,
    bytes: Option<u64>,
    sha256: Option<String>,
}

fn lang_label(code: &str) -> &str {
    match code {
        "zh-CN" | "zh" => "Simplified Chinese",
        "en" => "English",
        "ru" => "Russian",
        "ja" => "Japanese",
        "ko" => "Korean",
        other => other,
    }
}

/// 清洗 1.8B 小模型偶发输出的 `Text:` / `Translation:` / `译:` 等噪声标签与外层引号
pub fn sanitize_local_translation(raw: &str) -> String {
    let mut s = raw
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or("")
        .to_string();

    loop {
        let before = s.clone();
        s = s
            .trim()
            .trim_matches(|c| matches!(c, '"' | '\'' | '`' | '「' | '『' | '」' | '』'))
            .trim()
            .to_string();
        let lower = s.to_ascii_lowercase();
        const PREFIXES: &[&str] = &[
            "target:",
            "target：",
            "source:",
            "source：",
            "text:",
            "text：",
            "translation:",
            "translation：",
            "translated:",
            "translated：",
            "output:",
            "output：",
            "result:",
            "result：",
            "english:",
            "english：",
            "chinese:",
            "chinese：",
            "译文:",
            "译文：",
            "翻译:",
            "翻译：",
            "译:",
            "译：",
        ];
        for p in PREFIXES {
            if lower.starts_with(p) {
                s = s[p.len()..].trim().to_string();
                break;
            }
        }
        if s == before {
            break;
        }
    }
    s
}

/// 检测本机小模型是否出现“原样复读 / 中翻中 / 未翻译”异常
pub fn translation_looks_untranslated(source: &str, translated: &str, target_lang: &str) -> bool {
    let src = source.trim();
    let dst = translated.trim();
    if dst.is_empty() {
        return true;
    }
    let has_cjk = |s: &str| s.chars().any(|c| ('\u{4e00}'..='\u{9fff}').contains(&c));
    let has_cyrillic = |s: &str| s.chars().any(|c| ('\u{0400}'..='\u{04ff}').contains(&c));
    let has_ascii_alpha = |s: &str| s.chars().any(|c| c.is_ascii_alphabetic());

    match target_lang {
        "en" => {
            // 原文含中文而译文仍残留中文，说明模型未完成英译（如把中文复读回来）
            if has_cjk(src) && has_cjk(dst) {
                return true;
            }
            if has_cyrillic(src) && has_cyrillic(dst) {
                return true;
            }
            false
        }
        "zh-CN" | "zh" => {
            // 原文是外语（无中文）而译文完全没有中文（原样复读，或整句多词外语未被翻译）
            if !has_cjk(src) && !has_cjk(dst) && (has_ascii_alpha(src) || has_cyrillic(src)) {
                return dst.eq_ignore_ascii_case(src)
                    || has_cyrillic(dst)
                    || dst.split_whitespace().count() >= 2;
            }
            false
        }
        "ru" => {
            if !has_cyrillic(src) && !has_cyrillic(dst) && (has_cjk(src) || has_ascii_alpha(src)) {
                return dst.eq_ignore_ascii_case(src);
            }
            false
        }
        _ => false,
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

pub fn extract_protected_entities(text: &str) -> Vec<String> {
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

/// 剥离 HY-MT 占位符或常见微调输出噪声并兼容自定义术语、Prompt v3 与路由器
pub fn build_chat_system_prompt(
    target_lang: &str,
    source_lang: Option<&str>,
    opts: &TranslateOptions,
) -> String {
    build_local_system_prompt(target_lang, source_lang, opts)
}

#[derive(Debug, Deserialize)]
struct GlossaryFile {
    terms: Vec<RawGlossaryTerm>,
}

#[derive(Debug, Deserialize)]
struct RawGlossaryTerm {
    id: String,
    #[serde(default)]
    zh: String,
    #[serde(default)]
    en: String,
    #[serde(default)]
    ru: String,
    #[serde(default)]
    zh_aliases: Vec<String>,
    #[serde(default)]
    en_aliases: Vec<String>,
    #[serde(default)]
    ru_aliases: Vec<String>,
}

struct GlossaryTerm {
    id: String,
    zh: String,
    en: String,
    ru: String,
}

struct GlossaryIndexEntry {
    alias: String,
    alias_lower: String,
    is_cjk: bool,
    term_idx: usize,
}

struct CompiledGlossary {
    terms: Vec<GlossaryTerm>,
    zh_entries: Vec<GlossaryIndexEntry>,
    en_entries: Vec<GlossaryIndexEntry>,
    ru_entries: Vec<GlossaryIndexEntry>,
}

fn compiled_glossary() -> &'static CompiledGlossary {
    static GLOSSARY: OnceLock<CompiledGlossary> = OnceLock::new();
    GLOSSARY.get_or_init(|| {
        let raw_json = include_str!("../data/rust_glossary.json");
        let parsed: GlossaryFile =
            serde_json::from_str(raw_json).unwrap_or(GlossaryFile { terms: Vec::new() });
        let mut terms = Vec::with_capacity(parsed.terms.len());
        let mut zh_entries = Vec::new();
        let mut en_entries = Vec::new();
        let mut ru_entries = Vec::new();

        for item in parsed.terms {
            let term_idx = terms.len();
            let zh = item.zh.trim().to_string();
            let en = item.en.trim().to_string();
            let ru = item.ru.trim().to_string();

            let push_aliases =
                |canon: &str, aliases: &[String], out: &mut Vec<GlossaryIndexEntry>, is_zh: bool| {
                    let mut seen = Vec::new();
                    for raw in std::iter::once(canon).chain(aliases.iter().map(|s| s.as_str())) {
                        let a = raw.trim();
                        if a.is_empty() {
                            continue;
                        }
                        if a.chars().count() < 2 {
                            continue;
                        }
                        let lower = a.to_lowercase();
                        if seen.contains(&lower) {
                            continue;
                        }
                        seen.push(lower.clone());
                        out.push(GlossaryIndexEntry {
                            alias: a.to_string(),
                            alias_lower: lower,
                            is_cjk: is_zh,
                            term_idx,
                        });
                    }
                };

            push_aliases(&zh, &item.zh_aliases, &mut zh_entries, true);
            push_aliases(&en, &item.en_aliases, &mut en_entries, false);
            push_aliases(&ru, &item.ru_aliases, &mut ru_entries, false);

            terms.push(GlossaryTerm {
                id: item.id,
                zh,
                en,
                ru,
            });
        }

        let sort_desc = |v: &mut Vec<GlossaryIndexEntry>| {
            v.sort_by_key(|a| std::cmp::Reverse(a.alias.chars().count()));
        };
        sort_desc(&mut zh_entries);
        sort_desc(&mut en_entries);
        sort_desc(&mut ru_entries);

        CompiledGlossary {
            terms,
            zh_entries,
            en_entries,
            ru_entries,
        }
    })
}

fn normalize_short_lang(lang: &str) -> &'static str {
    match lang.trim() {
        "zh" | "zh-CN" | "ZH" => "zh",
        "en" | "EN" => "en",
        "ru" | "RU" => "ru",
        "ja" | "JA" => "ja",
        "ko" | "KO" => "ko",
        _ => "auto",
    }
}

fn is_word_char_for_match(ch: char) -> bool {
    ch.is_ascii_alphanumeric() || ('\u{0400}'..='\u{04ff}').contains(&ch)
}

fn find_non_cjk_span(haystack_lower: &str, needle_lower: &str) -> Option<(usize, usize)> {
    let mut offset = 0usize;
    while let Some(pos) = haystack_lower[offset..].find(needle_lower) {
        let start = offset + pos;
        let end = start + needle_lower.len();
        let prev_ok = haystack_lower[..start]
            .chars()
            .next_back()
            .is_none_or(|c| !is_word_char_for_match(c));
        let next_ok = haystack_lower[end..]
            .chars()
            .next()
            .is_none_or(|c| !is_word_char_for_match(c));
        if prev_ok && next_ok {
            return Some((start, end));
        }
        let step = haystack_lower[start..]
            .chars()
            .next()
            .map_or(1, char::len_utf8);
        offset = start + step;
    }
    None
}

/// 确定性匹配 Rust 三语术语与用户自定义词表（最长匹配优先、防重叠）
pub fn match_rust_glossary(
    text: &str,
    src_lang: &str,
    tgt_lang: &str,
    custom_glossary: Option<&[GlossaryEntry]>,
    rust_slang: bool,
    max_hits: usize,
) -> Vec<(String, String)> {
    let clean = text.trim();
    if clean.is_empty() || max_hits == 0 {
        return Vec::new();
    }
    let src_short = normalize_short_lang(src_lang);
    let tgt_short = normalize_short_lang(tgt_lang);
    if src_short == tgt_short {
        return Vec::new();
    }

    let mut hits: Vec<(String, String)> = Vec::new();
    let mut used_spans: Vec<(usize, usize)> = Vec::new();
    let lower_text = clean.to_lowercase();

    // 1. 优先匹配用户自定义术语表
    if let Some(custom) = custom_glossary {
        for entry in custom {
            let src = entry.src.as_deref().unwrap_or("").trim();
            let dst = entry.dst.as_deref().unwrap_or("").trim();
            if src.is_empty() || dst.is_empty() {
                continue;
            }
            let src_low = src.to_lowercase();
            let span = if src_low.is_ascii() {
                find_non_cjk_span(&lower_text, &src_low)
            } else {
                lower_text.find(&src_low).map(|p| (p, p + src_low.len()))
            };
            if let Some((s0, s1)) = span {
                if !used_spans.iter().any(|&(u0, u1)| !(s1 <= u0 || s0 >= u1)) {
                    used_spans.push((s0, s1));
                    hits.push((src.to_string(), dst.to_string()));
                    if hits.len() >= max_hits {
                        return hits;
                    }
                }
            }
        }
    }

    if !rust_slang || !matches!(tgt_short, "zh" | "en" | "ru") {
        return hits;
    }

    let glossary = compiled_glossary();
    let entries = match src_short {
        "zh" => &glossary.zh_entries,
        "en" => &glossary.en_entries,
        "ru" => &glossary.ru_entries,
        _ => return hits,
    };

    let mut seen_ids: Vec<&str> = Vec::new();
    for entry in entries {
        let term = &glossary.terms[entry.term_idx];
        if seen_ids.contains(&term.id.as_str()) {
            continue;
        }
        let tgt_val = match tgt_short {
            "zh" => term.zh.as_str(),
            "en" => term.en.as_str(),
            "ru" => term.ru.as_str(),
            _ => "",
        };
        if tgt_val.is_empty() || entry.alias_lower == tgt_val.to_lowercase() {
            continue;
        }

        let span = if entry.is_cjk {
            lower_text
                .find(&entry.alias_lower)
                .map(|p| (p, p + entry.alias_lower.len()))
        } else {
            find_non_cjk_span(&lower_text, &entry.alias_lower)
        };
        let Some((s0, s1)) = span else {
            continue;
        };
        if used_spans.iter().any(|&(u0, u1)| !(s1 <= u0 || s0 >= u1)) {
            continue;
        }

        used_spans.push((s0, s1));
        seen_ids.push(term.id.as_str());
        hits.push((entry.alias.clone(), tgt_val.to_string()));
        if hits.len() >= max_hits {
            break;
        }
    }

    hits
}

/// 压缩连续重复字符（拉丁/西里尔 ≥4 -> 2）与重复标点（≥4 -> 3），抑制 1.8B 尾部复读诱因
pub fn compress_repeats(text: &str) -> String {
    let single_line: String = text
        .replace(['\r', '\n'], " ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let mut out = String::with_capacity(single_line.len());
    let mut prev_char: Option<char> = None;
    let mut run_len = 0usize;

    for ch in single_line.chars() {
        if Some(ch) == prev_char {
            run_len += 1;
            let is_alpha_repeat = ch.is_ascii_alphabetic() || ('\u{0400}'..='\u{04ff}').contains(&ch);
            let is_punct_repeat = matches!(ch, '!' | '！' | '?' | '？' | '.' | '。' | '…' | '~');
            if is_alpha_repeat && run_len > 2 {
                continue;
            }
            if is_punct_repeat && run_len > 3 {
                continue;
            }
        } else {
            prev_char = Some(ch);
            run_len = 1;
        }
        out.push(ch);
    }
    out.trim().to_string()
}

/// 估算输入噪声分 [0.0, 1.0]，复刻训练/评测一致特征，供混合路由器打分
pub fn compute_noise_score(body: &str) -> f64 {
    let s = body.trim();
    if s.is_empty() {
        return 1.0;
    }
    let non_ws: Vec<char> = s.chars().filter(|c| !c.is_whitespace()).collect();
    if non_ws.is_empty() {
        return 1.0;
    }
    let valid_count = non_ws
        .iter()
        .filter(|&&c| {
            c.is_ascii_alphanumeric()
                || ('\u{4e00}'..='\u{9fff}').contains(&c)
                || ('\u{0400}'..='\u{04ff}').contains(&c)
                || matches!(
                    c,
                    '.' | ',' | '!' | '?' | ';' | ':' | '\'' | '"' | '(' | ')' | '-' | '/' | '@'
                        | '#' | '$' | '%' | '&' | '*' | '+' | '？' | '！' | '，' | '。' | '、'
                        | '：' | '；' | '（' | '）'
                )
        })
        .count();
    let foreign_ratio = 1.0 - (valid_count as f64 / non_ws.len() as f64);

    let mut score = 0.0f64;
    if foreign_ratio > 0.15 {
        score += (foreign_ratio * 2.0).min(0.7);
    }
    if s.chars().any(|c| {
        matches!(
            c,
            'à' | 'á' | 'â' | 'ã' | 'ä' | 'å' | 'ç' | 'è' | 'é' | 'ê' | 'ë' | 'ì' | 'í' | 'î'
                | 'ï' | 'ñ' | 'ò' | 'ó' | 'ô' | 'õ' | 'ö' | 'ù' | 'ú' | 'û' | 'ü' | 'ý' | 'ÿ'
                | 'č' | 'ď' | 'ě' | 'ň' | 'ř' | 'š' | 'ť' | 'ů' | 'ž' | '¨'
        )
    }) {
        score += 0.45;
    }

    if (4..=12).contains(&s.len()) && s.chars().all(|c| c.is_ascii_alphabetic()) {
        let vowels = s
            .chars()
            .filter(|c| matches!(c.to_ascii_lowercase(), 'a' | 'e' | 'i' | 'o' | 'u' | 'y'))
            .count();
        let chars: Vec<char> = s.chars().collect();
        let case_switches = chars
            .windows(2)
            .filter(|w| w[0].is_ascii_lowercase() != w[1].is_ascii_lowercase())
            .count();
        if case_switches >= 2 || vowels == 0 {
            score += 0.65;
        }
    }

    ((score.min(1.0) * 1000.0).round()) / 1000.0
}

/// 清洗最近对话上下文（最多取最近 2 条，过滤空串并压平换行）
fn sanitize_recent_context(context: &[String]) -> Vec<String> {
    let cleaned: Vec<String> = context
        .iter()
        .rev()
        .map(|line| {
            line.replace(['\r', '\n'], " ")
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ")
                .chars()
                .take(80)
                .collect::<String>()
        })
        .filter(|s| !s.is_empty())
        .take(2)
        .collect();
    cleaned.into_iter().rev().collect()
}

/// 构造与 HY-MT1.5 v3 SFT/DPO 训练完全一致的 Prompt v3（Prefix Cache 100% 命中）
pub fn format_hymt_prompt_v3(
    tgt_lang: &str,
    source_text: &str,
    glossary_hits: &[(String, String)],
    protected_players: &[String],
    context: &[String],
) -> String {
    let tgt_name = match normalize_short_lang(tgt_lang) {
        "zh" => "中文",
        "en" => "英语",
        "ru" => "俄语",
        _ => "英语",
    };
    let mut lines = vec![format!(
        "译为{tgt_name}，只输出译文，保留人名/坐标/数字/否定："
    )];
    if !glossary_hits.is_empty() {
        let terms_str = glossary_hits
            .iter()
            .take(4)
            .map(|(k, v)| format!("{}->{}", k.replace(['\r', '\n'], " ").trim(), v.replace(['\r', '\n'], " ").trim()))
            .collect::<Vec<_>>()
            .join("; ");
        if !terms_str.is_empty() {
            lines.push(format!("[术语] {terms_str}"));
        }
    }
    let clean_players: Vec<String> = protected_players
        .iter()
        .map(|p| p.replace(['\r', '\n'], " ").trim().to_string())
        .filter(|p| !p.is_empty())
        .take(6)
        .collect();
    if !clean_players.is_empty() {
        lines.push(format!("[原样] {}", clean_players.join(", ")));
    }
    let recent_ctx = sanitize_recent_context(context);
    if !recent_ctx.is_empty() {
        lines.push(format!("[上文] {}", recent_ctx.join(" | ")));
    }
    lines.push(format!(
        "[原文] {}",
        source_text.replace(['\r', '\n'], " ").trim()
    ));
    format!(
        "<｜hy_begin▁of▁sentence｜><｜hy_User｜>{}<｜hy_Assistant｜>",
        lines.join("\n")
    )
}

fn contains_negation(text: &str) -> bool {
    static NEG_RE: OnceLock<Regex> = OnceLock::new();
    let re = NEG_RE.get_or_init(|| {
        Regex::new(
            r"(?i)\b(?:no1|no\s*one|nobody|dont|don't|do\s+not|stop|never|cant|can't|not|no\s+need|no\s+more)\b|别|不要|别去|别再|没人|千万别|先别|不用|不能|没",
        )
        .unwrap()
    });
    if re.is_match(text) {
        return true;
    }
    let low = text.to_lowercase();
    low.split(|c: char| !c.is_alphanumeric() && !('\u{0400}'..='\u{04ff}').contains(&c))
        .any(|w| matches!(w, "не" | "нельзя" | "хватит" | "никто" | "никому"))
}

/// 基于 `router_weights_v3.json` 8 维零泄漏逻辑回归计算云端精译概率 `p_cloud`
pub fn compute_router_p_cloud(
    source_text: &str,
    translated_text: &str,
    src_short: &str,
    target_lang: &str,
    min_logprob: f64,
    mean_logprob: f64,
    protected_players: &[String],
) -> f64 {
    let untranslated = translation_looks_untranslated(source_text, translated_text, target_lang);
    let guard_fail = if untranslated { 1.0 } else { 0.0 };

    let src_len = source_text.chars().count().max(1) as f64;
    let dst_len = translated_text.chars().count().max(1) as f64;
    let len_ratio_dev = (dst_len / src_len).ln().abs().min(3.0);
    let noise_score = compute_noise_score(source_text);
    let has_neg = if contains_negation(source_text) {
        1.0
    } else {
        0.0
    };
    let dst_lower = translated_text.to_lowercase();
    let name_missing = if protected_players
        .iter()
        .any(|p| !p.is_empty() && !dst_lower.contains(&p.to_lowercase()))
    {
        1.0
    } else {
        0.0
    };
    let is_ru_src = if src_short == "ru" { 1.0 } else { 0.0 };

    const MEAN: [f64; 8] = [
        0.02398, -0.91473, -0.26755, 0.69322, 0.02298, 0.0708, 0.06993, 0.00039,
    ];
    const STD: [f64; 8] = [
        0.15301, 0.73073, 0.22422, 0.48405, 0.09544, 0.2565, 0.25504, 0.01963,
    ];
    const WEIGHTS: [f64; 8] = [
        1.45374, -0.57742, -1.14034, -0.06398, 0.36951, -0.00487, 0.22392, 0.07684,
    ];
    const BIAS: f64 = -1.53617;

    let feats = [
        guard_fail,
        min_logprob,
        mean_logprob,
        len_ratio_dev,
        noise_score,
        has_neg,
        name_missing,
        is_ru_src,
    ];
    let mut z = BIAS;
    for i in 0..8 {
        z += ((feats[i] - MEAN[i]) / STD[i]) * WEIGHTS[i];
    }
    let mut p = 1.0 / (1.0 + (-z).exp());
    if untranslated {
        p = p.max(0.95);
    }
    ((p.clamp(0.0, 1.0) * 1000.0).round()) / 1000.0
}

fn extract_completion_logprobs(parsed: &serde_json::Value) -> (f64, f64) {
    let Some(arr) = parsed["completion_probabilities"].as_array() else {
        return (-0.91473, -0.26755);
    };
    let mut vals = Vec::with_capacity(arr.len());
    for item in arr {
        let lp = item["probs"][0]["logprob"]
            .as_f64()
            .or_else(|| item["top_logprobs"][0]["logprob"].as_f64())
            .or_else(|| item["logprob"].as_f64());
        if let Some(v) = lp.filter(|x| x.is_finite()) {
            vals.push(v);
        }
    }
    if vals.is_empty() {
        return (-0.91473, -0.26755);
    }
    let min_lp = vals.iter().copied().fold(f64::INFINITY, f64::min);
    let mean_lp = vals.iter().sum::<f64>() / (vals.len() as f64);
    (min_lp, mean_lp)
}

fn build_local_system_prompt(
    target_lang: &str,
    source_lang: Option<&str>,
    opts: &TranslateOptions,
) -> String {
    let target_name = lang_label(target_lang);
    let sp = style_prompt(opts.style.as_deref());
    let rust_slang = opts.rust_slang.unwrap_or(true);
    let preserve_entities = opts.preserve_entities.unwrap_or(true);
    let concise = opts.concise.unwrap_or(true);

    let header = if let Some(src) = source_lang {
        format!(
            "Translate the user's message from {} into natural, concise {target_name} for Rust game chat.",
            lang_label(src)
        )
    } else {
        format!("Translate the user's message into natural, concise {target_name} for Rust game chat.")
    };

    let mut lines = vec![
        header,
        sp.to_string(),
        format!(
            "Output ONLY the {target_name} translation. Never repeat the source text, never add labels like 'Text:' or quotes."
        ),
        "If the user's input is pure symbols, emoji shortcodes, numbers, or unreadable noise, return it unchanged and NEVER copy or invent text from recent context.".to_string(),
    ];
    if concise {
        lines.push("Keep it to one short clean line.".to_string());
    }
    if preserve_entities {
        lines.push("Keep coordinates (M14), numbers, URLs, brand names, and player names unchanged.".to_string());
        if let Some(players) = &opts.protected_players {
            let clean_players: Vec<String> = players
                .iter()
                .map(|p| p.replace(['\r', '\n'], " ").trim().to_string())
                .filter(|p| !p.is_empty())
                .take(8)
                .collect();
            if !clean_players.is_empty() {
                lines.push(format!(
                    "Keep active teammate names verbatim: {}.",
                    clean_players.join(", ")
                ));
            }
        }
    }
    if rust_slang {
        lines.push(
            "Use proper Rust terms (raid=抄家, TC=领地柜, Dome=大铁球, Arctic=极地, Ferry Terminal=轮渡码头, Abandoned Military Base=废弃军事基地, Giant Excavator=巨挖, compound=大墙外院(never 前哨站), Outpost=前哨站, foundy wipe=连地基拆平(never 擦图/清档), bed=床(120s CD, never 睡袋), bag=睡袋, F1/imma f1=按F1自杀回城(not grenade), incendiary=燃烧火箭弹, hemp=亚麻, dc=Discord, depo=存物资, HV=高速火箭, FOB=前线基地, Airfield=机场, Launch Site=发射场, Mil Tunnels=军事隧道, Large Oil=大油井, Small Oil=小油井, Cargo=货船, Bandit=强盗营地, Missile Silo=导弹井).".to_string(),
        );
        lines.push(
            "Common player typos: whit=with, halfd=half, juest=just, alied=allied, builidng=building, unkeep=upkeep, attasck/atack=attack heli.".to_string(),
        );
    }
    if let Some(ctx_list) = &opts.context {
        let recent_ctx = sanitize_recent_context(ctx_list);
        if !recent_ctx.is_empty() {
            lines.push(format!(
                "Read-only recent chat context (ONLY for disambiguation; NEVER copy, translate, or repeat anything from it): {}",
                recent_ctx.join(" | ")
            ));
        }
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
#[cfg_attr(not(windows), allow(dead_code))]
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

fn default_model_filename() -> String {
    DEFAULT_MODEL_FILENAME.to_string()
}

fn normalize_compute_mode(raw: &str) -> String {
    match raw.trim().to_ascii_lowercase().as_str() {
        "cpu" => "cpu".to_string(),
        "balanced" | "half" | "ngl16" => "balanced".to_string(),
        "igpu" | "integrated" => "igpu".to_string(),
        _ => "gpu".to_string(),
    }
}

pub fn is_translategemma_model(filename: &str) -> bool {
    let low = filename.to_ascii_lowercase();
    low.contains("tg4b")
        || low.contains("translategemma")
        || low.contains("gemma")
        || low.contains("-v5-")
        || low.contains("-v6-")
}

pub fn is_v6_model(filename: &str) -> bool {
    filename.to_ascii_lowercase().contains("-v6-")
}

/// 剥离 Rust 聊天富文本颜色前缀（如 `c:9258e279|...`），译后再原样拼回以保证 100% 零损坏
pub fn strip_rust_color_prefix(text: &str) -> (&str, &str) {
    static COLOR_RE: OnceLock<Regex> = OnceLock::new();
    let re = COLOR_RE.get_or_init(|| Regex::new(r"(?i)^c:[0-9a-f]{6,12}\|").unwrap());
    if let Some(m) = re.find(text) {
        (&text[..m.end()], text[m.end()..].trim())
    } else {
        ("", text)
    }
}

/// 将俄语键盘误敲出的视觉谐音地图坐标（如 `аеб` -> `AE6`）归一为标准拉丁网格坐标
pub fn normalize_cyrillic_grid_homoglyphs(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let chars: Vec<char> = text.chars().collect();
    let n = chars.len();
    let mut i = 0;

    let is_sep = |c: char| c.is_whitespace() || matches!(c, '?' | '!' | '.' | ',' | ':' | ';' | '(' | ')' | '[' | ']');
    let map_letter = |c: char| -> Option<char> {
        match c.to_lowercase().next()? {
            'а' => Some('A'),
            'в' => Some('B'),
            'е' => Some('E'),
            'к' => Some('K'),
            'м' => Some('M'),
            'н' => Some('H'),
            'о' => Some('O'),
            'р' => Some('P'),
            'с' => Some('C'),
            'т' => Some('T'),
            'у' => Some('Y'),
            'х' => Some('X'),
            _ => None,
        }
    };
    let map_digit = |c: char| -> Option<char> {
        if c.is_ascii_digit() {
            return Some(c);
        }
        match c.to_lowercase().next()? {
            'б' => Some('6'),
            'з' => Some('3'),
            'ч' => Some('4'),
            _ => None,
        }
    };

    while i < n {
        if is_sep(chars[i]) {
            out.push(chars[i]);
            i += 1;
            continue;
        }
        let start = i;
        while i < n && !is_sep(chars[i]) {
            i += 1;
        }
        let tok = &chars[start..i];
        let mut replaced: Option<String> = None;
        // 仅处理 2~4 字符且包含至少一个西里尔字母的独立 token，匹配 [1..=2 字母][1..=2 数字<=35]
        if (2..=4).contains(&tok.len()) && tok.iter().any(|c| ('\u{0400}'..='\u{04ff}').contains(c)) {
            'split: for l_len in 1..=2usize {
                if l_len >= tok.len() {
                    break;
                }
                let d_len = tok.len() - l_len;
                if !(1..=2).contains(&d_len) {
                    continue;
                }
                let mut lat = String::with_capacity(l_len);
                let mut dig = String::with_capacity(d_len);
                let mut ok = true;
                for &c in &tok[..l_len] {
                    if let Some(m) = map_letter(c) {
                        lat.push(m);
                    } else {
                        ok = false;
                        break;
                    }
                }
                if !ok {
                    continue;
                }
                for &c in &tok[l_len..] {
                    if let Some(d) = map_digit(c) {
                        dig.push(d);
                    } else {
                        ok = false;
                        break;
                    }
                }
                if ok {
                    if let Ok(num) = dig.parse::<u32>() {
                        if num <= 35 {
                            replaced = Some(format!("{lat}{dig}"));
                            break 'split;
                        }
                    }
                }
            }
        }
        if let Some(rep) = replaced {
            out.push_str(&rep);
        } else {
            for &c in tok {
                out.push(c);
            }
        }
    }
    out
}

/// 根据权重文件名推断 (model_id, display_name, quant, family)
fn infer_model_meta(filename: &str) -> (String, String, String, String) {
    let stem = Path::new(filename)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("scrapbox-mt-v6-half-28l-1_59g-iq4_xs")
        .to_string();
    let low = stem.to_ascii_lowercase();
    let quant = if low.contains("iq4_xs") {
        "IQ4_XS"
    } else if low.contains("iq3_m") {
        "IQ3_M"
    } else if low.contains("q4_k_m") {
        "Q4_K_M"
    } else if low.contains("q5_k_m") {
        "Q5_K_M"
    } else if low.contains("q8_0") {
        "Q8_0"
    } else {
        "Q4_K_M"
    }
    .to_string();
    if is_translategemma_model(&low) {
        let display_name = if low.contains("-v6-half") || low.contains("28l") {
            "ScrapBox v6.0 Lite+ (28L)"
        } else if low.contains("-v6-pro") {
            "ScrapBox v6.0 Pro (4B)"
        } else if low.contains("-v5") {
            "ScrapBox v5 Pro (4B)"
        } else {
            "ScrapBox v2.0 Pro (4B)"
        };
        (
            stem,
            display_name.to_string(),
            quant,
            "translategemma".to_string(),
        )
    } else {
        (
            stem,
            "ScrapBox v1.0 Lite (1.8B)".to_string(),
            quant,
            "hymt".to_string(),
        )
    }
}

/// 扫描 models_dir 中已完整下载的 .gguf 模型文件名
fn scan_installed_models(models_dir: &Path) -> Vec<String> {
    let mut out = Vec::new();
    if let Ok(entries) = fs::read_dir(models_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
                continue;
            };
            if !name.to_ascii_lowercase().ends_with(".gguf") {
                continue;
            }
            if let Ok(meta) = fs::metadata(&path) {
                if meta.len() > 1_000_000 {
                    out.push(name.to_string());
                }
            }
        }
    }
    out.sort();
    out
}

/// 通过 llama-server --list-devices 自动探测集成显卡 (Intel UHD/Iris / AMD Radeon 核显 / 副卡 Vulkan1)
fn detect_igpu_vulkan_device(engine_bin: &str) -> Option<String> {
    let mut cmd = Command::new(engine_bin);
    cmd.arg("--list-devices")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let out = cmd.output().ok()?;
    let combined = format!(
        "{}\n{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    let mut vulkan_devs: Vec<(String, String)> = Vec::new();
    for line in combined.lines() {
        let trimmed = line.trim();
        // 形如: "Vulkan0: NVIDIA GeForce RTX 3080 ..." 或 "  Vulkan1: Intel(R) UHD Graphics 770 ..."
        if let Some(pos) = trimmed.find("Vulkan") {
            let rest = &trimmed[pos..];
            if let Some((dev_id, desc)) = rest.split_once(':') {
                let id = dev_id.trim();
                if id.starts_with("Vulkan") && id.len() <= 10 {
                    vulkan_devs.push((id.to_string(), desc.trim().to_ascii_lowercase()));
                }
            }
        }
    }
    // 优先匹配 Intel / AMD 核显关键词
    for (id, desc) in &vulkan_devs {
        if desc.contains("intel")
            || desc.contains("uhd")
            || desc.contains("iris")
            || desc.contains("radeon(tm) graphics")
            || desc.contains("vega")
            || desc.contains("integrated")
        {
            return Some(id.clone());
        }
    }
    // 其次若存在多张 Vulkan 设备且第一张是 NVIDIA 独显，则选第二张
    if vulkan_devs.len() >= 2 && (vulkan_devs[0].1.contains("nvidia") || vulkan_devs[0].1.contains("geforce") || vulkan_devs[0].1.contains("rtx")) {
        return Some(vulkan_devs[1].0.clone());
    }
    None
}

/// 智能上下文门控：仅在短句/追问/含指代词或双义词时向 TranslateGemma 注入 [上文]
pub fn tg_needs_recent_context(text: &str) -> bool {
    let s = text.trim();
    if s.is_empty() {
        return false;
    }
    static EN_RE: OnceLock<Regex> = OnceLock::new();
    static ZH_RE: OnceLock<Regex> = OnceLock::new();
    let en_re = EN_RE.get_or_init(|| {
        Regex::new(r"(?i)\b(?:it|its|this|that|these|those|him|her|them|they|he|she|there|here|one|ones|more|again|too|same|both|some|none|still|already|yet|rq|either|neither|u2|t1|t2|t3|m8|b4)\b").unwrap()
    });
    let zh_re = ZH_RE.get_or_init(|| {
        Regex::new(r"(?:他|她|它|他们|这个|那个|这里|那里|有的|没有|还有|再来|一样|也是|带上|给个|给我|哪儿|在哪|如果)").unwrap()
    });
    if en_re.is_match(s) || zh_re.is_match(s) {
        return true;
    }
    let words = s.split_whitespace().count();
    let chars = s.chars().count();
    if words <= 4 && chars <= 22 {
        if s.ends_with('?') || s.ends_with('？') || (words <= 3 && chars <= 14) {
            return true;
        }
    }
    false
}

/// 构造 TranslateGemma-4B v4 官方模板 + 紧凑上下文/锁定词/术语槽位（不含重复 <bos>）
pub fn format_translategemma_prompt(
    src_short: &str,
    target_lang: &str,
    text: &str,
    glossary_hits: &[(String, String)],
    protected_players: &[String],
    context: &[String],
) -> String {
    let tg_code = |short: &str| match short {
        "zh" | "zh-CN" | "zh-Hans" => ("zh-Hans", "Chinese"),
        "ru" => ("ru", "Russian"),
        "ja" => ("ja", "Japanese"),
        "ko" => ("ko", "Korean"),
        _ => ("en", "English"),
    };
    let (s_code, s_name) = tg_code(src_short);
    let (t_code, t_name) = tg_code(normalize_short_lang(target_lang));

    let mut header = Vec::new();
    if !protected_players.is_empty() {
        let locks: Vec<&str> = protected_players
            .iter()
            .map(String::as_str)
            .filter(|s| !s.trim().is_empty())
            .take(5)
            .collect();
        if !locks.is_empty() {
            header.push(format!("[锁定] {}", locks.join(", ")));
        }
    }
    if !glossary_hits.is_empty() {
        let terms: Vec<String> = glossary_hits
            .iter()
            .take(4)
            .map(|(k, v)| format!("{k}={v}"))
            .collect();
        if !terms.is_empty() {
            header.push(format!("[术语] {}", terms.join("; ")));
        }
    }
    if !context.is_empty() && tg_needs_recent_context(text) {
        let ctx: Vec<String> = context
            .iter()
            .rev()
            .take(2)
            .rev()
            .map(|c| c.replace(['\r', '\n'], " ").trim().chars().take(65).collect::<String>())
            .filter(|c| !c.is_empty())
            .collect();
        if !ctx.is_empty() {
            header.push(format!("[上文] {}", ctx.join(" | ")));
        }
    }

    let payload = if header.is_empty() {
        text.trim().to_string()
    } else {
        format!("{}\n[原文] {}", header.join("\n"), text.trim())
    };

    format!(
        "<start_of_turn>user\nYou are a professional {s_name} ({s_code}) to {t_name} ({t_code}) translator. \
Your goal is to accurately convey the meaning and nuances of the original {s_name} text \
while adhering to {t_name} grammar, vocabulary, and cultural sensitivities.\n\
Produce only the {t_name} translation, without any additional explanations or commentary. \
Please translate the following {s_name} text into {t_name}:\n\n\n\
{payload}<end_of_turn>\n<start_of_turn>model\n"
    )
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct EnginePrefs {
    #[serde(default = "default_compute_mode")]
    compute_mode: String,
    #[serde(default = "default_model_filename")]
    model_filename: String,
    #[serde(default)]
    idle_unload_minutes: u32,
}

impl Default for EnginePrefs {
    fn default() -> Self {
        Self {
            compute_mode: default_compute_mode(),
            model_filename: default_model_filename(),
            idle_unload_minutes: 0,
        }
    }
}

struct EngineRuntime {
    model_filename: String,
    child: Option<Child>,
    job: Option<JobHandle>,
    compute_mode: String,
    idle_unload_minutes: u32,
    last_used_at: Instant,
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
    idle_watcher_started: Arc<AtomicBool>,
    state_change_hook: Arc<Mutex<Option<Arc<dyn Fn() + Send + Sync>>>>,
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
        let prefs = fs::read_to_string(&prefs_file)
            .ok()
            .and_then(|raw| serde_json::from_str::<EnginePrefs>(&raw).ok())
            .unwrap_or_default();
        let compute_mode = normalize_compute_mode(&prefs.compute_mode);
        let idle_unload_minutes = prefs.idle_unload_minutes.min(60);
        let saved_name = Path::new(prefs.model_filename.trim())
            .file_name()
            .and_then(|s| s.to_str())
            .filter(|s| !s.is_empty() && s.to_ascii_lowercase().ends_with(".gguf"))
            .unwrap_or(DEFAULT_MODEL_FILENAME)
            .to_string();
        // 若持久化指向的模型不存在但 models_dir 里已有其他 .gguf，优先保留持久化名以免覆盖用户选择
        let model_filename = if models_dir.join(&saved_name).is_file() {
            saved_name
        } else {
            let installed = scan_installed_models(&models_dir);
            if installed.contains(&saved_name) {
                saved_name
            } else if let Some(first) = installed.into_iter().next() {
                first
            } else {
                saved_name
            }
        };

        Self {
            data_dir,
            models_dir,
            pid_file,
            prefs_file,
            port,
            http,
            inner: Arc::new(Mutex::new(EngineRuntime {
                model_filename,
                child: None,
                job: None,
                compute_mode,
                idle_unload_minutes,
                last_used_at: Instant::now(),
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
            idle_watcher_started: Arc::new(AtomicBool::new(false)),
            state_change_hook: Arc::new(Mutex::new(None)),
        }
    }

    pub fn set_state_change_hook(&self, hook: Arc<dyn Fn() + Send + Sync>) {
        *self.state_change_hook.lock_unpoison() = Some(hook);
    }

    /// 零耗时检查本机 llama-server 子进程是否仍在运行（避免单并发推理繁忙时 /health 700ms 超时造成误判停机）
    pub fn has_live_process(&self) -> bool {
        let mut guard = self.inner.lock_unpoison();
        if let Some(ch) = guard.child.as_mut() {
            match ch.try_wait() {
                Ok(None) => return true,
                _ => {
                    guard.child = None;
                    guard.job = None;
                    guard.active_device = None;
                    return false;
                }
            }
        }
        false
    }

    fn fire_state_change_hook(&self) {
        let cb = self.state_change_hook.lock_unpoison().clone();
        if let Some(f) = cb {
            f();
        }
    }

    fn persist_current_prefs(&self) {
        let prefs = {
            let guard = self.inner.lock_unpoison();
            EnginePrefs {
                compute_mode: normalize_compute_mode(&guard.compute_mode),
                model_filename: guard.model_filename.clone(),
                idle_unload_minutes: guard.idle_unload_minutes.min(60),
            }
        };
        let _ = fs::create_dir_all(&self.data_dir);
        if let Ok(json) = serde_json::to_string_pretty(&prefs) {
            let _ = fs::write(&self.prefs_file, json);
        }
    }

    fn ensure_idle_watcher(&self) {
        if self
            .idle_watcher_started
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return;
        }
        let mgr = self.clone();
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(30)).await;
                let (idle_mins, elapsed_secs, has_child) = {
                    let guard = mgr.inner.lock_unpoison();
                    (
                        guard.idle_unload_minutes,
                        guard.last_used_at.elapsed().as_secs(),
                        guard.child.is_some(),
                    )
                };
                if idle_mins > 0 && has_child && elapsed_secs >= u64::from(idle_mins) * 60 {
                    let _ = mgr.stop().await;
                }
            }
        });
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
        let active_filename = self.inner.lock_unpoison().model_filename.clone();
        let (active_model_id, model_name, quant, model_family) = infer_model_meta(&active_filename);
        let installed_models = scan_installed_models(&self.models_dir);
        let model_path = self.get_model_path(Some(&active_filename));
        let (installed, model_size_bytes) = match fs::metadata(&model_path) {
            Ok(st) if st.is_file() && st.len() > 0 => (true, st.len()),
            _ => (false, 0),
        };
        let engine_bin = find_llama_server(&self.data_dir);
        let running = self.is_server_healthy(750).await;

        let (mut pid, p50_ms, p90_ms, job_bound, compute_mode, idle_unload_minutes, active_device_opt) = {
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
                guard.idle_unload_minutes,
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
            active_model_id,
            model_family,
            installed_models,
            model_name,
            quant,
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
            idle_unload_minutes,
        }
    }

    async fn spawn_and_wait(
        &self,
        engine_bin: &str,
        model_path: &Path,
        ngl: u32,
        device_opt: Option<&str>,
        active_label: &str,
    ) -> Result<(), String> {
        let cpus = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(4);
        let threads = cpus.saturating_sub(1).clamp(2, 6);

        let mut cmd = Command::new(engine_bin);
        let mut args_vec = vec![
            "-m".to_string(),
            model_path.to_string_lossy().to_string(),
            "--host".to_string(),
            "127.0.0.1".to_string(),
            "--port".to_string(),
            self.port.to_string(),
            "-c".to_string(),
            "512".to_string(),
            "-b".to_string(),
            "256".to_string(),
            "-ub".to_string(),
            "256".to_string(),
            "-np".to_string(),
            "1".to_string(),
            "-fa".to_string(),
            "on".to_string(),
            "--cache-type-k".to_string(),
            "q8_0".to_string(),
            "--cache-type-v".to_string(),
            "q8_0".to_string(),
            "-ngl".to_string(),
            ngl.to_string(),
            "-t".to_string(),
            threads.to_string(),
        ];
        if let Some(dev) = device_opt {
            if !dev.trim().is_empty() {
                args_vec.push("--device".to_string());
                args_vec.push(dev.trim().to_string());
            }
        }
        cmd.args(&args_vec)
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
            guard.last_used_at = Instant::now();
            guard.active_device = Some(active_label.to_string());
        }

        let deadline = Instant::now() + Duration::from_secs(45);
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
        self.ensure_idle_watcher();
        if self.is_server_healthy(700).await {
            self.inner.lock_unpoison().last_used_at = Instant::now();
            return Ok(self.get_status().await);
        }
        let active_filename = self.inner.lock_unpoison().model_filename.clone();
        let model_path = self.get_model_path(Some(&active_filename));
        if !model_path.is_file() {
            return Err("本机模型文件尚未部署，请先点击「一键部署本机模型」".to_string());
        }
        let engine_bin = find_llama_server(&self.data_dir)
            .ok_or_else(|| "未检测到 llama-server，请先安装 llama.cpp 或放入引擎目录".to_string())?;

        let compute_mode = self.inner.lock_unpoison().compute_mode.clone();
        let is_4b = is_translategemma_model(&active_filename);

        match compute_mode.as_str() {
            "cpu" => {
                if let Err(cpu_err) = self.spawn_and_wait(&engine_bin, &model_path, 0, None, "cpu").await {
                    let _ = self.stop_inner().await;
                    return Err(cpu_err);
                }
            }
            "igpu" => {
                let igpu_dev = detect_igpu_vulkan_device(&engine_bin);
                if let Some(dev) = igpu_dev {
                    if let Err(_igpu_err) = self.spawn_and_wait(&engine_bin, &model_path, 99, Some(&dev), "igpu").await {
                        let _ = self.stop_inner().await;
                        if let Err(cpu_err) = self.spawn_and_wait(&engine_bin, &model_path, 0, None, "cpu").await {
                            let _ = self.stop_inner().await;
                            return Err(cpu_err);
                        }
                    }
                } else {
                    // 未检测到独立核显时自动安全回退纯 CPU（同样保证 0 独显占用）
                    if let Err(cpu_err) = self.spawn_and_wait(&engine_bin, &model_path, 0, None, "cpu").await {
                        let _ = self.stop_inner().await;
                        return Err(cpu_err);
                    }
                }
            }
            "balanced" => {
                let is_28l = active_filename.to_ascii_lowercase().contains("28l");
                let target_ngl = if is_28l {
                    14
                } else if is_4b {
                    16
                } else {
                    99
                };
                if let Err(first_err) = self.spawn_and_wait(&engine_bin, &model_path, target_ngl, None, "balanced").await {
                    let _ = self.stop_inner().await;
                    if let Err(cpu_err) = self.spawn_and_wait(&engine_bin, &model_path, 0, None, "cpu").await {
                        let _ = self.stop_inner().await;
                        return Err(if cpu_err.is_empty() { first_err } else { cpu_err });
                    }
                }
            }
            _ => {
                if let Err(first_err) = self.spawn_and_wait(&engine_bin, &model_path, 99, None, "gpu").await {
                    let _ = self.stop_inner().await;
                    if let Err(cpu_err) = self.spawn_and_wait(&engine_bin, &model_path, 0, None, "cpu").await {
                        let _ = self.stop_inner().await;
                        return Err(if cpu_err.is_empty() { first_err } else { cpu_err });
                    }
                }
            }
        }
        self.fire_state_change_hook();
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
        self.fire_state_change_hook();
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

    /// 切换推理运行方案（"gpu" | "balanced" | "igpu" | "cpu"）与可选空闲释放分钟数，持久化到 engine-prefs.json
    pub async fn set_compute_mode(
        &self,
        mode: &str,
        idle_unload_minutes: Option<u32>,
    ) -> Result<LocalEngineStatus, String> {
        let normalized = normalize_compute_mode(mode);
        let _guard = self.start_lock.lock().await;
        let (prev_mode, has_child) = {
            let mut guard = self.inner.lock_unpoison();
            let prev = guard.compute_mode.clone();
            guard.compute_mode = normalized.clone();
            if let Some(mins) = idle_unload_minutes {
                guard.idle_unload_minutes = mins.min(60);
            }
            (prev, guard.child.is_some())
        };
        self.persist_current_prefs();

        let running = has_child || self.is_server_healthy(500).await;
        if running && prev_mode != normalized {
            let _ = self.stop_inner().await;
            return self.start_inner().await;
        }
        Ok(self.get_status().await)
    }

    /// 切换当前激活的已安装模型（传入 modelId 或 .gguf 文件名），平滑重启引擎生效
    pub async fn select_model(&self, model_id_or_filename: &str) -> Result<LocalEngineStatus, String> {
        let raw = model_id_or_filename.trim();
        if raw.is_empty() {
            return Err("请指定要切换的模型".to_string());
        }
        let target_filename = if raw.to_ascii_lowercase().ends_with(".gguf") {
            Path::new(raw)
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or(raw)
                .to_string()
        } else {
            format!("{raw}.gguf")
        };
        let target_path = self.get_model_path(Some(&target_filename));
        if !target_path.is_file() {
            return Err(format!("模型文件尚未下载：{target_filename}"));
        }

        let _guard = self.start_lock.lock().await;
        let (prev_file, has_child) = {
            let mut guard = self.inner.lock_unpoison();
            let prev = guard.model_filename.clone();
            guard.model_filename = target_filename.clone();
            guard.latencies.clear();
            (prev, guard.child.is_some())
        };
        self.persist_current_prefs();

        let running = has_child || self.is_server_healthy(500).await;
        if running && prev_file != target_filename {
            let _ = self.stop_inner().await;
            return self.start_inner().await;
        }
        Ok(self.get_status().await)
    }

    pub fn active_model_filename(&self) -> String {
        self.inner.lock_unpoison().model_filename.clone()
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

    pub fn start_deploy(&self, gateway_url: Option<String>, model_id: Option<String>) -> DeployProgress {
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
        let target_model = model_id
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        tokio::spawn(async move {
            mgr.run_deploy(gw, target_model).await;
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

    async fn run_deploy(&self, gateway_url: String, target_model_id: Option<String>) {
        let base = gateway_url.trim().trim_end_matches('/').to_string();
        let base = if base.is_empty() {
            DEFAULT_GATEWAY_URL.to_string()
        } else {
            base
        };

        let result: Result<(), String> = async {
            if is_placeholder_gateway_url(&base) {
                return Err("尚未配置云端节点，请先在「模型 → 云端升级」填写服务地址".to_string());
            }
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
            let models = mf
                .models
                .filter(|v| !v.is_empty())
                .ok_or_else(|| "服务器模型清单格式无效".to_string())?;
            let entry = if let Some(ref wanted) = target_model_id {
                let w_low = wanted.trim().to_ascii_lowercase();
                let w_stem = w_low.trim_end_matches(".gguf");
                models
                    .iter()
                    .find(|m| {
                        m.id.as_deref()
                            .is_some_and(|id| id.to_ascii_lowercase() == w_low || id.to_ascii_lowercase() == w_stem)
                            || m.filename.as_deref().is_some_and(|f| {
                                let fl = f.to_ascii_lowercase();
                                fl == w_low || fl.trim_end_matches(".gguf") == w_stem
                            })
                    })
                    .cloned()
                    .ok_or_else(|| format!("模型清单中未找到目标模型：{wanted}"))?
            } else {
                models[0].clone()
            };
            let raw_url = entry.url.filter(|s| !s.trim().is_empty()).ok_or_else(|| "服务器模型清单格式无效".to_string())?;
            let raw_name = entry.filename.filter(|s| !s.trim().is_empty()).ok_or_else(|| "服务器模型清单格式无效".to_string())?;

            let filename = Path::new(&raw_name)
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_else(|| DEFAULT_MODEL_FILENAME.to_string());

            fs::create_dir_all(&self.models_dir).map_err(|e| format!("创建模型目录失败: {e}"))?;
            let target_path = self.get_model_path(Some(&filename));
            let part_path = PathBuf::from(format!("{}.part", target_path.to_string_lossy()));
            let expected_bytes = entry.bytes.unwrap_or(0);
            let expected_sha = entry.sha256.unwrap_or_default().trim().to_ascii_lowercase();

            let resolve_url = |u: &str| -> String {
                if u.starts_with("http") {
                    u.to_string()
                } else if u.starts_with('/') {
                    format!("{base}{u}")
                } else {
                    format!("{base}/{u}")
                }
            };
            let mut candidate_urls: Vec<String> = vec![resolve_url(raw_url.trim())];
            if let Some(mirrors) = entry.mirrors {
                for m in mirrors {
                    let trimmed = m.trim();
                    if !trimmed.is_empty() {
                        let resolved = resolve_url(trimmed);
                        if !candidate_urls.contains(&resolved) {
                            candidate_urls.push(resolved);
                        }
                    }
                }
            }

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
                        let need_restart = {
                            let mut guard = self.inner.lock_unpoison();
                            let changed = guard.model_filename != filename;
                            guard.model_filename = filename.clone();
                            guard.latencies.clear();
                            changed
                        };
                        self.persist_current_prefs();
                        if need_restart {
                            let _ = self.stop().await;
                        }
                        self.finish_after_verified(st.len(), st.len()).await;
                        return Ok(());
                    }
                    let _ = self.stop().await;
                    let _ = fs::remove_file(&target_path);
                }
            }

            // HTTP Range 断点续传下载（支持主源失败时自动切换备用镜像）
            let mut last_dl_err = String::new();
            let mut downloaded_ok = false;
            for (idx, url) in candidate_urls.iter().enumerate() {
                match self.download_with_retry(url, &part_path, expected_bytes).await {
                    Ok(()) => {
                        downloaded_ok = true;
                        break;
                    }
                    Err(err) => {
                        if self.cancel_flag.load(Ordering::SeqCst) || err == "cancelled" {
                            return Err("cancelled".to_string());
                        }
                        last_dl_err = err;
                        if idx + 1 < candidate_urls.len() {
                            self.update_deploy(|d| {
                                d.stage = "downloading".to_string();
                                d.speed_bps = 0;
                                d.detail = format!("主下载源异常，正在切换第 {} 路备用镜像…", idx + 2);
                            });
                        }
                    }
                }
            }
            if !downloaded_ok {
                return Err(if last_dl_err.is_empty() {
                    "模型下载失败".to_string()
                } else {
                    last_dl_err
                });
            }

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
            {
                let mut guard = self.inner.lock_unpoison();
                guard.model_filename = filename.clone();
                guard.latencies.clear();
            }
            self.persist_current_prefs();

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

    pub async fn remove_model(&self, target_filename: Option<&str>) -> LocalEngineStatus {
        let _ = self.cancel_deploy();
        let active_name = self.inner.lock_unpoison().model_filename.clone();
        let resolved_name = target_filename
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|raw| {
                let base = Path::new(raw)
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or(raw);
                if base.to_ascii_lowercase().ends_with(".gguf") {
                    base.to_string()
                } else {
                    format!("{base}.gguf")
                }
            })
            .unwrap_or_else(|| active_name.clone());

        let removing_active = resolved_name.eq_ignore_ascii_case(&active_name);
        if removing_active {
            let _ = self.stop().await;
        }
        let target_path = self.get_model_path(Some(&resolved_name));
        let part_path = PathBuf::from(format!("{}.part", target_path.to_string_lossy()));
        let _ = fs::remove_file(&target_path);
        let _ = fs::remove_file(&part_path);
        {
            let mut guard = self.inner.lock_unpoison();
            if removing_active {
                let remaining = scan_installed_models(&self.models_dir);
                guard.model_filename = remaining
                    .into_iter()
                    .next()
                    .unwrap_or_else(|| DEFAULT_MODEL_FILENAME.to_string());
                guard.latencies.clear();
            }
            guard.deploy = DeployProgress::default();
        }
        self.persist_current_prefs();
        self.get_status().await
    }

    async fn request_local_completion(
        &self,
        system_prompt: &str,
        user_text: &str,
        temp: f64,
    ) -> Result<String, (u16, &'static str)> {
        let payload = serde_json::json!({
            "temperature": temp,
            "max_tokens": 180,
            "messages": [
                { "role": "system", "content": system_prompt },
                { "role": "user", "content": user_text }
            ]
        });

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

        if !res.status().is_success() {
            return Err((502, "local_engine_http_error"));
        }

        let parsed: serde_json::Value = res.json().await.map_err(|_| (502, "local_engine_error"))?;
        let raw_content = parsed["choices"][0]["message"]["content"]
            .as_str()
            .unwrap_or("");
        Ok(sanitize_local_translation(raw_content))
    }

    /// 使用与 HY-MT1.5 v3 SFT+DPO 完全一致的 Prompt v3 + DRY 采样调用 `/completion`，并回传 logprob
    async fn request_prompt_v3_completion(
        &self,
        prompt: &str,
        max_tokens: usize,
        temp: f64,
    ) -> Result<(String, f64, f64), (u16, &'static str)> {
        let payload = serde_json::json!({
            "prompt": prompt,
            "n_predict": max_tokens,
            "temperature": temp,
            "top_p": 1.0,
            "repeat_penalty": 1.12,
            "repeat_last_n": 32,
            "dry_multiplier": 0.8,
            "dry_base": 1.75,
            "dry_allowed_length": 2,
            "n_probs": 1,
            "cache_prompt": true,
            "stop": ["<｜hy_place▁holder▁no▁2｜>", "<｜hy_User｜>", "<｜hy_begin▁of▁sentence｜>"]
        });

        let res = self
            .http
            .post(format!("http://127.0.0.1:{}/completion", self.port))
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

        if !res.status().is_success() {
            return Err((502, "local_engine_http_error"));
        }

        let parsed: serde_json::Value = res.json().await.map_err(|_| (502, "local_engine_error"))?;
        let raw_content = parsed["content"].as_str().unwrap_or("");
        let (min_lp, mean_lp) = extract_completion_logprobs(&parsed);
        Ok((sanitize_local_translation(raw_content), min_lp, mean_lp))
    }

    /// 使用 TranslateGemma-4B v4 官方模板调用 `/completion` 并回传 logprob
    async fn request_translategemma_completion(
        &self,
        prompt: &str,
        max_tokens: usize,
        temp: f64,
    ) -> Result<(String, f64, f64), (u16, &'static str)> {
        let payload = serde_json::json!({
            "prompt": prompt,
            "n_predict": max_tokens,
            "temperature": temp,
            "top_p": 1.0,
            "repeat_penalty": 1.08,
            "repeat_last_n": 32,
            "n_probs": 1,
            "cache_prompt": true,
            "stop": ["<end_of_turn>", "<eos>", "\n"]
        });

        let res = self
            .http
            .post(format!("http://127.0.0.1:{}/completion", self.port))
            .timeout(Duration::from_secs(15))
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

        if !res.status().is_success() {
            return Err((502, "local_engine_http_error"));
        }

        let parsed: serde_json::Value = res.json().await.map_err(|_| (502, "local_engine_error"))?;
        let raw_content = parsed["content"].as_str().unwrap_or("");
        let (min_lp, mean_lp) = extract_completion_logprobs(&parsed);
        Ok((sanitize_local_translation(raw_content), min_lp, mean_lp))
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
            // 若配置了空闲自动释放且模型与引擎已就绪，则收到翻译请求时无感自动热唤醒
            let can_auto_wake = {
                let guard = self.inner.lock_unpoison();
                guard.idle_unload_minutes > 0
                    && self.get_model_path(Some(&guard.model_filename)).is_file()
                    && find_llama_server(&self.data_dir).is_some()
            };
            if can_auto_wake {
                if self.start().await.is_err() || !self.is_server_healthy(750).await {
                    return Err((503, "local_engine_not_running"));
                }
            } else {
                return Err((503, "local_engine_not_running"));
            }
        }

        let active_filename = {
            let mut guard = self.inner.lock_unpoison();
            guard.last_used_at = Instant::now();
            guard.model_filename.clone()
        };
        let is_tg4b = is_translategemma_model(&active_filename);
        let is_v6 = is_v6_model(&active_filename);

        // 1. 剥离并暂存 Rust 富文本颜色前缀（如 c:9258e279|...）
        let (color_prefix, body_no_color) = strip_rust_color_prefix(clean);
        if body_no_color.is_empty() {
            return Ok(LocalTranslateData {
                ok: true,
                source_text: clean.to_string(),
                translated_text: clean.to_string(),
                source_lang: "auto".to_string(),
                target_lang: target_lang.to_string(),
                route: "passthrough".to_string(),
                latency_ms: 1,
                p_cloud: 0.0,
                fallback_used: false,
                protected_entities: Vec::new(),
            });
        }

        let preserve_entities = options.preserve_entities.unwrap_or(true);
        let rust_slang = options.rust_slang.unwrap_or(true);
        let raw_temp = options
            .temperature
            .filter(|t| t.is_finite())
            .unwrap_or(0.0)
            .clamp(0.0, 0.7);
        // 低于等于 0.15（含前端默认 0.1）统一走 0.0 贪心解码以对齐微调验收配置
        let decode_temp = if raw_temp <= 0.15 { 0.0 } else { raw_temp };

        // 2. 修复西里尔键盘视觉谐音地图坐标（如 аеб -> AE6）
        let normalized_body = normalize_cyrillic_grid_homoglyphs(body_no_color);

        let explicit_source = options
            .source_lang
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty() && *s != "auto");
        let detected = detect_source_lang(&normalized_body);
        let effective_source = explicit_source.or_else(|| if detected != "auto" { Some(detected) } else { None });
        let src_short = normalize_short_lang(effective_source.unwrap_or(detected));
        let tgt_short = normalize_short_lang(target_lang);

        let compressed = compress_repeats(&normalized_body);
        let input_for_model = if compressed.is_empty() {
            normalized_body
        } else {
            compressed
        };

        let mut protected_players: Vec<String> = Vec::new();
        if preserve_entities {
            if let Some(players) = &options.protected_players {
                let low = input_for_model.to_lowercase();
                for p in players {
                    let trimmed = p.trim();
                    if trimmed.len() >= 2 && low.contains(&trimmed.to_lowercase()) {
                        protected_players.push(trimmed.to_string());
                        if protected_players.len() >= 6 {
                            break;
                        }
                    }
                }
            }
        }

        let t0 = Instant::now();
        let (mut translated, mut p_cloud) = if is_tg4b {
            // v6 权重已内化 180 条 Rust 术语与 GRPO 规则，仅在用户配置了自定义词表时注入 [术语]
            let hits = if matches!(tgt_short, "zh" | "en" | "ru") {
                match_rust_glossary(
                    &input_for_model,
                    src_short,
                    tgt_short,
                    options.custom_glossary.as_deref(),
                    if is_v6 { false } else { rust_slang },
                    4,
                )
            } else {
                Vec::new()
            };
            let prompt_tg = format_translategemma_prompt(
                src_short,
                target_lang,
                &input_for_model,
                &hits,
                &protected_players,
                options.context.as_deref().unwrap_or(&[]),
            );
            let n_predict = (input_for_model.chars().count() * 3 + 24).clamp(48, 160);
            let (out, min_lp, mean_lp) = self
                .request_translategemma_completion(&prompt_tg, n_predict, decode_temp)
                .await?;
            let score = compute_router_p_cloud(
                &input_for_model,
                &out,
                src_short,
                target_lang,
                min_lp,
                mean_lp,
                &protected_players,
            );
            (out, score)
        } else if matches!(tgt_short, "zh" | "en" | "ru") {
            let hits = match_rust_glossary(
                &input_for_model,
                src_short,
                tgt_short,
                options.custom_glossary.as_deref(),
                rust_slang,
                4,
            );
            let prompt_v3 = format_hymt_prompt_v3(
                target_lang,
                &input_for_model,
                &hits,
                &protected_players,
                options.context.as_deref().unwrap_or(&[]),
            );
            let n_predict = (input_for_model.chars().count() * 3 + 24).clamp(48, 160);
            let (out, min_lp, mean_lp) = self
                .request_prompt_v3_completion(&prompt_v3, n_predict, decode_temp)
                .await?;
            let score = compute_router_p_cloud(
                &input_for_model,
                &out,
                src_short,
                target_lang,
                min_lp,
                mean_lp,
                &protected_players,
            );
            (out, score)
        } else {
            // 日/韩语不在 1.8B v3 三语训练集范围内，保留 chat 推理并标高 p_cloud 交由混合云端/自填 API 优化
            let system_prompt = build_local_system_prompt(target_lang, effective_source, options);
            let out = self
                .request_local_completion(&system_prompt, &input_for_model, raw_temp.max(0.1))
                .await?;
            (out, 0.95)
        };

        // 若仍出现原文原样复读或残留源语言，用极简零干扰指令兜底重试一次
        if translation_looks_untranslated(&input_for_model, &translated, target_lang) {
            if is_tg4b {
                let retry_prompt = format_translategemma_prompt(
                    src_short,
                    target_lang,
                    &input_for_model,
                    &[],
                    &[],
                    &[],
                );
                if let Ok((retried, _, _)) = self
                    .request_translategemma_completion(&retry_prompt, 128, 0.0)
                    .await
                {
                    if !retried.is_empty()
                        && !translation_looks_untranslated(&input_for_model, &retried, target_lang)
                    {
                        translated = retried;
                    }
                }
            } else {
                let target_name = lang_label(target_lang);
                let retry_sys = format!(
                    "Translate the user's text into {target_name}. Output ONLY the {target_name} translation."
                );
                if let Ok(retried) = self
                    .request_local_completion(&retry_sys, &input_for_model, 0.0)
                    .await
                {
                    if !retried.is_empty()
                        && !translation_looks_untranslated(&input_for_model, &retried, target_lang)
                    {
                        translated = retried;
                    }
                }
            }
            if translation_looks_untranslated(&input_for_model, &translated, target_lang) {
                p_cloud = p_cloud.max(0.95);
            }
        }

        let latency_ms = t0.elapsed().as_millis().max(1) as u64;
        if translated.is_empty() {
            return Err((502, "local_engine_empty_output"));
        }

        {
            let mut guard = self.inner.lock_unpoison();
            guard.last_used_at = Instant::now();
            guard.latencies.push_back(latency_ms);
            if guard.latencies.len() > 50 {
                guard.latencies.pop_front();
            }
        }

        let final_translated = if color_prefix.is_empty() {
            translated
        } else {
            format!("{color_prefix}{translated}")
        };

        let route_name = if is_v6 {
            if active_filename.to_ascii_lowercase().contains("28l")
                || active_filename.to_ascii_lowercase().contains("half")
            {
                "local_v6_half"
            } else {
                "local_v6_pro"
            }
        } else if is_tg4b {
            "local_v4_tg4b"
        } else {
            "local_v3"
        };

        Ok(LocalTranslateData {
            ok: true,
            source_text: clean.to_string(),
            translated_text: final_translated,
            source_lang: explicit_source.unwrap_or(detected).to_string(),
            target_lang: target_lang.to_string(),
            route: route_name.to_string(),
            latency_ms,
            p_cloud,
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
            if let Some(m_res) = if is_placeholder_gateway_url(&gw_base) {
                None
            } else {
                self.http.get(&manifest_url).timeout(Duration::from_secs(5)).send().await.ok()
            } {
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

        let cpu_st = mgr.set_compute_mode("balanced", Some(5)).await.unwrap();
        assert_eq!(cpu_st.compute_mode, "balanced");
        assert_eq!(cpu_st.idle_unload_minutes, 5);
        assert_eq!(cpu_st.active_device, "idle");
        assert!(tmp.join("engine-prefs.json").is_file());

        // 重建实例应从 engine-prefs.json 恢复 balanced 模式与 5 分钟空闲释放
        let mgr2 = super::LocalEngineManager::with_data_dir_and_port(client, tmp.clone(), closed_port);
        let reloaded = mgr2.get_status().await;
        assert_eq!(reloaded.compute_mode, "balanced");
        assert_eq!(reloaded.idle_unload_minutes, 5);
        assert_eq!(reloaded.active_device, "idle");

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn translategemma_prompt_context_gating_and_compute_modes_work() {
        assert_eq!(super::normalize_compute_mode("balanced"), "balanced");
        assert_eq!(super::normalize_compute_mode("igpu"), "igpu");
        assert_eq!(super::normalize_compute_mode("cpu"), "cpu");
        assert_eq!(super::normalize_compute_mode("unknown"), "gpu");

        assert!(super::is_translategemma_model("scrapbox-mt-v4-tg4b-q4_k_m.gguf"));
        assert!(super::is_translategemma_model("scrapbox-mt-v6-pro-tg4b-q4_k_m.gguf"));
        assert!(super::is_translategemma_model("scrapbox-mt-v6-half-28l-1_59g-iq4_xs.gguf"));
        assert!(super::is_translategemma_model("scrapbox-mt-v6-half-28l-1_45g-iq3_m.gguf"));
        assert!(!super::is_translategemma_model("scrapbox-mt-v3-q5_k_m.gguf"));

        assert_eq!(
            super::strip_rust_color_prefix("c:9258e279|апачи"),
            ("c:9258e279|", "апачи")
        );
        assert_eq!(
            super::strip_rust_color_prefix("hello world"),
            ("", "hello world")
        );
        assert_eq!(
            super::normalize_cyrillic_grid_homoglyphs("враги в аеб на базе"),
            "враги в AE6 на базе"
        );
        assert_eq!(
            super::normalize_cyrillic_grid_homoglyphs("привет команда идем на м14"),
            "привет команда идем на M14"
        );
        assert_eq!(
            super::normalize_cyrillic_grid_homoglyphs("где шкаф"),
            "где шкаф"
        );

        assert!(super::tg_needs_recent_context("they want use"));
        assert!(super::tg_needs_recent_context("u2"));
        assert!(!super::tg_needs_recent_context("need 4 hv rockets at M14 large oil rig"));

        let prompt_ctx = super::format_translategemma_prompt(
            "en",
            "zh-CN",
            "they want use",
            &[("fob".to_string(), "前线据点".to_string())],
            &["Kestrel".to_string()],
            &["先别发".to_string(), "my team asked for mini".to_string()],
        );
        assert!(prompt_ctx.starts_with("<start_of_turn>user\nYou are a professional English (en) to Chinese (zh-Hans) translator."));
        assert!(prompt_ctx.contains("[锁定] Kestrel"));
        assert!(prompt_ctx.contains("[术语] fob=前线据点"));
        assert!(prompt_ctx.contains("[上文] 先别发 | my team asked for mini"));
        assert!(prompt_ctx.contains("[原文] they want use<end_of_turn>\n<start_of_turn>model\n"));

        // 完整自足长句不应注入无关 [上文]
        let prompt_no_ctx = super::format_translategemma_prompt(
            "en",
            "zh-CN",
            "doorcampers outside main gate with db",
            &[],
            &[],
            &["buy more pumpkins".to_string()],
        );
        assert!(!prompt_no_ctx.contains("[上文]"));
    }

    #[test]
    fn sanitize_and_untranslated_echo_detection_work_for_1_8b_outputs() {
        assert_eq!(
            super::sanitize_local_translation("Text: This is ScrapBox"),
            "This is ScrapBox"
        );
        assert_eq!(
            super::sanitize_local_translation("「译文：门口有人蹲」\nExtra line"),
            "门口有人蹲"
        );
        assert!(super::translation_looks_untranslated(
            "这是ScrapBox工具",
            "这是ScrapBox工具",
            "en"
        ));
        assert!(!super::translation_looks_untranslated(
            "这是ScrapBox工具",
            "This is the ScrapBox tool",
            "en"
        ));
        assert!(super::translation_looks_untranslated(
            "doorcampers outside",
            "doorcampers outside",
            "zh-CN"
        ));
        assert!(!super::translation_looks_untranslated(
            "doorcampers outside",
            "门口有人蹲",
            "zh-CN"
        ));
    }

    #[test]
    fn glossary_matcher_prompt_v3_and_router_score_work() {
        let custom = vec![super::GlossaryEntry {
            src: Some("ScrapBox".to_string()),
            dst: Some("ScrapBox".to_string()),
        }];
        let hits = super::match_rust_glossary(
            "大铁球和极地还有大油井",
            "zh",
            "en",
            Some(&custom),
            true,
            4,
        );
        assert!(hits.iter().any(|(_, v)| v == "Dome"));
        assert!(hits.iter().any(|(_, v)| v == "Arctic Research Base"));
        assert!(hits.iter().any(|(_, v)| v == "Large Oil Rig"));

        let prompt = super::format_hymt_prompt_v3(
            "en",
            "大铁球有人",
            &hits,
            &["Kestrel".to_string()],
            &["先别冲".to_string(), "看大铁球".to_string(), "上面有人".to_string()],
        );
        assert!(prompt.starts_with("<｜hy_begin▁of▁sentence｜><｜hy_User｜>译为英语"));
        assert!(prompt.contains("[术语]"));
        assert!(prompt.contains("[原样] Kestrel"));
        assert!(prompt.contains("[上文] 看大铁球 | 上面有人"));
        assert!(!prompt.contains("先别冲"));
        assert!(prompt.ends_with("[原文] 大铁球有人<｜hy_Assistant｜>"));

        let sys_prompt = super::build_chat_system_prompt(
            "zh-CN",
            Some("en"),
            &super::TranslateOptions {
                protected_players: Some(vec!["Kestrel".to_string()]),
                context: Some(vec!["msg1".to_string(), "msg2".to_string(), "msg3".to_string()]),
                ..Default::default()
            },
        );
        assert!(sys_prompt.contains("compound=大墙外院"));
        assert!(sys_prompt.contains("attasck/atack=attack heli"));
        assert!(sys_prompt.contains("NEVER copy or invent text from recent context"));
        assert!(sys_prompt.contains("Keep active teammate names verbatim: Kestrel."));
        assert!(sys_prompt.contains("msg2 | msg3"));
        assert!(!sys_prompt.contains("msg1"));

        assert_eq!(super::compress_repeats("gooooooo!!!!!"), "goo!!!");

        let low_risk = super::compute_router_p_cloud(
            "大铁球",
            "Dome",
            "zh",
            "en",
            -0.25,
            -0.08,
            &[],
        );
        let high_risk = super::compute_router_p_cloud(
            "极地",
            "极地",
            "zh",
            "en",
            -2.4,
            -1.2,
            &[],
        );
        assert!(low_risk < 0.25, "expected low_risk < 0.25, got {low_risk}");
        assert!(high_risk >= 0.95, "expected high_risk >= 0.95, got {high_risk}");
    }
}
