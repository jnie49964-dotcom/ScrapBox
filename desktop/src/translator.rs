use crate::local_engine::{
    build_chat_system_prompt, detect_source_lang, extract_protected_entities,
    resolve_default_data_dir, sanitize_local_translation, translation_looks_untranslated,
    GlossaryEntry, LocalEngineManager, TranslateOptions, DEFAULT_GATEWAY_URL,
};
use crate::MutexExt;
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use std::fs;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const TRANSLATE_CACHE_CAP: usize = 256;

const DEFAULT_CUSTOM_BASE_URL: &str = "https://api.deepseek.com/v1";
const DEFAULT_CUSTOM_MODEL: &str = "deepseek-chat";

fn default_mode() -> String {
    "hybrid".to_string()
}

fn default_ds_policy() -> String {
    "smart".to_string()
}

fn default_custom_policy() -> String {
    "always".to_string()
}

fn default_gateway_url() -> String {
    DEFAULT_GATEWAY_URL.to_string()
}

fn default_true() -> bool {
    true
}

fn default_threshold() -> f64 {
    0.30
}

fn default_custom_base_url() -> String {
    DEFAULT_CUSTOM_BASE_URL.to_string()
}

fn default_custom_model() -> String {
    DEFAULT_CUSTOM_MODEL.to_string()
}

fn default_style() -> String {
    "tactical".to_string()
}

