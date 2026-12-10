use crate::local_engine::{
    detect_source_lang, resolve_default_data_dir, translation_looks_untranslated, TranslateOptions,
};
use crate::owner_handoff::OwnerHandoffManager;
use crate::rustplus::{grid_detail, grid_ref, RustMemberItem, RustPlusManager, RustPlusState};
use crate::rustplus_proto::AppMarker;
use crate::translator::{is_skippable_noise, TranslatorService, UnifiedTranslateRequest};
use crate::MutexExt;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::mpsc;

const MAX_LOG_ENTRIES: usize = 60;
const MAX_CHAT_CHARS: usize = 124;
const OUTBOUND_DEDUP_MS: u64 = 20_000;
const EVENT_COOLDOWN_MS: u64 = 60_000;

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn now_sec() -> u64 {
    now_ms() / 1000
}

#[derive(Debug, Clone)]
pub enum BotSignal {
    Connected {
        server_name: String,
        self_steam_id: u64,
    },
    Disconnected,
    SnapshotUpdated {
        state: RustPlusState,
        markers: Option<Vec<AppMarker>>,
    },
    TeamChanged {
        state: RustPlusState,
    },
    ChatReceived {
        channel: &'static str,
        steam_id: u64,
        name: String,
        message: String,
        time: u64,
    },
    OutboundSent {
        channel: String,
        text: String,
    },
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RustItemCatalogEntry {
    pub item_id: i32,
    pub shortname: &'static str,
    pub name_zh: &'static str,
    pub name_en: &'static str,
    pub category: &'static str,
    pub aliases: &'static [&'static str],
}

/// 经 `rustplusplus/src/staticFiles/items.json` 核验的常用 Rust 物品字典
pub const ITEM_CATALOG: &[RustItemCatalogEntry] = &[
    // 爆破 / 抄家 (boom)
    RustItemCatalogEntry {
        item_id: 1248356124,
        shortname: "explosive.timed",
        name_zh: "C4 定时炸药",
        name_en: "Timed Explosive Charge",
        category: "boom",
        aliases: &["c4", "定时炸药", "炸药包"],
    },
    RustItemCatalogEntry {
        item_id: -742865266,
        shortname: "ammo.rocket.basic",
        name_zh: "普通火箭弹",
        name_en: "Rocket",
        category: "boom",
        aliases: &["火箭", "火箭弹", "rocket", "筒子"],
    },
    RustItemCatalogEntry {
        item_id: -1841918730,
        shortname: "ammo.rocket.hv",
        name_zh: "高速火箭弹",
        name_en: "High Velocity Rocket",
        category: "boom",
        aliases: &["高速火箭", "hv", "高速"],
    },
    RustItemCatalogEntry {
        item_id: 1638322904,
        shortname: "ammo.rocket.fire",
        name_zh: "燃烧火箭弹",
        name_en: "Incendiary Rocket",
        category: "boom",
        aliases: &["火火箭", "燃烧火箭", "incendiary"],
    },
    RustItemCatalogEntry {
        item_id: -592016202,
        shortname: "explosives",
        name_zh: "炸药",
        name_en: "Explosives",
        category: "boom",
        aliases: &["炸药", "explosives", "exp"],
    },
    RustItemCatalogEntry {
        item_id: -1878475007,
        shortname: "explosive.satchel",
        name_zh: "豆罐炸药",
        name_en: "Satchel Charge",
        category: "boom",
        aliases: &["豆罐", "satchel", "土炸药"],
    },
    RustItemCatalogEntry {
        item_id: -1321651331,
        shortname: "ammo.rifle.explosive",
        name_zh: "爆炸556子弹",
        name_en: "Explosive 5.56 Rifle Ammo",
        category: "boom",
        aliases: &["爆弹", "爆炸子弹", "556爆", "explo"],
    },
    RustItemCatalogEntry {
        item_id: -265876753,
        shortname: "gunpowder",
        name_zh: "火药",
        name_en: "Gun Powder",
        category: "boom",
        aliases: &["火药", "gp", "gunpowder"],
    },
    // 武器 / 装备 (weapon)
    RustItemCatalogEntry {
        item_id: 1545779598,
        shortname: "rifle.ak",
        name_zh: "AK-47 突击步枪",
        name_en: "Assault Rifle",
        category: "weapon",
        aliases: &["ak", "ak47", "突击步枪"],
    },
    RustItemCatalogEntry {
        item_id: -1335497659,
        shortname: "rifle.ak.ice",
        name_zh: "冰霜 AK",
        name_en: "Ice Assault Rifle",
        category: "weapon",
        aliases: &["冰ak", "ice ak"],
    },
    RustItemCatalogEntry {
        item_id: -1812555177,
        shortname: "rifle.lr300",
        name_zh: "LR-300 步枪",
        name_en: "LR-300 Assault Rifle",
        category: "weapon",
        aliases: &["lr", "lr300"],
    },
    RustItemCatalogEntry {
        item_id: -2069578888,
        shortname: "lmg.m249",
        name_zh: "M249 轻机枪",
        name_en: "M249",
        category: "weapon",
        aliases: &["m249", "大菠萝", "机枪"],
    },
    RustItemCatalogEntry {
        item_id: -778367295,
        shortname: "rifle.l96",
        name_zh: "L96 狙击枪",
        name_en: "L96 Rifle",
        category: "weapon",
        aliases: &["l96", "大狙", "awm"],
    },
    RustItemCatalogEntry {
        item_id: 1588298435,
        shortname: "rifle.bolt",
        name_zh: "栓动狙击步枪",
        name_en: "Bolt Action Rifle",
        category: "weapon",
        aliases: &["bolt", "拉栓", "狙"],
    },
    RustItemCatalogEntry {
        item_id: 1318558775,
        shortname: "smg.mp5",
        name_zh: "MP5 冲锋枪",
        name_en: "MP5A4",
        category: "weapon",
        aliases: &["mp5"],
    },
    RustItemCatalogEntry {
        item_id: -1758372725,
        shortname: "smg.thompson",
        name_zh: "汤姆逊冲锋枪",
        name_en: "Thompson",
        category: "weapon",
        aliases: &["汤姆逊", "tommy", "thompson"],
    },
    RustItemCatalogEntry {
        item_id: -904863145,
        shortname: "rifle.semiauto",
        name_zh: "半自动步枪 (SAR)",
        name_en: "Semi-Automatic Rifle",
        category: "weapon",
        aliases: &["半自动", "sar"],
    },
    RustItemCatalogEntry {
        item_id: 28201841,
        shortname: "rifle.m39",
        name_zh: "M39 步枪",
        name_en: "M39 Rifle",
        category: "weapon",
        aliases: &["m39"],
    },
    RustItemCatalogEntry {
        item_id: 1796682209,
        shortname: "smg.2",
        name_zh: "土冲锋 (Custom SMG)",
        name_en: "Custom SMG",
        category: "weapon",
        aliases: &["土冲", "smg"],
    },
    RustItemCatalogEntry {
        item_id: 442289265,
        shortname: "weapon.mod.holosight",
        name_zh: "全息瞄准镜",
        name_en: "Holosight",
        category: "weapon",
        aliases: &["全息", "holo", "红点"],
    },
    RustItemCatalogEntry {
        item_id: -194953424,
        shortname: "metal.facemask",
        name_zh: "金属面罩",
        name_en: "Metal Facemask",
        category: "weapon",
        aliases: &["铁面", "面罩", "facemask"],
    },
    RustItemCatalogEntry {
        item_id: 1110385766,
        shortname: "metal.plate.torso",
        name_zh: "金属胸甲",
        name_en: "Metal Chest Plate",
        category: "weapon",
        aliases: &["铁甲", "胸甲", "chestplate"],
    },
    RustItemCatalogEntry {
        item_id: -1211166256,
        shortname: "ammo.rifle",
        name_zh: "5.56 步枪弹",
        name_en: "5.56 Rifle Ammo",
        category: "weapon",
        aliases: &["556", "步枪弹"],
    },
    RustItemCatalogEntry {
        item_id: 1079279582,
        shortname: "syringe.medical",
        name_zh: "医疗针",
        name_en: "Medical Syringe",
        category: "weapon",
        aliases: &["针", "血针", "med"],
    },
    // 资源 / 燃料 (resource)
    RustItemCatalogEntry {
        item_id: -1581843485,
        shortname: "sulfur",
        name_zh: "硫磺",
        name_en: "Sulfur",
        category: "resource",
        aliases: &["硫磺", "硫", "sulfur"],
    },
    RustItemCatalogEntry {
        item_id: -1157596551,
        shortname: "sulfur.ore",
        name_zh: "硫磺矿",
        name_en: "Sulfur Ore",
        category: "resource",
        aliases: &["硫矿", "硫磺矿"],
    },
    RustItemCatalogEntry {
        item_id: -932201673,
        shortname: "scrap",
        name_zh: "废料",
        name_en: "Scrap",
        category: "resource",
        aliases: &["废料", "齿轮", "scrap"],
    },
    RustItemCatalogEntry {
        item_id: 317398316,
        shortname: "metal.refined",
        name_zh: "高级金属 (HQM)",
        name_en: "High Quality Metal",
        category: "resource",
        aliases: &["高金", "高级金属", "hqm"],
    },
    RustItemCatalogEntry {
        item_id: -1982036270,
        shortname: "hq.metal.ore",
        name_zh: "高级金属矿",
        name_en: "High Quality Metal Ore",
        category: "resource",
        aliases: &["高金矿"],
    },
    RustItemCatalogEntry {
        item_id: 69511070,
        shortname: "metal.fragments",
        name_zh: "金属碎片",
        name_en: "Metal Fragments",
        category: "resource",
        aliases: &["铁", "金属", "碎片", "metal"],
    },
    RustItemCatalogEntry {
        item_id: -946369541,
        shortname: "lowgradefuel",
        name_zh: "低级燃料",
        name_en: "Low Grade Fuel",
        category: "resource",
        aliases: &["油", "低燃", "燃料", "lgf"],
    },
    RustItemCatalogEntry {
        item_id: -321733511,
        shortname: "crude.oil",
        name_zh: "原油",
        name_en: "Crude Oil",
        category: "resource",
        aliases: &["原油", "crude"],
    },
    RustItemCatalogEntry {
        item_id: 1568388703,
        shortname: "diesel_barrel",
        name_zh: "柴油桶",
        name_en: "Diesel Fuel",
        category: "resource",
        aliases: &["柴油", "diesel"],
    },
    RustItemCatalogEntry {
        item_id: -1938052175,
        shortname: "charcoal",
        name_zh: "木炭",
        name_en: "Charcoal",
        category: "resource",
        aliases: &["木炭", "炭", "charcoal"],
    },
    RustItemCatalogEntry {
        item_id: -858312878,
        shortname: "cloth",
        name_zh: "布",
        name_en: "Cloth",
        category: "resource",
        aliases: &["布", "cloth"],
    },
    RustItemCatalogEntry {
        item_id: -151838493,
        shortname: "wood",
        name_zh: "木头",
        name_en: "Wood",
        category: "resource",
        aliases: &["木头", "木材", "wood"],
    },
    RustItemCatalogEntry {
        item_id: -2099697608,
        shortname: "stones",
        name_zh: "石头",
        name_en: "Stones",
        category: "resource",
        aliases: &["石头", "石", "stone"],
    },
    RustItemCatalogEntry {
        item_id: -930193596,
        shortname: "fertilizer",
        name_zh: "肥料",
        name_en: "Fertilizer",
        category: "resource",
        aliases: &["肥料", "化肥", "fert"],
    },
    // 建筑 / 科技 / 卡片 (base)
    RustItemCatalogEntry {
        item_id: -2139580305,
        shortname: "autoturret",
        name_zh: "自动炮台",
        name_en: "Auto Turret",
        category: "base",
        aliases: &["炮台", "机枪台", "turret"],
    },
    RustItemCatalogEntry {
        item_id: -148794216,
        shortname: "wall.frame.garagedoor",
        name_zh: "车库门",
        name_en: "Garage Door",
        category: "base",
        aliases: &["车库门", "卷帘门", "garage"],
    },
    RustItemCatalogEntry {
        item_id: 1353298668,
        shortname: "door.hinged.toptier",
        name_zh: "装甲单门",
        name_en: "Armored Door",
        category: "base",
        aliases: &["装甲门", "高金门"],
    },
    RustItemCatalogEntry {
        item_id: 1221063409,
        shortname: "door.double.hinged.toptier",
        name_zh: "装甲双门",
        name_en: "Armored Double Door",
        category: "base",
        aliases: &["装甲双门"],
    },
    RustItemCatalogEntry {
        item_id: 553270375,
        shortname: "electric.battery.rechargable.large",
        name_zh: "大型充电电池",
        name_en: "Large Rechargeable Battery",
        category: "base",
        aliases: &["大电池", "电池", "battery"],
    },
    RustItemCatalogEntry {
        item_id: 73681876,
        shortname: "techparts",
        name_zh: "科技废料",
        name_en: "Tech Trash",
        category: "base",
        aliases: &["科技", "主板", "tech"],
    },
    RustItemCatalogEntry {
        item_id: 1523195708,
        shortname: "targeting.computer",
        name_zh: "瞄准电脑",
        name_en: "Targeting Computer",
        category: "base",
        aliases: &["电脑", "瞄准电脑", "computer"],
    },
    RustItemCatalogEntry {
        item_id: 634478325,
        shortname: "cctv.camera",
        name_zh: "监控摄像头",
        name_en: "CCTV Camera",
        category: "base",
        aliases: &["摄像头", "监控", "cctv"],
    },
    RustItemCatalogEntry {
        item_id: 1397052267,
        shortname: "supply.signal",
        name_zh: "空投信号弹",
        name_en: "Supply Signal",
        category: "base",
        aliases: &["空投", "信号弹", "supply"],
    },
    RustItemCatalogEntry {
        item_id: 1488979457,
        shortname: "jackhammer",
        name_zh: "手提钻",
        name_en: "Jackhammer",
        category: "base",
        aliases: &["电钻", "手提钻", "jacky"],
    },
    RustItemCatalogEntry {
        item_id: -1607980696,
        shortname: "workbench3",
        name_zh: "三级工作台",
        name_en: "Workbench Level 3",
        category: "base",
        aliases: &["三级台", "3级台", "wb3"],
    },
    RustItemCatalogEntry {
        item_id: -41896755,
        shortname: "workbench2",
        name_zh: "二级工作台",
        name_en: "Workbench Level 2",
        category: "base",
        aliases: &["二级台", "2级台", "wb2"],
    },
    RustItemCatalogEntry {
        item_id: -1880870149,
        shortname: "keycard_red",
        name_zh: "红卡",
        name_en: "Red Keycard",
        category: "base",
        aliases: &["红卡", "red card"],
    },
    RustItemCatalogEntry {
        item_id: -484206264,
        shortname: "keycard_blue",
        name_zh: "蓝卡",
        name_en: "Blue Keycard",
        category: "base",
        aliases: &["蓝卡", "blue card"],
    },
    RustItemCatalogEntry {
        item_id: 37122747,
        shortname: "keycard_green",
        name_zh: "绿卡",
        name_en: "Green Keycard",
        category: "base",
        aliases: &["绿卡", "green card"],
    },
];

pub fn default_watched_item_ids() -> Vec<i32> {
    vec![
        -1581843485, // 硫磺
        -592016202,  // 炸药
        1248356124,  // C4
        -742865266,  // 火箭弹
        1545779598,  // AK
        -2139580305, // 自动炮台
        -148794216,  // 车库门
    ]
}

pub fn lookup_catalog_item(item_id: i32) -> Option<&'static RustItemCatalogEntry> {
    ITEM_CATALOG.iter().find(|entry| entry.item_id == item_id)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BroadcastLang {
    Zh,
    En,
    Bilingual,
}

impl BroadcastLang {
    pub fn from_config(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().as_str() {
            "en" | "english" => Self::En,
            "zh+en" | "zh_en" | "bilingual" | "both" => Self::Bilingual,
            _ => Self::Zh,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Zh => "zh",
            Self::En => "en",
            Self::Bilingual => "zh+en",
        }
    }
}

pub fn item_display_name(item_id: i32, is_bp: bool) -> String {
    item_display_name_lang(item_id, is_bp, BroadcastLang::Zh)
}

