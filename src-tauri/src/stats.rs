//! 流量统计采集与查询（fg-stats，本任务 design.md）。
//!
//! 数据流：内核 `/connections` 每秒一份快照 → `Collector` 算出总量增量和按连接归属的维度增量 → 内存累加 →
//! 每 60 秒一个事务 upsert 进三张统计表。采集与窗口无关，关窗照常跑；连接页开着时顺便把同一份快照推给前端。
//! 概览页的实时速率与内存占用另连 `/traffic`、`/memory`，只在页面打开期间订阅。

mod collect;
mod store;

use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use rusqlite::Connection;
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

pub use store::{Dimension, Granularity, TrafficPoint, TrafficTop};

use collect::Collector;

use crate::core::{CoreManager, api};
use crate::db;
use crate::error::{AppError, AppResult};

const FLUSH_EVERY: Duration = Duration::from_secs(60);
const PURGE_EVERY_SECS: i64 = 86_400;
const RECONNECT_DELAY: Duration = Duration::from_secs(1);
const CONNECTIONS_EVENT: &str = "stats-connections";
const TRAFFIC_EVENT: &str = "core-traffic";
const MEMORY_EVENT: &str = "core-memory";

/// 连接页的一行。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionView {
    pub id: String,
    pub host: String,
    pub process: String,
    pub rule: String,
    /// 出站链，从最终节点到最外层的组
    pub chains: Vec<String>,
    pub network: String,
    pub upload: u64,
    pub download: u64,
    /// 与上一份快照（约 1 秒前）的差值
    pub upload_speed: u64,
    pub download_speed: u64,
    /// RFC 3339
    pub start: String,
}

#[derive(Clone, Serialize)]
struct ConnectionsPayload {
    connections: Vec<ConnectionView>,
}

pub struct StatsManager {
    app: AppHandle,
    /// 自己的连接而不是全局 `AppState.db`：90 天排行要扫几十万行，占着全局锁会卡住引擎落库和其他页面。
    /// WAL 下两条连接读写互不阻塞，写冲突由 busy_timeout 兜住
    db: Arc<Mutex<Connection>>,
    collector: Mutex<Collector>,
    /// 连接页是否打开
    feed: AtomicBool,
    realtime: Mutex<Option<tauri::async_runtime::JoinHandle<()>>>,
}

impl StatsManager {
    pub fn new(app: AppHandle, db_path: &Path) -> AppResult<Arc<Self>> {
        Ok(Arc::new(Self {
            app,
            db: Arc::new(Mutex::new(db::open(db_path)?)),
            collector: Mutex::new(Collector::default()),
            feed: AtomicBool::new(false),
            realtime: Mutex::new(None),
        }))
    }