fn default_temperature() -> f64 {
    0.1
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranslatePrefsConfig {
    #[serde(default = "default_style")]
    pub style: String,
    #[serde(default = "default_true")]
    pub rust_slang: bool,
    #[serde(default = "default_true")]
    pub preserve_entities: bool,
    #[serde(default = "default_true")]
    pub concise: bool,
    #[serde(default = "default_temperature")]
    pub temperature: f64,
    #[serde(default)]
    pub custom_glossary: Vec<GlossaryEntry>,
}

impl Default for TranslatePrefsConfig {
    fn default() -> Self {
        Self {
            style: default_style(),
            rust_slang: true,
            preserve_entities: true,
            concise: true,
            temperature: default_temperature(),
            custom_glossary: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranslateConfig {
    #[serde(default = "default_mode")]
    pub mode: String, // "local" | "hybrid" | "custom"
    #[serde(default = "default_ds_policy")]
    pub ds_policy: String, // "smart" | "always"
    #[serde(default = "default_custom_policy")]
    pub custom_policy: String, // "always" | "smart"
    #[serde(default = "default_gateway_url")]
    pub gateway_url: String,
    #[serde(default = "default_true")]
    pub cloud_enabled: bool,
    #[serde(default = "default_threshold")]
    pub router_threshold: f64,
    #[serde(default = "default_custom_base_url")]
    pub custom_base_url: String,
    #[serde(default = "default_custom_model")]
    pub custom_model: String,
    #[serde(default)]
    pub custom_api_key_enc: String,
    #[serde(default)]
    pub prefs: TranslatePrefsConfig,
}

impl Default for TranslateConfig {
    fn default() -> Self {
        Self {
            mode: default_mode(),
            ds_policy: default_ds_policy(),
            custom_policy: default_custom_policy(),
            gateway_url: default_gateway_url(),
            cloud_enabled: true,
            router_threshold: default_threshold(),
            custom_base_url: default_custom_base_url(),
            custom_model: default_custom_model(),
            custom_api_key_enc: String::new(),
            prefs: TranslatePrefsConfig::default(),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranslateConfigPublic {
    pub mode: String,
    pub ds_policy: String,
    pub custom_policy: String,
    pub gateway_url: String,
    pub cloud_enabled: bool,
    pub router_threshold: f64,
    pub custom_base_url: String,
    pub custom_model: String,
    pub has_custom_api_key: bool,
    pub masked_custom_api_key: String,
    pub dpapi_protected: bool,
    pub prefs: TranslatePrefsConfig,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct TranslateConfigPatch {
    pub mode: Option<String>,
    pub ds_policy: Option<String>,
    pub custom_policy: Option<String>,
    pub gateway_url: Option<String>,
    pub cloud_enabled: Option<bool>,
    pub router_threshold: Option<f64>,
    pub custom_base_url: Option<String>,
    pub custom_model: Option<String>,
    pub custom_api_key: Option<String>,
    pub clear_custom_api_key: Option<bool>,
    pub prefs: Option<TranslatePrefsConfig>,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct UnifiedTranslateRequest {
    pub text: String,
    #[serde(default)]
    pub source_lang: Option<String>,
    #[serde(default = "default_target_lang")]
    pub target_lang: String,
    #[serde(default)]
    pub mode: Option<String>,
    #[serde(default)]
    pub ds_policy: Option<String>,
    #[serde(default)]
    pub custom_policy: Option<String>,
    #[serde(default)]
    pub bidirectional_zh_en: Option<bool>,
    #[serde(default)]
    pub options: Option<TranslateOptions>,
}

fn default_target_lang() -> String {
    "zh-CN".to_string()
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnifiedTranslateResult {
    pub ok: bool,
    pub source_text: String,
    pub translated_text: String,
    pub source_lang: String,
    pub target_lang: String,
    pub route: String, // "l0" | "local_v3" | "cloud" | "hybrid_cloud" | "custom" | "hybrid_custom"
    pub latency_ms: u64,
    pub p_cloud: f64,
    pub fallback_used: bool,
    pub protected_entities: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CustomApiTestRequest {
    pub base_url: Option<String>,
    pub api_key: Option<String>,
    pub model: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomApiTestResult {
    pub ok: bool,
    pub endpoint: String,
    pub model: String,
    pub translated_text: String,
    pub latency_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[cfg(windows)]
#[repr(C)]
struct CryptIntegerBlob {
    cb_data: u32,
    pb_data: *mut u8,
}

#[cfg(windows)]
#[link(name = "crypt32")]
extern "system" {
    fn CryptProtectData(
        p_data_in: *const CryptIntegerBlob,
        sz_data_descr: *const u16,
        p_optional_entropy: *const CryptIntegerBlob,
        pv_reserved: *mut core::ffi::c_void,
        p_prompt_struct: *const core::ffi::c_void,
        dw_flags: u32,
        p_data_out: *mut CryptIntegerBlob,
    ) -> i32;
    fn CryptUnprotectData(
        p_data_in: *const CryptIntegerBlob,
        ppsz_data_descr: *mut *mut u16,
        p_optional_entropy: *const CryptIntegerBlob,
        pv_reserved: *mut core::ffi::c_void,
        p_prompt_struct: *const core::ffi::c_void,
        dw_flags: u32,
        p_data_out: *mut CryptIntegerBlob,
    ) -> i32;
}

#[cfg(windows)]
#[link(name = "kernel32")]
extern "system" {
    fn LocalFree(hmem: *mut core::ffi::c_void) -> *mut core::ffi::c_void;
}

#[cfg(windows)]
const CRYPTPROTECT_UI_FORBIDDEN: u32 = 0x1;

#[cfg(windows)]
pub fn dpapi_encrypt_secret(plain: &str) -> Result<String, String> {
    let trimmed = plain.trim();
    if trimmed.is_empty() {
        return Ok(String::new());
    }
    let bytes = trimmed.as_bytes();
    let input = CryptIntegerBlob {
        cb_data: bytes.len() as u32,
        pb_data: bytes.as_ptr() as *mut u8,
    };
    let mut output = CryptIntegerBlob {
        cb_data: 0,
        pb_data: std::ptr::null_mut(),
    };
    let ok = unsafe {
        CryptProtectData(
            &input,
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null_mut(),
            std::ptr::null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        )
    };
    if ok == 0 || output.pb_data.is_null() {
        return Err("Windows DPAPI 加密 API Key 失败".to_string());
    }
    let cipher = unsafe { std::slice::from_raw_parts(output.pb_data, output.cb_data as usize) }.to_vec();
    unsafe { LocalFree(output.pb_data as _) };
    Ok(STANDARD.encode(cipher))
}

#[cfg(windows)]
pub fn dpapi_decrypt_secret(encoded: &str) -> Result<String, String> {
    let clean = encoded.trim();
    if clean.is_empty() {
        return Ok(String::new());
    }
    let mut raw = STANDARD
        .decode(clean)
        .map_err(|_| "API Key 密文格式无效".to_string())?;
    let input = CryptIntegerBlob {
        cb_data: raw.len() as u32,
        pb_data: raw.as_mut_ptr(),
    };
    let mut output = CryptIntegerBlob {
        cb_data: 0,
        pb_data: std::ptr::null_mut(),
    };
    let ok = unsafe {
        CryptUnprotectData(
            &input,
            std::ptr::null_mut(),
            std::ptr::null(),
            std::ptr::null_mut(),
            std::ptr::null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        )
    };
    if ok == 0 || output.pb_data.is_null() {
        return Err("Windows DPAPI 解密 API Key 失败".to_string());
    }
    let plain_bytes =
        unsafe { std::slice::from_raw_parts(output.pb_data, output.cb_data as usize) }.to_vec();
    unsafe { LocalFree(output.pb_data as _) };
    String::from_utf8(plain_bytes).map_err(|_| "解密后的 API Key 不是有效 UTF-8".to_string())
}

#[cfg(not(windows))]
pub fn dpapi_encrypt_secret(plain: &str) -> Result<String, String> {
    let trimmed = plain.trim();
    if trimmed.is_empty() {
        return Ok(String::new());
    }
    Ok(STANDARD.encode(trimmed.as_bytes()))
}

#[cfg(not(windows))]
pub fn dpapi_decrypt_secret(encoded: &str) -> Result<String, String> {
    let clean = encoded.trim();
    if clean.is_empty() {
        return Ok(String::new());
    }
    let bytes = STANDARD
        .decode(clean)
        .map_err(|_| "API Key 编码格式无效".to_string())?;
    String::from_utf8(bytes).map_err(|_| "API Key 不是有效 UTF-8".to_string())
}

pub fn mask_api_key(plain: &str) -> String {
    let s = plain.trim();
    if s.is_empty() {
        return String::new();
    }
    let chars: Vec<char> = s.chars().collect();
    if chars.len() <= 8 {
        let head: String = chars.iter().take(2).collect();
        return format!("{head}••••");
    }
    let head: String = chars.iter().take(5).collect();
    let tail: String = chars.iter().skip(chars.len() - 4).collect();
    format!("{head}••••{tail}")
}

pub fn normalize_chat_completions_url(raw: &str) -> Result<String, String> {
    let clean = raw.trim().trim_end_matches('/');
    if clean.is_empty() {
        return Err("请先填写自定义 API Base URL".to_string());
    }
    let parsed = url::Url::parse(clean).map_err(|_| "自定义 API 地址格式无效".to_string())?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
        return Err("自定义 API 地址必须以 http:// 或 https:// 开头".to_string());
    }
    if clean.ends_with("/chat/completions") {
        return Ok(clean.to_string());
    }
    let path = parsed.path().trim_end_matches('/');
    if path.is_empty() {
        Ok(format!("{clean}/v1/chat/completions"))
    } else {
        Ok(format!("{clean}/chat/completions"))
    }
}

fn is_loopback_endpoint(endpoint_url: &str) -> bool {
    url::Url::parse(endpoint_url)
        .ok()
        .and_then(|u| u.host_str().map(|h| h.to_ascii_lowercase()))
        .is_some_and(|h| h == "127.0.0.1" || h == "localhost" || h == "::1")
}

fn normalize_gateway(raw: &str) -> String {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() || trimmed == "http://127.0.0.1:8799" {
        DEFAULT_GATEWAY_URL.to_string()
    } else {
        trimmed.to_string()
    }
}

fn normalize_mode_and_ds(mut cfg: TranslateConfig) -> TranslateConfig {
    // 兼容旧配置 tier="cloud" -> 迁移为 mode="hybrid", ds_policy="always"
    if cfg.mode == "cloud" {
        cfg.mode = "hybrid".to_string();
        cfg.ds_policy = "always".to_string();
    }
    if !matches!(cfg.mode.as_str(), "local" | "hybrid" | "custom") {
        cfg.mode = "hybrid".to_string();
    }
    if !matches!(cfg.ds_policy.as_str(), "smart" | "always") {
        cfg.ds_policy = "smart".to_string();
    }
    if !matches!(cfg.custom_policy.as_str(), "always" | "smart") {
        cfg.custom_policy = "always".to_string();
    }
    cfg.gateway_url = normalize_gateway(&cfg.gateway_url);
    cfg.router_threshold = if cfg.router_threshold.is_finite() {
        cfg.router_threshold.clamp(0.10, 0.80)
    } else {
        0.30
    };
    let custom_base = cfg.custom_base_url.trim();
    cfg.custom_base_url = if custom_base.is_empty() {
        DEFAULT_CUSTOM_BASE_URL.to_string()
    } else {
        custom_base.trim_end_matches('/').to_string()
    };
    let custom_model = cfg.custom_model.trim();
    cfg.custom_model = if custom_model.is_empty() {
        DEFAULT_CUSTOM_MODEL.to_string()
    } else {
        custom_model.chars().take(96).collect()
    };
    cfg.prefs.temperature = if cfg.prefs.temperature.is_finite() {
        cfg.prefs.temperature.clamp(0.0, 0.7)
    } else {
        0.1
    };
    if !matches!(
        cfg.prefs.style.as_str(),
        "tactical" | "casual" | "literal" | "polite"
    ) {
        cfg.prefs.style = "tactical".to_string();
    }
    cfg.prefs.custom_glossary.truncate(12);
    cfg
}

fn l0_fast_lookup(clean: &str, target_lang: &str) -> Option<String> {
    let trimmed = clean.trim();
    let key = trimmed.to_ascii_lowercase();
    let key_no_punct = key.trim_end_matches(['.', '!', '?', '。', '！', '？']).trim();
    let short_tgt = match target_lang {
        "zh-CN" | "zh" => "zh",
        other => other,
    };
    let mapped = match key_no_punct {
        "gg" => Some(("gg", "gg", "gg")),
        "ez" => Some(("ez", "ez", "ez")),
        "wp" => Some(("wp", "wp", "wp")),
        "ty" | "thx" => Some(("谢谢", key_no_punct, "спс")),
        "np" => Some(("没事", "np", "нз")),
        "omw" => Some(("在路上", "on my way", "уже иду")),
        "afk" => Some(("暂离", "afk", "афк")),
        "brb" => Some(("马上回来", "brb", "скоро вернусь")),
        "c4" => Some(("C4 炸药", "C4", "сишка")),
        "tc" => Some(("领地柜 (TC)", "TC", "шкаф (TC)")),
        "fob" => Some(("前线基地 (FOB)", "FOB", "ФОБ")),
        "wait rocket" | "wait rockets" | "等火箭" => {
            Some(("等火箭", "wait rocket", "жди ракету"))
        }
        "give leader" | "pass leader" | "给队长" => {
            Some(("给队长", "give leader", "дай лидера"))
        }
        "foundy wipe" | "foundation wipe" | "连地基拆平" => {
            Some(("连地基拆平", "foundy wipe", "снести в фундамент"))
        }
        "take bed" | "带床" => Some(("带床", "take bed", "возьми кровать")),
        "take bag" | "带睡袋" => Some(("带睡袋", "take bag", "возьми спальник")),
        "f1 kill" | "imma f1" | "按f1自杀回城" => {
            Some(("按F1自杀回城", "F1 kill", "ф1 килл"))
        }
        "depo" | "depo loot" | "存物资" => Some(("存物资", "depo", "депнуть")),
        _ => None,
    };
    if let Some((zh, en, ru)) = mapped {
        return Some(match short_tgt {
            "zh" => zh.to_string(),
            "en" => en.to_string(),
            "ru" => ru.to_string(),
            _ => en.to_string(),
        });
    }

    // 纯地图网格坐标（支持单/双字母如 M14 / AC12）或纯 4 位门密码（如 1234）直接原样透传
    if is_map_grid_token(trimmed) {
        return Some(trimmed.to_ascii_uppercase());
    }
    let b = trimmed.as_bytes();
    let is_pin = b.len() == 4 && b.iter().all(|c| c.is_ascii_digit());
    if is_pin {
        return Some(trimmed.to_string());
    }
    None
}

/// 判断是否为单/双字母 + 1~3 位数字的 Rust 地图网格（排除 C4 / T1~T3 / F1 等常见非网格缩写）
fn is_map_grid_token(clean: &str) -> bool {
    let b = clean.as_bytes();
    if !(2..=5).contains(&b.len()) {
        return false;
    }
    let alpha_len = b.iter().take_while(|c| c.is_ascii_alphabetic()).count();
    let digit_len = b.len() - alpha_len;
    if !(1..=2).contains(&alpha_len) || !(1..=3).contains(&digit_len) {
        return false;
    }
    if !b[alpha_len..].iter().all(|c| c.is_ascii_digit()) {
        return false;
    }
    let low = clean.to_ascii_lowercase();
    !matches!(low.as_str(), "c4" | "t1" | "t2" | "t3" | "f1" | "m2" | "m9" | "b4")
}

/// 判定输入是否为无需调用大模型的噪声、短码、坐标、密码或闲聊寒暄（命中时直接原样透传或跳过）
pub fn is_skippable_noise(text: &str, auto_chat: bool) -> bool {
    let clean = text.trim();
    if clean.is_empty() {
        return true;
    }

    // 1. 纯符号或重复标点/竖线（不含任何字母、数字、汉字、假名、韩文、西里尔）
    let has_meaningful_char = clean.chars().any(|c| {
        c.is_ascii_alphanumeric()
            || ('\u{4e00}'..='\u{9fff}').contains(&c)
            || ('\u{3040}'..='\u{30ff}').contains(&c)
            || ('\u{ac00}'..='\u{d7af}').contains(&c)
            || ('\u{0400}'..='\u{04ff}').contains(&c)
    });
    if !has_meaningful_char {
        return true;
    }

    // 2. 纯 Rust 表情短码 ^:[A-Za-z0-9_+-]{2,24}:$
    if clean.starts_with(':') && clean.ends_with(':') && clean.len() >= 4 {
        let inner = &clean[1..clean.len() - 1];
        if (2..=24).contains(&inner.len())
            && inner
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'+' | b'-'))
        {
            return true;
        }
    }

    // 3. 10~20 位纯数字 SteamID，或 1~8 位纯数字门密码
    if clean.bytes().all(|b| b.is_ascii_digit())
        && ((10..=20).contains(&clean.len()) || (1..=8).contains(&clean.len()))
    {
        return true;
    }

    // 4. 纯地图网格（如 M14、AC12）
    if is_map_grid_token(clean) {
        return true;
    }

    // 5. 纯 URL 或纯 @mention
    let has_ws = clean.chars().any(char::is_whitespace);
    if !has_ws {
        let low = clean.to_ascii_lowercase();
        if low.starts_with("http://") || low.starts_with("https://") || low.starts_with("www.") {
            return true;
        }
        if clean.starts_with('@') && clean.chars().count() >= 2 {
            return true;
        }
    }

    // 6. auto_chat 模式下跳过聊天指令与极简寒暄/手抖词
    if auto_chat {
        if clean.starts_with('.') || clean.starts_with('/') {
            return true;
        }
        let normalized = clean
            .to_ascii_lowercase()
            .trim_end_matches(['!', '?', '.', '~', '！', '？', '。'])
            .to_string();
        if matches!(
            normalized.as_str(),
            "yes"
                | "no"
                | "ok"
                | "okay"
                | "k"
                | "thx"
                | "ty"
                | "gg"
                | "ez"
                | "wp"
                | "np"
                | "bro"
                | "sry"
                | "sorry"
                | "lol"
                | "lmao"
                | "xd"
                | "oik"
                | "goodnoight"
        ) {
            return true;
        }
    }

    false
}

/// 当英文原文明确说 bed/beds 且未出现 bag/sleeping 时，修正中文译文误译为“睡袋”的情况
pub fn postprocess_bed_vs_bag(src: &str, dst: &str, target_lang: &str) -> String {
    if !matches!(target_lang.trim(), "zh-CN" | "zh") {
        return dst.to_string();
    }
    if !dst.contains("睡袋") {
        return dst.to_string();
    }
    let words: Vec<String> = src
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|w| !w.is_empty())
        .map(|w| w.to_ascii_lowercase())
        .collect();
    let has_bed = words.iter().any(|w| w == "bed" || w == "beds");
    let has_bag = words
        .iter()
        .any(|w| w == "bag" || w == "bags" || w == "sleeping");
    if has_bed && !has_bag {
        dst.replace("睡袋", "床")
    } else {
        dst.to_string()
    }
}

/// 提取原文中需要校验保留的独立数字（排除字母紧邻的坐标/型号如 M14、F1、C4、AK47 及小数/时间）
fn extract_standalone_numbers(src: &str) -> Vec<String> {
    let chars: Vec<char> = src.chars().collect();
    let mut nums = Vec::new();
    let mut i = 0usize;
    while i < chars.len() {
        if chars[i].is_ascii_digit() {
            let start = i;
            while i < chars.len() && chars[i].is_ascii_digit() {
                i += 1;
            }
            let prev = if start > 0 { Some(chars[start - 1]) } else { None };
            let next = if i < chars.len() { Some(chars[i]) } else { None };
            let attached_to_word = prev.is_some_and(|c| c.is_ascii_alphabetic() || matches!(c, '.' | ':' | '-'))
                || next.is_some_and(|c| matches!(c, '.' | ':'));
            if !attached_to_word {
                let token: String = chars[start..i].iter().collect();
                if !nums.contains(&token) {
                    nums.push(token);
                }
            }
        } else {
            i += 1;
        }
    }
    nums
}

fn number_token_matches_dst(num_str: &str, dst: &str, dst_lower: &str) -> bool {
    if dst.contains(num_str) {
        return true;
    }
    let Ok(n) = num_str.parse::<u64>() else {
        return true;
    };
    let zh_digit = |d: u64| -> &'static [&'static str] {
        match d {
            0 => &["零", "〇", "zero"],
            1 => &["一", "壹", "两", "one"],
            2 => &["二", "两", "贰", "two"],
            3 => &["三", "叁", "three"],
            4 => &["四", "肆", "four"],
            5 => &["五", "伍", "five"],
            6 => &["六", "陆", "six"],
            7 => &["七", "柒", "seven"],
            8 => &["八", "捌", "eight"],
            9 => &["九", "玖", "nine"],
            _ => &[],
        }
    };
    if n < 10 {
        return zh_digit(n).iter().any(|w| dst_lower.contains(w));
    }
    if n == 10 {
        return ["十", "拾", "ten"].iter().any(|w| dst_lower.contains(w));
    }
    if n < 100 {
        let tens = n / 10;
        let ones = n % 10;
        let en_tens = match tens {
            2 => "twenty",
            3 => "thirty",
            4 => "forty",
            5 => "fifty",
            6 => "sixty",
            7 => "seventy",
            8 => "eighty",
            9 => "ninety",
            _ => "ten",
        };
        if dst_lower.contains(en_tens) {
            return true;
        }
        return (tens == 1 || zh_digit(tens).iter().any(|w| dst.contains(w)))
            && dst.contains('十')
            && (ones == 0 || zh_digit(ones).iter().any(|w| dst.contains(w)));
    }
    if n == 100 {
        return ["一百", "百", "hundred"].iter().any(|w| dst_lower.contains(w));
    }
    if n < 1000 && n.is_multiple_of(100) {
        let h = n / 100;
        return dst_lower.contains("hundred")
            || (dst.contains('百') && zh_digit(h).iter().any(|w| dst.contains(w)));
    }
    if n == 1000 {
        return ["一千", "千", "1k", "thousand"]
            .iter()
            .any(|w| dst_lower.contains(w));
    }
    if n < 10000 && n.is_multiple_of(1000) {
        let k = n / 1000;
        let k_tag = format!("{k}k");
        return dst_lower.contains(&k_tag)
            || dst_lower.contains("thousand")
            || (dst.contains('千') && zh_digit(k).iter().any(|w| dst.contains(w)));
    }
    if n == 10000 {
        return ["一万", "万", "1w", "10k"]
            .iter()
            .any(|w| dst_lower.contains(w));
    }
    if n.is_multiple_of(10000) {
        let w_num = n / 10000;
        let w_tag = format!("{w_num}w");
        let k_tag = format!("{}k", n / 1000);
        return dst_lower.contains(&w_tag)
            || dst_lower.contains(&k_tag)
            || (dst.contains('万') && zh_digit(w_num).iter().any(|w| dst.contains(w)));
    }
    false
}

/// 翻译结果质检：拦截未翻译复读、严重长度膨胀或关键数字丢失（防止小模型胡言乱语写入缓存）
pub fn validate_translation_quality(src: &str, dst: &str, target_lang: &str) -> bool {
    let src_clean = src.trim();
    let dst_clean = dst.trim();
    if dst_clean.is_empty() || translation_looks_untranslated(src_clean, dst_clean, target_lang) {
        return false;
    }

    let src_chars = src_clean.chars().count();
    let dst_chars = dst_clean.chars().count();
    let is_en_from_zh = target_lang.trim() == "en" && contains_cjk(src_clean);
    let max_len = if is_en_from_zh {
        (src_chars * 6).max(src_chars + 120)
    } else if matches!(target_lang.trim(), "zh-CN" | "zh") {
        (src_chars * 4).max(src_chars + 80)
    } else {
        (src_chars * 6).max(src_chars + 120)
    };
    if dst_chars > max_len {
        return false;
    }

    let nums = extract_standalone_numbers(src_clean);
    if !nums.is_empty() {
        let dst_lower = dst_clean.to_lowercase();
        for n in nums {
            if !number_token_matches_dst(&n, dst_clean, &dst_lower) {
                return false;
            }
        }
    }

    true
}

fn gateway_error_message(code: Option<&str>, status: u16) -> String {
    match code.unwrap_or("") {
        "paused_by_admin" => "服务端管理员已暂停云端 DS 翻译".to_string(),
        "kill_switch" => "服务端云端 DS 翻译总开关已关闭".to_string(),
        "daily_budget_exhausted" => "服务端今日云端 DS 翻译额度已用完".to_string(),
        "upstream_not_configured" => "服务端未配置 DS_API_KEY 密钥".to_string(),
        "rate_limit_exceeded" => "请求过于频繁，请稍候再试".to_string(),
        "upstream_timeout" => "云端 DS API 翻译超时，请重试".to_string(),
        _ => format!("官方 DS API 服务返回异常 (HTTP {status})"),
    }
}

fn strip_reasoning_tags(raw: &str) -> String {
    let mut s = raw.trim().to_string();
    if let Some(end_idx) = s.find("</think>") {
        let before = s[..s.find("<think>").unwrap_or(0)].trim();
        let after = s[end_idx + "</think>".len()..].trim();
        s = if !after.is_empty() {
            after.to_string()
        } else {
            before.to_string()
        };
    }
    sanitize_local_translation(&s)
}

fn contains_cjk(s: &str) -> bool {
    s.chars().any(|c| ('\u{4e00}'..='\u{9fff}').contains(&c))
}

fn contains_ja_ko(s: &str) -> bool {
    s.chars()
        .any(|c| ('\u{3040}'..='\u{30ff}').contains(&c) || ('\u{ac00}'..='\u{d7af}').contains(&c))
}

#[derive(Clone)]
struct CachedTranslation {
    translated_text: String,
    source_lang: String,
    route: String,
    p_cloud: f64,
    protected_entities: Vec<String>,
}

struct GatewayCallCtx<'a> {
    clean: &'a str,
    source_lang: &'a str,
    target_lang: &'a str,
    opts: &'a TranslateOptions,
    gateway_url: &'a str,
    route_label: &'a str,
    fallback_used: bool,
}

struct CustomApiCallCtx<'a> {
    clean: &'a str,
    source_lang: &'a str,
    target_lang: &'a str,
    opts: &'a TranslateOptions,
    base_url: &'a str,
    api_key: &'a str,
    model: &'a str,
    route_label: &'a str,
    fallback_used: bool,
}

/// 判断极短碎片是否不含完整谓语/前缀；仅此时将最后 1 条上文混入缓存键，固定提示/长句不拼上文实现首条后 0ms 秒出
fn context_fingerprint_for_cache(clean: &str, opts: &TranslateOptions) -> String {
    if clean.chars().count() > 18 {
        return String::new();
    }
    let Some(last_ctx) = opts
        .context
        .as_ref()
        .and_then(|ctx| ctx.iter().rev().map(|s| s.trim()).find(|s| !s.is_empty()))
    else {
        return String::new();
    };
    let low = clean.to_ascii_lowercase();
    const COMPLETE_MARKERS: &[&str] = &[
        "wait", "give", "take", "need", "have", "got", "go", "come", "help", "kill", "raid",
        "depo", "foundy", "imma", "dont", "don't", "do ", "is ", "are ", "we ", "you ", "they ",
        "i ", "he ", "she ", "let", "stop", "run", "push", "hold", "watch", "look", "check",
        "bring", "drop", "put", "get", "make", "等", "给", "带", "拿", "要", "有", "去", "来",
        "帮", "杀", "抄", "存", "别", "快", "看", "我们", "你们", "他们", "我",
    ];
    if COMPLETE_MARKERS.iter().any(|m| low.contains(m)) {
        return String::new();
    }
    last_ctx.chars().take(48).collect()
}

fn build_translate_cache_key(
    mode_or_route: &str,
    source_lang: &str,
    target_lang: &str,
    opts: &TranslateOptions,
    clean: &str,
) -> String {
    let style = opts.style.as_deref().unwrap_or("tactical");
    let rust_slang = opts.rust_slang.unwrap_or(true);
    let preserve = opts.preserve_entities.unwrap_or(true);
    let concise = opts.concise.unwrap_or(true);
    let ctx_fp = context_fingerprint_for_cache(clean, opts);
    let glossary_sig = opts
        .custom_glossary
        .as_ref()
        .map(|g| {
            g.iter()
                .map(|e| format!("{}>{}", e.src.as_deref().unwrap_or(""), e.dst.as_deref().unwrap_or("")))
                .collect::<Vec<_>>()
                .join(",")
        })
        .unwrap_or_default();
    let players_sig = opts
        .protected_players
        .as_ref()
        .map(|p| p.join(","))
        .unwrap_or_default();
    format!(
        "{mode_or_route}|{source_lang}|{target_lang}|{style}|{rust_slang}|{preserve}|{concise}|{glossary_sig}|{players_sig}|{ctx_fp}|{clean}"
    )
}

#[derive(Clone)]
pub struct TranslatorService {
    config_file: PathBuf,
    http: reqwest::Client,
    engine: LocalEngineManager,
    config: Arc<Mutex<TranslateConfig>>,
    gateway_tokens: Arc<Mutex<HashMap<String, String>>>,
    cache: Arc<Mutex<VecDeque<(String, CachedTranslation)>>>,
}

impl TranslatorService {
    pub fn new(http: reqwest::Client, engine: LocalEngineManager) -> Self {
        Self::with_data_dir(resolve_default_data_dir(), http, engine)
    }

    pub fn with_data_dir(
        data_dir: PathBuf,
        http: reqwest::Client,
        engine: LocalEngineManager,
    ) -> Self {
        let config_file = data_dir.join("translate-config.json");
        let loaded = fs::read_to_string(&config_file)
            .ok()
            .and_then(|raw| serde_json::from_str::<TranslateConfig>(&raw).ok())
            .map(normalize_mode_and_ds)
            .unwrap_or_default();

        Self {
            config_file,
            http,
            engine,
            config: Arc::new(Mutex::new(loaded)),
            gateway_tokens: Arc::new(Mutex::new(HashMap::new())),
            cache: Arc::new(Mutex::new(VecDeque::with_capacity(TRANSLATE_CACHE_CAP))),
        }
    }

    fn get_cached(&self, key: &str) -> Option<CachedTranslation> {
        let mut guard = self.cache.lock_unpoison();
        if let Some(pos) = guard.iter().position(|(k, _)| k == key) {
            let entry = guard.remove(pos)?;
            let cloned = entry.1.clone();
            guard.push_back(entry);
            return Some(cloned);
        }
        None
    }

    fn put_cached(&self, key: String, val: CachedTranslation) {
        let mut guard = self.cache.lock_unpoison();
        if let Some(pos) = guard.iter().position(|(k, _)| k == &key) {
            guard.remove(pos);
        }
        while guard.len() >= TRANSLATE_CACHE_CAP {
            guard.pop_front();
        }
        guard.push_back((key, val));
    }

    fn persist_config(&self, cfg: &TranslateConfig) {
        if let Some(parent) = self.config_file.parent() {
            let _ = fs::create_dir_all(parent);
        }
        if let Ok(json) = serde_json::to_string_pretty(cfg) {
            let tmp = self.config_file.with_extension("json.tmp");
            if fs::write(&tmp, &json).is_ok() {
                if self.config_file.exists() {
                    let _ = fs::remove_file(&self.config_file);
                }
                if fs::rename(&tmp, &self.config_file).is_err() {
                    let _ = fs::remove_file(&tmp);
                }
            }
        }
    }

    pub fn get_config(&self) -> TranslateConfig {
        self.config.lock_unpoison().clone()
    }

    pub fn get_public_config(&self) -> TranslateConfigPublic {
        let cfg = self.get_config();
        let plain = if cfg.custom_api_key_enc.is_empty() {
            String::new()
        } else {
            dpapi_decrypt_secret(&cfg.custom_api_key_enc).unwrap_or_default()
        };
        TranslateConfigPublic {
            mode: cfg.mode,
            ds_policy: cfg.ds_policy,
            custom_policy: cfg.custom_policy,
            gateway_url: cfg.gateway_url,
            cloud_enabled: cfg.cloud_enabled,
            router_threshold: cfg.router_threshold,
            custom_base_url: cfg.custom_base_url,
            custom_model: cfg.custom_model,
            has_custom_api_key: !plain.is_empty(),
            masked_custom_api_key: mask_api_key(&plain),
            dpapi_protected: cfg!(windows),
            prefs: cfg.prefs,
        }
    }

    pub fn update_config(&self, patch: TranslateConfigPatch) -> Result<TranslateConfigPublic, String> {
        let mut guard = self.config.lock_unpoison();
        let mut next = guard.clone();

        if let Some(mode) = patch.mode {
            next.mode = mode;
        }
        if let Some(ds_policy) = patch.ds_policy {
            next.ds_policy = ds_policy;
        }
        if let Some(custom_policy) = patch.custom_policy {
            next.custom_policy = custom_policy;
        }
        if let Some(gw) = patch.gateway_url {
            next.gateway_url = gw;
        }
        if let Some(cloud_enabled) = patch.cloud_enabled {
            next.cloud_enabled = cloud_enabled;
        }
        if let Some(threshold) = patch.router_threshold {
            next.router_threshold = threshold;
        }
        if let Some(base_url) = patch.custom_base_url {
            next.custom_base_url = base_url;
        }
        if let Some(model) = patch.custom_model {
            next.custom_model = model;
        }
        if patch.clear_custom_api_key.unwrap_or(false) {
            next.custom_api_key_enc.clear();
        } else if let Some(key) = patch.custom_api_key {
            let trimmed = key.trim();
            if !trimmed.is_empty() {
                next.custom_api_key_enc = dpapi_encrypt_secret(trimmed)?;
            }
        }
        if let Some(prefs) = patch.prefs {
            next.prefs = prefs;
        }

        let normalized = normalize_mode_and_ds(next);
        *guard = normalized.clone();
        drop(guard);
        self.persist_config(&normalized);
        Ok(self.get_public_config())
    }

    async fn fetch_gateway_token(&self, gateway_url: &str, force_refresh: bool) -> Result<String, String> {
        if !force_refresh {
            if let Some(tok) = self.gateway_tokens.lock_unpoison().get(gateway_url).cloned() {
                if !tok.is_empty() {
                    return Ok(tok);
                }
            }
        }

        let res = self
            .http
            .post(format!("{gateway_url}/v1/register"))
            .timeout(Duration::from_secs(6))
            .header("Content-Type", "application/json")
            .body("{}")
            .send()
            .await
            .map_err(|_| "无法连接官方 DS API 中转网关".to_string())?;

        let status_code = res.status();
        let status = status_code.as_u16();
        let body: serde_json::Value = res.json().await.unwrap_or_default();
        let token = body["token"].as_str().unwrap_or("").trim().to_string();
        if !status_code.is_success() || token.is_empty() {
            return Err(gateway_error_message(body["error"].as_str(), status));
        }

        self.gateway_tokens
            .lock_unpoison()
            .insert(gateway_url.to_string(), token.clone());
        Ok(token)
    }

    async fn call_gateway_ds(&self, ctx: GatewayCallCtx<'_>) -> Result<UnifiedTranslateResult, String> {
        let GatewayCallCtx {
            clean,
            source_lang,
            target_lang,
            opts,
            gateway_url,
            route_label,
            fallback_used,
        } = ctx;
        let t0 = Instant::now();
        let payload = serde_json::json!({
            "text": clean,
            "sourceLang": source_lang,
            "targetLang": target_lang,
            "options": {
                "sourceLang": source_lang,
                "style": opts.style,
                "rustSlang": opts.rust_slang,
                "preserveEntities": opts.preserve_entities,
                "concise": opts.concise,
                "temperature": opts.temperature,
                "customGlossary": opts.custom_glossary,
                "protectedPlayers": opts.protected_players,
                "context": opts.context,
            }
        });

        let mut token = self.fetch_gateway_token(gateway_url, false).await?;
        let mut res = self
            .http
            .post(format!("{gateway_url}/v1/translate"))
            .timeout(Duration::from_secs(10))
            .header("Authorization", format!("Bearer {token}"))
            .json(&payload)
            .send()
            .await
            .map_err(|e| {
                if e.is_timeout() {
                    "连接官方 DS API 超时，请重试".to_string()
                } else {
                    "无法连接官方 DS API 节点，请检查网络或切换「独立本地」".to_string()
                }
            })?;

        if res.status().as_u16() == 401 {
            token = self.fetch_gateway_token(gateway_url, true).await?;
            res = self
                .http
                .post(format!("{gateway_url}/v1/translate"))
                .timeout(Duration::from_secs(10))
                .header("Authorization", format!("Bearer {token}"))
                .json(&payload)
                .send()
                .await
                .map_err(|_| "重连官方 DS API 节点失败".to_string())?;
        }

        let status = res.status().as_u16();
        let body: serde_json::Value = res.json().await.unwrap_or_default();
        if !(200..300).contains(&status) || !body["ok"].as_bool().unwrap_or(false) {
            return Err(gateway_error_message(body["error"].as_str(), status));
        }

        let raw_translated = body["translatedText"].as_str().unwrap_or("").trim();
        if raw_translated.is_empty() {
            return Err("官方 DS API 返回空译文".to_string());
        }
        let translated = postprocess_bed_vs_bag(clean, raw_translated, target_lang);

        let latency_ms = body["latencyMs"]
            .as_u64()
            .unwrap_or_else(|| t0.elapsed().as_millis().max(1) as u64);
        let preserve = opts.preserve_entities.unwrap_or(true);
        let entities = body["protectedEntities"]
            .as_array()
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| v.as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_else(|| {
                if preserve {
                    extract_protected_entities(clean)
                } else {
                    Vec::new()
                }
            });

        Ok(UnifiedTranslateResult {
            ok: true,
            source_text: clean.to_string(),
            translated_text: translated,
            source_lang: body["sourceLang"]
                .as_str()
                .unwrap_or(source_lang)
                .to_string(),
            target_lang: target_lang.to_string(),
            route: route_label.to_string(),
            latency_ms,
            p_cloud: 1.0,
            fallback_used,
            protected_entities: entities,
            error: None,
        })
    }

    async fn call_custom_openai_api(
        &self,
        ctx: CustomApiCallCtx<'_>,
    ) -> Result<UnifiedTranslateResult, String> {
        let CustomApiCallCtx {
            clean,
            source_lang,
            target_lang,
            opts,
            base_url,
            api_key,
            model,
            route_label,
            fallback_used,
        } = ctx;
        let endpoint = normalize_chat_completions_url(base_url)?;
        let key_clean = api_key.trim();
        if key_clean.is_empty() && !is_loopback_endpoint(&endpoint) {
            return Err("尚未填写自定义 API Key，请在下方「自定义 API 配置」保存密钥".to_string());
        }
        let model_clean = if model.trim().is_empty() {
            DEFAULT_CUSTOM_MODEL
        } else {
            model.trim()
        };

        let explicit_source = if source_lang == "auto" {
            None
        } else {
            Some(source_lang)
        };
        let system_prompt = build_chat_system_prompt(target_lang, explicit_source, opts);
        let temp = opts
            .temperature
            .filter(|t| t.is_finite())
            .unwrap_or(0.1)
            .clamp(0.0, 0.7);

        let payload = serde_json::json!({
            "model": model_clean,
            "temperature": temp,
            "max_tokens": 240,
            "messages": [
                { "role": "system", "content": system_prompt },
                { "role": "user", "content": clean }
            ]
        });

        let t0 = Instant::now();
        let mut req = self
            .http
            .post(&endpoint)
            .timeout(Duration::from_secs(12))
            .header("Content-Type", "application/json");
        if !key_clean.is_empty() {
            req = req.header("Authorization", format!("Bearer {key_clean}"));
        }

        let res = req.json(&payload).send().await.map_err(|e| {
            if e.is_timeout() {
                "自定义 API 请求超时 (12s)".to_string()
            } else {
                format!("无法连接自定义 API 端点：{endpoint}")
            }
        })?;

        let status = res.status().as_u16();
        let parsed: serde_json::Value = res.json().await.unwrap_or_default();
        if !(200..300).contains(&status) {
            let detail = parsed["error"]["message"]
                .as_str()
                .or_else(|| parsed["message"].as_str())
                .unwrap_or("")
                .trim();
            let msg = match status {
                401 => "自定义 API Key 无效或未授权 (401)".to_string(),
                402 => "自定义 API 账户余额不足 (402)".to_string(),
                404 => format!("接口路径或模型「{model_clean}」不存在 (404)"),
                429 => "自定义 API 触发限流或配额耗尽 (429)".to_string(),
                _ if !detail.is_empty() => format!("自定义 API 错误 ({status}): {detail}"),
                _ => format!("自定义 API 返回错误 (HTTP {status})"),
            };
            return Err(msg);
        }

        let raw_content = parsed["choices"][0]["message"]["content"]
            .as_str()
            .unwrap_or("");
        let stripped = strip_reasoning_tags(raw_content);
        if stripped.is_empty() {
            return Err("自定义 API 返回空译文".to_string());
        }
        let translated = postprocess_bed_vs_bag(clean, &stripped, target_lang);

        let detected = detect_source_lang(clean);
        let preserve = opts.preserve_entities.unwrap_or(true);
        Ok(UnifiedTranslateResult {
            ok: true,
            source_text: clean.to_string(),
            translated_text: translated,
            source_lang: if source_lang == "auto" {
                detected.to_string()
            } else {
                source_lang.to_string()
            },
            target_lang: target_lang.to_string(),
            route: route_label.to_string(),
            latency_ms: t0.elapsed().as_millis().max(1) as u64,
            p_cloud: 1.0,
            fallback_used,
            protected_entities: if preserve {
                extract_protected_entities(clean)
            } else {
                Vec::new()
            },
            error: None,
        })
    }

    pub async fn test_custom_api(&self, req: CustomApiTestRequest) -> CustomApiTestResult {
        let cfg = self.get_config();
        let base_url = req
            .base_url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&cfg.custom_base_url)
            .to_string();
        let model = req
            .model
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&cfg.custom_model)
            .to_string();
        let api_key = match req
            .api_key
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(k) => k.to_string(),
            None => dpapi_decrypt_secret(&cfg.custom_api_key_enc).unwrap_or_default(),
        };

        let endpoint = normalize_chat_completions_url(&base_url).unwrap_or_else(|_| base_url.clone());
        let opts = TranslateOptions {
            source_lang: Some("zh-CN".to_string()),
            style: Some(cfg.prefs.style.clone()),
            rust_slang: Some(cfg.prefs.rust_slang),
            preserve_entities: Some(cfg.prefs.preserve_entities),
            concise: Some(cfg.prefs.concise),
            temperature: Some(0.1),
            custom_glossary: Some(cfg.prefs.custom_glossary.clone()),
            protected_players: None,
            context: None,
        };

        match self
            .call_custom_openai_api(CustomApiCallCtx {
                clean: "大油井有人，带红卡",
                source_lang: "zh-CN",
                target_lang: "en",
                opts: &opts,
                base_url: &base_url,
                api_key: &api_key,
                model: &model,
                route_label: "custom",
                fallback_used: false,
            })
            .await
        {
            Ok(res) => CustomApiTestResult {
                ok: true,
                endpoint,
                model,
                translated_text: res.translated_text,
                latency_ms: res.latency_ms,
                error: None,
            },
            Err(err) => CustomApiTestResult {
                ok: false,
                endpoint,
                model,
                translated_text: String::new(),
                latency_ms: 0,
                error: Some(err),
            },
        }
    }

    /// 统一翻译入口：同时服务主页面「翻译」页与游戏内 Rust+ 自动翻译 / `!fy`
    pub async fn translate(&self, req: UnifiedTranslateRequest) -> UnifiedTranslateResult {
        let cfg = self.get_config();
        let clean = req.text.trim();
        let raw_source = req
            .options
            .as_ref()
            .and_then(|o| o.source_lang.clone())
            .or_else(|| req.source_lang.clone())
            .unwrap_or_else(|| "auto".to_string());
        let mut resolved_source = if raw_source.trim().is_empty() {
            "auto".to_string()
        } else {
            raw_source.trim().to_string()
        };
        let mut resolved_target = if req.target_lang.trim().is_empty() {
            "zh-CN".to_string()
        } else {
            req.target_lang.trim().to_string()
        };

        if req.bidirectional_zh_en.unwrap_or(false) {
            if contains_cjk(clean) {
                resolved_source = "zh-CN".to_string();
                resolved_target = "en".to_string();
            } else {
                if resolved_source == "zh-CN" {
                    resolved_source = "auto".to_string();
                }
                resolved_target = "zh-CN".to_string();
            }
        }

        if clean.is_empty() {
            return UnifiedTranslateResult {
                ok: false,
                source_text: req.text,
                translated_text: String::new(),
                source_lang: resolved_source,
                target_lang: resolved_target,
                route: "l0".to_string(),
                latency_ms: 0,
                p_cloud: 0.0,
                fallback_used: false,
                protected_entities: Vec::new(),
                error: Some("输入不能为空".to_string()),
            };
        }

        let mut opts = req.options.unwrap_or_else(|| TranslateOptions {
            source_lang: Some(resolved_source.clone()),
            style: Some(cfg.prefs.style.clone()),
            rust_slang: Some(cfg.prefs.rust_slang),
            preserve_entities: Some(cfg.prefs.preserve_entities),
            concise: Some(cfg.prefs.concise),
            temperature: Some(cfg.prefs.temperature),
            custom_glossary: Some(cfg.prefs.custom_glossary.clone()),
            protected_players: None,
            context: None,
        });
        opts.source_lang = Some(resolved_source.clone());

        let preserve = opts.preserve_entities.unwrap_or(true);
        if let Some(l0_text) = l0_fast_lookup(clean, &resolved_target) {
            return UnifiedTranslateResult {
                ok: true,
                source_text: clean.to_string(),
                translated_text: l0_text,
                source_lang: resolved_source,
                target_lang: resolved_target,
                route: "l0".to_string(),
                latency_ms: 1,
                p_cloud: 0.0,
                fallback_used: false,
                protected_entities: if preserve {
                    extract_protected_entities(clean)
                } else {
                    Vec::new()
                },
                error: None,
            };
        }

        // 纯符号 / 纯表情短码 / SteamID / 双字母网格 / URL / @mention 直接原样透传，绝不送给大模型以防串译
        if is_skippable_noise(clean, false) {
            return UnifiedTranslateResult {
                ok: true,
                source_text: clean.to_string(),
                translated_text: clean.to_string(),
                source_lang: resolved_source,
                target_lang: resolved_target,
                route: "l0".to_string(),
                latency_ms: 0,
                p_cloud: 0.0,
                fallback_used: false,
                protected_entities: if preserve {
                    extract_protected_entities(clean)
                } else {
                    Vec::new()
                },
                error: None,
            };
        }

        let requested_mode = req.mode.as_deref().unwrap_or(&cfg.mode);
        let mode = match requested_mode {
            "local" | "hybrid" | "custom" => requested_mode,
            "cloud" => "hybrid",
            _ => "hybrid",
        };
        let ds_policy = if requested_mode == "cloud" {
            "always"
        } else {
            req.ds_policy.as_deref().unwrap_or(&cfg.ds_policy)
        };
        let custom_policy = req.custom_policy.as_deref().unwrap_or(&cfg.custom_policy);
        let active_model_tag = self.engine.active_model_filename();
        let policy_tag = match mode {
            "hybrid" => format!("hybrid:{ds_policy}:{active_model_tag}"),
            "custom" => format!("custom:{custom_policy}:{active_model_tag}"),
            _ => format!("local:{active_model_tag}"),
        };
        let cache_key = build_translate_cache_key(
            &policy_tag,
            &resolved_source,
            &resolved_target,
            &opts,
            clean,
        );
        if let Some(hit) = self.get_cached(&cache_key) {
            return UnifiedTranslateResult {
                ok: true,
                source_text: clean.to_string(),
                translated_text: hit.translated_text,
                source_lang: hit.source_lang,
                target_lang: resolved_target,
                route: hit.route,
                latency_ms: 0,
                p_cloud: hit.p_cloud,
                fallback_used: false,
                protected_entities: hit.protected_entities,
                error: None,
            };
        }

        let is_ja_ko = contains_ja_ko(clean)
            || matches!(resolved_source.as_str(), "ja" | "ko")
            || matches!(resolved_target.as_str(), "ja" | "ko");

        let result = match mode {
            "local" => match self.engine.translate_local(clean, &resolved_target, &opts).await {
                Ok(data) => {
                    let fixed = postprocess_bed_vs_bag(clean, &data.translated_text, &resolved_target);
                    UnifiedTranslateResult {
                        ok: true,
                        source_text: data.source_text,
                        translated_text: fixed,
                        source_lang: data.source_lang,
                        target_lang: data.target_lang,
                        route: data.route,
                        latency_ms: data.latency_ms,
                        p_cloud: data.p_cloud,
                        fallback_used: false,
                        protected_entities: data.protected_entities,
                        error: None,
                    }
                }
                Err((_, code)) => UnifiedTranslateResult {
                    ok: false,
                    source_text: clean.to_string(),
                    translated_text: String::new(),
                    source_lang: resolved_source.clone(),
                    target_lang: resolved_target.clone(),
                    route: "local_v3".to_string(),
                    latency_ms: 0,
                    p_cloud: 0.0,
                    fallback_used: false,
                    protected_entities: Vec::new(),
                    error: Some(local_err_message(code)),
                },
            },
            "hybrid" => {
                if ds_policy == "always" {
                    if !cfg.cloud_enabled {
                        return failed_result(
                            clean,
                            resolved_source,
                            resolved_target,
                            "cloud",
                            "官方 DS API 已关闭，请在下方「DS API 优化控制」开启或切换策略",
                        );
                    }
                    match self
                        .call_gateway_ds(GatewayCallCtx {
                            clean,
                            source_lang: &resolved_source,
                            target_lang: &resolved_target,
                            opts: &opts,
                            gateway_url: &cfg.gateway_url,
                            route_label: "cloud",
                            fallback_used: false,
                        })
                        .await
                    {
                        Ok(res) => res,
                        Err(err) => {
                            failed_result(clean, resolved_source.clone(), resolved_target.clone(), "cloud", &err)
                        }
                    }
                } else if is_ja_ko && cfg.cloud_enabled {
                    // ds_policy == "smart": 日韩语种自动交由 DS API 精译
                    match self
                        .call_gateway_ds(GatewayCallCtx {
                            clean,
                            source_lang: &resolved_source,
                            target_lang: &resolved_target,
                            opts: &opts,
                            gateway_url: &cfg.gateway_url,
                            route_label: "hybrid_cloud",
                            fallback_used: true,
                        })
                        .await
                    {
                        Ok(res) => res,
                        Err(err) => failed_result(
                            clean,
                            resolved_source.clone(),
                            resolved_target.clone(),
                            "hybrid_cloud",
                            &err,
                        ),
                    }
                } else {
                    match self.engine.translate_local(clean, &resolved_target, &opts).await {
                        Ok(local_res) => {
                            let local_text = postprocess_bed_vs_bag(
                                clean,
                                &local_res.translated_text,
                                &resolved_target,
                            );
                            let bad_local = !validate_translation_quality(
                                clean,
                                &local_text,
                                &resolved_target,
                            );
                            if !bad_local && local_res.p_cloud < cfg.router_threshold {
                                UnifiedTranslateResult {
                                    ok: true,
                                    source_text: local_res.source_text,
                                    translated_text: local_text,
                                    source_lang: local_res.source_lang,
                                    target_lang: local_res.target_lang,
                                    route: local_res.route,
                                    latency_ms: local_res.latency_ms,
                                    p_cloud: local_res.p_cloud,
                                    fallback_used: false,
                                    protected_entities: local_res.protected_entities,
                                    error: None,
                                }
                            } else if cfg.cloud_enabled {
                                match self
                                    .call_gateway_ds(GatewayCallCtx {
                                        clean,
                                        source_lang: &resolved_source,
                                        target_lang: &resolved_target,
                                        opts: &opts,
                                        gateway_url: &cfg.gateway_url,
                                        route_label: "hybrid_cloud",
                                        fallback_used: true,
                                    })
                                    .await
                                {
                                    Ok(cloud_res) => cloud_res,
                                    Err(_) if !bad_local => UnifiedTranslateResult {
                                        ok: true,
                                        source_text: local_res.source_text,
                                        translated_text: local_text,
                                        source_lang: local_res.source_lang,
                                        target_lang: local_res.target_lang,
                                        route: local_res.route,
                                        latency_ms: local_res.latency_ms,
                                        p_cloud: local_res.p_cloud,
                                        fallback_used: false,
                                        protected_entities: local_res.protected_entities,
                                        error: None,
                                    },
                                    Err(err) => failed_result(
                                        clean,
                                        resolved_source.clone(),
                                        resolved_target.clone(),
                                        "hybrid_cloud",
                                        &err,
                                    ),
                                }
                            } else if bad_local {
                                failed_result(
                                    clean,
                                    resolved_source.clone(),
                                    resolved_target.clone(),
                                    "hybrid_cloud",
                                    "本机模型对该句把握不足且官方 DS API 已关闭，请开启 DS API 优化",
                                )
                            } else {
                                UnifiedTranslateResult {
                                    ok: true,
                                    source_text: local_res.source_text,
                                    translated_text: local_text,
                                    source_lang: local_res.source_lang,
                                    target_lang: local_res.target_lang,
                                    route: local_res.route,
                                    latency_ms: local_res.latency_ms,
                                    p_cloud: local_res.p_cloud,
                                    fallback_used: false,
                                    protected_entities: local_res.protected_entities,
                                    error: None,
                                }
                            }
                        }
                        Err((_, code)) => {
                            if cfg.cloud_enabled {
                                match self
                                    .call_gateway_ds(GatewayCallCtx {
                                        clean,
                                        source_lang: &resolved_source,
                                        target_lang: &resolved_target,
                                        opts: &opts,
                                        gateway_url: &cfg.gateway_url,
                                        route_label: "hybrid_cloud",
                                        fallback_used: true,
                                    })
                                    .await
                                {
                                    Ok(res) => res,
                                    Err(err) => failed_result(
                                        clean,
                                        resolved_source.clone(),
                                        resolved_target.clone(),
                                        "hybrid_cloud",
                                        &err,
                                    ),
                                }
                            } else {
                                failed_result(
                                    clean,
                                    resolved_source.clone(),
                                    resolved_target.clone(),
                                    "local_v3",
                                    &local_err_message(code),
                                )
                            }
                        }
                    }
                }
            }
            "custom" => {
                let api_key = match dpapi_decrypt_secret(&cfg.custom_api_key_enc) {
                    Ok(k) => k,
                    Err(err) => {
                        return failed_result(clean, resolved_source, resolved_target, "custom", &err);
                    }
                };
                let mut smart_res: Option<UnifiedTranslateResult> = None;
                if custom_policy == "smart" && !is_ja_ko {
                    if let Ok(local_res) = self.engine.translate_local(clean, &resolved_target, &opts).await {
                        let local_text = postprocess_bed_vs_bag(
                            clean,
                            &local_res.translated_text,
                            &resolved_target,
                        );
                        let bad_local = !validate_translation_quality(
                            clean,
                            &local_text,
                            &resolved_target,
                        );
                        if !bad_local && local_res.p_cloud < cfg.router_threshold {
                            smart_res = Some(UnifiedTranslateResult {
                                ok: true,
                                source_text: local_res.source_text,
                                translated_text: local_text,
                                source_lang: local_res.source_lang,
                                target_lang: local_res.target_lang,
                                route: local_res.route,
                                latency_ms: local_res.latency_ms,
                                p_cloud: local_res.p_cloud,
                                fallback_used: false,
                                protected_entities: local_res.protected_entities,
                                error: None,
                            });
                        } else {
                            smart_res = Some(
                                match self
                                    .call_custom_openai_api(CustomApiCallCtx {
                                        clean,
                                        source_lang: &resolved_source,
                                        target_lang: &resolved_target,
                                        opts: &opts,
                                        base_url: &cfg.custom_base_url,
                                        api_key: &api_key,
                                        model: &cfg.custom_model,
                                        route_label: "hybrid_custom",
                                        fallback_used: true,
                                    })
                                    .await
                                {
                                    Ok(custom_res) => custom_res,
                                    Err(_) if !bad_local => UnifiedTranslateResult {
                                        ok: true,
                                        source_text: local_res.source_text,
                                        translated_text: local_text,
                                        source_lang: local_res.source_lang,
                                        target_lang: local_res.target_lang,
                                        route: local_res.route,
                                        latency_ms: local_res.latency_ms,
                                        p_cloud: local_res.p_cloud,
                                        fallback_used: false,
                                        protected_entities: local_res.protected_entities,
                                        error: None,
                                    },
                                    Err(err) => failed_result(
                                        clean,
                                        resolved_source.clone(),
                                        resolved_target.clone(),
                                        "hybrid_custom",
                                        &err,
                                    ),
                                },
                            );
                        }
                    }
                }

                if let Some(res) = smart_res {
                    res
                } else {
                    match self
                        .call_custom_openai_api(CustomApiCallCtx {
                            clean,
                            source_lang: &resolved_source,
                            target_lang: &resolved_target,
                            opts: &opts,
                            base_url: &cfg.custom_base_url,
                            api_key: &api_key,
                            model: &cfg.custom_model,
                            route_label: "custom",
                            fallback_used: false,
                        })
                        .await
                    {
                        Ok(res) => res,
                        Err(err) => failed_result(
                            clean,
                            resolved_source.clone(),
                            resolved_target.clone(),
                            "custom",
                            &err,
                        ),
                    }
                }
            }
            _ => unreachable!(),
        };

        if result.ok && validate_translation_quality(clean, &result.translated_text, &resolved_target) {
            self.put_cached(
                cache_key,
                CachedTranslation {
                    translated_text: result.translated_text.clone(),
                    source_lang: result.source_lang.clone(),
                    route: result.route.clone(),
                    p_cloud: result.p_cloud,
                    protected_entities: result.protected_entities.clone(),
                },
            );
        }

        result
    }
}

fn local_err_message(code: &str) -> String {
    match code {
        "local_engine_not_running" => {
            "本机翻译模型尚未部署或未启动，请点击「一键部署本机模型」或「开启」".to_string()
        }
        "local_engine_timeout" => "本机模型推理超时，请重试".to_string(),
        _ => format!("本机模型翻译失败 ({code})"),
    }
}

fn failed_result(
    clean: &str,
    source_lang: String,
    target_lang: String,
    route: &str,
    msg: &str,
) -> UnifiedTranslateResult {
    UnifiedTranslateResult {
        ok: false,
        source_text: clean.to_string(),
        translated_text: String::new(),
        source_lang,
        target_lang,
        route: route.to_string(),
        latency_ms: 0,
        p_cloud: 1.0,
        fallback_used: false,
        protected_entities: Vec::new(),
        error: Some(msg.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dpapi_roundtrip_and_key_masking_work() {
        let raw = "sk-1234567890abcdef";
        let enc = dpapi_encrypt_secret(raw).unwrap();
        assert_ne!(enc, raw);
        let dec = dpapi_decrypt_secret(&enc).unwrap();
        assert_eq!(dec, raw);
        assert_eq!(mask_api_key(raw), "sk-12••••cdef");
        assert_eq!(mask_api_key("short"), "sh••••");
    }

    #[test]
    fn normalize_custom_urls_and_l0_lookup_work() {
        assert_eq!(
            normalize_chat_completions_url("https://api.deepseek.com/v1").unwrap(),
            "https://api.deepseek.com/v1/chat/completions"
        );
        assert_eq!(
            normalize_chat_completions_url("https://api.deepseek.com").unwrap(),
            "https://api.deepseek.com/v1/chat/completions"
        );
        assert_eq!(
            normalize_chat_completions_url("http://127.0.0.1:11434/v1/chat/completions").unwrap(),
            "http://127.0.0.1:11434/v1/chat/completions"
        );
        assert!(normalize_chat_completions_url("ftp://bad.example.com").is_err());

        assert_eq!(l0_fast_lookup("m14", "zh-CN").as_deref(), Some("M14"));
        assert_eq!(l0_fast_lookup("ty", "zh-CN").as_deref(), Some("谢谢"));
        assert_eq!(l0_fast_lookup("tc", "zh-CN").as_deref(), Some("领地柜 (TC)"));
    }

    #[tokio::test]
    async fn legacy_cloud_mode_migrates_and_custom_without_key_rejects() {
        let tmp = std::env::temp_dir().join(format!(
            "sbx-translator-test-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis()
        ));
        let _ = fs::create_dir_all(&tmp);
        fs::write(
            tmp.join("translate-config.json"),
            r#"{"mode":"cloud","customBaseUrl":"https://api.deepseek.com/v1"}"#,
        )
        .unwrap();

        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let closed_port = listener.local_addr().unwrap().port();
        drop(listener);

        let http = reqwest::Client::new();
        let eng = LocalEngineManager::with_data_dir_and_port(http.clone(), tmp.clone(), closed_port);
        let svc = TranslatorService::with_data_dir(tmp.clone(), http, eng);

        let pub_cfg = svc.get_public_config();
        assert_eq!(pub_cfg.mode, "hybrid");
        assert_eq!(pub_cfg.ds_policy, "always");
        assert!(!pub_cfg.has_custom_api_key);

        let res = svc
            .translate(UnifiedTranslateRequest {
                text: "大油井有人".to_string(),
                source_lang: Some("zh-CN".to_string()),
                target_lang: "en".to_string(),
                mode: Some("custom".to_string()),
                ..Default::default()
            })
            .await;
        assert!(!res.ok);
        assert!(res.error.as_deref().unwrap_or("").contains("API Key"));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn noise_l0_quality_bed_vs_bag_and_cache_work() {
        assert!(is_skippable_noise("|||||||||||||", false));
        assert!(is_skippable_noise(":angry:", false));
        assert!(is_skippable_noise(":Jail:", false));
        assert!(is_skippable_noise("76561199864716370", false));
        assert!(is_skippable_noise("AC12", false));
        assert!(is_skippable_noise("https://example.com/a", false));
        assert!(is_skippable_noise("@Alpha", false));
        assert!(is_skippable_noise(".live", true));
        assert!(is_skippable_noise("goodnoight", true));
        assert!(!is_skippable_noise("ty", false));
        assert!(is_skippable_noise("ty", true));

        assert_eq!(l0_fast_lookup("wait rocket", "zh-CN").as_deref(), Some("等火箭"));
        assert_eq!(l0_fast_lookup("give leader", "zh-CN").as_deref(), Some("给队长"));
        assert_eq!(l0_fast_lookup("foundy wipe", "zh-CN").as_deref(), Some("连地基拆平"));
        assert_eq!(l0_fast_lookup("take bed", "zh-CN").as_deref(), Some("带床"));
        assert_eq!(l0_fast_lookup("ac12", "zh-CN").as_deref(), Some("AC12"));

        assert_eq!(
            postprocess_bed_vs_bag("take bed and come", "带上睡袋过来", "zh-CN"),
            "带上床过来"
        );
        assert_eq!(
            postprocess_bed_vs_bag("bed and bag", "床和睡袋", "zh-CN"),
            "床和睡袋"
        );

        assert!(validate_translation_quality("100+ fullkits", "一百多套满装", "zh-CN"));
        assert!(!validate_translation_quality("100+ fullkits", "很多套满装", "zh-CN"));
        assert!(validate_translation_quality(
            "我们每人带3组火箭弹 3组燃烧 其他飞机搬运吧",
            "Let's each take 3 sets of rockets and 3 sets of incendiary, carry the rest by heli",
            "en"
        ));

        let tmp = std::env::temp_dir().join(format!(
            "sbx-translator-cache-test-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis()
        ));
        let _ = fs::create_dir_all(&tmp);
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let closed_port = listener.local_addr().unwrap().port();
        drop(listener);

        let http = reqwest::Client::new();
        let eng = LocalEngineManager::with_data_dir_and_port(http.clone(), tmp.clone(), closed_port);
        let svc = TranslatorService::with_data_dir(tmp.clone(), http, eng);

        for noise in ["|||||||||||||", ":angry:", "76561199864716370", "AC12"] {
            let res = svc
                .translate(UnifiedTranslateRequest {
                    text: noise.to_string(),
                    target_lang: "zh-CN".to_string(),
                    ..Default::default()
                })
                .await;
            assert!(res.ok);
            assert_eq!(res.route, "l0");
            assert_eq!(res.translated_text, noise);
        }

        let l0_fast = svc
            .translate(UnifiedTranslateRequest {
                text: "wait rocket".to_string(),
                target_lang: "zh-CN".to_string(),
                ..Default::default()
            })
            .await;
        assert!(l0_fast.ok);
        assert_eq!(l0_fast.route, "l0");
        assert_eq!(l0_fast.translated_text, "等火箭");

        // 缓存写入与命中验证（未过质检的不应命中缓存）
        let opts = TranslateOptions::default();
        let active_tag = format!("hybrid:smart:{}", svc.engine.active_model_filename());
        let key = build_translate_cache_key(&active_tag, "auto", "zh-CN", &opts, "take bed and come");
        svc.put_cached(
            key,
            CachedTranslation {
                translated_text: "带床过来".to_string(),
                source_lang: "en".to_string(),
                route: "local_v3".to_string(),
                p_cloud: 0.05,
                protected_entities: Vec::new(),
            },
        );
        let cached_res = svc
            .translate(UnifiedTranslateRequest {
                text: "take bed and come".to_string(),
                target_lang: "zh-CN".to_string(),
                mode: Some("hybrid".to_string()),
                ds_policy: Some("smart".to_string()),
                options: Some(TranslateOptions {
                    context: Some(vec!["another unrelated context".to_string()]),
                    ..Default::default()
                }),
                ..Default::default()
            })
            .await;
        assert!(cached_res.ok);
        assert_eq!(cached_res.translated_text, "带床过来");
        assert_eq!(cached_res.latency_ms, 0);

        let _ = fs::remove_dir_all(&tmp);
    }
}
