//! 内核运行时管理（本任务 design.md §1、§4）。
//!
//! 怎么连上内核托管方由 `Platform` 决定（桌面见壳里的 `desktop.rs`：SYSTEM 服务或降级模式）。
//! 之后每 2 秒 ping 一次同步内核状态；状态变化时推送 `core-status` 事件，并经 `subscribe_status` 通知壳刷新托盘。
//! 所有设置改动都走「保存设置 → 重新编译配置 → apply_config 热重载」这一条路径：
//! 内核被服务自动拉起时用的是服务端保存的配置，只改运行时状态（PATCH）的话，崩溃一次设置就丢了。
//! 配置内容由 fg-compiler 编译（`CompilerManager::compile_current`），编译不过就不下发，内核继续用上一份。

pub mod api;
pub mod config;

use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use svc_proto::CoreState;
use tokio::sync::{Mutex, watch};
use tokio::task::JoinHandle;

pub use api::LogLevel;
pub use config::{CoreSettings, Mode};

use crate::compiler;
use crate::compiler::NODE_NAME;
use crate::db;
use crate::mesh::{Applied, Guard};
use crate::{Core, SysProxyOp, runtime};

// 配置导出导入要读同一份内核设置
pub(crate) const SETTINGS_KEY: &str = "core.settings";
const POLL_INTERVAL: Duration = Duration::from_secs(2);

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
    core: CoreState,
    endpoint: Option<api::Endpoint>,
    /// endpoint 对应的内核 PID。PID 变了（手动重启）就要重新取 secret
    endpoint_pid: Option<u32>,
    settings: CoreSettings,
    /// 最近一次 TUN 配置下发时实际生效的出站网卡名，用于自动模式下检测网络切换后热重载
    last_tun_interface: Option<String>,
    /// 组网限制访问用的本机监听，启动内核前清空、下发时重新生成
    mesh_guard: Option<Guard>,
    error: Option<String>,
}

pub struct CoreManager {
    ctx: Arc<Core>,
    inner: Mutex<Inner>,
    last_status: StdMutex<Option<CoreStatus>>,
    /// 给壳刷新托盘用。`publish(force)` 时照样发送：watch 不管值变没变都会通知接收方
    status_tx: watch::Sender<CoreStatus>,
    logs_task: StdMutex<Option<JoinHandle<()>>>,
    mesh_tx: watch::Sender<Applied>,
}

impl CoreManager {
    pub fn new(ctx: Arc<Core>) -> Arc<Self> {
        let settings = ctx
            .with_db(|conn| db::get_setting::<CoreSettings>(conn, SETTINGS_KEY))
            .ok()
            .flatten()
            .unwrap_or_default();
        let inner = Inner {
            core: CoreState::Stopped,
            endpoint: None,
            endpoint_pid: None,
            settings,
            last_tun_interface: None,
            mesh_guard: None,
            error: None,
        };
        let initial = status_of(&inner, ctx.platform().backend());
        Arc::new(Self {
            ctx,
            inner: Mutex::new(inner),
            last_status: StdMutex::new(None),
            status_tx: watch::Sender::new(initial),
            logs_task: StdMutex::new(None),
            mesh_tx: watch::Sender::default(),
        })
    }

    /// 启动后台轮询。先处理上次异常退出遗留的系统代理，再开始连接服务。
    pub fn spawn(self: &Arc<Self>) {
        let me = Arc::clone(self);
        runtime().spawn(async move {
            me.recover_sysproxy().await;
            loop {
                me.tick().await;
                tokio::time::sleep(POLL_INTERVAL).await;
            }
        });
    }

    pub async fn status(&self) -> CoreStatus {
        status_of(&*self.inner.lock().await, self.ctx.platform().backend())
    }

    /// 内核状态的订阅（桌面壳据此刷新托盘）。订阅那一刻的值算作已读，接收方要先自己读一次。
    pub fn subscribe_status(&self) -> watch::Receiver<CoreStatus> {
        self.status_tx.subscribe()
    }

    /// 组网配置的下发结果。订阅那一刻的值算作已读。
    pub fn subscribe_mesh(&self) -> watch::Receiver<Applied> {
        self.mesh_tx.subscribe()
    }

