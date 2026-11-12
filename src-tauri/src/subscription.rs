//! 订阅管理（fg-subscription，本任务 design.md §3、§7）。
//!
//! 更新流程固定为：拉取（无锁）→ 解析（阻塞线程池，纯函数）→ 落库（单事务，持 DB 锁不做 IO）→ 推 `subscriptions-changed`。
//! 任何一步失败都不动节点，只记录失败原因；新增订阅要首次更新成功才建档，填错的链接不会留下空订阅。
//! 本模块不把节点写进内核配置：每次变化后通知 fg-compiler，由它读 `nodes.raw` 重新编译下发。

mod fetch;
mod parse;
mod region;
pub(crate) mod store;
mod uri;

use std::collections::HashSet;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::Deserialize;
use tauri::{AppHandle, Emitter, Manager};

pub(crate) use region::name_zh as region_name_zh;
pub use store::{NodeView, SubscriptionView};

use crate::compiler::CompilerManager;
use crate::core::{CoreManager, CoreView, with_db};
use crate::error::{AppError, AppResult};
use fetch::UserInfo;
use parse::Parsed;
use store::Kind;

const DEFAULT_USER_AGENT: &str = "clash.meta";
const DEFAULT_INTERVAL_MIN: i64 = 24 * 60;
/// 更新间隔上限 30 天：再长的间隔和不自动更新没有区别
const MAX_INTERVAL_MIN: i64 = 30 * 24 * 60;
/// 更新失败后最多等这么久重试，免得间隔 24 小时的订阅一次失败就断一天
const RETRY_AFTER_FAILURE_MIN: i64 = 30;
/// 启动后先等内核起来，经代理拉取的订阅才能成功
const STARTUP_DELAY: Duration = Duration::from_secs(10);
const CHECK_INTERVAL: Duration = Duration::from_secs(60);
const CHANGED_EVENT: &str = "subscriptions-changed";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteInput {
    pub name: Option<String>,
    pub url: String,
    pub user_agent: Option<String>,
    pub via_proxy: bool,
    pub interval_min: Option<i64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalInput {
    pub name: Option<String>,
    pub content: String,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubscriptionPatch {
    pub name: Option<String>,
    pub url: Option<String>,
    pub user_agent: Option<String>,
    pub via_proxy: Option<bool>,
    pub interval_min: Option<i64>,
    pub enabled: Option<bool>,
}

pub struct SubscriptionManager {
    app: AppHandle,
    /// 正在更新的订阅 id：同一订阅不并发更新，列表里据此显示「更新中」
    in_flight: StdMutex<HashSet<i64>>,
}

/// 离开作用域时把 id 移出在途集合，提前 return / `?` 也不会漏。
struct InFlight<'a> {
    set: &'a StdMutex<HashSet<i64>>,
    id: i64,
}

impl Drop for InFlight<'_> {
    fn drop(&mut self) {
        if let Ok(mut set) = self.set.lock() {
            set.remove(&self.id);
        }
    }
}

impl SubscriptionManager {
    pub fn new(app: AppHandle) -> Arc<Self> {
        Arc::new(Self {
            app,
            in_flight: StdMutex::new(HashSet::new()),
        })
    }

