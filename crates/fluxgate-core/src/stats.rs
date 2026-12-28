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

pub use store::{Dimension, Granularity, TrafficPoint, TrafficTop};

use collect::Collector;

use crate::core::api;
use crate::db;
use crate::error::{AppError, AppResult};
use crate::{ConnOwnerQuery, Core, runtime};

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
    ctx: Arc<Core>,
    /// 自己的连接而不是全局 `AppState.db`：90 天排行要扫几十万行，占着全局锁会卡住引擎落库和其他页面。
    /// WAL 下两条连接读写互不阻塞，写冲突由 busy_timeout 兜住
    db: Arc<Mutex<Connection>>,
    collector: Mutex<Collector>,
    /// 连接页是否打开
    feed: AtomicBool,
    realtime: Mutex<Option<tokio::task::JoinHandle<()>>>,
}

impl StatsManager {
    pub fn new(ctx: Arc<Core>, db_path: &Path) -> AppResult<Arc<Self>> {
        Ok(Arc::new(Self {
            ctx,
            db: Arc::new(Mutex::new(db::open(db_path)?)),
            collector: Mutex::new(Collector::default()),
            feed: AtomicBool::new(false),
            realtime: Mutex::new(None),
        }))
    }

    /// 采集任务与落库任务。要在 CoreManager 注册之后调用。
    pub fn spawn(self: &Arc<Self>) {
        let me = Arc::clone(self);
        runtime().spawn(async move {
            let core = Arc::clone(me.ctx.core());
            loop {
                if let Some(ep) = core.endpoint().await {
                    // 快照要先补应用归属，那是一次阻塞调用（Android 上是 JNI + binder，V5）：
                    // 推送循环只负责把快照塞进通道，处理放到阻塞线程池，不占 async 工作线程。
                    // 通道不加容量上限：一秒一份，处理慢了宁可排队也不能丢（丢了增量算不准但也不致命）
                    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
                    let consumer = {
                        let me = Arc::clone(&me);
                        let ep = ep.clone();
                        runtime().spawn(async move {
                            while let Some(snap) = rx.recv().await {
                                let (me, ep) = (Arc::clone(&me), ep.clone());
                                if let Err(e) = runtime()
                                    .spawn_blocking(move || me.on_snapshot(&ep, snap))
                                    .await
                                {
                                    tracing::warn!(error = %e, "连接统计处理任务失败");
                                }
                            }
                        })
                    };
                    let sender = tx.clone();
                    let result = api::stream_connections(&ep, |snap| {
                        let _ = sender.send(snap);
                    })
                    .await;
                    if let Err(e) = result {
                        tracing::debug!(error = %e, "连接统计推送断开");
                    }
                    // 关掉发送端，消费者把手里那几份处理完就退出，不会和下一轮内核抢同一份连接列表
                    drop(tx);
                    let _ = consumer.await;
                }
                // 内核重启期间 endpoint 会变化或暂时没有，稍等再连
                tokio::time::sleep(RECONNECT_DELAY).await;
            }
        });

        let me = Arc::clone(self);
        runtime().spawn(async move {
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

    fn on_snapshot(&self, ep: &api::Endpoint, mut snap: api::ConnectionsSnapshot) {
        self.fill_owners(&mut snap);
        let deltas = self.collector().observe(ep, now(), &snap);
        if !self.feed.load(Ordering::Relaxed) {
            return;
        }
        let connections = snap
            .connections
            .as_deref()
            .unwrap_or_default()
            .iter()
            .zip(deltas)
            .filter(|(c, _)| !collect::is_mesh_transport(c))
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
        self.ctx
            .emit(CONNECTIONS_EVENT, &ConnectionsPayload { connections });
    }

    /// 内核在 Android 上认不出连接属于哪个应用（V5）：`process` 为空的连接批量问一次平台再填回去。
    /// 填在快照上，统计维度和连接页用的是同一份结果。
    fn fill_owners(&self, snap: &mut api::ConnectionsSnapshot) {
        let Some(conns) = snap.connections.as_deref_mut() else {
            return;
        };
        let mut indexes = Vec::new();
        let mut queries = Vec::new();
        for (index, conn) in conns.iter().enumerate() {
            // 桌面内核自己就填好了（find-process-mode），只有 Android 是空串
            if !conn.metadata.process.is_empty() {
                continue;
            }
            let Some(query) = owner_query(&conn.metadata) else {
                continue;
            };
            indexes.push(index);
            queries.push(query);
        }
        if queries.is_empty() {
            return;
        }
        let owners = self.ctx.platform().resolve_owners(&queries);
        for (index, owner) in indexes.into_iter().zip(owners) {
            if let Some(owner) = owner.filter(|name| !name.is_empty()) {
                conns[index].metadata.process = owner;
            }
        }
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
        let handle = runtime().spawn(async move {
            let core = Arc::clone(me.ctx.core());
            let traffic = async {
                loop {
                    if let Some(ep) = core.endpoint().await {
                        let _ = api::stream_traffic(&ep, |rate| {
                            me.ctx.emit(TRAFFIC_EVENT, &rate);
                        })
                        .await;
                    }
                    tokio::time::sleep(RECONNECT_DELAY).await;
                }
            };
            let memory = async {
                loop {
                    if let Some(ep) = core.endpoint().await {
                        let _ = api::stream_memory(&ep, |usage| {
                            // 每次连上的第一条恒为 0（V1），不是真实值
                            if usage.inuse > 0 {
                                me.ctx.emit(MEMORY_EVENT, &usage);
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
        runtime()
            .spawn_blocking(move || {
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

/// 反查应用归属的查询键：内核给的元数据就够（V5 实测的参数）。
/// 拿不到端口、网络类型的连接直接跳过：查了也只会是「未知」。
///
/// fake-ip 连接（`dnsMode == "fake-ip"`，design §6 真机实测后补）不能只看 `destinationIP`：
/// 走代理时它是空的，直连时它是解析后的真实地址，两种都不是应用实际连的假 IP。
/// 这种连接只要 host 和两个端口齐了就能查，归假 IP 由平台向内核的 DNS 问出来。
fn owner_query(metadata: &api::Metadata) -> Option<ConnOwnerQuery> {
    if !matches!(metadata.network.as_str(), "tcp" | "udp") {
        return None;
    }
    let fake_ip = metadata.dns_mode == "fake-ip";
    let has_what_the_lookup_needs = if fake_ip {
        // fake-ip 连接只需要 host：destinationIP 要么为空，要么是解析后的真实地址
        !metadata.host.is_empty()
    } else {
        // 经 HTTP 代理按域名访问时 destinationIP 为空，Kotlin 那边拼不出地址
        !metadata.destination_ip.is_empty()
    };
    if !has_what_the_lookup_needs {
        return None;
    }
    Some(ConnOwnerQuery {
        network: metadata.network.clone(),
        source_port: metadata.source_port.parse().ok()?,
        destination_ip: metadata.destination_ip.clone(),
        destination_port: metadata.destination_port.parse().ok()?,
        // 只有 fake-ip 连接用到 host：普通连接的键与加这个字段之前保持一致，
        // 免得嗅探补上域名时同一个键缓存命不中、白查一次
        host: if fake_ip {
            metadata.host.clone()
        } else {
            String::new()
        },
        fake_ip,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn metadata() -> api::Metadata {
        api::Metadata {
            network: "tcp".into(),
            destination_ip: "1.2.3.4".into(),
            source_port: "45678".into(),
            destination_port: "443".into(),
            ..api::Metadata::default()
        }
    }

    #[test]
    fn owner_query_uses_the_kernel_metadata_ports() {
        let query = owner_query(&metadata()).expect("能查到");
        assert_eq!(
            query,
            ConnOwnerQuery {
                network: "tcp".into(),
                source_port: 45678,
                destination_ip: "1.2.3.4".into(),
                destination_port: 443,
                host: "".into(),
                fake_ip: false,
            }
        );
    }

    #[test]
    fn owner_query_skips_connections_without_what_the_lookup_needs() {
        let mut m = metadata();
        m.network = "quic".into();
        assert!(owner_query(&m).is_none(), "内核只会给 tcp / udp");
        let mut m = metadata();
        m.source_port.clear();
        assert!(owner_query(&m).is_none());
        let mut m = metadata();
        m.destination_port = "x".into();
        assert!(owner_query(&m).is_none());
        // 经 HTTP 代理按域名访问时 destinationIP 为空：Kotlin 那边拼不出地址，不必白跑一趟
        let mut m = metadata();
        m.destination_ip.clear();
        assert!(owner_query(&m).is_none());
        // fake-ip 但没有 host：问不到假 IP
        let mut m = metadata();
        m.destination_ip.clear();
        m.dns_mode = "fake-ip".into();
        assert!(owner_query(&m).is_none());
    }

    /// 普通连接（`dnsMode=normal`）不带 host：键与加 host 之前一致，嗅探补上域名时不会多查一次。
    #[test]
    fn owner_query_ignores_host_for_normal_connections() {
        let mut m = metadata();
        m.host = "example.com".into();
        m.dns_mode = "normal".into();
        assert_eq!(owner_query(&m).expect("能查到").host, "");
    }

    /// 真机数据（design §6）：走代理的 fake-ip 连接没有 destinationIP，只靠 host 反查。
    #[test]
    fn owner_query_accepts_fake_ip_connections_with_only_a_host() {
        let mut m = metadata();
        m.destination_ip.clear();
        m.dns_mode = "fake-ip".into();
        m.host = "example.com".into();
        let query = owner_query(&m).expect("有 host 就能查");
        assert!(query.fake_ip);
        assert_eq!(query.host, "example.com");
        assert_eq!(query.destination_ip, "");
    }
}