    /// 组网的本机监听没起来（端口被抢）：换端口和密码重新下发。
    pub async fn renew_mesh_guard(&self) {
        self.inner.lock().await.mesh_guard = None;
        self.reapply().await;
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
                && self.tun_allowed()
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
        let compiler = self.ctx.compiler();
        if compiler.has_manual_outbound_interface() {
            return;
        }
        let Some(current) = self.detect_outbound_interface(true).await else {
            return;
        };
        if last_iface.as_deref() == Some(current.as_str()) {
            return;
        }
        let mut inner = self.inner.lock().await;
        if !inner.settings.tun
            || !self.tun_allowed()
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
        let platform = self.ctx.platform();
        if let Err(e) = platform.ensure_connected().await {
            // 托管方整个不可用（桌面服务连不上、Android 的 VPN 已断开）时内核不可能还在跑：
            // 和下面 ping 失败一样丢掉旧端点、按停止处理，否则状态停在「运行中」，统计和日志订阅每秒重连死端口
            if platform.backend() == Backend::Unavailable {
                inner.endpoint = None;
                inner.endpoint_pid = None;
                inner.core = CoreState::Stopped;
            }
            return Err(e);
        }

        match platform.ping().await {
            Ok(core) => {
                // 内核不在运行就丢掉旧端点：否则日志订阅会拿着失效的端口每秒重连（故障状态下实测）
                if !matches!(core, CoreState::Running { .. }) {
                    inner.endpoint = None;
                    inner.endpoint_pid = None;
                }
                inner.core = core;
            }
            Err(e) => {
                // 托管方不可达时平台已经断开了连接，内核状态无从得知，按停止处理；
                // 只是响应内容不对（连接还在）就保持原状
                if platform.backend() == Backend::Unavailable {
                    inner.endpoint = None;
                    inner.endpoint_pid = None;
                    inner.core = CoreState::Stopped;
                }
                return Err(e);
            }
        }

        match inner.core {
            CoreState::Running { pid } if inner.endpoint_pid != Some(pid) => {
                inner.endpoint = Some(platform.endpoint().await?);
                inner.endpoint_pid = Some(pid);
            }
            // 服务重启过（例如 SCM 拉起）或首次连接：内核没在跑就把它拉起来。
            // Faulted 不自动拉起，等用户在界面上点「重启内核」
            CoreState::Stopped => {
                // 混合端口被别的程序占着时内核照样能起来，只在日志里记一条 error（实测）：界面显示「运行中」，
                // 流量却进了别人的端口。所以启动前先查；端口空出来或用户换了端口后，下一轮轮询自然会启动
                ensure_port_free(&inner.settings).await?;
                inner.mesh_guard = None;
                let detected = self
                    .detect_outbound_interface(inner.settings.tun && self.tun_allowed())
                    .await;
                match self.push_config(inner, detected.as_deref()).await {
                    // 模型有问题：不下发，服务用它上次保存的配置启动
                    Ok(()) | Err(PushError::Invalid(_)) => {}
                    Err(PushError::Failed(e)) => return Err(e),
                }
                self.start_core(inner, detected.as_deref()).await?;
                self.mesh_tx.send_modify(|applied| applied.generation += 1);
            }
            _ => {}
        }
        inner.error = None;
        Ok(())
    }

    /// 只有 SYSTEM 服务能开 TUN（降级模式是用户权限）。
    fn tun_allowed(&self) -> bool {
        self.ctx.platform().backend() == Backend::Service
    }