    /// 采集任务与落库任务。要在 CoreManager 注册之后调用。
    pub fn spawn(self: &Arc<Self>) {
        let me = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            let core = Arc::clone(&me.app.state::<Arc<CoreManager>>());
            loop {
                if let Some(ep) = core.endpoint().await {
                    let result =
                        api::stream_connections(&ep, |snap| me.on_snapshot(&ep, &snap)).await;
                    if let Err(e) = result {
                        tracing::debug!(error = %e, "连接统计推送断开");
                    }
                }
                // 内核重启期间 endpoint 会变化或暂时没有，稍等再连
                tokio::time::sleep(RECONNECT_DELAY).await;
            }
        });

        let me = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            // 0：启动后第一轮就清理一次过期数据
            let mut last_purge = 0;
            loop {
                let now = now();
                if now - last_purge >= PURGE_EVERY_SECS {
                    me.purge(now);
                    last_purge = now;
                }
                tokio::time::sleep(FLUSH_EVERY).await;
                me.flush();
            }
        });
    }

    fn collector(&self) -> MutexGuard<'_, Collector> {
        // 锁内只有内存计算，中毒只可能来自某次 panic；继续用里面的数据比让采集停摆好
        self.collector.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn db(&self) -> AppResult<MutexGuard<'_, Connection>> {
        self.db
            .lock()
            .map_err(|_| AppError::Internal("统计数据库连接锁已损坏".into()))
    }

    fn on_snapshot(&self, ep: &api::Endpoint, snap: &api::ConnectionsSnapshot) {
        let deltas = self.collector().observe(ep, now(), snap);
        if !self.feed.load(Ordering::Relaxed) {
            return;
        }
        let connections = snap
            .connections
            .as_deref()
            .unwrap_or_default()
            .iter()
            .zip(deltas)
            .map(|(c, d)| ConnectionView {
                id: c.id.clone(),
                host: collect::host_of(c).to_owned(),
                process: c.metadata.process.clone(),
                rule: collect::rule_of(c),
                chains: c.chains.clone(),
                network: c.metadata.network.clone(),
                upload: c.upload,
                download: c.download,
                upload_speed: d.up,
                download_speed: d.down,
                start: c.start.clone(),
            })
            .collect();
        let _ = self
            .app
            .emit(CONNECTIONS_EVENT, ConnectionsPayload { connections });
    }

    /// 把内存里的增量写库。退出前（`RunEvent::Exit`）也会调用一次。
    pub fn flush(&self) {
        let pending = self.collector().take_pending();
        if pending.is_empty() {
            return;
        }
        let result = self
            .db()
            .and_then(|mut conn| store::write(&mut conn, &pending));
        if let Err(e) = result {
            // 放回内存，下一轮重试：统计数据丢了就补不回来，而积压的量每分钟只有几百行
            tracing::warn!(error = %e, "流量统计落库失败，下一轮重试");
            self.collector().restore(pending);
        }
    }

    fn purge(&self, now: i64) {
        match self.db().and_then(|conn| store::purge(&conn, now)) {
            Ok((hourly, hourly_total, minute_total)) => {
                tracing::debug!(hourly, hourly_total, minute_total, "已清理过期的流量统计");
            }
            Err(e) => tracing::warn!(error = %e, "清理过期流量统计失败"),
        }
    }

    // ---- 给界面 ----

    pub fn set_connections_feed(&self, on: bool) {
        self.feed.store(on, Ordering::Relaxed);
    }

    /// 订阅 `/traffic` 与 `/memory`，各自断线重连；`stop_realtime` 或窗口销毁时结束。
    pub fn start_realtime(self: &Arc<Self>) {
        self.stop_realtime();
        let me = Arc::clone(self);
        let handle = tauri::async_runtime::spawn(async move {
            let core = Arc::clone(&me.app.state::<Arc<CoreManager>>());
            let traffic = async {
                loop {
                    if let Some(ep) = core.endpoint().await {
                        let app = me.app.clone();
                        let _ = api::stream_traffic(&ep, |rate| {
                            let _ = app.emit(TRAFFIC_EVENT, rate);
                        })
                        .await;
                    }
                    tokio::time::sleep(RECONNECT_DELAY).await;
                }
            };
            let memory = async {
                loop {
                    if let Some(ep) = core.endpoint().await {
                        let app = me.app.clone();
                        let _ = api::stream_memory(&ep, |usage| {
                            // 每次连上的第一条恒为 0（V1），不是真实值
                            if usage.inuse > 0 {
                                let _ = app.emit(MEMORY_EVENT, usage);
                            }
                        })
                        .await;
                    }
                    tokio::time::sleep(RECONNECT_DELAY).await;
                }
            };
            tokio::join!(traffic, memory);
        });
        if let Ok(mut task) = self.realtime.lock() {
            *task = Some(handle);
        }
    }

    pub fn stop_realtime(&self) {
        if let Ok(mut task) = self.realtime.lock()
            && let Some(handle) = task.take()
        {
            handle.abort();
        }
    }

    /// 窗口销毁时调用：两种推送都只服务于窗口。
    pub fn on_window_destroyed(&self) {
        self.set_connections_feed(false);
        self.stop_realtime();
    }

    pub async fn trend(
        &self,
        from: i64,
        to: i64,
        granularity: Granularity,
    ) -> AppResult<Vec<TrafficPoint>> {
        self.query(move |conn| store::trend(conn, from, to, granularity))
            .await
    }

    pub async fn top(
        &self,
        from: i64,
        to: i64,
        dimension: Dimension,
        limit: u32,
    ) -> AppResult<TrafficTop> {
        self.query(move |conn| store::top(conn, from, to, dimension, limit))
            .await
    }

    /// 先把内存里不到 60 秒的增量写进去，统计页看到的才是最新的；查询本身放到阻塞线程，不占异步运行时
    async fn query<T: Send + 'static>(
        &self,
        f: impl FnOnce(&Connection) -> AppResult<T> + Send + 'static,
    ) -> AppResult<T> {
        self.flush();
        let db = Arc::clone(&self.db);
        tauri::async_runtime::spawn_blocking(move || {
            let conn = db
                .lock()
                .map_err(|_| AppError::Internal("统计数据库连接锁已损坏".into()))?;
            f(&conn)
        })
        .await
        .map_err(|e| AppError::Internal(e.to_string()))?
    }
}

fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| i64::try_from(d.as_secs()).unwrap_or(i64::MAX))
}
