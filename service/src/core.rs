//! 内核（mihomo）进程管理：配置落盘、启停、崩溃退避拉起、热重载与回滚。

use std::fs::OpenOptions;
use std::io::{Read, Seek, SeekFrom};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};

use svc_proto::backoff::{Backoff, Decision};
use svc_proto::sanitize::{Policy, sanitize};
use svc_proto::{CoreState, ServiceMode};
use tokio::sync::{Mutex, oneshot};

use crate::layout::Layout;
use crate::win32::KillOnCloseJob;

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
/// mihomo 输出文件超过这个大小就在下次启动时截断，防止无限增长。
const MIHOMO_LOG_MAX_BYTES: u64 = 10 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Endpoint {
    pub port: u16,
    pub secret: String,
}

struct Inner {
    state: CoreState,
    endpoint: Option<Endpoint>,
    backoff: Backoff,
    /// 每次主动启动 / 停止都递增；监控任务发现代数变了就知道退出是主动的，不再拉起
    generation: u64,
    kill: Option<oneshot::Sender<()>>,
    exited: Option<oneshot::Receiver<()>>,
}

pub struct Core {
    layout: Layout,
    job: KillOnCloseJob,
    http: reqwest::Client,
    inner: Mutex<Inner>,
}

impl Core {
    pub fn new(layout: Layout) -> std::io::Result<Arc<Self>> {
        let http = reqwest::Client::builder()
            // 只访问本机内核；环境里的 HTTP(S)_PROXY 不能生效，否则请求会被转给别的代理软件
            .no_proxy()
            .timeout(Duration::from_secs(10))
            .build()
            .map_err(std::io::Error::other)?;
        Ok(Arc::new(Self {
            layout,
            job: KillOnCloseJob::new()?,
            http,
            inner: Mutex::new(Inner {
                state: CoreState::Stopped,
                endpoint: None,
                backoff: Backoff::default(),
                generation: 0,
                kill: None,
                exited: None,
            }),
        }))
    }

    pub fn layout(&self) -> &Layout {
        &self.layout
    }

    pub async fn state(&self) -> CoreState {
        self.inner.lock().await.state.clone()
    }

    pub async fn endpoint(&self) -> Result<Endpoint, String> {
        let inner = self.inner.lock().await;
        match (&inner.state, &inner.endpoint) {
            (CoreState::Running { .. }, Some(ep)) => Ok(ep.clone()),
            _ => Err("内核未运行".into()),
        }
    }

    fn policy(&self, ep: &Endpoint) -> Policy {
        Policy {
            controller_port: ep.port,
            secret: ep.secret.clone(),
            force_tun_off: self.layout.mode == ServiceMode::User,
            // 桌面服务没有 Android 的「本机其他应用连 mixed-port」暴露面，保持原来的无鉴权行为
            proxy_auth: None,
            skip_auth_prefixes: Vec::new(),
            // 也不需要给归属反查用的 DNS 监听：桌面内核自己就填好了连接的 process
            dns_listen: None,
        }
    }

    /// 下发配置：先净化（不合规直接拒绝，不落盘），再落盘；内核在运行就热重载，失败回滚到上一份。
    pub async fn apply_config(&self, yaml: String) -> Result<(), String> {
        let inner = self.inner.lock().await;
        let running = matches!(inner.state, CoreState::Running { .. });
        // 未运行时用临时端点做一次校验，真正的端点在启动时生成
        let ep = match (&inner.endpoint, running) {
            (Some(ep), true) => ep.clone(),
            _ => new_endpoint()?,
        };
        let sanitized = sanitize(&yaml, &self.policy(&ep)).map_err(|e| e.to_string())?;

        let config_path = self.layout.config_path();
        let save_source = || {
            std::fs::write(self.layout.source_path(), &yaml)
                .map_err(|e| format!("保存配置失败：{e}"))
        };
        if !running {
            std::fs::write(&config_path, sanitized).map_err(|e| format!("写入配置失败：{e}"))?;
            return save_source();
        }

        let previous = std::fs::read(&config_path).ok();
        std::fs::write(&config_path, sanitized).map_err(|e| format!("写入配置失败：{e}"))?;
        if let Err(e) = self.reload(&ep).await {
            // 内核内存里仍是旧配置，把磁盘上的文件也还原，保证下次重启与当前运行状态一致。
            // 原始配置（source）此时还没被覆盖，下次 start_core 用的仍是上一份可用配置
            if let Some(prev) = previous {
                let _ = std::fs::write(&config_path, prev);
            }
            tracing::warn!(error = %e, "热重载失败，已回滚配置文件");
            return Err(format!("内核拒绝了新配置：{e}"));
        }
        tracing::info!("配置已热重载");
        save_source()
    }

