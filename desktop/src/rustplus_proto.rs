use prost::Message;

/// Rust+ Protobuf 消息定义（严格对齐 scripts/rustplus/rustplus.proto 字段编号）
#[derive(Clone, PartialEq, Message)]
pub struct AppEmpty {}

#[derive(Clone, PartialEq, Message)]
pub struct AppSendMessage {
    #[prost(string, required, tag = "1")]
    pub message: String,
}

#[derive(Clone, PartialEq, Message)]
pub struct AppSuccess {}

#[derive(Clone, PartialEq, Message)]
pub struct AppError {
    #[prost(string, required, tag = "1")]
    pub error: String,
}

#[derive(Clone, PartialEq, Message)]
pub struct AppRequest {
    #[prost(uint32, required, tag = "1")]
    pub seq: u32,
    #[prost(uint64, required, tag = "2")]
    pub player_id: u64,
    #[prost(int32, required, tag = "3")]
    pub player_token: i32,
    #[prost(message, optional, tag = "8")]
    pub get_info: Option<AppEmpty>,
    #[prost(message, optional, tag = "9")]
    pub get_time: Option<AppEmpty>,
    #[prost(message, optional, tag = "10")]
    pub get_map: Option<AppEmpty>,
    #[prost(message, optional, tag = "11")]
    pub get_team_info: Option<AppEmpty>,
    #[prost(message, optional, tag = "12")]
    pub get_team_chat: Option<AppEmpty>,
    #[prost(message, optional, tag = "13")]
    pub send_team_message: Option<AppSendMessage>,
    #[prost(message, optional, tag = "18")]
    pub get_map_markers: Option<AppEmpty>,
    #[prost(message, optional, tag = "21")]
    pub get_clan_info: Option<AppEmpty>,
    #[prost(message, optional, tag = "23")]
    pub get_clan_chat: Option<AppEmpty>,
    #[prost(message, optional, tag = "24")]
    pub send_clan_message: Option<AppSendMessage>,
}

#[derive(Clone, PartialEq, Message)]
pub struct AppInfo {
    #[prost(string, optional, tag = "1")]
    pub name: Option<String>,
    #[prost(string, optional, tag = "4")]
    pub map: Option<String>,
    #[prost(uint32, optional, tag = "5")]
    pub map_size: Option<u32>,
    #[prost(uint32, optional, tag = "6")]
    pub wipe_time: Option<u32>,
    #[prost(uint32, optional, tag = "7")]
    pub players: Option<u32>,
    #[prost(uint32, optional, tag = "8")]
    pub max_players: Option<u32>,
    #[prost(uint32, optional, tag = "9")]
    pub queued_players: Option<u32>,
    #[prost(uint32, optional, tag = "10")]
    pub seed: Option<u32>,
    #[prost(uint32, optional, tag = "11")]
    pub salt: Option<u32>,
}

#[derive(Clone, PartialEq, Message)]
pub struct AppTime {
    #[prost(float, required, tag = "1")]
    pub day_length_minutes: f32,
    #[prost(float, required, tag = "2")]
    pub time_scale: f32,
    #[prost(float, required, tag = "3")]
    pub sunrise: f32,
    #[prost(float, required, tag = "4")]
    pub sunset: f32,
    #[prost(float, required, tag = "5")]
    pub time: f32,
}

#[derive(Clone, PartialEq, Message)]
pub struct AppMapMonument {
    #[prost(string, required, tag = "1")]
    pub token: String,
    #[prost(float, required, tag = "2")]
    pub x: f32,
    #[prost(float, required, tag = "3")]
    pub y: f32,
}

#[derive(Clone, PartialEq, Message)]
pub struct AppMap {
    #[prost(uint32, required, tag = "1")]
    pub width: u32,
    #[prost(uint32, required, tag = "2")]
    pub height: u32,
    #[prost(bytes = "vec", required, tag = "3")]
    pub jpg_image: Vec<u8>,
    #[prost(int32, required, tag = "4")]
    pub ocean_margin: i32,
    #[prost(message, repeated, tag = "5")]
    pub monuments: Vec<AppMapMonument>,
    #[prost(string, optional, tag = "6")]
    pub background: Option<String>,
}

