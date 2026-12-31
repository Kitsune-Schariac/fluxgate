//! FluxGate 与平台无关的核心：订阅、编排编译、探测切换、流量统计、SQLite（fg-core-extract）。
//!
//! 桌面（Tauri 壳）和 Android 共用这一份，两端编出来的 mihomo 配置必须一致。
//! 本 crate 不依赖 tauri、windows-sys；和平台相关的只有 `Platform`（内核托管方）与 `EventSink`（推给界面的事件）。
//!
//! 这里的 `Core` 替代原来的 `AppHandle`：Android 上 VpnService 可能在没有 Tauri 的情况下被系统直接拉起，
//! 核心必须能自己启动；界面只是一个随时出现或消失的视图，所以事件出口可以晚挂、早摘。

pub mod compiler;
pub mod core;
pub mod db;
pub mod dns_query;
pub mod engine;
pub mod error;
pub mod http;
pub mod mesh;
pub mod per_app;
pub mod stats;
pub mod subscription;
pub mod transfer;
pub mod update;

use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock, RwLock};

use futures_util::future::BoxFuture;
use rusqlite::Connection;
use serde::Serialize;
use svc_proto::CoreState;

use crate::compiler::CompilerManager;
use crate::core::api::Endpoint;
use crate::core::{Backend, CoreManager};
use crate::engine::EngineManager;
use crate::error::{AppError, AppResult};
use crate::mesh::MeshManager;
use crate::stats::StatsManager;
use crate::subscription::SubscriptionManager;
use crate::update::UpdateManager;

/// 核心和 Tauri 共用的异步运行时。归核心所有：Android 上服务被系统直接拉起时没有 Tauri，也要有地方跑任务。
/// 桌面壳在构建 Tauri 应用之前，把它的 handle 交给 Tauri 的 `async_runtime::set`。
pub fn runtime() -> &'static tokio::runtime::Runtime {
    static RUNTIME: OnceLock<tokio::runtime::Runtime> = OnceLock::new();
    RUNTIME.get_or_init(|| {
        // 与 Tauri 默认运行时同样的构造（多线程 + 全部驱动），换过来行为不变
        tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()
            .expect("创建异步运行时失败")
    })
}

/// 核心向界面推送事件的出口。桌面上转成 Tauri 事件；没有界面时不挂，事件直接丢弃。
pub trait EventSink: Send + Sync {
    fn emit(&self, event: &str, payload: serde_json::Value);
}

/// 系统代理的三种操作（Android 没有系统代理，实现直接返回 Ok）。
#[derive(Debug, Clone, Copy)]
pub enum SysProxyOp {
    On {
        port: u16,
    },
    /// 按 `port` 判断当前系统代理是不是 FluxGate 写的，是才恢复备份
    Off {
        port: u16,
    },
    Repoint {
        prev: u16,
        next: u16,
    },
}

/// 一条连接的应用归属查询键。
///
/// 内核在 Android 上认不出连接属于哪个应用（Linux 实现要 netlink SOCK_DIAG，普通应用没有权限，V5），
/// 只能按连接元数据反查，所以这里只带反查需要的那几项。
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct ConnOwnerQuery {
    /// 内核 `metadata.network`：`tcp` / `udp`
    pub network: String,
    /// 本机端口。源地址在 Android 上恒为 TUN 地址，不用带
    pub source_port: u16,
    /// 内核给的远端地址。fake-ip 连接上它多半不对（空，或是解析后的真实地址），要靠 `host` 另查
    pub destination_ip: String,
    pub destination_port: u16,
    /// 连接的目标域名（`metadata.host`）。fake-ip 连接只靠它才能找回应用连的假 IP
    pub host: String,
    /// `metadata.dnsMode == "fake-ip"`：应用连的是假 IP，`destination_ip` 不能直接用来查
    pub fake_ip: bool,
}

