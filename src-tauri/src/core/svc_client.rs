//! fluxgate-svc 管道客户端（JSON 行协议）。每个请求新开一条连接：本机管道很便宜，也省去连接状态管理。

use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;

use svc_proto::{Request, Response};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::windows::named_pipe::ClientOptions;

use crate::win32::KillOnCloseJob;

const ERROR_PIPE_BUSY: i32 = 231;
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

pub async fn request(pipe: &str, req: &Request, timeout: Duration) -> Result<Response, String> {
    let fut = async {
        let client = loop {
            match ClientOptions::new().open(pipe) {
                Ok(c) => break c,
                // 服务端的空闲实例刚被别的连接占用，稍等即可
                Err(e) if e.raw_os_error() == Some(ERROR_PIPE_BUSY) => {
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
                Err(e) => return Err(format!("无法连接服务管道：{e}")),
            }
        };
        let (reader, mut writer) = tokio::io::split(client);
        let line = svc_proto::encode_line(req).map_err(|e| e.to_string())?;
        writer
            .write_all(line.as_bytes())
            .await
            .map_err(|e| format!("发送请求失败：{e}"))?;
        let mut resp = String::new();
        BufReader::new(reader)
            .read_line(&mut resp)
            .await
            .map_err(|e| format!("读取响应失败：{e}"))?;
        if resp.is_empty() {
            return Err("服务关闭了连接".into());
        }
        svc_proto::decode_line(&resp).map_err(|e| format!("无法解析服务响应：{e}"))
    };
    tokio::time::timeout(timeout, fut)
        .await
        .map_err(|_| "请求服务超时".to_string())?
}

/// 只关心成功与否的请求。
pub async fn call(pipe: &str, req: &Request, timeout: Duration) -> Result<(), String> {
    match request(pipe, req, timeout).await? {
        Response::Ok => Ok(()),
        Response::Error { message } => Err(message),
        other => Err(format!("服务返回了意外的响应：{other:?}")),
    }
}

/// 降级模式下由 App 拉起的用户权限 fluxgate-svc。Drop 时 Job 句柄关闭，服务与内核随之结束。
pub struct UserService {
    child: std::process::Child,
    _job: KillOnCloseJob,
}

impl UserService {
    /// 与 App 同目录的 fluxgate-svc.exe（开发期在 target\debug，安装后在安装目录，由 externalBin 放置）。
    pub fn exe_path() -> Result<PathBuf, String> {
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        let path = exe
            .parent()
            .ok_or("无法确定程序目录")?
            .join("fluxgate-svc.exe");
        if path.exists() {
            Ok(path)
        } else {
            Err(format!(
                "找不到 {}（开发期需要先 cargo build -p fluxgate-svc）",
                path.display()
            ))
        }
    }

    pub fn spawn() -> Result<Self, String> {
        use std::os::windows::io::AsRawHandle;
        use std::os::windows::process::CommandExt;

        let exe = Self::exe_path()?;
        let job = KillOnCloseJob::new().map_err(|e| format!("创建 Job 对象失败：{e}"))?;
        let child = std::process::Command::new(&exe)
            .arg("user")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|e| format!("启动 {} 失败：{e}", exe.display()))?;
        if let Err(e) = job.assign(child.as_raw_handle()) {
            // 放不进 Job 就意味着 App 退出时它不会跟着退，宁可不用
            let mut child = child;
            let _ = child.kill();
            return Err(format!("无法管理降级模式服务进程：{e}"));
        }
        tracing::info!(
            pid = child.id(),
            "已以用户权限启动 fluxgate-svc（降级模式）"
        );
        Ok(Self { child, _job: job })
    }

    pub fn is_alive(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(None))
    }
}
