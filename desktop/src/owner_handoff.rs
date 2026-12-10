use crate::local_engine::{resolve_default_data_dir, LocalEngineManager};
use crate::rustplus::RustPlusManager;
use crate::MutexExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::Notify;

/// 严格租约围栏：服务端 TTL = 30s，本机有效窗口 = 24s（留 6s 安全间隙，兼容高延迟代理并杜绝双发刷屏）
const LOCAL_LEASE_VALID_MS: u64 = 24_000;
const HEARTBEAT_INTERVAL_SECS: u64 = 5;

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn default_true() -> bool {
    true
}

fn default_owner_id() -> String {
    "owner-pc".to_string()
}

/// 仅主人本机放置于 `%LOCALAPPDATA%\ScrapBox\owner-handoff.json` 的私有接管配置；
/// 普通用户机器上不存在该文件，不产生任何网络请求与行为变化。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnerHandoffFileConfig {
    #[serde(default = "default_true")]
    pub enabled: bool,
    pub endpoint: String,
    pub secret: String,
    #[serde(default = "default_owner_id")]
    pub owner_id: String,
    /// 接管期间是否强制使用本机离线模型翻译（不消耗云端 API）
    #[serde(default = "default_true")]
    pub force_local_translate: bool,
}

/// 服务端在心跳响应中下发的机器人/翻译同步配置，确保 PC 接管时频道/前缀/语言与服务端一致
#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncedServerBotConfig {
    #[serde(default)]
    pub channel: Option<String>,
    #[serde(default)]
    pub broadcast_lang: Option<String>,
    #[serde(default)]
    pub command_prefix: Option<String>,
    #[serde(default)]
    pub message_prefix: Option<String>,
    #[serde(default)]
    pub chat_reply_channel: Option<String>,
    #[serde(default)]
    pub chat_bidirectional: Option<bool>,
    #[serde(default)]
    pub chat_ignore_self: Option<bool>,
    #[serde(default)]
    pub chat_target_lang: Option<String>,
}

#[derive(Debug, Clone)]
pub struct ActiveHandoffLease {
    pub force_local_translate: bool,
    pub synced: SyncedServerBotConfig,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HeartbeatResponse {
    #[serde(default)]
    ok: bool,
    #[serde(default)]
    granted: bool,
    #[serde(default)]
    ttl_ms: Option<u64>,
    #[serde(default)]
    bot_sync: Option<SyncedServerBotConfig>,
}

struct HandoffRuntime {
    cfg: Option<OwnerHandoffFileConfig>,
    lease_valid_until_ms: u64,
    had_remote_lease: bool,
    last_synced_vault_sig: String,
    synced: SyncedServerBotConfig,
    log_hook: Option<Arc<dyn Fn(&str) + Send + Sync>>,
}

#[derive(Clone)]
pub struct OwnerHandoffManager {
    http: reqwest::Client,
    engine: LocalEngineManager,
    rustplus: RustPlusManager,
    inner: Arc<Mutex<HandoffRuntime>>,
    wake: Arc<Notify>,
}

fn hash_vault_sig(v: &serde_json::Value) -> String {
    let mut hasher = Sha256::new();
    for key in ["steamId", "playerToken", "serverId", "authToken", "host", "port"] {
        hasher.update(v[key].to_string().as_bytes());
        hasher.update(b"|");
    }
    format!("{:x}", hasher.finalize())
}

impl OwnerHandoffManager {
    pub fn new(
        http: reqwest::Client,
        engine: LocalEngineManager,
        rustplus: RustPlusManager,
    ) -> Self {
        Self::with_data_dir(resolve_default_data_dir(), http, engine, rustplus)
    }

    pub fn with_data_dir(
        data_dir: PathBuf,
        http: reqwest::Client,
        engine: LocalEngineManager,
        rustplus: RustPlusManager,
    ) -> Self {
        let cfg_path = data_dir.join("owner-handoff.json");
        let cfg = fs::read_to_string(&cfg_path)
            .ok()
            .and_then(|raw| serde_json::from_str::<OwnerHandoffFileConfig>(&raw).ok())
            .filter(|c| c.enabled && !c.endpoint.trim().is_empty() && !c.secret.trim().is_empty());

        Self {
            http,
            engine,
            rustplus,
            inner: Arc::new(Mutex::new(HandoffRuntime {
                cfg,
                lease_valid_until_ms: 0,
                had_remote_lease: false,
                last_synced_vault_sig: String::new(),
                synced: SyncedServerBotConfig::default(),
                log_hook: None,
            })),
            wake: Arc::new(Notify::new()),
        }
    }

    pub fn set_log_hook(&self, hook: Arc<dyn Fn(&str) + Send + Sync>) {
        self.inner.lock_unpoison().log_hook = Some(hook);
    }