pub fn item_display_name_lang(item_id: i32, is_bp: bool, lang: BroadcastLang) -> String {
    let base = match lookup_catalog_item(item_id) {
        Some(entry) => match lang {
            BroadcastLang::Zh => entry.name_zh.to_string(),
            BroadcastLang::En => entry.name_en.to_string(),
            BroadcastLang::Bilingual => format!("{}/{}", entry.name_zh, entry.name_en),
        },
        None => match lang {
            BroadcastLang::Zh => format!("物品#{item_id}"),
            BroadcastLang::En => format!("Item#{item_id}"),
            BroadcastLang::Bilingual => format!("物品/Item#{item_id}"),
        },
    };
    if is_bp {
        match lang {
            BroadcastLang::Zh => format!("{base}(蓝图)"),
            BroadcastLang::En | BroadcastLang::Bilingual => format!("{base}(BP)"),
        }
    } else {
        base
    }
}

pub fn find_item_ids_by_query(query: &str) -> Vec<i32> {
    let q = query.trim().to_ascii_lowercase();
    if q.is_empty() {
        return Vec::new();
    }
    let mut hits = Vec::new();
    if let Ok(num_id) = q.parse::<i32>() {
        hits.push(num_id);
    }
    for entry in ITEM_CATALOG {
        let mut matched = entry.name_zh.to_ascii_lowercase().contains(&q)
            || entry.name_en.to_ascii_lowercase().contains(&q)
            || entry.shortname.to_ascii_lowercase().contains(&q);
        if !matched {
            for alias in entry.aliases {
                let al = alias.to_ascii_lowercase();
                if al.contains(&q) || q.contains(&al) {
                    matched = true;
                    break;
                }
            }
        }
        if matched && !hits.contains(&entry.item_id) {
            hits.push(entry.item_id);
        }
    }
    hits
}

