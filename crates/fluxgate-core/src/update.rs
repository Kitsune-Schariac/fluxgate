//! 应用更新：检查 → 下载 → 校验，两端共用（12-22-app-update design.md §3）。
//!
//! 这里只负责拿到一个校验过的安装包；怎么装是平台的事，由壳调 `begin_install` 取路径后自己处理。

pub mod manifest;

use std::fs;
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex as StdMutex, MutexGuard};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use semver::Version;
use serde::Serialize;
use sha2::{Digest, Sha256};
use tokio::sync::{Mutex, Notify};

use crate::core::CoreView;
use crate::error::{AppError, AppResult};
use crate::http::{self, request_error};
use crate::update::manifest::{Asset, Release};
use crate::{Core, db, runtime};

/// 更新密钥的公钥（`tauri signer` 格式）。换掉它，已经装出去的版本就再也收不到更新。
const PUBLIC_KEY: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDE1RjRDNzUzNDNEMkY4ODUKUldTRitOSkRVOGYwRlFjWTd1NnJ1RytLSlhZZEFrV2VIY0JXWHRJVHhWY21hRWNCbnZZRGNmUEYK";

/// 不用 api.github.com：未登录时每个 IP 每小时只有 60 次，走机场出口时要和同节点的人共用。
/// 环境变量只在编译时读，用来打指向测试服务器的包；签名校验照常。
const BASE_URL: &str = match option_env!("FLUXGATE_UPDATE_BASE") {
    Some(url) => url,
    None => "https://github.com/Kitsune-Schariac/fluxgate/releases/latest/download",
};
/// 发布页，更新失败时让用户自己去下载。
pub const RELEASE_PAGE: &str = "https://github.com/Kitsune-Schariac/fluxgate/releases/latest";

const CURRENT_VERSION: &str = env!("CARGO_PKG_VERSION");
const USER_AGENT: &str = concat!("FluxGate/", env!("CARGO_PKG_VERSION"));
const PACKAGE_EXT: &str = if cfg!(windows) { "exe" } else { "apk" };

const MAX_MANIFEST_BYTES: usize = 256 * 1024;
const MANIFEST_TIMEOUT: Duration = Duration::from_secs(30);
/// 下载不设总时限（慢网下三十兆要很久），只限制多久收不到数据算断开。
const READ_TIMEOUT: Duration = Duration::from_secs(30);
const PROGRESS_INTERVAL: Duration = Duration::from_millis(200);

/// 启动后先让内核起来，直连 GitHub 不通的环境要靠它。
const STARTUP_DELAY: Duration = Duration::from_secs(60);
/// 每小时醒一次比较墙上时间，而不是直接睡 24 小时：电脑休眠、手机省电时定时器会停走。
const TICK: Duration = Duration::from_secs(3600);
const AUTO_CHECK_SECS: i64 = 24 * 3600;

const AUTO_CHECK_KEY: &str = "update.auto_check";
const LAST_CHECKED_KEY: &str = "update.last_checked_at";

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "phase", rename_all = "camelCase")]
pub enum UpdateState {
    /// 本次启动后还没查过
    Idle,
    Checking,
    UpToDate,
    Available {
        release: Release,
    },
    Downloading {
        release: Release,
        received: u64,
    },
    /// 安装包已校验，等用户安装
    Ready {
        release: Release,
    },
    Installing {
        release: Release,
    },
    /// `release` 为空是检查失败，否则是下载失败（可以直接重新下载）
    Failed {
        message: String,
        release: Option<Release>,
    },
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateStatus {
    pub current_version: &'static str,
    pub auto_check: bool,
    pub last_checked_at: Option<i64>,
    pub state: UpdateState,
}

pub struct UpdateManager {
    ctx: Arc<Core>,
    state: StdMutex<UpdateState>,
    /// 检查、下载、清理互斥：同时只做一件
    busy: Mutex<()>,
    cancel: Notify,
}

impl UpdateManager {
    pub fn new(ctx: Arc<Core>) -> Arc<Self> {
        Arc::new(Self {
            ctx,
            state: StdMutex::new(UpdateState::Idle),
            busy: Mutex::new(()),
            cancel: Notify::new(),
        })
    }

