//! 组网：设置、连接状态和唤醒。配置怎么注入见 `compiler/mesh.rs`。
//!
//! 内核的 EasyTier 节点是懒启动的，没人用就不连，也没有查询状态的接口。所以这里做两件事：
//! 内核启动、重载、亮屏、换网之后主动碰它一下；订阅内核日志，从组网事件判断连没连上。

mod devices;
mod track;

use std::collections::VecDeque;
use std::fmt;
use std::net::Ipv4Addr;
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tokio::sync::{mpsc, watch};
use tokio::task::JoinHandle;
use tokio::time::Instant;

use crate::compiler::MeshPlan;
use crate::core::api::{self, Endpoint, LogLevel};
use crate::db;
use crate::error::{AppError, AppResult};
use crate::{Core, runtime};

use track::Tracker;

pub(crate) use devices::known as known_devices;

pub(crate) const SETTINGS_KEY: &str = "mesh.settings";
const STATUS_EVENT: &str = "mesh-status";
/// 新设置下发要多久：防抖 300ms 加一次热重载。超过还没生效就自己再下发一次
const APPLY_WAIT: Duration = Duration::from_secs(3);
/// 没连上时多久碰一次，逐次变长。节点自己也在重试，这里只兜底「节点没在跑」
const RETRY_SECS: &[u64] = &[5, 10, 20, 40, 80, 160, 300];
const CHECK_CONNECTED: Duration = Duration::from_secs(300);
/// 碰过之后这么久一条组网日志都没有：节点早就在跑，之前的事件已经错过了
const SILENT: Duration = Duration::from_secs(6);
/// 亮屏、换网之后这段时间里断开的，立即重建，不等节点自己最长 60 秒的重试间隔
const URGENT: Duration = Duration::from_secs(30);
/// 重建要重新下发配置，两次之间至少隔这么久
const REBUILD_GAP: Duration = Duration::from_secs(60);
const GUARD_PORTS: std::ops::Range<u16> = 20000..60000;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MeshSettings {
    pub enabled: bool,
    /// `tcp://主机:端口`
    pub server: String,
    pub network_name: String,
    pub network_secret: String,
    /// 本机在组网里的地址，带前缀长度，如 `100.100.77.3/24`。每台设备不同，不随配置导入
    pub virtual_ip: String,
    /// 允许组网里的其他设备访问本机
    pub allow_access: bool,
}

impl MeshSettings {
    /// 规整并校验。关着时允许没填完，填了的仍要合法。
    pub fn normalized(&self) -> AppResult<Self> {
        let trimmed = |s: &str| s.trim().to_owned();
        let mut out = Self {
            enabled: self.enabled,
            server: trimmed(&self.server),
            network_name: trimmed(&self.network_name),
            network_secret: trimmed(&self.network_secret),
            virtual_ip: trimmed(&self.virtual_ip),
            allow_access: self.allow_access,
        };
        let invalid = |message: &str| AppError::Core(message.to_owned());
        if out.enabled {
            for (value, label) in [
                (&out.server, "服务器地址"),
                (&out.network_name, "网络名"),
                (&out.network_secret, "网络密钥"),
                (&out.virtual_ip, "本机虚拟 IP"),
            ] {
                if value.is_empty() {
                    return Err(invalid(&format!("请填写{label}")));
                }
            }
        }
        if !out.server.is_empty() {
            out.server = normalize_server(&out.server).map_err(AppError::Core)?;
        }
        if !out.virtual_ip.is_empty() {
            if !out.virtual_ip.contains('/') {
                out.virtual_ip.push_str("/24");
            }
            Subnet::parse(&out.virtual_ip).map_err(AppError::Core)?;
        }
        Ok(out)
    }
}