/// 内核托管方：桌面是 fluxgate-svc（SYSTEM 服务或降级模式），Android 是 App 自己监管的子进程。
///
/// 只提供原语，「什么时候拉起内核、启动失败怎么补救、设置怎么回退」这些决策留在 `CoreManager`，两端共用。
/// 调用方都持有 `CoreManager` 的状态锁，方法之间不会并发。
pub trait Platform: Send + Sync {
    /// 当前连着的托管方；从没连上或连接已断开时是 `Unavailable`。
    fn backend(&self) -> Backend;
    /// 确保连着托管方：已断开（或降级模式服务进程退出）就重新连接。
    fn ensure_connected(&self) -> BoxFuture<'_, Result<(), String>>;
    /// 查询内核状态。托管方不可达时实现要自己断开连接，`backend()` 随之变成 `Unavailable`。
    fn ping(&self) -> BoxFuture<'_, Result<CoreState, String>>;
    /// 内核控制接口（端口 + secret）。内核每次启动都会换。
    fn endpoint(&self) -> BoxFuture<'_, Result<Endpoint, String>>;
    /// 下发配置：净化后落盘，内核在运行就热重载。
    fn apply_config(&self, yaml: String) -> BoxFuture<'_, Result<(), String>>;
    fn start_core(&self) -> BoxFuture<'_, Result<(), String>>;
    fn restart_core(&self) -> BoxFuture<'_, Result<(), String>>;
    /// 备份要存进数据库，所以带上 `core`。
    fn system_proxy(&self, core: &Core, op: SysProxyOp) -> AppResult<()>;
    /// 阻塞调用，调用方放进 `spawn_blocking`。不需要（或做不到）时返回 None。
    fn detect_outbound_interface(&self, tun_device: &str) -> Option<String>;
    /// mixed-port 的鉴权凭据（`user` + `pass`）。
    ///
    /// 只有 Android 需要：本机任何应用都能连 127.0.0.1 的 mixed-port，订阅「经代理拉取」时也要带上它。
    /// 桌面没有这个暴露面，默认 None，行为不变。
    fn proxy_auth(&self) -> Option<(String, String)> {
        None
    }
    /// 补齐连接的应用归属，返回与 `conns` 一一对应的应用名。默认全是 None：桌面内核自己填得好。
    ///
    /// 阻塞调用（Android 上是 JNI + binder，fake-ip 连接还要问一次内核的 DNS），调用方要放在阻塞线程上。
    fn resolve_owners(&self, conns: &[ConnOwnerQuery]) -> Vec<Option<String>> {
        vec![None; conns.len()]
    }
}

/// 各 Manager 共享的上下文。Manager 与它互相持有 `Arc`，活到进程结束，和原来 Tauri managed state 的生命周期一样。
pub struct Core {
    pub data_dir: PathBuf,
    pub db_path: PathBuf,
    db: Mutex<Connection>,
    sink: RwLock<Option<Arc<dyn EventSink>>>,
    platform: Arc<dyn Platform>,
    compiler: OnceLock<Arc<CompilerManager>>,
    core: OnceLock<Arc<CoreManager>>,
    engine: OnceLock<Arc<EngineManager>>,
    stats: OnceLock<Arc<StatsManager>>,
    subscriptions: OnceLock<Arc<SubscriptionManager>>,
    updates: OnceLock<Arc<UpdateManager>>,
    mesh: OnceLock<Arc<MeshManager>>,
}

/// Manager 只在 `Core::start` 填好全部 `OnceLock` 之后才开始跑任务，取的时候一定已经就绪。
const READY: &str = "Core::start 填好全部 Manager 之后才会 spawn 任务";