    /// 清理旧安装包 + 自动检查。
    pub fn spawn(self: &Arc<Self>) {
        let me = Arc::clone(self);
        runtime().spawn(async move {
            tokio::time::sleep(STARTUP_DELAY).await;
            me.clean_packages().await;
            // 开发构建的版本号没有意义，不去打扰
            if cfg!(debug_assertions) {
                return;
            }
            let mut last: Option<i64> = None;
            loop {
                let due = last.is_none_or(|t| (now() - t).abs() >= AUTO_CHECK_SECS);
                if due && me.auto_check().unwrap_or(false) {
                    match me.check_in_background().await {
                        Ok(()) => last = Some(now()),
                        Err(e) => tracing::warn!(error = %e, "自动检查更新失败，稍后重试"),
                    }
                }
                tokio::time::sleep(TICK).await;
            }
        });
    }

    pub fn status(&self) -> AppResult<UpdateStatus> {
        Ok(UpdateStatus {
            current_version: CURRENT_VERSION,
            auto_check: self.auto_check()?,
            last_checked_at: self
                .ctx
                .with_db(|conn| db::get_setting(conn, LAST_CHECKED_KEY))?,
            state: self.state().clone(),
        })
    }

    pub fn set_auto_check(&self, enabled: bool) -> AppResult<UpdateStatus> {
        self.ctx
            .with_db(|conn| db::set_setting(conn, AUTO_CHECK_KEY, &enabled))?;
        self.publish();
        self.status()
    }

    /// 用户点的检查。失败写进状态而不是返回错误：界面只看状态，换页回来也还看得到原因。
    pub async fn check(&self) -> AppResult<UpdateStatus> {
        if matches!(
            *self.state(),
            UpdateState::Downloading { .. } | UpdateState::Installing { .. }
        ) {
            return Err(AppError::Update("正在下载或安装更新，请稍候".into()));
        }
        self.set_state(UpdateState::Checking);
        // 后台的自动检查可能正占着锁：等它结束再查，不让用户看到「请稍候」这种没来由的失败
        let _busy = self.busy.lock().await;
        let next = match self.fetch_release().await {
            Ok(Some(release)) => UpdateState::Available { release },
            Ok(None) => UpdateState::UpToDate,
            Err(message) => {
                tracing::warn!(error = %message, "检查更新失败");
                UpdateState::Failed {
                    message,
                    release: None,
                }
            }
        };
        self.set_state(next);
        self.status()
    }

    /// 自动检查：过程和失败都不动界面状态，只有查到结果才更新。
    async fn check_in_background(&self) -> Result<(), String> {
        let Ok(_busy) = self.busy.try_lock() else {
            // 用户正在手动检查或下载，这一轮不用再查
            return Ok(());
        };
        if matches!(
            *self.state(),
            UpdateState::Ready { .. } | UpdateState::Installing { .. }
        ) {
            return Ok(());
        }
        let next = match self.fetch_release().await? {
            Some(release) => {
                tracing::info!(version = %release.version, "发现新版本");
                UpdateState::Available { release }
            }
            None => UpdateState::UpToDate,
        };
        self.set_state(next);
        Ok(())
    }

    /// 下载并校验安装包，完成后进入 `Ready`。失败和取消都体现在返回的状态里。
    pub async fn download(&self) -> AppResult<UpdateStatus> {
        let _busy = self.try_busy()?;
        let release = match &*self.state() {
            UpdateState::Available { release }
            | UpdateState::Ready { release }
            | UpdateState::Failed {
                release: Some(release),
                ..
            } => release.clone(),
            _ => return Err(AppError::Update("没有可下载的更新，请先检查更新".into())),
        };
        let routes = self.routes().await;
        // 先登记再改状态：界面一看到「下载中」就可能点取消
        let cancelled = self.cancel.notified();
        self.set_state(UpdateState::Downloading {
            release: release.clone(),
            received: 0,
        });
        let result = tokio::select! {
            result = self.fetch_package(&release, routes) => Some(result),
            () = cancelled => None,
        };
        let next = match result {
            Some(Ok(())) => {
                tracing::info!(version = %release.version, "更新已下载并通过校验");
                UpdateState::Ready { release }
            }
            Some(Err(message)) => {
                tracing::warn!(error = %message, "下载更新失败");
                let _ = fs::remove_file(self.part_path());
                UpdateState::Failed {
                    message,
                    release: Some(release),
                }
            }
            None => {
                let _ = fs::remove_file(self.part_path());
                UpdateState::Available { release }
            }
        };
        self.set_state(next);
        self.status()
    }

