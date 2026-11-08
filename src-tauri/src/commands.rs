//! 暴露给前端的 Tauri 命令。返回值字段用 camelCase，与前端 `src/lib/ipc.ts` 的类型一一对应。

use std::sync::Arc;

use serde::Serialize;
use tauri::State;

use crate::AppState;
use crate::core::{CoreManager, CoreStatus, LogLevel, SettingsPatch};
use crate::db;
use crate::error::{AppError, AppResult};
use crate::subscription::{
    LocalInput, NodeView, RemoteInput, SubscriptionManager, SubscriptionPatch, SubscriptionView,
};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppInfo {
    pub version: &'static str,
    pub data_dir: String,
    pub db_path: String,
    pub schema_version: u32,
}

#[tauri::command]
pub fn get_app_info(state: State<'_, AppState>) -> AppResult<AppInfo> {
    let conn = state
        .db
        .lock()
        .map_err(|_| AppError::Internal("数据库连接锁已损坏".into()))?;
    Ok(AppInfo {
        version: env!("CARGO_PKG_VERSION"),
        data_dir: state.data_dir.display().to_string(),
        db_path: state.db_path.display().to_string(),
        // 读库里的真实值而不是常量，界面上看到的就是迁移后的实际结果
        schema_version: db::schema_version(&conn)?,
    })
}

#[tauri::command]
pub async fn get_core_status(core: State<'_, Arc<CoreManager>>) -> AppResult<CoreStatus> {
    Ok(core.status().await)
}

#[tauri::command]
pub async fn update_core_settings(
    core: State<'_, Arc<CoreManager>>,
    patch: SettingsPatch,
) -> AppResult<CoreStatus> {
    core.update_settings(patch).await.map_err(AppError::Core)
}

#[tauri::command]
pub async fn restart_core(core: State<'_, Arc<CoreManager>>) -> AppResult<()> {
    core.restart().await.map_err(AppError::Core)
}

/// 日志页打开时订阅，日志以 `core-log` 事件推送；离开页面或窗口销毁时停止。
#[tauri::command]
pub fn start_core_logs(core: State<'_, Arc<CoreManager>>, level: LogLevel) {
    core.start_logs(level);
}

#[tauri::command]
pub fn stop_core_logs(core: State<'_, Arc<CoreManager>>) {
    core.stop_logs();
}

#[tauri::command]
pub fn list_subscriptions(
    subs: State<'_, Arc<SubscriptionManager>>,
) -> AppResult<Vec<SubscriptionView>> {
    subs.list()
}

#[tauri::command]
pub fn list_nodes(subs: State<'_, Arc<SubscriptionManager>>) -> AppResult<Vec<NodeView>> {
    subs.nodes()
}

/// 先拉取解析，成功才建档；失败时错误原样返回，不留下空订阅。
#[tauri::command]
pub async fn add_remote_subscription(
    subs: State<'_, Arc<SubscriptionManager>>,
    input: RemoteInput,
) -> AppResult<SubscriptionView> {
    subs.add_remote(input).await
}

#[tauri::command]
pub async fn add_local_subscription(
    subs: State<'_, Arc<SubscriptionManager>>,
    input: LocalInput,
) -> AppResult<SubscriptionView> {
    subs.add_local(input).await
}

#[tauri::command]
pub fn edit_subscription(
    subs: State<'_, Arc<SubscriptionManager>>,
    id: i64,
    patch: SubscriptionPatch,
) -> AppResult<SubscriptionView> {
    subs.edit(id, patch)
}

#[tauri::command]
pub async fn replace_local_content(
    subs: State<'_, Arc<SubscriptionManager>>,
    id: i64,
    content: String,
) -> AppResult<SubscriptionView> {
    subs.replace_local(id, content).await
}

#[tauri::command]
pub async fn refresh_subscription(
    subs: State<'_, Arc<SubscriptionManager>>,
    id: i64,
) -> AppResult<SubscriptionView> {
    subs.refresh(id).await
}

#[tauri::command]
pub fn delete_subscription(subs: State<'_, Arc<SubscriptionManager>>, id: i64) -> AppResult<()> {
    subs.delete(id)
}