    /// 编译当前模型并下发。编译结果（成功、问题列表、被拒绝）都记进 CompilerManager，界面据此显示状态条。
    async fn push_config(
        &self,
        inner: &mut Inner,
        detected_outbound_interface: Option<&str>,
    ) -> Result<(), PushError> {
        let compiler = self.ctx.compiler();
        let mesh = self.ctx.mesh().settings();
        let guard = match (&inner.mesh_guard, mesh.enabled) {
            (_, false) => None,
            (Some(guard), true) => Some(guard.clone()),
            (None, true) => Some(Guard::generate().map_err(PushError::Failed)?),
        };
        inner.mesh_guard = guard.clone();
        let compiled = match compiler.compile_current(
            &inner.settings,
            self.tun_allowed(),
            detected_outbound_interface,
            guard.as_ref().map(|guard| (&mesh, guard)),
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
        let platform = self.ctx.platform();
        if platform.backend() == Backend::Unavailable {
            compiler.record_compiled(compiled, false);
            return Err(PushError::Failed("未连接服务".into()));
        }
        let yaml = compiled.yaml.clone();
        let outbound_interface = compiled.outbound_interface.clone();
        let plan = compiled.mesh.clone();
        let (old_nodes, had_fast) = match &self.mesh_tx.borrow().plan {
            Some(Ok(plan)) => {
                let mut nodes = vec![plan.node.clone()];
                nodes.extend(plan.devices.iter().map(|device| device.fast.clone()));
                (nodes, !plan.devices.is_empty())
            }
            _ => (vec![NODE_NAME.to_owned()], false),
        };
        let since = tokio::time::Instant::now();
        self.close_mesh_connections(&old_nodes).await;
        let again = had_fast.then(|| yaml.clone());
        let result = platform.apply_config(yaml).await;
        // 下发期间又连上来的也算在旧节点上
        self.close_mesh_connections(&old_nodes).await;
        // 快速通道的会话还引用着旧的组网节点。内核每次重载只回收一轮：这轮收掉快速通道，
        // 下一轮才轮到组网节点。不紧接着再来一次，新旧节点会抢同一个虚拟 IP 几十秒，组网全断
        if let (Ok(()), Some(yaml)) = (&result, again) {
            if let Err(e) = platform.apply_config(yaml).await {
                tracing::warn!(error = %e, "回收旧的组网节点失败");
            }
            self.close_mesh_connections(&old_nodes).await;
        }
        match result {
            Ok(()) => {
                inner.last_tun_interface = outbound_interface.clone();
                if inner.settings.tun && self.tun_allowed() {
                    tracing::info!(interface = ?outbound_interface, "TUN 配置已下发");
                }
                compiler.record_compiled(compiled, true);
                self.mesh_tx.send_modify(|applied| {
                    applied.generation += 1;
                    applied.since = Some(since);
                    applied.settings = Some(mesh);
                    applied.plan = plan;
                });
                Ok(())
            }
            Err(e) => {
                tracing::warn!(error = %e, "配置下发失败");
                compiler.record_rejected(&e);
                Err(PushError::Failed(e))
            }
        }
    }

    /// 断开经过组网节点的连接。每次重载内核都会新建节点，旧的要等没有连接用它了才退出；
    /// 它不退，就和新节点抢同一个虚拟 IP，其他设备的回包会发错地方（一个 SSH 或 UDP 会话就能让组网一直不通）。
    async fn close_mesh_connections(&self, nodes: &[String]) {
        let Ok(ep) = self.ctx.platform().endpoint().await else {
            return;
        };
        let items = match api::controller_client() {
            Ok(client) => api::connections(&client, &ep).await,
            Err(e) => Err(e),
        };
        let items = match items {
            Ok(items) => items,
            Err(e) => {
                tracing::debug!(error = %e, "断开组网连接失败");
                return;
            }
        };
        let mut count = 0;
        for c in &items {
            // 单条失败多半是它恰好自己结束了
            if c.chains.iter().any(|name| nodes.contains(name))
                && api::close_connection(&ep, &c.id).await.is_ok()
            {
                count += 1;
            }
        }
        if count > 0 {
            tracing::info!(count, "重载前后断开了经过组网的连接");
        }
    }

    /// 启动内核。服务从没收到过配置（全新安装、且这次模型编译不过没下发）时，先下发最小配置再启动，
    /// 保证内核能起来、界面能显示问题，而不是一直卡在「未运行」。
    async fn start_core(
        &self,
        inner: &mut Inner,
        detected_outbound_interface: Option<&str>,
    ) -> Result<(), String> {
        let platform = self.ctx.platform();
        match platform.start_core().await {
            Err(e) if e.contains(svc_proto::NO_CONFIG_ERROR) => {
                tracing::warn!("服务还没有任何配置，先下发最小配置");
                let tun_allowed = self.tun_allowed();
                let yaml = compiler::fallback(
                    &inner.settings,
                    tun_allowed,
                    detected_outbound_interface,
                    compiler::TargetOs::current(),
                );
                platform.apply_config(yaml).await?;
                inner.last_tun_interface = (inner.settings.tun && tun_allowed)
                    .then(|| detected_outbound_interface.map(str::to_owned))
                    .flatten();
                platform.start_core().await
            }
            other => other,
        }
    }

    /// 模型或节点变化后重新编译下发（CompilerManager 防抖后调用）。失败已记进编译状态，这里只记日志。
    pub async fn reapply(&self) {
        let mut inner = self.inner.lock().await;
        let detected = self
            .detect_outbound_interface(inner.settings.tun && self.tun_allowed())
            .await;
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
            if next.tun && !prev.tun && !self.tun_allowed() {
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
                if self.ctx.platform().backend() != Backend::Unavailable {
                    let detected = self
                        .detect_outbound_interface(next.tun && self.tun_allowed())
                        .await;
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
                let op = SysProxyOp::Repoint {
                    prev: prev.mixed_port,
                    next: next.mixed_port,
                };
                self.ctx
                    .platform()
                    .system_proxy(&self.ctx, op)
                    .map_err(|e| {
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
            status_of(&inner, self.ctx.platform().backend())
        };
        self.publish(true).await;
        Ok(status)
    }

    /// 重启内核。也用于从故障状态恢复：服务端 start 会清零失败计数。
    pub async fn restart(&self) -> Result<(), String> {
        {
            let mut inner = self.inner.lock().await;
            let platform = self.ctx.platform();
            platform.ensure_connected().await?;
            // 内核在跑时端口正被它自己占着，查了只会误报；没在跑（故障后手动重启）才查
            if matches!(inner.core, CoreState::Stopped | CoreState::Faulted { .. }) {
                ensure_port_free(&inner.settings).await?;
            }
            inner.mesh_guard = None;
            let detected = self
                .detect_outbound_interface(inner.settings.tun && self.tun_allowed())
                .await;
            match self.push_config(&mut inner, detected.as_deref()).await {
                // 模型有问题：用服务保存的上一份配置重启
                Ok(()) | Err(PushError::Invalid(_)) => {}
                Err(PushError::Failed(e)) => return Err(e),
            }
            platform.restart_core().await?;
            self.mesh_tx.send_modify(|applied| applied.generation += 1);
            inner.endpoint_pid = None;
        }
        self.tick().await;
        Ok(())
    }

    fn save_settings(&self, settings: &CoreSettings) {
        if let Err(e) = self
            .ctx
            .with_db(|conn| db::set_setting(conn, SETTINGS_KEY, settings))
        {
            tracing::error!(error = %e, "保存内核设置失败");
        }
    }

    fn sysproxy_on(&self, port: u16) -> Result<(), String> {
        self.ctx
            .platform()
            .system_proxy(&self.ctx, SysProxyOp::On { port })
            .map_err(|e| format!("开启系统代理失败：{e}"))
    }

    fn sysproxy_off(&self, port: u16) -> Result<(), String> {
        self.ctx
            .platform()
            .system_proxy(&self.ctx, SysProxyOp::Off { port })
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
        let handle = runtime().spawn(async move {
            loop {
                let ep = me.inner.lock().await.endpoint.clone();
                if let Some(ep) = ep {
                    let ctx = Arc::clone(&me.ctx);
                    if let Err(e) = api::stream_logs(&ep, level, |entry| {
                        ctx.emit("core-log", &entry);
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

    /// 状态有变化（或 force）时推送事件、通知托盘。托盘勾选项被点击时原生控件会先自己翻转，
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
            self.ctx.emit("core-status", &status);
        }
        if changed || force {
            self.status_tx.send_replace(status);
        }
    }

    /// 探测当前最优在线物理出站网卡，放到阻塞线程池避免占用 async 工作线程。
    async fn detect_outbound_interface(&self, tun_active: bool) -> Option<String> {
        if !tun_active {
            return None;
        }
        let platform = Arc::clone(self.ctx.platform());
        runtime()
            .spawn_blocking(move || platform.detect_outbound_interface(compiler::TUN_DEVICE))
            .await
            .ok()
            .flatten()
    }
}

/// 试连、试绑是阻塞调用（最多约 200ms），放到阻塞线程池，不占 async 工作线程。
async fn port_available(port: u16, allow_lan: bool) -> bool {
    runtime()
        .spawn_blocking(move || config::port_available(port, allow_lan))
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

fn status_of(inner: &Inner, backend: Backend) -> CoreStatus {
    CoreStatus {
        backend,
        core: CoreView::from(&inner.core),
        settings: inner.settings.clone(),
        tun_available: backend == Backend::Service,
        error: inner.error.clone(),
    }
}