    async fn reload(&self, ep: &Endpoint) -> Result<(), String> {
        // V2：mihomo 文档没写请求体。源码里 path 为空时重新读取启动时 -f 指定的文件；这里显式给出绝对路径
        let body = serde_json::json!({ "path": self.layout.config_path() });
        let resp = self
            .http
            .put(format!("http://127.0.0.1:{}/configs?force=true", ep.port))
            .bearer_auth(&ep.secret)
            .json(&body)
            .send()
            .await
            .map_err(|e| e.to_string())?;
        if resp.status().is_success() {
            Ok(())
        } else {
            let status = resp.status();
            let text = resp.text().await.unwrap_or_default();
            Err(format!("HTTP {status}：{text}"))
        }
    }

    pub async fn start(self: &Arc<Self>) -> Result<(), String> {
        let mut inner = self.inner.lock().await;
        if matches!(
            inner.state,
            CoreState::Running { .. } | CoreState::Restarting { .. }
        ) {
            return Ok(());
        }
        let source = std::fs::read_to_string(self.layout.source_path())
            .map_err(|_| format!("{}，无法启动内核", svc_proto::NO_CONFIG_ERROR))?;
        let ep = new_endpoint()?;
        let sanitized = sanitize(&source, &self.policy(&ep)).map_err(|e| e.to_string())?;
        std::fs::write(self.layout.config_path(), sanitized)
            .map_err(|e| format!("写入配置失败：{e}"))?;

        inner.backoff.reset();
        inner.generation += 1;
        inner.endpoint = Some(ep);
        let generation = inner.generation;
        self.spawn_locked(&mut inner, generation)
    }

    pub async fn stop(&self) {
        let exited = {
            let mut inner = self.inner.lock().await;
            inner.generation += 1;
            inner.state = CoreState::Stopped;
            inner.endpoint = None;
            if let Some(kill) = inner.kill.take() {
                let _ = kill.send(());
            }
            inner.exited.take()
        };
        // 等监控任务确认进程已退出，避免 restart 时新旧两个内核同时抢端口
        if let Some(exited) = exited {
            let _ = tokio::time::timeout(Duration::from_secs(5), exited).await;
        }
    }

    pub async fn restart(self: &Arc<Self>) -> Result<(), String> {
        self.stop().await;
        self.start().await
    }

    /// 在持锁状态下启动进程并挂上监控任务。失败时直接进入 Faulted。
    fn spawn_locked(self: &Arc<Self>, inner: &mut Inner, generation: u64) -> Result<(), String> {
        let exe = self.layout.mihomo_exe();
        let log_path = self.layout.log_dir().join("mihomo.log");
        let spawned = (|| -> std::io::Result<tokio::process::Child> {
            let log = open_mihomo_log(&log_path)?;
            let mut cmd = tokio::process::Command::new(&exe);
            cmd.arg("-d")
                .arg(&self.layout.home)
                .arg("-f")
                .arg(self.layout.config_path())
                .current_dir(&self.layout.home)
                .stdin(Stdio::null())
                .stdout(log.try_clone()?)
                .stderr(log)
                .creation_flags(CREATE_NO_WINDOW)
                .kill_on_drop(true);
            let child = cmd.spawn()?;
            if let Some(handle) = child.raw_handle() {
                self.job.assign(handle)?;
            }
            Ok(child)
        })();

        let mut child = match spawned {
            Ok(child) => child,
            Err(e) => {
                let reason = format!("无法启动内核 {}：{e}", exe.display());
                tracing::error!(%reason);
                inner.state = CoreState::Faulted {
                    reason: reason.clone(),
                };
                inner.endpoint = None;
                return Err(reason);
            }
        };

        let pid = child.id().unwrap_or(0);
        tracing::info!(pid, "内核已启动");
        inner.state = CoreState::Running { pid };
        let (kill_tx, kill_rx) = oneshot::channel();
        let (exited_tx, exited_rx) = oneshot::channel();
        inner.kill = Some(kill_tx);
        inner.exited = Some(exited_rx);

        let core = Arc::clone(self);
        let started = Instant::now();
        tokio::spawn(async move {
            let status = tokio::select! {
                status = child.wait() => status,
                _ = kill_rx => {
                    let _ = child.kill().await;
                    let _ = exited_tx.send(());
                    return;
                }
            };
            let _ = exited_tx.send(());
            core.on_exit(generation, started.elapsed(), status, &log_path)
                .await;
        });
        Ok(())
    }