    /// 定时更新。串行执行：订阅数量少，并发拉取省不了多少时间，反而让失败日志交错难读。
    pub fn spawn(self: &Arc<Self>) {
        let me = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(STARTUP_DELAY).await;
            loop {
                me.run_due().await;
                tokio::time::sleep(CHECK_INTERVAL).await;
            }
        });
    }

    async fn run_due(&self) {
        let due = match with_db(&self.app, store::due_candidates) {
            Ok(due) => due,
            Err(e) => {
                tracing::warn!(error = %e, "读取待更新订阅失败");
                return;
            }
        };
        let now = now();
        for d in due {
            let wait_min = if d.failed {
                d.interval_min.min(RETRY_AFTER_FAILURE_MIN)
            } else {
                d.interval_min
            };
            if d.attempted_at.is_some_and(|t| now - t < wait_min * 60) {
                continue;
            }
            // 失败已在 refresh 里记日志和落库，这里不重复记
            let _ = self.refresh(d.id).await;
        }
    }

    pub fn list(&self) -> AppResult<Vec<SubscriptionView>> {
        let mut list = with_db(&self.app, store::list)?;
        let in_flight = self.in_flight_ids();
        for sub in &mut list {
            sub.updating = in_flight.contains(&sub.id);
        }
        Ok(list)
    }

    pub fn nodes(&self) -> AppResult<Vec<NodeView>> {
        with_db(&self.app, store::nodes)
    }

    pub async fn add_remote(&self, input: RemoteInput) -> AppResult<SubscriptionView> {
        let url = input.url.trim().to_owned();
        let host = fetch::validate_url(&url).map_err(AppError::Subscription)?;
        let user_agent = normalize_user_agent(input.user_agent.as_deref());
        let interval_min = validate_interval(input.interval_min.unwrap_or(DEFAULT_INTERVAL_MIN))?;

        let (parsed, userinfo, suggested) = self
            .fetch_and_parse(&url, &user_agent, input.via_proxy)
            .await?;
        let name = non_empty(input.name.as_deref()).unwrap_or(suggested);
        let id = self.create(
            &store::NewSubscription {
                name: &name,
                kind: Kind::Remote,
                url: Some(&url),
                user_agent: &user_agent,
                via_proxy: input.via_proxy,
                interval_min,
            },
            &parsed,
            userinfo.as_ref(),
        )?;
        tracing::info!(
            id,
            host,
            nodes = parsed.proxies.len(),
            skipped = parsed.skipped,
            filtered = parsed.filtered,
            "订阅已添加"
        );
        self.app
            .state::<Arc<CompilerManager>>()
            .auto_configure_subscription(id);
        self.changed();
        self.view(id)
    }

    pub async fn add_local(&self, input: LocalInput) -> AppResult<SubscriptionView> {
        let parsed = parse_blocking(input.content.into_bytes()).await?;
        let name = non_empty(input.name.as_deref()).unwrap_or_else(|| "本地订阅".into());
        let id = self.create(
            &store::NewSubscription {
                name: &name,
                kind: Kind::Local,
                url: None,
                user_agent: DEFAULT_USER_AGENT,
                via_proxy: false,
                interval_min: 0,
            },
            &parsed,
            None,
        )?;
        tracing::info!(
            id,
            nodes = parsed.proxies.len(),
            skipped = parsed.skipped,
            filtered = parsed.filtered,
            "本地订阅已添加"
        );
        self.app
            .state::<Arc<CompilerManager>>()
            .auto_configure_subscription(id);
        self.changed();
        self.view(id)
    }

    pub fn edit(&self, id: i64, patch: SubscriptionPatch) -> AppResult<SubscriptionView> {
        let current = self.view(id)?;
        let name = match patch.name.as_deref() {
            Some(n) => Some(
                non_empty(Some(n))
                    .ok_or_else(|| AppError::Subscription("订阅名称不能为空".into()))?,
            ),
            None => None,
        };
        let local = current.kind == Kind::Local;
        if local
            && (patch.url.is_some()
                || patch.via_proxy == Some(true)
                || patch.interval_min.is_some_and(|m| m > 0))
        {
            return Err(AppError::Subscription(
                "本地订阅没有链接，不能设置拉取方式或自动更新".into(),
            ));
        }
        let url = match patch.url.as_deref() {
            Some(u) => {
                fetch::validate_url(u).map_err(AppError::Subscription)?;
                Some(u.trim().to_owned())
            }
            None => None,
        };
        let user_agent = patch
            .user_agent
            .as_deref()
            .map(|ua| normalize_user_agent(Some(ua)));
        let interval_min = patch.interval_min.map(validate_interval).transpose()?;

        with_db(&self.app, |conn| {
            let tx = conn.unchecked_transaction()?;
            store::edit(
                &tx,
                id,
                &store::Edit {
                    name: name.as_deref(),
                    url: url.as_deref(),
                    user_agent: user_agent.as_deref(),
                    via_proxy: patch.via_proxy,
                    interval_min,
                    enabled: patch.enabled,
                },
            )?;
            tx.commit()?;
            Ok(())
        })?;
        if patch.enabled == Some(false) {
            self.app
                .state::<Arc<CompilerManager>>()
                .disable_managed_subscription(id);
        }
        self.changed();
        self.view(id)
    }

    /// 本地订阅重新粘贴内容。解析失败时旧节点保持不变。
    pub async fn replace_local(&self, id: i64, content: String) -> AppResult<SubscriptionView> {
        if self.view(id)?.kind != Kind::Local {
            return Err(AppError::Subscription("只有本地订阅可以替换内容".into()));
        }
        let guard = self.begin(id)?;
        let parsed = parse_blocking(content.into_bytes()).await?;
        let has_config = parsed.source_config.is_some();
        self.save(id, &parsed, None)?;
        if !has_config {
            self.app
                .state::<Arc<CompilerManager>>()
                .disable_managed_subscription(id);
        }
        drop(guard);
        tracing::info!(
            id,
            nodes = parsed.proxies.len(),
            skipped = parsed.skipped,
            filtered = parsed.filtered,
            "本地订阅已替换"
        );
        self.changed();
        self.view(id)
    }

    /// 手动或定时更新远程订阅。失败时节点保持不变，原因写进 last_error 并作为错误返回。
    pub async fn refresh(&self, id: i64) -> AppResult<SubscriptionView> {
        let sub = self.view(id)?;
        let Some(url) = sub.url.filter(|_| sub.kind == Kind::Remote) else {
            return Err(AppError::Subscription(
                "本地订阅不能在线更新，请重新粘贴内容".into(),
            ));
        };
        let host = fetch::validate_url(&url).unwrap_or_default();
        let guard = self.begin(id)?;
        self.changed();

        let result = self
            .fetch_and_parse(&url, &sub.user_agent, sub.via_proxy)
            .await;
        let outcome = match result {
            Ok((parsed, userinfo, _)) => {
                let has_config = parsed.source_config.is_some();
                let saved = self.save(id, &parsed, userinfo.as_ref());
                if saved.is_ok() && !has_config {
                    self.app
                        .state::<Arc<CompilerManager>>()
                        .disable_managed_subscription(id);
                }
                saved.map(|()| {
                    tracing::info!(
                        id,
                        host,
                        nodes = parsed.proxies.len(),
                        skipped = parsed.skipped,
                        filtered = parsed.filtered,
                        "订阅更新成功"
                    );
                })
            }
            Err(e) => {
                tracing::warn!(id, host, error = %e, "订阅更新失败，保留原有节点");
                with_db(&self.app, |conn| {
                    store::record_failure(conn, id, &e.to_string(), now())
                })?;
                Err(e)
            }
        };
        // 先移出在途集合再推事件，前端回读时「更新中」已经结束
        drop(guard);
        self.changed();
        outcome?;
        self.view(id)
    }

    pub fn delete(&self, id: i64) -> AppResult<()> {
        with_db(&self.app, |conn| {
            let tx = conn.unchecked_transaction()?;
            store::delete(&tx, id)?;
            tx.commit()?;
            Ok(())
        })?;
        self.app
            .state::<Arc<CompilerManager>>()
            .disable_managed_subscription(id);
        tracing::info!(id, "订阅已删除");
        self.changed();
        Ok(())
    }

    fn view(&self, id: i64) -> AppResult<SubscriptionView> {
        let mut view = with_db(&self.app, |conn| store::get(conn, id))?;
        view.updating = self.in_flight_ids().contains(&id);
        Ok(view)
    }

    fn in_flight_ids(&self) -> HashSet<i64> {
        self.in_flight
            .lock()
            .map(|set| set.clone())
            .unwrap_or_default()
    }

    fn begin(&self, id: i64) -> AppResult<InFlight<'_>> {
        let mut set = self
            .in_flight
            .lock()
            .map_err(|_| AppError::Internal("订阅状态锁已损坏".into()))?;
        if !set.insert(id) {
            return Err(AppError::Subscription("这个订阅正在更新，请稍候".into()));
        }
        Ok(InFlight {
            set: &self.in_flight,
            id,
        })
    }

    async fn fetch_and_parse(
        &self,
        url: &str,
        user_agent: &str,
        via_proxy: bool,
    ) -> AppResult<(Parsed, Option<UserInfo>, String)> {
        let proxy_port = if via_proxy {
            let status = self.app.state::<Arc<CoreManager>>().status().await;
            match status.core {
                CoreView::Running { .. } => Some(status.settings.mixed_port),
                // 不自动回退直连：用户选了经代理，多半是直连拉不到，悄悄回退只会让错误更难懂
                _ => {
                    return Err(AppError::Subscription(
                        "内核未运行，无法经代理更新，请改为直连或先启动内核".into(),
                    ));
                }
            }
        } else {
            None
        };
        let fetched = fetch::fetch(url, user_agent, proxy_port)
            .await
            .map_err(AppError::Subscription)?;
        let parsed = parse_blocking(fetched.body).await?;
        Ok((parsed, fetched.userinfo, fetched.suggested_name))
    }

    fn create(
        &self,
        new: &store::NewSubscription<'_>,
        parsed: &Parsed,
        userinfo: Option<&UserInfo>,
    ) -> AppResult<i64> {
        with_db(&self.app, |conn| {
            let tx = conn.unchecked_transaction()?;
            let id = store::insert(&tx, new)?;
            store::save_success(&tx, id, parsed, userinfo, now())?;
            tx.commit()?;
            Ok(id)
        })
    }

    fn save(&self, id: i64, parsed: &Parsed, userinfo: Option<&UserInfo>) -> AppResult<()> {
        with_db(&self.app, |conn| {
            let tx = conn.unchecked_transaction()?;
            store::save_success(&tx, id, parsed, userinfo, now())?;
            tx.commit()?;
            Ok(())
        })
    }

    /// 推事件给前端，并让编排重新编译下发：节点变了，智能组的节点池、手动组成员都可能跟着变。
    /// 「更新中」那次调用节点其实没变，多编一次无害，防抖会把它和更新完成那次合并。
    fn changed(&self) {
        let _ = self.app.emit(CHANGED_EVENT, ());
        self.app.state::<Arc<CompilerManager>>().schedule();
    }
}