    fn emit_log(&self, msg: &str) {
        let cb = self.inner.lock_unpoison().log_hook.clone();
        if let Some(f) = cb {
            f(msg);
        }
    }

    /// 是否在本机启用了私有主从接管（普通用户恒为 false）
    pub fn is_configured(&self) -> bool {
        self.inner.lock_unpoison().cfg.is_some()
    }

    /// 若当前持有有效租约（处于严格 19s 本地围栏内），返回接管配置；否则返回 None
    pub fn active_lease(&self) -> Option<ActiveHandoffLease> {
        let st = self.inner.lock_unpoison();
        let cfg = st.cfg.as_ref()?;
        if now_ms() < st.lease_valid_until_ms {
            Some(ActiveHandoffLease {
                force_local_translate: cfg.force_local_translate,
                synced: st.synced.clone(),
            })
        } else {
            None
        }
    }

    /// 当本地模型启停或 Rust+ 连断发生变化时，立即唤醒心跳协程加速切换/释放
    pub fn notify_state_changed(&self) {
        self.wake.notify_one();
    }

    /// 启动后台 5s 心跳续约与自动跟服/释放协程（普通用户未配置时直接空返回，0 开销）
    pub fn spawn_background(&self, rt: &tokio::runtime::Runtime) {
        if !self.is_configured() {
            return;
        }
        let mgr = self.clone();
        rt.spawn(async move {
            let mut tick = tokio::time::interval(Duration::from_secs(HEARTBEAT_INTERVAL_SECS));
            loop {
                tokio::select! {
                    _ = tick.tick() => {}
                    _ = mgr.wake.notified() => {}
                }
                mgr.step_once().await;
            }
        });
    }

    async fn step_once(&self) {
        let (cfg, last_sig) = {
            let st = self.inner.lock_unpoison();
            match st.cfg.clone() {
                Some(c) => (c, st.last_synced_vault_sig.clone()),
                None => return,
            }
        };

        let rp_state = self.rustplus.get_state();
        let server_key = self.rustplus.current_server_key().unwrap_or_default();
        let live_proc = self.engine.has_live_process();
        let engine_st = self.engine.get_status().await;
        // 子进程仍在即视为本地模型活跃，杜绝 iGPU/CPU 单并发推理繁忙时 /health 700ms 瞬时超时误发 release
        let ready_to_own = rp_state.connected && (live_proc || engine_st.running);

        let vault_val = if rp_state.connected {
            Some(self.rustplus.export_vault_for_owner_handoff())
        } else {
            None
        };
        let vault_sig = vault_val.as_ref().map(hash_vault_sig).unwrap_or_default();
        let vault_changed = rp_state.connected && !vault_sig.is_empty() && vault_sig != last_sig;

        if ready_to_own {
            let url = format!("{}/heartbeat", cfg.endpoint.trim_end_matches('/'));
            let mut payload = serde_json::json!({
                "ownerId": cfg.owner_id,
                "model": engine_st.model_name,
                "modelId": engine_st.active_model_id,
                "serverKey": server_key,
                "serverName": rp_state.server_name,
            });
            if vault_changed {
                if let Some(ref vv) = vault_val {
                    payload["vaultSync"] = vv.clone();
                }
            }
            let req_res = self
                .http
                .post(&url)
                .timeout(Duration::from_secs(10))
                .header("X-Owner-Key", cfg.secret.trim())
                .json(&payload)
                .send()
                .await;

            match req_res {
                Ok(resp) if resp.status().is_success() => {
                    if let Ok(body) = resp.json::<HeartbeatResponse>().await {
                        let newly_acquired = {
                            let mut st = self.inner.lock_unpoison();
                            if body.ok && body.granted {
                                let was_held = st.had_remote_lease && now_ms() < st.lease_valid_until_ms;
                                let safe_window = body
                                    .ttl_ms
                                    .map(|t| t.saturating_sub(6_000).clamp(6_000, LOCAL_LEASE_VALID_MS))
                                    .unwrap_or(LOCAL_LEASE_VALID_MS);
                                st.lease_valid_until_ms = now_ms() + safe_window;
                                st.had_remote_lease = true;
                                if !vault_sig.is_empty() {
                                    st.last_synced_vault_sig = vault_sig;
                                }
                                if let Some(sync) = body.bot_sync {
                                    st.synced = sync;
                                }
                                !was_held
                            } else {
                                st.lease_valid_until_ms = 0;
                                false
                            }
                        };
                        if newly_acquired {
                            self.emit_log(&format!(
                                "[主从接管] 本机「{}」已接管「{}」，云端 Gemini 进入热备",
                                engine_st.model_name,
                                if rp_state.server_name.is_empty() {
                                    "当前服务器"
                                } else {
                                    rp_state.server_name.as_str()
                                }
                            ));
                        }
                    }
                }
                _ => {
                    // 网络瞬断不延长本地租约，最多 19s 后自动静默交回服务器
                }
            }
        } else {
            let need_release = {
                let mut st = self.inner.lock_unpoison();
                st.lease_valid_until_ms = 0;
                let had = st.had_remote_lease;
                st.had_remote_lease = false;
                had
            };
            if need_release {
                let url = format!("{}/release", cfg.endpoint.trim_end_matches('/'));
                let _ = self
                    .http
                    .post(&url)
                    .timeout(Duration::from_secs(5))
                    .header("X-Owner-Key", cfg.secret.trim())
                    .json(&serde_json::json!({ "ownerId": cfg.owner_id }))
                    .send()
                    .await;
                self.emit_log("[主从接管] 本地模型已停用或断开，已无缝切回云端 Gemini 接管");
            }
            // 即使本地模型未开启，只要本机连上了新服务器，也自动把目标服同步给云端 Gemini 跟随
            if vault_changed {
                if let Some(vv) = vault_val {
                    let url = format!("{}/sync-server", cfg.endpoint.trim_end_matches('/'));
                    let res = self
                        .http
                        .post(&url)
                        .timeout(Duration::from_secs(10))
                        .header("X-Owner-Key", cfg.secret.trim())
                        .json(&serde_json::json!({
                            "ownerId": cfg.owner_id,
                            "serverName": rp_state.server_name,
                            "vaultSync": vv,
                        }))
                        .send()
                        .await;
                    if let Ok(r) = res {
                        if r.status().is_success() {
                            self.inner.lock_unpoison().last_synced_vault_sig = vault_sig;
                            self.emit_log(&format!(
                                "[主从接管] 已同步云端 Gemini 跟随切换至「{}」",
                                if rp_state.server_name.is_empty() {
                                    "当前服务器"
                                } else {
                                    rp_state.server_name.as_str()
                                }
                            ));
                        }
                    }
                }
            }
        }
    }