#[derive(Clone, PartialEq, Message)]
pub struct AppTeamMember {
    #[prost(uint64, required, tag = "1")]
    pub steam_id: u64,
    #[prost(string, required, tag = "2")]
    pub name: String,
    #[prost(float, required, tag = "3")]
    pub x: f32,
    #[prost(float, required, tag = "4")]
    pub y: f32,
    #[prost(bool, optional, tag = "5")]
    pub is_online: Option<bool>,
    #[prost(uint32, optional, tag = "6")]
    pub spawn_time: Option<u32>,
    #[prost(bool, optional, tag = "7")]
    pub is_alive: Option<bool>,
    #[prost(uint32, optional, tag = "8")]
    pub death_time: Option<u32>,
}

#[derive(Clone, PartialEq, Message)]
pub struct AppTeamInfo {
    #[prost(uint64, required, tag = "1")]
    pub leader_steam_id: u64,
    #[prost(message, repeated, tag = "2")]
    pub members: Vec<AppTeamMember>,
}

#[derive(Clone, PartialEq, Message)]
pub struct AppMarkerSellOrder {
    #[prost(int32, required, tag = "1")]
    pub item_id: i32,
    #[prost(int32, required, tag = "2")]
    pub quantity: i32,
    #[prost(int32, required, tag = "3")]
    pub currency_id: i32,
    #[prost(int32, required, tag = "4")]
    pub cost_per_item: i32,
    #[prost(int32, required, tag = "5")]
    pub amount_in_stock: i32,
    #[prost(bool, required, tag = "6")]
    pub item_is_blueprint: bool,
    #[prost(bool, required, tag = "7")]
    pub currency_is_blueprint: bool,
}

#[derive(Clone, PartialEq, Message)]
pub struct AppMarker {
    #[prost(uint32, required, tag = "1")]
    pub id: u32,
    #[prost(int32, required, tag = "2")]
    pub r#type: i32,
    #[prost(float, required, tag = "3")]
    pub x: f32,
    #[prost(float, required, tag = "4")]
    pub y: f32,
    #[prost(uint64, optional, tag = "5")]
    pub steam_id: Option<u64>,
    #[prost(string, optional, tag = "11")]
    pub name: Option<String>,
    #[prost(bool, optional, tag = "12")]
    pub out_of_stock: Option<bool>,
    #[prost(message, repeated, tag = "13")]
    pub sell_orders: Vec<AppMarkerSellOrder>,
}

#[derive(Clone, PartialEq, Message)]
pub struct AppMapMarkers {
    #[prost(message, repeated, tag = "1")]
    pub markers: Vec<AppMarker>,
}

#[derive(Clone, PartialEq, Message)]
pub struct ClanRole {
    #[prost(int32, required, tag = "1")]
    pub role_id: i32,
    #[prost(int32, required, tag = "2")]
    pub rank: i32,
    #[prost(string, required, tag = "3")]
    pub name: String,
}

#[derive(Clone, PartialEq, Message)]
pub struct ClanMember {
    #[prost(uint64, required, tag = "1")]
    pub steam_id: u64,
    #[prost(int32, required, tag = "2")]
    pub role_id: i32,
    #[prost(int64, required, tag = "3")]
    pub joined: i64,
    #[prost(int64, required, tag = "4")]
    pub last_seen: i64,
    #[prost(string, optional, tag = "5")]
    pub notes: Option<String>,
    #[prost(bool, optional, tag = "6")]
    pub online: Option<bool>,
}

