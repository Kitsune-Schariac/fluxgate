//! 内核运行时管理（本任务 design.md §1、§4）。
//!
//! 连接顺序：先找 SYSTEM 服务（系统管道），找不到就以用户权限拉起同一个 fluxgate-svc（降级模式，TUN 不可用）。
//! 之后每 2 秒 ping 一次同步内核状态；状态变化时推送 `core-status` 事件并刷新托盘。
//! 所有设置改动都走「保存设置 → 重新编译配置 → apply_config 热重载」这一条路径：
//! 内核被服务自动拉起时用的是服务端保存的配置，只改运行时状态（PATCH）的话，崩溃一次设置就丢了。
//! 配置内容由 fg-compiler 编译（`CompilerManager::compile_current`），编译不过就不下发，内核继续用上一份。

pub mod api;
pub mod config;
pub mod svc_client;
pub mod sysproxy;

use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use svc_proto::{CoreState, PROTOCOL_VERSION, Request, Response, ServiceMode};
use tauri::menu::CheckMenuItem;
use tauri::{AppHandle, Emitter, Manager, Wry};
use tokio::sync::Mutex;

pub use api::LogLevel;
pub use config::{CoreSettings, Mode};

use crate::AppState;
use crate::compiler::{self, CompilerManager};
use crate::db;
use crate::win32::ProxySnapshot;

const SETTINGS_KEY: &str = "core.settings";
const POLL_INTERVAL: Duration = Duration::from_secs(2);
const QUICK: Duration = Duration::from_secs(5);
/// apply_config 会触发内核热重载（加载 geo 规则约 100ms），留足余量
const SLOW: Duration = Duration::from_secs(20);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Backend {
    /// SYSTEM 服务，TUN 可用
    Service,
    /// 降级模式（服务未安装），TUN 不可用
    User,
    /// 两种方式都连不上
    Unavailable,
}

/// 推给前端的内核状态。与 svc_proto::CoreState 一一对应，只是字段改成 camelCase。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(
    tag = "state",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum CoreView {
    Stopped,
    Running { pid: u32 },
    Restarting { attempt: u32, delay_ms: u64 },
    Faulted { reason: String },
}

