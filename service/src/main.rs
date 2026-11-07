//! fluxgate-svc：以 SYSTEM 身份启停 mihomo 内核并净化配置（父任务 design.md §2、§3；本任务 design.md §1、§2）。
//!
//! 子命令：
//! - `run`：Windows 服务入口，只能由 SCM 调用
//! - `user`：降级模式，由 App 以用户权限拉起（服务未安装时），使用用户管道，TUN 被强制关闭
//! - `install` / `uninstall`：注册 / 删除服务，供 NSIS 安装钩子调用，需要管理员权限
//! - `purge-data <目录>...`：卸载时删除数据目录（用户勾选「删除应用数据」时由 NSIS 调用），不穿透链接

mod backoff;
mod caller;
mod core;
mod layout;
mod purge;
mod sanitize;
mod server;
mod service;
mod win32;

use std::process::ExitCode;
use std::sync::Arc;

use svc_proto::ServiceMode;
use tracing_appender::non_blocking::WorkerGuard;

fn main() -> ExitCode {
    let arg = std::env::args().nth(1).unwrap_or_default();
    let result = match arg.as_str() {
        "run" => service::dispatch()
            .map_err(|e| format!("服务分发失败（只能由服务控制管理器启动）：{e}")),
        "user" => run_user_mode(),
        "install" => service::install().map_err(|e| format!("安装服务失败：{e}")),
        "uninstall" => service::uninstall().map_err(|e| format!("卸载服务失败：{e}")),
        "purge-data" => purge::run(&std::env::args().skip(2).collect::<Vec<_>>()),
        "--version" | "-V" => {
            println!(
                "fluxgate-svc {} (protocol v{})",
                env!("CARGO_PKG_VERSION"),
                svc_proto::PROTOCOL_VERSION
            );
            Ok(())
        }
        _ => Err(
            "用法：fluxgate-svc <run|user|install|uninstall|purge-data <目录>...|--version>".into(),
        ),
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("{e}");
            tracing::error!(error = %e, "fluxgate-svc 退出");
            ExitCode::FAILURE
        }
    }
}

/// 降级模式：前台运行，直到被 App 的 Job 对象结束，或收到 Ctrl+C。
fn run_user_mode() -> Result<(), String> {
    let (core, _guard) = bootstrap(ServiceMode::User)?;
    let rt = runtime()?;
    rt.block_on(async {
        let shutdown = async {
            let _ = tokio::signal::ctrl_c().await;
        };
        let served = server::serve(Arc::clone(&core), shutdown).await;
        core.stop().await;
        served.map_err(|e| format!("管道服务异常：{e}"))
    })
}

/// 解析目录、准备工作目录、初始化日志、创建内核管理器。两种模式共用。
fn bootstrap(mode: ServiceMode) -> Result<(Arc<core::Core>, WorkerGuard), String> {
    let layout = layout::Layout::resolve(mode).map_err(|e| format!("解析目录失败：{e}"))?;
    layout
        .prepare()
        .map_err(|e| format!("准备工作目录 {} 失败：{e}", layout.home.display()))?;
    let guard = init_logging(&layout.log_dir())?;
    tracing::info!(
        version = env!("CARGO_PKG_VERSION"),
        mode = ?mode,
        home = %layout.home.display(),
        resources = %layout.resources.display(),
        "fluxgate-svc 启动"
    );
    let core = core::Core::new(layout).map_err(|e| format!("初始化内核管理失败：{e}"))?;
    Ok((core, guard))
}

fn runtime() -> Result<tokio::runtime::Runtime, String> {
    tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .map_err(|e| format!("创建运行时失败：{e}"))
}

fn init_logging(dir: &std::path::Path) -> Result<WorkerGuard, String> {
    use tracing_subscriber::layer::SubscriberExt;
    use tracing_subscriber::util::SubscriberInitExt;

    // 日志放在受保护的工作目录里：SYSTEM 往普通用户可写的目录写文件，会被符号链接攻击利用
    let appender = tracing_appender::rolling::RollingFileAppender::builder()
        .rotation(tracing_appender::rolling::Rotation::DAILY)
        .filename_prefix("fluxgate-svc.log")
        .max_log_files(7)
        .build(dir)
        .map_err(|e| format!("创建日志失败：{e}"))?;
    let (writer, guard) = tracing_appender::non_blocking(appender);
    let level = if cfg!(debug_assertions) {
        tracing::Level::DEBUG
    } else {
        tracing::Level::INFO
    };
    let filter = tracing_subscriber::filter::Targets::new()
        .with_default(tracing::Level::WARN)
        .with_target("fluxgate_svc", level);
    tracing_subscriber::registry()
        .with(filter)
        .with(
            tracing_subscriber::fmt::layer()
                .with_writer(writer)
                .with_ansi(false),
        )
        .try_init()
        .map_err(|e| format!("初始化日志失败：{e}"))?;
    Ok(guard)
}