fn default_true() -> bool {
    true
}
fn default_channel() -> String {
    "team".to_string()
}
fn default_broadcast_lang() -> String {
    "zh+en".to_string()
}
fn default_cmd_prefix() -> String {
    "!".to_string()
}
fn default_msg_prefix() -> String {
    "[SBX]".to_string()
}
fn default_server_alias() -> String {
    "fwq".to_string()
}
fn default_time_alias() -> String {
    "time".to_string()
}
fn default_events_alias() -> String {
    "events".to_string()
}
fn default_team_alias() -> String {
    "team".to_string()
}
fn default_afk_alias() -> String {
    "gj".to_string()
}
fn default_shop_alias() -> String {
    "shop".to_string()
}
fn default_translate_alias() -> String {
    "fy".to_string()
}
fn default_help_alias() -> String {
    "help".to_string()
}
fn default_afk_minutes() -> u32 {
    5
}
fn default_auto_source() -> String {
    "auto".to_string()
}
fn default_auto_target() -> String {
    "zh-CN".to_string()
}
fn default_reply_channel() -> String {
    "same".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotCommandSettings {
    #[serde(default = "default_true")]
    pub server_enabled: bool,
    #[serde(default = "default_server_alias")]
    pub server_alias: String,
    #[serde(default = "default_true")]
    pub time_enabled: bool,
    #[serde(default = "default_time_alias")]
    pub time_alias: String,
    #[serde(default = "default_true")]
    pub events_enabled: bool,
    #[serde(default = "default_events_alias")]
    pub events_alias: String,
    #[serde(default = "default_true")]
    pub team_enabled: bool,
    #[serde(default = "default_team_alias")]
    pub team_alias: String,
    #[serde(default = "default_true")]
    pub afk_enabled: bool,
    #[serde(default = "default_afk_alias")]
    pub afk_alias: String,
    #[serde(default = "default_true")]
    pub shop_enabled: bool,
    #[serde(default = "default_shop_alias")]
    pub shop_alias: String,
    #[serde(default = "default_true")]
    pub translate_enabled: bool,
    #[serde(default = "default_translate_alias")]
    pub translate_alias: String,
    #[serde(default = "default_true")]
    pub help_enabled: bool,
    #[serde(default = "default_help_alias")]
    pub help_alias: String,
}

impl Default for BotCommandSettings {
    fn default() -> Self {
        Self {
            server_enabled: true,
            server_alias: default_server_alias(),
            time_enabled: true,
            time_alias: default_time_alias(),
            events_enabled: true,
            events_alias: default_events_alias(),
            team_enabled: true,
            team_alias: default_team_alias(),
            afk_enabled: true,
            afk_alias: default_afk_alias(),
            shop_enabled: true,
            shop_alias: default_shop_alias(),
            translate_enabled: true,
            translate_alias: default_translate_alias(),
            help_enabled: true,
            help_alias: default_help_alias(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotAlertSettings {
    #[serde(default = "default_true")]
    pub cargo: bool,
    #[serde(default = "default_true")]
    pub heli: bool,
    #[serde(default = "default_true")]
    pub ch47: bool,
    #[serde(default = "default_true")]
    pub crate_drop: bool,
    #[serde(default = "default_true")]
    pub explosion: bool,
    #[serde(default = "default_true")]
    pub vending_new: bool,
    #[serde(default = "default_true")]
    pub vending_watched_items: bool,
    #[serde(default = "default_true")]
    pub team_online: bool,
    #[serde(default)]
    pub team_offline: bool,
    #[serde(default = "default_true")]
    pub team_death: bool,
    #[serde(default = "default_true")]
    pub team_afk: bool,
    #[serde(default = "default_afk_minutes")]
    pub team_afk_minutes: u32,
    #[serde(default)]
    pub team_afk_return: bool,
}

impl Default for BotAlertSettings {
    fn default() -> Self {
        Self {
            cargo: true,
            heli: true,
            ch47: true,
            crate_drop: true,
            explosion: true,
            vending_new: true,
            vending_watched_items: true,
            team_online: true,
            team_offline: false,
            team_death: true,
            team_afk: true,
            team_afk_minutes: default_afk_minutes(),
            team_afk_return: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomWatchedItem {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub item_id: Option<i32>,
    #[serde(default)]
    pub keyword: String,
    #[serde(default)]
    pub label: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotChatTranslateSettings {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default = "default_true", alias = "bidirectionalZhEn")]
    pub bidirectional: bool,
    #[serde(default = "default_auto_source")]
    pub source_lang: String,
    #[serde(default = "default_auto_target")]
    pub target_lang: String,
    #[serde(default = "default_reply_channel")]
    pub reply_channel: String,
    #[serde(default = "default_true")]
    pub ignore_self: bool,
}

impl Default for BotChatTranslateSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            bidirectional: true,
            source_lang: default_auto_source(),
            target_lang: default_auto_target(),
            reply_channel: default_reply_channel(),
            ignore_self: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotConfig {
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default = "default_channel")]
    pub channel: String,
    #[serde(default = "default_broadcast_lang")]
    pub broadcast_lang: String,
    #[serde(default = "default_cmd_prefix")]
    pub command_prefix: String,
    #[serde(default = "default_msg_prefix")]
    pub message_prefix: String,
    #[serde(default)]
    pub commands: BotCommandSettings,
    #[serde(default)]
    pub alerts: BotAlertSettings,
    #[serde(default = "default_watched_item_ids")]
    pub watched_item_ids: Vec<i32>,
    #[serde(default)]
    pub custom_watched_items: Vec<CustomWatchedItem>,
    #[serde(default)]
    pub chat_translate: BotChatTranslateSettings,
}

impl Default for BotConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            channel: default_channel(),
            broadcast_lang: default_broadcast_lang(),
            command_prefix: default_cmd_prefix(),
            message_prefix: default_msg_prefix(),
            commands: BotCommandSettings::default(),
            alerts: BotAlertSettings::default(),
            watched_item_ids: default_watched_item_ids(),
            custom_watched_items: Vec::new(),
            chat_translate: BotChatTranslateSettings::default(),
        }
    }
}

fn clean_alias(raw: &str, fallback: &str) -> String {
    let trimmed = raw
        .trim()
        .replace(['\r', '\n', ' ', '\t'], "")
        .chars()
        .take(16)
        .collect::<String>()
        .to_ascii_lowercase();
    if trimmed.is_empty() {
        fallback.to_string()
    } else {
        trimmed
    }
}

impl BotConfig {
    pub fn sanitize(mut self) -> Self {
        self.channel = match self.channel.trim().to_ascii_lowercase().as_str() {
            "team" | "clan" | "auto" => self.channel.trim().to_ascii_lowercase(),
            _ => "team".to_string(),
        };
        self.broadcast_lang = BroadcastLang::from_config(&self.broadcast_lang)
            .as_str()
            .to_string();
        let cp: String = self
            .command_prefix
            .trim()
            .replace(['\r', '\n'], "")
            .chars()
            .take(4)
            .collect();
        self.command_prefix = if cp.is_empty() { "!".to_string() } else { cp };
        self.message_prefix = self
            .message_prefix
            .trim()
            .replace(['\r', '\n'], "")
            .chars()
            .take(16)
            .collect();

        self.commands.server_alias = clean_alias(&self.commands.server_alias, "fwq");
        self.commands.time_alias = clean_alias(&self.commands.time_alias, "time");
        self.commands.events_alias = clean_alias(&self.commands.events_alias, "events");
        self.commands.team_alias = clean_alias(&self.commands.team_alias, "team");
        self.commands.afk_alias = clean_alias(&self.commands.afk_alias, "gj");
        self.commands.shop_alias = clean_alias(&self.commands.shop_alias, "shop");
        self.commands.translate_alias = clean_alias(&self.commands.translate_alias, "fy");
        self.commands.help_alias = clean_alias(&self.commands.help_alias, "help");

        self.alerts.team_afk_minutes = self.alerts.team_afk_minutes.clamp(1, 60);

        let mut dedup_ids = Vec::new();
        for id in self.watched_item_ids {
            if !dedup_ids.contains(&id) {
                dedup_ids.push(id);
                if dedup_ids.len() >= 100 {
                    break;
                }
            }
        }
        self.watched_item_ids = dedup_ids;

        let mut clean_custom = Vec::new();
        for mut item in self.custom_watched_items {
            item.keyword = item.keyword.trim().chars().take(32).collect();
            item.label = item.label.trim().chars().take(32).collect();
            if item.item_id.is_none() && item.keyword.is_empty() {
                continue;
            }
            if item.label.is_empty() {
                item.label = if !item.keyword.is_empty() {
                    item.keyword.clone()
                } else {
                    format!("物品#{}", item.item_id.unwrap_or_default())
                };
            }
            clean_custom.push(item);
            if clean_custom.len() >= 30 {
                break;
            }
        }
        self.custom_watched_items = clean_custom;

        self.chat_translate.source_lang = match self.chat_translate.source_lang.as_str() {
            "auto" | "zh-CN" | "en" | "ru" | "ja" | "ko" => self.chat_translate.source_lang.clone(),
            _ => "auto".to_string(),
        };
        self.chat_translate.target_lang = match self.chat_translate.target_lang.as_str() {
            "zh-CN" | "en" | "ru" | "ja" | "ko" => self.chat_translate.target_lang.clone(),
            _ => "zh-CN".to_string(),
        };
        self.chat_translate.reply_channel = match self.chat_translate.reply_channel.as_str() {
            "same" | "team" | "clan" | "auto" => self.chat_translate.reply_channel.clone(),
            _ => "same".to_string(),
        };

        self
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BotLogEntry {
    pub id: String,
    pub timestamp: u64,
    pub direction: String, // "in" | "out" | "event" | "error" | "info"
    pub channel: String,
    pub sender: String,
    pub text: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VendingOfferInfo {
    pub item_id: i32,
    pub item_name: String,
    pub quantity: i32,
    pub currency_id: i32,
    pub currency_name: String,
    pub cost_per_item: i32,
    pub amount_in_stock: i32,
    pub item_is_blueprint: bool,
    pub watched: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VendingShopInfo {
    pub marker_id: u32,
    pub name: String,
    pub grid: String,
    pub out_of_stock: bool,
    pub offers: Vec<VendingOfferInfo>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BotStatusSnapshot {
    pub config: BotConfig,
    pub logs: Vec<BotLogEntry>,
    pub live_vending: Vec<VendingShopInfo>,
    pub item_catalog: &'static [RustItemCatalogEntry],
    pub connected: bool,
    pub server_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub clan_name: Option<String>,
    pub self_steam_id: String,
}

#[derive(Debug, Clone)]
struct MemberTrack {
    #[allow(dead_code)]
    name: String,
    is_online: bool,
    is_alive: bool,
    x: i64,
    y: i64,
    death_time: u32,
    spawn_time: u32,
    last_move_ms: u64,
    afk_notified: bool,
    last_death_pos: Option<(i64, i64)>,
    last_death_alert_ms: u64,
    last_alerted_death_time: u32,
}

#[derive(Debug, Clone)]
pub struct AfkMemberInfo {
    #[allow(dead_code)]
    pub steam_id: String,
    pub name: String,
    pub grid: String,
    pub idle_minutes: u64,
}

#[derive(Debug, Clone)]
struct MarkerBaseline {
    r#type: i32,
    name: String,
    grid: String,
    /// `(item_id, item_is_blueprint)` -> `amount_in_stock`
    stocks: HashMap<(i32, bool), i32>,
}

#[derive(Debug, Clone)]
enum ParsedCommand<'a> {
    Server,
    Time,
    Events,
    Team,
    Afk,
    Shop(&'a str),
    Translate(&'a str),
    Help,
}

struct BotRuntimeState {
    config: BotConfig,
    logs: VecDeque<BotLogEntry>,
    recent_outbound: VecDeque<(String, u64)>,
    recent_chat: VecDeque<String>,
    cooldowns: HashMap<String, u64>,
    initialized_markers: bool,
    prev_markers: HashMap<u32, MarkerBaseline>,
    initialized_team: bool,
    prev_members: HashMap<String, MemberTrack>,
    live_vending: Vec<VendingShopInfo>,
    self_steam_id: u64,
    connected_at_sec: u64,
    log_seq: u64,
    session_not_found: bool,
    clan_unavailable: bool,
    not_found_logged: bool,
    last_ignore_self_hint_ms: u64,
}

#[derive(Clone)]
pub struct RustPlusBot {
    data_dir: PathBuf,
    config_file: PathBuf,
    rustplus: RustPlusManager,
    translator: TranslatorService,
    inner: Arc<Mutex<BotRuntimeState>>,
    translate_sem: Arc<tokio::sync::Semaphore>,
    send_gate: Arc<tokio::sync::Mutex<Option<tokio::time::Instant>>>,
    owner_handoff: Arc<Mutex<Option<OwnerHandoffManager>>>,
}

impl RustPlusBot {
    pub fn new(rustplus: RustPlusManager, translator: TranslatorService) -> Self {
        Self::with_data_dir(resolve_default_data_dir(), rustplus, translator)
    }

    pub fn with_data_dir(
        data_dir: PathBuf,
        rustplus: RustPlusManager,
        translator: TranslatorService,
    ) -> Self {
        let config_file = data_dir.join("rustplus-bot.json");
        let loaded = fs::read_to_string(&config_file)
            .ok()
            .and_then(|raw| serde_json::from_str::<BotConfig>(&raw).ok())
            .map(BotConfig::sanitize)
            .unwrap_or_default();

        Self {
            data_dir,
            config_file,
            rustplus,
            translator,
            inner: Arc::new(Mutex::new(BotRuntimeState {
                config: loaded,
                logs: VecDeque::with_capacity(MAX_LOG_ENTRIES),
                recent_outbound: VecDeque::new(),
                recent_chat: VecDeque::with_capacity(4),
                cooldowns: HashMap::new(),
                initialized_markers: false,
                prev_markers: HashMap::new(),
                initialized_team: false,
                prev_members: HashMap::new(),
                live_vending: Vec::new(),
                self_steam_id: 0,
                connected_at_sec: 0,
                log_seq: 1,
                session_not_found: false,
                clan_unavailable: false,
                not_found_logged: false,
                last_ignore_self_hint_ms: 0,
            })),
            translate_sem: Arc::new(tokio::sync::Semaphore::new(2)),
            send_gate: Arc::new(tokio::sync::Mutex::new(None)),
            owner_handoff: Arc::new(Mutex::new(None)),
        }
    }

    pub fn set_owner_handoff(&self, mgr: OwnerHandoffManager) {
        *self.owner_handoff.lock_unpoison() = Some(mgr);
    }

    pub fn push_system_log(&self, text: &str) {
        let mut st = self.inner.lock_unpoison();
        Self::push_log_locked(&mut st, "info", "system", "主从接管", text);
    }

    fn notify_owner_handoff(&self) {
        if let Some(mgr) = self.owner_handoff.lock_unpoison().clone() {
            mgr.notify_state_changed();
        }
    }

    /// 解析主从接管态：(生效配置, 是否允许本机发信, 是否强制纯本地模型翻译)
    fn resolve_handoff_effective(&self, base: &BotConfig) -> (BotConfig, bool, bool) {
        let mgr_opt = self.owner_handoff.lock_unpoison().clone();
        let Some(mgr) = mgr_opt else {
            return (base.clone(), true, false);
        };
        if !mgr.is_configured() {
            return (base.clone(), true, false);
        }
        let Some(lease) = mgr.active_lease() else {
            // 已配置私有主从接管但当前未持有租约（如本地模型未开或服务端未授权）：静默热备，禁止双发
            return (base.clone(), false, false);
        };
        let mut eff = base.clone();
        eff.enabled = true;
        eff.chat_translate.enabled = true;
        if let Some(ch) = lease.synced.channel.as_deref() {
            if matches!(ch, "team" | "clan" | "auto") {
                eff.channel = ch.to_string();
            }
        }
        if let Some(lang) = lease.synced.broadcast_lang.as_deref() {
            if matches!(lang, "zh" | "en" | "zh+en") {
                eff.broadcast_lang = lang.to_string();
            }
        }
        if let Some(cp) = lease.synced.command_prefix.as_deref() {
            if !cp.trim().is_empty() {
                eff.command_prefix = cp.trim().to_string();
            }
        }
        if let Some(mp) = lease.synced.message_prefix {
            eff.message_prefix = mp;
        }
        if let Some(rc) = lease.synced.chat_reply_channel.as_deref() {
            if matches!(rc, "same" | "team" | "clan" | "auto") {
                eff.chat_translate.reply_channel = rc.to_string();
            }
        }
        if let Some(bi) = lease.synced.chat_bidirectional {
            eff.chat_translate.bidirectional = bi;
        }
        if let Some(ig) = lease.synced.chat_ignore_self {
            eff.chat_translate.ignore_self = ig;
        }
        if let Some(tl) = lease.synced.chat_target_lang.as_deref() {
            if !tl.trim().is_empty() {
                eff.chat_translate.target_lang = tl.trim().to_string();
            }
        }
        (eff, true, lease.force_local_translate)
    }

    pub fn spawn_background(&self, rt: &tokio::runtime::Runtime, mut rx: mpsc::UnboundedReceiver<BotSignal>) {
        let bot = self.clone();
        rt.spawn(async move {
            while let Some(sig) = rx.recv().await {
                bot.handle_signal(sig).await;
            }
        });
    }

    fn persist_config(&self, cfg: &BotConfig) {
        static TMP_SEQ: AtomicU64 = AtomicU64::new(1);
        let _ = fs::create_dir_all(&self.data_dir);
        let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let tmp = self
            .data_dir
            .join(format!("rustplus-bot.{}.{seq}.tmp", now_ms()));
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

    pub fn get_config(&self) -> BotConfig {
        self.inner.lock_unpoison().config.clone()
    }

    pub fn update_config(&self, raw: BotConfig) -> BotConfig {
        let clean = raw.sanitize();
        self.persist_config(&clean);
        let mut st = self.inner.lock_unpoison();
        if st.config.channel != clean.channel {
            st.clan_unavailable = false;
        }
        st.config = clean.clone();
        // 重新计算在售售卖机中的关注高亮状态
        for shop in &mut st.live_vending {
            for offer in &mut shop.offers {
                offer.watched = is_offer_watched(&clean, &shop.name, offer.item_id, &offer.item_name);
            }
        }
        clean
    }

    pub fn clear_logs(&self) {
        self.inner.lock_unpoison().logs.clear();
    }

    pub fn get_status_snapshot(&self) -> BotStatusSnapshot {
        let rp = self.rustplus.get_state();
        let st = self.inner.lock_unpoison();
        let logs: Vec<BotLogEntry> = st.logs.iter().cloned().collect();
        BotStatusSnapshot {
            config: st.config.clone(),
            logs,
            live_vending: st.live_vending.clone(),
            item_catalog: ITEM_CATALOG,
            connected: rp.connected,
            server_name: rp.server_name,
            clan_name: rp.clan_name,
            self_steam_id: if st.self_steam_id > 0 {
                st.self_steam_id.to_string()
            } else {
                String::new()
            },
        }
    }

    fn push_log_locked(
        st: &mut BotRuntimeState,
        direction: &str,
        channel: &str,
        sender: &str,
        text: &str,
    ) {
        let seq = st.log_seq;
        st.log_seq += 1;
        if st.logs.len() >= MAX_LOG_ENTRIES {
            st.logs.pop_back();
        }
        st.logs.push_front(BotLogEntry {
            id: format!("log-{seq}"),
            timestamp: now_ms(),
            direction: direction.to_string(),
            channel: channel.to_string(),
            sender: sender.to_string(),
            text: text.to_string(),
        });
    }

    fn record_outbound_locked(st: &mut BotRuntimeState, text: &str) {
        let now = now_ms();
        while let Some((_, ts)) = st.recent_outbound.front() {
            if now.saturating_sub(*ts) > OUTBOUND_DEDUP_MS {
                st.recent_outbound.pop_front();
            } else {
                break;
            }
        }
        st.recent_outbound
            .push_back((text.trim().to_string(), now));
    }

    fn handle_send_error_locked(
        st: &mut BotRuntimeState,
        channel: &str,
        formatted: &str,
        err: &str,
        sender_label: &str,
    ) {
        let err_low = err.to_ascii_lowercase();
        if err_low.contains("not_found") || err.contains("服务器不存在") {
            st.session_not_found = true;
            if !st.not_found_logged {
                st.not_found_logged = true;
                Self::push_log_locked(
                    st,
                    "error",
                    channel,
                    sender_label,
                    &format!("当前 Rust+ 会话已失效(not_found)，已暂停自动播报: {err}"),
                );
            }
            return;
        }
        if channel == "clan" && (err_low.contains("no_clan") || err.contains("未加入战队")) {
            st.clan_unavailable = true;
        }
        Self::push_log_locked(
            st,
            "error",
            channel,
            sender_label,
            &format!("发送失败 ({formatted}): {err}"),
        );
    }

    fn should_skip_auto_alert_locked(st: &BotRuntimeState, channel: &str) -> bool {
        st.session_not_found || (channel == "clan" && st.clan_unavailable)
    }

    async fn send_bot_text(&self, channel: &str, body: &str, direction: &str, sender_label: &str) -> Result<String, String> {
        let formatted = {
            let mut st = self.inner.lock_unpoison();
            let text = format_bot_message(&st.config.message_prefix, body);
            Self::record_outbound_locked(&mut st, &text);
            text
        };

        // 频道发信最小间隔保护（900ms），避免连续发信触发游戏内限流
        {
            let mut last_send = self.send_gate.lock().await;
            if let Some(prev) = *last_send {
                let min_gap = Duration::from_millis(900);
                let elapsed = prev.elapsed();
                if elapsed < min_gap {
                    tokio::time::sleep(min_gap - elapsed).await;
                }
            }
            *last_send = Some(tokio::time::Instant::now());
        }

        match self.rustplus.send_message_internal(&formatted, channel, false).await {
            Ok(actual_channel) => {
                let mut st = self.inner.lock_unpoison();
                Self::push_log_locked(&mut st, direction, &actual_channel, sender_label, &formatted);
                Ok(formatted)
            }
            Err(err) => {
                let mut st = self.inner.lock_unpoison();
                Self::handle_send_error_locked(&mut st, channel, &formatted, &err, sender_label);
                Err(err)
            }
        }
    }

    pub async fn send_test_broadcast(
        &self,
        kind: &str,
        custom_message: Option<&str>,
        channel_override: Option<&str>,
    ) -> Result<serde_json::Value, String> {
        let rp = self.rustplus.get_state();
        if !rp.connected {
            return Err("尚未连接 Rust+ 游戏服务器，请先在「Rust+」页完成连接".to_string());
        }

        let now = now_ms();
        let (cfg, afk_members, death_positions) = {
            let st = self.inner.lock_unpoison();
            let afk = collect_afk_members(&st.prev_members, &rp, st.config.alerts.team_afk_minutes, now);
            let deaths = collect_death_positions(&st.prev_members);
            (st.config.clone(), afk, deaths)
        };
        let lang = BroadcastLang::from_config(&cfg.broadcast_lang);

        let target_channel = channel_override
            .map(str::trim)
            .filter(|s| matches!(*s, "team" | "clan" | "auto"))
            .unwrap_or(cfg.channel.as_str())
            .to_string();

        let body = match kind.trim() {
            "server" => format_server_summary(&rp, lang),
            "time" => format_time_summary(&rp, lang),
            "events" => format_events_summary(&rp, lang),
            "team" => format_team_summary(&rp, &afk_members, &death_positions, lang),
            "afk" => format_afk_summary(&rp, &afk_members, lang),
            "custom" => {
                let msg = custom_message.unwrap_or("").trim();
                if msg.is_empty() {
                    return Err("请输入要发送测试的文本".to_string());
                }
                msg.to_string()
            }
            _ => format_server_summary(&rp, lang),
        };

        let sent = self
            .send_bot_text(&target_channel, &body, "out", "手动测试")
            .await?;
        Ok(serde_json::json!({
            "ok": true,
            "sentText": sent,
            "channel": target_channel,
        }))
    }

    async fn handle_signal(&self, sig: BotSignal) {
        match sig {
            BotSignal::Connected {
                server_name,
                self_steam_id,
            } => {
                let mut st = self.inner.lock_unpoison();
                st.self_steam_id = self_steam_id;
                st.connected_at_sec = now_sec();
                st.initialized_markers = false;
                st.prev_markers.clear();
                st.initialized_team = false;
                st.prev_members.clear();
                st.live_vending.clear();
                st.cooldowns.clear();
                st.recent_chat.clear();
                st.session_not_found = false;
                st.clan_unavailable = false;
                st.not_found_logged = false;
                let label = if server_name.trim().is_empty() {
                    "已连接服务器，正在等待首帧状态基线…".to_string()
                } else {
                    format!("已接入「{server_name}」，播报与指令监听已就绪")
                };
                Self::push_log_locked(&mut st, "info", "system", "系统", &label);
                drop(st);
                self.notify_owner_handoff();
            }
            BotSignal::Disconnected => {
                let mut st = self.inner.lock_unpoison();
                st.connected_at_sec = 0;
                st.initialized_markers = false;
                st.prev_markers.clear();
                st.initialized_team = false;
                st.prev_members.clear();
                st.live_vending.clear();
                st.recent_chat.clear();
                st.session_not_found = false;
                st.clan_unavailable = false;
                st.not_found_logged = false;
                Self::push_log_locked(&mut st, "info", "system", "系统", "Rust+ 连接已断开，播报待机中");
                drop(st);
                self.notify_owner_handoff();
            }
            BotSignal::OutboundSent { channel, text } => {
                let mut st = self.inner.lock_unpoison();
                Self::record_outbound_locked(&mut st, &text);
                Self::push_log_locked(&mut st, "out", &channel, "本机发送", &text);
            }
            BotSignal::TeamChanged { state } => {
                let base_cfg = self.inner.lock_unpoison().config.clone();
                let (eff_cfg, can_emit, _) = self.resolve_handoff_effective(&base_cfg);
                let (channel, alerts) = {
                    let mut st = self.inner.lock_unpoison();
                    let saved = std::mem::replace(&mut st.config, eff_cfg);
                    let out = diff_team_events(&mut st, &state, now_ms());
                    let ch = st.config.channel.clone();
                    st.config = saved;
                    (ch, out)
                };
                if can_emit {
                    self.dispatch_auto_alerts(&channel, alerts).await;
                }
            }
            BotSignal::SnapshotUpdated { state, markers } => {
                let base_cfg = self.inner.lock_unpoison().config.clone();
                let (eff_cfg, can_emit, _) = self.resolve_handoff_effective(&base_cfg);
                let (channel, mut alerts) = {
                    let mut st = self.inner.lock_unpoison();
                    if state.clan_name.is_some() {
                        st.clan_unavailable = false;
                    }
                    let saved = std::mem::replace(&mut st.config, eff_cfg);
                    let now = now_ms();
                    // 优先保留队友事件（如阵亡报点），避免被同帧大量售卖机/地图标记截断
                    let mut out = diff_team_events(&mut st, &state, now);
                    if let Some(mk) = markers.as_deref() {
                        out.extend(diff_marker_events(&mut st, &state, mk, now));
                    }
                    let ch = st.config.channel.clone();
                    st.config = saved;
                    (ch, out)
                };
                if alerts.len() > 3 {
                    alerts.truncate(3);
                }
                if can_emit {
                    self.dispatch_auto_alerts(&channel, alerts).await;
                }
            }
            BotSignal::ChatReceived {
                channel,
                steam_id,
                name,
                message,
                time,
            } => {
                self.handle_incoming_chat(channel, steam_id, &name, &message, time)
                    .await;
            }
        }
    }

    async fn dispatch_auto_alerts(&self, channel: &str, alerts: Vec<String>) {
        if alerts.is_empty() {
            return;
        }
        for (idx, body) in alerts.into_iter().enumerate() {
            {
                let st = self.inner.lock_unpoison();
                if Self::should_skip_auto_alert_locked(&st, channel) {
                    return;
                }
            }
            if idx > 0 {
                tokio::time::sleep(Duration::from_millis(450)).await;
            }
            let _ = self
                .send_bot_text(channel, &body, "event", "自动播报")
                .await;
        }
    }

    async fn handle_incoming_chat(
        &self,
        channel: &'static str,
        steam_id: u64,
        sender_name: &str,
        raw_message: &str,
        msg_time_sec: u64,
    ) {
        let clean = raw_message.trim();
        if clean.is_empty() {
            return;
        }

        let now = now_ms();
        let (cfg, is_self, live_vending, prev_members_snap, recent_snapshot) = {
            let mut st = self.inner.lock_unpoison();
            // 忽略接入服务器 15 秒以前的历史回放，同时容忍几分钟内的本地/游戏服时钟偏差
            if msg_time_sec > 0 && st.connected_at_sec > 0 && msg_time_sec + 15 < st.connected_at_sec {
                return;
            }
            if is_outbound_echo(&mut st, clean, now) {
                return;
            }
            let display_sender = if sender_name.trim().is_empty() {
                "队友"
            } else {
                sender_name.trim()
            };
            Self::push_log_locked(&mut st, "in", channel, display_sender, clean);
            let is_self = st.self_steam_id > 0 && steam_id == st.self_steam_id;
            let recent_snapshot: Vec<String> = st.recent_chat.iter().cloned().collect();
            (
                st.config.clone(),
                is_self,
                st.live_vending.clone(),
                st.prev_members.clone(),
                recent_snapshot,
            )
        };

        let (cfg, can_emit, force_local_translate) = self.resolve_handoff_effective(&cfg);

        // 若处于主从热备待命态（未持有租约），仍先更新 recent_chat 上下文窗口再静默退出，保证后续切入零断层
        if !can_emit {
            if parse_chat_command(clean, &cfg).is_none() && !is_skippable_noise(clean, false) {
                let mut st = self.inner.lock_unpoison();
                if st.recent_chat.len() >= 4 {
                    st.recent_chat.pop_front();
                }
                st.recent_chat.push_back(clean.chars().take(100).collect());
            }
            return;
        }

        if !cfg.enabled {
            return;
        }

        if let Some(cmd) = parse_chat_command(clean, &cfg) {
            let reply_channel = if cfg.channel == "auto" {
                channel.to_string()
            } else {
                cfg.channel.clone()
            };
            if let ParsedCommand::Translate(raw_arg) = cmd {
                let bot = self.clone();
                let arg = raw_arg.to_string();
                let default_target = cfg.chat_translate.target_lang.clone();
                tokio::spawn(async move {
                    let Ok(_permit) = bot.translate_sem.clone().acquire_owned().await else {
                        return;
                    };
                    let reply_body = bot
                        .run_inline_translate(&arg, &default_target, force_local_translate)
                        .await;
                    let _ = bot.send_bot_text(&reply_channel, &reply_body, "out", "指令回复").await;
                });
                return;
            }
            let rp = self.rustplus.get_state();
            let lang = BroadcastLang::from_config(&cfg.broadcast_lang);
            let afk_members = collect_afk_members(
                &prev_members_snap,
                &rp,
                cfg.alerts.team_afk_minutes,
                now,
            );
            let death_positions = collect_death_positions(&prev_members_snap);
            let reply_body = match cmd {
                ParsedCommand::Server => format_server_summary(&rp, lang),
                ParsedCommand::Time => format_time_summary(&rp, lang),
                ParsedCommand::Events => format_events_summary(&rp, lang),
                ParsedCommand::Team => format_team_summary(&rp, &afk_members, &death_positions, lang),
                ParsedCommand::Afk => format_afk_summary(&rp, &afk_members, lang),
                ParsedCommand::Shop(query) => format_shop_search(&live_vending, query, lang),
                ParsedCommand::Help => format_help_summary(&cfg),
                ParsedCommand::Translate(_) => unreachable!(),
            };
            let _ = self
                .send_bot_text(&reply_channel, &reply_body, "out", "指令回复")
                .await;
            return;
        }

        // 正常非指令聊天记录进最近聊天上下文缓冲（最多 4 条），避免把纯噪声写入上下文
        if !is_skippable_noise(clean, false) {
            let mut st = self.inner.lock_unpoison();
            if st.recent_chat.len() >= 4 {
                st.recent_chat.pop_front();
            }
            st.recent_chat.push_back(clean.chars().take(100).collect());
        }

        if cfg.chat_translate.enabled {
            if cfg.chat_translate.ignore_self && is_self {
                // 30s 节流提示，避免用户自测时因「忽略自己发言」静默无反应而困惑
                let now = now_ms();
                let mut st = self.inner.lock_unpoison();
                if now.saturating_sub(st.last_ignore_self_hint_ms) >= 30_000 {
                    st.last_ignore_self_hint_ms = now;
                    Self::push_log_locked(
                        &mut st,
                        "info",
                        channel,
                        "自动翻译",
                        "已忽略自己发言（当前开启「忽略自己发言」，自测请在播报页关闭）",
                    );
                }
                return;
            }
            if clean.chars().count() < 2 || is_skippable_noise(clean, true) {
                return;
            }
            let Some((target, source_opt)) =
                resolve_auto_translate_target(clean, &cfg.chat_translate)
            else {
                return;
            };
            let tr_cfg = self.translator.get_config();
            let members = self.rustplus.get_state().members;
            let safe_players = extract_safe_protected_players(&members, clean);
            let ctx_len = recent_snapshot.len();
            let recent_ctx = recent_snapshot[ctx_len.saturating_sub(2)..].to_vec();
            let opts = TranslateOptions {
                source_lang: source_opt.clone(),
                style: Some(tr_cfg.prefs.style),
                concise: Some(tr_cfg.prefs.concise),
                preserve_entities: Some(tr_cfg.prefs.preserve_entities),
                rust_slang: Some(tr_cfg.prefs.rust_slang),
                temperature: Some(tr_cfg.prefs.temperature),
                custom_glossary: Some(tr_cfg.prefs.custom_glossary),
                protected_players: if safe_players.is_empty() {
                    None
                } else {
                    Some(safe_players)
                },
                context: if recent_ctx.is_empty() {
                    None
                } else {
                    Some(recent_ctx)
                },
            };
            let who = if sender_name.trim().is_empty() {
                "队友".to_string()
            } else {
                sender_name.trim().to_string()
            };
            let out_ch = if cfg.chat_translate.reply_channel == "same" {
                channel.to_string()
            } else if cfg.chat_translate.reply_channel == "auto" {
                if cfg.channel == "auto" {
                    channel.to_string()
                } else {
                    cfg.channel.clone()
                }
            } else {
                cfg.chat_translate.reply_channel.clone()
            };
            let clean_owned = clean.to_string();
            let bot = self.clone();
            tokio::spawn(async move {
                let Ok(_permit) = bot.translate_sem.clone().acquire_owned().await else {
                    return;
                };
                let res = bot
                    .translator
                    .translate(UnifiedTranslateRequest {
                        text: clean_owned.clone(),
                        source_lang: source_opt,
                        target_lang: target.clone(),
                        mode: if force_local_translate {
                            Some("local".to_string())
                        } else {
                            None
                        },
                        ds_policy: None,
                        custom_policy: None,
                        bidirectional_zh_en: Some(false),
                        options: Some(opts),
                    })
                    .await;
                if res.ok {
                    if translation_looks_untranslated(&clean_owned, &res.translated_text, &target) {
                        let mut st = bot.inner.lock_unpoison();
                        Self::push_log_locked(
                            &mut st,
                            "info",
                            &out_ch,
                            "自动翻译",
                            "译文与原文一致，已跳过回发",
                        );
                        return;
                    }
                    let body = format!("[译/{who}] {}", res.translated_text);
                    let _ = bot.send_bot_text(&out_ch, &body, "out", "自动翻译").await;
                } else {
                    let err_reason = res
                        .error
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .unwrap_or("翻译引擎未就绪或请求超时");
                    let mut st = bot.inner.lock_unpoison();
                    Self::push_log_locked(
                        &mut st,
                        "error",
                        &out_ch,
                        "自动翻译失败",
                        &format!("未能翻译 {who} 的消息：{err_reason}"),
                    );
                }
            });
        }
    }

    async fn run_inline_translate(
        &self,
        raw_arg: &str,
        default_target: &str,
        force_local_translate: bool,
    ) -> String {
        let trimmed = raw_arg.trim();
        if trimmed.is_empty() {
            return "用法: fy [en/ru/zh/ja/ko] 要翻译的内容".to_string();
        }
        let mut explicit_target: Option<&str> = None;
        let mut text = trimmed;
        if let Some((first, rest)) = trimmed.split_once(char::is_whitespace) {
            let candidate = match first.to_ascii_lowercase().as_str() {
                "zh" | "zh-cn" | "cn" => Some("zh-CN"),
                "en" | "eng" => Some("en"),
                "ru" | "rus" => Some("ru"),
                "ja" | "jp" => Some("ja"),
                "ko" | "kr" => Some("ko"),
                _ => None,
            };
            if let Some(t) = candidate {
                if !rest.trim().is_empty() {
                    explicit_target = Some(t);
                    text = rest.trim();
                }
            }
        }
        let target = resolve_inline_translate_target(text, explicit_target, default_target);
        let tr_cfg = self.translator.get_config();
        let members = self.rustplus.get_state().members;
        let safe_players = extract_safe_protected_players(&members, text);
        let opts = TranslateOptions {
            source_lang: Some("auto".to_string()),
            style: Some(tr_cfg.prefs.style),
            concise: Some(tr_cfg.prefs.concise),
            preserve_entities: Some(tr_cfg.prefs.preserve_entities),
            rust_slang: Some(tr_cfg.prefs.rust_slang),
            temperature: Some(tr_cfg.prefs.temperature),
            custom_glossary: Some(tr_cfg.prefs.custom_glossary),
            protected_players: if safe_players.is_empty() {
                None
            } else {
                Some(safe_players)
            },
            context: None,
        };
        let res = self
            .translator
            .translate(UnifiedTranslateRequest {
                text: text.to_string(),
                source_lang: Some("auto".to_string()),
                target_lang: target,
                mode: if force_local_translate {
                    Some("local".to_string())
                } else {
                    None
                },
                ds_policy: None,
                custom_policy: None,
                bidirectional_zh_en: Some(false),
                options: Some(opts),
            })
            .await;
        if res.ok {
            format!("译: {}", res.translated_text)
        } else {
            res.error.unwrap_or_else(|| "翻译暂不可用".to_string())
        }
    }
}

/// 根据配置与语种探测计算自动翻译的目标语种及 `source_lang` 参数（支持中↔英双向全自动互译）
fn resolve_auto_translate_target(
    text: &str,
    settings: &BotChatTranslateSettings,
) -> Option<(String, Option<String>)> {
    let detected = detect_source_lang(text);
    if settings.bidirectional {
        let target = if detected == "zh" { "en" } else { "zh-CN" };
        return Some((target.to_string(), Some("auto".to_string())));
    }
    let target = settings.target_lang.as_str();
    let target_short = match target {
        "zh-CN" => "zh",
        other => other,
    };
    if detected == target_short {
        return None;
    }
    if settings.source_lang != "auto" {
        let wanted_short = match settings.source_lang.as_str() {
            "zh-CN" => "zh",
            other => other,
        };
        if detected != "auto" && detected != wanted_short {
            return None;
        }
    }
    Some((target.to_string(), Some(settings.source_lang.clone())))
}

/// 解析 `!fy` 内联翻译目标语种：中文默认译英文，同语种冲突时自动反转为中文避免自己翻自己
fn resolve_inline_translate_target(
    text: &str,
    explicit_target: Option<&str>,
    default_target: &str,
) -> String {
    if let Some(t) = explicit_target {
        return t.to_string();
    }
    let detected = detect_source_lang(text);
    if detected == "zh" {
        return "en".to_string();
    }
    let candidate = if default_target.trim().is_empty() {
        "zh-CN"
    } else {
        default_target.trim()
    };
    let candidate_short = if candidate == "zh-CN" { "zh" } else { candidate };
    if detected == candidate_short {
        "zh-CN".to_string()
    } else {
        candidate.to_string()
    }
}

/// 从成员名中剥离战队标签与特殊前缀，提取呼号候选词（完全动态、零硬编码）
fn extract_callsigns_from_member_name(raw_name: &str) -> Vec<String> {
    let mut s = raw_name.trim().to_string();
    loop {
        let trimmed = s.trim_start();
        let close = match trimmed.chars().next() {
            Some('[') => ']',
            Some('(') => ')',
            Some('<') => '>',
            Some('{') => '}',
            Some('【') => '】',
            _ => break,
        };
        if let Some(idx) = trimmed.find(close) {
            let rest = trimmed[idx + close.len_utf8()..].trim_start();
            if !rest.is_empty() {
                s = rest.to_string();
                continue;
            }
        }
        break;
    }

    if let Some((_, right)) = s.rsplit_once('|') {
        let r = right.trim();
        if !r.is_empty() {
            s = r.to_string();
        }
    }

    let cleaned = s
        .trim_matches(|c: char| !c.is_alphanumeric() && !('\u{4e00}'..='\u{9fff}').contains(&c))
        .trim();
    if cleaned.chars().count() < 2 {
        return Vec::new();
    }

    let mut out = vec![cleaned.to_string()];
    let parts: Vec<&str> = cleaned
        .split(|c: char| c.is_whitespace() || matches!(c, '_' | '-' | '.'))
        .map(str::trim)
        .filter(|p| p.chars().count() >= 2)
        .collect();
    if parts.len() > 1 {
        for (idx, part) in parts.iter().enumerate() {
            let looks_like_tag = idx == 0
                && (2..=4).contains(&part.len())
                && part.bytes().all(|b| b.is_ascii_uppercase());
            if !looks_like_tag && !out.iter().any(|x| x.eq_ignore_ascii_case(part)) {
                out.push((*part).to_string());
            }
        }
    }
    out
}

fn is_ambiguous_item_word(word_lower: &str) -> bool {
    matches!(
        word_lower,
        "rocket"
            | "rockets"
            | "wood"
            | "stone"
            | "stones"
            | "sulfur"
            | "metal"
            | "bag"
            | "bags"
            | "bed"
            | "beds"
            | "oil"
            | "dome"
            | "mini"
            | "heli"
            | "tc"
            | "fob"
            | "wall"
            | "walls"
            | "door"
            | "doors"
            | "ammo"
            | "gun"
            | "ak"
            | "c4"
    )
}

fn is_item_context_prev_word(prev_lower: &str) -> bool {
    if prev_lower.bytes().all(|b| b.is_ascii_digit()) {
        return true;
    }
    matches!(
        prev_lower,
        "wait"
            | "waiting"
            | "need"
            | "needs"
            | "bring"
            | "no"
            | "shoot"
            | "shooting"
            | "have"
            | "has"
            | "got"
            | "give"
            | "use"
            | "using"
            | "take"
            | "taking"
            | "get"
            | "drop"
            | "farm"
            | "farming"
            | "craft"
            | "crafting"
            | "buy"
            | "sell"
            | "with"
            | "without"
            | "more"
            | "less"
            | "any"
            | "some"
            | "few"
            | "many"
            | "much"
            | "of"
            | "on"
            | "at"
            | "for"
            | "out"
            | "low"
            | "full"
            | "hv"
            | "incen"
            | "incendiary"
    )
}

/// 从实时队友列表提取在当前句子中真实指代队友的安全呼号，避免与 Rust 常见物品词撞名导致误保
pub fn extract_safe_protected_players(members: &[RustMemberItem], clean_text: &str) -> Vec<String> {
    let text_trim = clean_text.trim();
    if text_trim.is_empty() || members.is_empty() {
        return Vec::new();
    }
    let text_lower = text_trim.to_lowercase();
    let tokens: Vec<(&str, String)> = text_trim
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|t| !t.is_empty())
        .map(|t| (t, t.to_ascii_lowercase()))
        .collect();

    let mut out: Vec<String> = Vec::new();
    for m in members {
        for candidate in extract_callsigns_from_member_name(&m.name) {
            let cand_low = candidate.to_lowercase();
            if cand_low.chars().count() < 2 {
                continue;
            }

            if !candidate.is_ascii() {
                if text_lower.contains(&cand_low)
                    && !out.iter().any(|x| x.eq_ignore_ascii_case(&candidate))
                {
                    out.push(candidate);
                    if out.len() >= 6 {
                        return out;
                    }
                }
                continue;
            }

            let plural_low = format!("{cand_low}s");
            let mut matched_safe = false;
            let is_ambiguous = is_ambiguous_item_word(&cand_low);

            for (idx, (raw_tok, tok_low)) in tokens.iter().enumerate() {
                let exact_hit = tok_low == &cand_low;
                let plural_hit = is_ambiguous && tok_low == &plural_low;
                if !exact_hit && !plural_hit {
                    continue;
                }
                if !is_ambiguous {
                    matched_safe = true;
                    break;
                }
                let is_lower_plural = plural_hit && *raw_tok == tok_low.as_str();
                let after_item_ctx = idx > 0 && is_item_context_prev_word(&tokens[idx - 1].1);
                if !is_lower_plural && !after_item_ctx {
                    matched_safe = true;
                    break;
                }
            }

            if matched_safe && !out.iter().any(|x| x.eq_ignore_ascii_case(&candidate)) {
                out.push(candidate);
                if out.len() >= 6 {
                    return out;
                }
            }
        }
    }
    out
}

fn is_outbound_echo(st: &mut BotRuntimeState, clean: &str, now: u64) -> bool {
    if !st.config.message_prefix.is_empty() && clean.starts_with(&st.config.message_prefix) {
        return true;
    }
    if clean.starts_with("[译/") || clean.starts_with("译: ") {
        return true;
    }
    while let Some((_, ts)) = st.recent_outbound.front() {
        if now.saturating_sub(*ts) > OUTBOUND_DEDUP_MS {
            st.recent_outbound.pop_front();
        } else {
            break;
        }
    }
    let clean_trimmed = clean.trim_end_matches('…').trim_end_matches("...");
    st.recent_outbound.iter().any(|(msg, _)| {
        if msg == clean {
            return true;
        }
        if (clean.ends_with('…') || clean.ends_with("...")) && !clean_trimmed.is_empty() {
            return msg.starts_with(clean_trimmed);
        }
        if msg.ends_with('…') {
            let msg_trimmed = msg.trim_end_matches('…');
            return !msg_trimmed.is_empty() && clean.starts_with(msg_trimmed);
        }
        false
    })
}

fn format_bot_message(prefix: &str, body: &str) -> String {
    let p = prefix.trim();
    let b = body.trim();
    let combined = if p.is_empty() || b.starts_with(p) {
        b.to_string()
    } else {
        format!("{p} {b}")
    };
    let count = combined.chars().count();
    if count <= MAX_CHAT_CHARS {
        combined
    } else {
        let mut cut: String = combined.chars().take(MAX_CHAT_CHARS - 1).collect();
        cut.push('…');
        cut
    }
}

fn strip_cmd_prefix<'a>(text: &'a str, configured_prefix: &str) -> Option<&'a str> {
    let trimmed = text.trim();
    if let Some(rest) = trimmed.strip_prefix(configured_prefix) {
        return Some(rest.trim_start());
    }
    if configured_prefix == "!" {
        if let Some(rest) = trimmed.strip_prefix('！') {
            return Some(rest.trim_start());
        }
    }
    None
}

fn parse_chat_command<'a>(message: &'a str, cfg: &BotConfig) -> Option<ParsedCommand<'a>> {
    let body = strip_cmd_prefix(message, &cfg.command_prefix)?;
    if body.is_empty() {
        return None;
    }
    let (head_raw, rest) = match body.split_once(char::is_whitespace) {
        Some((h, r)) => (h.trim(), r.trim()),
        None => (body, ""),
    };
    let head = head_raw.to_ascii_lowercase();

    if cfg.commands.server_enabled
        && (head == cfg.commands.server_alias
            || matches!(head.as_str(), "fwq" | "server" | "pop" | "服"))
    {
        return Some(ParsedCommand::Server);
    }
    if cfg.commands.time_enabled
        && (head == cfg.commands.time_alias || matches!(head.as_str(), "time" | "sj" | "时间"))
    {
        return Some(ParsedCommand::Time);
    }
    if cfg.commands.events_enabled
        && (head == cfg.commands.events_alias
            || matches!(head.as_str(), "events" | "sx" | "刷新" | "事件"))
    {
        return Some(ParsedCommand::Events);
    }
    if cfg.commands.team_enabled
        && (head == cfg.commands.team_alias || matches!(head.as_str(), "team" | "dy" | "队友"))
    {
        return Some(ParsedCommand::Team);
    }
    if cfg.commands.afk_enabled
        && (head == cfg.commands.afk_alias
            || matches!(head.as_str(), "gj" | "afk" | "挂机" | "online" | "zx" | "在线"))
    {
        return Some(ParsedCommand::Afk);
    }
    if cfg.commands.shop_enabled
        && (head == cfg.commands.shop_alias
            || matches!(head.as_str(), "shop" | "smj" | "售卖机" | "商店"))
    {
        return Some(ParsedCommand::Shop(rest));
    }
    if cfg.commands.translate_enabled
        && (head == cfg.commands.translate_alias
            || matches!(head.as_str(), "fy" | "tr" | "翻译"))
    {
        return Some(ParsedCommand::Translate(rest));
    }
    if cfg.commands.help_enabled
        && (head == cfg.commands.help_alias || matches!(head.as_str(), "help" | "bz" | "帮助"))
    {
        return Some(ParsedCommand::Help);
    }
    None
}

fn format_clock(hours: f32) -> String {
    let clamped = if hours.is_finite() {
        hours.rem_euclid(24.0)
    } else {
        12.0
    };
    let h = (clamped.floor() as u32) % 24;
    let m = (((clamped - clamped.floor()) * 60.0).floor() as u32).min(59);
    format!("{h:02}:{m:02}")
}

fn day_phase_and_remaining(st: &RustPlusState) -> (bool, u32) {
    let day_len = if st.day_length_minutes.is_finite() && st.day_length_minutes > 1.0 {
        st.day_length_minutes
    } else {
        45.0
    };
    let per_hour = day_len / 24.0;
    let is_day = st.game_time >= st.sunrise && st.game_time < st.sunset;
    let delta = if is_day {
        st.sunset - st.game_time
    } else if st.game_time < st.sunrise {
        st.sunrise - st.game_time
    } else {
        24.0 - st.game_time + st.sunrise
    };
    let mins = (delta * per_hour).round().max(1.0) as u32;
    (is_day, mins)
}

fn event_label_en(kind: &str, fallback_zh: &str) -> String {
    match kind {
        "cargo" => "Cargo".to_string(),
        "heli" => "Heli".to_string(),
        "ch47" => "CH47".to_string(),
        "crate" => "Crate".to_string(),
        "explosion" => "Boom".to_string(),
        _ => fallback_zh.to_string(),
    }
}

/// 格式化精确阵亡网格 + 格内九宫方位 + 世界坐标
pub fn format_death_location(
    x: i64,
    y: i64,
    fallback_grid: &str,
    map_size: u32,
    lang: BroadcastLang,
) -> (String, String) {
    let ws = if map_size > 0 { map_size } else { 4000 };
    let has_coords = x != 0 || y != 0;
    let (grid, sec_zh, sec_en) = if has_coords {
        grid_detail(x as f64, y as f64, ws)
    } else {
        let g = fallback_grid.trim();
        (
            if g.is_empty() || g == "—" {
                "—".to_string()
            } else {
                g.to_string()
            },
            "",
            "",
        )
    };

    if grid == "—" {
        let zh = "[未知位置]".to_string();
        let en = "[Unknown]".to_string();
        return match lang {
            BroadcastLang::Zh => (zh, en),
            BroadcastLang::En => (en.clone(), en),
            BroadcastLang::Bilingual => ("[未知/Unknown]".to_string(), en),
        };
    }

    let coord_suffix = if has_coords {
        format!("({x},{y})")
    } else {
        String::new()
    };

    let zh_part = if sec_zh.is_empty() {
        format!("[{grid}]{coord_suffix}")
    } else {
        format!("[{grid} {sec_zh}]{coord_suffix}")
    };
    let en_part = if sec_en.is_empty() {
        format!("[{grid}]{coord_suffix}")
    } else {
        format!("[{grid} {sec_en}]{coord_suffix}")
    };
    let bi_part = if sec_zh.is_empty() {
        format!("[{grid}]{coord_suffix}")
    } else {
        format!("[{grid} {sec_zh}/{sec_en}]{coord_suffix}")
    };

    match lang {
        BroadcastLang::Zh => (zh_part, en_part),
        BroadcastLang::En => (en_part.clone(), en_part),
        BroadcastLang::Bilingual => (bi_part, en_part),
    }
}

pub fn format_server_summary(st: &RustPlusState, lang: BroadcastLang) -> String {
    let name: String = if st.server_name.trim().is_empty() {
        match lang {
            BroadcastLang::Zh => "当前服务器".to_string(),
            BroadcastLang::En => "Server".to_string(),
            BroadcastLang::Bilingual => "Server".to_string(),
        }
    } else {
        st.server_name.trim().chars().take(24).collect()
    };
    let (is_day, mins) = day_phase_and_remaining(st);
    let clock = format_clock(st.game_time);
    match lang {
        BroadcastLang::Zh => {
            let phase = if is_day { "白天" } else { "黑夜" };
            let next_label = if is_day { "天黑" } else { "天亮" };
            let queue_part = if st.queued > 0 {
                format!("(排队{})", st.queued)
            } else {
                String::new()
            };
            format!(
                "{name} | 人数 {}/{}{} | 时间 {clock} {phase}({mins}m后{next_label})",
                st.players, st.max_players, queue_part
            )
        }
        BroadcastLang::En => {
            let phase = if is_day { "Day" } else { "Night" };
            let next_label = if is_day { "Night" } else { "Day" };
            let queue_part = if st.queued > 0 {
                format!("(Q:{})", st.queued)
            } else {
                String::new()
            };
            format!(
                "{name} | Pop {}/{}{} | {clock} {phase}({mins}m to {next_label})",
                st.players, st.max_players, queue_part
            )
        }
        BroadcastLang::Bilingual => {
            let phase = if is_day { "白天/Day" } else { "黑夜/Night" };
            let next_label = if is_day { "天黑/Night" } else { "天亮/Day" };
            let queue_part = if st.queued > 0 {
                format!("(排队/Q:{})", st.queued)
            } else {
                String::new()
            };
            format!(
                "{name} | 在线/Pop {}/{}{} | {clock} {phase}({mins}m->{next_label})",
                st.players, st.max_players, queue_part
            )
        }
    }
}

pub fn format_time_summary(st: &RustPlusState, lang: BroadcastLang) -> String {
    let (is_day, mins) = day_phase_and_remaining(st);
    let clock = format_clock(st.game_time);
    let rise = format_clock(st.sunrise);
    let set = format_clock(st.sunset);
    match lang {
        BroadcastLang::Zh => {
            let phase = if is_day { "白天" } else { "黑夜" };
            let next_label = if is_day { "天黑" } else { "天亮" };
            format!("当前时间 {clock} ({phase}) · 约 {mins} 分钟后{next_label} (日出{rise} / 日落{set})")
        }
        BroadcastLang::En => {
            let phase = if is_day { "Day" } else { "Night" };
            let next_label = if is_day { "Night" } else { "Day" };
            format!("Time {clock} ({phase}) · ~{mins}m to {next_label} (Rise {rise} / Set {set})")
        }
        BroadcastLang::Bilingual => {
            let phase = if is_day { "白天/Day" } else { "黑夜/Night" };
            let next_label = if is_day { "天黑/Night" } else { "天亮/Day" };
            format!("时间/Time {clock} ({phase}) · {mins}m后{next_label} (日出/Rise {rise} 日落/Set {set})")
        }
    }
}

pub fn format_events_summary(st: &RustPlusState, lang: BroadcastLang) -> String {
    if st.active_events.is_empty() {
        return match lang {
            BroadcastLang::Zh => "当前地图暂无活跃货船/武直/密码箱事件".to_string(),
            BroadcastLang::En => "No active Cargo/Heli/Crate events on map".to_string(),
            BroadcastLang::Bilingual => "暂无活跃地图事件 | No active Cargo/Heli/Crate events".to_string(),
        };
    }
    match lang {
        BroadcastLang::Zh => {
            let parts: Vec<String> = st
                .active_events
                .iter()
                .take(5)
                .map(|ev| format!("{}[{}]", ev.label, ev.grid))
                .collect();
            format!("当前活跃事件: {}", parts.join(" · "))
        }
        BroadcastLang::En => {
            let parts: Vec<String> = st
                .active_events
                .iter()
                .take(5)
                .map(|ev| format!("{}[{}]", event_label_en(&ev.kind, &ev.label), ev.grid))
                .collect();
            format!("Active Events: {}", parts.join(" · "))
        }
        BroadcastLang::Bilingual => {
            let parts: Vec<String> = st
                .active_events
                .iter()
                .take(4)
                .map(|ev| {
                    format!(
                        "{}/{}[{}]",
                        ev.label,
                        event_label_en(&ev.kind, &ev.label),
                        ev.grid
                    )
                })
                .collect();
            format!("活跃事件/Events: {}", parts.join(" · "))
        }
    }
}

fn collect_afk_members(
    prev_members: &HashMap<String, MemberTrack>,
    rp: &RustPlusState,
    afk_minutes_cfg: u32,
    now: u64,
) -> Vec<AfkMemberInfo> {
    let afk_ms = u64::from(afk_minutes_cfg.max(1)) * 60_000;
    let mut out = Vec::new();
    for m in &rp.members {
        if !m.is_online || !m.is_alive {
            continue;
        }
        if let Some(tr) = prev_members.get(&m.steam_id) {
            let idle_ms = now.saturating_sub(tr.last_move_ms);
            if tr.afk_notified || idle_ms >= afk_ms {
                let mins = (idle_ms / 60_000).max(u64::from(afk_minutes_cfg.max(1)));
                out.push(AfkMemberInfo {
                    steam_id: m.steam_id.clone(),
                    name: m.name.clone(),
                    grid: m.grid.clone(),
                    idle_minutes: mins,
                });
            }
        }
    }
    out
}

fn collect_death_positions(prev_members: &HashMap<String, MemberTrack>) -> HashMap<String, (i64, i64)> {
    let mut out = HashMap::new();
    for (sid, tr) in prev_members {
        if let Some(pos) = tr.last_death_pos {
            out.insert(sid.clone(), pos);
        }
    }
    out
}

pub fn format_team_summary(
    st: &RustPlusState,
    afk_members: &[AfkMemberInfo],
    death_positions: &HashMap<String, (i64, i64)>,
    lang: BroadcastLang,
) -> String {
    if st.members.is_empty() {
        return match lang {
            BroadcastLang::Zh => "当前未获取到队伍成员信息".to_string(),
            BroadcastLang::En => "No team members available".to_string(),
            BroadcastLang::Bilingual => "未获取到队伍信息 | No team data".to_string(),
        };
    }
    let online: Vec<&RustMemberItem> = st.members.iter().filter(|m| m.is_online).collect();
    let dead: Vec<String> = online
        .iter()
        .filter(|m| !m.is_alive)
        .map(|m| {
            let (dx, dy) = if m.x != 0 || m.y != 0 {
                (m.x, m.y)
            } else {
                death_positions.get(&m.steam_id).copied().unwrap_or((0, 0))
            };
            let (loc, _) = format_death_location(dx, dy, &m.grid, st.map_size, lang);
            format!("{}{}", m.name, loc)
        })
        .collect();
    let afks: Vec<String> = afk_members
        .iter()
        .take(3)
        .map(|a| format!("{}[{} {}m]", a.name, a.grid, a.idle_minutes))
        .collect();

    let mut summary = match lang {
        BroadcastLang::Zh => format!("队伍 {}/{} 在线", online.len(), st.members.len()),
        BroadcastLang::En => format!("Team {}/{} Online", online.len(), st.members.len()),
        BroadcastLang::Bilingual => format!("队伍/Team {}/{} 在线/Online", online.len(), st.members.len()),
    };
    if !dead.is_empty() {
        match lang {
            BroadcastLang::Zh => summary.push_str(&format!(" · 阵亡: {}", dead.join("/"))),
            BroadcastLang::En => summary.push_str(&format!(" · Dead: {}", dead.join("/"))),
            BroadcastLang::Bilingual => summary.push_str(&format!(" · 阵亡/Dead: {}", dead.join("/"))),
        }
    }
    if !afks.is_empty() {
        match lang {
            BroadcastLang::Zh => summary.push_str(&format!(" · 挂机({}): {}", afk_members.len(), afks.join("/"))),
            BroadcastLang::En => summary.push_str(&format!(" · AFK({}): {}", afk_members.len(), afks.join("/"))),
            BroadcastLang::Bilingual => summary.push_str(&format!(" · 挂机/AFK({}): {}", afk_members.len(), afks.join("/"))),
        }
    }
    if dead.is_empty() && afks.is_empty() {
        let spots: Vec<String> = online
            .iter()
            .take(4)
            .map(|m| format!("{}[{}]", m.name, m.grid))
            .collect();
        if !spots.is_empty() {
            match lang {
                BroadcastLang::Zh => summary.push_str(&format!(" · 位置: {}", spots.join(" "))),
                BroadcastLang::En => summary.push_str(&format!(" · Pos: {}", spots.join(" "))),
                BroadcastLang::Bilingual => summary.push_str(&format!(" · 位置/Pos: {}", spots.join(" "))),
            }
        }
    }
    summary
}

/// `!gj` 在线玩家与挂机统计：输出战队/队伍当前在线人数、活跃人数、挂机人数与挂机名单
pub fn format_afk_summary(
    st: &RustPlusState,
    afk_members: &[AfkMemberInfo],
    lang: BroadcastLang,
) -> String {
    let team_total = st.members.len();
    let team_online = st.members.iter().filter(|m| m.is_online).count();
    let has_clan = !st.clan_members.is_empty();
    let clan_total = st
        .clan_members
        .len()
        .max(st.clan_member_count.unwrap_or(0));
    let clan_online = st.clan_members.iter().filter(|c| c.is_online).count();

    if team_total == 0 && !has_clan {
        return match lang {
            BroadcastLang::Zh => "当前未获取到战队或队伍在线信息".to_string(),
            BroadcastLang::En => "No clan or team online data available".to_string(),
            BroadcastLang::Bilingual => "未获取到战队/队伍数据 | No clan/team data".to_string(),
        };
    }

    let afk_count = afk_members.len();
    let active_count = team_online.saturating_sub(afk_count);
    let afk_list: Vec<String> = afk_members
        .iter()
        .take(3)
        .map(|a| format!("{}[{} {}m]", a.name, a.grid, a.idle_minutes))
        .collect();
    let clan_tag = st
        .clan_tag
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|t| format!("[{t}]"))
        .unwrap_or_default();

    let mut out = String::new();
    if has_clan {
        match lang {
            BroadcastLang::Zh => {
                out.push_str(&format!("战队{clan_tag}在线 {clan_online}/{clan_total}"));
                if team_total > 0 {
                    out.push_str(&format!(" | 队伍在线 {team_online}/{team_total}"));
                }
            }
            BroadcastLang::En => {
                out.push_str(&format!("Clan{clan_tag} Online {clan_online}/{clan_total}"));
                if team_total > 0 {
                    out.push_str(&format!(" | Team {team_online}/{team_total}"));
                }
            }
            BroadcastLang::Bilingual => {
                out.push_str(&format!("战队/Clan{clan_tag} {clan_online}/{clan_total}"));
                if team_total > 0 {
                    out.push_str(&format!(" | 队伍/Team {team_online}/{team_total}"));
                }
            }
        }
    } else {
        match lang {
            BroadcastLang::Zh => {
                out.push_str(&format!("队伍在线 {team_online}/{team_total} · 活跃 {active_count}人"));
            }
            BroadcastLang::En => {
                out.push_str(&format!("Team Online {team_online}/{team_total} · Active {active_count}"));
            }
            BroadcastLang::Bilingual => {
                out.push_str(&format!("队伍/Team {team_online}/{team_total}在线(活跃/Act:{active_count})"));
            }
        }
    }

    if afk_count == 0 {
        match lang {
            BroadcastLang::Zh => out.push_str(" · 挂机 0人(全员活跃)"),
            BroadcastLang::En => out.push_str(" · AFK 0 (All active)"),
            BroadcastLang::Bilingual => out.push_str(" · 挂机/AFK 0"),
        }
    } else {
        let extra = if afk_count > afk_list.len() {
            format!(" +{}", afk_count - afk_list.len())
        } else {
            String::new()
        };
        match lang {
            BroadcastLang::Zh => out.push_str(&format!(" · 挂机 {afk_count}人: {}{extra}", afk_list.join("/"))),
            BroadcastLang::En => out.push_str(&format!(" · AFK {afk_count}: {}{extra}", afk_list.join("/"))),
            BroadcastLang::Bilingual => {
                out.push_str(&format!(" · 挂机/AFK {afk_count}: {}{extra}", afk_list.join("/")))
            }
        }
    }
    out
}

pub fn format_shop_search(shops: &[VendingShopInfo], query: &str, lang: BroadcastLang) -> String {
    let q = query.trim();
    if shops.is_empty() {
        return match lang {
            BroadcastLang::Zh => "当前地图暂无售卖机数据，请稍候刷新".to_string(),
            BroadcastLang::En => "No vending machine data yet".to_string(),
            BroadcastLang::Bilingual => "暂无售卖机数据 | No vending data yet".to_string(),
        };
    }
    if q.is_empty() {
        let in_stock_count = shops.iter().filter(|s| !s.out_of_stock).count();
        let preview: Vec<String> = shops
            .iter()
            .filter(|s| !s.out_of_stock)
            .take(3)
            .map(|s| format!("[{}]{}", s.grid, s.name))
            .collect();
        return match lang {
            BroadcastLang::Zh => format!(
                "在售商店 {in_stock_count}/{} 家: {} (输入 shop+物品名 可搜货)",
                shops.len(),
                if preview.is_empty() {
                    "均售罄".to_string()
                } else {
                    preview.join(" · ")
                }
            ),
            BroadcastLang::En => format!(
                "Shops {in_stock_count}/{}: {} (use shop <item>)",
                shops.len(),
                if preview.is_empty() {
                    "All empty".to_string()
                } else {
                    preview.join(" · ")
                }
            ),
            BroadcastLang::Bilingual => format!(
                "商店/Shops {in_stock_count}/{}: {}",
                shops.len(),
                if preview.is_empty() {
                    "均售罄/Empty".to_string()
                } else {
                    preview.join(" · ")
                }
            ),
        };
    }

    let ids = find_item_ids_by_query(q);
    let q_low = q.to_ascii_lowercase();
    let mut matches = Vec::new();
    for shop in shops {
        let shop_name_hit = shop.name.to_ascii_lowercase().contains(&q_low);
        for offer in &shop.offers {
            if offer.amount_in_stock <= 0 {
                continue;
            }
            let item_hit = ids.contains(&offer.item_id)
                || offer.item_name.to_ascii_lowercase().contains(&q_low);
            if item_hit || shop_name_hit {
                let item_disp = item_display_name_lang(offer.item_id, offer.item_is_blueprint, lang);
                let cur_disp = item_display_name_lang(offer.currency_id, false, lang);
                let stock_tag = match lang {
                    BroadcastLang::Zh => format!("余{}", offer.amount_in_stock),
                    BroadcastLang::En => format!("left {}", offer.amount_in_stock),
                    BroadcastLang::Bilingual => format!("余/left {}", offer.amount_in_stock),
                };
                matches.push(format!(
                    "[{}]{}:{}x{}={}{} ({stock_tag})",
                    shop.grid,
                    shop.name.chars().take(10).collect::<String>(),
                    item_disp,
                    offer.quantity,
                    offer.cost_per_item,
                    cur_disp,
                ));
                if matches.len() >= 2 {
                    break;
                }
            }
        }
        if matches.len() >= 2 {
            break;
        }
    }
    if matches.is_empty() {
        match lang {
            BroadcastLang::Zh => format!("全图售卖机暂未搜到「{q}」的现货"),
            BroadcastLang::En => format!("No stock found for \"{q}\""),
            BroadcastLang::Bilingual => format!("未搜到「{q}」现货 | No stock for \"{q}\""),
        }
    } else {
        matches.join(" | ")
    }
}

pub fn format_help_summary(cfg: &BotConfig) -> String {
    let lang = BroadcastLang::from_config(&cfg.broadcast_lang);
    let p = &cfg.command_prefix;
    let mut parts = Vec::new();
    if cfg.commands.server_enabled {
        parts.push(match lang {
            BroadcastLang::Zh => format!("{p}{}服况", cfg.commands.server_alias),
            BroadcastLang::En => format!("{p}{}(server)", cfg.commands.server_alias),
            BroadcastLang::Bilingual => format!("{p}{}服况/Pop", cfg.commands.server_alias),
        });
    }
    if cfg.commands.time_enabled {
        parts.push(match lang {
            BroadcastLang::Zh => format!("{p}{}时间", cfg.commands.time_alias),
            BroadcastLang::En => format!("{p}{}(time)", cfg.commands.time_alias),
            BroadcastLang::Bilingual => format!("{p}{}时间/Time", cfg.commands.time_alias),
        });
    }
    if cfg.commands.team_enabled {
        parts.push(match lang {
            BroadcastLang::Zh => format!("{p}{}队友", cfg.commands.team_alias),
            BroadcastLang::En => format!("{p}{}(team)", cfg.commands.team_alias),
            BroadcastLang::Bilingual => format!("{p}{}队友/Team", cfg.commands.team_alias),
        });
    }
    if cfg.commands.afk_enabled {
        parts.push(match lang {
            BroadcastLang::Zh => format!("{p}{}在线挂机", cfg.commands.afk_alias),
            BroadcastLang::En => format!("{p}{}(online/AFK)", cfg.commands.afk_alias),
            BroadcastLang::Bilingual => format!("{p}{}在线/AFK", cfg.commands.afk_alias),
        });
    }
    if cfg.commands.translate_enabled {
        parts.push(match lang {
            BroadcastLang::Zh => format!("{p}{}翻译", cfg.commands.translate_alias),
            BroadcastLang::En => format!("{p}{}(translate)", cfg.commands.translate_alias),
            BroadcastLang::Bilingual => format!("{p}{}翻译/Tr", cfg.commands.translate_alias),
        });
    }
    if parts.is_empty() {
        match lang {
            BroadcastLang::Zh => "指令列表暂未启用".to_string(),
            BroadcastLang::En => "No commands enabled".to_string(),
            BroadcastLang::Bilingual => "指令未启用 | No commands enabled".to_string(),
        }
    } else {
        match lang {
            BroadcastLang::Zh => format!("可用指令: {}", parts.join(" ")),
            BroadcastLang::En => format!("Commands: {}", parts.join(" ")),
            BroadcastLang::Bilingual => format!("指令/Cmds: {}", parts.join(" ")),
        }
    }
}

fn is_offer_watched(cfg: &BotConfig, shop_name: &str, item_id: i32, item_name: &str) -> bool {
    if cfg.watched_item_ids.contains(&item_id) {
        return true;
    }
    let shop_low = shop_name.to_ascii_lowercase();
    let item_low = item_name.to_ascii_lowercase();
    for custom in &cfg.custom_watched_items {
        if custom.item_id == Some(item_id) {
            return true;
        }
        if !custom.keyword.is_empty() {
            let kw = custom.keyword.to_ascii_lowercase();
            if item_low.contains(&kw) || shop_low.contains(&kw) {
                return true;
            }
        }
    }
    false
}

fn world_event_info(
    marker_type: i32,
    alerts: &BotAlertSettings,
) -> Option<(&'static str, &'static str, bool)> {
    match marker_type {
        5 => Some(("货船已刷新", "Cargo Ship spawned", alerts.cargo)),
        8 => Some(("武装直升机已出动", "Patrol Heli spawned", alerts.heli)),
        4 => Some(("运输直升机 CH47 正在巡航", "CH47 Chinook spawned", alerts.ch47)),
        6 => Some(("地图出现密码箱", "Locked Crate dropped", alerts.crate_drop)),
        2 => Some(("附近发生爆炸/击落事件", "Explosion/Crash detected", alerts.explosion)),
        _ => None,
    }
}

fn cooldown_allow(st: &mut BotRuntimeState, key: &str, now: u64) -> bool {
    if let Some(last) = st.cooldowns.get(key) {
        if now.saturating_sub(*last) < EVENT_COOLDOWN_MS {
            return false;
        }
    }
    st.cooldowns.insert(key.to_string(), now);
    true
}

fn diff_marker_events(
    st: &mut BotRuntimeState,
    rp: &RustPlusState,
    markers: &[AppMarker],
    now: u64,
) -> Vec<String> {
    let ws = if rp.map_size > 0 { rp.map_size } else { 4000 };
    let cfg = st.config.clone();
    let lang = BroadcastLang::from_config(&cfg.broadcast_lang);

    let mut current_map: HashMap<u32, MarkerBaseline> = HashMap::new();
    let mut vending_shops = Vec::new();

    for mk in markers {
        let g = grid_ref(mk.x as f64, mk.y as f64, ws);
        let grid = if g.is_empty() || g == "—" {
            match lang {
                BroadcastLang::Zh => "海面".to_string(),
                BroadcastLang::En => "Sea".to_string(),
                BroadcastLang::Bilingual => "海面/Sea".to_string(),
            }
        } else {
            g
        };
        let shop_name = mk
            .name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("无名售卖机")
            .to_string();

        let mut stocks: HashMap<(i32, bool), i32> = HashMap::new();
        let mut offers = Vec::new();
        if mk.r#type == 3 {
            for so in &mk.sell_orders {
                let entry = stocks.entry((so.item_id, so.item_is_blueprint)).or_insert(0);
                *entry = (*entry).saturating_add(so.amount_in_stock.max(0));
                let item_name = item_display_name(so.item_id, so.item_is_blueprint);
                let currency_name = item_display_name(so.currency_id, so.currency_is_blueprint);
                let watched = is_offer_watched(&cfg, &shop_name, so.item_id, &item_name);
                offers.push(VendingOfferInfo {
                    item_id: so.item_id,
                    item_name,
                    quantity: so.quantity,
                    currency_id: so.currency_id,
                    currency_name,
                    cost_per_item: so.cost_per_item,
                    amount_in_stock: so.amount_in_stock,
                    item_is_blueprint: so.item_is_blueprint,
                    watched,
                });
            }
            vending_shops.push(VendingShopInfo {
                marker_id: mk.id,
                name: shop_name.clone(),
                grid: grid.clone(),
                out_of_stock: mk.out_of_stock.unwrap_or(false),
                offers,
            });
        }

        current_map.insert(
            mk.id,
            MarkerBaseline {
                r#type: mk.r#type,
                name: shop_name,
                grid,
                stocks,
            },
        );
    }

    st.live_vending = vending_shops;

    if !st.initialized_markers {
        st.prev_markers = current_map;
        st.initialized_markers = true;
        return Vec::new();
    }

    let mut alerts = Vec::new();
    if cfg.enabled {
        // 先检查世界动态刷新
        for (id, cur) in &current_map {
            if !st.prev_markers.contains_key(id) {
                if let Some((label_zh, label_en, enabled)) =
                    world_event_info(cur.r#type, &cfg.alerts)
                {
                    if enabled && cooldown_allow(st, &format!("ev:{}:{}", cur.r#type, cur.grid), now) {
                        let msg = match lang {
                            BroadcastLang::Zh => format!("{label_zh} · 位置 [{}]", cur.grid),
                            BroadcastLang::En => format!("{label_en} at [{}]", cur.grid),
                            BroadcastLang::Bilingual => {
                                format!("{label_zh} [{}] | {label_en} [{}]", cur.grid, cur.grid)
                            }
                        };
                        alerts.push(msg);
                    }
                }
            }
        }

        // 检查售卖机上线 & 具体关注物品上架/补货
        for mk in markers {
            if mk.r#type != 3 {
                continue;
            }
            let cur = match current_map.get(&mk.id) {
                Some(v) => v,
                None => continue,
            };
            let prev_stocks = st.prev_markers.get(&mk.id).map(|p| p.stocks.clone());
            if prev_stocks.is_none() && cfg.alerts.vending_new {
                let sample: Vec<String> = mk
                    .sell_orders
                    .iter()
                    .filter(|o| o.amount_in_stock > 0)
                    .take(3)
                    .map(|o| item_display_name_lang(o.item_id, o.item_is_blueprint, lang))
                    .collect();
                if cooldown_allow(st, &format!("vend_new:{mk_id}", mk_id = mk.id), now) {
                    let short_shop: String = cur.name.chars().take(16).collect();
                    let msg = match lang {
                        BroadcastLang::Zh => {
                            let items_text = if sample.is_empty() {
                                "暂无库存".to_string()
                            } else {
                                format!("在售: {}", sample.join("/"))
                            };
                            format!("新售卖机上线 [{}] {short_shop} ({items_text})", cur.grid)
                        }
                        BroadcastLang::En => {
                            let items_text = if sample.is_empty() {
                                "Empty".to_string()
                            } else {
                                format!("Selling: {}", sample.join("/"))
                            };
                            format!("New Shop [{}] {short_shop} ({items_text})", cur.grid)
                        }
                        BroadcastLang::Bilingual => {
                            let items_text = if sample.is_empty() {
                                "无库存/Empty".to_string()
                            } else {
                                sample.join(",")
                            };
                            format!(
                                "新售卖机上线/New Shop [{}] {short_shop} ({items_text})",
                                cur.grid
                            )
                        }
                    };
                    alerts.push(msg);
                }
            }

            if cfg.alerts.vending_watched_items {
                for so in &mk.sell_orders {
                    if so.amount_in_stock <= 0 {
                        continue;
                    }
                    let item_name_zh = item_display_name(so.item_id, so.item_is_blueprint);
                    if !is_offer_watched(&cfg, &cur.name, so.item_id, &item_name_zh) {
                        continue;
                    }
                    let was_stocked = prev_stocks
                        .as_ref()
                        .and_then(|stocks| stocks.get(&(so.item_id, so.item_is_blueprint)))
                        .copied()
                        .unwrap_or(0)
                        > 0;
                    if !was_stocked
                        && cooldown_allow(
                            st,
                            &format!("vend_item:{}:{}:{}", mk.id, so.item_id, so.item_is_blueprint),
                            now,
                        )
                    {
                        let item_disp = item_display_name_lang(so.item_id, so.item_is_blueprint, lang);
                        let currency_disp =
                            item_display_name_lang(so.currency_id, so.currency_is_blueprint, lang);
                        let short_shop: String = cur.name.chars().take(12).collect();
                        let msg = match lang {
                            BroadcastLang::Zh => format!(
                                "货架提醒 [{}] {short_shop}: {item_disp}x{}={}{currency_disp}(余{})",
                                cur.grid, so.quantity, so.cost_per_item, so.amount_in_stock
                            ),
                            BroadcastLang::En => format!(
                                "Shop Alert [{}] {short_shop}: {item_disp}x{}={}{currency_disp}(left {})",
                                cur.grid, so.quantity, so.cost_per_item, so.amount_in_stock
                            ),
                            BroadcastLang::Bilingual => format!(
                                "货架/Shop [{}] {short_shop}: {item_disp}x{}={}{currency_disp}(余/{})",
                                cur.grid, so.quantity, so.cost_per_item, so.amount_in_stock
                            ),
                        };
                        alerts.push(msg);
                    }
                }
            }
        }
    }

    st.prev_markers = current_map;
    st.cooldowns
        .retain(|_, ts| now.saturating_sub(*ts) <= EVENT_COOLDOWN_MS * 2);
    alerts
}

fn diff_team_events(st: &mut BotRuntimeState, rp: &RustPlusState, now: u64) -> Vec<String> {
    if rp.members.is_empty() {
        return Vec::new();
    }

    let cfg = st.config.clone();
    let lang = BroadcastLang::from_config(&cfg.broadcast_lang);
    let afk_ms = u64::from(cfg.alerts.team_afk_minutes.max(1)) * 60_000;

    if !st.initialized_team {
        for m in &rp.members {
            let dt = m.death_time.unwrap_or(0);
            st.prev_members.insert(
                m.steam_id.clone(),
                MemberTrack {
                    name: m.name.clone(),
                    is_online: m.is_online,
                    is_alive: m.is_alive,
                    x: m.x,
                    y: m.y,
                    death_time: dt,
                    spawn_time: m.spawn_time.unwrap_or(0),
                    last_move_ms: now,
                    afk_notified: false,
                    last_death_pos: if !m.is_alive && (m.x != 0 || m.y != 0) {
                        Some((m.x, m.y))
                    } else {
                        None
                    },
                    last_death_alert_ms: 0,
                    last_alerted_death_time: dt,
                },
            );
        }
        st.initialized_team = true;
        return Vec::new();
    }

    let mut alerts = Vec::new();
    for m in &rp.members {
        let sid = &m.steam_id;
        let cur_death_time = m.death_time.unwrap_or(0);
        let cur_spawn_time = m.spawn_time.unwrap_or(0);
        let Some(prev) = st.prev_members.get(sid).cloned() else {
            st.prev_members.insert(
                sid.clone(),
                MemberTrack {
                    name: m.name.clone(),
                    is_online: m.is_online,
                    is_alive: m.is_alive,
                    x: m.x,
                    y: m.y,
                    death_time: cur_death_time,
                    spawn_time: cur_spawn_time,
                    last_move_ms: now,
                    afk_notified: false,
                    last_death_pos: if !m.is_alive && (m.x != 0 || m.y != 0) {
                        Some((m.x, m.y))
                    } else {
                        None
                    },
                    last_death_alert_ms: 0,
                    last_alerted_death_time: cur_death_time,
                },
            );
            continue;
        };

        let moved = (m.x - prev.x).abs() >= 3 || (m.y - prev.y).abs() >= 3;
        let alive_to_dead = prev.is_alive && !m.is_alive;
        let death_ts_advanced = cur_death_time > 0 && cur_death_time > prev.death_time;
        // 避免同一死亡事件在上一帧已通过 alive_to_dead 播报（当时 death_time 尚未刷新）后，下一帧 death_time 补齐时重复播报
        let suppress_stale_ts_dup = !alive_to_dead
            && !m.is_alive
            && !prev.is_alive
            && prev.last_death_alert_ms > 0
            && now.saturating_sub(prev.last_death_alert_ms) < 4_000
            && prev.last_alerted_death_time == prev.death_time;
        // 在线死亡 / 轮询间隔内秒复活(death_time 递增) / 离线睡姿被抄家击杀 均能准确触发；
        // 若 mod 服在玩家下线瞬间把 is_alive 置 false 但 death_time 未增长，则不误报
        let just_died = if alive_to_dead && (m.is_online || !prev.is_online) {
            true
        } else if death_ts_advanced && !suppress_stale_ts_dup {
            true
        } else {
            false
        };

        // 阵亡坐标选取：
        // 1) 若玩家在两次轮询间隙已秒复活（just_died && m.is_alive），当前 m.x/m.y 已是新床/睡袋坐标，必须取阵亡前的 prev 坐标；
        // 2) 若当前仍处于死亡状态且坐标非零，优先取服务端给出的阵亡点 m.x/m.y；
        // 3) 若阵亡瞬间坐标被清零 (0,0)，自动回退到阵亡前最后已知坐标 prev。
        let death_coords = if just_died && m.is_alive && (prev.x != 0 || prev.y != 0) {
            (prev.x, prev.y)
        } else if m.x != 0 || m.y != 0 {
            (m.x, m.y)
        } else if prev.x != 0 || prev.y != 0 {
            (prev.x, prev.y)
        } else {
            (0, 0)
        };
        let mut next = MemberTrack {
            name: m.name.clone(),
            is_online: m.is_online,
            is_alive: m.is_alive,
            x: if !m.is_alive && m.x == 0 && m.y == 0 {
                prev.x
            } else {
                m.x
            },
            y: if !m.is_alive && m.x == 0 && m.y == 0 {
                prev.y
            } else {
                m.y
            },
            death_time: cur_death_time.max(prev.death_time),
            spawn_time: cur_spawn_time.max(prev.spawn_time),
            last_move_ms: if moved || !m.is_online || !m.is_alive || !prev.is_online || !prev.is_alive {
                now
            } else {
                prev.last_move_ms
            },
            afk_notified: prev.afk_notified,
            last_death_pos: if just_died {
                Some(death_coords)
            } else if m.is_alive {
                None
            } else {
                prev.last_death_pos
            },
            last_death_alert_ms: if just_died {
                now
            } else {
                prev.last_death_alert_ms
            },
            last_alerted_death_time: if just_died || suppress_stale_ts_dup {
                cur_death_time.max(prev.last_alerted_death_time)
            } else {
                prev.last_alerted_death_time
            },
        };

        if cfg.enabled {
            if !prev.is_online && m.is_online && cfg.alerts.team_online {
                let msg = match lang {
                    BroadcastLang::Zh => format!("队友 {} 已上线 [{}]", m.name, m.grid),
                    BroadcastLang::En => format!("{} is online [{}]", m.name, m.grid),
                    BroadcastLang::Bilingual => {
                        format!("队友 {} 已上线 [{}] | {} online [{}]", m.name, m.grid, m.name, m.grid)
                    }
                };
                alerts.push(msg);
            } else if prev.is_online && !m.is_online && cfg.alerts.team_offline {
                let msg = match lang {
                    BroadcastLang::Zh => format!("队友 {} 已下线", m.name),
                    BroadcastLang::En => format!("{} went offline", m.name),
                    BroadcastLang::Bilingual => {
                        format!("队友 {} 已下线 | {} offline", m.name, m.name)
                    }
                };
                alerts.push(msg);
            }

            if just_died && cfg.alerts.team_death {
                let (loc_primary, loc_en) = format_death_location(
                    death_coords.0,
                    death_coords.1,
                    &m.grid,
                    rp.map_size,
                    lang,
                );
                let offline_zh = if !m.is_online { "(离线)" } else { "" };
                let offline_en = if !m.is_online { " (offline)" } else { "" };
                let msg = match lang {
                    BroadcastLang::Zh => format!("队友 {}{} 在 {} 阵亡", m.name, offline_zh, loc_primary),
                    BroadcastLang::En => format!("{}{} died at {}", m.name, offline_en, loc_primary),
                    BroadcastLang::Bilingual => {
                        format!(
                            "队友 {}{} 阵亡 {} | {}{} died at {}",
                            m.name, offline_zh, loc_primary, m.name, offline_en, loc_en
                        )
                    }
                };
                alerts.push(msg);
            }

            if m.is_online && m.is_alive {
                if moved {
                    if prev.afk_notified && cfg.alerts.team_afk_return {
                        let msg = match lang {
                            BroadcastLang::Zh => {
                                format!("队友 {} 结束挂机恢复活动 [{}]", m.name, m.grid)
                            }
                            BroadcastLang::En => {
                                format!("{} is back from AFK [{}]", m.name, m.grid)
                            }
                            BroadcastLang::Bilingual => format!(
                                "队友 {} 结束挂机 [{}] | {} back from AFK [{}]",
                                m.name, m.grid, m.name, m.grid
                            ),
                        };
                        alerts.push(msg);
                    }
                    next.afk_notified = false;
                } else if !prev.afk_notified
                    && now.saturating_sub(prev.last_move_ms) >= afk_ms
                {
                    next.afk_notified = true;
                    if cfg.alerts.team_afk {
                        let mins = cfg.alerts.team_afk_minutes;
                        let msg = match lang {
                            BroadcastLang::Zh => {
                                format!("队友 {} 已在 [{}] 挂机超过 {} 分钟", m.name, m.grid, mins)
                            }
                            BroadcastLang::En => {
                                format!("{} is AFK at [{}] (>{}m)", m.name, m.grid, mins)
                            }
                            BroadcastLang::Bilingual => format!(
                                "队友 {} 在 [{}] 挂机超过 {} 分钟 | {} AFK [{}] (>{}m)",
                                m.name, m.grid, mins, m.name, m.grid, mins
                            ),
                        };
                        alerts.push(msg);
                    }
                }
            } else {
                next.afk_notified = false;
            }
        } else if moved || !m.is_online || !m.is_alive {
            next.afk_notified = false;
        }

        st.prev_members.insert(sid.clone(), next);
    }

    let active_sids: HashSet<&str> = rp.members.iter().map(|m| m.steam_id.as_str()).collect();
    st.prev_members
        .retain(|sid, _| active_sids.contains(sid.as_str()));
    st.cooldowns
        .retain(|_, ts| now.saturating_sub(*ts) <= EVENT_COOLDOWN_MS * 2);

    alerts
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rustplus::RustEventItem;
    use crate::rustplus_proto::AppMarkerSellOrder;

    fn sample_state() -> RustPlusState {
        RustPlusState {
            connected: true,
            server_name: "VitalRust 2x".to_string(),
            map_size: 4000,
            players: 188,
            max_players: 300,
            queued: 5,
            game_time: 14.5,
            sunrise: 6.0,
            sunset: 20.0,
            day_length_minutes: 45.0,
            active_events: vec![RustEventItem {
                kind: "cargo".to_string(),
                grid: "M22".to_string(),
                label: "货船".to_string(),
            }],
            members: vec![RustMemberItem {
                steam_id: "76561198011111111".to_string(),
                name: "Kestrel".to_string(),
                grid: "M14".to_string(),
                x: 2000,
                y: 2000,
                is_alive: true,
                is_online: false,
                is_leader: true,
                hp: 100,
                spawn_time: None,
                death_time: None,
            }],
            ..Default::default()
        }
    }

    fn make_runtime(cfg: BotConfig) -> BotRuntimeState {
        BotRuntimeState {
            config: cfg,
            logs: VecDeque::new(),
            recent_outbound: VecDeque::new(),
            recent_chat: VecDeque::with_capacity(4),
            cooldowns: HashMap::new(),
            initialized_markers: false,
            prev_markers: HashMap::new(),
            initialized_team: false,
            prev_members: HashMap::new(),
            live_vending: Vec::new(),
            self_steam_id: 76561198011111111,
            connected_at_sec: 0,
            log_seq: 1,
            session_not_found: false,
            clan_unavailable: false,
            not_found_logged: false,
            last_ignore_self_hint_ms: 0,
        }
    }

    #[test]
    fn test_command_parsing_with_default_fullwidth_and_custom_prefix() {
        let mut cfg = BotConfig::default();
        assert!(matches!(parse_chat_command("!fwq", &cfg), Some(ParsedCommand::Server)));
        assert!(matches!(parse_chat_command("！fwq", &cfg), Some(ParsedCommand::Server)));
        assert!(matches!(
            parse_chat_command("!shop 硫磺", &cfg),
            Some(ParsedCommand::Shop("硫磺"))
        ));
        assert!(matches!(
            parse_chat_command("!fy en need hv rockets", &cfg),
            Some(ParsedCommand::Translate("en need hv rockets"))
        ));
        assert!(parse_chat_command("hello team", &cfg).is_none());

        cfg.command_prefix = "/".to_string();
        cfg.commands.server_alias = "fuwuqi".to_string();
        assert!(matches!(
            parse_chat_command("/fuwuqi", &cfg),
            Some(ParsedCommand::Server)
        ));
        assert!(parse_chat_command("!fwq", &cfg).is_none());
    }

    #[test]
    fn test_item_catalog_lookup_uses_real_ids() {
        let sulfur_ids = find_item_ids_by_query("硫磺");
        assert!(sulfur_ids.contains(&-1581843485));
        let turret_ids = find_item_ids_by_query("炮台");
        assert!(turret_ids.contains(&-2139580305));
        let garage_ids = find_item_ids_by_query("车库门");
        assert!(garage_ids.contains(&-148794216));
        let c4_ids = find_item_ids_by_query("c4");
        assert!(c4_ids.contains(&1248356124));
        assert_eq!(item_display_name(1545779598, false), "AK-47 突击步枪");
    }

    #[test]
    fn test_marker_diff_baseline_events_and_watched_vending_items() {
        let mut cfg = BotConfig::default();
        cfg.broadcast_lang = "zh".to_string();
        let mut st = make_runtime(cfg);
        let rp = sample_state();

        let empty_vending = AppMarker {
            id: 100,
            r#type: 3,
            x: 1500.0,
            y: 2500.0,
            steam_id: None,
            name: Some("Ammo Shop".to_string()),
            out_of_stock: Some(true),
            sell_orders: vec![AppMarkerSellOrder {
                item_id: -1581843485,
                quantity: 500,
                currency_id: -932201673,
                cost_per_item: 100,
                amount_in_stock: 0,
                item_is_blueprint: false,
                currency_is_blueprint: false,
            }],
        };

        // 首帧仅静默建立基线
        let first = diff_marker_events(&mut st, &rp, std::slice::from_ref(&empty_vending), 100_000);
        assert!(first.is_empty());
        assert_eq!(st.live_vending.len(), 1);

        // 第二帧新增货船 + 新售卖机 + 老售卖机硫磺补货
        let mut restocked_vending = empty_vending;
        restocked_vending.out_of_stock = Some(false);
        restocked_vending.sell_orders[0].amount_in_stock = 4;

        let new_cargo = AppMarker {
            id: 200,
            r#type: 5,
            x: 200.0,
            y: 200.0,
            steam_id: None,
            name: None,
            out_of_stock: None,
            sell_orders: Vec::new(),
        };

        let new_shop = AppMarker {
            id: 300,
            r#type: 3,
            x: 1800.0,
            y: 2200.0,
            steam_id: None,
            name: Some("Boom Deal".to_string()),
            out_of_stock: Some(false),
            sell_orders: vec![AppMarkerSellOrder {
                item_id: 1248356124,
                quantity: 1,
                currency_id: -932201673,
                cost_per_item: 500,
                amount_in_stock: 2,
                item_is_blueprint: false,
                currency_is_blueprint: false,
            }],
        };

        let second = diff_marker_events(
            &mut st,
            &rp,
            &[restocked_vending.clone(), new_cargo.clone(), new_shop.clone()],
            110_000,
        );
        assert!(second.iter().any(|m| m.contains("货船已刷新")));
        assert!(second.iter().any(|m| m.contains("新售卖机上线") && m.contains("Boom Deal")));
        assert!(second.iter().any(|m| m.contains("硫磺x500=100废料")));
        assert!(second.iter().any(|m| m.contains("C4 定时炸药x1=500废料")));

        // 冷却期内同事件不重复刷屏
        let third = diff_marker_events(
            &mut st,
            &rp,
            &[restocked_vending, new_cargo, new_shop],
            120_000,
        );
        assert!(third.is_empty());
    }

    #[test]
    fn test_team_diff_online_death_and_afk() {
        let mut cfg = BotConfig::default();
        cfg.alerts.team_afk_minutes = 5;
        cfg.alerts.team_afk_return = true;
        let mut st = make_runtime(cfg);
        let mut rp = sample_state();

        assert!(diff_team_events(&mut st, &rp, 10_000).is_empty());

        // 队友上线
        rp.members[0].is_online = true;
        let a1 = diff_team_events(&mut st, &rp, 20_000);
        assert!(a1.iter().any(|m| m.contains("已上线")));

        // 静止超过 5 分钟触发挂机
        let a2 = diff_team_events(&mut st, &rp, 20_000 + 305_000);
        assert!(a2.iter().any(|m| m.contains("挂机超过 5 分钟")));

        // 移动后解除挂机
        rp.members[0].x = 2020;
        let a3 = diff_team_events(&mut st, &rp, 330_000);
        assert!(a3.iter().any(|m| m.contains("结束挂机")));

        // 阵亡（含格内具体方位与坐标，且在默认双语模式下包含中英文）
        rp.members[0].is_alive = false;
        let a4 = diff_team_events(&mut st, &rp, 340_000);
        assert!(a4.iter().any(|m| m.contains("阵亡") && m.contains("died at") && m.contains("(2020,2000)")));

        // 退队后应从 prev_members 清理，过期 cooldowns 也应被清理
        st.cooldowns.insert("old-ev".to_string(), 100);
        rp.members.push(RustMemberItem {
            steam_id: "76561198022222222".to_string(),
            name: "Temp".to_string(),
            grid: "A1".to_string(),
            x: 100,
            y: 100,
            is_alive: true,
            is_online: true,
            is_leader: false,
            hp: 100,
            spawn_time: None,
            death_time: None,
        });
        let _ = diff_team_events(&mut st, &rp, 350_000);
        assert_eq!(st.prev_members.len(), 2);
        rp.members.pop();
        let _ = diff_team_events(&mut st, &rp, 350_000 + EVENT_COOLDOWN_MS * 3);
        assert_eq!(st.prev_members.len(), 1);
        assert!(!st.cooldowns.contains_key("old-ev"));
    }

    #[test]
    fn test_outbound_echo_guard() {
        let mut st = make_runtime(BotConfig::default());
        RustPlusBot::record_outbound_locked(&mut st, "普通文本测试");
        let long_msg = "x".repeat(123) + "…";
        RustPlusBot::record_outbound_locked(&mut st, &long_msg);

        assert_eq!(MAX_CHAT_CHARS, 124);
        assert!(is_outbound_echo(&mut st, "[SBX] 货船已刷新", now_ms()));
        assert!(is_outbound_echo(&mut st, "[译/Bob] hello", now_ms()));
        assert!(is_outbound_echo(&mut st, "译: 需要 4 发高速火箭", now_ms()));
        assert!(is_outbound_echo(&mut st, "普通文本测试", now_ms()));
        assert!(is_outbound_echo(&mut st, &format!("{}…", "x".repeat(60)), now_ms()));
        assert!(!is_outbound_echo(&mut st, "!fwq", now_ms()));
    }

    #[test]
    fn test_bidirectional_translation_and_inline_target_resolution() {
        // 默认开启中↔英双向互译，即使 target_lang 为 zh-CN，中文消息也自动译为 en
        let bi_settings = BotChatTranslateSettings {
            enabled: true,
            bidirectional: true,
            source_lang: "zh-CN".to_string(),
            target_lang: "zh-CN".to_string(),
            reply_channel: "same".to_string(),
            ignore_self: true,
        };
        assert_eq!(
            resolve_auto_translate_target("大油井有人打架", &bi_settings).map(|(t, _)| t),
            Some("en".to_string())
        );
        assert_eq!(
            resolve_auto_translate_target("doorcampers at front", &bi_settings).map(|(t, _)| t),
            Some("zh-CN".to_string())
        );
        assert_eq!(
            resolve_auto_translate_target("привет команда", &bi_settings).map(|(t, _)| t),
            Some("zh-CN".to_string())
        );

        // 关闭双向互译后遵循单向 source_lang -> target_lang 逻辑
        let uni_settings = BotChatTranslateSettings {
            enabled: true,
            bidirectional: false,
            source_lang: "auto".to_string(),
            target_lang: "zh-CN".to_string(),
            reply_channel: "same".to_string(),
            ignore_self: true,
        };
        assert_eq!(
            resolve_auto_translate_target("大油井有人打架", &uni_settings),
            None
        );
        assert_eq!(
            resolve_auto_translate_target("need rockets", &uni_settings).map(|(t, _)| t),
            Some("zh-CN".to_string())
        );

        // !fy 内联翻译目标推断与同语种反转
        assert_eq!(resolve_inline_translate_target("需要高金", None, "zh-CN"), "en");
        assert_eq!(resolve_inline_translate_target("need hqm", None, "en"), "zh-CN");
        assert_eq!(resolve_inline_translate_target("need hqm", None, "ru"), "ru");
        assert_eq!(resolve_inline_translate_target("需要高金", Some("ru"), "en"), "ru");
    }

    #[test]
    fn test_extract_safe_protected_players_avoids_item_collisions() {
        let mk_member = |name: &str| RustMemberItem {
            steam_id: "76561198000000001".to_string(),
            name: name.to_string(),
            grid: "M14".to_string(),
            x: 1000,
            y: 1000,
            is_alive: true,
            is_online: true,
            is_leader: false,
            hp: 100,
            spawn_time: None,
            death_time: None,
        };
        let members = vec![
            mk_member("[TAG] Rocket"),
            mk_member("Alpha"),
            mk_member("CLN | Bravo"),
        ];

        // "wait rocket" 中 rocket 处于物品语境，不应保护；"need 4 rockets" 同理
        assert!(extract_safe_protected_players(&members, "wait rocket").is_empty());
        assert!(extract_safe_protected_players(&members, "need 4 rockets").is_empty());

        // "Rocket come M14" / "Alpha and Bravo push oil" 应正常保护呼号
        assert_eq!(
            extract_safe_protected_players(&members, "Rocket come M14"),
            vec!["Rocket".to_string()]
        );
        assert_eq!(
            extract_safe_protected_players(&members, "Alpha and Bravo push oil"),
            vec!["Alpha".to_string(), "Bravo".to_string()]
        );
    }

    #[test]
    fn test_circuit_breakers_for_not_found_and_no_clan() {
        let mut st = make_runtime(BotConfig::default());
        assert!(!RustPlusBot::should_skip_auto_alert_locked(&st, "team"));
        assert!(!RustPlusBot::should_skip_auto_alert_locked(&st, "clan"));

        // 战队频道报 no_clan 后仅熔断 clan 自动播报，不影响 team
        RustPlusBot::handle_send_error_locked(
            &mut st,
            "clan",
            "[SBX] test",
            "当前账号未加入战队或该服务器未开启战队聊天",
            "自动播报",
        );
        assert!(st.clan_unavailable);
        assert!(RustPlusBot::should_skip_auto_alert_locked(&st, "clan"));
        assert!(!RustPlusBot::should_skip_auto_alert_locked(&st, "team"));

        // not_found 触发全局会话熔断，且多次调用仅记录 1 条日志不刷屏
        RustPlusBot::handle_send_error_locked(
            &mut st,
            "team",
            "[SBX] test",
            "发送到队伍失败: not_found",
            "自动播报",
        );
        assert!(st.session_not_found);
        assert!(st.not_found_logged);
        assert!(RustPlusBot::should_skip_auto_alert_locked(&st, "team"));
        let log_count_after_first = st.logs.len();

        RustPlusBot::handle_send_error_locked(
            &mut st,
            "team",
            "[SBX] test2",
            "服务器不存在",
            "自动播报",
        );
        assert_eq!(st.logs.len(), log_count_after_first);
    }

    #[test]
    fn test_bilingual_death_subgrid_and_gj_online_afk_stats() {
        use crate::rustplus::RustClanMemberItem;

        let mut cfg = BotConfig::default();
        assert_eq!(cfg.broadcast_lang, "zh+en");
        assert!(matches!(parse_chat_command("!gj", &cfg), Some(ParsedCommand::Afk)));
        assert!(matches!(parse_chat_command("！gj", &cfg), Some(ParsedCommand::Afk)));
        assert!(matches!(parse_chat_command("!afk", &cfg), Some(ParsedCommand::Afk)));
        assert!(matches!(parse_chat_command("!在线", &cfg), Some(ParsedCommand::Afk)));

        let mut st = make_runtime(cfg.clone());
        let mut rp = sample_state();
        rp.clan_tag = Some("SBX".to_string());
        rp.clan_name = Some("ScrapBox".to_string());
        rp.clan_member_count = Some(4);
        rp.clan_members = vec![
            RustClanMemberItem {
                steam_id: "76561198011111111".to_string(),
                name: "Kestrel".to_string(),
                role_name: "Leader".to_string(),
                rank: 0,
                is_online: true,
                is_in_team: true,
                grid: Some("N13".to_string()),
                last_seen: None,
                notes: None,
            },
            RustClanMemberItem {
                steam_id: "76561198022222222".to_string(),
                name: "Bravo".to_string(),
                role_name: "Member".to_string(),
                rank: 1,
                is_online: true,
                is_in_team: true,
                grid: Some("K10".to_string()),
                last_seen: None,
                notes: None,
            },
            RustClanMemberItem {
                steam_id: "76561198033333333".to_string(),
                name: "Charlie".to_string(),
                role_name: "Member".to_string(),
                rank: 1,
                is_online: true,
                is_in_team: false,
                grid: None,
                last_seen: None,
                notes: None,
            },
            RustClanMemberItem {
                steam_id: "76561198044444444".to_string(),
                name: "Delta".to_string(),
                role_name: "Member".to_string(),
                rank: 1,
                is_online: false,
                is_in_team: false,
                grid: None,
                last_seen: None,
                notes: None,
            },
        ];
        rp.members[0].is_online = true;
        rp.members[0].x = 2010;
        rp.members[0].y = 1990;
        rp.members.push(RustMemberItem {
            steam_id: "76561198022222222".to_string(),
            name: "Bravo".to_string(),
            grid: "K10".to_string(),
            x: 1550,
            y: 2450,
            is_alive: true,
            is_online: true,
            is_leader: false,
            hp: 100,
            spawn_time: None,
            death_time: None,
        });

        // 建立基线
        assert!(diff_team_events(&mut st, &rp, 10_000).is_empty());

        // 6 分钟后 Bravo 未动进入挂机，Kestrel 移动后在阵亡瞬间坐标被清零（测试回退到阵亡前精确坐标）
        rp.members[0].x = 2050;
        rp.members[0].y = 1950;
        let _ = diff_team_events(&mut st, &rp, 10_000 + 360_000);

        let afks = collect_afk_members(&st.prev_members, &rp, 5, 10_000 + 360_000);
        assert_eq!(afks.len(), 1);
        assert_eq!(afks[0].name, "Bravo");

        let gj_bi = format_afk_summary(&rp, &afks, BroadcastLang::Bilingual);
        assert!(gj_bi.contains("战队/Clan[SBX] 3/4"));
        assert!(gj_bi.contains("队伍/Team 2/2"));
        assert!(gj_bi.contains("挂机/AFK 1: Bravo[K10 6m]"));

        let gj_zh = format_afk_summary(&rp, &afks, BroadcastLang::Zh);
        assert!(gj_zh.contains("战队[SBX]在线 3/4"));
        assert!(gj_zh.contains("队伍在线 2/2"));
        assert!(gj_zh.contains("挂机 1人: Bravo[K10 6m]"));

        let gj_en = format_afk_summary(&rp, &afks, BroadcastLang::En);
        assert!(gj_en.contains("Clan[SBX] Online 3/4"));
        assert!(gj_en.contains("Team 2/2"));
        assert!(gj_en.contains("AFK 1: Bravo[K10 6m]"));

        // Kestrel 阵亡且坐标瞬间变 (0,0)，应自动回退到阵亡前 (2050,1950) 并播报准确格子与九宫方位
        rp.members[0].is_alive = false;
        rp.members[0].x = 0;
        rp.members[0].y = 0;
        rp.members[0].grid = "—".to_string();
        let death_alerts = diff_team_events(&mut st, &rp, 10_000 + 370_000);
        assert_eq!(death_alerts.len(), 1);
        let msg = &death_alerts[0];
        assert!(msg.contains("Kestrel"));
        assert!(msg.contains("(2050,1950)"));
        assert!(msg.contains("died at"));
        assert!(!msg.contains("未知"));

        // 服务器与时间双语播报
        let srv_bi = format_server_summary(&rp, BroadcastLang::Bilingual);
        assert!(srv_bi.contains("在线/Pop") && srv_bi.contains("白天/Day"));
        let time_en = format_time_summary(&rp, BroadcastLang::En);
        assert!(time_en.contains("Time ") && time_en.contains("Rise "));

        cfg.broadcast_lang = "en".to_string();
        assert_eq!(cfg.sanitize().broadcast_lang, "en");
    }

    #[test]
    fn test_team_death_fast_respawn_consecutive_and_offline_raid() {
        let mut cfg = BotConfig::default();
        cfg.broadcast_lang = "zh".to_string();
        let mut st = make_runtime(cfg);
        let mut rp = sample_state();
        rp.members[0].is_online = true;
        rp.members[0].is_alive = true;
        rp.members[0].x = 2050;
        rp.members[0].y = 1950;
        rp.members[0].death_time = Some(1000);
        rp.members[0].spawn_time = Some(1010);

        // 首帧建立基线
        assert!(diff_team_events(&mut st, &rp, 10_000).is_empty());

        // 场景 1：两次轮询间隙队友阵亡并秒起床（is_alive 仍为 true，但 death_time 推进且坐标跳回基地）
        rp.members[0].is_alive = true;
        rp.members[0].death_time = Some(1050);
        rp.members[0].spawn_time = Some(1052);
        rp.members[0].x = 500;
        rp.members[0].y = 500;
        rp.members[0].grid = "D23".to_string();
        let a_fast = diff_team_events(&mut st, &rp, 15_000);
        assert_eq!(a_fast.len(), 1);
        assert!(a_fast[0].contains("Kestrel"));
        // 必须报阵亡前的 (2050,1950)，不能误报成复活床 (500,500)
        assert!(a_fast[0].contains("(2050,1950)"));
        assert!(!a_fast[0].contains("(500,500)"));

        // 场景 2：常规死亡（death_time 延迟一帧更新时不重复播报）
        rp.members[0].is_alive = false;
        rp.members[0].x = 600;
        rp.members[0].y = 600;
        let a_d1 = diff_team_events(&mut st, &rp, 20_000);
        assert_eq!(a_d1.len(), 1);
        assert!(a_d1[0].contains("(600,600)"));

        // 1.5s 后 death_time 补齐，不应重复播报
        rp.members[0].death_time = Some(1060);
        let a_dup = diff_team_events(&mut st, &rp, 21_500);
        assert!(a_dup.is_empty());

        // 场景 3：6 秒后仍在死亡界面又死一次（守尸/连死，death_time 再次增长）
        rp.members[0].death_time = Some(1068);
        let a_consec = diff_team_events(&mut st, &rp, 28_000);
        assert_eq!(a_consec.len(), 1);

        // 场景 4：离线睡姿被抄家击杀（原本已离线且存活 -> 离线死亡）应正常报警
        rp.members[0].is_online = false;
        rp.members[0].is_alive = true;
        rp.members[0].x = 1200;
        rp.members[0].y = 1200;
        let _ = diff_team_events(&mut st, &rp, 40_000);

        rp.members[0].is_alive = false;
        rp.members[0].death_time = Some(1100);
        let a_off = diff_team_events(&mut st, &rp, 45_000);
        assert_eq!(a_off.len(), 1);
        assert!(a_off[0].contains("(离线)"));
        assert!(a_off[0].contains("(1200,1200)"));

        // 场景 5：mod 服在玩家下线瞬间清掉 is_alive 但 death_time 不变，不应误报阵亡
        rp.members[0].is_online = true;
        rp.members[0].is_alive = true;
        let _ = diff_team_events(&mut st, &rp, 60_000);
        rp.members[0].is_online = false;
        rp.members[0].is_alive = false;
        let a_logout = diff_team_events(&mut st, &rp, 63_000);
        assert!(a_logout.iter().all(|m| !m.contains("阵亡")));
    }
}
