//! Android 专属的 Tauri 命令：VPN 授权 / 连接 / 断开 / 状态，以及调试页的粘贴导入。
//!
//! 前端只认 `src/lib/ipc.ts`，命令名和返回结构必须与那里同步。Kotlin 插件命令在 `VpnPlugin.kt`，
//! 分应用设置的存储和校验留在 Rust（R3 再做），界面不直接 `invoke('plugin:…')`。

use std::sync::Arc;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, State};

use fluxgate_core::Core;
use fluxgate_core::compiler::CompilerManager;
use fluxgate_core::error::{AppError, AppResult};
use fluxgate_core::transfer::ImportReport;

use super::call_vpn_plugin;

#[derive(Debug, Deserialize)]
pub struct Prepared {
    pub granted: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrepareView {
    pub granted: bool,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct VpnState {
    pub running: bool,
    #[serde(default)]
    pub error: Option<String>,
}

/// 首次连接会弹系统的 VPN 授权框；已经授权过时直接返回 granted。
#[tauri::command]
pub async fn vpn_prepare(app: AppHandle) -> AppResult<PrepareView> {
    let out: Prepared = call_vpn_plugin(&app, "vpn_prepare", serde_json::json!({}))
        .await
        .map_err(AppError::Core)?;
    Ok(PrepareView {
        granted: out.granted,
    })
}

/// 拉起 VpnService。分应用设置 R2 先用默认的「关闭」，R3 从 settings 读 `android.per_app`。
#[tauri::command]
pub async fn vpn_connect(
    app: AppHandle,
    compiler: State<'_, Arc<CompilerManager>>,
) -> AppResult<()> {
    let ipv6 = compiler.routing()?.settings.ipv6;
    let per_app = serde_json::json!({ "mode": "off", "allow": [], "deny": [] });
    call_vpn_plugin::<serde_json::Value>(
        &app,
        "vpn_connect",
        serde_json::json!({ "perApp": per_app, "ipv6": ipv6 }),
    )
    .await
    .map_err(AppError::Core)?;
    Ok(())
}

/// 先让 Rust 停内核、关 fd，再让 Kotlin 停服务（父任务 design §2 的顺序）。
#[tauri::command]
pub async fn vpn_disconnect(app: AppHandle) -> AppResult<()> {
    if let Some(platform) = super::platform() {
        platform.shutdown().await;
    }
    call_vpn_plugin::<serde_json::Value>(&app, "vpn_disconnect", serde_json::json!({}))
        .await
        .map_err(AppError::Core)?;
    Ok(())
}

/// 服务是否在跑、最近一次失败原因。内核状态仍走现有的 `get_core_status`。
#[tauri::command]
pub async fn vpn_status(app: AppHandle) -> AppResult<VpnState> {
    call_vpn_plugin(&app, "vpn_state", serde_json::json!({}))
        .await
        .map_err(AppError::Core)
}

/// 调试页的「粘贴配置 JSON 导入」：避开 Android 上的文件选择器，直接走 fg-config-transfer。
#[tauri::command]
pub async fn import_config_text(
    core: State<'_, Arc<Core>>,
    text: String,
) -> AppResult<ImportReport> {
    let ctx = Arc::clone(core.inner());
    fluxgate_core::transfer::import(&ctx, &text).await
}