    pub fn cancel_download(&self) {
        self.cancel.notify_waiters();
    }

    /// 壳开始安装前调用，拿到安装包路径。没装成（用户取消、系统拒绝）要调 `end_install` 退回来。
    pub fn begin_install(&self) -> AppResult<(PathBuf, Asset)> {
        let release = match &*self.state() {
            UpdateState::Ready { release } => release.clone(),
            _ => return Err(AppError::Update("更新还没下载好".into())),
        };
        let path = self.package_path(&release.version);
        let asset = release.asset.clone();
        self.set_state(UpdateState::Installing { release });
        Ok((path, asset))
    }

    pub fn end_install(&self) {
        let release = match &*self.state() {
            UpdateState::Installing { release } => release.clone(),
            _ => return,
        };
        // 安装包可能已被清理软件删掉或改动：退回「可下载」，下载时发现文件完好会直接跳过
        let next = if self.package_path(&release.version).is_file() {
            UpdateState::Ready { release }
        } else {
            UpdateState::Available { release }
        };
        self.set_state(next);
    }

    async fn fetch_release(&self) -> Result<Option<Release>, String> {
        let mut errors = Vec::new();
        for proxy in self.routes().await {
            match fetch_manifest(proxy).await {
                Ok((body, signature)) => {
                    manifest::verify(&body, &signature, PUBLIC_KEY)?;
                    let platform = format!("{}-{}", std::env::consts::OS, std::env::consts::ARCH);
                    let release = manifest::newer_release(&body, CURRENT_VERSION, &platform)?;
                    self.ctx
                        .with_db(|conn| db::set_setting(conn, LAST_CHECKED_KEY, &now()))
                        .map_err(|e| e.to_string())?;
                    return Ok(release);
                }
                Err(e) => errors.push(e),
            }
        }
        Err(route_error(&errors))
    }

    async fn fetch_package(
        &self,
        release: &Release,
        routes: Vec<Option<http::MixedPort>>,
    ) -> Result<(), String> {
        let target = self.package_path(&release.version);
        // 上次下好了没装（取消安装、授权时进程被系统结束）就不重下
        let (path, asset) = (target.clone(), release.asset.clone());
        let intact = runtime()
            .spawn_blocking(move || {
                fs::File::open(path).is_ok_and(|f| manifest::matches(&asset, f).unwrap_or(false))
            })
            .await
            .map_err(|e| format!("检查已有安装包失败：{e}"))?;
        if intact {
            return Ok(());
        }

        fs::create_dir_all(self.dir()).map_err(|e| format!("无法创建下载目录：{e}"))?;
        let part = self.part_path();
        let mut errors = Vec::new();
        for proxy in routes {
            // 每条线路都从头下：半截文件可能正是上一条线路给坏的
            let done = download_to(proxy, &release.asset, &part, &mut |received| {
                self.set_state(UpdateState::Downloading {
                    release: release.clone(),
                    received,
                });
            })
            .await;
            match done {
                Ok(()) => {
                    return fs::rename(&part, &target).map_err(|e| format!("无法保存安装包：{e}"));
                }
                Err(e) => errors.push(e),
            }
        }
        Err(route_error(&errors))
    }

    /// 内核在跑就先经它的 mixed-port，不行再直连；内核没跑只能直连。
    ///
    /// Android 上 VPN 把 FluxGate 自己排除在外，不显式走 mixed-port 就永远是直连。
    async fn routes(&self) -> Vec<Option<http::MixedPort>> {
        let status = self.ctx.core().status().await;
        if !matches!(status.core, CoreView::Running { .. }) {
            return vec![None];
        }
        let auth = self.ctx.platform().proxy_auth();
        vec![Some((status.settings.mixed_port, auth)), None]
    }