#[derive(Clone, PartialEq, Message)]
pub struct ClanInfo {
    #[prost(int64, required, tag = "1")]
    pub clan_id: i64,
    #[prost(string, required, tag = "2")]
    pub name: String,
    #[prost(int64, required, tag = "3")]
    pub created: i64,
    #[prost(uint64, required, tag = "4")]
    pub creator: u64,
    #[prost(message, repeated, tag = "10")]
    pub roles: Vec<ClanRole>,
    #[prost(message, repeated, tag = "11")]
    pub members: Vec<ClanMember>,
}

#[derive(Clone, PartialEq, Message)]
pub struct AppClanInfo {
    #[prost(message, optional, tag = "1")]
    pub clan_info: Option<ClanInfo>,
}

#[derive(Clone, PartialEq, Message)]
pub struct AppResponse {
    #[prost(uint32, required, tag = "1")]
    pub seq: u32,
    #[prost(message, optional, tag = "4")]
    pub success: Option<AppSuccess>,
    #[prost(message, optional, tag = "5")]
    pub error: Option<AppError>,
    #[prost(message, optional, tag = "6")]
    pub info: Option<AppInfo>,
    #[prost(message, optional, tag = "7")]
    pub time: Option<AppTime>,
    #[prost(message, optional, tag = "8")]
    pub map: Option<AppMap>,
    #[prost(message, optional, tag = "9")]
    pub team_info: Option<AppTeamInfo>,
    #[prost(message, optional, tag = "13")]
    pub map_markers: Option<AppMapMarkers>,
    #[prost(message, optional, tag = "15")]
    pub clan_info: Option<AppClanInfo>,
}

#[derive(Clone, PartialEq, Message)]
pub struct AppTeamChanged {
    #[prost(uint64, required, tag = "1")]
    pub player_id: u64,
    #[prost(message, required, tag = "2")]
    pub team_info: AppTeamInfo,
}

#[derive(Clone, PartialEq, Message)]
pub struct AppClanChanged {
    #[prost(message, optional, tag = "1")]
    pub clan_info: Option<ClanInfo>,
}

#[derive(Clone, PartialEq, Message)]
pub struct AppTeamMessage {
    #[prost(uint64, required, tag = "1")]
    pub steam_id: u64,
    #[prost(string, required, tag = "2")]
    pub name: String,
    #[prost(string, required, tag = "3")]
    pub message: String,
    #[prost(string, required, tag = "4")]
    pub color: String,
    #[prost(uint32, required, tag = "5")]
    pub time: u32,
}

#[derive(Clone, PartialEq, Message)]
pub struct AppNewTeamMessage {
    #[prost(message, optional, tag = "1")]
    pub message: Option<AppTeamMessage>,
}

#[derive(Clone, PartialEq, Message)]
pub struct AppClanMessage {
    #[prost(uint64, required, tag = "1")]
    pub steam_id: u64,
    #[prost(string, required, tag = "2")]
    pub name: String,
    #[prost(string, required, tag = "3")]
    pub message: String,
    #[prost(int64, required, tag = "4")]
    pub time: i64,
}

#[derive(Clone, PartialEq, Message)]
pub struct AppNewClanMessage {
    #[prost(int64, optional, tag = "1")]
    pub clan_id: Option<i64>,
    #[prost(message, optional, tag = "2")]
    pub message: Option<AppClanMessage>,
}

#[derive(Clone, PartialEq, Message)]
pub struct AppBroadcast {
    #[prost(message, optional, tag = "4")]
    pub team_changed: Option<AppTeamChanged>,
    #[prost(message, optional, tag = "5")]
    pub team_message: Option<AppNewTeamMessage>,
    #[prost(message, optional, tag = "7")]
    pub clan_changed: Option<AppClanChanged>,
    #[prost(message, optional, tag = "8")]
    pub clan_message: Option<AppNewClanMessage>,
}

#[derive(Clone, PartialEq, Message)]
pub struct AppMessage {
    #[prost(message, optional, tag = "1")]
    pub response: Option<AppResponse>,
    #[prost(message, optional, tag = "2")]
    pub broadcast: Option<AppBroadcast>,
}