/// 只收 TCP：限制访问时节点的流量要经过本机的 socks 监听，UDP 打洞和 `udp://` 都用不了（第 1 步实测）。
fn normalize_server(raw: &str) -> Result<String, String> {
    const HINT: &str = "服务器地址要写成 tcp://主机:端口";
    let rest = raw.strip_prefix("tcp://").ok_or(HINT)?;
    let rest = rest.trim_end_matches('/');
    // 交给 URL 解析器认主机和端口；http 只是借它的规则，tcp 不是它认识的协议，主机名不会被检查
    let url = reqwest::Url::parse(&format!("http://{rest}")).map_err(|_| HINT)?;
    let plain = url.username().is_empty()
        && url.password().is_none()
        && url.path() == "/"
        && url.query().is_none()
        && url.fragment().is_none();
    let port = rest
        .rsplit_once(':')
        .and_then(|(_, port)| port.parse::<u16>().ok())
        .filter(|port| *port != 0);
    match (plain, url.host_str(), port) {
        (true, Some(host), Some(port)) => Ok(format!("tcp://{host}:{port}")),
        _ => Err(HINT.into()),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Subnet {
    pub(crate) addr: Ipv4Addr,
    pub(crate) prefix: u8,
}

impl Subnet {
    /// 解析并检查本机虚拟 IP。
    pub fn parse(raw: &str) -> Result<Self, String> {
        let subnet = Self::parse_any(raw).ok_or("虚拟 IP 要写成 100.100.77.3 这样的地址")?;
        let (addr, prefix) = (subnet.addr, subnet.prefix);
        if !(16..=30).contains(&prefix) {
            return Err("虚拟 IP 的前缀长度要在 16 到 30 之间".into());
        }
        // 公网地址段会把正常网站的流量引进组网
        let shared = addr.octets()[0] == 100 && (64..128).contains(&addr.octets()[1]);
        if !addr.is_private() && !shared {
            return Err("虚拟 IP 要用私有地址或共享地址，如 100.100.77.3".into());
        }
        let last = u32::from(subnet.network()) | (u32::MAX >> prefix);
        if addr == subnet.network() || u32::from(addr) == last {
            return Err("虚拟 IP 不能是网段的第一个或最后一个地址".into());
        }
        Ok(subnet)
    }

    pub(crate) fn parse_any(raw: &str) -> Option<Self> {
        let (addr, prefix) = raw.split_once('/')?;
        let prefix = prefix.parse().ok().filter(|p| *p <= 32)?;
        Some(Self {
            addr: addr.parse().ok()?,
            prefix,
        })
    }

    pub(crate) fn network(&self) -> Ipv4Addr {
        let mask = u32::MAX.checked_shl(32 - u32::from(self.prefix));
        Ipv4Addr::from(u32::from(self.addr) & mask.unwrap_or(0))
    }

    pub(crate) fn contains(&self, ip: Ipv4Addr) -> bool {
        self.overlaps(&Self {
            addr: ip,
            prefix: 32,
        })
    }

    pub(crate) fn overlaps(&self, other: &Self) -> bool {
        let prefix = self.prefix.min(other.prefix);
        let head = |s: &Self| Self { prefix, ..*s }.network();
        head(self) == head(other)
    }
}

/// 写成网段（主机位清零），用在规则里。
impl fmt::Display for Subnet {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}/{}", self.network(), self.prefix)
    }
}

/// 限制访问用的本机监听的端口和凭据，每次启动内核重新生成。
#[derive(Clone)]
pub struct Guard {
    pub port: u16,
    pub username: String,
    pub password: String,
}

impl Guard {
    pub fn generate() -> Result<Self, String> {
        let mut bytes = [0u8; 24];
        let fill = |b: &mut [u8]| getrandom::fill(b).map_err(|e| format!("生成随机数失败：{e}"));
        fill(&mut bytes)?;
        let hex = |b: &[u8]| b.iter().map(|b| format!("{b:02x}")).collect::<String>();
        let (username, password) = (hex(&bytes[..8]), hex(&bytes[8..]));
        for _ in 0..64 {
            let mut b = [0u8; 2];
            fill(&mut b)?;
            let port =
                GUARD_PORTS.start + u16::from_le_bytes(b) % (GUARD_PORTS.end - GUARD_PORTS.start);
            // 这个监听 TCP 和 UDP 都要用
            if std::net::TcpListener::bind(("127.0.0.1", port)).is_ok()
                && std::net::UdpSocket::bind(("127.0.0.1", port)).is_ok()
            {
                return Ok(Self {
                    port,
                    username,
                    password,
                });
            }
        }
        Err("找不到空闲的本机端口".into())
    }
}