impl From<&CoreState> for CoreView {
    fn from(s: &CoreState) -> Self {
        match s {
            CoreState::Stopped => CoreView::Stopped,
            CoreState::Running { pid } => CoreView::Running { pid: *pid },
            CoreState::Restarting { attempt, delay_ms } => CoreView::Restarting {
                attempt: *attempt,
                delay_ms: *delay_ms,
            },
            CoreState::Faulted { reason } => CoreView::Faulted {
                reason: reason.clone(),
            },
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CoreStatus {
    pub backend: Backend,
    pub core: CoreView,
    pub settings: CoreSettings,
    pub tun_available: bool,
    /// 连接服务或启动内核时最近一次的错误，成功后清空
    pub error: Option<String>,
}

/// 前端可改的设置项。
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsPatch {
    pub mode: Option<Mode>,
    pub tun: Option<bool>,
    pub allow_lan: Option<bool>,
    pub mixed_port: Option<u16>,
    pub system_proxy: Option<bool>,
}

pub struct TrayItems {
    pub tun: CheckMenuItem<Wry>,
    pub modes: Vec<(Mode, CheckMenuItem<Wry>)>,
}

struct Conn {
    mode: ServiceMode,
    pipe: String,
}

/// 下发失败的两种情况调用方处理不同：模型有问题时内核可以继续用服务保存的上一份配置启动；
/// 下发本身失败（服务不可达、净化或热重载拒绝）时要把错误报出去。
enum PushError {
    Invalid(String),
    Failed(String),
}

impl PushError {
    fn into_message(self) -> String {
        match self {
            PushError::Invalid(m) | PushError::Failed(m) => m,
        }
    }
}

struct Inner {
    conn: Option<Conn>,
    user_svc: Option<svc_client::UserService>,
    core: CoreState,
    endpoint: Option<api::Endpoint>,
    /// endpoint 对应的内核 PID。PID 变了（手动重启）就要重新取 secret
    endpoint_pid: Option<u32>,
    settings: CoreSettings,
    /// 最近一次 TUN 配置下发时实际生效的出站网卡名，用于自动模式下检测网络切换后热重载
    last_tun_interface: Option<String>,
    error: Option<String>,
}

pub struct CoreManager {
    app: AppHandle,
    inner: Mutex<Inner>,
    last_status: StdMutex<Option<CoreStatus>>,
    tray: StdMutex<Option<TrayItems>>,
    logs_task: StdMutex<Option<tauri::async_runtime::JoinHandle<()>>>,
}

impl CoreManager {
    pub fn new(app: AppHandle) -> Arc<Self> {
        let settings = with_db(&app, |conn| {
            db::get_setting::<CoreSettings>(conn, SETTINGS_KEY)
        })
        .ok()
        .flatten()
        .unwrap_or_default();
        Arc::new(Self {
            app,
            inner: Mutex::new(Inner {
                conn: None,
                user_svc: None,
                core: CoreState::Stopped,
                endpoint: None,
                endpoint_pid: None,
                settings,
                last_tun_interface: None,
                error: None,
            }),
            last_status: StdMutex::new(None),
            tray: StdMutex::new(None),
            logs_task: StdMutex::new(None),
        })
    }

    /// 启动后台轮询。先处理上次异常退出遗留的系统代理，再开始连接服务。
    pub fn spawn(self: &Arc<Self>) {
        let me = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            me.recover_sysproxy().await;
            loop {
                me.tick().await;
                tokio::time::sleep(POLL_INTERVAL).await;
            }
        });
    }

    pub fn set_tray(&self, items: TrayItems) {
        if let Ok(mut t) = self.tray.lock() {
            *t = Some(items);
        }
    }

    pub async fn status(&self) -> CoreStatus {
        status_of(&*self.inner.lock().await)
    }

    async fn tick(&self) {
        let check_auto_iface = {
            let mut inner = self.inner.lock().await;
            if let Err(e) = self.sync(&mut inner).await {
                if inner.error.as_deref() != Some(e.as_str()) {
                    tracing::warn!(error = %e, "内核状态同步失败");
                }
                inner.error = Some(e);
            }
            if inner.settings.tun
                && Self::tun_allowed(&inner)
                && matches!(inner.core, CoreState::Running { .. })
            {
                Some(inner.last_tun_interface.clone())
            } else {
                inner.last_tun_interface = None;
                None
            }
        };
        if let Some(last_iface) = check_auto_iface {
            self.refresh_auto_outbound_interface(last_iface).await;
        }
        self.publish(false).await;
    }

    /// TUN 自动选卡模式下检测默认在线网卡是否变化（例如拔掉网线切 Wi-Fi），变化时自动热重载。
    /// 网卡探测放在锁外执行，不阻塞状态锁。
    async fn refresh_auto_outbound_interface(&self, last_iface: Option<String>) {
        let compiler = self.app.state::<Arc<CompilerManager>>();
        if compiler.has_manual_outbound_interface() {
            return;
        }
        let Some(current) = detect_outbound_interface(true).await else {
            return;
        };
        if last_iface.as_deref() == Some(current.as_str()) {
            return;
        }
        let mut inner = self.inner.lock().await;
        if !inner.settings.tun
            || !Self::tun_allowed(&inner)
            || !matches!(inner.core, CoreState::Running { .. })
            || compiler.has_manual_outbound_interface()
            || inner.last_tun_interface.as_deref() == Some(current.as_str())
        {
            return;
        }
        tracing::info!(
            from = ?inner.last_tun_interface,
            to = %current,
            "默认出站网卡变化，重新下发 TUN 配置"
        );
        if let Err(e) = self.push_config(&mut inner, Some(&current)).await {
            tracing::warn!(error = %e.into_message(), "切换出站网卡后重新下发失败");
        }
    }

    async fn sync(&self, inner: &mut Inner) -> Result<(), String> {
        if let Some(svc) = inner.user_svc.as_mut()
            && !svc.is_alive()
        {
            tracing::warn!("降级模式服务进程已退出，重新连接");
            inner.user_svc = None;
            inner.conn = None;
        }
        if inner.conn.is_none() {
            self.connect(inner).await?;
        }
        let Some(conn) = inner.conn.as_ref() else {
            return Err("未连接服务".into());
        };
        let pipe = conn.pipe.clone();

        match svc_client::request(&pipe, &Request::Ping, QUICK).await {
            Ok(Response::Pong { core, .. }) => {
                // 内核不在运行就丢掉旧端点：否则日志订阅会拿着失效的端口每秒重连（故障状态下实测）
                if !matches!(core, CoreState::Running { .. }) {
                    inner.endpoint = None;
                    inner.endpoint_pid = None;
                }
                inner.core = core;
            }
            Ok(other) => return Err(format!("服务返回了意外的响应：{other:?}")),
            Err(e) => {
                inner.conn = None;
                inner.user_svc = None;
                inner.endpoint = None;
                inner.endpoint_pid = None;
                inner.core = CoreState::Stopped;
                return Err(format!("与服务的连接中断：{e}"));
            }
        }

        match inner.core {
            CoreState::Running { pid } if inner.endpoint_pid != Some(pid) => {
                match svc_client::request(&pipe, &Request::CoreEndpoint, QUICK).await? {
                    Response::Endpoint { port, secret } => {
                        inner.endpoint = Some(api::Endpoint { port, secret });
                        inner.endpoint_pid = Some(pid);
                    }
                    Response::Error { message } => return Err(message),
                    other => return Err(format!("服务返回了意外的响应：{other:?}")),
                }
            }
            // 服务重启过（例如 SCM 拉起）或首次连接：内核没在跑就把它拉起来。
            // Faulted 不自动拉起，等用户在界面上点「重启内核」
            CoreState::Stopped => {
                // 混合端口被别的程序占着时内核照样能起来，只在日志里记一条 error（实测）：界面显示「运行中」，
                // 流量却进了别人的端口。所以启动前先查；端口空出来或用户换了端口后，下一轮轮询自然会启动
                ensure_port_free(&inner.settings).await?;
                let detected =
                    detect_outbound_interface(inner.settings.tun && Self::tun_allowed(inner)).await;
                match self.push_config(inner, detected.as_deref()).await {
                    // 模型有问题：不下发，服务用它上次保存的配置启动
                    Ok(()) | Err(PushError::Invalid(_)) => {}
                    Err(PushError::Failed(e)) => return Err(e),
                }
                self.start_core(inner, &pipe, detected.as_deref()).await?;
            }
            _ => {}
        }
        inner.error = None;
        Ok(())
    }

    async fn connect(&self, inner: &mut Inner) -> Result<(), String> {
        match svc_client::request(svc_proto::PIPE_NAME, &Request::Ping, QUICK).await {
            Ok(Response::Pong {
                protocol_version, ..
            }) if protocol_version == PROTOCOL_VERSION => {
                tracing::info!("已连接 FluxGate 服务");
                inner.conn = Some(Conn {
                    mode: ServiceMode::System,
                    pipe: svc_proto::PIPE_NAME.into(),
                });
                return Ok(());
            }
            Ok(Response::Pong {
                protocol_version, ..
            }) => {
                tracing::warn!(
                    service = protocol_version,
                    app = PROTOCOL_VERSION,
                    "服务协议版本不匹配，改用降级模式"
                );
            }
            Ok(Response::Error { message }) => {
                tracing::warn!(%message, "服务拒绝连接，改用降级模式");
            }
            _ => {}
        }

        let svc = svc_client::UserService::spawn()?;
        let user = std::env::var("USERNAME").unwrap_or_else(|_| "unknown".into());
        let pipe = svc_proto::user_pipe_name(&user);
        // 子进程创建管道需要一点时间，最多等 5 秒
        let mut last_err = String::new();
        for _ in 0..50 {
            match svc_client::request(&pipe, &Request::Ping, QUICK).await {
                Ok(Response::Pong { .. }) => {
                    inner.user_svc = Some(svc);
                    inner.conn = Some(Conn {
                        mode: ServiceMode::User,
                        pipe,
                    });
                    tracing::info!("降级模式就绪（用户权限，TUN 不可用）");
                    return Ok(());
                }
                Ok(Response::Error { message }) => return Err(message),
                Ok(_) => {}
                Err(e) => last_err = e,
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        Err(format!("降级模式服务未就绪：{last_err}"))
    }

    fn tun_allowed(inner: &Inner) -> bool {
        inner
            .conn
            .as_ref()
            .is_some_and(|c| c.mode == ServiceMode::System)
    }

    /// 编译当前模型并下发。编译结果（成功、问题列表、被拒绝）都记进 CompilerManager，界面据此显示状态条。
    async fn push_config(
        &self,
        inner: &mut Inner,
        detected_outbound_interface: Option<&str>,
    ) -> Result<(), PushError> {
        let compiler = self.app.state::<Arc<CompilerManager>>();
        let compiled = match compiler.compile_current(
            &inner.settings,
            Self::tun_allowed(inner),
            detected_outbound_interface,
        ) {
            Ok(Ok(c)) => c,
            Ok(Err(issues)) => {
                let message = match issues.as_slice() {
                    [only] => format!("编排配置有问题，暂时无法应用：{}", only.message),
                    [first, ..] => format!(
                        "编排配置有 {} 个问题，暂时无法应用：{} 等",
                        issues.len(),
                        first.message
                    ),
                    [] => "编排配置有问题，暂时无法应用".into(),
                };
                compiler.record_invalid(issues);
                return Err(PushError::Invalid(message));
            }
            Err(e) => return Err(PushError::Failed(e.to_string())),
        };
        let Some(conn) = inner.conn.as_ref() else {
            compiler.record_compiled(compiled, false);
            return Err(PushError::Failed("未连接服务".into()));
        };
        let yaml = compiled.yaml.clone();
        let outbound_interface = compiled.outbound_interface.clone();
        match svc_client::call(&conn.pipe, &Request::ApplyConfig { yaml }, SLOW).await {
            Ok(()) => {
                inner.last_tun_interface = outbound_interface.clone();
                if inner.settings.tun && Self::tun_allowed(inner) {
                    tracing::info!(interface = ?outbound_interface, "TUN 配置已下发");
                }
                compiler.record_compiled(compiled, true);
                Ok(())
            }
            Err(e) => {
                tracing::warn!(error = %e, "配置下发失败");
                compiler.record_rejected(&e);
                Err(PushError::Failed(e))
            }
        }
    }

    /// 启动内核。服务从没收到过配置（全新安装、且这次模型编译不过没下发）时，先下发最小配置再启动，
    /// 保证内核能起来、界面能显示问题，而不是一直卡在「未运行」。
    async fn start_core(
        &self,
        inner: &mut Inner,
        pipe: &str,
        detected_outbound_interface: Option<&str>,
    ) -> Result<(), String> {
        match svc_client::call(pipe, &Request::StartCore, SLOW).await {
            Err(e) if e.contains(svc_proto::NO_CONFIG_ERROR) => {
                tracing::warn!("服务还没有任何配置，先下发最小配置");
                let tun_allowed = Self::tun_allowed(inner);
                let yaml =
                    compiler::fallback(&inner.settings, tun_allowed, detected_outbound_interface);
                svc_client::call(pipe, &Request::ApplyConfig { yaml }, SLOW).await?;
                inner.last_tun_interface = (inner.settings.tun && tun_allowed)
                    .then(|| detected_outbound_interface.map(str::to_owned))
                    .flatten();
                svc_client::call(pipe, &Request::StartCore, SLOW).await
            }
            other => other,
        }
    }

    /// 模型或节点变化后重新编译下发（CompilerManager 防抖后调用）。失败已记进编译状态，这里只记日志。
    pub async fn reapply(&self) {
        let mut inner = self.inner.lock().await;
        let detected =
            detect_outbound_interface(inner.settings.tun && Self::tun_allowed(&inner)).await;
        if let Err(e) = self.push_config(&mut inner, detected.as_deref()).await {
            tracing::debug!(error = %e.into_message(), "重新下发未完成");
        }
    }

    /// 当前内核控制接口。内核没在运行时为 None。
    pub async fn endpoint(&self) -> Option<api::Endpoint> {
        self.inner.lock().await.endpoint.clone()
    }

    pub async fn update_settings(&self, patch: SettingsPatch) -> Result<CoreStatus, String> {
        let status = {
            let mut inner = self.inner.lock().await;
            let prev = inner.settings.clone();
            let mut next = prev.clone();
            if let Some(v) = patch.mode {
                next.mode = v;
            }
            if let Some(v) = patch.tun {
                next.tun = v;
            }
            if let Some(v) = patch.allow_lan {
                next.allow_lan = v;
            }
            if let Some(v) = patch.system_proxy {
                next.system_proxy = v;
            }
            if next.tun && !prev.tun && !Self::tun_allowed(&inner) {
                return Err("未安装 FluxGate 服务，TUN 模式不可用".into());
            }
            if let Some(port) = patch.mixed_port.filter(|p| *p != prev.mixed_port) {
                if port < config::MIN_MIXED_PORT {
                    return Err(format!(
                        "端口必须在 {} 到 65535 之间",
                        config::MIN_MIXED_PORT
                    ));
                }
                // 新端口这时还没有被内核监听，被占用就一定是别的程序
                if !port_available(port, next.allow_lan).await {
                    return Err(format!("端口 {port} 已被其他程序占用，请换一个"));
                }
                next.mixed_port = port;
            }

            // 热重载会按新端口重建监听（实测：旧端口关闭、新端口打开、内核不重启）
            if next.mode != prev.mode
                || next.tun != prev.tun
                || next.allow_lan != prev.allow_lan
                || next.mixed_port != prev.mixed_port
            {
                inner.settings = next.clone();
                if inner.conn.is_some() {
                    let detected =
                        detect_outbound_interface(next.tun && Self::tun_allowed(&inner)).await;
                    if let Err(e) = self.push_config(&mut inner, detected.as_deref()).await {
                        inner.settings = prev;
                        return Err(e.into_message());
                    }
                }
            }
            let result = if next.system_proxy != prev.system_proxy {
                if next.system_proxy {
                    self.sysproxy_on(next.mixed_port)
                } else {
                    // 系统里现在还是指向旧端口的设置，要按旧端口认才恢复得了备份
                    self.sysproxy_off(prev.mixed_port)
                }
            } else if next.system_proxy && next.mixed_port != prev.mixed_port {
                sysproxy::repoint(prev.mixed_port, next.mixed_port).map_err(|e| {
                    format!(
                        "端口已改为 {}，但系统代理没能跟着更新：{e}",
                        next.mixed_port
                    )
                })
            } else {
                Ok(())
            };
            if let Err(e) = result {
                // 配置部分已经生效，只回退系统代理这一项
                next.system_proxy = prev.system_proxy;
                inner.settings = next.clone();
                self.save_settings(&next);
                return Err(e);
            }
            inner.settings = next.clone();
            self.save_settings(&next);
            tracing::info!(mode = ?next.mode, tun = next.tun, allow_lan = next.allow_lan, mixed_port = next.mixed_port, system_proxy = next.system_proxy, "设置已更新");
            status_of(&inner)
        };
        self.publish(true).await;
        Ok(status)
    }

    /// 重启内核。也用于从故障状态恢复：服务端 start 会清零失败计数。
    pub async fn restart(&self) -> Result<(), String> {
        {
            let mut inner = self.inner.lock().await;
            if inner.conn.is_none() {
                self.connect(&mut inner).await?;
            }
            // 内核在跑时端口正被它自己占着，查了只会误报；没在跑（故障后手动重启）才查
            if matches!(inner.core, CoreState::Stopped | CoreState::Faulted { .. }) {
                ensure_port_free(&inner.settings).await?;
            }
            let detected =
                detect_outbound_interface(inner.settings.tun && Self::tun_allowed(&inner)).await;
            match self.push_config(&mut inner, detected.as_deref()).await {
                // 模型有问题：用服务保存的上一份配置重启
                Ok(()) | Err(PushError::Invalid(_)) => {}
                Err(PushError::Failed(e)) => return Err(e),
            }
            let pipe = inner.conn.as_ref().ok_or("未连接服务")?.pipe.clone();
            svc_client::call(&pipe, &Request::RestartCore, SLOW).await?;
            inner.endpoint_pid = None;
        }
        self.tick().await;
        Ok(())
    }

    fn save_settings(&self, settings: &CoreSettings) {
        if let Err(e) = with_db(&self.app, |conn| {
            db::set_setting(conn, SETTINGS_KEY, settings)
        }) {
            tracing::error!(error = %e, "保存内核设置失败");
        }
    }

    fn sysproxy_on(&self, port: u16) -> Result<(), String> {
        with_db(&self.app, |conn| {
            let existing = db::get_setting::<ProxySnapshot>(conn, sysproxy::BACKUP_KEY)?;
            let backup = sysproxy::enable(existing, port)?;
            db::set_setting(conn, sysproxy::BACKUP_KEY, &backup)
        })
        .map_err(|e| format!("开启系统代理失败：{e}"))
    }

    fn sysproxy_off(&self, port: u16) -> Result<(), String> {
        with_db(&self.app, |conn| {
            if let Some(backup) = db::get_setting::<ProxySnapshot>(conn, sysproxy::BACKUP_KEY)? {
                sysproxy::restore(&backup, port)?;
                db::delete_setting(conn, sysproxy::BACKUP_KEY)?;
            }
            Ok(())
        })
        .map_err(|e| format!("恢复系统代理失败：{e}"))
    }

    /// 启动时：设置里开着系统代理就重新指向自己；关着但还留有备份（上次异常退出），就先恢复。
    async fn recover_sysproxy(&self) {
        let settings = self.inner.lock().await.settings.clone();
        let result = if settings.system_proxy {
            self.sysproxy_on(settings.mixed_port)
        } else {
            self.sysproxy_off(settings.mixed_port)
        };
        if let Err(e) = result {
            tracing::error!(error = %e, "启动时处理系统代理失败");
        }
    }

    /// 进程退出前调用（主线程，同步）：把系统代理还给用户。设置本身保留，下次启动会重新开启。
    pub fn on_exit(&self) {
        self.stop_logs();
        let enabled = self.last_status.lock().ok().and_then(|s| {
            s.as_ref()
                .map(|s| (s.settings.system_proxy, s.settings.mixed_port))
        });
        if let Some((true, port)) = enabled
            && let Err(e) = self.sysproxy_off(port)
        {
            tracing::error!(error = %e, "退出时恢复系统代理失败");
        }
    }

    pub fn start_logs(self: &Arc<Self>, level: LogLevel) {
        self.stop_logs();
        let me = Arc::clone(self);
        let handle = tauri::async_runtime::spawn(async move {
            loop {
                let ep = me.inner.lock().await.endpoint.clone();
                if let Some(ep) = ep {
                    let app = me.app.clone();
                    if let Err(e) = api::stream_logs(&ep, level, |entry| {
                        let _ = app.emit("core-log", entry);
                    })
                    .await
                    {
                        tracing::debug!(error = %e, "内核日志连接断开");
                    }
                }
                // 内核重启期间 endpoint 会变化，断开后稍等再重连
                tokio::time::sleep(Duration::from_secs(1)).await;
            }
        });
        if let Ok(mut task) = self.logs_task.lock() {
            *task = Some(handle);
        }
    }

    pub fn stop_logs(&self) {
        if let Ok(mut task) = self.logs_task.lock()
            && let Some(handle) = task.take()
        {
            handle.abort();
        }
    }

    /// 状态有变化（或 force）时推送事件、刷新托盘。托盘勾选项被点击时原生控件会先自己翻转，
    /// 所以托盘发起的操作失败时要 force 刷新，把勾选状态拉回到真实设置。
    pub async fn publish(&self, force: bool) {
        let status = self.status().await;
        let changed = self
            .last_status
            .lock()
            .map(|mut last| {
                let changed = last.as_ref() != Some(&status);
                *last = Some(status.clone());
                changed
            })
            .unwrap_or(true);
        if changed {
            let _ = self.app.emit("core-status", &status);
        }
        if changed || force {
            self.refresh_tray(&status);
        }
    }

    pub fn refresh_tray(&self, status: &CoreStatus) {
        if let Ok(tray) = self.tray.lock()
            && let Some(items) = tray.as_ref()
        {
            let _ = items.tun.set_checked(status.settings.tun);
            let _ = items.tun.set_enabled(status.tun_available);
            for (mode, item) in &items.modes {
                let _ = item.set_checked(*mode == status.settings.mode);
            }
        }
        if let Some(tray) = self.app.tray_by_id("main") {
            let state = match &status.core {
                CoreView::Running { .. } => "运行中",
                CoreView::Restarting { .. } => "重启中",
                CoreView::Faulted { .. } => "内核故障",
                CoreView::Stopped => "未运行",
            };
            let _ = tray.set_tooltip(Some(format!(
                "FluxGate · {} · {state}",
                status.settings.mode.label()
            )));
        }
    }
}

/// 探测当前最优在线物理出站网卡，放到阻塞线程池避免占用 async 工作线程。
async fn detect_outbound_interface(tun_active: bool) -> Option<String> {
    if !tun_active {
        return None;
    }
    tauri::async_runtime::spawn_blocking(|| {
        crate::win32::detect_outbound_interface(compiler::TUN_DEVICE)
    })
    .await
    .ok()
    .flatten()
}

/// 试连、试绑是阻塞调用（最多约 200ms），放到阻塞线程池，不占 async 工作线程。
async fn port_available(port: u16, allow_lan: bool) -> bool {
    tauri::async_runtime::spawn_blocking(move || config::port_available(port, allow_lan))
        .await
        // 检查任务自己出了问题时不拦启动：宁可照旧行为起内核，也不要因为检查坏了把代理卡死
        .unwrap_or(true)
}

async fn ensure_port_free(settings: &CoreSettings) -> Result<(), String> {
    let port = settings.mixed_port;
    if port_available(port, settings.allow_lan).await {
        Ok(())
    } else {
        Err(format!(
            "端口 {port} 已被其他程序占用，内核没有启动。请关闭占用它的程序，或在设置里换一个端口"
        ))
    }
}

fn status_of(inner: &Inner) -> CoreStatus {
    let backend = match inner.conn.as_ref().map(|c| c.mode) {
        Some(ServiceMode::System) => Backend::Service,
        Some(ServiceMode::User) => Backend::User,
        None => Backend::Unavailable,
    };
    CoreStatus {
        backend,
        core: CoreView::from(&inner.core),
        settings: inner.settings.clone(),
        tun_available: backend == Backend::Service,
        error: inner.error.clone(),
    }
}

/// 在数据库锁内执行一小段操作。锁内只做本地读写，不做网络 IO（backend/database-guidelines.md）。
pub(crate) fn with_db<T>(
    app: &AppHandle,
    f: impl FnOnce(&rusqlite::Connection) -> Result<T, crate::error::AppError>,
) -> Result<T, crate::error::AppError> {
    let state = app.state::<AppState>();
    let conn = state
        .db
        .lock()
        .map_err(|_| crate::error::AppError::Internal("数据库连接锁已损坏".into()))?;
    f(&conn)
}
