//! Android 的内核托管：Kotlin 交过来 TUN fd，App 自己拉起并监管 mihomo 子进程（父任务 design §4）。
//!
//! 状态只在一个 `Mutex` 里：当前 TUN fd、内核子进程、控制口 + secret、mixed-port 凭据、退避状态。
//! `CoreManager` 的方法调用是串行的；JNI 回调（`nativeOnTun` / `nativeOnTunClosed`）只改状态、
//! 把停内核这类耗时操作投到 tokio 上，不在 Kotlin 主线程上等。

use std::os::fd::{AsRawFd, OwnedFd};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use futures_util::future::BoxFuture;
use serde_json::Value;
use svc_proto::CoreState;
use svc_proto::backoff::{Backoff, Decision};
use svc_proto::sanitize::{Policy, sanitize};
use tokio::sync::oneshot;

use fluxgate_core::core::Backend;
use fluxgate_core::core::api::Endpoint;
use fluxgate_core::error::AppResult;
use fluxgate_core::{ConnOwnerQuery, Core, Platform, SysProxyOp, runtime};

use super::kernel;
use super::owners::OwnerCache;

/// 停内核时最多等它自己收尾多久，到点就 SIGKILL（与桌面服务一致）。
const STOP_TIMEOUT: Duration = Duration::from_secs(5);
const KERNEL_BIN: &str = "libmihomo.so";

struct KernelHandle {
    pid: u32,
    /// 通知监管任务主动停止（SIGTERM → 等 2 秒 → SIGKILL）
    kill: Option<oneshot::Sender<()>>,
    /// 监管任务退出后通知 `stop_kernel`，避免新旧内核同时抢端口
    exited: Option<oneshot::Receiver<()>>,
}

struct Inner {
    tun_fd: Option<OwnedFd>,
    kernel: Option<KernelHandle>,
    endpoint: Option<Endpoint>,
    /// 归属反查用的本机 DNS 端口（design §6），和控制口一起每次启动换一个；
    /// 内核把 `dns.listen` 开在这里，应用向它问 host 的 A 记录才能拿到假 IP
    dns_port: Option<u16>,
    /// mixed-port 的 `(user, pass)`；`allow-lan` 打开时为 None，和桌面一样不设鉴权
    proxy_auth: Option<(String, String)>,
    state: CoreState,
    backoff: Backoff,
    /// 每次主动启动 / 停止 / 换 fd 都递增；监管任务发现代数变了就不再拉起内核
    generation: u64,
}

pub struct AndroidPlatform {
    data_dir: PathBuf,
    lib_dir: PathBuf,
    inner: Arc<Mutex<Inner>>,
    /// 拉起内核串行化：`CoreManager` 的 tick 和「运行中换 fd」都会调 `start`，两个内核同时抢一个
    /// mixed-port 时后起的那个会直接挂掉
    start_lock: tokio::sync::Mutex<()>,
    /// 连接 → 应用名（V5），桌面不需要但 trait 方法是共用的
    owners: OwnerCache,
}

fn lock(inner: &Arc<Mutex<Inner>>) -> MutexGuard<'_, Inner> {
    // 锁中毒说明之前某个线程 panic 了；这里没有跨 await 持锁，状态本身仍然可用
    inner.lock().unwrap_or_else(|p| p.into_inner())
}

impl AndroidPlatform {
    pub fn new(data_dir: PathBuf, lib_dir: PathBuf) -> Self {
        Self {
            data_dir,
            lib_dir,
            inner: Arc::new(Mutex::new(Inner {
                tun_fd: None,
                kernel: None,
                endpoint: None,
                dns_port: None,
                proxy_auth: None,
                state: CoreState::Stopped,
                backoff: Backoff::default(),
                generation: 0,
            })),
            start_lock: tokio::sync::Mutex::new(()),
            owners: OwnerCache::default(),
        }
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        lock(&self.inner)
    }

