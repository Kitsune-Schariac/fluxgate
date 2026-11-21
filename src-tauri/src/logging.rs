use std::path::Path;

use tracing::Level;
use tracing_appender::non_blocking::WorkerGuard;
use tracing_appender::rolling::{RollingFileAppender, Rotation};
use tracing_subscriber::filter::Targets;
use tracing_subscriber::layer::SubscriberExt;
use tracing_subscriber::util::SubscriberInitExt;

use fluxgate_core::error::{AppError, AppResult};

/// 初始化日志：按天滚动写入 `<log_dir>/fluxgate.log.YYYY-MM-DD`，保留 7 天；debug 构建额外输出到控制台。
///
/// release 构建没有控制台（windows_subsystem = "windows"），文件是唯一能事后排查的地方。
pub fn init(log_dir: &Path) -> AppResult<WorkerGuard> {
    // appender 构建时会先扫描目录清理超出 max_log_files 的旧文件，目录不存在会报错（首次启动必现）
    std::fs::create_dir_all(log_dir)?;
    let appender = RollingFileAppender::builder()
        .rotation(Rotation::DAILY)
        .filename_prefix("fluxgate.log")
        .max_log_files(7)
        .build(log_dir)
        .map_err(|e| AppError::Internal(format!("创建日志目录失败：{e}")))?;
    let (writer, guard) = tracing_appender::non_blocking(appender);

    let level = if cfg!(debug_assertions) {
        Level::DEBUG
    } else {
        Level::INFO
    };
    // 本项目代码按 level 记录；依赖（tao、wry、hyper 等）只放行 WARN 以上，防止刷屏
    let filter = Targets::new()
        .with_default(Level::WARN)
        .with_target("fluxgate_lib", level)
        .with_target("fluxgate", level);

    let file_layer = tracing_subscriber::fmt::layer()
        .with_writer(writer)
        .with_ansi(false);
    let console_layer = cfg!(debug_assertions).then(tracing_subscriber::fmt::layer);

    tracing_subscriber::registry()
        .with(filter)
        .with(file_layer)
        .with(console_layer)
        .try_init()
        .map_err(|e| AppError::Internal(format!("初始化日志失败：{e}")))?;
    Ok(guard)
}