    /// 退出 ScrapBox 前同步通知服务端秒级收回控制权（最长阻塞 4s 适配高延迟网络）
    pub fn release_sync(&self, rt: &tokio::runtime::Runtime) {
        let (cfg_opt, need_release) = {
            let mut st = self.inner.lock_unpoison();
            st.lease_valid_until_ms = 0;
            let had = st.had_remote_lease;
            st.had_remote_lease = false;
            (st.cfg.clone(), had)
        };
        if !need_release {
            return;
        }
        if let Some(cfg) = cfg_opt {
            let http = self.http.clone();
            let url = format!("{}/release", cfg.endpoint.trim_end_matches('/'));
            let secret = cfg.secret.trim().to_string();
            let owner_id = cfg.owner_id.clone();
            let _ = rt.block_on(async move {
                let _ = http
                    .post(&url)
                    .timeout(Duration::from_secs(4))
                    .header("X-Owner-Key", secret)
                    .json(&serde_json::json!({ "ownerId": owner_id }))
                    .send()
                    .await;
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unconfigured_when_file_missing_and_configured_when_present() {
        let tmp = std::env::temp_dir().join(format!("sbx-handoff-test-{}", now_ms()));
        let _ = fs::create_dir_all(&tmp);
        let http = reqwest::Client::new();
        let eng = LocalEngineManager::with_data_dir(http.clone(), tmp.clone());
        let rp = RustPlusManager::with_data_dir(tmp.clone());

        let mgr_none = OwnerHandoffManager::with_data_dir(tmp.clone(), http.clone(), eng.clone(), rp.clone());
        assert!(!mgr_none.is_configured());
        assert!(mgr_none.active_lease().is_none());

        fs::write(
            tmp.join("owner-handoff.json"),
            r#"{"enabled":true,"endpoint":"https://api.scrapbox.example.com/v1/owner/handoff","secret":"test-secret","ownerId":"pc-1","forceLocalTranslate":true}"#,
        )
        .unwrap();

        let mgr_ok = OwnerHandoffManager::with_data_dir(tmp.clone(), http, eng, rp);
        assert!(mgr_ok.is_configured());
        assert!(mgr_ok.active_lease().is_none());

        {
            let mut st = mgr_ok.inner.lock_unpoison();
            st.lease_valid_until_ms = now_ms() + LOCAL_LEASE_VALID_MS;
            st.synced.channel = Some("clan".to_string());
        }
        let lease = mgr_ok.active_lease().unwrap();
        assert!(lease.force_local_translate);
        assert_eq!(lease.synced.channel.as_deref(), Some("clan"));

        {
            let mut st = mgr_ok.inner.lock_unpoison();
            st.lease_valid_until_ms = now_ms().saturating_sub(1);
        }
        assert!(mgr_ok.active_lease().is_none());

        let _ = fs::remove_dir_all(&tmp);
    }
}