    /// Kotlin `detachFd()` 之后交过来。只改状态立即返回。
    ///
    /// 已经有 fd 时是「运行中改分应用名单」（V12）：旧内核交给后台停掉，再用新 fd 立刻拉起。
    /// 不能热切换——子进程的 fd 表在 exec 时就固定了，换 fd 后旧内核读的是一个被系统重置的接口，
    /// 流量会被黑洞；也不能等下一轮 tick，新接口从生效那一刻起就必须有人读。
    pub fn on_tun(self: &Arc<Self>, raw_fd: i32) {
        let fd = kernel::adopt_fd(raw_fd);
        let received = Instant::now();
        let (old_fd, old_kernel) = {
            let mut state = self.lock();
            let old = state.tun_fd.replace(fd);
            state.backoff.reset();
            if old.is_none() {
                (None, None)
            } else {
                // 旧的 TUN 接口已经被系统重置：代数先递增，监管任务就不会再按旧 fd 自动拉起。
                // 状态标成「重启中」而不是 Stopped：CoreManager 的 tick 看到 Stopped 会自己去拉起内核，
                // 赶在旧内核放开 mixed-port 之前起来的新内核就绑不上端口
                state.generation += 1;
                // attempt 按约定从 1 开始（svc-proto）；delay 为 0：不等退避，旧内核一退就拉
                state.state = CoreState::Restarting {
                    attempt: 1,
                    delay_ms: 0,
                };
                state.endpoint = None;
                // 新内核会重新挑 DNS 端口，旧内核分配的假 IP 随之作废（归属缓存按端口识别）
                state.dns_port = None;
                (old, state.kernel.take())
            }
        };
        if old_fd.is_none() {
            tracing::info!(fd = raw_fd, "收到 TUN fd");
            return;
        }
        tracing::warn!("TUN fd 已更换，先停旧内核再用新 fd 拉起");
        let platform = Arc::clone(self);
        runtime().spawn(async move {
            platform.reestablish(old_fd, old_kernel, received).await;
        });
    }

    /// 运行中换 fd：停旧内核（等它真的退出）→ 关旧 fd → 立刻用新 fd 拉起，不经过退避、不等下一轮 tick。
    /// mixed-port 是固定端口，旧内核还没放手时新内核绑不上（V12 实测重启合计 114–162ms）。
    async fn reestablish(
        &self,
        old_fd: Option<OwnedFd>,
        old_kernel: Option<KernelHandle>,
        received: Instant,
    ) {
        self.stop_kernel_handle(old_kernel).await;
        let stopped = received.elapsed();
        // 旧接口已经被重置，它的 fd 留着没有意义
        drop(old_fd);
        match self.start().await {
            Ok(()) => tracing::info!(
                waited_for_old_ms = u64::try_from(stopped.as_millis()).unwrap_or(u64::MAX),
                new_kernel_ms = u64::try_from(received.elapsed().as_millis()).unwrap_or(u64::MAX),
                "换 TUN fd 后已用新 fd 拉起内核"
            ),
            Err(e) => {
                tracing::error!(error = %e, "换 TUN fd 后拉起内核失败");
                // 不能停在「重启中」：没有人会再来拉起它，界面要能看到原因并让用户手动重启
                self.lock().state = CoreState::Faulted { reason: e };
            }
        }
    }

    /// VPN 是否连着（有 TUN fd）。分应用设置在运行中修改时要重建 TUN。
    pub fn is_connected(&self) -> bool {
        self.lock().tun_fd.is_some()
    }

    /// Kotlin `onRevoke` / `onDestroy`。不能阻塞主线程：投到 tokio 上停内核、关 fd。
    pub fn on_tun_closed(self: &Arc<Self>) {
        let platform = Arc::clone(self);
        runtime().spawn(async move {
            platform.shutdown().await;
        });
    }

    /// 断开 VPN：先丢掉 fd（`backend()` 立刻变成 `Unavailable`，`CoreManager` 不会趁机再拉起内核），
    /// 再停内核。命令 `vpn_disconnect` 会等它完成，然后才通知 Kotlin 停服务。
    pub async fn shutdown(&self) {
        let had_fd = self.lock().tun_fd.take().is_some();
        self.stop_kernel().await;
        if had_fd {
            tracing::info!("VPN 已断开，内核已停止");
        }
    }

    async fn stop_kernel(&self) {
        let kernel = {
            let mut state = self.lock();
            state.generation += 1;
            state.state = CoreState::Stopped;
            state.endpoint = None;
            state.dns_port = None;
            state.kernel.take()
        };
        self.stop_kernel_handle(kernel).await;
    }

    /// 停一个已经取出来的内核句柄，等它真的退出。换 fd 的流程自己取句柄，不能再走 `stop_kernel`。
    async fn stop_kernel_handle(&self, kernel: Option<KernelHandle>) {
        let Some(mut kernel) = kernel else {
            return;
        };
        if let Some(kill) = kernel.kill.take() {
            let _ = kill.send(());
        }
        if let Some(exited) = kernel.exited.take()
            && tokio::time::timeout(STOP_TIMEOUT, exited).await.is_err()
        {
            // 监管任务自己会 SIGKILL；这里只是不无限等
            tracing::warn!(pid = kernel.pid, "等待内核退出超时");
        }
    }

