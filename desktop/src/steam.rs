use chrono::NaiveDate;
use regex::Regex;
use serde::Serialize;
use std::sync::OnceLock;
use std::time::Duration;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SteamProfileResponse {
    pub found: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub steam_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub avatar_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub profile_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_seen: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub profile_private: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub vac_bans: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trade_ban_state: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_limited_account: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub location: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_created: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hours_last_2_weeks: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hours_played: Option<i64>,
}

impl SteamProfileResponse {
    fn not_found() -> Self {
        Self {
            found: false,
            steam_id: None,
            name: None,
            avatar_url: None,
            profile_url: None,
            status: None,
            last_seen: None,
            profile_private: None,
            vac_bans: None,
            trade_ban_state: None,
            is_limited_account: None,
            location: None,
            account_created: None,
            hours_last_2_weeks: None,
            hours_played: None,
        }
    }
}

/// 从 Steam XML 文本中提取指定标签值（支持 CDATA，大小写不敏感，零正则编译开销）
fn extract_xml_tag(xml: &str, tag: &str) -> String {
    if tag.is_empty() || xml.is_empty() {
        return String::new();
    }
    let lower_xml = xml.to_ascii_lowercase();
    let lower_tag = tag.to_ascii_lowercase();
    let open_pat = format!("<{lower_tag}>");
    let close_pat = format!("</{lower_tag}>");

    let Some(open_idx) = lower_xml.find(&open_pat) else {
        return String::new();
    };
    let val_start = open_idx + open_pat.len();
    let Some(rel_close) = lower_xml[val_start..].find(&close_pat) else {
        return String::new();
    };
    let raw = xml[val_start..val_start + rel_close].trim();
    if let Some(after_cdata) = raw.strip_prefix("<![CDATA[") {
        if let Some(end_cdata) = after_cdata.rfind("]]>") {
            return after_cdata[..end_cdata].trim().to_string();
        }
    }
    raw.to_string()
}

/// 将 Steam memberSince（如 "March 12, 2016" / "12 Mar, 2016"）尽量转为 YYYY-MM-DD
fn parse_member_since(raw: &str) -> Option<String> {
    let s = raw.trim();
    if s.is_empty() {
        return None;
    }
    for fmt in ["%B %d, %Y", "%b %d, %Y", "%d %B, %Y", "%d %b, %Y", "%Y-%m-%d"] {
        if let Ok(d) = NaiveDate::parse_from_str(s, fmt) {
            return Some(d.format("%Y-%m-%d").to_string());
        }
    }
    None
}

