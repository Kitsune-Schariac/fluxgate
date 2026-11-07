//! 暴露给前端的 Tauri 命令。返回值字段用 camelCase，与前端 `src/lib/ipc.ts` 的类型一一对应。

use serde::Serialize;
use tauri::State;

use crate::AppState;
use crate::db;
use crate::error::{AppError, AppResult};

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