    /// 启动内核：每次启动重新生成控制口和 mixed-port 凭据，用最近一次下发的原文重新净化。
    /// 不能直接复用上次的 `config.yaml`，否则端点 / 凭据会和 `endpoint()` 返回的对不上。
    async fn start(&self) -> Result<(), String> {
        // 与「运行中换 fd」互斥：两次 start 同时跑会各起一个内核抢同一个 mixed-port
        let _guard = self.start_lock.lock().await;
        if self.lock().kernel.is_some() {
            return Ok(());
        }
        let source_path = kernel::source_path(&self.data_dir);
        let source = std::fs::read_to_string(&source_path)
            .map_err(|_| svc_proto::NO_CONFIG_ERROR.to_owned())?;
        let (port, secret) = kernel::new_endpoint()?;
        let dns_port = kernel::new_dns_port()?;
        // 归属反查要连这个端口，真机排障时要看得到它（随内核重启变化）
        tracing::info!(dns_port, "归属反查用的 DNS 监听端口");
        let endpoint = Endpoint { port, secret };
        let auth = self.new_auth(&source)?;
        let sanitized = sanitize(
            &source,
            &Policy {
                controller_port: endpoint.port,
                secret: endpoint.secret.clone(),
                force_tun_off: false,
                proxy_auth: policy_auth(&auth),
                // 归属反查要问内核的 DNS：内核把 A 记录回成应用当时连的假 IP（design §6）
                dns_listen: Some(dns_port),
            },
        )
        .map_err(|e| e.to_string())?;
        kernel::write_atomic(&kernel::config_path(&self.data_dir), &sanitized)
            .map_err(|e| format!("写入配置失败：{e}"))?;

        let (fd, generation) = {
            let mut state = self.lock();
            let fd = state
                .tun_fd
                .as_ref()
                .ok_or_else(|| "VPN 未连接".to_owned())?
                .try_clone()
                .map_err(|e| format!("复制 TUN fd 失败：{e}"))?;
            state.backoff.reset();
            state.generation += 1;
            state.endpoint = Some(endpoint.clone());
            state.dns_port = Some(dns_port);
            (fd, state.generation)
        };
        spawn_and_register(
            Arc::clone(&self.inner),
            &self.lib_dir,
            &self.data_dir,
            &fd,
            generation,
            &endpoint,
            auth,
        )
    }

    /// mixed-port 凭据：`allow-lan` 打开时和桌面一样不设鉴权（用户主动分享），关时随机生成。
    fn new_auth(&self, source: &str) -> Result<Option<(String, String)>, String> {
        if allow_lan(source) {
            return Ok(None);
        }
        kernel::new_mixed_credentials().map(Some)
    }

    async fn apply_config_inner(&self, yaml: &str) -> Result<(), String> {
        let (endpoint, dns_port, auth) = {
            let mut state = self.lock();
            // allow-lan 开着时和桌面一样不设凭据；关着时沿用本次会话的凭据（启动时生成）
            let auth = if allow_lan(yaml) {
                None
            } else {
                match state.proxy_auth.clone() {
                    Some(auth) => Some(auth),
                    None => Some(kernel::new_mixed_credentials()?),
                }
            };
            state.proxy_auth = auth.clone();
            let endpoint = match state.endpoint.clone() {
                Some(endpoint) => endpoint,
                None => {
                    // 内核还没起过：这里只是给净化一个占位端点，`start` 会生成真正的并重新净化
                    let (port, secret) = kernel::new_endpoint()?;
                    let endpoint = Endpoint { port, secret };
                    state.endpoint = Some(endpoint.clone());
                    endpoint
                }
            };
            // 内核在跑时必须沿用当前的 DNS 端口：热重载的新配置丢了 `dns.listen`，
            // 归属反查就再也问不到假 IP 了
            let dns_port = match state.dns_port {
                Some(port) => port,
                None => {
                    let port = kernel::new_dns_port()?;
                    state.dns_port = Some(port);
                    port
                }
            };
            (endpoint, dns_port, auth)
        };
        let sanitized = sanitize(
            yaml,
            &Policy {
                controller_port: endpoint.port,
                secret: endpoint.secret.clone(),
                force_tun_off: false,
                proxy_auth: policy_auth(&auth),
                dns_listen: Some(dns_port),
            },
        )
        .map_err(|e| e.to_string())?;
        // 原文要留着：内核下次启动会换控制口和凭据，得按新值重新净化
        kernel::write_atomic(&kernel::source_path(&self.data_dir), yaml)
            .map_err(|e| format!("保存配置失败：{e}"))?;
        kernel::write_atomic(&kernel::config_path(&self.data_dir), &sanitized)
            .map_err(|e| format!("写入配置失败：{e}"))?;
        // 内核没在跑：配置只落盘，等 `start` 用它拉起
        if self.lock().kernel.is_none() {
            return Ok(());
        }
        let client = reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(20))
            .build()
            .map_err(|e| format!("无法创建 HTTP 客户端：{e}"))?;
        // 与桌面服务一致：把磁盘上的配置路径交给内核，让它重新读
        let body = serde_json::json!({ "path": kernel::config_path(&self.data_dir) });
        let resp = client
            .put(format!(
                "http://127.0.0.1:{}/configs?force=true",
                endpoint.port
            ))
            .bearer_auth(&endpoint.secret)
            .json(&body)
            .send()
            .await
            .map_err(|e| format!("内核热重载失败：{e}"))?;
        if resp.status().is_success() {
            Ok(())
        } else {
            let status = resp.status();
            let text = resp.text().await.unwrap_or_default();
            Err(format!("内核拒绝了新配置：HTTP {status}：{text}"))
        }
    }
}

