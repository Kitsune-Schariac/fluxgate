//! 暴露给前端的 Tauri 命令。返回值字段用 camelCase，与前端 `src/lib/ipc.ts` 的类型一一对应。

use std::sync::Arc;

use serde::Serialize;
use tauri::State;

use fluxgate_core::Core;
use fluxgate_core::compiler::{
    self, CompileStatus, CompilerManager, CompilerSettings, QuickRuleInput, Routing, Rule,
    RuleInput, SmartGroup, SmartGroupInput, Target,
};
use fluxgate_core::core::{CoreManager, CoreStatus, LogLevel, SettingsPatch};
use fluxgate_core::db;
use fluxgate_core::engine::{EngineManager, SmartGroupStatus, SwitchEvent};
use fluxgate_core::error::{AppError, AppResult};
use fluxgate_core::mesh::{MeshSettings, MeshView};
use fluxgate_core::stats::{Dimension, Granularity, StatsManager, TrafficPoint, TrafficTop};
use fluxgate_core::subscription::{
    LocalInput, NodeView, RemoteInput, SubscriptionManager, SubscriptionPatch, SubscriptionView,
};
use fluxgate_core::update::{UpdateManager, UpdateStatus};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppInfo {
    pub version: &'static str,
    pub data_dir: String,
    pub db_path: String,
    pub schema_version: u32,
    /// 前端据此决定是否显示 Android 调试页（桌面只有 Windows）
    pub platform: &'static str,
}

#[cfg(windows)]
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkInterfacesView {
    pub interfaces: Vec<crate::win32::NetworkInterface>,
    /// 自动模式下当前探测出的最优在线出站网卡
    pub detected: Option<String>,
}

/// 枚举本机可用的网络适配器（供设置页「出站网卡」选择），排除 Loopback 与本机 TUN 网卡。
#[cfg(windows)]
#[tauri::command]
pub async fn list_network_interfaces() -> AppResult<NetworkInterfacesView> {
    let interfaces = tauri::async_runtime::spawn_blocking(|| {
        crate::win32::list_network_interfaces(compiler::TUN_DEVICE)
    })
    .await
    .map_err(|e| AppError::Internal(format!("查询网络适配器任务失败：{e}")))?
    .map_err(|e| AppError::Core(format!("读取本机网卡列表失败：{e}")))?;
    let detected = crate::win32::select_best_outbound(&interfaces);
    Ok(NetworkInterfacesView {
        interfaces,
        detected,
    })
}

/// Android 没有「出站网卡」这个概念（出站走系统默认路由，编译器也不写 `interface-name`），
/// 但设置页会无条件读一次。返回空列表比让整个页面报错好，R1 不做前端平台化。
#[cfg(not(windows))]
#[tauri::command]
pub async fn list_network_interfaces() -> AppResult<serde_json::Value> {
    Ok(serde_json::json!({ "interfaces": [], "detected": null }))
}