/// 本地 Steam XML 资料回退代理（对应 /api/steam-profile）
pub async fn fetch_steam_profile(client: &reqwest::Client, query: &str) -> SteamProfileResponse {
    static ID_RE: OnceLock<Regex> = OnceLock::new();
    static VANITY_RE: OnceLock<Regex> = OnceLock::new();
    static RUST_RE: OnceLock<Regex> = OnceLock::new();

    let raw = query.trim();
    if raw.is_empty() {
        return SteamProfileResponse::not_found();
    }

    let id_re = ID_RE
        .get_or_init(|| Regex::new(r"(?i)(?:steamcommunity\.com/profiles/|^)(7656\d{13})(?:[/?#]|$)").unwrap());
    let vanity_re = VANITY_RE.get_or_init(|| Regex::new(r"(?i)steamcommunity\.com/id/([\w-]+)").unwrap());

    let profile_base = if let Some(c) = id_re.captures(raw) {
        format!("https://steamcommunity.com/profiles/{}", &c[1])
    } else if let Some(c) = vanity_re.captures(raw) {
        format!("https://steamcommunity.com/id/{}", &c[1])
    } else {
        return SteamProfileResponse::not_found();
    };

    let Ok(xml_res) = client
        .get(format!("{profile_base}/?xml=1"))
        .timeout(Duration::from_millis(5500))
        .header("User-Agent", "ScrapBox/0.3")
        .send()
        .await
    else {
        return SteamProfileResponse::not_found();
    };

    if !xml_res.status().is_success() {
        return SteamProfileResponse::not_found();
    }
    let Ok(xml) = xml_res.text().await else {
        return SteamProfileResponse::not_found();
    };

    let steam_id = extract_xml_tag(&xml, "steamID64");
    let name = extract_xml_tag(&xml, "steamID");
    if steam_id.is_empty() || name.is_empty() {
        return SteamProfileResponse::not_found();
    }

    let online_raw = extract_xml_tag(&xml, "onlineState").to_ascii_lowercase();
    let state_msg = extract_xml_tag(&xml, "stateMessage");
    let status = match online_raw.as_str() {
        "in-game" => "in_game",
        "online" => "online",
        _ => "offline",
    }
    .to_string();

    let privacy_state = extract_xml_tag(&xml, "privacyState").to_ascii_lowercase();
    let profile_private = privacy_state != "public";

    let avatar_url = [
        extract_xml_tag(&xml, "avatarFull"),
        extract_xml_tag(&xml, "avatarMedium"),
        extract_xml_tag(&xml, "avatarIcon"),
    ]
    .into_iter()
    .find(|s| !s.is_empty())
    .unwrap_or_default();

    let vac_bans = extract_xml_tag(&xml, "vacBanned").parse::<u64>().unwrap_or(0);
    let trade_raw = extract_xml_tag(&xml, "tradeBanState");
    let trade_ban_state = if !trade_raw.is_empty() && trade_raw != "None" {
        Some(trade_raw)
    } else {
        None
    };
    let is_limited_account = extract_xml_tag(&xml, "isLimitedAccount") == "1";
    let loc_raw = extract_xml_tag(&xml, "location");
    let location = if loc_raw.is_empty() { None } else { Some(loc_raw) };
    let account_created = parse_member_since(&extract_xml_tag(&xml, "memberSince"));
    let hours_last_2_weeks = extract_xml_tag(&xml, "hoursPlayed2Wk")
        .replace(',', "")
        .parse::<f64>()
        .ok()
        .filter(|v| v.is_finite());

    let mut hours_played = None;
    if !profile_private {
        if let Ok(g_res) = client
            .get(format!("https://steamcommunity.com/profiles/{steam_id}/games/?tab=all&xml=1"))
            .timeout(Duration::from_millis(4000))
            .header("User-Agent", "ScrapBox/0.3")
            .send()
            .await
        {
            if g_res.status().is_success() {
                if let Ok(g_xml) = g_res.text().await {
                    let rust_re =
                        RUST_RE.get_or_init(|| Regex::new(r"(?is)<appID>\s*252490\s*</appID>[\s\S]*?</game>").unwrap());
                    if let Some(m) = rust_re.find(&g_xml) {
                        let hrs_raw = extract_xml_tag(m.as_str(), "hoursOnRecord").replace(',', "");
                        if let Ok(hrs) = hrs_raw.parse::<f64>() {
                            if hrs.is_finite() {
                                hours_played = Some(hrs.round() as i64);
                            }
                        }
                    }
                }
            }
        }
    }

    let last_seen = if !state_msg.is_empty() {
        state_msg
    } else if status == "offline" {
        "离线".to_string()
    } else {
        "在线".to_string()
    };

    SteamProfileResponse {
        found: true,
        steam_id: Some(steam_id.clone()),
        name: Some(name),
        avatar_url: Some(avatar_url),
        profile_url: Some(format!("https://steamcommunity.com/profiles/{steam_id}")),
        status: Some(status),
        last_seen: Some(last_seen),
        profile_private: Some(profile_private),
        vac_bans: Some(vac_bans),
        trade_ban_state,
        is_limited_account: Some(is_limited_account),
        location,
        account_created,
        hours_last_2_weeks,
        hours_played,
    }
}

#[cfg(test)]
mod tests {
    use super::{extract_xml_tag, parse_member_since};

    #[test]
    fn extract_xml_tag_handles_cdata_unicode_and_case() {
        let xml = r#"
        <profile>
          <steamID64>76561199003043472</steamID64>
          <STEAMID><![CDATA[  瓦岗寨·Kestrel  ]]></STEAMID>
          <onlineState>in-game</onlineState>
          <stateMessage><![CDATA[Playing<br/>Rust]]></stateMessage>
        </profile>
        "#;
        assert_eq!(extract_xml_tag(xml, "steamID64"), "76561199003043472");
        assert_eq!(extract_xml_tag(xml, "steamID"), "瓦岗寨·Kestrel");
        assert_eq!(extract_xml_tag(xml, "ONLINESTATE"), "in-game");
        assert_eq!(extract_xml_tag(xml, "stateMessage"), "Playing<br/>Rust");
        assert_eq!(extract_xml_tag(xml, "missingTag"), "");
    }

    #[test]
    fn parse_member_since_normalizes_steam_date_formats() {
        assert_eq!(parse_member_since("March 12, 2016").as_deref(), Some("2016-03-12"));
        assert_eq!(parse_member_since("12 Mar, 2016").as_deref(), Some("2016-03-12"));
        assert_eq!(parse_member_since("2020-11-05").as_deref(), Some("2020-11-05"));
        assert_eq!(parse_member_since(""), None);
    }
}