    async fn on_exit(
        self: &Arc<Self>,
        generation: u64,
        uptime: Duration,
        status: std::io::Result<std::process::ExitStatus>,
        log_path: &std::path::Path,
    ) {
        let mut inner = self.inner.lock().await;
        if inner.generation != generation {
            return;
        }
        let code = status.map_or_else(|e| e.to_string(), |s| s.to_string());
        let last_error = last_error_line(log_path).unwrap_or_default();
        tracing::warn!(%code, uptime_ms = uptime.as_millis() as u64, %last_error, "内核异常退出");

        match inner.backoff.on_failure(Instant::now(), uptime) {
            Decision::GiveUp { failures } => {
                let mut reason = format!(
                    "内核 {} 秒内连续退出 {failures} 次，已停止自动拉起",
                    svc_proto::backoff::WINDOW.as_secs()
                );
                if !last_error.is_empty() {
                    reason.push('：');
                    reason.push_str(&last_error);
                }
                tracing::error!(%reason);
                inner.state = CoreState::Faulted { reason };
                inner.endpoint = None;
                inner.kill = None;
            }
            Decision::Retry { attempt, delay } => {
                inner.state = CoreState::Restarting {
                    attempt,
                    delay_ms: u64::try_from(delay.as_millis()).unwrap_or(u64::MAX),
                };
                inner.kill = None;
                drop(inner);
                tokio::time::sleep(delay).await;
                let mut inner = self.inner.lock().await;
                // 等待期间用户可能已经手动停止或重启
                if inner.generation != generation
                    || !matches!(inner.state, CoreState::Restarting { .. })
                {
                    return;
                }
                tracing::info!(attempt, "自动拉起内核");
                // 沿用原端点：App 不必因为一次自动重启重新取 secret
                let _ = self.spawn_locked(&mut inner, generation);
            }
        }
    }
}

/// 控制端口的随机范围。
///
/// 不用 `bind 127.0.0.1:0` 让系统分配：Windows 的动态端口范围可以被改小（实测开发机是 1024–15000），
/// 系统分配的端口可能正好是 7890 这类代理软件常用端口——当时没被占用，之后用户启动别的代理就会冲突
const CONTROLLER_PORTS: std::ops::Range<u16> = 20000..60000;

fn new_endpoint() -> Result<Endpoint, String> {
    let mut port = None;
    for _ in 0..64 {
        let mut b = [0u8; 2];
        getrandom::fill(&mut b).map_err(|e| format!("生成随机端口失败：{e}"))?;
        let span = CONTROLLER_PORTS.end - CONTROLLER_PORTS.start;
        let candidate = CONTROLLER_PORTS.start + u16::from_le_bytes(b) % span;
        // 绑得上说明此刻空闲；被占用或落在系统保留区间（Hyper-V 等）时绑定失败，换下一个
        if std::net::TcpListener::bind(("127.0.0.1", candidate)).is_ok() {
            port = Some(candidate);
            break;
        }
    }
    let port = port.ok_or("找不到空闲的控制端口")?;
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|e| format!("生成 secret 失败：{e}"))?;
    let secret = bytes.iter().map(|b| format!("{b:02x}")).collect();
    Ok(Endpoint { port, secret })
}

fn open_mihomo_log(path: &std::path::Path) -> std::io::Result<std::fs::File> {
    let too_big = std::fs::metadata(path).is_ok_and(|m| m.len() > MIHOMO_LOG_MAX_BYTES);
    let mut opts = OpenOptions::new();
    opts.create(true);
    if too_big {
        opts.write(true).truncate(true);
    } else {
        opts.append(true);
    }
    opts.open(path)
}

/// 从 mihomo 输出末尾找最后一条 error / fatal，作为故障原因展示给用户（例如配置解析失败）。
fn last_error_line(path: &std::path::Path) -> Option<String> {
    let mut file = std::fs::File::open(path).ok()?;
    let len = file.metadata().ok()?.len();
    file.seek(SeekFrom::Start(len.saturating_sub(8192))).ok()?;
    let mut buf = Vec::new();
    file.read_to_end(&mut buf).ok()?;
    let text = String::from_utf8_lossy(&buf);
    text.lines()
        .rev()
        .find(|l| l.contains("level=error") || l.contains("level=fatal"))
        .map(|l| {
            // mihomo 日志形如 time="..." level=fatal msg="Parse config error: ..."，只取 msg 部分
            l.split_once("msg=")
                .map_or(l, |(_, msg)| msg)
                .trim_matches('"')
                .chars()
                .take(300)
                .collect()
        })
}
