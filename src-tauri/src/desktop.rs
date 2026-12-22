//! 桌面（Windows）的内核托管：经命名管道交给 fluxgate-svc，外加系统代理与出站网卡探测（fg-core-extract design §4）。
//!
//! 连接顺序：先找 SYSTEM 服务（系统管道），找不到就以用户权限拉起同一个 fluxgate-svc（降级模式，TUN 不可用）。

mod svc_client;
mod sysproxy;

use std::fs::OpenOptions;
use std::io;
use std::os::windows::fs::OpenOptionsExt;
use std::path::Path;
use std::sync::Mutex;
use std::time::Duration;

use futures_util::future::BoxFuture;
use svc_proto::{CoreState, PROTOCOL_VERSION, Request, Response, ServiceMode};

use windows_sys::Win32::Foundation::ERROR_CANCELLED;
use windows_sys::Win32::Storage::FileSystem::FILE_SHARE_READ;

use crate::win32::{self, ProxySnapshot};
use fluxgate_core::core::Backend;
use fluxgate_core::core::api::Endpoint;
use fluxgate_core::db;
use fluxgate_core::error::{AppError, AppResult};
use fluxgate_core::update::manifest::{self, Asset};
use fluxgate_core::{Core, Platform, SysProxyOp};

const QUICK: Duration = Duration::from_secs(5);
/// apply_config 会触发内核热重载（加载 geo 规则约 100ms），留足余量
const SLOW: Duration = Duration::from_secs(20);

/// 被动界面 + 装完重新打开 + 更新模式（Tauri 的 NSIS 模板认这三个参数）。
const INSTALLER_ARGS: &str = "/P /R /UPDATE";

/// 启动更新安装程序。返回 false 表示用户在管理员确认框里点了「否」。阻塞调用。
///
/// 下载目录当前用户可写，而安装程序会以管理员权限运行：先以「不许别人写入和删除」的方式打开，
/// 对着这个句柄重新校验，并且一直不关，别的程序就没有机会在校验之后、提权之前把它换掉。
pub fn launch_installer(path: &Path, asset: &Asset) -> AppResult<bool> {
    let file = OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .open(path)?;
    if !manifest::matches(asset, &file)? {
        drop(file);
        // 留着它下次还是装不上，删掉才能重新下载
        let _ = std::fs::remove_file(path);
        return Err(AppError::Update(
            "安装包被改动过，已丢弃，请重新下载".into(),
        ));
    }
    match win32::shell_open(&path.to_string_lossy(), INSTALLER_ARGS) {
        Ok(()) => {
            // 句柄留到进程退出，由系统回收
            std::mem::forget(file);
            Ok(true)
        }
        Err(e) if is_cancelled(&e) => Ok(false),
        Err(e) => Err(AppError::Update(format!("无法启动安装程序：{e}"))),
    }
}

fn is_cancelled(e: &io::Error) -> bool {
    e.raw_os_error() == i32::try_from(ERROR_CANCELLED).ok()
}

#[derive(Clone)]
struct Conn {
    mode: ServiceMode,
    pipe: String,
}

/// 状态只在 `CoreManager` 持有自己的状态锁时被读写，这里的锁只为满足 `Sync`，从不跨 await 持有。
#[derive(Default)]
pub struct DesktopPlatform {
    conn: Mutex<Option<Conn>>,
    user_svc: Mutex<Option<svc_client::UserService>>,
}

impl DesktopPlatform {
    fn conn(&self) -> Option<Conn> {
        self.conn.lock().ok().and_then(|c| c.clone())
    }

    fn pipe(&self) -> Result<String, String> {
        self.conn()
            .map(|c| c.pipe)
            .ok_or_else(|| "未连接服务".into())
    }

    fn set_conn(&self, conn: Option<Conn>) {
        if let Ok(mut c) = self.conn.lock() {
            *c = conn;
        }
    }

    /// 丢掉连接。降级模式下 `UserService` 被 drop，Job 句柄关闭，用户权限服务与内核随之结束。
    fn disconnect(&self) {
        self.set_conn(None);
        if let Ok(mut svc) = self.user_svc.lock() {
            *svc = None;
        }
    }