    /// 删掉已经装上的版本和下载了一半的文件，留着比当前新、还没装的。
    async fn clean_packages(&self) {
        let _busy = self.busy.lock().await;
        let Ok(entries) = fs::read_dir(self.dir()) else {
            return;
        };
        let current = Version::parse(CURRENT_VERSION).ok();
        for path in entries.flatten().map(|e| e.path()) {
            let version = path
                .file_name()
                .and_then(|n| n.to_str())
                .and_then(|n| n.strip_prefix("FluxGate-"))
                .and_then(|n| n.strip_suffix(PACKAGE_EXT))
                .and_then(|n| Version::parse(n.trim_end_matches('.')).ok());
            if version.is_some() && version > current {
                continue;
            }
            if let Err(e) = fs::remove_file(&path) {
                tracing::debug!(path = %path.display(), error = %e, "清理旧安装包失败，下次启动再试");
            }
        }
    }

    fn try_busy(&self) -> AppResult<tokio::sync::MutexGuard<'_, ()>> {
        self.busy
            .try_lock()
            .map_err(|_| AppError::Update("正在检查或下载更新，请稍候".into()))
    }

    fn auto_check(&self) -> AppResult<bool> {
        Ok(self
            .ctx
            .with_db(|conn| db::get_setting(conn, AUTO_CHECK_KEY))?
            .unwrap_or(true))
    }

    fn state(&self) -> MutexGuard<'_, UpdateState> {
        self.state.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn set_state(&self, next: UpdateState) {
        *self.state() = next;
        self.publish();
    }

    fn publish(&self) {
        match self.status() {
            Ok(status) => self.ctx.emit("update-status", &status),
            Err(e) => tracing::warn!(error = %e, "读取更新状态失败"),
        }
    }

    /// Android 的 FileProvider 只开放了 filesDir 下的这个目录（`file_paths.xml`），改名要一起改。
    fn dir(&self) -> PathBuf {
        self.ctx.data_dir.join("update")
    }

    fn package_path(&self, version: &str) -> PathBuf {
        self.dir().join(format!("FluxGate-{version}.{PACKAGE_EXT}"))
    }

    fn part_path(&self) -> PathBuf {
        self.dir().join("download.part")
    }
}

/// 按「经代理、直连」的顺序试过之后都不行。最后一条是直连的原因；两条不同才都写出来。
fn route_error(errors: &[String]) -> String {
    match errors {
        [via_proxy, direct] if via_proxy != direct => {
            format!("{direct}（经代理时：{via_proxy}）")
        }
        _ => errors.last().cloned().unwrap_or_default(),
    }
}

async fn fetch_manifest(proxy: Option<http::MixedPort>) -> Result<(Vec<u8>, String), String> {
    let client = http::client_builder(USER_AGENT, proxy)?
        .timeout(MANIFEST_TIMEOUT)
        .build()
        .map_err(|e| format!("无法创建 HTTP 客户端：{e}"))?;
    let body = get_small(&client, &format!("{BASE_URL}/latest.json")).await?;
    let signature = get_small(&client, &format!("{BASE_URL}/latest.json.sig")).await?;
    Ok((body, String::from_utf8_lossy(&signature).into_owned()))
}

