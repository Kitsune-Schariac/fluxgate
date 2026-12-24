//! Android 专属的 Tauri 命令：VPN 授权 / 连接 / 断开 / 状态、分应用代理、应用列表、
//! 通知权限、电池豁免，以及调试页的粘贴导入。
//!
//! 前端只认 `src/lib/ipc.ts`，命令名和返回结构必须与那里同步。Kotlin 插件命令在 `VpnPlugin.kt`，
//! 分应用设置的存储和校验留在 Rust（父任务 design §5），界面不直接 `invoke('plugin:…')`。

use std::sync::Arc;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, State};

use fluxgate_core::Core;
use fluxgate_core::compiler::CompilerManager;
use fluxgate_core::core::Mode;
use fluxgate_core::error::{AppError, AppResult};
use fluxgate_core::per_app::{self, PerAppConfig};
use fluxgate_core::transfer::ImportReport;
use fluxgate_core::update::{RELEASE_PAGE, UpdateManager};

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

/// 拉起 VpnService。分应用设置从 `android.per_app` 读，IPv6 开关跟编译器的设置走。
#[tauri::command]
pub async fn vpn_connect(
    app: AppHandle,
    core: State<'_, Arc<Core>>,
    compiler: State<'_, Arc<CompilerManager>>,
) -> AppResult<()> {
    let ipv6 = compiler.routing()?.settings.ipv6;
    let per_app = serde_json::to_value(per_app::load(&core)?)
        .map_err(|e| AppError::Internal(e.to_string()))?;
    // 通知栏显示当前出站模式：Kotlin 不自己查数据库，模式由这里带过去
    let mode = match core.core().status().await.settings.mode {
        Mode::Rule => "rule",
        Mode::Global => "global",
        Mode::Direct => "direct",
    };
    call_vpn_plugin::<serde_json::Value>(
        &app,
        "vpn_connect",
        serde_json::json!({ "perApp": per_app, "ipv6": ipv6, "mode": mode }),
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

/// 分应用设置（父任务 design §5）。从没保存过时是「全部走 VPN」。
#[tauri::command]
pub async fn per_app_get(core: State<'_, Arc<Core>>) -> AppResult<PerAppConfig> {
    per_app::load(&core)
}

/// 保存分应用设置：校验 → 落库；VPN 在跑就立刻重建 TUN 让它生效（V12）。
///
/// 顺序照 design §5：先让 CoreManager 把最新模型编译下发（新内核要读的 config.yaml 先准备好），
/// 再让 Kotlin 用新名单 `establish`。Kotlin 拿到新 fd 后由 `AndroidPlatform::on_tun` 停旧内核、
/// 换新 fd 立刻拉起。
#[tauri::command]
pub async fn per_app_set(
    app: AppHandle,
    core: State<'_, Arc<Core>>,
    compiler: State<'_, Arc<CompilerManager>>,
    config: PerAppConfig,
) -> AppResult<PerAppConfig> {
    let config = config.normalized()?;
    per_app::save(&core, &config)?;
    let Some(platform) = super::platform() else {
        return Ok(config);
    };
    if !platform.is_connected() {
        return Ok(config);
    }
    let ipv6 = compiler.routing()?.settings.ipv6;
    core.core().reapply().await;
    let per_app = serde_json::to_value(&config).map_err(|e| AppError::Internal(e.to_string()))?;
    call_vpn_plugin::<serde_json::Value>(
        &app,
        "vpn_reestablish",
        serde_json::json!({ "perApp": per_app, "ipv6": ipv6 }),
    )
    .await
    .map_err(AppError::Core)?;
    Ok(config)
}

/// 装了并且申请了 INTERNET 权限的应用（父任务 design §5）。Kotlin 在后台线程查包，不会卡主线程。
#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AndroidApp {
    pub package: String,
    pub label: String,
    pub system: bool,
}

#[derive(Debug, Deserialize)]
struct AppsPayload {
    apps: Vec<AndroidApp>,
}

#[tauri::command]
pub async fn list_apps(app: AppHandle) -> AppResult<Vec<AndroidApp>> {
    // ColorOS / MIUI 把「读取应用列表」单独管着（design §5）：没授权时 `getInstalledApplications`
    // 只返回 FluxGate 自己，与其让界面显示一个只有一个应用的列表，不如直接告诉用户去授权。
    // Kotlin 那边也会挡一次，不依赖调用方先查权限
    let permission: PermissionState =
        call_vpn_plugin(&app, "app_list_permission", serde_json::json!({}))
            .await
            .map_err(AppError::Core)?;
    if permission.state == "denied" {
        return Err(AppError::Core("需要先允许读取应用列表".into()));
    }
    let out: AppsPayload = call_vpn_plugin(&app, "list_apps", serde_json::json!({}))
        .await
        .map_err(AppError::Core)?;
    Ok(out.apps)
}

#[derive(Debug, Deserialize)]
struct IconPayload {
    #[serde(default)]
    icon: Option<String>,
}

/// 48dp 的图标（PNG 的 base64）。前端要按可见区域懒加载并缓存，别一次把几百个原图传给 WebView。
#[tauri::command]
pub async fn app_icon(app: AppHandle, package: String) -> AppResult<Option<String>> {
    let out: IconPayload =
        call_vpn_plugin(&app, "app_icon", serde_json::json!({ "package": package }))
            .await
            .map_err(AppError::Core)?;
    Ok(out.icon)
}

#[derive(Debug, Deserialize, Serialize)]
pub struct PermissionState {
    /// granted / denied / not_required（系统没定义这个权限）
    pub state: String,
}

/// 通知权限的当前状态。拒绝也不影响前台服务，只是通知不显示。
#[tauri::command]
pub async fn notification_permission(app: AppHandle) -> AppResult<PermissionState> {
    call_vpn_plugin(&app, "notification_permission", serde_json::json!({}))
        .await
        .map_err(AppError::Core)
}

/// 弹系统的通知权限框，返回用户选完之后的真实状态。
#[tauri::command]
pub async fn request_notification_permission(app: AppHandle) -> AppResult<PermissionState> {
    call_vpn_plugin(
        &app,
        "request_notification_permission",
        serde_json::json!({}),
    )
    .await
    .map_err(AppError::Core)
}

/// ColorOS / MIUI 的「读取应用列表」权限（design §5）。原生 Android 没定义它，回报 not_required。
#[tauri::command]
pub async fn app_list_permission(app: AppHandle) -> AppResult<PermissionState> {
    call_vpn_plugin(&app, "app_list_permission", serde_json::json!({}))
        .await
        .map_err(AppError::Core)
}

/// 弹系统的「读取应用列表」授权框，返回用户选完之后的真实状态。
#[tauri::command]
pub async fn request_app_list_permission(app: AppHandle) -> AppResult<PermissionState> {
    call_vpn_plugin(&app, "request_app_list_permission", serde_json::json!({}))
        .await
        .map_err(AppError::Core)
}

#[derive(Debug, Deserialize, Serialize)]
pub struct BatteryState {
    /// 已经在电池优化白名单里
    pub ignoring: bool,
}

#[tauri::command]
pub async fn battery_optimization(app: AppHandle) -> AppResult<BatteryState> {
    call_vpn_plugin(&app, "battery_optimization", serde_json::json!({}))
        .await
        .map_err(AppError::Core)
}

/// 打开系统的「忽略电池优化」授权页。ColorOS 上不白名单也能跑（V1），这是建议不是必需。
#[tauri::command]
pub async fn request_ignore_battery_optimization(app: AppHandle) -> AppResult<()> {
    call_vpn_plugin::<serde_json::Value>(
        &app,
        "request_ignore_battery_optimization",
        serde_json::json!({}),
    )
    .await
    .map_err(AppError::Core)?;
    Ok(())
}

/// 状态栏和导航栏图标的深浅跟随应用主题，不跟随系统。
#[tauri::command]
pub async fn set_system_bars(app: AppHandle, dark: bool) -> AppResult<()> {
    call_vpn_plugin::<serde_json::Value>(
        &app,
        "set_system_bars",
        serde_json::json!({ "dark": dark }),
    )
    .await
    .map_err(AppError::Core)?;
    Ok(())
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenState {
    pub screen_on: bool,
}

/// 引擎现在是亮屏调度还是熄屏调度（M9）。调试页用来确认广播接上了。
#[tauri::command]
pub async fn screen_state(core: State<'_, Arc<Core>>) -> AppResult<ScreenState> {
    Ok(ScreenState {
        screen_on: core.engine().screen_on(),
    })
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

// ---- 导出导入的 Android 入口（fg-mobile-ui U2，design §7） ----

/// Android 导入文件上限：Kotlin 读取时已限过一次，这里再挡一次。
const MAX_PICK_BYTES: usize = 16 * 1024 * 1024;

#[derive(Debug, Deserialize)]
struct PickedText {
    #[serde(default)]
    text: Option<String>,
}

/// 系统「打开文档」选择器 + 读取文本；用户取消返回 None。
///
/// 拿到的文本交给已有的 `import_config_text`，与调试页的粘贴导入走同一条导入流程，
/// 不在这里直接导入：前端还要先弹与桌面相同的确认框（含备份位置）。
#[tauri::command]
pub async fn pick_import_text(app: AppHandle) -> AppResult<Option<String>> {
    let out: PickedText = call_vpn_plugin(&app, "pick_import_text", serde_json::json!({}))
        .await
        .map_err(AppError::Core)?;
    if let Some(text) = &out.text
        && text.len() > MAX_PICK_BYTES
    {
        return Err(AppError::Transfer(
            "文件超过 16 MiB，不像是 FluxGate 配置".into(),
        ));
    }
    Ok(out.text)
}

#[derive(Debug, Deserialize)]
struct SavedExport {
    #[serde(default)]
    saved: Option<String>,
}

/// Android 导出：Rust 生成配置文本（含 token），Kotlin 用系统「创建文档」选择器写入。
///
/// 文本不经过前端，避免界面层拿到订阅 token；返回值是实际保存的文件名，取消为 None。
#[tauri::command]
pub async fn save_export_text(
    app: AppHandle,
    core: State<'_, Arc<Core>>,
    file_name: String,
) -> AppResult<Option<String>> {
    let text = fluxgate_core::transfer::export(&core)?;
    let out: SavedExport = call_vpn_plugin(
        &app,
        "save_export_text",
        serde_json::json!({ "text": text, "fileName": file_name }),
    )
    .await
    .map_err(AppError::Core)?;
    Ok(out.saved)
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingImport {
    pub text: Option<String>,
    pub error: Option<String>,
}

/// 取走「用 FluxGate 打开」收到的配置（design §7）：前端启动 / 回到前台时调用。
#[tauri::command]
pub fn take_pending_import() -> PendingImport {
    match super::take_pending_import() {
        Some(Ok(text)) => PendingImport {
            text: Some(text),
            error: None,
        },
        Some(Err(error)) => PendingImport {
            text: None,
            error: Some(error),
        },
        None => PendingImport {
            text: None,
            error: None,
        },
    }
}

// ---- 应用更新的安装（12-22-app-update design §4） ----

/// 调系统安装器。打开它就返回，状态退回「可以安装」：真装上时系统会结束本进程，没装还能再点。
#[tauri::command]
pub async fn install_update(
    app: AppHandle,
    updates: State<'_, Arc<UpdateManager>>,
) -> AppResult<()> {
    let (path, _) = updates.begin_install()?;
    let result = call_vpn_plugin::<serde_json::Value>(
        &app,
        "install_apk",
        serde_json::json!({ "path": path }),
    )
    .await;
    updates.end_install();
    result.map(|_| ()).map_err(AppError::Update)
}

#[tauri::command]
pub async fn open_release_page(app: AppHandle) -> AppResult<()> {
    call_vpn_plugin::<serde_json::Value>(
        &app,
        "open_url",
        serde_json::json!({ "url": RELEASE_PAGE }),
    )
    .await
    .map(|_| ())
    .map_err(AppError::Update)
}