#[tauri::command]
pub fn get_app_info(core: State<'_, Arc<Core>>) -> AppResult<AppInfo> {
    Ok(AppInfo {
        version: env!("CARGO_PKG_VERSION"),
        data_dir: core.data_dir.display().to_string(),
        db_path: core.db_path.display().to_string(),
        // 读库里的真实值而不是常量，界面上看到的就是迁移后的实际结果
        schema_version: core.with_db(db::schema_version)?,
        platform: if cfg!(target_os = "android") {
            "android"
        } else {
            "windows"
        },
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
pub async fn get_mesh(core: State<'_, Arc<Core>>) -> AppResult<MeshView> {
    Ok(core.mesh().view())
}

/// 保存后重新下发配置；连没连上以 `mesh-status` 事件推送。
#[tauri::command]
pub async fn save_mesh(core: State<'_, Arc<Core>>, settings: MeshSettings) -> AppResult<MeshView> {
    core.mesh().save(&settings)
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

#[tauri::command]
pub fn get_routing(compiler: State<'_, Arc<CompilerManager>>) -> AppResult<Routing> {
    compiler.routing()
}

#[tauri::command]
pub fn get_compile_status(compiler: State<'_, Arc<CompilerManager>>) -> CompileStatus {
    compiler.status()
}

/// 覆盖规则的增删改：字段级错误直接返回、不保存；保存成功后编译下发的结果经 `compile-status` 事件推送。
#[tauri::command]
pub fn create_rule(compiler: State<'_, Arc<CompilerManager>>, input: RuleInput) -> AppResult<Rule> {
    compiler.create_rule(input)
}

#[tauri::command]
pub fn update_rule(
    compiler: State<'_, Arc<CompilerManager>>,
    id: i64,
    input: RuleInput,
) -> AppResult<Rule> {
    compiler.update_rule(id, input)
}

#[tauri::command]
pub fn delete_rule(compiler: State<'_, Arc<CompilerManager>>, id: i64) -> AppResult<()> {
    compiler.delete_rule(id)
}

#[tauri::command]
pub fn move_rule(compiler: State<'_, Arc<CompilerManager>>, id: i64, delta: i64) -> AppResult<()> {
    compiler.move_rule(id, delta)
}

/// 把规则一次移到 `index`（0 起），拖拽排序用。
#[tauri::command]
pub fn move_rule_to(
    compiler: State<'_, Arc<CompilerManager>>,
    id: i64,
    index: usize,
) -> AppResult<()> {
    compiler.move_rule_to(id, index)
}

/// 快速规则：目标直接指定组或节点，规则插到最前面。
#[tauri::command]
pub fn create_quick_rule(
    compiler: State<'_, Arc<CompilerManager>>,
    input: QuickRuleInput,
) -> AppResult<Rule> {
    compiler.create_quick_rule(input)
}

#[tauri::command]
pub fn create_smart_group(
    compiler: State<'_, Arc<CompilerManager>>,
    input: SmartGroupInput,
) -> AppResult<SmartGroup> {
    compiler.create_smart_group(input)
}

#[tauri::command]
pub fn update_smart_group(
    compiler: State<'_, Arc<CompilerManager>>,
    id: i64,
    input: SmartGroupInput,
) -> AppResult<SmartGroup> {
    compiler.update_smart_group(id, input)
}

#[tauri::command]
pub fn delete_smart_group(compiler: State<'_, Arc<CompilerManager>>, id: i64) -> AppResult<()> {
    compiler.delete_smart_group(id)
}

/// 给落地节点设一个链式代理前置：节点、智能组或代理组（保持传入的名称快照）。
#[tauri::command]
pub fn set_node_front(
    compiler: State<'_, Arc<CompilerManager>>,
    node_id: i64,
    node_name: String,
    target: Target,
) -> AppResult<()> {
    compiler.set_node_front(node_id, &node_name, target)
}

/// 清掉用户设置的前置，节点有订阅自带的前置时会恢复成它。
#[tauri::command]
pub fn clear_node_front(compiler: State<'_, Arc<CompilerManager>>, node_id: i64) -> AppResult<()> {
    compiler.clear_node_front(node_id)
}

#[tauri::command]
pub fn update_compiler_settings(
    compiler: State<'_, Arc<CompilerManager>>,
    settings: CompilerSettings,
) -> AppResult<CompilerSettings> {
    compiler.update_settings(settings)
}

#[tauri::command]
pub fn validate_score(expr: String) -> AppResult<()> {
    compiler::validate_score(&expr)
}

/// 组名 → 当前选中的成员名。内核没在运行时返回空表。
#[tauri::command]
pub async fn get_group_selections(
    compiler: State<'_, Arc<CompilerManager>>,
) -> AppResult<std::collections::HashMap<String, String>> {
    compiler.selections().await
}

/// 节点名 → 最近一次测速（毫秒；`null` 表示失败）。内核没在运行时返回空表。
#[tauri::command]
pub async fn get_delays(
    compiler: State<'_, Arc<CompilerManager>>,
) -> AppResult<std::collections::HashMap<String, Option<u32>>> {
    compiler.delays().await
}

/// 测一批节点，结果逐个以 `delay-result` 事件推送，全部测完才返回。
#[tauri::command]
pub async fn test_delays(
    compiler: State<'_, Arc<CompilerManager>>,
    names: Vec<String>,
) -> AppResult<()> {
    compiler.test_delays(names).await
}

/// 内核内置 `GLOBAL` 组的当前成员与全部成员；内核没在运行时返回 `null`。
#[tauri::command]
pub async fn get_global_group(
    compiler: State<'_, Arc<CompilerManager>>,
) -> AppResult<Option<fluxgate_core::core::api::GroupMembers>> {
    compiler.global_group().await
}

#[tauri::command]
pub async fn select_group_member(
    compiler: State<'_, Arc<CompilerManager>>,
    group_name: String,
    member: String,
) -> AppResult<()> {
    compiler.select(&group_name, &member).await
}

#[tauri::command]
pub fn get_smart_group_status(
    engine: State<'_, Arc<EngineManager>>,
    group_name: String,
) -> AppResult<SmartGroupStatus> {
    Ok(engine.group_status(&group_name))
}

#[tauri::command]
pub fn list_switch_events(
    engine: State<'_, Arc<EngineManager>>,
    group_name: String,
    limit: u32,
) -> AppResult<Vec<SwitchEvent>> {
    engine.events(&group_name, limit)
}

#[tauri::command]
pub fn start_connections_feed(stats: State<'_, Arc<StatsManager>>) {
    stats.set_connections_feed(true);
}

#[tauri::command]
pub fn stop_connections_feed(stats: State<'_, Arc<StatsManager>>) {
    stats.set_connections_feed(false);
}

#[tauri::command]
pub async fn close_connection(core: State<'_, Arc<CoreManager>>, id: String) -> AppResult<()> {
    let ep = core
        .endpoint()
        .await
        .ok_or_else(|| AppError::Core("内核未运行".into()))?;
    fluxgate_core::core::api::close_connection(&ep, &id)
        .await
        .map_err(AppError::Core)
}

#[tauri::command]
pub async fn close_all_connections(core: State<'_, Arc<CoreManager>>) -> AppResult<()> {
    let ep = core
        .endpoint()
        .await
        .ok_or_else(|| AppError::Core("内核未运行".into()))?;
    fluxgate_core::core::api::close_all_connections(&ep)
        .await
        .map_err(AppError::Core)
}

#[tauri::command]
pub fn start_realtime(stats: State<'_, Arc<StatsManager>>) {
    stats.start_realtime();
}

#[tauri::command]
pub fn stop_realtime(stats: State<'_, Arc<StatsManager>>) {
    stats.stop_realtime();
}

#[tauri::command]
pub async fn get_traffic_trend(
    stats: State<'_, Arc<StatsManager>>,
    from: i64,
    to: i64,
    granularity: Granularity,
) -> AppResult<Vec<TrafficPoint>> {
    stats.trend(from, to, granularity).await
}

#[tauri::command]
pub async fn get_traffic_top(
    stats: State<'_, Arc<StatsManager>>,
    from: i64,
    to: i64,
    dimension: Dimension,
    limit: u32,
) -> AppResult<TrafficTop> {
    stats.top(from, to, dimension, limit).await
}

// ---- 配置导出导入（crates/fluxgate-core/src/transfer.rs） ----

/// 导入文件上限：正常配置只有几百 KiB，超过这个数多半是选错了文件。
const MAX_IMPORT_BYTES: u64 = 16 * 1024 * 1024;

/// 导出到用户选定的路径。文件内容由前端弹的确认框提醒用户「有订阅 token，等同于密码」。
#[tauri::command]
pub fn export_config(core: State<'_, Arc<Core>>, path: String) -> AppResult<()> {
    let text = fluxgate_core::transfer::export(&core)?;
    std::fs::write(path, text)?;
    Ok(())
}

#[tauri::command]
pub async fn import_config(
    core: State<'_, Arc<Core>>,
    path: String,
) -> AppResult<fluxgate_core::transfer::ImportReport> {
    // 先看大小再读：误选了几百 MiB 的文件时不能先把它整个读进内存再拒
    if std::fs::metadata(&path)?.len() > MAX_IMPORT_BYTES {
        return Err(AppError::Transfer(
            "文件太大，不是 FluxGate 配置文件".into(),
        ));
    }
    let bytes = std::fs::read(path)?;
    let text = String::from_utf8(bytes)
        .map_err(|_| AppError::Transfer("不是 FluxGate 配置文件".into()))?;
    // 导入要刷新订阅、等内核设置落地，不能借用 State 跨 await
    let ctx = Arc::clone(core.inner());
    fluxgate_core::transfer::import(&ctx, &text).await
}

/// 导入确认框里要告诉用户自动备份放在哪。
#[tauri::command]
pub fn config_backup_dir(core: State<'_, Arc<Core>>) -> String {
    fluxgate_core::transfer::backup_dir(&core)
        .display()
        .to_string()
}

// ---- 应用更新（crates/fluxgate-core/src/update.rs）。安装和打开下载页分平台，Android 的在 android/commands.rs ----

#[tauri::command]
pub fn get_update_status(updates: State<'_, Arc<UpdateManager>>) -> AppResult<UpdateStatus> {
    updates.status()
}

#[tauri::command]
pub async fn check_update(updates: State<'_, Arc<UpdateManager>>) -> AppResult<UpdateStatus> {
    updates.check().await
}

#[tauri::command]
pub fn set_update_auto_check(
    updates: State<'_, Arc<UpdateManager>>,
    enabled: bool,
) -> AppResult<UpdateStatus> {
    updates.set_auto_check(enabled)
}

#[tauri::command]
pub async fn download_update(updates: State<'_, Arc<UpdateManager>>) -> AppResult<UpdateStatus> {
    updates.download().await
}

#[tauri::command]
pub fn cancel_update_download(updates: State<'_, Arc<UpdateManager>>) {
    updates.cancel_download();
}

/// 启动安装程序并退出应用，装完由安装程序重新打开。用户在管理员确认框点「否」时什么都不变。
///
/// 先等用户确认、再退出：退出时会恢复系统代理，顺序反过来的话，点了「否」系统代理也已经关掉了。
#[cfg(windows)]
#[tauri::command]
pub async fn install_update(
    app: tauri::AppHandle,
    updates: State<'_, Arc<UpdateManager>>,
) -> AppResult<()> {
    let (path, asset) = updates.begin_install()?;
    let launched = tauri::async_runtime::spawn_blocking(move || {
        crate::desktop::launch_installer(&path, &asset)
    })
    .await
    .map_err(|e| AppError::Internal(format!("启动安装程序的任务异常：{e}")))
    .flatten();
    if let Ok(true) = launched {
        tracing::info!("更新安装程序已启动，应用退出");
        app.exit(0);
        return Ok(());
    }
    updates.end_install();
    launched.map(|_| ())
}

#[cfg(windows)]
#[tauri::command]
pub fn open_release_page() -> AppResult<()> {
    crate::win32::shell_open(fluxgate_core::update::RELEASE_PAGE, "")
        .map_err(|e| AppError::Update(format!("无法打开浏览器：{e}")))
}