/// 解析几 MiB 的 YAML 要几十毫秒，放到阻塞线程池，不占 async 工作线程。
async fn parse_blocking(body: Vec<u8>) -> AppResult<Parsed> {
    // 远程内容在拉取时已限制大小；粘贴的本地内容走到这里才第一次检查
    if body.len() > fetch::MAX_BODY_BYTES {
        return Err(AppError::Subscription(format!(
            "订阅内容超过 {} MiB 上限",
            fetch::MAX_BODY_BYTES / 1024 / 1024
        )));
    }
    tauri::async_runtime::spawn_blocking(move || parse::parse(&body))
        .await
        .map_err(|e| AppError::Internal(format!("解析任务异常退出：{e}")))?
        .map_err(AppError::Subscription)
}

fn non_empty(s: Option<&str>) -> Option<String> {
    s.map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

fn normalize_user_agent(ua: Option<&str>) -> String {
    non_empty(ua).unwrap_or_else(|| DEFAULT_USER_AGENT.into())
}

fn validate_interval(minutes: i64) -> AppResult<i64> {
    if (0..=MAX_INTERVAL_MIN).contains(&minutes) {
        Ok(minutes)
    } else {
        Err(AppError::Subscription(format!(
            "更新间隔必须在 0（不自动更新）到 {MAX_INTERVAL_MIN} 分钟之间"
        )))
    }
}

fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or_default()
}