async fn get_small(client: &reqwest::Client, url: &str) -> Result<Vec<u8>, String> {
    let mut resp = client.get(url).send().await.map_err(request_error)?;
    match resp.status().as_u16() {
        200 => {}
        // 撤回一个有问题的版本时会把清单从 Release 里删掉
        404 => return Err("最新版本没有提供更新信息".into()),
        code => return Err(format!("服务器返回 HTTP {code}")),
    }
    let mut body = Vec::new();
    while let Some(chunk) = resp.chunk().await.map_err(request_error)? {
        if body.len() + chunk.len() > MAX_MANIFEST_BYTES {
            return Err("更新清单过大".into());
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}

/// 边下边算哈希。超过清单写明的大小立即中止，不等全部下完。
async fn download_to(
    proxy: Option<http::MixedPort>,
    asset: &Asset,
    path: &Path,
    on_progress: &mut (dyn FnMut(u64) + Send),
) -> Result<(), String> {
    const MISMATCH: &str = "安装包与更新清单不一致，已丢弃";
    let write_error = |e: std::io::Error| format!("写入安装包失败：{e}");

    let client = http::client_builder(USER_AGENT, proxy)?
        .read_timeout(READ_TIMEOUT)
        .build()
        .map_err(|e| format!("无法创建 HTTP 客户端：{e}"))?;
    let mut resp = client.get(&asset.url).send().await.map_err(request_error)?;
    if !resp.status().is_success() {
        return Err(format!("服务器返回 HTTP {}", resp.status().as_u16()));
    }
    let mut file = BufWriter::new(fs::File::create(path).map_err(write_error)?);
    let mut hasher = Sha256::new();
    let mut received = 0u64;
    let mut reported = Instant::now();
    while let Some(chunk) = resp.chunk().await.map_err(request_error)? {
        received += chunk.len() as u64;
        if received > asset.size {
            return Err(MISMATCH.into());
        }
        hasher.update(&chunk);
        file.write_all(&chunk).map_err(write_error)?;
        if reported.elapsed() >= PROGRESS_INTERVAL {
            reported = Instant::now();
            on_progress(received);
        }
    }
    file.flush().map_err(write_error)?;
    if received != asset.size || manifest::hex(&hasher.finalize()) != asset.sha256 {
        return Err(MISMATCH.into());
    }
    Ok(())
}

fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use futures_util::future::BoxFuture;
    use svc_proto::CoreState;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    use super::*;
    use crate::core::Backend;
    use crate::core::api::Endpoint;
    use crate::{Platform, SysProxyOp};

    /// 连不上任何内核：更新流程因此只走直连。
    struct NoCore;

    impl Platform for NoCore {
        fn backend(&self) -> Backend {
            Backend::Unavailable
        }
        fn ensure_connected(&self) -> BoxFuture<'_, Result<(), String>> {
            Box::pin(async { Err("测试".into()) })
        }
        fn ping(&self) -> BoxFuture<'_, Result<CoreState, String>> {
            Box::pin(async { Err("测试".into()) })
        }
        fn endpoint(&self) -> BoxFuture<'_, Result<Endpoint, String>> {
            Box::pin(async { Err("测试".into()) })
        }
        fn apply_config(&self, _yaml: String) -> BoxFuture<'_, Result<(), String>> {
            Box::pin(async { Err("测试".into()) })
        }
        fn start_core(&self) -> BoxFuture<'_, Result<(), String>> {
            Box::pin(async { Err("测试".into()) })
        }
        fn restart_core(&self) -> BoxFuture<'_, Result<(), String>> {
            Box::pin(async { Err("测试".into()) })
        }
        fn system_proxy(&self, _core: &Core, _op: SysProxyOp) -> AppResult<()> {
            Ok(())
        }
        fn detect_outbound_interface(&self, _tun_device: &str) -> Option<String> {
            None
        }
    }

    fn manager(dir: &Path) -> Arc<UpdateManager> {
        let core = Core::start(dir.to_path_buf(), Arc::new(NoCore), None).expect("core");
        Arc::clone(core.updates())
    }

    /// 回一次响应；`declared` 大于实际内容时收着连接不放，模拟下到一半卡住。
    async fn serve_once(body: &'static [u8], declared: usize) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let url = format!("http://{}/pkg", listener.local_addr().expect("addr"));
        tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.expect("accept");
            let mut buf = [0u8; 2048];
            let _ = sock.read(&mut buf).await;
            let head = format!("HTTP/1.1 200 OK\r\nContent-Length: {declared}\r\n\r\n");
            let _ = sock.write_all(head.as_bytes()).await;
            let _ = sock.write_all(body).await;
            if declared > body.len() {
                tokio::time::sleep(Duration::from_secs(20)).await;
            }
        });
        url
    }

    fn release(url: String, body: &[u8]) -> Release {
        Release {
            version: "99.0.0".into(),
            published_at: String::new(),
            notes: String::new(),
            asset: Asset {
                url,
                size: body.len() as u64,
                sha256: manifest::hex(&Sha256::digest(body)),
            },
        }
    }

    #[tokio::test]
    async fn verified_package_becomes_ready_and_is_not_downloaded_twice() {
        let dir = tempfile::tempdir().expect("dir");
        let updates = manager(dir.path());
        let url = serve_once(b"package", 7).await;
        let release = release(url, b"package");
        updates.set_state(UpdateState::Available {
            release: release.clone(),
        });

        let status = updates.download().await.expect("download");
        assert_eq!(
            status.state,
            UpdateState::Ready {
                release: release.clone()
            }
        );

        // 装到一半取消后仍可再装；假服务器只应答一次，再下能成功说明没有走网络
        let (path, _) = updates.begin_install().expect("install");
        assert_eq!(fs::read(path).expect("package"), b"package");
        updates.end_install();
        let status = updates.download().await.expect("again");
        assert_eq!(status.state, UpdateState::Ready { release });
    }

    #[tokio::test]
    async fn tampered_or_oversized_package_is_discarded() {
        let dir = tempfile::tempdir().expect("dir");
        let updates = manager(dir.path());
        for served in [&b"packagX"[..], &b"package plus more"[..]] {
            let url = serve_once(served, served.len()).await;
            updates.set_state(UpdateState::Available {
                release: release(url, b"package"),
            });
            let status = updates.download().await.expect("status");
            assert!(
                matches!(&status.state, UpdateState::Failed { message, release: Some(_) } if message.contains("不一致")),
                "{:?}",
                status.state
            );
            assert_eq!(fs::read_dir(updates.dir()).expect("dir").count(), 0);
            assert!(updates.begin_install().is_err());
        }
    }

    #[tokio::test]
    async fn cancel_returns_to_available_without_leftovers() {
        let dir = tempfile::tempdir().expect("dir");
        let updates = manager(dir.path());
        let url = serve_once(b"pack", 7).await;
        let release = release(url, b"package");
        updates.set_state(UpdateState::Available {
            release: release.clone(),
        });
        let me = Arc::clone(&updates);
        let task = tokio::spawn(async move { me.download().await });
        // 等到真的开始写文件再取消
        while !updates.part_path().exists() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        updates.cancel_download();
        let status = task.await.expect("task").expect("status");
        assert_eq!(status.state, UpdateState::Available { release });
        assert!(!updates.part_path().exists());
    }

    #[tokio::test]
    async fn manual_check_waits_for_background_work() {
        let dir = tempfile::tempdir().expect("dir");
        let updates = manager(dir.path());
        let background = updates.busy.lock().await;
        let me = Arc::clone(&updates);
        let task = tokio::spawn(async move { me.check().await });
        while *updates.state() != UpdateState::Checking {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert!(!task.is_finished());
        // 不放开锁：放开就会真的去访问 GitHub
        task.abort();
        drop(background);
    }

    #[tokio::test]
    async fn cleanup_keeps_only_versions_not_installed_yet() {
        let dir = tempfile::tempdir().expect("dir");
        let updates = manager(dir.path());
        fs::create_dir_all(updates.dir()).expect("mkdir");
        for path in [
            updates.package_path("99.0.0"),
            updates.package_path(CURRENT_VERSION),
            updates.part_path(),
        ] {
            fs::write(path, b"x").expect("write");
        }
        updates.clean_packages().await;
        assert!(updates.package_path("99.0.0").exists());
        assert_eq!(fs::read_dir(updates.dir()).expect("dir").count(), 1);
    }

    #[tokio::test]
    async fn falls_back_to_direct_when_proxy_is_unreachable() {
        let dir = tempfile::tempdir().expect("dir");
        let updates = manager(dir.path());
        // 绑定后立刻释放，得到一个没人监听的端口充当坏掉的代理
        let dead = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let port = dead.local_addr().expect("addr").port();
        drop(dead);
        let release = release(serve_once(b"package", 7).await, b"package");
        let routes = vec![Some((port, None)), None];
        assert_eq!(updates.fetch_package(&release, routes).await, Ok(()));
        assert!(updates.package_path("99.0.0").exists());
    }

    #[test]
    fn route_error_mentions_proxy_only_when_reasons_differ() {
        let error =
            |list: &[&str]| route_error(&list.iter().map(|s| (*s).to_owned()).collect::<Vec<_>>());
        assert_eq!(error(&["请求超时"]), "请求超时");
        assert_eq!(error(&["请求超时", "请求超时"]), "请求超时");
        assert_eq!(
            error(&["代理不通", "请求超时"]),
            "请求超时（经代理时：代理不通）"
        );
    }

    #[test]
    fn auto_check_defaults_on_and_persists() {
        let dir = tempfile::tempdir().expect("dir");
        let updates = manager(dir.path());
        assert!(updates.status().expect("status").auto_check);
        assert!(!updates.set_auto_check(false).expect("set").auto_check);
    }
}
