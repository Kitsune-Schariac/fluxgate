//! 命名管道服务端：接受连接 → 校验调用方 → 按行处理请求。

use std::os::windows::io::AsRawHandle;
use std::sync::Arc;

use svc_proto::{MAX_LINE_BYTES, PROTOCOL_VERSION, Request, Response, ServiceMode};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::windows::named_pipe::{NamedPipeServer, ServerOptions};

use crate::caller::{self, Verdict};
use crate::core::Core;
use crate::win32::{self, SecurityDescriptor};

/// 服务模式下管道的 DACL：SYSTEM、管理员完全控制，已登录用户读写。
/// 管道默认 DACL 只给普通用户读权限，App 会写不进请求；真正的访问控制靠调用方路径校验。
const SYSTEM_PIPE_SDDL: &str = "D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GRGW;;;AU)";

pub async fn serve(
    core: Arc<Core>,
    shutdown: impl std::future::Future<Output = ()>,
) -> std::io::Result<()> {
    let layout = core.layout().clone();
    let sd = match layout.mode {
        ServiceMode::System => Some(SecurityDescriptor::from_sddl(SYSTEM_PIPE_SDDL)?),
        ServiceMode::User => None,
    };
    let expected = caller::expected_caller(&layout.service_exe)
        .ok_or_else(|| std::io::Error::other("无法推导期望的调用方路径"))?;

    // first_pipe_instance：管道名已被别的进程抢先创建时直接失败，而不是与它共用同一个名字
    let mut server = create_pipe(&layout.pipe_name, sd.as_ref(), true)?;
    tracing::info!(pipe = %layout.pipe_name, mode = ?layout.mode, "管道已就绪");

    tokio::pin!(shutdown);
    loop {
        tokio::select! {
            () = &mut shutdown => break,
            connected = server.connect() => {
                connected?;
                let conn = server;
                server = create_pipe(&layout.pipe_name, sd.as_ref(), false)?;
                let core = Arc::clone(&core);
                let expected = expected.clone();
                tokio::spawn(async move {
                    if let Err(e) = handle(conn, core, &expected).await {
                        tracing::debug!(error = %e, "管道连接结束");
                    }
                });
            }
        }
    }
    Ok(())
}

fn create_pipe(
    name: &str,
    sd: Option<&SecurityDescriptor>,
    first: bool,
) -> std::io::Result<NamedPipeServer> {
    let mut opts = ServerOptions::new();
    opts.first_pipe_instance(first).reject_remote_clients(true);
    match sd {
        Some(sd) => {
            let mut attrs = sd.attributes();
            win32::create_pipe_with_attributes(&opts, name, &mut attrs)
        }
        None => opts.create(name),
    }
}

async fn handle(
    conn: NamedPipeServer,
    core: Arc<Core>,
    expected: &std::path::Path,
) -> std::io::Result<()> {
    let caller_path = win32::pipe_client_exe(conn.as_raw_handle());
    let verdict = match &caller_path {
        Ok(path) => caller::check(path, expected, cfg!(feature = "dev-relax-caller")),
        Err(_) => caller::Verdict::Denied,
    };
    match verdict {
        Verdict::Allowed => {}
        Verdict::AllowedRelaxed => {
            tracing::warn!(caller = ?caller_path, "调用方路径不符，开发放宽模式下放行");
        }
        Verdict::Denied => {
            tracing::warn!(caller = ?caller_path, expected = %expected.display(), "拒绝非 FluxGate 调用方");
            let (_, mut writer) = tokio::io::split(conn);
            let resp = Response::Error {
                message: "调用方未授权".into(),
            };
            let _ = writer
                .write_all(svc_proto::encode_line(&resp)?.as_bytes())
                .await;
            return Ok(());
        }
    }

    let (reader, mut writer) = tokio::io::split(conn);
    let mut reader = BufReader::new(reader);
    let mut line = String::new();
    loop {
        line.clear();
        // take 限制单行长度：否则一个不带换行的超长请求会让服务无限分配内存
        let limit = u64::try_from(MAX_LINE_BYTES).unwrap_or(u64::MAX) + 1;
        let n = (&mut reader).take(limit).read_line(&mut line).await?;
        if n == 0 {
            return Ok(());
        }
        let resp = if line.len() > MAX_LINE_BYTES {
            let resp = Response::Error {
                message: "请求过大".into(),
            };
            writer
                .write_all(svc_proto::encode_line(&resp)?.as_bytes())
                .await?;
            return Ok(());
        } else {
            match svc_proto::decode_line::<Request>(&line) {
                Ok(req) => dispatch(&core, req).await,
                Err(e) => Response::Error {
                    message: format!("无法解析请求：{e}"),
                },
            }
        };
        writer
            .write_all(svc_proto::encode_line(&resp)?.as_bytes())
            .await?;
    }
}

async fn dispatch(core: &Arc<Core>, req: Request) -> Response {
    let ok_or_err = |r: Result<(), String>| match r {
        Ok(()) => Response::Ok,
        Err(message) => Response::Error { message },
    };
    match req {
        Request::Ping => Response::Pong {
            service_version: env!("CARGO_PKG_VERSION").into(),
            protocol_version: PROTOCOL_VERSION,
            mode: core.layout().mode,
            core: core.state().await,
        },
        Request::ApplyConfig { yaml } => ok_or_err(core.apply_config(yaml).await),
        Request::StartCore => ok_or_err(core.start().await),
        Request::StopCore => {
            core.stop().await;
            Response::Ok
        }
        Request::RestartCore => ok_or_err(core.restart().await),
        Request::CoreEndpoint => match core.endpoint().await {
            Ok(ep) => Response::Endpoint {
                port: ep.port,
                secret: ep.secret,
            },
            Err(message) => Response::Error { message },
        },
    }
}