/// 净化策略里写的是 `user:pass`，而平台状态和订阅拉取那边用二元组。
fn policy_auth(auth: &Option<(String, String)>) -> Option<String> {
    auth.as_ref().map(|(user, pass)| format!("{user}:{pass}"))
}

/// 配置原文是编译器输出的 JSON；容错地读一次 `allow-lan`，取不到时按「不开局域网」处理（更安全）。
fn allow_lan(source: &str) -> bool {
    serde_json::from_str::<Value>(source)
        .ok()
        .and_then(|v| v.get("allow-lan").and_then(Value::as_bool))
        .unwrap_or(false)
}

/// 拉起子进程并登记状态；启动期间 VPN 被断开时不能留下一个没人管的孤儿内核。
fn spawn_and_register(
    inner: Arc<Mutex<Inner>>,
    lib_dir: &Path,
    data_dir: &Path,
    fd: &OwnedFd,
    generation: u64,
    endpoint: &Endpoint,
    auth: Option<(String, String)>,
) -> Result<(), String> {
    let home = kernel::core_dir(data_dir);
    std::fs::create_dir_all(&home).map_err(|e| format!("创建内核目录失败：{e}"))?;
    let bin = lib_dir.join(KERNEL_BIN);
    if !bin.is_file() {
        return Err(format!("内核文件缺失：{}", bin.display()));
    }
    let log = kernel::log_path(data_dir);
    let mut child = kernel::spawn(
        &bin,
        &home,
        &kernel::config_path(data_dir),
        fd.as_raw_fd(),
        &log,
    )
    .map_err(|e| format!("无法启动内核：{e}"))?;
    let pid = child.id().unwrap_or(0);
    tracing::info!(pid, port = endpoint.port, "内核已启动");

    let (kill_tx, kill_rx) = oneshot::channel();
    let (exited_tx, exited_rx) = oneshot::channel();
    {
        let mut state = lock(&inner);
        if state.generation != generation {
            drop(state);
            let _ = child.start_kill();
            // 同步函数里不能 await：交给后台任务回收，调用方只关心这次启动已放弃
            runtime().spawn(async move {
                let _ = child.wait().await;
            });
            return Err("VPN 连接已变化，已放弃这次内核启动".into());
        }
        state.kernel = Some(KernelHandle {
            pid,
            kill: Some(kill_tx),
            exited: Some(exited_rx),
        });
        state.endpoint = Some(endpoint.clone());
        state.proxy_auth = auth;
        state.state = CoreState::Running { pid };
    }
    runtime().spawn(supervise(
        inner,
        lib_dir.to_path_buf(),
        data_dir.to_path_buf(),
        generation,
        Instant::now(),
        child,
        kill_rx,
        exited_tx,
    ));
    Ok(())
}

/// 等内核退出：主动停止时不计入退避；异常退出按 `Backoff` 决定等多久重启（与桌面服务同一套参数）。
#[allow(clippy::too_many_arguments)]
async fn supervise(
    inner: Arc<Mutex<Inner>>,
    lib_dir: PathBuf,
    data_dir: PathBuf,
    generation: u64,
    started: Instant,
    mut child: tokio::process::Child,
    kill_rx: oneshot::Receiver<()>,
    exited_tx: oneshot::Sender<()>,
) {
    let pid = child.id().unwrap_or(0);
    let crashed = tokio::select! {
        status = child.wait() => {
            if let Ok(status) = status {
                tracing::warn!(pid, %status, "内核退出");
            }
            true
        }
        _ = kill_rx => {
            kernel::terminate(pid);
            match tokio::time::timeout(Duration::from_secs(2), child.wait()).await {
                Ok(_) => tracing::info!(pid, "内核已停止"),
                Err(_) => {
                    // 收尾超时：强杀，再等一次回收
                    kernel::kill(pid);
                    let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
                }
            }
            false
        }
    };
    let _ = exited_tx.send(());
    if crashed {
        restart_after_crash(inner, lib_dir, data_dir, generation, started).await;
    }
}