/// 最近一次下发成功的组网配置。`generation` 在每次下发和启动内核后递增：节点都被重建了，要重新唤醒。
#[derive(Debug, Clone, Default)]
pub struct Applied {
    pub generation: u64,
    /// 什么时候开始下发的。这之前的组网日志属于已经被换掉的旧节点
    pub since: Option<Instant>,
    pub settings: Option<MeshSettings>,
    pub plan: Option<Result<MeshPlan, String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum MeshStatus {
    Disabled,
    /// 组网开着，但内核没在运行（Android 上是 VPN 没连）
    Offline,
    Connecting,
    Connected,
    Failed {
        reason: String,
    },
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MeshView {
    pub settings: MeshSettings,
    pub status: MeshStatus,
}

pub struct MeshManager {
    ctx: Arc<Core>,
    settings: watch::Sender<MeshSettings>,
    status: watch::Sender<MeshStatus>,
    nudge: watch::Sender<u64>,
    screen: watch::Sender<bool>,
}

/// 离开作用域就停掉任务。
struct Task(JoinHandle<()>);

impl Drop for Task {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// 内核日志的订阅。跨会话保持：重载后可能立刻有程序访问组网、节点马上就连上了，重新订阅会漏掉这些事件。
struct Feed {
    ep: Endpoint,
    tx: mpsc::UnboundedSender<(Instant, String)>,
    entries: mpsc::UnboundedReceiver<(Instant, String)>,
    logs: Task,
    verbose: bool,
    /// 最近的组网事件，新会话从里面补上自己开始之前的
    history: VecDeque<(Instant, String)>,
}

const HISTORY: usize = 200;

impl Feed {
    /// 失败原因只在调试级别里；连上之后换成信息级别，省得一直收内核的全部调试日志。
    fn stream(ep: &Endpoint, tx: &mpsc::UnboundedSender<(Instant, String)>, verbose: bool) -> Task {
        let (ep, tx) = (ep.clone(), tx.clone());
        let level = if verbose {
            LogLevel::Debug
        } else {
            LogLevel::Info
        };
        Task(runtime().spawn(async move {
            let result = api::stream_logs(&ep, level, |entry| {
                let _ = tx.send((Instant::now(), entry.message));
            });
            if let Err(e) = result.await {
                tracing::debug!(error = %e, "组网日志连接断开");
            }
        }))
    }

    async fn open(ep: &Endpoint) -> Self {
        let (tx, entries) = mpsc::unbounded_channel();
        let logs = Self::stream(ep, &tx, true);
        // 先等日志连上再碰节点，否则最早的几条事件会漏掉
        tokio::time::sleep(Duration::from_millis(300)).await;
        Self {
            ep: ep.clone(),
            tx,
            entries,
            logs,
            verbose: true,
            history: VecDeque::new(),
        }
    }

    fn set_verbose(&mut self, verbose: bool) {
        self.verbose = verbose;
        // 新旧两条日志重叠一会儿再断开旧的，切换的空当里不会漏事件；重复收到同一条不影响判断
        let old = std::mem::replace(&mut self.logs, Self::stream(&self.ep, &self.tx, verbose));
        runtime().spawn(async move {
            tokio::time::sleep(Duration::from_secs(1)).await;
            drop(old);
        });
    }

    fn remember(&mut self, at: Instant, message: &str) {
        if message.starts_with("[EasyTier]") {
            if self.history.len() == HISTORY {
                self.history.pop_front();
            }
            self.history.push_back((at, message.to_owned()));
        }
    }
}

/// 跨会话要记住的事。一次「会话」是同一个内核、同一份配置下的一段监听。
#[derive(Default)]
struct Memory {
    /// 对这个内核和这份设置已经主动下发过，再不生效就报失败，不反复下发
    pushed: Option<(Endpoint, MeshSettings)>,
    /// 这个内核上已经因为听不到日志重建过
    silent: Option<Endpoint>,
    rebuilt_at: Option<Instant>,
    feed: Option<Feed>,
}

impl MeshManager {
    pub fn new(ctx: Arc<Core>) -> Arc<Self> {
        let settings: MeshSettings = ctx
            .with_db(|conn| db::get_setting(conn, SETTINGS_KEY))
            .ok()
            .flatten()
            .unwrap_or_default();
        Arc::new(Self {
            ctx,
            settings: watch::Sender::new(settings),
            status: watch::Sender::new(MeshStatus::Disabled),
            nudge: watch::Sender::new(0),
            screen: watch::Sender::new(true),
        })
    }

    pub fn settings(&self) -> MeshSettings {
        self.settings.borrow().clone()
    }

    /// Android 据此决定要不要持唤醒锁。
    pub fn subscribe_settings(&self) -> watch::Receiver<MeshSettings> {
        self.settings.subscribe()
    }

    pub fn view(&self) -> MeshView {
        MeshView {
            settings: self.settings(),
            status: self.status.borrow().clone(),
        }
    }

    pub fn save(&self, settings: &MeshSettings) -> AppResult<MeshView> {
        let settings = settings.normalized()?;
        self.ctx
            .with_db(|conn| db::set_setting(conn, SETTINGS_KEY, &settings))?;
        self.use_settings(settings);
        Ok(self.view())
    }

    /// 设置已经落库（保存或导入）之后调用：重新下发配置。
    pub(crate) fn use_settings(&self, settings: MeshSettings) {
        let changed = self.settings.send_if_modified(|current| {
            let changed = *current != settings;
            *current = settings;
            changed
        });
        if changed {
            self.ctx.compiler().schedule();
        }
    }

    /// 亮屏或换了网络：没连上就立即重试。
    pub fn wake(&self) {
        self.nudge.send_modify(|n| *n += 1);
    }

    pub fn set_screen(&self, on: bool) {
        let changed = self.screen.send_if_modified(|current| {
            let changed = *current != on;
            *current = on;
            changed
        });
        if changed && on {
            self.wake();
        }
    }

    fn publish(&self, status: MeshStatus) {
        let changed = self.status.send_if_modified(|current| {
            let changed = *current != status;
            if changed {
                *current = status.clone();
            }
            changed
        });
        if changed {
            match &status {
                MeshStatus::Failed { reason } => tracing::warn!(%reason, "组网没有连上"),
                other => tracing::info!(status = ?other, "组网状态变化"),
            }
            self.ctx.emit(STATUS_EVENT, &status);
        }
    }

    pub fn spawn(self: &Arc<Self>) {
        let me = Arc::clone(self);
        runtime().spawn(async move {
            let core = Arc::clone(me.ctx.core());
            let mut settings_rx = me.settings.subscribe();
            let mut applied_rx = core.subscribe_mesh();
            let mut status_rx = core.subscribe_status();
            let mut memory = Memory::default();
            loop {
                let settings = settings_rx.borrow_and_update().clone();
                let applied = applied_rx.borrow_and_update().clone();
                status_rx.borrow_and_update();
                if !settings.enabled {
                    me.publish(MeshStatus::Disabled);
                    memory.feed = None;
                    if settings_rx.changed().await.is_err() {
                        return;
                    }
                    continue;
                }
                let endpoint = core.endpoint().await;
                let failed = match (endpoint, applied.plan) {
                    (None, _) => {
                        me.publish(MeshStatus::Offline);
                        memory.feed = None;
                        None
                    }
                    (Some(ep), Some(Ok(plan))) if applied.settings.as_ref() == Some(&settings) => {
                        me.session(&ep, &settings, &plan, applied.since, &mut memory)
                            .await;
                        // 日志断开多半是内核正在重启，稍等再看
                        tokio::time::sleep(Duration::from_millis(500)).await;
                        continue;
                    }
                    (Some(_), Some(Err(reason)))
                        if applied.settings.as_ref() == Some(&settings) =>
                    {
                        Some(reason)
                    }
                    // 内核里还不是当前这份设置：刚保存还在下发，或者 App 刚启动、内核是之前就在跑的
                    (Some(ep), _) => {
                        let key = (ep, settings.clone());
                        if memory.pushed.as_ref() == Some(&key) {
                            Some("组网设置没有生效，请先处理配置里的问题".to_owned())
                        } else {
                            me.publish(MeshStatus::Connecting);
                            let wait = tokio::time::timeout(APPLY_WAIT, applied_rx.changed());
                            if wait.await.is_err() {
                                memory.pushed = Some(key);
                                core.reapply().await;
                            }
                            continue;
                        }
                    }
                };
                if let Some(reason) = failed {
                    me.publish(MeshStatus::Failed { reason });
                }
                tokio::select! {
                    _ = settings_rx.changed() => {}
                    _ = applied_rx.changed() => {}
                    _ = status_rx.changed() => {}
                }
            }
        });
    }

    /// 监听一份已经生效的组网配置，直到设置、配置或内核有变化，或日志连接断开。
    async fn session(
        &self,
        ep: &Endpoint,
        settings: &MeshSettings,
        plan: &MeshPlan,
        since: Option<Instant>,
        memory: &mut Memory,
    ) {
        let core = self.ctx.core();
        let mut settings_rx = self.settings.subscribe();
        let mut applied_rx = core.subscribe_mesh();
        let mut status_rx = core.subscribe_status();
        let mut nudge_rx = self.nudge.subscribe();
        let mut screen_rx = self.screen.subscribe();
        if *settings_rx.borrow() != *settings {
            return;
        }

        let Memory {
            silent: silent_before,
            rebuilt_at,
            feed,
            ..
        } = memory;
        if feed
            .as_ref()
            .is_none_or(|feed| feed.ep != *ep || feed.logs.0.is_finished())
        {
            *feed = Some(Feed::open(ep).await);
        }
        let Some(feed) = feed else {
            return;
        };

        let watch = devices::watch(
            Arc::clone(&self.ctx),
            ep.clone(),
            settings.clone(),
            plan.clone(),
        );
        let _devices = Task(runtime().spawn(watch));

        let started = Instant::now();
        let mut tracker = Tracker::new(&plan.node, &settings.server, &settings.network_secret);
        let current = |at: Instant| since.is_none_or(|since| at >= since);
        for (at, message) in &feed.history {
            if current(*at) {
                tracker.on_log(message, *at);
            }
        }
        let mut attempt = 0;
        let mut next_try = started;
        let mut urgent_until = None;
        loop {
            let now = Instant::now();
            let was_connected = tracker.connected();
            tracker.settle(now);
            let connected = tracker.connected();
            self.publish(tracker.status());

            if connected != was_connected || connected == feed.verbose {
                if connected {
                    attempt = 0;
                    next_try = now + CHECK_CONNECTED;
                } else {
                    next_try = now;
                }
                if connected == feed.verbose {
                    feed.set_verbose(!connected);
                }
            }

            let urgent = urgent_until.is_some_and(|until| now < until);
            let rebuildable = rebuilt_at.is_none_or(|at| now - at >= REBUILD_GAP);
            let settled = now - started >= SILENT;
            let silent = !tracker.seen() && silent_before.as_ref() != Some(ep);
            if !connected && settled && ((urgent && rebuildable) || silent) {
                tracing::info!(silent, "重新下发配置以重建组网节点");
                if silent {
                    *silent_before = Some(ep.clone());
                }
                *rebuilt_at = Some(now);
                core.reapply().await;
                return;
            }

            // 熄屏而且不需要被访问时不定时检查，省电；亮屏会重新触发
            let active = *screen_rx.borrow_and_update() || settings.allow_access;
            if active && now >= next_try {
                let wait = RETRY_SECS[attempt.min(RETRY_SECS.len() - 1)];
                next_try = now
                    + if connected {
                        CHECK_CONNECTED
                    } else {
                        Duration::from_secs(wait)
                    };
                attempt += 1;
                if let Some(port) = plan.guard_port
                    && attempt > 1
                    && tokio::net::TcpStream::connect(("127.0.0.1", port))
                        .await
                        .is_err()
                {
                    tracing::warn!("组网的本机监听没有起来，换一个端口");
                    core.renew_mesh_guard().await;
                    return;
                }
                // 测速会让节点启动。测的是本机自己的虚拟 IP，成功失败都无所谓
                let (ep, node) = (ep.clone(), plan.node.clone());
                let host = settings.virtual_ip.split('/').next().unwrap_or_default();
                let url = format!("http://{host}:9/");
                runtime().spawn(async move {
                    if let Ok(client) = api::controller_client() {
                        let _ = api::proxy_delay(&client, &ep, &node, &url, 3000).await;
                    }
                });
            }

            let mut deadline = now + CHECK_CONNECTED;
            if active {
                deadline = deadline.min(next_try);
            }
            if let Some(at) = tracker.settles_at() {
                deadline = deadline.min(at);
            }
            if !settled && !connected {
                deadline = deadline.min(started + SILENT);
            }
            tokio::select! {
                entry = feed.entries.recv() => {
                    if let Some((at, message)) = entry {
                        feed.remember(at, &message);
                        if current(at) {
                            tracker.on_log(&message, at);
                        }
                    }
                }
                () = tokio::time::sleep_until(deadline) => {}
                _ = &mut feed.logs.0 => return,
                _ = settings_rx.changed() => return,
                _ = applied_rx.changed() => return,
                _ = screen_rx.changed() => {}
                _ = nudge_rx.changed() => {
                    let now = Instant::now();
                    urgent_until = Some(now + URGENT);
                    attempt = 0;
                    next_try = now;
                }
                _ = status_rx.changed() => {
                    if core.endpoint().await.as_ref() != Some(ep) {
                        return;
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn full() -> MeshSettings {
        MeshSettings {
            enabled: true,
            server: " tcp://mesh.example:11010/ ".into(),
            network_name: " home ".into(),
            network_secret: "test-secret".into(),
            virtual_ip: "10.144.77.3".into(),
            allow_access: false,
        }
    }

    #[test]
    fn normalizes_server_and_default_prefix() {
        let s = full().normalized().expect("valid");
        assert_eq!(s.server, "tcp://mesh.example:11010");
        assert_eq!(s.network_name, "home");
        assert_eq!(s.virtual_ip, "10.144.77.3/24");
        assert_eq!(
            normalize_server("tcp://[2001:db8::1]:80").as_deref(),
            Ok("tcp://[2001:db8::1]:80")
        );
    }

    #[test]
    fn only_accepts_plain_tcp_servers() {
        for bad in [
            "udp://a:1",
            "a:1",
            "tcp://a",
            "tcp://a:0",
            "tcp://a:70000",
            "tcp://u:p@a:1",
            "tcp://a:1/x",
            "tcp://a:1?x=1",
            "tcp://",
        ] {
            assert!(normalize_server(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn rejects_unusable_virtual_ips() {
        for bad in [
            "8.8.8.8/24",
            "198.18.0.5/24",
            "127.0.0.1/24",
            "10.0.0.0/24",
            "10.0.0.255/24",
            "10.0.0.1/8",
            "10.0.0.1/31",
            "10.0.0/24",
            "fd00::1/64",
        ] {
            assert!(Subnet::parse(bad).is_err(), "{bad}");
        }
        assert!(Subnet::parse("100.100.1.2/24").is_ok());
    }

    #[test]
    fn enabling_requires_every_field_but_drafts_can_be_saved() {
        let mut s = full();
        s.network_secret = "  ".into();
        assert!(s.normalized().is_err());
        s.enabled = false;
        assert!(s.normalized().is_ok());
        assert!(MeshSettings::default().normalized().is_ok());
    }

    #[test]
    fn subnet_math() {
        let net = |s| Subnet::parse_any(s).expect("subnet");
        assert_eq!(net("10.1.2.3/24").to_string(), "10.1.2.0/24");
        assert_eq!(net("10.1.2.3/0").to_string(), "0.0.0.0/0");
        assert!(net("198.18.0.1/16").overlaps(&net("198.18.7.0/24")));
        assert!(!net("10.1.2.0/24").overlaps(&net("10.1.3.0/24")));
    }

    #[test]
    fn guard_is_random_every_time() {
        let (a, b) = (
            Guard::generate().expect("guard"),
            Guard::generate().expect("guard"),
        );
        assert!(GUARD_PORTS.contains(&a.port));
        assert_eq!(a.password.len(), 32);
        assert_ne!(a.password, b.password);
        assert_ne!(a.username, b.username);
    }
}