impl Core {
    /// 打开数据库并迁移，建好全部 Manager，然后统一 spawn 后台任务。
    ///
    /// `sink` 在 spawn 之前挂上：内核首轮轮询就会推 `core-status`，晚挂会丢掉第一批事件。
    pub fn start(
        data_dir: PathBuf,
        platform: Arc<dyn Platform>,
        sink: Option<Arc<dyn EventSink>>,
    ) -> AppResult<Arc<Core>> {
        // Android 上 reqwest 用的是不带加密实现的 rustls：进程里没装默认实现时，任何一个 Client 在 build 时都会 panic，
        // 连只访问明文控制口的那个也一样（fg-mobile-spike V7 实测）。下面建 Manager 时就会建 Client，所以放在最前面；
        // 已经装过时返回 Err，忽略即可
        #[cfg(target_os = "android")]
        let _ = rustls::crypto::ring::default_provider().install_default();
        let db_path = data_dir.join("fluxgate.db");
        let conn = db::open(&db_path)?;
        tracing::info!(path = %db_path.display(), version = db::SCHEMA_VERSION, "数据库就绪");
        let ctx = Arc::new(Core {
            data_dir,
            db_path,
            db: Mutex::new(conn),
            sink: RwLock::new(sink),
            platform,
            compiler: OnceLock::new(),
            core: OnceLock::new(),
            engine: OnceLock::new(),
            stats: OnceLock::new(),
            subscriptions: OnceLock::new(),
            updates: OnceLock::new(),
            mesh: OnceLock::new(),
        });

        // compiler 和 core 互相调用，但都发生在 spawn 之后的任务里；先全部建好、填进 OnceLock，再统一 spawn
        let compiler = CompilerManager::new(Arc::clone(&ctx));
        let core = CoreManager::new(Arc::clone(&ctx));
        let engine = EngineManager::new(Arc::clone(&ctx))?;
        // 统计用自己的数据库连接，要在上面 open 完成迁移之后再开
        let stats = StatsManager::new(Arc::clone(&ctx), &ctx.db_path)?;
        let subscriptions = SubscriptionManager::new(Arc::clone(&ctx));
        let updates = UpdateManager::new(Arc::clone(&ctx));
        let mesh = MeshManager::new(Arc::clone(&ctx));
        // 刚建的 OnceLock 一定是空的，set 不会失败
        let _ = ctx.compiler.set(Arc::clone(&compiler));
        let _ = ctx.core.set(Arc::clone(&core));
        let _ = ctx.engine.set(Arc::clone(&engine));
        let _ = ctx.stats.set(Arc::clone(&stats));
        let _ = ctx.subscriptions.set(Arc::clone(&subscriptions));
        let _ = ctx.updates.set(Arc::clone(&updates));
        let _ = ctx.mesh.set(Arc::clone(&mesh));

        // 顺序沿用原来的注册顺序：编译器先于内核（内核首次拉起就要编译结果），引擎和统计要用前两者
        compiler.spawn();
        core.spawn();
        engine.spawn();
        stats.spawn();
        subscriptions.spawn();
        updates.spawn();
        mesh.spawn();
        Ok(ctx)
    }

    pub fn compiler(&self) -> &Arc<CompilerManager> {
        self.compiler.get().expect(READY)
    }

    pub fn core(&self) -> &Arc<CoreManager> {
        self.core.get().expect(READY)
    }

    pub fn engine(&self) -> &Arc<EngineManager> {
        self.engine.get().expect(READY)
    }

    pub fn stats(&self) -> &Arc<StatsManager> {
        self.stats.get().expect(READY)
    }

    pub fn subscriptions(&self) -> &Arc<SubscriptionManager> {
        self.subscriptions.get().expect(READY)
    }

    pub fn updates(&self) -> &Arc<UpdateManager> {
        self.updates.get().expect(READY)
    }

    pub fn mesh(&self) -> &Arc<MeshManager> {
        self.mesh.get().expect(READY)
    }

    pub fn platform(&self) -> &Arc<dyn Platform> {
        &self.platform
    }

    /// 在数据库锁内执行一小段操作。锁内只做本地读写，不做网络 IO（backend/database-guidelines.md）。
    pub fn with_db<T>(&self, f: impl FnOnce(&Connection) -> AppResult<T>) -> AppResult<T> {
        let conn = self
            .db
            .lock()
            .map_err(|_| AppError::Internal("数据库连接锁已损坏".into()))?;
        f(&conn)
    }

    /// 推事件给界面。没挂 sink（没有界面）时直接丢弃。
    pub fn emit<P: Serialize + ?Sized>(&self, event: &str, payload: &P) {
        // 先把 sink 拷出来再调用，不在读锁里做序列化和跨线程投递
        let sink = match self.sink.read() {
            Ok(sink) => sink.clone(),
            Err(_) => return,
        };
        let Some(sink) = sink else {
            return;
        };
        match serde_json::to_value(payload) {
            Ok(value) => sink.emit(event, value),
            Err(e) => tracing::warn!(event, error = %e, "事件序列化失败"),
        }
    }

    /// 界面出现时挂上（Android 上界面会晚于核心出现）。
    pub fn set_sink(&self, sink: Arc<dyn EventSink>) {
        if let Ok(mut s) = self.sink.write() {
            *s = Some(sink);
        }
    }

    /// 界面消失时摘掉，之后的事件直接丢弃。
    pub fn clear_sink(&self) {
        if let Ok(mut s) = self.sink.write() {
            *s = None;
        }
    }
}