async fn restart_after_crash(
    inner: Arc<Mutex<Inner>>,
    lib_dir: PathBuf,
    data_dir: PathBuf,
    generation: u64,
    started: Instant,
) {
    let uptime = started.elapsed();
    let (delay, attempt, fd, endpoint, auth) = {
        let mut state = lock(&inner);
        // 代数变了说明期间有人主动停过或重新启动过：`state.kernel` 可能已经是新内核，不能清掉
        if state.generation != generation {
            return;
        }
        state.kernel = None;
        match state.backoff.on_failure(Instant::now(), uptime) {
            Decision::GiveUp { failures } => {
                let reason = format!(
                    "内核 {} 秒内连续退出 {failures} 次，已停止自动拉起",
                    svc_proto::backoff::WINDOW.as_secs()
                );
                tracing::error!(%reason);
                state.state = CoreState::Faulted {
                    reason: reason.clone(),
                };
                state.endpoint = None;
                return;
            }
            Decision::Retry { attempt, delay } => {
                state.state = CoreState::Restarting {
                    attempt,
                    delay_ms: u64::try_from(delay.as_millis()).unwrap_or(u64::MAX),
                };
                let fd = state.tun_fd.as_ref().and_then(|fd| fd.try_clone().ok());
                (
                    delay,
                    attempt,
                    fd,
                    state.endpoint.clone(),
                    state.proxy_auth.clone(),
                )
            }
        }
    };
    // 走到这里 generation 没变，fd 一定还在（断开 VPN 会先递增代数）
    let (Some(fd), Some(endpoint)) = (fd, endpoint) else {
        tracing::warn!("TUN 已关闭，不再拉起内核");
        return;
    };
    tokio::time::sleep(delay).await;
    if lock(&inner).generation != generation {
        return;
    }
    tracing::info!(attempt, "自动拉起内核");
    if let Err(e) = spawn_and_register(
        Arc::clone(&inner),
        &lib_dir,
        &data_dir,
        &fd,
        generation,
        &endpoint,
        auth,
    ) {
        tracing::error!(error = %e, "内核自动拉起失败");
        let mut state = lock(&inner);
        state.kernel = None;
        state.state = CoreState::Faulted { reason: e };
    }
}

impl Platform for AndroidPlatform {
    fn backend(&self) -> Backend {
        if self.lock().tun_fd.is_some() {
            Backend::Service
        } else {
            Backend::Unavailable
        }
    }

    fn ensure_connected(&self) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            if self.lock().tun_fd.is_some() {
                Ok(())
            } else {
                Err("VPN 未连接".to_owned())
            }
        })
    }

    fn ping(&self) -> BoxFuture<'_, Result<CoreState, String>> {
        Box::pin(async move { Ok(self.lock().state.clone()) })
    }

    fn endpoint(&self) -> BoxFuture<'_, Result<Endpoint, String>> {
        Box::pin(async move {
            let state = self.lock();
            if state.kernel.is_none() {
                return Err("内核未运行".to_owned());
            }
            state
                .endpoint
                .clone()
                .ok_or_else(|| "内核未运行".to_owned())
        })
    }

    fn apply_config(&self, yaml: String) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move { self.apply_config_inner(&yaml).await })
    }

    fn start_core(&self) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move { self.start().await })
    }

    fn restart_core(&self) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            self.stop_kernel().await;
            self.start().await
        })
    }

    /// Android 没有系统代理，和 design §4 的最终实现一致。
    fn system_proxy(&self, _core: &Core, _op: SysProxyOp) -> AppResult<()> {
        Ok(())
    }

    /// 出站网卡由系统默认路由决定，内核配置里也不写 `interface-name`。
    fn detect_outbound_interface(&self, _tun_device: &str) -> Option<String> {
        None
    }

    fn proxy_auth(&self) -> Option<(String, String)> {
        self.lock().proxy_auth.clone()
    }

    fn resolve_owners(&self, conns: &[ConnOwnerQuery]) -> Vec<Option<String>> {
        // 内核没在跑时没有 DNS 端口，fake-ip 连接只能按未知处理；锁只取一次，不跨 JNI / DNS 查询
        let dns_port = self.lock().dns_port;
        self.owners.resolve(conns, dns_port)
    }
}