    async fn connect(&self) -> Result<(), String> {
        match svc_client::request(svc_proto::PIPE_NAME, &Request::Ping, QUICK).await {
            Ok(Response::Pong {
                protocol_version, ..
            }) if protocol_version == PROTOCOL_VERSION => {
                tracing::info!("已连接 FluxGate 服务");
                self.set_conn(Some(Conn {
                    mode: ServiceMode::System,
                    pipe: svc_proto::PIPE_NAME.into(),
                }));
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
                    if let Ok(mut s) = self.user_svc.lock() {
                        *s = Some(svc);
                    }
                    self.set_conn(Some(Conn {
                        mode: ServiceMode::User,
                        pipe,
                    }));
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
}

impl Platform for DesktopPlatform {
    fn backend(&self) -> Backend {
        match self.conn().map(|c| c.mode) {
            Some(ServiceMode::System) => Backend::Service,
            Some(ServiceMode::User) => Backend::User,
            None => Backend::Unavailable,
        }
    }

    fn ensure_connected(&self) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            let dead = self
                .user_svc
                .lock()
                .ok()
                .is_some_and(|mut svc| svc.as_mut().is_some_and(|s| !s.is_alive()));
            if dead {
                tracing::warn!("降级模式服务进程已退出，重新连接");
                self.disconnect();
            }
            if self.conn().is_none() {
                self.connect().await?;
            }
            Ok(())
        })
    }

    fn ping(&self) -> BoxFuture<'_, Result<CoreState, String>> {
        Box::pin(async move {
            let pipe = self.pipe()?;
            match svc_client::request(&pipe, &Request::Ping, QUICK).await {
                Ok(Response::Pong { core, .. }) => Ok(core),
                Ok(other) => Err(format!("服务返回了意外的响应：{other:?}")),
                Err(e) => {
                    self.disconnect();
                    Err(format!("与服务的连接中断：{e}"))
                }
            }
        })
    }

    fn endpoint(&self) -> BoxFuture<'_, Result<Endpoint, String>> {
        Box::pin(async move {
            let pipe = self.pipe()?;
            match svc_client::request(&pipe, &Request::CoreEndpoint, QUICK).await? {
                Response::Endpoint { port, secret } => Ok(Endpoint { port, secret }),
                Response::Error { message } => Err(message),
                other => Err(format!("服务返回了意外的响应：{other:?}")),
            }
        })
    }

    fn apply_config(&self, yaml: String) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            let pipe = self.pipe()?;
            svc_client::call(&pipe, &Request::ApplyConfig { yaml }, SLOW).await
        })
    }

    fn start_core(&self) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            let pipe = self.pipe()?;
            svc_client::call(&pipe, &Request::StartCore, SLOW).await
        })
    }

    fn restart_core(&self) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            let pipe = self.pipe()?;
            svc_client::call(&pipe, &Request::RestartCore, SLOW).await
        })
    }

    fn system_proxy(&self, core: &Core, op: SysProxyOp) -> AppResult<()> {
        match op {
            SysProxyOp::On { port } => core.with_db(|conn| {
                let existing = db::get_setting::<ProxySnapshot>(conn, sysproxy::BACKUP_KEY)?;
                let backup = sysproxy::enable(existing, port)?;
                db::set_setting(conn, sysproxy::BACKUP_KEY, &backup)
            }),
            SysProxyOp::Off { port } => core.with_db(|conn| {
                if let Some(backup) = db::get_setting::<ProxySnapshot>(conn, sysproxy::BACKUP_KEY)?
                {
                    sysproxy::restore(&backup, port)?;
                    db::delete_setting(conn, sysproxy::BACKUP_KEY)?;
                }
                Ok(())
            }),
            // 改端口的错误原样交给调用方拼进提示，不加「文件读写失败」前缀（与原来的提示文字一致）
            SysProxyOp::Repoint { prev, next } => {
                sysproxy::repoint(prev, next).map_err(|e| AppError::Core(e.to_string()))
            }
        }
    }

    fn detect_outbound_interface(&self, tun_device: &str) -> Option<String> {
        crate::win32::detect_outbound_interface(tun_device)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn swapped_installer_is_refused_and_removed() {
        let dir = tempfile::tempdir().expect("dir");
        let path = dir.path().join("setup.exe");
        std::fs::write(&path, b"swapped").expect("write");
        // 清单里登记的是另一份内容；真启动了也只是个打不开的假文件
        let asset = Asset {
            url: String::new(),
            size: 7,
            sha256: "0".repeat(64),
        };
        let err = launch_installer(&path, &asset).expect_err("swapped");
        assert!(err.to_string().contains("被改动过"), "{err}");
        assert!(!path.exists());
    }
}
